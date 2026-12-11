'use strict';
// (import-livelock): "bound the work" half of the progress-aware circuit
// breaker — when the cooperative scheduler reports conversation-import is under breach-without-
// progress pressure, server.js's job step shrinks the per-tick batch (files/backfill rows) rather
// than just letting the (already hard-capped) ceiling absorb it. server.js has no module.exports
// (monolithic entry point), so per this repo's convention (tests/coop-scheduler-wiring.test.js)
// this mirrors the exact pure function added next to runConversationImportOnDbOwner (~line 6119):
//   _reducedConversationImportWorkOptions(breachesWithoutProgress)
const { test } = require('node:test');
const assert = require('node:assert');

function _reducedConversationImportWorkOptions(breachesWithoutProgress) {
  const n = Number(breachesWithoutProgress) || 0;
  if (n <= 0) return {};
  const shrink = (base, min) => Math.max(min, Math.floor(base / (1 + n)));
  return {
    transcriptRowsBackfillLimit: shrink(100, 10),
    maxFilesPerRun: shrink(2, 1),
  };
}

test('healthy (no breach pressure) returns no overrides — env defaults apply', () => {
  assert.deepStrictEqual(_reducedConversationImportWorkOptions(0), {});
  assert.deepStrictEqual(_reducedConversationImportWorkOptions(undefined), {});
  assert.deepStrictEqual(_reducedConversationImportWorkOptions(-1), {});
});

test('under breach pressure, shrinks the batch monotonically as pressure grows', () => {
  const at1 = _reducedConversationImportWorkOptions(1);
  const at3 = _reducedConversationImportWorkOptions(3);
  const at7 = _reducedConversationImportWorkOptions(7);
  assert.ok(at1.transcriptRowsBackfillLimit < 100, 'already smaller than the env default at the first breach');
  assert.ok(at3.transcriptRowsBackfillLimit <= at1.transcriptRowsBackfillLimit, 'shrinks further as pressure grows');
  assert.ok(at7.transcriptRowsBackfillLimit <= at3.transcriptRowsBackfillLimit);
  assert.ok(at1.maxFilesPerRun <= 2 && at1.maxFilesPerRun >= 1);
});

test('never shrinks below the floor (never zero files/rows, which would starve the job)', () => {
  for (const n of [1, 2, 5, 8, 20, 1000]) {
    const opts = _reducedConversationImportWorkOptions(n);
    assert.ok(opts.transcriptRowsBackfillLimit >= 10, `backfill limit floor at n=${n}`);
    assert.ok(opts.maxFilesPerRun >= 1, `files-per-run floor at n=${n}`);
  }
});
