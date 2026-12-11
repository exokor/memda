'use strict';
// Deferred-restore skip reasons.
//
// Why this file exists: a batch of deferred sessions never woke and the lifecycle snapshot
// said only `wakeOutcomes: {}`. That is the DESIGNED result of every pre-gate bail --
// session._wakeStartedAt is stamped AFTER the owner-recovery fence, the backoff gate, the capacity
// gate and the activation gate, so none of those refusals could ever be counted. This change routes each
// one into three surfaces: wakeSkips[reason] (lifecycle snapshot), a per-session
// `deferred-restore-skip` diagnostic, and session._lastRestoreSkip -- which the pre-existing
// session-restore-deferred wire field now carries (fill the field, no new wire name).
//
// There are exactly TWO recorders, and the closure test below proves they are the only two:
//   * the funnel _setDeferredRestoreStarting(session, false, reason) for post-claim releases, and
//   * _noteWakeSkip(session, reason, detail, id) for every other bail (including the one funnel
//     call site reached BEFORE the claim, where the funnel is still a no-op).
//
// The hard rule here: every touched function returns exactly what it returned before. So
// this file pins RETURNS as well as reason tokens, and it drives the REAL extracted helpers
// (server.js is sliced the way the sibling restore suites slice it) rather than re-implementing
// their logic.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { WAKE_SKIP_REASONS } = require('../lib/session-lifecycle');
const { WAKE_SKIP_REASONS: VOCAB_MODULE } = require('../lib/wake-skip-reasons');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// The only modules allowed to name a reason token besides the server.js sites. Read from disk so
// the vocabulary test cannot drift from a hand-copied list.
const HELPER_LIBS = [
  'lib/restore-backoff-gate.js',
  'lib/restore-prepare-retry.js',
  'lib/restore-resume-batch.js',
  'lib/surviving-owner-bootstrap.js',
];
// lib/github-launch-context.js
// now owns the deferred restore's markSpawning guard (markDeferredRestoreSpawning), so the reason it
// hands to the caller's injected `setStarting` callback left server.js with that extraction. The
// literal is still a real site -- scan the module's own `setStarting('<token>')` call, or the token
// it names reads as an orphan with no site at all.
const INJECTED_START_LIBS = [
  'lib/github-launch-context.js',
];

function slice(name) {
  return extractFunctionSource(server, name, { sourcePath: SERVER_PATH }).text;
}

// server.js's own predicates are sliced into a bare context in several sibling suites. That is
// exactly why every call into a recorder sits inside `try {} catch { /* expected: ... */ }`: a
// ReferenceError for an absent singleton (or for the recorder itself) is the recorded disposition,
// never a crash.
function sandbox(source, deps, name) {
  const ctx = vm.createContext({ console, ...deps });
  vm.runInContext(source, ctx, { filename: `${name}.slice.js` });
  return ctx[name];
}

// ------------------------------------------------------------------ The server shape

// The recording spies re-create each row in THIS realm (`{ ...entry }`): a deepStrictEqual against a
// literal would otherwise fail on the vm context's Object.prototype, not on the content.
function loadFunnel({ skips = [], diagnostics = [] } = {}) {
  return sandbox(slice('_setDeferredRestoreStarting'), {
    _markHeartbeatDirty: () => {},
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail: { ...detail } }),
    _lifecycleDiagnostics: { recordWakeSkip: (entry) => skips.push({ ...entry }) },
    _lifecycleProvider: () => 'claude',
  }, '_setDeferredRestoreStarting');
}

test('a release with a reason records all three surfaces and keeps its transition semantics', () => {
  const skips = [];
  const diagnostics = [];
  const setter = loadFunnel({ skips, diagnostics });
  const session = { id: 'sid', _restoreStarting: true };
  assert.equal(setter(session, false, 'LaunchPlanStale'), true, 'a real transition still returns true');
  assert.equal(session._restoreStarting, false);
  assert.equal(session._lastRestoreSkip.reason, 'LaunchPlanStale');
  assert.equal(typeof session._lastRestoreSkip.at, 'number');
  assert.deepEqual(diagnostics, [{ id: 'sid', event: 'deferred-restore-skip', detail: { reason: 'LaunchPlanStale' } }]);
  assert.deepEqual(skips, [{ id: 'sid', provider: 'claude', reason: 'LaunchPlanStale' }]);
});

test('a redundant write records ONCE (transition-gated), and a claim records nothing', () => {
  const skips = [];
  const diagnostics = [];
  const setter = loadFunnel({ skips, diagnostics });
  const session = { id: 'sid', _restoreStarting: true };
  assert.equal(setter(session, false, 'McpWaitStale'), true);
  assert.equal(setter(session, false, 'McpWaitStale'), false, 'the same value twice is a no-op');
  assert.equal(setter(session, false, 'ResumeStormStale'), false, 'a DIFFERENT reason on the same value is still a no-op');
  assert.equal(skips.length, 1);
  assert.equal(diagnostics.length, 1);
  // Re-claim, then release for another reason: a second, genuine transition.
  assert.equal(setter(session, true, 'claim'), true, 'claiming records nothing (only a release is a skip)');
  assert.equal(session._lastRestoreSkip, null, 'the claim clears the skip latch');
  assert.equal(setter(session, false, 'SessionReplaced'), true);
  assert.deepEqual(skips.map((entry) => entry.reason), ['McpWaitStale', 'SessionReplaced']);
  assert.equal(session._lastRestoreSkip.reason, 'SessionReplaced');
  // A release with no reason, a re-claim of the value it already has, and a missing session: no rows.
  assert.equal(setter({ id: 'other', _restoreStarting: true }, false, ''), true);
  assert.equal(setter({ id: 'other', _restoreStarting: false }, false, 'LaunchPlanStale'), false);
  assert.equal(setter(null, false, 'LaunchPlanStale'), false);
  assert.equal(skips.length, 2);
  assert.equal(diagnostics.length, 2);
});

test('the funnel survives a bare slice with neither diagnostics singleton present', () => {
  // tests/deferred-restore-starting-push.test.js slices this exact function into a context holding
  // ONLY _markHeartbeatDirty. The recorded disposition is a silent no-op; the session-local record
  // and the return value are unaffected.
  const bare = sandbox(slice('_setDeferredRestoreStarting'), { _markHeartbeatDirty: () => {} }, '_setDeferredRestoreStarting');
  const session = { id: 'sid', _restoreStarting: true };
  assert.equal(bare(session, false, 'LaunchPlanStale'), true);
  assert.equal(session._lastRestoreSkip.reason, 'LaunchPlanStale');
});

test('sendDeferredRestoreStatus fills the existing reason field from the last skip', () => {
  const sent = [];
  const sender = sandbox(slice('sendDeferredRestoreStatus'), {
    _ensureScrollbackTailCache: () => {},
    sendCachedSnapshot: () => true,
    recordSessionDiagnostic: () => {},
    _wsSend: (ws, payload) => sent.push(JSON.parse(payload)),
  }, 'sendDeferredRestoreStatus');
  const ws = { readyState: 1 };
  const skipped = { id: 'sid', _lastRestoreSkip: { reason: 'LaunchPlanStale', at: 1 } };

  assert.equal(sender(ws, skipped, 'sid', 120, 30, 'restore', { starting: false }), true);
  assert.equal(sent.at(-1).type, 'session-restore-deferred');
  assert.equal(sent.at(-1).reason, 'LaunchPlanStale');

  // An explicit caller reason still wins, and a session that never skipped keeps the historical ''.
  sender(ws, skipped, 'sid', 120, 30, 'restore', { starting: false, reason: 'park' });
  assert.equal(sent.at(-1).reason, 'park');
  sender(ws, { id: 'sid' }, 'sid', 120, 30, 'restore', { starting: false });
  assert.equal(sent.at(-1).reason, '');
  assert.equal(sender(ws, null, 'sid', 120, 30, 'restore', {}), false, 'the guard is untouched');
});

