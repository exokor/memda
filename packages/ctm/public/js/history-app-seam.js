'use strict';

// The app-view seam -- Claude fullscreen hands the wheel to the reader at its
// top, and back -- split out of public/js/terminal-history-viewport.js (which had grown
// past its file-size ceiling), same pattern as the public/js/history-seek.js split.
// Every exported function takes the terminal-history-viewport.js Controller instance `c` as
// its first argument and calls back into it (c.getLive(), c._mountOverlay(), c.exit(),
// c._applyTranscriptWindowBody(), c._transcriptUrl(), c._emitSeamCrossing(),
// c._reportRefusal(), c._emitEntryFailureBeacon(), c.cfg, c._generation, ...) rather than
// holding any state of its own -- the state itself (c._appViewPrefetchGen/Promise/Anchor,
// c._appViewSegment) is still initialized in terminal-history-viewport.js's Controller
// constructor, since it is read there too (the reader's wheel-down-at-newest exit branches
// on c._appViewSegment). terminal-history-viewport.js keeps one-line Controller.prototype
// delegates for prefetchNextSegment/enterAboveApp/exitToApp/showBoundaryChip so every
// existing call site (self.showBoundaryChip(...), self.exitToApp(), the module
// prefetch()/enterAboveApp()/exitToApp() entry points) is unchanged.

