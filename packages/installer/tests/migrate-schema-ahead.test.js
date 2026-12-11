'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// A source newer than this migrator's manifest refuses, and a source that is
// not a database refuses BY NAME.
//
//   * `schema_version` 62 against a manifest of 61 refuses, naming both numbers (and the
//          database). The guard is the database's OWN marker: `settings.schema_version` where the
//          manifest names one (CTM), `PRAGMA user_version` everywhere.
//   * a 4 KB garbage `*.db` in the data dir -- and a nested `*.db` that starts with the SQLite
//          magic but is corrupt -- each give exit 1 with the file's path, never exit 3, never a stack.
//
// The fixture is synthetic and under os.tmpdir() (asserted before the first write). The runs are
// data-only and use the `manifests` seam, so a tiny fixture database can exercise the committed
// schema-ahead rule without 89 tables of CTM schema.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { censusDataDir } = require('../lib/migrate/census');
const { CURRENT, LEGACY } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COMMITTED_COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const COMMITTED_FILES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function fixture(t, prefix = 'migrate-schema-ahead-') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'alice');
  const srcRoot = path.join(fromHome, LEGACY.homeDirName);
  const toHome = path.join(base, 'bob');
  fs.mkdirSync(path.join(srcRoot, 'data'), { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });
  write(path.join(srcRoot, 'data', '.env'), 'CTM_TELEMETRY=0\n');
  return { base, fromHome, toHome, srcRoot, dataDir: path.join(srcRoot, 'data'), targetRoot: path.join(toHome, CURRENT.homeDirName) };
}

// A minimal manifest for one fixture database: `settings` (key/value) plus one classed table.
function manifestFor(dbFile, { userVersion = 0, schemaVersion = null, tables = 2 } = {}) {
  return {
    columns: {
      schema: 1,
      generatedFrom: { [dbFile]: { userVersion, schemaVersion, tables } },
      dbs: {
        [dbFile]: {
          tables: {
            settings: { key: 'semantic', value: 'semantic' },
            turns: { id: 'plain', note: 'semantic' },
          },
        },
      },
    },
    files: COMMITTED_FILES,
  };
}

