'use strict';

// The coordinator switch's PARTICIPANT surface — `lib/api/coordinator-switch.js` — over the REAL router,
// the REAL owner-principal check (lib/api/hub-role.js#ownerPrincipal), the REAL hub-role facade, the
// REAL coordinator-switch store and the REAL population runtime cache.
//
// WHY INTEGRATION. The six routes exist only in the registration table lib/api/coordinator-switch.js's
// `register()` writes into lib/api-router.js, and this file pulls the hub-role fixture in — exactly
// what tools/classify-test-tier.js reads as "integration". The unit tier must never import it.
//
// NO CLOCK, NO PORT, NO CHILD PROCESS. `dispatchOwnerCall` runs the handler in-process with an
// EXPLICIT auth context; the store is a fresh in-memory core handle; every timestamp is the fixture's
// fixed hub clock. The two EXTERNAL sources the `facts` route reads — this box's local Memda and the
// conversation/history owner ops — are injected stubs, because a test that dialed a real Memda would
// be measuring the host, not this contract.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createHubRoleTestDeps,
  closeAllHubRoleFixtures,
  dispatchOwnerCall,
  ownerAuth,
  ownerContext,
} = require('../tests/helpers/hub-role-fixture');
const hubRoleApi = require('../lib/api/hub-role');
const coordinatorSwitchApi = require('../lib/api/coordinator-switch');
// The reconciler's SELF half of the owner-channel route surface (`localOwnerRoute`) — its fixed
// name switch is what a relayed member action goes through when the orchestrator IS the target.
const reconcilerModule = require('../lib/coordinator-switch-reconciler');
const runtimeModule = require('../lib/population-runtime');
const ownerChannel = require('../lib/owner-machine-channel');
const { assignmentDigest } = require('../lib/population-contract');

// lib/api-router.js is a module-level singleton: `register()` runs exactly once per process. It also
// registers the coordinator-switch group (lib/api/hub-role.js#register delegates to it), and every
// assertion below goes through the table — nothing is called directly.
hubRoleApi.register();

test.after(() => closeAllHubRoleFixtures());

const SELF = 'box-self';
const TARGET = 'box-other';
const LEAF = 'box-leaf';
const POOL = 'pool-1';
const T0 = 1_700_000_000_000;

const CLAIM_PATH = '/api/coordinator-switch/claim';
const FENCE_PATH = '/api/coordinator-switch/fence';
const CAPACITY_PATH = '/api/coordinator-switch/capacity';
const REHOME_PATH = '/api/coordinator-switch/rehome';
const FACTS_PATH = '/api/coordinator-switch/facts';

const CLAIM_BODY = Object.freeze({
  switchId: 'switch-1',
  orchestratorId: 'orch-1',
  kind: 'switch',
  poolId: POOL,
  oldPrimaryId: SELF,
  targetId: SELF,
  priorIds: [],
  baseRevision: 1,
  finalRevision: 2,
});

/** A fresh world: this box, its pool, and the machines the assignment may name. */
function scenario(opts = {}) {
  return createHubRoleTestDeps(SELF, [], {
    poolId: POOL,
    knownMachineIds: [SELF, TARGET, LEAF],
    now: () => T0,
    ...opts,
  });
}

/** The owner's assignment write — the same facade (and contract) the owner dashboard uses. */
async function assignPopulation(deps, coordinatorIds, revision = 1) {
  return deps.population.setPopulationConfiguration(
    { expectedRevision: revision - 1, assignment: { poolId: POOL, authorityId: 'owner-1', revision, coordinatorIds } },
    ownerContext(),
  );
}

/** A non-owner caller: the pool/reach/machine credential the auth wall admits on loopback. */
function machineAuth() {
  return { authenticated: true, isLoopback: true, source: 'machine-pool', peerInstanceId: LEAF, scopes: new Set(['sync']) };
}

// ---------------------------------------------------------------------------------------------
// The target's claim
// ---------------------------------------------------------------------------------------------

