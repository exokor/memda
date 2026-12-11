'use strict';

// The hub-role LIFECYCLE controller against the REAL store (SQLite over
// an in-memory core handle) and the REAL facade, with only the runtime/link/effects edges injected.
//
// WHY INTEGRATION. Every case here needs a DURABLE operation to resume: the facade is driven through
// its own owner preflight+commit, the store writes the real `hub_role`/`hub_role_operations` rows, and
// the assertion is on what a RESTART would read back (`load()` -> `currentHubRoleOperation()`), not on
// an in-memory preflight. The heavy `lib/api-router` require arrives through the shared fixture, which
// is why this file lives under tests-integration/ (tools/classify-test-tier.js).
//
// NO CLOCK, NO SLEEP, NO PORT. Every asynchronous step is a plain awaited promise, the fence cases are
// driven by a dependency that moves the world INSIDE the await (a stop, or a new commit), and the
// only timestamps are the fixture's fixed hub clock.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createHubRoleTestDeps,
  closeAllHubRoleFixtures,
  commitHubRole,
  dispatchOwnerCall,
  ownerAuth,
  ownerContext,
} = require('../tests/helpers/hub-role-fixture');
const { createHubRoleLifecycle } = require('../lib/hub-role-lifecycle');
const hubRoleApi = require('../lib/api/hub-role');
const { assignmentDigest } = require('../lib/population-contract');
// The two pure units this worker adds — the two-producer combiner and the legacy-path guard.
const { combineNativeAndHistory } = require('../lib/population-data-health');
const { createPopulationLegacyGuard } = require('../lib/population-legacy-guard');

const T0 = 1_700_000_000_000;
const SELF = 'box-self';
const POOL = 'pool-1';
const LEAF = 'box-leaf';
const PEER = 'box-peer';
const OWNER = ownerContext();

// lib/api-router.js is a module-level singleton: register() runs exactly once per process, and the
//  dispatches at the end of this file prove the row really is in the table.
hubRoleApi.register();

test.after(() => {
  hubRoleApi._resetForTests();
  closeAllHubRoleFixtures();
});

// --- injected edges ------------------------------------------------------------------------------

/** A runtime snapshot with exactly the fields the readiness proof chain reads. */
function fakeRuntime(overrides = {}) {
  const snap = {
    configured: true,
    coordinator: true,
    admissionReady: true,
    revision: 1,
    assignmentDigest: null,
    roots: [],
    self: SELF,
    admittedPeerIds: [],
    acknowledgements: [],
    ...overrides,
  };
  return { snapshot: () => ({ ...snap }) };
}

/** The narrow link reader: usage refs plus an optional healthy-catalog baseline (never wired = OFF). */
function fakeRemoteLink({ links = [], healthy = true, exposeCatalog = true } = {}) {
  const api = {
    listLinks: () => links.map((link) => ({ ...link })),
    heldPurposes: (link) => (link && Array.isArray(link.purposes) ? [...link.purposes] : []),
  };
  if (exposeCatalog) {
    api.hasHealthyCatalog = () => healthy === true;
    api.linkFor = () => ({ ready: true, closed: false });
  }
  return api;
}

/** The owner-pinned assignment this scenario's runtime must agree with. */
function assignmentFor(coordinatorIds, revision = 1) {
  return { poolId: POOL, authorityId: 'owner-1', revision, coordinatorIds }; // a later, different list must carry a higher revision (coordinator switch)
}

/**
 * Commit an ENABLED role and return everything the lifecycle needs. `coordinators` is the owner-pinned
 * assignment; `[SELF, LEAF]` makes this box a ROOT (catalog baseline proof), while a list without SELF
 * makes it a non-root access hub (primary-ACK proof).
 */
async function enabledScenario({ coordinators = [SELF, LEAF], extra = {} } = {}) {
  const assignment = assignmentFor(coordinators);
  const deps = createHubRoleTestDeps(SELF, [], {
    poolId: POOL,
    knownMachineIds: [SELF, LEAF, PEER],
    now: () => T0,
    ...extra,
  });
  await deps.population.setPopulationConfiguration({ expectedRevision: 0, assignment }, OWNER);
  await deps.hubRole.load();
  const operation = await commitHubRole(deps, { enabled: true, requestId: 'req-promote', expectedRevision: 0 });
  return { deps, assignment, digest: assignmentDigest(assignment), operation };
}

/**
 * Commit a DISABLED role (the demotion drain) over an already-enabled row, including the owner's
 * EXPLICIT reassignment of the population away from this box — which is what the facade's demotion
 * blocker requires before a demotion is even allowed.
 */
async function demoteScenario() {
  const scenario = await enabledScenario();
  await scenario.deps.population.setPopulationConfiguration(
    { expectedRevision: 1, assignment: assignmentFor([LEAF, PEER], 2) }, OWNER,
  );
  const operation = await commitHubRole(scenario.deps, {
    enabled: false, requestId: 'req-demote', expectedRevision: 1, acknowledgeLocalOnly: true,
  });
  return { ...scenario, operation };
}

function lifecycleFor(deps, overrides = {}) {
  return createHubRoleLifecycle({
    hubRole: deps.hubRole,
    population: deps.population,
    runtime: fakeRuntime({ assignmentDigest: overrides.digest, roots: overrides.roots ?? [], self: SELF }),
    remoteLink: fakeRemoteLink(),
    wallNow: () => T0,
    ...overrides,
  });
}

// --- criterion 1: the store read reports the CURRENT operation ------------------------------------

test('the store read reports the CURRENT operation (resulting_revision), not an older pending one', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF], now: () => T0 });
  await deps.hubRole.load();
  await commitHubRole(deps, { enabled: true, requestId: 'req-1', expectedRevision: 0 });
  await commitHubRole(deps, { enabled: true, requestId: 'req-2', expectedRevision: 1 });

  // A RESTART: the cache is dropped and rebuilt from the store's own read.
  deps.hubRole._resetForTests();
  deps.hubRole.configure({ db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null });
  await deps.hubRole.load();

  const current = deps.hubRole.currentHubRoleOperation();
  assert.ok(current, 'the reload resumes a durable operation');
  assert.equal(current.requestId, 'req-2', 'the CURRENT row is the one the role revision names');
  assert.equal(current.resultingRevision, deps.hubRole.currentHubRole().revision);
  assert.equal(current.state, 'promoting');
  // A copy: mutating what a caller was handed cannot corrupt the cache.
  current.state = 'box';
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'promoting');
});

test('load CLEARS the cached operation before a failed read, and never keeps a stale one', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF], now: () => T0 });
  await deps.hubRole.load();
  await commitHubRole(deps, { enabled: true, requestId: 'req-keep', expectedRevision: 0 });
  assert.equal(deps.hubRole.currentHubRoleOperation().requestId, 'req-keep');

  // The same cache, a store that now REFUSES: the failed read must leave the unconfigured default.
  deps.hubRole.configure({
    db: { hubRoleStoreMutate: () => { throw new Error('owner rpc unavailable'); } },
    selfInstanceId: deps.selfInstanceId,
    now: deps.now,
    onChanged: null,
  });
  await deps.hubRole.load();
  assert.equal(deps.hubRole.currentHubRoleOperation(), null, 'a failed read leaves no operation to resume');
  assert.equal(deps.hubRole.currentHubRole().state, 'unconfigured');
});

// --- criterion 2: blockers are DEMOTION-only ------------------------------------------------------

test('a coordinator blocker refuses an owner DEMOTION but never a promotion', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF], now: () => T0 });
  const blockers = [{ name: 'fleet-updates', assigneeInstanceId: SELF, revision: 1 }];
  deps.hubRole.configure({
    db: deps.dbModule,
    selfInstanceId: deps.selfInstanceId,
    now: deps.now,
    onChanged: null,
    effects: () => ({
      activeViewers: 0, pendingRequests: 0,
      alternateHubs: [{ instanceId: PEER, label: 'peer' }],
      coordinatorBlockers: blockers, effectsUnknown: false,
    }),
  });
  await deps.hubRole.load();

  const promoted = await deps.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, OWNER,
  );
  assert.ok(promoted.preflightId, 'a target that holds a writer responsibility can still be PREVIEWED for promotion');
  // The DEMOTION below is only a demotion once this target really IS a hub: commit the promotion, so
  // the blocker is guarding the act of DISABLING a hub rather than an unconfigured box's history edit.
  await deps.hubRole.setHubRole(
    { preflightId: promoted.preflightId, requestId: 'req-ac2-promote', expectedRevision: 0 }, OWNER,
  );
  assert.equal(deps.hubRole.currentHubRole().enabled, true);

  await assert.rejects(
    () => deps.hubRole.preflightHubRole(
      { enabled: false, historyMode: 'existing', expectedRevision: 1, acknowledgeLocalOnly: true }, OWNER,
    ),
    (error) => error.code === 'coordinator_assignment_required' && error.status === 409
      && Array.isArray(error.coordinatorBlockers) && error.coordinatorBlockers[0].name === 'fleet-updates',
  );
});

