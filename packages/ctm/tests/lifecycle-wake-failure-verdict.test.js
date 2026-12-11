'use strict';
// The wake-failure verdict for phone wake and worker notices.
//
// Incident: the phone printed "Couldn't wake it" for a session the server HAD woken in
// ~5 s. The phone infers that line from a list snapshot (`waking -> deferred`); no server event said
// "the wake failed", and the root-cause review showed none of the four governance revert paths had actually run.
// The change makes the SERVER own the verdict: every revert path in server/parts/54-start-deferred.js stamps
// `session._wakeFailure = { epoch, reason, at }`, a new wake clears it and records `_wakeEpoch`, and
// the payload + standup card expose both.
//
// This file drives the REAL shipped functions (vm-sliced out of the composed server.js text, the same
// pattern as tests/deferred-restore-skip-reasons.test.js and tests/runtime-work-registry.test.js)
// rather than re-implementing them:
//   * `_startDeferredRestoreSessionAttempt` + its `_noteWakeRevert` recorder, for the four revert
//     paths and the clear/epoch contract;
//   * the shipped `_sessionPayload` row producer and `classifySessionStandup` card producer, for the
//     payload/card exposure;
//   * the shipped `snapshotRevisionChanged`, for the revision move.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
// The producer's title fields come from the module-scope `_titleFieldsFor`, which now
// resolves through the payload-site wrapper `resolvePayloadTitleView` (the resolver re-applied with
// the row's own membership) — injected into the sandbox below, never a stand-in.
const { resolvePayloadTitleView } = require('../lib/session-title/policy');

const { classifySessionStandup } = require('../lib/session-standup');
const { snapshotRevisionChanged } = require('../lib/standup-incremental');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
// The PART files are read directly (not the composed logical source): their bodies keep the real
// `S.`/`recordLifecycle.` collaborators, so the sandbox supplies exactly the objects the shipped
// function actually dereferences.
const PART_54 = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '54-start-deferred.js'), 'utf8');
const PART_26 = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '26-record-lifecycle.js'), 'utf8');
const ATTEMPT = extractFunctionSource(PART_54, '_startDeferredRestoreSessionAttempt', { sourcePath: SERVER_PATH }).text;
const REVERT = extractFunctionSource(PART_26, '_noteWakeRevert', { sourcePath: SERVER_PATH }).text;

// ---------------------------------------------------------------- 54-start-deferred: the wake verdict

// A controllable clock: `wakeStartedAt = Date.now()` inside the attempt then equals the fixture's
// `clock.now`, so a revert's `epoch` can be asserted exactly (and equals the attempt's own start).
function makeClock(value) {
  const clock = { now: value };
  class FrozenDate extends Date { static now() { return clock.now; } }
  clock.FrozenDate = FrozenDate;
  return clock;
}

