'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// Tests for the migrator's independent verifier. The brand pair is the memda export's values (the
// shared context), so the maps are exercised non-trivially: in tools LEGACY equals CURRENT and every
// map is the identity.
//
// The "migrated" fixtures are built by hand with SQL (never with engine.js), so a bug in the engine
// cannot make these tests pass.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { LEGACY } = require('../lib/brand');
const { RELAY_ORIGINS } = require('../lib/legacy-names');
const { verifyDb, verifyDataDir } = require('../lib/migrate/verify');

// The export's CURRENT values (shared context: Memda x5, MEMDA x3, memda x4, home .memda,
// memda- identity prefix).
const CURRENT = {
  homeDirName: '.memda',
  spellings: ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'],
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
};
const BRAND = { legacy: LEGACY, current: CURRENT };
const FROM_HOME = '/Users/example-alice';
const TO_HOME = '/Users/example-alice';

// The legacy brand data every kept fixture below is BUILT from (brand.js LEGACY and the one legacy
// module), so no kept fixture re-spells the old brand: `L_SPELL[0]` the capitalised-dash form, `[5]`
// the all-caps dashed form, `[7]` the all-caps bare form, `[8]` the lower dashed form, `[11]` the
// lower bare form; `L_HOME` the legacy home dir; `L_SRV`/`L_SRV_U` the legacy mcp server name and its
// underscore spelling; `L_TAGS` the legacy session-agent kinds; `L_GET`/`L_SEARCH`/`L_ASK` the legacy
// mcp tool tokens; `L_CUR` the current bare spelling and `lCur()` the legacy -> current token map.
const L_SPELL = LEGACY.spellings;
const L_HOME = LEGACY.homeDirName;
const L_SRV = LEGACY.mcpServerName;
const L_SRV_U = L_SRV.replace(/-/g, '_');
const L_TAGS = LEGACY.sessionAgentKinds;
const lTool = (suffix) => LEGACY.mcpToolNames.find((name) => name.endsWith(suffix));
const L_GET = lTool('get_session');
const L_SEARCH = lTool('search_sessions');
const L_ASK = lTool(`ask_${L_SPELL[11]}`);
const L_CUR = CURRENT.spellings[11];
const lCur = (name) => name.replace(L_SPELL[11], L_CUR);

const DDL = [
  'CREATE TABLE alpha (id INTEGER PRIMARY KEY, name TEXT, home TEXT, inst TEXT, meta TEXT, secret TEXT, num INTEGER)',
  'CREATE TABLE notes (body TEXT)',
].join(';\n');

const MANIFEST = {
  schema: 1,
  dbs: {
    'core.db': {
      tables: {
        alpha: {
          id: 'plain',
          name: 'tag',
          home: 'path',
          inst: 'identity',
          meta: { class: 'json', paths: { '$.src': 'tag' }, rest: 'semantic' },
          secret: 'secret',
          num: 'plain',
        },
        notes: { body: 'tag' },
      },
    },
  },
};

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-verify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// export: keep-begin
// The legacy source fixtures the verifier must still read as legacy, BUILT from the brand data above.
// Held through the export's rename, so the legacy -> current map is exercised in both trees; a bare
// literal would be renamed to the current brand and the source fixture would already read as migrated,
// so the expected pair would be compared against itself.
//
// ALPHA_NOTE is a `rest: semantic` json leaf: verify.js compares those raw on both sides, so the two
// fixtures must spell it identically -- one kept constant keeps that true in both trees.
const ALPHA_NOTE = `${L_SPELL[0]} is fine`;

function legacyAlpha(i) {
  return {
    id: i,
    name: `${L_SPELL[5]} helper ${i}`,
    home: `/Users/example-alice/${L_HOME}/data/f${i}`,
    inst: `${L_SPELL[11]}-alice-ad${i}`,
    meta: JSON.stringify({ src: L_TAGS[0], note: ALPHA_NOTE, keep: 'zorbonaut' }),
    secret: `tok-${i}`,
    num: i * 2,
  };
}

const LEGACY_NOTES = [`${L_SPELL[5]} note A`, `${L_SPELL[5]} note B`, `${L_SPELL[11]} note C`];
// export: keep-end

// The target side: what the export's pair maps those fixtures to (all current-brand spellings, which
// the export's rename leaves alone).
function migratedAlpha(i) {
  return {
    id: i,
    name: `MEMDA helper ${i}`,
    home: `/Users/example-alice/.memda/data/f${i}`,
    inst: `memda-alice-ad${i}`,
    meta: JSON.stringify({ src: 'memda-coding', note: ALPHA_NOTE, keep: 'zorbonaut' }),
    secret: `tok-${i}`,
    num: i * 2,
  };
}

const MIGRATED_NOTES = ['MEMDA note A', 'MEMDA note B', 'memda note C'];

function writeAlpha(file, rows, make, notes) {
  const db = new DatabaseSync(file);
  try {
    db.exec(DDL);
    const ins = db.prepare('INSERT INTO alpha (id, name, home, inst, meta, secret, num) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const note = db.prepare('INSERT INTO notes (body) VALUES (?)');
    db.exec('BEGIN');
    for (let i = 1; i <= rows; i += 1) {
      const r = make(i);
      ins.run(r.id, r.name, r.home, r.inst, r.meta, r.secret, r.num);
    }
    for (const body of notes) note.run(body);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

// A correct source/migrated pair of hand-written SQL fixtures.
function buildPair(dir, rows = 20, srcName = 'core.db', dstName = 'core.migrated.db') {
  const srcPath = path.join(dir, srcName);
  const dstPath = path.join(dir, dstName);
  writeAlpha(srcPath, rows, legacyAlpha, LEGACY_NOTES);
  writeAlpha(dstPath, rows, migratedAlpha, MIGRATED_NOTES);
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

test('a correct migrated fixture verifies ok', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, 20);
  const result = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.dbFile, 'core.db');
  assert.strictEqual(result.tables.alpha.expectedRows, 20);
  assert.strictEqual(result.tables.alpha.actualRows, 20);
  assert.strictEqual(result.tables.alpha.bucketsMismatched, 0);
  assert.strictEqual(result.tables.notes.expectedRows, 3);
  assert.deepEqual(result.schema, { checked: false, ok: true, diff: [] });
});

test('a corrupted tag cell is reported by table, pk and column', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, 20);
  updateDb(dstPath, "UPDATE alpha SET name = 'MEMDA helpr 3' WHERE id = 3");
  const result = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(result.mismatches, [{ table: 'alpha', pk: 3, column: 'name', kind: 'value' }]);
  assert.strictEqual(result.ok, false);
});