(function initHistoryAppSeam(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryAppSeam = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryAppSeam() {
  function historySegments() {
    return (typeof globalThis !== 'undefined' && globalThis.HistorySegments)
      || (typeof require === 'function' ? require('./history-segments') : null);
  }

  // Resolved lazily (at call time, never at module-eval time) -- same reasoning as every
  // other cross-module resolver in this codebase (historySegments() above,
  // terminal-history-viewport.js's own historyWindowCore()/historyIdentity()/historySeek()):
  // terminal-history-viewport.js requires this module too (also lazily), so an eager
  // require() in either direction would be a cycle; a call-time one is not, since both sides
  // are fully evaluated and cached by the time either function actually runs.
  function terminalHistoryViewport() {
    return (typeof globalThis !== 'undefined' && globalThis.TerminalHistoryViewport)
      || (typeof require === 'function' ? require('./terminal-history-viewport') : null);
  }
  // The transcript segment's own page model -- see history-transcript-pages.js.
  function historyTranscriptPages() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryTranscriptPages)
      || (typeof require === 'function' ? require('./history-transcript-pages') : null);
  }
  // Park/bookmark/resume -- see history-reader-park.js.
  function historyReaderPark() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryReaderPark)
      || (typeof require === 'function' ? require('./history-reader-park') : null);
  }
  function entryHold() { return (typeof globalThis !== 'undefined' && globalThis.HistoryEntryHold) || (typeof require === 'function' ? require('./history-entry-hold') : null); } // The refused-entry memo -- history-entry-hold.js
  // The native scroller the continuous reader mounts on.
  function historyScroller() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryScroller)
      || (typeof require === 'function' ? require('./history-scroller') : null);
  }
  function paintedStore() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryPaintedRows)
      || (typeof require === 'function' ? require('./history-painted-rows') : null);
  }
  // The join's own module, for its pure landing diagnostics (landingDiag). The store above
  // re-exports findJoin but NOT landingDiag, so it is resolved here -- same lazy, call-time pattern (a global first, `require` under
  // node) as every other cross-module resolver in this file: history-painted-rows.js itself resolves row-join.js this same way.
  function rowJoin() {
    return (typeof globalThis !== 'undefined' && globalThis.RowJoin)
      || (typeof require === 'function' ? require('./row-join') : null);
  }
  function terminalWheel() {
    return (typeof globalThis !== 'undefined' && globalThis.TerminalWheel)
      || (typeof require === 'function' ? require('./terminal-wheel') : null);
  }
  function stateSyncClient() {
    return (typeof globalThis !== 'undefined' && globalThis.StateSyncClient)
      || (typeof require === 'function' ? require('./state-sync-client') : null);
  }

  const hasDom = typeof document !== 'undefined' && !!document.createElement;

  function appViewCoversAllReason() {
    const thv = terminalHistoryViewport();
    return (thv && thv.REFUSAL_REASONS && thv.REFUSAL_REASONS.APP_VIEW_COVERS_ALL) || 'app-view-covers-all';
  }

  // `cols` MUST match every later request for this session (c._resolvedTermCols,
  // terminal-history-viewport.js) -- else the server's cursor-staleness check silently
  // refuses every page past the first once `_buildHistoryTerm` resolves the REAL width
  // post-mount. See that method's own comment for the incident this closes.
  function appViewAnchorUrl(c) {
    const q = 'version=2&direction=older&maxRows=1&cols=' + encodeURIComponent(c._resolvedTermCols()) +
      (c.token ? '&token=' + encodeURIComponent(c.token) : '');
    return '/api/session/' + encodeURIComponent(c.sessionId) + '/history-window?' + q;
  }

  // Superseded below: idempotency was first tried per
  // (segment, generation), then per in-flight-vs-settled ("a call while a probe is
  // genuinely in flight is a no-op; a SETTLED promise never short-circuits a new gesture").
  // Both were wrong for the same reason: neither names WHICH gesture a probe belongs to, so
  // a caller (enterAboveApp) that runs right after a probe settles has no way to tell "this
  // gesture's own probe just finished, reuse it" from "a stale gesture, start fresh" -- it
  // always guessed the latter, so every hand-off re-fetched the anchor and first page even
  // when the wheel gesture's OWN probe (prefetchNextSegment(c,'app-wheel'), called once per
  // real gesture by index.html) had JUST completed (measured regression: organic
  // hand-off 959ms -> 1822ms, lost 1 of 20 crossings).
  //
  // Gesture identity is explicit, never re-derived from in-flight-
  // vs-settled. `c._appViewGesture` is a counter bumped once per real gesture (by
  // prefetchNextSegment('app-wheel'), or by enterAboveApp itself when no probe exists yet
  // for a direct call with no preceding wheel). `c._appViewPrefetchGesture` names which
  // gesture the LATEST probe (in flight or already settled) belongs to -- its own
  // `.then()`/`.finally()` steps re-check it (not just `_generation`) before touching shared
  // state, so a stale gesture's late-arriving response can never clobber a newer gesture's
  // already-settled anchor. `c._appViewPrefetchPromise` always names the LATEST probe;
  // enterAboveApp awaits whatever it currently points to.
  function prefetchAppViewAnchor(c, gesture) {
    if (c._appViewPrefetchInFlight && c._appViewPrefetchGesture === gesture) return false;
    c._appViewPrefetchInFlight = true;
    c._appViewAnchor = null;
    c._appViewFirstPage = null;
    c._appViewPrefetchGesture = gesture;
    const generation = c._generation;
    c._appViewPrefetchGen = generation;
    c._appViewPrefetchPromise = fetch(appViewAnchorUrl(c), { credentials: 'same-origin' })
      .then((res) => res.json())
      .then((body) => {
        if (c._generation !== generation || c._appViewPrefetchGesture !== gesture) return;
        const anchor = (body && body.ok === true && body.anchors) ? body.anchors.compactBoundary : null;
        c._appViewAnchor = anchor || null;
        if (!anchor) return null;
        return fetch(c._transcriptUrl(anchor.cursor, c.cfg.pageRows), { credentials: 'same-origin' })
          .then((r) => r.json())
          .then((firstBody) => {
            if (c._generation !== generation || c._appViewPrefetchGesture !== gesture) return;
            if (firstBody && firstBody.ok === true) c._appViewFirstPage = firstBody;
          });
      })
      .catch(() => { /* expected: best-effort prefetch -- enterAboveApp re-fetches the anchor itself if this failed */ })
      .finally(() => { if (c._appViewPrefetchGesture === gesture) c._appViewPrefetchInFlight = false; });
    return true;
  }

  // Also holds applyTranscriptWindowBody -- shared by
  // terminal-history-viewport.js's own _fetchTranscriptPage (both the older-pager and the
  // newer-repager) and enterAboveApp below (applying an already-fetched, prefetch-cached body
  // with no second round trip). Not appView-only, but moved here anyway: the split was the
  // only way to keep terminal-history-viewport.js under its file-size ceiling.
  //
  // The document the viewer scrolls, in rows -- a landing's `shift` is this after minus before.
  const documentRows = (c) => (c._transcriptModel ? historyTranscriptPages().totalRows(c._transcriptModel, { separator: true }) : 0);

  // Insert the page, evict by ROW distance from the
  // viewport (never "centre +/- 1 index"), re-render, and put scrollTop where the anchor the
  // viewport held BEFORE the landing now lives -- every landing (older, newer, estimate
  // correction, skeleton -> rows) goes through the same captureAnchor/anchoredScrollTop/
  // applyAnchor triple, so the row under the top edge moves by <= 1 px. `_transcriptDone` is the
  // SERVER's word only: a response with reachedStart === true, or ok with olderCursor null.
  // A stale cursor rebases the model on the newest window the server answered with; it never
  // ends paging. `opts.index`/`opts.direction` name which page this response fills and which
  // direction it was fetched in (default page 0, 'older'); `opts.cursor` is the cursor the
  // request carried (an empty page that hands the same cursor back is the end, not a loop).
  //
  // The v2
  // route ALWAYS answers HTTP 200 on its success path -- a business-logic refusal (no
  // transcript source, cursor expired, ...) is `ok: false` in a 200 body, not a non-2xx
  // status. So `body.ok !== true` is the refusal signal, independent of `res.ok`/`res.status`.
  function applyTranscriptWindowBody(c, body, resStatus, opts) {
    const index = (opts && Number.isFinite(opts.index)) ? opts.index : 0;
    const direction = (opts && opts.direction === 'newer') ? 'newer' : 'older';
    if (!body || body.ok !== true) {
      // Carry the real HTTP status and the server's own error/state code on the thrown
      // error -- _enterTranscript's first-window beacon needs both (httpStatus for the diag
      // row, code for the toast copy).
      const code = (body && (body.error || body.state)) || 'history_window_unavailable';
      const err = new Error(code);
      err.code = code;
      err.httpStatus = Number.isFinite(resStatus) ? resStatus : null;
      // Carry the server's human-readable refusal
      // cause alongside the code, so the toast can say WHY, not just which code refused.
      err.reason = (body && body.reason) || '';
      // source-missing diagnosis: the raw-Codex lane reports WHY in `coverage.reason`/`meta.reason`
      // (`base(state, generation, reason)` in lib/raw-codex-history-window.js), never in a top-level
      // `reason`, so that cause used to reach the entry-failure beacon as nothing at all. Carried on
      // its OWN field: `err.reason` drives the toast copy and stays exactly as it is.
      err.coverageReason = String((body && ((body.coverage && body.coverage.reason) || (body.meta && body.meta.reason))) || '');
      throw err;
    }
    const Pages = historyTranscriptPages();
    const hs = historyScroller();
    const rows = Array.isArray(body.rows) ? body.rows : [];
    let model = c._transcriptModel;
    const before = documentRows(c);
    const first = model.rowCounts.size === 0;
    const done = body.reachedStart === true || !body.olderCursor;
    // `cursorStale: true` means the server answered with the NEWEST window, not the one this
    // call asked for (the file identity changed). Rebase on it: a fresh model whose page 0 is
    // that window, the viewport held by its distance to the live terminal (rule a), every
    // request of the old chain aborted. The first window of an entry is already "newest".
    if (body.cursorStale === true && !first) {
      for (const idx of Array.from(c._transcriptAborters.keys())) abortTranscriptPage(c, idx);
      clearPageRetries(c);
      model = c._transcriptModel = rebuiltModel(c, model);
      c._transcriptDone = false;
      if (rows.length && c._continuousSegment) {
        landSeamPage(c, body, { reason: 'rebase' });
        return { ok: true, rows: rows.length, rebased: true, shift: documentRows(c) - before };
      }
      const snap = hs.captureAnchor(c, { rebase: true });
      if (rows.length) { Pages.insertPage(model, 0, body); if (done) c._transcriptDone = true; }
      const target = hs.anchoredScrollTop(c, snap);
      c._renderTranscript();
      hs.applyAnchor(c, target);
      return { ok: true, rows: rows.length, rebased: true, shift: documentRows(c) - before };
    }
    if (rows.length === 0 && first) {
      // Nothing to show at all -- the entry refuses (never guess); only the server's word ends paging.
      if (direction === 'older' && done) c._transcriptDone = true;
      return { ok: true, rows: 0 };
    }
    // An empty page that is not the end is an ordinary short page; the one that hands back the
    // cursor it was asked with can never make progress, so it is the end.
    const stuck = rows.length === 0 && !!(opts && opts.cursor) && body.olderCursor === opts.cursor;
    // In the continuous reader page 0 is the seam page -- it always lands cut against the live
    // screen as it is NOW. A page 0 that still has a newer neighbour is not the transcript's tail
    // (the file grew past it), so the model is rebuilt on a fresh newest window instead.
    if (c._continuousSegment && index === 0) {
      if (body.newerCursor) return rebaseSeamPage(c, rows.length);
      landSeamPage(c, body, { reason: (opts && opts.reason) || 'refetch', cursor: opts && opts.cursor }); // A seam refresh lands as 'refresh'
      if (direction === 'older' && (done || stuck)) { c._transcriptDone = true; if (stuck) c._transcriptModel.reachedStart = true; }
      return { ok: true, rows: rows.length, bytes: c._transcriptModel.bytes.get(index) || 0, shift: documentRows(c) - before };
    }
    const snap = hs.captureAnchor(c);
    Pages.insertPage(model, index, body);
    if (direction === 'older' && (done || stuck)) { c._transcriptDone = true; if (stuck) model.reachedStart = true; }
    const target = hs.anchoredScrollTop(c, snap);
    const win = hs.neededRowWindow(c, target);
    // Eviction floor = the fetch window itself (viewport +/- 1 pane is inside it): a page the
    // scheduler still wants is never evicted the moment it lands.
    const evicted = Pages.evict(model, { topRow: win.topRow, bottomRow: win.bottomRow });
    for (const evictedIndex of evicted) abortTranscriptPage(c, evictedIndex);
    c._renderTranscript();
    hs.applyAnchor(c, target);
    if (Pages.paintedCount(model) > 0) c._renderTranscript(); // the painted rows the window needs are known only once the anchor has moved scrollTop
    if (c._continuousSegment && index > 0) rejoin(c); // The page may hold the proof of a higher join
    // An empty older page moves nothing, so no scroll event would ask for the next one (each needs the previous page's olderCursor): every landing asks.
    if (index > 0) hs.scheduleFetchAhead(c);
    return { ok: true, rows: rows.length, bytes: model.bytes.get(index) || 0, shift: documentRows(c) - before };
  }

  // A scroll event only asks for a fetch-ahead frame; the scheduler (history-scroller.js)
  // decides once per animation frame which pages to request, never from the event itself.
  function onTranscriptScroll(c) {
    if (!c.active || !c.scrollEl || !c._transcriptModel) return;
    const hs = historyScroller();
    if (hs) hs.scheduleFetchAhead(c);
  }

  // The page fetch and its retry ladder live in history-page-fetch.js; these delegates keep
  // every name this file used and exported (resolved at call time -- the two files reach each other).
  function pageFetch() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryPageFetch)
      || (typeof require === 'function' ? require('./history-page-fetch') : null);
  }
  const viaPageFetch = (name) => (...args) => pageFetch()[name](...args);
  const fetchTranscriptPage = viaPageFetch('fetchTranscriptPage');
  const loadOlderTranscriptWindow = viaPageFetch('loadOlderTranscriptWindow');
  const loadNewerTranscriptWindow = viaPageFetch('loadNewerTranscriptWindow');
  const planPageFetch = viaPageFetch('planPageFetch');
  const pageRetryPending = viaPageFetch('pageRetryPending');
  const hasFailedPage = viaPageFetch('hasFailedPage');
  const clearFailedPage = viaPageFetch('clearFailedPage');
  const dropPageRetries = viaPageFetch('dropPageRetries');
  const clearPageRetries = viaPageFetch('clearPageRetries');
  const abortTranscriptPage = viaPageFetch('abortTranscriptPage');
  const seamPageRows = viaPageFetch('seamPageRows');

  // The page-0 landing and its join proof (landSeamPage/joinSeamPage/rejoin),
  // the retry ladder and the rebase probe now live in public/js/history-seam-rejoin.js (this
  // file's own file-size ceiling); these delegates keep every name this file used and exported
  // (resolved at call time -- the two files reach each other, exactly like history-page-fetch above).
  function seamRejoin() {
    return (typeof globalThis !== 'undefined' && globalThis.HistorySeamRejoin)
      || (typeof require === 'function' ? require('./history-seam-rejoin') : null);
  }
  const viaSeamRejoin = (name) => (...args) => seamRejoin()[name](...args);
  const rebuiltModel = viaSeamRejoin('rebuiltModel');
  const probeTranscriptPage = viaSeamRejoin('probeTranscriptPage');
  const currentLiveLines = viaSeamRejoin('currentLiveLines');
  const joinSeamPage = viaSeamRejoin('joinSeamPage');
  const cutRecord = viaSeamRejoin('cutRecord');
  const landSeamPage = viaSeamRejoin('landSeamPage');
  const rejoin = viaSeamRejoin('rejoin');
  const epochChanged = viaSeamRejoin('epochChanged');
  const restartedPainted = viaSeamRejoin('restartedPainted');
  const refreshSeamPage = viaSeamRejoin('refreshSeamPage');
  const followSeamWidth = viaSeamRejoin('followSeamWidth'); // Page 0 follows the live terminal's width
  const bodyCols = viaSeamRejoin('bodyCols'); // the width a body was rendered at (the drag case)
  const armSeamBehindRetry = viaSeamRejoin('armSeamBehindRetry');
  const resetSeamFollow = viaSeamRejoin('resetSeamFollow');
  const rebaseSeamPage = viaSeamRejoin('rebaseSeamPage');

  // TerminalHistoryViewport.prefetch(id, reason): 'app-wheel' is the app-view hand-off
  // path (called from the wheel listener's forwarded-wheel-up branch -- decideWheel's
  // 'forward' action only fires for a mouse-claiming alt-screen session, i.e. exactly the
  // app-view case); every other reason is the existing normal-buffer top-of-page prefetch.
  function prefetchNextSegment(c, reason) {
    if (reason === 'app-wheel') {
      if (c.active) return false;
      // This call IS the gesture boundary (index.html calls it once per real
      // wheel gesture) -- bump the counter and start THIS gesture's own probe.
      c._appViewGesture = (Number(c._appViewGesture) || 0) + 1;
      return prefetchAppViewAnchor(c, c._appViewGesture);
    }
    return c.prefetchNewestPage(true);
  }

  // enterAboveApp(reason): refuses (vocabulary, APP_VIEW_COVERS_ALL) when the server
  // anchor is null; otherwise mounts the reader with the transcript segment whose NEWEST row
  // is the compact boundary. The reader's bottom is the boundary row; rows after it are
  // Claude's own view and are never fetched.
  async function enterAboveApp(c, reason) {
    if (c.active) return true;
    if (c._enteringAppView) return false;
    c._enteringAppView = true;
    const startedAt = Date.now();
    try {
      const live = c.getLive();
      if (!live || !live.term || !live.container) return false;
      if (!live.container.querySelector('.xterm')) return false;
      const generation = c._generation;
      // Reuse the CURRENT gesture's probe -- in flight or already settled --
      // rather than blindly starting a new one (that unconditional call was the regression:
      // it re-fetched the anchor and first page even when the wheel gesture's own probe had
      // just completed). Only start a fresh probe when none exists for the current gesture
      // at all (a direct enterAboveApp call with no preceding wheel gesture).
      if (!c._appViewPrefetchGesture || c._appViewPrefetchGesture !== c._appViewGesture) {
        c._appViewGesture = (Number(c._appViewGesture) || 0) + 1;
        prefetchAppViewAnchor(c, c._appViewGesture);
      }
      try { await c._appViewPrefetchPromise; } catch { /* expected: best-effort prefetch */ }
      if (c._generation !== generation) return false;
      if (c.active) return true;
      const anchor = c._appViewAnchor;
      const reasonCode = appViewCoversAllReason();
      if (!anchor) {
        c.lastError = reasonCode;
        c._reportRefusal(reasonCode);
        return false;
      }
      c.source = 'transcript';
      c.enterReason = reason || '';
      c._mountOverlay(live); // ensureStyle() runs inside c._buildDom()
      c._appViewSegment = true;
      // A fresh page model, same as _enterTranscript -- the prefetched
      // anchor page inserts as index 0 (the newest page of THIS segment, right above the
      // compact-boundary seam into the app view), fetched with the anchor's own cursor rather
      // than "no cursor" (which would fetch from the tail of the whole transcript instead).
      c._transcriptModel = historyTranscriptPages().createModel({ pageRows: c.cfg.pageRows });
      c._transcriptDone = false;
      c.spacerEl.style.height = '0px';
      // prefetchAppViewAnchor already fetched exactly this cursor's first window into
      // c._appViewFirstPage -- apply it through the SAME path a live fetch takes (no second
      // round trip) instead of re-fetching a page already paid for.
      let first;
      const cachedPage = c._appViewFirstPage;
      c._appViewFirstPage = null;
      if (cachedPage) {
        c._histPrefetched = true;
        try { first = applyTranscriptWindowBody(c, cachedPage, 200, { index: 0, direction: 'older' }); }
        catch (err) { first = { ok: false, rows: 0, error: err }; }
      } else {
        c._histPrefetched = false;
        first = await fetchTranscriptPage(c, 0, anchor.cursor, 'older');
      }
      if (!c.active) return false;
      if (!first.ok) {
        // A real request/parse error is not "nothing older than what
        // Claude is showing" (APP_VIEW_COVERS_ALL) -- mirror _enterTranscript's OWN failed-
        // first-window branch (terminal-history-viewport.js) exactly: the real server error
        // code, the same beacon, and the toast. _enterTranscript defers its toast to
        // `enter()`'s own `_settleDeferredRefusalToast` because ITS caller may still have a
        // more specific archive-fallback reason pending; enterAboveApp has no such fallback
        // chain (this is the only attempt), so there is nothing to defer FOR -- toast
        // directly. Also bypasses `_reportRefusal` on purpose: its `refusalDisposition()`
        // call would trip the "unknown reason" assertion on a raw server error code, same
        // reason `_enterTranscript` never calls it here either.
        const err = first.error;
        c.lastError = (err && err.code) || (err && err.message) || String(err);
        c._appViewSegment = false;
        c.exit({ silent: true });
        c._emitEntryFailureBeacon('transcript', err, startedAt);
        c._toastRefusal(c.lastError, err && err.reason);
        return false;
      }
      if (first.rows === 0) {
        // An ACTUAL empty first window above the boundary -- there really
        // is nothing older to show.
        c.lastError = reasonCode;
        c._appViewSegment = false;
        c.exit({ silent: true });
        c._emitEntryFailureBeacon('transcript', first.error, startedAt);
        c._reportRefusal(reasonCode);
        return false;
      }
      // The boundary chip is an IN-FLOW band in this reader's own flex column
      // (`.ctm-history-affordance-chip`, order:-1 -- terminal-history-viewport.js STYLE_TEXT), so mounting it shrinks
      // the scroll surface and RAISES the DOM's maximum scrollTop by the band's height (one chip row, ~30 px at this
      // fixture's row height). The bottom-pin below must therefore be written AFTER the chip exists: written first, it
      // clamps to the taller pre-chip box (7596 - 792 = 6804) and leaves the reader one chip-height above its own seam
      // (6804 + 762 = 7566 < 7596) until the chip's own removal 1.8 s later lifts the clamp back. Mounting first makes
      // `scrollTop = scrollHeight` the one write the browser clamps against the box that actually exists, with or
      // without the band.
      showBoundaryChip(c, 'transcript');
      c.scrollEl.scrollTop = c.scrollEl.scrollHeight;
      c._emitSeamCrossing('appView', 'transcript', startedAt);
      return true;
    } finally {
      c._enteringAppView = false;
    }
  }

  // exitToApp(): the reader's wheel-down-at-newest exit for the app-view segment. Exits
  // silently (no returnToLiveSeam -- the app owns its own alt-screen viewport, there is no
  // archive/live scrollback seam to preserve here), restores focus to the live terminal,
  // shows the 'live' boundary chip, and emits the transcript->appView crossing. The NEXT
  // wheel event goes through decideWheel as usual (forward again).
  function exitToApp(c) {
    if (!c.active || !c._appViewSegment) return false;
    const startedAt = Date.now();
    c._appViewSegment = false;
    c.exit({ silent: true });
    const live = c.getLive && c.getLive();
    try { if (live && live.term) live.term.focus(); } catch { /* expected: focus is best-effort */ }
    showBoundaryChip(c, 'live');
    c._emitSeamCrossing('transcript', 'appView', startedAt);
    return true;
  }

  // showBoundaryChip(kind): reuses the affordance chip element/styles. Text =
  // HistorySegments.CHIP_TEXT[kind], visible for CHIP_MS then fades (opacity transition,
  // then removed). Never shown on the initial mount from the buffer top (those call sites
  // don't call this), and never while the reader is closed and the live term is already at
  // its own tail (guard: viewportY === baseY). The old
  // sticky 'live updated ↓' variant (`opts.sticky`, watching frames for the frozen
  // copy's own honesty) is gone with the frozen copy itself -- every chip here fades the same
  // way now.
  function showBoundaryChip(c, kind) {
    if (!hasDom) return false;
    const seg = historySegments();
    const text = seg && seg.CHIP_TEXT && seg.CHIP_TEXT[kind];
    if (!text) return false;
    if (!c.active) {
      const live = c.getLive && c.getLive();
      try {
        const buf = live && live.term && live.term.buffer && live.term.buffer.active;
        if (buf && buf.type === 'normal' && (Number(buf.viewportY) || 0) >= (Number(buf.baseY) || 0)) return false;
      } catch { /* expected: best-effort guard -- an unreadable buffer never suppresses the chip */ }
    }
    const live = c.getLive && c.getLive();
    // Continuous: the band's spacer scrolls, so the chip goes in the pane container (always visible).
    const container = (c._continuousSegment ? null : c.el) || (live && live.container);
    if (!container) return false;
    if (c._boundaryChipTimer) { clearTimeout(c._boundaryChipTimer); c._boundaryChipTimer = null; }
    if (c._boundaryChipFadeTimer) { clearTimeout(c._boundaryChipFadeTimer); c._boundaryChipFadeTimer = null; }
    // Always starts a FRESH chip (unlike `_syncAffordanceChip`, which intentionally reuses
    // the same element while re-syncing to the SAME container) -- a crossing can re-target a
    // different container (e.g. exitToApp's "Back to live" chip lands on the LIVE container,
    // not the reader's `c.el` an immediately-prior "Re-drawn from transcript" chip used), so
    // any stale element from a PRIOR crossing is torn down first.
    if (c._boundaryChipEl) { try { c._boundaryChipEl.remove(); } catch { /* expected: already detached */ } c._boundaryChipEl = null; }
    // The actual create/update-text DOM write is the SAME primitive `_syncAffordanceChip`
    // uses (terminal-history-viewport.js `_mountChipText`), tracked under this chip's own
    // element field (`_boundaryChipEl`, distinct from the transient refusal chip's `_chipEl`
    // -- the two can be live at different times for different reasons, so they keep separate
    // slots) -- only the fade-after-`CHIP_MS` behavior below is unique to this caller.
    const chip = c._mountChipText(container, text, 'historyBoundaryChip', '_boundaryChipEl');
    chip.style.transition = 'opacity 300ms';
    chip.style.opacity = '1';
    const chipMs = (seg && Number(seg.CHIP_MS)) || 1500;
    c._boundaryChipTimer = setTimeout(function () {
      c._boundaryChipTimer = null;
      if (!c._boundaryChipEl) return;
      c._boundaryChipEl.style.opacity = '0';
      c._boundaryChipFadeTimer = setTimeout(function () {
        c._boundaryChipFadeTimer = null;
        if (c._boundaryChipEl) { try { c._boundaryChipEl.remove(); } catch { /* expected: already detached */ } c._boundaryChipEl = null; }
      }, 300);
    }, chipMs);
    return true;
  }

  // serializeLiveRows lives in its own UMD module (checked against
  // state-sync-cell-codec.js's getter conventions) -- resolved lazily like
  // every other cross-module lookup in this file.
  function liveRowsSerializer() {
    return (typeof globalThis !== 'undefined' && globalThis.LiveRowsSerializer)
      || (typeof require === 'function' ? require('./live-rows-serializer') : null);
  }

  // Moved out of terminal-history-viewport.js -- that file is at its
  // file-size ceiling; the ORIGINAL body is unchanged
  // for the plain-transcript case, see `continuous`/`drawSeam` below: Controller.prototype
  // `_renderTranscript` is now a one-line delegate to this function.
  // Terminal rows = the RESIDENT window's rows (+1 separator when the seam is drawable) +,
  // in continuous mode ONLY, the frozen live-rows snapshot -- positioned inside the virtual
  // spacer at its own absolute offset; spacer height = the model's totalRows() (known +
  // virtual + separator) + the live rows, like the archive's seam.totalRows.
  //
  // For a continuous-mode controller the seam+live rows are drawn when
  // page 0 is resident OR nothing has been fetched yet at all (`rowCounts.size === 0` -- the
  // very first tick, before any network round trip: the reader must paint
  // [seam][live] on THAT tick). Bug fix: drawing them unconditionally
  // whenever `continuous` put the seam/live rows right after whichever page happens to be the
  // OLDEST RESIDENT one -- wrong once page 0 (and maybe more) have been evicted by scrolling
  // up, since the Terminal is positioned at `offsetOfPage(firstResidentIndex)` and the seam
  // belongs at the very BOTTOM (after page 0), not there. Once page 0 is evicted the seam/live
  // rows go back to virtual (still counted in the spacer below, never drawn) until scrolling
  // back down re-fetches page 0 -- exactly the plain-transcript rule, `rowCounts.size === 0`
  // is the only continuous-only addition (the FIRST tick, where nothing has been visited yet
  // so `page0Resident` alone would wrongly read as "virtual").
  // A numeric fact or null -- never a zero-filled guess. `Number(null)`/`Number('')` are 0,
  // so a missing terminal/row count must be rejected BEFORE the numeric coercion, not after.
  function numOrNull(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    return Number.isFinite(Number(v)) ? Number(v) : null;
  }

  function renderTranscript(c) {
    if (!c.term || !c._transcriptModel) return;
    const Pages = historyTranscriptPages();
    const model = c._transcriptModel;
    const hs = historyScroller();
    if (hs) hs.refreshLiveRows(c);
    const range = Pages.residentRange(model);
    const segs = historySegments();
    const continuous = !!c._continuousSegment;
    const page0Resident = model.pages.has(0);
    const drawSeam = page0Resident || (continuous && model.rowCounts.size === 0);
    // The divider says how the join was decided (nothing landed yet: not proven).
    const cutKind = continuous && model.rowCounts.size > 0 && c._continuousCut ? c._continuousCut.kind : null;
    const joinText = cutKind === 'proven' ? segs && segs.SEAM_TEXT.joinProven
      : cutKind === 'overlap' ? segs && segs.SEAM_TEXT.joinOverlap(c._continuousCut.repeat, c._continuousCut.extra) : segs && segs.SEAM_TEXT.joinUnproven;
    const seamRowText = segs ? segs.seamRow(continuous ? joinText : segs.SEAM_TEXT.transcript, c.termCols) : '';
    // Resident pages, oldest (range.firstIndex, the largest page number) first -- rendered
    // top to bottom in the same order they sit in the virtual spacer.
    const contentLines = [];
    // Instrumentation: count what the assembly actually emits, per source, from the real
    // construction -- never from subtraction. `content` from the page-row loop, `skeleton` from the
    // holes and the initial skeleton state, `loadFailure` from the retry row's unshift below.
    let contentCandidateRows = 0;
    let skeletonCandidateRows = 0;
    if (range.firstIndex !== null) {
      for (let index = range.firstIndex; index >= range.lastIndex; index -= 1) {
        const pageRows = model.pages.get(index);
        if (!pageRows) {
          // A transient hole (a far page landed before the pages between it and the window): draw it as skeleton
          // rows of exactly the size the layout gives it, so every row below stays row-exact.
          const r = Pages.rangeOfPage(model, index);
          const holeRows = r ? Math.max(0, r.to - r.from + 1) : 0;
          for (let k = 0; k < holeRows; k += 1) { contentLines.push('\x1b[2m\u22ef\x1b[0m'); skeletonCandidateRows += 1; }
          continue;
        }
        for (const l of pageRows) { contentLines.push('\x1b[0m' + String(l == null ? '' : l).replace(/\r?\n$/, '')); contentCandidateRows += 1; }
      }
    }
    // NO live rows are ever concatenated here -- the bottom
    // segment is the real live `.xterm` in the same scroller, never a copy painted into this
    // history Terminal. Nothing loaded yet -> dim skeleton rows above the seam.
    const skeleton = continuous && model.rowCounts.size === 0;
    if (skeleton) for (let i = 0; i < (Number(c._skeletonRows) || 0); i += 1) { contentLines.push('\x1b[2m\u22ef\x1b[0m'); skeletonCandidateRows += 1; }
    // Place the resident window at its absolute offset -- the OLDEST resident page
    // (range.firstIndex) sits at the SMALLEST offset, i.e. the top of the resident block.
    let topOffset = range.firstIndex === null ? 0 : Pages.offsetOfPage(model, range.firstIndex);
    // A page above the resident window that ran out of retries shows ONE row at the band's
    // top edge -- it takes the last row of the unloaded region just above the window, so nothing
    // below it moves.
    let loadFailureCandidateRows = 0;
    if (segs && topOffset >= 1 && range.firstIndex !== null && c._pageRetry
      && Array.from(c._pageRetry).some(([index, st]) => st.failed && index > range.firstIndex)) {
      contentLines.unshift(segs.seamRow(segs.SEAM_TEXT.loadFailed, c.termCols));
      topOffset -= 1;
      loadFailureCandidateRows = 1;
    }
    // The band's one load-failed seam row, named by the pane row it occupies
    // (the row just above the resident window), or null when there is none. `SeamSelection` is given no rect there.
    c._loadFailedRow = loadFailureCandidateRows ? topOffset : null;
    // The painted rows that are inside the window the reader wants. With page 0 resident they follow the
    // divider (extended up to `join`, so the block stays contiguous); without it they are the whole block, at their own offset.
    const paint = paintedBlock(c, model, page0Resident, skeleton);
    c._paintedSkeleton = paint ? paint.missing : null;
    let lines;
    if (paint && !drawSeam) { lines = paint.lines; topOffset = paint.docRow; } else {
      lines = drawSeam ? contentLines.concat([seamRowText]) : contentLines;
      if (paint && drawSeam) lines = lines.concat(paint.lines);
    }
    // Bounds -- Terminal rows never exceed the resident rows + 1 (the seam). Rows =
    // exactly the rendered line count, no padding; this is the ONLY place that sets it (the RO
    // callback re-measures rowHeight and calls back in here instead of resizing).
    const wantRows = Math.max(1, lines.length);
    const prevRows = c.term.rows;
    if (c._paintedRows === undefined) c._paintedRows = prevRows; // (reset by resetContinuous on every exit)
    // Row-diff path: the same block start, the last paint acknowledged, at most half the rows changed -> write only those
    // (decided BEFORE the resize below drops the paint cache). Anything else repaints the whole block.
    // A shrink drops rows from the bottom only while the cursor is at home (a diff payload ends there; a full one leaves it at the end).
    // The band this render draws is the band whose payload is queued and not yet parsed (a second render in the same task, e.g. the
    // anchor moved scrollTop): nothing to write. Without this the grown Terminal's dropped paint cache made it a full erase-all repaint.
    const inFlight = !!c._bandQueued && c._bandStart === topOffset && !!c._bandLines && c._bandLines.length === lines.length && wantRows === c.term.rows && changedRows(c._bandLines, lines).length === 0;
    const changed = c._bandLines && c._bandStart === topOffset && c._painted != null && c._pendingPaint === c._painted && (c._bandHome || wantRows >= prevRows) ? changedRows(c._bandLines, lines) : null;
    const rowDiff = !!changed && changed.length * 2 <= lines.length;
    if (!inFlight) { c._bandLines = lines; c._bandStart = topOffset; }
    if (!inFlight) c._bandHome = rowDiff && changed.length === 0 && wantRows === prevRows ? !!c._bandHome : rowDiff; // nothing written: the cursor did not move
    const payload = rowDiff
      ? changed.map((i) => '\x1b[' + (i + 1) + ';1H\x1b[2K' + lines[i]).join('') + '\x1b[H'
      : '\x1b[H\x1b[2J' + lines.join('\r\n');
    if (!inFlight) {
      if (wantRows !== c.term.rows) {
        try { c.term.resize(c.termCols, wantRows); } catch { /* expected: resize on a disposed terminal during teardown */ }
        // xterm drops rows on shrink, so a re-grow must repaint -- invalidate the paint
        // cache only when the row count actually changes, never on an unrelated re-render.
        c._painted = null;
      }
    }
    // Instrumentation (read-only, ONE bounded latest record per controller --
    // never a global store, a timer, payload text, or a geometry/readiness write). The branch is
    // the ACTUAL assembly branch after the evidence above; the emitted counts are that branch's
    // own, measured from construction, so emittedContentRows + emittedSkeletonRows +
    // emittedSeamRows + emittedPaintedRows + emittedLoadFailureRows === assembledLinesLength
    // holds in every branch (the paint-only branch replaces content/skeleton/load-failure with
    // the painted lines). Recorded on the same assembly generation.
    const paintOnly = !!paint && !drawSeam;
    const assemblyBranch = paintOnly ? 'paint-only'
      : drawSeam ? (paint ? 'content-seam-paint' : 'content-seam') : 'content';
    const pageIndexes = Array.from(model.pages.keys()).sort((a, b) => a - b);
    // A known numeric lifecycle generation is required before ANY acknowledgement can be proven:
    // an unknown generation must never be coerced to 0, and null === null is never proof.
    const knownLifecycleGeneration = numOrNull(c._generation);
    const record = {
      renderGeneration: (c._renderDiagnostics && Number(c._renderDiagnostics.renderGeneration) || 0) + 1,
      lifecycleGeneration: knownLifecycleGeneration,
      assemblyBranch,
      pageIndexes: pageIndexes.slice(0, 50),
      pageIndexTruncated: pageIndexes.length > 50,
      page0Resident,
      drawSeam,
      continuous,
      residentContentRows: Array.from(model.pages.values()).reduce((n, rows) => n + rows.length, 0),
      contentCandidateRows,
      skeletonCandidateRows,
      loadFailureCandidateRows,
      emittedContentRows: paintOnly ? 0 : contentCandidateRows,
      emittedSkeletonRows: paintOnly ? 0 : skeletonCandidateRows,
      emittedSeamRows: paintOnly ? 0 : (drawSeam ? 1 : 0),
      emittedPaintedRows: paintOnly ? paint.lines.length : (paint && drawSeam ? paint.lines.length : 0),
      emittedLoadFailureRows: paintOnly ? 0 : loadFailureCandidateRows,
      assembledLinesLength: lines.length,
      wantRows,
      actualTerminalRows: null,
      resizeRequested: !inFlight && wantRows !== prevRows,
      resizeApplied: null,
      pendingPaint: null,
      bandQueued: null,
      paintAcknowledged: null,
      paintAcknowledgeUnknownReason: null,
      acknowledgeProvenGeneration: null, // set to the lifecycle generation a release actually proved
      acknowledgedTerminalRows: null,
      unknownPhase: null, // set on the record only while an unknown ack reason is present
      // The band beacon's own facts -- the row HASH of the last CONTENT line this render drew above the divider (never its
      // text) and how many content lines that was. Read back by landSeamPage's beacon off the SAME record.
      bandLastHash: contentLines.length && rowJoin() ? rowJoin().hashRow(contentLines[contentLines.length - 1]) : null, // a host without row-join.js loaded records null, never throws
      bandContentRows: contentLines.length,
    };
    c._renderDiagnostics = record; // the ONE latest record: replacing it bounds memory; resetContinuous clears it
    const rh = Number(c.rowHeight) > 0 ? Number(c.rowHeight) : 17;
    // The spacer's height is the model's own extent for EVERY source; the skeleton
    // state has nothing to size it from but the skeleton rows, the divider and the painted rows. The
    // caller that knows a page landed above the viewport anchors scrollTop.
    const total = skeleton
      ? Math.max((Number(c.scrollEl && c.scrollEl.clientHeight) || 0) / rh, (Number(c._skeletonRows) || 0) + 1 + Pages.paintedCount(model))
      : Pages.totalRows(model, { separator: true });
    if (hs) hs.setSpacerHeightAnchored(c, total * rh, 0);
    else c.spacerEl.style.height = (total * rh) + 'px';
    // Skeleton: bottom-aligned, so the seam row sits directly above the painted rows and the live terminal.
    const topPx = skeleton ? Math.max(0, total * rh - lines.length * rh) : topOffset * rh;
    if (c.windowEl) c.windowEl.style.top = topPx + 'px';
    c._winPx = { top: topPx, bottom: topPx + lines.length * rh }; // What the resident window covers
    if (hs && c._hs) hs.syncSkeleton(c);
    if (!inFlight) {
      // (never a blank row): a grown Terminal has blank rows until the queued paint is parsed, and the
      // window has already moved to its new top -- so until that paint's own callback runs, the window is clipped
      // to the rows that were already painted; whatever it no longer covers shows the skeleton tile underneath.
      // The token keeps an earlier paint's callback from releasing the clip a later render still needs.
      const win = c.windowEl;
      const token = c._paintClipToken = (Number(c._paintClipToken) || 0) + 1;
      const paintedRows = Math.min(prevRows, Number(c._paintedRows) || prevRows);
      if (win && paintedRows > 0 && wantRows > paintedRows) { win.style.height = (paintedRows * rh) + 'px'; win.style.overflow = 'hidden'; }
      const release = () => {
        c._bandQueued = false;
        c._paintedRows = wantRows;
        if (win && c._paintClipToken === token) { win.style.height = ''; win.style.overflow = ''; }
        // Acknowledgement truth: this release may run now (nothing was written), in the
        // write's own callback, or never (a stale callback for an older render). `true` only
        // when the callback belongs to the LATEST record, with the matching clip token and the
        // same lifecycle generation; anything else is unknown -> null plus the reason (unknown
        // is never a false success). A stale callback can never claim a later record: it only
        // marks its own record, and it downgrades the latest only while the latest is still
        // unproven (its own later release is the one that may prove it).
        const latestRecord = c._renderDiagnostics;
        const latest = latestRecord === record;
        const tokenMatches = c._paintClipToken === token;
        const currentGeneration = numOrNull(c._generation);
        // A proof requires a KNOWN numeric record generation matching a KNOWN numeric current
        // generation: unknown must never be coerced to 0, and null === null is not proof.
        const lifecycleMatches = record.lifecycleGeneration !== null && record.lifecycleGeneration === currentGeneration;
        if (latest && tokenMatches && lifecycleMatches) {
          record.paintAcknowledged = true;
          record.paintAcknowledgeUnknownReason = null;
          record.acknowledgeProvenGeneration = record.lifecycleGeneration;
          record.acknowledgedTerminalRows = numOrNull(c.term && c.term.rows);
        } else if (!latest) {
          record.paintAcknowledged = null;
          record.paintAcknowledgeUnknownReason = 'stale-callback-from-older-record';
          record.acknowledgeProvenGeneration = null;
          record.acknowledgedTerminalRows = null;
          if (latestRecord && latestRecord.paintAcknowledged === false) {
            latestRecord.paintAcknowledged = null;
            latestRecord.paintAcknowledgeUnknownReason = 'stale-callback-from-older-record';
          }
        } else {
          record.paintAcknowledged = null;
          record.paintAcknowledgeUnknownReason = !tokenMatches ? 'stale-clip-token' : 'stale-lifecycle-generation';
          record.acknowledgeProvenGeneration = null;
          record.acknowledgedTerminalRows = null;
        }
      };
      record.paintAcknowledged = false; // newly queued work: acknowledged only in its own release callback
      if (rowDiff && changed.length === 0 && wantRows === prevRows) release(); // nothing to write: the screen already shows these rows
      else if (c._queueAcknowledgedPaint(payload, function () { c._bandQueued = false; renderTranscript(c); }, release)) c._bandQueued = true; // the retry draws again whatever is on the screen
      else if (c._pendingPaint === undefined || c._pendingPaint === c._painted) release();
    } else {
      // The in-flight path reuses an earlier queue and writes nothing this generation, so it
      // cannot prove this generation's paint: the fact is unknown, not a false success.
      record.paintAcknowledged = null;
      record.paintAcknowledgeUnknownReason = 'in-flight-reused-earlier-queue';
    }
    // actualTerminalRows / resizeApplied / bandQueued / pendingPaint are READ FACTS at getter
    // time (below), not frozen at assembly: the terminal is resized and the paint queue drains
    // after this render returns, so reading them here would be stale by construction. The
    // assembly counts and the generation stay immutable on the record.
    c._notifySegmentChange();
    { const wire = typeof globalThis !== 'undefined' ? globalThis.SeamSelectionWire : null; if (wire && typeof wire.relayout === 'function') wire.relayout(c); } // This repaint just moved the pane rows the overlay draws on
  }

  // The painted region to draw for this render -- { docRow, lines, missing } or null. The region is a list of entries from
  // `join` to `top`: one row per document index, and one `break` entry (a labelled rule) right before the row at each unproven stretch boundary
  // strictly inside it (Pages.paintedEntry). `docRow` is the document row of the first entry drawn, `missing` the INDICES of rows drawn as dim
  // skeleton rows (not in the store yet; fetch-ahead asks for them). Rows are written exactly as stored. The skeleton state (nothing loaded)
  // draws all of them.
  function paintedBlock(c, model, page0Resident, skeleton) {
    const Pages = historyTranscriptPages();
    const store = paintedStore();
    const hs = historyScroller();
    const segs = historySegments();
    const p = model.painted;
    const count = Pages.paintedCount(model);
    if (!p || !store || count === 0) return null;
    const range = Pages.paintedRange(model);
    let first = 0; // region offsets
    let last = count - 1;
    if (!skeleton) {
      const win = hs.neededRowWindow(c);
      const lo = Math.max(range.from, win.topRow);
      const hi = Math.min(range.to, win.bottomRow);
      if (hi < lo) return null;
      first = page0Resident ? 0 : lo - range.from;
      last = hi - range.from;
    }
    const entries = [];
    for (let offset = first; offset <= last; offset += 1) entries.push(Pages.paintedEntry(model, offset));
    const rowEntries = entries.filter((entry) => entry.kind === 'row');
    const stored = new Map();
    if (rowEntries.length) {
      const lowest = rowEntries[0].index;
      store.rowsOf(c.sessionId, lowest, rowEntries[rowEntries.length - 1].index + 1).forEach((row, i) => stored.set(lowest + i, row));
    }
    const missing = [];
    const lines = entries.map((entry) => {
      if (entry.kind === 'break') return segs.seamRow(segs.SEAM_TEXT.gapBreak(entry.reason), c.termCols);
      const row = stored.get(entry.index);
      if (row === undefined) { missing.push(entry.index); return '\x1b[2m\u22ef\x1b[0m'; }
      return '\x1b[0m' + row;
    });
    return { docRow: range.from + first, lines, missing };
  }
  // The indices of `next` that differ from `previous` (rows past the old end count as changed).
  function changedRows(previous, next) {
    const out = [];
    for (let i = 0; i < next.length; i += 1) if (previous[i] !== next[i]) out.push(i);
    return out;
  }

  // The painted region as the beacon reports it -- rows between the join and `top`, how many
  // of them are not resident, the epoch, the revision and the breaks drawn; null with no painted region.
  function paintedSummary(c) {
    const p = c._transcriptModel && c._transcriptModel.painted;
    const store = paintedStore();
    if (!p || !store) return null;
    return { epoch: p.epoch, revision: p.revision, breaks: historyTranscriptPages().paintedBreaks(c._transcriptModel).length, rows: Math.max(0, p.top - p.join), holes: store.holes(c.sessionId, p.join, p.top).reduce((n, h) => n + h.count, 0) };
  }
  // The join fields of the history-seam-crossing beacon (terminal-history-viewport.js spreads them into its diag row).
  function joinDiag(c) {
    const sc = c._continuousCut || null;
    const pr = paintedSummary(c) || c._paintedLast || null;
    return {
      joinKind: sc ? sc.kind : null, joinRun: sc ? sc.run : null, joinOverlap: sc ? sc.overlap : null, joinReason: sc ? sc.reason : null,
      joinVerified: sc && typeof sc.verified === 'boolean' ? sc.verified : null, joinHidden: sc && Number.isSafeInteger(sc.hidden) ? sc.hidden : null, // Did a content proof back this landing, and how many transcript rows it cut
      joinBelow: sc && Number.isSafeInteger(sc.below) ? sc.below : null, // Rows the app held below its screen when the window proof ran (0 for a plain proof, null with no cut record)
      paintedTimeFrom: sc && Number.isSafeInteger(sc.timeFrom) ? sc.timeFrom : null, paintedSkipped: sc && Number.isSafeInteger(sc.skipped) ? sc.skipped : null,
      paintedFence: sc && Number.isSafeInteger(sc.fence) ? sc.fence : null, // No record carries a fence any more, so this is always null; kept so the beacon's key set does not shrink
      joinRepeat: sc ? sc.repeat : null, joinExtra: sc ? sc.extra : null,
      joinDup: sc && Number.isSafeInteger(sc.dup) ? sc.dup : null, joinBlk: sc && typeof sc.blk === 'string' ? sc.blk : null, // The landing diagnostics of an unproven landing, null when the landing proved
      joinWhy: sc && typeof sc.why === 'string' ? sc.why : null, // WHICH rule refused the word join (`noknown`/`cover`/`loss`), null with no diagnostics
      joinLossAt: sc && Number.isSafeInteger(sc.lossAt) ? sc.lossAt : null, joinLossCls: sc && typeof sc.lossCls === 'string' && sc.lossCls ? sc.lossCls : null, // Only a `loss` names the refusing row (rows from the transcript end) and its kind
      paintedRows: pr ? pr.rows : 0, paintedHoles: pr ? pr.holes : 0, paintedEpoch: pr ? pr.epoch : null, paintedRevision: pr ? pr.revision : null, paintedBreaks: pr ? pr.breaks : 0,
      joinAnchored: sc && Number.isSafeInteger(sc.anchored) ? sc.anchored : null, joinAnchorWhy: sc && typeof sc.anchorWhy === 'string' ? sc.anchorWhy : null, // How many painted rows the anchor kept back, and why it refused when it did (null with no anchor attempt)
      seamRefreshes: Number.isFinite(c._seamRefreshes) ? c._seamRefreshes : null, // the ladder's request count
      ...(c._exitDiag || {}), // an exit's own: distPx, exitBy
    };
  }

  // The ONE reset point for continuous-mode state -- called from
  // Controller.prototype.exit (one line, before its existing teardown) so leaving the reader
  // always clears it, never leaking into the next plain transcript/archive entry.
  // Also unmounts the native scroller (spacer removed, `.xterm` restored, scrollTop 0) -- the
  // live terminal was never moved or copied, so there is nothing else to undo.
  function resetContinuous(c) {
    clearPageRetries(c); // A pending retry never outlives the reader
    resetSeamFollow(c); // Nor the behind-retry timer
    c._paintedRows = undefined; c._paintClipToken = 0;
    c._renderDiagnostics = null; // The latest render record never outlives the reader
    c._bandLines = null; c._bandStart = undefined; c._bandHome = false; c._bandQueued = false; c._paintedSkeleton = null; // the row-diff path's memory and the painted rows drawn as skeleton
    c._paintedLast = paintedSummary(c); c._rejoinKey = undefined; c._paintedResume = null; // the exit beacon reports the region the reader closed with
    if (c._transcriptModel) c._transcriptModel.painted = null;
    { const store = paintedStore(); if (store) store.abort(c); } // painted-rows requests in flight; the store itself stays (the tab is still viewed)
    c._seamRaw = null; // The raw page 0 belongs to this open only (`_continuousCut` stays for the exit beacon)
    const hs = historyScroller();
    if (hs && hs.isMounted(c)) hs.unmountScroller(c, { reason: 'exit' });
    c._continuousSegment = false;
    c._skeletonMount = false;
  }

  // The continuous reader's own exit (scroll reached the
  // live terminal, Escape, End) -- mirrors exitToApp's shape exactly (silent exit, best-effort
  // live focus, 'live' chip, the transcript->appView crossing beacon). `resetContinuous`
  // (called first thing by `c.exit`) unmounts the native scroller.
  // The beacon says how far from live the reader was (distPx, measured before the exit) and how it closed (`by`: 'scroll'
  // at rest, 'key' Escape/End -- the default, 'typed' a keystroke), so "never scrolled back" reads apart from "live unreachable".
  function exitContinuous(c, by) {
    if (!c.active || !c._continuousSegment) return false;
    const startedAt = Date.now();
    const hs = historyScroller();
    c._exitDiag = { distPx: hs && hs.isMounted(c) ? Math.max(0, Math.round(hs.restOf(c) - (Number(c._hs.scroller.scrollTop) || 0))) : 0, exitBy: by || c._exitBy || 'key' };
    c._exitBy = undefined;
    c.exit({ silent: true });
    const live = c.getLive && c.getLive();
    try { if (live && live.term) live.term.focus(); } catch { /* expected: focus is best-effort */ }
    showBoundaryChip(c, 'live');
    c._emitSeamCrossing('transcript', 'appView', startedAt);
    c._exitDiag = null;
    return true;
  }

  // The newest transcript page, fetched ahead of the first wheel
  // tick so `enterContinuous` almost never pays a round trip on the tick that opens the reader.
  // Armed (by index.html) the first time a session is seen as an app view, on tab activation of
  // such a session, and on mouseenter of the pane -- `opts.reason` names which. Deduplicated:
  // one in flight at a time, and a body already cached is kept while it is younger than
  // MIN_REFRESH_MS or (younger than `ttlMs` = 10 s AND the session's last-applied output
  // sequence has not moved). The sequence is `session._stateSyncBaseline.seq` -- the last
  // state-sync frame this client applied (state-sync-client.js commitBaseline), qualified by
  // its socketGeneration. The fetch lives under its OWN token, not `_generation`: exit() bumps
  // the generation, and the prefetch made for the NEXT entry must survive the previous exit.
  const PREFETCH_TTL_MS = 10000;
  const PREFETCH_MIN_REFRESH_MS = 1500;
  function liveSeqKey(session) {
    const baseline = session && session._stateSyncBaseline;
    return baseline ? String(Number(baseline.socketGeneration) || 0) + ':' + (Number(baseline.seq) || 0) : '';
  }
  // The newest painted rows the store lacks (a tab viewed while the screen scrolled further than a frame carries)
  // fetched with the page so entry can join against them. One request at most, in flight one at a time; older holes wait for the viewport.
  const PREFETCH_PAINTED_ROWS = 250;
  function prefetchPaintedHoles(c) {
    const store = paintedStore();
    const st = store ? store.stateOf(c.sessionId) : null;
    if (!st || c._continuousPrefetchPaintedInFlight) return false;
    const holes = store.holes(c.sessionId, st.top - PREFETCH_PAINTED_ROWS, st.top);
    if (!holes.length) return false;
    const last = holes[holes.length - 1];
    c._continuousPrefetchPaintedInFlight = true;
    store.fetch(c, holes[0].from, last.from + last.count - holes[0].from)
      .catch(() => { /* expected: best-effort prefetch -- the reader's fetch-ahead asks for the holes again */ })
      .finally(() => { c._continuousPrefetchPaintedInFlight = false; });
    return true;
  }
  // The wheel handler's own agent detection (index.html: _isClientCodexSession/_isClientClaudeSession,
  // classic-script globals from core/session-selectors.js) -- reused, not duplicated; the old
  // session.agentType read stays as the fallback where those globals are absent (node unit tests).
  function liveAgentKind(session) {
    const g = typeof globalThis !== 'undefined' ? globalThis : {};
    if (typeof g._isClientCodexSession === 'function' && typeof g._isClientClaudeSession === 'function') {
      return g._isClientCodexSession(session) ? 'codex' : (g._isClientClaudeSession(session) ? 'claude' : '');
    }
    return session.agentType || (session.meta && session.meta.agentType) || '';
  }
  // The continuous reader can only
  // serve a provider the server has a reader source for -- claude (JSONL window) or codex (rollout
  // lanes), i.e. `historyReader: 'transcript'` in index.html's CLIENT_AGENT_CAPABILITIES, read through its
  // _clientAgentCaps/_clientAgentTypeForSession globals. Every other provider (opencode, gemini, memda,
  // cursor, shell) is 'none': its wheel-up forwards the SGR report to the app instead of opening a
  // reader that exits at once with source-missing. The ONE implementation -- index.html calls it as
  // HistoryAppSeam.historyReader (index.html sits at its hard size ceiling); the claude/codex fallback
  // is for node unit tests, where those globals are absent.
  function historyReader(session) {
    const g = typeof globalThis !== 'undefined' ? globalThis : {};
    if (typeof g._clientAgentCaps === 'function' && typeof g._clientAgentTypeForSession === 'function') {
      return g._clientAgentCaps(g._clientAgentTypeForSession(session)).historyReader === 'transcript';
    }
    if (!session) return false;
    const kind = liveAgentKind(session);
    return kind === 'codex' || kind === 'claude';
  }
  function prefetchContinuousPage(c, opts) {
    if (!c || c.active || c._continuousPrefetchInFlight || (entryHold() && entryHold().state(c.sessionId).mode === 'held')) return false; // A held session is not prefetched either -- no query while the refusal is live (RFC 9520 section 3.2)
    const ttlMs = Number(opts && opts.ttlMs) > 0 ? Number(opts.ttlMs) : PREFETCH_TTL_MS;
    let key = '';
    try {
      const live = c.getLive && c.getLive();
      const term = live && live.term;
      const session = live && live.session;
      const buf = term && term.buffer && term.buffer.active;
      const Wheel = terminalWheel();
      const StateSync = stateSyncClient();
      if (!term || !session || !buf || !Wheel || !StateSync
        || typeof Wheel.wheelFacts !== 'function' || typeof Wheel.decideWheel !== 'function'
        || typeof StateSync.terminalMouseState !== 'function' || typeof StateSync.terminalWheelRoute !== 'function') return false;
      const mouse = term._core && term._core.coreMouseService;
      const decision = Wheel.decideWheel(Wheel.wheelFacts({
        deltaY: -1,
        wheelStartViewportY: buf.viewportY,
        bufferType: buf.type,
        baseY: buf.baseY,
        viewportY: buf.viewportY,
        tuiAltScreen: session._tuiAltScreen,
        frameMouse: session._mouse,
        tuiAppMouse: session._tuiAppMouse,
        tuiMouseEnc: session._tuiMouseEnc,
        xtermProtocol: mouse && mouse.activeProtocol,
        xtermEncoding: mouse && mouse.activeEncoding,
        exited: session._exited,
        agentKind: liveAgentKind(session),
        hasScrollback: Number(buf.baseY) > 0,
        readerOpen: !!c.active,
        historyReader: historyReader(session),
      }), {
        terminalMouseState: StateSync.terminalMouseState,
        terminalWheelRoute: StateSync.terminalWheelRoute,
      });
      // `deltaY: -1` above: this probe asks "would a wheel-UP open the reader?" -- a proven mouse OR
      // a Codex alt-screen tab (codexAltReaderUp) answers yes.
      // A provider with no reader source never prefetches -- its wheel-up forwards to the app.
      if (!decision.historyReader || !decision.isAlt || decision.parkedInLocalScrollback
        || !(decision.mouseActive || decision.codexAltReaderUp)) return false;
      key = liveSeqKey(session);
    } catch {
      // expected: unreadable live terminal/session facts fail closed before any prefetch state mutation
      return false;
    }
    prefetchPaintedHoles(c);
    const now = Date.now();
    const age = now - (Number(c._continuousPrefetchAt) || 0);
    if (c._continuousPrefetchBody && c._continuousPrefetchAt && age < ttlMs
      && (age < PREFETCH_MIN_REFRESH_MS || (key && key === c._continuousPrefetchKey))) return false;
    const token = (Number(c._continuousPrefetchToken) || 0) + 1;
    c._continuousPrefetchToken = token;
    c._continuousPrefetchReason = String((opts && opts.reason) || '');
    c._continuousPrefetchInFlight = true;
    c._continuousPrefetchBody = null;
    c._continuousPrefetchPromise = fetch(c._transcriptUrl(null, seamPageRows(c), 'older'), { credentials: 'same-origin' }) // by definition a continuous-reader fetch, though the reader is still closed
      .then((res) => res.json())
      .then((body) => {
        const ref = entryHold() ? entryHold().refusalOf(body) : (body && body.ok === true ? null : {}); // A refused prefetch (tab-activate, hover) is remembered too -- the first gesture must not shake either
        if (c._continuousPrefetchToken !== token || c._destroyed) return; if (!body || ref) { if (body && ref && entryHold()) entryHold().note(c.sessionId, ref); return; } if (entryHold()) entryHold().clear(c.sessionId); // A usable page forgets the refusal, so the NEXT entry mounts it from this cached body
        c._continuousPrefetchBody = body;
        c._continuousPrefetchKey = key;
        c._continuousPrefetchAt = Date.now();
      })
      .catch(() => { /* expected: best-effort prefetch -- enterContinuous re-fetches itself if this failed */ })
      .finally(() => { if (c._continuousPrefetchToken === token) c._continuousPrefetchInFlight = false; });
    return true;
  }

  // At entry: the cached body if it is still usable -- inside its TTL, or the output
  // sequence has not moved since it was fetched. Consumed (at most once) either way.
  function takePrefetchedBody(c, live) {
    const body = c._continuousPrefetchBody;
    if (!body) return null;
    c._continuousPrefetchBody = null;
    const at = Number(c._continuousPrefetchAt) || 0;
    if (!at) return body;
    const key = liveSeqKey(live && live.session);
    return (Date.now() - at < PREFETCH_TTL_MS || (key && key === c._continuousPrefetchKey)) ? body : null;
  }

  // Mounts the
  // continuous reader SYNCHRONOUSLY on the wheel tick that opens it -- the history band goes
  // in flow above the live terminal inside the native scroller and scrollTop lands
  // `deltaYPx` above rest, all before any await. A cached prefetch is cut FIRST and mounted
  // as real rows (the first paint is honest); otherwise the band paints skeleton rows and the
  // "loading older history" chip shows while the newest page fetches, then lands anchored.
  async function enterContinuous(c, reason, opts) {
    if (c.active) return true;
    if (c._enteringContinuous) return false;
    c._enteringContinuous = true;
    const startedAt = Date.now();
    try {
      const hold = entryHold() ? entryHold().state(c.sessionId) : null; // A remembered refusal never mounts the skeleton -- held toasts and moves nothing, expired probes once; INSIDE the try, so the flag's finally clears on this return too
      if (hold && hold.mode !== 'none' && !(c._continuousPrefetchBody && c._continuousPrefetchBody.ok === true)) { if (hold.mode === 'probe') prefetchContinuousPage(c, { reason: 'held-probe' }); else c._toastRefusal(hold.refusal.code, hold.refusal.reason); return false; }
      const live = c.getLive();
      if (!live || !live.term || !live.container) return false;
      if (!live.container.querySelector('.xterm')) return false;
      const hs = historyScroller();
      if (!hs) return false;
      const generation = c._generation;
      const liveTerm = live.term;
      const viewportRows = Math.max(1, Number(liveTerm.rows) || 1);
      const deltaYPx = Math.max(1, Number(opts && opts.deltaYPx) || 1);
      // The live screen the cached page is joined against -- read NOW, before mount, before any await.
      const liveLines = currentLiveLines(c);
      c._continuousCut = null;
      // A bookmark left by a PRIOR park() re-enters at that page instead
      // of the newest one -- consumed (at most once) BEFORE the mount so an expired bookmark
      // reads as none and this is a plain entry either way.
      const hrp = historyReaderPark();
      const bookmark = hrp ? hrp.consumeBookmark(c) : null;
      const resuming = !!(bookmark && bookmark.segment === 'transcript' && bookmark.pageIndex);
      const paintedIndex = hrp && bookmark ? hrp.paintedResumeTarget(c, bookmark) : null; // A painted bookmark is honoured only on the same segment; else a plain entry
      c._paintedResume = paintedIndex; c._paintedResumeFetched = false;
      let cached = resuming ? null : takePrefetchedBody(c, live);
      const cachedUsable = !!(cached && cached.ok === true && Array.isArray(cached.rows) && cached.rows.length > 0);
      let preCut = null;
      let entryPainted = null;
      let entryCut = null;
      if (cachedUsable) {
        const joined = joinSeamPage(c, cached, liveLines, { fresh: true });
        // A cached page whose join is `none` is stale or unprovable (the screen moved past it): discard it and take the
        // skeleton entry + a fresh fetch below.
        if (joined.join.kind !== 'none') { preCut = cached; entryCut = joined.cut; entryPainted = joined.painted; c._continuousCut = cutRecord(joined, 'entry'); c._seamRaw = cached; c._seamCols = bodyCols(c, cached); c._rejoinKey = joined.from + ':' + (joined.painted ? joined.painted.top : 0) + ':0:' + (joined.painted ? joined.painted.revision : 0); } else cached = null; // The cached page records the width it was rendered at, so a later live resize re-fetches it
      }
      c._histPrefetched = !!cached;
      c.source = 'transcript';
      c.enterReason = reason || '';
      c._appViewSegment = false;
      c._continuousSegment = true;
      c._transcriptModel = historyTranscriptPages().createModel({ pageRows: c.cfg.pageRows, liveRows: viewportRows });
      c._transcriptModel.painted = entryPainted || restartedPainted(c); // the region at entry (the cached page's join, else every resident painted row), before the mount so the entry geometry already has the clip
      historyTranscriptPages().setCut(c._transcriptModel, entryCut); // the mount inserts the cached page whole; the cut hides what the painted rows replace
      c._transcriptDone = false;
      try {
        hs.mountScroller(c, live, { deltaYPx, prefetched: preCut });
      } catch (err) {
        c._continuousSegment = false; c._transcriptModel = null; c._seamRaw = null;
        throw err;
      }
      if (!c._hs) { c._continuousSegment = false; c._transcriptModel = null; c._seamRaw = null; return false; }
      // Same hand-off _mountOverlay makes: the reader owns the keyboard from here on.
      try { liveTerm.blur(); } catch { /* expected: blur is best-effort; the _handleTerminalData gate is the real guard */ }
      try { c.el.focus({ preventScroll: true }); } catch { /* expected: focus is a UX nicety, not the input guard */ }
      c.active = true;
      c._notifySegmentChange();
      c._emitSeamCrossing('appView', 'transcript', startedAt);
      showBoundaryChip(c, resuming || paintedIndex !== null ? 'continueReading' : 'transcript');
      if (preCut) { if (hrp) hrp.resumePaintedRow(c); hs.scheduleFetchAhead(c); return true; } // A page 0 cut to nothing needs the next older page; the frame requests only what the window needs

      if (resuming) {
        const resumed = await hrp.resumeAtBookmark(c, bookmark);
        if (c._generation !== generation || !c.active) return false;
        if (resumed) { c._skeletonMount = false; hs.syncSkeleton(c); return true; }
        // Resume failed (page evicted server-side, network error, ...) -- fall
        // through to the ordinary fetch below rather than leaving the reader blank.
      }

      // Skeleton mounted: resolve the newest page. A cached-but-unusable body is judged by the
      // same checks below (failEntry), exactly like a fetched one.
      let probe;
      if (cached) {
        probe = { ok: true, body: cached, status: 200 };
      } else {
        // The loading chip is the scroller's (syncSkeleton): shown while skeleton rows are visible.
        probe = await probeTranscriptPage(c, null);
      }
      if (c._generation !== generation || !c.active) return false;
      // Entry requires content -- a failed probe, a `body.ok !== true` refusal, or an
      // actually-empty first page must never leave the reader mounted with only skeleton rows
      // (the user had to press Esc to get out). Exit silently (mirrors `enterAboveApp`'s own
      // failed-first-window branch), re-focus the live terminal ourselves (`exit({silent:true})`
      // skips its own focus-restore), toast the server's reason, and beacon the failure.
      const failEntry = (err) => {
        if (entryHold()) entryHold().note(c.sessionId, { code: c.lastError, reason: (err && (err.coverageReason || err.reason)) || '' }); // Remember THIS refusal, so the next gesture inside the hold mounts nothing
        c.exit({ silent: true });
        try { if (live.term) live.term.focus(); } catch { /* expected: focus is best-effort */ }
        c._toastRefusal(c.lastError, err && err.reason);
        c._emitEntryFailureBeacon('transcript', err, startedAt);
        return false;
      };
      if (!probe.ok) {
        const err = probe.error;
        c.lastError = (err && err.code) || (err && err.message) || String(err);
        return failEntry(err);
      }
      const body = probe.body;
      if (!body || body.ok !== true) {
        const code = (body && (body.error || body.state)) || 'history_window_unavailable';
        c.lastError = code;
        const err = new Error(code);
        err.code = code;
        err.reason = (body && body.reason) || '';
        // Same as applyTranscriptWindowBody: the server's own WHY (coverage.reason / meta.reason),
        // kept on its own field so the entry-failure beacon can report it without touching the toast.
        err.coverageReason = String((body && ((body.coverage && body.coverage.reason) || (body.meta && body.meta.reason))) || '');
        return failEntry(err);
      }
      if (!Array.isArray(body.rows) || body.rows.length === 0) {
        const reasonCode = appViewCoversAllReason();
        c.lastError = reasonCode;
        const err = new Error(reasonCode);
        err.code = reasonCode;
        err.reason = body.reason || '';
        return failEntry(err);
      }
      landSeamPage(c, body, { reason: 'entry' });
      return true;
    } finally {
      c._enteringContinuous = false;
    }
  }

  // (diagnostic shape): the ONE bounded latest render record, as a DETACHED plain
  // snapshot -- a fresh object with its arrays cloned, so a caller can never mutate the
  // producer's state. null when this controller has no record (never rendered, or cleared by
  // resetContinuous). Read-only: it neither renders nor mutates geometry/readiness.
  function readRenderDiagnostics(c) {
    const record = c && c._renderDiagnostics;
    if (!record) return null;
    // The assembly counts + generation are immutable on the record; bandQueued / pendingPaint /
    // actualTerminalRows are READ facts read HERE, at getter time, since the terminal is resized
    // and the paint queue drains after the render returns. `pendingPaint` is the outstanding
    // question only -- a real viewport keeps `_pendingPaint = payload` even after the ack while
    // `_painted` advances, so `_pendingPaint != null && _pendingPaint !== _painted` is the honest
    // "a paint is queued and not yet parsed" fact; null when the property is absent.
    const hasPendingPaint = Object.prototype.hasOwnProperty.call(c, '_pendingPaint');
    const outstandingPaint = hasPendingPaint && c._pendingPaint != null && c._pendingPaint !== c._painted ? true : (hasPendingPaint ? false : null);
    const actualTerminalRows = numOrNull(c.term && c.term.rows);
    const unknownReason = record.paintAcknowledgeUnknownReason || null;
    return {
      renderGeneration: record.renderGeneration,
      lifecycleGeneration: record.lifecycleGeneration,
      assemblyBranch: record.assemblyBranch,
      pageIndexes: Array.isArray(record.pageIndexes) ? record.pageIndexes.slice() : [],
      pageIndexTruncated: record.pageIndexTruncated,
      page0Resident: record.page0Resident,
      drawSeam: record.drawSeam,
      continuous: record.continuous,
      residentContentRows: record.residentContentRows,
      contentCandidateRows: record.contentCandidateRows,
      skeletonCandidateRows: record.skeletonCandidateRows,
      loadFailureCandidateRows: record.loadFailureCandidateRows,
      emittedContentRows: record.emittedContentRows,
      emittedSkeletonRows: record.emittedSkeletonRows,
      emittedSeamRows: record.emittedSeamRows,
      emittedPaintedRows: record.emittedPaintedRows,
      emittedLoadFailureRows: record.emittedLoadFailureRows,
      assembledLinesLength: record.assembledLinesLength,
      wantRows: record.wantRows,
      actualTerminalRows,
      resizeRequested: record.resizeRequested,
      // Tri-state: without a known terminal row count neither "applied" nor "not applied" can be
      // proven, so the fact is null -- a boolean is reported only when actualTerminalRows is known.
      resizeApplied: actualTerminalRows === null ? null : actualTerminalRows === record.wantRows,
      pendingPaint: outstandingPaint,
      bandQueued: !!c._bandQueued,
      paintAcknowledged: record.paintAcknowledged,
      acknowledgeProvenGeneration: record.acknowledgeProvenGeneration,
      paintAcknowledgeUnknownReason: unknownReason,
      unknownPhase: unknownReason ? 'read' : null,
      acknowledgedTerminalRows: record.acknowledgedTerminalRows,
    };
  }

  return Object.freeze({
    prefetchNextSegment, enterAboveApp, exitToApp, showBoundaryChip, applyTranscriptWindowBody,
    onTranscriptScroll, fetchTranscriptPage, loadOlderTranscriptWindow, loadNewerTranscriptWindow,
    renderTranscript, resetContinuous, readRenderDiagnostics,
    enterContinuous, prefetchContinuousPage, rejoin, epochChanged, joinDiag, historyReader,
    exitContinuous,
    // The fetch-ahead scheduler's window onto the page fetcher's retry bookkeeping.
    planPageFetch, pageRetryPending, hasFailedPage, clearFailedPage, dropPageRetries, abortTranscriptPage,
    // Exposed for tests and internal reuse -- not part of the module's own public surface.
    _prefetchAppViewAnchor: prefetchAppViewAnchor, _appViewAnchorUrl: appViewAnchorUrl,
    landSeamPage, joinSeamPage, currentLiveLines, probeTranscriptPage, refreshSeamPage, armSeamBehindRetry, resetSeamFollow, followSeamWidth,
  });
});
