/**
 * The four format adapters: one per harness, each turning a transcript file into normalized Rows.
 *
 * This is the normalization work the whole tool exists for — four different shapes (pi JSONL,
 * claude JSONL, codex JSONL with session_meta, agy SQLite) become one Row[] the index stores.
 * Thinking blocks are deliberately NOT rows: they are addressable-only, fetched from the raw file
 * by the `thinking` action (see thinking.ts), so no adapter emits them.
 */
import { openSync, readSync, closeSync } from "node:fs";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Harness, Row } from "./row.ts";

/** Bound on indexed tool-result text: early lines (where errors land) stay findable, the tail does not. */
export const RESULT_BOUND = 2000;

function firstLine(text: string): string {
  const nl = text.indexOf("\n");
  return (nl === -1 ? text : text.slice(0, nl)).slice(0, 200);
}

function bound(text: string): string {
  return text.length > RESULT_BOUND ? text.slice(0, RESULT_BOUND) : text;
}

/**
 * A JSONL transcript, one line at a time, streaming. readFileSync is capped twice — ~512 MB as a
 * string and 2 GiB as a Buffer — and the host's largest transcripts are ~2 GB, so the file is read
 * in chunks and each COMPLETE line decoded only when yielded. `\n` (0x0A) never appears inside a
 * multi-byte UTF-8 sequence, so splitting on it is safe across chunk boundaries. Exported so the
 * `thinking` action reads a huge raw file the same way (tool.ts).
 */
export function* readLines(path: string, chunk = 1 << 20): Generator<string> {
  for (const l of readLinesAt(path, 0, chunk)) yield l.text;
}

export interface LineAt {
  text: string;
  /** Absolute byte offset of the line's first byte. */
  offset: number;
  /** False for a final line without a trailing newline (a partial write, not yet a line). */
  complete: boolean;
}

/**
 * Like readLines, but yields each line's byte offset and starts at `fromByte` (a line boundary) —
 * what the tail re-index needs to parse only what was appended and record where each row lives.
 */
export function* readLinesAt(path: string, fromByte = 0, chunk = 1 << 20): Generator<LineAt> {
  const fd = openSync(path, "r");
  try {
    let leftover: Buffer = Buffer.alloc(0);
    let base = fromByte; // absolute offset of leftover[0] / the next unread byte
    let pos = fromByte;
    const buf = Buffer.alloc(chunk);
    let n: number;
    while ((n = readSync(fd, buf, 0, chunk, pos)) > 0) {
      const data = Buffer.concat([leftover, buf.subarray(0, n)]);
      let start = 0;
      for (let i = 0; i < data.length; i++) {
        if (data[i] !== 0x0a) continue;
        yield { text: data.toString("utf8", start, i), offset: base + start, complete: true };
        start = i + 1;
      }
      leftover = Buffer.from(data.subarray(start)); // copy: a partial line outlives `data`
      base += start;
      pos += n;
    }
    if (leftover.length) yield { text: leftover.toString("utf8"), offset: base, complete: false };
  } finally {
    closeSync(fd);
  }
}

/** Prior state and byte offset for a tail parse; absent for a full parse. */
export interface ParseOptions {
  /** Byte offset to start reading from — a line boundary (the tail re-index). */
  fromByte?: number;
  /** First L-sequence number for emitted rows (continues the file's address sequence). */
  seq?: number;
  /** Prior transcript metadata, for a tail parse that does not see the header line. */
  sessionId?: string;
  cwd?: string;
  timestamp?: string;
}

