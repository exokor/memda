'use strict';

// A synthetic run that fails 300
// files writes ONE ledger record with kind:'burst' (not 300 kind:'flaky' lines),
// and tools/flaky-report.js reports 0 distinct flaky tests for it. Fixture-based
// (never a real 300-file test run).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  buildLedgerRecords, classifyEventKind, countsAsFlake, appendFlakeEvents, readFlakeEvents,
} = require('../../../tools/flaky-ledger-lib.js');
const flakyReport = require('../../../tools/flaky-report.js');

function syntheticFlakyRun(fileCount) {
  const events = [];
  for (let i = 0; i < fileCount; i += 1) {
    // Every ledger event carries the concurrency it ran at and the
    // first failure's text -- buildLedgerRecords refuses an event without them.
    events.push({
      file: `tests/synthetic-${i}.test.js`, test: 'some test', firstFailure: 'boom', at: '2026-08-26T00:00:00.000Z',
      concurrency: 14, failureText: 'boom', tier: 'unit', hostLoad1m: 12.5,
    });
  }
  return events;
}

test('a 300-file failing run collapses to exactly ONE burst record', () => {
  const events = syntheticFlakyRun(300);
  const records = buildLedgerRecords(events, { project: 'ctm', runId: 'run-300' });
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'burst');
  assert.equal(records[0].count, 300);
  assert.equal(records[0].distinctFiles, 300);
  assert.equal(records[0].run_id, 'run-300');
});

test('a small (under-threshold) run keeps one record per event, each kind:flaky', () => {
  const events = syntheticFlakyRun(3);
  const records = buildLedgerRecords(events, { project: 'ctm', runId: 'run-small' });
  assert.equal(records.length, 3);
  for (const r of records) {
    assert.equal(r.kind, 'flaky');
    assert.equal(r.run_id, 'run-small');
  }
});

test('a __phase-error test name is classified kind:runner-error, not flaky', () => {
  assert.equal(classifyEventKind('__phase-error: unattributed-failure-count-mismatch'), 'runner-error');
  assert.equal(classifyEventKind('a normal test name'), 'flaky');
});

test('countsAsFlake excludes burst and runner-error kinds, includes legacy (no-kind) records', () => {
  assert.equal(countsAsFlake({ kind: 'burst' }), false);
  assert.equal(countsAsFlake({ kind: 'runner-error' }), false);
  assert.equal(countsAsFlake({ kind: 'flaky' }), true);
  assert.equal(countsAsFlake({ file: 'x', test: 'y' }), true); // legacy, no kind field
});

test('end-to-end: npm run test:flaky-report (tools/flaky-report.js) reports 0 distinct flaky tests for the burst', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-flaky-ledger-'));
  try {
    const storePath = path.join(dir, 'flake-events.jsonl');
    const records = buildLedgerRecords(syntheticFlakyRun(300), { project: 'ctm', runId: 'run-300' });
    appendFlakeEvents(records, { storePath });

    const events = readFlakeEvents({ storePath });
    const rows = flakyReport.buildCounts(events.map((event) => ({ project: 'ctm', event })));
    assert.deepEqual(rows, [], 'a burst record must contribute 0 distinct flaky tests to the report');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
