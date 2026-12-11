'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Per-table cross-row closure and the plan it produces (packages/installer/lib/migrate/sync/closure.js +
// db-delta.js). Synthetic SQLite fixtures under os.tmpdir() only, made-up ids and values.
//
// Every case runs BOTH paths against the SAME snapshots -- T_{n+1} = syncDb(T_n) and a fresh
// migrateDb(S_{n+1}) -- and asserts the two targets are row-for-row identical over the DECLARED columns
// of every ordinary table (tableState; a virtual table's rows are its shadow tables', so the logical
// state is what is compared). Nothing here prints a cell value.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const maps = require('../lib/migrate/maps');
const { migrateDb } = require('../lib/migrate/engine');
const { syncDb } = require('../lib/migrate/sync/db-delta');
const { staticCensus, closureOf, crossDbSetAsideParents, SOFT_REF_TABLES } = require('../lib/migrate/sync/closure');
// The declared classes the census reads, so the fixtures below cannot drift from the manifest.
const COLUMN_CLASSES = require('../lib/migrate/column-classes.json');
const { CURRENT, LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

// brand.js LEGACY sits in the keep block, so the oss export leaves it as it is: a legacy token a case
// must see rewritten is spelled from it, never as a literal the export would already have renamed.
const L = LEGACY.stateDirId;
// brand.js CURRENT as the oss export rewrites it (migrate-sync-db.test.js EXPORT_CURRENT).
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});
const expMaps = () => maps.createMaps({ current: EXPORT_CURRENT, fromHome: '/Users/example-alice', toHome: '/Users/example-bob' });

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const openRo = (p) => new DatabaseSync(p, { readOnly: true });
const rows = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));
const tuned = (db) => {
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
  return db;
};

// One database's LOGICAL state: every ordinary table's rows as sorted stable JSON strings, over its
// declared columns (the FTS shadow/virtual tables are skipped: their rows are the index's, and the
// sync's own suite compares them separately). Counts and hashes only -- a cell value never escapes.
function tableState(file) {
  const db = openRo(file);
  const out = {};
  try {
    for (const entry of db.prepare('PRAGMA table_list').all()) {
      if (entry.name.startsWith('sqlite_') || entry.type === 'shadow' || entry.type === 'virtual') continue;
      const cols = db.prepare(`PRAGMA table_xinfo(${q(entry.name)})`).all().filter((c) => c.hidden === 0);
      const alias = !entry.wr && cols.length === 1 && cols[0].pk === 1 && String(cols[0].type || '').trim().toUpperCase() === 'INTEGER';
      out[entry.name] = rows(db, alias ? `SELECT rowid AS __rowid, * FROM ${q(entry.name)}` : `SELECT * FROM ${q(entry.name)}`)
        .map((r) => JSON.stringify(r)).sort();
    }
  } finally {
    db.close();
  }
  return out;
}

function countOf(file, table) {
  const db = openRo(file);
  try {
    return Number(db.prepare(`SELECT count(*) AS n FROM ${q(table)}`).get().n);
  } finally {
    db.close();
  }
}

function stagingOf(dir) {
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  return staging;
}

// ------------------------------------------------------------------------------------------------
// the synthetic database of the acceptance note
// ------------------------------------------------------------------------------------------------

// kv_store: a colliding legacy/current key pair (the base render resolves it).
// keyset: a UNIQUE(source, source_id) group whose rewrite lands on one key, with FK children.
// bulk: 100 000 plain rows, the witness that the plain table must not be touched.
// alias: a plain table whose UNIQUE column a later case moves.
function buildBase(file, { bulkNote, kvValue, extraAlias }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE keyset (id INTEGER PRIMARY KEY, source TEXT, source_id TEXT, UNIQUE(source, source_id));
    CREATE TABLE keyset_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES keyset(id), note TEXT);
    CREATE TABLE bulk (id INTEGER PRIMARY KEY, n INTEGER, note TEXT);
  `);
  // Both rows carry the SAME value: the collision is the two keys collapsing onto one, and byte-equal
  // values are what the kv rule resolves without an operator flag (kv-collision.js `decide` case 2).
  db.prepare('INSERT INTO kv_store VALUES (?, ?)').run(`${L}_provider`, kvValue);
  db.prepare('INSERT INTO kv_store VALUES (?, ?)').run('memda_provider', kvValue);
  // The colliding group: two rows whose rewritten key tuple is the same.
  db.prepare('INSERT INTO keyset VALUES (?, ?, ?)').run(1, `${L}`, 'shared');
  db.prepare('INSERT INTO keyset VALUES (?, ?, ?)').run(2, 'memda', 'shared');
  db.prepare('INSERT INTO keyset VALUES (?, ?, ?)').run(3, 'memda', 'kept');
  db.prepare('INSERT INTO keyset_child VALUES (?, ?, ?)').run(10, 1, 'c1');
  db.prepare('INSERT INTO keyset_child VALUES (?, ?, ?)').run(11, 2, 'c2');
  db.prepare('INSERT INTO keyset_child VALUES (?, ?, ?)').run(12, 3, 'c3');
  db.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 100000)
           INSERT INTO bulk (id, n, note) SELECT i, i * 2, 'n' || i FROM c`);
  db.prepare('UPDATE bulk SET note = ? WHERE id = 7').run(bulkNote);
  if (extraAlias) { db.exec('CREATE TABLE alias (rid INTEGER PRIMARY KEY, slug TEXT UNIQUE)'); db.prepare('INSERT INTO alias VALUES (?, ?)').run(1, 'one'); }
  db.close();
  return file;
}

