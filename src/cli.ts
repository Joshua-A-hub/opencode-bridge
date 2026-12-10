#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_PERMISSION,
  DEFAULTS,
  SHELL_HINT,
  baseUrl,
  loadConfig,
  type OcxConfig,
} from './config.js';
import { OcxClient } from './client.js';
import { runDoctor } from './doctor.js';
import { compactEvent, formatEvent, iterEvents, type CompactEvent } from './events.js';
import { buildDigest, formatDigest, formatDigestRows, summarizeDigests } from './digest.js';
import { DEFAULT_MAX_ROUNDS, recordReview } from './review.js';
import { failover } from './failover.js';
import { filterByScope, readScope, writeScope } from './scope.js';
import { DEFAULT_MAX_WORKERS, executeFanout, type WorkerSpec } from './fanout.js';
import {
  captureBaseline,
  changesSinceBaseline,
  commitAll,
  isGitRepo,
  readBaseline,
  statusEntries,
  writeBaseline,
} from './git.js';
import { listModels, renderTable } from './models.js';
import { appendEvent, readCursor, readEvents, writeCursor } from './runs.js';
import { isUp, logFile, readState, startServer, stopServer } from './server.js';
import type { Session, SessionInfo, TodoItem } from './types.js';
import { VERSION } from './version.js';

const HELP = `opencode-bridge — run opencode as a supervised subagent

Usage:
  ocbridge <command> [options]

Commands:
  serve              start the opencode server (reuses one already running)
  stop               stop the server
  status             show whether it is running, its version and sessions
  models             list providers, models, context, cost and reasoning effort
  delegate "order"   hand work to opencode; returns a session id immediately
  watch <session>    what did it do? (--follow to stream until it stops)
  progress <session> one-line progress snapshot (state, tools, files, cost)
  review <session>   record a review round and decide whether to iterate
  failover <session> switch a stuck session to another free model
  fanout             start several parallel workers from a plan file
  watch-many <ids>   consolidated progress table for several sessions
  pending [session]  permission requests waiting for an answer
  approve <target>   allow a pending request (session id or permission id)
  deny <target>      refuse a pending request
  abort <session>    stop a session
  diff <session>     what files did it change (git-attributed)
  report <session>   model, effort, duration, tokens, cost and changes
  mcp                run as an MCP server on stdio (for other agents)
  doctor             check opencode version and API compatibility
  help               show this help

Options:
  --port <n>         server port (default ${DEFAULTS.port})
  --password <pw>    basic auth password (or OPENCODE_SERVER_PASSWORD)
  --provider <id>    with \`models\`: only show this provider
  --dir <path>       working directory for the delegated task
  --model <p/m>      provider/model, e.g. opencode/big-pickle
  --variant <name>   reasoning effort; valid values come from \`models\`
  --agent <name>     opencode agent (default: build)
  --title <text>     session title
  --snapshot         with \`delegate\`: commit pending changes first (git only)
  --scope <glob>     with \`delegate\`: files this session owns; repeatable
  --plan <file>      with \`fanout\`: JSON plan with dir, model and workers
  --max-workers <n>  with \`fanout\`: override the cap of 4
  --follow           with \`watch\`: stream live until idle, stall or timeout
  --always           with \`approve\`: remember this pattern from now on
  --message <text>   with \`deny\`: reason handed back to the model
  --timeout <s>      with \`watch --follow\`: give up after N seconds (default 600)
  --stall <s>        with \`watch --follow\`: call it stalled after N quiet seconds (default 180)
  --heartbeat <s>    with \`watch --follow\`: print a progress digest every N seconds
  --findings <n>     with \`review\`: how many problems this round found
  --signatures <json> with \`review\`: JSON array of short labels (prefer repeated --signature)
  --max-rounds <n>   with \`review\`: review budget (default 2)
  --json             machine-readable output
  --wait <ms>        how long to wait for the server to boot (default 20000)

Environment:
  OCX_PORT, OCX_OPENCODE_BIN, OPENCODE_SERVER_PASSWORD

Config file:
  .ocx.json in the current directory (port, password, opencodeBin, defaultModel,
  defaultVariant, permission).

Examples:
  ocbridge serve
  ocbridge doctor
  ocbridge status --json
`;

