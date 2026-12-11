'use strict';

// v57:
// `delegate_pref_mirror` and `session_subagent_pick_launch` each gain 'opencode' as a valid
// `agent`. Both are CHECK constraints, and SQLite cannot ALTER a CHECK -- so an existing table is
// REBUILT: rename, recreate, copy every row and every column, drop, all inside ONE transaction.
//
// v48 is untouched: it stays the published record of the schema IT created. This is the forward
// step a database stamped v48..v56 needs, and the read path (lib/storage/delegate-pref-mirror-store)
// is the only consumer of either table.
//
// Idempotence is decided by the SCHEMA, never by the version counter: a table whose sqlite_master.sql
// already admits 'opencode' is left byte-for-byte alone, so a re-run of the ladder body (a restored
// snapshot, a partially upgraded file, or a database that already took this step) writes nothing.
//
// The recreate text is the table's OWN stored DDL with only the `agent` CHECK widened, so no column,
// default, ordinal position or other constraint can drift from what the database already has -- the
// v49 owner columns and v50 `effort` column ride along automatically.

// The exact v48 text of the agent CHECK, in both tables. v48 is frozen, so this literal is stable;
// a table whose DDL does not match it is refused rather than silently rebuilt with a guessed shape.
const AGENT_CHECK = "CHECK (agent IN ('claude','codex'))";
const AGENT_CHECK_OPENCODE = "CHECK (agent IN ('claude','codex','opencode'))";

const MIRROR_TABLE = 'delegate_pref_mirror';
const LAUNCH_TABLE = 'session_subagent_pick_launch';

function _tableSql(db, table) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row && typeof row.sql === 'string' ? row.sql : null;
}

// Widen ONE table's agent CHECK. Returns true when the table was rebuilt, false when there was
// nothing to do (absent table, or a table that already admits opencode).
function _widenAgentCheck(db, table) {
  const sql = _tableSql(db, table);
  if (!sql) return false;
  if (sql.includes("'opencode'")) return false;
  if (!sql.includes(AGENT_CHECK)) {
    throw new Error(`v57: ${table} has no claude/codex agent CHECK to widen`);
  }
  const widened = sql.split(AGENT_CHECK).join(AGENT_CHECK_OPENCODE);
  const staging = `${table}__v57`;
  // ALTER TABLE RENAME keeps the row data; the fresh CREATE below carries the widened CHECK. The
  // INSERT copies by position, which is exactly why the recreate text must be the stored DDL (the
  // two tables have different column counts at the head of the ladder).
  db.exec(`ALTER TABLE ${table} RENAME TO ${staging}`);
  db.exec(widened);
  db.exec(`INSERT INTO ${table} SELECT * FROM ${staging}`);
  db.exec(`DROP TABLE ${staging}`);
  return true;
}

function migrateToV57({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  const run = db.transaction(() => {
    const mirrored = _widenAgentCheck(db, MIRROR_TABLE);
    const launched = _widenAgentCheck(db, LAUNCH_TABLE);
    return (mirrored ? 1 : 0) + (launched ? 1 : 0);
  });
  const rebuilt = run();
  setSchemaVersion(57);
  log.log(`[db] Schema migrated to v57 (delegate pref mirror + subagent pick launch admit opencode): ${rebuilt} table(s) rebuilt`);
  return { rebuilt };
}

module.exports = { migrateToV57, AGENT_CHECK, AGENT_CHECK_OPENCODE };
