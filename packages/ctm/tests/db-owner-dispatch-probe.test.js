'use strict';

// workers/db-owner-worker.js's _pump() must NAME the inversion when it dispatches a `low`
// task while the work signal reports more interactive/urgent requests pending than the
// queue's own ready high/urgent lanes hold — that is the dispatcher starving urgent work
// behind background work.
//
// The decision and its 10 s emit window live in lib/db-owner-dispatch-probe.js because _pump()
// itself is not unit-testable without spawning the worker thread. Read-only — this probe never
// reorders dispatch.

const test = require('node:test');
const assert = require('node:assert/strict');

const { DbOwnerTaskQueue } = require('../lib/db-owner-task-queue');
const { createLowOverSignalledProbe } = require('../lib/db-owner-dispatch-probe');

// A queue holding exactly one low task and no high/urgent task: the state _pump() sees when
// it has just dequeued the low task and is about to run it.
function queueHoldingOneLowTask() {
  const queue = new DbOwnerTaskQueue({});
  const accepted = queue.push({ requestId: 1, op: 'runDbMutation', payload: {}, priority: 'low' }, 'low');
  assert.equal(accepted.accepted, true, 'the low task must be accepted into the low lane');
  return queue;
}

function collector() {
  const lines = [];
  const probe = createLowOverSignalledProbe({ log: (line) => lines.push(line) });
  return { probe, lines };
}

test('one low task queued while one interactive request is pending logs exactly one line', () => {
  const queue = queueHoldingOneLowTask();
  assert.equal(queue.pendingHigh(), 0, 'the queue holds zero high tasks');
  assert.equal(queue.pendingUrgent(), 0, 'the queue holds zero urgent tasks');
  assert.equal(queue.pendingLow(), 1);

  const { probe, lines } = collector();
  const line = probe({
    op: 'runDbMutation',
    snapshot: { urgentPending: 0, interactivePending: 1 },
    queuedUrgent: queue.pendingUrgent(),
    queuedHigh: queue.pendingHigh(),
    at: 1000,
  });

  assert.equal(lines.length, 1, 'exactly one low-over-signalled line');
  assert.equal(line, lines[0]);
  assert.match(line,
    /^\[db-owner-dispatch\] low-over-signalled op=runDbMutation signalledHigh=1 signalledUrgent=0 queuedHigh=0 queuedUrgent=0 suppressed=0$/);
});

test('a second dispatch inside the 10 s window logs nothing and is counted on the next line', () => {
  const queue = queueHoldingOneLowTask();
  const { probe, lines } = collector();
  const observe = (at) => probe({
    op: 'runDbMutation',
    snapshot: { urgentPending: 0, interactivePending: 1 },
    queuedUrgent: queue.pendingUrgent(),
    queuedHigh: queue.pendingHigh(),
    at,
  });

  assert.match(observe(1000), /suppressed=0$/);
  assert.equal(observe(2000), null, 'inside the window: no line');
  assert.equal(observe(10000), null, 'inside the window: no line');
  assert.equal(lines.length, 1);
  assert.match(observe(11000), /suppressed=2$/, 'the next emitted line reports the two suppressed probes');
  assert.equal(lines.length, 2);
  assert.equal(observe(12000), null, 'the window restarts at the emitted line');
  assert.match(observe(21000), /suppressed=1$/, 'the counter resets after it is reported');
});

test('no line when the signalled total does not exceed the ready lanes', () => {
  const queue = queueHoldingOneLowTask();
  const { probe, lines } = collector();
  // One interactive pending, but the queue's own high lane already holds one: not an inversion.
  assert.equal(probe({
    op: 'runDbMutation',
    snapshot: { urgentPending: 0, interactivePending: 1 },
    queuedUrgent: 0,
    queuedHigh: 1,
    at: 1000,
  }), null);
  // No work signal at all (a test/older client spawned the worker without a buffer).
  assert.equal(probe({ op: 'runDbMutation', snapshot: null, at: 2000 }), null);
  // Urgent counts on either side: 1 signalled urgent vs 1 queued urgent is not an inversion.
  assert.equal(probe({
    op: 'runDbMutation',
    snapshot: { urgentPending: 1, interactivePending: 0 },
    queuedUrgent: 1,
    queuedHigh: 0,
    at: 3000,
  }), null);
  assert.deepEqual(lines, []);
});

test('the per-window rate limit is per probe instance, so a fresh worker starts clean', () => {
  const queue = queueHoldingOneLowTask();
  const first = collector();
  const second = collector();
  const args = {
    op: 'runDbMutation',
    snapshot: { urgentPending: 0, interactivePending: 1 },
    queuedUrgent: queue.pendingUrgent(),
    queuedHigh: queue.pendingHigh(),
    at: 1000,
  };
  assert.match(first.probe(args), /suppressed=0$/);
  assert.match(second.probe(args), /suppressed=0$/, 'a new probe has its own window');
});
