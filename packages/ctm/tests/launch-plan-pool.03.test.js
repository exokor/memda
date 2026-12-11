'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const {
  LaunchPlanUnavailableError,
  LAUNCH_GENERATION_UNAVAILABLE_CODE,
  LAUNCH_GENERATION_INVALID_CODE,
  createLaunchPlanCoordinator,
  createLaunchPlanPool,
} = require('../lib/launch-plan-pool');
/*
 * The coordinator no longer mints a generation itself — `allocateGeneration` is the one
 * allocator, and in production it is the DB owner op. This deterministic in-memory fake has the
 * same contract (strictly increasing per session, never below the requested minimum) and, unlike
 * a counter inside the coordinator, its state OUTLIVES the coordinator instance — which is
 * exactly the property under test ("a CTM restart must not re-mint a low generation").
 */
function createFakeGenerationAllocator(counters = new Map()) {
  const calls = [];
  return {
    calls,
    counters,
    allocateGeneration: async ({ sessionId, minimumGeneration }) => {
      calls.push({ sessionId, minimumGeneration });
      const next = Math.max(Number(counters.get(sessionId)) || 0, minimumGeneration) + 1;
      counters.set(sessionId, next);
      return { generation: next };
    },
  };
}
function coordinatorOptions(allocator, prepare) {
  return { prepare, allocateGeneration: allocator.allocateGeneration };
}
// -- Explicit worker quiescence ------------------------------------------------
//
// A caller that acts on a rejection (deleting a private attempt directory, releasing an owner)
// must be able to WAIT for the worker that owned the request to be gone. Before this there were
// three measured ways the pool could not answer that: `retireWorker` rejected before its
// unawaited `terminate()`, `close()` rejected before awaiting its workers, and a slot that had
// already retired was cleared so `close()` could no longer see it.
//
// Every case below drives a FAKE worker (no worker_threads Worker, no real timer): the fence is
// asserted as a PROMISE STATE (settled vs pending), never as a wall-clock duration.

