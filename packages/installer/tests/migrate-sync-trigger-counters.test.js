'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// A REWRITE TRIGGER whose effects are
// ROW-LOCAL or ADDITIVE no longer carries its table whole.
//
// The shape (schema only; the names and cells here are made up). `items` holds the conversation
// text the run REWRITES (`text` is a `tag` cell), an external-content FTS5 table indexes it, and an
// `AFTER UPDATE OF text ... WHEN old.text IS NOT new.text` trigger keeps that index and a counter table
// in step:
//
//   CREATE TRIGGER items_au AFTER UPDATE OF text ON items WHEN old.text IS NOT new.text BEGIN
//     INSERT INTO items_fts(items_fts, rowid, text) VALUES ('delete', old.item_id, old.text);
//     INSERT INTO items_fts(rowid, text) VALUES (new.item_id, new.text);
//     UPDATE metrics SET value=value+1 WHERE metric='fts_update';
//   END;
//
// The old rule made ANY such trigger a whole-table CLOSURE (`trigger_rewrite:<name>`), so a
// large table, its FK children and its FTS index moved on every pass (millions of rows and
// tens of minutes for a pass where a full render is seconds). The per-table delta decomposes the trigger instead: the FTS
// writes are keyed by the FIRED row (row-local) and the counter is an ADDITIVE total, so
//   * `items` travels as a plain per-row delta (its FK children are no longer dragged in),
//   * the FTS index is maintained PER ROW for the changed rows (`db-delta.js` maintainFts),
//   * and the counter table, forced WHOLE into both D and D_old, is applied as
//     `T_prev.value + (D.value - D_old.value)` per counter row.
//
// The oracle of every case below is a fresh `migrateDb(S1)`: T must be row-for-row identical to it.
// Everything is synthetic, under os.tmpdir(), with made-up names and data; no real id, path or cell
// value appears anywhere, and nothing prints a cell value (state is compared as JSON, never logged).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const maps = require('../lib/migrate/maps');
const { migrateDb } = require('../lib/migrate/engine');
const { syncDb } = require('../lib/migrate/sync/db-delta');
const closure = require('../lib/migrate/sync/closure');
const counters = require('../lib/migrate/sync/trigger-counters');
const { LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

// The legacy token the run's maps rewrite (brand.js keeps it as it is in the oss export, so a rewritten
// cell has to be spelled from it, never as a literal the export would already have renamed).
const L = LEGACY.stateDirId;
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});
const FROM = '/Users/example-alice';
const TO = '/Users/example-bob';
const expMaps = () => maps.createMaps({ current: EXPORT_CURRENT, fromHome: FROM, toHome: TO });

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
const openRo = (p) => new DatabaseSync(p, { readOnly: true });
const rows = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));
const tuned = (db) => {
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
  return db;
};

// One database's LOGICAL state: every ordinary table's rows as sorted stable JSON strings over its
// declared columns (a virtual table's rows are its shadow tables'; the FTS index is compared by QUERY
// results below, since its internal segmentation is the module's own business).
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

// The rowids each token matches in one FTS5 table.
function ftsMatches(file, table, tokens) {
  const db = openRo(file);
  try {
    const out = {};
    for (const token of tokens) {
      out[token] = db.prepare(`SELECT rowid AS r FROM ${q(table)} WHERE ${q(table)} MATCH ? ORDER BY rowid`).all(token).map((r) => r.r);
    }
    return out;
  } finally {
    db.close();
  }
}

// One counter CELL of one counter table, read straight out of a file (`key` names the row).
function counterValue(file, table, keyColumn, keyValue, valueColumn) {
  const db = openRo(file);
  try {
    const row = db.prepare(`SELECT ${q(valueColumn)} AS v FROM ${q(table)} WHERE ${q(keyColumn)} IS ?`).get(keyValue);
    return row ? row.v : null;
  } finally {
    db.close();
  }
}

const stagingOf = (dir) => {
  const staging = path.join(dir, 'stage');
  fs.mkdirSync(staging, { recursive: true });
  return staging;
};

// ------------------------------------------------------------------------------------------------
// the fixture: items + FTS5 + a counter table + TWO FK children
// ------------------------------------------------------------------------------------------------

const COUNTER_TRIGGER = `
  CREATE TRIGGER items_au AFTER UPDATE OF text ON items WHEN old.text IS NOT new.text BEGIN
    INSERT INTO items_fts(items_fts, rowid, text) VALUES ('delete', old.item_id, old.text);
    INSERT INTO items_fts(rowid, text) VALUES (new.item_id, new.text);
    UPDATE metrics SET value=value+1 WHERE metric='fts_update';
  END;`;

// The regression shape: ONE write that is not the strict counter form (`SET value = value +
// new.item_id`, a ROW REFERENCE rather than a bare integer), so the trigger keeps today's whole-table
// closure. It deliberately writes NO FTS table: an FTS-writing trigger is not recreated in D at all
// (db-delta.js `ftsWriters`, pre-existing), so a non-additive write there would not fire in D. Keeping
// this guard FTS-free isolates the classification under test -- the write DOES fire, and the closure
// reproduces the render exactly.
const NON_ADDITIVE_TRIGGER = `
  CREATE TRIGGER items_au AFTER UPDATE OF text ON items WHEN old.text IS NOT new.text BEGIN
    UPDATE metrics SET value = value + new.item_id WHERE metric = 'fts_update';
  END;`;

