import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePlan } from '../dist/fanout.js';

const worker = (title, scope) => ({ title, order: `do ${title}`, scope });

test('accepts a plan with disjoint scopes', () => {
  const result = validatePlan([
    worker('auth', ['src/auth/**']),
    worker('parser', ['src/parser/**']),
    worker('docs', ['docs']),
  ]);
  assert.equal(result.ok, true);
});

test('rejects a plan with no workers', () => {
  const result = validatePlan([]);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.kind === 'empty'));
});

test('rejects more workers than the cap', () => {
  const workers = Array.from({ length: 5 }, (_, index) => worker(`w${index}`, [`src/w${index}/**`]));
  const result = validatePlan(workers, 4);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.kind === 'too-many'));
});

test('raises the cap only when told to', () => {
  const workers = Array.from({ length: 5 }, (_, index) => worker(`w${index}`, [`src/w${index}/**`]));
  assert.equal(validatePlan(workers, 6).ok, true);
});

test('rejects a worker without a scope: disjointness would be unprovable', () => {
  const result = validatePlan([worker('auth', ['src/auth/**']), { title: 'x', order: 'do x', scope: [] }]);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.kind === 'missing-scope'));
});

test('rejects a worker without an order', () => {
  const result = validatePlan([{ title: 'x', order: '   ', scope: ['docs'] }]);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.kind === 'missing-order'));
});

test('rejects overlapping scopes and names the pair', () => {
  const result = validatePlan([worker('auth', ['src/auth/**']), worker('all', ['src/**'])]);
  assert.equal(result.ok, false);
  const overlap = result.issues.find((issue) => issue.kind === 'overlap');
  assert.ok(overlap);
  assert.match(overlap.message, /auth/);
  assert.match(overlap.message, /all/);
});

test('nested scopes are rejected too', () => {
  const result = validatePlan([worker('src', ['src']), worker('auth', ['src/auth'])]);
  assert.equal(result.ok, false);
  assert.ok(result.overlaps.length >= 1);
});
