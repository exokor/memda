// @test-inputs: ../lib/ws/lifecycle.js ../lib/ws-router.js ../server/parts/55-set-deferred.js ../lib/session-lifecycle.js
'use strict';

// The failed-wake reply.
//
// A wake whose deferred restore recorded a failure answers `ok:false,status:'failed'` with
//        `code`/`error` taken from that record (the code the client can act on, the sentence the user
//        reads), while a start and a failure with NO record keep today's reply byte-for-byte.
// The box writes exactly ONE `[restore] prepare-failed …` line per session per 60 s, the line
//        names the throw site + swallowed cause type and NEVER the error message, and the bookkeeping
//        map cannot grow past the sessions that failed inside the window.
//
// Both halves run with injected deps / a directly-driven helper and no server boot.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const lifecycle = require('../lib/ws/lifecycle');
const { dispatchWs } = require('../lib/ws-router');

const settle = () => new Promise(resolve => setImmediate(resolve));

// WsRouter rejects a duplicate type registration, so `register()` runs once per process (the same
// convention as tests/lifecycle-wake-refusal.test.js).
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

const PREPARE_FAILURE = Object.freeze({
  code: 'restore_prepare_failed',
  githubCode: 'context_unavailable',
  message: 'Could not prepare the session launch: Session context is unavailable.',
  at: 1700000000000,
});

async function wakeOnce(sessions, sent, msg = { type: 'wake', id: 's1' }) {
  await dispatchWs(makeCtx(sessions, sent), msg);
  await settle();
}

// ---------------------------------------------------------------------------------------------
// The refusal carries the recorded failure
// ---------------------------------------------------------------------------------------------

test('a refused wake answers with the session\'s recorded restore failure', async () => {
  lifecycle.configure(wakeDeps());
  ensureRegistered();

  const session = { id: 's1', _lastRestoreFailure: PREPARE_FAILURE };
  const sent = [];
  await wakeOnce(new Map([['s1', session]]), sent);

  assert.deepEqual(sent[0], { type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: true, status: 'pending' },
    'the pending ack is unchanged');
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], {
    type: 'session-lifecycle-result',
    action: 'wake',
    id: 's1',
    ok: false,
    status: 'failed',
    code: 'context_unavailable',
    error: 'Could not prepare the session launch: Session context is unavailable.',
  });
  assert.deepEqual(Object.keys(sent[1]), ['type', 'action', 'id', 'ok', 'status', 'code', 'error'],
    'the reply adds exactly code + error after the original five keys');
});

test('the reply prefers the GitHub code and falls back to the restore code', async () => {
  lifecycle.configure(wakeDeps());
  ensureRegistered();

  const sent = [];
  await wakeOnce(new Map([['s1', {
    id: 's1',
    _lastRestoreFailure: { code: 'prepare_deferred', githubCode: '', message: 'Could not prepare the session launch: lane paused.', at: 1 },
  }]]), sent);

  assert.equal(sent[1].code, 'prepare_deferred', 'an empty githubCode falls back to the restore code');
  assert.equal(sent[1].error, 'Could not prepare the session launch: lane paused.');
});

// ---------------------------------------------------------------------------------------------
// Everything else is unchanged
// ---------------------------------------------------------------------------------------------

test('a refusal with no recorded failure is the exact old reply', async () => {
  lifecycle.configure(wakeDeps());
  ensureRegistered();

  const sent = [];
  await wakeOnce(new Map([['s1', { id: 's1' }]]), sent);

  assert.equal(sent.length, 2);
  assert.equal(JSON.stringify(sent[1]),
    JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, status: 'failed' }),
    'no code, no error, same key order');
});

test('a session that started keeps its old reply even with a stale failure recorded', async () => {
  lifecycle.configure(wakeDeps({ wakeLifecycleSession: () => Promise.resolve(true) }));
  ensureRegistered();

  const sent = [];
  await wakeOnce(new Map([['s1', { id: 's1', _lastRestoreFailure: PREPARE_FAILURE }]]), sent);

  assert.equal(sent.length, 2);
  assert.equal(JSON.stringify(sent[1]),
    JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: true, status: 'started' }),
    'a start is never rewritten');
});

test('a session that vanished is refused before any failure can be read', async () => {
  lifecycle.configure(wakeDeps());
  ensureRegistered();

  const sent = [];
  await wakeOnce(new Map([['other', { id: 'other' }]]), sent);

  assert.equal(sent.length, 1, 'the unknown session is answered once, with no pending ack');
  assert.equal(JSON.stringify(sent[0]),
    JSON.stringify({ type: 'session-lifecycle-result', action: 'wake', id: 's1', ok: false, code: 'session_not_found' }));
});

// The former "the live_session_cap branch is untouched by a recorded failure" case is deleted
// with the branch itself: `handleWake` has no cap reply to prefer.
// The reply a failed wake produces is pinned above and by tests/lifecycle-wake-refusal.test.js.

