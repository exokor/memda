'use strict';
const S = require('../state');
const assert = require('node:assert');
const fs = require('node:fs');
const LIVE_ROWS = 40;
const PINNED = 2;
const COLS = 20;
const ROW_HEIGHT = 17;
const CELL_WIDTH = 8;
const WORD_SEPARATORS = " ()[]{}',\"`";
const vm = require('node:vm');



function pageRows(page, count) {
  if (page === 0) return S.PAGE0_ROWS.slice(0, count);
  const out = [];
  for (let i = 0; i < count; i += 1) out.push('p' + page + '-' + i);
  return out;
}

function makeModel() {
  const model = S.Pages.createModel({ pageRows: 10, liveRows: LIVE_ROWS });
  for (let index = 2; index >= 0; index -= 1) {
    S.Pages.insertPage(model, index, {
      rows: pageRows(index, 10),
      olderCursor: index === 2 ? 'older' : 'c' + index,
      newerCursor: index === 0 ? null : 'c' + (index - 1),
      coverage: { sourcePosition: { kind: 'bytes', start: S.STARTS[index], end: S.STARTS[index] + 100 } },
    });
  }
  model.painted = { epoch: 1, join: 100, top: 104, pinned: PINNED, revision: 1, breaks: [{ at: 102, reason: 'gap' }] };
  return model;
}

// ------------------------------------------------------------------------------------------------
// A hand-rolled DOM. Just the four things the wire uses on a node -- style, appendChild/removeChild,
// getBoundingClientRect, add/removeEventListener -- plus a real capture/target/bubble dispatch.
// ------------------------------------------------------------------------------------------------

function makeNode(tag, doc) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    style: {},
    childNodes: [],
    parentNode: null,
    ownerDocument: doc || null,
    clientWidth: 0,
    clientHeight: 0,
    rect: { top: 0, left: 0, width: 0, height: 0 },
    listeners: new Map(),
  };
  node.appendChild = (child) => { child.parentNode = node; node.childNodes.push(child); return child; };
  node.removeChild = (child) => {
    const at = node.childNodes.indexOf(child);
    assert.notEqual(at, -1, 'removeChild of a node that is not a child');
    node.childNodes.splice(at, 1);
    child.parentNode = null;
    return child;
  };
  node.addEventListener = (type, fn, options) => {
    const list = node.listeners.get(type) || [];
    list.push({ fn, capture: !!(options === true || (options && options.capture)) });
    node.listeners.set(type, list);
  };
  node.removeEventListener = (type, fn) => {
    const list = node.listeners.get(type) || [];
    const at = list.findIndex((entry) => entry.fn === fn);
    if (at >= 0) list.splice(at, 1);
    node.listeners.set(type, list);
  };
  node.getBoundingClientRect = () => Object.assign({}, node.rect);
  return node;
}

function makeDocument() {
  const doc = makeNode('#document', null);
  doc.ownerDocument = null;
  doc.createElement = (tag) => makeNode(tag, doc);
  return doc;
}

function fireOn(node, type, event, capture) {
  for (const entry of (node.listeners.get(type) || []).slice()) {
    if (entry.capture !== capture) continue;
    entry.fn(event);
    if (event.stopped) return;
  }
}

// The three phases, in order: document-to-target capture, the target itself, then target-to-document
// bubble. `stopPropagation` therefore stops a listener that a later phase would have run.
function dispatch(target, type, detail) {
  const event = Object.assign({ type, stopped: false, prevented: false }, detail || {});
  event.stopPropagation = () => { event.stopped = true; };
  event.preventDefault = () => { event.prevented = true; };
  const chain = [];
  for (let node = target; node; node = node.parentNode) chain.push(node);
  const doc = chain[chain.length - 1].ownerDocument;
  const towardTarget = (doc ? chain.concat([doc]) : chain).reverse().slice(0, chain.length);
  for (const node of towardTarget.slice(0, towardTarget.length - 1)) {
    fireOn(node, type, event, true);
    if (event.stopped) return event;
  }
  fireOn(target, type, event, true);
  if (event.stopped) return event;
  fireOn(target, type, event, false);
  if (event.stopped) return event;
  for (const node of chain.slice(1).concat(doc ? [doc] : [])) {
    fireOn(node, type, event, false);
    if (event.stopped) return event;
  }
  return event;
}

// ------------------------------------------------------------------------------------------------
// Scheduler + fixture
// ------------------------------------------------------------------------------------------------

