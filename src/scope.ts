import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from './runs.js';
import type { ChangedFile } from './git.js';

/**
 * Declared scope.
 *
 * Parallel workers are only safe when their file scopes are disjoint, and the
 * per-session diff is only meaningful when it is filtered to the files that
 * session owns. Both need the same matcher, so it lives here — pure and
 * testable.
 */

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i++;
        if (pattern[i + 1] === '/') i++;
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(char ?? '')) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return new RegExp(`^${out}$`);
}

/**
 * A pattern with no wildcard is a directory or file prefix ("docs" owns
 * "docs/a.md"); a pattern with wildcards is a glob relative to the repository
 * root. An empty scope means "no restriction".
 */
export function matchesScope(filePath: string, patterns: string[]): boolean {
  if (patterns.length === 0) return true;
  const path = normalizePath(filePath);

  return patterns.some((raw) => {
    const pattern = normalizePath(raw);
    if (!pattern) return false;
    if (!/[*?]/.test(pattern)) {
      return path === pattern || path.startsWith(`${pattern}/`);
    }
    return globToRegExp(pattern).test(path);
  });
}

export function filterByScope(files: ChangedFile[], patterns: string[]): ChangedFile[] {
  return files.filter((file) => matchesScope(file.path, patterns));
}

function scopeFile(sessionID: string): string {
  return join(runsDir(), `${sessionID}.scope.json`);
}

export function readScope(sessionID: string): string[] {
  const file = scopeFile(sessionID);
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
}

export function writeScope(sessionID: string, patterns: string[]): void {
  const clean = patterns.map((pattern) => pattern.trim()).filter(Boolean);
  if (clean.length === 0) return;
  writeFileSync(scopeFile(sessionID), JSON.stringify(clean, null, 2));
}

export interface ScopeOverlap {
  a: string;
  b: string;
  reason: string;
}

/**
 * Static overlap check for a fan-out plan. Patterns are compared literally:
 * identical patterns, a prefix of another, or a glob that covers a prefix.
 * It is deliberately conservative — a false positive only costs a merge of two
 * workers into one, a false negative costs lost work.
 */
export function findOverlaps(scopes: { label: string; patterns: string[] }[]): ScopeOverlap[] {
  const overlaps: ScopeOverlap[] = [];

  for (let i = 0; i < scopes.length; i++) {
    for (let j = i + 1; j < scopes.length; j++) {
      const a = scopes[i];
      const b = scopes[j];
      if (!a || !b) continue;

      for (const pa of a.patterns) {
        for (const pb of b.patterns) {
          const na = normalizePath(pa);
          const nb = normalizePath(pb);
          if (!na || !nb) continue;

          if (na === nb) {
            overlaps.push({ a: a.label, b: b.label, reason: `both declare ${na}` });
          } else if (na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`)) {
            overlaps.push({ a: a.label, b: b.label, reason: `nested: ${na} / ${nb}` });
          } else if (/[*?]/.test(na) && matchesScope(nb, [na])) {
            overlaps.push({ a: a.label, b: b.label, reason: `${na} covers ${nb}` });
          } else if (/[*?]/.test(nb) && matchesScope(na, [nb])) {
            overlaps.push({ a: a.label, b: b.label, reason: `${nb} covers ${na}` });
          }
        }
      }
    }
  }

  return overlaps;
}
