'use strict';

// @test-inputs: ../lib/migrations/hub-role.js ../lib/storage/hub-role-store.js ../lib/storage/coordinator-switch-store.js ../lib/population-contract.js ../lib/coordinator-switch.js

// The DURABLE STORAGE a coordinator switch needs —
// the ensure-only `coordinator_switch` table, the four new closed store ops (`switchStart`,
// `switchAdvance`, `switchRead`, `responsibilityMove`) and the two store RULES
// (`populationSet` is monotonic in the assignment revision, and a write that reaches a switch row's
// `final_revision` CLOSES it).
//
// WHY INTEGRATION. Every guarantee here is the REAL SQLite table plus the REAL store transaction: the
// composite PRIMARY KEY that makes a re-sent start an idempotent re-read, the CHECK constraints that
// keep the three closed sets closed, the single IMMEDIATE transaction that makes "close the switch rows
// this assignment satisfies" atomic with the write, and the same-transaction read of the applied
// assignment behind `responsibilityMove`. A mocked store would prove none of it.
//
// db.initDb() is never called — each case is a bare better-sqlite3 Database under
// os.tmpdir(), which is also what lets the schema case re-ensure the same file. No port, no child
// process, no clock (every timestamp is supplied), no sleep, no timer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { ensureHubRoleSchema } = require('../lib/migrations/hub-role');
const {
  createHubRoleStore, HUB_ROLE_OPS, SWITCH_ROLES, SWITCH_KINDS, SWITCH_PHASES,
} = require('../lib/storage/hub-role-store');
const { BUSINESS_STATUS } = require('../lib/population-contract');

const T0 = 1_700_000_000_000;

const POOL = 'pool-switch-1';
const ORCH = 'ctm-orch';
const OLD = 'ctm-old';
const TARGET = 'ctm-target';
const OTHER = 'ctm-other';

let dir = null;
const handles = [];

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-coordinator-switch-store-'));
});

test.after(() => {
  for (const db of handles.splice(0)) {
    try { db.close(); } catch { /* expected: a case may already have closed its own handle */ }
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fresh real core handle on its own file, plus the production store over it. */
function fixture(name) {
  const db = new Database(path.join(dir, name));
  handles.push(db);
  return { db, store: createHubRoleStore({ getCoreDb: () => db }) };
}

const refusalOf = (fn) => {
  try { fn(); } catch (error) { return error; }
  return null;
};

function assertCodedRefusal(fn, code, status, label) {
  const error = refusalOf(fn);
  assert.ok(error, `${label}: must be refused`);
  assert.equal(error.code, code, `${label}: code`);
  assert.equal(error.status, status, `${label}: status`);
  return error;
}

/** A well-formed start; every case overrides exactly the field it is about. */
function startArgs(over = {}) {
  return {
    switchId: 'switch-1',
    role: 'orchestrator',
    kind: 'switch',
    poolId: POOL,
    orchestratorId: ORCH,
    oldPrimaryId: OLD,
    targetId: TARGET,
    priorIds: [OLD],
    baseRevision: 0,
    finalRevision: null,
    at: T0,
    ...over,
  };
}

const populationAssignment = (over = {}) => ({
  poolId: POOL, authorityId: 'authority-1', revision: 1, coordinatorIds: [OLD, TARGET], ...over,
});

const switchRows = (db) => db.prepare('SELECT * FROM coordinator_switch ORDER BY switch_id, role').all();
const rowOf = (db, switchId, role) => db.prepare('SELECT * FROM coordinator_switch WHERE switch_id = ? AND role = ?').get(switchId, role);

// ===============================================================================================
// The ensure-only schema
// ===============================================================================================

test('a fresh handle gets the switch table and its active index, and a second ensure is a no-op', () => {
  const { db, store } = fixture('schema.db');
  // The DDL is ensure-only (no ladder step): the first op on the handle is what materializes it.
  assert.deepEqual(store.mutate('switchRead', {}), { rows: [] });
  const objects = () => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name IN ('coordinator_switch','coordinator_switch_active') ORDER BY type, name").all();
  const after = objects();
  assert.equal(after.length, 2, 'the table AND its index exist');
  const table = after.find((row) => row.type === 'table');
  assert.match(table.sql, /PRIMARY KEY\s*\(\s*switch_id\s*,\s*role\s*\)/i, 'the row key is (switch_id, role)');
  assert.match(table.sql, /CHECK\s*\(\s*role\s+IN\s*\(\s*'orchestrator'\s*,\s*'target'\s*,\s*'source'\s*\)\s*\)/i, 'the role set is a CHECK');
  assert.match(table.sql, /CHECK\s*\(\s*kind\s+IN\s*\(\s*'switch'\s*,\s*'takeover'\s*,\s*'initial'\s*,\s*'backup'\s*\)\s*\)/i, 'the kind set is a CHECK');
  assert.match(table.sql, /CHECK\s*\(\s*phase\s+IN\s*\([^)]*'preparing'[^)]*'cancelled'[^)]*\)\s*\)/i, 'the phase set is a CHECK');
  assert.ok(after.some((row) => row.type === 'index' && row.name === 'coordinator_switch_active'), 'the (role, phase) index exists');
  assert.deepEqual([...HUB_ROLE_OPS].sort(), [...store.ops].sort(), 'the declared ops are the enforced ops');

  // A second ensure over the SAME handle — and over a SECOND handle on the same file — changes
  // nothing: every statement is IF NOT EXISTS.
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  ensureHubRoleSchema({ getDb: () => db });
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before, 'a re-ensure issues no write');
  assert.deepEqual(objects(), after, 'a re-ensure changes no schema object');

  const second = new Database(path.join(dir, 'schema.db'));
  handles.push(second);
  ensureHubRoleSchema({ getDb: () => second });
  assert.equal(
    second.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'coordinator_switch'").get().n, 1,
    'a second handle on the same file re-ensures idempotently',
  );
});