class BarrierTrackingWorker extends EventEmitter {
  constructor() {
    super();
    this.posted = [];
    this.terminateCalls = 0;
    this.terminateImpl = async () => 0;
    setImmediate(() => this.emit('online'));
  }
  unref() {}
  postMessage(message) { this.posted.push(message); }
  terminate() { this.terminateCalls += 1; return this.terminateImpl(); }
  respond(requestId, result) { this.emit('message', { type: 'result', requestId, result }); }
  fail(requestId, message, code) {
    this.emit('message', { type: 'error', requestId, error: { message, code } });
  }
  exit(code = 0) { this.emit('exit', code); }
}
async function _drainMicrotasks() {
  await new Promise((resolve) => setImmediate(resolve));
}
test('a queued request never invokes its callback, and one enqueue timer covers the HOST phase too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 21_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 40 });
  let calls = 0;
  const hostSignals = [];
  const beforeDispatch = (ctx) => {
    calls += 1;
    hostSignals.push(ctx.signal);
    // Never settles on its own: the request must time out DURING its host phase, on the pool's one
    // timer. That timer cancels the host phase through the pool-owned signal, and the
    // real client's host phase observes it — so this fake does too, which is what keeps `close()` below
    // a join of ACTUAL execution rather than a wait on a callback nobody ever ends.
    return new Promise((resolve, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('host phase aborted')), { once: true });
    });
  };
  try {
    // A queue-abort case first: the request never reaches a slot, so the callback is never invoked.
    const queued = pool.prepare({ sessionId: 'host-queued' }, { lane: 'interactive', beforeDispatch });
    const queuedError = queued.then(() => null, (error) => error);
    await _drainMicrotasks();
    assert.equal(calls, 1, 'the admitted request ran its host phase');
    const running = pool.prepare({ sessionId: 'host-running' }, { lane: 'interactive', beforeDispatch });
    const runningError = running.then(() => null, (error) => error);
    await _drainMicrotasks();
    assert.equal(calls, 1, 'the QUEUED request never invokes its callback at all');
    assert.equal(pool.getStatus().queueDepth, 1, 'it is still queued behind the admitted host phase');

    t.mock.timers.tick(40);
    const [firstError, secondError] = [await queuedError, await runningError];
    for (const error of [firstError, secondError]) {
      assert.ok(error instanceof LaunchPlanUnavailableError);
      assert.equal(error.detail.phase, 'host', 'a timeout during preparation reports the host phase');
      assert.ok(error.preparationQuiesced instanceof Promise, 'host-phase requests carry the aggregate fence');
      assert.equal(Object.keys(error).includes('preparationQuiesced'), false, 'it stays non-enumerable');
    }
    assert.deepEqual(hostSignals.map((signal) => signal.aborted), [true],
      'the enqueue timeout cancels the admitted host phase through the pool-owned signal');
    assert.equal(workers[0].posted.length, 0, 'nothing was ever posted: the host phase never produced a spec');
  } finally {
    await pool.close();
  }
});
test('an unproven host teardown quarantines the capacity, records the obligation and refuses new work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 22_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 50 });
  try {
    // The pool's host fence IS the ACTUAL callback promise — there is no client-declared fence
    // and no `trackHostCleanup`. A callback that reports an UNPROVEN teardown rejects host proof, and
    // that rejection is NEVER turned into an ordinary resolved proof.
    const beforeDispatch = () => {
      const error = new Error('inspector teardown unproven');
      error.code = 'native_settings_inspector_cleanup_unproven';
      error.cleanupUnproven = true;
      return Promise.reject(error);
    };
    const pending = pool.prepare({ sessionId: 'host-unproven' }, { lane: 'interactive', beforeDispatch });
    const rejection = pending.then(() => null, (error) => error);
    const error = await rejection;
    assert.ok(error instanceof LaunchPlanUnavailableError);
    assert.equal(error.code, 'launch_preflight_unavailable', 'the public code never changes');
    assert.equal(error.operationCode, 'native_settings_inspector_cleanup_unproven',
      'the bounded native operation code travels as private data');
    assert.ok(error.preparationQuiesced instanceof Promise);
    const compound = await error.preparationQuiesced.then(() => null, (cause) => cause);
    assert.equal(compound && compound.code, 'launch_plan_preparation_cleanup_unknown',
      'the aggregate fence rejects with its own static typed code');
    await _drainMicrotasks();
    const status = pool.getStatus();
    assert.equal(status.cleanupUnknown, 1, 'the obligation is recorded, not swallowed');
    assert.equal(status.quarantined, 1, 'the capacity is withheld');
    // Existing meanings are unchanged.
    assert.equal(status.pending, 0);
    assert.equal(status.poolSize, 1);
    assert.equal(workers[0].posted.length, 0, 'nothing was posted: the host phase never produced a spec');
    // With EVERY slot quarantined no free slot can ever drain the queue again, so a new prepare
    // is refused BEFORE the enqueue — with the pre-existing public code and a STATIC reason.
    await assert.rejects(() => pool.prepare({ sessionId: 'refused' }, { lane: 'interactive' }), (refusal) => {
      assert.equal(refusal.code, 'launch_preflight_unavailable');
      assert.equal(refusal.name, 'LaunchPlanUnavailableError');
      assert.equal(refusal.detail.reason, 'launch_plan_preparation_cleanup_unknown');
      return true;
    });
    assert.equal(pool.getStatus().pending, 0, 'the refusal never entered the queue');
    // ...and the obligation survives a status read and a close (it is never auto-cleared). A
    // RETAINED unknown teardown makes close() report it — shutdown never claims a clean join while the
    // ledger is non-empty — and a SECOND close reports exactly the same thing rather than forgetting it.
    await assert.rejects(() => pool.close(),
      (failure) => failure.code === 'launch_plan_preparation_cleanup_unknown');
    await assert.rejects(() => pool.close(),
      (failure) => failure.code === 'launch_plan_preparation_cleanup_unknown');
    assert.equal(pool.getStatus().cleanupUnknown, 1, 'the retained ledger survives both closes');
    assert.equal(pool.getStatus().quarantined, 1, 'and the capacity stays withheld');
  } finally {
    // The retained ledger is durable, so every later close() reports it too — expected, not a failure.
    await pool.close().catch(() => undefined);
  }
});
test('a width-1 pool completes a host-phase request without deadlocking', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 23_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 5_000 });
  try {
    const pending = pool.prepare({ sessionId: 'width-one' }, {
      lane: 'interactive',
      beforeDispatch: async () => ({ sessionId: 'width-one', fromHost: true }),
    });
    const settled = pending.then((value) => value, (error) => error);
    await _drainMicrotasks();
    assert.equal(workers.length, 1);
    assert.equal(workers[0].posted.length, 1, 'the returned spec was posted to the reserved worker');
    assert.equal(workers[0].posted[0].spec.fromHost, true);
    workers[0].respond(workers[0].posted[0].requestId, { ok: 'done' });
    assert.deepEqual(await settled, { ok: 'done' });
    // The slot is released through the request's AGGREGATE proof (the host callback AND the worker
    // phase), i.e. a microtask or two after the result itself — never a timer, never a wall-clock wait.
    await _drainMicrotasks();
    assert.equal(pool.getStatus().busyInteractive, 0, 'the slot is released after the worker settles');
  } finally {
    await pool.close();
  }
});
// -- The ACTUAL execution fences, not cooperative declarations ------------------
//
// The cases below drive fake workers and mock clocks only. Every wait is on an explicit signal
// (a promise state, a status field, a fixture marker) — never a wall-clock duration.

