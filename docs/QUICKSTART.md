# Quickstart

For someone who just found this repo and wants their agent to start using opencode as a
subagent.

## 1. Requirements

- Node 20+
- [opencode](https://opencode.ai) installed and authenticated: `opencode providers list` must
  show at least one credential.

No npm account is needed to *use* this. An account is only required to publish it.

## 2. Install

```bash
npm install -g opencode-bridge
```

or from source:

```bash
git clone https://github.com/Joshua-A-hub/opencode-bridge.git
cd opencode-bridge
npm install
npm link
```

Either way you end up with an `ocbridge` command.

## 3. Check it

```bash
ocbridge doctor
```

`result: OK` means your opencode version exposes everything this tool needs. If a route is
missing, opencode changed its API — do not debug your own setup.

## 4. Let the commands start the server

Nothing to configure. `delegate` and `watch` start a detached `opencode serve` on port 4096 the
first time and reuse it afterwards.

```bash
ocbridge serve      # optional, to start it up front
ocbridge stop       # optional, to shut it down
```

The server is loopback-only and unsecured by default. Set `OPENCODE_SERVER_PASSWORD` if you want
basic auth.

## 5. Connect your agent (MCP)

Add to your MCP client config:

```json
{
  "mcpServers": {
    "opencode-bridge": {
      "command": "ocbridge",
      "args": ["mcp"],
      "cwd": "/absolute/path/to/your/project"
    }
  }
}
```

`cwd` matters: it is the default working directory for delegated work.

## 6. What to tell your agent

Paste this into the agent that should orchestrate. It is deliberately explicit about the two
things agents get wrong: delegating outside the project, and approving permissions on their own.

```
Use the "opencode-bridge" MCP server to delegate work to opencode. You are the
orchestrator: you plan and split the task, opencode executes it.

For each task:
1. Pick a model with ocbridge_models. Show me 2-3 options with cost and context and
   ask which model and which effort (variant) before delegating.
2. Delegate with ocbridge_delegate, always passing dir: the project directory I gave you.
3. Follow with ocbridge_watch follow=true. Report progress as milestones, not event by event.
4. If it asks for a permission (a `permission` event, or WAITING), show me the exact
   command and ask before approving. Never use reply=always without my say-so.
5. If watch returns STALLED, call ocbridge_abort and tell me.
6. When it finishes: ocbridge_diff and ocbridge_report, then summarize what changed and
   what it cost. Do not repeat opencode's own summary as fact — the diff is the truth.

Rules:
- Never delegate in the home directory or outside the project I named.
- Do not delegate without an explicit model if the default one stalled before.
- Files that the diff marks as "(already dirty before)" are mine, not opencode's.
```

## 7. The loop you will see

```
you → agent → ocbridge_delegate ──► opencode works
                    │
                    ├── ocbridge_watch ──► progress
                    ├── ocbridge_permission ──► you approve or deny
                    └── ocbridge_diff + ocbridge_report ──► what changed, what it cost
```

## Notes for whoever is trying this first

- Pin a model. Free-tier models occasionally hang with no error; `ocbridge_watch` reports that
  as `STALLED` (exit 2) rather than pretending it is still working.
- Commit before delegating, or use `--snapshot`, so `diff` attributes changes correctly and a bad
  run is one `git reset` away.
- A session waiting for a permission never times out. If you walk away, it waits.
