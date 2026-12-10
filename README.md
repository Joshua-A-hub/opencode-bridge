# opencode-bridge

Run [opencode](https://opencode.ai) as a **supervised subagent** from any AI agent.

opencode is already a capable coding agent. What it lacks is a way to be *delegated to*: give it
an order, watch what it does, approve or deny what it asks for, and find out what it cost.
`ocbridge` is that missing layer.

```
orchestrator agent  ──MCP──►  ocbridge  ──HTTP + SSE──►  opencode server
    (or a human via CLI)         │
                                 └──► .ocx/runs/<session>.ndjson
```

## Status

Early, but the foundation is real and tested against opencode 1.19.3:

- [x] `serve` / `stop` / `status` / `doctor` — lifecycle and compatibility checks
- [x] `models` — full catalog, free models first, largest context first
- [x] `delegate` / `watch` — hand off work and follow it, with stall detection
- [x] `progress` — one-line digest: state, tools, files, cost
- [x] `pending` / `approve` / `deny` — permission gate, decisions tiered by risk
- [x] `diff` / `report` — git-attributed changes and a cost/token summary
- [x] `review` — bounded review loop: converged, repeated finding, or round cap
- [x] `failover` — switch a hung session to another free model, probed before switching
- [x] `fanout` / `watch-many` — parallel workers with disjoint, enforced scopes
- [x] `abort` — stop a session
- [x] `mcp` — the same operations for any MCP client, instructions included

New here? Start with [docs/QUICKSTART.md](docs/QUICKSTART.md) — including the exact prompt to
give your agent.

The design, the API surface it depends on and what was learned by running it live in
[docs/DESIGN.md](docs/DESIGN.md). A step-by-step manual test plan lives in
[docs/TESTING.md](docs/TESTING.md).

## Install

Not published to npm yet. From source:

```bash
git clone https://github.com/Joshua-A-hub/opencode-bridge.git
cd opencode-bridge
npm install
npm run build
node dist/cli.js --help
```

Requires Node 20+ and [opencode](https://opencode.ai) installed and authenticated
(`opencode auth login`).

## Usage

```bash
ocbridge serve          # start the opencode server (no-op if already running)
ocbridge status         # is it up? which version? how many sessions?
ocbridge models         # what can I run? context, cost and effort presets
ocbridge models --json  # same, for an agent to present as options
ocbridge doctor         # does this opencode version still expose what we need?
ocbridge stop
```

### Delegating work

```bash
ocbridge delegate "add a test for parseDate" --dir ./app --model opencode/big-pickle
# session ses_abc123
# follow: ocbridge watch ses_abc123 --follow

# safer: commit pending changes first, so the diff is clean and a bad run is
# one `git reset` away
ocbridge delegate "refactor the parser" --dir ./app --snapshot

ocbridge watch ses_abc123 --follow   # stream until idle, stall or timeout
ocbridge watch ses_abc123            # just the new lines since the last check
```

`delegate` returns immediately: the work happens inside opencode, not in your shell.
`watch --follow` records the session to `~/.ocx/runs/<session>.ndjson` and prints a compact
trace:

```
03:10:48 status  busy
03:10:50 tool    write (pending)
03:10:50 tool    write .../final.txt (completed)
03:10:51 cost    8677 tokens, $0
03:10:53 text    Listo.
03:10:54 idle    session finished
```

A model call can hang with no error at all — the session just stays `busy`. That is why
`watch --follow` has a `--stall` budget: after that many quiet seconds it reports `STALLED`
instead of waiting forever. Exit codes: `0` reached idle, `2` did not.

### Permissions

Every session gets a safe ruleset: reads, searches and edits run unattended, **shell commands
ask first**. When opencode asks, the session blocks until someone answers — it does not time out
on its own.

```bash
ocbridge pending <session>                              # what is it waiting for?
ocbridge approve <session>                              # allow once
ocbridge approve <session> --always                     # allow this pattern from now on
ocbridge deny <session> --message "not in this repo"    # refuse, with a reason
```

The reason is handed back to the model, which adapts instead of giving up:

```
03:21:24 ASK     bash ["echo esto-debe-negarse"] id=per_...
03:21:35 tool    bash (error)
03:21:38 text    El comando fue bloqueado por permisos (no se ejecutó).
03:21:38 idle    session finished
```

Custom policy goes in `.ocx.json` as `permission`: an array of
`{ "permission": "bash", "pattern": "git *", "action": "allow" }` where action is
`allow`, `ask` or `deny`.

### Reviewing the result

```bash
ocbridge diff <session>     # what changed, with line counts
ocbridge report <session>   # model, effort, duration, tokens, cost, changes
```

```
M  README.md  +2 -0
M  dirty.txt  +1 -1  (already dirty before)

1 file(s) changed by this session
```

```
session   ses_da2033...
  model     opencode/big-pickle (effort default)
  duration  14s
  cost      $0
  tokens    7.5k (in 7.2k, out 175, reasoning 72)
  changes   1 file(s), +2 -0
```

Attribution uses **git**, not opencode's own `/session/{id}/diff` — that endpoint returned
nothing even where a file demonstrably changed. `delegate` records which files were already
dirty, so pre-existing edits are never blamed on the session.

`diff` therefore requires a git repository. That is also the safety net: commit before
delegating and a bad run is one `git reset` away.

### Use it from another agent (MCP)

```bash
ocbridge mcp     # speaks the Model Context Protocol over stdio
```

Register it in any MCP client — Claude Code, Cursor, or an agent like this one:

```json
{
  "mcpServers": {
    "opencode-bridge": { "command": "ocbridge", "args": ["mcp"] }
  }
}
```

Nine tools: `ocbridge_status`, `ocbridge_models`, `ocbridge_delegate`, `ocbridge_watch`,
`ocbridge_pending`, `ocbridge_permission`, `ocbridge_diff`, `ocbridge_report`, `ocbridge_abort`.

An orchestrating agent can then run the whole loop — delegate, follow, approve, report —
without ever seeing a command line. stdout carries only protocol traffic; diagnostics go to
stderr.

Optional server password:

```bash
ocbridge serve --password my-secret     # or OPENCODE_SERVER_PASSWORD
```

Without a password the server is unsecured — which is fine for loopback, but worth knowing.

## Platform

Developed and tested on **Windows** first — that is where opencode's npm shim needs special
handling (the `opencode` on PATH is a `.cmd` wrapper that `spawn` cannot execute directly, so the
real `.exe` is resolved instead).

The code is deliberately platform-neutral: the only OS-specific branch is binary resolution.
Linux and macOS should work, but they are **not supported yet** until the Windows version is solid.

## Configuration

`.ocx.json` in the working directory:

```json
{
  "port": 4096,
  "hostname": "127.0.0.1",
  "password": "optional",
  "opencodeBin": "optional/explicit/path",
  "defaultModel": "opencode/big-pickle",
  "defaultVariant": "high"
}
```

Precedence: CLI flags → environment → `.ocx.json` → defaults.

## License

MIT
