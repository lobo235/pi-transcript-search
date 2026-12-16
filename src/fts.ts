/**
 * The per-host SQLite FTS5 index — a REBUILDABLE CACHE, not a store.
 *
 * FTS5 + BM25 ranking, incremental rebuild keyed on (path, size, mtime): a transcript is only
 * re-parsed when its file changed, and because transcripts are append-only only the tail is new.
 * `node:sqlite` (DatabaseSync) is built into Node, so there is no native dependency.
 */
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import type { Harness, Row } from "./row.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rows (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  harness TEXT NOT NULL,
  session_id TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT,
  first_line TEXT,
  address TEXT NOT NULL,
  path TEXT NOT NULL,
  cwd TEXT,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rows_project ON rows(project);
CREATE INDEX IF NOT EXISTS rows_session ON rows(session_id);
CREATE VIRTUAL TABLE IF NOT EXISTS rows_fts USING fts5(
  content, content_rowid=id, tokenize='porter unicode61'
);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  project TEXT NOT NULL,
  session_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL
);
-- The sidecar keeps itself in step with rows, so no call site can pair a delete with a delete
-- and get it wrong. Orphans here are not cosmetic: rows.id allocates max+1, so a stale sidecar
-- rowid collides with the NEXT insert as a bare "constraint failed" — which reached pi as a
-- failed extension load, not a failed search.
CREATE TRIGGER IF NOT EXISTS rows_ai AFTER INSERT ON rows BEGIN
  INSERT INTO rows_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS rows_ad AFTER DELETE ON rows BEGIN
  DELETE FROM rows_fts WHERE rowid = old.id;
