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
// -- The durable allocation callback + the legacy-attach owner helper -----------------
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
// ---------------------------------------------------------------------------------------
// The PRIVATE successful-reservation receipt + the synchronous
// caller-side revalidation. The helper proves the captured lifetime current, resolves its
// promise, and only LATER does the caller's continuation run — a queued microtask can move the
// lifetime in that gap. The receipt (a module-private WeakMap entry, never a session/client
// flag) is what lets the caller re-prove the reservation synchronously before it mutates,
// prepares or spawns anything.
// ---------------------------------------------------------------------------------------

function receiptedSession() {
  return {
    id: 'ctm-receipt', cmd: 'codex',
    _providerResumeId: 'codex-thread-1', _claudeSessionId: 'claude-thread-1',
    agentSessionId: 'agent-1', sessionToken: 'token-1',
    _modelProcessGeneration: 7, _launchPlanGeneration: 7, _terminalLifecycleCounter: 3,
    _modelExecutionRecipe: { processGeneration: 7, providerThreadId: 'codex-thread-1' },
    ptyProcess: { modelProcessGeneration: 7, modelExecutionRecipe: { processGeneration: 7, providerThreadId: 'codex-thread-1' } },
  };
}
function receiptRuntime(sessions) {
  const calls = [];
  const runtime = createCodingSessionGenerationRuntime({
    getSession: (id) => sessions.get(id),
    requestOwner: async (op, payload) => { calls.push(op); return { generation: (payload.minimumGeneration || 0) + 1 }; },
  });
  return { runtime, calls };
}
// -- Explicit worker quiescence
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
function _settledFlag(promise) {
  const flag = { settled: false };
  promise.then(() => { flag.settled = true; }, () => { flag.settled = true; });
  return flag;
}
test('a cancelled reservation is still consumed: the next lifetime never reuses its number', async () => {
  const allocator = createFakeGenerationAllocator();
  const prepare = async () => ({ cmd: 'codex', args: [], cwd: '/tmp', projectEnv: {} });
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(allocator, prepare));
  const cancelled = await coordinator.reserveGeneration('session-cancelled');
  assert.equal(coordinator.markBlocked('session-cancelled', cancelled, 'cancelled'), true);
  const next = await coordinator.reserveGeneration('session-cancelled');
  assert.equal(next, cancelled + 1, 'a cancelled lifetime consumes its reservation');
  // A restart is a fresh coordinator over the same durable allocator: still no re-mint.
  const afterRestart = createLaunchPlanCoordinator(coordinatorOptions(allocator, prepare));
  assert.equal(await afterRestart.reserveGeneration('session-cancelled'), next + 1);
});
test('allocateGeneration refuses a malformed PRESENT minimum instead of defaulting to zero', async () => {
  const { runtime, calls } = generationRuntime();
  for (const minimumGeneration of ['4', 1.5, -1, Number.NaN, Infinity, null, {}]) {
    await assert.rejects(
      runtime.allocateGeneration({ sessionId: 'ctm-floor', minimumGeneration }),
      (error) => error instanceof CodingSessionGenerationError && error.code === 'coding_model_generation_invalid',
      `minimumGeneration=${JSON.stringify(minimumGeneration)} must refuse`,
    );
  }
  assert.deepEqual(calls, [], 'no malformed floor may reach the owner op');
  assert.deepEqual(await runtime.allocateGeneration({ sessionId: 'ctm-floor' }), { generation: 1 }, 'an absent floor is still the zero floor');
});
test('a replaced session or a create that gained a session during the await is a typed superseded refusal', async () => {
  const sessions = new Map();
  const original = { id: 'ctm-swap', cmd: 'claude', _modelProcessGeneration: 7 };
  sessions.set('ctm-swap', original);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const runtime = createCodingSessionGenerationRuntime({
    getSession: (id) => sessions.get(id),
    requestOwner: async (op, payload) => { await gate; return { generation: payload.minimumGeneration + 1 }; },
  });
  const inFlight = runtime.reserveSessionGeneration('ctm-swap', 3);
  sessions.set('ctm-swap', { id: 'ctm-swap', cmd: 'claude', _modelProcessGeneration: 8 });
  release();
  const reused = await inFlight;
  assert.equal(reused.ok, false);
  assert.equal(reused.code, 'coding_model_generation_superseded');

  // The create path has NO captured session, so a session appearing mid-await is equally refused.
  const creates = new Map();
  let releaseCreate;
  const createGate = new Promise((resolve) => { releaseCreate = resolve; });
  const createRuntime = createCodingSessionGenerationRuntime({
    getSession: (id) => creates.get(id),
    requestOwner: async (op, payload) => { await createGate; return { generation: payload.minimumGeneration + 1 }; },
  });
  const created = createRuntime.reserveSessionGeneration('ctm-new', 0);
  creates.set('ctm-new', { id: 'ctm-new', cmd: 'claude' });
  releaseCreate();
  const appeared = await created;
  assert.equal(appeared.ok, false);
  assert.equal(appeared.code, 'coding_model_generation_superseded');

  // An UNCHANGED lifetime still reserves normally.
  const stableSessions = new Map([['ctm-stable', { id: 'ctm-stable', cmd: 'claude', _modelProcessGeneration: 7 }]]);
  const stable = createCodingSessionGenerationRuntime({
    getSession: (id) => stableSessions.get(id),
    requestOwner: async (op, payload) => ({ generation: payload.minimumGeneration + 1 }),
  });
  assert.deepEqual(await stable.reserveSessionGeneration('ctm-stable', 3), { ok: true, generation: 8 });
});
test('suppliedPlanGeneration: only undefined/null are absent, every present plan must carry this exact session and a positive generation', () => {
  const { runtime } = generationRuntime();
  assert.deepEqual(runtime.suppliedPlanGeneration(undefined, 'ctm-s'), { ok: true, generation: 0 });
  assert.deepEqual(runtime.suppliedPlanGeneration(null, 'ctm-s'), { ok: true, generation: 0 });
  assert.deepEqual(runtime.suppliedPlanGeneration({ generation: 9, sessionId: 'ctm-s' }, 'ctm-s'), { ok: true, generation: 9 });
  for (const plan of [
    // Falsy PRESENT values are not "absent" — they are malformed.
    false, 0, '', Number.NaN,
    // Not an object at all.
    'plan', 7, true,
    // An array is not a plan.
    [],
    // Missing / malformed identity.
    { generation: 9 }, { generation: 9, sessionId: '' }, { generation: 9, sessionId: null },
    { generation: 9, sessionId: 'ctm-s ' }, { generation: 9, sessionId: 'ctm-s-other' },
    // Missing / malformed generation.
    { sessionId: 'ctm-s' }, { generation: 0, sessionId: 'ctm-s' }, { generation: -3, sessionId: 'ctm-s' },
    { generation: 1.5, sessionId: 'ctm-s' }, { generation: '9', sessionId: 'ctm-s' },
    { generation: Infinity, sessionId: 'ctm-s' }, { generation: Number.MAX_SAFE_INTEGER + 2, sessionId: 'ctm-s' },
  ]) {
    const result = runtime.suppliedPlanGeneration(plan, 'ctm-s');
    assert.equal(result.ok, false, `${JSON.stringify(plan) ?? String(plan)} must refuse`);
    assert.equal(result.code, 'coding_model_generation_invalid');
    assert.ok(result.message.length > 0);
  }
  // A plan is never accepted for a caller with no identity of its own.
  assert.equal(runtime.suppliedPlanGeneration({ generation: 9, sessionId: 'ctm-s' }, '').ok, false);
  assert.equal(runtime.suppliedPlanGeneration({ generation: 9, sessionId: 'ctm-s' }, null).ok, false);
});
test('an in-place identity or recipe change during the allocation await is refused and nothing is prepared under it', async () => {
  const cases = [
    ['a codex _providerResumeId change while _claudeSessionId is also present', (session) => { session._providerResumeId = 'codex-thread-2'; }],
    ['a claude _claudeSessionId change', (session) => { session._claudeSessionId = 'claude-thread-2'; }],
    ['an agentSessionId change', (session) => { session.agentSessionId = 'agent-2'; }],
    ['a sessionToken change', (session) => { session.sessionToken = 'token-2'; }],
    ['an in-place session recipe mutation', (session) => { session._modelExecutionRecipe.processGeneration = 9; }],
    ['an in-place session recipe thread mutation', (session) => { session._modelExecutionRecipe.providerThreadId = 'other-thread'; }],
    ['an in-place adapter generation mutation', (session) => { session.ptyProcess.modelProcessGeneration = 8; }],
    ['an in-place adapter recipe mutation', (session) => { session.ptyProcess.modelExecutionRecipe.providerThreadId = 'other-thread'; }],
  ];
  for (const [label, mutate] of cases) {
    const session = {
      id: 'ctm-capture', cmd: 'codex',
      _providerResumeId: 'codex-thread-1', _claudeSessionId: 'claude-thread-1',
      agentSessionId: 'agent-1', sessionToken: 'token-1',
      _modelProcessGeneration: 7, _launchPlanGeneration: 7, _terminalLifecycleCounter: 3,
      createdAt: 1234,
      _modelExecutionRecipe: { processGeneration: 7, providerThreadId: 'codex-thread-1' },
      ptyProcess: { modelProcessGeneration: 7, modelExecutionRecipe: { processGeneration: 7, providerThreadId: 'codex-thread-1' } },
    };
    const calls = [];
    const runtime = createCodingSessionGenerationRuntime({
      getSession: (id) => (id === session.id ? session : null),
      requestOwner: async (op, payload) => { calls.push({ op, payload }); mutate(session); return { generation: payload.minimumGeneration + 1 }; },
    });
    const result = await runtime.reserveSessionGeneration(session.id, 3);
    assert.equal(result.ok, false, `${label}: must refuse`);
    assert.equal(result.code, 'coding_model_generation_superseded', `${label}: typed superseded refusal`);
    assert.equal(calls.length, 1, `${label}: the reservation itself still happened once`);
  }

  // Positive control: an unchanged lifetime reserves normally.
  const stable = {
    id: 'ctm-capture-ok', cmd: 'codex', _providerResumeId: 'codex-thread-1', _claudeSessionId: 'claude-thread-1',
    _modelProcessGeneration: 7, _modelExecutionRecipe: { processGeneration: 7, providerThreadId: 'codex-thread-1' },
    ptyProcess: { modelProcessGeneration: 7, modelExecutionRecipe: { processGeneration: 7, providerThreadId: 'codex-thread-1' } },
  };
  const okRuntime = createCodingSessionGenerationRuntime({
    getSession: (id) => (id === stable.id ? stable : null),
    requestOwner: async (op, payload) => ({ generation: payload.minimumGeneration + 1 }),
  });
  assert.equal((await okRuntime.reserveSessionGeneration(stable.id, 3)).ok, true);
});
test('a typed owner-op refusal reaches reserveSessionGeneration unchanged through the real coordinator', async () => {
  const typed = (code, message) => Object.assign(new Error(message), { code });
  const wire = (thrown) => {
    const runtime = createCodingSessionGenerationRuntime({
      getSession: () => null,
      requestOwner: async () => { throw thrown; },
    });
    const coordinator = createLaunchPlanCoordinator({
      prepare: async () => ({ cmd: 'codex', args: [], cwd: '/tmp', projectEnv: {} }),
      allocateGeneration: (request) => runtime.allocateGeneration(request),
    });
    const wired = createCodingSessionGenerationRuntime({
      getSession: () => null,
      requestOwner: async () => { throw thrown; },
      reserve: (sessionId, minimumGeneration) => coordinator.reserveGeneration(sessionId, minimumGeneration),
    });
    return { runtime, wired };
  };

  const invalid = typed('coding_model_generation_invalid', 'minimumGeneration must be a non-negative safe integer');
  const invalidWired = wire(invalid);
  await assert.rejects(
    invalidWired.runtime.allocateGeneration({ sessionId: 'ctm-typed' }),
    (error) => error === invalid,
    'the raw owner-op invalid error itself must not be wrapped',
  );
  const invalidResult = await invalidWired.wired.reserveSessionGeneration('ctm-typed');
  assert.equal(invalidResult.ok, false);
  assert.equal(invalidResult.code, 'coding_model_generation_invalid', 'invalid must survive the coordinator and the runtime');

  const unavailable = typed('coding_model_generation_unavailable', 'owner gone');
  const unavailableResult = await wire(unavailable).wired.reserveSessionGeneration('ctm-typed');
  assert.equal(unavailableResult.ok, false);
  assert.equal(unavailableResult.code, 'coding_model_generation_unavailable');

  // An UNKNOWN driver error is still mapped to the unavailable code.
  const driver = typed('ECONNRESET', 'socket hang up');
  const driverResult = await wire(driver).wired.reserveSessionGeneration('ctm-typed');
  assert.equal(driverResult.ok, false);
  assert.equal(driverResult.code, 'coding_model_generation_unavailable');
});
test('prepareAttachedLaunch reserves, re-proves the captured lifetime, and only then builds the owner', async () => {
  const provider = require('../lib/session-create/provider-process');
  const sessions = new Map([['attach-ctm', { id: 'attach-ctm', cmd: 'claude', _modelProcessGeneration: 4 }]]);
  const calls = [];
  const runtime = createCodingSessionGenerationRuntime({
    sessionCreateProvider: provider, getSession: (id) => sessions.get(id),
    requestOwner: async (op, payload) => { calls.push({ op, payload }); return { generation: payload.minimumGeneration + 1 }; },
  });
  const reserved = await runtime.prepareAttachedLaunch({ sessionId: 'attach-ctm', providerThreadId: 'attach-thread', env: { HOME: '/tmp/home' } });
  assert.equal(reserved.ok, true);
  assert.equal(reserved.generation, 5);
  assert.equal(reserved.env.CTM_MODEL_PROCESS_GENERATION, '5');
  assert.equal(reserved.owner._claudeSessionId, 'attach-thread');
  assert.equal(calls[0].payload.ctmSessionId, 'attach-ctm');
  // A malformed input never produces a partial owner.
  const missingThread = await runtime.prepareAttachedLaunch({ sessionId: 'attach-ctm', providerThreadId: '', env: {} });
  assert.equal(missingThread.ok, false);
  assert.equal(missingThread.code, 'coding_model_generation_invalid');
});
// ---------------------------------------------------------------------------------------
// The same-generation REPREPARE contract. Both ordinary
// transcript-rung retries deliberately prepare twice under ONE lifetime generation, so the
// coordinator admits a second preparation of the same generation — but ONLY as an explicit
// replacement of the current `ready` attempt, proved by handing the plan being replaced back.
// ---------------------------------------------------------------------------------------

