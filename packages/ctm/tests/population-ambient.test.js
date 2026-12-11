'use strict';

// @test-inputs: ../lib/population-ambient.js ../lib/population-runtime.js

// The `allowAmbient` gate and the planned-switch fence.
// The truth table is pinned first; then lib/population-runtime.js is proven to hand
// `{assignment, self}` to the gate and honours the answer (snapshot.configured). NO port, NO child
// process, NO SQLite — the runtime is driven through its own exported `createPopulationRuntime` seam.
//
// The fence cases that used to live in their own file live here too — same driver module, same seam,
// so the subject matches.

const test = require('node:test');
const assert = require('node:assert/strict');

const { allowAmbient } = require('../lib/population-ambient');
const runtimeModule = require('../lib/population-runtime');
const { createPopulationRuntime } = runtimeModule;
const hubRole = require('../lib/hub-role');
const { validateAssignment } = require('../lib/population-contract');

const POOL = 'pool-dev';
const SELF = 'dev-7001';
const ENV_ON = Object.freeze({ CTM_DEV_POPULATION: '1' });

/** A dev-shaped context: a dev self and one/two dev coordinator ids. */
function devCtx(overrides = {}) {
  return {
    self: SELF,
    assignment: {
      poolId: POOL,
      authorityId: SELF,
      revision: 7,
      coordinatorIds: [SELF, 'dev-7002'],
    },
    ...overrides,
  };
}

test('AC-7d-1: primary is ambient regardless of env or ctx', () => {
  assert.equal(allowAmbient('primary', null, undefined), true);
  assert.equal(allowAmbient('primary', null, {}), true);
  assert.equal(allowAmbient('primary', devCtx(), ENV_ON), true);
  // A context that would fail every dev rule still cannot make `primary` false.
  assert.equal(allowAmbient('primary', { self: 'ctm-real-1' }, { CTM_DEV_POPULATION: '0' }), true);
});

test('AC-7d-1: dev tag + env=1 + all-dev ids is the ONE opt-in', () => {
  assert.equal(allowAmbient(SELF, devCtx(), ENV_ON), true);
});

test('AC-7d-1: the env var must be the literal "1"', () => {
  assert.equal(allowAmbient(SELF, devCtx(), undefined), false);
  assert.equal(allowAmbient(SELF, devCtx(), {}), false);
  assert.equal(allowAmbient(SELF, devCtx(), { CTM_DEV_POPULATION: '0' }), false);
  assert.equal(allowAmbient(SELF, devCtx(), { CTM_DEV_POPULATION: 'true' }), false);
  assert.equal(allowAmbient(SELF, devCtx(), { CTM_DEV_POPULATION: 1 }), false);
});

test('AC-7d-1: a dev tag with a real self id is refused', () => {
  assert.equal(allowAmbient('dev-7001', devCtx({ self: 'ctm-real-1' }), ENV_ON), false);
});

test('AC-7d-1: one real coordinator id poisons the whole assignment', () => {
  assert.equal(allowAmbient(SELF, devCtx({
    assignment: { poolId: POOL, authorityId: SELF, revision: 7, coordinatorIds: ['dev-7002', 'ctm-real-1'] },
  }), ENV_ON), false);
});

test('AC-7d-1: coordinatorIds must be non-empty (and an array)', () => {
  assert.equal(allowAmbient(SELF, devCtx({
    assignment: { poolId: POOL, authorityId: SELF, revision: 7, coordinatorIds: [] },
  }), ENV_ON), false);
  assert.equal(allowAmbient(SELF, devCtx({
    assignment: { poolId: POOL, authorityId: SELF, revision: 7, coordinatorIds: 'dev-7001' },
  }), ENV_ON), false);
  assert.equal(allowAmbient(SELF, devCtx({ assignment: null }), ENV_ON), false);
});

test('AC-7d-1: a non-dev instance tag is refused', () => {
  assert.equal(allowAmbient('staging', devCtx(), ENV_ON), false);
  assert.equal(allowAmbient('dev-', devCtx(), ENV_ON), false);
  assert.equal(allowAmbient('dev-70x1', devCtx(), ENV_ON), false);
  assert.equal(allowAmbient('', devCtx(), ENV_ON), false);
});

