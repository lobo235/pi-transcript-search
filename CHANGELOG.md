# Changelog

pi-transcript-search: a read-only pi tool that searches every agent's past transcripts on the host
(pi, Claude Code, codex/cwc, agy) for the current project, with per-message thinking-block access.

SemVer + tags. The format follows Keep a Changelog.

## [v0.1.7] - 2026-12-26

### Changed

- pi **1.12.0** is verified and recorded in `pi-compat.json`. No extension contract moved: `npm test` on the vendored pi 1.12.0 (typecheck, unit suite, load smoke), in a worktree off origin/main.

## [v0.1.6] - 2026-12-22

### Changed

- **Verified against pi 1.11.0**: the `pi-coding-agent` devDependency is bumped 1.10.0 -> 1.11.0 and
  recorded in `pi-compat.json`. Typecheck, the unit suite (23 tests) and the load smoke pass
  unchanged, so no pi contract moved.

## [v0.1.5] - 2026-12-21

### Fixed

- **Hyphenated and dotted search terms**: FTS5's query parser, not the tokenizer, reads a bare `-`
  as the NOT operator and a `.` as syntax, so an ordinary term like `web-node`, `x402-list.com` or
  `2026-12-15` failed with "no such column" or a parse error before `search` ever matched it.
  `sanitizeFtsQuery` now quotes each such token into a phrase before the MATCH, leaving barewords,
  already-quoted phrases, the AND/OR/NOT/NEAR operators, parens and trailing `*` prefix wildcards
  untouched.

## [v0.1.4] - 2026-12-18

### Fixed

- **Self-heal when an older build shares the index**: a session still running 0.1.2/0.1.3 could
  re-index a grown transcript in full (rows without `source_offset`, addresses restarting at `L0`)
  while leaving `files.row_seq`/`indexed_bytes` untouched; the next tail refresh then appended onto
  stale bookkeeping and duplicated addresses. `appendTail` now verifies the stored row count matches
  `row_seq` and that no row for the file lacks `source_offset`, and falls back to a full re-parse
  when it does not.

## [v0.1.3] - 2026-12-18

### Changed

- **Tail-only refresh**: a JSONL transcript that grew is re-parsed only from its last indexed byte
  (guarded by a head + boundary fingerprint; a shrunken or rewritten file still re-parses whole).
  Previously every changed transcript — e.g. a 3.45 GB session that gained one message — was
  re-read and re-inserted in full, which is what made a search hang for tens of seconds while a
  large session grew. Appendices keep the opaque address sequence (`L<seq>`) continuing from a
  stored `row_seq`. agy stores stay on a full re-parse (their steps are updated in place, not
  append-only).
- **`thinking` is O(1)**: every row stores `source_offset` (the byte offset of its raw line) and the
  `thinking` action seeks straight to that line instead of streaming the whole file (~46 s on the
  largest session). Rows indexed before the migration fall back to the old scan until the backfill
  runs.
- **Index hygiene**: `rows_fts` is now an external-content FTS5 table (`content='rows'`), dropping
  the duplicate copy of every row's text, and `VACUUM` + WAL truncate runs after the migration
  (index ~7.1 GB → ~4 GB; ~3 GB of free pages from churn reclaimed).
- One-time migration on first refresh after upgrade: `ALTER TABLE files` (tail-tracking columns),
  `rows.source_offset`, `CREATE INDEX rows(path)`, existing files seeded from their current state,
  then a backfill re-parse for `source_offset` + FTS rebuild + `VACUUM` (~10 min on this host's
  7.1 GB index; paid once, by whichever search comes first).

## [v0.1.2] - 2026-12-17

### Changed

- The factory-time index rebuild is gone. The shared index is persistent and warm, and every
  `transcript_search` refreshes before querying, so freshness lives where it is observed. Measured
  2026-12-17 (CDP `--cpu-prof` on a fresh headless pi): the factory rebuild re-parsed 4 changed
  transcripts for **56% of a fresh pi's startup CPU (11.8 s of 21 s)**, and the first pi to start
  after transcripts grew paid it while every later pi found them indexed — on a loaded host that
  stretched the session→model_change window toward the ~129 s launches Lobo reported.

## [v0.1.1] - 2026-12-17

### Changed

- The index refresh moved out of the per-`tool_call` hook and into the `transcript_search` execute,
  so it fires before each SEARCH instead of after every tool call. A refresh of the shared index
  re-parses every transcript that grew since the last one (0.5–1.5 s measured, dominated by the
  largest changed file — up to ~3.3 GB); on a busy host that made the tool add up to ~1.5 s to
  every unrelated tool call. Search is still up-to-the-minute.

### Fixed

- `~` paths in `extraStores` expand with `os.homedir()` when `HOME` is unset: Windows carries the same
  value in `USERPROFILE`, which `os.homedir()` reads, so a `~` path resolved to an empty home there.
  The config test's separator-sensitive assertion now joins with `path.join`.

## [v0.1.0] - 2026-12-16

First release. One read-only tool, `transcript_search`, with three actions sharing one FTS5 index and
one address scheme.

### Added

- **search** — project-scoped FTS5 + BM25 over every harness's transcripts on this host. Outcome-rich
  hits: each carries the step's status (exit code / isError), a first line of output, and a Date/Time,
  so the "error string in an exit-0 result" case is visible at search time. Capped and ranked.
- **read** — the full content of one hit by its address.
- **thinking** — the thinking block(s) around an address, fetched from the raw file. Thinking is
  addressable but never searched.
- **Four format adapters** (pi, Claude Code, codex/cwc, agy) normalizing each transcript shape into one
  Row the index stores.
- **Per-host SQLite FTS5 index** (`node:sqlite`, no native dependency) at
  `~/.local/state/pi-transcript-search/index.db` (XDG state, never synced) — a rebuildable cache, keyed
  on (path, size, mtime), refreshed incrementally on every tool call so search is up-to-the-minute,
  including the agent's own active session. The file is PERSISTENT, so a second session on the same
  host starts warm instead of re-indexing the host; it runs in WAL mode with a busy timeout so several
  sessions share one index without locking each other, and an unusable file is moved aside rather than
  failing the session. `npm run warm-index` pre-builds it (857 transcripts / 680 s measured, one-time).
- **Project scoping** by git-repo identity, with an operator override/exclusion map.
- **Roster bridge** — a hit from a live agent names it (marshal nickname), joined at query time from the
  live roster over the daemon's websocket, keyed on the SESSION id: a pi row on `pi-<sha1(transcriptPath)>`
  (marshal-pi's own id), other harnesses on their recorded session id. Best-effort throughout — gated on
  marshal being loaded, and silent without a daemon.
- **Store discovery** across the four default stores, including an orchestrator's per-session
  `agents/<session>/--<cwd-slug>--/` tree, PLUS operator-configured **extra stores** (additional
  transcript locations scanned recursively) so a host with non-default transcript paths is indexed
  without forking the package.
- **Config** (`transcript-search.json` in pi's agent dir): `extraStores` and `overrides`, read fresh on
  every tool call; a missing or malformed file is the defaults.
- Load smoke (pi's jiti transform), unit suite, and CI (ubuntu/macos/windows, node 22.19 + 24).
- **Integration harness** (`npm run harness`) — drives the real registered tool's `execute()` against
  this host's real transcripts on the two projects with the most harness coverage on it (one spanning
  all four harnesses, a second spanning several), DISCOVERED rather than named so the harness runs on
  any host, asserting discovery, scoping, four-harness coverage, ranked search, `read`,
  `thinking`, the nickname join, project separation, and index persistence. Exit code is the verdict.
