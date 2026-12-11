'use strict';

// The CTM
// memory-home MOVE route — `PUT /api/machine-responsibilities/:name/move` — over the REAL router, the
// REAL owner-principal check (lib/api/hub-role.js ownerContextFor), the REAL facade and the REAL store.
//
// WHY INTEGRATION. The route exists only in the registration table lib/api/hub-role.js's `register()`
// writes into lib/api-router.js, and the shared fixture pulls that heavy require in — which is exactly
// what tools/classify-test-tier.js reads as "integration". The unit tier must never import it.
//
// NO CLOCK, NO PORT, NO CHILD PROCESS. The fixture dispatches in-process with an EXPLICIT auth
// context, the store is a fresh in-memory core handle, and every timestamp is the fixture's fixed hub
// clock. Nothing here reaches the network.
//
// The four cases are the ones the contract names: an owner move onto the APPLIED primary succeeds; a
// move onto anything else is the coded 409 `responsibility_move_refused` carrying `appliedPrimary` and
// `heldRevision`; a non-owner is 403 `not_owner`; an unknown responsibility name is 400 `role_invalid`
// straight from the store (the route validates nothing the store already validates).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createHubRoleTestDeps,
  closeAllHubRoleFixtures,
  dispatchOwnerCall,
  ownerAuth,
  ownerContext,
} = require('../tests/helpers/hub-role-fixture');
const hubRoleApi = require('../lib/api/hub-role');

// lib/api-router.js is a module-level singleton: register() runs exactly once per process, and the
// dispatch below proves the row really is in the table (nothing is called directly).
hubRoleApi.register();

test.after(() => closeAllHubRoleFixtures());

const SELF = 'box-self';
const PRIMARY = 'box-primary';
const OTHER = 'box-other';
const POOL = 'pool-1';
const T0 = 1_700_000_000_000;

const MOVE_PATH = '/api/machine-responsibilities/memory-home/move';

/** A fresh world: this box, its pool, and the two machines the assignment may name. */
function scenario() {
  return createHubRoleTestDeps(SELF, [], {
    poolId: POOL,
    knownMachineIds: [SELF, PRIMARY, OTHER],
    now: () => T0,
  });
}

/** The owner's assignment write — the same facade (and the same contract) the owner dashboard uses. */
async function assignPopulation(deps, coordinatorIds, revision = 1) {
  return deps.population.setPopulationConfiguration(
    { expectedRevision: revision - 1, assignment: { poolId: POOL, authorityId: 'owner-1', revision, coordinatorIds } },
    ownerContext(),
  );
}

