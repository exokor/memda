'use strict';
// @test-inputs: ../public/js/history-entry-hold.js ../public/js/history-app-seam.js ../public/js/history-seam-rejoin.js ../public/js/history-scroller.js ../public/js/history-painted-rows.js ../public/js/history-page-fetch.js ../public/js/terminal-history-viewport.js

// Remember a REFUSED
// reader entry for a session, so a wheel-up that would mount the continuous reader moves nothing
// and fetches nothing while the hold is live. This is the "shake" the fix removes: mount the
// skeleton -> the server refuses (source-missing) -> unmount -> snap back, on EVERY gesture.
//
// Two halves, both here on purpose:
//  * the pure memo -- required directly, no vm;
//  * the integration -- history-app-seam.js run in the same kind of vm sandbox
//    terminal-history-viewport.03.test.js uses (its own `hasDom`/`document`/`fetch` bound to the
//    fakes), driving the REAL prefetchContinuousPage and the REAL enterContinuous, with
//    mountScroller and fetch counted so "mounted nothing, fetched nothing" is measured, not asserted
//    from the seam's own bookkeeping.
//
// The hold is time-based (HOLD_FIRST_MS/HOLD_MAX_MS) and the seam reads it through Date.now(), so
// the sandbox gets a Date whose now() the test drives -- no timers, no sleeping.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EntryHold = require('../public/js/history-entry-hold.js');

const SESSION = (name) => 'entry-hold-' + name;

// ===========================================================================
// The pure memo.
// ===========================================================================
test('refusalOf classifies a refused body (code + reason), an ok-but-empty body (app-view-covers-all), and a usable body (null)', () => {
  assert.deepStrictEqual(
    EntryHold.refusalOf({ ok: false, state: 'source-missing', coverage: { reason: 'no-source' } }),
    { code: 'source-missing', reason: 'no-source' },
  );
  // The shorthand for this cell is 'appview-covers-all'; the vocabulary the client
  // actually speaks (terminal-history-viewport.js REFUSAL_REASONS.APP_VIEW_COVERS_ALL, matched by
  // runtime-13.js's toast copy) is 'app-view-covers-all', so that is what a refusal must carry.
  assert.strictEqual(EntryHold.refusalOf({ ok: true, rows: [] }).code, 'app-view-covers-all');
  assert.strictEqual(EntryHold.refusalOf({ ok: true, rows: ['a row'] }), null);
  // The rest of the cell table: body.error wins over body.state, a body-less/refused-by-shape
  // body falls back to the generic code, and meta.reason/body.reason are read when coverage is absent.
  assert.deepStrictEqual(EntryHold.refusalOf({ ok: false, error: 'history_window_unavailable', state: 'x', coverage: { reason: 'r' } }), { code: 'history_window_unavailable', reason: 'r' });
  assert.deepStrictEqual(EntryHold.refusalOf({ ok: false, meta: { reason: 'from-meta' } }), { code: 'history_window_unavailable', reason: 'from-meta' });
  assert.deepStrictEqual(EntryHold.refusalOf({ ok: false, reason: 'from-body' }), { code: 'history_window_unavailable', reason: 'from-body' });
  assert.deepStrictEqual(EntryHold.refusalOf(null), { code: 'history_window_unavailable', reason: '' });
  assert.strictEqual(EntryHold.refusalOf({ ok: true, rows: [] }).reason, '');
});

