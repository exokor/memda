'use strict';

// Why the page-delta apply "clashed" on a TEXT-primary-key table, and the fix.
//
// The delta's scratch database D is built with the SOURCE schema, which carries the declared FOREIGN
// KEYs, and `node:sqlite` enables `PRAGMA foreign_keys` by DEFAULT (unlike raw SQLite; db-delta.js now
// says so). Rows are filled in sqlite_master NAME order. A table carried WHOLE (a closure member --
// the fixture's child table, WITHOUT ROWID, PK(session_id, stable_key), carrying a
// composite FOREIGN KEY into the fixture's parent table) is therefore filled before the table it
// references, so its very first row violates its own FOREIGN KEY. The fill threw `FOREIGN KEY constraint
// failed`, `isConstraintError` read that as the UNIQUE family, `clashTable` found no table in the
// message and fell back to `ops[0].target` -- the alphabetically FIRST diffed table, an unrelated one --
// so the verdict was a fabricated `unique_clash:<wrong table>` after a retry that forced that unrelated
// table whole and could not possibly help. The caller then re-rendered the database.
//
// THE FIX (db-delta.js). D and D_old hold a SUBSET of the source's rows, so referential integrity is not
// a property they can have: `buildDelta` turns `PRAGMA foreign_keys` OFF on both connections (one
// connection covers the fill, the engine's in-place transform, and the apply's re-read). The verdict
// stays T's own `PRAGMA foreign_key_check` INSIDE the apply transaction -- the same proof the full
// render uses. The verdict classification is also narrowed: only a UNIQUE/PRIMARY KEY failure is a
// "clash" (one whole-table retry, `unique_clash:<table>`); a FOREIGN KEY / NOT NULL / CHECK failure
// takes its own named reason and is never retried.
//
// Everything here is synthetic and made up: no real id, path or cell value appears, and nothing prints
// a cell value (table state is compared as JSON, never logged).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const maps = require('../lib/migrate/maps');
const { migrateDb } = require('../lib/migrate/engine');
const { syncDb, isKeyClash, constraintReason, isConstraintError } = require('../lib/migrate/sync/db-delta');
const { tmpDir } = require('./helpers');

const FROM = '/Users/example-alice';
const TO = '/Users/example-bob';
const expMaps = () => maps.createMaps({ fromHome: FROM, toHome: TO });

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const openRo = (p) => new DatabaseSync(p, { readOnly: true });
const rows = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));
// A fixture/reader connection with SQLite's durability off: these files are throwaway scratch under
// os.tmpdir() and the fixture builds are the bulk of this file's runtime (see migrate-sync-db.test.js).
const tuned = (db) => {
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
  return db;
};

// One database's LOGICAL state: every ordinary table's rows as sorted stable JSON strings over its
// declared columns (a virtual table's rows are its shadow tables'; the sync's own suite compares those).
// Counts and hashes only -- a cell value never leaves this function.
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

// ------------------------------------------------------------------------------------------------
// the exact real shape -- a WHOLE closure child whose name sorts before its FK parent
// ------------------------------------------------------------------------------------------------

