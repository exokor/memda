'use strict';

// A revoked geometry lease means this
// client is a non-owner NOW. Before this fix, `_onTerminalGeometryOwnerRevoked` voided the lease
// belief but never flipped `access` away from 'owner' -- both the switch-in re-claim gate
// (index.html) and the keyboard/paste recovery gate
// (`_requestTerminalGeometryOwnershipForInput`) read `access`, so a revoked-but-still-'owner'
// session left both gates permanently inert: a read-only client stayed able to re-claim ownership.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource, functionSpans } = require('./helpers/dashboard-client-source');

const source = readDashboardClientSource(path.join(__dirname, '..'));
const spans = functionSpans(source);

function functionSource(name) {
  const span = spans.find((s) => s.name === name);
  assert.ok(span, `${name} must exist`);
  return span.text;
}

function buildFn(name, context) {
  // eslint-disable-next-line no-new-func
  return new Function('context', `with (context) { return (${functionSource(name)}); }`)(context);
}

function makeGeometryRuntimeSpy(initial) {
  const calls = { setAccess: [], setMeasurement: [], setAcceptedMeasurement: [], setPending: [], setQueued: [] };
  const runtime = {
    access: initial?.access || 'owner',
    setAccess(v) { calls.setAccess.push(v); runtime.access = v; },
    setMeasurement(v) { calls.setMeasurement.push(v); },
    setAcceptedMeasurement(v) { calls.setAcceptedMeasurement.push(v); },
    setPending(v) { calls.setPending.push(v); },
    setQueued(v) { calls.setQueued.push(v); },
  };
  return { runtime, calls };
}

test('revoke while NOT the visible/active session sets access read-only, arms deferred reclaim, and starts the sweep monitor', () => {
  const { runtime, calls } = makeGeometryRuntimeSpy({ access: 'owner' });
  const s = { _id: 'sess-1', _geometryClaimDispositionV2: 'accepted' };
  const reclaimCalls = [];
  const monitorCalls = [];
  const context = {
    state: { sessions: new Map([['sess-1', s]]), activeTab: 'other-tab', splitRoot: null },
    document: { visibilityState: 'visible' },
    isSessionVisibleInSplit: () => false,
    _voidGeometryLeaseBelief() { s._geometryClaimDispositionV2 = 'pending'; return true; },
    _sessionGeometryRuntimeFor: () => runtime,
    _reclaimGeometryAfterRevoke: (...args) => { reclaimCalls.push(args); return true; },
    _ensureReadinessHonestyMonitor: () => monitorCalls.push(true),
  };
  const revoked = buildFn('_onTerminalGeometryOwnerRevoked', context);

  revoked({ id: 'sess-1', reason: 'server-revoked' });

  assert.deepEqual(calls.setAccess, ['read-only'], 'access must flip to read-only on revoke');
  assert.equal(s._geometryReclaimOnVisible, true, 'a hidden/non-active revoke defers reclaim to the next visibility/switch-in consumer');
  assert.ok(Number(s._geometryReclaimOnVisibleSince) > 0, 'the deferred-reclaim timestamp must be stamped for the sweep backstop');
  assert.equal(reclaimCalls.length, 0, 'no immediate reclaim when the session is not visible now');
  assert.equal(monitorCalls.length, 1, 'the sweep tick must be running while the deferred flag is armed');
});

test('revoke while this IS the active/visible session reclaims immediately instead of deferring', () => {
  const { runtime, calls } = makeGeometryRuntimeSpy({ access: 'owner' });
  const s = { _id: 'sess-1', _geometryClaimDispositionV2: 'accepted' };
  const reclaimCalls = [];
  const monitorCalls = [];
  const context = {
    state: { sessions: new Map([['sess-1', s]]), activeTab: 'sess-1', splitRoot: null },
    document: { visibilityState: 'visible' },
    isSessionVisibleInSplit: () => false,
    _voidGeometryLeaseBelief() { s._geometryClaimDispositionV2 = 'pending'; return true; },
    _sessionGeometryRuntimeFor: () => runtime,
    _reclaimGeometryAfterRevoke: (...args) => { reclaimCalls.push(args); return true; },
    _ensureReadinessHonestyMonitor: () => monitorCalls.push(true),
  };
  const revoked = buildFn('_onTerminalGeometryOwnerRevoked', context);

  revoked({ id: 'sess-1', reason: 'server-revoked' });

  assert.deepEqual(calls.setAccess, ['read-only'], 'access must flip to read-only on revoke');
  assert.equal(reclaimCalls.length, 1, 'the visible/active session reclaims immediately');
  assert.equal(reclaimCalls[0][0], s);
  assert.equal(reclaimCalls[0][1], 'sess-1');
  assert.equal(s._geometryReclaimOnVisible, true, 'a sent reclaim remains recovery debt until its accepted ACK');
  assert.equal(monitorCalls.length, 1, 'the monitor remains armed until the ACK proves the reclaim');
});

