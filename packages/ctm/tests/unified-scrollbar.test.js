'use strict';

// Unit coverage for the ONE-scrollbar-per-pane, ALWAYS-VISIBLE module (public/js/unified-scrollbar.js).
// jsdom-free -- a minimal fake DOM (element/document stubs), exactly like
// tests/terminal-history-viewport.test.js's approach.

const test = require('node:test');
const assert = require('node:assert/strict');

// unified-scrollbar.js resolves HistorySegments off globalThis first -- provide it the
// same way index.html does (both scripts loaded into one global), so scrollbarModel is
// the real implementation, not a stub.
globalThis.HistorySegments = require('../public/js/history-segments');
const UnifiedScrollbar = require('../public/js/unified-scrollbar');
const { createUnifiedScrollbar, rowFromFraction } = UnifiedScrollbar;
// history-seek.js's own coverage (segmentModel's per-kind
// dispatch, the transcript source's own load-until-covered seek) folded into this file
// -- it was tests/history-seek.test.js, deleted to keep the test-file-count ceiling
// (both modules are the two halves of the unified scrollbar; see the "history-seek.js"
// section below for its own header note). history-seek.js is a PURE module (every
// function takes the controller as its first argument and calls back into it) -- unlike
// terminal-history-viewport.js's own tests, no vm sandbox is needed there: a plain mock
// controller object satisfies the duck-typed interface (getLive, active, source, bounds,
// scrollEl, rowHeight, seam, term, _transcriptModel, exit, enter, _emitSeamCrossing,
// _notifySegmentChange, _loadOlderTranscriptWindow, scheduleRender).
const HistorySeek = require('../public/js/history-seek');

// ---- minimal fake DOM -------------------------------------------------------------

class FakeClassList {
  constructor() { this._set = new Set(); }
  add(c) { this._set.add(c); }
  remove(c) { this._set.delete(c); }
  contains(c) { return this._set.has(c); }
}

