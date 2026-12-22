import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openIndexDb } from "./index.ts";
import { TranscriptIndex, sanitizeFtsQuery } from "./fts.ts";
import { parsePi, adapterFor } from "./adapters.ts";
import { registerTool } from "./tool.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RosterEntry } from "./roster.ts";

const L = (o: unknown): string => JSON.stringify(o) + "\n";
const session = L({ type: "session", id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd: "/x" });
const msg = (text: string): string =>
  L({ type: "message", timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: text } });

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pts-"));
  tempDirs.push(dir);
  return dir;
}

function makeIndex(dir: string) {
  const db = openIndexDb(path.join(dir, "index.db"));
  return new TranscriptIndex({ db, parse: (p, h, pr, opts) => adapterFor(h)(p, h, pr, opts) });
}

test("tail refresh parses only the appended bytes and continues L<seq> addresses", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, session + msg("first message"));
  const index = makeIndex(dir);
  index.reindexFile(file, "pi", "p", "s1");

  const before = (index as unknown as { db: DatabaseSync }).db
    .prepare("SELECT id, address, source_offset AS off FROM rows ORDER BY id").all() as { id: number; address: string; off: number }[];
  assert.equal(before.length, 1);
  assert.equal(before[0].address, "L0");
  assert.equal(before[0].off, session.length, "source_offset is the appended message line's byte offset");

  appendFileSync(file, msg("second message"));
  const reindexed = index.refresh();
  assert.equal(reindexed, 1);

  const after = (index as unknown as { db: DatabaseSync }).db
    .prepare("SELECT id, address, content, source_offset AS off FROM rows ORDER BY id").all() as {
    id: number; address: string; content: string; off: number;
  }[];
  assert.equal(after.length, 2, "only one row was added; the first row was not replaced");
  assert.equal(after[0].id, before[0].id, "existing rows are untouched by a tail refresh");
  assert.equal(after[1].address, "L1", "addresses continue from the stored row_seq");
  assert.equal(after[1].content, "second message");
  assert.equal(after[1].off, session.length + msg("first message").length);
  assert.equal(index.search("p", "second", 5).length, 1, "the appended row is searchable");
  index.close();
});

test("rows rewritten by an older build (no source offsets / stale row_seq) are self-healed on the next change", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, session + msg("kept line"));
  const index = makeIndex(dir);
  index.reindexFile(file, "pi", "p", "s1");
  const db = (index as unknown as { db: DatabaseSync }).db;
  // Simulate 0.1.2 reindexing the file in full: addresses restart at L0, source_offset NULL, and
  // the files bookkeeping (row_seq, indexed_bytes) is left stale.
  db.exec(`UPDATE rows SET source_offset = NULL WHERE path = '${file}'`);
  db.prepare("UPDATE files SET row_seq = 99 WHERE path = ?").run(file);

  appendFileSync(file, msg("appended after old rewrite"));
  index.refresh();

  const rows = db.prepare("SELECT address, content, source_offset AS off FROM rows WHERE path = ? ORDER BY id").all(file) as {
    address: string; content: string; off: number | null;
  }[];
  assert.equal(rows.length, 2, "no duplicate rows from a tail append onto stale bookkeeping");
  assert.deepEqual(rows.map((r) => r.address), ["L0", "L1"]);
  assert.ok(rows.every((r) => typeof r.off === "number"), "the full re-parse restored source offsets");
  const f = db.prepare("SELECT row_seq, indexed_bytes, size FROM files WHERE path = ?").get(file) as {
    row_seq: number; indexed_bytes: number; size: number;
  };
  assert.equal(f.row_seq, 2);
  assert.equal(f.indexed_bytes, f.size);
  index.close();
});

test("a partial trailing line is not indexed until its newline arrives", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, session + msg("complete one"));
  const index = makeIndex(dir);
  index.reindexFile(file, "pi", "p", "s1");
  const content = msg("partial two");
  appendFileSync(file, content.slice(0, -1)); // no newline yet
  index.refresh();
  const db = (index as unknown as { db: DatabaseSync }).db;
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM rows").get() as { n: number }).n), 1);
  assert.equal((db.prepare("SELECT indexed_bytes FROM files WHERE path = ?").get(file) as { indexed_bytes: number }).indexed_bytes, session.length + msg("complete one").length);

  appendFileSync(file, "\n");
  index.refresh();
  const rows = db.prepare("SELECT address, content FROM rows ORDER BY id").all() as { address: string; content: string }[];
  assert.equal(rows.length, 2);
  assert.equal(rows[1].content, "partial two");
  assert.equal(rows[1].address, "L1");
  index.close();
});

