'use strict';
// @test-inputs: ../public/js/row-join.js ../public/js/history-painted-rows.js ../public/js/history-scroller.js ../public/js/history-page-fetch.js ../public/js/history-seam-rejoin.js ../public/js/history-app-seam.js ../public/js/terminal-history-viewport.js

// The pure core of the history viewport (public/js/terminal-history-viewport.js).
//
// These cover the arithmetic the DOM controller depends on: the archive/live seam,
// scroll -> absolute-row-range mapping, page retention, and gap markers. Every one of
// them fails if its fix is reverted (they are not "the implementation restated": each
// asserts a property the naive implementation gets wrong -- overlap subtraction,
// clamping at the newest row, retention window, and the "never stitch a hole" rule).

const { test, mock } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const HRP = require('../public/js/history-reader-park.js');
const HistoryTranscriptPagesDirect = require('../public/js/history-transcript-pages.js');
// `_mountOverlay` is the ONLY place `Controller#active` becomes true, entry failures beacon
// instead of leaving the failure silent, and the module `exit()` routes through
// return-to-live. Sandboxed the same way as "history overlay paint resolves..." above, since
// `hasDom` is frozen at first `require()` time and this suite's top-of-file `require` runs
// with no `document` defined.
function sandboxedViewportModule(fetchImpl) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  // _loadOlderTranscriptWindow now delegates its body-apply step to
  // history-app-seam.js -- load it into this same sandbox (see appViewSandbox's own note).
  const appSeamSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-app-seam.js'), 'utf8');
  const sandbox = {
    console, setTimeout, clearTimeout,
    document: {
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, append() {}, appendChild() {}, addEventListener() {} }),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    // Minimal real write path (matches the call-time resolution test above pins) so any
    // test that drives an actual paint (`_renderTranscript`, `_queueAcknowledgedPaint`) has a
    // working writer without needing its own bespoke vm context.
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryReaderPark: require('../public/js/history-reader-park.js'),
    // Only present when a caller actually needs the transcript
    // fetch path (_loadOlderTranscriptWindow/_transcriptProbe) -- every other test keeps
    // exercising refreshBounds/refreshBounds-adjacent code through its own mocks, same as
    // before, and gets the loud "no fetch wired" failure if it forgot to.
    fetch: fetchImpl || (() => Promise.reject(new Error('sandboxedViewportModule: no fetch wired for this test'))),
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-page-fetch.js'), 'utf8'), sandbox, { filename: 'history-page-fetch.js' }); // The seam's page fetch
  // The seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-seam-rejoin.js'), 'utf8'), sandbox, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(appSeamSource, sandbox, { filename: 'history-app-seam.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' }); // The seam's page landings anchor through it
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });
  return sandbox.TerminalHistoryViewport;
}
// ===========================================================================
// Wheel-history overlay regression:
// The top-edge refusal truth table.
//
// The failure this guards: a Codex session cold-resumed with blank rows
// appended to its archive. At the top of its buffer `handleLiveWheel` refused FOREVER
// ('archive-seam-unlocated') with no chip, no toast, no beacon and nothing in
// session_diagnostics -- and `decideHistorySource`/`archiveCovers` judged coverage by ROW
// COUNT, so the transcript fallback never ran either. Each test below pins one cell of the
// {reason} -> {chip | toast | transcript attempt} + "exactly one beacon reason" table that
// makes that state unreachable.
// ===========================================================================

// A DOM stub rich enough for the affordance chip (dataset/setAttribute/appendChild/remove)
// and a recording `_noteHistoryEntryFailed`, so the chip-vs-toast half of the table is
// driven through the REAL Controller methods rather than asserted on the pure helper alone.
function refusalDomEl(tag) {
  return {
    tagName: tag,
    style: {},
    dataset: {},
    attrs: {},
    children: [],
    parentNode: null,
    className: '',
    textContent: '',
    classList: { add() {}, remove() {} },
    setAttribute(key, value) { this.attrs[key] = value; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) {
      const at = this.children.indexOf(child);
      if (at >= 0) this.children.splice(at, 1);
      child.parentNode = null;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    querySelector() { return null; },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    blur() {},
  };
}
// The "known total 0 refuses without fetching" test is retired -- the v2
// route has no total-count field at all, so `_enterTranscript` no longer has (or needs) a
// fetch guard; the "unknown total => try, then refuse on an actually empty first
// window" is the ONLY refusal path now, covered by the two tests above.


// ===========================================================================
// the app-view seam -- enterAboveApp/exitToApp/prefetchNextSegment/showBoundaryChip. Sandboxed
// the same way as the refusal suite above (hasDom is frozen at the top-of-file require),
// extended with a `Terminal` global (a minimal fake ephemeral history Terminal -- no real
// xterm rendering needed to exercise the fetch/mount/chip/exit plumbing) and a `fetch` this
// suite controls per test.
// ===========================================================================

function FakeHistoryTerminal(opts) {
  this.cols = opts.cols; this.rows = opts.rows; this.options = {};
}
FakeHistoryTerminal.prototype.open = function open() {};
FakeHistoryTerminal.prototype.resize = function resize(cols, rows) { this.cols = cols; this.rows = rows; };
FakeHistoryTerminal.prototype.write = function write(data, cb) { if (cb) cb(); };
FakeHistoryTerminal.prototype.dispose = function dispose() {};
function appViewSandbox(fetchImpl) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  // enterAboveApp/exitToApp/prefetchNextSegment/showBoundaryChip moved to
  // history-app-seam.js -- it must run IN THIS SAME sandbox (not be `require()`d from the
  // outer Node realm) so its own `hasDom`/`document`/`fetch` bind to the sandbox's fakes,
  // not the outer (DOM-less) process's.
  const appSeamSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-app-seam.js'), 'utf8');
  const toasts = [];
  const sandbox = {
    console, setTimeout, clearTimeout, Date,
    document: {
      createElement: (tag) => refusalDomEl(tag),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryWindowCore: require('../public/js/history-window-core.js'),
    LiveRowsSerializer: require('../public/js/live-rows-serializer.js'),
    HistoryReaderPark: require('../public/js/history-reader-park.js'),
    Terminal: FakeHistoryTerminal,
    fetch: fetchImpl || (() => Promise.reject(new Error('appViewSandbox: no fetch wired for this test'))),
    // `reasonText` is the toast copy's own reason suffix (runtime-13.js appends ` — <reasonText>`);
    // recorded so a test can assert the copy is unchanged, not just which code refused.
    _noteHistoryEntryFailed: (session, errorCode, reasonText) => { toasts.push({ session, errorCode, reasonText }); return true; },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-page-fetch.js'), 'utf8'), sandbox, { filename: 'history-page-fetch.js' }); // The seam's page fetch
  // The seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-seam-rejoin.js'), 'utf8'), sandbox, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(appSeamSource, sandbox, { filename: 'history-app-seam.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' }); // The seam's page landings anchor through it
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });
  return { HV: sandbox.TerminalHistoryViewport, HistoryAppSeam: sandbox.HistoryAppSeam, toasts };
}
/** A live-pane stub shaped like a mouse-claiming alt-screen (Claude fullscreen) session. */
function appViewLive() {
  const container = refusalDomEl('div');
  const xtermEl = refusalDomEl('div');
  container.querySelector = (sel) => (sel === '.xterm' ? xtermEl : null);
  return {
    container,
    term: {
      cols: 80, rows: 24,
      // getLine returns null for every row -- serializeLiveRows then yields `rows` empty
      // strings (right LENGTH, blank content), enough to exercise enterContinuous's own
      // geometry math without a real xterm cell grid.
      buffer: { active: { type: 'alternate', viewportY: 0, baseY: 0, getLine: () => null } },
      blur() {}, focus() {},
    },
  };
}
// ===========================================================================
// enterContinuous mounts the history band IN FLOW above
// the live `.xterm` inside the pane's native `.ctm-term-scroller`. Nothing is translated or
// copied; scrollTop is the one coordinate. The sandbox below loads history-scroller.js next to
// the seam + viewport modules, with a hand-rolled element tree whose scroller clamps scrollTop
// like a browser does (a fake `.ctm-term-scroller` with a scrollHeight of spacer + pane).
// ===========================================================================

