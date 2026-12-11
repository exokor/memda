'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The apply's integrity / foreign-key proof must cost in proportion to what it
// touched). `db-delta.js`'s apply used to run `PRAGMA integrity_check` and `PRAGMA foreign_key_check`
// over the WHOLE target inside its transaction; those two statements then
// read every WRITTEN table in full -- including a large table the window touched a row or two of -- and
// the read-only tail of the apply dominated the pass. The proof is now ROW-SCOPED:
//   * the FOREIGN-KEY verdict, inside the transaction, examines only the rows THIS pass wrote (matched
//     by the same key the apply deletes by) plus the children their parent keys could orphan; the
//     whole-database form runs only when the written set is past half of T's tables;
//   * `PRAGMA integrity_check(<table>)` LEFT the transaction: the written tables (FTS tables expanded to
//     their SHADOW tables the writes land in) are NAMED in `checks.integrityDeferred` and proved later,
//     outside the pass, by the exported `integrityCheck({targetDb, tables})`.
// A WHOLE-REPLACED table is NOT an escape hatch: its own outgoing keys are still proved row by row, and
// only its FK CHILDREN (whose old keys its empty D_old cannot name) take a table-scoped child check --
// those tables are named in `checks.replacedFkTables` so the cost is visible. The result reports which
// form ran and how much it read (`out.checks`).
//
// Everything here is synthetic and made up: no real id, path or cell value appears, and nothing prints a
// cell value (table state is compared as JSON, never logged).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const maps = require('../lib/migrate/maps');
const engine = require('../lib/migrate/engine');
const { migrateDb } = require('../lib/migrate/engine');
const { MigrateRefusal } = engine;
const { syncDb, integrityCheck } = require('../lib/migrate/sync/db-delta');
// The switch door, the final pass's refusal path, the
// post-switch integrity step's own module, and the two state writers the switch day reads.
const { verifyMigrated } = require('../lib/migrate');
const { prepareFromStaged } = require('../lib/migrate/sync/from-staged');
const { writeState, writeBaseId, sealStatus } = require('../lib/migrate/sync/state');
const SW = require('../lib/cutover/switch');
const INTEG = require('../lib/cutover/integrity-step');
const { CURRENT, LEGACY } = require('../lib/brand');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');
const { tmpDir } = require('./helpers');

const FROM = '/Users/example-alice';
const TO = '/Users/example-bob';
const expMaps = () => maps.createMaps({ fromHome: FROM, toHome: TO });

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const openRo = (p) => new DatabaseSync(p, { readOnly: true });
const rows = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));
// A fixture/reader connection with SQLite's durability off: throwaway scratch under os.tmpdir().
const tuned = (db) => {
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
  return db;
};

// One database's LOGICAL state: every ordinary table's rows as sorted stable JSON strings over its
// declared columns (a virtual table's rows are its shadow tables'). Counts and hashes only.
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

function stagingOf(dir) {
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  return staging;
}

// The number of ordinary + shadow tables T carries, which is the denominator of the "past half of T"
// escape hatch. Virtual tables are not counted (integrity_check names their shadow b-trees instead).
function targetTableNames(file) {
  const db = openRo(file);
  try {
    return db.prepare('PRAGMA table_list').all()
      .filter((r) => (r.type === 'table' || r.type === 'shadow') && !r.name.startsWith('sqlite_'))
      .map((r) => r.name);
  } finally {
    db.close();
  }
}

// The number of rows one table holds, read on a throwaway readonly connection: the rollback check names
// a COUNT, never a cell value.
function countRows(file, table) {
  const db = openRo(file);
  try {
    return Number(db.prepare(`SELECT count(*) AS n FROM ${q(table)}`).get().n);
  } finally {
    db.close();
  }
}

// A self-contained copy of a migrated database (its WAL, if any, folded into the main file), so one page
// can be garbled under SQLite's feet without a `-wal` frame quietly supplying the real bytes.
function selfContainedCopy(src, dst) {
  fs.copyFileSync(src, dst);
  for (const suffix of ['-wal', '-shm']) if (fs.existsSync(`${src}${suffix}`)) fs.copyFileSync(`${src}${suffix}`, `${dst}${suffix}`);
  const db = new DatabaseSync(dst);
  try {
    db.exec('PRAGMA journal_mode = DELETE');
  } finally {
    db.close();
  }
  return dst;
}

// ------------------------------------------------------------------------------------------------
// a delta that writes 2 of 10 tables reports the scoped form; T equals a fresh full render
// ------------------------------------------------------------------------------------------------

// 10 ordinary tables. `p1` / `p2` are the two written tables; `c1` / `c3` declare a FOREIGN KEY into
// `p1` and `c2` into `p2`, so the scoped FOREIGN-KEY set is the two written parents PLUS their three
// unwritten children (a key change on a written parent can orphan a child this pass never wrote).
function buildTenTables(file, { p1, p2 }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE p1 (id INTEGER PRIMARY KEY, val TEXT);
    CREATE TABLE p2 (id INTEGER PRIMARY KEY, val TEXT);
    CREATE TABLE c1 (rid INTEGER PRIMARY KEY, p1_id INTEGER REFERENCES p1(id));
    CREATE TABLE c2 (rid INTEGER PRIMARY KEY, p2_id INTEGER REFERENCES p2(id));
    CREATE TABLE c3 (rid INTEGER PRIMARY KEY, p1_id INTEGER REFERENCES p1(id));
    CREATE TABLE d1 (id INTEGER PRIMARY KEY, val TEXT);
    CREATE TABLE d2 (id INTEGER PRIMARY KEY, val TEXT);
    CREATE TABLE d3 (id INTEGER PRIMARY KEY, val TEXT);
    CREATE TABLE d4 (id INTEGER PRIMARY KEY, val TEXT);
    CREATE TABLE d5 (id INTEGER PRIMARY KEY, val TEXT);
  `);
  db.prepare('INSERT INTO p1 VALUES (?, ?)').run(1, p1);
  db.prepare('INSERT INTO p2 VALUES (?, ?)').run(1, p2);
  db.prepare('INSERT INTO c1 VALUES (?, ?)').run(1, 1);
  db.prepare('INSERT INTO c2 VALUES (?, ?)').run(1, 1);
  db.prepare('INSERT INTO c3 VALUES (?, ?)').run(1, 1);
  for (const name of ['d1', 'd2', 'd3', 'd4', 'd5']) db.prepare(`INSERT INTO ${name} VALUES (?, ?)`).run(1, 'keep');
  db.close();
  return file;
}

const TEN_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        p1: { id: 'plain', val: 'plain' },
        p2: { id: 'plain', val: 'plain' },
        c1: { rid: 'plain', p1_id: 'plain' },
        c2: { rid: 'plain', p2_id: 'plain' },
        c3: { rid: 'plain', p1_id: 'plain' },
        d1: { id: 'plain', val: 'plain' },
        d2: { id: 'plain', val: 'plain' },
        d3: { id: 'plain', val: 'plain' },
        d4: { id: 'plain', val: 'plain' },
        d5: { id: 'plain', val: 'plain' },
      },
    },
  },
};

test('a 2-of-10 delta reports scope tables with the written tables plus their FK children', (t) => {
  const dir = tmpDir(t);
  const S0 = buildTenTables(path.join(dir, 's0.db'), { p1: 'a0', p2: 'b0' });
  const S1 = buildTenTables(path.join(dir, 's1.db'), { p1: 'a1', p2: 'b1' });
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: TEN_CLASSES, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes: TEN_CLASSES, maps: expMaps() });
  const before = tableState(Tn);
  const result = syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: TEN_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) });

  t.diagnostic(`mode=${result.mode} reason=${result.reason} checks=${JSON.stringify(result.checks)}`);
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(Object.keys(result.tables).sort(), ['p1', 'p2'], 'exactly the two changed tables are written');
  assert.equal(result.checks.scope, 'rows', 'a 2-of-10 delta proves only the rows it wrote');
  assert.deepEqual(result.checks.integrityDeferred, ['p1', 'p2'], 'the written tables are named for the deferred integrity check');
  assert.equal(result.checks.fkRows, 2, 'one written row per changed table is all the FK proof examines');
  assert.deepEqual(result.checks.replacedFkTables, [], 'nothing was replaced whole');
  assert.equal(typeof result.checks.fkMs, 'number');
  assert.equal(targetTableNames(Tn).length, 10, 'the fixture really has 10 ordinary tables');
  assert.deepEqual(tableState(Tn), tableState(full), 'T must equal a fresh full render of S_n+1');
  assert.notDeepEqual(tableState(Tn), before, 'the pass really moved the two changed rows');
});

// ------------------------------------------------------------------------------------------------
// an orphaned UNWRITTEN FK child fails the scoped foreign_key_check(child); T rolls back
// ------------------------------------------------------------------------------------------------

// `par` (TEXT primary key) is rewritten (its only row is deleted). The child `ch` references it but is
// NOT in the delta, so only the scoped FOREIGN-KEY child set can name it. Eight filler tables keep the
// written set well under half of T, so the failure must come from the SCOPED form.
function buildOrphan(file, { parents }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE par (id TEXT PRIMARY KEY, tag TEXT);
    CREATE TABLE ch (rid INTEGER PRIMARY KEY, pid TEXT REFERENCES par(id), note TEXT);
  `);
  const ins = db.prepare('INSERT INTO par (id, tag) VALUES (?, ?)');
  for (const row of parents) ins.run(...row);
  db.prepare('INSERT INTO ch (rid, pid, note) VALUES (10, ?, ?)').run('par1', 'child-note');
  for (let i = 1; i <= 8; i += 1) {
    db.exec(`CREATE TABLE f${i} (id INTEGER PRIMARY KEY, val TEXT)`);
    db.prepare(`INSERT INTO f${i} VALUES (1, 'keep')`).run();
  }
  db.close();
  return file;
}

