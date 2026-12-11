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
// The local agent-TUI grid
// policy at the `term.resize` chokepoint (public/index.html) pins COLS and passes the requested
// ROWS through, so a grid NARROWER than the local one lands as a HYBRID -- this client's cols with
// the server's rows. A hybrid is a grid nobody holds: not the PTY's grid, and not this pane's fit.
// Once that hybrid is recorded as this client's "measured fit" and claimed, the server commits its
// PTY onto it and the pane can sit rows short with no owed fit, no awaiting claim and no timer -- a
// terminal state the 30 s poll never converges out of. Both adoption sites must therefore be
// all-or-nothing.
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
// ---------------------------------------------------------------------------
// Content-keyframe grid convergence: parsed-frame completion must reach the existing
// owner correction. Without it an accepted owner, a completed bootstrap and a
// mismatched content surface can leave NO fit debt/correction fence.
// `_adoptStateSyncContentSurfaceGrid` adopts the server's mismatched grid, but the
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
// Fixture fields: a 166x44 pane fit, a 166x24 adopted content surface,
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
  // the server content-v2 surface grid
const PANE_FIT_GRID = { cols: 166, rows: 44 };
  // the pane fit the owner correction targets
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
// ---------------------------------------------------------------------------
// `_adoptTerminalGrid` is the ONE all-or-nothing adoption primitive. The cols-pin chokepoint in
// public/index.html refuses a NARROWER cols for an agent TUI while always passing rows through, so
// any caller that adopts a grid it did not fit itself can land a HYBRID (this client's cols with
// the server's rows) -- a grid nobody holds, which the next report path then records as this
// client's measured fit. Three such sites remained after two were fixed: the
// authoritative snapshot resize, the rows-only restore and the dims-reassert
// capitulation. Each must stop on a `false`: no replay of grid-relative bytes, no
// resize-baseline seed, no fit record.
//
// The harnesses below run the REAL (composed, extracted-module) function bodies. `loadFn` binds the
// captured source through `with (context)`; the Proxy context throws on any free identifier the
// test did not stub, so a harness that drifts out of the branch under test fails loudly instead of
// silently no-op'ing (same shape as tests/client-secondary-push-refusal.test.js).
function strictContext(target) {
  return new Proxy(target, {
    has(t, key) {
      if (Reflect.has(t, key)) return true;
      // Real JS globals fall through untouched; anything app-specific that is not stubbed throws.
      if (key in globalThis) return false;
      return true;
    },
    get(t, key) {
      if (key === Symbol.unscopables) return undefined;
      if (Reflect.has(t, key)) return Reflect.get(t, key);
      throw new Error(`unstubbed identifier: ${String(key)}`);
    },
  });
}
function adoptionContext(target) {
  const context = strictContext(target);
  context._adoptTerminalGrid = loadFn('_adoptTerminalGrid', context);
  context._undoRefusedTerminalGridAdoption = loadFn('_undoRefusedTerminalGridAdoption', context);
  return context;
}
// index.html onSnapshot, the `apply-authoritative` branch (final-exit / manual-reflow / cached
// snapshots replayed at the captured PTY grid).
function onSnapshotHarness() {
  const resizes = [];
  const restores = [];
  const replays = [];
  const timers = [];
  const s = fakeColPinnedSession(166, 44);
  const target = {
    Math, Number, String, Object, Array, JSON, Date, Promise, Error, Set, Map, Boolean, console,
    state: { sessions: new Map([['sess-1', s]]), activeTab: 'sess-1', ws: null, _socketGeneration: 1 },
    // onSnapshot's route stamp asks the shared predicate.
    window: { CTM_STATE_SYNC: false, TerminalBootstrapClient: require('../public/js/terminal-bootstrap-client') },
    send() { return true; },
    isSessionVisibleInSplit() { return false; },
    _snapshotRestoreSource() { return 'attach'; },
    _snapshotSourceIsFinalExit() { return false; },
    _snapshotSourceIsForcedReflow() { return true; },
    _stripLeakedTerminalRestoreArtifacts(data) { return data; },
    _terminalSnapshotGridMismatchDecision() { return { mismatch: true, action: 'apply-authoritative' }; },
    _runTerminalMutation(session, kind, fn) { return fn(); },
    _sendTerminalResizeIfChanged(session, id, reason, opts) { resizes.push({ id, reason, opts }); return true; },
    _sendTerminalRestoreRequest(id, kind, opts) { restores.push({ id, kind, opts }); return true; },
    _restoreSnapshotData(...args) { replays.push(args); return true; },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    _snapshotShouldRejectStaleData() { return false; },
    _snapshotShouldRejectRoutineCleanRegression() { return null; },
    _snapshotWouldRegressTerminalRenderHealth() { return null; },
    _snapshotShouldSkipSupersededRestore() { return false; },
    _snapshotShouldSkipEquivalentCleanRestore() { return false; },
    _snapshotShouldBypassForHotActivation() { return false; },
    _snapshotWouldClobberActiveTerminal() { return false; },
    _sessionViewState() { return null; },
    _captureTerminalViewportIntent() { return null; },
    _recordTerminalRenderHealthBaseline() {},
    _beginTerminalSnapshotRestore() {},
    _terminalBufferHasMeaningfulContent() { return false; },
    _terminalVisibleViewportHasProtectableContent() { return false; },
    _claudeSnapshotRequiresExactCols() { return false; },
    _isClientCodexSession() { return false; },
    _postResizeReflowPlan() { return { redraw: false }; },
    _markClientUiRefreshOutputSuppression() {},
    _forceTerminalPaint() {},
    _dismissLoadingOverlay() {},
    _showLoadingOverlay() {},
    _ensureScrolledToBottom() {},
    _terminalRenderCheckFullyRendered() {},
    _reportTerminalRenderDivergence() {},
    _maybeMarkTerminalViewReady() {},
    _clearTerminalSnapshotPendingState() {},
    _scheduleBlankSnapshotSkipCheck() {},
    _hydrateCodexPromptHistoryFromSnapshot() {},
    _settleReconcileSnapshotGuard() {},
    _acceptCurrentTerminalContentAsRestore() { return true; },
    _rememberSkippedSnapshot() {},
    _snapshotClientRestoreSeq() { return 0; },
    _fitTerminalPreservingViewport() {},
    focusTerminalIfSafe() {},
  };
  const context = adoptionContext(target);
  return {
    s, resizes, restores, replays, timers,
    onSnapshot: loadFn('onSnapshot', context),
  };
}
// runtime-19.js _restoreSnapshotDataImpl, the rows-only viewport fast path.
function rowsOnlyRestoreHarness({ currentCols = 166, currentRows = 44, restoreGridCols = 148 } = {}) {
  const writes = [];
  const s = fakeColPinnedSession(currentCols, currentRows);
  s._snapshotScrollbackFp = 'fp-1';
  s._snapshotRestoreGridCols = restoreGridCols;
  const record = (data) => { writes.push(String(data)); };
  const context = adoptionContext({
    Math, Number, String, Object, Array, Map, Date, JSON, Error, console,
    window: { CTM_APPLY_SPAN: false },
    TERMINAL_SYNC_FRAME_START: '\x1b[?2026h',
    TERMINAL_SYNC_FRAME_END: '\x1b[?2026l',
    TERMINAL_FULL_RESET_WITH_SCROLLBACK: '\x1b[!pFULL-RESET',
    send() { return true; },
    _runTerminalMutation(session, kind, fn) { return fn(); },
    _ctmLocalEchoClear() {},
    _restoreTransformChainCached(session, data) { return data; },
    _resumeClientSessionId() { return ''; },
    _restoreIdentityFastpathEnabled() { return false; },
    _terminalRestoreDataSignature() { return 'sig'; },
    _terminalRestorePlainSignature() { return 'plain'; },
    _maybeSkipDuplicateTerminalRestore() { return null; },
    _flowNoteReceived() {},
    _terminalChunkSizeForWrite() { return Infinity; },
    _recordTerminalRestoreApplied() {},
    _reconcileDampingEnabled() { return false; },
    _restoreCapturedTerminalViewport() {},
    _forceTerminalPaint() {},
    _beginPromptAnchorRestore() { return 0; },
    _settlePromptAnchorRestore() {},
    _terminalWriteTracked(session, data, source, done) { record(data); if (done) done('complete'); return true; },
    chunkedWrite(session, data, done) { record(data); if (done) done('complete'); return true; },
  });
  context._beginDestructiveSnapshotReplay = loadFn('_beginDestructiveSnapshotReplay', context);
  return { s, writes, impl: loadFn('_restoreSnapshotDataImpl', context) };
}
// runtime-16.js _maybeReassertStateSyncDims, the dims-reassert capitulation.
function capitulationHarness(overrides) {
  const diags = [];
  const s = fakeColPinnedSession(166, 44);
  s._stateSyncDimsSkipStreak = 3;            // >= the streak the real policy capitulates at
  s.container = { classList: { toggle() {} } };
  const context = adoptionContext({
    Math, Number, String, Object, Date, Error, console,
    window: { StateSyncClient },
    state: { activeTab: 'sess-1' },
    send(message) { diags.push(message); return true; },
    _frameGateV2Enabled() { return true; },
    _stateSyncShouldApplyColdMismatchedKeyframe() { return false; },
    _runTerminalMutation(session, kind, fn) { return fn(); },
    _runFrameGateMutation(session, kind, mutation) { try { mutation(); } catch { return false; } return true; },
    isSessionVisibleInSplit() { return false; },
    ...(overrides || {}),
  });
  return { s, diags, fn: loadFn('_maybeReassertStateSyncDims', context) };
}
// The resize-site census. Every `.term.resize(` call in the dashboard client (public/index.html and
// public/js/terminal/*.js) is listed here by its enclosing function; a NEW caller fails the test
// until it is classified, and the five ADOPTION sites must go through `_adoptTerminalGrid` (or the
// `_undoRefusedTerminalGridAdoption` undo).
//
// The enclosing-function scan is deliberately simple and is the whole of the mechanism: for each
// match, walk the file backwards for the nearest line that STARTS a named function declaration
// (`function name(`); that name is the classification key. Every resize site in these files sits
// inside a named function, so a parser is not needed here -- and an unnamed/arrow caller would key
// as `<top-level>`, which is not in the expected map and therefore fails loudly rather than
// silently passing.
function enclosingFunctionName(source, index) {
  const re = /^[ \t]*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm;
  let name = '<top-level>';
  let match;
  while ((match = re.exec(source)) && match.index < index) name = match[1];
  return name;
}
function resizeSiteCensus() {
  const fs = require('node:fs');
  const files = [
    'public/index.html',
    ...fs.readdirSync(path.join(root, 'public/js/terminal'))
      .filter((name) => name.endsWith('.js'))
      .sort()
      .map((name) => `public/js/terminal/${name}`),
  ];
  const sites = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const re = /\.term\.resize\(/g;
    let match;
    while ((match = re.exec(text))) {
      const fn = enclosingFunctionName(text, match.index);
      const seen = sites.filter((site) => site.key === `${file}::${fn}`).length;
      sites.push({ key: `${file}::${fn}`, ordinal: seen + 1, fn, line: text.slice(0, match.index).split('\n').length });
    }
  }
  return sites;
}
// file::enclosing-function -> why this caller may resize the session terminal directly.
const EXPECTED_RESIZE_SITES = Object.freeze({
  'public/index.html::_applyEvictedBufferRehydrate#1': 'evicted-buffer rehydrate: the local cache grid, never reported',
  'public/index.html::_applyTerminalBootstrapGrid#1': 'bootstrap grid: the pin is disabled while _terminalBootstrapApplyingGrid, post-checked',
  'public/js/terminal/runtime-02.js::_syncCodexActiveComposerGeometry#1': 'own fit: reports the held grid read back after the resize',
  'public/js/terminal/runtime-04.js::_adoptTerminalGrid#1': 'the primitive itself: read back + undo, never reports',
  'public/js/terminal/runtime-04.js::_applyTerminalActivationGrid#1': 'adoption: post-checked, undone through _undoRefusedTerminalGridAdoption',
  'public/js/terminal/runtime-04.js::_undoRefusedTerminalGridAdoption#1': 'the undo itself',
  'public/js/terminal/runtime-16.js::_adoptStateSyncContentSurfaceGrid#1': 'adoption: post-checked, undone through _undoRefusedTerminalGridAdoption',
  'public/js/terminal/runtime-16.js::_maybeReassertStateSyncDims#1': 'adopt-mirror-rows: local cols are passed through, so the pin is not entered; the capitulation arm above it now adopts through _adoptTerminalGrid',
  'public/js/terminal/runtime-18.js::_normalizeTerminalColsToFitBaseline#1': 'own fit: verifies the post-condition before claiming a correction',
});
// GREEN guard: replacing the SAME session's term object while the completion is held must not fit
// the replacement with stale authority (the existing map-replacement test only swaps the map value).
test('parsed-keyframe grid: replacing the same session term while the completion is held reaches no correction', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  acceptKeyframeFrame(h, makeKeyframeFrame());
  const completion = completionOf(h);            // capture the real callback before the swap
  const replacement = { cols: 10, rows: 5, resize(c, r) { this.cols = c; this.rows = r; return true; } };
  h.session.term = replacement;                  // same session object, NEW term
  completion();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0,
    'a parsed completion for a replaced term must not fit the new term with stale authority');
  assert.deepEqual({ cols: replacement.cols, rows: replacement.rows }, { cols: 10, rows: 5 },
    'the replacement term must be left untouched');
});
// GREEN guard: a parsed completion whose session was replaced in the map reaches no correction.
test('parsed-keyframe grid: actual measurement recording leaves pending until ACK and preserves the parsed correction', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  h.session.term.element = { getBoundingClientRect: () => ({ width: 800, height: 400 }) };
  h.context._sessionVisibility = () => 'visible';
  for (const name of ['_terminalGeometryMeasurementContextV2', '_currentTerminalGeometryMeasurementV2', '_sendTerminalGeometryClaimV2', '_recordTerminalFitMeasurement']) {
    h.context[name] = loadFn(name, h.context);
  }
  acceptKeyframeFrame(h, makeKeyframeFrame());
  const awaiting = h.session._terminalGeometryClaimAwaitingV2;
  assert.equal(h.session._geometryClaimDispositionV2, 'pending');
  assert.equal(h.context._sessionGeometrySnapshot(h.session).pending, true);
  assert.ok(awaiting && awaiting.measurementId > 0 && awaiting.expectedOwnerGeneration === KEYFRAME_OWNER_GENERATION);
  completionOf(h)();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0, 'a genuine pending claim cannot authorize a fit');
  h.context._onTerminalGeometryClaimAckV2({
    type: 'terminal-geometry-claim-ack-v2', id: h.session._id,
    socketGeneration: KEYFRAME_SOCKET_GENERATION,
    measurementId: awaiting.measurementId, expectedOwnerGeneration: awaiting.expectedOwnerGeneration,
    ownerGeneration: KEYFRAME_OWNER_GENERATION, committedGrid: { ...KEYFRAME_GRID },
    disposition: 'accepted', reason: 'claim-accepted',
  });
  assert.equal(h.session._terminalGeometryClaimAwaitingV2, null);
  assert.equal(h.session._geometryClaimDispositionV2, 'accepted');
  h.drainRaf();
  assert.equal(h.fitCalls.length, 1, 'the accepted actual claim re-drives the correction retained from parsing');
});
test('parsed-keyframe grid: a default owner without accepted measurement still parses but never fits', () => {
  const s = makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows);
  s._sessionGeometryRuntime.setOwnerGeneration(0);
  s._sessionGeometryRuntime.setAcceptedMeasurement(null);
  const h = keyframeDepsContext(s);
  acceptKeyframeFrame(h, makeKeyframeFrame());
  completionOf(h)();
  h.drainRaf();
  assert.equal(s._stateSyncLastRenderedSeq, 1);
  assert.equal(h.fitCalls.length, 0);
});
test('parsed-keyframe grid: synchronous parsing before baseline commit preserves the correction', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  let baselineAtParse;
  h.session.term.write = (_bytes, done) => {
    baselineAtParse = h.session._stateSyncBaseline;
    done();
  };
  acceptKeyframeFrame(h, makeKeyframeFrame());
  assert.equal(baselineAtParse, undefined);
  assert.equal(h.session._stateSyncBaseline.seq, 1);
  h.drainRaf();
  assert.deepEqual(h.reportErrors, []);
  assert.equal(h.fitCalls.length, 1);
});
test('parsed-keyframe grid: a hidden browser with an active confirmed owner never fits', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows), {
    document: { hidden: true, visibilityState: 'hidden' },
  });
  acceptKeyframeFrame(h, makeKeyframeFrame());
  completionOf(h)();
  h.drainRaf();
  assert.equal(h.context.state.activeTab, h.session._id);
  assert.equal(h.context._sessionGeometrySnapshot(h.session).access, 'owner');
  assert.equal(h.fitCalls.length, 0);
});
test('parsed-keyframe grid: sequence lineage from an older socket is never current', () => {
  const s = makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows);
  s._stateSyncSequenceSocketGeneration = KEYFRAME_SOCKET_GENERATION - 1;
  const h = keyframeDepsContext(s);
  acceptKeyframeFrame(h, makeKeyframeFrame());
  completionOf(h)();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0);
});
test('parsed-keyframe grid: a later delta keeps its pending marker and consumes a parsed keyframe correction', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  acceptKeyframeFrame(h, makeKeyframeFrame());
  const firstComplete = completionOf(h);
  const second = acceptKeyframeFrame(h, makeKeyframeFrame({ kind: 'delta', seq: 2, baseSeq: 1, gridRevision: 2, baseGridRevision: 1 }));
  assert.equal(second.action, 'apply', 'the real delta must validate and be issued');
  const secondComplete = completionOf(h);
  const timer = { owner: 'pending-delta-sequence-2' };
  const cancelled = [];
  h.session._stateSyncApplyRecoveryTimer = timer;
  h.session._stateSyncFrameApplyStartedAt = 1234;
  h.context.clearTimeout = (value) => { cancelled.push(value); };
  assert.equal(h.session._stateSyncFrameApplyPendingSeq, 2);
  firstComplete();
  h.drainRaf();
  assert.equal(h.session._stateSyncFrameApplyPending, true);
  assert.equal(h.session._stateSyncFrameApplyPendingSeq, 2);
  assert.equal(h.session._stateSyncApplyRecoveryTimer, timer);
  assert.equal(h.session._stateSyncFrameApplyStartedAt, 1234);
  assert.equal(cancelled.filter(value => value === timer).length, 0);
  assert.equal(h.fitCalls.length, 0, 'a later unparsed frame blocks reflow');
  secondComplete();
  h.drainRaf();
  assert.deepEqual(h.reportErrors, []);
  assert.equal(h.session._stateSyncFrameApplyPending, false);
  assert.equal(h.session._stateSyncFrameApplyPendingSeq, 0);
  assert.equal(h.session._stateSyncFrameApplyStartedAt, 0);
  assert.equal(h.session._stateSyncApplyRecoveryTimer, null);
  assert.equal(cancelled.filter(value => value === timer).length, 1);
  assert.equal(h.fitCalls.length, 1, 'the latest parsed delta re-drives the adopted-grid intent');
});
test('parsed-keyframe grid: a completion cannot clear an unknown pending sequence', () => {
  const h = keyframeDepsContext(makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows));
  acceptKeyframeFrame(h, makeKeyframeFrame());
  const timer = { owner: 'unknown-pending-sequence' };
  h.session._stateSyncFrameApplyPending = true;
  h.session._stateSyncFrameApplyPendingSeq = 0;
  h.session._stateSyncFrameApplyStartedAt = 1234;
  h.session._stateSyncApplyRecoveryTimer = timer;
  let cancelled = 0;
  h.context.clearTimeout = () => { cancelled += 1; };
  completionOf(h)();
  assert.equal(h.session._stateSyncFrameApplyPending, true);
  assert.equal(h.session._stateSyncApplyRecoveryTimer, timer);
  assert.equal(h.session._stateSyncFrameApplyStartedAt, 1234);
  assert.equal(cancelled, 0);
});
test('parsed-keyframe grid: a keyframe for a replaced session object reaches no correction', () => {
  const session = makeKeyframeSession(PANE_FIT_GRID.cols, PANE_FIT_GRID.rows);
  const h = keyframeDepsContext(session);
  const frame = makeKeyframeFrame();
  acceptKeyframeFrame(h, frame);
  const completion = completionOf(h);
  // The session is replaced in state before the parsed completion lands.
  h.context.state.sessions.set('sess-1', { ...session, _id: 'sess-1', term: { cols: 10, rows: 5 } });
  completion();
  h.drainRaf();
  assert.equal(h.fitCalls.length, 0,
    'a parsed completion for a replaced session must not fit the new object with stale authority');
});
test('_adoptTerminalGrid is whole-or-nothing -- a refused grid is undone to the prior one and reports false', () => {
  const mutations = [];
  const context = adoptionContext({
    Math,
    Number,
    _runTerminalMutation(s, kind, fn) { mutations.push(kind); return fn(); },
  });
  const adopt = loadFn('_adoptTerminalGrid', context);

  const refused = fakeColPinnedSession(166, 44);
  assert.equal(adopt(refused, 80, 24, 'test-adopt'), false, 'a partially applied grid is not an adoption');
  assert.equal(refused.term.cols, 166);
  assert.equal(refused.term.rows, 44, 'the rows half of a refused grid must not land either');
  assert.deepEqual(mutations, ['test-adopt'], 'the caller-supplied reason rides the mutation funnel');
  assert.equal(refused._suppressResize, false, 'the helper restores the caller suppression flag');
  assert.equal(refused._lastResizeSentCols, undefined, 'the primitive never seeds a resize baseline');

  const accepted = fakeColPinnedSession(148, 44);
  assert.equal(adopt(accepted, 166, 30, 'test-adopt'), true);
  assert.equal(accepted.term.cols, 166);
  assert.equal(accepted.term.rows, 30);

  const equal = fakeColPinnedSession(166, 30);
  assert.equal(adopt(equal, 166, 30, 'test-adopt'), true, 'an already-held grid is a no-op adoption');
  assert.deepEqual(mutations, ['test-adopt', 'test-adopt'], 'an equal grid never resizes');

  const bogus = fakeColPinnedSession(166, 44);
  assert.equal(adopt(bogus, 0, 24, 'test-adopt'), false, 'a non-positive axis is refused before any resize');
  assert.equal(bogus.term.rows, 44);
});
test('an authoritative snapshot grid the pin refuses is not adopted and never replayed', () => {
  const h = onSnapshotHarness();
  // Pane fits 166x44; the snapshot is serialized at 80x24 (a narrower PTY grid).
  h.onSnapshot({
    type: 'snapshot', id: 'sess-1', data: 'FOREIGN-GRID-BYTES',
    restoreSource: 'attach', ptyCols: 80, ptyRows: 24,
  });

  assert.equal(h.s.term.cols, 166, 'the refused narrow keeps the local cols');
  assert.equal(h.s.term.rows, 44, 'and the rows half is undone with it -- no hybrid is left behind');
  assert.equal(h.replays.length, 0, 'grid-relative bytes are never replayed at a grid nobody holds');
  assert.equal(h.resizes.length, 1);
  assert.equal(h.resizes[0].id, 'sess-1');
  assert.equal(h.resizes[0].reason, 'snapshot-dim-mismatch');
  assert.equal(h.resizes[0].opts.cols, 166, 'a refusal takes the existing mismatch branch: resync the server to LOCAL dims');
  assert.equal(h.resizes[0].opts.rows, 44);
  assert.equal(h.timers.length, 1, 'and request a fresh corrective frame');
  h.timers[0].fn();
  assert.equal(h.restores.length, 1);
  assert.equal(h.restores[0].kind, 'reconcile');
  assert.equal(h.restores[0].opts.cols, 166);
  assert.equal(h.restores[0].opts.rows, 44);
});
test('an authoritative snapshot grid the pin accepts is adopted and replayed', () => {
  const h = onSnapshotHarness();
  h.onSnapshot({
    type: 'snapshot', id: 'sess-1', data: 'WIDER-GRID-BYTES',
    restoreSource: 'attach', ptyCols: 200, ptyRows: 30,
  });
  assert.equal(h.s.term.cols, 200, 'a wider grid is not refused by the pin');
  assert.equal(h.s.term.rows, 30);
  assert.equal(h.resizes.length, 0, 'an adopted grid needs no mismatch recovery');
  assert.equal(h.timers.length, 0);
});
test('a rows-only viewport slice is not replayed when the pin refuses its grid', () => {
  const h = rowsOnlyRestoreHarness();
  let outcome = null;
  // The pane is at 166x44; the eligible rows-only restore was composed at 148x24.
  h.impl(h.s, 'RESTORE-PAYLOAD', (result) => { outcome = result; }, {
    cols: 148, rows: 24, snapshotScrollbackFp: 'fp-1', snapshotViewportOffset: 5, source: 'snapshot',
  });

  assert.equal(h.s.term.cols, 166, 'the refused cols stay local');
  assert.equal(h.s.term.rows, 44, 'a refused rows-only restore leaves the PRIOR grid, hybrid-free');
  assert.equal(h.writes.length, 1);
  assert.ok(h.writes[0].includes('\x1b[!pFULL-RESET'),
    'the refusal falls through to the full restore, which owns the write');
  assert.equal(h.writes[0].includes('\x1b[H\x1b[2J'), false, 'never the grid-relative viewport slice');
  assert.deepEqual(outcome, { skipped: false, signature: 'sig' }, 'the full restore still completes');
});
test('a rows-only viewport slice on a grid the pin accepts still takes the fast path', () => {
  const h = rowsOnlyRestoreHarness({ restoreGridCols: 166 });
  h.impl(h.s, 'RESTORE-PAYLOAD', () => {}, {
    cols: 166, rows: 24, snapshotScrollbackFp: 'fp-1', snapshotViewportOffset: 5, source: 'snapshot',
  });
  assert.equal(h.s.term.cols, 166);
  assert.equal(h.s.term.rows, 24, 'a same-width rows-only restore is not refused');
  assert.equal(h.writes.length, 1);
  assert.ok(h.writes[0].includes('\x1b[H\x1b[2J'), 'the fast path replays the viewport slice in place');
  assert.equal(h.writes[0].includes('\x1b[!pFULL-RESET'), false, 'and never RIS-replays the whole payload');
});
test('a refused dims-reassert capitulation grid never becomes the resize baseline', () => {
  // The mirror says 80x24; the pin refuses the narrow, so the client would land 166x24 -- a grid the
  // server was never told about. Pre-fix this branch stored it as _lastResizeSentCols/Rows.
  const h = capitulationHarness();
  assert.equal(h.fn(h.s, { id: 'sess-1', cols: 80, rows: 24 }), false);
  assert.equal(h.s.term.cols, 166);
  assert.equal(h.s.term.rows, 44, 'the refused mirror grid must not leave a hybrid behind');
  assert.equal(h.s._lastResizeSentCols, undefined, 'a grid never sent must never become the resize baseline');
  assert.equal(h.s._lastResizeSentRows, undefined);
  assert.deepEqual(h.diags, [], 'no capitulation diagnostic for a grid the client does not hold');
});
test('a capitulation the frame gate only QUEUES is not an adoption either', () => {
  const h = capitulationHarness({ _runFrameGateMutation() { return true; } }); // gate never runs it
  assert.equal(h.fn(h.s, { id: 'sess-1', cols: 80, rows: 24 }), false);
  assert.equal(h.s.term.cols, 166);
  assert.equal(h.s.term.rows, 44, 'a queued mutation leaves xterm exactly where it was');
  assert.equal(h.s._lastResizeSentCols, undefined);
  assert.deepEqual(h.diags, []);
});
test('an ACCEPTED capitulation grid is adopted and does seed the resize baseline', () => {
  const h = capitulationHarness();
  assert.equal(h.fn(h.s, { id: 'sess-1', cols: 200, rows: 30 }), false);
  assert.equal(h.s.term.cols, 200);
  assert.equal(h.s.term.rows, 30);
  assert.equal(h.s._lastResizeSentCols, 200, 'the losing viewer adopts the mirror grid it really holds');
  assert.equal(h.s._lastResizeSentRows, 30);
  assert.deepEqual(h.diags.map((d) => d.event), ['dims-reassert-capitulated']);
});
// runtime-02.js _syncCodexActiveComposerGeometry -- an OWN-FIT site, so it does not
// adopt through the primitive; the report carries the grid xterm actually
// holds after the resize, never the proposal.
test('the codex composer geometry report carries the held grid, not the proposal', () => {
  const calls = [];
  const s = fakeColPinnedSession(166, 44);
  s.fitAddon = { proposeDimensions: () => ({ cols: 148, rows: 24 }) };
  const context = {
    Math, Number, Date,
    state: { activeTab: 'sess-1' },
    isSessionVisibleInSplit() { return false; },
    _clientAgentTypeForSession() { return 'codex'; },
    _codexNativeComposerQuietActive() { return true; },
    _activeTerminalHasFocus() { return false; },
    _markTerminalLayoutChanged() {},
    _sendTerminalResizeIfChanged(session, id, reason, opts) { calls.push({ id, reason, opts }); return true; },
  };
  const sync = loadFn('_syncCodexActiveComposerGeometry', context);

  assert.equal(sync(s, 'sess-1', 'codex-active-composer-geometry', { allowTermResize: true }), true);
  assert.deepEqual({ cols: s.term.cols, rows: s.term.rows }, { cols: 166, rows: 24 },
    'the pin refused the narrower proposal: xterm holds the local cols with the proposed rows');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].opts, { cols: 166, rows: 24 },
    'the wire must carry the held grid -- the pin refused the proposed 148');
  assert.equal(s._codexActiveComposerGeometrySyncedCols, 166);
  assert.equal(s._codexActiveComposerGeometrySyncedRows, 24);

  // Non-vacuous: a proposal the pin accepts is reported unchanged.
  const wider = fakeColPinnedSession(166, 44);
  wider.fitAddon = { proposeDimensions: () => ({ cols: 200, rows: 30 }) };
  calls.length = 0;
  assert.equal(sync(wider, 'sess-1', 'codex-active-composer-geometry', { allowTermResize: true }), true);
  assert.deepEqual(calls[0].opts, { cols: 200, rows: 30 });
  assert.equal(wider._codexActiveComposerGeometrySyncedCols, 200);
});
test('every .term.resize( caller in the dashboard client is classified, and the adoption sites use the primitive', () => {
  const sites = resizeSiteCensus();
  assert.equal(sites.length, Object.keys(EXPECTED_RESIZE_SITES).length,
    `resize-site census changed:\n${sites.map((site) => `${site.key}#${site.ordinal} (line ${site.line})`).join('\n')}`);
  for (const site of sites) {
    assert.ok(EXPECTED_RESIZE_SITES[`${site.key}#${site.ordinal}`],
      `unclassified .term.resize( caller: ${site.key}#${site.ordinal} (line ${site.line})`
      + ' -- classify it here, or route it through _adoptTerminalGrid');
  }
  // The five adopting sites must go through the primitive, or the
  // undo they already had.
  const adopter = /_adoptTerminalGrid\(|_undoRefusedTerminalGridAdoption\(/;
  for (const name of ['_applyTerminalActivationGrid', '_adoptStateSyncContentSurfaceGrid', 'onSnapshot',
    '_restoreSnapshotDataImpl', '_maybeReassertStateSyncDims']) {
    assert.match(spanText(name), adopter, `${name} must adopt a foreign grid whole or not at all`);
  }
});
