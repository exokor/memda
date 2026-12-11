'use strict';

// The OWNER's switch surface — preflight / start / status / cancel in
// lib/api/coordinator-switch.js — plus the `selfHub.switch` field lib/api/machines.js publishes.
//
// WHY INTEGRATION. These four routes exist only in the registration table lib/api/coordinator-switch.js
// writes into lib/api-router.js, and this file pulls the machines route group in beside them — exactly
// what tools/classify-test-tier.js reads as "integration".
//
// NO CLOCK, NO PORT, NO CHILD PROCESS, NO REAL 30 s WAIT. `dispatchOwnerCall` runs every handler
// in-process with an explicit owner auth context; the store is a fresh in-memory core handle; the clock
// is the fixture's fixed hub clock (mutable, so a TTL can be crossed without sleeping); and the ONLY
// two things that would leave the process — the owner channel to another machine (the injected
// `forwardOwnerRoute`) and this box's own Memda/owner ops — are injected doubles. That is the whole
// point of the preflight: it is a READ, and this file proves what it reads, row by row.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  createHubRoleTestDeps,
  closeAllHubRoleFixtures,
  dispatchOwnerCall,
  ownerAuth,
  ownerContext,
} = require('../tests/helpers/hub-role-fixture');
const hubRoleApi = require('../lib/api/hub-role');
const coordinatorSwitchApi = require('../lib/api/coordinator-switch');
const machinesApi = require('../lib/api/machines');
const machineRegistry = require('../lib/machine-registry');
// The real conversation store + read, so the facts route is driven against the store's
// own selector contract rather than a copy of it.
const conversationStore = require('../lib/conversation-store-v2');
const conversationSync = require('../lib/conversation-sync');
// The REAL population-history store, so the facts vector is driven against the
// store's own status contract rather than a hand-built copy of it.
const { createPopulationHistoryStore } = require('../lib/storage/population-history-store');
const { TAKEOVER_PROBE_GAP_MS } = require('../lib/coordinator-switch');
// Every fact row names its machine by the
// registry LABEL — the assertions below prove no row ever falls back to the id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

// lib/api-router.js is a module-level singleton: `register()` runs exactly once per process, and it
// also registers the coordinator-switch group (lib/api/hub-role.js#register delegates to it). Every
// assertion below goes through the table — nothing is called directly.
hubRoleApi.register();
machinesApi.register();

test.after(() => closeAllHubRoleFixtures());
test.beforeEach(() => machineRegistry._resetMachineRegistryStateForTests());

const SELF = 'box-self';
const TARGET = 'box-other';
const OLD = 'box-old';
const LEAF = 'box-leaf';
const POOL = 'pool-1';
const T0 = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const PREFLIGHT_PATH = '/api/coordinator-switch/preflight';
const SWITCH_PATH = '/api/coordinator-switch';

/** The registry rows every machine NAME in a fact row comes from. */
const MACHINE_ROWS = Object.freeze([
  { instanceId: TARGET, displayName: 'Box A', url: 'http://boxa.localhost:4321', enabled: 1, health: 'reachable' },
  { instanceId: OLD, displayName: 'laptop-a', url: 'http://laptop-a.localhost:4322', enabled: 1, health: 'reachable' },
]);