test('the hold is 5 s, doubling per consecutive refusal to a 60 s cap; clear forgets it; past 64 sessions the oldest is evicted', () => {
  const id = SESSION('timing');
  assert.deepStrictEqual(EntryHold.state(id, 0), { mode: 'none', refusal: null }, 'nothing remembered');

  EntryHold.note(id, { code: 'source-missing', reason: 'no-source' }, 0);
  assert.strictEqual(EntryHold.state(id, 4999).mode, 'held', '4999ms: still inside the first 5 s hold');
  assert.deepStrictEqual(EntryHold.state(id, 4999).refusal, { code: 'source-missing', reason: 'no-source' }, 'the refusal travels with the state, for the toast');
  assert.strictEqual(EntryHold.state(id, 5000).mode, 'probe', '5000ms: the hold is over, the next entry probes once');

  // Consecutive refusals double: the first was 5 s (above); the next five are 10, 20, 40, 60, 60 --
  // the 6th refusal is capped, not 80 s.
  const holds = [];
  for (let i = 0; i < 5; i += 1) {
    EntryHold.note(id, { code: 'source-missing', reason: 'no-source' }, 0);
    let expiry = null;
    for (let t = 0; t <= 120000 && expiry === null; t += 1) if (EntryHold.state(id, t).mode !== 'held') expiry = t;
    holds.push(expiry);
  }
  assert.deepStrictEqual(holds, [10000, 20000, 40000, 60000, 60000], 'the backoff doubles, then holds at the 60 s cap');

  EntryHold.clear(id);
  assert.deepStrictEqual(EntryHold.state(id, 0), { mode: 'none', refusal: null }, 'clear returns the session to none');
  EntryHold.note(id, { code: 'source-missing', reason: '' }, 0);
  assert.strictEqual(EntryHold.state(id, 4999).mode, 'held', 'and the NEXT hold starts over at 5 s');
  EntryHold.clear(id);

  for (let i = 0; i < EntryHold.HOLD_MAX_SESSIONS; i += 1) EntryHold.note(SESSION('evict-' + i), { code: 'c', reason: '' }, 0);
  assert.strictEqual(EntryHold.state(SESSION('evict-0'), 0).mode, 'held', 'the first 64 are remembered');
  EntryHold.note(SESSION('evict-overflow'), { code: 'c', reason: '' }, 0);
  assert.strictEqual(EntryHold._heldCount(), EntryHold.HOLD_MAX_SESSIONS, 'the memo is bounded');
  assert.strictEqual(EntryHold.state(SESSION('evict-0'), 0).mode, 'none', 'the OLDEST entry was evicted');
  assert.strictEqual(EntryHold.state(SESSION('evict-1'), 0).mode, 'held', 'and only that one');
  for (let i = 0; i < EntryHold.HOLD_MAX_SESSIONS; i += 1) EntryHold.clear(SESSION('evict-' + i));
  EntryHold.clear(SESSION('evict-overflow'));
});

test('the memo is a module-level Map -- no field is ever written to the session object', () => {
  const session = { id: 's', _tuiAltScreen: true };
  const before = JSON.stringify(session);
  EntryHold.note(session.id, { code: 'source-missing', reason: 'no-source' }, 0);
  EntryHold.state(session.id, 1000);
  EntryHold.clear(session.id);
  assert.strictEqual(JSON.stringify(session), before, 'the session object is untouched (registries are not hand-edited)');
});

