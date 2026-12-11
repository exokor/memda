'use strict';

// Reader painted rows and proven join, the transcript page fetch and its
// retry ladder -- split out of public/js/history-app-seam.js (which had grown past its line
// target), same pattern as that file's own split out of terminal-history-viewport.js.
// Holds the per-page retry bookkeeping (retryState/pageRetryPending/hasFailedPage/
// clearFailedPage/dropPageRetries/clearPageRetries), abortTranscriptPage, the page-fetch plan
// (seamPageRows/planPageFetch/planPageChain), the diag row (emitPageFetch), and the fetch
// primitive with the older/newer loaders (fetchTranscriptPage/loadOlderTranscriptWindow/
// loadNewerTranscriptWindow). Every exported function takes the terminal-history-viewport.js
// Controller instance `c` as its first argument and holds no state of its own (the retry map
// is c._pageRetry, the aborters are c._transcriptAborters/c._aborters). The one thing it
// reaches back for is applyTranscriptWindowBody, which stays in history-app-seam.js (it lands
// pages through the seam/rejoin code) and is resolved lazily at call time, so the circular
// load order between the two files is harmless. history-app-seam.js delegates every name it
// exported before, so no call site changes.

(function initHistoryPageFetch(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HistoryPageFetch = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryPageFetch() {
  // Resolved lazily (at call time, never at module-eval time): history-app-seam.js delegates
  // to this module too, so an eager require() in either direction would be a cycle.
  function appSeam() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryAppSeam)
      || (typeof require === 'function' ? require('./history-app-seam') : null);
  }
  function historyTranscriptPages() {
    return (typeof globalThis !== 'undefined' && globalThis.HistoryTranscriptPages)
      || (typeof require === 'function' ? require('./history-transcript-pages') : null);
  }

  // Per-page retry bookkeeping -- index -> { attempt, timer, failed }. `timer` set = a
  // retry is pending (the scheduler must not ask for the page again); `failed` = the three
  // retries ran out (the retry row shows; the next frame that needs the page starts over).
  const RETRY_DELAYS_MS = [500, 1000, 2000];
  const FETCH_TIMEOUT_MS = 15000;
  function retryState(c) { return c._pageRetry || (c._pageRetry = new Map()); }
  function pageRetryPending(c, index) { const st = c._pageRetry && c._pageRetry.get(index); return !!(st && !st.failed); }
  function hasFailedPage(c) {
    if (c._pageRetry) for (const st of c._pageRetry.values()) if (st.failed) return true;
    return false;
  }
  function clearFailedPage(c, index) {
    const st = c._pageRetry && c._pageRetry.get(index);
    if (st && st.failed) { c._pageRetry.delete(index); c._renderTranscript(); }
  }
  function dropPageRetries(c, keep) {
    if (!c._pageRetry) return;
    for (const [index, st] of Array.from(c._pageRetry)) {
      if (keep && keep.has(index)) continue;
      if (st.timer) clearTimeout(st.timer);
      c._pageRetry.delete(index);
    }
  }
  function clearPageRetries(c) { dropPageRetries(c, null); }
  function abortTranscriptPage(c, index) {
    const aborter = c._transcriptAborters.get(index);
    if (!aborter) return false;
    try { aborter.abort(); } catch { /* expected: stale transcript request may already settle */ }
    c._transcriptAborters.delete(index);
    c._aborters.delete(aborter);
    return true;
  }

  // The history-window route answers at most ROUTE_MAX_ROWS rows, whatever `maxRows` says. So page 0 of the
  // continuous reader is a HALF page (`seamPageRows`) when it is fetched from the tail, and a cursored request
  // for it asks for a WHOLE one: the answer then has room for the rows the transcript grew by since, reaches
  // the tail and carries no newerCursor (no rebase).
  const ROUTE_MAX_ROWS = 500; // the history-window route answers at most this many rows
  function seamPageRows(c) { return Math.max(1, Math.floor(Math.min(Number(c.cfg.pageRows) || 1, ROUTE_MAX_ROWS) / 2)); }

  // Which request fetches page `index` -- its predecessor's olderCursor (the chain),
  // else its successor's newerCursor (an evicted page walked back to), else page 0 uncursored.
  // The page just past the oldest known one is the only "virtual" page that can be asked for.
  // Page 0 in the continuous reader asks for a half page uncursored and a whole page cursored (above).
  function planPageFetch(c, index) {
    const plan = planPageChain(c, index);
    if (plan) plan.maxRows = (index === 0 && c._continuousSegment) ? (plan.cursor ? 2 : 1) * seamPageRows(c) : c.cfg.pageRows;
    return plan;
  }
  function planPageChain(c, index) {
    const model = c._transcriptModel;
    if (!model || !Number.isFinite(index) || index < 0) return null;
    let oldest = -1;
    for (const known of model.rowCounts.keys()) if (known > oldest) oldest = known;
    if (index > oldest) {
      if (index !== oldest + 1 || c._transcriptDone || model.reachedStart) return null;
      const cursor = (model.cursors.get(oldest) || {}).olderCursor;
      return cursor ? { cursor, direction: 'older' } : null;
    }
    const before = model.cursors.get(index - 1);
    if (before && before.olderCursor) return { cursor: before.olderCursor, direction: 'older' };
    const after = model.cursors.get(index + 1);
    if (after && after.newerCursor) return { cursor: after.newerCursor, direction: 'newer' };
    return index === 0 ? { cursor: null, direction: 'older' } : null;
  }

  // One row per page fetch through the same diag channel the seam crossing uses: { index, rows, bytes, ms, attempt, outcome, shift? }.
  // `shift` is the signed document rows a landing moved (total after minus before); only an 'ok' landing that inserted rows carries it.
  function emitPageFetch(c, payload) {
    if (typeof c.sendDiag !== 'function') return;
    try { c.sendDiag(payload, 'history-page-fetch'); } catch { /* expected: diag is best-effort */ }
  }

  // Bulk page reads queue through the page's network scheduler (js/net-scheduler.js) when it
  // is installed, so they never occupy the browser's per-origin socket pool and their deadline is
  // armed at DISPATCH, not while they wait for a slot. With no CTMNet global this is the plain
  // fetch it always was.
  function netBulkFetch() {
    const net = (typeof window !== 'undefined' && window.CTMNet)
      || (typeof globalThis !== 'undefined' && globalThis.CTMNet) || null;
    return net && typeof net.bulk === 'function' ? net.bulk.bind(net) : null;
  }

  // The shared fetch primitive for both directions -- one AbortController per page
  // index, tracked in `c._transcriptAborters` (evict() aborts exactly the pages it evicted;
  // the generic `c._aborters` set still aborts everything on exit/destroy, same
  // dual-tracking as the archive's loadArchivePage/_archiveAborters).
  // A failure of a page while the reader already has content (a 503, a timeout, a
  // network error, a malformed body) retries THAT page after 500 -> 1000 -> 2000 ms
  // (`opts.attempt` says which try this is); after the last retry the retry row shows. The very
  // first window of an entry is never retried here -- the caller refuses the entry on it.
  // @returns {Promise<{ok:boolean, rows:number, error?:Error}>}
  async function fetchTranscriptPage(c, index, cursor, direction, opts) {
    const attempt = Math.max(1, Math.floor(Number(opts && opts.attempt) || 1));
    if (!c.active || c._transcriptAborters.has(index)) return { ok: true, rows: 0 };
    c.requestCount += 1;
    const aborter = typeof AbortController === 'function' ? new AbortController() : null;
    if (aborter) { c._transcriptAborters.set(index, aborter); c._aborters.add(aborter); }
    const bulk = netBulkFetch();
    const startedAt = Date.now();
    let timedOut = false;
    /* deadline-exempt: bounded per-request abort (FETCH_TIMEOUT_MS) for one history page fetch, cleared when the fetch settles; not a recovery/activation deadline */
    const timeout = (aborter && !bulk) ? setTimeout(() => { timedOut = true; try { aborter.abort(); } catch { /* expected: already settled */ } }, FETCH_TIMEOUT_MS) : null;
    let outcome = { ok: true, rows: 0 };
    let result = 'ok';
    try {
      const url = c._transcriptUrl(cursor, (opts && opts.maxRows) || c.cfg.pageRows, direction); // `opts.maxRows` sizes this one request
      const res = bulk
        ? await bulk(url, { credentials: 'same-origin' }, { timeoutMs: FETCH_TIMEOUT_MS, signal: aborter && aborter.signal })
        : await fetch(url, { credentials: 'same-origin', signal: aborter && aborter.signal });
      const body = await res.json().catch(() => null /* expected: a malformed/non-JSON response body is turned into null here and handled uniformly by applyTranscriptWindowBody's own `!body || body.ok !== true` refusal check -- never silently swallowed */);
      outcome = appSeam().applyTranscriptWindowBody(c, body, res.status, { index, direction, cursor, reason: opts && opts.reason });
      if (c._pageRetry) c._pageRetry.delete(index);
    } catch (err) {
      if (err && err.name === 'TimeoutError') timedOut = true; // CTMNet.bulk's dispatch-armed deadline (the fallback's own timer sets this above)
      if (aborter && aborter.signal.aborted && !timedOut) {
        emitPageFetch(c, { index, rows: 0, bytes: 0, ms: Date.now() - startedAt, attempt, outcome: 'aborted' });
        return { ok: true, rows: 0 }; // Evicted / out of window mid-flight -- not a real failure
      }
      // REPORT: a failed window is surfaced, never a silently missing chunk. A failure
      // never ends paging: only the server's reachedStart does.
      c.lastError = (err && err.code) || (err && err.message) || (timedOut ? 'timeout' : String(err));
      if (typeof c.scheduleRender === 'function') c.scheduleRender();
      outcome = { ok: false, rows: 0, error: err };
      result = 'failed';
    } finally {
      if (timeout) clearTimeout(timeout);
      if (c._transcriptAborters.get(index) === aborter) c._transcriptAborters.delete(index);
      if (aborter) c._aborters.delete(aborter);
    }
    let outcomeName = result;
    if (!outcome.ok && c.active && c._transcriptModel && c._transcriptModel.rowCounts.size > 0) {
      if (attempt <= RETRY_DELAYS_MS.length) {
        outcomeName = 'retry';
        /* deadline-exempt: bounded page-fetch retry backoff (RETRY_DELAYS_MS, 3 attempts) owned by the reader controller and cleared on exit; not a recovery/activation deadline */
        const timer = setTimeout(() => {
          const st = c._pageRetry && c._pageRetry.get(index);
          if (!st || st.timer !== timer) return;
          st.timer = null;
          if (c.active) fetchTranscriptPage(c, index, cursor, direction, Object.assign({}, opts, { attempt: attempt + 1 })); // the retry keeps the request's own size and landing reason
        }, RETRY_DELAYS_MS[attempt - 1]);
        retryState(c).set(index, { attempt, timer, failed: false });
      } else {
        retryState(c).set(index, { attempt, timer: null, failed: true });
        c._renderTranscript();
      }
    }
    emitPageFetch(c, { index, rows: outcome.rows || 0, bytes: outcome.bytes || 0, ms: Date.now() - startedAt, attempt, outcome: outcomeName, ...(outcomeName === 'ok' && Number.isInteger(outcome.shift) ? { shift: outcome.shift } : {}) });
    return outcome;
  }

  // Fetch the next OLDER transcript page (index = the oldest resident page's index + 1, or 0
  // on the very first call) using the oldest resident page's own stored `olderCursor` --
  // never guessed (refusal over stitching): an empty response, a failed request,
  // or a timeout all mean "stop and say so" -- never a silently missing chunk of history.
  // @returns {Promise<{ok:boolean, rows:number, error?:Error}>} the outcome of THIS fetch --
  // `_enterTranscript` needs to tell "the first window came back empty"
  // apart from "the first window's request failed" apart from "nothing to do (already
  // done/inactive)" to report the right refusal/beacon; steady-state callers
  // (the fetch-ahead scheduler) ignore the return value.
  async function loadOlderTranscriptWindow(c) {
    const model = c._transcriptModel;
    if (!c.active || !model) return { ok: true, rows: 0 };
    const Pages = historyTranscriptPages();
    const range = Pages.residentRange(model);
    const targetIndex = range.firstIndex === null ? 0 : range.firstIndex + 1;
    // Coordinator review fix: `_transcriptDone` means "nothing OLDER than the oldest KNOWN
    // page exists" (set when a fetch's own olderCursor/reachedStart said so) -- it must
    // never block RE-fetching a page whose cursor pair is already recorded in
    // `model.cursors` (a page visited earlier, then evicted by walking toward page 0
    // and now being walked back up to). Only refuse the fetch outright when the target page
    // has never been visited at all AND the transcript is already known to be exhausted.
    if (c._transcriptDone && !model.cursors.has(targetIndex)) return { ok: true, rows: 0 };
    const cursor = range.firstIndex === null ? null : (model.cursors.get(range.firstIndex) || {}).olderCursor;
    return fetchTranscriptPage(c, targetIndex, cursor, 'older');
  }

  // (the "wheel-down re-fetches the evicted newer page"): fetch the page just
  // NEWER than the current resident window (index = the newest resident page's index - 1)
  // using that newest resident page's own stored `newerCursor`. No-op when page 0 (the
  // newest page overall) is already resident, or when nothing newer was ever recorded for it.
  async function loadNewerTranscriptWindow(c) {
    const model = c._transcriptModel;
    if (!c.active || !model) return { ok: true, rows: 0 };
    const Pages = historyTranscriptPages();
    const range = Pages.residentRange(model);
    if (range.lastIndex === null || range.lastIndex <= 0) return { ok: true, rows: 0 };
    const targetIndex = range.lastIndex - 1;
    const cursor = (model.cursors.get(range.lastIndex) || {}).newerCursor;
    if (!cursor) return { ok: true, rows: 0 };
    return fetchTranscriptPage(c, targetIndex, cursor, 'newer');
  }

  return Object.freeze({
    fetchTranscriptPage, loadOlderTranscriptWindow, loadNewerTranscriptWindow,
    planPageFetch, pageRetryPending, hasFailedPage, clearFailedPage, dropPageRetries, clearPageRetries,
    abortTranscriptPage, seamPageRows,
  });
});
