'use strict';

// What this file tests (typed keys that never reach the screen):
//   - each broken-pane condition (renderPaused / no renderer / glLost / occluded / hidden /
//     disconnected) yields exactly one `typed-not-visible` row, and so does a buffer that moved
//     while the renderer's OWN MODEL did not draw it (the drawn-model rule); a drawn glyph yields none.
//   - the meta-test: restore the pre-fix end rule (the painted receipt alone ends the
//     episode) and show every broken-pane expectation goes unsatisfied.
//   - sampleScreen disposes its term.onRender listener on every path.
//   - public/index.html's line count did not grow (the page is frozen).
//   - the probe's contract: every term._core read is guarded, returning false/-1/'' and never
//     throwing; hashes only, never key text, screen text or pixels.
//   - the page half of the live probe: two samples 1000 ms apart, one flat client-diag row.
//
// The recorder's screen proof is the renderer's MODEL of the cells it last
// drew — `term._webglAddon._renderer._model.cells` (a Uint32Array, four slots per cell) or, on a DOM
// renderer, the `.xterm-rows` row's own text. A GL pixel readback is never a row trigger (an earlier
// measurement showed that `preserveDrawingBuffer:false` + a no-dirty frame means `readPixels` returns an
// undefined/uniform buffer); the pixel pair survives only as the live probe's informational fields.
//
// Both production modules are evaluated in a vm with an injected clock, an injected
// requestAnimationFrame and a recording client-diag sink, so the assertions are about executed
// production code, never its source text. No test here sleeps: every wait is the fake clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const SCREEN_TRUTH_SOURCE = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'screen-truth.js'), 'utf8');
const RECORDER_SOURCE = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'typed-paint-recorder.js'), 'utf8');
const INDEX_HTML_PATH = path.join(root, 'public', 'index.html');
// rafAlive: the probe requests its frame through the page's rAF primitive (core/frame-slot.js,
// loaded by index.html BEFORE screen-truth.js), so the sandbox loads the REAL module
// and the sandbox's injected `requestAnimationFrame` is the frame queue frame-slot schedules into.
const FRAME_SLOT_SOURCE = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'frame-slot.js'), 'utf8');

// The page is FROZEN at this line count. The screen-truth edits are appended to existing lines
// (the new <script> on the typed-paint-recorder.js line, the new WS `case` on an existing case line),
// so this only fails if a later edit grows the page. Ratchet, never raised.
const INDEX_HTML_LINE_CEILING = 39451;

// The probe key set (23 fields) — the probe's own contract, pinned so a rename is a failure here.
const PROBE_KEYS = [
  'rendererMode', 'hasRenderer', 'renderPaused', 'webglAddon',
  'glCanvases', 'glLost', 'canvasW', 'canvasH', 'screenW', 'screenH',
  'elementConnected', 'xtermsInContainer',
  'occluded', 'topTag', 'topClass',
  'hidden', 'historyReader', 'docHidden', 'activeTab',
  'cursorX', 'cursorY', 'cols', 'rows',
];
const HASH_RE = /^[0-9a-f]{8}$/;

// A microtask flush. The modules' promises are real promises, so their `.then` tails run on the
// node microtask queue; nothing here waits on wall-clock time.
const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeClock() {
  let now = 1000000;
  let seq = 0;
  const timers = new Map();
  const frames = new Map();
  return {
    now: () => now,
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + Number(ms || 0) }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    requestAnimationFrameFn: (cb) => { const id = ++seq; frames.set(id, cb); return id; },
    pendingTimers: () => timers.size,
    pendingFrames: () => frames.size,
    fireFrames() { for (const [id, cb] of [...frames]) { frames.delete(id); cb(now); } },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!next || timer.at < next.at)) next = { id, at: timer.at, fn: timer.fn };
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    },
  };
}

// A fake xterm.js pane. Every field the probe reads is a real, mutable reading; nothing throws
// unless a scenario asks for it (that is what the guarded-read tests exercise).
function makeTerm(opts = {}) {
  const state = {
    screenText: 'prompt$ a',
    bufferText: 'prompt$ a',
    paused: false,
    hasRenderer: true,
    useCanvas: false,
    glLost: false,
    connected: true,
    hidden: false,
    occluded: false,
    autoRender: true,
    // xterm's real `Terminal.onRender` returns an IDisposable OBJECT (`{dispose()}`); measured on the
    // vendored build with `typeof term.onRender(cb)` === 'object'. `disposableShape: 'function'`
    // keeps the older bare-function shape covered.
    disposableShape: 'object',
    cols: 80,
    rows: 24,
    cursorX: 0,
    cursorY: 0,
    viewportY: 0,
    ...opts,
  };
  // The DEVICE cell geometry the read is addressed with, and the addon's real drawing buffer
  // that clamps it — kept consistent (`device.canvas = device.cell * cols/rows`) the way xterm's own
  // `_updateDimensions` keeps them. A fractional width is what a non-integer DPR produces.
  const devCellW = opts.deviceCellW || 10;
  const devCellH = opts.deviceCellH || 20;
  if (!('pixelCols' in state)) state.pixelCols = {};
  // The text the WebGL renderer's MODEL holds — the cells it last DREW. A DOM-renderer pane
  // has no model (the `.xterm-rows` row IS its drawn model), so `setDrawn` below moves both and either
  // provider sees the same thing.
  if (typeof state.modelText !== 'string') state.modelText = state.screenText;
  const listeners = new Set();
  const readPixelsCalls = [];
  const overlay = { tagName: 'DIV', className: 'test-overlay' };
  const rowsEl = { children: [{ textContent: state.screenText }] };
  // The vendored addon's render model: `cells` is a Uint32Array with FOUR slots per cell, laid out
  // `[codepoint(+flags), bg, fg, ext]` at `(row * cols + col) * 4`
  // (public/js/vendor/addon-webgl-0.19.0-ctm.js: `var ke=4,...cells=new Uint32Array(cols*rows*ke)`).
  // Only row 0's codepoint slot is ever written by this fake; that is the slot `_modelRowCells` reads.
  const MODEL_STRIDE = 4;
  const modelCells = new Uint32Array(state.cols * state.rows * MODEL_STRIDE);
  const syncModel = () => {
    for (let col = 0; col < state.cols; col += 1) {
      modelCells[col * MODEL_STRIDE] = col < state.modelText.length ? state.modelText.charCodeAt(col) : 0;
    }
  };
  syncModel();
  const screenEl = { textContent: state.screenText, getBoundingClientRect: () => ({ width: 800, height: 400, left: 0, top: 0 }) };
  const gl = {
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    isContextLost: () => state.glLost,
    readPixels(px, py, pw, ph, format, type, buffer) {
      readPixelsCalls.push({ px, py, pw, ph });
      // A per-DEVICE-COLUMN framebuffer: every pixel of column c reads back as `state.pixelCols[c]`
      // (default 0x5a), where a pixel belongs to the largest column c whose start
      // `floor(c * deviceCellW)` is not past it — the SAME floor() boundaries the read addresses cells
      // with. A test paints ONE column and then asserts which `cellHashes` index moved.
      for (let x = 0; x < pw; x += 1) {
        let col = 0;
        while (col < state.cols - 1 && Math.floor((col + 1) * devCellW) <= px + x) col += 1;
        const byte = Object.prototype.hasOwnProperty.call(state.pixelCols, col) ? state.pixelCols[col] : 0x5a;
        for (let y = 0; y < ph; y += 1) {
          const i = (y * pw + x) * 4;
          buffer[i] = byte; buffer[i + 1] = byte; buffer[i + 2] = byte; buffer[i + 3] = 0xff;
        }
      }
    },
  };
  const getContextCalls = [];
  const canvas = {
    width: devCellW * state.cols,
    height: devCellH * state.rows,
    // The probe must NEVER call this. `getContext('webgl2')` on a canvas with no context CREATES one
    // (claiming the canvas for good and spending a per-page WebGL context), so any call is a loud
    // failure here — the probe has to read the addon's own `_gl` instead.
    getContext(type) {
      getContextCalls.push(type);
      throw new Error('getContext must never be called on a page canvas');
    },
    getBoundingClientRect: () => ({ width: 800, height: 400, left: 0, top: 0 }),
  };
  gl.canvas = canvas;
  // The WebglAddon the page holds as `session._webglAddon` (public/index.html:10795
  // `new WebglAddon.WebglAddon()`): its own constructor is what called `getContext` once. `_renderer`
  // is the renderer instance, which holds the drawn model at `_model` (the drawn-model rule).
  const addon = { _gl: gl, _canvas: canvas, _renderer: { _gl: gl, _model: { cells: modelCells } } };
  const element = {
    className: 'xterm',
    parentElement: null,
    get isConnected() { return state.connected; },
    contains: (node) => node !== overlay,
    getBoundingClientRect: () => ({ width: 800, height: 400, left: 0, top: 0 }),
    querySelector: (selector) => {
      if (selector === '.xterm-rows') return rowsEl;
      if (selector === '.xterm-screen') return screenEl;
      return null;
    },
    querySelectorAll: (selector) => (selector === 'canvas' && state.useCanvas ? [canvas] : []),
  };
  const term = {
    get cols() { return state.cols; },
    get rows() { return state.rows; },
    element,
    buffer: {
      get active() {
        return {
          cursorX: state.cursorX,
          cursorY: state.cursorY,
          viewportY: state.viewportY,
          getLine: () => ({
            translateToString: () => state.bufferText,
            // The per-cell buffer read the region comparison uses (`bufferCells`). A cell past the
            // text is empty, exactly as xterm.js reports an unpainted cell.
            getCell: (col) => ({
              getChars: () => (Number.isInteger(col) && col >= 0 && col < state.bufferText.length
                ? state.bufferText.charAt(col)
                : ''),
            }),
          }),
        };
      },
    },
    _core: {
      get _renderService() {
        // The read is addressed with xterm's OWN device geometry
        // (`dimensions.device.cell` / `dimensions.device.canvas`), never `css.cell * dpr`.
        // `deviceGeometry: false` fakes the read's own guard (an older/unreadable render service).
        const dimensions = { css: { cell: { width: 10, height: 20 } } };
        if (state.deviceGeometry !== false) {
          dimensions.device = {
            cell: { width: devCellW, height: devCellH },
            char: { width: devCellW, height: devCellH, left: 0, top: 0 },
            canvas: { width: devCellW * state.cols, height: devCellH * state.rows },
          };
        }
        return {
          get _isPaused() { return state.paused; },
          _renderer: { get value() { return state.hasRenderer ? {} : null; } },
          dimensions,
        };
      },
    },
    onRender: (cb) => {
      listeners.add(cb);
      if (state.disposableShape === 'function') return () => { listeners.delete(cb); };
      return { dispose: () => { listeners.delete(cb); } };
    },
    refresh: () => { if (state.autoRender) for (const cb of [...listeners]) cb(); },
  };
  return {
    term, state, rowsEl, screenEl, element, gl, canvas, addon, overlay, readPixelsCalls, getContextCalls,
    modelCells,
    listenerCount: () => listeners.size,
    // Fire the armed render listeners directly, whatever `autoRender` says.
    fireRender: () => { for (const cb of [...listeners]) cb(); },
    setScreenText(text) { state.screenText = text; rowsEl.children[0].textContent = text; screenEl.textContent = text; },
    setBufferText(text) { state.bufferText = text; },
    // The renderer DREW this text: the DOM row and the WebGL model both move, so whichever provider the
    // pane has (`.xterm-rows` for a DOM renderer, `_renderer._model` for WebGL) reports the change.
    setDrawn(text) { this.setScreenText(text); state.modelText = text; syncModel(); },
    // Move ONLY the WebGL render model (the DOM row is left alone) — how a WebGL-renderer pane's proof
    // is driven when the test wants the two providers to disagree.
    setModelText(text) { state.modelText = text; syncModel(); },
    // Paint ONE device column of the fake framebuffer (the device-geometry tests): only that column's pixels move.
    setPixelCol(col, byte) { state.pixelCols[col] = byte; },
    // Detach the DOM row (the DOM renderer's drawn model) without touching anything else.
    detachRows() { element.querySelector = (selector) => (selector === '.xterm-screen' ? screenEl : null); },
  };
}

