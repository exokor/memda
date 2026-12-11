'use strict';

// Fixtures extracted from tests/session-status-ledger.test.js so the test file
// stays under the file-size cap. Moved verbatim; only require paths changed.

const { SessionStatusLedger, PROVIDER_STATUS_POLICY } = require('../../lib/session-status-ledger');
const rt = require('../../lib/session-status-runtime');

const T0 = 1_000_000_000_000;
const S = 1000;
const mk = (providerId = 'claude-code', extra = {}) =>
  new SessionStatusLedger({ sessionId: 's1', providerId, now: T0, ...extra });
const rec = (l, kind, dt, opts = {}) => l.record(kind, { at: T0 + dt, ...opts });
const v = (l, dt) => l.verdict(T0 + dt);
const STALL = PROVIDER_STATUS_POLICY['claude-code'].stallMs;

function bindingsFor(over = {}) {
  const calls = { closed: [], wake: [], diag: [], dirty: 0 };
  const detector = over.detector || null;
  const b = rt.createBindings({
    providerIdForSession: () => 'claude-code',
    recordDiagnostic: (id, k, p) => calls.diag.push({ id, k, p }),
    markHeartbeatDirty: () => { calls.dirty += 1; },
    wakeQueue: (id, reason) => calls.wake.push({ id, reason }),
    detectorFor: () => detector,
    mouseProvoked: () => false,
    markTurnClosed: (session, now, source, opts) => calls.closed.push({ source, opts }),
    broadcastList: () => {},
    maybeAutoNudge: () => false,
    scheduleBackstop: () => {},
    stallDefaultMs: () => 600000,
    restoreStarting: () => !!over.restoring,
    isLiveTerminal: (s) => !!s.ptyProcess,
    hasPendingWake: () => !!over.pendingWake,
    fsp: null,
    ...over.deps,
  });
  return { b, calls };
}

const readyDetector = { detectReadyComposer: () => true };

function h(over = {}) {
  const dirty = [];
  const b = rt.createBindings({
    providerIdForSession: () => over.provider || 'claude-code', recordDiagnostic: () => {},
    markHeartbeatDirty: (s) => dirty.push(s.id), wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false,
    markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {},
    stallDefaultMs: () => over.stallMs || 600000, restoreStarting: () => false, isLiveTerminal: () => true,
    hasPendingWake: () => false, fsp: null,
  });
  return { b, dirty };
}

const drain = (dirty) => dirty.splice(0).length;

module.exports = {
  T0,
  S,
  mk,
  rec,
  v,
  STALL,
  bindingsFor,
  readyDetector,
  h,
  drain,
};