test('claim inserts once, replays idempotently, and refuses a second switch id or a non-target', async () => {
  const deps = scenario();
  const first = await dispatchOwnerCall('PUT', CLAIM_PATH, ownerAuth(), CLAIM_BODY);
  assert.equal(first.handled, true, 'the route must be registered in the router table');
  assert.equal(first.res.status, 200, JSON.stringify(first.res.body));
  assert.equal(first.res.body.ok, true);
  assert.equal(first.res.body.replayed, false, 'a first claim writes the row');
  assert.equal(first.res.body.row.role, 'target', 'the caller cannot claim in another role');
  assert.equal(first.res.body.row.phase, 'preparing', 'a claim prepares; the store owns the phase');
  assert.equal(first.res.body.row.switchId, CLAIM_BODY.switchId);

  // The SAME claim again — a retry after a restart or a lost reply — is the stored row, not a second.
  const replay = await dispatchOwnerCall('PUT', CLAIM_PATH, ownerAuth(), CLAIM_BODY);
  assert.equal(replay.res.status, 200, JSON.stringify(replay.res.body));
  assert.equal(replay.res.body.replayed, true);
  assert.equal(replay.res.body.row.switchId, 'switch-1');

  // A DIFFERENT switch id in the same role while the first is active names the incumbent.
  const second = await dispatchOwnerCall('PUT', CLAIM_PATH, ownerAuth(), { ...CLAIM_BODY, switchId: 'switch-2' });
  assert.equal(second.res.status, 409, JSON.stringify(second.res.body));
  assert.equal(second.res.body.code, 'switch_in_progress');
  assert.equal(second.res.body.switchId, 'switch-1', 'the incumbent switch is named');
  assert.equal(second.res.body.orchestratorInstanceId, 'orch-1', 'and its orchestrator');

  // A claim naming another machine is refused before the store is touched — this box is not the target.
  const notTarget = await dispatchOwnerCall('PUT', CLAIM_PATH, ownerAuth(), { ...CLAIM_BODY, switchId: 'switch-3', targetId: TARGET });
  assert.equal(notTarget.res.status, 409, JSON.stringify(notTarget.res.body));
  assert.equal(notTarget.res.body.code, 'switch_target_mismatch');
  assert.equal(notTarget.res.body.targetId, SELF, 'the refusal names THIS box, whose claim it would be');

  // The store never saw the refused claim.
  const rows = await deps.dbModule.hubRoleStoreMutate('switchRead', { role: 'target', active: true });
  assert.deepEqual(rows.rows.map((row) => row.switchId), ['switch-1']);
});

test('releasing a claim cancels it, and releasing a terminal row is `already`', async () => {
  scenario();
  await dispatchOwnerCall('PUT', CLAIM_PATH, ownerAuth(), CLAIM_BODY);

  const released = await dispatchOwnerCall('DELETE', `${CLAIM_PATH}/switch-1`, ownerAuth());
  assert.equal(released.handled, true);
  assert.equal(released.res.status, 200, JSON.stringify(released.res.body));
  assert.equal(released.res.body.ok, true);
  assert.equal(released.res.body.row.phase, 'cancelled', 'an abandoned claim is cancelled, never left hanging');
  assert.equal(released.res.body.already, undefined, 'this release really transitioned the row');

  // A SECOND release finds a terminal row: idempotent, reported as `already`, and no transition.
  const again = await dispatchOwnerCall('DELETE', `${CLAIM_PATH}/switch-1`, ownerAuth());
  assert.equal(again.res.status, 200, JSON.stringify(again.res.body));
  assert.equal(again.res.body.already, true);
  assert.equal(again.res.body.row.phase, 'cancelled');

  // An unknown switch id is a 404, not a silent success.
  const missing = await dispatchOwnerCall('DELETE', `${CLAIM_PATH}/switch-nope`, ownerAuth());
  assert.equal(missing.res.status, 404, JSON.stringify(missing.res.body));
  assert.equal(missing.res.body.code, 'switch_not_found');
});

// ---------------------------------------------------------------------------------------------
// The old primary's fence
// ---------------------------------------------------------------------------------------------

