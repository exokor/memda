'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const { createSessionGeometryRuntime } = require('../public/js/session-geometry-runtime');

const dashboard = readDashboardClientSource(path.join(__dirname, '..'));
// The hot-reuse flush/paint frames go through requestOwnerFrame (core/frame-slot.js).
const FRAME_SLOT_SRC = require('node:fs').readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'frame-slot.js'), 'utf8');

test('hot reuse arms the owned geometry runtime and first measurement queues one correction', () => {
  const runtime = createSessionGeometryRuntime({ socketGeneration: 9 });
  const frames = [];
  const fits = [];
  const session = {
    _id: 's1',
    term: { cols: 80, rows: 24 },
    fitAddon: {},
    writer: null,
    _terminalDimsMeasured: true,
  };
  const context = {
    state: { _socketGeneration: 9, activeTab: 's1' },
    HOT_TERMINAL_SNAPSHOT_BYPASS_MS: 1000,
    Date,
    clearTimeout() {},
    requestAnimationFrame(callback) { frames.push(callback); return frames.length; },
    queueMicrotask(callback) { callback(); },
    _sessionGeometryRuntimeFor: () => runtime,
    _sessionGeometrySnapshot: () => runtime.snapshot(),
    _deferTerminalMutationForRenderController: () => false,
    _terminalLocalFitProposal: () => ({ cols: 100, rows: 30 }),
    _dismissLoadingOverlay() {},
    _terminalUserScrollHoldActive: () => true,
    _repaintCauseTaxonomyEnabled: () => true,
    _flushTerminalWriterQueue() {},
    _markClientUiRefreshOutputSuppression() {},
    _fitTerminalPreservingViewport(_session, _id, options) { fits.push(options); },
    _activationRendererSwapPending: () => false,
    _activationRendererSwapCause: () => '',
    _repaintTerminalViewport() {},
    _shouldSkipCodexHotActivationFollow: () => true,
    _maybeEnsureScrolledToBottom() {},
    isSessionVisibleInSplit: () => false,
    _alignXtermHelperTextareaToViewport() {},
    _terminalRenderLedger: () => null,
    _maybeMarkTerminalViewReady() {},
    focusTerminalIfSafe() {},
    _terminalRenderCheckFullyRendered() {},
    _sessionViewState: () => null,
    _terminalReadOnlyActivationProjection: () => false,
    _terminalRecentUserInputActive: () => false,
    _terminalGeometryInputLeaseCurrent: () => true,
    _isSessionStreaming: () => false,
    _terminalGeometryOutputInFlight: () => false,
    _noteTerminalFitOwed() {},
    _terminalFitOwedHoldExpired: () => false,
    _syncTerminalInputOwnership() {},
    _resumeStateForSession: () => null,
    _armGridCorrectionPreparingTtl() {},
    _cancelGridCorrectionPreparingTtl() {},
  };
  vm.runInNewContext([
    FRAME_SLOT_SRC,
    extractFunctionSource(dashboard, '_reuseHotTerminalOnActivation', { kind: 'function' }).text,
    extractFunctionSource(dashboard, '_markTerminalDimsMeasured', { kind: 'function' }).text,
    extractFunctionSource(dashboard, '_queueTerminalActivationGridCorrection', { kind: 'function' }).text,
    'this.reuse = _reuseHotTerminalOnActivation;',
    'this.markMeasured = _markTerminalDimsMeasured;',
  ].join('\n'), context);

  context.reuse(session, 's1', {});
  assert.equal(runtime.snapshot().correctionFence, 9);
  assert.equal(session._terminalGeometryCorrectionTarget.cols, 100);
  assert.equal(session._terminalGeometryCorrectionTarget.rows, 30);

  session._terminalDimsMeasured = false;
  context.markMeasured(session, 's1', 'fit');
  assert.equal(session._terminalGeometryCorrectionQueued, true);
  frames.at(-1)();
  assert.equal(session._terminalGeometryCorrectionQueued, false);
  const corrections = fits.filter((options) => options.activationGridCorrection === true);
  assert.equal(corrections.length, 1);
});
