'use strict';
// The read-pool client's JSON.stringify size-estimate
// fallback counters. Unit tier: data in / counters out — no worker, no pool start, no spawn
// (constructing the client is enough for getStatus(); nothing is started).
const { test, describe } = require('node:test');
const assert = require('node:assert');

const { estimatePayloadBytes, estimateStats, createReadPoolClient } = require('../lib/read-pool-client');

// Inputs, captured BEFORE the counters landed:
//   'hello world'                                        -> 11
//   { a: 1, b: 'two', c: [1, 2, 3] }                     -> 86
//   [1, [2, [3, [4, 'abc']]], { a: { b: { c: 'zz' } } }] -> 136
//   the 25 000-object array below                        -> 922226 (= its JSON byte length)
const SMALL_OBJECT = { a: 1, b: 'two', c: [1, 2, 3] };
const NESTED_ARRAY = [1, [2, [3, [4, 'abc']]], { a: { b: { c: 'zz' } } }];
// More than the walk's 20 000-node cap, so this payload reaches the exactFallback branch.
const bigPayload = () => Array.from({ length: 25_000 }, (_, index) => ({ i: index, name: `x${index}`, v: index * 2 }));

describe('read-pool-client.estimatePayloadBytes return values', () => {
  test('a string, a small object and a nested array keep their base values', () => {
    assert.equal(estimatePayloadBytes('hello world'), 11);
    assert.equal(estimatePayloadBytes(SMALL_OBJECT), 86);
    assert.equal(estimatePayloadBytes(NESTED_ARRAY), 136);
    // An explicit stopAfter does not change any of these (the walk finishes under it).
    assert.equal(estimatePayloadBytes('hello world', 1024), 11);
    assert.equal(estimatePayloadBytes(SMALL_OBJECT, 1024), 86);
    assert.equal(estimatePayloadBytes(NESTED_ARRAY, 1024), 136);
  });

  test('the 25 000-node payload keeps its base value (the exact JSON byte length)', () => {
    const payload = bigPayload();
    const jsonBytes = Buffer.byteLength(JSON.stringify(payload));
    assert.equal(jsonBytes, 922226, 'the recorded base value for this payload shape');
    assert.equal(estimatePayloadBytes(payload), 922226);
    assert.equal(estimatePayloadBytes(payload, 1024), 922226);
  });
});

describe('read-pool-client estimate counters', () => {
  test('a payload past the 20 000-node cap increments exactFallbackCalls by exactly one', () => {
    const payload = bigPayload();
    const jsonBytes = Buffer.byteLength(JSON.stringify(payload));
    const before = estimateStats();
    const returned = estimatePayloadBytes(payload);
    const after = estimateStats();
    assert.equal(after.exactFallbackCalls, before.exactFallbackCalls + 1);
    assert.ok(after.exactFallbackMaxBytes >= jsonBytes, `maxBytes ${after.exactFallbackMaxBytes} >= ${jsonBytes}`);
    assert.ok(after.exactFallbackMs >= before.exactFallbackMs, 'accumulated ms never decreases');
    assert.ok(after.exactFallbackMaxMs > 0, 'the timed call is recorded');
    assert.ok(after.exactFallbackMaxMs <= after.exactFallbackMs, 'the max is one of the accumulated calls');
    assert.equal(returned, jsonBytes);
  });

  test('a small payload leaves every counter untouched', () => {
    const before = estimateStats();
    estimatePayloadBytes(SMALL_OBJECT);
    estimatePayloadBytes('hello world');
    assert.deepEqual(estimateStats(), before);
  });

  test('estimateStats() hands out a copy, and getStatus() reports the same totals', () => {
    const mutated = estimateStats();
    mutated.exactFallbackCalls = 999;
    assert.notEqual(estimateStats().exactFallbackCalls, 999, 'the module state is not the caller’s object');
    const client = createReadPoolClient({ bulkProcessEnabled: false });
    assert.deepEqual(client.getStatus().estimate, estimateStats());
  });
});
