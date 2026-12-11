'use strict';

// The durable machine-id alias and
// the synchronous canonical-id walk — lib/machine-identity-continuity.js.
//
// Unit tier by construction: an IN-MEMORY sqlite handle, no file-backed db, no child process, no
// tempdir fixture, no server boot. The store is built directly over the handle (its own `mutate` is
// synchronous), so this file proves the module's mirror/walk logic and the store op contract without a
// facade or an owner RPC.
//
// Covers recordAlias (idempotent; canonicalMachineId follows a 3-edge chain, stops at MAX hops,
// resolves a cycle to the newest edge's successor, returns an unknown id as itself; aliasesOf) and the
// store-level half (successorRekey re-keys responsibilities and the two coordinator
// lists, bumping only what changed).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const { createHubRoleStore, LIVE_PEER_OWNER_COLUMNS } = require('../lib/storage/hub-role-store');
const flags = require('../lib/env-flags');
const continuity = require('../lib/machine-identity-continuity');
const machineSuccessor = require('../lib/machine-successor');
const instanceShape = require('../lib/instance-id-shape');
const machineRegistryState = require('../lib/machine-registry/state');

function makeOwner() {
  const db = new Database(':memory:');
  const store = createHubRoleStore({ getCoreDb: () => db, flushWal: () => {} });
  const calls = [];
  return {
    db,
    store,
    calls,
    owner: { hubRoleStoreMutate: (op, args) => { calls.push(op); return store.mutate(op, args); } },
  };
}

function assignResponsibility(store, name, assignee, expectedRevision = 0) {
  return store.mutate('responsibilitySet', { name, assigneeInstanceId: assignee, expectedRevision, at: 1 });
}

function seedHubRole(db, coordinatorIds) {
  db.prepare(`INSERT INTO hub_role (id, enabled, revision, history_mode, coordinator_ids_json, state, updated_at)
    VALUES (1, 1, 4, 'on-demand', ?, 'ready', 1)`).run(JSON.stringify(coordinatorIds));
}

test('recordAlias is idempotent on prior_id, and a different successor overwrites with the newer proof', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();

  const first = await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 10, db: owner });
  assert.equal(first.replayed, false);
  assert.equal(first.alias.successorId, 'B');
  const second = await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 20, db: owner });
  assert.equal(second.replayed, true, 'the same successor is a no-op replay');

  let list = store.mutate('aliasList', {}).aliases;
  assert.equal(list.length, 1, 'one row per prior id');
  assert.equal(list[0].successorId, 'B');

  // A machine can be re-minted more than once: the newest proof wins.
  await continuity.recordAlias({ priorId: 'A', successorId: 'C', proof: 'receive', at: 30, db: owner });
  list = store.mutate('aliasList', {}).aliases;
  assert.equal(list.length, 1);
  assert.equal(list[0].successorId, 'C');
  assert.equal(continuity.canonicalMachineId('A'), 'C');
});

test('canonicalMachineId follows a 3-edge chain and returns a terminal/unknown id as itself', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  await continuity.recordAlias({ priorId: 'A', successorId: 'B', at: 1, db: owner });
  await continuity.recordAlias({ priorId: 'B', successorId: 'C', at: 2, db: owner });
  await continuity.recordAlias({ priorId: 'C', successorId: 'D', at: 3, db: owner });

  assert.equal(continuity.canonicalMachineId('A'), 'D');
  assert.equal(continuity.canonicalMachineId('B'), 'D');
  assert.equal(continuity.canonicalMachineId('C'), 'D');
  assert.equal(continuity.canonicalMachineId('D'), 'D', 'a terminal id is its own canonical id');
  assert.equal(continuity.canonicalMachineId('never-seen'), 'never-seen', 'an unknown id returns itself');
  assert.equal(continuity.canonicalMachineId(''), '', 'a blank id is returned as-is, never guessed');

  assert.deepEqual(continuity.aliasesOf('A'), ['A', 'B', 'C', 'D']);
  assert.deepEqual(continuity.aliasesOf('D'), ['A', 'B', 'C', 'D']);
  assert.deepEqual(continuity.aliasesOf('never-seen'), ['never-seen']);
  assert.equal(store.mutate('aliasList', {}).aliases.length, 3);
});