test('visible revoke whose reclaim cannot hand off preserves debt for the next visible consumer', () => {
  const { runtime, calls } = makeGeometryRuntimeSpy({ access: 'owner' });
  const s = { _id: 'sess-1', _geometryClaimDispositionV2: 'accepted' };
  const monitorCalls = [];
  const context = {
    state: { sessions: new Map([['sess-1', s]]), activeTab: 'sess-1', splitRoot: null },
    document: { visibilityState: 'visible' },
    isSessionVisibleInSplit: () => false,
    _voidGeometryLeaseBelief() { return true; },
    _sessionGeometryRuntimeFor: () => runtime,
    _reclaimGeometryAfterRevoke: () => false,
    _ensureReadinessHonestyMonitor: () => monitorCalls.push(true),
  };
  const revoked = buildFn('_onTerminalGeometryOwnerRevoked', context);

  revoked({ id: 'sess-1', reason: 'server-revoked' });

  assert.deepEqual(calls.setAccess, ['read-only']);
  assert.equal(s._geometryReclaimOnVisible, true, 'a failed visible reclaim becomes retryable recovery debt');
  assert.ok(Number(s._geometryReclaimOnVisibleSince) > 0);
  assert.equal(monitorCalls.length, 1, 'the existing bounded monitor owns later retries');
});

test('a successful visible reclaim consumes debt left by an earlier failed revoke', () => {
  const { runtime } = makeGeometryRuntimeSpy({ access: 'owner' });
  const s = {
    _id: 'sess-1',
    _geometryClaimDispositionV2: 'accepted',
    _geometryReclaimOnVisible: true,
    _geometryReclaimOnVisibleSince: 1000,
  };
  const context = {
    state: { sessions: new Map([['sess-1', s]]), activeTab: 'sess-1', splitRoot: null },
    document: { visibilityState: 'visible' },
    isSessionVisibleInSplit: () => false,
    _voidGeometryLeaseBelief() { return true; },
    _sessionGeometryRuntimeFor: () => runtime,
    _reclaimGeometryAfterRevoke: () => true,
    _ensureReadinessHonestyMonitor() {},
  };
  const revoked = buildFn('_onTerminalGeometryOwnerRevoked', context);

  revoked({ id: 'sess-1', reason: 'server-revoked' });

  assert.equal(s._geometryReclaimOnVisible, true, 'a handoff remains retryable until its ACK proves ownership');
  assert.ok(Number(s._geometryReclaimOnVisibleSince) > 0);
});

function runAuthorityAdoptWithReclaim(reclaimResult, withPriorDebt = true) {
  const s = {
    _id: 'sess-1',
    ...(withPriorDebt ? { _geometryReclaimOnVisible: true, _geometryReclaimOnVisibleSince: 1000 } : {}),
  };
  const reclaimCalls = [];
  const monitorCalls = [];
  const context = {
    window: {},
    state: {},
    _voidGeometryLeaseBelief() {},
    _reclaimGeometryAfterRevoke: () => false,
    _requestActivationReseed() {},
    send() {},
  };
  const adopt = buildFn('_applyAuthorityAdoptV2', context);
  adopt(s, { authorityTruth: {}, fields: ['leaseOwner'], verdictSerial: 1 }, {
    rules: { ruleFor: () => 'void-lease' },
    isVisible: () => true,
    voidGeometryLeaseBelief() {},
    reclaimGeometryAfterRevoke(...args) { reclaimCalls.push(args); return reclaimResult; },
    ensureReadinessHonestyMonitor() { monitorCalls.push(true); },
    send() {},
  });
  return { s, reclaimCalls, monitorCalls };
}

test('authority-adopt: a failed visible handoff preserves deferred recovery debt', () => {
  const { s, reclaimCalls } = runAuthorityAdoptWithReclaim(false);
  assert.equal(reclaimCalls.length, 1);
  assert.equal(s._geometryReclaimOnVisible, true);
  assert.equal(s._geometryReclaimOnVisibleSince, 1000);
});

test('authority-adopt: a failed visible handoff with no prior debt arms retry debt and the existing monitor', () => {
  const { s, reclaimCalls, monitorCalls } = runAuthorityAdoptWithReclaim(false, false);
  assert.equal(reclaimCalls.length, 1);
  assert.equal(s._geometryReclaimOnVisible, true);
  assert.ok(Number(s._geometryReclaimOnVisibleSince) > 0);
  assert.equal(monitorCalls.length, 1);
});