// The primitive `public/js/core/frame-slot.js` publishes as a global: one pending frame per
// (owner, slotKey), latest callback wins. The wire must go through it (a bare requestAnimationFrame
// call site is what bin/raf-site-lint.js forbids), so the drag is driven by pumping frames here.
function installScheduler() {
  const pending = new Map();
  let nextId = 1;
  globalThis.requestOwnerFrame = (owner, slotKey, fn) => {
    if (!owner || typeof fn !== 'function') return 0;
    const key = String(slotKey);
    owner[key + 'Fn'] = fn;
    if (owner[key]) return owner[key];
    const id = nextId++;
    pending.set(id, { owner, key });
    owner[key] = id;
    return id;
  };
  globalThis.cancelOwnerFrame = (owner, slotKey) => {
    if (!owner) return false;
    const key = String(slotKey);
    const id = owner[key];
    owner[key] = 0;
    owner[key + 'Fn'] = null;
    if (id) pending.delete(id);
    return !!id;
  };
  return {
    pending: () => pending.size,
    pump(limit = 50) {
      let ran = 0;
      while (pending.size > 0 && ran < limit) {
        const batch = Array.from(pending.entries());
        pending.clear();
        for (const [, entry] of batch) {
          const fn = entry.owner[entry.key + 'Fn'];
          entry.owner[entry.key] = 0;
          if (typeof fn === 'function') { fn(); ran += 1; }
        }
      }
      return ran;
    },
  };
}

function makeTerm() {
  const service = {
    _enabled: true,
    disabled: 0,
    cleared: 0,
    disable() { this._enabled = false; this.disabled += 1; this.cleared += 1; },
    enable() { this._enabled = true; },
  };
  return {
    cols: COLS,
    rows: LIVE_ROWS,
    options: { wordSeparator: WORD_SEPARATORS },
    _core: {
      _selectionService: service,
      _renderService: { dimensions: { css: { cell: { width: CELL_WIDTH, height: ROW_HEIGHT } } } },
    },
    buffer: { active: { getLine: () => ({ getCell: () => ({ getChars: () => ' ' }) }) } },
    _selectionService: service,
  };
}

function makeController() {
  const doc = makeDocument();
  const container = makeNode('div', doc);
  const scroller = makeNode('div', doc);
  scroller.className = 'ctm-term-scroller';
  scroller.rect = Object.assign({}, S.BAND_RECT);
  scroller.clientWidth = S.BAND_RECT.width;
  container.appendChild(scroller);
  const spacer = makeNode('div', doc);
  spacer.style.height = S.SPACER_PX + 'px';
  const writes = [];
  let top = 0;
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    enumerable: true,
    get: () => top,
    set: (value) => { top = Number(value) || 0; writes.push(top); },
  });
  const band = makeTerm();
  const live = makeTerm();
  const model = makeModel();
  const c = {
    sessionId: 'sess-' + (S.sessionSeq += 1),
    rowHeight: ROW_HEIGHT,
    termCols: COLS,
    scrollEl: scroller,
    spacerEl: spacer,
    term: band,
    _transcriptModel: model,
    _loadFailedRow: null,
    getLive: () => ({ term: live }),
  };
  return { c, doc, container, scroller, spacer, band, live, model, writes };
}

// Every test owns its controller and always detaches: a failed assertion must not leave a live
// selection in the module's per-controller map for a later test to find via hasSelection(sessionId).
function fixture(t) {
  const f = makeController();
  t.after(() => { try { S.Wire.detach(f.c); } catch { /* expected: a test that already detached its fixture */ } });
  return f;
}

function overlayOf(f) { return f.scroller.childNodes.find((node) => node.className === 'ctm-seam-selection') || null; }
function rectsOf(f) {
  const overlay = overlayOf(f);
  return overlay ? overlay.childNodes.filter((node) => node.className === 'ctm-seam-selection-rect') : [];
}
function rectTops(f) { return rectsOf(f).map((rect) => rect.style.top); }

// Inverted: put the scroller at `scrollTop` and return the client point that hit-tests to
// (paneRow, col) there. Positioning the fixture is not one of the DRAG's writes, so it is not recorded.
function cellAt(f, paneRow, col, scrollTop) {
  if (scrollTop !== undefined) {
    f.scroller.scrollTop = scrollTop;
    f.writes.length = 0;
  }
  return {
    x: S.BAND_RECT.left + col * CELL_WIDTH,
    y: S.BAND_RECT.top + paneRow * ROW_HEIGHT - f.scroller.scrollTop,
  };
}

function sourceLines(file) { return fs.readFileSync(file, 'utf8').split('\n'); }
// The nearest preceding top-level `function` declaration is the enclosing one (the hook calls sit in
// module-scope functions, the same way tests/history-app-seam-anchor.test.js attributes its hits).
function enclosingFunction(lines, index) {
  for (let j = index; j >= 0; j -= 1) { const m = /^\s*(?:async\s+)?function\s+([\w$]+)/.exec(lines[j]); if (m) return m[1]; }
  return '?';
}

