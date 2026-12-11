'use strict';

// The `-- 97: DROP TABLE...` migration and tests. Migration 97 is the
// chain's final deletion: fifteen tables whose surfaces the redesign replaced are
// dropped, and nothing may read or write them afterwards. The set was later widened
// by one: `task_events` — the task ledger's event child, which nothing wrote —
// is now on the same list, and the tail migration 99
// drops it for every brain that was already at 97/98 (see the suite at the
// bottom of this file). This file proves the drop itself, its idempotence, and — the part that
// actually bites — that a FRESH install never recreates them (the fresh path is
// `baseline + stamp`, i.e. zero migration bodies: packages/shared/db-migration-runner.js
// apply({isFresh:true})), and that the two tables meant to survive really do.
//
// Integration tier (not tests/): the fresh-install case boots the real module via
// `require('../brain.js')`, which tools/classify-test-tier.js counts as
// requires-heavy-module, so tools/tier-placement-lint.js wants it here. The other
// cases are raw better-sqlite3 handles in temp dirs. Never touches ~/.memda/data,
// never a port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const createMigrationsModule = require('../brain/migrations.js');
// The factory STATIC (module.exports.RETIRED_TABLES), not a key of the built instance —
// the same list MIGRATIONS[97] executes.
const { RETIRED_TABLES } = createMigrationsModule;
// The canonical ladder top, read from packages/shared/release-schema.json through its adapter. Migration 97
// keeps its OWN number below (this file is about 97); only the CURRENT-tail pins read canonically.
const { releaseSchemaContract } = require('@memda/shared/release-contract');

// Mirrors tests/brain-migrations-module.test.js: the ladder needs these seven
// collaborators injected; none of them matter for migration 97's DDL.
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

// The drop list, re-typed here on purpose: the point of the assertion is
// that the exported RETIRED_TABLES equals this hand-kept list, so a copy of the export
// would prove nothing.
const DESIGN_DROP_LIST = [
  'tasks',
  'task_runs',
  'task_notifications',
  'briefing_items',
  'agent_actions',
  'domain_confidence',
  'initiative_log',
  'mcp_scan_meta',
  'mcp_tools_cache',
  'recordings',
  'transcripts',
  'transcript_segments',
  'calendar_meetings',
  'speaker_profiles',
  'slack_inbound_events',
  // Appended to the list the ladder executes (was the one table migration 97
  // deliberately kept). Same drop, one version later for brains already at 97/98.
  'task_events',
];

// Note: the agent-benchmark and weekly-eval-loop scheduler jobs still use
// these, so migration 97 must leave them alone.
const SURVIVING_TABLES = ['eval_benchmark_runs', 'model_evaluations'];

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tableNames(d) {
  return d.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
}

function schemaDump(d) {
  return d.prepare('SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name').all()
    .map((row) => ({ ...row, sql: String(row.sql).replace(/\s+/g, ' ').trim() }));
}

/**
 * A v96-shaped database: every table migration 97 drops exists WITH a row (and an
 * index, so "the index goes with the table" is observable), plus the two tables the
 * design keeps. `task_events` is in DESIGN_DROP_LIST, so it is created by
 * the loop below like every other retired table.
 */
function buildV96Db(dir) {
  const d = new Database(path.join(dir, 'brain.db'));
  d.pragma('foreign_keys = ON');
  d.exec('PRAGMA user_version = 96');
  for (const table of DESIGN_DROP_LIST) {
    d.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, payload TEXT)`);
    d.exec(`CREATE INDEX idx_${table}_payload ON ${table}(payload)`);
    d.prepare(`INSERT INTO ${table} (id, payload) VALUES (?, ?)`).run(`${table}-row`, 'kept-no-matter-what');
  }
  for (const table of SURVIVING_TABLES) {
    d.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, payload TEXT)`);
    d.prepare(`INSERT INTO ${table} (id, payload) VALUES (?, ?)`).run(`${table}-row`, 'survivor');
  }
  return d;
}

