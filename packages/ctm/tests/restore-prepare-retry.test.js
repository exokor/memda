'use strict';
// After a RETRYABLE deferred-restore
// prepare failure, nothing previously retried it -- the catch block in
// _startDeferredRestoreSessionNow recorded rows, sent the wire payload, and returned false; the
// auto-resume drain's in-pass retry only covers ids selected into the one-shot boot pass; the
// client only re-narrates. This test file covers:
//   (a) structural pins on server.js -- the catch block calls _scheduleDeferredRestoreRetry
//       after the client-send loop and before its return false; _startDeferredRestoreSessionNow
//       clears _prepareRetryTimer; _destroySession clears it too.
//   (b) unit tests for lib/resume-admission.js's prepareRetryJitterMs.
//   (c) behavioural tests for lib/restore-prepare-retry.js's pure scheduleDeferredRestoreRetry
//       core, with mock timers (same DI style as tests/restore-retry-announce.test.js and
//       tests/restore-final-review-server.test.js).
//   (d) an abuse meta-test: 40 sessions failing retryable at once.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');
const { prepareRetryJitterMs, scheduleDeferredRestoreRetry, createScheduleDeferredRestoreRetry } = require('../lib/restore-prepare-retry');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
// Shard S12: parkSession + its five private helpers moved VERBATIM out of server.js into
// lib/session-park.js, where they read server.js bindings as `_deps.<name>`; append the module
// with that seam prefix stripped so the parkSession pins below still resolve against the moved
// body. Every assertion is unchanged.
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");

// ---------------------------------------------------------------- (a) structural pins

test('the catch block calls _scheduleDeferredRestoreRetry after the client-send loop, before return false', () => {
  const sendLoopIndex = server.indexOf('try { _wsSend(client, JSON.stringify(_preparePayload)); } catch {}');
  assert.ok(sendLoopIndex >= 0, '_preparePayload client-send loop must exist verbatim');
  const scheduleIndex = server.indexOf('_scheduleDeferredRestoreRetry(session, {', sendLoopIndex);
  assert.ok(scheduleIndex > sendLoopIndex, '_scheduleDeferredRestoreRetry(session, { must appear after the send loop');
  const nextReturnFalse = server.indexOf('return false;', scheduleIndex);
  assert.ok(nextReturnFalse > scheduleIndex, 'a return false must follow the scheduled retry call');
  // No unrelated function boundary between the schedule call and that return false.
  const between = server.slice(scheduleIndex, nextReturnFalse);
  assert.ok(!/^\s*function /m.test(between), 'return false must belong to the same catch block, not a later function');
});

test('the catch block only schedules a retry when the failure is retryable', () => {
  const scheduleIndex = server.indexOf('_scheduleDeferredRestoreRetry(session, {');
  assert.ok(scheduleIndex >= 0);
  const linesBefore = server.slice(0, scheduleIndex).split('\n');
  const guardLine = linesBefore[linesBefore.length - 1];
  assert.match(guardLine, /if \(_preparePayload\.retryable\)/);
});

test('_startDeferredRestoreSessionNow clears _prepareRetryTimer', () => {
  // The contract is "THIS function clears the prepare-retry timer, right after its own
  // _restoreStartTimer clear" -- not "the clear sits within N bytes of the function header".
  // A byte window made this pin fail on unchanged code as soon as the surrounding function grew
  // (comments/statements above the clear), so scope the pin to the real extracted function body.
  // Nothing about production ordering changes: both statements must still be inside this function,
  // in this order.
  const fn = extractFunctionSource(server, '_startDeferredRestoreSessionNow', {
    kind: 'function', sourcePath: SERVER_PATH,
  }).text;
  const restoreStartTimerClear = fn.indexOf('session._restoreStartTimer = null;');
  assert.ok(restoreStartTimerClear >= 0, '_startDeferredRestoreSessionNow must clear _restoreStartTimer');
  const prepareRetryClear = fn.indexOf('clearTimeout(session._prepareRetryTimer);', restoreStartTimerClear);
  assert.ok(prepareRetryClear > restoreStartTimerClear,
    'the prepare-retry timer clear must follow the _restoreStartTimer clear inside this function');
  const prepareRetryNull = fn.indexOf('session._prepareRetryTimer = null;', prepareRetryClear);
  assert.ok(prepareRetryNull > prepareRetryClear,
    'the same function must null the prepare-retry handle after clearing it');
});

