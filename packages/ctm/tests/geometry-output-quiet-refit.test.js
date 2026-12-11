'use strict';
// @test-inputs: ../public/js/terminal/runtime-02.js ../public/js/terminal/runtime-04.js ../public/js/terminal/runtime-06.js ../public/js/terminal/runtime-09.js

// Before this fix, a fit dropped by
// `_fitTerminalWithBaseline`'s output-quiet guard (runtime-18.js, `_terminalGeometryOutputInFlight`)
// was simply LOST -- nothing ever retried it, so a single resize done within
// STREAM_RESIZE_REAL_QUIET_MS of the session's own last PTY write could be silently dropped
// until a second, later resize came along. `_scheduleOutputQuietRefit` (mirroring the
// correction-path renderer timer at runtime-18.js:346-356) now arms ONE deferred re-entry
// into `_fitTerminalWithBaseline` once the quiet window has actually elapsed, so the retried
// fit passes through every existing gate unchanged.
//
// This pins: (a) the guard schedules exactly one timer per session; (b) advancing past the
// quiet window re-enters `_fitTerminalWithBaseline` and the fit actually runs (proposeDimensions
// + fitAddon.fit()) exactly once; (c) a second call while a retry is already pending does not
// arm a second timer; (d) a session no longer the active/visible tab by the time the timer
// fires does not fit.

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource, maskStringsAndComments } = require('./helpers/source-slice');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-18.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-18-b.js'), 'utf8');
const ownerSrc = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-21.js'), 'utf8',
);

function functionSourceFrom(source, name) {
  return extractFunctionSource(source, name).text;
}

