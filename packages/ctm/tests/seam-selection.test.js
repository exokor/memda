'use strict';

// Reader cross-seam selection -- unit tests (row classes, API, test plan).
//
// The module under test is the pure half (`public/js/terminal/seam-selection.js`): no DOM, no clock.
// Every layout number below is produced by the REAL `HistoryTranscriptPages` module -- the tests never
// re-derive the layout, they assert the seam model agrees with it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const Pages = require('../public/js/history-transcript-pages.js');
const Seam = require('../public/js/terminal/seam-selection.js');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'js', 'terminal', 'seam-selection.js');

// The 3-page fixture names, built with real insertPage calls. Verified shape:
//   pane 0..39    unloaded (the estimate above the oldest known page, page 2, whose offset is 40)
//   pane 40..49   page 2 (oldest)          pane 60..69 page 0 (newest)
//   pane 50..59   page 1
//   pane 70       divider
//   pane 71..75   painted region; offset 2 is a BREAK row (pane 73)
//   pane 76..113  live rows (2 of the live Terminal's 40 rows are pinned under the band)
const EST = 40;
const KNOWN = 30;
const DIVIDER = 70;
const PAINT_FROM = 71;
const PAINT_TO = 75;
const BREAK_ROW = 73;
const SPACER = 76;
const PINNED = 2;
const LIVE_ROWS = 40;
const COLS = 80;
const LAST_PANE_ROW = SPACER + (LIVE_ROWS - PINNED) - 1; // 113
const STARTS = [300, 200, 100, 50];
const WORD_SEPARATORS = " ()[]{}',\"`";
const SEAM_KINDS = new Set(['divider', 'break', 'loadFailed']);

function pageRowText(page, row) {
  return 'p' + page + '-' + row;
}

function pageRows(page, count) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(pageRowText(page, i));
  return out;
}

// `pages` pages of `rowCount` rows each, newest-first (index 0 = newest, the reader's own convention),
// each page carrying a distinct source byte range so the estimate is well-defined. Coverage starts
// descend by index, so the oldest page reports the smallest unread byte position.
function makeModel({ pages = 3, rowCount = 10 } = {}) {
  const model = Pages.createModel({ pageRows: rowCount, liveRows: LIVE_ROWS });
  for (let index = pages - 1; index >= 0; index -= 1) {
    Pages.insertPage(model, index, {
      rows: pageRows(index, rowCount),
      olderCursor: index === pages - 1 ? 'older' : 'c' + index,
      newerCursor: index === 0 ? null : 'c' + (index - 1),
      coverage: { sourcePosition: { kind: 'bytes', start: STARTS[index], end: STARTS[index] + 100 } },
    });
  }
  // painted-rows: 4 rows + 1 break inside the window = the 5 painted rows.
  model.painted = { epoch: 1, join: 100, top: 104, pinned: PINNED, revision: 1, breaks: [{ at: 102, reason: 'gap' }] };
  return model;
}

function layoutFor(model, extra) {
  return Object.assign({ model, pages: Pages, pinned: PINNED, liveRows: LIVE_ROWS, cols: COLS }, extra);
}

// Maps a copyPlan RowRef back into pane-row space through the module's own paneRowOf.
function refPaneRow(layout, ref) {
  if (ref.kind === 'transcript') return Seam.paneRowOf(layout, { seg: 't', page: ref.page, row: ref.row, col: ref.fromCol });
  if (ref.kind === 'painted') return Seam.paneRowOf(layout, { seg: 'p', index: ref.index, col: ref.fromCol });
  return Seam.paneRowOf(layout, { seg: 'l', row: ref.liveRow, col: ref.fromCol });
}

// ------------------------------------------------------------------------------------------------
// Fixture sanity: the numbers every test below leans on come from the real layout module.
// (answered from source: totalRows(model,{separator:true}) is est + known + 1 + paintedCount,
// and est/known are integers -- so the spacer-row count IS an integer for any model.)
// ------------------------------------------------------------------------------------------------

