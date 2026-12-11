'use strict';

// @test-inputs: ../public/js/history-seam-rejoin.js ../public/js/history-app-seam.js

// The reader's seam cut follows a
// RUNNING screen. These tests live in their OWN file because tests/history-app-seam.test.js is size-frozen
// (lint/file-size-freeze.json: "frozen files only shrink"), so the harness they need is copied here verbatim from that file
// (fakeEl, plain, loadScroller, paneOwners/paneRestorer, fakeScrollerPane, mountedPane, flush, bodyOf, numbered, seamPane,
// withFetch). No shared helper module: one is not allowed here, and the frozen file may only shrink.
//
// The rule under test (history-scroller.js followLive): when the painted-row store holds no state for the session
// and the live screen's first RUN_ROWS content rows moved, the HELD raw page 0 is joined again against the CURRENT live rows
// with the same findJoin every landing uses, and the answer lands through landSeamPage as reason 'follow' -- but only when it
// is a proof/overlap on page 0 whose cut is LOWER than the held one (the join never moves up). A join that comes back
// 'none' asks once for a fresh page 0 (refreshSeamPage); there is no timer and no retry of the follow's own.
//
// A later incident REVISED that rule:
// a landed PROVEN cut going stale when the live screen grew taller (PTY 44 -> 47 rows) and re-showed older rows at its top --
// drawn on BOTH sides of the divider, because nothing re-proved the cut. followLive now runs with painted state too, but
// ONLY when the store says the screen starts above the painted join (same epoch, st.top < model.painted.join), and it may move
// the cut UP -- on a PROVEN answer only ('overlap' never moves the cut up); down is unchanged and still needs no
// painted state. So the case below is the INVERTED case (it used to pin the duplicate), and the others are the incident
// itself. Everything else here -- the down path, the 'none' refresh, the beacon -- is unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const HistoryAppSeam = require('../public/js/history-app-seam');
const HistoryPageFetch = require('../public/js/history-page-fetch');
const {
  renderTranscript, resetContinuous, landSeamPage,
} = HistoryAppSeam;
const Pages = require('../public/js/history-transcript-pages');
const HistorySegments = require('../public/js/history-segments');
const PaintedRows = require('../public/js/history-painted-rows');
const RowJoin = require('../public/js/row-join');

// ---- harness copied verbatim from tests/history-app-seam.test.js ----

// history-scroller.js needs a DOM, so it is loaded into a
// vm context with a hand-rolled element tree (same approach as terminal-history-viewport.test.js).
// The scroller fake clamps scrollTop like a browser does: [0, scrollHeight - clientHeight],
// where scrollHeight = spacer height + the .xterm's height (= the pane, `height:100%`).
function fakeEl(tag) {
  const listeners = {};
  const el = {
    tagName: tag, style: {}, dataset: {}, children: [], parentNode: null, className: '', tabIndex: 0, _listeners: listeners,
    appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
    removeChild(child) { const at = el.children.indexOf(child); if (at >= 0) el.children.splice(at, 1); child.parentNode = null; },
    addEventListener(type, fn, capture) { (listeners[type] = listeners[type] || []).push({ fn, capture: !!capture }); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((l) => l.fn !== fn); },
    focus() { el._focused = true; },
    querySelector(sel) {
      const cls = sel.replace(/^\./, '');
      for (const child of el.children) {
        if (child.className === cls) return child;
        const deep = child.querySelector(sel);
        if (deep) return deep;
      }
      return null;
    },
    fire(type, ev) { for (const l of (listeners[type] || []).slice()) l.fn(ev); },
  };
  return el;
}

// Objects built inside the vm context have a different Object.prototype: compare them as plain JSON.
const plain = (v) => JSON.parse(JSON.stringify(v));

// `sourceOverride` is a test-only seam: undefined (every existing caller, and every caller that passes no
// second argument at all) reads the real public file, exactly as before. A string lets ONE test load the
// same reader with a single statement deliberately mutated, so the reader under test is still the real one.
function loadScroller(extra, sourceOverride) {
  const source = sourceOverride === undefined
    ? fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'history-scroller.js'), 'utf8')
    : sourceOverride;
  const box = Object.assign({
    console, document: { createElement: (tag) => fakeEl(tag) },
    setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a), // resolved per call so node's mock timers apply
    HistoryTranscriptPages: Pages, HistoryAppSeam, HistoryPageFetch, HistorySegments,
  }, extra || {});
  vm.createContext(box);
  vm.runInContext(source, box, { filename: 'history-scroller.js' });
  return { HS: box.HistoryScroller, box };
}

// A live pane: container > .ctm-term-scroller (fake browser scroll clamping) > .xterm.
// `c` is a Controller stand-in with just the members mountScroller/renderTranscript/exit touch.
const paneOwners = new WeakMap();
function paneRestorer(t, restore) {
  const owner = paneOwners.get(t);
  assert.ok(owner, 'a stateful pane must register ownership before its restorer');
  owner.restorers.push(restore);
}