// ===============================================================================================
// switchStart
// ===============================================================================================

test('switchStart inserts the row, replays an identical start, and never lets the same (switch, role) change identity', () => {
  const { db, store } = fixture('start.db');
  const created = store.mutate('switchStart', startArgs());
  assert.equal(created.replayed, false);
  assert.deepEqual(created.row, {
    switchId: 'switch-1', role: 'orchestrator', kind: 'switch', poolId: POOL, orchestratorId: ORCH,
    oldPrimaryId: OLD, targetId: TARGET, priorIds: [OLD], baseRevision: 0, finalRevision: null,
    phase: 'preparing', reason: '', details: {}, createdAt: T0, updatedAt: T0,
  });
  assert.equal(switchRows(db).length, 1);

  // The IDENTICAL start again is a retry: the stored row, replayed, and no second row.
  const replayed = store.mutate('switchStart', startArgs({ at: T0 + 50 }));
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.row, created.row, 'the persisted row is returned unchanged (the later `at` is not applied)');
  assert.equal(switchRows(db).length, 1);

  // …but the same key with a DIFFERENT identity is a coded conflict, never an overwrite of a running op.
  const conflicted = assertCodedRefusal(
    () => store.mutate('switchStart', startArgs({ targetId: OTHER })),
    'switch_identity_conflict', 409, 'same (switch, role), different target',
  );
  assert.equal(conflicted.switchId, 'switch-1');
  assert.equal(rowOf(db, 'switch-1', 'orchestrator').target_id, TARGET, 'the stored row is untouched');
});

test('at most one ACTIVE switch per role — orchestrator and target refuse a second id, source rows never conflict', () => {
  const { db, store } = fixture('in-progress.db');
  store.mutate('switchStart', startArgs({ switchId: 'switch-a' }));

  const orchestrator = assertCodedRefusal(
    () => store.mutate('switchStart', startArgs({ switchId: 'switch-b', at: T0 + 1 })),
    'switch_in_progress', 409, 'a second active orchestrator row',
  );
  assert.equal(orchestrator.switchId, 'switch-a', 'the refusal names the incumbent switch');
  assert.equal(orchestrator.orchestratorInstanceId, ORCH, '…and its orchestrator instance');

  store.mutate('switchStart', startArgs({ switchId: 'switch-a', role: 'target', finalRevision: 3, at: T0 + 2 }));
  const target = assertCodedRefusal(
    () => store.mutate('switchStart', startArgs({
      switchId: 'switch-b', role: 'target', finalRevision: 4, at: T0 + 3,
    })),
    'switch_in_progress', 409, 'a second active target row',
  );
  assert.equal(target.switchId, 'switch-a');
  assert.equal(target.orchestratorInstanceId, ORCH);

  // SOURCE is exempt on purpose: a superseded fence may coexist with the new one, and the newest
  // active row is simply the effective fence a reader resolves to.
  const first = store.mutate('switchStart', startArgs({ switchId: 'switch-a', role: 'source', finalRevision: 3, at: T0 + 4 }));
  const second = store.mutate('switchStart', startArgs({ switchId: 'switch-b', role: 'source', finalRevision: 4, at: T0 + 5 }));
  assert.equal(first.row.phase, 'fenced');
  assert.equal(second.row.phase, 'fenced');
  assert.equal(switchRows(db).filter((row) => row.role === 'source').length, 2, 'both source rows exist');
  assert.equal(store.mutate('switchRead', { role: 'source', active: true }).rows.length, 2);

  // A TERMINAL row never blocks the next start: 'done' and 'cancelled' are not "in progress".
  store.mutate('switchAdvance', {
    switchId: 'switch-a', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'cancelled', at: T0 + 6,
  });
  const next = store.mutate('switchStart', startArgs({ switchId: 'switch-c', at: T0 + 7 }));
  assert.equal(next.replayed, false, 'a cancelled orchestrator row does not block a new switch');
});

