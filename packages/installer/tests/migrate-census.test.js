'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The closed-world census refuses brand cells the manifest does not cover, and never leaks a
// cell value into its result.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { censusDataDir, censusDelta, cellScan } = require('../lib/migrate/census');
const { LEGACY } = require('../lib/brand');
// The run-level proof drives `runMigrate` over the shared `--sync` fixture home (its
// databases are real-shaped) and instruments the two things a delta pass must not do.
const { runMigrate } = require('../lib/migrate');
const engine = require('../lib/migrate/engine');
const { buildTemplate, removeTemplate, copyHome, writeCoreDb } = require('./fixtures/sync-run-helpers');

// The fixture home is built ONCE for the run-level tests (see the appended block: the `test.before`
// below builds it, and each run-level test copies it privately).
let deltaTemplate = null;

// The identity name map (in tools the manifest is already current-keyed): what `censusDelta` reads off
// the run's `maps` object. A caller passes `maps.mapName`; here it is the identity.
const IDENTITY_MAPS = { mapName: (name) => name };

// The legacy brand data the kept fixtures below are BUILT from (brand.js LEGACY), so no kept fixture
// re-spells the old brand: `L_SPELL[8]` the lower dashed spelling, `[11]` the lower bare spelling;
// `L_HOME` the legacy home dir; `L_TAGS` the legacy session-agent kinds.
const L_SPELL = LEGACY.spellings;
const L_HOME = LEGACY.homeDirName;
const L_TAGS = LEGACY.sessionAgentKinds;

// export: keep-begin
// The legacy fixtures the census must still recognize as brand cells, built from the brand data above.
// Held through the export's rename, so `hasLegacyBrand` sees the same values in both trees; a bare
// literal would be renamed to the current brand and count zero cells.
const BRAND_VALUE = `${L_TAGS[0]}-abc`;
const SEMANTIC_VALUE = `the owner wrote about ${L_SPELL[8]} here`;
const PLAIN_BRAND_VALUE = `${L_SPELL[11]}-plain-cell`;
const LF = Object.freeze({
  brand: L_SPELL[11],
  x: `${L_SPELL[11]}-x`,
  token: `${L_SPELL[11]}-token`,
  history: `${L_SPELL[8]} history`,
  ignored: `${L_SPELL[11]}-ignored`,
  worker: `${L_SPELL[11]}-worker`,
  fts: `${L_SPELL[11]}-fts`,
  wal: `${L_SPELL[11]}-wal`,
  brainDb: LEGACY.brainDbFile,
  urlCol: `${L_SPELL[11]}_url`,
  boxA: `${L_SPELL[11]}-box-a`,
  imgPath: `/Users/example-alice/${L_HOME}/data/a.png`,
  reportPath: `/Users/example-alice/${L_HOME}/data/reports/r.md`,
});
// export: keep-end

function buildFixture(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'core.db'));
  db.exec(`
    CREATE TABLE reviewed (
      id INTEGER PRIMARY KEY,
      source TEXT,          -- class tag
      content TEXT,         -- class semantic
      n INTEGER,            -- class plain (numeric affinity)
      loose TEXT            -- NOT in the manifest -> unclassified
    );
  `);
  const insert = db.prepare('INSERT INTO reviewed (source, content, n, loose) VALUES (?, ?, ?, ?)');
  // An INTEGER column with TEXT affinity in practice: SQLite keeps the string (not numeric), so a
  // brand cell can sit in a plain-classed column — that is exactly what "uncovered" means.
  insert.run(BRAND_VALUE, SEMANTIC_VALUE, PLAIN_BRAND_VALUE, 'x');
  insert.run('plain', 'ok', 2, 'y');
  db.close();
}