// The two demotion constraints are DEMOTION-only in the literal
// --- sense — they guard the ACT OF DISABLING a hub. A request that keeps `enabled:false` on a target
// --- that already is a box (or is unconfigured) disables nothing, so neither the coordinator-blocker
// --- rule nor the last-known-hub ACK has anything to guard. (The "History settings…" dialog sends
// --- exactly such a request: `{enabled:false, historyMode, expectedRevision}` on a box.)

test('a box that only changes history previews WITHOUT the local-only ACK (nothing is disabled)', async () => {
  // (a) UNCONFIGURED: no stored row at all — the default `enabled:false` is not "being disabled".
  const fresh = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF], now: () => T0 });
  fresh.hubRole.configure({
    db: fresh.dbModule, selfInstanceId: fresh.selfInstanceId, now: fresh.now, onChanged: null,
    effects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
  });
  await fresh.hubRole.load();
  const onUnconfigured = await fresh.hubRole.preflightHubRole(
    { enabled: false, historyMode: 'offline', expectedRevision: 0 }, OWNER,
  );
  assert.ok(onUnconfigured.preflightId, 'an unconfigured box previews a history-only change with no ACK');

  // (b) A stored BOX (`enabled:false`): walk through a promotion and back so the row really exists.
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF], now: () => T0 });
  deps.hubRole.configure({
    db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null,
    effects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
  });
  await deps.hubRole.load();
  await commitHubRole(deps, { enabled: true, requestId: 'req-h1-promote', expectedRevision: 0 });
  await commitHubRole(deps, { enabled: false, requestId: 'req-h1-demote', expectedRevision: 1, acknowledgeLocalOnly: true });
  assert.equal(deps.hubRole.currentHubRole().enabled, false, 'the target is a box with a stored row');

  const onBox = await deps.hubRole.preflightHubRole(
    { enabled: false, historyMode: 'on-demand', expectedRevision: 2 }, OWNER,
  );
  assert.ok(onBox.preflightId, 'a stored box previews a history-only change with no ACK');
  assert.equal(onBox.role.enabled, false);
});

test('a current hub demoting with no alternate hubs STILL needs the local-only ACK', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF], now: () => T0 });
  deps.hubRole.configure({
    db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null,
    effects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
  });
  await deps.hubRole.load();
  await commitHubRole(deps, { enabled: true, requestId: 'req-h2-promote', expectedRevision: 0 });

  await assert.rejects(
    () => deps.hubRole.preflightHubRole(
      { enabled: false, historyMode: 'existing', expectedRevision: 1 }, OWNER,
    ),
    (error) => error.code === 'last_known_hub_ack_required' && error.status === 409,
  );
  const acked = await deps.hubRole.preflightHubRole(
    { enabled: false, historyMode: 'existing', expectedRevision: 1, acknowledgeLocalOnly: true }, OWNER,
  );
  assert.ok(acked.preflightId, 'the explicit ACK unblocks the last known hub demotion');
});

test('a coordinator blocker constrains a DEMOTION only — a box changing history is never refused', async () => {
  // (a) A BOX (`enabled:false`) holding a coordinator responsibility, changing HISTORY only.
  const boxDeps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF, PEER], now: () => T0 });
  const boxEffects = mutableEffects({ alternateHubs: [] });
  boxDeps.hubRole.configure({
    db: boxDeps.dbModule, selfInstanceId: boxDeps.selfInstanceId, now: boxDeps.now, onChanged: null, effects: boxEffects,
  });
  await boxDeps.hubRole.load();
  await commitHubRole(boxDeps, { enabled: true, requestId: 'req-h3-promote', expectedRevision: 0 });
  await commitHubRole(boxDeps, { enabled: false, requestId: 'req-h3-demote', expectedRevision: 1, acknowledgeLocalOnly: true });
  boxEffects.sample.coordinatorBlockers.push({ name: 'fleet-updates', assigneeInstanceId: SELF, revision: 1 });

  const historyOnly = await boxDeps.hubRole.preflightHubRole(
    { enabled: false, historyMode: 'offline', expectedRevision: 2 }, OWNER,
  );
  assert.ok(historyOnly.preflightId, 'a box that only changes history is not refused coordinator_assignment_required');
  assert.equal(historyOnly.effects.coordinatorBlockers.length, 1, 'the preview still REPORTS the live blocker');

  // (b) The SAME blocker on a CURRENT HUB being demoted IS refused.
  const hubDeps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF, PEER], now: () => T0 });
  hubDeps.hubRole.configure({
    db: hubDeps.dbModule, selfInstanceId: hubDeps.selfInstanceId, now: hubDeps.now, onChanged: null,
    effects: () => ({
      activeViewers: 0, pendingRequests: 0,
      alternateHubs: [{ instanceId: PEER, label: 'peer' }],
      coordinatorBlockers: [{ name: 'fleet-updates', assigneeInstanceId: SELF, revision: 1 }], effectsUnknown: false,
    }),
  });
  await hubDeps.hubRole.load();
  await commitHubRole(hubDeps, { enabled: true, requestId: 'req-h3b-promote', expectedRevision: 0 });

  await assert.rejects(
    () => hubDeps.hubRole.preflightHubRole(
      { enabled: false, historyMode: 'existing', expectedRevision: 1, acknowledgeLocalOnly: true }, OWNER,
    ),
    (error) => error.code === 'coordinator_assignment_required' && error.status === 409
      && Array.isArray(error.coordinatorBlockers) && error.coordinatorBlockers[0].name === 'fleet-updates',
  );
});

// --- criteria 3/4: honest readiness, one advance out of promoting ---------------------------------

test('an unconfigured population stays setup_required and an ACK alone never makes it ready', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, now: () => T0 });
  await deps.hubRole.load();
  await commitHubRole(deps, { enabled: true, requestId: 'req-promote', expectedRevision: 0 });

  const lifecycle = lifecycleFor(deps, {
    runtime: fakeRuntime({ configured: false, admissionReady: true, assignmentDigest: null }),
    readDataReadiness: () => ({ ready: true }),
  });
  const first = await lifecycle.reconcileOnce();
  assert.equal(first.action, 'advance');
  assert.equal(first.state, 'degraded', 'promoting -> degraded is the ONE advance a failed proof makes');
  assert.equal(first.reason, 'setup_required');
  assert.equal(deps.hubRole.currentHubRole().state, 'degraded');
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'degraded');

  // Already degraded with the SAME code: no durable churn (there is no degraded -> degraded edge).
  const revision = deps.hubRole.currentHubRole().revision;
  const second = await lifecycle.reconcileOnce();
  assert.equal(second.action, 'observed');
  assert.equal(deps.hubRole.currentHubRole().revision, revision, 'a repeated failure never re-writes the operation');
  assert.equal(deps.hubRole.currentHubRoleOperation().details.reason, 'setup_required');
});

test('missing data readiness is data_setup_required, never a generic true or a raw ACK', async () => {
  const { deps, digest } = await enabledScenario();
  const lifecycle = lifecycleFor(deps, {
    digest,
    roots: [SELF, LEAF],
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: true }),
    remoteLink: fakeRemoteLink({ healthy: true }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.action, 'advance');
  assert.equal(result.state, 'degraded');
  assert.equal(result.reason, 'data_setup_required', 'a missing readDataReadiness provider is NOT ready');

  const snapshot = lifecycle.snapshot();
  assert.equal(snapshot.durableOperationState, 'degraded');
  assert.equal(snapshot.observed.ready, false);
  assert.equal(snapshot.observed.reason, 'data_setup_required');
  assert.equal(snapshot.observed.observedAt, T0);
  // The narrow view never publishes an operation id, actor, request hash or raw error.
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes('req-promote'), false);
  assert.equal(serialized.includes('owner-1'), false);
  assert.equal(snapshot.configuredRoots.length <= 2, true);
});

test('a missing ADMISSION proof reports coordinator_unreachable, and catalog readiness does not stand in', async () => {
  const { deps, digest } = await enabledScenario();
  const lifecycle = lifecycleFor(deps, {
    digest,
    roots: [SELF, LEAF],
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: false }),
    readDataReadiness: () => ({ ready: true }),
    remoteLink: fakeRemoteLink({ healthy: true }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.state, 'degraded');
  assert.equal(result.reason, 'coordinator_unreachable');
});