const FIXTURE_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        kv_store: { key: 'kv-key', value: 'plain' },
        keyset: { id: 'plain', source: 'tag', source_id: 'plain' },
        keyset_child: { id: 'plain', parent_id: 'plain', note: 'plain' },
        bulk: { id: 'plain', n: 'plain', note: 'plain' },
        alias: { rid: 'plain', slug: 'plain' },
      },
    },
  },
};
const FIXTURE_UNIQUE_KEYS = { dbs: { 'app.db': { tables: { keyset: [['source', 'source_id']] } } } };

const candOf = (entries) => new Map(Object.entries(entries));

// The census the fixture must report: kv_store (its kv-key class) and keyset (its declared UNIQUE
// key moves under the tag map). bulk is a plain table; nothing here is a WHOLE-DATABASE fallback.
const FIXTURE_CENSUS = [
  { table: 'kv_store', reason: 'kv_resolution' },
  { table: 'keyset', reason: 'unique_key_set_aside' },
];

test('3 plain rows move with NO closure, then one kv_store row re-renders only kv_store', (t) => {
  const dir = tmpDir(t);
  const S0 = buildBase(path.join(dir, 's0.db'), { bulkNote: 'base', kvValue: 'v1' });
  const S1 = buildBase(path.join(dir, 's1.db'), { bulkNote: 'base', kvValue: 'v1' });
  const db = tuned(new DatabaseSync(S1));
  db.exec("UPDATE bulk SET note = 'moved' WHERE id IN (1, 2, 3)");
  db.close();
  const classes = FIXTURE_CLASSES;
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys: FIXTURE_UNIQUE_KEYS });
  const full1 = path.join(dir, 'full1.db');
  migrateDb({ srcPath: S1, dstPath: full1, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys: FIXTURE_UNIQUE_KEYS });
  const staging = stagingOf(dir);
  const step1 = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    uniqueKeys: FIXTURE_UNIQUE_KEYS, stagingDir: staging,
    candidates: candOf({ bulk: { kind: 'rowid', candNew: [1, 2, 3], candOld: [1, 2, 3] } }),
  });
  assert.equal(step1.mode, 'incremental', `step 1: expected incremental, got ${step1.mode}/${step1.reason}`);
  assert.equal(step1.reason, null);
  assert.equal(step1.planFrom, 'delta');
  assert.deepEqual(step1.closure, [], 'a plain table that changed must not pull any closure');
  assert.deepEqual(step1.crossRow, FIXTURE_CENSUS, 'the census reports the cross-row tables, and nothing falls back');
  assert.equal(step1.tables.bulk.inserted + step1.tables.bulk.updated + step1.tables.bulk.deleted, 3);
  assert.deepEqual(Object.keys(step1.tables), ['bulk'], 'only bulk is in the delta');
  assert.deepEqual(tableState(Tn), tableState(full1), 'T must equal a fresh full render after step 1');

  // Step 2: one kv_store row changes. Only kv_store (a CLOSURE table, whole-copied) re-renders.
  const S2 = buildBase(path.join(dir, 's2.db'), { bulkNote: 'base', kvValue: 'v2' });
  const db2 = tuned(new DatabaseSync(S2));
  db2.exec("UPDATE bulk SET note = 'moved' WHERE id IN (1, 2, 3)");
  db2.close();
  const bulkBefore = tableState(Tn).bulk;
  const full2 = path.join(dir, 'full2.db');
  migrateDb({ srcPath: S2, dstPath: full2, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys: FIXTURE_UNIQUE_KEYS });
  const rowid = openRo(S2).prepare("SELECT rowid AS r FROM kv_store WHERE key = 'memda_provider'").get().r;
  const step2 = syncDb({
    oldSnap: S1, newSnap: S2, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    uniqueKeys: FIXTURE_UNIQUE_KEYS, stagingDir: staging,
    candidates: candOf({ kv_store: { kind: 'rowid', candNew: [rowid], candOld: [rowid] } }),
  });
  assert.equal(step2.mode, 'incremental', `step 2: expected incremental, got ${step2.mode}/${step2.reason}`);
  assert.equal(step2.reason, null);
  assert.deepEqual(step2.closure.map((c) => c.table), ['kv_store']);
  assert.equal(step2.closure[0].reason, 'kv_resolution');
  assert.deepEqual(Object.keys(step2.tables), ['kv_store'], 'the 100k-row plain table must not be re-rendered');
  assert.deepEqual(tableState(Tn).bulk, bulkBefore, 'bulk is untouched by step 2');
  assert.deepEqual(tableState(Tn), tableState(full2), 'T must equal a fresh full render after step 2');
});