test('census counts brand cells, refuses plain/unclassified, leaks no value', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-'));
  const dataDir = path.join(tmp, 'data');
  const classes = {
    schema: 1,
    dbs: {
      'core.db': {
        tables: {
          reviewed: { id: 'plain', source: 'tag', content: 'semantic', n: 'plain' },
          missing_from_source: { gone: 'tag' },
        },
      },
      'absent.db': { tables: {} },
    },
  };
  try {
    buildFixture(dataDir);

    const result = censusDataDir({ dataDir, classes });

    assert.equal(result.dbs.length, 2, 'one entry per database the manifest names');
    const core = result.dbs.find((d) => d.dbFile === 'core.db');
    const absent = result.dbs.find((d) => d.dbFile === 'absent.db');
    assert.equal(core.tables, 1);
    assert.equal(absent.tables, 0, 'an absent db file is not a refusal');

    const byColumn = Object.fromEntries(core.columns.map((c) => [c.column, c]));
    assert.equal(byColumn.source.class, 'tag');
    assert.equal(byColumn.source.brandCells, 1, 'the tag column carries one brand cell');
    assert.equal(byColumn.content.brandCells, 1, 'semantic brand cells are counted');
    assert.equal(byColumn.n.brandCells, 1);
    assert.equal(byColumn.n.class, 'plain');

    // uncovered: only the brand cell in a plain-classed column, and only that column.
    assert.deepEqual(core.uncovered, [{ table: 'reviewed', column: 'n', class: 'plain', brandCells: 1 }]);
    // unclassified: the source column nothing classes.
    assert.deepEqual(core.unclassified, [{ table: 'reviewed', column: 'loose' }]);
    assert.equal(result.ok, false);

    // Counts only: no cell value may appear anywhere in the result.
    const serialized = JSON.stringify(result);
    for (const value of [BRAND_VALUE, SEMANTIC_VALUE, PLAIN_BRAND_VALUE, LF.brand]) {
      assert.equal(serialized.includes(value), false, `census leaked a cell value: ${value}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a fully classified source is ok even with brand cells in semantic/secret columns', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-ok-'));
  const dataDir = path.join(tmp, 'data');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, 'core.db'));
    db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, source TEXT, token TEXT, content TEXT);
             INSERT INTO t (source, token, content) VALUES ('${LF.x}', '${LF.token}', '${LF.history}');`);
    db.close();
    const classes = { schema: 1, dbs: { 'core.db': { tables: { t: { id: 'plain', source: 'tag', token: 'secret', content: 'semantic' } } } } };
    const result = censusDataDir({ dataDir, classes });
    const core = result.dbs[0];
    assert.equal(core.unclassified.length, 0);
    assert.equal(core.uncovered.length, 0);
    assert.equal(result.ok, true);
    assert.equal(core.columns.find((c) => c.column === 'token').brandCells, 1, 'secret cells are counted, never uncovered');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// an ignored leftover and a virtual table are never read or reported, and a WITHOUT ROWID
// table (the `) WITHOUT ROWID, STRICT` shape that breaks DDL-text sniffing) is still scanned — by
// its primary key. The glob comes from the manifest, not from a regex over the DDL.
test('ignored leftovers and virtual tables are never read; a WITHOUT ROWID table is scanned by key', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-ignore-'));
  const dataDir = path.join(tmp, 'data');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, 'core.db'));
    db.exec(`
      CREATE TABLE legacy_cache (id INTEGER PRIMARY KEY, note TEXT);
      CREATE TABLE _retired_split__images (id INTEGER PRIMARY KEY, file_path TEXT);
      CREATE TABLE wr_tbl (id TEXT PRIMARY KEY, label TEXT) WITHOUT ROWID, STRICT;
      CREATE VIRTUAL TABLE notes_fts USING fts5(body);
      INSERT INTO legacy_cache (note) VALUES ('${LF.ignored}');
      INSERT INTO _retired_split__images (file_path) VALUES ('${LF.imgPath}');
      INSERT INTO wr_tbl (id, label) VALUES ('k1', '${LF.worker}'), ('k2', 'plain');
      INSERT INTO notes_fts (body) VALUES ('${LF.fts}');
    `);
    db.close();
    // `notes_fts` (virtual) and its shadow tables get NO manifest entry on purpose.
    const classes = {
      schema: 1,
      ignoreTables: ['legacy_*'],
      dbs: { 'core.db': { tables: { wr_tbl: { id: 'plain', label: 'tag' } } } },
    };
    const result = censusDataDir({ dataDir, classes });
    const core = result.dbs[0];

    const unclassified = core.unclassified.map((u) => `${u.table}.${u.column}`);
    assert.equal(unclassified.length, 0, `unexpected unclassified: ${unclassified.join(', ')}`);
    assert.equal(result.ok, true);
    assert.deepEqual(core.columns, [{ table: 'wr_tbl', column: 'id', class: 'plain', brandCells: 0, homePathCells: 0 },
      { table: 'wr_tbl', column: 'label', class: 'tag', brandCells: 1, homePathCells: 0 }],
    'only the WITHOUT ROWID table is scanned');
    assert.equal(core.tables, 1, 'the ignored and virtual tables are not counted');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// the census never opens the source in place. A read-only open of a WAL database still
// makes SQLite create `<db>-shm` beside the source, which would write under --from. The source is
// staged as a private copy (db + -wal, never -shm) and the copy is removed in a finally, so the
// source directory listing is identical before and after — while rows living only in the -wal are
// still counted.
test('a WAL source is read from a copy: the data dir is untouched and un-checkpointed rows count', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-wal-'));
  const buildDir = path.join(tmp, 'build');
  const dataDir = path.join(tmp, 'data');
  const stagingDir = path.join(tmp, 'staging');
  let live;
  try {
    fs.mkdirSync(buildDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Leave the log un-checkpointed: a clean close checkpoints and deletes the -wal, so the db/-wal
    // pair is assembled the way a writer that was killed mid-run leaves it.
    live = new DatabaseSync(path.join(buildDir, 'core.db'));
    live.exec('PRAGMA journal_mode = WAL');
    live.exec(`CREATE TABLE reviewed (id INTEGER PRIMARY KEY, source TEXT);
               INSERT INTO reviewed (source) VALUES ('${LF.wal}'), ('plain');`);
    for (const name of ['core.db', 'core.db-wal']) {
      fs.copyFileSync(path.join(buildDir, name), path.join(dataDir, name));
    }
    live.close();
    live = undefined;

    const before = fs.readdirSync(dataDir).sort();
    assert.deepEqual(before, ['core.db', 'core.db-wal'], 'fixture is a db plus an un-checkpointed -wal, no -shm');
    const classes = { schema: 1, dbs: { 'core.db': { tables: { reviewed: { id: 'plain', source: 'tag' } } } } };

    const result = censusDataDir({ dataDir, classes, stagingDir });

    assert.deepEqual(fs.readdirSync(dataDir).sort(), before, 'the census wrote under the source dir');
    assert.equal(fs.existsSync(stagingDir), false, 'the staging dir was left behind');
    const core = result.dbs[0];
    assert.equal(core.tables, 1);
    assert.equal(core.columns.find((c) => c.column === 'source').brandCells, 1,
      'rows committed to the -wal were not counted');
    assert.equal(result.ok, true);
  } finally {
    if (live) live.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// In a `--sync` run the caller names the file to READ for each database -- the run's own
// private snapshot -- so the census never byte-copies a live source (a raw copy of a multi-GB
// WAL main file, taken while the services wrote it, was torn and the census refused on `database disk
// image is malformed`). The caller-owned snapshot is read IN PLACE: never copied a second time, never
// removed. The two counts below tell the two files apart -- the source holds 1 brand cell, the snapshot 2.
test('readSource names the snapshot the census reads, and no second copy is staged', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-snapshot-'));
  const dataDir = path.join(tmp, 'data');
  const snapDir = path.join(tmp, 'snap');
  const stagingDir = path.join(tmp, 'staging');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(snapDir, { recursive: true });
    // The LIVE source: one brand cell.
    const live = new DatabaseSync(path.join(dataDir, 'core.db'));
    live.exec(`CREATE TABLE reviewed (id INTEGER PRIMARY KEY, source TEXT);
               INSERT INTO reviewed (source) VALUES ('${LF.wal}');`);
    live.close();
    // The caller's own snapshot (a different file): two brand cells.
    const snap = path.join(snapDir, 'core.db');
    const sdb = new DatabaseSync(snap);
    sdb.exec(`CREATE TABLE reviewed (id INTEGER PRIMARY KEY, source TEXT);
              INSERT INTO reviewed (source) VALUES ('${LF.wal}'), ('${LF.wal}');`);
    sdb.close();

    const classes = { schema: 1, dbs: { 'core.db': { tables: { reviewed: { id: 'plain', source: 'tag' } } } } };
    const asked = [];
    const readSource = ({ dbFile, dbPath }) => { asked.push({ dbFile, dbPath }); return snap; };

    const result = censusDataDir({ dataDir, classes, stagingDir, readSource });

    assert.deepEqual(asked, [{ dbFile: 'core.db', dbPath: path.join(dataDir, 'core.db') }], 'readSource is asked once, with the SOURCE path');
    const core = result.dbs[0];
    assert.equal(core.columns.find((c) => c.column === 'source').brandCells, 2,
      'the census read the caller-named snapshot (2 brand cells), never the live source (1)');
    assert.equal(fs.existsSync(snap), true, 'the caller-owned snapshot is a caller asset: never removed');
    assert.equal(fs.existsSync(stagingDir), false, 'the census staged a second copy of a private snapshot');
    assert.deepEqual(fs.readdirSync(snapDir).sort(), ['core.db'], 'the snapshot dir is untouched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The fallback: `readSource` naming the source ITSELF (`--final`'s stopped source, `--from-staged`) or
// answering nothing keeps the long-standing private staged copy, so a non-sync run is byte-identical.
test('readSource naming the source itself (or answering nothing) keeps the private staged copy', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-snapshot-src-'));
  const dataDir = path.join(tmp, 'data');
  const stagingDir = path.join(tmp, 'staging');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, 'core.db'));
    db.exec(`CREATE TABLE reviewed (id INTEGER PRIMARY KEY, source TEXT);
             INSERT INTO reviewed (source) VALUES ('${LF.wal}');`);
    db.close();
    const classes = { schema: 1, dbs: { 'core.db': { tables: { reviewed: { id: 'plain', source: 'tag' } } } } };

    const fromSource = censusDataDir({ dataDir, classes, stagingDir, readSource: ({ dbPath }) => dbPath });
    assert.equal(fromSource.dbs[0].columns.find((c) => c.column === 'source').brandCells, 1, 'the source itself was read');
    assert.equal(fs.existsSync(stagingDir), false, 'the staged copy was removed');
    const fromNull = censusDataDir({ dataDir, classes, stagingDir, readSource: () => null });
    assert.equal(fromNull.dbs[0].columns.find((c) => c.column === 'source').brandCells, 1, 'a null answer reads the source');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// the committed manifest is keyed by CURRENT names while the source still spells the LEGACY
// brand, so every lookup goes through the name map — `classes.dbs[mapName(dbFile)]`, then
// mapName(table) and mapName(column). Before this, the census resolved raw source names, and any
// caller whose manifest was not re-keyed saw the whole database as unclassified.
test('an export-pair run resolves the source names through the CURRENT-keyed manifest', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-export-'));
  const dataDir = path.join(tmp, 'data');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, LF.brainDb)); // the LEGACY file name
    db.exec(`
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY,
        ${LF.urlCol} TEXT,     -- manifest key: memda_url
        source TEXT,           -- tag
        report_path TEXT       -- path
      );
      INSERT INTO memories (${LF.urlCol}, source, report_path)
        VALUES ('https://example.ts.net/thing', '${LF.boxA}', '${LF.reportPath}');
    `);
    db.close();

    // The export's CURRENT side, position-aligned with LEGACY.spellings (Memda x5, MEMDA x3, memda x4).
    const brand = {
      legacy: LEGACY,
      current: {
        homeDirName: '.memda',
        spellings: ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'],
        brainDbFile: 'memda-brain.db',
        brainIdentityFile: 'memda-brain-identity.json',
        identityPrefix: 'memda-',
      },
    };
    // Keyed the way the export produces it: db file and column both on the CURRENT side.
    const classes = {
      schema: 1,
      dbs: {
        'memda-brain.db': {
          tables: { memories: { id: 'plain', memda_url: 'semantic', source: 'tag', report_path: 'path' } },
        },
      },
    };

    const result = censusDataDir({ dataDir, classes, brand });

    assert.equal(result.dbs.length, 1, 'the source database resolves through mapName(memda-brain.db)');
    const brain = result.dbs[0];
    assert.equal(brain.dbFile, LF.brainDb, 'the source name is what a refusal names');
    assert.equal(brain.tables, 1);
    assert.deepEqual(brain.unclassified, [], 'the CURRENT-keyed columns class the source columns');
    assert.equal(result.ok, true);
    const byColumn = Object.fromEntries(brain.columns.map((c) => [c.column, c]));
    assert.equal(byColumn[LF.urlCol].class, 'semantic', `manifest memda_url classes the source column ${LF.urlCol}`);
    assert.equal(byColumn.source.brandCells, 1, 'the LEGACY spelling in a tag cell is still counted');
    assert.equal(byColumn.report_path.homePathCells, 1, 'the LEGACY home dir in a path cell is still counted');

    // No accommodation for a source-keyed manifest: one resolves to no coverage at all rather than
    // classifying by raw name, so the caller must pass the committed manifest as-is.
    const sourceKeyed = censusDataDir({ dataDir, classes: { schema: 1, dbs: { [LF.brainDb]: { tables: { memories: { id: 'plain', [LF.urlCol]: 'semantic' } } } } }, brand });
    assert.deepEqual(sourceKeyed.dbs, [], 'a source-keyed manifest must not resolve');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// a database whose header is intact but whose PAGES are corrupt opens cleanly (node:sqlite
// defers the header read) and fails on the first row read with a bare `database disk image is
// malformed`. The census names it -- the source path and the `census` operation -- so the refusal says
// which database is unreadable, and the database is never skipped (the throw travels).
test('a page-overwritten database refuses the census, naming the file and the operation', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-corrupt-'));
  const dataDir = path.join(tmp, 'data');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'core.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE reviewed (id INTEGER PRIMARY KEY, note TEXT)');
    const ins = db.prepare('INSERT INTO reviewed (note) VALUES (?)');
    // One transaction: an autocommit insert fsyncs per row and this box's fsync is slow under load.
    db.exec('BEGIN');
    for (let i = 0; i < 2000; i += 1) ins.run(`row-${i}-${'x'.repeat(200)}`);
    db.exec('COMMIT');
    db.close();
    // Overwrite a data page (page 3): the header and the schema page stay valid, so the file still
    // opens -- the scan of `reviewed` is what reads the torn page and fails (SQLITE_CORRUPT).
    const size = fs.statSync(file).size;
    assert.ok(size > 8192 + 4096, 'the fixture has at least three data pages');
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, 8192);
    fs.closeSync(fd);
    const classes = { schema: 1, dbs: { 'core.db': { tables: { reviewed: { id: 'plain', note: 'semantic' } } } } };

    assert.throws(() => censusDataDir({ dataDir, classes }), (error) => {
      assert.equal(error.name, 'UnreadableDatabaseError');
      assert.equal(error.operation, 'census');
      assert.equal(error.code, 'unreadable_database');
      // The refusal names the SOURCE file, never the private staged copy.
      assert.match(error.message, /^census .*core\.db: /, error.message);
      assert.match(error.message, /malformed/i, error.message);
      return true;
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The runtime and residue kinds have a class, not a refusal. A runtime table is
// reported and never row-scanned; a residue table's brand/home-path cells are COUNTED and reported;
// a residue COLUMN carrying brand cells REFUSES with its name and is left for the operator.
test('runtime and residue tables are classed, not refused; a brand-bearing residue column refuses', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-d10-'));
  const dataDir = path.join(tmp, 'data');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, 'core.db'));
    db.exec(`
      CREATE TABLE kept (id INTEGER PRIMARY KEY, note TEXT);
      CREATE TABLE residue_tbl (id INTEGER PRIMARY KEY, payload TEXT);
      CREATE TABLE extra_col (id INTEGER PRIMARY KEY, note TEXT, stale_at TEXT);
      CREATE VIRTUAL TABLE embedding_vec_example USING fts5(body);
      INSERT INTO kept (note) VALUES ('plain');
      INSERT INTO residue_tbl (payload) VALUES ('${LF.brand}'), ('ok');
      INSERT INTO extra_col (note, stale_at) VALUES ('ok', '${LF.brand}');
      INSERT INTO embedding_vec_example (body) VALUES ('${LF.fts}');
    `);
    db.close();
    const classes = {
      schema: 1,
      runtimeTables: ['embedding_vec_*'],
      residueTables: { 'core.db': { residue_tbl: 'residue (fixture)' } },
      residueColumns: { 'core.db': { 'extra_col.stale_at': 'residue (fixture)' } },
      dbs: { 'core.db': { tables: { kept: { id: 'plain', note: 'semantic' },
        extra_col: { id: 'plain', note: 'semantic' } } } },
    };
    const result = censusDataDir({ dataDir, classes });
    const core = result.dbs[0];

    assert.ok(core.runtime.includes('embedding_vec_example'), 'the runtime table is reported');
    assert.equal(core.unclassified.length, 0, `unexpected unclassified: ${JSON.stringify(core.unclassified)}`);
    const residue = core.residue.find((entry) => entry.table === 'residue_tbl');
    assert.ok(residue && Array.isArray(residue.columns), 'the residue table is reported with its columns');
    assert.equal(residue.columns.find((c) => c.column === 'payload').brandCells, 1, 'the residue cells are counted');
    // The brand-bearing residue COLUMN refuses with its name; the table-level residue cells do not.
    assert.deepEqual(core.uncovered, [{ table: 'extra_col', column: 'stale_at', class: 'residue', brandCells: 1 }]);
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(LF.brand), false, 'the census leaked a cell value');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Page-delta mode (`cells:false`) runs the SCHEMA-level census only -- it walks
// table_list/xinfo and the manifest classification but reads no source cell. Every counter is `null`
// (never 0) and `cellsScanned` is false, so a reader cannot mistake "not scanned" for "none found". The
// instrumented scanner proves the read count is exactly 0.
test('delta mode (cells:false) reads no source cell, reports null counters, keeps the schema-level refusals', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-delta-mode-'));
  const dataDir = path.join(tmp, 'data');
  const classes = {
    schema: 1,
    dbs: { 'core.db': { tables: { reviewed: { id: 'plain', source: 'tag', content: 'semantic', n: 'plain' } } } },
    generatedFrom: { 'core.db': { userVersion: 9 } },
  };
  try {
    buildFixture(dataDir);
    const spy = t.mock.method(cellScan, 'countCells');
    const result = censusDataDir({ dataDir, classes, cells: false });

    assert.equal(spy.mock.calls.length, 0, 'delta mode read a source cell');

    const core = result.dbs.find((d) => d.dbFile === 'core.db');
    assert.equal(core.cellsScanned, false);
    assert.equal(core.tables, 1, 'the table_list walk still runs');
    // The manifest column walk still runs, but every counter is null -- never 0.
    const byColumn = Object.fromEntries(core.columns.map((c) => [c.column, c]));
    assert.equal(byColumn.source.class, 'tag');
    assert.equal(byColumn.source.brandCells, null);
    assert.equal(byColumn.source.homePathCells, null);
    assert.equal(core.columns.length, 4, JSON.stringify(core.columns));
    // `loose` is not in the manifest: unclassified is schema-level and still reported.
    assert.deepEqual(core.unclassified, [{ table: 'reviewed', column: 'loose' }]);
    // No cell was read, so nothing can be `uncovered` (a plain column's brand cells are unknown).
    assert.deepEqual(core.uncovered, []);
    assert.equal(result.ok, false);
    // No cell VALUE leaks in either mode.
    assert.equal(JSON.stringify(result).includes(BRAND_VALUE), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The full census (the default) is untouched -- it reads the cell scanner and its counts are
// numeric with `cellsScanned: true`.
test('the full census (default) reads the cell scanner: numeric counts, cellsScanned true', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-full-mode-'));
  const dataDir = path.join(tmp, 'data');
  const classes = {
    schema: 1,
    dbs: { 'core.db': { tables: { reviewed: { id: 'plain', source: 'tag', content: 'semantic', n: 'plain' } } } },
  };
  try {
    buildFixture(dataDir);
    const spy = t.mock.method(cellScan, 'countCells');
    const result = censusDataDir({ dataDir, classes });
    assert.ok(spy.mock.calls.length > 0, 'the full census read no cell');
    const core = result.dbs.find((d) => d.dbFile === 'core.db');
    assert.equal(core.cellsScanned, true);
    const byColumn = Object.fromEntries(core.columns.map((c) => [c.column, c]));
    assert.equal(byColumn.source.brandCells, 1);
    assert.equal(byColumn.n.class, 'plain');
    assert.deepEqual(core.uncovered, [{ table: 'reviewed', column: 'n', class: 'plain', brandCells: 1 }]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// `censusDelta(dPath, { dbFile, classes, maps })` counts the same brand/home-path
// cells as the full census, over the delta database D only. On a D that holds every row of the source
// the two must agree column for column.
test('censusDelta counts equal the full census counts on a D holding every row', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-delta-'));
  const dataDir = path.join(tmp, 'data');
  const classes = {
    schema: 1,
    dbs: { 'core.db': { tables: { reviewed: { id: 'plain', source: 'tag', content: 'semantic', n: 'plain' } } } },
  };
  try {
    buildFixture(dataDir);
    // D: the whole source (its schema and every row) -- syncDb's D for a source whose every row changed.
    const dPath = path.join(tmp, 'core.d');
    fs.copyFileSync(path.join(dataDir, 'core.db'), dPath);

    const full = censusDataDir({ dataDir, classes }).dbs[0];
    const delta = censusDelta(dPath, { dbFile: 'core.db', classes, maps: IDENTITY_MAPS });

    assert.equal(delta.dbFile, 'core.db');
    assert.equal(delta.cellsScanned, true);
    assert.equal(delta.tables, full.tables);
    const counts = (r) => r.columns.map((c) => [c.table, c.column, c.class, c.brandCells, c.homePathCells]);
    assert.deepEqual(counts(delta), counts(full), 'delta counts must equal the full census counts');
    assert.deepEqual(delta.unclassified, full.unclassified);
    assert.deepEqual(delta.uncovered, full.uncovered);
    // The delta database is a caller asset: read in place, never copied and never removed.
    assert.equal(fs.existsSync(dPath), true);
    assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('core.d-')), [], 'censusDelta staged a copy or left a sidecar');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A NEW table the manifest does not class is schema-level, so delta mode refuses it
// with exactly the full census's refusal (`unclassified column <db>.<table>.<col>`).
test('delta mode still reports an unclassified new table (census half)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-delta-newtable-'));
  const dataDir = path.join(tmp, 'data');
  const classes = { schema: 1, dbs: { 'core.db': { tables: { reviewed: { id: 'plain', source: 'tag', content: 'semantic', n: 'plain' } } } } };
  try {
    buildFixture(dataDir);
    const db = new DatabaseSync(path.join(dataDir, 'core.db'));
    db.exec('CREATE TABLE brand_new (id INTEGER PRIMARY KEY, payload TEXT)');
    db.close();

    const full = censusDataDir({ dataDir, classes });
    const delta = censusDataDir({ dataDir, classes, cells: false });
    const unclassified = (r) => r.dbs[0].unclassified.map((u) => `${u.table}.${u.column}`).sort();
    assert.deepEqual(unclassified(delta), unclassified(full), 'both modes must name the same unclassified columns');
    assert.ok(unclassified(delta).includes('brand_new.id') && unclassified(delta).includes('brand_new.payload'), JSON.stringify(unclassified(delta)));
    assert.equal(full.ok, false);
    assert.equal(delta.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// The RUN-level proof. A `deltaChecks` pass must run NO census cell scan over the
// source and NO whole-source per-DB plan; run 0 and `--full-checks` (deltaChecks:false) keep today's
// full path. The home is the shared `--sync` fixture; the run itself is the read-only plan path, which
// reaches the same census + per-DB plan loop.

test.before(() => {
  deltaTemplate = buildTemplate();
});

test.after(() => {
  removeTemplate(deltaTemplate);
});

// The read-only plan options over the fixture home (no verb writes nothing under --home).
const planOpts = (f, extra = {}) => ({
  from: f.srcRoot, home: f.toHome, homedir: f.toHome, platform: 'linux', sandbox: true, dryRun: true, log: () => {}, ...extra,
});

test('deltaChecks:true runs no census cell scan and no whole-source engine plan', async (t) => {
  const f = copyHome(deltaTemplate, t, 'migrate-census-delta-run-');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  const scan = t.mock.method(cellScan, 'countCells');
  const snap = t.mock.method(engine, 'planSnapshot');

  const result = await runMigrate(planOpts(f, { deltaChecks: true }));

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(scan.mock.calls.length, 0, 'delta mode read a source cell');
  assert.equal(snap.mock.calls.length, 0, 'delta mode ran the whole-source engine plan');
  // The per-DB whole-source plan was skipped (the deferred marker is what the result carries).
  assert.ok(result.dbs.length > 0, 'the run planned no databases');
  for (const db of result.dbs) assert.deepEqual(db.plan, { deferred: 'delta' }, JSON.stringify(db));
});

test('deltaChecks:false runs the full census and the per-DB plan (today\'s behaviour)', async (t) => {
  const f = copyHome(deltaTemplate, t, 'migrate-census-full-run-');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  const scan = t.mock.method(cellScan, 'countCells');

  const result = await runMigrate(planOpts(f));

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.ok(scan.mock.calls.length > 0, 'the full census read no cell');
  for (const db of result.dbs) {
    assert.ok(db.plan && db.plan.classChanges !== undefined, `the per-DB plan did not run: ${JSON.stringify(db)}`);
  }
});

test('deltaChecks:true still refuses an unclassified new table, with the same refusal', async (t) => {
  const f = copyHome(deltaTemplate, t, 'migrate-census-delta-unclass-');
  writeCoreDb(f.dataDir, [{ id: 1, cwd: f.srcRoot, title: 'one' }]);
  // A NEW table nothing classes, inside a database the manifest names.
  const db = new DatabaseSync(path.join(f.dataDir, 'core.db'));
  db.exec('CREATE TABLE brand_new (id INTEGER PRIMARY KEY, payload TEXT)');
  db.close();

  const full = await runMigrate(planOpts(f));
  const delta = await runMigrate(planOpts(f, { deltaChecks: true }));

  assert.equal(full.exitCode, 1, JSON.stringify(full.refusals));
  assert.equal(delta.exitCode, 1, JSON.stringify(delta.refusals));
  const lines = (r) => r.refusals.filter((l) => /unclassified column core\.db\.brand_new\./.test(l)).sort();
  assert.ok(lines(full).length > 0, JSON.stringify(full.refusals));
  assert.deepEqual(lines(delta), lines(full), 'delta mode must name the same unclassified columns');
});