test('fence is refused when self is not the applied primary, and fences the runtime on success', async () => {
  runtimeModule._resetForTests();
  const deps = scenario();
  const fenceBody = {
    switchId: 'switch-9', orchestratorId: 'orch-1', poolId: POOL, targetId: TARGET,
    priorIds: [], baseRevision: 1, finalRevision: 9,
  };

  // No assignment yet: this box is nobody's primary, so it may not fence.
  const unassigned = await dispatchOwnerCall('PUT', FENCE_PATH, ownerAuth(), fenceBody);
  assert.equal(unassigned.res.status, 409, JSON.stringify(unassigned.res.body));
  assert.equal(unassigned.res.body.code, 'switch_not_primary');
  assert.equal(unassigned.res.body.appliedPrimary, null, 'nothing is applied, so nothing is named');
  assert.equal(runtimeModule.currentFence(), null, 'a refused fence installs nothing');

  // Applied — but as the STANDBY: still not this machine's fence to declare.
  await assignPopulation(deps, [TARGET, SELF]);
  const standby = await dispatchOwnerCall('PUT', FENCE_PATH, ownerAuth(), fenceBody);
  assert.equal(standby.res.status, 409, JSON.stringify(standby.res.body));
  assert.equal(standby.res.body.code, 'switch_not_primary');
  assert.equal(standby.res.body.appliedPrimary, TARGET, 'the refusal names the applied primary');
  assert.equal(standby.res.body.heldRevision, 1, 'and the revision this box holds');

  // Applied as PRIMARY: the row is written AND the runtime cache is installed.
  await assignPopulation(deps, [SELF, TARGET], 2);
  const fenced = await dispatchOwnerCall('PUT', FENCE_PATH, ownerAuth(), fenceBody);
  assert.equal(fenced.res.status, 200, JSON.stringify(fenced.res.body));
  assert.equal(fenced.res.body.ok, true);
  assert.equal(fenced.res.body.row.role, 'source');
  assert.equal(fenced.res.body.row.phase, 'fenced');
  assert.equal(fenced.res.body.row.oldPrimaryId, SELF, 'the fence records THIS machine as the old primary');
  assert.equal(fenced.res.body.replayed, false);
  assert.deepEqual(runtimeModule.currentFence(), {
    switchId: 'switch-9', targetId: TARGET, finalRevision: 9, reason: 'switch',
  });

  // …and the receiver front now moves an own-origin sender that is not the target: at the SAME
  // revision this box holds, the answer is `population_moved` naming the switch's target.
  const receiver = runtimeModule.createPopulationRuntime({
    configuration: () => deps.population.currentPopulationConfiguration(),
    selfInstanceId: () => SELF,
    poolId: () => POOL,
    role: () => ({ configured: true, enabled: true, state: 'ready', revision: 1 }),
    machineRow: (id) => ({ instanceId: String(id), enabled: 1, url: `http://${id}.example` }),
    allowAmbient: () => true,
    now: () => T0,
    wallNow: () => T0,
  });
  const digest = assignmentDigest(deps.population.currentPopulationConfiguration().assignment);
  const moved = receiver.acceptInterest(LEAF, { v: 1, assignmentDigest: digest, targetInstanceId: SELF }, { assignmentRevision: '2' });
  assert.equal(moved.code, 'population_moved', JSON.stringify(moved));
  assert.equal(moved.status, 409);
  assert.equal(moved.primaryInstanceId, TARGET, 'the fence names ITS target');
  assert.equal(moved.assignmentRevision, 9, 'and the revision the switch moves to');
  runtimeModule._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------------------------

/** The injected seams the `facts` route reads: local Memda, the two owner ops, and the host sample. */
function factsStubs(over = {}) {
  const calls = [];
  const memdaClient = {
    requestJson: async (pathname, opts) => {
      calls.push({ pathname, opts });
      if (typeof over.memda === 'function') return over.memda(pathname, opts, calls);
      return {
        status: 200,
        json: {
          ok: true,
          instanceId: 'brain-1',
          vector: { 'brain-1': 7 },
          membership: { role: 'member', homeInstanceId: 'hub-home', homeRevision: 3 },
          embeddingModel: { model: 'mxbai-embed-large' },
        },
      };
    },
  };
  const dbModule = {
    conversationSyncVector: async () => ({ instanceId: 'conv-1', vector: { 'conv-1': 4 }, seedDone: true }),
    populationHistoryMutate: async (op, args) => {
      assert.equal(op, 'status', 'facts reads the history store through its own status op');
      return { ok: true, selfInstanceId: SELF, ownThrough: 9, primaryInstanceId: TARGET, replicaThrough: 5, poolId: args.poolId };
    },
    listHostSamples: async () => [{ sample_json: JSON.stringify({ power: { onAC: true, lastSleepAt: 1_700_000_000_000 } }) }],
    // The control-safe registry view `knownMachineIds` is read from — the same `listMachineRows`
    // lib/machine-registry.js and lib/api/coordinator-switch.js#_machineName use.
    listMachineRows: () => (typeof over.machineRows === 'function' ? over.machineRows() : (over.machineRows || [])),
  };
  return { calls, deps: { memdaClient, dbModule, runtime: { admittedPeerIds: () => [LEAF] }, now: () => T0, ...over.deps } };
}

/**
 * The dbModule the MAIN PROCESS really holds: the `db-owner-client` PROXY. Its closed mutation surface
 * answers `db[property]`, and the three conversation-sync actions live only in db.js's
 * `DB_OWNER_MUTATION_ACTIONS` map — never on its `module.exports` — so `conversationSyncVector` is
 * `undefined` here, on every box, exactly as it is in production.
 */
function proxyShapedDbModule(over = {}) {
  return {
    hubRoleStoreMutate: async () => ({ rows: [] }),
    populationHistoryMutate: async (op, args) => {
      assert.equal(op, 'status', 'facts reads the history store through its own status op');
      return { ok: true, selfInstanceId: SELF, ownThrough: 9, primaryInstanceId: TARGET, replicaThrough: 5, poolId: args.poolId };
    },
    listHostSamples: async () => [{ sample_json: JSON.stringify({ power: { onAC: true, lastSleepAt: null } }) }],
    listMachineRows: () => [],
    ...over,
  };
}

test('facts returns every field of one constant-shape object describing THIS box', async () => {
  runtimeModule._resetForTests();
  const deps = scenario();
  await assignPopulation(deps, [SELF, TARGET]);
  await deps.hubRole.setMachineResponsibility({ name: 'memory-home', assigneeInstanceId: SELF, expectedRevision: 0 }, ownerContext());
  await deps.hubRole.setMachineResponsibility({ name: 'fleet-updates', assigneeInstanceId: TARGET, expectedRevision: 0 }, ownerContext());
  await dispatchOwnerCall('PUT', CLAIM_PATH, ownerAuth(), CLAIM_BODY);
  await dispatchOwnerCall('PUT', FENCE_PATH, ownerAuth(), {
    switchId: 'switch-9', orchestratorId: 'orch-1', poolId: POOL, targetId: TARGET, priorIds: [], baseRevision: 1, finalRevision: 9,
  });
  const stubs = factsStubs();
  coordinatorSwitchApi.configure(stubs.deps);

  const { handled, res } = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
  assert.equal(handled, true);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.unavailable, [], 'every source is up in this scenario');
  assert.equal(res.body.ok, true);
  assert.equal(res.body.instanceId, SELF);
  assert.equal(res.body.heldRevision, 1, 'the applied assignment revision');
  assert.equal(res.body.appliedPrimary, SELF, 'coordinatorIds[0] of the applied assignment');
  assert.equal(res.body.assignmentDigest, assignmentDigest(deps.population.currentPopulationConfiguration().assignment));
  assert.deepEqual(res.body.responsibilities, { 'memory-home': SELF, 'fleet-updates': TARGET });
  assert.deepEqual(res.body.role, { enabled: false, state: 'unconfigured', revision: 0 }, 'no hub role was committed here');
  assert.deepEqual(res.body.rehome, { role: 'member', homeInstanceId: 'hub-home', homeRevision: 3 });
  assert.deepEqual(res.body.targetClaim, { switchId: 'switch-1' });
  assert.deepEqual(res.body.sourceFence, { switchId: 'switch-9', targetId: TARGET, finalRevision: 9, reason: 'switch' });
  assert.deepEqual(res.body.admittedPeerIds, [LEAF]);
  assert.deepEqual(res.body.nativeIds, { brain: 'brain-1', conversation: 'conv-1' });
  assert.deepEqual(res.body.vectors, { brain: { 'brain-1': 7 }, conversation: { 'conv-1': 4 }, history: { [SELF]: 9, [TARGET]: 5 } });
  assert.equal(res.body.embeddingModel, 'mxbai-embed-large');
  assert.deepEqual(res.body.power, { onAC: true, lastSleepAt: 1_700_000_000_000 });
  assert.equal(res.body.at, T0);

  // ONE local Memda call carries all three optional observations.
  assert.equal(stubs.calls.length, 1, 'facts makes exactly one local Memda call');
  assert.equal(stubs.calls[0].pathname, '/api/memda/sync/v2/vector?includeMembership=1&includeEmbeddingModel=1&includeHeldVector=1');
  assert.equal(stubs.calls[0].opts.method, 'GET');

  coordinatorSwitchApi.configure({ memdaClient: null, dbModule: null, runtime: null });
  runtimeModule._resetForTests();
});

test('a failing local Memda leaves only its own fields null and still answers 200', async () => {
  scenario();
  const stubs = factsStubs({ memda: () => ({ status: 503, json: { ok: false, error: 'memda_unreachable' } }) });
  coordinatorSwitchApi.configure(stubs.deps);

  const { res } = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
  assert.equal(res.status, 200, 'one dead source never 500s the participant route');
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.unavailable, ['vectors.brain', 'rehome', 'embeddingModel'], 'exactly the fields that read from it');
  assert.equal(res.body.rehome, null);
  assert.equal(res.body.embeddingModel, null);
  assert.deepEqual(res.body.vectors.brain, {});
  assert.equal(res.body.nativeIds.brain, null);
  // …while every OTHER source still answered.
  assert.equal(res.body.nativeIds.conversation, 'conv-1');
  assert.deepEqual(res.body.vectors.conversation, { 'conv-1': 4 });
  assert.deepEqual(res.body.vectors.history, { [SELF]: 9, [TARGET]: 5 });

  coordinatorSwitchApi.configure({ memdaClient: null, dbModule: null, runtime: null });
});

