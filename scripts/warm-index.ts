#!/usr/bin/env node
/**
 * Pre-build (or top up) this host's persistent index, so the first pi session does not pay the
 * whole cold build at load. Measured 2026-12-16: 857 transcripts, 680 s cold.
 *
 * Idempotent and incremental — unchanged files are skipped by the (size, mtime) check, so re-running
 * it after a day of sessions costs only the new and changed transcripts.
 *
 * Run: npm run warm-index
 */
import path from "node:path";

import { TranscriptIndex } from "../src/fts.ts";
import { discoverStores, peekCwd } from "../src/stores.ts";
import { adapterFor } from "../src/adapters.ts";
import { projectFor, parseOverrideMap } from "../src/project.ts";
import { indexDbPath, openIndexDb } from "../src/index.ts";
import { readConfig } from "../src/config.ts";

const overrides = parseOverrideMap(readConfig().overrides);
const cache = new Map<string, string>();
const project = (dir: string): string => {
  if (!cache.has(dir)) cache.set(dir, projectFor(dir, overrides));
  return cache.get(dir)!;
};

const config = readConfig();
const discovered = discoverStores(config.extraStores);
const index = new TranscriptIndex({ db: openIndexDb(), parse: (p, h, pr, opts) => adapterFor(h)(p, h, pr, opts) });
const known = index.knownPaths();
let built = 0;
for (const d of discovered) {
  if (known.has(d.path)) continue;
  const cwd = d.cwd ?? peekCwd(d.path, d.harness);
  index.reindexFile(d.path, d.harness, cwd ? project(cwd) : project(path.dirname(d.path)), d.sessionId ?? "");
  if (++built % 100 === 0) process.stderr.write(`  indexed ${built} new file(s)\n`);
}
const refreshed = index.refresh();
console.log(`${indexDbPath()}: ${built} new, ${refreshed} changed, ${known.size} already indexed`);
for (const c of index.harnessCounts()) console.log(`  ${c.harness}: ${c.rows} rows across ${c.files} transcripts`);
index.close();
