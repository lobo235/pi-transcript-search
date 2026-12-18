/**
 * The `transcript_search` tool: ONE read-only pi tool with three actions (search / read / thinking),
 * sharing one FTS5 index and one address scheme so they cannot drift.
 *
 * search — project-scoped FTS5 + BM25 over every harness; outcome-rich hits (status + first line)
 *          plus a Date/Time, and the live marshal nickname when the session is live.
 * read   — the full content of a message / tool call / tool result by its address.
 * thinking — the thinking block(s) around an address, fetched from the raw file (addressable-only,
 *          never searched).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { TranscriptIndex } from "./fts.ts";
import { readLines, readLinesAt } from "./adapters.ts";
import { type RosterIndex, nicknameFor } from "./roster.ts";
import type { Row } from "./row.ts";

const TOOL = "transcript_search";
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const PARAMETERS = Type.Object({
  action: Type.Union([Type.Literal("search"), Type.Literal("read"), Type.Literal("thinking")], {
    description: "search: query the project's transcripts. read: full content of one hit by address. thinking: the thinking block(s) around an address.",
  }),
  query: Type.Optional(Type.String({ description: "search: the FTS5 query (terms are ANDed by the porter tokenizer). Required for action=search." })),
  project: Type.Optional(Type.String({ description: "search: the project to scope to. Defaults to the current session's project (git-repo identity)." })),
  address: Type.Optional(Type.String({ description: "read/thinking: the hit's address (e.g. L42). Required for action=read and action=thinking." })),
  path: Type.Optional(Type.String({ description: "read/thinking: the hit's raw file path. Required for action=read and action=thinking." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, description: `search: max hits (default ${DEFAULT_LIMIT}).` })),
});

export interface ToolDeps {
  index: TranscriptIndex;
  currentProject: string;
  /**
   * The live marshal roster, keyed by session id (roster.ts). Held by REFERENCE: the live wire
   * clears and refills the same Map, so a session that goes live or dies is reflected without
   * re-registering the tool.
   */
  roster: RosterIndex;
  /** Re-index changed transcripts. Called before each search so results are up-to-the-minute,
   *  instead of on every tool call (a shared-index refresh re-parses every transcript that grew). */
  refresh: () => void;
}

export function registerTool(pi: ExtensionAPI, deps: ToolDeps): void {
  pi.registerTool({
    name: TOOL,
    label: "Transcript search",
    description:
      "Search every agent's past transcripts on this host (pi, Claude Code, codex/cwc, agy) for the current project, with per-message thinking access. " +
      "action=search finds messages and tool calls (BM25-ranked, outcome-rich: each hit carries the step's status, a first line of output, and a Date/Time; a hit from a live agent names it so you can DM it). " +
      "action=read fetches one hit's full content by address. action=thinking fetches the thinking block(s) around an address. Thinking is never searched — only read.",
    promptGuidelines: [
      "Before re-deriving how something was done in a project, search the project's transcripts with `transcript_search` (action=search, query=…) — it covers every harness, not just pi.",
      "A search hit carries the step's outcome and timestamp; read a hit (action=read) for full content, or action=thinking for the reasoning behind it.",
    ],
    parameters: PARAMETERS,
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx: ExtensionContext) {
      const { action, query, address, path, limit } = params as {
        action: "search" | "read" | "thinking"; query?: string; address?: string; path?: string; limit?: number;
      };
      if (action === "search") {
        if (!query) return text("`query` is required for action=search.");
        deps.refresh();
        const project = (params as { project?: string }).project ?? deps.currentProject;
        const bounded = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT));
        const hits = deps.index.search(project, query, bounded);
        if (hits.length === 0) return text(`No hits for "${query}" in project ${project}.`);
        const lines = hits.map((h) => formatHit(h, deps));
        return text(lines.join("\n\n"));
      }
      if (action === "read" || action === "thinking") {
        if (!address || !path) return text("`address` and `path` are required for action=read/thinking.");
        if (action === "read") {
          const rows = deps.index.byAddress(path, address);
          if (rows.length === 0) return text(`No row at ${path} ${address}.`);
          return text(rows.map(formatFull).join("\n\n"));
        }
        const rows = deps.index.byAddress(path, address);
        return text(thinkingAround(path, address, rows[0]?.sourceOffset));
      }
      return text(`Unknown action: ${String(action)}.`);
    },
  });
}

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }], details: { total: 0, shown: 0 } };
}

function formatHit(h: Row & { rank: number }, deps: ToolDeps): string {
  const nick = nicknameFor(h, deps.roster);
  const when = h.timestamp ? ` · ${h.timestamp}` : "";
  const who = nick ? ` · live: ${nick}` : "";
  const status = h.status ? ` · ${h.status}` : "";
  const head = `[${h.harness}/${h.kind}] ${h.sessionId.slice(0, 8)}${when}${status}${who} · rank ${h.rank.toFixed(2)} · ${h.address}`;
  const body = h.firstLine ? `${h.content.slice(0, 300)}\n    ↳ ${h.firstLine}` : h.content.slice(0, 300);
  return `${head}\n${body}`;
}

function formatFull(r: Row): string {
  const status = r.status ? ` · ${r.status}` : "";
  return `[${r.harness}/${r.kind}] ${r.sessionId.slice(0, 8)} · ${r.timestamp}${status} · ${r.address}\n${r.content}`;
}

/** Fetch the thinking block(s) for an address. With a stored source offset that is ONE seek + read
 *  of the row's raw line; rows indexed before offsets existed fall back to streaming the file. */
function thinkingAround(path: string, address: string, sourceOffset?: number): string {
  try {
    if (sourceOffset != null) {
      const out: string[] = [];
      for (const ln of readLinesAt(path, sourceOffset)) {
        if (!ln.complete) break;
        try {
          out.push(...thinkingBlocksOf(JSON.parse(ln.text) as Record<string, unknown>));
        } catch {
          /* not a JSON line */
        }
        break; // the row's own line
      }
      return out.length ? out.join("\n\n---\n\n") : `No thinking blocks found at ${address} in ${path}.`;
    }
    const out: string[] = [];
    for (const line of readLines(path)) {
      if (!line.trim()) continue;
      let o: Record<string, unknown>;
      try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      out.push(...thinkingBlocksOf(o));
    }
    return out.length ? out.join("\n\n---\n\n") : `No thinking blocks found in ${path}.`;
  } catch (err) {
    return `Could not read ${path}: ${String(err)}`;
  }
}

/** The thinking blocks inside one transcript entry: a top-level thinking string, the message's
 *  thinking, or thinking/reasoning blocks in its content arrays (pi, claude). */
function thinkingBlocksOf(o: Record<string, unknown>): string[] {
  const out: string[] = [];
  const fromBlocks = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.trim()) out.push(v);
      return;
    }
    if (!Array.isArray(v)) return;
    for (const b of v) {
      const blk = b as Record<string, unknown> | null;
      if (!blk || typeof blk !== "object") continue;
      if (blk.type !== "thinking" && blk.type !== "reasoning") continue;
      const t = blk.thinking ?? blk.text ?? blk.summary;
      if (typeof t === "string" && t.trim()) out.push(t);
    }
  };
  fromBlocks(o.thinking);
  const msg = o.message as Record<string, unknown> | undefined;
  if (msg) {
    fromBlocks(msg.thinking);
    fromBlocks(msg.content);
  }
  fromBlocks(o.content);
  return out;
}
