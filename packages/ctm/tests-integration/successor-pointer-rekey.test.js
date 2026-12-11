'use strict';

// The same-machine RE-KEY
// of the current-owner pointers — the hub-role / population responsibilities and coordinators — driven
// through lib/machine-identity-continuity.js's `recordAlias` / `healSelfFromLineage` and the store op
// `successorRekey`, plus the `lib/hub-role.js` facade door.
//
// WHY INTEGRATION. The shared hub-role fixture requires lib/api-router (a heavy require under
// tools/classify-test-tier.js), which pins this file to tests-integration/. No port, no child process:
// a fresh in-memory core handle, the production store, the fixed hub clock.
//
// Covers both roles that named A naming B, revision+1 (a role naming C untouched); the only store
// ops reached are aliasRecord/aliasList/successorRekey — no rehome, no Memda; the [A,X] -> [B,X]
// re-keying with [X] unchanged and not churned; healSelfFromLineage recording only the same-host edge
// and re-keying A's roles (a second call is a no-op); and the flag OFF recording the alias but
// rewriting nothing.
//
// The store is also read for the AUTHORITY coordinator ids and the digest that identifies a stored
// assignment: a local re-key moves the WORKING list but not the digest; re-sending the same authority
// assignment after a re-key is a REPLAY, never population_assignment_conflict; and a legacy NULL
// row digests today's working list (the ensure-only migration is idempotent and never back-fills). The
// store unit tests live HERE rather than in a new `tests/` file: this file is the owned
// store-level sibling and the store's own `ensureHubRole` runs the v98 ensure in every case below.
// The LAST describe block is the TWO-STORE reproduction of the fork itself: two real
// store-backed runtimes on their own temp db FILES, no port bound and no child process spawned.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  createHubRoleTestDeps,
  closeAllHubRoleFixtures,
} = require('../tests/helpers/hub-role-fixture');
const { createHubRoleStore } = require('../lib/storage/hub-role-store');
const { assignmentDigest } = require('../lib/population-contract');
const runtimeModule = require('../lib/population-runtime');
const populationConfig = require('../lib/population-configuration');
const {
  ensurePopulationAuthorityIdsSchema,
  AUTHORITY_COORDINATOR_IDS_COLUMN,
} = require('../lib/migrations/v98-population-authority-ids');
const continuity = require('../lib/machine-identity-continuity');
const flags = require('../lib/env-flags');

test.after(() => closeAllHubRoleFixtures());

const SELF = 'box-self';
const POOL = 'pool-1';
const T0 = 1_700_000_000_000;

/** A fresh world: this box's own pool, an empty registry, the fixed hub clock. */
function scenario() {
  continuity._resetForTests();
  return createHubRoleTestDeps(SELF, [], { poolId: POOL, now: () => T0 });
}

/** Seed the three current-owner pointers this op repairs, straight through the store's own ops. */
function seedPointers(deps, { responsibilities = {}, coordinators = null }) {
  // Touch the store once so `handle()` runs the ensure-only DDL (hub_role + machine_id_aliases).
  deps.dbModule.hubRoleStoreMutate('read', {});
  for (const [name, assignee] of Object.entries(responsibilities)) {
    deps.dbModule.hubRoleStoreMutate('responsibilitySet', { name, assigneeInstanceId: assignee, expectedRevision: 0, at: 1 });
  }
  if (coordinators) {
    deps.dbModule.hubRoleStoreMutate('populationSet', {
      assignment: { poolId: POOL, authorityId: 'owner-1', revision: 1, coordinatorIds: coordinators },
      expectedRevision: 0, at: 1,
    });
  }
}

/** The hub_role singleton row is created by a real commit; seed its coordinator ids directly (the test
 *  owns this handle) so the re-key has a role row to repair. */
function seedHubRoleRow(deps, coordinatorIds, revision = 4) {
  deps.dbModule.hubRoleStoreMutate('read', {});
  deps.db.prepare(`INSERT OR REPLACE INTO hub_role
      (id, enabled, revision, history_mode, coordinator_ids_json, state, updated_at)
    VALUES (1, 1, ?, 'on-demand', ?, 'ready', 1)`).run(revision, JSON.stringify(coordinatorIds));
}

