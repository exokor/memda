'use strict';

// The report-only `grid-exceeds-pane` invariant and
// the read-only cell-metric probe. Nothing here may resize, fit, send, or write scrollLeft.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const source = readDashboardClientSource(path.join(__dirname, '..'));
// 0 is the "not armed" sentinel, so test clocks start at a realistic epoch-like base.
const T0 = 1_000_000;
const fnSource = name => extractFunctionSource(source, name).text;
const frameSlotSource = require('node:fs').readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', 'frame-slot.js'), 'utf8');

function harness({ cols = 120, proposalCols = 100, scrollLeft = 0, streaming = false, access = 'owner', visible = true } = {}) {
  const calls = [];
  const beacons = [];
  const xterm = { get scrollLeft() { return h.scrollLeft; }, set scrollLeft(v) { calls.push('write-scrollLeft'); } };
  const h = { scrollLeft, cols, proposalCols, streaming, access, visible, beacons, calls };
  const s = {
    term: { get cols() { return h.cols; } },
    fitAddon: {},
    container: { querySelector: () => xterm },
    _rendererMode: 'canvas',
  };
  const spy = name => () => { calls.push(name); };
  const ctx = vm.createContext({
    state: { get activeTab() { return h.visible ? 's1' : 'other'; } },
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ access: h.access }),
    _terminalLocalFitProposal: () => (h.proposalCols ? { cols: h.proposalCols, rows: 30 } : null),
    _isSessionStreaming: () => h.streaming,
    _recordTerminalGridClientDiagnostic: (_s, id, event, details) => { beacons.push({ id, event, details }); return true; },
    _terminalCellMetricKey: () => '7.5x18',
    _isAgentTuiSession: () => false,
    send: spy('send'), _fitTerminalWithBaseline: spy('fit'), _fitTerminalPreservingViewport: spy('fit'),
    _fitTerminalLocal: spy('fit'), _sendTerminalResizeIfChanged: spy('resize'),
  });
  vm.runInContext(fnSource('_terminalFitTargetCols') + '\n' + fnSource('_reportGridExceedsPane'), ctx);
  s.fitAddon.fit = spy('fit'); s.fitAddon.proposeDimensions = () => null;
  s.term.resize = spy('resize');
  return { h, s, run: t => ctx._reportGridExceedsPane(s, "s1", T0 + t) };
}

test('wider-than-pane grid beacons exactly once after 10 s, then stays quiet', () => {
  const { h, s, run } = harness();
  assert.equal(run(0), true);
  assert.equal(run(9999), true);
  assert.equal(h.beacons.length, 0);
  assert.equal(run(10000), false);
  assert.equal(h.beacons.length, 1);
  assert.equal(h.beacons[0].event, 'grid-exceeds-pane');
  const d = h.beacons[0].details;
  assert.equal(d.termCols - d.proposalCols, 20);
  assert.equal(d.cellMetric, '7.5x18');
  assert.equal(d.sinceMs, 10000);
  assert.equal(d.renderer, 'canvas');
  assert.equal(run(12000), false);
  assert.equal(h.beacons.length, 1);
  assert.equal(s._gridExceedsPaneReported, true);
  h.cols = 100;
  assert.equal(run(13000), false);
  assert.equal(s._gridExceedsPaneSince, 0);
  assert.equal(s._gridExceedsPaneReported, false);
  assert.deepEqual(h.calls, []);
});

test('grid equal to the pane does not arm or beacon', () => {
  const { h, run } = harness({ cols: 100 });
  assert.equal(run(0), false);
  assert.equal(run(20000), false);
  assert.equal(h.beacons.length, 0);
});

test('read-only viewers, streaming sessions, hidden tabs and owed fits are exempt', () => {
  for (const opts of [{ access: 'read-only' }, { streaming: true }, { visible: false }]) {
    const { h, run } = harness(opts);
    assert.equal(run(0), false);
    assert.equal(run(20000), false);
    assert.equal(h.beacons.length, 0);
  }
  const owed = harness();
  owed.s._terminalFitOwed = true;
  assert.equal(owed.run(0), false);
  assert.equal(owed.run(20000), false);
  assert.equal(owed.h.beacons.length, 0);
});

test('a sideways-scrolled pane beacons at 10 s even when the grid equals the proposal', () => {
  const { h, run } = harness({ cols: 100, scrollLeft: 14 });
  assert.equal(run(0), true);
  assert.equal(h.beacons.length, 0);
  assert.equal(run(10000), false);
  assert.equal(h.beacons.length, 1);
  assert.equal(h.beacons[0].details.scrollLeft, 14);
  assert.equal(h.beacons[0].details.termCols, h.beacons[0].details.proposalCols);
  assert.deepEqual(h.calls, [], 'never resizes, fits, sends, or writes scrollLeft');
});

test('a missing session is a no-op', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fnSource('_terminalFitTargetCols') + '\n' + fnSource('_reportGridExceedsPane'), ctx);
  assert.equal(ctx._reportGridExceedsPane(null, 's1', 0), false);
});

test('_terminalCellMetricKey reads the css cell size and degrades to empty', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fnSource('_terminalCellMetricKey'), ctx);
  const withCell = (width, height) => ({ term: { _core: { _renderService: { dimensions: { css: { cell: { width, height } } } } } } });
  assert.equal(ctx._terminalCellMetricKey(withCell(7.5, 18)), '7.5x18');
  assert.equal(ctx._terminalCellMetricKey(withCell(0, 18)), '');
  assert.equal(ctx._terminalCellMetricKey({ term: {} }), '');
  assert.equal(ctx._terminalCellMetricKey(null), '');
});