// The three functions under test, in their real dependency order, concatenated verbatim.
const body = [
  '_terminalGeometryOutputInFlight',
  '_scheduleOutputQuietRefit',
  '_fitTerminalWithBaseline',
].map(name => functionSourceFrom(src, name)).join('\n');
const ownerBody = functionSourceFrom(ownerSrc, '_fitTerminalPreservingViewport');
const heldFiles = Object.fromEntries(['runtime-02.js', 'runtime-04.js', 'runtime-06.js', 'runtime-09.js'].map(file => [file,
  fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', file), 'utf8')]));
const localFitBody = functionSourceFrom(heldFiles['runtime-04.js'], '_terminalLocalFitProposal');
const source = [
  localFitBody,
  ...['_codexNativeDraftClearedViewportHoldActive', '_codexNativeDraftClearedViewportHoldRemainingMs']
    .map(name => functionSourceFrom(heldFiles['runtime-06.js'], name)),
  ...['_codexNativeComposerPredictedActive', '_codexNativeComposerQuietActive', '_codexNativeComposerLayoutHoldActive']
    .map(name => functionSourceFrom(heldFiles['runtime-09.js'], name)),
  body, functionSourceFrom(heldFiles['runtime-02.js'], '_sendTerminalResizeIfChanged'), ownerBody,
].join('\n');
function scenario(name, { hot = false, draft = false, force = false, correction = false,
  inputHold = false, proposalCols = 80, proposalRows = 24, proposalMissing = false,
  access = 'owner', bootstrap = false } = {}) {
  const wire = [], scrolls = [], fits = [], fenceWrites = [], claims = [], timers = [];
  const measurement = { socketGeneration: 7, ownerGeneration: 2, measurementId: 3, layoutEpoch: 10, cols: 148, rows: 44 };
  const snapshot = { access, ownerGeneration: 2, correctionFence: 7, committedGrid: { cols: 148, rows: 44 }, acceptedMeasurement: measurement, measurement };
  const state = { activeTab: 'session', _socketGeneration: 7 };
  const s = {
    _id: 'session', meta: { agentType: 'codex' },
    term: { cols: 148, rows: 44, buffer: { active: { viewportY: 77 } }, scrollToLine: line => scrolls.push(line) },
    fitAddon: { proposeDimensions: () => proposalMissing ? null : ({ cols: proposalCols, rows: proposalRows }), fit: () => { fits.push('fit'); s.term.cols = proposalCols; s.term.rows = proposalRows; } },
    writer: { followMode: false, _userScrollLocked: true },
    _geometryClaimDispositionV2: 'accepted',
    _lastOutputAt: Date.now() - 10000,
    _hotActivationGeometryPending: hot,
    _codexNativeDraftClearedViewportHoldUntil: draft ? Date.now() + 10000 : 0,
    _lastResizeSentCols: 148, _lastResizeSentRows: 44,
    _terminalGeometryCorrectionTarget: { cols: 80, rows: 24 },
  };
  const deps = {
    state, STREAM_RESIZE_REAL_QUIET_MS: 2000, TERMINAL_ACTIVE_INPUT_HOLD_MS: 1000,
    clearTimeout() {}, setTimeout(fn, ms) { timers.push({ ms }); return timers.length; },
    window: { TerminalGeometryClaim: {} },
    isSessionVisibleInSplit: () => false,
    _clientAgentTypeForSession: session => session.meta.agentType,
    _sessionGeometrySnapshot: () => snapshot,
    _terminalBootstrapGridLeaseActive: () => bootstrap,
    _reportGridExceedsPane: () => false,
    _ensureReadinessHonestyMonitor() {},
    _terminalFitTargetCols: (_s, p) => Number(p.cols),
    _noteTerminalFitOwed() {},
    _terminalFitOwedHoldExpired: () => false,
    _settleTerminalFitOwed() {},
    _terminalInputDraftHasContent: () => false,
    _codexNativeComposerEditingActive: () => false,
    _codexNativeComposerProviderNavigationActive: () => false,
    _codexNativeComposerVisibleSkillPicker: () => false,
    _codexComposerInputActive: () => false,
    _activeTerminalHasFocus: () => true,
    _deferCodexNativeComposerFitIfActive: () => false,
    _terminalInputDisplayHoldActive: () => inputHold,
    _claudeTuiResizeHoldActive: () => false,
    _scheduleClaudeDeferredFit() {},
    _isAgentTuiSession: () => true,
    _isSessionStreaming: () => false,
    _deferResizeDuringStream() {},
    _isTerminalFollowingVisualBottom: () => false,
    _getScrollAnchor: () => ({ row: 77 }),
    _fitAgentPaneEnabled: () => false,
    _recomputeFollowBottom() {},
    _withProgrammaticTerminalScroll: (_session, fn) => fn(),
    _deferTerminalMutationForRenderController: () => false,
    _normalizeTerminalColsToFitBaseline() {},
    _markTerminalLayoutChanged() {},
    _markTerminalDimsMeasured() {},
    _recordTerminalFitMeasurement() {},
    _sessionViewState: () => ({}),
    _isAgentMicroRowsFlapDims: () => false,
    _currentTerminalGeometryMeasurementV2: () => measurement,
    _sendTerminalGeometryClaimV2: (...args) => claims.push(args),
    _markClientUiRefreshOutputSuppression() {},
    _recordRowsFlapDiagnostic() {},
    _terminalResizeEmitSite: value => value,
    terminalGridProvenance: () => 'measured',
    _terminalRestoreDimsAreMeasured: () => true,
    _sessionGeometryRuntimeFor: () => ({ setCorrectionFence: value => { fenceWrites.push(value); snapshot.correctionFence = value; } }),
    send: msg => wire.push(msg),
  };
  const api = new Function(...Object.keys(deps), source + '\nreturn { _fitTerminalPreservingViewport, _codexNativeDraftClearedViewportHoldActive, _codexNativeComposerLayoutHoldActive };')(...Object.values(deps));
  const holdAtEntry = api._codexNativeDraftClearedViewportHoldActive(s);
  const composerHoldAtEntry = api._codexNativeComposerLayoutHoldActive(s);
  api._fitTerminalPreservingViewport(s, 'session', { sendResize: true, force, activationGridCorrection: correction, resizeReason: name });
  return { name, hot, draft, force, correction, holdAtEntry, composerHoldAtEntry, fits, wire, scrolls, fenceWrites,
    claims: claims.length, timers, grid: { cols: s.term.cols, rows: s.term.rows }, correctionTarget: s._terminalGeometryCorrectionTarget };
}

test('an active input draft cannot postpone a measured row shrink that keeps its composer in the pane', () => {
  const result = scenario('input-pane-row-shrink', { inputHold: true, proposalCols: 148, proposalRows: 42 });
  assert.deepEqual(result.grid, { cols: 148, rows: 42 });
  assert.equal(result.fits.length, 1);
  assert.equal(result.claims, 1, 'the measured grid still requests existing server acceptance');
  assert.deepEqual(result.wire, [], 'input does not bypass geometry acceptance');
  assert.deepEqual(result.timers, [], 'a valid row shrink is not deferred until the draft is submitted');
});

test('active input still holds optional fits and invalid measurements, and never overrides stronger owners', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    for (const proposal of [
      { proposalCols: 148, proposalRows: 44 }, { proposalCols: 80, proposalRows: 44 },
      { proposalCols: 148, proposalRows: 46 }, { proposalMissing: true },
      { proposalCols: Infinity, proposalRows: 42 }, { proposalCols: 0, proposalRows: 42 },
      { proposalCols: 148, proposalRows: NaN }, { proposalCols: 148, proposalRows: 0 },
      { proposalCols: 148, proposalRows: -1 },
    ]) {
      const result = scenario('input-held-maintenance', { inputHold: true, ...proposal });
      assert.deepEqual(result.fits, []);
      assert.equal(result.claims, 0);
      assert.deepEqual(result.wire, []);
      assert.deepEqual(result.timers, [{ ms: 1000 }]);
    }
    for (const owner of [{ access: 'read-only' }, { bootstrap: true }, { hot: true }, { draft: true }]) {
      const result = scenario('input-owner-fence', { inputHold: true, proposalCols: 148, proposalRows: 42, ...owner });
      assert.deepEqual(result.grid, { cols: 148, rows: 44 });
      assert.deepEqual(result.fits, []);
      assert.equal(result.claims, 0);
      assert.deepEqual(result.wire, []);
      assert.deepEqual(result.fenceWrites, []);
    }
  } finally { mock.timers.reset(); }
});

test('real cleared-draft baseline refusal cannot force-send the old grid or discharge correction authority', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const result = scenario('draft-forced-correction', { draft: true, force: true, correction: true });
    assert.equal(result.holdAtEntry, true);
    assert.equal(result.composerHoldAtEntry, false, 'the distinct actual composer hold does not mask this path');
    assert.deepEqual(result.fits, []);
    assert.deepEqual(result.wire, [], 'a refused fit must not force-send its unchanged 148x44 grid');
    assert.deepEqual(result.fenceWrites, [], 'a refused fit must not discharge the correction fence');
    assert.deepEqual(result.correctionTarget, { cols: 80, rows: 24 });
    assert.deepEqual(result.scrolls, [], 'a refused fit has no viewport postwork');
    assert.deepEqual(result.timers, [], 'force does not invent a second retry or bypass the actual lower hold');
  } finally { mock.timers.reset(); }
});