// The same additive write as the real shape, but WITHOUT the FTS statements, so the trigger is recreated
// in D and fires: used where the counter rule is deliberately NOT taken (a keyless counter table, shape
// B; a counter table the census already called cross-row, shape C) and the whole closure must be exact.
const METRICS_ONLY_COUNTER_TRIGGER = `
  CREATE TRIGGER items_au AFTER UPDATE OF text ON items WHEN old.text IS NOT new.text BEGIN
    UPDATE metrics SET value=value+1 WHERE metric='fts_update';
  END;`;

// `metricsKey`: the counter table's key declaration (`single` = the real shape, PK(metric) WITHOUT
// ROWID; `none` = no declared key at all, which the additive rule cannot match row-for-row).
const METRICS_DDL = {
  single: 'CREATE TABLE metrics (metric TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID, STRICT;',
  none: 'CREATE TABLE metrics (metric TEXT, value INTEGER NOT NULL);',
};

function buildItems(file, { items, metrics, placements, outbox, au = COUNTER_TRIGGER, metricsKey = 'single' } = {}) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE items (item_id INTEGER PRIMARY KEY, text TEXT, note TEXT);
    CREATE VIRTUAL TABLE items_fts USING fts5(text, content='items', content_rowid='item_id');
    ${METRICS_DDL[metricsKey]}
    CREATE TABLE items_placement (
      item_id INTEGER NOT NULL,
      skey TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (item_id, skey),
      FOREIGN KEY (item_id) REFERENCES items(item_id) ON DELETE CASCADE
    ) WITHOUT ROWID, STRICT;
    CREATE TABLE items_outbox (
      oid INTEGER PRIMARY KEY,
      item_id INTEGER NOT NULL,
      body TEXT,
      FOREIGN KEY (item_id) REFERENCES items(item_id) ON DELETE CASCADE
    );
    CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
      INSERT INTO items_fts(rowid, text) VALUES (new.item_id, new.text);
      UPDATE metrics SET value=value+1 WHERE metric='fts_insert';
    END;
    CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
      INSERT INTO items_fts(items_fts, rowid, text) VALUES ('delete', old.item_id, old.text);
      UPDATE metrics SET value=value+1 WHERE metric='fts_delete';
    END;
    ${au}
  `);
  // The counter rows FIRST: the items triggers below bump them, exactly as the app's own writes would.
  const putMetric = db.prepare('INSERT INTO metrics (metric, value) VALUES (?, ?)');
  for (const row of metrics) putMetric.run(...row);
  const putItem = db.prepare('INSERT INTO items (item_id, text, note) VALUES (?, ?, ?)');
  for (const row of items) putItem.run(...row);
  const putPlace = db.prepare('INSERT INTO items_placement (item_id, skey, position) VALUES (?, ?, ?)');
  for (const row of placements) putPlace.run(...row);
  const putOut = db.prepare('INSERT INTO items_outbox (oid, item_id, body) VALUES (?, ?, ?)');
  for (const row of outbox) putOut.run(...row);
  db.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')");
  db.close();
  return file;
}

// Every table declared for `app.db`; the FTS5 module's own tables are `derived` (never row-scanned),
// walked off a built snapshot so a name the module invents is covered without a literal.
function classesFor(snapshot) {
  const tables = {
    items: { item_id: 'plain', text: 'tag', note: 'plain' },
    metrics: { metric: 'plain', value: 'plain' },
    items_placement: { item_id: 'plain', skey: 'plain', position: 'plain' },
    items_outbox: { oid: 'plain', item_id: 'plain', body: 'plain' },
  };
  const db = openRo(snapshot);
  try {
    for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (sql LIKE '%VIRTUAL TABLE%' OR name LIKE '%_fts_%')").all()) {
      tables[r.name] = 'derived';
    }
  } finally {
    db.close();
  }
  return { schema: 1, dbs: { 'app.db': { tables } } };
}

// S0 -> S1: item 2's text changes (rewritten), item 3's text changes (NOT rewritten: no legacy token),
// item 4 is deleted, items 6 and 7 are inserted, and item 1 and item 5 are byte-identical -- including
// item 1, which the run REWRITES on both sides. That last row never appears in the delta and still has
// to keep its counter effect, which is what makes `T_prev + (D - D_old)` differ from `D` alone. Both FK
// children move too, as ordinary deltas.
const S0_ITEMS = [
  [1, `${L}-alpha one`, 'n1'],
  [2, `${L}-beta two`, 'n2'],
  [3, 'gamma three', 'n3'],
  [4, `${L}-delta four`, 'n4'],
  [5, 'epsilon five', 'n5'],
];
const S1_ITEMS = [
  [1, `${L}-alpha one`, 'n1'],
  [2, `${L}-beta two changed`, 'n2'],
  [3, 'gamma three updated', 'n3'],
  [5, 'epsilon five', 'n5'],
  [6, `${L}-zeta six`, 'n6'],
  [7, 'eta seven', 'n7'],
];
const S0_PLACEMENTS = [[1, 'k1', 0], [2, 'k2', 0], [3, 'k3', 0], [4, 'k4', 0], [5, 'k5', 0]];
const S1_PLACEMENTS = [[1, 'k1', 0], [2, 'k2', 1], [3, 'k3', 0], [5, 'k5', 0], [6, 'k6', 0]];
const S0_OUTBOX = [[1, 1, 'b1'], [2, 2, 'b2'], [3, 4, 'b3']];
const S1_OUTBOX = [[1, 1, 'b1'], [2, 2, 'b2 changed'], [4, 6, 'b4']];
const METRICS_S0 = [['fts_insert', 400], ['fts_delete', 100], ['fts_update', 900]];
const METRICS_S1 = [['fts_insert', 402], ['fts_delete', 101], ['fts_update', 901]];

// The page delta's candidate map for this window: the rowids whose pages changed (a WITHOUT ROWID table
// has no physical rowid, so the page delta names it `whole`).
const CANDIDATES = () => new Map([
  ['items', { kind: 'rowid', candNew: [2, 3, 6, 7], candOld: [2, 3, 4] }],
  ['items_placement', { kind: 'whole' }],
  ['items_outbox', { kind: 'rowid', candNew: [1, 2, 4], candOld: [1, 2, 3] }],
]);

const TOKENS = ['alpha', 'beta', 'changed', 'gamma', 'zeta', 'delta', 'eta'];

// ------------------------------------------------------------------------------------------------
// The oracle -- T must equal a fresh full render of S1, index included
// ------------------------------------------------------------------------------------------------

test('an additive-counter trigger keeps its table a plain delta, and T equals a full render', (t) => {
  const dir = tmpDir(t);
  const S0 = buildItems(path.join(dir, 's0.db'), { items: S0_ITEMS, metrics: METRICS_S0, placements: S0_PLACEMENTS, outbox: S0_OUTBOX });
  const S1 = buildItems(path.join(dir, 's1.db'), { items: S1_ITEMS, metrics: METRICS_S1, placements: S1_PLACEMENTS, outbox: S1_OUTBOX });
  const classes = classesFor(S0);
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const before = counterValue(Tn, 'metrics', 'metric', 'fts_update', 'value');

  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir), candidates: CANDIDATES(),
  });
  assert.equal(result.mode, 'incremental', `expected incremental, got ${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);

  // The census marks ONLY the counter table: `items` is reported through the INSERT trigger alone (
  // the source already ran it), and its UPDATE trigger is decomposed rather than closed over.
  assert.deepEqual(result.crossRow, [
    { table: 'items', reason: 'trigger:items_ai' },
    { table: 'metrics', reason: 'trigger_counter:items_au' },
  ], 'only the counter table carries the new reason');
  assert.deepEqual(result.closure, [], 'the trigger table, its FK children and its FTS index must NOT travel whole');
  assert.deepEqual(
    result.tables.items,
    { key: { kind: 'rowid', columns: ['rowid'] }, inserted: 2, updated: 2, deleted: 1, replaced: false },
    'items moved only the changed rows',
  );
  assert.equal(result.tables.items_placement.replaced, false, 'the FK child is an ordinary delta too');
  assert.equal(result.tables.items_outbox.replaced, false, 'the other FK child is an ordinary delta too');
  assert.equal(result.tables.metrics.replaced, false, 'the counter table is never a whole-table copy');

  // The oracle: T_{n+1} = syncDb(T_n) is a fresh migrateDb(S_{n+1}).
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  assert.deepEqual(tableState(Tn), tableState(full), 'T must equal a fresh full render of S1, table for table');
  assert.deepEqual(ftsMatches(Tn, 'items_fts', TOKENS), ftsMatches(full, 'items_fts', TOKENS), 'the FTS index must answer exactly like the full render');
  // The MECHANISM, pinned: the index over the fired table is maintained PER ROW (two statements over the
  // delta's rows), never rebuilt whole. A rebuild over a large content table is the cost this guard exists
  // to remove, and it leaves `MATCH` results identical, so nothing else here would fail if the guard in
  // db-delta.js maintainFts regressed: this assertion is the only witness.
  assert.deepEqual(result.ftsMaintained, ['items_fts'], 'the fired content table\'s index is maintained per row');
  assert.deepEqual(result.ftsRebuilt, [], 'and is NOT rebuilt whole');

  // The counter is the RENDER's total, not D's own: the two rows the window rewrote in D and the two it
  // rewrote in D_old cancel out, so the net is one -- the render's own increment for the row that was
  // inserted already rewritten. `T_prev + 1` is what the additive rule produces; copying D would not.
  assert.equal(
    counterValue(Tn, 'metrics', 'metric', 'fts_update', 'value') - before,
    1,
    'T_prev + (D - D_old), not D and not T_prev',
  );
  assert.equal(
    counterValue(Tn, 'metrics', 'metric', 'fts_update', 'value'),
    counterValue(full, 'metrics', 'metric', 'fts_update', 'value'),
    'the counter must be the render total',
  );
  assert.notEqual(
    counterValue(Tn, 'metrics', 'metric', 'fts_update', 'value'),
    counterValue(S1, 'metrics', 'metric', 'fts_update', 'value'),
    'the source total is not the target total: the render adds its own increment per rewritten row',
  );
});

