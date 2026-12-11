'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectionLagFromCursor } = require('../lib/memda-projection-lag');

test('projection lag reports producer/consumer byte and time distance', () => {
  assert.deepEqual(projectionLagFromCursor({
    jsonlSize: 1_000,
    cursorOffset: 700,
    jsonlMtimeMs: Date.parse('2026-07-30T10:00:20.100Z'),
    rowMaxTimestamp: '2026-07-30T10:00:05.000Z',
  }), {
    expectedBytes: 1_000,
    committedBytes: 700,
    lagBytes: 300,
    lagMs: 15_100,
    lagSeconds: 16,
  });
});

test('projection time lag clears with the byte lag', () => {
  const lag = projectionLagFromCursor({
    jsonlSize: 1_000,
    cursorOffset: 1_000,
    jsonlMtimeMs: Date.parse('2026-07-30T10:00:20.000Z'),
    rowMaxTimestamp: '2026-07-30T10:00:05.000Z',
  });
  assert.equal(lag.lagBytes, 0);
  assert.equal(lag.lagSeconds, 0);
});