test('a deleted row is reported as missing_row', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, 20);
  updateDb(dstPath, 'DELETE FROM alpha WHERE id = 5');
  const result = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(result.mismatches, [{ table: 'alpha', pk: 5, column: null, kind: 'missing_row' }]);
  assert.strictEqual(result.tables.alpha.expectedRows, 20);
  assert.strictEqual(result.tables.alpha.actualRows, 19);
});

test('an extra row is reported as extra_row', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, 20);
  const extra = migratedAlpha(21);
  updateDb(
    dstPath,
    `INSERT INTO alpha (id, name, home, inst, meta, secret, num) VALUES (${extra.id}, '${extra.name}', '${extra.home}', '${extra.inst}', '${extra.meta}', '${extra.secret}', ${extra.num})`
  );
  const result = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(result.mismatches, [{ table: 'alpha', pk: 21, column: null, kind: 'extra_row' }]);
  assert.strictEqual(result.tables.alpha.actualRows, 21);
});

test('a corrupted secret cell names the column and never its value', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, 20);
  updateDb(dstPath, "UPDATE alpha SET secret = 'leaked-token-7' WHERE id = 7");
  const result = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(result.mismatches, [{ table: 'alpha', pk: 7, column: 'secret', kind: 'value' }]);
  const printed = JSON.stringify(result);
  assert.ok(!printed.includes('leaked-token-7'), 'the corrupted secret value must not be reported');
  assert.ok(!printed.includes('tok-7'), 'the expected secret value must not be reported');
});

test('a table above fullDiffRowLimit is verified through its buckets', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, 50);
  const clean = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME, fullDiffRowLimit: 10 });
  assert.deepEqual(clean.mismatches, []);
  assert.strictEqual(clean.ok, true);

  updateDb(dstPath, "UPDATE alpha SET name = 'memda helper 33' WHERE id = 33");
  const result = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME, fullDiffRowLimit: 10 });
  assert.strictEqual(result.tables.alpha.expectedRows, 50);
  assert.ok(result.tables.alpha.bucketsCompared > 0);
  assert.ok(result.tables.alpha.bucketsMismatched >= 1, 'the corruption must show up as a bucket mismatch');
  assert.deepEqual(result.mismatches, [{ table: 'alpha', pk: 33, column: 'name', kind: 'value' }]);
});

// The rules verify.js re-implements (KEEP protection, segment/token boundaries, json path grammar).
// The export's hosted telemetry host is NOT a kept pattern: routing.json hostMap rewrites it, so the
// migrator renames it like any other spelling (see the dedicated test below). Both hosts are derived
// from the brand data under the reserved `.invalid` domain (RFC 2606) rather than a whole literal: a
// renaming literal would collapse the legacy host into the current one and make the test compare the
// host against itself (the engine's migrate-maps.test.js does the same).
const LEGACY_FLY = `create-${LEGACY.spellings[11]}.invalid`;
const CURRENT_FLY = `create-${CURRENT.spellings[11]}.invalid`;
const EDGE_DDL = 'CREATE TABLE t (id INTEGER PRIMARY KEY, keep1 TEXT, seg TEXT, idt TEXT, deep TEXT, indented TEXT)';
// export: keep-begin
// The source/target pair of the boundary tests, both kept. The source spells the legacy brand, so the
// KEEP boundaries, the segment/token rules and the rest=refuse rule are all exercised in the export
// too; the target is the pair verify.js expects, and its short legacy-prefixed tokens (a `<legacy>-`
// fragment, a `<legacy>_alice`-shaped name and the bare `<legacy>` word) are deliberately NOT mapped
// (the identity rule needs a name after the prefix), so the export's rename must not rewrite them
// either.
const EDGE_SRC = {
  keep1: `${L_SPELL[8]} ${L_SPELL[11]}-oss-run ${L_SPELL[11]}-private zorbonaut ${LEGACY_FLY} zorbot zorbots ZORBOTS zorboElapsed zorboLeft`,
  seg: `~/${L_SPELL[11]}-oss/x ~/${L_SPELL[11]}2/x ~/${L_HOME}/x /Users/example-alice/${L_HOME}/data`,
  idt: `${L_SPELL[11]}-alice-ad1 ${L_SPELL[11]}- ${L_SPELL[11]}_alice ${L_SPELL[11]}`,
  deep: JSON.stringify({ a: { src: L_TAGS[0] }, arr: [`${L_SPELL[11]}-alice-ad1`, 'plain'], src: `${L_SPELL[11]}-diary` }),
  indented: JSON.stringify({ v: L_TAGS[0] }, null, 2),
};
const EDGE_DST = {
  keep1: `memda ${L_SPELL[11]}-oss-run ${L_SPELL[11]}-private zorbonaut ${CURRENT_FLY} memdat memdats MEMDATS memdaElapsed memdaLeft`,
  seg: `~/${L_SPELL[11]}-oss/x ~/${L_SPELL[11]}2/x ~/.memda/x /Users/example-alice/.memda/data`,
  idt: `memda-alice-ad1 ${L_SPELL[11]}- ${L_SPELL[11]}_alice ${L_SPELL[11]}`,
  deep: JSON.stringify({ a: { src: 'memda-coding' }, arr: ['memda-alice-ad1', 'plain'], src: 'memda-diary' }),
  indented: JSON.stringify({ v: 'memda-coding' }, null, 2),
};
// export: keep-end
const EDGE_MANIFEST = (deep, seg = 'path') => ({
  dbs: {
    't.db': {
      tables: {
        t: {
          id: 'plain',
          keep1: 'tag',
          seg,
          idt: 'identity',
          deep,
          indented: { class: 'json', paths: { '$.v': 'tag' }, rest: 'semantic' },
        },
      },
    },
  },
});
const EDGE_DEEP = { class: 'json', paths: { '$..src': 'tag', '$.arr[*]': 'identity' }, rest: 'semantic' };

function writeEdge(file, vals) {
  const db = new DatabaseSync(file);
  try {
    db.exec(EDGE_DDL);
    db.prepare('INSERT INTO t VALUES (1, ?, ?, ?, ?, ?)').run(vals.keep1, vals.seg, vals.idt, vals.deep, vals.indented);
  } finally {
    db.close();
  }
}

function edgePair(dir) {
  const srcPath = path.join(dir, 't.src.db');
  const dstPath = path.join(dir, 't.dst.db');
  writeEdge(srcPath, EDGE_SRC);
  writeEdge(dstPath, EDGE_DST);
  return { srcPath, dstPath };
}