// This box's own two stores, so its `dataBytes` is a real number (6144) and not a fallback.
let tmpDir = '';
test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-coordinator-switch-api-'));
  fs.writeFileSync(path.join(tmpDir, 'task-manager.db'), Buffer.alloc(4096));
  fs.writeFileSync(path.join(tmpDir, 'memda-brain.db'), Buffer.alloc(2048));
});
test.after(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

/** One machine's two owner-channel answers, as lib/api/hub-role.js#forwardOwnerRoute returns them. */
function machineAnswer(over = {}) {
  return {
    facts: {
      ok: true,
      instanceId: TARGET,
      heldRevision: 1,
      appliedPrimary: OLD,
      assignmentDigest: 'digest-1',
      responsibilities: { 'memory-home': OLD, 'fleet-updates': OLD },
      role: { enabled: true, state: 'ready' },
      rehome: null,
      targetClaim: null,
      sourceFence: null,
      admittedPeerIds: [],
      nativeIds: { brain: 'brain-1', conversation: 'conv-1' },
      // The target's own dialable registry rows. The base answer is "both machines the switch
      // cares about", so the plain switch cases below stay non-blocking.
      knownMachineIds: [TARGET, OLD],
      vectors: { brain: { 'brain-1': 4 }, conversation: {}, history: {} },
      embeddingModel: 'mxbai-embed-large',
      power: { onAC: true, lastSleepAt: null },
      // The target's
      // phone-URL readiness. A current build publishes a READY fact, so a plain switch/takeover keeps
      // testing exactly what it tested — the gate only refuses a target that is NOT ready (or silent).
      phoneOriginReadiness: { ready: true, reason: null, checkedAt: new Date(T0).toISOString() },
      at: T0,
      ...(over.facts || {}),
    },
    capacity: { ok: true, freeBytes: 100_000_000, dataBytes: 2048, ...(over.capacity || {}) },
  };
}

/**
 * A fresh world: the REAL hub-role facade over a fresh in-memory store, the real population cache,
 * this box's identity, an INJECTED owner channel, an INJECTED clock, and the two owner checks
 * lib/api/hub-role.js already owns (the same functions — not a second opinion about who the owner is).
 *
 * `state.answers` is the owner channel's whole answer surface: a missing id is an unreachable machine,
 * and `state.calls` records what was asked of whom — so a probe count is provable, not assumed.
 */
function world(opts = {}) {
  coordinatorSwitchApi._resetForTests();
  const clock = opts.clock || { t: T0 };
  const deps = createHubRoleTestDeps(SELF, MACHINE_ROWS, {
    poolId: POOL,
    knownMachineIds: [SELF, TARGET, OLD],
    now: () => clock.t,
    ...opts.fixture,
  });
  const state = { calls: [], slept: [], clock, answers: { [TARGET]: machineAnswer(), [OLD]: machineAnswer() } };
  const forwardOwnerRoute = async (instanceId, routeName) => {
    state.calls.push({ instanceId, routeName });
    const answer = state.answers[instanceId];
    if (!answer) return { ok: false, status: 503, payload: { ok: false, code: 'machine_unreachable' } };
    if (routeName === 'switchFacts') return { ok: true, status: 200, payload: answer.facts };
    if (routeName === 'switchCapacity') return { ok: true, status: 200, payload: answer.capacity };
    return { ok: false, status: 400, payload: { ok: false, code: 'owner_channel_route_invalid' } };
  };
  // lib/api/machines.js and the facts route read these owner ops off the SAME dbModule seam.
  const dbModule = {
    hubRoleStoreMutate: (op, args) => deps.dbModule.hubRoleStoreMutate(op, args),
    listMachineRows: () => MACHINE_ROWS.map((row) => ({ ...row })),
    // The conversation vector read. The whole-vector case overrides it with the REAL
    // lib/conversation-sync.js read over a seeded store; the default single-origin stub is all the
    // other cases need.
    conversationSyncVector: opts.conversationSyncVector
      || (async () => ({ instanceId: 'conv-1', vector: { 'conv-1': 4 }, seedDone: true })),
    // The held-cursor case overrides this with the REAL population-history store over the fixture's
    // own core handle; the default single-primary stub is all the other cases need.
    populationHistoryMutate: opts.populationHistoryMutate || (async (op, args) => {
      assert.equal(op, 'status', 'the history store is read through its own status op');
      return { ok: true, selfInstanceId: SELF, ownThrough: 9, primaryInstanceId: OLD, replicaThrough: 5, poolId: args.poolId };
    }),
    listHostSamples: async () => [{ sample_json: JSON.stringify({ power: { onAC: true, lastSleepAt: null } }) }],
  };
  coordinatorSwitchApi.configure({
    hubRole: deps.hubRole,
    population: deps.population,
    dbModule,
    runtime: { admittedPeerIds: () => [] },
    // The ONE local Memda read `facts` makes: vector + membership + the active embedding model.
    // `heldVector` is the shippable high-water beside `vector`, so a case may override
    // either (opts.memdaJson) — the shippable-vector case drives a top hole through it.
    memdaClient: {
      requestJson: async () => ({
        status: 200,
        json: {
          ok: true,
          instanceId: 'brain-1',
          vector: { 'brain-1': 7 },
          membership: null,
          embeddingModel: { model: 'mxbai-embed-large' },
          ...(opts.memdaJson || {}),
        },
      }),
    },
    dataDir: () => tmpDir,
    statfs: () => ({ bavail: 1000, bsize: 4096 }),
    forwardOwnerRoute,
    sleep: async (ms) => { state.slept.push(ms); },
    now: () => clock.t,
    selfInstanceId: SELF,
    // The two checks lib/api/hub-role.js owns, injected exactly as its `register()` does in production.
    ownerPrincipal: hubRoleApi.ownerPrincipal,
    readJsonSafe: hubRoleApi.readJsonSafe,
  });
  return { deps, state, clock };
}

/** The owner's assignment write — the same facade (and contract) the owner dashboard uses. */
async function assignPopulation(deps, coordinatorIds, revision = 1) {
  return deps.population.setPopulationConfiguration(
    { expectedRevision: revision - 1, assignment: { poolId: POOL, authorityId: 'owner-1', revision, coordinatorIds } },
    ownerContext(),
  );
}

/** A non-owner caller: the pool credential the auth wall admits on loopback. */
function machineAuth() {
  return { authenticated: true, isLoopback: true, source: 'machine-pool', peerInstanceId: LEAF, scopes: new Set(['sync']) };
}

async function preflight(body) {
  const { handled, res } = await dispatchOwnerCall('POST', PREFLIGHT_PATH, ownerAuth(), body);
  assert.equal(handled, true, 'the preflight route must be registered in the router table');
  return res;
}

/** The fact rows keyed by id, so a case can name the one row it is about. */
function byId(res) {
  return new Map(res.body.facts.map((row) => [row.id, row]));
}

/** Every fact row, in its canonical order, for the kind that lays a copy down (`switch`). */
const FACT_IDS = Object.freeze([
  'target_reachable', 'target_not_primary', 'switch_in_progress', 'home_elsewhere', 'old_reachable',
  // The outgoing coordinator must BE an access hub — right after `old_reachable`, and
  // before the copy row, which is the other switch-only question.
  'old_is_hub',
  'target_can_reach_old',
  'always_on', 'disk', 'size', 'embedding_model', 'members_reach',
]);

/** The same table for a kind that copies NOTHING: the copy rows are a switch's alone. */
const NO_COPY_FACT_IDS = Object.freeze(
  FACT_IDS.filter((id) => id !== 'target_can_reach_old' && id !== 'old_is_hub'),
);

/** Insert an orchestrator row straight through the store (setup for the cases that need one). */
async function startRow(deps, over = {}) {
  return deps.dbModule.hubRoleStoreMutate('switchStart', {
    switchId: 'switch-seed',
    role: 'orchestrator',
    kind: 'switch',
    poolId: POOL,
    orchestratorId: SELF,
    oldPrimaryId: OLD,
    targetId: TARGET,
    priorIds: [OLD, SELF],
    baseRevision: 1,
    finalRevision: 3,
    at: T0,
    ...over,
  });
}

// ---------------------------------------------------------------------------------------------
// The preflight fact table
// ---------------------------------------------------------------------------------------------

test('preflight renders every fact row, in order, for a plain switch over the owner channel', async () => {
  const { deps, state } = world();
  await assignPopulation(deps, [OLD, SELF]);
  state.answers[TARGET] = machineAnswer({
    facts: { vectors: { brain: { 'brain-1': 4 }, conversation: {}, history: { [OLD]: 3 } } },
  });
  state.answers[OLD] = machineAnswer({
    facts: { vectors: { brain: { 'brain-1': 10 }, conversation: {}, history: { [OLD]: 5 } } },
  });

  const res = await preflight({ targetInstanceId: TARGET });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(res.body.kind, 'switch', 'an applied assignment with no kind spelled means a switch');
  assert.equal(res.body.targetInstanceId, TARGET);
  assert.equal(res.body.oldPrimaryId, OLD, 'coordinatorIds[0] of the applied assignment');
  assert.equal(res.body.baseRevision, 1);
  assert.equal(res.body.blocking, false);
  assert.equal(typeof res.body.preflightId, 'string');
  assert.ok(res.body.preflightId.length > 0);
  assert.equal(res.body.expiresAt, T0 + 600_000, 'the TTL lib/hub-role.js#PREFLIGHT_TTL_MS uses');
  assert.deepEqual(res.body.facts.map((row) => row.id), [...FACT_IDS], 'the rows are the canonical set, in order');
  for (const row of res.body.facts) {
    assert.ok(['ok', 'warn', 'block', 'unknown'].includes(row.status), JSON.stringify(row));
    assert.equal(typeof row.text, 'string');
    assert.ok(row.text.length > 0, JSON.stringify(row));
  }

  const rows = byId(res);
  assert.deepEqual(rows.get('target_reachable'), { id: 'target_reachable', status: 'ok', text: 'Box A is reachable' });
  // The row names the machine the registry knows ('Box A' / 'laptop-a') — a
  // nameless or unreadable registry reads the policy's generic word, never the id.
  for (const row of res.body.facts) {
    assert.equal(looksLikeMachineId(row.text), false, `row ${row.id} never names a machine by its id: ${row.text}`);
  }
  assert.equal(rows.get('target_not_primary').status, 'ok');
  assert.equal(rows.get('switch_in_progress').status, 'ok');
  assert.equal(rows.get('home_elsewhere').status, 'ok');
  assert.deepEqual(rows.get('old_reachable'), { id: 'old_reachable', status: 'ok', text: 'laptop-a is reachable' });
  assert.deepEqual(rows.get('always_on'), { id: 'always_on', status: 'ok', text: 'Powered and awake' });
  assert.equal(rows.get('disk').status, 'ok');
  // 6 brain changes (10 − 4) + 2 history changes (5 − 3); conversation is empty on both sides.
  assert.deepEqual(rows.get('size'), { id: 'size', status: 'ok', text: 'About 8 changes to copy' });
  assert.deepEqual(rows.get('embedding_model'), {
    id: 'embedding_model', status: 'ok', text: 'Both use mxbai-embed-large',
  });
  assert.deepEqual(rows.get('members_reach'), {
    id: 'members_reach', status: 'unknown', text: 'Checked during the copy — each machine must reach Box A',
  });

  // Each machine was asked ONCE for facts and ONCE for capacity — the preflight adds no probe of its own.
  assert.deepEqual(state.calls.map((call) => `${call.instanceId}/${call.routeName}`).sort(), [
    `${OLD}/switchCapacity`, `${OLD}/switchFacts`, `${TARGET}/switchCapacity`, `${TARGET}/switchFacts`,
  ]);
  assert.deepEqual(state.slept, [], 'a switch preflight never probes twice');
});

test('an unreachable target blocks, and the row names the machine the registry knows', async () => {
  const { deps, state } = world();
  await assignPopulation(deps, [OLD, SELF]);
  state.answers[TARGET] = null;

  const res = await preflight({ targetInstanceId: TARGET });
  assert.equal(res.status, 200, 'a blocking row is still a 200 — only `start` refuses');
  assert.equal(res.body.blocking, true);
  const rows = byId(res);
  assert.deepEqual(rows.get('target_reachable'), {
    id: 'target_reachable', status: 'block', text: "Can't reach Box A to set it up — open its CTM page",
  });
  // Everything the unreachable read feeds says "unknown" rather than a fabricated value.
  assert.equal(rows.get('always_on').status, 'unknown');
  assert.equal(rows.get('disk').status, 'unknown');
  assert.equal(rows.get('embedding_model').status, 'unknown');
  assert.equal(rows.get('size').status, 'unknown');
  // …while the rows that do not depend on the target still answered.
  assert.equal(rows.get('old_reachable').status, 'ok');
});

test('target_not_primary blocks a switch onto the machine that is already the coordinator', async () => {
  const { deps } = world();
  await assignPopulation(deps, [TARGET, OLD]);

  const res = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
  assert.equal(res.body.blocking, true);
  assert.deepEqual(byId(res).get('target_not_primary'), {
    id: 'target_not_primary', status: 'block', text: 'Box A is already the coordinator',
  });

  // Under a TAKEOVER the target is not "already the coordinator" in the sense that matters: the rule is
  // stated for `switch` only, and a takeover is exactly the case where the old primary is gone.
  const takeover = await preflight({ targetInstanceId: TARGET, kind: 'takeover' });
  assert.notEqual(byId(takeover).get('target_not_primary').status, 'block');
});

test("switch_in_progress blocks on a local active row and on the target's own claim", async () => {
  const first = world();
  await assignPopulation(first.deps, [OLD, SELF]);
  await startRow(first.deps, { switchId: 'switch-running' });
  const local = await preflight({ targetInstanceId: TARGET });
  assert.equal(local.body.blocking, true);
  assert.deepEqual(byId(local).get('switch_in_progress'), {
    id: 'switch_in_progress', status: 'block', text: 'Switch switch-running is already running here',
  });

  const second = world();
  await assignPopulation(second.deps, [OLD, SELF]);
  second.state.answers[TARGET] = machineAnswer({ facts: { targetClaim: { switchId: 'switch-elsewhere' } } });
  const claimed = await preflight({ targetInstanceId: TARGET });
  assert.equal(claimed.body.blocking, true);
  assert.deepEqual(byId(claimed).get('switch_in_progress'), {
    id: 'switch_in_progress', status: 'block', text: 'Box A is already being made the coordinator',
  });
});

test('home_elsewhere blocks an initial switch while shared memory names another machine', async () => {
  const { deps } = world();
  await deps.hubRole.setMachineResponsibility(
    { name: 'memory-home', assigneeInstanceId: OLD, expectedRevision: 0 },
    ownerContext(),
  );

  const res = await preflight({ targetInstanceId: TARGET, kind: 'initial' });
  assert.equal(res.body.kind, 'initial');
  assert.equal(res.body.baseRevision, 0, 'nothing is applied, so the base revision is 0');
  assert.equal(res.body.oldPrimaryId, null, 'an initial op has no old primary');
  assert.equal(res.body.blocking, true);
  assert.deepEqual(byId(res).get('home_elsewhere'), {
    id: 'home_elsewhere', status: 'block',
    text: 'Shared memory lives on laptop-a — make laptop-a the coordinator first',
  });

  // The default kind IS 'initial' when nothing is applied.
  const derived = await preflight({ targetInstanceId: TARGET });
  assert.equal(derived.body.kind, 'initial');
  assert.equal(derived.body.blocking, true);
});

test('old_reachable blocks a switch, and a takeover probes twice one TAKEOVER_PROBE_GAP_MS apart', async () => {
  const blocked = world();
  await assignPopulation(blocked.deps, [OLD, SELF]);
  blocked.state.answers[OLD] = null;
  const switchRes = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
  assert.equal(switchRes.body.blocking, true);
  assert.deepEqual(byId(switchRes).get('old_reachable'), {
    id: 'old_reachable', status: 'block', text: "laptop-a isn't reachable — use Take over instead",
  });

  // A REACHABLE old primary refuses a takeover: the owner was told to use Make coordinator.
  const reachable = world();
  await assignPopulation(reachable.deps, [OLD, SELF]);
  const refused = await preflight({ targetInstanceId: TARGET, kind: 'takeover' });
  assert.deepEqual(byId(refused).get('old_reachable'), {
    id: 'old_reachable', status: 'block', text: 'laptop-a is still reachable — use Make coordinator',
  });
  assert.deepEqual(reachable.state.slept, [], 'a reachable coordinator is refused on the FIRST probe — no 30 s wait');

  // Two failures, exactly TAKEOVER_PROBE_GAP_MS apart, is what a takeover is FOR. The wait is the
  // INJECTED sleep (this test never waits 30 s) and the two probes are provable in the call log.
  const gone = world();
  await assignPopulation(gone.deps, [OLD, SELF]);
  gone.state.answers[OLD] = null;
  const takeover = await preflight({ targetInstanceId: TARGET, kind: 'takeover' });
  assert.equal(gone.state.slept.length, 1, 'the gap is awaited exactly once');
  assert.equal(gone.state.slept[0], TAKEOVER_PROBE_GAP_MS);
  assert.equal(TAKEOVER_PROBE_GAP_MS, 30000, 'the planner owns the value');
  assert.equal(gone.state.calls.filter((call) => call.instanceId === OLD && call.routeName === 'switchFacts').length, 2);
  assert.deepEqual(byId(takeover).get('old_reachable'), {
    id: 'old_reachable', status: 'ok',
    text: 'laptop-a is not responding — a takeover keeps its rows until it is back',
  });

  // A machine that comes back BETWEEN the two probes is still reachable: the takeover is refused. The
  // double answers `undefined` on the first probe and a live answer on the second, so the SECOND probe
  // is what decides.
  const flapping = world();
  await assignPopulation(flapping.deps, [OLD, SELF]);
  const answers = flapping.state.answers;
  delete answers[OLD];
  Object.defineProperty(answers, OLD, {
    enumerable: true,
    configurable: true,
    get() {
      const probes = flapping.state.calls
        .filter((call) => call.instanceId === OLD && call.routeName === 'switchFacts').length;
      return probes >= 2 ? machineAnswer() : undefined;
    },
  });
  const flap = await preflight({ targetInstanceId: TARGET, kind: 'takeover' });
  assert.equal(byId(flap).get('old_reachable').status, 'block', 'the second probe decides');
});

test('target_can_reach_old blocks a switch whose target has no address for the old coordinator', async () => {
  const { deps, state } = world();
  await assignPopulation(deps, [OLD, SELF]);
  // The target answers — and its own registry knows only ITSELF and a third machine, not the old primary.
  state.answers[TARGET] = machineAnswer({ facts: { knownMachineIds: [TARGET, LEAF] } });

  const blocked = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
  assert.equal(blocked.status, 200, 'a blocking row is still a 200 — only `start` refuses');
  assert.equal(blocked.body.blocking, true, 'the copy would have nowhere to dial the old coordinator');
  assert.deepEqual(byId(blocked).get('target_can_reach_old'), {
    id: 'target_can_reach_old', status: 'block',
    text: "Box A has no address for laptop-a — add laptop-a on Box A's Machines page",
  });
  assert.deepEqual(blocked.body.facts.map((row) => row.id), [...FACT_IDS], 'the row sits right after old_reachable');
  // The token it hands back is still refused by `start` — the block is not decorative.
  const refused = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: blocked.body.preflightId, requestId: 'req-reach-old',
  });
  assert.equal(refused.res.status, 409, JSON.stringify(refused.res.body));
  assert.equal(refused.res.body.code, 'preflight_blocked');

  // The target DOES know the old primary: the row is `ok` and nothing else moved.
  const fine = world();
  await assignPopulation(fine.deps, [OLD, SELF]);
  fine.state.answers[TARGET] = machineAnswer({ facts: { knownMachineIds: [TARGET, OLD] } });
  const ok = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
  assert.equal(ok.body.blocking, false);
  assert.deepEqual(byId(ok).get('target_can_reach_old'), {
    id: 'target_can_reach_old', status: 'ok', text: 'Box A knows how to reach laptop-a',
  });

  // A target that cannot be read at all is `unknown` — never a fabricated block, never a fabricated ok.
  const silent = world();
  await assignPopulation(silent.deps, [OLD, SELF]);
  silent.state.answers[TARGET] = null;
  const unknown = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
  assert.deepEqual(byId(unknown).get('target_can_reach_old'), {
    id: 'target_can_reach_old', status: 'unknown', text: "Can't check until Box A answers",
  });

  // Only a `switch` lays a copy down: every other kind OMITS the row entirely.
  for (const kind of ['takeover', 'initial', 'backup']) {
    const other = world();
    await assignPopulation(other.deps, [OLD, SELF]);
    // eslint-disable-next-line no-await-in-loop
    const res = await preflight({ targetInstanceId: TARGET, kind });
    assert.equal(byId(res).get('target_can_reach_old'), undefined, `kind ${kind} carries no target_can_reach_old row`);
  }
});

