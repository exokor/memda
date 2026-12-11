'use strict';

// Tests the FIFO hand-off semaphore used to cap concurrent restore-time scrollback
// loads (P3). The cap is what stops the boot storm: it keeps the serial db-owner
// worker queue shallow so small prepareScrollbackForSession ops don't time out into
// a synchronous main-thread fallback. Correctness here = the cap is never exceeded,
// every waiter eventually runs, and order is FIFO.

const { test } = require('node:test');
const assert = require('node:assert');
const { createSemaphore } = require('../lib/async-semaphore');

const tick = () => new Promise((r) => setImmediate(r));

test('never exceeds the concurrency limit under a burst', async () => {
  const sem = createSemaphore(2);
  let active = 0;
  let peak = 0;
  const order = [];

  async function task(i, work) {
    await sem.acquire();
    active++;
    peak = Math.max(peak, active);
    order.push(i);
    try {
      await work;
    } finally {
      active--;
      sem.release();
    }
  }

  // 6 tasks, gated by manual resolvers so we control completion order.
  const resolvers = [];
  const works = Array.from({ length: 6 }, () => new Promise((res) => resolvers.push(res)));
  const runs = works.map((w, i) => task(i, w));

  await tick();
  assert.strictEqual(peak, 2, 'only 2 may run before any completes');
  assert.deepStrictEqual(order, [0, 1], 'first two acquired in order');

  // Finish task 0 → task 2 should start (FIFO).
  resolvers[0]();
  await tick();
  assert.deepStrictEqual(order, [0, 1, 2], 'release hands the slot to the next waiter in FIFO order');
  assert.ok(peak <= 2, 'cap still respected after hand-off');

  // Drain the rest.
  resolvers.forEach((r) => r());
  await Promise.all(runs);
  assert.strictEqual(active, 0, 'all slots released');
  assert.strictEqual(sem.active, 0);
  assert.strictEqual(sem.pending, 0);
  assert.deepStrictEqual(order, [0, 1, 2, 3, 4, 5], 'all six ran exactly once, FIFO');
  assert.ok(peak <= 2, 'peak concurrency never exceeded the cap');
});

test('limit of 1 fully serializes', async () => {
  const sem = createSemaphore(1);
  let active = 0;
  let peak = 0;
  const resolvers = [];
  const works = Array.from({ length: 4 }, () => new Promise((res) => resolvers.push(res)));
  const runs = works.map((w) => (async () => {
    await sem.acquire();
    active++; peak = Math.max(peak, active);
    try { await w; } finally { active--; sem.release(); }
  })());
  await tick();
  assert.strictEqual(peak, 1);
  resolvers.forEach((r) => r());
  await Promise.all(runs);
  assert.strictEqual(peak, 1, 'limit=1 means strictly one at a time');
  assert.strictEqual(sem.active, 0);
});

test('coerces bad limits to at least 1', () => {
  assert.strictEqual(createSemaphore(0).limit, 1);
  assert.strictEqual(createSemaphore(-5).limit, 1);
  assert.strictEqual(createSemaphore(undefined).limit, 1);
  assert.strictEqual(createSemaphore(3).limit, 3);
});
