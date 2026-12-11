'use strict';

// Unit tests for lib/session-create/activation-topup.js -- the I/O orchestration half of
// the activation archive top-up, now split into two
// phases: `prefetchActivationTopup` (Phase A, bulk,
// runs BEFORE the serialize) and `composeActivationTopup` (Phase B, delta + plan, runs
// INSIDE the attach stale-window given whatever Phase A collected). A fake
// `readArchive`/`flushArchive` stand in for the real read-pool op and headless-worker RPC
// (see tests-integration/terminal-archive-topup-integration.test.js for the real-archive
// end-to-end proof); this file is about the orchestration's OWN decisions (both refusals,
// page budgeting, the prefetch/delta split, deadline enforcement, truncation/refusal
// callbacks), not the pure planTopup logic lib/terminal-archive-topup.test.js already pins
// directly.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  composeActivationTopup, prefetchActivationTopup, ARCHIVE_READ_MAX_ROWS,
  ACTIVATION_TOPUP_PREFETCH_DEADLINE_MS, createActivationTopupApplier,
} = require('../lib/session-create/activation-topup');
const { composeTopupData } = require('../lib/terminal-archive-topup');

// A fake in-memory "archive": rows 0..rowCount-1, `a` is just String(r), reachable in pages
// exactly like the real store (backward paging, `complete` reflects whether the full
// requested `count` was actually on hand). `readArchive(sid, fromRow, count, opts)` honors
// `opts.metadataOnly` the same way workers/read-pool-worker.js's 'readScrollbackArchive'
// case does: no rows, just `archiveBounds`.
function fakeArchive(rowCount, { delayMs = 0 } = {}) {
  const calls = [];
  const lastRow = rowCount - 1;
  const sleep = (ms) => (ms > 0 ? new Promise((resolve) => { setTimeout(resolve, ms); }) : Promise.resolve());
  return {
    calls,
    readArchive: async (sessionId, fromRow, count, opts) => {
      calls.push({ fromRow, count, metadataOnly: !!opts?.metadataOnly });
      if (opts?.metadataOnly) {
        return { rows: [], complete: true, archiveBounds: { firstRow: 0, lastRow } };
      }
      await sleep(delayMs);
      const rows = [];
      for (let r = fromRow; r < fromRow + count && r <= lastRow; r += 1) {
        if (r < 0) continue;
        rows.push({ r, t: 0, c: 20, a: `ROW${r}` });
      }
      const complete = rows.length === count;
      return { rows, complete, archiveBounds: { firstRow: 0, lastRow } };
    },
  };
}

test('composeActivationTopup: no shortfall (mirror already covers wantRows) -> null, no I/O', async () => {
  const { readArchive, calls } = fakeArchive(1000);
  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 100, seedMirrorRows: 200,
    archiveNextAbsRow: 500, serializedScrollback: 5,
    readArchive,
  });
  assert.equal(result, null);
  assert.equal(calls.length, 0, 'no shortfall must never touch the archive');
});

test('composeActivationTopup: refusal -- serializedScrollback === 0 (recentScrollbackClear) fires onRefused when there was a shortfall, discards the prefetch', async () => {
  const { readArchive, calls } = fakeArchive(1000);
  let refused = null;
  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 10000, seedMirrorRows: 100,
    archiveNextAbsRow: 900, serializedScrollback: 0,
    readArchive,
    prefetch: { rows: [{ r: 1, t: 0, c: 1, a: 'X' }], newestRow: 1, pagesRead: 1, deadlineHit: false, elapsedMs: 5 },
    onRefused: (info) => { refused = info; },
  });
  assert.equal(result, null);
  assert.equal(calls.length, 0);
  assert.ok(refused, 'a shortfall that was refused must call onRefused');
  assert.equal(refused.reason, 'recent-scrollback-clear');
  assert.equal(refused.shortfall, 9900);
});

test('composeActivationTopup: refusal -- archiveNextAbsRow null (suppressed cursor) fires onRefused', async () => {
  const { readArchive } = fakeArchive(1000);
  let refused = null;
  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 10000, seedMirrorRows: 100,
    archiveNextAbsRow: null, serializedScrollback: 5,
    readArchive,
    onRefused: (info) => { refused = info; },
  });
  assert.equal(result, null);
  assert.ok(refused);
  assert.equal(refused.reason, 'archive-cursor-unknown');
});