// ===========================================================================
// The seam in a vm sandbox.
// ===========================================================================
/** The element stub history-scroller.js/history-app-seam.js need: class lookups, children, listeners. */
function domEl(tag) {
  const el = {
    tagName: tag, style: {}, dataset: {}, attrs: {}, children: [], parentNode: null, className: '', textContent: '',
    classList: { add() {}, remove() {} },
    setAttribute(key, value) { this.attrs[key] = value; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { const at = this.children.indexOf(child); if (at >= 0) this.children.splice(at, 1); child.parentNode = null; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    querySelector() { return null; },
    focus() {}, blur() {},
    _listeners: {},
    addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { const list = this._listeners[type]; if (list) { const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); } },
  };
  return el;
}
function paneEl(tag) {
  const el = domEl(tag);
  el.querySelector = function querySelector(sel) {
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
/** container > .ctm-term-scroller (with browser-style scrollTop clamping) > .xterm, as in terminal-history-viewport.03.test.js. */
function nativeLive({ pane = 432 } = {}) {
  const container = paneEl('div');
  const scroller = paneEl('div');
  scroller.className = 'ctm-term-scroller';
  const xtermEl = paneEl('div');
  xtermEl.className = 'xterm';
  scroller.appendChild(xtermEl); container.appendChild(scroller);
  let top = 0;
  scroller.clientHeight = pane;
  Object.defineProperty(scroller, 'scrollHeight', { get() { const spacer = scroller.children.find((ch) => ch.className === 'ctm-history-spacer'); return (spacer ? parseFloat(spacer.style.height) || 0 : 0) + pane + Math.min(0, parseFloat(xtermEl.style.marginTop) || 0); } });
  Object.defineProperty(scroller, 'scrollTop', { get() { return top; }, set(v) { top = Math.max(0, Math.min(scroller.scrollHeight - pane, Number(v) || 0)); } });
  scroller.scrollBy = ({ top: dy }) => { scroller.scrollTop += dy; };
  scroller.scrollTo = ({ top: y }) => { scroller.scrollTop = y; };
  const term = {
    cols: 80, rows: 24,
    buffer: { active: { type: 'alternate', viewportY: 0, baseY: 0, getLine: () => null } },
    writes: [],
    blur() {}, focus() {},
    open() {}, dispose() {}, resize(cols, rows) { term.cols = cols; term.rows = rows; },
    write(data, cb) { term.writes.push(data); if (cb) cb(); },
  };
  return { container, scroller, xtermEl, term };
}
/** The ephemeral history Terminal the reader band is drawn on (no real xterm rendering needed). */
function FakeHistoryTerminal(opts) { this.cols = opts.cols; this.rows = opts.rows; this.options = {}; this.writes = []; }
FakeHistoryTerminal.prototype.open = function open() {};
FakeHistoryTerminal.prototype.resize = function resize(cols, rows) { this.cols = cols; this.rows = rows; };
FakeHistoryTerminal.prototype.write = function write(data, cb) { this.writes.push(data); if (cb) cb(); };
FakeHistoryTerminal.prototype.dispose = function dispose() {};
/** A Date whose now() the test drives -- the hold is entirely a function of Date.now(). */
function fakeDate(clock) {
  const Ctor = function FakeDate(...args) { return args.length ? new Date(...args) : new Date(clock.t); };
  Ctor.now = () => clock.t;
  Ctor.parse = Date.parse; Ctor.UTC = Date.UTC; Ctor.prototype = Date.prototype;
  return Ctor;
}
function holdSandbox({ clock, fetchImpl, liveRows }) {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8');
  const toasts = [];
  const box = {
    console, setTimeout, clearTimeout,
    Date: fakeDate(clock),
    document: { createElement: (tag) => paneEl(tag), getElementById: () => null, head: { appendChild() {} } },
    TerminalProjectionWriter: { write: (term, data, cb) => term.write(data, cb) },
    HistorySegments: require('../public/js/history-segments.js'),
    HistoryTranscriptPages: require('../public/js/history-transcript-pages.js'),
    HistoryWindowCore: require('../public/js/history-window-core.js'),
    LiveRowsSerializer: liveRows || require('../public/js/live-rows-serializer.js'),
    // The prefetch's own gate (history-app-seam.js:906-935) asks whether a wheel-up here would open
    // the reader; these two are stubbed to "yes" so the test drives the REAL prefetchContinuousPage
    // rather than re-implementing its guard, and so no xterm/state-sync plumbing is needed.
    TerminalWheel: { wheelFacts: () => ({}), decideWheel: () => ({ historyReader: true, isAlt: true, parkedInLocalScrollback: false, mouseActive: true, codexAltReaderUp: false }), createWheelGestureRecorder: () => null },
    StateSyncClient: { terminalMouseState: () => 'none', terminalWheelRoute: () => 'app' },
    Terminal: FakeHistoryTerminal,
    fetch: (url, opts) => fetchImpl(url, opts),
    _noteHistoryEntryFailed: (session, errorCode, reasonText) => { toasts.push({ session, errorCode, reasonText }); return true; },
  };
  vm.createContext(box);
  // The hold module runs IN the sandbox: it reads Date.now() through the sandbox's Date, so the
  // test's clock drives the hold the seam sees (the outer realm's real clock would not).
  for (const name of ['row-join.js', 'history-painted-rows.js', 'history-scroller.js', 'history-page-fetch.js', 'history-entry-hold.js', 'history-seam-rejoin.js', 'history-app-seam.js', 'terminal-history-viewport.js']) {
    vm.runInContext(read(name), box, { filename: name });
  }
  box._toasts = toasts;
  return box;
}
/** Counts what the seam actually mounts: mountScroller is the ONE gate to a mounted band. */
function countMounts(box) {
  const real = box.HistoryScroller;
  const calls = [];
  box.HistoryScroller = Object.assign({}, real, { mountScroller(c, live, opts) { calls.push(opts); return real.mountScroller(c, live, opts); } });
  return calls;
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** The in-sandbox module's own realm builds its objects: compare values, not prototypes. */
const json = (value) => JSON.parse(JSON.stringify(value));
const refusalBody = { ok: false, state: 'source-missing', coverage: { reason: 'no-source' } };
const votingRow = (i) => 'row ' + i + ' of the page, long enough';
/** Page rows 30..33 are exactly what the live screen redraws, so the page's twin proves its TAIL (as in terminal-history-viewport.03.test.js). */
const anchoredPage = (n, anchorAt) => ({
  ok: true, olderCursor: null, reachedStart: true,
  rows: Array.from({ length: n }, (_, i) => (i === anchorAt ? 'ANCHOR row that is long enough to match' : votingRow(i))),
});
const twinLiveRows = () => ['ANCHOR row that is long enough to match', votingRow(31), votingRow(32), votingRow(33)];

// The boundary chip arms a ref'd CHIP_MS (1500 ms) fade timer that controller.exit() does not clear; a test that
// mounts must clear it, or a unit bundle's 1 s leaked-handle backstop fails the whole bundle when < ~500 ms of
// work follows this file (a leaked-handle backstop failure).
function clearChipTimers(controller) {
  clearTimeout(controller._boundaryChipTimer); controller._boundaryChipTimer = null;
  clearTimeout(controller._boundaryChipFadeTimer); controller._boundaryChipFadeTimer = null;
}

test('a refused prefetch is remembered; the next wheel-up returns false, mounts nothing, fetches nothing, and toasts the server reason', async () => {
  const clock = { t: 1700000000000 };
  let fetches = 0;
  const box = holdSandbox({ clock, fetchImpl: () => { fetches += 1; return Promise.resolve({ status: 200, json: async () => refusalBody }); } });
  const mounts = countMounts(box);
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term, session: { _stateSyncBaseline: { seq: 1, socketGeneration: 1 } } };
  const controller = box.TerminalHistoryViewport.attach(SESSION('refused-prefetch'), { getLive: () => live, sendDiag: () => {} });

  assert.strictEqual(box.HistoryAppSeam.prefetchContinuousPage(controller, { reason: 'app-view' }), true, 'the prefetch runs (the refusal must be remembered before the first gesture)');
  await flush();
  assert.strictEqual(fetches, 1, 'the prefetch is the one request');
  assert.deepStrictEqual(json(box.HistoryEntryHold.state(controller.sessionId, clock.t)), { mode: 'held', refusal: { code: 'source-missing', reason: 'no-source' } }, 'the refused prefetch body was noted');

  const entered = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 90 });

  assert.strictEqual(entered, false, 'a held session does not enter');
  assert.strictEqual(mounts.length, 0, 'mountScroller was never called: no skeleton, so nothing to snap back');
  assert.strictEqual(fetches, 1, 'no fetch while the hold is live');
  assert.strictEqual(controller.active, false);
  assert.deepStrictEqual(box._toasts.map((t) => t.errorCode), ['source-missing'], 'the held path toasts the server-s own code');
  assert.strictEqual(box._toasts[0].reasonText, 'no-source');
  assert.strictEqual(controller._enteringContinuous, false, 'the held return releases the entry flag (a held session is not wedged)');
  // A second gesture inside the same hold moves nothing either (the shake is gone for the window).
  const again = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 90 });
  assert.strictEqual(again, false);
  assert.strictEqual(mounts.length, 0);
  assert.strictEqual(fetches, 1);
});