test('the start phase defaults per role and kind, and an explicit phase is honoured', () => {
  // Each case gets its OWN handle: an active orchestrator row legitimately blocks the next start
  // (the one-active-switch rule above), which would otherwise make this a test of that rule instead of the defaults.
  const phaseOf = (args) => {
    const db = new Database(':memory:');
    handles.push(db);
    return createHubRoleStore({ getCoreDb: () => db }).mutate('switchStart', startArgs(args)).row.phase;
  };

  assert.equal(phaseOf({ switchId: 's-orch', role: 'orchestrator', kind: 'switch' }), 'preparing');
  assert.equal(phaseOf({ switchId: 's-backup', role: 'orchestrator', kind: 'backup', baseRevision: 1 }), 'copying',
    'a backup op is CREATED in copying — its first step is the copy');
  assert.equal(phaseOf({ switchId: 's-takeover', role: 'orchestrator', kind: 'takeover' }), 'preparing');
  assert.equal(phaseOf({ switchId: 's-t', role: 'target', finalRevision: 2 }), 'preparing');
  assert.equal(phaseOf({ switchId: 's-src', role: 'source', finalRevision: 2 }), 'fenced');
  assert.equal(phaseOf({ switchId: 's-explicit', role: 'orchestrator', phase: 'ready' }), 'ready');
});

test('every malformed start field is refused on its ORIGINAL value, and nothing is written', () => {
  const { db, store } = fixture('start-invalid.db');
  const cases = [
    ['switchId', { switchId: '' }],
    ['switchId', { switchId: ' has space' }],
    ['switchId', { switchId: `${'s'.repeat(200)}x` }],
    ['switchId', { switchId: 42 }],
    ['role', { role: 'primary' }],
    ['role', { role: null }],
    ['kind', { kind: 'promote' }],
    ['kind', { kind: undefined }],
    ['poolId', { poolId: 'pool with space' }],
    ['orchestratorId', { orchestratorId: '' }],
    ['targetId', { targetId: '' }],
    ['oldPrimaryId', { oldPrimaryId: '' }],
    ['oldPrimaryId', { oldPrimaryId: ' ctm-old' }],
    ['priorIds', { priorIds: ['a', 'b', 'c'] }],
    ['priorIds', { priorIds: 'ctm-old' }],
    ['priorIds[0]', { priorIds: [''] }],
    ['baseRevision', { baseRevision: -1 }],
    ['baseRevision', { baseRevision: 1.5 }],
    ['baseRevision', { baseRevision: '0' }],
    ['finalRevision', { finalRevision: 0 }],
    ['finalRevision', { finalRevision: 2.5 }],
    ['phase', { phase: 'finished' }],
  ];
  for (const [field, over] of cases) {
    const error = assertCodedRefusal(
      () => store.mutate('switchStart', startArgs(over)),
      'switch_invalid', 400, `switchStart ${JSON.stringify(over)}`,
    );
    assert.equal(error.field, field, 'the refusal names the offending field');
  }
  assert.equal(switchRows(db).length, 0, 'a refused start wrote nothing');

  // The neighbours of each boundary are accepted: exactly 200 chars, an empty prior list, a null old
  // primary (the `initial` shape) and a null final revision (an orchestrator row).
  const accepted = store.mutate('switchStart', startArgs({
    switchId: 's'.repeat(200), priorIds: [], oldPrimaryId: null, finalRevision: null,
  }));
  assert.equal(accepted.row.switchId, 's'.repeat(200));
  assert.deepEqual(accepted.row.priorIds, []);
  assert.equal(accepted.row.oldPrimaryId, null);
  assert.equal(accepted.row.finalRevision, null);
});

// ===============================================================================================
// switchAdvance
// ===============================================================================================