// ------------------------------------------------------------------------------------------------
// A non-additive write keeps today's whole closure (the regression guard)
// ------------------------------------------------------------------------------------------------

test('a trigger whose write is not an additive counter keeps the whole closure', (t) => {
  const dir = tmpDir(t);
  const opts = (s) => ({
    items: s === 's1' ? S1_ITEMS : S0_ITEMS,
    metrics: s === 's1' ? METRICS_S1 : METRICS_S0,
    placements: s === 's1' ? S1_PLACEMENTS : S0_PLACEMENTS,
    outbox: s === 's1' ? S1_OUTBOX : S0_OUTBOX,
    au: NON_ADDITIVE_TRIGGER,
  });
  const S0 = buildItems(path.join(dir, 's0.db'), opts('s0'));
  const S1 = buildItems(path.join(dir, 's1.db'), opts('s1'));
  const classes = classesFor(S0);
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir), candidates: CANDIDATES(),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(
    result.closure.map((c) => [c.table, c.reason]),
    [
      ['items', 'trigger_rewrite:items_au'],
      ['items_outbox', 'closure:trigger_rewrite:items_au'],
      ['items_placement', 'closure:trigger_rewrite:items_au'],
      ['metrics', 'closure:trigger_rewrite:items_au'],
    ],
    'the trigger table, the table it writes and its FK children still travel whole',
  );
  assert.deepEqual(result.crossRow.map((c) => [c.table, c.reason]), [
    ['items', 'trigger_rewrite:items_au'],
    ['metrics', 'trigger_rewrite:items_au'],
  ], 'and the census reason is unchanged');
  assert.equal(result.tables.items.replaced, true, 'the trigger table is a whole-table copy');
  assert.equal(result.tables.metrics.replaced, true, 'and so is the table the trigger writes');
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  assert.deepEqual(tableState(Tn), tableState(full), 'the conservative path is still exact');
  assert.deepEqual(ftsMatches(Tn, 'items_fts', TOKENS), ftsMatches(full, 'items_fts', TOKENS));
});