const ORPHAN_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        par: { id: 'plain', tag: 'plain' },
        ch: { rid: 'plain', pid: 'plain', note: 'plain' },
        f1: { id: 'plain', val: 'plain' },
        f2: { id: 'plain', val: 'plain' },
        f3: { id: 'plain', val: 'plain' },
        f4: { id: 'plain', val: 'plain' },
        f5: { id: 'plain', val: 'plain' },
        f6: { id: 'plain', val: 'plain' },
        f7: { id: 'plain', val: 'plain' },
        f8: { id: 'plain', val: 'plain' },
      },
    },
  },
};

test('a deleted parent orphaned in an unwritten child fails foreign_key_check(child) and rolls back', (t) => {
  const dir = tmpDir(t);
  const S0 = buildOrphan(path.join(dir, 's0.db'), { parents: [['par1', 'plain']] });
  const S1 = buildOrphan(path.join(dir, 's1.db'), { parents: [] }); // par1 is gone; ch is unchanged
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: ORPHAN_CLASSES, maps: expMaps() });
  const before = tableState(Tn);
  // The scoped form names the CHILD it checked, never a bare whole-database verdict: `par` is written,
  // `ch` is its unwritten referenced child.
  assert.throws(
    () => syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: ORPHAN_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) }),
    (error) => /foreign_key_check failed/.test(error.message) && /\(ch\)/.test(error.message),
    'the scoped check names the orphaned child',
  );
  assert.deepEqual(tableState(Tn), before, 'a rolled-back apply leaves T untouched');
});

// ------------------------------------------------------------------------------------------------
// a whole-replaced table is just another written table -- the verdict stays scoped
// ------------------------------------------------------------------------------------------------

