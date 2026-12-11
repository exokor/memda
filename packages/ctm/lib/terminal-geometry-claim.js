'use strict';

// Must match GEOMETRY_OPEN_TURN_OVERRIDE_MS in lib/geometry-divergence-clock.js (duplicated,
// not required from there, to avoid a require cycle -- that module requires THIS one for
// resolveConvergenceMeasurement).
const GEOMETRY_OPEN_TURN_OVERRIDE_MS = 15000;

// 'selection' is the re-arbitration claim _afterWarmSessionSelectionPaint sends when a
// tab switch lands on a session still latched read-only from a stale generation.
const CLAIM_INTENTS = new Set(['reconnect', 'activation', 'pointer', 'keyboard', 'split-focus', 'revalidate', 'selection']);
const INTERACTION_INTENTS = new Set(['pointer', 'keyboard', 'split-focus']);
const RESIZE_EMIT_SITES = new Set([
  'fit', 'claim', 'activation', 'reconnect', 'xterm', 'alternate-buffer',
  'restore', 'state-sync', 'reconcile', 'viewer-role', 'composer', 'snapshot', 'unknown',
]);

class GeometryClaimValidationError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'GeometryClaimValidationError';
    this.code = code;
  }
}

function integer(value, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : 0;
}

function exactKeys(value, keys, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GeometryClaimValidationError(code, 'object required');
  }
  const allowed = new Set(keys);
  if (Object.keys(value).some(key => !allowed.has(key))) {
    throw new GeometryClaimValidationError(code, 'unknown field');
  }
}

function strictIdentifier(value, code) {
  if (typeof value !== 'string') throw new GeometryClaimValidationError(code, 'identifier must be a string');
  const result = value.trim();
  if (!result || result.length > 128) throw new GeometryClaimValidationError(code, 'identifier is invalid');
  return result;
}

function strictInteger(value, code, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new GeometryClaimValidationError(code, 'integer is invalid');
  }
  return value;
}

function sanitizeGeometryClaim(input = {}, expectedSocketGeneration) {
  exactKeys(input, ['type', 'id', 'socketGeneration', 'intent', 'expectedOwnerGeneration', 'measurement'], 'claim-shape-invalid');
  if (input.type !== 'terminal-geometry-claim-v2') {
    throw new GeometryClaimValidationError('claim-type-invalid', 'claim type is invalid');
  }
  const id = strictIdentifier(input.id, 'missing-session');
  const socketGeneration = strictInteger(input.socketGeneration, 'socket-generation-invalid');
  if (socketGeneration !== strictInteger(expectedSocketGeneration, 'socket-generation-invalid')) {
    throw new GeometryClaimValidationError('socket-generation-stale', 'socket generation is stale');
  }
  const intent = typeof input.intent === 'string' ? input.intent : '';
  if (!CLAIM_INTENTS.has(intent)) throw new GeometryClaimValidationError('intent-invalid', 'claim intent is invalid');
  const measurement = input.measurement || {};
  exactKeys(measurement, [
    'schemaVersion', 'measurementId', 'socketGeneration', 'layoutEpoch',
    'visibilityEpoch', 'cols', 'rows', 'source',
  ], 'measurement-shape-invalid');
  const cleanMeasurement = {
    schemaVersion: strictInteger(measurement.schemaVersion, 'schema-version-invalid'),
    measurementId: strictInteger(measurement.measurementId, 'measurement-id-invalid'),
    socketGeneration: strictInteger(measurement.socketGeneration, 'measurement-socket-generation-invalid'),
    layoutEpoch: strictInteger(measurement.layoutEpoch, 'layout-epoch-invalid'),
    visibilityEpoch: strictInteger(measurement.visibilityEpoch, 'visibility-epoch-invalid'),
    cols: strictInteger(measurement.cols, 'cols-invalid', { max: 1000 }),
    rows: strictInteger(measurement.rows, 'rows-invalid', { max: 1000 }),
    source: measurement.source,
  };
  if (cleanMeasurement.schemaVersion !== 2 || !cleanMeasurement.measurementId
      || !cleanMeasurement.layoutEpoch || !cleanMeasurement.visibilityEpoch
      || !cleanMeasurement.cols || !cleanMeasurement.rows || cleanMeasurement.source !== 'fit') {
    throw new GeometryClaimValidationError('measurement-required', 'current fit measurement is required');
  }
  if (cleanMeasurement.socketGeneration !== socketGeneration) {
    throw new GeometryClaimValidationError('socket-generation-stale', 'measurement socket generation is stale');
  }
  return Object.freeze({
    id,
    socketGeneration,
    intent,
    expectedOwnerGeneration: strictInteger(input.expectedOwnerGeneration, 'owner-generation-invalid', { min: 0 }),
    measurement: Object.freeze(cleanMeasurement),
  });
}