class FakeElement {
  constructor(tag, doc) {
    this.tagName = tag;
    this.ownerDocument = doc;
    this.style = {};
    this.className = '';
    this.classList = new FakeClassList();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this._listeners = {};
    this._rect = { top: 0, height: 100 };
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    if (child.parentNode === this) child.parentNode = null;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  removeEventListener(type, fn) {
    if (!this._listeners[type]) return;
    this._listeners[type] = this._listeners[type].filter((f) => f !== fn);
  }
  dispatch(type, evt) { (this._listeners[type] || []).slice().forEach((fn) => fn(evt)); }
  getBoundingClientRect() { return this._rect; }
  setPointerCapture() {}
  releasePointerCapture() {}
}

function makeDoc() {
  const styleRegistry = new Set();
  const doc = {
    getElementById(id) { return styleRegistry.has(id) ? {} : null; },
    createElement(tag) {
      const el = new FakeElement(tag, doc);
      if (tag === 'style') {
        const orig = el;
        orig._isStyle = true;
      }
      return el;
    },
    head: { appendChild(el) { if (el._isStyle) styleRegistry.add('ctm-unified-scrollbar-style'); } },
    documentElement: { appendChild() {} },
  };
  return doc;
}

function makeContainer() {
  const doc = makeDoc();
  const container = new FakeElement('div', doc);
  return container;
}

function syncRaf(fn) { fn(); return 1; }

// ---- rowFromFraction (pure) -- the thumb-drag <-> row inverse of scrollbarModel ------

test('rowFromFraction: 6 model shapes agree with HistorySegments.scrollbarModel\'s own thumb geometry', () => {
  const HistorySegments = require('../public/js/history-segments');
  const shapes = [
    { total: 0, viewportRows: 24 },                 // empty
    { total: 100, viewportRows: 24 },                // normal
    { total: 24, viewportRows: 24 },                 // exactly one screenful
    { total: 5, viewportRows: 24 },                  // viewport bigger than total
    { total: 1000000, viewportRows: 24 },             // huge history, thumb floors at 0.02
    { total: 50, viewportRows: 0 },                   // no viewport rows known yet
  ];
  for (const { total, viewportRows } of shapes) {
    if (total <= 0) { assert.equal(rowFromFraction(0.5, total, viewportRows), 0); continue; }
    // Round-trip: scrollbarModel(row) -> thumbStart; rowFromFraction(thumbStart) -> row
    // should land back on (or very near) the same row, for a few probe rows.
    for (const probeRow of [0, Math.floor(total / 2), total - 1]) {
      const shaped = HistorySegments.scrollbarModel([], total, viewportRows, probeRow);
      const back = rowFromFraction(shaped.thumbStart, total, viewportRows);
      // Clamped thumbStart near the ends means the round trip lands at the clamp, not the
      // original row -- assert the CLAMPED expectation, same clamp scrollbarModel itself used.
      const expectedRow = Math.max(0, Math.min(total - 1, Math.round(shaped.thumbStart * total)));
      assert.equal(back, expectedRow);
    }
  }
});

test('rowFromFraction: monotonic and clamped across the whole [0,1] fraction range', () => {
  const total = 500;
  const viewportRows = 24;
  let prev = -1;
  for (let i = 0; i <= 20; i += 1) {
    const row = rowFromFraction(i / 20, total, viewportRows);
    assert.ok(row >= prev, `row ${row} should be >= previous ${prev} at fraction ${i / 20}`);
    assert.ok(row >= 0 && row <= total - 1);
    prev = row;
  }
  assert.equal(rowFromFraction(-1, total, viewportRows), 0);
  // A fraction past 1 clamps to the thumb's own max start (1 - thumbSize), not literally
  // `total - 1` -- a thumb sized to the viewport can never reach the very last row without
  // running off the bottom of the track (HistorySegments.scrollbarModel's own clamp).
  const thumbSize = Math.max(0.02, Math.min(1, viewportRows / total));
  const maxRow = Math.round((1 - thumbSize) * total);
  assert.equal(rowFromFraction(2, total, viewportRows), maxRow);
});

// ---- thumb geometry via createUnifiedScrollbar/update() -----------------------------

test('update() applies scrollbarModel geometry to the thumb for 6 model shapes', () => {
  const container = makeContainer();
  const models = [
    { segments: [], total: 0, viewportRows: 24, row: 0 },
    { segments: [{ kind: 'buffer', rows: 100 }], total: 100, viewportRows: 24, row: 50 },
    { segments: [{ kind: 'archive', rows: 200 }, { kind: 'buffer', rows: 40 }], total: 240, viewportRows: 24, row: 0 },
    { segments: [{ kind: 'transcript', rows: 10 }, { kind: 'buffer', rows: 20 }], total: 30, viewportRows: 24, row: 29 },
    { segments: [{ kind: 'buffer', rows: 1000000 }], total: 1000000, viewportRows: 24, row: 500000 },
    { segments: [{ kind: 'buffer', rows: 24 }], total: 24, viewportRows: 24, row: 0 },
  ];
  let modelIndex = 0;
  const sb = createUnifiedScrollbar({
    container,
    getModel: () => models[modelIndex],
    onSeek: () => {},
    rafFn: syncRaf,
  });
  const HistorySegments = require('../public/js/history-segments');
  for (modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
    sb.update();
    const m = models[modelIndex];
    const expected = HistorySegments.scrollbarModel(m.segments, m.total, m.viewportRows, m.row);
    const thumb = sb.el.children[0];
    assert.equal(thumb.style.top, (expected.thumbStart * 100) + '%');
    assert.equal(thumb.style.height, (expected.thumbSize * 100) + '%');
  }
  sb.dispose();
});

// ---- drag ----------------------------------------------------------------------------

test('dragging the thumb maps pointer Y to a monotonic, clamped row via onSeek', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 500 }], total: 500, viewportRows: 24, row: 0 };
  const seeks = [];
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: (row) => seeks.push(row), rafFn: syncRaf,
  });
  sb.el._rect = { top: 0, height: 200 };
  const thumb = sb.el.children[0];

  thumb.dispatch('pointerdown', { pointerId: 1 });
  const ys = [-50, 0, 40, 100, 160, 200, 400];
  for (const y of ys) sb.el.dispatch('pointermove', { clientY: y });
  sb.el.dispatch('pointerup', { pointerId: 1 });

  assert.equal(seeks.length, ys.length);
  // Clamped at both ends -- the top end at row 0, the bottom end at the thumb's own max
  // start (viewportRows/total sizes the thumb, so it can never reach literal total-1).
  const thumbSize = Math.max(0.02, Math.min(1, model.viewportRows / model.total));
  assert.equal(seeks[0], 0);
  assert.equal(seeks[seeks.length - 1], Math.round((1 - thumbSize) * model.total));
  // Monotonic non-decreasing as clientY increases.
  for (let i = 1; i < seeks.length; i += 1) assert.ok(seeks[i] >= seeks[i - 1]);
  sb.dispose();
});

test('pointermove before a pointerdown on the thumb is ignored (not dragging)', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 100 }], total: 100, viewportRows: 24, row: 0 };
  const seeks = [];
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: (row) => seeks.push(row), rafFn: syncRaf,
  });
  sb.el.dispatch('pointermove', { clientY: 50 });
  assert.equal(seeks.length, 0);
  sb.dispose();
});

// ---- click on track ---------------------------------------------------------------