function fakeScrollerPane({ pane = 432, rh = 18, liveRows = 24, HSbox } = {}, t) {
  assert.equal(typeof (t && t.after), 'function', 'fakeScrollerPane requires an owning TestContext as its second argument');
  const container = fakeEl('div');
  const scroller = fakeEl('div');
  scroller.className = 'ctm-term-scroller';
  const xterm = fakeEl('div');
  xterm.className = 'xterm';
  xterm.style.flex = '1'; xterm.style.height = '0';
  scroller.appendChild(xterm); container.appendChild(scroller);
  let top = 0;
  scroller.clientHeight = pane;
  Object.defineProperty(scroller, 'scrollHeight', { get() {
    const spacer = scroller.children.find((ch) => ch.className === 'ctm-history-spacer');
    return (spacer ? parseFloat(spacer.style.height) || 0 : 0) + pane;
  } });
  Object.defineProperty(scroller, 'scrollTop', {
    get() { return top; },
    set(v) { top = Math.max(0, Math.min(scroller.scrollHeight - pane, Number(v) || 0)); },
  });
  scroller.scrollBy = ({ top: dy }) => { scroller.scrollTop = scroller.scrollTop + dy; scroller._scrollByCalls = (scroller._scrollByCalls || 0) + 1; };
  scroller.scrollTo = ({ top: y }) => { scroller.scrollTop = y; };
  // The reader never subscribes to the live terminal's writes any more (the painted rows arrive with the frames); a subscription is counted.
  const live = { container, writeSubscriptions: 0, inputs: [], term: { rows: liveRows, cols: 80, blur() {}, focus() { live.focused = true; }, input(data, user) { live.inputs.push([data, user]); },
    onWriteParsed() { live.writeSubscriptions += 1; return { dispose() {} }; } } };
  const c = {
    sessionId: 'sess-1', active: false, cfg: { pageRows: 25 }, rowHeight: rh, termCols: 80, blockedKeystrokes: 0,
    _generation: 1, _transcriptDone: false, _transcriptModel: Pages.createModel({ pageRows: 25 }), _continuousSegment: true,
    getLive() { return live; },
    _syncAffordanceChip() {}, _notifySegmentChange() {},
    _mountChipText() { return null; },
    _onScroll() { c._onScrollCalls = (c._onScrollCalls || 0) + 1; },
    _buildHistoryTerm() {
      c.term = { rows: 1, cols: 80, resize(cols, rows) { this.cols = cols; this.rows = rows; }, write() {}, dispose() {} };
      c.rowHeight = rh;
    },
    _queueAcknowledgedPaint(payload) { c._lastPayload = payload; },
    _renderTranscript() { renderTranscript(c); },
    exit() { c.active = false; c._exitCount = (c._exitCount || 0) + 1; resetContinuous(c); },
    _emitSeamCrossing(from, to) { (c._crossings = c._crossings || []).push({ from, to, ...HistoryAppSeam.joinDiag(c) }); },
  };
  let owned = paneOwners.get(t);
  if (!owned) {
    owned = { panes: [], restorers: [] };
    paneOwners.set(t, owned);
    t.after(async () => {
      const errors = [];
      const check = (fn) => {
        try { fn(); } catch (error) { errors.push(error); } // REPORT: every teardown error is retained in the AggregateError below
      };
      try {
        // Close every sibling before yielding: an already queued frame must see them all inactive.
        for (const pane of owned.panes) {
          check(() => { if (pane.active || pane._hs) pane.exit({ silent: true }); });
          if (pane._transcriptAborters) {
            for (const index of pane._transcriptAborters.keys()) check(() => HistoryPageFetch.abortTranscriptPage(pane, index));
          }
          if (pane._aborters) for (const aborter of pane._aborters) check(() => aborter.abort());
        }
        try { await flush(); } catch (error) { errors.push(error); } // REPORT: draining failures join the same teardown error report
        for (const pane of owned.panes) {
          check(() => assert.equal(pane.active, false, 'the fixture owner must close its reader'));
          check(() => assert.equal(!!pane._hs, false, 'the fixture owner must unmount its reader'));
          check(() => assert.ok(pane._seamRetryTimer == null, 'the fixture owner must cancel its seam retry'));
          for (const name of ['_pageRetry', '_transcriptAborters', '_aborters']) {
            check(() => { if (pane[name]) assert.equal(pane[name].size, 0, `the fixture owner must drain ${name}`); });
          }
        }
      } finally {
        for (let index = owned.restorers.length - 1; index >= 0; index -= 1) {
          try { await owned.restorers[index](); } catch (error) { errors.push(error); } // REPORT: restoration failures are retained while the remaining restorers still run
        }
        owned.panes.length = 0;
        owned.restorers.length = 0;
        paneOwners.delete(t);
      }
      if (errors.length) throw new AggregateError(errors, 'owned history pane teardown failed');
    });
  }
  owned.panes.push(c);
  void HSbox;
  return { c, live, container, scroller, xterm };
}

function mountedPane(opts, t) {
  assert.equal(typeof (t && t.after), 'function', 'mountedPane requires an owning TestContext as its second argument');
  const scrollerSource = opts && opts.scrollerSource != null ? opts.scrollerSource : undefined;
  const { HS, box } = loadScroller(undefined, scrollerSource);
  const pane = fakeScrollerPane(opts, t);
  box.TerminalHistoryViewport = { get: () => pane.c };
  // resetContinuous/exitContinuous run in the outer realm and resolve the scroller via require().
  const result = HS.mountScroller(pane.c, pane.live, Object.assign({ deltaYPx: 120 }, (opts && opts.mount) || {}));
  pane.c.active = true;
  return Object.assign(pane, { HS, box, result });
}

// ---- Fixtures for the landing tests ----
const bodyOf = (rows, extra) => Object.assign({ ok: true, rows, olderCursor: 'older', newerCursor: null, reachedStart: false }, extra || {});
const numbered = (n, tag) => Array.from({ length: n }, (_, i) => `${tag || 'line'} ${String(i).padStart(3, '0')} of the transcript, long enough to vote`);