// The real pair: `conversation_item_placement_v2` is WITHOUT ROWID with PK(session_id, stable_key) and a
// composite FOREIGN KEY into `conversation_text_items_v2`, which sorts AFTER it. Both travel whole (the
// The `trigger_rewrite:` census on the real schema; a declared `$regenerable` seed here, which is the
// same closure with no rewritten cell to complicate the fixture). The names are made up; only the
// ORDER and the FK matter.
function buildPlacement(file, { note, position }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE a_placement (
      pid INTEGER NOT NULL,
      skey TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pid, skey),
      FOREIGN KEY (pid, skey) REFERENCES z_items(id, skey) ON DELETE CASCADE
    ) WITHOUT ROWID, STRICT;
    CREATE TABLE z_items (id INTEGER NOT NULL, skey TEXT NOT NULL, tag TEXT, note TEXT, UNIQUE (id, skey));
  `);
  db.prepare('INSERT INTO z_items VALUES (?, ?, ?, ?)').run(1, 'k1', 't1', note);
  db.prepare('INSERT INTO a_placement VALUES (?, ?, ?)').run(1, 'k1', position);
  db.close();
  return file;
}

// `$regenerable` is used here ONLY as a declarative census seed (closure.js): with no rewritten
// column, `regenerableSpec` never drops a row, so the table is cross-row and nothing else.
const PLACEMENT_CLASSES = {
  schema: 1,
  dbs: {
    'app.db': {
      tables: {
        z_items: { id: 'plain', skey: 'plain', tag: 'plain', note: 'plain', $regenerable: { groupBy: 'skey' } },
        a_placement: { pid: 'plain', skey: 'plain', position: 'plain' },
      },
    },
  },
};

test('a WHOLE closure child sorting before its FK parent no longer fails the delta fill', (t) => {
  const dir = tmpDir(t);
  const S0 = buildPlacement(path.join(dir, 's0.db'), { note: 'n1', position: 0 });
  const S1 = buildPlacement(path.join(dir, 's1.db'), { note: 'n2', position: 1 });
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: PLACEMENT_CLASSES, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes: PLACEMENT_CLASSES, maps: expMaps() });
  const before = tableState(Tn);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: PLACEMENT_CLASSES, maps: expMaps(),
    stagingDir: stagingOf(dir),
    // The page delta names the seed table; its FK child is pulled in WHOLE by the closure.
    candidates: new Map([['z_items', { kind: 'rowid', candNew: [1], candOld: [1] }]]),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);
  assert.deepEqual(result.closure.map((c) => c.table).sort(), ['a_placement', 'z_items'], 'the FK child travels with its seed and is copied whole');
  assert.match(result.closure.find((c) => c.table === 'a_placement').reason, /^closure:/, 'the child is a closure member, not a seed of its own');
  assert.equal(result.tables.a_placement.replaced, true, 'the closure child is a whole-table copy');
  assert.equal(result.tables.z_items.replaced, true, 'the seed itself is a whole-table copy');
  assert.deepEqual(tableState(Tn), tableState(full), 'T must equal a fresh full render of S_n+1');
  assert.notDeepEqual(tableState(Tn), before, 'the pass really moved the two changed rows');
});

// ------------------------------------------------------------------------------------------------
// the same defect with no closure at all -- a keyless child replaced whole under a partial parent
// ------------------------------------------------------------------------------------------------

// `a_child` has NO key (no PRIMARY KEY, no non-partial NOT NULL UNIQUE index), so `tableKey` reports
// `none` and ANY difference replaces the whole table (all rows into D). Its declared FOREIGN KEY parent
// `z_parent` has a real PRIMARY KEY and travels as an ordinary partial delta, so the child's rows name
// parents that are simply not in D -- the dangling case is never filled in, which is the same defect
// with the fill ORDER removed as a variable. `a_child` still sorts first, so both failure modes are
// covered by one fixture.
function buildKeyless(file, { parentRows, childRows }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE a_child (pid TEXT NOT NULL, val TEXT, FOREIGN KEY (pid) REFERENCES z_parent(id));
    CREATE TABLE z_parent (id TEXT PRIMARY KEY, note TEXT);
  `);
  const put = (table, list) => {
    const stmt = db.prepare(`INSERT INTO ${q(table)} VALUES (?, ?)`);
    for (const r of list) stmt.run(...r);
  };
  put('z_parent', parentRows);
  put('a_child', childRows);
  db.close();
  return file;
}

const KEYLESS_CLASSES = {
  schema: 1,
  dbs: { 'app.db': { tables: { a_child: { pid: 'plain', val: 'plain' }, z_parent: { id: 'plain', note: 'plain' } } } },
};

