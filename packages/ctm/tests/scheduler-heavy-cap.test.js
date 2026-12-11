// Tests for the per-tick heavy-job dispatch cap (Phase 4 scheduling hygiene).
// Jobs flagged `heavy: true` each run a long synchronous span; the scheduler
// must dispatch at most ONE per tick so their event-loop-blocking spans spread
// across ticks instead of stacking back-to-back. Non-heavy jobs are unaffected.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { Scheduler } = require('../lib/scheduler');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

// A job whose run() never settles, so it stays `running` and we can observe how
// many heavy jobs the scheduler allowed to start on a single tick.
function pendingJob(name, extra = {}) {
  return {
    name,
    intervalMs: 60_000,
    startDelayMs: 0,
    run: () => new Promise(() => {}), // never resolves → stays running
    ...extra,
  };
}

function statuses(scheduler, names) {
  return names.map((n) => scheduler._jobs.get(n).state.status);
}

test('at most one heavy job dispatches per tick; the rest queue', () => {
  const s = new Scheduler({ pools: { io: 5 } }); // pool big enough to not be the limiter
  s.register(pendingJob('heavy-a', { heavy: true, pool: 'io', priority: 1 }));
  s.register(pendingJob('heavy-b', { heavy: true, pool: 'io', priority: 2 }));
  s.register(pendingJob('heavy-c', { heavy: true, pool: 'io', priority: 3 }));

  s._tickInner();

  const running = ['heavy-a', 'heavy-b', 'heavy-c'].filter(
    (n) => s._jobs.get(n).state.status === 'running'
  );
  const queued = ['heavy-a', 'heavy-b', 'heavy-c'].filter(
    (n) => s._jobs.get(n).state.status === 'queued'
  );
  assert.equal(running.length, 1, 'exactly one heavy job runs this tick');
  assert.equal(queued.length, 2, 'the other two heavy jobs queue');
  // Highest priority (lowest number) wins the single slot.
  assert.equal(s._jobs.get('heavy-a').state.status, 'running');
});

test('non-heavy jobs are NOT subject to the heavy cap', () => {
  const s = new Scheduler({ pools: { io: 5 } });
  s.register(pendingJob('light-a', { pool: 'io', priority: 1 }));
  s.register(pendingJob('light-b', { pool: 'io', priority: 2 }));
  s.register(pendingJob('light-c', { pool: 'io', priority: 3 }));

  s._tickInner();

  assert.deepEqual(
    statuses(s, ['light-a', 'light-b', 'light-c']),
    ['running', 'running', 'running'],
    'all light jobs run (only pool limit applies, which is 5)'
  );
});

test('a queued heavy job dispatches on a later tick once the first finishes', async () => {
  const s = new Scheduler({ pools: { io: 5 } });
  // heavy-a resolves quickly; heavy-b should get its turn on a later tick.
  let aRuns = 0;
  s.register({ name: 'heavy-a', heavy: true, pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0, run: async () => { aRuns++; return { ok: 1 }; } });
  s.register(pendingJob('heavy-b', { heavy: true, pool: 'io', priority: 2 }));

  s._tickInner(); // heavy-a dispatched, heavy-b queued (one-heavy-per-tick)
  assert.equal(s._jobs.get('heavy-b').state.status, 'queued');

  // Let heavy-a's run() promise + its finally() (status→idle, slot freed) flush.
  await new Promise((r) => setImmediate(r));
  assert.equal(aRuns, 1);
  assert.equal(s._jobs.get('heavy-b').state.status, 'queued', 'completion refill does not consume another heavy dispatch from the same tick');

  // Next tick: heavy-a is idle but not eligible (nextEligibleAt 60s out), so the
  // single heavy slot is free for heavy-b.
  s._tickInner();
  assert.equal(s._jobs.get('heavy-b').state.status, 'running', 'heavy-b runs once the slot frees');
});