/** Wrap the owner surface so the test can prove the exact op vocabulary a re-key reaches. */
function spyOn(deps) {
  const ops = [];
  const real = deps.dbModule.hubRoleStoreMutate;
  deps.dbModule.hubRoleStoreMutate = (op, args) => { ops.push(op); return real(op, args); };
  return ops;
}

test('recordAlias re-keys every role that named A (revision+1), leaves one naming C alone, and reaches no rehome', async () => {
  const deps = scenario();
  seedPointers(deps, { responsibilities: { 'memory-home': 'A', 'fleet-updates': 'A' } });
  // One role names a DIFFERENT machine — it must not move.
  deps.dbModule.hubRoleStoreMutate('responsibilitySet', { name: 'fleet-updates', assigneeInstanceId: 'C', expectedRevision: 1, at: 2 });
  const ops = spyOn(deps);

  await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 50, db: deps.dbModule });
  // Snapshot the op vocabulary the re-key itself reached, before the test's own reads add to it.
  const rekeyOps = ops.slice();

  const home = deps.dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'memory-home' }).responsibility;
  assert.equal(home.assigneeInstanceId, 'B');
  assert.equal(home.revision, 2, 'the re-keyed role bumps its revision by one');

  const updates = deps.dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'fleet-updates' }).responsibility;
  assert.equal(updates.assigneeInstanceId, 'C', 'a role naming another machine is untouched');
  assert.equal(updates.revision, 2, 'and its revision is not churned by the re-key');

  assert.deepEqual(rekeyOps, ['aliasRecord', 'aliasList', 'successorRekey'],
    'the re-key reaches exactly the alias write, the mirror read and the one re-key op — no rehome, no Memda');
});

test('re-keying the coordinator list replaces the element and bumps the revision only when it changed', async () => {
  const deps = scenario();
  seedPointers(deps, { coordinators: ['A', 'X'] });
  seedHubRoleRow(deps, ['A']);

  await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 60, db: deps.dbModule });

  const population = deps.dbModule.hubRoleStoreMutate('populationRead').population;
  assert.deepEqual(population.assignment.coordinatorIds, ['B', 'X'], '[A,X] -> [B,X], order preserved');
  assert.equal(population.revision, 2, 'the population local revision moved by one');
  assert.equal(population.assignment.revision, 1, "the assignment's own authority revision is untouched");

  const role = deps.dbModule.hubRoleStoreMutate('read').role;
  assert.deepEqual(role.coordinatorIds, ['B']);
  assert.equal(role.revision, 5, 'the hub_role revision moved by one');

  // A list that does not name the prior id is left byte-for-byte, revision included.
  const clean = scenario();
  seedPointers(clean, { coordinators: ['X'] });
  const before = clean.dbModule.hubRoleStoreMutate('populationRead').population.revision;
  const result = clean.dbModule.hubRoleStoreMutate('successorRekey', { priorId: 'A', successorId: 'B', at: 61 });
  assert.deepEqual(result.changed, { responsibilities: [], coordinator: false, hubRole: false });
  const after = clean.dbModule.hubRoleStoreMutate('populationRead').population;
  assert.deepEqual(after.assignment.coordinatorIds, ['X']);
  assert.equal(after.revision, before, 'an unchanged array never churns the revision');
});

