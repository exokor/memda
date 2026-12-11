'use strict';

// The hub's IMMEDIATE SWEEP
// after a host resume.
//
//   A resume runs each sweep loop's tick ONCE, 3 000 ms later (fake timers); after `stop` a
//          resume runs nothing.
//
// Why the delay and not "tick now": the wake is followed by bin/box-forward.js's own recycle
// (it polls the LAN for up to 10 s before it chooses a path), and a tick fired AT the wake would
// probe, and cache, exactly the addresses that recycle is about to replace. The cadence is measured
// so "one tick 3 s after the wake" is the whole feature — the 15 s interval is untouched.
//
// The resume is delivered through the worker's injected `onResume` seam, and the timers are the
// runner's mock timers, so every case is CAUSAL (a resume in, one tick out 3 000 ms later) and never
// a measured duration. The detector that calls the seam in production
// is proved in tests/host-suspend-watch.test.js.
//
// @test-inputs: ../lib/hosted-sync-worker.js ../lib/host-suspend-watch.js ../lib/hosted-sync-worker/

const test = require('node:test');
const assert = require('node:assert/strict');

const { startHostedSyncWorker, RESUME_SWEEP_DELAY_MS } = require('../lib/hosted-sync-worker');

const BOX = 'box-1';
const PEER = 'ctm-box-a-3456';
const HOUR_MS = 60 * 60 * 1000;

/** The fail-closed population runtime is faked here, so the probe scope is explicit. */
function fakePopulation({ admitted = [BOX], bulk = [] } = {}) {
  return {
    admittedPeerIds: () => admitted.slice(),
    isAdmittedPeer: (id) => admitted.includes(String(id)),
    bulkReplicaPeerIds: () => bulk.slice(),
    isBulkReplicaPeer: (id) => bulk.includes(String(id)),
  };
}

/** The seam: a recording `onResume` the test fires by hand (production passes nothing), plus the
 *  worker's own sweep-completion witness `onSweep`. */
function resumeSeam() {
  const listeners = [];
  const unsubscribed = [];
  const sweepWaiters = [];
  let sweeps = 0;
  return {
    onResume(listener) {
      listeners.push(listener);
      return () => { unsubscribed.push(listener); };
    },
    fire() { for (const listener of [...listeners]) listener({ resumedAt: Date.now(), suspendedMs: 60000 }); },
    activeCount() { return listeners.filter((listener) => !unsubscribed.includes(listener)).length; },
    /** The worker calls this once per tick that RETURNED (see lib/hosted-sync-worker.js `_noteSweep`). */
    onSweep() {
      sweeps += 1;
      for (const waiter of [...sweepWaiters]) {
        if (sweeps < waiter.n) continue;
        sweepWaiters.splice(sweepWaiters.indexOf(waiter), 1);
        waiter.resolve(sweeps);
      }
    },
    /**
     * Event-driven wait for `n` COMPLETED sweeps — never a turn budget. The start-up probe does real
     * I/O, so a `setImmediate` pump burns its whole round budget while that I/O is still in flight
     * (and this file's clock is the runner's mock clock, which only `t.mock.timers.tick` advances).
     * Awaiting the loop's own witness is the only wait that cannot race the work it is waiting for.
     */
    sweepsReached(n) {
      if (sweeps >= n) return Promise.resolve(sweeps);
      return new Promise((resolve) => { sweepWaiters.push({ n, resolve }); });
    },
  };
}

/** One registered, enabled machine, so a sweep has exactly one row to probe. */
function fakeDb() {
  return {
    getCurrentHostedInstanceId: () => 'hub-local',
    getSyncOutboxDeliveredSeq: () => 0,
    listSyncOutbox: () => [],
    markSyncOutboxDeliveredThrough: () => 0,
    getSyncHighWaterMark: () => 0,
    listMachineRows: () => [{
      instanceId: BOX, displayName: 'box', url: `http://${BOX}:3556`, memdaUrl: '',
      enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: Date.now(),
    }],
  };
}

/** Counts the machine MANIFEST reads — exactly one per machine-probe sweep, whoever else is dialled. */
function fakeFetch(hits) {
  return async (url) => {
    if (String(url).endsWith('/api/sync/manifest')) hits.manifests += 1;
    return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: BOX, entries: [], manifest: { instanceId: BOX } }) };
  };
}

