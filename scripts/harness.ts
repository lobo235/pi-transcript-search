#!/usr/bin/env node
/**
 * The integration harness: drives the REAL `transcript_search` tool against the host's real
 * transcripts, on the two projects with the most harness coverage on that host.
 *
 * The two projects are DISCOVERED, not named: every discovered transcript is grouped by its project
 * and the two widest are taken. That keeps the harness honest on any host — it asserts the shape the
 * tool promises (one project spanning all four harnesses, a second spanning several) rather than two
 * directories on one machine — and it is what makes the private project names stay private.
 *
 * It is not a unit test. It registers the tool the way pi does and calls `execute()` — the same path
 * a model call takes — then asserts the end-to-end behaviour the tool promises: discovery and
 * git-identity scoping, four-harness indexing, ranked search, read, thinking, the live marshal
 * nickname join, and project separation. Exit code is the verdict; the table below is the report.
 *
 * Run: npm run harness   (node scripts/harness.ts)
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { TranscriptIndex } from "../src/fts.ts";
import { discoverStores, peekCwd } from "../src/stores.ts";
import { adapterFor } from "../src/adapters.ts";
import { projectFor, parseOverrideMap } from "../src/project.ts";
import { registerTool, type ToolDeps } from "../src/tool.ts";
import { indexDbPath, openIndexDb } from "../src/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Discovered } from "../src/stores.ts";
import type { Harness } from "../src/row.ts";
import { type RosterEntry, rosterKey, piRosterId, nicknameFor } from "../src/roster.ts";
import { connectRoster, rosterAddress } from "../src/roster-live.ts";

const HARNESSSES: Harness[] = ["pi", "claude", "codex", "agy"];
const ov = parseOverrideMap("");

// Project labels are the git-repo identity (git rev-parse --git-common-dir), resolved once per dir.
const labelCache = new Map<string, string>();
const label = (dir: string): string => {
  if (!labelCache.has(dir)) labelCache.set(dir, projectFor(dir, ov));
  return labelCache.get(dir)!;
};

// ---- verdict tracking -------------------------------------------------------
let passed = 0;
let failed = 0;
const report: string[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed++;
  else failed++;
  report.push(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

// ---- discovery + scoping (the real pipeline: discoverStores -> peekCwd -> projectFor) ----
function projectOf(d: Discovered): string {
  const cwd = d.cwd ?? peekCwd(d.path, d.harness);
  return cwd ? label(cwd) : label(path.dirname(d.path));
}
const discovered = discoverStores([]);
const harnessesOf = (files: Discovered[]): string => [...new Set(files.map((d) => d.harness))].sort().join("+");

// The two fixture projects, chosen from the host's OWN transcripts: the widest by distinct harness
// count, ties broken by file count. Nothing here names a project, so the harness runs anywhere.
const byProject = new Map<string, Discovered[]>();
for (const d of discovered) {
  const key = projectOf(d);
  const list = byProject.get(key);
  if (list) list.push(d);
  else byProject.set(key, [d]);
}
const ranked = [...byProject.entries()]
  .map(([project, files]) => ({ project, files, breadth: new Set(files.map((f) => f.harness)).size }))
  .sort((a, b) => b.breadth - a.breadth || b.files.length - a.files.length);
const wide = ranked[0]!;
const second = ranked[1]!;
const MCP_LABEL = wide.project;
const OPS_LABEL = second.project;
const mcpFiles = wide.files;
const opsFiles = second.files;
/** The project's directory name for the report only: scoping uses the label itself. */
const name = (project: string): string =>
  path.basename(path.dirname(project)) || path.basename(project).replace(/\.git$/, "");

check(
  `discovery: the widest project (${name(MCP_LABEL)}) spans all four harnesses`,
  wide.breadth === 4,
  `${mcpFiles.length} files [${harnessesOf(mcpFiles)}]`,
);
check(
  `discovery: the second project (${name(OPS_LABEL)}) spans several harnesses`,
  second.breadth >= 2,
  `${opsFiles.length} files [${harnessesOf(opsFiles)}]`,
);

// ---- index both projects through the real adapters --------------------------
const index = new TranscriptIndex({ parse: (p, h, proj) => adapterFor(h)(p, h, proj) });
for (const d of mcpFiles) index.reindexFile(d.path, d.harness, MCP_LABEL, d.sessionId ?? "");
for (const d of opsFiles) index.reindexFile(d.path, d.harness, OPS_LABEL, d.sessionId ?? "");
index.refresh();

