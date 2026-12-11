'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLanePriorityQueue } = require('../lib/lane-priority-queue');

test('a single lane behaves as plain FIFO', () => {
  const q = createLanePriorityQueue();
  q.push('interactive', 'a');
  q.push('interactive', 'b');
  q.push('interactive', 'c');
  assert.equal(q.pop(), 'a');
  assert.equal(q.pop(), 'b');
  assert.equal(q.pop(), 'c');
  assert.equal(q.pop(), undefined);
});

test('interactive always drains ahead of background regardless of arrival order', () => {
  const q = createLanePriorityQueue();
  q.push('background', 'bg-1');
  q.push('background', 'bg-2');
  q.push('interactive', 'fg-1');
  q.push('background', 'bg-3');
  q.push('interactive', 'fg-2');
  assert.equal(q.pop(), 'fg-1');
  assert.equal(q.pop(), 'fg-2');
  assert.equal(q.pop(), 'bg-1');
  assert.equal(q.pop(), 'bg-2');
  assert.equal(q.pop(), 'bg-3');
});

test('arrival order is preserved within a lane', () => {
  const q = createLanePriorityQueue();
  for (const item of ['x', 'y', 'z']) q.push('background', item);
  assert.deepEqual([q.pop(), q.pop(), q.pop()], ['x', 'y', 'z']);
});

test('an unrecognized lane falls back to the lowest-priority lane instead of throwing', () => {
  const q = createLanePriorityQueue();
  q.push('interactive', 'fg');
  q.push('some-typo-lane', 'stray');
  assert.equal(q.pop(), 'fg');
  assert.equal(q.pop(), 'stray');
});

test('size()/isEmpty() report across all lanes; size(lane) reports one lane', () => {
  const q = createLanePriorityQueue();
  assert.equal(q.isEmpty(), true);
  q.push('interactive', 1);
  q.push('background', 2);
  q.push('background', 3);
  assert.equal(q.size(), 3);
  assert.equal(q.size('interactive'), 1);
  assert.equal(q.size('background'), 2);
  assert.equal(q.isEmpty(), false);
});

test('peek() returns the next item without removing it', () => {
  const q = createLanePriorityQueue();
  q.push('background', 'bg');
  assert.equal(q.peek(), 'bg');
  assert.equal(q.size(), 1);
  q.push('interactive', 'fg');
  assert.equal(q.peek(), 'fg', 'peek must reflect lane priority too');
});

test('custom lane ordering is honored (caller-defined priority list)', () => {
  const q = createLanePriorityQueue({ lanes: ['high', 'mid', 'low'] });
  q.push('low', 'l');
  q.push('mid', 'm');
  q.push('high', 'h');
  assert.deepEqual([q.pop(), q.pop(), q.pop()], ['h', 'm', 'l']);
});
