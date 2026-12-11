'use strict';

// The unified scrollbar's segment-map builder and seek dispatch, split out
// of public/js/terminal-history-viewport.js (which had grown past its file-size ceiling)
// into its own module. Every exported function is PURE with respect to its own state --
// it takes the terminal-history-viewport.js Controller instance `c` as its first
// argument and calls back into it (c.getLive(), c.exit(), c.enter(),
// c._emitSeamCrossing(), c._loadOlderTranscriptWindow(), c.scheduleRender(),
// c._notifySegmentChange()) rather than holding any state of its own. Same CommonJS +
// globalThis factory pattern as history-segments.js/terminal-wheel.js, so this stays
// testable with a plain mock controller object (see tests/history-seek.test.js) -- no vm
// sandbox needed, unlike terminal-history-viewport.js's own TerminalProjectionWriter
// load-order tests.

(function initHistorySeek(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistorySeek = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistorySeek() {
  function historySegments() {
    return (typeof globalThis !== 'undefined' && globalThis.HistorySegments)
      || (typeof require === 'function' ? require('./history-segments') : null);
  }
  // The continuous reader's scroller and exit, resolved at call time (they require this module's siblings).
  function historyScroller() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryScroller)
      || (typeof require === 'function' ? require('./history-scroller') : null);
  }
  function historyAppSeam() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryAppSeam)
      || (typeof require === 'function' ? require('./history-app-seam') : null);
  }
  // The transcript segment's own page model -- see history-transcript-pages.js.
  function historyTranscriptPages() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryTranscriptPages)
      || (typeof require === 'function' ? require('./history-transcript-pages') : null);
  }

  function _validArchiveRow(value) {
    return value != null && value !== '' && Number.isFinite(Number(value));
  }

  // Duplicated from terminal-history-viewport.js's own (pure, DOM-free) computeWindow
  // rather than requiring it back -- this module is required BY terminal-history-
  // viewport.js, so a require() the other way would be a cycle.
  function computeWindow({ scrollTop, rowHeight, viewportHeight, totalRows, firstRow, termRows }) {
    const rh = Number(rowHeight) > 0 ? Number(rowHeight) : 17;
    const total = Math.max(0, Math.floor(Number(totalRows) || 0));
    const rows = Math.max(1, Math.floor(Number(termRows) || 1));
    const first = Math.floor(Number(firstRow) || 0);
    const maxScroll = Math.max(0, total * rh - (Number(viewportHeight) || 0));
    const clamped = Math.max(0, Math.min(maxScroll, Number(scrollTop) || 0));
    let startIndex = Math.floor(clamped / rh);
    startIndex = Math.max(0, Math.min(startIndex, Math.max(0, total - 1)));
    const renderRows = Math.max(1, Math.min(rows, total - startIndex));
    return {
      startIndex,
      startRow: first + startIndex,
      endRow: first + startIndex + renderRows - 1,
      renderRows,
      offsetPx: (startIndex * rh) - clamped,
      atOldest: clamped <= 0.5,
      atNewest: clamped >= maxScroll - 0.5,
    };
  }

  // The reader's own row position, in the CURRENT reader's segment-local
  // row space (0 at the top of whatever is loaded) -- segmentModel() below adds the rows
  // of any segment above it to translate into the whole map's row space. Archive: derived
  // from the same computeWindow() geometry render() uses. Transcript: the accumulator has
  // no virtual spacer of its own -- `spacerEl` is sized to `lines.length *
  // rowHeight` (terminal-history-viewport.js's _renderTranscript), so `scrollTop /
  // rowHeight` is the same top-anchored row index that spacer height implies.
  function currentSegmentRow(c) {
    if (!c.active || !c.scrollEl) return 0;
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
    if (c.source === 'transcript') {
      return Math.max(0, Math.floor((Number(c.scrollEl.scrollTop) || 0) / rh));
    }
    if (c.seam) {
      const win = computeWindow({
        scrollTop: c.scrollEl.scrollTop, rowHeight: rh,
        viewportHeight: c.scrollEl.clientHeight, totalRows: c.seam.totalRows,
        firstRow: c.seam.firstRow, termRows: c.term && c.term.rows,
      });
      return Math.max(0, win.startRow - c.seam.firstRow);
    }
    return 0;
  }

  /**
   * `getModel()` for the unified scrollbar. An
   * unknown segment is simply ABSENT from the array, never a zero-length placeholder --
   * Correction (a): the transcript segment's total is unknown until the first window
   * loads (no `transcriptTotal` field exists on the v2 history-window route), so it stays
   * absent until `c._transcriptModel` has a first page loaded.
   * @param {object} c a terminal-history-viewport.js Controller instance.
   * @returns {{segments:Array, total:number, viewportRows:number, row:number}}
   */
  function segmentModel(c) {
    const seg = historySegments();
    if (!seg) return { segments: [], total: 0, viewportRows: 0, row: 0 };
    const live = c.getLive && c.getLive();
    const term = live && live.term;
    let bufferRows = 0;
    let viewportRows = 0;
    let viewportY = 0;
    try {
      const buf = term && term.buffer && term.buffer.active;
      bufferRows = buf ? (Number(buf.length) || 0) : 0;
      viewportY = buf ? (Number(buf.viewportY) || 0) : 0;
    } catch { /* expected: a torn-down live terminal reads as "no buffer" */ }
    try { viewportRows = term ? (Number(term.rows) || 0) : 0; } catch { /* expected: same as above */ }

    let transcriptRows = null;
    let archiveBounds = null;
    let paintedRows = 0;
    // The continuous reader's one thumb counts every row once -- the transcript rows (the divider included), the painted rows,
    // then the live screen below the pinned rows it hides; never the live terminal's own buffer.
    const continuous = !!(c.active && c._continuousSegment && c.source === 'transcript' && c._transcriptModel);
    if (continuous) {
      const model = c._transcriptModel;
      const Pages = historyTranscriptPages();
      paintedRows = Pages ? Pages.paintedCount(model) : 0;
      bufferRows = Math.max(0, viewportRows - (model.painted ? Number(model.painted.pinned) || 0 : 0));
    }
    if (c.source === 'transcript') {
      // The model's own totalRows() -- known rows + the virtual
      // not-yet-fetched slot + the seam separator row -- absent until the first page
      // has actually loaded (rowCounts has at least one entry).
      const Pages = historyTranscriptPages();
      if (Pages && c._transcriptModel && c._transcriptModel.rowCounts.size > 0) {
        transcriptRows = Pages.totalRows(c._transcriptModel, { separator: true, painted: false });
      }
    } else if (c.bounds && _validArchiveRow(c.bounds.firstRow) && _validArchiveRow(c.bounds.lastRow)) {
      archiveBounds = { firstRow: c.bounds.firstRow, lastRow: c.bounds.lastRow };
    }

    // Another layer owns the app-view segment; this one never reports appOwnsWheel === true.
    const built = seg.buildSegments({
      provider: null, appOwnsWheel: false,
      transcriptRows, archiveBounds, paintedRows, bufferRows, viewportRows,
    });

    function rowsBefore(kind) {
      let sum = 0;
      for (const s of built.segments) { if (s.kind === kind) break; sum += s.rows; }
      return sum;
    }

    const row = c.active
      ? rowsBefore(c.source === 'transcript' ? 'transcript' : 'archive') + currentSegmentRow(c)
      : rowsBefore('buffer') + Math.max(0, viewportY);

    return { segments: built.segments, total: built.total, viewportRows, row };
  }

  // Archive segment: computeWindow's geometry is purely scrollTop-driven, so seeking is
  // just placing scrollTop at the target row's pixel offset; render() picks up the rest
  // (page loads, spacer, window placement) on the next scroll/raf tick.
  function _seekArchive(c, offset) {
    if (!c.scrollEl || !c.seam) return false;
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
    c.scrollEl.scrollTop = Math.max(0, Number(offset) || 0) * rh;
    c.scheduleRender();
    return true;
  }

  // The transcript segment is now a page WINDOW (HistoryTranscriptPages),
  // not an accumulator -- `totalRows()` already reports the WHOLE virtual extent (known rows
  // + the not-yet-fetched slot), so a target row is "covered" (even if only virtually) once
  // it is inside [0, totalRows()). A target beyond that is reached by loading OLDER pages,
  // same as scrolling near the top edge does (_onTranscriptScroll), capped at 4 loads per
  // seek so a wild drag can never fire an unbounded fetch storm. The final
  // `_onTranscriptScroll` call (after landing scrollTop) picks up whichever page the target
  // row actually falls in -- including a row inside the virtual slot the loop above landed
  // on without resolving.
  async function _seekTranscript(c, offset) {
    const target = Math.max(0, Number(offset) || 0);
    const Pages = historyTranscriptPages();
    const totalKnown = () => (Pages && c._transcriptModel) ? Pages.totalRows(c._transcriptModel, { separator: true }) : 1;
    let loads = 0;
    while (target >= totalKnown() && !c._transcriptDone && loads < 4) {
      await c._loadOlderTranscriptWindow();
      loads += 1;
    }
    if (!c.active || !c.scrollEl) return false;
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
    const clamped = Math.max(0, Math.min(totalKnown() - 1, target));
    c.scrollEl.scrollTop = clamped * rh; // scrollTop is the one coordinate for every source, the native scroller included
    c._onTranscriptScroll();
    c._notifySegmentChange();
    return true;
  }

  /**
   * onSeek(row) -- a unified-scrollbar drag/click, in segment-map row space.
   * locate() names the segment the target row lives in; the dispatch below follows that.
   * @param {object} c a terminal-history-viewport.js Controller instance.
   * @param {number} row target row in segment-map space.
   */
  function seek(c, row) {
    const seg = historySegments();
    if (!seg) return false;
    const model = segmentModel(c);
    const loc = seg.locate(model.segments, row);
    if (loc.index === -1) return false;
    const fromKind = c.active ? (c.source === 'transcript' ? 'transcript' : 'archive') : 'buffer';
    const startedAt = Date.now();

    if (c.active && c._continuousSegment && c.source === 'transcript') { // The continuous reader never scrolls the live terminal
      const hs = historyScroller();
      if (loc.kind === 'painted') {
        if (!hs || !c.scrollEl) return false;
        let before = 0;
        for (let i = 0; i < loc.index; i += 1) before += Number(model.segments[i].rows) || 0;
        c.scrollEl.scrollTop = (before + loc.offset) * (Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17); // the document row, in the scroller's own coordinate
        hs.scheduleFetchAhead(c);
        c._notifySegmentChange();
        return true;
      }
      if (loc.kind === 'buffer') {
        if (hs && c.scrollEl) c.scrollEl.scrollTop = hs.restOf(c); // the live screen is rest: reaching it leaves the reader
        const seam = historyAppSeam();
        return seam ? seam.exitContinuous(c) : false;
      }
    }

    if (loc.kind === 'buffer') {
      const live = c.getLive && c.getLive();
      if (!live || !live.term) return false;
      const wasActive = c.active;
      if (wasActive) c.exit({ explicit: true, silent: true });
      // A scrollbar seek into the buffer segment
      // IS the user's own scroll intent. Every "user-initiated jump" call site already
      // in index.html (PageUp/Home key handlers, prompt-nav jumps -- see
      // `writer.followMode = false; writer._userScrollLocked = true;` immediately before
      // their own `term.scrollToLine`/`scrollPages` calls) does NOT rely on
      // `term.onScroll`'s own catch-all lock-setting to mark the hold -- that branch is
      // gated on render-controller mutation-queueing bookkeeping
      // (`_terminalProgrammaticScrollActive`) a synchronous caller cannot see land in
      // time, and rendering proved this unreliable under a live streaming session.
      // Reproduce the exact PageUp/Home sequence instead: mark the user-scroll-
      // interaction window (defense in depth for the onScroll catch-all/diagnostics),
      // pre-set followMode/_userScrollLocked BEFORE scrolling, scroll UNWRAPPED (no
      // `_withProgrammaticTerminalScroll` -- that stays reserved for a seek the READER
      // itself initiates, never a user-initiated one), then release the lock if the seek
      // actually landed at the live tail (`_isAtTerminalFollowBottom`), exactly like the
      // PageUp/Home handlers' own tail-readiness re-check. Every lookup is resolved at
      // call time off `globalThis` (not eval-time captured), same pattern as every other
      // cross-module reference in this file, so a Node unit test with no globals still
      // runs the scroll directly and simply skips the lock bookkeeping it has no writer/
      // session for.
      const markUserScroll = (typeof globalThis !== 'undefined' && globalThis._markTerminalUserScrollInteraction) || null;
      if (markUserScroll && live.session) markUserScroll(live.session, 'unified-scrollbar', 2000);
      if (live.writer) { live.writer.followMode = false; live.writer._userScrollLocked = true; }
      try { live.term.scrollToLine(loc.offset); } catch { /* expected: scroll on a disposed/detached terminal */ }
      const atFollowBottom = (typeof globalThis !== 'undefined' && globalThis._isAtTerminalFollowBottom) || null;
      if (live.writer && live.session && atFollowBottom && atFollowBottom(live.session)) {
        live.writer.followMode = true;
        live.writer._userScrollLocked = false;
      }
      if (wasActive) c._emitSeamCrossing(fromKind, 'buffer', startedAt);
      c._notifySegmentChange();
      return true;
    }

    if (loc.kind === 'archive' || loc.kind === 'transcript') {
      // _seekArchive is synchronous (boolean); _seekTranscript is async (may page older
      // windows first) -- Promise.resolve() normalizes both so the dispatch below always
      // awaits the real outcome before deciding whether to beacon a seam crossing.
      const finishSeek = function () {
        if (!c.active) return Promise.resolve(false);
        return Promise.resolve(c.source === 'transcript' ? _seekTranscript(c, loc.offset) : _seekArchive(c, loc.offset));
      };
      if (!c.active) {
        // Reuse the existing entry path (`enter('scrollbar')`) so bounds/seam/
        // refusals stay honest -- a refusal leaves the thumb where the buffer segment
        // ends, exactly like a wheel handoff refusal does.
        return Promise.resolve(c.enter('scrollbar')).then(function (entered) {
          if (!entered) return false;
          return finishSeek().then(function (ok) {
            if (ok) c._emitSeamCrossing('buffer', c.source === 'transcript' ? 'transcript' : 'archive', startedAt);
            return ok;
          });
        });
      }
      return finishSeek().then(function (ok) {
        if (ok && c.source !== fromKind) c._emitSeamCrossing(fromKind, c.source === 'transcript' ? 'transcript' : 'archive', startedAt);
        return ok;
      });
    }

    return false; // appView: no-op here (the app-view seam is owned elsewhere)
  }

  return Object.freeze({
    segmentModel, currentSegmentRow, seek, _seekArchive, _seekTranscript, computeWindow,
  });
});
