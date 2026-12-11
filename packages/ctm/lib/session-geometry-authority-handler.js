'use strict';

// Server-side geometry ownership reducer. It deliberately owns viewer/grid/PTY
// authority only; the legacy V2 activation transport delegates here temporarily.
const {
  GeometryClaimValidationError, sanitizeGeometryClaim, reduceGeometryClaim,
  reduceRevalidateClaim, geometryClaimCommitDecision, INTERACTION_INTENTS,
} = require('./terminal-geometry-claim');
const { geometryFocusClaimDecision, hasLiveGeometryOwner } = require('./geometry-focus-owner');
const { graceClaimSettlement } = require('./geometry-revoke-grace');

const REQUIRED_DEPS = Object.freeze([
  '_applyForcedClaimConvergence', '_applyPrimaryPtyResize', '_broadcastViewerRoles',
  '_cancelGeometryRevokeGrace', '_claimGeometryFocus', '_clearRowsFlapDebounce',
  '_commitGeometryLease', '_executeGeometryRevokeGrace', '_geometryDepartGraceUntil',
  '_geometryFocusClaimedAt', '_geometryFocusClient', '_geometryLease',
  '_geometryRevokeGraceTracker', '_lifecycleClientKind', '_providerIdFromCmd',
  '_ptyOutputInFlight', '_recordTerminalGeometryClaimDiagnostic', '_recordViewerDims',
  '_scheduleDeferredRestoreStart', '_scheduleGeometryFocusClaim', '_scheduleSecondaryPush',
  '_sendTerminalGeometryClaimAckV2', '_sessionHasEligibleGeometryCandidate', '_viewerDimensions',
  'CTM_FRESH_PROCESS_ADOPT_ENABLED', 'CTM_FRESH_PROCESS_ADOPT_MS',
  'CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED',
  'CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED', 'GEOMETRY_OWNER_MIN_HOLD_MS',
  'getSession', 'isSubscribed', 'isSecondaryViewer', 'recordSessionDiagnostic',
]);

let deps = null;

function configure(next) {
  deps = next || null;
}

function requireConfigured() {
  if (!deps) throw new Error('session-geometry-authority-handler: configure() must be called before handleSessionGeometryClaim()');
  for (const name of REQUIRED_DEPS) {
    if (!(name in deps)) throw new Error(`session-geometry-authority-handler: missing dependency ${name}`);
  }
  return deps;
}

// Warm-switch geometry claim convergence: a claim
// that fails a precondition the SAME socket controls ('not-subscribed', 'not-visible')
// is not simply dropped -- it is parked here and replayed (letting the CAS in
// reduceGeometryClaim decide with the ORIGINAL expectedOwnerGeneration) once
// handleSetVisible/_subscribeStateSyncClient make the precondition true. Newest park
// wins per session: a socket flipping visible/hidden repeatedly must never
// grow this map past one entry per session.
const GEOMETRY_CLAIM_PARK_TTL_MS = 30000;

function _parkGeometryClaim(ws, sessionId, claim, reason, now = Date.now()) {
  if (!(ws._geometryClaimAwaitingPrecondition instanceof Map)) ws._geometryClaimAwaitingPrecondition = new Map();
  ws._geometryClaimAwaitingPrecondition.set(sessionId, {
    claim: {
      type: 'terminal-geometry-claim-v2', id: claim.id, socketGeneration: claim.socketGeneration,
      intent: claim.intent, expectedOwnerGeneration: claim.expectedOwnerGeneration, measurement: { ...claim.measurement },
    },
    reason, parkedAt: now,
  });
  try { requireConfigured().recordSessionDiagnostic(sessionId, 'terminal-geometry-claim-parked', { reason }); } catch { /* expected: diagnostics never gate a park */ }
}