/** pi: JSONL. First line {type:session, id, timestamp, cwd}; message/tool entries follow. */
export function parsePi(path: string, _harness: Harness, project: string, opts: ParseOptions = {}): Row[] {
  const rows: Row[] = [];
  let seq = opts.seq ?? 0;
  let sessionId = opts.sessionId ?? "";
  let timestamp = opts.timestamp ?? "";
  let cwd = opts.cwd;
  for (const { text: line, offset, complete } of readLinesAt(path, opts.fromByte ?? 0)) {
    if (!complete || !line.trim()) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (o.type === "session") { sessionId = String(o.id ?? ""); timestamp = String(o.timestamp ?? ""); cwd = o.cwd ? String(o.cwd) : undefined; continue; }
    const ts = String(o.timestamp ?? timestamp);
    if (o.type === "message") {
      const m = o.message as Record<string, unknown> | undefined;
      const text = textOf(m?.content ?? o.content);
      if (text) rows.push({ project, harness: "pi", sessionId, timestamp: ts, kind: "message", content: text, address: `L${seq++}`, path, cwd, sourceOffset: offset });
    } else if (o.type === "tool_call" || o.type === "toolUse") {
      const name = String(o.toolName ?? o.name ?? "");
      const args = JSON.stringify(o.arguments ?? o.args ?? {});
      rows.push({ project, harness: "pi", sessionId, timestamp: ts, kind: "tool_call", content: `${name} ${args}`.trim(), address: `L${seq++}`, path, cwd, sourceOffset: offset });
    } else if (o.type === "tool_result" || o.type === "toolResult") {
      const text = textOf(o.content ?? o.text);
      const status = o.isError === true ? "error" : o.exitCode !== undefined ? `exit ${o.exitCode}` : undefined;
      rows.push({ project, harness: "pi", sessionId, timestamp: ts, kind: "tool_result", content: bound(text), status, firstLine: firstLine(text), address: `L${seq++}`, path, cwd, sourceOffset: offset });
    }
  }
  return rows;
}

/** claude: JSONL. Entries carry sessionId/leafUuid/type; message content is an array of blocks.
 *  The cwd is NOT on line 1 — it rides the `attachment` entries (first one ~line 9), so it is
 *  captured as soon as any entry carries it and stamped on every row. */
export function parseClaude(path: string, _harness: Harness, project: string, opts: ParseOptions = {}): Row[] {
  const rows: Row[] = [];
  let seq = opts.seq ?? 0;
  let sessionId = opts.sessionId ?? "";
  let timestamp = opts.timestamp ?? "";
  let cwd = opts.cwd;
  for (const { text: line, offset, complete } of readLinesAt(path, opts.fromByte ?? 0)) {
    if (!complete || !line.trim()) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (o.sessionId) sessionId = String(o.sessionId);
    if (o.timestamp) timestamp = String(o.timestamp);
    if (o.cwd && cwd === undefined) cwd = String(o.cwd);
    const ts = String(o.timestamp ?? timestamp);
    const msg = o.message as Record<string, unknown> | undefined;
    const role = String(msg?.role ?? o.role ?? "");
    if (role === "user" || role === "assistant") {
      const text = textOf(msg?.content ?? o.content);
      if (text) rows.push({ project, harness: "claude", sessionId, timestamp: ts, kind: "message", content: text, address: `L${seq++}`, path, cwd, sourceOffset: offset });
    }
    // tool_use / tool_result blocks live inside message content arrays:
    for (const block of blocksOf(msg?.content ?? o.content)) {
      if (block.type === "tool_use") {
        rows.push({ project, harness: "claude", sessionId, timestamp: ts, kind: "tool_call", content: `${block.name ?? ""} ${JSON.stringify(block.input ?? {})}`.trim(), address: `L${seq++}`, path, cwd, sourceOffset: offset });
      } else if (block.type === "tool_result") {
        const text = textOf(block.content);
        const status = block.is_error === true ? "error" : undefined;
        rows.push({ project, harness: "claude", sessionId, timestamp: ts, kind: "tool_result", content: bound(text), status, firstLine: firstLine(text), address: `L${seq++}`, path, cwd, sourceOffset: offset });
      }
    }
  }
  return rows;
}

