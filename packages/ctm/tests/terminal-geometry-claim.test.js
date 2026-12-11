'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GeometryClaimValidationError,
  sanitizeGeometryClaim,
  sanitizeGeometryResize,
  geometryClaimCommitDecision,
  reduceGeometryClaim,
  validateGeometryFence,
  validateGeometryInputAuthority,
  validateReadOnlyActivationFence,
  revokeGeometryLease,
} = require('../lib/terminal-geometry-claim');
const { createMeasurementLedger } = require('../public/js/terminal-geometry-claim');

function claim(overrides = {}) {
  return {
    type: 'terminal-geometry-claim-v2', id: 's1', socketGeneration: 7,
    intent: 'reconnect', expectedOwnerGeneration: 0,
    measurement: { schemaVersion: 2, measurementId: 3, socketGeneration: 7, layoutEpoch: 2, visibilityEpoch: 1, cols: 189, rows: 44, source: 'fit' },
    ...overrides,
  };
}

test('claim sanitizer accepts only current contextual fit proof and closed intent', () => {
  const clean = sanitizeGeometryClaim(claim(), 7);
  assert.equal(clean.measurement.measurementId, 3);
  for (const bad of [
    claim({ socketGeneration: 6 }),
    claim({ intent: 'script' }),
    claim({ measurement: { ...claim().measurement, source: 'default' } }),
    claim({ measurement: { ...claim().measurement, measurementId: 0 } }),
    claim({ measurement: { ...claim().measurement, cols: 1001 } }),
    { ...claim(), arbitrary: true },
    { ...claim(), measurement: { ...claim().measurement, arbitrary: true } },
    { ...claim(), id: 42 },
    { ...claim(), expectedOwnerGeneration: '0' },
  ]) assert.throws(() => sanitizeGeometryClaim(bad, 7), GeometryClaimValidationError);
});

test('fenced resize sanitizer rejects coercion, unknown fields, and arbitrary emit sites', () => {
  const input = {
    type: 'resize', geometryProtocolVersion: 2, id: 's1', socketGeneration: 7,
    ownerGeneration: 3, measurementId: 9, layoutEpoch: 5,
    cols: 189, rows: 44, emitSite: 'fit',
  };
  assert.deepEqual(sanitizeGeometryResize(input, 7), input);
  for (const invalid of [
    { ...input, geometryProtocolVersion: 3 },
    { ...input, socketGeneration: 6 },
    { ...input, ownerGeneration: '3' },
    { ...input, emitSite: 'raw-user-provided-reason' },
    { ...input, arbitrary: true },
    { ...input, cols: 1001 },
  ]) assert.throws(() => sanitizeGeometryResize(invalid, 7), GeometryClaimValidationError);
});

test('reconnect claim fills an unowned lease but cannot preempt a live owner', () => {
  const clean = sanitizeGeometryClaim(claim(), 7);
  const first = reduceGeometryClaim(null, { claimantId: 'client-a', claim: clean, ownerIsLive: false, now: 100 });
  assert.equal(first.disposition, 'accepted');
  assert.equal(first.lease.ownerGeneration, 1);
  const refused = reduceGeometryClaim(first.lease, {
    claimantId: 'client-b',
    claim: sanitizeGeometryClaim(claim({ expectedOwnerGeneration: 1, measurement: { ...claim().measurement, measurementId: 4 } }), 7),
    ownerIsLive: true,
  });
  assert.equal(refused.disposition, 'retained');
  assert.equal(refused.reason, 'live-owner-retained');
  assert.equal(refused.lease, first.lease);
});

test('owner handoff increments generation and fences every delayed former-owner operation', () => {
  const first = reduceGeometryClaim(null, { claimantId: 'client-a', claim: sanitizeGeometryClaim(claim(), 7), ownerIsLive: false });
  const interactive = sanitizeGeometryClaim(claim({
    intent: 'keyboard', expectedOwnerGeneration: 1,
    measurement: { ...claim().measurement, measurementId: 9, cols: 120, rows: 36 },
  }), 7);
  const handoff = reduceGeometryClaim(first.lease, { claimantId: 'client-b', claim: interactive, ownerIsLive: true, interactionAllowed: true });
  assert.equal(handoff.lease.ownerGeneration, 2);
  assert.deepEqual(validateGeometryFence(handoff.lease, {
    clientId: 'client-a', socketGeneration: 7, ownerGeneration: 1,
    measurementId: 3, layoutEpoch: 2, cols: 189, rows: 44,
  }), { ok: false, reason: 'owner-client-stale' });
  assert.equal(validateGeometryFence(handoff.lease, {
    clientId: 'client-b', socketGeneration: 7, ownerGeneration: 2,
    measurementId: 9, layoutEpoch: 2, cols: 120, rows: 36,
  }).ok, true);
});

