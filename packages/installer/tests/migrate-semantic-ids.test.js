// @test-inputs: ../lib/migrate/index.js ../lib/migrate/engine.js ../lib/migrate/maps.js ../lib/migrate/verify.js ../lib/migrate/column-classes.json ../lib/brand.js
'use strict';

// Two brand-spelled IDENTIFIERS that used to sit in cells the migrator copied verbatim (`semantic`),
// so a migrated home kept a legacy spelling the exported build never asks for:
//
//   1. the conversation-source id `<slug>:<sessionId>` (conversation_sources.source_id and every
//      table that references it). The product builds it with the brand slug spelled in
//      (packages/ctm/lib/conversation-commit-kernel/parts/01-functions.js:16,
//      lib/memda-history-migrator-v2.js:140, lib/memda-history-cutover-v2.js:795) and the exported
//      identity re-key looks rows up with ITS OWN literal (`dc-<slug>-identity-rekey.js:298-299`), so
//      a verbatim copy is a row the re-key never finds. Class: `slug-prefix`.
//   2. the brand's synthetic project-entry label `__<slug>__` (`sessions.project_entry`, and the
//      `projectEntry` leaf of the discovery cursor's JSON in `settings.value`). The reader's constant
//      is brand-spelled (packages/ctm/lib/memda-transcript.js:12) and is RENAMED by the
//      export, so a legacy label files the session under a project the new build never asks for.
//      Class: `slug-label` (exact match only).
//
// Both are tested with the EXPORT brand pair: in the identity layout LEGACY == CURRENT, so every map is
// the identity and the export is the only pair that makes the rule visible.
//
// TEST ONLY for the maps: the product change rides packages/installer/lib/migrate/{maps,engine,verify}.js and
// the generated packages/installer/lib/migrate/column-classes.json.
//
// Safety: every fixture is SYNTHETIC, under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home, no database of the user's is opened, no service runs and
// no port is touched. The rows hold invented ids only.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { runMigrate } = require('../lib/migrate');
const { formatSemanticIds } = require('../lib/migrate/engine');
const { makeSlugPrefixMap, makeSlugLabelMap } = require('../lib/migrate/maps');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMN_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8');

const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

// The committed manifest as the export leaves it (its TEXT renamed), which is what index.js reads.
function exportColumns() {
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
  const map = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_SPELLINGS[i]]));
  return { columns: JSON.parse(COLUMN_TEXT.replace(re, (m) => map.get(m))) };
}
const MANIFEST = exportColumns();

// Derived, never literals: the legacy slug and label as the OLD build spelled them, and this build's
// spellings of both (the export's rename).
const LEGACY_SLUG = LEGACY.stateDirId;                 // 'memda'
const CURRENT_SLUG = cur(LEGACY_SLUG);                 // 'memda' in the export
const LEGACY_LABEL = LEGACY.projectEntryLabel;         // '__memda__'
const CURRENT_LABEL = cur(LEGACY_LABEL);               // '__memda__' in the export

// Every column that stores or references the conversation-source id, by database file.
const SOURCE_ID_COLUMNS = {
  'task-manager.db': [
    'conversation_sources',
    'conversation_source_members',
    'conversation_source_manifest',
    'conversation_source_debt',
    'conversation_projection_staging',
    'conversation_session_cutover_v2',
    'conversation_session_generation_v2',
    'conversation_ingest_cursor_v2',
    'conversation_import_source_stats',
    'transcript_byte_backfill_ranges',
  ],
};

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-semantic-ids-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): the fixture root is under os.tmpdir() before the first write.
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const toHome = path.join(base, 'example-target');
  const sourceHome = path.join(base, 'example-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  return { base, sourceHome, sourceRoot, dataDir, toHome };
}

// One table, created from the manifest's OWN column list (so the plan never refuses an unclassified
// column), filled with invented values; only the cells named in `values` differ. `pk` declares the
// real install's PRIMARY KEY where the migrator's own writes need one (the brand marker's
// `ON CONFLICT(key)` on `settings`).
function makeTable(db, file, table, values, extraRows, pk) {
  const columns = Object.entries(MANIFEST.columns.dbs[file].tables[table]);
  const ddl = columns.map(([name]) => `"${name}" TEXT${name === pk ? ' PRIMARY KEY' : ''}`).join(', ');
  db.exec(`CREATE TABLE "${table}" (${ddl})`);
  const names = columns.map(([name]) => `"${name}"`).join(', ');
  const holes = columns.map(() => '?').join(', ');
  const insert = db.prepare(`INSERT INTO "${table}" (${names}) VALUES (${holes})`);
  const pick = (row, name) => (row && row[name] !== undefined ? row[name] : (values[name] === undefined ? 'example' : values[name]));
  for (const row of extraRows || [null]) insert.run(...columns.map(([name]) => pick(row, name)));
  return columns.map(([name]) => name);
}