test('old_is_hub blocks a switch whose outgoing coordinator is not an access hub', async () => {
  const { deps, state } = world();
  await assignPopulation(deps, [OLD, SELF]);
  // A coordinator created at pool formation, still with no enabled hub role — the state in which
  // lib/population-runtime.js refuses every interest with `population_role_unavailable`.
  state.answers[OLD] = machineAnswer({ facts: { role: { enabled: false, state: 'unconfigured' } } });

  const blocked = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
  assert.equal(blocked.status, 200, 'a blocking row is still a 200 — only `start` refuses');
  assert.equal(blocked.body.blocking, true, 'the copy would be sent to a machine that admits nobody');
  assert.deepEqual(byId(blocked).get('old_is_hub'), {
    id: 'old_is_hub', status: 'block',
    text: "laptop-a isn't an access hub — make it an access hub first, then switch",
  });
  assert.deepEqual(blocked.body.facts.map((row) => row.id), [...FACT_IDS], 'the row sits right after old_reachable');
  // The block is not decorative: `start` refuses the token it just minted.
  const refused = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: blocked.body.preflightId, requestId: 'req-old-is-hub',
  });
  assert.equal(refused.res.status, 409, JSON.stringify(refused.res.body));
  assert.equal(refused.res.body.code, 'preflight_blocked');

  // An ENABLED hub in a coordinating state is `ok` — `degraded` still admits the fleet.
  for (const roleState of ['promoting', 'ready', 'degraded']) {
    const fine = world();
    await assignPopulation(fine.deps, [OLD, SELF]);
    fine.state.answers[OLD] = machineAnswer({ facts: { role: { enabled: true, state: roleState } } });
    // eslint-disable-next-line no-await-in-loop
    const res = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
    assert.deepEqual(byId(res).get('old_is_hub'), {
      id: 'old_is_hub', status: 'ok', text: 'laptop-a is an access hub',
    }, `role state ${roleState} coordinates`);
    assert.equal(res.body.blocking, false, `role state ${roleState} is not a block`);
  }

  // An ENABLED role in a NON-coordinating state is still not a hub.
  const draining = world();
  await assignPopulation(draining.deps, [OLD, SELF]);
  draining.state.answers[OLD] = machineAnswer({ facts: { role: { enabled: true, state: 'draining' } } });
  const drained = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
  assert.equal(byId(drained).get('old_is_hub').status, 'block');

  // An old coordinator that cannot be read at all is `unknown` — never a fabricated block, never a
  // fabricated ok.
  const silent = world();
  await assignPopulation(silent.deps, [OLD, SELF]);
  silent.state.answers[OLD] = null;
  const unknown = await preflight({ targetInstanceId: TARGET, kind: 'switch' });
  assert.deepEqual(byId(unknown).get('old_is_hub'), {
    id: 'old_is_hub', status: 'unknown', text: "Can't check until laptop-a answers",
  });

  // Only a `switch` has an outgoing coordinator to consult: every other kind OMITS the row entirely.
  for (const kind of ['takeover', 'initial', 'backup']) {
    const other = world();
    await assignPopulation(other.deps, [OLD, SELF]);
    // eslint-disable-next-line no-await-in-loop
    const res = await preflight({ targetInstanceId: TARGET, kind });
    assert.equal(byId(res).get('old_is_hub'), undefined, `kind ${kind} carries no old_is_hub row`);
  }
});

