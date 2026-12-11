'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { forEachAsyncSliced } = require('../lib/async-sliced-scan');

test('async sliced scans preserve order and yield after the wall-clock budget', async () => {
  let now = 0;
  let yields = 0;
  const seen = [];
  await forEachAsyncSliced([1, 2, 3, 4], async (value) => {
    seen.push(value);
    now += 6;
  }, {
    sliceMs: 10,
    now: () => now,
    yieldTick: async () => { yields += 1; },
  });
  assert.deepEqual(seen, [1, 2, 3, 4]);
  assert.equal(yields, 1);
});

test('async sliced scans stop before starting a new item when shouldStop turns true', async () => {
  const seen = [];
  await forEachAsyncSliced([1, 2, 3], async (value) => seen.push(value), {
    shouldStop: () => seen.length >= 1,
  });
  assert.deepEqual(seen, [1]);
});