// ------------------------------------------------------------------ The _noteWakeSkip recorder

function loadNote({ skips = [], diagnostics = [] } = {}) {
  return sandbox(slice('_noteWakeSkip'), {
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail: { ...detail } }),
    _lifecycleDiagnostics: { recordWakeSkip: (entry) => skips.push({ ...entry }) },
    _lifecycleProvider: () => 'claude',
  }, '_noteWakeSkip');
}

test('_noteWakeSkip records all three surfaces, and detail rides the diagnostic without clobbering reason', () => {
  const skips = [];
  const diagnostics = [];
  const note = loadNote({ skips, diagnostics });
  const session = { id: 'sid' };
  note(session, 'CodexLinkStale', { linkerReason: 'conflict' });
  assert.deepEqual(session._lastRestoreSkip.reason, 'CodexLinkStale');
  assert.equal(typeof session._lastRestoreSkip.at, 'number');
  assert.deepEqual(diagnostics, [{ id: 'sid', event: 'deferred-restore-skip', detail: { reason: 'CodexLinkStale', linkerReason: 'conflict' } }]);
  assert.deepEqual(skips, [{ id: 'sid', provider: 'claude', reason: 'CodexLinkStale' }]);
  // An explicit id wins over the session id; an empty reason is a no-op on every surface.
  skips.length = 0; diagnostics.length = 0;
  note(session, 'GateBusy', {}, 'explicit');
  assert.deepEqual(skips, [{ id: 'explicit', provider: 'claude', reason: 'GateBusy' }]);
  skips.length = 0; diagnostics.length = 0;
  note(session, '');
  assert.deepEqual(skips, []);
  assert.deepEqual(diagnostics, []);
});

test('the per-session latch records ONCE per (session, reason) episode, and a new reason re-arms it', () => {
  const skips = [];
  const diagnostics = [];
  const note = loadNote({ skips, diagnostics });
  const session = { id: 'sid' };
  note(session, 'AutoStartNotAttach', { autostartBlock: 'background-client' });
  note(session, 'AutoStartNotAttach', { autostartBlock: 'background-client' });
  note(session, 'AutoStartNotAttach', { autostartBlock: 'background-client' });
  assert.equal(skips.length, 1, 'a background-client storm is one record per episode');
  assert.equal(diagnostics.length, 1);
  note(session, 'ResumeBlocked');
  assert.equal(skips.length, 2, 'a different reason is a different episode');
  assert.equal(skips.at(-1).reason, 'ResumeBlocked');
  // The funnel claim clears the latch, so the next episode records again.
  session._lastRestoreSkip = null;
  note(session, 'AutoStartNotAttach');
  assert.equal(skips.length, 3);
});

test('a null session records the counter (and the diag only when an id exists) and never throws', () => {
  const skips = [];
  const diagnostics = [];
  const note = loadNote({ skips, diagnostics });
  assert.equal(note(null, 'DrainPaused', {}, ''), undefined, 'the drain-wide pause names no session');
  assert.deepEqual(skips, [{ id: '', provider: 'claude', reason: 'DrainPaused' }]);
  assert.deepEqual(diagnostics, [], 'no per-session diagnostic without an id');
  note(undefined, 'OwnerRecoveryFence', {}, 'sess-9');
  assert.deepEqual(skips.at(-1), { id: 'sess-9', provider: 'claude', reason: 'OwnerRecoveryFence' });
  assert.deepEqual(diagnostics, [{ id: 'sess-9', event: 'deferred-restore-skip', detail: { reason: 'OwnerRecoveryFence' } }]);
});

test('_noteWakeSkip survives a bare slice with no singletons at all', () => {
  const bare = sandbox(slice('_noteWakeSkip'), {}, '_noteWakeSkip');
  const session = { id: 'sid' };
  assert.doesNotThrow(() => bare(session, 'GateBusy'));
  assert.equal(session._lastRestoreSkip.reason, 'GateBusy', 'the session-local surface needs no singleton');
  assert.doesNotThrow(() => bare(null, 'DrainPaused'));
});

// ------------------------------------------------------------------ Backoff gate

const { createAwaitRestoreBackoffOutsideGate } = require('../lib/restore-backoff-gate');

test('a task with no session_id reports BackoffTaskMissingSessionId and still returns false', async () => {
  const skips = [];
  const diagnostics = [];
  const session = { id: 's1', _restoreDeferred: true, _restoreTask: {} };
  const gate = createAwaitRestoreBackoffOutsideGate({
    enabled: true,
    restoreBackoff: { shouldAttempt: () => ({ allow: true }), peek: () => ({ count: 0 }) },
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }),
    getSession: () => session, maxCooldownMs: 10, now: () => 1,
    onSkip: (...args) => skips.push(args),
  });
  assert.equal(await gate(session, { source: 'attach' }), false, 'return value unchanged');
  assert.deepEqual(skips, [['BackoffTaskMissingSessionId', undefined, session]]);
  assert.deepEqual(diagnostics, [], 'pre-existing diagnostic behavior untouched');
});

test('a session that lost its deferred flag during the cooldown reports BackoffSessionReplaced', async () => {
  const skips = [];
  const diagnostics = [];
  const session = { id: 's1', _restoreDeferred: true, _restoreTask: { session_id: 's1' } };
  const replaced = { id: 's1', _restoreDeferred: false };
  const gate = createAwaitRestoreBackoffOutsideGate({
    enabled: true,
    restoreBackoff: {
      shouldAttempt: () => ({ allow: false, retryAfterMs: 5, reason: 'cooldown' }),
      peek: () => ({ count: 1 }),
    },
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }),
    getSession: () => replaced, maxCooldownMs: 10, now: () => 1,
    setTimer: (fn) => { fn(); return { unref() {} }; },
    onSkip: (...args) => skips.push(args),
  });
  assert.equal(await gate(session, { source: 'attach' }), false, 'return value unchanged');
  assert.deepEqual(skips, [['BackoffSessionReplaced', 's1', session]]);
  assert.equal(diagnostics.length, 1, 'the pre-existing restore-backoff-wait row is untouched');
  assert.equal(diagnostics[0].event, 'restore-backoff-wait');
});

test('a surviving session that is still deferred returns true after the wait, recording nothing', async () => {
  const skips = [];
  const session = { id: 's1', _restoreDeferred: true, _restoreTask: { session_id: 's1' } };
  const gate = createAwaitRestoreBackoffOutsideGate({
    enabled: true,
    restoreBackoff: { shouldAttempt: () => ({ allow: false, retryAfterMs: 5, reason: 'cooldown' }), peek: () => ({ count: 1 }) },
    recordSessionDiagnostic: () => {}, getSession: () => session, maxCooldownMs: 10, now: () => 1,
    setTimer: (fn) => { fn(); return { unref() {} }; },
    onSkip: (...args) => skips.push(args),
  });
  assert.equal(await gate(session, { source: 'attach' }), true);
  assert.deepEqual(skips, []);
});

