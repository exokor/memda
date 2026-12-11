'use strict';

// Activation archive top-up -- pure core (lib/terminal-archive-topup.js).
//
// These pin the properties server.js's _composeActivationArchiveTopup depends on: the
// contiguity guard (a top-up must end exactly at the mirror's seam, and any hole anywhere in
// what was fetched truncates to the newest unbroken run), the byte-budget trim (oldest rows
// dropped first, newest/seam-contiguous rows always survive), and the compose join format.
//
// Each contiguity/gap case is written so it is easy to verify it actually exercises the
// guard: flipping `sorted[idx].r === expected` to `!==` in truncateAtNewestGap (i.e.
// inverting the "still contiguous" test) makes 'gap in the middle keeps only the newest
// contiguous segment' and 'missing seam row skips the top-up entirely' both fail --
// verified by hand while writing this file (temporarily inverted the comparison, ran this
// file, watched both assertions throw, reverted). Likewise flipping budgetTrimRows' admit
// order from oldest-first to newest-first makes 'drops OLDEST rows first' fail, because the
// surviving set would then contain the artificially-early rows instead of the newest ones.

const test = require('node:test');
const assert = require('node:assert');

const {
  truncateAtNewestGap,
  budgetTrimRows,
  planTopup,
  composeTopupData,
} = require('../lib/terminal-archive-topup');

function row(r, text) {
  return { r, t: 1000 + r, c: 80, a: text || `line-${r}` };
}

test('truncateAtNewestGap: a fully contiguous run ending at the seam is kept whole', () => {
  const rows = [row(10), row(11), row(12), row(13)];
  const { rows: kept, droppedForGap } = truncateAtNewestGap(rows, 13);
  assert.strictEqual(kept.length, 4);
  assert.deepStrictEqual(kept.map((r) => r.r), [10, 11, 12, 13]);
  assert.strictEqual(droppedForGap, null);
});

test('truncateAtNewestGap: a gap in the middle of the tail keeps only the newest contiguous segment', () => {
  // Archive has rows 5,6,7 then a hole, then 11,12,13 (seam = 13). Only [11,12,13] is safely
  // contiguous with the mirror's first retained row -- [5,6,7] must be dropped, not stitched
  // in as if it were adjacent to 11.
  const rows = [row(5), row(6), row(7), row(11), row(12), row(13)];
  const { rows: kept, droppedForGap } = truncateAtNewestGap(rows, 13);
  assert.deepStrictEqual(kept.map((r) => r.r), [11, 12, 13]);
  assert.ok(droppedForGap, 'the gap must be reported, not silently absorbed');
  assert.strictEqual(droppedForGap.count, 3);
  assert.strictEqual(droppedForGap.oldestDroppedRow, 5);
});

test('truncateAtNewestGap: a missing seam row skips the top-up entirely', () => {
  // Seam is 13 but the archive tail fetched only goes up to 12 (row 13 itself was never
  // captured, or fell in an unread page). Nothing here is contiguous with the mirror's first
  // retained row, so the whole top-up must be skipped rather than prepending stale rows one
  // short of the seam (which would silently duplicate or gap against the mirror).
  const rows = [row(10), row(11), row(12)];
  const { rows: kept, droppedForGap } = truncateAtNewestGap(rows, 13);
  assert.strictEqual(kept.length, 0);
  assert.ok(droppedForGap, 'skipping must be reported for telemetry, not silent');
});

test('truncateAtNewestGap: no rows / no seam is a no-op, not a throw', () => {
  assert.deepStrictEqual(truncateAtNewestGap([], 13), { rows: [], droppedForGap: null });
  assert.deepStrictEqual(truncateAtNewestGap([row(1)], NaN), { rows: [], droppedForGap: null });
});

test('truncateAtNewestGap: duplicate rows from overlapping pages are deduped, not double-counted', () => {
  const rows = [row(10), row(11), row(11), row(12)];
  const { rows: kept } = truncateAtNewestGap(rows, 12);
  assert.deepStrictEqual(kept.map((r) => r.r), [10, 11, 12]);
});

test('budgetTrimRows: drops OLDEST rows first, keeps the newest (seam-contiguous) rows', () => {
  // Five rows of 10 bytes each ("line-N" text bodies padded below), budget for 3.
  const rows = [10, 11, 12, 13, 14].map((r) => row(r, 'x'.repeat(10)));
  const { rows: kept, droppedForBudget } = budgetTrimRows(rows, 30); // fits exactly 3 rows
  assert.deepStrictEqual(kept.map((r) => r.r), [12, 13, 14], 'the three NEWEST rows must survive');
  assert.ok(droppedForBudget);
  assert.strictEqual(droppedForBudget.count, 2);
});

test('budgetTrimRows: rows that fit under budget are all kept, in ascending order', () => {
  const rows = [row(3, 'aa'), row(1, 'aa'), row(2, 'aa')];
  const { rows: kept, droppedForBudget } = budgetTrimRows(rows, 1024);
  assert.deepStrictEqual(kept.map((r) => r.r), [1, 2, 3]);
  assert.strictEqual(droppedForBudget, null);
});

test('budgetTrimRows: no maxBytes / non-finite falls back to the module default, still bounded', () => {
  const rows = [row(1, 'x'.repeat(10))];
  const { rows: kept } = budgetTrimRows(rows, NaN);
  assert.strictEqual(kept.length, 1);
});

test('planTopup: composes contiguity truncation and budget trim in one call', () => {
  const rows = [row(5), row(6), row(7), row(11, 'x'.repeat(10)), row(12, 'x'.repeat(10)), row(13, 'x'.repeat(10))];
  const plan = planTopup({ rows, seamRow: 13, shortfall: 10, maxBytes: 22 }); // fits 2 of the 3 seam-contiguous rows
  assert.deepStrictEqual(plan.rows.map((r) => r.r), [12, 13]);
  assert.ok(plan.droppedForGap, 'rows 5-7 were never contiguous with the seam');
  assert.ok(plan.droppedForBudget, 'row 11 did not fit the byte budget');
});

test('planTopup: shortfall clamp keeps only the newest N rows when more were fetched than needed', () => {
  const rows = [row(10), row(11), row(12), row(13)];
  const plan = planTopup({ rows, seamRow: 13, shortfall: 2, maxBytes: 1024 });
  assert.deepStrictEqual(plan.rows.map((r) => r.r), [12, 13]);
});

test('composeTopupData: rows joined with CRLF, then a trailing CRLF, then the snapshot data', () => {
  const rows = [row(1, 'AAA'), row(2, 'BBB')];
  const composed = composeTopupData(rows, 'TAIL');
  assert.strictEqual(composed, 'AAA\r\nBBB\r\nTAIL');
});

test('composeTopupData: no rows returns the snapshot data unchanged', () => {
  assert.strictEqual(composeTopupData([], 'TAIL'), 'TAIL');
  assert.strictEqual(composeTopupData(null, 'TAIL'), 'TAIL');
});
