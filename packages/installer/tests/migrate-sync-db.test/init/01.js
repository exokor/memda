'use strict';
const S = require('../state');
const ptableState = require('../parts/01-table-state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const FROM = '/Users/example-alice';
const TO = '/Users/example-bob';
const SHARED_PREFIX = 'cw-sync-db-shared-';



// incremental per-database sync (packages/installer/lib/migrate/sync/db-delta.js). Synthetic SQLite
// fixtures under os.tmpdir() only. Every case runs BOTH paths against the SAME snapshots -- T_{n+1} =
// syncDb(T_n) and a fresh migrateDb(S_{n+1}) -- and asserts the two targets are row-for-row identical
// (every column of every row, compared both directions). The brand map is the export pair
// (migrate-engine.test.js's EXPORT_CURRENT) so a classed path/tag cell really moves.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }




{ const __split_t = require('node:sqlite'); S.DatabaseSync = __split_t.DatabaseSync; }

S.maps = require('../../../lib/migrate/maps');
{ const __split_t = require('../../../lib/migrate/engine'); S.migrateDb = __split_t.migrateDb; }
{ const __split_t = require('../../../lib/migrate/sync/db-delta'); S.syncDb = __split_t.syncDb; S.tableKey = __split_t.tableKey; S.deleteKeysSql = __split_t.deleteKeysSql; S.openScratch = __split_t.openScratch; S.inTransaction = __split_t.inTransaction; S.buildDelta = __split_t.buildDelta; S.planSchemaObjects = __split_t.planSchemaObjects; }
// the additive-schema gate and the page delta it feeds.
{ const __split_t = require('../../../lib/migrate/sync/schema-diff'); S.schemaDiff = __split_t.schemaDiff; }
{ const __split_t = require('../../../lib/migrate/sync/page-delta'); S.buildArtifacts = __split_t.buildArtifacts; S.readArtifacts = __split_t.readArtifacts; S.changedRows = __split_t.changedRows; }
{ const __split_t = require('../../../lib/migrate/index-options'); S.readManifests = __split_t.readManifests; }
{ const __split_t = require('../../../lib/brand'); S.CURRENT = __split_t.CURRENT; S.LEGACY = __split_t.LEGACY; }
// LEGACY sits in brand.js's keep block, so the oss export leaves it as it is: a legacy value a case
// must see rewritten is spelled from it, never as a literal the export would already have renamed.
S.L = S.LEGACY.stateDirId;
{ const __split_t = require('../../fixtures/synthetic-home'); S.buildRealShapedHome = __split_t.buildRealShapedHome; }
{ const __split_t = require('../../helpers'); S.tmpDir = __split_t.tmpDir; }

// brand.js CURRENT as the oss export rewrites it (positionally aligned with LEGACY.spellings).
S.EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});


S.expMaps = () => S.maps.createMaps({ current: S.EXPORT_CURRENT, fromHome: FROM, toHome: TO });

S.q = (name) => `"${String(name).replace(/"/g, '""')}"`;
S.openRo = (p) => new S.DatabaseSync(p, { readOnly: true });
S.rows = (db, sql, ...args) => db.prepare(sql).all(...args).map((r) => ({ ...r }));

// A fixture-BUILD connection, with SQLite's durability turned off.
//
// Default durability is a rollback journal plus an fsync for EVERY implicit transaction, and this
// file builds its fixtures one `exec`/`INSERT` at a time: on a loaded machine that costs far more than
// the same statements with the journal off -- the fixture builds, not the code under test, were the
// bulk of this file's runtime.
// These connections only ever create throwaway fixtures under os.tmpdir() that no test reads after a
// crash, so the durability buys nothing. `journal_mode` is persistent in the file header and
// `synchronous` is per-connection; NEITHER is visible in `sqlite_master`, so the schema gate and the
// engine see exactly the same file they would otherwise. Never used on a connection the code under test
// owns (the engine's own connections, and every read-only open, are left alone).
S.tuned = (db) => {
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
  return db;
};

S.BASE = {
  items: [[1, `${FROM}/.memda/a.png`, 'memda-coding', 'one'], [2, '/opt/x.png', 'plain', 'two'], [3, `${FROM}/.memda/c.png`, 'memda-tag', 'three']],
  wr: [['memda-alpha', 'memda-a', 'n1'], ['plain', 'plain-t', 'n2']],
  pk: [['k1', 'memda-p', 1], ['k2', 'plain', 2]],
  nokey: [['a', '1'], ['b', '2']],
  par: [['par1', 'p1']],
  ch: [[10, 'par1', 'child-note']],
  audit: [[1, 1, 'a']],
  mem: [[1, `${S.L}-diary hello`], [2, 'plain text']],
  settings: [['storage_brand', 'memda']],
};

// S_n+1: inserts (items 4, wr memda-new), updates (items 2 unclassed body, wr plain note, pk k1 tag,
// par tag — a classed-key parent whose child is UNCHANGED), a delete (items 3), an FTS
// content change (mem 1), and the unkeyed table replaced.
S.NEXT = {
  ...S.BASE,
  items: [[1, `${FROM}/.memda/a.png`, 'memda-coding', 'one'], [2, '/opt/x.png', 'plain', 'two-changed'], [4, `${FROM}/.memda/d.png`, 'memda-tag', 'four']],
  wr: [['memda-alpha', 'memda-a', 'n1'], ['plain', 'plain-t', 'n2-changed'], ['memda-new', 'memda-n', 'n3']],
  pk: [['k1', 'memda-p-new', 1], ['k2', 'plain', 2]],
  nokey: [['a', '1'], ['c', '3']],
  par: [['par1', 'p2-changed']],
  mem: [[1, `${S.L}-diary changed`], [2, 'plain text']],
};

// ------------------------------------------------------------------------------------------------
// the shared BASE -> NEXT scenario
// ------------------------------------------------------------------------------------------------

// The five tests below assert different facets of the SAME scenario (BASE -> NEXT over the fixture in
// `buildSnapshot`): the whole-database equality, the FTS rebuild, the cascade, the delta
// inventory, and the crash replay. Building it costs two snapshots, two reference `migrateDb` runs and
// one `syncDb` -- and a `syncDb` over this fixture is ~70 separate fsync-bound statements on a loaded
// box (~1.8 s), so running it per test was most of this file's runtime. The scenario is therefore built
// ONCE here and the tests only READ it (`SHARED.Tn` is left in its T_{n+1} state; nothing writes it).
// The one test that must mutate T copies it first. Each test still asserts on its own.

S.SHARED = null;
S.SHARED_DIR = null;