const rows = (file, table) => {
  const db = new DatabaseSync(file);
  try { return db.prepare(`SELECT * FROM "${table}"`).all(); } finally { db.close(); }
};

// A source home holding every source_id column, a `sessions` row and a `settings` row.
function seedHome(f) {
  const taskDb = new DatabaseSync(path.join(f.dataDir, 'task-manager.db'));
  for (const table of SOURCE_ID_COLUMNS['task-manager.db']) {
    makeTable(taskDb, 'task-manager.db', table, { source_id: `${LEGACY_SLUG}:example-session` });
  }
  makeTable(taskDb, 'task-manager.db', 'settings', {}, [
    { key: 'conversation_discovery_cursor', value: JSON.stringify({ projectEntry: LEGACY_LABEL, afterFile: 'example.jsonl' }) },
    { key: 'example_owner_setting', value: JSON.stringify({ projectEntry: 'example-project', note: 'owner state' }) },
    { key: 'example_plain_setting', value: 'example-value' },
  ], 'key');
  taskDb.close();

  const coreDb = new DatabaseSync(path.join(f.dataDir, 'core.db'));
  makeTable(coreDb, 'core.db', 'sessions', { project_entry: LEGACY_LABEL, title: 'example title' }, [
    null,
    { project_entry: '-example-home-example-ws', title: 'a real title' },
    { project_entry: 'codex', title: 'another real title' },
  ]);
  makeTable(coreDb, 'core.db', 'ctm_session_tombstones', {
    source_ids: JSON.stringify([`${LEGACY_SLUG}:example-session`, `${LEGACY_SLUG}:example-session:turn`]),
  });
  coreDb.close();
}

// A row set that is already current-spelled (and one value that is not brand-spelled at all) must
// come out untouched: the classes rewrite a PREFIX / an exact label, they never fuzz a cell.
function seedCurrentHome(f) {
  const taskDb = new DatabaseSync(path.join(f.dataDir, 'task-manager.db'));
  makeTable(taskDb, 'task-manager.db', 'conversation_sources', { source_id: `${CURRENT_SLUG}:example-session` }, [
    null,
    { source_id: 'codex:example-session' },
    { source_id: '' },
  ]);
  taskDb.close();
}

async function migrate(f) {
  return runMigrate({
    from: f.sourceRoot,
    home: f.toHome,
    brand: BRAND,
    manifests: MANIFEST,
    log: () => {},
  });
}

const targetDb = (f, file) => path.join(f.toHome, EXPORT_CURRENT.homeDirName, 'data', cur(file));

test('the manifest classes the conversation-source id and the project-entry label, for the export build', () => {
  for (const table of SOURCE_ID_COLUMNS['task-manager.db']) {
    assert.equal(MANIFEST.columns.dbs['task-manager.db'].tables[table].source_id, 'slug-prefix', `${table}.source_id`);
  }
  assert.equal(MANIFEST.columns.dbs['core.db'].tables.sessions.project_entry, 'slug-label', 'sessions.project_entry');
  const settings = MANIFEST.columns.dbs['task-manager.db'].tables.settings.value;
  assert.equal(settings.class, 'json', 'settings.value');
  assert.equal(settings.paths['$.projectEntry'], 'slug-label', 'settings.value $.projectEntry');
  assert.equal(settings.rest, 'semantic', 'every other settings leaf stays owner state');
  const tombstones = MANIFEST.columns.dbs['core.db'].tables.ctm_session_tombstones.source_ids;
  assert.equal(tombstones.class, 'json', 'ctm_session_tombstones.source_ids');
  assert.equal(tombstones.paths['$[*]'], 'slug-prefix', 'ctm_session_tombstones.source_ids $[*]');
});

