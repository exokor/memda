'use strict';
// @test-inputs: ../public/js/row-join.js ../public/js/history-painted-rows.js ../public/js/history-scroller.js ../public/js/history-page-fetch.js ../public/js/history-seam-rejoin.js ../public/js/history-app-seam.js ../public/js/terminal-history-viewport.js

// Pure core of the history viewport (public/js/terminal-history-viewport.js).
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
    // Minimal real write path (matches the call-time resolution an earlier test pins) so any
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
// The top-edge refusal truth table.
//
// THE FAILURE: a session cold-resumed had blank rows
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
// pre-fetch guard; the "unknown total => try, then refuse on an actually empty first
// window" rule is the ONLY refusal path now, covered by the two tests above that pin it.


// ===========================================================================
// The app-view seam -- enterAboveApp/exitToApp/prefetchNextSegment/showBoundaryChip. Sandboxed
// the same way as the top-edge refusal suite above (hasDom is frozen at the top-of-file require),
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
function chipOn(el) {
  return (el.children || []).find((c) => c.className === 'ctm-history-affordance-chip') || null;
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
function fakeWheel(deltaY) {
  const calls = { preventDefault: 0, stopPropagation: 0 };
  return Object.assign({ deltaY, deltaX: 0, deltaMode: 0,
    preventDefault() { calls.preventDefault += 1; },
    stopPropagation() { calls.stopPropagation += 1; } }, { _calls: calls });
}
function fakeKey(key, opts) {
  const calls = { preventDefault: 0, stopPropagation: 0 };
  return Object.assign({ key, metaKey: false, ctrlKey: false,
    preventDefault() { calls.preventDefault += 1; },
    stopPropagation() { calls.stopPropagation += 1; } }, opts, { _calls: calls });
}
const tailPage = (n) => ({ ok: true, rows: Array.from({ length: n }, (_, i) => 'row ' + i), olderCursor: null, reachedStart: true });
// Rows long enough (16+ characters) to carry a full vote in the offset alignment.
const votingRow = (i) => 'row ' + i + ' of the page, long enough';
const anchoredPage = (n, anchorAt) => ({
  ok: true, olderCursor: null, reachedStart: true,
  rows: Array.from({ length: n }, (_, i) => (i === anchorAt ? 'ANCHOR row that is long enough to match' : votingRow(i))),
});
// ---- The painted region, the clip under the band, commitPainted ----
async function paintedReader(id, { pinned = 2, top = 50 } = {}) {
  const box = nativeSandbox(() => Promise.resolve({ status: 200, json: async () => tailPage(60) }));
  box.HistoryPaintedRows.noteFrame({ id }, { epoch: 1, top, pinned, floor: 0 });
  const pane = nativeLive();
  pane.xtermEl.style.marginTop = '3px';
  const live = { container: pane.container, term: pane.term };
  const controller = box.TerminalHistoryViewport.attach(id, { getLive: () => live, sendDiag: () => {} });
  const entered = box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });
  return { box, pane, controller, entered, P: box.HistoryPaintedRows, HS: box.HistoryScroller, id };
}
const framePainted = (top, from, extra) => Object.assign({ epoch: 1, top, pinned: 2, floor: 0 }, from === undefined ? {} : { from, rows: Array.from({ length: top - from }, (_, i) => 'painted ' + (from + i)) }, extra || {});
function Pages_paintedCount(controller) { return require('../public/js/history-transcript-pages.js').paintedCount(controller._transcriptModel); }
test('exitToApp exits the app-view segment silently, restores focus to the live term, and shows the "Back to live" chip', async () => {
  const anchorCursor = 'anchor-cursor-token-2';
  const fetchImpl = async (url) => {
    if (!url.includes('cursor=')) return { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: anchorCursor, itemId: 'gen:agent:hash:9' } } }) };
    return { status: 200, json: async () => ({ ok: true, rows: ['[Conversation compacted]'], olderCursor: null, reachedStart: true }) };
  };
  const { HV: HVs } = appViewSandbox(fetchImpl);
  const live = appViewLive();
  let focused = 0;
  live.term.focus = () => { focused += 1; };
  const controller = HVs.attach('appview-exit-sess', { getLive: () => live, sendDiag: () => {} });
  await controller.enterAboveApp('app-top');
  assert.strictEqual(controller.active, true);

  const exited = controller.exitToApp();

  assert.strictEqual(exited, true);
  assert.strictEqual(controller.active, false);
  assert.strictEqual(controller._appViewSegment, false);
  assert.strictEqual(focused, 1);
  const chip = chipOn(live.container);
  assert.ok(chip, '"Back to live" chip is shown on the live container once the overlay is torn down');
  assert.strictEqual(chip.textContent, 'Back to live');
});
test('exitToApp is a no-op when the currently-mounted reader is not the app-view segment', () => {
  const { HV: HVs } = appViewSandbox();
  const live = appViewLive();
  const controller = HVs.attach('appview-noop-exit-sess', { getLive: () => live });
  controller.active = true;
  controller._appViewSegment = false;
  controller.exit = () => { throw new Error('must not exit a non-app-view segment through exitToApp'); };

  assert.strictEqual(controller.exitToApp(), false);
});
test('showBoundaryChip is suppressed when the reader is closed and the live term is already at its own tail', () => {
  const { HV: HVs } = appViewSandbox();
  const live = appViewLive();
  live.term.buffer.active = { type: 'normal', viewportY: 5, baseY: 5 };
  const controller = HVs.attach('chip-tail-sess', { getLive: () => live });

  const shown = controller.showBoundaryChip('archive');

  assert.strictEqual(shown, false);
  assert.strictEqual(chipOn(live.container), null);
});
// Gesture-probe reuse (a regression: the organic hand-off went from 959ms to 1822ms, and 1 of
// 20 crossings was lost). The older test that stood here
// (now deleted) asserted the BUGGY behavior as correct: it expected enterAboveApp to start a
// SECOND, fresh probe (2 more requests) after the wheel gesture's own probe had already
// settled, "mounting from the newest probe's anchor" -- that "newest" fetch was exactly the
// wasted round trip causing the regression. Gesture identity is now explicit
// (`_appViewGesture`/`_appViewPrefetchGesture`), replacing the in-flight-vs-settled heuristic
// that couldn't tell "this gesture's own probe just finished" from "a stale gesture, refetch".

