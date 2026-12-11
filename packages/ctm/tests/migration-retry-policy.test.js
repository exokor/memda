'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nextMigrationRetryBackoff } = require('../lib/migration-retry-policy');

test('owner-worker migration retry uses capped exponential backoff', () => {
  assert.equal(nextMigrationRetryBackoff(0), 5_000);
  assert.equal(nextMigrationRetryBackoff(5_000), 10_000);
  assert.equal(nextMigrationRetryBackoff(40_000), 60_000);
});