test('healSelfFromLineage records only the same-host edge and re-keys A\'s roles; a second call is a no-op', async () => {
  const deps = scenario();
  deps.db.exec(`CREATE TABLE IF NOT EXISTS instance_lineage (
    prior_instance_id TEXT NOT NULL,
    new_instance_id   TEXT NOT NULL,
    reason            TEXT NOT NULL DEFAULT '',
    detected_at       INTEGER NOT NULL DEFAULT 0,
    cross_host        INTEGER NOT NULL DEFAULT 0
  )`);
  deps.db.prepare('INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host) VALUES (?, ?, ?, ?, ?)')
    .run('A', 'B', 'remint', 1, 0);
  // A CROSS-HOST edge names ANOTHER machine (a copied data dir); it must never be claimed.
  deps.db.prepare('INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host) VALUES (?, ?, ?, ?, ?)')
    .run('Z', 'B', 'copy', 2, 1);
  seedPointers(deps, { responsibilities: { 'memory-home': 'A' } });

  const healed = await continuity.healSelfFromLineage({ selfId: 'B', db: deps.dbModule });
  assert.deepEqual(healed.healed, ['A'], 'only the same-host prior id is recorded');

  const aliases = deps.dbModule.hubRoleStoreMutate('aliasList', {}).aliases;
  assert.deepEqual(aliases.map((a) => `${a.priorId}->${a.successorId}:${a.proof}`), ['A->B:self']);
  assert.equal(deps.dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'memory-home' }).responsibility.assigneeInstanceId, 'B');
  assert.equal(continuity.canonicalMachineId('A'), 'B');
  assert.equal(continuity.canonicalMachineId('Z'), 'Z', 'the cross-host id is never aliased to this machine');

  const second = await continuity.healSelfFromLineage({ selfId: 'B', db: deps.dbModule });
  assert.deepEqual(second.healed, ['A'], 'the same edge is re-read');
  const home = deps.dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'memory-home' }).responsibility;
  assert.equal(home.assigneeInstanceId, 'B');
  assert.equal(home.revision, 2, 'the second heal re-keys nothing (no revision churn)');
  assert.equal(deps.dbModule.hubRoleStoreMutate('aliasList', {}).aliases.length, 1, 'and records no second row');
});

test('(ID-FLAP): self=X with lineage X->Y and Y->X records only Y->X, clears the stale X->Y, and is a no-op on replay', async () => {
  const deps = scenario();
  deps.db.exec(`CREATE TABLE IF NOT EXISTS instance_lineage (
    prior_instance_id TEXT NOT NULL,
    new_instance_id   TEXT NOT NULL,
    reason            TEXT NOT NULL DEFAULT '',
    detected_at       INTEGER NOT NULL DEFAULT 0,
    cross_host        INTEGER NOT NULL DEFAULT 0
  )`);
  // The real flap: the id went X -> Y -> X, so BOTH edges are in the lineage, same host.
  deps.db.prepare('INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host) VALUES (?, ?, ?, ?, ?)')
    .run('X', 'Y', 'remint', 1, 0);
  deps.db.prepare('INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host) VALUES (?, ?, ?, ?, ?)')
    .run('Y', 'X', 'flap', 2, 0);
  // While the box WAS Y it recorded X->Y; that is the stale edge the flap leaves behind.
  await continuity.recordAlias({ priorId: 'X', successorId: 'Y', proof: 'probe', at: 10, db: deps.dbModule });
  seedPointers(deps, { responsibilities: { 'memory-home': 'Y' } });

  const healed = await continuity.healSelfFromLineage({ selfId: 'X', db: deps.dbModule });
  assert.deepEqual(healed.healed, ['Y'], 'only the edge that points AT self is recorded');

  const aliases = deps.dbModule.hubRoleStoreMutate('aliasList', {}).aliases;
  assert.deepEqual(aliases.map((a) => `${a.priorId}->${a.successorId}:${a.proof}`), ['Y->X:self'],
    'the stale X->Y is gone in the same transaction');
  assert.equal(deps.dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'memory-home' }).responsibility.assigneeInstanceId, 'X',
    'a role naming Y follows to the current X');
  assert.equal(continuity.canonicalMachineId('X'), 'X', 'frame-independent: X is current whichever id started the walk');
  assert.equal(continuity.canonicalMachineId('Y'), 'X');

  const second = await continuity.healSelfFromLineage({ selfId: 'X', db: deps.dbModule });
  assert.deepEqual(second.healed, ['Y'], 'the same edge is re-read');
  const home = deps.dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'memory-home' }).responsibility;
  assert.equal(home.assigneeInstanceId, 'X');
  assert.equal(home.revision, 2, 'the second heal re-keys nothing (no revision churn)');
  assert.equal(deps.dbModule.hubRoleStoreMutate('aliasList', {}).aliases.length, 1, 'and records no second row');
});