test('canonicalMachineId stops at the hop budget on a chain longer than it', async () => {
  continuity._resetForTests();
  const { owner } = makeOwner();
  const ids = Array.from({ length: 12 }, (_, i) => `h${i + 1}`);
  for (let i = 0; i < ids.length - 1; i += 1) {
    await continuity.recordAlias({ priorId: ids[i], successorId: ids[i + 1], at: i + 1, db: owner });
  }
  assert.equal(continuity.MAX_ALIAS_HOPS, 8);
  // 8 traversals from h1 land on h9 — never an unbounded walk.
  assert.equal(continuity.canonicalMachineId('h1'), 'h9');
  assert.equal(continuity.canonicalMachineId('h2'), 'h10');
});

test('a cycle resolves to the successor of the newest edge (start-independent)', async () => {
  continuity._resetForTests();
  const { owner } = makeOwner();
  await continuity.recordAlias({ priorId: 'A', successorId: 'B', at: 1, db: owner });
  await continuity.recordAlias({ priorId: 'B', successorId: 'A', at: 2, db: owner });
  // The newest edge is B -> A, so A wins whichever id the walk started from.
  assert.equal(continuity.canonicalMachineId('A'), 'A');
  assert.equal(continuity.canonicalMachineId('B'), 'A');
  assert.deepEqual(continuity.aliasesOf('A'), ['A', 'B']);
});

test('recording Y->X (the id flapped back) drops the stale X->Y — no 2-cycle survives', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  // The document's real case: machine A flaps X -> Y -> X, so lineage holds BOTH edges.
  await continuity.recordAlias({ priorId: 'X', successorId: 'Y', proof: 'probe', at: 1, db: owner });
  await continuity.recordAlias({ priorId: 'Y', successorId: 'X', proof: 'probe', at: 2, db: owner });

  const list = store.mutate('aliasList', {}).aliases;
  assert.deepEqual(list.map((a) => `${a.priorId}->${a.successorId}`), ['Y->X'],
    'the newer edge wins and the reverse edge is deleted in the same write');
  assert.equal(continuity.canonicalMachineId('X'), 'X', 'X is the current id and is nobody\'s prior');
  assert.equal(continuity.canonicalMachineId('Y'), 'X', 'Y canonicalizes to the current X');
  assert.deepEqual(continuity.aliasesOf('Y'), ['X', 'Y']);
});

test('refreshAliasMirror({db}) loads the mirror from durable rows after a restart', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 1, db: owner });
  assert.equal(continuity.canonicalMachineId('A'), 'B');

  // A restart: the process forgot every in-memory edge, but the row is durable.
  continuity._resetForTests();
  assert.equal(continuity.canonicalMachineId('A'), 'A', 'a cold process knows no aliases');
  assert.equal(await continuity.refreshAliasMirror(), null, 'no remembered surface and no db → nothing to load');
  assert.equal(store.mutate('aliasList', {}).aliases.length, 1, 'the alias row is durable across the restart');

  const mirror = await continuity.refreshAliasMirror({ db: owner });
  assert.ok(mirror instanceof Map, 'the boot load builds the mirror');
  assert.equal(continuity.canonicalMachineId('A'), 'B', 'the boot load makes the durable alias visible');
  assert.deepEqual(continuity.aliasesOf('B'), ['A', 'B']);
});

