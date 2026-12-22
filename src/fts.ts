/**
 * The per-host SQLite FTS5 index — a REBUILDABLE CACHE, not a store.
 *
 * FTS5 + BM25 ranking, incremental re-index keyed on (path, size, mtime): a transcript is only
 * revisited when its file changed, and because JSONL transcripts are append-only only the TAIL is
 * parsed (guarded by a head + boundary fingerprint; a rewrite or a shrunken file re-parses it whole).
 * `node:sqlite` (DatabaseSync) is built into Node, so there is no native dependency.
 */
import { DatabaseSync } from "node:sqlite";
import { closeSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import type { Harness, Row } from "./row.ts";
import type { ParseOptions } from "./adapters.ts";

/** Schema version in PRAGMA user_version: 1 = cheap columns seeded, 2 = tail + offsets + external FTS. */
const SCHEMA_VERSION = 2;
/** Bytes of the file head hashed to detect a rewrite. */
const HEAD_BYTES = 4096;
/** Bytes just before the indexed boundary hashed to detect a rewrite past the head window. */
const BOUNDARY_BYTES = 64;

const BASE_TABLES = `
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
  mtime INTEGER NOT NULL,
  source_offset INTEGER
);
CREATE INDEX IF NOT EXISTS rows_project ON rows(project);
CREATE INDEX IF NOT EXISTS rows_session ON rows(session_id);
CREATE INDEX IF NOT EXISTS rows_path ON rows(path);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  project TEXT NOT NULL,
  session_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  indexed_bytes INTEGER,
  row_seq INTEGER,
  head_hash TEXT,
  boundary_hash TEXT
);
`;

/** External-content FTS: the text lives in rows, only the inverted index is stored here. */
const FTS_TABLE = `
CREATE VIRTUAL TABLE IF NOT EXISTS rows_fts USING fts5(
  content, content='rows', content_rowid='id', tokenize='porter unicode61'
);
`;

/** The sidecar keeps itself in step with rows, so no call site can pair a delete with a delete and
 *  get it wrong. The delete trigger carries old.content because FTS5 external-content deletes need
 *  the original text. Orphans here are not cosmetic: rows.id allocates max+1, so a stale sidecar
 *  rowid collides with the NEXT insert as a bare "constraint failed" — which reached pi as a
 *  failed extension load, not a failed search. */
const FTS_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS rows_ai AFTER INSERT ON rows BEGIN
  INSERT INTO rows_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS rows_ad AFTER DELETE ON rows BEGIN
  INSERT INTO rows_fts(rows_fts, rowid, content) VALUES('delete', old.id, old.content);
END;
`;

const INSERT_ROW = `INSERT INTO rows (project, harness, session_id, timestamp, kind, content, status, first_line, address, path, cwd, size, mtime, source_offset)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Probe for sidecar rowids above `rows`' max — the only orphans that can collide (an orphan only
 * ever matters once it becomes the next id to allocate). Probed on the docsize shadow table, since
 * an external-content FTS does not expose rowids that have no rows row; ~0.1 ms.
 */
const HAS_ORPHAN = "SELECT 1 FROM rows_fts_docsize WHERE id > (SELECT COALESCE(MAX(id), 0) FROM rows) LIMIT 1";

export interface IndexDeps {
  db?: DatabaseSync;
  /** Parse one transcript file into rows. Provided by the adapter layer. */
  parse: (path: string, harness: Harness, project: string, opts?: ParseOptions) => Row[];
}

interface FileRow {
  path: string;
  harness: Harness;
  project: string;
  session_id: string;
  size: number;
  mtime: number;
  indexed_bytes: number | null;
  row_seq: number | null;
  head_hash: string | null;
  boundary_hash: string | null;
}

function readRange(path: string, start: number, end: number): Buffer {
  const len = Math.max(0, end - start);
  const buf = Buffer.alloc(len);
  if (len === 0) return buf;
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, len, start);
  } finally {
    closeSync(fd);
  }
  return buf;
}

function hashRange(path: string, start: number, end: number): string {
  return createHash("sha1").update(readRange(path, start, end)).digest("hex");
}

function readByte(path: string, pos: number): number {
  const b = readRange(path, pos, pos + 1);
  return b.length ? b[0] : -1;
}

/** Byte offset just past the last newline in the file (0 when there is none). */
function lastLineEnd(path: string, size: number): number {
  const CHUNK = 1 << 16;
  if (size <= 0) return 0;
  const fd = openSync(path, "r");
  try {
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      const idx = buf.lastIndexOf(0x0a);
      if (idx !== -1) return start + idx + 1;
      end = start;
    }
    return 0;
  } finally {
    closeSync(fd);
  }
}