function FakeHistoryTerminalRecording(opts) { FakeHistoryTerminal.call(this, opts); this.writes = []; }
FakeHistoryTerminalRecording.prototype = Object.create(FakeHistoryTerminal.prototype);
FakeHistoryTerminalRecording.prototype.write = function write(data, cb) { this.writes.push(data); if (cb) cb(); };
const RecordingHistoryTerminal = FakeHistoryTerminalRecording;
// Like refusalDomEl, but addEventListener/removeEventListener are REAL -- the overlay's
// wheel/keydown listeners need to be captured so these tests can invoke them directly, the
// same way a real browser dispatch would.
function wiredDomEl(tag) {
  const el = refusalDomEl(tag);
  el._listeners = {};
  el.addEventListener = function (type, fn) { (el._listeners[type] = el._listeners[type] || []).push(fn); };
  el.removeEventListener = function (type, fn) {
    const list = el._listeners[type];
    if (!list) return;
    const at = list.indexOf(fn);
    if (at >= 0) list.splice(at, 1);
  };
  return el;
}
// Element tree with class-based querySelector, so container.querySelector('.ctm-term-scroller')
// and scroller.querySelector('.xterm') resolve exactly like the real DOM does for these two.
function paneEl(tag) {
  const el = wiredDomEl(tag);
  el.querySelector = function (sel) {
    const cls = String(sel).replace(/^\./, '');
    for (const child of el.children) {
      if (child.className === cls) return child;
      const deep = child.querySelector ? child.querySelector(sel) : null;
      if (deep) return deep;
    }
    return null;
  };
  return el;
}
/** A live pane: container > .ctm-term-scroller (browser-style scrollTop clamping) > .xterm. */
function nativeLive({ term, pane = 432 } = {}) {
  const container = paneEl('div');
  const scroller = paneEl('div');
  scroller.className = 'ctm-term-scroller';
  const xtermEl = paneEl('div');
  xtermEl.className = 'xterm';
  xtermEl.style.flex = '1'; xtermEl.style.height = '0';
  scroller.appendChild(xtermEl); container.appendChild(scroller);
  let top = 0;
  scroller.clientHeight = pane;
  Object.defineProperty(scroller, 'scrollHeight', { get() {
    const spacer = scroller.children.find((ch) => ch.className === 'ctm-history-spacer');
    return (spacer ? parseFloat(spacer.style.height) || 0 : 0) + pane + Math.min(0, parseFloat(xtermEl.style.marginTop) || 0); // the live element's negative margin (the clip) shortens the scrollable height, as in a browser: the max scrollTop is REST
  } });
  scroller.scrollWrites = 0;
  Object.defineProperty(scroller, 'scrollTop', {
    get() { return top; },
    set(v) { scroller.scrollWrites += 1; top = Math.max(0, Math.min(scroller.scrollHeight - pane, Number(v) || 0)); },
  });
  scroller.scrollBy = ({ top: dy }) => { scroller.scrollTop = scroller.scrollTop + dy; };
  scroller.scrollTo = ({ top: y }) => { scroller.scrollTop = y; };
  const liveTerm = term || {
    cols: 80, rows: 24,
    buffer: { active: { type: 'alternate', viewportY: 0, baseY: 0, getLine: () => null } },
    writeSubscriptions: 0, onWriteParsed() { liveTerm.writeSubscriptions += 1; return { dispose() {} }; }, // the reader must never subscribe
    inputs: [], input(data, user) { liveTerm.inputs.push([data, user]); },
  };
  liveTerm.blur = liveTerm.blur || (() => {});
  liveTerm.focus = liveTerm.focus || (() => {});
  return { container, scroller, xtermEl, term: liveTerm };
}
function nativeSandbox(fetchImpl, TerminalCtor) {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8');
  const box = {
    console, setTimeout, clearTimeout, Date,
    document: { createElement: (tag) => paneEl(tag), getElementById: () => null, head: { appendChild() {} } },
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryWindowCore: require('../public/js/history-window-core.js'),
    LiveRowsSerializer: require('../public/js/live-rows-serializer.js'),
    HistoryReaderPark: require('../public/js/history-reader-park.js'),
    Terminal: TerminalCtor || RecordingHistoryTerminal,
    fetch: fetchImpl || (() => Promise.reject(new Error('nativeSandbox: no fetch wired'))),
    _noteHistoryEntryFailed: () => true,
  };
  vm.createContext(box);
  vm.runInContext(read('row-join.js'), box, { filename: 'row-join.js' });
  vm.runInContext(read('history-painted-rows.js'), box, { filename: 'history-painted-rows.js' });
  vm.runInContext(read('history-scroller.js'), box, { filename: 'history-scroller.js' });
  vm.runInContext(read('history-page-fetch.js'), box, { filename: 'history-page-fetch.js' }); // The seam's page fetch
  // The seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(read('history-seam-rejoin.js'), box, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(read('history-app-seam.js'), box, { filename: 'history-app-seam.js' });
  vm.runInContext(read('terminal-history-viewport.js'), box, { filename: 'terminal-history-viewport.js' });
  return box;
}
const tailPage = (n) => ({ ok: true, rows: Array.from({ length: n }, (_, i) => 'row ' + i), olderCursor: null, reachedStart: true });
// ===========================================================================
// Reader geometry: the `_buildDom` ResizeObserver callback is a RE-MEASURE
// event, not an archive-window event. A fake `ResizeObserver` that captures its
// callback lets these tests fire the exact tick the real DOM would fire once after
// `observe()`, and a spy wrapping the real `history-window-core.js` module (never a hand
// -rolled stub) tells them which of `resizeHistoryWindow`/`remeasureHistoryTerminal` ran.
// ===========================================================================