test('an ORCHESTRATOR row walks its kind\'s legal path and refuses everything else', () => {
  const { store } = fixture('advance-switch.db');
  store.mutate('switchStart', startArgs({ switchId: 's', kind: 'switch' }));
  const step = (fromPhase, toPhase, at = T0) => store.mutate('switchAdvance', {
    switchId: 's', role: 'orchestrator', fromPhase, toPhase, at,
  });

  // The planned path: preparing → copying → ready → fenced → done.
  assert.equal(step('preparing', 'copying').row.phase, 'copying');
  assert.equal(step('copying', 'ready').row.phase, 'ready');
  // …including ready → copying, the one tick of hysteresis.
  assert.equal(step('ready', 'copying').row.phase, 'copying');
  assert.equal(step('copying', 'ready').row.phase, 'ready');
  assert.equal(step('ready', 'fenced').row.phase, 'fenced');
  assert.equal(step('fenced', 'done').row.phase, 'done');

  // Terminal rows move nowhere.
  assertCodedRefusal(() => step('done', 'fenced'), 'switch_transition_invalid', 409, 'done is terminal');

  // A kind-specific refusal: a planned SWITCH never jumps the pivot from preparing (that is the
  // takeover path), and an unknown destination is refused by the same rule.
  store.mutate('switchStart', startArgs({ switchId: 's2', kind: 'switch' }));
  const illegal = () => store.mutate('switchAdvance', {
    switchId: 's2', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'fenced',
  });
  assertCodedRefusal(illegal, 'switch_transition_invalid', 409, 'switch preparing → fenced');

  // The phase CAS: the stored phase must equal fromPhase, and the refusal names the stored phase.
  const casError = assertCodedRefusal(
    () => store.mutate('switchAdvance', { switchId: 's2', role: 'orchestrator', fromPhase: 'copying', toPhase: 'ready' }),
    'switch_phase_conflict', 409, 'stale fromPhase',
  );
  assert.equal(casError.phase, 'preparing');
  // An unknown row is a 404, never a silent create.
  assertCodedRefusal(
    () => store.mutate('switchAdvance', { switchId: 'nope', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'copying' }),
    'switch_not_found', 404, 'unknown switch',
  );
});

test('takeover, initial, backup and cancel follow their own kind rules', () => {
  const { store } = fixture('advance-kinds.db');
  const start = (switchId, kind, baseRevision = 0) => store.mutate('switchStart', startArgs({ switchId, kind, baseRevision }));
  const step = (switchId, fromPhase, toPhase) => store.mutate('switchAdvance', {
    switchId, role: 'orchestrator', fromPhase, toPhase, at: T0,
  });

  // takeover / initial: preparing → fenced → done. Copying and ready are NOT on this path.
  for (const kind of ['takeover', 'initial']) {
    start(`k-${kind}`, kind);
    assertCodedRefusal(() => step(`k-${kind}`, 'preparing', 'copying'), 'switch_transition_invalid', 409, `${kind} preparing → copying`);
    assertCodedRefusal(() => step(`k-${kind}`, 'preparing', 'cancelled'), 'switch_transition_invalid', 409, `${kind} preparing → cancelled`);
    assert.equal(step(`k-${kind}`, 'preparing', 'fenced').row.phase, 'fenced');
    assert.equal(step(`k-${kind}`, 'fenced', 'done').row.phase, 'done');
  }

  // backup: created in copying, and its only move is → done (it never fences, never cancels).
  start('k-backup', 'backup', 1);
  assert.equal(rowOf2(store, 'k-backup').phase, 'copying');
  assertCodedRefusal(() => step('k-backup', 'copying', 'ready'), 'switch_transition_invalid', 409, 'backup copying → ready');
  assert.equal(step('k-backup', 'copying', 'done').row.phase, 'done');

  // cancel: legal from preparing / copying / ready — and never after the pivot.
  for (const phase of ['preparing', 'copying', 'ready']) {
    const id = `c-${phase}`;
    store.mutate('switchStart', startArgs({ switchId: id, kind: 'switch' }));
    if (phase !== 'preparing') store.mutate('switchAdvance', { switchId: id, role: 'orchestrator', fromPhase: 'preparing', toPhase: 'copying' });
    if (phase === 'ready') store.mutate('switchAdvance', { switchId: id, role: 'orchestrator', fromPhase: 'copying', toPhase: 'ready' });
    assert.equal(step(id, phase, 'cancelled').row.phase, 'cancelled', `cancel from ${phase}`);
  }
  store.mutate('switchStart', startArgs({ switchId: 'c-fenced', kind: 'switch' }));
  store.mutate('switchAdvance', { switchId: 'c-fenced', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'copying' });
  store.mutate('switchAdvance', { switchId: 'c-fenced', role: 'orchestrator', fromPhase: 'copying', toPhase: 'ready' });
  store.mutate('switchAdvance', { switchId: 'c-fenced', role: 'orchestrator', fromPhase: 'ready', toPhase: 'fenced' });
  assertCodedRefusal(
    () => step('c-fenced', 'fenced', 'cancelled'), 'switch_transition_invalid', 409, 'cancel after the pivot',
  );
});