// ---------------------------------------------------------------------------------------------
// The rate-limited prepare-failure log line
// ---------------------------------------------------------------------------------------------

describe('[restore] prepare-failed', () => {
  const setDeferred = require('../server/parts/55-set-deferred');

  // console.warn is the seam under test; capture and restore around every case.
  function captureWarnings(run) {
    const lines = [];
    const original = console.warn;
    console.warn = (...args) => { lines.push(args.join(' ')); };
    try {
      run();
    } finally {
      console.warn = original;
    }
    return lines;
  }

  function freshSession() {
    return { id: 's1' };
  }

  test('one line per session per 60 s, naming code/hint/causeType/source and no message text', () => {
    // A distinct id per case so the module-level map (one per process) cannot leak between tests.
    const secret = Object.assign(new Error('SECRET_MESSAGE /private/secret/path'), {
      code: 'context_unavailable',
      hint: 'setting_read',
      causeType: 'SQLITE_BUSY',
    });
    const session = { id: 'ac0c-1' };
    const lines = captureWarnings(() => {
      setDeferred._recordDeferredRestorePrepareFailure(session, 'ac0c-1', 'restore_prepare_failed', secret, 'auto-resume');
      setDeferred._recordDeferredRestorePrepareFailure(session, 'ac0c-1', 'restore_prepare_failed', secret, 'auto-resume');
      setDeferred._recordDeferredRestorePrepareFailure(session, 'ac0c-1', 'restore_prepare_failed', secret, 'auto-resume');
    });

    assert.equal(lines.length, 1, 'three failures inside the window produce exactly one line');
    assert.equal(lines[0],
      '[restore] prepare-failed id=ac0c-1 code=restore_prepare_failed hint=setting_read causeType=SQLITE_BUSY source=auto-resume');
    assert.doesNotMatch(lines[0], /SECRET_MESSAGE/, 'the error message is never logged');
    assert.doesNotMatch(lines[0], /private\/secret/, 'the error path is never logged');
    assert.doesNotMatch(lines[0], /\bat java|Error:/, 'no stack, no message');
  });

  test('a failure with no hint/causeType logs the fixed placeholders', () => {
    const session = { id: 'ac0c-2' };
    const lines = captureWarnings(() => {
      setDeferred._recordDeferredRestorePrepareFailure(session, 'ac0c-2', 'restore_prepare_failed', new Error('boom'), 'deferred-start');
    });
    assert.equal(lines.length, 1);
    assert.equal(lines[0],
      '[restore] prepare-failed id=ac0c-2 code=restore_prepare_failed hint=- causeType=- source=deferred-start');
  });

  test('the record rides the session (code, githubCode, sentence, timestamp) and never drops it', () => {
    const session = { id: 'ac0c-3' };
    const error = Object.assign(new Error('Session context is unavailable.'), { code: 'context_unavailable', hint: 'machine_id' });
    captureWarnings(() => {
      setDeferred._recordDeferredRestorePrepareFailure(session, 'ac0c-3', 'restore_prepare_failed', error, 'remote-activate');
    });
    assert.equal(session._lastRestoreFailure.code, 'restore_prepare_failed');
    assert.equal(session._lastRestoreFailure.githubCode, 'context_unavailable');
    assert.equal(session._lastRestoreFailure.message, 'Could not prepare the session launch: Session context is unavailable.');
    assert.ok(Number(session._lastRestoreFailure.at) > 0);
  });

  test('the sentence is bounded and never leaks a raw multiline stack', () => {
    const session = { id: 'ac0c-4' };
    const long = new Error('x'.repeat(400) + '\n    at nowhere');
    captureWarnings(() => {
      setDeferred._recordDeferredRestorePrepareFailure(session, 'ac0c-4', 'restore_prepare_failed', long, 'auto-resume');
    });
    const message = session._lastRestoreFailure.message;
    assert.ok(message.length <= 'Could not prepare the session launch: '.length + 160);
    assert.doesNotMatch(message, /at nowhere/);
  });

  test('the log bookkeeping map is pruned past the window and cannot grow without bound', () => {
    const log = setDeferred._restorePrepareFailureLoggedAt;
    assert.ok(log instanceof Map);
    // An entry that aged out is dropped by the next touch; one inside the window survives it.
    log.set('ac0c-5-stale', Date.now() - 61000);
    log.set('ac0c-5-fresh', Date.now() - 1000);
    captureWarnings(() => {
      setDeferred._recordDeferredRestorePrepareFailure({ id: 'ac0c-5' }, 'ac0c-5', 'restore_prepare_failed', new Error('boom'), 'auto-resume');
    });
    assert.equal(log.has('ac0c-5-stale'), false, 'an entry older than 60 s is pruned on the next touch');
    assert.equal(log.has('ac0c-5-fresh'), true, 'an entry inside the window is kept');
    assert.equal(log.has('ac0c-5'), true);
  });
});