test('the conversation vector is read through the owner RUNNER, not the db proxy', async () => {
  scenario();
  const calls = [];
  const runOwnerAction = async (action, args) => {
    calls.push({ action, args });
    return { instanceId: 'conv-1', vector: { 'conv-1': 4 }, seedDone: true };
  };
  // The proxy-shaped db has NO conversationSyncVector — the runner is the ONLY way this can answer.
  coordinatorSwitchApi.configure({
    ...factsStubs().deps,
    dbModule: proxyShapedDbModule(),
    runOwnerAction,
  });

  const { res } = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.unavailable.includes('vectors.conversation'), false,
    `the conversation read must not be reported unavailable: ${JSON.stringify(res.body.unavailable)}`);
  assert.deepEqual(res.body.vectors.conversation, { 'conv-1': 4 }, 'the runner\'s vector is published verbatim');
  assert.equal(res.body.nativeIds.conversation, 'conv-1', 'and so is the instance id it proves');
  // The facts route reads the WHOLE vector (no selector), so the old primary's origin is visible.
  // The same call also asks for the shippable high-water (`includeHeldVector`), which is
  // not a selector key — parseOriginSelector ignores it, so this is still the whole-vector read.
  assert.deepEqual(calls, [{ action: 'conversationSyncVector', args: [{ includeHeldVector: true }] }],
    'exactly one runner call, the whole-vector read plus its shippable observation');

  // The SAME proxy-shaped db WITHOUT the runner is the old, named failure — never a silent empty vector.
  coordinatorSwitchApi.configure({ runOwnerAction: null });
  const refused = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
  assert.equal(refused.res.status, 200);
  assert.deepEqual(refused.res.body.vectors.conversation, {});
  assert.equal(refused.res.body.nativeIds.conversation, null);
  assert.ok(refused.res.body.unavailable.includes('vectors.conversation'), JSON.stringify(refused.res.body.unavailable));

  coordinatorSwitchApi.configure({ runOwnerAction: null, memdaClient: null, dbModule: null, runtime: null });
});