test('a click on the track ABOVE the thumb seeks one page toward the top', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 1000 }], total: 1000, viewportRows: 24, row: 500 };
  const seeks = [];
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: (row) => seeks.push(row), rafFn: syncRaf,
  });
  sb.el._rect = { top: 0, height: 200 };
  const track = sb.el; // target !== thumb
  track.dispatch('pointerdown', { target: track, clientY: 1 }); // near the very top
  assert.equal(seeks.length, 1);
  assert.ok(seeks[0] < model.row, 'a click above the thumb should seek toward smaller rows');
  sb.dispose();
});

test('a click on the track BELOW the thumb seeks one page toward the bottom', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 1000 }], total: 1000, viewportRows: 24, row: 500 };
  const seeks = [];
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: (row) => seeks.push(row), rafFn: syncRaf,
  });
  sb.el._rect = { top: 0, height: 200 };
  const track = sb.el;
  track.dispatch('pointerdown', { target: track, clientY: 199 }); // near the very bottom
  assert.equal(seeks.length, 1);
  assert.ok(seeks[0] > model.row, 'a click below the thumb should seek toward larger rows');
  sb.dispose();
});

test('a pointerdown on the thumb itself does not also fire the track-click seek', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 1000 }], total: 1000, viewportRows: 24, row: 500 };
  const seeks = [];
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: (row) => seeks.push(row), rafFn: syncRaf,
  });
  const thumb = sb.el.children[0];
  thumb.dispatch('pointerdown', { target: thumb, pointerId: 1 });
  assert.equal(seeks.length, 0, 'track handler must skip when e.target is the thumb');
  sb.dispose();
});

// ---- visibility (one ALWAYS-VISIBLE scrollbar per pane, no auto-hide) ---------------

test('visibility: the scrollbar is opacity:1/pointer-events:auto at rest, with no is-visible toggling mechanism', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 100 }], total: 100, viewportRows: 24, row: 0 };
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: () => {}, rafFn: syncRaf,
  });
  // The injected style tag is the only source of visibility -- always opacity:1/pointer-events:auto,
  // never toggled by a class. Confirm the stylesheet text has no auto-hide rule left.
  const UnifiedScrollbarSrc = require('fs').readFileSync(
    require.resolve('../public/js/unified-scrollbar'), 'utf8',
  );
  assert.ok(UnifiedScrollbarSrc.includes('opacity: 1; pointer-events: auto'));
  assert.ok(!UnifiedScrollbarSrc.includes('is-visible'));
  // update() never adds/removes any class on the element -- it only repaints the thumb.
  sb.update();
  assert.equal(sb.el.classList.contains('is-visible'), false);
  sb.dispose();
});

// ---- xterm's own scrollbar widget (one scrollbar per pane) --------------------------

test('app.css hides xterm 6\'s own DOM scrollbar widget (.xterm-scrollable-element > .scrollbar)', () => {
  const appCssSrc = require('fs').readFileSync(
    require.resolve('../public/css/app.css'), 'utf8',
  );
  assert.match(
    appCssSrc,
    /\.term-container\s+\.xterm-scrollable-element\s*>\s*\.scrollbar\s*\{\s*display:\s*none;?\s*\}/,
    'app.css must hide xterm\'s own .scrollbar DOM widget, not just the native-fallback ::-webkit-scrollbar/scrollbar-width rules',
  );
});

// ---- dispose ------------------------------------------------------------------------

test('dispose() removes the element from its container and stops future updates', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 100 }], total: 100, viewportRows: 24, row: 0 };
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: () => {}, rafFn: syncRaf,
  });
  assert.equal(container.children.length, 1);
  sb.dispose();
  assert.equal(container.children.length, 0);
  assert.equal(sb.el.parentNode, null);
  // update() after dispose() must no-op (no thrown error, no scheduled rAF work).
  assert.doesNotThrow(() => sb.update());
});

test('dispose() detaches pointer listeners -- a drag started before dispose never seeks after', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 100 }], total: 100, viewportRows: 24, row: 0 };
  const seeks = [];
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: (row) => seeks.push(row), rafFn: syncRaf,
  });
  const thumb = sb.el.children[0];
  const el = sb.el;
  thumb.dispatch('pointerdown', { pointerId: 1 });
  sb.dispose();
  el.dispatch('pointermove', { clientY: 50 });
  assert.equal(seeks.length, 0, 'no listener should fire after dispose');
});

// ---- wheel over the track ----------------------------------------------------------

test('a wheel over the track invokes onWheel with the dispatched event', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 100 }], total: 100, viewportRows: 24, row: 0 };
  const wheels = [];
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: () => {}, rafFn: syncRaf,
    onWheel: (e) => wheels.push(e),
  });
  const evt = { deltaY: -120, deltaX: 0 };
  sb.el.dispatch('wheel', evt);
  assert.equal(wheels.length, 1);
  assert.strictEqual(wheels[0], evt);
  sb.dispose();
});

