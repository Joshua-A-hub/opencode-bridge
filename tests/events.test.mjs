import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactEvent, formatEvent } from '../dist/events.js';

const SES = 'ses_test';

/** `/global/event` wraps everything in { directory, project, payload }. */
function globalEnvelope(type, properties = {}) {
  return { directory: 'C:/work', project: 'p', payload: { id: 'evt', type, properties } };
}

test('ignores the duplicated sync mirror', () => {
  assert.equal(compactEvent(globalEnvelope('sync', { syncEvent: {} }), SES), null);
});

test('ignores server noise', () => {
  assert.equal(compactEvent(globalEnvelope('server.heartbeat'), SES), null);
  assert.equal(compactEvent(globalEnvelope('server.connected'), SES), null);
});

test('ignores events from another session', () => {
  const raw = globalEnvelope('session.status', { sessionID: 'ses_other', status: { type: 'busy' } });
  assert.equal(compactEvent(raw, SES), null);
});

test('accepts the bare scoped envelope too', () => {
  const raw = { id: 'evt', type: 'session.idle', properties: { sessionID: SES } };
  assert.equal(compactEvent(raw, SES)?.type, 'idle');
});

test('maps session status', () => {
  const event = compactEvent(
    globalEnvelope('session.status', { sessionID: SES, status: { type: 'busy' } }),
    SES,
  );
  assert.equal(event?.type, 'status');
  assert.equal(event?.detail?.status, 'busy');
});

test('surfaces permission requests with their id', () => {
  const event = compactEvent(
    globalEnvelope('permission.asked', {
      sessionID: SES,
      id: 'per_1',
      permission: 'bash',
      patterns: ['echo hi'],
    }),
    SES,
  );
  assert.equal(event?.type, 'permission');
  assert.equal(event?.detail?.id, 'per_1');
  assert.equal(event?.detail?.permission, 'bash');
});

test('drops the running phase of a tool but keeps the terminal one', () => {
  const running = globalEnvelope('message.part.updated', {
    sessionID: SES,
    part: { type: 'tool', tool: 'write', state: { status: 'running' } },
  });
  assert.equal(compactEvent(running, SES), null);

  const done = globalEnvelope('message.part.updated', {
    sessionID: SES,
    part: { type: 'tool', tool: 'write', state: { status: 'completed', title: 'a.txt' } },
  });
  const event = compactEvent(done, SES);
  assert.equal(event?.type, 'tool');
  assert.equal(event?.detail?.tool, 'write');
});

test('keeps finished text and drops streaming deltas', () => {
  const delta = globalEnvelope('message.part.updated', {
    sessionID: SES,
    part: { type: 'text', text: 'Listo', time: { start: 1 } },
  });
  assert.equal(compactEvent(delta, SES), null);

  const final = globalEnvelope('message.part.updated', {
    sessionID: SES,
    part: { type: 'text', text: 'Listo.', time: { start: 1, end: 2 } },
  });
  assert.equal(compactEvent(final, SES)?.type, 'text');
});

test('reports cost from step-finish parts', () => {
  const raw = globalEnvelope('message.part.updated', {
    sessionID: SES,
    part: { type: 'step-finish', tokens: { total: 1234 }, cost: 0 },
  });
  const event = compactEvent(raw, SES);
  assert.equal(event?.type, 'cost');
  assert.equal(event?.detail?.tokens, 1234);
});

test('formats the waiting state with the permission id', () => {
  const line = formatEvent({
    at: '2026-01-01T00:00:00.000Z',
    type: 'waiting',
    detail: { id: 'per_9' },
  });
  assert.match(line, /WAITING/);
  assert.match(line, /per_9/);
  assert.match(line, /ocbridge approve/);
});
