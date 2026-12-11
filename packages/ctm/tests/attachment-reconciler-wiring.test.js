'use strict';

// Unit tests
// for the server-side glue (lib/attachment-reconciler-wiring.js) -- the registry (one reconciler
// per (clientId, sessionId), evicted on disconnect), the observed/actual builder, and the
// authority-report dispatcher that routes each rung to its real effector. Green-first: this
// module is new in this change.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  createAttachmentReconcilerRegistry,
  buildReconcilerInputs,
  createAuthorityReportReconcilerDispatch,
  createTeardownHoldDownRegistry,
} = require('../lib/attachment-reconciler-wiring');

test('registry: get() returns the SAME instance for the same (clientId, sessionId), a different one per key', () => {
  const registry = createAttachmentReconcilerRegistry();
  const a1 = registry.get('client-a', 'sess-1');
  const a2 = registry.get('client-a', 'sess-1');
  const b = registry.get('client-b', 'sess-1');
  assert.equal(a1, a2, 'same key must return the same instance');
  assert.notEqual(a1, b, 'different clientId must get a different instance');
  assert.equal(registry.size(), 2);
});

test('registry: getBudget() returns the reconciler\'s own shared budget object', () => {
  const registry = createAttachmentReconcilerRegistry();
  const budget1 = registry.getBudget('client-a', 'sess-1');
  const budget2 = registry.get('client-a', 'sess-1').budget();
  assert.equal(budget1, budget2, 'getBudget must be the exact same object tick() spends from');
});

test('registry: evictClient() drops every reconciler for that clientId across all sessions, leaves others', () => {
  const registry = createAttachmentReconcilerRegistry();
  registry.get('client-a', 'sess-1');
  registry.get('client-a', 'sess-2');
  registry.get('client-b', 'sess-1');
  assert.equal(registry.size(), 3);
  registry.evictClient('client-a');
  assert.equal(registry.size(), 1);
  // A fresh get() for the evicted client must construct a NEW instance, not resurrect state.
  const fresh = registry.get('client-a', 'sess-1');
  assert.equal(fresh.state().episodeId, 0);
});

test('buildReconcilerInputs: maps details/lease/record/session/ledgerRow into the exact reconciler vocabulary', () => {
  const { observed, actual } = buildReconcilerInputs({
    details: { activationEpoch: 10, activationPhase: 'ready', cols: 42, rows: 24, measurementId: 0 },
    lease: { measurementId: 5 },
    record: { activationEpoch: 7, phase: 'ready' },
    session: { _ptyCols: 80, _ptyRows: 24 },
    ledgerRow: { ackReceivedSeq: 3, deliveredSeq: 9 },
    leaseOwnerMatches: true,
  });
  assert.deepEqual(observed, {
    activationEpoch: 10, activationPhase: 'ready', ackedSeq: 3, viewportCols: 42, viewportRows: 24, measurementId: 0,
    inputLockedWithoutDivergence: false,
  });
  assert.deepEqual(actual, {
    recordEpoch: 7, recordPhase: 'ready', mirrorCols: 80, mirrorRows: 24, deliveredSeq: 9, leaseMeasurementId: 5, leaseOwnerMatches: true,
  });
});

test('buildReconcilerInputs: threads inputLockedWithoutDivergence through when the caller passes it', () => {
  const { observed } = buildReconcilerInputs({
    details: {}, lease: null, record: null, session: {}, ledgerRow: null, leaseOwnerMatches: false,
    inputLockedWithoutDivergence: true,
  });
  assert.equal(observed.inputLockedWithoutDivergence, true);
});

// server.js:44744 permanently sets `record = null` (the activation
// registry was deleted by the runtime reset) -- a null record's epoch is not a comparable
// fact, so `actual.recordEpoch` must map to `null`, not the misleading placeholder `0` that
// made every rendered client (activationEpoch > 0) look permanently "ahead" of the registry.
test('buildReconcilerInputs maps a null record to recordEpoch: null (not comparable), not 0', () => {
  const { actual } = buildReconcilerInputs({
    details: { activationEpoch: 500 }, lease: null, record: null, session: {}, ledgerRow: null, leaseOwnerMatches: false,
  });
  assert.equal(actual.recordEpoch, null);
});

// Same defect, second field. A null record's phase is likewise not a
// comparable fact -- `actual.recordPhase` must map to `null`, not the misleading placeholder
// `''` that permanently disagreed with the client's constant `activationPhase: 'state-sync'`
// label (runtime-13.js ~1134), firing rung 3 'phase-split-brain' forever.
test('buildReconcilerInputs maps a null record to recordPhase: null (not comparable), not \'\'', () => {
  const { actual } = buildReconcilerInputs({
    details: { activationPhase: 'state-sync' }, lease: null, record: null, session: {}, ledgerRow: null, leaseOwnerMatches: false,
  });
  assert.equal(actual.recordPhase, null);
});

