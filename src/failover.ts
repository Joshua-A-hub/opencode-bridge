import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PERMISSION } from './config.js';
import type { OcxClient } from './client.js';
import { compactEvent, iterEvents } from './events.js';
import { listModels, type ModelRow } from './models.js';
import { runsDir } from './runs.js';
import type { Session, SessionInfo } from './types.js';

/**
 * Model failover.
 *
 * The user picks the first model; after that, a hung model is the bridge's
 * problem. The rules are narrow on purpose:
 *   - free models only: a silent switch to a paid model would spend money at
 *     the worst possible moment;
 *   - context >= 1M first, lower context only as a fallback;
 *   - never retry a model that already failed in this session;
 *   - probe before switching, because free models fail intermittently and
 *     swapping one dud for another just burns time.
 */

export const MIN_CONTEXT_PREFERRED = 1_048_576;

export interface Candidate {
  id: string;
  provider: string;
  model: string;
  context: number;
  variants: string[];
}

export interface FailoverOptions {
  minContext?: number;
  maxProbes?: number;
  probeTimeoutMs?: number;
  /** Skip the probe (useful when the caller already has evidence). */
  skipProbe?: boolean;
}

export interface ProbeResult {
  model: string;
  ok: boolean;
  ms: number;
}

export interface FailoverResult {
  sessionID: string;
  previousModel: string | null;
  chosen: string | null;
  variant: string | null;
  probed: ProbeResult[];
  exhausted: boolean;
  continued: boolean;
  message: string;
}

function isFree(row: ModelRow): boolean {
  return row.costInput === 0 && row.costOutput === 0;
}

/**
 * Free models ordered by fitness: the ones meeting the context bar first
 * (largest first), then the rest by descending context. Pure, so the ordering
 * policy is testable without a server.
 */
export function orderCandidates(
  rows: ModelRow[],
  options: { minContext?: number; exclude?: Set<string> } = {},
): Candidate[] {
  const minContext = options.minContext ?? MIN_CONTEXT_PREFERRED;
  const exclude = options.exclude ?? new Set<string>();

  const usable = rows
    .filter((row) => isFree(row) && !exclude.has(row.id))
    .map((row) => ({
      id: row.id,
      provider: row.provider,
      model: row.model,
      context: row.context,
      variants: row.variants,
    }));

  const preferred = usable
    .filter((candidate) => candidate.context >= minContext)
    .sort((a, b) => b.context - a.context);
  const fallback = usable
    .filter((candidate) => candidate.context < minContext)
    .sort((a, b) => b.context - a.context);

  return [...preferred, ...fallback];
}

/** The orchestrator picks the effort; high is the sane default. */
export function pickVariant(variants: string[]): string | undefined {
  if (variants.length === 0) return undefined;
  for (const preferred of ['high', 'max', 'medium', 'low']) {
    if (variants.includes(preferred)) return preferred;
  }
  return variants[0];
}

function failuresFile(sessionID: string): string {
  return join(runsDir(), `${sessionID}.failed.json`);
}

export function readFailedModels(sessionID: string): string[] {
  const file = failuresFile(sessionID);
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}

export function recordFailedModel(sessionID: string, modelID: string): void {
  if (!modelID) return;
  const failed = new Set(readFailedModels(sessionID));
  failed.add(modelID);
  writeFileSync(failuresFile(sessionID), JSON.stringify([...failed], null, 2));
}

/**
 * Liveness check: a trivial prompt in a scratch directory. Costs a few
 * seconds and a handful of tokens, and it is the only way to tell a working
 * free model from one that hangs silently.
 */