test('always_on warns on battery and on a recent sleep, and is unknown without a sample', async () => {
  const battery = world();
  await assignPopulation(battery.deps, [OLD, SELF]);
  battery.state.answers[TARGET] = machineAnswer({ facts: { power: { onAC: false, lastSleepAt: T0 - DAY_MS * 5 } } });
  const onBattery = await preflight({ targetInstanceId: TARGET });
  assert.deepEqual(byId(onBattery).get('always_on'), {
    id: 'always_on', status: 'warn', text: 'On battery — it may sleep',
  });

  const slept = world();
  await assignPopulation(slept.deps, [OLD, SELF]);
  slept.state.answers[TARGET] = machineAnswer({ facts: { power: { onAC: true, lastSleepAt: T0 - 1000 } } });
  const recent = await preflight({ targetInstanceId: TARGET });
  assert.deepEqual(byId(recent).get('always_on'), {
    id: 'always_on', status: 'warn', text: 'Slept in the last 24 h',
  });

  const old = world();
  await assignPopulation(old.deps, [OLD, SELF]);
  old.state.answers[TARGET] = machineAnswer({ facts: { power: { onAC: true, lastSleepAt: T0 - DAY_MS - 1 } } });
  const aged = await preflight({ targetInstanceId: TARGET });
  assert.equal(byId(aged).get('always_on').status, 'ok', 'a sleep older than 24 h is not a warning');

  const none = world();
  await assignPopulation(none.deps, [OLD, SELF]);
  none.state.answers[TARGET] = machineAnswer({ facts: { power: null } });
  const unknown = await preflight({ targetInstanceId: TARGET });
  assert.deepEqual(byId(unknown).get('always_on'), {
    id: 'always_on', status: 'unknown', text: 'No power reading from Box A yet',
  });
});

test('disk blocks below 2x the coordinator data, and is unknown when either number is missing', async () => {
  const tight = world();
  await assignPopulation(tight.deps, [OLD, SELF]);
  tight.state.answers[TARGET] = machineAnswer({ capacity: { freeBytes: 4096, dataBytes: 2048 } });
  tight.state.answers[OLD] = machineAnswer({ capacity: { freeBytes: 1000, dataBytes: 4096 } });
  const blocked = await preflight({ targetInstanceId: TARGET });
  assert.equal(blocked.body.blocking, true);
  assert.deepEqual(byId(blocked).get('disk'), {
    id: 'disk', status: 'block', text: 'Not enough free disk on Box A (needs about 8.0 KB)',
  });

  // Exactly 2x is enough.
  const exact = world();
  await assignPopulation(exact.deps, [OLD, SELF]);
  exact.state.answers[TARGET] = machineAnswer({ capacity: { freeBytes: 8192 } });
  exact.state.answers[OLD] = machineAnswer({ capacity: { dataBytes: 4096 } });
  const ok = await preflight({ targetInstanceId: TARGET });
  assert.deepEqual(byId(ok).get('disk'), { id: 'disk', status: 'ok', text: '8.0 KB free on Box A' });

  const unreadable = world();
  await assignPopulation(unreadable.deps, [OLD, SELF]);
  unreadable.state.answers[TARGET] = machineAnswer({ capacity: { freeBytes: null } });
  const unknown = await preflight({ targetInstanceId: TARGET });
  assert.equal(byId(unknown).get('disk').status, 'unknown', 'a missing number is never coerced to 0');

  // An `initial` op has no primary to measure: the baseline is THIS box's own data (6144 bytes here).
  const initial = world();
  initial.state.answers[TARGET] = machineAnswer({ capacity: { freeBytes: 100 } });
  const selfBaseline = await preflight({ targetInstanceId: TARGET, kind: 'initial' });
  assert.deepEqual(byId(selfBaseline).get('disk'), {
    id: 'disk', status: 'block', text: 'Not enough free disk on Box A (needs about 12 KB)',
  });
});

test('size and embedding_model are unknown off the switch path, and a mismatch warns', async () => {
  const mismatch = world();
  await assignPopulation(mismatch.deps, [OLD, SELF]);
  mismatch.state.answers[TARGET] = machineAnswer({ facts: { embeddingModel: 'nomic-embed-text' } });
  mismatch.state.answers[OLD] = machineAnswer({ facts: { embeddingModel: 'mxbai-embed-large' } });
  const res = await preflight({ targetInstanceId: TARGET });
  assert.deepEqual(byId(res).get('embedding_model'), {
    id: 'embedding_model', status: 'warn',
    text: 'Box A uses nomic-embed-text, the coordinator uses mxbai-embed-large — searches on Box A will compute new vectors',
  });
  assert.equal(res.body.blocking, false, 'a different embedding model is a warning, not a refusal');

  const oneNull = world();
  await assignPopulation(oneNull.deps, [OLD, SELF]);
  oneNull.state.answers[TARGET] = machineAnswer({ facts: { embeddingModel: null } });
  const unknown = await preflight({ targetInstanceId: TARGET });
  assert.equal(byId(unknown).get('embedding_model').status, 'unknown');

  const initial = world();
  initial.state.answers[TARGET] = machineAnswer();
  const first = await preflight({ targetInstanceId: TARGET, kind: 'initial' });
  assert.deepEqual(byId(first).get('size'), {
    id: 'size', status: 'unknown', text: 'Nothing to copy — this is the first assignment',
  });
  assert.equal(byId(first).get('embedding_model').status, 'unknown', 'there is no coordinator model to compare');

  const takeover = world();
  await assignPopulation(takeover.deps, [OLD, SELF]);
  takeover.state.answers[OLD] = null;
  const taken = await preflight({ targetInstanceId: TARGET, kind: 'takeover' });
  assert.deepEqual(byId(taken).get('size'), {
    id: 'size', status: 'unknown', text: 'A takeover copies nothing — the old coordinator keeps its own rows',
  });
});

