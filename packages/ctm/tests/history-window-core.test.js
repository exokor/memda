'use strict';
// @test-inputs: ../public/js/history-prompt-header.js ../public/js/history-transcript-pages.js ../public/js/history-scroller.js ../public/js/history-painted-rows.js ../public/js/prompt-anchor-core.js ../public/js/terminal/runtime-13.js ../public/js/terminal/runtime-13-b.js

// The v2/v3 bidirectional reader
// (history-window-controller.js) this module used to also serve was deleted -- so its
// cursor/cache/URL-building primitive tests went with it (v3 normalization/URL/page-cache,
// v2 response normalization, bounded page cache, navigation intent, generation gate, anchor
// capture/locate). Two archive page loader tests remain: `loadArchivePage` is still called
// by the history viewport (public/js/terminal-history-viewport.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const Core = require('../public/js/history-window-core.js');
const Pages = require('../public/js/history-transcript-pages.js');

test('archive page loader admits at most three requests and discards a late page outside the current window', async () => {
  const originalFetch = global.fetch;
  const pending = [];
  global.fetch = () => new Promise((resolve) => pending.push(resolve));
  const controller = {
    pages: new Map(), inflight: new Map(), _aborters: new Set(), _generation: 1,
    active: true, _centerPage: 0, requestCount: 0, lastError: null,
    cfg: { pageRows: 10, archivePageMaxBytes: 1024 },
    seam: { firstRow: 0, topEndRow: 99, totalRows: 100 },
    _url: (from) => '/scrollback?fromRow=' + from,
    scheduleRender() {},
  };
  const response = (row) => ({ ok: true, text: async () => JSON.stringify({ ok: true, rows: [{ r: row, a: 'r' + row }], gaps: [], complete: true }) });
  try {
    const first = [0, 1, 2, 3].map((page) => Core.loadArchivePage(controller, page));
    assert.equal(pending.length, 3);
    assert.equal(controller.inflight.size, 3);
    controller._centerPage = 9;
    pending[0](response(0));
    await first[0];
    assert.equal(controller.pages.has(0), false, 'late far completion must not repopulate the evicted window');
    assert.equal(controller.inflight.size, 2);
    pending[1](response(10)); pending[2](response(20));
    await Promise.all([first[1], first[2]]);
    await first[3];
    assert.equal(controller._aborters.size, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

// The ResizeObserver tick is a RE-MEASURE event, not an archive-window event.
// `remeasureHistoryTerminal` is the pure re-measure half (rowHeight + proportional scrollTop
// carry-over) that both history sources need after a tick; ONLY the archive source also
// needs the Terminal resized to the sliding viewport+margin window, which `resizeHistoryWindow`
// still does by calling `remeasureHistoryTerminal` itself (unchanged external behaviour).
test('remeasureHistoryTerminal returns rowHeight/scrollTop and calls no resize; resizeHistoryWindow still resizes to the archive window', () => {
  const resizeCalls = [];
  const term = {
    rows: 10, cols: 80, options: {},
    resize(cols, rows) { resizeCalls.push([cols, rows]); this.cols = cols; this.rows = rows; },
  };
  const liveTerm = { options: { fontSize: 14, theme: { background: '#000' } } };

  const remeasured = Core.remeasureHistoryTerminal({ term, liveTerm, oldHeight: 16, oldTop: 320 });

  assert.strictEqual(resizeCalls.length, 0, 'remeasureHistoryTerminal must never resize the Terminal');
  assert.strictEqual(typeof remeasured.rowHeight, 'number');
  assert.strictEqual(typeof remeasured.scrollTop, 'number');
  assert.deepStrictEqual(term.options, { fontSize: 14, theme: { background: '#000' } },
    'visual options are still copied from the live term (shared with resizeHistoryWindow)');

  const resized = Core.resizeHistoryWindow({
    term, liveTerm, oldHeight: 16, oldTop: 320, viewportHeight: 200, windowRows: 500, marginRows: 5,
  });

  assert.strictEqual(resizeCalls.length, 1, 'resizeHistoryWindow resizes to the archive viewport+margin window');
  assert.strictEqual(resized.rows, term.rows, 'the returned rows match what the Terminal was actually resized to');
  assert.strictEqual(typeof resized.rowHeight, 'number');
  assert.strictEqual(typeof resized.scrollTop, 'number');
});

test('archive page loader keeps successful current pages and a late prior generation cannot clear a replacement request', async () => {
  const originalFetch = global.fetch; const pending = [];
  global.fetch = () => new Promise((resolve) => pending.push(resolve));
  const controller = {
    active: true, pages: new Map(), inflight: new Map(), _aborters: new Set(), _generation: 1, _centerPage: 0,
    requestCount: 0, lastError: null, cfg: { pageRows: 10, archivePageMaxBytes: 1024 },
    seam: { firstRow: 0, topEndRow: 99, totalRows: 100 }, _url: () => '/scrollback', scheduleRender() {},
  };
  const response = (row) => ({ ok: true, text: async () => JSON.stringify({ ok: true, rows: [{ r: row, a: 'r' + row }], gaps: [], complete: true }) });
  try {
    const current = Core.loadArchivePage(controller, 0); pending[0](response(0)); await current;
    assert.equal(controller.pages.get(0).rows.get(0).a, 'r0');
    controller.pages.clear();
    const old = Core.loadArchivePage(controller, 0); controller._generation += 1; controller.inflight.clear();
    const replacement = Core.loadArchivePage(controller, 0);
    pending[1](response(0)); await old;
    assert.strictEqual(controller.inflight.get(0), replacement);
    pending[2](response(0)); await replacement;
    assert.equal(controller.inflight.size, 0);
  } finally { global.fetch = originalFetch; }
});

// ---------------------------------------------------------------------------------------------
// HistoryTranscriptPages --
// the transcript segment's own page model, same centre +/- 1 shape as the archive above.
// ---------------------------------------------------------------------------------------------

test('HistoryTranscriptPages.createModel returns the documented shape', () => {
  const model = Pages.createModel({ pageRows: 500 });
  assert.strictEqual(model.pageRows, 500);
  assert.ok(model.pages instanceof Map);
  assert.ok(model.cursors instanceof Map);
  assert.ok(model.rowCounts instanceof Map);
  assert.strictEqual(model.pages.size, 0);
});

test('HistoryTranscriptPages.createModel floors a non-positive pageRows to 1', () => {
  assert.strictEqual(Pages.createModel({ pageRows: 0 }).pageRows, 1);
  assert.strictEqual(Pages.createModel({}).pageRows, 1);
  assert.strictEqual(Pages.createModel({ pageRows: -5 }).pageRows, 1);
});

test('HistoryTranscriptPages.insertPage records rows/cursors/rowCount for the page index', () => {
  const model = Pages.createModel({ pageRows: 500 });
  const count = Pages.insertPage(model, 0, { rows: ['a', 'b', 'c'], olderCursor: 'cursor-1', newerCursor: null });
  assert.strictEqual(count, 3);
  assert.deepStrictEqual(model.pages.get(0), ['a', 'b', 'c']);
  assert.deepStrictEqual(model.cursors.get(0), { olderCursor: 'cursor-1', newerCursor: null });
  assert.strictEqual(model.rowCounts.get(0), 3);
});

test('HistoryTranscriptPages.insertPage defaults missing cursors to null, never undefined', () => {
  const model = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(model, 0, { rows: ['a'] });
  assert.deepStrictEqual(model.cursors.get(0), { olderCursor: null, newerCursor: null });
});

test('HistoryTranscriptPages.insertPage treats a missing/non-array rows field as empty', () => {
  const model = Pages.createModel({ pageRows: 500 });
  assert.strictEqual(Pages.insertPage(model, 0, {}), 0);
  assert.deepStrictEqual(model.pages.get(0), []);
  assert.strictEqual(model.rowCounts.get(0), 0);
});

// Residency is decided by ROW distance from the viewport, never by
// "centre +/- 1 index".
function pagesOf(rowsPerPage, n, extra) {
  const model = Pages.createModel(Object.assign({ pageRows: 500, liveRows: 24 }, extra || {}));
  for (let i = 0; i < n; i += 1) Pages.insertPage(model, i, { rows: new Array(rowsPerPage).fill('r' + i), olderCursor: 'c' + (i + 1) });
  return model;
}

test('HistoryTranscriptPages.evict keeps the pages intersecting [top - liveRows, bottom + liveRows] plus one beyond each side, drops the rest, keeps cursors/rowCounts', () => {
  const model = pagesOf(10, 9); // page 8 is oldest: rows [est.. ] -- 10 rows each, est = one pageRows slot (500)
  const range = Pages.rangeOfPage(model, 4);
  const evicted = Pages.evict(model, { topRow: range.from + 2, bottomRow: range.from + 6, liveRows: 0 });
  assert.deepStrictEqual(Array.from(model.pages.keys()).sort((a, b) => a - b), [3, 4, 5], 'the page under the window plus one beyond each side');
  assert.deepStrictEqual(evicted, [0, 1, 2, 6, 7, 8]);
  // Cursors/rowCounts survive eviction -- a later re-fetch reuses the stored cursor pair.
  assert.deepStrictEqual(model.cursors.get(0), { olderCursor: 'c1', newerCursor: null });
  assert.strictEqual(model.rowCounts.get(8), 10);
});

// The observed fixed point. Resident
// {0, 3..11} with a window touching pages 10..3 used to keep page 0 -- the next entry IN THE RESIDENT LIST after page 3 --
// so pages 1 and 2 stayed a permanent hole (60 skeleton rows, measured 5 probe runs). Neighbours are index-adjacent now.
test('evict keeps one INDEX-adjacent neighbour each side, never the next entry in the resident list -- a far page 0 is not kept across a hole', () => {
  const model = Pages.createModel({ pageRows: 30, liveRows: 44 });
  for (let i = 0; i <= 22; i += 1) Pages.insertPage(model, i, { rows: new Array(i === 0 ? 15 : 30).fill('r' + i), olderCursor: 'c' + (i + 1) });
  for (const i of [1, 2, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]) model.pages.delete(i);
  const evicted = Pages.evict(model, { topRow: Pages.rangeOfPage(model, 10).from, bottomRow: Pages.rangeOfPage(model, 3).from + 5 });
  assert.deepStrictEqual(evicted, [0], 'the far page 0 is evicted: pages 1 and 2 between it and the window are not resident');
  assert.deepStrictEqual(Array.from(model.pages.keys()).sort((a, b) => a - b), [3, 4, 5, 6, 7, 8, 9, 10, 11], 'the kept run is contiguous');
});

test('evict drops a zero-row page that sits outside the window; a zero-row page inside the window stays, and the kept set has no holes', () => {
  const build = () => {
    const model = Pages.createModel({ pageRows: 500, liveRows: 0 });
    for (let i = 0; i < 10; i += 1) {
      Pages.insertPage(model, i, i >= 7 ? { rows: [], olderCursor: 'x', newerCursor: 'y' } : { rows: new Array(10).fill('r' + i), olderCursor: 'c' + (i + 1) });
    }
    return model;
  };
  const model = build();
  const at1 = Pages.rangeOfPage(model, 1);
  const at2 = Pages.rangeOfPage(model, 2);
  const evicted = Pages.evict(model, { topRow: at2.from, bottomRow: at1.to, liveRows: 0 });
  for (const gone of [7, 8, 9]) assert.ok(evicted.includes(gone), `zero-row page ${gone} is outside the window and must be evicted (evicted: ${evicted})`);
  const kept = Array.from(model.pages.keys()).sort((a, b) => a - b);
  for (let k = 1; k < kept.length; k += 1) assert.strictEqual(kept[k], kept[k - 1] + 1, `kept set has a hole: ${kept}`);
  // A window that covers page 7's own position keeps it.
  const m2 = build();
  const at7 = Pages.rangeOfPage(m2, 7);
  Pages.evict(m2, { topRow: at7.from, bottomRow: at7.from, liveRows: 0 });
  assert.ok(m2.pages.has(7), 'a zero-row page inside the window stays');
});

test('an empty page 0 is kept while the window reaches it, evicted when the window is far above; a far zero-row page is still evicted', () => {
  const build = () => {
    const model = Pages.createModel({ pageRows: 500, liveRows: 0 });
    Pages.insertPage(model, 0, { rows: [], olderCursor: 'x', newerCursor: null });
    for (let i = 1; i < 8; i += 1) {
      Pages.insertPage(model, i, i >= 6 ? { rows: [], olderCursor: 'x', newerCursor: 'y' } : { rows: new Array(10).fill('r' + i), olderCursor: 'c' + (i + 1) });
    }
    return model;
  };
  const at0 = Pages.rangeOfPage(build(), 0);
  // Window at the bottom, in the painted region past page 0's position (`from <= hi`, so a window below it keeps it).
  const bottom = build();
  Pages.evict(bottom, { topRow: at0.from + 50, bottomRow: at0.from + 120, liveRows: 0 });
  assert.ok(bottom.pages.has(0), 'empty page 0 survives a window below it');
  // Window far above the seam (`hi < from`, so the window evicts it like any page).
  const above = build();
  const at4 = Pages.rangeOfPage(above, 4);
  const evicted = Pages.evict(above, { topRow: at4.from, bottomRow: at4.to, liveRows: 0 });
  assert.ok(evicted.includes(0), `empty page 0 is evicted by a window far above it (evicted: ${evicted})`);
  assert.strictEqual(above.pages.has(0), false, 'empty page 0 does not survive a window far above it');
  for (const gone of [6, 7]) assert.ok(evicted.includes(gone), `far zero-row page ${gone} is still evicted (evicted: ${evicted})`);
});

// (mulberry32, 500 trials, no timers): over random page counts, row counts, resident subsets and windows, whenever every
// index between min(H) and max(H) was resident before eviction the kept set must be a CONTIGUOUS run of indexes.
// (The mulberry32 one-liner from history-painted-rows.test.js:425, under its own name: this file already declares an LCG `rng` at :348 and a `mulberry32` at :1218.)
function mulberry32Evict(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

test('over 500 seeded shapes, whenever every page between min(H) and max(H) is resident before eviction the kept set is a contiguous run of indexes', () => {
  let checked = 0;
  for (let trial = 0; trial < 500; trial += 1) {
    const seed = 20261012 + trial * 7919;
    const r = mulberry32Evict(seed);
    const ri = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
    const n = ri(3, 40); // page count 3..40
    const model = Pages.createModel({ pageRows: 20, liveRows: 0 });
    const counts = [];
    for (let i = 0; i < n; i += 1) {
      const count = i === 0 && r() < 0.25 ? 0 : ri(0, 30); // random rows 0..30; page 0 may be empty
      counts.push(count);
      Pages.insertPage(model, i, { rows: new Array(count).fill('r' + i), olderCursor: 'c' + (i + 1) });
    }
    const totalRows = Pages.totalRows(model);
    // a random resident subset, always including page 0 so the empty-page-0 rule is exercised
    for (let i = 1; i < n; i += 1) if (r() < 0.5) model.pages.delete(i);
    const topRow = ri(0, Math.max(0, totalRows));
    const bottomRow = ri(topRow, Math.max(topRow, totalRows));
    const shape = `seed ${seed}: counts ${counts.join(',')}; resident ${Array.from(model.pages.keys()).sort((a, b) => a - b).join(',')}; window [${topRow},${bottomRow}]`;
    // H = the resident pages that hit the window, by the same rule evict applies, rebuilt per index from rangeOfPage
    const before = Array.from(model.pages.keys()).sort((a, b) => a - b);
    const H = [];
    for (const index of before) {
      const count = (model.pages.get(index) || []).length;
      const range = Pages.rangeOfPage(model, index);
      const hit = count === 0 ? (index === 0 ? range.from <= bottomRow : (range.from >= topRow && range.from <= bottomRow))
        : (range.to >= topRow && range.from <= bottomRow);
      if (hit) H.push(index);
    }
    Pages.evict(model, { topRow, bottomRow, liveRows: 0 });
    const kept = Array.from(model.pages.keys()).sort((a, b) => a - b);
    if (H.length === 0) continue; // no hit: the nearest-page rule is out of scope for this property
    const minH = Math.min(...H);
    const maxH = Math.max(...H);
    let allBetweenResident = true;
    for (let i = minH; i <= maxH; i += 1) if (!before.includes(i)) { allBetweenResident = false; break; }
    if (!allBetweenResident) continue;
    checked += 1;
    for (let k = 1; k < kept.length; k += 1) {
      assert.strictEqual(kept[k], kept[k - 1] + 1, `the kept set is not contiguous -- ${shape}; kept ${kept.join(',')}`);
    }
  }
  assert.ok(checked > 50, `the generator exercises the contiguous-prefix property (${checked} of 500 trials)`);
});

test('HistoryTranscriptPages.evict: liveRows widens the window by a pane each way; a window spanning several pages keeps them all + one beyond', () => {
  const model = pagesOf(10, 9);
  const at = Pages.rangeOfPage(model, 4);
  // window rows [at.from+2, at.from+6] widened by 12 rows each way reaches pages 5 and 3 (10-row pages) and one beyond: {2..6}
  Pages.evict(model, { topRow: at.from + 2, bottomRow: at.from + 6, liveRows: 12 });
  assert.deepStrictEqual(Array.from(model.pages.keys()).sort((a, b) => a - b), [2, 3, 4, 5, 6]);
});

test('HistoryTranscriptPages.evict: with the viewport in the unloaded region the nearest resident page is kept; a window covering everything evicts nothing', () => {
  const model = pagesOf(10, 4);
  assert.deepStrictEqual(Pages.evict(model, { topRow: 0, bottomRow: 5, liveRows: 0 }), [0, 1, 2], 'only the page nearest the window (the oldest) stays');
  assert.deepStrictEqual(Array.from(model.pages.keys()), [3]);
  const all = pagesOf(10, 4);
  assert.deepStrictEqual(Pages.evict(all, { topRow: -1000, bottomRow: 5000, liveRows: 24 }), []);
  assert.strictEqual(all.pages.size, 4);
});

test('HistoryTranscriptPages.residentRange: firstIndex is the OLDEST resident page (largest index, top of the spacer); lastIndex is the NEWEST (smallest index, bottom); rows is RESIDENT-ONLY', () => {
  const model = Pages.createModel({ pageRows: 500 });
  assert.deepStrictEqual(Pages.residentRange(model), { firstIndex: null, lastIndex: null, rows: 0 });
  Pages.insertPage(model, 3, { rows: new Array(5).fill('r') });
  Pages.insertPage(model, 4, { rows: new Array(7).fill('r') });
  Pages.insertPage(model, 5, { rows: new Array(2).fill('r') });
  assert.deepStrictEqual(Pages.residentRange(model), { firstIndex: 5, lastIndex: 3, rows: 14 });
  // Evicting page 3 (kept as a cursor/rowCount-only entry) drops it from the RESIDENT total.
  model.pages.delete(3);
  assert.deepStrictEqual(Pages.residentRange(model), { firstIndex: 5, lastIndex: 4, rows: 9 });
});

test('HistoryTranscriptPages.offsetOfPage/totalRows: virtual slot resolves to 0 once the oldest known page reports olderCursor:null', () => {
  const model = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(model, 0, { rows: new Array(500).fill('r'), olderCursor: 'c1' });
  Pages.insertPage(model, 1, { rows: new Array(500).fill('r'), olderCursor: 'c2' });
  Pages.insertPage(model, 2, { rows: new Array(300).fill('r'), olderCursor: null }); // reachedStart
  assert.strictEqual(Pages.offsetOfPage(model, 2), 0, 'oldest known page sits at offset 0 -- nothing virtual below it');
  assert.strictEqual(Pages.offsetOfPage(model, 1), 300);
  assert.strictEqual(Pages.offsetOfPage(model, 0), 800);
  assert.strictEqual(Pages.totalRows(model, { separator: false }), 1300);
  assert.strictEqual(Pages.totalRows(model, { separator: true }), 1301, 'the separator row is +1 only when the caller asks for it');
});

test('HistoryTranscriptPages.offsetOfPage/totalRows: a virtual pageRows slot is added while the oldest KNOWN page still has olderCursor !== null', () => {
  const model = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(model, 0, { rows: new Array(500).fill('r'), olderCursor: 'c1' }); // more transcript exists, not yet fetched
  assert.strictEqual(Pages.offsetOfPage(model, 0), 500, 'the virtual slot sits BELOW (older than) every known page');
  assert.strictEqual(Pages.totalRows(model), 1000);
});

test('HistoryTranscriptPages.offsetOfPage/totalRows: the virtual slot is measured against the oldest KNOWN page, even if evicted', () => {
  const model = Pages.createModel({ pageRows: 500 });
  Pages.insertPage(model, 0, { rows: new Array(500).fill('r'), olderCursor: 'c1' });
  Pages.insertPage(model, 1, { rows: new Array(500).fill('r'), olderCursor: 'c2' }); // now the oldest known
  model.pages.delete(1); // evicted: page 1 drops its resident rows but stays known via cursors/rowCounts
  assert.strictEqual(model.pages.has(1), false);
  assert.strictEqual(Pages.offsetOfPage(model, 0), 500 + 500, 'page 1s rowCount + the still-open virtual slot');
  assert.strictEqual(Pages.totalRows(model), 500 + 500 + 500);
});

test('HistoryTranscriptPages.totalRows/offsetOfPage on an empty model are 0', () => {
  const model = Pages.createModel({ pageRows: 500 });
  assert.strictEqual(Pages.totalRows(model), 0);
  assert.strictEqual(Pages.totalRows(model, { separator: true }), 1);
  assert.strictEqual(Pages.offsetOfPage(model, 0), 0);
});


// ---------------------------------------------------------------------------------------------
// Size-agnostic model.
// ---------------------------------------------------------------------------------------------

const bytesBody = (rows, start, end, extra) => Object.assign({
  rows: new Array(rows).fill('r'), olderCursor: 'c' + start,
  coverage: { sourcePosition: { kind: 'bytes', total: 1e9, start, end } },
}, extra || {});

// A tiny deterministic PRNG so the fuzz cases are reproducible.
function rng(seed) { let x = seed >>> 0; return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 4294967296; }; }

test('insertPage stores per-page bytes and the page\'s sourcePosition.start; a page without a byte position stores neither; reachedStart comes from the server flag only', () => {
  const model = Pages.createModel({ pageRows: 100, liveRows: 24 });
  Pages.insertPage(model, 0, bytesBody(50, 9000, 10000));
  assert.strictEqual(model.bytes.get(0), 1000);
  assert.strictEqual(model.starts.get(0), 9000);
  Pages.insertPage(model, 1, { rows: ['a'], olderCursor: 'x', coverage: { sourcePosition: { kind: 'lines', start: 1, end: 2 } } });
  assert.strictEqual(model.bytes.has(1), false);
  assert.strictEqual(model.starts.has(1), false);
  assert.strictEqual(model.reachedStart, false);
  Pages.insertPage(model, 2, { rows: ['a'], olderCursor: null }); // olderCursor null alone is NOT the server flag
  assert.strictEqual(model.reachedStart, false);
  Pages.insertPage(model, 3, bytesBody(5, 0, 900, { olderCursor: null, reachedStart: true }));
  assert.strictEqual(model.reachedStart, true);
});

test('estimateUnloadedRows: clamp(round(unloadedBytes * loadedRows / max(1, loadedBytes)), liveRows, 250000); 0 at reachedStart; pageRows fallback with no byte position', () => {
  const model = Pages.createModel({ pageRows: 100, liveRows: 24 });
  const est = (o) => Pages.estimateUnloadedRows(model, o);
  assert.strictEqual(est({ unloadedBytes: 9000, loadedBytes: 1000, loadedRows: 50, liveRows: 24 }), 450);
  assert.strictEqual(est({ unloadedBytes: 10, loadedBytes: 1000, loadedRows: 50, liveRows: 24 }), 24, 'floored at one live screen');
  assert.strictEqual(est({ unloadedBytes: 1e12, loadedBytes: 1000, loadedRows: 50, liveRows: 24 }), 250000, 'capped');
  assert.strictEqual(est({ unloadedBytes: 100, loadedBytes: 0, loadedRows: 0, liveRows: 24 }), 100, 'no loaded bytes -> pageRows');
  assert.strictEqual(est({ unloadedBytes: null, loadedBytes: 1000, loadedRows: 50, liveRows: 24 }), 100, 'no position -> pageRows');
  model.reachedStart = true;
  assert.strictEqual(est({ unloadedBytes: 9000, loadedBytes: 1000, loadedRows: 50, liveRows: 24 }), 0);
});

test('totalRows/offsetOfPage use the byte estimate when the server reports sourcePosition, and pageRows when it does not', () => {
  const model = Pages.createModel({ pageRows: 500, liveRows: 24 });
  Pages.insertPage(model, 0, bytesBody(100, 9000, 10000)); // 100 rows / 1000 bytes; 9000 bytes older -> 900 rows
  assert.strictEqual(Pages.offsetOfPage(model, 0), 900);
  assert.strictEqual(Pages.totalRows(model, { separator: false }), 1000);
  assert.strictEqual(Pages.totalRows(model, { separator: true }), 1001);
  Pages.insertPage(model, 1, bytesBody(120, 7800, 9000)); // density is frozen at page 0's 0.1 rows/byte, so page 1 lands at that density
  assert.strictEqual(Pages.offsetOfPage(model, 1), 780, '7800 bytes still unloaded at 0.1 rows/byte');
  const plain = Pages.createModel({ pageRows: 500, liveRows: 24 });
  Pages.insertPage(plain, 0, { rows: new Array(40).fill('r'), olderCursor: 'c1' });
  assert.strictEqual(Pages.totalRows(plain), 540, 'no sourcePosition -> the old pageRows-sized slot');
  Pages.insertPage(model, 2, bytesBody(10, 0, 7800, { olderCursor: null, reachedStart: true }));
  assert.strictEqual(Pages.totalRows(model), 230, 'reachedStart -> nothing unloaded');
});

test('the byte estimate counts the walked bytes BETWEEN adjacent pages as loaded bytes (Codex pages report displayed spans); same-span and exactly tiling pages add no gap', () => {
  const gap = Pages.createModel({ pageRows: 500, liveRows: 24 });
  Pages.insertPage(gap, 0, bytesBody(20, 900, 1000));
  Pages.insertPage(gap, 1, bytesBody(20, 500, 600)); // 600..900 was walked and rendered nothing
  assert.strictEqual(Pages.offsetOfPage(gap, 1), Math.round(500 * 40 / (200 + 300)), 'rows above page 1 = 500 unloaded bytes at 40 rows / 500 bytes');
  assert.strictEqual(Pages.offsetOfPage(gap, 1), 40);

  const same = Pages.createModel({ pageRows: 500, liveRows: 24 });
  Pages.insertPage(same, 0, bytesBody(20, 500, 1000));
  Pages.insertPage(same, 1, bytesBody(20, 500, 1000)); // one Claude chunk read page by page: one span, no gap
  assert.strictEqual(Pages.offsetOfPage(same, 1), Math.round(500 * 40 / 500));

  const tile = Pages.createModel({ pageRows: 500, liveRows: 24 });
  Pages.insertPage(tile, 0, bytesBody(200, 6000, 10000));
  Pages.insertPage(tile, 1, bytesBody(200, 2000, 6000)); // page 1 ends exactly where page 0 starts
  assert.strictEqual(Pages.offsetOfPage(tile, 1), Math.round(2000 * 400 / 8000));
});

// Estimate stability. With a uniform rows-per-byte density the total never moves by more
// than one page per landing (rounding aside), and it converges to the exact count at reachedStart.
test('over 300 random page sequences the total row count never grows by more than one page per landing, is 0-estimate at reachedStart, and lands on the exact total', () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    const rand = rng(seed);
    const density = 0.02 + rand() * 0.2; // rows per byte
    const pageCount = 3 + Math.floor(rand() * 25);
    const model = Pages.createModel({ pageRows: 40, liveRows: 24 });
    let end = 0;
    const sizes = [];
    for (let i = 0; i < pageCount; i += 1) { const rowsHere = 1 + Math.floor(rand() * 500); sizes.push(rowsHere); end += Math.round(rowsHere / density); }
    let bytesBelow = end; // page 0 is the newest: it ends at `end`
    let prevTotal = null;
    let exactRows = 0;
    for (let i = 0; i < pageCount; i += 1) {
      const rowsHere = sizes[i];
      const start = bytesBelow - Math.round(rowsHere / density);
      const last = i === pageCount - 1;
      Pages.insertPage(model, i, bytesBody(rowsHere, last ? 0 : start, bytesBelow, last ? { olderCursor: null, reachedStart: true } : {}));
      exactRows += rowsHere;
      bytesBelow = start;
      const total = Pages.totalRows(model, { separator: false });
      if (prevTotal !== null) assert.ok(total - prevTotal <= Math.max(rowsHere, 40) + 2, `seed ${seed} page ${i}: total ${prevTotal} -> ${total}`);
      prevTotal = total;
    }
    assert.strictEqual(model.reachedStart, true);
    assert.strictEqual(Pages.totalRows(model, { separator: false }), exactRows, `seed ${seed}: exact at reachedStart`);
  }
  // A VARYING density (zero-row pages included, ~30 %). Before the
  // freeze the growth bound holds; once the density is frozen no landing moves the total by more than
  // the page's own rows plus the bytes it consumed at that density; reachedStart is exact.
  for (let seed = 1; seed <= 300; seed += 1) {
    const rand = rng(seed * 104729);
    const pageCount = 3 + Math.floor(rand() * 25);
    const specs = [];
    for (let i = 0; i < pageCount; i += 1) {
      const draw = rand();
      const density = draw < 0.3 ? 0 : [0.00005, 0.0005, 0.005][Math.min(2, Math.floor((draw - 0.3) / 0.7 * 3))];
      if (density === 0) specs.push({ rows: 0, span: Math.round(1 + rand() * 500000) });
      else { const rows = 1 + Math.floor(rand() * 500); specs.push({ rows, span: Math.max(1, Math.round(rows / density)) }); }
    }
    const model = Pages.createModel({ pageRows: 40, liveRows: 24 });
    let bytesBelow = specs.reduce((a, x) => a + x.span, 0);
    let prevTotal = null;
    let exactRows = 0;
    for (let i = 0; i < pageCount; i += 1) {
      const { rows: rowsHere, span: spanHere } = specs[i];
      const start = bytesBelow - spanHere;
      const last = i === pageCount - 1;
      const frozenBefore = model.density !== null && model.density !== undefined;
      Pages.insertPage(model, i, bytesBody(rowsHere, last ? 0 : start, bytesBelow, last ? { olderCursor: null, reachedStart: true } : {}));
      exactRows += rowsHere;
      bytesBelow = start;
      const total = Pages.totalRows(model, { separator: false });
      if (prevTotal !== null && !last) {
        if (frozenBefore) assert.ok(Math.abs(total - prevTotal) <= rowsHere + Math.round(spanHere * model.density) + 2, `seed ${seed} page ${i}: frozen-density total ${prevTotal} -> ${total}`);
        // Before the freeze (a sample under one live screen) the estimate is today's running ratio, which a changing density can move by more than a page; the uniform-density loop above bounds that case.
      }
      prevTotal = total;
    }
    assert.strictEqual(model.reachedStart, true);
    assert.strictEqual(Pages.totalRows(model, { separator: false }), exactRows, `seed ${seed}: varying density, exact at reachedStart`);
  }
});

test('the rows-above estimate samples rows received, so the shown-counts cut leaves it unchanged', () => {
  const model = Pages.createModel({ pageRows: 500, liveRows: 40 });
  Pages.insertPage(model, 0, bytesBody(100, 10_000_000, 10_100_000));
  Pages.insertPage(model, 1, bytesBody(100, 9_900_000, 10_000_000));
  Pages.insertPage(model, 2, bytesBody(100, 9_800_000, 9_900_000));
  const est = () => Pages.totalRows(model) - [...model.rowCounts.values()].reduce((a, b) => a + b, 0);
  const before = est();
  Pages.setCut(model, { page: 2, row: 10 });
  assert.strictEqual(est(), before, 'the cut changed the rows-above estimate');
  assert.strictEqual(Pages.totalRows(model), before + 10);
});

// Fixture: 40 page landings walked in a long synthetic session (page index, rows received,
// sourcePosition start/end), in the shape the reader records.
const WALKED_LANDINGS = [
  { index: 0, rows: 111, start: 2523420259, end: 2523661317 },
  { index: 1, rows: 122, start: 2523154461, end: 2523374631 },
  { index: 2, rows: 101, start: 2522911357, end: 2523154461 },
  { index: 3, rows: 72, start: 2522672183, end: 2522879596 },
  { index: 4, rows: 63, start: 2522471726, end: 2522630213 },
  { index: 5, rows: 85, start: 2522237389, end: 2522372844 },
  { index: 6, rows: 54, start: 2521985277, end: 2522215720 },
  { index: 7, rows: 148, start: 2521712815, end: 2521964385 },
  { index: 8, rows: 101, start: 2521464877, end: 2521682518 },
  { index: 9, rows: 115, start: 2521183622, end: 2521440440 },
  { index: 10, rows: 128, start: 2520941953, end: 2521183622 },
  { index: 11, rows: 102, start: 2520661020, end: 2520914014 },
  { index: 12, rows: 112, start: 2520472007, end: 2520638186 },
  { index: 13, rows: 107, start: 2520201932, end: 2520444144 },
  { index: 14, rows: 74, start: 2520036325, end: 2520191535 },
  { index: 15, rows: 17, start: 2519741765, end: 2519746121 },
  { index: 16, rows: 95, start: 2519479349, end: 2519738420 },
  { index: 17, rows: 91, start: 2519222278, end: 2519478906 },
  { index: 18, rows: 85, start: 2518961749, end: 2519184330 },
  { index: 19, rows: 86, start: 2518738063, end: 2518953846 },
  { index: 20, rows: 102, start: 2518474308, end: 2518698425 },
  { index: 21, rows: 164, start: 2518216845, end: 2518453122 },
  { index: 22, rows: 79, start: 2517941248, end: 2518187165 },
  { index: 23, rows: 73, start: 2517706913, end: 2517941248 },
  { index: 24, rows: 17, start: 2517638785, end: 2517664575 },
  { index: 25, rows: 0, start: 2517578443, end: 2517611211 },
  { index: 26, rows: 0, start: 2517054155, end: 2517086923 },
  { index: 27, rows: 0, start: 2516529867, end: 2516562635 },
  { index: 28, rows: 0, start: 2516005579, end: 2516038347 },
  { index: 29, rows: 0, start: 2515481291, end: 2515514059 },
  { index: 30, rows: 0, start: 2514957003, end: 2514989771 },
  { index: 31, rows: 0, start: 2514432715, end: 2514465483 },
  { index: 32, rows: 18, start: 2513682502, end: 2513759004 },
  { index: 33, rows: 34, start: 2513497982, end: 2513646692 },
  { index: 34, rows: 41, start: 2513286692, end: 2513413977 },
  { index: 35, rows: 3, start: 2513117871, end: 2513118688 },
  { index: 36, rows: 26, start: 2512831627, end: 2512960840 },
  { index: 37, rows: 45, start: 2512592853, end: 2512831627 },
  { index: 38, rows: 18, start: 2512424493, end: 2512541322 },
  { index: 39, rows: 19, start: 2512208211, end: 2512240887 },
];

test('replaying the 40 walked landings (stream shifted so the estimate is under the clamp), the density is set at landing 0 and never changes, and the total moves by at most 345 rows per landing', () => {
  const SHIFT = WALKED_LANDINGS[39].start - 52_428_800; // the oldest walked page begins at 50 MiB: estimate < MAX_ESTIMATE_ROWS
  const model = Pages.createModel({ pageRows: 500, liveRows: 40 });
  let d0 = null;
  let prevTotal = null;
  for (const l of WALKED_LANDINGS) {
    Pages.insertPage(model, l.index, bytesBody(l.rows, l.start - SHIFT, l.end - SHIFT));
    const total = Pages.totalRows(model, { separator: false });
    if (l.index === 0) {
      assert.strictEqual(typeof model.density, 'number', 'density set at landing 0');
      assert.ok(model.density > 0);
      d0 = model.density;
    }
    // 345 is the measured maximum on this fixture (landing 32) with the density frozen at landing 0.
    if (prevTotal !== null) assert.ok(Math.abs(total - prevTotal) <= 345, `landing ${l.index}: total ${prevTotal} -> ${total}`);
    prevTotal = total;
  }
  assert.strictEqual(model.density, d0);
});

test('the density freezes on the first landing whose received rows reach one live screen, not before', () => {
  const model = Pages.createModel({ pageRows: 500, liveRows: 40 });
  Pages.insertPage(model, 0, bytesBody(10, 9000, 10000));
  Pages.offsetOfPage(model, 0); // the freeze happens in the estimate, which every render asks for
  assert.strictEqual(model.density, null);
  Pages.insertPage(model, 1, bytesBody(10, 8000, 9000));
  assert.strictEqual(Pages.offsetOfPage(model, 1), Math.round(8000 * 20 / 2000), 'before the freeze: the running ratio');
  assert.strictEqual(model.density, null);
  Pages.insertPage(model, 2, bytesBody(50, 7000, 8000));
  assert.strictEqual(Pages.offsetOfPage(model, 2), Math.round(7000 * 70 / 3000));
  assert.strictEqual(model.density, 70 / 3000);
  Pages.insertPage(model, 3, bytesBody(500, 6000, 7000)); // a far denser page does not move the frozen density
  assert.strictEqual(Pages.offsetOfPage(model, 3), Math.round(6000 * 70 / 3000));
  assert.strictEqual(model.density, 70 / 3000);
});

test('pagesForRows returns known pages and "virtual" pages above the oldest known one that intersect the window, ascending', () => {
  const model = Pages.createModel({ pageRows: 500, liveRows: 24 });
  Pages.insertPage(model, 0, bytesBody(100, 9000, 10000)); // est 900, page 0 = rows [900, 999]
  assert.deepStrictEqual(Pages.pagesForRows(model, 900, 950), [0]);
  assert.deepStrictEqual(Pages.pagesForRows(model, 790, 905), [0, 1, 2], 'virtual pages 1 ([800,899]) and 2 ([700,799]) above the oldest known page');
  assert.deepStrictEqual(Pages.pagesForRows(model, -50, 10), [9], 'the very top of the estimate is the ninth virtual page');
  assert.deepStrictEqual(Pages.pagesForRows(model, 5000, 6000), [], 'below everything: nothing');
  assert.deepStrictEqual(Pages.pagesForRows(Pages.createModel({ pageRows: 10 }), 0, 100), [], 'empty model');
  assert.deepStrictEqual(Pages.rangeOfPage(model, 1), { from: 800, to: 899 }, 'a virtual page has a range too');
  assert.strictEqual(Pages.rangeOfPage(model, -1), null);
});

// For random page sizes 1..500 and random scrollTop, the pages pagesForRows names cover the
// window ([top - 3 live, bottom + 1 live]) wherever the model has rows (known or estimated).
test('500 random models/scroll positions -- pagesForRows covers every row of the needed window that lies inside the model', () => {
  for (let seed = 1; seed <= 500; seed += 1) {
    const rand = rng(seed * 7919);
    const live = 10 + Math.floor(rand() * 60);
    const model = Pages.createModel({ pageRows: 1 + Math.floor(rand() * 500), liveRows: live });
    const n = 1 + Math.floor(rand() * 12);
    let end = 100000 + Math.floor(rand() * 1e6);
    for (let i = 0; i < n; i += 1) {
      const rowsHere = 1 + Math.floor(rand() * 500);
      const start = Math.max(0, end - rowsHere * 10);
      Pages.insertPage(model, i, bytesBody(rowsHere, start, end));
      end = start;
    }
    const total = Pages.totalRows(model, { separator: false });
    const row = Math.floor(rand() * (total + 200)) - 100;
    const top = row - 3 * live;
    const bottom = row + live + live;
    const named = Pages.pagesForRows(model, top, bottom);
    const covered = (r) => named.some((index) => { const rg = Pages.rangeOfPage(model, index); return rg && r >= rg.from && r <= rg.to; });
    const est = Pages.offsetOfPage(model, n - 1);
    for (let r = Math.max(0, top); r <= Math.min(total - 1, bottom); r += 1) {
      if (r < est || r < total) assert.ok(covered(r), `seed ${seed}: row ${r} of window [${top}, ${bottom}] uncovered by ${JSON.stringify(named)} (total ${total})`);
    }
  }
});

test('pageAtRow: the known page holding a row, the nearest one outside every page, null on an empty model', () => {
  const model = pagesOf(10, 3);
  const r1 = Pages.rangeOfPage(model, 1);
  assert.strictEqual(Pages.pageAtRow(model, r1.from + 3), 1);
  assert.strictEqual(Pages.pageAtRow(model, -40), 2, 'above everything -> the oldest known page');
  assert.strictEqual(Pages.pageAtRow(model, 1e6), 0, 'below everything -> the newest');
  assert.strictEqual(Pages.pageAtRow(Pages.createModel({ pageRows: 5 }), 0), null);
});

test('eviction by rows: 400 random models/windows -- every resident page intersecting the window survives, and at most 2 extra pages do', () => {
  for (let seed = 1; seed <= 400; seed += 1) {
    const rand = rng(seed * 104729);
    const model = Pages.createModel({ pageRows: 100, liveRows: 24 });
    const n = 2 + Math.floor(rand() * 15);
    for (let i = 0; i < n; i += 1) Pages.insertPage(model, i, { rows: new Array(1 + Math.floor(rand() * 200)).fill('r'), olderCursor: 'c' + i });
    const total = Pages.totalRows(model);
    const top = Math.floor(rand() * total);
    const bottom = top + 24;
    const live = Math.floor(rand() * 50);
    const before = Array.from(model.pages.keys());
    Pages.evict(model, { topRow: top, bottomRow: bottom, liveRows: live });
    const inWindow = before.filter((i) => { const rg = Pages.rangeOfPage(model, i); return rg.to >= top - live && rg.from <= bottom + live; });
    for (const i of inWindow) assert.ok(model.pages.has(i), `seed ${seed}: page ${i} intersects the window but was evicted`);
    assert.ok(model.pages.size <= inWindow.length + 2, `seed ${seed}: ${model.pages.size} resident for ${inWindow.length} intersecting`);
    assert.strictEqual(model.rowCounts.size, n, 'rowCounts are never evicted');
  }
});

test('a resumed model holding only page P > 0 lays the never-visited newer pages out as virtual pages of the mean size, so the spacer has room and the scheduler can walk to them', () => {
  const model = Pages.createModel({ pageRows: 50, liveRows: 24 });
  Pages.insertPage(model, 3, { rows: new Array(40).fill('r'), olderCursor: 'c4', newerCursor: 'n3' }); // no sourcePosition: est = pageRows
  assert.strictEqual(Pages.offsetOfPage(model, 3), 50, 'the estimate above');
  assert.deepStrictEqual(Pages.rangeOfPage(model, 2), { from: 90, to: 129 }, 'page 2: virtual, the mean page size (40)');
  assert.deepStrictEqual(Pages.rangeOfPage(model, 0), { from: 170, to: 209 });
  assert.strictEqual(Pages.totalRows(model, { separator: true }), 50 + 40 * 4 + 1);
  assert.deepStrictEqual(Pages.pagesForRows(model, 100, 140), [1, 2], 'the never-visited newer pages intersect a window like any other');
  assert.strictEqual(Pages.pageAtRow(model, 150), 3, 'pageAtRow only ever names a KNOWN page');
  Pages.insertPage(model, 2, { rows: new Array(60).fill('r'), olderCursor: 'c3', newerCursor: 'n2' });
  assert.deepStrictEqual(Pages.rangeOfPage(model, 2), { from: 90, to: 149 });
  assert.strictEqual(Pages.offsetOfPage(model, 3), 50, 'a newer landing never moves anything above it');
});

// The Claude lane's sourcePosition is chunk-granular: every page inside one 4 MiB chunk reports the
// whole chunk. sourcePosition.above then says exactly how many rows are still unread above the page,
// so a transcript inside ONE chunk has an EXACT total from page 0 on.
test('chunk-granular sourcePosition: rows still unread in the oldest chunk are exact (sourcePosition.above), identical byte ranges count once, and the total never moves across landings', () => {
  const model = Pages.createModel({ pageRows: 40, liveRows: 24 });
  const totalRowsInChunk = 1000;
  const page = (index) => {
    const from = totalRowsInChunk - (index + 1) * 40; // rows above this page inside the chunk
    return {
      rows: new Array(40).fill('r'), olderCursor: from > 0 ? 'c' + index : null, reachedStart: from === 0 ? true : undefined,
      items: [{ id: `abc123:0:${from}` }, { id: `abc123:0:${from + 1}` }],
      coverage: { sourcePosition: { kind: 'bytes', total: 99056, start: 0, end: 99056, above: from } },
    };
  };
  let previous = null;
  for (let i = 0; i < 25; i += 1) {
    Pages.insertPage(model, i, page(i));
    const total = Pages.totalRows(model);
    if (previous !== null) assert.strictEqual(total, previous, `page ${i}: the total is exact (${totalRowsInChunk}) from the first landing`);
    previous = total;
  }
  assert.strictEqual(previous, 1000);
  assert.strictEqual(model.reachedStart, true);
});

// Item ids are opaque: `above` comes from sourcePosition only, never from parsing an id.
test('insertPage: `above` is sourcePosition.above when it is a non-negative integer; ids are never parsed (a parseable id is ignored, a Codex-shaped id with a huge trailing number gives nothing)', () => {
  const at = (sourcePosition, items) => {
    const model = Pages.createModel({ pageRows: 40, liveRows: 24 });
    Pages.insertPage(model, 0, { rows: new Array(3).fill('r'), olderCursor: 'c', items, coverage: { sourcePosition: { kind: 'bytes', total: 1e6, start: 4096, end: 8192, ...sourcePosition } } });
    return model;
  };
  assert.strictEqual(at({ above: 17 }).above.get(0), 17);
  assert.strictEqual(at({ above: 0 }).above.get(0), 0);
  // An id that LOOKS like `<path>:<chunkStart>:<rowInChunk>` and names the page's start is ignored without `above`.
  assert.strictEqual(at({}, [{ id: 'abc123:4096:12' }]).above.has(0), false);
  assert.strictEqual(at({ above: 5 }, [{ id: 'abc123:4096:12' }]).above.get(0), 5, 'the field wins over the id');
  // The Codex raw lane's ids end in `unitStart:ordinal` (a byte offset): never read as a row count.
  const codex = at({}, [{ id: 'digest:0:4096:1190729' }]);
  assert.strictEqual(codex.above.has(0), false);
  assert.strictEqual(Pages.totalRows(codex) < 250000, true, 'the estimate does not reach the clamp');
  for (const bad of [-1, 1.5, '3', null, NaN, Infinity]) assert.strictEqual(at({ above: bad }).above.has(0), false, `above ${String(bad)} is not trusted`);
  // A re-landing of the page without `above` drops the old value.
  const model = at({ above: 9 });
  Pages.insertPage(model, 0, { rows: ['r'], olderCursor: 'c', coverage: { sourcePosition: { kind: 'bytes', total: 1e6, start: 4096, end: 8192 } } });
  assert.strictEqual(model.above.has(0), false);
});

// Per-page prompt marks and leads, kept for every page ever inserted, and the document-row lookup built on them.
const markPage = (n, prompts, leadPrompt, leadPromptState, extra) => ({ rows: new Array(n).fill('r'), olderCursor: 'c', prompts, leadPrompt, leadPromptState, ...extra });

test('insertPage stores marks and leads, they survive evict, malformed marks are dropped, absent fields give marks [] and an unknown lead', () => {
  const model = Pages.createModel({ pageRows: 10, liveRows: 5 });
  Pages.insertPage(model, 0, markPage(10, [
    { row: 7, text: 'late' }, { row: 2, text: 'early' }, { row: 10, text: 'past the end' }, { row: -1, text: 'neg' }, { row: 1.5, text: 'frac' },
    { row: '3', text: 'string row' }, { row: 4, text: '' }, { row: 5, text: 9 }, null, 'x', { row: 6 },
  ], { text: 'lead', rowsAbove: 4 }, 'found'));
  assert.deepStrictEqual(model.marks.get(0), [{ row: 2, text: 'early' }, { row: 7, text: 'late' }], 'valid marks only, sorted by row');
  assert.deepStrictEqual(model.leads.get(0), { state: 'found', text: 'lead', rowsAbove: 4 });
  Pages.insertPage(model, 1, { rows: ['a', 'b'] });
  assert.deepStrictEqual(model.marks.get(1), []);
  assert.deepStrictEqual(model.leads.get(1), { state: 'unknown', text: null, rowsAbove: null });
  Pages.insertPage(model, 2, markPage(3, [], { text: 'x', rowsAbove: 1 }, 'bogus'));
  assert.deepStrictEqual(model.leads.get(2), { state: 'unknown', text: null, rowsAbove: null }, 'an unrecognised state is unknown');
  Pages.insertPage(model, 3, markPage(3, [], null, 'found'));
  assert.deepStrictEqual(model.leads.get(3), { state: 'unknown', text: null, rowsAbove: null }, 'found without text is unknown');
  Pages.insertPage(model, 4, markPage(3, [], { text: 'y', rowsAbove: -2 }, 'found'));
  assert.deepStrictEqual(model.leads.get(4), { state: 'found', text: 'y', rowsAbove: null }, 'a bad rowsAbove is null');
  Pages.insertPage(model, 5, markPage(3, [], null, 'none'));
  assert.deepStrictEqual(model.leads.get(5), { state: 'none', text: null, rowsAbove: null });
  Pages.evict(model, { topRow: 0, bottomRow: 1, liveRows: 0 });
  assert.strictEqual(model.pages.has(5) && model.pages.has(0) && model.pages.has(3), false, 'something was evicted');
  for (const i of [0, 1, 2, 3, 4, 5]) assert.ok(model.marks.has(i) && model.leads.has(i), `page ${i} keeps its marks and lead after evict`);
});

test('promptAtOrAbove: nearest mark in the page, else the lead (row from rowsAbove or null), a cut hides marks, never-fetched rows are unknown, rows at or below the divider use the newest shown row', () => {
  const model = Pages.createModel({ pageRows: 10, liveRows: 5 });
  Pages.insertPage(model, 1, markPage(10, [{ row: 3, text: 'old3' }], { text: 'older lead', rowsAbove: 6 }, 'found', { olderCursor: null, reachedStart: true }));
  Pages.insertPage(model, 0, markPage(10, [{ row: 2, text: 'p2' }, { row: 8, text: 'p8' }], { text: 'mid lead', rowsAbove: null }, 'found', { olderCursor: 'c1' }));
  // layout: page1 = rows [0,9], page0 = [10,19], divider row 20.
  assert.strictEqual(Pages.dividerRow(model), 20);
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 19), { kind: 'found', row: 18, text: 'p8' });
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 18), { kind: 'found', row: 18, text: 'p8' }, 'a mark at the row itself counts');
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 17), { kind: 'found', row: 12, text: 'p2' });
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 11), { kind: 'found', row: null, text: 'mid lead' }, 'before the first mark: the lead; rowsAbove null gives a null row');
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 9), { kind: 'found', row: 3, text: 'old3' });
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 2), { kind: 'found', row: 0 - 6, text: 'older lead' }, 'the lead row is page.from - rowsAbove');
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 20), { kind: 'found', row: 18, text: 'p8' }, 'the divider row starts from the newest shown row');
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 500), { kind: 'found', row: 18, text: 'p8' });
  // a cut hides page 0 from row 5 on: the mark at row 8 no longer counts, and the newest shown row is page 0's row 4.
  Pages.setCut(model, { page: 0, row: 5 });
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 500), { kind: 'found', row: 12, text: 'p2' });
  Pages.setCut(model, { page: 0, row: 2 });
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 500), { kind: 'found', row: null, text: 'mid lead' }, 'the mark at row 2 is hidden too');
  Pages.setCut(model, null);
  // none / unknown leads
  const noneModel = Pages.createModel({ pageRows: 10, liveRows: 5 });
  Pages.insertPage(noneModel, 0, markPage(10, [{ row: 5, text: 'only' }], null, 'none', { olderCursor: null, reachedStart: true }));
  assert.deepStrictEqual(Pages.promptAtOrAbove(noneModel, 4), { kind: 'none' });
  assert.deepStrictEqual(Pages.promptAtOrAbove(noneModel, 5), { kind: 'found', row: 5, text: 'only' });
  const unk = Pages.createModel({ pageRows: 10, liveRows: 5 });
  Pages.insertPage(unk, 0, { rows: new Array(10).fill('r'), olderCursor: null, reachedStart: true });
  assert.deepStrictEqual(Pages.promptAtOrAbove(unk, 3), { kind: 'unknown' });
  assert.deepStrictEqual(Pages.promptAtOrAbove(Pages.createModel({ pageRows: 10, liveRows: 5 }), 3), { kind: 'unknown' }, 'an empty model knows nothing');
});