test('at +5 s the entry probes exactly once (no mount); a usable probe clears the memo, and the next entry mounts from the cached body', async (t) => {
  const clock = { t: 1700000000000 };
  let fetches = 0;
  let body = refusalBody;
  const box = holdSandbox({ clock, fetchImpl: () => { fetches += 1; return Promise.resolve({ status: 200, json: async () => body }); }, liveRows: { serializeLiveRows: twinLiveRows } });
  const mounts = countMounts(box);
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term, session: { _stateSyncBaseline: { seq: 1, socketGeneration: 1 } } };
  const controller = box.TerminalHistoryViewport.attach(SESSION('probe'), { getLive: () => live, sendDiag: () => {} });
  t.after(() => clearChipTimers(controller));

  box.HistoryAppSeam.prefetchContinuousPage(controller, { reason: 'app-view' });
  await flush();
  assert.strictEqual(box.HistoryEntryHold.state(controller.sessionId, clock.t).mode, 'held');

  clock.t += 5000;
  assert.strictEqual(box.HistoryEntryHold.state(controller.sessionId, clock.t).mode, 'probe', 'the hold expired');
  body = anchoredPage(34, 30);
  const probed = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 90 });

  assert.strictEqual(probed, false, 'the probe entry mounts nothing');
  assert.strictEqual(mounts.length, 0);
  assert.strictEqual(fetches, 2, 'exactly one more fetch: the single held-probe prefetch');
  await flush();
  assert.strictEqual(box.HistoryEntryHold.state(controller.sessionId, clock.t).mode, 'none', 'a usable prefetch clears the memo');
  assert.ok(controller._continuousPrefetchBody && controller._continuousPrefetchBody.ok === true, 'the usable body is cached');

  const entered = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 90 });

  assert.strictEqual(entered, true, 'with the memo cleared the entry mounts');
  assert.strictEqual(mounts.length, 1);
  assert.strictEqual(controller._histPrefetched, true, 'from the cached body, not a fresh skeleton fetch');
  assert.strictEqual(fetches, 2, 'the cached entry fetches nothing');
  assert.strictEqual(box.HistoryEntryHold.state(controller.sessionId, clock.t).mode, 'none');
  controller.exit({ silent: true });
});

