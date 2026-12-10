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
- [ ] `delegate` / `watch` — hand off work and follow it
- [ ] `pending` / `approve` / `deny` — permission gate
- [ ] `diff` / `report` / `abort`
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
