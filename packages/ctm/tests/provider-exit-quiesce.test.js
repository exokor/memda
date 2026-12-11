'use strict';

// The single `_publishTerminalFinalIfMissing(runtime.session, null)` call (and its `[latest-
// answer] on-exit publish error` catch) from the codex-only branch of lib/session-create/
// response.js's on-exit `runAfterExitDrain` callback was deleted — nothing replaces it (no
// replacement sensor). The old code branched on `agentType !== 'codex'` to skip straight to
// `finishNormalExit()` for non-codex sessions, or ran the deleted publish (then
// `finishNormalExit()`) for codex ones; both branches always ran the two exit snapshots first
// (`_sendApprovalTransitionSnapshotBeforeExit` wrapping `_sendFinalCleanSnapshotBeforeExit`).
// With the publish gone, both branches collapse to the same body, so the `agentType` check
// itself was deleted as dead code.
//
// This suite proves the exit sequence still runs, in order, for BOTH a codex and a non-codex
// session: flushExitTailBuffers -> approval-transition snapshot -> final-clean snapshot ->
// finishNormalExit -- with no `_publishTerminalFinalIfMissing`/`[latest-answer]` step anywhere
// in between (the snapshot gate this change explicitly must not touch).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RESPONSE_PATH = path.join(__dirname, '..', 'lib', 'session-create', 'response.js');
const RESPONSE_SOURCE = fs.readFileSync(RESPONSE_PATH, 'utf8');

test('lib/session-create/response.js never references the deleted latest-answer publish', () => {
  assert.doesNotMatch(RESPONSE_SOURCE, /_publishTerminalFinalIfMissing/);
  assert.doesNotMatch(RESPONSE_SOURCE, /\[latest-answer\]/);
});

function sliceExitTail(source) {
  const start = source.indexOf('const finishNormalExit = () => {');
  assert.ok(start >= 0, 'anchor not found: const finishNormalExit = () => {');
  // The real body is followed by a stray `};` closing the outer `onPtyExit` arrow function
  // (whose opening `async ({ exitCode, signal }) => {` is deliberately NOT included in this
  // slice) -- stop right after the last real statement (`runAfterExitDrain(...)`'s closing
  // `});`), not at that stray brace, or the slice is unbalanced and fails to parse.
  const closeMarker = '\n    };\n\n  const startupCommit';
  const end = source.indexOf(closeMarker, start);
  assert.ok(end > start, `end anchor not found: ${JSON.stringify(closeMarker)}`);
  return source.slice(start, end);
}

// Runs the REAL exit-tail body (finishNormalExit + the runAfterExitDrain callback) in a vm
// sandbox, with every free variable it closes over stubbed to record call order. Proves actual
// execution order, not just a source-pin regex.
async function runExitSequence({ agentType, intentionalKill = false }) {
  const body = sliceExitTail(RESPONSE_SOURCE);
  const calls = [];
  let drainCallback = null;

  const runtime = {
    id: 'sess-1',
    session: { _intentionalKill: intentionalKill },
  };

  const sandbox = {
    runtime,
    agentType,
    exitCode: 0,
    signal: null,
    console: { error: () => {} },
    Promise,
    runAfterExitDrain: (cb) => { drainCallback = cb; },
    flushExitTailBuffers: () => { calls.push('flushExitTailBuffers'); },
    _sendApprovalTransitionSnapshotBeforeExit: (next) => {
      calls.push('approvalTransitionSnapshot');
      next();
    },
    _sendFinalCleanSnapshotBeforeExit: (next) => {
      calls.push('finalCleanSnapshot');
      next();
    },
    _retireStartupTaskBeforeExitAck: () => { calls.push('retireStartupTaskBeforeExitAck'); return Promise.resolve(); },
    _retireStartupTaskOnDbOwner: () => { calls.push('retireStartupTaskOnDbOwner'); return Promise.resolve(); },
    completeNormalExitCalled: false,
    module: { exports: {} },
  };
  // completeNormalExit is referenced by finishNormalExit but defined earlier in the real
  // function (outside this slice) -- stub it directly and record the call.
  sandbox.completeNormalExit = () => { calls.push('completeNormalExit'); };

  vm.createContext(sandbox);
  vm.runInContext(body, sandbox);
  assert.equal(typeof drainCallback, 'function', 'runAfterExitDrain must have been called with a callback');
  drainCallback();
  // finishNormalExit branches on runtime.session._intentionalKill: the intentional-kill path
  // defers completeNormalExit through a real Promise chain
  // (_retireStartupTaskBeforeExitAck(...).finally(completeNormalExit)); the default (this
  // suite's) path calls completeNormalExit() synchronously and fires
  // _retireStartupTaskOnDbOwner(...) unawaited in the background with its own .catch. Drain the
  // microtask queue before inspecting call order so that background promise settles too, not
  // because both branches resolve completeNormalExit through a promise -- only one does.
  await new Promise((resolve) => setImmediate(resolve));
  return calls;
}