// ------------------------------------------------------------------------------------------------
// shape A: the counter table's own rows are inserted and dropped (the additive rule's insert/delete)
// ------------------------------------------------------------------------------------------------

test('shape A: a counter row only one snapshot has is inserted / dropped, the shared ones are adjusted', (t) => {
  const dir = tmpDir(t);
  const S0 = buildItems(path.join(dir, 's0.db'), { items: S0_ITEMS, metrics: METRICS_S0, placements: S0_PLACEMENTS, outbox: S0_OUTBOX });
  const S1 = buildItems(path.join(dir, 's1.db'), {
    items: S1_ITEMS,
    metrics: [['fts_insert', 402], ['fts_update', 901], ['fts_rotate', 7]], // fts_delete dropped, fts_rotate added
    placements: S1_PLACEMENTS,
    outbox: S1_OUTBOX,
  });
  const classes = classesFor(S0);
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir), candidates: CANDIDATES(),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.equal(result.tables.metrics.inserted, 1, 'fts_rotate is inserted');
  assert.equal(result.tables.metrics.deleted, 1, 'fts_delete is dropped');
  assert.equal(result.tables.metrics.updated, 2, 'the two shared counter rows are adjusted');
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  assert.deepEqual(tableState(Tn), tableState(full), 'T equals the full render with counter rows moving');
  assert.equal(counterValue(Tn, 'metrics', 'metric', 'fts_rotate', 'value'), counterValue(full, 'metrics', 'metric', 'fts_rotate', 'value'));
  assert.equal(counterValue(Tn, 'metrics', 'metric', 'fts_delete', 'value'), null, 'the dropped counter row is gone');
});

// ------------------------------------------------------------------------------------------------
// shape B: a counter table with NO declared key keeps the whole closure (the rule needs a key)
// ------------------------------------------------------------------------------------------------

test('shape B: a keyless counter table is never used -- the whole closure is kept', (t) => {
  const dir = tmpDir(t);
  const S0 = buildItems(path.join(dir, 's0.db'), { items: S0_ITEMS, metrics: METRICS_S0, placements: S0_PLACEMENTS, outbox: S0_OUTBOX, metricsKey: 'none', au: METRICS_ONLY_COUNTER_TRIGGER });
  const S1 = buildItems(path.join(dir, 's1.db'), { items: S1_ITEMS, metrics: METRICS_S1, placements: S1_PLACEMENTS, outbox: S1_OUTBOX, metricsKey: 'none', au: METRICS_ONLY_COUNTER_TRIGGER });
  const classes = classesFor(S0);
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir), candidates: CANDIDATES(),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.crossRow.map((c) => [c.table, c.reason]), [
    ['items', 'trigger_rewrite:items_au'],
    ['metrics', 'trigger_rewrite:items_au'],
  ], 'a counter table without a key falls back to the whole closure');
  assert.equal(result.tables.items.replaced, true, 'the trigger table travels whole');
  assert.ok(result.closure.some((c) => c.table === 'items'), 'and is reported as a closure member');
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  assert.deepEqual(tableState(Tn), tableState(full));
});