// The terminal pane cannot be scrolled sideways.
const fs = require('node:fs');
const { maskStringsAndComments } = require('./helpers/source-slice');

function listJs(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'vendor' ? [] : listJs(p);
    return e.name.endsWith('.js') ? [p] : [];
  });
}

test('nothing focuses the xterm hidden textarea without preventScroll', () => {
  const re = /\.textarea\??\.focus\(\s*\)/;
  assert.ok(!re.test(maskStringsAndComments(source)), 'dashboard client source');
  for (const file of listJs(path.join(__dirname, '..', 'public', 'js'))) {
    assert.ok(!re.test(maskStringsAndComments(fs.readFileSync(file, 'utf8'))), file);
  }
});

test('.term-container .xterm clips instead of hiding overflow', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
  const rule = css.match(/\.term-container \.xterm \{([^}]*)\}/);
  assert.ok(rule, 'rule present');
  assert.match(rule[1], /overflow:\s*clip\b/);
  assert.doesNotMatch(rule[1], /overflow-x:\s*hidden/);
  assert.doesNotMatch(rule[1], /overflow-y:\s*hidden/);
});

test('warm-surface focus calls term.focus(), never textarea.focus()', () => {
  let config;
  const ctx = vm.createContext({
    _sessionSurfaceRuntime: null, _afterWarmSessionSelectionPaint() {}, _releaseWarmTerminalRenderer() {}, setPaneVisible() {},
    window: { CtmSessionSurfaceRuntime: { createSessionSurfaceRuntime: c => { config = c; return {}; } } },
  });
  vm.runInContext(fnSource('_getSessionSurfaceRuntime') + '\n' + fnSource('_historyReaderClaimsFocus'), ctx); // reader-focus-owner: no reader -> false
  ctx._getSessionSurfaceRuntime();
  const calls = [];
  config.focus({ term: { focus: () => calls.push('term'), textarea: { focus: () => calls.push('textarea') } } });
  assert.deepEqual(calls, ['term']);
  assert.doesNotThrow(() => config.focus({ term: { focus() { throw new Error('disposed'); } } }));
});

// One cell metric across renderers. The funnel, the pane refit and the baseline ledger.
function refitHarness({ cols = 120, proposalCols = 100, access = 'owner', visible = true, bootstrapPending = false } = {}) {
  const fits = [];
  const timers = [];
  const h = { cols, proposalCols, access, visible, bootstrapPending, fits, key: '7.5x18', frames: [], beacons: [] };
  const s = { _id: 's1', term: { get cols() { return h.cols; }, rows: 30 }, fitAddon: {} };
  Object.defineProperty(s, '_terminalBootstrapPending', { get: () => h.bootstrapPending, set() {}, enumerable: true });
  const ctx = vm.createContext({
    state: { get activeTab() { return h.visible ? 's1' : 'other'; } },
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ access: h.access }),
    _terminalLocalFitProposal: () => (h.proposalCols ? { cols: h.proposalCols, rows: 30 } : null),
    _fitTerminalPreservingViewport: (_s, id, opts) => { fits.push({ id, opts }); },
    _terminalCellMetricKey: () => h.key,
    _recordTerminalGridClientDiagnostic: (_s, id, event, details) => { h.beacons.push({ id, event, details }); return true; },
    window: { XtermCtmPatches: { cellMetricPatchStatus: () => ({ installed: true, aligned: 1, failed: 0 }) } },
    requestAnimationFrame: fn => h.frames.push(fn),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: id => { if (id && timers[id - 1]) timers[id - 1].fn = null; },
  });
  vm.runInContext('var _cellMetricPatchBeaconSent = false;', ctx); // module-level flag the slice does not carry
  vm.runInContext(frameSlotSource, ctx); // The fit request goes through requestOwnerFrame (core/frame-slot.js)
  vm.runInContext(fnSource('_scheduleTerminalPaneRefit'), ctx);
  vm.runInContext(fnSource('_requestFitIfCellMetricChanged'), ctx);
  const flushFrames = () => { while (h.frames.length) h.frames.shift()(); };
  const fireTimers = () => { for (const t of timers.splice(0)) if (t.fn) t.fn(); };
  const refits = () => timers.filter(t => t.fn);
  return { h, s, ctx, timers, flushFrames, fireTimers, refits };
}

test('a metric key change on a visible terminal schedules exactly one pane refit', () => {
  const { h, s, ctx, flushFrames, refits } = refitHarness();
  ctx._requestFitIfCellMetricChanged(s);
  flushFrames();
  assert.equal(refits().length, 0, 'first observation is a baseline');
  assert.equal(s._terminalCellMetricLastKey, '7.5x18');
  ctx._requestFitIfCellMetricChanged(s);
  flushFrames();
  assert.equal(refits().length, 0, 'unchanged key schedules nothing');
  h.key = '7x18';
  ctx._requestFitIfCellMetricChanged(s);
  flushFrames();
  assert.equal(refits().length, 1);
  assert.equal(refits()[0].ms, 180);
  assert.equal(s._terminalCellMetricLastKey, '7x18');
});

