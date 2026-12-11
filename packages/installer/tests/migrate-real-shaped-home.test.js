'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The fixture shaped like a real home.
//
//   The census and the file plan report 0 unclassified on the synthetic home, and the residue
//          / runtime tables arrive in the migrated brain with their row counts.
//   A residue table is carried untouched (its rows survive) and its brand/home-path cells are
//          COUNTED and reported; a runtime table is carried and never row-scanned.
//   The plugin-declared home file resolves through the plugin's own `memda.migrate.home`, and
//          the `--legacy-source` fallback classifies it when the source home has not installed the
//          plugin (the uninstalled-plugin case).
//
// Safety: the fixture builder is under `fs.mkdtempSync(os.tmpdir())` and asserts that before its
// first write; no service, real home or network is ever touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { planFiles, ARCHIVE_DIR_NAME } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { censusDataDir } = require('../lib/migrate/census');
const { migrateDb } = require('../lib/migrate/engine');
const { verifyDb } = require('../lib/migrate/verify');
const { mergePluginRows } = require('../lib/migrate/plugin-classes');
const { LEGACY, CURRENT } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const COLUMNS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
const FILES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));
const BRAND = { legacy: LEGACY, current: CURRENT };

function fileClasses(f, { legacySource } = {}) {
  const merged = mergePluginRows({ columns: COLUMNS, files: FILES }, f.srcRoot, { legacySource });
  assert.deepEqual(merged.refusals, [], 'the fixture declares no invalid plugin row');
  return merged.files;
}