S.before(() => {
  S.SHARED_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), SHARED_PREFIX)));
  const dir = S.SHARED_DIR;
  const S0 = ptableState.buildSnapshot(path.join(dir, 's0.db'), S.BASE);
  const S1 = ptableState.buildSnapshot(path.join(dir, 's1.db'), S.NEXT);
  const classes = ptableState.manifest(S0);
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  S.SHARED = { dir, S0, S1, classes, Tn, full, staging, result };
});

S.after(() => {
  if (S.SHARED_DIR) fs.rmSync(S.SHARED_DIR, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------

S.test('the whole-database delta equals a fresh full migration (inserts, updates, deletes, cascade, FTS)', () => {
  assert.equal(S.SHARED.result.mode, 'incremental', `expected incremental, got ${S.SHARED.result.mode}/${S.SHARED.result.reason} crossRow=${JSON.stringify(S.SHARED.result.crossRow)}`);
  assert.deepEqual(ptableState.tableState(S.SHARED.Tn), ptableState.tableState(S.SHARED.full));
});

S.test('FTS: a content change rebuilds the index and the MATCH results agree with the full run', () => {
  assert.deepEqual(S.SHARED.result.ftsRebuilt, ['mem_fts']);
  assert.deepEqual(ptableState.ftsMatches(S.SHARED.Tn, 'mem_fts', ['memda-diary', 'changed']), ptableState.ftsMatches(S.SHARED.full, 'mem_fts', ['memda-diary', 'changed']));
});

S.test('updating a parent does not cascade away its unchanged child', () => {
  const db = S.openRo(S.SHARED.Tn);
  const ch = S.rows(db, 'SELECT * FROM ch');
  db.close();
  // par1's tag changed (so par is in the delta and its row is deleted+re-inserted); ch was NOT in the
  // delta. With FK ON the delete would cascade ch away; with FK OFF ch survives, as the full run has it.
  assert.deepEqual(ch.map((r) => [r.rid, r.pid, r.note]), [[10, 'par1', 'child-note']]);
  const fdb = S.openRo(S.SHARED.full);
  assert.deepEqual(S.rows(fdb, 'SELECT * FROM ch').map((r) => [r.rid, r.pid, r.note]), [[10, 'par1', 'child-note']]);
  fdb.close();
});

S.test('key detection: rowid alias, WITHOUT ROWID PK, declared PK, and no key', (t) => {
  const dir = S.tmpDir(t);
  const file = ptableState.buildSnapshot(path.join(dir, 'k.db'), S.BASE);
  const db = S.openRo(file);
  const info = new Map(db.prepare('PRAGMA table_list').all().map((r) => [r.name, r]));
  assert.deepEqual(S.tableKey(db, 'items', info.get('items')), { kind: 'rowid', columns: ['rowid'] });
  assert.deepEqual(S.tableKey(db, 'wr', info.get('wr')), { kind: 'pk', columns: ['slug'] });
  assert.deepEqual(S.tableKey(db, 'pk', info.get('pk')), { kind: 'pk', columns: ['k'] });
  assert.deepEqual(S.tableKey(db, 'nokey', info.get('nokey')), { kind: 'none', columns: [] });
  db.close();
});

S.test('untouched tables are not in the delta (zero writes)', () => {
  assert.equal(S.SHARED.result.tables.items && S.SHARED.result.tables.items.inserted, 1);
  assert.equal(S.SHARED.result.tables.items.deleted, 1);
  assert.equal(S.SHARED.result.tables.items.updated, 1);
  assert.equal(S.SHARED.result.tables.nokey.replaced, true);
  assert.equal(S.SHARED.result.tables.audit, undefined, 'audit never changed, so it must not be in the delta');
  assert.equal(S.SHARED.result.tables.settings, undefined, 'settings never changed, so it must not be in the delta');
});

S.test('a schema change falls back to a full migration (reason schema_changed)', (t) => {
  const dir = S.tmpDir(t);
  const S0 = ptableState.buildSnapshot(path.join(dir, 's0.db'), S.BASE);
  const S1 = ptableState.buildSnapshot(path.join(dir, 's1.db'), S.NEXT);
  const db = S.tuned(new S.DatabaseSync(S1));
  // An ordinary rowid table's DDL change is now REPLACED WHOLE, so the unchanged
  // fallback names a table this path cannot rebuild: `wr` is WITHOUT ROWID (no physical rowid to refill
  // by), which `replaceableTable` refuses -- keeping today's generic `schema_changed`.
  db.exec('ALTER TABLE wr ADD COLUMN extra TEXT');
  db.close();
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: ptableState.manifest(S0), maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: ptableState.manifest(S0), maps: S.expMaps(), stagingDir: staging });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'schema_changed');
});

S.test('a $regenerable table is a CLOSURE table, not a whole-database fallback', (t) => {
  const dir = S.tmpDir(t);
  const S0 = ptableState.buildSnapshot(path.join(dir, 's0.db'), S.BASE);
  const S1 = ptableState.buildSnapshot(path.join(dir, 's1.db'), S.NEXT);
  const classes = ptableState.manifest(S0);
  classes.dbs['app.db'].tables.audit = { id: 'plain', items_id: 'plain', note: 'plain', $regenerable: { groupBy: 'items_id' } };
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);
  // The census still REPORTS the reason (the evidence a reviewer reads); it just no longer ends the DB.
  assert.deepEqual(result.crossRow, [{ table: 'audit', reason: 'regenerable' }]);
  assert.deepEqual(ptableState.tableState(Tn), ptableState.tableState(full));
});

S.test('a non-FTS trigger that writes ANOTHER table is REPORTED, and no longer ends the database', (t) => {
  const dir = S.tmpDir(t);
  const build = (file) => {
    ptableState.buildSnapshot(file, S.BASE);
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec('CREATE TRIGGER items_log AFTER UPDATE ON items BEGIN INSERT INTO audit(items_id, note) VALUES (new.id, \'x\'); END');
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db'));
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: ptableState.manifest(S0), maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: ptableState.manifest(S0), maps: S.expMaps(), stagingDir: staging });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);
  // An UPDATE trigger on a table the run REWRITES fires during the full
  // render's own rewrite, so the trigger table and the table it writes travel together as a closure
  // (`trigger_rewrite:<name>`), and T equals a fresh full render.
  assert.deepEqual(result.crossRow.map((item) => [item.table, item.reason]).sort(), [['audit', 'trigger_rewrite:items_log'], ['items', 'trigger_rewrite:items_log']]);
  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes: ptableState.manifest(S1), maps: S.expMaps() });
  assert.deepEqual(ptableState.tableState(Tn), ptableState.tableState(full), 'T equals a fresh full render');
});

