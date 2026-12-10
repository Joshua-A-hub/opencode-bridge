import type { OcxClient } from './client.js';
import { changesSinceBaseline, isGitRepo, readBaseline } from './git.js';
import { readEvents } from './runs.js';
import { filterByScope, readScope } from './scope.js';
import type { SessionInfo } from './types.js';

export type DigestState = 'starting' | 'idle' | 'busy' | 'waiting' | 'stalled';

export interface Digest {
  sessionID: string;
  /** Human label for tables; falls back to a compact id when absent. */
  title: string | null;
  state: DigestState;
  elapsedMs: number;
  /** Time since the last real event; silence, not progress. */
  quietMs: number;
  model: string | null;
  variant: string | null;
  tools: number;
  lastTool: string | null;
  files: number;
  additions: number;
  deletions: number;
  cost: number;
  tokens: number;
  pendingPermission: string | null;
}

export interface DigestOptions {
  /** Overrides the session directory used for git attribution. */
  dir?: string;
  /** Silence after which a busy session is considered stalled. */
  stallMs?: number;
  now?: number;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/**
 * A compact progress snapshot, built from evidence rather than from the
 * agent's own narrative: the run log for activity, the API for cost, git for
 * what actually changed.
 */
export async function buildDigest(
  client: OcxClient,
  sessionID: string,
  options: DigestOptions = {},
): Promise<Digest> {
  const now = options.now ?? Date.now();

  let session: SessionInfo | null = null;
  try {
    session = await client.request<SessionInfo>('GET', `/session/${sessionID}`);
  } catch {
    /* the log may still have enough to say something useful */
  }

  const directory = options.dir ?? session?.directory;
  const { events } = readEvents(sessionID, 0);

  const toolEvents = events.filter((event) => event.type === 'tool');
  const lastToolEvent = [...toolEvents].reverse().find((event) => event.type === 'tool');
  const lastToolTitle = lastToolEvent?.detail?.title ?? lastToolEvent?.detail?.tool;
  const lastEvent = events[events.length - 1];

  // The run log only exists if somebody watched the session. The API is the
  // authoritative source, so count tools from the messages and fall back to
  // the log when the request fails.
  let toolCount = toolEvents.length;
  let lastToolTitleOverride: string | null = null;
  // The status endpoint reports {} while a session is generating, so it cannot
  // answer "is it still working". The message stream can: the last message is
  // `user` while queued, and `assistant` without `time.completed` while the
  // model is still producing.
  let lastRole: string | undefined;
  let lastCompleted: number | undefined;
  try {
    const messages = await client.request<{ parts?: { type?: string; tool?: string; state?: { title?: string } }[] }[]>(
      'GET',
      `/session/${sessionID}/message`,
    );
    const toolParts = messages.flatMap((message) =>
      (message.parts ?? []).filter((part) => part.type === 'tool'),
    );
    const lastMessage = messages[messages.length - 1] as
      | { info?: { role?: string; time?: { completed?: number } }; parts?: unknown[] }
      | undefined;
    lastRole = lastMessage?.info?.role;
    lastCompleted = lastMessage?.info?.time?.completed;
    toolCount = toolParts.length;
    const last = toolParts[toolParts.length - 1];
    if (last) {
      lastToolTitleOverride = last.state?.title ?? last.tool ?? null;
    }
  } catch {
    /* the log count is a decent fallback */
  }

  const createdAt = session?.time?.created ?? now;
  const updatedAt = session?.time?.updated ?? createdAt;
  const quietBase = lastEvent ? Date.parse(lastEvent.at) : updatedAt;
  const quietMs = Number.isFinite(quietBase) ? Math.max(0, now - quietBase) : 0;
  const elapsedMs = Math.max(0, now - createdAt);

  let pendingPermission: string | null = null;
  if (directory) {
    try {
      const pending = (await client.permissions(directory)).filter(
        (item) => item.sessionID === sessionID,
      );
      if (pending[0]) pendingPermission = pending[0].id;
    } catch {
      /* permissions are a nicety */
    }
  }

  const stallMs = options.stallMs ?? 180_000;
  let state: DigestState;
  if (pendingPermission) {
    state = 'waiting';
  } else if (lastRole === undefined || lastRole === 'user') {
    // Queued: the prompt is recorded but the model has not started answering.
    state = 'starting';
  } else if (lastCompleted === undefined) {
    state = quietMs > stallMs ? 'stalled' : 'busy';
  } else {
    state = 'idle';
  }

  let files = 0;
  let additions = 0;
  let deletions = 0;
  if (directory && isGitRepo(directory)) {
    // Scope matters here more than anywhere else: without it, one parallel
    // worker would report another worker's files as its own progress.
    const changed = filterByScope(
      changesSinceBaseline(directory, readBaseline(sessionID)),
      readScope(sessionID),
    ).filter((file) => !file.preexisting);
    files = changed.length;
    additions = changed.reduce((sum, file) => sum + file.additions, 0);
    deletions = changed.reduce((sum, file) => sum + file.deletions, 0);
  }

  const tokens = session?.tokens;
  const totalTokens = tokens ? tokens.input + tokens.output + tokens.reasoning : 0;

  return {
    sessionID,
    title: session?.title ?? null,
    state,
    elapsedMs,
    quietMs,
    model: session?.model ? `${session.model.providerID}/${session.model.id}` : null,
    variant: session?.model?.variant ?? null,
    tools: toolCount,
    lastTool: (() => {
      const title = lastToolTitleOverride ?? lastToolTitle;
      return title ? String(title) : null;
    })(),
    files,
    additions,
    deletions,
    cost: session?.cost ?? 0,
    tokens: totalTokens,
    pendingPermission,
  };
}

const STATE_LABEL: Record<DigestState, string> = {
  starting: 'iniciando',
  idle: 'terminada',
  busy: 'trabajando',
  waiting: 'ESPERANDO PERMISO',
  stalled: 'SIN RESPUESTA',
};

export interface DigestsSummary {
  total: number;
  starting: number;
  busy: number;
  idle: number;
  waiting: number;
  stalled: number;
  cost: number;
  files: number;
}

export function summarizeDigests(digests: Digest[]): DigestsSummary {
  const summary: DigestsSummary = {
    total: digests.length,
    starting: 0,
    busy: 0,
    idle: 0,
    waiting: 0,
    stalled: 0,
    cost: 0,
    files: 0,
  };
  for (const digest of digests) {
    summary[digest.state] += 1;
    summary.cost += digest.cost;
    summary.files += digest.files;
  }
  return summary;
}

/**
 * One row per worker. Four workers polled separately is four times the noise;
 * this is the shape the orchestrator actually needs to report.
 */
/**
 * Session ids share a long prefix, so a plain slice collides across workers.
 * Prefer the title, and keep the id's tail when falling back.
 */
function shortLabel(digest: Digest, titles: Record<string, string>): string {
  const named = titles[digest.sessionID] ?? digest.title;
  if (named && named.trim()) return named.trim();
  return `${digest.sessionID.slice(0, 8)}…${digest.sessionID.slice(-4)}`;
}

export function formatDigestRows(digests: Digest[], titles: Record<string, string> = {}): string {
  if (digests.length === 0) return '(no sessions)';

  return digests
    .map((digest) => {
      const label = shortLabel(digest, titles).padEnd(16).slice(0, 16);
      const parts = [
        STATE_LABEL[digest.state].padEnd(16),
        formatDuration(digest.elapsedMs).padStart(7),
        `${digest.tools} tools`,
        `${digest.files} arch`,
      ];
      if (digest.state === 'waiting' && digest.pendingPermission) {
        parts.push(digest.pendingPermission);
      }
      if (digest.state === 'stalled') {
        parts.push(`quieto ${formatDuration(digest.quietMs)}`);
      }
      return `${label} ${parts.join(' · ')}`;
    })
    .join('\n');
}

export function formatDigest(digest: Digest): string {  const head = [
    `${STATE_LABEL[digest.state]} ${formatDuration(digest.elapsedMs)}`,
    `${digest.tools} herramienta(s)`,
    digest.lastTool ? `última: ${digest.lastTool}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const tail = [
    `${digest.files} archivo(s) (+${digest.additions}/-${digest.deletions})`,
    `$${digest.cost}`,
  ];

  if (digest.state === 'waiting' && digest.pendingPermission) {
    tail.push(`permiso ${digest.pendingPermission} sin responder`);
  } else if (digest.state === 'stalled') {
    tail.push(`sin actividad hace ${formatDuration(digest.quietMs)}`);
  }

  const heading = digest.title?.trim()
    ? `${digest.title.trim()} (${digest.sessionID.slice(0, 8)}…${digest.sessionID.slice(-4)})`
    : `${digest.sessionID.slice(0, 12)}…`;

  return `${heading} · ${head}\n  ${tail.join(' · ')}`;
}