test('a hidden terminal records the new key but schedules no refit', () => {
  const { h, s, ctx, flushFrames, refits } = refitHarness();
  ctx._requestFitIfCellMetricChanged(s);
  flushFrames();
  h.visible = false;
  h.key = '7x18';
  ctx._requestFitIfCellMetricChanged(s);
  flushFrames();
  assert.equal(refits().length, 0);
  assert.equal(s._terminalCellMetricLastKey, '7x18');
});

test('the one-time patch-unavailable beacon fires only when the patch did not install', () => {
  const ok = refitHarness();
  ok.ctx._requestFitIfCellMetricChanged(ok.s);
  assert.equal(ok.h.beacons.length, 0);
  const bad = refitHarness();
  bad.ctx.window.XtermCtmPatches.cellMetricPatchStatus = () => ({ installed: true, aligned: 0, failed: 2 });
  bad.ctx._requestFitIfCellMetricChanged(bad.s);
  bad.ctx._requestFitIfCellMetricChanged(bad.s);
  assert.equal(bad.h.beacons.length, 1);
  assert.equal(bad.h.beacons[0].event, 'cell-metric-patch-unavailable');
  assert.equal(bad.h.beacons[0].details.failed, 2);
});

test('_scheduleTerminalPaneRefit: refits through the guarded path when the grid differs, coalescing calls', () => {
  const { h, s, ctx, fireTimers } = refitHarness();
  ctx._scheduleTerminalPaneRefit(s, 's1', 'cell-metric-changed');
  ctx._scheduleTerminalPaneRefit(s, 's1', 'cell-metric-changed');
  fireTimers();
  assert.equal(h.fits.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.fits[0])), { id: 's1', opts: { sendResize: true, resizeReason: 'cell-metric-changed' } });
  ctx._scheduleTerminalPaneRefit(s, 's1');
  fireTimers();
  assert.equal(h.fits[1].opts.resizeReason, 'pane-refit');
});

test('_scheduleTerminalPaneRefit: re-arms while the bootstrap is pending, then fits once it clears', () => {
  const { h, s, ctx, timers, fireTimers } = refitHarness({ bootstrapPending: true });
  ctx._scheduleTerminalPaneRefit(s, 's1', 'cell-metric-changed');
  fireTimers();
  assert.equal(h.fits.length, 0);
  assert.equal(timers.filter(t => t.fn).length, 1, 're-armed');
  h.bootstrapPending = false;
  fireTimers();
  assert.equal(h.fits.length, 1);
  assert.equal(h.fits[0].opts.resizeReason, 'cell-metric-changed');
});

test('_scheduleTerminalPaneRefit: no-op when the pane already fits, hidden, read-only or no proposal', () => {
  const cases = [{ cols: 100 }, { visible: false }, { access: 'read-only' }, { proposalCols: 0 }];
  for (const opts of cases) {
    const { h, s, ctx, fireTimers } = refitHarness(opts);
    ctx._scheduleTerminalPaneRefit(s, 's1', 'x');
    fireTimers();
    assert.equal(h.fits.length, 0, JSON.stringify(opts));
  }
});

test('steward holder dispose of the current addon marks (LRU eviction); a superseded addon does not', () => {
  const { createWebglSteward } = require('../public/js/webgl-steward');
  const runtime02 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-02.js'), 'utf8');
  const marks = [];
  const steward = createWebglSteward({ budget: 1 });
  const mk = () => ({ dispose() {} });
  const sessions = { a: { _id: 'a', _loadWebgl: mk, _rendererMode: 'webgl' }, b: { _id: 'b', _loadWebgl: mk, _rendererMode: 'webgl' } };
  const ctx = vm.createContext({
    state: { activeTab: 'a' }, _terminalWebglSteward: steward, _canUseHardwareTerminalWebgl: () => true,
    _markTerminalRendererChanged: (s, reason) => { marks.push({ id: s._id, reason }); },
    clearTimeout() {},
  });
  vm.runInContext(fnSource('_disposeTerminalWebgl') + '\n' + extractFunctionSource(runtime02, '_ensureTerminalWebgl', { kind: 'function' }).text, ctx);
  assert.equal(ctx._ensureTerminalWebgl(sessions.a, 'visibility'), true);
  marks.length = 0;
  // LRU eviction: b takes the single slot, evicting a (still a's current addon).
  ctx.state.activeTab = 'b';
  assert.equal(ctx._ensureTerminalWebgl(sessions.b, 'visibility'), true);
  assert.deepEqual(marks.filter(m => m.id === 'a'), [{ id: 'a', reason: 'renderer-canvas:steward-dispose' }]);
  assert.equal(sessions.a._webglAddon, null);
  // A superseded addon (session already holds a different one) does not mark.
  marks.length = 0;
  const stale = sessions.b._webglAddon;
  sessions.b._webglAddon = { replaced: true };
  steward.release('b');
  assert.notEqual(stale, sessions.b._webglAddon);
  assert.deepEqual(marks.filter(m => m.reason === 'renderer-canvas:steward-dispose'), []);
});

