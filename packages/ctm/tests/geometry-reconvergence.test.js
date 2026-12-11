'use strict';

//
// The convergence contract for teach-all refusals, bounded forced convergence, and
// no same-client manifest revoke. Drives the real production functions --
// reduceGeometryClaim, shouldForceConvergence, buildForcedConvergenceLease, and
// isGeometryRefusalRetryable at the unit level, with no server
// boot. The refusal-ACK wire shapes are exercised via the same vm-extraction idiom
// tests/geometry-claim-convergence.test.js already established for
// _sendTerminalGeometryFenceAck, so the assertions run against the real server.js builder source,
// not a restatement of it.
//
// Shape (pre-fix behaviour): sole visible+subscribed client holds
// a lease at {measurementId:1, cols:177, rows:49, ownerGeneration:G} and sends a claim with a
// NEWER measurement {measurementId:2, cols:170, rows:47} but a STALE expectedOwnerGeneration
// (from before a reconnect bumped the real generation to G). At base, reduceGeometryClaim
// rejects 'owner-generation-mismatch' forever because nothing ever changes between retries in
// this unit (no client-side teaching loop in scope here). With the fix, the SAME
// rejection triggers shouldForceConvergence -> buildForcedConvergenceLease, converging within the
// very round that rejected.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  reduceGeometryClaim,
  shouldForceConvergence,
  buildForcedConvergenceLease,
  isGeometryRefusalRetryable,
} = require('../lib/terminal-geometry-claim');
const devFaultApi = require('../lib/api/dev-fault');

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function extract(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in server.js`);
  const parenStart = source.indexOf('(', start);
  let parenDepth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    if (source[i] === ')' && --parenDepth === 0) { parenEnd = i; break; }
  }
  assert.ok(parenEnd > 0, `${name} parameters must terminate`);
  const brace = source.indexOf('{', parenEnd);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = brace; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

// ---- Base shape ----------------------------------------------------------------------

const BASE_LEASE = Object.freeze({
  protocolVersion: 2,
  clientId: 'client-a',
  socketGeneration: 9,
  ownerGeneration: 7,
  measurementId: 1,
  layoutEpoch: 1,
  cols: 177,
  rows: 49,
  claimedAtMs: 1,
  lastInteractionAtMs: 0,
});

function makeStaleClaim(expectedOwnerGeneration) {
  return {
    clientId: 'client-a',
    socketGeneration: 9,
    intent: 'activation',
    expectedOwnerGeneration,
    measurement: { measurementId: 2, layoutEpoch: 2, cols: 170, rows: 47 },
  };
}

// ---- (a) base semantics (flag '0'): refuses forever ------------------------------------------

test('Base: a stale-generation claim rejects on every retry when the guard is never consulted', () => {
  const claim = makeStaleClaim(BASE_LEASE.ownerGeneration - 1); // client's stale belief never updates
  let rejections = 0;
  for (let round = 0; round < 5; round += 1) {
    const outcome = reduceGeometryClaim(BASE_LEASE, {
      claimantId: 'client-a', claim, ownerIsLive: false, interactionAllowed: false, now: 1000 + round,
    });
    assert.equal(outcome.disposition, 'rejected');
    assert.equal(outcome.reason, 'owner-generation-mismatch');
    rejections += 1;
  }
  assert.equal(rejections, 5, 'base semantics: refuses forever, the guard never fires');
});

// ---- (b) with the fix: converges within <=2 reduced claims ------------------------------------

test('Fix: sole-eligible viewer with a newer measurement converges within <=2 reduced claims', () => {
  const claim = makeStaleClaim(BASE_LEASE.ownerGeneration - 1);
  let reducedClaims = 0;
  let lease = BASE_LEASE;

  // Round 1: the reducer still rejects (real code, unchanged) -- this IS one "reduced claim".
  const round1 = reduceGeometryClaim(lease, {
    claimantId: 'client-a', claim, ownerIsLive: false, interactionAllowed: false, now: 1000,
  });
  reducedClaims += 1;
  assert.equal(round1.disposition, 'rejected');

  // The decision + commit, both real production functions.
  const forceOk = shouldForceConvergence({
    claimantId: 'client-a',
    soleVisibleSubscribedClientId: 'client-a',
    claimMeasurementId: claim.measurement.measurementId,
    leaseMeasurementId: lease.measurementId,
    hasOpenTurn: false,
    activationEpoch: claim.socketGeneration,
    forcedConvergenceEpoch: lease._forcedConvergenceEpoch,
  });
  assert.equal(forceOk, true, 'gates all clear for the sole-eligible-viewer shape');
  lease = buildForcedConvergenceLease({
    previousLease: lease, claimantId: 'client-a', cols: claim.measurement.cols, rows: claim.measurement.rows,
    measurementId: claim.measurement.measurementId, layoutEpoch: claim.measurement.layoutEpoch,
    socketGeneration: claim.socketGeneration, activationEpoch: claim.socketGeneration,
  });
  assert.equal(lease.measurementId, 2);
  assert.equal(lease.cols, 170);
  assert.equal(lease.rows, 47);
  assert.equal(lease.ownerGeneration, BASE_LEASE.ownerGeneration + 1);

  // Round 2: a follow-up claim built from the now-taught state is accepted normally -- no
  // second force needed, proving the lease and the claimant have actually converged.
  const followUp = makeStaleClaim(lease.ownerGeneration);
  followUp.measurement = { measurementId: 2, layoutEpoch: 2, cols: 170, rows: 47 };
  const round2 = reduceGeometryClaim(lease, {
    claimantId: 'client-a', claim: followUp, ownerIsLive: true, interactionAllowed: false, now: 2000,
  });
  reducedClaims += 1;
  assert.equal(round2.disposition, 'accepted');
  assert.equal(round2.reason, 'measurement-refreshed');
  assert.ok(reducedClaims <= 2, `converged within ${reducedClaims} reduced claims`);
});

// ---- matrix: shouldForceConvergence NEVER fires outside every hard gate -----------------

test('open turn blocks forced convergence', () => {
  assert.equal(shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'a',
    claimMeasurementId: 2, leaseMeasurementId: 1, hasOpenTurn: true, activationEpoch: 1,
  }), false);
});

test('a second visible client (ambiguous sole-viewer) blocks forced convergence', () => {
  assert.equal(shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: null, // >1 visible client resolves to null upstream
    claimMeasurementId: 2, leaseMeasurementId: 1, hasOpenTurn: false, activationEpoch: 1,
  }), false);
  assert.equal(shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'b', // sole visible client is a DIFFERENT client
    claimMeasurementId: 2, leaseMeasurementId: 1, hasOpenTurn: false, activationEpoch: 1,
  }), false);
});

test('an older (or equal) measurement blocks forced convergence', () => {
  assert.equal(shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'a',
    claimMeasurementId: 1, leaseMeasurementId: 1, hasOpenTurn: false, activationEpoch: 1,
  }), false, 'equal measurementId is not newer');
  assert.equal(shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'a',
    claimMeasurementId: 0, leaseMeasurementId: 1, hasOpenTurn: false, activationEpoch: 1,
  }), false);
});

test('a second call within the SAME epoch never forces again', () => {
  const first = shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'a',
    claimMeasurementId: 2, leaseMeasurementId: 1, hasOpenTurn: false, activationEpoch: 5,
  });
  assert.equal(first, true);
  const second = shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'a',
    claimMeasurementId: 3, leaseMeasurementId: 2, hasOpenTurn: false, activationEpoch: 5,
    forcedConvergenceEpoch: 5, // the lease this second call would see already carries this epoch
  });
  assert.equal(second, false, 'once per activation epoch -- never a resize storm');
  const nextEpoch = shouldForceConvergence({
    claimantId: 'a', soleVisibleSubscribedClientId: 'a',
    claimMeasurementId: 3, leaseMeasurementId: 2, hasOpenTurn: false, activationEpoch: 6,
    forcedConvergenceEpoch: 5,
  });
  assert.equal(nextEpoch, true, 'a genuinely new epoch may force again');
});

// ---- Every geometry refusal ack carries all four teach fields --------------------------

test('protocol-incompatible reasons are not retryable', () => {
  assert.equal(isGeometryRefusalRetryable('invalid-activation-request'), false);
  assert.equal(isGeometryRefusalRetryable('activation-v2-disabled'), false);
  assert.equal(isGeometryRefusalRetryable('geometry-generation-fenced'), true);
});

test('_sendTerminalGeometryFenceAck (real source) carries the full teach shape', () => {
  const session = { _geometryOwnerLeaseV2: { ownerGeneration: 7, measurementId: 3 }, _ptyCols: 193, _ptyRows: 44 };
  const sent = [];
  const context = {
    getSession: (id) => (id === 's1' ? session : null),
    _geometryLease: (current) => current?._geometryOwnerLeaseV2 || null,
    _TERMINAL_GEOMETRY_FENCE_ACK_REASONS: new Set(['owner-generation-mismatch', 'resize-shape-invalid']),
    isGeometryRefusalRetryable,
    _wsSend: (_ws, payload) => { sent.push(payload); },
  };
  vm.runInNewContext(
    `${extract(serverSrc, '_sendTerminalGeometryFenceAck')}; this.ack = _sendTerminalGeometryFenceAck;`,
    context,
  );
  context.ack({ readyState: 1, socketGeneration: 1 }, { id: 's1', operation: 'resize', reason: 'owner-generation-mismatch' });
  const payload = sent[0];
  assert.equal(payload.ownerGeneration, 7);
  assert.equal(payload.leaseMeasurementId, 3);
  assert.equal(payload.ptyCols, 193);
  assert.equal(payload.ptyRows, 44);
  assert.equal(payload.retryable, true);

  context.ack({ readyState: 1, socketGeneration: 1 }, { id: 's1', operation: 'resize', reason: 'resize-shape-invalid' });
  assert.equal(sent[1].retryable, false, 'a shape-invalid resize is not retryable as-is');
});

test('_sendTerminalGeometryClaimAckV2 (real source) carries the full teach shape on rejection', () => {
  const sent = [];
  const context = {
    isGeometryRefusalRetryable,
    // lib/api/dev-fault.js: _sendTerminalGeometryClaimAckV2 now consults
    // devFaultApi.shouldDropClaimAck before sending -- inject the real module (unconfigured, so
    // it reads as no fault armed) rather than a stub, mirroring tests/dev-fault-api.test.js.
    devFaultApi,
    _wsSend: (_ws, payload) => { sent.push(payload); return true; },
    // The dev-fault change added a dev-only fault-injection escape at the top of the real function
    // (`if (devFaultApi.shouldDropClaimAck(sessionId)) return false;`). This test evals that REAL
    // source, so the dependency has to exist in the context. Stub it in its DISARMED state, which
    // is what production always is outside a dev instance with a fault explicitly armed — the ack
    // shape under test is exactly the shape a non-faulted server sends.
    devFaultApi: { shouldDropClaimAck: () => false },
  };
  vm.runInNewContext(
    `${extract(serverSrc, '_sendTerminalGeometryClaimAckV2')}; this.ack = _sendTerminalGeometryClaimAckV2;`,
    context,
  );
  context.ack({ readyState: 1, socketGeneration: 9 }, {
    id: 's1', socketGeneration: 9, measurementId: 2, expectedOwnerGeneration: 6,
    disposition: 'rejected', reason: 'owner-generation-mismatch', ownerGeneration: 7,
    leaseMeasurementId: 1, committedGrid: { cols: 177, rows: 49 },
  });
  const payload = sent[0];
  assert.equal(payload.type, 'terminal-geometry-claim-ack-v2');
  assert.equal(payload.ownerGeneration, 7);
  assert.equal(payload.leaseMeasurementId, 1);
  assert.equal(payload.committedGrid.cols, 177);
  assert.equal(payload.committedGrid.rows, 49);
  assert.equal(payload.retryable, true, 'owner-generation-mismatch is a race, not a protocol break');

  context.ack({ readyState: 1, socketGeneration: 9 }, {
    id: 's1', socketGeneration: 9, disposition: 'rejected', reason: 'claim-shape-invalid',
    ownerGeneration: 0, leaseMeasurementId: 0, committedGrid: { cols: 0, rows: 0 },
  });
  assert.equal(sent[1].retryable, false, 'a malformed claim shape is not retryable as-is');

  // lib/terminal-activation-v2.js's handleTerminalGeometryClaimV2 sets
  // disposition:'rejected', reason:'candidate-transition-rejected' at BOTH
  // _commitGeometryLease throw sites (the silent-revalidate re-arm and the main accepted-claim
  // commit) when the aggregate authority rejects the candidate lease it just computed. That is
  // a state race (the aggregate saw a fresher transition land first), not a client protocol
  // break, so a fresh claim built from the taught fields CAN resolve it -- the client must be
  // told to retry.
  context.ack({ readyState: 1, socketGeneration: 9 }, {
    id: 's1', socketGeneration: 9, measurementId: 2, expectedOwnerGeneration: 6,
    disposition: 'rejected', reason: 'candidate-transition-rejected', ownerGeneration: 7,
    leaseMeasurementId: 1, committedGrid: { cols: 177, rows: 49 },
  });
  assert.equal(sent[2].retryable, true, 'an aggregate-rejected candidate transition is a race, not a protocol break');
});
