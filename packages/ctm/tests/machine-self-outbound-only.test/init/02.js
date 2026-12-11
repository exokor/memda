// @test-inputs: ../../../lib/migrations/v63-machine-self-outbound-only.js ../../../lib/machine-self.js ../../../lib/api/machine-pool.js ../../../lib/instance-manifest.js ../../../db.js ../../../public/js/app/machines-page.js ../../../public/js/app/machines-reach.js ../../../lib/population-contract.js ../../../lib/population-configuration.js ../../../lib/storage/hub-role-store.js ../../../lib/migrations/hub-role.js ../../../db/ ../../../lib/api/machine-pool/
'use strict';
const S = require('../state');
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const HUB_T0 = 1_700_000_000_000;
const POP_POOL = 'poollocalaaa';



test('the store read/preflight carry both closed responsibility names, and the owner-op set is unchanged', () => {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createHubRoleStore({ getCoreDb: () => db });
  for (const op of ['read', 'preflight']) {
    const answer = store.mutate(op, {});
    assert.deepEqual(Object.keys(answer.responsibilities).sort(), ['fleet-updates', 'memory-home'], op);
    assert.deepEqual(answer.responsibilities, S.ALL_NULL_RESPONSIBILITIES, `${op} reports both names, absent until assigned`);
  }
  const set = store.mutate('responsibilitySet', { name: 'fleet-updates', assigneeInstanceId: 'hub-1', expectedRevision: 0, at: 1 });
  assert.equal(set.responsibility.assigneeInstanceId, 'hub-1');
  assert.equal(set.responsibility.revision, 1);
  assert.equal(store.mutate('read', {}).responsibilities['fleet-updates'].assigneeInstanceId, 'hub-1');
  assert.equal(store.mutate('responsibilityRead', { name: 'memory-home' }).responsibility, null);
  assert.throws(() => store.mutate('responsibilityRead', { name: 'invented' }), /unknown responsibility/);
  assert.deepEqual([...store.ops].sort(), [
    'advance', 'aliasDrop', 'aliasList', 'aliasRecord', 'commit', 'lineageSelfPrior', 'operation',
    'originBind', 'originRead', 'populationRead', 'populationSet', 'preflight', 'read',
    'responsibilityMove', 'responsibilityRead', 'responsibilitySet', 'successorRekey',
    'switchAdvance', 'switchRead', 'switchStart',
  ], 'the closed vocabulary is exactly these 20 ops: lane survival + successor re-key added aliasRecord/aliasList/aliasDrop/lineageSelfPrior/successorRekey, plus populationRead/populationSet, originRead/originBind, and responsibilityMove/switchStart/switchAdvance/switchRead');
});

// ===============================================================================================
// The OWNER-PINNED population-assignment FOUNDATION — the strict pure contract,
// the two new closed owner-store ops and the cache facade that fronts them.
//
// WHAT THIS IS NOT. No runtime interests, leases, polls, catalog or data-copy wiring, no election,
// no quorum, no ready-state claim. This step only persists the fixed, owner-pinned constant
// assignment (one primary, at most one standby) the later runtime reads, and exposes a bounded
// configuration surface — a bounded one, never a per-hub roster scan.
//
// Tier: unit — the same seam style as the sections above. The REAL modules over an
// in-memory core handle and the one closed owner action (`hubRoleStoreMutate`); no port, no child
// process, no `require('../db')`, no clock.
// ===============================================================================================

S.populationContract = require('../../../lib/population-contract');
S.populationConfiguration = require('../../../lib/population-configuration');


S.popAssignment = (over = {}) => ({
  poolId: POP_POOL,
  authorityId: 'owner-pinned-authority',
  revision: 1,
  coordinatorIds: ['box-a', 'box-b'],
  ...over,
});