test('promptAtOrAbove: a row in the estimated never-fetched region, or in a page index that was never inserted, is unknown', () => {
  const model = Pages.createModel({ pageRows: 10, liveRows: 5 });
  // page 0 only, with older history unread: the estimate region sits above it.
  Pages.insertPage(model, 0, markPage(10, [{ row: 0, text: 'p0' }], { text: 'lead', rowsAbove: 3 }, 'found', { olderCursor: 'c1', coverage: { sourcePosition: { kind: 'bytes', total: 5000, start: 4000, end: 5000 } } }));
  const range = Pages.rangeOfPage(model, 0);
  assert.ok(range.from > 0, 'there is an estimated region above page 0');
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, range.from - 1), { kind: 'unknown' });
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, 0), { kind: 'unknown' });
  assert.deepStrictEqual(Pages.promptAtOrAbove(model, range.from), { kind: 'found', row: range.from, text: 'p0' });
  // a gap: page 2 landed (resumed reader) but page 1 never did.
  const gap = Pages.createModel({ pageRows: 10, liveRows: 5 });
  Pages.insertPage(gap, 2, markPage(10, [{ row: 1, text: 'g2' }], null, 'none', { olderCursor: null, reachedStart: true }));
  Pages.insertPage(gap, 0, markPage(10, [{ row: 1, text: 'g0' }], null, 'unknown'));
  const r1 = Pages.rangeOfPage(gap, 1);
  assert.ok(r1, 'page 1 is a virtual page between the two');
  assert.deepStrictEqual(Pages.promptAtOrAbove(gap, r1.from + 2), { kind: 'unknown' }, 'a never-inserted page is unknown');
});