function makeSession(id, term, overrides = {}) {
  return {
    _id: id,
    term,
    _rendererMode: '',
    _webglAddon: null,
    _terminalRenderSerial: 0,
    _stateSyncLastReceivedSeq: 0,
    _contentAppliedSeq: 0,
    _stateSyncBaseline: { seq: 0 },
    _terminalInputOwnership: { blockerCode: '', hold: false },
    _terminalBootstrapPending: false,
    _snapshotRestoreInProgress: false,
    _serverFp: '',
    ...overrides,
  };
}

// Loads the production page modules into a vm whose `window` IS the sandbox global, so the UMD
// installs window.CTMScreenTruth exactly as the page does and the recorder's `_truth()` finds it.
function loadPage(opts = {}) {
  const clock = makeClock();
  const diagnostics = [];
  const pane = opts.pane || makeTerm(opts.term || {});
  const state = pane.state;
  const docListener = [];
  const documentObj = {
    hidden: opts.docHidden === true,
    visibilityState: 'visible',
    listeners: docListener,
    addEventListener(type, fn) { docListener.push({ type, fn }); },
    elementFromPoint: opts.elementFromPointThrows
      ? () => { throw new Error('elementFromPoint refused'); }
      : () => (state.occluded ? pane.overlay : pane.element),
  };
  // `webgl: true` attaches the pane's WebglAddon the way the page does, so the probe/sample read the
  // addon's own context (`session._webglAddon._gl`) instead of ever touching `canvas.getContext`.
  const sessionOverrides = Object.assign({}, opts.session);
  if (opts.webgl === true && sessionOverrides._webglAddon === undefined) sessionOverrides._webglAddon = pane.addon;
  const session = makeSession(opts.id || 's1', pane.term, sessionOverrides);
  const sessions = new Map([[session._id, session]]);
  const sandbox = {
    console,
    Date: { now: () => clock.now() },
    setTimeout: clock.setTimeoutFn,
    clearTimeout: clock.clearTimeoutFn,
    requestAnimationFrame: clock.requestAnimationFrameFn,
    document: documentObj,
    getComputedStyle: () => (state.hidden
      ? { display: 'none', visibility: 'visible', opacity: '1' }
      : { display: 'block', visibility: 'visible', opacity: '1' }),
    _ctmState: { sessions, activeTab: session._id, _socketGeneration: 7 },
    _recordTerminalGridClientDiagnostic: (s, id, event, details) => { diagnostics.push({ s, id, event, details }); return true; },
  };
  vm.createContext(sandbox);
  sandbox.window = sandbox;
  vm.runInContext(FRAME_SLOT_SOURCE, sandbox, { filename: 'frame-slot.js' });
  vm.runInContext(SCREEN_TRUTH_SOURCE, sandbox, { filename: 'screen-truth.js' });
  if (opts.loadRecorder !== false) vm.runInContext(RECORDER_SOURCE, sandbox, { filename: 'typed-paint-recorder.js' });
  return { sandbox, clock, diagnostics, sessions, session, pane, state, documentObj, docListener };
}

function rowsOf(diagnostics, event) {
  return diagnostics.filter((row) => row.event === event);
}

// ---------------------------------------------------------------------------------------------
// The probe contract

test('probe: a pane with throwing internals reports the -1/false/\'\' defaults and never throws', async () => {
  const clock = makeClock();
  const hostileSession = {
    _id: 'h1',
    term: {
      cols: 80,
      rows: 24,
      get _core() { throw new Error('_core'); },
      get element() { throw new Error('element'); },
      get buffer() { throw new Error('buffer'); },
      get onRender() { throw new Error('onRender'); },
      get refresh() { throw new Error('refresh'); },
    },
    get container() { throw new Error('container'); },
    _rendererMode: '',
  };
  const sandbox = {
    console,
    Date: { now: () => clock.now() },
    setTimeout: clock.setTimeoutFn,
    clearTimeout: clock.clearTimeoutFn,
    requestAnimationFrame: clock.requestAnimationFrameFn,
    document: {
      hidden: false,
      visibilityState: 'visible',
      addEventListener() {},
      defaultView: null,
      elementFromPoint: () => { throw new Error('elementFromPoint refused'); },
    },
  };
  vm.createContext(sandbox);
  sandbox.window = sandbox;
  vm.runInContext(FRAME_SLOT_SOURCE, sandbox, { filename: 'frame-slot.js' });
  vm.runInContext(SCREEN_TRUTH_SOURCE, sandbox, { filename: 'screen-truth.js' });
  const truth = sandbox.CTMScreenTruth;

  let probe = null;
  assert.doesNotThrow(() => { probe = truth.probe(hostileSession, 'h1'); }, 'probe never throws on unreadable internals');
  assert.equal(probe.rendererMode, '');
  assert.equal(probe.hasRenderer, false, 'an unreadable _renderService reads as "no renderer"');
  assert.equal(probe.renderPaused, false, 'an unreadable _renderService reads as "not paused"');
  assert.equal(probe.webglAddon, false);
  assert.equal(probe.glCanvases, -1, 'an unreadable term.element reads as -1 canvases');
  assert.equal(probe.glLost, -1);
  assert.equal(probe.canvasW, -1);
  assert.equal(probe.canvasH, -1);
  assert.equal(probe.screenW, -1);
  assert.equal(probe.screenH, -1);
  assert.equal(probe.elementConnected, false);
  assert.equal(probe.xtermsInContainer, -1, 'an unreadable container reads as -1 xterms');
  assert.equal(probe.occluded, false, 'an unanswerable hit-test is NOT proof of occlusion');
  assert.equal(probe.hidden, false);
  assert.equal(probe.historyReader, false);
  assert.equal(probe.docHidden, false);
  assert.equal(probe.activeTab, false);
  assert.equal(probe.cursorX, 0);
  assert.equal(probe.cursorY, 0);
  assert.deepEqual(Object.keys(probe).sort(), [...PROBE_KEYS].sort(), 'exactly the probe key set');

  let sample = null;
  await assert.doesNotReject(async () => { sample = await truth.sampleScreen(hostileSession, 'h1'); },
    'sampleScreen resolves, never rejects, on unreadable internals');
  assert.equal(sample.screenHash, '');
  assert.equal(sample.sampledBy, 'none');
  assert.equal(typeof sample.sampleMs, 'number');
});