S.test('an identity_carry row is decided by the TABLE the schema carries, never the file name', (t) => {
  const dir = S.tmpDir(t);
  const S0 = path.join(dir, 's0.db');
  const db = S.tuned(new S.DatabaseSync(S0));
  // On the split layout `instance_identity` lives in core.db; the census must see it by TABLE.
  db.exec('CREATE TABLE instance_identity (id INTEGER PRIMARY KEY, host_fingerprint TEXT)');
  db.prepare('INSERT INTO instance_identity VALUES (1, ?)').run('fp');
  db.close();
  const S1 = path.join(dir, 's1.db');
  fs.copyFileSync(S0, S1);
  const Tn = path.join(dir, 'tn.db');
  fs.copyFileSync(S0, Tn);
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const classes = { schema: 1, dbs: { 'core.db': { tables: { instance_identity: { id: 'plain', host_fingerprint: 'plain' } } } } };
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'core.db', classes, maps: S.expMaps(), stagingDir: staging });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);
  assert.deepEqual(result.crossRow, [{ table: 'instance_identity', reason: 'identity_carry' }]);
});

S.test('a kv-key collision travels as a CLOSURE table and T equals a fresh full run', (t) => {
  const dir = S.tmpDir(t);
  const kv = (file, extra) => {
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO kv_store VALUES (?, ?)').run(`${S.L}_provider`, 'v1');
    db.prepare('INSERT INTO kv_store VALUES (?, ?)').run('memda_provider', 'v1'); // the rewrite lands here
    if (extra) db.prepare('INSERT INTO kv_store VALUES (?, ?)').run(extra, 'v2');
    db.close();
    return file;
  };
  const S0 = kv(path.join(dir, 's0.db'), null);
  const S1 = kv(path.join(dir, 's1.db'), 'added');
  const classes = { schema: 1, dbs: { 'app.db': { tables: { kv_store: { key: 'kv-key', value: 'plain' } } } } };
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);
  assert.deepEqual(result.crossRow, [{ table: 'kv_store', reason: 'kv_resolution' }]);
  assert.deepEqual(result.closure.map((c) => c.table), ['kv_store']);
  assert.deepEqual(ptableState.tableState(Tn), ptableState.tableState(full));
});

S.test('re-applying the same delta to an already-updated T is idempotent (crash replay)', (t) => {
  const dir = S.tmpDir(t);
  // SHARED.Tn is already in its T_{n+1} state; copy it (the shared scenario must not be mutated) and
  // replay the same (S_n, S_n+1) delta onto the copy.
  const Tn = path.join(dir, 'tn.db');
  fs.copyFileSync(S.SHARED.Tn, Tn);
  const before = ptableState.tableState(Tn);
  const staging = path.join(dir, 'stage2');
  fs.mkdirSync(staging, { recursive: true });
  const again = S.syncDb({ oldSnap: S.SHARED.S0, newSnap: S.SHARED.S1, targetDb: Tn, dbFile: 'app.db', classes: S.SHARED.classes, maps: S.expMaps(), stagingDir: staging });
  assert.equal(again.mode, 'incremental', `replay returned ${again.mode}/${again.reason}`);
  assert.deepEqual(ptableState.tableState(Tn), before);
});

S.test('the delta-driven delete reaches T through its index (EXPLAIN QUERY PLAN: SEARCH, never SCAN)', (t) => {
  const dir = S.tmpDir(t);
  const mk = (file) => {
    fs.rmSync(file, { force: true });
    const db = new S.DatabaseSync(file);
    db.exec(`
      CREATE TABLE rw (id INTEGER PRIMARY KEY, tag TEXT);
      CREATE TABLE wr (k TEXT PRIMARY KEY, tag TEXT) WITHOUT ROWID;
      CREATE TABLE pk (k TEXT PRIMARY KEY, tag TEXT);
      CREATE TABLE uq (a TEXT NOT NULL, tag TEXT);
      CREATE UNIQUE INDEX uq_a ON uq(a);
    `);
    db.close();
    return file;
  };
  const T = mk(path.join(dir, 't.db'));
  const D = mk(path.join(dir, 'd.db'));
  const OD = mk(path.join(dir, 'od.db'));
  const db = new S.DatabaseSync(T);
  try {
    db.exec(`ATTACH DATABASE '${String(OD).replace(/'/g, "''")}' AS od`);
    db.exec(`ATTACH DATABASE '${String(D).replace(/'/g, "''")}' AS d`);
    const info = new Map(db.prepare('PRAGMA table_list').all().map((r) => [r.name, r]));
    const expected = { rw: 'rowid', wr: 'pk', pk: 'pk', uq: 'unique' };
    for (const name of Object.keys(expected)) {
      const entry = info.get(name);
      const key = S.tableKey(db, name, entry);
      assert.equal(key.kind, expected[name], `${name}: key kind`);
      const sql = S.deleteKeysSql({ target: name, key, wr: !!entry.wr });
      const details = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join('\n');
      assert.match(details, new RegExp(`SEARCH (main\\.)?${name} USING`), `${name}: T must be SEARCHed through its index:\n${sql}\n${details}`);
      assert.doesNotMatch(details, new RegExp(`SCAN (main\\.)?${name}\\b`), `${name}: T must never be SCANned:\n${sql}\n${details}`);
    }
  } finally {
    db.close();
  }
});

S.test('a row with a NULL declared primary key is updated in place and then deleted by key', (t) => {
  const dir = S.tmpDir(t);
  const build = (file, values) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec('CREATE TABLE pk (k TEXT PRIMARY KEY, tag TEXT, n INTEGER)');
    const stmt = db.prepare('INSERT INTO pk (k, tag, n) VALUES (?, ?, ?)');
    for (const row of values) stmt.run(...row);
    db.close();
    return file;
  };
  // SQLite allows NULL in a non-INTEGER PRIMARY KEY of a rowid table, and `=` never matches NULL. `k=`
  // would count the NULL-keyed row as an insert AND a delete and the delete would MISS it, leaving a
  // duplicate; the IS-join form (correction 1) matches it, so it is updated in place.
  const classes = { schema: 1, dbs: { 'app.db': { tables: { pk: { k: 'plain', tag: 'tag', n: 'plain' } } } } };
  const S0 = build(path.join(dir, 's0.db'), [[null, 'memda-a', 1], ['k2', 'plain', 2]]);
  const S1 = build(path.join(dir, 's1.db'), [[null, 'memda-a-updated', 1]]); // NULL key updated, k2 deleted
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.tables.pk, { key: { kind: 'pk', columns: ['k'] }, inserted: 0, updated: 1, deleted: 1, replaced: false });
  assert.deepEqual(ptableState.tableState(Tn), ptableState.tableState(full));
  const db = S.openRo(Tn);
  const nulls = S.rows(db, 'SELECT * FROM pk WHERE k IS NULL');
  const all = S.rows(db, 'SELECT * FROM pk');
  db.close();
  assert.equal(nulls.length, 1, 'the NULL-keyed row must be replaced, not duplicated');
  assert.deepEqual(all.map((r) => [r.k, r.tag, r.n]), [[null, 'memda-a-updated', 1]]);
});