test('(store op, no mirror): aliasRecord drops the reverse edge in the same transaction, and a replay stays a no-op', () => {
  continuity._resetForTests();
  const { store } = makeOwner();
  store.mutate('aliasRecord', { priorId: 'X', successorId: 'Y', proof: 'probe', at: 1 });
  store.mutate('aliasRecord', { priorId: 'Y', successorId: 'X', proof: 'probe', at: 2 });
  assert.deepEqual(
    store.mutate('aliasList', {}).aliases.map((a) => `${a.priorId}->${a.successorId}`),
    ['Y->X'],
    'the store itself keeps no 2-cycle (the DELETE is inside the IMMEDIATE txn)',
  );
  const replay = store.mutate('aliasRecord', { priorId: 'Y', successorId: 'X', proof: 'probe', at: 3 });
  assert.equal(replay.replayed, true, 'the same successor is still an idempotent replay');
  assert.deepEqual(store.mutate('aliasList', {}).aliases.map((a) => a.priorId), ['Y']);
});

test('recording C->B prunes the stale B->C but keeps the unrelated A->B', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 1, db: owner });
  await continuity.recordAlias({ priorId: 'B', successorId: 'C', proof: 'probe', at: 2, db: owner });
  await continuity.recordAlias({ priorId: 'C', successorId: 'B', proof: 'probe', at: 3, db: owner });
  assert.deepEqual(
    store.mutate('aliasList', {}).aliases.map((a) => `${a.priorId}->${a.successorId}`).sort(),
    ['A->B', 'C->B'],
    'only the edge that named the now-current B as PRIOR is pruned',
  );
  assert.equal(continuity.canonicalMachineId('A'), 'B');
  assert.equal(continuity.canonicalMachineId('C'), 'B');
  assert.equal(continuity.canonicalMachineId('B'), 'B');
});

test('refreshAliasMirror refuses a non-store surface and absorbs a read fault', async () => {
  continuity._resetForTests();
  await assert.rejects(continuity.refreshAliasMirror({ db: {} }), { code: 'role_unavailable' },
    'a surface with no hubRoleStoreMutate is refused, not silently ignored');
  const flaky = { hubRoleStoreMutate: () => { throw new Error('store down'); } };
  await assert.doesNotReject(continuity.refreshAliasMirror({ db: flaky }),
    'a read fault during the boot load is reported, never thrown');
  assert.equal(continuity.canonicalMachineId('anything'), 'anything', 'a failed load leaves the honest no-alias answer');
});

test('recordAlias refuses a self-alias, blanks and an unknown proof', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  await assert.rejects(continuity.recordAlias({ priorId: 'A', successorId: 'A', db: owner }), { code: 'alias_invalid' });
  await assert.rejects(continuity.recordAlias({ priorId: '', successorId: 'B', db: owner }), { code: 'alias_invalid' });
  await assert.rejects(continuity.recordAlias({ priorId: 'A', successorId: '  ', db: owner }), { code: 'alias_invalid' });
  await assert.rejects(continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'nope', db: owner }), { code: 'alias_invalid' });
  await assert.rejects(continuity.recordAlias({ priorId: 'A', successorId: 'B' }), { code: 'role_unavailable' });
  assert.deepEqual(store.mutate('aliasList', {}).aliases, []);
});