test('_destroySession clears _prepareRetryTimer', () => {
  const fnStart = server.indexOf('async function _destroySession(');
  assert.ok(fnStart >= 0);
  const fnBodyStart = server.indexOf('{', server.indexOf(')', fnStart));
  const nextFnBoundary = server.indexOf('\nfunction ', fnBodyStart);
  const body = server.slice(fnBodyStart, nextFnBoundary > 0 ? nextFnBoundary : fnBodyStart + 4000);
  assert.match(body, /_prepareRetryTimer/, '_destroySession must reference _prepareRetryTimer');
  assert.match(body, /clearTimeout\([^)]*_prepareRetryTimer\)/);
});

test('server.js imports createScheduleDeferredRestoreRetry from lib/restore-prepare-retry', () => {
  assert.match(server, /require\('\.\/lib\/restore-prepare-retry'\)/);
  assert.match(server, /createScheduleDeferredRestoreRetry/);
});

// ---------------------------------------------------------------- (b) prepareRetryJitterMs

test('prepareRetryJitterMs is deterministic per id and in [0,500)', () => {
  const ids = ['sess-a', 'sess-b', 'sess-c', 'sess-d'];
  const first = ids.map((id) => prepareRetryJitterMs(id));
  const second = ids.map((id) => prepareRetryJitterMs(id));
  assert.deepEqual(first, second, 'same id must always produce the same jitter');
  for (const value of first) {
    assert.ok(value >= 0 && value < 500, `jitter ${value} must be in [0,500)`);
  }
});

test('prepareRetryJitterMs differs across at least 3 of 4 distinct ids', () => {
  const ids = ['sess-alpha', 'sess-beta', 'sess-gamma', 'sess-delta'];
  const values = ids.map((id) => prepareRetryJitterMs(id));
  const distinct = new Set(values);
  assert.ok(distinct.size >= 3, `expected at least 3 distinct jitter values among 4 ids, got ${JSON.stringify(values)}`);
});

// ---------------------------------------------------------------- (c) scheduleDeferredRestoreRetry

function makeDeps(overrides = {}) {
  const diagnostics = [];
  const scheduleStartCalls = [];
  const sessionMap = overrides.sessionMap || new Map();
  return {
    diagnostics,
    scheduleStartCalls,
    sessionMap,
    deps: {
      getSession: (id) => sessionMap.get(id),
      recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }),
      scheduleStart: (session, opts) => scheduleStartCalls.push({ session, opts }),
      now: () => Date.now(),
      setTimer: setTimeout,
      clearTimer: clearTimeout,
      jitterMs: overrides.jitterMs || (() => 0),
      ...overrides.deps,
    },
  };
}

function openClient() { return { readyState: 1 }; }

test('delay for retryAfterMs 0 falls in [1500, 2000)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = { id: 'sess-1', _restoreDeferred: true, clients: [openClient()] };
  const { deps, sessionMap, scheduleStartCalls } = makeDeps({ jitterMs: () => 499 });
  sessionMap.set('sess-1', session);
  scheduleDeferredRestoreRetry(session, { opts: {}, retryAfterMs: 0, attempt: 1, code: 'restore_prepare_failed' }, deps);
  t.mock.timers.tick(1998);
  assert.equal(scheduleStartCalls.length, 0, 'must not fire before delay elapses');
  t.mock.timers.tick(1);
  assert.equal(scheduleStartCalls.length, 1, 'must fire once delay (1500 + jitter 499 = 1999) elapses');
});

test('delay = retryAfterMs + jitter for retryAfterMs 3000', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = { id: 'sess-2', _restoreDeferred: true, clients: [openClient()] };
  const { deps, sessionMap, scheduleStartCalls } = makeDeps({ jitterMs: () => 250 });
  sessionMap.set('sess-2', session);
  scheduleDeferredRestoreRetry(session, { opts: {}, retryAfterMs: 3000, attempt: 2, code: 'restore_prepare_failed' }, deps);
  t.mock.timers.tick(3249);
  assert.equal(scheduleStartCalls.length, 0);
  t.mock.timers.tick(1);
  assert.equal(scheduleStartCalls.length, 1);
});

