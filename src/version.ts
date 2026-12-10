import { readFileSync } from 'node:fs';

/**
 * Single source of truth: the package manifest. `dist/version.js` resolves
 * `../package.json`, which is the package root both in development and once
 * published.
 */
function readVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();