test('AC-7d-1: a null/absurd ctx is refused', () => {
  assert.equal(allowAmbient(SELF, null, ENV_ON), false);
  assert.equal(allowAmbient(SELF, undefined, ENV_ON), false);
  assert.equal(allowAmbient(SELF, 'dev-7001', ENV_ON), false);
});

function runtimeDeps(assignment, calls, answer) {
  return {
    configuration: () => ({ configured: true, revision: 7, assignment, updatedAt: 0 }),
    poolId: () => POOL,
    selfInstanceId: () => SELF,
    role: () => ({ configured: true, enabled: true, state: 'ready', revision: 7 }),
    machineRow: () => null,
    now: () => 1000,
    wallNow: () => 1_700_000_000_000,
    // The spy the AC names: it records the argument and returns `answer`.
    allowAmbient: (ctx) => { calls.push(ctx); return answer; },
  };
}

test('AC-7d-2: the runtime hands {assignment, self} to allowAmbient and honours "true"', () => {
  const assignment = devCtx().assignment;
  const calls = [];
  const runtime = createPopulationRuntime(runtimeDeps(assignment, calls, true));

  const snapshot = runtime.snapshot();
  assert.equal(snapshot.configured, true);
  assert.equal(snapshot.self, SELF);
  assert.equal(snapshot.roots.length, 2);
  assert.equal(calls.length >= 1, true, 'allowAmbient was never called');
  for (const call of calls) {
    assert.deepEqual(call, { assignment: validateAssignment(assignment), self: SELF });
  }
});

test('AC-7d-2: the same runtime is unconfigured when the gate answers "false"', () => {
  const assignment = devCtx().assignment;
  const calls = [];
  const runtime = createPopulationRuntime(runtimeDeps(assignment, calls, false));

  const snapshot = runtime.snapshot();
  assert.equal(snapshot.configured, false);
  assert.equal(snapshot.self, '');
  assert.deepEqual(calls[0], { assignment: validateAssignment(assignment), self: SELF });
});

test('AC-7d-2: the production gate drives the runtime — dev opt-in admits, no env refuses', () => {
  const assignment = devCtx().assignment;
  const env = ENV_ON;

  const admitted = [];
  const admittedRuntime = createPopulationRuntime({
    ...runtimeDeps(assignment, [], false),
    allowAmbient: (ctx) => { admitted.push(ctx); return allowAmbient(SELF, ctx, env); },
  });
  assert.equal(admittedRuntime.snapshot().configured, true);

  const refusedRuntime = createPopulationRuntime({
    ...runtimeDeps(assignment, [], true),
    allowAmbient: (ctx) => allowAmbient(SELF, ctx, {}),
  });
  assert.equal(refusedRuntime.snapshot().configured, false);
});

/* ================================================================================================
 * The folded
 * case below: a machine already fenced by ITS OWN planned switch must not answer a peer's
 * `population_moved` with a SECOND `superseded` fence row.
 *
 * WHY THIS IS A UNIT TEST. Every verdict below comes from the REAL runtime module through its exported
 * `createPopulationRuntime` seam and the REAL `lib/hub-role.js` `switchStoreCall` door — which is
 * SPYED, because the store WRITE is the fact under test. No SQLite handle, no port, no child process,
 * no timer, no clock. (The integration shape over a real `coordinator_switch` table is
 * tests-integration/population-revision-fence.test.js; the same seam is driven there.)
 *
 * A was fenced by its own planned switch (`reason:'switch'`, target C, final
 * revision 3), C answered A's population traffic with `population_moved` naming C at revision 3, and
 * A wrote a NEW `superseded:3` source row. `switchRead` orders active rows `created_at DESC`, so the
 * facts route then published the superseded row, `planFenced`'s `switchId` check never matched again,
 * and the orchestrator re-issued `fenceSource` forever. A deadlock.
 * ============================================================================================== */

const PF_POOL = 'pool-planned-fence';
const PRIMARY = 'hub-pf-1';
const STANDBY = 'hub-pf-2';
const LEAF = 'leaf-pf-1';
const TARGET = 'peer-c';
const REVISION = 3;

const ASSIGNMENT = Object.freeze({
  poolId: PF_POOL, authorityId: 'auth-pf-1', revision: REVISION, coordinatorIds: [PRIMARY, STANDBY],
});

/** The planned-switch fence this machine installed on itself before the peer answered. */
const PLANNED = Object.freeze({ switchId: 'sw-1', targetId: TARGET, finalRevision: REVISION, reason: 'switch' });