test('a SELF target is answered in process — the preflight opens no channel to itself', async () => {
  const { deps, state } = world();
  await assignPopulation(deps, [SELF, OLD]);

  const res = await preflight({ targetInstanceId: SELF, kind: 'switch' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.blocking, true, 'this switch would make the current coordinator the coordinator again');
  const rows = byId(res);
  assert.equal(rows.get('target_reachable').status, 'ok');
  assert.match(rows.get('target_reachable').text, /is reachable$/);
  assert.equal(rows.get('target_not_primary').status, 'block');
  assert.match(rows.get('target_not_primary').text, /is already the coordinator$/);
  // The local facts really were read: the power row came from THIS box's own host sample.
  assert.equal(rows.get('always_on').status, 'ok');
  assert.deepEqual(state.calls, [], 'nothing was asked of the owner channel — self is local');
});

test('an `initial` preflight on an already-configured fleet blocks with already_configured', async () => {
  const { deps } = world();
  await assignPopulation(deps, [OLD, SELF]);

  const explicit = await preflight({ targetInstanceId: TARGET, kind: 'initial' });
  assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
  assert.equal(explicit.body.kind, 'initial', 'the caller spelled the kind, so it is honoured');
  assert.equal(explicit.body.blocking, true, 'this cannot start from a configured fleet');
  assert.deepEqual(byId(explicit).get('already_configured'), {
    id: 'already_configured', status: 'block',
    text: 'laptop-a is already the coordinator — use Make coordinator to switch',
  });
  // Every other row is still there, in canonical order, with the new one last (and no `target_can_reach_old`:
  // an initial assignment copies nothing).
  assert.deepEqual(explicit.body.facts.map((row) => row.id), [...NO_COPY_FACT_IDS, 'already_configured']);
  // The block is what stops the defect: `start` refuses the blocking token, so a
  // first assignment is never written over a configured fleet.
  const refused = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: explicit.body.preflightId, requestId: 'req-initial',
  });
  assert.equal(refused.res.status, 409, JSON.stringify(refused.res.body));
  assert.equal(refused.res.body.code, 'preflight_blocked');
  const stored = await deps.dbModule.hubRoleStoreMutate('switchRead', { role: 'orchestrator' });
  assert.deepEqual(stored.rows, [], 'no switch row was written');

  // …and the switch it suggests is what `Make coordinator` preflights as.
  const suggested = await preflight({ targetInstanceId: TARGET });
  assert.equal(suggested.body.kind, 'switch');
  assert.equal(byId(suggested).get('already_configured'), undefined, 'a switch preflight never carries the row');

  // With NO assignment the row does not exist — that is the case `initial` is for.
  const fresh = world();
  const first = await preflight({ targetInstanceId: TARGET, kind: 'initial' });
  assert.equal(first.body.kind, 'initial');
  assert.equal(byId(first).get('already_configured'), undefined);
  assert.deepEqual(first.body.facts.map((row) => row.id), [...NO_COPY_FACT_IDS], 'the derived-kind table is unchanged');
  const derived = await preflight({ targetInstanceId: TARGET });
  assert.equal(derived.body.kind, 'initial', 'no assignment derives `initial`');
  assert.equal(byId(derived).get('already_configured'), undefined);
});

// ---------------------------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------------------------

test('start refuses a stale token, a blocking preflight and an unacknowledged takeover', async () => {
  const { deps } = world();
  await assignPopulation(deps, [OLD, SELF]);

  const unknown = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), { preflightId: 'nope', requestId: 'req-1' });
  assert.equal(unknown.res.status, 409);
  assert.equal(unknown.res.body.code, 'preflight_stale');

  const preview = await preflight({ targetInstanceId: TARGET });
  assert.equal(preview.body.blocking, false);
  // The fleet moves under the owner: the preview no longer describes this world.
  await assignPopulation(deps, [SELF, OLD], 2);
  const moved = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: preview.body.preflightId, requestId: 'req-2',
  });
  assert.equal(moved.res.status, 409, JSON.stringify(moved.res.body));
  assert.equal(moved.res.body.code, 'preflight_stale', 'the fleet moved since the preview');

  const blockedWorld = world();
  await assignPopulation(blockedWorld.deps, [OLD, SELF]);
  blockedWorld.state.answers[TARGET] = null;
  const blockedPreview = await preflight({ targetInstanceId: TARGET });
  assert.equal(blockedPreview.body.blocking, true);
  const refused = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: blockedPreview.body.preflightId, requestId: 'req-3',
  });
  assert.equal(refused.res.status, 409, JSON.stringify(refused.res.body));
  assert.equal(refused.res.body.code, 'preflight_blocked');

  // An EXPIRED token is stale, on the fixture's own clock (nothing sleeps).
  const expiring = world({ clock: { t: T0 } });
  await assignPopulation(expiring.deps, [OLD, SELF]);
  const soon = await preflight({ targetInstanceId: TARGET });
  assert.equal(soon.body.expiresAt, T0 + 600_000);
  expiring.clock.t = T0 + 600_001;
  const expired = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: soon.body.preflightId, requestId: 'req-4',
  });
  assert.equal(expired.res.status, 409);
  assert.equal(expired.res.body.code, 'preflight_stale');

  // A takeover needs the owner to acknowledge the rows that will be kept.
  const takeover = world();
  await assignPopulation(takeover.deps, [OLD, SELF]);
  takeover.state.answers[OLD] = null;
  const takeoverPreview = await preflight({ targetInstanceId: TARGET, kind: 'takeover' });
  assert.equal(takeoverPreview.body.blocking, false);
  const unacked = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: takeoverPreview.body.preflightId, requestId: 'req-5',
  });
  assert.equal(unacked.res.status, 400, JSON.stringify(unacked.res.body));
  assert.equal(unacked.res.body.code, 'takeover_ack_required');
  const acked = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: takeoverPreview.body.preflightId, requestId: 'req-5', acknowledgeLoss: true,
  });
  assert.equal(acked.res.status, 202, JSON.stringify(acked.res.body));
  assert.equal(acked.res.body.switch.kind, 'takeover');
  assert.equal(acked.res.body.switch.finalRevision, 2, 'a takeover lands the final assignment at R+1');
  assert.equal(acked.res.body.switch.phase, 'preparing');
});

test('start writes exactly one orchestrator row, replays a requestId, and refuses a second switch', async () => {
  const { deps } = world();
  await assignPopulation(deps, [OLD, SELF]);

  // TWO previews are taken before either start, so the second start reaches the STORE rule rather than
  // being stopped by the preflight's own switch_in_progress row.
  const first = await preflight({ targetInstanceId: TARGET });
  const second = await preflight({ targetInstanceId: TARGET });

  const started = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: first.body.preflightId, requestId: 'req-a',
  });
  assert.equal(started.res.status, 202, JSON.stringify(started.res.body));
  assert.equal(started.res.body.ok, true);
  assert.equal(started.res.body.replayed, false);

  const rows = await deps.dbModule.hubRoleStoreMutate('switchRead', { role: 'orchestrator' });
  assert.equal(rows.rows.length, 1, 'exactly one orchestrator row');
  const row = rows.rows[0];
  assert.equal(row.role, 'orchestrator');
  assert.equal(row.kind, 'switch');
  assert.equal(row.poolId, POOL);
  assert.equal(row.orchestratorId, SELF, "the owner's own CTM orchestrates");
  assert.equal(row.oldPrimaryId, OLD);
  assert.equal(row.targetId, TARGET);
  assert.deepEqual(row.priorIds, [OLD, SELF], 'the list to restore on a cancel');
  assert.equal(row.baseRevision, 1);
  assert.equal(row.finalRevision, 3, 'R+2 for a switch (the planner decides)');
  assert.equal(row.phase, 'preparing', 'the store owns the start phase');
  assert.deepEqual(row.details, { requestId: 'req-a', createdBy: 'owner' });
  assert.equal(started.res.body.switch.switchId, row.switchId);
  assert.equal(started.res.body.switch.cancellable, true, 'preparing is before the pivot');

  // The SAME requestId — a double-submit, or a retry after a lost reply — replays the stored row.
  const replay = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: second.body.preflightId, requestId: 'req-a',
  });
  assert.equal(replay.res.status, 202, JSON.stringify(replay.res.body));
  assert.equal(replay.res.body.replayed, true);
  assert.equal(replay.res.body.switch.switchId, row.switchId);
  const afterReplay = await deps.dbModule.hubRoleStoreMutate('switchRead', { role: 'orchestrator' });
  assert.equal(afterReplay.rows.length, 1, 'a replay writes no second row');

  // A DIFFERENT requestId while the first switch is still active is the STORE's own refusal.
  const concurrent = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: second.body.preflightId, requestId: 'req-b',
  });
  assert.equal(concurrent.res.status, 409, JSON.stringify(concurrent.res.body));
  assert.equal(concurrent.res.body.code, 'switch_in_progress');
  assert.equal(concurrent.res.body.switchId, row.switchId, 'the incumbent is named');
  const afterConcurrent = await deps.dbModule.hubRoleStoreMutate('switchRead', { role: 'orchestrator' });
  assert.equal(afterConcurrent.rows.length, 1);
});

