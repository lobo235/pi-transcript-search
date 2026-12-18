# pi-transcript-search

A read-only pi tool that searches every agent's past transcripts on the host — pi, Claude Code,
codex/cwc, agy — for the current project, with per-message thinking-block access.

One tool, `transcript_search`, three actions sharing one index and one address scheme:

- **search** — project-scoped FTS5 + BM25 over every harness. Outcome-rich hits: each carries the
  step's status (exit code / isError), a first line of output, and a Date/Time, so "an error string in
  an exit-0 result" is visible at search time. A hit from a live agent names it, so you can DM it.
- **read** — the full content of one hit by its address.
- **thinking** — the thinking block(s) around an address, fetched from that row's own raw line (by
  stored byte offset) rather than streaming the file. Thinking is addressable but never searched.

The index is a per-host SQLite FTS5 cache (`node:sqlite`, no native dependency) at
`~/.local/state/pi-transcript-search/index.db` (XDG state, never synced), refreshed incrementally
before every search: a JSONL transcript that grew is tail-parsed (only the appended bytes, guarded
by a head + boundary fingerprint; a rewrite or shrunken file re-parses whole), so search is
up-to-the-minute — including your own active session — without re-reading large files. Transcripts
are the source of truth; the index is disposable. It runs in WAL mode so several agent sessions on
one host share it without locking each other.

The first build indexes every transcript on the host: measured at **857 transcripts / 680 s**. That is
a one-time cost — later sessions only index new and changed files — and
`npm run warm-index` pays it ahead of time instead of at a session's first tool call. Upgrading from
v0.1.2 or earlier runs a one-time migration on the first refresh (re-parse for source offsets,
external-content FTS rebuild, VACUUM) that the search waits on once, then every later search is fast.

## Install

```bash
pi install npm:pi-transcript-search@0.1.0
```

Or, to try an unreleased change for one session:

```bash
pi -e ~/dev/pi-transcript-search
```

## What it indexes

By default, the four harness stores under your home directory:

| Harness | Location |
|---|---|
| pi | `~/.pi/agent/sessions/` (incl. an orchestrator's per-session `agents/<session>/--<cwd-slug>--/` tree) |
| Claude Code | `~/.claude/projects/` |
| codex / cwc | `~/.codex/sessions/<y>/<m>/<d>/` |
| agy | `~/.gemini/antigravity-cli/conversations/*.db` |

**Non-default transcript paths?** Point the tool at them — no fork needed. Copy
[`config.example.json`](./config.example.json) to `transcript-search.json` in pi's agent dir
(`~/.pi/agent`, or `PI_CODING_AGENT_DIR`) and list the extra locations:

```json
{
  "extraStores": [
    { "path": "~/dev/my-project/.pi/custom-sessions", "harness": "pi" },
    { "path": "~/shared/claude-root", "harness": "claude", "project": "shared" }
  ]
}
```

Each `extraStores` entry is `{path, harness?, project?}`: `path` is a directory scanned recursively
(`~` is expanded) for that harness's transcript files; `harness` defaults to `pi`; `project` optionally
labels the transcripts instead of deriving it from the git repo. The config is read fresh on every tool
call, so an edit needs no restart. A missing or malformed file is the defaults.

`overrides` maps a transcript's directory to a project name (the lesson-projects pattern: one
`repo-or-dir -> project` per line, `#` comments, `-> -` to exclude) when git-repo identity is not what
you want.

## Naming a live agent

A search hit from a session that is live right now names that agent (its marshal nickname), so you can
DM it to collaborate. The nickname is joined at query time from the live marshal roster — never stored
per row — so it cannot go stale. The join is on the **session id**, which is what tells two agents in
one repository apart: a pi row keys on `pi-<sha1(transcriptPath)>` (marshal-pi's own session id, which
is a hash of the transcript path), and every other harness keys on the session id its transcript
records. Both the wire and the join are best-effort: no marshal, no daemon, or a session that has
left simply means no nickname.

## Development

```bash
npm install
npm test            # typecheck + unit suite + load smoke
npm run check-pack
npm run harness     # integration harness over this host's real transcripts
npm run warm-index  # pre-build this host's index (idempotent, incremental)
```

`pi-compat.json` records the pi versions this package is verified against; `npm test` resolves the
pinned pi-coding-agent and loads the extension through pi's own jiti transform, so a module that node
loads happily but pi cannot still fails the gate.

### The integration harness

`npm run harness` is not a unit test: it registers the real tool the way pi does and calls
`execute()` — the same path a model call takes — against **this host's real transcripts**, on the two
projects with the most harness coverage on that host. It discovers them rather than naming them, so
the harness runs anywhere and asserts the shape it promises — one project spanning all four harnesses
(pi, Claude Code, codex, agy) and a second spanning several — instead of two directories on one
machine.

It asserts the end-to-end promises: discovery and git-identity scoping, four-harness coverage, ranked
search with well-formed hits, `read`, `thinking`, the live marshal nickname join, project separation,
and that the index is a real file a second session reopens warm in WAL mode. Exit code is the verdict;
the table is the report. It reads the host's transcripts, so it runs where they are — not in CI.

## License

MIT