test('a closure table with an FK child carries the child whole', (t) => {
  const dir = tmpDir(t);
  const classes = JSON.parse(JSON.stringify(FIXTURE_CLASSES));
  classes.dbs['app.db'].tables.keyset = { id: 'plain', source: 'plain', source_id: 'plain', $regenerable: { groupBy: 'source_id' } };
  const S0 = buildBase(path.join(dir, 's0.db'), { bulkNote: 'base', kvValue: 'v1' });
  const S1 = buildBase(path.join(dir, 's1.db'), { bulkNote: 'base', kvValue: 'v1' });
  const db = tuned(new DatabaseSync(S1));
  db.prepare('INSERT INTO keyset VALUES (?, ?, ?)').run(4, 'memda', 'fresh');
  db.prepare('INSERT INTO keyset_child VALUES (?, ?, ?)').run(13, 4, 'c4');
  db.close();
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir),
    candidates: candOf({ keyset: { kind: 'rowid', candNew: [4], candOld: [] } }),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  const tables = result.closure.map((c) => c.table).sort();
  assert.deepEqual(tables, ['keyset', 'keyset_child'], 'the FK child travels with its closure seed');
  assert.ok(result.closure.find((c) => c.table === 'keyset_child').reason.startsWith('closure:'));
  assert.equal(countOf(Tn, 'keyset_child'), countOf(full, 'keyset_child'));
});

test('the cross_row verdict is gone from the sync sources', () => {
  const dir = path.join(__dirname, '..', 'lib', 'migrate', 'sync');
  for (const name of ['db-delta.js', 'closure.js']) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(text.includes('cross_row'), false, `${name} must not carry a cross_row verdict`);
  }
});

test('an AFTER INSERT trigger that bumps another table still lands T equal to a full render', (t) => {
  const dir = tmpDir(t);
  const build = (file, notes) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec(`
      CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
      CREATE TABLE counters (name TEXT PRIMARY KEY, n INTEGER);
      CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN UPDATE counters SET n = n + 1 WHERE name = 'notes'; END;
      INSERT INTO counters VALUES ('notes', 0);
    `);
    for (const [id, body] of notes) db.prepare('INSERT INTO notes VALUES (?, ?)').run(id, body);
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'), []);
  const S1 = build(path.join(dir, 's1.db'), [[1, 'first']]); // the trigger FIRES here, in the source
  const classes = { schema: 1, dbs: { 'app.db': { tables: { notes: { id: 'plain', body: 'plain' }, counters: { name: 'plain', n: 'plain' } } } } };
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir),
    candidates: candOf({
      notes: { kind: 'rowid', candNew: [1], candOld: [] },
      counters: { kind: 'rowid', candNew: [1], candOld: [1] },
    }),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  // The trigger is REPORTED as a cross-row write but does not end the database.
  assert.deepEqual(result.crossRow, [{ table: 'notes', reason: 'trigger:notes_ai' }]);
  assert.deepEqual(tableState(Tn), tableState(full));
});

test('a set-aside whose soft-reference reader lives in ANOTHER database returns the named fallback', (t) => {
  const dir = tmpDir(t);
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, source TEXT, source_id TEXT, UNIQUE(source, source_id))');
    db.prepare('INSERT INTO memories VALUES (?, ?, ?)').run(1, `${L}`, 'shared');
    db.prepare('INSERT INTO memories VALUES (?, ?, ?)').run(2, 'memda', 'shared');
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db'));
  const classes = { schema: 1, dbs: { 'app.db': { tables: { memories: { id: 'plain', source: 'tag', source_id: 'plain' } } } } };
  const uniqueKeys = { dbs: { 'app.db': { tables: { memories: [['source', 'source_id']] } } } };
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys,
    stagingDir: stagingOf(dir),
    candidates: candOf({ memories: { kind: 'rowid', candNew: [1, 2], candOld: [1, 2] } }),
  });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'cross_db_set_aside:memories');
});

