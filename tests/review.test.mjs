import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideReview } from '../dist/review.js';

const round = (n, findings, signatures = []) => ({
  round: n,
  at: new Date().toISOString(),
  findings,
  signatures,
});

test('converges when a review finds nothing', () => {
  const decision = decideReview([], 1, 0, [], 2);
  assert.equal(decision.reason, 'converged');
  assert.equal(decision.shouldContinue, false);
});

test('continues while findings remain and budget is left', () => {
  const decision = decideReview([], 1, 3, ['a', 'b'], 2);
  assert.equal(decision.reason, 'continue');
  assert.equal(decision.shouldContinue, true);
});

test('stops at the round cap even with findings', () => {
  const decision = decideReview([round(1, 2)], 2, 1, ['c'], 2);
  assert.equal(decision.reason, 'max-rounds');
  assert.equal(decision.shouldContinue, false);
});

test('stops when a finding from the previous round comes back', () => {
  const previous = [round(1, 2, ['cube.js no valida size'])];
  const decision = decideReview(previous, 2, 1, ['Cube.js no valida size'], 5);
  assert.equal(decision.reason, 'repeated-findings');
  assert.equal(decision.repeated.length, 1);
});

test('signature comparison ignores case and surrounding spaces', () => {
  const previous = [round(1, 1, ['  Falta un test  '])];
  const decision = decideReview(previous, 2, 1, ['falta un test'], 5);
  assert.equal(decision.reason, 'repeated-findings');
});

test('a converged decision is not capped by the round budget', () => {
  const decision = decideReview([round(1, 1), round(2, 1)], 3, 0, [], 2);
  assert.equal(decision.reason, 'converged');
});
