'use strict';
const S = require('../state');
const ppageRows = require('../parts/01-page-rows');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const LIVE_ROWS = 40;
const PINNED = 2;
const COLS = 20;
const ROW_HEIGHT = 17;
const CELL_WIDTH = 8;
const STARS_PAGE_OFFSET = 60;
const DIVIDER = 70;
const PAINT_FROM = 71;
const SPACER = 76;
const RULE_RUN_RE = /─{4,}/;



// Reader cross-seam selection -- unit tests for the DOM half.
//
// The module under test is the DOM half (`public/js/terminal/seam-selection-wire.js`). Every layout
// number below comes from the REAL `HistoryTranscriptPages` module, every rest/at-rest number from the
// REAL `HistoryScroller`, and the painted residency from the REAL `HistoryPaintedRows` store: the
// tests never re-derive the reader's geometry, they assert the wire agrees with it. The DOM is a small
// hand-rolled fake (jsdom is not a dependency): nodes carry style/appendChild/getBoundingClientRect
// and a three-phase `dispatch`, so "was the event stopped?" is a real propagation result rather than a
// spy flag, and "did the drag reach rest?" is the real `HistoryScroller.isAtRest`.
//
// A real drag highlighting both segments in a browser is the lead's check on a dev instance.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }




S.Pages = require('../../../public/js/history-transcript-pages.js');
S.Seam = require('../../../public/js/terminal/seam-selection.js');
S.Scroller = require('../../../public/js/history-scroller.js');
S.Painted = require('../../../public/js/history-painted-rows.js');
S.Wire = require('../../../public/js/terminal/seam-selection-wire.js');

S.WIRE_PATH = path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'seam-selection-wire.js');
S.INDEX_PATH = path.join(S.__dirname, '..', 'public', 'index.html');
S.FREEZE_PATH = path.join(S.__dirname, '..', 'lint', 'file-size-freeze.json');

// The 3-page fixture (same shape as tests/seam-selection.test.js), so the pane rows below
// are the same numbers the unit tests already pin:
//   pane 0..39    unloaded estimate        pane 40..49 page 2 (oldest)
//   pane 50..59   page 1                   pane 60..69 page 0 (newest)
//   pane 70       divider                  pane 71..75 painted (73 is a BREAK)
//   pane 76..113  live rows (2 of the 40 are pinned under the band)






 // pane row of page 0 row 0



S.LAST_PANE_ROW = SPACER + (LIVE_ROWS - PINNED) - 1; // 113
S.SPACER_PX = SPACER * ROW_HEIGHT; // 1292
S.REST_PX = S.SPACER_PX - PINNED * ROW_HEIGHT; // 1258 -- HistoryScroller.restOf
S.DRAG_CAP_PX = S.REST_PX - 1; // 1257 -- the clamp
S.STARTS = [300, 200, 100, 50];

S.BAND_RECT = { top: 100, left: 50, width: COLS * CELL_WIDTH, height: 340 };

// Page 0 carries real words, so the word rule has something to select; the other pages only need
// distinct text (their rows are what the offsets are measured in).
S.PAGE0_ROWS = ['hello world', 'second row', 'third line', 'fourth row', 'fifth row',
  'sixth row', 'seventh row', 'eighth row', 'ninth row', 'tenth row'];

S.sessionSeq = 0;

S.scheduler = null;
S.savedGlobals = null;

S.before(() => {
  S.savedGlobals = { requestOwnerFrame: globalThis.requestOwnerFrame, cancelOwnerFrame: globalThis.cancelOwnerFrame };
  S.scheduler = ppageRows.installScheduler();
});

S.after(() => {
  globalThis.requestOwnerFrame = S.savedGlobals.requestOwnerFrame;
  globalThis.cancelOwnerFrame = S.savedGlobals.cancelOwnerFrame;
});

// ------------------------------------------------------------------------------------------------
// Fixture sanity: the geometry every test below leans on comes from the real modules.
// ------------------------------------------------------------------------------------------------

S.test('fixture: the real layout modules agree with the pane rows and the rest position these tests use', (t) => {
  const f = ppageRows.fixture(t);
  const layout = S.Wire.layoutOf(f.c);

  assert.equal(S.Pages.totalRows(f.model, { separator: true }), SPACER);
  assert.equal(S.Pages.dividerRow(f.model), DIVIDER);
  assert.equal(S.Seam.paneRowOf(layout, { seg: 't', page: 0, row: 0, col: 0 }), STARS_PAGE_OFFSET);
  assert.equal(S.Seam.paneRowOf(layout, { seg: 'p', index: 100, col: 0 }), PAINT_FROM);
  assert.equal(S.Seam.paneRowOf(layout, { seg: 'l', row: PINNED, col: 0 }), SPACER);
  assert.equal(S.Scroller.restOf(f.c), S.REST_PX);
  assert.equal(S.DRAG_CAP_PX, S.REST_PX - 1);
  assert.equal(f.writes.length, 0, 'the fixture itself never writes scrollTop');

  // The wire's own layout view: the band 20 columns, the live Terminal's row count and the model's pinned rows.
  assert.equal(layout.cols, COLS);
  assert.equal(layout.liveRows, LIVE_ROWS);
  assert.equal(layout.pinned, PINNED);
  assert.equal(layout.loadFailedRow, null);
  assert.equal(layout.paintedRows, null, 'no painted store state means "everything is resident"');
  assert.equal(S.LAST_PANE_ROW, SPACER + (LIVE_ROWS - PINNED) - 1);
});