// The continuous reader's pinned prompt header (public/js/history-prompt-header.js). Pure walk (classifyRow /
// governing / shouldShow), the one DOM element (a small fake DOM below), the click jump, and a seeded meta-test that compares the header's answer with a
// brute-force oracle over the whole document.
const Header = require('../public/js/history-prompt-header.js');
const Scroller = require('../public/js/history-scroller.js');
const Painted = require('../public/js/history-painted-rows.js');
const PromptAnchorCore = require('../public/js/prompt-anchor-core.js');

// The REAL recognizer functions, lifted from the classic script that defines them (runtime-13.js), so a change to them is seen here.
const runtime13 = fs.readFileSync(path.join(__dirname, '../public/js/terminal/runtime-13.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '../public/js/terminal/runtime-13-b.js'), 'utf8');
function lift(name) {
  const m = runtime13.match(new RegExp('^function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?^\\}\\n', 'm'));
  assert.ok(m, name + ' is still defined in runtime-13.js');
  return m[0];
}
const recognizers = vm.runInNewContext(
  ['_isTerminalPromptLine', '_terminalPromptMarkerRequiresNeedle', '_terminalPromptLineMatchesPreview'].map(lift).join('\n')
  + '\n({ isPromptLine: _isTerminalPromptLine, requiresNeedle: _terminalPromptMarkerRequiresNeedle, matchesPreview: _terminalPromptLineMatchesPreview })',
  { window: { PromptAnchorCore } },
);

const classifyWith = (agentType, previews) => (text) => Header.classifyRow(text, { agentType, previews, ...recognizers });

// ---- classifyRow ----

test('classifyRow: a gated "> " row with no matching preview is plain; a matching preview names it; empty previews never match', () => {
  assert.deepStrictEqual(classifyWith('claude', [])('> list the files in the repo'), { kind: 'plain' });
  assert.deepStrictEqual(classifyWith('claude', ['', '   '])('> list the files in the repo'), { kind: 'plain' }, 'empty and blank previews never match');
  assert.deepStrictEqual(classifyWith('claude', ['something else entirely'])('> list the files in the repo'), { kind: 'plain' });
  assert.deepStrictEqual(classifyWith('claude', ['older one', 'list the files'])('> list the files in the repo'), { kind: 'prompt', text: 'list the files' });
  assert.deepStrictEqual(classifyWith('claude', ['fix the build'])('\x1b[1m> fix the build\x1b[0m'), { kind: 'prompt', text: 'fix the build' }, 'ANSI is stripped before matching');
});

test('classifyRow: ungated rows are prompts by themselves (Claude glyph, Codex glyph), the newest matching preview wins, else the row text without its glyph', () => {
  assert.deepStrictEqual(classifyWith('claude', [])('❯ run the tests please'), { kind: 'prompt', text: 'run the tests please' });
  assert.deepStrictEqual(classifyWith('codex', [])('› run the tests please'), { kind: 'prompt', text: 'run the tests please' });
  assert.deepStrictEqual(classifyWith('codex', ['run the tests', 'deploy to production'])('› run the tests please'), { kind: 'prompt', text: 'run the tests' }, 'only a preview that matches the row counts');
  assert.deepStrictEqual(classifyWith('claude', ['please', 'run the tests please'])('❯ run the tests please'), { kind: 'prompt', text: 'run the tests please' }, 'the newest preview that matches');
  assert.deepStrictEqual(classifyWith('claude', [])('plain output line'), { kind: 'plain' });
  assert.deepStrictEqual(classifyWith('claude', [])('❯'), { kind: 'plain' });
  assert.deepStrictEqual(classifyWith('claude', () => ['lazy preview'])('> lazy preview'), { kind: 'prompt', text: 'lazy preview' }, 'previews may be a function');
});

// An empty needle matches NOTHING.
test('a bare slash-command preview cleans to an empty needle and matches no row; the row still labels itself by its own text', () => {
  // The recognizer lifted from runtime-13.js:542 -- promptNeedle('/compact') strips the leading /\S+ so `cleaned` is ''.
  assert.strictEqual(PromptAnchorCore.promptNeedle('/compact').cleaned, '');
  assert.strictEqual(recognizers.matchesPreview('❯ x', '/compact'), false, 'an empty needle never matches a prompt row');
  assert.strictEqual(recognizers.matchesPreview('❯ /compact', '/compact'), false, 'not even a /compact row "matches" a bare command preview');
  // PromptAnchorCore.markerMatchesPreview already returns false for this needle (prompt-anchor-core.js:35). It is not exported, so the
  // shared rule is asserted through promptNeedle itself: the same '' needle is what made the two matchers disagree.
  assert.strictEqual(PromptAnchorCore.promptNeedle('   ').cleaned, '', 'a blank preview is the same empty needle');
  assert.strictEqual(recognizers.matchesPreview('❯ x', '   '), false, 'a blank preview never matches either');
  assert.strictEqual(recognizers.matchesPreview('\x1b[38;5;246m❯ \x1b[0mRebuild the index.', 'Rebuild the index.'), true, 'a non-empty needle still matches');
});

test('a "/compact" preview newer than the row no longer hijacks the row -- it keeps its own prompt text', () => {
  // The reported incident: newest preview is a bare command, the row is a different prompt. On the unmodified code the empty needle matched
  // every row and this returned text '/compact'.
  const got = Header.classifyRow('\x1b[38;5;246m❯ \x1b[0mRebuild the index. You can move the grouping step above the cache.', {
    agentType: 'claude', previews: ['older prompt text here', '/compact'], ...recognizers,
  });
  assert.deepStrictEqual(got, { kind: 'prompt', text: 'Rebuild the index. You can move the grouping step above the cache.' });
  // the OWNER of the bare /compact command still names itself (its decision row: the row's own text is the fallback, never filtered)
  assert.deepStrictEqual(classifyWith('claude', ['older prompt text here', '/compact'])('❯ /compact'), { kind: 'prompt', text: '/compact' });
});

// ---- governing ----

const noTranscript = () => ({ kind: 'unknown' });
const plainRows = (n) => new Array(n).fill({ kind: 'plain' });

test('governing: a live prompt above U beats painted and transcript; painted beats transcript; unknown on the walk is null', () => {
  let transcriptCalls = 0;
  const transcript = (row) => { transcriptCalls += 1; return { kind: 'found', row: 3, text: 'transcript ' + row }; };
  const base = { U: 52, liveFrom: 50, liveRows: [{ kind: 'plain' }, { kind: 'prompt', text: 'live one' }, { kind: 'plain' }, { kind: 'plain' }], paintedFrom: 40, paintedCount: 8, paintedRow: () => ({ kind: 'prompt', text: 'painted' }), transcript, dividerRow: 39 };
  assert.deepStrictEqual(Header.governing(base), { row: 51, text: 'live one' });
  assert.strictEqual(transcriptCalls, 0, 'the transcript is not consulted when a live row answers');
  assert.deepStrictEqual(Header.governing({ ...base, U: 50 }), { row: 47, text: 'painted' }, 'U on the first live row: live rows above U do not exist, the painted region answers');
  assert.deepStrictEqual(Header.governing({ ...base, U: 44, liveRows: plainRows(4), paintedRow: (o) => (o === 2 ? { kind: 'prompt', text: 'p@2' } : { kind: 'plain' }) }), { row: 42, text: 'p@2' });
  assert.deepStrictEqual(Header.governing({ ...base, U: 44, paintedRow: (o) => (o === 1 ? { kind: 'unknown' } : o === 0 ? { kind: 'prompt', text: 'beyond' } : { kind: 'plain' }) }), null, 'an unknown painted row before the nearest prompt hides the header');
  assert.deepStrictEqual(Header.governing({ ...base, U: 44, paintedRow: (o) => (o === 3 ? { kind: 'prompt', text: 'near' } : o === 0 ? { kind: 'unknown' } : { kind: 'plain' }) }), { row: 43, text: 'near' }, 'an unknown row ABOVE the nearest prompt is never reached');
  assert.deepStrictEqual(Header.governing({ ...base, U: 53, liveRows: [{ kind: 'unknown' }, { kind: 'plain' }, { kind: 'plain' }, { kind: 'plain' }] }), null, 'an unknown live row');
});

test('governing: the walk starts at the last live / painted row when U is past it, and falls through to the transcript at dividerRow - 1', () => {
  const seen = [];
  const transcript = (row) => { seen.push(row); return row === 38 ? { kind: 'found', row: null, text: 'lead' } : { kind: 'none' }; };
  const input = { U: 90, liveFrom: 50, liveRows: plainRows(3), paintedFrom: 40, paintedCount: 8, paintedRow: () => ({ kind: 'plain' }), transcript, dividerRow: 39 };
  assert.deepStrictEqual(Header.governing(input), { row: null, text: 'lead' });
  assert.deepStrictEqual(seen, [38]);
  assert.strictEqual(Header.governing({ ...input, U: 20, liveRows: plainRows(3), paintedCount: 0 }), null, 'transcript none');
  assert.strictEqual(Header.governing({ ...input, U: 20, transcript: noTranscript }), null, 'transcript unknown');
  assert.deepStrictEqual(seen.slice(1), [20], 'U inside the transcript asks the transcript for U itself');
});

// The walk never crosses an unproven boundary.
test('a painted break between U and the nearest painted prompt hides the header', () => {
  // offsets 0..5: prompt 'A' at 0, plain at 1, a break at 2, plain at 3..5; U = offset 5.
  const rows = [{ kind: 'prompt', text: 'A' }, { kind: 'plain' }, { kind: 'break' }, { kind: 'plain' }, { kind: 'plain' }, { kind: 'plain' }];
  let transcriptCalls = 0;
  const input = {
    U: 5, liveFrom: 99, liveRows: [], paintedFrom: 0, paintedCount: rows.length,
    paintedRow: (off) => rows[off],
    transcript: () => { transcriptCalls += 1; return { kind: 'found', row: 3, text: 'T' }; },
    dividerRow: 0,
  };
  assert.strictEqual(Header.governing(input), null, 'the break at offset 2 is an unproven boundary, not a plain row');
  assert.strictEqual(transcriptCalls, 0, 'a break hides the header outright; the transcript is never asked across it');
  // a prompt BELOW the break still answers (the walk stops at the first boundary AT OR ABOVE the prompt, never past it)
  assert.deepStrictEqual(Header.governing({ ...input, paintedRow: (off) => (off === 4 ? { kind: 'prompt', text: 'below' } : rows[off]) }), { row: 4, text: 'below' });
  // with no break on the way the same walk reaches prompt 'A'
  assert.deepStrictEqual(Header.governing({ ...input, paintedRow: (off) => (off === 2 ? { kind: 'plain' } : rows[off]) }), { row: 0, text: 'A' });
});

test('reaching painted offset 0 with no prompt consults the transcript only when the cut is proven', () => {
  const transcript = () => ({ kind: 'found', row: 1, text: 'transcript lead' });
  // painted region = document rows 5..9 (offsets 0..4); U = 9 is the last painted row.
  const base = {
    U: 9, liveFrom: 99, liveRows: [], paintedFrom: 5, paintedCount: 5,
    paintedRow: () => ({ kind: 'plain' }), transcript, dividerRow: 0,
  };
  assert.strictEqual(Header.governing({ ...base, cutProven: false }), null, 'an unproven cut: the header may not cross from painted rows into the transcript');
  assert.deepStrictEqual(Header.governing({ ...base, cutProven: true }), { row: 1, text: 'transcript lead' }, 'a proven cut: the transcript answer is today\'s');
  assert.deepStrictEqual(Header.governing(base), { row: 1, text: 'transcript lead' }, 'cutProven undefined (a legacy caller) is unchanged');
  // an unproven cut only matters when the walk actually crossed the painted region
  assert.deepStrictEqual(Header.governing({ ...base, paintedCount: 0, cutProven: false }), { row: 1, text: 'transcript lead' }, 'no painted region: the flag is inert');
  assert.deepStrictEqual(Header.governing({ ...base, U: 4, cutProven: false }), { row: 1, text: 'transcript lead' }, 'U above the painted region: the painted walk is never entered');
  assert.deepStrictEqual(Header.governing({ ...base, paintedRow: (off) => (off === 3 ? { kind: 'prompt', text: 'in painted' } : { kind: 'plain' }), cutProven: false }), { row: 8, text: 'in painted' }, 'a prompt inside the painted region answers under an unproven cut');
});

// ---- shouldShow ----

test('shouldShow: false when not mounted, not visible, narrower than 16 columns, no governing prompt, or the prompt is the first row under the header', () => {
  const ok = { mounted: true, visible: true, cols: 80, U: 10, gov: { row: 9, text: 'x' } };
  assert.strictEqual(Header.shouldShow(ok), true);
  assert.strictEqual(Header.shouldShow({ ...ok, gov: { row: null, text: 'x' } }), true, 'a prompt above the loaded history still shows');
  assert.strictEqual(Header.shouldShow({ ...ok, mounted: false }), false);
  assert.strictEqual(Header.shouldShow({ ...ok, visible: false }), false);
  assert.strictEqual(Header.shouldShow({ ...ok, cols: 15 }), false);
  assert.strictEqual(Header.shouldShow({ ...ok, cols: 16 }), true);
  assert.strictEqual(Header.shouldShow({ ...ok, gov: null }), false);
  assert.strictEqual(Header.shouldShow({ ...ok, gov: { row: 10, text: 'x' } }), false);
});

// ---- the DOM ----

class FakeElement {
  constructor(doc, tag) {
    this.ownerDocument = doc; this.tagName = tag; this.children = []; this.parentNode = null; this.attrs = {};
    this.style = { props: {}, setProperty(k, v) { this.props[k] = v; }, removeProperty(k) { delete this.props[k]; } };
    this.classes = new Set(); this.listeners = {}; this.hidden = false; this.textContent = ''; this.title = ''; this.className = '';
    const self = this;
    this.classList = { add: (n) => self.classes.add(n), remove: (n) => self.classes.delete(n), contains: (n) => self.classes.has(n) || String(self.className).split(/\s+/).includes(n) };
  }
  get isConnected() { return this.parentNode === null ? this.isRoot === true : this.parentNode.isConnected; }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) { this.children = this.children.filter((x) => x !== child); child.parentNode = null; return child; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== fn); }
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20 }; }
  fire(type, event) { for (const fn of this.listeners[type] || []) fn(event); }
}
const fakeDoc = { createElement: (tag) => new FakeElement(fakeDoc, tag) };