test('the same set-aside under a database with NO foreign reader syncs incrementally', (t) => {
  const dir = tmpDir(t);
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE keyset (id INTEGER PRIMARY KEY, source TEXT, source_id TEXT, UNIQUE(source, source_id))');
    db.prepare('INSERT INTO keyset VALUES (?, ?, ?)').run(1, `${L}`, 'shared');
    db.prepare('INSERT INTO keyset VALUES (?, ?, ?)').run(2, 'memda', 'shared');
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db'));
  const classes = { schema: 1, dbs: { 'app.db': { tables: { keyset: { id: 'plain', source: 'tag', source_id: 'plain' } } } } };
  const uniqueKeys = { dbs: { 'app.db': { tables: { keyset: [['source', 'source_id']] } } } };
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys,
    stagingDir: stagingOf(dir),
    candidates: candOf({ keyset: { kind: 'rowid', candNew: [1, 2], candOld: [1, 2] } }),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.deepEqual(result.closure.map((c) => c.table), ['keyset']);
  assert.deepEqual(tableState(Tn), tableState(full));
});

test('a UNIQUE clash on a NON-closure table is resolved by the one retry (no full fallback)', (t) => {
  const dir = tmpDir(t);
  const build = (file, values) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE alias (rid INTEGER PRIMARY KEY, slug TEXT UNIQUE)');
    for (const [rid, slug] of values) db.prepare('INSERT INTO alias VALUES (?, ?)').run(rid, slug);
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'), [[1, 'one']]);
  const S1 = build(path.join(dir, 's1.db'), [[1, 'one'], [2, 'two']]);
  const classes = { schema: 1, dbs: { 'app.db': { tables: { alias: { rid: 'plain', slug: 'plain' } } } } };
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  // The BASE target drifted: it holds a row the source does not (the shape the retry exists for).
  const drift = tuned(new DatabaseSync(Tn));
  drift.prepare('INSERT INTO alias VALUES (?, ?)').run(9, 'two');
  drift.close();
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir),
    candidates: candOf({ alias: { kind: 'rowid', candNew: [2], candOld: [] } }),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);
  assert.equal(result.tables.alias.replaced, true, 'the retry copies the whole table into D');
  // The proof the RETRY ran (and not a lucky first pass): only the retry's forced closure carries the
  // `unique_clash` reason. If the premise of this case ever stops holding, this line fails first.
  assert.deepEqual(result.closure, [{ table: 'alias', reason: 'unique_clash', rows: 2 }]);
  assert.deepEqual(tableState(Tn), tableState(full));
});

test('a clash the retry CANNOT resolve returns unique_clash:<table> (the failure path)', (t) => {
  const dir = tmpDir(t);
  // Synthetic: a UNIQUE column the rewrite MOVES, on a table the manifest does NOT list. Two source rows
  // are distinct before the rewrite and equal after it, so the second pass's whole-table delta collides
  // with itself. This is the retry's failure path: the verdict is named, never guessed at.
  const build = (file, values) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE alias (rid INTEGER PRIMARY KEY, slug TEXT UNIQUE)');
    for (const [rid, slug] of values) db.prepare('INSERT INTO alias VALUES (?, ?)').run(rid, slug);
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'), [[1, L]]);
  const S1 = build(path.join(dir, 's1.db'), [[1, L], [2, 'memda']]);
  const classes = { schema: 1, dbs: { 'app.db': { tables: { alias: { rid: 'plain', slug: 'tag' } } } } };
  const uniqueKeys = { dbs: { 'app.db': { tables: {} } } }; // alias is NOT a declared unique-key table
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(), uniqueKeys,
    stagingDir: stagingOf(dir),
    candidates: candOf({ alias: { kind: 'rowid', candNew: [2], candOld: [] } }),
  });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'unique_clash:alias');
});

test('an identity row is REPORTED and travels as a plain delta, not a closure', (t) => {
  const dir = tmpDir(t);
  const build = (file, value) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE instance_identity (id INTEGER PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO instance_identity VALUES (?, ?)').run(1, value);
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'), 'first');
  const S1 = build(path.join(dir, 's1.db'), 'second');
  const classes = { schema: 1, dbs: { 'app.db': { tables: { instance_identity: { id: 'plain', value: 'plain' } } } } };
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir),
    candidates: candOf({ instance_identity: { kind: 'rowid', candNew: [1], candOld: [1] } }),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.deepEqual(result.crossRow, [{ table: 'instance_identity', reason: 'identity_carry' }], 'reported, so the evidence survives');
  assert.deepEqual(result.closure, [], 'identity_carry is NOT a closure reason: the row travels alone');
  assert.equal(result.tables.instance_identity.replaced, false, 'no whole-table copy for an identity table');
  assert.deepEqual(tableState(Tn), tableState(full));
});

