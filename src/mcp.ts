import { resolve } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_PERMISSION, SHELL_HINT, loadConfig, type OcxConfig } from './config.js';
import { OcxClient } from './client.js';
import { compactEvent, iterEvents, type CompactEvent } from './events.js';
import { buildDigest, formatDigest, formatDigestRows, summarizeDigests } from './digest.js';
import {
  captureBaseline,
  changesSinceBaseline,
  commitAll,
  isGitRepo,
  readBaseline,
  statusEntries,
  writeBaseline,
} from './git.js';
import { listModels } from './models.js';
import { AGENT_INSTRUCTIONS } from './instructions.js';
import { DEFAULT_MAX_ROUNDS, readReviewState, recordReview, reviewSummary } from './review.js';
import { failover } from './failover.js';
import { filterByScope, readScope, writeScope } from './scope.js';
import { DEFAULT_MAX_WORKERS, executeFanout, type WorkerSpec } from './fanout.js';
import { appendEvent, readCursor, readEvents, writeCursor } from './runs.js';
import { isUp, startServer, stopServer } from './server.js';
import { runDoctor } from './doctor.js';
import type { Session, SessionInfo } from './types.js';
import { VERSION } from './version.js';

/**
 * MCP surface. Rules of the road:
 *  - stdout belongs to the protocol; every diagnostic goes to stderr.
 *  - tools return JSON so any client can consume it without parsing prose.
 */

async function ensureServer(cfg: OcxConfig): Promise<void> {
  if (!(await isUp(cfg))) await startServer(cfg);
}