test('a TARGET claim and a SOURCE fence may only be CLOSED or CANCELLED', () => {
  const { store } = fixture('advance-target-source.db');
  store.mutate('switchStart', startArgs({ switchId: 'ts', role: 'target', finalRevision: 3 }));
  store.mutate('switchStart', startArgs({ switchId: 'ts', role: 'source', finalRevision: 3 }));

  for (const role of ['target', 'source']) {
    assertCodedRefusal(
      () => store.mutate('switchAdvance', { switchId: 'ts', role, fromPhase: 'preparing', toPhase: 'copying' }),
      role === 'target' ? 'switch_transition_invalid' : 'switch_phase_conflict',
      409, `${role} preparing → copying`,
    );
  }
  assert.equal(store.mutate('switchAdvance', { switchId: 'ts', role: 'target', fromPhase: 'preparing', toPhase: 'done', at: T0 + 1 }).row.phase, 'done');
  assert.equal(store.mutate('switchAdvance', { switchId: 'ts', role: 'source', fromPhase: 'fenced', toPhase: 'cancelled', at: T0 + 2 }).row.phase, 'cancelled');
  assertCodedRefusal(
    () => store.mutate('switchAdvance', { switchId: 'ts', role: 'source', fromPhase: 'fenced', toPhase: 'canceled' }),
    'switch_phase_conflict', 409, 'the cancelled fence already moved on',
  );
});

test('a same-phase call merges details only, and the details blob is capped at 64 KiB', () => {
  const { store } = fixture('advance-details.db');
  store.mutate('switchStart', startArgs({
    switchId: 'd', details: { phase: 'copying', remaining: 1200 },
  }));
  assert.deepEqual(rowOf2(store, 'd').details, { phase: 'copying', remaining: 1200 });

  // A progress SAMPLE: same phase, merged keys, updated_at moved — no transition invented.
  const sample = store.mutate('switchAdvance', {
    switchId: 'd', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'preparing',
    details: { remaining: 900, eta: '4m' }, at: T0 + 30,
  });
  assert.equal(sample.row.phase, 'preparing');
  assert.deepEqual(sample.row.details, { phase: 'copying', remaining: 900, eta: '4m' }, 'details are shallow-merged');
  assert.equal(sample.row.updatedAt, T0 + 30, 'the sample moves updated_at');
  assert.equal(sample.row.createdAt, T0, '…and never created_at');

  // The 64 KiB ceiling is on the SERIALISED blob: just under passes, just over is refused.
  const under = store.mutate('switchAdvance', {
    switchId: 'd', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'preparing',
    details: { blob: 'x'.repeat(60 * 1024) }, at: T0 + 31,
  });
  assert.equal(under.row.details.blob.length, 60 * 1024);
  const over = assertCodedRefusal(
    () => store.mutate('switchAdvance', {
      switchId: 'd', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'preparing',
      details: { blob: 'x'.repeat(70 * 1024) }, at: T0 + 32,
    }),
    'switch_invalid', 400, 'an oversized details blob',
  );
  assert.equal(over.field, 'details');
  assert.equal(rowOf2(store, 'd').details.blob.length, 60 * 1024, 'the refused merge changed nothing');
});

function rowOf2(store, switchId, role = 'orchestrator') {
  return store.mutate('switchRead', { switchId, role }).rows[0];
}

test('switchRead filters by any provided field and orders newest first', () => {
  const { store } = fixture('read.db');
  // A terminal orchestrator row first: it exercises the `active` filter without blocking the next
  // start (at most one ACTIVE orchestrator row is the rule under test elsewhere).
  store.mutate('switchStart', startArgs({ switchId: 'c', at: T0 }));
  store.mutate('switchAdvance', { switchId: 'c', role: 'orchestrator', fromPhase: 'preparing', toPhase: 'cancelled', at: T0 + 5 });
  store.mutate('switchStart', startArgs({ switchId: 'a', at: T0 + 10 }));
  store.mutate('switchStart', startArgs({ switchId: 'a', role: 'source', finalRevision: 2, at: T0 + 20 }));
  store.mutate('switchStart', startArgs({ switchId: 'b', role: 'source', finalRevision: 2, at: T0 + 30 }));
  store.mutate('switchAdvance', { switchId: 'b', role: 'source', fromPhase: 'fenced', toPhase: 'done', at: T0 + 40 });

  assert.equal(store.mutate('switchRead', {}).rows.length, 4, 'no filter reads every row');
  assert.deepEqual(store.mutate('switchRead', { switchId: 'a' }).rows.map((row) => row.role), ['source', 'orchestrator'],
    'newest first');
  assert.deepEqual(store.mutate('switchRead', { role: 'source', active: true }).rows.map((row) => row.switchId), ['a']);
  assert.deepEqual(store.mutate('switchRead', { active: true }).rows.map((row) => row.switchId), ['a', 'a'],
    'ordered by created_at DESC across every role');
  assert.deepEqual(store.mutate('switchRead', { switchId: 'nope' }), { rows: [] });
  assert.deepEqual([...SWITCH_ROLES].sort(), ['orchestrator', 'source', 'target']);
  assert.deepEqual([...SWITCH_KINDS].sort(), ['backup', 'initial', 'switch', 'takeover']);
  assert.deepEqual([...SWITCH_PHASES].sort(), ['cancelled', 'copying', 'done', 'fenced', 'preparing', 'ready']);
});