function loadAttempt({ clock, recordLifecycle, gate, sessions, reserveWakeSlot } = {}) {
  const logs = [];
  const skips = [];
  const S = {
    sessions: sessions || new Map(),
    _ownerRecovery: { admissionResult: () => null },
    sessionPolicy: () => ({ relaunchFromRestore: true }),
    // The activate line's `fireResume._restoreLaunchKind(restored.agentType ||
    // S.detectAgentType(restored.cmd), ...)` falls back to S.detectAgentType when the row has no
    // agentType. Unrelated to this verdict contract; the sandbox supplies the classifier.
    detectAgentType: () => 'claude',
    normalizeActivationSource: (value) => String(value || 'attach'),
    normalizeClientKind: (kind) => String(kind || 'desktop'),
    noteInteractiveActivationStart: () => {},
    noteInteractiveActivationEnd: () => {},
    activationOriginForSource: () => 'interactive',
    _awaitRestoreBackoffOutsideGate: async () => true,
    _lifecycleWakeReservations: new Map(),
    _lifecycleActivationGate: gate,
    _lifecycleConfig: { wakeAttributionMaxMs: 60_000, prewarmTopK: 1 },
    _lifecycleDiagnostics: { recordPrewarm: () => {}, recordActivation: () => {}, recordWakeSkip: () => {} },
    _RESTORE_BACKOFF_ENABLED: false,
    _restoreBackoff: { recordAttempt: () => {} },
    SIDEBAR_ACTIVITY_TRUTH_ENABLED: false,
  };
  const recordLifecycleApi = recordLifecycle || {
    _noteWakeRevert: null,
    _reserveLifecycleWakeSlot: reserveWakeSlot || (() => Promise.resolve({ ok: true })),
    _noteWakeSkip: (...args) => skips.push(args),
    _releaseLifecycleWakeSlot: () => {},
    _finalizeLifecycleWakeOutcome: () => {},
  };
  const sandbox = {
    console: { log: (...args) => logs.push(args.join(' ')), error: () => {}, warn: () => {} },
    setTimeout, clearTimeout, setImmediate,
    Date: clock.FrozenDate,
    S,
    recordLifecycle: recordLifecycleApi,
    markServer: { _scheduleStandupMaterializedRefresh: () => {} },
    broadcastAnalysis: {
      _claimLifecyclePrewarm: () => {}, _clearLifecyclePrewarm: () => {},
      _scheduleLifecyclePrewarmExpiry: () => {}, _isUserInitiatedActivation: () => false,
      _markMeaningfulActivity: () => {},
    },
    recordRuntime: { _recordRuntimeSessionLifecycle: () => {} },
    // The activate line names the launch KIND via
    // fireResume._restoreLaunchKind(...). That classify is unrelated to this verdict
    // contract, so the sandbox just supplies the collaborator the sliced body dereferences.
    fireResume: { _restoreLaunchKind: () => 'fresh' },
    resumeLifecycle: { _promotePendingResumeStormAdmission: () => {}, _notifyResumeStormQueueState: () => {} },
    setDeferred: { _startDeferredRestoreSessionNow: async () => true },
    _startDeferredRestoreSession: () => Promise.resolve(true),
    // The one `require` inside the sliced attempt (lib/lead-model-restore-reconciliation): unrelated
    // to this contract, so it just forwards its opts.
    require: () => ({ forwardControllerRestoreClaim: (opts) => opts }),
  };
  vm.createContext(sandbox);
  vm.runInContext(REVERT, sandbox, { filename: '26-record-lifecycle._noteWakeRevert.js' });
  recordLifecycleApi._noteWakeRevert = sandbox._noteWakeRevert;
  vm.runInContext(ATTEMPT, sandbox, { filename: '54-start-deferred._startDeferredRestoreSessionAttempt.js' });
  return { attempt: sandbox._startDeferredRestoreSessionAttempt, logs, skips, sessions: S.sessions };
}

function wakeSession(id, extra = {}) {
  return { id, createdAt: 1, cmd: ['claude'], _restoreDeferred: true, ...extra };
}

function clearWakeTimer(session) {
  if (session._wakeAttributionTimer) { clearTimeout(session._wakeAttributionTimer); session._wakeAttributionTimer = null; }
}

const ID = 'wake0001-1111-4111-8111-111111111111';
const ID8 = ID.slice(0, 8);

// ---------------------------------------------------------------- The four revert paths

test('a shared capacity refusal reverts with reason=capacity at the attempt epoch', async () => {
  const clock = makeClock(5_000_000);
  const session = wakeSession(ID);
  session._wakeCapacityAdmissionPromise = Promise.resolve({ ok: false, code: 'cap' });
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]) });
  clock.now = 5_000_123;
  assert.equal(await attempt(session, {}), false);
  assert.deepEqual({ ...session._wakeFailure }, { epoch: 5_000_123, reason: 'capacity', at: 5_000_123 });
  // this path never reaches the `waking` write, but its verdict still carries the attempt epoch.
  assert.equal(session._wakeEpoch, undefined);
  clearWakeTimer(session);
  assert.deepEqual(logs.filter((line) => line.includes('wake-reverted')), [
    `[lifecycle] wake-reverted id=${ID8} reason=capacity epoch=5000123`,
  ]);
});