test('the allowed paths report nothing and still return true', async () => {
  const skips = [];
  const session = { id: 's1', _restoreDeferred: true, _restoreTask: { session_id: 's1' } };
  const allowed = createAwaitRestoreBackoffOutsideGate({
    enabled: true,
    restoreBackoff: { shouldAttempt: () => ({ allow: true }), peek: () => ({ count: 0 }) },
    recordSessionDiagnostic: () => {}, getSession: () => session, maxCooldownMs: 10,
    onSkip: (...args) => skips.push(args),
  });
  assert.equal(await allowed(session, { source: 'attach' }), true);
  const disabled = createAwaitRestoreBackoffOutsideGate({
    enabled: false, restoreBackoff: {}, recordSessionDiagnostic: () => {}, getSession: () => null,
    maxCooldownMs: 1, onSkip: (...args) => skips.push(args),
  });
  assert.equal(await disabled({ id: 'x' }, {}), true, 'disabled backoff is still an unconditional allow');
  assert.deepEqual(skips, []);
});

// ------------------------------------------------------------------ prepare/retry seam

const { createScheduleDeferredRestoreStart, scheduleDeferredRestoreRetry } = require('../lib/restore-prepare-retry');

test('scheduleDeferredRestoreStart reports RetryNotDeferred and still returns false', () => {
  const skips = [];
  const start = createScheduleDeferredRestoreStart({
    getSession: () => null, startDeferredRestoreSession: () => {}, onSkip: (...args) => skips.push(args),
  });
  const session = { id: 's1', _restoreDeferred: false };
  assert.equal(start(session, {}), false);
  assert.deepEqual(skips, [['RetryNotDeferred', 's1', session]]);
  assert.equal(start(null, {}), false, 'a missing session is still a false, not a throw');
});

test('RetryAlreadyStarting is a success-shaped bail -- it STILL RETURNS TRUE', () => {
  const skips = [];
  const start = createScheduleDeferredRestoreStart({
    getSession: () => null, startDeferredRestoreSession: () => {}, onSkip: (...args) => skips.push(args),
  });
  const starting = { id: 's1', _restoreDeferred: true, _restoreStarting: true };
  assert.equal(start(starting, {}), true, 'an in-flight attempt is not a skip of the session');
  const armed = { id: 's2', _restoreDeferred: true, _restoreStartTimer: { unref() {} } };
  assert.equal(start(armed, {}), true, 'an already-armed timer keeps its true return');
  assert.deepEqual(skips.map(([reason]) => reason), ['RetryAlreadyStarting', 'RetryAlreadyStarting']);
  assert.equal(typeof starting._deferredInputGeneration, 'number', 'the generation stamp still happens before the bail');
});

test('scheduleDeferredRestoreRetry reports its two bails and keeps every return value', () => {
  const skips = [];
  const timers = [];
  const started = [];
  const sessions = new Map();
  const deps = {
    getSession: (id) => sessions.get(id),
    recordSessionDiagnostic: () => {},
    scheduleStart: (session, opts) => started.push([session.id, opts.source]),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    clearTimer: () => {},
    jitterMs: () => 0,
    onSkip: (...args) => skips.push(args),
  };
  assert.equal(scheduleDeferredRestoreRetry(null, {}, deps), false);
  assert.equal(scheduleDeferredRestoreRetry({ id: 'a', _restoreDeferred: true, _closing: true }, {}, deps), false);
  assert.equal(scheduleDeferredRestoreRetry({ id: 'b', _restoreDeferred: true, _exited: true }, {}, deps), false);
  assert.equal(
    scheduleDeferredRestoreRetry({ id: 'c', _restoreDeferred: true, clients: [] }, { opts: { source: 'auto-resume' } }, deps),
    false,
    'no open client + a background origin was already a refusal',
  );
  assert.equal(
    scheduleDeferredRestoreRetry({ id: 'd', _restoreDeferred: true, clients: [] }, { opts: { source: 'prewarm' } }, deps),
    false,
  );
  assert.deepEqual(
    skips.map(([reason]) => reason),
    ['RetryNotDeferred', 'RetryNotDeferred', 'RetryNotDeferred', 'RetryNoClients', 'RetryNoClients'],
  );
  assert.deepEqual(timers, [], 'none of the bails armed a timer');

  // A live client arms the timer and returns true; the fire-time guard is idempotence, not a skip.
  const live = { id: 'e', _restoreDeferred: true, clients: [{ readyState: 1 }] };
  sessions.set('e', live);
  assert.equal(scheduleDeferredRestoreRetry(live, { opts: { source: 'attach' }, attempt: 2 }, deps), true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1500, 'the 1500 ms floor is unchanged');
  assert.equal(skips.length, 5, 'arming records no skip');
  timers[0].fn();
  assert.deepEqual(started, [['e', 'prepare-retry']]);
  assert.equal(skips.length, 5, 'the fire-time guard records nothing');

  // The guard also stays silent when the session is already starting or gone.
  live._restoreStarting = true;
  assert.equal(scheduleDeferredRestoreRetry(live, { opts: { source: 'attach' } }, deps), true);
  timers.at(-1).fn();
  assert.deepEqual(started, [['e', 'prepare-retry']]);
  assert.equal(skips.length, 5);
});

// ------------------------------------------------------------------ The drain seam

const { drainDeferredInBatches } = require('../lib/restore-resume-batch');

function createDrain({ ids, sessions, startSession, isDrainPaused, batchSize = 2, onError }) {
  const gaps = [];
  const skips = [];
  let pending = null;
  let completed = 0;
  drainDeferredInBatches({
    ids,
    batchSize,
    batchBudgetMs: 0,
    now: () => 0,
    getSession: (id) => sessions.get(id),
    canResume: (session) => !!session,
    startSession,
    onError,
    broadcast: () => {},
    scheduleGap: (fn, meta) => { gaps.push(meta); pending = fn; },
    onComplete: () => { completed += 1; },
    isDrainPaused,
    onSkip: (reason, id, session) => skips.push([reason, id, session]),
  });
  return {
    gaps,
    skips,
    completedCount: () => completed,
    pending: () => !!pending,
    async step(count = 1) {
      for (let i = 0; i < count && pending; i += 1) { const fn = pending; pending = null; await fn(); }
    },
  };
}

test('a refused-but-resumable start is COUNTED as a requeue, never capped or dropped', async () => {
  const sessions = new Map([['a', { id: 'a' }]]);
  let attempts = 0;
  const drain = createDrain({
    ids: ['a'], sessions, startSession: async () => { attempts += 1; return attempts >= 3; },
  });
  await drain.step(10);
  assert.equal(attempts, 3, 'the id is re-attempted until it starts -- no cap is added');
  assert.equal(drain.gaps.at(-1).requeues, 2, 'each refused-but-resumable start is counted');
  assert.equal(drain.completedCount(), 1, 'the drain still completes exactly once');
  assert.deepEqual(drain.skips, [], 'a requeue is mechanics, not a skip reason');
});