S.test('the wire exports the API surface plus layoutOf, and holds no timer, no terminal write and no clipboard call', (t) => {
  for (const name of ['attach', 'detach', 'relayout', 'hasSelection', 'copyTextSync', 'copyAsync']) {
    assert.equal(typeof S.Wire[name], 'function', name + ' is part of the wire API');
  }
  assert.equal(Object.isFrozen(S.Wire), true);

  // Copy ownership: a session this wire never attached has nothing to copy, and the wire itself
  // still never touches a clipboard (the write goes through clean-copy-wire.js's writer).
  assert.deepEqual(S.Wire.copyTextSync('sess-a'), { text: '', html: null, tier: 'shown', markdown: null });

  const source = fs.readFileSync(S.WIRE_PATH, 'utf8');
  for (const forbidden of ['setTimeout', 'setInterval', 'translateToString', 'navigator.clipboard']) {
    assert.equal(source.includes(forbidden), false, 'the wire must not use ' + forbidden);
  }
  assert.equal(/\.\s*write\s*\(/.test(source), false, 'no terminal write (client-write-path lint)');
  assert.equal(source.includes('requestOwnerFrame'), true, 'auto-scroll goes through the owner-frame slot');
  assert.equal(/requestAnimationFrame\s*\(/.test(source), false, 'and never a bare rAF call site (raf-site lint)');
});

S.test('copyAsync refuses a session with no live selection, and never resolves a text', async () => {
  assert.deepEqual(await S.Wire.copyAsync('sess-a'), { ok: false, reason: 'no-selection' });
  assert.deepEqual(await S.Wire.copyAsync(), { ok: false, reason: 'no-selection' });
});

// ------------------------------------------------------------------------------------------------

S.test('a pointerdown disables both selection services, and a plain mousedown is not stopped', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);
  const seen = [];
  f.container.addEventListener('mousedown', () => seen.push('container-mousedown'));
  const at = ppageRows.cellAt(f, STARS_PAGE_OFFSET, 4, 1000);

  const pointer = ppageRows.dispatch(f.scroller, 'pointerdown', { button: 0, clientX: at.x, clientY: at.y });
  assert.equal(f.band._core._selectionService._enabled, false, 'the band Terminal stops selecting');
  assert.equal(f.live._core._selectionService._enabled, false, 'the live Terminal stops selecting');
  assert.equal(f.band._core._selectionService.cleared, 1, 'disable() also clears xterm\'s own selection');
  assert.equal(pointer.stopped, false, 'the pointerdown is never stopped');

  const press = ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: at.x, clientY: at.y });
  assert.equal(press.stopped, false, 'a plain mousedown must reach xterm and terminal-wheel.js\'s click forwarder');
  assert.equal(press.prevented, false);
  assert.deepEqual(seen, ['container-mousedown'], 'the press still propagates');

  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------

S.test('edge auto-scroll never passes restOf(c) - 1, so a drag cannot unmount the reader', (t) => {
  const f = ppageRows.fixture(t);
  f.c._hs = { scroller: f.scroller }; // a mounted reader, as history-scroller.js keeps it
  S.Wire.attach(f.c);

  const from = ppageRows.cellAt(f, STARS_PAGE_OFFSET, 4, 0);
  ppageRows.dispatch(f.scroller, 'pointerdown', { button: 0, clientX: from.x, clientY: from.y });
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: from.x, clientY: from.y });
  // A drag below the scroller's box: the "outside" side, 260 px past the bottom edge.
  ppageRows.dispatch(f.scroller, 'mousemove', { clientX: from.x, clientY: S.BAND_RECT.top + S.BAND_RECT.height + 260 });

  const ran = S.scheduler.pump();
  assert.ok(ran >= 4, 'the drag keeps requesting frames while it is outside (ran ' + ran + ')');
  assert.ok(f.writes.length >= 4, 'every frame moves the scroller (writes ' + f.writes.length + ')');
  for (let i = 1; i < f.writes.length; i += 1) {
    assert.ok(f.writes[i] > f.writes[i - 1], 'the drag only ever moves one way: ' + f.writes.join(', '));
  }
  assert.equal(Math.max.apply(null, f.writes), S.DRAG_CAP_PX, 'clamped at restOf(c) - 1 (' + S.DRAG_CAP_PX + ')');
  assert.ok(f.writes.every((value) => value <= S.DRAG_CAP_PX), 'no write above the clamp: ' + f.writes.join(', '));
  assert.equal(f.scroller.scrollTop, S.DRAG_CAP_PX);
  assert.equal(S.Scroller.isAtRest(f.c), false, 'and never AT rest, where the reader exits');

  // The loop stops at the cap instead of spinning free.
  assert.equal(S.scheduler.pump(5), 0);
  assert.equal(S.scheduler.pending(), 0);

  // Above the box it clamps at 0 the same way.
  f.writes.length = 0;
  ppageRows.dispatch(f.scroller, 'mousemove', { clientX: from.x, clientY: S.BAND_RECT.top - 400 });
  S.scheduler.pump();
  assert.equal(Math.min.apply(null, f.writes), 0);
  assert.ok(f.writes.every((value) => value >= 0), 'no negative scrollTop: ' + f.writes.join(', '));

  S.Wire.detach(f.c);
});

S.test('a drag that comes back inside the box stops requesting frames', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);
  f.scroller.scrollTop = 900; // mid-pane, so the drag upward has room to move
  f.writes.length = 0;
  const from = ppageRows.cellAt(f, STARS_PAGE_OFFSET, 4, 900);
  ppageRows.dispatch(f.scroller, 'pointerdown', { button: 0, clientX: from.x, clientY: from.y });
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: from.x, clientY: from.y });
  ppageRows.dispatch(f.scroller, 'mousemove', { clientX: from.x, clientY: S.BAND_RECT.top - 300 });
  S.scheduler.pump(2);
  const writesWhileOutside = f.writes.length;
  assert.ok(writesWhileOutside > 0, 'a drag above the box scrolls up');

  ppageRows.dispatch(f.scroller, 'mousemove', { clientX: from.x, clientY: S.BAND_RECT.top + 20 });
  S.scheduler.pump(20);
  assert.equal(f.writes.length, writesWhileOutside, 'inside the box the drag stops scrolling');
  assert.equal(S.scheduler.pending(), 0, 'and requests no further frame');
  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------

S.test('a prepended page moves the rect to the new pane row of the same logical endpoint', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);
  const at = ppageRows.cellAt(f, STARS_PAGE_OFFSET, 4, 1000);
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: at.x, clientY: at.y });

  const anchor = { seg: 't', page: 0, row: 0, col: 4 };
  assert.deepEqual(ppageRows.rectTops(f), [(STARS_PAGE_OFFSET * ROW_HEIGHT) + 'px']);

  // An OLDER page lands (index 3 = older than 2 in this model's numbering) and every newer page's
  // offset moves down by its 15 extra rows. The endpoint is logical, so it is still page 0 row 0.
  S.Pages.insertPage(f.model, 3, {
    rows: ppageRows.pageRows(3, 25),
    olderCursor: null,
    newerCursor: 'c2',
    coverage: { sourcePosition: { kind: 'bytes', start: 25, end: 275 } },
  });
  f.spacer.style.height = (S.Pages.totalRows(f.model, { separator: true }) * ROW_HEIGHT) + 'px';
  S.Wire.relayout(f.c);

  const layout = S.Wire.layoutOf(f.c);
  const moved = S.Seam.paneRowOf(layout, anchor);
  assert.notEqual(moved, STARS_PAGE_OFFSET, 'the prepend really moved this endpoint');
  assert.equal(moved, 45);
  assert.deepEqual(ppageRows.rectTops(f), [(moved * ROW_HEIGHT) + 'px']);
  assert.equal(S.Scroller.restOf(f.c) < S.REST_PX, true, 'the band is shorter, so rest moved up');
  assert.equal(S.Wire.hasSelection(f.c.sessionId), true, 'the selection survived the relayout');

  S.Wire.detach(f.c);
});