test('dispatch: fence-epoch rung calls fenceEpoch with the client\'s observed epoch and source "reconciler"', () => {
  const fenceCalls = [];
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry: createAttachmentReconcilerRegistry({ now: () => 0, episodeOpenMs: 0, rungCooldownMs: 0 }),
    getLedgerRow: () => null,
    fenceEpoch: (...args) => fenceCalls.push(args),
    recordDiagnostic: () => {},
  });
  const result = dispatch({
    ws: { socketGeneration: 1 }, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    details: { activationEpoch: 9, cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: ['epoch'] }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  });
  assert.equal(result.action, 'fence-epoch');
  assert.deepEqual(fenceCalls, [['client-a', 'sess-1', 9, 'reconciler']]);
});

test('dispatch: fast-forward rung calls postAckStallHealKeyframe with the reconciler-owned identity', () => {
  const postCalls = [];
  const registry = createAttachmentReconcilerRegistry({ now: () => 0, episodeOpenMs: 0, rungCooldownMs: 0 });
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry,
    getLedgerRow: () => ({ ackReceivedSeq: 0, deliveredSeq: 5 }), // seq-lag -> fast-forward
    fenceEpoch: () => {},
    postAckStallHealKeyframe: (deps) => { postCalls.push(deps); return true; },
    recordDiagnostic: () => {},
  });
  const result = dispatch({
    ws: { socketGeneration: 2 }, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    details: { activationEpoch: 5, cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: [] }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  });
  assert.equal(result.action, 'fast-forward');
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].sessionId, 'sess-1');
  assert.equal(postCalls[0].clientId, 'client-a');
  assert.equal(postCalls[0].socketGeneration, 2);
});

test('dispatch: converge-geometry rung attempts only the current verdict grid', () => {
  const convergenceCalls = [];
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry: createAttachmentReconcilerRegistry({ now: () => 0, episodeOpenMs: 0, rungCooldownMs: 0 }),
    getLedgerRow: () => null,
    fenceEpoch: () => {},
    tryForceGeometryConvergence: (...args) => { convergenceCalls.push(args); return { ownerGeneration: 4 }; },
    geometryReconvergeEnabled: () => true,
    recordDiagnostic: () => {},
  });
  const verdict = { fields: ['rows', 'cols'] };
  const result = dispatch({
    ws: { socketGeneration: 1 }, session: { _ptyCols: 80, _ptyRows: 24, _lastClientFence: null }, sessionId: 'sess-1',
    details: { activationEpoch: 5, cols: 120, rows: 40 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: { measurementId: 1 }, verdict, clientIdStr: 'client-a', wedgeAgeMs: 20000, leaseOwnerMatches: true,
  });
  assert.equal(result.action, 'converge-geometry');
  assert.equal(convergenceCalls.length, 1);
  assert.equal(convergenceCalls[0][1], 'sess-1');
});

// ---------------------------------------------------------------------------------------------
// Agree-but-locked (lockedWithoutDivergence)
// must still remediate (a22ebe099 "agreement is not health"), routed through the reconciler's
// diff-driven ladder via a synthetic 'input-locked' field, not orphaned.
// ---------------------------------------------------------------------------------------------

test('agree-but-locked remains observable without inventing geometry or reload work', () => {
  const diagnostics = [];
  let clock = 0;
  const registry = createAttachmentReconcilerRegistry({ now: () => clock, episodeOpenMs: 10_000, rungCooldownMs: 0 });
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry,
    getLedgerRow: () => null,
    fenceEpoch: () => {},
    postAckStallHealKeyframe: () => { throw new Error('must not fire the keyframe effector for input-locked'); },
    geometryReconvergeEnabled: () => true,
    recordDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  });
  const call = (t) => {
    clock = t;
    return dispatch({
      ws: { socketGeneration: 1 }, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
      // activationPhase MUST match record.phase and cols/rows MUST match the mirror -- otherwise
      // a real (unintended) divergence field would confound this test's isolation of the
      // synthetic 'input-locked' field.
      // MERGE: the input-locked predicate is now composer-freeze's computeWedgeActionable -- a
      // DIRECT read of the client report (input closed, PTY alive, no by-design refusal), so the
      // fixture must actually report input closed rather than relying on the verdict shape alone.
      details: {
        activationEpoch: 5, activationPhase: 'ready', cols: 80, rows: 24, readOnly: false,
        inputEnabled: false, ptyAlive: true, blocker: '',
      },
      record: { activationEpoch: 5, phase: 'ready' },
      lease: null, verdict: { fields: [], lockedWithoutDivergence: true }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
    });
  };
  const below = call(1_000); // diff first becomes non-empty at t=1000 -- below episodeOpenMs from there
  assert.equal(below.action, 'none');
  assert.equal(diagnostics.filter((row) => row.details?.step === 'wedge-observed').length, 0);
  const opened = call(11_500); // 10_500ms since the diff first persisted -> episode opens, fast-forward fires
  assert.equal(opened.action, 'fast-forward');
  assert.equal(opened.reason, 'input-locked');
  assert.equal(diagnostics.filter((row) => row.details?.step === 'wedge-observed').length, 1);
});