test('(store): successorRekey re-keys responsibilities and coordinators, bumping only what changed', () => {
  continuity._resetForTests();
  const { db, store } = makeOwner();
  assignResponsibility(store, 'memory-home', 'A');
  assignResponsibility(store, 'fleet-updates', 'C');
  store.mutate('populationSet', {
    assignment: { poolId: 'p', authorityId: 'auth', revision: 1, coordinatorIds: ['A', 'X'] },
    expectedRevision: 0, at: 1,
  });
  seedHubRole(db, ['A']);

  const result = store.mutate('successorRekey', { priorId: 'A', successorId: 'B', at: 99 });
  assert.deepEqual(result.changed, { responsibilities: ['memory-home'], coordinator: true, hubRole: true });

  const home = store.mutate('responsibilityRead', { name: 'memory-home' }).responsibility;
  assert.equal(home.assigneeInstanceId, 'B');
  assert.equal(home.revision, 2, 'the re-keyed responsibility bumps its revision');
  const updates = store.mutate('responsibilityRead', { name: 'fleet-updates' }).responsibility;
  assert.equal(updates.assigneeInstanceId, 'C', 'a role naming another id is untouched');
  assert.equal(updates.revision, 1, 'and its revision is not churned');

  const population = store.mutate('populationRead').population;
  assert.deepEqual(population.assignment.coordinatorIds, ['B', 'X']);
  assert.equal(population.revision, 2, 'population local revision bumped once');
  assert.equal(population.assignment.revision, 1, "the assignment's own authority revision is untouched");

  const role = store.mutate('read').role;
  assert.deepEqual(role.coordinatorIds, ['B']);
  assert.equal(role.revision, 5);

  // A second call changes nothing.
  const again = store.mutate('successorRekey', { priorId: 'A', successorId: 'B', at: 100 });
  assert.deepEqual(again.changed, { responsibilities: [], coordinator: false, hubRole: false });
  assert.equal(store.mutate('populationRead').population.revision, 2, 'no revision churn on a no-op re-key');
});

test('(store): a coordinator list that does not name the prior id keeps its revision', () => {
  continuity._resetForTests();
  const { store } = makeOwner();
  store.mutate('populationSet', {
    assignment: { poolId: 'p', authorityId: 'auth', revision: 1, coordinatorIds: ['X'] },
    expectedRevision: 0, at: 1,
  });
  const result = store.mutate('successorRekey', { priorId: 'A', successorId: 'B', at: 2 });
  assert.deepEqual(result.changed, { responsibilities: [], coordinator: false, hubRole: false });
  const population = store.mutate('populationRead').population;
  assert.deepEqual(population.assignment.coordinatorIds, ['X']);
  assert.equal(population.revision, 1, 'an unchanged array is not churned');
});

test('successorRekey refuses a self-alias and blanks, and its reach is the exported live-peer-owner set', () => {
  continuity._resetForTests();
  const { store } = makeOwner();
  assert.throws(() => store.mutate('successorRekey', { priorId: 'A', successorId: 'A' }), { code: 'alias_invalid' });
  assert.throws(() => store.mutate('successorRekey', { priorId: '', successorId: 'B' }), { code: 'alias_invalid' });
  assert.deepEqual(
    LIVE_PEER_OWNER_COLUMNS.map(([table, column]) => `${table}.${column}`),
    ['machine_responsibilities.assignee_instance_id', 'population_assignment.coordinator_ids_json', 'hub_role.coordinator_ids_json'],
  );
});

test('recordAlias reaches ONLY aliasRecord/aliasList/successorRekey — no rehome, no brain/Memda dependency', async () => {
  continuity._resetForTests();
  const { store, owner, calls } = makeOwner();
  assignResponsibility(store, 'memory-home', 'A');
  calls.length = 0;
  await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 5, db: owner });
  assert.deepEqual(calls, ['aliasRecord', 'aliasList', 'successorRekey']);
  const source = require('node:fs').readFileSync(require.resolve('../lib/machine-identity-continuity'), 'utf8');
  assert.doesNotMatch(source, /require\([^)]*\b(?:brain|memda)\b/i, 'the continuity module never pulls in a rehome/Memda dependency');
});

test('with the re-key flag OFF the alias is recorded but no pointer is rewritten', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  assignResponsibility(store, 'memory-home', 'A');
  store.mutate('populationSet', {
    assignment: { poolId: 'p', authorityId: 'auth', revision: 1, coordinatorIds: ['A', 'X'] },
    expectedRevision: 0, at: 1,
  });
  const saved = flags.successorPointerRekeyEnabled;
  flags.successorPointerRekeyEnabled = () => false;
  try {
    const result = await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 5, db: owner });
    assert.equal(result.rekey, null, 'the re-key is skipped entirely');
    assert.equal(store.mutate('responsibilityRead', { name: 'memory-home' }).responsibility.assigneeInstanceId, 'A');
    assert.deepEqual(store.mutate('populationRead').population.assignment.coordinatorIds, ['A', 'X']);
    assert.equal(store.mutate('aliasList', {}).aliases.length, 1, 'the durable alias is still recorded');
    assert.equal(continuity.canonicalMachineId('A'), 'B', 'and the mirror still learned the edge');
  } finally {
    if (saved === undefined) delete flags.successorPointerRekeyEnabled;
    else flags.successorPointerRekeyEnabled = saved;
  }
});