function sanitizeGeometryResize(input = {}, expectedSocketGeneration) {
  exactKeys(input, [
    'type', 'geometryProtocolVersion', 'id', 'socketGeneration', 'ownerGeneration',
    'measurementId', 'layoutEpoch', 'cols', 'rows', 'emitSite',
  ], 'resize-shape-invalid');
  if (input.type !== 'resize') throw new GeometryClaimValidationError('resize-type-invalid', 'resize type is invalid');
  if (input.geometryProtocolVersion !== 2) {
    throw new GeometryClaimValidationError('resize-version-unsupported', 'resize protocol is unsupported');
  }
  const socketGeneration = strictInteger(input.socketGeneration, 'socket-generation-invalid');
  if (socketGeneration !== strictInteger(expectedSocketGeneration, 'socket-generation-invalid')) {
    throw new GeometryClaimValidationError('socket-generation-stale', 'socket generation is stale');
  }
  if (typeof input.emitSite !== 'string' || !RESIZE_EMIT_SITES.has(input.emitSite)) {
    throw new GeometryClaimValidationError('emit-site-invalid', 'resize emit site is invalid');
  }
  return Object.freeze({
    type: 'resize',
    geometryProtocolVersion: 2,
    id: strictIdentifier(input.id, 'session-id-invalid'),
    socketGeneration,
    ownerGeneration: strictInteger(input.ownerGeneration, 'owner-generation-invalid'),
    measurementId: strictInteger(input.measurementId, 'measurement-id-invalid'),
    layoutEpoch: strictInteger(input.layoutEpoch, 'layout-epoch-invalid'),
    cols: strictInteger(input.cols, 'cols-invalid', { max: 1000 }),
    rows: strictInteger(input.rows, 'rows-invalid', { max: 1000 }),
    emitSite: input.emitSite,
  });
}

function reduceGeometryClaim(lease, input = {}) {
  const claimantId = String(input.claimantId || '');
  const claim = input.claim;
  const generation = Math.max(0, Number(lease?.ownerGeneration) || 0);
  if (!claimantId || !claim) return { disposition: 'rejected', reason: 'claim-invalid', lease };
  if (claim.expectedOwnerGeneration !== generation) {
    return { disposition: 'rejected', reason: 'owner-generation-mismatch', lease };
  }
  const sameOwner = lease?.clientId === claimantId
    && lease?.socketGeneration === claim.socketGeneration;
  if (sameOwner) {
    const sameMeasurement = claim.measurement.measurementId === lease.measurementId;
    const sameBinding = sameMeasurement
      && claim.measurement.layoutEpoch === lease.layoutEpoch
      && claim.measurement.cols === lease.cols
      && claim.measurement.rows === lease.rows;
    if (claim.measurement.measurementId < lease.measurementId || (sameMeasurement && !sameBinding)) {
      return { disposition: 'rejected', reason: 'measurement-stale', lease };
    }
  }
  if (input.ownerIsLive && !sameOwner
      && !(INTERACTION_INTENTS.has(claim.intent) && input.interactionAllowed === true)) {
    return { disposition: 'retained', reason: 'live-owner-retained', lease };
  }
  const nextGeneration = sameOwner ? generation : generation + 1;
  const m = claim.measurement;
  const nextLease = Object.freeze({
    protocolVersion: 2,
    clientId: claimantId,
    socketGeneration: claim.socketGeneration,
    ownerGeneration: nextGeneration,
    measurementId: m.measurementId,
    layoutEpoch: m.layoutEpoch,
    cols: m.cols,
    rows: m.rows,
    claimedAtMs: sameOwner ? Number(lease.claimedAtMs || input.now || Date.now()) : Number(input.now || Date.now()),
    lastInteractionAtMs: INTERACTION_INTENTS.has(claim.intent)
      ? Number(input.now || Date.now()) : Number(lease?.lastInteractionAtMs || 0),
  });
  return { disposition: 'accepted', reason: sameOwner ? 'measurement-refreshed' : 'owner-acquired', lease: nextLease };
}