// `nokey` has no PRIMARY KEY and no non-partial NOT NULL UNIQUE index, so its key is `none`: any
// difference replaces the whole table (all rows into D). That writes only this table (and its indexes),
// so it must stay in the SCOPED set, never fall back to the whole-database form.
function buildWhole(file, { extra }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE nokey (a TEXT, b TEXT);
    CREATE TABLE par (id INTEGER PRIMARY KEY, v TEXT);
    CREATE TABLE ch (rid INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par(id));
  `);
  db.prepare('INSERT INTO nokey VALUES (?, ?)').run('a', 'x');
  if (extra) db.prepare('INSERT INTO nokey VALUES (?, ?)').run('b', 'y');
  db.prepare('INSERT INTO par VALUES (1, ?)').run('p');
  db.prepare('INSERT INTO ch VALUES (1, 1)').run();
  for (let i = 1; i <= 7; i += 1) {
    db.exec(`CREATE TABLE g${i} (id INTEGER PRIMARY KEY, val TEXT)`);
    db.prepare(`INSERT INTO g${i} VALUES (1, 'keep')`).run();
  }
  db.close();
  return file;
}

const WHOLE_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        nokey: { a: 'plain', b: 'plain' },
        par: { id: 'plain', v: 'plain' },
        ch: { rid: 'plain', par_id: 'plain' },
        g1: { id: 'plain', val: 'plain' },
        g2: { id: 'plain', val: 'plain' },
        g3: { id: 'plain', val: 'plain' },
        g4: { id: 'plain', val: 'plain' },
        g5: { id: 'plain', val: 'plain' },
        g6: { id: 'plain', val: 'plain' },
        g7: { id: 'plain', val: 'plain' },
      },
    },
  },
};

test('a whole-replaced table stays in the scoped verdict', (t) => {
  const dir = tmpDir(t);
  const S0 = buildWhole(path.join(dir, 's0.db'), { extra: false });
  const S1 = buildWhole(path.join(dir, 's1.db'), { extra: true });
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: WHOLE_CLASSES, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes: WHOLE_CLASSES, maps: expMaps() });
  const result = syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: WHOLE_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) });

  t.diagnostic(`mode=${result.mode} reason=${result.reason} checks=${JSON.stringify(result.checks)}`);
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(Object.keys(result.tables).sort(), ['nokey'], 'only the keyless table is written');
  assert.equal(result.tables.nokey.replaced, true, 'a keyless table with a difference is replaced whole');
  assert.equal(result.checks.scope, 'rows', 'a whole-table replace writes one table, so the verdict stays row-scoped');
  // The replaced table is the ONLY thing this apply wrote, and it declares no FK CHILD of its own (ch
  // references par, which this pass never wrote), so no parent took the table-scoped child check.
  assert.deepEqual(result.checks.integrityDeferred, ['nokey'], 'the whole-replaced table is the one written table');
  assert.deepEqual(result.checks.replacedFkTables, [], 'nokey has no FK child, so no table-scoped child check ran');
  assert.equal(result.checks.fkRows, 2, 'both replaced rows are in the delta');
  assert.deepEqual(tableState(Tn), tableState(full), 'T must equal a fresh full render of S_n+1');
});

// ------------------------------------------------------------------------------------------------
// shape D (unlisted): the "past half of T" escape hatch, with no whole-table replace at all
// ------------------------------------------------------------------------------------------------

test('shape D: a written set past half of T makes the verdict scope whole', (t) => {
  const dir = tmpDir(t);
  const build = (file, val) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY, val TEXT); CREATE TABLE t2 (id INTEGER PRIMARY KEY, val TEXT); CREATE TABLE t3 (id INTEGER PRIMARY KEY, val TEXT)');
    for (const name of ['t1', 't2', 't3']) db.prepare(`INSERT INTO ${name} VALUES (1, ?)`).run(val);
    db.close();
    return file;
  };
  const classes = { schema: 1, dbs: { 'app.db': { tables: { t1: { id: 'plain', val: 'plain' }, t2: { id: 'plain', val: 'plain' }, t3: { id: 'plain', val: 'plain' } } } } };
  const S0 = build(path.join(dir, 's0.db'), 'a');
  const S1 = build(path.join(dir, 's1.db'), 'b');
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(), stagingDir: stagingOf(dir) });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(Object.keys(result.tables).sort(), ['t1', 't2', 't3'], 'all three tables are written');
  assert.equal(result.checks.scope, 'whole', '3 written of 3 tables is past half of T');
  assert.equal(result.checks.fkRows, null, 'the whole-database FK form is not row-scoped, so it reports no row count');
  assert.equal(result.checks.integrityDeferred.length, 3, 'the whole-database form still names the three written tables');
});

// ------------------------------------------------------------------------------------------------
// shape E (unlisted): a rebuilt FTS index contributes its SHADOW tables to the scoped integrity set
// ------------------------------------------------------------------------------------------------

test('shape E: a rebuilt FTS index counts its shadow tables in the scoped verdict', (t) => {
  const dir = tmpDir(t);
  const build = (file, tag) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, tag TEXT, body TEXT)');
    db.exec("CREATE VIRTUAL TABLE items_fts USING fts5(body, content='items', content_rowid='id')");
    db.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')");
    db.prepare('INSERT INTO items VALUES (1, ?, ?)').run(tag, 'hello');
    db.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')");
    for (let i = 1; i <= 10; i += 1) {
      db.exec(`CREATE TABLE r${i} (id INTEGER PRIMARY KEY, val TEXT)`);
      db.prepare(`INSERT INTO r${i} VALUES (1, 'keep')`).run();
    }
    db.close();
    return file;
  };
  const classes = { schema: 1, dbs: { 'app.db': { tables: { items: { id: 'plain', tag: 'tag', body: 'plain' } } } } };
  for (let i = 1; i <= 10; i += 1) classes.dbs['app.db'].tables[`r${i}`] = { id: 'plain', val: 'plain' };
  const S0 = build(path.join(dir, 's0.db'), 'memda-one');
  const S1 = build(path.join(dir, 's1.db'), 'memda-two');
  // Declare the virtual table and its shadow tables derived, exactly as the real manifest does.
  for (const r of openRo(S0).prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name = 'items_fts' OR name LIKE 'items_fts\\_%' ESCAPE '\\')").all()) classes.dbs['app.db'].tables[r.name] = 'derived';
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  const shadows = targetTableNames(Tn).filter((name) => name.startsWith('items_fts_'));
  const result = syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(), stagingDir: stagingOf(dir) });

  t.diagnostic(`shape E: mode=${result.mode} reason=${result.reason} ftsRebuilt=${result.ftsRebuilt} checks=${JSON.stringify(result.checks)}`);
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.ftsRebuilt, ['items_fts'], 'the content table changed, so the index is rebuilt');
  assert.ok(shadows.length >= 3, 'the fts5 module really created shadow tables');
  assert.equal(result.checks.scope, 'rows', 'the written set is well under half of T');
  assert.equal(result.checks.integrityDeferred.length, 1 + shadows.length, 'the written table plus every shadow table it wrote');
  assert.deepEqual(tableState(Tn), tableState(full), 'T must equal a fresh full render of S_n+1');
});

// ------------------------------------------------------------------------------------------------
// shape F (unlisted): the brand-marker tables the apply stamps are part of the written set
// ------------------------------------------------------------------------------------------------

test('shape F: the brand-marker tables the apply stamps count as written', (t) => {
  const dir = tmpDir(t);
  const build = (file, val) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE brain_metadata (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
      CREATE TABLE t1 (id INTEGER PRIMARY KEY, val TEXT);
    `);
    db.prepare('INSERT INTO t1 VALUES (1, ?)').run(val);
    for (let i = 1; i <= 6; i += 1) {
      db.exec(`CREATE TABLE f${i} (id INTEGER PRIMARY KEY, val TEXT)`);
      db.prepare(`INSERT INTO f${i} VALUES (1, 'keep')`).run();
    }
    db.close();
    return file;
  };
  const classes = {
    schema: 1,
    dbs: {
      'app.db': {
        tables: {
          settings: { key: 'plain', value: 'plain' },
          brain_metadata: { key: 'plain', value: 'plain', updated_at: 'plain' },
          t1: { id: 'plain', val: 'plain' },
          f1: { id: 'plain', val: 'plain' },
          f2: { id: 'plain', val: 'plain' },
          f3: { id: 'plain', val: 'plain' },
          f4: { id: 'plain', val: 'plain' },
          f5: { id: 'plain', val: 'plain' },
          f6: { id: 'plain', val: 'plain' },
        },
      },
    },
  };
  const S0 = build(path.join(dir, 's0.db'), 'a');
  const S1 = build(path.join(dir, 's1.db'), 'b');
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(), stagingDir: stagingOf(dir) });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.equal(result.checks.scope, 'rows', '9 tables, 3 written');
  assert.deepEqual(result.checks.integrityDeferred, ['brain_metadata', 'settings', 't1'], 'the changed table plus the two brand-marker tables the apply stamps');
});

// ------------------------------------------------------------------------------------------------
// shape G (unlisted): a WRITTEN child with a dangling FK is caught by the scoped check on itself
// ------------------------------------------------------------------------------------------------