function transcriptResizeSandbox() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const appSeamSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-app-seam.js'), 'utf8');
  const RealCore = require('../public/js/history-window-core.js');
  const resizeCalls = [];
  const remeasureCalls = [];
  const CoreSpy = Object.assign({}, RealCore, {
    resizeHistoryWindow(input) { resizeCalls.push(input); return RealCore.resizeHistoryWindow(input); },
    remeasureHistoryTerminal(input) { remeasureCalls.push(input); return RealCore.remeasureHistoryTerminal(input); },
  });
  let roInstance = null;
  class FakeResizeObserver {
    constructor(callback) { this.callback = callback; roInstance = this; }
    observe() {}
    disconnect() {}
  }
  const sandbox = {
    console, setTimeout, clearTimeout, Date,
    document: {
      createElement: (tag) => refusalDomEl(tag),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryWindowCore: CoreSpy,
    Terminal: FakeHistoryTerminal,
    ResizeObserver: FakeResizeObserver,
    fetch: () => Promise.reject(new Error('transcriptResizeSandbox: no fetch wired for this test')),
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-page-fetch.js'), 'utf8'), sandbox, { filename: 'history-page-fetch.js' }); // The seam's page fetch
  // The seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-seam-rejoin.js'), 'utf8'), sandbox, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(appSeamSource, sandbox, { filename: 'history-app-seam.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' }); // The seam's page landings anchor through it
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });
  return {
    HV: sandbox.TerminalHistoryViewport, resizeCalls, remeasureCalls,
    fireRO: () => { if (roInstance) roInstance.callback(); },
  };
}
// ===========================================================================
// A top edge inside the painted region is bookmarked by its painted row index in the store's segment; the
// store stays across park; a segment change while parked is a plain entry.
// ===========================================================================