test('a settled wheel-gesture probe is reused by enterAboveApp with ZERO additional fetches', async () => {
  const calls = [];
  const responses = [
    { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: 'A-cursor', itemId: 'gen:a:hash:1' } } }) },
    { status: 200, json: async () => ({ ok: true, rows: ['A row'], olderCursor: null, reachedStart: true }) },
  ];
  const fetchImpl = async (url) => { calls.push(url); return responses[calls.length - 1]; };
  const { HV: HVs } = appViewSandbox(fetchImpl);
  const live = appViewLive();
  const controller = HVs.attach('prefetch-gesture-sess', { getLive: () => live });

  const started = controller.prefetchNextSegment('app-wheel'); // the ONE call per gesture
  assert.strictEqual(started, true);
  await controller._appViewPrefetchPromise; // the gesture's own probe settles: anchor A cached
  assert.strictEqual(calls.length, 2, 'the gesture\'s own anchor probe, then its first-page fetch');
  assert.strictEqual(controller._appViewAnchor.cursor, 'A-cursor');

  const entered = await controller.enterAboveApp('app-top');

  assert.strictEqual(entered, true);
  assert.strictEqual(calls.length, 2, 'ZERO additional fetches -- enterAboveApp reused the gesture\'s already-settled probe');
  assert.strictEqual(controller._transcriptModel.cursors.get(0).olderCursor, null, 'reachedStart:true on that page -- no further older cursor');
  assert.deepStrictEqual(controller._transcriptModel.pages.get(0), ['A row'], 'mounted from the settled probe\'s own cached page, not a re-fetch');
});
test('enterAboveApp with no preceding wheel gesture starts its own probe', async () => {
  const calls = [];
  const responses = [
    { status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: 'X-cursor', itemId: 'gen:x:hash:1' } } }) },
    { status: 200, json: async () => ({ ok: true, rows: ['X row'], olderCursor: null, reachedStart: true }) },
  ];
  const fetchImpl = async (url) => { calls.push(url); return responses[calls.length - 1]; };
  const { HV: HVs } = appViewSandbox(fetchImpl);
  const live = appViewLive();
  const controller = HVs.attach('direct-enter-sess', { getLive: () => live });

  // No prefetchNextSegment('app-wheel') call precedes this -- a direct entry (e.g. a
  // non-wheel trigger) has no gesture probe to reuse and must start exactly one of its own.
  const entered = await controller.enterAboveApp('app-top');

  assert.strictEqual(entered, true);
  assert.strictEqual(calls.length, 2, 'exactly one probe: the anchor fetch, then its first-page fetch');
  assert.ok(calls[0].includes('direction=older') && !calls[0].includes('cursor='), 'the anchor probe');
  assert.ok(calls[1].includes('cursor=X-cursor'), 'mounted from that probe\'s own anchor');
});
test('two overlapping gestures -- the second (newer) gesture\'s anchor wins even if the first gesture\'s response arrives late', async () => {
  const anchorDeferred = [];
  const fetchImpl = (url) => {
    if (url.includes('direction=older') && !url.includes('cursor=')) {
      return new Promise((resolve) => { anchorDeferred.push({ url, resolve }); });
    }
    const m = url.match(/cursor=([^&]+)/);
    const cursor = m ? decodeURIComponent(m[1]) : '';
    return Promise.resolve({ status: 200, json: async () => ({ ok: true, rows: [cursor + ' row'], olderCursor: null, reachedStart: true }) });
  };
  const { HV: HVs } = appViewSandbox(fetchImpl);
  const controller = HVs.attach('two-gestures-sess', { getLive: () => null });

  const g1 = controller.prefetchNextSegment('app-wheel'); // gesture 1
  const g2 = controller.prefetchNextSegment('app-wheel'); // gesture 2 -- a real second gesture, never blocked by gesture 1 still being in flight
  assert.strictEqual(g1, true);
  assert.strictEqual(g2, true, 'a second gesture is never blocked by an earlier one still in flight');
  assert.strictEqual(anchorDeferred.length, 2, 'each gesture dispatches its own anchor probe');

  // Gesture 2 (the newer, real one) settles first.
  anchorDeferred[1].resolve({ status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: 'B-cursor', itemId: 'gen:b:hash:2' } } }) });
  await controller._appViewPrefetchPromise; // `_appViewPrefetchPromise` was last assigned by gesture 2
  assert.strictEqual(controller._appViewAnchor.cursor, 'B-cursor');

  // Gesture 1's stale anchor probe finally resolves late -- guarded by gesture identity, it
  // must never clobber gesture 2's already-settled anchor.
  anchorDeferred[0].resolve({ status: 200, json: async () => ({ ok: true, anchors: { compactBoundary: { cursor: 'A-cursor', itemId: 'gen:a:hash:1' } } }) });
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.strictEqual(controller._appViewAnchor.cursor, 'B-cursor', 'the second gesture\'s anchor wins; the stale first gesture\'s late response is ignored');
});
test('prefetchNextSegment with any other reason calls the existing normal-buffer prefetchNewestPage(true)', () => {
  const { HV: HVs } = appViewSandbox();
  const controller = HVs.attach('prefetch-buffer-sess', { getLive: () => null });
  let calledWith = 'unset';
  controller.prefetchNewestPage = (force) => { calledWith = force; return true; };

  const result = controller.prefetchNextSegment('buffer-top');

  assert.strictEqual(result, true);
  assert.strictEqual(calledWith, true);
});
test('enterContinuous mounts the native scroller on the tick -- skeleton band, chip in the pane, no transform, scrollTop = H0 - px -- then the first page lands anchored', async () => {
  const calls = [];
  const box = nativeSandbox((url) => { calls.push(url); return Promise.resolve({ status: 200, json: async () => tailPage(60) }); });
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term };
  const controller = box.TerminalHistoryViewport.attach('native-enter', { getLive: () => live, sendDiag: () => {} });

  const enterPromise = box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });

  // Everything up to the first await ran synchronously (no `await` yet in this test).
  const rh = controller.rowHeight;
  assert.strictEqual(controller.active, true, 'mounted on this tick');
  assert.strictEqual(controller._continuousSegment, true);
  assert.strictEqual(controller.scrollEl, pane.scroller);
  assert.strictEqual(controller.el, controller.spacerEl);
  assert.strictEqual(pane.scroller.children[0], pane.xtermEl, 'the LIVE .xterm stays first in DOM order');
  assert.ok(pane.scroller.children.includes(controller.spacerEl), 'the history band is in flow inside the scroller');
  const H0 = Math.max((24 + 1) * rh, 432);
  assert.strictEqual(controller.spacerEl.style.height, H0 + 'px');
  assert.strictEqual(pane.scroller.scrollTop, H0 - 120, 'the live terminal sits exactly 120px lower');
  assert.strictEqual(pane.xtermEl.style.transform, undefined, 'no transform on the live terminal, ever');
  assert.strictEqual(pane.xtermEl.style.willChange, undefined);
  assert.strictEqual(pane.xtermEl.style.height, '100%');
  assert.strictEqual(controller.term.rows, 24 + 1, 'skeleton rows + the seam row, ZERO live rows copied');
  const seg = require('../public/js/history-segments.js');
  const lastWrite = controller.term.writes[controller.term.writes.length - 1];
  assert.ok(lastWrite.includes(seg.SEAM_TEXT.joinUnproven), 'seam row present (nothing landed yet: the join is not proven)');
  assert.strictEqual(lastWrite.split('⋯').length - 1, 24, 'skeleton rows painted on the entry tick');
  assert.ok(controller._continuousLoadingChipEl, 'the loading chip is up while the probe is in flight');
  assert.strictEqual(controller._continuousLoadingChipEl.parentNode, pane.container, 'chip lives in the pane container, not the scrolling spacer');
  assert.strictEqual(controller._continuousLoadingChipEl.textContent, 'Loading older history…');
  assert.strictEqual(controller.scrollEl._listeners.wheel, undefined, 'no wheel listener: the native scroller consumes the wheel');

  const distanceBefore = parseFloat(controller.spacerEl.style.height) - pane.scroller.scrollTop;
  await enterPromise;
  assert.strictEqual(calls.length, 1, 'only the tail probe ran');
  assert.strictEqual(controller._transcriptModel.pages.get(0).length, 60);
  assert.strictEqual(controller._transcriptDone, true);
  assert.strictEqual(controller._continuousLoadingChipEl, null, 'chip cleared once the page landed');
  const H1 = parseFloat(controller.spacerEl.style.height);
  assert.strictEqual(H1, (60 + 1) * rh);
  assert.ok(Math.abs((H1 - pane.scroller.scrollTop) - distanceBefore) <= 1, 'distance to the live terminal held constant across the landing');
  assert.strictEqual(controller.term.rows, 61);
  // The unproven landing also records its diagnostics (`dup` live rows the transcript window
  // holds -- this fake live pane is an alternate buffer, so no live rows -- and `blk` the kinds of rows the screen does not hold).
  // With no live rows at all tailWordCut has no start row (`s < 0`), so the refusal is `noknown` and there is no row to name.
  assert.deepEqual(JSON.parse(JSON.stringify(controller._continuousCut)), { cut: 60, kind: 'none', by: null, run: null, overlap: 0, repeat: 0, extra: 0, reason: 'noknown', verified: false, hidden: 0, below: 0, landing: 'entry', liveRow: null, dup: 0, blk: 'other', why: 'noknown', lossAt: null, lossCls: '' }, 'no twin found -- the whole page is resident');
  controller.exit({ silent: true });
  assert.strictEqual(pane.scroller.children.length, 1, 'exit removed the spacer and never touched .xterm');
  assert.strictEqual(pane.xtermEl.style.height, '0');
  assert.strictEqual(pane.scroller.scrollTop, 0);
});
test('a cached prefetch is cut FIRST and mounts as real rows on the tick -- zero fetches, no skeleton, no loading chip', async () => {
  const calls = [];
  const box = nativeSandbox((url) => { calls.push(url); return Promise.resolve({ status: 200, json: async () => tailPage(3) }); });
  box.LiveRowsSerializer = { serializeLiveRows: () => ['ANCHOR row that is long enough to match', votingRow(31), votingRow(32), votingRow(33)] }; // the live screen shows page rows 30..33 (a run of three is a twin)
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term };
  const controller = box.TerminalHistoryViewport.attach('native-prefetched', { getLive: () => live, sendDiag: () => {} });
  // The proof is content -- the twin is the page's TAIL, so the page is exactly as long as the screen redraws it
  // (the live screen's last row is the transcript's last row). The old `anchoredPage(40, 30)` left page rows 34..39 drawn by nothing, and a twin nothing
  // redraws is no proof: the prefetched body was discarded and fetched again.
  controller._continuousPrefetchBody = anchoredPage(34, 30);

  const result = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 90 });

  assert.strictEqual(result, true);
  assert.strictEqual(calls.length, 0, 'the prefetch was consumed, nothing fetched');
  assert.strictEqual(controller._histPrefetched, true);
  assert.strictEqual(controller._continuousPrefetchBody, null);
  assert.strictEqual(controller._continuousLoadingChipEl, undefined, 'no loading chip when rows are on screen already');
  const rh = controller.rowHeight;
  assert.strictEqual(controller.spacerEl.style.height, (31 * rh) + 'px', 'cut at the aligned offset: 30 rows + the seam');
  assert.strictEqual(pane.scroller.scrollTop, 31 * rh - 90);
  const lastWrite = controller.term.writes[controller.term.writes.length - 1];
  assert.ok(lastWrite.includes('row 29') && !lastWrite.includes('ANCHOR') && !lastWrite.includes('⋯'), 'honest first paint');
  assert.strictEqual(controller._transcriptModel.pages.get(0).length, 30);
  controller.exit({ silent: true });
});
// A cached page whose cut finds no anchor on the live screen (the screen moved past it), or
// one older than its TTL while the output sequence moved, is discarded -- the entry takes the
// skeleton path and fetches page 0 fresh.
test('a cached prefetch with no anchor on the live screen is discarded and fetched fresh (prefetched:false); a stale-by-TTL one too', async () => {
  for (const [name, mutate] of [
    ['no anchor', (c) => { c._continuousPrefetchBody = anchoredPage(40, 30); }],
    ['expired', (c) => { c._continuousPrefetchBody = anchoredPage(40, 30); c._continuousPrefetchAt = Date.now() - 60000; c._continuousPrefetchKey = '1:1'; }],
  ]) {
    const calls = [];
    const box = nativeSandbox((url) => { calls.push(url); return Promise.resolve({ status: 200, json: async () => tailPage(5) }); });
    box.LiveRowsSerializer = { serializeLiveRows: () => (name === 'no anchor' ? ['a live row the transcript page does not have'] : ['ANCHOR row that is long enough to match', votingRow(31), votingRow(32), votingRow(33)]) };
    const pane = nativeLive();
    const live = { container: pane.container, term: pane.term, session: { _stateSyncBaseline: { seq: 9, socketGeneration: 1 } } };
    const controller = box.TerminalHistoryViewport.attach('native-discard-' + name.replace(' ', '-'), { getLive: () => live, sendDiag: () => {} });
    mutate(controller);
    const result = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 90 });
    assert.strictEqual(result, true, name);
    assert.strictEqual(calls.length, 1, name + ': page 0 fetched fresh');
    assert.strictEqual(controller._histPrefetched, false, name);
    assert.strictEqual(controller._continuousPrefetchBody, null, name + ': the stale body is gone');
    assert.strictEqual(controller._transcriptModel.pages.get(0).length, 5, name);
    controller.exit({ silent: true });
  }
});
test('the reader has no wheel listener; the scroll event that reaches rest exits, anything short of it stays open', async () => {
  const box = nativeSandbox(() => Promise.resolve({ status: 200, json: async () => tailPage(60) }));
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term };
  const controller = box.TerminalHistoryViewport.attach('native-rest', { getLive: () => live, sendDiag: () => {} });
  await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });
  const H = parseFloat(controller.spacerEl.style.height);
  assert.strictEqual(pane.scroller._listeners.wheel, undefined);
  const onScroll = pane.scroller._listeners.scroll;
  assert.ok(onScroll.length >= 1);

  pane.scroller.scrollTop = H - 5;
  onScroll.forEach((fn) => fn({}));
  assert.strictEqual(controller.active, true, '5px short of rest: stays open');
  pane.scroller.scrollTop = H;
  onScroll.forEach((fn) => fn({}));
  assert.strictEqual(controller.active, false, 'exited on the scroll event that reached rest');
  assert.strictEqual(pane.scroller.scrollTop, 0);
  assert.strictEqual(pane.xtermEl.style.flex, '1', 'inline styles restored');
});
test('a continuous reader closed through the module exit(id) leaves through the scroller exit and never scrolls the LIVE terminal to line 0', async () => {
  const box = nativeSandbox(() => Promise.resolve({ status: 200, json: async () => tailPage(60) }));
  const scrolled = [];
  const pane = nativeLive({ term: { cols: 80, rows: 24, buffer: { active: { type: 'alternate', viewportY: 0, baseY: 0, getLine: () => null } }, scrollToLine: (n) => scrolled.push(n) } });
  const live = { container: pane.container, term: pane.term, writer: {} };
  const diags = [];
  const controller = box.TerminalHistoryViewport.attach('continuous-module-exit', { getLive: () => live, sendDiag: (payload, kind) => diags.push({ payload, kind }) });
  await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });
  diags.length = 0;

  assert.strictEqual(box.TerminalHistoryViewport.exit('continuous-module-exit'), true);

  assert.strictEqual(controller.active, false);
  assert.deepStrictEqual(scrolled, [], 'the live terminal is never scrolled to line 0 by a continuous reader closing');
  assert.strictEqual(pane.scroller.children.length, 1, 'the scroller unmounted');
  assert.ok(diags.some((d) => d.kind === 'history-seam-crossing' && d.payload.from === 'transcript' && d.payload.to === 'appView'), 'left through exitContinuous: the crossing beacon');
});
test('the history-seam-crossing beacons carry the join fields (joinKind, joinRun, joinOverlap, joinReason, paintedRows, paintedHoles, paintedSeg, seamRefreshes) and none of the retired seam fields', async () => {
  const box = nativeSandbox(() => Promise.resolve({ status: 200, json: async () => tailPage(60) }));
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term };
  const diags = [];
  const controller = box.TerminalHistoryViewport.attach('beacon-fields', { getLive: () => live, sendDiag: (payload, kind) => diags.push({ payload, kind }) });
  await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });
  assert.strictEqual(box.TerminalHistoryViewport.exit('beacon-fields'), true);
  const crossings = diags.filter((d) => d.kind === 'history-seam-crossing').map((d) => d.payload);
  assert.ok(crossings.length >= 2, 'the entry and the exit each beacon');
  const exit = crossings[crossings.length - 1];
  // The content proof adds exactly two keys to the beacon (`joinVerified`, `joinHidden`) and drops none -- the
  // retired `paintedFence` stays so the key set never shrinks. A follow-up adds one more (`joinBelow`).
  // The budget is the SERVER's stored-key cap, not the raw key count: lib/client-diag-handler.js MAX_GENERIC_DETAIL_KEYS = 32, and its
  // loop stores only number (finite) / boolean / string / string-array values -- a null-valued key never reaches the DB, so it is not
  // counted here. The count of STORED keys is asserted; the raw key total is logged for information only.
  const storedValue = (v) => (typeof v === 'number' ? Number.isFinite(v) : typeof v === 'boolean' || typeof v === 'string' || (Array.isArray(v) && v.every((item) => typeof item === 'string')));
  const storedKeys = Object.keys(exit).filter((key) => storedValue(exit[key]));
  console.log(`[beacon-fields] beacon key count (informational, not asserted): ${Object.keys(exit).length}`);
  assert.ok(storedKeys.length <= 32, `lib/client-diag-handler.js MAX_GENERIC_DETAIL_KEYS = 32: the seam-crossing payload stores ${storedKeys.length} keys (${storedKeys.sort().join(',')})`);
  assert.deepEqual(
    { joinKind: exit.joinKind, joinRun: exit.joinRun, joinOverlap: exit.joinOverlap, joinReason: exit.joinReason, joinVerified: exit.joinVerified, joinHidden: exit.joinHidden, paintedRows: exit.paintedRows, paintedHoles: exit.paintedHoles, paintedEpoch: exit.paintedEpoch, paintedRevision: exit.paintedRevision, paintedBreaks: exit.paintedBreaks, joinRepeat: exit.joinRepeat, joinExtra: exit.joinExtra, joinDup: exit.joinDup, joinBlk: exit.joinBlk, joinWhy: exit.joinWhy, joinLossAt: exit.joinLossAt, joinLossCls: exit.joinLossCls, seamRefreshes: exit.seamRefreshes },
    // This landing is `none` (no twin), so it carries its diagnostics -- the fake live pane is
    // an alternate buffer with no readable rows (dup 0) against a page of 'row N' text (every tail class is 'other').
    // With no live rows tailWordCut finds no start row (`s < 0`): `noknown`, and no refusing row to name. The record also
    // says whether a content proof backed it (`joinVerified`) and how many transcript rows the cut hid (`joinHidden`) -- neither did.
    { joinKind: 'none', joinRun: null, joinOverlap: 0, joinReason: 'noknown', joinVerified: false, joinHidden: 0, paintedRows: 0, paintedHoles: 0, paintedEpoch: null, paintedRevision: null, paintedBreaks: 0, joinRepeat: 0, joinExtra: 0, joinDup: 0, joinBlk: 'other', joinWhy: 'noknown', joinLossAt: null, joinLossCls: null, seamRefreshes: 0 },
    'the record the reader closed with',
  );
  // The fence is no longer an input or a proof -- the beacon keeps reporting the host's fact, always null on a record built by this client.
  assert.strictEqual(exit.paintedFence, null, 'no record carries a fence');
  for (const payload of crossings) for (const gone of ['seamOffset', 'seamVotes', 'seamCut', 'seamAligned', 'seamRecuts']) assert.ok(!(gone in payload), `${gone} is retired`);
  assert.strictEqual(crossings[0].joinKind, null, 'before anything landed there is no join to report');
});
test('painted: the entry lands one pane above REST = H - clip, the live .xterm is pulled up by the pinned rows, no write subscription is made on the live terminal, and exit restores the margin', async () => {
  const r = await paintedReader('painted-clip-entry', { pinned: 2 });
  const { controller, pane } = r;
  const rh = controller.rowHeight;
  const H0 = Math.max(25 * rh, 432);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(controller._transcriptModel.painted)), { epoch: 1, join: 50, top: 50, pinned: 2, revision: 0, breaks: [] });
  assert.strictEqual(pane.xtermEl.style.marginTop, (-2 * rh) + 'px');
  assert.strictEqual(pane.xtermEl.style.height, '100%', 'the live element stays one screen');
  assert.strictEqual(pane.scroller.scrollTop, H0 - 2 * rh - 120, 'entry: rest less the distance');
  assert.strictEqual(r.HS.clipPx(controller), 2 * rh);
  assert.strictEqual(r.HS.restOf(controller), H0 - 2 * rh);
  assert.ok(/z-index:1;/.test(controller.spacerEl.style.cssText), 'the band paints above the live rows pulled up under it');
  assert.strictEqual(pane.term.writeSubscriptions, 0, 'nothing subscribes to the live terminal writes any more');
  await r.entered;
  assert.strictEqual(pane.term.writeSubscriptions, 0);

  // isAtRest counts the clip: rest is H - clip, and the scroll event that reaches it exits.
  const H = parseFloat(controller.spacerEl.style.height);
  const onScroll = pane.scroller._listeners.scroll;
  pane.scroller.scrollTop = H - 2 * rh - 5;
  assert.strictEqual(r.HS.isAtRest(controller), false);
  onScroll.forEach((fn) => fn({}));
  assert.strictEqual(controller.active, true, '5px short of rest: stays open');
  pane.scroller.scrollTop = H - 2 * rh - 0.25;
  assert.strictEqual(r.HS.isAtRest(controller), true, 'within half a pixel of H - clip');
  onScroll.forEach((fn) => fn({}));
  assert.strictEqual(controller.active, false, 'exited on the scroll event that reached rest');
  assert.strictEqual(pane.xtermEl.style.marginTop, '3px', 'the closed pane is what it was');
  assert.strictEqual(pane.scroller.scrollTop, 0);
});
test('painted: a change while the live top edge is in view keeps the distance to rest (never at rest); one below the viewport leaves scrollTop alone; an identical state does nothing', async () => {
  const r = await paintedReader('painted-commit', { pinned: 2 });
  await r.entered;
  const { controller, pane, P, HS, id } = r;
  const rh = controller.rowHeight;
  let renders = 0;
  const render = controller._renderTranscript;
  controller._renderTranscript = function counted() { renders += 1; return render.call(this); };

  // Attached: 100 px above rest, three rows leave the app's screen.
  pane.scroller.scrollTop = HS.restOf(controller) - 100;
  const dist = () => HS.restOf(controller) - pane.scroller.scrollTop;
  P.noteFrame({ id }, framePainted(53, 50));
  assert.strictEqual(controller._transcriptModel.painted.top, 53);
  assert.strictEqual(Math.round(dist() * 100) / 100, 100, 'the live terminal did not move on screen');
  assert.strictEqual(parseFloat(controller.spacerEl.style.height), (61 + 3) * rh, 'the band grew by the three painted rows');
  assert.strictEqual(HS.isAtRest(controller), false);
  assert.strictEqual(controller.active, true);
  const lastWrite = controller.term.writes[controller.term.writes.length - 1];
  assert.ok(lastWrite.includes('painted 52'), 'the painted rows are drawn');

  // The pinned count changes too: the clip follows and the distance is still kept.
  P.noteFrame({ id }, framePainted(54, 53, { pinned: 3 }));
  assert.strictEqual(pane.xtermEl.style.marginTop, (-3 * rh) + 'px');
  assert.strictEqual(Math.round(dist() * 100) / 100, 100);

  // Identical state: no render, no scroll write.
  renders = 0;
  const writesBefore = pane.scroller.scrollWrites;
  P.noteFrame({ id }, framePainted(54, undefined, { pinned: 3 }));
  assert.strictEqual(renders, 0, 'nothing changed: no render');
  assert.strictEqual(pane.scroller.scrollWrites, writesBefore, 'nothing changed: no scroll write');

  // Stable: the viewport is far above the live top edge -- scrollTop is untouched, the model still updates.
  pane.scroller.scrollTop = 200;
  const stableWrites = pane.scroller.scrollWrites;
  P.noteFrame({ id }, framePainted(60, 54, { pinned: 3 }));
  assert.strictEqual(controller._transcriptModel.painted.top, 60, 'the model updates');
  assert.strictEqual(pane.scroller.scrollTop, 200, 'the row under the top edge did not move');
  assert.strictEqual(pane.scroller.scrollWrites, stableWrites, 'no scroll write below the viewport');
  controller.exit({ silent: true });
});
test('painted: a frame that moves an attached reader leaves every row of the needed window drawn when commitPainted returns (no one-frame gap at the bottom edge)', async () => {
  const r = await paintedReader('painted-bottom-edge', { pinned: 2 });
  await r.entered;
  const { controller, pane, P, HS, id } = r;
  P.noteFrame({ id }, framePainted(56, 50));
  pane.scroller.scrollTop = HS.restOf(controller) - 100;
  const seen = [];
  const render = controller._renderTranscript;
  controller._renderTranscript = function recorded() { seen.push(pane.scroller.scrollTop); return render.call(this); };
  for (let top = 57; top <= 60; top += 1) {
    seen.length = 0;
    P.noteFrame({ id }, framePainted(top, top - 1));
    assert.ok(seen.length >= 2 && seen[seen.length - 1] === pane.scroller.scrollTop, `top ${top}: the last render saw the scrollTop the anchor left (${seen.join(',')} -> ${pane.scroller.scrollTop})`);
    const win = HS.neededRowWindow(controller);
    const drawnFrom = controller._bandStart;
    const drawnTo = drawnFrom + controller._bandLines.length;
    const docRows = Math.round(parseFloat(controller.spacerEl.style.height) / controller.rowHeight);
    assert.ok(drawnFrom <= Math.max(0, win.topRow) && drawnTo >= Math.min(win.bottomRow, docRows), `top ${top}: drawn [${drawnFrom}, ${drawnTo}) covers the needed window [${win.topRow}, ${win.bottomRow}) of ${docRows} rows`);
  }
  controller.exit({ silent: true });
});
test('painted: an epoch change (top and join both down by 2) never exits an attached reader -- not in commitPainted, not on the scroll event its anchor causes', async () => {
  const r = await paintedReader('painted-epoch-exit', { pinned: 2 });
  await r.entered;
  const { controller, pane, P, HS, id } = r;
  P.noteFrame({ id }, framePainted(56, 50));
  const onScroll = pane.scroller._listeners.scroll;
  for (const dist of [100, 40, 18, 1]) {
    pane.scroller.scrollTop = HS.restOf(controller) - dist;
    const t0 = controller._transcriptModel.painted.top;
    const epoch = controller._transcriptModel.painted.epoch + 1;
    P.noteFrame({ id }, { epoch, top: t0 - 2, pinned: 2, floor: 0 });
    assert.strictEqual(controller._transcriptModel.painted.top, t0 - 2);
    assert.strictEqual(controller.active, true, `dist ${dist}: still open after commitPainted`);
    assert.strictEqual(HS.isAtRest(controller), false, `dist ${dist}: not at rest (scrollTop ${pane.scroller.scrollTop}, rest ${HS.restOf(controller)})`);
    onScroll.forEach((fn) => fn({}));
    assert.strictEqual(controller.active, true, `dist ${dist}: still open after the scroll event`);
    assert.strictEqual(HS.isAtRest(controller), false);
  }
  controller.exit({ silent: true });
});
test('painted: a row appended with the live edge attached is ONE small write (the second render of the task writes nothing), the last band row is the row that left the live screen, and a retry still repaints', async (t) => {
  const r = await paintedReader('painted-one-write', { pinned: 2 });
  await r.entered;
  const { controller, pane, P, HS, id } = r;
  P.noteFrame({ id }, framePainted(56, 50));
  pane.scroller.scrollTop = HS.restOf(controller) - 100;
  const pending = [];
  r.box.TerminalProjectionWriter = { write: (term, data, cb) => term.write(data, () => { pending.push(cb); }) }; // a real xterm acknowledges a write in a later task
  const win = controller.windowEl;
  for (let top = 57; top <= 59; top += 1) {
    const writes = controller.term.writes.length;
    P.noteFrame({ id }, framePainted(top, top - 1));
    const written = controller.term.writes.slice(writes);
    assert.strictEqual(written.length, 1, `top ${top}: one payload, not one per render (${written.map((x) => x.length).join(',')} bytes)`);
    assert.ok(!written[0].includes('\x1b[2J'), `top ${top}: an appended row is a row write, never an erase-all repaint`);
    assert.ok(written[0].includes(`painted ${top - 1}`), `top ${top}: the payload carries the row that left the live screen`);
    assert.ok(/painted \d+$/.test(controller._bandLines[controller._bandLines.length - 1]) && controller._bandLines[controller._bandLines.length - 1].endsWith(`painted ${top - 1}`), `top ${top}: the last band row is row ${top - 1}`);
    assert.strictEqual(controller.term.rows, controller._bandLines.length);
    assert.strictEqual(win.style.overflow, 'hidden', 'the grown rows are clipped until the payload is parsed');
    pending.splice(0).forEach((fn) => fn());
    assert.strictEqual(win.style.height, '', `top ${top}: the one acknowledgement releases the clip`);
    assert.strictEqual(controller._painted, controller._pendingPaint);
  }
  // A retry (no acknowledgement within 150 ms) draws the band again even though its lines did not change.
  const writes = controller.term.writes.length;
  // The unacknowledged payload makes the controller retry on its own 150 ms paint check
  // (Controller._queueAcknowledgedPaint arms a bare global setTimeout). Own that timer with a fake clock
  // for this test (clock-free): the retry then fires exactly once per tick on any
  // host, however loaded -- no wall-clock wait, and no window in which a second retry can land.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  r.box.setTimeout = setTimeout; r.box.clearTimeout = clearTimeout; // the vm context captured the real pair when the sandbox was built
  P.noteFrame({ id }, framePainted(60, 59));
  pending.length = 0; // never acknowledged
  assert.strictEqual(controller._bandQueued, true);
  controller._renderTranscript(); // same lines while the payload is in flight: nothing
  assert.strictEqual(controller.term.writes.length, writes + 1);
  t.mock.timers.tick(150);
  assert.strictEqual(controller.term.writes.length, writes + 2, 'no acknowledgement: the 150 ms paint check repaints the band exactly once');
  // The retry is the controller's own loop, not the clock's: with the payload still unacknowledged the next
  // check draws again (history-app-seam.js: "the retry draws again whatever is on the screen").
  t.mock.timers.tick(150);
  assert.strictEqual(controller.term.writes.length, writes + 3, 'still unacknowledged: the next paint check draws again');
  pending.splice(0).forEach((fn) => fn());
  controller.exit({ silent: true });
});
test('painted: another segment removes the painted rows, the reader stays open and nothing throws; a null state ends the painted segment (no clip)', async () => {
  const r = await paintedReader('painted-seg-change', { pinned: 2 });
  await r.entered;
  const { controller, pane, P, HS, id } = r;
  const rh = controller.rowHeight;
  P.noteFrame({ id }, framePainted(56, 50));
  assert.strictEqual(Pages_paintedCount(controller), 6);
  pane.scroller.scrollTop = HS.restOf(controller) - 100;

  assert.doesNotThrow(() => P.noteFrame({ id }, { epoch: 2, top: 900, pinned: 2, floor: 0 }));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(controller._transcriptModel.painted)), { epoch: 2, join: 894, top: 900, pinned: 2, revision: 0, breaks: [] }, 'another epoch keeps the region its height (6 rows), as holes');
  assert.strictEqual(Pages_paintedCount(controller), 6, 'the region keeps its height: the old segment\'s rows are gone, six holes are drawn as skeleton');
  assert.strictEqual(controller.active, true, 'the reader stays open');
  assert.strictEqual(HS.isAtRest(controller), false);
  assert.strictEqual(P.rowsOf(id, 50, 56).every((row) => row === undefined), true, 'the store dropped the old segment');

  P.noteFrame({ id }, null);
  assert.strictEqual(controller._transcriptModel.painted, null);
  assert.strictEqual(pane.xtermEl.style.marginTop, '0px', 'no painted segment: no clip');
  assert.strictEqual(HS.clipPx(controller), 0);
  assert.strictEqual(parseFloat(controller.spacerEl.style.height), 61 * rh, 'transcript + divider only');
  assert.strictEqual(controller.active, true);
  controller.exit({ silent: true });
});
test('painted: a revision drops the rows from revisedFrom and redraws them; the join stays; a changed breaks list is a change of the region', async () => {
  const r = await paintedReader('painted-revision', { pinned: 2 });
  await r.entered;
  const { controller, P, id } = r;
  P.noteFrame({ id }, framePainted(56, 50));
  assert.strictEqual(Pages_paintedCount(controller), 6);
  assert.strictEqual(controller._transcriptModel.painted.revision, 0);
  P.noteFrame({ id }, framePainted(56, undefined, { revision: 1, revisedFrom: 53 }));
  assert.deepStrictEqual(Array.from(P.rowsOf(id, 50, 56)), ['painted 50', 'painted 51', 'painted 52', undefined, undefined, undefined], 'exactly the rows from revisedFrom are gone');
  assert.strictEqual(controller._transcriptModel.painted.revision, 1, 'the model took the new revision');
  assert.strictEqual(controller._transcriptModel.painted.join, 50, 'the join did not move');
  assert.strictEqual(Pages_paintedCount(controller), 6);
  P.noteFrame({ id }, framePainted(56, undefined, { revision: 1, breaks: [{ at: 52, reason: 'cols' }] }));
  assert.strictEqual(Pages_paintedCount(controller), 7, 'a break strictly inside the region takes a row of its own');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(controller._transcriptModel.painted.breaks)), [{ at: 52, reason: 'cols' }]);
  controller.exit({ silent: true });
});
test('module scrollBy on a mounted reader goes through the scroller with deltaMode normalised (px / rows / pages); there is no stepBy any more', async () => {
  const box = nativeSandbox(() => Promise.resolve({ status: 200, json: async () => tailPage(60) }));
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term };
  const controller = box.TerminalHistoryViewport.attach('native-scrollby', { getLive: () => live, sendDiag: () => {} });
  await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 300 });
  const rh = controller.rowHeight;
  const top0 = pane.scroller.scrollTop;
  assert.strictEqual(box.TerminalHistoryViewport.scrollBy('native-scrollby', -50, 0), true);
  assert.strictEqual(pane.scroller.scrollTop, top0 - 50);
  box.TerminalHistoryViewport.scrollBy('native-scrollby', -2, 1);
  assert.strictEqual(pane.scroller.scrollTop, top0 - 50 - 2 * rh);
  box.TerminalHistoryViewport.scrollBy('native-scrollby', -0.5, 2);
  assert.strictEqual(pane.scroller.scrollTop, top0 - 50 - 2 * rh - 216);
  assert.strictEqual(box.TerminalHistoryViewport.stepBy, undefined);
  controller.exit({ silent: true });
});
test('keys while open -- Arrow/Page/Home drive the native scroller, Escape and End exit, a typed key returns to live and is delivered, a bare modifier is swallowed', async () => {
  const enter = async (id) => {
    const box = nativeSandbox(() => Promise.resolve({ status: 200, json: async () => tailPage(60) }));
    const pane = nativeLive();
    const live = { container: pane.container, term: pane.term };
    const controller = box.TerminalHistoryViewport.attach(id, { getLive: () => live, sendDiag: () => {} });
    await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 300 });
    return { controller, pane, keydown: pane.scroller._listeners.keydown[0] };
  };
  let { controller, pane, keydown } = await enter('native-keys');
  assert.strictEqual(pane.scroller._listeners.keydown.length, 1);
  const top0 = pane.scroller.scrollTop;
  keydown(fakeKey('ArrowUp'));
  assert.strictEqual(pane.scroller.scrollTop, top0 - controller.rowHeight);
  const pageUp = fakeKey('PageUp');
  keydown(pageUp);
  assert.strictEqual(pane.scroller.scrollTop, top0 - controller.rowHeight - 432);
  assert.strictEqual(pageUp._calls.preventDefault, 1);
  keydown(fakeKey('Home'));
  assert.strictEqual(pane.scroller.scrollTop, 0);
  keydown(fakeKey('Shift'));
  assert.strictEqual(controller.active, true, 'a bare modifier leaves the reader open');
  assert.strictEqual(pane.term.inputs.length, 0, 'and delivers nothing');
  keydown(fakeKey('Escape'));
  assert.strictEqual(controller.active, false, 'Escape exits');
  assert.strictEqual(pane.term.inputs.length, 0, 'Escape delivers nothing');
  ({ controller, pane, keydown } = await enter('native-keys-typed'));
  const typed = fakeKey('a');
  keydown(typed);
  assert.strictEqual(controller.active, false, 'typing returns to live');
  assert.deepStrictEqual(pane.term.inputs.map((i) => [i[0], i[1]]), [['a', true]], 'the key reached the live terminal once, as user input');
  assert.strictEqual(controller.blockedKeystrokes, 0, 'nothing was refused');
  assert.strictEqual(typed._calls.stopPropagation, 1);
  assert.strictEqual(typed._calls.preventDefault, 1);
  ({ controller, pane, keydown } = await enter('native-keys-enter'));
  keydown(fakeKey('Enter'));
  assert.strictEqual(controller.active, false);
  assert.deepStrictEqual(pane.term.inputs.map((i) => i[0]), ['\r']);
  ({ controller, pane, keydown } = await enter('native-keys-esc2'));
  keydown(fakeKey('Escape'));

  ({ controller, pane, keydown } = await enter('native-keys-end'));
  keydown(fakeKey('End'));
  assert.strictEqual(controller.active, false, 'End exits');
});
test('the archive/plain-transcript overlay wheel listener is unchanged -- native path, exit only via _archiveAtNewest()', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-history-viewport.js'), 'utf8');
  const box = {
    console, setTimeout, clearTimeout, Date,
    document: { createElement: (tag) => wiredDomEl(tag), getElementById: () => null, head: { appendChild() {} } },
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryWindowCore: require('../public/js/history-window-core.js'),
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    Terminal: FakeHistoryTerminal,
  };
  vm.createContext(box);
  vm.runInContext(source, box, { filename: 'terminal-history-viewport.js' });
  const live = appViewLive();
  const controller = box.TerminalHistoryViewport.attach('archive-overlay-sess', { getLive: () => live, sendDiag: () => {} });
  controller._mountOverlay(live);
  assert.strictEqual(controller._continuousSegment, undefined, 'archive segment -- never continuous');
  let exited = false;
  controller._returnToLive = () => { exited = true; };
  controller._archiveAtNewest = () => true;
  const wheel = fakeWheel(120); // dy>0 -- browse-newer intent
  controller.el._listeners.wheel[0](wheel);
  assert.strictEqual(exited, true, 'archive branch keeps its old exit path, untouched by the continuous reader');
  assert.strictEqual(wheel._calls.preventDefault, 0, 'archive branch never calls preventDefault -- native scroll still happens');
});
// Superseding the old "no match -> compact-boundary
// anchor" fallback: a live row identical to a tail row cuts the tail AT that row, inserted
// exactly ONCE, with no second (fallback) fetch at all -- the old fallback branch is deleted.
// The cut happens BEFORE the mount for a cached prefetch, and before the insert for a probe.
test('enterContinuous cuts the tail page at the offset the live rows agree on, inserted exactly ONCE, no fallback probe', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { status: 200, json: async () => ({
      ok: true,
      rows: ['previous turn output, long enough to be a candidate row', 'live-matching row, long enough to anchor here', 'turn N output, long enough too', ''],
      olderCursor: 'more',
      reachedStart: false,
    }) };
  };
  const box = nativeSandbox(fetchImpl);
  // A REAL xterm buffer (same as live-rows-serializer.test.js's own round-trip fixtures) --
  // serializeLiveRows reads real cells (getCell/getChars); row 0 is written to be byte-identical
  // (once stripped) to the tail's middle row -- the one live row this test needs to anchor on.
  const { Terminal: HeadlessTerminal } = require('@xterm/headless');
  const liveTerm = new HeadlessTerminal({ cols: 80, rows: 24, allowProposedApi: true });
  await new Promise((resolve) => liveTerm.write('live-matching row, long enough to anchor here\r\nturn N output, long enough too\r\n', resolve));
  const pane = nativeLive({ term: liveTerm });
  const live = { container: pane.container, term: liveTerm };
  const controller = box.TerminalHistoryViewport.attach('lossless-cut-sess', { getLive: () => live, sendDiag: () => {} });

  const entered = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });

  assert.strictEqual(entered, true);
  assert.strictEqual(calls.length, 1, 'the tail probe is the ONLY fetch -- no fallback anchor probe');
  assert.deepEqual(
    Array.from(controller._transcriptModel.pages.get(0)),
    ['previous turn output, long enough to be a candidate row'],
    'cut BEFORE the row identical to the live top row -- that row and everything after it is dropped',
  );
  assert.deepEqual(JSON.parse(JSON.stringify(controller._continuousCut)), { cut: 1, kind: 'proven', by: 'twin', run: 3, overlap: 0, repeat: 0, extra: 0, reason: null, verified: true, hidden: 3, below: 0, landing: 'entry', liveRow: null });
  controller.exit({ silent: true });
  liveTerm.dispose();
});
// The cut is the row-exact alignment offset -- a rendered block the
// live screen only shows the tail of is NOT pulled into the band whole, and `body.items` is sliced with
// `body.rows` (insertPage reads items[0].id). `turnStart` is not consulted any more.
test('enterContinuous cuts at the aligned offset (not a block start) and slices items with rows', async () => {
  const fetchImpl = async () => ({ status: 200, json: async () => ({
    ok: true,
    rows: ['turn A first row, long enough to be a candidate', 'turn B first row, long enough to be a candidate', 'live-matching row, long enough to anchor here', 'turn C row, long enough too', ''],
    items: [{ id: 'a', turnStart: true }, { id: 'b', turnStart: true }, { id: 'c', turnStart: false }, { id: 'd', turnStart: true }, { id: 'e', turnStart: false }],
    olderCursor: 'more',
    reachedStart: false,
  }) });
  const box = nativeSandbox(fetchImpl);
  const { Terminal: HeadlessTerminal } = require('@xterm/headless');
  const liveTerm = new HeadlessTerminal({ cols: 80, rows: 24, allowProposedApi: true });
  await new Promise((resolve) => liveTerm.write('live-matching row, long enough to anchor here\r\nturn C row, long enough too\r\n', resolve));
  const pane = nativeLive({ term: liveTerm });
  const live = { container: pane.container, term: liveTerm };
  const controller = box.TerminalHistoryViewport.attach('turn-cut-sess', { getLive: () => live, sendDiag: () => {} });
  assert.strictEqual(await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 }), true);
  assert.deepEqual(Array.from(controller._transcriptModel.pages.get(0)), ['turn A first row, long enough to be a candidate', 'turn B first row, long enough to be a candidate']);
  assert.deepEqual(JSON.parse(JSON.stringify(controller._continuousCut)), { cut: 2, kind: 'proven', by: 'twin', run: 3, overlap: 0, repeat: 0, extra: 0, reason: null, verified: true, hidden: 3, below: 0, landing: 'entry', liveRow: null });
  assert.strictEqual(controller._seamRaw.rows.length, 5, 'the raw body is kept whole');
  controller.exit({ silent: true });
  assert.strictEqual(controller._seamRaw, null, 'the raw body is dropped on exit');
  liveTerm.dispose();
});
// `cursorStale: true` means the server answered
// with the NEWEST window, not the older rows this page asked for (a shrink/identity-change/
// out-of-range index on the claude file-window cursor -- never a plain append). Merging those rows
// as if they were older would splice the wrong content in; and it must never END paging (the file
// identity changed, nothing more) -- applyTranscriptWindowBody rebases the model on that newest window.
test('a cursorStale body is never merged as older rows -- the model is rebased on the newest window and paging continues', async () => {
  const fetchImpl = async () => ({
    status: 200,
    json: async () => ({ ok: true, cursorStale: true, rows: ['NEWEST_ROW'], olderCursor: 'newest-cursor', reachedStart: false }),
  });
  const HVsandboxed = sandboxedViewportModule(fetchImpl);
  const controller = HVsandboxed.attach('cursor-stale-sess', {});
  controller.active = true;
  const Pages = require('../public/js/history-transcript-pages.js');
  const before = Pages.createModel({ pageRows: 500 });
  controller._transcriptModel = before;
  Pages.insertPage(before, 0, { rows: ['EXISTING_ROW'], olderCursor: 'stale-cursor' });
  controller._renderTranscript = () => {};
  controller.scheduleRender = () => {};

  const outcome = await controller._loadOlderTranscriptWindow();

  assert.strictEqual(outcome.ok, true);
  assert.strictEqual(outcome.rows, 1);
  assert.notStrictEqual(controller._transcriptModel, before, 'a fresh model');
  assert.deepStrictEqual(Array.from(controller._transcriptModel.pages.keys()), [0]);
  assert.deepStrictEqual(controller._transcriptModel.pages.get(0), ['NEWEST_ROW'], 'page 0 is the newest window the server answered with');
  assert.strictEqual(controller._transcriptModel.cursors.get(0).olderCursor, 'newest-cursor', 'paging resumes from its cursor');
  assert.strictEqual(controller._transcriptDone, false, 'a stale cursor never ends paging');
});