test('actual ordinary cleared-draft hold still defers and an ordinary unheld owner still fits', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    const held = scenario('draft-default', { draft: true });
    assert.deepEqual(held.fits, []); assert.deepEqual(held.wire, []);
    assert.deepEqual(held.timers, [{ ms: 10000 }]);
    const unheld = scenario('ordinary-unheld');
    assert.equal(unheld.fits.length, 1);
    assert.equal(unheld.claims, 1, 'the actual sender reclaims the changed grid before sending without a new accepted measurement');
    assert.deepEqual(unheld.wire, [], 'ordinary fit does not bypass geometry acceptance');
  } finally { mock.timers.reset(); }
});
const controllerSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const controllerMasked = maskStringsAndComments(controllerSrc);
const classStart = controllerMasked.indexOf('class TerminalRenderController {');
assert.ok(classStart >= 0, 'actual render controller must exist');
let classEnd = -1;
let classDepth = 0;
for (let i = controllerMasked.indexOf('{', classStart); i < controllerMasked.length; i += 1) {
  if (controllerMasked[i] === '{') classDepth += 1;
  else if (controllerMasked[i] === '}' && --classDepth === 0) { classEnd = i + 1; break; }
}
assert.ok(classEnd > classStart, 'comment-aware actual controller class must balance');
const controllerBody = controllerSrc.slice(classStart, classEnd);
const controllerHelperSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-12.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-12-b.js'), 'utf8');
const controllerHelpers = ['_terminalRenderControllerNativeLeaseActive', '_deferTerminalMutationForRenderController']
  .map(name => functionSourceFrom(controllerHelperSrc, name)).join('\n');

function build(deps) {
  // eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
  const factory = new Function(
    'STREAM_RESIZE_REAL_QUIET_MS', 'state', 'isSessionVisibleInSplit',
    '_sessionGeometrySnapshot', '_codexNativeDraftClearedViewportHoldActive',
    '_deferTerminalMutationForRenderController', '_normalizeTerminalColsToFitBaseline',
    '_markTerminalLayoutChanged', '_markTerminalDimsMeasured', '_recordTerminalFitMeasurement',
    '_terminalBootstrapGridLeaseActive', '_reportGridExceedsPane', '_ensureReadinessHonestyMonitor',
    '_terminalFitTargetCols', '_noteTerminalFitOwed', '_terminalFitOwedHoldExpired', '_settleTerminalFitOwed',
    body + '\n; return { _terminalGeometryOutputInFlight, _scheduleOutputQuietRefit, _fitTerminalWithBaseline };',
  );
  return factory(
    deps.STREAM_RESIZE_REAL_QUIET_MS, deps.state, deps.isSessionVisibleInSplit,
    deps._sessionGeometrySnapshot, deps._codexNativeDraftClearedViewportHoldActive,
    deps._deferTerminalMutationForRenderController, deps._normalizeTerminalColsToFitBaseline,
    deps._markTerminalLayoutChanged, deps._markTerminalDimsMeasured, deps._recordTerminalFitMeasurement,
    deps._terminalBootstrapGridLeaseActive, deps._reportGridExceedsPane, deps._ensureReadinessHonestyMonitor,
    deps._terminalFitTargetCols, deps._noteTerminalFitOwed, deps._terminalFitOwedHoldExpired, deps._settleTerminalFitOwed,
  );
}

function harness(overrides = {}) {
  const deps = {
    STREAM_RESIZE_REAL_QUIET_MS: 2000,
    state: { activeTab: 'sess1' },
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ access: 'owner' }),
    _codexNativeDraftClearedViewportHoldActive: () => false,
    _deferTerminalMutationForRenderController: () => false,
    _normalizeTerminalColsToFitBaseline: () => {},
    _markTerminalLayoutChanged: () => {},
    _markTerminalDimsMeasured: () => {},
    _recordTerminalFitMeasurement: () => {},
    _terminalBootstrapGridLeaseActive: () => false,
    _reportGridExceedsPane: () => false,
    _ensureReadinessHonestyMonitor() {},
    _terminalFitTargetCols: (_s, p) => Number(p.cols),
    _noteTerminalFitOwed() {},
    _terminalFitOwedHoldExpired: () => false,
    _settleTerminalFitOwed() {},
    ...overrides,
  };
  return { mod: build(deps), deps };
}