interface ParsedArgs {
  command?: string;
  positional: string[];
  flags: Record<string, string | boolean>;
  /** Flags given more than once, in order (e.g. --signature a --signature b). */
  repeated: Record<string, string[]>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const repeated: Record<string, string[]> = {};

  const remember = (key: string, value: string): void => {
    repeated[key] = [...(repeated[key] ?? []), value];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        remember(arg.slice(2, eq), arg.slice(eq + 1));
        continue;
      }
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        remember(key, next);
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }

    if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        remember(key, next);
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }

    positional.push(arg);
  }

  return { command: positional[0], positional: positional.slice(1), flags, repeated };
}

function cfgFrom(flags: Record<string, string | boolean>): OcxConfig {
  const overrides: Partial<OcxConfig> = {};
  if (typeof flags.port === 'string') overrides.port = Number(flags.port);
  if (typeof flags.password === 'string') overrides.password = flags.password;
  return loadConfig(process.cwd(), overrides);
}

function out(flags: Record<string, string | boolean>, data: unknown, human: () => void): void {
  if (flags.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  human();
}

async function cmdServe(cfg: OcxConfig, flags: ParsedArgs['flags']): Promise<number> {
  const waitMs = typeof flags.wait === 'string' ? Number(flags.wait) : 20_000;
  const result = await startServer(cfg, { waitMs });
  const url = baseUrl(cfg);

  out(flags, { ...result, url }, () => {
    console.log(
      result.started
        ? `opencode server started on ${url} (pid ${result.pid})`
        : `opencode server already running on ${url}`,
    );
    console.log(`version ${result.health.version}`);
    console.log(`password ${cfg.password ? 'enabled' : 'disabled (loopback only)'}`);
    console.log(`log ${logFile(cfg.port)}`);
  });
  return 0;
}

async function cmdStop(cfg: OcxConfig, flags: ParsedArgs['flags']): Promise<number> {
  const result = await stopServer(cfg);
  out(flags, result, () => {
    console.log(result.stopped ? `server stopped (${result.detail})` : result.detail);
  });
  return 0;
}

async function cmdStatus(cfg: OcxConfig, flags: ParsedArgs['flags']): Promise<number> {
  const url = baseUrl(cfg);
  const health = await isUp(cfg, 3000);

  if (!health) {
    out(flags, { url, running: false }, () => {
      console.log(`opencode server: not running (${url})`);
      console.log('start it with: ocbridge serve');
    });
    return 0;
  }

  const client = new OcxClient(cfg);
  let sessions: number | null = null;
  try {
    sessions = (await client.sessions()).length;
  } catch {
    sessions = null;
  }

  const state = readState(cfg.port);
  const data = {
    url,
    running: true,
    version: health.version,
    pid: state?.pid ?? null,
    sessions,
    password: Boolean(cfg.password),
    log: logFile(cfg.port),
  };

  out(flags, data, () => {
    console.log(`opencode server: running at ${url}`);
    console.log(`  version   ${health.version}`);
    console.log(`  pid       ${state?.pid ?? 'unknown'}`);
    console.log(`  sessions  ${sessions ?? 'unknown'}`);
    console.log(`  password  ${cfg.password ? 'enabled' : 'disabled'}`);
    console.log(`  log       ${logFile(cfg.port)}`);
  });
  return 0;
}

function parseModelFlag(
  value: string | boolean | undefined,
): { providerID: string; modelID: string } | undefined {
  if (typeof value !== 'string') return undefined;
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) {
    throw new Error(`--model must look like provider/model, got "${value}"`);
  }
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

async function cmdDelegate(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
  repeated: Record<string, string[]> = {},
): Promise<number> {
  const order = positional.join(' ').trim();
  if (!order) {
    console.error('delegate needs an order, e.g.: ocbridge delegate "add tests" --dir ./app');
    return 1;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const directory = resolve(typeof flags.dir === 'string' ? flags.dir : process.cwd());
  const model = parseModelFlag(flags.model);
  const agent = typeof flags.agent === 'string' ? flags.agent : undefined;
  const variant =
    typeof flags.variant === 'string' ? flags.variant : (cfg.defaultVariant || undefined);
  const title = typeof flags.title === 'string' ? flags.title : truncate(order, 60);

  // Optional safety net: leave a clean tree so attribution is unambiguous and
  // a bad run is one `git reset` away.
  if (flags.snapshot && isGitRepo(directory) && statusEntries(directory).length > 0) {
    const committed = commitAll(directory, `snapshot: before ocbridge delegation`);
    if (!flags.json) {
      console.log(
        committed
          ? 'snapshot: committed pending changes before delegating'
          : 'snapshot: could not commit (nothing staged?)',
      );
    }
  }

  const permission =
    cfg.permission && cfg.permission.length > 0 ? cfg.permission : DEFAULT_PERMISSION;

  const session = await client.createSession(
    {
      title,
      ...(agent ? { agent } : {}),
      permission,
    },
    directory,
  );

  // Record what was already dirty so later attribution is honest.
  writeBaseline(session.id, captureBaseline(directory));

  // Declared scope: later used to filter the diff, and by parallel fan-out to
  // prove two workers cannot touch the same files.
  const scopes = repeated.scope ?? [];
  if (scopes.length > 0) writeScope(session.id, scopes);

  await client.promptAsync(
    session.id,
    {
      parts: [{ type: 'text', text: order }],
      system: SHELL_HINT,
      ...(model ? { model } : {}),
      ...(variant ? { variant } : {}),
      ...(agent ? { agent } : {}),
    },
    directory,
  );

  out(
    flags,
    { sessionID: session.id, directory, model: model ?? null, variant: variant ?? null, scope: scopes },
    () => {
      console.log(`session ${session.id}`);
      console.log(`  dir     ${directory}`);
      console.log(
        `  model   ${model ? `${model.providerID}/${model.modelID}` : 'opencode default'}`,
      );
      if (variant) console.log(`  effort  ${variant}`);
      if (scopes.length > 0) console.log(`  scope   ${scopes.join(', ')}`);
      console.log('');
      console.log(`follow: ocbridge watch ${session.id} --follow`);
    },
  );
  return 0;
}

async function cmdWatch(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  const sessionID = positional[0];
  if (!sessionID) {
    console.error('watch needs a session id, e.g.: ocbridge watch ses_abc123');
    return 1;
  }

  if (!flags.follow) {
    const from = readCursor(sessionID);
    const { events, next } = readEvents(sessionID, from);
    writeCursor(sessionID, next);

    if (flags.json) {
      for (const event of events) console.log(JSON.stringify(event));
    } else if (events.length === 0) {
      console.log(
        from === 0
          ? `no log yet for ${sessionID}; run with --follow to start recording`
          : `no new events for ${sessionID}`,
      );
    } else {
      for (const event of events) console.log(formatEvent(event));
    }
    return 0;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);

  let directory = typeof flags.dir === 'string' ? resolve(flags.dir) : undefined;
  if (!directory) {
    try {
      directory = (await client.request<Session>('GET', `/session/${sessionID}`)).directory;
    } catch {
      /* the stream does not need it; it is informational */
    }
  }

  const timeoutMs = Number(flags.timeout ?? 600) * 1000;
  const stallMs = Number(flags.stall ?? 180) * 1000;

  // Heartbeat: reports progress without interrupting the session. It must
  // never touch `lastActivity`, or a hung model would look alive forever.
  const heartbeatSec = Number(flags.heartbeat ?? 0);
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  if (Number.isFinite(heartbeatSec) && heartbeatSec > 0) {
    heartbeatTimer = setInterval(() => {
      if (finished) return;
      void buildDigest(client, sessionID, {
        ...(directory ? { dir: directory } : {}),
        stallMs,
      })
        .then((digest) => {
          console.log(`[${new Date().toTimeString().slice(0, 5)}] ${formatDigest(digest)}`);
        })
        .catch(() => {
          /* a missed heartbeat must not kill the watch */
        });
    }, heartbeatSec * 1000);
  }

  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;

  let lastActivity = Date.now();
  let finished = false;
  let sawError = false;
  let lastStatus: string | undefined;
  let pendingPermission: string | undefined;

  // Seed from the API: a watcher that joins after the permission event has
  // already fired would otherwise call a blocked session "stalled".
  if (directory) {
    try {
      const pending = (await client.permissions(directory)).filter(
        (item) => item.sessionID === sessionID,
      );
      if (pending[0]) pendingPermission = pending[0].id;
    } catch {
      /* a stale seed is harmless */
    }
  }

  // A hung model call looks exactly like a thinking one. This timer is the
  // only way to tell them apart.
  const stallTimer = setInterval(() => {
    if (Date.now() - lastActivity > stallMs) controller.abort();
  }, 2000);
  const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for await (const raw of iterEvents(client.base, cfg.password, controller.signal)) {
      const event = compactEvent(raw, sessionID);
      if (!event) continue;

      if (event.type === 'status') {
        const value = String(event.detail?.status ?? '');
        if (value === lastStatus) continue;
        lastStatus = value;
      }

      lastActivity = Date.now();
      appendEvent(sessionID, event);
      if (flags.json) console.log(JSON.stringify(event));
      else console.log(formatEvent(event));

      if (event.type === 'permission') pendingPermission = String(event.detail?.id ?? '');
      if (event.type === 'replied') pendingPermission = undefined;

      if (event.type === 'idle') {
        finished = true;
        break;
      }
      if (event.type === 'error') sawError = true;
      if (Date.now() >= deadline) break;
    }
  } catch {
    /* aborted by the stall or timeout timer */
  } finally {
    clearInterval(stallTimer);
    clearTimeout(timeoutTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }

  if (!finished) {
    const quiet = Date.now() - lastActivity > stallMs;
    // Silence while a permission is outstanding is not a hung model: it is the
    // gate doing its job. Reporting the two as the same thing misleads the
    // supervisor into "it crashed" when the answer is "nobody answered".
    const marker: CompactEvent = pendingPermission
      ? {
          at: new Date().toISOString(),
          type: 'waiting',
          session: sessionID,
          detail: { id: pendingPermission },
          text: 'blocked on a permission request',
        }
      : {
          at: new Date().toISOString(),
          type: quiet ? 'stalled' : 'error',
          session: sessionID,
          ...(quiet
            ? { text: 'no activity within --stall budget; the model call is probably hung' }
            : { text: 'watch stopped before the session reported idle' }),
        };
    appendEvent(sessionID, marker);
    if (flags.json) console.log(JSON.stringify(marker));
    else console.log(formatEvent(marker));
  }

  if (!flags.json && directory) console.log(`dir ${directory}`);

  return finished && !sawError ? 0 : 2;
}

/**
 * Permission endpoints are directory-scoped: replying without the right
 * `directory` is a 404. The session knows its own directory, so it can be
 * resolved from the id.
 */
async function resolveDirectory(
  client: OcxClient,
  target: string | undefined,
  flags: ParsedArgs['flags'],
): Promise<string | undefined> {
  if (typeof flags.dir === 'string') return resolve(flags.dir);
  if (target?.startsWith('ses')) {
    try {
      return (await client.request<Session>('GET', `/session/${target}`)).directory;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function cmdPending(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const target = positional[0];
  const directory = await resolveDirectory(client, target, flags);

  const all = await client.permissions(directory);
  const list = target ? all.filter((item) => item.sessionID === target) : all;

  out(flags, list, () => {
    if (list.length === 0) {
      console.log('no pending permissions');
      return;
    }
    for (const item of list) {
      console.log(`${item.id}  ${item.permission}  ${item.sessionID}`);
      console.log(`   patterns ${JSON.stringify(item.patterns ?? [])}`);
    }
  });
  return 0;
}

async function cmdReply(
  kind: 'approve' | 'deny',
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  const target = positional[0];
  if (!target) {
    console.error(`${kind} needs a session id (ses_...) or a permission id (per_...)`);
    return 1;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const directory = await resolveDirectory(client, target, flags);

  const reply: 'once' | 'always' | 'reject' =
    kind === 'deny' ? 'reject' : flags.always ? 'always' : 'once';

  let ids: string[];
  if (target.startsWith('per')) {
    ids = [target];
  } else {
    const pending = (await client.permissions(directory)).filter(
      (item) => item.sessionID === target,
    );
    ids = pending.map((item) => item.id);
  }

  if (ids.length === 0) {
    console.error(
      `no pending permission for ${target}${directory ? ` in ${directory}` : ''}`,
    );
    return 1;
  }

  const message = typeof flags.message === 'string' ? flags.message : undefined;
  for (const id of ids) {
    await client.replyPermission(id, reply, directory, message);
  }

  out(flags, { reply, replied: ids }, () => {
    console.log(`${reply}: ${ids.join(', ')}`);
  });
  return 0;
}

async function cmdAbort(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  const sessionID = positional[0];
  if (!sessionID) {
    console.error('abort needs a session id');
    return 1;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const directory = await resolveDirectory(client, sessionID, flags);
  await client.abort(sessionID, directory);

  out(flags, { aborted: sessionID }, () => {
    console.log(`aborted ${sessionID}`);
  });
  return 0;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

function formatTokens(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

async function sessionContext(
  client: OcxClient,
  sessionID: string,
  flags: ParsedArgs['flags'],
): Promise<{ session: SessionInfo; directory: string | undefined }> {
  const session = await client.request<SessionInfo>('GET', `/session/${sessionID}`);
  const directory = typeof flags.dir === 'string' ? resolve(flags.dir) : session.directory;
  return { session, directory };
}

async function cmdDiff(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  const sessionID = positional[0];
  if (!sessionID) {
    console.error('diff needs a session id');
    return 1;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const { directory } = await sessionContext(client, sessionID, flags);

  if (!directory) {
    console.error('session has no directory');
    return 1;
  }
  if (!isGitRepo(directory)) {
    console.error(`not a git repository: ${directory}`);
    console.error("attribution needs git; opencode's own /diff only reports internal snapshots");
    return 1;
  }

  const all = changesSinceBaseline(directory, readBaseline(sessionID));
  const scope = readScope(sessionID);
  const files = filterByScope(all, scope);

  out(flags, files, () => {
    if (files.length === 0) {
      console.log(
        scope.length > 0
          ? `no changes inside the declared scope (${scope.join(', ')})`
          : 'no changes since the session started',
      );
      return;
    }
    for (const file of files) {
      const counts = `+${file.additions} -${file.deletions}`;
      const mark = file.preexisting ? '  (already dirty before)' : '';
      console.log(`${file.status.padEnd(2)} ${file.path}  ${counts}${mark}`);
    }
    const fresh = files.filter((file) => !file.preexisting);
    console.log('');
    console.log(`${fresh.length} file(s) changed by this session`);
    if (scope.length > 0) {
      console.log(`scope: ${scope.join(', ')}`);
      if (all.length > files.length) {
        console.log(`${all.length - files.length} change(s) outside the scope were ignored`);
      }
    }
  });
  return 0;
}

async function cmdReport(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  const sessionID = positional[0];
  if (!sessionID) {
    console.error('report needs a session id');
    return 1;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const { session, directory } = await sessionContext(client, sessionID, flags);

  let busy = false;
  try {
    const statuses = await client.request<Record<string, unknown>>('GET', '/session/status');
    busy = Object.prototype.hasOwnProperty.call(statuses, sessionID);
  } catch {
    /* status is a nicety */
  }

  // A session blocked on a permission is not reported as busy by the status
  // endpoint, so without this it would look idle while waiting for an answer.
  let pending = 0;
  if (directory) {
    try {
      pending = (await client.permissions(directory)).filter(
        (item) => item.sessionID === sessionID,
      ).length;
    } catch {
      /* permissions are a nicety too */
    }
  }
  const state: 'idle' | 'busy' | 'waiting' = pending > 0 ? 'waiting' : busy ? 'busy' : 'idle';

  const allChanges =
    directory && isGitRepo(directory)
      ? changesSinceBaseline(directory, readBaseline(sessionID))
      : [];
  const fresh = filterByScope(allChanges, readScope(sessionID)).filter(
    (file) => !file.preexisting,
  );

  let todos: TodoItem[] = [];
  if (directory) {
    try {
      const raw = await client.todo(sessionID, directory);
      if (Array.isArray(raw)) todos = raw as TodoItem[];
    } catch {
      /* todos are optional */
    }
  }

  const tokens = session.tokens;
  const tokenTotal = tokens ? tokens.input + tokens.output + tokens.reasoning : 0;
  const duration = (session.time?.updated ?? Date.now()) - (session.time?.created ?? Date.now());
  const additions = fresh.reduce((sum, file) => sum + file.additions, 0);
  const deletions = fresh.reduce((sum, file) => sum + file.deletions, 0);
  const todosDone = todos.filter((todo) => todo.status === 'completed').length;
  const model = session.model ? `${session.model.providerID}/${session.model.id}` : null;

  out(
    flags,
    {
      sessionID,
      title: session.title ?? null,
      directory: directory ?? null,
      state,
      pendingPermissions: pending,
      model,
      variant: session.model?.variant ?? null,
      agent: session.agent ?? null,
      durationMs: duration,
      cost: session.cost ?? 0,
      tokens: { total: tokenTotal, ...(tokens ?? {}) },
      changes: { files: fresh.length, additions, deletions },
      todos: { total: todos.length, done: todosDone },
    },
    () => {
      console.log(`session   ${sessionID}`);
      console.log(`  title     ${session.title ?? '-'}`);
      console.log(`  state     ${state}${pending > 0 ? ` (${pending} permission request(s))` : ''}`);
      console.log(
        `  model     ${model ?? 'unknown'}${session.model?.variant ? ` (effort ${session.model.variant})` : ''}`,
      );
      console.log(`  agent     ${session.agent ?? '-'}`);
      console.log(`  duration  ${formatDuration(duration)}`);
      console.log(`  cost      $${session.cost ?? 0}`);
      if (tokens) {
        console.log(
          `  tokens    ${formatTokens(tokenTotal)} (in ${formatTokens(tokens.input)}, out ${formatTokens(
            tokens.output,
          )}, reasoning ${formatTokens(tokens.reasoning)})`,
        );
      }
      console.log(`  changes   ${fresh.length} file(s), +${additions} -${deletions}`);
      if (todos.length > 0) console.log(`  todos     ${todosDone}/${todos.length} done`);
    },
  );
  return 0;
}

/** Loaded on demand: the MCP SDK is only needed when running as a server. */
async function cmdMcp(): Promise<number> {
  const { runMcpServer } = await import('./mcp.js');
  await runMcpServer();
  return 0;
}

async function cmdProgress(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  const sessionID = positional[0];
  if (!sessionID) {
    console.error('progress needs a session id');
    return 1;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const directory = typeof flags.dir === 'string' ? resolve(flags.dir) : undefined;
  const stallMs = Number(flags.stall ?? 180) * 1000;

  const digest = await buildDigest(client, sessionID, {
    ...(directory ? { dir: directory } : {}),
    stallMs,
  });

  out(flags, digest, () => {
    console.log(formatDigest(digest));
  });
  return 0;
}

/**
 * Records a review round and says whether to iterate. The state lives on disk
 * so an interrupted conversation cannot lose track of how many rounds were
 * already spent.
 */
async function cmdReview(
  _cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
  repeated: Record<string, string[]> = {},
): Promise<number> {
  const sessionID = positional[0];
  if (!sessionID) {
    console.error('review needs a session id');
    return 1;
  }

  const findings = Number(flags.findings ?? 0);
  if (!Number.isFinite(findings) || findings < 0) {
    console.error('--findings must be a non-negative number');
    return 1;
  }

  // `--signature` may be repeated; JSON in --signatures is kept as a fallback,
  // though shells that eat quotes make the repeated form much more reliable.
  let signatures = repeated.signature ?? [];
  if (signatures.length === 0 && typeof flags.signatures === 'string') {
    try {
      const parsed: unknown = JSON.parse(flags.signatures);
      if (Array.isArray(parsed)) {
        signatures = parsed.filter((value): value is string => typeof value === 'string');
      }
    } catch {
      console.error('--signatures must be a JSON array, or use repeated --signature');
      return 1;
    }
  }

  const declared = Number(flags['max-rounds']);
  const maxRounds = Number.isFinite(declared) ? declared : DEFAULT_MAX_ROUNDS;
  const decision = recordReview(sessionID, findings, signatures, maxRounds);

  out(flags, decision, () => {
    console.log(
      `ronda ${decision.round}/${decision.maxRounds}: ${decision.findings} hallazgo(s) -> ${decision.reason}`,
    );
    if (decision.repeated.length > 0) {
      console.log(`  repetidos: ${decision.repeated.join(', ')}`);
    }
    console.log(
      decision.shouldContinue
        ? 'seguir: escribir las mejoras, delegarlas y volver a revisar'
        : 'detener: informar al usuario',
    );
  });
  return 0;
}

/**
 * Switches a stuck session to another free model: probes candidates in
 * context order, then continues the same session with the first that answers.
 */
async function cmdFailover(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  const sessionID = positional[0];
  if (!sessionID) {
    console.error('failover needs a session id');
    return 1;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);

  const minContext = Number(flags['min-context']);
  const maxProbes = Number(flags['max-probes']);

  const result = await failover(client, sessionID, {
    ...(Number.isFinite(minContext) ? { minContext } : {}),
    ...(Number.isFinite(maxProbes) ? { maxProbes } : {}),
    skipProbe: flags['skip-probe'] === true,
  });

  out(flags, result, () => {
    if (result.exhausted) {
      console.log('sin modelos gratuitos disponibles');
      console.log(`  ${result.message}`);
      return;
    }
    console.log(
      `cambiado: ${result.previousModel ?? 'ninguno'} -> ${result.chosen}` +
        (result.variant ? ` (effort ${result.variant})` : ''),
    );
    for (const probe of result.probed) {
      console.log(`  probe ${probe.model}: ${probe.ok ? 'ok' : 'sin respuesta'} (${Math.round(probe.ms / 1000)}s)`);
    }
    console.log(`  ${result.message}`);
  });

  return result.exhausted ? 1 : 0;
}

async function cmdFanout(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
): Promise<number> {
  const planPath = typeof flags.plan === 'string' ? resolve(flags.plan) : undefined;
  if (!planPath) {
    console.error('fanout needs --plan <file.json>');
    return 1;
  }

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    console.error(`cannot read plan: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const dir = resolve(
    typeof flags.dir === 'string' ? flags.dir : String(raw.dir ?? process.cwd()),
  );
  const modelRaw = typeof flags.model === 'string' ? flags.model : String(raw.model ?? '');
  const slash = modelRaw.indexOf('/');
  if (slash <= 0) {
    console.error('the plan needs a model (provider/model), or pass --model');
    return 1;
  }

  const workers: WorkerSpec[] = (Array.isArray(raw.workers) ? raw.workers : [])
    .filter((value): value is Record<string, unknown> => typeof value === 'object' && value !== null)
    .map((value) => ({
      order: typeof value.order === 'string' ? value.order : '',
      ...(typeof value.title === 'string' ? { title: value.title } : {}),
      scope: Array.isArray(value.scope)
        ? value.scope.filter((item): item is string => typeof item === 'string')
        : [],
    }));

  await ensureServer(cfg);
  const client = new OcxClient(cfg);

  const variant = typeof flags.variant === 'string' ? flags.variant : (raw.variant as string | undefined);

  try {
    const result = await executeFanout(client, {
      dir,
      model: { providerID: modelRaw.slice(0, slash), modelID: modelRaw.slice(slash + 1) },
      ...(variant ? { variant } : {}),
      snapshot: flags.snapshot === true || raw.snapshot === true,
      ...(Number.isFinite(Number(flags['max-workers']))
        ? { maxWorkers: Number(flags['max-workers']) }
        : {}),
      workers,
    });

    out(flags, { ...result, dir }, () => {
      console.log(`${result.workers} worker(s) started in ${dir}`);
      for (const session of result.sessions) {
        console.log(`  ${session.sessionID}  ${session.title}`);
        console.log(`      scope ${session.scope.join(', ')}`);
      }
      if (result.snapshotted) console.log('snapshot: pending changes committed before starting');
    });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function cmdWatchMany(
  cfg: OcxConfig,
  flags: ParsedArgs['flags'],
  positional: string[],
): Promise<number> {
  if (positional.length === 0) {
    console.error('watch-many needs at least one session id');
    return 1;
  }

  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const directory = typeof flags.dir === 'string' ? resolve(flags.dir) : undefined;

  const digests = await Promise.all(
    positional.map((sessionID) =>
      buildDigest(client, sessionID, { ...(directory ? { dir: directory } : {}) }),
    ),
  );
  const summary = summarizeDigests(digests);

  out(flags, { sessions: digests, summary }, () => {
    console.log(formatDigestRows(digests));
    console.log('');
    console.log(
      `${summary.total} sesión(es): ${summary.starting} iniciando, ${summary.busy} trabajando, ` +
        `${summary.idle} terminadas, ${summary.waiting} esperando permiso, ${summary.stalled} sin respuesta · $${summary.cost}`,
    );
  });
  return 0;
}

/** Read-only commands may bootstrap the server; it is cheap and idempotent. */
async function ensureServer(cfg: OcxConfig): Promise<void> {
  if (!(await isUp(cfg))) await startServer(cfg);
}

async function cmdModels(cfg: OcxConfig, flags: ParsedArgs['flags']): Promise<number> {
  await ensureServer(cfg);
  const client = new OcxClient(cfg);
  const providerFilter = typeof flags.provider === 'string' ? flags.provider : undefined;

  let rows = await listModels(client);
  if (providerFilter) rows = rows.filter((row) => row.provider === providerFilter);

  if (rows.length === 0) {
    console.error(
      providerFilter
        ? `No models found for provider "${providerFilter}".`
        : 'No models available. Is any provider authenticated? Try: opencode providers login',
    );
    return 1;
  }

  out(flags, rows, () => {
    console.log(renderTable(rows));
    const providers = new Set(rows.map((row) => row.provider)).size;
    console.log('');
    console.log(`${rows.length} model(s) across ${providers} provider(s)`);
  });
  return 0;
}

async function cmdDoctor(cfg: OcxConfig, flags: ParsedArgs['flags']): Promise<number> {
  const report = await runDoctor(cfg);

  out(flags, report, () => {
    console.log(`opencode-bridge doctor`);
    console.log(`  url      ${report.url}`);
    console.log(`  server   ${report.serverUp ? `up (v${report.version})` : 'down'}`);
    console.log(`  binary   ${report.binary}${report.binaryFound ? '' : ' (NOT FOUND)'}`);

    if (report.providers) {
      const list = report.providers.map((p) => `${p.id}(${p.models})`).join(', ');
      console.log(`  providers ${list}`);
    }
    if (report.defaults) {
      const list = Object.entries(report.defaults)
        .map(([k, v]) => `${k}:${v}`)
        .join(', ');
      console.log(`  defaults  ${list}`);
    }

    if (report.routes.length > 0) {
      const ok = report.routes.filter((r) => r.present).length;
      console.log(`  routes   ${ok}/${report.routes.length} present`);
      for (const route of report.routes) {
        if (!route.present) {
          console.log(`    ${route.optional ? 'warn' : 'FAIL'}  ${route.path}`);
        }
      }
    }

    for (const warning of report.warnings) console.log(`  ! ${warning}`);
    console.log(report.ok ? 'result: OK' : 'result: PROBLEMS FOUND');
  });

  return report.ok ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const { command, positional, flags, repeated } = parseArgs(argv);

  if (flags.version || command === 'version') {
    console.log(`opencode-bridge ${VERSION}`);
    return 0;
  }
  if (!command || command === 'help' || flags.help) {
    console.log(HELP);
    return 0;
  }

  const cfg = cfgFrom(flags);

  switch (command) {
    case 'serve':
      return cmdServe(cfg, flags);
    case 'stop':
      return cmdStop(cfg, flags);
    case 'status':
      return cmdStatus(cfg, flags);
    case 'models':
      return cmdModels(cfg, flags);
    case 'delegate':
      return cmdDelegate(cfg, flags, positional, repeated);
    case 'watch':
      return cmdWatch(cfg, flags, positional);
    case 'progress':
      return cmdProgress(cfg, flags, positional);
    case 'review':
      return cmdReview(cfg, flags, positional, repeated);
    case 'failover':
      return cmdFailover(cfg, flags, positional);
    case 'fanout':
      return cmdFanout(cfg, flags);
    case 'watch-many':
      return cmdWatchMany(cfg, flags, positional);
    case 'pending':
      return cmdPending(cfg, flags, positional);
    case 'approve':
      return cmdReply('approve', cfg, flags, positional);
    case 'deny':
      return cmdReply('deny', cfg, flags, positional);
    case 'abort':
      return cmdAbort(cfg, flags, positional);
    case 'diff':
      return cmdDiff(cfg, flags, positional);
    case 'report':
      return cmdReport(cfg, flags, positional);
    case 'mcp':
      return cmdMcp();
    case 'doctor':
      return cmdDoctor(cfg, flags);
    default:
      console.error(`Unknown command: ${command}`);
      console.error('Run `ocbridge help` for usage.');
      return 1;
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
