'use strict';

// The divergence arithmetic
// deadlock -- the wedge actor fed the CLIENT-reported measurementId (always 0 with no fit
// proof) into shouldForceConvergence's claimMeasurementId>leaseMeasurementId conjunct, which
// can never exceed a live lease. This is red at the pre-fix base (no mintRecoveryMeasurement /
// resolveConvergenceMeasurement export, and shouldForceConvergence has no wedgeAgeMs/
// recoveryMeasurement override so hasOpenTurn vetoes forever) and green at the fix.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  shouldForceConvergence,
  mintRecoveryMeasurement,
  resolveConvergenceMeasurement,
} = require('../lib/terminal-geometry-claim');
const {
  GEOMETRY_DIVERGENCE_RECONCILE_MS,
  GEOMETRY_OPEN_TURN_OVERRIDE_MS,
  recordDivergence,
  wedgeAgeMs,
  recordDivergenceAndAge,
  isDivergenceReconcilable,
  resolveWedgeConvergenceInput,
} = require('../lib/geometry-divergence-clock');

// ---- constants pinned exactly as specified ---------------------------------------------

test('constants: 10s reconcile, 15s open-turn override', () => {
  assert.equal(GEOMETRY_DIVERGENCE_RECONCILE_MS, 10000);
  assert.equal(GEOMETRY_OPEN_TURN_OVERRIDE_MS, 15000);
});

// ---- mintRecoveryMeasurement / resolveConvergenceMeasurement ---------------------------

test('mintRecoveryMeasurement: lease+1, tagged provenance, null on a non-positive viewport', () => {
  const lease = { measurementId: 5 };
  const minted = mintRecoveryMeasurement(lease, { cols: 42, rows: 44 });
  assert.deepEqual(minted, { measurementId: 6, cols: 42, rows: 44, provenance: 'divergence-recovery' });
  assert.equal(mintRecoveryMeasurement(lease, { cols: 0, rows: 44 }), null);
  assert.equal(mintRecoveryMeasurement(lease, { cols: 42, rows: 0 }), null);
  assert.equal(mintRecoveryMeasurement(lease, null), null);
});

test('mintRecoveryMeasurement: absent lease measurementId mints 1', () => {
  assert.deepEqual(mintRecoveryMeasurement(null, { cols: 10, rows: 10 }),
    { measurementId: 1, cols: 10, rows: 10, provenance: 'divergence-recovery' });
});

test('resolveConvergenceMeasurement: a non-zero client measurement passes through unchanged', () => {
  const lease = { measurementId: 5 };
  const resolved = resolveConvergenceMeasurement(lease, 7, { cols: 1, rows: 1 });
  assert.deepEqual(resolved, { measurementId: 7, recoveryMeasurement: false });
});

test('resolveConvergenceMeasurement: measurementId 0 with a usable viewport mints lease+1', () => {
  const lease = { measurementId: 5 };
  const resolved = resolveConvergenceMeasurement(lease, 0, { cols: 42, rows: 42 });
  assert.deepEqual(resolved, { measurementId: 6, cols: 42, rows: 42, recoveryMeasurement: true });
});

test('resolveConvergenceMeasurement: measurementId 0 with NO usable viewport stays 0, not recovered', () => {
  const lease = { measurementId: 5 };
  const resolved = resolveConvergenceMeasurement(lease, 0, { cols: 0, rows: 0 });
  assert.deepEqual(resolved, { measurementId: 0, recoveryMeasurement: false });
});

// ---- (red-first): the exact incident shape converges with the fix -----------------

test('rows 45!=42, client measurementId=0, lease=5, sole visible, wedgeAgeMs 20s -> converges', () => {
  const lease = { measurementId: 5 };
  const resolved = resolveConvergenceMeasurement(lease, 0, { cols: 42, rows: 42 });
  assert.equal(resolved.recoveryMeasurement, true, 'a recovery measurement must be minted');
  const forceOk = shouldForceConvergence({
    claimantId: 'client-a', soleVisibleSubscribedClientId: 'client-a',
    claimMeasurementId: resolved.measurementId, leaseMeasurementId: 5,
    hasOpenTurn: true, activationEpoch: 1,
    wedgeAgeMs: 20000, recoveryMeasurement: resolved.recoveryMeasurement,
  });
  assert.equal(forceOk, true, 'converges with the recovery measurement');
});

test('base semantics: without recoveryMeasurement/wedgeAgeMs, the same shape stays vetoed', () => {
  // Reproduces the pre-fix base arithmetic deadlock even when called with the NEW
  // signature but the OLD (default) options -- the fix must not change ordinary behavior.
  const forceOk = shouldForceConvergence({
    claimantId: 'client-a', soleVisibleSubscribedClientId: 'client-a',
    claimMeasurementId: 0, leaseMeasurementId: 5, hasOpenTurn: true, activationEpoch: 1,
  });
  assert.equal(forceOk, false, 'no recoveryMeasurement / no wedgeAgeMs -> hasOpenTurn still vetoes');
});

test('below the 15s open-turn override threshold, an open turn still vetoes even with recoveryMeasurement', () => {
  const forceOk = shouldForceConvergence({
    claimantId: 'client-a', soleVisibleSubscribedClientId: 'client-a',
    claimMeasurementId: 6, leaseMeasurementId: 5, hasOpenTurn: true, activationEpoch: 1,
    wedgeAgeMs: 14999, recoveryMeasurement: true,
  });
  assert.equal(forceOk, false, '14999ms is still below GEOMETRY_OPEN_TURN_OVERRIDE_MS');
});

