import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { indexDbPath, openIndexDb } from "./index.ts";
import { TranscriptIndex } from "./fts.ts";
import type { Row } from "./row.ts";

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pts-"));
  tempDirs.push(dir);
  return dir;
}

const journalMode = (db: DatabaseSync): string =>
  (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;

test("indexDbPath is this host's XDG state, so the index is never synced between hosts", () => {
  const p = indexDbPath();
  assert.match(p, /pi-transcript-search[/\\]index\.db$/);
  assert.ok(!p.includes(path.join("dev", "pi-transcript-search")), "must not be the clone");
});

test("openIndexDb persists across opens and runs in WAL so sessions share one index", () => {
  const file = path.join(tmp(), "index.db");
  const first = openIndexDb(file);
  first.exec("CREATE TABLE marker (x TEXT)");
  first.exec("INSERT INTO marker VALUES ('warm')");
  assert.equal(journalMode(first), "wal");
  first.close();

  assert.ok(existsSync(file), "the index must be a real file, not :memory:");
  const second = openIndexDb(file);
  assert.equal((second.prepare("SELECT x FROM marker").get() as { x: string }).x, "warm");
  second.close();
});

test("a sidecar orphan above max(id) is healed, so the next transcript still indexes", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, "{}\n");
  const db = openIndexDb(path.join(dir, "index.db"));
  const row = (n: number): Row => ({
    project: "p", harness: "pi", sessionId: "s", timestamp: "2026-01-01T00:00:00Z",
    kind: "message", content: "c" + n, address: "L" + n, path: file,
  });
  const idx = new TranscriptIndex({ db, parse: () => [row(1)] });
  idx.reindexFile(file, "pi", "p", "s");
  const max = Number((db.prepare("SELECT MAX(id) AS m FROM rows").get() as { m: number }).m);

  // Plant the state this host was actually in: sidecar rowids ABOVE rows' max, left behind by a
  // build that died between deleting rows and committing. `rows.id` allocates max+1, so the next
  // transcript to be indexed collides with them — a bare "constraint failed" that reached pi as a
  // failed extension LOAD, which is why this is a load-time bug and not a search-time one.
  db.exec(`INSERT INTO rows_fts (rowid, content) VALUES (${max + 1}, 'orphan'), (${max + 2}, 'orphan')`);
  assert.ok(db.prepare("SELECT 1 FROM rows_fts_docsize WHERE id > ? LIMIT 1").get(max), "the orphan is planted");

  const healed = new TranscriptIndex({ db, parse: () => [row(1), row(2)] });
  healed.reindexFile(file, "pi", "p", "s2"); // must not throw

  const n = (sql: string): number => Number((db.prepare(sql).get() as { n: number }).n);
  assert.equal(n(`SELECT COUNT(*) AS n FROM rows WHERE path = '${file}'`), 2);
  assert.equal(n(`SELECT COUNT(*) AS n FROM rows_fts_docsize WHERE id NOT IN (SELECT id FROM rows)`), 0,
    "no orphan survives: the sidecar and rows agree");
  db.close();
});

test("the sidecar follows rows through replaces of differing size", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(file, "{}\n");
  let size = 1;
  const db = openIndexDb(path.join(dir, "index.db"));
  const idx = new TranscriptIndex({
    db,
    parse: () => Array.from({ length: size }, (_, i) => ({
      project: "p", harness: "pi" as const, sessionId: "s", timestamp: "2026-01-01T00:00:00Z",
      kind: "message" as const, content: "c" + i, address: "L" + i, path: file,
    })),
  });
  // Grow, shrink and regrow: every replace must leave the sidecar exactly equal to rows.
  for (const n of [1, 5, 2, 5, 1]) {
    size = n;
    idx.reindexFile(file, "pi", "p", "s");
    const rows = Number((db.prepare("SELECT COUNT(*) AS n FROM rows").get() as { n: number }).n);
    const orphans = Number((db.prepare("SELECT COUNT(*) AS n FROM rows_fts WHERE rowid NOT IN (SELECT id FROM rows)").get() as { n: number }).n);
    assert.equal(rows, n, `replace to ${n} rows`);
    assert.equal(orphans, 0, `no orphan after replacing with ${n} rows`);
  }
  idx.close();
});

test("an unusable index is moved aside, not fatal: the session still gets a working index", () => {
  const dir = tmp();
  const corrupt = path.join(dir, "index.db");
  writeFileSync(corrupt, "not a sqlite database, just bytes");
  const db = openIndexDb(corrupt);
  assert.equal(journalMode(db), "wal", "a fresh index replaces the corrupt one");
  assert.ok(readdirSync(dir).some((n) => n.startsWith("index.db.corrupt-")), "the corrupt file is kept, never deleted");
  db.close();

  // A path that cannot be created at all (its parent is a file) still yields a usable in-memory index.
  const parentFile = path.join(dir, "parentfile");
  writeFileSync(parentFile, "x");
  const fallback = openIndexDb(path.join(parentFile, "sub", "index.db"));
  assert.equal(journalMode(fallback), "memory");
  fallback.close();
});
