import { existsSync } from 'node:fs';
import { baseUrl, type OcxConfig } from './config.js';
import { OcxClient } from './client.js';
import { isUp, resolveOpencodeBin } from './server.js';

/**
 * Routes this tool actually calls. If opencode changes its API surface, the
 * first symptom is one of these disappearing from /doc — which is much easier
 * to read than a cryptic 404 halfway through a task.
 */
// Note: /doc is the spec endpoint itself and is not listed inside its own
// `paths`. Fetching it successfully is already the proof that it exists.
export const REQUIRED_ROUTES = [
  '/global/health',
  '/config/providers',
  '/session',
  '/session/{sessionID}/prompt_async',
  '/session/{sessionID}/abort',
  '/session/{sessionID}/diff',
  '/session/{sessionID}/todo',
  '/permission/{requestID}/reply',
  '/event',
] as const;

export const OPTIONAL_ROUTES = ['/global/dispose', '/permission'] as const;

/** Versions this build was tested against. */
export const TESTED_VERSIONS = ['1.19.3'] as const;

export interface RouteCheck {
  path: string;
  present: boolean;
  optional: boolean;
}

export interface DoctorReport {
  ok: boolean;
  url: string;
  serverUp: boolean;
  version?: string;
  versionTested?: boolean;
  binary: string;
  binaryFound: boolean;
  routes: RouteCheck[];
  missing: string[];
  providers?: Array<{ id: string; name: string; models: number }>;
  defaults?: Record<string, string>;
  warnings: string[];
}

export async function runDoctor(cfg: OcxConfig): Promise<DoctorReport> {
  const warnings: string[] = [];

  const binary = resolveOpencodeBin(cfg.opencodeBin);
  const binaryFound = binary.includes('/') || binary.includes('\\') ? existsSync(binary) : true;
  if (!binaryFound) {
    warnings.push(`opencode binary not found at ${binary}. Set OCX_OPENCODE_BIN.`);
  }

  const health = await isUp(cfg, 3000);
  if (!health) {
    return {
      ok: false,
      url: baseUrl(cfg),
      serverUp: false,
      binary,
      binaryFound,
      routes: [],
      missing: [],
      warnings: [...warnings, 'Server is not running. Run `ocbridge serve` first.'],
    };
  }

  const client = new OcxClient(cfg);
  const doc = await client.doc();
  const paths = doc.paths ?? {};

  const routes: RouteCheck[] = [
    ...REQUIRED_ROUTES.map((path) => ({
      path,
      optional: false,
      present: Object.prototype.hasOwnProperty.call(paths, path),
    })),
    ...OPTIONAL_ROUTES.map((path) => ({
      path,
      optional: true,
      present: Object.prototype.hasOwnProperty.call(paths, path),
    })),
  ];

  const missing = routes.filter((r) => !r.present && !r.optional).map((r) => r.path);
  const versionTested = (TESTED_VERSIONS as readonly string[]).includes(health.version);
  if (!versionTested) {
    warnings.push(
      `opencode ${health.version} is untested (expected one of ${TESTED_VERSIONS.join(', ')}).`,
    );
  }
  if (missing.length > 0) {
    warnings.push(`${missing.length} required route(s) missing — this build may not work.`);
  }

  let providers: DoctorReport['providers'];
  let defaults: Record<string, string> | undefined;
  try {
    const catalog = await client.providers();
    providers = catalog.providers.map((p) => ({
      id: p.id,
      name: p.name,
      models: Object.keys(p.models ?? {}).length,
    }));
    defaults = catalog.default;
  } catch (err) {
    warnings.push(`Could not read provider catalog: ${(err as Error).message}`);
  }

  return {
    ok: missing.length === 0 && binaryFound,
    url: baseUrl(cfg),
    serverUp: true,
    version: health.version,
    versionTested,
    binary,
    binaryFound,
    routes,
    missing,
    providers,
    defaults,
    warnings,
  };
}