test('with the re-key flag OFF the alias is recorded but every pointer keeps naming A', async () => {
  const deps = scenario();
  seedPointers(deps, { responsibilities: { 'memory-home': 'A' }, coordinators: ['A', 'X'] });
  const saved = flags.successorPointerRekeyEnabled;
  flags.successorPointerRekeyEnabled = () => false;
  try {
    const result = await continuity.recordAlias({ priorId: 'A', successorId: 'B', proof: 'probe', at: 70, db: deps.dbModule });
    assert.equal(result.rekey, null, 'successorRekey is never called');
    assert.equal(deps.dbModule.hubRoleStoreMutate('responsibilityRead', { name: 'memory-home' }).responsibility.assigneeInstanceId, 'A');
    assert.deepEqual(deps.dbModule.hubRoleStoreMutate('populationRead').population.assignment.coordinatorIds, ['A', 'X']);
    assert.equal(deps.dbModule.hubRoleStoreMutate('aliasList', {}).aliases.length, 1, 'the durable alias is still there');
  } finally {
    if (saved === undefined) delete flags.successorPointerRekeyEnabled;
    else flags.successorPointerRekeyEnabled = saved;
  }
});

test('(facade): hub-role.successorRekey repairs the pointers and refreshes the facade cache', async () => {
  const deps = scenario();
  seedPointers(deps, { responsibilities: { 'memory-home': 'A' } });
  // Boot the facade cache over the seeded rows so the stale id is what the manifest path publishes.
  await deps.hubRole.load();
  assert.equal(deps.hubRole.currentMachineResponsibilities()['memory-home'].assigneeInstanceId, 'A');

  const result = await deps.hubRole.successorRekey({ priorId: 'A', successorId: 'B' });
  assert.deepEqual(result.changed.responsibilities, ['memory-home']);
  assert.equal(deps.hubRole.currentMachineResponsibilities()['memory-home'].assigneeInstanceId, 'B',
    'the facade cache follows the durable re-key');

  const again = await deps.hubRole.successorRekey({ priorId: 'A', successorId: 'B' });
  assert.deepEqual(again.changed, { responsibilities: [], coordinator: false, hubRole: false }, 'idempotent');
});

/* ------------------------------------------------------------------------------------------------
 * Store suite:
 * the AUTHORITY coordinator ids and the digest of a stored assignment. A bare in-memory handle
 * (the same shape tests/machine-identity-continuity.test.js uses); the store's own `ensureHubRole` runs
 * the ensure-only v98 migration on the first read, so every case below proves the migration reached the
 * schema without a boot.
 * ---------------------------------------------------------------------------------------------- */

const AUTHORITY = Object.freeze({ poolId: 'p', authorityId: 'auth', revision: 3, coordinatorIds: ['A', 'X'] });
const AUTHORITY_DIGEST = assignmentDigest(AUTHORITY);

function memoryStore() {
  const db = new Database(':memory:');
  const store = createHubRoleStore({ getCoreDb: () => db, flushWal: () => {} });
  store.mutate('populationRead', {}); // run the ensure-only DDL (hub_role + v98)
  return { db, store };
}

