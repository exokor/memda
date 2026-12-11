// @test-inputs: ../lib/ws/lifecycle.js ../lib/ws-router.js ../server/parts/26-record-lifecycle.js
'use strict';

// The live-session count limit is gone, and this file used to pin the two
// surfaces of the refusal it produced:
//
// `lib/ws/lifecycle.js`
// `handleWake` answered a wake-cap refusal with a TYPED reply (`code:'live_session_cap'`,
// `liveCount`/`maxLiveSessions`, `blockers`, a human `error`).
// `server/parts/26-record-lifecycle.js` broadcast `session-wake-blocked` and stamped
// `session._wakeBlockedDetail` for that reply.
//
// Both are deleted -- nothing refuses a wake for count any more -- so what is pinned here now is the
// REMOVAL (the exports are gone) plus the reply every failed wake keeps: the shape, which
// carries `code`/`error` only when the restore side recorded a failure. The CLIENT half of the old
// contract stays on purpose (a newer hub page can still be talking to an older box): see
// tests/lifecycle-wake-blocked-card.test.js and tests/lifecycle-parked-failure-card.test.js.
//
// Both halves run with injected deps and no server boot.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');
const recordLifecycle = require('../server/parts/26-record-lifecycle');

const settle = () => new Promise(resolve => setImmediate(resolve));

// WsRouter rejects a duplicate type registration, so `register()` runs once per process while
// `configure()` runs per test (the same convention as tests/view-window-hidden.test.js).
let registered = false;
function ensureRegistered() {
  if (!registered) { lifecycle.register(); registered = true; }
}

function makeCtx(sessions, sent) {
  return {
    ws: { readyState: 1, clientId: 'c1' },
    getSession: id => sessions.get(String(id)) || null,
    send: raw => { sent.push(JSON.parse(raw)); },
  };
}

// The deps `handleWake` reads on its way to the reply under test; anything a case does not care
// about is a no-op, so each test names only what it is pinning.
function wakeDeps(overrides = {}) {
  return {
    sessionOwnerDecision: () => ({ ok: true }),
    ownerDecisionInvalidRequest: () => false,
    emitOwnerMismatchDiagnostic: () => {},
    wakeLifecycleSession: () => Promise.resolve(false),
    lifecycleClientKind: () => 'desktop',
    ...overrides,
  };
}

test('a failed wake with nothing recorded answers with the plain reply -- no cap code, no numbers', async () => {
  lifecycle.configure(wakeDeps());
  ensureRegistered();

  const sent = [];
  await dispatchWs(makeCtx(new Map([['s1', { id: 's1' }]]), sent), { type: 'wake', id: 's1' });
  await settle();

  assert.deepEqual(sent[0], { type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: true, status: 'pending' },
    'the pending ack is unchanged');
  assert.equal(JSON.stringify(sent[1]),
    JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed' }),
    'no code, no liveCount, no maxLiveSessions, no blockers, same key order');
});

test('a session carrying the old wake-blocked stamp is NOT special-cased any more', async () => {
  lifecycle.configure(wakeDeps());
  ensureRegistered();

  // Exactly the fields the deleted notice used to write. They must be inert now: nothing reads them.
  const session = {
    id: 's1',
    _wakeBlockedNoticeAt: Date.now(),
    _wakeBlockedDetail: { liveCount: 59, maxLiveSessions: 50, blockers: [{ reason: 'active-tab', count: 3 }] },
  };
  const sent = [];
  await dispatchWs(makeCtx(new Map([['s1', session]]), sent), { type: 'wake', id: 's1' });
  await settle();

  assert.equal(JSON.stringify(sent[1]),
    JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed' }),
    'the stored numbers never reach the wire');
});

test('is untouched: a recorded restore failure still rides the reply', async () => {
  lifecycle.configure(wakeDeps());
  ensureRegistered();

  const session = { id: 's1', _lastRestoreFailure: { code: 'context_unavailable', message: 'Could not prepare the session launch.' } };
  const sent = [];
  await dispatchWs(makeCtx(new Map([['s1', session]]), sent), { type: 'wake', id: 's1' });
  await settle();

  assert.deepEqual(sent[1], {
    type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed',
    code: 'context_unavailable', error: 'Could not prepare the session launch.',
  });
});

test('a wake that started, and a rejected wake, keep their own replies', async () => {
  lifecycle.configure(wakeDeps({ wakeLifecycleSession: () => Promise.resolve(true) }));
  ensureRegistered();
  const started = [];
  await dispatchWs(makeCtx(new Map([['s1', { id: 's1' }]]), started), { type: 'wake', id: 's1' });
  await settle();
  assert.equal(JSON.stringify(started[1]),
    JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: true, status: 'started' }));

  lifecycle.configure(wakeDeps({ wakeLifecycleSession: () => Promise.reject(new Error('boom')) }));
  const thrown = [];
  await dispatchWs(makeCtx(new Map([['s1', { id: 's1' }]]), thrown), { type: 'wake', id: 's1' });
  await settle();
  assert.equal(JSON.stringify(thrown[1]),
    JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed', error: 'boom' }));
});

test('the server-side wake-blocked surface is gone from the split part', () => {
  for (const name of ['_notifyLifecycleWakeBlocked', '_wakeBlockedDetail', '_wakeBlockedNoticeOwnsUi']) {
    assert.equal(name in recordLifecycle, false, `${name} must not be exported any more`);
  }
});
