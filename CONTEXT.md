# pi-transcript-search glossary

The words this package's code and docs use, and what each one means. When code and this file disagree,
this file wins and the code is renamed.

## The tool

**Transcript search**:
The one read-only pi tool (`transcript_search`) this package registers. It has three actions —
`search`, `read`, `thinking` — sharing ONE index and ONE address scheme so they cannot drift.
_Avoid_: the search tool, transcript-search (those name the package, not the tool)

**Search**:
The `search` action: a project-scoped FTS5 + BM25 query over every harness's transcripts on this host.
Returns outcome-rich hits (each carrying the step's status, a first line of output, and a Date/Time),
capped and ranked. Thinking blocks are never searched.

**Read**:
The `read` action: the FULL content of one hit, fetched by its address. Used when a hit's excerpt or
first line is not enough.

**Thinking**:
The `thinking` action: the thinking block(s) around an address, fetched from the raw file. Thinking is
addressable but never searched (a separate concern: finding it vs reading it).

## The data

**Row**:
One indexed unit of a transcript: a message, a tool call, or a tool result. Thinking blocks are NOT
rows. Every row carries project, harness, session id, timestamp, kind, content, an optional status and
first line, an opaque address, the raw path, and the transcript's cwd.

**Address**:
The opaque per-adapter token the `read` and `thinking` actions key on to fetch full content from the raw
file (a row ordinal for the JSONL harnesses, a step index for agy). Never parsed by the tool.

**Source offset**:
The byte offset of the raw line a row came from — where the `thinking` action seeks to read that
row's thinking blocks without streaming the file.

**Outcome** (status / first line):
What a tool step produced: an exit code (bash), `isError` (MCP), or undefined. The first line of a tool
result's output is kept so a hit shows what happened without a second call. This is what makes the
"403 with exit 0" case visible at search time.

**Project**:
The scoping key for a search: the transcript directory's git-repo identity
(`git rev-parse --git-common-dir`), or an operator override. A non-repo directory is its own project.

## The index

**Index**:
The per-host SQLite FTS5 index — a REBUILDABLE CACHE, not a store. Transcripts are the source of truth;
a stale or lost index is repaired by rebuilding, never by re-recording. Keyed on (path, size, mtime):
a transcript is only re-parsed when its file changed. It is a real FILE
(`~/.local/state/pi-transcript-search/index.db`, XDG state, never synced), in WAL mode, so a second
session on the host opens it warm instead of paying the cold build again, and sessions share it
without locking each other.

**Refresh**:
The incremental re-index: on every tool call, any file whose (size, mtime) changed is refreshed — a
JSONL transcript by parsing only its **Tail**, an agy store or a transcript whose fingerprint changed
whole. This is what makes search up-to-the-minute, including the agent's OWN active session (the open
file is indexed too). `npm run warm-index` is the full pass, for pre-building a host's index; there is
no watcher and no timer.

**Tail**:
The bytes appended to a JSONL transcript since its last **Refresh** — the only part of a changed
transcript that is parsed; a shrunken file or a head/boundary fingerprint mismatch re-parses the
file whole.

**Harness**:
The integration check (`npm run harness`) that drives the real tool against this host's real
transcripts on the multi-harness projects, rather than fixtures. It is the evidence that the four
adapters, the scoping, and the persistence actually hold on real transcripts; unit tests stay
hermetic.

**Extra store**:
An operator-configured additional transcript location (`extraStores` in the config), scanned recursively
for its harness's files. This is how a host whose sessions write transcripts somewhere non-default
(an orchestrator's per-session store, a custom `--session-dir`, a second harness root) is indexed without
forking the package.

## The bridge

**Roster bridge**:
The join that names a live agent on a search hit, so the calling agent can DM it. cwd selects the
PROJECT; the **session id** picks WHICH agent among those sharing a cwd (a pi row keys on
`pi-<sha1(transcriptPath)>`, marshal-pi's own id; other harnesses on their recorded session id), and
the marshal roster resolves the live nickname. The nickname is ephemeral marshal state, joined at
query time, never stored per row — a stored snapshot would go stale when a session exits. An earlier
design used the launcher's claim file to disambiguate a shared cwd; the session id replaced it because it
is exact where the claim file was a guess (two `-c` launches in one directory share a cwd and a claim
tells you nothing about WHICH conversation a row came from).