test('a local re-key moves the WORKING list but not the assignment digest', () => {
  const { store } = memoryStore();
  const before = store.mutate('populationSet', { assignment: AUTHORITY, expectedRevision: 0, at: 1 }).population;
  assert.equal(before.digest, AUTHORITY_DIGEST, 'the digest is over the authority ids as written');
  assert.deepEqual(before.authorityCoordinatorIds, ['A', 'X']);

  const rekeyed = store.mutate('successorRekey', { priorId: 'A', successorId: 'B', at: 2 });
  assert.equal(rekeyed.changed.coordinator, true);

  const after = store.mutate('populationRead').population;
  assert.deepEqual(after.assignment.coordinatorIds, ['B', 'X'], 'the WORKING list names the successor');
  assert.deepEqual(after.authorityCoordinatorIds, ['A', 'X'], 'the AUTHORITY list is byte-for-byte untouched');
  assert.equal(after.digest, before.digest, 'the digest does not move on a local re-key');
  // The naive re-hash over the re-keyed working list WOULD differ — that fork is what the fix prevents.
  assert.notEqual(after.digest, assignmentDigest({ ...AUTHORITY, coordinatorIds: ['B', 'X'] }));
  assert.equal(after.assignment.revision, 3, "the assignment's own authority revision is untouched");
  assert.equal(after.revision, 2, 'only the local CAS revision moved (INSERT rev 1 -> re-key rev 2)');
});

test('re-sending the same authority assignment after a re-key is a replay, never a conflict', () => {
  const { store } = memoryStore();
  store.mutate('populationSet', { assignment: AUTHORITY, expectedRevision: 0, at: 1 });
  store.mutate('successorRekey', { priorId: 'A', successorId: 'B', at: 2 });

  // The box now holds a DIFFERENT working list at the SAME authority revision. The authority re-sends
  // the ORIGINAL assignment (rev 3): an exact replay of what it wrote, not a same-revision conflict.
  const replay = store.mutate('populationSet', { assignment: AUTHORITY, expectedRevision: 0, at: 3 });
  assert.equal(replay.replayed, true, 'the replay is judged on the AUTHORITY digest');
  assert.equal(replay.population.revision, 2, 'a replay never churns the local revision');
  assert.deepEqual(replay.population.assignment.coordinatorIds, ['B', 'X'], 'the working list is NOT reverted');
  assert.equal(replay.population.digest, AUTHORITY_DIGEST);

  // A genuinely DIFFERENT assignment at the same authority revision is still refused...
  assert.throws(() => store.mutate('populationSet', { assignment: { ...AUTHORITY, coordinatorIds: ['C', 'X'] }, expectedRevision: 2, at: 4 }),
    { code: 'population_assignment_conflict' });
  // ...and a stale (lower) authority revision is refused on the number, before any digest compare.
  assert.throws(() => store.mutate('populationSet', { assignment: { ...AUTHORITY, revision: 2 }, expectedRevision: 2, at: 5 }),
    { code: 'population_assignment_stale' });
  const after = store.mutate('populationRead').population;
  assert.equal(after.digest, AUTHORITY_DIGEST);
  assert.equal(after.revision, 2, 'nothing above moved the stored row');
});

test('a legacy NULL-authority row digests today\'s working list, and the migration never back-fills', () => {
  const { db, store } = memoryStore();
  // A row written BEFORE the migration: the authority column is absent from the INSERT and stays NULL.
  db.prepare(`INSERT INTO population_assignment
      (id, revision, pool_id, authority_id, authority_revision, coordinator_ids_json, updated_at)
      VALUES (1, 3, ?, ?, ?, ?, 1)`)
    .run(AUTHORITY.poolId, AUTHORITY.authorityId, AUTHORITY.revision, JSON.stringify(AUTHORITY.coordinatorIds));
  const view = store.mutate('populationRead').population;
  assert.deepEqual(view.authorityCoordinatorIds, ['A', 'X'], 'a NULL authority list reads as the working list');
  assert.equal(view.digest, AUTHORITY_DIGEST, 'which is EXACTLY today\'s digest');
  assert.equal(view.revision, 3, 'the local CAS revision is preserved');

  // Re-running the ensure-only migration neither throws nor back-fills the legacy row.
  ensurePopulationAuthorityIdsSchema({ getDb: () => db });
  ensurePopulationAuthorityIdsSchema({ getDb: () => db });
  assert.equal(db.prepare('SELECT authority_coordinator_ids_json AS a FROM population_assignment WHERE id = 1').get().a, null);
});