export async function probeModel(
  client: OcxClient,
  model: { provider: string; model: string },
  timeoutMs: number,
): Promise<ProbeResult> {
  const dir = join(tmpdir(), 'ocx-probe');
  mkdirSync(dir, { recursive: true });
  const started = Date.now();

  let sessionID: string | null = null;
  try {
    const session = await client.createSession(
      { title: 'ocbridge model probe', permission: DEFAULT_PERMISSION },
      dir,
    );
    sessionID = session.id;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let ok = false;
    try {
      await client.promptAsync(
        session.id,
        {
          parts: [{ type: 'text', text: 'Responde exactamente: ok' }],
          model: { providerID: model.provider, modelID: model.model },
        },
        dir,
      );
      for await (const raw of iterEvents(client.base, client.password, controller.signal)) {
        const event = compactEvent(raw, session.id);
        if (!event) continue;
        if (event.type === 'idle') {
          ok = true;
          break;
        }
        if (event.type === 'error') break;
      }
    } finally {
      clearTimeout(timer);
    }
    return { model: `${model.provider}/${model.model}`, ok, ms: Date.now() - started };
  } catch {
    return { model: `${model.provider}/${model.model}`, ok: false, ms: Date.now() - started };
  } finally {
    if (sessionID) {
      try {
        await client.abort(sessionID, dir);
      } catch {
        /* the probe session is disposable */
      }
    }
  }
}

function handoffBrief(lastActivity: string | null): string {
  const context = lastActivity ? `Tu último paso registrado: ${lastActivity}.` : '';
  return (
    'El modelo anterior dejó de responder y se canceló su llamada. ' +
    'Continuá la tarea exactamente desde donde quedó, sin empezar de nuevo. ' +
    'Si ya estaba todo hecho, revisá el resultado y respondé qué falta. ' +
    context
  );
}

export async function failover(
  client: OcxClient,
  sessionID: string,
  options: FailoverOptions = {},
): Promise<FailoverResult> {
  const session = await client.request<SessionInfo>('GET', `/session/${sessionID}`);
  const directory = session.directory;
  const previousModel = session.model ? `${session.model.providerID}/${session.model.id}` : null;
  if (previousModel) recordFailedModel(sessionID, previousModel);

  const rows = await listModels(client);
  const candidates = orderCandidates(rows, {
    minContext: options.minContext ?? MIN_CONTEXT_PREFERRED,
    exclude: new Set(readFailedModels(sessionID)),
  });

  const probed: ProbeResult[] = [];
  const maxProbes = options.maxProbes ?? 3;
  let chosen: Candidate | undefined;

  if (options.skipProbe) {
    chosen = candidates[0];
  } else {
    for (const candidate of candidates.slice(0, maxProbes)) {
      const result = await probeModel(client, candidate, options.probeTimeoutMs ?? 20_000);
      probed.push(result);
      if (result.ok) {
        chosen = candidate;
        break;
      }
      recordFailedModel(sessionID, candidate.id);
    }
  }

  if (!chosen) {
    return {
      sessionID,
      previousModel,
      chosen: null,
      variant: null,
      probed,
      exhausted: true,
      continued: false,
      message:
        'ningún modelo gratuito respondió al probe. No se pasa a un modelo pago: ' +
        'el orquestador debe analizar el estado del trabajo e intervenir.',
    };
  }

  const variant = pickVariant(chosen.variants);
  const lastTool = null;

  let continued = false;
  if (directory) {
    try {
      await client.promptAsync(
        sessionID,
        {
          parts: [{ type: 'text', text: handoffBrief(lastTool) }],
          model: { providerID: chosen.provider, modelID: chosen.model },
          ...(variant ? { variant } : {}),
        },
        directory,
      );
      continued = true;
    } catch {
      continued = false;
    }
  }

  return {
    sessionID,
    previousModel,
    chosen: chosen.id,
    variant: variant ?? null,
    probed,
    exhausted: false,
    continued,
    message: continued
      ? `continuando la misma sesión con ${chosen.id}${variant ? ` (effort ${variant})` : ''}`
      : `modelo elegido ${chosen.id}, pero no se pudo reanudar la sesión`,
  };
}