test('an ADMITTED source with an EMPTY but healthy baseline is ready — one advance, current revision', async () => {
  const { deps, digest } = await enabledScenario();
  const lifecycle = lifecycleFor(deps, {
    digest,
    roots: [SELF, LEAF],
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: true }),
    remoteLink: fakeRemoteLink({ healthy: true, links: [] }),
    readDataReadiness: () => ({ ready: true }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.action, 'advance');
  assert.equal(result.state, 'ready');
  assert.equal(result.reason, 'ready');
  assert.equal(deps.hubRole.currentHubRole().state, 'ready');
  assert.equal(deps.hubRole.currentHubRoleOperation().requestId, 'req-promote', 'the SAME request id is advanced');
  // An `advance` moves the OPERATION's state, not the role revision (only a commit bumps that): the
  // step is applied to the CURRENT revision the commit produced, and never invents a new one.
  assert.equal(deps.hubRole.currentHubRoleOperation().resultingRevision, 1);
  assert.equal(deps.hubRole.currentHubRole().revision, 1, 'one commit + one advance = one revision');
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'ready');

  const snapshot = lifecycle.snapshot();
  assert.equal(snapshot.durableOperationState, 'ready');
  assert.equal(snapshot.observed.state, 'ready');
  assert.equal(snapshot.observed.ready, true);
  assert.deepEqual(snapshot.configuredRoots, [SELF, LEAF]);
  assert.equal(snapshot.assignmentDigest, digest);

  // TERMINAL: a later health regression is OBSERVED, never a durable re-open of the ready operation.
  const unhealthy = lifecycleFor(deps, {
    digest,
    roots: [SELF, LEAF],
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: false }),
    readDataReadiness: () => ({ ready: true }),
  });
  const after = await unhealthy.reconcileOnce();
  assert.equal(after.action, 'none');
  assert.equal(after.reason, 'terminal');
  assert.equal(unhealthy.snapshot().observed.state, 'degraded', 'the OBSERVED state may degrade');
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'ready', '…while the durable operation stays terminal');
  assert.equal(deps.hubRole.currentHubRole().revision, 1);
});

test('an UNWIRED catalog reader is catalog_pending, never assumed healthy', async () => {
  const { deps, digest } = await enabledScenario();
  const lifecycle = lifecycleFor(deps, {
    digest,
    roots: [SELF, LEAF],
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: true }),
    remoteLink: fakeRemoteLink({ exposeCatalog: false }),
    readDataReadiness: () => ({ ready: true }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.state, 'degraded');
  assert.equal(result.reason, 'catalog_pending');
});

test('a NON-root access hub needs only the primary ACK — no full N catalog copies', async () => {
  const { deps, digest } = await enabledScenario({ coordinators: [PEER, LEAF] });
  // The primary's verified ACK arrives LATE, so the SAME controller sees both answers.
  const acks = [];
  const lifecycle = lifecycleFor(deps, {
    digest,
    roots: [PEER, LEAF],
    runtime: {
      snapshot: () => ({
        configured: true, coordinator: true, admissionReady: true, revision: 1,
        assignmentDigest: digest, roots: [PEER, LEAF], self: SELF, admittedPeerIds: [], acknowledgements: [...acks],
      }),
    },
    readDataReadiness: () => ({ ready: true }),
  });
  const withoutAck = await lifecycle.reconcileOnce();
  assert.equal(withoutAck.state, 'degraded', 'no verified primary ACK means no directory availability');
  assert.equal(withoutAck.reason, 'coordinator_unreachable');

  acks.push({ instanceId: PEER, assignmentDigest: digest, leaseMs: 90_000, expiresAt: T0 + 90_000, observedAt: T0 });
  const withAck = await lifecycle.reconcileOnce();
  assert.equal(withAck.state, 'ready', 'the primary ACK alone is the non-root directory proof');
  assert.equal(withAck.action, 'advance');
});

// --- criterion 5: the DEMOTION drain --------------------------------------------------------------

test('a drain with unknown effects or live users keeps draining and never force-closes a link', async () => {
  const { deps } = await demoteScenario();
  let reconcileCalls = 0;
  const link = { machineInstanceId: PEER, closed: false, socketGeneration: 7, purposes: ['bridge'], catalogUsers: 1, viewers: new Map() };
  const lifecycle = lifecycleFor(deps, {
    runtime: fakeRuntime({ configured: false, admissionReady: false }),
    releaseAmbient: () => { reconcileCalls += 1; return { ok: true, enabled: false, linked: [], closed: [PEER] }; },
    sampleEffects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: true,
    }),
    remoteLink: fakeRemoteLink({ links: [link] }),
  });
  const unknown = await lifecycle.reconcileOnce();
  assert.equal(unknown.action, 'draining');
  assert.equal(unknown.reason, 'effects_unknown');
  assert.equal(reconcileCalls, 1, 'the ambient release runs ONCE per pass, before the observation');
  assert.equal(deps.hubRole.currentHubRole().state, 'draining', 'an unknown observation never boxes the role');

  // A KNOWN sample with a live viewer + bridge hold still drains.
  const withUsers = lifecycleFor(deps, {
    releaseAmbient: () => ({}),
    sampleEffects: () => ({
      activeViewers: 2, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
    remoteLink: fakeRemoteLink({ links: [link] }),
  });
  const users = await withUsers.reconcileOnce();
  assert.equal(users.action, 'draining');
  assert.equal(users.reason, 'users_present');
  // Nothing here owns a close: the link object is untouched, generation and all.
  assert.equal(link.closed, false);
  assert.equal(link.socketGeneration, 7);
  assert.deepEqual(link.purposes, ['bridge']);
  assert.equal(deps.hubRole.currentHubRole().state, 'draining');
});

test('the last release advances the SAME operation to box, with no reassignment', async () => {
  const { deps } = await demoteScenario();
  const lifecycle = lifecycleFor(deps, {
    // The owner REASSIGNED the population away from this box before the demotion was allowed, so the
    // runtime truthfully reports it is no longer a coordinator — the production `assigned` guard then
    // lets the drain finish.
    runtime: fakeRuntime({ configured: false, coordinator: false, admissionReady: false, assignmentDigest: null }),
    releaseAmbient: () => ({ ok: true, enabled: false, linked: [], closed: [PEER] }),
    sampleEffects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
    remoteLink: fakeRemoteLink({ links: [{ machineInstanceId: PEER, closed: false, purposes: [], catalogUsers: 0, viewers: new Map() }] }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.action, 'advance');
  assert.equal(result.state, 'box');
  const operation = deps.hubRole.currentHubRoleOperation();
  assert.equal(operation.requestId, 'req-demote', 'the SAME request id and revision become box');
  assert.equal(operation.state, 'box');
  assert.equal(deps.hubRole.currentHubRole().state, 'box');
  // No responsibility was touched by the drain.
  assert.equal(await deps.hubRole.readMachineResponsibility('memory-home', OWNER), null);
  assert.equal(await deps.hubRole.readMachineResponsibility('fleet-updates', OWNER), null);
});

test('a stop DURING the awaited release cannot commit the drain step', async () => {
  const { deps } = await demoteScenario();
  const lifecycle = lifecycleFor(deps, {
    runtime: fakeRuntime({ configured: false, admissionReady: false }),
    releaseAmbient: () => { lifecycle.stop(); return { ok: true, enabled: false }; },
    sampleEffects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
    remoteLink: fakeRemoteLink({ links: [] }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'lifecycle_stopped');
  assert.equal(deps.hubRole.currentHubRole().state, 'draining', 'the stale pass committed nothing');
  assert.equal(lifecycle.snapshot().running, false);
  // Every later pass is refused too.
  const after = await lifecycle.reconcileOnce();
  assert.equal(after.code, 'lifecycle_stopped');
});

test('a NEW operation committed during the release supersedes the stale pass', async () => {
  const { deps } = await demoteScenario();
  const lifecycle = lifecycleFor(deps, {
    runtime: fakeRuntime({ configured: false, admissionReady: false }),
    releaseAmbient: async () => {
      // The owner re-promotes INSIDE the awaited release: the pass must not then box the new operation.
      await commitHubRole(deps, { enabled: true, requestId: 'req-again', expectedRevision: 2 });
      return { ok: true };
    },
    sampleEffects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
    remoteLink: fakeRemoteLink({ links: [] }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'hub_role_configuration_changed');
  assert.equal(deps.hubRole.currentHubRoleOperation().requestId, 'req-again');
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'promoting', 'the new operation was not advanced by the stale pass');
});

// --- criterion 3: fail-closed DI + single flight --------------------------------------------------

test('an unconfigured controller fails closed with copied diagnostics and writes nothing', async () => {
  const { deps } = await enabledScenario();
  const lifecycle = createHubRoleLifecycle({ hubRole: null, population: null, runtime: null, typo: () => {} });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'lifecycle_unconfigured');
  assert.deepEqual(result.missing, ['hubRole', 'population', 'runtime']);
  assert.deepEqual(result.diagnostics.unknown, ['typo'], 'an unknown dependency name is DROPPED and reported');
  const snapshot = lifecycle.snapshot();
  assert.equal(snapshot.durableOperationState, null);
  assert.equal(snapshot.unknown, true);
  assert.equal(deps.hubRole.currentHubRole().state, 'promoting', 'nothing was written');
});

test('reconcileOnce is single-flight: concurrent callers share one pass', async () => {
  const { deps, digest } = await enabledScenario();
  let releases = 0;
  const lifecycle = lifecycleFor(deps, {
    digest,
    roots: [SELF, LEAF],
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: true }),
    readDataReadiness: () => ({ ready: true }),
    releaseAmbient: () => { releases += 1; return {}; },
  });
  const [first, second] = await Promise.all([lifecycle.reconcileOnce(), lifecycle.reconcileOnce()]);
  assert.deepEqual(first, second, 'the second caller shares the in-flight pass');
  assert.equal(releases, 0, 'the enabled path never releases ambient holds');
  assert.equal(deps.hubRole.currentHubRole().state, 'ready');
});

test('the internal advance names the FIXED runtime principal, never a caller-supplied actor', async () => {
  const { deps, digest } = await enabledScenario();
  const seen = [];
  const facade = Object.create(deps.hubRole);
  const original = deps.hubRole.advanceHubRoleOperation;
  facade.advanceHubRoleOperation = (input, ownerContext) => {
    seen.push({ input, ownerContext });
    return original.call(deps.hubRole, input, ownerContext);
  };
  const lifecycle = createHubRoleLifecycle({
    hubRole: facade,
    population: deps.population,
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: true }),
    remoteLink: fakeRemoteLink(),
    readDataReadiness: () => ({ ready: true }),
    wallNow: () => T0,
  });
  await lifecycle.reconcileOnce();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].ownerContext.isOwner, true);
  assert.equal(seen[0].ownerContext.principalId, 'hub-role-runtime');
  assert.equal(seen[0].ownerContext.targetInstanceId, SELF);
  assert.equal(seen[0].input.expectedRevision, 1);
  assert.equal(seen[0].input.requestId, 'req-promote');
  assert.equal(deps.hubRole.currentHubRoleOperation().actorPrincipalId, 'owner-1',
    'the stored intent actor is preserved — the runtime advance never rewrites it');
});

