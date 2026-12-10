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

- [x] `serve` — start/reuse a detached opencode server
- [x] `stop` — clean shutdown with signal fallback
- [x] `status` — health, version, live sessions
- [x] `doctor` — verifies the opencode API surface before you rely on it
- [x] `models` — catalog with context, cost and reasoning-effort variants
- [x] `delegate` / `watch` — hand off work and follow it, with stall detection
- [x] `pending` / `approve` / `deny` — permission gate
- [x] `abort` — stop a session
- [ ] `diff` / `report`
- [ ] MCP server

The design and the reasoning behind it live in [PLAN.md](PLAN.md).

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