test('the ensure-only migration is idempotent, nullable, and skips a missing table', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE population_assignment (
    id                   INTEGER PRIMARY KEY CHECK (id = 1),
    revision             INTEGER NOT NULL,
    pool_id              TEXT NOT NULL,
    authority_id         TEXT NOT NULL,
    authority_revision   INTEGER NOT NULL,
    coordinator_ids_json TEXT NOT NULL,
    updated_at           INTEGER NOT NULL
  )`);
  ensurePopulationAuthorityIdsSchema({ getDb: () => db });
  ensurePopulationAuthorityIdsSchema({ getDb: () => db });
  const col = db.prepare('PRAGMA table_info(population_assignment)').all().find((c) => c.name === AUTHORITY_COORDINATOR_IDS_COLUMN);
  assert.ok(col, 'the column exists after the migration');
  assert.equal(col.notnull, 0, 'it is nullable, so a legacy row is never rejected');
  assert.equal(String(col.type).toUpperCase(), 'TEXT');
  assert.equal(db.prepare('PRAGMA table_info(population_assignment)').all().filter((c) => c.name === AUTHORITY_COORDINATOR_IDS_COLUMN).length, 1,
    'exactly one column after two runs');

  // A table that does not exist yet is skipped, never created and never a throw.
  assert.doesNotThrow(() => ensurePopulationAuthorityIdsSchema({ getDb: () => new Database(':memory:') }));
  // getDb is required.
  assert.throws(() => ensurePopulationAuthorityIdsSchema({}), TypeError);
});

test('a PRESENT-but-invalid authority column reads as no assignment (population_invalid)', () => {
  for (const bad of ['not json', '{"a":1}', '42', '"A"', '[]', '["A","A"]']) {
    const { db, store } = memoryStore();
    db.prepare(`INSERT INTO population_assignment
        (id, revision, pool_id, authority_id, authority_revision, coordinator_ids_json, authority_coordinator_ids_json, updated_at)
        VALUES (1, 4, ?, ?, ?, ?, ?, 1)`)
      .run(AUTHORITY.poolId, AUTHORITY.authorityId, AUTHORITY.revision, JSON.stringify(AUTHORITY.coordinatorIds), bad);
    assert.throws(() => store.mutate('populationRead'), { code: 'population_invalid' },
      `an authority column of ${JSON.stringify(bad)} must not read as a valid assignment`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * The TWO-STORE reproduction of the assignment fork.
 *
 * Two real store-backed runtimes (their own temp db FILES, no live ports, no child process).
 * Both stores hold the SAME authority write at revision 3; the box then re-keys its own machine id
 * through `successorRekey`. The naive digest over the box's re-keyed WORKING list still mismatches (the
 * pre-fix refusal, reproduced against the head code); the view's AUTHORITY digest is ACKed.
 * The already-forked case — two LEGACY rows (NULL authority column) with different lists — still
 * refuses; one authority write at revision 4 applied to BOTH machines makes the
 * interest succeed.
 *
 * WHY INTEGRATION. Two file-backed sqlite stores open at once (tools/classify-test-tier.js's
 * `file-backed-sqlite` / `mkdtemp-fs-fixture`). `db.initDb()` is never called: each store's own
 * ensure-only DDL builds its schema. No port is bound, no child is spawned, no timer runs.
 * ---------------------------------------------------------------------------------------------- */

const FORK_POOL = 'pool-fork-1';
const FORK_T0 = 1_700_000_000_000;
const COORD = 'coord-x';
const BOX = 'box-b';

const FORK_OPEN = [];

/** One store-backed runtime on its own temp db file, with a mutable monotonic clock. */
function makeForkNode(id, fileName) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fork-'));
  const db = new Database(path.join(dir, fileName));
  const store = createHubRoleStore({ getCoreDb: () => db, flushWal: () => {} });
  const node = {
    id,
    dir,
    db,
    store,
    machineRows: new Map(),
    sent: null,
    clock: { t: FORK_T0 },
    runtime: null,
    close() {
      try { db.close(); } catch { /* expected: a case may already have closed its handle */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  node.runtime = runtimeModule.createPopulationRuntime({
    configuration: () => populationConfig.currentPopulationConfiguration(),
    selfInstanceId: () => node.id,
    poolId: () => FORK_POOL,
    role: () => ({ configured: true, enabled: true, state: 'ready', revision: 1 }),
    machineRow: (peerId) => node.machineRows.get(String(peerId)) || null,
    allowAmbient: () => true,
    now: () => node.clock.t,
    wallNow: () => FORK_T0,
    sendInterest: async (targetId, body) => { node.sent = { targetId, body }; return { ok: false, code: 'population_transport_failed' }; },
  });
  FORK_OPEN.push(node);
  return node;
}

function enableForkRow(node, id) {
  node.machineRows.set(String(id), { instanceId: String(id), enabled: 1, url: `http://${id}.example` });
}