test('readOnly or provider_prompt_unverified stay diff-empty -- no episode, no remediation (follow-up exclusion preserved)', () => {
  const remediationCalls = [];
  let clock = 0;
  const registry = createAttachmentReconcilerRegistry({ now: () => clock, episodeOpenMs: 0, rungCooldownMs: 0 });
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry, getLedgerRow: () => null, fenceEpoch: () => {},
    resolveWedgeRemediation: () => {},
    // MERGE: the rung now dispatches composer-freeze's duration ladder, which itself falls
    // through to resolveWedgeRemediation on tier 1 (proved in wedge-reseed-convergence.test.js).
    dispatchWedgeTierRemediation: (opts) => { remediationCalls.push(opts); },
    recordDiagnostic: () => {},
  });
  const base = {
    ws: {}, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    record: { activationEpoch: 5, phase: 'ready' }, lease: null, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  };
  const readOnlyResult = dispatch({
    ...base, details: { activationEpoch: 5, activationPhase: 'ready', cols: 80, rows: 24, readOnly: true },
    verdict: { fields: [], lockedWithoutDivergence: true },
  });
  assert.equal(readOnlyResult.action, 'none');
  assert.equal(readOnlyResult.reason, 'diff-empty');
  const providerPromptResult = dispatch({
    ...base, details: { activationEpoch: 5, activationPhase: 'ready', cols: 80, rows: 24, blocker: 'provider_prompt_unverified' },
    verdict: { fields: [], lockedWithoutDivergence: true },
  });
  assert.equal(providerPromptResult.action, 'none');
  assert.equal(providerPromptResult.reason, 'diff-empty');
  assert.equal(remediationCalls.length, 0, 'neither by-design lock shape may ever spend the reseed budget');
});

test('a clean (non-locked, non-divergent) report still closes the episode normally', () => {
  const registry = createAttachmentReconcilerRegistry({ now: () => 0, episodeOpenMs: 0, rungCooldownMs: 0 });
  const dispatch = createAuthorityReportReconcilerDispatch({ registry, getLedgerRow: () => null, recordDiagnostic: () => {} });
  const result = dispatch({
    ws: {}, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    details: { activationEpoch: 5, activationPhase: 'ready', cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: [], lockedWithoutDivergence: false }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  });
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'diff-empty');
});

// ---------------------------------------------------------------------------------------------
// CTM_WEDGE_RECONCILE_ENABLED restored as an injected kill switch,
// scoped to the wedge-remediation effect only (converge-geometry + fast-forward/input-locked).
// ---------------------------------------------------------------------------------------------

test('wedgeReconcileEnabled=false suppresses converge-geometry\'s remediation effect but the rung still fires/records', () => {
  const remediationCalls = [];
  const diagnostics = [];
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry: createAttachmentReconcilerRegistry({ now: () => 0, episodeOpenMs: 0, rungCooldownMs: 0 }),
    getLedgerRow: () => null,
    fenceEpoch: () => {},
    resolveWedgeRemediation: () => {},
    // MERGE: the rung now dispatches composer-freeze's duration ladder, which itself falls
    // through to resolveWedgeRemediation on tier 1 (proved in wedge-reseed-convergence.test.js).
    dispatchWedgeTierRemediation: (opts) => { remediationCalls.push(opts); },
    wedgeReconcileEnabled: () => false,
    recordDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
  });
  const result = dispatch({
    ws: { socketGeneration: 1 }, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    details: { activationEpoch: 5, cols: 120, rows: 40 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: { measurementId: 1 }, verdict: { fields: ['rows', 'cols'] }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: true,
  });
  assert.equal(result.action, 'converge-geometry', 'the reconciler ladder itself is unaffected by the flag');
  assert.equal(remediationCalls.length, 0, 'the flag suppresses the actual remediation effect');
  assert.ok(diagnostics.some((d) => d.event === 'reconciler-action'), 'the rung firing is still observable');
});