test('authority-adopt: a successful visible handoff consumes deferred recovery debt before warm selection can duplicate it', () => {
  const { s, reclaimCalls } = runAuthorityAdoptWithReclaim(true);
  assert.equal(reclaimCalls.length, 1);
  assert.equal(s._geometryReclaimOnVisible, true);
  assert.equal(s._geometryReclaimOnVisibleSince, 1000);
});

test('backstop: fake-clock threshold at exactly 1000ms preserves deferred recovery debt when no valid reclaim proof is produced', () => {
  const reclaimCalls = [];
  const sendCalls = [];
  const s = { _id: 'sess-1', _geometryReclaimOnVisible: true, _geometryReclaimOnVisibleSince: 1000 };
  const context = {
    _reclaimGeometryAfterRevoke: (...args) => { reclaimCalls.push(args); return false; },
    send: (msg) => sendCalls.push(msg),
  };
  const evaluate = buildFn('_evaluateGeometryReclaimOnVisibleBackstop', context);

  assert.equal(evaluate(s, 1000 + 999), false, 'below the 1000ms threshold the backstop must not fire');
  assert.equal(reclaimCalls.length, 0);
  assert.equal(s._geometryReclaimOnVisible, true, 'the flag stays armed below threshold');

  assert.equal(evaluate(s, 1000 + 1000), false, 'an attempted reclaim without a valid proof is not success');
  assert.equal(reclaimCalls.length, 1);
  assert.equal(reclaimCalls[0][1], 'sess-1');
  assert.equal(reclaimCalls[0][2], 'geometry-reclaim-forced');
  assert.equal(s._geometryReclaimOnVisible, true, 'failed/rate-limited recovery must remain armed for a later visible retry');
  assert.equal(s._geometryReclaimOnVisibleSince, 1000, 'failed recovery retains the original debt timestamp');
  assert.equal(sendCalls.length, 0, 'do not report a forced reclaim as completed when it only attempted recovery');
});

test('backstop: fake-clock threshold consumes deferred recovery debt only after a valid reclaim proof', () => {
  const reclaimCalls = [];
  const sendCalls = [];
  const s = { _id: 'sess-1', _geometryReclaimOnVisible: true, _geometryReclaimOnVisibleSince: 1000 };
  const context = {
    _reclaimGeometryAfterRevoke: (...args) => { reclaimCalls.push(args); return true; },
    send: (msg) => sendCalls.push(msg),
  };
  const evaluate = buildFn('_evaluateGeometryReclaimOnVisibleBackstop', context);

  assert.equal(evaluate(s, 2000), true, 'a valid proof completes the backstop reclaim');
  assert.equal(reclaimCalls.length, 1);
  assert.equal(s._geometryReclaimOnVisible, true, 'only an accepted ACK consumes deferred debt');
  assert.equal(s._geometryReclaimOnVisibleSince, 1000);
  assert.equal(sendCalls.length, 1, 'the forced handoff is reported while debt still awaits its ACK');
});

test('reclaim: recording a grid is not success unless it creates a real in-flight claim handoff', () => {
  const s = { _id: 'sess-1', term: { cols: 203, rows: 44 } };
  const context = {
    Date: { now: () => 5000 },
    state: { _socketGeneration: 7 },
    GEOMETRY_REVOKE_RECLAIM_WINDOW_MS: 30_000,
    GEOMETRY_REVOKE_RECLAIM_MAX: 3,
    _recordTerminalFitMeasurement: () => ({ measurementId: 9 }),
    _reportResumeBeacon() {},
  };
  const reclaim = buildFn('_reclaimGeometryAfterRevoke', context);

  assert.equal(reclaim(s, 'sess-1', 'switch-in'), false,
    'a ledger record whose send was vetoed/deduplicated must not consume deferred recovery debt');
  assert.deepEqual(s._revokeReclaimTimestamps || [], [], 'failed handoff does not spend the reclaim budget');
});

test('reclaim: an in-flight geometry claim is the successful recovery handoff', () => {
  const s = { _id: 'sess-1', term: { cols: 203, rows: 44 } };
  const context = {
    Date: { now: () => 5000 },
    state: { _socketGeneration: 7 },
    GEOMETRY_REVOKE_RECLAIM_WINDOW_MS: 30_000,
    GEOMETRY_REVOKE_RECLAIM_MAX: 3,
    _recordTerminalFitMeasurement: (session) => {
      session._terminalGeometryClaimAwaitingV2 = { measurementId: 9, claimKey: '7:9:0:activation' };
      return { measurementId: 9 };
    },
    _reportResumeBeacon() {},
  };
  const reclaim = buildFn('_reclaimGeometryAfterRevoke', context);

  assert.equal(reclaim(s, 'sess-1', 'switch-in'), true);
  assert.equal(s._revokeReclaimTimestamps.length, 1, 'only a real handoff spends one capped reclaim attempt');
});

