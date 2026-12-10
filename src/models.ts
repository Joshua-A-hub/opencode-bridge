import type { OcxClient } from './client.js';

export interface ModelRow {
  /** `provider/model`, the form the CLI and prompts accept. */
  id: string;
  provider: string;
  model: string;
  name: string;
  context: number;
  costInput: number;
  costOutput: number;
  /** Reasoning-effort presets accepted by the `variant` prompt field. */
  variants: string[];
  reasoning: boolean;
  isDefault: boolean;
}

/**
 * Normalize the provider catalog into flat rows.
 *
 * `/config/providers` already filters out providers without credentials, so
 * everything returned here is usable as-is.
 */
export async function listModels(client: OcxClient): Promise<ModelRow[]> {
  const catalog = await client.providers();
  const rows: ModelRow[] = [];

  for (const provider of catalog.providers ?? []) {
    const providerDefault = catalog.default?.[provider.id];
    for (const [modelID, model] of Object.entries(provider.models ?? {})) {
      rows.push({
        id: `${provider.id}/${modelID}`,
        provider: provider.id,
        model: modelID,
        name: model.name ?? modelID,
        context: model.limit?.context ?? 0,
        costInput: model.cost?.input ?? 0,
        costOutput: model.cost?.output ?? 0,
        variants: Object.keys(model.variants ?? {}),
        reasoning: Boolean(model.capabilities?.reasoning),
        isDefault: modelID === providerDefault,
      });
    }
  }

  return rows.sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );
}

export function formatContext(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

export function formatCost(value: number): string {
  if (!value) return 'free';
  return `$${value}`;
}

export function formatVariants(variants: string[]): string {
  return variants.length === 0 ? '-' : variants.join(',');
}

export interface TableOptions {
  /** Mark rows belonging to this provider with the default flag. */
  showIds?: boolean;
}

/** Fixed-width table; no dependency needed for something this small. */
export function renderTable(rows: ModelRow[], options: TableOptions = {}): string {
  if (rows.length === 0) return '(no models)';

  const headers = ['PROVIDER', 'MODEL', 'CTX', 'IN', 'OUT', 'EFFORT'];
  const body = rows.map((row) => [
    row.provider,
    `${row.model}${row.isDefault ? ' *' : ''}`,
    formatContext(row.context),
    formatCost(row.costInput),
    formatCost(row.costOutput),
    formatVariants(row.variants),
  ]);

  const widths = headers.map((header, i) =>
    Math.max(header.length, ...body.map((line) => (line[i] ?? '').length)),
  );

  const render = (cells: string[]): string =>
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd();

  const lines = [render(headers), ...body.map(render)];
  if (options.showIds !== false) {
    lines.push('');
    lines.push('* = provider default. Effort column lists accepted --variant values.');
  }
  return lines.join('\n');
}
