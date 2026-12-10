#!/usr/bin/env node
import { resolve } from 'node:path';
import { DEFAULT_PERMISSION, DEFAULTS, baseUrl, loadConfig, type OcxConfig } from './config.js';
import { OcxClient } from './client.js';
import { runDoctor } from './doctor.js';
import { compactEvent, formatEvent, iterEvents, type CompactEvent } from './events.js';
import { listModels, renderTable } from './models.js';
import { appendEvent, readCursor, readEvents, writeCursor } from './runs.js';
import { isUp, logFile, readState, startServer, stopServer } from './server.js';
import type { Session } from './types.js';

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
  pending [session]  permission requests waiting for an answer
  approve <target>   allow a pending request (session id or permission id)
  deny <target>      refuse a pending request
  abort <session>    stop a session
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
  --follow           with \`watch\`: stream live until idle, stall or timeout
  --always           with \`approve\`: remember this pattern from now on
  --message <text>   with \`deny\`: reason handed back to the model
  --timeout <s>      with \`watch --follow\`: give up after N seconds (default 600)
  --stall <s>        with \`watch --follow\`: call it stalled after N quiet seconds (default 180)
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
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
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
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }

    positional.push(arg);
  }

  return { command: positional[0], positional: positional.slice(1), flags };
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

  await client.promptAsync(
    session.id,
    {
      parts: [{ type: 'text', text: order }],
      ...(model ? { model } : {}),
      ...(variant ? { variant } : {}),
      ...(agent ? { agent } : {}),
    },
    directory,
  );

  out(
    flags,
    { sessionID: session.id, directory, model: model ?? null, variant: variant ?? null },
    () => {
      console.log(`session ${session.id}`);
      console.log(`  dir     ${directory}`);
      console.log(
        `  model   ${model ? `${model.providerID}/${model.modelID}` : 'opencode default'}`,
      );
      if (variant) console.log(`  effort  ${variant}`);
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
  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;

  let lastActivity = Date.now();
  let finished = false;
  let sawError = false;
  let lastStatus: string | undefined;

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
  }

  if (!finished) {
    const stalled = Date.now() - lastActivity > stallMs;
    const marker: CompactEvent = {
      at: new Date().toISOString(),
      type: stalled ? 'stalled' : 'error',
      session: sessionID,
      ...(stalled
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
  const { command, positional, flags } = parseArgs(argv);

  if (!command || command === 'help' || flags.help) {
    console.log(HELP);
    return 0;
  }
  if (command === 'version' || flags.version) {
    console.log('opencode-bridge 0.1.0');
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
      return cmdDelegate(cfg, flags, positional);
    case 'watch':
      return cmdWatch(cfg, flags, positional);
    case 'pending':
      return cmdPending(cfg, flags, positional);
    case 'approve':
      return cmdReply('approve', cfg, flags, positional);
    case 'deny':
      return cmdReply('deny', cfg, flags, positional);
    case 'abort':
      return cmdAbort(cfg, flags, positional);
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