// ---- Page 0 is the seam page, landed through one function ----
// A mounted reader whose live terminal reports `screen.rows` as its screen (the serializer is stubbed on
// globalThis, where history-app-seam.js resolves it first; restored when the test ends).
function seamPane(t, screen, opts) {
  const p = mountedPane(Object.assign({ pane: 432, rh: 18, liveRows: 24, mount: { deltaYPx: 120 } }, opts || {}), t);
  const c = p.c;
  c.active = true; c._aborters = new Set(); c._transcriptAborters = new Map(); c.requestCount = 0;
  // The reader's request width, mirroring
  // terminal-history-viewport.js's `_resolvedTermCols` -- the LIVE terminal's cols when they can be read, the mounted
  // snapshot (`c.termCols`) otherwise. The page-0 URL carries it, exactly as production's `_transcriptUrl` does, so a
  // test can read the width a request was made at straight off its URL.
  c._resolvedTermCols = () => {
    const live = c.getLive && c.getLive();
    const cols = Number(live && live.term && live.term.cols) || 0;
    return cols > 0 ? Math.max(20, cols) : (Number(c.termCols) > 0 ? Number(c.termCols) : 80);
  };
  c._transcriptUrl = (cursor, rows, direction) => `/h?cursor=${cursor}&dir=${direction}&cols=${c._resolvedTermCols()}`;
  p.live.term.buffer = { active: { viewportY: 0 } };
  const before = globalThis.LiveRowsSerializer;
  globalThis.LiveRowsSerializer = { serializeLiveRows: () => screen.rows };
  paneRestorer(t, () => { if (before === undefined) delete globalThis.LiveRowsSerializer; else globalThis.LiveRowsSerializer = before; });
  return p;
}


async function flush() { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); }

async function withFetch(handler, fn) {
  const originalFetch = global.fetch;
  const urls = [];
  global.fetch = async (url) => { urls.push(url); return handler(url); };
  try { await fn(urls); } finally { global.fetch = originalFetch; }
}

// ===========================================================================
// The reader's seam cut follows a RUNNING screen.
// A fullscreen (alternate-screen) app scrolls rows off the top of its own screen in place, with no terminal scrollback; on a
// box session viewed from the hub the painted-row store never carries that state (0 of 197 crossings), so those rows are
// drawn NOWHERE while the cut stays frozen. followLive re-joins the HELD raw page 0 against the CURRENT live rows (the same
// findJoin every landing uses) and lands only when the cut moves DOWN (the rule "the join never moves up" is kept).
// When that join comes back 'none' -- the held page no longer reaches the screen at all -- the follow asks once for a fresh
// page 0 (refreshSeamPage); there is no timer and no retry of the follow's own.
// The vm copy of the scroller resolves RowJoin and the store through its own globals, so both are put on its box (as the
// rejoin tests put the store there).
// ===========================================================================

// The incident shape: a 60-row page and a live screen over it, with the store and the join module reachable from the vm scroller.
function seamFollowPane(t, screenRows) {
  const screen = { rows: screenRows };
  const p = seamPane(t, screen);
  p.screen = screen;
  p.box.RowJoin = RowJoin;
  p.box.HistoryPaintedRows = PaintedRows;
  paneRestorer(t, () => PaintedRows.drop(p.c.sessionId));
  return p;
}

// One frame with NO painted state, driven straight at the vm scroller: the store's `notify` resolves its reader through
// globalThis only, so it cannot reach a reader living in a vm sandbox -- the frame hook is called the way notify would.
function frameNoPainted(p) {
  PaintedRows.noteFrame({ id: p.c.sessionId }, null);
  return p.HS.commitPainted(p.c);
}

// While the held page still reaches the screen, a follow asks for nothing, so every test that counts requests pins
// `_transcriptDone` (the same lever tests/history-app-seam.test.js's followPane pulls): the page-1 fetch-ahead is not under test.
const settled = (c) => { c._transcriptDone = true; };

test('(incident replay): a landed proven cut at 40 follows a running screen down to 49 when 9 rows scroll off and no painted region can take them', async (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  await withFetch(async () => { throw new Error('follow must not fetch'); }, async (urls) => {
    const entry = landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    settled(c);
    assert.deepEqual(plain(entry), { cut: 40, kind: 'proven', rows: 40 }, 'the landing proves cut 40 and no painted region exists');
    assert.equal(c._continuousCut.cut, 40);
    assert.equal(c._continuousCut.kind, 'proven');
    // The app printed 9 more rows: everything above the new screen top scrolled off, and the screen starts at transcript row 49.
    p.screen.rows = rows.slice(49).concat(['a new live row the transcript does not have yet, long enough', '', '']);
    assert.equal(frameNoPainted(p), true, 'the frame runs the follow');
    assert.equal(c._continuousCut.cut, 49, 'the cut followed the screen down 9 rows');
    assert.equal(c._continuousCut.kind, 'proven');
    assert.equal(c._continuousCut.landing, 'follow');
    assert.deepEqual(Array.from(c._transcriptModel.pages.get(0)), rows.slice(0, 49), 'page 0 shows the rows the screen no longer does');
    assert.ok(c._seamRetryTimer == null, 'a follow arms no ladder'); // `== null`: the fixture never sets the field, and "not armed" is the fact
    assert.equal(urls.length, 0, 'no request');
  });
});

test('(INVERTED: a screen that moves back up re-proves the cut up, proven only)', (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  const beacons = [];
  c.sendDiag = (details, event) => beacons.push({ event, details: plain(details) });
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  p.screen.rows = rows.slice(49).concat(['a new live row the transcript does not have yet, long enough', '', '']);
  assert.equal(frameNoPainted(p), true);
  assert.equal(c._continuousCut.cut, 49);
  const landings = beacons.filter((b) => b.event === 'history-seam-band').length;
  // The screen scrolls back up: the transcript row the band already holds is the screen's first row now, so the join proves a cut HIGHER
  // up and the rule lands it (the older rule kept the lower cut and drew the row twice; the taller-screen fix).
  p.screen.rows = rows.slice(45).concat(['', '']);
  assert.equal(frameNoPainted(p), true, 'the up-move lands');
  assert.equal(c._continuousCut.cut, 45, 'the cut is the screen’s first row’s transcript index');
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(c._continuousCut.landing, 'follow');
  assert.equal(beacons.filter((b) => b.event === 'history-seam-band').length, landings + 1, 'exactly one more band beacon');
});

