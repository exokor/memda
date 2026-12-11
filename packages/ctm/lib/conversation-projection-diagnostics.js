'use strict';

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch {
    return false;
  }
}

function _scalar(db, sql) {
  try { return Number(db.prepare(sql).get()?.n || 0); }
  catch { return 0; }
}

function readConversationProjectionDiagnostics(db) {
  const required = [
    'conversation_text_items_v2',
    'conversation_item_placement_v2',
    'conversation_ingest_cursor_v2',
    'conversation_session_generation_v2',
  ];
  if (!required.every((table) => _tableExists(db, table))) {
    return {
      available: false, degraded: true, affectedSessions: 0, checks: {},
      fixAction: 'Run CTM database migrations, then restart the primary.',
    };
  }
  const checks = {
    orphanPlacement: _scalar(db, `SELECT COUNT(DISTINCT p.session_id) AS n
      FROM conversation_item_placement_v2 p
      LEFT JOIN conversation_text_items_v2 i ON i.stable_key=p.stable_key
      WHERE i.stable_key IS NULL`),
    invalidDurableKind: _scalar(db, `SELECT COUNT(DISTINCT session_id) AS n
      FROM conversation_text_items_v2
      WHERE kind NOT IN ('user_prompt','assistant_final',
                         'assistant_progress_summary','assistant_context_summary')`),
    duplicateVisiblePosition: _scalar(db, `SELECT COUNT(*) AS n FROM (
      SELECT session_id,position_key FROM conversation_item_placement_v2
      WHERE visible=1 GROUP BY session_id,position_key HAVING COUNT(*)>1
    )`),
    failedCutover: _tableExists(db, 'conversation_session_cutover_v2')
      ? _scalar(db, `SELECT COUNT(*) AS n FROM conversation_session_cutover_v2 WHERE state='failed'`)
      : 0,
  };
  const affectedSessions = Math.max(...Object.values(checks), 0);
  return {
    available: true,
    degraded: affectedSessions > 0,
    affectedSessions,
    checks,
    fixAction: affectedSessions ? 'Resume failed v2 imports and repair projection integrity.' : '',
  };
}

module.exports = { readConversationProjectionDiagnostics };
