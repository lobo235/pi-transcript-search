/**
 * pi-transcript-search — the extension entry point.
 *
 * Wires the per-host FTS5 index (a rebuildable cache over the transcript stores) and registers the
 * one read-only `transcript_search` tool (search / read / thinking). Discovery covers the four
 * default stores AND any operator-configured `extraStores` (config.ts), so a host whose sessions
 * write transcripts to non-default paths (an orchestrator's per-session store, a custom
 * --session-dir, a second harness root) is indexed without forking the package.
 *
 * The config is read fresh on every tool call, so an edit needs no restart.
 */
import { mkdirSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { TranscriptIndex } from "./fts.ts";
import { discoverStores, peekCwd } from "./stores.ts";
import { adapterFor } from "./adapters.ts";
import { gitRepoIdentity, parseOverrideMap, projectFor } from "./project.ts";
import { readConfig } from "./config.ts";
import { registerTool } from "./tool.ts";
import { type RosterEntry } from "./roster.ts";
import { type RosterWire, connectRoster } from "./roster-live.ts";
import type { Row } from "./row.ts";

/**
 * The per-host index location (D57): XDG state, never synced, so each host indexes its OWN
 * transcripts. A persistent file is what makes the tool-call refresh cheap AND makes a second pi
 * session on the same host start warm instead of paying the full cold index again.
 */
export function indexDbPath(): string {
  const state = process.env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state");
  return path.join(state, "pi-transcript-search", "index.db");
}

/**
 * Open the persistent index, falling back to `:memory:` rather than failing the extension: a search
 * aid must never keep a session from starting. A db that cannot be opened or schema'd is a CORRUPT
 * CACHE, and the cache is rebuildable by definition, so it is moved aside once and retried — the
 * next session starts clean instead of failing the same way forever.
 */
export function openIndexDb(file = indexDbPath()): DatabaseSync {
  const open = (): DatabaseSync => {
    mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      // Several agent sessions share one host index: WAL lets readers run beside a writer, and a
      // busy_timeout turns a concurrent rebuild into a wait instead of a "database is locked" error.
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA busy_timeout = 5000");
    } catch (err) {
      // Close BEFORE rethrowing: on Windows an open handle blocks the renameSync below, so an
      // unclosed handle turns "moved aside and retried" into the :memory: fallback.
      db.close();
      throw err;
    }
    return db;
  };
  try {
    return open();
  } catch (err) {
    process.stderr.write(`pi-transcript-search: index ${file} unusable (${String(err)}); moving it aside and starting a fresh index\n`);
  }
  try {
    renameSync(file, `${file}.corrupt-${Date.now()}`);
    return open();
  } catch {
    return new DatabaseSync(":memory:");
  }
}

export default function transcriptSearchExtension(pi: ExtensionAPI): void {
  const index = new TranscriptIndex({
    db: openIndexDb(),
    parse: (filePath, harness, project, opts) => adapterFor(harness)(filePath, harness, project, opts),
  });
  // NO factory-time rebuild: the shared index is persistent and warm, and every `transcript_search`
  // refreshes before querying (tool.ts), so freshness lives where it is observed. Measured 2026-12-17:
  // the factory rebuild re-parsed 4 changed transcripts for 56% of a fresh pi's startup CPU (11.8 s of
  // 21 s), and on a loaded host stretched the session->model_change window to ~129 s.

  // The live marshal roster, filled IN PLACE by the wire below so the tool's reference stays live
  // across updates: a session that goes live or dies is reflected without re-registering the tool.
  const roster = new Map<string, RosterEntry>();
  let stopRoster: RosterWire | undefined;

  // Gate on marshal-pi being LOADED (D79): no marshal, no roster, and no @myko/core connection. Its
  // tools register at factory time, so by session_start every extension has loaded and
  // getAllTools() is the full registry — checking at registerTool time would race the load order.
  pi.on("session_start", async () => {
    if (!pi.getAllTools().some((tool) => tool.name === "marshal_roster")) return;
    stopRoster = await connectRoster(roster);
  });

  pi.on("session_shutdown", async () => {
    stopRoster?.stop();
  });

  const currentProject = gitRepoIdentity(process.cwd()) ?? process.cwd();
  registerTool(pi, {
    index,
    currentProject,
    roster,
    refresh: () => rebuildIndex(index),
  });
}

/** Index any NOT-YET-INDEXED discovered store, then refresh changed ones. Runs lazily before each
 *  `transcript_search` (tool.ts) — NOT at factory time and NOT on every tool call: the shared index
 *  makes one refresh parse only the tail each transcript gained since the last one (bounded by the
 *  new bytes, milliseconds), which is what made the old per-tool_call hook and the factory rebuild
 *  slow. Each new file's cwd is read with a bounded peek (stores.ts) so the project is the
 *  transcript's recorded git identity, not its slug directory. The first refresh after a schema
 *  upgrade also runs the one-time heavy migration (see fts.ts). */
export function rebuildIndex(index: TranscriptIndex): void {
  const config = readConfig();
  const overrides = parseOverrideMap(config.overrides);
  const known = index.knownPaths();
  for (const d of discoverStores(config.extraStores)) {
    if (known.has(d.path)) continue;
    const cwd = d.cwd ?? peekCwd(d.path, d.harness);
    const project = cwd ? projectFor(cwd, overrides) : projectFor(path.dirname(d.path), overrides);
    index.reindexFile(d.path, d.harness, project, d.sessionId ?? "");
  }
  index.refresh();
}

export type { Row };
export type { ExtensionContext };