/** codex/cwc: JSONL. session_meta payload carries session_id + cwd; then response/item entries. */
export function parseCodex(path: string, _harness: Harness, project: string, opts: ParseOptions = {}): Row[] {
  const rows: Row[] = [];
  let seq = opts.seq ?? 0;
  let sessionId = opts.sessionId ?? "";
  let timestamp = opts.timestamp ?? "";
  let cwd = opts.cwd;
  for (const { text: line, offset, complete } of readLinesAt(path, opts.fromByte ?? 0)) {
    if (!complete || !line.trim()) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    const payload = (o.payload ?? {}) as Record<string, unknown>;
    if (o.type === "session_meta") { sessionId = String(payload.session_id ?? payload.id ?? ""); timestamp = String(payload.timestamp ?? o.timestamp ?? ""); cwd = payload.cwd ? String(payload.cwd) : undefined; continue; }
    const ts = String(o.timestamp ?? timestamp);
    if (o.type === "response_item" || o.type === "event_msg") {
      const item = (payload.item ?? payload) as Record<string, unknown>;
      const role = String(item.role ?? "");
      if (role === "user" || role === "assistant") {
        const text = textOf(item.content);
        if (text) rows.push({ project, harness: "codex", sessionId, timestamp: ts, kind: "message", content: text, address: `L${seq++}`, path, cwd, sourceOffset: offset });
      }
      for (const block of blocksOf(item.content)) {
        if (block.type === "function_call" || block.type === "custom_tool_call") {
          rows.push({ project, harness: "codex", sessionId, timestamp: ts, kind: "tool_call", content: `${block.name ?? ""} ${String(block.arguments ?? block.input ?? "")}`.trim(), address: `L${seq++}`, path, cwd, sourceOffset: offset });
        } else if (block.type === "function_call_output" || block.type === "custom_tool_call_output") {
          const text = textOf(block.output ?? block.content);
          rows.push({ project, harness: "codex", sessionId, timestamp: ts, kind: "tool_result", content: bound(text), firstLine: firstLine(text), address: `L${seq++}`, path, cwd, sourceOffset: offset });
        }
      }
    }
  }
  return rows;
}

/** agy: SQLite. The conversation id is the .db filename; the cwd is a file:/// URL in the
 *  trajectory metadata blob; each step is a protobuf blob in `steps.step_payload` (step_type 132 is
 *  a tool call carrying its name + args, every other type is a message/thinking step whose text is
 *  the blob's longest printable run). Verified against the host's 63 conversations. */
export function parseAgy(path: string, _harness: Harness, project: string, _opts: ParseOptions = {}): Row[] {
  const rows: Row[] = [];
  const sessionId = basename(path).replace(/\.db$/, "");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const cwd = agyCwd(db);
    let steps: Record<string, unknown>[] = [];
    try {
      steps = db.prepare("SELECT idx, step_type, step_payload FROM steps ORDER BY idx").all() as Record<string, unknown>[];
    } catch { /* no steps table */ }
    for (const step of steps) {
      const buf = toBuf(step.step_payload);
      if (!buf) continue;
      const idx = Number(step.idx);
      const { ts, name, args } = agyStep(buf);
      if (Number(step.step_type) === 132) {
        const content = [name, args].filter(Boolean).join(" ").trim() || longestRun(buf);
        if (content) rows.push({ project, harness: "agy", sessionId, timestamp: ts, kind: "tool_call", content, address: `S${idx}`, path, cwd });
      } else {
        const text = longestRun(buf);
        if (text) rows.push({ project, harness: "agy", sessionId, timestamp: ts, kind: "message", content: text, address: `S${idx}`, path, cwd });
      }
    }
  } finally {
    db.close();
  }
  return rows;
}

/** The cwd from an agy db, for store discovery BEFORE a full parse (project scoping needs it). */
export function peekAgyCwd(path: string): string | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return agyCwd(db);
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

/** node:sqlite may hand a BLOB back as a Uint8Array; normalize to a Buffer. */
function toBuf(v: unknown): Buffer | null {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === "string") return Buffer.from(v, "utf8");
  return null;
}