/** One runtime over injected deps — the same seam the cases above drive. */
function makeRuntime(over = {}) {
  return runtimeModule.createPopulationRuntime({
    configuration: () => ({ configured: true, revision: REVISION, assignment: { ...ASSIGNMENT } }),
    selfInstanceId: () => PRIMARY,
    poolId: () => PF_POOL,
    role: () => ({ configured: true, enabled: true, state: 'ready', revision: REVISION }),
    machineRow: (id) => ({ instanceId: String(id), enabled: 1, url: `http://${id}.example` }),
    allowAmbient: () => true,
    now: () => 500000,
    wallNow: () => 1_700_000_000_000,
    sendInterest: async () => ({ ok: false, code: 'population_transport_failed' }),
    ...over,
  });
}

/**
 * Spy the hub-role switch door. `rows` is what `switchRead` answers — the DURABLE newest active source
 * row, so the case holds whichever way the runtime keeps its fence cache current. Everything the
 * runtime writes (`switchStart`) is recorded and never reaches a store.
 */
function spySwitchStore(rows = []) {
  const calls = [];
  const real = hubRole.switchStoreCall;
  hubRole.switchStoreCall = async (op, args) => {
    calls.push({ op, args });
    if (op === 'switchRead') return { ok: true, rows: rows.map((row) => ({ ...row })) };
    return { ok: true, replayed: false };
  };
  return { calls, restore: () => { hubRole.switchStoreCall = real; } };
}

const starts = (calls) => calls.filter((call) => call.op === 'switchStart');

/* ------------------------------------------------------------------------------------------------
 * (a) The planned fence already covers the reply: NO row, fence untouched, listener silent.
 * ---------------------------------------------------------------------------------------------- */

test('AC-7l-1(a): a moved naming this machine\'s own planned-fence target is already covered', async () => {
  runtimeModule._resetForTests();
  const store = spySwitchStore([PLANNED]);
  const seen = [];
  try {
    const runtime = makeRuntime({ onSuperseded: (view) => seen.push(view) });
    // The fence the switch itself installed (lib/api/coordinator-switch.js#handleFence).
    runtime.setFence(PLANNED);

    const result = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: REVISION, from: LEAF,
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.steppedDown, false, 'a covered refusal is never a step-down');
    assert.equal(result.coveredBy, 'sw-1', 'the covering fence is named');
    assert.deepEqual(store.calls.filter((call) => call.op === 'switchStart'), [], 'NO fence row is written');
    assert.deepEqual(runtime.currentFence(), { ...PLANNED }, 'the planned fence is untouched');

    // The refusal is still RECORDED — the note is not swallowed, only the row is not written.
    assert.deepEqual(runtime.snapshot().staleSeen, {
      code: 'population_moved', assignmentRevision: REVISION, primaryInstanceId: TARGET, from: LEAF,
      at: 1_700_000_000_000,
    });
    assert.equal(result.staleSeen.code, 'population_moved');
    assert.deepEqual(seen, [], 'the superseded listener is not told about a covered refusal');
    // ...and this machine is still the coordinator its drain feeds from (readCoordinatorContext).
    assert.equal(runtime.snapshot().coordinator, true, 'a switch fence keeps the context, as the drain needs');
  } finally {
    store.restore();
    runtimeModule._resetForTests();
  }
});

/* ------------------------------------------------------------------------------------------------
 * (b) A DIFFERENT target is not coverage: step down exactly as before.
 * ---------------------------------------------------------------------------------------------- */

test('AC-7l-1(b): a moved naming a DIFFERENT machine still steps down', async () => {
  runtimeModule._resetForTests();
  const store = spySwitchStore([PLANNED]);
  try {
    const runtime = makeRuntime();
    runtime.setFence(PLANNED);
    const result = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: 'peer-x', assignmentRevision: REVISION, from: LEAF,
    });
    assert.equal(result.steppedDown, true, JSON.stringify(result));
    assert.equal(result.ok, true, 'the fence row really landed');
    const wrote = starts(store.calls);
    assert.equal(wrote.length, 1, 'exactly one source row');
    assert.equal(wrote[0].args.switchId, `superseded:${REVISION}`);
    assert.equal(wrote[0].args.targetId, 'peer-x');
    assert.equal(wrote[0].args.reason, 'superseded');
    assert.equal(runtime.currentFence().switchId, `superseded:${REVISION}`);
    assert.equal(runtime.currentFence().reason, 'superseded');
  } finally {
    store.restore();
    runtimeModule._resetForTests();
  }
});