test('validateAssignment refuses every malformed shape on its ORIGINAL value and never truncates or coerces', () => {
  // The accepted shape is copied, never aliased: the caller's array is not the returned one.
  const input = S.popAssignment();
  const accepted = S.populationContract.validateAssignment(input);
  assert.deepEqual(accepted, input);
  assert.notEqual(accepted.coordinatorIds, input.coordinatorIds, 'the accepted roots are a copy');
  // One root is legal (primary only); the fixed bound is two, never more.
  assert.deepEqual(S.populationContract.validateAssignment(S.popAssignment({ coordinatorIds: ['box-a'] })).coordinatorIds, ['box-a']);

  const refused = [
    [null, 'assignment'],
    [[], 'assignment'],
    ['not an object', 'assignment'],
    [S.popAssignment({ poolId: '' }), 'poolId'],
    [S.popAssignment({ poolId: ' pool-a ' }), 'poolId'],
    [S.popAssignment({ poolId: 7 }), 'poolId'],
    [S.popAssignment({ poolId: 'x'.repeat(161) }), 'poolId'],
    [S.popAssignment({ authorityId: '' }), 'authorityId'],
    [S.popAssignment({ authorityId: 'authority 1' }), 'authorityId'],
    [S.popAssignment({ authorityId: 1 }), 'authorityId'],
    [S.popAssignment({ revision: 0 }), 'revision'],
    [S.popAssignment({ revision: -1 }), 'revision'],
    [S.popAssignment({ revision: 1.5 }), 'revision'],
    [S.popAssignment({ revision: '1' }), 'revision'],
    [S.popAssignment({ revision: Number.MAX_SAFE_INTEGER + 2 }), 'revision'],
    [S.popAssignment({ coordinatorIds: [] }), 'coordinatorIds'],
    [S.popAssignment({ coordinatorIds: 'box-a' }), 'coordinatorIds'],
    [S.popAssignment({ coordinatorIds: ['box-a', 'box-b', 'box-c'] }), 'coordinatorIds'],
    [S.popAssignment({ coordinatorIds: ['box-a', 'box-a'] }), 'coordinatorIds'],
    [S.popAssignment({ coordinatorIds: ['box-a', 7] }), 'coordinatorIds'],
    [S.popAssignment({ coordinatorIds: ['box-a', ' box-b'] }), 'coordinatorIds'],
    [S.popAssignment({ coordinatorIds: ['box-a', 'x'.repeat(161)] }), 'coordinatorIds'],
  ];
  for (const [value, field] of refused) {
    const error = (() => { try { S.populationContract.validateAssignment(value); return null; } catch (caught) { return caught; } })();
    assert.ok(error, `${JSON.stringify(value)} must be refused`);
    assert.equal(error.code, 'population_invalid', JSON.stringify(value));
    assert.equal(error.status, 400, JSON.stringify(value));
    assert.equal(error.field, field, JSON.stringify(value));
  }
  assert.equal(S.populationContract.MAX_POPULATION_COORDINATORS, 2, 'the fixed bound is two, independent of N and H');
});

test('assignmentDigest is canonical, order-sensitive SHA-256 (fixed field order, ordered roots)', () => {
  const crypto = require('node:crypto');
  const assignment = S.popAssignment();
  // The canonical form is pinned here so a field reorder (which would silently change every stored
  // digest) is a visible test failure rather than an invisible protocol break.
  const canonical = JSON.stringify({
    poolId: assignment.poolId,
    authorityId: assignment.authorityId,
    revision: assignment.revision,
    coordinatorIds: ['box-a', 'box-b'],
  });
  assert.equal(S.populationContract.assignmentDigest(assignment),
    crypto.createHash('sha256').update(canonical).digest('hex'));
  // Key ORDER in the caller's object is irrelevant: the digest is over the canonical form.
  assert.equal(S.populationContract.assignmentDigest({ coordinatorIds: ['box-a', 'box-b'], revision: 1, authorityId: assignment.authorityId, poolId: assignment.poolId }),
    S.populationContract.assignmentDigest(assignment));
  // ROOT ORDER is significant: primary-then-standby is the protocol, so a reversal is a different
  // assignment, not a cosmetic difference.
  assert.notEqual(S.populationContract.assignmentDigest(S.popAssignment({ coordinatorIds: ['box-b', 'box-a'] })),
    S.populationContract.assignmentDigest(assignment));
  // An invalid assignment has no digest at all (fail closed, never a hash of garbage).
  assert.throws(() => S.populationContract.assignmentDigest(S.popAssignment({ revision: 0 })), /revision/);

  // copyAssignment deep-copies and reads an absent assignment honestly as null.
  const copy = S.populationContract.copyAssignment(assignment);
  assert.deepEqual(copy, assignment);
  assert.notEqual(copy.coordinatorIds, assignment.coordinatorIds);
  copy.coordinatorIds.push('hijacked');
  assert.deepEqual(assignment.coordinatorIds, ['box-a', 'box-b'], 'the source is untouched');
  assert.equal(S.populationContract.copyAssignment(null), null);
});