test('a wake-slot refusal reverts with reason=capacity at the attempt epoch', async () => {
  const clock = makeClock(6_000_000);
  const session = wakeSession(ID);
  const { attempt, logs } = loadAttempt({
    clock, sessions: new Map([[ID, session]]),
    reserveWakeSlot: () => Promise.resolve({ ok: false, code: 'live-session-cap' }),
  });
  clock.now = 6_000_456;
  assert.equal(await attempt(session, {}), false);
  assert.deepEqual({ ...session._wakeFailure }, { epoch: 6_000_456, reason: 'capacity', at: 6_000_456 });
  assert.equal(session._lifecycleState, 'deferred');
  clearWakeTimer(session);
  assert.deepEqual(logs.filter((line) => line.includes('wake-reverted')), [
    `[lifecycle] wake-reverted id=${ID8} reason=capacity epoch=6000456`,
  ]);
});

test('an activation-gate refusal reverts with reason=gate_busy at the attempt epoch', async () => {
  const clock = makeClock(7_000_000);
  const session = wakeSession(ID);
  const gate = { run: () => false, tryRunPrewarm: () => false };
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  clock.now = 7_000_789;
  assert.equal(await attempt(session, {}), false);
  assert.deepEqual({ ...session._wakeFailure }, { epoch: 7_000_789, reason: 'gate_busy', at: 7_000_789 });
  // the `waking` write ran first, so the epoch is on the session too.
  assert.equal(session._wakeStartedAt, 7_000_789);
  assert.equal(session._wakeEpoch, 7_000_789);
  assert.equal(session._lifecycleState, 'deferred');
  clearWakeTimer(session);
  assert.deepEqual(logs.filter((line) => line.includes('wake-reverted')), [
    `[lifecycle] wake-reverted id=${ID8} reason=gate_busy epoch=7000789`,
  ]);
});

test('admitted but still deferred reverts with reason=not_started at the attempt epoch', async () => {
  const clock = makeClock(8_000_000);
  const session = wakeSession(ID);
  const gate = { run: () => Promise.resolve(false), tryRunPrewarm: () => false };
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  clock.now = 8_000_222;
  assert.equal(await attempt(session, {}), false);
  assert.deepEqual({ ...session._wakeFailure }, { epoch: 8_000_222, reason: 'not_started', at: 8_000_222 });
  assert.equal(session._wakeEpoch, 8_000_222);
  assert.equal(session._lifecycleState, 'deferred');
  clearWakeTimer(session);
  assert.deepEqual(logs.filter((line) => line.includes('wake-reverted')), [
    `[lifecycle] wake-reverted id=${ID8} reason=not_started epoch=8000222`,
  ]);
});

test('a thrown restore reverts with reason=restore_error at the attempt epoch', async () => {
  const clock = makeClock(9_000_000);
  const session = wakeSession(ID);
  const gate = { run: () => Promise.reject(new Error('restore blew up')), tryRunPrewarm: () => false };
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  clock.now = 9_000_999;
  const pending = attempt(session, {});
  pending.catch(() => {}); // the catch re-throws by design; keep the rejection handled
  await assert.rejects(pending, /restore blew up/);
  assert.deepEqual({ ...session._wakeFailure }, { epoch: 9_000_999, reason: 'restore_error', at: 9_000_999 });
  assert.equal(session._wakeEpoch, 9_000_999);
  assert.equal(session._lifecycleState, 'deferred');
  clearWakeTimer(session);
  assert.deepEqual(logs.filter((line) => line.includes('wake-reverted')), [
    `[lifecycle] wake-reverted id=${ID8} reason=restore_error epoch=9000999`,
  ]);
});

// ---------------------------------------------------------------- Clear on a new wake / success