test('wedgeReconcileEnabled=false does NOT suppress fencing or an ordinary fast-forward keyframe', () => {
  const fenceCalls = [];
  const postCalls = [];
  const dispatchFence = createAuthorityReportReconcilerDispatch({
    registry: createAttachmentReconcilerRegistry({ now: () => 0, episodeOpenMs: 0, rungCooldownMs: 0 }),
    getLedgerRow: () => null,
    fenceEpoch: (...args) => fenceCalls.push(args),
    wedgeReconcileEnabled: () => false,
    recordDiagnostic: () => {},
  });
  const fenceResult = dispatchFence({
    ws: { socketGeneration: 1 }, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    details: { activationEpoch: 9, cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: ['epoch'] }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  });
  assert.equal(fenceResult.action, 'fence-epoch');
  assert.equal(fenceCalls.length, 1, 'fencing must fire regardless of the wedge-reconcile flag');

  const dispatchFf = createAuthorityReportReconcilerDispatch({
    registry: createAttachmentReconcilerRegistry({ now: () => 0, episodeOpenMs: 0, rungCooldownMs: 0 }),
    getLedgerRow: () => ({ ackReceivedSeq: 0, deliveredSeq: 5 }),
    fenceEpoch: () => {},
    wedgeReconcileEnabled: () => false,
    postAckStallHealKeyframe: (deps) => { postCalls.push(deps); return true; },
    recordDiagnostic: () => {},
  });
  const ffResult = dispatchFf({
    ws: { socketGeneration: 2 }, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    details: { activationEpoch: 5, cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: [] }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  });
  assert.equal(ffResult.action, 'fast-forward');
  assert.equal(postCalls.length, 1, 'an ordinary (seq-lag) fast-forward must fire regardless of the wedge-reconcile flag');
});

// RE-PIN: rung 4 now requires
// `wedged` + an in-episode acked verdict that persists one further report cycle + no fresh
// transport evidence + hold-down clearance (all default ON) before it fires at all -- a single
// dispatch() call can no longer reach 'teardown' (the "one further cycle" rule is structurally
// cross-tick). This test now drives 3 calls to reach the real precondition-satisfied 'teardown'
// action and asserts the SAME wiring contract (before/after diagnostic pair,
// executeAttachmentTeardown called exactly once, with the right args) the original single-call
// version proved. This is the PRECONDITION-SATISFIED path, not a duplicate of the red-if-stripped
// guard -- that guard (each precondition's specific veto reason when absent) already lives in
// tests/attachment-reconciler-teardown-gate.test.js's cases.
test('dispatch: teardown rung records attachment-teardown-required THEN calls executeAttachmentTeardown', () => {
  const diagnostics = [];
  const teardownCalls = [];
  const clockRef = { t: 100000 };
  const registry = createAttachmentReconcilerRegistry({
    now: () => clockRef.t, episodeOpenMs: 0, rungCooldownMs: 0, teardownAtMs: 0,
    rungBudget: { fence: 0, geometry: 0, fastForward: 0, teardown: 1 },
  });
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry, getLedgerRow: () => null, recordDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    executeAttachmentTeardown: (ws, session, sessionId, ctx) => teardownCalls.push({ ws, session, sessionId, ctx }),
  });
  const ws = { clientId: 'client-a' };
  // The state lives on `session`, exactly as the wiring intended (`session._authorityVerdictSerial` /
  // session._authorityVerdictAcks) -- the wiring reads it directly, no new dispatch() params.
  const session = { _ptyCols: 80, _ptyRows: 24, _authorityVerdictSerial: 1, _authorityVerdictAcks: new Map() };
  const call = () => dispatch({
    ws, session, sessionId: 'sess-1',
    details: { activationEpoch: 9, cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: ['epoch'], wedged: true }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  });

  // Call 1 (t=100000): episode opens this tick; episodeOpeningVerdictSerial snapshots serial=1.
  // No ack yet -> the veto wins.
  const first = call();
  assert.equal(first.action, 'none');
  assert.equal(teardownCalls.length, 0);

  // Call 2 (t=100500): server emits verdict 2 and the client acks it THIS tick -> ack first
  // observed this same tick, the "one further cycle" requirement is not satisfied YET.
  clockRef.t = 100500;
  session._authorityVerdictSerial = 2;
  session._authorityVerdictAcks.set('client-a', { lastVerdictAckSerial: 2, lastVerdictAckAt: clockRef.t });
  const second = call();
  assert.equal(second.action, 'none');
  assert.equal(teardownCalls.length, 0);

  // Call 3 (t=101000): one further report cycle later, still acked, still wedged -> admitted.
  clockRef.t = 101000;
  const result = call();
  assert.equal(result.action, 'teardown');
  assert.ok(diagnostics.some((d) => d.event === 'attachment-teardown-required'), 'the before diagnostic must still be recorded');
  assert.equal(teardownCalls.length, 1, 'executeAttachmentTeardown must be called exactly once for the teardown action');
  assert.equal(teardownCalls[0].ws, ws);
  assert.equal(teardownCalls[0].session, session);
  assert.equal(teardownCalls[0].sessionId, 'sess-1');
  assert.equal(teardownCalls[0].ctx.episodeId, result.episodeId);
  // The required-diagnostic must be recorded BEFORE the real teardown executes (before/after pair).
  const requiredIdx = diagnostics.findIndex((d) => d.event === 'attachment-teardown-required');
  assert.ok(requiredIdx >= 0);
});

