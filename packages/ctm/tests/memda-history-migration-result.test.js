'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_NODE_TIMEOUT_MS,
  MIGRATION_CONTRACT_ERROR_CODE,
  MIGRATION_DISPOSITIONS,
  boundedTimerDelay,
  byteOffsetCaughtUp,
  migrationResultContractErrorCode,
  resolveMigrationDisposition,
} = require('../lib/memda-history-migration-result');

// Table-driven replacement for the old pinning assertions. This is an
// INTENTIONAL assertion flip, not a drive-by rewrite — the OLD pinning of {append,hasMore:false}
// and {checkpoint_reset,hasMore:true,bytesRead:0} to `migration_result_contract_violation` was
// wrong: both are legitimate legacy shapes the real producer (memda-history-migrator-v2.js) emits,
// and treating them as violations sent every caught-up session into an unbounded retry_at loop
// instead of `complete`/`continue_now`. Every case below documents the CORRECT verdict, not the
// old (buggy) one.
const MATRIX = [
  { name: 'append + hasMore:true is legacy continue evidence',
    result: { action: 'append', hasMore: true },
    violation: false, disposition: MIGRATION_DISPOSITIONS.continueNow },
  { name: 'append + hasMore:false is legacy complete (was wrongly a violation)',
    result: { action: 'append', hasMore: false },
    violation: false, disposition: MIGRATION_DISPOSITIONS.complete },
  { name: 'stage + hasMore:false is legacy complete',
    result: { action: 'stage', hasMore: false },
    violation: false, disposition: MIGRATION_DISPOSITIONS.complete },
  { name: 'checkpoint_reset + hasMore:true + bytesRead:0 is continue evidence by membership alone (was wrongly a violation)',
    result: { action: 'checkpoint_reset', hasMore: true, bytesRead: 0 },
    violation: false, disposition: MIGRATION_DISPOSITIONS.continueNow },
  { name: 'noop + hasMore:false is legacy complete',
    result: { action: 'noop', hasMore: false },
    violation: false, disposition: MIGRATION_DISPOSITIONS.complete },
  { name: 'noop + hasMore:true + bytesRead>0 is continue evidence',
    result: { action: 'noop', hasMore: true, bytesRead: 1 },
    violation: false, disposition: MIGRATION_DISPOSITIONS.continueNow },
  { name: 'activate + hasMore:false is legacy complete',
    result: { action: 'activate', hasMore: false },
    violation: false, disposition: MIGRATION_DISPOSITIONS.complete },
  { name: 'source_changed + hasMore:true is legacy continue evidence',
    result: { action: 'source_changed', hasMore: true },
    violation: false, disposition: MIGRATION_DISPOSITIONS.continueNow },
  { name: 'source_grew + hasMore:true is legacy continue evidence',
    result: { action: 'source_grew', hasMore: true },
    violation: false, disposition: MIGRATION_DISPOSITIONS.continueNow },
  { name: 'stuck + hasMore:true is legacy wait',
    result: { action: 'stuck', hasMore: true },
    violation: false, disposition: MIGRATION_DISPOSITIONS.waitForSourceChange },
  { name: 'wait_for_source_change + hasMore:true + retryAtMs:null is legacy wait',
    result: { action: 'wait_for_source_change', hasMore: true, retryAtMs: null },
    violation: false, disposition: MIGRATION_DISPOSITIONS.waitForSourceChange },
  { name: 'retry_backoff + hasMore:true + finite retryAtMs is legacy retry_at',
    result: { action: 'retry_backoff', hasMore: true, retryAtMs: 5000 },
    violation: false, disposition: MIGRATION_DISPOSITIONS.retryAt },
  { name: 'retry_scheduled + hasMore:true + finite retryAtMs is legacy retry_at',
    result: { action: 'retry_scheduled', hasMore: true, retryAtMs: 5000 },
    violation: false, disposition: MIGRATION_DISPOSITIONS.retryAt },
  { name: 'failed_permanent + hasMore:true is legacy failed_permanent',
    result: { action: 'failed_permanent', hasMore: true },
    violation: false, disposition: MIGRATION_DISPOSITIONS.failedPermanent },
  { name: 'explicit retry_at with retryAtMs:null is self-invalidating and stays a violation',
    result: { disposition: 'retry_at', action: 'retry_backoff', hasMore: true, retryAtMs: null },
    violation: true, disposition: MIGRATION_DISPOSITIONS.retryAt },
  { name: 'non-boolean hasMore is a violation',
    result: { action: 'append', hasMore: 'yes' },
    violation: true, disposition: MIGRATION_DISPOSITIONS.retryAt },
  { name: 'missing hasMore is a violation',
    result: { action: 'append' },
    violation: true, disposition: MIGRATION_DISPOSITIONS.retryAt },
  { name: 'violation at byteOffset===sourceSize resolves to wait_for_source_change, never an infinite hot re-poll',
    result: { action: 'unknown_producer_shape', hasMore: true, byteOffset: 4194304, sourceSize: 4194304 },
    violation: true, disposition: MIGRATION_DISPOSITIONS.waitForSourceChange },
  { name: 'violation at byteOffset<sourceSize keeps retry_at (real work remains)',
    result: { action: 'unknown_producer_shape', hasMore: true, byteOffset: 100, sourceSize: 4194304 },
    violation: true, disposition: MIGRATION_DISPOSITIONS.retryAt },
];