function baselineHarness({ cols, baselineCols, width = 800, refuses = false }) {
  const beacons = [];
  const resizes = [];
  const term = {
    cols,
    rows: 24,
    options: {},
    // The real chokepoint (public/index.html, the `c < cur` branch) pins COLS for an agent TUI: a
    // NARROWER request is refused (the client keeps its own cols, recording the owed narrow) while
    // the requested rows pass through. `refuses` selects that pin; the default is a plain resize.
    resize(c, r) {
      resizes.push(c);
      term.cols = refuses && Number(c) < Number(term.cols) ? term.cols : Number(c);
      term.rows = Number(r);
    },
  };
  const s = {
    term,
    container: { querySelector: () => ({ getBoundingClientRect: () => ({ width }) }) },
  };
  const ctx = vm.createContext({
    state: { _terminalFitBaselines: [{ width, fontKey: '||||', cols: baselineCols, at: 1 }] },
    COL_OSCILLATION_TOLERANCE: 2,
    _runTerminalMutation: (_s, _l, fn) => fn(),
    _terminalCellMetricKey: () => '',
    send: m => beacons.push(m),
  });
  for (const name of ['_terminalFitFontKey', '_terminalFitContainerWidth', '_findTerminalFitBaseline',
    '_recordTerminalFitBaseline', '_recordTerminalGridClientDiagnostic', '_normalizeTerminalColsToFitBaseline']) {
    vm.runInContext(fnSource(name), ctx);
  }
  return { ctx, s, beacons, resizes, baseline: ctx.state._terminalFitBaselines[0] };
}

test('the baseline snap never raises cols above the proposal', () => {
  const h = baselineHarness({ cols: 99, baselineCols: 101 });
  assert.equal(h.ctx._normalizeTerminalColsToFitBaseline(h.s, 's1', { cols: 99, rows: 24 }), false);
  assert.deepEqual(h.resizes, []);
  assert.equal(h.baseline.cols, 99, 'stale wider baseline is adopted down');
  assert.equal(h.beacons.filter(b => b.event === 'fit-baseline-adopted').length, 1);
});

test('a baseline within tolerance and not above the proposal still snaps', () => {
  const h = baselineHarness({ cols: 99, baselineCols: 100 });
  assert.equal(h.ctx._normalizeTerminalColsToFitBaseline(h.s, 's1', { cols: 100, rows: 24 }), true);
  assert.deepEqual(h.resizes, [100]);
  const legacy = baselineHarness({ cols: 99, baselineCols: 101 });
  assert.equal(legacy.ctx._normalizeTerminalColsToFitBaseline(legacy.s, 's1'), true, 'no proposal keeps the old snap');
});

// "Claim only what happened". The snap resizes onto the remembered col count and then trusted that the write
// landed. The cols pin can REFUSE it (a narrowing), and the function still returned true, refreshed
// baseline.width/at and stamped _fitBaselineCorrected* -- a correction that never happened, pointing
// every later fit at a grid this client never held.
test('a snap the cols pin refuses is not a correction -- the baseline stays untouched', () => {
  // term holds 101 cols, the remembered baseline is 100 (delta 1, inside tolerance) => snap DOWN
  // onto 100, which the pin refuses (never narrower).
  const h = baselineHarness({ cols: 101, baselineCols: 100, refuses: true });
  assert.equal(h.ctx._normalizeTerminalColsToFitBaseline(h.s, 's1'), false);
  assert.deepEqual(h.resizes, [100], 'the snap was attempted');
  assert.equal(h.s.term.cols, 101, 'the pin refused: xterm still holds its own cols');
  assert.equal(h.s.term.rows, 24, 'the rows half is unaffected by a cols refusal');
  assert.equal(h.s._fitBaselineCorrectedAt, undefined, 'a refused snap must not claim a correction');
  assert.equal(h.s._fitBaselineCorrectedFrom, undefined);
  assert.equal(h.s._fitBaselineCorrectedTo, undefined);
  assert.equal(h.baseline.cols, 100);
  assert.equal(h.baseline.at, 1, 'a refused snap must not refresh the baseline timestamp');
  assert.deepEqual(h.beacons, [], 'and must not beacon a correction');
});

// An owed fit has one record and a bounded hold.
function owedHarness({ cols = 120, proposalCols = 100, rows = 30, proposalRows = 30, streaming = false, agent = false, fitPane = true, pin = false,
  visible = true, output = false, access = 'owner' } = {}) {
  const h = {
    now: 5_000_000, cols, proposalCols, rows, proposalRows, streaming, agent, fitPane, pin, visible, output, access, fitCols: proposalCols,
    beacons: [], deferred: [], quietRefits: [], fits: 0, normalized: 0, measured: [], settledCalls: 0,
  };
  const s = {
    _id: 's1', fitAddon: {}, container: { querySelector: () => null },
    get _working() { return !!h.streaming && !h.frameHoldOnly; },
    term: { get cols() { return h.cols; }, get rows() { return h.rows; }, set rows(v) { h.rows = v; } },
  };
  s.fitAddon.proposeDimensions = () => ({ cols: h.proposalCols, rows: h.proposalRows });
  s.fitAddon.fit = () => { h.fits += 1; h.cols = h.fitCols; };
  const ctx = vm.createContext({
    Date: { now: () => h.now },
    state: { get activeTab() { return h.visible ? 's1' : 'other'; } },
    CTM_AGENT_MIN_FIT_COLS: 20,
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ access: h.access }),
    _terminalLocalFitProposal: () => (h.proposalCols ? { cols: h.proposalCols, rows: h.proposalRows } : null),
    _isSessionStreaming: () => h.streaming,
    _isAgentTuiSession: () => h.agent,
    _fitAgentPaneEnabled: () => h.fitPane,
    _pinAgentGridWidthEnabled: () => h.pin,
    _terminalCellMetricKey: () => '7.5x18',
    _recordTerminalGridClientDiagnostic: (_s, id, event, details) => { h.beacons.push({ id, event, details }); return true; },
    _deferResizeDuringStream: (_s, id, reason, dims) => { h.deferred.push({ id, reason, dims }); },
    _terminalGeometryOutputInFlight: () => h.output,
    _scheduleOutputQuietRefit: () => { h.quietRefits.push(1); },
    _codexNativeComposerLayoutHoldActive: () => false,
    _codexNativeDraftClearedViewportHoldActive: () => false,
    _deferTerminalMutationForRenderController: () => false,
    _normalizeTerminalColsToFitBaseline: () => { h.normalized += 1; },
    _markTerminalLayoutChanged() {},
    _markTerminalDimsMeasured: (_s, _id, reason) => { h.measured.push(reason); },
    _recordTerminalFitMeasurement() {},
    _reportGridExceedsPane: () => false,
    _ensureReadinessHonestyMonitor() {},
    clearTimeout() {},
    TERMINAL_FIT_OWED_IDLE_MAX_HOLD_MS: undefined,
  });
  const names = ['_terminalFitTargetCols', '_terminalFitTargetRows', '_terminalFitOwedTurnStreaming', '_noteTerminalFitOwed', '_terminalFitOwedHoldExpired', '_settleTerminalFitOwed',
    '_noteAgentGridNarrowRefused', '_terminalFitOwedDetail', '_fitTerminalWithBaseline'];
  vm.runInContext('var TERMINAL_FIT_OWED_IDLE_MAX_HOLD_MS = 5000;\n' + names.map(fnSource).join('\n'), ctx);
  return { h, s, ctx };
}

