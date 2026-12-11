'use strict';

// Migration 101's additive half. A pre-101 brain gets
// `worker_id`, `facts_json` and `label_version` on `helper_outcomes`, the `idx_helper_outcomes_worker`
// index and the `helper_rules.relabelled_to` watermark, and — the part that matters — the rows it
// already had keep `label_version 1`, so the one-time relabel pass can still tell which rows the
// earlier rule produced and leave the factless ones alone.
//
// Integration tier: the fixture is the real brain (tests/helpers/temp-brain-db.js baseline +
// ensures), which is why the pre-101 state is produced by DOWNGRADING a clone rather than by
// replaying a frozen ladder — a ladder replay would prove the migration body, not the upgrade path
// a live brain actually walks. Never touches ~/.memda/data, never a port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const createMigrationsModule = require('../brain/migrations.js');
const { ensureHelperRulesSchemaV2, RELABELLED_TO_KEY } = require('../brain/helper-rules-schema');
// The canonical ladder top, read from packages/shared/release-schema.json through its adapter. Migration 101
// keeps its OWN number below (this file is about 101); only the CURRENT-tail pin reads canonically.
const { releaseSchemaContract } = require('@memda/shared/release-contract');

// Mirrors tests/brain-migrations-module.test.js: the ladder needs these seven collaborators
// injected; none of them matter for migration 101's DDL.
function noop() {}
function makeDeps(overrides = {}) {
  return {
    backfillChatMessageParents: noop,
    backfillDefaultBenchmarkProvidersForDb: noop,
    backfillOllamaCodingModelCapabilitiesForDb: noop,
    detectRuleHostHygiene: () => null,
    pruneUnsupportedCloudModelRegistryRowsForDb: noop,
    sweepModelRegistryAnomalies: noop,
    ensureMemorySourceUniqueIndex: noop,
    ...overrides,
  };
}
const mod = createMigrationsModule(makeDeps());

const V2_COLUMNS = ['worker_id', 'facts_json', 'label_version'];