test('(painted owns it): with painted state present the same scroll never joins from the follow -- the painted path owns those rows', (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 1, top: 100, pinned: 0, floor: 0 });
  assert.ok(PaintedRows.stateOf(c.sessionId), 'the store holds painted state');
  let joins = 0;
  p.box.HistoryAppSeam = Object.assign({}, HistoryAppSeam, {
    joinSeamPage: (...args) => { joins += 1; return HistoryAppSeam.joinSeamPage(...args); },
  });
  p.screen.rows = rows.slice(49).concat(['a new live row the transcript does not have yet, long enough', '', '']);
  assert.equal(p.HS.followLive(c), false, 'a painted region owns the rows that leave the screen');
  assert.equal(joins, 0, 'the follow asked the join nothing');
  assert.equal(c._continuousCut.cut, 40, 'the cut did not move');
  assert.equal(c._continuousCut.kind, 'proven');
});

test('(unmoved top asks nothing): ten frames whose first three live rows never change join at most once', (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  let joins = 0;
  p.box.HistoryAppSeam = Object.assign({}, HistoryAppSeam, {
    joinSeamPage: (...args) => { joins += 1; return HistoryAppSeam.joinSeamPage(...args); },
  });
  for (let i = 0; i < 10; i += 1) {
    p.screen.rows = rows.slice(40).concat([`only the bottom live row changed, frame ${i}, long enough`]);
    frameNoPainted(p);
  }
  assert.equal(joins, 1, 'the key is the first three live rows: it changed once, on the first frame');
  assert.equal(c._continuousCut.cut, 40, 'the join answered the held cut: nothing moved');
});

test('(no proof -> one refresh): unrelated rows change no cut, the follow asks for page 0 exactly once, and the same screen again asks for nothing', async (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  await withFetch(async (url) => ({ status: 200, json: async () => { void url; return bodyOf(rows); } }), async (urls) => {
    landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    settled(c);
    const page0 = c._transcriptModel.pages.get(0);
    p.screen.rows = Array.from({ length: 24 }, (_, i) => `unrelated live row ${i} with enough characters`);
    frameNoPainted(p);
    assert.equal(urls.length, 1, 'exactly one request, and it is the refresh of page 0');
    assert.equal(c._continuousCut.cut, 40, 'the follow itself did not move the cut');
    assert.equal(c._continuousCut.kind, 'proven', 'a `none` answer lands nothing');
    assert.equal(c._transcriptModel.pages.get(0), page0, 'page 0 is the same slice');
    assert.ok(c._seamRetryTimer == null, 'the follow itself arms no ladder: only a landing that is still `none` does');
    const key = c._followKey;
    frameNoPainted(p);
    assert.equal(urls.length, 1, 'the same screen again asks for nothing');
    assert.equal(c._followKey, key, 'the follow key is unchanged (the screen top did not move)');
    // The refresh lands: the newest page 0 is under it, but the screen is unrelated rows, so the join is still `none` and the
    // existing refresh ladder (not the follow) owns the next attempt.
    await flush();
    assert.equal(c._continuousCut.kind, 'none', 'the refresh landing is honest about what it can prove');
    assert.equal(urls.length, 1, 'the landing itself asked for nothing further');
  });
});

test('(reader stays put): a follow under a viewport whose top edge sits in page 0 keeps that row under the top edge', (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  // The viewport's top edge is inside page 0 (10 rows into it), as the anchoring tests place it.
  const topRow = Pages.rangeOfPage(c._transcriptModel, 0).from + 10;
  c.scrollEl.scrollTop = topRow * c.rowHeight;
  assert.equal(Math.floor(c.scrollEl.scrollTop / c.rowHeight), topRow, 'the top edge starts on page row 10');
  p.screen.rows = rows.slice(49).concat(['a new live row the transcript does not have yet, long enough', '', '']);
  assert.equal(frameNoPainted(p), true);
  assert.equal(c._continuousCut.cut, 49);
  assert.equal(Math.floor(c.scrollEl.scrollTop / c.rowHeight), topRow, 'the row under the top edge did not move');
});

test('(beacon): the follow emits exactly one history-seam-band with reason follow, cut 49 and the live first row hash', (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  const beacons = [];
  c.sendDiag = (details, event) => beacons.push({ event, details: plain(details) });
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  p.screen.rows = rows.slice(49).concat(['a new live row the transcript does not have yet, long enough', '', '']);
  assert.equal(frameNoPainted(p), true);
  const follow = beacons.filter((b) => b.event === 'history-seam-band' && b.details.reason === 'follow');
  assert.equal(follow.length, 1, 'exactly one follow beacon');
  assert.equal(follow[0].details.cut, 49);
  assert.equal(follow[0].details.liveFirstHash, RowJoin.hashRow(rows[49]));
  assert.equal(follow[0].details.joinKind, 'proven');
});

test('(no request, no timer): the incident replay inside a fetch that must never be called asks for nothing and arms no ladder', async (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  await withFetch(async () => { throw new Error('follow must not ask for anything'); }, async (urls) => {
    landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    settled(c);
    p.screen.rows = rows.slice(49).concat(['a new live row the transcript does not have yet, long enough', '', '']);
    assert.equal(frameNoPainted(p), true, 'the follow PROVES, so it asks for nothing');
    assert.equal(c._continuousCut.landing, 'follow');
    assert.equal(urls.length, 0, 'no URL was asked for');
    assert.ok(c._seamRetryTimer == null, 'no ladder was armed');
  });
});

