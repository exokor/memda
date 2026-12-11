'use strict';

// Activation archive top-up orchestration -- the I/O half of the restore-depth-for-
// real work (lib/terminal-archive-topup.js owns the pure contiguity/budget logic; this
// module owns the flush + paged archive reads and hands the fetched rows to it). Extracted
// from the pre-runtime-reset `_composeActivationArchiveTopup`/`_projectTerminalActivationHistory`
// bodies (now removed) so the seam invariant and both refusals live in one
// place again, callable from the live activation seed path (server.js handleAttach).
//
// TWO PHASES, not one. The lead's measured finding
// was that a cold top-up (migrating a legacy shard on first read, ~850-2100ms) run INSIDE
// `handleAttach` serialize-stale-check window makes the seed miss its own staleness
// check almost every time a session is emitting anything (a spinner, at ~100ms intervals) --
// a regression of the exact symptom this change exists to fix (see server.js's `_onSnap`
// call site comment). So the bulk read now happens BEFORE the serialize is even posted
// (Phase A, `prefetchActivationTopup`, deadline-bounded and outside the stale window), and
// only a tiny warm DELTA read happens inside the window (Phase B, folded into
// `composeActivationTopup` via its `prefetch` argument, called from
// `applyActivationArchiveTopup`). Phase B is warm because Phase A already migrated the
// shard -- see the module doc above `ACTIVATION_TOPUP_PREFETCH_DEADLINE_MS`.
//
// Callers supply the I/O primitives (`readArchive`, `flushArchive`) rather than this module
// reaching into the read pool / headless worker directly, so the contiguity/refusal/budget
// behavior stays unit-testable with a fake reader (see
// tests-integration/terminal-archive-topup-integration.test.js and
// tests/activation-topup-compose.test.js).

const {
  planTopup, DEFAULT_TOPUP_MAX_BYTES, mirrorCoversBudget,
} = require('../terminal-archive-topup');

// No raw process.env read here (flag-lint requires one registered site per env var) --
// server.js already owns the one CTM_ARCHIVE_READ_MAX_ROWS read (its own
// ARCHIVE_READ_MAX_ROWS, wired to createActivationTopupApplier as `pageRows` below); this
// default only applies when a caller does not supply one (e.g. the unit tests).
const ARCHIVE_READ_MAX_ROWS = 2000;

// Hard budget for Phase A's bulk prefetch, in milliseconds. NOT an env
// var (no new flags, by design) -- a module constant. Basis: a warm read of many
// rows in one call is fast, so 250ms comfortably covers several warm pages; a COLD read
// (first-ever touch of a legacy shard) will usually hit this deadline on its
// FIRST page and stop there -- which is fine, because Phase A runs entirely BEFORE the
// serialize/stale-window, so hitting the deadline costs nothing on the critical path; the
// in-flight page is allowed to finish (not aborted) so the shard migration it triggers
// completes and the NEXT attach against the same shard is warm.
const ACTIVATION_TOPUP_PREFETCH_DEADLINE_MS = 250;