/** The first file:/// URL in an agy trajectory metadata blob (present in 63/63 host conversations). */
function agyCwd(db: DatabaseSync): string | undefined {
  try {
    const row = db.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1").get() as { data?: unknown } | undefined;
    const buf = toBuf(row?.data);
    if (!buf) return undefined;
    const m = buf.toString("latin1").match(/file:\/\/(\/[^\x00-\x1f"]+)/);
    return m ? m[1] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The longest printable run in a blob. An agy message's text lives in nested, non-ASCII protobuf
 * blobs, so a full schema decode is not worth it: the longest run IS the message in practice.
 * Whitespace collapses so a hit is one searchable line.
 */
function longestRun(buf: Buffer, min = 20): string {
  let best = "", cur = "";
  for (const b of buf) {
    if ((b >= 32 && b < 127) || b === 10) cur += String.fromCharCode(b);
    else { if (cur.length > best.length) best = cur; cur = ""; }
  }
  if (cur.length > best.length) best = cur;
  const s = best.replace(/\s+/g, " ").trim();
  return s.length >= min ? s : "";
}

function pbVarint(buf: Buffer, pos: number): [number, number] {
  let v = 0, shift = 0, p = pos;
  for (;;) { const b = buf[p++]; v += (b & 0x7f) * 2 ** shift; if (!(b & 0x80)) break; shift += 7; }
  return [v, p];
}

/** Walk a protobuf message recording field-path -> value (varints as numbers, strings as strings).
 *  Depth-limited; a truncated or non-protobuf blob simply yields few entries. */
function pbWalk(buf: Buffer, prefix: string, out: Map<string, number | string>, depth = 0): void {
  if (depth > 3) return;
  let pos = 0;
  while (pos < buf.length) {
    let tag: number, np: number;
    try { [tag, np] = pbVarint(buf, pos); } catch { break; }
    if (np > buf.length) break;
    const f = tag >>> 3, wt = tag & 7;
    if (wt === 0) {
      let v: number, p2: number;
      try { [v, p2] = pbVarint(buf, np); } catch { break; }
      out.set(`${prefix}${f}`, v);
      pos = p2;
    } else if (wt === 2) {
      let len: number, p2: number;
      try { [len, p2] = pbVarint(buf, np); } catch { break; }
      if (p2 + len > buf.length) break;
      const sub = buf.subarray(p2, p2 + len);
      const s = sub.toString("utf8");
      if (s.length > 0 && /^[\x09\x0a\x0d\x20-\x7e]*$/.test(s) && !out.has(`${prefix}${f}`)) out.set(`${prefix}${f}`, s);
      pbWalk(sub, `${prefix}${f}.`, out, depth + 1);
      pos = p2 + len;
    } else if (wt === 5) pos += 4;
    else if (wt === 1) pos += 8;
    else break;
  }
}

/** One agy step's timestamp (protobuf epoch, field 5.1.1) and, for a tool call, its name (5.4.2)
 *  and args (5.4.3) — all best-effort; a field the blob does not carry is simply absent. */
function agyStep(buf: Buffer): { ts: string; name?: string; args?: string } {
  const out = new Map<string, number | string>();
  pbWalk(buf, "", out);
  const epoch = out.get("5.1.1");
  const name = out.get("5.4.2");
  const args = out.get("5.4.3");
  return {
    ts: typeof epoch === "number" && epoch > 1_000_000_000 ? new Date(epoch * 1000).toISOString() : "",
    name: typeof name === "string" ? name : undefined,
    args: typeof args === "string" ? args : undefined,
  };
}

/** Extract text from a content field that may be a string or an array of blocks. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return blocksOf(content).map((b) => textOf(b)).filter(Boolean).join("\n");
  if (content && typeof content === "object") {
    const o = content as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (o.content !== undefined) return textOf(o.content);
  }
  return "";
}

function blocksOf(content: unknown): Record<string, unknown>[] {
  if (Array.isArray(content)) return content.filter((b): b is Record<string, unknown> => !!b && typeof b === "object");
  if (content && typeof content === "object") return [content as Record<string, unknown>];
  return [];
}

/** The adapter for a harness. */
export function adapterFor(harness: Harness): (path: string, harness: Harness, project: string, opts?: ParseOptions) => Row[] {
  switch (harness) {
    case "pi": return parsePi;
    case "claude": return parseClaude;
    case "codex": return parseCodex;
    case "agy": return parseAgy;
  }
}