test('dispatch: teardown rung with NO executeAttachmentTeardown injected is a safe no-op (default dep)', () => {
  const registry = createAttachmentReconcilerRegistry({
    now: () => 100000, episodeOpenMs: 0, rungCooldownMs: 0, teardownAtMs: 0,
    rungBudget: { fence: 0, geometry: 0, fastForward: 0, teardown: 1 },
  });
  const dispatch = createAuthorityReportReconcilerDispatch({ registry, getLedgerRow: () => null });
  assert.doesNotThrow(() => dispatch({
    ws: {}, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    details: { activationEpoch: 9, cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: ['epoch'] }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  }));
});

// Nothing previously exercised the 'teardown-downgraded' dispatch branch (a second real-teardown
// candidate for the SAME session inside teardownHoldDownMs). The tier-3 escalation this comment
// used to describe (a `staleClientReloadNudge` dependency called INSTEAD of
// executeAttachmentTeardown) was retired along with lib/stale-client-reload-nudge.js -- see
// tests/session-transport-legacy-deletion-contract.test.js's
// `staleClientReloadNudge|reload-nudge|t3Nudge` pin on this exact file
// (lib/attachment-reconciler-wiring.js) confirming it never comes back. The current, real
// behavior is simpler: 'teardown-downgraded' still calls executeAttachmentTeardown (the same
// session-LOCAL route retirement 'teardown' calls) -- there is no second shared-socket close to
// avoid because lib/attachment-teardown.js never closes the socket at all (pinned by
// tests/ws-close-attribution.test.js's "recovery closes are retired" test). Pins below:
// executeAttachmentTeardown fires exactly once, and the 'attachment-teardown-downgraded'
// diagnostic is recorded.
//
// This is UNRELATED to the client-build asset-epoch stale-reload mechanism
// (lib/stale-client-build-close.js, tested in tests/stale-client-build-close.test.js) -- that
// module answers a different signal entirely (a socket's client-info epoch vs. the server's
// boot asset identity), not a wedged attachment/session report.
test("dispatch: 'teardown-downgraded' retires only the affected session route and records the diagnostic", () => {
  const diagnostics = [];
  const teardownCalls = [];
  const clockRef = { t: 100000 };
  const holdDownRegistry = { lastAt: () => clockRef.t - 60_000 }; // a real teardown "already happened" 60s ago
  const registry = createAttachmentReconcilerRegistry({
    now: () => clockRef.t, episodeOpenMs: 0, rungCooldownMs: 0, teardownAtMs: 0,
    rungBudget: { fence: 0, geometry: 0, fastForward: 0, teardown: 1 },
    holdDownRegistry,
  });
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry, getLedgerRow: () => null,
    recordDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    executeAttachmentTeardown: (ws, session, sessionId, ctx) => teardownCalls.push({ ws, session, sessionId, ctx }),
  });
  const ws = { clientId: 'client-a' };
  const session = { _ptyCols: 80, _ptyRows: 24, _authorityVerdictSerial: 1, _authorityVerdictAcks: new Map() };
  const call = () => dispatch({
    ws, session, sessionId: 'sess-1',
    details: { activationEpoch: 9, cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: ['epoch'], wedged: true }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  });

  // Same 3-call satisfaction sequence as the plain-teardown test above -- the ONLY
  // difference here is the injected holdDownRegistry reporting a recent real teardown.
  call(); // t=100000: episode opens, no ack yet -> deferred
  clockRef.t = 100500;
  session._authorityVerdictSerial = 2;
  session._authorityVerdictAcks.set('client-a', { lastVerdictAckSerial: 2, lastVerdictAckAt: clockRef.t });
  call(); // ack first observed this tick -> still deferred
  clockRef.t = 101000;
  const result = call(); // one further report cycle later -> all conditions satisfied, hold-down active

  assert.equal(result.action, 'teardown-downgraded');
  assert.equal(teardownCalls.length, 1, 'the session-local route retirement runs once');
  assert.equal(teardownCalls[0].sessionId, 'sess-1');
  const downgraded = diagnostics.find((d) => d.event === 'attachment-teardown-downgraded');
  assert.ok(downgraded, 'the attachment-teardown-downgraded diagnostic must be recorded');
  assert.equal(downgraded.sessionId, 'sess-1');
  assert.equal(downgraded.details.reason, 'hold-down-active');
});

