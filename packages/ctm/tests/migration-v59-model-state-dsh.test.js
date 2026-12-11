'use strict';

// v59 rebuilds
// `coding_session_model_state` so its v42 `agent_type` CHECK admits the DeepSeek Harness agent
// 'dsh'. SQLite cannot ALTER a CHECK, so the migration renames, recreates from its OWN stored DDL
// with only that literal widened, copies every row by position, drops the staging table, and
// recreates any explicit index -- all inside ONE transaction. Idempotence is decided by the SCHEMA:
// a table whose DDL already admits 'dsh' is left byte-for-byte alone, and a DDL that matches neither
// the v42 literal nor the widened one is refused.
//
// The fixture builds the REAL v42 table (lib/migrations/v42-coding-session-model-state.js) on an
// in-memory database -- v42 is never edited, so this is the exact pre-v59 shape a released database
// carries. Nothing here touches the production ladder, a file, or the network.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { migrateToV42 } = require('../lib/migrations/v42-coding-session-model-state');
const {
  migrateToV59, AGENT_TYPE_CHECK, AGENT_TYPE_CHECK_DSH,
} = require('../lib/migrations/v59-coding-session-model-state-dsh');

const TABLE = 'coding_session_model_state';
const V42_COLUMNS = [
  'ctm_session_id', 'agent_type', 'provider_session_id', 'process_generation', 'revision',
  'selection_json', 'resolved_json', 'completed_turn_json',
];

// Two rows with DIFFERENT agent types and a mix of NULL / non-NULL JSON columns, so a
// position-copy that reorders or drops a column cannot pass by luck.
const SEED_ROWS = [
  ['sess-claude', 'claude', 'prov-claude-1', 0, 0, null, '{"value":"claude-opus-4-8"}', null],
  ['sess-opencode', 'opencode', 'prov-opencode-2', 3, 7, '{"value":"auto"}', null, '{"value":"kimi-k3"}'],
];

const OPEN_DBS = [];
after(() => {
  // Every fixture is a fresh in-memory database closed exactly once.
  for (const db of OPEN_DBS) db.close();
});

const tableSql = (db, table = TABLE) => db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?").get(table).sql;
const tableRows = (db) => db.prepare(`SELECT * FROM ${TABLE} ORDER BY ctm_session_id`).all();
const columnNames = (db) => db.prepare(`PRAGMA table_info(${TABLE})`).all().map((row) => row.name);
const explicitIndexes = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name").all(TABLE).map((row) => row.name);
const migrationDeps = (db) => ({ getDb: () => db, setSchemaVersion: () => {}, log: { log: () => {} } });