test('a SETTLED host fence never frees the slot while the worker phase is still running', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 30_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 60_000 });
  try {
    const first = pool.prepare({ sessionId: 'held' }, {
      lane: 'interactive',
      // The host phase settles IMMEDIATELY: only the worker phase remains outstanding.
      beforeDispatch: async () => ({ sessionId: 'held', fromHost: true }),
    });
    const firstSettled = first.then((value) => value, (error) => error);
    await _drainMicrotasks();
    assert.equal(workers[0].posted.length, 1, 'the returned spec was posted');

    const replacement = pool.prepare({ sessionId: 'replacement' }, { lane: 'interactive' });
    await _drainMicrotasks();
    assert.equal(workers[0].posted.length, 1,
      'a host fence that has already settled is NOT proof the worker stopped: no replacement is admitted');
    assert.equal(pool.getStatus().busyInteractive, 1, 'the capacity is still held by the first request');
    assert.equal(pool.getStatus().draining, 0, 'the request is not settled, so it is still only pending');
    assert.equal(pool.getStatus().queueDepth, 1);

    workers[0].respond(workers[0].posted[0].requestId, { ok: 'first' });
    assert.deepEqual(await firstSettled, { ok: 'first' });
    await _drainMicrotasks();
    assert.equal(workers[0].posted.length, 2,
      'the replacement is admitted only once the worker phase really completed');
    workers[0].respond(workers[0].posted[1].requestId, { ok: 'second' });
    assert.deepEqual(await replacement, { ok: 'second' });
  } finally {
    await pool.close();
  }
});
test('a worker error during the HOST phase aborts the callback signal, on the one timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 31_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 45 });
  const signals = [];
  const beforeDispatch = (ctx) => {
    signals.push(ctx.signal);
    return new Promise((resolve, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('host phase aborted')), { once: true });
    });
  };
  try {
    const pending = pool.prepare({ sessionId: 'host-worker-error' }, { lane: 'interactive', beforeDispatch });
    const settled = pending.then((value) => value, (error) => error);
    await _drainMicrotasks();
    assert.equal(signals.length, 1, 'the host callback was admitted');
    assert.equal(workers[0].posted.length, 0, 'nothing is posted while the host phase runs');

    // The worker dies while this request is still preparing: retirement must abort the host phase
    // through the pool-owned signal instead of leaving it to run on until its own deadline.
    workers[0].emit('error', new Error('worker exploded'));
    const error = await settled;
    assert.ok(error instanceof LaunchPlanUnavailableError);
    assert.match(error.message, /worker exploded/);
    assert.equal(signals[0].aborted, true, 'retirement aborts the host phase');
    assert.ok(error.preparationQuiesced instanceof Promise);
    // The aggregate settles from the callback's own rejection — no second timer, no extra budget.
    await error.preparationQuiesced;
    await _drainMicrotasks();
    assert.equal(workers[0].posted.length, 0, 'nothing is posted after the request was already rejected');
    t.mock.timers.tick(10_000);
    await _drainMicrotasks();
    assert.equal(pool.getStatus().pending, 0, 'the single enqueue timer was cleared; nothing re-settles it');
  } finally {
    await pool.close();
  }
});
test('a caller abort of a QUEUED host-phase request rejects it at once, without invoking the callback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 32_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 60_000 });
  let calls = 0;
  const blocker = (ctx) => {
    calls += 1;
    return new Promise((resolve, reject) => {
      ctx.signal.addEventListener('abort', () => reject(new Error('host phase aborted')), { once: true });
    });
  };
  try {
    const holderController = new AbortController();
    const holder = pool.prepare({ sessionId: 'holder' }, {
      lane: 'interactive', signal: holderController.signal, beforeDispatch: blocker,
    })
      .then((value) => value, (error) => error);
    await _drainMicrotasks();
    assert.equal(calls, 1, 'only the admitted request ran its callback');

    const controller = new AbortController();
    const queued = pool.prepare({ sessionId: 'queued-abort' }, {
      lane: 'interactive', signal: controller.signal, beforeDispatch: blocker,
    });
    const queuedSettled = queued.then((value) => value, (error) => error);
    await _drainMicrotasks();
    assert.equal(calls, 1, 'the QUEUED request never invokes its callback at all');
    assert.equal(pool.getStatus().queueDepth, 1);

    controller.abort();
    const error = await queuedSettled;
    assert.ok(error instanceof LaunchPlanUnavailableError);
    assert.match(error.message, /aborted before admission/);
    assert.ok(error.preparationQuiesced instanceof Promise, 'it still carries an EXPLICIT fulfilled aggregate');
    await error.preparationQuiesced;
    assert.equal(calls, 1, 'an aborted queued request never runs its callback afterwards either');
    assert.equal(pool.getStatus().pending, 1,
      'the aborted queued entry is removed immediately; only the HOLDER is still in flight');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0,
      'the owned caller-abort listener is detached once the request has settled (no accumulation)');
    // The lane queue itself has no `remove` (out of scope), so the stale item stays INERT: it is skipped
    // the moment a slot frees, and it can never invoke a callback or post work.
    assert.equal(pool.getStatus().queueDepth, 1, 'the inert queue item is not a second dispatch');
    holderController.abort();
    await holder;
    await _drainMicrotasks();
    assert.equal(pool.getStatus().pending, 0, 'the holder settled too: nothing is left pending');
    assert.equal(workers[0].posted.length, 0, 'no worker ever saw the aborted spec');
    assert.equal(pool.getStatus().queueDepth, 0, 'the inert item was consumed and skipped, never dispatched');
    assert.equal(getEventListeners(holderController.signal, 'abort').length, 0,
      'the admitted request detaches its listener too');
  } finally {
    await pool.close();
  }
});
test('close() joins the host record of a request an EARLIER rejection already removed from pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 33_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 60_000 });
  let releaseHost = null;
  let hostRan = 0;
  const beforeDispatch = () => {
    hostRan += 1;
    return new Promise((resolve) => { releaseHost = () => resolve({ sessionId: 'late' }); });
  };
  try {
    const pending = pool.prepare({ sessionId: 'late-callback' }, { lane: 'interactive', beforeDispatch });
    const settled = pending.then((value) => value, (error) => error);
    await _drainMicrotasks();
    assert.equal(hostRan, 1);
    assert.equal(typeof releaseHost, 'function');
    assert.equal(pool.getStatus().pending, 1);

    // The worker dies while the callback is still running: the request is rejected and removed from
    // `pending` at once, but its host phase still owes an end — so the capacity is held.
    workers[0].emit('error', new Error('worker exploded'));
    const error = await settled;
    assert.ok(error instanceof LaunchPlanUnavailableError);
    await _drainMicrotasks();
    assert.equal(pool.getStatus().pending, 0, 'the rejection already removed it from pending');
    assert.equal(pool.getStatus().draining, 1, 'its capacity — and its host record — is still owed');

    let closed = false;
    const closing = pool.close().then(() => { closed = true; });
    await _drainMicrotasks();
    assert.equal(closed, false, 'close() JOINS the outstanding host record instead of reporting a finished shutdown');

    releaseHost();
    await closing;
    assert.equal(pool.getStatus().draining, 0);
    await _drainMicrotasks();
    assert.equal(workers[0].posted.length, 0, 'a LATE callback resolution never posts work');
  } finally {
    await pool.close();
  }
});
// -- The coordinator's current-generation fence -----------------------
//
// The native lead launch holds a generation across several awaited boundaries (proxy health, the
// settings host phase, registration and the durable owner write) and must be able to ask "is MY
// generation still the latest one?" without mutating anything.
//
// `getState` cannot answer that: it lags by design while an async launch-plan metadata read is in
// flight, so a fence built on it would either reject a genuinely current attempt or accept a
// superseded one. `isCurrentGeneration` reads the coordinator's own latest-RESERVED map, which is
// already correct the moment `reserveGeneration` returns.

