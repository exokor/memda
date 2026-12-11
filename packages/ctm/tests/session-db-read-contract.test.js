const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyDbConversationFreshness,
  freshnessResponseFields,
} = require('../lib/session-db-read-contract');

test('classifyDbConversationFreshness treats caught-up rows as fresh', () => {
  const freshness = classifyDbConversationFreshness({
    hasRows: true,
    rowCount: 12,
    importedSize: 220_000,
    expectedSize: 220_000,
  });
  assert.equal(freshness.fresh, true);
  assert.equal(freshness.state, 'fresh');
  assert.equal(freshnessResponseFields(freshness).cacheFresh, true);
});

test('classifyDbConversationFreshness treats sub-tolerance source lag as fresh within_tolerance', () => {
  const freshness = classifyDbConversationFreshness({
    hasRows: true,
    rowCount: 12,
    importedSize: 200_000,
    expectedSize: 220_000,
  });
  assert.equal(freshness.fresh, true);
  assert.equal(freshness.state, 'within_tolerance');
  assert.equal(freshness.lagBytes, 20_000);

  const fields = freshnessResponseFields(freshness);
  assert.equal(fields.cacheFresh, true);
  assert.equal(fields.stale, undefined);
  assert.equal(fields.partial, undefined);
  assert.equal(fields.freshness, 'within_tolerance');
});

test('classifyDbConversationFreshness honors an explicit zero-byte tolerance', () => {
  const freshness = classifyDbConversationFreshness({
    hasRows: true,
    rowCount: 12,
    importedSize: 999,
    expectedSize: 1000,
    toleranceBytes: 0,
  });
  assert.equal(freshness.fresh, false);
  assert.equal(freshness.state, 'catching_up');
});

test('classifyDbConversationFreshness marks rows stale when source file outruns DB watermark', () => {
  const freshness = classifyDbConversationFreshness({
    hasRows: true,
    rowCount: 12,
    importedSize: 200_000,
    expectedSize: 400_000,
  });
  assert.equal(freshness.fresh, false);
  assert.equal(freshness.state, 'catching_up');
  assert.equal(freshness.lagBytes, 200_000);

  const fields = freshnessResponseFields(freshness);
  assert.equal(fields.cacheFresh, false);
  assert.equal(fields.stale, true);
  assert.equal(fields.catchingUp, true);
  assert.equal(fields.freshness, 'catching_up');
});

test('classifyDbConversationFreshness does not claim freshness when rows are absent', () => {
  const freshness = classifyDbConversationFreshness({
    hasRows: false,
    rowCount: 0,
    importedSize: 0,
    expectedSize: 120_000,
  });
  assert.equal(freshness.fresh, false);
  assert.equal(freshness.state, 'missing_rows');
  assert.equal(freshness.lagBytes, 120_000);
});

test('freshnessResponseFields marks stale DB pages as partial catch-up responses', () => {
  const fields = freshnessResponseFields({
    fresh: false,
    state: 'db_cache_miss',
    importedSize: 0,
    expectedSize: 64_000,
    lagBytes: 64_000,
  });
  assert.deepEqual(fields, {
    cacheFresh: false,
    freshness: 'db_cache_miss',
    stale: true,
    partial: true,
    catchingUp: true,
    dbImportedBytes: 0,
    dbExpectedBytes: 64_000,
    dbLagBytes: 64_000,
    settled: false,
    readiness: { reason: 'cache_miss', rowCount: -1, importLagBytes: 64_000 },
  });
});

test('freshnessResponseFields derives settled fail-closed across readiness inputs', () => {
  const cases = [
    [{}, {}, false, 'unknown'],
    [{ fresh: true }, {}, true, 'complete'],
    [{ fresh: false }, {}, false, 'rows_behind'],
    [{ fresh: true }, { extra: { stale: true } }, false, 'rows_behind'],
    [{ fresh: true }, { extra: { partial: true } }, false, 'partial_window'],
    [{ fresh: true }, { extra: { catchingUp: true } }, false, 'rows_behind'],
    [{ fresh: true }, { readiness: { reason: 'cache_miss', rowCount: 0 } }, false, 'cache_miss'],
    [{ fresh: true }, { readiness: { reason: 'source_unavailable', rowCount: -1 } }, false, 'source_unavailable'],
    [{ fresh: true }, { readiness: { reason: 'complete', rowCount: 8 } }, true, 'complete'],
    [{ fresh: false }, { settled: true, readiness: { reason: 'complete', rowCount: 8 } }, false, 'complete'],
    [{ fresh: true }, { settled: false }, false, 'complete'],
    [{ fresh: true, state: 'missing_rows', expectedSize: 10 }, {}, false, 'cache_miss'],
  ];
  for (const [freshness, opts, settled, reason] of cases) {
    const fields = freshnessResponseFields(freshness, opts);
    assert.equal(fields.settled, settled, JSON.stringify({ freshness, opts }));
    assert.equal(fields.readiness.reason, reason, JSON.stringify({ freshness, opts }));
    assert.equal(typeof fields.readiness.rowCount, 'number');
  }
});
