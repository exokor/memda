'use strict';

// v60 rebuilds
// `delegate_pref_mirror` so its v48 `agent` CHECK admits the DeepSeek Harness agent 'dsh' -- the CTM
// half of the brain's migration 103 (`default:dsh`). SQLite cannot ALTER a CHECK, so the migration
// renames, recreates from its OWN stored DDL with only that literal widened, copies every row by
// position and drops the staging table -- all inside ONE transaction. Idempotence is decided by the
// SCHEMA: a table whose DDL already admits 'dsh' is left byte-for-byte alone, and a DDL that matches
// neither the v57 literal nor the widened one is refused.
//
// v60 deliberately widens ONLY delegate_pref_mirror: no writer can reach
// `session_subagent_pick_launch` with agent 'dsh' today (see the migration's header), and the last
// test below pins that decision so a later change has to make it consciously.
//
// The fixture builds the REAL v48 tables (lib/migrations/v48-delegate-pref-mirror.js), applies v50's
// effort column and v57's opencode widening -- the exact pre-v60 shape a released database carries.
// Nothing here touches the production ladder, a file, or the network.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { migrateToV48, ensureDelegatePrefMirrorSchema } = require('../lib/migrations/v48-delegate-pref-mirror');
const { migrateToV50 } = require('../lib/migrations/v50-subagent-launch-effort');
const { migrateToV57, AGENT_CHECK_OPENCODE } = require('../lib/migrations/v57-delegate-pref-mirror-opencode');
const { migrateToV60, AGENT_CHECK, AGENT_CHECK_DSH } = require('../lib/migrations/v60-delegate-pref-mirror-dsh');

const MIRROR = 'delegate_pref_mirror';
const LAUNCH = 'session_subagent_pick_launch';
const NOW = '2026-10-30T00:00:00.000Z';

// Two rows with different agents and a mix of NULL / non-NULL columns, so a position-copy that
// reorders or drops a column cannot pass by luck.
const SEED_ROWS = [
  ['session:s1', 'claude', 'native', 'haiku', '', '', '', '', null, NOW],
  ['default:opencode', 'opencode', 'inherit', '', '', '', '', '', '2026-10-29T11:00:00.000Z', NOW],
];

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

const tableSql = (db, table = MIRROR) => db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?").get(table).sql;
const tableRows = (db, table = MIRROR) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
const columnNames = (db, table = MIRROR) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const migrationDeps = (db) => ({ getDb: () => db, setSchemaVersion: () => {}, log: { log: () => {} } });

