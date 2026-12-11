'use strict';

// v60:
// `delegate_pref_mirror` gains 'dsh' as a valid `agent`, so CTM's local mirror of the stored
// delegate ladder can hold a DeepSeek Harness lead's per-agent default rung (`default:dsh`) the
// same way it holds `default:claude` / `default:codex` / `default:opencode`. Memda's
// delegate_model_prefs admits `default:dsh` from brain migration 103; this is the CTM half of the
// same widening, exactly the way v57 added 'opencode'.
//
// `agent` is a CHECK constraint and SQLite cannot ALTER a CHECK -- so an existing table is REBUILT:
// rename, recreate, copy every row and every column, drop, all inside ONE transaction.
//
// v48 is untouched: it stays the published record of the schema IT created. This is the forward
// step a database stamped v48..v59 needs, and the read path
// (lib/storage/delegate-pref-mirror-store) is the only consumer of the table.
//
// Idempotence is decided by the SCHEMA, never by the version counter: a table whose sqlite_master.sql
// already admits 'dsh' is left byte-for-byte alone, so a re-run of the ladder body (a restored
// snapshot, a partially upgraded file, or a database that already took this step) writes nothing.
//
// The recreate text is the table's OWN stored DDL with only the `agent` CHECK widened, so no column,
// default, ordinal position or other constraint can drift from what the database already has -- the
// v49 owner columns, the v50 `effort` column and every v48 column ride along automatically.
//
// WHY THIS WIDENS ONLY delegate_pref_mirror (and not session_subagent_pick_launch, as v57 did):
// a dsh row cannot be written to `session_subagent_pick_launch` today, so widening its CHECK would
// be dead schema. Its only writer is createDelegatePrefMirrorStore.setLaunch (lib/storage/
// delegate-pref-mirror-store.js), which refuses any agent outside its own AGENTS set, and its only
// production caller is lib/session-create/provider-process.js -- the PTY lead path, which a dsh
// session never takes (dsh is an ACP child: lib/session-create/dsh-session.js /
// structured-session.js, no PTY, no provider-process). A dsh lead reaches Memda's ladder directly
// over MCP, keyed on its own agent, so CTM writes no launch row for it. If a future writer makes a
// dsh launch row reachable, it needs its own widening step AND the store's AGENTS set widened with
// it -- doing either one alone turns a clean TypeError into a SQLITE_CONSTRAINT_CHECK at launch.
//
// This step writes NO production code that inserts 'dsh' rows; it only widens the schema.

const TABLE = 'delegate_pref_mirror';

// The exact v48 text of the agent CHECK after v57 widened it. v48 is frozen and v57 is published,
// so this literal is stable; a table whose DDL does not match it is refused rather than silently
// rebuilt with a guessed shape.
const AGENT_CHECK = "CHECK (agent IN ('claude','codex','opencode'))";
const AGENT_CHECK_DSH = "CHECK (agent IN ('claude','codex','opencode','dsh'))";

function _tableSql(db, table) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row && typeof row.sql === 'string' ? row.sql : null;
}

// Widen the agent CHECK. Returns the number of tables rebuilt (1), or 0 when there was nothing to do
// (absent table, or a table that already admits dsh) -- the v57 contract.
function migrateToV60({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  const db = getDb();
  const rebuilt = db.transaction(() => {
    const sql = _tableSql(db, TABLE);
    if (!sql) return 0;
    if (sql.includes("'dsh'")) return 0;
    if (!sql.includes(AGENT_CHECK)) {
      throw new Error(`v60: ${TABLE} has no claude/codex/opencode agent CHECK to widen`);
    }
    const widened = sql.split(AGENT_CHECK).join(AGENT_CHECK_DSH);
    const staging = `${TABLE}__v60`;
    // ALTER TABLE RENAME keeps the row data; the fresh CREATE below carries the widened CHECK. The
    // INSERT copies by position, which is exactly why the recreate text must be the stored DDL.
    db.exec(`ALTER TABLE ${TABLE} RENAME TO ${staging}`);
    db.exec(widened);
    db.exec(`INSERT INTO ${TABLE} SELECT * FROM ${staging}`);
    db.exec(`DROP TABLE ${staging}`);
    return 1;
  })();
  setSchemaVersion(60);
  log.log(`[db] Schema migrated to v60 (delegate pref mirror admits dsh): ${rebuilt} table(s) rebuilt`);
  return { rebuilt };
}

module.exports = { migrateToV60, AGENT_CHECK, AGENT_CHECK_DSH };