test('dispose() removes the wheel listener -- a wheel dispatched after dispose never reaches onWheel', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 100 }], total: 100, viewportRows: 24, row: 0 };
  const wheels = [];
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: () => {}, rafFn: syncRaf,
    onWheel: (e) => wheels.push(e),
  });
  const el = sb.el;
  sb.dispose();
  el.dispatch('wheel', { deltaY: -120 });
  assert.equal(wheels.length, 0, 'no onWheel call should fire after dispose');
});

test('without onWheel, a wheel over the track does not throw', () => {
  const container = makeContainer();
  const model = { segments: [{ kind: 'buffer', rows: 100 }], total: 100, viewportRows: 24, row: 0 };
  const sb = createUnifiedScrollbar({
    container, getModel: () => model, onSeek: () => {}, rafFn: syncRaf,
  });
  assert.doesNotThrow(() => sb.el.dispatch('wheel', { deltaY: -120 }));
  sb.dispose();
});

// =====================================================================================
// public/js/history-seek.js: segmentModel's per-kind
// dispatch, and the transcript source's own load-until-covered seek. See the header note
// where HistorySeek is required, above.
// =====================================================================================

function mockController(overrides) {
  return Object.assign({
    active: false,
    source: 'archive',
    bounds: null,
    scrollEl: null,
    rowHeight: 0,
    seam: null,
    term: null,
    _transcriptModel: null,
    getLive: () => null,
    exit() { this.active = false; return true; },
    enter: async () => false,
    _emitSeamCrossing() {},
    _notifySegmentChange() {},
    _loadOlderTranscriptWindow: async () => ({ ok: true, rows: 0 }),
    _onTranscriptScroll() {},
    scheduleRender() {},
    cfg: { pageRows: 500 },
  }, overrides);
}

// ---- segmentModel --------------------------------------------------------------------

test('segmentModel: an absent archive/transcript leaves just the buffer segment, and a closed reader\'s row is the live viewportY', () => {
  const c = mockController({
    getLive: () => ({ term: { buffer: { active: { length: 42, viewportY: 7 } }, rows: 24 } }),
  });

  const model = HistorySeek.segmentModel(c);

  assert.deepEqual(model.segments.map((s) => s.kind), ['buffer']);
  assert.equal(model.total, 42);
  assert.equal(model.viewportRows, 24);
  assert.equal(model.row, 7, 'closed: row is the live buffer\'s own viewportY');
});

test('segmentModel: an OPEN archive reader reports its own currentSegmentRow translated into map space', () => {
  const c = mockController({
    active: true,
    source: 'archive',
    bounds: { firstRow: 0, lastRow: 199 },
    seam: { totalRows: 200, firstRow: 0 },
    scrollEl: { scrollTop: 500, clientHeight: 100 },
    rowHeight: 10,
    term: { rows: 10 },
    getLive: () => ({ term: { buffer: { active: { length: 10, viewportY: 0 } }, rows: 10 } }),
  });

  const model = HistorySeek.segmentModel(c);

  assert.deepEqual(model.segments.map((s) => s.kind), ['archive', 'buffer']);
  assert.equal(model.total, 210);
  // currentSegmentRow: computeWindow's startRow at scrollTop 500 / rowHeight 10 = 50.
  assert.equal(model.row, 50);
});

test('segmentModel: an OPEN transcript reader\'s row is scrollTop/rowHeight, and its segment grows with loaded rows', () => {
  const Pages = require('../public/js/history-transcript-pages');
  const model0 = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(model0, 0, { rows: ['a', 'b', 'c'], olderCursor: null }); // reachedStart: no virtual slot
  const c = mockController({
    active: true,
    source: 'transcript',
    _transcriptModel: model0,
    scrollEl: { scrollTop: 20, clientHeight: 100 },
    rowHeight: 10,
    getLive: () => ({ term: { buffer: { active: { length: 5, viewportY: 0 } }, rows: 5 } }),
  });

  const model = HistorySeek.segmentModel(c);

  assert.deepEqual(model.segments.map((s) => s.kind), ['transcript', 'buffer']);
  assert.equal(model.total, 4 + 5, '1 seam row + 3 loaded rows + 5 buffer rows');
  assert.equal(model.row, 2, 'scrollTop 20 / rowHeight 10 = row 2');
});

test('currentSegmentRow: 0 when the reader is closed or has no scrollEl', () => {
  assert.equal(HistorySeek.currentSegmentRow(mockController({ active: false })), 0);
  assert.equal(HistorySeek.currentSegmentRow(mockController({ active: true, scrollEl: null })), 0);
});

// ---- seek: buffer kind -----------------------------------------------------------------