test('fixture: the real HistoryTranscriptPages layout agrees with the numbers these tests use', () => {
  const model = makeModel();
  assert.equal(Pages.totalRows(model, { separator: true }), SPACER);
  assert.equal(Pages.dividerRow(model), DIVIDER);
  assert.deepEqual(Pages.paintedRange(model), { from: PAINT_FROM, to: PAINT_TO, count: 5 });
  assert.deepEqual(Pages.layoutParts(model), { est: EST, known: KNOWN });
  assert.equal(Number.isInteger(SPACER), true); // The spacer-row count is integral

  // The skeleton state too: totalRows = est + known + 1 + paintedCount with every term an
  // integer, so the spacer-row count is integral whether or not any page has landed. The module never
  // divides pixels by the row height -- it reads this count from the model.
  const bare = Pages.createModel({ pageRows: 10, liveRows: LIVE_ROWS });
  assert.equal(Pages.totalRows(bare, { separator: true }), 1);
  bare.painted = { epoch: 1, join: 0, top: 2, pinned: 0, revision: 1, breaks: [] };
  assert.equal(Pages.totalRows(bare, { separator: true }), 3);
  assert.equal(Number.isInteger(Pages.totalRows(bare, { separator: true })), true);
});


test('paneRowOf/endpointAt round-trip for every row class on a real 3-page model', () => {
  const model = makeModel();
  const layout = layoutFor(model);

  // Every row class, by pane row.
  const expected = new Map(); // paneRow -> { kind, page?, row?, index?, liveRow? }
  for (let row = 0; row < EST; row += 1) {
    // The estimate above the oldest known page (page 2) is covered by VIRTUAL pages (`oldest + j`),
    // which the layout's own pagesForRows names -- never the nearest known page, and never a negative
    // page row (an estimate row must load the real page, not repeat a resident page's row 0).
    const page = Pages.pagesForRows(model, row, row)[0];
    expected.set(row, { kind: 'unloaded', page, row: row - Pages.offsetOfPage(model, page) });
  }
  for (let row = EST; row <= EST + KNOWN - 1; row += 1) {
    const page = row < 50 ? 2 : row < 60 ? 1 : 0;
    expected.set(row, { kind: 'transcript', page, row: row - Pages.offsetOfPage(model, page) });
  }
  expected.set(DIVIDER, { kind: 'divider' });
  expected.set(PAINT_FROM, { kind: 'painted', index: 100 });
  expected.set(PAINT_FROM + 1, { kind: 'painted', index: 101 });
  expected.set(BREAK_ROW, { kind: 'break' });
  expected.set(PAINT_FROM + 3, { kind: 'painted', index: 102 });
  expected.set(PAINT_FROM + 4, { kind: 'painted', index: 103 });
  for (let row = SPACER; row <= LAST_PANE_ROW; row += 1) expected.set(row, { kind: 'live', liveRow: PINNED + (row - SPACER) });

  assert.equal(expected.size, LAST_PANE_ROW + 1);

  const contentRows = [];
  for (const [row, want] of expected) {
    const kind = Seam.rowKindAt(layout, row, null);
    assert.equal(kind && kind.kind, want.kind, 'row class at pane row ' + row);
    if (want.page !== undefined) assert.equal(kind.page, want.page, 'page at pane row ' + row);
    if (want.row !== undefined) assert.equal(kind.row, want.row, 'row at pane row ' + row);
    if (want.index !== undefined) assert.equal(kind.index, want.index, 'painted index at pane row ' + row);
    if (want.liveRow !== undefined) assert.equal(kind.liveRow, want.liveRow, 'live row at pane row ' + row);
    if (!SEAM_KINDS.has(want.kind)) contentRows.push(row);
  }

  // Round-trip every CONTENT row: endpointAt -> paneRowOf is the identity, including the estimate
  // region (whose virtual page and non-negative page row both come from the layout, never re-derived).
  assert.equal(contentRows.length, expected.size - 2); // two seam rows here: the divider and the break
  for (const row of contentRows) {
    const endpoint = Seam.endpointAt(layout, row, 7, 'down');
    assert.ok(endpoint, 'endpointAt produced an endpoint at pane row ' + row);
    assert.equal(Seam.paneRowOf(layout, endpoint), row, 'round-trip at pane row ' + row);
  }

  // Seam rows snap off in the drag direction: down -> column 0 of the next content row below,
  // up -> the end of the content row above.
  assert.deepEqual(Seam.endpointAt(layout, DIVIDER, 7, 'down'), { seg: 'p', index: 100, col: 0 });
  assert.deepEqual(Seam.endpointAt(layout, DIVIDER, 7, 'up'), { seg: 't', page: 0, row: 9, col: COLS - 1 });
  assert.deepEqual(Seam.endpointAt(layout, BREAK_ROW, 7, 'down'), { seg: 'p', index: 102, col: 0 });
  assert.deepEqual(Seam.endpointAt(layout, BREAK_ROW, 7, 'up'), { seg: 'p', index: 101, col: COLS - 1 });

  // The load-failed row is the caller's row (the pure layout has none) and snaps like any seam.
  assert.deepEqual(Seam.rowKindAt(layout, 5, 5), { kind: 'loadFailed' });
  assert.deepEqual(Seam.endpointAt(layoutFor(model, { loadFailedRow: 5 }), 5, 0, 'down'), { seg: 't', page: 6, row: 6, col: 0 });

  // Out of the pane is null, never a guess; the last pane row clamps, it does not fall off.
  assert.equal(Seam.rowKindAt(layout, -1, null), null);
  assert.equal(Seam.rowKindAt(layout, LAST_PANE_ROW + 1, null), null);
  assert.deepEqual(Seam.endpointAt(layout, LAST_PANE_ROW + 1, 0, 'down'), { seg: 'l', row: LIVE_ROWS - 1, col: 0 });
});