// --- retractAlias — the rollback of a FALSE successor ---------------------------------

test('(retract): retractAlias deletes exactly one edge, is idempotent, and the mirror forgets it', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'receive', at: 1, db: owner });
  await continuity.recordAlias({ priorId: 'C', successorId: 'D', proof: 'probe', at: 2, db: owner });
  assert.equal(continuity.canonicalMachineId('A'), 'B', 'fixture: the false edge resolves');

  const first = await continuity.retractAlias({ priorId: 'A', successorId: 'B', db: owner });
  assert.deepEqual(first, { ok: true, removed: true });
  assert.equal(continuity.canonicalMachineId('A'), 'A', 'the retracted edge no longer resolves');
  assert.deepEqual(store.mutate('aliasList', {}).aliases.map((a) => a.priorId), ['C'], 'exactly one edge was removed');

  const again = await continuity.retractAlias({ priorId: 'A', successorId: 'B', db: owner });
  assert.deepEqual(again, { ok: true, removed: false }, 'a repeated retraction is a no-op');
});

test('(retract): the aliasDrop op deletes only when BOTH ids match', () => {
  continuity._resetForTests();
  const { store } = makeOwner();
  store.mutate('aliasRecord', { priorId: 'A', successorId: 'B', proof: 'receive', at: 1 });
  assert.deepEqual(store.mutate('aliasDrop', { priorId: 'A', successorId: 'Z' }), { ok: true, dropped: 0 }, 'a mismatched successor removes nothing');
  assert.equal(store.mutate('aliasList', {}).aliases.length, 1, 'the edge survives');
  assert.deepEqual(store.mutate('aliasDrop', { priorId: 'A', successorId: 'B' }), { ok: true, dropped: 1 });
  assert.deepEqual(store.mutate('aliasList', {}).aliases, []);
  assert.deepEqual(store.mutate('aliasDrop', { priorId: 'A', successorId: 'B' }), { ok: true, dropped: 0 }, 'idempotent');
});

test('(retract): retractAlias rebuilds the mirror from the durable rows', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  // A row written by ANOTHER process (the store is durable; this process has no mirror yet).
  store.mutate('aliasRecord', { priorId: 'A', successorId: 'B', proof: 'receive', at: 1 });
  await continuity.retractAlias({ priorId: 'A', successorId: 'B', db: owner });
  assert.equal(continuity.canonicalMachineId('A'), 'A', 'the rebuilt mirror holds no false edge');
  assert.equal(store.mutate('aliasList', {}).aliases.length, 0);
});

test('(retract): retractAlias refuses blanks and a missing owner surface', async () => {
  continuity._resetForTests();
  const { owner } = makeOwner();
  await assert.rejects(continuity.retractAlias({ priorId: '', successorId: 'B', db: owner }), { code: 'alias_invalid' });
  await assert.rejects(continuity.retractAlias({ priorId: 'A', successorId: '  ', db: owner }), { code: 'alias_invalid' });
  await assert.rejects(continuity.retractAlias({ priorId: 'A', successorId: 'B' }), { code: 'role_unavailable' });
});
// ================================================================================================
// A member key must NEVER be a machine id, and the damage it did is repairable
// ================================================================================================
//
// The bug: a sender signed with an EMPTY keyid and lib/peer-sign.js `signRequest` put the sender's
// base64 SPKI member key in `keyid`; the receive prover proved the request and re-keyed the matching
// member row (plus its alias / pool membership / pointers) to the KEY. This file pins the two shape
// layers and the boot repair.