test('same owner may atomically refresh measurement without advancing owner generation', () => {
  const first = reduceGeometryClaim(null, { claimantId: 'client-a', claim: sanitizeGeometryClaim(claim(), 7), ownerIsLive: false });
  const refreshed = reduceGeometryClaim(first.lease, {
    claimantId: 'client-a', ownerIsLive: true,
    claim: sanitizeGeometryClaim(claim({ expectedOwnerGeneration: 1, measurement: { ...claim().measurement, measurementId: 4, layoutEpoch: 3 } }), 7),
  });
  assert.equal(refreshed.lease.ownerGeneration, 1);
  assert.equal(refreshed.lease.measurementId, 4);
  assert.equal(validateGeometryFence(refreshed.lease, {
    clientId: 'client-a', socketGeneration: 7, ownerGeneration: 1,
    measurementId: 3, layoutEpoch: 2, cols: 189, rows: 44,
  }).reason, 'measurement-stale');
});

test('same owner cannot roll measurement proof backward or rebind one measurement id', () => {
  const first = reduceGeometryClaim(null, {
    claimantId: 'client-a',
    claim: sanitizeGeometryClaim(claim({
      measurement: { ...claim().measurement, measurementId: 3 },
    }), 7),
    ownerIsLive: false,
  });
  for (const measurement of [
    { ...claim().measurement, measurementId: 2 },
    { ...claim().measurement, measurementId: 3, cols: 188 },
  ]) {
    const result = reduceGeometryClaim(first.lease, {
      claimantId: 'client-a', ownerIsLive: true,
      claim: sanitizeGeometryClaim(claim({ expectedOwnerGeneration: 1, measurement }), 7),
    });
    assert.equal(result.disposition, 'rejected');
    assert.equal(result.reason, 'measurement-stale');
    assert.equal(result.lease, first.lease);
  }
});

test('retained viewers may activate read-only only at the live owner PTY generation and grid', () => {
  const first = reduceGeometryClaim(null, {
    claimantId: 'client-a',
    claim: sanitizeGeometryClaim(claim(), 7),
    ownerIsLive: false,
  });
  const input = {
    claimantId: 'client-b',
    socketGeneration: 9,
    expectedSocketGeneration: 9,
    claimantConnected: true,
    claimantSubscribed: true,
    claimantVisible: true,
    ownerIsLive: true,
    ownerGeneration: first.lease.ownerGeneration,
    cols: first.lease.cols,
    rows: first.lease.rows,
    ptyCols: first.lease.cols,
    ptyRows: first.lease.rows,
  };
  assert.deepEqual(validateReadOnlyActivationFence(first.lease, input), {
    ok: true,
    reason: 'read-only-accepted',
  });
  for (const [override, reason] of [
    [{ claimantId: 'client-a' }, 'owner-client-not-read-only'],
    [{ expectedSocketGeneration: 10 }, 'socket-generation-stale'],
    [{ claimantConnected: false }, 'claimant-not-connected'],
    [{ claimantSubscribed: false }, 'claimant-not-subscribed'],
    [{ claimantVisible: false }, 'claimant-not-visible'],
    [{ ownerIsLive: false }, 'owner-not-live'],
    [{ ownerGeneration: first.lease.ownerGeneration + 1 }, 'owner-generation-stale'],
    [{ cols: first.lease.cols - 1 }, 'grid-mismatch'],
    [{ ptyRows: first.lease.rows - 1 }, 'pty-grid-mismatch'],
  ]) {
    assert.equal(validateReadOnlyActivationFence(first.lease, { ...input, ...override }).reason, reason);
  }
});

