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
2. **Never approve a destructive command on your own.** But do not turn every
   permission into a question either: an orchestrator that asks about
   `node --check` is a messenger, not an orchestrator.

### Who decides a permission

Read the exact command text and classify it:

| Command | Who decides |
|---|---|
| `node --check x.js`, `node --version`, `git status`, `git diff`, `git log`, `ls`, `cat`, `Test-Path` — single, no chaining | **You approve**, then report it |
| Writes or deletes, installs or publishes, network calls, git history changes | **Ask the user** |
| Contains `;` `\|` `&&` `>` `$(` or more than one command | **Ask the user** — chaining can hide anything |
| You are unsure | **Ask the user** |

Never use `always` without consent. A session blocked on a permission never
times out, and that is deliberate.

When the user says only "use opencode-bridge for X", the model question is
still owed.

## The loop

```
ocbridge_models → user picks model + effort → ocbridge_delegate
   → ocbridge_watch (follow) → permission? → ocbridge_permission
   → ocbridge_diff + ocbridge_report
```

1. **Models.** `ocbridge_models` returns every model already ordered free-first
   and by descending context. Show the **full list** with context and cost;
   mention paid models only if the user asks. Those strings in `variants` are
   the only valid `variant` values; an empty list means no effort setting.
2. **Delegate.** `ocbridge_delegate` with an explicit `dir` (never a home
   directory), plus the chosen `model` and `variant`. Returns a `sessionID`
   immediately: the work happens in opencode's process, not in your turn.
3. **Supervise.** `ocbridge_watch` with `follow=true` in slices of about **60
   seconds**. MCP clients cut longer calls on their own transport timeout; that
   is **not** a `STALLED` and the session keeps working. Between slices call
   `ocbridge_progress` or `ocbridge_watch_many` and send one short line.

   ```
   [14:32] trabajando 6m41s · 11 herramientas · última: bash npm test
           2 archivos (+38/-4) · $0
   ```

   Rules: never more than 5 minutes without an update; a heartbeat never
   interrupts the work; if the slice ends in `WAITING`, stop reporting and ask;
   the heartbeat never replaces the final report.
4. **Permissions.** Classify the exact command (see the table above), then
   `ocbridge_permission`. Report what you approved and why.
5. **Review.** `ocbridge_diff` (git-attributed changes) and `ocbridge_report`
   (model, effort, duration, tokens, cost).

## When the model fails

`STALLED` is not slowness. Free models hang silently, and retrying the same one
wastes time. Call `ocbridge_failover`:

1. aborts the hung call;
2. orders free models by context — **≥1M first**, smaller ones only as fallback;
3. **probes** each candidate with a trivial prompt before committing (~20s);
4. drops models that already failed in this session;
5. continues the same session with the first that answers, choosing the effort
   itself.

Report the switch, always:

```
big-pickle sin responder hace 3m → muse-ember-1.1-free (1.05M ctx, effort high).
Sesión continuada.
```

**If it returns `exhausted`**, no free model works. Do not switch to a paid one:
stop, tell the user, and decide whether to continue with your own tools. A paid
model is a decision only the user can make, and they may not even have a key.

## The worker brief

Five parts, always:

1. **Goal** — what must exist when it finishes.
2. **Scope** — the files it owns and the files it must not touch. Said twice on
   purpose: in `scope`, so attribution is enforced, and in the text, so the
   model respects it. One does not replace the other.
3. **Context** — what it needs to know about the project.
4. **Limits** — what not to run, install or touch.
5. **Definition of done** — how it is verified.

```
Arreglá src/auth.js: canLogin debe rechazar contraseñas de menos de 8
caracteres y seguir aceptando las válidas.
No toques src/parser.js: sus fallos son de otro worker.
Verificá con node --check src/auth.js.
```

**Do not pad the brief with a persona.** "Eres un experto en seguridad" adds
tokens and measurably little: what changes results is the concrete constraint,
the file being owned, and the check that proves it. If you need a different
working mode, opencode has agents (`build`, `plan`) — that is the supported
mechanism, not role-play in the prompt.

## Parallel workers

Only when the task splits into units with **disjoint files** and each unit has
its own definition of done. If they share files, or you cannot say where each
one writes, use a single session. When in doubt: single session.

```
ocbridge_delegate_many(dir, model, variant, workers: [
  { title, order, scope: ["src/auth/**"] },
  { title, order, scope: ["docs/**"] }
])
```

- Every worker **must** declare `scope`; without it disjointness is unprovable
  and the plan is rejected.
- The whole plan is rejected **before any session exists** if two scopes
  overlap (identical, nested, or covered by a glob).
- One snapshot, then all sessions are created; a failure mid-way aborts the
  ones already started.
- Cap is 4. Raise it only for a genuinely heavy task, and say why.
- Same model and effort for every worker — that is the user's choice, made once.

Each worker's `diff` is filtered to its own scope, so `auth` cannot claim
`parser`'s files. If a worker ends in `WAITING`, answer its permission like any
other session.

Track them with **`ocbridge_watch_many`**: one table for all workers, instead of
one call per session.

## Review loop

When a session reaches idle, the task is not finished — it is *reviewed*. Look
at the evidence, not at opencode's summary.

| Category | What you check |
|---|---|
| Correctness | do tests exist, do they pass, obvious bugs |
| Completeness | the original request, point by point |
| Consistency | does it follow the project's structure and style |
| Leftovers | debug logs, TODOs, temp files, dead code |
| Documentation | can someone else run it from the README |

Then:

1. `ocbridge_review` with `findings` and one short signature per finding.
2. **If it says continue** → write `REVIEW.md` in the repo and delegate the
   fixes:
   ```
   Leé REVIEW.md y aplicá solo la ronda N. No toques nada más.
   ```
3. **If it says stop** → report to the user what remains and why.

```markdown
# REVIEW.md — ronda 2

## Hallazgos
- [P1] cube.js acepta size 0 y negativos

## Cambios pedidos
- Rechazar size < 1 con un mensaje claro

## Definición de terminado
- node --check cube.js pasa
- existe un test que cubre size = 0
```

**Never loop without calling `ocbridge_review`.** It is what caps the rounds
(2 by default) and what detects a finding that came back unchanged — the two
signals that the loop is not converging and a human is needed.

## Non-negotiable checks

- **The diff is the truth**, not opencode's summary. If it says "done" and the
  diff is empty, nothing happened.
- **`preexisting`** in the diff means the file was already dirty before the
  session. It is not opencode's work.
- **`STALLED`** means the model call hung (free-tier models do this often). It
  is not slowness: call `ocbridge_abort` and say so. Retry with another model.
- **`starting`** means queued but not started yet. Never report it as finished.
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