test('probe: throws inside document.elementFromPoint / getComputedStyle are swallowed (occluded/hidden stay false)', () => {
  const page = loadPage({ elementFromPointThrows: true, loadRecorder: false });
  // getComputedStyle is also removed, so the hidden walk has no style source at all.
  delete page.sandbox.getComputedStyle;
  let probe = null;
  assert.doesNotThrow(() => { probe = page.sandbox.CTMScreenTruth.probe(page.session, 's1'); });
  assert.equal(probe.occluded, false);
  assert.equal(probe.hidden, false);
  assert.equal(probe.elementConnected, true);
  assert.equal(probe.hasRenderer, true);
});

test('probe: the happy path reads renderer, canvas, occlusion, hidden and cursor', () => {
  const page = loadPage({ term: { useCanvas: true, occluded: true, hidden: true, cursorX: 3, cursorY: 2, bufferText: 'hello world' }, webgl: true, loadRecorder: false });
  page.session._rendererMode = 'webgl';
  const probe = page.sandbox.CTMScreenTruth.probe(page.session, 's1');
  assert.equal(probe.rendererMode, 'webgl');
  assert.equal(probe.hasRenderer, true);
  assert.equal(probe.renderPaused, false);
  assert.equal(probe.glCanvases, 1, 'glCanvases is the DOM census of the pane\'s canvas elements');
  assert.equal(probe.glLost, 0, 'read from the addon\'s own context');
  assert.equal(probe.canvasW, 800, 'the size is the addon gl canvas\' drawing buffer');
  assert.equal(probe.canvasH, 480, 'the drawing buffer is device cell height x rows (80x24 cells at 10x20)');
  assert.equal(page.pane.getContextCalls.length, 0, 'no getContext was called on any page canvas');
  assert.equal(probe.screenW, 800);
  assert.equal(probe.screenH, 400);
  assert.equal(probe.elementConnected, true);
  assert.equal(probe.occluded, true, 'a hit-test landing on a foreign node is occlusion');
  assert.equal(probe.topTag, 'div');
  assert.equal(probe.topClass, 'test-overlay');
  assert.equal(probe.hidden, true);
  assert.equal(probe.cursorX, 3);
  assert.equal(probe.cursorY, 2);
  assert.equal(probe.cols, 80);
  assert.equal(probe.rows, 24);
  // The probe reads no cursor-row text: its buffer digest lives on the probe REPLY
  // (`bufferRegionHash`, FNV-1a over the compared region's cells), checked in the handleProbeRequest test below.
  assert.ok(!('bufferRowHash' in probe) && !('bufferRowLen' in probe), 'the flat probe carries no row digest');
  assert.ok(!JSON.stringify(probe).includes('hello world'), 'no screen text leaves the probe, only digests');
});

test('sampleScreen: a WebGL pane is read through gl.readPixels and only ≤16 cells of it are hashed', async () => {
  const page = loadPage({ term: { useCanvas: true }, webgl: true, loadRecorder: false });
  const sample = await page.sandbox.CTMScreenTruth.sampleScreen(page.session, 's1');
  assert.equal(sample.sampledBy, 'gl');
  assert.match(sample.screenHash, HASH_RE);
  assert.equal(page.pane.getContextCalls.length, 0, 'no getContext was called on any page canvas');
  assert.equal(page.pane.readPixelsCalls.length, 1);
  const call = page.pane.readPixelsCalls[0];
  assert.ok(call.pw <= page.sandbox.CTMScreenTruth._constants.SAMPLE_CELLS * 10, `the read window is ≤16 cells wide (saw ${call.pw}px)`);
  assert.ok(call.ph <= 20, `the read window is one cell tall (saw ${call.ph}px)`);
});

test('sampleScreen: a DOM-only pane samples the cursor row\'s text (sampledBy \'dom\')', async () => {
  const page = loadPage({ term: {}, loadRecorder: false });
  const sample = await page.sandbox.CTMScreenTruth.sampleScreen(page.session, 's1');
  assert.equal(sample.sampledBy, 'dom');
  assert.equal(sample.screenHash, page.sandbox.CTMScreenTruth._fnv1aText('prompt$ a'));
});

// ---------------------------------------------------------------------------------------------
// `getContext` is never called on a page canvas

test('probe + sampleScreen never call canvas.getContext — the addon\'s own context is read', async () => {
  // makeTerm's canvas THROWS out of getContext, so one accidental call would fail this test loudly.
  const page = loadPage({ term: { useCanvas: true }, webgl: true, loadRecorder: false });
  const truth = page.sandbox.CTMScreenTruth;

  let probe = null;
  assert.doesNotThrow(() => { probe = truth.probe(page.session, 's1'); });
  assert.equal(probe.glCanvases, 1, 'glCanvases counts the canvas ELEMENTS in term.element');
  assert.equal(probe.glLost, 0, 'glLost comes from the addon gl\'s isContextLost()');
  assert.equal(probe.canvasW, 800, 'the size is gl.canvas (the drawing buffer the addon already owns)');
  assert.equal(probe.canvasH, 480);
  assert.equal(page.pane.getContextCalls.length, 0, 'probe called getContext');

  const sample = await truth.sampleScreen(page.session, 's1');
  assert.equal(sample.sampledBy, 'gl');
  assert.equal(page.pane.readPixelsCalls.length, 1, 'the read went through the addon gl');
  assert.equal(page.pane.getContextCalls.length, 0, 'sampleScreen called getContext');

  // No addon at all: the DOM row sample stands in, and still nothing calls getContext.
  const noAddon = loadPage({ term: { useCanvas: true }, loadRecorder: false });
  const noAddonProbe = noAddon.sandbox.CTMScreenTruth.probe(noAddon.session, 's1');
  assert.equal(noAddonProbe.glCanvases, 1, 'the canvas census still counts the element');
  assert.equal(noAddonProbe.glLost, -1, 'with no addon there is no context to ask about');
  assert.equal(noAddonProbe.canvasW, -1);
  assert.equal(noAddonProbe.canvasH, -1);
  const noAddonSample = await noAddon.sandbox.CTMScreenTruth.sampleScreen(noAddon.session, 's1');
  assert.equal(noAddonSample.sampledBy, 'dom', 'no addon gl -> the DOM row sample');
  assert.equal(noAddon.pane.getContextCalls.length, 0);
});

test('the addon gl is found via `_gl` or `_renderer._gl`; a hostile addon never throws and never calls getContext', async () => {
  // (a) only the renderer carries the context.
  const paneA = makeTerm({ useCanvas: true });
  const pageA = loadPage({ pane: paneA, session: { _webglAddon: { _renderer: { _gl: paneA.gl } } }, loadRecorder: false });
  assert.equal(pageA.sandbox.CTMScreenTruth.probe(pageA.session, 's1').glLost, 0, 'read through _renderer._gl');
  const sampleA = await pageA.sandbox.CTMScreenTruth.sampleScreen(pageA.session, 's1');
  assert.equal(sampleA.sampledBy, 'gl');
  assert.equal(paneA.getContextCalls.length, 0);

  // (b) a throwing `_gl` getter falls through to the renderer, then to the DOM sample.
  const paneB = makeTerm({ useCanvas: true });
  const pageB = loadPage({ pane: paneB, session: { _webglAddon: { get _gl() { throw new Error('_gl'); }, _renderer: null } }, loadRecorder: false });
  let probeB = null;
  assert.doesNotThrow(() => { probeB = pageB.sandbox.CTMScreenTruth.probe(pageB.session, 's1'); });
  assert.equal(probeB.glLost, -1, 'an unreadable addon reads as "no context known"');
  assert.equal(pageB.sandbox.CTMScreenTruth.probe(pageB.session, 's1').glCanvases, 1);
  const sampleB = await pageB.sandbox.CTMScreenTruth.sampleScreen(pageB.session, 's1');
  assert.equal(sampleB.sampledBy, 'dom', 'an unreadable addon falls back to the DOM row');
  assert.equal(paneB.getContextCalls.length, 0);

  // (c) a session whose `_webglAddon` read throws outright.
  const paneC = makeTerm({ useCanvas: true });
  const pageC = loadPage({ pane: paneC, loadRecorder: false });
  Object.defineProperty(pageC.session, '_webglAddon', { get() { throw new Error('addon'); }, configurable: true });
  assert.doesNotThrow(() => pageC.sandbox.CTMScreenTruth.probe(pageC.session, 's1'));
  const sampleC = await pageC.sandbox.CTMScreenTruth.sampleScreen(pageC.session, 's1');
  assert.equal(sampleC.sampledBy, 'dom');
  assert.equal(paneC.getContextCalls.length, 0);
});