test('the maps are the identity in tools and the export rename in the export pair', () => {
  const identity = { legacy: LEGACY, current: LEGACY };
  const prefixTools = makeSlugPrefixMap(identity.legacy, identity.current);
  const prefixExport = makeSlugPrefixMap(LEGACY, EXPORT_CURRENT);
  const labelTools = makeSlugLabelMap(identity.legacy, identity.current);
  const labelExport = makeSlugLabelMap(LEGACY, EXPORT_CURRENT);

  assert.equal(prefixTools(`${LEGACY_SLUG}:example`), `${LEGACY_SLUG}:example`, 'tools: identity');
  assert.equal(prefixExport(`${LEGACY_SLUG}:example`), `${CURRENT_SLUG}:example`);
  // Only the LEADING prefix: a colon inside the id is the id's own text.
  assert.equal(prefixExport(`${LEGACY_SLUG}:example:turn`), `${CURRENT_SLUG}:example:turn`);
  // A cell that does not start with `<legacy>:` is never fuzzed, and a mid-string match is not a prefix.
  for (const untouched of ['codex:example', `prefix${LEGACY_SLUG}:example`, '', 'example']) {
    assert.equal(prefixExport(untouched), untouched, `prefix: ${JSON.stringify(untouched)}`);
  }

  assert.equal(labelTools(LEGACY_LABEL), LEGACY_LABEL, 'tools: identity');
  assert.equal(labelExport(LEGACY_LABEL), CURRENT_LABEL);
  for (const untouched of ['-example-home-example-ws', 'codex', '', `x${LEGACY_LABEL}`]) {
    assert.equal(labelExport(untouched), untouched, `label: ${JSON.stringify(untouched)}`);
  }
});

test('the run rewrites the conversation-source id prefix in every table that references it', async (t) => {
  const f = fixture(t);
  seedHome(f);
  const result = await migrate(f);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  const file = targetDb(f, 'task-manager.db');
  assert.equal(fs.existsSync(file), true, `no migrated database at ${file}`);
  for (const table of SOURCE_ID_COLUMNS['task-manager.db']) {
    const [row] = rows(file, table);
    assert.equal(row.source_id, `${CURRENT_SLUG}:example-session`, `${table}.source_id`);
  }
  // The tombstone's JSON array of source ids rides the same rule, element by element.
  const [tombstone] = rows(targetDb(f, 'core.db'), 'ctm_session_tombstones');
  assert.deepEqual(JSON.parse(tombstone.source_ids), [`${CURRENT_SLUG}:example-session`, `${CURRENT_SLUG}:example-session:turn`]);
});

test('the run rewrites the project-entry label, in the session row and in the discovery cursor only', async (t) => {
  const f = fixture(t);
  seedHome(f);
  const result = await migrate(f);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  const entries = rows(targetDb(f, 'core.db'), 'sessions').map((row) => row.project_entry).sort();
  assert.deepEqual(entries, ['-example-home-example-ws', 'codex', CURRENT_LABEL].sort(),
    'exactly the brand label is rewritten; a real project entry is copied verbatim');

  const settings = rows(targetDb(f, 'task-manager.db'), 'settings');
  const byKey = Object.fromEntries(settings.map((row) => [row.key, row.value]));
  const cursor = JSON.parse(byKey.conversation_discovery_cursor);
  assert.equal(cursor.projectEntry, CURRENT_LABEL, 'the cursor projectEntry carries this build\'s label');
  assert.equal(cursor.afterFile, 'example.jsonl', 'and every other leaf is owner state, copied verbatim');
  assert.equal(byKey.example_owner_setting, JSON.stringify({ projectEntry: 'example-project', note: 'owner state' }),
    'a settings row whose projectEntry is a real project is byte-identical');
  assert.equal(byKey.example_plain_setting, 'example-value', 'a non-JSON settings value is byte-identical');
});

test('a value that is already current-spelled (or not brand-spelled at all) is copied verbatim', async (t) => {
  const f = fixture(t);
  seedCurrentHome(f);
  const result = await migrate(f);
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));
  const ids = rows(targetDb(f, 'task-manager.db'), 'conversation_sources').map((row) => row.source_id).sort();
  assert.deepEqual(ids, ['', `${CURRENT_SLUG}:example-session`, 'codex:example-session'].sort());
});

test('the count lines report the rows each class rewrote', () => {
  // The formatter reads the per-database plans the run reports; the shape is the engine's own
  // `result.dbs[].plan.classChanges`.
  assert.deepEqual(formatSemanticIds({ dbs: [] }), []);
  assert.deepEqual(formatSemanticIds(null), []);
  assert.deepEqual(
    formatSemanticIds({
      dbs: [
        { plan: { classChanges: { 'slug-prefix': 10, 'slug-label': 1, tag: 4 } } },
        { plan: { classChanges: { 'slug-prefix': 2 } } },
        { plan: {} },
      ],
    }),
    ['  source_id_prefix rows=12', '  project_entry rows=1'],
  );
});