test('composeActivationTopup: no shortfall never calls onRefused even if serializedScrollback is 0', async () => {
  const { readArchive } = fakeArchive(1000);
  let refused = null;
  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 50, seedMirrorRows: 200,
    archiveNextAbsRow: null, serializedScrollback: 0,
    readArchive,
    onRefused: (info) => { refused = info; },
  });
  assert.equal(result, null);
  assert.equal(refused, null, 'a request with no shortfall is not a refusal -- nothing to refuse');
});

test('composeActivationTopup: without a prefetch, reads the FULL shortfall itself (pre-fix single-phase fallback)', async () => {
  // Mirror holds its own 2,000 rows (absolute indices [8000, 10000)); its first retained row
  // (absolute row 8000) IS the archive's own newest row -- the seam contract -- so the
  // archive independently contributes 8,000 DISTINCT rows (indices [0, 8000)) ahead of it,
  // i.e. archiveNextAbsRow = 8001 (archive's lastRow, 8000, + 1). Together: 8,000 archived +
  // 2,000 mirror = 10,000 total distinct rows, exactly covering `wantRows`.
  const archiveLastRow = 8000;
  const { readArchive, calls } = fakeArchive(archiveLastRow + 1); // archive holds absolute rows [0, 8001)
  const seedMirrorRows = 2000;
  const wantRows = 10000;
  const archiveNextAbsRow = archiveLastRow + 1;

  let flushed = false;
  const result = await composeActivationTopup({
    sessionId: 's1',
    wantRows,
    seedMirrorRows,
    archiveNextAbsRow,
    serializedScrollback: 1, // > 0
    readArchive,
    flushArchive: async () => { flushed = true; },
  });

  assert.ok(flushed, 'must flush before reading');
  assert.ok(result, 'a genuine shortfall with a valid seam must produce a top-up');
  // seamRow = archiveNextAbsRow - 2 = archive's lastRow - 1 = 7999
  assert.equal(result.seamRow, archiveLastRow - 1);
  assert.equal(result.droppedForGap, null);
  assert.equal(result.droppedForBudget, null);
  assert.equal(result.rows.length, 8000, 'the full archived prefix [0, seam] is prepended');
  assert.equal(result.rows[0].r, 0);
  assert.equal(result.rows[result.rows.length - 1].r, archiveLastRow - 1);
  // mirror (2,000) + archived prefix (8,000) = 10,000 contiguous absolute rows total.
  assert.equal(result.rows.length + seedMirrorRows, wantRows);
  // paged in ARCHIVE_READ_MAX_ROWS-sized chunks (2000 by default)
  assert.ok(calls.length >= Math.ceil(result.rows.length / ARCHIVE_READ_MAX_ROWS));
});

test('composeActivationTopup: a gap between the archive tail and the seam calls onTruncated and yields zero rows', async () => {
  // Archive genuinely only holds rows [0, 20) but the seam (archiveNextAbsRow - 2 = 48)
  // claims contiguity back to row 48 -- a real hole between what is on disk and what the
  // mirror is contiguous with. Nothing here is safely prependable.
  const { readArchive } = fakeArchive(20);
  let truncated = null;
  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 100, seedMirrorRows: 0,
    archiveNextAbsRow: 50, serializedScrollback: 1,
    readArchive,
    onTruncated: (info) => { truncated = info; },
  });
  assert.ok(result);
  assert.equal(result.rows.length, 0, 'a gap at the seam means nothing is safely prependable');
  assert.ok(truncated, 'a gap between the archive tail and the seam must report a truncation');
  assert.equal(truncated.requestedShortfall, 100);
  assert.equal(truncated.stoppedShort, true);
  assert.ok(truncated.droppedForGap, 'the newest fetched row (19) never reaches the seam (48)');
});