const cov = index.harnessCounts(MCP_LABEL);
check(`index: all four harnesses produced rows for ${name(MCP_LABEL)}`, cov.map((c) => c.harness).sort().join("+") === "agy+claude+codex+pi", cov.map((c) => `${c.harness}:${c.rows}`).join(" "));
check(`index: ${name(OPS_LABEL)} carries more than one harness`, index.harnessCounts(OPS_LABEL).length >= 2, index.harnessCounts(OPS_LABEL).map((c) => `${c.harness}:${c.rows}`).join(" "));

// ---- register the real tool with a mock pi ----------------------------------
interface ToolSpec {
  execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[] }>;
}
let tool: ToolSpec | undefined;
const rosterMap = new Map<string, RosterEntry>();
// The harness index is a hermetic :memory: index of fixture files only, so its refresh re-indexes
// the KNOWN (fixture) files — not rebuildIndex, which would discover this host's whole real corpus.
const deps: ToolDeps = { index, currentProject: MCP_LABEL, roster: rosterMap, refresh: () => { index.refresh(); } };
registerTool({ registerTool: (spec: ToolSpec) => { tool = spec; } } as unknown as ExtensionAPI, deps);
const call = (params: Record<string, unknown>): Promise<string> =>
  tool!.execute("harness", params).then((r) => r.content.map((c) => c.text).join("\n"));