// A database at the v59 shape: the published v48 tables, v50's effort column, v57's opencode
// widening, plus SEED_ROWS in the mirror.
function v60Fixture() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const deps = migrationDeps(db);
  migrateToV48(deps);
  ensureDelegatePrefMirrorSchema({ getDb: () => db, includeLaunchOwnerColumns: true });
  migrateToV50(deps);
  migrateToV57(deps);
  OPEN_DBS.push(db);
  const insert = db.prepare(`INSERT INTO ${MIRROR}
    (scope_key, agent, lane, model, route_id, identity_id, display, effort, updated_at, mirrored_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of SEED_ROWS) insert.run(...row);
  return { db, deps };
}

describe('migration v60: delegate_pref_mirror admits dsh', () => {
  it('preserves every row and column and then admits a dsh row', () => {
    const { db, deps } = v60Fixture();
    const beforeRows = tableRows(db);
    const beforeColumns = columnNames(db);
    assert.ok(tableSql(db).includes(AGENT_CHECK_OPENCODE), 'the fixture starts at the real v57 shape');
    assert.equal(tableSql(db).includes(AGENT_CHECK_DSH), false);

    const outcome = migrateToV60(deps);
    assert.deepEqual(outcome, { rebuilt: 1 }, 'the one CHECK table is rebuilt');
    assert.deepEqual(tableRows(db), beforeRows, 'row count AND every column survive by position');
    assert.deepEqual(columnNames(db), beforeColumns, 'no column is added, dropped or reordered');
    assert.ok(tableSql(db).includes(AGENT_CHECK_DSH), 'the widened CHECK is stored');
    assert.equal(tableSql(db).includes(AGENT_CHECK), false, 'the v57 literal is gone');
    // The staging table is gone: a rename left behind would shadow the rebuilt table's name family.
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%__v60'").get().n, 0);

    db.prepare(`INSERT INTO ${MIRROR}
      (scope_key, agent, lane, model, route_id, identity_id, display, effort, updated_at, mirrored_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('default:dsh', 'dsh', 'native', 'deepseek-v4p1-flash', '', '', '', '', null, NOW);
    assert.equal(tableRows(db).length, SEED_ROWS.length + 1);
    assert.equal(db.prepare(`SELECT agent FROM ${MIRROR} WHERE scope_key = ?`).get('default:dsh').agent, 'dsh');
  });

  it('a bogus agent is still refused after the rebuild', () => {
    const { db, deps } = v60Fixture();
    migrateToV60(deps);
    assert.throws(() => db.prepare(`INSERT INTO ${MIRROR}
      (scope_key, agent, lane, model, mirrored_at) VALUES ('default:bogus', 'bogus', 'native', '', ?)`)
      .run(NOW), /CHECK constraint failed/);
  });

  it('a second run writes nothing (sqlite_master.sql and rows unchanged)', () => {
    const { db, deps } = v60Fixture();
    migrateToV60(deps);
    const sql = tableSql(db);
    const rows = tableRows(db);
    assert.deepEqual(migrateToV60(deps), { rebuilt: 0 }, 'a table that already admits dsh is untouched');
    assert.equal(tableSql(db), sql, 'the stored DDL is byte-identical');
    assert.deepEqual(tableRows(db), rows);
  });

  it('the published v57 step still refuses dsh until v60 runs', () => {
    const { db } = v60Fixture();
    assert.throws(() => db.prepare(`INSERT INTO ${MIRROR}
      (scope_key, agent, lane, model, mirrored_at) VALUES ('default:dsh', 'dsh', 'native', '', ?)`)
      .run(NOW), /CHECK constraint failed/, 'v57 is untouched: its widening stopped at opencode');
  });

  it('an absent table is a no-op, and a foreign DDL is refused', () => {
    const empty = new Database(':memory:');
    const foreign = new Database(':memory:');
    OPEN_DBS.push(empty, foreign);
    assert.deepEqual(migrateToV60(migrationDeps(empty)), { rebuilt: 0 });
    foreign.exec(`CREATE TABLE ${MIRROR} (
      scope_key TEXT PRIMARY KEY,
      agent TEXT NOT NULL CHECK (agent IN ('claude')),
      lane TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      mirrored_at TEXT NOT NULL
    )`);
    assert.throws(() => migrateToV60(migrationDeps(foreign)),
      /v60: delegate_pref_mirror has no claude\/codex\/opencode agent CHECK to widen/);
    assert.match(tableSql(foreign), /CHECK \(agent IN \('claude'\)\)/, 'a refused rebuild leaves the foreign table alone');
  });

  it('session_subagent_pick_launch is deliberately NOT widened', () => {
    const { db, deps } = v60Fixture();
    migrateToV60(deps);
    // Its only writer gates on an agent allow-list that excludes dsh and its only caller is the PTY
    // lead path, which a dsh (ACP) session never takes -- so a dsh row is unreachable and widening
    // the CHECK would be dead schema. v57's opencode widening stays exactly as it was.
    assert.ok(tableSql(db, LAUNCH).includes(AGENT_CHECK_OPENCODE), 'v57\'s launch widening is intact');
    assert.equal(tableSql(db, LAUNCH).includes("'dsh'"), false);
    assert.throws(() => db.prepare(`INSERT INTO ${LAUNCH}
      (ctm_session_id, agent, kind, launched_at) VALUES ('s-dsh', 'dsh', 'none', ?)`).run(NOW),
    /CHECK constraint failed/);
  });
});
