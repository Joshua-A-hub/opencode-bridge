import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_PERMISSION, DEFAULTS, loadConfig } from '../dist/config.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'ocx-test-'));
}

function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

test('falls back to defaults when nothing is configured', () => {
  withEnv('OCX_PORT', undefined, () => {
    const cfg = loadConfig(tempDir());
    assert.equal(cfg.port, DEFAULTS.port);
    assert.equal(cfg.hostname, '127.0.0.1');
    assert.equal(cfg.password, undefined);
  });
});

test('reads .ocx.json from the working directory', () => {
  const dir = tempDir();
  writeFileSync(join(dir, '.ocx.json'), JSON.stringify({ port: 5000, defaultModel: 'a/b' }));

  withEnv('OCX_PORT', undefined, () => {
    const cfg = loadConfig(dir);
    assert.equal(cfg.port, 5000);
    assert.equal(cfg.defaultModel, 'a/b');
  });
});

test('precedence: flags > environment > file', () => {
  const dir = tempDir();
  writeFileSync(join(dir, '.ocx.json'), JSON.stringify({ port: 5000 }));

  withEnv('OCX_PORT', '6000', () => {
    assert.equal(loadConfig(dir).port, 6000);
    assert.equal(loadConfig(dir, { port: 7000 }).port, 7000);
  });
});

test('rejects an invalid port instead of silently using it', () => {
  withEnv('OCX_PORT', undefined, () => {
    assert.throws(() => loadConfig(tempDir(), { port: 99999 }), /Invalid port/);
    assert.throws(() => loadConfig(tempDir(), { port: 0 }), /Invalid port/);
  });
});

test('treats a password as optional', () => {
  withEnv('OPENCODE_SERVER_PASSWORD', undefined, () => {
    assert.equal(loadConfig(tempDir()).password, undefined);
    assert.equal(loadConfig(tempDir(), { password: 's3cret' }).password, 's3cret');
  });
});

test('the default ruleset gates shell but not edits', () => {
  const bash = DEFAULT_PERMISSION.filter((rule) => rule.permission === 'bash');
  assert.ok(bash.some((rule) => rule.action === 'ask'), 'shell must ask');

  const edits = DEFAULT_PERMISSION.filter((rule) => rule.permission === 'edit');
  assert.ok(edits.every((rule) => rule.action === 'allow'), 'edits may run unattended');
});
