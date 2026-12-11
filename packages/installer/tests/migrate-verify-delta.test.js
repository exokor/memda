'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The
// window verify -- the verifier restricted to a table's candidate keys, plus the page-scan COUNT proof.
//
// The fixtures are hand-written SQL (never engine.js), so a bug in the engine cannot make them pass,
// and the brand pair is the tools tree's own (LEGACY === CURRENT), so every map is the identity and a
// correct pair is the source copied verbatim.
//
// A target row deleted (not in any key set) fails the COUNT proof, for that table only.
// A cell changed on a row IN the key set is one `value` mismatch, with no value in the report.
// No result JSON contains any of the fixture's cell strings (a sentinel is planted in the data).
// A SOURCE count for SQLite's own bookkeeping (`sqlite_sequence`) is not proved: the source's page
// walk counts it, the target's skips it, so comparing the two would fail every source holding a sequence
// counter. A real per-table mismatch is still caught.
// Also: pageCounts equals SELECT count(*) for every table, incl. a WITHOUT ROWID table and a table
// whose rows overflow; a keyed verify of an unchanged pair over all rowids reports 0 mismatches; a
// table not named in the key map is reported `{ skipped: 'unchanged' }`.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { LEGACY } = require('../lib/brand');
const { verifyDb } = require('../lib/migrate/verify');
const { countProof, pageCounts } = require('../lib/migrate/sync/count-proof');

// In tools LEGACY === CURRENT, so every value map (and mapName) is the identity: a correct migrated
// pair is the source copied byte for byte.
const BRAND = { legacy: LEGACY, current: LEGACY };
const FROM_HOME = '/Users/example-alice';
const TO_HOME = '/Users/example-alice';

const DDL = [
  'CREATE TABLE alpha (id INTEGER PRIMARY KEY, name TEXT, big TEXT, secret TEXT, num INTEGER)',
  'CREATE TABLE notes (body TEXT)',
  'CREATE TABLE wr (id TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID',
].join(';\n');

const MANIFEST = {
  dbs: {
    'core.db': {
      tables: {
        alpha: { id: 'plain', name: 'tag', big: 'tag', secret: 'secret', num: 'plain' },
        notes: { body: 'tag' },
        wr: { id: 'plain', v: 'tag' },
      },
    },
  },
};

