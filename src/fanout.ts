import type { OcxClient } from './client.js';
import { DEFAULT_PERMISSION, SHELL_HINT } from './config.js';
import { captureBaseline, commitAll, isGitRepo, statusEntries, writeBaseline } from './git.js';
import { findOverlaps, writeScope, type ScopeOverlap } from './scope.js';
import type { Session } from './types.js';

/**
 * Parallel fan-out.
 *
 * The dangerous part is not starting several sessions, it is starting them on
 * top of each other. Everything here exists to make failure happen *before*
 * any session exists: a rejected plan costs nothing, a half-started one costs
 * lost work and a messy repository.
 */

export const DEFAULT_MAX_WORKERS = 4;

export interface WorkerSpec {
  title?: string;
  order: string;
  /** Files this worker owns. Required: without it, disjointness is unprovable. */
  scope: string[];
}

export interface FanoutPlan {
  dir: string;
  model: { providerID: string; modelID: string };
  variant?: string;
  snapshot?: boolean;
  maxWorkers?: number;
  workers: WorkerSpec[];
}

export interface ValidationIssue {
  kind: 'empty' | 'too-many' | 'missing-order' | 'missing-scope' | 'overlap';
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
  overlaps: ScopeOverlap[];
}

export function validatePlan(workers: WorkerSpec[], maxWorkers = DEFAULT_MAX_WORKERS): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (workers.length === 0) {
    issues.push({ kind: 'empty', message: 'the plan has no workers' });
  }
  if (workers.length > maxWorkers) {
    issues.push({
      kind: 'too-many',
      message: `${workers.length} workers exceeds the cap of ${maxWorkers}`,
    });
  }

  workers.forEach((worker, index) => {
    const label = worker.title ?? `worker ${index + 1}`;
    if (!worker.order || worker.order.trim().length === 0) {
      issues.push({ kind: 'missing-order', message: `${label} has no order` });
    }
    if (!Array.isArray(worker.scope) || worker.scope.length === 0) {
      // Without a scope there is no way to prove two workers cannot collide.
      issues.push({
        kind: 'missing-scope',
        message: `${label} has no scope; parallel work requires disjoint scopes`,
      });
    }
  });

  const overlaps = findOverlaps(
    workers.map((worker, index) => ({
      label: worker.title ?? `worker ${index + 1}`,
      patterns: worker.scope ?? [],
    })),
  );

  if (overlaps.length > 0) {
    issues.push({
      kind: 'overlap',
      message: overlaps.map((overlap) => `${overlap.a} vs ${overlap.b}: ${overlap.reason}`).join('; '),
    });
  }

  return { ok: issues.length === 0, issues, overlaps };
}

export interface WorkerResult {
  sessionID: string;
  title: string;
  scope: string[];
}

export interface FanoutResult {
  sessions: WorkerResult[];
  snapshotted: boolean;
  workers: number;
}

/**
 * Validates, snapshots once, then creates every session. If anything fails
 * mid-way the sessions already created are aborted, so the caller never has to
 * reason about a half-started fan-out.
 */
export async function executeFanout(client: OcxClient, plan: FanoutPlan): Promise<FanoutResult> {
  const maxWorkers = plan.maxWorkers ?? DEFAULT_MAX_WORKERS;
  const validation = validatePlan(plan.workers, maxWorkers);
  if (!validation.ok) {
    const detail = validation.issues.map((issue) => issue.message).join('\n');
    throw new Error(`fan-out rejected:\n${detail}`);
  }

  let snapshotted = false;
  if (plan.snapshot && isGitRepo(plan.dir) && statusEntries(plan.dir).length > 0) {
    snapshotted = commitAll(plan.dir, 'snapshot: before ocbridge fan-out');
  }

  const created: WorkerResult[] = [];
  try {
    for (const worker of plan.workers) {
      const session: Session = await client.createSession(
        {
          title: worker.title ?? worker.order.slice(0, 60),
          permission: DEFAULT_PERMISSION,
        },
        plan.dir,
      );

      writeBaseline(session.id, captureBaseline(plan.dir));
      writeScope(session.id, worker.scope);

      await client.promptAsync(
        session.id,
        {
          parts: [{ type: 'text', text: worker.order }],
          system: SHELL_HINT,
          model: plan.model,
          ...(plan.variant ? { variant: plan.variant } : {}),
        },
        plan.dir,
      );

      created.push({ sessionID: session.id, title: worker.title ?? '', scope: worker.scope });
    }
  } catch (error) {
    for (const worker of created) {
      try {
        await client.abort(worker.sessionID, plan.dir);
      } catch {
        /* best effort */
      }
    }
    throw new Error(
      `fan-out failed after ${created.length} session(s); those were aborted. ` +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  return { sessions: created, snapshotted, workers: created.length };
}