// --- criterion 7: the lifecycle rides the EXISTING hosted-worker cadence ---------------------------

test('the machines-only sweep invokes the reconciler exactly once per tick, even with zero scope', async () => {
  const { startHostedSyncWorker, resolveHubRoleReconciler, NOOP_HUB_ROLE_RECONCILER } = require('../lib/hosted-sync-worker');
  const { waitFor } = require('../../../tools/wait-for');
  assert.equal(resolveHubRoleReconciler(undefined), NOOP_HUB_ROLE_RECONCILER, 'a standalone caller defaults to the NOOP');

  function workerWith(reconcileOnce) {
    let calls = 0;
    const started = startHostedSyncWorker({
      env: { CTM_INSTANCE_ID: 'worker-local' },
      db: { listMachineRows: () => [], getSyncHighWaterMark: () => 0, upsertMachineRow: () => 1, recordMachineProbe: () => 1 },
      fetch: async () => ({ ok: true, status: 200, headers: {}, json: async () => ({}) }),
      intervalMs: 60 * 60 * 1000,
      reconcileHubRole: () => ({ reconcileOnce: async () => { calls += 1; return reconcileOnce(); } }),
    });
    return { started, calls: () => calls };
  }

  const healthy = workerWith(() => ({ ok: true, action: 'none', reason: 'no_operation' }));
  try {
    await waitFor(() => {
      const machines = healthy.started.status().machines;
      return !!(machines && machines.hubRole);
    }, { label: 'the machines-only tick runs the role reconciler once' });
    assert.equal(healthy.calls(), 1, 'exactly ONE pass per tick');
    assert.equal(healthy.started.status().machines.hubRole.reason, 'no_operation', 'the pass is reported on the sweep');
    assert.equal(healthy.started.status().machines.probed, 0, 'zero scope is still swept — no per-machine loop');
  } finally {
    healthy.started.stop();
  }

  // A CONTROLLER fault is REPORTED as `machines.hubRole` and never crashes the worker or the probe.
  const broken = workerWith(() => { throw new Error('controller exploded'); });
  try {
    await waitFor(() => {
      const machines = broken.started.status().machines;
      return !!(machines && machines.hubRole);
    }, { label: 'the sweep still reaches the reconciler' });
    const machines = broken.started.status().machines;
    assert.equal(machines.hubRole.ok, false);
    assert.equal(machines.hubRole.code, 'hub_role_reconcile_failed');
    assert.equal(machines.hubRole.error, 'controller exploded');
    assert.equal(machines.ok, true, 'the probe verdict is still reported separately — a controller fault is not a probe failure');
  } finally {
    broken.started.stop();
  }
});

// --- The four production findings, each with its own regression case -----------------

test('the catalog proof covers EVERY admitted source, not just the 32 a preview may publish', async () => {
  const { deps, digest } = await enabledScenario();
  const sources = Array.from({ length: 100 }, (_v, index) => `box-src-${index}`);
  let unhealthy = null;
  // A per-source verdict: 99 healthy sources and ONE (index 98) with no baseline. The 32-item preview
  // bound is what a payload may PUBLISH; using it here would have hidden the failing source.
  const link = {
    listLinks: () => [],
    heldPurposes: () => [],
    linkFor: (id) => ({ id }),
    hasHealthyCatalog: (target) => !!(target && target.id !== unhealthy),
  };
  const runtime = fakeRuntime({
    assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: sources, admissionReady: true,
  });
  const lifecycle = lifecycleFor(deps, { digest, roots: [SELF, LEAF], runtime, remoteLink: link, readDataReadiness: () => ({ ready: true }) });

  unhealthy = sources[98];
  const blocked = await lifecycle.reconcileOnce();
  assert.equal(blocked.state, 'degraded', 'a source that is NOT the 33rd+ still blocks readiness');
  assert.equal(blocked.reason, 'catalog_pending');
  assert.equal(lifecycle.snapshot().localCounts.admittedSources, 100);

  unhealthy = null;
  const healthy = await lifecycle.reconcileOnce();
  assert.equal(healthy.state, 'ready', 'with every admitted source healthy the same controller is ready');
  assert.equal(healthy.action, 'advance');
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'ready');
});

test('a configure during the awaited release fences the pass (lifecycle_reconfigured)', async () => {
  const { deps } = await demoteScenario();
  const lifecycle = lifecycleFor(deps, {
    runtime: fakeRuntime({ configured: false, coordinator: false, admissionReady: false }),
    releaseAmbient: async () => { lifecycle.configure({ wallNow: () => T0 }); return {}; },
    sampleEffects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
    remoteLink: fakeRemoteLink({ links: [] }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'lifecycle_reconfigured', 'a reconfiguration is its own refusal, not a stop');
  assert.equal(deps.hubRole.currentHubRole().state, 'draining', 'the pass derived from the old deps committed nothing');
  assert.equal(lifecycle.diagnostics().generation > 0, true);
});

test('a REASSIGNMENT during the awaited release fences the pass on the population digest', async () => {
  const { deps } = await demoteScenario();
  const lifecycle = lifecycleFor(deps, {
    runtime: fakeRuntime({ configured: false, coordinator: false, admissionReady: false }),
    releaseAmbient: async () => {
      // The owner moves the assignment mid-pass: the readiness proof this pass computed is stale.
      await deps.population.setPopulationConfiguration(
        { expectedRevision: 2, assignment: assignmentFor([PEER, LEAF], 3) }, OWNER,
      );
      return {};
    },
    sampleEffects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
    remoteLink: fakeRemoteLink({ links: [] }),
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'hub_role_configuration_changed');
  assert.equal(deps.hubRole.currentHubRole().state, 'draining', 'no box step was committed on a stale assignment');
});

test('a stop AFTER the owner write was issued reports advanced:true and never rolls the step back', async () => {
  const { deps, digest } = await enabledScenario();
  const facade = Object.create(deps.hubRole);
  const original = deps.hubRole.advanceHubRoleOperation;
  const lifecycle = createHubRoleLifecycle({
    hubRole: facade,
    population: deps.population,
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: true }),
    remoteLink: fakeRemoteLink(),
    readDataReadiness: () => ({ ready: true }),
    wallNow: () => T0,
  });
  // The stop lands AFTER the owner write was issued: there is no compensating write, so the step
  // stands and the caller is told `advanced: true` rather than a bare, misleading failure.
  facade.advanceHubRoleOperation = async (input, ownerContext) => {
    const written = await original.call(facade, input, ownerContext);
    lifecycle.stop();
    return written;
  };
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'lifecycle_stopped');
  assert.equal(result.advanced, true, 'the issued write is reported, not hidden');
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'ready', 'the durable step stands');
});

