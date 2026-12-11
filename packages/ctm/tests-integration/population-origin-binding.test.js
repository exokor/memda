'use strict';

// The durable POPULATION ORIGIN BINDING —
// the ensure-only CORE table, the two
// closed owner-store ops (`originRead` / `originBind`) and the constant-size async wrapper in front of
// them.
//
// WHY INTEGRATION. The whole guarantee is the REAL SQLite table: a composite primary key that makes
// the exact same pair an idempotent RETRY, and UNIQUE(pool_id, domain, origin_instance_id) that makes
// "two sources claim one origin" impossible even for a writer that raced the store's own pre-check. A
// mocked store would prove neither, so every case here drives the real store over a real handle (the
// only stubs are the two ERROR paths: a missing owner surface, and the raw driver constraint itself).
//
// db.initDb() is never called — each handle is a bare better-sqlite3 Database under
// os.tmpdir(), which is also what lets the retry case CLOSE and REOPEN the same file. No port, no
// child process, no clock, no sleep, no timer; every verdict is on stored rows, never elapsed time.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { createHubRoleStore, HUB_ROLE_OPS, BINDING_DOMAINS } = require('../lib/storage/hub-role-store');
const { readOrigin, bindOrigin } = require('../lib/population-origin-binding');

const POOL = 'pool-origin-1';
const DOMAIN = 'brain';
const SOURCE = 'ctm-box-a';
const ORIGIN = 'brain-origin-a';

let dir = null;
const handles = [];

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-population-origin-binding-'));
});

