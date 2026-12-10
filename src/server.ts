import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { baseUrl, type OcxConfig } from './config.js';
import type { Health } from './types.js';

export interface ServerState {
  pid: number;
  port: number;
  startedAt: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function stateDir(): string {
  const dir = join(homedir(), '.ocx');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function stateFile(port: number): string {
  return join(stateDir(), `server-${port}.json`);
}

export function logFile(port: number): string {
  return join(stateDir(), `server-${port}.log`);
}

export function readState(port: number): ServerState | null {
  const file = stateFile(port);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ServerState;
  } catch {
    return null;
  }
}

function writeState(state: ServerState): void {
  writeFileSync(stateFile(state.port), JSON.stringify(state, null, 2));
}

function clearState(port: number): void {
  rmSync(stateFile(port), { force: true });
}

export function authHeaders(password?: string): Record<string, string> {
  if (!password) return {};
  const token = Buffer.from(`opencode:${password}`).toString('base64');
  return { authorization: `Basic ${token}` };
}

/**
 * Locate the real opencode executable.
 *
 * On Windows the `opencode` command on PATH is an npm .cmd shim, which
 * `spawn` cannot execute directly without a shell. Prefer the underlying
 * .exe so we keep argc/argv semantics and avoid quoting bugs.
 */
export function resolveOpencodeBin(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.OCX_OPENCODE_BIN) return process.env.OCX_OPENCODE_BIN;

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA;
    const candidates = [
      appData ? join(appData, 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe') : '',
      join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }

  return 'opencode';
}

export async function isUp(
  cfg: Pick<OcxConfig, 'hostname' | 'port' | 'password'>,
  timeoutMs = 1500,
): Promise<Health | null> {
  try {
    const res = await fetch(`${baseUrl(cfg)}/global/health`, {
      headers: authHeaders(cfg.password),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as Health;
  } catch {
    return null;
  }
}

async function waitForHealth(
  cfg: Pick<OcxConfig, 'hostname' | 'port' | 'password'>,
  timeoutMs: number,
): Promise<Health | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await isUp(cfg, 1000);
    if (health) return health;
    await sleep(250);
  }
  return null;
}

export interface StartResult {
  pid: number;
  started: boolean;
  health: Health;
}

/**
 * Start the server if it is not already listening. Returns quietly when one
 * is already up, so commands can call this unconditionally.
 */
export async function startServer(
  cfg: OcxConfig,
  opts: { waitMs?: number } = {},
): Promise<StartResult> {
  const existing = await isUp(cfg);
  if (existing) {
    return { pid: readState(cfg.port)?.pid ?? 0, started: false, health: existing };
  }

  const bin = resolveOpencodeBin(cfg.opencodeBin);
  const log = logFile(cfg.port);
  const fd = openSync(log, 'a');

  const child = spawn(
    bin,
    ['serve', '--port', String(cfg.port), '--hostname', cfg.hostname],
    {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: {
        ...process.env,
        ...(cfg.password ? { OPENCODE_SERVER_PASSWORD: cfg.password } : {}),
      },
    },
  );
  child.unref();

  if (child.pid === undefined) {
    throw new Error(`Failed to spawn opencode (${bin}).`);
  }
  writeState({ pid: child.pid, port: cfg.port, startedAt: new Date().toISOString() });

  const health = await waitForHealth(cfg, opts.waitMs ?? 20_000);
  if (!health) {
    throw new Error(
      `opencode server did not answer on ${baseUrl(cfg)} within ${opts.waitMs ?? 20_000}ms.\n` +
        `See log: ${log}`,
    );
  }
  return { pid: child.pid, started: true, health };
}

export interface StopResult {
  stopped: boolean;
  detail: string;
}

/**
 * Stop the server: ask politely via /global/dispose, then escalate.
 * Note: dispose does not always terminate the process, so a signal fallback
 * is mandatory.
 */
export async function stopServer(cfg: OcxConfig): Promise<StopResult> {
  const state = readState(cfg.port);
  const up = await isUp(cfg);

  if (!up && !state) return { stopped: false, detail: 'server was not running' };

  if (up) {
    try {
      await fetch(`${baseUrl(cfg)}/global/dispose`, {
        method: 'POST',
        headers: authHeaders(cfg.password),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      /* fall through to the signal */
    }

    for (let i = 0; i < 20; i++) {
      if (!(await isUp(cfg, 800))) {
        clearState(cfg.port);
        return { stopped: true, detail: 'disposed' };
      }
      await sleep(250);
    }
  }

  if (state?.pid) {
    try {
      process.kill(state.pid);
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 20; i++) {
      if (!(await isUp(cfg, 500))) break;
      await sleep(200);
    }
    clearState(cfg.port);
    return { stopped: true, detail: 'terminated' };
  }

  clearState(cfg.port);
  return { stopped: true, detail: 'no pid recorded; state cleared' };
}