test('a painted row whose store entry is not resident is painted-missing', () => {
  const model = makeModel();
  const layout = layoutFor(model, { paintedRows: new Set([100]) });
  assert.deepEqual(Seam.rowKindAt(layout, PAINT_FROM, null), { kind: 'painted', index: 100 });
  assert.deepEqual(Seam.rowKindAt(layout, PAINT_FROM + 1, null), { kind: 'painted-missing', index: 101 });
  assert.deepEqual(Seam.rowKindAt(layout, PAINT_FROM + 3, null), { kind: 'painted-missing', index: 102 });
  const range = Seam.orderedRange(layout, { seg: 'p', index: 100, col: 0 }, { seg: 'p', index: 103, col: 0 });
  assert.deepEqual(Seam.copyPlan(layout, range).missing, { pages: [], painted: [101, 102, 103] });
});


test('after an older page lands, a seg:t endpoint pane row moves by the layout difference and its text is unchanged', () => {
  const model = Pages.createModel({ pageRows: 200, liveRows: LIVE_ROWS });
  for (let index = 2; index >= 0; index -= 1) {
    Pages.insertPage(model, index, {
      rows: pageRows(index, 200),
      olderCursor: index === 2 ? 'older' : 'c' + index,
      newerCursor: index === 0 ? null : 'c' + (index - 1),
      coverage: { sourcePosition: { kind: 'bytes', start: STARTS[index], end: STARTS[index] + 100 } },
    });
  }
  const layout = layoutFor(model);
  const endpoint = { seg: 't', page: 0, row: 3, col: 0 };

  const beforeRow = Seam.paneRowOf(layout, endpoint);
  const beforeOffset = Pages.offsetOfPage(model, 0);
  const beforeParts = Pages.layoutParts(model);
  const beforeText = model.pages.get(0)[3];
  assert.equal(beforeRow, beforeOffset + 3);

  // An OLDER page (index 3) lands: its rows come out of the estimate above the window.
  Pages.insertPage(model, 3, {
    rows: pageRows(3, 200),
    olderCursor: 'oldest',
    newerCursor: 'c2',
    coverage: { sourcePosition: { kind: 'bytes', start: 50, end: 250 } },
  });

  const afterRow = Seam.paneRowOf(layout, endpoint);
  const afterOffset = Pages.offsetOfPage(model, 0);
  const afterParts = Pages.layoutParts(model);

  // The endpoint moved by exactly the layout's own difference -- the rows the new page added, less the
  // estimate it consumed -- and the module contributed no arithmetic of its own.
  assert.equal(afterRow - beforeRow, afterOffset - beforeOffset);
  assert.equal(afterRow - beforeRow, (afterParts.known - beforeParts.known) - (beforeParts.est - afterParts.est));
  assert.equal(afterRow - beforeRow, 100); // 200 rows added, 100 estimate rows consumed
  assert.notEqual(afterRow, beforeRow);
  assert.equal(model.pages.get(0)[3], beforeText);
});


