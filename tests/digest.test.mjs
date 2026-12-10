import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDigest } from '../dist/digest.js';

const base = {
  sessionID: 'ses_abcdefghijklmnop',
  state: 'busy',
  elapsedMs: 401_000,
  quietMs: 2_000,
  model: 'opencode/big-pickle',
  variant: 'default',
  tools: 11,
  lastTool: 'bash npm test',
  files: 2,
  additions: 38,
  deletions: 4,
  cost: 0,
  tokens: 9000,
  pendingPermission: null,
};

test('formats a busy session with time, tools and files', () => {
  const line = formatDigest(base);
  assert.match(line, /trabajando/);
  assert.match(line, /6m 41s/);
  assert.match(line, /11 herramienta/);
  assert.match(line, /bash npm test/);
  assert.match(line, /\+38\/-4/);
  assert.match(line, /\$0/);
});

test('a waiting session names the pending permission', () => {
  const line = formatDigest({
    ...base,
    state: 'waiting',
    pendingPermission: 'per_123',
  });
  assert.match(line, /ESPERANDO PERMISO/);
  assert.match(line, /per_123/);
});

test('a stalled session reports the silence, not progress', () => {
  const line = formatDigest({ ...base, state: 'stalled', quietMs: 600_000 });
  assert.match(line, /SIN RESPUESTA/);
  assert.match(line, /sin actividad hace 10m/);
});

test('an idle session says it finished', () => {
  assert.match(formatDigest({ ...base, state: 'idle' }), /terminada/);
});
