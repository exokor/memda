'use strict';

// A painted-region EPOCH change (a width change
// seals a stretch and renumbers the region) rewrites the seam cut as kind 'none' with reason/landing 'epoch'
// (history-app-seam.js epochChanged) and asks for nothing. The only re-proof path, `rejoin`, joined the HELD page 0 and
// returned on a `none` join (:1194), so a screen the app REDREW could never be proven again: the band kept the old cut and
// repeated rows until the reader was re-entered. When that `none` rejoin's cut is the one an epoch unproved, rejoin asks
// ONCE for a fresh page 0 (refreshSeamPage). The fresh page lands like any page 0 (reason 'refresh'): it proves against the
// screen as it is NOW (the cut may move up or down), or its own `none` arms the existing refresh ladder. Its landing replaces
// c._continuousCut, so there is at most one such request per epoch change.
//
// These tests live in their OWN file (tests/history-app-seam.test.js is size-frozen: "frozen files only shrink"), so the
// harness they need is copied VERBATIM from tests/history-seam-follow.test.js (fakeEl, plain, loadScroller,
// paneOwners/paneRestorer, fakeScrollerPane, mountedPane, bodyOf, numbered, seamPane, flush, withFetch). No shared helper
// module: one is not allowed here, and the frozen file may only shrink.
//
// The above rule only ever ran on the NEXT commitPainted, and that
// commit normally comes from refetching the new epoch's rows. A region holding NO rows (old top == join, the hub's
// paintedFrom == paintedTop == 1504) refetches nothing, so no next commit came and the divider stayed "join not proven · rows may
// repeat" until the reader was re-entered. commitPainted now re-joins in the same task, right after epochChanged; the test drives the
// epoch change with an empty region and no second commit, and it no longer needs the hand-driven second commit it used to.
//
// Fixture note: the app's screen is redrawn to start 8 rows earlier, so the held page still twins it --
// but the proof is refused by row-join.js's window rule (the 8 transcript rows below the screen would be hidden and the app
// holds nothing below them: appBelow 0), so the rejoin is `none`, exactly the incident's state. The refresh is therefore
// served the page the host serves for the redrawn screen, whose own tail IS that screen (rows 0..391): served the stale
// 400-row page, the refresh would land `none` for the same 8 unshown rows. Every assertion named above holds.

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

// ---- harness copied verbatim from tests/history-seam-follow.test.js ----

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
  c._transcriptUrl = (cursor, rows, direction) => `/h?cursor=${cursor}&dir=${direction}`;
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
// The re-proof after an epoch change. The vm copy of the
// scroller resolves the store and the join rule through its own globals, so both are put on its box (as the rejoin and
// follow tests do), and the two request kinds are told apart by URL PATH (painted-rows vs history-window).
// ===========================================================================

// The painted region's rows: text that twins no transcript row (its own fixture).
const paintRows = (epoch, from, count) => Array.from({ length: count }, (_, i) => `epoch ${epoch} painted row ${from + i} with enough characters`);

// A 24-row screen starting at `from` of the transcript: what the app's screen shows.
const screenAt = (rows, from) => rows.slice(from, from + 24);

const isTranscriptRequest = (url) => String(url).includes('/history-window');
const isPaintedRequest = (url) => String(url).includes('/painted-rows?');

// While the held page still reaches the screen a follow/refresh asks for nothing of its own, so every test pins
// `_transcriptDone` -- the page-1 fetch-ahead is not under test.
const settled = (c) => { c._transcriptDone = true; };

// A mounted reader over a 400-row transcript whose app screen is the transcript's own tail, with the store and the join rule
// reachable from the vm scroller and the two request kinds on distinct paths. The vm copy has no timers of its own.
function reprovePane(t) {
  const rows = numbered(400);
  const screen = { rows: screenAt(rows, 376) };
  const p = seamPane(t, screen);
  p.rows = rows;
  p.screen = screen;
  p.box.RowJoin = RowJoin;
  p.box.HistoryPaintedRows = PaintedRows;
  p.box.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  p.c._transcriptUrl = (cursor, count, direction) => `/api/session/${p.c.sessionId}/history-window?cursor=${cursor}&dir=${direction}&rows=${count}`;
  paneRestorer(t, () => PaintedRows.drop(p.c.sessionId));
  return p;
}

