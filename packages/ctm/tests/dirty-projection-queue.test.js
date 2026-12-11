'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDirtyProjectionQueue } = require('../lib/dirty-projection-queue');

test('initial and periodic reconciliation publish every current id', () => {
  let now = 1000;
  const queue = createDirtyProjectionQueue({
    fullReconcileMs: 60_000,
    now: () => now,
  });
  const ids = Array.from({ length: 100 }, (_, i) => `s-${i}`);

  assert.deepEqual(queue.take(ids), ids);
  assert.deepEqual(queue.take(ids), [], 'idle tick is O(0) after the initial generation');

  now += 60_000;
  assert.deepEqual(queue.take(ids), ids, 'bounded full reconcile guarantees convergence');
});

test('one dirty session produces one projection and removal is forgotten', () => {
  const queue = createDirtyProjectionQueue({ now: () => 1000 });
  queue.take(['a', 'b', 'c']);
  queue.mark('b');
  queue.mark('b');
  queue.mark('gone');

  assert.deepEqual(queue.take(['a', 'b', 'c']), ['b']);
  assert.equal(queue.status().dirtyCount, 0);
});

test('failed work can be requeued without certifying progress', () => {
  const queue = createDirtyProjectionQueue({ now: () => 1000 });
  queue.take(['a']);
  queue.mark('a');
  const selected = queue.take(['a']);
  queue.requeue(selected);
  assert.deepEqual(queue.take(['a']), ['a']);
});

test('idle take does not invoke the all-session supplier', () => {
  const queue = createDirtyProjectionQueue({ now: () => 1000 });
  let allCalls = 0;
  const provider = {
    all: () => { allCalls += 1; return ['a', 'b']; },
    has: (id) => id === 'a' || id === 'b',
  };
  queue.takeBatch(provider);
  assert.equal(allCalls, 1);
  assert.deepEqual(queue.takeBatch(provider).ids, []);
  assert.equal(allCalls, 1, 'idle tick is independent of session count');
});