/** Seed a file's tail-tracking columns from its existing (fully indexed) state. */
function seedFromFile(path: string, knownSize: number): {
  indexedBytes: number | null;
  headHash: string | null;
  boundaryHash: string | null;
} {
  const none = { indexedBytes: null, headHash: null, boundaryHash: null };
  let st: Stats;
  try {
    st = statSync(path);
  } catch {
    return none;
  }
  if (st.size < knownSize || knownSize <= 0) return none;
  try {
    if (readByte(path, knownSize - 1) !== 0x0a) return none;
    return {
      indexedBytes: knownSize,
      headHash: hashRange(path, 0, Math.min(HEAD_BYTES, knownSize)),
      boundaryHash: hashRange(path, Math.max(0, knownSize - BOUNDARY_BYTES), knownSize),
    };
  } catch {
    return none;
  }
}

/**
 * FTS5's query parser, not the tokenizer, is what chokes on ordinary words: a bare `-` is the NOT
 * operator (and a column separator inside an identifier), and a `.` is syntax, so a hyphenated or
 * dotted term like `web-node` or `x402-list.com` fails with "no such column" or a parse error before
 * `porter unicode61` ever sees it. Quote each such token into a phrase; leave barewords, already-
 * quoted phrases, the AND/OR/NOT/NEAR operators, parens and trailing `*` prefix wildcards alone. A
 * leading `-` stays the NOT operator. Exported for tests.
 */
export function sanitizeFtsQuery(query: string): string {
  return query.replace(/("(?:[^"]|"")*"|'(?:[^']|'')*'|[^\s"'()]+)/g, (token) => {
    if (token[0] === '"' || token[0] === "'") return token; // an already-quoted phrase, verbatim
    const wild = token.endsWith("*") ? "*" : ""; // a prefix wildcard rides outside the quotes
    const core = wild ? token.slice(0, -1) : token;
    if (core === "" || /^-?[A-Za-z0-9_]+$/.test(core)) return token; // bare "*" or a safe bareword
    const neg = core.startsWith("-") ? "-" : ""; // keep a leading NOT operator outside the phrase
    const body = neg ? core.slice(1) : core;
    if (body === "") return token;
    return `${neg}"${body.replace(/"/g, '""')}"${wild}`;
  });
}

export class TranscriptIndex {
  private db: DatabaseSync;
  private parse: IndexDeps["parse"];

  constructor(deps: IndexDeps) {
    this.db = deps.db ?? new DatabaseSync(":memory:");
    this.parse = deps.parse;
    this.ensureSchema();
    if (this.db.prepare(HAS_ORPHAN).get()) {
      // Only an older build that died mid-write can leave an orphan: with external-content FTS the
      // repair is a rebuild; the legacy (content-stored) table deletes the stale rowids.
      if (this.userVersion() >= SCHEMA_VERSION) this.db.exec("INSERT INTO rows_fts(rows_fts) VALUES('rebuild')");
      else this.db.exec("DELETE FROM rows_fts WHERE rowid > (SELECT COALESCE(MAX(id), 0) FROM rows)");
    }
  }

  private userVersion(): number {
    const r = this.db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
    return Number(r?.user_version ?? 0);
  }

  private setUserVersion(v: number): void {
    this.db.exec(`PRAGMA user_version = ${v}`);
  }

  /**
   * Fresh index: create the current schema outright. Existing index: run the cheap migration (new
   * columns, rows_path, seeding existing files); the heavy backfill happens on the first refresh.
   */
  private ensureSchema(): void {
    const hasRows = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rows'").get() !== undefined;
    if (!hasRows) {
      this.db.exec(BASE_TABLES + FTS_TABLE + FTS_TRIGGERS);
      this.setUserVersion(SCHEMA_VERSION);
      return;
    }
    if (this.userVersion() < 1) {
      this.migrateCheap();
      this.setUserVersion(1);
    }
  }