/** A freshly generated Ed25519 SPKI member key (base64) — never a pasted/literal key. */
function freshMemberKey() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

/**
 * A machines-row + pool + trust double the repair reads and writes through. It normalises row ids
 * EXACTLY as the real writer does (`db/parts/01-sync-outbox.js` `_hostedToken` — proven against the
 * real db in tests/machine-successor-rekey-cascade.test.js), so a re-key to a base64 key lands on the
 * `-`-collapsed id and the repair finds it.
 */
function makeRepairWorld(store, key) {
  const normalised = instanceShape.normalizedMachineRowId(key);
  const rows = new Map();
  rows.set(normalised, {
    instanceId: normalised, displayName: 'box-a', url: 'http://box-a.invalid',
    urls: ['http://box-a.invalid'], enabled: 1, peer: { memberKey: key },
  });
  const members = new Set([key]); // the forward re-key wrote the RAW successor into pool membership
  const trust = [];
  const calls = [];
  const pool = {
    renameMember: async (fromId, toId) => {
      calls.push(['renameMember', fromId, toId]);
      if (members.has(fromId)) { members.delete(fromId); members.add(toId); }
      return [...members];
    },
  };
  const facade = {
    calls,
    hubRoleStoreMutate: (op, args) => store.mutate(op, args),
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
    async upsertMachineRow(row) { calls.push(['upsertMachineRow', row.instanceId]); rows.set(instanceShape.normalizedMachineRowId(row.instanceId), { ...row }); return 1; },
    async deleteMachineRow(instanceId) { calls.push(['deleteMachineRow', instanceId]); return rows.delete(instanceShape.normalizedMachineRowId(instanceId)) ? 1 : 0; },
  };
  return { facade, rows, members, trust, calls, pool, normalised, key };
}

test('recordAlias refuses a key-shaped successor and writes no alias row', async () => {
  continuity._resetForTests();
  const { store, owner } = makeOwner();
  const key = freshMemberKey();
  assert.notEqual(key, '', 'fixture: a real key was generated');
  await assert.rejects(
    continuity.recordAlias({ priorId: 'box-a', successorId: key, proof: 'receive', db: owner }),
    { code: 'alias_invalid' },
    'a member key is never a successor id',
  );
  assert.deepEqual(store.mutate('aliasList', {}).aliases, [], 'nothing was recorded');
});

test('(store): aliasRecord refuses a key-shaped successor; aliasDrop deletes exactly one row', () => {
  continuity._resetForTests();
  const { store } = makeOwner();
  const key = freshMemberKey();
  assert.throws(
    () => store.mutate('aliasRecord', { priorId: 'box-a', successorId: key, proof: 'receive', at: 1 }),
    { code: 'alias_invalid' },
    'the store is the last backstop',
  );
  // The well-formed path still records, and aliasDrop removes exactly the named row (idempotently).
  store.mutate('aliasRecord', { priorId: 'box-a', successorId: 'box-b', proof: 'probe', at: 1 });
  assert.deepEqual(store.mutate('aliasList', {}).aliases.map((a) => `${a.priorId}->${a.successorId}`), ['box-a->box-b']);
  assert.deepEqual(store.mutate('aliasDrop', { priorId: 'box-a', successorId: 'box-b' }), { ok: true, dropped: 1 });
  assert.deepEqual(store.mutate('aliasList', {}).aliases, []);
  assert.deepEqual(store.mutate('aliasDrop', { priorId: 'box-a', successorId: 'box-b' }), { ok: true, dropped: 0 }, 'idempotent');
});