// Called by handleSetVisible (after applyVisibleSet + grace cancel, before revoke/
// arbitrate) for every id in nextVisible, and by _subscribeStateSyncClient after a
// successful subscribe. A replay that STILL fails its precondition is dropped, not
// re-parked (a socket that isn't actually visible/subscribed must not keep retrying on
// every subsequent visibility heartbeat).
function replayParkedGeometryClaim(ws, sessionId, { now = Date.now() } = {}) {
  const { getSession, isSubscribed, recordSessionDiagnostic } = requireConfigured();
  const parked = ws?._geometryClaimAwaitingPrecondition instanceof Map ? ws._geometryClaimAwaitingPrecondition.get(sessionId) : null;
  if (!parked) return { replayed: false, reason: 'none' };
  // Evidence (a race seen in the retained-viewer path): every dropped replay used to be silent, so a
  // viewer whose only claim was refused 'not-visible' and never re-ran left no trace of WHY.
  const drop = (reason, { retainPark = false } = {}) => {
    if (!retainPark) ws._geometryClaimAwaitingPrecondition.delete(sessionId);
    recordSessionDiagnostic(sessionId, 'terminal-geometry-claim-replay-dropped', {
      reason, parkedReason: parked.reason, parkedMs: now - parked.parkedAt, retained: retainPark,
      subscribed: !!isSubscribed(ws, sessionId), visible: ws.viewing instanceof Set && ws.viewing.has(sessionId),
    });
    return { replayed: false, reason };
  };
  if (now - parked.parkedAt > GEOMETRY_CLAIM_PARK_TTL_MS) return drop('expired');
  if (!getSession(sessionId)) return drop('session-not-found');
 // a replay that runs while the
  // precondition is STILL false must not consume the park: a subscribe-path
  // replay can run just after a 'not-visible' park (subscribed:true, visible:false) and eat it
  // so the set-visible that followed replayed nothing and the sole viewer stayed lease-less.
  // The park stays bounded by the TTL above and by newest-wins in _parkGeometryClaim.
  if (!isSubscribed(ws, sessionId) || !(ws.viewing instanceof Set) || !ws.viewing.has(sessionId)) return drop('precondition-still-false', { retainPark: true });
  ws._geometryClaimAwaitingPrecondition.delete(sessionId);
  const outcome = handleSessionGeometryClaim(ws, parked.claim, { replayedFrom: parked.reason });
  recordSessionDiagnostic(sessionId, 'terminal-geometry-claim-replayed', { reason: parked.reason, parkedMs: now - parked.parkedAt, disposition: String(outcome?.disposition || '') });
  return { replayed: true, disposition: String(outcome?.disposition || '') };
}

// A claim carrying an interaction intent -- pointer, keyboard or split-focus --
// means a HUMAN just used the desktop terminal, so the phone's borrowed columns end HERE, before this
// claim is arbitrated. Ending first is what makes the claim's own resize land: the borrow's gate is
// gone by the time arbitration commits, and the borrow's restore has already put the desktop's own
// size back. Ending also records the borrowing device, so its next borrow answers
// `geometry_borrow_preempted` instead of silently taking the columns back.
//
// Module-level, called in one line from the handler, so the handler keeps its own-line budget
// (docs/contributing/function-size.md). `_endGeometryBorrow` is OPTIONAL on purpose -- not part of
// REQUIRED_DEPS -- so a caller composed before the borrow existed still configures this handler; the
// typeof guard below is the whole contract.
function _endGeometryBorrowForInteractionClaim(session, sessionId, claim) {
  const endBorrow = requireConfigured()._endGeometryBorrow;
  if (typeof endBorrow === 'function' && INTERACTION_INTENTS.has(claim.intent)) {
    endBorrow(session, sessionId, 'interaction-claim');
  }
}