test('a new wake clears a stale verdict; a successful wake leaves wakeFailure null and its own epoch', async () => {
  const clock = makeClock(10_000_000);
  // A stale verdict from an EARLIER wake attempt.
  const session = wakeSession(ID, { _wakeFailure: { epoch: 1, reason: 'capacity', at: 1 }, _wakeEpoch: 1 });
  const gate = {
    run: (id, start) => { session._restoreDeferred = false; return start().then(() => true); },
    tryRunPrewarm: () => false,
  };
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  clock.now = 10_000_500;
  assert.equal(await attempt(session, {}), true);
  assert.equal(session._wakeFailure, null, 'a wake that reached live carries no verdict');
  assert.equal(session._wakeEpoch, 10_000_500);
  assert.equal(session._wakeStartedAt, 10_000_500);
  assert.equal(session._lifecycleState, 'live');
  clearWakeTimer(session);
  assert.equal(logs.filter((line) => line.includes('wake-reverted')).length, 0, 'a success is not a revert');
});

test('a revert REPLACES an earlier verdict with this attempt\'s epoch (the clear ran first)', async () => {
  const clock = makeClock(11_000_000);
  const session = wakeSession(ID, { _wakeFailure: { epoch: 1, reason: 'capacity', at: 1 } });
  const gate = { run: () => false, tryRunPrewarm: () => false };
  const { attempt } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  clock.now = 11_000_321;
  assert.equal(await attempt(session, {}), false);
  assert.deepEqual({ ...session._wakeFailure }, { epoch: 11_000_321, reason: 'gate_busy', at: 11_000_321 });
  clearWakeTimer(session);
});

// --------------------------------------------------- a speculative prewarm never stamps a verdict
//
// A prewarm is a wake nobody asked for: stamping `_wakeFailure` on it would make the phone print
// "Couldn't wake it" for a wake the owner never requested. The three revert sites all take the
// non-prewarm branch (`if (!prewarm)`), so a prewarm revert leaves `wakeFailure` null while a real
// wake that follows still stamps normally.

test('a speculative prewarm refused by the activation gate leaves wakeFailure null', async () => {
  const clock = makeClock(12_000_000);
  const session = wakeSession(ID);
  const gate = { run: () => false, tryRunPrewarm: () => false };
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  clock.now = 12_000_111;
  assert.equal(await attempt(session, { prewarm: true, source: 'prewarm' }), false);
  assert.equal(session._wakeFailure, null, 'a prewarm is not a wake the owner asked for');
  assert.equal(session._lifecycleState, 'deferred');
  assert.equal(logs.filter((line) => line.includes('wake-reverted')).length, 0, 'a prewarm revert states no verdict');
  clearWakeTimer(session);
});

test('a speculative prewarm whose restore threw leaves wakeFailure null', async () => {
  const clock = makeClock(13_000_000);
  const session = wakeSession(ID);
  const gate = { run: () => false, tryRunPrewarm: () => Promise.reject(new Error('prewarm restore blew up')) };
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  clock.now = 13_000_222;
  const pending = attempt(session, { prewarm: true, source: 'prewarm' });
  pending.catch(() => {}); // the catch re-throws by design
  await assert.rejects(pending, /prewarm restore blew up/);
  assert.equal(session._wakeFailure, null);
  assert.equal(session._lifecycleState, 'deferred');
  assert.equal(logs.filter((line) => line.includes('wake-reverted')).length, 0);
  clearWakeTimer(session);
});

test('a prewarm that stayed deferred with a claimed source stamps nothing itself', async () => {
  const clock = makeClock(14_000_000);
  const session = wakeSession(ID);
  const gate = {
    run: () => false,
    // A user activation claims the in-flight prewarm (the real claim path records the source; the
    // prewarm attempt itself resets `_prewarmClaimedSource` to '' at its start).
    tryRunPrewarm: (id, start) => { session._prewarmClaimedSource = 'attach'; return start().then(() => false); },
  };
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  clock.now = 14_000_333;
  assert.equal(await attempt(session, { prewarm: true, source: 'prewarm' }), false);
  assert.equal(session._wakeFailure, null, 'the claimed-source retry is a separate wake and stamps for itself');
  // The `prewarm && claimedSource` branch retries on the next macrotask as a NON-prewarm wake.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session._wakeFailure, null);
  assert.equal(logs.filter((line) => line.includes('wake-reverted')).length, 0);
  clearWakeTimer(session);
});

