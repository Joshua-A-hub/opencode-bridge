import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDigestRows, summarizeDigests } from '../dist/digest.js';

function digest(id, state, extra = {}) {
  return {
    sessionID: id,
    state,
    elapsedMs: 60_000,
    quietMs: 1_000,
    model: 'opencode/big-pickle',
    variant: null,
    tools: 2,
    lastTool: null,
    files: 1,
    additions: 1,
    deletions: 0,
    cost: 0,
    tokens: 0,
    pendingPermission: null,
    ...extra,
  };
}

test('summarizes the state of every worker', () => {
  const summary = summarizeDigests([
    digest('ses_1', 'busy'),
    digest('ses_2', 'idle'),
    digest('ses_3', 'waiting', { pendingPermission: 'per_1' }),
    digest('ses_4', 'stalled'),
  ]);
  assert.equal(summary.total, 4);
  assert.equal(summary.busy, 1);
  assert.equal(summary.idle, 1);
  assert.equal(summary.waiting, 1);
  assert.equal(summary.stalled, 1);
  assert.equal(summary.files, 4);
});

test('renders one row per session, and titles replace the raw id', () => {
  const rows = formatDigestRows(
    [digest('ses_1', 'busy'), digest('ses_2', 'waiting', { pendingPermission: 'per_9' })],
    { ses_1: 'auth' },
  );
  const lines = rows.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? '', /auth/);
  assert.match(lines[1] ?? '', /per_9/);
});

test('a stalled row mentions the silence', () => {
  const rows = formatDigestRows([digest('ses_1', 'stalled', { quietMs: 600_000 })]);
  assert.match(rows, /quieto 10m/);
});

test('an empty list does not throw', () => {
  assert.equal(formatDigestRows([]), '(no sessions)');
});
