# Testing it yourself

A manual test plan. It takes about ten minutes and needs nothing beyond what you already have:
Node 20+, an authenticated `opencode`, and a terminal.

Everything here was run before being written down; the expected output is what actually happened,
not what should happen.

## Setup

```powershell
cd C:\Users\benny\Desktop\DH-code
npm run build
```

Optional: make `ocbridge` available everywhere instead of typing `node dist/cli.js`:

```powershell
npm link
ocbridge --help
```

If you skip that, replace `ocbridge` with `node dist/cli.js` in every command below.

## 1. Is it alive?

```powershell
ocbridge status
```

```
opencode server: running at http://127.0.0.1:4096
  version   1.19.3
  pid       8464
  sessions  0
  password  disabled
```

If it says `not running`, run `ocbridge serve` first. That starts a detached process; it survives
closing the terminal.

```powershell
ocbridge doctor
```

Must end with `result: OK` and `routes 11/11 present`. This is the compatibility check: if opencode
ever changes its API, this is what tells you before a task fails halfway.

## 2. What can it run?

```powershell
ocbridge models
```

```
PROVIDER  MODEL                        CTX   IN     OUT    EFFORT
deepseek  deepseek-flash               1.0M  $0.15  $0.6   low,high,max
opencode  big-pickle *                 200k  free   free   -
opencode  muse-ember-1.1-free          1.0M  free   free   minimal,low,medium,high,xhigh,max
...
```

The `EFFORT` column is the list of valid values for `--variant`. Models marked `free` cost nothing
to test with.

## 3. Delegate something harmless

Make a scratch git repo so `diff` and `--snapshot` have something to work with:

```powershell
mkdir C:\Users\benny\Desktop\prueba-ocbridge
cd C:\Users\benny\Desktop\prueba-ocbridge
git init
"# prueba" | Set-Content README.md
git add -A
git -c user.name=tu -c user.email=tu@local commit -m "inicio"
```

Then, back in the project folder:

```powershell
cd C:\Users\benny\Desktop\DH-code
ocbridge delegate "Agrega al final de README.md una linea que diga: hola desde opencode" --dir C:\Users\benny\Desktop\prueba-ocbridge --model opencode/big-pickle
```

```
session ses_da2033015ffe2rpQwbyFI38L4E
  dir     C:\Users\benny\Desktop\prueba-ocbridge
  model   opencode/big-pickle
  effort  ...
follow: ocbridge watch ses_da2033... --follow
```

Note it returns **immediately**. opencode is working in the background; the command is not blocked.

Pick `opencode/big-pickle` explicitly. Other models are free too, but some of the free tier hangs
intermittently — you will see that behaviour in step 5, on purpose.

## 4. Watch it work

```powershell
ocbridge watch ses_da2033... --follow
```

```
03:10:48 status  busy
03:10:50 tool    write (pending)
03:10:50 tool    write ...\README.md (completed)
03:10:51 cost    8677 tokens, $0
03:10:53 text    Listo.
03:10:54 idle    session finished
```

`exit=0` means it reached idle. Then review the result:

```powershell
ocbridge diff ses_da2033...
ocbridge report ses_da2033...
```

```
M  README.md  +2 -0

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

If you had uncommitted files before delegating, they show up as `(already dirty before)` and are
never counted as the session's work.

## 5. The permission gate (the important one)

Ask for something that needs a shell command:

```powershell
ocbridge delegate "Ejecuta exactamente este comando: echo prueba-de-permiso" --dir C:\Users\benny\Desktop\prueba-ocbridge --model opencode/big-pickle
ocbridge watch <sesión> --follow
```

It will stop and tell you exactly what it is waiting for:

```
03:27:02 ASK     bash ["echo prueba-de-permiso"] id=per_25dfd778d001...
03:27:13 WAITING blocked on permission per_25dfd778d001... — run: ocbridge approve/list
exit=2
```

From another terminal:

```powershell
ocbridge pending <sesión>
ocbridge approve <sesión>
ocbridge watch <sesión> --follow
```

Now it finishes. **Approve is `once` by default**; `--always` remembers the pattern.

Repeat with `deny` to see the other half:

```powershell
ocbridge deny <sesión> --message "no ejecutes comandos en esta prueba"
```

```
tool    bash (error)
text    El comando fue bloqueado por permisos (no se ejecutó).
idle    session finished
```

The model is told *why* it was refused, so it adapts instead of failing. That is the whole point
of the gate.

> A session waiting for a permission never times out. If you walk away, it waits forever. That is
> why `watch` reports `WAITING` instead of a vague "busy".

## 6. Abort

Start something long and stop it:

```powershell
ocbridge delegate "Escribe un ensayo de 3000 palabras" --dir C:\Users\benny\Desktop\prueba-ocbridge --model opencode/big-pickle
ocbridge abort <sesión>
```

No files appear, and `status` shows nothing running.

## 7. Stall detection (optional, slow)

Pin a model known to hang and watch with a short budget:

```powershell
ocbridge delegate "cuenta hasta 1000" --dir C:\Users\benny\Desktop\prueba-ocbridge --model opencode/subq-savant-1.4-free
ocbridge watch <sesión> --follow --stall 15 --timeout 60
```

If the model hangs you get `STALLED` and `exit=2`. A hung model emits no error at all — this is the
only way to tell it apart from thinking.

## 8. From another agent (MCP), optional

Only if you have an MCP client (Claude Code, Cursor, …). Add:

```json
{
  "mcpServers": {
    "opencode-bridge": { "command": "ocbridge", "args": ["mcp"] }
  }
}
```

The agent gets nine `ocbridge_*` tools and can run the loop without a terminal.

## Cleanup

```powershell
ocbridge stop
```

That stops the server. The run logs stay in `~/.ocx/runs/`; delete them whenever.

## When something looks wrong

| Symptom | Cause |
|---|---|
| `not a git repository` on `diff` | the target dir is not a git repo; `diff` needs one |
| `WAITING` forever | a permission request is unanswered: `ocbridge pending`, then approve or deny |
| `STALLED` | the model hung; retry or pin a different model |
| `401` in the server log | an opencode provider credential expired: `opencode providers list` |
| `EADDRINUSE` / wrong port | another server is on 4096: `--port 4097` |
| `doctor` says routes missing | opencode changed its API; a version mismatch, not a bug in your setup |