test('a malformed or unreadable link usage sample keeps the drain open (unknown, not zero)', async () => {
  const { deps } = await demoteScenario();
  const zeroEffects = () => ({
    activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
  });
  const malformed = {
    'a missing viewer map': { listLinks: () => [{ closed: false, catalogUsers: 0 }], heldPurposes: () => [] },
    'a throwing heldPurposes': {
      listLinks: () => [{ closed: false, viewers: new Map(), catalogUsers: 0 }],
      heldPurposes: () => { throw new Error('usage reader exploded'); },
    },
    'a non-numeric catalog refcount': {
      listLinks: () => [{ closed: false, viewers: new Map(), catalogUsers: '1' }], heldPurposes: () => [],
    },
    'a missing usage reader': { listLinks: () => [] },
  };
  for (const [label, remoteLink] of Object.entries(malformed)) {
    const lifecycle = lifecycleFor(deps, {
      runtime: fakeRuntime({ configured: false, coordinator: false, admissionReady: false }),
      releaseAmbient: () => ({}),
      sampleEffects: zeroEffects,
      remoteLink,
    });
    const result = await lifecycle.reconcileOnce();
    assert.equal(result.action, 'draining', `${label}: a safe-looking zero is not proof`);
    assert.equal(result.reason, 'effects_unknown', label);
  }
  assert.equal(deps.hubRole.currentHubRole().state, 'draining');
});

test('readiness needs a NON-EMPTY active pool that the assignment names exactly', async () => {
  const { deps } = await enabledScenario();
  const assignment = deps.population.currentPopulationConfiguration().assignment;
  const digest = assignmentDigest(assignment);
  let pool = '';
  const population = {
    currentPopulationConfiguration: () => deps.population.currentPopulationConfiguration(),
    activePoolId: () => pool,
  };
  const lifecycle = createHubRoleLifecycle({
    hubRole: deps.hubRole,
    population,
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: true }),
    remoteLink: fakeRemoteLink(),
    readDataReadiness: () => ({ ready: true }),
    wallNow: () => T0,
  });
  const noPool = await lifecycle.reconcileOnce();
  assert.equal(noPool.state, 'degraded', 'an assignment with no pool to verify against is NOT verified');
  assert.equal(noPool.reason, 'setup_required');

  pool = POOL;
  const withPool = await lifecycle.reconcileOnce();
  assert.equal(withPool.state, 'ready', 'the same facts with the real pool are ready');
});

// --- Blockers are DEMOTION-only, an unknown sample is never a zero, and a
// --- stale pass neither writes nor publishes ---------------------------------------------------------

/** A mutable effects provider: the test moves the world between a preflight and its commit. */
function mutableEffects(initial = {}) {
  const sample = {
    activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [],
    effectsUnknown: false, ...initial,
  };
  const provider = () => sample;
  provider.sample = sample;
  return provider;
}

test('a coordinator blocker that MOVES between a promotion preflight and its commit is not a stale preview', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF, PEER], now: () => T0 });
  const effects = mutableEffects({
    alternateHubs: [{ instanceId: PEER, label: 'peer' }],
    coordinatorBlockers: [{ name: 'fleet-updates', assigneeInstanceId: SELF, revision: 1 }],
  });
  deps.hubRole.configure({
    db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null, effects,
  });
  await deps.hubRole.load();

  const preflight = await deps.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, OWNER,
  );
  assert.equal(preflight.effects.coordinatorBlockers.length, 1,
    'the preview still REPORTS the live blocker — it is the signature that must not treat it as a promotion constraint');

  // The blocker CHANGES (a second responsibility moves onto this box) between preview and commit.
  effects.sample.coordinatorBlockers.push({ name: 'memory-home', assigneeInstanceId: SELF, revision: 2 });

  const committed = await deps.hubRole.setHubRole(
    { preflightId: preflight.preflightId, requestId: 'req-r1', expectedRevision: 0 }, OWNER,
  );
  assert.equal(committed.role.enabled, true, 'a promotion is never blocked by a coordinator responsibility');
  assert.equal(committed.role.revision, 1);
  assert.equal(committed.operation.state, 'promoting');
  assert.equal(committed.replayed, false);
});

test('a blocker that appears between a DEMOTION preflight and its commit is still a stale preview', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF, PEER], now: () => T0 });
  const effects = mutableEffects({ alternateHubs: [{ instanceId: PEER, label: 'peer' }] });
  deps.hubRole.configure({
    db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null, effects,
  });
  await deps.hubRole.load();
  await commitHubRole(deps, { enabled: true, requestId: 'req-r2-promote', expectedRevision: 0 });

  const preflight = await deps.hubRole.preflightHubRole(
    { enabled: false, historyMode: 'existing', expectedRevision: 1, acknowledgeLocalOnly: true }, OWNER,
  );
  effects.sample.coordinatorBlockers.push({ name: 'memory-home', assigneeInstanceId: SELF, revision: 1 });

  await assert.rejects(
    () => deps.hubRole.setHubRole(
      { preflightId: preflight.preflightId, requestId: 'req-r2-demote', expectedRevision: 1 }, OWNER,
    ),
    (error) => error.code === 'preflight_stale' && error.status === 409,
  );
  assert.equal(deps.hubRole.currentHubRole().enabled, true, 'the stale demotion committed nothing');
  assert.equal(deps.hubRole.currentHubRole().revision, 1);
});

test('a population REASSIGNMENT between a promotion preflight and its commit is still a stale preview', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF, LEAF, PEER], now: () => T0 });
  await deps.population.setPopulationConfiguration({ expectedRevision: 0, assignment: assignmentFor([SELF, LEAF]) }, OWNER);
  deps.hubRole.configure({
    db: deps.dbModule,
    selfInstanceId: deps.selfInstanceId,
    now: deps.now,
    onChanged: null,
    effects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
      populationAssignment: deps.population.currentPopulationConfiguration().assignment,
    }),
  });
  await deps.hubRole.load();

  const preflight = await deps.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, OWNER,
  );
  assert.equal(preflight.setupRequired, false, 'a verified assignment is not setup-required');

  // The owner moves the ROOTS: the chosen population is no longer the one the preview judged.
  await deps.population.setPopulationConfiguration(
    { expectedRevision: 1, assignment: assignmentFor([LEAF, PEER], 2) }, OWNER,
  );
  await assert.rejects(
    () => deps.hubRole.setHubRole(
      { preflightId: preflight.preflightId, requestId: 'req-r3', expectedRevision: 0 }, OWNER,
    ),
    (error) => error.code === 'preflight_stale' && error.status === 409,
  );
  assert.equal(deps.hubRole.currentHubRole().revision, 0, 'the reassigned preview committed nothing');
});

// Rule: the preview TTL is 10 min, but the SIGNATURE check — not the TTL — is what
// --- refuses a commit whose facts moved. The clock is injected, so these are exact boundaries. -----

/** A deps bundle whose clock the test advances by hand (`deps.now` reads the mutable `clock`). */
function ttlScenario(initialClock) {
  let clock = initialClock;
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF, PEER], now: () => clock });
  const effects = mutableEffects({ alternateHubs: [] });
  deps.hubRole.configure({
    db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null, effects,
  });
  return {
    deps,
    effects,
    at: (ms) => { clock = initialClock + ms; },
  };
}

test('the preview TTL is 600_000 ms and a human-paced commit at +599_999 ms still lands', async () => {
  const scenario = ttlScenario(T0);
  const { deps } = scenario;
  await deps.hubRole.load();

  assert.equal(deps.hubRole.PREFLIGHT_TTL_MS, 600_000, 'a preview lasts as long as a human reads it');

  const preflight = await deps.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, OWNER,
  );
  scenario.at(599_999);
  const committed = await deps.hubRole.setHubRole(
    { preflightId: preflight.preflightId, requestId: 'req-ttl-1', expectedRevision: 0 }, OWNER,
  );
  assert.equal(committed.role.enabled, true, 'a commit just inside the TTL is applied');
  assert.equal(committed.role.revision, 1);
  assert.equal(committed.replayed, false);
});