test('the owner moves memory-home onto the applied primary (200) and the cache follows', async () => {
  const deps = scenario();
  await assignPopulation(deps, [PRIMARY, OTHER]);

  const { handled, res } = await dispatchOwnerCall('PUT', MOVE_PATH, ownerAuth(), {
    assigneeInstanceId: PRIMARY,
    assignmentRevision: 1,
  });

  assert.equal(handled, true, 'the route must be registered in the router table');
  assert.equal(res.status, 200, `expected 200, saw ${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.responsibility.name, 'memory-home');
  assert.equal(res.body.responsibility.assigneeInstanceId, PRIMARY);
  assert.equal(res.body.responsibility.revision, 1, 'a first assignment lands at revision 1');

  // The facade refreshed the cached responsibilities the same way its `set` sibling does, so the
  // fences and their listeners see the moved row without another store read.
  const cached = deps.hubRole.currentMachineResponsibilities();
  assert.equal(cached['memory-home'].assigneeInstanceId, PRIMARY);
});

test('a move onto a machine that is NOT the applied primary is refused with the facts (409)', async () => {
  const deps = scenario();
  await assignPopulation(deps, [PRIMARY, OTHER]);

  const { handled, res } = await dispatchOwnerCall('PUT', MOVE_PATH, ownerAuth(), {
    assigneeInstanceId: OTHER,
    assignmentRevision: 1,
  });

  assert.equal(handled, true);
  assert.equal(res.status, 409);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'responsibility_move_refused');
  // The two facts a reconciler retries with — exactly what SAFE_ERROR_FIELDS publishes.
  assert.equal(res.body.appliedPrimary, PRIMARY);
  assert.equal(res.body.heldRevision, 1);
  // Nothing was written: the refusal is total.
  assert.equal(deps.hubRole.currentMachineResponsibilities()['memory-home'], null);
});

test('a move naming a revision this machine does not hold yet is refused (409)', async () => {
  const deps = scenario();
  await assignPopulation(deps, [PRIMARY, OTHER]);

  const { res } = await dispatchOwnerCall('PUT', MOVE_PATH, ownerAuth(), {
    assigneeInstanceId: PRIMARY,
    assignmentRevision: 2,
  });

  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'responsibility_move_refused');
  assert.equal(res.body.appliedPrimary, PRIMARY);
  assert.equal(res.body.heldRevision, 1, 'the revision this machine actually holds');
});

test('a non-owner caller is refused before the store is ever reached (403)', async () => {
  const deps = scenario();
  await assignPopulation(deps, [PRIMARY, OTHER]);

  // A peer bearer arrives on loopback too — "isLoopback" alone is not the owner (lib/api/hub-role.js
  // ownerPrincipal): the SOURCE is what distinguishes the owner's browser from a paired machine.
  const peer = { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'machine-pool' };
  const unauthenticated = { authenticated: false };

  for (const auth of [peer, unauthenticated]) {
    // eslint-disable-next-line no-await-in-loop
    const { res } = await dispatchOwnerCall('PUT', MOVE_PATH, auth, { assigneeInstanceId: PRIMARY, assignmentRevision: 1 });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.code, 'not_owner');
  }
  assert.equal(deps.hubRole.currentMachineResponsibilities()['memory-home'], null, 'a refused caller wrote nothing');
});

test('an unknown responsibility name is a 400 (the store, not the route, is the authority)', async () => {
  const deps = scenario();
  await assignPopulation(deps, [PRIMARY, OTHER]);

  const { handled, res } = await dispatchOwnerCall('PUT', '/api/machine-responsibilities/not-a-responsibility/move', ownerAuth(), {
    assigneeInstanceId: PRIMARY,
    assignmentRevision: 1,
  });

  assert.equal(handled, true, 'the two-segment path is matched for any name — the store rejects it');
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'role_invalid');
  assert.equal(res.body.field, 'name');
});

test('the fleet-updates responsibility moves on the same route', async () => {
  const deps = scenario();
  await assignPopulation(deps, [PRIMARY, OTHER]);

  const { res } = await dispatchOwnerCall('PUT', '/api/machine-responsibilities/fleet-updates/move', ownerAuth(), {
    assigneeInstanceId: PRIMARY,
    assignmentRevision: 1,
  });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.responsibility.name, 'fleet-updates');
  assert.equal(res.body.responsibility.assigneeInstanceId, PRIMARY);
});

// =============================================================================================
// The owner's "id A is now B" door
// — `POST /api/machine-identity/successor` — over the REAL router and the REAL owner principal
// check, driving the SAME `rekeyMachineRow` + `recordAlias` the automatic paths use.
//
// This world adds what the move cases above do not need: machine registry ROWS plus the owner
// writers lib/api/hub-role.js's `dbModule` carries in production (server/init/13.js sets it to
// require('../db-owner-client')), kept in-memory and clock-free.
// =============================================================================================

const SUCCESSOR_PATH = '/api/machine-identity/successor';
const OLD = 'box-old';
const NEW = 'box-new';
const OLD_KEY = 'ed25519-old-key-aaaaaaaaaaaaaaaa';
const NEW_KEY = 'ed25519-new-key-bbbbbbbbbbbbbbbb';

/** One pinned registry row, in the shape `successorVerdict`/`peerKeyOf` read. */
function machineRow(instanceId, key, url = 'https://192.0.2.9:3566') {
  return { instanceId, url, lanTls: { fingerprint: 'AA:BB:CC:DD:EE:FF' }, peer: { memberKey: key } };
}

/**
 * A world with machine ROWS and the owner writers this module is configured with in production. The
 * `machines` array IS the registry — `listMachineRows()` reads it and the writers mutate it, so the
 * route's collision check, re-key and delete all observe the same store.
 */
function successorWorld(rows) {
  const deps = createHubRoleTestDeps(SELF, rows, {
    poolId: POOL,
    knownMachineIds: [SELF, PRIMARY, OTHER, OLD, NEW, ...rows.map((row) => String(row.instanceId))],
    now: () => T0,
  });
  const machines = rows.map((row) => ({ ...row }));
  const dbModule = {
    hubRoleStoreMutate: deps.dbModule.hubRoleStoreMutate,
    listMachineRows: () => machines,
    upsertMachineRow: (row) => {
      const index = machines.findIndex((machine) => String(machine.instanceId) === String(row.instanceId));
      if (index >= 0) machines[index] = { ...row }; else machines.push({ ...row });
    },
    deleteMachineRow: (id) => {
      const index = machines.findIndex((machine) => String(machine.instanceId) === String(id));
      if (index >= 0) machines.splice(index, 1);
    },
  };
  hubRoleApi.configure({ dbModule, hubRole: deps.hubRole, population: deps.population, selfInstanceId: () => SELF, now: () => T0 });
  return { deps, machines, dbModule };
}

/** Seed both pool roles onto `assignee` through the real store op (revision 0 = first write). */
async function seedResponsibilities(dbModule, assignee) {
  for (const name of ['memory-home', 'fleet-updates']) {
    // eslint-disable-next-line no-await-in-loop
    await dbModule.hubRoleStoreMutate('responsibilitySet', { name, assigneeInstanceId: assignee, expectedRevision: 0, at: T0 });
  }
}

test('A->B re-keys both roles and the coordinator, with an alias of proof owner', async () => {
  // A is a stale row; the successor is THIS machine's own id (the realistic re-mint), so no row for
  // B is needed — the route admits its own id by identity.
  const { deps, machines, dbModule } = successorWorld([machineRow(OLD, OLD_KEY)]);
  await seedResponsibilities(dbModule, OLD);
  await assignPopulation(deps, [OLD, OTHER]);

  const { handled, res } = await dispatchOwnerCall('POST', SUCCESSOR_PATH, ownerAuth(), { priorId: OLD, successorId: SELF });

  assert.equal(handled, true, 'the route must be registered in the router table');
  assert.equal(res.status, 200, `expected 200, saw ${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.machineRow, 'rekeyed');
  assert.equal(res.body.alias.priorId, OLD);
  assert.equal(res.body.alias.successorId, SELF);
  assert.equal(res.body.alias.proof, 'owner');
  // Both pool roles moved, and the population coordinator with them — in ONE store transaction.
  assert.deepEqual(res.body.changed.responsibilities, ['fleet-updates', 'memory-home']);
  assert.equal(res.body.changed.coordinator, true);
  // The registry row is re-keyed: the old row is gone, none new was created (SELF stays un-rowed).
  assert.equal(machines.some((machine) => machine.instanceId === OLD), false);
  // The durable pointers follow (read back from the store, not the facade cache).
  const memoryHome = await dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'memory-home' });
  const fleetUpdates = await dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'fleet-updates' });
  assert.equal(memoryHome.responsibility.assigneeInstanceId, SELF);
  assert.equal(fleetUpdates.responsibility.assigneeInstanceId, SELF);
  const assignment = await dbModule.hubRoleStoreMutate('populationRead', {});
  assert.equal(assignment.population.assignment.coordinatorIds[0], SELF);
  assert.equal(assignment.population.assignment.coordinatorIds.includes(OLD), false);
});

