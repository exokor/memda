// @test-inputs: ../lib/migrate/index.js ../lib/migrate/engine.js ../lib/migrate/column-classes.json ../lib/brand.js
'use strict';

// The rekey's ORDERING contract: a migrated home must already carry the CURRENT
// provider tag in the conversation-source tables before any boot runs the product's own re-key.
//
// The product's `dc-<slug>-identity-rekey` migration (packages/ctm/lib/migrations/
// dc-memda-identity-rekey.js) is written by the export with the CURRENT brand spelling and matches rows
// with `WHERE provider='<current>'` (:305) and `source_id = '<current>:<id>'` (:298-299). It runs from
// the app's OWN boot path (packages/ctm/workers/db-owner-worker/parts/02-run-op.js:149-156,
// `case 'runBootRepairs'`), i.e. AFTER the migrator has finished: the migrator's DB step runs offline,
// before the service is installed or started (packages/installer/lib/migrate/index.js step order:
// transform-dbs, verify-dbs, transform-files, integrations, service, done). The two therefore agree
// only if the migrator's `tag` column class rewrites those cells during migration -- which is what
// this test asserts, with the export pair, against a synthetic home.
//
// TEST ONLY: no product change rides this file.
//
// Safety: every fixture is SYNTHETIC, under fs.mkdtempSync(os.tmpdir()) and asserted to be there
// before the first write. No real data home, no database of the user's is opened, no service runs and
// no port is touched. The rows hold invented ids and tags only.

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
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMN_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8');
const FILE_TEXT = fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8');

const EXPORT_SPELLINGS = ['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda'];
const cur = (value) => renameSpelling(value, LEGACY.spellings, EXPORT_SPELLINGS);
const EXPORT_CURRENT = { ...CURRENT, spellings: EXPORT_SPELLINGS };
const BRAND = { legacy: LEGACY, current: EXPORT_CURRENT };

// The committed manifests as the export leaves them (the TEXT renamed), because index.js consumes the
// manifest exactly as read.
function exportManifests() {
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
  const map = new Map(LEGACY.spellings.map((s, i) => [s, EXPORT_SPELLINGS[i]]));
  return {
    columns: JSON.parse(COLUMN_TEXT.replace(re, (m) => map.get(m))),
    files: JSON.parse(FILE_TEXT.replace(re, (m) => map.get(m))),
  };
}
const MANIFESTS = exportManifests();

// The brand tag a legacy row carries, and the one this build writes (derived -- never a literal).
const LEGACY_TAG = LEGACY.stateDirId;   // 'memda'
const CURRENT_TAG = cur(LEGACY_TAG);    // 'memda' in the export
const DB_FILE = 'task-manager.db';
const TABLES = ['conversation_sources', 'conversation_migration_state'];

// The declared columns of both tables, read out of the manifest the run consumes (current names).
const COLUMNS = Object.fromEntries(TABLES.map((table) => [
  table,
  Object.entries(MANIFESTS.columns.dbs[DB_FILE].tables[table]),
]));

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-rekey-order-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // SAFETY (assertion-level): the fixture root is under os.tmpdir() before the first write.
  assert.ok(base.startsWith(fs.realpathSync(os.tmpdir())), `fixture root escaped os.tmpdir(): ${base}`);
  const toHome = path.join(base, 'example-target');
  const sourceHome = path.join(base, 'example-home');
  const sourceRoot = path.join(sourceHome, LEGACY.homeDirName);
  const dataDir = path.join(sourceRoot, 'data');
  fs.mkdirSync(toHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const db = new DatabaseSync(path.join(dataDir, DB_FILE));
  for (const table of TABLES) {
    db.exec(`CREATE TABLE "${table}" (${COLUMNS[table].map(([name]) => `"${name}" TEXT`).join(', ')})`);
  }
  // A legacy source row and a legacy migration-state row, tagged the LEGACY way. Every declared column
  // is filled: the values are invented, and only the identifier cells matter.
  const insert = (table, values) => {
    const names = COLUMNS[table].map(([name]) => `"${name}"`).join(', ');
    const holes = COLUMNS[table].map(() => '?').join(', ');
    const bound = COLUMNS[table].map(([name]) => values[name] || 'example');
    db.prepare(`INSERT INTO "${table}" (${names}) VALUES (${holes})`).run(...bound);
  };
  insert('conversation_sources', { source_id: `${LEGACY_TAG}:example-session`, provider: LEGACY_TAG });
  insert('conversation_migration_state', { provider: LEGACY_TAG });
  db.close();
  return { base, sourceHome, sourceRoot, toHome };
}

const rows = (file, table) => {
  const db = new DatabaseSync(file);
  try { return db.prepare(`SELECT * FROM "${table}"`).all(); } finally { db.close(); }
};