test('a keyless child replaced whole under a partial FK parent no longer falls back to full', (t) => {
  const dir = tmpDir(t);
  const S0 = buildKeyless(path.join(dir, 's0.db'), { parentRows: [['p1', 'n1'], ['p2', 'n2']], childRows: [['p1', 'v1'], ['p2', 'v2']] });
  const S1 = buildKeyless(path.join(dir, 's1.db'), { parentRows: [['p1', 'n1'], ['p2', 'n2x']], childRows: [['p1', 'v1'], ['p2', 'v2'], ['p1', 'v3']] });
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: KEYLESS_CLASSES, maps: expMaps() });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes: KEYLESS_CLASSES, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: KEYLESS_CLASSES, maps: expMaps(),
    stagingDir: stagingOf(dir),
    candidates: new Map([
      ['z_parent', { kind: 'rowid', candNew: [2], candOld: [2] }],
      ['a_child', { kind: 'rowid', candNew: [1, 2, 3], candOld: [1, 2] }],
    ]),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);
  assert.equal(result.tables.a_child.replaced, true, 'a keyless table with a difference is replaced whole');
  assert.equal(result.tables.z_parent.replaced, false, 'the parent is an ordinary partial delta');
  assert.deepEqual(tableState(Tn), tableState(full), 'T must equal a fresh full render of S_n+1');
});

// ------------------------------------------------------------------------------------------------
// The FIX'S OWN FAILURE PATH -- the enforcement is off, T's verdict must still stand
// ------------------------------------------------------------------------------------------------