// ------------------------------------------------------------------------------------------------
// shape C: a counter table the census already called cross-row keeps ITS reason (the conservative path)
// ------------------------------------------------------------------------------------------------

test('shape C: a counter table carrying another census reason keeps that reason', (t) => {
  const dir = tmpDir(t);
  const S0 = buildItems(path.join(dir, 's0.db'), { items: S0_ITEMS, metrics: METRICS_S0, placements: S0_PLACEMENTS, outbox: S0_OUTBOX, au: METRICS_ONLY_COUNTER_TRIGGER });
  const classes = classesFor(S0);
  // `$regenerable` is a declarative census seed here (closure.js): with no rewritten column it
  // never drops a row, so `metrics` is cross-row by its own declaration and the counter rule must NOT
  // take it over.
  classes.dbs['app.db'].tables.metrics = { metric: 'plain', value: 'plain', $regenerable: { groupBy: 'metric' } };
  const reader = openRo(S0);
  try {
    const census = closure.staticCensus({
      db: reader, classes, maps: expMaps(), dbFile: 'app.db',
      triggers: [{ name: 'items_au', table: 'items', firesOnUpdate: true, writes: ['metrics'], sql: METRICS_ONLY_COUNTER_TRIGGER }],
    });
    const byTable = new Map(census.map((item) => [item.table, item.reason]));
    assert.equal(byTable.get('metrics'), 'regenerable', 'the earlier reason wins');
    assert.equal(byTable.get('items'), 'trigger_rewrite:items_au', 'and the trigger table keeps the whole closure');
    assert.equal(census.some((item) => String(item.reason).startsWith('trigger_counter:')), false, 'no counter rule is applied here');
  } finally {
    reader.close();
  }
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const S1 = buildItems(path.join(dir, 's1.db'), { items: S1_ITEMS, metrics: METRICS_S1, placements: S1_PLACEMENTS, outbox: S1_OUTBOX, au: METRICS_ONLY_COUNTER_TRIGGER });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir), candidates: new Map([...CANDIDATES(), ['metrics', { kind: 'whole' }]]),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.ok(result.closure.some((c) => c.table === 'items'), 'items still travels whole');
  assert.ok(result.closure.some((c) => c.table === 'metrics'), 'and metrics keeps its own cross-row closure');
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  assert.deepEqual(tableState(Tn), tableState(full));
});

// ------------------------------------------------------------------------------------------------
// shape D: the counter trigger writes ONLY the counter, on a COMPOSITE key, and the source total is
// IDENTICAL in both snapshots -- the delta has no row to diff, and the additive rule still has to run
// ------------------------------------------------------------------------------------------------

const TOTALS_TRIGGER = `
  CREATE TRIGGER items_au AFTER UPDATE OF text ON items WHEN old.text IS NOT new.text BEGIN
    UPDATE totals SET hits = hits + 1 WHERE scope = 'page';
  END;`;