test('a user wake after a failed prewarm still stamps its own verdict', async () => {
  const clock = makeClock(15_000_000);
  const session = wakeSession(ID);
  const gate = { run: () => false, tryRunPrewarm: () => false };
  const { attempt, logs } = loadAttempt({ clock, sessions: new Map([[ID, session]]), gate });
  // 1. the speculative prewarm is refused -- no verdict.
  clock.now = 15_000_100;
  assert.equal(await attempt(session, { prewarm: true, source: 'prewarm' }), false);
  assert.equal(session._wakeFailure, null);
  // 2. the owner then asks for the wake: the non-prewarm attempt stamps normally.
  clock.now = 15_000_777;
  assert.equal(await attempt(session, {}), false);
  assert.deepEqual({ ...session._wakeFailure }, { epoch: 15_000_777, reason: 'gate_busy', at: 15_000_777 });
  assert.equal(session._lifecycleState, 'deferred');
  clearWakeTimer(session);
  assert.deepEqual(logs.filter((line) => line.includes('wake-reverted')), [
    `[lifecycle] wake-reverted id=${ID8} reason=gate_busy epoch=15000777`,
  ]);
});

// ---------------------------------------------------------------- Payload, card, revision

// The shipped row producer, on stubbed collaborators (adapted from
// tests/runtime-work-registry.test.js:373-431 — the same technique, no server/DB/wall-time wait).
function buildPayload(session, lightweight = true) {
  const payloadSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '44-session-payload.js'), 'utf8');
  const body = extractFunctionSource(payloadSource, '_sessionPayload').text;
  const titleFields = extractFunctionSource(payloadSource, '_titleFieldsFor').text;
  const fileInfo = () => ({});
  const sandbox = {
    session, options: { lightweight }, path,
    _ownerQuestionsSpread: () => ({}),
    _pendingGrantsSpread: () => ({}),
    _stampWorkerRouteDecision: () => {},
    resolvePayloadTitleView, // `_titleFieldsFor`'s payload-site resolver, shipped not stubbed
    Date: class RowDate extends Date { static now() { return 1_800_000_000_000; } },
    S: {
      normalizeAgentType: () => 'shell', detectAgentType: () => 'shell',
      getAgentCapabilities: () => ({ surfaces: [] }),
      restoreRuntime: { restoreStartingActive: () => false },
      _workspaceTrackingRuntime: { snapshot: () => null, gitSnapshot: () => null, landingView: () => null },
      projectSessionWorkspaceTracking: () => null, workspaceTrackingCompatibility: () => null,
      isMemdaOwnedSession: () => false, waitProjection: () => null, normalizeStoreTurns: () => [],
      runtimeWorkRegistry: { summary: () => null },
      statusRuntime: { rowFields: () => ({}) },
      _approvalAttentionFrame: () => null,
      RECOVERED_PROMPT_RESCUE_ENABLED: false, _recoveredPromptRescueService: { snapshot: () => null },
      _publicRecoveredPromptRescueProjection: () => null,
      RESUME_LIFECYCLE_V2_ENABLED: false, legacyResumeFieldsForAttempt: () => null,
      MEMDA_ACTIVITY_RECENCY_ENABLED: false,
      memdaActivityRecency: { activityProjection: () => ({ lastMeaningfulActivityAt: 0, idleMin: 0 }) },
      _codingSessionModelRuntime: { publicFields: () => null },
      computeDrift: () => ({ drift: null }), _driftPending: new Map(),
      MEMDA_SESSIONS_DIR: '/tmp/memda-sessions', memdaTranscript: { resolveSessionTranscriptId: () => null },
      _nativeSubagentRuntime: null,
    },
    pactiveSession: {
      _cachedActiveSessionFileInfo: fileInfo, _activeSessionFileInfo: fileInfo,
      _activeAgentSessionsForPayload: () => [], _sessionActivityIso: () => null,
      _activeSessionTitlePayload: () => ({ title: 'Wake fixture' }),
    },
    recentSession: { _apiAgentSessionIds: () => [] },
    markServer: {
      _serverObservedTimeMs: (value) => Number(value) || 0,
      _memdaPendingPermissionProjection: () => null,
      _standupLiveStatusWithReasonForSession: () => ({ status: 'idle', verdict: null }),
      _sessionHasOpenTurn: () => false, _activeTurnObservedMs: () => 0, _sessionPhaseProjection: () => null,
    },
    completeRestore: {
      _isRestoreInterruptedSession: () => false, _isServerWaitingForInput: () => false,
      _sessionAttentionMarkers: () => ({ dismissedAt: 0, dismissedInputAt: 0, lastInputAt: 0, active: false }),
    },
    remoteTerminal: { _isLiveTerminalSession: () => false },
    phandleKill: { _sessionWorktreeStatusPayload: () => null, _sessionWorkspaceBindingPayload: () => null },
    apiInstance: { _sessionOwnershipProjection: () => null },
    fireResume: { getSessionResumeBlocked: () => null },
    recordRuntime: { _remoteTerminalAgentType: () => 'shell' },
    resumeLifecycle: { _resumeLifecycleWireState: () => null },
    indexModel: { _sessionTokenSummary: () => null },
  };
  return vm.runInNewContext(`${body}\n${titleFields}\n_sessionPayload(session, options);`, sandbox);
}