test('reclaim: a stale awaiting claim with the same measurement id from another socket is not a handoff', () => {
  const s = {
    _id: 'sess-1',
    term: { cols: 203, rows: 44 },
    _terminalGeometryClaimAwaitingV2: { measurementId: 9, claimKey: '6:9:0:activation' },
  };
  const context = {
    Date: { now: () => 5000 },
    state: { _socketGeneration: 7 },
    GEOMETRY_REVOKE_RECLAIM_WINDOW_MS: 30_000,
    GEOMETRY_REVOKE_RECLAIM_MAX: 3,
    _recordTerminalFitMeasurement: () => ({ measurementId: 9 }),
    _reportResumeBeacon() {},
  };
  const reclaim = buildFn('_reclaimGeometryAfterRevoke', context);

  assert.equal(reclaim(s, 'sess-1', 'switch-in'), false);
  assert.deepEqual(s._revokeReclaimTimestamps || [], []);
});

test('composed ledger: hidden record is invalid; a visible backstop records a fresh current-generation proof and hands it to a claim', () => {
  const TerminalGeometryClaim = require('../public/js/terminal-geometry-claim.js');
  let visible = false;
  const runtime = {
    measurement: null,
    setMeasurement(value) { runtime.measurement = value; },
    setPending() {},
  };
  const s = { _id: 'sess-1', term: { cols: 203, rows: 44 }, _sessionGeometryRuntime: runtime };
  const recordContext = {
    window: { TerminalGeometryClaim },
    state: { _socketGeneration: 7 },
    _terminalGeometryMeasurementContextV2: () => ({
      socketGeneration: 7,
      layoutEpoch: 1,
      visibilityEpoch: 1,
      visible,
      termCols: 203,
      termRows: 44,
      containerWidth: 1600,
      containerHeight: 855,
    }),
    _sessionGeometrySnapshot: () => ({ measurement: runtime.measurement, correctionFence: 0 }),
    _sessionGeometryRuntimeFor: () => runtime,
    _sendTerminalGeometryClaimV2: (session, id) => {
      const measurement = runtime.measurement;
      session._terminalGeometryClaimAwaitingV2 = {
        measurementId: measurement.measurementId,
        claimKey: `7:${measurement.measurementId}:0:activation`,
      };
      return true;
    },
    _syncTerminalInputOwnership() {},
    _resumeStateForSession: () => null,
  };
  const record = buildFn('_recordTerminalFitMeasurement', recordContext);
  assert.equal(record(s, 'sess-1', { cols: 203, rows: 44 }), null, 'hidden geometry cannot become a valid proof');
  assert.equal(s._terminalGeometryClaimAwaitingV2, undefined);

  visible = true;
  s._geometryReclaimOnVisible = true;
  s._geometryReclaimOnVisibleSince = 1000;
  const backstop = buildFn('_evaluateGeometryReclaimOnVisibleBackstop', {
    _reclaimGeometryAfterRevoke(session, id, reason) {
      return buildFn('_reclaimGeometryAfterRevoke', {
        Date: { now: () => 5000 },
        state: { _socketGeneration: 7 },
        GEOMETRY_REVOKE_RECLAIM_WINDOW_MS: 30_000,
        GEOMETRY_REVOKE_RECLAIM_MAX: 3,
        _recordTerminalFitMeasurement: record,
        _reportResumeBeacon() {},
      })(session, id, reason);
    },
    send() {},
  });

  assert.equal(backstop(s, 2000), true);
  assert.equal(s._geometryReclaimOnVisible, true);
  assert.equal(runtime.measurement.socketGeneration, 7);
  assert.match(s._terminalGeometryClaimAwaitingV2.claimKey, /^7:\d+:0:activation$/);
});

test('keyboard gate: after a revoke sets access read-only, _requestTerminalGeometryOwnershipForInput re-requests the lease', () => {
  const claimCalls = [];
  const s = {
    _id: 'sess-1',
    term: { cols: 0, rows: 0 },
  };
  const context = {
    state: { ws: { readyState: 1, _ctmHelloReceived: true } },
    _sessionGeometrySnapshot: () => ({ access: 'read-only' }),
    _terminalLocalFitProposal: () => null,
    _sendTerminalGeometryClaimV2: (sess, id, intent) => { claimCalls.push({ id, intent }); return true; },
  };
  const requestOwnership = buildFn('_requestTerminalGeometryOwnershipForInput', context);

  const result = requestOwnership(s, 'sess-1', 'keyboard');

  assert.equal(result, true, 'a read-only session re-requests the lease on keyboard input');
  assert.equal(claimCalls.length, 1);
  assert.equal(claimCalls[0].id, 'sess-1');
  assert.equal(claimCalls[0].intent, 'keyboard');
});