test('seek: buffer kind exits an open reader (if any), marks user-scroll intent, and scrollToLine()s the live term UNWRAPPED', () => {
  const scrollCalls = [];
  const markCalls = [];
  globalThis._markTerminalUserScrollInteraction = (session, reason, ms) => markCalls.push({ session, reason, ms });
  try {
    const exitCalls = [];
    const liveSession = { id: 'sess-1' };
    const c = mockController({
      active: true,
      getLive: () => ({
        term: { buffer: { active: { length: 100, viewportY: 0 } }, rows: 24, scrollToLine: (n) => scrollCalls.push(n) },
        session: liveSession,
      }),
      exit(opts) { exitCalls.push(opts); this.active = false; return true; },
    });

    const result = HistorySeek.seek(c, 5);

    assert.equal(result, true);
    assert.equal(exitCalls.length, 1);
    assert.equal(exitCalls[0].explicit, true);
    assert.equal(exitCalls[0].silent, true);
    assert.deepEqual(scrollCalls, [5], 'row 5 of a buffer-only 100-row segment map is buffer offset 5');
    // A scrollbar seek into the buffer segment IS user-scroll intent,
    // marked the same way index.html's native-slider pointerdown listener does.
    assert.equal(markCalls.length, 1);
    assert.equal(markCalls[0].session, liveSession);
    assert.equal(markCalls[0].reason, 'unified-scrollbar');
  } finally {
    delete globalThis._markTerminalUserScrollInteraction;
  }
});

test('seek: buffer kind pre-sets followMode/_userScrollLocked BEFORE scrolling, exactly like the PageUp/Home jump handlers', () => {
  const writer = { followMode: true, _userScrollLocked: false };
  const liveSession = { id: 'sess-1' };
  let lockedAtScrollTime = null;
  globalThis._isAtTerminalFollowBottom = () => false; // the seek landed away from the tail
  try {
    const c = mockController({
      active: false,
      getLive: () => ({
        term: {
          buffer: { active: { length: 100, viewportY: 0 } }, rows: 24,
          scrollToLine: () => { lockedAtScrollTime = writer._userScrollLocked; },
        },
        writer, session: liveSession,
      }),
    });

    const result = HistorySeek.seek(c, 5);

    assert.equal(lockedAtScrollTime, true, 'the lock must already be true BY THE TIME scrollToLine runs, not set afterward');

    assert.equal(result, true);
    assert.equal(writer.followMode, false);
    assert.equal(writer._userScrollLocked, true, 'the lock is set explicitly, not left to term.onScroll to discover later');
  } finally {
    delete globalThis._isAtTerminalFollowBottom;
  }
});

test('seek: buffer kind releases the lock (tail-readiness re-check) when the target row is actually the live tail', () => {
  const writer = { followMode: false, _userScrollLocked: true };
  const liveSession = { id: 'sess-1' };
  globalThis._isAtTerminalFollowBottom = (s) => s === liveSession; // the seek landed AT the tail
  try {
    const c = mockController({
      active: false,
      getLive: () => ({
        term: { buffer: { active: { length: 100, viewportY: 0 } }, rows: 24, scrollToLine() {} },
        writer, session: liveSession,
      }),
    });

    HistorySeek.seek(c, 99);

    assert.equal(writer.followMode, true, 'released -- same as the PageUp/Home handlers\' own tail-readiness check');
    assert.equal(writer._userScrollLocked, false);
  } finally {
    delete globalThis._isAtTerminalFollowBottom;
  }
});

test('seek: buffer kind never wraps the scroll in _withProgrammaticTerminalScroll (that stays reserved for reader-initiated seeks)', () => {
  let wrapperCalls = 0;
  globalThis._withProgrammaticTerminalScroll = () => { wrapperCalls += 1; };
  try {
    const c = mockController({
      active: false,
      getLive: () => ({
        term: { buffer: { active: { length: 20, viewportY: 0 } }, rows: 10, scrollToLine() {} },
        session: {},
      }),
    });

    HistorySeek.seek(c, 3);

    assert.equal(wrapperCalls, 0, 'a user-initiated scrollbar seek must not go through the programmatic-scroll wrapper');
  } finally {
    delete globalThis._withProgrammaticTerminalScroll;
  }
});

test('seek: buffer kind is a plain scrollToLine with no exit() call when the reader was already closed', () => {
  const scrollCalls = [];
  const c = mockController({
    active: false,
    getLive: () => ({
      term: { buffer: { active: { length: 20, viewportY: 0 } }, rows: 10, scrollToLine: (n) => scrollCalls.push(n) },
      session: null,
    }),
    exit() { throw new Error('exit() must not be called on an already-closed reader'); },
  });

  const result = HistorySeek.seek(c, 3);

  assert.equal(result, true);
  assert.deepEqual(scrollCalls, [3]);
});

// ---- seek: archive kind ----------------------------------------------------------------