test('facts publish knownMachineIds — this box\'s ENABLED registry rows that carry a URL', async () => {
  scenario();
  const rows = [
    { instanceId: 'box-a', enabled: 1, url: 'http://a.localhost:4321' },
    { instanceId: 'box-off', enabled: 0, url: 'http://off.localhost:4321' },   // disabled: not dialable
    { instanceId: 'box-nourl', enabled: 1, url: '' },                          // no address: not dialable
    { instanceId: 'box-d', enabled: 1, url: 'http://d.localhost:4321' },
  ];
  coordinatorSwitchApi.configure({ ...factsStubs({ machineRows: rows }).deps });
  try {
    const { res } = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.knownMachineIds, ['box-a', 'box-d'], 'enabled AND carrying a URL — nothing else');
    assert.equal(res.body.unavailable.includes('knownMachineIds'), false);

    // An unreadable registry is `unavailable`, never an empty list that would read as "knows nobody".
    coordinatorSwitchApi.configure({ dbModule: proxyShapedDbModule({ listMachineRows: undefined }) });
    const broken = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
    assert.equal(broken.res.status, 200, 'one dead source never 500s the participant route');
    assert.deepEqual(broken.res.body.knownMachineIds, []);
    assert.ok(broken.res.body.unavailable.includes('knownMachineIds'), JSON.stringify(broken.res.body.unavailable));
  } finally {
    coordinatorSwitchApi.configure({ memdaClient: null, dbModule: null, runtime: null });
  }
});

