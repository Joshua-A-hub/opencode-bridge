import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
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

export function repoRoot(dir: string): string | null {
  try {
    return git(dir, ['rev-parse', '--show-toplevel']).trim();
  } catch {
    return null;
  }
}

/**
 * Git resolves to the nearest enclosing repository, which may be far above the
 * delegated directory (a home directory that happens to be a repo is the usual
 * trap). Everything is scoped with a `.` pathspec and paths are made relative
 * to the delegated directory.
 */
function subtreePrefix(dir: string): string | null {
  const root = repoRoot(dir);
  if (!root) return null;
  const rel = relative(root, dir).replace(/\\/g, '/');
  return rel === '' ? null : rel.endsWith('/') ? rel : `${rel}/`;
}

function stripPrefix(rawPath: string, prefix: string | null): string {
  if (!prefix) return rawPath;
  return rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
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
  const prefix = subtreePrefix(dir);
  let out: string;
  try {
    // -uall expands untracked directories into files, otherwise a whole new
    // folder collapses into one entry and attribution loses detail.
    out = git(dir, ['status', '--porcelain', '--untracked-files=all', '--', '.']);
  } catch {
    return [];
  }
  return out
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => ({
      status: line.slice(0, 2).trim() || '??',
      path: stripPrefix(unquote(line.slice(3).trim()), prefix),
    }))
    .filter((entry) => entry.path.length > 0);
}

export interface NumStat {
  path: string;
  additions: number;
  deletions: number;
}

export function numStat(dir: string): Map<string, NumStat> {
  const prefix = subtreePrefix(dir);
  const map = new Map<string, NumStat>();
  let out: string;
  try {
    out = git(dir, ['diff', '--numstat', '--', '.']);
  } catch {
    return map;
  }
  for (const line of out.split('\n').filter(Boolean)) {
    const [added, removed, path] = line.split('\t');
    if (!path) continue;
    map.set(stripPrefix(path, prefix), {
      path: stripPrefix(path, prefix),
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

/**
 * Commit everything so the working tree is clean. Used by `delegate
 * --snapshot`: it gives a clean attribution baseline for `diff` and a
 * one-command rollback point if the session goes wrong.
 *
 * An explicit identity is passed so this works even when the repo has no
 * user.name/user.email configured.
 */
export function commitAll(dir: string, message: string): boolean {
  if (!isGitRepo(dir)) return false;
  try {
    git(dir, ['add', '-A']);
    git(dir, [
      '-c',
      'user.name=ocbridge',
      '-c',
      'user.email=ocbridge@localhost',
      'commit',
      '--no-verify',
      '-m',
      message,
    ]);
    return true;
  } catch {
    // Nothing staged, or no HEAD yet; either way there is nothing to snapshot.
    return false;
  }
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

function numStatSince(dir: string, sha: string): Map<string, NumStat> {
  const prefix = subtreePrefix(dir);
  const map = new Map<string, NumStat>();
  let out: string;
  try {
    out = git(dir, ['diff', sha, '--numstat', '--', '.']);
  } catch {
    return map;
  }
  for (const line of out.split('\n').filter(Boolean)) {
    const [added, removed, path] = line.split('\t');
    if (!path) continue;
    const rel = stripPrefix(path, prefix);
    map.set(rel, { path: rel, additions: Number(added) || 0, deletions: Number(removed) || 0 });
  }
  return map;
}

export function changesSinceBaseline(dir: string, baseline: GitBaseline | null): ChangedFile[] {
  const known = new Set(baseline?.dirty ?? []);
  const files = new Map<string, ChangedFile>();

  // Diff against the baseline commit, not just the working tree: a later
  // `delegate --snapshot` commits the previous session's work, and comparing
  // against the index alone would then report "no changes" for real edits.
  const tracked = baseline?.head ? numStatSince(dir, baseline.head) : numStat(dir);
  for (const [path, stat] of tracked) {
    files.set(path, {
      path,
      status: 'M',
      additions: stat.additions,
      deletions: stat.deletions,
      preexisting: known.has(path),
    });
  }

  // Untracked files never show up in a diff.
  for (const entry of statusEntries(dir)) {
    if (files.has(entry.path) || entry.status !== '??') continue;
    files.set(entry.path, {
      path: entry.path,
      status: '??',
      additions: 0,
      deletions: 0,
      preexisting: known.has(entry.path),
    });
  }

  return [...files.values()].sort(
    (a, b) => Number(a.preexisting) - Number(b.preexisting) || a.path.localeCompare(b.path),
  );
}