function buildTotals(file, items) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE items (item_id INTEGER PRIMARY KEY, text TEXT, note TEXT);
    CREATE TABLE totals (scope TEXT NOT NULL, kind TEXT NOT NULL, hits INTEGER NOT NULL, PRIMARY KEY (scope, kind)) WITHOUT ROWID, STRICT;
    ${TOTALS_TRIGGER}
  `);
  const putTotal = db.prepare('INSERT INTO totals (scope, kind, hits) VALUES (?, ?, ?)');
  putTotal.run('page', 'rewrite', 10);
  putTotal.run('other', 'rewrite', 3);
  const put = db.prepare('INSERT INTO items (item_id, text, note) VALUES (?, ?, ?)');
  for (const row of items) put.run(...row);
  db.close();
  return file;
}

test('shape D: a pure counter trigger on a composite key is applied additively even with an unchanged source total', (t) => {
  const dir = tmpDir(t);
  const S0 = buildTotals(path.join(dir, 's0.db'), S0_ITEMS.slice(0, 3));
  const S1 = buildTotals(path.join(dir, 's1.db'), [
    [1, S0_ITEMS[0][1], 'n1'],
    [2, `${L}-beta two changed`, 'n2'],
    [3, 'gamma three', 'n3'],
    [6, `${L}-zeta six`, 'n6'],
  ]);
  const classes = { schema: 1, dbs: { 'app.db': { tables: { items: { item_id: 'plain', text: 'tag', note: 'plain' }, totals: { scope: 'plain', kind: 'plain', hits: 'plain' } } } } };
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes, maps: expMaps(),
    stagingDir: stagingOf(dir),
    candidates: new Map([['items', { kind: 'rowid', candNew: [2, 6], candOld: [2] }], ['totals', { kind: 'whole' }]]),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.crossRow, [{ table: 'totals', reason: 'trigger_counter:items_au' }]);
  assert.deepEqual(result.closure, []);
  assert.equal(result.tables.items.replaced, false);
  assert.equal(result.tables.totals.replaced, false, 'the counter table is never a whole-table copy');
  assert.ok(result.tables.totals, 'an unchanged counter total is still applied');
  assert.equal(result.tables.totals.inserted + result.tables.totals.deleted, 0, 'no counter row moved');
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes, maps: expMaps() });
  assert.deepEqual(tableState(Tn), tableState(full), 'T equals the full render on a composite counter key');
  assert.equal(counterValue(Tn, 'totals', 'scope', 'page', 'hits'), counterValue(full, 'totals', 'scope', 'page', 'hits'));
  assert.equal(counterValue(Tn, 'totals', 'scope', 'other', 'hits'), counterValue(full, 'totals', 'scope', 'other', 'hits'));
  assert.equal(counterValue(full, 'totals', 'scope', 'page', 'hits'), 13, 'the render total is the parity 10 + 3 rewritten rows');
});

// ------------------------------------------------------------------------------------------------
// shape E: the TRIGGER table itself carries NO declared key
//
// `T_prev + (D - D_old)` reads the old total off D_old, so D_old has to CARRY the trigger table's old
// rows. A keyless trigger table has no row identity to diff by, so db-delta.js `tableKey` answers
// `none`, the op is REPLACED and D_old comes out EMPTY: the subtraction has nothing to subtract and
// the total would drift by the OLD render's own firing. The rule must decline and keep today's closure.
// ------------------------------------------------------------------------------------------------

const KEYLESS_TRIGGER = `
  CREATE TRIGGER notes_au AFTER UPDATE OF text ON notes WHEN old.text IS NOT new.text BEGIN
    UPDATE counters SET value=value+1 WHERE metric='rewrite';
  END;`;

const KEYLESS_CLASSES = {
  schema: 1,
  dbs: { 'app.db': { tables: { notes: { text: 'tag', note: 'plain' }, counters: { metric: 'plain', value: 'plain' } } } },
};

function buildKeyless(file, { notes, counters }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE notes (text TEXT, note TEXT);
    CREATE TABLE counters (metric TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID, STRICT;
    ${KEYLESS_TRIGGER}
  `);
  const putCounter = db.prepare('INSERT INTO counters (metric, value) VALUES (?, ?)');
  for (const row of counters) putCounter.run(...row);
  const put = db.prepare('INSERT INTO notes (text, note) VALUES (?, ?)');
  for (const row of notes) put.run(...row);
  db.close();
  return file;
}

test('shape E: a counter trigger on a KEYLESS trigger table keeps the whole closure', (t) => {
  const dir = tmpDir(t);
  const S0 = buildKeyless(path.join(dir, 's0.db'), {
    notes: [[`${L}-alpha one`, 'n1'], [`${L}-beta two`, 'n2'], ['gamma three', 'n3']],
    counters: [['rewrite', 900]],
  });
  const S1 = buildKeyless(path.join(dir, 's1.db'), {
    notes: [[`${L}-alpha one`, 'n1'], [`${L}-beta two changed`, 'n2'], ['gamma three', 'n3'], [`${L}-zeta six`, 'n6']],
    counters: [['rewrite', 902]],
  });
  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: KEYLESS_CLASSES, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: KEYLESS_CLASSES, maps: expMaps(),
    stagingDir: stagingOf(dir),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.crossRow.map((c) => [c.table, c.reason]), [
    ['notes', 'trigger_rewrite:notes_au'],
    ['counters', 'trigger_rewrite:notes_au'],
  ], 'a replaced trigger table has an empty D_old, so the additive rule must not be taken');
  assert.equal(result.tables.notes.replaced, true, 'the keyless trigger table travels whole');
  assert.equal(result.tables.counters.replaced, true, 'and so does its counter table');
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes: KEYLESS_CLASSES, maps: expMaps() });
  assert.deepEqual(tableState(Tn), tableState(full), 'the conservative path is still exact');
  assert.equal(counterValue(full, 'counters', 'metric', 'rewrite', 'value'), 905, 'the render total is 902 + the three rewritten rows');
  assert.equal(
    counterValue(Tn, 'counters', 'metric', 'rewrite', 'value'),
    counterValue(full, 'counters', 'metric', 'rewrite', 'value'),
    'the guard keeps the render total instead of drifting by the old render\'s own firing',
  );
});

// ------------------------------------------------------------------------------------------------
// shape F: ANOTHER rewriting trigger of the same snapshot drags the trigger table whole
//
// TWO rewriting triggers on `notes`: `notes_au` is a strict additive counter on `counters`, and
// `notes_au2` is NOT (it assigns a bare literal), so `notes_au2` keeps today's whole closure and drags
// `notes` in with it. `notes_au` then sees a REPLACED trigger table, whose D_old is empty exactly as
// shape E's keyless op is, so it must decline the counter rule too. Measured against a real pass, taking
// the counter here drifts to 907 where the render says 905.
// ------------------------------------------------------------------------------------------------