// OPEN RISK PIN (recorded in the closure report's ledger). The rule makes a table whose non-FTS trigger
// writes ANOTHER table a PLAIN delta table, and `out.crossRow` only reports it. A FULL render takes a
// byte copy of the source and then REWRITES every classed cell with an UPDATE, which FIRES such a
// trigger; the delta path drops the affected tables' triggers while it inserts, so the written table
// never sees those rows. This test PINS the divergence so a fix (mark the trigger's table AND its
// written tables as closure, so D carries the whole table and reproduces the same artifacts) has a
// failing point to turn green; it asserts the CURRENT behaviour, not the correct one.
test('an UPDATE trigger on a rewritten table travels as a closure with the table it writes, and T equals a full render', (t) => {
  const dir = tmpDir(t);
  const buildTriggered = (file, notes) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec(`
      CREATE TABLE notes (id INTEGER PRIMARY KEY, src TEXT, body TEXT);
      CREATE TABLE audit (id INTEGER PRIMARY KEY, note TEXT);
      CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN INSERT INTO audit (note) VALUES ('rewritten'); END;
    `);
    for (const [id, src, body] of notes) db.prepare('INSERT INTO notes VALUES (?, ?, ?)').run(id, src, body);
    db.close();
    return file;
  };
  const classes = { schema: 1, dbs: { 'app.db': { tables: { notes: { id: 'plain', src: 'tag', body: 'plain' }, audit: { id: 'plain', note: 'plain' } } } } };
  const S0 = buildTriggered(path.join(dir, 's0.db'), []);
  const S1 = buildTriggered(path.join(dir, 's1.db'), [[1, L, 'b']]);
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir),
    candidates: candOf({ notes: { kind: 'rowid', candNew: [1], candOld: [] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.crossRow.map((item) => item.table).sort(), ['audit', 'notes']);
  assert.deepEqual(result.closure.map((item) => item.table).sort(), ['audit', 'notes'], 'the trigger table and the table it writes travel whole');
  assert.equal(countOf(S1, 'audit'), 0, 'the SOURCE never updated `notes`, so the trigger never ran there');
  assert.equal(countOf(full, 'audit'), 1, 'the full render fired it from its own rewrite');
  assert.deepEqual(tableState(Tn), tableState(full), 'the closure transform fires it the same way: T equals a full render');
});

test('a no-change window applies nothing to T and leaves it byte-identical', (t) => {
  const dir = tmpDir(t);
  const S0 = buildBase(path.join(dir, 's0.db'), { bulkNote: 'base', kvValue: 'v1' });
  const S1 = buildBase(path.join(dir, 's1.db'), { bulkNote: 'base', kvValue: 'v1' });
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: FIXTURE_CLASSES, maps: expMaps(), uniqueKeys: FIXTURE_UNIQUE_KEYS });
  const before = tableState(Tn);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: FIXTURE_CLASSES, maps: expMaps(),
    uniqueKeys: FIXTURE_UNIQUE_KEYS, stagingDir: stagingOf(dir), candidates: new Map(),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.deepEqual(result.tables, {});
  assert.deepEqual(result.closure, []);
  assert.deepEqual(tableState(Tn), before, 'a zero-change window leaves T exactly as it was');
});

test('the static census reports identity tables by TABLE, not by file name', (t) => {
  const dir = tmpDir(t);
  const withIdentity = path.join(dir, 'with.db');
  const withDb = tuned(new DatabaseSync(withIdentity));
  withDb.exec('CREATE TABLE instance_identity (id INTEGER PRIMARY KEY); CREATE TABLE kv_store (key TEXT PRIMARY KEY); CREATE TABLE plain (id INTEGER PRIMARY KEY)');
  withDb.close();
  const without = path.join(dir, 'without.db');
  const withoutDb = tuned(new DatabaseSync(without));
  withoutDb.exec('CREATE TABLE plain (id INTEGER PRIMARY KEY)');
  withoutDb.close();
  const classes = { schema: 1, dbs: { 'core.db': { tables: { instance_identity: {}, kv_store: {}, plain: {} } } } };
  const ro = openRo(withIdentity);
  try {
    const census = staticCensus({ db: ro, classes, maps: expMaps(), dbFile: 'core.db' });
    const byReason = Object.fromEntries(census.map((c) => [c.table, c.reason]));
    assert.equal(byReason.instance_identity, 'identity_carry');
    assert.equal(byReason.kv_store, 'identity_carry');
    assert.equal(byReason.plain, undefined);
  } finally {
    ro.close();
  }
  // A database whose SCHEMA does not carry them reports none -- the census reads the schema, and a
  // file name alone (here a task-manager.db file with no identity table) invents nothing.
  const ro2 = openRo(without);
  try {
    const ctm = staticCensus({ db: ro2, classes, maps: expMaps(), dbFile: 'task-manager.db' });
    assert.deepEqual(ctm.filter((c) => c.reason === 'identity_carry'), []);
  } finally {
    ro2.close();
  }
});