test('maps: KEEP protection, segment and token boundaries, json path grammar', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = edgePair(dir);
  const result = verifyDb({ srcPath, dstPath, dbFile: 't.db', classes: EDGE_MANIFEST(EDGE_DEEP), brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
});

test('maps: the hosted telemetry host is renamed like any other spelling, never kept', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'host.src.db');
  const dstPath = path.join(dir, 'host.dst.db');
  const rest = { seg: 'x', idt: 'x', deep: '{}', indented: '{}' };
  const legacy = `https://${LEGACY_FLY}/x?keep=zorbonaut`;
  const renamed = `https://${CURRENT_FLY}/x?keep=zorbonaut`;
  writeEdge(srcPath, { ...rest, keep1: legacy });
  writeEdge(dstPath, { ...rest, keep1: renamed });
  const result = verifyDb({ srcPath, dstPath, dbFile: 't.db', classes: EDGE_MANIFEST(EDGE_DEEP), brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);

  // The unchanged legacy host is a mismatch: the migrator must not carry it forward.
  writeEdge(path.join(dir, 'host.legacy.db'), { ...rest, keep1: legacy });
  const kept = verifyDb({ srcPath, dstPath: path.join(dir, 'host.legacy.db'), dbFile: 't.db', classes: EDGE_MANIFEST(EDGE_DEEP), brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(kept.mismatches, [{ table: 't', pk: 1, column: 'keep1', kind: 'value' }]);
});

test('refuse: unclassified column, unclassified table and rest=refuse all throw', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = edgePair(dir);
  const args = { srcPath, dstPath, dbFile: 't.db', brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME };
  const unclassified = EDGE_MANIFEST(EDGE_DEEP);
  delete unclassified.dbs['t.db'].tables.t.seg;
  assert.throws(() => verifyDb({ ...args, classes: unclassified }), /unclassified column/);
  assert.throws(() => verifyDb({ ...args, classes: { dbs: { 't.db': { tables: {} } } } }), /unclassified table/);
  const refuse = { class: 'json', paths: { '$.a.src': 'tag' }, rest: 'refuse' };
  assert.throws(() => verifyDb({ ...args, classes: EDGE_MANIFEST(refuse) }), /rest=refuse/);
});

function writeFixture(file, ddl, inserts) {
  const db = new DatabaseSync(file);
  try {
    db.exec(ddl);
    for (const [sql, params] of inserts) db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

test('WITHOUT ROWID, STRICT tables are scanned by their primary key', (t) => {
  const dir = tmpDir(t);
  const ddl = 'CREATE TABLE wr (id TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID, STRICT';
  const srcPath = path.join(dir, 'wr.src.db');
  const dstPath = path.join(dir, 'wr.dst.db');
  const ins = (rows) => rows.map(([id, name]) => ['INSERT INTO wr VALUES (?, ?)', [id, name]]);
  writeFixture(srcPath, ddl, ins([['k1', 'MEMDA one'], ['k2', 'MEMDA two']]));
  writeFixture(dstPath, ddl, ins([['k1', 'MEMDA one'], ['k2', 'MEMDA two']]));
  const classes = { schema: 1, dbs: { 'wr.db': { tables: { wr: { id: 'plain', name: 'tag' } } } } };
  const args = { dbFile: 'wr.db', classes, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME };
  const clean = verifyDb({ ...args, srcPath, dstPath });
  assert.deepEqual(clean.mismatches, []);
  assert.strictEqual(clean.ok, true);
  assert.strictEqual(clean.tables.wr.expectedRows, 2);

  updateDb(dstPath, "UPDATE wr SET name = 'MEMDA tw0' WHERE id = 'k2'");
  const result = verifyDb({ ...args, srcPath, dstPath });
  assert.deepEqual(result.mismatches, [{ table: 'wr', pk: 'k2', column: 'name', kind: 'value' }]);
  assert.strictEqual(result.ok, false);
});

test('FTS5 virtual and shadow tables are never row-scanned, even unclassified', (t) => {
  const dir = tmpDir(t);
  const ddl = [
    'CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT NOT NULL)',
    "CREATE VIRTUAL TABLE docs_fts USING fts5(body, content='docs')",
    "CREATE VIRTUAL TABLE orphan_fts USING fts5(body, content='missing_table')",
  ].join(';\n');
  const srcPath = path.join(dir, 'fts.src.db');
  const dstPath = path.join(dir, 'fts.dst.db');
  writeFixture(srcPath, ddl, [['INSERT INTO docs VALUES (?, ?)', [1, 'MEMDA doc']]]);
  writeFixture(dstPath, ddl, [['INSERT INTO docs VALUES (?, ?)', [1, 'MEMDA doc']]]);
  // Only the ordinary table is classified: the FTS5 table, its shadow tables and the orphan whose
  // content= table does not exist must all be skipped, not refused.
  const classes = { schema: 1, dbs: { 'fts.db': { tables: { docs: { id: 'plain', body: 'tag' } } } } };
  const result = verifyDb({ srcPath, dstPath, dbFile: 'fts.db', classes, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.deepEqual(Object.keys(result.tables), ['docs']);
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
});

test('ignoreTables globs skip retired tables and report them as ignored', (t) => {
  const dir = tmpDir(t);
  const ddl = [
    'CREATE TABLE keep (id INTEGER PRIMARY KEY, name TEXT)',
    'CREATE TABLE _retired_split__a (id INTEGER PRIMARY KEY, name TEXT)',
  ].join(';\n');
  const srcPath = path.join(dir, 'ig.src.db');
  const dstPath = path.join(dir, 'ig.dst.db');
  writeFixture(srcPath, ddl, [['INSERT INTO keep VALUES (?, ?)', [1, 'MEMDA keep']], ['INSERT INTO _retired_split__a VALUES (?, ?)', [1, 'MEMDA old']]]);
  writeFixture(dstPath, ddl, [['INSERT INTO keep VALUES (?, ?)', [1, 'MEMDA keep']], ['INSERT INTO _retired_split__a VALUES (?, ?)', [1, 'something else']]]);
  const args = { dbFile: 'ig.db', brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME };

  const ignored = verifyDb({
    ...args,
    srcPath,
    dstPath,
    classes: { schema: 1, ignoreTables: ['_retired_split__*'], dbs: { 'ig.db': { tables: { keep: { id: 'plain', name: 'tag' } } } } },
  });
  assert.deepEqual(ignored.ignored, ['_retired_split__a']);
  assert.deepEqual(Object.keys(ignored.tables), ['keep']);
  assert.deepEqual(ignored.mismatches, []);
  assert.strictEqual(ignored.ok, true);

  // Without the glob the difference is reported: the skip is what hides it, not the data.
  const classified = verifyDb({
    ...args,
    srcPath,
    dstPath,
    classes: { schema: 1, dbs: { 'ig.db': { tables: { keep: { id: 'plain', name: 'tag' }, _retired_split__a: { id: 'plain', name: 'tag' } } } } },
  });
  assert.deepEqual(classified.ignored, []);
  assert.deepEqual(classified.mismatches, [{ table: '_retired_split__a', pk: 1, column: 'name', kind: 'value' }]);
});

// The brand marker: the engine upserts `storage_brand` = the CURRENT lowercase brand
// into `settings(key, value[, updated_at])` and `brain_metadata(key, value)` after the value step.
const MARKER_DDL = [
  'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)',
  'CREATE TABLE brain_metadata (key TEXT PRIMARY KEY, value TEXT)',
].join(';\n');

const MARKER_CLASSES = {
  schema: 1,
  dbs: {
    'cfg.db': {
      tables: {
        settings: { key: 'plain', value: 'tag', updated_at: 'plain' },
        brain_metadata: { key: 'plain', value: 'tag' },
      },
    },
  },
};

const markerArgs = (dir) => ({
  dbFile: 'cfg.db',
  classes: MARKER_CLASSES,
  brand: BRAND,
  fromHome: FROM_HOME,
  toHome: TO_HOME,
  srcPath: path.join(dir, 'cfg.src.db'),
  dstPath: path.join(dir, 'cfg.dst.db'),
});

test('brand marker: settings and brain_metadata are expected to carry storage_brand', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = markerArgs(dir);
  writeFixture(srcPath, MARKER_DDL, [
    ['INSERT INTO settings VALUES (?, ?, ?)', ['ui.theme', 'dark', '2020-01-01T00:00:00Z']],
    // A legacy install already wrote its own marker (the LEGACY spelling, derived so it stays legacy
    // in the export); the expected value is the CURRENT spelling.
    ['INSERT INTO settings VALUES (?, ?, ?)', ['storage_brand', LEGACY.spellings[11], '2020-01-01T00:00:00Z']],
    ['INSERT INTO brain_metadata VALUES (?, ?)', ['schema_version', '1']],
  ]);
  writeFixture(dstPath, MARKER_DDL, [
    ['INSERT INTO settings VALUES (?, ?, ?)', ['ui.theme', 'dark', '2020-01-01T00:00:00Z']],
    // rewritten by the upsert, with a fresh timestamp that is not compared for this row only
    ['INSERT INTO settings VALUES (?, ?, ?)', ['storage_brand', 'memda', '2026-11-03T09:00:00Z']],
    ['INSERT INTO brain_metadata VALUES (?, ?)', ['schema_version', '1']],
    ['INSERT INTO brain_metadata VALUES (?, ?)', ['storage_brand', 'memda']],
  ]);
  for (const fullDiffRowLimit of [100000, 0]) {
    const result = verifyDb({ ...markerArgs(dir), fullDiffRowLimit });
    assert.deepEqual(result.mismatches, [], `limit ${fullDiffRowLimit}`);
    assert.strictEqual(result.ok, true, `limit ${fullDiffRowLimit}`);
    assert.strictEqual(result.tables.settings.expectedRows, 2);
    assert.strictEqual(result.tables.settings.actualRows, 2);
    assert.strictEqual(result.tables.settings.bucketsMismatched, 0);
    assert.strictEqual(result.tables.brain_metadata.expectedRows, 2);
    assert.strictEqual(result.tables.brain_metadata.actualRows, 2);
    assert.strictEqual(result.tables.brain_metadata.bucketsMismatched, 0);
  }
});

test('brand marker: a missing storage_brand row is a missing_row', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = markerArgs(dir);
  writeFixture(srcPath, MARKER_DDL, [
    ['INSERT INTO settings VALUES (?, ?, ?)', ['ui.theme', 'dark', '2020-01-01T00:00:00Z']],
    ['INSERT INTO brain_metadata VALUES (?, ?)', ['schema_version', '1']],
  ]);
  writeFixture(dstPath, MARKER_DDL, [
    ['INSERT INTO settings VALUES (?, ?, ?)', ['ui.theme', 'dark', '2020-01-01T00:00:00Z']],
    ['INSERT INTO brain_metadata VALUES (?, ?)', ['schema_version', '1']],
  ]);
  const expected = [
    { table: 'brain_metadata', pk: 'storage_brand', column: null, kind: 'missing_row' },
    { table: 'settings', pk: 'storage_brand', column: null, kind: 'missing_row' },
  ];
  for (const fullDiffRowLimit of [100000, 0]) {
    const result = verifyDb({ ...markerArgs(dir), fullDiffRowLimit });
    assert.deepEqual(result.mismatches, expected, `limit ${fullDiffRowLimit}`);
    assert.strictEqual(result.ok, false);
  }
});

test('brand marker: a wrong storage_brand value is a value mismatch', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = markerArgs(dir);
  writeFixture(srcPath, MARKER_DDL, [
    ['INSERT INTO settings VALUES (?, ?, ?)', ['ui.theme', 'dark', '2020-01-01T00:00:00Z']],
    ['INSERT INTO brain_metadata VALUES (?, ?)', ['schema_version', '1']],
  ]);
  writeFixture(dstPath, MARKER_DDL, [
    ['INSERT INTO settings VALUES (?, ?, ?)', ['ui.theme', 'dark', '2020-01-01T00:00:00Z']],
    // The wrong value: the LEGACY spelling, which the expected marker (the CURRENT one) rejects. It is
    // derived, not a literal, so the export's rename cannot turn it into the expected value.
    ['INSERT INTO settings VALUES (?, ?, ?)', ['storage_brand', LEGACY.spellings[11], '2026-11-03T09:00:00Z']],
    ['INSERT INTO brain_metadata VALUES (?, ?)', ['schema_version', '1']],
    ['INSERT INTO brain_metadata VALUES (?, ?)', ['storage_brand', 'memda']],
  ]);
  const result = verifyDb(markerArgs(dir));
  assert.deepEqual(result.mismatches, [{ table: 'settings', pk: 'storage_brand', column: 'value', kind: 'value' }]);
  assert.strictEqual(result.ok, false);

  // The rule is refused when the shape is not `key/value`: another primary key means no marker is
  // expected, so the same table verifies clean.
  const odd = tmpDir(t);
  const ddl = 'CREATE TABLE settings (id INTEGER PRIMARY KEY, key TEXT, value TEXT)';
  writeFixture(path.join(odd, 'cfg.src.db'), ddl, [['INSERT INTO settings VALUES (?, ?, ?)', [1, 'ui.theme', 'dark']]]);
  writeFixture(path.join(odd, 'cfg.dst.db'), ddl, [['INSERT INTO settings VALUES (?, ?, ?)', [1, 'ui.theme', 'dark']]]);
  const oddResult = verifyDb({
    ...markerArgs(odd),
    classes: { schema: 1, dbs: { 'cfg.db': { tables: { settings: { id: 'plain', key: 'plain', value: 'tag' } } } } },
  });
  assert.deepEqual(oddResult.mismatches, []);
  assert.strictEqual(oddResult.ok, true);
  assert.strictEqual(oddResult.tables.settings.expectedRows, 1);
});

// The manifest is keyed by CURRENT names; the SOURCE still spells the legacy brand (file, table and
// column names included). In tools the two are equal, so this test only bites in the export — where
// the raw-name lookup this pins used to fail with "no column classes for <current db>".
const LEGACY_TABLE = `${LEGACY.spellings[11]}_notes`;
const CURRENT_TABLE = `${CURRENT.spellings[11]}_notes`;
const LEGACY_COL = `${LEGACY.spellings[11]}_url`;
const CURRENT_COL = `${CURRENT.spellings[11]}_url`;

test('export pair: a CURRENT-keyed manifest is found from legacy-spelled source names', (t) => {
  const dir = tmpDir(t);
  const fromDir = path.join(dir, 'from');
  const toDir = path.join(dir, 'to');
  fs.mkdirSync(fromDir);
  fs.mkdirSync(toDir);
  const srcPath = path.join(fromDir, LEGACY.brainDbFile);
  const dstPath = path.join(toDir, CURRENT.brainDbFile);
  const ddlFor = (table, col) => `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, ${col} TEXT, body TEXT)`;
  const rowsFor = (table, home, note) => [
    [`INSERT INTO ${table} VALUES (?, ?, ?)`, [1, `${home}/data/x`, `${note} A`]],
    [`INSERT INTO ${table} VALUES (?, ?, ?)`, [2, `${home}/data/y`, `${note} B`]],
  ];
  writeFixture(srcPath, ddlFor(LEGACY_TABLE, LEGACY_COL), rowsFor(LEGACY_TABLE, `${FROM_HOME}/${LEGACY.homeDirName}`, LEGACY.spellings[0]));
  writeFixture(dstPath, ddlFor(CURRENT_TABLE, CURRENT_COL), rowsFor(CURRENT_TABLE, `${TO_HOME}/${CURRENT.homeDirName}`, CURRENT.spellings[0]));

  const classes = {
    schema: 1,
    dbs: {
      [CURRENT.brainDbFile]: { tables: { [CURRENT_TABLE]: { id: 'plain', [CURRENT_COL]: 'path', body: 'tag' } } },
    },
  };
  // The caller names the SOURCE file and table; the manifest holds the CURRENT names.
  const args = { dbFile: LEGACY.brainDbFile, classes, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME };
  const result = verifyDb({ ...args, srcPath, dstPath });
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
  assert.deepEqual(Object.keys(result.tables), [CURRENT_TABLE]);
  assert.strictEqual(result.tables[CURRENT_TABLE].expectedRows, 2);

  const dirResult = verifyDataDir({ fromDataDir: fromDir, toDataDir: toDir, classes, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.strictEqual(dirResult.ok, true);
  assert.deepEqual(dirResult.dbs.map((d) => d.dbFile), [CURRENT.brainDbFile]);

  // A corrupted cell is still found, reported in CURRENT names.
  updateDb(dstPath, `UPDATE ${CURRENT_TABLE} SET body = 'not the migrated text' WHERE id = 2`);
  const bad = verifyDb({ ...args, srcPath, dstPath });
  assert.deepEqual(bad.mismatches, [{ table: CURRENT_TABLE, pk: 2, column: 'body', kind: 'value' }]);
  assert.strictEqual(bad.ok, false);

  // No accommodation for a source-keyed manifest: the lookup is mapName(source) only.
  if (LEGACY.brainDbFile !== CURRENT.brainDbFile) {
    const sourceKeyed = { schema: 1, dbs: { [LEGACY.brainDbFile]: { tables: { [CURRENT_TABLE]: { id: 'plain', [CURRENT_COL]: 'path', body: 'tag' } } } } };
    assert.throws(() => verifyDb({ ...args, srcPath, dstPath, classes: sourceKeyed }), /no column classes for/);
  }
});

test('schema check: a refSchema with an extra index is reported in schema.diff', (t) => {
  const dir = tmpDir(t);
  const { srcPath, dstPath } = buildPair(dir, 20);
  const refPath = path.join(dir, 'core.ref.db');
  const ref = new DatabaseSync(refPath);
  try {
    ref.exec(DDL);
    ref.exec('CREATE INDEX idx_extra ON alpha(name)');
  } finally {
    ref.close();
  }
  const result = verifyDb({ srcPath, dstPath, dbFile: 'core.db', classes: MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME, refSchemaPath: refPath });
  assert.strictEqual(result.schema.checked, true);
  assert.strictEqual(result.schema.ok, false);
  assert.deepEqual(result.schema.diff, [
    { type: 'index', name: 'idx_extra', expected: 'CREATE INDEX idx_extra ON alpha(name)', actual: null },
  ]);
  assert.strictEqual(result.ok, false);
});

test('verify.js loads neither maps.js nor engine.js', () => {
  const verifyPath = path.join(__dirname, '..', 'lib', 'migrate', 'verify.js');
  const script = `
const Module = require('node:module');
const loaded = new Set();
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  try {
    loaded.add(Module._resolveFilename(request, parent, isMain));
  } catch (error) {
    if (!(error instanceof Error)) throw error; /* expected: non-resolvable request */
  }
  return orig.apply(this, arguments);
};
require(process.argv[1]);
process.stdout.write(JSON.stringify([...loaded]));
`;
  const out = execFileSync(process.execPath, ['-e', script, verifyPath], { encoding: 'utf8' });
  const loaded = JSON.parse(out);
  const forbidden = loaded.filter((p) => /[\\/]migrate[\\/](maps|engine)\.js$/.test(p));
  assert.deepEqual(forbidden, [], `verify.js must not load the migrator modules: ${forbidden.join(', ')}`);
  assert.ok(loaded.some((p) => p === verifyPath), 'the child must actually have loaded verify.js');
  assert.ok(loaded.some((p) => p.endsWith(path.join('lib', 'brand.js'))), 'verify.js takes its data from brand.js');
});

test('verifyDataDir verifies every manifest DB present in fromDataDir', (t) => {
  const dir = tmpDir(t);
  const fromDataDir = path.join(dir, 'from');
  const toDataDir = path.join(dir, 'to');
  fs.mkdirSync(fromDataDir);
  fs.mkdirSync(toDataDir);
  writeAlpha(path.join(fromDataDir, 'core.db'), 12, legacyAlpha, LEGACY_NOTES);
  writeAlpha(path.join(toDataDir, 'core.db'), 12, migratedAlpha, MIGRATED_NOTES);
  fs.writeFileSync(path.join(fromDataDir, 'notes.txt'), 'not a db\n');
  writeAlpha(path.join(fromDataDir, LEGACY.brainDbFile), 4, legacyAlpha, LEGACY_NOTES);
  writeAlpha(path.join(toDataDir, CURRENT.brainDbFile), 4, migratedAlpha, MIGRATED_NOTES);

  const classes = {
    schema: 1,
    dbs: { 'core.db': MANIFEST.dbs['core.db'], [CURRENT.brainDbFile]: MANIFEST.dbs['core.db'] },
  };
  const result = verifyDataDir({ fromDataDir, toDataDir, classes, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  assert.strictEqual(result.ok, true);
  assert.deepEqual(result.dbs.map((d) => d.dbFile), ['core.db', CURRENT.brainDbFile]);
  assert.ok(result.dbs.every((d) => d.mismatches.length === 0));
});

// export: keep-begin
// The EXACT legacy MCP tool tokens a migrated `mcp-tokens` cell must hold, and the text the
// verifier must accept unchanged (a non-brand tool, a versioned name, a URL and a bare server name in
// prose). Every line is BUILT from the brand data above; held through the export's rename, so the
// legacy -> current rewrite is exercised in both trees.
const MCP_LEGACY = [
  `resume with ${L_GET} then ${L_ASK}`,
  `call mcp__${L_SRV}__${L_GET} directly`,
  `and call mcp__${L_SRV_U}__${L_GET} now`,
  'a non-brand search_memories is left',
  `a versioned ${L_GET}_v2 is left`,
  `see https://example.com/docs/${L_SEARCH} for the url`,
  `the ${L_SRV} server is offline`,
].join('\n');
const MCP_MIGRATED = [
  `resume with ${lCur(L_GET)} then ${lCur(L_ASK)}`,
  `call mcp__${L_CUR}__${lCur(L_GET)} directly`,
  `and call mcp__${L_CUR}__${lCur(L_GET)} now`,
  'a non-brand search_memories is left',
  `a versioned ${L_GET}_v2 is left`,
  `see https://example.com/docs/${L_SEARCH} for the url`,
  `the ${L_SRV} server is offline`,
].join('\n');
// The normalized-form line, named so the rejection test flips exactly one occurrence (index 2 of each
// array above) without writing a legacy literal outside this keep block.
const MCP_LEGACY_NORMALIZED = `and call mcp__${L_SRV_U}__${L_GET} now`;
const MCP_MIGRATED_NORMALIZED = `and call mcp__${L_CUR}__${lCur(L_GET)} now`;
// The bare-token first line, named the same way: the rejection test flips it through these kept
// fixtures, so the export's rename cannot turn the flip into a no-op.
const MCP_LEGACY_BARE = `resume with ${L_GET} then ${L_ASK}`;
const MCP_MIGRATED_BARE = `resume with ${lCur(L_GET)} then ${lCur(L_ASK)}`;
// export: keep-end

const MCP_DDL = 'CREATE TABLE prompts (id INTEGER PRIMARY KEY, content TEXT)';
const MCP_MANIFEST = { schema: 1, dbs: { 'core.db': { tables: { prompts: { id: 'plain', content: 'mcp-tokens' } } } } };

function writeMcp(file, content) {
  const db = new DatabaseSync(file);
  try {
    db.exec(MCP_DDL);
    db.prepare('INSERT INTO prompts VALUES (?, ?)').run(1, content);
  } finally {
    db.close();
  }
}

function mcpPair(dir) {
  const srcPath = path.join(dir, 'core.db');
  const dstPath = path.join(dir, 'core.migrated.db');
  writeMcp(srcPath, MCP_LEGACY);
  writeMcp(dstPath, MCP_MIGRATED);
  return { srcPath, dstPath };
}

const verifyMcp = (dir, dstPath) => verifyDb({ srcPath: path.join(dir, 'core.db'), dstPath, dbFile: 'core.db', classes: MCP_MANIFEST, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });

test('verify accepts a cell rewritten to the current-brand tool names', (t) => {
  const dir = tmpDir(t);
  const { dstPath } = mcpPair(dir);
  const result = verifyMcp(dir, dstPath);
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
});

test('verify REJECTS a target where one tool token was left legacy', (t) => {
  const dir = tmpDir(t);
  const { dstPath } = mcpPair(dir);
  // Exactly one occurrence is left legacy: the bare first line. Both spellings come from the keep
  // block above, so the export's rename cannot collapse the flip into a no-op. The verifier's own
  // rewrite (independent of maps.js) must produce a current-brand expectation this cell does not match.
  updateDb(dstPath, `UPDATE prompts SET content = replace(content, '${MCP_MIGRATED_BARE}', '${MCP_LEGACY_BARE}')`);
  const result = verifyMcp(dir, dstPath);
  assert.strictEqual(result.ok, false);
  assert.deepEqual(result.mismatches, [{ table: 'prompts', pk: 1, column: 'content', kind: 'value' }]);
});

test('verify REJECTS a target where one normalized-form token was left legacy', (t) => {
  const dir = tmpDir(t);
  const { dstPath } = mcpPair(dir);
  // Exactly the normalized-form occurrence is left legacy: the verifier's own rewrite (independent of
  // maps.js) expects the current server name in the written normalization, so this cell must not match.
  updateDb(dstPath, `UPDATE prompts SET content = replace(content, '${MCP_MIGRATED_NORMALIZED}', '${MCP_LEGACY_NORMALIZED}')`);
  const result = verifyMcp(dir, dstPath);
  assert.strictEqual(result.ok, false);
  assert.deepEqual(result.mismatches, [{ table: 'prompts', pk: 1, column: 'content', kind: 'value' }]);
});

test('a 200,000-row table verifies within the bucket path', (t) => {
  const dir = tmpDir(t);
  const srcPath = path.join(dir, 'big.src.db');
  const dstPath = path.join(dir, 'big.dst.db');
  const rows = 200000;
  const ddl = 'CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT)';
  for (const [file, prefix] of [[srcPath, 'MEMDA row '], [dstPath, 'MEMDA row ']]) {
    const db = new DatabaseSync(file);
    try {
      db.exec(ddl);
      const ins = db.prepare('INSERT INTO big (id, name) VALUES (?, ?)');
      db.exec('BEGIN');
      for (let i = 1; i <= rows; i += 1) ins.run(i, `${prefix}${i}`);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  }
  const classes = { schema: 1, dbs: { 'big.db': { tables: { big: { id: 'plain', name: 'tag' } } } } };
  const started = Date.now();
  const result = verifyDb({ srcPath, dstPath, dbFile: 'big.db', classes, brand: BRAND, fromHome: FROM_HOME, toHome: TO_HOME });
  const elapsedMs = Date.now() - started;
  t.diagnostic(`verified ${rows} rows in ${elapsedMs} ms (buckets compared ${result.tables.big.bucketsCompared})`);
  assert.strictEqual(result.tables.big.expectedRows, rows);
  assert.strictEqual(result.ok, true);
  assert.deepEqual(result.mismatches, []);
});

// The `legacy-default` column class: the migrator maps exactly the tools build's legacy
// DEFAULT relay origins to '' (no relay configured, the relay plugin seeds its own default on boot);
// every other (custom) URL is expected verbatim. The migrated fixtures are hand-written SQL, so a bug
// in engine.js cannot make these tests pass.
// export: keep-begin
// Every legacy DEFAULT ctm_remote_instances.relay_url / .mobile_url value the tools build has ever
// persisted (packages/ctm/lib/remote-relay-store.js), read from the one legacy module's data. Held
// through the export's rename, so the verifier is exercised against legacy values in both trees: a
// renamed value would not be a legacy default any more and the source fixture would already read as
// migrated.
const RELAY_DEFAULTS = [...RELAY_ORIGINS];
const RELAY_CUSTOM = 'https://relay.example.com';
// export: keep-end

const RELAY_DDL = 'CREATE TABLE inst (id INTEGER PRIMARY KEY, relay_url TEXT, mobile_url TEXT)';
const RELAY_CLASSES = {
  schema: 1,
  dbs: { 'task-manager.db': { tables: { inst: { id: 'plain', relay_url: 'legacy-default', mobile_url: 'legacy-default' } } } },
};
const relayArgs = (dir) => ({
  dbFile: 'task-manager.db',
  classes: RELAY_CLASSES,
  brand: BRAND,
  fromHome: FROM_HOME,
  toHome: TO_HOME,
  srcPath: path.join(dir, 'relay.src.db'),
  dstPath: path.join(dir, 'relay.dst.db'),
});

test('legacy-default: "" is accepted for a legacy default origin, verbatim for a custom URL', (t) => {
  const dir = tmpDir(t);
  const [tenant, hosted, mobile] = RELAY_DEFAULTS;
  writeFixture(relayArgs(dir).srcPath, RELAY_DDL, [
    ['INSERT INTO inst VALUES (?,?,?)', [1, tenant, tenant]],
    ['INSERT INTO inst VALUES (?,?,?)', [2, `${tenant}/`, `${tenant}/`]],
    ['INSERT INTO inst VALUES (?,?,?)', [3, hosted, mobile]],
    ['INSERT INTO inst VALUES (?,?,?)', [4, RELAY_CUSTOM, `${tenant}/m`]],
    ['INSERT INTO inst VALUES (?,?,?)', [5, '', null]],
  ]);
  writeFixture(relayArgs(dir).dstPath, RELAY_DDL, [
    ['INSERT INTO inst VALUES (?,?,?)', [1, '', '']],
    ['INSERT INTO inst VALUES (?,?,?)', [2, '', '']],
    ['INSERT INTO inst VALUES (?,?,?)', [3, '', '']],
    ['INSERT INTO inst VALUES (?,?,?)', [4, RELAY_CUSTOM, `${tenant}/m`]],
    ['INSERT INTO inst VALUES (?,?,?)', [5, '', null]],
  ]);
  for (const fullDiffRowLimit of [100000, 0]) {
    const result = verifyDb({ ...relayArgs(dir), fullDiffRowLimit });
    assert.deepEqual(result.mismatches, [], `limit ${fullDiffRowLimit}`);
    assert.strictEqual(result.ok, true, `limit ${fullDiffRowLimit}`);
    assert.strictEqual(result.tables.inst.expectedRows, 5);
  }
});

test('legacy-default: a legacy default carried forward, or a custom URL erased, is a value mismatch', (t) => {
  const dir = tmpDir(t);
  const [tenant] = RELAY_DEFAULTS;
  writeFixture(relayArgs(dir).srcPath, RELAY_DDL, [
    ['INSERT INTO inst VALUES (?,?,?)', [1, tenant, tenant]],
    ['INSERT INTO inst VALUES (?,?,?)', [2, RELAY_CUSTOM, RELAY_CUSTOM]],
  ]);
  writeFixture(relayArgs(dir).dstPath, RELAY_DDL, [
    ['INSERT INTO inst VALUES (?,?,?)', [1, '', '']],
    ['INSERT INTO inst VALUES (?,?,?)', [2, RELAY_CUSTOM, RELAY_CUSTOM]],
  ]);
  const verify = () => verifyDb(relayArgs(dir));
  assert.strictEqual(verify().ok, true);

  // Not mapped away: the migrated side must carry '' for a legacy default.
  updateDb(relayArgs(dir).dstPath, `UPDATE inst SET relay_url = '${tenant}' WHERE id = 1`);
  assert.deepEqual(verify().mismatches, [{ table: 'inst', pk: 1, column: 'relay_url', kind: 'value' }]);

  // The legacy origin rewritten to the current brand (what the export's rename does to a bare
  // literal) is not a legacy default either: '' is still what is expected.
  updateDb(relayArgs(dir).dstPath, `UPDATE inst SET relay_url = 'https://r.${CURRENT.spellings[11]}.invalid' WHERE id = 1`);
  assert.deepEqual(verify().mismatches, [{ table: 'inst', pk: 1, column: 'relay_url', kind: 'value' }]);

  // '' clears row 1 again: the verifier ACCEPTS the migrated outcome.
  updateDb(relayArgs(dir).dstPath, "UPDATE inst SET relay_url = '' WHERE id = 1");
  assert.strictEqual(verify().ok, true);

  // Erasing a CUSTOM URL is the other direction (only a legacy default may become '') and is flagged.
  updateDb(relayArgs(dir).dstPath, "UPDATE inst SET mobile_url = '' WHERE id = 2");
  assert.deepEqual(verify().mismatches, [{ table: 'inst', pk: 2, column: 'mobile_url', kind: 'value' }]);
});

// ---------------------------------------------------------------------------------------------
// The run's `--path-alias` pairs. The verifier re-implements the alias stage itself
// (it never requires maps.js), so these fixtures are hand-written SQL: the SOURCE cells name
// the ORIGINAL home while the run reads a COPY of it, and the alias is what makes the verifier's
// expected cell equal the engine's.
// ---------------------------------------------------------------------------------------------

// export: keep-begin
// A rehearsal: the copy's cells still hold absolute paths under the ORIGINAL home (legacy-spelled, so
// held through the export's rename like the fixtures above).
const ALIAS_ORIGINAL_ROOT = `/Users/example-alice/${L_HOME}`;
const ALIAS_COPY_HOME = '/tmp/rehearse/alice';
const ALIAS_COPY_ROOT = `${ALIAS_COPY_HOME}/${L_HOME}`;
// export: keep-end
const ALIAS_NEW_HOME = '/tmp/rehearse/bob';
const ALIAS = { from: ALIAS_ORIGINAL_ROOT, to: ALIAS_COPY_ROOT };

const ALIAS_DDL = 'CREATE TABLE paths (id INTEGER PRIMARY KEY, home TEXT, meta TEXT)';
const ALIAS_MANIFEST = {
  schema: 1,
  dbs: {
    'core.db': {
      tables: {
        paths: {
          id: 'plain',
          home: 'path',
          meta: { class: 'json', paths: { '$.cwd': 'path' }, rest: 'semantic' },
        },
      },
    },
  },
};

// Row 1 is the aliased case (source names the original home; the migrated side carries the chained
// result). Row 2 sits next to the alias prefix but not at a path boundary (`.memda-oss`, `.memda2`),
// so neither the alias nor the brand map may touch it.
function aliasFixture(dir) {
  const srcPath = path.join(dir, 'core.db');
  const dstPath = path.join(dir, 'core.migrated.db');
  const original = (suffix) => `${ALIAS_ORIGINAL_ROOT}${suffix}`;
  writeFixture(srcPath, ALIAS_DDL, [
    ['INSERT INTO paths VALUES (?,?,?)', [1, original('/data/a'), JSON.stringify({ cwd: original('/work'), note: 'kept' })]],
    ['INSERT INTO paths VALUES (?,?,?)', [2, `${original('-oss')}/data/b`, JSON.stringify({ cwd: `${original('2')}/work`, note: 'kept' })]],
  ]);
  writeFixture(dstPath, ALIAS_DDL, [
    // The chain: <original home>/.memda -> <copy home>/.memda -> <new home>/.memda.
    ['INSERT INTO paths VALUES (?,?,?)', [1, `${ALIAS_NEW_HOME}/.memda/data/a`, JSON.stringify({ cwd: `${ALIAS_NEW_HOME}/.memda/work`, note: 'kept' })]],
    ['INSERT INTO paths VALUES (?,?,?)', [2, `${original('-oss')}/data/b`, JSON.stringify({ cwd: `${original('2')}/work`, note: 'kept' })]],
  ]);
  return { srcPath, dstPath };
}

const aliasArgs = (dir) => ({
  dbFile: 'core.db',
  classes: ALIAS_MANIFEST,
  brand: BRAND,
  fromHome: ALIAS_COPY_HOME,
  toHome: ALIAS_NEW_HOME,
  pathAliases: [ALIAS],
  ...aliasFixture(dir),
});

test('the verifier accepts the aliased migration and every unaliased neighbour cell', (t) => {
  const dir = tmpDir(t);
  const result = verifyDb(aliasArgs(dir));
  assert.deepEqual(result.mismatches, []);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.tables.paths.expectedRows, 2);
});

test('one aliased cell left unaliased (or aliased when it must not be) is a value mismatch', (t) => {
  const dir = tmpDir(t);
  const args = aliasArgs(dir);
  // The migrated side kept the ORIGINAL home for row 1: exactly what a copy migrated without the
  // alias would have written.
  updateDb(args.dstPath, `UPDATE paths SET home = '${ALIAS_ORIGINAL_ROOT}/data/a' WHERE id = 1`);
  const unaliased = verifyDb(args);
  assert.deepEqual(unaliased.mismatches, [{ table: 'paths', pk: 1, column: 'home', kind: 'value' }]);
  assert.strictEqual(unaliased.ok, false);

  // A json path leaf is a cell too: the `$.cwd` leaf left unaliased is reported by column and row.
  updateDb(args.dstPath, `UPDATE paths SET home = '${ALIAS_NEW_HOME}/.memda/data/a' WHERE id = 1`);
  updateDb(args.dstPath, `UPDATE paths SET meta = '${JSON.stringify({ cwd: `${ALIAS_ORIGINAL_ROOT}/work`, note: 'kept' })}' WHERE id = 1`);
  const jsonLeft = verifyDb(args);
  assert.deepEqual(jsonLeft.mismatches, [{ table: 'paths', pk: 1, column: 'meta', kind: 'value' }]);

  // The other direction: a cell the alias does NOT cover must not be rewritten by the verifier either
  // (row 2's `.memda-oss` neighbour is left alone by the engine, so rewriting it here would refuse a
  // correct migration).
  updateDb(args.dstPath, `UPDATE paths SET meta = '${JSON.stringify({ cwd: `${ALIAS_NEW_HOME}/.memda/work`, note: 'kept' })}' WHERE id = 1`);
  updateDb(args.dstPath, `UPDATE paths SET home = '${ALIAS_NEW_HOME}/.memda/data/b' WHERE id = 2`);
  const overAliased = verifyDb(args);
  assert.deepEqual(overAliased.mismatches, [{ table: 'paths', pk: 2, column: 'home', kind: 'value' }]);
});

test('the alias is load-bearing -- the same pair verifies only when the run declares it', (t) => {
  const dir = tmpDir(t);
  const args = aliasArgs(dir);
  assert.strictEqual(verifyDb(args).ok, true);
  // Without the alias the expected cell is the source text itself, so the correct migrated side looks
  // wrong: the verifier and the engine would disagree about every path cell in the run.
  const { pathAliases, ...without } = args;
  assert.strictEqual(pathAliases.length, 1);
  const bare = verifyDb(without);
  assert.strictEqual(bare.ok, false);
  // Every path cell of row 1, the plain column and the json leaf, is reported.
  assert.deepEqual(bare.mismatches.map((m) => [m.table, m.pk, m.column, m.kind]), [['paths', 1, 'home', 'value'], ['paths', 1, 'meta', 'value']]);
  // The unqualified neighbour row is unaffected either way (it is aliased by neither run).
  assert.strictEqual(bare.mismatches.some((m) => m.pk === 2), false);
});

test('verifyDataDir carries the run\'s aliases into every DB it checks', (t) => {
  const dir = tmpDir(t);
  const fromDir = path.join(dir, 'from');
  const toDir = path.join(dir, 'to');
  fs.mkdirSync(fromDir);
  fs.mkdirSync(toDir);
  const { srcPath, dstPath } = aliasFixture(dir);
  fs.copyFileSync(srcPath, path.join(fromDir, 'core.db'));
  fs.copyFileSync(dstPath, path.join(toDir, 'core.db'));

  const withAliases = verifyDataDir({ fromDataDir: fromDir, toDataDir: toDir, classes: ALIAS_MANIFEST, brand: BRAND, fromHome: ALIAS_COPY_HOME, toHome: ALIAS_NEW_HOME, pathAliases: [ALIAS] });
  assert.strictEqual(withAliases.ok, true);
  assert.deepEqual(withAliases.dbs.map((d) => d.dbFile), ['core.db']);
  assert.deepEqual(withAliases.dbs[0].mismatches, []);

  const without = verifyDataDir({ fromDataDir: fromDir, toDataDir: toDir, classes: ALIAS_MANIFEST, brand: BRAND, fromHome: ALIAS_COPY_HOME, toHome: ALIAS_NEW_HOME });
  assert.strictEqual(without.ok, false);
});