// ---- probe terms: one distinctive word each harness actually carries ----------
// A common word ("there", "the") matches everything and proves nothing, so stopwords are skipped
// and the term must be at least 6 characters. Message rows are preferred over tool output.
const STOPWORDS = new Set(["there", "their", "about", "would", "could", "should", "because", "following", "environment", "something", "everything", "nothing", "anything"]);
const probe: Partial<Record<Harness, string>> = {};
const termOf = (rows: { kind: string; content: string }[]): string | undefined => {
  const counts = new Map<string, number>();
  for (const r of rows) {
    for (const w of r.content.match(/[A-Za-z]{6,}/g) ?? []) {
      const k = w.toLowerCase();
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  // The most frequent distinctive word: common enough to hit, specific enough to mean something.
  let best: string | undefined;
  for (const [w, n] of counts) {
    if (STOPWORDS.has(w)) continue;
    if (!best || n > (counts.get(best) ?? 0)) best = w;
  }
  return best;
};
for (const h of HARNESSSES) {
  const rows = mcpFiles.filter((d) => d.harness === h).flatMap((d) => adapterFor(h)(d.path, h, MCP_LABEL));
  probe[h] = termOf(rows.filter((r) => r.kind === "message")) ?? termOf(rows);
}

// ---- search: every harness is findable, and hits are well-formed -------------
const allHits: { harness: Harness; kind: string; sessionId: string; address: string; rank: number; project: string; cwd?: string; content: string; path: string }[] = [];
for (const h of HARNESSSES) {
  const term = probe[h];
  if (!term) { check(`search: ${h} is findable`, false, "no probe term found"); continue; }
  const hits = index.search(MCP_LABEL, term, 100);
  check(`search: ${h} is findable (term "${term}")`, hits.some((x) => x.harness === h), `${hits.length} hits`);
  allHits.push(...hits);
}
const bad = allHits.filter((x) => !HARNESSSES.includes(x.harness) || !["message", "tool_call", "tool_result"].includes(x.kind) || !x.sessionId || !/^[LS]\d+$/.test(x.address) || !Number.isFinite(x.rank));
check("hit shape: harness/kind/sessionId/address/rank well-formed", bad.length === 0, `${allHits.length} hits, ${bad.length} malformed`);
check("search spans multiple harnesses in one index", new Set(allHits.map((x) => x.harness)).size >= 2, [...new Set(allHits.map((x) => x.harness))].join("+"));

// ---- tool end-to-end: search -------------------------------------------------
const searchOut = await call({ action: "search", query: probe.pi ?? probe.codex ?? "transcript", project: MCP_LABEL, limit: 5 });
const tagged = HARNESSSES.some((h) => searchOut.includes(`[${h}/`));
check("tool search: ranked, harness-tagged hits", searchOut.includes("rank") && tagged, searchOut.split("\n")[0]?.slice(0, 70) ?? "(empty)");

// ---- tool end-to-end: read ---------------------------------------------------
const readTarget = allHits.find((x) => x.kind === "message") ?? allHits[0];
if (readTarget) {
  const out = await call({ action: "read", address: readTarget.address, path: readTarget.path });
  const full = index.byAddress(readTarget.path, readTarget.address);
  check("tool read: returns the row's full content", full.length > 0 && out.includes(full[0].content.slice(0, 60)), `addr=${readTarget.address}`);
} else {
  check("tool read: returns the row's full content", false, "no hit to read");
}

// ---- tool end-to-end: thinking -----------------------------------------------
const thinkTarget = allHits.find((x) => x.harness === "pi" || x.harness === "claude");
if (thinkTarget) {
  const out = await call({ action: "thinking", address: thinkTarget.address, path: thinkTarget.path });
  check("tool thinking: returns blocks or reports none gracefully", out.length > 0 && !out.startsWith("Could not read"), `${thinkTarget.harness} ${thinkTarget.address}: ${out.slice(0, 50).replace(/\n/g, " ")}`);
} else {
  check("tool thinking: returns blocks or reports none gracefully", false, "no pi/claude hit");
}

// ---- roster: a live agent's nickname is joined onto its hits -------------------
// The join is on the SESSION ID (roster.ts): a pi row on marshal-pi's hash of its transcript path,
// every other harness on its own id. The roster is built from the REAL hits of the query below, so
// the harness exercises the same key function the tool does, and the cold case proves the join is
// not always-on.
const nickQuery = probe.codex ?? probe.pi ?? "transcript";
const nickHits = index.search(MCP_LABEL, nickQuery, 20);
for (const hit of nickHits) {
  const key = rosterKey(hit);
  rosterMap.set(key, { nickname: `peer-${key.slice(-6)}`, sessionId: key });
}
const nickOut = await call({ action: "search", query: nickQuery, project: MCP_LABEL, limit: 20 });
check(
  "live marshal nickname joined onto a hit from a live agent",
  nickHits.length > 0 && nickOut.includes("live: peer-"),
  `${nickHits.length} hit(s) for "${nickQuery}", ${rosterMap.size} live session(s) in roster`,
);
// A pi row and a non-pi row join on DIFFERENT things; assert both shapes are present in the roster.
const piHit = nickHits.find((h) => h.harness === "pi");
const otherHit = nickHits.find((h) => h.harness !== "pi");
check(
  "join keys: pi rows key on the transcript-path hash, other harnesses on their own session id",
  (!piHit || rosterMap.has(piRosterId(piHit.path))) && (!otherHit || rosterMap.has(otherHit.sessionId)),
  piHit ? `pi → ${piRosterId(piHit.path)}` : "no pi hit in this query",
);

rosterMap.clear();
const coldOut = await call({ action: "search", query: nickQuery, project: MCP_LABEL, limit: 20 });
check("no nickname when the session is not live", !coldOut.includes("live: peer-"), "empty roster");

// ---- roster: the LIVE wire, against the real marshal daemon ---------------------
// The strongest proof the join is right: the real roster off ws://…/myko, joined onto real hits. A
// pi transcript's hash must equal the id marshal-pi registered itself under. Best-effort by design,
// so an unreachable daemon or a missing @myko/core is reported, not failed.
const liveRoster = new Map<string, RosterEntry>();
const wire = await connectRoster(liveRoster);
if (!wire) {
  check("live wire: the marshal daemon roster is readable", false, `@myko/core unresolvable at ${rosterAddress()}`);
} else {
  const deadline = Date.now() + 5000;
  while (liveRoster.size === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  const live = [...liveRoster.values()];
  const named = live.filter((e) => e.nickname);
  check("live wire: the daemon's roster carries live nicknames", named.length > 0, `${live.length} live session(s), ${named.length} named`);
  // The join must match the DAEMON's ids, not a synthetic roster. A pi transcript's key is its path
  // hash alone, so EVERY pi transcript on disk can be checked against the live roster without
  // parsing — that is the whole risk of this change, so check all of them, then name one.
  const piFiles = mcpFiles.concat(opsFiles).filter((f) => f.harness === "pi");
  const joins = piFiles.map((f) => ({ f, key: piRosterId(f.path) })).filter((x) => liveRoster.has(x.key));
  check(
    "live wire: real pi transcripts join the daemon's roster by path hash",
    joins.length > 0,
    `${joins.length} of ${piFiles.length} pi transcripts join ${liveRoster.size} live session(s)`,
  );
  const joined = joins[0];
  if (joined) {
    const rows = adapterFor("pi")(joined.f.path, "pi", label(path.dirname(joined.f.path)));
    const row = rows.find((r) => r.kind === "message");
    check(
      "live wire: the joined transcript's own row names its live agent",
      row !== undefined && nicknameFor(row, liveRoster) === liveRoster.get(joined.key)?.nickname,
      row ? `${path.basename(joined.f.path)} → ${String(liveRoster.get(joined.key)?.nickname)}` : "no message row",
    );
  } else {
    check("live wire: the joined transcript's own row names its live agent", false, "no pi transcript joined");
  }
  // The OTHER branch of the join: a non-pi row keys on its OWN session id, which is the id marshal
  // registers it under. A claude transcript's rows carry that id, so parse one live agent's file and
  // require the join to name it. This is the branch pi's path hash never touches.
  const claudeFiles = mcpFiles.concat(opsFiles).filter((f) => f.harness === "claude");
  const liveClaude = claudeFiles.find((f) => {
    const row = adapterFor("claude")(f.path, "claude", label(path.dirname(f.path))).find((r) => r.kind === "message");
    return row !== undefined && liveRoster.has(row.sessionId);
  });
  if (liveClaude) {
    const row = adapterFor("claude")(liveClaude.path, "claude", label(path.dirname(liveClaude.path))).find(
      (r) => r.kind === "message",
    );
    check(
      "live wire: a non-pi row joins the daemon's roster on its own session id",
      row !== undefined && nicknameFor(row, liveRoster) === liveRoster.get(row!.sessionId)?.nickname,
      `${path.basename(liveClaude.path)} (${row?.sessionId}) → ${String(liveRoster.get(row?.sessionId ?? "")?.nickname)}`,
    );
  } else {
    check(
      "live wire: a non-pi row joins the daemon's roster on its own session id",
      false,
      `none of ${claudeFiles.length} claude transcripts is a live session right now`,
    );
  }
  wire.stop();
}

// ---- scoping: each project's search sees only its own rows ---------------------
const mcpHits = index.search(MCP_LABEL, probe.codex ?? probe.pi ?? "transcript", 100);
const opsHits = index.search(OPS_LABEL, probe.pi ?? "transcript", 100);
check(`scoping: ${name(MCP_LABEL)} search returns only its own rows`, mcpHits.length > 0 && mcpHits.every((x) => x.project === MCP_LABEL), `${mcpHits.length} hits`);
check(`scoping: ${name(OPS_LABEL)} search returns only its own rows`, opsHits.length > 0 && opsHits.every((x) => x.project === OPS_LABEL), `${opsHits.length} hits`);

// ---- persistence: the index is a per-host FILE, so a second session starts warm -----
check("persistence: the index path is this host's XDG state, never synced", indexDbPath().endsWith(path.join("pi-transcript-search", "index.db")), indexDbPath());
{
  const tempDir = mkdtempSync(path.join(tmpdir(), "pts-harness-"));
  const file = path.join(tempDir, "index.db");
  const parse = (p: string, h: Harness, pr: string) => adapterFor(h)(p, h, pr);
  const sample = mcpFiles.slice(0, 4);
  {
    const first = new TranscriptIndex({ db: openIndexDb(file), parse });
    for (const d of sample) first.reindexFile(d.path, d.harness, MCP_LABEL, d.sessionId ?? "");
    const rowsBefore = first.harnessCounts(MCP_LABEL).reduce((s, c) => s + c.rows, 0);
    first.close();
    // A SECOND session: a fresh process opening the same file must find the rows, not re-index.
    const second = new TranscriptIndex({ db: openIndexDb(file), parse });
    const found = second.search(MCP_LABEL, probe.pi ?? "transcript", 10);
    const rowsAfter = second.harnessCounts(MCP_LABEL).reduce((s, c) => s + c.rows, 0);
    check("persistence: a second session opens the same index and finds its rows", rowsAfter === rowsBefore && rowsBefore > 0, `${rowsBefore} rows survive reopen`);
    check("persistence: a reopened index still answers a search", found.length > 0, `${found.length} hits`);
    second.close();
  }
  // WAL + busy_timeout are what let several agent sessions share one host index.
  const probe2 = new DatabaseSync(file);
  const mode = (probe2.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
  probe2.close();
  check("persistence: the shared index runs in WAL so concurrent sessions do not lock each other", mode === "wal", `journal_mode=${mode}`);
  rmSync(tempDir, { recursive: true, force: true });
}

// ---- report -------------------------------------------------------------------
console.log(`\npi-transcript-search harness — ${name(MCP_LABEL)} (${mcpFiles.length} files) + ${name(OPS_LABEL)} (${opsFiles.length} files)\n`);
for (const line of report) console.log(line);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