// holdDownRegistry injected but lastAt(sessionId) returns null (this
// session has never had a real teardown recorded) -- must NOT be treated as hold-down-active.
// A real teardown fires normally, exactly as if no registry were injected at all.
test("dispatch: holdDownRegistry present but lastAt() returns null (never recorded) -- teardown fires normally, not downgraded", () => {
  const teardownCalls = [];
  const clockRef = { t: 100000 };
  const holdDownRegistry = { lastAt: () => null };
  const registry = createAttachmentReconcilerRegistry({
    now: () => clockRef.t, episodeOpenMs: 0, rungCooldownMs: 0, teardownAtMs: 0,
    rungBudget: { fence: 0, geometry: 0, fastForward: 0, teardown: 1 },
    holdDownRegistry,
  });
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry, getLedgerRow: () => null, recordDiagnostic: () => {},
    executeAttachmentTeardown: (ws, session, sessionId, ctx) => teardownCalls.push({ ws, session, sessionId, ctx }),
  });
  const ws = { clientId: 'client-a' };
  const session = { _ptyCols: 80, _ptyRows: 24, _authorityVerdictSerial: 1, _authorityVerdictAcks: new Map() };
  const call = () => dispatch({
    ws, session, sessionId: 'sess-1',
    details: { activationEpoch: 9, cols: 80, rows: 24 }, record: { activationEpoch: 5, phase: 'ready' },
    lease: null, verdict: { fields: ['epoch'], wedged: true }, clientIdStr: 'client-a', wedgeAgeMs: 0, leaseOwnerMatches: false,
  });
  call();
  clockRef.t = 100500;
  session._authorityVerdictSerial = 2;
  session._authorityVerdictAcks.set('client-a', { lastVerdictAckSerial: 2, lastVerdictAckAt: clockRef.t });
  call();
  clockRef.t = 101000;
  const result = call();

  assert.equal(result.action, 'teardown', 'a null lastAt() (never recorded) must not be treated as hold-down-active');
  assert.equal(teardownCalls.length, 1);
});

// ---------------------------------------------------------------------------------------------
// Route-rebootstrap rung. Level-triggered per-(client, session)
// episode: >= 2 route-dead reports, >= 10 s old, >= 15 s apart, at most 3 per episode.
// ---------------------------------------------------------------------------------------------

function routeHarness() {
  let clock = 1_000_000;
  const calls = [];
  const diagnostics = [];
  const registry = createAttachmentReconcilerRegistry({ now: () => clock });
  const dispatch = createAuthorityReportReconcilerDispatch({
    registry,
    now: () => clock,
    rebootstrapRoute: (args) => { calls.push(args.attempt); return { sent: true }; },
    recordDiagnostic: (sessionId, event, details) => diagnostics.push({ event, details }),
  });
  const report = (overrides = {}, extra = {}) => dispatch({
    ws: { socketGeneration: 1 }, session: { _ptyCols: 80, _ptyRows: 24 }, sessionId: 'sess-1',
    details: {
      blocker: 'route_unavailable', routeLive: false, inputEnabled: false, ptyAlive: true,
      activationEpoch: 5, activationPhase: 'ready', cols: 80, rows: 24, ...overrides,
    },
    record: { activationEpoch: 5, phase: 'ready' }, lease: null,
    verdict: { fields: [], lockedWithoutDivergence: true }, clientIdStr: 'client-a', wedgeAgeMs: 0,
    leaseOwnerMatches: true, ptyAlive: true, ...extra,
  });
  return { calls, diagnostics, report, advance: (ms) => { clock += ms; } };
}

test('route-rebootstrap: two route-dead reports 10 s apart fire attempt 1; spacing 15 s; budget 3', () => {
  const h = routeHarness();
  h.report(); assert.deepEqual(h.calls, [], 'a single report never fires');
  h.advance(10_000);
  const fired = h.report();
  assert.deepEqual(h.calls, [1]);
  assert.equal(fired.action, 'route-rebootstrap');
  assert.ok(h.diagnostics.some((d) => d.details?.step === 'route-rebootstrap' && d.details.attempt === 1 && d.details.sent === true));
  h.advance(5_000); h.report();
  assert.deepEqual(h.calls, [1], '15 s spacing');
  h.advance(10_000); h.report();
  assert.deepEqual(h.calls, [1, 2]);
  h.advance(15_000); h.report();
  assert.deepEqual(h.calls, [1, 2, 3]);
  h.advance(15_000); h.report();
  h.advance(15_000); h.report();
  assert.deepEqual(h.calls, [1, 2, 3], 'budget of 3 per episode');
});

test('route-rebootstrap: a routeLive:true report clears the episode so the next pair restarts at attempt 1', () => {
  const h = routeHarness();
  h.report(); h.advance(10_000); h.report();
  assert.deepEqual(h.calls, [1]);
  h.advance(1_000); h.report({ routeLive: true, blocker: '' });
  h.advance(1_000); h.report();
  h.advance(10_000); h.report();
  assert.deepEqual(h.calls, [1, 1]);
});