test('keyboard gate: an owner-access session makes no re-claim (nothing to recover)', () => {
  const claimCalls = [];
  const s = { _id: 'sess-1', term: { cols: 80, rows: 24 } };
  const context = {
    state: { ws: { readyState: 1, _ctmHelloReceived: true } },
    _sessionGeometrySnapshot: () => ({ access: 'owner' }),
    _terminalLocalFitProposal: () => null,
    _sendTerminalGeometryClaimV2: (sess, id, intent) => { claimCalls.push({ id, intent }); return true; },
  };
  const requestOwnership = buildFn('_requestTerminalGeometryOwnershipForInput', context);

  const result = requestOwnership(s, 'sess-1', 'keyboard');

  assert.equal(result, false, 'an owner-access session has nothing to reclaim');
  assert.equal(claimCalls.length, 0);
});

test('an ACCEPTED claim ack on a read-only session writes access back to owner', () => {
  const { runtime, calls } = makeGeometryRuntimeSpy({ access: 'read-only' });
  runtime.setOwnerGeneration = () => {};
  runtime.setLease = () => {};
  const s = { _id: 'sess-1', _terminalGeometryClaimAwaitingV2: { measurementId: 7, socketGeneration: 3, expectedOwnerGeneration: 1 }, _terminalGeometryPendingResizeV2: null };
  const resizes = [];
  const settleFits = [];
  const context = {
    window: { TerminalGeometryClaimAck: require('../public/js/terminal-geometry-claim-ack.js') },
    state: { sessions: new Map([['sess-1', s]]), _socketGeneration: 3, activeTab: 'sess-1' },
    document: { visibilityState: 'visible' },
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ access: runtime.access }),
    _sessionGeometryRuntimeFor: () => runtime,
    _onTerminalGeometryClaimAckResetV2: () => false,
    _applyTerminalActivationGrid: () => true,
    _sendTerminalResizeIfChanged: (sess, id, reason) => resizes.push(reason),
    _scheduleTerminalActivationSettleFit: (sess, id) => settleFits.push({ sess, id }),
    _sendTerminalGeometryClaimV2: () => {},
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => null,
  };
  s._sessionGeometryRuntime = runtime;
  const onAck = buildFn('_onTerminalGeometryClaimAckV2', context);
  const accepted = onAck({ id: 'sess-1', disposition: 'accepted', reason: 'accepted', measurementId: 7, expectedOwnerGeneration: 1, socketGeneration: 3, ownerGeneration: 2, committedGrid: { cols: 200, rows: 44 } });
  assert.equal(accepted, true, 'the ack must evaluate as accepted (fix the fixture if the ack module changed)');
  assert.deepEqual(calls.setAccess, ['owner'], 'accepted ack on a read-only session must write access=owner');
  assert.ok(resizes.includes('viewer-role-primary'), 'promotion still starts a new owner activation');
  assert.deepEqual(settleFits, [{ sess: s, id: 'sess-1' }],
    'promotion must schedule the existing guarded settle fit even if the incumbent resize is same-as-last');
});

