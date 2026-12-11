'use strict';
// @test-inputs: ../lib/migrate/file-classes.json

// The incremental sync's acceptance comparator (`--check-equal`, design
// the approved Memda incremental-sync design).
//
// Two migrated target trees built from the SAME source snapshot -- one by the incremental sync, one by a
// fresh full migration -- must be EQUAL. Every fixture is a synthetic tree under os.tmpdir(); no real
// home is read and no port is touched. The result must hold COUNTS and NAMES only: not one cell value.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { checkEqual, DEFAULT_EXCLUDE_REL } = require('../lib/migrate/sync/check-equal');
const { tmpDir } = require('./helpers');

const CLASSES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', 'file-classes.json'), 'utf8'));

// The FTS rows both trees carry; a `one` insertion strategy leaves a different (but logically equal)
// segment layout in the shadow tables than a single multi-row insert does.
const NOTES = [[1, 'hello world'], [2, 'foo bar'], [3, 'alpha beta']];

// The one tree shape every case starts from. `ftsStrategy` is the ONLY difference the builder is ever
// asked for; everything else is byte-for-byte reproducible, so two calls give two equal trees.
function buildTree(root, { ftsStrategy = 'multi' } = {}) {
  fs.mkdirSync(path.join(root, 'data', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'payload.bin'), Buffer.from('payload-bytes\n'));
  fs.writeFileSync(path.join(root, 'data', 'nested', 'deep.txt'), 'deep\n');
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret-bytes\n');
  fs.chmodSync(path.join(root, 'secret.txt'), 0o600);
  fs.symlinkSync('data/payload.bin', path.join(root, 'link'));
  fs.mkdirSync(path.join(root, 'migrate'), { recursive: true });

  const core = new DatabaseSync(path.join(root, 'core.db'));
  core.exec('CREATE TABLE rows (id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
  core.exec("INSERT INTO rows (id, v) VALUES (1, 'alpha'), (2, 'beta')");
  core.exec('CREATE TABLE wob (k TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (k)) WITHOUT ROWID');
  core.exec("INSERT INTO wob (k, n) VALUES ('a', 1), ('b', 2)");
  core.exec('CREATE TABLE unkeyed (x INTEGER, y TEXT)');
  core.exec("INSERT INTO unkeyed (x, y) VALUES (1, 'one'), (2, 'two')");
  core.close();

  const brain = new DatabaseSync(path.join(root, 'brain.db'));
  brain.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
  brain.exec('CREATE VIRTUAL TABLE notes_fts USING fts5(body)');
  if (ftsStrategy === 'one') {
    for (const [id, body] of NOTES) brain.exec(`INSERT INTO notes_fts (rowid, body) VALUES (${id}, '${body}')`);
  } else {
    brain.exec(`INSERT INTO notes_fts (rowid, body) VALUES ${NOTES.map(([id, body]) => `(${id}, '${body}')`).join(', ')}`);
  }
  brain.close();
}

// A fresh, EQUAL pair of roots (differing only in the excluded run journal).
function pair(t, opts = {}) {
  const base = tmpDir(t, 'check-equal-');
  const a = path.join(base, 'a');
  const b = path.join(base, 'b');
  buildTree(a, opts.a || {});
  buildTree(b, opts.b || {});
  fs.writeFileSync(path.join(a, 'migrate', 'journal.json'), '{"run":"a","at":"2026-01-01T00:00:00Z"}\n');
  fs.writeFileSync(path.join(b, 'migrate', 'journal.json'), '{"run":"b","at":"2026-01-02T00:00:00Z"}\n');
  return { a, b };
}

function withDb(file, fn) {
  const db = new DatabaseSync(file);
  try { fn(db); } finally { db.close(); }
}

const tableOf = (result, dbFile, table) => result.dbs.find((d) => d.file === dbFile).tables.find((t) => t.name === table);

test('two trees built from one snapshot are equal; the differing run journal is excluded and listed', (t) => {
  const { a, b } = pair(t);
  const result = checkEqual({ a, b });

  assert.equal(result.equal, true, JSON.stringify(result.files));
  assert.deepEqual([...result.files.excluded].sort(), ['migrate/journal.json']);
  assert.equal(result.files.onlyA, 0);
  assert.equal(result.files.onlyB, 0);
  assert.equal(result.files.differ, 0);
  assert.ok(result.dbs.length >= 2, 'both DBs are compared');
  for (const db of result.dbs) {
    assert.equal(db.schemaEqual, true);
    assert.equal(db.equal, true);
    assert.ok(db.tables.length > 0);
  }
  assert.equal(typeof result.ms, 'number');
  t.diagnostic(`equal baseline: ${result.dbs.length} db(s), ${result.files.names.length} differing file name(s), ${result.ms} ms`);
});

test('the key mode is the one the sync uses: rowid alias, declared PK, whole-row multiset', (t) => {
  const { a, b } = pair(t);
  const result = checkEqual({ a, b });
  assert.equal(tableOf(result, 'core.db', 'rows').mode, 'rowid');
  assert.equal(tableOf(result, 'core.db', 'wob').mode, 'pk');
  assert.equal(tableOf(result, 'core.db', 'unkeyed').mode, 'multiset');
  // The shadow tables are ordinary tables to the comparator.
  assert.ok(tableOf(result, 'brain.db', 'notes_fts_data'));
});

test('a changed cell is one `differ` row, keyed by rowid and by declared PK', (t) => {
  const { a, b } = pair(t);
  withDb(path.join(b, 'core.db'), (db) => db.exec("UPDATE rows SET v = 'sigma-sentinel' WHERE id = 1"));
  withDb(path.join(b, 'core.db'), (db) => db.exec("UPDATE wob SET n = 9 WHERE k = 'a'"));

  const result = checkEqual({ a, b });
  assert.equal(result.equal, false);
  const rows = tableOf(result, 'core.db', 'rows');
  assert.deepEqual({ rowsA: rows.rowsA, rowsB: rows.rowsB, onlyA: rows.onlyA, onlyB: rows.onlyB, differ: rows.differ }, { rowsA: 2, rowsB: 2, onlyA: 0, onlyB: 0, differ: 1 });
  assert.equal(rows.samples.length, 1, 'one hashed differing key, never the value');
  const wob = tableOf(result, 'core.db', 'wob');
  assert.deepEqual({ onlyA: wob.onlyA, onlyB: wob.onlyB, differ: wob.differ }, { onlyA: 0, onlyB: 0, differ: 1 });
});

test('an extra row is one `onlyB` row and a missing row is one `onlyA` row', (t) => {
  const extra = pair(t);
  withDb(path.join(extra.b, 'core.db'), (db) => db.exec("INSERT INTO rows (id, v) VALUES (99, 'extra-sentinel')"));
  const rExtra = checkEqual({ a: extra.a, b: extra.b });
  assert.equal(rExtra.equal, false);
  const e = tableOf(rExtra, 'core.db', 'rows');
  assert.deepEqual({ rowsA: e.rowsA, rowsB: e.rowsB, onlyA: e.onlyA, onlyB: e.onlyB, differ: e.differ }, { rowsA: 2, rowsB: 3, onlyA: 0, onlyB: 1, differ: 0 });

  const missing = pair(t);
  withDb(path.join(missing.b, 'core.db'), (db) => db.exec('DELETE FROM rows WHERE id = 2'));
  const rMissing = checkEqual({ a: missing.a, b: missing.b });
  assert.equal(rMissing.equal, false);
  const m = tableOf(rMissing, 'core.db', 'rows');
  assert.deepEqual({ rowsA: m.rowsA, rowsB: m.rowsB, onlyA: m.onlyA, onlyB: m.onlyB, differ: m.differ }, { rowsA: 2, rowsB: 1, onlyA: 1, onlyB: 0, differ: 0 });
});

test('a duplicate row in an unkeyed table is caught by the row counts', (t) => {
  const { a, b } = pair(t);
  withDb(path.join(b, 'core.db'), (db) => db.exec('INSERT INTO unkeyed (x, y) SELECT x, y FROM unkeyed WHERE x = 1'));
  const result = checkEqual({ a, b });
  assert.equal(result.equal, false);
  const unkeyed = tableOf(result, 'core.db', 'unkeyed');
  assert.deepEqual({ rowsA: unkeyed.rowsA, rowsB: unkeyed.rowsB, mode: unkeyed.mode }, { rowsA: 2, rowsB: 3, mode: 'multiset' });
});

test('a schema difference makes `schemaEqual` false', (t) => {
  const { a, b } = pair(t);
  withDb(path.join(b, 'core.db'), (db) => db.exec('ALTER TABLE rows ADD COLUMN extra_sentinel TEXT'));
  const result = checkEqual({ a, b });
  assert.equal(result.equal, false);
  assert.equal(result.dbs.find((d) => d.file === 'core.db').schemaEqual, false);
});

test('a rebuilt FTS shadow set with equal content compares logically equal', (t) => {
  // Same rows, different insertion batching: the shadow tables differ, the content and MATCH results do not.
  const { a, b } = pair(t, { b: { ftsStrategy: 'one' } });
  const result = checkEqual({ a, b });
  const db = result.dbs.find((d) => d.file === 'brain.db');
  const fts = db.ftsLogical.find((f) => f.table === 'notes_fts');
  assert.equal(fts.shadowEqual, false, 'the segment layout really differs');
  assert.equal(fts.logicalEqual, true);
  assert.equal(fts.equal, true, 'shadowEqual OR logicalEqual');
  assert.ok(fts.tokens >= 1, 'tokens were sampled');
  assert.equal(result.equal, true, 'a logically equal FTS is not a difference');
});

test('an FTS logical difference is not equal even when every rowid survives', (t) => {
  const { a, b } = pair(t, { b: { ftsStrategy: 'one' } });
  withDb(path.join(b, 'brain.db'), (db) => db.exec("DELETE FROM notes_fts WHERE rowid = 2"));
  withDb(path.join(b, 'brain.db'), (db) => db.exec("INSERT INTO notes_fts (rowid, body) VALUES (2, 'foo baz')"));
  const result = checkEqual({ a, b });
  const fts = result.dbs.find((d) => d.file === 'brain.db').ftsLogical.find((f) => f.table === 'notes_fts');
  assert.equal(fts.logicalEqual, false, 'the token `bar` no longer matches rowid 2');
  assert.equal(result.equal, false);
});

test('an external-content FTS whose content table is gone is judged by its shadow tables, not read', (t) => {
  // The domain split leaves `_retired_split__prompts_fts` (content='prompts') in task-manager.db after
  // `prompts` moved to core.db: any read of it throws "no such table: main.prompts".
  const { a, b } = pair(t);
  for (const root of [a, b]) {
    withDb(path.join(root, 'brain.db'), (db) => {
      db.exec("CREATE TABLE prompts (id INTEGER PRIMARY KEY, title TEXT)");
      db.exec("CREATE VIRTUAL TABLE retired_fts USING fts5(title, content='prompts', content_rowid='id')");
      db.exec("INSERT INTO prompts (id, title) VALUES (1, 'kept title')");
      db.exec("INSERT INTO retired_fts(retired_fts) VALUES('rebuild')");
      db.exec('DROP TABLE prompts');
    });
  }
  const equalResult = checkEqual({ a, b });
  const fts = equalResult.dbs.find((d) => d.file === 'brain.db').ftsLogical.find((f) => f.table === 'retired_fts');
  assert.equal(fts.logical, 'content_missing');
  assert.equal(fts.logicalEqual, null);
  assert.equal(fts.equal, true, 'equal shadow tables');
  assert.equal(equalResult.equal, true);

  withDb(path.join(b, 'brain.db'), (db) => db.exec("UPDATE retired_fts_data SET block = X'00' WHERE id = 1"));
  const differResult = checkEqual({ a, b });
  const ftsB = differResult.dbs.find((d) => d.file === 'brain.db').ftsLogical.find((f) => f.table === 'retired_fts');
  assert.equal(ftsB.equal, false, 'a shadow difference still fails');
  assert.equal(differResult.equal, false);
});

test('a changed file byte, a mode change, a link-text change and an extra file are each differences', (t) => {
  const byte = pair(t);
  fs.appendFileSync(path.join(byte.b, 'data', 'payload.bin'), 'X');
  const rByte = checkEqual({ a: byte.a, b: byte.b });
  assert.equal(rByte.equal, false);
  assert.equal(rByte.files.differ, 1);
  assert.deepEqual(rByte.files.names, ['data/payload.bin']);

  const mode = pair(t);
  fs.chmodSync(path.join(mode.b, 'secret.txt'), 0o644);
  const rMode = checkEqual({ a: mode.a, b: mode.b });
  assert.equal(rMode.equal, false);
  assert.deepEqual(rMode.files.names, ['secret.txt']);

  const link = pair(t);
  fs.unlinkSync(path.join(link.b, 'link'));
  fs.symlinkSync('data/nested/deep.txt', path.join(link.b, 'link'));
  const rLink = checkEqual({ a: link.a, b: link.b });
  assert.equal(rLink.equal, false);
  assert.deepEqual(rLink.files.names, ['link']);

  const extra = pair(t);
  fs.writeFileSync(path.join(extra.b, 'data', 'extra-sentinel.txt'), 'extra\n');
  const rExtra = checkEqual({ a: extra.a, b: extra.b });
  assert.equal(rExtra.equal, false);
  assert.equal(rExtra.files.onlyB, 1);
  assert.deepEqual(rExtra.files.names, ['data/extra-sentinel.txt']);
});

test('the result holds counts and names only -- never a cell value', (t) => {
  const { a, b } = pair(t, { b: { ftsStrategy: 'one' } });
  withDb(path.join(b, 'core.db'), (db) => db.exec("UPDATE rows SET v = 'CELLVALUE-sigma' WHERE id = 1"));
  withDb(path.join(b, 'core.db'), (db) => db.exec("INSERT INTO rows (id, v) VALUES (99, 'CELLVALUE-extra')"));
  fs.writeFileSync(path.join(b, 'data', 'CELLVALUE.bin'), 'CELLVALUE-bytes\n');
  withDb(path.join(b, 'brain.db'), (db) => db.exec("INSERT INTO notes_fts (rowid, body) VALUES (9, 'CELLVALUEtoken')"));

  const result = checkEqual({ a, b });
  assert.equal(result.equal, false);
  const json = JSON.stringify(result);
  for (const leaked of ['CELLVALUE-sigma', 'CELLVALUE-extra', 'CELLVALUE-bytes', 'CELLVALUEtoken', 'alpha', 'beta']) {
    assert.equal(json.includes(leaked), false, `a cell value leaked into the result: ${leaked}`);
  }
  // The hashed key samples are present (as hex), proving the differences were enumerated without values.
  const rows = tableOf(result, 'core.db', 'rows');
  assert.ok(rows.samples.length >= 1);
  for (const sample of rows.samples) assert.match(sample, /^[0-9a-f]{16}$/);
});

test('`dbFiles` narrows the comparison to the named databases', (t) => {
  const { a, b } = pair(t);
  withDb(path.join(b, 'brain.db'), (db) => db.exec("UPDATE notes_fts SET body = 'changed body' WHERE rowid = 1"));
  const full = checkEqual({ a, b });
  assert.equal(full.equal, false);
  const narrowed = checkEqual({ a, b, dbFiles: ['core.db'] });
  assert.deepEqual(narrowed.dbs.map((d) => d.file), ['core.db']);
});

test('a larger synthetic tree still compares in a bounded time', (t) => {
  const base = tmpDir(t, 'check-equal-big-');
  const a = path.join(base, 'a');
  const b = path.join(base, 'b');
  for (const root of [a, b]) {
    fs.mkdirSync(root, { recursive: true });
    const db = new DatabaseSync(path.join(root, 'big.db'));
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload TEXT)');
    const insert = db.prepare('INSERT INTO items (id, payload) VALUES (?, ?)');
    db.exec('BEGIN');
    for (let i = 0; i < 20000; i += 1) insert.run(i, `row-${i}-payload-${i % 97}`);
    db.exec('COMMIT');
    db.close();
  }
  const result = checkEqual({ a, b });
  assert.equal(result.equal, true);
  assert.ok(result.ms < 30000, `comparison took ${result.ms} ms`);
  t.diagnostic(`largest synthetic test: 2 x 20000-row DB in ${result.ms} ms`);
});

