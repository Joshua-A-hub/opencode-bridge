# Changelog

## 0.2.1 — 2026-12-12

### Added

- `ocbridge_doctor` and `ocbridge_stop` as MCP tools. These were the last two
  commands that only existed in the CLI, so the MCP surface now covers
  everything. Neither auto-starts the server: doctor would "fix" what it
  diagnoses, and stop would start one just to kill it.

## 0.2.0 — 2026-12-10

### Added

- Progress digest: `progress`, `watch --heartbeat` and `ocbridge_progress` report state, elapsed
  time, tools, files and cost without interrupting the work.
- `watch-many` / `ocbridge_watch_many`: one consolidated table for several sessions. Four workers
  polled separately is four times the noise.
- Review loop (`review` / `ocbridge_review`) with three stop conditions: converged, a finding
  repeated from the previous round, or the round cap. State is on disk, so an interrupted
  conversation cannot lose the round count.
- Automatic model failover (`failover` / `ocbridge_failover`): free models only, context >= 1M
  first, candidate probed before switching, failed models excluded per session. If no free model
  answers it stops — it never switches to a paid one.
- Parallel fan-out (`fanout` / `ocbridge_delegate_many`): every worker declares a scope, overlaps
  are rejected before any session exists, one snapshot, atomic creation.
- Declared scope per session; `diff`, `report` and `progress` are filtered to it.

### Changed

- `watch` slices default to 60s and cap at 180s: MCP clients cut longer calls on their own
  transport timeout, which is not a stall.
- Model catalog is ordered free-first, then by descending context, and agents are told to show
  the full list instead of a shortlist.

### Fixed

- A queued session was reported as finished. State now comes from the message stream, because
  `/session/status` returns `{}` while a session is generating.
- Progress counts tools from the messages API, not only from the run log, which exists only when
  somebody watched.
- `diff` survives an intermediate commit; a later `--snapshot` used to erase attribution.
- A watcher joining after a permission event reported `STALLED` instead of `WAITING`.
- `--version` printed the help text.

## 0.1.0 — 2026-12-09

First working version. Runs opencode 1.19.3.

### Added

- `serve` / `stop` / `status`: detached server lifecycle with clean shutdown, signal fallback
  and password support (`OPENCODE_SERVER_PASSWORD`).
- `doctor`: checks the opencode version and every API route the tool depends on.
- `models`: provider catalog with context size, cost and reasoning-effort presets; `--json` and
  `--provider`.
- `delegate`: creates a session and queues the order without blocking. Supports `--model`,
  `--variant`, `--agent`, `--dir` and `--snapshot`.
- `watch`: compact event log to `~/.ocx/runs/<session>.ndjson`; `--follow` streams until idle,
  stall or timeout.
- Stall detection: a hung model call is reported as `STALLED` (exit `2`) instead of looking like
  progress.
- Permission gate: `pending`, `approve`, `deny` with a default ruleset where shell commands ask
  and reads/edits do not.
- `abort`: stop a session.
- `diff`: git-attributed changes, with a baseline captured at delegation time so pre-existing
  edits are never blamed on the session.
- `report`: model, effort, duration, tokens, cost and change summary.
- MCP server (`ocbridge mcp`) exposing nine tools over stdio.

### Notes

- Requires Node 20+ and an authenticated opencode installation.
- Tested on Windows. Linux and macOS are exercised in CI but not hand-tested yet.