// A string that appears ONLY inside cell values: if it ever reaches a result, the test fails.
const SENTINEL = 'SENTINEL-CELL-DO-NOT-PRINT';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-verify-delta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One database carrying the fixture: `alpha` (a rowid table, `big` long enough to overflow), `notes`
// (a rowid table with NO declared primary key: its verifier key is the rowid) and `wr` (WITHOUT ROWID).
function writeDb(file, { rows = 20, big = false, notes = 3, wr = 3 } = {}) {
  const db = new DatabaseSync(file);
  try {
    db.exec(DDL);
    const insA = db.prepare('INSERT INTO alpha (id, name, big, secret, num) VALUES (?, ?, ?, ?, ?)');
    const insN = db.prepare('INSERT INTO notes (body) VALUES (?)');
    const insW = db.prepare('INSERT INTO wr (id, v) VALUES (?, ?)');
    db.exec('BEGIN');
    for (let i = 1; i <= rows; i += 1) {
      insA.run(i, `${SENTINEL}-a${i}`, big ? 'B'.repeat(6000) : 'small', `tok-${i}`, i * 2);
    }
    for (let i = 1; i <= notes; i += 1) insN.run(`${SENTINEL}-n${i}`);
    for (let i = 1; i <= wr; i += 1) insW.run(`wr${i}`, `${SENTINEL}-w${i}`);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function buildPair(dir, opts) {
  const srcPath = path.join(dir, 'core.db');
  const dstPath = path.join(dir, 'core.migrated.db');
  writeDb(srcPath, opts);
  writeDb(dstPath, opts);
  return { srcPath, dstPath };
}

function updateDb(file, sql) {
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

// Every rowid of a rowid table, as the BigInt64Array the caller passes ({ kind: 'rowid' }).
function allRowids(file, table) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT rowid AS r FROM "${table}" ORDER BY rowid`).all();
    return BigInt64Array.from(rows.map((row) => BigInt(row.r)));
  } finally {
    db.close();
  }
}

function sqlCount(file, table) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n;
  } finally {
    db.close();
  }
}

// One database whose schema holds SQLite's own `sqlite_sequence` (two AUTOINCREMENT tables, so it has
// two rows) beside two ordinary tables in the fixture.
const SEQ_DDL = [
  'CREATE TABLE alpha (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)',
  'CREATE TABLE beta (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)',
  'CREATE TABLE notes (body TEXT)',
].join(';\n');

function writeSeqDb(file, { rows = 20 } = {}) {
  const db = new DatabaseSync(file);
  try {
    db.exec(SEQ_DDL);
    db.exec('BEGIN');
    const a = db.prepare('INSERT INTO alpha (name) VALUES (?)');
    const b = db.prepare('INSERT INTO beta (v) VALUES (?)');
    const n = db.prepare('INSERT INTO notes (body) VALUES (?)');
    for (let i = 1; i <= rows; i += 1) a.run(`row ${i}`);
    b.run('one');
    n.run('note one');
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function verify(opts) {
  return verifyDb({ dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME, ...opts });
}

// An fts5 database: one fts5 virtual table (`docs_fts`) whose shadow tables appear for real in
// sqlite_master, beside an ordinary table. `batch` chooses the insert batching (one transaction vs one
// autocommit per document), so two builds hold the SAME documents with a DIFFERENT segment/merge
// history -- which is what makes the `_data`/`_idx` structural counts differ.
const FTS_DDL = [
  'CREATE VIRTUAL TABLE docs_fts USING fts5(body)',
  'CREATE TABLE plain (id INTEGER PRIMARY KEY, v TEXT)',
].join(';\n');

function writeFtsDb(file, { docs = 200, batch = true } = {}) {
  const db = new DatabaseSync(file);
  try {
    db.exec(FTS_DDL);
    db.exec("INSERT INTO plain (v) VALUES ('p1'), ('p2'), ('p3')"); // an ordinary table, equal on both sides
    const ins = db.prepare('INSERT INTO docs_fts (body) VALUES (?)');
    if (batch) db.exec('BEGIN');
    for (let i = 1; i <= docs; i += 1) ins.run(`${SENTINEL}-fts${i} body words`);
    if (batch) db.exec('COMMIT');
  } finally {
    db.close();
  }
}

// A database whose ONLY table is the ordinary `x_data`: the `_data` suffix alone is not fts5 structure.
function writeXDataDb(file, { rows = 5 } = {}) {
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE x_data (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO x_data (v) VALUES (?)');
    db.exec('BEGIN');
    for (let i = 1; i <= rows; i += 1) ins.run(`${SENTINEL}-x${i}`);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

test('pageCounts equals SELECT count(*) for every table, incl. WITHOUT ROWID and overflow rows', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20, big: true });
  const counts = pageCounts(srcPath);
  for (const table of ['alpha', 'notes', 'wr']) {
    assert.strictEqual(counts[table], sqlCount(srcPath, table), `${table} page count`);
  }
  assert.strictEqual(counts.alpha, 20);
  assert.strictEqual(counts.notes, 3);
  assert.strictEqual(counts.wr, 3);
  // The target, counted the same way, agrees too (the count proof reads its pages, not its rows).
  assert.deepEqual(pageCounts(dstPath), counts);
});

test('a correct pair passes the count proof with no intentional drops', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20, big: true });
  const result = countProof({ sourceCounts: pageCounts(srcPath), targetFile: dstPath, maps: { mapName: (n) => n }, drops: null });
  assert.strictEqual(result.ok, true);
  assert.deepEqual(result.tables.map((x) => x.table), ['alpha', 'notes', 'wr']);
  assert.ok(result.tables.every((x) => x.ok && x.target === x.source && x.drops === 0));
});

test('countProof subtracts the plan intentional drops per table (mapName maps the source name)', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  updateDb(dstPath, 'DELETE FROM alpha WHERE id IN (19, 20)'); // two rows the plan set aside
  const result = countProof({
    sourceCounts: { 'legacy-alpha.db': 20 },
    targetFile: srcPath,
    maps: { mapName: () => 'alpha' },
    drops: { 'legacy-alpha.db': 0 },
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.tables[0].target, 20);
  // The same table with no drop recorded is a mismatch (the proof is `target === source - drops`).
  const short = countProof({ sourceCounts: { 'legacy-alpha.db': 20 }, targetFile: dstPath, maps: { mapName: () => 'alpha' }, drops: null });
  assert.strictEqual(short.ok, false);
  assert.strictEqual(short.tables[0].target, 18);
});

test('deleting one target row fails the count proof, for that table only', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  updateDb(dstPath, 'DELETE FROM alpha WHERE id = 7');
  const result = countProof({ sourceCounts: pageCounts(srcPath), targetFile: dstPath, maps: { mapName: (n) => n } });
  assert.strictEqual(result.ok, false);
  assert.deepEqual(result.tables.filter((x) => !x.ok).map((x) => x.table), ['alpha']);
  const beta = result.tables.filter((x) => x.ok).map((x) => x.table);
  assert.ok(beta.includes('notes') && beta.includes('wr'), 'the other tables still pass');
});

test('keyed verify reports exactly one value mismatch, and never the value', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20, big: true });
  updateDb(dstPath, `UPDATE alpha SET name = '${SENTINEL}-CORRUPTED' WHERE id = 3`);
  const keys = new Map([['alpha', { kind: 'rowid', rowids: BigInt64Array.of(3n) }]]);
  const result = verify({ srcPath, dstPath, keys });
  assert.deepEqual(result.mismatches, [{ table: 'alpha', pk: 3, column: 'name', kind: 'value' }]);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.tables.alpha.expectedRows, 1);
  assert.strictEqual(result.tables.alpha.actualRows, 1);
});

test('no result JSON carries any fixture cell string', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20, big: true });
  updateDb(dstPath, `UPDATE alpha SET name = '${SENTINEL}-CORRUPTED', secret = '${SENTINEL}-LEAKED' WHERE id = 3`);
  updateDb(dstPath, `UPDATE notes SET body = '${SENTINEL}-CORRUPT-NOTE' WHERE rowid = 2`);
  updateDb(dstPath, `UPDATE wr SET v = '${SENTINEL}-CORRUPT-WR' WHERE id = 'wr2'`);
  const keys = new Map([
    ['alpha', { kind: 'rowid', rowids: BigInt64Array.of(3n) }],
    ['notes', { kind: 'rowid', rowids: BigInt64Array.of(2n) }],
    ['wr', { kind: 'whole' }],
  ]);
  const result = verify({ srcPath, dstPath, keys });
  const printed = JSON.stringify(result);
  assert.ok(result.mismatches.length >= 1);
  assert.ok(!printed.includes(SENTINEL), 'no cell value (sentinel) may appear anywhere in the result');
});

test('keyed verify of an unchanged pair over all rowids reports 0 mismatches', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20, big: true });
  const keys = new Map([
    ['alpha', { kind: 'rowid', rowids: allRowids(srcPath, 'alpha') }],
    ['notes', { kind: 'rowid', rowids: allRowids(srcPath, 'notes') }],
    ['wr', { kind: 'whole' }],
  ]);
  const result = verify({ srcPath, dstPath, keys });
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.tables.alpha.expectedRows, 20);
  assert.strictEqual(result.tables.alpha.actualRows, 20);
  assert.strictEqual(result.tables.notes.expectedRows, 3);
});

test('a table not named in the key map is reported skipped: unchanged', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  // A corruption in a table the delta did NOT name must NOT be reported by the keys run.
  updateDb(dstPath, `UPDATE notes SET body = '${SENTINEL}-UNSEEN' WHERE rowid = 1`);
  const keys = new Map([['alpha', { kind: 'rowid', rowids: BigInt64Array.of(1n) }]]);
  const result = verify({ srcPath, dstPath, keys });
  assert.deepEqual(result.tables.notes, { skipped: 'unchanged' });
  assert.deepEqual(result.tables.wr, { skipped: 'unchanged' });
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
});

test('a rowid-keyed table (no declared PRIMARY KEY) is restricted and diffed by rowid', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  updateDb(dstPath, 'DELETE FROM notes WHERE rowid = 2'); // a migration that failed to delete
  const keys = new Map([['notes', { kind: 'rowid', rowids: allRowids(srcPath, 'notes') }]]);
  const result = verify({ srcPath, dstPath, keys });
  assert.deepEqual(result.mismatches, [{ table: 'notes', pk: 2, column: null, kind: 'missing_row' }]);
  assert.strictEqual(result.tables.notes.expectedRows, 3);
  assert.strictEqual(result.tables.notes.actualRows, 2);
});

test('a WITHOUT ROWID table named with a rowid entry falls back to the whole table', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  updateDb(dstPath, `UPDATE wr SET v = '${SENTINEL}-WR-CORRUPT' WHERE id = 'wr3'`);
  // wr has no rowid, so it cannot be rowid-restricted: the entry degrades to a whole-table compare,
  // which still reports the corruption (in CURRENT names, and never the value).
  const keys = new Map([['wr', { kind: 'rowid', rowids: BigInt64Array.of(3n) }]]);
  const result = verify({ srcPath, dstPath, keys });
  assert.deepEqual(result.mismatches, [{ table: 'wr', pk: 'wr3', column: 'v', kind: 'value' }]);
  assert.ok(!JSON.stringify(result).includes(SENTINEL));
});

test('an empty rowid set compares no rows of that table', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  updateDb(dstPath, `UPDATE alpha SET name = '${SENTINEL}-X' WHERE id = 5`);
  const keys = new Map([['alpha', { kind: 'rowid', rowids: new BigInt64Array(0) }]]);
  const result = verify({ srcPath, dstPath, keys });
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.tables.alpha.expectedRows, 0);
  assert.strictEqual(result.tables.alpha.actualRows, 0);
});

test('a source row missing from the target is missing_row under the key restriction', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  updateDb(dstPath, 'DELETE FROM alpha WHERE id = 4'); // a target the migration dropped
  const keys = new Map([['alpha', { kind: 'rowid', rowids: BigInt64Array.of(4n) }]]);
  const result = verify({ srcPath, dstPath, keys });
  assert.deepEqual(result.mismatches, [{ table: 'alpha', pk: 4, column: null, kind: 'missing_row' }]);
});

test('an empty key map skips every table (nothing is read)', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  updateDb(dstPath, `UPDATE alpha SET name = '${SENTINEL}-X' WHERE id = 5`);
  const result = verify({ srcPath, dstPath, keys: new Map() });
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
  for (const table of ['alpha', 'notes', 'wr']) {
    assert.deepEqual(result.tables[table], { skipped: 'unchanged' }, table);
  }
});

test('a whole entry compares the whole table even in a keys run', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  updateDb(dstPath, `UPDATE alpha SET num = 9999 WHERE id = 12`);
  const keys = new Map([
    ['alpha', { kind: 'whole' }],
    ['notes', { kind: 'rowid', rowids: allRowids(srcPath, 'notes') }],
  ]);
  const result = verify({ srcPath, dstPath, keys });
  assert.deepEqual(result.mismatches, [{ table: 'alpha', pk: 12, column: 'num', kind: 'value' }]);
  assert.strictEqual(result.tables.alpha.expectedRows, 20);
  assert.deepEqual(result.tables.wr, { skipped: 'unchanged' });
});

test('pageCounts refuses a non-database and a missing file by name', (t) => {
  const dir = tmpDir(t);
  const junk = path.join(dir, 'junk.db');
  fs.writeFileSync(junk, 'not a sqlite database at all');
  assert.throws(() => pageCounts(junk), /junk\.db|not a database|file is encrypted/i);
  assert.throws(() => pageCounts(path.join(dir, 'absent.db')), /.+/);
  assert.throws(() => countProof({ sourceCounts: { alpha: 1 }, targetFile: path.join(dir, 'absent.db'), maps: { mapName: (n) => n } }), /absent\.db|unable to open|no such file/i);
});

test('inPlace: the run\'s own snapshot is verified read-only in place, with no staged copy and the same verdict', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, { rows: 20 });
  const staged = verify({ srcPath, dstPath });
  const copies = t.mock.method(fs, 'copyFileSync');
  const inPlace = verify({ srcPath, dstPath, inPlace: true });
  assert.equal(copies.mock.calls.length, 0, 'no copy of the source is staged');
  assert.deepEqual(inPlace.mismatches, staged.mismatches);
  assert.equal(inPlace.ok, staged.ok);
});

test('a source sqlite_sequence count is not proved, and a real mismatch still is', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'core.db');
  const dstPath = path.join(dir, 'core.migrated.db');
  writeSeqDb(srcPath);
  writeSeqDb(dstPath);
  // SQLite's own bookkeeping: one row per AUTOINCREMENT table, so this fixture has two.
  assert.strictEqual(sqlCount(srcPath, 'sqlite_sequence'), 2);

  // The two walks disagree about it BY DESIGN: `pageCounts` is the target-shaped walk and skips it, while
  // the SOURCE counts the window builds come from the page delta's own roots walk (page-delta.js:65
  // `rootsOf`, which has no `sqlite_%` filter). That disagreement is the bug this rule removes.
  assert.strictEqual(pageCounts(srcPath).sqlite_sequence, undefined, 'the target-shaped walk skips sqlite_');

  const sourceCounts = { ...pageCounts(srcPath), sqlite_sequence: 2 }; // the source walk's map, sqlite_ included
  const result = countProof({ sourceCounts, targetFile: dstPath, maps: { mapName: (n) => n } });
  assert.strictEqual(result.ok, true, JSON.stringify(result.tables));
  assert.deepEqual(result.tables.map((x) => x.table), ['alpha', 'beta', 'notes']);
  assert.ok(result.tables.every((x) => !x.table.startsWith('sqlite_')), 'SQLite bookkeeping is not a migratable table');

  // The skip is a name filter, not a blanket pass: a real per-table mismatch is still the proof's verdict.
  const short = countProof({ sourceCounts: { alpha: 20, beta: 5, sqlite_sequence: 2 }, targetFile: dstPath, maps: { mapName: (n) => n } });
  assert.strictEqual(short.ok, false);
  assert.deepEqual(short.tables.filter((x) => !x.ok).map((x) => x.table), ['beta']);
});

test('fts5 structural shadow tables (`_data`/`_idx`) are skipped, `_docsize` is compared', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'fts-source.db');
  const dstPath = path.join(dir, 'fts-target.db');
  writeFtsDb(srcPath, { docs: 100, batch: true });
  writeFtsDb(dstPath, { docs: 100, batch: false }); // same documents, a different batching

  const src = pageCounts(srcPath);
  const dst = pageCounts(dstPath);
  // The premise, asserted not assumed: the same documents leave the structural counts genuinely apart,
  // so this proof would fail without the skip. `_idx` is not pinned: it may coincide, the skip is by
  // declaration either way.
  assert.notStrictEqual(src.docs_fts_data, dst.docs_fts_data, 'the `_data` counts must differ for this test to mean anything');
  assert.strictEqual(src.docs_fts_docsize, 100);
  assert.strictEqual(dst.docs_fts_docsize, 100);

  const result = countProof({ sourceCounts: src, targetFile: dstPath, maps: { mapName: (n) => n } });
  assert.strictEqual(result.ok, true, JSON.stringify(result.tables));
  const skipped = result.tables.filter((x) => x.skipped === 'fts5_structure');
  assert.deepEqual(skipped.map((x) => x.table), ['docs_fts_data', 'docs_fts_idx']);
  assert.ok(skipped.every((x) => x.ok === true), 'a skip is reported ok, and never makes the proof fail');
  // `_docsize` (one row per document) is a stable count: it is compared normally, and it passes.
  const docsize = result.tables.find((x) => x.table === 'docs_fts_docsize');
  assert.strictEqual(docsize.skipped, undefined);
  assert.strictEqual(docsize.ok, true);
  assert.strictEqual(docsize.target, 100);
  assert.ok(!JSON.stringify(result).includes(SENTINEL), 'counts only: no document text may reach the result');
});

test('an ordinary table whose name ends in `_data` is not skipped by the suffix alone', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'plain-source.db');
  const dstPath = path.join(dir, 'plain-target.db');
  writeXDataDb(srcPath, { rows: 5 });
  writeXDataDb(dstPath, { rows: 4 }); // a real count difference the proof must still catch

  const result = countProof({ sourceCounts: pageCounts(srcPath), targetFile: dstPath, maps: { mapName: (n) => n } });
  assert.strictEqual(result.ok, false);
  const row = result.tables.find((x) => x.table === 'x_data');
  assert.ok(row, 'x_data is proved');
  assert.strictEqual(row.skipped, undefined, 'no fts5 table named `x` is declared, so nothing is skipped');
  assert.strictEqual(row.ok, false);
  assert.strictEqual(row.target, 4);
});

test('a lost fts5 document (`_docsize` count differs) still fails the proof', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'fts-source.db');
  const dstPath = path.join(dir, 'fts-target.db');
  writeFtsDb(srcPath, { docs: 50, batch: true });
  writeFtsDb(dstPath, { docs: 49, batch: true }); // one document missing from the index

  const result = countProof({ sourceCounts: pageCounts(srcPath), targetFile: dstPath, maps: { mapName: (n) => n } });
  assert.strictEqual(result.ok, false);
  const docsize = result.tables.find((x) => x.table === 'docs_fts_docsize');
  assert.strictEqual(docsize.skipped, undefined);
  assert.strictEqual(docsize.ok, false);
  assert.strictEqual(docsize.source, 50);
  assert.strictEqual(docsize.target, 49);
  // The structural tables are skipped even on a FAILING proof: the skip is unconditional.
  assert.deepEqual(result.tables.filter((x) => x.skipped === 'fts5_structure').map((x) => x.table), ['docs_fts_data', 'docs_fts_idx']);
});

test('pageCounts counts a WITHOUT ROWID table deep enough to have interior pages (interior cells are entries)', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'deep-wr.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE deep (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
  const insert = db.prepare('INSERT INTO deep VALUES (?, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < 20000; i += 1) insert.run(`key-${String(i).padStart(8, '0')}-${'x'.repeat(40)}`, 'v');
  db.exec('COMMIT');
  const interior = db.prepare("SELECT count(*) AS n FROM dbstat WHERE name = 'deep' AND pagetype = 'internal'").get().n;
  db.close();
  assert.ok(interior > 0, 'the fixture has interior pages');
  assert.strictEqual(pageCounts(file).deep, sqlCount(file, 'deep'));
});

// ---------------------------------------------------------------------------------------------
// The KEYED verify and the brand marker (`storage_brand`).
//
// After the value step the engine UPSERTS ONE `storage_brand` row into every storefront table
// (`settings`, `brain_metadata`; engine.js `stampBrandMarker`). verify.js's WHOLE compare re-derives that
// row as an EXTRA on the EXPECTED side (verify-marker.js `markerRow`), so a correctly migrated target --
// which now holds a row the source never had -- still verifies clean.
//
// The KEYED run restricts the TARGET scan to the candidate source keys. The marker is not a source row,
// so it used to fall outside that restriction while the expected side kept it: expected 234 rows,
// target 233, and one false `settings: missing_row` the whole compare never reports. `keyedRestrictions`
// now unions the marker's key into the target restriction (verify-keys.js), which only ever ADDS target
// rows the whole compare also scans, so it can neither invent nor hide a mismatch.
//
// The fixture uses a SEPARATE database/manifest per test, so the shared `alpha`/`notes`/`wr` assertions
// above are untouched and a test that exercises `settings` alone is not perturbed by the OTHER storefront
// table (`brain_metadata` is stamped too, so an un-stamped empty one is itself a mismatch). `settings.value`
// carries the real json class; the brand pair is tools' own (identity).
// ---------------------------------------------------------------------------------------------

const SETTINGS_DDL = 'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)';
const META_DDL = 'CREATE TABLE brain_metadata (key TEXT PRIMARY KEY, value TEXT)';

// One manifest with exactly the tables the test created (an unclassified source table is a hard error).
const markerManifest = (tables) => ({ dbs: { 'cfg.db': { tables } } });
const SETTINGS_CLASSES = markerManifest({
  settings: { key: 'tag', value: { class: 'json', paths: { '$.projectEntry': 'slug-label' }, rest: 'semantic' }, updated_at: 'semantic' },
});
const META_CLASSES = markerManifest({ brain_metadata: { key: 'semantic', value: 'semantic' } });

// The lowercase brand spelling the engine stamps (`currentBrandLower`): in tools LEGACY === CURRENT.
const MARKER = LEGACY.spellings[11];

function writeMarkerDb(file, ddl, stmts) {
  const db = new DatabaseSync(file);
  try {
    db.exec(ddl);
    db.exec('BEGIN');
    for (const [sql, params] of stmts) db.prepare(sql).run(...params);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

const settingsRow = (key, value, updated) => ['INSERT INTO settings VALUES (?, ?, ?)', [key, value, updated]];
const metaRow = (key, value) => ['INSERT INTO brain_metadata VALUES (?, ?)', [key, value]];

// The pair paths + the shared verify opts for one fixture.
function markerVerify(dir, classes, opts) {
  return verifyDb({
    dbFile: 'cfg.db',
    classes,
    brand: BRAND,
    fromHome: FROM_HOME,
    toHome: TO_HOME,
    srcPath: path.join(dir, 'cfg.src.db'),
    dstPath: path.join(dir, 'cfg.dst.db'),
    ...opts,
  });
}

test('the stamped brand-marker row is not a keyed missing_row', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'cfg.src.db');
  const dstPath = path.join(dir, 'cfg.dst.db');
  const srcRows = [settingsRow('ui.theme', 'dark', '2020-01-01T00:00:00Z'), settingsRow('project', '{"projectEntry":"demo"}', '2020-01-02T00:00:00Z')];
  writeMarkerDb(srcPath, SETTINGS_DDL, srcRows);
  // A correct migrate: the source rows verbatim, plus the marker the engine upserts (fresh timestamp).
  writeMarkerDb(dstPath, SETTINGS_DDL, [...srcRows, settingsRow('storage_brand', MARKER, '2026-11-30T09:00:00Z')]);

  const keys = new Map([['settings', { kind: 'rowid', rowids: allRowids(srcPath, 'settings') }]]);
  const keyed = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath, keys });
  const whole = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath });

  // At HEAD the keyed run reports [{table:'settings', pk:'storage_brand', kind:'missing_row'}] here.
  assert.deepEqual(keyed.mismatches, []);
  assert.strictEqual(keyed.ok, true);
  assert.deepEqual(whole.mismatches, []);
  assert.strictEqual(whole.ok, true);
  // The expected side still counts the marker (2 source rows + the extra), so the keys run and the whole
  // run agree on the row count the restricted key set must hold.
  assert.strictEqual(keyed.tables.settings.expectedRows, 3);
  assert.strictEqual(keyed.tables.settings.actualRows, 3);
});

test('brain_metadata, the other storefront table, behaves the same under keys', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'cfg.src.db');
  const dstPath = path.join(dir, 'cfg.dst.db');
  writeMarkerDb(srcPath, META_DDL, [metaRow('schema_version', '1')]);
  writeMarkerDb(dstPath, META_DDL, [metaRow('schema_version', '1'), metaRow('storage_brand', MARKER)]);
  const keys = new Map([['brain_metadata', { kind: 'rowid', rowids: allRowids(srcPath, 'brain_metadata') }]]);
  const keyed = markerVerify(dir, META_CLASSES, { srcPath, dstPath, keys });
  const whole = markerVerify(dir, META_CLASSES, { srcPath, dstPath });
  assert.deepEqual(keyed.mismatches, []);
  assert.strictEqual(keyed.ok, true);
  assert.deepEqual(whole.mismatches, []);
});

test('a row the migration lost INSIDE the candidate set is still a keyed missing_row', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'cfg.src.db');
  const dstPath = path.join(dir, 'cfg.dst.db');
  const a = settingsRow('a', '{"projectEntry":"a"}', 't');
  const b = settingsRow('b', '{"projectEntry":"b"}', 't');
  const c = settingsRow('c', '{"projectEntry":"c"}', 't');
  // The source already carries its own marker row, so the expected side has no EXTRA (the marker is
  // deduplicated against the source row). That isolates the guard: the union adds nothing
  // here, and the ONLY mismatch must be the row the migration lost. This passes at HEAD and after the
  // fix -- it is the guard that the fix cannot hide a real data loss.
  writeMarkerDb(srcPath, SETTINGS_DDL, [a, b, c, settingsRow('storage_brand', LEGACY.spellings[11], 't')]);
  writeMarkerDb(dstPath, SETTINGS_DDL, [a, c, settingsRow('storage_brand', MARKER, 't2')]); // `b` lost
  const keys = new Map([['settings', { kind: 'rowid', rowids: allRowids(srcPath, 'settings') }]]);
  const keyed = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath, keys });
  const whole = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath });
  const expected = [{ table: 'settings', pk: 'b', column: null, kind: 'missing_row' }];
  assert.deepEqual(keyed.mismatches, expected);
  assert.strictEqual(keyed.ok, false);
  assert.deepEqual(whole.mismatches, expected);
});

test('a source that already carries the marker row is not double-counted under keys', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'cfg.src.db');
  const dstPath = path.join(dir, 'cfg.dst.db');
  // A legacy install already wrote its own marker row, so the source holds `storage_brand` too.
  writeMarkerDb(srcPath, SETTINGS_DDL, [settingsRow('ui.theme', 'dark', 't'), settingsRow('storage_brand', LEGACY.spellings[11], 't')]);
  writeMarkerDb(dstPath, SETTINGS_DDL, [settingsRow('ui.theme', 'dark', 't'), settingsRow('storage_brand', MARKER, 't2')]);
  const keys = new Map([['settings', { kind: 'rowid', rowids: allRowids(srcPath, 'settings') }]]);
  const keyed = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath, keys });
  const whole = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath });
  assert.deepEqual(keyed.mismatches, []);
  assert.deepEqual(whole.mismatches, []);
  // Exactly two rows, NOT three: the extra is deduplicated against the source's own marker row.
  assert.strictEqual(keyed.tables.settings.expectedRows, 2);
  assert.strictEqual(whole.tables.settings.expectedRows, 2);
});

test('a target that never got the marker row is a missing_row under keys and whole alike', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'cfg.src.db');
  const dstPath = path.join(dir, 'cfg.dst.db');
  const rows = [settingsRow('ui.theme', 'dark', 't')];
  writeMarkerDb(srcPath, SETTINGS_DDL, rows);
  writeMarkerDb(dstPath, SETTINGS_DDL, rows); // the engine failed to stamp
  const keys = new Map([['settings', { kind: 'rowid', rowids: allRowids(srcPath, 'settings') }]]);
  const keyed = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath, keys });
  const whole = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath });
  const expected = [{ table: 'settings', pk: 'storage_brand', column: null, kind: 'missing_row' }];
  assert.deepEqual(keyed.mismatches, expected);
  assert.deepEqual(whole.mismatches, expected);
});

test('a wrong marker VALUE is a value mismatch under keys (not a false missing_row)', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'cfg.src.db');
  const dstPath = path.join(dir, 'cfg.dst.db');
  const rows = [settingsRow('ui.theme', 'dark', 't')];
  writeMarkerDb(srcPath, SETTINGS_DDL, rows);
  writeMarkerDb(dstPath, SETTINGS_DDL, [...rows, settingsRow('storage_brand', 'NOT-THE-BRAND', 't2')]);
  const keys = new Map([['settings', { kind: 'rowid', rowids: allRowids(srcPath, 'settings') }]]);
  const keyed = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath, keys });
  const whole = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath });
  const expected = [{ table: 'settings', pk: 'storage_brand', column: 'value', kind: 'value' }];
  assert.deepEqual(keyed.mismatches, expected);
  assert.deepEqual(whole.mismatches, expected);
});

test('a whole entry for the storefront table is unaffected by the marker union', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'cfg.src.db');
  const dstPath = path.join(dir, 'cfg.dst.db');
  const rows = [settingsRow('ui.theme', 'dark', 't')];
  writeMarkerDb(srcPath, SETTINGS_DDL, rows);
  writeMarkerDb(dstPath, SETTINGS_DDL, [...rows, settingsRow('storage_brand', MARKER, 't2')]);
  // A `whole` entry already scans the target whole; the union is a no-op for it.
  const keyed = markerVerify(dir, SETTINGS_CLASSES, { srcPath, dstPath, keys: new Map([['settings', { kind: 'whole' }]]) });
  assert.deepEqual(keyed.mismatches, []);
  assert.strictEqual(keyed.tables.settings.expectedRows, 2);
  assert.strictEqual(keyed.tables.settings.actualRows, 2);
});