const RH = 20;
const SID = 'ph-session';

// A small document: transcript page 0 = rows [0, 9] (prompt "first ask" at row 2, "second ask" at row 6), the divider at row 10,
// painted region rows 11..13 (stored indexes 0..2), the live screen from row 14 (spacer 14 rows tall).
function makeReader({ paintedRows = ['plain a', 'plain b', 'plain c'], live = ['out 0', 'out 1', 'out 2', 'out 3'], scrollTop = 5 * RH, active = true, cols = 80, agentType = 'claude', previews = [], pageMarks } = {}) {
  const container = new FakeElement(fakeDoc, 'div');
  container.isRoot = true;
  container.classes.add('active');
  const model = Pages.createModel({ pageRows: 10, liveRows: live.length });
  Pages.insertPage(model, 0, {
    rows: new Array(10).fill('t'), olderCursor: null, reachedStart: true,
    prompts: pageMarks || [{ row: 2, text: 'first ask' }, { row: 6, text: 'second ask' }], leadPrompt: null, leadPromptState: 'none',
  });
  model.painted = { epoch: 'e1', join: 0, top: paintedRows.length, pinned: 0, revision: 1, breaks: [] };
  Painted.noteFrame({ id: SID }, { epoch: 'e1', top: paintedRows.length, pinned: 0, floor: 0, revision: 1, breaks: [], from: 0, rows: paintedRows });
  const rows = live.slice();
  const c = {
    sessionId: SID, active, _hs: {}, _liveLines: rows, rowHeight: RH, termCols: cols, _transcriptModel: model,
    scrollEl: { scrollTop },
    spacerEl: { style: { height: (Pages.dividerRow(model) + 1 + paintedRows.length) * RH + 'px' } },
    getLive: () => ({
      container,
      term: { rows: rows.length, options: { fontSize: 13 }, get buffer() { throw new Error('the header must read live rows through HistoryAppSeam.currentLiveLines, never term.buffer'); } },
    }),
  };
  return { c, container, model, rows, previews, agentType };
}

