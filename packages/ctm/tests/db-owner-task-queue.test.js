'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { DbOwnerTaskQueue } = require('../lib/db-owner-task-queue');

// Drain a queue to a flat array of task ids in service order.
function drain(q) {
  const out = [];
  for (let t = q.next(); t; t = q.next()) out.push(t.id);
  return out;
}

describe('DbOwnerTaskQueue', () => {
  test('urgent runs before high and low while preserving lane FIFO', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ id: 'L1' }, 'low');
    q.push({ id: 'H1' }, 'high');
    q.push({ id: 'U1' }, 'urgent');
    q.push({ id: 'U2' }, 'urgent');
    q.push({ id: 'H2' }, 'high');
    assert.deepEqual(drain(q), ['U1', 'U2', 'H1', 'H2', 'L1']);
  });

  test('urgent is exempt from the low-lane quota', () => {
    const q = new DbOwnerTaskQueue({ lowLaneQuota: 1 });
    q.push({ id: 'L1' }, 'low');
    q.push({ id: 'H1' }, 'high');
    assert.equal(q.next().id, 'H1');
    q.push({ id: 'U1' }, 'urgent');
    assert.equal(q.next().id, 'U1', 'quota must not force low ahead of urgent');
    assert.equal(q.next().id, 'L1');
  });

  test('urgent runs next with fifty interactive imports already queued', () => {
    const q = new DbOwnerTaskQueue({ highLaneLimit: 64 });
    for (let i = 0; i < 50; i += 1) {
      assert.equal(q.push({ id: `import-${i}`, op: 'importConversationSources' }, 'high').accepted, true);
    }
    assert.equal(q.push({ id: 'urgent-save', op: 'saveImage' }, 'urgent').accepted, true);
    assert.equal(q.next().id, 'urgent-save');
    assert.equal(q.pendingHigh(), 50);
  });

  test('urgent lane is independently bounded and observable', () => {
    const q = new DbOwnerTaskQueue({ urgentLaneLimit: 1 });
    assert.equal(q.push({ id: 'U1' }, 'urgent').accepted, true);
    assert.deepEqual(q.push({ id: 'U2' }, 'urgent'), {
      accepted: false, code: 'QUEUE_FULL', lane: 'urgent', evicted: [],
    });
    assert.equal(q.pendingUrgent(), 1);
    assert.deepEqual(q.depths(), { urgent: 1, high: 0, low: 0, total: 1 });
    assert.deepEqual(q.capacities(), { urgent: 1, high: 256, low: 512 });
  });

  test('urgent escape hatch serves high, never low, after a sustained burst', () => {
    const q = new DbOwnerTaskQueue({ urgentLaneQuota: 2 });
    q.push({ id: 'L1' }, 'low');
    q.push({ id: 'H1' }, 'high');
    q.push({ id: 'U1' }, 'urgent');
    q.push({ id: 'U2' }, 'urgent');
    q.push({ id: 'U3' }, 'urgent');
    assert.deepEqual([q.next().id, q.next().id, q.next().id, q.next().id], ['U1', 'U2', 'H1', 'U3']);
  });

  test('all-high preserves strict FIFO', () => {
    const q = new DbOwnerTaskQueue();
    ['a', 'b', 'c', 'd'].forEach((id) => q.push({ id }, 'high'));
    assert.deepEqual(drain(q), ['a', 'b', 'c', 'd']);
  });

  test('default priority (undefined) is treated as high', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ id: 'a' });
    q.push({ id: 'b' });
    assert.equal(q.pendingHigh(), 2);
    assert.equal(q.pendingLow(), 0);
    assert.deepEqual(drain(q), ['a', 'b']);
  });

  test('high always drains before pending low (until quota)', () => {
    const q = new DbOwnerTaskQueue({ lowLaneQuota: 8 });
    q.push({ id: 'L1' }, 'low');
    q.push({ id: 'H1' }, 'high');
    q.push({ id: 'H2' }, 'high');
    q.push({ id: 'H3' }, 'high');
    // 3 highs < quota 8 → all highs first, then the low
    assert.deepEqual(drain(q), ['H1', 'H2', 'H3', 'L1']);
  });

  test('FIFO preserved within each lane', () => {
    const q = new DbOwnerTaskQueue({ lowLaneQuota: 100 });
    q.push({ id: 'L1' }, 'low');
    q.push({ id: 'H1' }, 'high');
    q.push({ id: 'L2' }, 'low');
    q.push({ id: 'H2' }, 'high');
    // highs first (quota high), in insertion order; then lows in insertion order
    assert.deepEqual(drain(q), ['H1', 'H2', 'L1', 'L2']);
  });

  test('starvation avoidance: a low is serviced after `quota` consecutive highs', () => {
    const q = new DbOwnerTaskQueue({ lowLaneQuota: 2 });
    q.push({ id: 'L1' }, 'low');
    // a steady high stream that always has work pending
    const served = [];
    let h = 0;
    for (let i = 0; i < 6; i += 1) {
      q.push({ id: `H${h++}` }, 'high'); // keep high lane non-empty
      const t = q.next();
      if (t) served.push(t.id);
    }
    // quota 2 → after 2 highs, the pending low jumps in
    assert.ok(served.includes('L1'), `low must be serviced under sustained high load: ${served}`);
    const lowAt = served.indexOf('L1');
    assert.ok(lowAt <= 2, `low should appear by index 2 (quota=2), got ${lowAt} in ${served}`);
  });

  test('only-low drains in FIFO and resets streak', () => {
    const q = new DbOwnerTaskQueue({ lowLaneQuota: 1 });
    q.push({ id: 'L1' }, 'low');
    q.push({ id: 'L2' }, 'low');
    assert.deepEqual(drain(q), ['L1', 'L2']);
  });

  test('flag disabled → single merged FIFO regardless of priority (byte-identical legacy)', () => {
    const q = new DbOwnerTaskQueue({ priorityEnabled: false });
    q.push({ id: 'a' }, 'low');
    q.push({ id: 'b' }, 'high');
    q.push({ id: 'c' }, 'low');
    q.push({ id: 'd' }, 'high');
    assert.equal(q.pendingLow(), 0, 'low lane unused when disabled');
    assert.deepEqual(drain(q), ['a', 'b', 'c', 'd'], 'pure insertion-order FIFO');
  });

  test('pending counters and clear()', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ id: 'H1' }, 'high');
    q.push({ id: 'L1' }, 'low');
    q.push({ id: 'L2' }, 'low');
    assert.equal(q.pending(), 3);
    assert.equal(q.pendingHigh(), 1);
    assert.equal(q.pendingLow(), 2);
    q.clear();
    assert.equal(q.pending(), 0);
    assert.equal(q.next(), null);
  });

  test('next() returns null on empty', () => {
    const q = new DbOwnerTaskQueue();
    assert.equal(q.next(), null);
  });

  test('remove() cancels a queued request in either lane', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ requestId: 1, id: 'H1' }, 'high');
    q.push({ requestId: 2, id: 'L1' }, 'low');
    q.push({ requestId: 3, id: 'H2' }, 'high');

    assert.equal(q.remove(1).id, 'H1');
    assert.equal(q.remove(2).id, 'L1');
    assert.equal(q.remove(99), null);
    assert.equal(q.pending(), 1);
    assert.deepEqual(drain(q), ['H2']);
  });

  test('next() discards requests whose client deadline elapsed in the queue', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ requestId: 1, id: 'expired-high', expiresAt: 999 }, 'high');
    q.push({ requestId: 2, id: 'live-low', expiresAt: 1001 }, 'low');

    const expired = [];
    assert.equal(q.next(1000, task => expired.push(task.id)).id, 'live-low');
    assert.deepEqual(expired, ['expired-high']);
    assert.equal(q.pending(), 0);
  });

  test('removeCoalesceKey removes older work across both lanes', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ id: 'old-high', coalesceKey: 'session:s1' }, 'high');
    q.push({ id: 'unrelated', coalesceKey: 'session:s2' }, 'high');
    q.push({ id: 'old-low', coalesceKey: 'session:s1' }, 'low');

    assert.deepEqual(q.removeCoalesceKey('session:s1').map((task) => task.id), ['old-high', 'old-low']);
    assert.deepEqual(drain(q), ['unrelated']);
  });

  test('bounds each lane and reports typed QUEUE_FULL admission results', () => {
    const q = new DbOwnerTaskQueue({ highLaneLimit: 1, lowLaneLimit: 1 });
    assert.equal(q.push({ id: 'H1' }, 'high').accepted, true);
    assert.deepEqual(q.push({ id: 'H2' }, 'high'), {
      accepted: false, code: 'QUEUE_FULL', lane: 'high', evicted: [],
    });
    assert.equal(q.push({ id: 'L1' }, 'low').accepted, true);
    assert.deepEqual(q.push({ id: 'L2' }, 'low'), {
      accepted: false, code: 'QUEUE_FULL', lane: 'low', evicted: [],
    });
    assert.deepEqual(q.depths(), { urgent: 0, high: 1, low: 1, total: 2 });
  });

  test('reports lane capacities for producer admission gates', () => {
    const queue = new DbOwnerTaskQueue({ highLaneLimit: 7, lowLaneLimit: 11 });
    assert.deepEqual(queue.capacities(), { urgent: 64, high: 7, low: 11 });
  });

  test('a full high lane evicts expired work before rejecting a live request', () => {
    const q = new DbOwnerTaskQueue({ highLaneLimit: 1 });
    q.push({ id: 'expired', expiresAt: 100 }, 'high');
    const result = q.push({ id: 'live' }, 'high', 101);
    assert.equal(result.accepted, true);
    assert.deepEqual(result.evicted.map((task) => task.id), ['expired']);
    assert.deepEqual(drain(q), ['live']);
  });

  test('R3-B3 a full low lane evicts expired work before rejecting a live request', () => {
    const q = new DbOwnerTaskQueue({ lowLaneLimit: 1 });
    q.push({ id: 'expired-low', expiresAt: 100 }, 'low');
    const result = q.push({ id: 'live-low' }, 'low', 101);
    assert.equal(result.accepted, true);
    assert.deepEqual(result.evicted.map((task) => task.id), ['expired-low']);
    assert.deepEqual(drain(q), ['live-low']);
  });

  test('R3-B4 reports the oldest urgent/high sojourn without counting low work', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ id: 'L1', enqueuedAt: 900 }, 'low');
    q.push({ id: 'H1', enqueuedAt: 950 }, 'high');
    q.push({ id: 'U1', enqueuedAt: 975 }, 'urgent');
    assert.equal(q.oldestInteractiveSojournMs(1000), 50);
  });

  test('R3-B4 requeues parked bulk work at the front of its lane', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ id: 'L1' }, 'low');
    q.push({ id: 'L2' }, 'low');
    const first = q.next();
    q.requeueFront(first, 'low');
    assert.equal(q.next().id, 'L1');
  });

  test('R3-B4 deferred bulk work cannot head-of-line block ready interactive work', () => {
    const q = new DbOwnerTaskQueue();
    q.push({ id: 'bulk', enqueuedAt: 900, notBefore: 1200, admissionDeferred: true }, 'high');
    q.push({ id: 'interactive', enqueuedAt: 950 }, 'high');
    assert.equal(q.oldestInteractiveSojournMs(1000), 50);
    assert.equal(q.next(1000).id, 'interactive');
    assert.equal(q.next(1000), null);
    assert.equal(q.next(1200).id, 'bulk');
  });
});