test('the facts answer publishes the role REVISION, and 0 for a malformed or absent one', async () => {
  scenario();
  const stubs = factsStubs();
  // A hub-role facade whose only job here is the role block — the revision is the added field.
  const roleOf = (role) => ({
    currentHubRole: () => role,
    currentMachineResponsibilities: () => ({}),
    switchStoreCall: async () => ({ rows: [] }),
    selfInstanceId: () => SELF,
  });
  coordinatorSwitchApi.configure({ ...stubs.deps, hubRole: roleOf({ enabled: true, state: 'ready', revision: 1 }) });
  try {
    const committed = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
    assert.equal(committed.res.status, 200, JSON.stringify(committed.res.body));
    assert.deepEqual(committed.res.body.role, { enabled: true, state: 'ready', revision: 1 },
      "the role's own revision, verbatim");

    // An absent field and a malformed one both read as 0 — never NaN, never a string.
    for (const bad of [{ enabled: true, state: 'ready' }, { enabled: true, state: 'ready', revision: 'garbage' },
      { enabled: true, state: 'ready', revision: -2 }, { enabled: true, state: 'ready', revision: 1.5 }]) {
      coordinatorSwitchApi.configure({ hubRole: roleOf(bad) });
      // eslint-disable-next-line no-await-in-loop
      const { res } = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
      assert.equal(res.body.role.revision, 0, `an invalid revision reads as 0 (${JSON.stringify(bad)})`);
    }
  } finally {
    // Restore the real facade and drop every other injected seam.
    coordinatorSwitchApi.configure({ hubRole: null, memdaClient: null, dbModule: null, runtime: null });
  }
});

// ---------------------------------------------------------------------------------------------
// Capacity
// ---------------------------------------------------------------------------------------------