  /** v0 -> v1: add the tail-tracking columns, index rows(path), seed every existing file so its
   *  next change is a tail parse instead of a full re-parse. Seconds, not minutes. */
  private migrateCheap(): void {
    const cols = (table: string): Set<string> =>
      new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    const filesCols = cols("files");
    const rowsCols = cols("rows");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [name, type] of [
        ["indexed_bytes", "INTEGER"],
        ["row_seq", "INTEGER"],
        ["head_hash", "TEXT"],
        ["boundary_hash", "TEXT"],
      ] as const) {
        if (!filesCols.has(name)) this.db.exec(`ALTER TABLE files ADD COLUMN ${name} ${type}`);
      }
      if (!rowsCols.has("source_offset")) this.db.exec("ALTER TABLE rows ADD COLUMN source_offset INTEGER");
      this.db.exec("CREATE INDEX IF NOT EXISTS rows_path ON rows(path)");
      const files = this.db.prepare("SELECT path, size FROM files").all() as { path: string; size: number }[];
      const countRows = this.db.prepare("SELECT COUNT(*) AS n FROM rows WHERE path = ?");
      const upd = this.db.prepare(
        "UPDATE files SET row_seq = ?, indexed_bytes = ?, head_hash = ?, boundary_hash = ? WHERE path = ?",
      );
      for (const f of files) {
        const rowSeq = Number((countRows.get(f.path) as { n: number }).n);
        const seed = seedFromFile(f.path, f.size);
        upd.run(rowSeq, seed.indexedBytes, seed.headHash, seed.boundaryHash, f.path);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * v1 -> v2, the one-time heavy pass (runs on the first refresh after the cheap migration): re-parse
   * every known transcript so its rows carry source_offset, switch rows_fts to external content,
   * rebuild it, VACUUM the index and truncate the WAL.
   */
  private migrateHeavy(): void {
    this.db.exec("DROP TRIGGER IF EXISTS rows_ai; DROP TRIGGER IF EXISTS rows_ad; DROP TABLE IF EXISTS rows_fts;");
    const known = this.db.prepare("SELECT path, harness, project, session_id FROM files").all() as {
      path: string;
      harness: Harness;
      project: string;
      session_id: string;
    }[];
    for (const k of known) {
      try {
        statSync(k.path);
      } catch {
        this.db.prepare("DELETE FROM rows WHERE path = ?").run(k.path);
        this.db.prepare("DELETE FROM files WHERE path = ?").run(k.path);
        continue;
      }
      this.reindexFile(k.path, k.harness, k.project, k.session_id);
    }
    this.db.exec(FTS_TABLE + FTS_TRIGGERS);
    this.db.exec("INSERT INTO rows_fts(rows_fts) VALUES('rebuild')");
    this.db.exec("VACUUM");
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* non-WAL / in-memory */
    }
    this.setUserVersion(SCHEMA_VERSION);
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
    if (this.userVersion() < SCHEMA_VERSION) this.migrateHeavy();
    let reindexed = 0;
    const known = this.db
      .prepare(
        "SELECT path, harness, project, session_id, size, mtime, indexed_bytes, row_seq, head_hash, boundary_hash FROM files",
      )
      .all() as unknown as FileRow[];
    for (const k of known) {
      let st: Stats | undefined;
      try {
        st = statSync(k.path);
      } catch {
        st = undefined;
      }
      if (!st) {
        // The file is gone: drop its bookkeeping AND its rows (the delete trigger drops the sidecar).
        this.db.prepare("DELETE FROM rows WHERE path = ?").run(k.path);
        this.db.prepare("DELETE FROM files WHERE path = ?").run(k.path);
        continue;
      }
      if (st.size !== k.size || Math.floor(st.mtimeMs) !== k.mtime) {
        if (!this.appendTail(k, st)) this.reindexFile(k.path, k.harness, k.project, k.session_id);
        reindexed++;
      }
    }
    return reindexed;
  }

  /**
   * Index only the bytes appended since the last refresh. Returns false when the file must be
   * re-parsed whole: it shrank, its head/boundary fingerprint changed (a rewrite), it was never
   * seeded, its stored rows disagree with the file's bookkeeping, or it is agy (SQLite, whose steps
   * are updated in place — not append-only).
   */
  private appendTail(k: FileRow, st: Stats): boolean {
    if (k.harness === "agy") return false;
    const ib = k.indexed_bytes;
    const seq = k.row_seq;
    if (ib == null || seq == null || !k.head_hash || !k.boundary_hash) return false;
    if (st.size < ib) return false;
    try {
      if (hashRange(k.path, 0, Math.min(HEAD_BYTES, ib)) !== k.head_hash) return false;
      if (ib > 0 && hashRange(k.path, Math.max(0, ib - BOUNDARY_BYTES), ib) !== k.boundary_hash) return false;
    } catch {
      return false;
    }
    // Self-heal: an older build sharing this index can rewrite a file's rows (no source offsets,
    // addresses restarting at L0) while leaving files.row_seq/indexed_bytes untouched. Appending
    // onto those rows would duplicate addresses and lose offsets, so verify the stored rows match
    // the bookkeeping and fall back to a full re-parse when they do not.
    const actual = Number((this.db.prepare("SELECT COUNT(*) AS n FROM rows WHERE path = ?").get(k.path) as { n: number }).n);
    if (actual !== seq) return false;
    if (this.db.prepare("SELECT 1 FROM rows WHERE path = ? AND source_offset IS NULL LIMIT 1").get(k.path)) return false;

    const last = this.db
      .prepare("SELECT cwd, timestamp FROM rows WHERE path = ? ORDER BY id DESC LIMIT 1")
      .get(k.path) as { cwd?: string | null; timestamp?: string } | undefined;
    const rows = this.parse(k.path, k.harness, k.project, {
      fromByte: ib,
      seq,
      sessionId: k.session_id,
      cwd: last?.cwd ?? undefined,
      timestamp: last?.timestamp ?? "",
    });
    const end = lastLineEnd(k.path, st.size);
    const mtime = Math.floor(st.mtimeMs);

    if (rows.length === 0 && end === ib) {
      // Only a partial trailing line (not a line yet) or an mtime touch: nothing to add.
      this.db.prepare("UPDATE files SET size = ?, mtime = ? WHERE path = ?").run(st.size, mtime, k.path);
      return true;
    }
    const headHash = hashRange(k.path, 0, Math.min(HEAD_BYTES, Math.max(end, ib)));
    const boundaryHash = end > 0 ? hashRange(k.path, Math.max(0, end - BOUNDARY_BYTES), end) : k.boundary_hash;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ins = this.db.prepare(INSERT_ROW);
      for (const r of rows) {
        ins.run(
          r.project, r.harness, r.sessionId, r.timestamp, r.kind, r.content, r.status ?? null,
          r.firstLine ?? null, r.address, k.path, r.cwd ?? null, st.size, mtime, r.sourceOffset ?? null,
        );
      }
      this.db
        .prepare(
          "UPDATE files SET size = ?, mtime = ?, indexed_bytes = ?, row_seq = ?, head_hash = ?, boundary_hash = ? WHERE path = ?",
        )
        .run(st.size, mtime, end, seq + rows.length, headHash, boundaryHash, k.path);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return true;
  }