test('(meta, distinct rows): 40 moving frames over numbered(400) move the cut only to the screen’s first row, and cost one join per moved frame', async (t) => {
  // Distinct rows on purpose: no repeated-word padding. The proof is the twin at the screen's own first row, so the cut
  // can follow while the held page's tail is still on the screen -- the property being measured is the follow, not that fixture.
  const rows = numbered(400);
  const p = seamFollowPane(t, rows.slice(355));
  const c = p.c;
  await withFetch(async () => { throw new Error('a follow that proves asks for nothing'); }, async (urls) => {
    landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    settled(c);
    assert.equal(c._continuousCut.kind, 'proven', 'the entry landing proves cut 355');
    assert.equal(c._continuousCut.cut, 355);
    let last = c._continuousCut.cut;
    // The cost is counted as WORK, not time: one join per moved screen top, never more.
    let joins = 0;
    p.box.HistoryAppSeam = Object.assign({}, HistoryAppSeam, {
      joinSeamPage: (...args) => { joins += 1; return HistoryAppSeam.joinSeamPage(...args); },
    });
    for (let k = 1; k <= 40; k += 1) {
      // The app printed k rows: the screen is the held page's remaining tail plus the rows the transcript does not hold yet.
      p.screen.rows = rows.slice(355 + k).concat(Array.from({ length: k }, (_, i) => `new live row ${i} the transcript does not hold, long enough`));
      assert.equal(frameNoPainted(p), true, `frame ${k}: the follow lands`);
      assert.ok(c._continuousCut.cut >= last, `frame ${k}: the cut never moves up`);
      assert.equal(c._continuousCut.cut, 355 + k, `frame ${k}: the cut is the screen’s first row`);
      last = c._continuousCut.cut;
    }
    assert.equal(joins, 40, 'exactly one join per moved screen top: the follow does no work beyond the frame that moved');
    assert.equal(urls.length, 0, 'not one request: while the held page reaches the screen a follow only joins');
  });
});

test('(past the held page -> refresh -> join again): a screen of rows the held page does not hold asks once for page 0, and the refresh lands proven with the band ending directly above the screen', async (t) => {
  const rows = numbered(400);
  // The rows the app printed after the landing: none of them is in the held page, and all of them are in the newer transcript.
  const grown = Array.from({ length: 45 }, (_, i) => `new live row ${i} the transcript does not hold, long enough`);
  const newer = rows.concat(grown); // the transcript as the refresh answers it: the held page plus every row printed since
  const p = seamFollowPane(t, rows.slice(355));
  const c = p.c;
  await withFetch(async (url) => ({ status: 200, json: async () => { void url; return bodyOf(newer); } }), async (urls) => {
    landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    settled(c);
    assert.equal(c._continuousCut.cut, 355, 'the entry landing proves cut 355 of the held page');
    // The app scrolls its whole held page off the screen: the held page can now prove nothing at all.
    p.screen.rows = grown;
    assert.equal(frameNoPainted(p), false, 'the follow itself lands nothing: its join is `none`');
    assert.equal(urls.length, 1, 'exactly one request, and it is the refresh of page 0');
    assert.equal(c._continuousCut.cut, 355, 'the follow did not move the cut');
    await flush(); // the refresh lands (reason 'refresh'); the pattern the async landing tests use
    assert.equal(c._continuousCut.kind, 'proven', 'the newer page 0 re-joins and proves');
    assert.equal(c._continuousCut.landing, 'refresh');
    const cut = c._continuousCut.cut;
    const page0 = Array.from(c._transcriptModel.pages.get(0));
    assert.equal(page0.length, cut, 'the band holds every row above the cut and none below');
    assert.equal(page0[page0.length - 1], newer[cut - 1], 'the band’s last row is the row directly above the screen');
    assert.equal(newer[cut], p.screen.rows[0], 'the screen’s first row is the row at the cut');
    assert.equal(urls.length, 1, 'still exactly one request');
  });
});

// ===========================================================================
// The incident. A continuous reader
// lands a PROVEN seam cut, then the fullscreen screen GROWS TALLER (the PTY was resized 44 -> 47 rows) and the app
// re-shows 2 older rows at its top. Nothing re-proves the cut, so those rows are drawn on BOTH sides of the divider.
// The fix re-proves the cut whenever the screen's top content changes: with painted state only
// when the store says the screen now starts above the painted join (`st.top < model.painted.join`, same epoch), and it may
// move the cut UP on a PROVEN answer. Both tests below FAIL on the pre-fix scroller (it returns for every painted state;
// was down-only).
// ===========================================================================

test('(incident, painted state): a screen 2 rows taller after a proven landing re-proves the cut up', (t) => {
  const rows = numbered(60);
  const k = 40; // the screen's first row is rows[k]; the store's top T === k, so model.painted.join === T and the cut is k
  const p = seamFollowPane(t, rows.slice(k).concat(['', '']));
  const c = p.c;
  PaintedRows.drop(c.sessionId);
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 7, top: k, pinned: 0, floor: 0 });
  const entry = landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  assert.deepEqual(plain(entry), { cut: k, kind: 'proven', rows: k }, 'the entry landing proves the screen’s first row');
  assert.equal(c._transcriptModel.painted.join, k, 'the painted join sits at the store top T (=== k)');
  // The app redraws 2 older rows at the top of a TALLER screen in the SAME epoch: the store says its top moved up to k - 2.
  p.screen.rows = rows.slice(k - 2).concat(['', '']);
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 7, top: k - 2, pinned: 0, floor: 0 });
  assert.equal(p.HS.commitPainted(c), true, 'the frame commits');
  assert.equal(c._continuousCut.cut, k - 2, 'the cut re-proves at the screen’s new first row');
  assert.equal(c._continuousCut.kind, 'proven');
  // The band ends directly above the live screen: neither of the two rows the taller screen re-shows is drawn twice.
  assert.notEqual(c._renderDiagnostics.bandLastHash, RowJoin.hashRow(p.screen.rows[0]), 'live row 0 is not drawn twice');
  assert.notEqual(c._renderDiagnostics.bandLastHash, RowJoin.hashRow(p.screen.rows[1]), 'live row 1 is not drawn twice');
});

