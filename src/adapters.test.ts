import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { TranscriptIndex } from "./fts.ts";
import { adapterFor } from "./adapters.ts";
import { parsePi } from "./adapters.ts";
import { projectFor, parseOverrideMap, gitRepoIdentity } from "./project.ts";
import { nicknameFor, indexRoster, piRosterId } from "./roster.ts";
import { readConfig, DEFAULT_CONFIG } from "./config.ts";
import { discoverStores } from "./stores.ts";

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pts-"));
  tempDirs.push(dir);
  return dir;
}

test("parsePi turns messages and tool calls/results into rows", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", id: "abc-123", timestamp: "2026-12-16T00:00:00Z", cwd: "/x/y" }),
      JSON.stringify({ type: "message", timestamp: "2026-12-16T00:00:01Z", message: { role: "user", content: "how do I fix the flaky test" } }),
      JSON.stringify({ type: "tool_call", timestamp: "2026-12-16T00:00:02Z", toolName: "bash", arguments: { command: "npm test" } }),
      JSON.stringify({ type: "tool_result", timestamp: "2026-12-16T00:00:03Z", content: "Error submitting job: 403 Permission denied\nmore", exitCode: 0 }),
    ].join("\n") + "\n",
  );
  const rows = parsePi(file, "pi", "proj");
  assert.equal(rows.length, 3, "session header is not a row; message + tool_call + tool_result are");
  assert.equal(rows[0].kind, "message");
  assert.equal(rows[0].content, "how do I fix the flaky test");
  assert.equal(rows[1].kind, "tool_call");
  assert.match(rows[1].content, /npm test/);
  assert.equal(rows[2].kind, "tool_result");
  assert.equal(rows[2].status, "exit 0", "an exit-0 result with an error string keeps its status");
  assert.match(rows[2].firstLine ?? "", /403 Permission denied/, "the first line of the result is kept for the hit");
  assert.equal(rows[2].sessionId, "abc-123");
});

test("FTS5 index searches a project and ranks by BM25", () => {
  const dir = tmp();
  const file = path.join(dir, "t.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", id: "s1", timestamp: "2026-12-16T00:00:00Z", cwd: "/x/y" }),
      JSON.stringify({ type: "message", timestamp: "2026-12-16T00:00:01Z", message: { role: "user", content: "the consul grant was missing entirely" } }),
      JSON.stringify({ type: "message", timestamp: "2026-12-16T00:00:02Z", message: { role: "assistant", content: "consul is now granted to caddy-edge" } }),
    ].join("\n") + "\n",
  );
  const index = new TranscriptIndex({ parse: (p, h, proj) => adapterFor(h)(p, h, proj) });
  index.reindexFile(file, "pi", "proj", "s1");
  const hits = index.search("proj", "consul grant", 10);
  assert.ok(hits.length >= 1, "consul grant matches");
  assert.ok(hits[0].rank !== undefined, "hits carry a BM25 rank");
  assert.ok(hits.every((h) => h.project === "proj"), "scoped to the project");
  index.close();
});

test("project scoping: override map wins, git identity is the fallback", () => {
  const map = parseOverrideMap("# comment\n/special/proj -> renamed\n/excluded -> -\n");
  assert.equal(map.entries.get("/special/proj"), "renamed");
  assert.equal(map.entries.get("/excluded"), null);
  assert.equal(projectFor("/special/proj", map), "renamed");
  assert.equal(projectFor("/excluded", map), "/excluded", "an excluded dir falls back to itself");
  // A non-repo dir is its own project.
  assert.equal(projectFor("/tmp/not-a-repo-xyz", map), "/tmp/not-a-repo-xyz");
});

test("nicknameFor: joins on the session id, so two agents in one cwd are told apart", () => {
  const roster = indexRoster([
    { nickname: "dreamy-photon", sessionId: piRosterId("/repo/pi-a.jsonl") },
    { nickname: "mythic-delta", sessionId: piRosterId("/repo/pi-b.jsonl") },
    { nickname: "claude-peer", sessionId: "claude-xyz" },
  ]);
  // Two pi transcripts in the SAME directory: the path hash tells them apart, which a cwd join
  // could not (it had a claim file to guess with, and still guessed wrong when there was none).
  const piRow = (p: string) => ({ harness: "pi" as const, sessionId: "s", path: p });
  assert.equal(nicknameFor(piRow("/repo/pi-a.jsonl"), roster), "dreamy-photon");
  assert.equal(nicknameFor(piRow("/repo/pi-b.jsonl"), roster), "mythic-delta");
  // A non-pi row joins on its own session id, which IS the id it registers marshal under.
  assert.equal(nicknameFor({ harness: "claude", sessionId: "claude-xyz", path: "/repo/c.jsonl" }, roster), "claude-peer");
  // Not live: no nickname rather than a wrong one.
  assert.equal(nicknameFor(piRow("/repo/pi-gone.jsonl"), roster), undefined);
  assert.equal(nicknameFor({ harness: "codex", sessionId: "nope", path: "/repo/c.jsonl" }, roster), undefined);
  // An empty roster joins nothing.
  assert.equal(nicknameFor(piRow("/repo/pi-a.jsonl"), indexRoster([])), undefined);
});