// ---------------------------------------------------------------------------------------------
// Listener disposal on every path

test('sampleScreen arms exactly ONE term.onRender listener and disposes it on every path', async () => {
  // (a) the render callback fires.
  const rendered = loadPage({ term: { autoRender: false }, loadRecorder: false });
  const renderedPromise = rendered.sandbox.CTMScreenTruth.sampleScreen(rendered.session, 's1');
  assert.equal(rendered.pane.listenerCount(), 1, 'exactly one listener while the sample is in flight');
  rendered.pane.fireRender();
  await renderedPromise;
  assert.equal(rendered.pane.listenerCount(), 0, 'disposed once the render landed');

  // (b) the 500 ms sample timeout fires (a renderer that never draws).
  const timedOut = loadPage({ term: { autoRender: false }, loadRecorder: false });
  const timedOutPromise = timedOut.sandbox.CTMScreenTruth.sampleScreen(timedOut.session, 's1');
  assert.equal(timedOut.pane.listenerCount(), 1);
  timedOut.clock.advance(rendered.sandbox.CTMScreenTruth._constants.SAMPLE_TIMEOUT_MS);
  const timedOutSample = await timedOutPromise;
  assert.equal(timedOutSample.sampledBy, 'none', 'a renderer that never draws resolves \'none\'');
  assert.equal(timedOut.pane.listenerCount(), 0, 'disposed when the sample timed out');
  assert.equal(timedOut.clock.pendingTimers(), 0, 'the sample timer was cleared, not leaked');

  // (c) there is no renderer at all, so no listener is ever armed.
  const rendererless = loadPage({ term: { hasRenderer: false }, loadRecorder: false });
  const rendererlessSample = await rendererless.sandbox.CTMScreenTruth.sampleScreen(rendererless.session, 's1');
  assert.equal(rendererlessSample.sampledBy, 'none');
  assert.equal(rendererless.pane.listenerCount(), 0);

  // (d) onRender itself throws.
  const refusing = loadPage({ loadRecorder: false });
  refusing.pane.term.onRender = () => { throw new Error('listener refused'); };
  const refusingSample = await refusing.sandbox.CTMScreenTruth.sampleScreen(refusing.session, 's1');
  assert.equal(refusingSample.sampledBy, 'none', 'a renderer that refuses a listener yields \'none\'');
  assert.equal(refusing.clock.pendingTimers(), 0, 'the arming path disposed its own timer');
});

test('the sample disposes the IDisposable OBJECT xterm\'s onRender really returns', async () => {
  // On the vendored xterm build, `term.onRender(cb)` returns an object
  // with a `dispose()` method, and `typeof disposition === 'object'` (see
  // public/js/vendor/xterm-6.0.0-ctm.js, `_onRender` is an IEvent). Disposing only a bare function
  // would leave one listener armed per sample — a leak on every episode.
  for (const disposableShape of ['object', 'function']) {
    const rendered = loadPage({ term: { autoRender: false, disposableShape }, loadRecorder: false });
    const renderedPromise = rendered.sandbox.CTMScreenTruth.sampleScreen(rendered.session, 's1');
    assert.equal(rendered.pane.listenerCount(), 1, `one listener in flight (${disposableShape})`);
    rendered.pane.fireRender();
    await renderedPromise;
    assert.equal(rendered.pane.listenerCount(), 0, `render path disposed the ${disposableShape}`);

    const timedOut = loadPage({ term: { autoRender: false, disposableShape }, loadRecorder: false });
    const timedOutPromise = timedOut.sandbox.CTMScreenTruth.sampleScreen(timedOut.session, 's1');
    timedOut.clock.advance(timedOut.sandbox.CTMScreenTruth._constants.SAMPLE_TIMEOUT_MS);
    await timedOutPromise;
    assert.equal(timedOut.pane.listenerCount(), 0, `timeout path disposed the ${disposableShape}`);
  }

  // A disposer that throws must not swallow the sample.
  const throwing = loadPage({ term: { autoRender: false }, loadRecorder: false });
  throwing.pane.term.onRender = (cb) => {
    throwing.pane.__cb = cb;
    return { dispose: () => { throw new Error('dispose refused'); } };
  };
  const throwingPromise = throwing.sandbox.CTMScreenTruth.sampleScreen(throwing.session, 's1');
  throwing.pane.__cb();
  const throwingSample = await throwingPromise;
  assert.equal(throwingSample.sampledBy, 'dom', 'a throwing dispose still resolves the real sample');
});

// ---------------------------------------------------------------------------------------------
// The recorder's end-on-drawn-model rule (the drawn-model rule)

// Each scenario moves the BUFFER (the episode's typed characters landed somewhere) and decides whether
// the renderer DREW them (`drawn`). A pane that did not draw a buffer that moved is the incident; so is
// a structurally broken pane (paused / renderer-less / occluded / hidden / context-lost / disconnected),
// whatever the model says. `webgl: true` attaches the addon, so the proof comes from the render model
// rather than the DOM row.
const SUSPICIOUS_SCENARIOS = [
  { label: 'renderPaused', term: { paused: true }, drawn: true, assert: (d) => assert.equal(d.renderPaused, true) },
  { label: 'no renderer', term: { hasRenderer: false }, drawn: true, assert: (d) => assert.equal(d.hasRenderer, false) },
  { label: 'glLost', term: { useCanvas: true, glLost: true }, webgl: true, drawn: true, assert: (d) => assert.ok(d.glLost > 0, 'a lost GL context is reported') },
  { label: 'occluded', term: { occluded: true }, drawn: true, assert: (d) => assert.equal(d.occluded, true) },
  { label: 'hidden', term: { hidden: true }, drawn: true, assert: (d) => assert.equal(d.hidden, true) },
  { label: 'disconnected', term: { connected: false }, drawn: true, assert: (d) => assert.equal(d.elementConnected, false) },
  { label: 'renderer model unmoved (frozen renderer)', term: {}, drawn: false, assert: (d) => {
    assert.equal(d.drawnChanged, false, 'the renderer provably did not draw the character');
    assert.equal(d.drawnComparable, true, 'both reads answered for the same cells');
  } },
  { label: 'frozen WebGL renderer model', term: { useCanvas: true }, webgl: true, drawn: false, assert: (d) => {
    assert.equal(d.drawnChanged, false);
    assert.equal(d.drawnBy, 'webgl-model', 'the proof came from the renderer\'s own model');
  } },
];

// Drives ONE episode to the point where its echo painted, then closes the window. `drawn` decides
// whether the pane's renderer drew the characters, which is the whole distinction under test.
async function runEpisode(page, drawn, opts = {}) {
  const recorder = page.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-mine');
  recorder.noteInteractionPainted('s1', ['ix-mine']); // this episode's echo painted
  await tick();
  if (drawn) page.pane.setDrawn('prompt$ ab');
  page.pane.setBufferText('prompt$ ab');
  page.clock.advance(opts.episodeMs === undefined ? 2000 : opts.episodeMs);
  await tick();
  await tick();
}

for (const scenario of SUSPICIOUS_SCENARIOS) {
  test(`${scenario.label} with a changed buffer yields exactly one typed-not-visible`, async () => {
    const page = loadPage({ term: scenario.term, webgl: scenario.webgl === true });
    await runEpisode(page, scenario.drawn);

    const rows = rowsOf(page.diagnostics, 'typed-not-visible');
    assert.equal(rows.length, 1, `${scenario.label}: exactly one row`);
    assert.equal(rows[0].id, 's1');
    assert.equal(rows[0].s, page.session, 'the row goes through _recordTerminalGridClientDiagnostic with the session entry');
    assert.equal(rows[0].details.bufferChanged, true);
    assert.equal(rows[0].details.keysTyped, 1);
    assert.equal(rows[0].details.paintedReceiptsSinceKey, 1);
    assert.ok(typeof rows[0].details.drawnBy === 'string', 'the row names where the drawn proof came from');
    assert.ok(rows[0].details.changedBufCols > 0, `${scenario.label}: the buffer moved on a compared column`);
    assert.match(rows[0].details.bufferRegionHash, HASH_RE, 'the row carries a digest, never the row text');
    assert.ok(!JSON.stringify(rows[0].details).includes('prompt$'), 'no screen text in the row');
    scenario.assert(rows[0].details);
  });
}