test('codex session exit: snapshots run before finishNormalExit, no publish step', async () => {
  const calls = await runExitSequence({ agentType: 'codex' });
  assert.deepEqual(calls, [
    'flushExitTailBuffers',
    'approvalTransitionSnapshot',
    'finalCleanSnapshot',
    'retireStartupTaskOnDbOwner',
    'completeNormalExit',
  ]);
});

test('non-codex session exit: same snapshot sequence, no publish step', async () => {
  const calls = await runExitSequence({ agentType: 'claude' });
  assert.deepEqual(calls, [
    'flushExitTailBuffers',
    'approvalTransitionSnapshot',
    'finalCleanSnapshot',
    'retireStartupTaskOnDbOwner',
    'completeNormalExit',
  ]);
});

test('intentional-kill exit still runs both snapshots before the ack-gated finish', async () => {
  const calls = await runExitSequence({ agentType: 'codex', intentionalKill: true });
  assert.deepEqual(calls, [
    'flushExitTailBuffers',
    'approvalTransitionSnapshot',
    'finalCleanSnapshot',
    'retireStartupTaskBeforeExitAck',
    'completeNormalExit',
  ]);
});

// =============================================================================================
// A deferred exit-path teardown must act only on the session object it was
// scheduled for. Both branches run the REAL body in a vm sandbox with every free variable stubbed:
//  - normal exit (`retireExitedSession`, response.js:1231): fires 750 ms later; if the map entry for
//    the id was replaced by a successor first, no id-keyed cleanup may run and the destroy carries
//    `expectSession` = the object this exit captured.
//  - crash-defer (`runAfterExitDrain` callback, response.js:1182): same fence; the closure-local
//    writes to `runtime.session.*` still run, the id-keyed follow-ups do not.
// =============================================================================================

function sliceRetireExitedSession(source) {
  const start = source.indexOf('        const retireExitedSession = async () => {');
  assert.ok(start >= 0, 'anchor: const retireExitedSession = async () => {');
  const endMarker = '\n        };\n        scheduleExitedSessionRetire(retireExitedSession, setTimer);';
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, 'end anchor: retireExitedSession close');
  return source.slice(start, end + '\n        };'.length);
}

function sliceCrashDefer(source) {
  const anchor = "runtime.session._ptyExitLifecycle.stage = 'defer-finalizing';";
  const anchorIdx = source.indexOf(anchor);
  assert.ok(anchorIdx >= 0, 'anchor: defer-finalizing');
  const start = source.lastIndexOf('runAfterExitDrain(() => {', anchorIdx);
  assert.ok(start >= 0, 'anchor: runAfterExitDrain(() => { before defer-finalizing');
  const endMarker = "runtime.broadcastSessionList(true, { reason: 'session-crash-defer' });\n        });";
  const end = source.indexOf(endMarker, anchorIdx);
  assert.ok(end > start, 'end anchor: session-crash-defer broadcast close');
  return source.slice(start, end + endMarker.length);
}

const ID_R = 'sess-retire';