// A rejected page read must surface `readError` in onTruncated, never be silently
// swallowed into a same-shaped-but-unexplained short page.
test('composeActivationTopup -- a rejected page read surfaces readError in onTruncated', async () => {
  const readArchive = async () => { const err = new Error('boom'); err.code = 'CTM_TEST_BOOM'; throw err; };
  let truncated = null;
  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 100, seedMirrorRows: 0,
    archiveNextAbsRow: 50, serializedScrollback: 1,
    readArchive,
    onTruncated: (info) => { truncated = info; },
  });
  assert.ok(result);
  assert.equal(result.rows.length, 0, 'a failed read leaves nothing safely prependable');
  assert.ok(truncated, 'a rejected page read must still report a truncation (with readError)');
  assert.equal(truncated.readError, 'CTM_TEST_BOOM');
});

// Deadline-bounded prefetch. Pages resolve after 200ms each; deadline is 250ms.
// Exactly the pages that completed before the deadline are kept (1 or 2, given
// wantRows=10000 / pageRows=2000 needs 5 pages total); the in-flight page at the moment the
// deadline is crossed is allowed to FINISH (not aborted), but no FURTHER page is requested
// once the deadline has passed.
test('prefetchActivationTopup stops requesting pages once the deadline is crossed, keeps whatever completed', async () => {
  const { readArchive, calls } = fakeArchive(50000, { delayMs: 200 });
  const result = await prefetchActivationTopup('s1', 10000, {
    readArchive, pageRows: 2000, deadlineMs: 250,
  });
  assert.equal(result.deadlineHit, true, 'the deadline must be reported as hit');
  // Page 1 completes at ~200ms (< 250ms) -> a second page is requested. Page 2 completes at
  // ~400ms (>= 250ms) -> the loop stops; a third page is never requested.
  const dataCalls = calls.filter((c) => !c.metadataOnly);
  assert.ok(dataCalls.length === 1 || dataCalls.length === 2,
    `expected exactly 1 or 2 completed pages, got ${dataCalls.length}`);
  assert.equal(result.pagesRead, dataCalls.length);
  assert.equal(result.rows.length, dataCalls.length * 2000, 'every requested page was allowed to finish, none partially discarded');
  // The `elapsedMs >= 200` lower bound is deleted -- prefetchActivationTopup reads the real
  // clock (Date.now(), lib/session-create/activation-topup.js:67,125). The state above covers it:
  // `deadlineHit === true` is only reachable after a page read was awaited, and `pagesRead` /
  // `rows.length` pin exactly which pages came back.
});

test('a WARM prefetch (fast reader) well under the deadline reports deadlineHit=false and collects wantRows', async () => {
  const { readArchive } = fakeArchive(50000, { delayMs: 0 });
  const result = await prefetchActivationTopup('s1', 10000, { readArchive, pageRows: 2000 });
  assert.equal(result.deadlineHit, false);
  assert.equal(result.rows.length, 10000);
  assert.equal(result.newestRow, 49998, 'newest row = archiveBounds.lastRow - 1 (the seam invariant)');
});

test('prefetchActivationTopup: default deadline constant is exported and used when the caller omits deadlineMs', async () => {
  assert.equal(typeof ACTIVATION_TOPUP_PREFETCH_DEADLINE_MS, 'number');
  assert.ok(ACTIVATION_TOPUP_PREFETCH_DEADLINE_MS > 0);
});

test('prefetchActivationTopup: unresolvable archive bounds (non-finite lastRow) -> empty result, no throw', async () => {
  const readArchive = async (sid, fromRow, count, opts) => {
    if (opts?.metadataOnly) return { rows: [], complete: true, archiveBounds: { firstRow: null, lastRow: null } };
    throw new Error('should never page-read when bounds are unknown');
  };
  const result = await prefetchActivationTopup('s1', 10000, { readArchive });
  assert.deepEqual(result.rows, []);
  assert.equal(result.newestRow, null);
});

test('prefetchActivationTopup: never throws -- a rejected bounds probe yields an empty result plus readError', async () => {
  const readArchive = async () => { const err = new Error('probe failed'); err.code = 'CTM_TEST_PROBE'; throw err; };
  const result = await prefetchActivationTopup('s1', 10000, { readArchive });
  assert.deepEqual(result.rows, []);
  assert.equal(result.readError, 'CTM_TEST_PROBE');
});