// ------------------------------------------------------------------------------------------------
// correction 3 -- the FTS rebuild is restricted to the content tables IN THIS DELTA.
// ------------------------------------------------------------------------------------------------

// Two external-content FTS5 tables whose content the engine REWRITES (both are in plan.changes), with a
// sync-trigger set each; only the first content table differs between the two snapshots.
S.test('only the FTS table whose content table changed in THIS delta is rebuilt', (t) => {
  const dir = S.tmpDir(t);
  const build = (file, a, b) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec(`
      CREATE TABLE mem_a (id INTEGER PRIMARY KEY, body TEXT);
      CREATE TABLE mem_b (id INTEGER PRIMARY KEY, body TEXT);
      CREATE VIRTUAL TABLE a_fts USING fts5(body, content='mem_a', content_rowid='id');
      CREATE VIRTUAL TABLE b_fts USING fts5(body, content='mem_b', content_rowid='id');
      CREATE TRIGGER a_ai AFTER INSERT ON mem_a BEGIN INSERT INTO a_fts(rowid, body) VALUES (new.id, new.body); END;
      CREATE TRIGGER a_ad AFTER DELETE ON mem_a BEGIN INSERT INTO a_fts(a_fts, rowid, body) VALUES('delete', old.id, old.body); END;
      CREATE TRIGGER a_au AFTER UPDATE ON mem_a BEGIN INSERT INTO a_fts(a_fts, rowid, body) VALUES('delete', old.id, old.body); INSERT INTO a_fts(rowid, body) VALUES (new.id, new.body); END;
      CREATE TRIGGER b_ai AFTER INSERT ON mem_b BEGIN INSERT INTO b_fts(rowid, body) VALUES (new.id, new.body); END;
      CREATE TRIGGER b_ad AFTER DELETE ON mem_b BEGIN INSERT INTO b_fts(b_fts, rowid, body) VALUES('delete', old.id, old.body); END;
      CREATE TRIGGER b_au AFTER UPDATE ON mem_b BEGIN INSERT INTO b_fts(b_fts, rowid, body) VALUES('delete', old.id, old.body); INSERT INTO b_fts(rowid, body) VALUES (new.id, new.body); END;
    `);
    const put = (table, values) => {
      const stmt = db.prepare(`INSERT INTO ${S.q(table)} (id, body) VALUES (?, ?)`);
      for (const row of values) stmt.run(...row);
    };
    put('mem_a', a);
    put('mem_b', b);
    for (const [id, body] of a) db.prepare('INSERT INTO a_fts(rowid, body) VALUES (?, ?)').run(id, body);
    for (const [id, body] of b) db.prepare('INSERT INTO b_fts(rowid, body) VALUES (?, ?)').run(id, body);
    db.close();
    return file;
  };
  const tables = { mem_a: { id: 'plain', body: 'tag' }, mem_b: { id: 'plain', body: 'tag' } };
  const classes = { schema: 1, dbs: { 'app.db': { tables } } };
  const S0 = build(path.join(dir, 's0.db'), [[1, `${S.L}-alpha one`]], [[1, `${S.L}-beta one`]]);
  const S1 = build(path.join(dir, 's1.db'), [[1, `${S.L}-alpha two`]], [[1, `${S.L}-beta one`]]); // mem_b unchanged
  for (const r of S.openRo(S0).prepare("SELECT name FROM sqlite_master WHERE type='table' AND (sql LIKE '%VIRTUAL TABLE%' OR name LIKE '%_fts_%')").all()) tables[r.name] = 'derived';
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.ftsRebuilt, ['a_fts'], 'only the FTS over the changed content table is rebuilt');
  assert.deepEqual(ptableState.tableState(Tn), ptableState.tableState(full));
  for (const [table, token] of [['a_fts', 'alpha'], ['b_fts', 'beta']]) {
    assert.deepEqual(ptableState.ftsMatches(Tn, table, [token]), ptableState.ftsMatches(full, table, [token]), `${table} MATCH must agree`);
  }
});

// ------------------------------------------------------------------------------------------------
// the self-content FTS5 shape (no `content=`): the sync must never leave T with a stale index for it.
// ------------------------------------------------------------------------------------------------

// `CREATE VIRTUAL TABLE doc_fts USING fts5(body)` -- a self-content FTS5 table, the shape
// synthetic-home.js gives memories_fts / embedding_*_example. Its shadow tables are ordinary tables,
// and a freshly created FTS5 table already seeds doc_fts_data (the two structural rows, ids 1 and 10),
// so the delta DB's replayed `CREATE VIRTUAL TABLE` collides with the copied rows. The contract this
// pins: T is either synced EXACTLY, or the run declines (the caller then runs migrateDb) -- T is never
// left with an index that disagrees with T's own content rows.
S.test('a self-content FTS5 table is never silently mis-synced (exact, or a full-verdict fallback)', (t) => {
  const dir = S.tmpDir(t);
  const build = (file, docs, tag) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec('CREATE VIRTUAL TABLE doc_fts USING fts5(body)');
    db.exec('CREATE TABLE plain (id INTEGER PRIMARY KEY, tag TEXT)');
    db.prepare('INSERT INTO plain VALUES (1, ?)').run(tag);
    const st = db.prepare('INSERT INTO doc_fts (body) VALUES (?)');
    for (const doc of docs) st.run(doc);
    db.close();
    return file;
  };
  const tables = { plain: { id: 'plain', tag: 'tag' } };
  const S0 = build(path.join(dir, 's0.db'), ['memda alpha one', 'beta'], 'memda-x');
  const S1 = build(path.join(dir, 's1.db'), ['memda alpha two', 'beta', 'gamma'], 'memda-x');
  const seed = S.openRo(S0);
  for (const r of seed.prepare("SELECT name, sql FROM sqlite_master WHERE type='table'").all()) {
    if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql || '') || /_fts_/.test(r.name)) tables[r.name] = 'derived';
  }
  seed.close();
  const classes = { schema: 1, dbs: { 'app.db': { tables } } };
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const before = ptableState.tableState(Tn);
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  t.diagnostic(`self-content FTS5: mode=${result.mode} reason=${result.reason}`);
  const integrity = (file) => {
    const db = S.openRo(file);
    const out = db.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check);
    db.close();
    return out;
  };
  if (result.mode === 'incremental') {
    // If this path is ever made to work, it has to be exact -- index included.
    const full = path.join(dir, 'full.db');
    S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
    assert.deepEqual(ptableState.tableState(Tn), ptableState.tableState(full), 'T_{n+1} must equal migrateDb(S_{n+1})');
    assert.deepEqual(ptableState.ftsMatches(Tn, 'doc_fts', ['alpha', 'gamma']), ptableState.ftsMatches(full, 'doc_fts', ['alpha', 'gamma']));
    assert.deepEqual(integrity(Tn), ['ok']);
  } else {
    // Declined: nothing may have been written to T (a stale index would be silent corruption).
    assert.equal(result.mode, 'full');
    assert.deepEqual(ptableState.tableState(Tn), before, 'a declined run must leave T exactly as it was');
    assert.deepEqual(integrity(Tn), ['ok']);
  }
});