// The incident's entry state: page 0 landed against the app's screen, whose painted region (epoch 4) holds rows that twin no
// transcript row -- its own setup. -> the proven cut.
function landIncidentPage(p) {
  const c = p.c;
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 50, rows: paintRows(4, 50, 10) });
  landSeamPage(c, bodyOf(p.rows), { reason: 'entry' });
  settled(c);
  return c;
}

// The incident's entry state with a painted region that holds NO rows (top == join == 60, the hub's paintedFrom ==
// paintedTop == 1504): the proof of the app screen is still made over the live rows, but an epoch change of this region has
// nothing to refetch, so no store notification ever follows and the next commitPainted -- the only place `rejoin` ran -- never comes.
function landEmptyIncidentPage(p) {
  const c = p.c;
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 4, top: 60, pinned: 0, floor: 0, from: 60, rows: [] });
  landSeamPage(c, bodyOf(p.rows), { reason: 'entry' });
  settled(c);
  return c;
}

// The incident's epoch change: the app redrew its screen 8 rows earlier and the painted region was renumbered to epoch 5.
// The commit lands no proof (the cut goes `none`, reason/landing 'epoch'); the region is then refetched for the new epoch and
// its rows twin nothing the reader holds, which is the state `rejoin` used to give up in.
async function epochChanged(p) {
  const c = p.c;
  p.screen.rows = screenAt(p.rows, 368);
  PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 5, top: 60, pinned: 0, floor: 0 });
  const committed = p.HS.commitPainted(c);
  await PaintedRows.fetch(c, 50, 20);
  await flush();
  return committed;
}

test('(incident): an epoch change unproves the cut, the rejoin asks ONCE for a fresh page 0, and it proves at the redrawn screen 8 rows up', async (t) => {
  const p = reprovePane(t);
  const c = p.c;
  const rows = p.rows;
  // The page the host serves for the redrawn screen: its own tail IS that screen (rows 368..391). Served the stale 400-row
  // page the refresh would land `none` for the same 8 unshown rows -- see the file header's fixture note.
  const fresh = rows.slice(0, 392);
  await withFetch(async (url) => {
    if (isPaintedRequest(url)) {
      const q = new URL(String(url), 'http://x');
      const epoch = Number(q.searchParams.get('epoch'));
      const from = Number(q.searchParams.get('from'));
      const count = Number(q.searchParams.get('count'));
      return { status: 200, json: async () => ({ ok: true, epoch, revision: 0, from, rows: paintRows(epoch, from, count) }) };
    }
    return { status: 200, json: async () => bodyOf(fresh) };
  }, async (urls) => {
    landIncidentPage(p);
    assert.equal(c._continuousCut.kind, 'proven', 'the app screen is the transcript\'s tail: the entry landing proves');
    assert.equal(c._continuousCut.cut, 376);
    const firstCut = c._continuousCut.cut;

    // The epoch commit itself re-joins (commitPainted's rejoin right after
    // epochChanged), so one fresh page 0 is asked for by THIS commit -- the hand-driven second commitPainted this case
    // used to need was exactly the gap this closes, and the cut is still `none`/`epoch` only until that page lands.
    p.screen.rows = screenAt(rows, 368);
    PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 5, top: 60, pinned: 0, floor: 0 });
    assert.equal(p.HS.commitPainted(c), true, 'the epoch change is a painted commit');
    assert.equal(c._continuousCut.kind, 'none', 'the proof of the old epoch no longer holds until the fresh page lands');
    assert.equal(c._continuousCut.reason, 'epoch');
    assert.equal(c._continuousCut.landing, 'epoch');
    assert.equal(c._continuousCut.cut, firstCut, 'the epoch change itself moves no cut');
    assert.equal(urls.filter(isPaintedRequest).length, 0, 'the empty region refetches nothing of its own');
    assert.equal(urls.filter(isTranscriptRequest).length, 1, 'the same commit re-joins: exactly ONE transcript page-0 request, and it is the refresh');

    await PaintedRows.fetch(c, 50, 20); // the new epoch's region refetched (the vm reader has no store notification wired): the refetch asks for nothing further
    assert.equal(urls.filter(isPaintedRequest).length, 1, 'the region was refetched for the new epoch');
    assert.equal(urls.filter(isTranscriptRequest).length, 1, 'the refetch does not re-ask: still exactly one transcript page-0 request');

    await flush();
    assert.equal(c._continuousCut.kind, 'proven', 'the fresh page 0 lands proven against the redrawn screen');
    assert.equal(c._continuousCut.landing, 'refresh');
    assert.equal(c._continuousCut.cut, firstCut - 8, 'the cut moved UP to the redrawn screen: 8 less than the first proven cut');
    assert.equal(c._continuousCut.cut, 368);
    assert.ok(c._lastPayload.includes(HistorySegments.SEAM_TEXT.joinProven), 'the divider says the composition is proven');
    assert.ok(!c._lastPayload.includes(HistorySegments.SEAM_TEXT.joinUnproven), 'and not that rows may repeat');
    assert.equal(urls.filter(isTranscriptRequest).length, 1, 'still exactly one request: a landing asks for nothing further');
  });
});