// ===============================================================================================
// The monotonic assignment write and the switch rows it closes
// ===============================================================================================

test('populationSet is monotonic — stale and sideways writes are refused, retries replay, higher revisions write', () => {
  const { db, store } = fixture('monotonic.db');
  assert.equal(store.mutate('populationSet', { expectedRevision: 0, assignment: populationAssignment({ revision: 3 }), at: T0 }).replayed, false);

  // IDENTICAL (same digest) → replay, whatever the caller's local token: the digest check comes first.
  for (const expectedRevision of [0, 1]) {
    const retry = store.mutate('populationSet', { expectedRevision, assignment: populationAssignment({ revision: 3 }), at: T0 + 1 });
    assert.equal(retry.replayed, true, `identical retry at expectedRevision ${expectedRevision}`);
    assert.equal(retry.population.revision, 1, '…and no local revision churn');
  }

  // LOWER assignment revision → stale, naming the revision the caller must catch up to.
  const stale = assertCodedRefusal(
    () => store.mutate('populationSet', { expectedRevision: 1, assignment: populationAssignment({ revision: 2, coordinatorIds: [OTHER, TARGET] }), at: T0 + 2 }),
    'population_assignment_stale', 409, 'a lower assignment revision',
  );
  assert.equal(stale.storedRevision, 3);

  // EQUAL assignment revision with a different digest → conflict (never a silent overwrite).
  const conflict = assertCodedRefusal(
    () => store.mutate('populationSet', { expectedRevision: 1, assignment: populationAssignment({ revision: 3, coordinatorIds: [OTHER, TARGET] }), at: T0 + 3 }),
    'population_assignment_conflict', 409, 'an equal revision with a different assignment',
  );
  assert.equal(conflict.storedRevision, 3);
  assert.equal(store.mutate('populationRead', {}).population.assignment.revision, 3, 'neither refusal wrote');

  // HIGHER revision → a real write, still under the unchanged LOCAL CAS.
  const casError = assertCodedRefusal(
    () => store.mutate('populationSet', { expectedRevision: 5, assignment: populationAssignment({ revision: 4, coordinatorIds: [TARGET, OLD] }), at: T0 + 4 }),
    'population_revision_conflict', 409, 'the local CAS still decides between two writers',
  );
  assert.equal(casError.currentRevision, 1);
  const written = store.mutate('populationSet', { expectedRevision: 1, assignment: populationAssignment({ revision: 4, coordinatorIds: [TARGET, OLD] }), at: T0 + 5 });
  assert.equal(written.replayed, false);
  assert.equal(written.population.revision, 2, 'the local CAS counter moved once');
  assert.deepEqual(written.population.assignment.coordinatorIds, [TARGET, OLD]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM population_assignment').get().n, 1, 'still the singleton');
});

test('the monotonic rule is SCOPED TO ONE POOL — a machine joining from another pool skips both checks', () => {
  const { db, store } = fixture('pool-scope.db');
  store.mutate('populationSet', { expectedRevision: 0, assignment: populationAssignment({ revision: 3 }), at: T0 });

  // SAME POOL, lower revision → stale. The scoping must not have weakened the rule it scopes.
  const stale = assertCodedRefusal(
    () => store.mutate('populationSet', { expectedRevision: 1, assignment: populationAssignment({ revision: 2, coordinatorIds: [OTHER, TARGET] }), at: T0 + 1 }),
    'population_assignment_stale', 409, 'same pool, lower revision',
  );
  assert.equal(stale.storedRevision, 3);

  // SAME POOL, equal revision, different digest → conflict.
  const conflict = assertCodedRefusal(
    () => store.mutate('populationSet', { expectedRevision: 1, assignment: populationAssignment({ revision: 3, coordinatorIds: [OTHER, TARGET] }), at: T0 + 2 }),
    'population_assignment_conflict', 409, 'same pool, equal revision, different assignment',
  );
  assert.equal(conflict.storedRevision, 3);
  assert.equal(store.mutate('populationRead', {}).population.assignment.revision, 3, 'neither refusal wrote');

  // DIFFERENT POOL at revision 1 — numerically far BEHIND the stored 3. The two numbers belong to
  // different histories, so neither check applies and the write falls through to the local CAS.
  const other = { poolId: 'pool-switch-2', authorityId: 'authority-2', revision: 1, coordinatorIds: [OTHER, TARGET] };
  const joined = store.mutate('populationSet', { expectedRevision: 1, assignment: populationAssignment(other), at: T0 + 3 });
  assert.equal(joined.replayed, false, 'a cross-pool join is a real write, not a replay');
  assert.equal(joined.population.revision, 2, 'the local CAS counter moved');
  assert.equal(joined.population.assignment.poolId, 'pool-switch-2');
  assert.equal(joined.population.assignment.revision, 1, "the other pool's revision is stored as given");
  assert.deepEqual(joined.population.assignment.coordinatorIds, [OTHER, TARGET]);

  // …and the local CAS STILL decides between two writers — that is what the skipped checks fall to.
  assertCodedRefusal(
    () => store.mutate('populationSet', { expectedRevision: 99, assignment: populationAssignment({ poolId: 'pool-switch-3', revision: 1 }), at: T0 + 4 }),
    'population_revision_conflict', 409, 'a cross-pool write still obeys the local CAS',
  );

  // An IDENTICAL cross-pool assignment still replays: the digest check precedes the scoping.
  const replay = store.mutate('populationSet', { expectedRevision: 2, assignment: populationAssignment(other), at: T0 + 5 });
  assert.equal(replay.replayed, true, 'an identical assignment replays even across pools');
  assert.equal(replay.population.revision, 2, '…with no local revision churn');
  assert.equal(db.prepare('SELECT count(*) AS n FROM population_assignment').get().n, 1, 'still the singleton');
});

test('a write at or above a switch row\'s final_revision closes it; a higher final_revision stays active', () => {
  const { db, store } = fixture('closing.db');
  store.mutate('switchStart', startArgs({ switchId: 's1', at: T0 }));
  store.mutate('switchStart', startArgs({ switchId: 's1', role: 'target', finalRevision: 2, at: T0 + 1 }));
  store.mutate('switchStart', startArgs({ switchId: 's1', role: 'source', finalRevision: 2, at: T0 + 2 }));
  // A LATER switch's fence on the same machine: a source row never conflicts, and its higher
  // final_revision must survive a write that only reaches 2.
  store.mutate('switchStart', startArgs({ switchId: 's2', role: 'source', finalRevision: 5, at: T0 + 3 }));

  // A write BELOW every final_revision closes nothing.
  store.mutate('populationSet', { expectedRevision: 0, assignment: populationAssignment({ revision: 1 }), at: T0 + 4 });
  assert.deepEqual(
    switchRows(db).map((row) => `${row.switch_id}/${row.role}:${row.phase}`),
    ['s1/orchestrator:preparing', 's1/source:fenced', 's1/target:preparing', 's2/source:fenced'],
    'nothing closed at revision 1',
  );

  // The write that reaches final_revision 2 closes BOTH s1 rows — in the same transaction — and
  // never touches s2 (final 5) or the orchestrator row.
  store.mutate('populationSet', { expectedRevision: 1, assignment: populationAssignment({ revision: 2, coordinatorIds: [TARGET, OLD] }), at: T0 + 5 });
  assert.equal(rowOf(db, 's1', 'target').phase, 'done');
  assert.equal(rowOf(db, 's1', 'target').updated_at, T0 + 5, 'the closing write stamps updated_at');
  assert.equal(rowOf(db, 's1', 'source').phase, 'done');
  assert.equal(rowOf(db, 's2', 'source').phase, 'fenced', 'a higher final_revision stays active');
  assert.equal(rowOf(db, 's1', 'orchestrator').phase, 'preparing', 'an orchestrator row is never closed by an assignment');
  assert.deepEqual(
    store.mutate('switchRead', { active: true }).rows.map((row) => `${row.switchId}/${row.role}`),
    ['s2/source', 's1/orchestrator'],
  );

  // The closing write is ATOMIC with the assignment: the assignment is stored at the revision that
  // closed the rows, and a later, lower write is refused before it can reopen anything.
  assert.equal(store.mutate('populationRead', {}).population.assignment.revision, 2);
  assertCodedRefusal(
    () => store.mutate('populationSet', { expectedRevision: 2, assignment: populationAssignment({ revision: 1 }), at: T0 + 6 }),
    'population_assignment_stale', 409, 'a stale write after the close',
  );
  assert.equal(rowOf(db, 's1', 'target').phase, 'done');
});

// ===============================================================================================
// responsibilityMove
// ===============================================================================================

test('responsibilityMove follows the APPLIED primary, bypasses stickiness, and is idempotent', () => {
  const { store } = fixture('responsibility-move.db');

  // (a) With no assignment at all there is no primary to follow: refused with the facts.
  const none = assertCodedRefusal(
    () => store.mutate('responsibilityMove', { name: 'memory-home', assigneeInstanceId: OLD, assignmentRevision: 1, at: T0 }),
    'responsibility_move_refused', 409, 'no assignment',
  );
  assert.equal(none.appliedPrimary, '');
  assert.equal(none.heldRevision, 0);
  assert.equal(store.mutate('responsibilityRead', { name: 'memory-home' }).responsibility, null, 'nothing was written');

  store.mutate('populationSet', { expectedRevision: 0, assignment: populationAssignment({ revision: 4, coordinatorIds: [OLD, TARGET] }), at: T0 });

  // (b) A non-primary assignee is refused, naming the applied primary.
  const notPrimary = assertCodedRefusal(
    () => store.mutate('responsibilityMove', { name: 'memory-home', assigneeInstanceId: TARGET, assignmentRevision: 4, at: T0 + 1 }),
    'responsibility_move_refused', 409, 'not the applied primary',
  );
  assert.equal(notPrimary.appliedPrimary, OLD);
  assert.equal(notPrimary.heldRevision, 4);

  // (c) A request that claims a revision AHEAD of the applied one is refused too.
  const ahead = assertCodedRefusal(
    () => store.mutate('responsibilityMove', { name: 'memory-home', assigneeInstanceId: OLD, assignmentRevision: 5, at: T0 + 2 }),
    'responsibility_move_refused', 409, 'assignmentRevision above the applied one',
  );
  assert.equal(ahead.heldRevision, 4);

  // (d) The applied primary wins even while the STICKY memory-home names another machine — this is
  // exactly the op that bypasses the sticky rule (a plain PUT still refuses, asserted below).
  const moved = store.mutate('responsibilityMove', { name: 'memory-home', assigneeInstanceId: OLD, assignmentRevision: 4, at: T0 + 3 });
  assert.equal(moved.responsibility.assigneeInstanceId, OLD);
  assert.equal(moved.responsibility.revision, 1, 'a first move inserts at revision 1');
  assert.equal(moved.responsibility.updatedAt, T0 + 3);

  // (e) The same move again is idempotent — no revision churn.
  const again = store.mutate('responsibilityMove', { name: 'memory-home', assigneeInstanceId: OLD, assignmentRevision: 4, at: T0 + 4 });
  assert.deepEqual(again.responsibility, moved.responsibility, 'a re-run of the converged step changes nothing');

  // (f) A LOWER assignmentRevision than the applied one is allowed (the caller may be behind).
  const behind = store.mutate('responsibilityMove', { name: 'fleet-updates', assigneeInstanceId: OLD, assignmentRevision: 1, at: T0 + 5 });
  assert.equal(behind.responsibility.assigneeInstanceId, OLD);
  assert.equal(behind.responsibility.revision, 1);

  // (g) The STICKY refusal on the plain set path is UNCHANGED: a different memory home still throws.
  assertCodedRefusal(
    () => store.mutate('responsibilitySet', { name: 'memory-home', assigneeInstanceId: TARGET, expectedRevision: 1, at: T0 + 6 }),
    'migration_required', 409, 'a plain PUT to a different memory home',
  );
  assert.equal(store.mutate('responsibilityRead', { name: 'memory-home' }).responsibility.assigneeInstanceId, OLD);

  // (h) The unknown responsibility is the same refusal as the sibling op, and the assignee is
  // validated on its ORIGINAL value.
  assertCodedRefusal(
    () => store.mutate('responsibilityMove', { name: 'invented', assigneeInstanceId: OLD, assignmentRevision: 4, at: T0 + 7 }),
    'role_invalid', 400, 'unknown responsibility',
  );
  assertCodedRefusal(
    () => store.mutate('responsibilityMove', { name: 'fleet-updates', assigneeInstanceId: ' ctm-old', assignmentRevision: 4, at: T0 + 8 }),
    'role_invalid', 400, 'a padded assignee',
  );
  assertCodedRefusal(
    () => store.mutate('responsibilityMove', { name: 'fleet-updates', assigneeInstanceId: OLD, assignmentRevision: -1, at: T0 + 9 }),
    'role_invalid', 400, 'a negative assignmentRevision',
  );
});

test('the new business codes carry their HTTP status through the shared contract map', () => {
  assert.equal(BUSINESS_STATUS.population_moved, 409);
  assert.equal(BUSINESS_STATUS.population_assignment_newer, 409);
  assert.equal(BUSINESS_STATUS.population_assignment_stale, 409);
  assert.equal(BUSINESS_STATUS.population_assignment_conflict, 409);
  const { statusForCode } = require('../lib/population-contract');
  for (const code of ['population_moved', 'population_assignment_newer', 'population_assignment_stale', 'population_assignment_conflict']) {
    assert.equal(statusForCode(code), 409, code);
  }
});