// ------------------------------------------------------------------------------------------------
// a `kind: 'none'` soft reference is ENUMERATED ONLY (key-collision.js `softRefCrossDb`): the
// column holds an id that is not a memory id and its rows are never moved. The three live declarations
// are conversation_events (brain), sync_outbox and synced_entities (core.db). None of them may be a
// cross-row reason: the census must not mark its table, `softRefReaderTables` must not drag it in as a
// dependent reader, and `crossDbSetAsideParents` must not defer a per-database run for it.
// ------------------------------------------------------------------------------------------------

// The declared columns of the `kind: 'none'` tables, taken from the manifest the census reads, so the
// fixtures cannot drift from column-classes.json. `db` is where the manifest puts each table.
const NONE_REF_DECL = {
  sync_outbox: COLUMN_CLASSES.dbs['core.db'].tables.sync_outbox,
  synced_entities: COLUMN_CLASSES.dbs['core.db'].tables.synced_entities,
  conversation_events: COLUMN_CLASSES.dbs['memda-brain.db'].tables.conversation_events,
};

// A core.db whose schema carries the three `kind: 'none'` tables plus a plain witness. sync_outbox keeps
// its INTEGER PRIMARY KEY (a real core.db one does, so the delta can filter by rowid) and its UNIQUE
// operation_id. Made-up ids only.
function buildNoneRefCore(file) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE sync_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT NOT NULL UNIQUE,
      source_instance_id TEXT NOT NULL DEFAULT '',
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      op TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      origin_instance_id TEXT NOT NULL DEFAULT '',
      current_owner_instance_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      delivered_at TEXT DEFAULT ''
    );
    CREATE TABLE synced_entities (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL,
      current_owner_instance_id TEXT NOT NULL,
      sync_status TEXT NOT NULL DEFAULT 'local_only',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (entity_type, origin_instance_id, entity_id)
    );
    CREATE TABLE conversation_events (
      id INTEGER PRIMARY KEY,
      session_id TEXT,
      entity_type TEXT,
      entity_id TEXT,
      payload_json TEXT
    );
    CREATE TABLE plain_core (id INTEGER PRIMARY KEY, note TEXT);
  `);
  const insert = db.prepare('INSERT INTO sync_outbox (operation_id, entity_type, entity_id, op, payload, delivered_at) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('op-1', 'memory', 'mem-1', 'upsert', '{"n":1}', '');
  insert.run('op-2', 'memory', 'mem-2', 'upsert', '{"n":2}', '');
  insert.run('op-3', 'memory', 'mem-3', 'upsert', '{"n":3}', '');
  db.prepare('INSERT INTO synced_entities VALUES (?, ?, ?, ?, ?, ?)').run('memory', 'mem-1', 'inst-a', 'inst-a', 'synced', '2026-01-01T00:00:00Z');
  db.prepare('INSERT INTO conversation_events VALUES (?, ?, ?, ?, ?)').run(1, 'sess-a', 'memory', 'mem-1', '{}');
  db.prepare('INSERT INTO plain_core VALUES (?, ?)').run(1, 'base');
  db.close();
  return file;
}

const NONE_REF_CLASSES = {
  schema: 1,
  dbs: {
    'core.db': {
      tables: {
        sync_outbox: NONE_REF_DECL.sync_outbox,
        synced_entities: NONE_REF_DECL.synced_entities,
        conversation_events: NONE_REF_DECL.conversation_events,
        plain_core: { id: 'plain', note: 'plain' },
      },
    },
  },
};

test('a `kind: none` soft-reference table is not a census reason and is not carried whole', (t) => {
  const dir = tmpDir(t);
  const S0 = buildNoneRefCore(path.join(dir, 's0.db'));

  // The fixture's columns are exactly the manifest's, so the census is judged on the live declaration.
  const roDecl = openRo(S0);
  try {
    const have = new Set(roDecl.prepare('PRAGMA table_info("sync_outbox")').all().map((c) => c.name));
    assert.deepEqual([...have].sort(), Object.keys(NONE_REF_DECL.sync_outbox).sort(), 'the fixture matches column-classes.json');
    const c = staticCensus({ db: roDecl, classes: NONE_REF_CLASSES, maps: expMaps(), dbFile: 'core.db' });
    const byTable = new Map(c.map((item) => [item.table, item.reason]));
    assert.equal(byTable.has('sync_outbox'), false, 'sync_outbox is ENUMERATED ONLY: never a cross-row reason');
    assert.equal(byTable.has('synced_entities'), false, 'synced_entities is ENUMERATED ONLY');
    assert.equal(byTable.has('conversation_events'), false, 'conversation_events is ENUMERATED ONLY');
    assert.deepEqual(c, [], 'the fixture has no cross-row table');
    assert.equal(SOFT_REF_TABLES.includes('sync_outbox'), false);
    assert.equal(SOFT_REF_TABLES.includes('synced_entities'), false);
    assert.equal(SOFT_REF_TABLES.includes('conversation_events'), false);
  } finally {
    roDecl.close();
  }

  // A syncDb pass that changes ONE sync_outbox row moves exactly that row: no closure, no whole copy.
  const S1 = buildNoneRefCore(path.join(dir, 's1.db'));
  const moved = tuned(new DatabaseSync(S1));
  moved.prepare('UPDATE sync_outbox SET delivered_at = ? WHERE seq = ?').run('2026-02-02T00:00:00Z', 2);
  moved.close();

  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'core.db', classes: NONE_REF_CLASSES, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'core.db', classes: NONE_REF_CLASSES, maps: expMaps() });

  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'core.db', classes: NONE_REF_CLASSES, maps: expMaps(),
    stagingDir: stagingOf(dir),
    candidates: candOf({ sync_outbox: { kind: 'rowid', candNew: [2], candOld: [2] } }),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.deepEqual(result.closure, [], 'no closure entry for a `kind: none` table');
  assert.equal(result.tables.sync_outbox.replaced, false, 'sync_outbox is a per-row delta, not a whole copy');
  assert.equal(result.tables.sync_outbox.updated, 1, 'exactly the one changed row moves');
  assert.equal(result.tables.sync_outbox.inserted + result.tables.sync_outbox.updated + result.tables.sync_outbox.deleted, 1);
  assert.deepEqual(Object.keys(result.tables), ['sync_outbox'], 'nothing else is in the delta');
  assert.deepEqual(tableState(Tn), tableState(full), 'T equals a fresh full render');
});

test('a `kind: row`/`mention` soft-reference table is STILL a cross_db_soft_ref closure', (t) => {
  const dir = tmpDir(t);
  // embedding_map (kind 'row') and knowledge (kind 'mention') are the readers that DO move rows, so
  // they keep the cross_db_soft_ref verdict that the `none` entries just lost.
  const file = path.join(dir, 'tm.db');
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE memories (id INTEGER PRIMARY KEY, body TEXT);
    CREATE TABLE embedding_map (rowid INTEGER PRIMARY KEY, entity_id TEXT, entity_type TEXT, model TEXT, created_at TEXT);
    CREATE TABLE knowledge (id INTEGER PRIMARY KEY, source_memory_ids TEXT);
    CREATE TABLE plain_tm (id INTEGER PRIMARY KEY, note TEXT);
  `);
  db.prepare('INSERT INTO memories VALUES (?, ?)').run(1, 'm');
  db.prepare('INSERT INTO embedding_map VALUES (?, ?, ?, ?, ?)').run(1, 'mem-1', 'memory', 'm1', '2026-01-01T00:00:00Z');
  db.prepare('INSERT INTO knowledge VALUES (?, ?)').run(1, '["mem-1"]');
  db.prepare('INSERT INTO plain_tm VALUES (?, ?)').run(1, 'x');
  db.close();

  const classes = {
    schema: 1,
    dbs: {
      'task-manager.db': {
        tables: {
          memories: { id: 'plain', body: 'plain' },
          embedding_map: COLUMN_CLASSES.dbs['task-manager.db'].tables.embedding_map,
          knowledge: COLUMN_CLASSES.dbs['memda-brain.db'].tables.knowledge,
          plain_tm: { id: 'plain', note: 'plain' },
        },
      },
    },
  };

  const ro = openRo(file);
  try {
    const byTable = new Map(staticCensus({ db: ro, classes, maps: expMaps(), dbFile: 'task-manager.db' }).map((c) => [c.table, c.reason]));
    assert.equal(byTable.get('embedding_map'), 'cross_db_soft_ref', 'a `row` reader is still cross-row');
    assert.equal(byTable.get('knowledge'), 'cross_db_soft_ref', 'a `mention` reader is still cross-row');
    assert.equal(byTable.get('plain_tm'), undefined);
    // And the closure walk still drags a declared reader in with its parent (`memories` -> embedding_map).
    const closure = closureOf({ db: ro, seeds: new Map([['memories', 'cross_db_soft_ref']]) });
    assert.equal(closure.get('embedding_map').kind, 'soft_ref', 'embedding_map is a soft-reference reader');
    assert.equal(closure.get('knowledge').kind, 'soft_ref', 'knowledge is a soft-reference reader');
    assert.equal(SOFT_REF_TABLES.includes('embedding_map'), true);
    assert.equal(SOFT_REF_TABLES.includes('knowledge'), true);
  } finally {
    ro.close();
  }
});

