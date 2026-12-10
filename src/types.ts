/**
 * Wire types for the parts of the opencode HTTP API that we depend on.
 * Shapes verified against opencode 1.19.3 `/doc` (OpenAPI 3.1).
 */

export interface Health {
  healthy: boolean;
  version: string;
}

export interface ModelCost {
  input: number;
  output: number;
  cache?: { read: number; write: number };
}

export interface ModelCapabilities {
  reasoning?: boolean;
  toolcall?: boolean;
  attachment?: boolean;
  temperature?: boolean;
}

export interface ProviderModel {
  id: string;
  providerID: string;
  name: string;
  family?: string;
  status?: string;
  capabilities?: ModelCapabilities;
  cost?: ModelCost;
  limit?: { context: number; output: number };
  /** Reasoning-effort presets exposed by the provider (e.g. low/high/max). */
  variants?: Record<string, unknown>;
}

export interface Provider {
  id: string;
  name: string;
  models: Record<string, ProviderModel>;
}

export interface ProvidersResponse {
  providers: Provider[];
  /** providerID -> default modelID */
  default: Record<string, string>;
}

export interface Session {
  id: string;
  title?: string;
  parentID?: string;
  directory?: string;
  time?: { created: number; updated?: number };
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache?: { read: number; write: number };
}

/** Session as returned by `GET /session/{id}`, richer than the list entry. */
export interface SessionInfo extends Session {
  summary?: { additions: number; deletions: number; files: number };
  cost?: number;
  tokens?: TokenUsage;
  model?: { id: string; providerID: string; variant?: string };
  agent?: string;
  version?: string;
  permission?: PermissionRule[];
}

export interface TodoItem {
  id?: string;
  content?: string;
  status?: string;
  priority?: string;
}

export type PermissionAction = 'allow' | 'deny' | 'ask';

export interface PermissionRule {
  permission: string;
  pattern: string;
  action: PermissionAction;
}

export interface PermissionRequest {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always?: string[];
}

export type PermissionReply = 'once' | 'always' | 'reject';

export interface TextPartInput {
  type: 'text';
  text: string;
}

export type PromptPart = TextPartInput | Record<string, unknown>;

export interface PromptInput {
  parts: PromptPart[];
  model?: { providerID: string; modelID: string };
  agent?: string;
  /** Reasoning effort; must be one of the model's `variants` keys. */
  variant?: string;
  system?: string;
  noReply?: boolean;
}

export interface CreateSessionInput {
  title?: string;
  parentID?: string;
  agent?: string;
  model?: { id: string; providerID: string };
  permission?: PermissionRule[];
}

export interface FileDiff {
  file?: string;
  filename?: string;
  additions?: number;
  deletions?: number;
  status?: string;
  patch?: string;
  [key: string]: unknown;
}
