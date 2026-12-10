import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatContext, formatCost, formatVariants, renderTable } from '../dist/models.js';

test('formats context sizes', () => {
  assert.equal(formatContext(1048576), '1.0M');
  assert.equal(formatContext(4_194_304), '4.2M');
  assert.equal(formatContext(262144), '262k');
  assert.equal(formatContext(999), '999');
});

test('formats cost, keeping zero explicit as free', () => {
  assert.equal(formatCost(0), 'free');
  assert.equal(formatCost(0.15), '$0.15');
  assert.equal(formatCost(2), '$2');
});

test('shows a dash when a model has no effort presets', () => {
  assert.equal(formatVariants([]), '-');
  assert.equal(formatVariants(['low', 'high']), 'low,high');
});

test('renders a table with the default marker and the effort column', () => {
  const table = renderTable([
    {
      id: 'opencode/big-pickle',
      provider: 'opencode',
      model: 'big-pickle',
      name: 'Big Pickle',
      context: 200000,
      costInput: 0,
      costOutput: 0,
      variants: ['low', 'max'],
      reasoning: true,
      isDefault: true,
    },
  ]);

  assert.match(table, /PROVIDER\s+MODEL/);
  assert.match(table, /big-pickle \*/);
  assert.match(table, /free/);
  assert.match(table, /low,max/);
  assert.match(table, /provider default/);
});

test('reports an empty catalog instead of throwing', () => {
  assert.equal(renderTable([]), '(no models)');
});