END;
`;

/**
 * Drop sidecar rowids above `rows`' max — the only orphans that can collide, and self-maintaining:
 * an orphan only ever matters once it becomes the next id to allocate. Below-max orphans are
 * invisible to `search` (which JOINs rows) and cannot be handed out again, so they are left alone.
 *
 * Probed before it runs: the DELETE is a full sidecar scan (~355 ms on this host's 1.7 GB index)
 * and every session opens the index, while the probe is an indexed lookup (~0.1 ms).
 */
const HAS_ORPHAN = "SELECT 1 FROM rows_fts WHERE rowid > (SELECT COALESCE(MAX(id), 0) FROM rows) LIMIT 1";
const HEAL_ORPHANS =
  "DELETE FROM rows_fts WHERE rowid > (SELECT COALESCE(MAX(id), 0) FROM rows)";

export interface IndexDeps {
  db?: DatabaseSync;
  /** Parse one transcript file into rows. Provided by the adapter layer. */
  parse: (path: string, harness: Harness, project: string) => Row[];
}

export class TranscriptIndex {
  private db: DatabaseSync;
  private parse: IndexDeps["parse"];

  constructor(deps: IndexDeps) {
    this.db = deps.db ?? new DatabaseSync(":memory:");
    this.parse = deps.parse;
    this.db.exec(SCHEMA);
    if (this.db.prepare(HAS_ORPHAN).get()) this.db.exec(HEAL_ORPHANS);
  }

  /** Paths already in the `files` table (used to skip re-indexing unchanged files on a refresh). */
  knownPaths(): Set<string> {
    return new Set((this.db.prepare("SELECT path FROM files").all() as { path: string }[]).map((r) => r.path));
  }

  /** Row + file counts per harness (optionally scoped to one project) — the coverage view. */
  harnessCounts(project?: string): { harness: Harness; rows: number; files: number }[] {
    const sql = project
      ? "SELECT harness, COUNT(*) AS rows, COUNT(DISTINCT path) AS files FROM rows WHERE project = ? GROUP BY harness"
      : "SELECT harness, COUNT(*) AS rows, COUNT(DISTINCT path) AS files FROM rows GROUP BY harness";
    const args = project === undefined ? [] : [project];
    return this.db.prepare(sql).all(...args) as { harness: Harness; rows: number; files: number }[];
  }

  /** Re-index any file whose (size, mtime) changed. Returns the number of files re-indexed. */
  refresh(): number {
    let reindexed = 0;
    const known = this.db
      .prepare("SELECT path, harness, project, session_id, size, mtime FROM files")
      .all() as { path: string; harness: Harness; project: string; session_id: string; size: number; mtime: number }[];
    for (const k of known) {
      let st;
      try { st = statSync(k.path); } catch { st = undefined; }
      if (!st) {
        // The file is gone: drop its bookkeeping AND its rows (the delete trigger drops the sidecar).
        this.db.prepare("DELETE FROM rows WHERE path = ?").run(k.path);
        this.db.prepare("DELETE FROM files WHERE path = ?").run(k.path);
        continue;
      }
      if (st.size !== k.size || Math.floor(st.mtimeMs) !== k.mtime) {
        this.reindexFile(k.path, k.harness, k.project, k.session_id);
        reindexed++;
      }
    }
    return reindexed;
  }

  /** Index one file (replacing any existing rows for it). Used by refresh and by warm-index. */
  reindexFile(path: string, harness: Harness, project: string, sessionId: string): void {
    const st = statSync(path);
    const mtime = Math.floor(st.mtimeMs);
    // Parsing reads no database, so it happens BEFORE the write lock: the lock covers only the
    // replace, not the seconds of reading a multi-gigabyte transcript.
    const rows = this.parse(path, harness, project);
    // Prepared ONCE (a 2 GB transcript yields ~70k rows; re-preparing per row dominated the cold
    // index) and written inside ONE transaction (each autocommitted INSERT was its own fsync).
    const ins = this.db.prepare(
      `INSERT INTO rows (project, harness, session_id, timestamp, kind, content, status, first_line, address, path, cwd, size, mtime)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insFile = this.db.prepare(
      `INSERT INTO files (path, harness, project, session_id, size, mtime) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET harness=excluded.harness, project=excluded.project, session_id=excluded.session_id, size=excluded.size, mtime=excluded.mtime`,
    );
    // BEGIN IMMEDIATE takes the write lock UP FRONT, so a second session replacing the same
    // transcript cannot read a stale id set and hand the same rowids out twice. IMMEDIATE, not
    // deferred: a deferred transaction that reads first fails to upgrade with SQLITE_BUSY_SNAPSHOT,
    // which busy_timeout does not retry.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM rows WHERE path = ?").run(path);
      for (const r of rows) {
        ins.run(r.project, r.harness, r.sessionId, r.timestamp, r.kind, r.content, r.status ?? null, r.firstLine ?? null, r.address, path, r.cwd ?? null, st.size, mtime);
      }
      insFile.run(path, harness, project, sessionId, st.size, mtime);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * FTS5 + BM25 search, scoped to one project. Returns rows ordered by bm25 (best first), capped.
   * `liveSessionIds` is joined by the caller to attach the marshal nickname (see roster.ts).
   */
  search(project: string, query: string, limit: number): (Row & { rank: number })[] {
    const sql = `
      SELECT r.id, r.project, r.harness, r.session_id AS sessionId, r.timestamp, r.kind,
             r.content, r.status, r.first_line AS firstLine, r.address, r.path, r.cwd,
             bm25(rows_fts) AS rank
      FROM rows_fts JOIN rows r ON r.id = rows_fts.rowid
      WHERE rows_fts MATCH ? AND r.project = ?
      ORDER BY rank
      LIMIT ?`;
    return (this.db.prepare(sql).all(query, project, limit) as unknown as (Row & { rank: number })[]);
  }

  /** Fetch the full row(s) for an address (the `read` action). */
  byAddress(path: string, address: string): Row[] {
    const sql = `SELECT project, harness, session_id AS sessionId, timestamp, kind, content,
                        status, first_line AS firstLine, address, path, cwd
                 FROM rows WHERE path = ? AND address = ?`;
    return this.db.prepare(sql).all(path, address) as unknown as Row[];
  }

  close(): void { this.db.close(); }
}
