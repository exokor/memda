'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The named fallback: a
// non-fts5 virtual table is carried by the delta path exactly as the full render carries it -- the virtual
// table itself is never row-written (its rows are its shadow tables') and its shadow tables travel as
// ordinary rowid / WITHOUT ROWID tables. Only a module this build cannot carry, or one whose shadow
// tables cannot be found, still falls the whole database back to `full` with `virtual_unsupported:<t>`.
//
// The fixture is the shape sqlite-vec's `vec0` produces (`embedding_vec_<key>` plus its `_chunks` /
// `_rowids` / `_info` / `_vector_chunksNN` shadow tables, packages/agent/embeddings.js). This build does not load
// the module, so the shadow tables are written as ORDINARY tables and the virtual table's `sqlite_master`
// row is inserted with `PRAGMA writable_schema`: what the engine's `VACUUM INTO` copy then sees is a
// source whose shadow tables hold the rows, which is all the delta path needs. `PRAGMA table_list` still
// reports the virtual table as type 'virtual' -- the fact the engine's `rowScannable` (engine.js:189) and
// this path's probe both read -- while its shadow tables report type 'table', because the module is not
// loaded in the connection that reads the schema.
//
// Synthetic SQLite fixtures under os.tmpdir() ONLY: made-up names and ids, counts and digests only, never
// a cell value printed.
//
// WHAT IS PROVED
//   The vec0 fixture plus one ordinary table with classed columns: 3 ordinary rows and 2 shadow
//          rows change, the pass is `incremental`, exactly those rows travel, and T equals a fresh full
//          render of the new source per-table row count and per-table sha256 OVER EVERY TABLE, the shadow
//          tables included.
//   A virtual table of an unknown module with no shadow tables falls back with
//          `virtual_unsupported:<table>`.
//   Plus the shapes the acceptance list does not name: a carryable module whose shadow tables are MISSING
//   (the same fallback, the rule's second condition), the module name read through quotes and case, an
//   fts5 table never answered by this rule (its own rule owns it), and a WITHOUT ROWID shadow table
//   travelling whole.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const mapsModule = require('../lib/migrate/maps');
const { migrateDb } = require('../lib/migrate/engine');
const { syncDb } = require('../lib/migrate/sync/db-delta');
const { buildArtifacts, readArtifacts, changedRows } = require('../lib/migrate/sync/page-delta');
const { virtualTables, uncarryable, moduleOf } = require('../lib/migrate/sync/virtual-tables');
const { tmpDir } = require('./helpers');

// brand.js CURRENT as the oss export rewrites it (positionally aligned with the legacy spellings), and the
// same export home pair migrate-page-delta.test.js uses, so a classed url really moves.
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});
// brand.js LEGACY sits in the keep block, so the oss export leaves it as it is: the OLD spelling a case
// must see rewritten is read from it, never written as a literal the export would re-spell into the new
// brand (migrate-sync-key-groups.test.js does the same).
const { LEGACY } = require('../lib/brand');
const L = LEGACY.stateDirId;
const OLD_HOME_DIR = LEGACY.homeDirName;
const FROM = '/Users/example-alice';
const TO = '/Users/example-bob';
const expMaps = () => mapsModule.createMaps({ current: EXPORT_CURRENT, fromHome: FROM, toHome: TO });

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
// Durability off on the fixture's OWN connections (never on one the code under test owns): `journal_mode`
// is persistent in the file header and OFF is exactly the mode that makes a byte copy a page snapshot.
const tuned = (db) => {
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
  return db;
};
const openRo = (file) => new DatabaseSync(file, { readOnly: true });

// ------------------------------------------------------------------------------------------------
// the fixture
// ------------------------------------------------------------------------------------------------

const VEC = 'embedding_vec_demo';
const CHUNKS = `${VEC}_chunks`;
const ROWIDS = `${VEC}_rowids`;
const INFO = `${VEC}_info`;
const VECTORS = `${VEC}_vector_chunks00`;
const WEIGHTS = `${VEC}_weights`;
const ITEMS = 200;
const NCHUNKS = 8;

/** The manifest, in the real one's form: the vec0 family rides `runtimeTables` (column-classes.json's
 *  `embedding_vec_*` glob) and the ordinary table carries its column classes. */
const classesOf = () => ({
  schema: 1,
  runtimeTables: ['embedding_vec_*'],
  dbs: {
    'app.db': {
      tables: {
        items: { id: 'plain', url: 'path', tag: 'tag', body: 'plain' },
        settings: { key: 'plain', value: 'plain' },
      },
    },
  },
});