/** Yield a bounded number of turns, so a WRONGLY scheduled tick has every chance to run. */
async function settle(rounds = 50) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function startWorker(t, { env, peers, seam }) {
  const hits = { manifests: 0 };
  const worker = startHostedSyncWorker({
    env: env || { CTM_INSTANCE_ID: 'hub-local' },
    ...(peers ? { peers } : {}),
    db: fakeDb(),
    fetch: fakeFetch(hits),
    population: fakePopulation(),
    onResume: seam.onResume,
    onSweep: seam.onSweep,
    intervalMs: HOUR_MS, // the cadence is deliberately out of the way: only a RESUME can tick here
  });
  return { worker, hits };
}

test.afterEach(() => { /* mock timers are restored by the runner per test */ });

test('a resume sweeps the machines-only loop ONCE, RESUME_SWEEP_DELAY_MS later', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const seam = resumeSeam();
  const { worker, hits } = startWorker(t, { seam });
  try {
    assert.equal(worker.started, false, 'no peers configured: the machines-only loop');

    await seam.sweepsReached(1); // the loop's own completion witness — never a turn budget
    assert.equal(hits.manifests, 1, 'the loop ticked once at start');

    seam.fire();
    await settle();
    assert.equal(hits.manifests, 1, 'nothing is swept AT the wake — the forward is still recycling');

    t.mock.timers.tick(RESUME_SWEEP_DELAY_MS - 1);
    await settle();
    assert.equal(hits.manifests, 1, 'and not one millisecond early');

    t.mock.timers.tick(1);
    await seam.sweepsReached(2);
    assert.equal(hits.manifests, 2, 'exactly one extra sweep, 3 000 ms after the resume');
  } finally {
    worker.stop();
  }
});

test('a resume sweeps the PEERS loop too — both loops own the rule', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const seam = resumeSeam();
  const { worker, hits } = startWorker(t, {
    seam,
    env: { CTM_SYNC_PEERS: `${PEER}=http://127.0.0.1:3556`, CTM_SYNC_PEER_TOKEN: 'worker-peer-token', CTM_INSTANCE_ID: 'hub-local' },
  });
  try {
    assert.equal(worker.started, true, 'peers are configured: the peer loop');

    await seam.sweepsReached(1); // the loop's own completion witness — never a turn budget
    assert.equal(hits.manifests, 1, 'the loop ticked once at start');

    seam.fire();
    t.mock.timers.tick(RESUME_SWEEP_DELAY_MS);
    await seam.sweepsReached(2);
    assert.equal(hits.manifests, 2, 'the peers loop sweeps on a resume as well');
  } finally {
    worker.stop();
  }
});

test('after stop() a resume runs nothing, and a pending timer is cleared', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const seam = resumeSeam();
  const { worker, hits } = startWorker(t, { seam });
  try {
    await seam.sweepsReached(1); // the loop's own completion witness — never a turn budget
    assert.equal(hits.manifests, 1);

    // A resume, then a stop BEFORE its 3 s are up: the pending tick must die with the loop.
    seam.fire();
    worker.stop();
    t.mock.timers.tick(RESUME_SWEEP_DELAY_MS * 4);
    await settle();
    assert.equal(hits.manifests, 1, 'a stopped loop is never woken by a resume');

    // ... and the subscription itself is gone: a later resume has nothing left to schedule.
    assert.equal(seam.activeCount(), 0, 'stop() unsubscribed the loop');
    seam.fire();
    t.mock.timers.tick(RESUME_SWEEP_DELAY_MS * 4);
    await settle();
    assert.equal(hits.manifests, 1);
  } finally {
    worker.stop();
  }
});

test('a second resume during the wait RESTARTS it — one pending tick, never a stream', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const seam = resumeSeam();
  const { worker, hits } = startWorker(t, { seam });
  try {
    await seam.sweepsReached(1); // the loop's own completion witness — never a turn budget
    assert.equal(hits.manifests, 1);

    seam.fire();
    t.mock.timers.tick(RESUME_SWEEP_DELAY_MS - 500);
    seam.fire(); // the clock thrashed again 500 ms before the scheduled sweep
    t.mock.timers.tick(500);
    await settle();
    assert.equal(hits.manifests, 1, 'the FIRST due time was superseded, not added to');

    t.mock.timers.tick(RESUME_SWEEP_DELAY_MS - 500);
    await seam.sweepsReached(2);
    assert.equal(hits.manifests, 2, 'exactly one sweep for the pair');
  } finally {
    worker.stop();
  }
});