// ---------------------------------------------------------------------------------------------
// The phone-URL readiness gate on start
// ---------------------------------------------------------------------------------------------

test('start refuses a target that publishes NO phone-URL readiness, and acknowledgePhoneUrl lets it through', async () => {
  const { deps, state } = world();
  await assignPopulation(deps, [OLD, SELF]);
  // An OLDER target build: its owner-channel answer carries no `phoneOriginReadiness` at all. Readiness
  // is UNKNOWN — never assumed ready, so the phone name would silently stay on the dead box.
  delete state.answers[TARGET].facts.phoneOriginReadiness;

  const preview = await preflight({ targetInstanceId: TARGET });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.blocking, false, 'the readiness gate is not a blocking fact row — it is the ack gate');
  assert.deepEqual(preview.body.phoneUrl, { ok: false, reason: 'unknown', needsAck: true },
    'the preview carries the decision so the dialog can warn before the owner commits');

  // Refused BEFORE the fence: the same preview, no acknowledgement, writes nothing.
  const refused = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: preview.body.preflightId, requestId: 'req-phone-1',
  });
  assert.equal(refused.res.status, 409, JSON.stringify(refused.res.body));
  assert.equal(refused.res.body.ok, false);
  assert.equal(refused.res.body.code, 'phone_url_will_not_follow');
  assert.equal(refused.res.body.reason, 'unknown', 'the reason the dialog renders');
  const none = await deps.dbModule.hubRoleStoreMutate('switchRead', { role: 'orchestrator' });
  assert.deepEqual(none.rows, [], 'NO orchestrator row is written on a refused switch');

  // The owner acknowledges the phone URL going dark: the SAME preview now starts.
  const acked = await dispatchOwnerCall('POST', SWITCH_PATH, ownerAuth(), {
    preflightId: preview.body.preflightId, requestId: 'req-phone-2', acknowledgePhoneUrl: true,
  });
  assert.equal(acked.res.status, 202, JSON.stringify(acked.res.body));
  assert.equal(acked.res.body.ok, true);
  assert.equal(acked.res.body.replayed, false);
  const rows = await deps.dbModule.hubRoleStoreMutate('switchRead', { role: 'orchestrator' });
  assert.equal(rows.rows.length, 1, 'the acknowledged switch writes exactly one orchestrator row');
  assert.equal(rows.rows[0].targetId, TARGET);
});

// ---------------------------------------------------------------------------------------------
// GET
// ---------------------------------------------------------------------------------------------

test('GET returns the newest view, null with no rows, and null for a row older than 24 h', async () => {
  world();
  const none = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.equal(none.handled, true);
  assert.equal(none.res.status, 200);
  assert.deepEqual(none.res.body, { ok: true, switch: null });

  const { deps } = world();
  await startRow(deps, { switchId: 'switch-view', finalRevision: 3 });
  await deps.dbModule.hubRoleStoreMutate('switchAdvance', {
    switchId: 'switch-view',
    role: 'orchestrator',
    fromPhase: 'preparing',
    toPhase: 'preparing',
    details: {
      progress: { domains: { brain: { remaining: 60 } }, total: 60 },
      samples: [{ at: T0 - 1000, total: 100 }, { at: T0, total: 60 }],
      lastWait: 'copying',
      lastError: 'peer stalled',
    },
    at: T0,
  });

  const current = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.equal(current.res.status, 200);
  const view = current.res.body.switch;
  assert.equal(view.switchId, 'switch-view');
  assert.equal(view.kind, 'switch');
  assert.equal(view.phase, 'preparing');
  assert.equal(view.targetId, TARGET);
  assert.equal(view.oldPrimaryId, OLD);
  assert.equal(view.baseRevision, 1);
  assert.equal(view.finalRevision, 3);
  assert.equal(view.createdAt, T0);
  assert.equal(view.updatedAt, T0);
  assert.deepEqual(view.progress, { domains: { brain: { remaining: 60 } }, total: 60 });
  // 40 changes in 1000 ms → 0.04 changes/ms, so the 60 left take 1500 ms.
  assert.deepEqual(view.eta, { msRemaining: 1500 });
  assert.equal(view.pendingMembers, null, 'nothing has said which members still owe the switch');
  assert.equal(view.lastWait, 'copying');
  assert.equal(view.lastError, 'peer stalled');
  assert.equal(view.cancellable, true, 'preparing is before the pivot');

  // A terminal row is "the last switch" for a day — and nothing at all after that.
  await deps.dbModule.hubRoleStoreMutate('switchAdvance', {
    switchId: 'switch-view', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'cancelled', at: T0,
  });
  const terminal = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.equal(terminal.res.body.switch.phase, 'cancelled');
  assert.equal(terminal.res.body.switch.cancellable, false, 'a terminal row cannot be cancelled again');
  assert.equal(terminal.res.body.switch.baseRevision, 1, 'the view survives the terminal phase');

  await deps.dbModule.hubRoleStoreMutate('switchAdvance', {
    switchId: 'switch-view', role: 'orchestrator', fromPhase: 'cancelled', toPhase: 'cancelled', at: T0 - DAY_MS - 1,
  });
  const aged = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.deepEqual(aged.res.body, { ok: true, switch: null }, 'a terminal row older than 24 h is no longer current');
});

test('an INJECTED reconciler snapshot freshens the view — and only for its own switch', async () => {
  const { deps } = world();
  await startRow(deps, { switchId: 'switch-live', finalRevision: 3 });

  // The reconciler is handed in (it is never required — see _reconcilerSnapshot). An observation
  // that names ANOTHER switch says nothing about this one.
  coordinatorSwitchApi.configure({
    reconciler: {
      snapshot: () => ({
        switchId: 'switch-other', progress: { domains: {}, total: 1 }, eta: { msRemaining: 1 }, pendingMembers: ['box-x'],
      }),
    },
  });
  const other = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.equal(other.res.body.switch.progress, null, "another switch's observation is not ours");
  assert.equal(other.res.body.switch.eta, null);
  assert.equal(other.res.body.switch.pendingMembers, null);

  // A match wins over the row's own copy — the fresher observation, including pending members.
  coordinatorSwitchApi.configure({
    reconciler: () => ({
      switchId: 'switch-live', progress: { domains: {}, total: 4 }, eta: { msRemaining: 7 }, pendingMembers: ['box-x'],
    }),
  });
  const live = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.equal(live.res.status, 200);
  assert.deepEqual(live.res.body.switch.progress, { domains: {}, total: 4 });
  assert.deepEqual(live.res.body.switch.eta, { msRemaining: 7 });
  assert.deepEqual(live.res.body.switch.pendingMembers, ['box-x']);

  // A reconciler that throws is not a failed read: the row still answers, and the fields it did not
  // provide stay null rather than becoming a second source of truth.
  coordinatorSwitchApi.configure({
    reconciler: () => { throw new Error('reconciler down'); },
  });
  const degraded = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.equal(degraded.res.status, 200);
  assert.equal(degraded.res.body.switch.switchId, 'switch-live');
  assert.equal(degraded.res.body.switch.progress, null);
  assert.equal(degraded.res.body.switch.cancellable, true, 'the row still decides what is cancellable');
});