test('(at most one per epoch change): a `none` refresh landing arms the ladder, and a further `none` rejoin asks for no transcript page', async (t) => {
  const p = reprovePane(t);
  const c = p.c;
  const rows = p.rows;
  await withFetch(async (url) => {
    if (isPaintedRequest(url)) {
      const q = new URL(String(url), 'http://x');
      const epoch = Number(q.searchParams.get('epoch'));
      const from = Number(q.searchParams.get('from'));
      const count = Number(q.searchParams.get('count'));
      return { status: 200, json: async () => ({ ok: true, epoch, revision: 0, from, rows: paintRows(epoch, from, count) }) };
    }
    return { status: 200, json: async () => bodyOf(rows) }; // the stale page: it still holds none of the redrawn screen
  }, async (urls) => {
    landIncidentPage(p);
    await epochChanged(p);
    assert.equal(urls.filter(isPaintedRequest).length, 1);
    p.HS.commitPainted(c);
    assert.equal(urls.filter(isTranscriptRequest).length, 1, 'the refresh asked once for page 0');
    await flush();
    assert.equal(c._continuousCut.kind, 'none', 'a page that cannot prove the redrawn screen lands honestly');
    assert.equal(c._continuousCut.landing, 'refresh', 'the landing is the refresh, not the epoch');
    assert.equal(c._seamRetryScheduled, true, 'a `none` landing arms the retry ladder');

    // A further `none` rejoin: the region moved (a new revision) and the screen changed, so the join is computed again -- and
    // the cut's landing is `refresh`, not `epoch`, so there is nothing to prove and nothing is asked for.
    p.screen.rows = paintRows(9, 0, 24);
    PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 5, top: 60, pinned: 0, floor: 0, revision: 1, from: 50, rows: paintRows(5, 50, 10) });
    p.HS.commitPainted(c);
    await flush();
    assert.equal(c._continuousCut.kind, 'none', 'the screen and the region still prove nothing');
    assert.equal(c._continuousCut.landing, 'refresh', 'the landing is still the refresh');
    assert.equal(urls.filter(isTranscriptRequest).length, 1, 'no transcript request from a rejoin whose cut was not unproved by an epoch');
  });
});