test('one timer per session -- a second call replaces the first', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = { id: 'sess-3', _restoreDeferred: true, clients: [openClient()] };
  const { deps, sessionMap, scheduleStartCalls } = makeDeps({ jitterMs: () => 0 });
  sessionMap.set('sess-3', session);
  scheduleDeferredRestoreRetry(session, { opts: {}, retryAfterMs: 0, attempt: 1, code: 'x' }, deps);
  const firstTimer = session._prepareRetryTimer;
  t.mock.timers.tick(500);
  scheduleDeferredRestoreRetry(session, { opts: {}, retryAfterMs: 0, attempt: 2, code: 'x' }, deps);
  assert.notEqual(session._prepareRetryTimer, firstTimer, 'the timer handle must be replaced');
  t.mock.timers.tick(1500);
  assert.equal(scheduleStartCalls.length, 1, 'only the second (replacing) timer must fire');
});

test('a start that happens before the timer fires is a no-op on fire', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = { id: 'sess-4', _restoreDeferred: true, clients: [openClient()] };
  const { deps, sessionMap, scheduleStartCalls } = makeDeps({ jitterMs: () => 0 });
  sessionMap.set('sess-4', session);
  scheduleDeferredRestoreRetry(session, { opts: {}, retryAfterMs: 0, attempt: 1, code: 'x' }, deps);
  session._restoreStarting = true; // simulate a start winning the race before the timer fires
  t.mock.timers.tick(1500);
  assert.equal(scheduleStartCalls.length, 0, 'a start already in flight must make the fire a no-op');
});

test('zero open clients + source:auto-resume returns false and schedules nothing', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = { id: 'sess-5', _restoreDeferred: true, clients: [{ readyState: 3 }] };
  const { deps, sessionMap, scheduleStartCalls } = makeDeps({ jitterMs: () => 0 });
  sessionMap.set('sess-5', session);
  const result = scheduleDeferredRestoreRetry(session, { opts: { source: 'auto-resume' }, retryAfterMs: 0, attempt: 1, code: 'x' }, deps);
  assert.equal(result, false);
  assert.equal(session._prepareRetryTimer, undefined);
  t.mock.timers.tick(5000);
  assert.equal(scheduleStartCalls.length, 0);
});

test('zero open clients + source:attach still schedules (client may reconnect)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = { id: 'sess-6', _restoreDeferred: true, clients: [{ readyState: 3 }] };
  const { deps, sessionMap, scheduleStartCalls } = makeDeps({ jitterMs: () => 0 });
  sessionMap.set('sess-6', session);
  const result = scheduleDeferredRestoreRetry(session, { opts: { source: 'attach' }, retryAfterMs: 0, attempt: 1, code: 'x' }, deps);
  assert.equal(result, true);
  t.mock.timers.tick(1500);
  assert.equal(scheduleStartCalls.length, 1);
});

test('a non-deferred/closing/exited session is a no-op', () => {
  const { deps } = makeDeps();
  assert.equal(scheduleDeferredRestoreRetry({ id: 'x', _restoreDeferred: false }, {}, deps), false);
  assert.equal(scheduleDeferredRestoreRetry({ id: 'y', _restoreDeferred: true, _closing: true }, {}, deps), false);
  assert.equal(scheduleDeferredRestoreRetry({ id: 'z', _restoreDeferred: true, _exited: true }, {}, deps), false);
  assert.equal(scheduleDeferredRestoreRetry(null, {}, deps), false);
});

test('createScheduleDeferredRestoreRetry binds deps into a (session, params) => bool closure', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const session = { id: 'sess-7', _restoreDeferred: true, clients: [openClient()] };
  const { deps, sessionMap, scheduleStartCalls } = makeDeps({ jitterMs: () => 0 });
  sessionMap.set('sess-7', session);
  const bound = createScheduleDeferredRestoreRetry(deps);
  const result = bound(session, { opts: {}, retryAfterMs: 0, attempt: 1, code: 'x' });
  assert.equal(result, true);
  t.mock.timers.tick(1500);
  assert.equal(scheduleStartCalls.length, 1);
});

// ---------------------------------------------------------------- (d) abuse meta-test