/**
 * Point the process-wide configuration cache at ONE node's store (the facade is a singleton, so the
 * two runtimes are driven one at a time — which is exactly what a single-threaded process does).
 */
async function activateForkNode(node) {
  populationConfig._resetForTests();
  populationConfig.configure({
    db: { hubRoleStoreMutate: (op, args) => node.store.mutate(op, args) },
    selfInstanceId: () => node.id,
    poolId: () => FORK_POOL,
    knownMachineIds: () => [node.id, ...node.machineRows.keys()],
    now: () => node.clock.t,
  });
  await populationConfig.load();
  return node;
}

/** The owner's pool-wide snapshot: the SAME authority write on both stores. */
function forkAuthorityWrite(node, assignment, expectedRevision, at) {
  return node.store.mutate('populationSet', { assignment, expectedRevision, at });
}

/** A LEGACY row: coordinator_ids_json set, authority_coordinator_ids_json left NULL (pre-migration). */
function forkLegacyWrite(node, assignment, localRevision, at) {
  node.store.mutate('populationRead', {}); // run the ensure-only DDL before the raw INSERT
  node.db.prepare(`INSERT INTO population_assignment
      (id, revision, pool_id, authority_id, authority_revision, coordinator_ids_json, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?)`)
    .run(localRevision, assignment.poolId, assignment.authorityId, assignment.revision, JSON.stringify(assignment.coordinatorIds), at);
}

/** Drive ONE box round while ITS store is the active configuration; return the interest body it built. */
async function forkBoxInterest(node) {
  await activateForkNode(node);
  node.sent = null;
  await node.runtime.tick();
  assert.ok(node.sent, 'the box dialled its coordinator');
  assert.equal(node.sent.targetId, COORD);
  return node.sent.body;
}

async function forkAcceptInterest(node, peerId, body, revision) {
  await activateForkNode(node);
  return node.runtime.acceptInterest(peerId, body, { assignmentRevision: revision });
}

test.after(() => {
  runtimeModule._resetForTests();
  populationConfig._resetForTests();
  while (FORK_OPEN.length) FORK_OPEN.pop().close();
});