// prefetchActivationTopup: Phase A. Runs BEFORE the serialize/stale-window, so it is safe
// to take up to `deadlineMs` (and, for the one in-flight page, sometimes a little more --
// see the deadline check placement below). Reads backward from the archive's own reported
// bounds (`archiveBounds.lastRow - 1` -- the same -2 seam invariant as the old single-phase
// loop, see lib/terminal-archive-topup.js's "THE SEAM CONTRACT" comment: the archive's
// newest row and the mirror's oldest retained row are the SAME row) without knowing the
// eventual seam from the not-yet-run serialize -- Phase B reconciles the small gap (if any)
// once the real `archiveNextAbsRow` is known.
//
// Never throws: any read/flush failure yields whatever was collected (possibly nothing)
// plus a `readError` string, exactly like Phase B's own failure handling.
async function prefetchActivationTopup(sessionId, wantRows, {
  flushArchive,
  readArchive,
  pageRows = ARCHIVE_READ_MAX_ROWS,
  deadlineMs = ACTIVATION_TOPUP_PREFETCH_DEADLINE_MS,
} = {}) {
  const startedAt = Date.now();
  const wanted = Math.max(0, Math.floor(Number(wantRows) || 0));
  const empty = (extra) => ({
    rows: [], newestRow: null, pagesRead: 0, deadlineHit: false,
    elapsedMs: Date.now() - startedAt, ...extra,
  });

  if (typeof flushArchive === 'function') {
    // Best-effort: a failed/timed-out flush must not block the prefetch -- whatever is
    // already on disk is still safe to read.
    await flushArchive(sessionId).catch(() => { /* expected: best-effort flush ahead of a best-effort prefetch */ });
  }
  if (typeof readArchive !== 'function' || wanted <= 0) return empty();

  let bounds;
  try {
    // Bounds probe: `metadataOnly: true` skips row loading in the read-pool op
    // (workers/read-pool-worker.js's 'readScrollbackArchive' case) -- just the archive's
    // own `{ firstRow, lastRow, ... }`, returned on every read but here without paying for
    // any rows.
    const probe = await readArchive(sessionId, 0, 0, { metadataOnly: true });
    bounds = probe && probe.archiveBounds;
  } catch (err) {
    return empty({ readError: String(err?.code || err?.message || err).slice(0, 120) });
  }
  if (!bounds || !Number.isFinite(bounds.lastRow)) return empty();

  const effectivePageRows = Math.max(1, Math.floor(Number(pageRows) || ARCHIVE_READ_MAX_ROWS));
  const collected = [];
  let need = wanted;
  let endRow = bounds.lastRow - 1; // seam invariant: see the header comment above
  let newestRow = null;
  let pages = 0;
  let deadlineHit = false;
  let readError = null;

  while (need > 0 && endRow >= 0) {
    const count = Math.min(effectivePageRows, need, endRow + 1);
    if (count <= 0) break;
    const fromRow = endRow - count + 1;
    pages += 1;
    // eslint-disable-next-line no-await-in-loop -- backward pagination must stay in order
    // (each page's fromRow depends on the previous page's result); see composeActivationTopup's
    // own comment on why concurrent reads are not (yet) proven safe against the real store.
    const result = await readArchive(sessionId, fromRow, count).catch((err) => {
      readError = String(err?.code || err?.message || err).slice(0, 120);
      return null;
    });
    const rows = Array.isArray(result?.rows) ? result.rows : [];
    collected.push(...rows);
    if (rows.length) {
      const pageNewest = rows.reduce((max, r) => (r.r > max ? r.r : max), rows[0].r);
      if (newestRow === null || pageNewest > newestRow) newestRow = pageNewest;
    }
    // DEADLINE CHECK AFTER the page resolves:
    // never abort an in-flight RPC -- let it finish so the shard migration it may have
    // triggered completes, and keep whatever it returned. Only STOP REQUESTING further
    // pages once we are already over the deadline.
    if (Date.now() - startedAt >= deadlineMs) { deadlineHit = true; break; }
    if (!result || result.complete !== true || rows.length < count) break; // short/incomplete page: nothing further back is safely fetchable this pass
    need -= count;
    endRow = fromRow - 1;
  }

  const out = {
    rows: collected, newestRow, pagesRead: pages, deadlineHit, elapsedMs: Date.now() - startedAt,
  };
  if (readError) out.readError = readError;
  return out;
}

