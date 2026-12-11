'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const StateSyncClient = require('../public/js/state-sync-client');

test('forced-ready tuple expires after ten seconds', () => {
  assert.equal(StateSyncClient.forcedReadyTupleActive({
    tupleMatches: true,
    forcedAt: 1000,
    now: 10_999,
  }), true);
  assert.equal(StateSyncClient.forcedReadyTupleActive({
    tupleMatches: true,
    forcedAt: 1000,
    now: 11_001,
  }), false);
});