test('an equal-key duplicate row merges (B kept, A dropped)', async () => {
  const { machines, dbModule } = successorWorld([machineRow(OLD, OLD_KEY), machineRow(NEW, OLD_KEY)]);
  await seedResponsibilities(dbModule, OLD);

  const { res } = await dispatchOwnerCall('POST', SUCCESSOR_PATH, ownerAuth(), { priorId: OLD, successorId: NEW });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.machineRow, 'merged');
  assert.equal(res.body.alias.proof, 'owner');
  assert.deepEqual(machines.map((machine) => machine.instanceId), [NEW], 'the equal-key duplicate is collapsed onto B');
});

test('different member keys are refused with 409 successor_key_mismatch and nothing is written', async () => {
  const { machines, dbModule } = successorWorld([machineRow(OLD, OLD_KEY), machineRow(NEW, NEW_KEY)]);
  await seedResponsibilities(dbModule, OLD);

  const { res } = await dispatchOwnerCall('POST', SUCCESSOR_PATH, ownerAuth(), { priorId: OLD, successorId: NEW });

  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'successor_key_mismatch');
  // Nothing was written: both rows survive and no alias row exists.
  assert.deepEqual(machines.map((machine) => machine.instanceId).sort(), [NEW, OLD]);
  const aliases = await dbModule.hubRoleStoreMutate('aliasList', {});
  assert.deepEqual(aliases.aliases, []);
});