const DRAG_TRIGGER = `
  CREATE TRIGGER notes_au AFTER UPDATE OF text ON notes WHEN old.text IS NOT new.text BEGIN
    UPDATE counters SET value=value+1 WHERE metric='rewrite';
  END;`;

const DRAG_TRIGGER_2 = `
  CREATE TRIGGER notes_au2 AFTER UPDATE OF text ON notes WHEN old.text IS NOT new.text BEGIN
    UPDATE ledger SET n = 7 WHERE scope = 'rewrite';
  END;`;

const DRAG_CLASSES = {
  schema: 1,
  dbs: { 'app.db': { tables: {
    notes: { item_id: 'plain', text: 'tag', note: 'plain' },
    counters: { metric: 'plain', value: 'plain' },
    ledger: { scope: 'plain', n: 'plain' },
  } } },
};

function buildDrag(file, { notes, counters, ledger }) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec(`
    CREATE TABLE notes (item_id INTEGER PRIMARY KEY, text TEXT, note TEXT);
    CREATE TABLE counters (metric TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID, STRICT;
    CREATE TABLE ledger (scope TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID, STRICT;
    ${DRAG_TRIGGER}
    ${DRAG_TRIGGER_2}
  `);
  const putCounter = db.prepare('INSERT INTO counters (metric, value) VALUES (?, ?)');
  for (const row of counters) putCounter.run(...row);
  const putLedger = db.prepare('INSERT INTO ledger (scope, n) VALUES (?, ?)');
  for (const row of ledger) putLedger.run(...row);
  const put = db.prepare('INSERT INTO notes (item_id, text, note) VALUES (?, ?, ?)');
  for (const row of notes) put.run(...row);
  db.close();
  return file;
}