test('recoveryMeasurement=false never overrides hasOpenTurn regardless of wedgeAgeMs', () => {
  const forceOk = shouldForceConvergence({
    claimantId: 'client-a', soleVisibleSubscribedClientId: 'client-a',
    claimMeasurementId: 6, leaseMeasurementId: 5, hasOpenTurn: true, activationEpoch: 1,
    wedgeAgeMs: 1e6, recoveryMeasurement: false,
  });
  assert.equal(forceOk, false, 'the override is scoped to a genuine divergence-recovery attempt');
});

// ---- Hidden / non-sole-visible client can NEVER drive convergence ----------------

test('a non-sole-visible client never forces convergence, even with recoveryMeasurement + huge wedgeAgeMs', () => {
  const differentSoleClient = shouldForceConvergence({
    claimantId: 'client-a', soleVisibleSubscribedClientId: 'client-b',
    claimMeasurementId: 6, leaseMeasurementId: 5, hasOpenTurn: true, activationEpoch: 1,
    wedgeAgeMs: 1e6, recoveryMeasurement: true,
  });
  assert.equal(differentSoleClient, false);

  const ambiguousVisibility = shouldForceConvergence({
    claimantId: 'client-a', soleVisibleSubscribedClientId: null,
    claimMeasurementId: 6, leaseMeasurementId: 5, hasOpenTurn: true, activationEpoch: 1,
    wedgeAgeMs: 1e6, recoveryMeasurement: true,
  });
  assert.equal(ambiguousVisibility, false, '>1 visible client resolves to null upstream -- still fenced');
});

test('ordinary conjuncts remain unaffected by the new options for a claim-path caller', () => {
  // A ordinary claim-path caller (no wedgeAgeMs/recoveryMeasurement) with an open turn is
  // still vetoed exactly as before -- the override never leaks into unrelated call sites.
  assert.equal(shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'a',
    claimMeasurementId: 2, leaseMeasurementId: 1, hasOpenTurn: true, activationEpoch: 1,
  }), false);
  assert.equal(shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'a',
    claimMeasurementId: 2, leaseMeasurementId: 1, hasOpenTurn: false, activationEpoch: 1,
  }), true);
});

// ---- divergence clock: one clock, two consumers -----------------------------------------

test('divergence clock: stamps once, ages monotonically, resets on a clean report', () => {
  const session = {};
  const first = recordDivergence(session, 'client-a', ['rows', 'cols'], 1000);
  assert.deepEqual(first, { clientId: 'client-a', at: 1000 });
  // A second divergent report from the SAME client does not restamp the clock.
  const second = recordDivergence(session, 'client-a', ['measurementId'], 5000);
  assert.equal(second.at, 1000, 'the clock keeps its original stamp for the same client');
  assert.equal(wedgeAgeMs(session, 'client-a', 20000), 19000);
  // A clean report (no grid-divergent fields) clears the marker.
  recordDivergence(session, 'client-a', ['activationPhase'], 25000);
  assert.equal(session._geometryDivergenceSince, null);
  assert.equal(wedgeAgeMs(session, 'client-a', 30000), 0);
});

test('divergence clock: a DIFFERENT client diverging resets the clock', () => {
  const session = {};
  recordDivergence(session, 'client-a', ['rows'], 1000);
  recordDivergence(session, 'client-b', ['rows'], 5000);
  assert.deepEqual(session._geometryDivergenceSince, { clientId: 'client-b', at: 5000 });
  assert.equal(wedgeAgeMs(session, 'client-a', 6000), 0, 'client-a no longer owns the marker');
  assert.equal(wedgeAgeMs(session, 'client-b', 6000), 1000);
});

test('recordDivergenceAndAge: single call records and returns the age', () => {
  const session = {};
  const age = recordDivergenceAndAge(session, 'client-a', ['cols'], 12000);
  assert.equal(age, 0, 'freshly stamped at the same instant');
});

test('isDivergenceReconcilable: leaseOwnerMatches + >=10s old is reconcilable; either miss is not', () => {
  const session = {};
  recordDivergence(session, 'client-a', ['rows'], 0);
  assert.equal(isDivergenceReconcilable(session, 'client-a', { leaseOwnerMatches: true, now: 9999 }), false);
  assert.equal(isDivergenceReconcilable(session, 'client-a', { leaseOwnerMatches: true, now: 10000 }), true);
  assert.equal(isDivergenceReconcilable(session, 'client-a', { leaseOwnerMatches: false, now: 20000 }), false);
});

// ---- resolveWedgeConvergenceInput: the server.js call-site consolidation ----------------

test('resolveWedgeConvergenceInput: builds the full _tryForceGeometryConvergence options object', () => {
  const lease = { measurementId: 5 };
  const input = resolveWedgeConvergenceInput({
    lease, claimantId: 'client-a',
    details: { cols: 0, rows: 0, measurementId: 0, activationEpoch: 3 },
    lastClientFence: { viewportCols: 42, viewportRows: 44 },
    socketGeneration: 9, wedgeAgeMs: 20000,
  });
  assert.deepEqual(input, {
    claimantId: 'client-a', cols: 42, rows: 44, measurementId: 6, layoutEpoch: 0,
    socketGeneration: 9, activationEpoch: 3, wedgeAgeMs: 20000, recoveryMeasurement: true,
  });
});

test('resolveWedgeConvergenceInput: a non-zero client measurement is passed through, no minting', () => {
  const lease = { measurementId: 5 };
  const input = resolveWedgeConvergenceInput({
    lease, claimantId: 'client-a',
    details: { cols: 80, rows: 24, measurementId: 9, activationEpoch: 3 },
    lastClientFence: null, socketGeneration: 9, wedgeAgeMs: 0,
  });
  assert.equal(input.measurementId, 9);
  assert.equal(input.recoveryMeasurement, false);
  assert.equal(input.cols, 80);
  assert.equal(input.rows, 24);
});
