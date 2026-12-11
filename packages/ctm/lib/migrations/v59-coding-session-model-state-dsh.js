'use strict';

// v59: DeepSeek Harness sessions
// (agentType 'dsh') need model/effort chips, but their owner row lives in
// `coding_session_model_state`, whose v42 `agent_type` CHECK admits only
// claude/codex/gemini/opencode -- so a 'dsh' row is refused by SQLite. SQLite cannot ALTER a CHECK,
// so the table is REBUILT: rename, recreate, copy every row and every column, drop, all inside ONE
// transaction.
//
// v42 is untouched: it stays the published record of the schema IT created. This is the forward step
// a database stamped v42..v58 needs.
//
// Idempotence is decided by the SCHEMA, never by the version counter: a table whose sqlite_master.sql
// already admits 'dsh' is left byte-for-byte alone, so a re-run of the ladder body (a restored
// snapshot, a partially upgraded file, or a database that already took this step) writes nothing.
//
// The recreate text is the table's OWN stored DDL with only the `agent_type` CHECK widened, so no
// column, default, ordinal position, other constraint -- and the `STRICT` keyword -- can drift from
// what the database already has.
//
// This step writes NO production code that inserts 'dsh' rows; it only widens the schema.

const TABLE = 'coding_session_model_state';

// The exact v42 text of the agent_type CHECK. v42 is frozen, so this literal is stable; a table
// whose DDL does not match it is refused rather than silently rebuilt with a guessed shape.
const AGENT_TYPE_CHECK = "CHECK (agent_type IN ('claude','codex','gemini','opencode'))";
const AGENT_TYPE_CHECK_DSH = "CHECK (agent_type IN ('claude','codex','gemini','opencode','dsh'))";

function _tableSql(db, table) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row && typeof row.sql === 'string' ? row.sql : null;
}

// Explicit indexes on the table. A PRIMARY KEY's implicit autoindex has sql = NULL and must never be
// recreated by name, so it is filtered out. Captured BEFORE the rename, while each index's SQL still
// names the real table: ALTER TABLE RENAME would rewrite that reference to the staging name, and the
// DROP of the staging table takes the indexes with it.
function _tableIndexes(db, table) {
  return db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table)
    .map((row) => ({ name: row.name, sql: row.sql }));
}

// Widen the agent_type CHECK. Returns the number of tables rebuilt (1), or 0 when there was nothing
// to do (absent table, or a table that already admits dsh) -- the v57 contract.
function migrateToV59({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  const rebuilt = db.transaction(() => {
    const sql = _tableSql(db, TABLE);
    if (!sql) return 0;
    if (sql.includes("'dsh'")) return 0;
    if (!sql.includes(AGENT_TYPE_CHECK)) {
      throw new Error(`v59: ${TABLE} has no claude/codex/gemini/opencode agent_type CHECK to widen`);
    }
    const widened = sql.split(AGENT_TYPE_CHECK).join(AGENT_TYPE_CHECK_DSH);
    const staging = `${TABLE}__v59`;
    const indexes = _tableIndexes(db, TABLE);
    // ALTER TABLE RENAME keeps the row data; the fresh CREATE below carries the widened CHECK. The
    // INSERT copies by position, which is exactly why the recreate text must be the stored DDL.
    db.exec(`ALTER TABLE ${TABLE} RENAME TO ${staging}`);
    db.exec(widened);
    db.exec(`INSERT INTO ${TABLE} SELECT * FROM ${staging}`);
    db.exec(`DROP TABLE ${staging}`);
    for (const index of indexes) db.exec(index.sql);
    return 1;
  })();
  setSchemaVersion(59);
  log.log(`[db] Schema migrated to v59 (coding session model state admits dsh): ${rebuilt} table(s) rebuilt`);
  return { rebuilt };
}

module.exports = { migrateToV59, AGENT_TYPE_CHECK, AGENT_TYPE_CHECK_DSH };