test('(abuse): 40 sessions failing retryable at once each get exactly one jittered timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sessionMap = new Map();
  const scheduleStartCalls = [];
  const diagnostics = [];
  const deps = {
    getSession: (id) => sessionMap.get(id),
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }),
    scheduleStart: (session, opts) => scheduleStartCalls.push({ id: session.id, opts }),
    now: () => Date.now(),
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    jitterMs: prepareRetryJitterMs, // the real, deterministic hash-based jitter
  };
  const sessions = [];
  for (let i = 0; i < 40; i += 1) {
    const session = { id: `abuse-sess-${i}`, _restoreDeferred: true, clients: [openClient()] };
    sessionMap.set(session.id, session);
    sessions.push(session);
  }
  const delays = [];
  for (const session of sessions) {
    scheduleDeferredRestoreRetry(session, { opts: { source: 'attach' }, retryAfterMs: 0, attempt: 1, code: 'restore_prepare_failed' }, deps);
    assert.ok(session._prepareRetryTimer, `session ${session.id} must have an armed timer`);
    delays.push(diagnostics[diagnostics.length - 1].detail.delayMs);
  }
  assert.equal(diagnostics.length, 40, '40 timers scheduled, one diagnostic row each');
  for (const delay of delays) {
    assert.ok(delay >= 1500 && delay < 2000, `delay ${delay} must be in [1500,2000)`);
  }
  assert.ok(new Set(delays).size > 1, 'delays must not all be equal (jitter is spreading them)');

  t.mock.timers.tick(2000);
  assert.equal(scheduleStartCalls.length, 40, 'exactly one scheduleStart per session after ticking past the max delay');
  for (const session of sessions) {
    assert.equal(session._prepareRetryTimer, null, 'zero timers armed afterwards');
  }

  // Re-fail all 40 with attempt 4, payload retryable:false. The retryable gate lives in the
  // CALLER (server.js's `if (_preparePayload.retryable) _scheduleDeferredRestoreRetry(...)`,
  // pinned structurally above) -- scheduleDeferredRestoreRetry itself is never invoked
  // for a non-retryable failure, so nothing is scheduled.
  scheduleStartCalls.length = 0;
  for (const session of sessions) {
    const preparePayload = { retryable: false };
    if (preparePayload.retryable) scheduleDeferredRestoreRetry(session, { opts: { source: 'attach' }, retryAfterMs: 0, attempt: 4, code: 'restore_prepare_failed' }, deps);
  }
  assert.equal(scheduleStartCalls.length, 0, 'a non-retryable failure must schedule nothing');
});