test('(incident, no painted state): the same 2-row grow re-proves the cut up', (t) => {
  const rows = numbered(60);
  const k = 40;
  const p = seamFollowPane(t, rows.slice(k).concat(['', '']));
  const c = p.c;
  PaintedRows.drop(c.sessionId);
  const entry = landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  assert.deepEqual(plain(entry), { cut: k, kind: 'proven', rows: k }, 'the entry landing proves the screen’s first row');
  p.screen.rows = rows.slice(k - 2).concat(['', '']);
  const landed = frameNoPainted(p);
  // Today the join DOES prove cut k - 2 here, but the down-only rule refuses it: nothing lands and the cut stays k.
  assert.equal(c._continuousCut.cut, k - 2, 'the cut re-proves at the screen’s new first row');
  assert.equal(c._continuousCut.kind, 'proven');
  assert.equal(landed, true, 'the frame lands the follow');
  assert.notEqual(c._renderDiagnostics.bandLastHash, RowJoin.hashRow(p.screen.rows[0]), 'live row 0 is not drawn twice');
  assert.notEqual(c._renderDiagnostics.bandLastHash, RowJoin.hashRow(p.screen.rows[1]), 'live row 1 is not drawn twice');
});

test('(overlap never up): an overlap answer above the landed cut is refused', (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  PaintedRows.drop(c.sessionId);
  const beacons = [];
  c.sendDiag = (details, event) => beacons.push({ event, details: plain(details) });
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  assert.equal(c._continuousCut.cut, 40);
  const bands = () => beacons.filter((b) => b.event === 'history-seam-band').length;
  const before = bands();
  // A screen that scrolls up one row and REPEATS it: the twin is now at live row 1 and the row above it is the transcript row it copies,
  // so the join is an OVERLAP at row 38 -- above the landed cut. An overlap proves less than the proof it would replace.
  let kind = null;
  p.box.HistoryAppSeam = Object.assign({}, HistoryAppSeam, { joinSeamPage: (...a) => { const r = HistoryAppSeam.joinSeamPage(...a); kind = r.join.kind; return r; } });
  p.screen.rows = [rows[38]].concat(rows.slice(38));
  assert.equal(frameNoPainted(p), false, 'nothing lands: an overlap never moves the cut up');
  assert.equal(kind, 'overlap', 'the fixture really produced an overlap');
  assert.equal(c._continuousCut.cut, 40, 'the cut is unchanged');
  assert.equal(bands(), before, 'no band beacon');
});

test('(painted gate: the screen did not move above the painted join) returns false and asks the join nothing', (t) => {
  const rows = numbered(60);
  const k = 40;
  const p = seamFollowPane(t, rows.slice(k).concat(['', '']));
  const c = p.c;
  PaintedRows.drop(c.sessionId);
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 7, top: k, pinned: 0, floor: 0 });
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  assert.equal(c._transcriptModel.painted.join, k, 'the painted join sits at the store top');
  let joins = 0;
  p.box.HistoryAppSeam = Object.assign({}, HistoryAppSeam, { joinSeamPage: (...a) => { joins += 1; return HistoryAppSeam.joinSeamPage(...a); } });
  // The live rows change, but the store says the screen still starts AT (not above) the painted join: st.top >= model.painted.join.
  p.screen.rows = rows.slice(k).concat(['only the bottom live row changed, long enough']);
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 7, top: k, pinned: 0, floor: 0 });
  assert.equal(p.HS.followLive(c), false, 'the screen has not started above the painted join');
  assert.equal(joins, 0, 'the follow asked the join nothing');
});

test('(painted epoch differs): another epoch is not followed here and leaves the epoch path untouched', (t) => {
  const rows = numbered(60);
  const k = 40;
  const p = seamFollowPane(t, rows.slice(k).concat(['', '']));
  const c = p.c;
  PaintedRows.drop(c.sessionId);
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 7, top: k, pinned: 0, floor: 0 });
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  let joins = 0;
  p.box.HistoryAppSeam = Object.assign({}, HistoryAppSeam, { joinSeamPage: (...a) => { joins += 1; return HistoryAppSeam.joinSeamPage(...a); } });
  p.screen.rows = rows.slice(k - 2).concat(['', '']);
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 8, top: k - 2, pinned: 0, floor: 0 });
  assert.equal(p.HS.followLive(c), false, 'the painted state is in another epoch');
  assert.equal(joins, 0, 'the follow asked the join nothing');
  assert.equal(c._continuousCut.kind, 'proven', 'followLive landed nothing (the epoch path owns this commit)');
});