S.test('seam rows get no rect, and unloaded content rows still do', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);

  // A drag from the last transcript row (page 0 row 9 -> pane 69) to the last painted row: the divider
  // (70) and the BREAK row (73) are gaps in the highlight, and rows 74/75 are painted rows the store
  // does not hold (they are still highlighted -- they will be loaded and copied).
  const from = ppageRows.cellAt(f, 69, 0, 1000);
  const to = ppageRows.cellAt(f, 75, 0, 1000);
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: from.x, clientY: from.y });
  ppageRows.dispatch(f.scroller, 'mousemove', { clientX: to.x, clientY: to.y });
  ppageRows.dispatch(f.scroller, 'mouseup', { clientX: to.x, clientY: to.y });

  const tops = ppageRows.rectTops(f);
  assert.equal(tops.includes((DIVIDER * ROW_HEIGHT) + 'px'), false, 'no rect on the divider row');
  assert.equal(tops.includes((73 * ROW_HEIGHT) + 'px'), false, 'no rect on a painted BREAK row');
  assert.deepEqual(tops, [69, 71, 72, 74, 75].map((row) => (row * ROW_HEIGHT) + 'px'),
    'one rect per content row, seam rows skipped');

  S.Wire.detach(f.c);
});

S.test('the layout carries the band\'s load-failed row and the painted store\'s residency', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);

  f.c._loadFailedRow = 68;
  assert.equal(S.Wire.layoutOf(f.c).loadFailedRow, 68);
  f.c._loadFailedRow = null;
  assert.equal(S.Wire.layoutOf(f.c).loadFailedRow, null);

  // Two frames from the REAL store: revision 2 revises from row 102, so 102/103 are no longer
  // resident even though the model still calls them painted rows (a hole the copy walk must load).
  S.Painted.noteFrame({ id: f.c.sessionId }, {
    epoch: 1, revision: 1, top: 104, pinned: PINNED, floor: 100, breaks: [], from: 100,
    rows: ['p100', 'p101', 'p102', 'p103'],
  });
  S.Painted.noteFrame({ id: f.c.sessionId }, {
    epoch: 1, revision: 2, revisedFrom: 102, top: 104, pinned: PINNED, floor: 100, breaks: [],
  });
  const layout = S.Wire.layoutOf(f.c);
  assert.equal(layout.paintedRows instanceof Set, true);
  assert.equal(layout.paintedRows.has(100), true);
  assert.equal(layout.paintedRows.has(101), true);
  assert.equal(layout.paintedRows.has(102), false, 'a revised row is not resident');

  S.Painted.drop(f.c.sessionId);
  assert.equal(S.Wire.layoutOf(f.c).paintedRows, null);
  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------

S.test('a same-cell click clears the selection, and the click reaches a bubble listener', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);
  const seen = [];
  f.container.addEventListener('mousedown', () => seen.push('container'));

  // A word is selected first (so "cleared" is observable), then a press and release in ONE cell.
  const word = ppageRows.cellAt(f, STARS_PAGE_OFFSET, 6, 1000);
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 2, clientX: word.x, clientY: word.y });
  assert.equal(ppageRows.rectsOf(f).length, 1);
  assert.equal(S.Wire.hasSelection(f.c.sessionId), true);

  const cell = ppageRows.cellAt(f, 62, 3, 1000);
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: cell.x, clientY: cell.y });
  assert.equal(S.Wire.hasSelection(f.c.sessionId), true, 'the press itself selects one cell');
  const up = ppageRows.dispatch(f.scroller, 'mouseup', { button: 0, clientX: cell.x, clientY: cell.y });
  assert.equal(up.stopped, false, 'mouseup is not stopped either');
  assert.equal(S.Wire.hasSelection(f.c.sessionId), false, 'same-cell release clears');
  assert.equal(ppageRows.rectsOf(f).length, 0, 'and the overlay is empty');
  assert.deepEqual(seen, ['container', 'container'], 'both presses propagated to a bubble listener');

  // A release in a DIFFERENT cell keeps the drag's selection.
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: cell.x, clientY: cell.y });
  ppageRows.dispatch(f.scroller, 'mousemove', { clientX: cell.x, clientY: ppageRows.cellAt(f, 63, 2, 1000).y });
  ppageRows.dispatch(f.scroller, 'mouseup', { clientX: cell.x, clientY: ppageRows.cellAt(f, 63, 2, 1000).y });
  assert.equal(S.Wire.hasSelection(f.c.sessionId), true);

  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------

S.test('detach removes the overlay and the listeners and re-enables both services', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);
  const overlay = ppageRows.overlayOf(f);
  assert.ok(overlay, 'attach mounts the overlay inside the scroller');
  assert.equal(f.scroller.listeners.get('pointerdown').length, 1);
  assert.equal(f.scroller.listeners.get('mousedown').length, 1);
  assert.equal(f.doc.listeners.get('mousemove').length, 1);
  assert.equal(f.doc.listeners.get('mouseup').length, 1);

  const at = ppageRows.cellAt(f, STARS_PAGE_OFFSET, 6, 1000);
  ppageRows.dispatch(f.scroller, 'pointerdown', { button: 0, clientX: at.x, clientY: at.y });
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 2, clientX: at.x, clientY: at.y });
  assert.equal(ppageRows.rectsOf(f).length, 1);

  S.Wire.detach(f.c);
  assert.equal(ppageRows.overlayOf(f), null, 'the overlay is gone');
  assert.equal(f.scroller.childNodes.includes(overlay), false);
  assert.equal(overlay.parentNode, null);
  assert.equal(ppageRows.rectsOf(f).length, 0);
  assert.equal(f.band._core._selectionService._enabled, true, 'the band selects again');
  assert.equal(f.live._core._selectionService._enabled, true, 'so does the live Terminal');
  for (const type of ['pointerdown', 'mousedown']) assert.equal(f.scroller.listeners.get(type).length, 0, type);
  for (const type of ['mousemove', 'mouseup']) assert.equal(f.doc.listeners.get(type).length, 0, type);
  assert.equal(S.Wire.hasSelection(f.c.sessionId), false);

  // With the listeners gone a later press cannot disable the services again.
  ppageRows.dispatch(f.scroller, 'pointerdown', { button: 0, clientX: at.x, clientY: at.y });
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 2, clientX: at.x, clientY: at.y });
  assert.equal(f.band._core._selectionService._enabled, true);
  assert.equal(f.live._core._selectionService._enabled, true);

  // attach/detach are idempotent per controller.
  S.Wire.detach(f.c);
  assert.equal(ppageRows.overlayOf(f), null);
});