test('shape F: a trigger table another rewriting trigger drags whole is never decomposed', (t) => {
  const dir = tmpDir(t);
  const S0 = buildDrag(path.join(dir, 's0.db'), {
    notes: S0_ITEMS.slice(0, 3),
    counters: [['rewrite', 900]],
    ledger: [['rewrite', 40]],
  });
  const S1 = buildDrag(path.join(dir, 's1.db'), {
    notes: S1_ITEMS,
    counters: [['rewrite', 902]],
    ledger: [['rewrite', 41]],
  });
  const reader = openRo(S0);
  let byTable;
  // `notes_au` IS strictly additive on its own, so what declines it below is the DRAG, never the
  // classifier: this pair of assertions is what keeps the guard under test.
  assert.deepEqual(
    counters.additiveCounters(DRAG_TRIGGER, new Set(), new Set(['notes', 'counters', 'ledger'])),
    [{ table: 'counters', column: 'value' }],
  );
  assert.equal(
    counters.additiveCounters(DRAG_TRIGGER_2, new Set(), new Set(['notes', 'counters', 'ledger'])),
    null,
    'the second trigger is not additive, so it is the one that drags `notes` whole',
  );
  try {
    byTable = new Map(closure.staticCensus({
      db: reader, classes: DRAG_CLASSES, maps: expMaps(), dbFile: 'app.db',
      triggers: [
        { name: 'notes_au', table: 'notes', firesOnUpdate: true, writes: ['counters'], sql: DRAG_TRIGGER },
        { name: 'notes_au2', table: 'notes', firesOnUpdate: true, writes: ['ledger'], sql: DRAG_TRIGGER_2 },
      ],
    }).map((item) => [item.table, item.reason]));
  } finally {
    reader.close();
  }
  assert.equal(byTable.get('notes'), 'trigger_rewrite:notes_au', 'the dragged trigger table keeps the whole closure');
  assert.equal(byTable.get('counters'), 'trigger_rewrite:notes_au', 'and its counter table is dragged with it');
  assert.equal(byTable.get('ledger'), 'trigger_rewrite:notes_au2', 'as is the other trigger\'s');
  assert.equal(
    [...byTable.values()].some((reason) => String(reason).startsWith('trigger_counter:')),
    false,
    'no counter rule is applied while the trigger table travels whole',
  );

  const Tn = path.join(dir, 'tn.db');
  migrateDb({ srcPath: S0, dstPath: Tn, dbFile: 'app.db', classes: DRAG_CLASSES, maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn, dbFile: 'app.db', classes: DRAG_CLASSES, maps: expMaps(),
    stagingDir: stagingOf(dir),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closure.map((c) => c.table).sort(), ['counters', 'ledger', 'notes'], 'all three travel whole');
  const full = path.join(dir, 'full.db');
  migrateDb({ srcPath: S1, dstPath: full, dbFile: 'app.db', classes: DRAG_CLASSES, maps: expMaps() });
  assert.deepEqual(tableState(Tn), tableState(full), 'the conservative path is still exact');
  assert.equal(counterValue(full, 'counters', 'metric', 'rewrite', 'value'), 905, 'the render total is 902 + the three rewritten rows');
  assert.equal(counterValue(full, 'ledger', 'scope', 'rewrite', 'n'), 7, 'the non-additive write lands on its literal in both');
  assert.equal(counterValue(Tn, 'counters', 'metric', 'rewrite', 'value'), counterValue(full, 'counters', 'metric', 'rewrite', 'value'));
  assert.equal(counterValue(Tn, 'ledger', 'scope', 'rewrite', 'n'), counterValue(full, 'ledger', 'scope', 'rewrite', 'n'));
});

// ------------------------------------------------------------------------------------------------
// the parse itself: the failure paths of the calls this change added
// ------------------------------------------------------------------------------------------------

test('trigger-counters: the strict counter form is the only thing classified, and the parse fails closed', () => {
  const ftsAll = new Set(['items_fts', 'items_fts_data']);
  const present = new Set(['items', 'metrics', 'items_fts']);
  assert.deepEqual(counters.additiveCounters(COUNTER_TRIGGER, ftsAll, present), [{ table: 'metrics', column: 'value' }]);
  const reduced = counters.reducedSql(COUNTER_TRIGGER, ftsAll);
  assert.equal(reduced.includes('items_fts'), false, 'the reduced form drops the FTS writes');
  assert.match(reduced, /WHEN old\.text IS NOT new\.text/, 'the header (WHEN included) is kept verbatim');
  assert.match(reduced, /UPDATE metrics SET value=value\+1 WHERE metric='fts_update'/, 'the counter statement is kept verbatim');
  const reducedStatements = counters.statements(reduced);
  assert.equal(reducedStatements.length, 1, 'one statement survives, not two');
  assert.equal(counters.classify(reducedStatements[0]).additive, true);

  // Every one of these is NOT an additive counter, so the caller keeps the whole closure.
  const notCounters = [
    NON_ADDITIVE_TRIGGER,                                                                              // `SET value = value + new.item_id`
    "CREATE TRIGGER x AFTER UPDATE ON items BEGIN UPDATE metrics SET value = new.v WHERE metric = 'a'; END", // a new. reference
    "CREATE TRIGGER x AFTER UPDATE ON items BEGIN UPDATE metrics SET value = value - 1 WHERE metric = 'a'; END", // not `+`
    "CREATE TRIGGER x AFTER UPDATE ON items BEGIN UPDATE metrics SET value = value + 1.5 WHERE metric = 'a'; END", // not an integer
    "CREATE TRIGGER x AFTER UPDATE ON items BEGIN UPDATE metrics SET value = other + 1 WHERE metric = 'a'; END", // mismatched columns
    "CREATE TRIGGER x AFTER UPDATE ON items BEGIN UPDATE metrics SET value = metrics.value + 1 WHERE metric = 'a'; END", // different qualifiers
    "CREATE TRIGGER x AFTER UPDATE ON items BEGIN UPDATE metrics SET value = value + 1; UPDATE audit SET n = old.n; END", // one write is not a counter
    "CREATE TRIGGER x AFTER INSERT ON items BEGIN INSERT INTO items_fts(rowid, text) VALUES (new.item_id, new.text); END", // FTS only
    "UPDATE metrics SET value = value + 1 WHERE metric = 'a'", // not a trigger at all: no BEGIN wrapper
    '',
  ];
  for (const sql of notCounters) {
    assert.equal(counters.additiveCounters(sql, ftsAll, present), null, `must not classify: ${sql.slice(0, 48)}`);
  }
  assert.equal(counters.reducedSql('', ftsAll), null);
  assert.equal(counters.reducedSql(null, ftsAll), null);
  assert.equal(counters.reducedSql('SELECT 1', ftsAll), null);
  // A write naming a table this database does not carry is never guessed at.
  assert.equal(counters.additiveCounters(COUNTER_TRIGGER, ftsAll, new Set(['items', 'items_fts'])), null);

  // The splitter: a `;` inside a literal never splits a statement, and `CASE ... END` does not fool it.
  const tricky = "CREATE TRIGGER x AFTER UPDATE ON items BEGIN UPDATE metrics SET value = value + 1, note = 'a;b' WHERE metric = CASE WHEN 1 THEN 'a' ELSE 'b' END; END";
  assert.equal(counters.statements(tricky).length, 1);
  assert.equal(counters.classify(counters.statements(tricky)[0]).kind, 'update');
  assert.deepEqual(counters.statements(''), []);
  assert.deepEqual(counters.classify(''), { kind: 'other', table: null, column: null, additive: false });
  assert.equal(counters.unquote('"a""b"'), 'a"b');
  assert.equal(counters.unquote('[a b]'), 'a b');
  assert.equal(counters.unquote(''), null);
  assert.equal(counters.unquote(null), null);

  // `reducedSql` is null exactly when `additiveCounters` is: one rule, two shapes.
  for (const sql of [COUNTER_TRIGGER, ...notCounters]) {
    assert.equal(
      counters.reducedSql(sql, ftsAll, present) === null,
      counters.additiveCounters(sql, ftsAll, present) === null,
      `reducedSql and additiveCounters must agree on: ${String(sql).slice(0, 48)}`,
    );
  }
});