test('highlightSegments and copyPlan carry no seam row, and a transcript->live range splits at the divider', () => {
  const model = makeModel();
  const layout = layoutFor(model);
  const range = Seam.orderedRange(layout, { seg: 't', page: 0, row: 0, col: 0 }, { seg: 'l', row: 26, col: 5 });
  assert.deepEqual({ startRow: range.startRow, endRow: range.endRow }, { startRow: 60, endRow: 100 });

  const segments = Seam.highlightSegments(layout, range);
  assert.equal(segments.length, 39); // 41 rows less the divider and the break
  for (const segment of segments) {
    const kind = Seam.rowKindAt(layout, segment.paneRow, null);
    assert.equal(SEAM_KINDS.has(kind.kind), false, 'no seam row is highlighted: ' + segment.paneRow);
  }
  assert.deepEqual(segments[0], { paneRow: 60, fromCol: 0, toCol: COLS - 1 });
  assert.deepEqual(segments[segments.length - 1], { paneRow: 100, fromCol: 0, toCol: 5 });

  const plan = Seam.copyPlan(layout, range);
  assert.ok(plan.runs.length >= 2, 'the copy splits into at least two runs');
  // Split exactly at the divider: the last transcript row ends run 1, the first painted row opens run 2.
  assert.equal(refPaneRow(layout, plan.runs[0][plan.runs[0].length - 1]), DIVIDER - 1);
  assert.equal(refPaneRow(layout, plan.runs[1][0]), DIVIDER + 1);
  const walkedRows = plan.runs.flat().map((ref) => refPaneRow(layout, ref));
  assert.deepEqual(walkedRows, walkedRows.slice().sort((a, b) => a - b), 'copy rows keep pane order');
  assert.equal(walkedRows.includes(DIVIDER), false);
  assert.equal(walkedRows.includes(BREAK_ROW), false);
  for (const row of walkedRows) {
    assert.equal(SEAM_KINDS.has(Seam.rowKindAt(layout, row, null).kind), false, 'no seam row is copied: ' + row);
  }
  assert.deepEqual(plan.missing, { pages: [], painted: [] });
  assert.deepEqual(plan.runs.map((run) => run.length), [10, 2, 27]);
});

test('the load-failed seam row is dropped from both highlightSegments and copyPlan', () => {
  const model = makeModel();
  const layout = layoutFor(model, { loadFailedRow: 5 });
  const range = Seam.orderedRange(layout, Seam.endpointAt(layout, 3, 0, 'down'), Seam.endpointAt(layout, 8, 0, 'down'));
  const segments = Seam.highlightSegments(layout, range);
  assert.equal(segments.some((segment) => segment.paneRow === 5), false);
  assert.deepEqual(segments.map((segment) => segment.paneRow), [3, 4, 6, 7, 8]);
  const plan = Seam.copyPlan(layout, range);
  const walked = plan.runs.flat().map((ref) => refPaneRow(layout, ref));
  assert.equal(walked.includes(5), false);
  assert.equal(plan.runs.length, 2, 'the load-failed row also splits the copy');
});

