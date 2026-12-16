/**
 * Store discovery: find every transcript on this host across the four harnesses, and pair each
 * with the project (git-repo identity) and session id it belongs to.
 *
 * pi:      ~/.pi/agent/sessions/--<cwd-slug>--/*.jsonl   (first line carries id + cwd)
 *          + an orchestrator's per-session store agents/<session>/--<cwd-slug>--/*.jsonl
 * claude:  ~/.claude/projects/-<cwd-slug>/*.jsonl        (sessionId on entries)
 * codex:   ~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl (session_meta payload carries cwd)
 * agy:     ~/.gemini/antigravity-cli/conversations/*.db  (SQLite; cwd in a metadata blob)
 *
 * PLUS any operator-configured `extraStores` (config.ts), scanned recursively — that is how a host
 * whose sessions write transcripts somewhere non-default (a custom --session-dir, a second harness
 * root) is indexed without forking the package.
 */
import { readdirSync, existsSync, statSync, openSync, readSync, closeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Harness } from "./row.ts";
import type { ExtraStore } from "./config.ts";
import { peekAgyCwd } from "./adapters.ts";

export interface Discovered {
  path: string;
  harness: Harness;
  /** The transcript's recorded cwd, when the format carries one (all four do, via peekCwd). */
  cwd?: string;
  /** The transcript's own session id, when cheaply available before parsing. */
  sessionId?: string;
}

const HOME = os.homedir();

/** How much of a JSONL transcript to read looking for its cwd. pi/codex carry it on line 1 and
 *  claude on its first `attachment` entry (~line 9, ~5 KiB), so 64 KiB always catches it. */
const CWD_PEEK_BYTES = 65536;

/**
 * The transcript's recorded cwd, read CHEAPLY before a full parse — project scoping needs it and
 * the adapter would otherwise re-read the whole file to find it. pi/codex/claude: a bounded
 * head-read for the first cwd-bearing line (pi `o.cwd`, codex `payload.cwd`, claude `o.cwd`).
 * agy: its trajectory metadata blob. Undefined when unreadable; the caller then scopes on the
 * transcript's parent directory.
 */
export function peekCwd(filePath: string, harness: Harness): string | undefined {
  if (harness === "agy") return peekAgyCwd(filePath);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(CWD_PEEK_BYTES);
    const n = readSync(fd, buf, 0, CWD_PEEK_BYTES, 0);
    for (const line of buf.toString("utf8", 0, n).split("\n")) {
      if (!line.trim()) continue;
      let o: Record<string, unknown>;
      try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; } // a truncated tail line
      const payload = o.payload as Record<string, unknown> | undefined;
      const cwd = o.cwd ?? payload?.cwd;
      if (cwd) return String(cwd);
    }
  } catch {
    /* unreadable: no cwd, scope falls back to the parent dir */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}

function listJsonl(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** Enumerate every transcript file on this host: the four default stores plus any extra locations. */
export function discoverStores(extraStores: ExtraStore[] = []): Discovered[] {
  const out: Discovered[] = [];
  const piRoot = path.join(HOME, ".pi/agent/sessions");
  if (existsSync(piRoot)) {
    for (const slug of readdirSync(piRoot)) {
      // The default flat store (--<cwd-slug>--/) AND an orchestrator's per-session store (agents/<session>/--<cwd-slug>--/).
      for (const f of listJsonl(path.join(piRoot, slug))) out.push({ path: f, harness: "pi" });
      const agentsDir = path.join(piRoot, slug, "agents");
      if (existsSync(agentsDir)) {
        for (const session of readdirSync(agentsDir)) {
          const sessionRoot = path.join(agentsDir, session);
          let slugs: string[];
          try { slugs = readdirSync(sessionRoot); } catch { continue; }
          for (const s of slugs) {
            for (const f of listJsonl(path.join(sessionRoot, s))) out.push({ path: f, harness: "pi" });
          }
        }
      }
    }
  }
  const claudeRoot = path.join(HOME, ".claude/projects");
  if (existsSync(claudeRoot)) {
    for (const slug of readdirSync(claudeRoot)) {
      for (const f of listJsonl(path.join(claudeRoot, slug))) out.push({ path: f, harness: "claude" });
    }
  }
  const codexRoot = path.join(HOME, ".codex/sessions");
  if (existsSync(codexRoot)) {
    for (const year of readdirSync(codexRoot)) {
      const ydir = path.join(codexRoot, year);
      let months: string[];
      try { months = readdirSync(ydir); } catch { continue; }
      for (const month of months) {
        for (const day of readdirSync(path.join(ydir, month))) {
          for (const f of listJsonl(path.join(ydir, month, day))) out.push({ path: f, harness: "codex" });
        }
      }
    }
  }
  const agyRoot = path.join(HOME, ".gemini/antigravity-cli/conversations");
  if (existsSync(agyRoot)) {
    for (const f of readdirSync(agyRoot)) {
      if (f.endsWith(".db")) out.push({ path: path.join(agyRoot, f), harness: "agy" });
    }
  }
  // Extra operator-configured locations, scanned recursively for the harness's transcript files.
  for (const store of extraStores) {
    for (const f of scanRecursive(store.path, store.harness ?? "pi")) out.push(f);
  }
  return out;
}

/** Recursively collect transcript files under a directory (jsonl for the JSONL harnesses, db for agy). */
function scanRecursive(dir: string, harness: Harness): Discovered[] {
  const out: Discovered[] = [];
  if (!existsSync(dir)) return out;
  let st;
  try { st = statSync(dir); } catch { return out; }
  if (!st.isDirectory()) return out;
  const ext = harness === "agy" ? ".db" : ".jsonl";
  const walk = (d: string): void => {
    let entries: string[];
    try { entries = readdirSync(d); } catch { return; }
    for (const name of entries) {
      const full = path.join(d, name);
      let s;
      try { s = statSync(full); } catch { continue; }
      if (s.isDirectory()) walk(full);
      else if (name.endsWith(ext)) out.push({ path: full, harness });
    }
  };
  walk(dir);
  return out;
}