test('a same-generation reprepare replaces the current ready attempt and returns the SECOND plan under the ONE allocation', async () => {
  const allocator = createFakeGenerationAllocator();
  let workerCalls = 0;
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(allocator, async (spec) => {
    workerCalls += 1;
    return { cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {}, prepareIndex: workerCalls };
  }));
  const generation = await coordinator.reserveGeneration('session-rung');
  assert.equal(allocator.calls.length, 1);
  const first = await coordinator.prepare('session-rung', generation, { cmd: 'codex', cwd: '/repo' });
  assert.equal(first.status, 'ready');
  const second = await coordinator.prepare('session-rung', generation, { cmd: 'codex', cwd: '/repo' }, { replacesPlan: first.plan });
  assert.equal(second.status, 'ready');
  assert.equal(second.plan.prepareIndex, 2, 'the SECOND preparation is the one handed back');
  assert.notEqual(second.plan, first.plan, 'the replacement is a new frozen plan, not the replaced object');
  assert.equal(allocator.calls.length, 1, 'a reprepare never reserves a second generation');
  assert.equal(workerCalls, 2, 'the replacement really reaches the planner again');
  assert.equal(coordinator.getState('session-rung').plan, second.plan);
  assert.equal(coordinator.getState('session-rung').status, 'ready');
});
test('an ordinary duplicate same-generation prepare stays stale, and only the genuine current plan is a replacement proof', async () => {
  let workerCalls = 0;
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(createFakeGenerationAllocator(), async (spec) => {
    workerCalls += 1;
    return { cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {}, prepareIndex: workerCalls };
  }));
  const generation = await coordinator.reserveGeneration('session-dup');
  const first = await coordinator.prepare('session-dup', generation, { cmd: 'codex', cwd: '/repo' });

  assert.deepEqual(await coordinator.prepare('session-dup', generation, { cmd: 'codex', cwd: '/repo' }), { status: 'stale', generation });
  assert.deepEqual(
    await coordinator.prepare('session-dup', generation, { cmd: 'codex', cwd: '/repo' }, { replacesPlan: JSON.parse(JSON.stringify(first.plan)) }),
    { status: 'stale', generation },
    'a JSON round trip (what a worker or client can produce) carries no attempt',
  );
  assert.deepEqual(
    await coordinator.prepare('session-dup', generation, { cmd: 'codex', cwd: '/repo' }, {
      replacesPlan: { cmd: 'codex', args: [], cwd: '/repo', sessionId: 'session-dup', generation },
    }),
    { status: 'stale', generation },
    'a plan REBUILT from its enumerable fields (a worker payload) carries no attempt',
  );
  assert.equal(workerCalls, 1, 'no stale/duplicate call may reach the planner');
  assert.equal((await coordinator.prepare('session-dup', generation, { cmd: 'codex', cwd: '/repo' }, { replacesPlan: first.plan })).status, 'ready');
  assert.equal(workerCalls, 2);
});
test('a replacement is refused once the attempt is spawning or live, not just while ready', async () => {
  for (const stage of ['spawning', 'live']) {
    const coordinator = createLaunchPlanCoordinator(coordinatorOptions(createFakeGenerationAllocator(), async (spec) => ({ cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} })));
    const generation = await coordinator.reserveGeneration(`session-${stage}`);
    const ready = await coordinator.prepare(`session-${stage}`, generation, { cmd: 'codex', cwd: '/repo' });
    assert.equal(coordinator.markSpawning(`session-${stage}`, generation, ready.plan), true);
    if (stage === 'live') assert.equal(coordinator.markLive(`session-${stage}`, generation, ready.plan), true);
    assert.deepEqual(
      await coordinator.prepare(`session-${stage}`, generation, { cmd: 'codex', cwd: '/repo' }, { replacesPlan: ready.plan }),
      { status: 'stale', generation },
      `a ${stage} attempt is no longer replaceable`,
    );
    assert.equal(coordinator.getState(`session-${stage}`).status, stage, 'the refused replacement changed no state');
  }
});
test('a replaced plan can never spawn, go live, block or fail — the current one can', async () => {
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(createFakeGenerationAllocator(), async (spec) => ({ cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} })));
  const generation = await coordinator.reserveGeneration('session-old-plan');
  const first = await coordinator.prepare('session-old-plan', generation, { cmd: 'codex', cwd: '/repo' });
  const second = await coordinator.prepare('session-old-plan', generation, { cmd: 'codex', cwd: '/repo' }, { replacesPlan: first.plan });
  assert.equal(coordinator.markSpawning('session-old-plan', generation, first.plan), false);
  assert.equal(coordinator.markLive('session-old-plan', generation, first.plan), false);
  assert.equal(coordinator.markBlocked('session-old-plan', generation, 'launch_blocked', first.plan), false);
  assert.equal(coordinator.markFailed('session-old-plan', generation, 'launch_plan_failed', first.plan), false);
  assert.equal(coordinator.getState('session-old-plan').plan, second.plan, 'the replaced attempt moved nothing at all');
  assert.equal(coordinator.markSpawning('session-old-plan', generation, second.plan), true);
  assert.equal(coordinator.markLive('session-old-plan', generation, second.plan), true);
});
test('a planless transition is only ever allowed for the latest reserved generation', async () => {
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(createFakeGenerationAllocator(), async (spec) => ({ cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} })));
  const generation = await coordinator.reserveGeneration('session-planless');
  // A cancelled reservation that never prepared may still be blocked, but never spawn or go live.
  assert.equal(coordinator.markSpawning('session-planless', generation), false);
  assert.equal(coordinator.markLive('session-planless', generation), false);
  assert.equal(coordinator.markBlocked('session-planless', generation + 40, 'launch_blocked'), false, 'an arbitrary unreserved generation can never own a transition');
  assert.equal(coordinator.markFailed('session-planless', generation + 1, 'launch_plan_failed'), false);
  assert.equal(coordinator.markBlocked('session-planless', generation, 'launch_blocked'), true);
});
test('an omitted/null-plan blocked or failed transition cannot move a generation that ever admitted an attempt', async () => {
  const build = () => createLaunchPlanCoordinator(coordinatorOptions(createFakeGenerationAllocator(), async (spec) => ({ cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} })));
  const spec = { cmd: 'codex', cwd: '/repo' };

  // (a) Cancelled BEFORE any prepare: the latest reservation may still be blocked planless.
  const cancelled = build();
  const cancelledGeneration = await cancelled.reserveGeneration('cancelled-before-prepare');
  assert.equal(cancelled.markBlocked('cancelled-before-prepare', cancelledGeneration, 'launch_blocked'), true);

  // (b) Every stage that ever ADMITTED an attempt owns its generation: a planless call can no
  // longer overwrite it, and an explicit null plan is exactly as powerless as an omitted one.
  for (const stage of ['ready', 'spawning', 'live']) {
    const coordinator = build();
    const id = `admitted-${stage}`;
    const generation = await coordinator.reserveGeneration(id);
    const ready = await coordinator.prepare(id, generation, spec);
    if (stage !== 'ready') assert.equal(coordinator.markSpawning(id, generation, ready.plan), true);
    if (stage === 'live') assert.equal(coordinator.markLive(id, generation, ready.plan), true);
    assert.equal(coordinator.markBlocked(id, generation, 'launch_blocked'), false, `${stage}: an omitted plan must not block an admitted attempt`);
    assert.equal(coordinator.markFailed(id, generation, 'launch_plan_failed', null), false, `${stage}: an explicit null plan is equally powerless`);
    assert.equal(coordinator.getState(id).status, stage, `${stage}: the admitted attempt still owns the state`);
    // The plan-carrying form is the only way to move it.
    assert.equal(coordinator.markBlocked(id, generation, 'launch_blocked', ready.plan), true);
    assert.equal(coordinator.getState(id).status, 'blocked');
  }

  // (c) A REPLACEMENT attempt keeps the generation admitted: the superseded plan is refused and a
  // planless call is too, while the replacement still works.
  const replacing = build();
  const firstGeneration = await replacing.reserveGeneration('replaced-attempt');
  const firstPlan = (await replacing.prepare('replaced-attempt', firstGeneration, spec)).plan;
  const secondPlan = (await replacing.prepare('replaced-attempt', firstGeneration, spec, { replacesPlan: firstPlan })).plan;
  assert.equal(replacing.markFailed('replaced-attempt', firstGeneration, 'launch_plan_failed'), false);
  assert.equal(replacing.markBlocked('replaced-attempt', firstGeneration, 'launch_blocked', firstPlan), false, 'the replaced plan is no longer the current attempt');
  assert.equal(replacing.markBlocked('replaced-attempt', firstGeneration, 'launch_blocked', secondPlan), true);

  // (d) An attempt ADMITTED but still awaiting its worker already owns the generation.
  let release;
  const gated = createLaunchPlanCoordinator({
    allocateGeneration: createFakeGenerationAllocator().allocateGeneration,
    prepare: () => new Promise((resolve) => { release = resolve; }),
  });
  const gatedGeneration = await gated.reserveGeneration('in-flight-attempt');
  const inFlight = gated.prepare('in-flight-attempt', gatedGeneration, spec);
  assert.equal(gated.markBlocked('in-flight-attempt', gatedGeneration, 'launch_blocked'), false, 'a preparing attempt owns the generation');
  assert.equal(gated.markFailed('in-flight-attempt', gatedGeneration, 'launch_plan_failed'), false);
  release({ cmd: 'codex', args: [], cwd: '/repo', projectEnv: {} });
  assert.equal((await inFlight).status, 'ready');
  assert.equal(gated.getState('in-flight-attempt').status, 'ready');
});
test('a newer reservation supersedes every attempt of the older generation', async () => {
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(createFakeGenerationAllocator(), async (spec) => ({ cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} })));
  const generation = await coordinator.reserveGeneration('session-superseded');
  const ready = await coordinator.prepare('session-superseded', generation, { cmd: 'codex', cwd: '/repo' });
  const next = await coordinator.reserveGeneration('session-superseded');
  assert.equal(next, generation + 1);
  assert.equal(coordinator.markSpawning('session-superseded', generation, ready.plan), false);
  assert.equal(coordinator.markLive('session-superseded', generation, ready.plan), false);
  assert.equal(coordinator.markBlocked('session-superseded', generation, 'launch_blocked', ready.plan), false);
  assert.equal(coordinator.markFailed('session-superseded', generation, 'launch_plan_failed', ready.plan), false);
  assert.deepEqual(
    await coordinator.prepare('session-superseded', generation, { cmd: 'codex', cwd: '/repo' }, { replacesPlan: ready.plan }),
    { status: 'stale', generation },
    'a newer reservation supersedes the replaceable attempt too',
  );
  assert.equal(coordinator.markSpawning('session-superseded', next), false, 'the newer reservation has no prepared plan to spawn');
});
test('a trusted object-spread copy of a plan keeps the current attempt (rebindCodexForkLaunchPlan), a rebuilt one does not', async () => {
  const coordinator = createLaunchPlanCoordinator(coordinatorOptions(createFakeGenerationAllocator(), async (spec) => ({ cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {} })));
  const generation = await coordinator.reserveGeneration('session-fork-spread');
  const ready = await coordinator.prepare('session-fork-spread', generation, { cmd: 'codex', args: ['resume', 'thread-a'], cwd: '/repo' });
  // lib/launch-model-override.js's rebindCodexForkLaunchPlan returns `{ ...launchPlan, args, resume }`
  // — an own-property spread, so the opaque attempt survives by identity.
  const spread = { ...ready.plan, args: ['resume', 'thread-b'] };
  assert.equal(coordinator.markSpawning('session-fork-spread', generation, spread), true, 'a trusted spread keeps the current attempt');
  assert.equal(coordinator.markLive('session-fork-spread', generation, spread), true);
  // A plan reconstructed from its enumerable JSON fields has no attempt at all.
  const rebuilt = { ...JSON.parse(JSON.stringify(ready.plan)) };
  assert.equal(coordinator.markLive('session-fork-spread', generation, rebuilt), false);
});
test('an explicit reprepare bypasses the warm-plan cache even when the warm key is unchanged', async () => {
  let workerCalls = 0;
  const coordinator = createLaunchPlanCoordinator({
    allocateGeneration: createFakeGenerationAllocator().allocateGeneration,
    prepare: async (spec) => {
      workerCalls += 1;
      return { cmd: spec.cmd, args: [], cwd: spec.cwd, projectEnv: {}, prepareIndex: workerCalls };
    },
  });
  const warmPlanInputs = { transcriptMtimeMs: 1, transcriptSize: 2, cwd: '/repo' };
  const first = await coordinator.prepare('session-warm-replace', 1, { cmd: 'codex', cwd: '/repo', warmPlanInputs });
  assert.equal(first.status, 'ready');
  assert.equal(workerCalls, 1);
  const replacement = await coordinator.prepare(
    'session-warm-replace', 1, { cmd: 'codex', cwd: '/repo', warmPlanInputs }, { replacesPlan: first.plan },
  );
  assert.equal(replacement.status, 'ready');
  assert.equal(replacement.warm, undefined, 'an explicit replacement is never served from the cache');
  assert.equal(workerCalls, 2, 'the replacement re-runs the planner');
  assert.equal(replacement.plan.prepareIndex, 2);
});
test('a receipted reservation revalidates while the captured lifetime holds and refuses typed once it moves', async () => {
  const cases = [
    ['a codex _providerResumeId change while _claudeSessionId is also present', (s) => { s._providerResumeId = 'moved'; }],
    ['a claude _claudeSessionId change', (s) => { s._claudeSessionId = 'moved'; }],
    ['an agentSessionId change', (s) => { s.agentSessionId = 'moved'; }],
    ['a sessionToken change', (s) => { s.sessionToken = 'moved'; }],
    ['a cmd (canonical agent-type) change', (s) => { s.cmd = 'claude'; }],
    ['a _modelProcessGeneration change', (s) => { s._modelProcessGeneration = 8; }],
    ['a _launchPlanGeneration change', (s) => { s._launchPlanGeneration = 8; }],
    ['a _terminalLifecycleCounter change', (s) => { s._terminalLifecycleCounter = 4; }],
    ['an in-place session recipe mutation', (s) => { s._modelExecutionRecipe.providerThreadId = 'other'; }],
    ['an adapter generation change', (s) => { s.ptyProcess.modelProcessGeneration = 8; }],
    ['an in-place adapter recipe mutation', (s) => { s.ptyProcess.modelExecutionRecipe.providerThreadId = 'other'; }],
  ];
  for (const [label, move] of cases) {
    const session = receiptedSession();
    const sessions = new Map([[session.id, session]]);
    const { runtime, calls } = receiptRuntime(sessions);
    const result = await runtime.reserveSessionGeneration(session.id, 0);
    assert.equal(result.ok, true, label);
    assert.equal(runtime.revalidateReservation(result), result, `${label}: an unchanged lifetime revalidates to the SAME receipted object`);
    move(session);
    const refused = runtime.revalidateReservation(result);
    assert.equal(refused.ok, false, label);
    assert.equal(refused.code, 'coding_model_generation_superseded', `${label}: typed superseded`);
    assert.equal(calls.length, 1, `${label}: revalidation itself performs no owner request`);
  }
});
test('a removed or replaced lifetime revalidates to a typed superseded refusal, never a null dereference', async () => {
  for (const mode of ['removed', 'replaced']) {
    const session = receiptedSession();
    const sessions = new Map([[session.id, session]]);
    const { runtime, calls } = receiptRuntime(sessions);
    const result = await runtime.reserveSessionGeneration(session.id, 0);
    assert.equal(result.ok, true, mode);
    if (mode === 'removed') sessions.delete(session.id);
    else sessions.set(session.id, receiptedSession());
    const refused = runtime.revalidateReservation(result);
    assert.equal(refused.ok, false, `${mode}: must refuse`);
    assert.equal(refused.code, 'coding_model_generation_superseded', `${mode}: typed superseded`);
    assert.equal(calls.length, 1, `${mode}: no new reservation`);
  }
  // A create that had NO session keeps revalidating while none appears — and refuses the moment
  // one does (a brand-new lifetime must never inherit someone else's reservation).
  const sessions = new Map();
  const { runtime } = receiptRuntime(sessions);
  const result = await runtime.reserveSessionGeneration('ctm-new-lifetime', 0);
  assert.equal(result.ok, true);
  assert.equal(runtime.revalidateReservation(result), result, 'still no session: the reservation is untouched');
  sessions.set('ctm-new-lifetime', receiptedSession());
  const refused = runtime.revalidateReservation(result);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'coding_model_generation_superseded');
});
test('a copied or fabricated success object mints no authority, and a typed failure passes through unchanged', async () => {
  const session = receiptedSession();
  const sessions = new Map([[session.id, session]]);
  const { runtime, calls } = receiptRuntime(sessions);
  const result = await runtime.reserveSessionGeneration(session.id, 0);
  assert.equal(result.ok, true);
  const forgeries = [
    { ...result },
    { ok: true, generation: result.generation },
    JSON.parse(JSON.stringify(result)),
    Object.freeze({ ok: true, generation: result.generation }),
    { ok: true, generation: 4242 },
    { ok: false, code: 'all_good_honest' },
    {},
    null, undefined, 'ok', 7, [],
  ];
  for (const forged of forgeries) {
    const checked = runtime.revalidateReservation(forged);
    assert.equal(checked.ok, false, `forged ${JSON.stringify(forged) ?? String(forged)} must mint nothing`);
    assert.equal(checked.code, 'coding_model_generation_invalid');
  }
  assert.equal(calls.length, 1, 'no forgery attempt issues an owner request');

  // A legitimate typed failure keeps its own code: revalidation is not a second failure path.
  const typed = Object.assign(new Error('owner gone'), { code: 'coding_model_generation_unavailable' });
  const failing = createCodingSessionGenerationRuntime({ getSession: () => null, requestOwner: async () => { throw typed; } });
  const failed = await failing.reserveSessionGeneration('ctm-forge', 0);
  assert.equal(failed.code, 'coding_model_generation_unavailable');
  assert.equal(failing.revalidateReservation(failed), failed, 'a typed failure is preserved verbatim');
});
test('prepareAttachedLaunch hands the ORIGINAL reservation receipt to the caller across its own await', async () => {
  const provider = require('../lib/session-create/provider-process');
  const sessions = new Map();
  const calls = [];
  const runtime = createCodingSessionGenerationRuntime({
    sessionCreateProvider: provider,
    getSession: (id) => sessions.get(id),
    requestOwner: async (op, payload) => { calls.push(op); return { generation: payload.minimumGeneration + 1 }; },
  });
  const launched = await runtime.prepareAttachedLaunch({ sessionId: 'attach-receipt', providerThreadId: 'attach-thread', env: {} });
  assert.equal(launched.ok, true);
  assert.equal(launched.generation, 1);
  assert.equal(runtime.revalidateReservation(launched), launched, 'the attach result revalidates to itself while nothing owns the tab id');
  assert.equal(calls.length, 1, 'one reservation for the whole attach — revalidation never reserves');

  // apiAttachSession registers the tab session only AFTER this point. If a session for the tab id
  // appears during the caller's gap, the reservation is superseded rather than spent on it.
  sessions.set('attach-receipt', receiptedSession());
  const refused = runtime.revalidateReservation(launched);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'coding_model_generation_superseded');
  assert.equal(calls.length, 1, 'a refused attach reserves nothing further');
});
test('a non-enumerable workerQuiesced Promise is attached to every per-request rejection', async () => {
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1 });
  try {
    const pending = pool.prepare({ sessionId: 'fence-open' });
    await _drainMicrotasks();
    const requestId = workers[0].posted[0].requestId;
    workers[0].fail(requestId, 'worker exploded', 'native_tls_settings_conflict');
    const error = await pending.then(() => null, (err) => err);
    assert.ok(error instanceof LaunchPlanUnavailableError);
    // The PUBLIC code is unchanged; the bounded operation code rides a private property.
    assert.equal(error.code, 'launch_preflight_unavailable');
    assert.equal(error.operationCode, 'native_tls_settings_conflict');
    assert.ok(error.workerQuiesced instanceof Promise, 'the fence is a Promise');
    assert.ok(!Object.keys(error).includes('workerQuiesced'), 'the fence must not be enumerable');
    assert.ok(!Object.keys(error).includes('operationCode'), 'operationCode must not be enumerable');
    // A terminal worker message is the operation writer's own fence: it is already settled.
    await error.workerQuiesced;
  } finally {
    await pool.close();
  }
});
test('a closed pool and a still-QUEUED request resolve their fence immediately', async (t) => {
  // Closed before dispatch: nothing was ever posted, so there is no writer to wait for.
  const closedPool = createLaunchPlanPool({ WorkerImpl: BarrierTrackingWorker, poolSize: 1 });
  await closedPool.close();
  const closedError = await closedPool.prepare({ sessionId: 'after-close' }).then(() => null, (err) => err);
  assert.ok(closedError instanceof LaunchPlanUnavailableError);
  const closedFlag = _settledFlag(closedError.workerQuiesced);
  await _drainMicrotasks();
  assert.equal(closedFlag.settled, true, 'an already-dispatch-free refusal needs no wait');
  await closedError.workerQuiesced;

  // Genuinely queued: the worker implementation can never start, and the pool's restart is scheduled
  // FAR beyond this request's budget, so nothing is ever posted and no other request's expiry can free
  // capacity and dispatch this one first (that ordering was the measured failure: `phase` read
  // 'running'). This request's fence must not make it wait on a worker it never reached.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 9_000_000 });
  const workers = [];
  class UnavailableWorker extends BarrierTrackingWorker {
    constructor() {
      super();
      workers.push(this);
      throw new Error('worker unavailable');
    }
  }
  const pool = createLaunchPlanPool({
    WorkerImpl: UnavailableWorker, poolSize: 1, requestTimeoutMs: 25, restartBackoffMs: 5_000,
  });
  try {
    const queued = pool.prepare({ sessionId: 'queued-victim' }, { lane: 'background' });
    const queuedError = queued.then(() => null, (err) => err);
    await _drainMicrotasks();
    assert.equal(workers.length >= 1, true, 'the pool tried to start a worker');
    assert.equal(workers.every((worker) => worker.posted.length === 0), true,
      'a worker that never started was never posted to');
    assert.equal(pool.getStatus().queueDepth, 1, 'the request is still queued, never dispatched');
    t.mock.timers.tick(25);
    const error = await queuedError;
    assert.ok(error instanceof LaunchPlanUnavailableError);
    assert.equal(error.detail.phase, 'queued');
    const queuedFlag = _settledFlag(error.workerQuiesced);
    await _drainMicrotasks();
    assert.equal(queuedFlag.settled, true, 'a queued timeout never owned a worker');
    await error.workerQuiesced;
    assert.equal(workers.every((worker) => worker.terminateCalls === 0), true,
      'dropping a queued item must not tear down any worker');
  } finally {
    await pool.close();
  }
});
test('close() fulfils a never-dispatched fence immediately and joins each RUNNING worker independently', async (t) => {
  // `close()` must not hand a queued request the aggregate barrier of unrelated workers,
  // and each running request must keep its OWN worker's barrier — resolved by that worker's own exit,
  // never by a `terminate()` that stays pending.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 11_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 2, requestTimeoutMs: 60_000 });
  const first = pool.prepare({ sessionId: 'close-running-a' }, { lane: 'interactive' });
  const second = pool.prepare({ sessionId: 'close-running-b' }, { lane: 'interactive' });
  const firstError = first.then(() => null, (err) => err);
  const secondError = second.then(() => null, (err) => err);
  await _drainMicrotasks();
  assert.equal(workers.length, 2);
  assert.equal(workers[0].posted.length, 1);
  assert.equal(workers[1].posted.length, 1);
  // Both running workers get a terminate() that NEVER settles: only their own exit may resolve the
  // fence, so this is exactly the shape (`terminate` pending + actual exit).
  for (const worker of workers) worker.terminateImpl = () => new Promise(() => {});

  const queued = pool.prepare({ sessionId: 'close-queued' }, { lane: 'interactive' });
  const queuedError = queued.then(() => null, (err) => err);
  await _drainMicrotasks();
  assert.equal(workers.length, 2, 'the queued request is never dispatched');

  const closePromise = pool.close();
  const closeFlag = _settledFlag(closePromise);
  const queuedResolved = await queuedError;
  assert.ok(queuedResolved instanceof LaunchPlanUnavailableError);
  const queuedFlag = _settledFlag(queuedResolved.workerQuiesced);
  await _drainMicrotasks();
  assert.equal(queuedFlag.settled, true, 'a queued request owns no writer: its fence is fulfilled');
  assert.equal(closeFlag.settled, false, 'close() still waits for the two running workers');

  const [errorA, errorB] = [await firstError, await secondError];
  assert.notEqual(errorA.workerQuiesced, errorB.workerQuiesced, 'each request keeps its own fence');
  const flagA = _settledFlag(errorA.workerQuiesced);
  const flagB = _settledFlag(errorB.workerQuiesced);
  await _drainMicrotasks();
  assert.equal(flagA.settled, false, 'a pending terminate() is not proof');
  assert.equal(flagB.settled, false);
  workers[0].exit(0);
  await errorA.workerQuiesced;
  await _drainMicrotasks();
  assert.equal(flagA.settled, true, 'the FIRST worker exit resolves only its own request');
  assert.equal(flagB.settled, false, 'the second request still waits for ITS worker');
  assert.equal(closeFlag.settled, false, 'close() joins the aggregate, not just one worker');
  workers[1].exit(0);
  await errorB.workerQuiesced;
  await closePromise;
  assert.equal(closeFlag.settled, true);
});
test('a RUNNING timeout fence stays pending until the owned worker actually exits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1, requestTimeoutMs: 25 });
  const pending = pool.prepare({ sessionId: 'timeout-running' });
  await _drainMicrotasks();
  const worker = workers[0];
  // A REJECTED terminate() is not proof the worker stopped: only its own exit signal may satisfy the
  // fence ("use the actual exit signal as the authoritative fallback").
  worker.terminateImpl = async () => { throw new Error('terminate refused'); };
  const error = await (async () => {
    const rejection = pending.then(() => null, (err) => err);
    t.mock.timers.tick(25);
    return rejection;
  })();
  assert.ok(error instanceof LaunchPlanUnavailableError);
  assert.equal(worker.terminateCalls, 1, 'the timed-out worker was asked to terminate exactly once');
  const flag = _settledFlag(error.workerQuiesced);
  await _drainMicrotasks();
  assert.equal(flag.settled, false, 'the fence must NOT be satisfied by a terminate() that never settled');
  worker.exit(1);
  await error.workerQuiesced;
  assert.equal(flag.settled, true, 'the owned worker exit resolves the fence');
  await pool.close();
});
test('a worker error event falls back to the actual exit signal', async () => {
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1 });
  try {
    const pending = pool.prepare({ sessionId: 'terminate-reject' });
    await _drainMicrotasks();
    const worker = workers[0];
    worker.terminateImpl = async () => { throw new Error('terminate refused'); };
    worker.emit('error', new Error('worker error event'));
    const error = await pending.then(() => null, (err) => err);
    assert.ok(error instanceof LaunchPlanUnavailableError);
    const flag = _settledFlag(error.workerQuiesced);
    await _drainMicrotasks();
    assert.equal(flag.settled, false, 'a rejected terminate() is not quiescence');
    worker.exit(1);
    await error.workerQuiesced;
    assert.equal(flag.settled, true);
  } finally {
    await pool.close();
  }
});
test('close() still joins a worker whose slot was already cleared by retirement', async () => {
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1 });
  const pending = pool.prepare({ sessionId: 'retiring-before-close' });
  await _drainMicrotasks();
  const worker = workers[0];
  // The worker dies from its own error event with a refusing terminate(), so the pool clears the slot
  // while the instance is still live: exactly the case where a later close() could no longer
  // see it.
  worker.terminateImpl = async () => { throw new Error('terminate refused'); };
  worker.emit('error', new Error('retire me'));
  const error = await pending.then(() => null, (err) => err);
  assert.ok(error instanceof LaunchPlanUnavailableError);
  const closePromise = pool.close();
  const closeFlag = _settledFlag(closePromise);
  await _drainMicrotasks();
  assert.equal(closeFlag.settled, false, 'close() must wait for the already-retiring worker, not the slot');
  worker.exit(1);
  await closePromise;
  await error.workerQuiesced;
});
test('a dispatch failure carries the fence of the worker that could not be posted to', async () => {
  const workers = [];
  class FailingPostWorker extends BarrierTrackingWorker {
    constructor() { super(); this.postFails = false; workers.push(this); }
    postMessage(message) {
      if (this.postFails) throw new Error('postMessage failed');
      return super.postMessage(message);
    }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: FailingPostWorker, poolSize: 1 });
  try {
    const pending = pool.prepare({ sessionId: 'dispatch-failure' });
    await _drainMicrotasks();
    const worker = workers[0];
    worker.postFails = true;
    worker.terminateImpl = () => new Promise(() => {});
    // Free the slot so the next dispatch reaches the now-failing postMessage.
    worker.respond(worker.posted[0].requestId, { ok: 1 });
    await pending;
    const second = pool.prepare({ sessionId: 'dispatch-failure-2' });
    const error = await second.then(() => null, (err) => err);
    assert.ok(error instanceof LaunchPlanUnavailableError);
    assert.match(error.message, /postMessage failed/);
    const flag = _settledFlag(error.workerQuiesced);
    await _drainMicrotasks();
    assert.equal(flag.settled, false, 'the fence tracks the worker that held the request');
    worker.exit(1);
    await error.workerQuiesced;
  } finally {
    await pool.close();
  }
});
test('two concurrent request failures get DISTINCT error objects and fences', async () => {
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 2 });
  try {
    const first = pool.prepare({ sessionId: 'distinct-a' }, { lane: 'interactive' });
    const second = pool.prepare({ sessionId: 'distinct-b' }, { lane: 'interactive' });
    await _drainMicrotasks();
    assert.equal(workers.length, 2);
    for (const worker of workers) worker.fail(worker.posted[0].requestId, 'both failed');
    const [errorA, errorB] = await Promise.all([
      first.then(() => null, (err) => err),
      second.then(() => null, (err) => err),
    ]);
    assert.ok(errorA instanceof LaunchPlanUnavailableError);
    assert.ok(errorB instanceof LaunchPlanUnavailableError);
    assert.notEqual(errorA, errorB, 'a shared error object must never be mutated per request');
    assert.notEqual(errorA.workerQuiesced, errorB.workerQuiesced, 'each request owns its own fence');
  } finally {
    await pool.close();
  }
});
test('existing callers still observe the unchanged public error shape', async () => {
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 1 });
  try {
    const pending = pool.prepare({ sessionId: 'public-shape' });
    await _drainMicrotasks();
    workers[0].fail(workers[0].posted[0].requestId, 'boom');
    const error = await pending.then(() => null, (err) => err);
    assert.equal(error.name, 'LaunchPlanUnavailableError');
    assert.equal(error.code, 'launch_preflight_unavailable');
    assert.deepEqual(error.detail, {});
    // Only the three pre-existing enumerable fields exist: the fence and the preserved operation
    // code are non-enumerable, so nothing about the old observable contract moved.
    assert.deepEqual(Object.keys(error).sort(), ['code', 'detail', 'name']);
    assert.equal(error.operationCode, '');
  } finally {
    await pool.close();
  }
});
// -- host-phase admission through the EXISTING pool --------------------------------------
//
// A preparation that must do host-side work (a private reservation plus the bounded inspector child)
// is admitted through the same slot, under the same single enqueue timer, as the worker phase it feeds.
// These cases drive fake workers and mock clocks only: no real worker, no real timer, no sleeps.

