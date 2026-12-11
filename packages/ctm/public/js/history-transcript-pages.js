'use strict';

// The transcript
// segment's page model. The archive segment already has the right shape (controller.pages,
// loadArchivePage/evictArchivePages in public/js/history-window-core.js, centre +/- 1) --
// this module gives the transcript source the same shape instead of the unbounded
// accumulator (`_transcriptRows`) it used to keep. No DOM, no network, no clock -- pure so
// it is unit-testable in isolation (same UMD + CommonJS pattern as history-segments.js).
//
// Page index convention: index 0 is the NEWEST page (the first one fetched --
// the transcript segment's newest edge, right above the seam into the live/appView
// segment); index k+1 is the page OLDER than k. This is the OPPOSITE of "page 0 = oldest"
// but matches how the reader is entered (newest-first, anchor) and how `enterAboveApp`
// inserts its prefetched anchor page as index 0.
//
// Three maps, on purpose:
//   pages      pageIndex -> string[] rows -- RESIDENT ONLY. Deleted on evict().
//   cursors    pageIndex -> {olderCursor, newerCursor} -- kept for EVERY page ever visited
//              (~200 bytes each), so a re-fetch of an evicted page reuses its stored cursor
//              pair instead of guessing.
//   rowCounts  pageIndex -> number -- also kept forever, so totalRows()/offsetOfPage() stay
//              correct (and cheap) for pages that are no longer resident.
//   bytes      pageIndex -> SOURCE bytes the page covered (coverage.sourcePosition end - start)
//   starts     pageIndex -> sourcePosition.start of that page
//   above      pageIndex -> rows above the page's first row inside its own first source chunk,
//              as the server reports them in coverage.sourcePosition.above (item ids are opaque and
//              never parsed) -- the Claude lane's sourcePosition is chunk-granular
//              (a page in the middle of a chunk reports the whole chunk), so this is what makes the
//              rows still unread in the oldest chunk exact instead of "unknown, clamp to a screen"
// The
// unloaded region above the oldest known page is estimated from the byte position the server
// reports (bytes still unread x rows-per-byte seen so far), never from a fixed page size, and
// residency is decided by row distance from the viewport, never "centre +/- 1 index".
// That rows-per-byte is the rows RECEIVED
// (model.full, not the shown counts) per loaded byte, frozen at the first live screen of
// received rows and never refit.
(function initHistoryTranscriptPages(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryTranscriptPages = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryTranscriptPages() {
  const MAX_ESTIMATE_ROWS = 250000; // clamp: a runaway byte ratio never makes the scrollbar absurd

  function createModel({ pageRows, liveRows } = {}) {
    return {
      pageRows: Math.max(1, Math.floor(Number(pageRows) || 1)),
      liveRows: Math.max(1, Math.floor(Number(liveRows) || 1)), // one live screen; the caller refreshes it each render
      pages: new Map(),
      cursors: new Map(),
      rowCounts: new Map(),
      bytes: new Map(),
      starts: new Map(),
      above: new Map(),
      marks: new Map(), // pageIndex -> [{ row, text }], the page rows that start a human prompt (rows[] indices); never evicted
      leads: new Map(), // pageIndex -> { state: 'found'|'none'|'unknown', text, rowsAbove }, the prompt governing the page's first row; never evicted
      density: null, // rows per source byte, frozen at the first _estimate call whose sample holds >= liveRows received rows; never recomputed (a rebase builds a fresh model)
      reachedStart: false, // the SERVER's word (a response carried reachedStart === true), never inferred
      painted: null, // { epoch, join, top, pinned, revision, breaks } -- the rows the terminal painted since the divider, or null (no painted segment)
      // Transcript rows the painted rows replace are hidden, not dropped (the join
      // never climbs, so the cut is taken from page 0's raw rows alone).
      cut: null, // { page, row } | null -- pages newer than `page` show no rows, `page` shows its first `row` rows, older pages show all
      full: new Map(), // pageIndex -> how many rows the page really has (rowCounts holds the rows shown)
      raw: new Map(), // pageIndex -> the rows as received (page 0 only), what a cut is taken from
      // pageIndex -> string[] of the items[] `kind` per row, 1:1 with `raw`, or
      // null when the host sent no usable items (an older host). Kept for exactly the pages `raw` is kept for.
      kinds: new Map(),
      // Adds `copyHold` (a Set of page indices `evict`
      // never drops) OUTSIDE this factory: the copy creates it on the model it holds (see
      // terminal/seam-selection-wire.js `holdPages`), and `evict` reads a missing field as empty. A
      // rebase builds a fresh model (rebuiltModel) and does NOT carry the hold over: the re-plan then
      // honestly reports the rows still missing, which takes the failure toast.
    };
  }

  function shownCount(cut, index, full) {
    if (!cut) return full;
    return index < cut.page ? 0 : (index === cut.page ? Math.min(full, cut.row) : full);
  }

  // Hide the transcript from `cut` on (null: show everything). Re-derives what every known page shows from the rows it really
  // has; a resident page whose raw rows were not kept can only shrink.
  function setCut(model, cut) {
    model.cut = cut ? { page: cut.page, row: cut.row } : null;
    for (const [index, full] of model.full) {
      let count = shownCount(model.cut, index, full);
      if (model.pages.has(index)) {
        const shown = model.pages.get(index) || [];
        const all = model.raw.get(index) || shown;
        count = Math.min(count, all.length);
        if (shown.length !== count) model.pages.set(index, count < all.length ? all.slice(0, count) : all); // a page already showing that many rows is left as it is
      }
      model.rowCounts.set(index, count);
    }
  }

  // The known transcript as one list, oldest first: the raw rows of pages m..1 (contiguous from page 1) then `page0Rows`, with where
  // each page sits in it. cutAt maps a position in that list back to { page, row } (null at its end: nothing cut).
  // `kinds` travels with the rows, 1:1, or `undefined` when ANY part lacks them -- known
  // and unknown kinds are never mixed, because a mixed list would silently claim evidence for rows nobody classified.
  function tailRows(model, page0Rows, page0Kinds) {
    let m = 0;
    while (model.raw.has(m + 1)) m += 1;
    let rows = [];
    let kinds = [];
    let aligned = true;
    const parts = [];
    for (let index = m; index >= 0; index -= 1) {
      const part = index === 0 ? page0Rows : model.raw.get(index);
      parts.push({ index, from: rows.length, len: part.length });
      rows = rows.concat(part);
      if (!aligned) continue;
      const partKinds = index === 0 ? (page0Kinds !== undefined ? page0Kinds : model.kinds.get(0)) : model.kinds.get(index);
      if (Array.isArray(partKinds) && partKinds.length === part.length) kinds = kinds.concat(partKinds);
      else aligned = false;
    }
    return { rows, kinds: aligned ? kinds : undefined, parts };
  }
  function cutAt(parts, position) {
    for (const part of parts) if (part.len > 0 && position >= part.from && position < part.from + part.len) return { page: part.index, row: position - part.from };
    return null;
  }

  // The breaks drawn inside the painted region -- the unproven stretch boundaries strictly between `join` and `top`, ascending by
  // index (a break at `join` or at `top` has no row on one side of it: nothing is drawn). Each takes one row of its own, immediately
  // BEFORE the row at index `at`.
  function paintedBreaks(model) {
    const p = model && model.painted;
    if (!p || !Array.isArray(p.breaks) || p.breaks.length === 0) return [];
    return p.breaks.filter((b) => b && Number.isSafeInteger(b.at) && b.at > p.join && b.at < p.top).sort((a, b) => a.at - b.at);
  }

  // The painted region's exact height in rows, `(top - join)` plus one row per break inside it (0 with no painted state).
  function paintedCount(model) {
    const p = model && model.painted;
    return p ? Math.max(0, Number(p.top) - Number(p.join)) + paintedBreaks(model).length : 0;
  }

  // The region entry at `offset` (0 .. paintedCount - 1): { kind: 'row', index } or { kind: 'break', reason, at } (`at`: the index of the row after it).
  function paintedEntry(model, offset) {
    const p = model.painted;
    const o = Math.trunc(Number(offset));
    let before = 0;
    for (const b of paintedBreaks(model)) {
      const position = b.at - p.join + before;
      if (o < position) break;
      if (o === position) return { kind: 'break', reason: b.reason, at: b.at };
      before += 1;
    }
    return { kind: 'row', index: p.join + o - before };
  }

  // The region offset of the row at document index `index` (join <= index < top): its index distance from the join plus the breaks before it.
  function paintedOffset(model, index) {
    const p = model.painted;
    let before = 0;
    for (const b of paintedBreaks(model)) if (b.at <= index) before += 1;
    return index - p.join + before;
  }

  // The server's prompts[] kept only where well-formed (integer row inside the page, non-empty text), ascending by row.
  function validMarks(prompts, rowCount) {
    if (!Array.isArray(prompts)) return [];
    const out = [];
    for (const m of prompts) {
      if (m && Number.isInteger(m.row) && m.row >= 0 && m.row < rowCount && typeof m.text === 'string' && m.text !== '') out.push({ row: m.row, text: m.text });
    }
    return out.sort((a, b) => a.row - b.row);
  }
  function validLead(lead, state) {
    if (state === 'none') return { state: 'none', text: null, rowsAbove: null };
    if (state === 'found' && lead && typeof lead.text === 'string' && lead.text !== '') {
      return { state: 'found', text: lead.text, rowsAbove: Number.isInteger(lead.rowsAbove) && lead.rowsAbove >= 0 ? lead.rowsAbove : null };
    }
    return { state: 'unknown', text: null, rowsAbove: null };
  }

  // The per-row `kind` of a history-window body, or null. Strict on purpose: a
  // body whose items are missing, of the wrong length, or carry a kind outside the five is an OLDER (or broken) host, and null --
  // "every row is evidence", today's rule -- is the only honest answer; a partly-classified page is never half-trusted.
  const ROW_KINDS = new Set(['prompt', 'text', 'tool', 'chrome', 'blank']);
  function pageKinds(body, rowCount) {
    const items = body && Array.isArray(body.items) ? body.items : null;
    if (!items || items.length !== rowCount) return null;
    const out = [];
    for (const item of items) {
      if (!item || !ROW_KINDS.has(item.kind)) return null;
      out.push(item.kind);
    }
    return out;
  }

  // Records rows/cursors/rowCount. `body` is the server's history-window response shape
  // ({ rows, olderCursor, newerCursor, ... }); cursors default to null (not undefined) so a
  // page that genuinely has no older/newer neighbour is distinguishable from one whose
  // cursor was simply never read (Object.prototype.hasOwnProperty is not needed here --
  // insertPage always WRITES a definite value).
  function insertPage(model, index, body) {
    const idx = Math.trunc(Number(index));
    const all = Array.isArray(body && body.rows) ? body.rows : [];
    const rows = shownCount(model.cut, idx, all.length) < all.length ? all.slice(0, shownCount(model.cut, idx, all.length)) : all;
    if (idx === 0) { model.raw.set(idx, all); model.kinds.set(idx, pageKinds(body, all.length)); } else { model.raw.delete(idx); model.kinds.delete(idx); }
    model.full.set(idx, all.length);
    model.pages.set(idx, rows);
    model.cursors.set(idx, {
      olderCursor: (body && body.olderCursor != null) ? body.olderCursor : null,
      newerCursor: (body && body.newerCursor != null) ? body.newerCursor : null,
    });
    model.rowCounts.set(idx, rows.length);
    model.marks.set(idx, validMarks(body && body.prompts, all.length));
    model.leads.set(idx, validLead(body && body.leadPrompt, body && body.leadPromptState));
    const sp = (body && body.coverage && body.coverage.sourcePosition) || (body && body.sourcePosition) || null;
    if (sp && sp.kind === 'bytes' && Number.isFinite(Number(sp.start)) && Number.isFinite(Number(sp.end)) && Number(sp.end) >= Number(sp.start)) {
      model.bytes.set(idx, Number(sp.end) - Number(sp.start));
      model.starts.set(idx, Number(sp.start));
      // The server says how many rows of the page's own first chunk are still unread (`sourcePosition.above`); item ids are opaque and never parsed.
      if (Number.isInteger(sp.above) && sp.above >= 0) model.above.set(idx, sp.above);
      else model.above.delete(idx);
    } else {
      model.bytes.delete(idx);
      model.starts.delete(idx);
      model.above.delete(idx);
    }
    if (body && body.reachedStart === true) model.reachedStart = true;
    return rows.length;
  }

  // Eviction, by ROWS: keep every resident page whose row range intersects
  // [topRow - liveRows, bottomRow + liveRows], plus one INDEX-ADJACENT resident page beyond on each
  // side of that run; drop the rest's rows (cursors/rowCounts/bytes survive so a later re-fetch of an
  // evicted page reuses its stored cursor pair instead of guessing). With nothing
  // intersecting (the viewport sits in the unloaded region) the resident page nearest the
  // window is kept. A zero-row FAR page is kept only inside the window (never unconditionally),
  // so the resident run has no holes -- and the neighbour rule is index-adjacent, never "the next
  // entry in the resident list", which could sit across a hole (a case in point:
  // Resident {0, 3..11} used to keep page 0 as page 3's list neighbour, leaving pages 1, 2 a
  // permanent hole drawn as skeleton rows). An EMPTY page 0 is EVICTED like any page once the window
  // lies above it: it is a hit while the window reaches
  // its position or sits below it (the painted/live region, where it anchors the divider/join), and a
  // window entirely above it evicts it; the scheduler refetches it when the window comes back.
  // A page index in `model.copyHold` is the one exception -- ALWAYS kept (see below).
  // Returns the evicted indices so the caller can abort their in-flight
  // fetches (same contract as evictArchivePages).
  function evict(model, { topRow, bottomRow, liveRows } = {}) {
    const live = Math.max(0, Math.floor(Number(liveRows) || 0));
    const lo = (Number.isFinite(Number(topRow)) ? Number(topRow) : 0) - live;
    const hi = (Number.isFinite(Number(bottomRow)) ? Number(bottomRow) : lo) + live;
    const layout = _layout(model);
    const resident = layout.entries.filter((e) => model.pages.has(e.index)); // oldest (largest index) first
    const keep = new Set();
    let minHit = null;
    let maxHit = null;
    resident.forEach((e) => {
      // A zero-row page has no extent: it is inside the window only when its position is. An empty page 0
      // is the exception -- a hit whenever the window reaches its position or lies below it.
      const hit = (e.index === 0 && e.count === 0) ? e.from <= hi
        : e.count === 0 ? (e.from >= lo && e.from <= hi)
          : (e.to >= lo && e.from <= hi);
      if (hit) {
        keep.add(e.index);
        if (minHit === null || e.index < minHit) minHit = e.index;
        if (maxHit === null || e.index > maxHit) maxHit = e.index;
      }
    });
    if (minHit !== null) {
      // One neighbour by INDEX each side, and only while it is resident.
      if (model.pages.has(maxHit + 1)) keep.add(maxHit + 1);
      if (model.pages.has(minHit - 1)) keep.add(minHit - 1);
    } else if (resident.length) {
      let best = resident[0];
      let bestDist = Infinity;
      for (const e of resident) {
        const dist = e.to < lo ? lo - e.to : e.from - hi;
        if (dist < bestDist) { bestDist = dist; best = e; }
      }
      keep.add(best.index);
    }
    const evicted = [];
    // A page the copy is loading is pinned -- the copy reads it back after the landing
    // resolves, so the landing's own eviction must not win. A missing/empty hold drops nothing else.
    if (model.copyHold) for (const index of model.copyHold) if (model.pages.has(index)) keep.add(index);
    for (const index of Array.from(model.pages.keys())) {
      if (!keep.has(index)) { model.pages.delete(index); evicted.push(index); }
    }
    return evicted.sort((a, b) => a - b);
  }

  // Positions the resident window's TOP at `offsetOfPage(firstResidentIndex) x rowHeight`
  // -- so `firstIndex` here names the resident page with the SMALLEST offset (the OLDEST
  // resident page, i.e. the LARGEST page number: index k+1 is older than k); `lastIndex` is
  // the resident page with the LARGEST offset (the NEWEST resident page, the smallest page
  // number, closest to 0). rows = total RESIDENT rows only.
  function residentRange(model) {
    const indices = Array.from(model.pages.keys());
    if (indices.length === 0) return { firstIndex: null, lastIndex: null, rows: 0 };
    let firstIndex = indices[0]; // oldest resident (largest page number) so far
    let lastIndex = indices[0];  // newest resident (smallest page number) so far
    let rows = 0;
    for (const index of indices) {
      if (index > firstIndex) firstIndex = index;
      if (index < lastIndex) lastIndex = index;
      rows += (model.pages.get(index) || []).length;
    }
    return { firstIndex, lastIndex, rows };
  }

  // Rows the unloaded region above the OLDEST KNOWN page (by rowCounts, not just resident
  // pages -- an evicted page's cursor is still known) is expected to hold.
  //   0 once the server said reachedStart (or the oldest known page's olderCursor is null);
  //   clamp(aboveRows + round(unloadedBytes * loadedRows / max(1, loadedBytes)), liveRows, 250000)
  //   when the server reports coverage.sourcePosition (`aboveRows`: the exact rows still unread
  //   inside the oldest page's own chunk, 0 when unknown); else one pageRows-sized slot (the old
  //   behaviour).
  // `loadedRows` is passed in by _estimate as
  //   the rows RECEIVED per loaded byte at the density frozen at the first live screen of received rows
  // (never refit), not the rows shown after the cut.
  //   `loadedBytes` (see _estimate) includes the walked bytes BETWEEN adjacent loaded pages, which
  //   rendered no rows (reasoning, token counts, folded outputs), not just the pages' own spans.
  function estimateUnloadedRows(model, { unloadedBytes, loadedBytes, loadedRows, liveRows, aboveRows } = {}) {
    if (model.reachedStart) return 0;
    if (unloadedBytes == null || loadedBytes == null || !Number.isFinite(Number(unloadedBytes)) || !Number.isFinite(Number(loadedBytes)) || Number(loadedBytes) <= 0) return model.pageRows;
    const live = Math.max(1, Math.floor(Number(liveRows) || Number(model.liveRows) || 1));
    const est = Math.max(0, Math.floor(Number(aboveRows) || 0)) + Math.round(Math.max(0, Number(unloadedBytes)) * (Number(loadedRows) || 0) / Math.max(1, Number(loadedBytes)));
    return Math.min(MAX_ESTIMATE_ROWS, Math.max(live, est));
  }

  // The OLDEST known page index in `rowCounts` (index k+1 is older than k), resident or not, or null while nothing is known.
  const oldestKnownIndex = (model) => { let oldest = null; for (const index of model.rowCounts.keys()) if (oldest === null || index > oldest) oldest = index; return oldest; };
  function _estimate(model, liveRows) {
    if (model.rowCounts.size === 0 || model.reachedStart) return 0;
    const oldest = oldestKnownIndex(model);
    const cursor = model.cursors.get(oldest);
    if (!cursor || cursor.olderCursor == null) return 0;
    // Pages of the same source chunk report identical (start, end): count each distinct byte range
    // once, or a chunk read page by page would look like N times as many bytes.
    const seen = new Set();
    let loadedBytes = 0;
    let loadedRows = 0;
    let unloadedBytes = null;
    for (const [index, b] of model.bytes) {
      if (!model.rowCounts.has(index)) continue;
      const start = model.starts.get(index);
      const unit = start + ':' + b;
      if (!seen.has(unit)) { seen.add(unit); loadedBytes += b; }
      loadedRows += model.full.get(index) || 0;
      if (unloadedBytes === null || start < unloadedBytes) unloadedBytes = start;
      // The Codex lane reports the byte range of the rows it DISPLAYS: the bytes between two adjacent
      // pages were walked by the server and rendered nothing, so they are loaded bytes too.
      const o = index + 1;
      if (model.rowCounts.has(o) && model.starts.has(o) && model.bytes.has(o)) {
        loadedBytes += Math.max(0, start - (model.starts.get(o) + model.bytes.get(o)));
      }
    }
    const aboveRows = model.starts.has(oldest) && model.starts.get(oldest) === unloadedBytes ? (model.above.get(oldest) || 0) : 0;
    const live = Math.max(1, Math.floor(Number(liveRows) || Number(model.liveRows) || 1));
    if (model.density === null && loadedBytes > 0 && loadedRows >= live) model.density = loadedRows / loadedBytes;
    const rows = model.density === null ? loadedRows : loadedBytes * model.density;
    return estimateUnloadedRows(model, { unloadedBytes, loadedBytes, loadedRows: rows, liveRows, aboveRows });
  }

  // One pass over the index space [0, oldest known], oldest (largest index) first: each page's
  // absolute row range measured from the top of the unloaded estimate region. An index inside
  // that range that was never visited (a resumed reader holds page P > 0 alone) is a "virtual"
  // page of the mean size, so the spacer already has room for it and the scheduler can walk to
  // it. offsetOfPage/rangeOfPage/pagesForRows/evict all read this: O(pages), never O(n^2).
  function _layout(model, liveRows) {
    const live = Math.max(1, Math.floor(Number(liveRows) || Number(model.liveRows) || 1));
    const est = _estimate(model, live);
    const oldest = oldestKnownIndex(model);
    const entries = [];
    const byIndex = new Map();
    let cursor = est;
    if (oldest !== null) {
      const v = _virtualPageRows(model);
      for (let index = oldest; index >= 0; index -= 1) {
        const known = model.rowCounts.has(index);
        const count = known ? (model.rowCounts.get(index) || 0) : v;
        const entry = { index, from: cursor, to: cursor + count - 1, count, virtual: !known };
        entries.push(entry);
        byIndex.set(index, entry);
        cursor += count;
      }
    }
    return { est, known: cursor - est, entries, byIndex, oldest };
  }

  // Absolute row offset of `index`, measured from the top of the unloaded region -- the
  // estimate plus the rows of all pages older than it (higher index). An index above the oldest
  // known page is a "virtual" page inside the estimate.
  function offsetOfPage(model, index) {
    const target = Math.trunc(Number(index));
    const layout = _layout(model);
    if (layout.oldest !== null && target > layout.oldest) {
      return Math.max(0, layout.est - (target - layout.oldest) * _virtualPageRows(model));
    }
    const entry = layout.byIndex.get(target);
    if (entry) return entry.from;
    return layout.est + layout.known; // below the newest page: the end
  }

  // Rows one not-yet-fetched page is assumed to hold: the mean of the pages seen so far.
  function _virtualPageRows(model) {
    if (model.rowCounts.size === 0) return model.pageRows;
    let rows = 0;
    for (const count of model.rowCounts.values()) rows += count;
    return Math.max(1, Math.round(rows / model.rowCounts.size));
  }

  // Known rows (every rowCount ever recorded, resident or not) + the unloaded estimate + an
  // optional separator row (the last row of the resident window's newest edge
  // counted here only while it is real -- callers pass separator:true only when page 0 is
  // resident; see history-app-seam.js's renderTranscript). `liveRows` floors the estimate.
  // `separator: true` means "the band's height in rows": the divider row AND the painted rows below it (unless `painted: false`).
  function totalRows(model, opts) {
    const layout = _layout(model, opts && opts.liveRows);
    return layout.est + layout.known + ((opts && opts.separator) ? 1 + (opts.painted === false ? 0 : paintedCount(model)) : 0); // `painted: false`: the scrollbar counts the painted rows as a segment of their own
  }

  // The layout's two numbers on their own -- `est` (the unloaded estimate above
  // the oldest known page) and `known` (the rows every page ever visited contributes) -- i.e. totalRows' parts WITHOUT the
  // separator/painted tail totalRows adds for a band. Same single `_layout(model)` call totalRows makes, pure, O(pages); the
  // extent beacon reports them so a commit that moved the reader is named by shape, never by row text.
  function layoutParts(model) {
    if (!model || !model.rowCounts) return { est: 0, known: 0 };
    const layout = _layout(model);
    return { est: layout.est, known: layout.known };
  }

  // The divider's document row (right below the last transcript row), and the painted region below it -- inclusive
  // `to`, like rangeOfPage (`to < from` when the region is empty).
  function dividerRow(model) {
    const layout = _layout(model);
    return layout.est + layout.known;
  }
  function paintedRange(model) {
    const count = paintedCount(model);
    const from = dividerRow(model) + 1;
    return { from, to: from + count - 1, count };
  }

  // The absolute row range [from, to] page `index` occupies -- its OWN rowCount for a known
  // page, the mean page size for a "virtual" page above the oldest known one (null for an
  // index that is neither, e.g. a newer page never visited). Used to place a resident page
  // inside the spacer (the "offsetOfPage(firstResidentIndex) x rowHeight" placement) and
  // to rank fetch candidates by distance.
  function rangeOfPage(model, index) {
    const idx = Math.trunc(Number(index));
    const layout = _layout(model);
    const entry = layout.byIndex.get(idx);
    if (entry) return { from: entry.from, to: entry.to };
    if (layout.oldest === null || idx <= layout.oldest) return null;
    const from = offsetOfPage(model, idx);
    const size = Math.min(_virtualPageRows(model), layout.est - from);
    return { from, to: from + Math.max(1, size) - 1 };
  }

  // The page indices -- resident or not, known or "virtual" (above the oldest known page,
  // inside the estimate) -- whose row range intersects [topRow, bottomRow]. Ascending (newest
  // page first). Only the fetch scheduler decides which of them can actually be requested.
  function pagesForRows(model, topRow, bottomRow) {
    const top = Number(topRow);
    const bottom = Number(bottomRow);
    if (!Number.isFinite(top) || !Number.isFinite(bottom) || model.rowCounts.size === 0) return [];
    const layout = _layout(model);
    const out = [];
    for (const e of layout.entries) if (e.count > 0 && e.to >= top && e.from <= bottom) out.push(e.index); // known and never-visited newer pages alike
    const lo = Math.max(top, 0);
    const hi = Math.min(bottom, layout.est - 1);
    if (layout.est > 0 && lo <= hi) {
      const v = _virtualPageRows(model);
      const jFrom = Math.ceil((layout.est - hi) / v);
      const jTo = Math.ceil((layout.est - lo) / v);
      for (let j = Math.max(1, jFrom); j <= jTo; j += 1) out.push(layout.oldest + j);
    }
    return out.sort((a, b) => a - b);
  }

  // The KNOWN page holding `row` (nearest one when the row falls outside every known page --
  // a resumed or partially-known model), null on an empty model.
  function pageAtRow(model, row) {
    const r = Number(row);
    if (!Number.isFinite(r) || model.rowCounts.size === 0) return null;
    let best = null;
    let bestDist = Infinity;
    for (const e of _layout(model).entries) {
      if (e.virtual) continue;
      if (r >= e.from && r <= e.to) return e.index;
      const dist = r < e.from ? e.from - r : r - e.to;
      if (dist < bestDist) { bestDist = dist; best = e.index; }
    }
    return best;
  }

  // The human prompt that governs document row `docRow`, from the transcript pages only --
  // { kind: 'found', row, text } (`row`: the prompt's document row, null when only the page's lead says where it is not),
  // { kind: 'none' } (no prompt precedes it), or { kind: 'unknown' } (the page was never fetched, the row sits in the estimated region,
  // or the page's lead was not determined). A row at or below the divider starts from the newest page's last shown row.
  function promptAtOrAbove(model, docRow) {
    let row = Math.trunc(Number(docRow));
    if (!Number.isFinite(row)) return { kind: 'unknown' };
    const divider = dividerRow(model);
    if (row >= divider) row = divider - 1;
    const page = pageAtRow(model, row);
    if (page === null || !model.full.has(page)) return { kind: 'unknown' };
    const range = rangeOfPage(model, page);
    if (!range || row < range.from || row > range.to) return { kind: 'unknown' }; // pageAtRow answers the nearest page for a row in the estimated region
    const shown = model.rowCounts.get(page) || 0;
    const marks = model.marks.get(page) || [];
    for (let i = marks.length - 1; i >= 0; i -= 1) {
      if (marks[i].row < shown && range.from + marks[i].row <= row) return { kind: 'found', row: range.from + marks[i].row, text: marks[i].text };
    }
    const lead = model.leads.get(page);
    if (lead && lead.state === 'found') return { kind: 'found', row: lead.rowsAbove === null ? null : range.from - lead.rowsAbove, text: lead.text };
    if (lead && lead.state === 'none') return { kind: 'none' };
    return { kind: 'unknown' };
  }

  return Object.freeze({
    createModel, oldestKnownIndex,
    promptAtOrAbove,
    insertPage,
    pageKinds,
    setCut,
    tailRows,
    cutAt,
    evict,
    residentRange,
    offsetOfPage,
    totalRows,
    layoutParts,
    paintedCount,
    paintedBreaks,
    paintedEntry,
    paintedOffset,
    dividerRow,
    paintedRange,
    rangeOfPage,
    pagesForRows,
    pageAtRow,
    estimateUnloadedRows,
  });
});