let frames = [];
let seamReads = 0;
const saved = {};
test.before(() => {
  for (const k of ['requestAnimationFrame', 'TerminalHistoryViewport', 'HistoryPromptHeader', 'HistoryAppSeam']) saved[k] = globalThis[k];
  globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  globalThis.HistoryAppSeam = { currentLiveLines: (c) => { seamReads += 1; return c._liveLines; } }; // the reader's sanctioned live-row reader (pinned rows already dropped)
});
test.after(() => {
  for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k]; }
  Painted.drop(SID);
});

function mountHeader(reader) {
  frames = [];
  globalThis.TerminalHistoryViewport = { get: (id) => (id === SID ? reader.c : null) };
  Header.configure({ ...recognizers, previewsFor: () => reader.previews, agentTypeFor: () => reader.agentType });
}
function flush() { const run = frames; frames = []; run.forEach((fn) => fn()); }
const headerOf = (container) => container.children.filter((x) => String(x.className).split(/\s+/).includes('ctm-reader-prompt-header'));

test('update: mounts exactly one aria-hidden, untabbable header; the prompt text is inert; later updates reuse the element; unmount removes it and the container class', () => {
  const r = makeReader({ scrollTop: 8 * RH }); // U = 9: row 6 ("second ask") governs
  mountHeader(r);
  Header.update(SID); Header.update(SID);
  assert.strictEqual(frames.length, 1, 'two updates in a frame make one computation');
  flush();
  const [el, ...rest] = headerOf(r.container);
  assert.ok(el && rest.length === 0, 'exactly one header');
  assert.strictEqual(el.attrs['aria-hidden'], 'true');
  assert.strictEqual('tabindex' in el.attrs, false);
  assert.strictEqual(el.hidden, false);
  assert.strictEqual(el.firstChild.textContent, '❯');
  assert.strictEqual(el.lastChild.textContent, 'second ask');
  assert.strictEqual(el.title, 'second ask');
  assert.strictEqual(el.style.height, RH + 'px');
  assert.strictEqual(el.style.lineHeight, RH + 'px');
  assert.ok(r.container.classes.has('ctm-reader-prompt-header-on'));
  assert.strictEqual(r.container.style.props['--ctm-reader-prompt-header-h'], RH + 'px');

  // an injection-shaped prompt is text, never markup
  r.model.marks.set(0, [{ row: 6, text: '<img src=x onerror=1>' }]);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container)[0], el, 'the element is reused');
  assert.strictEqual(el.lastChild.textContent, '<img src=x onerror=1>');
  assert.strictEqual(el.lastChild.children.length, 0, 'no element is created from prompt text');
  assert.strictEqual(el.children.length, 2);

  // codex glyph
  r.agentType = 'codex';
  Header.update(SID); flush();
  assert.strictEqual(el.firstChild.textContent, '›');
  r.agentType = 'zsh';
  Header.update(SID); flush();
  assert.strictEqual(el.firstChild.textContent, '>');

  Header.unmount(r.c);
  assert.strictEqual(headerOf(r.container).length, 0);
  assert.strictEqual(r.container.classes.has('ctm-reader-prompt-header-on'), false);
  assert.strictEqual(r.c._promptHeaderPainted, null);
});