// ---------------------------------------------------------------------------------------------
// DELETE
// ---------------------------------------------------------------------------------------------

test('DELETE cancels before the pivot, refuses past it, and 404s an unknown id', async () => {
  const { deps } = world();
  await startRow(deps, { switchId: 'switch-cancel', finalRevision: 3 });
  await deps.dbModule.hubRoleStoreMutate('switchAdvance', {
    switchId: 'switch-cancel', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'copying', at: T0,
  });

  const cancelled = await dispatchOwnerCall('DELETE', `${SWITCH_PATH}/switch-cancel`, ownerAuth());
  assert.equal(cancelled.handled, true);
  assert.equal(cancelled.res.status, 200, JSON.stringify(cancelled.res.body));
  assert.equal(cancelled.res.body.ok, true);
  assert.equal(cancelled.res.body.switch.phase, 'cancelled');
  assert.equal(cancelled.res.body.switch.cancellable, false);
  const row = await deps.dbModule.hubRoleStoreMutate('switchRead', { switchId: 'switch-cancel', role: 'orchestrator' });
  assert.equal(row.rows[0].phase, 'cancelled');
  assert.equal(typeof row.rows[0].details.cancelledAt, 'number', 'the cancel is stamped');

  // Past the pivot the switch only rolls forward.
  await startRow(deps, { switchId: 'switch-fenced', phase: 'fenced', finalRevision: 3 });
  const past = await dispatchOwnerCall('DELETE', `${SWITCH_PATH}/switch-fenced`, ownerAuth());
  assert.equal(past.res.status, 409, JSON.stringify(past.res.body));
  assert.equal(past.res.body.code, 'switch_past_pivot');
  const kept = await deps.dbModule.hubRoleStoreMutate('switchRead', { switchId: 'switch-fenced', role: 'orchestrator' });
  assert.equal(kept.rows[0].phase, 'fenced', 'a refused cancel changes nothing');

  const missing = await dispatchOwnerCall('DELETE', `${SWITCH_PATH}/switch-nope`, ownerAuth());
  assert.equal(missing.res.status, 404, JSON.stringify(missing.res.body));
  assert.equal(missing.res.body.code, 'switch_not_found');
});

// ---------------------------------------------------------------------------------------------
// The Machines payload
// ---------------------------------------------------------------------------------------------

test('/api/machines selfHub carries the switch view, null when there is none', async () => {
  const { deps } = world();
  machinesApi.configure({
    db: {
      listMachineRows: () => MACHINE_ROWS.map((row) => ({ ...row })),
      hubRoleStoreMutate: (op, args) => deps.dbModule.hubRoleStoreMutate(op, args),
    },
    registry: machineRegistry,
    dataDir: path.join(tmpDir, 'hub-data'),
    hubHomeDir: path.join(tmpDir, 'hub-home'),
    hubEnv: {},
    now: () => T0,
  });

  const empty = await dispatchOwnerCall('GET', '/api/machines', ownerAuth());
  assert.equal(empty.handled, true);
  assert.equal(empty.res.status, 200, JSON.stringify(empty.res.body).slice(0, 300));
  assert.ok(Object.prototype.hasOwnProperty.call(empty.res.body.selfHub, 'switch'), 'selfHub always carries the field');
  assert.equal(empty.res.body.selfHub.switch, null);

  await startRow(deps, { switchId: 'switch-machines', finalRevision: 3 });
  const withSwitch = await dispatchOwnerCall('GET', '/api/machines', ownerAuth());
  assert.equal(withSwitch.res.status, 200, JSON.stringify(withSwitch.res.body).slice(0, 300));
  assert.equal(withSwitch.res.body.selfHub.switch.switchId, 'switch-machines');
  assert.equal(withSwitch.res.body.selfHub.switch.targetId, TARGET);
  assert.equal(withSwitch.res.body.selfHub.switch.phase, 'preparing');

  // …and it is the SAME view GET /api/coordinator-switch serves.
  const direct = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.deepEqual(withSwitch.res.body.selfHub.switch, direct.res.body.switch);

  // A flag-off feature publishes no switch at all, even with a row on disk.
  coordinatorSwitchApi.configure({ flagEnabled: () => false });
  const off = await dispatchOwnerCall('GET', '/api/machines', ownerAuth());
  assert.equal(off.res.status, 200);
  assert.equal(off.res.body.selfHub.switch, null);
});

// ---------------------------------------------------------------------------------------------
// The flag gate and the owner gate
// ---------------------------------------------------------------------------------------------

const NEW_ROUTES = Object.freeze([
  ['POST', PREFLIGHT_PATH],
  ['POST', SWITCH_PATH],
  ['GET', SWITCH_PATH],
  ['DELETE', `${SWITCH_PATH}/switch-1`],
]);

test('with the flag off every new route is a 404 not_found', async () => {
  world();
  coordinatorSwitchApi.configure({ flagEnabled: () => false });
  for (const [method, route] of NEW_ROUTES) {
    const { handled, res } = await dispatchOwnerCall(method, route, ownerAuth(), {});
    assert.equal(handled, true, `${method} ${route} is still a registered route`);
    assert.equal(res.status, 404, `${method} ${route} must 404 while the flag is off`);
    assert.deepEqual(res.body, { ok: false, error: 'not_found' });
  }

  // …and with the flag making no decision the same call reaches the handler: the flag is the ONLY gate.
  coordinatorSwitchApi.configure({ flagEnabled: null });
  const on = await dispatchOwnerCall('GET', SWITCH_PATH, ownerAuth());
  assert.equal(on.res.status, 200);
  assert.deepEqual(on.res.body, { ok: true, switch: null });
});

test('a non-owner principal is 403 not_owner on every new route', async () => {
  world();
  const auth = machineAuth();
  for (const [method, route] of NEW_ROUTES) {
    const { handled, res } = await dispatchOwnerCall(method, route, auth, {});
    assert.equal(handled, true);
    assert.equal(res.status, 403, `${method} ${route} must refuse a machine/pool principal`);
    assert.deepEqual(res.body, { ok: false, code: 'not_owner' });
  }
});

// ---------------------------------------------------------------------------------------------
// The facts route reads the WHOLE conversation vector
// ---------------------------------------------------------------------------------------------

/**
 * A REAL conversation store, built through lib/conversation-store-v2's own `ensureConversationStoreV2`
 * seam and seeded with THIS box's origin plus one FOREIGN origin (the old primary's row the facts route
 * could never show). Deliberately NOT a copy of `readConversationVector`'s selector logic: the facts
 * route calls the real store, so a wrong selector is caught by the real reader.
 */
function seededConversationStore(localId, foreignId, localSeq, foreignSeq) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    CREATE TABLE conversation_projection_deletes_v2 (
      delete_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, stable_key TEXT,
      deleted_at_ms INTEGER NOT NULL, published_at_ms INTEGER) STRICT;
  `);
  db.prepare('INSERT INTO instance_identity(instance_id, created_at, host_fingerprint, source) VALUES (?,?,?,?)')
    .run(localId, new Date(T0).toISOString(), 'fp', 'test');
  conversationStore.ensureConversationStoreV2(db);
  for (const [origin, seq] of [[localId, localSeq], [foreignId, foreignSeq]]) {
    db.prepare('INSERT INTO conversation_vv(origin_instance_id, max_seq) VALUES (?,?)').run(origin, seq);
  }
  return db;
}

test('the facts route reads the WHOLE conversation vector, so a FOREIGN origin is visible', async () => {
  const LOCAL = 'conv-local';
  const FOREIGN = 'conv-foreign';
  const store = seededConversationStore(LOCAL, FOREIGN, 4, 7);
  try {
    // The facts route reaches the store through lib/conversation-sync.js — the SAME read the
    // `/api/sync/conversation/v2/vector` owner op runs. The route used to pass
    // `{ scope: 'local-origin' }`, so this read answered ONLY the local key.
    world({ conversationSyncVector: (options) => conversationSync.readConversationVector(store, options) });

    const { handled, res } = await dispatchOwnerCall('GET', `${SWITCH_PATH}/facts`, ownerAuth());
    assert.equal(handled, true, 'the facts route is registered in the router table');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const keys = Object.keys(res.body.vectors.conversation).sort();
    assert.deepEqual(keys, [FOREIGN, LOCAL].sort(),
      `the whole vector, so the old primary's origin is visible: saw ${JSON.stringify(keys)}`);
    assert.equal(res.body.vectors.conversation[FOREIGN], 7, 'the foreign origin keeps its own sequence');
    assert.equal(res.body.vectors.conversation[LOCAL], 4, 'the local origin is still reported');
    assert.equal(res.body.nativeIds.conversation, LOCAL, 'instanceId is still THIS box');
  } finally {
    store.close();
  }
});