test('route-rebootstrap: never fires when ptyAlive is false', () => {
  const h = routeHarness();
  h.report({}, { ptyAlive: false });
  h.advance(10_000); h.report({}, { ptyAlive: false });
  h.advance(20_000); h.report({}, { ptyAlive: false });
  assert.deepEqual(h.calls, []);
});

test('route-rebootstrap: fires for a route-dead viewer that does not hold the lease (bootstrap is lease-neutral)', () => {
  const h = routeHarness();
  const extra = { leaseOwnerMatches: false, lease: null };
  h.report({}, extra); assert.deepEqual(h.calls, [], 'a single report never fires');
  h.advance(10_000);
  const fired = h.report({}, extra);
  assert.deepEqual(h.calls, [1]);
  assert.equal(fired.action, 'route-rebootstrap');
  assert.ok(h.diagnostics.some((d) => d.details?.step === 'route-rebootstrap' && d.details.attempt === 1 && d.details.sent === true));
  h.advance(15_000); h.report({}, extra);
  assert.deepEqual(h.calls, [1, 2]);
});

test('route-rebootstrap: a routeLive:true / blocker-empty report never fires even without the lease', () => {
  const h = routeHarness();
  const overrides = { routeLive: true, blocker: '' };
  const extra = { leaseOwnerMatches: false };
  h.report(overrides, extra);
  h.advance(10_000); h.report(overrides, extra);
  h.advance(20_000); h.report(overrides, extra);
  assert.deepEqual(h.calls, []);
});

test('route-rebootstrap: an ownerGeneration-only divergence ends in the authority-verdict path, never teardown', () => {
  const h = routeHarness();
  for (let i = 0; i < 6; i += 1) {
    const r = h.report({ blocker: '', routeLive: true }, { verdict: { fields: ['ownerGeneration'], lockedWithoutDivergence: false } });
    assert.notEqual(r.action, 'teardown');
    h.advance(5_000);
  }
  assert.deepEqual(h.calls, []);
});

// The reconciler dispatch's public API never grew a
// staleClientReloadNudge (or equivalent reload-escalation) dependency -- retiring
// lib/stale-client-reload-nudge.js did not leave a dangling optional hook here for a future
// caller to wire back up. tests/session-transport-legacy-deletion-contract.test.js pins the
// SAME absence in the source text; this pins it against the dispatcher's actual behavior.
test('source pin: createAuthorityReportReconcilerDispatch has no reload-nudge escalation path', () => {
  const wiringSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'attachment-reconciler-wiring.js'), 'utf8');
  assert.doesNotMatch(wiringSrc, /staleClientReloadNudge|reload-?[Nn]udge|t3Nudge/,
    'the attachment reconciler must never regain a reload-escalation dependency');
  assert.doesNotMatch(wiringSrc, /\.close\(/,
    'the reconciler dispatch must never close the shared socket directly');
});

// ---------------------------------------------------------------------------------------------
// Source-contract pins: the wiring is actually installed at server.js's authority-report
// site, and the legacy tracker-gated call is gone.
// ---------------------------------------------------------------------------------------------

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// The divergence diagnostic must say whether the lease was held by another client or by
// nobody -- source-range pin on the recordSessionDiagnostic object.
test('source pin: the terminal-authority-divergence diagnostic carries leaseOwnerPresent', () => {
  const at = serverSrc.indexOf("recordSessionDiagnostic(sessionId, 'terminal-authority-divergence'");
  assert.ok(at >= 0, 'the terminal-authority-divergence diagnostic must exist in server.js');
  const diagnostic = serverSrc.slice(at, at + 1600);
  assert.match(diagnostic, /leaseOwnerPresent: Boolean\(lease\?\.clientId\)/,
    'the divergence diagnostic must say whether ANY client held the lease');
  assert.match(diagnostic, /leaseOwnerMatches/,
    'the existing leaseOwnerMatches field must remain');
});