test('the session payload carries wakeFailure/wakeEpoch (null / 0 when absent)', () => {
  const failure = { epoch: 42, reason: 'capacity', at: 99 };
  const withFailure = buildPayload({
    id: ID, type: 'pty', createdAt: 1, lastActivity: 1, _surfacePreferenceLoaded: true, _workerFailureLoaded: true,
    _wakeFailure: failure, _wakeEpoch: 42,
  });
  assert.deepEqual(withFailure.wakeFailure, failure);
  assert.equal(withFailure.wakeEpoch, 42);

  const withoutFailure = buildPayload({
    id: ID, type: 'pty', createdAt: 1, lastActivity: 1, _surfacePreferenceLoaded: true, _workerFailureLoaded: true,
  });
  assert.equal(withoutFailure.wakeFailure, null);
  assert.equal(withoutFailure.wakeEpoch, 0);
});

test('the standup card carries wakeFailure/wakeEpoch', () => {
  const failure = { epoch: 7, reason: 'gate_busy', at: 8 };
  const card = classifySessionStandup({
    id: ID, wakeFailure: failure, wakeEpoch: 7, standupStatus: 'parked', restoreDeferred: true, lifecycleState: 'deferred',
  }, {}, 1_800_000_000_000);
  assert.deepEqual(card.wakeFailure, failure);
  assert.equal(card.wakeEpoch, 7);

  const clean = classifySessionStandup({ id: ID, standupStatus: 'idle' }, {}, 1_800_000_000_000);
  assert.equal(clean.wakeFailure, null);
  assert.equal(clean.wakeEpoch, 0);
});

test('two snapshots differing only in wakeFailure have different revisions', () => {
  const base = () => ({
    counts: {}, bucketCounts: {}, order: ['a'],
    sessions: [{ id: 'a', lifecycleState: 'deferred', wakeFailure: null, wakeEpoch: 0 }],
  });
  const changed = base();
  changed.sessions[0].wakeFailure = { epoch: 5, reason: 'restore_error', at: 9 };
  assert.equal(snapshotRevisionChanged(base(), changed), true, 'a wakeFailure change must move the revision');
  assert.equal(snapshotRevisionChanged(base(), base()), false, 'an unchanged card keeps the revision');
});