// A hidden tab that never lost its lease
// belief re-arms the hot path by sending a silent 'revalidate' claim on the way back.
// This is the ONLY path that may refresh a lease's timestamp without minting a new
// measurement/ownerGeneration or running hysteresis: the requester must already BE the
// live owner (same clientId + socketGeneration) and must be re-asserting the EXACT grid
// already on the lease. Any mismatch (different owner, different grid, different socket
// generation) returns null so the caller falls through to `reduceGeometryClaim` and gets
// today's ordinary arbitration -- a stale/foreign revalidate is not silently trusted.
function reduceRevalidateClaim(lease, input = {}) {
  const claim = input.claim;
  if (!claim || claim.intent !== 'revalidate') return null;
  const claimantId = String(input.claimantId || '');
  const isLiveOwner = !!(lease && lease.clientId) && lease.clientId === claimantId
    && lease.socketGeneration === claim.socketGeneration;
  if (!isLiveOwner) return null;
  if (lease.cols !== claim.measurement.cols || lease.rows !== claim.measurement.rows) return null;
  const nextLease = Object.freeze({ ...lease, claimedAtMs: Number(input.now || Date.now()) });
  return { disposition: 'accepted', reason: 'revalidate-refreshed', lease: nextLease };
}

function validateGeometryFence(lease, input = {}) {
  if (!lease || !lease.clientId) return { ok: false, reason: 'owner-missing' };
  if (String(input.clientId || '') !== lease.clientId) return { ok: false, reason: 'owner-client-stale' };
  if (integer(input.socketGeneration) !== lease.socketGeneration) return { ok: false, reason: 'socket-generation-stale' };
  if (integer(input.ownerGeneration) !== lease.ownerGeneration) return { ok: false, reason: 'owner-generation-stale' };
  if (integer(input.measurementId) !== lease.measurementId
      || integer(input.layoutEpoch) !== lease.layoutEpoch) return { ok: false, reason: 'measurement-stale' };
  if (integer(input.cols, { max: 1000 }) !== lease.cols
      || integer(input.rows, { max: 1000 }) !== lease.rows) return { ok: false, reason: 'grid-mismatch' };
  return { ok: true, reason: 'accepted' };
}

// Raw PTY input mutates the shared process just as resize does. A READY read-only
// projection is therefore insufficient: the sender must still be the exact
// current socket-scoped lease holder and the server's focus owner.
function validateGeometryInputAuthority(lease, input = {}) {
  if (!lease || !lease.clientId) return { ok: false, reason: 'owner-missing' };
  if (String(input.clientId || '') !== lease.clientId) {
    return { ok: false, reason: 'owner-client-stale' };
  }
  if (integer(input.socketGeneration) !== lease.socketGeneration) {
    return { ok: false, reason: 'socket-generation-stale' };
  }
  if (input.focusOwnerMatches !== true) return { ok: false, reason: 'focus-owner-stale' };
  return { ok: true, reason: 'accepted' };
}

// A non-owner activation is a read transaction over the incumbent PTY grid. It may
// subscribe to history/live projection, but it cannot resize the PTY or impersonate
// the geometry owner. The owner lease generation and both the leased/current PTY grid
// must still match when every activation boundary is evaluated.
function validateReadOnlyActivationFence(lease, input = {}) {
  if (!lease || !lease.clientId) return { ok: false, reason: 'owner-missing' };
  if (input.ownerIsLive !== true) return { ok: false, reason: 'owner-not-live' };
  if (!String(input.claimantId || '') || String(input.claimantId) === lease.clientId) {
    return { ok: false, reason: 'owner-client-not-read-only' };
  }
  const socketGeneration = integer(input.socketGeneration);
  if (!socketGeneration
      || (input.expectedSocketGeneration != null
        && socketGeneration !== integer(input.expectedSocketGeneration))) {
    return { ok: false, reason: 'socket-generation-stale' };
  }
  if (input.claimantConnected !== true) return { ok: false, reason: 'claimant-not-connected' };
  if (input.claimantSubscribed !== true) return { ok: false, reason: 'claimant-not-subscribed' };
  if (input.claimantVisible !== true) return { ok: false, reason: 'claimant-not-visible' };
  if (integer(input.ownerGeneration) !== lease.ownerGeneration) {
    return { ok: false, reason: 'owner-generation-stale' };
  }
  const cols = integer(input.cols, { max: 1000 });
  const rows = integer(input.rows, { max: 1000 });
  if (cols !== lease.cols || rows !== lease.rows) return { ok: false, reason: 'grid-mismatch' };
  if (integer(input.ptyCols, { max: 1000 }) !== cols
      || integer(input.ptyRows, { max: 1000 }) !== rows) {
    return { ok: false, reason: 'pty-grid-mismatch' };
  }
  return { ok: true, reason: 'read-only-accepted' };
}