test('a blank or identical id pair is a 400 alias_invalid', async () => {
  const { machines } = successorWorld([machineRow(OLD, OLD_KEY)]);
  for (const body of [
    { priorId: '', successorId: SELF },
    { priorId: OLD, successorId: '' },
    { priorId: OLD, successorId: OLD },
    {},
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const { res } = await dispatchOwnerCall('POST', SUCCESSOR_PATH, ownerAuth(), body);
    assert.equal(res.status, 400, JSON.stringify({ body, res: res.body }));
    assert.equal(res.body.code, 'alias_invalid');
  }
  assert.deepEqual(machines.map((machine) => machine.instanceId), [OLD], 'a refused request wrote nothing');
});

test('a non-owner/remote caller is refused before the store is reached (403)', async () => {
  const { machines } = successorWorld([machineRow(OLD, OLD_KEY)]);
  const peer = { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'machine-pool' };
  const unauthenticated = { authenticated: false };
  const remote = { authenticated: true, isLoopback: false, stepUpFresh: true, scopes: new Set(['admin']), source: 'device-token' };

  for (const auth of [peer, unauthenticated, remote]) {
    // eslint-disable-next-line no-await-in-loop
    const { res } = await dispatchOwnerCall('POST', SUCCESSOR_PATH, auth, { priorId: OLD, successorId: SELF });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.code, 'not_owner');
  }
  assert.deepEqual(machines.map((machine) => machine.instanceId), [OLD], 'a refused caller wrote nothing');
});

test('a second identical call is idempotent (200, empty changed)', async () => {
  const { deps, dbModule } = successorWorld([machineRow(OLD, OLD_KEY)]);
  await seedResponsibilities(dbModule, OLD);
  await assignPopulation(deps, [OLD, OTHER]);

  const first = await dispatchOwnerCall('POST', SUCCESSOR_PATH, ownerAuth(), { priorId: OLD, successorId: SELF });
  assert.equal(first.res.status, 200, JSON.stringify(first.res.body));
  assert.equal(first.res.body.changed.coordinator, true);

  const second = await dispatchOwnerCall('POST', SUCCESSOR_PATH, ownerAuth(), { priorId: OLD, successorId: SELF });
  assert.equal(second.res.status, 200, JSON.stringify(second.res.body));
  assert.equal(second.res.body.ok, true);
  // The row was already re-keyed by the first call, so the second finds no prior row and reports none.
  assert.equal(second.res.body.machineRow, 'none');
  assert.deepEqual(second.res.body.changed, { responsibilities: [], coordinator: false, hubRole: false });
});