test('a failEntry on the skeleton path is remembered -- the second gesture inside 5 s mounts nothing (one shake per hold, not per gesture)', async (t) => {
  const clock = { t: 1700000000000 };
  let fetches = 0;
  const box = holdSandbox({ clock, fetchImpl: () => { fetches += 1; return Promise.resolve({ status: 200, json: async () => refusalBody }); } });
  const mounts = countMounts(box);
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term, session: { _stateSyncBaseline: { seq: 1, socketGeneration: 1 } } };
  const controller = box.TerminalHistoryViewport.attach(SESSION('fail-entry'), { getLive: () => live, sendDiag: () => {} });
  t.after(() => clearChipTimers(controller));

  const first = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });

  assert.strictEqual(first, false, 'a refused entry still mounts the skeleton and exits');
  assert.strictEqual(mounts.length, 1, 'exactly the one skeleton mount');
  assert.strictEqual(fetches, 1);
  assert.deepStrictEqual(json(box.HistoryEntryHold.state(controller.sessionId, clock.t)), { mode: 'held', refusal: { code: 'source-missing', reason: 'no-source' } }, 'failEntry remembered the refusal (code = c.lastError, reason = err.coverageReason)');

  clock.t += 4999;
  const second = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });

  assert.strictEqual(second, false);
  assert.strictEqual(mounts.length, 1, 'the second gesture inside the hold mounts NOTHING -- this is the shake the fix removes');
  assert.strictEqual(fetches, 1, 'and fetches nothing');
  assert.strictEqual(controller.active, false);
});

test('with nothing remembered, enterContinuous behaves exactly as before (skeleton mount, one fetch)', async (t) => {
  const clock = { t: 1700000000000 };
  let fetches = 0;
  const box = holdSandbox({ clock, fetchImpl: () => { fetches += 1; return Promise.resolve({ status: 200, json: async () => ({ ok: true, rows: Array.from({ length: 60 }, (_, i) => votingRow(i)), olderCursor: null, reachedStart: true }) }); } });
  const mounts = countMounts(box);
  const pane = nativeLive();
  const live = { container: pane.container, term: pane.term, session: { _stateSyncBaseline: { seq: 1, socketGeneration: 1 } } };
  const controller = box.TerminalHistoryViewport.attach(SESSION('nothing-remembered'), { getLive: () => live, sendDiag: () => {} });
  t.after(() => clearChipTimers(controller));

  const entered = await box.HistoryAppSeam.enterContinuous(controller, 'reader-enter', { deltaYPx: 120 });

  assert.strictEqual(entered, true);
  assert.strictEqual(mounts.length, 1);
  assert.strictEqual(fetches, 1);
  assert.deepStrictEqual(json(box.HistoryEntryHold.state(controller.sessionId, clock.t)), { mode: 'none', refusal: null }, 'a healthy session remembers nothing');
  assert.deepStrictEqual(box._toasts, [], 'and toasts nothing');
  controller.exit({ silent: true });
});
