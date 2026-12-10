#!/usr/bin/env node
import { DEFAULTS, baseUrl, loadConfig, type OcxConfig } from './config.js';
import { OcxClient } from './client.js';
import { runDoctor } from './doctor.js';
import { listModels, renderTable } from './models.js';
import { isUp, logFile, readState, startServer, stopServer } from './server.js';

const HELP = `opencode-bridge — run opencode as a supervised subagent

Usage:
  ocbridge <command> [options]

Commands:
  serve              start the opencode server (reuses one already running)
  stop               stop the server
  status             show whether it is running, its version and sessions
  models             list providers, models, context, cost and reasoning effort
  doctor             check opencode version and API compatibility
  help               show this help

Options:
  --port <n>         server port (default ${DEFAULTS.port})
  --password <pw>    basic auth password (or OPENCODE_SERVER_PASSWORD)
  --provider <id>    with \`models\`: only show this provider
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
  const { command, flags } = parseArgs(argv);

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