test('repairMalformedSuccessors restores the exact corrupted state, idempotently', async () => {
  continuity._resetForTests();
  const { db, store } = makeOwner();
  const key = freshMemberKey();
  const world = makeRepairWorld(store, key);
  machineRegistryState.renameTrustEntry = async (fromId, toId) => { world.trust.push([fromId, toId]); return true; };
  try {
    // The corrupted DB: a durable malformed alias (prior id well-formed, successor = the RAW KEY), the
    // machines row under the `-`-normalised key id, membership/trust under the RAW key, and pointers
    // that the forward re-key moved to the key. The store refuses to WRITE this via aliasRecord now, so
    // the raw row is seeded directly — exactly what a damaged DB holds.
    store.mutate('aliasList', {}); // ensure the schema before the raw seed
    db.prepare('INSERT INTO machine_id_aliases (prior_id, successor_id, proof, proven_at) VALUES (?,?,?,?)')
      .run('box-a', key, 'receive', 5);
    store.mutate('aliasRecord', { priorId: 'box-b', successorId: 'ctm-example-3456', proof: 'probe', at: 9 }); // a well-formed alias MUST survive
    store.mutate('responsibilitySet', { name: 'memory-home', assigneeInstanceId: key, expectedRevision: 0, at: 1 });
    seedHubRole(db, [key]);

    const logs = [];
    const report = await machineSuccessor.repairMalformedSuccessors({ db: world.facade, machinePool: world.pool, log: (line) => logs.push(line) });

    assert.equal(report.repaired, 1, JSON.stringify(report));
    assert.equal(report.dropped, 1);
    assert.deepEqual(report.priorIds, ['box-a']);
    // (b) the row is back under box-a (the writer normalises both ids).
    assert.deepEqual([...world.rows.keys()], ['box-a'], 'the machines row moved back to the prior id');
    assert.equal(world.rows.get('box-a').peer.memberKey, key, 'the row kept its member key');
    // pool membership + trust entry renamed back.
    assert.deepEqual([...world.members], ['box-a'], 'pool membership renamed back');
    assert.deepEqual(world.trust, [[key, 'box-a']], 'the trust entry renamed back');
    // (c) pointers re-keyed back.
    assert.equal(store.mutate('responsibilityRead', { name: 'memory-home' }).responsibility.assigneeInstanceId, 'box-a');
    assert.deepEqual(store.mutate('read').role.coordinatorIds, ['box-a']);
    // (d) the malformed alias is gone; the well-formed one is untouched.
    assert.deepEqual(
      store.mutate('aliasList', {}).aliases.map((a) => `${a.priorId}->${a.successorId}`),
      ['box-b->ctm-example-3456'],
      'only the malformed alias was dropped',
    );
    // (e) exactly one repair line, and the key is never printed.
    assert.deepEqual(logs, ['[identity-continuity] repaired malformed successor prior=box-a (successor was not an instance id)']);
    assert.equal(logs.some((line) => line.includes(key)), false, 'the key itself never reaches the log');

    // (f) idempotent: a second run repairs nothing and changes nothing.
    const again = await machineSuccessor.repairMalformedSuccessors({ db: world.facade, machinePool: world.pool, log: () => {} });
    assert.deepEqual(again, { ok: true, repaired: 0, dropped: 0, priorIds: [] });
    assert.deepEqual([...world.rows.keys()], ['box-a']);
    assert.deepEqual([...world.members], ['box-a']);
  } finally {
    delete machineRegistryState.renameTrustEntry;
  }
});