test('the requeue counter rides every gap phase as plain number metadata', async () => {
  const sessions = new Map([['a', { id: 'a' }]]);
  const drain = createDrain({ ids: ['a'], sessions, startSession: async () => true });
  assert.equal(drain.gaps[0].phase, 'initial');
  assert.equal(drain.gaps[0].requeues, 0, 'the initial gap carries the counter too');
  assert.equal(drain.gaps[0].remaining, 1);
  await drain.step(1);
  assert.equal(drain.gaps.at(-1).phase, 'batch');
  assert.equal(drain.gaps.at(-1).requeues, 0);
  for (const gap of drain.gaps) {
    assert.equal(typeof gap.requeues, 'number');
    assert.equal(WAKE_SKIP_REASONS.includes(gap.requeues), false, 'requeues is a number, never a vocabulary token');
  }
});

test('a long pause reports DrainPaused ONCE, and once per pause transition', async () => {
  const sessions = new Map([['a', { id: 'a' }], ['b', { id: 'b' }], ['c', { id: 'c' }]]);
  let paused = true;
  const drain = createDrain({
    ids: ['a', 'b', 'c'], sessions, batchSize: 1,
    startSession: async () => true, isDrainPaused: () => paused,
  });
  await drain.step(3);
  assert.equal(drain.gaps.length, 4, 'initial + three paused ticks');
  assert.equal(drain.gaps[0].phase, 'initial');
  assert.ok(drain.gaps.slice(1).every((gap) => gap.phase === 'paused'));
  assert.equal(drain.gaps.at(-1).remaining, 3, 'a paused tick perturbs neither ids nor order nor counts');
  assert.deepEqual(drain.skips.map(([reason]) => reason), ['DrainPaused'], 'one report for the whole pause');

  paused = false;
  await drain.step(1);
  assert.deepEqual(drain.skips.map(([reason]) => reason), ['DrainPaused'], 'resuming resets the latch silently');

  paused = true;
  await drain.step(2);
  assert.deepEqual(drain.skips.map(([reason]) => reason), ['DrainPaused', 'DrainPaused'], 'a second pause is a second transition');
  assert.deepEqual(drain.skips[0], ['DrainPaused', '', null], 'a drain-wide pause names no session (it is not one)');
  assert.equal(drain.completedCount(), 0);
});

test('a normal drain never reports a skip and still broadcasts once per resumed batch', async () => {
  const sessions = new Map([['a', { id: 'a' }], ['b', { id: 'b' }]]);
  const broadcasts = [];
  const skips = [];
  let pending = null;
  let completed = 0;
  drainDeferredInBatches({
    ids: ['a', 'b'], batchSize: 2, batchBudgetMs: 0, now: () => 0,
    getSession: (id) => sessions.get(id), canResume: (session) => !!session,
    startSession: async () => true, broadcast: () => broadcasts.push(1),
    scheduleGap: (fn) => { pending = fn; }, onComplete: () => { completed += 1; },
    onSkip: (...args) => skips.push(args),
  });
  while (pending) { const fn = pending; pending = null; await fn(); }
  assert.deepEqual(broadcasts, [1], 'one coalesced broadcast for the batch');
  assert.equal(completed, 1);
  assert.deepEqual(skips, []);
});

// ------------------------------------------------------------------ owner-recovery fence

const { createSurvivingOwnerBootstrap } = require('../lib/surviving-owner-bootstrap');

test('admissionResult takes (id, task), reports OwnerRecoveryFence, verdict unchanged', async () => {
  const skips = [];
  const bootstrap = createSurvivingOwnerBootstrap({
    dataDir: path.join(__dirname, '.nonexistent-recovery-data-dir'),
    log: () => {},
    onSkip: (...args) => skips.push(args),
  });
  // Until the pending-operation read settles, the fence is armed and protects everything.
  const verdict = bootstrap.admissionResult('sess-1', { session_id: 'sess-1' });
  assert.equal(verdict.ok, false, 'the fence verdict itself is unchanged');
  assert.equal(verdict.code, 'owner_recovery_pending');
  assert.equal(verdict.status, 'blocked');
  assert.equal(verdict.retryable, true);
  assert.deepEqual(Object.keys(verdict).sort(), ['code', 'message', 'ok', 'reason', 'retryable', 'status']);
  assert.deepEqual(skips, [['OwnerRecoveryFence', 'sess-1', null]]);

  await bootstrap.ready;
  assert.equal(bootstrap.admissionResult('sess-1', { session_id: 'sess-1' }), null, 'an empty operation dir means the fence is absent');
  assert.equal(skips.length, 1, 'a passing fence reports nothing');
});

test('the task fallback still names a session when only the task is passed', () => {
  const skips = [];
  const bootstrap = createSurvivingOwnerBootstrap({
    dataDir: path.join(__dirname, '.nonexistent-recovery-data-dir'),
    log: () => {},
    onSkip: (...args) => skips.push(args),
  });
  assert.equal(bootstrap.admissionResult(undefined, { session_id: 'from-task' }).ok, false);
  assert.equal(bootstrap.admissionResult('', undefined).ok, false, 'no id at all is still a blocked verdict, just an empty diagnostic id');
  assert.deepEqual(skips.map(([reason, id]) => [reason, id]), [
    ['OwnerRecoveryFence', 'from-task'],
    ['OwnerRecoveryFence', ''],
  ]);
});

// ------------------------------------------------------------------ server.js site pins

test('the accounting-only edits are structural pins on real bytes', () => {
  const funnel = slice('_setDeferredRestoreStarting');
  assert.match(funnel, /if \(!session\) return false;/);
  assert.match(funnel, /if \(session\._restoreStarting === next\) return false;/);
  assert.match(funnel, /if \(next\) session\._lastRestoreSkip = null;/);
  assert.match(funnel, /_markHeartbeatDirty\(session\);\n  return true;\n\}/);

  const attempt = slice('_startDeferredRestoreSessionAttempt');
  // recordPrewarm(gate-busy) now fires ONLY for a real prewarm; the non-prewarm case
  // records GateBusy. Exactly one occurrence, and it sits behind the `if (prewarm)` guard.
  assert.equal((attempt.match(/recordPrewarm\(\{ id, outcome: 'skipped', reason: 'gate-busy' \}\)/g) || []).length, 1);
  assert.ok(attempt.includes("if (prewarm) _lifecycleDiagnostics.recordPrewarm({ id, outcome: 'skipped', reason: 'gate-busy' });"));
  assert.ok(attempt.includes("_noteWakeSkip(session, 'GateBusy'"));
  // Both capacity refusals keep their existing side effects and their `return false`.
  assert.ok(attempt.includes("_noteWakeSkip(session, 'CapacityRejected'"));
  assert.ok(attempt.includes("_noteWakeSkip(session, 'WakeBlocked'"));
  // The wake-blocked NOTICE emitter went with the live-session count limit; the refusal's
  // skip-reason bookkeeping above stays.
  assert.equal(attempt.includes('_notifyLifecycleWakeBlocked'), false);

  const now = slice('_startDeferredRestoreSessionNow');
  // A placeholder with no durable task row.
  assert.match(now, /if \(!task\.session_id\) \{\n[\s\S]*?_noteWakeSkip\(session, 'BackoffTaskMissingSessionId'[\s\S]*?\n    return false;\n  \}/);
  // The codex linker's own conflict reason rides along, the bare refusal is preserved, and the
  // two other codex-link bails (unavailable/blocked) are counted too.
  assert.ok(now.includes("_noteWakeSkip(session, 'CodexLinkStale', { linkerReason: codexLink.reason || '' }, task.session_id)"));
  assert.ok(now.includes("_noteWakeSkip(session, 'CodexLinkUnavailable'"));
  assert.ok(now.includes("_noteWakeSkip(session, 'CodexLinkBlocked'"));
  assert.match(now, /if \(codexLink\?\.status === 'stale'\) \{[\s\S]*?\n      return false;\n    \}/);
  // The `_restoreStarting` re-entry above deliberately records nothing.
  assert.match(now, /if \(session\._restoreStarting\) \{\n    _promotePendingResumeStormAdmission\(session, opts\.source \|\| 'attach'\);\n    return false;\n  \}/);

  const eligible = slice('_sessionEligibleForAutoResumeDrain');
  assert.ok(eligible.includes("_noteWakeSkip(session, 'DrainIneligible'"));
  assert.ok(eligible.includes("_noteWakeSkip(session, 'ResumeBlocked'"));
  // The two drain-pressure sites are the only other ones.
  assert.equal((server.match(/'DrainPressureSkipped'/g) || []).length, 2);
});