// ------------------------------------------------------------------------------------------------

S.test('double-click selects a word, triple-click the row, and shift-click extends', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);
  const word = ppageRows.cellAt(f, STARS_PAGE_OFFSET, 6, 1000); // pane 60 = page 0 row 0 = 'hello world', col 6 = 'world'

  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 2, clientX: word.x, clientY: word.y });
  let rects = ppageRows.rectsOf(f);
  assert.equal(rects.length, 1);
  assert.equal(rects[0].style.left, (6 * CELL_WIDTH) + 'px', 'the word starts at its first character');
  assert.equal(rects[0].style.width, (5 * CELL_WIDTH) + 'px', '"world" is 5 cells (wordBounds is inclusive)');
  assert.equal(rects[0].style.top, (STARS_PAGE_OFFSET * ROW_HEIGHT) + 'px');
  assert.equal(rects[0].style.height, ROW_HEIGHT + 'px');
  // The word's own row must survive the mouseup a double click fires on some platforms.
  ppageRows.dispatch(f.scroller, 'mouseup', { button: 0, clientX: word.x, clientY: word.y });
  assert.equal(S.Wire.hasSelection(f.c.sessionId), true);

  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 3, clientX: word.x, clientY: word.y });
  rects = ppageRows.rectsOf(f);
  assert.equal(rects.length, 1, 'a triple click is one row, not one rect per word');
  assert.equal(rects[0].style.left, '0px');
  assert.equal(rects[0].style.width, (COLS * CELL_WIDTH) + 'px', 'the whole content row');

  // Shift-mousedown extends from the current anchor to the pressed cell, and is stopped.
  const next = ppageRows.cellAt(f, STARS_PAGE_OFFSET + 1, 2, 1000);
  const shift = ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, shiftKey: true, clientX: next.x, clientY: next.y });
  assert.equal(shift.stopped, true, 'a shift-mousedown is stopped so xterm cannot start its own selection');
  assert.equal(shift.prevented, true);
  rects = ppageRows.rectsOf(f);
  assert.equal(rects.length, 2, 'one rect per content row of the extended range');
  assert.equal(rects[0].style.top, (STARS_PAGE_OFFSET * ROW_HEIGHT) + 'px');
  assert.equal(rects[0].style.left, '0px', 'the anchor row is now the range start, so it spans from column 0');
  assert.equal(rects[0].style.width, (COLS * CELL_WIDTH) + 'px');
  assert.equal(rects[1].style.top, ((STARS_PAGE_OFFSET + 1) * ROW_HEIGHT) + 'px');
  assert.equal(rects[1].style.left, '0px');
  assert.equal(rects[1].style.width, (3 * CELL_WIDTH) + 'px', 'the head cell is column 2, inclusive');

  S.Wire.detach(f.c);
});

S.test('a press on a seam row snaps the selection to the next content row', (t) => {
  const f = ppageRows.fixture(t);
  S.Wire.attach(f.c);
  const onDivider = ppageRows.cellAt(f, DIVIDER, 3, 900);
  ppageRows.dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: onDivider.x, clientY: onDivider.y });
  const layout = S.Wire.layoutOf(f.c);
  assert.deepEqual(ppageRows.rectTops(f), [(S.Seam.paneRowOf(layout, { seg: 'p', index: 100, col: 0 }) * ROW_HEIGHT) + 'px']);
  assert.equal(ppageRows.rectTops(f)[0], (PAINT_FROM * ROW_HEIGHT) + 'px', 'the divider is not selectable');
  assert.equal(ppageRows.rectsOf(f)[0].style.left, '0px', 'and the snap lands at column 0');

  // Dragging upward from a seam row lands on the end of the row above it.
  const above = ppageRows.cellAt(f, DIVIDER - 1, 3, 900);
  const drag = ppageRows.dispatch(f.scroller, 'mousemove', { clientX: above.x, clientY: above.y });
  assert.equal(drag.stopped, false);
  assert.equal(ppageRows.rectTops(f).length > 0, true);
  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------

S.test('index.html is still frozen at its line count, with both script tags on the loader line', (t) => {
  const html = fs.readFileSync(S.INDEX_PATH, 'utf8');
  const lines = html.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  // A ceiling, not an exact pin: the file must not GROW past the count it had when the seam landed;
  // later extractions that shrink it are the point of the freeze, not a regression.
  assert.ok(lines.length <= 39449, `index.html must not grow a line (${lines.length} > 39449)`);

  const freeze = JSON.parse(fs.readFileSync(S.FREEZE_PATH, 'utf8'));
  // The freeze is a ceiling (file-size lint): a destination's own ledger may still hold an older, higher cap.
  assert.ok(lines.length <= freeze.files['public/index.html'], 'the file is within its frozen count (file-size lint)');

  // Locate the loader line by CONTENT, never by an index. The loader has moved under this test
  // before — the echo removal moved it
  // 2573 -> 2563, the asset vendoring moved it 2563 -> 2560, and the #usage-limit-chip strip
  // (a later move) moved it 2560 -> 2561 — and every move rotted the hardcoded `lines[N]` while the
  // invariants ON the line were intact. The case's subject is those invariants (both tags on ONE
  // line, wire after seam, the shared cache-busting suffix, the two size ceilings), so the line
  // must be FOUND, not counted to.
  const loaderLines = lines.filter((line) => line.includes('js/terminal/seam-selection-wire.js'));
  assert.equal(loaderLines.length, 1, `exactly one line loads the wire module (found ${loaderLines.length})`);
  const loader = loaderLines[0];
  const loaderIndex = lines.indexOf(loader);
  assert.ok(loader.includes('js/terminal/seam-selection.js'), 'the pure module loads on the same line as the wire');
  assert.ok(loader.includes('js/terminal/seam-selection-wire.js'), 'so does the wire');
  const seamAt = loader.indexOf('js/terminal/seam-selection.js');
  const wireAt = loader.indexOf('js/terminal/seam-selection-wire.js');
  assert.ok(wireAt > seamAt, 'a script tag only needs the script tags before it, and SeamSelectionWire reads SeamSelection at call time');
  assert.equal(loader.slice(seamAt).startsWith('js/terminal/seam-selection.js?v=__CTM_ASSET_EPOCH__'), true, 'same cache-busting as every other tag');
  assert.equal(loader.slice(wireAt).startsWith('js/terminal/seam-selection-wire.js?v=__CTM_ASSET_EPOCH__'), true);
  assert.equal(lines.slice(0, loaderIndex).join('\n').includes('seam-selection'), false, 'the loader line is the only line in the file that names either seam-selection script');
});

// ------------------------------------------------------------------------------------------------
// The hooks: the reader owns the overlay's life, and every hook is
// guarded, so a host that never loads the module -- or loads a broken one -- reads exactly as before.
// ------------------------------------------------------------------------------------------------