test("a rewritten file (head fingerprint changed) is re-parsed whole", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, session + msg("original text"));
  const index = makeIndex(dir);
  index.reindexFile(file, "pi", "p", "s1");
  assert.equal(index.search("p", "original", 5).length, 1);

  // Same file path, rewritten content, longer than before (so a size-only check would call it a tail).
  writeFileSync(file, session.replace("s1", "s2") + msg("rewritten text") + msg("extra"));
  index.refresh();

  assert.equal(index.search("p", "original", 5).length, 0, "stale rows from before the rewrite are gone");
  assert.equal(index.search("p", "rewritten", 5).length, 1);
  const rows = ((index as unknown as { db: DatabaseSync }).db
    .prepare("SELECT address FROM rows ORDER BY id").all() as { address: string }[]);
  assert.deepEqual(rows.map((r) => r.address), ["L0", "L1"], "a full reparse restarts addresses at L0");
  index.close();
});

test("a rewrite after the head window (boundary fingerprint) is re-parsed whole", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, session + msg("alpha message") + msg("tail end here"));
  const index = makeIndex(dir);
  index.reindexFile(file, "pi", "p", "s1");

  // Keep the header byte-identical (head hash matches) but change the last line, keeping length so
  // the head is unchanged and the file is not truncated.
  const changed = session + msg("alpha message") + msg("tail end XXXX");
  assert.equal(changed.length, session.length + msg("alpha message").length + msg("tail end here").length - 4 + 4);
  writeFileSync(file, changed);
  index.refresh();
  assert.equal(index.search("p", "alpha", 5).length, 1);
  const db = (index as unknown as { db: DatabaseSync }).db;
  const n = Number((db.prepare("SELECT COUNT(*) AS n FROM rows").get() as { n: number }).n);
  assert.equal(n, 2, "full reparse replaced the rows rather than appending duplicates");
  index.close();
});

test("a shrunken file is re-parsed whole", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, session + msg("one") + msg("two"));
  const index = makeIndex(dir);
  index.reindexFile(file, "pi", "p", "s1");
  writeFileSync(file, session + msg("only one"));
  index.refresh();
  const db = (index as unknown as { db: DatabaseSync }).db;
  const rows = db.prepare("SELECT content FROM rows").all() as { content: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, "only one");
  index.close();
});

const OLD_SCHEMA = `
CREATE TABLE rows (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL, harness TEXT NOT NULL, session_id TEXT NOT NULL, timestamp TEXT NOT NULL,
  kind TEXT NOT NULL, content TEXT NOT NULL, status TEXT, first_line TEXT, address TEXT NOT NULL,
  path TEXT NOT NULL, cwd TEXT, size INTEGER NOT NULL, mtime INTEGER NOT NULL
);
CREATE INDEX rows_project ON rows(project);
CREATE INDEX rows_session ON rows(session_id);
CREATE VIRTUAL TABLE rows_fts USING fts5(content, content_rowid=id, tokenize='porter unicode61');
CREATE TABLE files (
  path TEXT PRIMARY KEY, harness TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL,
  size INTEGER NOT NULL, mtime INTEGER NOT NULL
);
CREATE TRIGGER rows_ai AFTER INSERT ON rows BEGIN
  INSERT INTO rows_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER rows_ad AFTER DELETE ON rows BEGIN
  DELETE FROM rows_fts WHERE rowid = old.id;
END;
`;

