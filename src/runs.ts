import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CompactEvent } from './events.js';

/**
 * Run logs live outside the project on purpose: a delegation may target any
 * directory, and the orchestrator must be able to follow it from anywhere.
 */
export function runsDir(): string {
  const dir = join(homedir(), '.ocx', 'runs');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function runFile(sessionID: string): string {
  return join(runsDir(), `${sessionID}.ndjson`);
}

function cursorFile(sessionID: string): string {
  return join(runsDir(), `${sessionID}.cursor`);
}

export function appendEvent(sessionID: string, event: CompactEvent): void {
  appendFileSync(runFile(sessionID), JSON.stringify(event) + '\n');
}

export function readCursor(sessionID: string): number {
  const file = cursorFile(sessionID);
  if (!existsSync(file)) return 0;
  const value = Number(readFileSync(file, 'utf8').trim());
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function writeCursor(sessionID: string, line: number): void {
  writeFileSync(cursorFile(sessionID), String(line));
}

export interface ReadResult {
  events: CompactEvent[];
  /** Line count after reading; store this as the next cursor. */
  next: number;
  total: number;
}

/** Read events from `fromLine` onwards. Missing file means "nothing yet". */
export function readEvents(sessionID: string, fromLine = 0): ReadResult {
  const file = runFile(sessionID);
  if (!existsSync(file)) return { events: [], next: fromLine, total: 0 };

  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const slice = lines.slice(fromLine);

  const events: CompactEvent[] = [];
  for (const line of slice) {
    try {
      events.push(JSON.parse(line) as CompactEvent);
    } catch {
      /* skip a torn write */
    }
  }

  return { events, next: lines.length, total: lines.length };
}