// The mirror of the deleted-parent case: here the WRITTEN table is the child. `kid` gains a row whose `pid` names no
// parent, and the source is built invalid on purpose (the same pragma-off trick migrate-sync-upsert.js
// uses), so the scoped `foreign_key_check(kid)` on the written child is the only verdict that can fire.
function buildWrittenChild(file, rows_) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE par (id TEXT PRIMARY KEY, tag TEXT);
    CREATE TABLE kid (rid INTEGER PRIMARY KEY, pid TEXT NOT NULL REFERENCES par(id), note TEXT);
  `);
  db.prepare('INSERT INTO par VALUES (?, ?)').run('p1', 'plain');
  const ins = db.prepare('INSERT INTO kid VALUES (?, ?, ?)');
  for (const row of rows_) ins.run(...row);
  for (let i = 1; i <= 8; i += 1) {
    db.exec(`CREATE TABLE f${i} (id INTEGER PRIMARY KEY, val TEXT)`);
    db.prepare(`INSERT INTO f${i} VALUES (1, 'keep')`).run();
  }
  db.close();
  return file;
}

const WRITTEN_CHILD_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        par: { id: 'plain', tag: 'plain' },
        kid: { rid: 'plain', pid: 'plain', note: 'plain' },
        f1: { id: 'plain', val: 'plain' },
        f2: { id: 'plain', val: 'plain' },
        f3: { id: 'plain', val: 'plain' },
        f4: { id: 'plain', val: 'plain' },
        f5: { id: 'plain', val: 'plain' },
        f6: { id: 'plain', val: 'plain' },
        f7: { id: 'plain', val: 'plain' },
        f8: { id: 'plain', val: 'plain' },
      },
    },
  },
};

// ------------------------------------------------------------------------------------------------
// shape H (unlisted): a row removed THROUGH a whole-replaced parent still orphans its unwritten child,
// and the scoped verdict catches it (the replaced table is in the checked set, and so is its FK child)
// ------------------------------------------------------------------------------------------------

// `pr` is a valid FOREIGN-KEY parent (a nullable UNIQUE column is a legal parent key) but carries no
// DECLARED key, so `tableKey` calls it `none` and ANY difference replaces it whole -- the whole-replaced
// path. It is deliberately NOT a closure seed: a closure seed would pull its FK child into its closure
// and WRITE that child, and the case under test needs a child this pass never wrote.
function buildReplacedParent(file, { keepSecond }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE pr (code TEXT UNIQUE, v TEXT);
    CREATE TABLE ch (rid INTEGER PRIMARY KEY, pcode TEXT REFERENCES pr(code), note TEXT);
  `);
  const insPr = db.prepare('INSERT INTO pr (code, v) VALUES (?, ?)');
  insPr.run('pr1', 'one');
  if (keepSecond) insPr.run('pr2', 'two');
  db.prepare('INSERT INTO ch (rid, pcode, note) VALUES (10, ?, ?)').run('pr1', 'one-note');
  db.prepare('INSERT INTO ch (rid, pcode, note) VALUES (11, ?, ?)').run('pr2', 'two-note');
  for (let i = 1; i <= 8; i += 1) {
    db.exec(`CREATE TABLE f${i} (id INTEGER PRIMARY KEY, val TEXT)`);
    db.prepare(`INSERT INTO f${i} VALUES (1, 'keep')`).run();
  }
  db.close();
  return file;
}

const REPLACED_PARENT_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        pr: { code: 'plain', v: 'plain' },
        ch: { rid: 'plain', pcode: 'plain', note: 'plain' },
        f1: { id: 'plain', val: 'plain' },
        f2: { id: 'plain', val: 'plain' },
        f3: { id: 'plain', val: 'plain' },
        f4: { id: 'plain', val: 'plain' },
        f5: { id: 'plain', val: 'plain' },
        f6: { id: 'plain', val: 'plain' },
        f7: { id: 'plain', val: 'plain' },
        f8: { id: 'plain', val: 'plain' },
      },
    },
  },
};

test('shape H: a row removed through a whole-replaced parent orphans an unwritten child, and the scoped check still fails', (t) => {
  const dir = tmpDir(t);
  const S0 = buildReplacedParent(path.join(dir, 's0.db'), { keepSecond: true });
  const S1 = buildReplacedParent(path.join(dir, 's1.db'), { keepSecond: false }); // pr2 is gone; ch is unchanged
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: REPLACED_PARENT_CLASSES, maps: expMaps() });
  const before = tableState(Tn);
  // `ch` is NOT in the delta, so only the scoped FOREIGN-KEY child set can name it -- and it is in that
  // set solely because the replaced `pr` was written. The verdict must be scoped, and it must still fail.
  assert.throws(
    () => syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: REPLACED_PARENT_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) }),
    (error) => /foreign_key_check failed/.test(error.message) && /\(ch\)/.test(error.message),
    'the scoped check names the unwritten child the whole-replaced parent orphaned',
  );
  assert.deepEqual(tableState(Tn), before, 'a rolled-back apply leaves T untouched');
});

test('shape G: a written child with a dangling FK fails foreign_key_check on itself and rolls back', (t) => {
  const dir = tmpDir(t);
  const S0 = buildWrittenChild(path.join(dir, 's0.db'), [[1, 'p1', 'v1']]);
  const S1 = buildWrittenChild(path.join(dir, 's1.db'), [[1, 'p1', 'v1'], [2, 'p2', 'v2']]); // row 2 dangles
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: WRITTEN_CHILD_CLASSES, maps: expMaps() });
  const before = tableState(Tn);
  assert.throws(
    () => syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: WRITTEN_CHILD_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) }),
    (error) => /foreign_key_check failed/.test(error.message) && /\(kid\)/.test(error.message),
    'the scoped check names the written child',
  );
  assert.deepEqual(tableState(Tn), before, 'a rolled-back apply leaves T untouched');
});

// ================================================================================================
// The FOREIGN-KEY proof is ROW-SCOPED, and the integrity check left the transaction
// ================================================================================================

// a child row the delta INSERTS whose parent T does not hold is a dangling FK the row-scoped
// CHILD check must name. The written child is the offending table, so the failure names it, and the
// apply rolls back. The very same inserted row passes once its parent is in the delta too.
function buildChildInsert(file, { par, kid }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE par (id INTEGER PRIMARY KEY, tag TEXT);
    CREATE TABLE kid (rid INTEGER PRIMARY KEY, pid INTEGER NOT NULL REFERENCES par(id), note TEXT);
  `);
  const insPar = db.prepare('INSERT INTO par (id, tag) VALUES (?, ?)');
  for (const row of par) insPar.run(...row);
  const insKid = db.prepare('INSERT INTO kid (rid, pid, note) VALUES (?, ?, ?)');
  for (const row of kid) insKid.run(...row);
  for (let i = 1; i <= 8; i += 1) {
    db.exec(`CREATE TABLE f${i} (id INTEGER PRIMARY KEY, val TEXT)`);
    db.prepare(`INSERT INTO f${i} VALUES (1, 'keep')`).run();
  }
  db.close();
  return file;
}

const CHILD_INSERT_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        par: { id: 'plain', tag: 'plain' },
        kid: { rid: 'plain', pid: 'plain', note: 'plain' },
        f1: { id: 'plain', val: 'plain' },
        f2: { id: 'plain', val: 'plain' },
        f3: { id: 'plain', val: 'plain' },
        f4: { id: 'plain', val: 'plain' },
        f5: { id: 'plain', val: 'plain' },
        f6: { id: 'plain', val: 'plain' },
        f7: { id: 'plain', val: 'plain' },
        f8: { id: 'plain', val: 'plain' },
      },
    },
  },
};

test('a written child row whose parent T lacks fails the row-scoped check, and rolls back', (t) => {
  const dir = tmpDir(t);
  const S0 = buildChildInsert(path.join(dir, 's0.db'), { par: [[1, 'a']], kid: [[1, 1, 'n1']] });
  const Sbad = buildChildInsert(path.join(dir, 'sbad.db'), { par: [[1, 'a']], kid: [[1, 1, 'n1'], [2, 99, 'dangling']] });
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: CHILD_INSERT_CLASSES, maps: expMaps() });
  const before = tableState(Tn);
  assert.throws(
    () => syncDb({ oldSnap: S0, newSnap: Sbad, targetDb: Tn, dbFile: 'app.db', classes: CHILD_INSERT_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) }),
    (error) => /foreign_key_check failed/.test(error.message) && /\(kid\)/.test(error.message),
    'the row-scoped CHILD check names the written child whose parent is absent',
  );
  assert.equal(countRows(Tn, 'kid'), 1, 'the rolled-back apply left exactly the one row T held');
  assert.deepEqual(tableState(Tn), before, 'T is exactly what it was before the failed pass');

  // The SAME inserted row passes once its parent is present in the delta.
  const Sgood = buildChildInsert(path.join(dir, 'sgood.db'), { par: [[1, 'a'], [99, 'p']], kid: [[1, 1, 'n1'], [2, 99, 'ok']] });
  const Tn2 = path.join(dir, 'tn2.db');
  migrateDb({ srcPath: S0, dstPath: Tn2, dbFile: 'app.db', classes: CHILD_INSERT_CLASSES, maps: expMaps() });
  const good = syncDb({ oldSnap: S0, newSnap: Sgood, targetDb: Tn2, dbFile: 'app.db', classes: CHILD_INSERT_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) });
  assert.equal(good.mode, 'incremental', `${good.mode}/${good.reason}`);
  assert.equal(good.checks.scope, 'rows');
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: Sgood, dstPath: full, dbFile: 'app.db', classes: CHILD_INSERT_CLASSES, maps: expMaps() });
  assert.deepEqual(tableState(Tn2), tableState(full), 'the passing pass equals a fresh full render of S_n+1');
});

// the delta DELETES a parent row that an UNCHANGED child row in T still references. The child
// is not in the delta, so only the row-scoped PARENT side (the old parent keys that no longer exist) can
// name it. The pass fails and T is unchanged.
function buildDeletedParent(file, { par }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE par (id INTEGER PRIMARY KEY, tag TEXT);
    CREATE TABLE ch (rid INTEGER PRIMARY KEY, pid INTEGER REFERENCES par(id), note TEXT);
  `);
  const insPar = db.prepare('INSERT INTO par (id, tag) VALUES (?, ?)');
  for (const row of par) insPar.run(...row);
  const insCh = db.prepare('INSERT INTO ch (rid, pid, note) VALUES (?, ?, ?)');
  for (const row of [[10, 1, 'one'], [11, 2, 'two']]) insCh.run(...row);
  for (let i = 1; i <= 8; i += 1) {
    db.exec(`CREATE TABLE f${i} (id INTEGER PRIMARY KEY, val TEXT)`);
    db.prepare(`INSERT INTO f${i} VALUES (1, 'keep')`).run();
  }
  db.close();
  return file;
}