test('one millisecond past the TTL the same preview is refused preflight_stale', async () => {
  const scenario = ttlScenario(T0);
  const { deps } = scenario;
  await deps.hubRole.load();

  const preflight = await deps.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, OWNER,
  );
  scenario.at(600_001);
  await assert.rejects(
    () => deps.hubRole.setHubRole(
      { preflightId: preflight.preflightId, requestId: 'req-ttl-2', expectedRevision: 0 }, OWNER,
    ),
    (error) => error.code === 'preflight_stale' && error.status === 409,
  );
  assert.equal(deps.hubRole.currentHubRole().revision, 0, 'an expired preview committed nothing');
});

test('a changed effects SIGNATURE is refused at +1 ms — long before the TTL is anywhere near', async () => {
  const scenario = ttlScenario(T0);
  const { deps, effects } = scenario;
  await deps.hubRole.load();

  const preflight = await deps.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, OWNER,
  );
  // The world moves under the preview: another hub appears where there was none.
  effects.sample.alternateHubs.push({ instanceId: PEER, label: 'peer' });
  scenario.at(1);
  await assert.rejects(
    () => deps.hubRole.setHubRole(
      { preflightId: preflight.preflightId, requestId: 'req-ttl-3', expectedRevision: 0 }, OWNER,
    ),
    (error) => error.code === 'preflight_stale' && error.status === 409,
  );
  assert.equal(deps.hubRole.currentHubRole().revision, 0, 'a stale-signature preview committed nothing');
});

test('an INCOMPLETE effect sample never closes a drain, on the DI edge or the facade fallback', async () => {
  const { deps } = await demoteScenario();
  const partial = {
    'no alternateHubs array': { activeViewers: 0, pendingRequests: 0, coordinatorBlockers: [], effectsUnknown: false },
    'no coordinatorBlockers array': { activeViewers: 0, pendingRequests: 0, alternateHubs: [], effectsUnknown: false },
    'no effectsUnknown flag': { activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [] },
    'a numeric-STRING viewer count': {
      activeViewers: '0', pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    },
    'a NaN viewer count': {
      activeViewers: NaN, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    },
    'a fractional viewer count': {
      activeViewers: 0.5, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    },
    'a NEGATIVE viewer count': {
      activeViewers: -1, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    },
  };
  for (const [label, sample] of Object.entries(partial)) {
    const lifecycle = lifecycleFor(deps, {
      runtime: fakeRuntime({ configured: false, coordinator: false, admissionReady: false }),
      releaseAmbient: () => ({}),
      sampleEffects: () => sample,
      remoteLink: fakeRemoteLink({ links: [] }),
    });
    const result = await lifecycle.reconcileOnce();
    assert.equal(result.action, 'draining', `${label}: a safe-looking 0 is not proof`);
    assert.equal(result.reason, 'effects_unknown', label);
  }

  // The SAME rule on the facade fallback (no injected `sampleEffects`): a partial provider is unknown.
  deps.hubRole.configure({
    db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null,
    effects: () => ({ activeViewers: 0, pendingRequests: 0 }),
  });
  const viaFacade = createHubRoleLifecycle({
    hubRole: deps.hubRole,
    population: deps.population,
    runtime: fakeRuntime({ configured: false, coordinator: false, admissionReady: false }),
    remoteLink: fakeRemoteLink({ links: [] }),
    releaseAmbient: () => ({}),
    wallNow: () => T0,
  });
  const fallback = await viaFacade.reconcileOnce();
  assert.equal(fallback.action, 'draining');
  assert.equal(fallback.reason, 'effects_unknown');
  assert.equal(deps.hubRole.currentHubRole().state, 'draining', 'the drain stayed open throughout');
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'draining');
});

test('a malformed or partial effects provider never reads as a known zero in the preview', async () => {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF], now: () => T0 });
  const HUBS = [{ instanceId: PEER, label: 'peer' }];
  const BLOCKERS = [{ name: 'fleet-updates', assigneeInstanceId: SELF, revision: 1 }];
  const complete = {
    activeViewers: 3, pendingRequests: 1, alternateHubs: HUBS, coordinatorBlockers: BLOCKERS, effectsUnknown: false,
  };
  // The unknown flag is per-SAMPLE, and so is the fallback: a malformed count stays UNPROVEN — `null`
  // (never coalesced to a plausible-looking 0, which the presenter would render as a hard
  // zero) — while every OTHER field that is independently well-typed is PRESERVED, not reset. Only the
  // field that is actually invalid loses its value.
  const expectFor = (overrides = {}) => ({
    activeViewers: 3, pendingRequests: 1, alternateHubs: HUBS, coordinatorBlockers: BLOCKERS, ...overrides,
  });
  const cases = [
    { label: 'a numeric-STRING viewer count', sample: { ...complete, activeViewers: '3' }, expect: expectFor({ activeViewers: null }) },
    { label: 'a NaN viewer count', sample: { ...complete, activeViewers: NaN }, expect: expectFor({ activeViewers: null }) },
    { label: 'a fractional viewer count', sample: { ...complete, activeViewers: 1.5 }, expect: expectFor({ activeViewers: null }) },
    { label: 'a NEGATIVE viewer count', sample: { ...complete, activeViewers: -1 }, expect: expectFor({ activeViewers: null }) },
    { label: 'a MISSING pending count', sample: { ...complete, pendingRequests: undefined }, expect: expectFor({ pendingRequests: null }) },
    { label: 'a null pending count', sample: { ...complete, pendingRequests: null }, expect: expectFor({ pendingRequests: null }) },
    { label: 'a MISSING hubs array', sample: { ...complete, alternateHubs: undefined }, expect: expectFor({ alternateHubs: [] }) },
    { label: 'a non-array blocker list', sample: { ...complete, coordinatorBlockers: 'none' }, expect: expectFor({ coordinatorBlockers: [] }) },
    { label: 'no effectsUnknown flag', sample: { ...complete, effectsUnknown: undefined }, expect: expectFor() },
  ];
  for (const { label, sample, expect } of cases) {
    deps.hubRole.configure({
      db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null, effects: () => sample,
    });
    await deps.hubRole.load();
    const preflight = await deps.hubRole.preflightHubRole(
      { enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, OWNER,
    );
    const effects = preflight.effects;
    assert.equal(effects.effectsUnknown, true, `${label}: an invalid field never reads as a known-safe sample`);
    assert.equal(effects.activeViewers, expect.activeViewers, label);
    assert.equal(effects.pendingRequests, expect.pendingRequests, label);
    assert.deepEqual(effects.alternateHubs, expect.alternateHubs, label);
    assert.deepEqual(effects.coordinatorBlockers, expect.coordinatorBlockers, label);
  }

  // A COMPLETE sample stays KNOWN and keeps its real numbers — the unknown flag is the only verdict.
  deps.hubRole.configure({
    db: deps.dbModule, selfInstanceId: deps.selfInstanceId, now: deps.now, onChanged: null, effects: () => complete,
  });
  await deps.hubRole.load();
  const known = await deps.hubRole.preflightHubRole(
    { enabled: true, historyMode: 'on-demand', expectedRevision: 0 }, OWNER,
  );
  assert.equal(known.effects.effectsUnknown, false);
  assert.equal(known.effects.activeViewers, 3);
  assert.equal(known.effects.pendingRequests, 1);
  assert.deepEqual(known.effects.alternateHubs, HUBS);
  assert.deepEqual(known.effects.coordinatorBlockers, BLOCKERS);
});

test('a demotion pass whose operation was superseded issues NO ambient release', async () => {
  const { deps } = await demoteScenario();
  let releases = 0;
  let reads = 0;
  const facade = Object.create(deps.hubRole);
  // The FIRST read (the pass's own snapshot) sees the durable draining operation; the read the FENCE
  // makes sees a NEWER one — the owner committed something else while this pass was being built.
  facade.currentHubRoleOperation = () => {
    reads += 1;
    const operation = deps.hubRole.currentHubRoleOperation();
    return reads === 1 ? operation : { ...operation, requestId: 'req-newer', resultingRevision: 99 };
  };
  const lifecycle = createHubRoleLifecycle({
    hubRole: facade,
    population: deps.population,
    runtime: fakeRuntime({ configured: false, coordinator: false, admissionReady: false }),
    remoteLink: fakeRemoteLink({ links: [] }),
    releaseAmbient: () => { releases += 1; return {}; },
    sampleEffects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
    wallNow: () => T0,
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'operation_superseded');
  assert.equal(releases, 0, 'a stale pass never even ISSUES the ambient release');
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'draining', 'and never advances the operation');
});