test('a `kind: none` table is neither a closure reader nor a cross-db set-aside parent', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'brain.db');
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE memories (id INTEGER PRIMARY KEY, body TEXT);
    CREATE TABLE knowledge (id INTEGER PRIMARY KEY, source_memory_ids TEXT);
    CREATE TABLE embedding_map (rowid INTEGER PRIMARY KEY, entity_id TEXT, entity_type TEXT);
    CREATE TABLE sync_outbox (seq INTEGER PRIMARY KEY, operation_id TEXT, entity_id TEXT);
    CREATE TABLE synced_entities (entity_type TEXT, entity_id TEXT);
  `);
  db.close();

  // `sync_outbox`/`synced_entities` are `kind: 'none'`: a closure walk over their declared parent
  // (`memories`) must not drag them in as readers, while the `mention` reader `knowledge` still is.
  const ro = openRo(file);
  try {
    const closure = closureOf({ db: ro, seeds: new Map([['memories', 'cross_db_soft_ref']]) });
    assert.equal(closure.has('sync_outbox'), false, 'a `none` reader is not dragged in');
    assert.equal(closure.has('synced_entities'), false, 'a `none` reader is not dragged in');
    assert.equal(closure.get('knowledge').kind, 'soft_ref', 'a `mention` reader still is');
    assert.equal(closure.get('embedding_map').kind, 'soft_ref', 'a `row` reader still is');
  } finally {
    ro.close();
  }

  // `crossDbSetAsideParents`: with dbFile 'task-manager.db' the ONLY cross-database soft references for
  // the parent `memories` are the two core.db `none` declarations, so a `memories` set-aside no longer
  // defers this per-database run. (Before the filter it named `memories`, forcing a full run.)
  const def = crossDbSetAsideParents({ tables: ['memories'], maps: expMaps(), dbFile: 'task-manager.db' });
  assert.deepEqual(def, [], 'a `none` declaration never defers a per-database run');
  // A moving cross-database reader (embedding_map, db task-manager.db) still defers when the run is for
  // a THIRD database, so the rule is not weakened where a row really moves.
  const other = crossDbSetAsideParents({ tables: ['memories'], maps: expMaps(), dbFile: 'usage.db' });
  assert.deepEqual(other, ['memories'], 'a `row` cross-database reader still defers');
});

test('the filter drops ONLY the `none` reason; another cross-row trait still holds', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'core.db');
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE synced_entities (entity_type TEXT, entity_id TEXT);
    CREATE TABLE sync_outbox (seq INTEGER PRIMARY KEY, entity_id TEXT);
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE closure_child (id INTEGER PRIMARY KEY, k TEXT REFERENCES kv_store(key));
  `);
  db.close();
  const classes = {
    schema: 1,
    dbs: {
      'core.db': {
        tables: {
          // `$regenerable` is a census reason of its own, independent of soft references.
          synced_entities: { ...NONE_REF_DECL.synced_entities, $regenerable: { groupBy: 'entity_id' } },
          sync_outbox: NONE_REF_DECL.sync_outbox,
          kv_store: { key: 'plain', value: 'plain' },
          closure_child: { id: 'plain', k: 'plain' },
        },
      },
    },
  };
  const ro = openRo(file);
  try {
    const byTable = new Map(staticCensus({ db: ro, classes, maps: expMaps(), dbFile: 'core.db' }).map((c) => [c.table, c.reason]));
    assert.equal(byTable.get('synced_entities'), 'regenerable', 'another cross-row trait still holds');
    assert.equal(byTable.has('sync_outbox'), false);
    assert.equal(byTable.get('kv_store'), 'identity_carry');
    // The FK edge is untouched by the soft-reference filter: a child of a cross-row seed still travels.
    const closure = closureOf({ db: ro, seeds: new Map([['kv_store', 'identity_carry']]) });
    assert.equal(closure.get('closure_child').kind, 'fk', 'an FK child is still dragged in');
  } finally {
    ro.close();
  }
});