test('the store persists one assignment under an IMMEDIATE CAS and never churns a revision on an identical retry', () => {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const flushes = [];
  const store = S.createHubRoleStore({ getCoreDb: () => db, flushWal: () => flushes.push('wal') });

  assert.deepEqual(store.mutate('populationRead', {}), { population: null }, 'an unconfigured target reads as no assignment');

  const created = store.mutate('populationSet', { expectedRevision: 0, assignment: S.popAssignment(), at: HUB_T0 });
  assert.equal(created.population.revision, 1, 'the first configuration is local revision 1');
  assert.deepEqual(created.population.assignment, S.popAssignment());
  assert.equal(created.population.updatedAt, HUB_T0);
  assert.equal(flushes.length, 1, 'a successful configuration flushes the WAL exactly once');

  // The SAME assignment again — whatever the caller's expectedRevision — is a retry, never a new
  // revision. This is what makes an at-least-once owner write safe.
  for (const expectedRevision of [0, 1]) {
    const retry = store.mutate('populationSet', { expectedRevision, assignment: S.popAssignment(), at: HUB_T0 + 1 });
    assert.equal(retry.population.revision, 1, `identical retry at expectedRevision ${expectedRevision} does not churn`);
    assert.equal(retry.replayed, true, `identical retry at expectedRevision ${expectedRevision} is a replay`);
  }
  assert.equal(store.mutate('populationRead', {}).population.revision, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM population_assignment').get().n, 1, 'there is exactly one singleton row');

  // A DIFFERENT intent at a HIGHER assignment revision is a real write: local revision increments
  // exactly once. (A different intent at the SAME assignment revision is now the monotonic refusal —
  // asserted in tests-integration/coordinator-switch-store.test.js — not a write.)
  const changed = store.mutate('populationSet', {
    expectedRevision: 1,
    assignment: S.popAssignment({ revision: 2, coordinatorIds: ['box-a'] }),
    at: HUB_T0 + 2,
  });
  assert.equal(changed.population.revision, 2);
  assert.equal(changed.replayed, false);
  assert.deepEqual(changed.population.assignment.coordinatorIds, ['box-a'], 'the primary-only assignment is stored as written');
  assert.equal(store.mutate('populationRead', {}).population.revision, 2);
});

test('a stale local revision with different intent is 409 population_revision_conflict and a refused write changes nothing anywhere', () => {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createHubRoleStore({ getCoreDb: () => db });
  store.mutate('populationSet', { expectedRevision: 0, assignment: S.popAssignment(), at: HUB_T0 });

  // The caller's ASSIGNMENT revision is AHEAD of the stored one (2 > 1), so the monotonic rule
  // is satisfied and the LOCAL CAS is what refuses: a stale expectedRevision with different intent.
  const stale = (() => {
    try { return store.mutate('populationSet', { expectedRevision: 0, assignment: S.popAssignment({ revision: 2, authorityId: 'other-authority' }), at: HUB_T0 }); } catch (error) { return error; }
  })();
  assert.equal(stale.code, 'population_revision_conflict');
  assert.equal(stale.status, 409);
  assert.equal(stale.currentRevision, 1);
  assert.equal(stale.expectedRevision, 0);

  // The refused write left the SINGLETON exactly as it was, and the unrelated role/responsibility
  // tables are untouched — a population configuration is not a role, a responsibility or a secret.
  const after = store.mutate('populationRead', {}).population;
  assert.equal(after.revision, 1);
  assert.equal(after.assignment.authorityId, 'owner-pinned-authority');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM population_assignment').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hub_role').get().n, 0, 'no role row is created as a side effect');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM machine_responsibilities').get().n, 0, 'no responsibility row is created as a side effect');
  const role = store.mutate('read', {});
  assert.equal(role.role, null);
  assert.deepEqual(role.responsibilities, S.ALL_NULL_RESPONSIBILITIES);

  // A first configuration that never named revision 0 is refused too — the store never invents one.
  const fresh = new Database(':memory:');
  S.OPEN_DBS.push(fresh);
  const freshStore = S.createHubRoleStore({ getCoreDb: () => fresh });
  const ahead = (() => {
    try { return freshStore.mutate('populationSet', { expectedRevision: 3, assignment: S.popAssignment(), at: HUB_T0 }); } catch (error) { return error; }
  })();
  assert.equal(ahead.code, 'population_revision_conflict');
  assert.equal(ahead.currentRevision, 0);
  assert.equal(freshStore.mutate('populationRead', {}).population, null, 'the refused create wrote nothing');
});

