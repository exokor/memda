'use strict';

// Final S2 retirement. Heavy/backfill work belongs to the offline conversation-storage
// migration; this numbered step is the fail-closed residue guard for installs that reach
// ordinary CTM schema migration with session_message_rows still present.

const {
  CTM_RETIRED_HISTORY_TABLES,
  retainedHistorySqlPredicate,
} = require('@memda/shared/conversation-storage-v2-contract');

const RETIRED_TABLES = CTM_RETIRED_HISTORY_TABLES;

function tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function inspectSessionMessageRowsRetirement(db) {
  if (!tableExists(db, 'session_message_rows')) {
    return { compared: 0, covered: 0, rejected: 0, missing: 0, missingSessions: [] };
  }
  const total = Number(db.prepare('SELECT COUNT(*) AS n FROM session_message_rows').get().n || 0);
  const predicate = retainedHistorySqlPredicate('r');
  const compared = Number(db.prepare(`SELECT COUNT(*) AS n FROM session_message_rows r WHERE ${predicate}`).get().n || 0);
  if (compared === 0) {
    return { compared: 0, covered: 0, rejected: total, missing: 0, missingSessions: [] };
  }
  if (!tableExists(db, 'conversation_text_items_v2')
      || !tableExists(db, 'conversation_item_placement_v2')) {
    return { compared, covered: 0, rejected: total - compared, missing: compared, missingSessions: [] };
  }
  const gaps = db.prepare(`
    WITH normalized_legacy AS (
      SELECT r.ctm_session_id AS session_id,
             CASE WHEN lower(trim(r.role))='user' THEN 'user' ELSE 'assistant' END AS normalized_role,
             r.text AS text
        FROM session_message_rows r
       WHERE ${predicate}
    ), legacy AS (
      SELECT session_id,normalized_role,text,COUNT(*) AS n
        FROM normalized_legacy
       GROUP BY session_id,normalized_role,text
    ), normalized_canonical AS (
      SELECT i.session_id AS session_id,
             CASE WHEN i.kind='user_prompt' THEN 'user' ELSE 'assistant' END AS normalized_role,
             i.text AS text
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE p.visible=1
         AND i.kind IN ('user_prompt','assistant_final',
                        'assistant_progress_summary','assistant_context_summary')
    ), canonical AS (
      SELECT session_id,normalized_role,text,COUNT(*) AS n
        FROM normalized_canonical
       GROUP BY session_id,normalized_role,text
    )
    SELECT l.session_id, l.n-COALESCE(c.n,0) AS missing
      FROM legacy l
      LEFT JOIN canonical c
        ON c.session_id=l.session_id
       AND c.normalized_role=l.normalized_role
       AND c.text=l.text
     WHERE l.n>COALESCE(c.n,0)
     ORDER BY l.session_id
  `).all();
  const missing = gaps.reduce((sum, row) => sum + Math.max(0, Number(row.missing) || 0), 0);
  return {
    compared,
    covered: compared - missing,
    rejected: total - compared,
    missing,
    missingSessions: [...new Set(gaps.map((row) => String(row.session_id)))].slice(0, 50),
  };
}

function recordRetirement(db, audit) {
  if (!tableExists(db, 'conversation_migration_state')) return;
  db.prepare(`
    INSERT INTO conversation_migration_state
      (provider,phase,cursor,compared_count,accepted_count,error_count,last_error,completed_at,updated_at)
    VALUES ('retire-session-message-rows-v23','complete',?,?,?,?,'',datetime('now'),datetime('now'))
    ON CONFLICT(provider) DO UPDATE SET
      phase=excluded.phase,cursor=excluded.cursor,compared_count=excluded.compared_count,
      accepted_count=excluded.accepted_count,error_count=excluded.error_count,last_error='',
      completed_at=datetime('now'),updated_at=datetime('now')
  `).run(
    JSON.stringify({ rejected: audit.rejected, missingSessions: [] }),
    audit.compared,
    audit.covered,
    audit.rejected,
  );
}

function migrateToV23({ getDb, setSchemaVersion } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  const audit = inspectSessionMessageRowsRetirement(db);
  if (audit.missing > 0) {
    const error = new Error(`session_message_rows has ${audit.missing} eligible row(s) not represented in conversation v2`);
    error.code = 'CTM_SESSION_MESSAGE_ROWS_NOT_MIGRATED';
    error.audit = audit;
    throw error;
  }
  const run = db.transaction(() => {
    for (const table of RETIRED_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    recordRetirement(db, audit);
  });
  if (typeof run.immediate === 'function') run.immediate();
  else run();
  if (typeof setSchemaVersion === 'function') setSchemaVersion(23);
  return audit;
}

function downV23() {
  throw new Error('session_message_rows retirement is irreversible; restore the pre-v23 backup');
}

module.exports = {
  RETIRED_TABLES,
  inspectSessionMessageRowsRetirement,
  migrateToV23,
  downV23,
};
