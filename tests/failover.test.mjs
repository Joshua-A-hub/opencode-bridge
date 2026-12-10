import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MIN_CONTEXT_PREFERRED, orderCandidates, pickVariant } from '../dist/failover.js';

function row(id, context, costInput, costOutput, variants = []) {
  const [provider, model] = id.split('/');
  return {
    id,
    provider,
    model,
    name: id,
    context,
    costInput,
    costOutput,
    variants,
    reasoning: true,
    isDefault: false,
  };
}

const FREE_BIG = row('opencode/muse-ember-1.1-free', 1_048_576, 0, 0, ['high', 'max']);
const FREE_BIGGER = row('opencode/subq-savant-1.4-free', 4_194_304, 0, 0, ['low']);
const FREE_SMALL = row('opencode/big-pickle', 200_000, 0, 0, []);
const PAID = row('deepseek/deepseek-v4-pro', 1_048_576, 0.66, 1.98, ['high']);

test('prefers free models above the context floor, largest first', () => {
  const ordered = orderCandidates([FREE_SMALL, FREE_BIG, FREE_BIGGER, PAID]);
  assert.deepEqual(
    ordered.map((candidate) => candidate.id),
    ['opencode/subq-savant-1.4-free', 'opencode/muse-ember-1.1-free', 'opencode/big-pickle'],
  );
});

test('never offers a paid model, even with a huge context', () => {
  const ordered = orderCandidates([PAID, FREE_SMALL]);
  assert.ok(ordered.every((candidate) => !candidate.id.startsWith('deepseek/')));
});

test('smaller free models are the fallback, after the big ones', () => {
  const ordered = orderCandidates([FREE_SMALL, FREE_BIG]);
  assert.equal(ordered[0].id, 'opencode/muse-ember-1.1-free');
  assert.equal(ordered[1].id, 'opencode/big-pickle');
});

test('skips models that already failed in this session', () => {
  const ordered = orderCandidates([FREE_BIG, FREE_BIGGER], {
    exclude: new Set(['opencode/subq-savant-1.4-free']),
  });
  assert.deepEqual(ordered.map((candidate) => candidate.id), ['opencode/muse-ember-1.1-free']);
});

test('respects a custom context floor', () => {
  const ordered = orderCandidates([FREE_SMALL, FREE_BIG], { minContext: 500_000 });
  assert.equal(ordered[0].id, 'opencode/muse-ember-1.1-free');
  assert.equal(ordered[1].id, 'opencode/big-pickle');
  assert.equal(MIN_CONTEXT_PREFERRED, 1_048_576);
});

test('picks high effort when the model offers it', () => {
  assert.equal(pickVariant(['low', 'high', 'max']), 'high');
  assert.equal(pickVariant(['max']), 'max');
  assert.equal(pickVariant(['minimal', 'xhigh']), 'minimal');
  assert.equal(pickVariant([]), undefined);
});
