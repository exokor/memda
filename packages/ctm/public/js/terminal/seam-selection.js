'use strict';

// Reader cross-seam selection -- the pure model.
// NO DOM, no xterm import, no clock, no timers, no I/O, no
// globals beyond the UMD root. Loaded as the browser global `SeamSelection` (script tag) and as
// `require` under node (tests), the same UMD shape as `public/js/terminal/clean-copy.js`.
//
// One selection, two coordinate spaces
// * logical Endpoints -- `{ seg:'t', page, row, col }` (a transcript page row, `row` measured inside
// its page), `{ seg:'p', index, col }` (a painted-store index) or `{ seg:'l', row, col }` (a live
// viewport row, `row >= pinned`)
// * the reader's single PANE ROW space -- one integer per row of the whole reader, what hit-testing
// and the highlight overlay both use.
//
// The band (transcript rows, the divider, painted rows) occupies pane rows `[0, spacerRows)`; the live
// screen below it starts at pane row `spacerRows` (live row `pinned`, whose first `pinned` rows sit
// hidden under the band). `spacerRows` is the ONE layout number (`Pages.totalRows(model,
// {separator:true})`); every other number here comes from the existing `HistoryTranscriptPages`
// exports passed in as `layout.pages` -- `offsetOfPage`, `rangeOfPage`, `pageAtRow`, `dividerRow`,
// `paintedRange`, `paintedEntry`, `paintedOffset`, `totalRows`. Nothing is re-derived.
//
// Seam rows -- the divider, a painted break, the page-failed row -- are never highlighted and never
// copied: every copy run is split at them. The column pair on every segment and RowRef is
// INCLUSIVE: `[fromCol, toCol]` are cell columns inside the row.
//
// Two optional layout fields the signature leaves to the caller (they carry data the pure layout
// cannot see, never layout arithmetic)
// * `layout.loadFailedRow` -- the band's one load-failed seam row
// `rowKindAt`'s explicit third argument wins when it is not `undefined`.
// * `layout.paintedRows` -- the resident painted-store indices (a Set, array or predicate). Absent
// means "every painted row in the window is resident", which is what the pure model can honestly
// claim; it is what makes `painted-missing` and `copyPlan.missing.painted` reachable.
(function initSeamSelection(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SeamSelection = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildSeamSelection() {
  // The copy refuses to load more than this many pages, rather than block for hours. A chosen
  // bound (the retry ladder's worst case is 4 attempts x 15 s per page), never a measurement.
  const MAX_COPY_LOAD_PAGES = 64;
  // Xterm's default `wordSeparator`, exactly as the build we ship sets it. Source
  // `public/js/vendor/xterm-6.0.0-ctm.js` (single-line bundle, line 1) ships the option default
  // `wordSeparator:" {}',\"`"` -- 11 characters: space   { } ', " and a backtick.
  // (the spec's prose pins a 9-character set, which does not match the vendored build; this tracks the
  // build.) may still pass the terminal's own `options.wordSeparator` through `wordBounds`.
  const WORD_SEPARATORS = " ()[]{}',\"`";
  // The row classes that are UI chrome, not content -- never highlighted, never copied.
  const SEAM_KINDS = new Set(['divider', 'break', 'loadFailed']);

  // ---------------------------------------------------------------------------------------------
  // Small numeric/layout helpers
  // ---------------------------------------------------------------------------------------------

  // A strict integer coercion: booleans, null, undefined and '' are NOT numbers (Number(null) is 0).
  function toInt(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }

  function clampInt(value, lo, hi) {
    return Math.max(lo, Math.min(hi, value));
  }

  function pagesOf(layout) {
    return layout == null ? null : layout.pages;
  }

  function modelOf(layout) {
    return layout == null ? null : layout.model;
  }

  // The band's height in rows -- the ONE layout number. The separator tail is the divider row
  // plus the painted rows below it (`painted: false` is for the scrollbar's own segment, not this).
  function spacerRows(layout) {
    const pages = pagesOf(layout);
    const model = modelOf(layout);
    if (!pages || !model || typeof pages.totalRows !== 'function') return 0;
    const rows = toInt(pages.totalRows(model, { separator: true }));
    return rows === null || rows < 0 ? 0 : rows;
  }

  function pinnedOf(layout) {
    const pinned = toInt(layout && layout.pinned);
    return pinned === null || pinned < 0 ? 0 : pinned;
  }

  function liveRowsOf(layout) {
    const live = toInt(layout && layout.liveRows);
    return live === null || live < 0 ? 0 : live;
  }

  // The live rows the pane can show: the hidden `pinned` rows are not part of the pane.
  function liveSpan(layout) {
    return Math.max(0, liveRowsOf(layout) - pinnedOf(layout));
  }

  function paneRowCount(layout) {
    return spacerRows(layout) + liveSpan(layout);
  }

  function colCount(layout) {
    const cols = toInt(layout && layout.cols);
    return cols === null || cols < 0 ? 0 : cols;
  }

  function clampCol(layout, col) {
    const cols = colCount(layout);
    const value = toInt(col);
    const c = value === null ? 0 : value;
    if (cols <= 0) return Math.max(0, c);
    return clampInt(c, 0, cols - 1);
  }

  // `explicit !== undefined` wins (so a caller can say "this band has no load-failed row" with null);
  // otherwise the caller's recorded row is used.
  function loadFailedRowOf(layout, explicit) {
    if (explicit !== undefined) return toInt(explicit);
    return toInt(layout && layout.loadFailedRow);
  }

  function isSeamKind(kind) {
    return kind != null && SEAM_KINDS.has(kind);
  }

  // The optional painted-store residency view (see the header): null means "everything is resident".
  function paintedResidentLookup(layout) {
    const raw = layout && layout.paintedRows;
    if (raw == null) return null;
    if (typeof raw === 'function') return raw;
    if (raw instanceof Set) return (index) => raw.has(index);
    if (Array.isArray(raw)) {
      const set = new Set(raw);
      return (index) => set.has(index);
    }
    return null;
  }

  function isPaintedResident(layout, index) {
    const lookup = paintedResidentLookup(layout);
    return lookup ? !!lookup(index) : true;
  }

  // ---------------------------------------------------------------------------------------------
  // rowKindAt -- the row class of a pane row
  // ---------------------------------------------------------------------------------------------

  // The page index that OWNS pane row `row` inside the band's transcript region. `pagesForRows` is
  // the layout's own row -> page lookup and covers BOTH the known pages and the VIRTUAL pages above the
  // oldest known one (`oldest + j`, inside the estimate); asking it first is what keeps an estimate row
  // from being attributed to the nearest known page -- whose row 0 would then be copied once per
  // estimate row instead of loading the real page. `pageAtRow` is only a fallback.
  function pageIndexAtRow(pages, model, row) {
    if (typeof pages.pagesForRows === 'function') {
      const held = pages.pagesForRows(model, row, row);
      if (Array.isArray(held) && held.length > 0) return held[0];
    }
    return pages.pageAtRow(model, row);
  }

  function rowKindAt(layout, paneRow, loadFailedRow) {
    const pages = pagesOf(layout);
    const model = modelOf(layout);
    if (!pages || !model) return null;
    const row = toInt(paneRow);
    if (row === null || row < 0 || row >= paneRowCount(layout)) return null;

    const spacer = spacerRows(layout);
    if (row >= spacer) {
      const liveRow = pinnedOf(layout) + (row - spacer);
      if (liveRow >= liveRowsOf(layout)) return null;
      return { kind: 'live', liveRow };
    }

    const failed = loadFailedRowOf(layout, loadFailedRow);
    if (failed !== null && row === failed) return { kind: 'loadFailed' };

    const divider = toInt(pages.dividerRow(model));
    if (divider !== null && row === divider) return { kind: 'divider' };

    if (divider === null || row < divider) {
      // The page that owns this row: a VIRTUAL page (oldest + j) inside the estimate above the oldest
      // known page, a known page below it -- see pageIndexAtRow. `offsetOfPage`/`rangeOfPage` both
      // accept a virtual index, so `row - offset` is the page-relative row and is never negative here
      const page = pageIndexAtRow(pages, model, row);
      if (page === null || page === undefined) return { kind: 'unloaded' };
      const offset = toInt(pages.offsetOfPage(model, page));
      if (offset === null) return { kind: 'unloaded' };
      const withinRow = row - offset;
      if (model.pages && typeof model.pages.has === 'function' && model.pages.has(page)) {
        return { kind: 'transcript', page, row: withinRow };
      }
      return { kind: 'unloaded', page, row: withinRow };
    }

    const painted = pages.paintedRange(model);
    if (row >= painted.from && row <= painted.to) {
      const entry = pages.paintedEntry(model, row - painted.from);
      if (entry.kind === 'break') return { kind: 'break' };
      const index = entry.index;
      const p = model.painted;
      if (!p || index < p.join || index >= p.top) return { kind: 'painted-missing', index };
      if (!isPaintedResident(layout, index)) return { kind: 'painted-missing', index };
      return { kind: 'painted', index };
    }
    return null;
  }

  // ---------------------------------------------------------------------------------------------
  // paneRowOf / endpointAt -- logical <-> pane row
  // ---------------------------------------------------------------------------------------------

  function paneRowOf(layout, endpoint) {
    const pages = pagesOf(layout);
    const model = modelOf(layout);
    if (!pages || !model || !endpoint) return null;

    if (endpoint.seg === 't') {
      const page = toInt(endpoint.page);
      const row = toInt(endpoint.row);
      if (page === null || page < 0 || row === null) return null;
      const offset = toInt(pages.offsetOfPage(model, page));
      return offset === null ? null : offset + row;
    }

    if (endpoint.seg === 'p') {
      const index = toInt(endpoint.index);
      const p = model.painted;
      if (index === null || !p) return null;
      if (index < p.join || index >= p.top) return null;
      const range = pages.paintedRange(model);
      const offset = toInt(pages.paintedOffset(model, index));
      return offset === null ? null : range.from + offset;
    }

    if (endpoint.seg === 'l') {
      const row = toInt(endpoint.row);
      if (row === null || row < pinnedOf(layout)) return null;
      if (row >= liveRowsOf(layout)) return null;
      return spacerRows(layout) + (row - pinnedOf(layout));
    }

    return null;
  }

  function endpointFromKind(layout, kind, col) {
    if (!kind) return null;
    const c = clampCol(layout, col);
    if (kind.kind === 'transcript' || kind.kind === 'unloaded') {
      if (kind.page === null || kind.page === undefined) return null;
      const row = toInt(kind.row);
      return { seg: 't', page: kind.page, row: row === null ? 0 : row, col: c };
    }
    if (kind.kind === 'painted' || kind.kind === 'painted-missing') return { seg: 'p', index: kind.index, col: c };
    if (kind.kind === 'live') return { seg: 'l', row: kind.liveRow, col: c };
    return null;
  }

  // The nearest content row from `start`, walking `step` rows, or null when the walk leaves the pane.
  function findContentRow(layout, start, step, failed) {
    const total = paneRowCount(layout);
    let row = start;
    for (let i = 0; i <= total; i += 1) {
      if (row < 0 || row >= total) return null;
      const kind = rowKindAt(layout, row, failed);
      if (kind && !isSeamKind(kind.kind)) return row;
      row += step;
    }
    return null;
  }

  // A press on a seam row snaps to column 0 of the next content row below it (`dir === 'down'`
  // the default), or to the end of the content row above when dragging upward (`dir === 'up'`).
  function endpointAt(layout, paneRow, col, dir) {
    if (!pagesOf(layout) || !modelOf(layout)) return null;
    const total = paneRowCount(layout);
    if (total <= 0) return null;
    const requested = toInt(paneRow);
    if (requested === null) return null;

    const failed = loadFailedRowOf(layout, undefined);
    const row = clampInt(requested, 0, total - 1);
    const kind = rowKindAt(layout, row, failed);
    if (kind && !isSeamKind(kind.kind)) return endpointFromKind(layout, kind, col);

    const down = dir !== 'up';
    const step = down ? 1 : -1;
    let snapped = findContentRow(layout, row + step, step, failed);
    if (snapped === null) snapped = findContentRow(layout, row - step, -step, failed); // nothing that way: clamp to the far side
    if (snapped === null) return null;
    const snappedKind = rowKindAt(layout, snapped, failed);
    const snapCol = down ? 0 : Math.max(0, colCount(layout) - 1);
    return endpointFromKind(layout, snappedKind, snapCol);
  }

  // ---------------------------------------------------------------------------------------------
  // orderedRange -- a drag's two endpoints, ordered by pane row
  // ---------------------------------------------------------------------------------------------

  function orderedRange(layout, a, b) {
    if (!layout) return null;
    const total = paneRowCount(layout);
    if (total <= 0) return null;
    const ra = paneRowOf(layout, a);
    const rb = paneRowOf(layout, b);
    let startRow = ra === null ? 0 : clampInt(ra, 0, total - 1);
    let endRow = rb === null ? startRow : clampInt(rb, 0, total - 1);
    let start = a;
    let end = b;
    if (startRow > endRow) {
      const row = startRow;
      startRow = endRow;
      endRow = row;
      const swapped = start;
      start = end;
      end = swapped;
    }
    if (startRow === endRow) {
      const sc = toInt(start && start.col);
      const ec = toInt(end && end.col);
      if (sc !== null && ec !== null && ec < sc) {
        const swapped = start;
        start = end;
        end = swapped;
      }
    }
    return { start, end, startRow, endRow };
  }

  // ---------------------------------------------------------------------------------------------
  // wordBounds -- xterm's word under a column
  // ---------------------------------------------------------------------------------------------

  // xterm keeps its own word rule (SelectionService `_getWordAt`): a word is a maximal run of
  // characters that are not `wordSeparator`. This is that rule on a plain row string: a column on a
  // separator snaps to the word ending at or before it (so `done.` selects `done`), falling forward
  // when there is no word to the left (`(foo` at column 0 selects `foo`). CJK characters are not
  // separators, so a CJK run is one word. The returned pair is INCLUSIVE.
  function wordBounds(text, col, separators) {
    const s = String(text == null ? '' : text);
    const len = s.length;
    if (len === 0) return { from: 0, to: -1 };
    const seps = new Set(Array.from(String(separators === undefined ? WORD_SEPARATORS : separators)));
    const isSep = (i) => i < 0 || i >= len || seps.has(s[i]);

    let i = toInt(col);
    if (i === null) i = 0;
    i = clampInt(i, 0, len - 1);
    if (isSep(i)) {
      while (i >= 0 && isSep(i)) i -= 1; // the word to the left of the separator run
      if (i < 0) {
        i = 0;
        while (i < len && isSep(i)) i += 1; // no word to the left: take the first word to the right
        if (i >= len) return { from: 0, to: -1 };
      }
    }
    let from = i;
    while (from > 0 && !isSep(from - 1)) from -= 1;
    let to = i;
    while (to < len - 1 && !isSep(to + 1)) to += 1;
    return { from, to };
  }

  // ---------------------------------------------------------------------------------------------
  // highlightSegments / copyPlan -- what is drawn and what is copied
  // ---------------------------------------------------------------------------------------------

  function segmentBounds(layout, range, row) {
    const width = colCount(layout);
    const fromCol = row === range.startRow ? clampCol(layout, range.start && range.start.col) : 0;
    const toCol = row === range.endRow ? clampCol(layout, range.end && range.end.col) : Math.max(0, width - 1);
    return { fromCol, toCol };
  }

  // One rect per highlighted row segment; seam rows get none.
  // Unloaded rows DO get a segment -- they will be loaded and copied.
  function highlightSegments(layout, range) {
    const out = [];
    if (!layout || !range) return out;
    const failed = loadFailedRowOf(layout, undefined);
    for (let row = range.startRow; row <= range.endRow; row += 1) {
      const kind = rowKindAt(layout, row, failed);
      if (!kind || isSeamKind(kind.kind)) continue;
      const bounds = segmentBounds(layout, range, row);
      out.push({ paneRow: row, fromCol: bounds.fromCol, toCol: bounds.toCol });
    }
    return out;
  }

  // The copy walk: rows in pane order, seam rows dropped, and a new run wherever a seam was dropped.
  // `missing` names what must be loaded first -- unloaded transcript pages (ascending =
  // nearest the live end first) and non-resident painted rows.
  function copyPlan(layout, range) {
    const runs = [];
    const missingPages = new Set();
    const missingPainted = new Set();
    if (!layout || !range) return { runs, missing: { pages: [], painted: [] } };

    const model = modelOf(layout);
    const failed = loadFailedRowOf(layout, undefined);
    let run = null;
    for (let row = range.startRow; row <= range.endRow; row += 1) {
      const kind = rowKindAt(layout, row, failed);
      if (!kind || isSeamKind(kind.kind)) {
        run = null; // the seam splits the copy: the next content row opens a new run
        continue;
      }
      const bounds = segmentBounds(layout, range, row);
      let ref;
      if (kind.kind === 'transcript' || kind.kind === 'unloaded') {
        const page = kind.page;
        const inside = toInt(kind.row);
        ref = { kind: 'transcript', page, row: inside === null || inside < 0 ? 0 : inside, fromCol: bounds.fromCol, toCol: bounds.toCol };
        const resident = model && model.pages && typeof model.pages.has === 'function' && model.pages.has(page);
        if (!resident && Number.isSafeInteger(page)) missingPages.add(page);
      } else if (kind.kind === 'painted' || kind.kind === 'painted-missing') {
        ref = { kind: 'painted', index: kind.index, fromCol: bounds.fromCol, toCol: bounds.toCol };
        if (kind.kind === 'painted-missing') missingPainted.add(kind.index);
      } else {
        ref = { kind: 'live', liveRow: kind.liveRow, fromCol: bounds.fromCol, toCol: bounds.toCol };
      }
      if (!run) {
        run = [];
        runs.push(run);
      }
      run.push(ref);
    }

    return {
      runs,
      missing: {
        pages: Array.from(missingPages).sort((a, b) => a - b),
        painted: Array.from(missingPainted).sort((a, b) => a - b),
      },
    };
  }

  // ---------------------------------------------------------------------------------------------
  // dropRepeats -- the clipboard-bounded overlap drop
  // ---------------------------------------------------------------------------------------------

  // Live rows to drop from the copy. A selected live row `k` is dropped only when BOTH hold:
  //   * it sits above the join (`k - pinned < cutLiveRow`), and
  //   * every word of the row occurs, with multiplicity, in the multiset of words over the SELECTED
  //     transcript rows -- so a row is never dropped unless its text is already in the copy.
  // Returns an empty set when `cutLiveRow` is null (nothing is proven about the overlap).
  function dropRepeats(transcriptWords, liveRowWords, cutLiveRow, pinned) {
    const dropped = new Set();
    const cut = toInt(cutLiveRow);
    if (cut === null) return dropped;
    const pinnedValue = toInt(pinned);
    const pin = pinnedValue === null || pinnedValue < 0 ? 0 : pinnedValue;

    const held = new Map();
    const transcript = Array.isArray(transcriptWords) ? transcriptWords : [];
    for (const row of transcript) {
      if (!Array.isArray(row)) continue;
      for (const word of row) held.set(word, (held.get(word) || 0) + 1);
    }

    const rows = liveRowWords instanceof Map ? liveRowWords : new Map();
    for (const [key, words] of rows) {
      const liveRow = toInt(key);
      if (liveRow === null) continue;
      if (!(liveRow - pin < cut)) continue;
      const need = new Map();
      for (const word of (Array.isArray(words) ? words : [])) need.set(word, (need.get(word) || 0) + 1);
      if (need.size === 0) continue; // an empty row is never proven a repeat
      let everyWordHeld = true;
      for (const [word, count] of need) {
        if ((held.get(word) || 0) < count) {
          everyWordHeld = false;
          break;
        }
      }
      if (everyWordHeld) dropped.add(liveRow);
    }
    return dropped;
  }

  // ---------------------------------------------------------------------------------------------
  // stripCsi -- plain text out of a terminal row
  // ---------------------------------------------------------------------------------------------

  // CSI (`ESC [ params intermediates final`) and OSC (`ESC ] ... BEL` or `ESC ] ... ESC \`); an OSC
  // left unterminated at the end of the row is dropped too.
  function stripCsi(value) {
    return String(value == null ? '' : value)
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\][\s\S]*$/g, '')
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  }

  return Object.freeze({
    paneRowOf,
    endpointAt,
    rowKindAt,
    orderedRange,
    wordBounds,
    highlightSegments,
    copyPlan,
    dropRepeats,
    stripCsi,
    MAX_COPY_LOAD_PAGES,
  });
});
