'use strict';

// Pure matcher for `_onTerminalGeometryClaimAckV2`. The bug this fixes: the original
// inline handler required `msg.measurementId === s._terminalMeasurementV2.measurementId`
// (the CURRENT measurement) before it would even look at the awaiting claim. During a
// tab switch the measurement can refresh within milliseconds of the claim being sent
// (a tab switch can refresh the measurement mid-flight), so a rejection ack that still carries the corrected
// `ownerGeneration` for the just-superseded measurement gets silently dropped:
// `_terminalGeometryClaimAwaitingV2` never clears and the one-shot CAS retry never
// fires. This matcher deliberately takes NO `currentMeasurementId` input — matching is
// against the AWAITING claim only, never against "is this still current".
(function initTerminalGeometryClaimAck(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TerminalGeometryClaimAck = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTerminalGeometryClaimAck() {
  // Every claim-ack now carries the teach shape
  // {ownerGeneration, leaseMeasurementId, ptyCols/ptyRows (or committedGrid)} on every
  // disposition, including a generation-mismatched one. Extract it defensively (falls back
  // to committedGrid.cols/rows for the claim-ack-v2 shape) so a previous server message
  // (missing fields) still degrades to a harmless all-zero teach payload.
  function extractTeach(msg) {
    if (!msg) return null;
    return {
      ownerGeneration: Math.max(0, Number(msg.ownerGeneration) || 0),
      leaseMeasurementId: Math.max(0, Number(msg.leaseMeasurementId) || 0),
      ptyCols: Math.max(0, Number(msg.ptyCols ?? msg.committedGrid?.cols) || 0),
      ptyRows: Math.max(0, Number(msg.ptyRows ?? msg.committedGrid?.rows) || 0),
    };
  }

  // evaluateGeometryClaimAck({ awaiting, msg, currentSocketGeneration })
  //   -> { action: 'reset', why, teach } | { action: 'ignore', why }
  //    | { action: 'absorb', accepted, shouldCasRetry }
  //
  // A generation-bump or foreign-claim ack is the only unlock signal available
  // when the client's own belief has gone stale -- silently dropping it (the old
  // 'ignore' contract) left `_terminalGeometryClaimAwaitingV2` set forever. This module has
  // no environment/flag access, so it unconditionally reports the new 'reset' verdict with
  // its teach payload; the CALLER decides whether to act on it or fall back to
  // ignore-equivalent behavior when its own client flag is off.
  function evaluateGeometryClaimAck({ awaiting, msg, currentSocketGeneration } = {}) {
    if (Number(msg?.socketGeneration || 0) !== Number(currentSocketGeneration || 0)) {
      return { action: 'reset', why: 'socket-generation', teach: extractTeach(msg) };
    }
    if (!awaiting) {
      return { action: 'ignore', why: 'no-awaiting' };
    }
    if (Number(msg?.measurementId || 0) !== Number(awaiting.measurementId || 0)
        || Number(msg?.expectedOwnerGeneration || 0) !== Number(awaiting.expectedOwnerGeneration || 0)) {
      return { action: 'reset', why: 'foreign-claim', teach: extractTeach(msg) };
    }
    const accepted = msg?.disposition === 'accepted';
    const shouldCasRetry = !accepted && msg?.reason === 'owner-generation-mismatch';
    return { action: 'absorb', accepted, shouldCasRetry };
  }

  return Object.freeze({ evaluateGeometryClaimAck });
});