// One fixture database holding `settings.schema_version` and a couple of classed rows.
function buildCtmLedger(file, { schemaVersion }) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE turns (id INTEGER PRIMARY KEY, note TEXT);
  `);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('schema_version', String(schemaVersion));
  db.prepare('INSERT INTO turns (note) VALUES (?)').run('a turn');
  return db;
}

// ── a source newer than the manifest refuses, naming the database and both numbers ────────────────

test('schema_version above the manifest refuses, naming the database and both numbers', async (t) => {
  const f = fixture(t);
  const db = buildCtmLedger(path.join(f.dataDir, 'task-manager.db'), { schemaVersion: 62 });
  db.close();

  const result = await runMigrate({
    from: f.srcRoot,
    home: f.toHome,
    manifests: manifestFor('task-manager.db', { schemaVersion: { table: 'settings', key: 'schema_version', value: 61 } }),
    log: () => {},
  });

  assert.equal(result.exitCode, 1, 'a newer source is a refusal');
  assert.equal(result.error, undefined, 'a refusal is never reported as an internal error');
  assert.equal(fs.existsSync(f.targetRoot), false, 'a refused run writes nothing under --home');
  const refusal = result.refusals.find((line) => line.includes('task-manager.db'));
  assert.ok(refusal, `the database is named: ${JSON.stringify(result.refusals)}`);
  assert.match(refusal, /62/);
  assert.match(refusal, /61/);
  assert.match(refusal, /schema_version/);
  assert.equal(result.census.ok, false, 'the census reports the refusal it found');
});

test('the manifest\'s own value passes, and so does an OLDER source (what the engine exists for)', async (t) => {
  for (const schemaVersion of [61, 60]) {
    const f = fixture(t, `migrate-schema-ok-${schemaVersion}-`);
    const db = buildCtmLedger(path.join(f.dataDir, 'task-manager.db'), { schemaVersion });
    db.close();
    const result = await runMigrate({
      from: f.srcRoot,
      home: f.toHome,
      manifests: manifestFor('task-manager.db', { schemaVersion: { table: 'settings', key: 'schema_version', value: 61 } }),
      log: () => {},
    });
    assert.equal(result.exitCode, 0, `schema_version ${schemaVersion} must pass: ${JSON.stringify(result.refusals)}`);
    assert.equal(fs.existsSync(path.join(f.targetRoot, 'data', 'task-manager.db')), true);
  }
});

test('a user_version above the manifest refuses too (the brain\'s own marker)', async (t) => {
  const f = fixture(t, 'migrate-schema-uv-');
  const file = path.join(f.dataDir, 'memda-brain.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 111; CREATE TABLE turns (id INTEGER PRIMARY KEY, note TEXT);');
  db.prepare('INSERT INTO turns (note) VALUES (?)').run('a memory');
  db.close();

  const result = await runMigrate({
    from: f.srcRoot,
    home: f.toHome,
    manifests: {
      columns: {
        schema: 1,
        generatedFrom: { 'memda-brain.db': { userVersion: 110, schemaVersion: null, tables: 1 } },
        dbs: { 'memda-brain.db': { tables: { turns: { id: 'plain', note: 'semantic' } } } },
      },
      files: COMMITTED_FILES,
    },
    log: () => {},
  });
  assert.equal(result.exitCode, 1, JSON.stringify(result.refusals));
  const refusal = result.refusals.find((line) => line.includes('memda-brain.db'));
  assert.match(refusal, /user_version is 111/);
  assert.match(refusal, /generated from 110/);
});

test('the committed manifest carries both markers for every database it names', () => {
  const generated = COMMITTED_COLUMNS.generatedFrom;
  assert.ok(generated && typeof generated === 'object', 'generatedFrom is present');
  for (const [file, entry] of Object.entries(generated)) {
    assert.equal(typeof entry.userVersion, 'number', `${file} records user_version`);
    assert.ok('schemaVersion' in entry, `${file} records schemaVersion (null when the database has none)`);
    if (entry.schemaVersion !== null) {
      assert.deepEqual(Object.keys(entry.schemaVersion).sort(), ['key', 'table', 'value']);
      assert.equal(typeof entry.schemaVersion.value, 'number');
    }
  }
  // CTM keeps its ladder version in settings.schema_version, so the generator must have found one.
  assert.equal(COMMITTED_COLUMNS.generatedFrom['task-manager.db'].schemaVersion.table, 'settings');
  assert.equal(COMMITTED_COLUMNS.generatedFrom['task-manager.db'].schemaVersion.key, 'schema_version');
  // The brain's real marker is the header integer, so it records no settings cell.
  assert.equal(COMMITTED_COLUMNS.generatedFrom['memda-brain.db'].schemaVersion, null);
  assert.ok(COMMITTED_COLUMNS.generatedFrom['memda-brain.db'].userVersion > 0);
});

test('censusDataDir reports the ahead database per database, and never leaks a cell value', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-schema-census-')));
  try {
    assert.equal(path.dirname(dir), os.tmpdir());
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    buildCtmLedger(path.join(dataDir, 'task-manager.db'), { schemaVersion: 99 }).close();

    const census = censusDataDir({
      dataDir,
      classes: manifestFor('task-manager.db', { schemaVersion: { table: 'settings', key: 'schema_version', value: 61 } }).columns,
    });
    assert.equal(census.ok, false);
    const entry = census.dbs.find((item) => item.dbFile === 'task-manager.db');
    assert.equal(entry.schema.ahead.length, 1);
    assert.match(entry.schema.ahead[0], /is 99/);
    assert.equal(JSON.stringify(census).includes('99'), true, 'the number is the report');
    assert.equal(JSON.stringify(census).includes('a turn'), false, 'no cell value is ever returned');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── an unreadable input is a NAMED refusal (exit 1), never an internal error (exit 3) ────────────

test('a 4 KB garbage core.db refuses with exit 1 and its path', async (t) => {
  const f = fixture(t, 'migrate-notadb-core-');
  const garbage = write(path.join(f.dataDir, 'core.db'), Buffer.alloc(4096, 0x41));

  const result = await runMigrate({
    from: f.srcRoot,
    home: f.toHome,
    manifests: {
      columns: { schema: 1, generatedFrom: { 'core.db': { userVersion: 0, schemaVersion: null, tables: 0 } }, dbs: { 'core.db': { tables: {} } } },
      files: COMMITTED_FILES,
    },
    log: () => {},
  });

  assert.equal(result.exitCode, 1, `exit 1, not ${result.exitCode}: ${JSON.stringify(result.refusals)}`);
  assert.notEqual(result.exitCode, 3);
  assert.equal(result.error, undefined, 'no stack, no internal error block');
  const refusal = result.refusals.join('\n');
  assert.ok(refusal.includes(garbage), `the refusal names the file: ${refusal}`);
  assert.match(refusal, /not a database/);
  assert.equal(fs.existsSync(f.targetRoot), false, 'nothing was written under --home');
});

test('a nested *.db with the SQLite magic but a corrupt body refuses with exit 1 and its path', async (t) => {
  const f = fixture(t, 'migrate-notadb-nested-');
  const corrupt = write(
    path.join(f.srcRoot, 'live-data', 'notes.db'),
    Buffer.concat([Buffer.from('SQLite format 3\u0000', 'latin1'), Buffer.alloc(4080, 0x42)]),
  );

  const result = await runMigrate({
    from: f.srcRoot,
    home: f.toHome,
    manifests: {
      columns: { schema: 1, generatedFrom: {}, dbs: {} },
      files: COMMITTED_FILES,
    },
    log: () => {},
  });

  assert.equal(result.exitCode, 1, `exit 1, not ${result.exitCode}: ${JSON.stringify(result.refusals)}`);
  assert.equal(result.error, undefined, 'no stack, no internal error block');
  const refusal = result.refusals.join('\n');
  assert.ok(refusal.includes(corrupt), `the refusal names the file: ${refusal}`);
  assert.match(refusal, /not a database/);
});

test('an unreadable nested membership in the ARCHIVE class is carried as bytes, never a refusal', async (t) => {
  // An archive member may not be a database at all (`*.db.old`), and the byte copy is what
  // makes an archive faithful; nothing in the new install reads it.
  const f = fixture(t, 'migrate-notadb-archive-');
  const archived = write(
    path.join(f.dataDir, 'backups', 'task-manager.db.old'),
    Buffer.concat([Buffer.from('SQLite format 3\u0000', 'latin1'), Buffer.alloc(4080, 0x42)]),
  );

  const result = await runMigrate({
    from: f.srcRoot,
    home: f.toHome,
    manifests: { columns: { schema: 1, generatedFrom: {}, dbs: {} }, files: COMMITTED_FILES },
    log: () => {},
  });

  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.deepEqual(fs.readFileSync(path.join(f.targetRoot, 'legacy-archive', 'data', 'backups', 'task-manager.db.old')), fs.readFileSync(archived));
  const manifest = JSON.parse(fs.readFileSync(path.join(f.targetRoot, 'migrate', 'files-manifest.json'), 'utf8'));
  const entry = manifest.entries.find((item) => item.rel.endsWith('task-manager.db.old'));
  assert.equal(entry.action, 'archive');
});
