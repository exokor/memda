'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// A unique-key set-aside
// table re-renders WHOLE only when this window can change a set-aside decision. `key-groups.js` answers
// that from the CANDIDATE rows' rewritten-key groups alone; a table it calls quiet travels as a plain
// delta and the result names it `unique_key_quiet`.
//
// Synthetic SQLite fixtures under os.tmpdir() ONLY, made-up ids and values, counts and digests only. The
// brand spelling a case must see rewritten is read from brand.js LEGACY, never spelled as a literal (the
// oss export leaves that one token as it is). Every case runs BOTH paths against the SAME snapshots --
// T_{n+1} = syncDb(T_n) and a fresh migrateDb(S_{n+1}) -- and compares the two targets table by table
// (row count plus an ordered sha256 over the declared columns).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const maps = require('../lib/migrate/maps');
const { migrateDb } = require('../lib/migrate/engine');
const { syncDb } = require('../lib/migrate/sync/db-delta');
const { staticCensus } = require('../lib/migrate/sync/closure');
const keyGroups = require('../lib/migrate/sync/key-groups');
const { ARCHIVE_DIR_NAME } = require('../lib/migrate/files');
const { LEGACY } = require('../lib/brand');
const { tmpDir } = require('./helpers');

// brand.js LEGACY sits in the keep block, so the oss export leaves it as it is: a token a case must see
// rewritten is spelled from it. brand.js CURRENT as the export rewrites it (migrate-sync-closure.test.js).
const L = LEGACY.stateDirId;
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
const tuned = (db) => {
  db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
  return db;
};

// The manifest of the fixture: `source` is the tag-classed key column, `source_id` its plain partner.
const CLASSES = () => ({
  schema: 1,
  dbs: { 'app.db': { tables: { obs: { id: 'plain', source: 'tag', source_id: 'plain', n: 'plain', note: 'plain' } } } },
});
const UNIQUE_KEYS = () => ({ dbs: { 'app.db': { tables: { obs: [['source', 'source_id']] } } } });

// ------------------------------------------------------------------------------------------------
// fixture + comparison helpers
// ------------------------------------------------------------------------------------------------

const N_ROWS = 50000;