function geometryClaimCommitDecision(input = {}) {
  const targetCols = integer(input.targetCols, { max: 1000 });
  const targetRows = integer(input.targetRows, { max: 1000 });
  if (!targetCols || !targetRows) return { action: 'reject', reason: 'grid-invalid' };
  const ptyCols = integer(input.ptyCols, { max: 1000 });
  const ptyRows = integer(input.ptyRows, { max: 1000 });
  if (targetCols === ptyCols && targetRows === ptyRows) {
    return { action: 'commit', reason: 'grid-already-committed' };
  }
  if (input.hasPty === true && input.outputInFlight === true) {
    if (input.allowStreamingGridCommit === true) {
      return { action: 'apply-grid-before-commit', reason: 'streaming-grid-transition-safe' };
    }
    return { action: 'wait-for-stream-quiet', reason: 'streaming-grid-transition-queued' };
  }
  return { action: 'apply-grid-before-commit', reason: 'grid-transition-required' };
}

function revokeGeometryLease(lease) {
  const generation = Math.max(0, Number(lease?.ownerGeneration) || 0) + 1;
  return Object.freeze({
    protocolVersion: 2, clientId: '', socketGeneration: 0,
    ownerGeneration: generation, measurementId: 0, layoutEpoch: 0,
    cols: 0, rows: 0, claimedAtMs: 0, lastInteractionAtMs: 0,
  });
}

// The server revokes the geometry lease at multiple sites with no client-facing message,
// so the revoked client's belief (`_geometryClaimDispositionV2 === 'accepted'`) never resets
// until a manifest ack that hidden-deferral can prevent forever. This is the PURE decision
// half of "should we tell the revoked client" — side effects (finding the live ws, sending,
// logging) stay in server.js so this stays unit-testable without a socket. `previousLease` is
// the lease captured BEFORE `revokeGeometryLease` overwrote it; `nextLease` is what
// `revokeGeometryLease` returned (carries the incremented ownerGeneration the client needs to
// distinguish this revoke from a future one it may already know about).
function geometryLeaseRevokeNotifyDecision({ enabled, previousLease, nextLease } = {}) {
  if (enabled === false) return { notify: false, reason: 'flag-off' };
  const clientId = String(previousLease?.clientId || '');
  if (!clientId) return { notify: false, reason: 'no-prior-owner' };
  const ownerGeneration = Math.max(0, Number(nextLease?.ownerGeneration) || 0);
  return { notify: true, reason: 'lease-revoked', clientId, ownerGeneration };
}

// Reasons that mean the
// SOCKET sent a malformed/incompatible message (wrong shape/type/protocol version) are not
// retryable as-is -- resending the identical bad message cannot converge, only a client code fix
// can. Every other refusal reason describes a state RACE (stale generation/measurement,
// visibility/subscription not yet caught up, a live owner holding the lease) that a fresh claim
// built from the taught fields CAN resolve, so it stays retryable:true.
const _PROTOCOL_INCOMPATIBLE_REFUSAL_REASONS = new Set([
  'claim-shape-invalid', 'claim-type-invalid', 'measurement-shape-invalid', 'schema-version-invalid',
  'resize-shape-invalid', 'resize-type-invalid', 'resize-version-unsupported',
  'invalid-activation-request', 'activation-v2-disabled',
]);
function isGeometryRefusalRetryable(reason) {
  return !_PROTOCOL_INCOMPATIBLE_REFUSAL_REASONS.has(String(reason || ''));
}

// Pure bounded-forced-convergence decision. All inputs are primitives (not the
// raw lease/claim/session objects) so this is testable without constructing any of those shapes.
// `activationEpoch` is the caller's notion of "one attempt cycle" -- the real terminal activation
// epoch at the admission-fence site, or the claim's socketGeneration at the claim-rejection site
// (claims carry no activationEpoch field) -- either way it must advance once per genuine retry
// wave so this can fire "at most once per epoch" without either starving (never firing) or
// storming (firing on every retry within the same wave).
function shouldForceConvergence({
  claimantId,
  soleVisibleSubscribedClientId,
  claimMeasurementId,
  leaseMeasurementId,
  hasOpenTurn,
  activationEpoch,
  forcedConvergenceEpoch,
  wedgeAgeMs = 0,
  recoveryMeasurement = false,
} = {}) {
  // A divergence-recovery attempt this old must not keep waiting on an open turn --
  // below the threshold, or outside a recovery attempt, the veto is unchanged.
  const openTurnOverridden = recoveryMeasurement === true
    && Number(wedgeAgeMs || 0) >= GEOMETRY_OPEN_TURN_OVERRIDE_MS;
  if (hasOpenTurn !== false && !openTurnOverridden) return false;
  const claimant = String(claimantId || '');
  if (!claimant) return false;
  if (String(soleVisibleSubscribedClientId || '') !== claimant) return false;
  if (!(Number(claimMeasurementId || 0) > Number(leaseMeasurementId || 0))) return false;
  if (forcedConvergenceEpoch != null && Number(forcedConvergenceEpoch) === Number(activationEpoch || 0)) {
    return false;
  }
  return true;
}