test('seek: archive kind opens the reader (reusing enter()) and positions scrollTop at the target row', async () => {
  const c = mockController({
    active: false,
    source: 'archive',
    bounds: { firstRow: 0, lastRow: 199 },
    getLive: () => ({ term: { buffer: { active: { length: 10, viewportY: 0 } }, rows: 10 } }),
  });
  const enterCalls = [];
  c.enter = async function (reason) {
    enterCalls.push(reason);
    this.active = true;
    this.seam = { totalRows: 200, firstRow: 0 };
    this.scrollEl = { scrollTop: 0 };
    this.rowHeight = 10;
    return true;
  };

  // segments: archive(200) then buffer(10) -- row 50 lands inside the archive segment at
  // offset 50 (archive is the first/only segment above it).
  const result = await HistorySeek.seek(c, 50);

  assert.equal(result, true);
  assert.deepEqual(enterCalls, ['scrollbar'], 'reuses the existing entry path so bounds/seam/refusals stay honest');
  assert.equal(c.scrollEl.scrollTop, 500, 'offset 50 * rowHeight 10');
});

test('seek: archive kind refuses cleanly (leaves the thumb at the buffer end) when enter() itself refuses', async () => {
  const c = mockController({
    active: false,
    source: 'archive',
    bounds: { firstRow: 0, lastRow: 199 },
    getLive: () => ({ term: { buffer: { active: { length: 10, viewportY: 0 } }, rows: 10 } }),
    enter: async () => false,
  });

  const result = await HistorySeek.seek(c, 50);

  assert.equal(result, false);
  assert.equal(c.active, false);
});

// ---- _seekTranscript --------------------------------------------------------------------

test('_seekTranscript: loads older windows until the target row is covered, capped at 4 loads per seek', async () => {
  const Pages = require('../public/js/history-transcript-pages');
  const c = mockController({
    active: true, source: 'transcript', _transcriptModel: Pages.createModel({ pageRows: 1 }),
    scrollEl: { scrollTop: 0 }, rowHeight: 10,
  });
  let loadCalls = 0;
  c._loadOlderTranscriptWindow = async () => {
    loadCalls += 1;
    const range = Pages.residentRange(c._transcriptModel);
    const idx = range.firstIndex === null ? 0 : range.firstIndex + 1;
    // olderCursor stays non-null forever -- the server never reaches the oldest message, so
    // only the 4-load cap (never the "reached start" stop condition) ends this loop.
    Pages.insertPage(c._transcriptModel, idx, { rows: ['row-' + loadCalls], olderCursor: 'more' });
    return { ok: true, rows: 1 };
  };

  const ok = await HistorySeek._seekTranscript(c, 100); // far beyond anything that will ever load

  assert.equal(ok, true);
  assert.equal(loadCalls, 4, 'capped at 4 loads per seek -- never an unbounded fetch storm');
  // totalRows() = 4 known rows + 1 virtual slot (pageRows:1, olderCursor still non-null) +
  // 1 separator = 6 -- clamped to the last known/virtual index (5).
  assert.equal(c.scrollEl.scrollTop, 5 * 10);
});

test('_seekTranscript: stops paging once the source itself reaches the oldest message', async () => {
  const Pages = require('../public/js/history-transcript-pages');
  const c = mockController({
    active: true, source: 'transcript', _transcriptModel: Pages.createModel({ pageRows: 1 }),
    scrollEl: { scrollTop: 0 }, rowHeight: 10,
  });
  let loadCalls = 0;
  c._loadOlderTranscriptWindow = async () => {
    loadCalls += 1;
    Pages.insertPage(c._transcriptModel, 0, { rows: ['row-' + loadCalls], olderCursor: null });
    c._transcriptDone = true; // the server says there is nothing older left (reachedStart)
    return { ok: true, rows: 1 };
  };

  const ok = await HistorySeek._seekTranscript(c, 100);

  assert.equal(ok, true);
  assert.equal(loadCalls, 1, 'stopped after the source reported reachedStart, well under the cap');
  // totalRows() = 1 known row + 0 virtual (reachedStart) + 1 separator = 2, clamped to index 1.
  assert.equal(c.scrollEl.scrollTop, 1 * 10, 'clamped to the last row actually loaded');
});

test('_seekTranscript: no fetch at all when the target row is already covered by what is loaded', async () => {
  const Pages = require('../public/js/history-transcript-pages');
  const model = Pages.createModel({ pageRows: 1 });
  Pages.insertPage(model, 0, { rows: ['a', 'b', 'c'], olderCursor: null }); // reachedStart: no virtual slot
  const c = mockController({
    active: true, source: 'transcript', _transcriptModel: model, _transcriptDone: true,
    scrollEl: { scrollTop: 999 }, rowHeight: 10,
  });
  let loadCalls = 0;
  c._loadOlderTranscriptWindow = async () => { loadCalls += 1; return { ok: true, rows: 1 }; };

  const ok = await HistorySeek._seekTranscript(c, 2); // within [0, 3] -- 1 seam row + 3 loaded rows

  assert.equal(ok, true);
  assert.equal(loadCalls, 0, 'the target row is already loaded -- no fetch needed');
  assert.equal(c.scrollEl.scrollTop, 2 * 10);
});