test('update: hidden when the prompt is the first row under the header, when unmounted, when the tab is hidden, or when the grid is narrow; shown again after', () => {
  const r = makeReader({ scrollTop: 5 * RH }); // U = 6 = the row of "second ask"
  mountHeader(r);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container).length, 0, 'nothing is created for a hidden header');
  r.c.scrollEl.scrollTop = 7 * RH; // U = 8
  Header.update(SID); flush();
  const el = headerOf(r.container)[0];
  assert.ok(el && !el.hidden);
  assert.strictEqual(el.lastChild.textContent, 'second ask');
  r.c.scrollEl.scrollTop = 5 * RH; // U = 6 again: hidden, not removed
  Header.update(SID); flush();
  assert.strictEqual(el.hidden, true);
  assert.strictEqual(r.container.classes.has('ctm-reader-prompt-header-on'), false);
  r.c.scrollEl.scrollTop = 8 * RH;
  r.container.classes.delete('active'); // setPaneVisible(container, false)
  Header.update(SID); flush();
  assert.strictEqual(el.hidden, true, 'a hidden tab shows nothing');
  r.container.classes.add('active');
  r.c.termCols = 15;
  Header.update(SID); flush();
  assert.strictEqual(el.hidden, true, 'narrower than 16 columns');
  r.c.termCols = 80;
  r.c._hs = null; // the reader is closed
  Header.update(SID); flush();
  assert.strictEqual(el.hidden, true);
  r.c._hs = {};
  Header.update(SID); flush();
  assert.strictEqual(el.hidden, false);
});