function ownerHarness(overrides = {}) {
  const sends = [];
  const recomputes = [];
  const scrolls = [];
  const measurements = [];
  const deps = {
    STREAM_RESIZE_REAL_QUIET_MS: 2000,
    state: { activeTab: 'sess1' },
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ access: 'owner' }),
    _codexNativeDraftClearedViewportHoldActive: () => false,
    _deferTerminalMutationForRenderController: () => false,
    _normalizeTerminalColsToFitBaseline: () => {},
    _markTerminalLayoutChanged: () => {},
    _markTerminalDimsMeasured: () => {},
    _recordTerminalFitMeasurement: (...args) => measurements.push(args),
    _terminalBootstrapGridLeaseActive: () => false,
    _reportGridExceedsPane: () => false,
    _ensureReadinessHonestyMonitor() {},
    _terminalFitTargetCols: (_s, p) => Number(p.cols),
    _noteTerminalFitOwed() {},
    _terminalFitOwedHoldExpired: () => false,
    _settleTerminalFitOwed() {},
    _codexNativeComposerLayoutHoldActive: () => false,
    _deferCodexNativeComposerFitIfActive: () => false,
    _terminalInputDisplayHoldActive: () => false,
    _claudeTuiResizeHoldActive: () => false,
    _scheduleClaudeDeferredFit: () => {},
    _isAgentTuiSession: () => false,
    _isSessionStreaming: () => false,
    _deferResizeDuringStream: () => {},
    _isTerminalFollowingVisualBottom: () => false,
    _getScrollAnchor: () => ({ row: 7 }),
    _sendTerminalResizeIfChanged: (s, id, reason, opts) => sends.push({ cols: s.term.cols, rows: s.term.rows, reason, opts }),
    _fitAgentPaneEnabled: () => false,
    _recomputeFollowBottom: (s, intent) => recomputes.push(intent),
    _withProgrammaticTerminalScroll: (s, fn) => { scrolls.push(s.term.buffer.active.viewportY); fn(); },
    ...overrides,
  };
  const factory = new Function(
    'STREAM_RESIZE_REAL_QUIET_MS', 'state', 'isSessionVisibleInSplit',
    '_sessionGeometrySnapshot', '_codexNativeDraftClearedViewportHoldActive',
    '_deferTerminalMutationForRenderController', '_normalizeTerminalColsToFitBaseline',
    '_markTerminalLayoutChanged', '_markTerminalDimsMeasured', '_recordTerminalFitMeasurement',
    '_terminalBootstrapGridLeaseActive', '_codexNativeComposerLayoutHoldActive',
    '_deferCodexNativeComposerFitIfActive', '_terminalInputDisplayHoldActive',
    '_claudeTuiResizeHoldActive', '_scheduleClaudeDeferredFit', '_isAgentTuiSession',
    '_isSessionStreaming', '_deferResizeDuringStream', '_isTerminalFollowingVisualBottom',
    '_getScrollAnchor', '_sendTerminalResizeIfChanged', '_fitAgentPaneEnabled',
    '_recomputeFollowBottom', '_withProgrammaticTerminalScroll',
    '_reportGridExceedsPane', '_ensureReadinessHonestyMonitor',
    '_terminalFitTargetCols', '_noteTerminalFitOwed', '_terminalFitOwedHoldExpired', '_settleTerminalFitOwed',
    'window', 'CODEX_NATIVE_COMPOSER_MAINTENANCE_SETTLE_MS', 'TERMINAL_ACTIVE_INPUT_HOLD_MS', 'console',
    localFitBody + '\n' + body + '\n' + ownerBody + '\n' + controllerHelpers + '\n' + controllerBody
      + '\n; return { _fitTerminalWithBaseline, _fitTerminalPreservingViewport, TerminalRenderController };',
  );
  const mod = factory(
    deps.STREAM_RESIZE_REAL_QUIET_MS, deps.state, deps.isSessionVisibleInSplit,
    deps._sessionGeometrySnapshot, deps._codexNativeDraftClearedViewportHoldActive,
    deps._deferTerminalMutationForRenderController, deps._normalizeTerminalColsToFitBaseline,
    deps._markTerminalLayoutChanged, deps._markTerminalDimsMeasured, deps._recordTerminalFitMeasurement,
    deps._terminalBootstrapGridLeaseActive, deps._codexNativeComposerLayoutHoldActive,
    deps._deferCodexNativeComposerFitIfActive, deps._terminalInputDisplayHoldActive,
    deps._claudeTuiResizeHoldActive, deps._scheduleClaudeDeferredFit, deps._isAgentTuiSession,
    deps._isSessionStreaming, deps._deferResizeDuringStream, deps._isTerminalFollowingVisualBottom,
    deps._getScrollAnchor, deps._sendTerminalResizeIfChanged, deps._fitAgentPaneEnabled,
    deps._recomputeFollowBottom, deps._withProgrammaticTerminalScroll,
    deps._reportGridExceedsPane, deps._ensureReadinessHonestyMonitor,
    deps._terminalFitTargetCols, deps._noteTerminalFitOwed, deps._terminalFitOwedHoldExpired, deps._settleTerminalFitOwed,
    { CTM_STATE_SYNC: false, ClientErrors: { report: () => {} } }, 200, 100,
    { warn: (...args) => assert.fail('unexpected deferred render error: ' + String(args[0])) },
  );
  return { mod, deps, sends, recomputes, scrolls, measurements };
}

