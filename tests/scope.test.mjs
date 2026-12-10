import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findOverlaps, matchesScope, normalizePath } from '../dist/scope.js';

test('normalizes windows separators and leading ./', () => {
  assert.equal(normalizePath('.\\src\\auth\\a.ts'), 'src/auth/a.ts');
  assert.equal(normalizePath('docs/'), 'docs');
});

test('a bare directory owns everything below it', () => {
  assert.equal(matchesScope('docs/a.md', ['docs']), true);
  assert.equal(matchesScope('docs/deep/b.md', ['docs']), true);
  assert.equal(matchesScope('src/a.md', ['docs']), false);
});

test('a prefix that only shares text is not a match', () => {
  assert.equal(matchesScope('docs2/a.md', ['docs']), false);
});

test('globs are evaluated relative to the repository root', () => {
  assert.equal(matchesScope('src/auth/login.ts', ['src/auth/**']), true);
  assert.equal(matchesScope('src/parser/x.ts', ['src/auth/**']), false);
  assert.equal(matchesScope('README.md', ['*.md']), true);
  assert.equal(matchesScope('docs/a.md', ['*.md']), false);
});

test('an empty scope means no restriction', () => {
  assert.equal(matchesScope('anything/at/all.ts', []), true);
});

test('windows-style paths match posix patterns', () => {
  assert.equal(matchesScope('src\\auth\\login.ts', ['src/auth/**']), true);
});

test('detects identical and nested scopes', () => {
  const overlaps = findOverlaps([
    { label: 'a', patterns: ['docs'] },
    { label: 'b', patterns: ['docs'] },
  ]);
  assert.equal(overlaps.length, 1);

  const nested = findOverlaps([
    { label: 'a', patterns: ['src'] },
    { label: 'b', patterns: ['src/auth'] },
  ]);
  assert.match(nested[0]?.reason ?? '', /nested/);
});

test('detects a glob that covers another scope', () => {
  const overlaps = findOverlaps([
    { label: 'a', patterns: ['src/**'] },
    { label: 'b', patterns: ['src/auth/login.ts'] },
  ]);
  assert.ok(overlaps.length >= 1);
});

test('disjoint scopes report no overlap', () => {
  const overlaps = findOverlaps([
    { label: 'a', patterns: ['src/auth/**'] },
    { label: 'b', patterns: ['src/parser/**'] },
    { label: 'c', patterns: ['docs'] },
  ]);
  assert.deepEqual(overlaps, []);
});