test('update: painted and live rows are classified by the recognizer; a painted row missing from the store hides the header; a live prompt row answers for U below it', () => {
  // painted row 1 is a Claude prompt row (ungated glyph), the transcript has its own prompts above.
  const r = makeReader({ paintedRows: ['out', '\x1b[1m❯ repaint the widget\x1b[0m', 'out'], scrollTop: 12 * RH }); // U = 13 (the last painted row)
  mountHeader(r);
  Header.update(SID); flush();
  let el = headerOf(r.container)[0];
  assert.strictEqual(el.lastChild.textContent, 'repaint the widget');
  assert.strictEqual(r.c._promptHeaderPainted.get(1).kind, 'prompt', 'the painted classification is cached by painted index');

  // a gated "> " painted row is plain until a preview matches it (and the miss is not cached)
  const g = makeReader({ paintedRows: ['out', '> gated ask here', 'out'], scrollTop: 12 * RH });
  mountHeader(g);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(g.container)[0].lastChild.textContent, 'second ask', 'no preview: the transcript prompt governs');
  g.previews = ['gated ask here'];
  Header.update(SID); flush();
  assert.strictEqual(headerOf(g.container)[0].lastChild.textContent, 'gated ask here', 'a preview that arrives later is picked up');

  // a painted row not in the store: unknown -> hidden
  Painted.drop(SID);
  const h = makeReader({ paintedRows: ['out', 'out', 'out'], scrollTop: 12 * RH });
  mountHeader(h);
  Painted.drop(SID); // the store no longer holds the rows the model says exist
  Header.update(SID); flush();
  assert.strictEqual(headerOf(h.container).length, 0, 'unknown painted rows: the header does not guess');

  // live rows: U inside the live screen, a prompt row above it on the live screen
  const l = makeReader({ live: ['\x1b[0m out', '\x1b[1m\x1b[38;5;75m\u276f Question\x1b[0m', '\x1b[2m out\x1b[0m', 'out'], scrollTop: 16 * RH }); // U = 17; liveFrom = 14 -> live row 1 = document row 15
  mountHeader(l);
  seamReads = 0;
  Header.update(SID); flush();
  assert.strictEqual(seamReads, 1, 'the live screen is read through HistoryAppSeam.currentLiveLines (term.buffer throws if touched)');
  assert.strictEqual(headerOf(l.container)[0].lastChild.textContent, 'Question');
  assert.strictEqual(l.c._promptHeaderGov.row, 15);
  // the live screen is only walked when U is on it
  seamReads = 0;
  l.c.scrollEl.scrollTop = 8 * RH;
  Header.update(SID); flush();
  assert.strictEqual(seamReads, 0, 'U inside the transcript never reads the live screen');
});

test('update: a painted-state revision drops the cached painted classifications', () => {
  const r = makeReader({ paintedRows: ['out', '❯ first text', 'out'], scrollTop: 12 * RH });
  mountHeader(r);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container)[0].lastChild.textContent, 'first text');
  Painted.noteFrame({ id: SID }, { epoch: 'e1', top: 3, pinned: 0, floor: 0, revision: 2, breaks: [], revisedFrom: 1, from: 1, rows: ['❯ revised text', 'out'] });
  r.model.painted = { ...r.model.painted, revision: 2 };
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container)[0].lastChild.textContent, 'revised text');
  Painted.drop(SID);
});