function columnNames(d, table) {
  return d.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function schemaDump(d) {
  return d.prepare('SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name').all()
    .map((row) => ({ ...row, sql: String(row.sql).replace(/\s+/g, ' ').trim() }));
}

function tableExists(d, name) {
  return Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * A pre-101 brain: the fixture clone with migration 101's three effects undone by hand — the
 * columns, the index and the watermark — so `MIGRATIONS[101]` has something real to upgrade.
 */
function downgradeToV100(d) {
  d.exec('DROP INDEX IF EXISTS idx_helper_outcomes_worker');
  for (const column of V2_COLUMNS) d.exec(`ALTER TABLE helper_outcomes DROP COLUMN ${column}`);
  d.prepare('DELETE FROM kv_store WHERE key = ?').run(RELABELLED_TO_KEY);
  d.pragma('user_version = 100');
}

test('a v100 brain upgrades to 101 — the three columns, the index and the watermark', () => {
  const dir = tmpDir('memda-mig101-');
  try {
    cloneDb(dir);
    const d = dbHandle();
    assert.equal(d.pragma('user_version', { simple: true }), mod.SCHEMA_VERSION, 'the fixture starts at the ladder tail');

    downgradeToV100(d);
    assert.equal(d.pragma('user_version', { simple: true }), 100);
    assert.deepEqual(columnNames(d, 'helper_outcomes').filter((name) => V2_COLUMNS.includes(name)), [],
      'the v100 shape must not carry the v2 columns');
    assert.equal(tableExists(d, 'helper_outcomes'), true);

    // A legacy row, written the way the v100 schema allows: no facts, no version stamp.
    d.prepare(`
      INSERT INTO helper_outcomes (id, cell_key, kind, seq, decision, report_rows, created_at)
      VALUES ('legacy-1', 'explore|default|claude', 'explore', 1, 'fallback', 0, datetime('now'))
    `).run();

    assert.equal(typeof mod.MIGRATIONS[101], 'function', 'migration 101 must exist');
    assert.equal(Math.max(...Object.keys(mod.MIGRATIONS).map(Number)), mod.SCHEMA_VERSION,
      'the ladder tail must be SCHEMA_VERSION');
    assert.equal(mod.SCHEMA_VERSION, releaseSchemaContract().targets.memda);

    assert.doesNotThrow(() => mod.MIGRATIONS[101](d));
    d.pragma('user_version = 101');

    const columns = columnNames(d, 'helper_outcomes');
    for (const column of V2_COLUMNS) {
      assert.ok(columns.includes(column), `${column} must exist after migration 101`);
    }
    assert.ok(
      d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_helper_outcomes_worker'").get(),
      'idx_helper_outcomes_worker must exist after migration 101',
    );
    assert.equal(d.prepare('SELECT value FROM kv_store WHERE key = ?').get(RELABELLED_TO_KEY)?.value, '1');

    // The pre-existing row is untouched and reads as the legacy version — this is what lets the
    // relabel pass tell "produced by the old rule" from "produced by this one".
    const legacy = d.prepare('SELECT * FROM helper_outcomes WHERE id = ?').get('legacy-1');
    assert.equal(legacy.label_version, 1);
    assert.equal(legacy.decision, 'fallback');
    assert.equal(legacy.worker_id, null);
    assert.equal(legacy.facts_json, null);

    // Re-run safety: the invariant-repair rewind replays the tail step.
    const afterFirst = schemaDump(d);
    assert.doesNotThrow(() => mod.MIGRATIONS[101](d), 'a second run must not throw');
    assert.deepEqual(schemaDump(d), afterFirst, 'the schema must be byte-identical after a re-run');
  } finally {
    closeBrain();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureHelperRulesSchemaV2 is idempotent — a second run changes nothing', () => {
  const dir = tmpDir('memda-mig101-ensure-');
  try {
    cloneDb(dir);
    const d = dbHandle();
    const before = schemaDump(d);
    d.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run('9', RELABELLED_TO_KEY);

    ensureHelperRulesSchemaV2(d);
    ensureHelperRulesSchemaV2(d);

    assert.deepEqual(schemaDump(d), before, 'the schema must not move on a re-run');
    assert.equal(d.prepare('SELECT value FROM kv_store WHERE key = ?').get(RELABELLED_TO_KEY).value, '9',
      'the watermark seed never overwrites a value the pass already wrote');
  } finally {
    closeBrain();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the fresh-install path (baseline + ensures) carries the v2 shape', () => {
  const dir = tmpDir('memda-mig101-fresh-');
  try {
    cloneDb(dir);
    const d = dbHandle();
    const columns = columnNames(d, 'helper_outcomes');
    for (const column of V2_COLUMNS) {
      assert.ok(columns.includes(column), `${column} must exist on a fresh install`);
    }
    assert.ok(
      d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_helper_outcomes_worker'").get(),
      'idx_helper_outcomes_worker must exist on a fresh install',
    );
    assert.equal(d.prepare('SELECT value FROM kv_store WHERE key = ?').get(RELABELLED_TO_KEY)?.value, '1');
    assert.equal(d.pragma('user_version', { simple: true }), mod.SCHEMA_VERSION);
    assert.equal(d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'helper_outcomes'").get()?.name, 'helper_outcomes');
  } finally {
    closeBrain();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The brain module is a singleton: every case here holds exactly one open handle at a time and
// closes it before the next clone.
let brainModule;
function loadBrain() {
  if (!brainModule) brainModule = require('../brain');
  return brainModule;
}
function dbHandle() {
  return loadBrain().getDb();
}
function closeBrain() {
  try { loadBrain().closeDb(true); } catch { /* expected: best-effort teardown */ }
}

// A raw handle proves the columns the MIGRATION adds, independent of the module's own ensures —
// this is the check that would fail if migration 101 were dropped while the ensures entry stayed.
test('a raw handle with only migration 100 applied has no v2 columns until 101 runs', () => {
  const dir = tmpDir('memda-mig101-raw-');
  const d = new Database(path.join(dir, 'brain.db'));
  try {
    d.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
    mod.MIGRATIONS[100](d);
    assert.deepEqual(columnNames(d, 'helper_outcomes').filter((name) => V2_COLUMNS.includes(name)), []);
    mod.MIGRATIONS[101](d);
    assert.deepEqual(columnNames(d, 'helper_outcomes').filter((name) => V2_COLUMNS.includes(name)),
      ['worker_id', 'facts_json', 'label_version']);
  } finally {
    try { d.close(); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