function rendererSession(mod) {
  const { session, fitCalls } = ownerAcceptedSession({
    term: { cols: 148, rows: 44, buffer: { active: { viewportY: 12 } }, scrollToLine: () => {} },
    writer: { followMode: true, _userScrollLocked: false },
    _lastOutputAt: Date.now() - 3000,
  });
  session.fitAddon.fit = () => {
    fitCalls.push(Date.now()); session.term.cols = 80; session.term.rows = 24;
    session.term.buffer.active.viewportY = 999;
  };
  session.terminalRenderController = new mod.TerminalRenderController(session, 'sess1');
  return { session, fitCalls, controller: session.terminalRenderController };
}

test('actual client surface disposal clears the quiet timer and releases its semantic callback', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod } = ownerHarness();
    const { session, fitCalls } = rendererSession(mod);
    session._lastOutputAt = Date.now();
    mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true });
    assert.equal(typeof session._terminalOutputQuietRefitResume, 'function');
    const disposer = new Function('_getRootPromptHistoryLifetime', '_getSessionSurfaceRuntime', '_clearTerminalRecoveryProtocolResources',
      '_dismissLoadingOverlay', '_disposeTerminalRenderer', '_disposeUnifiedScrollbarForContainer', 'window',
      functionSourceFrom(controllerSrc, '_disposeSessionClientSurface') + '\nreturn _disposeSessionClientSurface;')(
      () => null, () => ({ remove: () => {} }), () => {}, () => {}, () => {}, () => {}, {},
    );
    disposer(session);
    assert.equal(session._terminalOutputQuietRefitTimer, null);
    assert.equal(session._terminalOutputQuietRefitResume, null, 'disposal must release the pending owner closure');
    mock.timers.tick(3000);
    assert.deepEqual(fitCalls, []);
  } finally { mock.timers.reset(); }
});

test('isolated dormant native-lease controller defers owner postwork and preserves latest owner priority', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, sends, recomputes } = ownerHarness();
    const { session, fitCalls, controller } = rendererSession(mod);
    controller.startNativeComposerLease('owned-fixture', { minMs: 500 });
    assert.equal(controller.isNativeComposerLeaseActive(), true, 'isolated dormant non-state-sync branch is active, not a current product mode');
    mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true, resizeReason: 'first' });
    session.writer.followMode = false; session.writer._userScrollLocked = true;
    session.term.buffer.active.viewportY = 77;
    mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true, resizeReason: 'latest', force: true, _fromDeferredApply: true, activationGridCorrection: true });
    mod._fitTerminalWithBaseline(session, 'sess1', {});
    assert.equal(controller.deferred.length, 1);
    assert.deepEqual(sends, [], 'renderer deferral must not send the old grid');
    assert.deepEqual(recomputes, [], 'renderer deferral must not reconcile before fitting');
    mock.timers.tick(550);
    assert.equal(fitCalls.length, 1);
    assert.deepEqual(sends, [{ cols: 80, rows: 24, reason: 'latest', opts: { force: true, _fromDeferredApply: true, activationGridCorrection: true } }]);
    assert.equal(recomputes.length, 1);
    assert.equal(recomputes[0].viewportY, 77);
    assert.equal(recomputes[0].followMode, false);
    assert.equal(controller.deferred.length, 0);
  } finally { mock.timers.reset(); }
});

test('isolated dormant controller legacy-only keyed queue still replaces with the latest callback', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod } = ownerHarness();
    const { controller } = rendererSession(mod);
    const calls = [];
    controller.startNativeComposerLease('owned-fixture', { minMs: 500 });
    controller.deferMutation('terminal-fit', () => calls.push('first'), { key: 'terminal-fit:sess1' });
    controller.deferMutation('terminal-fit', () => calls.push('latest'), { key: 'terminal-fit:sess1' });
    mock.timers.tick(550);
    assert.deepEqual(calls, ['latest']);
  } finally { mock.timers.reset(); }
});