test('_terminalFitTargetCols: shell, agent fit-the-pane above and below the floor, legacy pin', () => {
  const shell = owedHarness();
  assert.equal(shell.ctx._terminalFitTargetCols(shell.s, { cols: 100 }), 100);
  assert.equal(shell.ctx._terminalFitTargetCols(shell.s, { cols: 140 }), 140);
  const agent = owedHarness({ agent: true });
  assert.equal(agent.ctx._terminalFitTargetCols(agent.s, { cols: 100 }), 100);
  assert.equal(agent.ctx._terminalFitTargetCols(agent.s, { cols: 10 }), 20, 'narrows no further than the floor');
  agent.h.cols = 15;
  assert.equal(agent.ctx._terminalFitTargetCols(agent.s, { cols: 10 }), 15, 'never widens a grid already under the floor');
  const pinned = owedHarness({ agent: true, fitPane: false, pin: true });
  assert.equal(pinned.ctx._terminalFitTargetCols(pinned.s, { cols: 100 }), 120, 'legacy pin never narrows');
  assert.equal(pinned.ctx._terminalFitTargetCols(pinned.s, { cols: 150 }), 150);
});

test('a refused narrow records a pin-clamped debt and queues the stream-resize poll when visible', () => {
  const { h, s, ctx } = owedHarness({ agent: true, streaming: true });
  ctx._noteAgentGridNarrowRefused(s, 's1', 100);
  assert.equal(s._terminalFitOwed.cause, 'pin-clamped');
  assert.equal(s._terminalFitOwed.streamingAt, h.now);
  assert.deepEqual(h.beacons.map(b => b.event), ['fit-owed']);
  assert.equal(h.beacons[0].details.cause, 'pin-clamped');
  assert.equal(h.deferred.length, 1);
  assert.equal(h.deferred[0].reason, 'agent-narrow-refused');
  assert.deepEqual(JSON.parse(JSON.stringify(h.deferred[0].dims)), { cols: 120, rows: 30 });
  ctx._noteAgentGridNarrowRefused(s, 's1', 100);
  assert.equal(h.beacons.length, 1, 'the record is created once');
});

test('a refusal on a hidden terminal records the debt but queues nothing', () => {
  const { h, s, ctx } = owedHarness({ agent: true, streaming: true, visible: false });
  ctx._noteAgentGridNarrowRefused(s, 's1', 100);
  assert.ok(s._terminalFitOwed);
  assert.deepEqual(h.deferred, []);
});

test('a debt is only recorded when the grid differs from the target', () => {
  const { s, ctx } = owedHarness({ cols: 100, proposalCols: 100 });
  assert.equal(ctx._noteTerminalFitOwed(s, 's1', 'stream-deferred', null), null);
  assert.equal(s._terminalFitOwed, undefined);
  const floor = owedHarness({ agent: true, cols: 20, proposalCols: 10 });
  assert.equal(floor.ctx._noteTerminalFitOwed(floor.s, 's1', 'pin-clamped', null), null, 'already at the floor target');
});

test('the idle hold is 5 s measured from the last streaming stamp, refreshed while streaming', () => {
  const { h, s, ctx } = owedHarness({ streaming: true });
  ctx._noteTerminalFitOwed(s, 's1', 'stream-deferred', null);
  assert.equal(ctx._terminalFitOwedHoldExpired(s, h.now + 60000), false, 'false while streaming');
  h.now += 30000;
  ctx._noteTerminalFitOwed(s, 's1', 'stream-deferred', null);
  assert.equal(s._terminalFitOwed.streamingAt, h.now, 'a repeat note refreshes the stamp');
  h.now += 10000;
  assert.equal(ctx._terminalFitOwedHoldExpired(s), false);
  assert.equal(s._terminalFitOwed.streamingAt, h.now, 'the expiry check refreshes the stamp too');
  const last = h.now;
  h.streaming = false;
  assert.equal(ctx._terminalFitOwedHoldExpired(s, last + 4999), false);
  assert.equal(ctx._terminalFitOwedHoldExpired(s, last + 5000), true);
  assert.equal(ctx._terminalFitOwedHoldExpired({}, last + 9999), false, 'no record, nothing to expire');
});