test('isCurrentGeneration follows reserveGeneration, not the lagging state row', async () => {
  const pending = [];
  // A reservation comes from the DURABLE allocator or not at all: this case drives the real
  // allocation path (the same deterministic in-memory allocator every other reservation test uses)
  // rather than a process-local counter, so what it proves is the production ordering — the
  // allocation has resolved and the coordinator's latest-reserved map is already updated before
  // anything is prepared.
  const allocator = createFakeGenerationAllocator();
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(allocator,
    spec => new Promise(resolve => pending.push({ spec, resolve }))));

  const gen1 = await coordinator.reserveGeneration('fence-session');
  assert.equal(coordinator.isCurrentGeneration('fence-session', gen1), true);

  // gen2 is reserved FIRST (exactly the real launch order: the switch reserves before it prepares).
  // The stale gen1 attempt must already be invalidated at this instant, before any prepare call.
  const gen2 = await coordinator.reserveGeneration('fence-session');
  assert.equal(gen2, gen1 + 1);
  assert.equal(coordinator.isCurrentGeneration('fence-session', gen1), false, 'a newer reservation invalidates the older generation immediately');
  assert.equal(coordinator.isCurrentGeneration('fence-session', gen2), true);

  // Still gen1's stale generation while gen2's prepare is genuinely in flight.
  const second = coordinator.prepare('fence-session', gen2, { cmd: 'claude' });
  assert.equal(coordinator.isCurrentGeneration('fence-session', gen2), true);
  assert.equal(coordinator.isCurrentGeneration('fence-session', gen1), false);
  assert.equal(coordinator.getState('fence-session').generation, gen2);

  pending[0].resolve({ cmd: 'claude', args: [], cwd: '/tmp' });
  assert.equal((await second).status, 'ready');
  assert.equal(coordinator.isCurrentGeneration('fence-session', gen2), true, 'a completed prepare keeps its own generation current');
  assert.equal(coordinator.isCurrentGeneration('fence-session', gen1), false);
});
test('isCurrentGeneration is false for malformed input and never mutates state', async () => {
  const coordinator = createLaunchPlanCoordinator({
    prepare: async spec => ({ cmd: spec.cmd, args: [], cwd: '/tmp' }),
  });
  await coordinator.prepare('known', 4, { cmd: 'claude' });
  const before = coordinator.getState('known');

  assert.equal(coordinator.isCurrentGeneration('known', 4), true);
  // Malformed / unprovable inputs are false, never "probably current".
  for (const bad of [null, undefined, '', 0, -1, 4.5, '4', NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, {}, []]) {
    assert.equal(coordinator.isCurrentGeneration('known', bad), false, `generation ${String(bad)} must not read as current`);
  }
  // A session that never reserved a generation is UNKNOWN, not current.
  assert.equal(coordinator.isCurrentGeneration('never-reserved', 1), false);
  for (const badSession of [null, undefined, '', 42, {}]) {
    assert.equal(coordinator.isCurrentGeneration(badSession, 4), false);
  }
  // Stale and future generations are both false: only the exact latest value is current.
  assert.equal(coordinator.isCurrentGeneration('known', 3), false);
  assert.equal(coordinator.isCurrentGeneration('known', 5), false);
  // Pure: no state row was written or bumped by the fence itself.
  assert.deepEqual(coordinator.getState('known'), before);
  assert.equal(coordinator.getState('never-reserved'), null);
});