test('a drawn glyph in the region with an otherwise healthy pane yields no row at all', async () => {
  const page = loadPage({ term: {} });
  await runEpisode(page, true);
  assert.deepEqual(rowsOf(page.diagnostics, 'typed-not-visible'), [], 'the renderer drew it: nothing to report');
});

test('an episode whose buffer row never moved yields no row (nothing was typed on screen or off it)', async () => {
  const page = loadPage({ term: { occluded: true } });
  const recorder = page.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-mine');
  recorder.noteInteractionPainted('s1', ['ix-mine']);
  await tick();
  page.clock.advance(2000);
  await tick();
  await tick();
  assert.deepEqual(rowsOf(page.diagnostics, 'typed-not-visible'), []);
});

// The meta-test. With the pre-fix rule restored (a painted receipt ends the episode), every
// broken-pane expectation above is unmet — which is exactly what the fix changes.
test('meta-test: under the old receipt-only end rule every broken-pane scenario goes unreported', async () => {
  for (const scenario of SUSPICIOUS_SCENARIOS) {
    const page = loadPage({ term: scenario.term, webgl: scenario.webgl === true });
    page.sandbox.CTMTypedPaintRecorder._setLegacyEndRule(true);
    await runEpisode(page, scenario.drawn);
    assert.equal(rowsOf(page.diagnostics, 'typed-not-visible').length, 0,
      `old rule: ${scenario.label} is silently ended by the painted receipt`);
  }
  // And the same scenarios DO report once the new rule is in force, so the meta-test is comparing
  // two real behaviours rather than two ways of doing nothing.
  for (const scenario of SUSPICIOUS_SCENARIOS) {
    const page = loadPage({ term: scenario.term, webgl: scenario.webgl === true });
    page.sandbox.CTMTypedPaintRecorder._setLegacyEndRule(false);
    await runEpisode(page, scenario.drawn);
    assert.equal(rowsOf(page.diagnostics, 'typed-not-visible').length, 1,
      `new rule: ${scenario.label} reports`);
  }
});

test('an unreadable drawn model is never read as a stale screen — no row on a healthy pane', async () => {
  // (a) The drawn model cannot be read at all (no render model to ask, no `.xterm-rows` row to read):
  // `drawnBy:'none'`, not comparable. The buffer moved and every structural flag is healthy, so nothing
  // may report — "I could not read the model" is not evidence that the screen is stale.
  const page = loadPage({ term: {} });
  page.pane.detachRows();
  await runEpisode(page, true);
  assert.deepEqual(rowsOf(page.diagnostics, 'typed-not-visible'), [],
    'an unreadable model -> only the structural flags may fire, and they are all healthy here');

  // (b) Only the KEY-side read is missing (the model was unreadable at key time and readable at the
  // end). The buffer moved; nothing structural is wrong.
  const lateKey = loadPage({ term: {} });
  const truth = lateKey.sandbox.CTMScreenTruth;
  const realSampleDrawn = truth.sampleDrawn;
  let calls = 0;
  truth.sampleDrawn = function (...args) {
    calls += 1;
    return calls === 1 ? null : realSampleDrawn.apply(this, args);
  };
  await runEpisode(lateKey, true);
  assert.ok(calls >= 2, 'both the key-time and the end drawn read ran');
  assert.deepEqual(rowsOf(lateKey.diagnostics, 'typed-not-visible'), [],
    'a key-time model read that never landed cannot make the episode suspicious');

  // Positive control: a comparable read whose cells did NOT move DOES report, and says so on the row.
  const comparable = loadPage({ term: {} });
  await runEpisode(comparable, false);
  const rows = rowsOf(comparable.diagnostics, 'typed-not-visible');
  assert.equal(rows.length, 1, 'two landed, equal drawn cells with a moved buffer is the incident');
  assert.equal(rows[0].details.drawnComparable, true);
  assert.equal(rows[0].details.drawnChanged, false);
  assert.equal(rows[0].details.changedDrawnCols, 0);
  assert.equal(rows[0].details.drawnBy, 'dom');
});

test('the existing typed-not-painted path is unchanged (an episode whose echo never painted)', async () => {
  const page = loadPage({ term: {} });
  const recorder = page.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-mine');
  page.clock.advance(2000);
  await tick();
  const rows = rowsOf(page.diagnostics, 'typed-not-painted');
  assert.equal(rows.length, 1, 'the typed-not-painted row still goes out on an unpainted echo');
  assert.equal(rows[0].details.keysSent, 1);
  assert.deepEqual(rowsOf(page.diagnostics, 'typed-not-visible'), [], 'and no typed-not-visible row is added');
});

// ---------------------------------------------------------------------------------------------
// The REGION comparison. Rule: the key sample and the end sample read the
// SAME cells, and the cursor cell (the one cell that blinks with no input) is never trusted.

test('region: a typed character at the key sample\'s own cursor cell reads as a screen CHANGE, so nothing is reported', async () => {
  // The cursor cell is where the next character lands. The echo paints the glyph there and moves the
  // cursor right; the pair must therefore read CHANGED — masking that cell as well would hide every
  // one-character episode (an earlier false positive was the opposite mistake).
  const page = loadPage({ term: { cursorX: 9 }, loadRecorder: false });
  const truth = page.sandbox.CTMScreenTruth;
  const key = await truth.sampleScreen(page.session, 's1');
  assert.equal(key.region.row, 0);
  assert.equal(key.region.startCol, 9, 'the region starts at the cursor: the cells the next characters land in');
  assert.equal(key.region.count, 16, 'at most SAMPLE_CELLS of them');
  assert.equal(key.cursorCol, 9, 'the cursor is on region.row, so its column is reported');
  // The drawn-model read of the same region, taken before the glyph is drawn.
  const drawnKey = truth.sampleDrawn(page.session, 's1');
  assert.equal(drawnKey.drawnBy, 'dom', 'a DOM-renderer pane reads its drawn model from the row element');
  assert.equal(drawnKey.drawnComparable, true);
  page.pane.setScreenText('prompt$ ax');
  page.pane.setBufferText('prompt$ ax');
  page.pane.state.cursorX = 10;
  const end = await truth.sampleScreen(page.session, 's1', key.region);
  const cmp = truth.compareSamples(key, end);
  assert.equal(cmp.comparable, true, 'both samples landed with the same cell count');
  assert.equal(cmp.screenChanged, true, 'the typed character IS a screen change');
  assert.ok(cmp.cmpCols.includes(9), 'the cell the key sample read as its cursor cell is compared');
  assert.ok(cmp.cmpCols.includes(10), 'the cursor moved, so no column is a blink cell and all 16 are compared');
  assert.equal(cmp.cmpCells, 16);
  assert.notEqual(end.cellHashes[0], key.cellHashes[0], 'that cell\'s hash is what moved');
  // The same question asked of the renderer's OWN MODEL (the drawn-model rule): the drawn cell moved too.
  const drawnEnd = truth.sampleDrawn(page.session, 's1', drawnKey.region);
  const drawnCmp = truth.compareDrawn(drawnKey, drawnEnd);
  assert.equal(drawnCmp.comparable, true);
  assert.equal(drawnCmp.drawnChanged, true, 'the renderer drew the glyph, so no row may go out');
  assert.ok(drawnCmp.cmpCols.includes(9), 'the cell the key read as its cursor cell is compared');
  assert.notEqual(drawnEnd.drawnCells[0], drawnKey.drawnCells[0], 'that cell\'s codepoint is what moved');

  // The same episode through the recorder: the screen moved, so no row.
  const recorded = loadPage({ term: { cursorX: 9 } });
  recorded.sandbox.CTMTypedPaintRecorder.noteKeyTyped('s1');
  recorded.sandbox.CTMTypedPaintRecorder.noteKeySent('s1', 'ix-1');
  recorded.sandbox.CTMTypedPaintRecorder.noteInteractionPainted('s1', ['ix-1']);
  await tick();
  recorded.pane.setDrawn('prompt$ ax');
  recorded.pane.setBufferText('prompt$ ax');
  recorded.pane.state.cursorX = 10;
  recorded.clock.advance(2000);
  await tick();
  await tick();
  assert.deepEqual(rowsOf(recorded.diagnostics, 'typed-not-visible'), [], 'a painted key is not the incident');
});