S.SCROLLER_PATH = path.join(S.__dirname, '..', 'public', 'js', 'history-scroller.js');
S.APP_SEAM_PATH = path.join(S.__dirname, '..', 'public', 'js', 'history-app-seam.js');
S.CSS_PATH = path.join(S.__dirname, '..', 'public', 'css', 'app.css');

S.test('hooks: mount attaches, unmount detaches, every extent write re-fits, and both are guarded', (t) => {
  // Functional half: the spacer setter reaches whatever `SeamSelectionWire` global exists at call time.
  const previous = globalThis.SeamSelectionWire;
  const seen = [];
  globalThis.SeamSelectionWire = {
    attach: (c) => seen.push(['attach', c]),
    detach: (c) => seen.push(['detach', c]),
    relayout: (c) => seen.push(['relayout', c]),
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.SeamSelectionWire;
    else globalThis.SeamSelectionWire = previous;
  });
  const bare = { spacerEl: { style: {} } }; // the setter's early path: no mounted reader at all
  S.Scroller.setSpacerHeightAnchored(bare, 100, 0);
  assert.deepEqual(seen, [['relayout', bare]], 'the height write is followed by a re-fit');
  assert.equal(bare.spacerEl.style.height, '100px', 'and the write itself is unchanged');

  // A missing module is a no-op: the reader never depends on the overlay.
  delete globalThis.SeamSelectionWire;
  S.Scroller.setSpacerHeightAnchored(bare, 120, 0);
  assert.equal(bare.spacerEl.style.height, '120px');

  // A BROKEN wire is swallowed by the wire, not by the reader: the guard belongs to the module's own
  // entry points, so a live `SeamSelectionWire` whose body throws still cannot reach the reader's
  // stack. Proven against the real module, with a controller whose layout blows up under `relayout`.
  globalThis.SeamSelectionWire = S.Wire;
  const hostile = ppageRows.fixture(t);
  S.Wire.attach(hostile.c);
  Object.defineProperty(hostile.c, '_transcriptModel', {
    configurable: true,
    get() { throw new Error('hostile layout'); },
  });
  assert.doesNotThrow(() => S.Wire.relayout(hostile.c), 'relayout catches its own body');
  assert.doesNotThrow(() => S.Scroller.setSpacerHeightAnchored(hostile.c, 140, 0), 'so the reader call site never sees it');
  assert.equal(hostile.c.spacerEl.style.height, '140px', 'and the write itself is unchanged');

  // Source half: the four guarded call sites, attributed to their enclosing function. Each is one call
  // inside the reader's own function -- the reader owns no wiring of its own.
  const scroller = ppageRows.sourceLines(S.SCROLLER_PATH);
  const hits = [];
  scroller.forEach((line, i) => {
    const m = /\bwire\.(attach|detach|relayout)\(c\)/.exec(line);
    if (m) hits.push({ fn: ppageRows.enclosingFunction(scroller, i), op: m[1] });
  });
  assert.deepEqual(hits, [
    { fn: 'setSpacerHeightAnchored', op: 'relayout' }, // the unmounted fallback write
    { fn: 'setSpacerHeightAnchored', op: 'relayout' }, // the anchored write
    { fn: 'mountScroller', op: 'attach' },
    { fn: 'unmountScroller', op: 'detach' },
  ]);
  // Each re-fit is the statement right after the write it belongs to; detach happens while the DOM is
  // still there (the overlay and its listeners are removed against a live scroller).
  const heightWrites = [];
  scroller.forEach((line, i) => { if (/c\.spacerEl\.style\.height = /.test(line)) heightWrites.push(i); });
  const relayouts = [];
  scroller.forEach((line, i) => { if (/\bwire\.relayout\(c\)/.test(line)) relayouts.push(i); });
  assert.equal(heightWrites.length, 2, 'both spacer-height writes are hooked');
  assert.deepEqual(relayouts, heightWrites.map((i) => i + 1), 'relayout is the next statement after each write');
  const detachAt = scroller.findIndex((line) => /\bwire\.detach\(c\)/.test(line));
  const nulledAt = scroller.findIndex((line) => /c\.el = null; c\.scrollEl = null;/.test(line));
  assert.ok(detachAt > 0 && nulledAt > detachAt, 'detach runs before the scroller DOM handles are dropped');
  const attachAt = scroller.findIndex((line) => /\bwire\.attach\(c\)/.test(line));
  const syncAt = scroller.findIndex((line) => /^\s+syncSkeleton\(c\);$/.test(line));
  assert.ok(syncAt > 0 && attachAt > syncAt, 'attach is the last thing mount does, after the skeleton is synced');
  assert.equal(/function seamCall\(/.test(scroller.join('\n')), false, 'the hooks are bare call sites, not a reader-side helper');
  assert.equal(/SeamSelectionWire[\s\S]{0,120}catch/.test(scroller.join('\n')), false, 'and the reader never guards the wire itself');
  // Every site is the same single line: guarded global lookup, function check, call.
  for (const line of scroller) {
    if (!/\bwire\.(attach|detach|relayout)\(c\)/.test(line)) continue;
    assert.ok(
      /globalThis\.SeamSelectionWire : null; if \(wire && typeof wire\.\w+ === 'function'\) wire\.\w+\(c\); \}/.test(line),
      'the hook is a single guarded call: ' + line.trim(),
    );
  }

  // The wire owns the guard: `attach`, `detach` and `relayout` each wrap their own body, with a stated
  // disposition (the silent-catch lint's exemption), so no hook site can throw into the reader.
  const wire = fs.readFileSync(S.WIRE_PATH, 'utf8');
  for (const op of ['attach', 'detach', 'relayout']) {
    const body = wire.slice(wire.indexOf('function ' + op + '(c) {')).split('\n');
    const tryAt = body.findIndex((line) => line.trim() === 'try {');
    const catchAt = body.findIndex((line) => /\} catch \{/.test(line));
    assert.ok(tryAt > 0 && tryAt <= 4, op + ' opens its own try at the top of its body');
    assert.ok(catchAt > tryAt, op + ' catches its own failure');
    assert.ok(body.slice(catchAt, catchAt + 4).some((line) => /expected:/.test(line)), op + ' states a disposition');
  }

  // renderTranscript records the band's load-failed row and re-fits the overlay at its end.
  const seam = ppageRows.sourceLines(S.APP_SEAM_PATH);
  const recordAt = seam.findIndex((line) => /c\._loadFailedRow = loadFailureCandidateRows \? topOffset : null;/.test(line));
  assert.ok(recordAt > 0, 'the load-failed row is recorded on the controller context');
  assert.equal(ppageRows.enclosingFunction(seam, recordAt), 'renderTranscript');
  const unshiftAt = seam.findIndex((line) => /segs\.seamRow\(segs\.SEAM_TEXT\.loadFailed, c\.termCols\)/.test(line));
  const decrementAt = seam.findIndex((line) => /^\s+topOffset -= 1;$/.test(line));
  assert.ok(unshiftAt > 0 && decrementAt > unshiftAt && recordAt > decrementAt, 'recorded after the row is unshifted and topOffset decremented');
  assert.ok(ppageRows.topOffsetReassignedAfter(seam, recordAt), 'and before the paint path overwrites topOffset');
  const relayoutAt = seam.findIndex((line) => /\bwire\.relayout\(c\)/.test(line));
  assert.ok(relayoutAt > 0 && ppageRows.enclosingFunction(seam, relayoutAt) === 'renderTranscript', 'the repaint re-fits the overlay');
  assert.ok(/SeamSelectionWire : null; if \(wire && typeof wire\.relayout === 'function'\) wire\.relayout\(c\); \}/.test(seam[relayoutAt]),
    'and the app-seam hook is the same single guarded line');
  const notifyAt = seam.findIndex((line) => /^\s+c\._notifySegmentChange\(\);$/.test(line));
  assert.ok(notifyAt > 0 && relayoutAt > notifyAt, 'at the very end of the render');

  // The overlay has a rule, and its containing block is the scroller.
  const css = fs.readFileSync(S.CSS_PATH, 'utf8');
  assert.ok(/\.ctm-seam-selection \{/.test(css), 'the overlay class is styled');
  assert.ok(/\.ctm-seam-selection-rect \{/.test(css), 'so is the rect class');
  const scrollerRule = /\.term-container \.ctm-term-scroller \{[\s\S]*?\}/.exec(css);
  assert.ok(scrollerRule && /position:\s*relative/.test(scrollerRule[0]), '.ctm-term-scroller is the overlay containing block');
});