/* ------------------------------------------------------------------------------------------------
 * (c) A reply ABOVE the fence's final revision is news: step down.
 * ---------------------------------------------------------------------------------------------- */

test('AC-7l-1(c): a moved at a HIGHER revision than the fence still steps down', async () => {
  runtimeModule._resetForTests();
  const store = spySwitchStore([PLANNED]);
  try {
    const runtime = makeRuntime();
    runtime.setFence(PLANNED);
    const result = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: REVISION + 1, from: LEAF,
    });
    assert.equal(result.steppedDown, true, JSON.stringify(result));
    const wrote = starts(store.calls);
    assert.equal(wrote.length, 1, 'the newer revision is a real step-down');
    assert.equal(wrote[0].args.switchId, `superseded:${REVISION + 1}`);
    assert.equal(wrote[0].args.finalRevision, REVISION + 1);
    assert.equal(runtime.currentFence().finalRevision, REVISION + 1);
  } finally {
    store.restore();
    runtimeModule._resetForTests();
  }
});

/* ------------------------------------------------------------------------------------------------
 * (d) No fence at all is the earlier behaviour, unchanged.
 * ---------------------------------------------------------------------------------------------- */

test('AC-7l-1(d): with no fence the behaviour is unchanged (step down)', async () => {
  runtimeModule._resetForTests();
  const store = spySwitchStore([]);
  const seen = [];
  try {
    const runtime = makeRuntime({ onSuperseded: (view) => seen.push(view.switchId) });
    assert.equal(runtime.currentFence(), null, 'no fence to begin with');
    const result = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: REVISION, from: LEAF,
    });
    assert.equal(result.steppedDown, true, JSON.stringify(result));
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'coveredBy'), false, 'coveredBy is only for a covered refusal');
    const wrote = starts(store.calls);
    assert.equal(wrote.length, 1, 'exactly one source row, as before');
    assert.equal(wrote[0].args.switchId, `superseded:${REVISION}`);
    assert.deepEqual(seen, [`superseded:${REVISION}`], 'the listener sees the step-down');
    assert.equal(runtime.currentFence().reason, 'superseded');
    // A repeat reply cannot step down twice (the superseded fence reads as no coordinator context).
    const again = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: REVISION, from: STANDBY,
    });
    assert.equal(again.steppedDown, false);
    assert.equal(starts(store.calls).length, 1, 'still exactly one source row');
  } finally {
    store.restore();
    runtimeModule._resetForTests();
  }
});

/* ------------------------------------------------------------------------------------------------
 * The boundary the rule names: at or BELOW the fence's final revision is covered ("or lower").
 * ---------------------------------------------------------------------------------------------- */

test('AC-7l-1: a moved BELOW the fence\'s final revision is covered too, and a superseded fence never covers', async () => {
  runtimeModule._resetForTests();
  const store = spySwitchStore([PLANNED]);
  try {
    const runtime = makeRuntime();
    runtime.setFence({ ...PLANNED, finalRevision: 5 });
    const lower = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: REVISION, from: LEAF,
    });
    assert.equal(lower.steppedDown, false, JSON.stringify(lower));
    assert.equal(lower.coveredBy, 'sw-1');
    assert.deepEqual(starts(store.calls), [], 'a stale peer is not a step-down');
  } finally {
    store.restore();
    runtimeModule._resetForTests();
  }

  // An ALREADY-superseded fence is not a planned fence: it must not suppress anything (and the
  // coordinator context is already null there, so the step-down cannot fire twice either).
  const second = spySwitchStore([]);
  try {
    const runtime = makeRuntime();
    runtime.setFence({ switchId: 'superseded:3', targetId: TARGET, finalRevision: REVISION, reason: 'superseded' });
    const result = await runtime.noteRefusal({
      code: 'population_moved', primaryInstanceId: TARGET, assignmentRevision: REVISION, from: LEAF,
    });
    assert.equal(result.steppedDown, false, 'a superseded fence reads as no coordinator context');
    assert.deepEqual(starts(second.calls), [], 'and it writes nothing');
  } finally {
    second.restore();
    runtimeModule._resetForTests();
  }
});