// The one thing a reader of the fix must be able to check: turning `PRAGMA foreign_keys` OFF on the
// SCRATCH database must not have silenced the real verdict. The source is built deliberately INVALID (a
// dangling child row) with the same pragma, and both paths are asked. The incremental pass and the full
// render must agree -- T's own `PRAGMA foreign_key_check`, inside the apply transaction, is the verdict --
// and a failed apply must leave T exactly as it was (the transaction rolls back).
// The same schema on both sides (a schema change would short-circuit `syncDb` before any apply), with the
// child rows given explicitly. `dangling` names a parent that does not exist; nothing in the real pipeline
// can produce such a row (the source's own schema refuses it), which is exactly why the test states it by
// hand, with the same pragma the fix uses.
function buildChildTable(file, rows) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE a_child (rid INTEGER PRIMARY KEY, pid TEXT NOT NULL, val TEXT, FOREIGN KEY (pid) REFERENCES z_parent(id));
    CREATE TABLE z_parent (id TEXT PRIMARY KEY, note TEXT);
  `);
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('INSERT INTO z_parent VALUES (?, ?)').run('p1', 'n1');
  const ins = db.prepare('INSERT INTO a_child VALUES (?, ?, ?)');
  for (const row of rows) ins.run(...row);
  db.close();
  return file;
}

const DANGLING_CLASSES = {
  schema: 1,
  dbs: { 'app.db': { tables: { a_child: { rid: 'plain', pid: 'plain', val: 'plain' }, z_parent: { id: 'plain', note: 'plain' } } } },
};

test('an invalid source fails the incremental pass on T\'s own foreign_key_check and leaves T alone', (t) => {
  const dir = tmpDir(t);
  const S0 = buildChildTable(path.join(dir, 's0.db'), [[1, 'p1', 'v1']]);
  const S1 = buildChildTable(path.join(dir, 's1.db'), [[1, 'p1', 'v1'], [2, 'p2', 'v2']]); // row 2 dangles
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: DANGLING_CLASSES, maps: expMaps() });
  const before = tableState(Tn);

  // The full render refuses the same source, for the same reason.
  assert.throws(
    () => migrateDb({ srcPath: S1, dstPath: path.join(dir, 'full.db'), dbFile: 'app.db', classes: DANGLING_CLASSES, maps: expMaps() }),
    /foreign_key_check failed/,
    'a full render of an invalid source refuses it',
  );
  // So does the incremental pass -- and NOT as a fabricated `unique_clash:<table>`.
  assert.throws(
    () => syncDb({
      oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: DANGLING_CLASSES, maps: expMaps(),
      stagingDir: stagingOf(dir),
      candidates: new Map([
        ['z_parent', { kind: 'rowid', candNew: [1], candOld: [1] }],
        ['a_child', { kind: 'rowid', candNew: [1, 2], candOld: [1] }],
      ]),
    }),
    /foreign_key_check failed/,
    'the incremental pass reports T\'s own verdict',
  );
  assert.deepEqual(tableState(Tn), before, 'a rolled-back apply leaves T untouched');
});

// ------------------------------------------------------------------------------------------------
// the verdict classification -- only a UNIQUE/PRIMARY KEY failure is a "clash"
// ------------------------------------------------------------------------------------------------

// The real driver's own errors, never a fake object: node:sqlite reports the EXTENDED errcode (UNIQUE
// 2067, PRIMARY KEY 1555, FOREIGN KEY 787, NOT NULL 1299, CHECK 275). The message-only branch is the
// fallback for a driver that carries no code.
test('only UNIQUE / PRIMARY KEY are a clash; FK / NOT NULL / CHECK are not', () => {
  const db = new DatabaseSync(':memory:');
  const errOf = (sql) => {
    try {
      db.exec(sql);
    } catch (error) {
      return error;
    }
    throw new Error(`expected a constraint failure from: ${sql}`);
  };
  db.exec(`
    CREATE TABLE k (id INTEGER PRIMARY KEY, u TEXT UNIQUE, req TEXT NOT NULL, pos INTEGER CHECK (pos > 0));
    CREATE TABLE p (id TEXT PRIMARY KEY);
    CREATE TABLE c (rid INTEGER PRIMARY KEY, pid TEXT REFERENCES p(id));
    INSERT INTO k (id, u, req, pos) VALUES (1, 'one', 'r', 1);
    INSERT INTO p VALUES ('p1');
  `);
  const unique = errOf("INSERT INTO k (id, u, req, pos) VALUES (2, 'one', 'r', 1)");
  const primary = errOf("INSERT INTO k (id, u, req, pos) VALUES (1, 'two', 'r', 1)");
  const foreign = errOf("INSERT INTO c VALUES (1, 'nope')");
  const notNull = errOf("INSERT INTO k (id, u, req, pos) VALUES (3, 'three', NULL, 1)");
  const check = errOf("INSERT INTO k (id, u, req, pos) VALUES (4, 'four', 'r', 0)");

  // The family test still sees all five.
  for (const error of [unique, primary, foreign, notNull, check]) assert.equal(isConstraintError(error), true, error.message);
  // Only the two KEY failures are the clash the one-retry rule exists for.
  assert.equal(isKeyClash(unique), true, unique.message);
  assert.equal(isKeyClash(primary), true, primary.message);
  assert.equal(isKeyClash(foreign), false, foreign.message);
  assert.equal(isKeyClash(notNull), false, notNull.message);
  assert.equal(isKeyClash(check), false, check.message);
  // A non-key failure gets its own truthful, value-free reason -- never a fabricated table name.
  assert.equal(constraintReason(foreign), 'constraint_failed:foreign_key');
  assert.equal(constraintReason(notNull), 'constraint_failed:not_null');
  assert.equal(constraintReason(check), 'constraint_failed:check');
  // The failure path of the classifier itself: an unrecognised constraint message is `other`, never a
  // table name, and a non-constraint error is never a clash.
  assert.equal(constraintReason(new Error('constraint failed: something new')), 'constraint_failed:other');
  // A code-less driver (message only) still classifies correctly.
  assert.equal(isKeyClash({ message: 'UNIQUE constraint failed: k.u' }), true);
  assert.equal(isKeyClash({ message: 'PRIMARY KEY constraint failed: k.id' }), true);
  assert.equal(isKeyClash({ message: 'FOREIGN KEY constraint failed' }), false);
  assert.equal(isKeyClash(new Error('some other error')), false);
  assert.equal(isKeyClash(null), false);
  assert.equal(isConstraintError(null), false);
  assert.equal(constraintReason({ message: 'FOREIGN KEY constraint failed' }), 'constraint_failed:foreign_key');
});