// ================================================================================================
// Copy
//
// Every assertion below runs the REAL modules: the model (HistoryTranscriptPages), the pure copy walk
// (SeamSelection), the painted store, the clean-copy ladder (clean-copy-wire.js, loaded in a vm so its
// classic-script globals exist, exactly as tests/terminal-context-menu.test.js loads it) and the
// harness's own injected page fetch / clipboard / toast. Nothing here re-derives a rule the modules own.
// ================================================================================================



S.Segments = require('../../../public/js/history-segments.js');
S.HistorySeamRejoin = require('../../../public/js/history-seam-rejoin.js');
S.CleanCopyPure = require('../../../public/js/terminal/clean-copy.js');
S.CLEAN_COPY_WIRE_PATH = path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'clean-copy-wire.js');

// An unbroken run of `─` that long only ever comes from a seam row (SEAM_TEXT's own decoration).


// The live Terminal's viewport, one real row per line. Pane row 76 is live row PINNED (2).
S.LIVE_LINES = (() => {
  const out = [];
  for (let i = 0; i < LIVE_ROWS; i += 1) out.push('live row ' + i);
  return out;
})();

// The painted store's rows for indices 100..103, which the model's painted region draws in panes
// 71, 72, 74, 75 (73 is the BREAK at 102).
S.PAINTED_LINES = ['painted one', 'painted two', 'painted three', 'painted four'];

// clean-copy-wire.js, loaded the way the page loads it (a classic script over a real global object),
// with this file's wire as the `SeamSelectionWire` it reads -- plus the three globals the wire's copy
// walk resolves at call time. The clipboard is a recorder here so a test can assert what was written.
S.copyHarness = null;
S.savedCopyGlobals = null;

S.before(() => {
  S.copyHarness = ppageRows.buildCopyHarness();
  S.copyHarness.install();
});

// Every copy test owns its own clipboard/toast ledger.
S.test.beforeEach(() => {
  if (!S.copyHarness) return;
  S.copyHarness.toasts.length = 0;
  S.copyHarness.writes.length = 0;
});

S.after(() => {
  if (S.copyHarness) S.copyHarness.restore();
});

// ------------------------------------------------------------------------------------------------
// Fixture sanity: the painted store really draws PAINTED_LINES in the panes these tests use.
// ------------------------------------------------------------------------------------------------