test('capacity reports the free/held bytes, and null for what it cannot read', async () => {
  scenario();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-coord-switch-'));
  const file = path.join(dir, 'not-a-dir');
  try {
    fs.writeFileSync(path.join(dir, 'task-manager.db'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(dir, 'memda-brain.db'), Buffer.alloc(2048));
    fs.writeFileSync(file, 'x');
    coordinatorSwitchApi.configure({ dataDir: () => dir, statfs: () => ({ bavail: 100, bsize: 4096 }) });

    const ok = await dispatchOwnerCall('GET', CAPACITY_PATH, ownerAuth());
    assert.equal(ok.res.status, 200, JSON.stringify(ok.res.body));
    assert.equal(ok.res.body.ok, true);
    assert.equal(ok.res.body.freeBytes, 409_600, 'bavail * bsize, the arithmetic lib/api/memory-sync-routes.js uses');
    assert.equal(ok.res.body.dataBytes, 6144, 'the CTM store plus the Memda brain, sidecars included');

    // Unreadable is null, never a fabricated or partial number: a throwing statfs, and a data dir that
    // is not a directory at all (ENOTDIR is not ENOENT, so it is not "an absent store").
    coordinatorSwitchApi.configure({ statfs: () => { throw new Error('no statfs here'); }, dataDir: () => file });
    const unreadable = await dispatchOwnerCall('GET', CAPACITY_PATH, ownerAuth());
    assert.equal(unreadable.res.status, 200, JSON.stringify(unreadable.res.body));
    assert.equal(unreadable.res.body.freeBytes, null);
    assert.equal(unreadable.res.body.dataBytes, null);
  } finally {
    coordinatorSwitchApi.configure({ dataDir: null, statfs: null });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Rehome
// ---------------------------------------------------------------------------------------------

test('rehome forwards to the local Memda and preserves its status and body verbatim', async () => {
  scenario();
  const calls = [];
  coordinatorSwitchApi.configure({
    memdaClient: {
      requestJson: async (pathname, opts) => {
        calls.push({ pathname, opts });
        return { status: 409, json: { ok: false, error: 'brain_rehome_stale', code: 'BRAIN_REHOME_STALE', homeRevision: 4 } };
      },
    },
  });

  const { handled, res } = await dispatchOwnerCall('POST', REHOME_PATH, ownerAuth(), {
    homeInstanceId: 'hub-home', revision: 3, role: 'member',
  });
  assert.equal(handled, true);
  assert.equal(res.status, 409, 'a stale step stays 409 — never flattened into a 502');
  assert.deepEqual(res.body, { ok: false, error: 'brain_rehome_stale', code: 'BRAIN_REHOME_STALE', homeRevision: 4 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/api/memda/sync/v2/rehome');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(calls[0].opts.body, { homeInstanceId: 'hub-home', revision: 3, role: 'member' }, 'only the three named fields are forwarded');

  // A dead local daemon is a truthful 503, never a silent success.
  coordinatorSwitchApi.configure({
    memdaClient: { requestJson: async () => { throw new Error('ECONNREFUSED'); } },
  });
  const down = await dispatchOwnerCall('POST', REHOME_PATH, ownerAuth(), { homeInstanceId: 'hub-home', revision: 4, role: 'home' });
  assert.equal(down.res.status, 503, JSON.stringify(down.res.body));
  assert.equal(down.res.body.error, 'memda_unreachable');
  coordinatorSwitchApi.configure({ memdaClient: null });
});

// ---------------------------------------------------------------------------------------------
// The owner-channel route pairs
// ---------------------------------------------------------------------------------------------

test('every new owner-channel pair resolves by name, and another method on those paths is invalid', async () => {
  const machine = { instanceId: 'box-remote', url: 'http://box-remote.localhost:4321' };
  const forwarded = [];
  hubRoleApi.configure({
    fetchManifestJson: async () => ({ manifest: { instanceId: 'box-remote' } }),
    ownerChannelRequest: async (channel, route, body) => {
      forwarded.push({ route, body });
      return { ok: true, status: 200, json: { ok: true } };
    },
  });

  const pairs = [
    // The reconciler's role-revision FALLBACK. The orchestrator forwards this route for
    // a target whose facts published no revision, so the name must be in the closed vocabulary.
    ['manifest', undefined, 'GET', '/api/sync/manifest'],
    ['switchClaim', undefined, 'PUT', '/api/coordinator-switch/claim'],
    ['switchClaimRelease', 'switch-1', 'DELETE', '/api/coordinator-switch/claim/switch-1'],
    ['switchFence', undefined, 'PUT', '/api/coordinator-switch/fence'],
    ['switchCapacity', undefined, 'GET', '/api/coordinator-switch/capacity'],
    ['switchRehome', undefined, 'POST', '/api/coordinator-switch/rehome'],
    ['switchFacts', undefined, 'GET', '/api/coordinator-switch/facts'],
    ['responsibilityMoveHome', undefined, 'PUT', '/api/machine-responsibilities/memory-home/move'],
    ['responsibilityMoveUpdates', undefined, 'PUT', '/api/machine-responsibilities/fleet-updates/move'],
  ];
  for (const [name, operationId, method, routePath] of pairs) {
    forwarded.length = 0;
    const result = await hubRoleApi.forwardOwnerRoute('box-remote', name, { probe: name }, { machine, operationId });
    assert.equal(result.ok, true, `${name} must resolve: ${JSON.stringify(result.payload)}`);
    assert.equal(forwarded.length, 1, `${name} is forwarded exactly once`);
    assert.deepEqual(forwarded[0].route, { method, path: routePath }, `${name} resolves to its one fixed pair`);
  }

  // The name is CLOSED: a name this module never registered cannot reach a path.
  const unknown = await hubRoleApi.forwardOwnerRoute('box-remote', 'switchProgressPlain', {}, { machine });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.payload.code, 'owner_channel_route_invalid');

  // …and the path/method pairs are closed too: another verb on those exact paths is not "the same
  // route", so the transport refuses it before dialling.
  const channel = { kind: 'forward', port: 4321, hostHeader: 'box-remote.localhost:4321' };
  for (const bad of [
    { method: 'POST', path: '/api/coordinator-switch/facts' },
    { method: 'POST', path: '/api/coordinator-switch/capacity' },
    { method: 'POST', path: '/api/coordinator-switch/claim' },
    { method: 'PUT', path: '/api/coordinator-switch/rehome' },
    { method: 'GET', path: '/api/coordinator-switch/claim/switch-1' },
    { method: 'PUT', path: '/api/coordinator-switch/claim/switch-1' },
    { method: 'DELETE', path: '/api/machine-responsibilities/memory-home/move' },
    { method: 'PUT', path: '/api/machine-responsibilities/memory-home/move/home' },
    { method: 'DELETE', path: '/api/hub-role/operations/req-1' },
  ]) {
    const refused = await ownerChannel.ownerChannelRequest(channel, bad);
    assert.equal(refused.code, 'owner_channel_route_invalid', `${bad.method} ${bad.path} must not resolve`);
    assert.equal(refused.status, 400);
  }
  // Drop the injected transport stubs (the route table itself is the process-wide singleton the
  // fixture registered once at the top of this file — re-registering would be a duplicate route).
  hubRoleApi._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The flag gate and the owner gate
// ---------------------------------------------------------------------------------------------

/** Every (method, path) the switch participant adds, including the dynamic release. */
const NEW_ROUTES = Object.freeze([
  ['PUT', CLAIM_PATH],
  ['DELETE', `${CLAIM_PATH}/switch-1`],
  ['PUT', FENCE_PATH],
  ['GET', CAPACITY_PATH],
  ['POST', REHOME_PATH],
  ['GET', FACTS_PATH],
]);

test('with the flag off every new route is a 404 not_found', async () => {
  scenario();
  coordinatorSwitchApi.configure({ ...factsStubs().deps, flagEnabled: () => false });
  try {
    for (const [method, route] of NEW_ROUTES) {
      const { handled, res } = await dispatchOwnerCall(method, route, ownerAuth(), {});
      assert.equal(handled, true, `${method} ${route} is still a registered route`);
      assert.equal(res.status, 404, `${method} ${route} must 404 while the flag is off`);
      assert.deepEqual(res.body, { ok: false, error: 'not_found' });
    }
  } finally {
    coordinatorSwitchApi.configure({ flagEnabled: null });
  }
  // …and with the flag back on the same call reaches the handler.
  const on = await dispatchOwnerCall('GET', FACTS_PATH, ownerAuth());
  assert.equal(on.res.status, 200, 'the flag is the ONLY switch: nothing else is latched');
  coordinatorSwitchApi.configure({ memdaClient: null, dbModule: null, runtime: null });
});

test('a non-owner principal is 403 not_owner on every new route', async () => {
  scenario();
  const auth = machineAuth();
  for (const [method, route] of NEW_ROUTES) {
    const { res } = await dispatchOwnerCall(method, route, auth, {});
    assert.equal(res.status, 403, `${method} ${route} must refuse a machine/pool principal`);
    assert.equal(res.body.code, 'not_owner');
    assert.equal(res.body.ok, false);
  }
});

// ---------------------------------------------------------------------------------------------
// The relayed machine-identity SUCCESSOR through the LOCAL owner route
// ---------------------------------------------------------------------------------------------

test('a relayed machineIdentitySuccessor reaches the handler through the LOCAL owner route', async () => {
  // The orchestrator IS the target: the SELF branch of the owner channel. Before this change the
  // reconciler's fixed name switch had no `machineIdentitySuccessor` entry, so a relayed successor
  // action answered 400 `owner_channel_route_invalid` and never reached lib/api/hub-role.js.
  const priorRow = { instanceId: 'box-prior', peer: { memberKey: 'k1' }, url: 'https://box-prior.lan' };
  const successorRow = { instanceId: SELF, peer: { memberKey: 'k1' }, url: 'https://self.lan' };
  const machines = [priorRow, successorRow];
  const writes = [];
  const deps = createHubRoleTestDeps(SELF, machines, { now: () => T0 });
  hubRoleApi.configure({
    dbModule: {
      hubRoleStoreMutate: deps.dbModule.hubRoleStoreMutate,
      listMachineRows: () => machines,
      upsertMachineRow: async (row) => { writes.push(['upsert', row.instanceId]); },
      deleteMachineRow: async (id) => { writes.push(['delete', id]); },
    },
  });
  try {
    const result = await reconcilerModule.localOwnerRoute('machineIdentitySuccessor', { priorId: 'box-prior', successorId: SELF });
    assert.deepEqual({ ok: result.ok, status: result.status }, { ok: true, status: 200 }, JSON.stringify(result));
    assert.equal(result.payload.machineRow, 'merged', 'the SAME handler ran: equal member keys merge (B kept, A dropped)');
    assert.deepEqual(writes, [['delete', 'box-prior']], 'the handler dropped the old row; a same-key merge writes no upsert');

    // The failure path of the added call: a business refusal keeps its own status and code.
    const invalid = await reconcilerModule.localOwnerRoute('machineIdentitySuccessor', { priorId: 'x', successorId: 'x' });
    assert.deepEqual({ ok: invalid.ok, status: invalid.status, code: invalid.payload.code },
      { ok: false, status: 400, code: 'alias_invalid' });

    // …and an unregistered route name is still refused exactly as before this branch.
    const unknown = await reconcilerModule.localOwnerRoute('notARealOwnerRoute', {});
    assert.deepEqual({ status: unknown.status, code: unknown.payload.code },
      { status: 400, code: 'owner_channel_route_invalid' });
  } finally {
    deps.cleanup();
    hubRoleApi._resetForTests();
  }
});