// The facts vector is what this box HOLDS, not what the CURRENT assignment says
// ---------------------------------------------------------------------------------------------

/**
 * A box that is now primary but still holds the replica row of the source that WAS primary
 * (`example-origin-1`, seq 136). The facts vector
 * must keep publishing that held cursor — the switch's drain check reads `history['example-origin-1']`, so
 * dropping the key the moment this box becomes primary left the orchestrator waiting `draining`
 * forever. The read goes through the REAL store over the fixture's own core handle.
 */
test('the facts vector keeps a HELD replica cursor for a source that is no longer the primary', async () => {
  const OLD_PRIMARY = 'example-origin-1';
  const REPLICA_LAST_SEQ = 136;
  let historyStore = null;
  const { deps } = world({
    populationHistoryMutate: async (op, args) => historyStore.mutate(op, args),
  });
  // The box's own assignment names ITSELF as primary (`[C, A]`, revision 3)…
  await assignPopulation(deps, [SELF]);
  historyStore = createPopulationHistoryStore({ getCoreDb: () => deps.db, selfInstanceId: SELF });
  historyStore.ensureOnce(deps.db);
  // …and the replica it took while OLD_PRIMARY held the post is still on disk.
  deps.db.prepare(
    'INSERT INTO population_history_replicas (pool_id, primary_instance_id, last_seq, updated_at) VALUES (?, ?, ?, ?)',
  ).run(POOL, OLD_PRIMARY, REPLICA_LAST_SEQ, T0);

  const { handled, res } = await dispatchOwnerCall('GET', `${SWITCH_PATH}/facts`, ownerAuth());
  assert.equal(handled, true, 'the facts route is registered in the router table');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.vectors.history[OLD_PRIMARY], REPLICA_LAST_SEQ,
    `the held replica cursor survives this box becoming primary: saw ${JSON.stringify(res.body.vectors.history)}`);
  assert.equal(res.body.vectors.history[SELF], 0, 'this box\'s own origin is still reported beside it');
});

// Brain coverage compares rows the old primary can SHIP
// ---------------------------------------------------------------------------------------------

/**
 * The old primary's own `brain_vv` stands above the
 * highest `brain_row_clock.origin_seq` still carrying that origin — a top hole, because a
 * re-stamped row moves off its seq. Memda's read answers both (`vector` = received/seen-through,
 * `heldVector` = shippable), and the facts payload publishes them SIDE BY SIDE: `vectors.brain` stays
 * the monotone received vector (what the TARGET side is measured by) and `shippable.brain` is the
 * source-side reading the snapshot must come from, or the target can never be shown to hold
 * everything the source can still send and the switch waits `draining`.
 */
test('the facts brain vector is the received one; shippable carries Memda\'s heldVector', async () => {
  const ORIGIN = 'example-brain-origin';
  world({ memdaJson: { vector: { [ORIGIN]: 27513 }, heldVector: { [ORIGIN]: 27504 } } });

  const { handled, res } = await dispatchOwnerCall('GET', `${SWITCH_PATH}/facts`, ownerAuth());
  assert.equal(handled, true, 'the facts route is registered in the router table');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.vectors.brain, { [ORIGIN]: 27513 },
    `vectors.brain is the monotone received vector (brain_vv): saw ${JSON.stringify(res.body.vectors.brain)}`);
  assert.deepEqual(res.body.shippable.brain, { [ORIGIN]: 27504 },
    `shippable.brain is the source-side high-water: saw ${JSON.stringify(res.body.shippable && res.body.shippable.brain)}`);
  assert.equal(res.body.nativeIds.brain, 'brain-1', 'instanceId is still THIS box');
  assert.equal(res.body.unavailable.includes('vectors.brain'), false, 'the read is available, not degraded');
});

test('a Memda that publishes no heldVector publishes no shippable brain map', async () => {
  const ORIGIN = 'example-brain-origin-legacy';
  // No `heldVector` key at all — the answer an older Memda gives (the field is additive).
  world({ memdaJson: { vector: { [ORIGIN]: 12 } } });

  const { handled, res } = await dispatchOwnerCall('GET', `${SWITCH_PATH}/facts`, ownerAuth());
  assert.equal(handled, true, 'the facts route is registered in the router table');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.vectors.brain, { [ORIGIN]: 12 }, 'the legacy answer is still reported');
  assert.equal(res.body.shippable && res.body.shippable.brain, undefined,
    'nothing to ship-snapshot is published, so the source side falls back to `vectors`');
});

// Conversation coverage compares rows the old primary can SHIP
// ---------------------------------------------------------------------------------------------

/**
 * Is the twin in the conversation store, and the facts payload answers it the same way:
 * Makes the conversation read ask the store for `heldVector` (per-origin max over
 * `conversation_item_clock` — the rows a peer walk can still be served) and publishes it as
 * `shippable.conversation` BESIDE the monotone received `vectors.conversation`. One clock row per
 * `stable_key`, re-stamped in place, means a re-stamped row leaves a hole in the seq stream its
 * first origin counts — and at a TOP hole a target can never be shown to hold everything the source
 * can still send, so the switch waits `draining`.
 */
test('the facts conversation vector is the received one; shippable carries the store\'s heldVector', async () => {
  const ORIGIN = 'example-conv-origin';
  world({
    conversationSyncVector: async () => ({
      instanceId: 'conv-1', vector: { [ORIGIN]: 9 }, heldVector: { [ORIGIN]: 7 }, seedDone: true,
    }),
  });

  const { handled, res } = await dispatchOwnerCall('GET', `${SWITCH_PATH}/facts`, ownerAuth());
  assert.equal(handled, true, 'the facts route is registered in the router table');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.vectors.conversation, { [ORIGIN]: 9 },
    `vectors.conversation is the monotone received vector (conversation_vv): saw ${JSON.stringify(res.body.vectors.conversation)}`);
  assert.deepEqual(res.body.shippable.conversation, { [ORIGIN]: 7 },
    `shippable.conversation is the source-side high-water: saw ${JSON.stringify(res.body.shippable && res.body.shippable.conversation)}`);
  assert.equal(res.body.nativeIds.conversation, 'conv-1', 'instanceId is still THIS box');
  assert.equal(res.body.unavailable.includes('vectors.conversation'), false, 'the read is available, not degraded');
});

test('a store that publishes no heldVector publishes no shippable conversation map, and shippable.brain is untouched', async () => {
  const ORIGIN = 'example-conv-origin-legacy';
  const BRAIN = 'example-brain-origin';
  // The conversation store answers the legacy shape (no `heldVector`) while Memda still publishes
  // its own — the two domains are merged into `shippable`, never overwritten wholesale.
  world({
    memdaJson: { vector: { [BRAIN]: 27513 }, heldVector: { [BRAIN]: 27504 } },
    conversationSyncVector: async () => ({ instanceId: 'conv-1', vector: { [ORIGIN]: 12 }, seedDone: true }),
  });

  const { handled, res } = await dispatchOwnerCall('GET', `${SWITCH_PATH}/facts`, ownerAuth());
  assert.equal(handled, true, 'the facts route is registered in the router table');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.vectors.conversation, { [ORIGIN]: 12 }, 'the legacy answer is still reported');
  assert.equal(res.body.shippable && res.body.shippable.conversation, undefined,
    'nothing to ship-snapshot is published, so the source side falls back to `vectors`');
  assert.deepEqual(res.body.shippable.brain, { [BRAIN]: 27504 },
    `the brain map from the same payload is untouched: saw ${JSON.stringify(res.body.shippable && res.body.shippable.brain)}`);
});