test('isolated dormant controller flush re-enters actual owner refusal gates before fit or send', () => {
  for (const refusal of ['read-only', 'bootstrap', 'input', 'stream']) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      let blocked = false;
      const { mod, sends, recomputes } = ownerHarness({
        _sessionGeometrySnapshot: () => ({ access: blocked && refusal === 'read-only' ? 'read-only' : 'owner' }),
        _terminalInputDisplayHoldActive: () => blocked && refusal === 'input',
        _isAgentTuiSession: () => refusal === 'stream',
        _isSessionStreaming: () => blocked && refusal === 'stream',
      });
      const { session, fitCalls, controller } = rendererSession(mod);
      controller.startNativeComposerLease('owned-fixture', { minMs: 500 });
      mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true });
      blocked = true;
      if (refusal === 'bootstrap') session._terminalBootstrapPending = true;
      if (refusal === 'input') {
        // Re-entry must re-read the current proposal. An optional/equal-grid fit
        // remains held; a measured clipped-row shrink has its separate positive control.
        session.fitAddon.proposeDimensions = () => ({ cols: session.term.cols, rows: session.term.rows });
      }
      mock.timers.tick(550);
      assert.deepEqual(fitCalls, [], refusal);
      assert.deepEqual(sends, [], `${refusal} must not send`);
      assert.deepEqual(recomputes, [], `${refusal} must not reconcile`);
      if (refusal === 'input') assert.ok(session._terminalInputDeferredFitTimer, 'the owner actually deferred, rather than throwing');
    } finally { mock.timers.reset(); }
  }
});

test('quiet and isolated dormant renderer handoffs compose without duplicate fits or sends', () => {
  for (const order of ['quiet-first', 'renderer-first']) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      const { mod, sends } = ownerHarness();
      const { session, fitCalls, controller } = rendererSession(mod);
      if (order === 'quiet-first') {
        session._lastOutputAt = Date.now();
        mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true, resizeReason: order });
        mock.timers.tick(1000);
        controller.startNativeComposerLease('owned-fixture', { minMs: 2000 });
        mock.timers.tick(1025);
      } else {
        controller.startNativeComposerLease('owned-fixture', { minMs: 500 });
        mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true, resizeReason: order });
        mock.timers.tick(250); session._lastOutputAt = Date.now();
        mock.timers.tick(300);
      }
      assert.deepEqual(fitCalls, [], order);
      assert.deepEqual(sends, [], `${order} must not send early`);
      mock.timers.tick(3000);
      assert.equal(fitCalls.length, 1, order);
      assert.equal(sends.length, 1, order);
      assert.equal(sends[0].cols, 80); assert.equal(sends[0].rows, 24);
      assert.equal(controller.deferred.length, 0);
      assert.equal(session._terminalOutputQuietRefitResume, null);
    } finally { mock.timers.reset(); }
  }
});

function ownerAcceptedSession(overrides = {}) {
  const fitCalls = [];
  const session = {
    fitAddon: {
      fit: () => { fitCalls.push(Date.now()); },
      proposeDimensions: () => ({ cols: 80, rows: 24 }),
    },
    term: { cols: 148, rows: 44 },
    _geometryClaimDispositionV2: 'accepted',
    _lastOutputAt: Date.now(),
    ...overrides,
  };
  return { session, fitCalls };
}

test('quiet owner handoff defers old-grid postwork and resumes the latest owner intent', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps, sends, recomputes, scrolls, measurements } = ownerHarness();
    const { session, fitCalls } = ownerAcceptedSession({
      term: {
        cols: 148,
        rows: 44,
        buffer: { active: { viewportY: 12 } },
        scrollToLine: () => {},
      },
      writer: { followMode: true, _userScrollLocked: false },
    });
    session.fitAddon.fit = () => {
      fitCalls.push(Date.now());
      session.term.cols = 80;
      session.term.rows = 24;
      session.term.buffer.active.viewportY = 999;
      session.writer.followMode = true;
      session.writer._userScrollLocked = false;
    };

    mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true, resizeReason: 'first-owner' });
    const firstTimer = session._terminalOutputQuietRefitTimer;
    session.writer.followMode = false;
    session.writer._userScrollLocked = true;
    session.term.buffer.active.viewportY = 77;
    mod._fitTerminalPreservingViewport(session, 'sess1', {
      sendResize: true,
      resizeReason: 'latest-owner',
      force: true,
      _fromDeferredApply: true,
      activationGridCorrection: true,
      recordGeometryMeasurement: false,
    });

    assert.strictEqual(session._terminalOutputQuietRefitTimer, firstTimer, 'latest owner request must not restart the quiet timer');
    assert.deepStrictEqual(sends, [], 'the deferred owner must not send the old grid');
    assert.deepStrictEqual(recomputes, [], 'the deferred owner must not reconcile the old viewport');
    assert.deepStrictEqual(scrolls, [], 'the deferred owner must not restore the old viewport');

    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.strictEqual(fitCalls.length, 1, 'the quiet handoff performs one fit');
    assert.deepStrictEqual(sends, [{
      cols: 80,
      rows: 24,
      reason: 'latest-owner',
      opts: { force: true, _fromDeferredApply: true, activationGridCorrection: true },
    }], 'the resumed owner sends the new grid with its latest options');
    assert.deepStrictEqual(recomputes, [{
      preserve: true,
      viewportY: 77,
      anchor: { row: 7 },
      followMode: false,
      userScrollLocked: true,
    }], 'the resumed owner captures and reconciles fresh viewport intent');
    assert.equal(session.writer.followMode, false, 'the resumed owner restores fresh follow intent after fit mutation');
    assert.equal(session.writer._userScrollLocked, true, 'the resumed owner restores fresh lock intent after fit mutation');
    assert.deepStrictEqual(measurements, [], 'latest recordGeometryMeasurement:false reaches the retried baseline');
  } finally { mock.timers.reset(); }
});