function text(payload: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function resolveDirectory(
  client: OcxClient,
  target: string | undefined,
  explicit?: string,
): Promise<string | undefined> {
  if (explicit) return resolve(explicit);
  if (target?.startsWith('ses')) {
    try {
      return (await client.request<Session>('GET', `/session/${target}`)).directory;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function collectEvents(
  cfg: OcxConfig,
  client: OcxClient,
  sessionID: string,
  timeoutMs: number,
  stallMs: number,
): Promise<{ events: CompactEvent[]; finished: boolean; paused: boolean }> {
  const controller = new AbortController();
  const events: CompactEvent[] = [];
  let lastActivity = Date.now();
  let pendingPermission: string | undefined;
  let finished = false;

  // A watcher joining after the permission event would otherwise see silence
  // and call it a stall instead of a gate.
  try {
    const session = await client.request<Session>('GET', `/session/${sessionID}`);
    if (session.directory) {
      const pending = (await client.permissions(session.directory)).filter(
        (item) => item.sessionID === sessionID,
      );
      if (pending[0]) pendingPermission = pending[0].id;
    }
  } catch {
    /* the API is authoritative but not critical here */
  }

  const stallTimer = setInterval(() => {
    if (Date.now() - lastActivity > stallMs) controller.abort();
  }, 2000);
  const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for await (const raw of iterEvents(client.base, cfg.password, controller.signal)) {
      const event = compactEvent(raw, sessionID);
      if (!event) continue;

      lastActivity = Date.now();
      appendEvent(sessionID, event);
      events.push(event);

      if (event.type === 'permission') pendingPermission = String(event.detail?.id ?? '');
      if (event.type === 'replied') pendingPermission = undefined;
      if (event.type === 'idle') {
        finished = true;
        break;
      }
    }
  } catch {
    /* aborted by the stall or timeout timer */
  } finally {
    clearInterval(stallTimer);
    clearTimeout(timeoutTimer);
  }

  let paused = false;
  if (!finished) {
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
          type: 'stalled',
          session: sessionID,
          text: 'no activity within the stall budget',
        };
    paused = Boolean(pendingPermission);
    appendEvent(sessionID, marker);
    events.push(marker);
  }

  return { events, finished, paused };
}

const TOOLS = [
  {
    name: 'ocbridge_status',
    description:
      'Check whether the local opencode server is up, its version, pid and how many sessions exist.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ocbridge_models',
    description:
      'List usable models with context size, cost and reasoning-effort presets (the valid values for the `variant` field).',
    inputSchema: {
      type: 'object',
      properties: { provider: { type: 'string', description: 'filter by provider id' } },
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_delegate',
    description:
      'Hand a task to opencode. Returns immediately with a session id; use ocbridge_watch to follow it.',
    inputSchema: {
      type: 'object',
      properties: {
        order: { type: 'string', description: 'what opencode should do' },
        dir: { type: 'string', description: 'working directory (defaults to the server directory)' },
        model: { type: 'string', description: 'provider/model, see ocbridge_models' },
        variant: { type: 'string', description: 'reasoning effort, see ocbridge_models' },
        agent: { type: 'string', description: 'opencode agent, e.g. build or plan' },
        title: { type: 'string' },
        snapshot: {
          type: 'boolean',
          description: 'commit pending git changes first, for clean attribution and rollback',
        },
        scope: {
          type: 'array',
          items: { type: 'string' },
          description:
            'files or globs this session owns (e.g. src/auth/**, docs). The diff is filtered to them, and parallel workers must not overlap.',
        },
      },
      required: ['order'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_watch',
    description:
      'Read what a session did. Without follow it returns only events since the last call. With follow it streams until idle, a permission request, a stall or the timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionID: { type: 'string' },
        follow: { type: 'boolean' },
        timeoutSec: { type: 'number', description: 'follow only, default 60, capped at 180' },
        stallSec: { type: 'number', description: 'follow only, default 60' },
      },
      required: ['sessionID'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_progress',
    description:
      'One-line progress snapshot for a session: state, elapsed time, tools used, files changed, cost and any pending permission. Cheap enough to call every few minutes while reporting to the user.',
    inputSchema: {
      type: 'object',
      properties: { sessionID: { type: 'string' }, dir: { type: 'string' } },
      required: ['sessionID'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_review',
    description:
      'Record a review round for a session and decide whether to iterate. Pass the number of findings and one short signature per finding. Returns shouldContinue=false when it converged, when a finding repeats from the previous round, or when the round cap is reached.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionID: { type: 'string' },
        findings: { type: 'number', description: 'how many problems the review found' },
        signatures: {
          type: 'array',
          items: { type: 'string' },
          description: 'one short label per finding, used to detect repeats',
        },
        maxRounds: { type: 'number', description: `default ${DEFAULT_MAX_ROUNDS}` },
      },
      required: ['sessionID', 'findings'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_failover',
    description:
      'Use when the chosen model hangs (STALLED) or errors: picks a replacement automatically. Free models only, context >= 1M first, probes the candidate before switching, then continues the same session. Never switches to a paid model: if no free model answers, it stops and says so.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionID: { type: 'string' },
        minContext: { type: 'number', description: 'preferred context floor, default 1048576' },
        maxProbes: { type: 'number', description: 'how many candidates to test, default 3' },
        skipProbe: { type: 'boolean', description: 'switch without testing (fast, riskier)' },
      },
      required: ['sessionID'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_delegate_many',
    description:
      'Fan one task out to several parallel workers. Every worker must declare a scope and the scopes must be disjoint: the whole plan is rejected before anything starts if they overlap. Does a single snapshot, then creates all sessions and queues the orders. Cap is 4 by default.',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string' },
        model: { type: 'string', description: 'provider/model, shared by every worker' },
        variant: { type: 'string' },
        snapshot: { type: 'boolean' },
        maxWorkers: { type: 'number', description: `default ${DEFAULT_MAX_WORKERS}` },
        workers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              order: { type: 'string', description: 'the worker brief: goal, scope, limits, done' },
              scope: { type: 'array', items: { type: 'string' } },
            },
            required: ['order', 'scope'],
            additionalProperties: false,
          },
        },
      },
      required: ['dir', 'model', 'workers'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_watch_many',
    description:
      'One consolidated progress table for several sessions at once. Use it instead of calling ocbridge_progress once per worker: same information, one call, plus a summary.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionIDs: { type: 'array', items: { type: 'string' } },
        dir: { type: 'string' },
      },
      required: ['sessionIDs'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_doctor',
    description:
      'Check that the opencode version and every API route this build depends on still exist. Use it when something fails for no obvious reason, or after an opencode upgrade. It does not start the server: if the server is down it reports that.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ocbridge_stop',
    description:
      'Stop the local opencode server. Use it when you are done for a while, or to recover from a wedged server. Running sessions are stopped with it.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ocbridge_pending',
    description: 'List permission requests waiting for an answer.',
    inputSchema: {
      type: 'object',
      properties: { sessionID: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_permission',
    description:
      'Approve or deny a pending permission request. Blocked sessions do not time out on their own.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'session id (ses_) or permission id (per_)' },
        reply: { type: 'string', enum: ['once', 'always', 'reject'] },
        message: { type: 'string', description: 'reason handed back to the model when rejecting' },
        dir: { type: 'string' },
      },
      required: ['target', 'reply'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_diff',
    description:
      'Files changed since the session started, attributed with git so pre-existing edits are not blamed on it.',
    inputSchema: {
      type: 'object',
      properties: { sessionID: { type: 'string' }, dir: { type: 'string' } },
      required: ['sessionID'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_report',
    description: 'Model, effort, duration, tokens, cost and change summary for a session.',
    inputSchema: {
      type: 'object',
      properties: { sessionID: { type: 'string' }, dir: { type: 'string' } },
      required: ['sessionID'],
      additionalProperties: false,
    },
  },
  {
    name: 'ocbridge_abort',
    description: 'Stop a running session.',
    inputSchema: {
      type: 'object',
      properties: { sessionID: { type: 'string' }, dir: { type: 'string' } },
      required: ['sessionID'],
      additionalProperties: false,
    },
  },
];

async function handle(
  name: string,
  args: Record<string, unknown>,
  cfg: OcxConfig,
): Promise<CallToolResult> {
  // Starting the server is the right default, but not for the tools whose job
  // is to report on it or shut it down: doctor would "fix" what it diagnoses,
  // and stop would start a server just to kill it.
  if (name !== 'ocbridge_stop' && name !== 'ocbridge_doctor') {
    await ensureServer(cfg);
  }
  const client = new OcxClient(cfg);

  if (name === 'ocbridge_doctor') {
    return text(await runDoctor(cfg));
  }

  if (name === 'ocbridge_stop') {
    return text(await stopServer(cfg));
  }

  switch (name) {
    case 'ocbridge_status': {
      const health = await client.health();
      const sessions = await client.sessions();
      return text({
        url: client.base,
        version: health.version,
        sessions: sessions.length,
        password: Boolean(cfg.password),
      });
    }

    case 'ocbridge_models': {
      const provider = optionalString(args, 'provider');
      let rows = await listModels(client);
      if (provider) rows = rows.filter((row) => row.provider === provider);
      return text(rows);
    }

    case 'ocbridge_delegate': {
      const order = optionalString(args, 'order');
      if (!order) return failure('order is required');

      const directory = resolve(optionalString(args, 'dir') ?? process.cwd());
      const modelRaw = optionalString(args, 'model');
      if (!modelRaw) {
        // Prose in the tool description is not enough: an agent will happily
        // pick a model on the user's behalf. Refusing at the boundary is the
        // only reliable way to keep that decision with the user.
        return failure(
          'model is required. Call ocbridge_models, show the user the options with cost ' +
            'and context, and ask which model and which effort (variant) they want. ' +
            'Do not choose one on their behalf.',
        );
      }

      const slash = modelRaw.indexOf('/');
      if (slash <= 0) return failure(`model must look like provider/model, got "${modelRaw}"`);
      const model = { providerID: modelRaw.slice(0, slash), modelID: modelRaw.slice(slash + 1) };

      const agent = optionalString(args, 'agent');
      const variant = optionalString(args, 'variant') ?? cfg.defaultVariant;

      let snapshotted = false;
      if (args.snapshot === true && isGitRepo(directory) && statusEntries(directory).length > 0) {
        snapshotted = commitAll(directory, 'snapshot: before ocbridge delegation');
      }

      const session = await client.createSession(
        {
          title: optionalString(args, 'title') ?? order.slice(0, 60),
          ...(agent ? { agent } : {}),
          permission: cfg.permission && cfg.permission.length > 0 ? cfg.permission : DEFAULT_PERMISSION,
        },
        directory,
      );
      writeBaseline(session.id, captureBaseline(directory));

      const scopes = Array.isArray(args.scope)
        ? args.scope.filter((value): value is string => typeof value === 'string')
        : [];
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

      return text({ sessionID: session.id, directory, model: model ?? null, variant: variant ?? null, snapshotted, scope: scopes });
    }

    case 'ocbridge_watch': {
      const sessionID = optionalString(args, 'sessionID');
      if (!sessionID) return failure('sessionID is required');

      if (args.follow !== true) {
        const from = readCursor(sessionID);
        const { events, next } = readEvents(sessionID, from);
        writeCursor(sessionID, next);
        return text({ sessionID, events, exhausted: true });
      }

      const rawTimeout = Number(args.timeoutSec ?? 60);
      // MCP clients cut long-running tool calls on their own transport timeout,
      // well before our slice would end. Staying short is what keeps a follow
      // from dying with "Request timed out" while the session keeps working.
      const timeoutMs = Math.min(Math.max(rawTimeout, 10), 180) * 1000;
      const stallMs = Number(args.stallSec ?? 60) * 1000;
      const result = await collectEvents(cfg, client, sessionID, timeoutMs, stallMs);
      return text({ sessionID, ...result });
    }

    case 'ocbridge_watch_many': {
      const ids = Array.isArray(args.sessionIDs)
        ? args.sessionIDs.filter((value): value is string => typeof value === 'string')
        : [];
      if (ids.length === 0) return failure('sessionIDs is required');
      const dir = optionalString(args, 'dir');

      const digests = await Promise.all(
        ids.map((id) => buildDigest(client, id, { ...(dir ? { dir } : {}) })),
      );
      return text({
        sessions: digests,
        table: formatDigestRows(digests),
        summary: summarizeDigests(digests),
      });
    }

    case 'ocbridge_progress': {
      const sessionID = optionalString(args, 'sessionID');
      if (!sessionID) return failure('sessionID is required');
      const dir = optionalString(args, 'dir');
      const digest = await buildDigest(client, sessionID, { ...(dir ? { dir } : {}) });
      return text({ digest, line: formatDigest(digest) });
    }

    case 'ocbridge_failover': {
      const sessionID = optionalString(args, 'sessionID');
      if (!sessionID) return failure('sessionID is required');
      const result = await failover(client, sessionID, {
        ...(Number.isFinite(Number(args.minContext)) ? { minContext: Number(args.minContext) } : {}),
        ...(Number.isFinite(Number(args.maxProbes)) ? { maxProbes: Number(args.maxProbes) } : {}),
        skipProbe: args.skipProbe === true,
      });
      return text(result);
    }

    case 'ocbridge_delegate_many': {
      const dirRaw = optionalString(args, 'dir');
      const modelRaw = optionalString(args, 'model');
      if (!dirRaw) return failure('dir is required');
      if (!modelRaw) {
        return failure(
          'model is required. Ask the user which model and effort they want; the whole fan-out uses it.',
        );
      }
      const slash = modelRaw.indexOf('/');
      if (slash <= 0) return failure(`model must look like provider/model, got "${modelRaw}"`);

      const workers: WorkerSpec[] = (Array.isArray(args.workers) ? args.workers : [])
        .filter((value): value is Record<string, unknown> => typeof value === 'object' && value !== null)
        .map((value) => ({
          order: typeof value.order === 'string' ? value.order : '',
          ...(typeof value.title === 'string' ? { title: value.title } : {}),
          scope: Array.isArray(value.scope)
            ? value.scope.filter((item): item is string => typeof item === 'string')
            : [],
        }));

      try {
        const result = await executeFanout(client, {
          dir: resolve(dirRaw),
          model: { providerID: modelRaw.slice(0, slash), modelID: modelRaw.slice(slash + 1) },
          ...(optionalString(args, 'variant') ? { variant: optionalString(args, 'variant') } : {}),
          ...(args.snapshot === true ? { snapshot: true } : {}),
          ...(Number.isFinite(Number(args.maxWorkers))
            ? { maxWorkers: Number(args.maxWorkers) }
            : {}),
          workers,
        });
        return text(result);
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    }

    case 'ocbridge_review': {
      const sessionID = optionalString(args, 'sessionID');
      if (!sessionID) return failure('sessionID is required');

      const findings = Number(args.findings ?? 0);
      if (!Number.isFinite(findings) || findings < 0) {
        return failure('findings must be a non-negative number');
      }

      const signatures = Array.isArray(args.signatures)
        ? args.signatures.filter((value): value is string => typeof value === 'string')
        : [];
      const maxRounds = Number.isFinite(Number(args.maxRounds))
        ? Number(args.maxRounds)
        : DEFAULT_MAX_ROUNDS;

      const decision = recordReview(sessionID, findings, signatures, maxRounds);
      return text({
        ...decision,
        history: reviewSummary(readReviewState(sessionID)),
      });
    }

    case 'ocbridge_pending': {
      const sessionID = optionalString(args, 'sessionID');
      const directory = await resolveDirectory(client, sessionID, optionalString(args, 'dir'));
      const all = await client.permissions(directory);
      return text(sessionID ? all.filter((item) => item.sessionID === sessionID) : all);
    }

    case 'ocbridge_permission': {
      const target = optionalString(args, 'target');
      if (!target) return failure('target is required');
      const reply = args.reply;
      if (reply !== 'once' && reply !== 'always' && reply !== 'reject') {
        return failure('reply must be once, always or reject');
      }

      const directory = await resolveDirectory(client, target, optionalString(args, 'dir'));
      let ids: string[];
      if (target.startsWith('per')) {
        ids = [target];
      } else {
        ids = (await client.permissions(directory))
          .filter((item) => item.sessionID === target)
          .map((item) => item.id);
      }
      if (ids.length === 0) return failure(`no pending permission for ${target}`);

      const message = optionalString(args, 'message');
      for (const id of ids) await client.replyPermission(id, reply, directory, message);
      return text({ reply, replied: ids });
    }

    case 'ocbridge_diff': {
      const sessionID = optionalString(args, 'sessionID');
      if (!sessionID) return failure('sessionID is required');
      const directory = await resolveDirectory(client, sessionID, optionalString(args, 'dir'));
      if (!directory) return failure('session has no directory');
      if (!isGitRepo(directory)) return failure(`not a git repository: ${directory}`);
      const scope = readScope(sessionID);
      const all = changesSinceBaseline(directory, readBaseline(sessionID));
      const files = filterByScope(all, scope);
      return text({ scope, files, outsideScope: all.length - files.length });
    }

    case 'ocbridge_report': {
      const sessionID = optionalString(args, 'sessionID');
      if (!sessionID) return failure('sessionID is required');
      const session = await client.request<SessionInfo>('GET', `/session/${sessionID}`);
      const directory = await resolveDirectory(client, sessionID, optionalString(args, 'dir'));

      let state: 'idle' | 'busy' | 'waiting' = 'idle';
      try {
        const statuses = await client.request<Record<string, unknown>>('GET', '/session/status');
        if (Object.prototype.hasOwnProperty.call(statuses, sessionID)) state = 'busy';
      } catch {
        /* status is a nicety */
      }
      if (directory) {
        try {
          const pending = (await client.permissions(directory)).filter(
            (item) => item.sessionID === sessionID,
          );
          if (pending.length > 0) state = 'waiting';
        } catch {
          /* permissions are a nicety too */
        }
      }
      const files =
        directory && isGitRepo(directory)
          ? filterByScope(
              changesSinceBaseline(directory, readBaseline(sessionID)),
              readScope(sessionID),
            ).filter((file) => !file.preexisting)
          : [];
      return text({
        sessionID,
        title: session.title ?? null,
        state,
        model: session.model ?? null,
        agent: session.agent ?? null,
        cost: session.cost ?? 0,
        tokens: session.tokens ?? null,
        durationMs:
          (session.time?.updated ?? Date.now()) - (session.time?.created ?? Date.now()),
        changes: {
          files: files.length,
          additions: files.reduce((sum, file) => sum + file.additions, 0),
          deletions: files.reduce((sum, file) => sum + file.deletions, 0),
        },
      });
    }

    case 'ocbridge_abort': {
      const sessionID = optionalString(args, 'sessionID');
      if (!sessionID) return failure('sessionID is required');
      const directory = await resolveDirectory(client, sessionID, optionalString(args, 'dir'));
      await client.abort(sessionID, directory);
      return text({ aborted: sessionID });
    }

    default:
      return failure(`unknown tool: ${name}`);
  }
}

export async function runMcpServer(): Promise<void> {
  const cfg = loadConfig(process.cwd());

  const server = new Server(
    { name: 'opencode-bridge', version: VERSION },
    { capabilities: { tools: {} }, instructions: AGENT_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    try {
      return await handle(name, args, cfg);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[ocbridge] ${name} failed: ${message}`);
      return failure(message);
    }
  });

  await server.connect(new StdioServerTransport());
  console.error('[ocbridge] MCP server ready on stdio');
}