// after a CTM restart a viewer whose link re-opens during the restore
// window sends its geometry claim for an id the restore loop has not inserted YET. That id is NOT
// "session-not-found" -- it is the SAME non-terminal "restore-starting" `handleTerminalBootstrap`
// (lib/terminal-attach-geometry.js) and `handleWake` (lib/ws/lifecycle.js) already resolve through
// the restore-window verdict.
//
// The evidence for what answers this claim (client code is a boot snapshot -- the fix must be
// server-only):
//   * public/js/terminal-geometry-claim-ack.js's matcher and its caller
//     (`_onTerminalGeometryClaimAckV2`, public/js/terminal/runtime-02.js) have exactly three
//     non-lie outcomes, and NONE fits a session that does not exist yet:
//       - 'accepted' would fabricate authority;
//       - disposition 'queued' sets `_terminalGeometryClaimQueuedV2`, which EXEMPTS the 5 s
//         silent-ACK watchdog (public/js/terminal/runtime-14.js `_evaluateGeometryClaimAckDeadline`)
//         and promises a bounded server timer (`_scheduleGeometryFocusClaim`) this handler cannot
//         schedule without a session -- a worse wedge than silence, not a better one;
//       - disposition 'retained'/'live-owner-retained' writes a read-only grant from
//         `committedGrid`/`ownerGeneration` there is no lease for -- fabricated authority.
//     Every other reason collapses into the generic rejection branch, i.e. exactly the terminal
//     refusal this branch exists to remove, and it un-arms the watchdog that would otherwise
//     re-drive. So the honest reply is NO ack.
//   * What re-drives instead of an ack: retention. The retained socket is pushed into
//     `session.clients` by the insertion seam and receives
//     `session-wake-ready phase:'restored'` (lib/restore-window-verdict.js); the client's
//     session-wake-ready case (public/index.html `onSessionLifecycleEvent`) re-arms bootstrap for a
//     non-'adopted' source and, on 'adopted', resolves the awaiting-live wait -- both re-request
//     terminal-bootstrap, whose result re-fits and re-claims. And with no ack sent, the client's own
//     5 s `_evaluateGeometryClaimAckDeadline` -> `_reclaimGeometryAfterRevoke('ack-deadline')`
//     watchdog is ALSO still armed as a second, independent re-drive (bounded 3/30 s).
//
// Module-level and called in ONE line from the handler (`if (!session) return ...`), the same
// budget-preserving shape as `_endGeometryBorrowForInteractionClaim` above (a frozen function may
// not grow -- docs/contributing/function-size.md). `_restoreWindowPending`/
// `_retainRestoreAwaitingSocket` are OPTIONAL deps by design (the same shape as
// `_endGeometryBorrow`): a caller composed before this branch existed, or a partial test harness,
// keeps today's terminal `session-not-found` refusal rather than throwing. An id that is
// restore-window-pending is retained (when the socket is still open) and this returns the
// non-terminal hold outcome; every id outside the startup set still throws today's refusal.
function _restoreWindowHoldOrRefuseSession(ws, sessionId, claim, measurementId) {
  const { _restoreWindowPending, _retainRestoreAwaitingSocket, recordSessionDiagnostic } = requireConfigured();
  if (typeof _restoreWindowPending !== 'function' || _restoreWindowPending(sessionId) !== true) {
    throw new GeometryClaimValidationError('session-not-found', 'session was not found');
  }
  if (typeof _retainRestoreAwaitingSocket === 'function') _retainRestoreAwaitingSocket(sessionId, ws);
  recordSessionDiagnostic(sessionId, 'terminal-geometry-claim-restore-window-retained', {
    reason: 'restore-starting', intent: String(claim?.intent || ''), measurementId: Number(measurementId) || 0,
  });
  return { disposition: 'restore-starting', reason: 'restore-starting' };
}