/** The shadow tables as ORDINARY tables, then the virtual table's catalog row through writable_schema. */
function declareVirtual(db, name, module) {
  db.exec('PRAGMA writable_schema = ON');
  db.prepare("INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('table', ?, ?, 0, ?)")
    .run(name, name, `CREATE VIRTUAL TABLE ${name} USING ${module}(id TEXT PRIMARY KEY, embedding FLOAT[4])`);
  db.exec('PRAGMA writable_schema = OFF');
  // A new catalog cookie, so a connection opened later re-reads the schema it just gained.
  db.exec('PRAGMA schema_version = 7');
}

const declareVec0 = (db, name) => declareVirtual(db, name, 'vec0');

function buildSource(file, { weights = false } = {}) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY, url TEXT, tag TEXT, body TEXT);
    CREATE TABLE ${CHUNKS} (chunk_id INTEGER PRIMARY KEY, size INTEGER, validity BLOB, rowids BLOB);
    CREATE TABLE ${ROWIDS} (rowid INTEGER PRIMARY KEY, id TEXT, chunk_id INTEGER, chunk_offset INTEGER);
    CREATE TABLE ${INFO} (key TEXT PRIMARY KEY, value BLOB);
    CREATE TABLE ${VECTORS} (rowid INTEGER PRIMARY KEY, vectors BLOB);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    ${weights ? `CREATE TABLE ${WEIGHTS} (k TEXT PRIMARY KEY, w REAL) WITHOUT ROWID;` : ''}
  `);
  db.exec('BEGIN');
  {
    const ins = db.prepare('INSERT INTO items VALUES (?, ?, ?, ?)');
    // The path segment under the old home brand is what makes this column (class `path`) really move.
    for (let i = 1; i <= ITEMS; i += 1) ins.run(i, `${FROM}/${OLD_HOME_DIR}/notes/f${i}.md`, i % 3 === 0 ? `${L}-tagged` : 'plain', `body ${i}`);
    const ch = db.prepare(`INSERT INTO ${CHUNKS} VALUES (?, ?, ?, ?)`);
    for (let i = 0; i < NCHUNKS; i += 1) ch.run(i, 512, Buffer.alloc(4, i), Buffer.alloc(8, i + 1));
    const rid = db.prepare(`INSERT INTO ${ROWIDS} VALUES (?, ?, ?, ?)`);
    for (let i = 1; i <= 24; i += 1) rid.run(i, `r${i}`, i % NCHUNKS, (i % 4) * 128);
    db.prepare(`INSERT INTO ${INFO} VALUES (?, ?)`).run('version', Buffer.from([0]));
    const vc = db.prepare(`INSERT INTO ${VECTORS} VALUES (?, ?)`);
    for (let i = 0; i < NCHUNKS; i += 1) vc.run(i, Buffer.alloc(32, i + 1));
    if (weights) {
      const w = db.prepare(`INSERT INTO ${WEIGHTS} VALUES (?, ?)`);
      for (let i = 0; i < 12; i += 1) w.run(`w${i}`, i / 4);
    }
    db.prepare("INSERT INTO settings VALUES ('storage_brand', ?)").run(L);
  }
  db.exec('COMMIT');
  declareVec0(db, VEC);
  db.close();
  return file;
}

/** Per-table ROW COUNT and an ORDERED sha256 of every row, over every table of the file -- the virtual
 *  table skipped (its rows are its shadow tables'), the shadow tables INCLUDED. Values are hashed, never
 *  returned. Ordered by `rowid` where the table has one, by every column otherwise (a WITHOUT ROWID one). */
function digestOf(file) {
  const db = openRo(file);
  const out = {};
  try {
    for (const t of db.prepare('PRAGMA table_list').all()) {
      if (t.schema !== 'main' || t.name.startsWith('sqlite_') || t.type === 'virtual') continue;
      const cols = db.prepare(`PRAGMA table_xinfo(${q(t.name)})`).all().filter((c) => c.name !== null);
      const names = cols.map((c) => q(c.name)).join(', ');
      const sql = t.wr
        ? `SELECT ${names} FROM ${q(t.name)} ORDER BY ${names}`
        : `SELECT rowid AS __rid, ${names} FROM ${q(t.name)} ORDER BY __rid`;
      const hash = crypto.createHash('sha256');
      let rows = 0;
      for (const row of db.prepare(sql).all()) {
        hash.update(Buffer.concat([...cols.map((c) => cellBytes(row[c.name])), Buffer.from([0xff])]));
        rows += 1;
      }
      out[t.name] = { rows, sha256: hash.digest('hex') };
    }
  } finally {
    db.close();
  }
  return out;
}

/** A stable byte encoding of one cell, so a digest is order-sensitive and type-distinct. */
function cellBytes(v) {
  if (v === null) return Buffer.from([0]);
  if (typeof v === 'number') return Buffer.concat([Buffer.from([1]), Buffer.from(String(v))]);
  if (typeof v === 'bigint') return Buffer.concat([Buffer.from([2]), Buffer.from(String(v))]);
  if (v instanceof Uint8Array) return Buffer.concat([Buffer.from([3]), Buffer.from(v)]);
  return Buffer.concat([Buffer.from([4]), Buffer.from(String(v), 'utf8')]);
}

/** S_n -> S_{n+1}: 3 ordinary rows and 2 shadow rows, all in place. */
function mutate(source) {
  const db = tuned(new DatabaseSync(source));
  try {
    db.exec('BEGIN');
    db.prepare('UPDATE items SET tag = ?, url = ? WHERE id = 5').run(`${L}-moved`, `${FROM}/${OLD_HOME_DIR}/notes/moved-5.md`);
    db.prepare('UPDATE items SET body = ? WHERE id = 6').run('body moved 6');
    db.prepare('UPDATE items SET tag = ? WHERE id = 7').run(`${L}-moved`);
    db.prepare(`UPDATE ${CHUNKS} SET size = 999 WHERE chunk_id = 1`).run();
    db.prepare(`UPDATE ${CHUNKS} SET validity = x'0a0b0c0d' WHERE chunk_id = 3`).run();
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

/** One delta pass: s0 -> s1 through the page delta into a T that starts as a full render of s0, then T
 *  against a FRESH full render of s1. Returns the evidence the tests assert on. */
function runDelta(dir, { weights = false, change = mutate } = {}) {
  const src = buildSource(path.join(dir, 'src.db'), { weights });
  const s0 = path.join(dir, 's0.db');
  const s1 = path.join(dir, 's1.db');
  fs.copyFileSync(src, s0); // page snapshot: the source is non-WAL, so the copy is page-identical

  const classes = classesOf();
  const maps = expMaps();
  const T = path.join(dir, 'T.db');
  migrateDb({ srcPath: s0, dstPath: T, dbFile: 'app.db', classes, maps });
  buildArtifacts(s0, { workDir: path.join(dir, 'page') });

  change(src);
  fs.copyFileSync(src, s1);

  const delta = changedRows({ oldSnap: s0, oldArtifacts: readArtifacts(s0), newFile: s1, refuseWal: true, workDir: path.join(dir, 'page') });
  const result = syncDb({
    oldSnap: s0, newSnap: s1, targetDb: T, dbFile: 'app.db', classes, maps,
    stagingDir: path.join(dir, 'stage'), candidates: delta.tables,
  });
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: s1, dstPath: full, dbFile: 'app.db', classes, maps });
  return { delta, result, T, full, classes, maps, s0, s1 };
}

// ------------------------------------------------------------------------------------------------
// ------------------------------------------------------------------------------------------------

test('a vec0 fixture travels as a delta and T equals a full render, shadow tables included', (t) => {
  const dir = tmpDir(t, 'sync-vec0-');
  const { delta, result, T, full } = runDelta(dir);

  assert.equal(delta.mode, 'page', `page delta refused (${delta.reason})`);
  assert.ok(delta.pagesChanged > 0, 'the mutation must show changed pages');
  assert.deepEqual([...delta.tables.keys()].sort(), [CHUNKS, 'items'], 'only the changed tables have candidates');

  // The vec0 table is carried, not refused: the pass is INCREMENTAL (the whole point of the fallback).
  assert.equal(result.mode, 'incremental', `syncDb fell back (${result.reason})`);
  assert.equal(result.planFrom, 'delta');
  assert.deepEqual(Object.keys(result.tables).sort(), [CHUNKS, 'items'], 'only the changed tables travel');
  // Exactly the changed rows, and not one more: 3 ordinary rows in place, 2 shadow rows in place.
  assert.deepEqual(result.tables.items, { key: { kind: 'rowid', columns: ['rowid'] }, inserted: 0, updated: 3, deleted: 0, replaced: false });
  assert.deepEqual(result.tables[CHUNKS], { key: { kind: 'rowid', columns: ['rowid'] }, inserted: 0, updated: 2, deleted: 0, replaced: false });

  // The classed columns really moved (counts only): no cell still holds the old home or tag, every one the
  // new. A `plain` column is untouched, so the counts are about the class, not about the copy.
  const db = openRo(T);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM items WHERE url LIKE ?').get(`${FROM}%`).n, 0, 'no row keeps the old home');
    assert.equal(db.prepare('SELECT count(*) AS n FROM items WHERE url LIKE ?').get(`${TO}%`).n, ITEMS, 'every row carries the new home');
    assert.equal(db.prepare('SELECT count(*) AS n FROM items WHERE tag = ?').get(`${L}-tagged`).n, 0, 'no row keeps the old spelling');
    assert.equal(db.prepare("SELECT count(*) AS n FROM items WHERE tag = 'memda-tagged'").get().n, Math.floor(ITEMS / 3), 'the tagged rows carry the new spelling');
    assert.equal(db.prepare('SELECT count(*) AS n FROM items WHERE body = ?').get('body 5').n, 1, 'a plain column keeps its bytes');
    assert.equal(db.prepare('SELECT count(*) AS n FROM items WHERE body = ?').get('body moved 6').n, 1, 'the changed plain cell is the one that moved');
  } finally {
    db.close();
  }

  // T equals a FRESH full render of S_{n+1}, per table: row count and an ordered sha256 of the rows,
  // over EVERY table -- the shadow tables included.
  const dig = digestOf(T);
  const fullDig = digestOf(full);
  assert.deepEqual(Object.keys(dig).sort(), [CHUNKS, INFO, ROWIDS, VECTORS, 'items', 'settings'].sort(), 'every shadow table is in the proof');
  assert.deepEqual(dig, fullDig, 'T must equal migrateDb(S_{n+1}) over every table');
  assert.equal(dig.items.rows, ITEMS);
  assert.equal(dig[CHUNKS].rows, NCHUNKS);
  assert.equal(dig[ROWIDS].rows, 24);
  t.diagnostic(`pagesChanged=${delta.pagesChanged} tables=${Object.keys(result.tables).sort().join(',')} tablesDigested=${Object.keys(dig).length}`);
});

// ------------------------------------------------------------------------------------------------
// An unknown module with no shadow tables
// ------------------------------------------------------------------------------------------------

test('a virtual table of an unknown module with no shadow tables falls the database back to full', (t) => {
  const dir = tmpDir(t, 'sync-vec0-unknown-');
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, url TEXT, tag TEXT, body TEXT)');
      db.prepare('INSERT INTO items VALUES (?, ?, ?, ?)').run(1, `${FROM}/notes/one.md`, 'plain', 'b1');
      declareVirtual(db, 'oracle_index', 'oracle_mod'); // a module this build does not know
      // Nothing named `oracle_index_*` exists either, so the rule has no row set to diff.
    } finally {
      db.close();
    }
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db'));
  const T = path.join(dir, 'T.db');
  fs.copyFileSync(S0, T);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db',
    classes: { schema: 1, dbs: { 'app.db': { tables: { items: { id: 'plain', url: 'path', tag: 'tag', body: 'plain' }, oracle_index: 'derived' } } } },
    maps: expMaps(), stagingDir: path.join(dir, 'stage'),
  });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'virtual_unsupported:oracle_index', 'an unknown module has no row set this build can diff');
});

// ------------------------------------------------------------------------------------------------
// the shapes the acceptance list does not name
// ------------------------------------------------------------------------------------------------

test('a carryable module whose shadow tables are MISSING falls back the same way', (t) => {
  const dir = tmpDir(t, 'sync-vec0-noshadow-');
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, url TEXT, tag TEXT, body TEXT)');
      db.prepare('INSERT INTO items VALUES (?, ?, ?, ?)').run(1, `${FROM}/notes/one.md`, 'plain', 'b1');
      declareVec0(db, 'solo_vec'); // `USING vec0`, and no `solo_vec_*` table anywhere
    } finally {
      db.close();
    }
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db'));
  const T = path.join(dir, 'T.db');
  fs.copyFileSync(S0, T);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: T, dbFile: 'app.db',
    classes: { schema: 1, dbs: { 'app.db': { tables: { items: { id: 'plain', url: 'path', tag: 'tag', body: 'plain' }, solo_vec: 'derived' } } } },
    maps: expMaps(), stagingDir: path.join(dir, 'stage'),
  });
  assert.equal(result.mode, 'full');
  assert.equal(result.reason, 'virtual_unsupported:solo_vec', 'a carryable module with no shadow tables has no row set either');
});

test('the module is read through its quotes and its case, and fts5 is never this rule answer', (t) => {
  const dir = tmpDir(t, 'sync-vec0-module-');
  // (a) the DDL forms a module name is written in.
  assert.equal(moduleOf('CREATE VIRTUAL TABLE t USING vec0(a)'), 'vec0');
  assert.equal(moduleOf('CREATE VIRTUAL TABLE t USING "Vec0"(a)'), 'vec0');
  assert.equal(moduleOf("CREATE VIRTUAL TABLE t USING 'vec0'(a)"), 'vec0');
  assert.equal(moduleOf('CREATE VIRTUAL TABLE t USING [vec0](a)'), 'vec0');
  assert.equal(moduleOf('create virtual table t using  VEC0 (a)'), 'vec0');
  assert.equal(moduleOf('CREATE TABLE t (a)'), '', 'a plain table names no module');
  assert.equal(moduleOf(null), '');

  // (b) integration: a quoted, upper-case spelling still carries, and the pass is incremental.
  const src = buildSource(path.join(dir, 'src.db'));
  {
    const db = tuned(new DatabaseSync(src));
    try {
      db.exec('PRAGMA writable_schema = ON');
      db.prepare('UPDATE sqlite_master SET sql = ? WHERE name = ?')
        .run(`CREATE VIRTUAL TABLE ${VEC} USING "VEC0"(id TEXT PRIMARY KEY, embedding FLOAT[4])`, VEC);
      db.exec('PRAGMA writable_schema = OFF');
      db.exec('PRAGMA schema_version = 9');
    } finally {
      db.close();
    }
  }
  const s0 = path.join(dir, 's0.db');
  const s1 = path.join(dir, 's1.db');
  fs.copyFileSync(src, s0);
  const probe = openRo(s0);
  try {
    assert.deepEqual(virtualTables(probe).map((v) => [v.name, v.module]), [[VEC, 'vec0']], 'the quoted upper-case module reads as vec0');
    assert.equal(uncarryable(virtualTables(probe)), null);
  } finally {
    probe.close();
  }
  const classes = classesOf();
  const maps = expMaps();
  const T = path.join(dir, 'T.db');
  migrateDb({ srcPath: s0, dstPath: T, dbFile: 'app.db', classes, maps });
  buildArtifacts(s0, { workDir: path.join(dir, 'page') });
  mutate(src);
  fs.copyFileSync(src, s1);
  const delta = changedRows({ oldSnap: s0, oldArtifacts: readArtifacts(s0), newFile: s1, refuseWal: true, workDir: path.join(dir, 'page') });
  const result = syncDb({ oldSnap: s0, newSnap: s1, targetDb: T, dbFile: 'app.db', classes, maps, stagingDir: path.join(dir, 'stage'), candidates: delta.tables });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);

  // (c) fts5 is never this rule's answer, however its DDL is spelled: its own rule in db-delta.js owns it.
  const fts = tuned(new DatabaseSync(path.join(dir, 'fts.db')));
  try {
    fts.exec("CREATE TABLE m (id INTEGER PRIMARY KEY, body TEXT); CREATE VIRTUAL TABLE m_fts USING fts5(body, content='m', content_rowid='id')");
    const found = virtualTables(fts);
    assert.deepEqual(found.map((v) => v.module), ['fts5']);
    assert.equal(uncarryable(found), null, 'fts5 is decided by its own rule, not here');
  } finally {
    fts.close();
  }
});

test('a WITHOUT ROWID shadow table travels whole', (t) => {
  const dir = tmpDir(t, 'sync-vec0-wr-');
  const { delta, result, T, full } = runDelta(dir, {
    weights: true,
    change: (source) => {
      mutate(source);
      // A WITHOUT ROWID table has no rowid for the page delta to name, so its candidate entry is `whole`.
      const db = tuned(new DatabaseSync(source));
      try { db.prepare(`UPDATE ${WEIGHTS} SET w = 7.5 WHERE k = 'w3'`).run(); } finally { db.close(); }
    },
  });
  assert.ok(delta.tables.has(WEIGHTS), 'the WR shadow table has a candidate');
  assert.equal(delta.tables.get(WEIGHTS).kind, 'whole', 'a WITHOUT ROWID table has no rowid to filter on');
  assert.equal(result.mode, 'incremental', `syncDb fell back (${result.reason})`);
  assert.ok(result.tables[WEIGHTS], 'the WR shadow table travels');
  assert.deepEqual(Object.keys(digestOf(T)).sort(), Object.keys(digestOf(full)).sort());
  assert.deepEqual(digestOf(T), digestOf(full), 'T must equal the full render, WR shadow table included');
});
