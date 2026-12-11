'use strict';
// Meta-test for tools/flaky-ledger-lib.js's checkRecurrence --
// the mechanism that stops a rerun-pass from silently clearing a test that has been
// flaky, over and over, for weeks. Exercises the REAL lib against a synthetic temp
// store file (never a mocked shape) with a path argument, so this test can never
// touch the real machine-level store under ~/.cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RECURRENCE_THRESHOLD, checkRecurrence } = require('../tools/flaky-ledger-lib');

// Every scratch dir is registered here and removed by the file-level `after()` hook below: the host
// TMPDIR has no sweep, so a dir this file creates under a plain `node --test` would outlive the run.
const scratchDirs = [];

test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeLedger(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-ledger-gate-'));
  scratchDirs.push(dir);
  const ledgerPath = path.join(dir, 'flaky-ledger.jsonl');
  fs.writeFileSync(ledgerPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return ledgerPath;
}

const KEY = 'tests/scheduler.test.js::respects debounce';
const NOW = new Date('2026-08-27T00:00:00Z');

function flakyRecord({ daysAgo, runId, file = 'tests/scheduler.test.js', testName = 'respects debounce' }) {
  const ts = new Date(NOW.getTime() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  return { ts, project: 'memda', file, test: testName, run_id: runId, attempt: 2, kind: 'flaky', firstAttemptError: 'timeout' };
}

test('repository default policy blocks two distinct flaky runs in 14 days', () => {
  const ledgerPath = writeLedger([
    flakyRecord({ daysAgo: 10, runId: 'run-1' }),
    flakyRecord({ daysAgo: 3, runId: 'run-2' }),
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { now: NOW });

  assert.equal(RECURRENCE_THRESHOLD, 2);
  assert.equal(result.count, 2);
  assert.equal(result.threshold, 2);
  assert.equal(result.block, true);
});

test('2 prior recurrences + a 3rd in this run => blocks with count/window/command/quarantine instructions', () => {
  const ledgerPath = writeLedger([
    flakyRecord({ daysAgo: 10, runId: 'run-1' }),
    flakyRecord({ daysAgo: 3, runId: 'run-2' }),
    flakyRecord({ daysAgo: 0, runId: 'run-3' }), // the 3rd, simulated as already appended by the caller
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { windowDays: 14, threshold: 3, now: NOW });

  assert.strictEqual(result.block, true);
  assert.strictEqual(result.count, 3);
  assert.match(result.message, /3 times/);
  assert.match(result.message, /14 days/);
  assert.match(result.message, /bash tools\/deflake\.sh tests\/scheduler\.test\.js/);
  assert.match(result.message, /quarantine\.json/);
});

test('only 2 recurrences => does not block', () => {
  const ledgerPath = writeLedger([
    flakyRecord({ daysAgo: 10, runId: 'run-1' }),
    flakyRecord({ daysAgo: 3, runId: 'run-2' }),
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { windowDays: 14, threshold: 3, now: NOW });

  assert.strictEqual(result.block, false);
  assert.strictEqual(result.count, 2);
});

test('a burst-collapsed record for the same run never inflates the count past one occurrence', () => {
  // A run that produced a burst writes ONE 'burst' record with no file/test --
  // it must never be countable evidence for a specific file::test, and multiple
  // 'flaky' rows written for the SAME run_id (e.g. retry attempts 1 and 2 both
  // logged) must collapse to the one run they came from.
  const ledgerPath = writeLedger([
    { ts: new Date(NOW.getTime() - 5 * 86400000).toISOString(), project: 'memda', run_id: 'run-burst', kind: 'burst', count: 40, distinctFiles: 25 },
    flakyRecord({ daysAgo: 4, runId: 'run-4', }),
    flakyRecord({ daysAgo: 4, runId: 'run-4' }), // second logged attempt of the SAME run
    flakyRecord({ daysAgo: 1, runId: 'run-5' }),
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { windowDays: 14, threshold: 3, now: NOW });

  // run-4 (2 lines, 1 run) + run-5 = 2 distinct runs => below threshold 3.
  assert.strictEqual(result.count, 2);
  assert.strictEqual(result.block, false);
});

test('entries older than the window are ignored', () => {
  const ledgerPath = writeLedger([
    flakyRecord({ daysAgo: 30, runId: 'run-old-1' }),
    flakyRecord({ daysAgo: 20, runId: 'run-old-2' }),
    flakyRecord({ daysAgo: 15, runId: 'run-old-3' }),
    flakyRecord({ daysAgo: 1, runId: 'run-recent' }),
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { windowDays: 14, threshold: 3, now: NOW });

  assert.strictEqual(result.count, 1); // only run-recent is inside the 14-day window
  assert.strictEqual(result.block, false);
});

test('a different file::test key is never counted', () => {
  const ledgerPath = writeLedger([
    flakyRecord({ daysAgo: 1, runId: 'run-1', file: 'tests/other.test.js', testName: 'unrelated' }),
    flakyRecord({ daysAgo: 1, runId: 'run-2', testName: 'a different test in the same file' }),
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { windowDays: 14, threshold: 3, now: NOW });

  assert.strictEqual(result.count, 0);
  assert.strictEqual(result.block, false);
});

test('absent ledger file => no recurrence history, never throws', () => {
  const missingPath = path.join(os.tmpdir(), 'flaky-ledger-gate-missing', 'flaky-ledger.jsonl');
  const result = checkRecurrence(missingPath, KEY, { windowDays: 14, threshold: 3, now: NOW });
  assert.strictEqual(result.count, 0);
  assert.strictEqual(result.block, false);
});

// A `cause: 'starved'` row is
// attribution (the host was busy at kill time), never a judgement about the
// TEST -- it must be excluded from recurrence counting the same way a 'burst'/
// 'runner-error' row already is (tools/flaky-ledger-lib.js's countsAsFlake).
function starvedRecord({ daysAgo, runId, file = 'tests/scheduler.test.js', testName = 'respects debounce' }) {
  const ts = new Date(NOW.getTime() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  return {
    ts, project: 'memda', file, test: testName, run_id: runId, attempt: 1, kind: 'starved', cause: 'starved',
    starved: true, cpuSecondsAtKill: 0.1, budgetMs: 1000, firstAttemptError: 'starved',
  };
}

test('3 starved rows for one file/test within the window never trip recurrence', () => {
  const ledgerPath = writeLedger([
    starvedRecord({ daysAgo: 10, runId: 'run-1' }),
    starvedRecord({ daysAgo: 5, runId: 'run-2' }),
    starvedRecord({ daysAgo: 1, runId: 'run-3' }),
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { windowDays: 14, threshold: 3, now: NOW });

  assert.strictEqual(result.count, 0, 'starved rows are excluded from recurrence counting entirely');
  assert.strictEqual(result.block, false);
});

test('3 starved rows + a single genuine flaky row for the same key still does not block (count is 1)', () => {
  const ledgerPath = writeLedger([
    starvedRecord({ daysAgo: 10, runId: 'run-1' }),
    starvedRecord({ daysAgo: 5, runId: 'run-2' }),
    starvedRecord({ daysAgo: 1, runId: 'run-3' }),
    flakyRecord({ daysAgo: 0, runId: 'run-4' }),
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { windowDays: 14, threshold: 3, now: NOW });

  // The 3 starved rows contribute nothing -- only the one genuine flaky row
  // counts, well below the threshold of 3.
  assert.strictEqual(result.count, 1);
  assert.strictEqual(result.block, false);
});

test('An infra-cause row never counts toward recurrence', () => {
  const ledgerPath = writeLedger([
    { ...flakyRecord({ daysAgo: 3, runId: 'run-1' }), cause: 'infra' },
    { ...flakyRecord({ daysAgo: 2, runId: 'run-2' }), cause: 'infra' },
    { ...flakyRecord({ daysAgo: 1, runId: 'run-3' }), cause: 'assertion' },
  ]);

  const result = checkRecurrence(ledgerPath, KEY, { windowDays: 14, threshold: 2, now: NOW });

  assert.strictEqual(result.count, 1);
  assert.strictEqual(result.block, false);
});

test('the store is shared by both projects: recurrence counts only the asked project', () => {
  const ledgerPath = writeLedger([
    { ...flakyRecord({ daysAgo: 3, runId: 'run-1' }), project: 'ctm' },
    { ...flakyRecord({ daysAgo: 2, runId: 'run-2' }), project: 'memda' },
    { ...flakyRecord({ daysAgo: 1, runId: 'run-3' }), project: 'memda' },
  ]);

  assert.strictEqual(checkRecurrence(ledgerPath, KEY, { project: 'memda', now: NOW }).count, 2);
  assert.strictEqual(checkRecurrence(ledgerPath, KEY, { project: 'ctm', now: NOW }).count, 1);
});
