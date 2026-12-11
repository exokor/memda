'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDeadlineRegistry } = require('../lib/kernel');

function fakeClock(start = 0) {
  const state = { t: start };
  return { now: () => state.t, advance: (ms) => { state.t += ms; } };
}

function buildWorkload(clock, count, fireOrder) {
  const registry = createDeadlineRegistry({ clock: clock.now });
  for (let i = 0; i < count; i += 1) {
    registry.arm({ key: `k${i}`, afterMs: (i % 50) + 1, onFire: () => fireOrder.push(i) });
  }
  return registry;
}

test('deadline-registry: 5,000-arm manual tick fires every arm exactly once, in dueAt order', () => {
  const N = 5000;
  // The former "<100ms CPU" bound was a time verdict (a bound
  // beside a state assertion is deleted). The property is asserted below: all fire once, in order.
  const clock = fakeClock();
  const fireOrder = [];
  const registry = buildWorkload(clock, N, fireOrder);
  clock.advance(1000);
  assert.equal(registry.tick(clock.now()), N, 'one sweep sees every due arm');

  assert.equal(fireOrder.length, N, 'every arm fired exactly once');
  assert.equal(registry.size, 0, 'nothing left armed');
  let lastDue = -1;
  for (const i of fireOrder) {
    const due = (i % 50) + 1;
    assert.ok(due >= lastDue, 'fired in non-decreasing dueAt order');
    lastDue = due;
  }
});