test('new output at the first deadline re-arms the owner handoff without duplicate fit or send', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps, sends } = ownerHarness();
    const { session, fitCalls } = ownerAcceptedSession({
      term: {
        cols: 148,
        rows: 44,
        buffer: { active: { viewportY: 12 } },
        scrollToLine: () => {},
      },
      writer: { followMode: true, _userScrollLocked: false },
    });
    session.fitAddon.fit = () => {
      fitCalls.push(Date.now());
      session.term.cols = 80;
      session.term.rows = 24;
    };

    mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true, resizeReason: 'renewed-output' });
    mock.timers.tick(1000);
    session._lastOutputAt = Date.now();
    mock.timers.tick(1025);
    assert.deepStrictEqual(fitCalls, [], 'fresh output makes the first callback re-arm rather than fit');
    assert.deepStrictEqual(sends, [], 'fresh output must not send before the renewed quiet window');
    assert.ok(session._terminalOutputQuietRefitTimer, 'the same quiet path is re-armed after fresh output');

    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.strictEqual(fitCalls.length, 1, 'only the renewed quiet window fits');
    assert.deepStrictEqual(sends, [{
      cols: 80,
      rows: 24,
      reason: 'renewed-output',
      opts: { force: undefined, _fromDeferredApply: undefined, activationGridCorrection: false },
    }], 'only one new-grid send occurs');
  } finally { mock.timers.reset(); }
});

test('a direct baseline retry cannot erase a pending owner handoff', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps, sends } = ownerHarness();
    const { session, fitCalls } = ownerAcceptedSession({
      term: {
        cols: 148,
        rows: 44,
        buffer: { active: { viewportY: 12 } },
        scrollToLine: () => {},
      },
      writer: { followMode: true, _userScrollLocked: false },
    });
    session.fitAddon.fit = () => {
      fitCalls.push(Date.now());
      session.term.cols = 80;
      session.term.rows = 24;
    };

    mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true, resizeReason: 'owner-wins' });
    const timer = session._terminalOutputQuietRefitTimer;
    mod._fitTerminalWithBaseline(session, 'sess1', {});
    assert.strictEqual(session._terminalOutputQuietRefitTimer, timer, 'the direct retry remains coalesced on the existing timer');
    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.strictEqual(fitCalls.length, 1, 'the owner handoff still fits once');
    assert.deepStrictEqual(sends, [{
      cols: 80,
      rows: 24,
      reason: 'owner-wins',
      opts: { force: undefined, _fromDeferredApply: undefined, activationGridCorrection: false },
    }], 'the owner handoff still owns the new-grid send');
  } finally { mock.timers.reset(); }
});

test('quiet owner re-entry honors a read-only access revocation before fit postwork', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    let access = 'owner';
    const { mod, deps, sends, recomputes } = ownerHarness({
      _sessionGeometrySnapshot: () => ({ access }),
    });
    const { session, fitCalls } = ownerAcceptedSession({
      term: {
        cols: 148,
        rows: 44,
        buffer: { active: { viewportY: 12 } },
        scrollToLine: () => {},
      },
      writer: { followMode: true, _userScrollLocked: false },
    });
    session.fitAddon.fit = () => fitCalls.push(Date.now());

    mod._fitTerminalPreservingViewport(session, 'sess1', { sendResize: true, resizeReason: 'access-revoked' });
    access = 'read-only';
    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);

    assert.deepStrictEqual(fitCalls, [], 'read-only revocation blocks the resumed fit');
    assert.deepStrictEqual(sends, [], 'read-only revocation blocks the resumed resize send');
    assert.deepStrictEqual(recomputes, [], 'read-only revocation blocks viewport reconciliation');
    assert.strictEqual(session._terminalOutputQuietRefitTimer, null, 'timer is detached before owner re-entry');
    assert.strictEqual(session._terminalOutputQuietRefitResume, null, 'callback is detached before owner re-entry');
  } finally { mock.timers.reset(); }
});