test('migration result contract v2: verdict and resolved disposition matrix', () => {
  for (const { name, result, violation, disposition } of MATRIX) {
    const errorCode = migrationResultContractErrorCode(result);
    assert.equal(!!errorCode, violation, `${name}: expected violation=${violation}, got errorCode=${JSON.stringify(errorCode)}`);
    if (violation) assert.equal(errorCode, MIGRATION_CONTRACT_ERROR_CODE, name);
    assert.equal(resolveMigrationDisposition(result), disposition, name);
  }
});

test('byteOffsetCaughtUp is strict about safe-integer byteOffset/sourceSize', () => {
  assert.equal(byteOffsetCaughtUp({ byteOffset: 100, sourceSize: 100 }), true);
  assert.equal(byteOffsetCaughtUp({ byteOffset: 101, sourceSize: 100 }), true, 'past EOF still counts as caught up');
  assert.equal(byteOffsetCaughtUp({ byteOffset: 99, sourceSize: 100 }), false);
  assert.equal(byteOffsetCaughtUp({ byteOffset: null, sourceSize: 100 }), false);
  assert.equal(byteOffsetCaughtUp({}), false);
  assert.equal(byteOffsetCaughtUp(null), false);
  assert.equal(byteOffsetCaughtUp({ byte_offset: 100, source_size: 100 }), true,
    'snake_case spelling is also supported');
});

test('migration disposition: legacy producer shapes resolve without a contract violation', () => {
  // A fully caught-up session (its own byte_offset===source_size, action:'append',
  // hasMore:false). Must resolve to `complete` with NO contract violation and no retryAtMs.
  const caughtUpShape = {
    action: 'append', hasMore: false, byteOffset: 4194304, sourceSize: 4194304, retryAtMs: null,
  };
  assert.equal(migrationResultContractErrorCode(caughtUpShape), '', 'no violation on the caught-up shape');
  assert.equal(resolveMigrationDisposition(caughtUpShape), MIGRATION_DISPOSITIONS.complete);

  const invalidExplicit = { disposition: 'run_forever', action: 'stage', hasMore: true };
  assert.equal(resolveMigrationDisposition(invalidExplicit), MIGRATION_DISPOSITIONS.retryAt);
  assert.equal(migrationResultContractErrorCode(invalidExplicit), MIGRATION_CONTRACT_ERROR_CODE);

  for (const result of [null, 'not-a-result', []]) {
    assert.equal(resolveMigrationDisposition(result), MIGRATION_DISPOSITIONS.retryAt,
      `malformed result must fail safe: ${JSON.stringify(result)}`);
    assert.equal(migrationResultContractErrorCode(result), MIGRATION_CONTRACT_ERROR_CODE);
  }
  assert.equal(resolveMigrationDisposition({}), MIGRATION_DISPOSITIONS.retryAt,
    'an empty object has no byteOffset/sourceSize evidence, so it fails safe to retry_at, not wait');

  assert.equal(resolveMigrationDisposition({ action: 'noop', hasMore: true, bytesRead: 0 }),
    MIGRATION_DISPOSITIONS.retryAt, 'arbitrary no-progress noop debt must still defer');
});

test('bounded timer delays never exceed the Node timeout limit', () => {
  assert.equal(boundedTimerDelay(-1), 0);
  assert.equal(boundedTimerDelay(Number.NaN), 0);
  assert.equal(boundedTimerDelay(1234.9), 1234);
  assert.equal(boundedTimerDelay(Number.MAX_SAFE_INTEGER), MAX_NODE_TIMEOUT_MS);
  assert.equal(
    boundedTimerDelay(Number.POSITIVE_INFINITY),
    MAX_NODE_TIMEOUT_MS,
    'positive infinity must not become a zero-delay hot loop',
  );
});

// The superseded-source skip and the generic import_step_stuck halt obey the contract.
test('supersededResult() satisfies the contract and resolves to wait_for_source_change', () => {
  const { supersededResult } = require('../lib/memda-import-source-authority');
  const result = supersededResult();
  assert.equal(migrationResultContractErrorCode(result), '');
  assert.equal(resolveMigrationDisposition(result), MIGRATION_DISPOSITIONS.waitForSourceChange);
  assert.equal(result.retryAtMs, null);
});

test('an import_step_stuck result is a valid wait_for_source_change, with or without an explicit disposition', () => {
  const stuck = { action: 'stuck', errorCode: 'import_step_stuck', hasMore: true, retryAtMs: null };
  assert.equal(migrationResultContractErrorCode(stuck), '');
  assert.equal(migrationResultContractErrorCode({ ...stuck, disposition: 'wait_for_source_change' }), '');
  assert.equal(resolveMigrationDisposition({ ...stuck, disposition: 'wait_for_source_change' }),
    MIGRATION_DISPOSITIONS.waitForSourceChange);
});