test('terminal input belongs only to the current focused v2 geometry owner', () => {
  const first = reduceGeometryClaim(null, {
    claimantId: 'client-a',
    claim: sanitizeGeometryClaim(claim(), 7),
    ownerIsLive: false,
  });
  assert.deepEqual(validateGeometryInputAuthority(first.lease, {
    clientId: 'client-a',
    socketGeneration: 7,
    focusOwnerMatches: true,
  }), { ok: true, reason: 'accepted' });
  for (const [override, reason] of [
    [{ clientId: 'client-b' }, 'owner-client-stale'],
    [{ socketGeneration: 8 }, 'socket-generation-stale'],
    [{ focusOwnerMatches: false }, 'focus-owner-stale'],
  ]) {
    assert.equal(validateGeometryInputAuthority(first.lease, {
      clientId: 'client-a',
      socketGeneration: 7,
      focusOwnerMatches: true,
      ...override,
    }).reason, reason);
  }
});

test('a differently sized owner claim waits for stream quiet and commits geometry before authority', () => {
  const input = {
    targetCols: 140,
    targetRows: 32,
    ptyCols: 100,
    ptyRows: 28,
    hasPty: true,
  };
  assert.deepEqual(geometryClaimCommitDecision({ ...input, outputInFlight: true }), {
    action: 'wait-for-stream-quiet',
    reason: 'streaming-grid-transition-queued',
  });
  assert.deepEqual(geometryClaimCommitDecision({
    ...input,
    outputInFlight: true,
    allowStreamingGridCommit: true,
  }), {
    action: 'apply-grid-before-commit',
    reason: 'streaming-grid-transition-safe',
  });
  assert.deepEqual(geometryClaimCommitDecision({ ...input, outputInFlight: false }), {
    action: 'apply-grid-before-commit',
    reason: 'grid-transition-required',
  });
  assert.deepEqual(geometryClaimCommitDecision({
    ...input,
    ptyCols: 140,
    ptyRows: 32,
    outputInFlight: true,
  }), { action: 'commit', reason: 'grid-already-committed' });
});

test('revocation advances the generation before clearing authority', () => {
  const first = reduceGeometryClaim(null, { claimantId: 'client-a', claim: sanitizeGeometryClaim(claim(), 7), ownerIsLive: false });
  const revoked = revokeGeometryLease(first.lease);
  assert.equal(revoked.ownerGeneration, 2);
  assert.equal(revoked.clientId, '');
});

// The client's keystroke path mints its claim proof through the measurement ledger's recordFit
// (public/js/terminal-geometry-claim.js), which fails closed on a context it cannot trust. These
// pin the ledger's own contract: a claim is only minted from a visible, measured pane, and the
// fit it records is the pane's RENDERED grid -- the local fit proposal (the differing size the
// addon would shrink to) never has to match it, so a read-only tab whose pane proposes a smaller
// grid than the terminal it must seize still produces a proof (and therefore a claim).
test('recordFit mints a proof for a visible measured pane whose local fit differs from the rendered grid', () => {
  const ledger = createMeasurementLedger({ socketGeneration: 11 });
  const base = {
    socketGeneration: 11, layoutEpoch: 1, visibilityEpoch: 1,
    visible: true, cols: 120, rows: 40, termCols: 120, termRows: 40,
    containerWidth: 960, containerHeight: 640,
  };
  const proof = ledger.recordFit(base);
  assert.ok(proof, 'a visible, sized pane that claims its own rendered grid mints a proof');
  assert.equal(proof.cols, 120);
  assert.equal(proof.rows, 40);
  // The local fit proposal (100x30) is deliberately NOT part of the recorded context: it is only
  // sent when it equals termCols/termRows, which is why a differing proposal cannot by itself
  // block the claim.
  assert.equal(ledger.current({ ...base, cols: 120, rows: 40 }), proof, 'the proof stays current for the rendered grid');
});

test('recordFit fails closed on any context it cannot trust', () => {
  const base = {
    socketGeneration: 11, layoutEpoch: 1, visibilityEpoch: 1,
    visible: true, cols: 120, rows: 40, termCols: 120, termRows: 40,
    containerWidth: 960, containerHeight: 640,
  };
  for (const [label, context] of [
    ['a hidden surface', { ...base, visible: false }],
    ['a zero-width container', { ...base, containerWidth: 0 }],
    ['a zero-height container', { ...base, containerHeight: 0 }],
    ['a fit that disagrees with the terminal columns', { ...base, cols: 100 }],
    ['a fit that disagrees with the terminal rows', { ...base, rows: 30 }],
    ['a stale socket generation', { ...base, socketGeneration: 10 }],
    ['a missing layout epoch', { ...base, layoutEpoch: 0 }],
  ]) {
    assert.equal(createMeasurementLedger({ socketGeneration: 11 }).recordFit(context), null, label);
  }
});