test('the one PRE-CLAIM funnel site records through _noteWakeSkip before the claim', () => {
  const now = slice('_startDeferredRestoreSessionNow');
  const noteSkip = now.indexOf("_noteWakeSkip(session, 'SourceRecoveryEnvironmentInvalid'");
  const claim = now.indexOf("_setDeferredRestoreStarting(session, true, 'claim')");
  assert.ok(noteSkip > 0, 'the pre-claim site must record directly (the funnel is still a no-op there)');
  assert.ok(claim > 0, 'the claim is still there and unchanged');
  assert.ok(noteSkip < claim, 'the direct record sits BEFORE the claim');
  assert.match(now, /_setDeferredRestoreStarting\(session, false, 'SourceRecoveryEnvironmentInvalid'\);/,
    'the funnel call itself stays (no control-flow change)');
});

test('the three tokens are wired in server.js with no control-flow change', () => {
  const now = slice('_startDeferredRestoreSessionNow');
  assert.match(now, /if \(codexLink\?\.status === 'unavailable'\) \{[\s\S]*?_noteWakeSkip\(session, 'CodexLinkUnavailable'[\s\S]*?\n      return false;\n    \}/);
  assert.match(now, /if \(codexLink\?\.blocked\) \{[\s\S]*?_noteWakeSkip\(session, 'CodexLinkBlocked'[\s\S]*?\n      return false;\n    \}/);
  const autoStart = slice('_maybeAutoStartDeferredRestore');
  assert.match(autoStart, /if \(msg\.prewarm === true \|\| !focused\) \{[\s\S]*?_noteWakeSkip\(session, 'AutoStartNotAttach', \{ autostartBlock:[\s\S]*?\n    return false;\n  \}/);
  assert.match(autoStart, /return _scheduleDeferredRestoreStart\(session, \{/);
});

test('the sliced drain predicate returns identical verdicts and records only the two abnormal arms', () => {
  const verdicts = sandbox(slice('_sessionEligibleForAutoResumeDrain'), {
    sessionPolicy: () => ({ relaunchFromRestore: true }), _noteWakeSkip: () => {},
  }, '_sessionEligibleForAutoResumeDrain');
  assert.equal(verdicts(null, () => false), false);
  assert.equal(verdicts({ id: 's', _restoreDeferred: false }, () => false), false, 'not a drain candidate is not a skip');
  assert.equal(verdicts({ id: 's', _restoreDeferred: true, _restoreStarting: true }, () => false), false);
  assert.equal(verdicts({ id: 's', _restoreDeferred: true, _exited: true }, () => false), false);
  assert.equal(verdicts({ id: 's', _restoreDeferred: true }, (id) => id === 's'), false);
  assert.equal(verdicts({ id: 's', _restoreDeferred: true }, () => false), true);

  // The predicate drives the REAL recorder: it is sliced beside it, so this proves the whole chain.
  let relaunch = false;
  const skips = [];
  const diagnostics = [];
  const recording = sandbox(`${slice('_noteWakeSkip')}\n${slice('_sessionEligibleForAutoResumeDrain')}`, {
    sessionPolicy: () => ({ relaunchFromRestore: relaunch }),
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail: { ...detail } }),
    _lifecycleDiagnostics: { recordWakeSkip: (entry) => skips.push({ ...entry }) },
    _lifecycleProvider: () => 'claude',
  }, '_sessionEligibleForAutoResumeDrain');
  assert.equal(recording({ id: 's', _restoreDeferred: true }, () => false), false);
  assert.deepEqual(skips, [{ id: 's', provider: 'claude', reason: 'DrainIneligible' }]);
  assert.deepEqual(diagnostics, [{ id: 's', event: 'deferred-restore-skip', detail: { reason: 'DrainIneligible' } }]);
  skips.length = 0;
  diagnostics.length = 0;
  assert.equal(recording({ id: 's', _restoreDeferred: false }, () => false), false);
  assert.deepEqual(skips, [], 'the ordinary not-deferred state records nothing');
  relaunch = true;
  assert.equal(recording({ id: 's', _restoreDeferred: true }, (id) => id === 's'), false);
  assert.deepEqual(skips, [{ id: 's', provider: 'claude', reason: 'ResumeBlocked' }]);
  skips.length = 0;
  diagnostics.length = 0;
  assert.equal(recording({ id: 's', _restoreDeferred: true }, () => false), true);
  assert.deepEqual(skips, [], 'the eligible arm records nothing');
  assert.deepEqual(diagnostics, []);
});

// ------------------------------------------------------------------ Vocabulary closure

// The scanner is deliberately dumb and byte-level: it reads the tokens the code ACTUALLY passes, so
// a site added without a vocabulary entry (or a token left with no site) fails here.
function funnelTokens(src) {
  return [...src.matchAll(/_setDeferredRestoreStarting\(session, false, '([^']+)'\)/g)].map((m) => m[1]);
}
function noteSkipTokens(src) {
  return [...src.matchAll(/_noteWakeSkip\([^,]+,\s*'([^']+)'/g)].map((m) => m[1]);
}
function helperTokens(src) {
  return [...src.matchAll(/onSkip\(\s*'([^']+)'/g)].map((m) => m[1]);
}
function injectedStartTokens(src) {
  return [...src.matchAll(/setStarting\(\s*'([^']+)'\)/g)].map((m) => m[1]);
}

test('every reason literal at every site -- and nothing else -- is in the closed vocabulary', () => {
  const funnel = funnelTokens(server);
  const notes = noteSkipTokens(server);
  const helpers = HELPER_LIBS.flatMap((rel) => {
    const source = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.match(source, /onSkip = \(\) => \{\}/, `${rel} must default its onSkip dep to a no-op`);
    return helperTokens(source);
  });
  const injected = INJECTED_START_LIBS.flatMap((rel) =>
    injectedStartTokens(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')));
  assert.ok(injected.includes('LaunchPlanNotSpawning'),
    'lib/github-launch-context.js names LaunchPlanNotSpawning at its markDeferredRestoreSpawning site');

  // The site inventory is really on disk: the funnel keeps its ~19 release sites, and the
  // pre-claim + direct sites name their tokens through _noteWakeSkip.
  assert.ok(funnel.length >= 19, `expected the ~19 funnel release sites, saw ${funnel.length}`);
  assert.ok(notes.length >= 12, `expected the direct _noteWakeSkip sites, saw ${notes.length}`);
  assert.ok(helpers.length >= 7, `expected the helper-lib onSkip sites, saw ${helpers.length}`);

  const used = new Set([...funnel, ...notes, ...helpers, ...injected]);
  for (const reason of used) {
    assert.ok(WAKE_SKIP_REASONS.includes(reason), `${reason} is used at a site but missing from WAKE_SKIP_REASONS`);
  }
  // No orphan tokens: the vocabulary is exactly the set of tokens the code passes.
  const orphans = WAKE_SKIP_REASONS.filter((reason) => !used.has(reason));
  assert.deepEqual(orphans, [], `every WAKE_SKIP_REASONS token must be used at >= 1 site, orphans: ${orphans.join(', ')}`);

  // Normalization is complete -- no kebab-case literal survives at any funnel call site.
  for (const token of funnel) {
    assert.match(token, /^[A-Z][A-Za-z0-9]*$/, `${token} is not a CamelCase token`);
  }
  for (const legacy of ['launch-plan-stale', 'session-replaced-or-not-deferred', 'mcp-wait-stale', 'resume-storm-stale',
    'launch-plan-not-spawning', 'source-recovery-environment-invalid', 'launch-generation-unavailable', 'prepare-failed',
    'launch-blocked', 'transcript-restore-failed', 'create-rollback']) {
    for (const token of [...funnel, ...notes]) {
      assert.notEqual(token, legacy, `${legacy} must be normalized to its CamelCase token`);
    }
  }
});

test('WAKE_SKIP_REASONS is the closed CamelCase vocabulary, reachable from both paths', () => {
  assert.deepEqual(VOCAB_MODULE, WAKE_SKIP_REASONS, 'lib/wake-skip-reasons must be the same frozen list session-lifecycle re-exports');
  assert.ok(Array.isArray(WAKE_SKIP_REASONS));
  assert.equal(new Set(WAKE_SKIP_REASONS).size, WAKE_SKIP_REASONS.length, 'no duplicate tokens');
  for (const reason of WAKE_SKIP_REASONS) {
    assert.match(reason, /^[A-Z][A-Za-z0-9]*$/, `${reason} must be a CamelCase machine token`);
  }
  // Spot-pin the ends and a few members so a silent re-ordering/renaming shows up in review.
  assert.equal(WAKE_SKIP_REASONS[0], 'OwnerRecoveryFence');
  assert.equal(WAKE_SKIP_REASONS.at(-1), 'AutoStartNotAttach');
  for (const reason of ['GateBusy', 'DrainIneligible', 'RetryAlreadyStarting', 'BackoffTaskMissingSessionId',
    'CodexLinkUnavailable', 'CodexLinkBlocked', 'AutoStartNotAttach', 'PrepareFailed', 'CreateRollback']) {
    assert.ok(WAKE_SKIP_REASONS.includes(reason), `${reason} must be in the closed set`);
  }
  // Prewarm skips are counted by recordPrewarm, never double-counted here.
  for (const removed of ['PrewarmTopK', 'PrewarmCapacity']) {
    assert.equal(WAKE_SKIP_REASONS.includes(removed), false, `${removed} must not be in the wake-skip vocabulary`);
  }
  assert.ok(Object.isFrozen(WAKE_SKIP_REASONS), 'the vocabulary is a frozen constant, not a mutable list');
});

test('the two removed prewarm tokens still have their own counter (no double counting)', () => {
  const attempt = slice('_startDeferredRestoreSessionAttempt');
  assert.ok(attempt.includes("recordPrewarm({ id, outcome: 'skipped', reason: 'top-k-cap' })"), 'prewarm top-k stays in prewarmByOutcome');
  // The prewarm live-cap skip went with the live-session count limit (no cap to skip against).
  assert.equal(attempt.includes("reason: 'live-cap'"), false);
  assert.equal(/_noteWakeSkip\([^)]*Prewarm/.test(attempt), false, 'no prewarm skip may enter wakeSkips');
});

// ------------------------------------------------------------------ The activate line's launch kind
//
// After a box restart the hub woke
// a deferred claude session and the box log carried NO `[resume] … outcome=` line, while a sibling
// auto-resumed session did. The cause is benign — the deferred/wake path replays the stored
// `task.args` verbatim, and a claude session whose argv is `--session-id <uuid>` (never healed to
// `--resume`, e.g. no transcript yet) is respawned as a FRESH launch — but the log said nothing, so
// the absence was indistinguishable from a lost/stalled resume. `_restoreLaunchKind` names the kind
// on the `[lifecycle] activate` line, using the SAME predicate the resume arming site uses
// (lib/create/resolve-launch-params.js -> `fireResume._isResumeLaunch`).
const { extractResumeTarget } = require('../lib/session-history');
const { normalizeAgentType } = require('../lib/agent-capabilities');

// The helper calls the REAL `_isResumeLaunch` (sliced beside it, so both share one vm scope) and the
// REAL `extractResumeTarget` — never a re-spelling of the predicate. Both are bare names in the
// composed server.js view (`S.` is normalized away there), so they are supplied as bare deps.
function loadLaunchKind() {
  const ctx = vm.createContext({ console, normalizeAgentType, extractResumeTarget });
  vm.runInContext(`${slice('_isResumeLaunch')}\n${slice('_restoreLaunchKind')}`, ctx, {
    filename: '_restoreLaunchKind.slice.js',
  });
  return ctx._restoreLaunchKind;
}

test('a replayed --session-id argv is launch=fresh; a --resume argv is launch=resume', () => {
  const launchKind = loadLaunchKind();
  const uuid = '11111111-2222-3333-4444-555555555555';
  assert.equal(launchKind('claude', ['--session-id', uuid]), 'fresh', 'a fresh claude launch is named fresh, not left silent');
  assert.equal(launchKind('claude', ['--resume', uuid]), 'resume');
  assert.equal(launchKind('claude', ['--session-id', uuid, '--resume', uuid]), 'resume', 'a healed argv is still a resume');
  assert.equal(launchKind('claude', []), 'fresh');
  assert.equal(launchKind('codex', ['resume', 'thread-1']), 'resume');
  assert.equal(launchKind('opencode', ['--continue']), 'resume');
  assert.equal(launchKind('claude', undefined), '-', 'an absent argv is undeterminable, never a fabricated fresh');
  assert.equal(launchKind('claude', null), '-');
});

test('the activate line carries launch=<kind> read off the restored session args', () => {
  const attempt = slice('_startDeferredRestoreSessionAttempt');
  assert.ok(attempt.includes('launch=${launchKind}'), 'the activate line names the launch kind');
  assert.ok(attempt.includes('fireResume._restoreLaunchKind('), 'the kind comes from the shared predicate helper');
  assert.match(attempt, /\[lifecycle\] activate[\s\S]*?launch=\$\{launchKind\}/,
    'the field is appended to the existing activate line, never a new line');
});


// ===========================================================================================
// Moved here from
// tests/session-input-server-wiring.test.js to keep that file under its 1500-line cap; its pin
// keeps the compact contract assertion. Input typed while a session is a `_restoreDeferred` placeholder
// is QUEUED on the placeholder in arrival order and delivered once that exact launch generation owns a
// live PTY and the session's own input-readiness gate admits it. Producer:
// lib/terminal-input-prepared.js `_wakeDeferredOnInput`. Consumer: the two helpers in
// server/parts/45-restore-identity.js, wired from server/parts/55-set-deferred.js at the documented
// live-PTY point (`restored._deferredInputGeneration = inputGeneration;`) and at its failure paths.
// Both sides are driven here through the REAL scheduler factory (lib/restore-prepare-retry) and the REAL
// generation queue (lib/deferred-input-generation), with only the session/ws/state boundary faked -- no
// timers are awaited (the single schedule timer is cleared) and no clock is read.
// ===========================================================================================
const root = path.join(__dirname, '..');

function bodyBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.notEqual(start, -1, `${startNeedle} not found`);
  const end = source.indexOf(endNeedle, start + startNeedle.length);
  assert.notEqual(end, -1, `${endNeedle} not found after ${startNeedle}`);
  return source.slice(start, end);
}
// Same seam as the sibling wiring suite: the terminal-input-prepared cluster moved
// VERBATIM out of server.js into lib/terminal-input-prepared.js, so its bodies read server bindings as
// `_deps.<name>`; strip that prefix to extract the real functions. This suite's own `server` is the
// composed server.js view, which does not carry that lib file, so read it directly here.
const terminalInputPreparedSource = fs.readFileSync(path.join(root, 'lib', 'terminal-input-prepared.js'), 'utf8')
  .replace(/\b_deps\./g, '');
const deferredInputGeneration = require('../lib/deferred-input-generation');
// createScheduleDeferredRestoreStart is already required at the top of this file.
const restoreIdentitySource = fs.readFileSync(path.join(root, 'server', 'parts', '45-restore-identity.js'), 'utf8');
const deferredRestoreQueueReasonLine = restoreIdentitySource.match(/const DEFERRED_RESTORE_QUEUE_REASON = [^\n]*/)[0];
const setDeferredSource = fs.readFileSync(path.join(root, 'server', 'parts', '55-set-deferred.js'), 'utf8');

test('raw input on a _restoreDeferred placeholder is queued, in arrival order -- nothing is refused, nothing is sent', () => {
  const wakeSrc = extractFunctionSource(terminalInputPreparedSource, '_wakeDeferredOnInput', { kind: 'function' }).text;
  const metadataSrc = extractFunctionSource(terminalInputPreparedSource, '_runtimeInputMetadataForDeferredMessage', { kind: 'function' }).text;
  const session = { id: 's1', _restoreDeferred: true, _terminalLifecycleCounter: 7 };
  const skips = [];
  let started = 0;
  const schedule = createScheduleDeferredRestoreStart({
    getSession: () => session,
    startDeferredRestoreSession: () => { started += 1; },
    onSkip: reason => skips.push(reason),
  });
  const wake = new Function(
    'session', 'ws', 'msg', '_scheduleDeferredRestoreStart', '_lifecycleClientKind', 'enqueueDeferredInput', 'agentSessionKernel',
    `${metadataSrc}\n${wakeSrc}\nreturn _wakeDeferredOnInput(session, ws, msg);`,
  );
  const scheduler = (target, opts) => { assert.equal(opts.source, 'input'); return schedule(target, opts); };
  const call = msg => wake(session, { readyState: 1 }, msg, scheduler, () => 'web',
    deferredInputGeneration.enqueueDeferredInput, { normalizeClientMessageId: value => String(value || '') });

  assert.deepEqual(call({ id: 's1', data: 'a', clientMessageId: 'm1', relayInput: { lineage: 'L', seq: 1 } }),
    { durableInputPhase: 'queued', reason: 'deferred_restore_queued' },
    'the first keystroke is queued and answered queued, never refused');
  call({ id: 's1', data: 'b', clientMessageId: 'm2', relayInput: { lineage: 'L', seq: 2 } });
  call({ id: 's1', data: 'c' }); // a local wake key: no clientMessageId, no relayInput
  call({ id: 's1', data: 'a', clientMessageId: 'm1', relayInput: { lineage: 'L', seq: 1 } }); // the client resends m1

  assert.equal(session._deferredInputGeneration, 8,
    'the generation is pinned synchronously by the first input (counter 7 + 1), the same field 55-set-deferred flushes with');
  assert.deepEqual(skips, ['RetryAlreadyStarting', 'RetryAlreadyStarting', 'RetryAlreadyStarting'],
    'unchanged: only the FIRST input arms the wake; later keystrokes join the one pending restore');
  assert.equal(started, 0, 'the restore is armed on a timer, never started synchronously');
  clearTimeout(session._restoreStartTimer); // keeps this test timer-free; the wake itself was proved above
  session._restoreStartTimer = null;

  assert.deepEqual(session._deferredRestoreInputQueue.map(entry => entry.data), ['a', 'b', 'c'],
    'bytes are queued in arrival order and the composer resend (same clientMessageId) is not appended twice');
  assert.deepEqual(session._deferredRestoreInputQueue.map(entry => entry.generation), [8, 8, 8],
    'every entry carries the pinned launch generation');
  assert.deepEqual(session._deferredRestoreInputQueue[0].relayInput, { lineage: 'L', seq: 1 },
    'the hub ref rides the queued entry, so a later refusal can free exactly that seq');
  assert.deepEqual(session._deferredRestoreInputQueue[1].relayInput, { lineage: 'L', seq: 2 });
  assert.equal('relayInput' in session._deferredRestoreInputQueue[2], false, 'a local keystroke carries no hub ref');
  assert.equal(session._deferredRestoreInputQueue[0].clientMessageId, 'm1');
  assert.equal(session._deferredRestoreInputQueue[0].recordText, 'a');
  assert.equal(session._deferredRestoreInputQueue[0].source, 'composer');
});

function deferredFlushHarness(options = {}) {
  const flushSrc = extractFunctionSource(restoreIdentitySource, '_flushDeferredRestoreInputs', { kind: 'function' }).text;
  const writes = [];
  const promoted = [];
  const dropped = [];
  const state = {
    INPUT_READY_GATE_ENABLED: options.gateEnabled === true,
    resumePolicyForAttempt: () => ({ inputChannel: options.inputChannel || 'composer' }),
    evaluateResumeGateInput: (data, gateOpts) => (options.gateAction ? { action: options.gateAction, data } : { action: 'deliver', data }),
  };
  const imageDelivery = {
    _resumePromptNavigationDigits: () => '',
    _promoteDeferredRuntimeInputs: (target, entries, reason) => promoted.push({ data: entries.map(entry => entry.data), reason }),
    _dropDeferredRuntimeInputs: (target, entries, reason) => dropped.push({ data: entries.map(entry => entry.data), reason }),
  };
  // `writeNonPosted` names the one entry whose lifecycle write reports `{posted:false}` (no
  // live PTY) -- the flush must refuse it, never promote it as delivered.
  const writeNonPosted = options.writeNonPosted ?? null;
  const recordLifecycle = {
    _writeLifecyclePty: (target, data, source) => {
      writes.push({ data, source });
      return { posted: writeNonPosted === null ? true : data !== writeNonPosted };
    },
  };
  const flush = new Function('placeholder', 'target', 'generation', 'S', 'imageDelivery', 'recordLifecycle', 'deferredInputGeneration',
    `${deferredRestoreQueueReasonLine}\n${flushSrc}\nreturn _flushDeferredRestoreInputs(placeholder, target, generation);`);
  return {
    run: (placeholder, target, generation) => flush(placeholder, target, generation, state, imageDelivery, recordLifecycle, deferredInputGeneration),
    writes, promoted, dropped,
  };
}

test('the restored launch generation delivers each queued entry ONCE, in order, at its live-PTY point', () => {
  const h = deferredFlushHarness();
  const live = [['a', 'm1'], ['b', 'm2']].reduce(
    (queue, [data, clientMessageId]) => deferredInputGeneration.enqueueDeferredInput(
      queue, data, 8, { clientMessageId, source: 'composer', recordText: data },
    ), []);
  // One entry from a launch generation the restored session does not own (a superseded attempt).
  const placeholder = {
    id: 's1',
    _deferredRestoreInputQueue: deferredInputGeneration.enqueueDeferredInput(live, 'stale', 7, { clientMessageId: 'm9' }),
  };
  assert.equal(h.run(placeholder, { id: 's1', _resumeAttemptState: null }, 8), 2);
  assert.deepEqual(h.writes, [
    { data: 'a', source: 'restore-queued-input' },
    { data: 'b', source: 'restore-queued-input' },
  ], 'each queued byte is written once, in arrival order, through the lifecycle write surface');
  assert.deepEqual(h.promoted, [{ data: ['a', 'b'], reason: 'deferred_restore_flush' }],
    'the deliverable entries are recorded delivered as a batch');
  assert.deepEqual(h.dropped, [{ data: ['stale'], reason: 'session_resume_not_ready' }],
    'an entry whose generation the live session does not own is refused (closed-vocabulary reason), never typed into the wrong launch');
  assert.deepEqual(placeholder._deferredRestoreInputQueue, [], 'the flush empties the queue');
  // A second flush (the restore point can be reached again) writes nothing more: the bytes are not doubled.
  assert.equal(h.run(placeholder, { id: 's1' }, 8), 0);
  assert.equal(h.writes.length, 2);
});

test('the queued bytes are admitted only through the session own input-readiness gate', () => {
  const h = deferredFlushHarness({ gateEnabled: true, inputChannel: 'prompt-navigation', gateAction: 'hold' });
  const placeholder = {
    id: 's1',
    _deferredRestoreInputQueue: deferredInputGeneration.enqueueDeferredInput([], 'd', 8, { clientMessageId: 'm1' }),
  };
  assert.equal(h.run(placeholder, { id: 's1', _resumeAttemptState: null }, 8), 0);
  assert.deepEqual(h.writes, [], 'bytes the readiness gate will not admit are never typed into the PTY');
  assert.deepEqual(h.dropped, [{ data: ['d'], reason: 'session_resume_not_ready' }],
    'they are refused with the reason the hub and the composer strip already report');
  assert.deepEqual(placeholder._deferredRestoreInputQueue, []);
});

test('an entry the lifecycle write surface did NOT post is refused, never promoted as delivered', () => {
  const h = deferredFlushHarness({ writeNonPosted: 'b' });
  const placeholder = {
    id: 's1',
    _deferredRestoreInputQueue: [['a', 'm1'], ['b', 'm2']].reduce(
      (queue, [data, clientMessageId]) => deferredInputGeneration.enqueueDeferredInput(queue, data, 8, { clientMessageId, source: 'composer', recordText: data }), [],
    ),
  };
  assert.equal(h.run(placeholder, { id: 's1', _resumeAttemptState: null }, 8), 1,
    'only the posted entry counts as delivered');
  assert.deepEqual(h.writes, [
    { data: 'a', source: 'restore-queued-input' },
    { data: 'b', source: 'restore-queued-input' },
  ], 'the write is still attempted exactly once per entry');
  assert.deepEqual(h.promoted, [{ data: ['a'], reason: 'deferred_restore_flush' }],
    'the posted entry is recorded delivered as before');
  assert.deepEqual(h.dropped, [{ data: ['b'], reason: 'session_resume_not_ready' }],
    'the entry with no live PTY is refused with the same reason a failed restore uses, never promoted');

  // The whole-run case: nothing posted, nothing promoted, everything refused.
  const g = deferredFlushHarness({ writeNonPosted: 'a' });
  const onlyPlaceholder = { id: 's1', _deferredRestoreInputQueue: deferredInputGeneration.enqueueDeferredInput([], 'a', 8, { clientMessageId: 'm1' }) };
  assert.equal(g.run(onlyPlaceholder, { id: 's1', _resumeAttemptState: null }, 8), 0);
  assert.deepEqual(g.promoted, []);
  assert.deepEqual(g.dropped, [{ data: ['a'], reason: 'session_resume_not_ready' }]);
});

test('a restore that FAILS refuses the queued run with session_resume_not_ready instead of losing it', () => {
  const refuseSrc = extractFunctionSource(restoreIdentitySource, '_refuseDeferredRestoreInputs', { kind: 'function' }).text;
  const dropped = [];
  const imageDelivery = {
    _dropDeferredRuntimeInputs: (session, entries, reason) => dropped.push({ id: session.id, data: entries.map(entry => entry.data), reason }),
  };
  const refuse = new Function('placeholder', 'target', 'reason', 'imageDelivery',
    `${deferredRestoreQueueReasonLine}\n${refuseSrc}\nreturn _refuseDeferredRestoreInputs(placeholder, target, reason);`);
  const placeholder = {
    id: 's1',
    _deferredRestoreInputQueue: [['a', 'm1'], ['b', 'm2']].reduce(
      (queue, [data, clientMessageId]) => deferredInputGeneration.enqueueDeferredInput(queue, data, 8, { clientMessageId }), [],
    ),
  };
  assert.equal(refuse(placeholder, { id: 's1' }, undefined, imageDelivery), 2);
  assert.deepEqual(dropped, [{ id: 's1', data: ['a', 'b'], reason: 'session_resume_not_ready' }],
    'the refusal is named for the LIVE session and carries the resume-not-ready reason');
  assert.deepEqual(placeholder._deferredRestoreInputQueue, []);
  assert.equal(refuse(placeholder, { id: 's1' }, undefined, imageDelivery), 0, 'a second refusal finds nothing left to refuse');
  assert.equal(dropped.length, 1);
});

test('the wiring sites exist once each, and the LIVE input path never touches the deferred queue', () => {
  assert.equal((setDeferredSource.match(/restoreIdentity\._flushDeferredRestoreInputs\(/g) || []).length, 1,
    'the flush runs at exactly the one live-PTY point');
  assert.equal((setDeferredSource.match(/restoreIdentity\._refuseDeferredRestoreInputs\(/g) || []).length, 3,
    'the memda-session refusal + the two restore-rollback refusals');
  const generationPin = setDeferredSource.indexOf('restored._deferredInputGeneration = inputGeneration;');
  assert.ok(generationPin > 0, 'the restored session must own the queued generation before the flush');
  assert.ok(setDeferredSource.indexOf('_flushDeferredRestoreInputs(session, restored, inputGeneration);') > generationPin,
    'the flush is downstream of the generation pin: only this exact launch generation may type the bytes');
  // A live session is untouched: the prepared-input handler never mentions the queue, and exactly the two
  // deferred wake sites delegate to the one helper.
  const handler = bodyBetween(terminalInputPreparedSource, 'async function _handleInputPrepared(', '\nmodule.exports = {');
  assert.doesNotMatch(handler, /_deferredRestoreInputQueue/);
  assert.equal((handler.match(/_wakeDeferredOnInput\(session, ws, msg\)/g) || []).length, 2,
    'the rejected-admission wake and the _restoreDeferred wake are the only callers');
});
