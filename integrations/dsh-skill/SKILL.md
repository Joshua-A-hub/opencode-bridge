---
name: orquestar-opencode
description: >
  Orchestrates opencode as a supervised subagent through the "opencode-bridge"
  MCP server (ocbridge_* tools). Use when the user asks to delegate work to
  opencode, list available models and their reasoning effort, supervise a
  session, approve or deny its permission requests, or review what it changed
  and what it cost.
version: 1.0.0
---

# Orchestrating opencode

opencode is a local coding agent. This bridge turns it into a **supervised
subagent**: you plan, it executes, you stay in control. The MCP server is
`opencode-bridge`; this skill is the playbook for driving it.

## Two rules that are never skipped

1. **Never pick the model for the user.** If they did not name a model, stop and
   ask. `ocbridge_delegate` refuses to run without an explicit `model`, so do
   not try to work around it: call `ocbridge_models`, show 2-3 options with
   context and cost, and let them choose — model *and* effort (`variant`).
2. **Never approve a shell command on your own.** Show the exact command and
   ask. A session blocked on a permission never times out, and that is
   deliberate.

When the user says only "use opencode-bridge for X", those two questions are
still owed. Everything else you can decide.

## The loop

```
ocbridge_models → user picks model + effort → ocbridge_delegate
   → ocbridge_watch (follow) → permission? → ocbridge_permission
   → ocbridge_diff + ocbridge_report
```

1. **Models.** `ocbridge_models`. Show context, cost and the `variants` list —
   those strings are the only valid `variant` values. An empty list means the
   model has no effort setting.
2. **Delegate.** `ocbridge_delegate` with an explicit `dir` (never a home
   directory), plus the chosen `model` and `variant`. Returns a `sessionID`
   immediately: the work happens in opencode's process, not in your turn.
3. **Supervise.** `ocbridge_watch` with `follow=true`. Report milestones —
   tools used, final text, cost — not every event.
4. **Permissions.** On `WAITING` or a `permission` event, show the command and
   ask. Then `ocbridge_permission`.
5. **Review.** `ocbridge_diff` (git-attributed changes) and `ocbridge_report`
   (model, effort, duration, tokens, cost).

## Non-negotiable checks

- **The diff is the truth**, not opencode's summary. If it says "done" and the
  diff is empty, nothing happened.
- **`preexisting`** in the diff means the file was already dirty before the
  session. It is not opencode's work.
- **`STALLED`** means the model call hung (free-tier models do this often). It
  is not slowness: call `ocbridge_abort` and say so. Retry with another model.
- **`WAITING`** means it needs an answer. `ocbridge_pending <session>`, then
  `ocbridge_permission`.
- Always delegate into **a git repository**. Without git there is no `diff` and
  no `snapshot`, and a mistake is irreversible.

## Phrases the user may use

| They say | You do |
|---|---|
| "what models are there?" | `ocbridge_models`, with effort and cost |
| "do it with that model" | `delegate` + `watch` |
| "how is it going?" | `watch` without follow, or `report` |
| "what did it touch?" | `diff` |
| "what did it cost?" | `report` |
| "stop" | `abort` |

## Common errors

| Error | Real cause |
|---|---|
| `model is required` | you tried to delegate without asking. Ask first. |
| `no pending permission` | the session is not blocked, or the id belongs to another directory |
| `not a git repository` | the `dir` is not a repo; `diff` cannot attribute changes |
| empty diff after a snapshot | fixed in 0.1.0; if it recurs, the MCP server is running an older build (restart the app) |
| `STALLED` after a few seconds | `stallSec` is too low for a slow model |
