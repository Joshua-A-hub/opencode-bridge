import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureBaseline, changesSinceBaseline, commitAll } from '../dist/git.js';

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ocx-git-'));
  const run = (...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });

  run('init');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  run('add', '-A');
  run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init');
  return { dir, run };
}

test('attributes an edit that was committed after the baseline', () => {
  const { dir } = makeRepo();
  const baseline = captureBaseline(dir);

  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
  // A later `delegate --snapshot` commits it; the change must still be visible.
  assert.equal(commitAll(dir, 'snapshot'), true);

  const files = changesSinceBaseline(dir, baseline);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'a.txt');
  assert.ok(files[0].additions >= 1, 'should count the added line');
});

test('reports nothing when the tree has not changed', () => {
  const { dir } = makeRepo();
  const baseline = captureBaseline(dir);
  assert.deepEqual(changesSinceBaseline(dir, baseline), []);
});

test('includes untracked files, which no diff would show', () => {
  const { dir } = makeRepo();
  const baseline = captureBaseline(dir);

  writeFileSync(join(dir, 'nuevo.txt'), 'hola\n');

  const files = changesSinceBaseline(dir, baseline);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'nuevo.txt');
  assert.equal(files[0].status, '??');
  assert.equal(files[0].preexisting, false);
});

test('flags files that were already dirty when the task started', () => {
  const { dir } = makeRepo();
  writeFileSync(join(dir, 'a.txt'), 'sucio antes\n');
  const baseline = captureBaseline(dir);

  writeFileSync(join(dir, 'a.txt'), 'sucio antes\ny nuevo\n');

  const files = changesSinceBaseline(dir, baseline);
  assert.equal(files.length, 1);
  assert.equal(files[0].preexisting, true);
});