// Every restore/adopt site that puts a session object in the
// map for an id that may be a worker stamps the markers from the durable row.
test('wake, deferred placeholder and adopt sites stamp worker markers by id', () => {
  const wake = server.indexOf('const restored = sessions.get(task.session_id);');
  assert.ok(wake >= 0);
  const wakeEnd = server.indexOf('const restoreFullyOwned', wake);
  assert.ok(wakeEnd > wake);
  const wakeSlice = server.slice(wake, wakeEnd);
  assert.match(wakeSlice, /if \(restored\) copyWorkerMarkers\(session, restored\);/, 'a woken session gets the in-memory marker copy');
  assert.ok(!/_stampWorkerMarkers|getWorkerSession/.test(wakeSlice), 'no main-DB read on the wake path (request zones)');
  const fnStart = server.indexOf('function _createDeferredRestoreSession(');
  const fnBody = server.slice(fnStart, server.indexOf('\nfunction ', fnStart + 20));
  assert.ok(fnStart >= 0 && fnBody.length > 200);
  assert.ok(!/_stampWorkerMarkers|getWorkerSession/.test(fnBody), '_createDeferredRestoreSession runs in request zones (parkSession) -- no main-DB read inside it');
  // boot-loop site 1 (the codex-unavailable placeholder) is deliberately NOT pinned by the
  // SPELLING of its source line. Production stores the returned placeholder, seeds the selected
  // identity onto it and stamps that ACTUAL object, so an inline-shape regex would forbid correct
  // wiring and permit a wrong one (stamping a throwaway object). The proof is EXECUTED, over the
  // real sliced _restoreSessionsAsync: see tests/restore-loop-preamble.test.js, "an unavailable
  // selected Codex resolution retains the target on the placeholder and seeds the chosen binding",
  // which asserts the created placeholder id is stamped exactly once. The boot-loop site 2 (the
  // normal deferred placeholder) keeps its inline pin below.
  assert.match(server, /const _deferredPlaceholder = _createDeferredRestoreSession\(restoreTask, restoreArgs, restoreAgentType\);\s*_stampWorkerMarkers\(_deferredPlaceholder\)/, 'boot-loop site 2 stamps');
  const adoption = extractFunctionSource(server, '_adoptStartupTaskSession', {
    kind: 'function', sourcePath: SERVER_PATH,
  }).text;
  const stampIndex = adoption.indexOf('_stampWorkerMarkers(session);');
  const setIndex = adoption.indexOf('sessions.set(id, session);');
  const routeAdoptionIndex = adoption.search(/await routeLaunch\.adopt(?:Staged)?LeadRouteForSession\(id/);
  const announceIndex = adoption.indexOf("_announceRestoredSessionLive(session, 'adopted')");
  assert.ok(stampIndex >= 0 && setIndex > stampIndex, 'actual adopted session is marked before insertion');
  assert.ok(routeAdoptionIndex > setIndex && announceIndex > routeAdoptionIndex,
    'exact host route ownership is restored after insertion and before the adopted session is announced');
  assert.match(server, /function _stampWorkerMarkers\(session\) \{\s*return stampWorkerMarkersForId\(session, \{ getWorkerSession: \(id\) => dbModule\.getWorkerSession\(id\) \}\);/);
});

test('parkSession copies worker markers onto the placeholder in memory', () => {
  const park = server.indexOf('async function parkSession(');
  const create = server.indexOf('const placeholder = _createDeferredRestoreSession(task, task.args, agentType, {', park);
  assert.ok(park >= 0 && create > park);
  assert.match(server.slice(create, create + 400), /\}\);\s*copyWorkerMarkers\(session, placeholder\);/);
});

// =============================================================================================
// The destroy fence. Object identity is the ONLY proof that an id still
// belongs to the run a teardown was scheduled for. `_destroySession(id, reason, { expectSession })`
// must be a complete no-op once the id names a DIFFERENT object (a same-id successor installed by a
// resume/restore inside the 750 ms retire window): it records a `destroy-superseded` diagnostic,
// touches neither the host manager, nor the headless worker, nor any per-id map, and returns false.
// With a matching object (or no `expectSession`) it behaves exactly as today.
// =============================================================================================
// The fence bodies are read from the REAL source text and run in a vm
// sandbox -- the repo's own idiom for a hub module (tests/provider-exit-quiesce.test.js does exactly
// this for lib/session-create/response.js). Requiring server/parts/08-get-headless from a test file
// (and with it server/state, server/parts/01-ws-outbound) adds new edges into reach hubs and breaks
// lint/test-reach-baseline.json's hubFilesOver25Pct ceiling; the slice keeps every assertion below on
// the real code with no such edge.
const vm = require('node:vm');

function sliceDestroyFence() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '08-get-headless.js'), 'utf8');
  const start = source.indexOf('function _sessionStillNamedBy(');
  assert.ok(start >= 0, 'anchor: function _sessionStillNamedBy(');
  const end = source.indexOf('\nfunction _useSessionHostProcessForPty()', start);
  assert.ok(end > start, 'end anchor: function _useSessionHostProcessForPty()');
  return source.slice(start, end);
}