const DELETED_PARENT_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        par: { id: 'plain', tag: 'plain' },
        ch: { rid: 'plain', pid: 'plain', note: 'plain' },
        f1: { id: 'plain', val: 'plain' },
        f2: { id: 'plain', val: 'plain' },
        f3: { id: 'plain', val: 'plain' },
        f4: { id: 'plain', val: 'plain' },
        f5: { id: 'plain', val: 'plain' },
        f6: { id: 'plain', val: 'plain' },
        f7: { id: 'plain', val: 'plain' },
        f8: { id: 'plain', val: 'plain' },
      },
    },
  },
};

test('a deleted parent orphaned in an unchanged child fails the row-scoped PARENT check and rolls back', (t) => {
  const dir = tmpDir(t);
  const S0 = buildDeletedParent(path.join(dir, 's0.db'), { par: [[1, 'a'], [2, 'b']] });
  const S1 = buildDeletedParent(path.join(dir, 's1.db'), { par: [[1, 'a']] }); // par2 is gone; ch is unchanged
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: DELETED_PARENT_CLASSES, maps: expMaps() });
  const before = tableState(Tn);
  assert.throws(
    () => syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: DELETED_PARENT_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) }),
    (error) => /foreign_key_check failed/.test(error.message) && /\(ch\)/.test(error.message),
    'the row-scoped PARENT check names the unchanged child the deleted parent orphaned',
  );
  assert.equal(countRows(Tn, 'par'), 2, 'the rolled-back apply left both parent rows');
  assert.deepEqual(tableState(Tn), before, 'T is exactly what it was before the failed pass');
});

// the proof reads only the delta. A 50,000-row table with a ONE-row change reports scope rows
// and a one-row `fkRows`, so an unchanged row of that table is never read (the older form read all
// 50,000 through `foreign_key_check(<table>)`).
test('a one-row change in a 50k-row table proves only that one row', (t) => {
  const dir = tmpDir(t);
  const build = (file, extra) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE o1 (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE o2 (id INTEGER PRIMARY KEY, v TEXT)');
    db.exec('BEGIN');
    const ins = db.prepare('INSERT INTO big (id, v) VALUES (?, ?)');
    for (let i = 0; i < 50000; i += 1) ins.run(i, `row-${i}`);
    if (extra) ins.run(50000, 'row-50000');
    db.exec('COMMIT');
    db.prepare('INSERT INTO o1 VALUES (1, ?)').run('keep');
    db.prepare('INSERT INTO o2 VALUES (1, ?)').run('keep');
    db.close();
    return file;
  };
  const classes = {
    schema: 1,
    dbs: { 'app.db': { tables: { big: { id: 'plain', v: 'plain' }, o1: { id: 'plain', v: 'plain' }, o2: { id: 'plain', v: 'plain' } } } },
  };
  const S0 = build(path.join(dir, 's0.db'), false);
  const S1 = build(path.join(dir, 's1.db'), true);
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(), stagingDir: stagingOf(dir) });

  t.diagnostic(`checks=${JSON.stringify(result.checks)}`);
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.equal(countRows(Tn, 'big'), 50001, 'the large table really was written');
  assert.equal(result.checks.scope, 'rows', 'one written table of three is well under half of T');
  assert.equal(result.checks.fkRows, 1, 'only the one changed row is examined, never the 50,000 unchanged ones');
});

// `checks.integrityDeferred` names the tables the apply wrote (the changed table plus every FTS
// shadow its rebuilt index writes), and the exported `integrityCheck` proves them. On a good T it is ok;
// on a COPY of T with one non-root b-tree page of a listed table garbled it reports ok:false and NAMES
// that table, and it reports rather than throws.
function buildFtsLarge(file, tag) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec('PRAGMA page_size = 4096');
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, tag TEXT, body TEXT)');
  db.exec("CREATE VIRTUAL TABLE items_fts USING fts5(body, content='items', content_rowid='id')");
  db.exec('BEGIN');
  const ins = db.prepare('INSERT INTO items (id, tag, body) VALUES (?, ?, ?)');
  for (let i = 1; i <= 800; i += 1) ins.run(i, i === 1 ? tag : `tag-${i}`, `hello world ${i}`);
  db.exec('COMMIT');
  db.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')");
  for (let i = 1; i <= 10; i += 1) {
    db.exec(`CREATE TABLE r${i} (id INTEGER PRIMARY KEY, val TEXT)`);
    db.prepare(`INSERT INTO r${i} VALUES (1, 'keep')`).run();
  }
  db.close();
  return file;
}

