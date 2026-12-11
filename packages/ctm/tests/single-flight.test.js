'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSingleFlight } = require('../lib/single-flight');

test('single-flight joins concurrent callers onto one execution', async () => {
  const sf = createSingleFlight();
  let runs = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fn = async () => {
    runs += 1;
    await gate;
    return { ok: true };
  };

  const calls = Array.from({ length: 20 }, () => sf.run('op:session', fn));
  assert.equal(sf.inFlightCount(), 1);
  release();
  const results = await Promise.all(calls);

  assert.equal(runs, 1);
  assert.equal(results.length, 20);
  assert.ok(results.every(r => r === results[0]), 'all callers receive the same result object');
  assert.equal(sf.inFlightCount(), 0);
  assert.equal(sf.stats().joins, 19);
});

test('single-flight rejection propagates to all joiners and clears the slot', async () => {
  const sf = createSingleFlight();
  let runs = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fn = async () => {
    runs += 1;
    await gate;
    throw new Error('boom');
  };

  const a = sf.run('op:bad', fn);
  const b = sf.run('op:bad', fn);
  release();
  await assert.rejects(a, /boom/);
  await assert.rejects(b, /boom/);
  assert.equal(runs, 1);
  assert.equal(sf.inFlightCount(), 0);

  await assert.rejects(sf.run('op:bad', fn), /boom/);
  assert.equal(runs, 2, 'rejections are not cached as fresh results');
});

test('single-flight optional ttl absorbs short sequential bursts', async () => {
  let clock = 1000;
  const sf = createSingleFlight({ ttlMs: 250, now: () => clock });
  let runs = 0;

  const first = await sf.run('op:path', async () => {
    runs += 1;
    return ['a', 'b'];
  });
  const second = await sf.run('op:path', async () => {
    runs += 1;
    return ['c'];
  });
  assert.equal(runs, 1);
  assert.equal(second, first);

  clock += 251;
  const third = await sf.run('op:path', async () => {
    runs += 1;
    return ['fresh'];
  });
  assert.equal(runs, 2);
  assert.notEqual(third, first);
});

test('single-flight runSync uses the same short ttl cache', () => {
  let clock = 5000;
  const sf = createSingleFlight({ ttlMs: 100, now: () => clock });
  let runs = 0;
  const first = sf.runSync('sync:dir', () => {
    runs += 1;
    return ['one'];
  });
  const second = sf.runSync('sync:dir', () => {
    runs += 1;
    return ['two'];
  });
  assert.equal(runs, 1);
  assert.equal(second, first);
  clock += 101;
  assert.deepEqual(sf.runSync('sync:dir', () => {
    runs += 1;
    return ['three'];
  }), ['three']);
  assert.equal(runs, 2);
});