// Pure lease construction for a forced-convergence commit -- the shape
// shouldForceConvergence just cleared. Side effects (PTY resize, session write, diagnostic) stay
// in server.js's _tryForceGeometryConvergence; this is the object-shape half, so the SAME code the
// server commits with is directly testable here.
function buildForcedConvergenceLease({
  previousLease, claimantId, cols, rows, measurementId, layoutEpoch, socketGeneration, activationEpoch,
} = {}) {
  return Object.freeze({
    protocolVersion: 2,
    clientId: String(claimantId || ''),
    socketGeneration: Number(socketGeneration || 0),
    ownerGeneration: Math.max(0, Number(previousLease?.ownerGeneration) || 0) + 1,
    measurementId: Number(measurementId || 0),
    layoutEpoch: Number(layoutEpoch || 0),
    cols: Math.max(0, Number(cols) || 0),
    rows: Math.max(0, Number(rows) || 0),
    claimedAtMs: Date.now(),
    lastInteractionAtMs: Number(previousLease?.lastInteractionAtMs || 0),
    _forcedConvergenceEpoch: Number(activationEpoch || 0),
  });
}

// The wedge actor's precondition -- a divergence naming any of these three
// fields describes the GRID/measurement, not a pure lease/phase disagreement, and is the shape
// convergence can actually fix. Pure so the wedge site's branch is unit-testable without a
// socket.
const GRID_DIVERGENCE_FIELDS = Object.freeze(new Set(['measurementId', 'cols', 'rows']));
function hasGridDivergenceFields(fields) {
  return Array.isArray(fields) && fields.some((field) => GRID_DIVERGENCE_FIELDS.has(field));
}

// The wedge actor feeds the CLIENT-reported measurementId into
// shouldForceConvergence's claimMeasurementId>leaseMeasurementId conjunct -- but a client
// with no current fit proof always reports 0 (see the client census), which can never exceed a
// live lease and makes forced convergence arithmetically impossible forever. This mints a
// server-side measurement one past the lease so the SAME conjunct passes by construction,
// tagged so callers can tell it apart from a client-proven one. Pure; null on a non-positive
// viewport (nothing to converge to).
function mintRecoveryMeasurement(lease, viewport) {
  const cols = Number(viewport?.cols) || 0;
  const rows = Number(viewport?.rows) || 0;
  if (!(cols > 0) || !(rows > 0)) return null;
  return Object.freeze({
    measurementId: Number(lease?.measurementId || 0) + 1,
    cols,
    rows,
    provenance: 'divergence-recovery',
  });
}

// Choose what to feed shouldForceConvergence's measurement conjunct: the client's own
// measurement when it has one (unchanged ordinary path), otherwise a minted recovery
// measurement built from the reported viewport (or null when there is no usable viewport).
function resolveConvergenceMeasurement(lease, clientMeasurementId, viewport) {
  const claimMeasurementId = Number(clientMeasurementId || 0);
  if (claimMeasurementId > 0) return { measurementId: claimMeasurementId, recoveryMeasurement: false };
  const minted = mintRecoveryMeasurement(lease, viewport);
  if (!minted) return { measurementId: claimMeasurementId, recoveryMeasurement: false };
  return {
    measurementId: minted.measurementId, cols: minted.cols, rows: minted.rows, recoveryMeasurement: true,
  };
}

module.exports = {
  GeometryClaimValidationError,
  INTERACTION_INTENTS,
  sanitizeGeometryClaim,
  sanitizeGeometryResize,
  reduceGeometryClaim,
  reduceRevalidateClaim,
  validateGeometryFence,
  validateGeometryInputAuthority,
  validateReadOnlyActivationFence,
  geometryClaimCommitDecision,
  revokeGeometryLease,
  geometryLeaseRevokeNotifyDecision,
  isGeometryRefusalRetryable,
  shouldForceConvergence,
  buildForcedConvergenceLease,
  hasGridDivergenceFields,
  mintRecoveryMeasurement,
  resolveConvergenceMeasurement,
};