// ------------------------------------------------------------------------------------------------
// correction 4 -- cost evidence: the run scales with the CHANGED ROWS, not with the table size.
// ------------------------------------------------------------------------------------------------

// 200k rows with 1000 changed, plus an UNCHANGED 200k table carrying an FTS index. The claim is
// structural and deterministic -- exactly the changed rows land in the delta, the unchanged table lands
// in none, no FTS rebuild runs -- and three runs (unchanged / 1000-changed / 10000-changed) guard the
// cost shape by the ROW COUNTS the sync reports (`work`), not by wall-clock. 200k, not 1M: the row count
// buys nothing but wall-clock here (the same statements over 5x the rows), the table still stands 200x
// the 1000-row delta, and the file has a 60 s per-file hook timeout to fit under on a loaded box.
S.test('the delta scales with the changed rows, not the table size (200k rows)', (t) => {
  const dir = S.tmpDir(t);
  const N = 200000;
  // Build the whole fixture in ONE statement per table (a recursive CTE): 200k per-row JS calls would
  // cost more than the migration under test. The FTS triggers are installed AFTER the bulk load, then
  // the index is built once, as a migrated install has it.
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, tag TEXT, payload TEXT)');
    db.exec('CREATE TABLE still (id INTEGER PRIMARY KEY, body TEXT, payload TEXT)');
    db.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ${N})
      INSERT INTO big (id, tag, payload) SELECT x, CASE WHEN x % 1000 = 0 THEN 'memda-' || x ELSE 'plain' END, 'p' || x FROM c`);
    db.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ${N})
      INSERT INTO still (id, body, payload) SELECT x, CASE WHEN x % 1000 = 0 THEN 'memda-s' || x ELSE 'plain' END, 'p' || x FROM c`);
    db.exec(`
      CREATE VIRTUAL TABLE still_fts USING fts5(body, content='still', content_rowid='id');
      CREATE TRIGGER still_ai AFTER INSERT ON still BEGIN INSERT INTO still_fts(rowid, body) VALUES (new.id, new.body); END;
      CREATE TRIGGER still_ad AFTER DELETE ON still BEGIN INSERT INTO still_fts(still_fts, rowid, body) VALUES('delete', old.id, old.body); END;
      CREATE TRIGGER still_au AFTER UPDATE ON still BEGIN INSERT INTO still_fts(still_fts, rowid, body) VALUES('delete', old.id, old.body); INSERT INTO still_fts(rowid, body) VALUES (new.id, new.body); END;
      INSERT INTO still_fts(still_fts) VALUES('rebuild');
    `);
    db.close();
    return file;
  };
  // A copy of S_n with `every`-th row's classed tag changed: `mod = 200` -> exactly 1000 rows,
  // `mod = 20` -> exactly 10000 rows (10x the delta over the SAME table, so table size is held fixed
  // while the delta grows).
  const variant = (file, mod) => {
    fs.copyFileSync(S0, file);
    const db = S.tuned(new S.DatabaseSync(file));
    try { db.exec(`UPDATE big SET tag = 'memda-changed-' || id WHERE id % ${mod} = 0`); } finally { db.close(); }
    return file;
  };
  const classes = { schema: 1, dbs: { 'app.db': { tables: { big: { id: 'plain', tag: 'tag', payload: 'plain' }, still: { id: 'plain', body: 'tag', payload: 'plain' } } } } };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = variant(path.join(dir, 's1.db'), 200); // 1000 changed rows
  const S2 = variant(path.join(dir, 's2.db'), 20); // 10000 changed rows
  for (const r of S.openRo(S0).prepare("SELECT name FROM sqlite_master WHERE type='table' AND (sql LIKE '%VIRTUAL TABLE%' OR name LIKE '%_fts_%')").all()) classes.dbs['app.db'].tables[r.name] = 'derived';
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  // The three runs each MUTATE their target, so each gets its own copy of T_n.
  const target = (name) => { const p = path.join(dir, name); fs.copyFileSync(Tn, p); return p; };
  const sync = (newSnap, name) => {
    const staging = path.join(dir, `stage-${name}`);
    fs.mkdirSync(staging, { recursive: true });
    return S.syncDb({ oldSnap: S0, newSnap, targetDb: target(`${name}.db`), dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  };
  const r0 = sync(S0, 'unchanged'); // the fixed cost: schema gate + a diff that finds nothing
  const r1 = sync(S1, 'd1000');
  const r2 = sync(S2, 'd10000');
  const full = path.join(dir, 'full.db');
  const tFull = Date.now();
  S.migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: S.expMaps() });
  t.diagnostic(`200k rows: unchanged=${r0.ms}ms work=${JSON.stringify(r0.work)} 1000-changed=${r1.ms}ms work=${JSON.stringify(r1.work)} timings=${JSON.stringify(r1.timings)} 10000-changed=${r2.ms}ms work=${JSON.stringify(r2.work)} timings=${JSON.stringify(r2.timings)} full=${Date.now() - tFull}ms`);

  assert.equal(r0.mode, 'incremental', `${r0.mode}/${r0.reason}`);
  assert.deepEqual(Object.keys(r0.tables), [], 'nothing changed, so nothing is written');
  assert.equal(r1.mode, 'incremental', `${r1.mode}/${r1.reason}`);
  assert.deepEqual(r1.tables.big, { key: { kind: 'rowid', columns: ['rowid'] }, inserted: 0, updated: 1000, deleted: 0, replaced: false });
  assert.equal(r1.tables.still, undefined, 'the unchanged table must be in no delta, so T is never written for it');
  assert.equal(r2.tables.big.updated, 10000, 'exactly the changed rows travel');
  assert.equal(r2.tables.still, undefined, '10x more changed rows still never touches the unchanged table');
  assert.deepEqual(r1.ftsRebuilt, [], 'the unchanged content table must not be rebuilt');
  assert.deepEqual(r2.ftsRebuilt, [], 'the unchanged content table must not be rebuilt');
  for (const r of [r1, r2]) for (const [key, value] of Object.entries(r.timings)) assert.equal(typeof value, 'number', `timings.${key} is a number`);
  // The COST claim, asserted as WORK, not wall-clock. `work` is read straight off SQLite (`total_changes`
  // per connection): the rows the diff wrote into D / D_old, and the rows the apply wrote to T (one
  // delete-by-key plus one insert per changed row). Every count is a function of the CHANGED rows ALONE
  // -- the 200k-row `big` table and the 200k-row UNCHANGED `still` table add no term -- which is exactly
  // the "scales with the changed rows, not the table size" property the old millisecond ratio meant to
  // guard, but deterministic and load-independent. (That ratio flaked because `unchanged` never opens T
  // -- its delta is empty, so runPass returns before any apply -- while a changed run pays one commit
  // fsync; a single slow fsync could make the 1000-row run look ~8x the empty run on a loaded box.)
  assert.deepEqual(r0.work, { deltaRows: 0, deltaOldRows: 0, targetRows: 0 }, 'an empty delta reads/writes no row and never opens T');
  assert.deepEqual(r1.work, { deltaRows: 1000, deltaOldRows: 1000, targetRows: 2000 }, '1000 changed rows: exactly 1000 into D, 1000 into D_old, 2000 written to T -- nothing of the 200k table');
  assert.deepEqual(r2.work, { deltaRows: 10000, deltaOldRows: 10000, targetRows: 20000 }, '10x the changed rows is exactly 10x the work, still a function of the delta and never of the table size');
  // The two targets still agree over every row of both tables (compared in SQLite, not in JS).
  const T1 = path.join(dir, 'd1000.db');
  for (const table of ['big', 'still']) {
    const cols = table === 'big' ? ['id', 'tag', 'payload'] : ['id', 'body', 'payload'];
    assert.deepEqual(ptableState.sqlDiff(T1, full, table, cols), { onlyA: 0, onlyB: 0 }, `${table} must equal the full run`);
  }
});