describe('the two-store assignment fork and its fix', () => {
  test('a box that re-keys its own id is still ACKed by the coordinator', async () => {
    runtimeModule._resetForTests();
    const coord = makeForkNode(COORD, 'coord.db');
    const box = makeForkNode(BOX, 'box.db');
    enableForkRow(coord, BOX); // the coordinator knows the box's CURRENT (post-re-key) id
    enableForkRow(coord, COORD);
    enableForkRow(box, COORD); // the box dials the coordinator
    enableForkRow(box, BOX);

    // The authority's own write: revision 3 names the box's OLD id.
    const authority = { poolId: FORK_POOL, authorityId: 'owner-1', revision: 3, coordinatorIds: [COORD, 'box-a'] };
    const before = forkAuthorityWrite(coord, authority, 0, 1).population;
    forkAuthorityWrite(box, authority, 0, 1);
    assert.equal(before.digest, assignmentDigest(authority));

    // The box re-keys ITS OWN id: box-a -> box-b. A local fact; the authority column is untouched.
    const rekey = box.store.mutate('successorRekey', { priorId: 'box-a', successorId: BOX, at: 2 });
    assert.equal(rekey.changed.coordinator, true);

    await activateForkNode(box);
    const boxView = populationConfig.currentPopulationConfiguration();
    assert.deepEqual(boxView.assignment.coordinatorIds, [COORD, BOX], 'the WORKING list moved');
    assert.equal(boxView.digest, before.digest, 'the digest did NOT move');

    const body = await forkBoxInterest(box);
    assert.equal(body.v, 1);
    assert.equal(body.assignmentDigest, assignmentDigest(authority), 'the interest carries the AUTHORITY digest');
    assert.equal(body.targetInstanceId, COORD);

    // The PRE-FIX path, reproduced at head: hashing the box's re-keyed WORKING list mismatches.
    const naiveDigest = assignmentDigest({ ...authority, coordinatorIds: [COORD, BOX] });
    assert.notEqual(naiveDigest, body.assignmentDigest);
    const naive = await forkAcceptInterest(coord, BOX, { ...body, assignmentDigest: naiveDigest }, '3');
    assert.equal(naive.code, 'population_assignment_mismatch', 'the pre-fix digest path still refuses');

    // After the fix: the box's AUTHORITY digest matches the coordinator's, so the interest is ACKed.
    const accepted = await forkAcceptInterest(coord, BOX, body, '3');
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.deepEqual(accepted.ack, {
      ok: true, v: 1, instanceId: COORD, assignmentDigest: assignmentDigest(authority), leaseMs: 90000,
    });

    await activateForkNode(coord);
    assert.deepEqual(coord.runtime.admittedPeerIds(), [BOX], 'the box is admitted on the authority digest');
  });

  test('a pre-migration fork still refuses, and one authority write at revision 4 to both fixes it', async () => {
    runtimeModule._resetForTests();
    const coord = makeForkNode(COORD, 'coord.db');
    const box = makeForkNode(BOX, 'box.db');
    enableForkRow(coord, BOX);
    enableForkRow(coord, COORD);
    enableForkRow(box, COORD);
    enableForkRow(box, BOX);

    // Two LEGACY rows at the same authority revision 3, with DIFFERENT lists and a NULL authority column.
    forkLegacyWrite(coord, { poolId: FORK_POOL, authorityId: 'owner-1', revision: 3, coordinatorIds: [COORD, 'box-a'] }, 1, 1);
    forkLegacyWrite(box, { poolId: FORK_POOL, authorityId: 'owner-1', revision: 3, coordinatorIds: [COORD, BOX] }, 1, 2);

    const body = await forkBoxInterest(box);
    assert.equal(body.assignmentDigest, assignmentDigest({ poolId: FORK_POOL, authorityId: 'owner-1', revision: 3, coordinatorIds: [COORD, BOX] }),
      'a NULL authority row digests its working list');
    const refused = await forkAcceptInterest(coord, BOX, body, '3');
    assert.equal(refused.code, 'population_assignment_mismatch', 'two different legacy lists still fork');

    // ONE authority write at revision 4 with the SAME list, applied to BOTH machines.
    const fixed = { poolId: FORK_POOL, authorityId: 'owner-1', revision: 4, coordinatorIds: [COORD, BOX] };
    forkAuthorityWrite(coord, fixed, 1, 3);
    forkAuthorityWrite(box, fixed, 1, 4);

    box.clock.t += runtimeModule.ROUND_INTERVAL_MS + 1; // a fresh round is allowed
    const body2 = await forkBoxInterest(box);
    assert.equal(body2.assignmentDigest, assignmentDigest(fixed));

    const accepted = await forkAcceptInterest(coord, BOX, body2, '4');
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.ack.assignmentDigest, assignmentDigest(fixed));

    await activateForkNode(coord);
    assert.deepEqual(coord.runtime.admittedPeerIds(), [BOX]);
  });
});