test('a changed preview list re-classifies a cached painted row (the cache key carries the preview signature)', () => {
  // The painted row is a gated "> " row: with a matching preview it is a prompt; with a list that does not contain it, it is plain and the
  // transcript prompt governs. The painted state (epoch/revision) never changes across this test -- only the preview list does.
  const r = makeReader({ paintedRows: ['out', '> fix the build', 'out'], scrollTop: 12 * RH, previews: ['fix the build'] });
  mountHeader(r);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container)[0].lastChild.textContent, 'fix the build');
  assert.strictEqual(r.c._promptHeaderPainted.get(1).kind, 'prompt', 'the prompt label was cached');
  assert.ok(r.c._promptHeaderPaintedKey.endsWith(':1:fix the build'), 'the cache key ends with the preview signature');

  // the preview list changes length and loses the match: the cached label must be recomputed. Pre-fix the key was `epoch:revision`, so the
  // stale 'prompt' label stayed and the header kept reading "fix the build".
  r.previews = ['something else', 'deploy to production'];
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container)[0].lastChild.textContent, 'second ask', 'a longer, non-matching preview list re-classifies the row as plain');
  assert.strictEqual(r.c._promptHeaderPainted.get(1), undefined, 'the stale prompt label is gone');
  assert.ok(r.c._promptHeaderPaintedKey.endsWith(':2:deploy to production'), 'the cache key ends with the new preview signature');

  // a same-length list with a different last entry also re-classifies
  r.previews = ['something else', 'still nothing here'];
  Header.update(SID); flush();
  assert.ok(r.c._promptHeaderPaintedKey.endsWith(':2:still nothing here'), 'same length, different last entry: a new key');

  // ...and back to the matching list re-classifies to the prompt again
  r.previews = ['fix the build'];
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container)[0].lastChild.textContent, 'fix the build');
  Painted.drop(SID);
});

test('a painted break hides the header through the DOM path (the break entry rides the region, never classified as a row)', () => {
  // painted region offsets 0..2 = stored indexes 0..2, with a break drawn immediately before stored index 2.
  const r = makeReader({ paintedRows: ['❯ painted ask', 'out', 'out'], scrollTop: 13 * RH }); // U = 14 -> the last painted row (offset 2)
  r.model.painted = { ...r.model.painted, breaks: [{ at: 2, reason: 'unproven' }] };
  Painted.noteFrame({ id: SID }, { epoch: 'e1', top: 3, pinned: 0, floor: 0, revision: 1, breaks: [{ at: 2, reason: 'unproven' }], from: 0, rows: ['❯ painted ask', 'out', 'out'] });
  mountHeader(r);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container).length, 0, 'the walk crosses a break before it reaches the painted prompt');
  Painted.drop(SID);
});

test('the header falls through to the transcript only when the reader\'s cut is proven (compute passes cutProven)', () => {
  const r = makeReader({ paintedRows: ['out', 'out', 'out'], scrollTop: 12 * RH }); // U = 13, no painted prompt: the transcript would answer
  mountHeader(r);
  r.c._continuousCut = { kind: 'none', reason: 'no-twin' };
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container).length, 0, 'an unproven cut hides the header instead of naming the transcript prompt');
  r.c._continuousCut = { kind: 'proven', cut: 1, run: 3 };
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container)[0].lastChild.textContent, 'second ask', 'a proven cut keeps today\'s transcript answer');
  Painted.drop(SID);
});

test('click: scrolls so the prompt row is the first row under the header ((row - 1) x rowHeight); an unknown row does nothing; a click outside the header box does nothing; the header itself has no listeners', () => {
  const r = makeReader({ scrollTop: 8 * RH });
  mountHeader(r);
  Header.update(SID); flush();
  const el = headerOf(r.container)[0];
  assert.deepStrictEqual(el.listeners, {}, 'the header takes no events');
  assert.strictEqual(r.container.listeners.click.length, 1, 'one container click listener, bound once');
  Header.update(SID); flush();
  assert.strictEqual(r.container.listeners.click.length, 1, 'later updates do not rebind');
  r.container.fire('click', { clientX: 50, clientY: 300 });
  assert.strictEqual(r.c.scrollEl.scrollTop, 8 * RH, 'a click below the header box does nothing');
  r.container.fire('click', { clientX: 50, clientY: 10 });
  assert.strictEqual(r.c.scrollEl.scrollTop, (6 - 1) * RH, 'row 6 lands as the first row UNDER the header (row 5 is the one the header covers)');

  // the page's first prompt lies above the loaded history: rowsAbove null -> no row to jump to
  const n = makeReader({ scrollTop: 3 * RH, pageMarks: [] });
  n.model.leads.set(0, { state: 'found', text: 'far away', rowsAbove: null });
  mountHeader(n);
  Header.update(SID); flush();
  const nel = headerOf(n.container)[0];
  assert.strictEqual(nel.lastChild.textContent, 'far away');
  assert.ok(nel.title.includes('Prompt is above the loaded history'));
  n.container.fire('click', { clientX: 5, clientY: 5 });
  assert.strictEqual(n.c.scrollEl.scrollTop, 3 * RH, 'nothing to scroll to');

  // a row near the top clamps at 0
  const z = makeReader({ scrollTop: 3 * RH, pageMarks: [{ row: 0, text: 'at zero' }] });
  mountHeader(z);
  Header.update(SID); flush();
  z.container.fire('click', { clientX: 5, clientY: 5 });
  assert.strictEqual(z.c.scrollEl.scrollTop, 0);
});

test('unmountScroller removes the header with the reader (call-time lookup of the global)', () => {
  const r = makeReader({ scrollTop: 8 * RH });
  mountHeader(r);
  Header.update(SID); flush();
  assert.strictEqual(headerOf(r.container).length, 1);
  globalThis.HistoryPromptHeader = Header;
  r.c._hs = { scroller: { removeEventListener() {}, scrollTop: 40 }, xterm: { style: {} }, saved: { flex: '', height: '', marginTop: '' }, spacer: null };
  assert.strictEqual(Scroller.unmountScroller(r.c), true);
  assert.strictEqual(headerOf(r.container).length, 0);
  assert.strictEqual(r.container.classes.has('ctm-reader-prompt-header-on'), false);
});

// ---- meta-test ----

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('meta: over random documents (page arrival order, evictions, holes, forced-unknown leads) the header never disagrees with a brute-force oracle over the whole document, and is null whenever the oracle needs an unfetched page', () => {
  let shown = 0;
  let needed = 0;
  for (let seed = 1; seed <= 500; seed += 1) {
    const rand = mulberry32(seed);
    const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
    const pageRows = int(4, 9);
    const fetched = int(1, 4);
    const reachedStart = rand() < 0.4;
    // Truth, oldest row first. Unfetched region first (exactly one `pageRows` slot, the model's estimate), then the fetched pages oldest -> newest.
    const region = reachedStart ? 0 : pageRows;
    let n = 0;
    const doc = []; // { kind: 'prompt'|'plain', text, zone }
    const mk = (zone) => { const prompt = rand() < 0.25; const row = { kind: prompt ? 'prompt' : 'plain', text: prompt ? 'p' + (n += 1) : null, zone }; doc.push(row); return row; };
    for (let i = 0; i < region; i += 1) mk('region');
    const pageSpecs = [];
    for (let index = fetched - 1; index >= 0; index -= 1) {
      const count = int(2, 12);
      pageSpecs.push({ index, from: doc.length, count });
      for (let i = 0; i < count; i += 1) mk('transcript');
    }
    const divider = doc.length;
    doc.push({ kind: 'plain', text: null, zone: 'divider' });
    const paintedCount = int(0, 6);
    for (let i = 0; i < paintedCount; i += 1) { const row = mk('painted'); row.hole = rand() < 0.15; }
    const gap = int(0, 1);
    for (let i = 0; i < gap; i += 1) doc.push({ kind: 'plain', text: null, zone: 'gap' });
    const liveFrom = doc.length;
    const liveCount = int(1, 6);
    for (let i = 0; i < liveCount; i += 1) mk('live');

    // The page model, pages inserted in a random order; the lead of each page is the nearest prompt above its first row.
    const model = Pages.createModel({ pageRows, liveRows: liveCount });
    const forcedUnknown = new Set();
    const bodies = pageSpecs.map((spec) => {
      const prompts = [];
      for (let i = 0; i < spec.count; i += 1) if (doc[spec.from + i].kind === 'prompt') prompts.push({ row: i, text: doc[spec.from + i].text });
      let up = spec.from - 1;
      while (up >= 0 && doc[up].kind !== 'prompt') up -= 1;
      const body = { rows: new Array(spec.count).fill('r'), prompts, olderCursor: spec.index === fetched - 1 && reachedStart ? null : 'c' + spec.index };
      if (spec.index === fetched - 1 && reachedStart) body.reachedStart = true;
      if (rand() < 0.15) { body.leadPromptState = 'unknown'; body.leadPrompt = null; forcedUnknown.add(spec.index); }
      else if (up < 0) { body.leadPromptState = 'none'; body.leadPrompt = null; }
      else { body.leadPromptState = 'found'; body.leadPrompt = { text: doc[up].text, rowsAbove: rand() < 0.2 ? null : spec.from - up }; }
      return { spec, body };
    });
    const order = bodies.slice();
    for (let i = order.length - 1; i > 0; i -= 1) { const j = int(0, i); [order[i], order[j]] = [order[j], order[i]]; }
    order.forEach(({ spec, body }) => {
      Pages.insertPage(model, spec.index, body);
      if (rand() < 0.5) Pages.evict(model, { topRow: int(0, divider), bottomRow: int(0, divider), liveRows: 0 });
    });
    assert.strictEqual(Pages.dividerRow(model), divider, `seed ${seed}: the model's geometry is the truth's`);

    const liveRows = doc.slice(liveFrom).map((r) => (r.kind === 'prompt' ? { kind: 'prompt', text: r.text } : { kind: 'plain' }));
    const paintedFrom = divider + 1;
    const paintedRow = (off) => {
      const r = doc[paintedFrom + off];
      return r.hole ? { kind: 'unknown' } : (r.kind === 'prompt' ? { kind: 'prompt', text: r.text } : { kind: 'plain' });
    };
    const lastRow = doc.length - 1;
    const pageOf = (row) => pageSpecs.find((s) => row >= s.from && row < s.from + s.count);

    // Brute force over the whole document: the nearest prompt at or above `start`, or null when the walk meets something the client cannot know.
    const oracle = (U) => {
      let r = Math.min(U, lastRow);
      if (doc[r].zone === 'region') return null; // the page holding U was never fetched
      let led = false; // a page's lead names the prompt above the page, so the pages older than it are never needed
      while (r >= 0) {
        const row = doc[r];
        if (!led && row.zone === 'painted' && row.hole) return null;
        if (row.kind === 'prompt') return { row: r, text: row.text };
        const page = pageOf(r);
        if (!led && page && r === page.from) {
          if (forcedUnknown.has(page.index)) return null; // the page's lead was not determined
          led = true;
        }
        r -= 1;
      }
      return null;
    };

    for (let U = 0; U <= lastRow + 2; U += 1) {
      const expected = oracle(U);
      const got = Header.governing({
        U, liveFrom, liveRows, paintedFrom, paintedCount, paintedRow: paintedCount > 0 ? paintedRow : null,
        transcript: (row) => Pages.promptAtOrAbove(model, row), dividerRow: divider,
      });
      if (expected === null) { assert.strictEqual(got, null, `seed ${seed} U ${U}: the oracle needs something unknown`); needed += 1; continue; }
      assert.notStrictEqual(got, null, `seed ${seed} U ${U}: the oracle answers, so must the header`);
      shown += 1;
      assert.strictEqual(got.text, expected.text, `seed ${seed} U ${U}: text`);
      if (got.row !== null) assert.strictEqual(got.row, expected.row, `seed ${seed} U ${U}: row`);
    }
  }
  assert.ok(shown > 2000, 'the generator exercises the answering paths (' + shown + ')');
  assert.ok(needed > 500, 'and the unknown paths (' + needed + ')');
});