test('the population cache starts unconfigured, loads copied views, and a failed or absent load clears it', async () => {
  S.populationConfiguration._resetForTests();
  assert.deepEqual(S.populationConfiguration.currentPopulationConfiguration(), {
    configured: false, revision: 0, assignment: null, digest: null, updatedAt: 0,
  }, 'an unconfigured cache is the honest default, never a guess');

  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createHubRoleStore({ getCoreDb: () => db });
  const dbModule = { hubRoleStoreMutate: (op, args) => store.mutate(op, args) };
  S.populationConfiguration.configure({
    db: dbModule, selfInstanceId: () => 'box-self', poolId: () => POP_POOL, now: () => HUB_T0,
    knownMachineIds: () => ['box-a', 'box-b'],
  });

  // An empty store is NOT an error: the target is simply unconfigured.
  await S.populationConfiguration.load();
  assert.equal(S.populationConfiguration.currentPopulationConfiguration().configured, false);
  assert.equal(S.populationConfiguration.currentPopulationConfiguration().assignment, null);

  store.mutate('populationSet', { expectedRevision: 0, assignment: S.popAssignment(), at: HUB_T0 });
  const loaded = await S.populationConfiguration.load();
  assert.deepEqual(loaded, {
    configured: true, revision: 1,
    assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-a', 'box-b'] },
    // The loaded view carries the AUTHORITY digest of the assignment, so a reader never re-hashes
    // the working list. There is no re-key here, so it is the digest of the pinned assignment itself.
    digest: S.populationContract.assignmentDigest(S.popAssignment()),
    updatedAt: HUB_T0,
  });

  // A FAILED reload is the boot truth: it clears the cache rather than leaving the previous
  // configuration alive (never another box's assignment, never a stale one).
  S.populationConfiguration.configure({ db: { hubRoleStoreMutate: async () => { throw new Error('owner rpc down'); } } });
  await S.populationConfiguration.load();
  assert.deepEqual(S.populationConfiguration.currentPopulationConfiguration(), {
    configured: false, revision: 0, assignment: null, digest: null, updatedAt: 0,
  }, 'a failed boot read is never the previous configuration');

  // A store that is not configured at all is the same answer.
  S.populationConfiguration.configure({ db: null });
  await S.populationConfiguration.load();
  assert.equal(S.populationConfiguration.currentPopulationConfiguration().configured, false);
  S.populationConfiguration._resetForTests();
});