// The first `topOffset = ` reassignment after the recording line -- the paint path's `topOffset = paint.docRow`.
function topOffsetReassignedAfter(lines, index) {
  for (let j = index + 1; j < lines.length; j += 1) {
    if (/\btopOffset = /.test(lines[j])) return true;
    if (/^\s+function /.test(lines[j])) return false;
  }
  return false;
}

// `cellsInRange`'s own contract: getLine(y) -> getCell(x) -> { getChars(), getWidth() }.
function liveBufferOf(lines) {
  return {
    active: {
      getLine: (y) => {
        const text = Array.isArray(lines) ? lines[y] : undefined;
        if (text === undefined) return null;
        return {
          getCell: (x) => {
            const ch = x < text.length ? text[x] : ' ';
            return { getChars: () => ch, getWidth: () => 1 };
          },
        };
      },
    },
  };
}

// The store state the reader would have received (same shape as the test's two frames).
function installPaintedStore(sessionId) {
  S.Painted.noteFrame({ id: sessionId }, {
    epoch: 1, revision: 1, top: 104, pinned: PINNED, floor: 100, breaks: [{ at: 102, reason: 'gap' }],
    from: 100, rows: S.PAINTED_LINES.slice(),
  });
}

// A copy-test fixture: the controller, plus a real live screen, a real painted store and (when a
// test needs it) the landing's own cut record.
function copyFixture(t, options) {
  const opts = options || {};
  const f = fixture(t);
  t.after(() => S.Painted.drop(f.c.sessionId));
  f.live.buffer = liveBufferOf(opts.liveLines || S.LIVE_LINES);
  if (opts.painted !== false) installPaintedStore(f.c.sessionId);
  if (opts.cut) f.c._continuousCut = opts.cut;
  return f;
}

// One drag from (startRow, startCol) to (endRow, endCol) -- the only way a selection exists.
function dragSelection(f, fromRow, fromCol, toRow, toCol) {
  const from = cellAt(f, fromRow, fromCol, 1000);
  const to = cellAt(f, toRow, toCol, 1000);
  dispatch(f.scroller, 'pointerdown', { button: 0, clientX: from.x, clientY: from.y });
  dispatch(f.scroller, 'mousedown', { button: 0, detail: 1, clientX: from.x, clientY: from.y });
  dispatch(f.scroller, 'mousemove', { clientX: to.x, clientY: to.y });
  dispatch(f.scroller, 'mouseup', { clientX: to.x, clientY: to.y });
  assert.equal(S.Wire.hasSelection(f.c.sessionId), true, 'the drag really selected something');
}

function countOccurrences(text, needle) { return String(text).split(needle).length - 1; }

// The clipboard event a Cmd+C delivers: both flavours land on `clipboardData`, and the stop is
// observable (a real propagation result like the file's `dispatch`).
function copyEvent() {
  const event = {
    type: 'copy',
    stopped: false,
    prevented: false,
    immediates: 0,
    clipboardData: { data: {}, setData(type, value) { this.data[type] = value; } },
  };
  event.stopPropagation = () => { event.stopped = true; };
  event.preventDefault = () => { event.prevented = true; };
  event.stopImmediatePropagation = () => { event.immediates += 1; };
  return event;
}

// One macrotask, so the fire-and-forget `copyAsync` a menu action starts has settled.
function settle() { return new Promise((resolve) => { setImmediate(resolve); }); }

function buildCopyHarness() {
  const writes = [];
  const toasts = [];
  const sandbox = {
    console,
    localStorage: { value: '1', getItem() { return this.value; }, setItem() {} },
    TerminalCleanCopy: S.CleanCopyPure,
    CtmClientPlatform: { copyText: async () => ({ ok: true }) },
    document: null,
    showToast: (message) => toasts.push(message),
  };
  sandbox.SeamSelectionWire = S.Wire;
  vm.createContext(sandbox);
  new vm.Script(fs.readFileSync(S.CLEAN_COPY_WIRE_PATH, 'utf8'), { filename: 'clean-copy-wire.js' }).runInContext(sandbox);
  return {
    sandbox,
    writes,
    toasts,
    // The wire is loaded as a classic script that owns its own `root`; the node module under test has
    // node's globalThis. This is the one seam between them, exactly as the browser has none.
    install() {
      S.savedCopyGlobals = {
        fromRows: globalThis.terminalCleanCopyFromRows,
        cells: globalThis.terminalCellsInRange,
        writer: globalThis.terminalWriteClipboard,
        toast: globalThis.showToast,
        pageFetch: globalThis.HistoryPageFetch,
      };
      globalThis.terminalCleanCopyFromRows = sandbox.terminalCleanCopyFromRows;
      globalThis.terminalCellsInRange = sandbox.terminalCellsInRange;
      globalThis.terminalWriteClipboard = async (plain, html) => { writes.push({ plain, html }); return true; };
      globalThis.showToast = (message) => toasts.push(message);
    },
    restore() {
      if (!S.savedCopyGlobals) return;
      globalThis.terminalCleanCopyFromRows = S.savedCopyGlobals.fromRows;
      globalThis.terminalCellsInRange = S.savedCopyGlobals.cells;
      globalThis.terminalWriteClipboard = S.savedCopyGlobals.writer;
      globalThis.showToast = S.savedCopyGlobals.toast;
      globalThis.HistoryPageFetch = S.savedCopyGlobals.pageFetch;
      S.savedCopyGlobals = null;
    },
  };
}