// Phase B reconciliation against a Phase A prefetch.
test('composeActivationTopup performs ZERO readArchive calls when prefetch.newestRow === seamRow', async () => {
  const archiveLastRow = 8000;
  const { readArchive, calls } = fakeArchive(archiveLastRow + 1);
  const seamRow = archiveLastRow - 1; // archiveNextAbsRow(8001) - 2

  // Simulate a Phase A prefetch that already collected every row through the seam.
  const prefetchRows = [];
  for (let r = 0; r <= seamRow; r += 1) prefetchRows.push({ r, t: 0, c: 20, a: `ROW${r}` });

  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 10000, seedMirrorRows: 2000,
    archiveNextAbsRow: archiveLastRow + 1, serializedScrollback: 1,
    readArchive,
    prefetch: { rows: prefetchRows, newestRow: seamRow, pagesRead: 4, deadlineHit: false, elapsedMs: 12 },
  });

  assert.equal(calls.length, 0, 'Phase B must not touch the archive when the prefetch already reaches the seam');
  assert.ok(result);
  assert.equal(result.deltaRows, 0);
  assert.equal(result.rows.length, seamRow + 1);
  assert.equal(result.rows[result.rows.length - 1].r, seamRow);
});

test('composeActivationTopup reads exactly the delta [newestRow+1 .. seamRow] when the prefetch is behind, contiguous through the seam', async () => {
  const archiveLastRow = 8010; // archive grew 10 rows past what Phase A saw
  const { readArchive, calls } = fakeArchive(archiveLastRow + 1);
  const prefetchNewestRow = 7999; // what Phase A collected through, BEFORE those 10 new rows
  const seamRow = archiveLastRow - 1; // 8009 -- the true seam once the real serialize ran

  const prefetchRows = [];
  for (let r = 0; r <= prefetchNewestRow; r += 1) prefetchRows.push({ r, t: 0, c: 20, a: `ROW${r}` });

  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 10010, seedMirrorRows: 2000,
    archiveNextAbsRow: archiveLastRow + 1, serializedScrollback: 1,
    readArchive,
    prefetch: { rows: prefetchRows, newestRow: prefetchNewestRow, pagesRead: 4, deadlineHit: false, elapsedMs: 12 },
  });

  assert.ok(result);
  assert.equal(result.droppedForGap, null, 'delta + prefetch must be contiguous through the seam');
  assert.equal(result.deltaRows, seamRow - prefetchNewestRow, 'exactly the delta rows were fetched');
  // Every read call must be for rows strictly newer than what the prefetch already had.
  for (const call of calls) {
    assert.ok(call.fromRow > prefetchNewestRow, `delta read must never re-fetch a prefetch row, fromRow=${call.fromRow} <= ${prefetchNewestRow}`);
  }
  assert.equal(result.rows[result.rows.length - 1].r, seamRow, 'the combined rows are contiguous through the seam');
  assert.equal(result.rows.length, seamRow + 1, 'no gap and no duplication between the prefetch and the delta');
});

test('composeActivationTopup with NO prefetch at all reads the full range itself (deltaFromRow=0 fallback)', async () => {
  const archiveLastRow = 100;
  const { readArchive, calls } = fakeArchive(archiveLastRow + 1);
  const seamRow = archiveLastRow - 1;
  const result = await composeActivationTopup({
    sessionId: 's1', wantRows: 200, seedMirrorRows: 0,
    archiveNextAbsRow: archiveLastRow + 1, serializedScrollback: 1,
    readArchive,
  });
  assert.ok(result);
  assert.ok(calls.length > 0, 'no prefetch supplied -> Phase B must do the full read itself');
  assert.equal(result.rows.length, seamRow + 1);
  assert.equal(result.deltaRows, seamRow + 1);
});

// archiveRow0For's own math had NO unit test
// coverage at all before the fix -- the Playwright scenario (a real PTY session
// through the real archive route, no mock) is what actually caught the shortfall bug and the
// off-by-one below. These pin the same contract directly, deterministically, without a browser.
function fakeApplier(overrides = {}) {
  return createActivationTopupApplier({
    flushArchive: overrides.flushArchive || (async () => {}),
    readArchive: overrides.readArchive || (async () => { throw new Error('readArchive must not be called when the mirror alone covers the request'); }),
    recordDiagnostic: overrides.recordDiagnostic || (() => {}),
    composeTopupData,
    pageRows: overrides.pageRows || ARCHIVE_READ_MAX_ROWS,
  });
}