test('reclaim settle: exact accepted ACK schedules one guarded settle after role callback already restored owner access', () => {
  const { runtime, calls } = makeGeometryRuntimeSpy({ access: 'owner' });
  runtime.setOwnerGeneration = () => {};
  runtime.setLease = () => {};
  const s = {
    _id: 'sess-1',
    _terminalGeometryClaimAwaitingV2: {
      measurementId: 7,
      socketGeneration: 3,
      expectedOwnerGeneration: 1,
      claimKey: '3:7:1:activation',
    },
    _terminalGeometryPendingResizeV2: null,
    _revokeReclaimTimestamps: [500],
    _geometryReclaimOnVisible: true,
  };
  s._sessionGeometryRuntime = runtime;
  const settleFits = [];
  const context = {
    window: { TerminalGeometryClaimAck: require('../public/js/terminal-geometry-claim-ack.js') },
    state: { sessions: new Map([['sess-1', s]]), _socketGeneration: 3, activeTab: 'sess-1' },
    document: { visibilityState: 'visible' },
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ access: runtime.access }),
    _sessionGeometryRuntimeFor: () => runtime,
    _onTerminalGeometryClaimAckResetV2: () => false,
    _applyTerminalActivationGrid: () => true,
    _sendTerminalResizeIfChanged: () => {},
    _scheduleTerminalActivationSettleFit: (session, id) => settleFits.push({ session, id }),
    _sendTerminalGeometryClaimV2: () => {},
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => null,
  };
  const originalAwaiting = s._terminalGeometryClaimAwaitingV2;
  let clock = 1000;
  const reclaim = buildFn('_reclaimGeometryAfterRevoke', {
    state: context.state, Date: { now: () => clock },
    GEOMETRY_REVOKE_RECLAIM_MAX: 3, GEOMETRY_REVOKE_RECLAIM_WINDOW_MS: 30_000,
    _recordTerminalFitMeasurement() { assert.fail('an unresolved claim must not be superseded by a backstop measurement'); },
    _reportResumeBeacon() { assert.fail('borrowing an existing claim is not a new handoff'); },
  });
  for (clock of [1000, 5000, 29000]) {
    assert.equal(reclaim(s, 'sess-1', 'geometry-reclaim-forced'), false);
    assert.strictEqual(s._terminalGeometryClaimAwaitingV2, originalAwaiting);
    assert.deepEqual(s._revokeReclaimTimestamps, [500], 'waiting for the ACK spends no retry quota');
    assert.equal(s._geometryReclaimOnVisible, true);
  }
  assert.deepEqual(s._geometryReclaimSettleFitV2,
    { socketGeneration: 3, measurementId: 7, claimKey: '3:7:1:activation' },
    'the existing claim inherits the settle obligation without being sent again');
  const onAck = buildFn('_onTerminalGeometryClaimAckV2', context);
  const stale = onAck({
    id: 'sess-1', disposition: 'accepted', reason: 'accepted', measurementId: 7,
    expectedOwnerGeneration: 1, socketGeneration: 2, ownerGeneration: 2,
    committedGrid: { cols: 148, rows: 44 },
  });
  assert.equal(stale, false, 'a stale ACK cannot consume the live reclaim proof');
  assert.equal(s._geometryReclaimSettleFitV2.measurementId, 7);
  assert.deepEqual(settleFits, []);
  const accepted = onAck({
    id: 'sess-1', disposition: 'accepted', reason: 'accepted', measurementId: 7,
    expectedOwnerGeneration: 1, socketGeneration: 3, ownerGeneration: 2,
    committedGrid: { cols: 148, rows: 44 },
  });

  assert.equal(onAck({
    id: 'sess-1', disposition: 'accepted', reason: 'accepted', measurementId: 7,
    expectedOwnerGeneration: 1, socketGeneration: 3, ownerGeneration: 2,
    committedGrid: { cols: 148, rows: 44 },
  }), false, 'the duplicate ACK has no live awaiting claim to match');
  assert.equal(accepted, true);
  assert.deepEqual(calls.setAccess, [], 'the role callback already owns access; ACK must not require a second promotion');
  assert.deepEqual(settleFits, [{ session: s, id: 'sess-1' }],
    'the guarded settle fit converges the already-owner terminal to its live proposal');
  assert.equal(s._geometryReclaimSettleFitV2, null, 'the exact accepted proof is consumed');
  assert.equal(s._geometryReclaimOnVisible, false, 'only the exact accepted reclaim proof consumes the visible recovery debt');
});

// A `retained`/`live-owner-retained` ack stores
// `_terminalReadOnlyActivationGrantV2` but never wrote `access` to 'read-only', so a second
// viewer whose claim is acked this way sits at 'pending' forever and
// wedge-two-viewer.spec.js's waitForReadOnlyReady (geometryAccess: 'read-only') times out.
function buildRetainedAckContext(runtime, s, extra) {
  return Object.assign({
    window: { TerminalGeometryClaimAck: require('../public/js/terminal-geometry-claim-ack.js') },
    state: { sessions: new Map([['sess-1', s]]), _socketGeneration: 3, activeTab: 'sess-1' },
    document: { visibilityState: 'visible' },
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ access: runtime.access }),
    _sessionGeometryRuntimeFor: () => runtime,
    _onTerminalGeometryClaimAckResetV2: () => false,
    _applyTerminalActivationGrid: () => true,
    _sendTerminalResizeIfChanged: () => {},
    _sendTerminalGeometryClaimV2: () => {},
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => null,
  }, extra || {});
}

test('a retained/live-owner-retained ack on a pending session writes access=read-only and stores the grant', () => {
  const { runtime, calls } = makeGeometryRuntimeSpy({ access: 'pending' });
  runtime.setOwnerGeneration = () => {};
  runtime.setLease = () => {};
  const s = {
    _id: 'sess-1',
    _terminalGeometryClaimAwaitingV2: { measurementId: 7, socketGeneration: 3, expectedOwnerGeneration: 1 },
    _terminalGeometryPendingResizeV2: null,
  };
  s._sessionGeometryRuntime = runtime;
  const context = buildRetainedAckContext(runtime, s);
  const onAck = buildFn('_onTerminalGeometryClaimAckV2', context);

  const accepted = onAck({
    id: 'sess-1',
    disposition: 'retained',
    reason: 'live-owner-retained',
    measurementId: 7,
    expectedOwnerGeneration: 1,
    socketGeneration: 3,
    ownerGeneration: 2,
    committedGrid: { cols: 148, rows: 44 },
  });

  assert.equal(accepted, false, 'a retained ack never reports accepted');
  assert.deepEqual(calls.setAccess, ['read-only'], 'a retained/live-owner-retained ack must settle access=read-only, not leave it pending');
  assert.deepEqual(
    s._terminalReadOnlyActivationGrantV2,
    { socketGeneration: 3, ownerGeneration: 2, cols: 148, rows: 44 },
    'the read-only activation grant must still be recorded',
  );
});