test('no highlight segment and no copy run is ever a seam row over a deterministic walk', () => {
  const model = makeModel({ pages: 4 });
  // A page lands above the window and another is evicted mid-walk: the model moves under the selection.
  Pages.insertPage(model, 4, {
    rows: pageRows(4, 10),
    olderCursor: 'oldest',
    newerCursor: 'c3',
    coverage: { sourcePosition: { kind: 'bytes', start: 20, end: 120 } },
  });
  model.pages.delete(3);
  const layout = layoutFor(model, { loadFailedRow: 12 });
  const paneRows = Pages.totalRows(model, { separator: true }) + (LIVE_ROWS - PINNED);

  let seed = 0x2f6e2b1;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  for (let step = 0; step < 300; step += 1) {
    const a = Seam.endpointAt(layout, next() % (paneRows + 5), next() % COLS, next() % 2 ? 'down' : 'up');
    const b = Seam.endpointAt(layout, next() % (paneRows + 5), next() % COLS, next() % 2 ? 'down' : 'up');
    if (!a || !b) continue;
    const range = Seam.orderedRange(layout, a, b);
    for (const segment of Seam.highlightSegments(layout, range)) {
      assert.equal(SEAM_KINDS.has(Seam.rowKindAt(layout, segment.paneRow, layout.loadFailedRow).kind), false);
    }
    for (const run of Seam.copyPlan(layout, range).runs) {
      for (const ref of run) {
        const row = refPaneRow(layout, ref);
        assert.equal(SEAM_KINDS.has(Seam.rowKindAt(layout, row, layout.loadFailedRow).kind), false);
      }
    }
    // A snapped endpoint is always a real, integer pane row.
    assert.equal(Number.isInteger(Seam.paneRowOf(layout, a)), true);
    assert.equal(Number.isInteger(Seam.paneRowOf(layout, b)), true);
  }
});


test('dropRepeats drops only a live row whose words the SELECTED transcript rows already hold', () => {
  const transcript = [['alpha', 'beta'], ['gamma']];

  // The drop case: every word is held and the row is above the join.
  assert.deepEqual(Array.from(Seam.dropRepeats(transcript, new Map([[3, ['alpha', 'beta']]]), 4, PINNED)), [3]);

  // (i) the words appear only in UNSELECTED transcript rows -> kept.
  assert.deepEqual(Array.from(Seam.dropRepeats(transcript, new Map([[3, ['delta']]]), 4, PINNED)), []);
  // (ii) at or below cutLiveRow (live row >= pinned + cutLiveRow) -> kept; just above it -> dropped.
  assert.deepEqual(Array.from(Seam.dropRepeats(transcript, new Map([[6, ['alpha', 'beta']]]), 4, PINNED)), []);
  assert.deepEqual(Array.from(Seam.dropRepeats(transcript, new Map([[PINNED + 4, ['alpha', 'beta']]]), 4, PINNED)), []);
  assert.deepEqual(Array.from(Seam.dropRepeats(transcript, new Map([[PINNED + 3, ['alpha', 'beta']]]), 4, PINNED)), [PINNED + 3]);
  // (iii) no cut record -> nothing is dropped.
  assert.equal(Seam.dropRepeats(transcript, new Map([[3, ['alpha', 'beta']]]), null, PINNED).size, 0);

  // Multiplicity is respected: one 'alpha' held cannot cover a row of two.
  assert.equal(Seam.dropRepeats([['alpha']], new Map([[3, ['alpha', 'alpha']]]), 4, PINNED).size, 0);
  // An empty live row is never proven a repeat.
  assert.equal(Seam.dropRepeats(transcript, new Map([[3, []]]), 4, PINNED).size, 0);
  // pinned is respected: live row `pinned` is the first row above the join, `pinned + 5` is above the cut.
  assert.deepEqual(Array.from(Seam.dropRepeats([['alpha']], new Map([[PINNED, ['alpha']], [PINNED + 5, ['alpha']]]), 3, PINNED)), [PINNED]);
});