function withV96Db(fn) {
  const dir = tmpDir('memda-mig97-');
  const d = buildV96Db(dir);
  try {
    return fn(d);
  } finally {
    try { d.close(); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test(`migration 97 drops exactly the expected list plus task_events and ${releaseSchemaContract().targets.memda} is the ladder tail`, () => {
  const versions = Object.keys(mod.MIGRATIONS).map(Number);
  assert.equal(Math.max(...versions), mod.SCHEMA_VERSION, 'the ladder tail must be SCHEMA_VERSION');
  assert.equal(mod.SCHEMA_VERSION, releaseSchemaContract().targets.memda, `adds the task_events retirement as migration 99; the later migrations add the helper-rules tables, the v2 columns, the delegate prefs rebuilds, the shared-memory v2 brain clock and v1 outbox retirement, the task-level routing helper-rules, the verdict_json/pv_version seeds, mcp_tool_outcomes, the connections five-kind CHECK rebuild, the conversation_projection_v2 provenance columns, the memory_read_member_outcomes ledger, the jobs.placement/slack_cursors.gaps_json declarations, the idx_memories_session_summary source-term drop, and the model_defaults/memory_judgments/memory_note_exposure ledgers. The current tail is ${releaseSchemaContract().targets.memda}`);
  assert.equal(typeof mod.MIGRATIONS[97], 'function', 'migration 97 must exist');
  assert.deepEqual([...RETIRED_TABLES].sort(), [...DESIGN_DROP_LIST].sort());
});

test('every retired table exists — with a row — before migration 97 runs', () => {
  withV96Db((d) => {
    const names = new Set(tableNames(d));
    for (const table of DESIGN_DROP_LIST) {
      assert.ok(names.has(table), `${table} must exist in the v96 fixture`);
      assert.equal(d.prepare(`SELECT count(*) AS c FROM ${table}`).get().c, 1, `${table} must carry its row`);
    }
  });
});

test('migration 97 drops every retired table, its rows and its indexes', () => {
  withV96Db((d) => {
    mod.MIGRATIONS[97](d);
    const names = new Set(tableNames(d));
    for (const table of DESIGN_DROP_LIST) {
      assert.equal(names.has(table), false, `${table} must be gone after migration 97`);
    }
    const leftoverIndexes = d.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'"
    ).all().map((row) => row.name);
    for (const table of DESIGN_DROP_LIST) {
      assert.equal(leftoverIndexes.includes(`idx_${table}_payload`), false,
        `idx_${table}_payload must go with its table`);
    }
  });
});

test('re-running migration 97 is a no-op (IF EXISTS, no throw, identical schema)', () => {
  withV96Db((d) => {
    mod.MIGRATIONS[97](d);
    const afterFirst = schemaDump(d);
    assert.doesNotThrow(() => mod.MIGRATIONS[97](d), 'a second run must not throw');
    assert.doesNotThrow(() => mod.MIGRATIONS[97](d), 'a third run must not throw either');
    assert.deepEqual(schemaDump(d), afterFirst, 'the schema must be byte-identical after a re-run');
  });
});

test('eval_benchmark_runs and model_evaluations survive migration 97 with their rows', () => {
  withV96Db((d) => {
    mod.MIGRATIONS[97](d);
    const names = new Set(tableNames(d));
    for (const table of SURVIVING_TABLES) {
      assert.ok(names.has(table), `${table} must survive migration 97`);
      assert.equal(d.prepare(`SELECT count(*) AS c FROM ${table}`).get().c, 1, `${table}'s row must survive`);
    }
  });
});

// ── Fresh-install probe ───────────────────────────────────────────────────────
// The fresh path is `baseline + stamp` (packages/shared/db-migration-runner.js
// apply({ isFresh: true })): createTables() writes the baseline DDL and NO migration
// body runs, so a retired table reappearing here can only be leftover DDL in
// brain/schema.js.
//
// Per lint/test-hygiene.config.json: the env comes from test.before() and is
// restored in test.after(), and the file's single initDb() call sits in the
// module-scope initBrain() helper below — the same shape
// tests-integration/local-remote-state.test.js uses — never inside a test callback.
let brain;
let freshDir;
let previousEnv;

test.before(() => {
  freshDir = tmpDir('memda-mig97-fresh-');
  previousEnv = {
    MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM,
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
  };
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  process.env.MEMDA_DATA_DIR = freshDir;
  brain = require('../brain.js');
});

test.after(() => {
  try { brain?.closeDb(true); } catch { /* expected: best-effort teardown */ }
  for (const [key, value] of Object.entries(previousEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(freshDir, { recursive: true, force: true });
});

function initBrain(dbPath) {
  brain.initDb(dbPath);
}

test('a FRESH install (createTables + stamp) has none of the retired tables', () => {
  initBrain(path.join(freshDir, 'brain.db'));
  const d = brain.getDb();
  const names = new Set(tableNames(d));
  for (const table of DESIGN_DROP_LIST) {
    assert.equal(names.has(table), false,
      `${table} must not exist on a fresh install — its DDL belongs only in frozen migrations`);
  }
  assert.equal(d.pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
  assert.equal(brain.SCHEMA_VERSION, releaseSchemaContract().targets.memda, `the ladder tail is ${releaseSchemaContract().targets.memda}; 97..111 stay below it`);
  for (const table of SURVIVING_TABLES) {
    assert.ok(names.has(table), `${table} must still be part of the fresh-install baseline`);
  }
});

test('SCHEMA_INVARIANTS keeps no row for a retired table (invariant repair must not re-run a drop)', () => {
  const retired = new Set(DESIGN_DROP_LIST);
  const offenders = mod.SCHEMA_INVARIANTS
    .filter((row) => retired.has(row.table))
    .map((row) => `${row.migration}:${row.table}.${row.column}`);
  assert.deepEqual(offenders, [],
    'a SCHEMA_INVARIANTS row for a dropped table makes the boot-time repair path re-run its migration');
});

// ── Invariant-rewind probe ──────────────────────────────────────
// ensureSchema's repair path replays every step from the earliest violated
// invariant up to SCHEMA_VERSION. Dropping migration 1's surviving invariant
// column (`skills.config_values`) therefore replays the WHOLE ladder 1..97 on a
// v97 brain — where `tasks` no longer exists. Migration 1's task-ledger
// statements are `_hasTable`-guarded for exactly this reason (89/91 already
// were); before that guard the boot aborted with "no such table: tasks". This
// boots the REAL module through the real initDb rewind path.
test('a v97 brain survives the invariant rewind that replays the ladder from v1', () => {
  const dir = tmpDir('memda-mig97-rewind-');
  const dbPath = path.join(dir, 'brain.db');
  const originalWarn = console.warn;
  try {
    initBrain(dbPath);
    assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION, 'fixture must start at the ladder tail (109; migrations 97/99..108 sit below it)');
    brain.closeDb(true);

    const raw = new Database(dbPath);
    try {
      raw.prepare('ALTER TABLE skills DROP COLUMN config_values').run();
    } finally {
      raw.close();
    }

    console.warn = () => {};
    assert.doesNotThrow(
      () => initBrain(dbPath),
      'the forced v1 replay must be a no-op for the tables migration 97 dropped',
    );

    const d = brain.getDb();
    assert.equal(d.pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
    const names = new Set(tableNames(d));
    for (const table of DESIGN_DROP_LIST) {
      assert.equal(names.has(table), false,
        `${table} must not be recreated by the rewind's replay of migration 1`);
    }
    assert.ok(
      d.prepare('PRAGMA table_info(skills)').all().some((c) => c.name === 'config_values'),
      'the missing migration-1 invariant is restored by the rewind',
    );
  } finally {
    console.warn = originalWarn;
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── Migration 99 retires the task ledger's last remnant ────────────────
// `task_events` is `task_runs`' event child. Nothing wrote it, so the redesign
// retires it two ways: it joins RETIRED_TABLES (a brain upgrading
// THROUGH 97 loses it there) and gets its own tail step, migration 99, because the
// ladder is forward-only — a brain already at 97/98 never re-runs 97. The upgrade
// case below is the one that matters: a v98 brain WITH a task_events row must come
// out of the upgrade with the table and its three indexes gone.
const { RETIRED_TASK_LEDGER_TABLES, RETIRED_TASK_LEDGER_INDEXES } = createMigrationsModule;

function tableIndexNames(d, table) {
  return d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?").all(table)
    .map((row) => row.name);
}

test('a v98 brain with a task_events row upgrades to 99 and loses the table and its indexes', () => {
  const dir = tmpDir('memda-mig99-');
  const d = new Database(path.join(dir, 'brain.db'));
  try {
    d.pragma('foreign_keys = ON');
    d.exec('PRAGMA user_version = 98');
    // The v98 shape of the table, indexes and all — the three the baseline DDL
    // (createTaskLedgerTables) created.
    d.exec(`
      CREATE TABLE task_events (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        task_id TEXT,
        event_type TEXT NOT NULL,
        status TEXT,
        message TEXT,
        metadata TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
    `);
    for (const index of RETIRED_TASK_LEDGER_INDEXES) {
      d.exec(`CREATE INDEX IF NOT EXISTS ${index} ON task_events(${index === 'idx_task_events_run' ? 'run_id, created_at' : index === 'idx_task_events_task' ? 'task_id, created_at' : 'event_type, created_at'})`);
    }
    d.prepare('INSERT INTO task_events (id, run_id, task_id, event_type, status) VALUES (?, ?, ?, ?, ?)')
      .run('event-1', 'run-1', 'task-1', 'started', 'running');

    assert.equal(typeof mod.MIGRATIONS[99], 'function', 'migration 99 must exist');
    assert.deepEqual([...RETIRED_TASK_LEDGER_TABLES].sort(), ['task_events']);

    assert.doesNotThrow(() => mod.MIGRATIONS[99](d));
    d.pragma('user_version = 99');

    const names = new Set(tableNames(d));
    for (const table of RETIRED_TASK_LEDGER_TABLES) {
      assert.equal(names.has(table), false, `${table} must be gone after migration 99`);
      assert.deepEqual(tableIndexNames(d, table), [], `${table}'s indexes must go with it`);
    }
    assert.equal(d.pragma('user_version', { simple: true }), 99);

    // Re-run safety (the invariant-repair rewind path replays the tail step).
    const afterFirst = schemaDump(d);
    assert.doesNotThrow(() => mod.MIGRATIONS[99](d), 'a second run must not throw');
    assert.deepEqual(schemaDump(d), afterFirst, 'the schema must be byte-identical after a re-run');
  } finally {
    try { d.close(); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh brain (createTables + stamp) has no task_events', () => {
  const dir = tmpDir('memda-mig99-fresh-');
  const dbPath = path.join(dir, 'brain.db');
  try {
    initBrain(dbPath);
    const d = brain.getDb();
    const names = new Set(tableNames(d));
    for (const table of RETIRED_TASK_LEDGER_TABLES) {
      assert.equal(names.has(table), false, `${table} must not exist on a fresh install`);
    }
    assert.equal(tableIndexNames(d, 'task_events').length, 0, 'no index may name the retired table either');
    assert.equal(tableExists(d, 'task_events'), false);
  } finally {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tableExists(d, name) {
  return Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}
