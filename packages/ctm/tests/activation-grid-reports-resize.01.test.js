'use strict';
// Every suppressed programmatic xterm resize must end with the server told the
// resulting grid once -- a server truth that silently diverged
// from a client grid that had actually changed underneath it while `_suppressResize` hid the
// xterm resize event is the failure this guards. Dedupe (`_sendTerminalResizeIfChanged`'s
// `_lastResizeSentCols/Rows` short-circuit) makes a same-grid report free, so this is safe to
// call unconditionally once the grid has actually changed.
//
// The "Stabilizing view..." storm counter must not fire for budgeted secondary-push restores on a
// real secondary viewer -- those are the expected <=1 Hz cadence, not a storm.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { readDashboardClientSource, functionSpans } = require('../bin/dashboard-client-source');
const root = path.join(__dirname, '..');
const source = readDashboardClientSource(root);
const spans = functionSpans(source);
function spanText(name) {
  const found = spans.find((s) => s.name === name);
  assert.ok(found, `${name} must exist`);
  return found.text;
}
// eslint-disable-next-line no-new-func
function loadFn(name, context) {
  return new Function('context', `with (context) { return (${spanText(name)}); }`)(context);
}
function fakeSession(cols, rows) {
  const term = {
    cols,
    rows,
    resize(c, r) {
      term.cols = c;
      term.rows = r;
    },
  };
  return { _id: 'sess-1', term };
}
// `_adoptStateSyncContentSurfaceGrid`
// is the OTHER chokepoint that lands a viewer's xterm on the PTY grid (a content-v2 keyframe
// apply) -- it is the path that resizes a cold-attached secondary to the PTY grid, entirely
// bypassing `_applyTerminalActivationGrid`/`_recordTerminalFitMeasurement`, so the measurement
// ledger can describe the viewer's own earlier (pre-role) fit instead of the grid it actually
// landed on.
function fakeFrameGateSession(cols, rows) {
  const term = {
    cols,
    rows,
    resize(c, r) { term.cols = c; term.rows = r; return true; },
  };
  return { _id: 'sess-1', term };
}
// The local agent-TUI grid
// policy at the `term.resize` chokepoint (public/index.html) pins COLS and passes the requested
// ROWS through, so a grid NARROWER than the local one lands as a HYBRID -- this client's cols with
// the server's rows. A hybrid is a grid nobody holds: not the PTY's grid, and not this pane's fit.
// The next report path then records that hybrid as this client's "measured fit" and claims it, the
// server commits its PTY onto it, and the pane can sit short with no owed fit, no awaiting claim
// and no timer -- a terminal state the poll never converges out of. Both adoption sites must
// therefore be all-or-nothing.
function fakeColPinnedSession(cols, rows) {
  const term = {
    cols,
    rows,
    // The chokepoint's `c < cur` branch for an agent TUI: the width is refused (the client keeps
    // its own cols and records the owed narrow) while the requested rows are applied unchanged.
    resize(c, r) {
      term.cols = Number(c) < Number(term.cols) ? term.cols : Number(c);
      term.rows = Number(r);
      return true;
    },
  };
  return { _id: 'sess-1', term };
}
function x1AdoptionContext() {
  const measurementCalls = [];
  const resizeCalls = [];
  const context = {
    Math,
    Number,
    _runFrameGateMutation(session, scope, mutation) { return mutation(); },
    _recomputeFollowBottom() {},
    _recordTerminalFitMeasurement(s, id, measuredGrid) {
      measurementCalls.push({ id, measuredGrid });
      return { measurementId: 1 };
    },
    _sendTerminalResizeIfChanged(...args) { resizeCalls.push(args); return true; },
    window: { TerminalGeometryClaim: {} },
  };
  // The undo helper is the fix. Inject it when the source defines it, and let the behavioural
  // assertions below (a hybrid left on `s.term`) report the regression when it does not -- a
  // load-time "function not found" would hide which transition was missed.
  if (spans.some((sp) => sp.name === '_undoRefusedTerminalGridAdoption')) {
    context._undoRefusedTerminalGridAdoption = loadFn('_undoRefusedTerminalGridAdoption', context);
  }
  return { context, measurementCalls, resizeCalls };
}
// Activation-grid correction arming:
// _armTerminalActivationGridCorrectionIfNeeded is the only site that ever sets correctionFence,
// but nothing in the client ever called it -- _queueTerminalActivationGridCorrection's very first
// line reads `!_sessionGeometrySnapshot(s).correctionFence` and returns immediately, from all
// three of its call sites (index.html's onRender hook, the WebGL-upgrade path, and the
// first-measurement path), so a resumed/activated session whose real pane grid differs from its
// current xterm grid never re-fits: the PTY stays at whatever grid it last had (a pane whose fit
// proposal differs from the session's current grid stays on the wrong grid, with no
// terminal-geometry-claim-v2 messages sent).
//
// The arm call must NOT live inside _queueTerminalActivationGridCorrection itself: that
// function is reached from index.html's `term.onRender` hook, which fires on
// EVERY rendered frame of the active tab -- arming there makes "any pane/grid mismatch" a
// render-driven heal loop (no client heal loops), sitting on the known geometry
// claim/ACK oscillator. An earlier runtime reset (which orphaned the arm
// function) shows the deleted callers armed exactly once, from the server's activation-ready ACK
// (`onTerminalActivationReady`, keyed by `msg.activationEpoch`). The modern equivalent of that
// one-shot ACK is `_finalizeTerminalBootstrap` (public/index.html) -- the terminal-bootstrap-ready
// transition, called exactly once per (session, this socket generation) by
// `_handleTerminalBootstrapReady`. The arm call is keyed there by `state._socketGeneration`,
// mirroring the deleted callers' `activationEpoch` key. The existing render/first-measurement/
// WebGL-upgrade chokepoints are unchanged -- they only ever ACT on an already-armed fence, never
// arm one themselves, so a render after convergence (fence cleared to 0) is inert until the next
// real activation re-arms it.
function fakeActivationGridSession(cols, rows) {
  return {
    _id: 'sess-1',
    term: { cols, rows },
    fitAddon: {},
    __geom: { correctionFence: 0 },
  };
}
function activationGridCorrectionContext(overrides) {
  const fitCalls = [];
  const context = {
    Math,
    Number,
    state: { activeTab: 'sess-1', _socketGeneration: 7 },
    isSessionVisibleInSplit() { return false; },
    _terminalReadOnlyActivationProjection() { return false; },
    _terminalRecentUserInputActive() { return false; },
    _isSessionStreaming() { return false; },
    _terminalGeometryOutputInFlight() { return false; },
    _noteTerminalFitOwed() {},
    _terminalFitOwedHoldExpired() { return false; },
    _syncTerminalInputOwnership() {},
    _resumeStateForSession() { return null; },
    _cancelGridCorrectionPreparingTtl() {},
    _armGridCorrectionPreparingTtl() {},
    _sessionGeometryRuntimeFor(s) {
      return { setCorrectionFence(v) { s.__geom.correctionFence = v; } };
    },
    _sessionGeometrySnapshot(s) { return s.__geom; },
    _terminalLocalFitProposal() { return { cols: 79, rows: 105 }; },
    requestAnimationFrame(fn) { fn(); return 1; },
    _fitTerminalPreservingViewport(s, id, opts) {
      fitCalls.push({ id, opts });
      // Simulate the real convergence side effect this mock stands in for: a real fit
      // resizes s.term (and the eventual claim ACK clears correctionFence once the
      // server confirms). Tests that need to prove the fence STAYS armed across the
      // rAF (queued but not yet converged) pass their own opts to skip this.
      if (opts.applyLocalGridInMock !== false) {
        const proposal = context._terminalLocalFitProposal(s);
        if (proposal) { s.term.cols = proposal.cols; s.term.rows = proposal.rows; }
        s.__geom.correctionFence = 0;
      }
    },
  };
  Object.assign(context, overrides);
  context._armTerminalActivationGridCorrectionIfNeeded = loadFn('_armTerminalActivationGridCorrectionIfNeeded', context);
  context._queueTerminalActivationGridCorrection = loadFn('_queueTerminalActivationGridCorrection', context);
  context._getSessionSurfaceRuntime = context._getSessionSurfaceRuntime || (() => ({ markLive() {} }));
  context._clearTerminalBootstrapAttempt = context._clearTerminalBootstrapAttempt || (() => {});
  context._settleTerminalBootstrapRecovery = context._settleTerminalBootstrapRecovery || (() => {});
  context.focusTerminalIfSafe = context.focusTerminalIfSafe || (() => {});
  const finalizeBootstrap = loadFn('_finalizeTerminalBootstrap', context);
  return {
    queue: context._queueTerminalActivationGridCorrection,
    arm: context._armTerminalActivationGridCorrectionIfNeeded,
    finalizeBootstrap,
    fitCalls,
    context,
  };
}
// ---------------------------------------------------------------------------
// Content-keyframe grid convergence: parsed-frame completion must reach the existing
// owner correction. When a content-v2 keyframe surface lands on a grid that differs from
// the pane fit, `_adoptStateSyncContentSurfaceGrid` adopts the server's mismatched grid, but the
// frame's PARSED completion (`_stateSyncFrameOnRendered`, which the production
// StateSyncClient fires from the term.write callback) never arms
// `_armTerminalActivationGridCorrectionIfNeeded` / `_queueTerminalActivationGridCorrection`
// -- so the PTY is never corrected back to the pane fit. These contracts execute the
// REAL `_stateSyncFrameDeps` + its REAL `_stateSyncFrameOnRendered`, the REAL
// StateSyncClient.applyFrame and terminal-projection-writer, and the REAL
// `_onTerminalGeometryClaimAckV2` -- no hand-written callback that runs a fit, and the
// parsed-completion transition is never stubbed (an absent module/fixture wiring would be
// a reported harness blocker, never a silent pass).
//
// Fixture fields (synthetic): a 166x44 pane fit, a 166x24 adopted content surface,
// socketGeneration 7, processGeneration 3, writer._writeGeneration 1, and an accepted
// owner geometry measurement (ownerGeneration>0 / socketGeneration 7).
//
// The positive contracts reproduced zero corrections before the repair. They must execute
// the production parsed-completion and ACK paths to prove convergence; the guard contracts
// forbid granting authority to a stale, hidden or unconfirmed owner.
const StateSyncClient = require('../public/js/state-sync-client');
const TerminalProjectionWriter = require('../public/js/terminal-projection-writer');
const TerminalWriteOutcome = require('../public/js/terminal-write-outcome');
const { createSessionGeometryRuntime } = require('../public/js/session-geometry-runtime');
const {
  createMeasurementLedger, buildGeometryClaim, validMeasurement,
} = require('../public/js/terminal-geometry-claim');
const { evaluateGeometryClaimAck } = require('../public/js/terminal-geometry-claim-ack');
const KEYFRAME_GRID = { cols: 166, rows: 24 };
  // the server content-v2 surface grid (synthetic fixture)
