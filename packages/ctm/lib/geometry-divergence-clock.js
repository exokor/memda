'use strict';

const { resolveConvergenceMeasurement } = require('./terminal-geometry-claim');
const { isBorrowedSession } = require('./session-geometry-borrow');

// A wedge report that names
// rows/cols/measurementId as divergent has no clock today -- each report is judged in
// isolation, so a 16-minute-old divergence looks identical to a brand-new one and the
// wedge actor's hasOpenTurn veto can hold geometry hostage indefinitely.
// This module is the ONE clock two consumers read: (1) the wedge actor's forced-
// convergence call (shouldForceConvergence's hasOpenTurn override past
// GEOMETRY_OPEN_TURN_OVERRIDE_MS) and (2) a lease-staleness "reconcilable" read past the
// shorter GEOMETRY_DIVERGENCE_RECONCILE_MS. Pure except for the session-scoped timestamp
// it reads/writes (`session._geometryDivergenceSince`), so it stays unit-testable without a
// socket -- the same discipline as the rest of lib/terminal-geometry-claim.js.
const GEOMETRY_DIVERGENCE_RECONCILE_MS = 10000;
const GEOMETRY_OPEN_TURN_OVERRIDE_MS = 15000;

function _divergesOnGrid(fields) {
  return Array.isArray(fields) && fields.some(
    (field) => field === 'measurementId' || field === 'cols' || field === 'rows',
  );
}

// `now` legitimately can be 0 in a test's synthetic clock -- `Number(x) || fallback` would
// wrongly treat that as "unset" and substitute the real wall clock.
function _now(value) {
  return Number.isFinite(Number(value)) ? Number(value) : Date.now();
}

// Stamp/clear the divergence-since marker for `session` based on the CURRENT report's
// fields. A different clientId diverging resets the clock (only the current divergent
// client's age matters -- matches the sole-visible-client rule elsewhere). Returns the
// (possibly unchanged) marker, or null when the report is clean.
function recordDivergence(session, clientId, fields, now = Date.now()) {
  if (!session) return null;
  // While the phone borrows the
  // terminal's columns the PTY is narrower than the desktop's pane BY DESIGN, so a grid divergence
  // here is the feature working, not a wedge. The clock is SKIPPED -- neither stamped nor cleared --
  // for as long as the borrow holds, so the report costs nothing and the borrow's own end restores the
  // pane; the next clean report retires the marker as usual. Skipped here, in the module that already
  // reads the session, rather than at the one call site (either works; this also covers
  // `wedgeAgeMs`'s other consumers).
  if (isBorrowedSession(session)) return null;
  if (!_divergesOnGrid(fields)) {
    session._geometryDivergenceSince = null;
    return null;
  }
  const existing = session._geometryDivergenceSince;
  const id = String(clientId || '');
  if (!existing || existing.clientId !== id) {
    session._geometryDivergenceSince = { clientId: id, at: _now(now) };
  }
  return session._geometryDivergenceSince;
}

// How long (ms) the CURRENT clientId's divergence has been running, or 0 when there is no
// active marker for that client (clean, or a different client's divergence).
function wedgeAgeMs(session, clientId, now = Date.now()) {
  // A borrowed session is never "aged" -- see recordDivergence above. This is also what keeps
  // `isDivergenceReconcilable` (consumer 2) false for the borrowed width.
  if (isBorrowedSession(session)) return 0;
  const since = session?._geometryDivergenceSince;
  if (!since || since.clientId !== String(clientId || '')) return 0;
  return Math.max(0, _now(now) - Number(since.at || 0));
}

// Call-site convenience for the one place both writes AND reads the clock in the same
// breath (server.js _recordTerminalAuthorityReport): stamp/clear, then hand back the age.
function recordDivergenceAndAge(session, clientId, fields, now = Date.now()) {
  recordDivergence(session, clientId, fields, now);
  return wedgeAgeMs(session, clientId, now);
}

// Consumer 2: a lease held by the client itself (leaseOwnerMatches) whose divergence has
// run past the shorter reconcile threshold is worth surfacing as "reconcilable" even before
// the longer open-turn override kicks in.
function isDivergenceReconcilable(session, clientId, { leaseOwnerMatches, now = Date.now() } = {}) {
  if (leaseOwnerMatches !== true) return false;
  return wedgeAgeMs(session, clientId, now) >= GEOMETRY_DIVERGENCE_RECONCILE_MS;
}

// Call-site consolidation for the wedge actor (server.js _recordTerminalAuthorityReport):
// builds the full `_tryForceGeometryConvergence` options object from the raw report + lease
// + this clock's age in one call, so the server.js call site stays a single expression.
function resolveWedgeConvergenceInput({
  lease, claimantId, details, lastClientFence, socketGeneration, wedgeAgeMs: age,
} = {}) {
  const viewport = {
    cols: Number(details?.cols) || Number(lastClientFence?.viewportCols) || 0,
    rows: Number(details?.rows) || Number(lastClientFence?.viewportRows) || 0,
  };
  const resolved = resolveConvergenceMeasurement(lease, details?.measurementId, viewport);
  return {
    claimantId, cols: resolved.cols || details?.cols, rows: resolved.rows || details?.rows,
    measurementId: resolved.measurementId, layoutEpoch: 0, socketGeneration: Number(socketGeneration || 0),
    activationEpoch: details?.activationEpoch, wedgeAgeMs: age, recoveryMeasurement: resolved.recoveryMeasurement,
  };
}

module.exports = {
  GEOMETRY_DIVERGENCE_RECONCILE_MS,
  GEOMETRY_OPEN_TURN_OVERRIDE_MS,
  recordDivergence,
  wedgeAgeMs,
  recordDivergenceAndAge,
  isDivergenceReconcilable,
  resolveWedgeConvergenceInput,
};
