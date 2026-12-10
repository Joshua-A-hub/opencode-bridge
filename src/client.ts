import { baseUrl, type OcxConfig } from './config.js';
import { authHeaders } from './server.js';
import type {
  CreateSessionInput,
  FileDiff,
  Health,
  PermissionReply,
  PermissionRequest,
  PromptInput,
  ProvidersResponse,
  Session,
} from './types.js';

export interface OpenApiDoc {
  paths: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

function q(directory?: string): string {
  return directory ? `?directory=${encodeURIComponent(directory)}` : '';
}

/**
 * Thin typed wrapper over the opencode HTTP API (v1 surface only).
 *
 * We deliberately do not use the v2 `/api/session/...` routes: mixing both
 * can produce sessions that are invisible to each other.
 */
export class OcxClient {
  readonly base: string;
  readonly password: string | undefined;

  constructor(private readonly cfg: OcxConfig) {
    this.base = baseUrl(cfg);
    this.password = cfg.password;
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...authHeaders(this.cfg.password) };
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 20_000,
  ): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: this.headers(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `${method} ${path} -> ${res.status} ${res.statusText}` +
          (detail ? `: ${detail.slice(0, 500)}` : ''),
      );
    }

    if (res.status === 204) return undefined as T;

    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return (await res.text()) as unknown as T;
    }
    return (await res.json()) as T;
  }

  health(): Promise<Health> {
    return this.request<Health>('GET', '/global/health', undefined, 5000);
  }

  doc(): Promise<OpenApiDoc> {
    return this.request<OpenApiDoc>('GET', '/doc');
  }

  providers(): Promise<ProvidersResponse> {
    return this.request<ProvidersResponse>('GET', '/config/providers');
  }

  sessions(directory?: string): Promise<Session[]> {
    return this.request<Session[]>('GET', `/session${q(directory)}`);
  }

  createSession(input: CreateSessionInput = {}, directory?: string): Promise<Session> {
    return this.request<Session>('POST', `/session${q(directory)}`, input);
  }

  /** Fire-and-forget prompt. Returns immediately; watch /event for progress. */
  async promptAsync(sessionID: string, input: PromptInput, directory?: string): Promise<void> {
    await this.request<unknown>('POST', `/session/${sessionID}/prompt_async${q(directory)}`, input);
  }

  permissions(directory?: string): Promise<PermissionRequest[]> {
    return this.request<PermissionRequest[]>('GET', `/permission${q(directory)}`);
  }

  async replyPermission(
    requestID: string,
    reply: PermissionReply,
    directory?: string,
    message?: string,
  ): Promise<void> {
    await this.request<unknown>('POST', `/permission/${requestID}/reply${q(directory)}`, {
      reply,
      ...(message ? { message } : {}),
    });
  }

  diff(sessionID: string, directory?: string): Promise<FileDiff[]> {
    return this.request<FileDiff[]>('GET', `/session/${sessionID}/diff${q(directory)}`);
  }

  todo(sessionID: string, directory?: string): Promise<unknown> {
    return this.request<unknown>('GET', `/session/${sessionID}/todo${q(directory)}`);
  }

  async abort(sessionID: string, directory?: string): Promise<void> {
    await this.request<unknown>('POST', `/session/${sessionID}/abort${q(directory)}`);
  }

  async dispose(): Promise<void> {
    await this.request<unknown>('POST', '/global/dispose', undefined, 5000);
  }
}