const PANE_FIT_GRID = { cols: 166, rows: 44 };
  // the pane fit that owner correction targets (synthetic fixture)
const KEYFRAME_SOCKET_GENERATION = 7;
const KEYFRAME_PROCESS_GENERATION = 3;
const KEYFRAME_MEASUREMENT_ID = 11;
const KEYFRAME_OWNER_GENERATION = 4;
function makeKeyframeFrame(overrides) {
  const surface = {
    id: 'live', epoch: 1, top: 1, rows: KEYFRAME_GRID.rows, cols: KEYFRAME_GRID.cols, mouse: null,
    ...(overrides && overrides.surface),
  };
  const changedRows = Array.from({ length: surface.rows }, (_, index) => index + 1);
  return {
    type: 'frame-v2', kind: 'keyframe', seq: 1, baseSeq: 0, gridRevision: 1, baseGridRevision: 0,
    id: 'sess-1', socketGeneration: KEYFRAME_SOCKET_GENERATION,
    processGeneration: KEYFRAME_PROCESS_GENERATION, resumeGeneration: 0,
    cols: surface.cols, rows: surface.rows, ansiPatch: '', surface,
    changedRows,
    rowDigests: { algorithm: 'sha256-cell-v1', values: changedRows.map(() => '0'.repeat(64)) },
    cursor: { row: 1, col: 1, visible: true },
    ...(overrides || {}),
  };
}
function makeKeyframeSession(termCols, termRows, options) {
  const opts = options || {};
  const fitProposal = opts.fitProposal || { cols: PANE_FIT_GRID.cols, rows: PANE_FIT_GRID.rows };
  class FakeTerm {
    constructor() { this.cols = termCols; this.rows = termRows; this.buffer = { active: {} }; }
    resize(cols, rows) { this.cols = cols; this.rows = rows; return true; }
    write(_data, callback) { this._writeCallback = callback; return callback; } // save the REAL completion, never fire it here
  }
  const term = new FakeTerm();
  const session = {
    _id: 'sess-1',
    term,
    fitAddon: { proposeDimensions() { return { ...fitProposal }; } },
    writer: { _writeGeneration: 1 },
    terminalRenderController: null,
  };
  session._sessionGeometryRuntime = createSessionGeometryRuntime({ socketGeneration: KEYFRAME_SOCKET_GENERATION });
  session._sessionGeometryRuntime.setAccess(opts.access || 'owner');
  session._sessionGeometryRuntime.setLease({
    socketGeneration: KEYFRAME_SOCKET_GENERATION, ownerGeneration: KEYFRAME_OWNER_GENERATION,
    committedGrid: { ...PANE_FIT_GRID },
  });
  session._sessionGeometryRuntime.setAcceptedMeasurement({
    socketGeneration: KEYFRAME_SOCKET_GENERATION, ownerGeneration: KEYFRAME_OWNER_GENERATION,
    measurementId: KEYFRAME_MEASUREMENT_ID, cols: PANE_FIT_GRID.cols, rows: PANE_FIT_GRID.rows,
  });
  session._geometryClaimDispositionV2 = opts.disposition || 'accepted';
  session._geometryClaimReasonV2 = opts.claimReason || 'claim-accepted';
  session._geometryClaimSocketGenerationV2 = KEYFRAME_SOCKET_GENERATION;
  session._terminalProcessGeneration = KEYFRAME_PROCESS_GENERATION;
  session._stateSyncSequenceSocketGeneration = KEYFRAME_SOCKET_GENERATION;
  session._terminalGeometryClaimAwaitingV2 = null;
  return session;
}
function keyframeDepsContext(session, overrides) {
  const fitCalls = [];
  const applyCalls = [];
  const reportErrors = [];
  const rafQueue = [];
  const context = {
    Math, Number, String, Date, Set, Array, Object, JSON, Promise, TypeError, Error,
    console,
    state: {
      sessions: new Map([[session._id, session]]),
      activeTab: session._id,
      _socketGeneration: KEYFRAME_SOCKET_GENERATION,
      _wakeState: null,
    },
    document: { hidden: false, visibilityState: 'visible' },
    window: {
      CTM_CONTENT_PAINT_CLOCK: true,
      StateSyncClient,
      TerminalProjectionWriter,
      TerminalWriteOutcome,
      SessionGeometryRuntime: { createSessionGeometryRuntime },
      TerminalGeometryClaim: { createMeasurementLedger, buildGeometryClaim, validMeasurement },
      TerminalGeometryClaimAck: { evaluateGeometryClaimAck },
      TerminalPresentationIntegration: { recordStateSyncPaintCandidate() {} },
      ClientErrors: { report(scope, error) { reportErrors.push({ scope, message: String((error && error.message) || error) }); } },
    },
    send(message) { return message; },
    // real geometry/chokepoint helpers are loaded via loadFn below
    _recomputeFollowBottom() {},
    _runFrameGateMutation(_session, _scope, mutation) { return mutation(); },
    _recordTerminalFitMeasurement() { return { measurementId: KEYFRAME_MEASUREMENT_ID }; },
    _terminalBootstrapGridLeaseActive() { return false; },
    _markTerminalOutputMutation() {},
    _schedulePaintedReceiptAfterAnimationFrame() {},
    // unrelated frame-side bookkeeping, explicitly stubbed (the parsed-completion transition
    // under test is NOT stubbed)
    _noteStateSyncSocketReceipt() {},
    _flowNoteReceived() {}, _flowNoteApplied() {}, _flowResyncDrained() {},
    _sendStateSyncFrameReceipt() {},
    _completeStateSyncAuthoritativeRecovery() { return true; },
    _resumeStateSyncAuthoritativeRecovery() { return false; },
    _clearStateSyncKeyframeRequest() {},
    _adoptStateSyncFrameLifecycle() {},
    _isClientCodexSession() { return false; },
    _scheduleCodexRevisionMaintenance() {},
    _markClaudeTuiFrame() {}, _trackTerminalSyncModeAfterWrite() {},
    _ctmLocalEchoClearAfterServerOutput() {}, _stateSyncContentV2Bookkeeping() {},
    _scheduleStateSyncTerminalPaintObservation() {},
    _maybeCompleteAwayWakeFromRenderedFrame() {},
    _scheduleStateSyncVisibleScrollbackHealth() {},
    _requestStateSyncKeyframe() { return true; },
    _switchKeyframeBypassesDimsSkip() { return false; },
    _maybeReassertStateSyncDims() { return false; },
    _sessionViewState() { return null; },
    // The correction chokepoint records the intended guarded correction and emulates ONLY the
    // real fit's convergence side effect (term -> proposal, fence cleared) exactly like the
    // file's existing activationGridCorrectionContext mock; it is not the transition under test.
    _fitTerminalPreservingViewport(s, id, opts) {
      fitCalls.push({ id, opts });
      if (opts.applyLocalGridInMock !== false) {
        const proposal = context._terminalLocalFitProposal(s);
        if (proposal) { s.term.cols = proposal.cols; s.term.rows = proposal.rows; }
        context._sessionGeometryRuntimeFor(s)?.setCorrectionFence(0);
      }
    },
    _cancelGridCorrectionPreparingTtl() {},
    _armGridCorrectionPreparingTtl() {},
    _noteTerminalFitOwed() {},
    _terminalFitOwedHoldExpired() { return true; },
    _syncTerminalInputOwnership() {},
    _resumeStateForSession() { return null; },
    _isSessionStreaming() { return false; },
    _terminalGeometryOutputInFlight() { return false; },
    _terminalRecentUserInputActive() { return false; },
    isSessionVisibleInSplit() { return false; },
    _sendTerminalGeometryClaimV2() { return true; },
    _onTerminalGeometryClaimAckResetV2() { return false; },
    _scheduleTerminalActivationSettleFit() {},
    _sendTerminalResizeIfChanged() { return true; },
    _applyTerminalActivationGrid(s, grid) {
      applyCalls.push({ id: s && s._id, grid });
      const target = grid || {};
      const term = s && s.term;
      const can = !!(s && s._id && typeof context._recordTerminalFitMeasurement === 'function'
        && typeof context.window !== 'undefined' && context.window.TerminalGeometryClaim);
      if (term && Number(term.cols) === Number(target.cols) && Number(term.rows) === Number(target.rows)) {
        if (!s._terminalMeasurementLedger && can) context._recordTerminalFitMeasurement(s, s._id, target);
        return true;
      }
      const prior = !!s._suppressResize; s._suppressResize = true;
      try { term.resize(Number(target.cols), Number(target.rows)); } catch (_) { return false; }
      finally { s._suppressResize = prior; }
      const applied = term.cols === Number(target.cols) && term.rows === Number(target.rows);
      if (applied) {
        context._recomputeFollowBottom(s, null);
        if (can) context._recordTerminalFitMeasurement(s, s._id || '', target);
      }
      return applied;
    },
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
  };
  Object.assign(context, overrides);
  context._getSessionSurfaceRuntime = context._getSessionSurfaceRuntime || (() => ({ markLive() {} }));
  context._clearTerminalBootstrapAttempt = context._clearTerminalBootstrapAttempt || (() => {});
  context._settleTerminalBootstrapRecovery = context._settleTerminalBootstrapRecovery || (() => {});
  context.focusTerminalIfSafe = context.focusTerminalIfSafe || (() => {});
  context._adoptStateSyncContentSurfaceGrid = loadFn('_adoptStateSyncContentSurfaceGrid', context);
  context._writeStateSyncFrame = loadFn('_writeStateSyncFrame', context);
  context._noteStateSyncFrameStage = loadFn('_noteStateSyncFrameStage', context);
  context._stateSyncFrameAckPayload = loadFn('_stateSyncFrameAckPayload', context);
  context._stateSyncFrameOnRendered = loadFn('_stateSyncFrameOnRendered', context);
  context._stateSyncFrameDeps = loadFn('_stateSyncFrameDeps', context);
  context._sessionGeometryRuntimeFor = loadFn('_sessionGeometryRuntimeFor', context);
  context._sessionGeometrySnapshot = loadFn('_sessionGeometrySnapshot', context);
  context._terminalLocalFitProposal = loadFn('_terminalLocalFitProposal', context);
  context._terminalReadOnlyActivationProjection = loadFn('_terminalReadOnlyActivationProjection', context);
  context._armTerminalActivationGridCorrectionIfNeeded = loadFn('_armTerminalActivationGridCorrectionIfNeeded', context);
  context._queueTerminalActivationGridCorrection = loadFn('_queueTerminalActivationGridCorrection', context);
  context._onTerminalGeometryClaimAckV2 = loadFn('_onTerminalGeometryClaimAckV2', context);
  // Load the production lifetime/controller helpers when that implementation is
  // present. The pre-fix source does not call them, so its measured zero-fit
  // regression remains executable without supplying a mock transition.
  for (const name of ['_captureStateSyncFrameLifetime', '_terminalContentFrameOwnerProof', '_terminalContentFrameIntentMayWait', '_terminalContentFrameOwnerCurrent', '_createStateSyncFramePaneCorrection', '_settleStateSyncFrameApplyPending']) {
    if (spans.some((entry) => entry.name === name)) context[name] = loadFn(name, context);
  }
  function drainRaf(max) {
    let drained = 0;
    while (rafQueue.length && drained < (max || 64)) { const fn = rafQueue.shift(); fn(); drained += 1; }
  }
  return { context, session, fitCalls, applyCalls, reportErrors, rafQueue, drainRaf };
}
function acceptKeyframeFrame(h, frame) {
  const deps = h.context._stateSyncFrameDeps(h.session, frame);
  const action = StateSyncClient.applyFrame(h.session, h.session.term, frame, deps);
  return { deps, action };
}
// The REAL completion retained by term.write -- the parsed-completion transition. This is the one
// driver; a harness that never captured it is a blocker, not a reproduction.
function completionOf(h) {
  const callback = h.session.term._writeCallback;
  assert.equal(typeof callback, 'function', 'the real term.write completion callback must have been retained');
  return callback;
}
// The real geometry-claim ACK handoff (never a hand-written fit). It must match the awaiting
// claim's measurementId/expectedOwnerGeneration and the live socket generation so the real
// matcher evaluates it as an ACCEPTED absorb rather than a reset/ignore.
function invokeAcceptedGeometryAck(h, overrides) {
  h.context._onTerminalGeometryClaimAckV2({
    type: 'terminal-geometry-claim-ack-v2', id: 'sess-1',
    socketGeneration: KEYFRAME_SOCKET_GENERATION,
    measurementId: KEYFRAME_MEASUREMENT_ID, expectedOwnerGeneration: 0,
    ownerGeneration: KEYFRAME_OWNER_GENERATION,
    committedGrid: { ...KEYFRAME_GRID }, disposition: 'accepted', reason: 'claim-accepted',
    ...(overrides || {}),
  });
}
function armAwaitingClaim(session, overrides) {
  session._terminalGeometryClaimAwaitingV2 = {
    measurementId: KEYFRAME_MEASUREMENT_ID, expectedOwnerGeneration: 0, claimKey: 'k1',
    ...(overrides || {}),
  };
}
// Acceptance sentinel: prove the real matcher ACCEPTED (not merely that the ACK function was
// called) -- the awaiting claim is cleared and an accepted measurement is recorded.
function assertAcceptedAckRecorded(session, label) {
  assert.equal(session._terminalGeometryClaimAwaitingV2, null,
    label + ': the real matcher must ACCEPT -- the awaiting claim is cleared, not left set');
  const snapshot = session._sessionGeometryRuntime.snapshot();
  assert.ok(snapshot.acceptedMeasurement, label + ': an accepted measurement must be recorded');
  assert.equal(snapshot.acceptedMeasurement.measurementId, KEYFRAME_MEASUREMENT_ID, label + ': accepted measurement id');
  assert.equal(snapshot.acceptedMeasurement.ownerGeneration, KEYFRAME_OWNER_GENERATION, label + ': accepted owner generation');
  assert.equal(snapshot.acceptedMeasurement.cols, KEYFRAME_GRID.cols, label + ': accepted grid cols');
  assert.equal(snapshot.acceptedMeasurement.rows, KEYFRAME_GRID.rows, label + ': accepted grid rows');
}
test('activation grid apply reports the accepted grid to the server exactly once', () => {
  const calls = [];
  const context = {
    Math,
    Number,
    _recomputeFollowBottom() {},
    _sendTerminalResizeIfChanged(s, id, reason) {
      calls.push({ id, reason });
      return true;
    },
  };
  const apply = loadFn('_applyTerminalActivationGrid', context);

  const s = fakeSession(203, 47);
  const applied = apply(s, { cols: 203, rows: 44 }, null);
  assert.equal(applied, true);
  assert.equal(s.term.cols, 203);
  assert.equal(s.term.rows, 44);
  assert.equal(s._suppressResize, false);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { id: 'sess-1', reason: 'activation-grid-apply' });
});
test('a no-op grid (same cols/rows) never reports a resize', () => {
  const calls = [];
  const context = {
    Math,
    Number,
    _recomputeFollowBottom() {},
    _sendTerminalResizeIfChanged(...args) { calls.push(args); return true; },
  };
  const apply = loadFn('_applyTerminalActivationGrid', context);

  const s = fakeSession(203, 44);
  const applied = apply(s, { cols: 203, rows: 44 }, null);
  assert.equal(applied, true);
  assert.equal(calls.length, 0);
});
test('a resize that throws restores the prior suppression flag and never reports', () => {
  const calls = [];
  const context = {
    Math,
    Number,
    _recomputeFollowBottom() {},
    _sendTerminalResizeIfChanged(...args) { calls.push(args); return true; },
  };
  const apply = loadFn('_applyTerminalActivationGrid', context);

  const s = fakeSession(203, 47);
  s._suppressResize = true;
  s.term.resize = () => { throw new Error('boom'); };
  const applied = apply(s, { cols: 203, rows: 44 }, null);
  assert.equal(applied, false);
  assert.equal(s._suppressResize, true);
  assert.equal(calls.length, 0);
});
test('every _suppressResize=false site was replaced with a save/restore of the prior value', () => {
  // A hard-set `false` clobbers a caller's own in-flight suppression (nested suppress
  // regions) and, before this fix, was the one site (index.html ~31275, split-font-metrics)
  // that never told the server about the grid the resize left behind. Every suppression site
  // must save the prior value and restore exactly that in `finally`, never a literal `false`.
  const falseSites = source.match(/_suppressResize\s*=\s*false/g) || [];
  assert.equal(falseSites.length, 0, 'no site may hard-set _suppressResize = false');

  // Pin the number of suppression sites so a new one introduced later must add itself to this
  // pin (and must resolve to a _sendTerminalResizeIfChanged report once suppression
  // ends) instead of silently joining the unreported-resize class this change closed.
  const trueSites = source.match(/_suppressResize\s*=\s*true/g) || [];
  // The grid-mismatch-capitulation
  // branch (onStateSyncFrame's 'drop-resync' path) is deleted along with its one
  // suppress/resize/restore site; every remaining site still saves and restores in `finally`.
  // `_undoRefusedTerminalGridAdoption`
  // (runtime-04.js) is a new suppression site: undoing a partially applied adoption resizes
  // xterm back onto the grid it already held, which must not surface as a client-measured
  // resize report (the same reason every other site suppresses). It saves and restores in
  // `finally` like the rest.
  // `_adoptTerminalGrid`
  // (runtime-04.js) is a new suppression site (+1) and the dims-reassert capitulation
  // (runtime-16.js) gave its own inline suppress/resize/restore up to that primitive (-1). Both
  // save and restore the prior value in `finally`.
  assert.equal(trueSites.length, 8, 'pinned count of _suppressResize = true sites moved -- update the pin deliberately');
});
test('applying a grid with no measurement ledger records the fit through the chokepoint instead of a bare resize report', () => {
  // A cold-attached second viewer whose xterm is snapped straight to
  // the server's PTY grid under suppressed resize never runs a fit, so no measurement ledger
  // is ever created and `_sendTerminalGeometryClaimV2` vetoes forever on the missing ledger.
  // Recording the adopted grid as a measurement through
  // `_recordTerminalFitMeasurement` creates the ledger and sends the one claim the viewer
  // needs, in place of the bare resize report (which only tells the server a fact it must
  // already know is a measured grid, not vice versa).
  const measurementCalls = [];
  const resizeCalls = [];
  const context = {
    Math,
    Number,
    _recomputeFollowBottom() {},
    _sendTerminalResizeIfChanged(...args) { resizeCalls.push(args); return true; },
    _recordTerminalFitMeasurement(s, id, measuredGrid) {
      measurementCalls.push({ id, measuredGrid });
      return { measurementId: 1 };
    },
    window: { TerminalGeometryClaim: {} },
  };
  const apply = loadFn('_applyTerminalActivationGrid', context);

  const s = fakeSession(80, 24);
  const applied = apply(s, { cols: 148, rows: 44 }, null);
  assert.equal(applied, true);
  assert.equal(s.term.cols, 148);
  assert.equal(s.term.rows, 44);
  assert.equal(measurementCalls.length, 1);
  assert.deepEqual(measurementCalls[0], { id: 'sess-1', measuredGrid: { cols: 148, rows: 44 } });
  assert.equal(resizeCalls.length, 0, 'must not also send a bare resize report when the measurement chokepoint already claimed');
});
test('_applyTerminalActivationGrid source records the adopted grid through _recordTerminalFitMeasurement', () => {
  const applySource = spanText('_applyTerminalActivationGrid');
  assert.match(applySource, /_recordTerminalFitMeasurement\(/);
});
test('equal-grid early return still registers a viewer with no measurement ledger', () => {
  // The registration hook sits AFTER the equal-grid early return
  // (`if (s.term.cols === cols && s.term.rows === rows) return true;`). A cold-attached
  // second viewer whose xterm is already at the PTY grid (seeded there, or a repeat apply)
  // never reaches the registration block, so no measurement ledger is ever created and
  // `_sendTerminalGeometryClaimV2` vetoes every claim on the missing ledger forever.
  const measurementCalls = [];
  const context = {
    Math,
    Number,
    _recomputeFollowBottom() {},
    _sendTerminalResizeIfChanged() { throw new Error('must not report a bare resize on the equal-grid path'); },
    _recordTerminalFitMeasurement(s, id, measuredGrid) {
      measurementCalls.push({ id, measuredGrid });
      return { measurementId: 1 };
    },
    window: { TerminalGeometryClaim: {} },
  };
  const apply = loadFn('_applyTerminalActivationGrid', context);

  const s = fakeSession(148, 44);
  const applied = apply(s, { cols: 148, rows: 44 }, null);
  assert.equal(applied, true);
  assert.equal(measurementCalls.length, 1);
  assert.deepEqual(measurementCalls[0], { id: 'sess-1', measuredGrid: { cols: 148, rows: 44 } });
});
test('equal-grid early return is idempotent once a measurement ledger already exists', () => {
  const measurementCalls = [];
  const context = {
    Math,
    Number,
    _recomputeFollowBottom() {},
    _sendTerminalResizeIfChanged() { throw new Error('must not report a bare resize on the equal-grid path'); },
    _recordTerminalFitMeasurement(s, id, measuredGrid) {
      measurementCalls.push({ id, measuredGrid });
      return { measurementId: 1 };
    },
    window: { TerminalGeometryClaim: {} },
  };
  const apply = loadFn('_applyTerminalActivationGrid', context);

  const s = fakeSession(148, 44);
  s._terminalMeasurementLedger = {};
  const applied = apply(s, { cols: 148, rows: 44 }, null);
  assert.equal(applied, true);
  assert.equal(measurementCalls.length, 0, 'must not re-record when a measurement ledger already exists');
});
test('destructive-restore storm counter skips budgeted secondary-push restores on a real secondary viewer', () => {
  const restoreImpl = spanText('_restoreSnapshotDataImpl');
  const start = restoreImpl.indexOf('window.StateSyncClient?.noteDestructiveRestore');
  assert.ok(start >= 0, '_restoreSnapshotDataImpl must call noteDestructiveRestore');
  // The guarding `else if` condition immediately precedes the call; slice back to the
  // enclosing `} else if (` so we can assert on the branch condition without executing the
  // surrounding function (which is DOM/chunked-write heavy and not safe to run headless).
  const branchStart = restoreImpl.lastIndexOf('} else if (', start);
  assert.ok(branchStart >= 0, 'must find the noteDestructiveRestore else-if branch');
  const branchEnd = restoreImpl.indexOf('{', start);
  const condition = restoreImpl.slice(branchStart, branchEnd);
  assert.match(condition, /_viewerRole === 'secondary'/);
  assert.match(condition, /'secondary-push'/);
});
test('adopting a new content-v2 surface grid records the fit through the chokepoint', () => {
  const measurementCalls = [];
  const context = {
    Math,
    Number,
    _runFrameGateMutation(session, scope, mutation) { return mutation(); },
    _recordTerminalFitMeasurement(s, id, measuredGrid) {
      measurementCalls.push({ id, measuredGrid });
      return { measurementId: 1 };
    },
    window: { TerminalGeometryClaim: {} },
  };
  const adopt = loadFn('_adoptStateSyncContentSurfaceGrid', context);

  const s = fakeFrameGateSession(94, 25);
  const adopted = adopt(s, {
    type: 'frame-v2', kind: 'keyframe', baseSeq: 0, surface: { cols: 148, rows: 44 },
  });
  assert.equal(adopted, true);
  assert.equal(s.term.cols, 148);
  assert.equal(s.term.rows, 44);
  assert.equal(measurementCalls.length, 1, 'the actually-adopted grid must be registered, not left describing a stale fit');
  assert.deepEqual(measurementCalls[0], { id: 'sess-1', measuredGrid: { cols: 148, rows: 44 } });
});
test('an equal-grid content-v2 surface still registers a viewer with no measurement ledger', () => {
  const measurementCalls = [];
  const context = {
    Math,
    Number,
    _runFrameGateMutation() { throw new Error('must not resize when already at the surface grid'); },
    _recordTerminalFitMeasurement(s, id, measuredGrid) {
      measurementCalls.push({ id, measuredGrid });
      return { measurementId: 1 };
    },
    window: { TerminalGeometryClaim: {} },
  };
  const adopt = loadFn('_adoptStateSyncContentSurfaceGrid', context);

  const s = fakeFrameGateSession(148, 44);
  const adopted = adopt(s, {
    type: 'frame-v2', kind: 'keyframe', baseSeq: 0, surface: { cols: 148, rows: 44 },
  });
  assert.equal(adopted, true);
  assert.equal(measurementCalls.length, 1, 'a viewer already at the surface grid with no ledger must still be registered');
  assert.deepEqual(measurementCalls[0], { id: 'sess-1', measuredGrid: { cols: 148, rows: 44 } });
});
test('an equal-grid content-v2 surface is idempotent once a measurement ledger already exists', () => {
  const measurementCalls = [];
  const context = {
    Math,
    Number,
    _runFrameGateMutation() { throw new Error('must not resize when already at the surface grid'); },
    _recordTerminalFitMeasurement(s, id, measuredGrid) {
      measurementCalls.push({ id, measuredGrid });
      return { measurementId: 1 };
    },
    window: { TerminalGeometryClaim: {} },
  };
  const adopt = loadFn('_adoptStateSyncContentSurfaceGrid', context);

  const s = fakeFrameGateSession(148, 44);
  s._terminalMeasurementLedger = {};
  const adopted = adopt(s, {
    type: 'frame-v2', kind: 'keyframe', baseSeq: 0, surface: { cols: 148, rows: 44 },
  });
  assert.equal(adopted, true);
  assert.equal(measurementCalls.length, 0, 'must not re-record when a measurement ledger already exists');
});
test('an activation grid refused on width is undone whole, never left as a hybrid', () => {
  const { context, measurementCalls, resizeCalls } = x1AdoptionContext();
  const apply = loadFn('_applyTerminalActivationGrid', context);

  const s = fakeColPinnedSession(166, 44); // the pane's own fit, already applied
  const applied = apply(s, { cols: 80, rows: 24 }, null);
  assert.equal(applied, false, 'a partially applied grid is not an adoption');
  assert.equal(s.term.cols, 166);
  assert.equal(s.term.rows, 44, 'the rows half of a refused grid must not land either');
  assert.equal(measurementCalls.length, 0, 'a grid nobody holds must never be recorded as this client\'s measured fit');
  assert.equal(resizeCalls.length, 0);
  assert.equal(s._suppressResize, false, 'the undo leaves the caller suppression flag as it found it');
});
test('a content-v2 surface grid refused on width is undone whole too', () => {
  const { context, measurementCalls, resizeCalls } = x1AdoptionContext();
  const adopt = loadFn('_adoptStateSyncContentSurfaceGrid', context);

  const s = fakeColPinnedSession(166, 44);
  const adopted = adopt(s, {
    type: 'frame-v2', kind: 'keyframe', baseSeq: 0, surface: { cols: 80, rows: 24 },
  });
  assert.equal(adopted, false);
  assert.equal(s.term.cols, 166);
  assert.equal(s.term.rows, 44);
  assert.equal(s._lastResizeSentCols, undefined, 'a refused grid must not become the resize baseline');
  assert.equal(s._lastResizeSentRows, undefined);
  assert.equal(measurementCalls.length, 0);
  assert.equal(resizeCalls.length, 0);
});
test('a grid the local policy accepts (wider, or same width) still applies and is recorded', () => {
  const { context, measurementCalls } = x1AdoptionContext();
  const adopt = loadFn('_adoptStateSyncContentSurfaceGrid', context);

  const s = fakeColPinnedSession(148, 44);
  const adopted = adopt(s, {
    type: 'frame-v2', kind: 'keyframe', baseSeq: 0, surface: { cols: 166, rows: 44 },
  });
  assert.equal(adopted, true);
  assert.equal(s.term.cols, 166);
  assert.equal(s.term.rows, 44);
  assert.equal(s._lastResizeSentCols, 166);
  assert.equal(measurementCalls.length, 1);
});
test('both adoption sites undo a refused grid through the shared signal-driven helper', () => {
  const undo = spans.find((sp) => sp.name === '_undoRefusedTerminalGridAdoption');
  assert.ok(undo, '_undoRefusedTerminalGridAdoption must exist');
  for (const name of ['_applyTerminalActivationGrid', '_adoptStateSyncContentSurfaceGrid']) {
    assert.match(spanText(name), /_undoRefusedTerminalGridAdoption\(/, `${name} must undo a refused adoption`);
  }
  assert.match(undo.text, /s\.term\.resize\(/);
  // The restore is driven by the refused resize itself -- never by a sleep, a poll or a retry loop.
  assert.doesNotMatch(undo.text, /setTimeout|setInterval|requestAnimationFrame/);
});
test('the bootstrap-ready transition (the modern activation-ready ACK) re-fits the PTY when the resumed pane proposes a different grid', () => {
  const { finalizeBootstrap, fitCalls } = activationGridCorrectionContext();
  const s = fakeActivationGridSession(143, 44); // the post-resume PTY grid
  finalizeBootstrap(s, { baseSeq: 1 });
  assert.equal(fitCalls.length, 1,
    'terminal-bootstrap-ready must re-fit the PTY to the pane grid (79x105) exactly like resuming/reloading into a different pane does -- if this is 0, _finalizeTerminalBootstrap never armed the correction fence and the PTY stays stale (the black-band shape)');
  assert.equal(fitCalls[0].opts.resizeReason, 'terminal-bootstrap-ready');
  assert.equal(fitCalls[0].opts.activationGridCorrection, true);
});
test('an already-fitted grid (proposal equals term dims) arms no correction at bootstrap-ready and sends no resize', () => {
  const { finalizeBootstrap, fitCalls } = activationGridCorrectionContext({
    _terminalLocalFitProposal(s) { return { cols: s.term.cols, rows: s.term.rows }; },
  });
  const s = fakeActivationGridSession(79, 105);
  finalizeBootstrap(s, { baseSeq: 1 });
  assert.equal(fitCalls.length, 0, 'a pane already at its proposed grid must never be resized');
});
test('a read-only viewer never arms a correction at bootstrap-ready', () => {
  const { finalizeBootstrap, fitCalls } = activationGridCorrectionContext({
    _terminalReadOnlyActivationProjection() { return true; },
  });
  const s = fakeActivationGridSession(143, 44);
  finalizeBootstrap(s, { baseSeq: 1 });
  assert.equal(fitCalls.length, 0, 'a read-only viewer must render the incumbent server grid, never propose its own fit');
  assert.equal(s.__geom.correctionFence, 0);
});
test('_armTerminalActivationGridCorrectionIfNeeded arms correctionFence to a positive socket generation when the proposal differs', () => {
  const { arm } = activationGridCorrectionContext();
  const s = fakeActivationGridSession(143, 44);
  const armed = arm(s, 7);
  assert.equal(armed, true);
  assert.equal(s.__geom.correctionFence, 7);
  assert.deepEqual(s._terminalGeometryCorrectionTarget, { cols: 79, rows: 105 });
});
// Anti-heal-loop proof: once a bootstrap-ready
// activation has converged the grid (fence cleared to 0, exactly like the real claim-ACK path
// does), further render-driven calls into _queueTerminalActivationGridCorrection -- the same
// function index.html's `term.onRender` calls on every painted frame -- must NOT re-arm or
// re-send a resize just because the pane's fit proposal changed again (e.g. the user resized the
// browser). If this test ever needs the mock to fire, _queueTerminalActivationGridCorrection
// regained a lazy self-arm and reintroduced the render-driven heal loop that was rejected.
test('anti-heal-loop: after a bootstrap-ready activation converges, a later render event with a NEW differing proposal does nothing until the next real activation', () => {
  const { finalizeBootstrap, queue, fitCalls, context } = activationGridCorrectionContext();
  const s = fakeActivationGridSession(143, 44);

  // Activation 1: converges to 79x105 (fence cleared by the mock's convergence side effect).
  finalizeBootstrap(s, { baseSeq: 1 });
  assert.equal(fitCalls.length, 1);
  assert.deepEqual({ cols: s.term.cols, rows: s.term.rows }, { cols: 79, rows: 105 });
  assert.equal(s.__geom.correctionFence, 0, 'convergence must clear the fence exactly like the real claim ACK does');

  // The pane's real fit changes again (e.g. a live browser resize) -- but no new activation
  // has happened. A render event alone (what onRender calls every frame) must be inert.
  context._terminalLocalFitProposal = () => ({ cols: 92, rows: 60 });
  queue(s, 'sess-1', 'terminal-activation-render-correction');
  assert.equal(fitCalls.length, 1, 'a bare render event must never re-arm or re-send a resize -- that would be the rejected render-driven heal loop');
  assert.deepEqual({ cols: s.term.cols, rows: s.term.rows }, { cols: 79, rows: 105 }, 'the grid must stay exactly where the last real activation converged it');

  // A genuine new activation (another bootstrap-ready, e.g. a reconnect) DOES re-arm and
  // re-fit to whatever the pane wants now -- proving the mechanism still works, just not
  // from bare renders.
  finalizeBootstrap(s, { baseSeq: 2 });
  assert.equal(fitCalls.length, 2, 'a genuinely new activation must still re-fit a since-changed pane');
  assert.deepEqual({ cols: s.term.cols, rows: s.term.rows }, { cols: 92, rows: 60 });
});
// Regression contract: parsed completion of a mismatched content keyframe must reach
// the existing guarded correction exactly once. Current source: zero -- the exposed regression.
test('parsed-keyframe grid: the real parsed write callback is the completion that must reach the existing owner correction', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  const { action } = acceptKeyframeFrame(h, makeKeyframeFrame());

  // The content keyframe is applied and the server grid adopted -- and the real write callback
  // was retained, never fired (write issue and the keyframe ACK are NOT parsed completion).
  assert.equal(action, 'apply');
  assert.deepEqual({ cols: h.session.term.cols, rows: h.session.term.rows }, KEYFRAME_GRID,
    'the content-v2 keyframe must adopt the server surface grid');
  assert.equal(h.fitCalls.length, 0, 'no local fit may run before the frame is parsed');

  // Drain any RAF queued by write issue / keyframe ACK; still no local fit.
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0, 'write issue, the keyframe ACK and a RAF are not parsed completion');

  // Fire the REAL retained completion callback (what xterm calls once it parses the frame).
  completionOf(h)();
  h.drainRaf();
  assert.deepEqual(h.reportErrors, [], 'the real parsed-completion path must not throw');

  // INTENDED: exactly one existing guarded correction toward the 166x44 pane fit.
  assert.equal(h.fitCalls.length, 1,
    'parsed completion of a mismatched content keyframe must reach the existing guarded correction exactly once');
  assert.equal(h.fitCalls[0].opts.activationGridCorrection, true,
    'the correction must be the existing guarded activation-grid correction');
  assert.deepEqual({ cols: h.session.term.cols, rows: h.session.term.rows }, PANE_FIT_GRID,
    'the correction must converge the adopted 166x24 grid onto the 166x44 pane fit');
});
// Regression contract: the ACCEPTED ACK arriving BEFORE parsed completion is a silent
// handoff -- it must not, on its own, fan out a fit; and the real matcher must actually accept.
test('parsed-keyframe grid: an accepted ACK before parsed completion does not fit on its own, and the real matcher must accept it', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  const frame = makeKeyframeFrame();
  acceptKeyframeFrame(h, frame);
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0, 'nothing may fit before the frame is parsed');

  armAwaitingClaim(h.session);
  invokeAcceptedGeometryAck(h);
  // Acceptance sentinels: the real matcher ACCEPTED this ACK (not merely "was called").
  assertAcceptedAckRecorded(h.session, 'ack-before-parsed');
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0,
    'an accepted geometry ACK alone (no parsed frame) must not fan out a fit');

  // Parsed completion arrives: exactly one correction now that both handoffs are satisfied.
  completionOf(h)();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 1,
    'only once parsed completion AND the existing geometry claim acceptance are both satisfied does exactly one correction run');
  assert.equal(h.fitCalls[0].opts.activationGridCorrection, true);
});
// Regression contract: parsed completion is GATED by a pending claim (it must not fit
// while a claim is in flight), then the real accepted ACK re-drives exactly one correction with no
// additional render/layout event.
test('parsed-keyframe grid: parsed completion is gated by a pending claim, then the accepted ACK re-drives exactly one correction', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  const frame = makeKeyframeFrame();
  // The valid awaiting claim exists BEFORE the frame is accepted -- so the parsed-completion
  // correction it triggers must observe the in-flight claim and hold.
  armAwaitingClaim(h.session);
  acceptKeyframeFrame(h, frame);

  // Parsed completion runs while the claim is pending: the fence may arm, but nothing may fit.
  completionOf(h)();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0,
    'a pending geometry claim must still block the parsed-completion correction (no local fit while a claim is in flight)');

  // Real accepted ACK handoff; acceptance sentinels prove the matcher accepted.
  invokeAcceptedGeometryAck(h);
  assertAcceptedAckRecorded(h.session, 'ack-after-parsed');
  assert.equal(h.fitCalls.length, 0, 'the ACK itself must not fit synchronously -- the re-drive is queued');

  // Drain the existing RAF once (no render/layout event fires) -> exactly one correction.
  h.drainRaf();
  assert.equal(h.fitCalls.length, 1,
    'once the pending claim clears, the parsed completion correction runs exactly once without another render');
  assert.equal(h.fitCalls[0].opts.activationGridCorrection, true);
  assert.deepEqual({ cols: h.session.term.cols, rows: h.session.term.rows }, PANE_FIT_GRID);
});
test('parsed-keyframe grid: an unchanged-grid keyframe is inert (no correction)', () => {
  const aligned = { cols: KEYFRAME_GRID.cols, rows: KEYFRAME_GRID.rows };
  const h = keyframeDepsContext(
    makeKeyframeSession(KEYFRAME_GRID.cols, KEYFRAME_GRID.rows, { fitProposal: aligned }),
  );
  const frame = makeKeyframeFrame();
  acceptKeyframeFrame(h, frame);
  h.drainRaf();
  completionOf(h)();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0,
    'a keyframe whose surface already equals the term grid (and whose pane fit equals it) must never arm a correction (anti-heal-loop)');
});
// GREEN guard, non-vacuous: the FIRST parsed completion must converge the grid (proving this test
// is not a no-op at zero), and only THEN must a bare later render be inert.
test('parsed-keyframe grid: after the parsed completion converges, a bare subsequent render is inert (anti-heal-loop preserved)', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  const frame = makeKeyframeFrame();
  acceptKeyframeFrame(h, frame);

  completionOf(h)();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 1,
    'the initial parsed completion must converge the grid before inertness can be claimed (guards against a vacuous afterFirst=0)');
  assert.deepEqual({ cols: h.session.term.cols, rows: h.session.term.rows }, PANE_FIT_GRID,
    'the initial correction must have converged the grid');
  assert.equal(h.context._sessionGeometrySnapshot(h.session).correctionFence, 0,
    'convergence clears the correction fence exactly like the real claim ACK');

  // A bare later render (what index.html's term.onRender fires every painted frame) with a
  // since-changed proposal must not re-arm or re-send -- the rejected render-driven heal loop.
  const afterConvergence = h.fitCalls.length;
  h.context._terminalLocalFitProposal = () => ({ cols: 92, rows: 60 });
  h.context._queueTerminalActivationGridCorrection(h.session, 'sess-1', 'terminal-activation-render-correction');
  h.drainRaf();
  assert.equal(h.fitCalls.length, afterConvergence,
    'a bare render event must never re-arm or re-send a resize (rejected render-driven heal loop)');
  assert.deepEqual({ cols: h.session.term.cols, rows: h.session.term.rows }, PANE_FIT_GRID,
    'the grid must stay exactly where the parsed completion converged it');
});
// GREEN guard: a read-only viewer must never propose its own fit from a parsed keyframe.
test('parsed-keyframe grid: a read-only viewer gains no correction authority', () => {
  const session = makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows, {
    access: 'read-only', disposition: 'retained', claimReason: 'live-owner-retained',
  });
  session._terminalReadOnlyActivationGrantV2 = {
    socketGeneration: KEYFRAME_SOCKET_GENERATION, ownerGeneration: KEYFRAME_OWNER_GENERATION,
    cols: PANE_FIT_GRID.cols, rows: PANE_FIT_GRID.rows,
  };
  const h = keyframeDepsContext(session);
  const frame = makeKeyframeFrame();
  acceptKeyframeFrame(h, frame);
  completionOf(h)();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0,
    'a read-only viewer must never propose its own fit from a parsed keyframe');
});
// GREEN guard: a HIDDEN viewer that is otherwise a fully-accepted owner (distinct from read-only)
// must also gain no fit authority from a parsed keyframe while it is not visible.
test('parsed-keyframe grid: a hidden confirmed owner gains no correction authority (distinct from read-only)', () => {
  const session = makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows, { access: 'owner' });
  const hiddenState = {
    sessions: new Map([['sess-1', session]]), activeTab: 'other',
    _socketGeneration: KEYFRAME_SOCKET_GENERATION, _wakeState: null,
  };
  const h = keyframeDepsContext(session, { state: hiddenState });
  const frame = makeKeyframeFrame();
  acceptKeyframeFrame(h, frame);
  completionOf(h)();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0,
    'a hidden but confirmed owner must not fit from a parsed keyframe while it is not the visible active tab');
  assert.equal(h.context._sessionGeometrySnapshot(h.session).access, 'owner',
    'the fixture really is an owner (this is the visibility guard, not the read-only guard)');
});
// GREEN guard: any generation change made AFTER the frame is issued (while its completion is HELD)
// must yield exactly ZERO corrections and leave the adopted grid untouched. Each variant is
// exercised independently -- a single over-broad arm that ignored generations would fit once here.
test('parsed-keyframe grid: a writer/process/socket generation change after frame issue yields exactly zero corrections and leaves the adopted grid', () => {
  const variants = [
    { label: 'writer-generation', mutate(h) { h.session.writer._writeGeneration = 2; } },
    { label: 'process-generation', mutate(h) { h.session._terminalProcessGeneration = 5; } },
    { label: 'socket-generation', mutate(h) { h.context.state._socketGeneration = 8; } },
  ];
  for (const variant of variants) {
    const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
    acceptKeyframeFrame(h, makeKeyframeFrame());   // frame issued at writer=1/process=3/socket=7
    variant.mutate(h);                             // generation changes while the completion is held
    completionOf(h)();
    h.drainRaf();
    assert.equal(h.fitCalls.length, 0,
      variant.label + ': a generation change after frame issue must yield exactly zero corrections (never one unauthorized fit)');
    assert.deepEqual({ cols: h.session.term.cols, rows: h.session.term.rows }, KEYFRAME_GRID,
      variant.label + ': the adopted grid must be unchanged');
  }
});