test('a retained/live-owner-retained ack with an empty committedGrid stores no grant and does not write access', () => {
  const { runtime, calls } = makeGeometryRuntimeSpy({ access: 'pending' });
  runtime.setOwnerGeneration = () => {};
  runtime.setLease = () => {};
  const s = {
    _id: 'sess-1',
    _terminalGeometryClaimAwaitingV2: { measurementId: 7, socketGeneration: 3, expectedOwnerGeneration: 1 },
    _terminalGeometryPendingResizeV2: null,
  };
  s._sessionGeometryRuntime = runtime;
  const context = buildRetainedAckContext(runtime, s);
  const onAck = buildFn('_onTerminalGeometryClaimAckV2', context);

  onAck({
    id: 'sess-1',
    disposition: 'retained',
    reason: 'live-owner-retained',
    measurementId: 7,
    expectedOwnerGeneration: 1,
    socketGeneration: 3,
    ownerGeneration: 2,
    committedGrid: { cols: 0, rows: 0 },
  });

  assert.deepEqual(calls.setAccess, [], 'no grid means no grant, so access must not be written');
  assert.equal(s._terminalReadOnlyActivationGrantV2, null, 'no grant recorded when the committed grid is empty');
});

// Storing the grant alone never moved s.term -- this viewer's own local fit can race
// ahead of this ack and land the term at its OWN viewport fit, which this branch otherwise
// leaves uncorrected until an unrelated later event fixes it (or never does).
test('a retained/live-owner-retained ack re-adopts the grant grid through _applyTerminalActivationGrid', () => {
  const { runtime, calls } = makeGeometryRuntimeSpy({ access: 'pending' });
  runtime.setOwnerGeneration = () => {};
  runtime.setLease = () => {};
  const s = {
    _id: 'sess-1',
    _terminalGeometryClaimAwaitingV2: { measurementId: 7, socketGeneration: 3, expectedOwnerGeneration: 1 },
    _terminalGeometryPendingResizeV2: null,
    term: { cols: 94, rows: 25 },
  };
  s._sessionGeometryRuntime = runtime;
  const applyCalls = [];
  const context = buildRetainedAckContext(runtime, s, {
    _applyTerminalActivationGrid(session, grid) {
      applyCalls.push({ session, grid });
      session.term.cols = grid.cols;
      session.term.rows = grid.rows;
      return true;
    },
  });
  const onAck = buildFn('_onTerminalGeometryClaimAckV2', context);

  onAck({
    id: 'sess-1',
    disposition: 'retained',
    reason: 'live-owner-retained',
    measurementId: 7,
    expectedOwnerGeneration: 1,
    socketGeneration: 3,
    ownerGeneration: 2,
    committedGrid: { cols: 148, rows: 44 },
  });

  assert.equal(applyCalls.length, 1, 'the grant grid must be re-adopted through the chokepoint exactly once');
  assert.deepEqual(applyCalls[0].grid, { cols: 148, rows: 44 });
  assert.deepEqual(
    { cols: s.term.cols, rows: s.term.rows },
    { cols: 148, rows: 44 },
    'the viewer must end at the owner/PTY grid, not its own prior fit',
  );
});

test('an empty committedGrid stores no grant and never calls _applyTerminalActivationGrid', () => {
  const { runtime } = makeGeometryRuntimeSpy({ access: 'pending' });
  runtime.setOwnerGeneration = () => {};
  runtime.setLease = () => {};
  const s = {
    _id: 'sess-1',
    _terminalGeometryClaimAwaitingV2: { measurementId: 7, socketGeneration: 3, expectedOwnerGeneration: 1 },
    _terminalGeometryPendingResizeV2: null,
    term: { cols: 94, rows: 25 },
  };
  s._sessionGeometryRuntime = runtime;
  const applyCalls = [];
  const context = buildRetainedAckContext(runtime, s, {
    _applyTerminalActivationGrid(...args) { applyCalls.push(args); return true; },
  });
  const onAck = buildFn('_onTerminalGeometryClaimAckV2', context);

  onAck({
    id: 'sess-1',
    disposition: 'retained',
    reason: 'live-owner-retained',
    measurementId: 7,
    expectedOwnerGeneration: 1,
    socketGeneration: 3,
    ownerGeneration: 2,
    committedGrid: { cols: 0, rows: 0 },
  });

  assert.equal(applyCalls.length, 0, 'no grant means nothing to re-adopt');
});