test('(empty region): an epoch change with nothing to refetch re-proves in the SAME commit, without a second commitPainted', async (t) => {
  const p = reprovePane(t);
  const c = p.c;
  const rows = p.rows;
  const fresh = rows.slice(0, 392); // the page the host serves for the redrawn screen (its own tail IS that screen) -- see the fixture note above
  await withFetch(async (url) => {
    if (isPaintedRequest(url)) {
      const q = new URL(String(url), 'http://x');
      const epoch = Number(q.searchParams.get('epoch'));
      const from = Number(q.searchParams.get('from'));
      const count = Number(q.searchParams.get('count'));
      return { status: 200, json: async () => ({ ok: true, epoch, revision: 0, from, rows: paintRows(epoch, from, count) }) };
    }
    return { status: 200, json: async () => bodyOf(fresh) };
  }, async (urls) => {
    landEmptyIncidentPage(p);
    assert.equal(c._continuousCut.kind, 'proven', 'the app screen is the transcript\'s tail: the entry landing proves');
    assert.equal(c._continuousCut.cut, 376);
    const firstCut = c._continuousCut.cut;
    assert.equal(c._transcriptModel.painted.top, 60, 'the region the epoch change will renumber starts at the screen top');
    assert.equal(c._transcriptModel.painted.join, c._transcriptModel.painted.top, 'and holds NO rows: old top == join, so there is nothing to refetch');
    assert.equal(PaintedRows.contiguousFrom(c.sessionId), 60, 'the store holds no painted row below that top');

    // The epoch change -- and NO further commitPainted: with an empty region nothing is refetched, so no store notification
    // (and therefore no next commit) ever comes. The re-proof must happen in THIS commit.
    p.screen.rows = screenAt(rows, 368);
    PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 5, top: 60, pinned: 0, floor: 0 });
    assert.equal(p.HS.commitPainted(c), true, 'the epoch change is a painted commit');
    assert.equal(c._continuousCut.reason, 'epoch', 'the epoch change unproves the cut');
    assert.equal(urls.filter(isPaintedRequest).length, 0, 'an empty region has nothing to refetch: not one painted request');
    assert.equal(urls.filter(isTranscriptRequest).length, 1, 'the same commit re-proves: exactly one transcript page-0 request');

    await flush();
    assert.equal(c._continuousCut.kind, 'proven', 'the fresh page 0 lands proven against the redrawn screen');
    assert.equal(c._continuousCut.landing, 'refresh');
    assert.equal(c._continuousCut.cut, firstCut - 8, 'the cut moved UP to the redrawn screen: 8 less than the first proven cut');
    assert.ok(c._lastPayload.includes(HistorySegments.SEAM_TEXT.joinProven), 'the divider says the composition is proven');
    assert.ok(!c._lastPayload.includes(HistorySegments.SEAM_TEXT.joinUnproven), 'and not that rows may repeat');
    assert.equal(urls.filter(isTranscriptRequest).length, 1, 'still exactly one request: the landing asks for nothing further');
  });
});

test('(no behaviour change): a `none` rejoin whose cut landing is not `epoch` asks for nothing at all', async (t) => {
  const p = reprovePane(t);
  const c = p.c;
  const rows = p.rows;
  await withFetch(async () => { throw new Error('a rejoin whose cut landing is not `epoch` must not fetch'); }, async (urls) => {
    // The entry landing cannot prove: the app's screen and the painted region are unrelated rows.
    p.screen.rows = paintRows(9, 0, 24);
    PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 2, top: 80, pinned: 0, floor: 0, from: 70, rows: paintRows(2, 70, 10) });
    landSeamPage(c, bodyOf(rows), { reason: 'entry' });
    settled(c);
    assert.equal(c._continuousCut.kind, 'none');
    assert.equal(c._continuousCut.landing, 'entry');
    // The region moved (a new top), so the rejoin's own key changes and it joins the held page again -- still `none`.
    PaintedRows.noteFrame({ id: c.sessionId }, { epoch: 2, top: 84, pinned: 0, floor: 0, from: 74, rows: paintRows(2, 74, 10) });
    p.HS.commitPainted(c);
    assert.equal(c._continuousCut.kind, 'none', 'the held page still proves nothing about this screen');
    assert.equal(c._continuousCut.landing, 'entry', 'the landing still names the entry, never an epoch');
    assert.equal(c._seamRefreshes, 0, 'no refresh was asked for');
    assert.equal(urls.length, 0, 'no request at all: a refresh is asked only after an EPOCH unproved the cut');
  });
});