// The scrollbar's transcript total is the model's size-agnostic
// estimate (bytes not yet read x rows-per-byte seen so far), so a 5 MB transcript reads as ~100,000 rows rather than one page more than what is loaded.
test('segmentModel: the transcript total comes from HistoryTranscriptPages.totalRows -- the byte estimate, not one pageRows slot', () => {
  const Pages = require('../public/js/history-transcript-pages');
  const model = Pages.createModel({ pageRows: 500, liveRows: 24 });
  Pages.insertPage(model, 0, {
    rows: new Array(200).fill('r'), olderCursor: 'more',
    coverage: { sourcePosition: { kind: 'bytes', total: 5000000, start: 4990000, end: 5000000 } },
  });
  const c = mockController({
    active: true, source: 'transcript', _transcriptModel: model, scrollEl: { scrollTop: 0 }, rowHeight: 10,
    getLive: () => ({ term: { buffer: { active: { length: 5, viewportY: 0 } }, rows: 5 } }),
  });
  const m = HistorySeek.segmentModel(c);
  const transcript = m.segments.find((s) => s.kind === 'transcript');
  assert.equal(transcript.rows, Pages.totalRows(model, { separator: true }));
  assert.equal(transcript.rows, Math.round(4990000 * 200 / 10000) + 200 + 1, '5 MB at 20 rows per KB');
  assert.ok(transcript.rows > 100000);
});

// ---- seek: transcript kind dispatch ------------------------------------------------------

test('seek: transcript kind dispatches to _seekTranscript and positions scrollTop', async () => {
  const Pages = require('../public/js/history-transcript-pages');
  const model = Pages.createModel({ pageRows: 1 });
  Pages.insertPage(model, 0, { rows: ['a'], olderCursor: null }); // reachedStart: no virtual slot
  const c = mockController({
    active: true, source: 'transcript', _transcriptModel: model, _transcriptDone: true,
    scrollEl: { scrollTop: 0 }, rowHeight: 10,
    getLive: () => ({ term: { buffer: { active: { length: 5, viewportY: 0 } }, rows: 5 } }),
  });
  c._loadOlderTranscriptWindow = async () => { throw new Error('should not need to load -- row 1 is already covered'); };

  // segments: transcript(2) then buffer(5) -- row 1 is the last transcript-segment row.
  const result = await HistorySeek.seek(c, 1);

  assert.equal(result, true);
  assert.equal(c.scrollEl.scrollTop, 10);
});

// ---- seek: appView kind -------------------------------------------------------------------

test('seek: appView kind is a no-op (the app-view seam is owned elsewhere)', () => {
  // segmentModel() never sets appOwnsWheel: true (the app-view segment is owned elsewhere), so
  // there is no way to reach an appView row through a real controller. Swap in a
  // HistorySegments stand-in for this one test so seek()'s locate() call resolves to an
  // appView row, and confirm the dispatch's only reaction is "do nothing, return false"
  // -- no exit(), no enter(), no scroll, no crash.
  const realHistorySegments = globalThis.HistorySegments;
  const calls = { exit: 0, enter: 0 };
  const c = mockController({
    active: false,
    exit() { calls.exit += 1; return true; },
    enter: async () => { calls.enter += 1; return true; },
  });
  globalThis.HistorySegments = {
    buildSegments: () => ({ segments: [{ kind: 'buffer', rows: 10 }, { kind: 'appView', rows: 5 }], total: 15 }),
    locate: () => ({ index: 1, kind: 'appView', offset: 2 }),
  };
  try {
    const result = HistorySeek.seek(c, 12);
    assert.equal(result, false);
  } finally {
    globalThis.HistorySegments = realHistorySegments;
  }
  assert.equal(calls.exit, 0);
  assert.equal(calls.enter, 0);
});

