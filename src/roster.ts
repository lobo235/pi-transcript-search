/**
 * The marshal roster join: which LIVE agent a transcript row belongs to.
 *
 * The join is on the SESSION ID, never on cwd — a cwd names a project, not an agent, and two
 * agents in one directory are exactly the case a cwd join gets wrong (it could not say which of
 * two peers in one repository a hit came from). Each harness registers with marshal under an id this
 * module recomputes from the row alone:
 *
 *   pi                    marshal-pi's stableSessionId, `pi-<sha1(transcriptPath).slice(0, 12)>`
 *   claude · codex · agy  the row's own session id, which IS the id it registers under
 *
 * So a hit from a live agent names it, with no live session reachable from the index and no claim
 * file to consult.
 */
import { createHash } from "node:crypto";
import type { Row } from "./row.ts";

export interface RosterEntry {
  nickname: string;
  /** The marshal session id: `pi-<hash>` for pi rows, the harness's own id otherwise. */
  sessionId: string;
}

/** What a row must carry to join: `path` is the transcript file, which is the pi hash input. */
export type RosterJoin = Pick<Row, "harness" | "sessionId" | "path">;

/** The roster keyed by join key. Built once per roster update, read on every hit. */
export type RosterIndex = ReadonlyMap<string, RosterEntry>;

/**
 * marshal-pi's `stableSessionId` (its src/index.ts), computed from the transcript path: the same
 * hash over the same input, so a pi row and its live marshal session share an id without either
 * knowing the other. Verified against the live roster on 2026-12-16 (pi-7970bd439005 →
 * springy-ladybug, pi-897b1a1fd557 → sincere-walrus).
 */
export function piRosterId(transcriptPath: string): string {
  return `pi-${createHash("sha1").update(transcriptPath).digest("hex").slice(0, 12)}`;
}

/** The id a row joins the roster on. */
export function rosterKey(row: RosterJoin): string {
  return row.harness === "pi" ? piRosterId(row.path) : row.sessionId;
}

/** Index a roster by join key. A repeated id is the daemon reporting one session twice; first wins. */
export function indexRoster(entries: readonly RosterEntry[]): RosterIndex {
  const index: Map<string, RosterEntry> = new Map();
  for (const entry of entries) if (!index.has(entry.sessionId)) index.set(entry.sessionId, entry);
  return index;
}

/** The live agent's nickname for a row, or undefined when that session is not live. */
export function nicknameFor(row: RosterJoin, roster: RosterIndex): string | undefined {
  return roster.get(rosterKey(row))?.nickname;
}