/** The base snapshot: N_ROWS rows, `source_id` unique so the rewrite collides with nothing. */
function buildBase(file, rows = N_ROWS) {
  fs.rmSync(file, { force: true });
  const db = tuned(new DatabaseSync(file));
  db.exec('CREATE TABLE obs (id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, n INTEGER, note TEXT, UNIQUE(source, source_id))');
  db.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${rows})
           INSERT INTO obs (id, source, source_id, n, note)
           SELECT x, CASE WHEN x % 100 = 0 THEN '${L}' ELSE 'memda' END, 'sid' || x, x, 'note' || x FROM c`);
  db.close();
  return file;
}

/** A copy of `base` with the listed mutations applied (id -> new note, plus whole-row inserts). */
function variant(base, file, { notes = {}, inserts = [], deletes = [] } = {}) {
  fs.copyFileSync(base, file);
  const db = tuned(new DatabaseSync(file));
  try {
    for (const [id, note] of Object.entries(notes)) db.prepare('UPDATE obs SET note = ? WHERE id = ?').run(note, Number(id));
    for (const row of inserts) db.prepare('INSERT INTO obs (id, source, source_id, n, note) VALUES (?, ?, ?, ?, ?)').run(...row);
    for (const id of deletes) db.prepare('DELETE FROM obs WHERE id = ?').run(id);
  } finally {
    db.close();
  }
  return file;
}

/** One table's ordered digest: the row count and a sha256 over the declared columns in rowid order. */
function tableDigest(file, table, columns) {
  const db = openRo(file);
  try {
    const hash = crypto.createHash('sha256');
    let count = 0;
    for (const row of db.prepare(`SELECT rowid AS __r, ${columns.map(q).join(', ')} FROM ${q(table)} ORDER BY rowid`).iterate()) {
      count += 1;
      hash.update(columns.map((column) => `${column}\u0001${JSON.stringify(row[column])}`).join('\u0002') + '\u0003');
    }
    return { count, sha256: hash.digest('hex') };
  } finally {
    db.close();
  }
}
const OBS_COLUMNS = ['id', 'source', 'source_id', 'n', 'note'];
const digestOf = (file) => tableDigest(file, 'obs', OBS_COLUMNS);

/** A target path whose `dirname(dirname(...))` is `dir/<name>`, so each run's archive tree is its own. */
function target(dir, name) {
  const root = path.join(dir, name);
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  return { root, db: path.join(work, `${name}.db`) };
}

/** The set-aside archive file line count for one run's own target root. */
function archiveLines(root, table = 'obs', dbFile = 'app.db') {
  const file = path.join(root, ARCHIVE_DIR_NAME, 'collisions', dbFile, `${table}.jsonl`);
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0).length;
}

function stagingOf(dir, name) {
  const staging = path.join(dir, `stage-${name}`);
  fs.mkdirSync(staging, { recursive: true });
  return staging;
}

const candOf = (entries) => new Map(Object.entries(entries));

function fullRender(dir, name, srcPath) {
  const t = target(dir, name);
  migrateDb({ srcPath, dstPath: t.db, dbFile: 'app.db', classes: CLASSES(), maps: expMaps(), uniqueKeys: UNIQUE_KEYS() });
  return t;
}

// ------------------------------------------------------------------------------------------------
// a tag-class unique key with no collision travels as a delta
// ------------------------------------------------------------------------------------------------

test('50k-row table with a tag-class unique key, 8 changed rows -- quiet, and T equals a full render', (t) => {
  const dir = tmpDir(t);
  const S0 = buildBase(path.join(dir, 's0.db'));
  const S1 = variant(S0, path.join(dir, 's1.db'), {
    notes: { 1: 'a', 2: 'b', 3: 'c', 4: 'd', 5: 'e' },
    inserts: [[50001, 'memda', 'sid50001', 1, 'x'], [50002, 'memda', 'sid50002', 2, 'y'], [50003, 'memda', 'sid50003', 3, 'z']],
  });
  // The census must really call this table cross-row, or the case proves nothing.
  const ro = openRo(S1);
  let census;
  try {
    census = staticCensus({ db: ro, classes: CLASSES(), maps: expMaps(), dbFile: 'app.db', uniqueKeys: UNIQUE_KEYS() });
  } finally {
    ro.close();
  }
  assert.deepEqual(census, [{ table: 'obs', reason: 'unique_key_set_aside' }], 'the fixture must be the cross-row shape under test');

  const Tn = fullRender(dir, 'tn', S0);
  const full = fullRender(dir, 'full', S1);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: CLASSES(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'a'),
    candidates: candOf({ obs: { kind: 'rowid', candNew: [1, 2, 3, 4, 5, 50001, 50002, 50003], candOld: [1, 2, 3, 4, 5] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.equal(result.reason, null);
  assert.deepEqual(result.closure, [], 'a quiet table is NOT a whole-table closure');
  assert.deepEqual(result.closureQuiet.map((item) => ({ table: item.table, reason: item.reason })), [{ table: 'obs', reason: 'unique_key_quiet' }]);
  assert.deepEqual(result.crossRow, [{ table: 'obs', reason: 'unique_key_set_aside' }], 'the static census is still reported');
  assert.equal(result.tables.obs.replaced, false, 'the 50k-row table must not be copied whole');
  const moved = result.tables.obs.inserted + result.tables.obs.updated + result.tables.obs.deleted;
  assert.equal(moved, 8, `exactly the 8 changed rows travel, not ${N_ROWS}`);
  assert.deepEqual(digestOf(Tn.db), digestOf(full.db), 'T must equal a fresh full render');
  assert.equal(digestOf(Tn.db).count, N_ROWS + 3);
  // The base archive is never written for a quiet pass (no set-aside happened).
  assert.equal(archiveLines(Tn.root), 0);
});

// ------------------------------------------------------------------------------------------------
// a new row that collides only after the rewrite keeps the whole re-render
// ------------------------------------------------------------------------------------------------

test('a new row colliding under the rewrite falls back to whole and equals a full render', (t) => {
  const dir = tmpDir(t);
  const S0 = buildBase(path.join(dir, 's0.db'));
  // Row 1 is (memda, sid1); the new row spells the brand the legacy way, so both land on (memda, sid1).
  const S1 = variant(S0, path.join(dir, 's1.db'), { inserts: [[60000, L, 'sid1', 7, 'late']] });
  const Tn = fullRender(dir, 'tn', S0);
  const full = fullRender(dir, 'full', S1);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: CLASSES(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'b'),
    candidates: candOf({ obs: { kind: 'rowid', candNew: [60000], candOld: [] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet, [], 'a colliding candidate is never quiet');
  assert.equal(result.closure.length, 1);
  assert.equal(result.closure[0].table, 'obs');
  assert.equal(result.closure[0].reason, 'unique_key_set_aside');
  assert.equal(result.tables.obs.replaced, true, 'the table is re-rendered whole');
  assert.deepEqual(digestOf(Tn.db), digestOf(full.db), 'T must equal a fresh full render');
  assert.equal(digestOf(Tn.db).count, N_ROWS, 'the set-aside loser leaves the table, the kept row stays');
  assert.equal(archiveLines(Tn.root), archiveLines(full.root), 'the set-aside archive row count must match');
  assert.equal(archiveLines(Tn.root), 1);
});

// ------------------------------------------------------------------------------------------------
// a base that already holds a colliding group
// ------------------------------------------------------------------------------------------------

/** A base whose row 40002 collides with row 40001 after the rewrite (a group the BASE render sets aside). */
function buildCollidingBase(file) {
  buildBase(file);
  const db = tuned(new DatabaseSync(file));
  try {
    db.prepare('UPDATE obs SET source = ?, source_id = ? WHERE id = ?').run(L, 'sid40001', 40002);
  } finally {
    db.close();
  }
  return file;
}

test('an unrelated change in a base that already holds a colliding group is quiet', (t) => {
  const dir = tmpDir(t);
  const S0 = buildCollidingBase(path.join(dir, 's0.db'));
  const S1 = variant(S0, path.join(dir, 's1.db'), { notes: { 7: 'moved' } });
  const Tn = fullRender(dir, 'tn', S0);
  assert.equal(archiveLines(Tn.root), 1, 'the base render set one row aside');
  const full = fullRender(dir, 'full', S1);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: CLASSES(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'c1'),
    candidates: candOf({ obs: { kind: 'rowid', candNew: [7], candOld: [7] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet.map((item) => item.reason), ['unique_key_quiet']);
  assert.equal(result.tables.obs.updated, 1);
  assert.deepEqual(digestOf(Tn.db), digestOf(full.db));
  assert.equal(archiveLines(Tn.root), 1, 'the base set-aside is untouched by a quiet pass');
});

test('deleting the KEPT row of the colliding group falls back to whole', (t) => {
  const dir = tmpDir(t);
  const S0 = buildCollidingBase(path.join(dir, 's0.db'));
  const S1 = variant(S0, path.join(dir, 's1.db'), { deletes: [40001] });
  const Tn = fullRender(dir, 'tn2', S0);
  const full = fullRender(dir, 'full2', S1);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: CLASSES(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'c2'),
    candidates: candOf({ obs: { kind: 'rowid', candNew: [], candOld: [40001] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet, [], 'an old-side colliding group is never quiet');
  assert.equal(result.closure.length, 1);
  assert.equal(result.closure[0].reason, 'unique_key_set_aside');
  assert.equal(result.tables.obs.replaced, true);
  assert.deepEqual(digestOf(Tn.db), digestOf(full.db), 'T must equal a fresh full render');
});

// ------------------------------------------------------------------------------------------------
// unlisted shapes
// ------------------------------------------------------------------------------------------------

test('a candidate-bearing FOREIGN KEY child keeps the parent whole (the dependent guard)', (t) => {
  const dir = tmpDir(t);
  const build = (file, rows) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec(`
      CREATE TABLE obs (id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, n INTEGER, note TEXT, UNIQUE(source, source_id));
      CREATE TABLE obs_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES obs(id), note TEXT);
    `);
    for (const [id, source, sourceId, note] of rows) db.prepare('INSERT INTO obs (id, source, source_id, n, note) VALUES (?, ?, ?, 0, ?)').run(id, source, sourceId, note);
    db.prepare('INSERT INTO obs_child (id, parent_id, note) VALUES (?, ?, ?)').run(1, 1, 'child');
    db.close();
    return file;
  };
  const classes = () => ({
    schema: 1,
    dbs: { 'app.db': { tables: {
      obs: { id: 'plain', source: 'tag', source_id: 'plain', n: 'plain', note: 'plain' },
      obs_child: { id: 'plain', parent_id: 'plain', note: 'plain' },
    } } },
  });
  const S0 = build(path.join(dir, 's0.db'), [[1, 'memda', 'sid1', 'a'], [2, 'memda', 'sid2', 'b']]);
  const S1 = variant(S0, path.join(dir, 's1.db'), { notes: { 1: 'moved' } });
  const Tn = target(dir, 'tn');
  migrateDb({ srcPath: S0, dstPath: Tn.db, dbFile: 'app.db', classes: classes(), maps: expMaps(), uniqueKeys: UNIQUE_KEYS() });
  const full = target(dir, 'full');
  migrateDb({ srcPath: S1, dstPath: full.db, dbFile: 'app.db', classes: classes(), maps: expMaps(), uniqueKeys: UNIQUE_KEYS() });
  // The child changed too, so a quiet parent could re-insert a dependent row beside a row that may be gone.
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: classes(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'us1'),
    candidates: candOf({
      obs: { kind: 'rowid', candNew: [1], candOld: [1] },
      obs_child: { kind: 'rowid', candNew: [1], candOld: [1] },
    }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet, [], 'a candidate-bearing dependent keeps the table whole');
  assert.equal(result.closure.find((item) => item.table === 'obs').reason, 'unique_key_set_aside');
  assert.ok(result.closure.find((item) => item.table === 'obs_child').reason.startsWith('closure:'), 'the dependent travels with its seed');
  assert.deepEqual(tableDigest(Tn.db, 'obs', OBS_COLUMNS), tableDigest(full.db, 'obs', OBS_COLUMNS));
  assert.deepEqual(tableDigest(Tn.db, 'obs_child', ['id', 'parent_id', 'note']), tableDigest(full.db, 'obs_child', ['id', 'parent_id', 'note']));
});

test('a dependent with NO candidates of its own leaves the parent quiet', (t) => {
  const dir = tmpDir(t);
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec(`
      CREATE TABLE obs (id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, n INTEGER, note TEXT, UNIQUE(source, source_id));
      CREATE TABLE obs_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES obs(id), note TEXT);
      INSERT INTO obs (id, source, source_id, n, note) VALUES (1, 'memda', 'sid1', 0, 'a'), (2, 'memda', 'sid2', 0, 'b');
      INSERT INTO obs_child (id, parent_id, note) VALUES (1, 1, 'child');
    `);
    db.close();
    return file;
  };
  const classes = () => ({
    schema: 1,
    dbs: { 'app.db': { tables: {
      obs: { id: 'plain', source: 'tag', source_id: 'plain', n: 'plain', note: 'plain' },
      obs_child: { id: 'plain', parent_id: 'plain', note: 'plain' },
    } } },
  });
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = variant(S0, path.join(dir, 's1.db'), { notes: { 1: 'moved' } });
  const Tn = target(dir, 'tn');
  migrateDb({ srcPath: S0, dstPath: Tn.db, dbFile: 'app.db', classes: classes(), maps: expMaps(), uniqueKeys: UNIQUE_KEYS() });
  const full = target(dir, 'full');
  migrateDb({ srcPath: S1, dstPath: full.db, dbFile: 'app.db', classes: classes(), maps: expMaps(), uniqueKeys: UNIQUE_KEYS() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: classes(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'us2'),
    candidates: candOf({ obs: { kind: 'rowid', candNew: [1], candOld: [1] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet.map((item) => item.reason), ['unique_key_quiet'], 'no candidate-bearing dependent, so quiet');
  assert.equal(result.tables.obs.replaced, false);
  assert.deepEqual(tableDigest(Tn.db, 'obs', OBS_COLUMNS), tableDigest(full.db, 'obs', OBS_COLUMNS));
});

test('an UPDATE that moves a key onto an existing row falls back to whole', (t) => {
  const dir = tmpDir(t);
  const S0 = buildBase(path.join(dir, 's0.db'));
  // Row 3 becomes the legacy spelling of row 1's key: the rewrite merges them.
  const S1 = variant(S0, path.join(dir, 's1.db'), {});
  const db = tuned(new DatabaseSync(S1));
  try {
    db.prepare('INSERT INTO obs (id, source, source_id, n, note) VALUES (?, ?, ?, ?, ?)').run(70000, L, 'sid9', 0, 'z');
    db.prepare('UPDATE obs SET source = ?, source_id = ? WHERE id = ?').run(L, 'sid1', 70000);
  } finally {
    db.close();
  }
  const Tn = fullRender(dir, 'tn', S0);
  const full = fullRender(dir, 'full', S1);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: CLASSES(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'us3'),
    candidates: candOf({ obs: { kind: 'rowid', candNew: [70000], candOld: [70000] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet, [], 'a moved key that collides is never quiet');
  assert.equal(result.tables.obs.replaced, true);
  assert.deepEqual(digestOf(Tn.db), digestOf(full.db));
});

test('a pre-existing duplicate (one ORIGINAL tuple) stays quiet, as the whole render leaves it', (t) => {
  const dir = tmpDir(t);
  // Two rows already share ONE original key tuple; the source build admitted them (no UNIQUE clash inside
  // one spelling). The map rewrites both to the same value but merges nothing, so the rule leaves them be.
  const build = (file, note) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE obs (id INTEGER PRIMARY KEY, source TEXT, source_id TEXT, n INTEGER, note TEXT)');
    db.prepare('INSERT INTO obs (id, source, source_id, n, note) VALUES (1, ?, ?, 0, ?)').run(L, 'dup', note);
    db.prepare('INSERT INTO obs (id, source, source_id, n, note) VALUES (2, ?, ?, 0, ?)').run(L, 'dup', note);
    db.prepare('INSERT INTO obs (id, source, source_id, n, note) VALUES (3, ?, ?, 0, ?)').run('memda', 'other', note);
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'), 'base');
  const S1 = build(path.join(dir, 's1.db'), 'base');
  const db = tuned(new DatabaseSync(S1));
  try { db.prepare('UPDATE obs SET note = ? WHERE id = ?').run('moved', 3); } finally { db.close(); }
  const Tn = fullRender(dir, 'tn', S0);
  const full = fullRender(dir, 'full', S1);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: CLASSES(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'us4'),
    candidates: candOf({ obs: { kind: 'rowid', candNew: [3], candOld: [3] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet.map((item) => item.reason), ['unique_key_quiet'], 'one ORIGINAL tuple is not a collision');
  assert.deepEqual(digestOf(Tn.db), digestOf(full.db));
});

test('a NULL in a key column never collides, so the table stays quiet', (t) => {
  const dir = tmpDir(t);
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE obs (id INTEGER PRIMARY KEY, source TEXT, source_id TEXT, n INTEGER, note TEXT)');
    db.prepare('INSERT INTO obs (id, source, source_id, n, note) VALUES (1, ?, NULL, 0, ?)').run(L, 'a');
    db.prepare('INSERT INTO obs (id, source, source_id, n, note) VALUES (2, ?, NULL, 0, ?)').run('memda', 'b');
    db.close();
    return file;
  };
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = build(path.join(dir, 's1.db'));
  const db = tuned(new DatabaseSync(S1));
  try { db.prepare('UPDATE obs SET note = ? WHERE id = ?').run('moved', 1); } finally { db.close(); }
  const Tn = fullRender(dir, 'tn', S0);
  const full = fullRender(dir, 'full', S1);
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: CLASSES(), maps: expMaps(),
    uniqueKeys: UNIQUE_KEYS(), stagingDir: stagingOf(dir, 'us5'),
    candidates: candOf({ obs: { kind: 'rowid', candNew: [1], candOld: [1] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet.map((item) => item.reason), ['unique_key_quiet'], 'a NULL-riddled tuple is never a collision');
  assert.deepEqual(digestOf(Tn.db), digestOf(full.db));
});

test('the module degrades safely -- a table or key it cannot resolve is never called quiet', (t) => {
  const dir = tmpDir(t);
  const S0 = buildBase(path.join(dir, 's0.db'));
  const db = openRo(S0);
  try {
    // A table the schema does not carry: no candidates entry means no verdict at all.
    assert.deepEqual(keyGroups.quietTables({
      db, census: [{ table: 'nope', reason: 'unique_key_set_aside' }], classes: CLASSES(), maps: expMaps(),
      dbFile: 'app.db', uniqueKeys: UNIQUE_KEYS(), candidates: new Map([['nope', { kind: 'rowid', candNew: [1], candOld: [] }]]),
    }), [], 'a table this connection cannot describe yields no verdict');
    // No candidates for the table: not considered (there is nothing to save).
    assert.deepEqual(keyGroups.quietTables({
      db, census: [{ table: 'obs', reason: 'unique_key_set_aside' }], classes: CLASSES(), maps: expMaps(),
      dbFile: 'app.db', uniqueKeys: UNIQUE_KEYS(), candidates: new Map(),
    }), []);
    // A WITHOUT ROWID candidate entry is filled whole by the caller, so no verdict is offered here.
    assert.deepEqual(keyGroups.quietTables({
      db, census: [{ table: 'obs', reason: 'unique_key_set_aside' }], classes: CLASSES(), maps: expMaps(),
      dbFile: 'app.db', uniqueKeys: UNIQUE_KEYS(), candidates: new Map([['obs', { kind: 'whole' }]]),
    }), []);
    // An unknown value class in a moved key must be LOUD, never silently treated as the identity.
    const bad = JSON.parse(JSON.stringify(CLASSES()));
    bad.dbs['app.db'].tables.obs.source = 'not-a-class';
    assert.deepEqual(keyGroups.keySpecsFor({
      uniqueKeys: UNIQUE_KEYS(), dbFile: 'app.db', maps: expMaps(), table: 'obs',
      columns: ['id', 'source', 'source_id', 'n', 'note'], decl: bad.dbs['app.db'].tables.obs,
    }), [], 'an unrecognised class is not a rewrite, so the key is not claimed');
    // A table this build declares no key for: no spec, so no verdict (today's whole re-render stands).
    assert.deepEqual(keyGroups.keySpecsFor({
      uniqueKeys: { dbs: { 'app.db': { tables: {} } } }, dbFile: 'app.db', maps: expMaps(), table: 'obs',
      columns: ['id', 'source', 'source_id', 'n', 'note'], decl: CLASSES().dbs['app.db'].tables.obs,
    }), []);
    // checkTable with no candidate on either side: nothing is touched, so nothing can collide.
    const spec = keyGroups.keySpecsFor({
      uniqueKeys: UNIQUE_KEYS(), dbFile: 'app.db', maps: expMaps(), table: 'obs',
      columns: ['id', 'source', 'source_id', 'n', 'note'], decl: CLASSES().dbs['app.db'].tables.obs,
    })[0];
    assert.deepEqual(keyGroups.checkTable({ db, table: 'obs', spec, candNew: [], candOld: [] }), { quiet: true, touched: 0, groups: 0 });
    // candidateBearingClosure on a table with no declared edges: an empty dependent list.
    assert.deepEqual(keyGroups.candidateBearingClosure({ db, table: 'obs', reason: 'unique_key_set_aside', candidates: new Map([['obs', { kind: 'rowid', candNew: [1], candOld: [] }]]) }), []);
  } finally {
    db.close();
  }
});

test('a null key manifest falls back to the bundled one, so the production wiring is reachable', (t) => {
  const dir = tmpDir(t);
  // The bundled manifest's key list is what this exercises: `usage_observations` of `telemetry.db`, whose
  // bundled key list is (owner, observation_id) and whose `owner` cell is the tag-classed one. `uniqueKeys`
  // is NOT passed, exactly as the sync's own call chain passes it (index.js options.uniqueKeys || null).
  const build = (file) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE usage_observations (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, observation_id TEXT NOT NULL, n INTEGER, note TEXT, UNIQUE(owner, observation_id))');
    db.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000)
             INSERT INTO usage_observations (id, owner, observation_id, n, note)
             SELECT x, CASE WHEN x % 10 = 0 THEN '${L}' ELSE 'memda' END, 'obs' || x, x, 'same' FROM c`);
    db.close();
    return file;
  };
  const classes = () => ({
    schema: 1,
    dbs: { 'telemetry.db': { tables: { usage_observations: { id: 'plain', owner: 'tag', observation_id: 'plain', n: 'plain', note: 'plain' } } } },
  });
  const S0 = build(path.join(dir, 's0.db'));
  const S1 = path.join(dir, 's1.db');
  fs.copyFileSync(S0, S1);
  const mut = tuned(new DatabaseSync(S1));
  try { for (const id of [1, 2, 3]) mut.prepare('UPDATE usage_observations SET note = ? WHERE id = ?').run('moved', id); } finally { mut.close(); }
  const ro = openRo(S1);
  try {
    assert.deepEqual(staticCensus({ db: ro, classes: classes(), maps: expMaps(), dbFile: 'telemetry.db' }),
      [{ table: 'usage_observations', reason: 'unique_key_set_aside' }], 'the bundled manifest must mark this table');
  } finally {
    ro.close();
  }
  const Tn = target(dir, 'tn');
  migrateDb({ srcPath: S0, dstPath: Tn.db, dbFile: 'telemetry.db', classes: classes(), maps: expMaps() });
  const full = target(dir, 'full');
  migrateDb({ srcPath: S1, dstPath: full.db, dbFile: 'telemetry.db', classes: classes(), maps: expMaps() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'telemetry.db', classes: classes(), maps: expMaps(),
    stagingDir: stagingOf(dir, 'us7'),
    candidates: candOf({ usage_observations: { kind: 'rowid', candNew: [1, 2, 3], candOld: [1, 2, 3] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet.map((item) => item.reason), ['unique_key_quiet'], 'a null manifest must not disable this module');
  assert.equal(result.tables.usage_observations.replaced, false);
  assert.equal(result.tables.usage_observations.updated, 3);
  assert.deepEqual(tableDigest(Tn.db, 'usage_observations', ['id', 'owner', 'observation_id', 'n', 'note']),
    tableDigest(full.db, 'usage_observations', ['id', 'owner', 'observation_id', 'n', 'note']));
});

test('a path-classed unique key is judged with the same path map the full render uses', (t) => {
  const dir = tmpDir(t);
  const build = (file, paths) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE review_repos (id INTEGER PRIMARY KEY, path TEXT NOT NULL, n INTEGER, note TEXT, UNIQUE(path))');
    paths.forEach((value, i) => db.prepare('INSERT INTO review_repos (id, path, n, note) VALUES (?, ?, 0, ?)').run(i + 1, value, `note${i + 1}`));
    db.close();
    return file;
  };
  const classes = () => ({
    schema: 1,
    dbs: { 'telemetry.db': { tables: { review_repos: { id: 'plain', path: 'path', n: 'plain', note: 'plain' } } } },
  });
  const keys = () => ({ dbs: { 'telemetry.db': { tables: { review_repos: [['path']] } } } });
  // Both rows name the SAME target path: one still spells the legacy home directory, the other already the
  // current one, so the path map (its brand home pair) merges two distinct originals onto one key.
  const legacyPath = `/Users/example-alice/${LEGACY.homeDirName}/proj`;
  const currentPath = `/Users/example-bob/${EXPORT_CURRENT.homeDirName}/proj`;
  assert.notEqual(legacyPath, currentPath);
  const S0 = build(path.join(dir, 's0.db'), [legacyPath, currentPath]);
  const S1 = path.join(dir, 's1.db');
  fs.copyFileSync(S0, S1);
  const mut = tuned(new DatabaseSync(S1));
  try { mut.prepare('UPDATE review_repos SET note = ? WHERE id = ?').run('moved', 2); } finally { mut.close(); }
  const Tn = target(dir, 'tn');
  migrateDb({ srcPath: S0, dstPath: Tn.db, dbFile: 'telemetry.db', classes: classes(), maps: expMaps(), uniqueKeys: keys() });
  const full = target(dir, 'full');
  migrateDb({ srcPath: S1, dstPath: full.db, dbFile: 'telemetry.db', classes: classes(), maps: expMaps(), uniqueKeys: keys() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'telemetry.db', classes: classes(), maps: expMaps(),
    uniqueKeys: keys(), stagingDir: stagingOf(dir, 'us8'),
    candidates: candOf({ review_repos: { kind: 'rowid', candNew: [2], candOld: [2] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet, [], 'a path key the map merges must keep the table whole');
  assert.equal(result.closure.find((item) => item.table === 'review_repos').reason, 'unique_key_set_aside');
  assert.deepEqual(tableDigest(Tn.db, 'review_repos', ['id', 'path', 'n', 'note']), tableDigest(full.db, 'review_repos', ['id', 'path', 'n', 'note']));
});

test('a declared cross-row table with a moved key as well keeps the whole re-render', (t) => {
  const dir = tmpDir(t);
  // `transcript_files` is a sessions-consolidate table AND carries a path-classed key. The census records
  // one reason per table, so the key rule must not judge it alone.
  const build = (file, note) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec('CREATE TABLE transcript_files (id INTEGER PRIMARY KEY, jsonl_path TEXT NOT NULL, note TEXT, UNIQUE(jsonl_path))');
    db.prepare('INSERT INTO transcript_files (id, jsonl_path, note) VALUES (1, ?, ?)').run('/Users/example-alice/t.jsonl', note);
    db.prepare('INSERT INTO transcript_files (id, jsonl_path, note) VALUES (2, ?, ?)').run('/Users/example-alice/u.jsonl', note);
    db.close();
    return file;
  };
  const classes = () => ({
    schema: 1,
    dbs: { 'app.db': { tables: { transcript_files: { id: 'plain', jsonl_path: 'path', note: 'plain' } } } },
  });
  const keys = () => ({ dbs: { 'app.db': { tables: { transcript_files: [['jsonl_path']] } } } });
  const S0 = build(path.join(dir, 's0.db'), 'base');
  const S1 = build(path.join(dir, 's1.db'), 'moved');
  const Tn = target(dir, 'tn');
  migrateDb({ srcPath: S0, dstPath: Tn.db, dbFile: 'app.db', classes: classes(), maps: expMaps(), uniqueKeys: keys() });
  const full = target(dir, 'full');
  migrateDb({ srcPath: S1, dstPath: full.db, dbFile: 'app.db', classes: classes(), maps: expMaps(), uniqueKeys: keys() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: classes(), maps: expMaps(),
    uniqueKeys: keys(), stagingDir: stagingOf(dir, 'us9'),
    candidates: candOf({ transcript_files: { kind: 'rowid', candNew: [1], candOld: [1] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet, [], 'a second declared cross-row trait keeps the table whole');
  assert.equal(result.closure.find((item) => item.table === 'transcript_files').reason, 'unique_key_set_aside');
  assert.equal(result.tables.transcript_files.replaced, true);
  assert.deepEqual(tableDigest(Tn.db, 'transcript_files', ['id', 'jsonl_path', 'note']), tableDigest(full.db, 'transcript_files', ['id', 'jsonl_path', 'note']));
});

test('a per-origin CLOCK key is never judged here (its groups are refused, not set aside)', (t) => {
  const dir = tmpDir(t);
  // `brain_vv` is one of key-collision.js CLOCK_TABLES, and its bundled key is the origin-instance clock
  // column. Classed `tag`, the census still calls the table cross-row, but the run REFUSES a clock group
  // rather than setting a row aside, so the key rule must not judge the table on its own.
  const clockColumn = 'origin_instance_id';
  const build = (file, note) => {
    fs.rmSync(file, { force: true });
    const db = tuned(new DatabaseSync(file));
    db.exec(`CREATE TABLE brain_vv (id INTEGER PRIMARY KEY, ${clockColumn} TEXT NOT NULL, note TEXT, UNIQUE(${clockColumn}))`);
    db.prepare(`INSERT INTO brain_vv (id, ${clockColumn}, note) VALUES (1, ?, ?)`).run(`${L}-host-1`, note);
    db.prepare(`INSERT INTO brain_vv (id, ${clockColumn}, note) VALUES (2, ?, ?)`).run(`${L}-host-2`, note);
    db.close();
    return file;
  };
  const classes = () => ({
    schema: 1,
    dbs: { 'app.db': { tables: { brain_vv: { id: 'plain', [clockColumn]: 'tag', note: 'plain' } } } },
  });
  const keys = () => ({ dbs: { 'app.db': { tables: { brain_vv: [[clockColumn]] } } } });
  assert.deepEqual(keyGroups.keySpecsFor({
    uniqueKeys: keys(), dbFile: 'app.db', maps: expMaps(), table: 'brain_vv',
    columns: ['id', clockColumn, 'note'], decl: classes().dbs['app.db'].tables.brain_vv,
  }), [], 'a clock key is not claimed by the key rule');
  const S0 = build(path.join(dir, 's0.db'), 'base');
  const S1 = path.join(dir, 's1.db');
  fs.copyFileSync(S0, S1);
  const mut = tuned(new DatabaseSync(S1));
  try { mut.prepare('UPDATE brain_vv SET note = ? WHERE id = ?').run('moved', 1); } finally { mut.close(); }
  const Tn = target(dir, 'tn');
  migrateDb({ srcPath: S0, dstPath: Tn.db, dbFile: 'app.db', classes: classes(), maps: expMaps(), uniqueKeys: keys() });
  const full = target(dir, 'full');
  migrateDb({ srcPath: S1, dstPath: full.db, dbFile: 'app.db', classes: classes(), maps: expMaps(), uniqueKeys: keys() });
  const result = syncDb({
    oldSnap: S0, newSnap: S1, targetDb: Tn.db, dbFile: 'app.db', classes: classes(), maps: expMaps(),
    uniqueKeys: keys(), stagingDir: stagingOf(dir, 'us10'),
    candidates: candOf({ brain_vv: { kind: 'rowid', candNew: [1], candOld: [1] } }),
  });
  assert.equal(result.mode, 'incremental', `${result.mode}/${result.reason}`);
  assert.deepEqual(result.closureQuiet, [], 'a clock key keeps the table whole');
  assert.equal(result.closure.find((item) => item.table === 'brain_vv').reason, 'unique_key_set_aside');
  assert.deepEqual(tableDigest(Tn.db, 'brain_vv', ['id', clockColumn, 'note']), tableDigest(full.db, 'brain_vv', ['id', clockColumn, 'note']));
});

// ------------------------------------------------------------------------------------------------
// the touched-key check on 1,000,000 rows with 3,000 candidates
// ------------------------------------------------------------------------------------------------

test('the touched-key check on a 1,000,000-row table with 3,000 candidates stays under 10 s', (t) => {
  const dir = tmpDir(t);
  const rows = 1000000;
  const S = buildBase(path.join(dir, 'big.db'), rows);
  const candNew = [];
  const candOld = [];
  for (let i = 0; i < 1500; i += 1) { candNew.push(7 + i * 613); }
  for (let i = 0; i < 1500; i += 1) { candOld.push(11 + i * 601); }
  const db = openRo(S);
  db.exec(`ATTACH DATABASE 'file:${S}?mode=ro' AS o`);
  let verdict;
  const started = Date.now();
  try {
    const census = staticCensus({ db, classes: CLASSES(), maps: expMaps(), dbFile: 'app.db', uniqueKeys: UNIQUE_KEYS() });
    verdict = keyGroups.quietTables({
      db, census, classes: CLASSES(), maps: expMaps(), dbFile: 'app.db', uniqueKeys: UNIQUE_KEYS(),
      candidates: new Map([['obs', { kind: 'rowid', candNew, candOld }]]),
    });
  } finally {
    db.close();
  }
  const ms = Date.now() - started;
  t.diagnostic(`key-group check over ${rows} rows, ${candNew.length + candOld.length} candidates: ${ms} ms`);
  assert.equal(verdict.length, 1);
  assert.equal(verdict[0].reason, 'unique_key_quiet');
  assert.equal(verdict[0].candidates, 3000);
  assert.ok(ms < 10000, `the touched-key check took ${ms} ms (budget 10000 ms)`);
});