test('region: a buffer change the renderer never drew yields exactly one row', async () => {
  // The echo reached the BUFFER and never reached the SCREEN: the cursor moved right (as the local echo
  // moves it) and the renderer's own model of the cells did not move. That is the incident, and the
  // moved-to cell is compared.
  const page = loadPage({ term: { cursorX: 9 } });
  const recorder = page.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-1');
  recorder.noteInteractionPainted('s1', ['ix-1']);
  await tick();                                            // the key-time drawn read and buffer read land
  page.pane.setBufferText('prompt$ ax');                   // the buffer moved ...
  page.pane.state.cursorX = 10;                            // ... and the cursor moved off the cell
  page.clock.advance(2000);
  await tick();
  await tick();
  const rows = rowsOf(page.diagnostics, 'typed-not-visible');
  assert.equal(rows.length, 1, 'exactly one row');
  assert.equal(rows[0].details.bufferChanged, true);
  assert.equal(rows[0].details.drawnChanged, false, 'the renderer did not draw this key');
  assert.equal(rows[0].details.drawnComparable, true, 'both drawn reads answered for the same cells');
  assert.equal(rows[0].details.drawnBy, 'dom');
  assert.equal(rows[0].details.changedDrawnCols, 0);
  assert.equal(rows[0].details.cmpCells, 16, 'the cursor moved, so no column is a blink cell in both reads');
  assert.equal(rows[0].details.changedBufCols, 1, 'one compared column\'s buffer text moved');
  assert.equal(rows[0].details.regionCount, 16);
  assert.match(rows[0].details.bufferRegionHash, HASH_RE, 'the row carries the region digest, never its text');
  assert.ok(!JSON.stringify(rows[0].details).includes('prompt$'), 'no screen text in the row');
});

test('the drawn-model rule: a FROZEN renderer reports exactly one row with drawnChanged:false', async () => {
  // The frozen-renderer shape: the render service is paused (`_renderService._isPaused = true`), the buffer and
  // the cursor move exactly as a local echo moves them, and the glyph is never drawn. The row must name
  // the proof: buffer moved, renderer did not.
  const page = loadPage({ term: { cursorX: 9 } });
  const recorder = page.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-1');
  recorder.noteInteractionPainted('s1', ['ix-1']);
  await tick();
  page.pane.setBufferText('prompt$ ax'); // the buffer moved ...
  page.pane.state.cursorX = 10;          // ... and the cursor moved off the cell ...
  page.state.paused = true;              // ... with the render service paused: nothing was drawn.
  page.clock.advance(2000);
  await tick();
  await tick();
  const rows = rowsOf(page.diagnostics, 'typed-not-visible');
  assert.equal(rows.length, 1, 'exactly one row');
  assert.equal(rows[0].details.bufferChanged, true);
  assert.equal(rows[0].details.drawnChanged, false, 'the renderer provably did not draw the character');
  assert.equal(rows[0].details.renderPaused, true);
  assert.ok(rows[0].details.changedBufCols > 0);

  // The same shape with the renderer DETACHED: no drawn model at all, so the row rests on the
  // structural flag (`hasRenderer === false`) and says the model was unreadable rather than unchanged.
  const detached = loadPage({ term: { cursorX: 9, hasRenderer: false } });
  const rec2 = detached.sandbox.CTMTypedPaintRecorder;
  rec2.noteKeyTyped('s1');
  rec2.noteKeySent('s1', 'ix-1');
  rec2.noteInteractionPainted('s1', ['ix-1']);
  await tick();
  detached.pane.detachRows();
  detached.pane.setBufferText('prompt$ ax');
  detached.pane.state.cursorX = 10;
  detached.clock.advance(2000);
  await tick();
  await tick();
  const rows2 = rowsOf(detached.diagnostics, 'typed-not-visible');
  assert.equal(rows2.length, 1, 'exactly one row');
  assert.equal(rows2[0].details.bufferChanged, true);
  assert.equal(rows2[0].details.drawnChanged, false);
  assert.equal(rows2[0].details.drawnComparable, false, 'no model could be read');
  assert.equal(rows2[0].details.drawnBy, 'none');
  assert.equal(rows2[0].details.hasRenderer, false);
});

test('region: a cursor-cell-only flip (blink) is never read as a screen change and never reports', async () => {
  const page = loadPage({ term: {} });
  const truth = page.sandbox.CTMScreenTruth;
  const region = { row: 0, startCol: 4, count: 16 };
  const base = { region: region, cursorCol: 4, cellHashes: [], cellBufHashes: [] };
  for (let i = 0; i < region.count; i += 1) {
    base.cellHashes.push(truth._fnv1aText('cell-' + i));
    // The probe-only rule needs BOTH sides' buffer digests: the buffer text of these columns never moved.
    base.cellBufHashes.push(truth._fnv1aText('buf-' + i));
  }
  // The SAME column is the cursor column at both times; only that cell flips (the cursor blinking).
  const first = { region: region, cursorCol: 4, cellHashes: base.cellHashes.slice(), cellBufHashes: base.cellBufHashes.slice() };
  const second = { region: region, cursorCol: 4, cellHashes: base.cellHashes.slice(), cellBufHashes: base.cellBufHashes.slice() };
  second.cellHashes[0] = truth._fnv1aText('cursor-block');
  const cmp = truth.compareSamples(first, second);
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.screenChanged, false, 'the blink cell is masked at both times');
  assert.equal(cmp.cmpCells, 15);
  assert.ok(!cmp.cmpCols.includes(4));
  // The drawn-model pair masks the same cell — the cursor block is never drawn-model proof.
  const drawnCells = Array.from({ length: region.count }, (_, i) => 65 + i);
  const dFirst = { region: region, cursorCol: 4, drawnComparable: true, drawnCells: drawnCells.slice() };
  const dSecond = { region: region, cursorCol: 4, drawnComparable: true, drawnCells: drawnCells.slice() };
  dSecond.drawnCells[0] = 90; // the same column flips
  const dCmp = truth.compareDrawn(dFirst, dSecond);
  assert.equal(dCmp.comparable, true);
  assert.equal(dCmp.drawnChanged, false, 'the blink cell is masked on the drawn pair too');
  assert.equal(dCmp.cmpCells, 15);
  assert.ok(!dCmp.cmpCols.includes(4));
  // And with no buffer change the recorder reports nothing at all.
  const recorder = page.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-1');
  recorder.noteInteractionPainted('s1', ['ix-1']);
  await tick();
  page.clock.advance(2000);
  await tick();
  await tick();
  assert.deepEqual(rowsOf(page.diagnostics, 'typed-not-visible'), [], 'a blink is not the incident');
});

test('region: a region crossing the right edge is clamped to the pane', async () => {
  const page = loadPage({ term: { useCanvas: true, cols: 80, cursorX: 78 }, webgl: true, loadRecorder: false });
  const truth = page.sandbox.CTMScreenTruth;
  const sample = await truth.sampleScreen(page.session, 's1', { row: 0, startCol: 78, count: 16 });
  assert.equal(sample.region.row, 0);
  assert.equal(sample.region.startCol, 78);
  assert.equal(sample.region.count, 2, 'only the 2 columns that exist are read');
  assert.equal(sample.cellHashes.length, 2, 'one hash per clamped cell');
  assert.equal(page.pane.readPixelsCalls.length, 1, 'the whole region is ONE readPixels');
  assert.equal(page.pane.readPixelsCalls[0].px, 780, 'the read starts at the region\'s first column');
  assert.equal(page.pane.readPixelsCalls[0].pw, 20, '2 cells x 10 px');
  assert.equal(page.pane.readPixelsCalls[0].ph, 20, 'one device cell tall');
  assert.equal(sample.cursorCol, 78, 'the cursor is on the region\'s row, so its column is reported');

  // The buffer read of the same region is clamped identically and reports one entry per cell.
  const cells = truth.bufferCells(page.session, 's1', { row: 0, startCol: 78, count: 16 });
  assert.equal(cells.region.startCol, 78);
  assert.equal(cells.region.count, 2, 'the buffer read is clamped identically');
  assert.equal(cells.cells.length, 2);
  assert.match(cells.hash, HASH_RE);

  // The drawn model of the same region is clamped identically and comes from the addon's
  // renderer model (the pane has one), one codepoint per region column.
  const drawn = truth.modelCells(page.session, 's1', { row: 0, startCol: 78, count: 16 });
  assert.equal(drawn.region.count, 2);
  assert.equal(drawn.by, 'webgl-model', 'the pane has an attached addon, so its renderer model answers');
  assert.equal(drawn.cells.length, 2);
  assert.match(drawn.hash, HASH_RE);
});

// ---------------------------------------------------------------------------------------------
// The GL read is addressed with xterm's OWN device geometry
// (`dimensions.device.cell` / `dimensions.device.canvas`, cited in the module), not `css.cell * dpr`
// and not `canvas.width / cols`. A FRACTIONAL device cell width is the case an earlier read got wrong.