// The `data/program-lanes` globs in file-classes.json, read from the manifest so the comparator and the
// file step can never drift apart.
function laneGlobs() {
  return Object.keys(CLASSES.nested || {}).filter((rel) => rel.startsWith('data/program-lanes/')).sort();
}

// One synthetic lane workspace: the four re-creatable subtrees plus the lane report.
function buildLaneTree(root) {
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('data/program-lanes/prog-x01/lane-x/items/t1/repo_base/a.py', 'base\n');
  write('data/program-lanes/prog-x01/lane-x/run/full/checkouts/t2/b.py', 'checkout\n');
  write('data/program-lanes/prog-x01/lane-x/sub/.venv/lib/c.py', 'venv\n');
  write('data/program-lanes/prog-x01/lane-x/node_modules/d.js', 'module\n');
  write('data/program-lanes/prog-x01/lane-x/report.md', 'report\n');
}

// check-equal excludes the same four study-lane subtrees through its OWN `**` matcher. The four
// patterns come from file-classes.json; the comparator never requires files/parts.
test('the study-lane subtrees are excluded through check-equal own matcher', (t) => {
  const base = tmpDir(t, 'check-equal-lanes-');
  const a = path.join(base, 'a');
  const b = path.join(base, 'b');
  buildLaneTree(a);
  buildLaneTree(b);
  // Every skipped file differs between the two trees, so only the exclusion can make them equal.
  const differ = [
    'data/program-lanes/prog-x01/lane-x/items/t1/repo_base/a.py',
    'data/program-lanes/prog-x01/lane-x/run/full/checkouts/t2/b.py',
    'data/program-lanes/prog-x01/lane-x/sub/.venv/lib/c.py',
    'data/program-lanes/prog-x01/lane-x/node_modules/d.js',
  ];
  for (const rel of differ) fs.appendFileSync(path.join(b, rel), 'X');

  const globs = laneGlobs();
  assert.equal(globs.length, 4, `four program-lanes globs are declared, got ${JSON.stringify(globs)}`);

  // Without the globs the four subtrees are real differences (nothing else excludes them).
  const without = checkEqual({ a, b });
  assert.equal(without.equal, false, 'the four subtrees differ, so the trees are not equal by default');

  const withExcl = checkEqual({ a, b, excludeRel: [...DEFAULT_EXCLUDE_REL, ...globs] });
  assert.equal(withExcl.equal, true, JSON.stringify(withExcl.files));
  assert.deepEqual([...withExcl.files.excluded].sort(), [
    'data/program-lanes/prog-x01/lane-x/items/t1/repo_base',
    'data/program-lanes/prog-x01/lane-x/node_modules',
    'data/program-lanes/prog-x01/lane-x/run/full/checkouts',
    'data/program-lanes/prog-x01/lane-x/sub/.venv',
  ]);
  assert.equal(withExcl.files.onlyA, 0);
  assert.equal(withExcl.files.onlyB, 0);
  assert.equal(withExcl.files.differ, 0);
  t.diagnostic(`lane exclusion: ${withExcl.files.excluded.length} subtree(s) excluded, ${withExcl.ms} ms`);
});