test("an old-schema index migrates cheaply at open and completes the backfill on the first refresh", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  const body = session + msg("needle one") + msg("needle two") + msg("needle three");
  writeFileSync(file, body);
  const dbPath = path.join(dir, "index.db");
  const old = new DatabaseSync(dbPath);
  old.exec(OLD_SCHEMA);
  old.prepare("INSERT INTO files (path, harness, project, session_id, size, mtime) VALUES (?, 'pi', 'p', 's1', ?, ?)")
    .run(file, Buffer.byteLength(body), 0);
  old.close();

  const index = new TranscriptIndex({ db: openIndexDb(dbPath), parse: (p, h, pr, opts) => parsePi(p, h, pr, opts) });
  const db = (index as unknown as { db: DatabaseSync }).db;
  const version = (): number => Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  assert.equal(version(), 1, "cheap migration ran at open and seeded the file");
  const seeded = db.prepare("SELECT row_seq, indexed_bytes, head_hash FROM files WHERE path = ?").get(file) as {
    row_seq: number; indexed_bytes: number; head_hash: string;
  };
  assert.equal(seeded.indexed_bytes, Buffer.byteLength(body));

  index.refresh(); // heavy: re-parse with source_offset, external-content FTS rebuild, VACUUM
  assert.equal(version(), 2);
  const rows = db.prepare("SELECT address, source_offset AS off, content FROM rows ORDER BY id").all() as {
    address: string; off: number; content: string;
  }[];
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => typeof r.off === "number"), "backfill filled source_offset for every row");
  assert.equal(rows[0].address, "L0");
  assert.equal(index.search("p", "needle", 5).length, 3, "external-content FTS answers after the rebuild");
  // Tail still works after the migration.
  appendFileSync(file, msg("needle four"));
  index.refresh();
  assert.equal(index.search("p", "needle", 5).length, 4);
  index.close();
});

test("thinking seeks to the row's source line instead of streaming the file", async () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(
    file,
    session + L({
      type: "message",
      timestamp: "2026-01-01T00:00:01Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private chain of thought about needletoken" },
          { type: "text", text: "the answer mentions needletoken" },
        ],
      },
    }),
  );
  const index = makeIndex(dir);
  index.reindexFile(file, "pi", "p", "s1");
  const hit = index.search("p", "needletoken", 5)[0];
  assert.ok(hit, "message hit found");
  assert.ok(typeof hit.path === "string");

  let spec: { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }> } | undefined;
  registerTool(
    { registerTool: (s: typeof spec) => { spec = s; } } as unknown as ExtensionAPI,
    { index, currentProject: "p", roster: new Map<string, RosterEntry>(), refresh: () => {} },
  );
  const out = await spec!.execute("t1", { action: "thinking", address: hit.address, path: hit.path });
  assert.match(out.content.map((c) => c.text).join("\n"), /private chain of thought/);
  index.close();
});

test("sanitizeFtsQuery quotes hyphenated and dotted terms but leaves barewords, operators and wildcards", () => {
  assert.equal(sanitizeFtsQuery("web-node"), '"web-node"');
  assert.equal(sanitizeFtsQuery("x402-list.com"), '"x402-list.com"');
  assert.equal(sanitizeFtsQuery("2026-12-15"), '"2026-12-15"');
  assert.equal(sanitizeFtsQuery("web-node*"), '"web-node"*');
  assert.equal(sanitizeFtsQuery("deploy job status"), "deploy job status");
  assert.equal(sanitizeFtsQuery("pi*"), "pi*");
  assert.equal(sanitizeFtsQuery("pi OR orc"), "pi OR orc");
  assert.equal(sanitizeFtsQuery("a AND b-c"), 'a AND "b-c"');
  assert.equal(sanitizeFtsQuery('-deploy'), "-deploy");
  assert.equal(sanitizeFtsQuery('"already quoted"'), '"already quoted"');
});

test("search finds hyphenated and dotted terms instead of erroring on FTS5 syntax", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, session + msg("deployed to web-node and x402-list.com on 2026-12-15"));
  const index = makeIndex(dir);
  index.reindexFile(file, "pi", "p", "s1");
  // Before sanitizeFtsQuery these threw "no such column: dev" / a syntax error from FTS5's parser.
  assert.equal(index.search("p", "web-node", 5).length, 1, "hyphenated term is found");
  assert.equal(index.search("p", "x402-list.com", 5).length, 1, "dotted term is found");
  assert.equal(index.search("p", "2026-12-15", 5).length, 1, "date-like hyphenated term is found");
  assert.equal(index.search("p", "deployed", 5).length, 1, "a plain bareword still works");
  index.close();
});
