'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, getEventListeners } = require('node:events');
const { waitFor } = require('../../../tools/wait-for');
const trustedRepos = require('../lib/trusted-repos');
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
function snapshotTree(root) {
  const entries = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const fullPath = path.join(dir, name);
      const stat = fs.statSync(fullPath);
      const relative = path.relative(root, fullPath);
      if (stat.isDirectory()) {
        entries.push({ relative, type: 'dir', mtimeMs: stat.mtimeMs });
        walk(fullPath);
      } else {
        entries.push({ relative, type: 'file', mtimeMs: stat.mtimeMs, content: fs.readFileSync(fullPath, 'base64') });
      }
    }
  };
  walk(root);
  return entries;
}
// -- pool: multi-slot + lane priority -----------------------------------------------------

class ControllableWorker extends EventEmitter {
  constructor() {
    super();
    this.posted = [];
    setImmediate(() => this.emit('online'));
  }
  unref() {}
  postMessage(message) { this.posted.push(message); }
  async terminate() { return 0; }
  respond(requestId, result) {
    this.emit('message', { type: 'result', requestId, result });
  }
}
// -- the durable allocation callback + the legacy-attach owner helper -----------------
// Pure logic: the owner
// request is injected, so nothing here touches a DB, a worker, or the filesystem.

const { createCodingSessionGenerationRuntime, sessionGenerationFloor, CodingSessionGenerationError } =
  require('../lib/coding-session-generation-runtime');
function generationRuntime(options = {}) {
  const calls = [];
  const runtime = createCodingSessionGenerationRuntime({
    requestOwner: async (op, payload) => { calls.push({ op, payload }); return { generation: (payload.minimumGeneration || 0) + 1 }; },
    getSession: () => null,
    ...options,
  });
  return { runtime, calls };
}
// These cases were merged here from
// tests-integration/launch-plan-pool.test.js (this file's original home)
// plus a pure-module pair (no server/DB boot), demoted from tests-integration/
// to a single unit-tier file.