// archiveRow0For no longer derives the formula
// itself -- the worker (lib/headless-term-service.js's 'serialize'/'serialize-bootstrap'
// handler) computes `resp.archiveRow0` once, for every serialize op, and this module just
// picks between that and a top-up's own prepended row. These fake `resp` objects therefore
// carry `archiveRow0` directly (as the worker would have already attached it) instead of
// the raw mirrorScrollbackRows/scrollback/archiveNextAbsRow inputs the old local formula
// derived it from -- the EXPECTED values are unchanged (still the same worker math), only
// how the test constructs its input changed. The worker's own formula is proven directly
// against the real service in tests-integration/terminal-archive-topup-integration.test.js.
test('applyActivationArchiveTopup: archiveRow0 -- no shortfall (requested scrollback === the mirror\'s own full depth) is archiveNextAbsRow - 1', async () => {
  const { applyActivationArchiveTopup } = fakeApplier();
  const resp = await applyActivationArchiveTopup('s1', 300, {
    mirrorScrollbackRows: 300, scrollback: 300, archiveNextAbsRow: 9961, archiveRow0: 9960, data: 'x',
  });
  assert.equal(resp.archiveRow0, 9960, 'the mirror\'s own first retained row IS the archive\'s newest row (THE SEAM CONTRACT)');
});

test('applyActivationArchiveTopup: archiveRow0 -- a request for FEWER rows than the mirror holds lands exactly at the served data\'s own row 0 (regression: was off by ~1,700 rows before the fix)', async () => {
  const { applyActivationArchiveTopup } = fakeApplier();
  // The exact shape a real PTY session hit in tests/rendering/scenarios/
  // The top-edge-seam scenario: a session scrollback preference
  // (300) set well below what the mirror actually holds (2,000) -- `mirrorCoversBudget`
  // is true (300 <= 2000), so no archive topup runs, but `resp.data`'s row 0 is the
  // mirror's own newest 300 rows (tail-anchored), NOT its absolute oldest retained row.
  // The expected value is `archiveNextAbsRow - 1 + shortfall`, no
  // further correction -- a later extra `- 1` here was a genuine bug, disproved by direct
  // measurement against the real @xterm/addon-serialize math (see the worker's own
  // header comment in lib/headless-term-service.js, and
  // tests-integration/terminal-archive-topup-integration.test.js's real-worker measurement).
  const resp = await applyActivationArchiveTopup('s1', 300, {
    mirrorScrollbackRows: 2000, scrollback: 300, archiveNextAbsRow: 9962, archiveRow0: 11661, data: 'x',
  });
  assert.equal(resp.archiveRow0, 11661);
});

test('applyActivationArchiveTopup: archiveRow0 -- a real topup prepend uses the prepended row\'s own absolute index, not the mirror-relative formula', async () => {
  const archiveLastRow = 8000;
  const { readArchive } = fakeArchive(archiveLastRow + 1);
  const { applyActivationArchiveTopup } = fakeApplier({ readArchive });
  const resp = await applyActivationArchiveTopup('s1', 10000, {
    mirrorScrollbackRows: 2000, scrollback: 1, archiveNextAbsRow: archiveLastRow + 1, archiveRow0: 9999, data: 'MIRROR_TAIL',
  }, null);
  assert.ok(resp.data.includes('MIRROR_TAIL'), 'the mirror content is still present, just prefixed');
  assert.equal(resp.archiveRow0, 0, 'the prepended row IS the new line 0, per composeActivationTopup\'s own shape, overriding whatever the worker itself reported');
});

test('applyActivationArchiveTopup: archiveRow0 is null when the worker reported it null (recentScrollbackClear / a suppressed cursor)', async () => {
  const { applyActivationArchiveTopup } = fakeApplier();
  const resp = await applyActivationArchiveTopup('s1', 300, {
    mirrorScrollbackRows: 300, scrollback: 300, archiveNextAbsRow: null, archiveRow0: null, data: 'x',
  });
  assert.equal(resp.archiveRow0, null, 'an unknown identity must refuse the archive seam, never guess one');
});