test('(meta, alternating grow/shrink): the band never repeats a live row, and each changed key joins once (work-counted, no clock)', (t) => {
  const rows = numbered(400);
  const p = seamFollowPane(t, rows.slice(300));
  const c = p.c;
  PaintedRows.drop(c.sessionId);
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  settled(c);
  assert.equal(c._continuousCut.cut, 300, 'the entry landing proves cut 300');
  let joins = 0;
  p.box.HistoryAppSeam = Object.assign({}, HistoryAppSeam, { joinSeamPage: (...a) => { joins += 1; return HistoryAppSeam.joinSeamPage(...a); } });
  // Phase A (no painted state): 40 frames alternate the screen 3 rows taller (rows.slice(297)) and back (rows.slice(300)). Every frame
  // re-proves the cut at the screen's own first row -- up on the taller frame, down on the shorter one -- and costs exactly one join.
  for (let i = 0; i < 40; i += 1) {
    const firstLive = i % 2 === 0 ? 297 : 300;
    p.screen.rows = rows.slice(firstLive);
    assert.equal(frameNoPainted(p), true, `frame ${i}: the follow lands`);
    assert.equal(c._continuousCut.cut, firstLive, `frame ${i}: the cut is the screen’s first row`);
    assert.equal(c._renderDiagnostics.bandLastHash, RowJoin.hashRow(rows[firstLive - 1]), `frame ${i}: the band ends on the row directly above the screen`);
    assert.equal(joins, i + 1, `frame ${i}: exactly one join per changed key`);
  }
  // Phase B (painted state whose top tracks the screen, one epoch): the follow narrows to a screen that now starts ABOVE the painted
  // join, so rows that leave the screen belong to the painted region and the BAND still never repeats a live row -- and the gate means at
  // most one more proof runs, however many times the screen alternates.
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 9, top: 300, pinned: 0, floor: 0 });
  p.screen.rows = rows.slice(300);
  p.HS.commitPainted(c); // adopt the painted region (no new proof: the screen's first row is still the cut)
  const afterA = joins;
  for (let i = 0; i < 40; i += 1) {
    const firstLive = i % 2 === 0 ? 297 : 300;
    p.screen.rows = rows.slice(firstLive);
    PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 9, top: firstLive, pinned: 0, floor: 0 });
    p.HS.commitPainted(c);
    const cut = c._continuousCut.cut;
    assert.ok(cut <= firstLive, `frame ${i}: the band never repeats a live row (cut ${cut} <= the screen's first row ${firstLive})`);
    assert.equal(Array.from(c._transcriptModel.pages.get(0)).length, cut, `frame ${i}: the band holds exactly the rows above the cut`);
  }
  assert.equal(joins, afterA + 1, 'the painted gate lets exactly one more proof through');
  assert.ok(c._continuousCut.cut <= 297, 'the cut stayed at the highest screen top seen');
  assert.ok(c._seamRetryTimer == null, 'a follow arms no ladder');
});

// ===========================================================================
// The reader's page 0 -- and the chain
// of older pages hanging off it -- must follow the LIVE terminal's width. The incident: page 0 was fetched at 107
// columns; 3 s later the PTY was 177 columns (`pty-resize-applied geometry-claim-commit 177x47`). Nothing re-fetched page 0,
// so the band's rows stayed wrapped for 107 columns above a 177-column screen, and the join could not prove. The width a
// body was requested at is recorded on `c._seamCols` (at both `_seamRaw` write sites); a later live width that differs
// re-fetches page 0 through the existing 'refresh' path -- no new reason/kind/by string -- and drops the older pages
// whose cursors encode the old width (the server refuses a mismatched cursor as stale:
// lib/claude-transcript-file-window.js's `decoded.c !== cols`). The live width is read from the reader's own `getLive`, so
// NO new `term.onResize` subscription is added: the follow path already runs at every rejoin and every live frame.
// ===========================================================================

// Every `_seamRaw` write site must record the width the body was requested at, in the same statement, so the two
// can never disagree. Read as source (the repo's own pattern, e.g. tests/seam-selection-wire.test.js:793) because the
// second site -- history-app-seam.js's cached-entry landing -- needs the full prefetch+mount machinery the vm stand-in
// above deliberately does not carry; the first site is exercised behaviourally just below. A write site's `_seamCols`
// assignment may sit on the same line (history-app-seam.js) or the next (history-seam-rejoin.js), so both are read.
function seamRawWriteSites() {
  const sites = [];
  for (const name of ['history-seam-rejoin.js', 'history-app-seam.js']) {
    const lines = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8').split('\n');
    lines.forEach((text, i) => {
      if (/c\._seamRaw\s*=/.test(text) && !/c\._seamRaw\s*=\s*null/.test(text)) {
        sites.push({ file: name, line: i + 1, text: `${text.trim()}\n${String(lines[i + 1] || '').trim()}` });
      }
    });
  }
  return sites;
}

test('a landed page 0 records the width its request carried, at both `_seamRaw` write sites', (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  p.live.term.cols = 107; // the incident's page-0 width
  landSeamPage(c, bodyOf(rows), { reason: 'entry' });
  assert.equal(c._seamCols, 107, 'the landing records the live width its request carried (history-seam-rejoin.js landSeamPage)');
  const sites = seamRawWriteSites();
  assert.equal(sites.length, 2, `exactly the two known _seamRaw write sites, got ${JSON.stringify(sites, null, 2)}`);
  for (const site of sites) assert.match(site.text, /c\._seamCols\s*=/, `${site.file}:${site.line} records c._seamCols alongside c._seamRaw`);
});

