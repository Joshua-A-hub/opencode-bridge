# Changelog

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
