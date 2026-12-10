import { authHeaders } from './server.js';

/** One line in the run log. Deliberately small: this is read by agents. */
export interface CompactEvent {
  at: string;
  type:
    | 'status'
    | 'tool'
    | 'text'
    | 'cost'
    | 'permission'
    | 'replied'
    | 'idle'
    | 'error'
    | 'waiting'
    | 'stalled';
  session?: string;
  detail?: Record<string, unknown>;
  text?: string;
}

interface RawEnvelope {
  payload?: RawEvent;
  directory?: string;
}

interface RawEvent {
  type?: string;
  properties?: Record<string, unknown>;
}

interface ToolPart {
  type?: string;
  tool?: string;
  text?: string;
  state?: { status?: string; title?: string; input?: unknown };
  tokens?: { total?: number };
  cost?: number;
  time?: { end?: number };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

/**
 * `/global/event` wraps every event in `{ directory, project, payload }`, and
 * additionally mirrors each one as a `payload.type === 'sync'` duplicate.
 * `/event?directory=` sends the bare `{ id, type, properties }`.
 * Both shapes are accepted here.
 */
export function compactEvent(raw: unknown, sessionID: string): CompactEvent | null {
  const envelope = asRecord(raw) as RawEnvelope | undefined;
  if (!envelope) return null;

  const event = envelope.payload ?? (envelope as RawEvent);
  const type = event?.type;
  if (!type || type === 'sync') return null;

  const props = event.properties ?? {};
  const owner = typeof props.sessionID === 'string' ? props.sessionID : undefined;
  if (owner !== undefined && owner !== sessionID) return null;

  const base = { at: new Date().toISOString(), session: sessionID };

  switch (type) {
    case 'session.status': {
      const status = asRecord(props.status);
      return { ...base, type: 'status', detail: { status: status?.type } };
    }
    case 'session.idle':
      return { ...base, type: 'idle' };
    case 'session.error': {
      const error = asRecord(props.error);
      return {
        ...base,
        type: 'error',
        text: typeof error?.name === 'string' ? error.name : 'session error',
        detail: error,
      };
    }
    case 'permission.asked':
    case 'permission.v2.asked':
      return {
        ...base,
        type: 'permission',
        detail: {
          id: props.id ?? props.requestID,
          permission: props.permission,
          patterns: props.patterns,
        },
      };
    case 'permission.replied':
      return { ...base, type: 'replied', detail: { id: props.id ?? props.requestID } };
    case 'message.part.updated': {
      const part = asRecord(props.part) as ToolPart | undefined;
      if (!part) return null;

      if (part.type === 'tool') {
        // 'running' adds a third line per tool call without new information.
        if (part.state?.status === 'running') return null;
        return {
          ...base,
          type: 'tool',
          detail: {
            tool: part.tool,
            status: part.state?.status,
            title: part.state?.title,
          },
        };
      }

      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        // Only surface completed text; streaming deltas would flood the log.
        if (part.time?.end === undefined) return null;
        return { ...base, type: 'text', text: part.text };
      }

      if (part.type === 'step-finish') {
        return {
          ...base,
          type: 'cost',
          detail: { tokens: part.tokens?.total, cost: part.cost },
        };
      }

      return null;
    }
    default:
      return null;
  }
}

/**
 * Server-sent events from the global stream. Global is used instead of the
 * directory-scoped one because it definitely carries permission requests.
 */
export async function* iterEvents(
  base: string,
  password: string | undefined,
  signal: AbortSignal,
): AsyncGenerator<unknown> {
  const res = await fetch(`${base}/global/event`, {
    headers: authHeaders(password),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`event stream failed: ${res.status} ${res.statusText}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });

      let index: number;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);

        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n');
        if (!data) continue;

        try {
          yield JSON.parse(data) as unknown;
        } catch {
          /* ignore malformed frames */
        }
      }
    }
  } finally {
    // Breaking out of the generator must tear down the HTTP body, otherwise
    // the open keep-alive socket keeps the Node process alive forever.
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
}

export function formatEvent(event: CompactEvent): string {
  const time = event.at.slice(11, 19);
  switch (event.type) {
    case 'tool': {
      const tool = String(event.detail?.tool ?? '?');
      const title = event.detail?.title ? ` ${String(event.detail.title)}` : '';
      const status = event.detail?.status ? ` (${String(event.detail.status)})` : '';
      return `${time} tool    ${tool}${title}${status}`;
    }
    case 'text':
      return `${time} text    ${event.text ?? ''}`;
    case 'status':
      return `${time} status  ${String(event.detail?.status ?? '?')}`;
    case 'cost':
      return `${time} cost    ${String(event.detail?.tokens ?? 0)} tokens, $${String(event.detail?.cost ?? 0)}`;
    case 'permission':
      return `${time} ASK     ${String(event.detail?.permission ?? '?')} ${String(
        JSON.stringify(event.detail?.patterns ?? []),
      )} id=${String(event.detail?.id ?? '?')}`;
    case 'idle':
      return `${time} idle    session finished`;
    case 'replied':
      return `${time} reply   permission answered (${String(event.detail?.id ?? '?')})`;
    case 'waiting':
      return `${time} WAITING blocked on permission ${String(event.detail?.id ?? '?')} — run: ocbridge approve/list`;
    case 'error':
      return `${time} ERROR   ${event.text ?? ''}`;
    case 'stalled':
      return `${time} STALLED no activity — likely a hung model call`;
    default:
      return `${time} ${event.type}`;
  }
}