test('page 0 landed at 107 cols re-fetches exactly once at 177 when the live terminal rewidens, then re-joins', async (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  p.live.term.cols = 107;
  await withFetch(async (url) => ({ status: 200, json: async () => { void url; return bodyOf(rows); } }), async (urls) => {
    landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    settled(c);
    assert.equal(c._seamCols, 107, 'the band was requested at 107');
    assert.equal(urls.length, 0, 'the entry landing was handed its body: it asked for nothing');
    assert.equal(c._continuousCut.kind, 'proven', 'the entry landing proves the cut at 107');
    // 3 s later the PTY is 177 columns. The reader is not told by any subscription; the follow path reads the live
    // terminal's cols itself on the next frame.
    p.live.term.cols = 177;
    p.screen.rows = rows.slice(40).concat(['', '']); // the screen did not move; only the width did
    frameNoPainted(p); // the trigger: rejoin/followLive notice the width change and re-fetch page 0 first
    assert.equal(urls.length, 1, 'exactly ONE page-0 request');
    assert.match(String(urls[0]), /cols=177/, 'and it carries the LIVE width, not the 107 it was landed at');
    assert.equal(c._seamCols, 107, 'still 107 until the re-fetch lands (the in-flight request is not re-triggered)');
    await flush(); // the 'refresh' landing re-joins against the screen as it is now
    assert.equal(c._continuousCut.landing, 'refresh', 'the re-fetch landed through the existing refresh path (no new reason string)');
    assert.equal(c._continuousCut.kind, 'proven', 'the re-joined band proves at the live width');
    assert.equal(c._continuousCut.cut, 40, 'the band ends on the row directly above the screen');
    assert.equal(c._seamCols, 177, 'the refreshed page 0 records the live width it was requested at');
    assert.equal(urls.length, 1, 'still exactly one request');
  });
});

test('a follow with no width change asks for nothing', async (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  p.live.term.cols = 177;
  await withFetch(async () => { throw new Error('a width-stable follow must not ask for page 0'); }, async (urls) => {
    landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    settled(c);
    assert.equal(c._seamCols, 177);
    p.screen.rows = rows.slice(49).concat(['a new live row the transcript does not have yet, long enough', '', '']); // the screen moved; the width did not
    assert.equal(frameNoPainted(p), true, 'the normal follow still proves against the held page');
    assert.equal(urls.length, 0, 'zero page-0 requests: the live width equals the landed width');
    assert.equal(c._seamCols, 177, 'the recorded width is unchanged');
  });
});

test('older pages fetched at the old width are dropped, and the next older-page request uses the live width', async (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  p.live.term.cols = 107;
  await withFetch(async (url) => ({ status: 200, json: async () => { void url; return bodyOf(rows); } }), async (urls) => {
    landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    // Page 1, as the chain fetched it at 107: its cursor encodes the old width, so the server would refuse it once the
    // width moves (`decoded.c !== cols` -> stale -> the newest window, not page 1).
    c._transcriptModel.pages.set(1, Array.from(rows.slice(0, 10)));
    c._transcriptModel.rowCounts.set(1, 10);
    c._transcriptModel.cursors.set(1, { olderCursor: 'older-1', newerCursor: 'newer-1' });
    settled(c);
    assert.equal(c._transcriptModel.pages.has(1), true, 'page 1 is held at the old width before the resize');
    p.live.term.cols = 177;
    p.screen.rows = rows.slice(40).concat(['', '']);
    frameNoPainted(p); // the trigger re-fetches page 0 at 177 and drops the pages that cannot continue from it
    assert.equal(c._transcriptModel.pages.has(1), false, 'the 107-width page 1 is dropped from pages');
    assert.equal(c._transcriptModel.rowCounts.has(1), false, 'and from rowCounts');
    assert.equal(c._transcriptModel.cursors.has(1), false, 'and from cursors');
    assert.equal(c._transcriptDone, false, 'the chain past page 0 may be rebuilt at the live width');
    const plan = HistoryPageFetch.planPageFetch(c, 1);
    assert.ok(plan, 'page 1 is reachable again');
    assert.equal(plan.cursor, 'older', "the plan hangs off page 0's own olderCursor: the chain rewound to page 0");
    const url = c._transcriptUrl(plan.cursor, plan.maxRows, plan.direction);
    assert.match(String(url), /cols=177/, 'the next older-page request carries the LIVE width, not the 107 its dropped predecessor did');
  });
});

// The drag-resize case. A page-0 request goes out at W1 (107); the user keeps dragging, so by the
// time the body lands the live terminal is W2 (140). The rows in the body were RENDERED at 107, so recording the live
// width at landing (`seamPageCols(c)` = 140) would make every later tick see 140 === 140 and never re-fetch -- the same
// incident, just narrower. The body itself is the source of truth: the server reports the width it actually rendered at
// in `meta.cols`, and `landSeamPage` records THAT. The width the body was requested at may come from the server
// (`meta.cols`) or, for a body that carries no meta (a stand-in, or an empty response), from `seamPageCols(c)`.
const bodyAt = (rows, cols) => Object.assign(bodyOf(rows), { meta: { cols } });

test('(drag-resize in flight): a body rendered at 107 that lands after the terminal reached 140 records 107, and the next tick re-fetches exactly once at 140', async (t) => {
  const rows = numbered(60);
  const p = seamFollowPane(t, rows.slice(40).concat(['', '']));
  const c = p.c;
  p.live.term.cols = 107;
  await withFetch(async (url) => ({ status: 200, json: async () => { void url; return bodyAt(rows, 140); } }), async (urls) => {
    // The request went out at 107; by the time its body lands the reader has been dragged to 140 (the PTY reports 140x47).
    p.live.term.cols = 140;
    landSeamPage(c, bodyAt(rows, 107), { reason: 'entry' }); // the body says: these rows were wrapped for 107
    assert.equal(c._seamCols, 107, 'the width is read from the body that landed, not from the live terminal at landing time');
    settled(c);
    p.screen.rows = rows.slice(40).concat(['', '']); // the screen did not move; only the width did
    frameNoPainted(p);
    assert.equal(urls.length, 1, 'exactly ONE page-0 re-fetch: the landed body cannot be trusted at 140');
    assert.match(String(urls[0]), /cols=140/, 'and it carries the width the reader is at now');
    assert.equal(c._seamCols, 107, 'still 107 until the re-fetch lands');
    await flush();
    assert.equal(c._seamCols, 140, 'the re-fetched body was rendered at 140 and records it');
    assert.equal(c._continuousCut.landing, 'refresh');
    assert.equal(urls.length, 1, 'still exactly one request');
  });
});