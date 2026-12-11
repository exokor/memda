'use strict';

// The seam half of the continuous reader -- the page-0 landing (landSeamPage),
// the join proof against the painted rows and the live screen (joinSeamPage/cutRecord/rejoin), the
// retry ladder (armSeamBehindRetry/resetSeamFollow/refreshSeamPage) and the rebase probe
// (probeTranscriptPage/rebaseSeamPage) -- split out of public/js/history-app-seam.js (which had
// grown past its file-size ceiling), same pattern as that file's own history-page-fetch.js split
// and as public/js/history-seek.js before it.
//
// Every function here takes the terminal-history-viewport.js Controller instance `c` as its first
// argument and holds no state of its own (the held raw page is c._seamRaw, the width it was
// requested at is c._seamCols, the cut is c._continuousCut, the retry state is c._seamRetry*).
// history-app-seam.js delegates every name it used and exported before, resolved lazily at call
// time (the two files reach each other), so no call site changes.
//
// Page 0 records the width it was
// requested at (c._seamCols, set wherever c._seamRaw is set) and `followSeamWidth` re-fetches it
// through the existing 'refresh' path whenever the LIVE terminal's cols differ from it.

(function initHistorySeamRejoin(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistorySeamRejoin = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistorySeamRejoin() {
  // Resolved lazily (at call time, never at module-eval time) -- same reasoning as every other
  // cross-module resolver in this codebase: history-app-seam.js delegates to this module too, so an
  // eager require() in either direction would be a cycle; a call-time one is not, since both sides
  // are fully evaluated and cached by the time either function actually runs.
  function historyTranscriptPages() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryTranscriptPages)
      || (typeof require === 'function' ? require('./history-transcript-pages') : null);
  }
  function historyScroller() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryScroller)
      || (typeof require === 'function' ? require('./history-scroller') : null);
  }
  function paintedStore() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryPaintedRows)
      || (typeof require === 'function' ? require('./history-painted-rows') : null);
  }
  function rowJoin() {
    return (typeof globalThis !== 'undefined' && globalThis.RowJoin)
      || (typeof require === 'function' ? require('./row-join') : null);
  }
  // park/bookmark/resume -- see history-reader-park.js.
  function historyReaderPark() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryReaderPark)
      || (typeof require === 'function' ? require('./history-reader-park') : null);
  }
  function liveRowsSerializer() {
    return (typeof globalThis !== 'undefined' && globalThis.LiveRowsSerializer)
      || (typeof require === 'function' ? require('./live-rows-serializer') : null);
  }
  // The page fetch and its retry ladder live in history-page-fetch.js; these delegates name
  // exactly the calls this half makes (resolved at call time -- the two files reach each other).
  function pageFetch() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryPageFetch)
      || (typeof require === 'function' ? require('./history-page-fetch') : null);
  }
  const viaPageFetch = (name) => (...args) => pageFetch()[name](...args);
  const fetchTranscriptPage = viaPageFetch('fetchTranscriptPage');
  const seamPageRows = viaPageFetch('seamPageRows');
  const abortTranscriptPage = viaPageFetch('abortTranscriptPage');
  const clearPageRetries = viaPageFetch('clearPageRetries');

  // A rebase: a fresh model on the same geometry that keeps the painted region (landSeamPage decides what it becomes).
  function rebuiltModel(c, old) {
    const model = historyTranscriptPages().createModel({ pageRows: old.pageRows, liveRows: old.liveRows });
    model.painted = old.painted;
    return model;
  }

  // The RAW fetch half of fetchTranscriptPage (above) -- fetch + json, no insertPage/evict/
  // render/scroll-preserve. `enterContinuous` (and a rebase) needs the raw body so `landSeamPage`
  // can cut it BEFORE the page is ever inserted (never an un-cut transient render). Always
  // index 0 (the newest page -- the only one probed); same abort-tracking as fetchTranscriptPage
  // so exit()/destroy() still cancel it.
  async function probeTranscriptPage(c, cursor) {
    const index = 0;
    if (c._transcriptAborters.has(index)) return { ok: true, body: null, aborted: true };
    c.requestCount += 1;
    const aborter = typeof AbortController === 'function' ? new AbortController() : null;
    if (aborter) { c._transcriptAborters.set(index, aborter); c._aborters.add(aborter); }
    try {
      const res = await fetch(c._transcriptUrl(cursor, seamPageRows(c), 'older'), { credentials: 'same-origin', signal: aborter && aborter.signal }); // continuous reader only: entry and rebase
      const body = await res.json().catch(() => null /* expected: a malformed/non-JSON body is handled uniformly below, never silently swallowed */);
      return { ok: true, body, status: res.status };
    } catch (err) {
      if (aborter && aborter.signal.aborted) return { ok: true, body: null, aborted: true }; // Torn down mid-flight -- not a real failure
      return { ok: false, error: err };
    } finally {
      if (c._transcriptAborters.get(index) === aborter) c._transcriptAborters.delete(index);
      if (aborter) c._aborters.delete(aborter);
    }
  }

  // The live CONTENT rows of the screen right now (SGR kept; the join strips it). The first `pinned` rows are the app's
  // pinned rows, hidden under the band while the reader is open: they are never part of the document, so never part of a
  // proof. Empty when the live terminal or its buffer is not readable (nothing to join against).
  function currentLiveLines(c) {
    const Serializer = liveRowsSerializer();
    const live = c.getLive && c.getLive();
    const term = live && live.term;
    const buf = term && term.buffer && term.buffer.active;
    if (!Serializer || !buf) return [];
    const rows = Serializer.serializeLiveRows(buf, { cols: term.cols, rows: Math.max(1, Number(term.rows) || 1), viewportY: buf.viewportY });
    const store = paintedStore();
    const st = store ? store.stateOf(c.sessionId) : null; // the store's state is the freshest word on what the app pins
    return st && st.pinned > 0 ? rows.slice(st.pinned) : rows;
  }

  // The join
  // of a raw page 0 against the painted rows the store holds (resident and contiguous up to `top`) and the live content rows -- computed
  // BEFORE the page is inserted, so the reader never renders an un-cut frame. -> { join, cut, painted, from, timeFrom, skipped, diag }:
  // `join` is findJoin's answer, `painted` the region the model takes ({ epoch, top, pinned, join, revision, breaks } or null with no
  // painted state): join = the twin's document index when proven, `top` when the twin lies on the live screen below repeated rows
  // (overlap), the region start (`lo`) when unproven (nothing dropped). The painted DRAW starts at the time boundary B the page carries
  // (its `paintedAfter` index, or the store's `top` when that index is null) -- never above the store's first resident row. B
  // is where the reader draws, not where it stops looking -- the twin search may reach RUN_ROWS - 1 rows below B (a mid-stream write
  // paints the transcript tail AFTER it, inside the 2 s slack, so the run that proves the join starts below B). With no
  // `paintedAfter` field, or one for another segment, the region starts at the first resident painted row (`lo = from`) exactly as before.
  // The `fence` (`paintedAfter.fence`) and the relabel are GONE -- the write time proves
  // nothing about content, so a landing no content proof supports stays findJoin's `none` and the divider keeps warning that rows drawn
  // may repeat. What the host still sends is ignored here.
  // The per-row `kind` of page 0's items travels to findJoin as `transcriptKinds` (Pages.pageKinds, the same strict reading
  // insertPage stores), so only text/prompt rows are evidence and a live row the transcript never wrote is transparent.
  // The transcript searched is page 0 alone (the model keeps no raw rows for older pages); `fresh` (entry, rebase) is the same.
  // `cut` is where the transcript stops being shown: { page, row }, null with nothing cut.
  function joinSeamPage(c, rawBody, liveRows, opts) {
    const store = paintedStore();
    const Pages = historyTranscriptPages();
    const st = store ? store.stateOf(c.sessionId) : null;
    const from = st ? store.contiguousFrom(c.sessionId) : 0;
    const after = rawBody && rawBody.paintedAfter;
    // The transcript holds every row painted before its last write (-2 s);
    // index null = it holds them all. Painted rows below that boundary are neither join candidates nor drawn.
    const timed = Boolean(st && after && after.epoch === st.epoch && (after.index === null || Number.isSafeInteger(after.index)));
    const lo = timed ? Math.min(st.top, Math.max(from, after.index === null ? st.top : after.index)) : from;
    const rows = Array.isArray(rawBody.rows) ? rawBody.rows : [];
    const model = c._transcriptModel;
    // Page 0's kinds, read exactly as insertPage reads them -- `tail.kinds` is undefined when any resident page part lacks them.
    const page0Kinds = Pages.pageKinds(rawBody, rows.length);
    const tail = model && !(opts && opts.fresh)
      ? Pages.tailRows(model, rows, page0Kinds)
      : { rows, kinds: page0Kinds === null ? undefined : page0Kinds, parts: [{ index: 0, from: 0, len: rows.length }] };
    // Candidates start RUN_ROWS - 1 rows below B, never above the store's first resident row -- a run that twins the tail painted mid-stream
    // starts below B. There is no fence; findJoin verifies by content instead.
    const cLo = timed && after.index !== null ? Math.max(from, lo - (store.RUN_ROWS - 1)) : lo;
    const found = store.findJoin({
      transcriptRows: tail.rows,
      transcriptKinds: tail.kinds,
      painted: { from: cLo, rows: st ? store.rowsOf(c.sessionId, cLo, st.top) : [] },
      liveRows,
      appBelow: st && Number.isSafeInteger(st.below) ? st.below : 0, // Rows the app holds below its screen; an older host (or a store with no state) sends none
    });
    // What an unproven landing shows (row-join.js landingDiag --
    // `dup` live rows the transcript window already holds, `blk` the kinds of transcript rows the live screen does not): recorded, never
    // acted on. A `none` is no longer relabelled, so these diagnostics only ever describe a landing that stays unproven.
    const diag = found.kind === 'none' ? rowJoin().landingDiag(tail.rows, liveRows, tail.kinds) : null;
    // No time proof -- the write boundary says nothing about content, so findJoin's answer is used as it is (the relabel is gone).
    let join = found;
    // A proof on the LIVE screen (index >= top) would clamp the painted join
    // to `top` and drop every painted row; the last transcript EVIDENCE row above the cut anchors them instead. The rule itself is
    // row-join.js's pure function; `from` here is store.contiguousFrom (:1031), so sLo never names a hole below the resident run.
    let anchor = null;
    if (st && join.kind === 'proven' && join.index >= st.top) {
      const sLo = Math.max(st.floor, from, st.top - rowJoin().ANCHOR_SEARCH_ROWS);
      anchor = rowJoin().anchorPaintedTail({ transcriptRows: tail.rows, transcriptKinds: tail.kinds, cut: join.cut, painted: { from: sLo, rows: store.rowsOf(c.sessionId, sLo, st.top) }, top: st.top, breaks: st.breaks || [] });
      if (anchor.ok) join = Object.assign({}, found, { cut: anchor.cut, hidden: tail.rows.length - anchor.cut }); // The cut moves to a + 1, hidden counts what it hides; kind/by/run/verified unchanged
    }
    const cut = Pages.cutAt(tail.parts, join.cut);
    let painted = null;
    if (st) {
      const at = join.kind === 'proven' ? (anchor && anchor.ok ? anchor.join : Math.max(st.floor, cLo, Math.min(join.index, st.top))) : (join.kind === 'overlap' ? st.top : lo);
      painted = { epoch: st.epoch, top: st.top, pinned: st.pinned, join: at, revision: st.revision, breaks: st.breaks };
    }
    // The history-seam-band beacon's own facts -- row HASHES only, never row text -- so a landing can say which transcript
    // row the cut names and which live row the join started from. `join` is the FINAL join (anchor already applied).
    const rj = rowJoin(); const lr = Array.isArray(liveRows) ? liveRows : []; const liveFirstHash = rj && lr.length ? rj.hashRow(lr[0]) : null; // callers may pass no live rows (findJoin reads them the same way)
    const cutPrevHash = rj && join.cut > 0 ? rj.hashRow(tail.rows[join.cut - 1]) : null;
    return { join, cut, cutPage: cut ? cut.page : 0, cutRow: cut ? cut.row : rows.length, painted, from, timeFrom: timed ? lo : null, skipped: timed ? lo - from : 0, diag, anchor, liveFirstHash, liveRowsUsed: lr.length, cutPrevHash, tLen: tail.rows.length };
  }
  // `liveRow` is the LIVE row the join started from, carried so the copy drops a
  // selected live row k only while `k - pinned < liveRow`. Only the `overlap` candidates name one (row-join.js:295/318/334; `proved()`
  // attaches verified/hidden/below alone), so a landing that proves nothing records null, which drops nothing -- the safe default.
  function cutRecord(joined, landing) {
    const join = joined.join;
    // `verified` and `hidden` travel with every record; `by` is only ever 'twin' or 'words'.
    const record = { cut: joined.cutRow, kind: join.kind, by: join.by || null, run: join.run == null ? null : join.run, overlap: join.overlap || 0, repeat: join.repeat || 0, extra: join.extra || 0, reason: join.reason || null, verified: join.verified === true, hidden: Number.isSafeInteger(join.hidden) ? join.hidden : 0, below: Number.isSafeInteger(join.below) ? join.below : 0, landing, liveRow: Number.isSafeInteger(join.liveRow) ? join.liveRow : null }; // `below` (rows the app held below the screen) travels with `hidden` on every record, 0 unless a window was opened; `liveRow` is the join's own live row, null when no overlap named one
    if (joined.diag) { record.dup = joined.diag.dup; record.blk = joined.diag.blk; record.why = joined.diag.why; record.lossAt = joined.diag.lossAt; record.lossCls = joined.diag.lossCls; } // only an unproven landing has diagnostics to carry; adds why/lossAt/lossCls (the join's own refusal)
    if (joined.cutPage) record.page = joined.cutPage; // A cut deeper than page 0 names its page (page 0 is the default)
    if (joined.anchor) { record.anchored = joined.anchor.ok ? joined.anchor.anchored : 0; record.anchorWhy = joined.anchor.ok ? null : joined.anchor.why; } // The anchor's outcome, written only when one was tried, so a landing that was never touched keeps today's record shape
    if (joined.timeFrom !== null && joined.timeFrom !== undefined) { record.timeFrom = joined.timeFrom; record.skipped = joined.skipped; } // The time boundary (B) and what the reader skipped to reach it; drops the `fence` that used to travel with it
    return record;
  }
  function rejoinKey(c, from, top, revision) { return from + ':' + top + ':' + (c._transcriptModel ? c._transcriptModel.raw.size : 0) + ':' + revision; } // the pages whose rows a proof is searched over are part of the question

  // Is the first row of a page 0 answer the first row of the page 0 the reader holds? By row id when
  // both bodies carry one; else a cursored request starts where the held page starts, and an uncursored one
  // is the newest window, which starts later unless both reach the transcript's start.
  function seamFirstRowId(body) {
    const item = body && Array.isArray(body.items) && body.items[0];
    return item && typeof item.id === 'string' ? item.id : null;
  }
  function seamFirstRowMoved(c, rawBody, cursor) {
    const held = c._seamRaw;
    if (!held || held === rawBody) return false;
    const heldId = seamFirstRowId(held);
    const newId = seamFirstRowId(rawBody);
    if (heldId && newId) return heldId !== newId;
    if (cursor) return false; // a cursored request starts at the boundary the held page 0 starts at
    if (rawBody.reachedStart === true) return !(held.reachedStart === true || !held.olderCursor); // both start at the transcript's start
    return true; // uncursored: the newest window, which starts later than the held page unless it reached the start
  }

  // The ONE place a page 0 body lands in a continuous-mode model after the mount tick
  // (`reason`: 'entry' | 'refetch' | 'rebase' | 'refresh' | 'rejoin' | 'follow'). The RAW body is kept on `c._seamRaw`; the model gets the
  // rows above the join (joinSeamPage). Anchoring: the page lands above the viewport, so the distance to the live
  // terminal is held constant -- scrollTop moves by the spacer's own growth in the same task; a rebase holds that distance
  // too, as the model it replaces is gone. Eviction follows the landing, like every other page.
  // A 'refetch'/'refresh' answer whose FIRST row is not the held page 0's first row (an uncursored request answered with the
  // newest window, the file identity changed) is a rebase: rule b ("same page, same px") would name a different row, so the
  // model is rebuilt and the viewport held by its distance to the live terminal. No landing ever leaves a reader that was not
  // at rest at rest: the exit is the user's scroll.
  // The join is computed here, every time; the retry ladder (below) runs
  // while the join is unproven and stops on a landing that proves or overlaps. A 'rejoin' (no request: the held raw body against
  // newly resident painted rows, `opts.joined`) never raises the painted join and re-inserts the page only when its cut changed.
  // @returns {{ cut, kind, rows }} `rows` = how many rows the model now holds for page 0.
  function landSeamPage(c, rawBody, opts) {
    const Pages = historyTranscriptPages();
    const hs = historyScroller();
    let reason = (opts && opts.reason) || 'entry';
    const moved = (reason === 'refetch' || reason === 'refresh') && seamFirstRowMoved(c, rawBody, opts && opts.cursor);
    if (moved) reason = 'rebase';
    const wasAtRest = hs.isAtRest(c);
    const joined = (opts && opts.joined) || joinSeamPage(c, rawBody, currentLiveLines(c), { fresh: reason === 'entry' || reason === 'rebase' });
    const { join } = joined;
    const painted = joined.painted;
    c._seamRaw = rawBody;
    c._seamCols = bodyCols(c, rawBody); // This body's own width -- `meta.cols`, the width it was RENDERED at
    c._continuousCut = cutRecord(joined, reason);
    if (moved) {
      // The chain of older pages hangs off the old page 0. (Index 0's own request is finishing right now:
      // fetchTranscriptPage's `finally` releases its aborter.)
      for (const index of Array.from(c._transcriptAborters.keys())) if (index !== 0) abortTranscriptPage(c, index);
      clearPageRetries(c);
      c._transcriptModel = rebuiltModel(c, c._transcriptModel);
      c._transcriptDone = false;
    }
    const model = c._transcriptModel;
    const snap = hs.captureAnchor(c, { rebase: reason === 'rebase' });
    model.painted = painted;
    c._rejoinKey = rejoinKey(c, joined.from, painted ? painted.top : 0, painted ? painted.revision : 0);
    Pages.setCut(model, joined.cut); // the raw page lands whole; the cut hides what the painted rows replace (possibly pages deeper than page 0)
    if (reason !== 'rejoin' && reason !== 'follow') Pages.insertPage(model, 0, rawBody);
    if (!rawBody.olderCursor || rawBody.reachedStart === true) c._transcriptDone = true;
    c._skeletonMount = false;
    hs.applyClip(c);
    let target = hs.anchoredScrollTop(c, snap);
    const win = hs.neededRowWindow(c, target);
    for (const index of Pages.evict(model, { topRow: win.topRow, bottomRow: win.bottomRow })) abortTranscriptPage(c, index);
    c._renderTranscript();
    // ONE history-seam-band beacon per seam landing, after the first render, off the latest record -- row HASHES only
    // (never row text), so the next "the band drew fewer rows than the cut names" incident names the layer that lost
    // them. Best effort, guarded like terminal-history-viewport.js:657-667; it never blocks the landing.
    if (typeof c.sendDiag === 'function') { const rd = c._renderDiagnostics; const lt = c.getLive && c.getLive(); try { c.sendDiag({ reason, joinKind: join.kind, joinBy: join.by || null, cut: joined.join.cut, tLen: joined.tLen, cutPrevHash: joined.cutPrevHash, bandLastHash: rd ? rd.bandLastHash : null, bandContentRows: rd ? rd.bandContentRows : null, liveFirstHash: joined.liveFirstHash, liveRowsUsed: joined.liveRowsUsed, liveTermRows: lt && lt.term ? lt.term.rows : null, appRows: null, paintedFrom: joined.from, paintedTop: painted ? painted.top : null }, 'history-seam-band'); } catch { /* expected: diag is best-effort */ } }
    if (!wasAtRest && target >= hs.restOf(c) - hs.REST_EPSILON) target = hs.restOf(c) - 1;
    hs.applyAnchor(c, target);
    if (Pages.paintedCount(model) > 0) c._renderTranscript(); // the painted rows the window needs are known only once the anchor has moved scrollTop
    if (join.kind === 'none') armSeamBehindRetry(c); else resetSeamFollow(c); // Only a landing that proves or overlaps ends the ladder
    const park = c._paintedResume != null ? historyReaderPark() : null;
    if (park) park.resumePaintedRow(c);
    hs.scheduleFetchAhead(c); // every seam landing asks: a page 0 cut to nothing needs the next older page (the viewport sits in the skeleton, no scroll event follows)
    return { cut: joined.cutRow, kind: join.kind, rows: model.rowCounts.get(0) || 0 };
  }

  // New painted rows became resident (a fetch or a frame), or an older
  // transcript page landed. While the join is unproven or overlapping and page 0 is held, the join is computed again on the held raw
  // body and the raw pages -- no request. A proof lands like any page 0 (landSeamPage, 'rejoin'); an answer that is still `none`
  // changes nothing. Rejoin never re-joins a proven cut (no climb into older pages); a proven cut follows the live screen in
  // followLive.
  // Tried once per (first resident painted row, top, raw pages) triple. @returns {boolean} true when a proof landed.
  function rejoin(c) {
    const raw = c._seamRaw;
    const cut = c._continuousCut;
    const model = c._transcriptModel;
    const store = paintedStore();
    if (!c.active || !c._hs || !raw || !cut || !model || !model.pages.has(0) || c._transcriptAborters.has(0) || !store) return false;
    if (followSeamWidth(c)) return false; // A width change re-fetches page 0 first; its landing re-joins
    if (cut.kind === 'proven') return false;
    const st = store.stateOf(c.sessionId);
    if (!st) return false;
    const key = rejoinKey(c, store.contiguousFrom(c.sessionId), st.top, st.revision);
    if (key === c._rejoinKey) return false;
    c._rejoinKey = key;
    const joined = joinSeamPage(c, raw, currentLiveLines(c));
    if (joined.join.kind === 'none') { if (cut.landing === 'epoch' && model.painted && store.contiguousFrom(c.sessionId) <= model.painted.join) refreshSeamPage(c); return false; } // (reproves-after-epoch): the new epoch's region is resident and the held page still cannot prove -- one fresh page 0 lands against the screen as it is now
    const same = joined.join.kind === cut.kind && joined.cutRow === cut.cut && joined.cutPage === (cut.page || 0) && (joined.join.overlap || 0) === cut.overlap && (joined.join.run == null ? null : joined.join.run) === cut.run;
    if (same && model.painted && joined.painted && joined.painted.join === model.painted.join) return false; // nothing the reader shows would change
    landSeamPage(c, raw, { reason: 'rejoin', joined });
    return true;
  }

  // The painted region moved to another epoch (the indexes were renumbered; the rows are still on the host and are fetched again): the proof
  // of the old epoch no longer holds. The cut is unproven until `rejoin` proves it over the rows that become resident.
  function epochChanged(c, next) {
    // The rebuilt record is a `none` -- it names no live row, so the drop bound is cleared with it (the old epoch's
    // live row counts rows this epoch has renumbered, and only a proven overlap may bound the drop). Every other field is kept.
    if (c._continuousCut) c._continuousCut = Object.assign({}, c._continuousCut, { kind: 'none', reason: 'epoch', landing: 'epoch', liveRow: null });
    c._rejoinKey = undefined;
    return next;
  }

  // The painted region as it is right now with nothing proven yet: { epoch, join: first resident row, top, pinned, revision, breaks }, or null with no state.
  function restartedPainted(c) {
    const store = paintedStore();
    const st = store ? store.stateOf(c.sessionId) : null;
    return st ? { epoch: st.epoch, join: store.contiguousFrom(c.sessionId), top: st.top, pinned: st.pinned, revision: st.revision, breaks: st.breaks } : null;
  }

  // The width a page-0 body was requested at
  // read from the SAME `_resolvedTermCols` the request URL is built with (terminal-history-viewport.js:858-871),
  // so the recorded width and the requested width can never disagree. 0 when the controller cannot answer.
  function seamPageCols(c) {
    return c && typeof c._resolvedTermCols === 'function' ? Number(c._resolvedTermCols()) || 0 : 0;
  }

  // The width a page-0 body must be JOINED at is the width it was actually
  // RENDERED at, which the server reports on the body itself (`meta.cols`, lib/claude-transcript-file-window.js:710 --
  // the clamped `cols` the rows were wrapped for). Reading the live terminal at landing time instead would store the
  // width the user has dragged to SINCE the request went out (W1 -> W2), leaving rows wrapped for W1 recorded as W2:
  // every later tick would then see W2 === W2 and never re-fetch, which is the incident again, just narrower. A body
  // that carries no meta (a stand-in, or an empty response) falls back to the request width.
  function bodyCols(c, body) {
    return Number(body && body.meta && body.meta.cols) || seamPageCols(c);
  }

  // The pages OLDER than page 0 were fetched at the old width; their cursors encode it and the server
  // refuses them as stale (lib/claude-transcript-file-window.js:596 `decoded.c !== cols`), so the chain cannot be
  // continued from them. Drop them -- every per-page map, which is what rewinds `planPageChain` to page 0 -- and
  // let the fetch-ahead rebuild the chain from the refreshed page 0 at the live width.
  const WIDTH_PAGE_MAPS = ['pages', 'cursors', 'rowCounts', 'bytes', 'starts', 'above', 'marks', 'leads', 'full', 'raw', 'kinds'];
  function dropOldWidthPages(c) {
    for (const index of Array.from(c._transcriptAborters.keys())) if (index !== 0) abortTranscriptPage(c, index);
    clearPageRetries(c);
    const model = c._transcriptModel;
    if (model) {
      for (const name of WIDTH_PAGE_MAPS) {
        const map = model[name];
        if (!map || typeof map.keys !== 'function') continue; // a model shape that predates a map (or a test stand-in): never a throw
        for (const index of Array.from(map.keys())) if (index !== 0) map.delete(index);
      }
    }
    c._transcriptDone = false; // the chain past page 0 is gone; page 0's own refresh re-establishes where it ends
  }

  // Page 0's width follows the LIVE terminal. When the live terminal's cols differ from the
  // held page's (c._seamCols) the band's rows wrap for a width the screen does not have, so the join cannot
  // prove: re-fetch page 0 through the existing 'refresh' path (no new reason/kind/by string) and let its landing
  // re-join. The live width is read through the SAME `_resolvedTermCols` the request URL is built with -- exactly
  // what calls `liveCols` -- so the comparison is against the width a request would carry RIGHT NOW, and NO new
  // terminal subscription is added: the follow path already runs at every rejoin and every live frame.
  // @returns {boolean} true when a page-0 re-fetch started (the caller must not join the stale page).
  function followSeamWidth(c) {
    if (!c || !c.active || !c._hs || !c._seamRaw || c._transcriptAborters.has(0)) return false;
    const cols = seamPageCols(c); // the width a page-0 request would carry now (0: a reader that cannot answer -- nothing to compare)
    const held = Number(c._seamCols); // the width the held page was requested at
    if (!(cols > 0) || held === cols) return false; // No width change -> no request at all
    c.termCols = Math.max(20, cols); // the reader terminal and its divider row follow the live screen too
    if (c.term && typeof c.term.resize === 'function') { try { c.term.resize(c.termCols, c.term.rows); } catch { /* expected: resize on a disposed terminal during teardown */ } }
    dropOldWidthPages(c);
    refreshSeamPage(c); // the landing records c._seamCols itself, so this cannot re-trigger while the request is in flight
    return true;
  }

  // A landing whose join is `none` means the screen shows rows the transcript file does not hold yet (or none that can be
  // proven). Re-ask for page 0 after 1, 2, then 4 s, then every 10 s while the join stays `none` and the reader stays open. Only
  // a landing that proves or overlaps ends the ladder; nothing about the live screen restarts it, so a screen that can never join
  // costs one request per 10 s.
  const SEAM_BEHIND_RETRY_MS = [1000, 2000, 4000, 10000];

  // The transcript file may hold rows the raw page 0 lacks: ask for page 0 again from its own first row.
  // @returns {boolean} true when a request started (false: one is in flight already, or there is no raw page 0).
  function refreshSeamPage(c) {
    const raw = c._seamRaw;
    if (!c.active || !c._hs || !raw || c._transcriptAborters.has(0)) return false;
    const cursor = raw.olderCursor || null; // null: page 0 starts at the transcript's start -- a whole page either way, so a short transcript keeps its first row
    c._seamRefreshes = (Number(c._seamRefreshes) || 0) + 1;
    fetchTranscriptPage(c, 0, cursor, cursor ? 'newer' : 'older', { attempt: 1, maxRows: 2 * seamPageRows(c), reason: 'refresh' });
    return true;
  }

  // One retry timer at most (a no-op while pending).
  // Clock-free tests: the ladder's own progress is readable from the page -- `window.TerminalHistoryViewport.get(id)`
  // is this `c` -- so a test waits on the loop's state instead of sleeping through a window at least as long as its period:
  //   _seamRetryAttempts  -- monotone: +1 per step whose timer FIRED (the loop's attempt to re-ask). Counted before the ask is
  //                          tried, so a step that skips the ask (a request is in flight, or the reader is gone) still counts as
  //                          an attempt; `_seamRefreshes` counts the requests that actually started (null/undefined before the
  //                          first landing that armed the ladder).
  //   _seamRetryScheduled -- true while a step's timer is pending, false once it has fired or been cleared (also false/undefined
  //                          with no ladder).
  //   _seamRetryStopped   -- true once resetSeamFollow ran: a landing proved or overlapped the join (or the reader exited), so no
  //                          further attempt will be made. Set false again only by a landing that is still `none` and re-arms it.
  function armSeamBehindRetry(c) {
    const step = Number(c._seamBehindStep) || 0;
    if (c._seamRetryTimer) return;
    c._seamBehindStep = Math.min(step + 1, SEAM_BEHIND_RETRY_MS.length);
    c._seamRetryAttempts = Number(c._seamRetryAttempts) || 0; // a number from the first arm on, so a reader never has to tell 0 from "no ladder"
    c._seamRetryScheduled = true; c._seamRetryStopped = false;
    /* deadline-exempt: bounded transcript-behind retry (SEAM_BEHIND_RETRY_MS: 1, 2, 4 s, then 10 s) that re-asks for page 0; cleared by a landing that proves or overlaps and on exit by resetSeamFollow; not a recovery/activation deadline */
    c._seamRetryTimer = setTimeout(() => {
      c._seamRetryTimer = null;
      c._seamRetryScheduled = false;
      c._seamRetryAttempts = (Number(c._seamRetryAttempts) || 0) + 1; // the step fired: this is the attempt, whatever the ask below does
      if (!c.active || !c._hs) return;
      if (!refreshSeamPage(c)) armSeamBehindRetry(c); // a request is in flight: look again next step
    }, SEAM_BEHIND_RETRY_MS[Math.min(step, SEAM_BEHIND_RETRY_MS.length - 1)]);
  }

  // Exit: the retry ladder does not outlive the reader.
  function resetSeamFollow(c) {
    if (c._seamRetryTimer) { clearTimeout(c._seamRetryTimer); c._seamRetryTimer = null; }
    c._seamBehindStep = 0;
    c._seamRetryScheduled = false;
    c._seamRetryStopped = true; // A landing that proved or overlapped, or an exit: the ladder is stopped for good
  }

  // A page 0 that still has a newer neighbour is not the transcript's tail (the file grew past
  // it): drop the model, cancel its requests and fetch the newest window uncursored; it lands as a
  // 'rebase' with the viewport held by its distance to the live terminal. Rare, so kept small.
  // A failed or empty answer would leave the model empty: it is reported on `lastError` and the reader
  // closes the way enterContinuous's failEntry does (silent exit, live terminal focused, refusal toast).
  function abandonSeamRebase(c, generation, reason) {
    if (c._generation !== generation || !c.active || !c._continuousSegment) return;
    const live = c.getLive && c.getLive();
    c.exit({ silent: true });
    try { if (live && live.term) live.term.focus(); } catch { /* expected: focus is best-effort */ }
    c._toastRefusal(c.lastError, reason);
  }
  function rebaseSeamPage(c, rowCount) {
    const Pages = historyTranscriptPages();
    const generation = c._generation;
    for (const index of Array.from(c._transcriptAborters.keys())) abortTranscriptPage(c, index);
    clearPageRetries(c);
    c._transcriptModel = rebuiltModel(c, c._transcriptModel);
    c._transcriptDone = false;
    probeTranscriptPage(c, null).then((probe) => {
      if (c._generation !== generation || !c.active || !c._continuousSegment) return;
      const body = probe.body;
      if (probe.ok && body && body.ok === true && Array.isArray(body.rows) && body.rows.length > 0) { landSeamPage(c, body, { reason: 'rebase' }); return; }
      if (probe.aborted) return; // torn down or superseded mid-flight -- not a failure
      c.lastError = (probe.error && (probe.error.code || probe.error.message)) || (body && (body.error || body.state)) || 'history_window_unavailable';
      abandonSeamRebase(c, generation, (probe.error && probe.error.reason) || (body && body.reason) || '');
    }).catch((err) => {
      c.lastError = (err && (err.code || err.message)) || String(err); // REPORT: a landing that threw is surfaced on lastError, never swallowed
      if (c._transcriptModel && c._transcriptModel.rowCounts.size === 0) abandonSeamRebase(c, generation, (err && err.reason) || '');
    });
    return { ok: true, rows: rowCount, rebased: true };
  }

  return Object.freeze({
    rebuiltModel, probeTranscriptPage, currentLiveLines, joinSeamPage, cutRecord, rejoinKey, seamFirstRowId, seamFirstRowMoved,
    landSeamPage, rejoin, epochChanged, restartedPainted, refreshSeamPage, armSeamBehindRetry, resetSeamFollow,
    followSeamWidth, // Page 0 follows the live terminal's width
    bodyCols, // the width a body was rendered at (the drag case)
    abandonSeamRebase, rebaseSeamPage,
  });
});