S.test("the real-shaped brain's self-content FTS5 tables sync incrementally and equal a fresh full run", (t) => {
  const dir = S.tmpDir(t, 'sync-brain-');
  const f = S.buildRealShapedHome({ base: dir });
  const r = ptableState.brainRun(dir, f);

  // (a) NOTHING changed: the delta must be empty. The delta database used to carry the fts5 module's
  // own seeded shadow rows (`_data` ids 1 and 10, `_config`), so this case wrote the target for no
  // reason and left every FTS index "malformed".
  const quiet = r.sync();
  t.diagnostic(`unchanged brain: mode=${quiet.mode} reason=${quiet.reason}`);
  assert.equal(quiet.mode, 'incremental', `${quiet.mode}/${quiet.reason}`);
  assert.deepEqual(Object.keys(quiet.tables), [], 'an unchanged database is never written');
  assert.deepEqual(ptableState.integrityOf(r.Tn), ['ok']);

  // (b) A new memories row AND its FTS document: the self-content shadow tables move with it.
  const mdb = S.tuned(new S.DatabaseSync(f.brainPath));
  try {
    mdb.exec("INSERT INTO memories (source, subject, content, importance) VALUES ('example-source', 'third', 'third note', 3)");
    mdb.exec("INSERT INTO memories_fts (content) VALUES ('third note')");
  } finally {
    mdb.close();
  }
  r.resnap();
  const result = r.sync();
  t.diagnostic(`mutated brain: mode=${result.mode} reason=${result.reason} tables=${Object.keys(result.tables).join(',')}`);
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.equal(result.tables.memories && result.tables.memories.inserted, 1, 'the new memories row travels');
  assert.ok(result.tables.memories_fts_data, 'its FTS index blocks travel with it');
  assert.deepEqual(result.ftsRebuilt, [], 'a self-content FTS5 table is never rebuilt (the engine does not rebuild it either)');

  const full = path.join(dir, 'full.db');
  S.migrateDb({ srcPath: r.s1, dstPath: full, dbFile: r.dbFile, classes: r.classes, maps: r.brandMaps });
  ptableState.pinBrandMarker(r.Tn);
  ptableState.pinBrandMarker(full);
  assert.deepEqual(ptableState.deepState(r.Tn), ptableState.deepState(full), 'T_{n+1} must equal migrateDb(S_{n+1}) over EVERY table, virtual and shadow included');
  assert.deepEqual(ptableState.integrityOf(r.Tn), ['ok']);
  assert.deepEqual(ptableState.ftsMatches(r.Tn, 'memories_fts', ['third', 'plain']), ptableState.ftsMatches(full, 'memories_fts', ['third', 'plain']));
});

S.test('a virtual table this build cannot replay (rtree) makes the database full: virtual_unsupported', (t) => {
  const dir = S.tmpDir(t, 'sync-virtual-');
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    try {
      db.exec('CREATE TABLE plain (id INTEGER PRIMARY KEY, tag TEXT)');
      db.exec('CREATE VIRTUAL TABLE geo USING rtree(id, minx, maxx)');
      db.prepare('INSERT INTO plain VALUES (1, ?)').run('memda-x');
      db.prepare('INSERT INTO geo VALUES (1, 0, 1)').run();
    } finally {
      db.close();
    }
    return file;
  };
  // `geo` and its shadow tables are DECLARED (derived), so the plan has no refusal: the verdict has to
  // come from the module, not from the census.
  const classes = { schema: 1, dbs: { 'app.db': { tables: { plain: { id: 'plain', tag: 'tag' }, geo: 'derived' } } } };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db'));
  const seed = S.openRo(S0);
  try {
    for (const r of seed.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'geo\\_%' ESCAPE '\\'").all()) classes.dbs['app.db'].tables[r.name] = 'derived';
  } finally {
    seed.close();
  }
  const Tn = path.join(dir, 'tn.db');
  fs.copyFileSync(S0, Tn);
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'virtual_unsupported:geo', 'a non-fts5 module cannot be replayed or proven');
});