S.test('fixture: the real painted store and the model agree on the pane rows the copy walks', (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  const layout = S.Wire.layoutOf(f.c);
  assert.equal(layout.paintedRows instanceof Set, true, 'the store has state, so residency is real');
  assert.deepEqual(Array.from(layout.paintedRows).sort((a, b) => a - b), [100, 101, 102, 103]);
  assert.equal(S.Seam.rowKindAt(layout, 71, null).kind, 'painted');
  assert.equal(S.Seam.rowKindAt(layout, 73, null).kind, 'break');
  assert.equal(S.Seam.rowKindAt(layout, 76, null).kind, 'live');
  assert.equal(S.Seam.rowKindAt(layout, 76, null).liveRow, PINNED);
  assert.equal(S.Seam.rowKindAt(layout, 70, null).kind, 'divider');
  const plan = S.Seam.copyPlan(layout, S.Seam.orderedRange(layout, { seg: 't', page: 0, row: 6, col: 0 }, { seg: 'l', row: PINNED + 1, col: COLS - 1 }));
  assert.deepEqual(plan.missing, { pages: [], painted: [] }, 'nothing in this range needs loading');
  // The divider (70) and the BREAK (73) each open a new run; the painted rows and the live rows are
  // contiguous content (no seam row between them), so 75/76 stay one run.
  assert.equal(plan.runs.length, 3, 'one run per seam-free stretch');
  assert.deepEqual(plan.runs.map((run) => run.length), [4, 2, 4]);
  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------

S.test('a cross-seam selection copies the transcript text then the live text, with no seam row in it', (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  // Pane 66 (page 0 row 6) down to pane 77 (live row PINNED + 1): transcript, divider (70), painted,
  // BREAK (73), painted, live.
  ppageRows.dragSelection(f, 66, 0, 77, COLS - 1);

  const shown = S.Wire.copyTextSync(f.c.sessionId, 'shown');
  assert.equal(shown.pending, undefined, 'nothing is missing, so this is a real result');
  assert.equal(shown.tier, 'shown');
  assert.deepEqual(shown.text.split('\n'), [
    'seventh row', 'eighth row', 'ninth row', 'tenth row',
    'painted one', 'painted two',
    'painted three', 'painted four',
    'live row 2', 'live row 3',
  ], 'pane order, seam rows dropped, transcript first and live last');

  // No seam row survives -- not the divider, not the BREAK, not any SEAM_TEXT wording.
  const seamStrings = [
    S.Segments.SEAM_TEXT.transcript,
    S.Segments.SEAM_TEXT.joinProven,
    S.Segments.SEAM_TEXT.joinOverlap(2, 1),
    S.Segments.SEAM_TEXT.joinUnproven,
    S.Segments.SEAM_TEXT.archive,
    S.Segments.SEAM_TEXT.loadFailed,
    S.Segments.seamRow(S.Segments.SEAM_TEXT.joinProven, COLS),
  ];
  for (const line of shown.text.split('\n')) {
    for (const seam of seamStrings) assert.equal(line.includes(seam), false, 'no seam row in the copy: ' + line);
    assert.equal(RULE_RUN_RE.test(line), false, 'no rule run in the copy: ' + line);
  }

  // The default flavour runs the same walk through the clean-copy ladder (here: no reply cache).
  const clean = S.Wire.copyTextSync(f.c.sessionId);
  assert.equal(clean.tier, 'screen', 'cleanRows applied');
  assert.equal(RULE_RUN_RE.test(clean.text), false);
  const order = ['seventh row', 'painted four', 'live row 3'].map((needle) => clean.text.indexOf(needle));
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], 'transcript, then painted, then live');
  assert.equal(clean.text.includes('divider'), false);

  assert.deepEqual(S.copyHarness.toasts, [], 'a synchronous copy shows no toast');
  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------

S.test('Cmd+C on a band-only selection that includes the divider takes the seam path and drops the divider', (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  const container = ppageRows.makeNode('div', f.doc);
  const id = f.c.sessionId;
  S.copyHarness.sandbox.installTerminalCleanCopy(f.live, container, id);

  // BAND ONLY: the drag never reaches the live pane, and the live Terminal holds no xterm selection.
  ppageRows.dragSelection(f, 66, 0, 72, COLS - 1);
  assert.equal(S.Wire.hasSelection(id), true);
  assert.equal(typeof f.live.hasSelection, 'undefined', 'xterm itself has no selection here');

  const event = ppageRows.copyEvent();
  ppageRows.fireOn(container, 'copy', event, true);
  assert.equal(event.immediates, 1, 'stopImmediatePropagation: xterm\'s own handler never sees it');
  assert.equal(event.prevented, true);
  assert.equal(event.stopped, true);
  const text = event.clipboardData.data['text/plain'];
  assert.equal(text, S.Wire.copyTextSync(id, 'clean').text, 'the seam path wrote the seam copy');
  assert.equal(text.includes(S.Segments.SEAM_TEXT.transcript), false, 'the divider is absent');
  assert.equal(RULE_RUN_RE.test(text), false, 'and so is every rule run');
  assert.deepEqual(text.split('\n'), ['seventh row', 'eighth row', 'ninth row', 'tenth row', 'painted one', 'painted two'],
    'per run at the cols-1 edge: short real rows stay separate, no divider');

  // The pref still applies -- OFF means the 'shown' flavour, still through the seam path.
  S.copyHarness.sandbox.localStorage.value = '0';
  const off = ppageRows.copyEvent();
  ppageRows.fireOn(container, 'copy', off, true);
  assert.equal(off.immediates, 1, 'the seam path still owns the event with the pref off');
  assert.equal(off.clipboardData.data['text/plain'], S.Wire.copyTextSync(id, 'shown').text);
  assert.deepEqual(off.clipboardData.data['text/plain'].split('\n'), ['seventh row', 'eighth row', 'ninth row', 'tenth row', 'painted one', 'painted two']);
  S.copyHarness.sandbox.localStorage.value = '1';

  assert.deepEqual(S.copyHarness.toasts, [], 'nothing to load, so no toast');
  S.Wire.detach(f.c);
});

S.test('a seam selection whose text is inside a reply copies the reply\'s own span', async (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  const sandbox = S.copyHarness.sandbox;
  sandbox._fetchConversationPage = async () => ({
    turns: [{ entries: [{ kind: 'answer', stableKey: 'k1', text: 'Some words before. seventh row eighth row ninth row. Some words after.' }] }],
  });
  const container = ppageRows.makeNode('div', f.doc);
  const id = f.c.sessionId;
  sandbox.installTerminalCleanCopy(f.live, container, id);
  // The install path starts the refresh; awaiting the module's own click path resolves the SAME
  // in-flight promise (its debounce), so the cache is warm before the copy event.
  await sandbox.terminalCopyReply(id);
  S.copyHarness.toasts.length = 0;

  ppageRows.dragSelection(f, 66, 0, 68, COLS - 1);
  const event = ppageRows.copyEvent();
  ppageRows.fireOn(container, 'copy', event, true);
  const result = S.Wire.copyTextSync(id, 'clean');
  assert.equal(result.tier, 'source', 'matched the reply source');
  assert.equal(event.clipboardData.data['text/plain'], result.text);
  assert.ok(result.text.includes('seventh row'), 'the copied text is the reply\'s own span: ' + JSON.stringify(result.text));
  assert.equal(RULE_RUN_RE.test(result.text), false);
  S.Wire.detach(f.c);
});

// ------------------------------------------------------------------------------------------------

S.test('the context menu enables Copy for a seam-only selection and its action copies the transcript text', async (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  const sandbox = S.copyHarness.sandbox;
  const id = f.c.sessionId;
  ppageRows.dragSelection(f, 66, 0, 77, COLS - 1);

  // `terminalCleanCopyMenuEntries` is internal; the page builds the menu through these two exports.
  const entries = sandbox.terminalContextMenuItems(f.live, id, { clientY: S.BAND_RECT.top + 5 });
  const byAction = {};
  for (const entry of entries) byAction[entry.action] = entry;
  assert.equal(byAction.copy.enabled, true, 'Copy is enabled by the seam selection alone');
  assert.equal(byAction['copy-as-shown'].enabled, true);
  assert.equal(byAction['copy-as-markdown'].enabled, false, 'markdown is not a source match');
  assert.equal(byAction['copy-reply'].enabled, false);

  // The whole menu, in order: a selection leads with the copy items.
  const items = sandbox.terminalContextMenuItems(f.live, id, { clientY: S.BAND_RECT.top + 5 });
  assert.equal(items[0].action, 'copy');

  assert.equal(sandbox.terminalCleanCopyMenuAction('copy', f.live, id), true);
  await ppageRows.settle();
  assert.equal(S.copyHarness.writes.length, 1, 'the action wrote once');
  assert.equal(S.copyHarness.writes[0].plain, S.Wire.copyTextSync(id, 'clean').text, 'the cross-seam text');

  assert.equal(sandbox.terminalCleanCopyMenuAction('copy-as-shown', f.live, id), true);
  await ppageRows.settle();
  assert.equal(S.copyHarness.writes[1].plain, S.Wire.copyTextSync(id, 'shown').text);
  S.Wire.detach(f.c);
});

S.test('a selection over an unloaded page loads it nearest-first and copies its text', async (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  const calls = ppageRows.installPageFetch(f);
  t.after(() => { globalThis.HistoryPageFetch = undefined; });

  // Pane 28..77: two virtual pages above the oldest known one (the estimate), then pages 2..0,
  // the painted rows and two live rows.
  ppageRows.dragSelection(f, 28, 0, 77, COLS - 1);
  const pending = S.Wire.copyTextSync(f.c.sessionId);
  assert.equal(pending.pending, true, 'the copy event must load first');
  assert.ok(pending.missingRows > 0, 'the toast count is real: ' + pending.missingRows);

  // The plan the drag itself produced: the same endpoints, hit-tested the same way.
  const layoutBefore = S.Wire.layoutOf(f.c);
  const startEndpoint = S.Seam.endpointAt(layoutBefore, 28, 0, 'down');
  const endEndpoint = S.Seam.endpointAt(layoutBefore, 77, COLS - 1, 'down');
  const pagePlan = S.Seam.copyPlan(layoutBefore, S.Seam.orderedRange(layoutBefore, startEndpoint, endEndpoint));
  assert.deepEqual(pagePlan.missing.painted, [], 'the painted rows are all resident');
  assert.equal(pagePlan.missing.pages.length, 2, 'two virtual pages are unloaded');

  const before = S.copyHarness.writes.length;
  const result = await S.Wire.copyAsync(f.c.sessionId, 'shown');
  assert.deepEqual(result, { ok: true }, 'the copy completed');
  assert.equal(S.copyHarness.writes.length, before + 1);
  assert.equal(S.copyHarness.toasts.length, 1, 'exactly one toast');
  assert.equal(S.copyHarness.toasts[0], 'Loading ' + pending.missingRows + ' rows to copy…');

  // Nearest-first = ascending page index (page 0 is the newest end of the transcript).
  assert.ok(calls.length >= 2, 'both virtual pages were requested: ' + calls.length);
  const indices = calls.map((call) => call.index);
  assert.deepEqual(indices, indices.slice().sort((a, b) => a - b), 'ascending: nearest the live end first');
  assert.deepEqual(indices, pagePlan.missing.pages, 'exactly the pages the walk named, in its own order');

  const text = S.copyHarness.writes[before].plain;
  assert.ok(text.includes('p' + indices[0] + '-0'), 'the landed page is in the copy: ' + JSON.stringify(text.slice(0, 200)));
  assert.ok(text.includes('live row 3'), 'and the live text is still there');
  assert.equal(RULE_RUN_RE.test(text), false);
  S.Wire.detach(f.c);
});

// The residency rule the defect needed. A page a copy is loading is pinned on
// the model (`copyHold`), because the landing that inserts it evicts against the viewport window in
// the same call -- and a page loaded for a copy is outside that window.
S.test('a page in copyHold survives evict with a window that excludes it, and is evicted without the hold', (t) => {
  const f = ppageRows.copyFixture(t);
  const page = 3; // one page older than the resident run 2..0, i.e. outside the window below
  const window = () => ({ topRow: S.Pages.rangeOfPage(f.model, 0).from, bottomRow: S.Pages.rangeOfPage(f.model, 0).to });
  const bed = {
    rows: ppageRows.pageRows(page, 10), olderCursor: 'c' + page, newerCursor: 'c' + (page - 1),
    coverage: { sourcePosition: { kind: 'bytes', start: page * 10, end: page * 10 + 100 } },
  };

  // No hold: the same window drops the page (so the case below is the hold doing the work).
  S.Pages.insertPage(f.model, page, Object.assign({}, bed));
  assert.equal(f.model.pages.has(page), true, 'the page is resident before the eviction');
  const first = S.Pages.evict(f.model, window());
  assert.equal(f.model.pages.has(page), false, 'without the hold the window evicts it');
  assert.equal(first.includes(page), true, 'and the eviction reports it: ' + JSON.stringify(first));

  // With the hold, the identical eviction keeps it -- and reports no eviction for it. `copyHold` is
  // created by the copy itself (seam-selection-wire.js `holdPages`), so a fresh model has none.
  S.Pages.insertPage(f.model, page, Object.assign({}, bed));
  f.model.copyHold = new Set([page]);
  const second = S.Pages.evict(f.model, window());
  assert.equal(f.model.pages.has(page), true, 'copyHold pins the page through evict');
  assert.equal(second.includes(page), false, 'and evict does not report it evicted: ' + JSON.stringify(second));

  // The hold is per page: releasing it makes the page evictable again (no rule changed).
  f.model.copyHold.delete(page);
  const third = S.Pages.evict(f.model, window());
  assert.equal(f.model.pages.has(page), false, 'a released page evicts as usual');
  assert.equal(third.includes(page), true, 'and evict reports it again');
  S.Wire.detach(f.c);
});

S.test('copyAsync copies a page whose own landing evicts it, and releases the hold afterwards', async (t) => {
  const f = ppageRows.copyFixture(t);
  S.Wire.attach(f.c);
  const calls = ppageRows.installPageFetch(f, 'evict');
  t.after(() => { globalThis.HistoryPageFetch = undefined; });

  ppageRows.dragSelection(f, 28, 0, 77, COLS - 1);
  const pending = S.Wire.copyTextSync(f.c.sessionId);
  assert.equal(pending.pending, true, 'the copy event must load first');

  const before = S.copyHarness.writes.length;
  const result = await S.Wire.copyAsync(f.c.sessionId, 'shown');
  assert.deepEqual(result, { ok: true }, 'the copy completed: the landed pages survived their landing');
  assert.equal(S.copyHarness.writes.length, before + 1);
  assert.equal(S.copyHarness.toasts.length, 1, 'exactly one toast, and it is the load toast');
  assert.equal(S.copyHarness.toasts[0], 'Loading ' + pending.missingRows + ' rows to copy…');

  // The page the landing's window evicted is in the copy: its own rows were read back off the model
  // (the selection starts mid-page, so only its oldest rows are selected).
  const text = S.copyHarness.writes[before].plain;
  assert.ok(calls.length >= 2, 'both virtual pages were requested: ' + calls.length);
  const last = calls[calls.length - 1].index;
  assert.ok(text.includes('p' + last + '-9'), 'page ' + last + ' is in the copy: ' + JSON.stringify(text.slice(0, 120)));
  assert.equal(f.model.copyHold.size, 0, 'the hold is empty once the copy settled');
  assert.equal(f.model.pages.has(last), true, 'and the page it loaded is still resident');
  S.Wire.detach(f.c);
});