// The reader's own request shape (history-page-fetch.js `planPageFetch` + `fetchTranscriptPage`), with
// the page landing in the model the way a real landing does. Records every call, in order.
function installPageFetch(f, behaviour) {
  const calls = [];
  const aborts = [];
  globalThis.HistoryPageFetch = {
    planPageFetch: (c, index) => ({ cursor: 'cur-' + index, direction: 'older', maxRows: 10 }),
    // The reader's own abort helper (history-page-fetch.js:57): the copy calls it to take over an
    // index the reader already has in flight.
    abortTranscriptPage: (c, index) => {
      aborts.push(index);
      if (c._transcriptAborters) c._transcriptAborters.delete(index);
    },
    fetchTranscriptPage: async (c, index, cursor, direction, opts) => {
      calls.push({ index, cursor, direction, opts });
      if (behaviour === 'fail') return { ok: false, error: new Error('stubbed failure') };
      // The real dedupe (history-page-fetch.js:117): an index the reader already has in flight
      // reports ok with NO rows loaded. A copy that does not take the fetch over sees exactly this.
      if (behaviour === 'dedupe' && c._transcriptAborters && c._transcriptAborters.has(index)) {
        return { ok: true, rows: 0 };
      }
      S.Pages.insertPage(f.model, index, {
        rows: pageRows(index, 10),
        olderCursor: index > 4 ? null : 'c' + index,
        newerCursor: 'c' + (index - 1),
        coverage: { sourcePosition: { kind: 'bytes', start: index * 10, end: index * 10 + 100 } },
      });
      if (behaviour === 'evict') {
        // The REAL landing morph (history-app-seam.js:228-236 / history-seam-rejoin.js:249-255): the
        // insert is followed, in the same synchronous call, by `Pages.evict` against the viewport's
        // row window. The window here spans the resident run (pages 2..0), i.e. it is the reader's
        // window, not the loaded page's -- a page loaded FOR A COPY lies outside it.
        S.Pages.evict(f.model, {
          topRow: S.Pages.rangeOfPage(f.model, 2).from,
          bottomRow: S.Pages.rangeOfPage(f.model, 0).to,
        });
      }
      f.spacer.style.height = (S.Pages.totalRows(f.model, { separator: true }) * ROW_HEIGHT) + 'px';
      S.Wire.relayout(f.c);
      return { ok: true, rows: 10 };
    },
  };
  return calls;
}

// ------------------------------------------------------------------------------------------------
// The join's live row reaches the wire through the REAL cutRecord
// ------------------------------------------------------------------------------------------------

// The join half of a landing, as `joinSeamPage` returns it: `proved()` carries verified/hidden/below,
// the overlap candidates carry the live row the match started at.
function joinedWith(liveRow) {
  return {
    join: { kind: 'overlap', by: null, run: 1, overlap: 2, repeat: 2, extra: 0, reason: null, verified: true, hidden: 0, below: 0, liveRow },
    cut: null, cutRow: 9, cutPage: 0, painted: null, from: 0, timeFrom: null, skipped: 0, diag: null, anchor: null,
  };
}
exports.pageRows = pageRows;
exports.makeModel = makeModel;
exports.makeNode = makeNode;
exports.makeDocument = makeDocument;
exports.fireOn = fireOn;
exports.dispatch = dispatch;
exports.installScheduler = installScheduler;
exports.makeTerm = makeTerm;
exports.makeController = makeController;
exports.fixture = fixture;
exports.overlayOf = overlayOf;
exports.rectsOf = rectsOf;
exports.rectTops = rectTops;
exports.cellAt = cellAt;
exports.sourceLines = sourceLines;
exports.enclosingFunction = enclosingFunction;
exports.topOffsetReassignedAfter = topOffsetReassignedAfter;
exports.liveBufferOf = liveBufferOf;
exports.installPaintedStore = installPaintedStore;
exports.copyFixture = copyFixture;
exports.dragSelection = dragSelection;
exports.countOccurrences = countOccurrences;
exports.copyEvent = copyEvent;
exports.settle = settle;
exports.buildCopyHarness = buildCopyHarness;
exports.installPageFetch = installPageFetch;
exports.joinedWith = joinedWith;
