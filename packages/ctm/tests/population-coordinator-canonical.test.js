'use strict';

// lib/population-configuration.js is the
// ONE module every current coordinatorIds consumer reads (`require('./population-configuration')
// .currentPopulationConfiguration()`). Canonicalizing the published `coordinatorIds` through the durable
// alias graph THERE reaches them all with one change, so a machine that re-minted its id keeps resolving
// as the owner-pinned coordinator without any consumer editing the owner's pin.
//
// Unit tier: an in-memory sqlite handle for the alias/population store, no port, no data dir, no server.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createHubRoleStore } = require('../lib/storage/hub-role-store');
const continuity = require('../lib/machine-identity-continuity');
const populationConfiguration = require('../lib/population-configuration');

const OLD_ID = 'ctm-coordinator-3456';
const NEW_ID = 'ctm-coordinator-3456-23000e';
const STANDBY = 'ctm-standby-3456';

function makeOwner() {
  const db = new Database(':memory:');
  const store = createHubRoleStore({ getCoreDb: () => db, flushWal: () => {} });
  return { store, owner: { hubRoleStoreMutate: (op, args) => store.mutate(op, args) } };
}

test('the seam publishes canonical coordinatorIds once an alias is recorded', async () => {
  continuity._resetForTests();
  populationConfiguration._resetForTests();
  const { store, owner } = makeOwner();
  store.mutate('populationSet', {
    assignment: { poolId: 'pool-1', authorityId: 'auth', revision: 3, coordinatorIds: [OLD_ID, STANDBY] },
    expectedRevision: 0,
    at: 1,
  });
  populationConfiguration.configure({ db: owner, selfInstanceId: () => 'me', poolId: () => 'pool-1' });
  await populationConfiguration.load();

  assert.equal(populationConfiguration.configurationStateKnown(), true);
  assert.deepEqual(
    populationConfiguration.currentPopulationConfiguration().assignment.coordinatorIds,
    [OLD_ID, STANDBY],
    'with no alias the owner pin is published exactly as stored',
  );

  await continuity.recordAlias({ priorId: OLD_ID, successorId: NEW_ID, proof: 'probe', at: 2, db: owner });

  assert.deepEqual(
    populationConfiguration.currentPopulationConfiguration().assignment.coordinatorIds,
    [NEW_ID, STANDBY],
    'the seam resolves the stale pin to the machine that carries it now',
  );
  // recording a PROVEN alias runs `successorRekey`, so the STORED pointer is also re-keyed through its
  // own owner path — the seam projection and the durable write agree.
  assert.deepEqual(
    store.mutate('populationRead').population.assignment.coordinatorIds,
    [NEW_ID, STANDBY],
    'the pointer re-key rode the owner path (successorRekey), not a hand edit',
  );
});

test('canonicalCoordinatorIds preserves PRIMARY order and dedupes collapsed ids', () => {
  continuity._resetForTests();
  const { owner } = makeOwner();
  return continuity.recordAlias({ priorId: OLD_ID, successorId: NEW_ID, proof: 'probe', at: 1, db: owner }).then(() => {
    assert.deepEqual(
      populationConfiguration.canonicalCoordinatorIds([OLD_ID, NEW_ID, 'other']),
      [NEW_ID, 'other'],
      'the primary stays first and two raw ids that are the same machine collapse to one',
    );
    assert.deepEqual(populationConfiguration.canonicalCoordinatorIds([]), []);
    assert.equal(populationConfiguration.canonicalAssignment(null), null);
  });
});