test.after(() => {
  for (const db of handles.splice(0)) {
    try { db.close(); } catch { /* expected: a case may already have closed its own handle */ }
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** One raw handle on an exact path — the retry case owns its own file so it can close and reopen it. */
function openCoreHandle(file) {
  const db = new Database(file);
  handles.push(db);
  return db;
}

/** A real core handle for one case (a bare Database under os.tmpdir — never db.initDb()). */
function openCore(name) {
  return openCoreHandle(path.join(dir, name));
}

/** The production store over a handle, plus the one closed owner action the wrapper dials. */
function fixture(name) {
  const db = openCore(name);
  const store = createHubRoleStore({ getCoreDb: () => db });
  return { db, store, dbModule: { hubRoleStoreMutate: (op, args) => store.mutate(op, args) } };
}

function bindingCount(db) {
  return db.prepare('SELECT count(*) AS c FROM population_origin_bindings').get().c;
}

function indexColumns(db, indexName) {
  return db.prepare(`PRAGMA index_info('${indexName}')`).all().map((row) => String(row.name)).join(',');
}

/** The coded refusal a synchronous call raised, or null when it resolved — an unrefused call is a bug. */
function refusalOf(fn) {
  try { fn(); } catch (err) { return err; }
  return null;
}

function assertCodedRefusal(fn, code, status, label) {
  const error = refusalOf(fn);
  assert.ok(error, `${label}: must be refused`);
  assert.equal(error.code, code, `${label}: code`);
  assert.equal(error.status, status, `${label}: status`);
  return error;
}

test('the ensure-only migration creates the binding table with BOTH real uniqueness sides', () => {
  const { db, store } = fixture('schema.db');
  // The DDL runs on first use (ensure-only, no ladder step): this write is what materializes it.
  const created = store.mutate('originBind', {
    poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN,
  });
  assert.deepEqual(created.binding, {
    poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN,
  });

  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'population_origin_bindings'").get().sql;
  assert.match(ddl, /CHECK\s*\(\s*domain\s+IN\s*\(\s*'brain'\s*,\s*'conversation'\s*\)\s*\)/i,
    'the domain set is a CHECK, not prose');

  const uniqueSides = db.prepare("PRAGMA index_list('population_origin_bindings')").all()
    .filter((row) => Number(row.unique) === 1)
    .map((row) => indexColumns(db, row.name));
  assert.ok(uniqueSides.includes('pool_id,domain,source_instance_id'), `composite primary key: ${uniqueSides.join(' | ')}`);
  assert.ok(uniqueSides.includes('pool_id,domain,origin_instance_id'), `origin side is UNIQUE: ${uniqueSides.join(' | ')}`);
  assert.deepEqual([...BINDING_DOMAINS], ['brain', 'conversation'], 'the closed domain set');
});

test('the exact same pair is an idempotent retry, across a close and reopen of the same file', () => {
  const file = path.join(dir, 'reopen.db');
  const first = openCoreHandle(file);
  const firstStore = createHubRoleStore({ getCoreDb: () => first });
  const inserted = firstStore.mutate('originBind', {
    poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN,
  });
  assert.equal(inserted.replayed, false, 'the first claim inserts');
  assert.equal(bindingCount(first), 1);
  first.close();

  // The durable row outlives the handle: a later read re-claims the SAME pair and writes nothing.
  const second = openCoreHandle(file);
  const secondStore = createHubRoleStore({ getCoreDb: () => second });
  const replayed = secondStore.mutate('originBind', {
    poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN,
  });
  assert.equal(replayed.replayed, true, 'the same pair is a retry, not a second row');
  assert.deepEqual(replayed.binding, inserted.binding);
  assert.equal(bindingCount(second), 1, 'still exactly one row');
  assert.deepEqual(
    secondStore.mutate('originRead', { poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE }).binding,
    inserted.binding,
  );
});

test('either half changing is a coded 409 — never an overwrite and never a second row', () => {
  const { db, store } = fixture('conflict.db');
  const bind = (args) => store.mutate('originBind', { poolId: POOL, domain: DOMAIN, ...args });
  bind({ sourceInstanceId: SOURCE, originInstanceId: ORIGIN });

  // (a) the same source claiming a DIFFERENT origin.
  const otherOrigin = assertCodedRefusal(
    () => bind({ sourceInstanceId: SOURCE, originInstanceId: 'brain-origin-b' }),
    'population_origin_binding_conflict', 409, 'same source, different origin',
  );
  assert.equal(otherOrigin.originInstanceId, ORIGIN, 'the refusal names the origin already held');

  // (b) a DIFFERENT source claiming an origin that is already bound (the clone case).
  const clone = assertCodedRefusal(
    () => bind({ sourceInstanceId: 'ctm-box-clone', originInstanceId: ORIGIN }),
    'population_origin_binding_conflict', 409, 'different source, same origin',
  );
  assert.equal(clone.sourceInstanceId, SOURCE, 'the refusal names the source that owns the origin');

  assert.equal(bindingCount(db), 1, 'neither refusal wrote anything');
  assert.deepEqual(
    store.mutate('originRead', { poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE }).binding,
    { poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN },
  );
  assert.equal(
    store.mutate('originRead', { poolId: POOL, domain: DOMAIN, sourceInstanceId: 'ctm-box-clone' }).binding,
    null,
  );
});

test('the REAL UNIQUE constraint is the backstop, not the store pre-check', () => {
  const { db, store } = fixture('unique.db');
  store.mutate('originBind', { poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN });
  const insert = db.prepare(`INSERT INTO population_origin_bindings
      (pool_id, domain, source_instance_id, origin_instance_id) VALUES (?, ?, ?, ?)`);
  // A writer that reached the table without the store's pre-checks (the concurrent-clone race) is
  // stopped by the index itself — this is what "atomic uniqueness" means here.
  assert.throws(
    () => insert.run(POOL, DOMAIN, 'ctm-box-race', ORIGIN),
    /UNIQUE constraint failed/i,
    'a second row for the same (pool, domain, origin) is refused by SQLite',
  );
  assert.throws(
    () => insert.run(POOL, DOMAIN, SOURCE, 'brain-origin-race'),
    /UNIQUE constraint failed/i,
    'a second row for the same (pool, domain, source) is refused by SQLite',
  );
  assert.equal(bindingCount(db), 1);
});

test('domains and pools are independent namespaces — the same source binds once in each', () => {
  const { store } = fixture('namespaces.db');
  const bind = (args) => store.mutate('originBind', args);
  const read = (args) => store.mutate('originRead', args).binding;
  // conversation: the origin IS its source CTM identity (the domain's own namespace rule) …
  bind({ poolId: POOL, domain: 'conversation', sourceInstanceId: SOURCE, originInstanceId: SOURCE });
  // … while brain keeps the OPAQUE native home id — a DIFFERENT identity, never forced to equal the
  // source and never compared with it.
  bind({ poolId: POOL, domain: 'brain', sourceInstanceId: SOURCE, originInstanceId: ORIGIN });
  bind({ poolId: 'pool-origin-2', domain: 'brain', sourceInstanceId: SOURCE, originInstanceId: ORIGIN });

  assert.equal(read({ poolId: POOL, domain: 'brain', sourceInstanceId: SOURCE }).domain, 'brain');
  assert.equal(read({ poolId: POOL, domain: 'conversation', sourceInstanceId: SOURCE }).domain, 'conversation');
  assert.equal(read({ poolId: POOL, domain: 'conversation', sourceInstanceId: SOURCE }).originInstanceId, SOURCE,
    'a conversation origin is the source CTM identity, never a second identity');
  assert.equal(read({ poolId: 'pool-origin-2', domain: 'brain', sourceInstanceId: SOURCE }).poolId, 'pool-origin-2');
  assert.equal(read({ poolId: 'pool-origin-2', domain: 'conversation', sourceInstanceId: SOURCE }), null);
});

test('a CONVERSATION origin must BE the source CTM identity: malformed and foreign origins are refused before any write', async () => {
  const { db, store, dbModule } = fixture('conversation-namespace.db');
  const conversation = (args) => store.mutate('originBind', { poolId: POOL, domain: 'conversation', ...args });
  const totalChanges = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = totalChanges();

  // (a) MALFORMED on its ORIGINAL value: a spaced, padded, over-long or non-string CTM id. The native
  // (brain) rule's internal spaces are NOT legal here — the two namespaces never cross.
  for (const origin of ['', ' ctm-box-a', 'ctm-box-a ', 'ctm box a', 'brain home with spaces', `${'c'.repeat(160)}x`, 42, null]) {
    const error = assertCodedRefusal(
      () => conversation({ sourceInstanceId: SOURCE, originInstanceId: origin }),
      'population_origin_invalid', 400, `conversation malformed origin ${JSON.stringify(origin)}`,
    );
    assert.equal(error.field, 'originInstanceId', JSON.stringify(origin));
  }

  // (b) WELL-FORMED but FOREIGN: in this domain the origin is not a second identity, so a different
  // CTM id is the named conflict — refused BEFORE any INSERT/UPDATE.
  const foreign = assertCodedRefusal(
    () => conversation({ sourceInstanceId: SOURCE, originInstanceId: 'ctm-box-b' }),
    'population_origin_binding_conflict', 409, 'conversation foreign origin',
  );
  assert.equal(foreign.originInstanceId, 'ctm-box-b');
  assert.equal(bindingCount(db), 0, 'nothing refused reached the table');
  assert.equal(totalChanges(), before, 'a refused conversation bind burns no total_changes() unit');

  // (c) The identity rule: the strict CTM id that IS the source binds, and its retry is idempotent.
  const first = conversation({ sourceInstanceId: SOURCE, originInstanceId: SOURCE });
  assert.equal(first.replayed, false);
  assert.deepEqual(first.binding, { poolId: POOL, domain: 'conversation', sourceInstanceId: SOURCE, originInstanceId: SOURCE });
  assert.equal(bindingCount(db), 1);
  assert.equal(conversation({ sourceInstanceId: SOURCE, originInstanceId: SOURCE }).replayed, true);
  assert.equal(bindingCount(db), 1);

  // (d) The BRAIN domain is untouched: an opaque origin with internal spaces, distinct from the source.
  const brain = store.mutate('originBind', {
    poolId: POOL, domain: 'brain', sourceInstanceId: SOURCE, originInstanceId: 'brain home with spaces',
  });
  assert.equal(brain.binding.originInstanceId, 'brain home with spaces');
  assert.equal(
    store.mutate('originRead', { poolId: POOL, domain: 'brain', sourceInstanceId: SOURCE }).binding.originInstanceId,
    'brain home with spaces',
  );
  assert.equal(bindingCount(db), 2);

  // (e) The async wrapper round-trips the same rule through the ONE closed owner action.
  const wrapped = await bindOrigin({
    db: dbModule, poolId: POOL, domain: 'conversation', sourceInstanceId: 'ctm-box-c', originInstanceId: 'ctm-box-c',
  });
  assert.equal(wrapped.replayed, false);
  await assert.rejects(
    bindOrigin({ db: dbModule, poolId: POOL, domain: 'conversation', sourceInstanceId: 'ctm-box-c', originInstanceId: 'ctm-box-d' }),
    (err) => err.code === 'population_origin_binding_conflict' && err.status === 409,
  );
  assert.equal(bindingCount(db), 3);
});

test('an earlier BAD conversation row is never trusted and never silently overwritten', () => {
  const { db, store } = fixture('bad-stored.db');
  // Materialize the ensure-only schema first (the DDL runs on the first op), then plant the row an
  // earlier build could have written: a conversation origin holding a NATIVE home id.
  assert.equal(
    store.mutate('originRead', { poolId: POOL, domain: 'brain', sourceInstanceId: SOURCE }).binding,
    null,
  );
  db.prepare(`INSERT INTO population_origin_bindings
      (pool_id, domain, source_instance_id, origin_instance_id) VALUES (?, 'conversation', ?, ?)`)
    .run(POOL, SOURCE, 'brain home with spaces');
  const stored = db.prepare('SELECT * FROM population_origin_bindings').all();
  assert.equal(stored.length, 1);

  // (a) The READ refuses the bad row with the named conflict — it is never handed back as a binding …
  const read = assertCodedRefusal(
    () => store.mutate('originRead', { poolId: POOL, domain: 'conversation', sourceInstanceId: SOURCE }),
    'population_origin_binding_conflict', 409, 'bad stored conversation row',
  );
  assert.equal(read.originInstanceId, 'brain home with spaces');
  // … and the refusal neither rewrites nor deletes it.
  assert.deepEqual(db.prepare('SELECT * FROM population_origin_bindings').all(), stored);

  // (b) A bind for the SAME source with the CORRECT origin is the same named conflict: the earlier
  // binding is never silently overwritten by a later, different claim.
  assertCodedRefusal(
    () => store.mutate('originBind', { poolId: POOL, domain: 'conversation', sourceInstanceId: SOURCE, originInstanceId: SOURCE }),
    'population_origin_binding_conflict', 409, 'bind over a bad stored row',
  );
  assert.deepEqual(db.prepare('SELECT * FROM population_origin_bindings').all(), stored, 'no rewrite and no delete');

  // (c) A BRAIN row is unaffected: its origin is opaque and legitimately differs from the source.
  const brain = store.mutate('originBind', {
    poolId: POOL, domain: 'brain', sourceInstanceId: SOURCE, originInstanceId: 'brain home with spaces',
  });
  assert.equal(brain.binding.originInstanceId, 'brain home with spaces');
  assert.equal(
    store.mutate('originRead', { poolId: POOL, domain: 'brain', sourceInstanceId: SOURCE }).binding.originInstanceId,
    'brain home with spaces',
  );
});

test('an unknown (pool, domain, source) reads as null — an unbound source is a valid state', () => {
  const { store } = fixture('unbound.db');
  assert.equal(
    store.mutate('originRead', { poolId: POOL, domain: DOMAIN, sourceInstanceId: 'never-bound' }).binding,
    null,
  );
});

test('every malformed field is refused on its ORIGINAL value, and nothing is written', () => {
  const { db, store } = fixture('malformed.db');
  const base = { poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN };
  const bad = [
    ['poolId', { ...base, poolId: '' }],
    ['poolId', { ...base, poolId: ' pool ' }],
    ['poolId', { ...base, poolId: `${'p'.repeat(160)}x` }],
    ['poolId', { ...base, poolId: 42 }],
    ['domain', { ...base, domain: 'bogus' }],
    ['domain', { ...base, domain: 'Brain' }],
    ['domain', { ...base, domain: null }],
    ['sourceInstanceId', { ...base, sourceInstanceId: '' }],
    ['sourceInstanceId', { ...base, sourceInstanceId: 'ctm box' }],
    ['sourceInstanceId', { ...base, sourceInstanceId: null }],
    ['originInstanceId', { ...base, originInstanceId: '' }],
    ['originInstanceId', { ...base, originInstanceId: ' brain-origin-a' }],
    ['originInstanceId', { ...base, originInstanceId: 'brain-origin-a ' }],
    ['originInstanceId', { ...base, originInstanceId: `${'o'.repeat(160)}x` }],
    ['originInstanceId', { ...base, originInstanceId: 42 }],
  ];
  for (const [field, args] of bad) {
    const error = assertCodedRefusal(
      () => store.mutate('originBind', args),
      'population_origin_invalid', 400, `originBind ${JSON.stringify(args)}`,
    );
    assert.equal(error.field, field, 'the refusal names the offending field');
  }
  // The read path validates the same ORIGINAL values, and never normalizes a padded id into a hit.
  for (const args of [
    { poolId: ' pool ', domain: DOMAIN, sourceInstanceId: SOURCE },
    { poolId: POOL, domain: 'bogus', sourceInstanceId: SOURCE },
    { poolId: POOL, domain: DOMAIN, sourceInstanceId: '' },
  ]) {
    assertCodedRefusal(
      () => store.mutate('originRead', args),
      'population_origin_invalid', 400, `originRead ${JSON.stringify(args)}`,
    );
  }
  assert.equal(bindingCount(db), 0, 'a refused call wrote nothing');

  // The neighbour of each boundary is accepted: exactly 160 chars, and an origin with INNER spaces.
  const long = store.mutate('originBind', {
    ...base, poolId: 'p'.repeat(160), originInstanceId: 'brain origin with spaces',
  });
  assert.equal(long.binding.poolId, 'p'.repeat(160));
  assert.equal(long.binding.originInstanceId, 'brain origin with spaces');
});

test('the wrapper delegates ONLY to the one closed owner action, in the store vocabulary', async () => {
  const calls = [];
  const owner = {
    hubRoleStoreMutate: (op, args) => {
      calls.push([op, args]);
      return op === 'originBind'
        ? {
          binding: {
            poolId: args.poolId, domain: args.domain,
            sourceInstanceId: args.sourceInstanceId, originInstanceId: args.originInstanceId,
          },
          replayed: false,
        }
        : { binding: null };
    },
  };
  const read = await readOrigin({ db: owner, poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE });
  assert.deepEqual(read, { binding: null });
  const bound = await bindOrigin({ db: owner, poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN });
  assert.equal(bound.replayed, false);
  assert.deepEqual(calls, [
    ['originRead', { poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE }],
    ['originBind', { poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN }],
  ], 'exactly one owner call per wrapper call, carrying exactly the caller-supplied fields');
  assert.ok(HUB_ROLE_OPS.includes('originRead') && HUB_ROLE_OPS.includes('originBind'));
});

test('a missing owner surface is the NAMED 503 — never a permissive {binding: null}', async () => {
  for (const badOwner of [undefined, null, {}, { hubRoleStoreMutate: 'not-a-function' }]) {
    for (const [label, call] of [
      ['readOrigin', () => readOrigin({ db: badOwner, poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE })],
      ['bindOrigin', () => bindOrigin({
        db: badOwner, poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN,
      })],
    ]) {
      await assert.rejects(
        call(),
        (err) => err.code === 'POPULATION_ORIGIN_OWNER_UNAVAILABLE' && err.status === 503,
        `${label} over ${JSON.stringify(badOwner)} must refuse with the named 503`,
      );
    }
  }
});

test('the wrapper round-trips the real store, and every answer stays constant-size', async () => {
  const { db, dbModule } = fixture('wrapper.db');
  const first = await bindOrigin({
    db: dbModule, poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN,
  });
  assert.equal(first.replayed, false);
  assert.deepEqual(Object.keys(first).sort(), ['binding', 'replayed']);
  assert.deepEqual(Object.keys(first.binding).sort(), ['domain', 'originInstanceId', 'poolId', 'sourceInstanceId']);
  const again = await bindOrigin({
    db: dbModule, poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: ORIGIN,
  });
  assert.equal(again.replayed, true);
  const read = await readOrigin({ db: dbModule, poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE });
  assert.deepEqual(read.binding, first.binding);
  assert.equal(bindingCount(db), 1);

  // The wrapper's refusal is the store's own coded refusal, unrewritten.
  await assert.rejects(
    bindOrigin({
      db: dbModule, poolId: POOL, domain: DOMAIN, sourceInstanceId: SOURCE, originInstanceId: 'brain-origin-other',
    }),
    (err) => err.code === 'population_origin_binding_conflict' && err.status === 409,
  );
  await assert.rejects(
    readOrigin({ db: dbModule, poolId: POOL, domain: 'bogus', sourceInstanceId: SOURCE }),
    (err) => err.code === 'population_origin_invalid' && err.status === 400,
  );
});

test('the existing role / current-operation / configuration ops and the closed vocabulary are unchanged', () => {
  const { store } = fixture('untouched.db');
  assert.deepEqual(Object.keys(store.mutate('read', {})).sort(), ['operation', 'responsibilities', 'role']);
  assert.equal(store.mutate('read', {}).role, null, 'a fresh handle has no role row');
  assert.equal(store.mutate('preflight', {}).role, null);
  assert.equal(store.mutate('operation', { requestId: 'r1' }).operation, null);
  assert.equal(store.mutate('populationRead', {}).population, null);
  assert.deepEqual([...store.ops].sort(), [
    'advance', 'aliasDrop', 'aliasList', 'aliasRecord', 'commit', 'lineageSelfPrior', 'operation',
    'originBind', 'originRead', 'populationRead', 'populationSet',
    'preflight', 'read', 'responsibilityMove', 'responsibilityRead', 'responsibilitySet',
    'successorRekey', 'switchAdvance', 'switchRead', 'switchStart',
  ], 'the closed vocabulary is exactly these 20 ops, grouped by the change that added them: populationRead/populationSet, originRead/originBind, responsibilityMove/switchStart/switchAdvance/switchRead, and aliasRecord/aliasList/aliasDrop/lineageSelfPrior/successorRekey for the machine-identity continuity work');
});

// ------------------------------------------------------------------------------------------------
// ABSENT is not CORRUPT on the population singleton. `populationRead`
// answers `{population: null}` only when there is NO row; a row that EXISTS but cannot be read into a
// valid view is the coded refusal — never flattened into the same `null`, which a permissive legacy
// path (and the configuration facade's `known` flag) would read as an owner-declared absence.

test('an UNREADABLE stored population row is the coded 409, never a silent "no assignment"', () => {
  const { db, store } = fixture('population-corrupt.db');
  const rawRow = () => db.prepare('SELECT * FROM population_assignment WHERE id = 1').get() || null;
  const assignment = {
    poolId: POOL, authorityId: 'authority-1', revision: 3, coordinatorIds: ['ctm-box-a', 'ctm-box-b'],
  };
  // An EXPLICIT repair the store itself never performs: write the valid row back (or delete it) with
  // raw SQL, so each table row below isolates exactly ONE unreadable shape.
  const repair = () => db.prepare(`UPDATE population_assignment
      SET revision = 1, pool_id = ?, authority_id = ?, authority_revision = ?, coordinator_ids_json = ?, updated_at = 1
      WHERE id = 1`)
    .run(POOL, assignment.authorityId, assignment.revision, JSON.stringify(assignment.coordinatorIds))
    .changes;

  // (a) ABSENT is the legitimate unconfigured state and stays exactly `{population: null}`.
  assert.deepEqual(store.mutate('populationRead', {}), { population: null });
  assert.equal(rawRow(), null);

  // (b) A VALID row publishes its view, and the exact same assignment is an idempotent retry.
  assert.equal(store.mutate('populationSet', { expectedRevision: 0, assignment, at: 1 }).replayed, false);
  const valid = store.mutate('populationRead', {});
  assert.equal(valid.population.revision, 1);
  assert.deepEqual(valid.population.assignment, assignment);
  assert.equal(store.mutate('populationSet', { expectedRevision: 0, assignment, at: 2 }).replayed, true);

  // (c) Every way a PRESENT row can be unreadable, table-driven over the real stored columns.
  const cases = [
    ['coordinator ids that are not JSON at all', 'coordinator_ids_json', 'not json'],
    ['coordinator ids that are not an array', 'coordinator_ids_json', '{"poolId":"pool-origin-1"}'],
    ['an empty coordinator list', 'coordinator_ids_json', '[]'],
    ['duplicate coordinators', 'coordinator_ids_json', '["ctm-box-a","ctm-box-a"]'],
    ['more coordinators than the fixed bound', 'coordinator_ids_json', '["ctm-box-a","ctm-box-b","ctm-box-c"]'],
    ['a non-positive authority revision', 'authority_revision', 0],
    ['a local revision below one', 'revision', 0],
  ];
  for (const [label, column, value] of cases) {
    assert.equal(repair(), 1, `${label}: the valid row is restored before the case`);
    assert.deepEqual(store.mutate('populationRead', {}).population.assignment, assignment, label);
    db.prepare(`UPDATE population_assignment SET ${column} = ? WHERE id = 1`).run(value);
    const stored = rawRow();

    const error = refusalOf(() => store.mutate('populationRead', {}));
    assert.ok(error, `${label}: populationRead must refuse, never answer null`);
    assert.equal(error.code, 'population_invalid', label);
    assert.equal(error.status, 409, label);
    assert.deepEqual(rawRow(), stored, `${label}: the unreadable row is never rewritten`);

    // The OWNER write path reads through the same function, so a replacement is refused as well: the
    // corrupt row is neither silently overwritten nor reset to a fresh revision.
    const refused = refusalOf(() => store.mutate('populationSet', {
      expectedRevision: 1, assignment: { ...assignment, authorityId: 'authority-2' }, at: 3,
    }));
    assert.ok(refused, `${label}: populationSet must refuse over an unreadable row`);
    assert.equal(refused.code, 'population_invalid', label);
    assert.deepEqual(rawRow(), stored, `${label}: the refused owner write changed nothing`);
  }

  // (d) Only an EXPLICIT repair restores the honest state: the store itself never defaulted, reset a
  // revision or deleted. After a raw delete there is no row, so absence is `null` again and a fresh
  // create works — exactly the pre-corruption behaviour.
  db.prepare('DELETE FROM population_assignment WHERE id = 1').run();
  assert.deepEqual(store.mutate('populationRead', {}), { population: null });
  assert.equal(store.mutate('populationSet', { expectedRevision: 0, assignment, at: 4 }).replayed, false);
  assert.deepEqual(store.mutate('populationRead', {}).population.assignment, assignment);
});