S.test('a failing apply rolls back INSIDE the transaction: T is left exactly as it was', (t) => {
  const dir = S.tmpDir(t, 'sync-rollback-');
  // The source carries an orphan (its writer ran with foreign_keys off): S_n has par1, S_n+1 does not,
  // while the unchanged child row still points at it. The apply deletes par1 from T with foreign_keys
  // OFF (no cascade), so the in-transaction foreign_key_check is the only thing that can catch it.
  const build = (file, par) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    try {
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('CREATE TABLE par (id TEXT PRIMARY KEY, tag TEXT)');
      db.exec('CREATE TABLE ch (rid INTEGER PRIMARY KEY, pid TEXT REFERENCES par(id), note TEXT)');
      const ins = db.prepare('INSERT INTO par (id, tag) VALUES (?, ?)');
      for (const row of par) ins.run(...row);
      db.prepare('INSERT INTO ch (rid, pid, note) VALUES (10, ?, ?)').run('par1', 'child-note');
    } finally {
      db.close();
    }
    return file;
  };
  const classes = { schema: 1, dbs: { 'app.db': { tables: { par: { id: 'plain', tag: 'tag' }, ch: { rid: 'plain', pid: 'plain', note: 'plain' } } } } };
  const S0 = build(path.join(dir, 's0.db'), [['par1', 'plain']]);
  const S1 = build(path.join(dir, 's1.db'), []); // par1 is gone; the child is unchanged
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const before = ptableState.deepState(Tn);
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  assert.throws(
    () => S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging }),
    /foreign_key_check failed/,
  );
  assert.deepEqual(ptableState.deepState(Tn), before, 'a failed apply rolls T back: no partial write is committed');
  assert.deepEqual(ptableState.integrityOf(Tn), ['ok']);
  const db = S.openRo(Tn);
  try {
    assert.deepEqual(S.rows(db, 'SELECT id, tag FROM par'), [{ id: 'par1', tag: 'plain' }], 'par1 survived the rollback');
  } finally {
    db.close();
  }
});

// ------------------------------------------------------------------------------------------------
// correction -- every open of a snapshot is read-only, so reading a STOPPED source
// (the `--final` case) never leaves a `-wal`/`-shm` beside it.
// ------------------------------------------------------------------------------------------------

S.test('syncDb over a WAL-mode source with { immutable: true } leaves the source directory listing unchanged', (t) => {
  const dir = S.tmpDir(t, 'sync-wal-');
  const srcDir = path.join(dir, 'src');
  fs.mkdirSync(srcDir);
  const listing = () => fs.readdirSync(srcDir).map((n) => `${n}:${fs.statSync(path.join(srcDir, n)).size}`).sort();
  // A two-table WAL pair is all this property needs: it is about HOW the source is opened (schema gate,
  // diff reader, planSnapshot, every ATTACH), not about the schema -- the full BASE/NEXT fixture's
  // syncDb is exercised by the tests above, and a whole extra run of it here was pure wall-clock.
  const walSnapshot = (file, tag) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, memda_url TEXT, tag TEXT)');
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO items VALUES (1, ?, ?)').run(`${FROM}/.memda/a.png`, tag);
    db.prepare('INSERT INTO settings VALUES (?, ?)').run('storage_brand', 'memda');
    db.exec('PRAGMA journal_mode = WAL'); // the file stays in WAL mode
    db.close();
    return file;
  };
  const classes = { schema: 1, dbs: { 'app.db': { tables: { items: { id: 'plain', memda_url: 'path', tag: 'tag' }, settings: { key: 'plain', value: 'plain' } } } } };
  const S0 = walSnapshot(path.join(srcDir, 's0.db'), 'memda-a');
  const S1 = walSnapshot(path.join(srcDir, 's1.db'), 'memda-b'); // the classed tag changed
  const clean = listing(); // the source directory as the operator left it

  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });

  // The DEFECT: a read-only-but-NOT-immutable read of a WAL source creates `-wal`/`-shm` beside it
  // (`mode=ro` alone does not stop it; only `immutable=1` does). Prove the fixture can show it, then
  // clear it. The run lands on the throwaway target and the immutable run below replays the same delta
  // onto it (the apply is idempotent), so the immutable run is the one under test.
  const plain = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  assert.equal(plain.mode, 'incremental', `${plain.mode}/${plain.reason}`);
  assert.notDeepEqual(listing(), clean, 'a plain read-only read is what leaves sidecars beside the source');
  for (const name of listing()) if (!clean.includes(name)) fs.rmSync(path.join(srcDir, name.split(':')[0]), { force: true });
  assert.deepEqual(listing(), clean, 'the fixture is back to a clean listing');

  // `immutable: true`: every open (schema gate, diff reader, planSnapshot, every ATTACH) is read-only
  // AND lock-free, so the source's own directory is untouched.
  const staged = path.join(dir, 'stage-immutable');
  fs.mkdirSync(staged, { recursive: true });
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staged, immutable: true });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(listing(), clean, 'immutable: the source directory is exactly as it was');
  assert.deepEqual(ptableState.integrityOf(Tn), ['ok']);
});

// ------------------------------------------------------------------------------------------------
// The scratch schema replay. D / D_old / cand are deleted and rebuilt on every pass, so their
// durability is worthless while their per-statement cost is not: autocommitted, a schema replay pays one
// journal write plus one fsync per DDL statement.
// ------------------------------------------------------------------------------------------------