test("piRosterId: marshal-pi's stableSessionId, sha1 of the transcript path", () => {
  // A synthetic path, so the assertion holds on every host and in CI. The hash is of the path ONLY —
  // marshal-pi never opens the file — and the harness proves the real-host match: it joins a real
  // transcript onto the live daemon's roster by this same id.
  const transcript = "/repo/open-webui/2026-12-16T01-23-29-410Z_76886ebc-ea1b-4127-831e-fe774f7f605c.jsonl";
  assert.equal(piRosterId(transcript), "pi-fde74eef6924");
  assert.match(piRosterId("/any/path"), /^pi-[0-9a-f]{12}$/);
  // The id is the path's, so the same transcript seen through another mount is ANOTHER agent.
  assert.notEqual(piRosterId(transcript), piRosterId(transcript.replace("/repo/", "/mnt/")));
});

test("gitRepoIdentity resolves a real repo and returns null outside one", () => {
  assert.ok(gitRepoIdentity(process.cwd()) !== null, "the test runs inside a repo");
  assert.equal(gitRepoIdentity("/tmp"), null, "/tmp is not a repo");
});

test("readConfig: extraStores parse, ~ expands, harness defaults to pi, malformed is the defaults", () => {
  const dir = tmp();
  const file = path.join(dir, "transcript-search.json");
  writeFileSync(file, JSON.stringify({
    extraStores: [
      { path: "~/custom/sessions" },                       // harness defaults to pi
      { path: "/abs/claude-root", harness: "claude" },
      { path: "" },                                         // empty path: skipped
      { harness: "codex" },                                 // no path: skipped
      "not-an-object",                                      // skipped
    ],
    overrides: "/repo -> named\n# comment\n",
  }));
  const cfg = readConfig(file);
  assert.equal(cfg.extraStores.length, 2, "only the two well-formed entries survive");
  assert.equal(cfg.extraStores[0].harness, "pi", "omitted harness defaults to pi");
  assert.ok(cfg.extraStores[0].path.endsWith(path.join("custom", "sessions")), "~ expanded");
  assert.ok(!cfg.extraStores[0].path.startsWith("~"), "~ is expanded, not kept");
  assert.equal(cfg.extraStores[1].harness, "claude");
  assert.equal(cfg.overrides, "/repo -> named\n# comment\n");
  // A missing file and a malformed file are both the defaults.
  assert.deepEqual(readConfig(path.join(dir, "nope.json")), DEFAULT_CONFIG);
  writeFileSync(file, "{ not json");
  assert.deepEqual(readConfig(file), DEFAULT_CONFIG);
});

test("discoverStores scans an extraStore recursively for its harness's files", () => {
  const dir = tmp();
  mkdirSync(path.join(dir, "nested/deeper"), { recursive: true });
  writeFileSync(path.join(dir, "a.jsonl"), "{}");
  writeFileSync(path.join(dir, "nested/b.jsonl"), "{}");
  writeFileSync(path.join(dir, "nested/deeper/c.jsonl"), "{}");
  writeFileSync(path.join(dir, "ignored.txt"), "x");
  const found = discoverStores([{ path: dir, harness: "pi" }]).filter((d) => d.path.startsWith(dir));
  const names = found.map((d) => path.basename(d.path)).sort();
  assert.deepEqual(names, ["a.jsonl", "b.jsonl", "c.jsonl"], "recursive, jsonl only, .txt ignored");
  assert.ok(found.every((d) => d.harness === "pi"));
  // An agy extraStore picks up .db files instead.
  writeFileSync(path.join(dir, "conv.db"), "");
  const agyFound = discoverStores([{ path: dir, harness: "agy" }]).filter((d) => d.path.startsWith(dir));
  assert.deepEqual(agyFound.map((d) => path.basename(d.path)), ["conv.db"]);
});