// Freeze the unified
// scrollbar's model for the duration of a thumb drag. A streaming buffer growing `total`
// between pointermove events used to swamp a short drag -- each move re-read getModel(),
// so the SAME clientY mapped to a climbing row as `total` grew mid-gesture (measured in
// A 40px drag produced a target row climbing in lockstep with baseY).
test('A.7: a drag freezes the model captured at pointerdown -- a streaming buffer growing `total` between moves does not move the mapped row off its frozen curve, and stays monotonic', () => {
  const container = makeContainer();
  let total = 500;
  const getModel = () => ({ segments: [{ kind: 'buffer', rows: total }], total, viewportRows: 24, row: 0 });
  const seeks = [];
  const sb = createUnifiedScrollbar({
    container, getModel, onSeek: (row) => seeks.push(row), rafFn: syncRaf,
  });
  sb.el._rect = { top: 0, height: 200 };
  const thumb = sb.el.children[0];

  thumb.dispatch('pointerdown', { pointerId: 1 });
  const frozenTotal = total; // 500 -- captured once, at pointerdown
  const ys = [0, 40, 80, 120, 160, 200];
  for (const y of ys) {
    total += 1000; // the buffer keeps streaming in new rows mid-drag
    sb.el.dispatch('pointermove', { clientY: y });
  }
  sb.el.dispatch('pointerup', { pointerId: 1 });

  assert.equal(seeks.length, ys.length);
  // Monotonic non-decreasing as clientY increases (a downward drag).
  for (let i = 1; i < seeks.length; i += 1) assert.ok(seeks[i] >= seeks[i - 1], `seeks[${i}] regressed`);
  // The LAST move's mapped row is computed against the FROZEN total (500), not the grown one
  // (6500 by the last move) -- if the model were re-read live mid-drag, this would be a much
  // larger row climbing in lockstep with `total`.
  const expectedLast = rowFromFraction(1, frozenTotal, 24);
  assert.equal(seeks[seeks.length - 1], expectedLast);
  assert.ok(seeks[seeks.length - 1] < 1000, 'row stayed on the frozen 500-row curve, not the grown 6500-row one');

  // The live model is re-read only at pointerup and on the next update() -- confirm update()
  // picks up the now-grown total once the drag is over.
  sb.update();
  const thumbSize = Math.max(0.02, Math.min(1, 24 / total));
  assert.equal(sb.el.children[0].style.height, (thumbSize * 100) + '%');
  sb.dispose();
});

// ---- the continuous reader's scrollbar ----------------------------------------------------

function continuousSeekController(overrides) {
  const Pages = require('../public/js/history-transcript-pages');
  const model = Pages.createModel({ pageRows: 10 });
  Pages.insertPage(model, 0, { rows: Array(10).fill('t'), olderCursor: null, reachedStart: true });
  model.reachedStart = true;
  model.painted = { seg: 4, join: 100, top: 130, pinned: 2 };
  const calls = { scrollToLine: 0, exits: 0 };
  const c = mockController(Object.assign({
    active: true, source: 'transcript', _continuousSegment: true, _transcriptModel: model,
    scrollEl: { scrollTop: 160, clientHeight: 100 }, spacerEl: { style: { height: '420px' } }, rowHeight: 10,
    getLive: () => ({ term: { buffer: { active: { length: 500, viewportY: 0 } }, rows: 24, scrollToLine() { calls.scrollToLine += 1; }, focus() {} } }),
    exit() { calls.exits += 1; this.active = false; return true; },
  }, overrides || {}));
  return { c, calls, model };
}

test('segmentModel: the continuous reader counts the transcript without its painted rows, then the painted rows, then the live screen less the pinned rows -- each row once', () => {
  const { c } = continuousSeekController();
  const model = HistorySeek.segmentModel(c);
  assert.deepEqual(model.segments.map((s) => [s.kind, s.rows]), [['transcript', 11], ['painted', 30], ['buffer', 22]], '10 rows + the divider; 30 painted rows; 24 live rows less 2 pinned (not the 500-row buffer)');
  assert.equal(model.total, 63);
  assert.equal(model.row, 16, 'the document row under the top edge');
  const plainModel = HistorySeek.segmentModel(continuousSeekController({ _continuousSegment: false }).c);
  assert.deepEqual(plainModel.segments.map((s) => s.kind), ['transcript', 'buffer'], 'not the continuous reader: the old shape');
});

test('seek: a row in the painted segment scrolls the reader to that document row; a row in the live segment scrolls to rest and leaves the reader -- never scrollToLine on the live terminal', () => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  let first = null; let live = null;
  try {
    const { c, calls } = continuousSeekController();
    first = c;
    assert.equal(HistorySeek.seek(c, 11 + 7), true);
    assert.equal(c.scrollEl.scrollTop, (11 + 7) * 10, 'painted offset 7 = document row 18');
    assert.equal(calls.scrollToLine, 0);
    assert.equal(calls.exits, 0, 'the reader stays open');

    live = continuousSeekController();
    assert.equal(HistorySeek.seek(live.c, 11 + 30 + 3), true);
    assert.equal(live.c.scrollEl.scrollTop, 420 - 20, 'rest = the spacer less the clip (2 pinned rows)');
    assert.equal(live.calls.exits, 1, 'reaching the live screen leaves the reader');
    assert.equal(live.calls.scrollToLine, 0, 'the live terminal is never scrolled in continuous mode');
  } finally {
    // Close every reader the case opened: a still-active one keeps a fetch-ahead frame scheduled that fires after the test ends.
    if (first && first.active) first.exit();
    if (live && live.c.active) live.c.exit();
    globalThis.requestAnimationFrame = prevRaf;
  }
});
