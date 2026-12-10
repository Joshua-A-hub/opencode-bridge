import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runsDir } from './runs.js';

/**
 * opencode's own `/session/{id}/diff` returned nothing even inside a git repo
 * where the file demonstrably changed. Rather than depend on an internal
 * snapshot mechanism that is not active by default, changes are attributed
 * with real git plus a baseline captured when the task is delegated.
 */
function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

export interface GitEntry {
  status: string;
  path: string;
}

export function isGitRepo(dir: string): boolean {
  try {
    return git(dir, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
}

export function headSha(dir: string): string | null {
  try {
    return git(dir, ['rev-parse', 'HEAD']).trim();
  } catch {
    return null;
  }
}

function unquote(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return raw;
}

export function statusEntries(dir: string): GitEntry[] {
  let out: string;
  try {
    out = git(dir, ['status', '--porcelain']);
  } catch {
    return [];
  }
  return out
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => ({
      status: line.slice(0, 2).trim() || '??',
      path: unquote(line.slice(3).trim()),
    }));
}

export interface NumStat {
  path: string;
  additions: number;
  deletions: number;
}

export function numStat(dir: string): Map<string, NumStat> {
  const map = new Map<string, NumStat>();
  let out: string;
  try {
    out = git(dir, ['diff', '--numstat']);
  } catch {
    return map;
  }
  for (const line of out.split('\n').filter(Boolean)) {
    const [added, removed, path] = line.split('\t');
    if (!path) continue;
    map.set(path, {
      path,
      additions: Number(added) || 0,
      deletions: Number(removed) || 0,
    });
  }
  return map;
}

export interface GitBaseline {
  at: string;
  isRepo: boolean;
  head: string | null;
  /** Paths that were already modified before the delegation started. */
  dirty: string[];
}

function baselineFile(sessionID: string): string {
  return join(runsDir(), `${sessionID}.baseline.json`);
}

export function captureBaseline(dir: string): GitBaseline {
  const isRepo = isGitRepo(dir);
  return {
    at: new Date().toISOString(),
    isRepo,
    head: isRepo ? headSha(dir) : null,
    dirty: isRepo ? statusEntries(dir).map((entry) => entry.path) : [],
  };
}

export function writeBaseline(sessionID: string, baseline: GitBaseline): void {
  writeFileSync(baselineFile(sessionID), JSON.stringify(baseline, null, 2));
}

export function readBaseline(sessionID: string): GitBaseline | null {
  const file = baselineFile(sessionID);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as GitBaseline;
  } catch {
    return null;
  }
}

export interface ChangedFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  /** It was already dirty when the task was delegated. */
  preexisting: boolean;
}

export function changesSinceBaseline(dir: string, baseline: GitBaseline | null): ChangedFile[] {
  const current = statusEntries(dir);
  const stats = numStat(dir);
  const known = new Set(baseline?.dirty ?? []);

  return current
    .map((entry) => {
      const stat = stats.get(entry.path);
      return {
        path: entry.path,
        status: entry.status,
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        preexisting: known.has(entry.path),
      };
    })
    .sort((a, b) => Number(a.preexisting) - Number(b.preexisting) || a.path.localeCompare(b.path));
}