test('the device-geometry rule: the pixel read uses the device cell geometry and floor() column boundaries', async () => {
  // 9.6 px per device cell: `i * round(9.6)` would put column 2 at 20 and column 5 at 50, drifting a
  // whole cell by column 5 — exactly an earlier mis-addressing (blank columns diffed one cell over).
  const page = loadPage({ term: { useCanvas: true, deviceCellW: 9.6, cursorX: 2 }, webgl: true, loadRecorder: false });
  const truth = page.sandbox.CTMScreenTruth;
  const region = { row: 0, startCol: 2, count: 3 };
  const first = await truth.sampleScreen(page.session, 's1', region);
  assert.equal(first.sampledBy, 'gl');
  assert.equal(first.cellHashes.length, 3, 'one hash per region cell');
  assert.equal(page.pane.readPixelsCalls.length, 1, 'the whole region is ONE readPixels');
  const call = page.pane.readPixelsCalls[0];
  assert.equal(call.px, Math.floor(2 * 9.6), 'column c starts at floor(c * deviceCellW)');
  assert.equal(call.pw, Math.floor(5 * 9.6) - Math.floor(2 * 9.6), 'the block is the floor() difference');
  assert.equal(call.ph, 20, 'one device cell tall');
  assert.equal(call.py, 480 - Math.floor(1 * 20), 'row r sits at deviceCanvasH - floor((r+1) * deviceCellH)');

  // Paint ONE device column (index 1 of the region = column 3) and nothing else: exactly that hash moves.
  page.pane.setPixelCol(3, 0x11);
  const second = await truth.sampleScreen(page.session, 's1', region);
  assert.notEqual(second.cellHashes[1], first.cellHashes[1], 'the painted column is the changed hash');
  assert.equal(second.cellHashes[0], first.cellHashes[0], 'its neighbours did not move');
  assert.equal(second.cellHashes[2], first.cellHashes[2]);
});

test('the device-geometry rule: the read\'s ROW comes from the device cell height, bottom-left GL origin', async () => {
  const page = loadPage({ term: { useCanvas: true, deviceCellH: 19.5, rows: 24, cursorY: 2 }, webgl: true, loadRecorder: false });
  const truth = page.sandbox.CTMScreenTruth;
  const sample = await truth.sampleScreen(page.session, 's1', { row: 2, startCol: 0, count: 1 });
  assert.equal(sample.region.row, 2);
  assert.equal(page.pane.readPixelsCalls.length, 1);
  const call = page.pane.readPixelsCalls[0];
  assert.equal(call.px, 0);
  assert.equal(call.pw, 10);
  assert.equal(call.ph, Math.floor(3 * 19.5) - Math.floor(2 * 19.5), 'the row block is the floor() difference');
  // deviceCanvasH = 19.5 * 24 = 468; row 2 occupies device y [39, 58), i.e. GL y [468-58, 468-39).
  assert.equal(call.py, Math.floor(19.5 * 24) - Math.floor(3 * 19.5));
});

test('the device-geometry rule: a pane whose render service exposes no device geometry falls back to the DOM sample', async () => {
  // The read's own guard: an older/foreign render service must not invent a hash from `canvas.width`.
  const page = loadPage({ term: { useCanvas: true, deviceGeometry: false }, webgl: true, loadRecorder: false });
  const sample = await page.sandbox.CTMScreenTruth.sampleScreen(page.session, 's1');
  assert.equal(sample.sampledBy, 'dom', 'no device geometry -> the DOM row sample');
  assert.equal(page.pane.readPixelsCalls.length, 0, 'nothing was read out of an unaddressable buffer');
});

// ---------------------------------------------------------------------------------------------
// The PROBE's pixel pair is INFORMATIONAL ONLY — a screen change
// is a column whose BUFFER text moved AND whose pixels moved, and it never fires a row. The recorder's
// own rule asks the renderer's MODEL instead (the drawn-model rule; see the drawn-model tests below).

test('probe only: a whole-region pixel flip with no buffer change is not a screen change', async () => {
  const page = loadPage({ term: { useCanvas: true, cursorX: 9 }, webgl: true });
  const truth = page.sandbox.CTMScreenTruth;
  const key = await truth.sampleScreen(page.session, 's1');
  assert.equal(key.region.startCol, 9);
  assert.equal(key.region.count, 16);
  // The framebuffer redrew every column; the text and the buffer never moved (the cursor stays put, so
  // its own column is the one blink cell this pair masks).
  for (let col = key.region.startCol; col < key.region.startCol + key.region.count; col += 1) {
    page.pane.setPixelCol(col, 0x11);
  }
  const end = await truth.sampleScreen(page.session, 's1', key.region);
  const cmp = truth.compareSamples(key, end);
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.cmpCells, 15, 'the unmoved cursor column is masked at both sample times');
  assert.equal(cmp.changedPixCols, 15, 'every compared column\'s pixels moved');
  assert.equal(cmp.changedBufCols, 0, 'no column\'s buffer text moved');
  assert.equal(cmp.screenChanged, false, 'a redraw of unchanged text is not a screen change');

  // And the recorder reports nothing: nothing was typed onto the screen or off it. A FRESH page, so
  // the episode's own key read measures the untouched state the flip is measured against.
  const rec = loadPage({ term: { useCanvas: true, cursorX: 9 }, webgl: true });
  const recorder = rec.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-1');
  recorder.noteInteractionPainted('s1', ['ix-1']);
  await tick();
  for (let col = 9; col < 25; col += 1) rec.pane.setPixelCol(col, 0x33);
  rec.clock.advance(2000);
  await tick();
  await tick();
  assert.deepEqual(rowsOf(rec.diagnostics, 'typed-not-visible'), [], 'no buffer change -> no row');
});

test('the drawn-model rule: a drawn change anywhere in the region suppresses the row', async () => {
  // The rule is "the buffer moved and the renderer did NOT draw it". A region in which the renderer
  // drew something is not that case, even when the drawn change is not at the column the character
  // occupies: the drawn side is a whole-region question, and `changedDrawnCols` records how many
  // columns moved so the row is not the only place the distinction survives.
  const page = loadPage({ term: { useCanvas: true, cursorX: 9 }, webgl: true, loadRecorder: false });
  const truth = page.sandbox.CTMScreenTruth;
  const key = truth.sampleDrawn(page.session, 's1');
  page.pane.setBufferText('prompt$ ax');  // the typed character reached the buffer at column 9
  page.pane.state.cursorX = 10;           // and the cursor moved off the cell
  page.pane.setModelText('prompt$ ax');   // the renderer drew the glyph
  const end = truth.sampleDrawn(page.session, 's1', key.region);
  const cmp = truth.compareDrawn(key, end);
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.cmpCells, 16, 'the cursor moved, so no column is masked');
  assert.equal(cmp.changedDrawnCols, 1, 'one column\'s drawn cell moved');
  assert.equal(cmp.drawnChanged, true, 'the renderer drew it, so nothing is reported');

  // The same shape through the recorder, on its own page so the key read sees the pre-change state.
  const rec = loadPage({ term: { useCanvas: true, cursorX: 9 }, webgl: true });
  const recorder = rec.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-1');
  recorder.noteInteractionPainted('s1', ['ix-1']);
  await tick();
  rec.pane.setBufferText('prompt$ ax');
  rec.pane.state.cursorX = 10;
  rec.pane.setModelText('prompt$ ax');
  rec.clock.advance(2000);
  await tick();
  await tick();
  assert.deepEqual(rowsOf(rec.diagnostics, 'typed-not-visible'), [], 'the renderer drew it -> no row');
});

test('the drawn-model rule: a buffer change the renderer did draw reports nothing', async () => {
  // The healthy case, read from the renderer model: the glyph is in the model, the buffer moved, and
  // the pane is healthy, so there is nothing to report.
  const page = loadPage({ term: { useCanvas: true, cursorX: 9 }, webgl: true, loadRecorder: false });
  const truth = page.sandbox.CTMScreenTruth;
  const key = truth.sampleDrawn(page.session, 's1');
  assert.equal(key.drawnBy, 'webgl-model');
  page.pane.setDrawn('prompt$ ax');       // the glyph reached the screen
  page.pane.setBufferText('prompt$ ax');
  page.pane.state.cursorX = 10;
  const end = truth.sampleDrawn(page.session, 's1', key.region);
  const cmp = truth.compareDrawn(key, end);
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.changedDrawnCols, 1);
  assert.equal(cmp.drawnChanged, true, 'the renderer drew the glyph');
  assert.equal(page.pane.readPixelsCalls.length, 0, 'typing never calls readPixels');

  const rec = loadPage({ term: { useCanvas: true, cursorX: 9 }, webgl: true });
  const recorder = rec.sandbox.CTMTypedPaintRecorder;
  recorder.noteKeyTyped('s1');
  recorder.noteKeySent('s1', 'ix-1');
  recorder.noteInteractionPainted('s1', ['ix-1']);
  await tick();
  rec.pane.setDrawn('prompt$ ax');
  rec.pane.setBufferText('prompt$ ax');
  rec.pane.state.cursorX = 10;
  rec.clock.advance(2000);
  await tick();
  await tick();
  assert.deepEqual(rowsOf(rec.diagnostics, 'typed-not-visible'), [], 'a drawn key is not the incident');
});