test('repaint-frame hold alone does not restart the idle bound; it runs from the end of the turn', () => {
  const { h, s, ctx } = owedHarness({ streaming: true });
  ctx._noteTerminalFitOwed(s, 's1', 'stream-deferred', null);
  const turnEnd = h.now;
  h.frameHoldOnly = true; // _working false, _isSessionStreaming still true via the frame hold
  h.now += 2000;
  assert.equal(ctx._terminalFitOwedHoldExpired(s), false, 'held while the frame hold streams');
  assert.equal(s._terminalFitOwed.streamingAt, turnEnd, 'frame hold does not refresh the stamp');
  ctx._noteTerminalFitOwed(s, 's1', 'stream-deferred', null);
  assert.equal(s._terminalFitOwed.streamingAt, turnEnd);
  h.streaming = false; // frame hold lapsed
  assert.equal(ctx._terminalFitOwedHoldExpired(s, turnEnd + 5000), true, '5 s after the turn ended');
});

test('an expiry check settles a debt the pane no longer owes', () => {
  const { h, s, ctx } = owedHarness();
  ctx._noteTerminalFitOwed(s, 's1', 'stream-deferred', null);
  h.proposalCols = 120;
  assert.equal(ctx._terminalFitOwedHoldExpired(s, h.now + 60000), false);
  assert.equal(s._terminalFitOwed, null);
  assert.deepEqual(h.beacons.map(b => b.event), ['fit-owed', 'fit-owed-settled']);
});

test('the output-quiet guard defers and records while the hold is live, and steps aside once it expires', () => {
  const live = owedHarness({ output: true });
  live.s._geometryClaimDispositionV2 = 'accepted';
  assert.equal(live.ctx._fitTerminalWithBaseline(live.s, 's1', {}), 'fit-deferred');
  assert.equal(live.s._terminalFitOwed.cause, 'output-quiet-guard');
  assert.equal(live.h.quietRefits.length, 1);
  assert.equal(live.h.fits, 0);
  live.h.now += 5000;
  assert.equal(live.ctx._fitTerminalWithBaseline(live.s, 's1', {}), undefined, 'the bound elapsed: the fit runs');
  assert.equal(live.h.fits, 1);
  assert.equal(live.h.quietRefits.length, 1);
});

test('a row-only fit held by continuing output keeps a debt until both dimensions settle', () => {
  for (const rows of [24, 44]) {
    const { h, s, ctx } = owedHarness({ cols: 100, proposalCols: 100, output: true });
    s.term.rows = rows;
    s._geometryClaimDispositionV2 = 'accepted';
    const fit = s.fitAddon.fit;
    s.fitAddon.fit = () => { fit(); s.term.rows = 30; };
    assert.equal(ctx._fitTerminalWithBaseline(s, 's1', {}), 'fit-deferred');
    assert.ok(s._terminalFitOwed, 'an unequal row count must retain the held fit');
    assert.equal(ctx._settleTerminalFitOwed(s, 's1', { cols: 100, rows: 30 }), false,
      'equal columns do not settle unequal rows');
    h.now += 5000; // advance the existing policy clock, never a real performance budget
    assert.equal(ctx._fitTerminalWithBaseline(s, 's1', {}), undefined);
    assert.equal(h.fits, 1);
    assert.equal(s.term.rows, 30);
    assert.equal(s._terminalFitOwed, null);
  }
});

test('a row-only debt is recorded on either axis, shrinks as well as grows, and settles only on a full pair', () => {
  // Growth: cols already at target, rows short of it. The debt exists for the ROW half.
  const grow = owedHarness({ cols: 100, proposalCols: 100, rows: 24, proposalRows: 44, output: true });
  grow.s._geometryClaimDispositionV2 = 'accepted';
  assert.equal(grow.ctx._fitTerminalWithBaseline(grow.s, 's1', {}), 'fit-deferred');
  const grown = grow.ctx._noteTerminalFitOwed(grow.s, 's1', 'output-quiet-guard', null);
  assert.ok(grown, 'rows 24 -> 44 with equal columns records a debt');
  assert.equal(grow.s._terminalFitOwed, grown, 'the idempotent record is reused, not recreated');

  // Shrink: rows long of the target, cols equal. Same axis, opposite direction.
  const shrink = owedHarness({ cols: 100, proposalCols: 100, rows: 44, proposalRows: 24 });
  assert.ok(shrink.ctx._noteTerminalFitOwed(shrink.s, 's1', 'stream-deferred', null),
    'rows 44 -> 24 with equal columns records a debt');

  // Partial pair settlement: columns reached the target, rows have not -- the debt survives,
  // and the poll/expiry path cannot quietly drop the stale-row half.
  const partial = owedHarness({ cols: 100, proposalCols: 100, rows: 24, proposalRows: 30 });
  partial.ctx._noteTerminalFitOwed(partial.s, 's1', 'stream-deferred', null);
  assert.ok(partial.s._terminalFitOwed);
  assert.equal(partial.ctx._settleTerminalFitOwed(partial.s, 's1', { cols: 100, rows: 30 }), false,
    'equal columns do not settle unequal rows');
  assert.ok(partial.s._terminalFitOwed, 'the record is retained through a column-only match');
  assert.equal(partial.ctx._terminalFitOwedHoldExpired(partial.s, partial.h.now + 60000), true,
    'the idle hold still runs out (and stamps) for a stale-row debt');
  assert.ok(partial.s._terminalFitOwed, 'but the column-only match never clears the record');
  partial.h.rows = 30; // the row half finally lands
  assert.equal(partial.ctx._settleTerminalFitOwed(partial.s, 's1', { cols: 100, rows: 30 }), true,
    'both axes at target settles');
  assert.equal(partial.s._terminalFitOwed, null);

  // Invalid / omitted rows fall back to the CURRENT rows: a column-only debt is still a debt,
  // but a row-less proposal can never manufacture one on its own.
  for (const proposalRows of [undefined, null, NaN, 0, -5]) {
    const fallback = owedHarness({ cols: 120, proposalCols: 100, rows: 30, proposalRows });
    assert.ok(fallback.ctx._noteTerminalFitOwed(fallback.s, 's1', 'stream-deferred', null),
      `cols differ, rows fall back to current (${String(proposalRows)})`);
    const settled = owedHarness({ cols: 100, proposalCols: 100, rows: 30, proposalRows });
    assert.equal(settled.ctx._noteTerminalFitOwed(settled.s, 's1', 'stream-deferred', null), null,
      `equal cols and a fallback row target record nothing (${String(proposalRows)})`);
    assert.equal(settled.s._terminalFitOwed, undefined);
  }
});