test('the host phase is admitted through a slot, is bounded by poolSize, and its returned spec is what gets posted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 20_000_000 });
  const workers = [];
  class TrackingWorker extends BarrierTrackingWorker {
    constructor() { super(); workers.push(this); }
  }
  const pool = createLaunchPlanPool({ WorkerImpl: TrackingWorker, poolSize: 2, requestTimeoutMs: 60_000 });
  const admitted = [];
  let inHostPhase = 0;
  let peak = 0;
  const beforeDispatch = (ctx) => {
    inHostPhase += 1;
    peak = Math.max(peak, inHostPhase);
    return new Promise((resolve) => {
      admitted.push({
        ctx,
        settle: () => {
          inHostPhase -= 1;
          resolve({ sessionId: 'from-host-phase', returnedBy: 'callback' });
        },
      });
    });
  };
  try {
    const requests = [0, 1, 2].map((index) => pool.prepare(
      { sessionId: `host-${index}` },
      { lane: 'interactive', beforeDispatch },
    ).then(() => null, (error) => error));
    await _drainMicrotasks();
    // Exactly poolSize host phases are in flight; the third request has NOT been admitted, so its
    // callback has not run at all (no over-admission of host work).
    assert.equal(admitted.length, 2, 'only poolSize host phases are admitted');
    assert.equal(peak, 2, 'host-phase concurrency never exceeds poolSize');
    assert.equal(pool.getStatus().queueDepth, 1, 'the third request is still queued');

    // The pool has already reserved each worker, so settling the host phases posts straight to them —
    // nothing is re-queued and no nested admission happens.
    for (const phase of admitted) phase.settle();
    await _drainMicrotasks();
    assert.equal(inHostPhase, 0);
    assert.equal(workers.length, 2);
    assert.equal(workers[0].posted.length, 1);
    assert.equal(workers[1].posted.length, 1);
    assert.equal(workers[0].posted[0].spec.sessionId, 'from-host-phase',
      'the spec the callback RETURNED is what the worker receives');
    assert.equal(workers[0].posted[0].spec.returnedBy, 'callback');
    // The host callback itself is HOST-ONLY: it can never appear in a posted spec.
    assert.equal(typeof workers[0].posted[0].spec.beforeDispatch, 'undefined');

    for (const worker of workers) worker.respond(worker.posted[0].requestId, { ok: 1 });
    await Promise.all(requests.slice(0, 2));
    await _drainMicrotasks();
    assert.equal(admitted.length, 3, 'the queued request is admitted once a slot actually frees');
    admitted[2].settle();
    await _drainMicrotasks();
    workers[0].respond(workers[0].posted[1].requestId, { ok: 1 });
    await requests[2];
  } finally {
    await pool.close();
  }
});