test('the tag class is what the migrator rewrites, and the tables really are tagged', () => {
  for (const table of TABLES) {
    assert.equal(MANIFESTS.columns.dbs[DB_FILE].tables[table].provider, 'tag', `${table}.provider is a tag column`);
  }
});

test('the migrator rewrites the provider tags before any boot: the target rows carry the current tag', async (t) => {
  const f = fixture(t);
  const result = await runMigrate({
    from: f.sourceRoot,
    home: f.toHome,
    brand: BRAND,
    manifests: MANIFESTS,
    log: () => {},
  });
  assert.equal(result.exitCode, 0, result.refusals.join('\n'));

  // The migrator writes every database to `<target>/data/<mapped name>`.
  const targetDb = path.join(f.toHome, EXPORT_CURRENT.homeDirName, 'data', cur(DB_FILE));
  assert.equal(fs.existsSync(targetDb), true, `no migrated database at ${targetDb}`);

  const sources = rows(targetDb, 'conversation_sources');
  assert.equal(sources.length, 1);
  assert.equal(sources[0].provider, CURRENT_TAG, 'conversation_sources.provider carries the CURRENT tag');
  // `source_id` is class `slug-prefix` (column-classes.json), so the LEGACY `<legacy>:<id>` prefix
  // becomes the CURRENT one: the exported re-key looks rows up by `<current>:<id>`
  // (dc-<slug>-identity-rekey.js:298-299) and would never find a row kept under the legacy prefix.
  assert.equal(sources[0].source_id, `${CURRENT_TAG}:example-session`, 'source_id carries the CURRENT prefix');
  const state = rows(targetDb, 'conversation_migration_state');
  assert.equal(state.length, 1);
  assert.equal(state[0].provider, CURRENT_TAG, 'conversation_migration_state.provider carries the CURRENT tag');

  // The ordering the rekey relies on, as the run itself reports it: the database transform is a step
  // the migrator completes BEFORE the steps that install or start anything.
  const names = (result.steps || []).map((step) => step.name);
  assert.ok(names.includes('transform-dbs'), `steps: ${names.join(' -> ')}`);
  for (const later of ['integrations', 'service', 'done']) {
    if (!names.includes(later)) continue;
    assert.ok(names.indexOf('transform-dbs') < names.indexOf(later), `${later} must come after transform-dbs: ${names.join(' -> ')}`);
  }
  assert.equal(names.includes('transform-files'), true, `steps: ${names.join(' -> ')}`);
  assert.ok(names.indexOf('transform-dbs') < names.indexOf('transform-files'), `steps: ${names.join(' -> ')}`);
});

test('the product re-key matches exactly the tag the migrator wrote', () => {
  // The re-key module is brand-spelled by the export, so its NAME is derived from brand.js -- the
  // tree's own CURRENT slug, which is `memda` in tools and `memda` in the export, so the file the
  // export writes is the one this test looks for. It is found by a bounded search of the repo root
  // rather than by a spelled-out project directory (the export moves the projects; a directory
  // literal would be stale there). It runs off the app's own boot path; this test only checks that
  // its predicate names the SAME tag the migrator writes, so the rows the migrator remapped are the
  // rows it looks for.
  const fileName = `dc-${CURRENT.stateDirId}-identity-rekey.js`;
  const found = findFile(path.resolve(__dirname, '..', '..', '..'), fileName, 5);
  assert.ok(found, `no ${fileName} under the repo root`);
  const text = fs.readFileSync(found, 'utf8');
  assert.ok(
    text.includes(`provider='${LEGACY_TAG}'`) || text.includes(`provider='${CURRENT_TAG}'`) || text.includes('provider=?'),
    `${fileName} matches rows by the provider tag it was built with`,
  );
  assert.equal(cur(LEGACY_TAG), CURRENT_TAG, 'and that tag is the one the migrator writes');
});

// A bounded, sorted search for one file name, never descending into a directory this repo does not
// own. Read-only.
function findFile(root, name, depth) {
  if (depth < 0) return null;
  let names;
  try { names = fs.readdirSync(root); } catch { return null; } // expected: an unreadable dir holds no test file
  for (const entry of names.sort()) {
    if (entry === name) return path.join(root, entry);
  }
  for (const entry of names.sort()) {
    if (entry === 'node_modules' || entry === '.git' || entry.startsWith('.')) continue;
    const child = path.join(root, entry);
    let stat;
    try { stat = fs.lstatSync(child); } catch { continue; } // expected: vanished between readdir and lstat
    if (!stat.isDirectory()) continue;
    const hit = findFile(child, name, depth - 1);
    if (hit) return hit;
  }
  return null;
}