test('a pinned agent width keeps its column floor while the row half still earns a debt', () => {
  // The legacy pin never narrows: a 100-col proposal against a 120-col grid targets 120 cols,
  // so columns contribute no debt -- but the row axis is independent policy and still does.
  const pinned = owedHarness({ agent: true, fitPane: false, pin: true, cols: 120, proposalCols: 100, rows: 30, proposalRows: 44 });
  assert.equal(pinned.ctx._terminalFitTargetCols(pinned.s, { cols: 100, rows: 44 }), 120, 'the pin still never narrows');
  assert.ok(pinned.ctx._noteTerminalFitOwed(pinned.s, 's1', 'stream-deferred', { cols: 100, rows: 44 }),
    'pinned columns still owe the row growth');
  assert.equal(pinned.ctx._settleTerminalFitOwed(pinned.s, 's1', { cols: 100, rows: 44 }), false,
    'a pinned grid has not reached the row target');
  pinned.h.rows = 44;
  assert.equal(pinned.ctx._settleTerminalFitOwed(pinned.s, 's1', { cols: 100, rows: 44 }), true,
    'the pin is unchanged and the reached row target settles');

  // The agent minimum fit floor still applies to columns and is not widened by the row rule.
  const floor = owedHarness({ agent: true, cols: 120, proposalCols: 10, rows: 30, proposalRows: 30 });
  assert.equal(floor.ctx._terminalFitTargetCols(floor.s, { cols: 10, rows: 30 }), 20, 'narrows no further than the floor');
});

test('a completed fit that reaches the target settles the record and beacons once', () => {
  const { h, s, ctx } = owedHarness();
  ctx._noteTerminalFitOwed(s, 's1', 'stream-deferred', null);
  ctx._fitTerminalWithBaseline(s, 's1', {});
  assert.equal(s._terminalFitOwed, null);
  assert.deepEqual(h.beacons.map(b => b.event), ['fit-owed', 'fit-owed-settled']);
  assert.equal(h.beacons[1].details.cause, 'stream-deferred');
  assert.deepEqual(h.measured, ['fit']);
  assert.equal(h.normalized, 1);
});

test('a held fit (the wrapper refused the narrow) neither settles nor normalizes the baseline', () => {
  const { h, s, ctx } = owedHarness();
  h.fitCols = 120;
  ctx._noteTerminalFitOwed(s, 's1', 'stream-deferred', null);
  ctx._fitTerminalWithBaseline(s, 's1', {});
  assert.ok(s._terminalFitOwed);
  assert.deepEqual(h.beacons.map(b => b.event), ['fit-owed']);
  assert.deepEqual(h.measured, ['fit-held']);
  assert.equal(h.normalized, 0);
});

// The stream-resize poll in index.html.
function pollHarness({ visible = true, applied = 120, agent = true, streaming = true } = {}) {
  const base = owedHarness({ agent, streaming, visible });
  const { h, s, ctx } = base;
  const policyCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-resize-policy.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(policyCode, sandbox);
  h.policyOpts = [];
  h.verdicts = [];
  h.applied = [];
  Object.assign(ctx, {
    window: { StreamResizePolicy: { action: o => { h.policyOpts.push(o); const v = sandbox.window.StreamResizePolicy.action(o); h.verdicts.push(JSON.parse(JSON.stringify(v))); return v; } } },
    _clearPendingStreamResize: x => { x._pendingStreamResize = null; },
    _streamResizeProposal: () => ({ cols: h.proposalCols, rows: 30 }),
    _recordRowsFlapDiagnostic() {},
    _applyPendingStreamResize: (_s, cause) => { h.applied.push(cause); },
    document: { hidden: false },
    STREAM_RESIZE_FLAP_QUIET_MS: 15000, STREAM_RESIZE_FLAP_MAX_HOLD_MS: 600000,
    STREAM_RESIZE_REAL_QUIET_MS: 2000, STREAM_RESIZE_MAX_HOLD_MS: 1500, CLAUDE_TUI_DEFERRED_FIT_RETRY_MS: 500,
    setTimeout: fn => { h.poll = fn; return 1; },
  });
  ctx.Date = { now: () => h.now };
  vm.runInContext(fnSource('_armStreamResizeQuietCheck'), ctx);
  s._lastResizeSentCols = applied; s._lastResizeSentRows = 30;
  s._pendingStreamResize = { id: 's1', cols: 120, rows: 30, queuedAt: h.now };
  ctx._armStreamResizeQuietCheck(s);
  const tick = () => { const fn = h.poll; h.poll = null; s._streamResizeQuietTimer = null; fn(); };
  return { ...base, tick };
}