test('repairMalformedSuccessors leaves the rows alone when the prior id already has a row (drops only the alias)', async () => {
  continuity._resetForTests();
  const { db, store } = makeOwner();
  const key = freshMemberKey();
  const world = makeRepairWorld(store, key);
  // A genuine row already exists under box-a: the machine was recreated there, so no row is moved.
  world.rows.set('box-a', { instanceId: 'box-a', displayName: 'box-a', url: 'http://box-a.invalid', urls: ['http://box-a.invalid'], enabled: 1, peer: { memberKey: key } });
  // A damaged DB holds the malformed alias; the store refuses to WRITE one, so seed the raw row.
  store.mutate('aliasList', {}); // ensure the schema
  db.prepare('INSERT INTO machine_id_aliases (prior_id, successor_id, proof, proven_at) VALUES (?,?,?,?)')
    .run('box-a', key, 'receive', 5);

  const report = await machineSuccessor.repairMalformedSuccessors({ db: world.facade, machinePool: world.pool, log: () => {} });

  assert.equal(report.repaired, 0, 'no row was moved (one already exists under the prior id)');
  assert.equal(report.dropped, 1, 'the alias was dropped');
  assert.equal(world.rows.has('box-a'), true, 'the genuine row is untouched');
  assert.equal(world.rows.has(world.normalised), true, 'the malformed row is NOT touched either');
  assert.deepEqual(store.mutate('aliasList', {}).aliases, [], 'the malformed alias is gone');
});

// ================================================================================================
// lib/instance-id-shape.js — the ONE shape test every layer consults
// ================================================================================================

test('instance-id-shape: isWellFormedInstanceId accepts real ids and refuses keys, blanks and over-long ids', () => {
  // The brief's own fixture set, plus the shapes the machines-row writer / env tags produce.
  for (const id of ['box-a', 'box-b', 'ctm-host-3456', 'ctm-host-3456-1a2c9c', 'ctm-example-3456', 'A', 'a.b_c:d-e']) {
    assert.equal(instanceShape.isWellFormedInstanceId(id), true, `${id} is a well-formed instance id`);
  }
  for (const id of ['', '   ', '-lead', '.lead', ':lead', 'has space', 'a'.repeat(161), null, undefined]) {
    assert.equal(instanceShape.isWellFormedInstanceId(id), false, `${String(id)} is refused`);
  }
  // A leading/trailing space is TRIMMED, not refused (the writer trims too).
  assert.equal(instanceShape.isWellFormedInstanceId(' lead '), true, 'a padded but otherwise valid id is accepted');
  // The key shapes: raw base64, the `-`/`_`-normalised form, and any string carrying raw punctuation.
  const key = freshMemberKey();
  assert.equal(instanceShape.isWellFormedInstanceId(key), false, 'a raw base64 SPKI key is refused');
  assert.equal(instanceShape.looksLikeMemberKey(key), true);
  const normalised = key.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(instanceShape.isWellFormedInstanceId(normalised), false, 'the normalised key is refused too');
  assert.equal(instanceShape.looksLikeMemberKey(normalised), true);
  assert.equal(instanceShape.looksLikeMemberKey(`${instanceShape.MEMBER_KEY_PREFIX}abc`), true, 'the bare SPKI prefix is enough');
  assert.equal(instanceShape.looksLikeMemberKey('box+with+plus'), true, 'raw base64 punctuation is enough');
  assert.equal(instanceShape.looksLikeMemberKey('box-a'), false);
});

test('instance-id-shape: normalizedMachineRowId is the machines-row writer transform', () => {
  // The same transform as db/parts/01-sync-outbox.js `_hostedToken`: punctuation runs -> `-`, runs of
  // `-` collapse, ends trimmed, cut to 160. Proven against the real writer in the cascade file.
  assert.equal(instanceShape.normalizedMachineRowId('ctm-host-3456'), 'ctm-host-3456');
  assert.equal(instanceShape.normalizedMachineRowId('  box-a  '), 'box-a');
  assert.equal(instanceShape.normalizedMachineRowId('a+b/c=d'), 'a-b-c-d');
  assert.equal(instanceShape.normalizedMachineRowId('---lead'), 'lead');
  assert.equal(instanceShape.normalizedMachineRowId('a'.repeat(200)).length, 160);
  const key = freshMemberKey();
  assert.equal(instanceShape.normalizedMachineRowId(key), key.replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 160));
  assert.doesNotMatch(instanceShape.normalizedMachineRowId(key), /[+/=]/, 'no raw base64 punctuation survives');
});