function handleSessionGeometryClaim(ws, msg, replayOpts = {}) {
  const {
    _applyForcedClaimConvergence, _applyPrimaryPtyResize, _broadcastViewerRoles,
    _cancelGeometryRevokeGrace, _claimGeometryFocus, _clearRowsFlapDebounce,
    _executeGeometryRevokeGrace, _geometryRevokeGraceTracker, _lifecycleClientKind,
    _providerIdFromCmd, _ptyOutputInFlight, _recordTerminalGeometryClaimDiagnostic,
    _recordViewerDims, _commitGeometryLease, _geometryDepartGraceUntil, _geometryFocusClaimedAt, _geometryFocusClient, _geometryLease, _scheduleDeferredRestoreStart, _scheduleGeometryFocusClaim,
    _scheduleSecondaryPush, _sendTerminalGeometryClaimAckV2,
    _sessionHasEligibleGeometryCandidate, _viewerDimensions, CTM_FRESH_PROCESS_ADOPT_ENABLED, CTM_FRESH_PROCESS_ADOPT_MS,
    CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED, CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED,
    GEOMETRY_OWNER_MIN_HOLD_MS, getSession, isSubscribed, isSecondaryViewer, recordSessionDiagnostic,
  } = requireConfigured();
  if (!CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED || !ws || ws.readyState !== 1) return;
  const queuedReplay = replayOpts?.queuedReplay === true;
  let sessionId = typeof msg?.id === 'string' ? msg.id.slice(0, 128) : '';
  let session = null;
  let disposition = 'rejected';
  let dimsBefore = null;
  let reason = 'session-not-found';
  let measurementId = 0;
  let expectedOwnerGeneration = Math.max(0, Number(msg?.expectedOwnerGeneration) || 0);
  let ownerGeneration = 0;
  let committedGrid = { cols: 0, rows: 0 };
  let queuedDueAt = 0;
  let broadcastRolesAfterAck = false;
  // The diagnostic below runs even when sanitizeGeometryClaim threw (or the claim never
  // reached arbitration), so the sanitized claim is hoisted out of the try to be readable there.
  let claim = null;
  try {
    claim = sanitizeGeometryClaim(msg, Number(ws.socketGeneration || 0));
    sessionId = claim.id;
    session = getSession(sessionId);
    let currentLease = _geometryLease(session, sessionId);
    if (session) {
      const graceOwnerClientId = String(currentLease?.clientId || '');
      if (_geometryRevokeGraceTracker.has(sessionId, graceOwnerClientId)) {
        const settlement = graceClaimSettlement(graceOwnerClientId, ws.clientId);
        if (settlement === 'cancelled') _cancelGeometryRevokeGrace(sessionId, graceOwnerClientId, 'cancelled');
        // A non-interaction claim (e.g. 'activation') must not preempt
        // a pending revoke grace -- only an interaction intent may steal it early.
        else if (settlement === 'executed-preempt' && INTERACTION_INTENTS.has(claim.intent)) _executeGeometryRevokeGrace(sessionId, graceOwnerClientId, 'executed-preempt');
        currentLease = _geometryLease(session, sessionId);
      }
    }
    ownerGeneration = Math.max(0, Number(currentLease?.ownerGeneration) || 0);
    committedGrid = { cols: Math.max(0, Number(session?._ptyCols) || 0), rows: Math.max(0, Number(session?._ptyRows) || 0) };
    measurementId = claim.measurement.measurementId;
    expectedOwnerGeneration = claim.expectedOwnerGeneration;
    if (!session) return _restoreWindowHoldOrRefuseSession(ws, sessionId, claim, measurementId);
    _endGeometryBorrowForInteractionClaim(session, sessionId, claim); // the helper above
    if (!isSubscribed(ws, sessionId)) {
      if (!replayOpts.replayedFrom) _parkGeometryClaim(ws, sessionId, claim, 'not-subscribed');
      throw new GeometryClaimValidationError('not-subscribed', 'claimant is not subscribed');
    }
    if (!(ws.viewing instanceof Set) || !ws.viewing.has(sessionId)) {
      if (!replayOpts.replayedFrom) _parkGeometryClaim(ws, sessionId, claim, 'not-visible');
      throw new GeometryClaimValidationError('not-visible', 'claimant surface is not visible');
    }
    if (ws.clientBuild?.geometryOwnerEligible === false && _sessionHasEligibleGeometryCandidate(session, sessionId, ws)) {
      throw new GeometryClaimValidationError('owner-ineligible', 'an eligible viewer outranks this stale claimant');
    }
    ws._geometryClaimV2Negotiated = true;
    if (!(ws._geometryClaimV2Latest instanceof Map)) ws._geometryClaimV2Latest = new Map();
    ws._geometryClaimV2Latest.set(sessionId, {
      type: 'terminal-geometry-claim-v2', id: claim.id, socketGeneration: claim.socketGeneration,
      intent: claim.intent, expectedOwnerGeneration: claim.expectedOwnerGeneration, measurement: { ...claim.measurement },
    });
    const claimantId = String(ws.clientId || '');
    const claimantIsLeaseOwner = !!currentLease
      && currentLease.clientId === claimantId
      && currentLease.socketGeneration === claim.socketGeneration;
    dimsBefore = _viewerDimensions(ws, sessionId); // null when this socket has no row yet
    if (!claimantIsLeaseOwner) {
 // a claim that reached arbitration is a
      // measurement from a live, subscribed, visible viewer. Register it whatever the lease decides --
      // otherwise a viewer whose claim is 'retained' is never in viewers, never told 'secondary'
      // never pushed (a wedge-two-viewer.spec.js regression).
      _recordViewerDims(ws, sessionId, claim.measurement.cols, claim.measurement.rows, 'measured');
    }
    const silentRevalidate = reduceRevalidateClaim(currentLease, { claim, claimantId: String(ws.clientId || '') });
    if (silentRevalidate) {
      const receipt = _commitGeometryLease(session, sessionId, silentRevalidate.lease);
      if (receipt.status === 'rejected') throw new GeometryClaimValidationError('candidate-transition-rejected', 'candidate rejected revalidation');
      currentLease = _geometryLease(session, sessionId);
      disposition = silentRevalidate.disposition;
      reason = silentRevalidate.reason;
      ownerGeneration = silentRevalidate.lease.ownerGeneration;
      measurementId = silentRevalidate.lease.measurementId;
      committedGrid = { cols: silentRevalidate.lease.cols, rows: silentRevalidate.lease.rows };
    } else {
      const incumbent = _geometryFocusClient(session, sessionId);
      const otherOwnerIsLive = (hasLiveGeometryOwner({ owner: incumbent, clients: session.clients }) && incumbent !== ws)
        || isSecondaryViewer(session, ws);
      const interactionIntent = claim.intent === 'pointer' || claim.intent === 'keyboard' || claim.intent === 'split-focus';
      let interactionAllowed = interactionIntent;
      if (otherOwnerIsLive && interactionIntent) {
        const arbitration = geometryFocusClaimDecision({
          ownerIsLive: true, ownerIsRequester: false, interaction: true,
          ownerClaimedAt: _geometryFocusClaimedAt(session, sessionId, currentLease),
          departGraceUntil: _geometryDepartGraceUntil(session), now: Date.now(), minHoldMs: GEOMETRY_OWNER_MIN_HOLD_MS,
        });
        interactionAllowed = arbitration.action === 'claim';
        if (!interactionAllowed) {
          disposition = arbitration.action === 'queue' ? 'queued' : 'retained';
          reason = arbitration.action === 'queue' ? 'interaction-hysteresis-queued' : 'live-owner-retained';
          if (arbitration.action === 'queue') queuedDueAt = Number(arbitration.dueAt || 0);
        }
      }
      if (otherOwnerIsLive && interactionIntent && !interactionAllowed) {
        ownerGeneration = Math.max(0, Number(currentLease?.ownerGeneration) || 0);
      } else {
        const outcome = reduceGeometryClaim(currentLease, { claimantId: String(ws.clientId || ''), claim, ownerIsLive: otherOwnerIsLive, interactionAllowed, now: Date.now() });
        disposition = outcome.disposition;
        reason = outcome.reason;
        let forcedConvergenceApplied = false;
        if (outcome.disposition === 'rejected') {
          const forced = _applyForcedClaimConvergence(session, sessionId, ws, claim, interactionIntent);
          if (forced) {
            forcedConvergenceApplied = true;
            disposition = 'accepted'; reason = 'forced-convergence'; ownerGeneration = forced.lease.ownerGeneration;
            committedGrid = { cols: forced.lease.cols, rows: forced.lease.rows }; broadcastRolesAfterAck = forced.broadcastRolesAfterAck;
          }
        }
        if (!forcedConvergenceApplied && outcome.disposition === 'accepted') {
          const now = Date.now();
          const processStartedAt = Number(session._ptySpawnedAt || 0);
          const freshUnownedProcess = CTM_FRESH_PROCESS_ADOPT_ENABLED && !currentLease?.clientId && processStartedAt > 0 && now >= processStartedAt && now - processStartedAt < CTM_FRESH_PROCESS_ADOPT_MS;
          const providerId = session._providerId || _providerIdFromCmd(session.cmd || '');
          const streamingGridCommitSafe = freshUnownedProcess || providerId === 'shell';
          const commitDecision = geometryClaimCommitDecision({
            targetCols: outcome.lease.cols, targetRows: outcome.lease.rows,
            ptyCols: Number(session._ptyCols || 0), ptyRows: Number(session._ptyRows || 0),
            hasPty: !!session.ptyProcess, outputInFlight: _ptyOutputInFlight(session),
            allowStreamingGridCommit: streamingGridCommitSafe
              || (queuedReplay && CTM_QUEUED_GRID_COMMIT_ESCALATE_ENABLED),
          });
          if (commitDecision.action === 'wait-for-stream-quiet') {
            disposition = 'queued'; reason = commitDecision.reason; queuedDueAt = Date.now() + 5000;
            ownerGeneration = Math.max(0, Number(currentLease?.ownerGeneration) || 0);
          } else if (commitDecision.action === 'apply-grid-before-commit' && !session.ptyProcess) {
            disposition = 'rejected'; reason = 'pty-unavailable';
            _scheduleDeferredRestoreStart(session, { cols: outcome.lease.cols, rows: outcome.lease.rows, terminalDimsMeasured: Number(outcome.lease.measurementId || 0) > 0, source: 'geometry-claim-v2', clientKind: _lifecycleClientKind(ws, msg) });
          } else if (commitDecision.action === 'apply-grid-before-commit') {
            _clearRowsFlapDebounce(session);
            if (!_applyPrimaryPtyResize(session, sessionId, outcome.lease.cols, outcome.lease.rows, { site: 'geometry-claim-commit' })) { disposition = 'rejected'; reason = 'pty-resize-failed'; }
            else if (queuedReplay && commitDecision.reason === 'streaming-grid-transition-safe') {
              recordSessionDiagnostic(sessionId, 'terminal-geometry-queued-claim-escalated', { intent: claim.intent, cols: outcome.lease.cols, rows: outcome.lease.rows });
            }
          }
          if (disposition === 'accepted') {
            // owner path; for a promoting non-owner this duplicates the parked-claim replay above (reducer dedupes).
            _recordViewerDims(ws, sessionId, outcome.lease.cols, outcome.lease.rows, 'measured');
            const receipt = _commitGeometryLease(session, sessionId, outcome.lease);
            if (receipt.status === 'rejected') { disposition = 'rejected'; reason = 'candidate-transition-rejected'; throw new GeometryClaimValidationError(reason, 'candidate rejected geometry claim'); }
            currentLease = _geometryLease(session, sessionId);
            ownerGeneration = outcome.lease.ownerGeneration;
            committedGrid = { cols: outcome.lease.cols, rows: outcome.lease.rows };
            const geometryFence = { clientId: String(ws.clientId || ''), socketGeneration: outcome.lease.socketGeneration, ownerGeneration: outcome.lease.ownerGeneration, measurementId: outcome.lease.measurementId, layoutEpoch: outcome.lease.layoutEpoch, cols: outcome.lease.cols, rows: outcome.lease.rows };
            broadcastRolesAfterAck = _claimGeometryFocus(ws, sessionId, `geometry-claim-v2:${claim.intent}`, { interaction: interactionIntent, force: true, applyGeometry: false, geometryFence, broadcastRoles: false });
          } else if (reason === 'pty-resize-failed') _clearRowsFlapDebounce(session);
        }
      }
    }
    if (disposition === 'queued' && queuedDueAt > 0) {
      _scheduleGeometryFocusClaim(session, sessionId, {
        ws, reason: `geometry-claim-v2:${claim.intent}`, dueAt: queuedDueAt, applyGeometry: true,
        waitForStreamQuiet: reason === 'streaming-grid-transition-queued',
        geometryClaimV2Message: { type: 'terminal-geometry-claim-v2', id: claim.id, socketGeneration: claim.socketGeneration, intent: claim.intent, expectedOwnerGeneration: claim.expectedOwnerGeneration, measurement: { ...claim.measurement } },
      });
    }
  } catch (error) {
    if (!(error instanceof GeometryClaimValidationError)) throw error;
    reason = String(error.code || 'claim-invalid');
  }
  const dimsAfter = session ? _viewerDimensions(ws, sessionId) : null;
  const viewerRegistered = !!dimsAfter;
  const newlyRegistered = viewerRegistered
    && (!dimsBefore || dimsBefore.cols !== dimsAfter.cols || dimsBefore.rows !== dimsAfter.rows);
  _recordTerminalGeometryClaimDiagnostic(session, sessionId, ws.clientId, {
    disposition, reason, intent: ['reconnect', 'activation', 'pointer', 'keyboard', 'split-focus', 'revalidate', 'selection'].includes(msg?.intent) ? msg.intent : 'invalid',
    ownerGeneration, measurementId, cols: committedGrid.cols, rows: committedGrid.rows, viewerRegistered,
    // `cols` is the
    // COMMITTED grid (pty truth); it is initialised from `session._ptyCols` and only moves on an
    // accepted commit, so a queued/rejected claim for 196 against a 94-col pty logged `cols: 94`
    // with no record of what the client asked for -- the hole this field closes.
    claimCols: Math.max(0, Number(claim?.measurement?.cols) || 0),
    claimRows: Math.max(0, Number(claim?.measurement?.rows) || 0),
  });
  _sendTerminalGeometryClaimAckV2(ws, {
    id: sessionId, socketGeneration: Number(ws.socketGeneration || 0), measurementId, expectedOwnerGeneration,
    disposition, reason, ownerGeneration, leaseMeasurementId: Number(_geometryLease(session, sessionId)?.measurementId || 0), committedGrid, viewerRegistered,
  });
  if (broadcastRolesAfterAck && session) {
    _broadcastViewerRoles(session, sessionId);
    if (session._hasSecondaryViewers) _scheduleSecondaryPush(session, sessionId, 'focus-owner-handoff');
  }
  // A viewer newly registered
  // above (not already handled by the accepted-path broadcast) must still be told its role once
  // and served once, or it settles as roleless despite holding real dims.
  if (!broadcastRolesAfterAck && session && newlyRegistered) {
    _broadcastViewerRoles(session, sessionId);
    if (session._hasSecondaryViewers) _scheduleSecondaryPush(session, sessionId, 'viewer-registered');
  }
  return { disposition, reason };
}

module.exports = {
  configure, handleSessionGeometryClaim, REQUIRED_DEPS,
  replayParkedGeometryClaim, GEOMETRY_CLAIM_PARK_TTL_MS,
};