function installDestroyFenceState({ sessions }) {
  const touched = [];
  const diags = [];
  const counters = { hostDestroyed: 0, posted: 0, released: 0, viewingKeys: 0 };
  const S = {
    sessions,
    serverConfig: { CTM_SESSION_HOST_PROCESS: '0' },
    sessionHostManager: {
      destroySession: async () => { counters.hostDestroyed += 1; return { status: 'closed' }; },
      hasLiveHost: () => true,
    },
    headlessWorker: { postMessage: () => { counters.posted += 1; } },
    _imageWriteProofs: { releaseSession: () => { counters.released += 1; touched.push('imageProofs'); } },
    _headlessFpMemo: new Map([['sess-X', { fp: 'x' }]]),
    _terminalTailState: new Map([['sess-X', 1]]),
    _terminalTailSubscribers: new Map([['sess-X', new Set()]]),
    _terminalTailScreenSockets: new Map([['sess-X', new Set()]]),
    approvalAgent: {
      clearSessionDedup: () => touched.push('dedup'),
      forgetApprovalBreakerSession: () => touched.push('breaker'),
    },
    _mouseModeFlips: { forget: () => touched.push('mouse') },
    sessionRuntime: { retireSession: async () => touched.push('retireSession') },
    delegateWorker: { cancelRetirement: () => touched.push('cancelRetirement') },
    _statusBindings: { cancelWaitEvaluations: () => touched.push('cancelWaitEvaluations') },
  };
  const sandbox = {
    S,
    wsOutbound: {
      recordSessionDiagnostic: (id, event, detail) => diags.push({ id, event, detail }),
      _reportWorkerIpc: () => touched.push('reportWorkerIpc'),
    },
    stateSync: { _forgetViewingKey: () => { counters.viewingKeys += 1; touched.push('viewingKey'); } },
    resolveMemda: { _resetMemdaHistoryCatchUpEpisode: () => touched.push('catchUp') },
    executeGeometry: { _executeGeometryRevokeGraceForSession: () => touched.push('geometry') },
    _sessionHostOwnsLivePty: (id) => S.serverConfig.CTM_SESSION_HOST_PROCESS !== '0' && S.sessionHostManager.hasLiveHost(id),
    clearTimeout,
    Promise,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${sliceDestroyFence()}\n;globalThis._destroySession = _destroySession; globalThis._sessionStillNamedBy = _sessionStillNamedBy;`,
    sandbox,
  );
  return { sandbox, touched, diags, counters };
}

test('_destroySession is a no-op for a superseded expectSession', async () => {
  const A = { id: 'sess-X', agentRole: 'worker' };
  const B = { id: 'sess-X' };
  const map = new Map([['sess-X', B]]);
  const { sandbox, touched, diags, counters } = installDestroyFenceState({ sessions: map });

  const result = await sandbox._destroySession('sess-X', 'process-teardown', { expectSession: A });

  assert.equal(result, false, 'a superseded destroy returns false');
  assert.equal(counters.hostDestroyed, 0, 'the host manager is never asked to destroy');
  assert.equal(counters.posted, 0, 'the headless worker is never asked to destroy');
  assert.equal(map.get('sess-X'), B, 'the map entry is left exactly as it was');
  assert.deepEqual(touched, [], 'no per-id map / registry / timer was touched');
  assert.equal(sandbox.S._terminalTailState.has('sess-X'), true, 'per-id tail state untouched');
  assert.equal(sandbox.S._terminalTailSubscribers.has('sess-X'), true, 'per-id subscribers untouched');
  assert.equal(sandbox.S._headlessFpMemo.has('sess-X'), true, 'per-id fp memo untouched');
  assert.ok(diags.some((d) => d.event === 'destroy-superseded' && d.id === 'sess-X'),
    'a destroy-superseded diagnostic is recorded');
});

test('_sessionStillNamedBy is object identity; _destroySession with a matching object behaves as today', async () => {
  const B = { id: 'sess-X' };
  const map = new Map([['sess-X', B]]);
  const { sandbox, diags, counters } = installDestroyFenceState({ sessions: map });

  assert.equal(sandbox._sessionStillNamedBy('sess-X', B), true, 'matching object names the id');
  assert.equal(sandbox._sessionStillNamedBy('sess-X', { id: 'sess-X' }), false, 'a different object does not');
  assert.equal(sandbox._sessionStillNamedBy('sess-missing', B), false, 'an absent id does not');

  const result = await sandbox._destroySession('sess-X', 'process-teardown', { deleteSession: false, expectSession: B });

  assert.equal(result, false, 'deleteSession:false still returns false (unchanged)');
  assert.equal(counters.hostDestroyed, 0, 'no live pty (CTM_SESSION_HOST_PROCESS=0) -> no host destroy');
  assert.equal(counters.posted, 1, 'a matching object destroys exactly as today (worker destroy posted)');
  assert.equal(counters.released, 1, 'the id-keyed image-write-proof release still runs');
  assert.equal(counters.viewingKeys, 1, 'the id-keyed viewing-key forget still runs');
  assert.equal(diags.length, 0, 'no superseded diagnostic when the object matches');
});
