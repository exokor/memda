'use strict';

// park/bookmark/resume + resident
// accounting for the history reader, so its memory is retired with the tab through the
// EXISTING hot-cache pruner rather than a new timer (anti-goal: no memory timer, no
// performance.memory poll, no per-session byte estimator). Split out as its own module (not
// folded into terminal-history-viewport.js, which sits at its file-size ceiling) -- same
// call-through pattern as history-app-seam.js/history-seek.js: every exported function takes
// the Controller instance `c` as its first argument and reads/writes its fields rather than
// holding state of its own. The one exception, `c._bookmark`, is owned by the Controller for
// the same reason `c._appViewAnchor`/`c._continuousSegment` are -- it must survive `park()`
// disposing everything else on `c` via `c.exit()`.

(function initHistoryReaderPark(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryReaderPark = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryReaderPark() {
  function historyTranscriptPages() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryTranscriptPages)
      || (typeof require === 'function' ? require('./history-transcript-pages') : null);
  }

  // Sibling modules, resolved at call time (global in the browser, require under node) -- never at load time: they require each other.
  function paintedStore() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryPaintedRows)
      || (typeof require === 'function' ? require('./history-painted-rows') : null);
  }
  function scroller() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryScroller)
      || (typeof require === 'function' ? require('./history-scroller') : null);
  }

  // "bookmarks expire after 30 min ... after which the first wheel-up behaves as '".
  const BOOKMARK_TTL_MS = 30 * 60 * 1000;

  // Sum of every RESIDENT page across whichever page model `c` is actually using right now --
  // the archive segment's own `c.pages`, or the transcript segment's `c._transcriptModel.pages`
  // (only one of the two is ever populated for a given controller, but summing both is always
  // correct and needs no `c.source` branch). Mirrors what `renderTranscript`'s own
  // `contentLines` walks and what `residentStats()` below sums across every controller.
  function _residentPageCount(c) {
    const archivePages = c.pages ? c.pages.size : 0;
    const transcriptPages = c._transcriptModel ? c._transcriptModel.pages.size : 0;
    return archivePages + transcriptPages;
  }

  // the page the VIEWPORT is CURRENTLY showing, in the transcript page model's own index
  // space -- the same `Pages.pageAtRow()` lookup `applyTranscriptWindowBody`/
  // `onTranscriptScroll` (history-app-seam.js) already use, so "the bookmarked page" always
  // names the page actually on screen, never whichever page happened to be fetched last.
  function _currentTranscriptPage(c) {
    const Pages = historyTranscriptPages();
    const model = c._transcriptModel;
    if (!Pages || !model || model.pages.size === 0) return null;
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
    const scrollTop = Number(c.scrollEl && c.scrollEl.scrollTop) || 0;
    const clientHeight = Number(c.scrollEl && c.scrollEl.clientHeight) || 0;
    const viewportFirstRow = scrollTop / rh;
    const viewportLastRow = viewportFirstRow + (clientHeight / rh);
    const pageIndex = Pages.pageAtRow(model, (viewportFirstRow + viewportLastRow) / 2);
    const cursors = model.cursors.get(pageIndex) || { olderCursor: null, newerCursor: null };
    const pageOffset = Pages.offsetOfPage(model, pageIndex);
    const rowOffsetInPage = Math.max(0, Math.round(viewportFirstRow - pageOffset));
    return { pageIndex, olderCursor: cursors.olderCursor, newerCursor: cursors.newerCursor, rowOffsetInPage };
  }

  // the bookmark's SUBSTRATE. Cursors/pageIndex are copied out HERE, before `park()`'s own
  // `c.exit()` call clears `c._transcriptModel`/`c.pages` -- the bookmark never reads a
  // disposed model afterwards.
  // reader-fresh-region the top-edge row inside the painted region is named by its document index in the store's epoch --
  // { segment: 'painted', epoch, index } -- the one address that survives the reader (the transcript pages, the cut and the join do not).
  function _paintedBookmark(c) {
    const Pages = historyTranscriptPages();
    const model = c._transcriptModel;
    const p = model && model.painted;
    if (!c._continuousSegment || !Pages || !p || Pages.paintedCount(model) === 0 || !c.scrollEl) return null;
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
    const row = Math.floor((Number(c.scrollEl.scrollTop) || 0) / rh + 1e-6);
    const range = Pages.paintedRange(model);
    if (row < range.from || row > range.to) return null;
    const entry = Pages.paintedEntry(model, row - range.from); // a break row is addressed by the row after it
    return { segment: 'painted', epoch: p.epoch, index: entry.kind === 'row' ? entry.index : entry.at, pageIndex: null, olderCursor: null, newerCursor: null, rowOffsetInPage: 0 };
  }

  function _computeBookmark(c) {
    const cols = Number(c.termCols) || 0;
    const parkedAt = Date.now();
    const painted = _paintedBookmark(c);
    if (painted) return Object.assign(painted, { cols, parkedAt });
    if (c.source === 'transcript') {
      const page = _currentTranscriptPage(c);
      if (page) {
        return {
          segment: 'transcript', pageIndex: page.pageIndex,
          olderCursor: page.olderCursor, newerCursor: page.newerCursor,
          rowOffsetInPage: page.rowOffsetInPage, cols, parkedAt,
        };
      }
    }
    // The archive segment has no cursor concept (absolute row ranges -- see
    // terminal-history-viewport.js's own `pageIndexFor`/`computeWindow`). A bookmark still
    // records that a park happened; `resumeAtBookmark` below is a no-op for this segment, so
    // resuming falls back to a fresh '/ entry rather than guessing a cursor that does
    // not exist for this source.
    return { segment: 'archive', pageIndex: null, olderCursor: null, newerCursor: null, rowOffsetInPage: 0, cols, parkedAt };
  }

  // ("park(id, reason) -> boolean"): dispose the history Terminal, clear the
  // resident page model(s), abort in-flight fetches, remove the overlay DOM, set active=false
  // -- everything `Controller.prototype.exit({silent:true})` already does (same contract:
  // "the live pane is untouched", same aborter/DOM teardown). `park()` only adds the bookmark
  // capture (BEFORE exit clears the state it reads) and the diagnostic beacon (using the
  // rows/pages counted before disposal). Idempotent: exit() itself no-ops and returns false
  // when nothing is active, and this function mirrors that by refusing up front too.
  function park(c, reason) {
    if (!c || !c.active) return false;
    const rowsFreed = Number(c.term && c.term.rows) || 0;
    const pagesFreed = _residentPageCount(c);
    const bookmark = _computeBookmark(c);
    const hs = scroller(); // how far from live the reader was when it was parked (0 when it is not the native scroller)
    const distPx = hs && hs.isMounted(c) ? Math.max(0, Math.round(hs.restOf(c) - (Number(c._hs.scroller.scrollTop) || 0))) : 0;
    c.exit({ silent: true });
    c._bookmark = bookmark;
    if (typeof c.sendDiag === 'function') {
      try {
        c.sendDiag({ reason: reason || '', rowsFreed, pagesFreed, distPx }, 'history-reader-parked');
      } catch { /* expected: the park beacon is best-effort, same discipline as every sibling diag call (_emitSeamCrossing, _reportRefusal, ...) */ }
    }
    return true;
  }

  // pop (consume) `c`'s bookmark if one exists AND has not expired -- an expired
  // bookmark reads as none at all, so the caller's own fresh-entry path ('/ unchanged)
  // runs instead. Consuming rather than just reading means a bookmark is used AT MOST once;
  // detach()'s own teardown (Controller.destroy()) never reads `_bookmark`, so "or on detach"
  // is already satisfied by detach discarding the whole controller.
  function consumeBookmark(c, now) {
    const bm = c && c._bookmark;
    if (c) c._bookmark = null;
    if (!bm) return null;
    const at = Number(now) || Date.now();
    if (at - Number(bm.parkedAt || 0) > BOOKMARK_TTL_MS) return null; // expired -- plain ' entry
    return bm;
  }

  // fetch the bookmarked page back into a FRESH model, at the SAME index it was
  // bookmarked at, then position the surface at `rowOffsetInPage`. Cursor derivation
  // index convention, "index k+1 is the page OLDER than k", cursors kept per-page
  // forever): page P's own `newerCursor` is the boundary at P's NEWER edge, so
  // `direction=older` from it re-fetches P itself -- the same mechanic
  // `loadOlderTranscriptWindow` already uses with a NEIGHBOUR's `olderCursor` to re-fetch an
  // evicted page while that neighbour is still resident; here there is no neighbour left
  // resident at all (the whole model was disposed by park()), so the bookmark carries P's OWN
  // cursor pair instead. `olderCursor` + `direction=newer` is the symmetric fallback from P's
  // OLDER edge, used only when P has no `newerCursor` (P is the newest page overall -- but
  // page 0 needs no cursor fetch at all; the caller's plain fresh fetch already gets it, so
  // this function is a no-op for `pageIndex === 0`).
  //
  // Returns true on success (something is resident and positioned); false leaves the caller's
  // own '-equivalent fresh-page-0 fetch as the fallback -- never a blank reader
  // rule, unchanged for a resume that cannot be honoured).
  async function resumeAtBookmark(c, bookmark) {
    const Pages = historyTranscriptPages();
    if (!Pages || !c || !bookmark || bookmark.segment !== 'transcript') return false;
    const index = Number.isFinite(bookmark.pageIndex) ? bookmark.pageIndex : 0;
    if (index === 0) return false; // the newest page needs no cursor -- the caller's own plain fetch already gets it
    const cursor = bookmark.newerCursor || bookmark.olderCursor || null;
    if (!cursor) return false;
    const direction = bookmark.newerCursor ? 'older' : 'newer';
    let body;
    try {
      const res = await fetch(c._transcriptUrl(cursor, c.cfg.pageRows, direction), { credentials: 'same-origin' });
      body = await res.json();
    } catch { return false; /* expected: best-effort resume -- the caller falls back to a fresh ' entry, never a blank reader */ }
    if (!body || body.ok !== true || !Array.isArray(body.rows) || body.rows.length === 0) return false;
    Pages.insertPage(c._transcriptModel, index, body);
    c._renderTranscript();
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
    const offset = Pages.offsetOfPage(c._transcriptModel, index) + (Number(bookmark.rowOffsetInPage) || 0);
    // reader-scroll-write beacon: a resume that lands more than one pane from where the reader was is a
    // movement nobody scrolled, so it names itself (`resume`). The write is the same one it was.
    if (c.scrollEl) {
      const target = offset * rh; // one coordinate for every source (the native scroller included)
      const hs = scroller(); // resolved at call time, like resumePaintedRow's
      const before = Number(c.scrollEl.scrollTop) || 0;
      c.scrollEl.scrollTop = target;
      const after = Number(c.scrollEl.scrollTop) || 0;
      if (c._hs) c._hs.lastTop = after;
      if (hs && typeof hs.noteBigScroll === 'function' && Math.abs(after - before) > (Number(c.scrollEl.clientHeight) || 0)) {
        hs.noteBigScroll(c, 'resume', before, after, target);
      }
    }
    return true;
  }

  // the row a 'painted' bookmark names, when it can still be shown: the store is on the same epoch and still serves that index.
  // Anything else (another epoch while parked, a row below the floor) is a plain entry. -> the index, or null.
  function paintedResumeTarget(c, bookmark) {
    const store = paintedStore();
    const st = bookmark && bookmark.segment === 'painted' && store ? store.stateOf(c.sessionId) : null;
    return st && st.epoch === bookmark.epoch && Number.isSafeInteger(bookmark.index) && bookmark.index >= st.floor && bookmark.index < st.top ? bookmark.index : null;
  }

  // put the bookmarked painted row under the top edge. Called after every landing of the entry: a row above the join
  // is not in the document yet, so the painted rows between it and the first resident one are fetched (once) and the join is left to it
  // once it is resident; the wish is dropped when nothing is left that could bring it (no older page to ask for). -> true when the row was placed.
  function resumePaintedRow(c) {
    const index = c._paintedResume;
    if (index === null || index === undefined) return false;
    const Pages = historyTranscriptPages();
    const store = paintedStore();
    const hs = scroller();
    const model = c._transcriptModel;
    const p = model && model.painted;
    const st = store && p ? store.stateOf(c.sessionId) : null;
    if (!Pages || !hs || !c.scrollEl || !p || !st || st.epoch !== p.epoch || index < st.floor || index >= st.top) { c._paintedResume = null; return false; }
    if (index < p.join) {
      const from = store.contiguousFrom(c.sessionId);
      if (index < from) {
        if (c._paintedResumeFetched || from - index > 500) { c._paintedResume = null; return false; } // asked once already, or further below what the store holds than one request serves
        c._paintedResumeFetched = true;
        const first = Math.max(st.floor, index - 20);
        store.fetch(c, first, from - first).catch(() => { /* expected: best-effort -- the row then stays where the entry put the reader */ });
      } else c._paintedResume = null; // resident, but no older page will move the join up to it (the join never moves up)
      return false;
    }
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
    hs.applyAnchor(c, (Pages.paintedRange(model).from + Pages.paintedOffset(model, index)) * rh);
    c._paintedResume = null;
    hs.scheduleFetchAhead(c);
    return true;
  }

  // TerminalHistoryViewport.residentStats() -- summed across every controller. `parked`
  // counts a controller with a live bookmark (an expired one is still counted here --
  // residentStats() is an occupancy READ, not the TTL judgment `consumeBookmark` makes at
  // actual resume time).
  function residentStats(controllers) {
    let readers = 0; let parked = 0; let residentRows = 0; let residentPages = 0;
    for (const c of controllers.values()) {
      if (c.active) {
        readers += 1;
        residentRows += Number(c.term && c.term.rows) || 0;
        residentPages += _residentPageCount(c);
      } else if (c._bookmark) {
        parked += 1;
      }
    }
    return { readers, parked, residentRows, residentPages };
  }

  return Object.freeze({
    BOOKMARK_TTL_MS,
    park,
    consumeBookmark,
    resumeAtBookmark,
    paintedResumeTarget,
    resumePaintedRow,
    residentStats,
    // Exposed for tests and internal reuse -- not part of the module's own public surface.
    _computeBookmark, _currentTranscriptPage, _residentPageCount,
  });
});