test('wordBounds uses xterm separators, keeps a CJK run as one word and stops at trailing punctuation', () => {
  // xterm's default separator set, as the vendored build (public/js/vendor/xterm-6.0.0-ctm.js) ships it:
  // space ( ) [ ] { } ' , " and a backtick -- 11 characters.
  assert.equal(WORD_SEPARATORS.length, 11); // space ( ) [ ] { } ' , " `
  assert.deepEqual(Seam.wordBounds('hello, world', 1, WORD_SEPARATORS), { from: 0, to: 4 }); // inside the word
  assert.deepEqual(Seam.wordBounds('hello, world', 4, WORD_SEPARATORS), { from: 0, to: 4 }); // on the comma -> the word to its left
  assert.deepEqual(Seam.wordBounds('hello, world', 5, WORD_SEPARATORS), { from: 0, to: 4 }); // on the space
  assert.deepEqual(Seam.wordBounds('hello, world', 7, WORD_SEPARATORS), { from: 7, to: 11 });
  // A trailing punctuation boundary: the separator is not part of the word.
  assert.deepEqual(Seam.wordBounds('done,', 0, WORD_SEPARATORS), { from: 0, to: 3 });
  assert.deepEqual(Seam.wordBounds('ok)', 0, WORD_SEPARATORS), { from: 0, to: 1 });
  assert.deepEqual(Seam.wordBounds("hasn't", 4, WORD_SEPARATORS), { from: 0, to: 3 }); // on the quote -> "hasn"
  assert.deepEqual(Seam.wordBounds("hasn't", 5, WORD_SEPARATORS), { from: 5, to: 5 }); // the tail is its own word
  // Leading punctuation: no word to the left, so the word to the right.
  assert.deepEqual(Seam.wordBounds('(foo bar', 0, WORD_SEPARATORS), { from: 1, to: 3 });
  // CJK runs are one word (nothing in the run is a separator).
  assert.deepEqual(Seam.wordBounds('你好世界 x', 1, WORD_SEPARATORS), { from: 0, to: 3 });
  assert.deepEqual(Seam.wordBounds('x 你好世界', 2, WORD_SEPARATORS), { from: 2, to: 5 });
  // The backtick is a separator in the vendored build (the 11th character).
  assert.deepEqual(Seam.wordBounds('a`b', 1, WORD_SEPARATORS), { from: 0, to: 0 }); // on the backtick -> 'a'
  assert.deepEqual(Seam.wordBounds('a`b', 2, WORD_SEPARATORS), { from: 2, to: 2 }); // 'b' after the backtick
  assert.deepEqual(Seam.wordBounds('`cmd` arg', 0, WORD_SEPARATORS), { from: 1, to: 3 }); // leading backtick, word to the right
  // The default separator argument is xterm's set (backtick included).
  assert.deepEqual(Seam.wordBounds('a-b', 1), { from: 0, to: 2 }); // '-' is not a separator
  assert.deepEqual(Seam.wordBounds('a b', 1), { from: 0, to: 0 });
  assert.deepEqual(Seam.wordBounds('a`b', 1), { from: 0, to: 0 });
  // An empty row has an empty word.
  assert.deepEqual(Seam.wordBounds('', 0), { from: 0, to: -1 });
});


test('copyPlan.missing lists unloaded pages nearest the live end first', () => {
  const model = makeModel({ pages: 4 });
  // Pages 2 and 3 were evicted: their row counts and byte ranges stay known, their rows do not.
  model.pages.delete(2);
  model.pages.delete(3);
  const layout = layoutFor(model);

  // A range starting in the estimate above the oldest known page (page 3) and running down to a
  // resident page (page 1). The estimate rows 0..39 belong to VIRTUAL pages 7,6,5,4 (oldest + j);
  // 40..49 map to page 3 and 50..59 to page 2 (both unloaded); 60..65 to page 1. Every unloaded page
  // in the span -- virtual or evicted -- is missing, page 2 nearer the live end than page 3.
  const start = Seam.endpointAt(layout, 0, 0, 'down');
  const end = Seam.endpointAt(layout, 65, 0, 'down');
  assert.deepEqual(start, { seg: 't', page: 7, row: 0, col: 0 });
  assert.deepEqual(end, { seg: 't', page: 1, row: 5, col: 0 });

  const plan = Seam.copyPlan(layout, Seam.orderedRange(layout, start, end));
  assert.deepEqual(plan.missing, { pages: [2, 3, 4, 5, 6, 7], painted: [] });
  assert.equal(plan.runs.length, 1, 'no seam row inside the selected span');
  // Page 2 is nearer the live end than page 3: its rows sit lower in the pane.
  assert.ok(Seam.paneRowOf(layout, { seg: 't', page: 2, row: 0, col: 0 }) > Seam.paneRowOf(layout, { seg: 't', page: 3, row: 0, col: 0 }));
});