function runRetireExitedSession({ replaced }) {
  const calls = [];
  const A = { id: ID_R, clients: [], _claudeSessionId: '' };
  const B = { id: ID_R };
  const registry = new Map([[ID_R, replaced ? B : A]]);
  const runtime = {
    id: ID_R,
    session: A,
    sessionRegistry: registry,
    _destroySession: (id, reason, opts) => { calls.push(['_destroySession', { reason, expectSessionIsA: opts?.expectSession === A }]); return Promise.resolve(false); },
    broadcastSessionList: () => calls.push(['broadcastSessionList']),
  };
  const sandbox = {
    runtime,
    Promise,
    isWorkerSession: false,
    _clearApprovalTransitionSnapshotTimer: () => calls.push(['_clearApprovalTransitionSnapshotTimer']),
    _reportWorkerIpc: () => calls.push(['_reportWorkerIpc']),
    agentSessionKernel: { forgetSession: () => calls.push(['forgetSession']) },
    sessionDiagnostics: { clear: () => calls.push(['sessionDiagnostics.clear']) },
    _clearScrollbackOnDbOwner: () => { calls.push(['_clearScrollbackOnDbOwner']); return Promise.resolve(); },
    queueEngine: { onSessionExit: () => calls.push(['onSessionExit']) },
    cleanAutoApprovalBuffer: () => calls.push(['cleanAutoApprovalBuffer']),
    cleanIdleNotify: () => calls.push(['cleanIdleNotify']),
    statusHooks: { unregisterSession: () => calls.push(['unregisterSession']) },
    _sessionStream: null,
    requestTargetedConversationImport: () => Promise.resolve(),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${sliceRetireExitedSession(RESPONSE_SOURCE)}\n;globalThis.retireExitedSession = retireExitedSession;`, sandbox);
  return { calls, run: () => sandbox.retireExitedSession() };
}

const ID_KEYED_CLEANUPS = [
  'forgetSession', 'sessionDiagnostics.clear', '_clearScrollbackOnDbOwner',
  'onSessionExit', 'cleanAutoApprovalBuffer', 'cleanIdleNotify', 'unregisterSession',
  'broadcastSessionList',
];

test('normal-exit retire with a replaced map entry runs no id-keyed cleanup', async () => {
  const { calls, run } = runRetireExitedSession({ replaced: true });
  await run();
  const destroy = calls.find(([name]) => name === '_destroySession');
  assert.ok(destroy, 'the destroy still ran (it is the choke-point fence, not skipped here)');
  assert.equal(destroy[1].expectSessionIsA, true, 'the destroy carries the captured session as expectSession');
  for (const name of ID_KEYED_CLEANUPS) {
    assert.ok(!calls.some(([n]) => n === name), `superseded retire must not run ${name}`);
  }
  assert.ok(!calls.some(([n]) => n === '_reportWorkerIpc'), 'no destroy error report');
});

test('normal-exit retire with an intact map entry runs today\'s retire', async () => {
  const { calls, run } = runRetireExitedSession({ replaced: false });
  await run();
  const destroy = calls.find(([name]) => name === '_destroySession');
  assert.ok(destroy && destroy[1].expectSessionIsA === true, 'the destroy carries the captured session');
  for (const name of ID_KEYED_CLEANUPS) {
    assert.ok(calls.some(([n]) => n === name), `intact retire must still run ${name}`);
  }
});

function runCrashDefer({ replaced }) {
  const calls = [];
  const A = { id: ID_R, _ptyExitLifecycle: {} };
  const B = { id: ID_R };
  const registry = new Map([[ID_R, replaced ? B : A]]);
  const runtime = {
    id: ID_R,
    session: A,
    sessionRegistry: registry,
    _destroySession: (id, reason, opts) => { calls.push(['_destroySession', { reason, expectSessionIsA: opts?.expectSession === A }]); return Promise.resolve(false); },
    _markServerSessionTurnClosed: () => calls.push(['_markServerSessionTurnClosed']),
    _announceLiveDefer: () => calls.push(['_announceLiveDefer']),
    broadcastSessionList: () => calls.push(['broadcastSessionList']),
  };
  let drainCallback = null;
  const sandbox = {
    runtime,
    Promise,
    exitPersistence: { reason: 'abnormal-exit' },
    runAfterExitDrain: (cb) => { drainCallback = cb; },
    flushExitTailBuffers: () => calls.push(['flushExitTailBuffers']),
    _reportWorkerIpc: () => calls.push(['_reportWorkerIpc']),
    isSessionResumeBlocked: () => false,
    queueEngine: { onSessionExit: () => calls.push(['onSessionExit']) },
    cleanAutoApprovalBuffer: () => calls.push(['cleanAutoApprovalBuffer']),
    cleanIdleNotify: () => calls.push(['cleanIdleNotify']),
    statusHooks: { unregisterSession: () => calls.push(['unregisterSession']) },
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceCrashDefer(RESPONSE_SOURCE), sandbox);
  return { calls, run: async () => { assert.equal(typeof drainCallback, 'function', 'runAfterExitDrain got the defer callback'); drainCallback(); } };
}

test('crash-defer with a replaced map entry skips its id-keyed follow-ups', async () => {
  const { calls, run } = runCrashDefer({ replaced: true });
  await run();
  const destroy = calls.find(([name]) => name === '_destroySession');
  assert.ok(destroy && destroy[1].expectSessionIsA === true, 'the defer destroy carries the captured session');
  assert.ok(calls.some(([n]) => n === '_markServerSessionTurnClosed'), 'closure-local marking of the captured object still runs');
  for (const name of ['onSessionExit', 'cleanAutoApprovalBuffer', 'cleanIdleNotify', 'unregisterSession', '_announceLiveDefer', 'broadcastSessionList']) {
    assert.ok(!calls.some(([n]) => n === name), `superseded defer must not run ${name}`);
  }
});

test('crash-defer with an intact map entry runs today\'s defer', async () => {
  const { calls, run } = runCrashDefer({ replaced: false });
  await run();
  const destroy = calls.find(([name]) => name === '_destroySession');
  assert.ok(destroy && destroy[1].expectSessionIsA === true, 'the defer destroy carries the captured session');
  for (const name of ['onSessionExit', 'cleanAutoApprovalBuffer', 'cleanIdleNotify', 'unregisterSession', 'broadcastSessionList']) {
    assert.ok(calls.some(([n]) => n === name), `intact defer must still run ${name}`);
  }
});