test('the live probe reads its ONE region twice — the second sample is never re-anchored on the moved cursor', async () => {
  const page = loadPage({ term: { useCanvas: true, cursorX: 0 }, webgl: true, loadRecorder: false });
  const sent = [];
  page.sandbox.CTMScreenTruth.handleProbeRequest({ id: 's1', requestId: 'req-region' }, (msg) => sent.push(msg));
  await tick();          // the first sample resolved and the 1000 ms gap timer is armed
  page.pane.state.cursorX = 5; // the pane moved between the two samples
  page.clock.advance(1000);
  await tick();
  await tick();
  assert.equal(page.pane.readPixelsCalls.length, 2, 'one read per sample');
  assert.deepEqual(page.pane.readPixelsCalls[0], page.pane.readPixelsCalls[1],
    'both samples read the SAME cells (the region computed at the first sample)');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].details.regionCount, 16);
  assert.equal(sent[0].details.cmpCells, 16, 'the cursor moved, so no column is a blink cell in both samples');
  assert.equal(sent[0].details.screenChanged, false, 'an unmoved framebuffer is not a change');
  assert.equal(sent[0].details.drawnBy, 'webgl-model', 'the pane has an addon, so its render model answers');
  assert.equal(sent[0].details.drawnComparable, true);
  assert.equal(sent[0].details.drawnChanged, false, 'the render model did not move either');
});

// ---------------------------------------------------------------------------------------------
// The frozen page line count

test('public/index.html did not grow past its frozen line count', () => {
  const text = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const lines = text.split('\n');
  // readFileSync's text ends with a trailing newline, so `wc -l`'s count is lines.length - 1.
  const count = lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  assert.ok(count <= INDEX_HTML_LINE_CEILING,
    `public/index.html is ${count} lines, above the frozen ceiling ${INDEX_HTML_LINE_CEILING}: `
    + 'the screen-truth edits must stay appended to existing lines');
  assert.ok(text.includes('js/terminal/screen-truth.js'), 'the page still loads the screen-truth module');
  assert.ok(text.includes("case 'screen-probe-request'"), 'the page still routes the live probe request');
});

// ---------------------------------------------------------------------------------------------
// The page handler for the live probe

test('handleProbeRequest: two samples 1000 ms apart become ONE flat client-diag row', async () => {
  const page = loadPage({ term: {} });
  const sent = [];
  page.sandbox.CTMScreenTruth.handleProbeRequest({ id: 's1', requestId: 'req-1' }, (msg) => sent.push(msg));
  await tick();             // the first sample's `.then` runs and arms the 1000 ms gap
  page.clock.fireFrames();  // the rAF fired within 500 ms -> rafAlive true
  page.pane.setScreenText('prompt$ ab'); // the pane moved between the two samples
  page.pane.setBufferText('prompt$ ab');
  page.clock.advance(1000);
  await tick();
  await tick();

  assert.equal(sent.length, 1, 'exactly one reply');
  const msg = sent[0];
  assert.equal(msg.type, 'client-diag');
  assert.equal(msg.id, 's1');
  assert.equal(msg.event, 'screen-probe');
  assert.equal(msg.details.requestId, 'req-1');
  assert.equal(msg.details.screenChanged, true, 'the two samples differ');
  assert.match(msg.details.screenHash1, HASH_RE);
  assert.match(msg.details.screenHash2, HASH_RE);
  assert.notEqual(msg.details.screenHash1, msg.details.screenHash2);
  assert.equal(msg.details.sampledBy, 'dom');
  // The probe carries the drawn-model pair beside the informational pixel pair.
  assert.equal(msg.details.drawnBy, 'dom');
  assert.equal(msg.details.drawnComparable, true);
  assert.equal(msg.details.drawnChanged, true, 'the renderer drew the change');
  assert.equal(msg.details.changedDrawnCols, 1, 'exactly the column the character landed on');
  assert.equal(msg.details.rafAlive, true);
  // The reply carries its own buffer digest — FNV-1a over the SAME region's per-cell
  // buffer texts, never the text itself. The region is the first sample's (`{row:0,startCol:0,
  // count:16}` for an 80-col pane at the origin).
  const regionCells = [];
  for (let i = 0; i < 16; i += 1) regionCells.push(i < 'prompt$ ab'.length ? 'prompt$ ab'.charAt(i) : '');
  assert.match(msg.details.bufferRegionHash, HASH_RE);
  assert.equal(msg.details.bufferRegionHash,
    page.sandbox.CTMScreenTruth._fnv1aText(regionCells.join('\u0000')),
    'bufferRegionHash is FNV-1a over the region\'s buffer cell texts');
  for (const key of PROBE_KEYS) assert.ok(key in msg.details, `the reply carries the probe field ${key}`);
  assert.ok(!JSON.stringify(msg).includes('prompt$'), 'the reply carries digests, never screen text');
  assert.equal(page.clock.pendingTimers(), 0, 'the probe left no timer behind');
});

test('handleProbeRequest: equal samples report screenChanged false, and a late rAF reports rafAlive false', async () => {
  const page = loadPage({ term: {} });
  const sent = [];
  page.sandbox.CTMScreenTruth.handleProbeRequest({ id: 's1', requestId: 'req-2' }, (msg) => sent.push(msg));
  await tick(); // the first sample resolved; the 1000 ms gap timer is armed
  page.clock.advance(600);
  page.clock.fireFrames(); // fired, but 600 ms > the 500 ms deadline
  page.clock.advance(400);
  await tick();
  await tick();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].details.screenChanged, false, 'the pane never moved');
  assert.equal(sent[0].details.screenHash1, sent[0].details.screenHash2);
  assert.equal(sent[0].details.drawnChanged, false, 'the renderer drew nothing new');
  assert.equal(sent[0].details.drawnComparable, true);
  assert.equal(sent[0].details.rafAlive, false, 'a frame later than 500 ms is not proof the page composites');
});

test('handleProbeRequest: the rafAlive frame is requested through requestOwnerFrame (never a bare rAF)', async () => {
  const page = loadPage({ term: {} });
  // Wrap the page's real primitive: the module reads the global at call time, so this records how the
  // probe schedules its frame while frame-slot's own coalescing (and its requestAnimationFrame call)
  // still runs.
  const calls = [];
  const realRequestOwnerFrame = page.sandbox.requestOwnerFrame;
  assert.equal(typeof realRequestOwnerFrame, 'function', 'the page loads core/frame-slot.js as a global');
  page.sandbox.requestOwnerFrame = (owner, slotKey, fn, opts) => {
    calls.push({ owner, slotKey, fn: typeof fn, opts });
    return realRequestOwnerFrame(owner, slotKey, fn, opts);
  };
  const sent = [];
  page.sandbox.CTMScreenTruth.handleProbeRequest({ id: 's1', requestId: 'req-raf' }, (msg) => sent.push(msg));

  assert.equal(calls.length, 1, 'the probe requests exactly one frame');
  assert.equal(typeof calls[0].owner, 'object', 'through a slot owner, not the bare global rAF');
  assert.equal(calls[0].slotKey, '_probeRaf');
  assert.equal(calls[0].fn, 'function');
  assert.equal(page.clock.pendingFrames(), 1, 'and it is a real frame in the page frame queue');

  page.clock.fireFrames();
  await tick();
  page.clock.advance(1000);
  await tick();
  await tick();
  assert.equal(sent.length, 1, 'the probe still answers');
  assert.equal(sent[0].details.rafAlive, true, 'the frame fired inside the 500 ms deadline');
});

test('handleProbeRequest: a malformed request never throws into the WS switch', () => {
  const page = loadPage({ term: {} });
  const send = () => { throw new Error('should not be called'); };
  assert.doesNotThrow(() => page.sandbox.CTMScreenTruth.handleProbeRequest(null, send));
  assert.doesNotThrow(() => page.sandbox.CTMScreenTruth.handleProbeRequest({ id: 's1' }, send), 'no requestId: nothing to answer');
  assert.doesNotThrow(() => page.sandbox.CTMScreenTruth.handleProbeRequest({ id: 'ghost', requestId: 'r' }, send), 'an unknown session: nothing to sample');
});