test('reclaim: the shared 3-per-30s budget blocks a fourth handoff and admits one after its window expires', () => {
  let now = 5000;
  let measurementId = 0;
  const s = { _id: 'sess-1', term: { cols: 203, rows: 44 } };
  const context = {
    Date: { now: () => now },
    state: { _socketGeneration: 7 },
    GEOMETRY_REVOKE_RECLAIM_WINDOW_MS: 30_000,
    GEOMETRY_REVOKE_RECLAIM_MAX: 3,
    _recordTerminalFitMeasurement: (session) => {
      measurementId += 1;
      session._terminalGeometryClaimAwaitingV2 = {
        measurementId,
        claimKey: `7:${measurementId}:0:activation`,
      };
      return { measurementId };
    },
    _reportResumeBeacon() {},
  };
  const reclaim = buildFn('_reclaimGeometryAfterRevoke', context);

  assert.equal(reclaim(s, 'sess-1', 'first'), true);
  now += 1;
  s._terminalGeometryClaimAwaitingV2 = null;
  assert.equal(reclaim(s, 'sess-1', 'second'), true);
  now += 1;
  s._terminalGeometryClaimAwaitingV2 = null;
  assert.equal(reclaim(s, 'sess-1', 'third'), true);
  now += 1;
  s._terminalGeometryClaimAwaitingV2 = null;
  assert.equal(reclaim(s, 'sess-1', 'fourth'), false, 'the fourth current-window handoff is rate limited');
  assert.equal(s._revokeReclaimTimestamps.length, 3);

  now += 30_000;
  assert.equal(reclaim(s, 'sess-1', 'next-window'), true, 'a fresh window admits a recovery handoff');
  assert.equal(s._revokeReclaimTimestamps.length, 1, 'expired timestamps are pruned before recording the fresh handoff');
});


test('activation settle fit retries once after either bootstrap hold releases', () => {
  for (const holdField of ['_terminalBootstrapPending', '_terminalBootstrapGridLeaseActive']) {
    const timers = new Map();
    let nextTimer = 0;
    const fits = [];
    const repaints = [];
    const s = {
      term: { cols: 120, rows: 30 },
      fitAddon: {},
      [holdField]: true,
    };
    const context = {
      state: { activeTab: 'sess-1' },
      isSessionVisibleInSplit: () => false,
      clearTimeout(timer) { timers.delete(timer); },
      setTimeout(callback) {
        const timer = ++nextTimer;
        timers.set(timer, callback);
        return timer;
      },
      _terminalBootstrapGridLeaseActive: (session) => session._terminalBootstrapGridLeaseActive === true,
      _codexNativeComposerLayoutHoldActive: () => false,
      _terminalInputDisplayHoldActive: () => false,
      _claudeTuiResizeHoldActive: () => false,
      _deferTerminalMutationForRenderController: () => false,
      _clientAgentTypeForSession: () => 'claude',
      _activeTerminalHasFocus: () => false,
      _terminalLocalFitProposal: () => ({ cols: 148, rows: 44 }),
      _fitTerminalPreservingViewport(session) {
        fits.push(true);
        session.term.cols = 148;
        session.term.rows = 44;
      },
      _normalizeTerminalColsToFitBaseline() {},
      _repaintTerminalViewport() { repaints.push(true); },
      _recordActivationSettleNoop() { assert.fail('the released retry must fit the pending proposal'); },
    };
    const schedule = buildFn('_scheduleTerminalActivationSettleFit', context);
    const runOneTimer = () => {
      assert.equal(timers.size, 1, holdField + ' keeps exactly one retry scheduled');
      const [timer, callback] = timers.entries().next().value;
      timers.delete(timer);
      callback();
    };

    schedule(s, 'sess-1');
    runOneTimer();

    assert.deepEqual(fits, [], holdField + ' suppresses fit while bootstrap owns the grid');
    assert.deepEqual(repaints, [], holdField + ' suppresses repaint while bootstrap owns the grid');
    assert.equal(timers.size, 1, holdField + ' re-arms one settle retry');

    s[holdField] = false;
    runOneTimer();

    assert.equal(fits.length, 1, 'the released retry fits once');
    assert.equal(repaints.length, 1, 'the released retry repaints once');
    assert.equal(timers.size, 0, 'the completed retry leaves no further timer');
  }
});