test('the poll passes pinnedNarrow and keeps waiting past the old max-hold while the stream runs', () => {
  const { h, s, tick } = pollHarness();
  s._terminalFitOwed = { since: h.now, streamingAt: h.now, cause: 'pin-clamped' };
  h.now += 600000;
  tick();
  assert.equal(h.policyOpts[0].pinnedNarrow, true);
  assert.deepEqual(h.verdicts[0], { action: 'wait', cause: 'real:pinned-narrow' });
  assert.deepEqual(h.applied, []);
  assert.ok(s._terminalFitOwed, 'the poll tick only stamps; it never settles by itself');
});

test('the poll nulls the record without a beacon for a hidden session', () => {
  const { h, s, tick } = pollHarness({ visible: false });
  s._terminalFitOwed = { since: h.now, streamingAt: 0, cause: 'pin-clamped' };
  tick();
  assert.equal(s._terminalFitOwed, null);
  assert.deepEqual(h.beacons, []);
  assert.equal(s._pendingStreamResize, null);
});

test('the poll settles the record when the verdict is drop (the pane bounced back)', () => {
  const { h, s, tick } = pollHarness({ applied: 100, streaming: false });
  h.cols = 100;
  s._terminalFitOwed = { since: h.now - 10, streamingAt: 0, cause: 'pin-clamped' };
  h.proposalCols = 100;
  tick();
  assert.deepEqual(h.verdicts[0], { action: 'drop', cause: 'bounce-cancel' });
  assert.equal(s._terminalFitOwed, null);
  assert.equal(h.beacons.filter(b => b.event === 'fit-owed-settled').length, 1);
});

test('the term.resize wrapper refusal branch records the owed narrow; the old pending field is gone', () => {
  const start = source.indexOf('term.resize = (cols, rows) => {');
  assert.ok(start >= 0, 'wrapper present');
  const body = source.slice(start, source.indexOf('return _ctmOrigTermResize(c, rows);', start));
  assert.match(maskStringsAndComments(body), /c = cur;\s*_noteAgentGridNarrowRefused\(sess, id, Number\(cols\)\);/);
  assert.ok(!/_agentGridNarrowedPending/.test(maskStringsAndComments(source)), 'dashboard client source');
  for (const file of listJs(path.join(__dirname, '..', 'public', 'js'))) {
    assert.ok(!/_agentGridNarrowedPending/.test(maskStringsAndComments(fs.readFileSync(file, 'utf8'))), file);
  }
});

test('the warm switch-in paint callback schedules a pane refit', () => {
  const raw = fnSource('_afterWarmSessionSelectionPaint');
  assert.match(maskStringsAndComments(raw), /_scheduleTerminalPaneRefit\(/);
  assert.match(raw, /_scheduleTerminalPaneRefit\(\s*s,\s*id,\s*'warm-switch-in'\s*\)/);
});

test('a repaint-frame hold that runs unbroken past the cap with no turn in progress stops extending (owed narrow is not starved by a ticker)', () => {
  const h = { now: T0 };
  const ctx = vm.createContext({
    Date: { now: () => h.now },
    CLAUDE_TUI_FRAME_HOLD_MS: 1800,
    CLAUDE_TUI_WAITING_FRAME_HOLD_MS: 10000,
    CLAUDE_TUI_IDLE_FRAME_HOLD_CAP_MS: 5000,
    _isClaudeInteractiveTuiFrame: () => true,
    _isClaudeResumeReadyFrame: () => false,
    _stripAnsiForActivity: (d) => String(d),
  });
  vm.runInContext(fnSource('_markClaudeTuiFrame'), ctx);
  const frame = (s) => ctx._markClaudeTuiFrame(s, '.', 'state-sync-frame');
  // No turn in progress: frames every 300 ms keep the hold only until the cap.
  const idle = { _working: false };
  for (let i = 0; i < 40; i += 1) { frame(idle); h.now += 300; }
  assert.ok(idle._claudeTuiFrameHoldUntil < h.now, 'the hold lapsed and stays lapsed while the frames continue');
  assert.ok(idle._claudeTuiFrameHoldUntil <= T0 + 5000 + 1800, 'it lapsed within cap + one hold');
  // A turn in progress keeps refreshing it for as long as frames arrive.
  h.now = T0;
  const working = { _working: true };
  for (let i = 0; i < 40; i += 1) { frame(working); h.now += 300; }
  assert.ok(working._claudeTuiFrameHoldUntil > h.now, 'a working turn keeps the hold');
  h.now = T0;
  const waiting = { _working: false };
  for (let i = 0; i < 80; i += 1) {
    ctx._markClaudeTuiFrame(waiting, 'Waiting...', 'state-sync-frame');
    h.now += 300;
  }
  assert.ok(waiting._claudeTuiFrameHoldUntil > h.now, 'a waiting frame keeps the hold past the idle cap');
});