// composeActivationTopup: given the seed serialize's own reported mirror depth
// (`seedMirrorRows`) and archive cursor (`archiveNextAbsRow`), decides the seam and (when
// a `prefetch` from Phase A is supplied) reads ONLY the warm delta between what Phase A
// already collected and the seam, handing the combined rows through
// lib/terminal-archive-topup.js's planTopup for the contiguity/shortfall/budget decision.
// Without a `prefetch` (e.g. a caller that never ran Phase A -- the mirror-covers-budget
// fast path made it unnecessary, or a direct unit-test call), this reads the FULL shortfall
// itself, exactly like the pre-fix single-phase design.
//
// Both refusals from the pre-reset design are preserved:
//   1. `serializedScrollback` guard: a seed serialize that deliberately excluded scrollback
//      (recentScrollbackClear, or a genuine viewport-only request -- resp.scrollback === 0)
//      must never be topped up; prepending archived rows ahead of a deliberately-empty
//      payload would resurrect exactly the history the clear removed. A refusal DISCARDS
//      the prefetch -- there is nothing to reconcile it against.
//   2. `archiveNextAbsRow` guard: null/non-finite means the archive cursor itself is
//      unknown or was suppressed (recentScrollbackClear OR lossySuppressedTrims > 0 --
//      see lib/headless-term-service.js's 'serialize' op), so there is nothing safe to
//      stitch onto regardless of shortfall.
//
// Returns `null` when no top-up applies (either refusal, or no shortfall), otherwise
// `{ rows, droppedForGap, droppedForBudget, seamRow, deltaRows }` -- `rows` ascending by
// absolute row index (`r`), ready for lib/terminal-archive-topup.js's composeTopupData.
async function composeActivationTopup({
  sessionId,
  wantRows,
  seedMirrorRows,
  archiveNextAbsRow,
  serializedScrollback,
  maxBytes = DEFAULT_TOPUP_MAX_BYTES,
  readArchive,
  flushArchive,
  pageRows = ARCHIVE_READ_MAX_ROWS,
  prefetch = null,
  onTruncated,
  onRefused,
} = {}) {
  const requested = Math.max(0, Math.floor(Number(wantRows) || 0));
  const mirrorRows = Math.max(0, Math.floor(Number(seedMirrorRows) || 0));
  const shortfall = requested - mirrorRows;
  const refuse = (reason) => {
    // A shortfall that COULD have been topped up but was refused (as opposed to
    // "nothing to do" when there is no shortfall at all) gets a diag/log line -- see
    // server.js's onRefused wiring (recordSessionDiagnostic 'topup-refused'). A refusal
    // discards any Phase A prefetch outright -- nothing to reconcile it against.
    if (shortfall > 0 && typeof onRefused === 'function') onRefused({ reason, shortfall });
    return null;
  };
  if (!(Number(serializedScrollback) > 0)) return refuse('recent-scrollback-clear');
  if (!(shortfall > 0)) return null;
  if (!Number.isFinite(archiveNextAbsRow) || archiveNextAbsRow === null) return refuse('archive-cursor-unknown');
  // -2, not -1: see lib/terminal-archive-topup.js's "THE SEAM CONTRACT" comment -- the
  // mirror's own first retained row IS the archive's newest row (`archiveNextAbsRow - 1`),
  // so the newest row a top-up may safely supply is one older still.
  const seamRow = Number(archiveNextAbsRow) - 2;
  if (seamRow < 0) return refuse('seam-row-negative');

  let collected = [];
  const prefetchRows = Array.isArray(prefetch?.rows) ? prefetch.rows : [];
  if (prefetchRows.length) collected = collected.concat(prefetchRows);
  // prefetch.newestRow may be older than the seam (rows were archived between Phase A and
  // this serialize -- the common case for a busy session), equal to it (nothing changed --
  // the delta read below is skipped entirely), or (in principle -- the archive
  // cursor only ever grows) never newer; planTopup's own contiguity truncation
  // (truncateAtNewestGap) is what actually enforces the seam either way, so this module
  // does not need to special-case "newer than seam" itself.
  const prefetchNewestRow = Number.isFinite(prefetch?.newestRow) ? prefetch.newestRow : null;
  const deltaFromRow = prefetchNewestRow === null ? 0 : prefetchNewestRow + 1;

  let pagesRead = 0;
  let stoppedShort = false;
  let readError = null;
  let deltaRows = 0;

  if (deltaFromRow <= seamRow) {
    // This is the ONLY read work left inside the attach stale window when
    // a Phase A prefetch already ran -- warm, because Phase A's own reads already migrated
    // the shard (see the phase-A finding). Without a prefetch (prefetchNewestRow
    // null), deltaFromRow is 0 and this reads the FULL range, matching the pre-fix
    // single-phase behavior for callers that never ran Phase A.
    if (typeof flushArchive === 'function') {
      // Best-effort: a failed/timed-out flush must not block the top-up -- the contiguity
      // check below still decides honestly what of the (possibly stale) read is usable.
      await flushArchive(sessionId).catch(() => { /* expected: best-effort flush -- the contiguity check below still decides honestly what of the (possibly stale) read is usable */ });
    }
    if (typeof readArchive === 'function') {
      // Measured finding: an earlier version of this loop fired
      // every page's `readArchive` concurrently (Promise.all) to cut added seed-path
      // latency -- pages are index-range-independent, so nothing about
      // lib/terminal-archive-topup.js's own contiguity check (truncateAtNewestGap, which
      // tolerates rows arriving in any order) requires serial reads. That changed version
      // reproducibly corrupted results against the REAL lib/scrollback-archive-store.js:
      // concurrent `read()` calls against a session whose index was just written by the
      // immediately-preceding `flush()` intermittently returned an incomplete/short page
      // (reliably reproduced 5/5 runs of the integration test with the store's real
      // index-load path, not a mock) -- a real concurrency bug in the shared store, not in
      // this module's own logic. Kept SEQUENTIAL until that store-level race is understood
      // and fixed.
      const effectivePageRows = Math.max(1, Math.floor(Number(pageRows) || ARCHIVE_READ_MAX_ROWS));
      let need = seamRow - deltaFromRow + 1;
      const maxPages = Math.max(1, Math.ceil(need / effectivePageRows) + 1); // +1: one page of slack
      let endRow = seamRow;
      let pages = 0;
      while (need > 0 && endRow >= deltaFromRow && pages < maxPages) {
        const count = Math.min(effectivePageRows, need, endRow - deltaFromRow + 1);
        if (count <= 0) break;
        const fromRow = endRow - count + 1;
        pages += 1;
        // eslint-disable-next-line no-await-in-loop -- backward pagination must stay in
        // order; see the sequential-reads comment above.
        // eslint-disable-next-line no-await-in-loop
        const result = await readArchive(sessionId, fromRow, count).catch((err) => {
          // A failed page read must not throw out of the top-up -- treated the same as an
          // incomplete/short page below (stoppedShort=true), which the contiguity check
          // downstream truncates or skips honestly. The
          // error itself is now recorded and surfaces via onTruncated, never swallowed.
          readError = String(err?.code || err?.message || err).slice(0, 120);
          return null;
        });
        const rows = Array.isArray(result?.rows) ? result.rows : [];
        collected.push(...rows);
        deltaRows += rows.length;
        if (!result || result.complete !== true || rows.length < count) {
          // Error, a reported gap inside this page, or we ran off the front of the archive.
          // Further-back pages cannot extend a contiguous run past this point.
          stoppedShort = true;
          break;
        }
        need -= count;
        endRow = fromRow - 1;
      }
      pagesRead = pages;
    }
  }

  const plan = planTopup({ rows: collected, seamRow, shortfall, maxBytes });

  if (plan.droppedForGap || plan.droppedForBudget || (stoppedShort && plan.rows.length < shortfall) || readError) {
    if (typeof onTruncated === 'function') {
      onTruncated({
        requestedShortfall: shortfall,
        prependedRows: plan.rows.length,
        seamRow,
        pagesRead,
        stoppedShort,
        droppedForGap: plan.droppedForGap || null,
        droppedForBudget: plan.droppedForBudget || null,
        readError: readError || undefined,
      });
    }
  }

  return {
    rows: plan.rows,
    droppedForGap: plan.droppedForGap,
    droppedForBudget: plan.droppedForBudget,
    seamRow,
    deltaRows,
  };
}