test('the file plan reports 0 unclassified and archives the residue names', (t) => {
  const f = buildRealShapedHome();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.equal(path.dirname(f.base), os.tmpdir(), 'the fixture root is under os.tmpdir()');

  const maps = createMaps({ fromHome: f.fromHome, toHome: f.toHome });
  const plan = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: fileClasses(f), maps });

  assert.deepEqual(plan.unclassified, [], `unexpected unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.equal(plan.ok, true);

  const byName = new Map(plan.entries.map((entry) => [entry.name, entry]));
  // The plugin-declared home file resolved through the plugin's own declaration.
  assert.equal(byName.get(f.declaredHomeFile).action, 'copy');
  // Machine/owner-shaped names resolved through a generic pattern.
  for (const [name, action] of [
    ['ctm-devtunnel-example', 'copy'],
    ['example-launch.sh', 'archive'],
    ['example-launch.sh.bak-20260101', 'archive'],
    ['ctm-owner-config-proof.abc123', 'skip'],
    ['.fl12345', 'skip'],
    ['example.keychain-db', 'skip'],
    ['diag-dump', 'archive'],
    ['diag-dump3', 'archive'],
    ['recovery.log.1', 'skip'],
  ]) {
    assert.equal(byName.get(name).action, action, `${name} should be ${action}`);
  }
  // An archived name lands under legacy-archive/, never in the new install's read paths.
  const archived = [...byName.values()].filter((entry) => entry.action === 'archive');
  assert.ok(archived.length > 0);
  for (const entry of archived) {
    assert.ok(entry.dst.startsWith(path.join(plan.dstRoot, ARCHIVE_DIR_NAME) + path.sep), `${entry.name} -> ${entry.dst}`);
  }
});

test('the census reports 0 unclassified and counts the runtime and residue tables', (t) => {
  const f = buildRealShapedHome();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.equal(path.dirname(f.base), os.tmpdir());

  const census = censusDataDir({ dataDir: f.dataDir, classes: COLUMNS, brand: BRAND, brain: { path: f.brainPath } });
  assert.equal(census.ok, true, `census refused: ${JSON.stringify(census.dbs.map((d) => ({ db: d.dbFile, unclassified: d.unclassified, uncovered: d.uncovered })))}`);
  const brain = census.dbs.find((d) => d.dbFile === path.basename(f.brainPath));
  assert.ok(brain, 'the brain is censused');
  assert.deepEqual(brain.unclassified, []);
  assert.deepEqual(brain.uncovered, []);
  // The runtime family is reported, never row-scanned; the glob covers the shadow tables too.
  assert.ok(brain.runtime.includes('embedding_vec_example'));
  assert.ok(brain.runtime.includes('embedding_cas_vec_example'));
  assert.ok(brain.runtime.includes('embedding_vec_example_data'));
  // A residue table is present and reported (a virtual one has no scannable cells of its own).
  const residueTables = brain.residue.map((entry) => entry.table);
  assert.ok(residueTables.includes('coding_checkpoints'));
  assert.ok(residueTables.includes('slack_pull_progress'));
  assert.ok(residueTables.includes('memories_fts'));
  assert.equal(brain.residue.find((entry) => entry.table === 'memories_fts').columns, null, 'a virtual table has no scannable rows');
  const checkpoints = brain.residue.find((entry) => entry.table === 'coding_checkpoints');
  assert.ok(Array.isArray(checkpoints.columns) && checkpoints.columns.length > 0, 'a residue table\'s cells are counted');
  // The residue COLUMN is reported, not refused, and carries no brand cell here.
  const residueColumn = brain.columns.find((c) => c.table === 'brain_metadata' && c.column === 'updated_at');
  assert.equal(residueColumn.class, 'residue');
  assert.equal(residueColumn.brandCells, 0);
});

test('the migrated brain carries the residue and runtime tables with their row counts', (t) => {
  const f = buildRealShapedHome();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.equal(path.dirname(f.base), os.tmpdir());

  const maps = createMaps({ fromHome: f.fromHome, toHome: f.toHome });
  const dstPath = path.join(f.base, 'target', 'memda-brain.db');
  const result = migrateDb({ srcPath: f.brainPath, dstPath, dbFile: path.basename(f.brainPath), classes: COLUMNS, maps });

  // The classified tables migrated with their rows.
  assert.equal(result.tables.memories.rows, f.brainTables.classified.memories);
  // The residue tables arrive with their row counts (carried by VACUUM INTO, never written).
  assert.deepEqual(result.residue.sort(), ['coding_checkpoints', 'memories_fts', 'memories_fts_config',
    'memories_fts_content', 'memories_fts_data', 'memories_fts_docsize', 'memories_fts_idx',
    'slack_pull_progress'].sort());
  assert.equal(result.tables.coding_checkpoints.rows, 2);
  assert.equal(result.tables.slack_pull_progress.rows, 1);
  assert.ok(result.runtime.includes('embedding_vec_example'));
  assert.ok(result.runtime.includes('embedding_cas_vec_example'));

  // The independent verifier accepts the migrated brain: residue columns are carried, not rewritten,
  // and the runtime/residue objects are never compared.
  const verified = verifyDb({
    srcPath: f.brainPath, dstPath, dbFile: path.basename(f.brainPath), classes: COLUMNS,
    brand: BRAND, fromHome: f.fromHome, toHome: f.toHome,
  });
  assert.equal(verified.ok, true, `verify mismatches: ${JSON.stringify(verified.mismatches)}`);
  // The residue tables are reported and NOT compared (a residue object is carried, never rewritten).
  assert.ok(verified.residue.includes('coding_checkpoints'));
  assert.ok(verified.residue.includes('slack_pull_progress'));
  assert.equal(Object.prototype.hasOwnProperty.call(verified.tables, 'coding_checkpoints'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(verified.tables, 'memories_fts'), false);
});

test('an uninstalled plugin falls back to the legacy checkout\'s own declaration', (t) => {
  const f = buildRealShapedHome({ declareInSourceHome: false });
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.equal(path.dirname(f.base), os.tmpdir());

  const maps = createMaps({ fromHome: f.fromHome, toHome: f.toHome });

  // Without --legacy-source the home declares nothing, so the key file is unclassified (the case the
  // fallback exists for).
  const without = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: fileClasses(f), maps });
  assert.equal(without.ok, false);
  assert.ok(without.unclassified.some((entry) => entry.name === f.declaredHomeFile));

  // With it, the legacy checkout's plugin declaration classifies the file.
  const withFallback = planFiles({ fromHome: f.fromHome, toHome: f.toHome, classes: fileClasses(f, { legacySource: f.legacySource }), maps });
  assert.deepEqual(withFallback.unclassified, []);
  assert.equal(withFallback.ok, true);
  assert.equal(withFallback.entries.find((entry) => entry.name === f.declaredHomeFile).action, 'copy');
});