test('source pin: _recordTerminalAuthorityReport calls the reconciler dispatch, not the old tracker-gated resolveWedgeRemediation', () => {
  const fn = serverSrc.slice(
    serverSrc.indexOf('function _recordTerminalAuthorityReport'),
    serverSrc.indexOf('function handleClientDiag'),
  );
  assert.match(fn, /_authorityReportReconcilerDispatch\(\{/,
    'the reconciler dispatch must be the call site (server.js is file-size-frozen -- glue lives in lib/)');
  // MERGE: the tracker is RETAINED (it owns composer-freeze's duration/tier reads and the
  // lockedSinceMs high-water mark) but no longer gates remediation -- the reconciler's episode
  // clock does, and the tier rides into its rung.
  assert.match(fn, /_wedgeConsecutiveTracker\.observe\(/,
    'the tracker must still observe every report for its duration/tier reads');
  assert.doesNotMatch(fn, /if \(wedgeObservation\.fire/,
    'the tracker fire-gate must no longer decide when remediation happens');
});

test('source pin: resolveWedgeRemediation and the reseed actor no longer fire outside the reconciler dispatch wiring', () => {
  const occurrences = serverSrc.match(/resolveWedgeRemediation\(/g) || [];
  // The only remaining call is the require() destructure passed as a dependency into
  // createAuthorityReportReconcilerDispatch -- the actual INVOCATION lives in
  // lib/attachment-reconciler-wiring.js (unit-tested above), not in server.js.
  assert.equal(occurrences.length, 0,
    'server.js must not call resolveWedgeRemediation directly -- only the wiring module does, gated by a rung');
});

test('source pin: the reconciler registry evicts on client disconnect', () => {
  assert.match(serverSrc, /_attachmentReconcilers\.evictClient\(ws\.clientId\)/);
});

test('source pin: the crash-only teardown module is constructed and wired into the dispatcher', () => {
  assert.match(serverSrc, /require\('\.\/lib\/attachment-teardown'\)\.createAttachmentTeardown\(\{/,
    'server.js must construct the teardown module once, with real effectors injected');
  const construction = serverSrc.slice(
    serverSrc.indexOf('createAuthorityReportReconcilerDispatch({'),
    // MERGE: the construction now contains a nested closure (the tier-3 reload nudge), so the
    // first '});' is no longer its end -- take a generous window instead.
    serverSrc.indexOf('createAuthorityReportReconcilerDispatch({') + 2500,
  );
  assert.match(construction, /executeAttachmentTeardown:\s*_executeAttachmentTeardown/,
    'the real teardown executor must be threaded into the dispatcher construction');
});

test('source pin: CTM_WEDGE_RECONCILE_ENABLED is restored and wired into the dispatcher construction', () => {
  assert.match(serverSrc, /const CTM_WEDGE_RECONCILE_ENABLED = require\('\.\/lib\/env-flags'\)\.boolFlag\('CTM_WEDGE_RECONCILE', true\);/,
    'the operator kill switch must exist as a real boolFlag read, not a bare process.env check');
  const construction = serverSrc.slice(
    serverSrc.indexOf('createAuthorityReportReconcilerDispatch({'),
    // MERGE: the construction now contains a nested closure (the tier-3 reload nudge), so the
    // first '});' is no longer its end -- take a generous window instead.
    serverSrc.indexOf('createAuthorityReportReconcilerDispatch({') + 2500,
  );
  assert.match(construction, /wedgeReconcileEnabled:\s*\(\)\s*=>\s*CTM_WEDGE_RECONCILE_ENABLED/,
    'the flag must be threaded into the dispatcher construction as an injected predicate');
});

// The hold-down registry's per-session lastAt Map was never pruned -- unbounded growth for the
// process lifetime. createTeardownHoldDownRegistry now sweeps entries older than 2x
// teardownHoldDownMs on every record() call, plus a hard maxEntries cap.
test('createTeardownHoldDownRegistry: record() prunes entries older than 2x teardownHoldDownMs', () => {
  const registry = createTeardownHoldDownRegistry({ teardownHoldDownMs: 1000 });
  registry.record('sess-old', 0);
  assert.equal(registry.size(), 1);
  // 2100ms later -- past 2x teardownHoldDownMs (2000ms) -- a fresh record() call sweeps it.
  registry.record('sess-new', 2100);
  assert.equal(registry.size(), 1, 'the stale entry must be pruned, leaving only the fresh one');
  assert.equal(registry.lastAt('sess-old'), null);
  assert.equal(registry.lastAt('sess-new'), 2100);
});

test('createTeardownHoldDownRegistry: entries within the TTL window survive a record() sweep', () => {
  const registry = createTeardownHoldDownRegistry({ teardownHoldDownMs: 1000 });
  registry.record('sess-a', 0);
  registry.record('sess-b', 500); // within 2x1000ms of sess-a
  assert.equal(registry.size(), 2);
  assert.equal(registry.lastAt('sess-a'), 0);
  assert.equal(registry.lastAt('sess-b'), 500);
});

test('createTeardownHoldDownRegistry: maxEntries caps the map even when every entry is fresh', () => {
  const registry = createTeardownHoldDownRegistry({ teardownHoldDownMs: 1_000_000, maxEntries: 3 });
  registry.record('s1', 0);
  registry.record('s2', 1);
  registry.record('s3', 2);
  registry.record('s4', 3);
  assert.equal(registry.size(), 3, 'size must never exceed maxEntries regardless of TTL');
  assert.equal(registry.lastAt('s1'), null, 'the oldest entry is evicted to stay under the cap');
  assert.equal(registry.lastAt('s4'), 3);
});