// createMirrorStatusReader: the live pool-child measurement server.js's
// GET /api/session:id/scrollback endpoint reports as `mirrorRows`/`mirrorRowsSource`
// (an earlier change left this as a dangling
// TODO). The worker op ('mirror-status', lib/headless-term-service.js) answers the
// session's ACTUAL current mirror scrollback depth -- a per-session op routed through
// enqueueSessionOp, NOT the read pool. Bounded RPC: failure or timeout resolves
// `known:false` so the caller can fall back honestly instead of hanging.
function createMirrorStatusReader({ headlessWorker }) {
  return function getMeasuredMirrorScrollbackRows(sessionId, timeoutMs = 1500) {
    return new Promise((resolve) => {
      const requestId = `mirror-status-${String(sessionId).slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => {
        headlessWorker.off('message', onMessage);
        resolve({ known: false, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
      const onMessage = (response) => {
        if (!response || response.type !== 'mirror-status-result'
            || response.sessionId !== sessionId || response.requestId !== requestId) return;
        clearTimeout(timer);
        headlessWorker.off('message', onMessage);
        resolve({
          known: response.known === true,
          mirrorScrollbackRows: Math.max(0, Number(response.mirrorScrollbackRows) || 0),
          seamProof: response.seamProof || null,
          painted: response.painted || null,
          mirror: response.mirror || null,
        });
      };
      headlessWorker.on('message', onMessage);
      try {
        headlessWorker.postMessage({ type: 'mirror-status', sessionId, requestId });
      } catch {
        clearTimeout(timer);
        headlessWorker.off('message', onMessage);
        resolve({ known: false, error: 'postMessage failed' });
      }
    });
  };
}

// The ABSOLUTE archive row index of
// the seeded buffer's line 0 -- the client's identity seam anchor. `topup.rows[0].r` when
// a top-up actually prepended rows (that prepended row IS the new line 0); otherwise
// `resp.archiveRow0` as computed by the worker (lib/headless-term-service.js's 'serialize'/
// 'serialize-bootstrap' handler) -- null means the seam is genuinely unknown, which tells
// the client to refuse the archive source (fall back to transcript) rather than compute a
// wrong one. Pure function of `resp`/`topup` -- exported for direct unit/integration
// testing (tests-integration/terminal-archive-topup-integration.test.js).
//
// The "mirror's own
// first retained row IS the archive's newest row" equivalence (lib/terminal-archive-topup.js
// "THE SEAM CONTRACT") holds ONLY when this response's `data` was serialized down to the
// mirror's FULL depth -- when the request asked for FEWER rows than the mirror holds
// (`mirrorCoversBudget` true because the requested scrollback is merely <= the mirror, not
// because it equals it), `resp.data` row 0 starts `shortfall = mirrorScrollbackRows -
// resp.scrollback` rows LATER than the mirror's oldest retained row, so the naive
// `archiveNextAbsRow - 1` alone would point at a row `shortfall` too OLD.
//
// An earlier fix added an extra `- 1` on top of `archiveNextAbsRow - 1 + shortfall` whenever
// shortfall > 0, calling it "empirically calibrated". A later fix
// measured this directly against the REAL @xterm/addon-serialize math instead of
// re-guessing: `_serializeBufferByScrollback` (node_modules/@xterm/addon-serialize/lib/
// addon-serialize.js) computes `l = clamp(scrollback + rows, 0, length)` and serves buffer
// rows `[length - l, length - 1]`; `mirrorScrollbackRows = length - rows` (lib/headless-
// term-service.js's 'serialize' op, `buffer.normal.length - term.rows`, the SAME `rows` the
// addon uses since neither passes an explicit `rows` override) -- so served row 0's BUFFER
// index is `length - l = mirrorScrollbackRows - scrollback = shortfall` exactly (when
// `scrollback <= mirrorScrollbackRows`, i.e. `shortfall >= 0`, the only case reached here).
// Buffer index 0 (the mirror's own oldest retained row) is archived at `archiveNextAbsRow -
// 1` per THE SEAM CONTRACT, so buffer index `shortfall` is archived at exactly
// `archiveNextAbsRow - 1 + shortfall` -- the NAIVE formula, with NO further correction.
// tests-integration/terminal-archive-topup-integration.test.js's `archiveRow0For matches...`
// test proves this directly against the real worker + real archive for shortfall = 0, 1, 3,
// 50, 500, and 1999: every case lands EXACTLY on the served data's real first row. That
// extra `- 1` was therefore a genuine bug (verified WRONG by direct measurement, not a real
// seam inconsistency) -- it has no bearing on this module's own `archiveNextAbsRow - 2` top-up seam
// (a completely different, already independently-verified invariant in
// lib/terminal-archive-topup.js, unaffected by this fix).
//
// The worker-side change: the formula above (and the "archiveNextAbsRow
// null but nothing was ever trimmed -> row 0 IS absolute row 0" extension) now lives in the
// worker ITSELF (lib/headless-term-service.js), computed once for every serialize op
// (attach, cached-snapshot cache-store, and the bootstrap base) instead of only here for
// the attach path -- an attach-only formula
// left every other seed path (the far more common one) with `_archiveRow0` stuck
// `undefined` forever. This module is no longer the formula's owner; it only picks
// between the worker's answer and a top-up's own prepended row.
function archiveRow0For(resp, topup) {
  if (topup && Array.isArray(topup.rows) && topup.rows.length) return topup.rows[0].r;
  return Number.isFinite(resp.archiveRow0) ? resp.archiveRow0 : null;
}

// createActivationTopupApplier: wires prefetchActivationTopup (Phase A) and
// composeActivationTopup (Phase B) to a process's I/O primitives (an archive-flush RPC and
// a `readScrollbackArchive` reader), returning both as a pair:
//
//   prefetchActivationArchiveTopup(sessionId, wantRows) -- call BEFORE the serialize, OUTSIDE
//     the attach stale-window. Never throws.
//   applyActivationArchiveTopup(sessionId, wantRows, resp, prefetch) -- call AFTER the
//     serialize, from INSIDE the stale-window callback, with whatever
//     prefetchActivationArchiveTopup returned (or nothing at all -- see composeActivationTopup's
//     own fallback when `prefetch` is absent). Resolves to `{ ...resp, archiveRow0 }` --
//     Always a new object carrying the client identity-seam anchor, even when
//     no top-up applies (mirror already covers the request, a refusal, or an I/O failure)
//     -- callers never need to branch on success themselves.
//
// This is what server.js's handleAttach calls: prefetch before `_attachOutputMarker` is
// captured and the serialize is posted, apply from `_onSnap` (see that call site's own
// comment for why the two must be split this way).
function createActivationTopupApplier({
  flushArchive, readArchive, recordDiagnostic, composeTopupData, pageRows,
  deadlineMs = ACTIVATION_TOPUP_PREFETCH_DEADLINE_MS,
}) {
  const prefetchActivationArchiveTopup = (sessionId, wantRows) => prefetchActivationTopup(sessionId, wantRows, {
    flushArchive, readArchive, pageRows, deadlineMs,
  });

  const applyActivationArchiveTopup = async (sessionId, wantRows, resp, prefetch = null) => {
    if (mirrorCoversBudget(wantRows, resp.mirrorScrollbackRows)) {
      return { ...resp, archiveRow0: archiveRow0For(resp, null) };
    }
    const startedAt = Date.now();
    try {
      const topup = await composeActivationTopup({
        sessionId,
        wantRows,
        seedMirrorRows: resp.mirrorScrollbackRows,
        archiveNextAbsRow: resp.archiveNextAbsRow,
        serializedScrollback: resp.scrollback,
        flushArchive,
        readArchive,
        pageRows,
        prefetch,
        onTruncated: (info) => recordDiagnostic(sessionId, 'archive-topup-truncated', info),
        onRefused: (info) => recordDiagnostic(sessionId, 'topup-refused', info),
      });
      if (topup && Array.isArray(topup.rows) && topup.rows.length) {
        recordDiagnostic(sessionId, 'archive-topup-applied', {
          addedMs: Date.now() - startedAt,
          prefetchMs: prefetch ? prefetch.elapsedMs : null,
          prefetchPages: prefetch ? prefetch.pagesRead : null,
          deltaRows: topup.deltaRows || 0,
          deadlineHit: prefetch ? !!prefetch.deadlineHit : false,
        });
        return {
          ...resp,
          data: composeTopupData(topup.rows, resp.data),
          archiveRow0: archiveRow0For(resp, topup),
        };
      }
      return { ...resp, archiveRow0: archiveRow0For(resp, null) };
    } catch (error) {
      recordDiagnostic(sessionId, 'archive-topup-error', { message: String(error?.message || error || '').slice(0, 200) });
    }
    return { ...resp, archiveRow0: archiveRow0For(resp, null) };
  };

  return { prefetchActivationArchiveTopup, applyActivationArchiveTopup };
}

module.exports = {
  composeActivationTopup,
  prefetchActivationTopup,
  mirrorCoversBudget,
  ARCHIVE_READ_MAX_ROWS,
  ACTIVATION_TOPUP_PREFETCH_DEADLINE_MS,
  createMirrorStatusReader,
  createActivationTopupApplier,
  archiveRow0For,
};