test('quiet timer fences and a proceeding baseline release the pending owner callback', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps } = harness({ state: { activeTab: 'some-other-tab' } });
    const { session } = ownerAcceptedSession();
    let resumes = 0;
    mod._fitTerminalWithBaseline(session, 'sess1', { resumeOwnerFitAfterDeferral: () => { resumes += 1; } });
    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.strictEqual(resumes, 0, 'the hidden-session fence must not invoke the owner');
    assert.strictEqual(session._terminalOutputQuietRefitResume, null, 'the hidden-session fence releases the callback');

    deps.state.activeTab = 'sess1';
    session._lastOutputAt = Date.now();
    mod._fitTerminalWithBaseline(session, 'sess1', { resumeOwnerFitAfterDeferral: () => { resumes += 1; } });
    session._lastOutputAt = Date.now() - deps.STREAM_RESIZE_REAL_QUIET_MS - 1;
    mod._fitTerminalWithBaseline(session, 'sess1', {});
    assert.strictEqual(session._terminalOutputQuietRefitTimer, null, 'a proceeding baseline cancels the pending timer');
    assert.strictEqual(session._terminalOutputQuietRefitResume, null, 'a proceeding baseline releases the callback');
    assert.strictEqual(resumes, 0, 'cancelling a retry does not invoke its owner callback');
  } finally { mock.timers.reset(); }
});

test('a fit dropped by the output-quiet guard schedules exactly one deferred retry', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod } = harness();
    const { session } = ownerAcceptedSession();
    mod._fitTerminalWithBaseline(session, 'sess1', {});
    assert.ok(session._terminalOutputQuietRefitTimer !== undefined && session._terminalOutputQuietRefitTimer !== null,
      'a pending retry timer must be armed');
  } finally { mock.timers.reset(); }
});

test('advancing past the quiet window re-enters the fit exactly once', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps } = harness();
    const { session, fitCalls } = ownerAcceptedSession();
    mod._fitTerminalWithBaseline(session, 'sess1', {});
    assert.deepStrictEqual(fitCalls, [], 'must not fit while output is still in flight');
    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.strictEqual(fitCalls.length, 1, 'the retried fit must run exactly once');
    assert.strictEqual(session._terminalOutputQuietRefitTimer, null, 'the fired timer clears itself');
  } finally { mock.timers.reset(); }
});

test('a second call while a retry is pending does not arm a second timer', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps } = harness();
    const { session, fitCalls } = ownerAcceptedSession();
    mod._fitTerminalWithBaseline(session, 'sess1', {});
    const firstTimer = session._terminalOutputQuietRefitTimer;
    mod._fitTerminalWithBaseline(session, 'sess1', {}); // re-drive while still in flight
    assert.strictEqual(session._terminalOutputQuietRefitTimer, firstTimer,
      'the pending retry timer must be coalesced, not replaced');
    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.strictEqual(fitCalls.length, 1, 'only one fit must run from the coalesced retry');
  } finally { mock.timers.reset(); }
});

test('a session no longer visible at fire time does not fit', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps } = harness({ state: { activeTab: 'some-other-tab' } });
    const { session, fitCalls } = ownerAcceptedSession();
    mod._fitTerminalWithBaseline(session, 'sess1', {});
    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.deepStrictEqual(fitCalls, [], 'a no-longer-visible session must not be fit by the retry');
  } finally { mock.timers.reset(); }
});

// A fit must never land inside a bootstrap transaction (same guard `_fitTerminalPreservingViewport`
// enforces at runtime-21.js:207). The deferred retry timer re-enters `_fitTerminalWithBaseline`
// directly, bypassing that guard, so it needs its own bootstrap check at fire time.
test('a session with a pending bootstrap transaction at fire time does not fit', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps } = harness();
    const { session, fitCalls } = ownerAcceptedSession();
    let resumes = 0;
    mod._fitTerminalWithBaseline(session, 'sess1', { resumeOwnerFitAfterDeferral: () => { resumes += 1; } });
    session._terminalBootstrapPending = true; // bootstrap starts while the retry is pending
    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.deepStrictEqual(fitCalls, [], 'a session mid-bootstrap must not be fit by the retry');
    assert.strictEqual(resumes, 0, 'a session mid-bootstrap must not invoke its owner callback');
    assert.strictEqual(session._terminalOutputQuietRefitResume, null, 'the bootstrap fence releases the owner callback');
  } finally { mock.timers.reset(); }
});

test('a session with an active bootstrap grid lease at fire time does not fit', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const { mod, deps } = harness({ _terminalBootstrapGridLeaseActive: () => true });
    const { session, fitCalls } = ownerAcceptedSession();
    let resumes = 0;
    mod._fitTerminalWithBaseline(session, 'sess1', { resumeOwnerFitAfterDeferral: () => { resumes += 1; } });
    mock.timers.tick(deps.STREAM_RESIZE_REAL_QUIET_MS + 50);
    assert.deepStrictEqual(fitCalls, [], 'a session with an active bootstrap grid lease must not be fit by the retry');
    assert.strictEqual(resumes, 0, 'a session with an active bootstrap lease must not invoke its owner callback');
    assert.strictEqual(session._terminalOutputQuietRefitResume, null, 'the bootstrap lease fence releases the owner callback');
  } finally { mock.timers.reset(); }
});