test('pool completion refills already-queued non-heavy work without another tick', async () => {
  const s = new Scheduler({ pools: { io: 3 } });
  const blockers = ['io-a', 'io-b', 'io-c'].map(() => deferred());
  const attributionRelease = deferred();
  const starts = [];
  ['io-a', 'io-b', 'io-c'].forEach((name, index) => s.register({
    name, pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0,
    run: async () => { starts.push(name); await blockers[index].promise; return {}; },
  }));
  s.register({
    name: 'usage-turn-attribution', pool: 'io', priority: 10, intervalMs: 60_000, startDelayMs: 0,
    run: async () => { starts.push('usage-turn-attribution'); await attributionRelease.promise; return {}; },
  });

  s._tickInner();
  assert.deepEqual(starts, ['io-a', 'io-b', 'io-c']);
  assert.equal(s._jobs.get('usage-turn-attribution').state.status, 'queued');
  const activeRuns = ['io-a', 'io-b', 'io-c'].map((name) => s._jobs.get(name).runPromise);
  blockers.forEach((gate) => gate.resolve());
  await Promise.all(activeRuns);
  await nextTurn();

  assert.equal(s._jobs.get('usage-turn-attribution').state.status, 'running');
  assert.deepEqual(starts, ['io-a', 'io-b', 'io-c', 'usage-turn-attribution']);
  assert.equal(s.getPoolState().io.active.length, 1);
  attributionRelease.resolve();
  await s._jobs.get('usage-turn-attribution').runPromise;
});

test('completion refill never exceeds the pool concurrency limit', async () => {
  const s = new Scheduler({ pools: { io: 2 } });
  const first = deferred(), second = deferred(), third = deferred();
  const starts = [];
  const job = (name, priority, gate) => ({ name, pool: 'io', priority, intervalMs: 60_000, startDelayMs: 0,
    run: async () => { starts.push(name); await gate.promise; return {}; } });
  s.register(job('active-a', 1, first));
  s.register(job('active-b', 2, second));
  s.register(job('queued-a', 3, third));
  s.register(pendingJob('queued-b', { pool: 'io', priority: 4 }));

  s._tickInner();
  const activeRuns = ['active-a', 'active-b'].map((name) => s._jobs.get(name).runPromise);
  first.resolve();
  await activeRuns[0];
  await nextTurn();

  assert.ok(starts.includes('queued-a'));
  assert.equal(s.getPoolState().io.active.length, 2);
  assert.equal(s._jobs.get('queued-b').state.status, 'queued');
  second.resolve();
  third.resolve();
  await Promise.all([activeRuns[1], s._jobs.get('queued-a').runPromise]);
});

test('refill rechecks enabled, dependency, and shouldRun eligibility', async () => {
  const s = new Scheduler({ pools: { io: 1 } });
  const blocker = deferred();
  let guardAllows = true;
  s.register({ name: 'active', pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0, run: async () => { await blocker.promise; return {}; } });
  s.register(pendingJob('disabled', { pool: 'io', priority: 2 }));
  s.register(pendingJob('guarded', { pool: 'io', priority: 3, shouldRun: () => guardAllows }));
  s.register(pendingJob('dependent', { pool: 'io', priority: 4, dependsOn: ['dep'] }));
  s.register(pendingJob('dep', { pool: 'other', startDelayMs: 60_000 }));
  s._jobs.get('dep').state.completedOnce = true;
  s._tickInner();
  const activeRun = s._jobs.get('active').runPromise;
  s.pause('disabled');
  guardAllows = false;
  s._jobs.get('dep').state.completedOnce = false;
  blocker.resolve();
  await activeRun;
  await nextTurn();

  assert.deepEqual(statuses(s, ['disabled', 'guarded', 'dependent']), ['queued', 'queued', 'queued']);
  assert.deepEqual(s.getPoolState().io.active, []);
  assert.equal(s._jobs.get('disabled').state.runCount, 0);
  assert.equal(s._jobs.get('guarded').state.runCount, 0);
  assert.equal(s._jobs.get('dependent').state.runCount, 0);
  await s.shutdown();
});

test('refill rechecks job ownership and guards after an earlier queued run mutates later jobs', async () => {
  const s = new Scheduler({ pools: { io: 2 } });
  const activeA = deferred(), activeB = deferred(), firstQueued = deferred();
  const starts = [];
  s.register({ name: 'active-a', pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0, run: async () => { await activeA.promise; return {}; } });
  s.register({ name: 'active-b', pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0, run: async () => { await activeB.promise; return {}; } });
  s.register({ name: 'queued-first', pool: 'io', priority: 2, intervalMs: 60_000, startDelayMs: 0,
    run: async () => { starts.push('queued-first'); s.unregister('queued-removed'); s.pause('queued-paused'); await firstQueued.promise; return {}; } });
  s.register({ ...pendingJob('queued-removed', { pool: 'io', priority: 3 }), run: async () => { starts.push('queued-removed'); return {}; } });
  s.register({ ...pendingJob('queued-paused', { pool: 'io', priority: 4 }), run: async () => { starts.push('queued-paused'); return {}; } });

  s._tickInner();
  const activeRuns = ['active-a', 'active-b'].map((name) => s._jobs.get(name).runPromise);
  assert.deepEqual(statuses(s, ['queued-first', 'queued-removed', 'queued-paused']), ['queued', 'queued', 'queued']);
  activeA.resolve(); activeB.resolve();
  await Promise.all(activeRuns);
  await nextTurn();

  assert.deepEqual(starts, ['queued-first']);
  assert.equal(s.hasJob('queued-removed'), false);
  assert.equal(s._jobs.get('queued-paused').state.status, 'queued');
  assert.equal(s._jobs.get('queued-paused').state.runCount, 0);
  firstQueued.resolve();
  await s._jobs.get('queued-first').runPromise;
});

