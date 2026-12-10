import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PermissionRule } from './types.js';

export interface OcxConfig {
  /** Port the local opencode server listens on. */
  port: number;
  hostname: string;
  /**
   * Optional server password. When set, the server is started with
   * OPENCODE_SERVER_PASSWORD and every request carries basic auth.
   * Leaving it undefined keeps the server unsecured on loopback, which is
   * the default because it is a local-only tool.
   */
  password?: string;
  /** Explicit path to the opencode executable. */
  opencodeBin?: string;
  defaultModel?: string;
  defaultVariant?: string;
  /** Rules applied to new sessions unless the caller overrides them. */
  permission?: PermissionRule[];
}

export const DEFAULTS = {
  port: 4096,
  hostname: '127.0.0.1',
} as const;

/**
 * Sent with every prompt. opencode reaches for shell commands to explore a
 * project, and each one blocks on a permission request. Steering it to its own
 * file tools keeps the gate strict without turning one task into four prompts.
 */
export const SHELL_HINT =
  'Prefer your built-in file tools (read, glob, list, grep) over shell commands ' +
  'when exploring or inspecting files: shell commands require explicit human ' +
  'approval and will block the session until it is granted.';

/**
 * Applied to new sessions when the project does not define its own policy.
 * Reads and edits run unattended; shell commands are gated, because that is
 * where the damage lives.
 */
export const DEFAULT_PERMISSION: PermissionRule[] = [
  { permission: 'read', pattern: '*', action: 'allow' },
  { permission: 'grep', pattern: '*', action: 'allow' },
  { permission: 'glob', pattern: '*', action: 'allow' },
  { permission: 'list', pattern: '*', action: 'allow' },
  { permission: 'edit', pattern: '*', action: 'allow' },
  { permission: 'bash', pattern: '*', action: 'ask' },
];

export function baseUrl(cfg: Pick<OcxConfig, 'hostname' | 'port'>): string {
  return `http://${cfg.hostname}:${cfg.port}`;
}

function readConfigFile(cwd: string): Partial<OcxConfig> {
  const file = join(cwd, '.ocx.json');
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('expected a JSON object');
    }
    return parsed as Partial<OcxConfig>;
  } catch (err) {
    throw new Error(`Invalid ${file}: ${(err as Error).message}`);
  }
}

/**
 * Resolution order (highest wins): explicit CLI flags, environment, .ocx.json, defaults.
 */
export function loadConfig(
  cwd: string = process.cwd(),
  overrides: Partial<OcxConfig> = {},
): OcxConfig {
  const file = readConfigFile(cwd);

  const port = Number(
    overrides.port ?? process.env.OCX_PORT ?? file.port ?? DEFAULTS.port,
  );
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  const password =
    overrides.password ?? process.env.OPENCODE_SERVER_PASSWORD ?? file.password;

  return {
    port,
    hostname: overrides.hostname ?? file.hostname ?? DEFAULTS.hostname,
    ...(password ? { password } : {}),
    opencodeBin: overrides.opencodeBin ?? process.env.OCX_OPENCODE_BIN ?? file.opencodeBin,
    defaultModel: overrides.defaultModel ?? file.defaultModel,
    defaultVariant: overrides.defaultVariant ?? file.defaultVariant,
    permission: overrides.permission ?? file.permission,
  };
}
