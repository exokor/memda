'use strict';

// The PROVEN-lineage path records the durable alias and
// re-keys the current-owner pointers — including the population assignment's `coordinatorIds`, which is
// the pin `desktop-pairing` reads. Two shapes are covered:
//   * the RECEIVE-side re-key (`machine-successor.rekeyOnReceive`, proof 'receive') that a signed peer
//     request drives, and
//   * the PROVEN-LINEAGE recovery (`machine-successor.recordProvenLineageAliases`, proof 'probe') for a
//     row that ALREADY carries the successor id (so no re-key runs and the manifest's lineage claim
//     would otherwise be dropped) — exactly the state box-a was left in.
//
// Unit tier: an in-memory sqlite handle for the real hub-role store, no port, no data dir, no server.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createHubRoleStore } = require('../lib/storage/hub-role-store');
const continuity = require('../lib/machine-identity-continuity');
const machineSuccessor = require('../lib/machine-successor');

const OLD_ID = 'ctm-coordinator-3456';
const NEW_ID = 'ctm-coordinator-3456-23000e';
const STANDBY = 'ctm-example01-3456';
const MEMBER_KEY = 'MCowBQYDK2VwAyEAZGjoSZ21JrRWNYeu1OgumL5VCzt//m00000000000=';

/** A world with the real store plus the row writers the receive path sequences. */
function makeWorld() {
  const sqlite = new Database(':memory:');
  const store = createHubRoleStore({ getCoreDb: () => sqlite, flushWal: () => {} });
  store.mutate('populationSet', {
    assignment: { poolId: 'pool-1', authorityId: 'auth', revision: 7, coordinatorIds: [OLD_ID, STANDBY] },
    expectedRevision: 0,
    at: 1,
  });
  const upserts = [];
  const deletes = [];
  const db = {
    hubRoleStoreMutate: (op, args) => store.mutate(op, args),
    upsertMachineRow: async (row) => { upserts.push(String(row && row.instanceId)); },
    deleteMachineRow: async (id) => { deletes.push(String(id)); },
    getDb: () => sqlite,
  };
  return { store, upserts, deletes, db, pool: { renameMember: async () => true } };
}

test('the proven-lineage receive path records the alias and re-keys coordinatorIds', async () => {
  continuity._resetForTests();
  const world = makeWorld();

  const result = await machineSuccessor.rekeyOnReceive(
    { instanceId: OLD_ID, url: 'https://192.0.2.74:3466', peer: { memberKey: MEMBER_KEY } },
    NEW_ID,
    { deps: { db: world.db }, machinePool: world.pool, dataDir: '/tmp/ctm-successor-no-such-dir' },
  );

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(world.upserts, [NEW_ID], 'the successor row is upserted');
  assert.deepEqual(world.deletes, [OLD_ID], 'the old row is dropped');

  const aliases = world.store.mutate('aliasList', {}).aliases;
  assert.deepEqual(
    aliases.map((alias) => `${alias.priorId}->${alias.successorId}:${alias.proof}`),
    [`${OLD_ID}->${NEW_ID}:receive`],
    'the durable receive-proof alias is recorded',
  );

  const population = world.store.mutate('populationRead').population;
  assert.deepEqual(
    population.assignment.coordinatorIds,
    [NEW_ID, STANDBY],
    'the coordinator pin that named the dead id now names the machine that carries it',
  );
});

test('recordProvenLineageAliases records the alias from a PROVEN manifest and re-keys coordinatorIds', async () => {
  continuity._resetForTests();
  const world = makeWorld();
  const machine = { instanceId: NEW_ID, url: 'https://192.0.2.74:3466', lanTls: { spki: 'c3BraQ==' }, peer: { memberKey: MEMBER_KEY } };
  const probe = {
    ok: true,
    instanceId: NEW_ID,
    peer: { memberKey: MEMBER_KEY },
    identity: { priorInstanceId: OLD_ID, lineage: { priorInstanceId: OLD_ID } },
  };

  const result = await machineSuccessor.recordProvenLineageAliases(machine, probe, 'https://192.0.2.74:3466', { db: world.db });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.recorded, [OLD_ID]);

  const aliases = world.store.mutate('aliasList', {}).aliases;
  assert.deepEqual(
    aliases.map((alias) => `${alias.priorId}->${alias.successorId}:${alias.proof}`),
    [`${OLD_ID}->${NEW_ID}:probe`],
    'the proven-lineage alias is recorded with proof probe',
  );
  assert.deepEqual(
    world.store.mutate('populationRead').population.assignment.coordinatorIds,
    [NEW_ID, STANDBY],
    'the coordinator pin is re-keyed through the alias pointer re-key',
  );
});

test('(no alias from unproven input): an unpinned channel or a mismatched key records nothing', async () => {
  continuity._resetForTests();
  const world = makeWorld();
  const machine = { instanceId: NEW_ID, url: 'http://192.0.2.74:3466', peer: { memberKey: MEMBER_KEY } }; // http, no pin
  const probe = { ok: true, instanceId: NEW_ID, peer: { memberKey: MEMBER_KEY }, identity: { priorInstanceId: OLD_ID } };

  const unpinned = await machineSuccessor.recordProvenLineageAliases(machine, probe, 'http://192.0.2.74:3466', { db: world.db });
  assert.equal(unpinned.ok, false);
  assert.equal(unpinned.reason, 'unpinned_channel');

  const pinned = { ...machine, url: 'https://192.0.2.74:3466', lanTls: { spki: 'c3BraQ==' } };
  const wrongKey = { ...probe, peer: { memberKey: 'MCowBQYDK2VwAyEAdifferentkeydifferentkeydifferentkey123=' } };
  const mismatch = await machineSuccessor.recordProvenLineageAliases(pinned, wrongKey, 'https://192.0.2.74:3466', { db: world.db });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'key_mismatch');

  assert.deepEqual(world.store.mutate('aliasList', {}).aliases, [], 'no alias was written from unproven input');
  assert.deepEqual(
    world.store.mutate('populationRead').population.assignment.coordinatorIds,
    [OLD_ID, STANDBY],
    'the coordinator pin is untouched',
  );
});