test('estimate rows above the oldest known page name the virtual page, never a resident one', () => {
  // The bug this guards: an estimate row attributed to the nearest KNOWN page (page 2) would copy its
  // row 0 once per estimate row -- and because page 2 is RESIDENT it would never be added to
  // missing.pages, so the copy would silently duplicate instead of loading the real pages.
  const model = makeModel(); // 3 pages, est=40, known=30, oldest known page = 2, RESIDENT
  const layout = layoutFor(model);
  assert.equal(Pages.offsetOfPage(model, 2), EST); // page 2 begins at pane row 40 ...
  assert.equal(model.pages.has(2), true); // ... and it IS resident (the repeat trap)

  const start = Seam.endpointAt(layout, 0, 0, 'down'); // deepest estimate row
  const end = Seam.endpointAt(layout, EST + 5, 0, 'down'); // five rows into resident page 2
  assert.equal(start.page, 6); // a virtual index (oldest + 4), never page 2
  assert.equal(start.row, 0); // non-negative: no page-relative hole
  assert.equal(end.page, 2);
  assert.equal(end.row, 5);

  const plan = Seam.copyPlan(layout, Seam.orderedRange(layout, start, end));
  assert.equal(plan.runs.length, 1, 'no seam row inside the selected span');
  const estimatePages = new Set();
  for (const ref of plan.runs[0]) {
    assert.equal(ref.kind, 'transcript');
    assert.ok(ref.row >= 0, 'no estimate RowRef carries a negative page row');
    // paneRowOf/rowKindAt round-trip: the RowRef maps back to the pane row rowKindAt answers for it.
    const paneRow = Seam.paneRowOf(layout, { seg: 't', page: ref.page, row: ref.row, col: ref.fromCol });
    assert.equal(Number.isInteger(paneRow), true);
    assert.equal(Seam.rowKindAt(layout, paneRow, null).page, ref.page);
    if (paneRow < EST) {
      assert.notEqual(ref.page, 2, 'an estimate row must never name the resident oldest known page');
      estimatePages.add(ref.page);
    }
  }
  assert.deepEqual(Array.from(estimatePages).sort((a, b) => a - b), [3, 4, 5, 6]);
  assert.deepEqual(plan.missing.pages, [3, 4, 5, 6]);
  assert.equal(plan.missing.pages.includes(2), false, 'the resident oldest page is not missing');
});

// ------------------------------------------------------------------------------------------------
// stripCsi
// ------------------------------------------------------------------------------------------------

test('stripCsi: removes CSI and OSC sequences, BEL- and ST-terminated', () => {
  assert.equal(Seam.stripCsi('\x1b[31mred\x1b[0m'), 'red');
  assert.equal(Seam.stripCsi('\x1b[1;2H\x1b[2Kplain'), 'plain');
  assert.equal(Seam.stripCsi('\x1b]0;window title\x07text'), 'text');
  assert.equal(Seam.stripCsi('a\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\b'), 'alinkb');
  assert.equal(Seam.stripCsi('\x1b]0;unterminated'), '');
  assert.equal(Seam.stripCsi('no escapes here'), 'no escapes here');
  assert.equal(Seam.stripCsi(''), '');
  assert.equal(Seam.stripCsi(null), '');
  assert.equal(Seam.stripCsi('\x1b[38;5;196mX\x1b[0m'), 'X');
});

// ------------------------------------------------------------------------------------------------
// Module surface / purity
// ------------------------------------------------------------------------------------------------

test('the module exports exactly the documented surface and is pure (no DOM, no timers, no terminal writes)', () => {
  assert.equal(Seam.MAX_COPY_LOAD_PAGES, 64);
  assert.deepEqual(Object.keys(Seam).sort(), [
    'MAX_COPY_LOAD_PAGES', 'copyPlan', 'dropRepeats', 'endpointAt', 'highlightSegments',
    'orderedRange', 'paneRowOf', 'rowKindAt', 'stripCsi', 'wordBounds',
  ]);
  assert.equal(Object.isFrozen(Seam), true);

  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  for (const forbidden of ['setTimeout', 'setInterval', 'requestAnimationFrame', 'document.', 'window.', 'Date.now', 'performance.now']) {
    assert.equal(source.includes(forbidden), false, 'pure module must not reference ' + forbidden);
  }
  // client-write-path lint: no terminal write and no translateToString.
  assert.equal(/\.\s*write\s*\(/.test(source), false);
  assert.equal(source.includes('translateToString'), false);
  // silent-catch lint: the pure model has no catch at all.
  assert.equal(source.includes('catch'), false);
});