  /** Index one file (replacing any existing rows for it). Used by refresh and by warm-index. */
  reindexFile(path: string, harness: Harness, project: string, sessionId: string): void {
    const st = statSync(path);
    const mtime = Math.floor(st.mtimeMs);
    // Parsing reads no database, so it happens BEFORE the write lock: the lock covers only the
    // replace, not the seconds of reading a multi-gigabyte transcript.
    const rows = this.parse(path, harness, project, { seq: 0 });
    const indexedBytes = harness === "agy" ? null : lastLineEnd(path, st.size);
    const headHash = indexedBytes == null ? null : hashRange(path, 0, Math.min(HEAD_BYTES, indexedBytes));
    const boundaryHash = indexedBytes == null || indexedBytes === 0
      ? null
      : hashRange(path, Math.max(0, indexedBytes - BOUNDARY_BYTES), indexedBytes);
    // Prepared ONCE (a 2 GB transcript yields ~70k rows; re-preparing per row dominated the cold
    // index) and written inside ONE transaction (each autocommitted INSERT was its own fsync).
    const ins = this.db.prepare(INSERT_ROW);
    const insFile = this.db.prepare(
      `INSERT INTO files (path, harness, project, session_id, size, mtime, indexed_bytes, row_seq, head_hash, boundary_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET harness=excluded.harness, project=excluded.project, session_id=excluded.session_id,
         size=excluded.size, mtime=excluded.mtime, indexed_bytes=excluded.indexed_bytes, row_seq=excluded.row_seq,
         head_hash=excluded.head_hash, boundary_hash=excluded.boundary_hash`,
    );
    // BEGIN IMMEDIATE takes the write lock UP FRONT, so a second session replacing the same
    // transcript cannot read a stale id set and hand the same rowids out twice. IMMEDIATE, not
    // deferred: a deferred transaction that reads first fails to upgrade with SQLITE_BUSY_SNAPSHOT,
    // which busy_timeout does not retry.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM rows WHERE path = ?").run(path);
      for (const r of rows) {
        ins.run(
          r.project, r.harness, r.sessionId, r.timestamp, r.kind, r.content, r.status ?? null,
          r.firstLine ?? null, r.address, path, r.cwd ?? null, st.size, mtime, r.sourceOffset ?? null,
        );
      }
      insFile.run(path, harness, project, sessionId, st.size, mtime, indexedBytes, rows.length, headHash, boundaryHash);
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
    return (this.db.prepare(sql).all(sanitizeFtsQuery(query), project, limit) as unknown as (Row & { rank: number })[]);
  }

  /** Fetch the full row(s) for an address (the `read` action). */
  byAddress(path: string, address: string): Row[] {
    const sql = `SELECT project, harness, session_id AS sessionId, timestamp, kind, content,
                        status, first_line AS firstLine, address, path, cwd, source_offset AS sourceOffset
                 FROM rows WHERE path = ? AND address = ?`;
    return this.db.prepare(sql).all(path, address) as unknown as Row[];
  }

  close(): void { this.db.close(); }
}
