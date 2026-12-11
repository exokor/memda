'use strict';

// The client half of the shared prerequisite. Pure reducer-store tests
// for public/js/core/session-status-store.js — no DOM/socket required. Mirrors
// tests/session-status-broadcast.test.js's server-side counterpart: this store only ever
// mirrors the server's projectSessionStatus() output, never re-derives phase/flags itself.

const assert = require('node:assert/strict');
const test = require('node:test');
const { createSessionStatusStore } = require('../public/js/core/session-status-store');

test('ingest stores the projected status and getStatus returns it', () => {
  const store = createSessionStatusStore();
  const changed = store.ingest({
    type: 'session-status', sessionId: 's1', phase: 'live', activeFlags: [], changedAt: 111,
  });
  assert.equal(changed, true);
  assert.deepEqual(store.getStatus('s1'), { phase: 'live', activeFlags: [], changedAt: 111 });
});

test('getStatus on an unknown session returns null (never throws, never guesses)', () => {
  const store = createSessionStatusStore();
  assert.equal(store.getStatus('nope'), null);
});

test('ingest ignores non-session-status messages and messages without a sessionId', () => {
  const store = createSessionStatusStore();
  assert.equal(store.ingest({ type: 'queue-state', sessionId: 's1', phase: 'live' }), false);
  assert.equal(store.ingest({ type: 'session-status', phase: 'live' }), false);
  assert.equal(store.ingest(null), false);
  assert.equal(store.size(), 0);
});

test('a duplicate push (same phase + same flags, any order) is a no-op and does not notify listeners', () => {
  const store = createSessionStatusStore();
  const seen = [];
  store.onChange((id, status) => seen.push({ id, status }));

  store.ingest({ type: 'session-status', sessionId: 's1', phase: 'live', activeFlags: ['waiting-approval', 'pressure-shed'], changedAt: 1 });
  assert.equal(seen.length, 1);

  const changed = store.ingest({ type: 'session-status', sessionId: 's1', phase: 'live', activeFlags: ['pressure-shed', 'waiting-approval'], changedAt: 2 });
  assert.equal(changed, false, 'reordered-but-identical flags must not count as a change');
  assert.equal(seen.length, 1, 'no-op ingest must not notify listeners');
});

test('a genuine phase or flag change notifies every listener with (sessionId, status, prevStatus)', () => {
  const store = createSessionStatusStore();
  const calls = [];
  store.onChange((id, status, prev) => calls.push({ id, status, prev }));

  store.ingest({ type: 'session-status', sessionId: 's1', phase: 'live', activeFlags: [], changedAt: 1 });
  store.ingest({ type: 'session-status', sessionId: 's1', phase: 'degraded', activeFlags: ['pressure-shed'], changedAt: 2 });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].status.phase, 'degraded');
  assert.deepEqual(calls[1].status.activeFlags, ['pressure-shed']);
  assert.equal(calls[1].prev.phase, 'live');
});

test('onChange returns an unsubscribe function; a throwing listener never blocks the others', () => {
  const store = createSessionStatusStore();
  const good = [];
  const unsubBad = store.onChange(() => { throw new Error('boom'); });
  store.onChange((id) => good.push(id));

  assert.doesNotThrow(() => {
    store.ingest({ type: 'session-status', sessionId: 's1', phase: 'live', activeFlags: [], changedAt: 1 });
  });
  assert.deepEqual(good, ['s1']);

  unsubBad();
  store.ingest({ type: 'session-status', sessionId: 's1', phase: 'degraded', activeFlags: [], changedAt: 2 });
  assert.deepEqual(good, ['s1', 's1']);
});

test('removeSession clears stored status; a later re-ingest of the same phase is treated as new (not a duplicate)', () => {
  const store = createSessionStatusStore();
  const seen = [];
  store.onChange((id, status) => seen.push(status.phase));

  store.ingest({ type: 'session-status', sessionId: 's1', phase: 'live', activeFlags: [], changedAt: 1 });
  assert.equal(store.removeSession('s1'), true);
  assert.equal(store.getStatus('s1'), null);

  store.ingest({ type: 'session-status', sessionId: 's1', phase: 'live', activeFlags: [], changedAt: 2 });
  assert.deepEqual(seen, ['live', 'live'], 'removed session must re-notify on re-ingest, not be silently deduped');
});

test('multiple sessions are tracked independently', () => {
  const store = createSessionStatusStore();
  store.ingest({ type: 'session-status', sessionId: 's1', phase: 'live', activeFlags: [], changedAt: 1 });
  store.ingest({ type: 'session-status', sessionId: 's2', phase: 'resuming', activeFlags: ['waiting-input'], changedAt: 2 });

  assert.equal(store.getStatus('s1').phase, 'live');
  assert.equal(store.getStatus('s2').phase, 'resuming');
  assert.equal(store.size(), 2);
});

test('status projection callback receives canonical changes and cannot break ingest', () => {
  const projected = [];
  const errors = [];
  const store = createSessionStatusStore({
    projectStatus(id, status, prev) {
      projected.push({ id, phase: status.phase, prev: prev?.phase || null });
      if (status.phase === 'degraded') throw new Error('renderer down');
    },
    onProjectionError: (error, context) => errors.push({ error, context }),
  });
  assert.equal(store.ingest({ type: 'session-status', sessionId: 's1', phase: 'live' }), true);
  assert.equal(store.ingest({ type: 'session-status', sessionId: 's1', phase: 'degraded' }), true);
  assert.deepEqual(projected, [
    { id: 's1', phase: 'live', prev: null },
    { id: 's1', phase: 'degraded', prev: 'live' },
  ]);
  assert.equal(errors[0].context.sessionId, 's1');
});
