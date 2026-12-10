# Design

`opencode-bridge` sits between an orchestrating agent and a local
[opencode](https://opencode.ai) server. It turns opencode from "an agent you talk to in a
terminal" into "a subagent you can delegate to, watch, and gate".

This document records what the implementation depends on, why it is built that way, and what
was learned by running it rather than reading about it.

## 1. The problem

opencode already has its own agent loop, tools, models and permission system. What it lacks is
an interface for being *managed*:

- hand it work without blocking your own process,
- see what it is doing while it does it,
- approve or refuse what it asks for,
- know what it changed and what it cost.

The alternatives are all bad: copy-paste from a terminal, `opencode run` blocked with no way to
intervene, or a bespoke integration per consumer. `ocbridge` is the missing layer.

## 2. Architecture

```
orchestrator agent ──MCP/stdio──► ocbridge ──HTTP + SSE──► opencode server
   (or a human)                     │                       127.0.0.1:4096
                                    └──► ~/.ocx/runs/<session>.ndjson
```

Three parts, one binary:

| Part | Consumer | Role |
|---|---|---|
| server manager | nobody, it is plumbing | start / reuse / stop a detached `opencode serve` |
| CLI | humans and scripts | `delegate`, `watch`, `approve`, `diff`, `report`… |
| MCP server | agents | the same operations as tools |

The log on disk is deliberate. The orchestrator can end its turn and resume reading later; no
in-memory state is lost, and several sessions can be followed at once.

## 3. API surface we depend on

All verified against opencode 1.19.3 by reading `/doc` from a live server.

| Operation | Endpoint | Notes |
|---|---|---|
| health | `GET /global/health` | returns the version |
| catalog | `GET /config/providers` | models, cost, context, **variants**; already filtered to providers with credentials |
| create session | `POST /session?directory=` | accepts a `permission` ruleset |
| order | `POST /session/{id}/prompt_async?directory=` | does **not** block |
| correct | same, same session | |
| events | `GET /global/event` | SSE; prefer global over the directory-scoped `/event` |
| pending permissions | `GET /permission?directory=` | directory-scoped |
| answer permission | `POST /permission/{id}/reply?directory=` | `once` \| `always` \| `reject` |
| progress | `GET /session/{id}/todo?directory=` | |
| stop | `POST /session/{id}/abort?directory=` | |
| shutdown | `POST /global/dispose` | does not actually terminate the process |

Only the **v1** surface is used. A v2 API exists (`/api/session/...`, with `prompt` and a
blocking `wait`); mixing the two can produce sessions that are invisible to each other, so the
project deliberately stays on v1.

## 4. Models and reasoning effort

`GET /config/providers` returns, per model: cost, `limit.context`, `capabilities.reasoning` and
`variants`. The variants are the valid values of the `variant` field, i.e. reasoning effort:

```
deepseek/deepseek-v4-pro     → low, high, max
opencode/muse-ember-1.1-free → minimal, low, medium, high, xhigh, max
opencode/hy4-flash-free      → none, high
```

`ocbridge models` renders that as a table; `--json` hands it to an agent so it can present
options and ask the user to choose model *and* effort.

A free-tier model is not a stable dependency. The same model that answered in 15 seconds once
hung forever on the next call, with no error. That is why models can be pinned per delegation and
why the watcher has a stall budget.

## 5. Permissions: three levels

opencode asks before running shell commands; reads and edits usually go through untouched. The
bridge makes that policy explicit instead of inheriting defaults.

**Level 1 — declared policy.** Every session is created with a `PermissionRuleset`. The default
is: reads, searches and edits allowed; `bash` asks.

```json
[
  { "permission": "read",  "pattern": "*", "action": "allow" },
  { "permission": "edit",  "pattern": "*", "action": "allow" },
  { "permission": "bash",  "pattern": "*", "action": "ask"   }
]
```

**Level 2 — the orchestrator answers.** `permission.asked` arrives on the event stream;
`approve`/`deny` replies with `once`, `always` or `reject`. A rejection carries a message that
the model receives, so it adapts instead of failing.

**Level 3 — project config.** `.ocx.json` (`permission` key) overrides the default ruleset.

A session blocked on a permission **never times out on its own**. This is a design property of
the protocol, not a bug: the gate is absolute. The consequence is that an unattended session can
wait forever, which is why `watch` reports `WAITING` (with the permission id) rather than an
ambiguous "still working".

## 6. Change attribution

opencode's own `GET /session/{id}/diff` returned an empty list even inside a git repository
where a file demonstrably changed, so the bridge does not use it.

Instead:

1. on `delegate`, the working tree state is recorded as a **baseline** — which files are already
   dirty;
2. after the session, `git status` (scoped to the delegated directory) is compared against it;
3. files that were already dirty are labelled `(already dirty before)` and never blamed on the
   session;
4. `--snapshot` commits everything first, so attribution is unambiguous and a bad run is one
   `git reset` away.

`diff` therefore requires a git repository and fails loudly when there is none, rather than
returning a misleading empty list.

Git resolves to the **nearest enclosing** repository, which can be far above the delegated
directory. A home directory that happens to be a repo is the classic trap: an unscoped
`git status` then dumps the entire home tree into the diff. Every git call is scoped with a `.`
pathspec and paths are rebased onto the delegated directory.

## 7. Telling "working" from "hung"

A hung model call emits nothing: no error, no delta, no idle. It looks exactly like thinking.

The watcher keeps a stall budget (`--stall`, default 180s). If no event arrives within it, the
session is reported as `STALLED` and the command exits with code `2` instead of pretending the
task is still in progress. Silence while a permission is outstanding is reported as `WAITING`,
which is a different diagnosis and a different remedy.

Exit codes: `0` reached idle, `2` did not.

## 8. The run log

`~/.ocx/runs/<session>.ndjson`, one compact event per line:

```
03:10:48 status  busy
03:10:50 tool    write (pending)
03:10:50 tool    write .../final.txt (completed)
03:10:51 cost    8677 tokens, $0
03:10:53 text    Listo.
03:10:54 idle    session finished
```

Kept outside the project on purpose: a delegation may target any directory and the orchestrator
must be able to follow it from anywhere. Streaming deltas are dropped; duplicate `status` rows
and the `running` phase of each tool are collapsed. The log is meant to be read by a model, so
signal density matters more than completeness.

## 9. MCP surface

| Tool | Purpose |
|---|---|
| `ocbridge_status` | server health, version, pid, session count |
| `ocbridge_models` | catalog with cost, context and effort presets |
| `ocbridge_delegate` | create a session and queue the order |
| `ocbridge_watch` | read what happened; `follow` streams until idle/stall/permission |
| `ocbridge_pending` | outstanding permission requests |
| `ocbridge_permission` | approve or deny |
| `ocbridge_diff` | git-attributed changes |
| `ocbridge_report` | model, effort, duration, tokens, cost, changes |
| `ocbridge_abort` | stop a session |

stdout carries protocol traffic only; every diagnostic goes to stderr.

## 10. Layout

```
src/
  cli.ts      command surface
  mcp.ts      MCP server (loaded on demand)
  client.ts   typed wrapper over the HTTP API
  server.ts   process lifecycle, binary resolution, auth headers
  events.ts   SSE parsing and event compaction
  runs.ts     run log and cursors
  git.ts      baseline capture and attribution
  models.ts   catalog normalization and table rendering
  doctor.ts   compatibility checks against /doc
  config.ts   flags > env > .ocx.json > defaults
  types.ts    wire types
```

## 11. Compatibility notes

Findings that only appear at runtime. Each one is a thing that would silently break the tool if
opencode changes it.

| Finding | Consequence |
|---|---|
| `/config/providers` is filtered by credentials | no need to cross-check `auth.json`; a provider can simply be absent |
| `/global/dispose` answers 200 but does not exit | `stop` must escalate to a signal |
| `/doc` does not list itself in its own `paths` | route checks must not include it |
| `opencode` on Windows PATH is a `.cmd` shim | `spawn` cannot execute it; resolve the real `.exe` |
| `/event` is directory-scoped | connecting without `?directory=` yields heartbeats only |
| `/global/event` wraps events in `payload` and duplicates each as `payload.type === "sync"` | unwrap, then drop `sync` |
| a hung model call is silent | stall budget, otherwise supervision is theatre |
| `/session/{id}/diff` returned nothing inside a git repo | attribution is computed with git instead |
| permission endpoints are directory-scoped | reply without `?directory=` is a 404; resolve it from the session |
| git resolves to the nearest enclosing repo | scope every git call with a `.` pathspec |

`ocbridge doctor` checks the version and the routes the tool depends on, so a bad upgrade is
reported as an incompatibility instead of a mysterious 404 mid-task.

## 12. Platform policy

Windows first: that is where the `.cmd` shim problem lives. The code is otherwise platform
neutral — the only OS-specific branch is binary resolution. Linux and macOS are expected to work
and are exercised in CI, but are not claimed as supported until tested by hand.

## 13. Known limitations

- One server per port; no multi-server orchestration.
- `diff` needs git; directories without it can be delegated to but not reviewed.
- The permission gate is only as good as the ruleset: `bash` is gated, file edits are not.
- Free-tier models can stall; pin a model for anything that matters.
- No structured output request yet (`outputFormat` exists in the API but is unused).

## 14. Roadmap

| Phase | Deliverable | State |
|---|---|---|
| 0 | `serve` / `stop` / `status` / `doctor` | done |
| 1 | `models` | done |
| 2 | `delegate` / `watch` | done |
| 3 | permission gate | done |
| 4 | `diff` / `report` / `abort` | done |
| 5 | MCP server | done |
| 6 | docs, CI, npm packaging | in progress |