test('launch coordinator is latest-wins and publishes immutable typed plans', async () => {
  const pending = [];
  const coordinator = createLaunchPlanCoordinator({
    prepare: spec => new Promise((resolve, reject) => pending.push({ spec, resolve, reject })),
  });
  const first = coordinator.prepare('session-a', 1, { cmd: 'codex', args: ['resume', 'one'], cwd: '/tmp' });
  const second = coordinator.prepare('session-a', 2, { cmd: 'codex', args: ['resume', 'two'], cwd: '/tmp' });

  pending[1].resolve({ cmd: '/bin/codex', args: ['resume', 'two'], cwd: '/tmp', projectEnv: {} });
  const current = await second;
  assert.equal(current.status, 'ready');
  assert.equal(current.plan.generation, 2);
  assert.equal(current.plan.schemaVersion, 1);
  assert.ok(Object.isFrozen(current.plan));
  assert.ok(Object.isFrozen(current.plan.args));

  pending[0].resolve({ cmd: '/bin/codex', args: ['resume', 'one'], cwd: '/tmp', projectEnv: {} });
  assert.deepEqual(await first, { status: 'stale', generation: 1 });
  assert.equal(coordinator.getState('session-a').generation, 2);
  assert.equal(coordinator.markSpawning('session-a', 1), false, 'stale generations cannot own spawn');
  // Spawning/live are only ever claimed by the CURRENT prepared plan (its opaque attempt
  // token is the proof), so the caller hands the plan it is about to spawn over.
  assert.equal(coordinator.markSpawning('session-a', 2, current.plan), true);
  assert.equal(coordinator.markLive('session-a', 2, current.plan), true);
  assert.equal(coordinator.getState('session-a').status, 'live');
});
test('launch coordinator reserves unique generations and rejects a late older prepare', async () => {
  const pending = [];
  const allocator = createFakeGenerationAllocator();
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(allocator,
    spec => new Promise(resolve => pending.push({ spec, resolve }))));
  const firstGeneration = await coordinator.reserveGeneration('session-race');
  const secondGeneration = await coordinator.reserveGeneration('session-race');
  assert.equal(secondGeneration, firstGeneration + 1, 'the durable allocator is the only source of a generation');
  assert.equal(allocator.calls[0].minimumGeneration, 0);
  assert.equal(allocator.calls[1].minimumGeneration, firstGeneration, 'the second reservation starts from the first');

  const second = coordinator.prepare('session-race', secondGeneration, { cmd: 'codex' });
  assert.deepEqual(
    await coordinator.prepare('session-race', firstGeneration, { cmd: 'claude' }),
    { status: 'stale', generation: firstGeneration },
  );
  assert.equal(pending.length, 1, 'the stale launch must never reach the worker');
  pending[0].resolve({ cmd: 'codex', args: [], cwd: '/tmp' });
  assert.equal((await second).plan.generation, secondGeneration);
});
test('a coordinator with no durable allocator refuses with a typed unavailable error, never a local/clock fallback', async () => {
  const coordinator = createLaunchPlanCoordinator({
    prepare: async () => ({ cmd: 'codex', args: [], cwd: '/tmp' }),
  });
  await assert.rejects(
    coordinator.reserveGeneration('session-no-allocator'),
    error => error instanceof LaunchPlanUnavailableError
      && error.code === LAUNCH_GENERATION_UNAVAILABLE_CODE
      && error.detail.sessionId === 'session-no-allocator',
  );
});
test('an allocator answer that is not strictly above the floor is a typed invalid refusal', async () => {
  const coordinator = createLaunchPlanCoordinator({
    prepare: async () => ({ cmd: 'codex', args: [], cwd: '/tmp' }),
    allocateGeneration: async ({ minimumGeneration }) => ({ generation: minimumGeneration }),
  });
  await assert.rejects(
    coordinator.reserveGeneration('session-invalid', 4),
    error => error instanceof LaunchPlanUnavailableError && error.code === LAUNCH_GENERATION_INVALID_CODE,
  );
  const nonInteger = createLaunchPlanCoordinator({
    prepare: async () => ({ cmd: 'codex', args: [], cwd: '/tmp' }),
    allocateGeneration: async () => ({ generation: '9' }),
  });
  await assert.rejects(
    nonInteger.reserveGeneration('session-invalid'),
    error => error instanceof LaunchPlanUnavailableError && error.code === LAUNCH_GENERATION_INVALID_CODE,
  );
});
test('a fresh coordinator over the same durable allocator continues the sequence (a restart must not re-mint a low generation)', async () => {
  const allocator = createFakeGenerationAllocator();
  const prepare = async (spec) => ({ cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} });
  const beforeRestart = createLaunchPlanCoordinator(coordinatorOptions(allocator, prepare));
  const gen1 = await beforeRestart.reserveGeneration('restart-session');
  assert.equal(gen1, 1);
  assert.equal((await beforeRestart.prepare('restart-session', gen1, { cmd: 'codex', cwd: '/repo' })).status, 'ready');

  // A CTM restart is a NEW coordinator over the SAME durable store.
  const afterRestart = createLaunchPlanCoordinator(coordinatorOptions(allocator, prepare));
  const gen2 = await afterRestart.reserveGeneration('restart-session');
  assert.equal(gen2, 2, 'the durable sequence survives the process that minted it');
  const plan = await afterRestart.prepare('restart-session', gen2, { cmd: 'codex', cwd: '/repo' });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.plan.generation, gen2);
});
test('out-of-order allocator responses never lower the remembered floor', async () => {
  const pending = [];
  const minimums = [];
  const coordinator = createLaunchPlanCoordinator({
    prepare: async () => ({ cmd: 'codex', args: [], cwd: '/tmp' }),
    allocateGeneration: ({ minimumGeneration }) => new Promise((resolve) => {
      minimums.push(minimumGeneration);
      pending.push(resolve);
    }),
  });
  const lateSmaller = coordinator.reserveGeneration('session-out-of-order');
  const earlyLarger = coordinator.reserveGeneration('session-out-of-order');
  assert.deepEqual(minimums, [0, 0], 'both in-flight allocations were asked before either answered');

  pending[1]({ generation: 9 });
  assert.equal(await earlyLarger, 9);
  pending[0]({ generation: 5 });
  assert.equal(await lateSmaller, 5, 'the late, smaller answer is still returned to its own caller');

  void coordinator.reserveGeneration('session-out-of-order');
  assert.equal(minimums[2], 9, 'the next allocation starts from the remembered MAXIMUM, not the late smaller answer');
});
test('prepare refuses a generation older than the latest reservation even with no state row', async () => {
  let workerCalls = 0;
  const allocator = createFakeGenerationAllocator();
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(allocator, async () => {
    workerCalls += 1;
    return { cmd: 'codex', args: [], cwd: '/tmp', projectEnv: {} };
  }));
  const gen1 = await coordinator.reserveGeneration('session-reserved');
  const gen2 = await coordinator.reserveGeneration('session-reserved');
  assert.equal(gen2, gen1 + 1);
  assert.deepEqual(
    await coordinator.prepare('session-reserved', gen1, { cmd: 'codex' }),
    { status: 'stale', generation: gen1 },
  );
  assert.equal(workerCalls, 0, 'a superseded reservation must never reach the worker');
  assert.equal(coordinator.markSpawning('session-reserved', gen1), false, 'a superseded generation cannot own spawn');
  assert.equal(coordinator.markLive('session-reserved', gen1), false, 'a superseded generation cannot become live');
});
test('a newer reservation suspends a prepare that is already awaiting the worker', async () => {
  let release;
  const allocator = createFakeGenerationAllocator();
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(allocator,
    () => new Promise((resolve) => { release = resolve; })));
  const gen1 = await coordinator.reserveGeneration('session-pending');
  const inFlight = coordinator.prepare('session-pending', gen1, { cmd: 'codex' });
  const gen2 = await coordinator.reserveGeneration('session-pending');
  assert.equal(gen2, gen1 + 1);
  release({ cmd: 'codex', args: [], cwd: '/tmp', projectEnv: {} });
  assert.deepEqual(await inFlight, { status: 'stale', generation: gen1 });
  assert.equal(coordinator.markSpawning('session-pending', gen1), false);
  assert.equal(coordinator.markLive('session-pending', gen1), false);
  assert.equal(coordinator.getState('session-pending').generation, gen1);
  assert.equal(coordinator.getState('session-pending').status, 'preparing', 'the superseded prepare never reaches a ready/live status');
});
test('launch coordinator returns a typed unavailable error and never calls a main-thread fallback', async () => {
  let calls = 0;
  const coordinator = createLaunchPlanCoordinator({
    prepare: async () => {
      calls += 1;
      throw new LaunchPlanUnavailableError('worker exited');
    },
  });
  await assert.rejects(
    coordinator.prepare('session-a', 1, { cmd: 'codex', args: [], cwd: '/tmp' }),
    error => error instanceof LaunchPlanUnavailableError && error.code === 'launch_preflight_unavailable',
  );
  assert.equal(calls, 1);
  assert.equal(coordinator.getState('session-a').status, 'failed');
});
test('launch worker timeout is typed and never falls back to caller-thread preparation', async () => {
  let terminated = 0;
  class SilentWorker extends EventEmitter {
    unref() {}
    postMessage() {}
    async terminate() { terminated += 1; return 0; }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: SilentWorker, requestTimeoutMs: 15 });
  try {
    await assert.rejects(
      pool.prepare({ sessionId: 'timeout-session', generation: 1 }),
      error => error instanceof LaunchPlanUnavailableError
        && error.code === 'launch_preflight_unavailable'
        && /timed out/i.test(error.message),
    );
    assert.equal(pool.getStatus().pending, 0);
    assert.equal(terminated, 1, 'a timed-out worker must be terminated, not left to poison later launches');
    assert.equal(pool.getStatus().restarting, true, 'worker recovery must be scheduled with backoff');
  } finally {
    await pool.close();
  }
});
test('a timed-out launch worker is replaced before a later request is dispatched', async () => {
  let workerCount = 0;
  class RecoveringWorker extends EventEmitter {
    constructor() {
      super();
      this.index = workerCount++;
      setImmediate(() => this.emit('online'));
    }
    unref() {}
    postMessage(message) {
      if (this.index === 0) return;
      setImmediate(() => this.emit('message', {
        type: 'result',
        requestId: message.requestId,
        result: { cmd: '/bin/sh', args: [], cwd: '/tmp' },
      }));
    }
    async terminate() { return 0; }
  }
  const pool = createLaunchPlanPool({
    WorkerImpl: RecoveringWorker,
    requestTimeoutMs: 15,
    restartBackoffMs: 10,
    restartBackoffMaxMs: 10,
  });
  try {
    await assert.rejects(pool.prepare({ sessionId: 'first', generation: 1 }), /timed out/i);
    // The restart backoff is a production timer (restartBackoffMs above); wait on the state it
    // produces — the replacement worker instance — instead of sleeping past it (hang guard).
    await waitFor(() => workerCount === 2, { label: 'the replacement launch worker is constructed' });
    const recovered = await pool.prepare({ sessionId: 'second', generation: 1 });
    assert.equal(recovered.cmd, '/bin/sh');
    assert.equal(workerCount, 2, 'the poisoned worker is not reused');
  } finally {
    await pool.close();
  }
});
test('interactive dispatches to the reserved slot while background is capped at poolSize-1', async () => {
  const instances = [];
  class TrackingWorker extends EventEmitter {
    constructor() {
      super();
      instances.push(this);
    }
    unref() {}
    postMessage(message) { this.lastMessage = message; }
    async terminate() { return 0; }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 2, requestTimeoutMs: 5000 });
  try {
    const bg1 = pool.prepare({ sessionId: 'bg1' }, { lane: 'background' });
    const bg2 = pool.prepare({ sessionId: 'bg2' }, { lane: 'background' });
    const interactive = pool.prepare({ sessionId: 'int1' }, { lane: 'interactive' });

    const status = pool.getStatus();
    assert.equal(status.busyBackground, 1, 'only one background item may occupy a slot with poolSize 2');
    assert.equal(status.busyInteractive, 1, 'interactive dispatches immediately to the reserved slot');
    assert.equal(status.queueDepth, 1, 'the second background item must wait, even though a slot is free');

    const bg1Instance = instances.find(i => i.lastMessage?.spec?.sessionId === 'bg1');
    const intInstance = instances.find(i => i.lastMessage?.spec?.sessionId === 'int1');
    assert.ok(bg1Instance, 'bg1 must have been dispatched to a worker');
    assert.ok(intInstance, 'int1 must have been dispatched to a worker');
    assert.notEqual(bg1Instance, intInstance, 'interactive and the running background item use different slots');

    // Freeing the busy background slot must let the queued second background
    // item dispatch — proving the reservation is a cap, not a lockout.
    bg1Instance.emit('message', {
      type: 'result',
      requestId: bg1Instance.lastMessage.requestId,
      result: { cmd: '/bin/sh', args: [], cwd: '/tmp' },
    });
    await bg1;
    assert.equal(pool.getStatus().busyBackground, 1, 'bg2 now occupies the freed slot');
    assert.equal(pool.getStatus().queueDepth, 0);

    const bg2Instance = instances.find(i => i.lastMessage?.spec?.sessionId === 'bg2');
    assert.ok(bg2Instance, 'bg2 must dispatch once bg1 completes');

    intInstance.emit('message', {
      type: 'result',
      requestId: intInstance.lastMessage.requestId,
      result: { cmd: '/bin/sh', args: [], cwd: '/tmp' },
    });
    await interactive;
    bg2Instance.emit('message', {
      type: 'result',
      requestId: bg2Instance.lastMessage.requestId,
      result: { cmd: '/bin/sh', args: [], cwd: '/tmp' },
    });
    await bg2;
  } finally {
    await pool.close();
  }
});
test('reserveInteractiveSlot option: explicit false restores full background concurrency at poolSize 2', async () => {
  class TrackingWorker extends EventEmitter {
    unref() {}
    postMessage(message) { this.lastMessage = message; }
    async terminate() { return 0; }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 2, reserveInteractiveSlot: false });
  try {
    const a1 = pool.prepare({ sessionId: 'a1' }, { lane: 'background' });
    const a2 = pool.prepare({ sessionId: 'a2' }, { lane: 'background' });
    a1.catch(() => {});
    a2.catch(() => {});
    const status = pool.getStatus();
    assert.equal(status.busyBackground, 2, 'reserveInteractiveSlot:false lets two background items occupy both slots concurrently');
    assert.equal(status.queueDepth, 0);
  } finally {
    await pool.close();
  }
});
test('reserveInteractiveSlot option: forcing it true at poolSize 1 is ignored — no reservation to make with only one slot, so background never deadlocks', async () => {
  // A constructor option that can
  // hard-deadlock background traffic is not acceptable to ship even if
  // unreachable by default. poolSize 1 has no second slot to reserve, so
  // `reserveInteractiveSlot:true` must be ignored there rather than taking
  // poolSize-1 === 0 literally (which an earlier version of this test
  // documented as an actual deadlock — that was the bug, not a documented
  // edge case).
  class TrackingWorker extends EventEmitter {
    unref() {}
    postMessage(message) { this.lastMessage = message; }
    async terminate() { return 0; }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, reserveInteractiveSlot: true, requestTimeoutMs: 200 });
  try {
    const background = pool.prepare({ sessionId: 'bg' }, { lane: 'background' });
    background.catch(() => {});
    assert.equal(pool.getStatus().busyBackground, 1, 'a background item must still dispatch at poolSize 1 even with reserveInteractiveSlot forced true');
    assert.equal(pool.getStatus().queueDepth, 0, 'it must not be stuck queued behind an unmakeable reservation');
  } finally {
    await pool.close();
  }
});
test('timeout message and detail report phase, queuedMs, runningMs for both a queued and a running request', async () => {
  class SilentWorker extends EventEmitter {
    unref() {}
    postMessage() {}
    async terminate() { return 0; }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: SilentWorker, poolSize: 1, requestTimeoutMs: 20 });
  try {
    const runningPromise = pool.prepare({ sessionId: 'running' });
    const queuedPromise = pool.prepare({ sessionId: 'queued' });

    // Both requests time out within the same ~20ms window (one running, one
    // still queued behind it) — attach both handlers via a single
    // Promise.allSettled call, synchronously, right after creating both
    // promises. Awaiting one rejection before the other's `.catch` is
    // attached lets the second one reject "unhandled" in the gap and fail
    // the test on unrelated async-activity grounds instead of the assertion.
    const [queuedResult, runningResult] = await Promise.allSettled([queuedPromise, runningPromise]);

    assert.equal(queuedResult.status, 'rejected');
    const queuedError = queuedResult.reason;
    assert.match(queuedError.message, /phase=queued, queuedMs=\d+, runningMs=\d+/);
    assert.ok(Object.isFrozen(queuedError.detail), 'error.detail must be frozen');
    assert.equal(queuedError.detail.phase, 'queued');
    assert.equal(typeof queuedError.detail.queuedMs, 'number');
    assert.equal(typeof queuedError.detail.runningMs, 'number');
    assert.equal(queuedError.detail.poolSize, 1);
    assert.equal(typeof queuedError.detail.queueDepth, 'number');
    for (const key of ['phase', 'queuedMs', 'runningMs', 'lastStep', 'lastElapsedMs', 'poolSize', 'queueDepth']) {
      assert.ok(key in queuedError.detail, `detail is missing key ${key}`);
    }

    assert.equal(runningResult.status, 'rejected');
    const runningError = runningResult.reason;
    assert.match(runningError.message, /phase=running, queuedMs=\d+, runningMs=\d+/);
    assert.equal(runningError.detail.phase, 'running');
  } finally {
    await pool.close();
  }
});
test('a queued (never dispatched) timeout retires and restarts no worker', async () => {
  // poolSize 1, both requests share the pool's single requestTimeoutMs
  // budget. Rather than rely on same-delay setTimeout FIFO ordering (an
  // implementation detail of Node's timer queue) to guarantee the running
  // item's deadline fires first, stagger the two pushes by a real gap so the
  // queued item's deadline is unambiguously later BY CONSTRUCTION. says
  // the queued path must never retire/restart a worker — so exactly one
  // restart (the running item's) is expected, not two.
  class SilentWorker extends EventEmitter {
    unref() {}
    postMessage() {}
    async terminate() { return 0; }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: SilentWorker, poolSize: 1, requestTimeoutMs: 20 });
  try {
    const runningPromise = pool.prepare({ sessionId: 'running' });
    await new Promise(resolve => setTimeout(resolve, 8));
    const queuedPromise = pool.prepare({ sessionId: 'queued' });
    const restartsBefore = pool.getStatus().restarts;
    assert.equal(restartsBefore, 0, 'no worker has failed yet');

    const [runningResult, queuedResult] = await Promise.allSettled([runningPromise, queuedPromise]);
    assert.equal(runningResult.status, 'rejected');
    assert.equal(runningResult.reason.detail.phase, 'running');
    assert.equal(queuedResult.status, 'rejected');
    assert.equal(queuedResult.reason.detail.phase, 'queued');

    assert.equal(
      pool.getStatus().restarts,
      restartsBefore + 1,
      'only the running item may retire/restart a worker — the queued item timing out must not add a second restart',
    );
  } finally {
    await pool.close();
  }
});
test('meta: 50 background + 5 interactive on poolSize 2 never starve or time out an interactive request', async () => {
  class DelayedWorker extends EventEmitter {
    unref() {}
    postMessage(message) {
      const isBackground = String(message.spec?.sessionId || '').startsWith('bg-');
      setTimeout(() => {
        this.emit('message', {
          type: 'result',
          requestId: message.requestId,
          result: { cmd: '/bin/sh', args: [], cwd: '/tmp' },
        });
      }, isBackground ? 100 : 2);
    }
    async terminate() { return 0; }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: DelayedWorker, poolSize: 2, requestTimeoutMs: 1000 });
  try {
    const backgroundPromises = [];
    let backgroundDone = 0;
    for (let i = 0; i < 50; i += 1) {
      backgroundPromises.push(pool.prepare({ sessionId: `bg-${i}` }, { lane: 'background' })
        .then(() => { backgroundDone += 1; }, () => { backgroundDone += 1; }));
    }
    const interactivePromises = [];
    for (let i = 0; i < 5; i += 1) {
      interactivePromises.push(pool.prepare({ sessionId: `int-${i}` }, { lane: 'interactive' }));
    }

    await Promise.all(interactivePromises);
    // Interactive requests jump the queue: by the time all five are done, at most
    // half of the 50 queued background requests may have finished ahead of them.
    assert.ok(backgroundDone <= 25, `interactive requests were starved behind background work: ${backgroundDone}/50 background requests finished first`);

    // Background items may legitimately queue past the 1000ms budget behind
    // each other (only poolSize-1 == 1 slot is ever available to them) — this
    // test only asserts interactive is never starved, so background outcomes
    // are drained without asserting pass/fail.
    await Promise.allSettled(backgroundPromises);
  } finally {
    await pool.close();
  }
});
test('normal launch planning reads published readiness without mutating config or caches', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-readonly-'));
  const fakeCodex = path.join(root, 'codex');
  fs.writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(fakeCodex, 0o755);
  const pool = createLaunchPlanPool({ requestTimeoutMs: 10_000 });
  const spec = {
    sessionId: 'readonly-session',
    generation: 1,
    cmd: 'codex',
    args: [],
    cwd: root,
    env: { HOME: root, PATH: root },
    homeDir: root,
    cliCacheFile: path.join(root, 'agent-cli-cache.json'),
    codexHome: path.join(root, '.codex'),
    memdaPort: 4863,
    skipProjectConfig: true,
  };
  try {
    await pool.prepare({ ...spec, maintenanceOnly: true });
    const before = snapshotTree(root);
    const plan = await pool.prepare({ ...spec, generation: 2 });
    const after = snapshotTree(root);

    assert.equal(plan.readinessGeneration > 0, true);
    assert.equal(plan.blockReason, null);
    assert.deepEqual(after, before, 'normal planning must not write or touch published configuration');
  } finally {
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('persistent launch worker resolves project configuration off the event loop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-plan-'));
  fs.writeFileSync(path.join(root, '.ctm.json'), JSON.stringify({ args: ['--project-flag'], env: { PLAN_TEST: 'yes' } }));
  const pool = createLaunchPlanPool();
  // The repo trust TRI-STATE is read on the MAIN thread at dispatch time and travels
  // with the request (the worker is a worker_threads.Worker with its own module registry, so it can
  // never read this setting). Pinning the module reader here is exactly what an admin write does; the
  // mutable holders let the controls below revoke the repo and turn enforcement off. The tri-state —
  // never a bare list — is what travels: `enforce:false` and `enforce:true` with an empty list are
  // opposite answers (contract rule 2), and the worker has to be able to tell them apart.
  const trusted = { list: [], enforce: true };
  trustedRepos.configure({
    getSetting: (key, fallback) => {
      if (key === trustedRepos.ENFORCE_KEY) return trusted.enforce;
      if (key === trustedRepos.SETTING_KEY) return trusted.list;
      return fallback;
    },
  });
  const spec = () => ({
    sessionId: 'session-a',
    generation: 4,
    cmd: '/bin/sh',
    args: ['-l'],
    cwd: root,
    env: { HOME: root, PATH: process.env.PATH || '' },
    skipProjectConfig: false,
    isRestore: true,
  });
  try {
    // Untrusted control: the same repo, the same `.ctm.json`, the same request — the project
    // `args`/`env` are execution and must not apply.
    const untrusted = await pool.prepare(spec());
    assert.deepEqual(untrusted.args, ['-l'], 'an untrusted repo contributes no project args');
    assert.deepEqual(untrusted.projectEnv, {}, 'and no project env');

    trusted.list = [fs.realpathSync(root)];
    const plan = await pool.prepare(spec());
    assert.equal(plan.cmd, '/bin/sh');
    assert.deepEqual(plan.args, ['-l', '--project-flag']);
    assert.equal(plan.intendedCwd, root);
    assert.deepEqual(plan.projectEnv, { PLAN_TEST: 'yes' });
    assert.equal(pool.getStatus().ready, true);
    assert.equal(pool.getStatus().pending, 0);

    // Revocation applies to the NEXT dispatch: the same request is refused again without a restart.
    trusted.list = [];
    const revoked = await pool.prepare(spec());
    assert.deepEqual(revoked.args, ['-l']);
    assert.deepEqual(revoked.projectEnv, {});

    // ...and turning enforcement OFF is the OTHER answer: the empty list no longer refuses, so the
    // project args apply again — the pre-change behaviour.
    trusted.enforce = false;
    const off = await pool.prepare(spec());
    assert.deepEqual(off.args, ['-l', '--project-flag'], 'with enforcement off the project args apply');
    assert.deepEqual(off.projectEnv, { PLAN_TEST: 'yes' });
  } finally {
    trustedRepos._reset();
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('dev-only MCP-free arm is applied by the launch worker per launch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wake-arm-'));
  const fakeClaude = path.join(root, 'claude');
  fs.writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(fakeClaude, 0o755);
  const pool = createLaunchPlanPool();
  try {
    const plan = await pool.prepare({
      sessionId: 'mcp-free-session',
      generation: 1,
      cmd: fakeClaude,
      args: ['--resume', 'abc'],
      cwd: root,
      env: { HOME: root, PATH: root },
      homeDir: root,
      skipProjectConfig: true,
      devInstance: true,
      wakeExperimentArm: 'mcp-free',
    });
    // The payload is `{"mcpServers":{}}`, not a bare `{}` — see the regression pin in
    // tests/lifecycle-wake-experiment.test.js for what the bare form does to the claude CLI.
    assert.deepEqual(plan.args, ['--strict-mcp-config', '--mcp-config={"mcpServers":{}}', '--resume', 'abc']);
    assert.deepEqual(plan.wakeExperiment, { arm: 'mcp-free', measurementOnly: true });

    const productionPlan = await pool.prepare({
      sessionId: 'production-session',
      generation: 1,
      cmd: fakeClaude,
      args: ['--resume', 'abc'],
      cwd: root,
      env: { HOME: root, PATH: root },
      homeDir: root,
      skipProjectConfig: true,
      devInstance: false,
      wakeExperimentArm: 'mcp-free',
    });
    // The dev-only wake arm never activates outside devInstance:true (unchanged), but this
    // launch is no longer untouched -- with no setting anywhere it now resolves the new default,
    // 'core' (not 'full'). This root's HOME has no ~/.claude.json, so CORE_MCP_SERVERS resolves to
    // zero servers; then adds the lead's ctm-chrome mount to that core profile, so
    // the map is exactly one server rather than empty.
    assert.equal(productionPlan.args[0], '--strict-mcp-config');
    assert.equal(productionPlan.args[1].startsWith('--mcp-config='), true, `the config is one inline token: ${JSON.stringify(productionPlan.args)}`);
    assert.equal(productionPlan.args.includes('--mcp-config'), false, 'never the bare variadic token');
    assert.deepEqual(productionPlan.args.slice(2), ['--resume', 'abc']);
    const productionServers = JSON.parse(productionPlan.args[1].slice('--mcp-config='.length)).mcpServers;
    assert.deepEqual(Object.keys(productionServers), ['ctm-chrome']);
    assert.equal(productionServers['ctm-chrome'].type, 'stdio');
    assert.ok(productionServers['ctm-chrome'].args.includes('--token-file'));
    assert.ok(
      productionServers['ctm-chrome'].args.some((a) => a.endsWith(path.join('chrome-door', 'tokens', 'production-session'))),
      'the mount names this session’s capability file',
    );
    assert.equal(productionPlan.mcpProfile, 'core');
    assert.equal(productionPlan.mcpProfileSource, 'default');
    assert.equal(productionPlan.wakeExperiment, null);
  } finally {
    await pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// -- merged pure-module cases ----------------------------------------------
// Covers warm-plan reuse and the two-worker pool (interactive lane always
// ahead of maintenance/background).

test('warm-plan reuse: an unchanged warmPlanInputs key skips the worker entirely', async () => {
  let prepareCalls = 0;
  const coordinator = createLaunchPlanCoordinator({
    allocateGeneration: createFakeGenerationAllocator().allocateGeneration,
    prepare: async (spec) => {
      prepareCalls += 1;
      return { cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} };
    },
  });
  const inputs = { transcriptMtimeMs: 1, transcriptSize: 2, cwd: '/repo', codexConfigMtimeMs: 0, cliVersionStamp: 'v1' };

  const first = await coordinator.prepare('s1', 1, { cmd: 'codex', cwd: '/repo', warmPlanInputs: inputs });
  assert.equal(first.status, 'ready');
  assert.equal(prepareCalls, 1);

  const gen2 = await coordinator.reserveGeneration('s1');
  const second = await coordinator.prepare('s1', gen2, { cmd: 'codex', cwd: '/repo', warmPlanInputs: inputs });
  assert.equal(second.status, 'ready');
  assert.equal(second.warm, true, 'the second activation must be served from the warm cache');
  assert.equal(prepareCalls, 1, 'the worker must not be called again for an unchanged warm key');
  assert.equal(second.plan.generation, gen2, 'the reused plan must carry the NEW generation, not the stale one');
});
test('warm-plan reuse: a changed input (e.g. cwd) is a guaranteed miss', async () => {
  let prepareCalls = 0;
  const coordinator = createLaunchPlanCoordinator({
    allocateGeneration: createFakeGenerationAllocator().allocateGeneration,
    prepare: async (spec) => {
      prepareCalls += 1;
      return { cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} };
    },
  });
  const baseInputs = { transcriptMtimeMs: 1, transcriptSize: 2, cwd: '/repo' };

  await coordinator.prepare('s1', 1, { cmd: 'codex', cwd: '/repo', warmPlanInputs: baseInputs });
  assert.equal(prepareCalls, 1);

  const gen2 = await coordinator.reserveGeneration('s1');
  const changed = await coordinator.prepare('s1', gen2, {
    cmd: 'codex', cwd: '/other', warmPlanInputs: { ...baseInputs, cwd: '/other' },
  });
  assert.equal(changed.status, 'ready');
  assert.equal(changed.warm, undefined);
  assert.equal(prepareCalls, 2, 'a changed invalidation input must re-run the worker');
});
test('warm-plan reuse: a different requested argv is a guaranteed miss (OpenCode restore keeps --session)', async () => {
  let prepareCalls = 0;
  const coordinator = createLaunchPlanCoordinator({
    allocateGeneration: createFakeGenerationAllocator().allocateGeneration,
    prepare: async (spec) => { prepareCalls += 1; return { cmd: spec.cmd, args: spec.args || [], cwd: spec.cwd, projectEnv: {} }; },
  });
  // An OpenCode tab has no CTM transcript, so these inputs are identical before and after its first prompt.
  const inputs = { transcriptMtimeMs: 0, transcriptSize: 0, cwd: '/repo', cliVersionStamp: 'v1' };
  await coordinator.prepare('s1', 1, { cmd: 'opencode', args: [], cwd: '/repo', warmPlanInputs: inputs });
  const gen2 = await coordinator.reserveGeneration('s1');
  const restore = await coordinator.prepare('s1', gen2, {
    cmd: 'opencode', args: ['--session', 'ses_a'], cwd: '/repo', warmPlanInputs: inputs,
  });
  assert.equal(restore.warm, undefined, 'a restore must not replay the fresh launch plan');
  assert.deepEqual(restore.plan.args, ['--session', 'ses_a']);
  assert.equal(prepareCalls, 2);
  const gen3 = await coordinator.reserveGeneration('s1');
  const again = await coordinator.prepare('s1', gen3, {
    cmd: 'opencode', args: ['--session', 'ses_a'], cwd: '/repo', warmPlanInputs: inputs,
  });
  assert.equal(again.warm, true, 'the same requested argv still reuses the warm plan');
  assert.equal(prepareCalls, 2);
});
test('warm-plan reuse is a no-op when warmPlanCacheEnabled is false', async () => {
  let prepareCalls = 0;
  const coordinator = createLaunchPlanCoordinator({
    warmPlanCacheEnabled: false,
    allocateGeneration: createFakeGenerationAllocator().allocateGeneration,
    prepare: async (spec) => { prepareCalls += 1; return { cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} }; },
  });
  const inputs = { transcriptMtimeMs: 1, transcriptSize: 2, cwd: '/repo' };
  await coordinator.prepare('s1', 1, { cmd: 'codex', cwd: '/repo', warmPlanInputs: inputs });
  const gen2 = await coordinator.reserveGeneration('s1');
  const second = await coordinator.prepare('s1', gen2, { cmd: 'codex', cwd: '/repo', warmPlanInputs: inputs });
  assert.equal(second.warm, undefined);
  assert.equal(prepareCalls, 2, 'disabling the cache must always recompute');
});
test('warm-plan reuse is skipped when the caller omits warmPlanInputs', async () => {
  let prepareCalls = 0;
  const coordinator = createLaunchPlanCoordinator({
    allocateGeneration: createFakeGenerationAllocator().allocateGeneration,
    prepare: async (spec) => { prepareCalls += 1; return { cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} }; },
  });
  await coordinator.prepare('s1', 1, { cmd: 'codex', cwd: '/repo' });
  const gen2 = await coordinator.reserveGeneration('s1');
  await coordinator.prepare('s1', gen2, { cmd: 'codex', cwd: '/repo' });
  assert.equal(prepareCalls, 2, 'no warmPlanInputs means always recompute (implicit opt-out)');
});
test('poolSize:2 runs two requests concurrently on two different worker instances', async () => {
  const workers = [];
  class TrackingWorker extends ControllableWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 2 });
  try {
    // restart-resume: poolSize >= 2 reserves one slot for
    // interactive traffic by default, so two BACKGROUND requests alone can no
    // longer occupy both slots — one of these must be interactive to exercise
    // genuine two-slot concurrency.
    const p1 = pool.prepare({ sessionId: 'a' }, { lane: 'interactive' });
    const p2 = pool.prepare({ sessionId: 'b' }, { lane: 'background' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workers.length, 2, 'two independent worker instances must be started');
    assert.equal(workers[0].posted.length, 1);
    assert.equal(workers[1].posted.length, 1);
    workers[0].respond(workers[0].posted[0].requestId, { cmd: 'a' });
    workers[1].respond(workers[1].posted[0].requestId, { cmd: 'b' });
    assert.deepEqual(await p1, { cmd: 'a' });
    assert.deepEqual(await p2, { cmd: 'b' });
  } finally {
    await pool.close();
  }
});
test('the interactive lane always drains ahead of the background lane once a slot frees', async () => {
  const workers = [];
  class TrackingWorker extends ControllableWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1 });
  try {
    // Occupy the single slot first so everything below queues behind it.
    const holder = pool.prepare({ sessionId: 'holder' }, { lane: 'background' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workers.length, 1);

    const bg1 = pool.prepare({ sessionId: 'bg-1' }, { lane: 'background' });
    const bg2 = pool.prepare({ sessionId: 'bg-2' }, { lane: 'background' });
    const fg1 = pool.prepare({ sessionId: 'fg-1' }, { lane: 'interactive' });
    await new Promise(resolve => setImmediate(resolve));

    // Free the slot — the queue should now dispatch fg-1 before bg-1/bg-2,
    // even though both background requests arrived first.
    workers[0].respond(workers[0].posted[0].requestId, { cmd: 'holder' });
    await holder;
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(workers.length, 1, 'the single slot is reused, not replaced');
    assert.equal(workers[0].posted.length, 2, 'exactly one more request must have been dispatched');
    assert.equal(workers[0].posted[1].spec.sessionId, 'fg-1', 'the interactive request must jump the background queue');

    workers[0].respond(workers[0].posted[1].requestId, { cmd: 'fg-1' });
    assert.deepEqual(await fg1, { cmd: 'fg-1' });

    workers[0].respond(workers[0].posted[2].requestId, { cmd: 'bg-1' });
    assert.deepEqual(await bg1, { cmd: 'bg-1' });
    workers[0].respond(workers[0].posted[3].requestId, { cmd: 'bg-2' });
    assert.deepEqual(await bg2, { cmd: 'bg-2' });
  } finally {
    await pool.close();
  }
});
test('a slot failure only rejects the request that slot was running, not other in-flight slots', async () => {
  const workers = [];
  class TrackingWorker extends ControllableWorker {
    constructor() { super(); workers.push(this); }
  }
  // reserveInteractiveSlot:false — both requests below are unlabeled/default
  // (background) lane, and the whole point of this test is that they are
  // BOTH already dispatched, concurrently, to two different slots BEFORE
  // either settles. Under the default reservation at poolSize 2, a
  // second background item stays queued instead — the assertions below would
  // still pass, but only because retireWorker's pump() dispatches the queued
  // p2 as a side effect of p1's failure, not because the slots were ever
  // concurrent. Disabling the reservation here keeps this test proving what
  // it says it proves (reservation semantics have their own sibling test
  // right below).
  const pool = createLaunchPlanPool({
    WorkerImpl: TrackingWorker, poolSize: 2, restartBackoffMs: 5, restartBackoffMaxMs: 5,
    reserveInteractiveSlot: false,
  });
  try {
    const p1 = pool.prepare({ sessionId: 'a' });
    const p2 = pool.prepare({ sessionId: 'b' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workers.length, 2);
    assert.equal(workers[1].posted.length, 1, 'p2 must already be dispatched to the second slot before slot0 ever fails');

    workers[0].emit('error', new Error('boom'));
    await assert.rejects(p1, /boom/);

    workers[1].respond(workers[1].posted[0].requestId, { cmd: 'b' });
    assert.deepEqual(await p2, { cmd: 'b' }, 'the healthy slot must be unaffected by the other slot dying');
  } finally {
    await pool.close();
  }
});
test('under the default reservation, a slot failure frees the slot for the background item still queued behind it', async () => {
  const workers = [];
  class TrackingWorker extends ControllableWorker {
    constructor() { super(); workers.push(this); }
  }
  // reserveInteractiveSlot defaults to true here (poolSize 2) —
  // this is the sibling of the test above: it proves the reservation itself,
  // where that one now proves concurrency with the reservation turned off.
  const pool = createLaunchPlanPool({
    WorkerImpl: TrackingWorker, poolSize: 2, restartBackoffMs: 5, restartBackoffMaxMs: 5,
  });
  try {
    const p1 = pool.prepare({ sessionId: 'a' }, { lane: 'background' });
    const p2 = pool.prepare({ sessionId: 'b' }, { lane: 'background' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workers.length, 2, 'both slots start a worker up front');
    assert.equal(workers[0].posted.length, 1, 'p1 dispatches to slot0 immediately');
    assert.equal(workers[1].posted.length, 0, 'p2 must stay queued — only poolSize-1=1 background slot is available by default');
    assert.equal(pool.getStatus().queueDepth, 1);

    workers[0].emit('error', new Error('boom'));
    await assert.rejects(p1, /boom/);

    // The failure frees slot0 (for restart, on backoff) and pump() also
    // dispatches the still-queued p2 to the OTHER, already-healthy slot1 —
    // proving the reservation is a cap on concurrent background occupancy,
    // not a permanent lockout of the second slot.
    assert.equal(workers[1].posted.length, 1, 'the queued background item dispatches to the still-healthy slot once one frees');
    workers[1].respond(workers[1].posted[0].requestId, { cmd: 'b' });
    assert.deepEqual(await p2, { cmd: 'b' });
  } finally {
    await pool.close();
  }
});
test('getStatus reports poolSize and queue depth', async () => {
  const pool = createLaunchPlanPool({ WorkerImpl: ControllableWorker, poolSize: 2 });
  try {
    const status = pool.getStatus();
    assert.equal(status.poolSize, 2);
    assert.equal(typeof status.queueDepth, 'number');
  } finally {
    await pool.close();
  }
});
test('the allocation callback maps the session id and passes the caller floor to the DB owner op', async () => {
  const { runtime, calls } = generationRuntime();
  assert.deepEqual(await runtime.allocateGeneration({ sessionId: 'ctm-1', minimumGeneration: 4 }), { generation: 5 });
  assert.deepEqual(calls, [{ op: 'reserveCodingSessionGeneration', payload: { ctmSessionId: 'ctm-1', minimumGeneration: 4 } }]);
  // No caller floor is the zero floor, never a clock value.
  assert.deepEqual(await runtime.allocateGeneration({ sessionId: 'ctm-1' }), { generation: 1 });
  assert.equal(calls[1].payload.minimumGeneration, 0);
});
test('the live session object raises the floor and never lowers it (undefined/null are absent)', async () => {
  const session = {
    id: 'ctm-live', _modelProcessGeneration: 257, _launchPlanGeneration: 300,
    _terminalLifecycleCounter: 12, _modelExecutionRecipe: { processGeneration: 301 },
  };
  assert.equal(sessionGenerationFloor(session), 301);
  const { runtime, calls } = generationRuntime({ getSession: (id) => (id === 'ctm-live' ? session : null) });
  assert.deepEqual(await runtime.allocateGeneration({ sessionId: 'ctm-live', minimumGeneration: 9 }), { generation: 302 });
  assert.equal(calls[0].payload.minimumGeneration, 301, 'the live session generation wins over the caller floor');
  assert.equal(sessionGenerationFloor({ id: 'fresh' }), 0);
  assert.equal(sessionGenerationFloor({ id: 'nulls', _modelProcessGeneration: null, _launchPlanGeneration: undefined }), 0);
  assert.equal(sessionGenerationFloor(null), 0);
});
test('a malformed PRESENT live generation refuses instead of being coerced to zero', async () => {
  for (const malformed of [-1, 1.5, Number.NaN, Infinity, '7', {}, []]) {
    assert.throws(
      () => sessionGenerationFloor({ id: 'bad', _modelProcessGeneration: malformed }),
      (error) => error instanceof CodingSessionGenerationError && error.code === 'coding_model_generation_invalid',
      `_modelProcessGeneration=${JSON.stringify(malformed)} must refuse`,
    );
  }
  assert.throws(
    () => sessionGenerationFloor({ id: 'bad-recipe', _modelExecutionRecipe: { processGeneration: -2 } }),
    (error) => error.code === 'coding_model_generation_invalid',
  );
  const { runtime, calls } = generationRuntime({ getSession: () => ({ id: 'bad', _launchPlanGeneration: -1 }) });
  await assert.rejects(runtime.allocateGeneration({ sessionId: 'bad' }), (error) => error.code === 'coding_model_generation_invalid');
  assert.deepEqual(calls, [], 'a malformed local floor must not reach the owner op at all');
});
test('an owner-op failure is typed unavailable and never falls back to a local counter or a clock', async () => {
  const { runtime } = generationRuntime({
    requestOwner: async () => { throw Object.assign(new Error('owner gone'), { code: 'ECONNRESET' }); },
  });
  await assert.rejects(
    runtime.allocateGeneration({ sessionId: 'ctm-down', minimumGeneration: 3 }),
    (error) => error instanceof CodingSessionGenerationError && error.code === 'coding_model_generation_unavailable'
      && error.cause?.message === 'owner gone',
  );
});
test('an owner answer that is not strictly above the floor is refused', async () => {
  const equal = generationRuntime({ requestOwner: async () => ({ generation: 4 }) });
  await assert.rejects(equal.runtime.allocateGeneration({ sessionId: 'ctm-x', minimumGeneration: 4 }), (error) => error.code === 'coding_model_generation_invalid');
  const stringy = generationRuntime({ requestOwner: async () => ({ generation: '5' }) });
  await assert.rejects(stringy.runtime.allocateGeneration({ sessionId: 'ctm-x', minimumGeneration: 4 }), (error) => error.code === 'coding_model_generation_invalid');
});
test('legacy attach owner: the spawn env and the session owner fields agree on one exact generation', () => {
  const provider = require('../lib/session-create/provider-process');
  const { buildAttachedModelOwner } = require('../lib/coding-session-generation-runtime');
  const built = buildAttachedModelOwner({
    sessionCreateProvider: provider, sessionId: 'attach-ctm', providerThreadId: 'attach-thread',
    generation: 4242, env: { HOME: '/tmp/home' },
  });
  assert.ok(built);
  const recipe = JSON.parse(built.env.CTM_MODEL_EXECUTION_RECIPE);
  assert.equal(recipe.ctmSessionId, 'attach-ctm');
  assert.equal(recipe.processGeneration, 4242);
  assert.equal(recipe.harness, 'claude-code');
  assert.equal(recipe.providerThreadId, 'attach-thread');
  assert.equal(built.env.CTM_MODEL_PROCESS_GENERATION, '4242');
  assert.equal(built.env.HOME, '/tmp/home', 'the base env survives');
  assert.deepEqual(built.owner, {
    _modelProcessGeneration: 4242, _launchPlanGeneration: 4242, _modelExecutionRecipe: recipe, _claudeSessionId: 'attach-thread',
  });
  // Missing/invalid inputs produce NO owner — the caller must refuse the attach rather than spawn.
  for (const input of [
    { providerThreadId: '', generation: 1 }, { providerThreadId: 'attach-thread', generation: 0 },
    { providerThreadId: 'attach-thread', generation: 1.5 }, { providerThreadId: null, generation: 1 },
    { providerThreadId: 'attach-thread', generation: 1, sessionId: '' },
  ]) {
    assert.equal(buildAttachedModelOwner({ sessionCreateProvider: provider, sessionId: 'attach-ctm', env: {}, ...input }), null, JSON.stringify(input));
  }
  assert.equal(buildAttachedModelOwner({ sessionCreateProvider: null, sessionId: 'attach-ctm', providerThreadId: 't', generation: 1, env: {} }), null);

  // The server wiring passes the provider to the runtime ONCE (server.js's
  // `sessionCreateProvider` dep), so the call site itself names no recipe machinery.
  const wired = createCodingSessionGenerationRuntime({ requestOwner: async () => ({ generation: 1 }), sessionCreateProvider: provider });
  const wiredOwner = wired.prepareAttachedModelOwner({ sessionId: 'attach-wired', providerThreadId: 'wired-thread', generation: 7, env: {} });
  assert.equal(wiredOwner.env.CTM_MODEL_PROCESS_GENERATION, '7');
  assert.equal(wiredOwner.owner._claudeSessionId, 'wired-thread');
  const unwired = createCodingSessionGenerationRuntime({ requestOwner: async () => ({ generation: 1 }) });
  assert.equal(unwired.prepareAttachedModelOwner({ sessionId: 'attach-wired', providerThreadId: 'wired-thread', generation: 7, env: {} }), null,
    'an unwired runtime must produce no owner rather than a partial one');
});
// -- strict floors and the captured-lifetime recheck -------------------

test('a malformed PRESENT caller floor is a typed invalid refusal, never a silent zero', async () => {
  const allocator = createFakeGenerationAllocator();
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(allocator, async () => ({ cmd: 'codex', args: [], cwd: '/tmp', projectEnv: {} })));
  for (const floor of ['3', 1.5, -1, Number.NaN, Infinity, null, {}, []]) {
    await assert.rejects(
      coordinator.reserveGeneration('session-floor', floor),
      (error) => error instanceof LaunchPlanUnavailableError && error.code === LAUNCH_GENERATION_INVALID_CODE,
      `floor=${JSON.stringify(floor)} must refuse rather than coerce to 0`,
    );
  }
  assert.deepEqual(allocator.calls, [], 'a malformed floor must never reach the allocator');
  // An ABSENT floor is still the zero floor, and an explicit valid floor still raises it.
  assert.equal(await coordinator.reserveGeneration('session-floor'), 1);
  assert.equal(await coordinator.reserveGeneration('session-floor', 5), 6);
});
test('prepare refuses a malformed generation as a typed invalid error before any state is written', async () => {
  let workerCalls = 0;
  const allocator = createFakeGenerationAllocator();
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(allocator, async () => { workerCalls += 1; return { cmd: 'codex', args: [], cwd: '/tmp', projectEnv: {} }; }));
  for (const generation of [0, -1, 1.5, '1', null, undefined, Infinity, Number.NaN]) {
    await assert.rejects(
      coordinator.prepare('session-bad-generation', generation, { cmd: 'codex' }),
      (error) => error instanceof LaunchPlanUnavailableError && error.code === LAUNCH_GENERATION_INVALID_CODE,
      `generation=${JSON.stringify(generation)} must refuse`,
    );
  }
  assert.equal(workerCalls, 0, 'a malformed generation must never reach the worker');
  assert.equal(coordinator.getState('session-bad-generation'), null, 'a malformed generation must not poison the remembered floor');
  assert.equal(coordinator.diagnostics().length, 0);
});