test('integrityDeferred names the written tables, and integrityCheck reports a good and a corrupt T', (t) => {
  const dir = tmpDir(t);
  const classes = { schema: 1, dbs: { 'app.db': { tables: { items: { id: 'plain', tag: 'tag', body: 'plain' } } } } };
  for (let i = 1; i <= 10; i += 1) classes.dbs['app.db'].tables[`r${i}`] = { id: 'plain', val: 'plain' };
  const S0 = buildFtsLarge(path.join(dir, 's0.db'), 'memda-one');
  const S1 = buildFtsLarge(path.join(dir, 's1.db'), 'memda-two');
  // Declare the virtual table and its shadow tables derived, exactly as the real manifest does.
  for (const r of openRo(S0).prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name = 'items_fts' OR name LIKE 'items_fts\\_%' ESCAPE '\\')").all()) classes.dbs['app.db'].tables[r.name] = 'derived';
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(), stagingDir: stagingOf(dir) });

  t.diagnostic(`checks=${JSON.stringify(result.checks)}`);
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  const shadows = targetTableNames(Tn).filter((name) => name.startsWith('items_fts_'));
  assert.deepEqual(result.checks.integrityDeferred, ['items', ...shadows].sort(), 'the written table plus every FTS shadow, exactly as writtenTables computes them');

  const good = integrityCheck({ targetDb: Tn, tables: result.checks.integrityDeferred });
  assert.equal(good.ok, true, JSON.stringify(good.failed));
  assert.deepEqual(good.failed, [], 'a good T reports no failed table');
  assert.equal(good.tables, result.checks.integrityDeferred.length);

  // Garbling one non-root b-tree page of a listed table in a COPY is reported, never thrown.
  const bad = selfContainedCopy(Tn, path.join(dir, 'tn-corrupt.db'));
  const ro = openRo(bad);
  const pageSize = Number(ro.prepare('PRAGMA page_size').get().page_size);
  const root = Number(ro.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'items'").get().rootpage);
  const leaf = ro.prepare("SELECT pageno FROM dbstat WHERE name = 'items' AND pagetype = 'leaf'").all().map((r) => Number(r.pageno)).filter((p) => p !== root)[0];
  ro.close();
  assert.ok(leaf, 'items really has a non-root leaf page to garble');
  const fd = fs.openSync(bad, 'r+');
  fs.writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, (leaf - 1) * pageSize);
  fs.closeSync(fd);

  const res = integrityCheck({ targetDb: bad, tables: result.checks.integrityDeferred });
  assert.equal(res.ok, false, 'a garbled page is reported, not thrown');
  assert.ok(res.failed.some((f) => f.table === 'items'), `items is named among ${JSON.stringify(res.failed.map((f) => f.table))}`);
});