// A database at the v42 shape, with SEED_ROWS already in the table.
function v59Fixture({ withIndex = false } = {}) {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  // v42 returns early without ctm_sessions, so the fixture must carry it; the FK on the model
  // table's PK references it, hence one session row per seeded owner.
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT, title TEXT)');
  db.exec(`CREATE TABLE agent_sessions (
    ctm_session_id TEXT, agent_session_id TEXT, provider TEXT, model_provider TEXT,
    model TEXT, model_selected TEXT, model_last_turn TEXT, model_observed_at INTEGER)`);
  migrateToV42({ getDb: () => db, setSchemaVersion: () => {} });
  if (withIndex) db.exec(`CREATE INDEX csm_state_by_agent ON ${TABLE} (agent_type)`);
  const insertSession = db.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)');
  const insertState = db.prepare(`INSERT INTO ${TABLE}
    (ctm_session_id, agent_type, provider_session_id, process_generation, revision,
     selection_json, resolved_json, completed_turn_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of SEED_ROWS) {
    insertSession.run(row[0], row[1], row[0]);
    insertState.run(...row);
  }
  OPEN_DBS.push(db);
  return { db, deps: migrationDeps(db) };
}

describe('migration v59: coding_session_model_state admits dsh', () => {
  it('preserves every row and column and then admits a dsh row', () => {
    const { db, deps } = v59Fixture();
    const beforeRows = tableRows(db);
    const beforeColumns = columnNames(db);
    assert.deepEqual(beforeColumns, V42_COLUMNS, 'the fixture starts at the real v42 shape');
    assert.match(tableSql(db), /STRICT/);
    assert.ok(tableSql(db).includes(AGENT_TYPE_CHECK), 'the v42 agent_type CHECK is what we widen');

    const outcome = migrateToV59(deps);
    assert.deepEqual(outcome, { rebuilt: 1 }, 'the one CHECK table is rebuilt');
    assert.deepEqual(tableRows(db), beforeRows, 'row count AND every column survive by position');
    assert.deepEqual(columnNames(db), beforeColumns, 'no column is added, dropped or reordered');
    assert.ok(tableSql(db).includes(AGENT_TYPE_CHECK_DSH), 'the widened CHECK is stored');
    assert.equal(tableSql(db).includes(AGENT_TYPE_CHECK), false, 'the v42 literal is gone');
    // The staging table is gone: a rename left behind would shadow the rebuilt table's name family.
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%__v59'").get().n, 0);

    // The PK's FK to ctm_sessions is ON in this fixture, so the owner row comes first.
    db.prepare('INSERT INTO ctm_sessions (id, provider, title) VALUES (?, ?, ?)').run('sess-dsh', 'dsh', 'sess-dsh');
    db.prepare(`INSERT INTO ${TABLE}
      (ctm_session_id, agent_type, provider_session_id, process_generation, revision,
       selection_json, resolved_json, completed_turn_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('sess-dsh', 'dsh', 'prov-dsh-3', 0, 0, null, '{"value":"deepseek-v4p1-flash"}', null);
    assert.equal(tableRows(db).length, SEED_ROWS.length + 1);
    assert.equal(db.prepare(`SELECT agent_type FROM ${TABLE} WHERE ctm_session_id = ?`).get('sess-dsh').agent_type, 'dsh');
  });

  it('a bogus agent_type is still refused after the rebuild', () => {
    const { db, deps } = v59Fixture();
    migrateToV59(deps);
    assert.throws(() => db.prepare(`INSERT INTO ${TABLE}
      (ctm_session_id, agent_type, provider_session_id, process_generation, revision)
      VALUES ('sess-bogus', 'bogus', 'prov-x', 0, 0)`).run(), /CHECK constraint failed/);
  });

  it('the rebuilt table is still STRICT with the same 8 columns in order', () => {
    const { db, deps } = v59Fixture();
    migrateToV59(deps);
    assert.match(tableSql(db), /STRICT/);
    assert.deepEqual(columnNames(db), V42_COLUMNS);
    const info = db.prepare(`PRAGMA table_info(${TABLE})`).all();
    assert.equal(info.length, 8, 'exactly eight columns');
    assert.equal(info.find((row) => row.name === 'ctm_session_id').pk, 1, 'ctm_session_id stays the primary key');
    assert.equal(info.find((row) => row.name === 'revision').dflt_value, '0', 'the revision default survives');
    assert.equal(info.find((row) => row.name === 'agent_type').notnull, 1, 'agent_type stays NOT NULL');
  });

  it('a second run writes nothing (sqlite_master.sql and rows unchanged)', () => {
    const { db, deps } = v59Fixture();
    migrateToV59(deps);
    const sql = tableSql(db);
    const rows = tableRows(db);
    assert.deepEqual(migrateToV59(deps), { rebuilt: 0 }, 'a table that already admits dsh is untouched');
    assert.equal(tableSql(db), sql, 'the stored DDL is byte-identical');
    assert.deepEqual(tableRows(db), rows);
  });

  it('an explicit index on the table survives the rebuild', () => {
    const { db, deps } = v59Fixture({ withIndex: true });
    assert.deepEqual(explicitIndexes(db), ['csm_state_by_agent']);
    migrateToV59(deps);
    assert.deepEqual(explicitIndexes(db), ['csm_state_by_agent'], 'the index is recreated on the rebuilt table');
    const indexSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='csm_state_by_agent'").get().sql;
    assert.match(indexSql, /ON coding_session_model_state/, 'the recreated index names the real table, not the staging name');
    assert.equal(db.prepare(`SELECT agent_type FROM ${TABLE} WHERE agent_type = 'opencode'`).get().agent_type, 'opencode',
      'the recreated index is usable');
  });

  it('an absent table is a no-op rather than a thrown migration', () => {
    const db = new Database(':memory:');
    OPEN_DBS.push(db);
    assert.deepEqual(migrateToV59(migrationDeps(db)), { rebuilt: 0 });
  });

  it('a table whose DDL matches neither literal is refused', () => {
    const db = new Database(':memory:');
    OPEN_DBS.push(db);
    db.exec(`CREATE TABLE ${TABLE} (
      ctm_session_id TEXT PRIMARY KEY,
      agent_type TEXT NOT NULL CHECK (agent_type IN ('claude')),
      provider_session_id TEXT NOT NULL,
      process_generation INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      selection_json TEXT,
      resolved_json TEXT,
      completed_turn_json TEXT
    ) STRICT`);
    assert.throws(() => migrateToV59(migrationDeps(db)),
      /v59: coding_session_model_state has no claude\/codex\/gemini\/opencode agent_type CHECK to widen/);
    assert.match(tableSql(db), /CHECK \(agent_type IN \('claude'\)\)/, 'a refused rebuild leaves the foreign table alone');
  });
});