test('the cache accessor performs no I/O and hands out copies', async () => {
  S.populationConfiguration._resetForTests();
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createHubRoleStore({ getCoreDb: () => db });
  const ops = [];
  let allowed = ['populationSet'];
  S.populationConfiguration.configure({
    db: { hubRoleStoreMutate: (op, args) => { ops.push(op); if (!allowed.includes(op)) throw new Error(`unexpected store op ${op}`); return store.mutate(op, args); } },
    selfInstanceId: () => 'box-self', poolId: () => POP_POOL, now: () => HUB_T0, knownMachineIds: () => [],
  });
  await S.populationConfiguration.setPopulationConfiguration(
    { expectedRevision: 0, assignment: S.popAssignment({ coordinatorIds: ['box-self'] }) },
    { isOwner: true, principalId: 'owner-1' },
  );
  ops.length = 0;
  allowed = []; // ANY store call from here on is a failure: the accessor is a pure cache read

  const handed = S.populationConfiguration.currentPopulationConfiguration();
  assert.equal(handed.configured, true);
  assert.deepEqual(handed.assignment, { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-self'] });
  handed.assignment.coordinatorIds.push('hijacked');
  handed.assignment.authorityId = 'hijacked';
  handed.revision = 99;
  assert.deepEqual(ops, [], 'the synchronous accessor performs no store call');
  assert.equal(S.populationConfiguration.currentPopulationConfiguration().assignment.authorityId, 'owner-pinned-authority');
  assert.deepEqual(S.populationConfiguration.currentPopulationConfiguration().assignment.coordinatorIds, ['box-self']);
  assert.equal(S.populationConfiguration.currentPopulationConfiguration().revision, 1);
  S.populationConfiguration._resetForTests();
});

test('an owner set requires an owner principal, a matching active pool and registered roots', async () => {
  S.populationConfiguration._resetForTests();
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createHubRoleStore({ getCoreDb: () => db });
  const dbModule = { hubRoleStoreMutate: (op, args) => store.mutate(op, args) };
  S.populationConfiguration.configure({
    db: dbModule, selfInstanceId: () => 'box-self', poolId: () => POP_POOL, now: () => HUB_T0,
    knownMachineIds: () => ['box-a', 'box-b', 'box-disabled'],
  });
  const refusedBy = async (ownerContext, input) => {
    try { await S.populationConfiguration.setPopulationConfiguration(input, ownerContext); return null; } catch (error) { return error; }
  };

  // (a) The same owner boundary as the hub role: isOwner plus a nonempty principal. A pool/env/reach
  // caller is never an owner, and the body can never name one.
  for (const ctx of [{}, { isOwner: true }, { isOwner: true, principalId: '' }, { isOwner: false, principalId: 'owner-1' }]) {
    const error = await refusedBy(ctx, { expectedRevision: 0, assignment: S.popAssignment() });
    assert.equal(error.code, 'not_owner', JSON.stringify(ctx));
    assert.equal(error.status, 403, JSON.stringify(ctx));
  }

  // (b) No active pool: an assignment is never an implicit pool creation.
  S.populationConfiguration.configure({ poolId: () => '' });
  const noPool = await refusedBy({ isOwner: true, principalId: 'owner-1' }, { expectedRevision: 0, assignment: S.popAssignment() });
  assert.equal(noPool.code, 'population_pool_required');
  assert.equal(noPool.status, 409);

  // (c) A pool that does not match the assignment is refused, never silently rehomed.
  S.populationConfiguration.configure({ poolId: () => 'otherpool123' });
  const mismatch = await refusedBy({ isOwner: true, principalId: 'owner-1' }, { expectedRevision: 0, assignment: S.popAssignment() });
  assert.equal(mismatch.code, 'population_pool_mismatch');
  assert.equal(mismatch.status, 409);

  // (d) A root this box does not have as a verified registered/enabled id is refused — the self id
  // is always allowed, an unknown id never is.
  S.populationConfiguration.configure({ poolId: () => POP_POOL });
  const unknown = await refusedBy({ isOwner: true, principalId: 'owner-1' },
    { expectedRevision: 0, assignment: S.popAssignment({ coordinatorIds: ['box-a', 'box-ghost'] }) });
  assert.equal(unknown.code, 'population_coordinator_unknown');
  assert.equal(unknown.status, 409);
  assert.equal(store.mutate('populationRead', {}).population, null, 'a refused coordinator wrote nothing');

  const badRevision = await refusedBy({ isOwner: true, principalId: 'owner-1' }, { expectedRevision: '0', assignment: S.popAssignment() });
  assert.equal(badRevision.code, 'population_invalid', 'the local expectedRevision is validated on its ORIGINAL type');
  assert.equal(badRevision.status, 400);

  const badAssignment = await refusedBy({ isOwner: true, principalId: 'owner-1' }, { expectedRevision: 0, assignment: S.popAssignment({ coordinatorIds: ['box-a', 'box-a'] }) });
  assert.equal(badAssignment.code, 'population_invalid');
  assert.equal(badAssignment.status, 400);
  S.populationConfiguration._resetForTests();
});

test('a successful owner set updates the cache BEFORE notifying the listener, and a failure notifies nobody', async () => {
  S.populationConfiguration._resetForTests();
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createHubRoleStore({ getCoreDb: () => db });
  const observed = [];
  S.populationConfiguration.configure({
    db: { hubRoleStoreMutate: (op, args) => store.mutate(op, args) },
    selfInstanceId: () => 'box-self', poolId: () => POP_POOL, now: () => HUB_T0,
    knownMachineIds: () => ['box-a'],
    // The listener observes the CACHE, so "cache first, notify second" is asserted, not assumed.
    onChanged: () => observed.push(S.populationConfiguration.currentPopulationConfiguration()),
  });
  const owner = { isOwner: true, principalId: 'owner-1' };

  const result = await S.populationConfiguration.setPopulationConfiguration(
    { expectedRevision: 0, assignment: S.popAssignment({ coordinatorIds: ['box-a'] }) }, owner,
  );
  assert.equal(result.replayed, false);
  assert.equal(result.revision, 1);
  assert.deepEqual(result.assignment, { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-a'] });
  assert.equal(observed.length, 1, 'a successful set notifies the listener exactly once');
  assert.equal(observed[0].revision, 1, 'the listener sees the NEW configuration — the cache moved first');
  assert.equal(observed[0].configured, true);

  // A stale-revision refusal is not a change: no second notification. The assignment revision is
  // AHEAD of the stored one so the monotonic rule is satisfied and the LOCAL CAS refuses.
  const stale = await (async () => {
    try { await S.populationConfiguration.setPopulationConfiguration({ expectedRevision: 0, assignment: S.popAssignment({ revision: 2, coordinatorIds: ['box-a'], authorityId: 'other-authority' }) }, owner); return null; } catch (error) { return error; }
  })();
  assert.equal(stale.code, 'population_revision_conflict');
  assert.equal(stale.status, 409);
  assert.equal(stale.currentRevision, 1, 'the safe current revision rides the refusal');
  assert.equal(observed.length, 1, 'a refusal notifies nobody');
  assert.equal(S.populationConfiguration.currentPopulationConfiguration().revision, 1);

  // The identical assignment again (an at-least-once owner retry) is a replay, and the cache is
  // still the same configuration.
  const retry = await S.populationConfiguration.setPopulationConfiguration(
    { expectedRevision: 1, assignment: S.popAssignment({ coordinatorIds: ['box-a'] }) }, owner,
  );
  assert.equal(retry.replayed, true);
  assert.equal(retry.revision, 1);
  S.populationConfiguration._resetForTests();
});

// The lifecycle
// controller's PURE DI surface. `createHubRoleLifecycle` is a state machine over injected facts, so
// its construction rules are unit-testable without a store, a server or a clock: an unknown
// dependency name is DROPPED (never silently honoured), and an explicitly cleared dependency never
// falls back to the production default.
test('the lifecycle DI is fail-closed: unknown dep names are dropped, a cleared dep stays missing', async () => {
  const { createHubRoleLifecycle, normalizeDeps } = require('../../../lib/hub-role-lifecycle');

  // `now` is a KNOWN dep name given a non-callable value (reported as invalid); `typo` is an UNKNOWN
  // name (dropped). Keeping the two cases on different keys is what proves they are classified apart.
  const normalized = normalizeDeps({ runtime: { snapshot: () => ({}) }, hubRole: null, typo: () => {}, now: 1 });
  assert.deepEqual(normalized.unknown, ['typo'], 'a name the controller does not know is dropped and reported');
  assert.deepEqual(normalized.invalid, ['now'], 'a non-callable value on a KNOWN name is dropped and reported');
  assert.equal(normalized.now, null, 'an invalid value clears the dependency instead of half-honouring it');
  assert.equal(normalized.hubRole, null, 'an explicitly null dependency does NOT fall back to production');
  assert.equal(typeof normalized.runtime, 'function', 'an object dependency is accepted as an accessor');

  const lifecycle = createHubRoleLifecycle({ hubRole: null, population: null, runtime: null });
  const result = await lifecycle.reconcileOnce();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'lifecycle_unconfigured');
  assert.deepEqual(result.missing, ['hubRole', 'population', 'runtime']);
  assert.equal(lifecycle.snapshot().unknown, true, 'an unconfigured controller never claims a known state');

  lifecycle.stop();
  assert.equal((await lifecycle.reconcileOnce()).code, 'lifecycle_stopped', 'a stopped controller refuses every later pass');
  assert.equal(lifecycle.isRunning(), false);
});