test('a stop raised by a readiness getter is refused BEFORE any observation is published', async () => {
  const { deps, digest } = await enabledScenario();
  const lifecycle = createHubRoleLifecycle({
    hubRole: deps.hubRole,
    population: deps.population,
    runtime: {
      snapshot: () => {
        // The READINESS GETTERS can move the world: this one stops the controller mid-proof.
        lifecycle.stop();
        return {
          configured: true, coordinator: true, admissionReady: true, revision: 1,
          assignmentDigest: digest, roots: [SELF, LEAF], self: SELF, admittedPeerIds: [LEAF], acknowledgements: [],
        };
      },
    },
    remoteLink: fakeRemoteLink(),
    readDataReadiness: () => ({ ready: true }),
    wallNow: () => T0,
  });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'lifecycle_stopped');
  const observed = lifecycle.snapshot().observed;
  assert.equal(observed.state, null, 'a stopped pass publishes no fresh ready/degraded proof');
  assert.equal(observed.ready, false);
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'promoting', 'and commits nothing');
  assert.equal(deps.hubRole.currentHubRole().revision, 1);
});

test('a reconfiguration invalidates the previous READY proof to an honest unknown', async () => {
  const { deps, digest } = await enabledScenario();
  const lifecycle = lifecycleFor(deps, {
    digest,
    roots: [SELF, LEAF],
    runtime: fakeRuntime({ assignmentDigest: digest, roots: [SELF, LEAF], admittedPeerIds: [LEAF], admissionReady: true }),
    readDataReadiness: () => ({ ready: true }),
  });
  const first = await lifecycle.reconcileOnce();
  assert.equal(first.state, 'ready');
  assert.equal(lifecycle.snapshot().observed.ready, true);

  lifecycle.configure({ wallNow: () => T0 });
  const after = lifecycle.snapshot();
  assert.equal(after.observed.state, null, 'the proof came from the OLD deps — it is not re-attributed to the new ones');
  assert.equal(after.observed.ready, false);
  assert.equal(after.unknown, true);
  assert.equal(after.localCounts.activeViewers, 0);
  // The DURABLE state is untouched by the invalidation: only the observed proof is withdrawn.
  assert.equal(deps.hubRole.currentHubRoleOperation().state, 'ready');
});

// ---------------------------------------------------------------------------------------------
// The pure two-producer combiner and the pure legacy guard. Both are
// pure, so they need no store read, no clock and no process — but they live beside the lifecycle
// cases because the lifecycle's readiness proof is the combiner's first consumer.
// ---------------------------------------------------------------------------------------------

test('combined health: ready needs BOTH halves configured, ready, digest-equal and really stamped', () => {
  const digest = 'a'.repeat(64);
  const native = { configured: true, ready: true, mode: 'primary', digest, observedAt: T0 };
  const history = { configured: true, ready: true, digest, observedAt: T0 + 5 };
  // The happy path: `observedAt` is the MIN of the two REAL stamps (never a getter's clock), and the
  // shared digest is published.
  assert.deepEqual(combineNativeAndHistory(native, history),
    { ready: true, reason: 'ready', mode: 'primary', observedAt: T0, digest });
  // One half still catching up is exactly that — never ready, and never "setup required".
  assert.equal(combineNativeAndHistory({ ...native, ready: false }, history).reason, 'native_catching_up');
  assert.equal(combineNativeAndHistory(native, { ...history, ready: false }).reason, 'history_catching_up');
  assert.equal(combineNativeAndHistory({ ...native, ready: false }, history).ready, false);
  // A MOVED digest is the loud case: both halves may claim ready, but they do not agree.
  assert.deepEqual(combineNativeAndHistory(native, { ...history, digest: 'b'.repeat(64) }),
    { ready: false, reason: 'digest_mismatch', mode: 'primary', observedAt: T0, digest: null });
  // An absent/unknown/empty digest is never a match — and never reported as a mismatch either.
  for (const pair of [
    [{ ...native, digest: null }, history],
    [{ ...native, digest: '' }, history],
    [native, { ...history, digest: null }],
    [native, { ...history, digest: '' }],
    [{ ...native, digest: undefined }, history],
  ]) {
    const result = combineNativeAndHistory(pair[0], pair[1]);
    assert.equal(result.reason, 'data_setup_required', JSON.stringify(pair[0].digest));
    assert.equal(result.ready, false);
  }
  // Unconfigured, stopped, or an unreadable half: never ready, no fabricated stamp.
  assert.equal(combineNativeAndHistory({ ...native, configured: false }, history).reason, 'data_setup_required');
  assert.equal(combineNativeAndHistory(native, { ...history, configured: false }).reason, 'data_setup_required');
  assert.equal(combineNativeAndHistory({ ...native, stopped: true }, history).ready, false);
  assert.equal(combineNativeAndHistory(null, history).reason, 'data_setup_required');
  assert.equal(combineNativeAndHistory(native, undefined).reason, 'data_setup_required');
  assert.deepEqual(combineNativeAndHistory(undefined, null),
    { ready: false, reason: 'data_setup_required', mode: 'unknown', observedAt: null, digest: null });
  // A missing/zero/non-numeric stamp proves no observation: not ready, and `observedAt` stays null
  // (a partial stamp is never an age).
  assert.equal(combineNativeAndHistory({ ...native, observedAt: 0 }, history).ready, false);
  assert.equal(combineNativeAndHistory(native, { ...history, observedAt: '2026-11-08T00:00:00Z' }).ready, false);
  assert.equal(combineNativeAndHistory({ ...native, observedAt: 0 }, history).observedAt, null);
  // The mode is the NATIVE producer's own role, preserved (a leaf/offline box keeps its mode).
  assert.equal(combineNativeAndHistory({ ...native, mode: 'nonprimary' }, history).mode, 'nonprimary');
});

test('legacy guard: the refusal is decided from the CACHE alone — before any handler read or write', async () => {
  const counters = { cacheReads: 0, writes: 0, handlerReads: 0, handlerWrites: 0 };
  const configuration = (view, known) => ({
    configurationStateKnown: () => { counters.cacheReads += 1; return known; },
    currentPopulationConfiguration: () => { counters.cacheReads += 1; return view; },
  });
  // A sentinel "request/handler" whose read seam must stay untouched: the guard may not read a body,
  // resolve an actor/url or reach a store before it decides.
  const request = {
    url: '/api/sync/apply',
    headers: {},
    on: () => { counters.handlerReads += 1; },
    readJsonRequestBody: () => { counters.handlerReads += 1; },
  };
  const res = { writeHead: () => { counters.writes += 1; }, end: () => { counters.writes += 1; } };
  const sent = [];
  const sendJson = (r, status, payload) => { sent.push({ status, payload }); };
  const assignment = assignmentFor([SELF]);
  const configured = createPopulationLegacyGuard({
    configuration: configuration({ configured: true, revision: 1, assignment, updatedAt: T0 }, true),
  });
  assert.equal(configured.refuseLegacySync(request, res, sendJson), true, 'a configured node refuses the legacy path');
  assert.deepEqual(sent, [{ status: 409, payload: { ok: false, error: 'population_protocol_required' } }]);
  assert.equal(counters.writes, 0, 'the guard never wrote the response itself');
  assert.equal(counters.handlerReads, 0);
  assert.equal(counters.handlerWrites, 0);
  assert.equal(counters.cacheReads, 2, 'the decision came from the two cached getters — no store, no IO');

  // NOT KNOWN (never read, or the read failed) is 503 — never a licence to run the old loop.
  const unknown = createPopulationLegacyGuard({
    configuration: configuration({ configured: false, revision: 0, assignment: null, updatedAt: 0 }, false),
  });
  sent.length = 0;
  assert.equal(unknown.refuseLegacySync(request, res, sendJson), true);
  assert.deepEqual(sent, [{ status: 503, payload: { ok: false, error: 'population_setup_required' } }]);

  // The ONE genuine legacy case: the owner ACTUALLY answered "no assignment" — allowed, nothing written.
  const legacy = createPopulationLegacyGuard({
    configuration: configuration({ configured: false, revision: 0, assignment: null, updatedAt: 0 }, true),
  });
  sent.length = 0;
  assert.equal(legacy.refuseLegacySync(request, res, sendJson), false, 'a genuine legacy node is served as before');
  assert.deepEqual(sent, []);
  assert.equal(counters.writes, 0, 'an allowed request is not written to by the guard at all');

  // A malformed cached view is setup-required, and a throwing getter never escapes the guard.
  const malformed = createPopulationLegacyGuard({ configuration: configuration({ configured: true, revision: 0, assignment: null }, true) });
  sent.length = 0;
  assert.equal(malformed.refuseLegacySync(request, res, sendJson), true);
  assert.deepEqual(sent, [{ status: 503, payload: { ok: false, error: 'population_setup_required' } }]);
  const throwing = createPopulationLegacyGuard({
    configuration: {
      configurationStateKnown: () => { throw new Error('cache exploded'); },
      currentPopulationConfiguration: () => null,
    },
  });
  sent.length = 0;
  assert.equal(throwing.refuseLegacySync(request, res, sendJson), true);
  assert.deepEqual(sent, [{ status: 503, payload: { ok: false, error: 'population_setup_required' } }]);

  // The REAL cache over the fixture's own store (criterion 6): unknown until the boot read completes,
  // then the owner's own answer. This is the production module, not a double.
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF], now: () => T0 });
  const realGuard = createPopulationLegacyGuard({ configuration: deps.population });
  sent.length = 0;
  assert.equal(realGuard.refuseLegacySync(request, res, sendJson), true, 'a never-read cache is NOT a legacy node');
  assert.equal(sent[0].status, 503);
  await deps.population.load();
  sent.length = 0;
  assert.equal(realGuard.refuseLegacySync(request, res, sendJson), false, 'the owner really answered: no assignment');
  await deps.population.setPopulationConfiguration({ expectedRevision: 0, assignment: assignmentFor([SELF]) }, OWNER);
  sent.length = 0;
  assert.equal(realGuard.refuseLegacySync(request, res, sendJson), true, 'and a configured box refuses the old loop');
  assert.deepEqual(sent, [{ status: 409, payload: { ok: false, error: 'population_protocol_required' } }]);
  deps.cleanup();
});