// A glob with no `**` segment keeps check-equal's ORIGINAL per-segment meaning (`*` stays inside
// one segment); only a `**` glob crosses segments.
test('a no-`**` glob keeps its original per-segment meaning', (t) => {
  const base = tmpDir(t, 'check-equal-legacy-glob-');
  const a = path.join(base, 'a');
  const b = path.join(base, 'b');
  for (const root of [a, b]) fs.mkdirSync(path.join(root, 'migrate', 'x', 'y'), { recursive: true });
  fs.writeFileSync(path.join(a, 'migrate', 'x', 'y', 'j.json'), 'a\n');
  fs.writeFileSync(path.join(b, 'migrate', 'x', 'y', 'j.json'), 'b\n');
  // `*` is one segment: `migrate/*.json` names a top-level json only, so the deep file is a difference.
  const perSegment = checkEqual({ a, b, excludeRel: ['migrate/*.json'] });
  assert.equal(perSegment.equal, false, 'a one-segment `*` never crosses `/`');
  assert.ok(perSegment.files.names.includes('migrate/x/y/j.json'), JSON.stringify(perSegment.files));
  // `**` crosses segments, so the same file is excluded and the trees compare equal.
  const crossed = checkEqual({ a, b, excludeRel: ['migrate/**'] });
  assert.equal(crossed.equal, true, JSON.stringify(crossed.files));
});

// Import graph: check-equal is an independent checker. It re-implements the glob rule in its own
// code and must not pull in the file step's parts.
test('check-equal carries its own matcher and never requires files/parts', () => {
  const file = path.join(__dirname, '..', 'lib', 'migrate', 'sync', 'check-equal.js');
  const src = fs.readFileSync(file, 'utf8');
  const specs = [...src.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
  assert.ok(specs.length > 0, 'the module really has requires');
  for (const spec of specs) {
    assert.equal(/files[\\/]parts|files[\\/]state/.test(spec), false, `check-equal must not require ${spec}`);
  }
  // The graph really is read: the loaded module and everything it pulls in stay inside sync/.
  const seen = new Set();
  const walk = (resolved) => {
    if (seen.has(resolved)) return;
    seen.add(resolved);
    for (const child of (require.cache[resolved] && require.cache[resolved].children) || []) walk(child.filename);
  };
  walk(require.resolve('../lib/migrate/sync/check-equal'));
  const offenders = [...seen].filter((f) => f.includes(`${path.sep}migrate${path.sep}files${path.sep}`));
  assert.deepEqual(offenders, [], 'check-equal must not pull in files/parts through its graph');
});