// `synchronous` and `journal_mode` are CONNECTION settings, not properties of the file (probe
// on this box: a scratch connection set to OFF / MEMORY reads those back, and a fresh reopen of the same
// file reports the defaults 2 / 'delete' again), so the only honest place to assert what D / D_old really
// ran with is the LIVE connection `buildDelta` returns -- which is why it
// is exported alongside `openScratch`. The same run proves the replayed schema in D is the source's, by
// object name, and that a ROLLBACK still works on the MEMORY journal the fill and the engine's transform
// both rely on.
S.test('D / D_old are scratch connections (synchronous OFF, journal MEMORY) carrying the source schema', (t) => {
  const dir = S.tmpDir(t, 'sync-scratch-');
  const SCHEMA = `
    CREATE TABLE items (id INTEGER PRIMARY KEY, tag TEXT, body TEXT);
    CREATE INDEX items_tag ON items(tag);
    CREATE TABLE wr (slug TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID;
    CREATE VIEW v_items AS SELECT id FROM items;
    CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN SELECT new.id; END;
  `;
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec(SCHEMA);
    db.close();
    return file;
  };
  const snap = build(path.join(dir, 's0.db'));
  const next = build(path.join(dir, 's1.db')); // the same schema and no rows: nothing to fill

  // The ops `probeOps` would produce for this schema, hand-built to the SAME shape (no candidate map).
  const OP = {
    items: { key: { kind: 'rowid', columns: ['rowid'] }, columns: ['id', 'tag', 'body'], wr: false, rowidCols: ['rowid', 'id', 'tag', 'body'] },
    wr: { key: { kind: 'pk', columns: ['slug'] }, columns: ['slug', 'n'], wr: true, rowidCols: ['slug', 'n'] },
  };
  const ops = Object.entries(OP).map(([name, spec]) => ({
    source: name, target: name, key: spec.key, wr: spec.wr, columns: spec.columns,
    rowidCols: spec.rowidCols, replaced: false, cand: null, closureReason: null,
  }));

  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const deltaPath = path.join(workDir, 'delta.db');
  const oldPath = path.join(workDir, 'delta-old.db');
  const { d, od } = S.buildDelta(workDir, deltaPath, oldPath, next, snap, ops);
  try {
    for (const [name, conn] of [['D', d], ['D_old', od]]) {
      assert.equal(conn.prepare('PRAGMA synchronous').get().synchronous, 0, `${name}: synchronous must be OFF`);
      assert.equal(conn.prepare('PRAGMA journal_mode').get().journal_mode, 'memory', `${name}: journal_mode must be MEMORY (a ROLLBACK journal is kept, in memory)`);
      assert.equal(conn.prepare('PRAGMA foreign_keys').get().foreign_keys, 0, `${name}: foreign_keys must be OFF`);
      const names = conn.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => `${r.type}:${r.name}`);
      assert.deepEqual(names,
        ['index:items_tag', 'table:items', 'table:wr', 'trigger:items_ai', 'view:v_items'],
        `${name}: the replayed schema must be the source's, by name`);
    }
    // The MEMORY journal is a REAL rollback journal, and this ROLLBACK is the behaviour `writeValues`
    // and `rewriteDdlObjects` rely on for D -- the reason `journal_mode = MEMORY` was picked over `OFF`
    // (which SQLite documents as unable to guarantee the revert; a probe on this box showed this build
    // happens to revert an uncommitted transaction under OFF too, so the reason is the contract).
    d.exec('BEGIN');
    d.exec('CREATE TABLE scratch_probe (x INTEGER)');
    d.exec('ROLLBACK');
    assert.equal(d.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'scratch_probe'").get().n, 0, 'ROLLBACK must undo the write');
  } finally {
    d.close();
    od.close();
  }
});

// The FAILURE path of the transaction wrapper around the schema replay, the trigger/view
// recreation and the counter triggers. The rollback must be real (a MEMORY journal, not OFF) and the
// error must reach the caller unchanged, because runPass still classifies it.
S.test('the scratch transaction helper commits once, and ROLLBACKs and rethrows a failed body', (t) => {
  const dir = S.tmpDir(t, 'sync-scratch-txn-');
  const db = S.openScratch(path.join(dir, 'scratch.db'));
  try {
    S.inTransaction(db, () => { db.exec('CREATE TABLE kept (x INTEGER)'); });
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'kept'").get().n, 1, 'a successful body is committed');

    // A REAL SQLite failure (not a JS throw) inside the body: the transaction ends and NOTHING it wrote
    // survives -- autocommitted, the first CREATE would have stuck.
    assert.throws(() => S.inTransaction(db, () => {
      db.exec('CREATE TABLE dup (x INTEGER)');
      db.exec('CREATE TABLE dup (x INTEGER)'); // table dup already exists
    }), /already exists/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'dup'").get().n, 0, 'a failed body leaves nothing behind');

    // The connection is still usable: the rollback really closed the transaction.
    S.inTransaction(db, () => { db.exec('CREATE TABLE after (x INTEGER)'); });
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'after'").get().n, 1, 'the connection is usable after a rollback');
  } finally {
    db.close();
  }
});

// A no-change pass over 200 tables + 200 indexes replays 400 DDL statements into D AND 400 into
// D_old. Autocommitted, each statement pays its own sync; inside one transaction per scratch database
// the whole replay pays one. The bound below is deliberately generous and one-sided -- a load guard, not
// a benchmark: a per-statement commit shape misses it by a wide margin.
S.test('a no-change pass over a 200-table schema replays the whole schema in one transaction', (t) => {
  const dir = S.tmpDir(t, 'sync-schema-replay-');
  const TABLES = 200;
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = S.tuned(new S.DatabaseSync(file));
    db.exec('BEGIN');
    for (let i = 0; i < TABLES; i += 1) {
      db.exec(`CREATE TABLE t${i} (id INTEGER PRIMARY KEY, tag TEXT, body TEXT)`);
      db.exec(`CREATE INDEX idx_${i} ON t${i}(tag)`);
    }
    db.exec('COMMIT');
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db')); // the same schema, no rows: the pass is a no-change pass
  const tables = {};
  for (let i = 0; i < TABLES; i += 1) tables[`t${i}`] = { id: 'plain', tag: 'tag', body: 'plain' };
  const classes = { schema: 1, dbs: { 'app.db': { tables } } };
  const Tn = path.join(dir, 'tn.db');
  S.migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: S.expMaps() });
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });

  const started = Date.now();
  const result = S.syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: S.expMaps(), stagingDir: staging });
  const wallMs = Date.now() - started;
  t.diagnostic(`200 tables + 200 indexes, no change: timings=${JSON.stringify(result.timings)} wall=${wallMs}ms`);

  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(Object.keys(result.tables), [], 'a no-change pass writes nothing');
  assert.ok(result.timings.build < 5000, `the schema replay must cost milliseconds, not one fsync per statement: build=${result.timings.build}ms`);
});

// =================================================================================================
// An ADDITIVE schema change travels as a DELTA, not as a full render.
//
// A product upgrade that only ADDS an object -- two new indexes on the fixture table -- used to make
// BOTH gates fall back: the page delta (`page-delta-child.js`) and `syncDb`'s schema gate
// compare a sha256 over `sqlite_master` and treated ANY difference as fatal. `schemaDiff` answers the
// narrower question -- is this difference additive? -- and only a NOT-additive one keeps the fallback.
// =================================================================================================

// The base schema the cases work over: a rowid-alias table with a brand-tokened path column, the settings
// row the brand stamp writes, and room for `extra` DDL (an index on the base side, an upgrade on the
// new side). `memda_url` is the LEGACY spelling, so expMaps() renames it to `memda_url` on the way to
// T -- an additive change has to replay its own objects in THAT spelling.

S.ADDITIVE_ROWS = [[1, `${FROM}/.memda/a.png`, 'memda-tag', 'one'], [2, '/opt/b.png', 'plain', 'two'], [3, `${FROM}/.memda/c.png`, 'memda-tag', 'three']];

S.hasObject = (file, type, name) => {
  const db = S.openRo(file);
  try { return !!db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get(type, name); } finally { db.close(); }
};