// The coordinator switch
// enables the target's hub role through THIS route — `PUT /api/hub-role` — and the automatic main
// machine that route runs on an enable would have the target assign ITSELF `memory-home`, which is
// exactly the row the copy feed refuses to run without naming the old primary
// (lib/population-data-policy.js:250-255,457-460). The rehearsal hit it.
//
// WHY INTEGRATION. The commit is only reachable through the registration table lib/api/hub-role.js's
// `register()` writes into lib/api-router.js, and the shared fixture pulls that heavy require in —
// which is exactly what tools/classify-test-tier.js reads as "integration".
//
// NO CLOCK, NO PORT, NO CHILD PROCESS. Everything is dispatched in-process through the REAL router,
// the REAL owner-principal check, the REAL facade and the REAL store over a fresh in-memory core
// handle, with the fixture's fixed hub clock. The automatic main machine is the ONE injected
// collaborator here (it is a spy: the point under test is whether it is called at all).
//
// The contract: a commit whose `switchId` matches an ACTIVE `target` row on THIS machine is
// enabled without the automatic main-machine call; every other commit — a foreign switch id, a missing
// one, a non-string, or a row that is no longer active (or is a different role) — behaves exactly as
// today. The response is a 202 with the operation and the role in every case.

const OLD = 'box-old';
const SWITCH_ID = 'sw-2026-11-12';

/**
 * A fresh world: this box, its pool, the real facades over a fresh in-memory handle, and a SPY in
 * place of lib/auto-main-machine.js. `switches` seeds durable switch rows the way the participant
 * routes do (`PUT /api/coordinator-switch/claim` writes the caller's own `target` row).
 */
function scenario(switches = []) {
  const deps = createHubRoleTestDeps(SELF, [], { poolId: POOL, knownMachineIds: [SELF, OLD], now: () => T0 });
  const calls = [];
  hubRoleApi.configure({
    ...deps,
    autoMainMachine: {
      ensureAutomaticMainMachine: async (ctx, options) => {
        calls.push({ ctx, options });
        return { assigned: true, name: 'memory-home', assigneeInstanceId: SELF };
      },
    },
  });
  return { deps, calls, switches };
}

/** One switch row, exactly as a participant route would write it on THIS machine. */
async function seedSwitch(deps, { switchId = SWITCH_ID, role = 'target', phase = 'preparing' } = {}) {
  await deps.hubRole.switchStoreCall('switchStart', {
    switchId,
    role,
    kind: 'switch',
    poolId: POOL,
    orchestratorId: OLD,
    oldPrimaryId: OLD,
    targetId: SELF,
    priorIds: [OLD],
    baseRevision: 3,
    phase,
    at: T0,
  });
}

/** One owner role commit through the REAL route: preflight, then the 202 commit. */
async function roleCommit(body) {
  const preflight = await dispatchOwnerCall('POST', '/api/hub-role/preflight', ownerAuth(), {
    enabled: true, historyMode: 'existing', expectedRevision: 0,
  });
  assert.equal(preflight.res.status, 200, `the preflight must succeed: ${JSON.stringify(preflight.res.body)}`);
  const preflightId = preflight.res.body.preflightId;
  assert.ok(preflightId, 'a preflight mints an id');
  return dispatchOwnerCall('PUT', '/api/hub-role', ownerAuth(), {
    preflightId, requestId: 'req-switch-1', expectedRevision: 0, ...body,
  });
}

test('a commit a switch owns enables the role and makes NO automatic main-machine call', async () => {
  const { deps, calls } = scenario([{ switchId: SWITCH_ID }]);
  await seedSwitch(deps);

  const { handled, res } = await roleCommit({ switchId: SWITCH_ID });

  assert.equal(handled, true, 'the route must be registered in the router table');
  assert.equal(res.status, 202, `expected 202, saw ${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.ok, true);
  assert.ok(res.body.operation && res.body.operation.requestId === 'req-switch-1', 'the 202 still carries the operation');
  assert.equal(res.body.role.enabled, true, 'the role really was enabled');
  assert.equal(res.body.role.revision, 1, 'one owner commit moves the role revision by exactly one');
  assert.equal(res.body.mainMachine, undefined, 'no automatic main machine on a switch-owned commit');
  assert.deepEqual(calls, [], 'the automatic main machine was never called');
  assert.equal(deps.hubRole.currentHubRole().enabled, true, 'and the cache follows the committed role');
});

test('a switchId naming NO row on this machine is promoted exactly as today', async () => {
  const { deps, calls } = scenario();
  await seedSwitch(deps, { switchId: SWITCH_ID });

  const { res } = await roleCommit({ switchId: 'sw-someone-else' });

  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(res.body.role.enabled, true);
  assert.equal(calls.length, 1, 'an unknown claim never suppresses the promotion');
  assert.deepEqual(calls[0].options, { reason: 'promote' });
});

test('a commit with no switchId at all is promoted exactly as today', async () => {
  const { deps, calls } = scenario();
  await seedSwitch(deps);

  const { res } = await roleCommit({});

  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(calls.length, 1, 'the ordinary owner promote is untouched');
});

test('a switchId that is not a non-empty string never suppresses the promotion', async () => {
  for (const value of ['', 42, { switchId: SWITCH_ID }, null]) {
    // A FRESH world per value: the role revision moves with every commit, so each case commits at 0.
    const { deps, calls } = scenario();
    // eslint-disable-next-line no-await-in-loop
    await seedSwitch(deps);
    // eslint-disable-next-line no-await-in-loop
    const { res } = await roleCommit({ switchId: value });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal(calls.length, 1, `the claim ${JSON.stringify(value)} proves nothing on its own`);
  }
});

test('a row that is no longer ACTIVE does not suppress the promotion', async () => {
  const { deps, calls } = scenario();
  await seedSwitch(deps, { phase: 'preparing' });
  await deps.hubRole.switchStoreCall('switchAdvance', {
    switchId: SWITCH_ID, role: 'target', fromPhase: 'preparing', toPhase: 'cancelled', at: T0,
  });

  const { res } = await roleCommit({ switchId: SWITCH_ID });

  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(calls.length, 1, 'a terminal row is not a live claim');
});

test('a row for another ROLE with the same switchId does not suppress the promotion', async () => {
  const { deps, calls } = scenario();
  // The machine holds the FENCE for this switch, not the target claim: the claim is what a switch
  // makes here, and it is the only row this machine may act on.
  await seedSwitch(deps, { role: 'source', phase: 'fenced' });

  const { res } = await roleCommit({ switchId: SWITCH_ID });

  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(calls.length, 1, 'only an ACTIVE target row is the switch\'s own claim');
});

test('an unreadable switch store leaves the promotion running (a refusal is never fatal)', async () => {
  const { deps, calls } = scenario();
  hubRoleApi.configure({ ...deps, hubRole: { ...deps.hubRole, switchStoreCall: async () => { throw new Error('core db closed'); } } });

  const { res } = await roleCommit({ switchId: SWITCH_ID });

  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(calls.length, 1, 'a store that cannot answer proves nothing, so the step runs as today');
});