// a WHOLE-REPLACED table (here a keyless table whose multiset moved) still gets the
// table-scoped CHILD check for its FK children (their old keys its empty D_old cannot name) and is
// named in `checks.replacedFkTables`. The check really runs: an orphan in that child fails the pass.
function buildReplacedChild(file, { rows }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE pr (code TEXT UNIQUE, v TEXT);
    CREATE TABLE ch (rid INTEGER PRIMARY KEY, pcode TEXT REFERENCES pr(code), note TEXT);
  `);
  const insPr = db.prepare('INSERT INTO pr (code, v) VALUES (?, ?)');
  for (const row of rows) insPr.run(...row);
  db.prepare('INSERT INTO ch (rid, pcode, note) VALUES (?, ?, ?)').run(10, 'pr1', 'one');
  db.prepare('INSERT INTO ch (rid, pcode, note) VALUES (?, ?, ?)').run(11, 'pr2', 'two');
  for (let i = 1; i <= 8; i += 1) {
    db.exec(`CREATE TABLE f${i} (id INTEGER PRIMARY KEY, val TEXT)`);
    db.prepare(`INSERT INTO f${i} VALUES (1, 'keep')`).run();
  }
  db.close();
  return file;
}

const REPLACED_CHILD_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        pr: { code: 'plain', v: 'plain' },
        ch: { rid: 'plain', pcode: 'plain', note: 'plain' },
        f1: { id: 'plain', val: 'plain' },
        f2: { id: 'plain', val: 'plain' },
        f3: { id: 'plain', val: 'plain' },
        f4: { id: 'plain', val: 'plain' },
        f5: { id: 'plain', val: 'plain' },
        f6: { id: 'plain', val: 'plain' },
        f7: { id: 'plain', val: 'plain' },
        f8: { id: 'plain', val: 'plain' },
      },
    },
  },
};

test('a whole-replaced table with an FK child takes the table-scoped child check and is named', (t) => {
  const dir = tmpDir(t);
  // Pass case: pr's rows change (v moved) so it is replaced WHOLE; ch still matches both codes.
  const S0 = buildReplacedChild(path.join(dir, 's0.db'), { rows: [['pr1', 'one-a'], ['pr2', 'two']] });
  const S1 = buildReplacedChild(path.join(dir, 's1.db'), { rows: [['pr1', 'one-b'], ['pr2', 'two']] });
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: REPLACED_CHILD_CLASSES, maps: expMaps() });
  const result = syncDb({ oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: REPLACED_CHILD_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) });

  t.diagnostic(`checks=${JSON.stringify(result.checks)}`);
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.equal(result.tables.pr.replaced, true, 'pr has no key, so any difference replaces it whole');
  assert.deepEqual(result.checks.replacedFkTables, ['pr'], 'pr is named because its FK child took the table-scoped check');

  // Failure case: pr2 is gone, so the SAME table-scoped child check on ch must fail and roll back.
  const Sgone = buildReplacedChild(path.join(dir, 'sgone.db'), { rows: [['pr1', 'one-a']] });
  const Tn2 = path.join(dir, 'tn2.db');
  migrateDb({ srcPath: S0, dstPath: Tn2, dbFile: 'app.db', classes: REPLACED_CHILD_CLASSES, maps: expMaps() });
  const before = tableState(Tn2);
  assert.throws(
    () => syncDb({ oldSnap: S0, newSnap: Sgone, targetDb: Tn2, dbFile: 'app.db', classes: REPLACED_CHILD_CLASSES, maps: expMaps(), stagingDir: stagingOf(dir) }),
    (error) => /foreign_key_check failed/.test(error.message) && /\(ch\)/.test(error.message),
    'the table-scoped child check names the child the replaced parent orphaned',
  );
  assert.equal(countRows(Tn2, 'ch'), 2, 'the rolled-back apply left both child rows');
  assert.deepEqual(tableState(Tn2), before, 'T is exactly what it was before the failed pass');
});

// ================================================================================================
// The integrity gates around the switch
// ================================================================================================
//
// The integrity check left the delta apply transaction and the foreign-key proof became row-scoped:
// The three gates that make that safe at the switch door:
//   (1) the switch's final in-window pass REFUSES on a failed row proof, the keyed window verify or the
//       count proof -- it never silently degrades to a full render;
//   (2) a green integrity check on the last catch-up commit GATES the seal;
//   (3) the post-switch integrity check leaves a receipt and its failure is LOUD, never a rollback.

// ---- the final pass refuses on a failed row FK proof, never a full-render fallback ---------

test('a final pass whose row FK proof fails refuses, and never falls back to a full render', (t) => {
  const dir = tmpDir(t, 'wp20-a-');
  const home = dir;
  const stage = path.join(dir, 'stage');
  const stagedRoot = path.join(stage, 'target', CURRENT.homeDirName);
  const stagedData = path.join(stagedRoot, 'data');
  const stagedTarget = path.join(stagedData, 'app.db');

  const S0 = buildChildInsert(path.join(dir, 's0.db'), { par: [[1, 'a']], kid: [[1, 1, 'n1']] });
  const Sbad = buildChildInsert(path.join(dir, 'sbad.db'), { par: [[1, 'a']], kid: [[1, 1, 'n1'], [2, 99, 'dangling']] });

  // A stage shaped exactly as a sync run leaves it: base/app.db (the base snapshot), a .base-id beside
  // it, the migrated staged target, and state.json naming the base snapshot per database.
  fs.mkdirSync(path.join(stage, 'base'), { recursive: true });
  fs.copyFileSync(S0, path.join(stage, 'base', 'app.db'));
  const baseId = '1-T0';
  writeBaseId(stage, baseId);
  writeState(stage, { schema: 1, baseId, runs: 1, dbs: { 'app.db': { schemaSig: null, baseSnap: 'app.db', mode: 'incremental' } }, files: {}, pinnedCommit: null, at: 'T0' });
  fs.mkdirSync(stagedData, { recursive: true });
  migrateDb({ srcPath: S0, dstPath: stagedTarget, dbFile: 'app.db', classes: CHILD_INSERT_CLASSES, maps: expMaps() });
  const before = tableState(stagedTarget);

  const prep = prepareFromStaged({ stage, brand: { legacy: LEGACY, current: CURRENT }, fsImpl: fs, homedir: home, toHome: home });
  assert.equal(prep.ok, true, JSON.stringify(prep));

  // The migrator's `engine.migrateDb` is the FALLBACK: it must never be reached for a failed row proof.
  const renderSpy = t.mock.method(engine, 'migrateDb'); // no implementation: the original still runs
  let thrown = null;
  try {
    prep.dbMigrator({ srcPath: Sbad, dstPath: stagedTarget, dbFile: 'app.db', classes: CHILD_INSERT_CLASSES, maps: expMaps() });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, 'the final pass must THROW on a failed row FK proof, never degrade to a full render');
  assert.ok(thrown instanceof MigrateRefusal, `it must be a named refusal (MigrateRefusal), not a bare error: ${thrown && thrown.name}`);
  assert.equal(thrown.code, 'foreign_key');
  assert.match(thrown.message, /foreign_key_check failed on .*\(kid\)/, 'the refusal names the database and the written child');
  assert.equal(renderSpy.mock.calls.length, 0, 'no full render was attempted for the failed database');
  // Nothing was rendered or renamed: the staged target is exactly what it was, and the real home has no
  // target (the switch never got to promote).
  assert.deepEqual(tableState(stagedTarget), before, 'the staged target is untouched by the refusal');
  assert.equal(countRows(stagedTarget, 'kid'), 1, 'only the base row is there');
  assert.equal(fs.existsSync(path.join(home, CURRENT.homeDirName)), false, 'the switch never committed to the new home');
});

// ---- a failed keyed verify, and a failed count proof, each refuse the switch ---------------
//
// The switch's migrate step runs the migrator's verify-dbs step (`verifyMigrated`), which for a
// page-migrated database is `windowVerifyDb` -- the KEYED verify plus the COUNT proof. A red verdict
// there makes the migrator refuse (exit 1), so the switch's migrate step refuses and never promotes.

const WB_ROWS = 40;
const WB_CLASSES = { schema: 1, dbs: { 'k.db': { tables: { k: { id: 'plain', v: 'plain' } } } } };
const WB_MAPS = { mapName: (name) => name };
// Two of the forty rows: the candidates a small edit would derive.
const WB_PAGE = { keys: new Map([['k', { kind: 'rowid', rowids: BigInt64Array.from([2n, 3n]) }]]), sourceCounts: { k: WB_ROWS }, inPlace: true };

function buildVerifyPair(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, 'wb-src.db');
  const dst = path.join(dir, 'wb-dst.db');
  for (const file of [src, dst]) {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE k (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO k (id, v) VALUES (?, ?)');
    for (let i = 1; i <= WB_ROWS; i += 1) ins.run(i, `v${i}`);
    db.close();
  }
  return { src, dst };
}

const verifyItems = (pair) => [{ file: 'k.db', target: path.basename(pair.dst), srcPath: pair.src, classes: WB_CLASSES, page: WB_PAGE }];
const runVerify = (dir, pair) => verifyMigrated({
  items: verifyItems(pair), maps: WB_MAPS, fromDataDir: dir, toDataDir: dir,
  fromHome: FROM, toHome: TO, brand: { legacy: LEGACY, current: CURRENT },
});

test('a failed keyed verify refuses, and a failed count proof refuses', (t) => {
  const dir = tmpDir(t, 'wp20-b-');

  // Green: the keyed verify and the count proof both pass.
  const green = buildVerifyPair(path.join(dir, 'green'));
  fs.mkdirSync(path.join(dir, 'green'), { recursive: true });
  assert.equal(runVerify(path.join(dir, 'green'), green).ok, true, 'a clean pair verifies green');

  // The KEYED half: a corrupted value in a CHANGED (candidate) row.
  const keyed = buildVerifyPair(path.join(dir, 'keyed'));
  fs.mkdirSync(path.join(dir, 'keyed'), { recursive: true });
  const kd = new DatabaseSync(keyed.dst);
  try { kd.prepare('UPDATE k SET v = ? WHERE id = 2').run('tampered'); } finally { kd.close(); }
  const keyedOut = runVerify(path.join(dir, 'keyed'), keyed);
  assert.equal(keyedOut.ok, false, 'a tampered candidate cell must refuse the run (and so the switch)');

  // The COUNT half: a DELETED row that is NOT a candidate, so only the count proof can catch it.
  const counted = buildVerifyPair(path.join(dir, 'counted'));
  fs.mkdirSync(path.join(dir, 'counted'), { recursive: true });
  const cd = new DatabaseSync(counted.dst);
  try { cd.prepare('DELETE FROM k WHERE id = 1').run(); } finally { cd.close(); }
  const countOut = runVerify(path.join(dir, 'counted'), counted);
  assert.equal(countOut.ok, false, 'a lost target row must refuse the run (and so the switch)');
});

test('the switch refuses when the migrator reports a red verify', async (t) => {
  const w = switchWorld(t);
  const stage = sealedStageFor(t, w.home);
  const calls = [];
  const deps = switchDeps(t, {
    migrate: async (options) => { calls.push(options); return { ok: false, exitCode: 1, refusals: ['verify-dbs: value mismatch on k.db'] }; },
  });
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  assert.equal(calls.length, 1, 'the migrator ran once and refused');
  assert.equal(result.migrate.ok, false);
  // A refused switch never renamed the staged target onto the home.
  assert.equal(fs.existsSync(path.join(w.home, CURRENT.homeDirName)), false);
});

// ---- the post-switch integrity step leaves a receipt; its failure is loud, never rollback --

const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);

function switchWorld(t) {
  const home = tmpDir(t, 'wp20-sw-');
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  fs.mkdirSync(path.join(checkout, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, BIN_DIR, 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  return { home, checkout, legacySource };
}

function switchDeps(t, overrides = {}) {
  return {
    fs,
    platform: 'linux',
    env: {},
    run: () => ({ status: 0, stdout: '' }),
    exec: () => ({ status: 0, stdout: '', stderr: '' }),
    httpGet: async () => 200,
    isPortFree: async () => true,
    listProcesses: () => [],
    sleep: async () => {},
    now: () => 'T0',
    log: () => {},
    nodeBin: '/opt/node/bin/node',
    realHome: true,
    ...overrides,
  };
}

// A sealed stage (state.json + base id), exactly as `migrate --sync` writes them.
function sealedStageFor(t, home) {
  const stage = path.join(home, 'stage');
  const baseId = '1-T0';
  writeState(stage, { schema: 1, baseId, runs: 1, dbs: {}, files: {}, pinnedCommit: null, at: 'T0', sealed: { at: new Date().toISOString(), baseId } });
  writeBaseId(stage, baseId);
  return stage;
}

// The migrate seam's report: a staged switch whose final pass deferred one database's integrity check.
const fromStagedWith = (integrity) => ({ renamed: true, from: '/staged', to: '/home', baseId: '1-T0', integrity });

test('a green post-switch integrity check is recorded in the receipt, exit 0', async (t) => {
  const w = switchWorld(t);
  const stage = sealedStageFor(t, w.home);
  const good = path.join(w.home, 'int-good.db');
  const gdb = new DatabaseSync(good);
  try { gdb.exec('CREATE TABLE k (id INTEGER PRIMARY KEY, v TEXT)'); gdb.prepare('INSERT INTO k VALUES (1, ?)').run('v1'); } finally { gdb.close(); }

  const deps = switchDeps(t, {
    migrate: async (options) => (options.verb === 'rollback'
      ? { ok: true, exitCode: 0, refusals: [] }
      : { ok: true, exitCode: 0, refusals: [], fromStaged: fromStagedWith([{ file: 'k.db', path: good, tables: ['k'] }]) }),
  });
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.integrity.ok, true, JSON.stringify(result.integrity));
  assert.equal(result.integrity.dbs.length, 1);
  assert.equal(result.integrity.dbs[0].file, 'k.db');
  assert.equal(result.integrity.dbs[0].ok, true);
  assert.deepEqual(result.integrity.dbs[0].failed, []);
  assert.ok(result.integrity.at, 'the record carries a timestamp');
  // The durable cutover journal (the receipt the switch writes) carries the same block.
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.equal(journal.integrity.ok, true, JSON.stringify(journal.integrity));
  assert.equal(journal.integrity.dbs[0].file, 'k.db');
});

test('a failed post-switch integrity check is loud, exits the documented code, and never rolls back', async (t) => {
  const w = switchWorld(t);
  const stage = sealedStageFor(t, w.home);
  // A corrupted written database: bytes that are not a SQLite file at all, so opening it fails. This is
  // the failure the final pass's deferred check must catch -- injected through the migrate seam (a real
  // page cannot be corrupted in-window without a second writer).
  const bad = path.join(w.home, 'int-bad.db');
  fs.writeFileSync(bad, Buffer.alloc(4096, 0xff));

  const migrateCalls = [];
  const deps = switchDeps(t, {
    migrate: async (options) => {
      migrateCalls.push(options.verb);
      if (options.verb === 'rollback') return { ok: true, exitCode: 0, refusals: [] };
      return { ok: true, exitCode: 0, refusals: [], fromStaged: fromStagedWith([{ file: 'k.db', path: bad, tables: ['k'] }]) };
    },
  });
  const result = await SW.runSwitch({ ...deps, stage, home: w.home, checkout: w.checkout, legacySource: w.legacySource });

  assert.equal(INTEG.INTEGRITY_EXIT_CODE, 4, 'the documented distinct exit code');
  assert.equal(result.exitCode, INTEG.INTEGRITY_EXIT_CODE, `a failed integrity check exits ${INTEG.INTEGRITY_EXIT_CODE}: ${JSON.stringify(result.refusals)}`);
  assert.equal(result.integrity.ok, false);
  assert.equal(result.integrity.dbs[0].file, 'k.db');
  assert.equal(result.integrity.dbs[0].ok, false);
  assert.equal(result.integrity.dbs[0].failed.length, 1, 'the failed table is named (null for an unopenable database)');
  assert.ok(result.refusals.some((line) => /integrity_failed/.test(line)), JSON.stringify(result.refusals));
  assert.ok(result.notes.some((line) => /INTEGRITY FAILED/.test(line)), `the failure is LOUD: ${JSON.stringify(result.notes)}`);
  // NOT a rollback: no rollback verb ran, no set-aside restore was recorded.
  assert.ok(!migrateCalls.includes('rollback'), `no rollback ran: ${JSON.stringify(migrateCalls)}`);
  assert.equal(result.migrateRollback, null);
  // The durable receipt records the failure too.
  const journal = JSON.parse(fs.readFileSync(SW.journalFile(w.home), 'utf8'));
  assert.equal(journal.integrity.ok, false, JSON.stringify(journal.integrity));
});

// ---- probes: unlisted shapes ---------------------------------------------------------------

test('probe: integrityStep with NO deferred target is a green no-op (and still runs the identity check)', (t) => {
  const notes = [];
  const ctx = {
    result: { migrate: { ok: true, fromStaged: { renamed: true, integrity: [] } }, refusals: [] },
    now: () => 'T0',
    note: (m) => notes.push(m),
    // The identity check always runs: an empty home has no identity stores, so
    // every store reads `absent` and the check is green.
    home: tmpDir(t, 'wp20-integ-empty-'),
    brand: { current: CURRENT },
    port: 4599,
    fs,
  };
  const out = INTEG.integrityStep(ctx);
  assert.equal(out.failed, undefined, 'a switch that full-rendered every database cannot fail here');
  assert.equal(ctx.result.integrity.ok, true);
  assert.deepEqual(ctx.result.integrity.dbs, []);
  assert.equal(ctx.result.integrity.identity.ok, true, 'the identity result is reported on its own');
  assert.deepEqual(ctx.result.integrity.identity.checks.map((c) => c.store), ['brain-file', 'brain-kv', 'ctm-file', 'ctm-row']);
  assert.match(out.postcondition, /no database deferred/);
  assert.deepEqual(ctx.result.refusals, []);
  assert.deepEqual(notes, []);
});

test('probe: integrityTargets prefers the in-process result and falls back to the journal', () => {
  assert.deepEqual(
    INTEG.integrityTargets({ result: { migrate: { fromStaged: { integrity: [{ file: 'a.db' }] } }, journal: { integrityTargets: [{ file: 'b.db' }] } } }),
    [{ file: 'a.db' }],
    'the in-process migrate result wins',
  );
  assert.deepEqual(
    INTEG.integrityTargets({ result: { migrate: null, journal: { integrityTargets: [{ file: 'b.db' }] } } }),
    [{ file: 'b.db' }],
    'a resumed run reads the journal',
  );
  assert.deepEqual(INTEG.integrityTargets({ result: {} }), [], 'nothing recorded is nothing to prove');
});

test('probe: sealStatus seals a mixed stage (full-rendered exempt, incremental green)', (t) => {
  const dir = tmpDir(t, 'wp20-seal-mixed-');
  const at = new Date().toISOString();
  const stage = path.join(dir, 's');
  writeState(stage, {
    schema: 1, baseId: '1-T0', runs: 1, files: {}, pinnedCommit: null, at: 'T0', sealed: { at, baseId: '1-T0' },
    dbs: {
      'app.db': { schemaSig: null, baseSnap: 'app.db', mode: 'full' },
      'core.db': { schemaSig: null, baseSnap: 'core.db', mode: 'incremental', integrity: { ok: true, tables: 3, ms: 1, at, baseId: '1-T0' } },
    },
  });
  writeBaseId(stage, '1-T0');
  const r = sealStatus(stage);
  assert.equal(r.ok, true, JSON.stringify(r));
});
