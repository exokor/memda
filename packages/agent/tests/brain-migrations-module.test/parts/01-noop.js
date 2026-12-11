'use strict';
const S = require('../state');
const Database = require('better-sqlite3');
const LEGACY_MEMORIES_DDL = `CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_id TEXT,
  source_channel TEXT,
  memory_type TEXT NOT NULL,
  direction TEXT,
  participants TEXT,
  subject TEXT,
  content TEXT NOT NULL,
  content_raw TEXT,
  metadata TEXT,
  importance REAL DEFAULT 0.5,
  timestamp TEXT NOT NULL,
  ingested_at TEXT DEFAULT (datetime('now')),
  archived_at TEXT,
  extraction_status TEXT DEFAULT 'pending',
  domain TEXT,
  topic TEXT,
  last_accessed TEXT,
  access_count INTEGER DEFAULT 0,
  dedup_group TEXT
)`;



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

// ---------------------------------------------------------------------------
// The ladder's target
// comes from the released metadata, and the ladder validates itself against it.
//
// The factory is the dependency-injected createMigrationsModule(deps); it has no db handle, so
// every assertion below is structural. A migration body that ran would either call one of the
// recorded dep stubs or die on `d` — neither happens, which is what "does not execute migrations
// while asserting its registry" means here.
// ---------------------------------------------------------------------------

/** Load a SECOND instance of the factory whose release-contract import is instrumented, so the
 * assertion the factory performs can be observed. Both cache entries are restored afterwards,
 * so no later test can see the instrumented copy. The two loads below are LITERAL requires (a
 * `require(variable)` is a new undeclared dynamic site); both resolve to the same absolute paths
 * as `contractPath`/`migrationsPath`, which are kept for the require.cache keying. */
function builtWithInstrumentedContract() {
  // The contract module's cache key is read off the module the literal require below loaded (the export
  // maps that require to the package name), never from a second hand-spelled path: '../shared/...'
  // resolved only through tools' memda/shared symlink.
  const realContract = require('@memda/shared/release-contract');
  const contractPath = Object.keys(S.__require.cache).find((key) => S.__require.cache[key].exports === realContract);
  if (!contractPath) throw new Error('the release-contract module is not in require.cache');
  const migrationsPath = S.__require.resolve('../brain/migrations.js');
  const saved = { contract: S.__require.cache[contractPath], migrations: S.__require.cache[migrationsPath] };
  const seen = [];
  S.__require.cache[contractPath] = {
    id: contractPath,
    filename: contractPath,
    loaded: true,
    exports: {
      ...realContract,
      assertMigrationRegistry: (domain, steps, options) => {
        seen.push({ domain, steps, options });
        return realContract.assertMigrationRegistry(domain, steps, options);
      },
    },
  };
  delete S.__require.cache[migrationsPath];
  try {
    return { built: require('../../../brain/migrations.js')(makeDeps()), seen };
  } finally {
    if (saved.contract) S.__require.cache[contractPath] = saved.contract;
    else delete S.__require.cache[contractPath];
    if (saved.migrations) S.__require.cache[migrationsPath] = saved.migrations;
    else delete S.__require.cache[migrationsPath];
  }
}

/** The REAL baseline: brain/schema.js's createTables through its own factory,
 * with the same dep wiring the module is constructed with here. This is what
 * initDb() runs before the ladder on every non-fresh boot. */
function runBaselineCreateTables(db) {
  const { createTables } = require('../../../brain/schema')({
    getDb: () => db,
    _columnExists: (d, table, column) => d.pragma(`table_info(${table})`).some((row) => row.name === column),
    createTaskLedgerTables: S.mod.createTaskLedgerTables,
    ensureMemorySourceUniqueIndexOnly: () => {},
  });
  createTables();
}

function legacyMemoriesDb() {
  const db = new Database(':memory:');
  db.exec(LEGACY_MEMORIES_DDL);
  const insert = db.prepare(
    'INSERT INTO memories (id, source, source_id, memory_type, content, metadata, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insert.run('m-hint', 'slack', 'slack-1', 'message', 'deploy runbook body', JSON.stringify({ trigger_hint: 'deploy checklist' }), '2026-01-01T00:00:00.000Z');
  insert.run('m-plain', 'slack', 'slack-2', 'message', 'plain body', JSON.stringify({ other: 1 }), '2026-01-02T00:00:00.000Z');
  insert.run('m-badjson', 'slack', 'slack-3', 'message', 'bad json body', 'not json at all', '2026-01-03T00:00:00.000Z');
  insert.run('m-null', 'slack', 'slack-4', 'message', 'null metadata body', null, '2026-01-04T00:00:00.000Z');
  insert.run('m-emptyhint', 'slack', 'slack-5', 'message', 'empty hint body', JSON.stringify({ trigger_hint: null }), '2026-01-05T00:00:00.000Z');
  return db;
}

function memoryColumns(db) {
  return db.pragma('table_info(memories)').map((column) => column.name);
}

function triggerNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'memories_recall_hints_%' ORDER BY name")
    .all().map((row) => row.name);
}

function recallHintRow(db) {
  return db.prepare('SELECT id, content, metadata, timestamp, trigger_hint FROM memories ORDER BY id').all();
}

/** The columns a pre-43 database has: this is the snapshot a migration must not disturb. */
function memoryIdentityRow(db) {
  return db.prepare('SELECT id, content, metadata, timestamp FROM memories ORDER BY id').all();
}

/** Actual FTS MATCH through the external-content index, mapped back to memory ids. */
function matchIds(db, term) {
  return db.prepare(`SELECT m.id AS id FROM memories_recall_hints_fts f
      JOIN memories m ON m.rowid = f.rowid
     WHERE f.trigger_hint MATCH ?
     ORDER BY m.id`).all(term).map((row) => row.id);
}

/** FTS5's own index-vs-content check, with the content table read (rank = 1).
 * A MATCH through the JOIN to `memories` cannot see phantom index rows, and
 * `count(*)` on an external-content table reads the CONTENT table — neither
 * proves the index was enrolled. This statement compares the two and throws
 * SQLITE_CORRUPT_VTAB when they disagree. */
function assertFtsIndexMatchesContent(db) {
  db.prepare("INSERT INTO memories_recall_hints_fts(memories_recall_hints_fts, rank) VALUES('integrity-check', 1)").run();
}
exports.noop = noop;
exports.makeDeps = makeDeps;
exports.builtWithInstrumentedContract = builtWithInstrumentedContract;
exports.runBaselineCreateTables = runBaselineCreateTables;
exports.legacyMemoriesDb = legacyMemoriesDb;
exports.memoryColumns = memoryColumns;
exports.triggerNames = triggerNames;
exports.recallHintRow = recallHintRow;
exports.memoryIdentityRow = memoryIdentityRow;
exports.matchIds = matchIds;
exports.assertFtsIndexMatchesContent = assertFtsIndexMatchesContent;