function paintedBookmarkPane(sessionId, scrollRow) {
  const PaintedRows = require('../public/js/history-painted-rows.js');
  const model = HistoryTranscriptPagesDirect.createModel({ pageRows: 10 });
  HistoryTranscriptPagesDirect.insertPage(model, 0, { rows: Array(10).fill('t'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  model.painted = { epoch: 4, join: 100, top: 130, pinned: 0, revision: 0, breaks: [] };
  PaintedRows.noteFrame({ id: sessionId }, { epoch: 4, top: 130, pinned: 0, floor: 0, from: 100, rows: Array.from({ length: 30 }, (_, i) => `painted ${100 + i}`) });
  const c = {
    sessionId, active: true, source: 'transcript', _continuousSegment: true, term: { rows: 40, dispose() {} }, pages: new Map(), _transcriptModel: model,
    rowHeight: 10, scrollEl: { scrollTop: scrollRow * 10, clientHeight: 100 }, termCols: 80, sendDiag() {},
    exit() { this.active = false; this.term = null; this._transcriptModel = null; },
  };
  return { c, PaintedRows, model }; // the divider is document row 10; painted row 100 is document row 11
}
// ===========================================================================
// source-missing diagnosis: `source-missing` alone said nothing. The raw-Codex lane
// answers `base('source-missing', 'missing', 'no-source' | 'source-unreadable')`
// (lib/raw-codex-history-window.js), which puts WHY in `coverage.reason`/`meta.reason`
// and never in a top-level `reason`, so the entry-failed beacon carried no cause at all.
// The server's own cause now rides on `error.coverageReason` and reaches the beacon's
// `reason` field; the toast copy (driven by `err.reason`) is untouched.
// ===========================================================================

// The exact wire body of raw-codex-history-window.js's `base('source-missing', 'missing', reason)`:
// ok:false, no top-level `error` and no top-level `reason` -- only `state` + coverage/meta.
const rawCodexSourceMissingBody = (reason) => ({
  ok: false, version: 3, source: 'transcript', rows: [], items: [], prompts: [],
  state: 'source-missing', olderCursor: null, newerCursor: null, reachedStart: true,
  coverage: { sourceId: 'missing', generation: 'missing', indexedStart: null, indexedEnd: null, totalRows: null, complete: false, reason },
  meta: { actualBytesRead: 0, returnedBytes: 0, reason },
});
// `_transcriptDone` means "nothing OLDER than the oldest KNOWN
// page exists" -- it must never block RE-fetching a page whose cursor pair is already in
// `model.cursors` (kept forever). Before this fix, scrolling down (evicting the oldest
// page as the centre moved toward 0) and then back up left the gate permanently refusing that
// page's own re-fetch, since `_transcriptDone` stayed true from the original "reached start"
// response -- the top of the pane stayed blank forever after one round trip.
test('loadOlderTranscriptWindow re-fetches a KNOWN older page evicted by walking to page 0, even after _transcriptDone was set reaching its start', async () => {
  const fetchCalls = [];
  const fetchImpl = async (url) => {
    fetchCalls.push(url);
    return { status: 200, json: async () => ({ ok: true, rows: ['PAGE2_ROW'], olderCursor: null, reachedStart: true }) };
  };
  const HVsandboxed = sandboxedViewportModule(fetchImpl);
  const controller = HVsandboxed.attach('reopen-oldest-sess', {});
  controller.active = true;
  controller.cfg.pageRows = 10;
  controller._renderTranscript = () => {};
  controller.scheduleRender = () => {};
  controller.scrollEl = { scrollHeight: 0, scrollTop: 0, clientHeight: 100 };
  const Pages = require('../public/js/history-transcript-pages.js');
  const model = Pages.createModel({ pageRows: 10 });
  controller._transcriptModel = model;
  // Page 0 (newest) .. page 2 (oldest, its own fetch reached the start) all known.
  Pages.insertPage(model, 0, { rows: new Array(10).fill('P0'), olderCursor: 'c0', newerCursor: null });
  Pages.insertPage(model, 1, { rows: new Array(10).fill('P1'), olderCursor: 'c1', newerCursor: 'n1' });
  Pages.insertPage(model, 2, { rows: new Array(10).fill('P2'), olderCursor: null, newerCursor: 'n2', reachedStart: true });
  controller._transcriptDone = true; // set when page 2's own fetch originally landed

  // Walk the resident window back toward page 0, evicting page 2 (the real production path is
  // applyTranscriptWindowBody's row-distance evict() as the viewport moves toward 0).
  model.pages.delete(2);
  assert.strictEqual(model.pages.has(2), false, 'precondition: page 2 (oldest) has been evicted back out of residency');
  assert.strictEqual(model.cursors.has(2), true, "precondition: page 2's cursor pair is still known forever");

  const outcome = await controller._loadOlderTranscriptWindow();

  assert.strictEqual(outcome.ok, true);
  assert.strictEqual(outcome.rows, 1);
  assert.strictEqual(model.pages.has(2), true, 'page 2 is resident again after walking back up to it');
  assert.strictEqual(fetchCalls.length, 1);
  assert.match(fetchCalls[0], /cursor=c1/, "fetched using page 1's own olderCursor (the resident window's oldest page), not guessed");
});
// Scroll-preserve direction (applyTranscriptWindowBody): an 'older' insert lands
// ABOVE every already-resident page (larger index -> smaller offset), shifting every
// existing page's own offset down by the growth -- scrollTop must grow by exactly that
// amount to hold the visual anchor. A 'newer' insert lands BELOW everything already
// resident and never changes any already-resident page's own offset, so scrollTop must
// stay put even though the spacer grew. The old code applied the older-direction delta
// unconditionally in both cases, drifting scrollTop downward on every newer-direction fetch.
// `scrollEl.scrollHeight` here is a live getter over `spacerEl.style.height` -- the same
// value the real `_renderTranscript()` (run for real, not stubbed) actually sets.
test("applyTranscriptWindowBody grows scrollTop by the spacer's own growth on an 'older' insert, and leaves it unchanged on a 'newer' insert even though the spacer grew", async () => {
  const fetchResponses = [];
  const fetchImpl = async () => {
    const body = fetchResponses.shift();
    return { status: 200, json: async () => body };
  };
  const HVsandboxed = sandboxedViewportModule(fetchImpl);
  const controller = HVsandboxed.attach('scroll-preserve-sess', {});
  controller.active = true;
  controller.term = {
    rows: 1, cols: 80,
    resize(cols, rows) { this.rows = rows; },
    write(data, cb) { if (cb) cb(); },
  };
  controller.spacerEl = { style: {} };
  controller.windowEl = { style: {} };
  controller.rowHeight = 17;
  controller.scrollEl = {
    scrollTop: 0,
    get scrollHeight() { return parseInt(controller.spacerEl.style.height, 10) || 0; },
  };

  const Pages = require('../public/js/history-transcript-pages.js');
  const model = Pages.createModel({ pageRows: 10 });
  controller._transcriptModel = model;
  // Seed page 1 (older than the not-yet-fetched page 0) resident, with both cursors, so an
  // 'older' fetch (-> page 2) and a 'newer' fetch (-> page 0) each have somewhere to land.
  Pages.insertPage(model, 1, { rows: new Array(5).fill('P1'), olderCursor: 'c1', newerCursor: 'n1' });
  controller._renderTranscript(); // establishes the pre-fetch spacer/scrollHeight baseline

  // --- 'older': growth lands ABOVE the viewport -> scrollTop grows by exactly the growth.
  // (`olderCursor: 'c2'`, not reaching start -- keeps the virtual not-yet-fetched-older
  // placeholder slot's size unchanged, so the only change is the 5 real rows just added;
  // reaching start would also COLLAPSE that placeholder, which nets out to a shrink and
  // would defeat this assertion -- that collapse case is covered elsewhere, not here.)
  controller.scrollEl.scrollTop = 180; // inside page 1 (rows [10, 14] at 17 px): the anchor is a KNOWN page (rule b)
  const prevScrollHeightOlder = controller.scrollEl.scrollHeight;
  fetchResponses.push({ ok: true, rows: new Array(5).fill('P2'), olderCursor: 'c2', newerCursor: 'n2' });
  await controller._loadOlderTranscriptWindow();
  const grownBy = controller.scrollEl.scrollHeight - prevScrollHeightOlder;
  assert.ok(grownBy > 0, 'the spacer must have actually grown from the older insert');
  assert.strictEqual(controller.scrollEl.scrollTop, 180 + grownBy,
    "an 'older' insert must grow scrollTop by exactly the spacer's own growth");

  // --- 'newer': growth lands BELOW the viewport -> scrollTop must not move, even though the
  // spacer grew again (this is the exact drift fix 1 closes).
  const scrollTopBeforeNewer = controller.scrollEl.scrollTop;
  const prevScrollHeightNewer = controller.scrollEl.scrollHeight;
  // (8 rows, not 5: the never-visited newer page already had room in the spacer at the mean page size, so
  // only the rows beyond that estimate grow it -- and they grow it BELOW the viewport)
  fetchResponses.push({ ok: true, rows: new Array(8).fill('P0'), olderCursor: 'c0', newerCursor: null });
  await controller._loadNewerTranscriptWindow();
  assert.ok(controller.scrollEl.scrollHeight > prevScrollHeightNewer,
    'the spacer must have actually grown from the newer insert too');
  assert.strictEqual(controller.scrollEl.scrollTop, scrollTopBeforeNewer,
    "a 'newer' insert must leave scrollTop unchanged even though the spacer grew");
});
// Apply-time eviction in applyTranscriptWindowBody must
// never drop the page the viewport is actually showing, no matter which page was just
// fetched. At real sizes (pageRows=500), fetching a page far from the viewport (e.g. the
// oldest-resident-page's own "one page ahead" pager, independent of where the viewport
// itself sits) used to evict around the FETCHED index -- which could, and did, evict the
// viewport's own page. This reproduces that exact shape: three pages resident (0,1,2, at the
// Cap), the viewport pinned inside page 0, and a fourth (older) page fetched -- the
// eviction pivot must be page 0 (the viewport's own page), not page 3 (the fetched page).
test('applyTranscriptWindowBody never evicts the viewport\'s own resident page, even when the page it just fetched is far from the viewport', async () => {
  const fetchResponses = [];
  const fetchImpl = async () => {
    const body = fetchResponses.shift();
    return { status: 200, json: async () => body };
  };
  const HVsandboxed = sandboxedViewportModule(fetchImpl);
  const controller = HVsandboxed.attach('viewport-eviction-sess', {});
  controller.active = true;
  controller.rowHeight = 17;
  controller._renderTranscript = () => {};
  controller.scheduleRender = () => {};

  const Pages = require('../public/js/history-transcript-pages.js');
  const model = Pages.createModel({ pageRows: 500 });
  controller._transcriptModel = model;
  Pages.insertPage(model, 0, { rows: new Array(500).fill('P0'), olderCursor: 'c1', newerCursor: null });
  Pages.insertPage(model, 1, { rows: new Array(500).fill('P1'), olderCursor: 'c2', newerCursor: 'n1' });
  Pages.insertPage(model, 2, { rows: new Array(500).fill('P2'), olderCursor: 'c3', newerCursor: 'n2' });
  assert.strictEqual(model.pages.size, 3, 'precondition: three pages resident, at the cap');

  // Pin scrollTop/clientHeight so the viewport sits squarely inside page 0's own range
  // (offset [1500,1999] with pageRows=500 and a still-open virtual slot on page 2).
  const page0Range = Pages.rangeOfPage(model, 0);
  controller.scrollEl = {
    scrollTop: page0Range.from * controller.rowHeight,
    clientHeight: 50 * controller.rowHeight,
    scrollHeight: 0,
  };

  // Fetch the next-older page (residentRange.firstIndex(2)+1 === 3) -- far from the viewport,
  // which is still on page 0. `_loadOlderTranscriptWindow`'s own fetch-target selection is
  // unchanged by this fix (it still pages from the resident window's own oldest edge); only
  // the EVICTION pivot is fixed.
  fetchResponses.push({ ok: true, rows: new Array(500).fill('P3'), olderCursor: 'c4', newerCursor: 'n3' });
  const outcome = await controller._loadOlderTranscriptWindow();

  assert.strictEqual(outcome.ok, true);
  assert.strictEqual(model.pages.has(0), true, "the viewport's own page (0) must never be evicted");
  assert.strictEqual(model.pages.has(1), true, 'page 1 (inside the three-pane fetch window above the viewport) stays resident too');
  assert.strictEqual(model.pages.has(2), true, 'page 2 is the one page beyond the window');
  assert.strictEqual(model.pages.has(3), false, 'the just-fetched page 3 (a page and a half from the viewport) is evicted -- eviction is by row distance, not by which page was fetched');
});
test('the ResizeObserver tick on a transcript-source controller re-measures and re-runs _renderTranscript, and never calls resizeHistoryWindow (the archive-window resize)', () => {
  const { HV: HVs, resizeCalls, remeasureCalls, fireRO } = transcriptResizeSandbox();
  const live = appViewLive();
  const controller = HVs.attach('ro-transcript-sess', { getLive: () => live });
  controller.source = 'transcript';

  controller._mountOverlay(live);
  assert.ok(controller.ro, 'precondition: the real _buildDom wired a ResizeObserver');
  // A large RESIDENT page, reachedStart so no virtual slot -- the archive-window resize this
  // must NOT run would shrink the Terminal to a small viewport+margin count, nothing like
  // this row count.
  const Pages = require('../public/js/history-transcript-pages.js');
  controller._transcriptModel = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(controller._transcriptModel, 0, { rows: Array.from({ length: 150 }, (_, i) => 'transcript row ' + i), olderCursor: null });
  controller._renderTranscript();
  const rowsBefore = controller.term.rows;
  assert.strictEqual(rowsBefore, 151, 'precondition: rows === loaded lines + separator');

  fireRO();

  assert.strictEqual(resizeCalls.length, 0,
    'resizeHistoryWindow (the archive-window sizing) must never run for the transcript source -- this is the blank-pane defect');
  assert.ok(remeasureCalls.length >= 1, 'remeasureHistoryTerminal must run to pick up the live term\'s current rowHeight');
  assert.strictEqual(controller.term.rows, 151,
    'rows stay exactly the loaded-line count + separator after the tick, not the archive viewport+margin window');
  assert.strictEqual(parseInt(controller.spacerEl.style.height, 10), controller.term.rows * controller.rowHeight,
    'the spacer stays sized to the full transcript, not the archive window');
});
// ===========================================================================
// Wheel-delta scaling and the reader's single scrollbar:
// The reader scrolls on wheel again (xterm 6 cancels every
// wheel over a Terminal with no scrollback unless attachCustomWheelEventHandler tells it
// not to), and the module exports `scrollBy` so the unified-scrollbar track's wheel can
// drive the same native `.ctm-history-scroll` div a direct wheel does.
// ===========================================================================

test('_buildHistoryTerm attaches a custom wheel handler on the ephemeral history Terminal, and it returns false', () => {
  const recordedHandlers = [];
  function WheelAwareHistoryTerminal(opts) { FakeHistoryTerminal.call(this, opts); }
  WheelAwareHistoryTerminal.prototype = Object.create(FakeHistoryTerminal.prototype);
  WheelAwareHistoryTerminal.prototype.attachCustomWheelEventHandler = function attachCustomWheelEventHandler(fn) {
    recordedHandlers.push(fn);
  };

  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const appSeamSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-app-seam.js'), 'utf8');
  const sandbox = {
    console, setTimeout, clearTimeout, Date,
    document: {
      createElement: (tag) => refusalDomEl(tag),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryWindowCore: require('../public/js/history-window-core.js'),
    Terminal: WheelAwareHistoryTerminal,
    fetch: () => Promise.reject(new Error('no fetch wired for this test')),
    _noteHistoryEntryFailed: () => true,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-page-fetch.js'), 'utf8'), sandbox, { filename: 'history-page-fetch.js' }); // The seam's page fetch
  // The seam's page-0 landing half (history-app-seam.js delegates to it); load it first, as public/index.html does.
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-seam-rejoin.js'), 'utf8'), sandbox, { filename: 'history-seam-rejoin.js' });
  vm.runInContext(appSeamSource, sandbox, { filename: 'history-app-seam.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' }); // The seam's page landings anchor through it
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });

  const live = appViewLive();
  const controller = sandbox.TerminalHistoryViewport.attach('wheel-handler-sess', { getLive: () => live, sendDiag: () => {} });

  controller._mountOverlay(live);

  assert.strictEqual(recordedHandlers.length, 1, 'attachCustomWheelEventHandler was called exactly once');
  assert.strictEqual(typeof recordedHandlers[0], 'function');
  assert.strictEqual(recordedHandlers[0](), false, 'the handler tells xterm to skip its own wheel handling (no cancel())');
});
test('scrollBy adds deltaPx to the active controller\'s scrollEl.scrollTop, and reports false with nothing active', () => {
  const HVsandboxed = sandboxedViewportModule();
  const controller = HVsandboxed.attach('scrollby-sess', {});

  assert.strictEqual(HVsandboxed.scrollBy('scrollby-sess', 40), false, 'not active yet -- no scrollEl to drive');
  assert.strictEqual(HVsandboxed.scrollBy('no-such-session', 40), false, 'no controller at all for this id');

  controller.active = true;
  controller.scrollEl = { scrollTop: 100 };

  const ok = HVsandboxed.scrollBy('scrollby-sess', 40);

  assert.strictEqual(ok, true);
  assert.strictEqual(controller.scrollEl.scrollTop, 140);

  const okNegative = HVsandboxed.scrollBy('scrollby-sess', -25);
  assert.strictEqual(okNegative, true);
  assert.strictEqual(controller.scrollEl.scrollTop, 115);

  // Leave the fake controller inert -- it has no real DOM listeners to remove and this
  // test never calls detach()/destroy(), which would try to.
  controller.active = false;
  controller.scrollEl = null;
});
// ===========================================================================
// Park & retire the reader with
// the tab. Covered: the park state, the pruner never parking the protected/active session,
// resume at the bookmark + TTL, the event fields, and residentStats().
// ===========================================================================

test('park() disposes the active reader (isActive false, term null, pages cleared, overlay removed) and leaves a bookmark; the live pane is untouched', () => {
  const HVsandboxed = sandboxedViewportModule();
  const beacons = [];
  const controller = HVsandboxed.attach('park-9a-sess', {
    sendDiag: (d, e) => beacons.push({ event: e, details: d }),
    getLive: () => null,
  });
  const overlay = { removed: false, parentNode: { removeChild(node) { overlay.removed = node === overlay; } } };
  controller.active = true;
  controller.el = overlay;
  controller.term = { rows: 12, dispose() {} };
  controller.source = 'archive';
  controller.pages.set(0, { rows: new Map(), gaps: [] });

  const parked = controller.park('activateTab');

  assert.strictEqual(parked, true);
  assert.strictEqual(HVsandboxed.isActive('park-9a-sess'), false);
  assert.strictEqual(controller.term, null);
  assert.strictEqual(controller.pages.size, 0);
  assert.strictEqual(controller.el, null, 'the overlay DOM is removed');
  assert.ok(overlay.removed, 'the DOM element itself was detached from its parent');
  assert.ok(controller._bookmark, 'a bookmark is kept as the substrate');
  assert.strictEqual(controller._bookmark.segment, 'archive');

  const parkedBeacon = beacons.find((b) => b.event === 'history-reader-parked');
  assert.ok(parkedBeacon, 'a history-reader-parked beacon is emitted');
  assert.strictEqual(parkedBeacon.details.reason, 'activateTab');
  assert.strictEqual(parkedBeacon.details.rowsFreed, 12, 'Terminal rows BEFORE dispose');
  assert.strictEqual(parkedBeacon.details.pagesFreed, 1);

  // Idempotent: parking an already-parked (inactive) controller is a no-op, no second beacon.
  assert.strictEqual(controller.park('activateTab'), false);
  assert.strictEqual(beacons.filter((b) => b.event === 'history-reader-parked').length, 1);
});
test('TerminalHistoryViewport.park(id, reason)/residentStats() wire through the Controller delegate to the history-reader-park module', () => {
  const HVsandboxed = sandboxedViewportModule();
  const beacons = [];
  const controller = HVsandboxed.attach('park-wiring-sess', {
    sendDiag: (d, e) => beacons.push({ event: e, details: d }),
    getLive: () => null,
  });
  controller.active = true;
  controller.term = { rows: 5, dispose() {} };
  controller.source = 'archive';

  assert.strictEqual(HVsandboxed.park('no-such-session', 'x'), false);
  const parked = HVsandboxed.park('park-wiring-sess', 'activateTab');
  assert.strictEqual(parked, true);
  assert.strictEqual(HVsandboxed.isActive('park-wiring-sess'), false);
  assert.ok(controller._bookmark);

  const stats = HVsandboxed.residentStats();
  assert.strictEqual(stats.parked, 1);
  assert.strictEqual(stats.readers, 0);
  assert.ok(beacons.some((b) => b.event === 'history-reader-parked'));
});
test('park() on a transcript-segment controller bookmarks the VIEWPORT\'s own page (Pages.needs\' center), not whichever page was fetched last', () => {
  const model = HistoryTranscriptPagesDirect.createModel({ pageRows: 10 });
  HistoryTranscriptPagesDirect.insertPage(model, 0, { rows: Array(10).fill('r0'), olderCursor: 'c0-older', newerCursor: null });
  HistoryTranscriptPagesDirect.insertPage(model, 1, { rows: Array(10).fill('r1'), olderCursor: 'c1-older', newerCursor: 'c1-newer' });
  // Both pages 0 and 1 stay resident (centre +/- 1 keeps a neighbour) -- the viewport below
  // (scrollTop=25, rowHeight=10 -> row 2.5) sits inside page 1's own [10,19] range, NOT
  // page 0's [20,29] range, so `Pages.needs()`'s own centre computation must pick page 1,
  // not whichever page happened to be inserted/fetched last (page 1, here, coincidentally --
  // the point this test pins is the CENTRE rule, not insertion order).

  const beacons = [];
  const c = {
    active: true, source: 'transcript', term: { rows: 24, dispose() {} },
    pages: new Map(), _transcriptModel: model, rowHeight: 10,
    scrollEl: { scrollTop: 25, clientHeight: 100 }, // lands inside page 1's own (virtual-offset) range
    termCols: 80,
    sendDiag: (details, event) => beacons.push({ event, details }),
    exit() { this.active = false; this.term = null; this.pages.clear(); this._transcriptModel = null; },
  };

  const parked = HRP.park(c, 'prune');

  assert.strictEqual(parked, true);
  assert.ok(c._bookmark);
  assert.strictEqual(c._bookmark.segment, 'transcript');
  assert.strictEqual(c._bookmark.pageIndex, 1);
  assert.strictEqual(c._bookmark.olderCursor, 'c1-older');
  assert.strictEqual(c._bookmark.newerCursor, 'c1-newer');

  const beacon = beacons.find((b) => b.event === 'history-reader-parked');
  assert.strictEqual(beacon.details.reason, 'prune');
  assert.strictEqual(beacon.details.rowsFreed, 24);
  assert.strictEqual(beacon.details.pagesFreed, 2);
});
test('consumeBookmark returns the bookmark within the 30-minute TTL, and null (expired) after it, popping it exactly once', () => {
  const parkedAt = 1_000_000;
  const c = { _bookmark: { segment: 'transcript', pageIndex: 2, olderCursor: 'o', newerCursor: 'n', rowOffsetInPage: 3, cols: 80, parkedAt } };

  const withinTtl = HRP.consumeBookmark(c, parkedAt + HRP.BOOKMARK_TTL_MS - 1);
  assert.ok(withinTtl);
  assert.strictEqual(withinTtl.pageIndex, 2);
  assert.strictEqual(c._bookmark, null, 'consumed -- popped at most once');

  c._bookmark = { segment: 'transcript', pageIndex: 2, olderCursor: 'o', newerCursor: 'n', rowOffsetInPage: 3, cols: 80, parkedAt };
  const expired = HRP.consumeBookmark(c, parkedAt + HRP.BOOKMARK_TTL_MS + 1);
  assert.strictEqual(expired, null, 'expired reads as no bookmark at all');
  assert.strictEqual(c._bookmark, null, 'still consumed even when expired -- never replayed twice');

  assert.strictEqual(HRP.consumeBookmark({ _bookmark: null }), null);
});
test('resumeAtBookmark re-fetches the bookmarked page via its OWN newerCursor + direction=older, inserts it at the SAME index, and positions scrollTop at rowOffsetInPage', async () => {
  const calls = [];
  const c = {
    _transcriptModel: HistoryTranscriptPagesDirect.createModel({ pageRows: 10 }),
    rowHeight: 10,
    scrollEl: { scrollTop: 0 },
    cfg: { pageRows: 10 },
    _transcriptUrl(cursor, maxRows, direction) {
      calls.push({ cursor, maxRows, direction });
      return `/api/session/x/history-window?cursor=${cursor}&maxRows=${maxRows}&direction=${direction}`;
    },
    _renderTranscript() {},
  };
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    assert.match(url, /cursor=c1-newer/);
    assert.match(url, /direction=older/);
    return { json: async () => ({ ok: true, rows: Array(10).fill('r1'), olderCursor: 'c1-older', newerCursor: 'c1-newer' }) };
  };
  try {
    const bookmark = { segment: 'transcript', pageIndex: 1, olderCursor: 'c1-older', newerCursor: 'c1-newer', rowOffsetInPage: 4, cols: 80, parkedAt: Date.now() };
    const resumed = await HRP.resumeAtBookmark(c, bookmark);
    assert.strictEqual(resumed, true);
    assert.strictEqual(calls.length, 1);
    assert.ok(c._transcriptModel.pages.has(1), 'inserted at the bookmark\'s OWN index, not 0');
    // offsetOfPage(1) with nothing else known -- only page 1's own olderCursor is non-null, so
    // the virtual slot is one full pageRows (10) -- + the bookmarked rowOffsetInPage (4).
    assert.strictEqual(c.scrollEl.scrollTop, (10 + 4) * 10);
  } finally {
    global.fetch = originalFetch;
  }
});
test('resumeAtBookmark is a no-op for pageIndex 0 (the newest page needs no cursor) and for the archive segment (no cursor concept)', async () => {
  const c = { _transcriptModel: HistoryTranscriptPagesDirect.createModel({ pageRows: 10 }), scrollEl: { scrollTop: 0 } };
  assert.strictEqual(await HRP.resumeAtBookmark(c, { segment: 'transcript', pageIndex: 0, newerCursor: null, olderCursor: 'x' }), false);
  assert.strictEqual(await HRP.resumeAtBookmark(c, { segment: 'archive', pageIndex: null }), false);
  assert.strictEqual(await HRP.resumeAtBookmark(c, null), false);
});
test('residentStats() sums readers/parked/residentRows/residentPages across every controller', () => {
  const controllers = new Map();
  controllers.set('a', { active: true, term: { rows: 24 }, pages: new Map([[0, {}]]), _transcriptModel: null, _bookmark: null });
  controllers.set('b', { active: false, term: null, pages: new Map(), _transcriptModel: null, _bookmark: { segment: 'archive', parkedAt: Date.now() } });
  controllers.set('c', { active: false, term: null, pages: new Map(), _transcriptModel: null, _bookmark: null }); // detached-shaped, no bookmark -- counted as neither
  const stats = HRP.residentStats(controllers);
  assert.deepStrictEqual(stats, { readers: 1, parked: 1, residentRows: 24, residentPages: 1 });
});
test('the pruner\'s park pre-pass skips every protected session (state.activeTab + split-visible panes), never just active-tab-by-visibility', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-12.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-12-b.js'), 'utf8');
  const passStart = source.indexOf('Park EVERY backgrounded reader');
  const passEnd = source.indexOf('const liveBudget');
  assert.ok(passStart >= 0 && passEnd > passStart, 'the park pass must exist between protectedIds and the eviction budget');
  const body = source.slice(passStart, passEnd);
  assert.match(body, /protectedIds\.has\(sid\)/, 'the park pre-pass must skip protected sessions');
  assert.match(body, /TerminalHistoryViewport\?\.park\(sid, 'prune'\)/);
});
test('a top edge inside the painted region parks as { segment: "painted", epoch, index }, the store keeps its rows across park, and the same segment resumes on that row', () => {
  const { c, PaintedRows, model } = paintedBookmarkPane('s44-park-1', 16.4);
  try {
    assert.strictEqual(HRP.park(c, 'activateTab'), true);
    assert.strictEqual(c._bookmark.segment, 'painted');
    assert.strictEqual(c._bookmark.epoch, 4);
    assert.strictEqual(c._bookmark.index, 105, 'document row 16 = painted row 100 + (16 - 11)');
    assert.ok(PaintedRows.stateOf('s44-park-1'), 'the tab is still viewed: the store is not dropped at park');
    assert.strictEqual(PaintedRows.rowsOf('s44-park-1', 105, 106)[0], 'painted 105');

    const bookmark = HRP.consumeBookmark(c);
    assert.strictEqual(HRP.paintedResumeTarget(c, bookmark), 105);
    // The resumed reader: a model whose painted region starts at the same join; the row goes under the top edge.
    const prevRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () => 0;
    try {
      c._transcriptModel = model;
      c._paintedResume = 105;
      c.scrollEl.scrollTop = 0;
      assert.strictEqual(HRP.resumePaintedRow(c), true);
      assert.strictEqual(c.scrollEl.scrollTop, 160, 'painted row 105 is document row 16: under the top edge');
      assert.strictEqual(c._paintedResume, null);
    } finally { globalThis.requestAnimationFrame = prevRaf; }

    // Another segment while parked (the app cleared to unrelated rows): the bookmark is not honoured -- a plain entry.
    PaintedRows.noteFrame({ id: 's44-park-1' }, { epoch: 5, top: 12, pinned: 0, floor: 0, from: 0, rows: Array.from({ length: 12 }, (_, i) => `other ${i}`) });
    assert.strictEqual(HRP.paintedResumeTarget(c, bookmark), null);
    // A row the store can no longer serve (below its floor) is not honoured either.
    PaintedRows.noteFrame({ id: 's44-park-1' }, { epoch: 5, top: 50, pinned: 0, floor: 30 });
    assert.strictEqual(HRP.paintedResumeTarget(c, { segment: 'painted', epoch: 5, index: 20 }), null);
    assert.strictEqual(HRP.paintedResumeTarget(c, { segment: 'painted', epoch: 5, index: 31 }), 31);
  } finally { PaintedRows.drop('s44-park-1'); }
});
test('a top edge above the painted region (or no painted region) keeps the transcript bookmark; a painted row above the join asks for the rows between once', () => {
  const { c, PaintedRows, model } = paintedBookmarkPane('s44-park-2', 4);
  try {
    assert.strictEqual(HRP._computeBookmark(c).segment, 'transcript', 'the top edge is on transcript row 4');
    // A bookmarked row above the join: it is not in the document yet; the rows between it and the first resident one are fetched, once.
    const asked = [];
    const prevFetch = global.fetch;
    global.fetch = async (url) => { asked.push(String(url)); return { json: async () => ({ ok: true, epoch: 4, revision: 0, from: 80, rows: Array.from({ length: 20 }, (_, i) => `painted ${80 + i}`) }) }; };
    try {
      c._transcriptModel = model; c._paintedResume = 90; c._paintedResumeFetched = false;
      assert.strictEqual(HRP.resumePaintedRow(c), false);
      assert.strictEqual(HRP.resumePaintedRow(c), false);
      assert.strictEqual(asked.length, 1, 'one request, however often the landing asks');
      assert.match(asked[0], /painted-rows\?epoch=4&from=70&count=30/);
    } finally { global.fetch = prevFetch; }
  } finally { PaintedRows.drop('s44-park-2'); }
});
test('typing returns to live: the exit(id, { by: "typed" }) the live gate uses tags the crossing beacon; the park beacon carries how far from live the reader was', async () => {
  const box = nativeSandbox(() => Promise.resolve({ status: 200, json: async () => tailPage(60) }));
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term, writer: {} };
  const diags = [];
  const controller = box.TerminalHistoryViewport.attach('typed-exit-beacon', { getLive: () => live, sendDiag: (payload, kind) => diags.push({ payload, kind }) });
  await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });
  diags.length = 0;
  assert.strictEqual(box.TerminalHistoryViewport.exit('typed-exit-beacon', { by: 'typed' }), true);
  const crossing = diags.find((d) => d.kind === 'history-seam-crossing');
  assert.strictEqual(crossing.payload.exitBy, 'typed');
  assert.strictEqual(crossing.payload.distPx, 120);
  assert.strictEqual(controller._exitBy, undefined, 'the reason is consumed by the exit');

  await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });
  diags.length = 0;
  assert.strictEqual(box.TerminalHistoryViewport.exit('typed-exit-beacon'), true);
  assert.strictEqual(diags.find((d) => d.kind === 'history-seam-crossing').payload.exitBy, 'key', 'default: a key');

  // A tagged exit that takes the non-continuous path must not leave the tag for a later continuous exit.
  controller.active = true; controller._continuousSegment = false; controller.exit = () => { controller.active = false; return true; };
  box.TerminalHistoryViewport.exit('typed-exit-beacon', { by: 'typed' });
  assert.strictEqual(controller._exitBy, undefined, 'the tag does not outlive the exit call');
  delete controller.exit;

  await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 90 });
  diags.length = 0;
  assert.strictEqual(controller.park('activateTab'), true);
  const parked = diags.find((d) => d.kind === 'history-reader-parked');
  assert.strictEqual(parked.payload.distPx, 90, 'measured before the exit unmounted the scroller');
});
test('typing returns to live: the legacy overlay keydown goes through the same leaveAndType as the native scroller', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  assert.match(source, /hs\.leaveAndType\(self, e, exitReader\)/);
  assert.doesNotMatch(source, /self\.blockedKeystrokes \+= 1/, 'no key is refused any more');
});
test('scheduleRender makes progress when requestAnimationFrame never fires: the fallback timer renders, a late frame is a no-op, exit cancels', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const timers = [];
  const rafs = [];
  const rafCancels = [];
  const sandbox = {
    console,
    Date,
    setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; }, // alive, never fires on its own
    cancelAnimationFrame: (h) => { rafCancels.push(h); },
    document: {
      createElement: (tag) => refusalDomEl(tag),
      getElementById: () => null,
      head: { appendChild() {} },
    },
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8'), sandbox, { filename: 'history-scroller.js' });
  vm.runInContext(source, sandbox, { filename: 'terminal-history-viewport.js' });
  const beacons = [];
  const controller = sandbox.TerminalHistoryViewport.attach('render-raf-fallback-sess', {
    getLive: () => null,
    sendDiag: (details, event) => beacons.push({ event, details }),
  });
  let renders = 0;
  controller.render = () => { renders += 1; };
  controller.active = true;
  const advance = (ms) => { const due = timers.filter((t) => t.ms <= ms); for (const t of due) { timers.splice(timers.indexOf(t), 1); t.fn(); } };

  controller.scheduleRender();
  controller.scheduleRender();
  assert.strictEqual(controller._renderScheduled, true);
  assert.strictEqual(rafs.length, 1);
  assert.strictEqual(timers.length, 1);
  assert.strictEqual(timers[0].ms, 250);
  assert.strictEqual(renders, 0);

  advance(250);
  assert.strictEqual(renders, 1, 'the fallback timer must render when no animation frame fires');
  assert.strictEqual(controller._renderScheduled, false);
  assert.deepStrictEqual(rafCancels, [1]);
  assert.strictEqual(beacons.filter((b) => b.event === 'history-render-fallback').length, 1);
  assert.strictEqual(beacons.find((b) => b.event === 'history-render-fallback').details.waitedMs, 250);

  rafs[0](); // the late frame
  assert.strictEqual(renders, 1);

  controller.scheduleRender();
  controller.exit({ silent: true });
  assert.strictEqual(controller._renderScheduled, false);
  advance(250);
  rafs[1]();
  assert.strictEqual(renders, 1);
  assert.strictEqual(controller._renderScheduled, false);
});
test('enterAboveApp beacons reason=no-source for a source-missing body whose cause is only in coverage.reason', async () => {
  const anchorCursor = 'anchor-cursor-source-missing';
  const fetchImpl = async (url) => {
    if (!url.includes('cursor=')) {
      return { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: anchorCursor, itemId: 'gen:agent:hash:sm' } } }) };
    }
    return { status: 200, json: async () => rawCodexSourceMissingBody('no-source') };
  };
  const { HV: HVs, toasts } = appViewSandbox(fetchImpl);
  const live = appViewLive();
  const beacons = [];
  const controller = HVs.attach('appview-source-missing-sess', {
    getLive: () => live,
    sendDiag: (details, event) => { if (event !== 'history-page-fetch') beacons.push(details); },
  });

  const entered = await controller.enterAboveApp('app-top');

  assert.strictEqual(entered, false);
  assert.strictEqual(controller.active, false);
  assert.strictEqual(beacons.length, 1);
  assert.strictEqual(beacons[0].errorCode, 'source-missing');
  assert.strictEqual(beacons[0].reason, 'no-source', 'the server\'s own cause, not the bare state');
  // The toast is still keyed by the code and still gets NO reason suffix --
  // `err.reason` stays '' because this body carries no top-level `reason`.
  assert.strictEqual(toasts.length, 1);
  assert.strictEqual(toasts[0].errorCode, 'source-missing');
  assert.strictEqual(toasts[0].reasonText, '');
});
test('_enterTranscript beacons the coverage reason (source-unreadable) of a failed first window', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => rawCodexSourceMissingBody('source-unreadable') });
  const HVsandboxed = sandboxedViewportModule(fetchImpl);
  const beacons = [];
  const live = { term: { blur() {} } };
  const controller = HVsandboxed.attach('source-unreadable-beacon-sess', {
    getLive: () => live,
    sendDiag: (details, event) => { if (event === 'history-page-fetch') return; beacons.push({ event, details }); },
  });
  controller.source = 'transcript';
  // The same minimal overlay DOM the first-window tests above build.
  controller._buildDom = () => {
    controller.el = { focus() {} };
    controller.spacerEl = { style: {} };
    controller.scrollEl = { scrollTop: 0, scrollHeight: 100, removeEventListener() {} };
  };

  const entered = await controller._enterTranscript('top-edge', live);

  assert.strictEqual(entered, false);
  assert.strictEqual(controller.lastError, 'source-missing');
  assert.strictEqual(beacons.length, 1);
  assert.strictEqual(beacons[0].details.source, 'transcript');
  assert.strictEqual(beacons[0].details.errorCode, 'source-missing');
  assert.strictEqual(beacons[0].details.reason, 'source-unreadable');
});
