/**
 * The normalized row shape every harness adapter produces, and the index that stores it.
 *
 * A row is ONE searchable unit of a transcript: a message, a tool call, or a tool result.
 * Thinking blocks are NOT rows (addressable-only — the `thinking` action fetches them from the
 * raw file). The index is a rebuildable CACHE: transcripts are the source of truth, so a stale
 * or lost index is repaired by rebuilding, never by re-recording.
 */

/** Which harness produced a transcript. */
export type Harness = "pi" | "claude" | "codex" | "agy";

/** What kind of content a row carries. Drives which actions can read it back. */
export type RowKind = "message" | "tool_call" | "tool_result";

/**
 * One indexed unit. `address` is the stable key the `read` and `thinking` actions use to fetch
 * the full content from the raw file — an opaque per-adapter token (a line/byte offset, a SQLite
 * rowid), never parsed by the tool.
 */
export interface Row {
  /** Git-repo identity of the transcript's project (git rev-parse --git-common-dir), or the override. */
  project: string;
  harness: Harness;
  /** The transcript's own id (pi session id, claude sessionId, codex session_id, agy conversation id). */
  sessionId: string;
  /** ISO-8601 timestamp of the unit, so a hit says WHEN it happened. */
  timestamp: string;
  kind: RowKind;
  /** The searchable text: message text, or a tool call's name+args, or a bounded tool result. */
  content: string;
  /** Outcome of the step this row came from: exit code (bash), isError (MCP), or undefined. */
  status?: string;
  /** Short first line of a tool result's output, so a hit shows what happened without a second call. */
  firstLine?: string;
  /** Opaque address the read/thinking actions key on. */
  address: string;
  /** Raw file path the address resolves against (for read/thinking). */
  path: string;
  /** Byte offset of the raw line this row came from (undefined for agy, whose store is SQLite). */
  sourceOffset?: number;
  /**
   * The transcript's recorded working directory (pi/codex carry it; claude/agy best-effort). The
   * marshal nickname join bridges on this: cwd selects the project, the claim file picks WHICH agent
   * among those sharing a cwd. Undefined when the format does not carry one.
   */
  cwd?: string;
}

/** A search hit: a row plus its BM25 rank and the live marshal nickname when the session is live. */
export interface Hit extends Row {
  rank: number;
  /** Live marshal nickname when this row's session is a live agent on this host; else undefined. */
  nickname?: string;
}