test('unregistered queued work and shutdown work are never refilled', async () => {
  const s = new Scheduler({ pools: { io: 1 } });
  const blocker = deferred();
  let queuedRuns = 0;
  s.register({ name: 'active', pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0, run: async () => { await blocker.promise; return {}; } });
  s.register({ ...pendingJob('removed', { pool: 'io', priority: 2 }), run: async () => { queuedRuns++; return {}; } });
  s.register({ ...pendingJob('shutdown-queued', { pool: 'io', priority: 3 }), run: async () => { queuedRuns++; return {}; } });
  s._tickInner();
  const activeRun = s._jobs.get('active').runPromise;
  s.unregister('removed');
  const shutdown = s.shutdown();
  blocker.resolve();
  await activeRun;
  await shutdown;
  await nextTurn();

  assert.equal(s.hasJob('removed'), false);
  assert.equal(s._jobs.get('shutdown-queued').state.status, 'idle');
  assert.equal(queuedRuns, 0);
});

test('a stale completion after same-name re-registration cannot release the new owner slot', async () => {
  const s = new Scheduler({ pools: { io: 1 } });
  const oldGate = deferred(), newGate = deferred();
  let oldRuns = 0, newRuns = 0, queuedRuns = 0;
  s.register({ name: 'reused-name', pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0,
    run: async () => { oldRuns++; await oldGate.promise; return {}; } });
  s.register({ ...pendingJob('queued', { pool: 'io', priority: 10 }), run: async () => { queuedRuns++; return {}; } });
  s._tickInner();
  const oldEntry = s._jobs.get('reused-name'), oldRun = oldEntry.runPromise;
  s.unregister('reused-name');
  s.register({ name: 'reused-name', pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0,
    run: async () => { newRuns++; await newGate.promise; return {}; } });
  s._tickInner();
  const newRun = s._jobs.get('reused-name').runPromise;

  oldGate.resolve();
  await oldRun;
  await nextTurn();
  assert.equal(oldRuns, 1);
  assert.equal(newRuns, 1);
  assert.deepEqual(s.getPoolState().io.active, ['reused-name']);
  assert.equal(s._jobs.get('reused-name').state.status, 'running');
  assert.equal(s._jobs.get('queued').state.status, 'queued');
  assert.equal(queuedRuns, 0);

  newGate.resolve();
  await newRun;
});

test('a watcher force-reset keeps a stale old promise from releasing the restarted generation slot', async () => {
  const s = new Scheduler({ pools: { io: 1 } });
  const oldGate = deferred(), newGate = deferred();
  let runs = 0, queuedRuns = 0;
  s.register({ name: 'watched', pool: 'io', priority: 1, intervalMs: 60_000, startDelayMs: 0,
    run: async () => { runs++; await (runs === 1 ? oldGate.promise : newGate.promise); return {}; } });
  s.register({ ...pendingJob('queued', { pool: 'io', priority: 10 }), run: async () => { queuedRuns++; return {}; } });
  s._tickInner();
  const watched = s._jobs.get('watched'), oldRun = watched.runPromise;
  s._forceReset('watched');
  watched.state.nextEligibleAt = Date.now();
  s._tickInner();
  const newRun = watched.runPromise;

  oldGate.resolve();
  await oldRun;
  await nextTurn();
  assert.equal(runs, 2);
  assert.equal(watched.state.status, 'running');
  assert.deepEqual(s.getPoolState().io.active, ['watched']);
  assert.equal(s._jobs.get('queued').state.status, 'queued');
  assert.equal(queuedRuns, 0);

  newGate.resolve();
  await newRun;
});
