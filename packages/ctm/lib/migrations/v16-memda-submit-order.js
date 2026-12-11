'use strict';

const { ensureConversationKernelTables } = require('../conversation-source-registry');

const MIGRATION_KEY = 'memda-submit-order-v2';

function _state(db) {
  return db.prepare('SELECT * FROM conversation_migration_state WHERE provider=?').get(MIGRATION_KEY) || null;
}

function _writeState(db, values = {}) {
  db.prepare(`
    INSERT INTO conversation_migration_state
      (provider, phase, cursor, compared_count, accepted_count, error_count,
       last_error, completed_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(provider) DO UPDATE SET
      phase=excluded.phase, cursor=excluded.cursor,
      compared_count=excluded.compared_count,
      accepted_count=excluded.accepted_count,
      error_count=excluded.error_count,
      last_error=excluded.last_error,
      completed_at=excluded.completed_at,
      updated_at=datetime('now')
  `).run(
    MIGRATION_KEY,
    String(values.phase || 'repair'),
    String(values.cursor || ''),
    Number(values.comparedCount || 0),
    Number(values.acceptedCount || 0),
    Number(values.errorCount || 0),
    String(values.lastError || ''),
    values.completedAt || null,
  );
}

function _candidateSessions(db, cursor, limit) {
  return db.prepare(`
    SELECT s.canonical_session_id AS session_id
      FROM conversation_source_manifest live
      JOIN conversation_source_manifest canonical
        ON canonical.source_id=live.source_id
       AND canonical.generation=live.generation
       AND canonical.source_event_key='ctm-jsonl:provider:' || substr(live.source_event_key, length('live-submit:provider:') + 1)
      JOIN conversation_sources s ON s.source_id=live.source_id
      JOIN session_message_rows r
        ON r.ctm_session_id=s.canonical_session_id AND r.message_uuid=live.row_uuid
     WHERE live.source_event_key LIKE 'live-submit:provider:%'
       AND live.projection_authority=0
       AND canonical.projection_authority=1
       AND canonical.tombstone=0
       AND live.semantic_message_key!=''
       AND live.semantic_message_key=canonical.semantic_message_key
       AND live.row_uuid!=''
       AND live.row_uuid=canonical.row_uuid
       AND s.canonical_session_id>?
       AND (r.source_event_key!=canonical.source_event_key OR r.order_key!=canonical.provider_order_key)
     GROUP BY s.canonical_session_id
     ORDER BY s.canonical_session_id
     LIMIT ?
  `).all(String(cursor || ''), limit).map((row) => String(row.session_id));
}

function _reindexDense(db, sessionId) {
  const rows = db.prepare(`
    SELECT id, message_index FROM session_message_rows
     WHERE ctm_session_id=?
     ORDER BY CASE WHEN order_key='' THEN printf('%020d', message_index) ELSE order_key END,
       message_uuid, id
  `).all(sessionId);
  const boundary = rows.findIndex((row, index) => Number(row.message_index) !== index);
  if (boundary < 0) return 0;
  const update = db.prepare('UPDATE session_message_rows SET message_index=? WHERE id=?');
  for (let index = boundary; index < rows.length; index += 1) update.run(-(index + 1), rows[index].id);
  for (let index = boundary; index < rows.length; index += 1) update.run(index, rows[index].id);
  return rows.length - boundary;
}

function _repairSession(db, sessionId) {
  const candidates = db.prepare(`
    SELECT r.id, canonical.source_id, canonical.generation,
           canonical.source_event_key, canonical.semantic_message_key,
           canonical.provider_order_key
      FROM conversation_source_manifest live
      JOIN conversation_source_manifest canonical
        ON canonical.source_id=live.source_id
       AND canonical.generation=live.generation
       AND canonical.source_event_key='ctm-jsonl:provider:' || substr(live.source_event_key, length('live-submit:provider:') + 1)
      JOIN conversation_sources s ON s.source_id=live.source_id
      JOIN session_message_rows r
        ON r.ctm_session_id=s.canonical_session_id AND r.message_uuid=live.row_uuid
     WHERE s.canonical_session_id=?
       AND live.source_event_key LIKE 'live-submit:provider:%'
       AND live.projection_authority=0
       AND canonical.projection_authority=1
       AND canonical.tombstone=0
       AND live.semantic_message_key!=''
       AND live.semantic_message_key=canonical.semantic_message_key
       AND live.row_uuid!=''
       AND live.row_uuid=canonical.row_uuid
       AND (r.source_event_key!=canonical.source_event_key OR r.order_key!=canonical.provider_order_key)
  `).all(sessionId);
  if (!candidates.length) return { repaired: 0, rowsReindexed: 0 };
  const updateRow = db.prepare(`UPDATE session_message_rows
    SET source_id=?, source_generation=?, source_event_key=?, semantic_message_key=?, order_key=?
    WHERE id=?`);
  const tombstoneLive = db.prepare(`UPDATE conversation_source_manifest
    SET tombstone=1, updated_at=datetime('now')
    WHERE source_id=? AND generation=?
      AND source_event_key='live-submit:provider:' || substr(?, length('ctm-jsonl:provider:') + 1)`);
  for (const candidate of candidates) {
    updateRow.run(
      candidate.source_id,
      candidate.generation,
      candidate.source_event_key,
      candidate.semantic_message_key,
      candidate.provider_order_key,
      candidate.id,
    );
    tombstoneLive.run(candidate.source_id, candidate.generation, candidate.source_event_key);
  }
  const rowsReindexed = _reindexDense(db, sessionId);
  const prior = db.prepare(`SELECT projection_epoch, ordering_epoch
    FROM conversation_projection_state WHERE ctm_session_id=?`).get(sessionId) || {};
  const projectionEpoch = Number(prior.projection_epoch || 0) + 1;
  const orderingEpoch = Number(prior.ordering_epoch || 0) + 1;
  db.prepare(`
    INSERT INTO conversation_projection_state
      (ctm_session_id, projection_epoch, ordering_epoch, state, last_error, updated_at)
    VALUES (?, ?, ?, 'catching_up', '', datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      projection_epoch=excluded.projection_epoch,
      ordering_epoch=excluded.ordering_epoch,
      state='catching_up', last_error='', updated_at=datetime('now')
  `).run(sessionId, projectionEpoch, orderingEpoch);
  const stats = db.prepare(`SELECT COALESCE(MAX(id),0) AS hwm,
    COALESCE(MAX(message_index),-1) AS max_index, COALESCE(MAX(timestamp),'') AS latest_timestamp
    FROM session_message_rows WHERE ctm_session_id=?`).get(sessionId) || {};
  db.prepare(`
    INSERT INTO conversation_update_outbox
      (ctm_session_id, latest_row_hwm, latest_message_index, latest_timestamp,
       projection_epoch, reason, committed_at, published_at, attempts)
    VALUES (?, ?, ?, ?, ?, 'memda-submit-order-v2', datetime('now'), NULL, 0)
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      latest_row_hwm=excluded.latest_row_hwm,
      latest_message_index=excluded.latest_message_index,
      latest_timestamp=excluded.latest_timestamp,
      projection_epoch=excluded.projection_epoch,
      reason=excluded.reason, committed_at=excluded.committed_at, published_at=NULL
  `).run(sessionId, Number(stats.hwm || 0), Number(stats.max_index ?? -1), String(stats.latest_timestamp || ''), projectionEpoch);
  return { repaired: candidates.length, rowsReindexed };
}

function getMemdaSubmitOrderMigrationStatus(db) {
  ensureConversationKernelTables(db);
  const state = _state(db);
  const unresolved = Number(db.prepare(`
    SELECT COUNT(*) AS n FROM conversation_source_manifest live
    JOIN conversation_source_manifest canonical
      ON canonical.source_id=live.source_id AND canonical.generation=live.generation
     AND canonical.source_event_key='ctm-jsonl:provider:' || substr(live.source_event_key, length('live-submit:provider:') + 1)
    JOIN conversation_sources s ON s.source_id=live.source_id
    JOIN session_message_rows r ON r.ctm_session_id=s.canonical_session_id AND r.message_uuid=live.row_uuid
    WHERE live.source_event_key LIKE 'live-submit:provider:%'
      AND live.projection_authority=0 AND canonical.projection_authority=1
      AND canonical.tombstone=0 AND live.semantic_message_key!=''
      AND live.semantic_message_key=canonical.semantic_message_key
      AND live.row_uuid!='' AND live.row_uuid=canonical.row_uuid
      AND (r.source_event_key!=canonical.source_event_key OR r.order_key!=canonical.provider_order_key)
  `).get()?.n || 0);
  const ambiguous = Number(db.prepare(`
    SELECT COUNT(*) AS n FROM conversation_source_manifest live
    JOIN conversation_sources s ON s.source_id=live.source_id
    WHERE live.source_event_key LIKE 'live-submit:provider:%'
      AND live.projection_authority=0 AND live.tombstone=0
      AND NOT EXISTS (
        SELECT 1 FROM conversation_source_manifest canonical
        WHERE canonical.source_id=live.source_id AND canonical.generation=live.generation
          AND canonical.source_event_key='ctm-jsonl:provider:' || substr(live.source_event_key, length('live-submit:provider:') + 1)
          AND canonical.projection_authority=1 AND canonical.tombstone=0
          AND canonical.semantic_message_key=live.semantic_message_key
          AND canonical.row_uuid=live.row_uuid
      )
  `).get()?.n || 0);
  return {
    key: MIGRATION_KEY,
    phase: state?.phase || 'pending',
    complete: !!state?.completed_at,
    compared: Number(state?.compared_count || 0),
    repaired: Number(state?.accepted_count || 0),
    errors: Number(state?.error_count || 0),
    unresolved,
    ambiguous,
  };
}

function runMemdaSubmitOrderMigration(db, options = {}) {
  ensureConversationKernelTables(db);
  if (process.env.CTM_CONVERSATION_ORDER_REPAIR === '0') {
    return { ...getMemdaSubmitOrderMigrationStatus(db), paused: true };
  }
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 25));
  const state = _state(db) || {};
  if (state.completed_at) return getMemdaSubmitOrderMigrationStatus(db);
  const cursor = String(state.cursor || '');
  const sessions = _candidateSessions(db, cursor, limit);
  let repaired = 0;
  let rowsReindexed = 0;
  const transaction = db.transaction(() => {
    for (const sessionId of sessions) {
      const result = _repairSession(db, sessionId);
      repaired += result.repaired;
      rowsReindexed += result.rowsReindexed;
    }
  });
  transaction();
  const comparedCount = Number(state.compared_count || 0) + sessions.length;
  const acceptedCount = Number(state.accepted_count || 0) + repaired;
  const nextCursor = sessions.length ? sessions[sessions.length - 1] : cursor;
  const remaining = _candidateSessions(db, nextCursor, 1).length;
  const ambiguous = getMemdaSubmitOrderMigrationStatus(db).ambiguous;
  const completedAt = remaining === 0 && ambiguous === 0 ? new Date().toISOString() : null;
  _writeState(db, {
    phase: completedAt ? 'complete' : (ambiguous ? 'degraded' : 'repair'),
    cursor: nextCursor,
    comparedCount,
    acceptedCount,
    completedAt,
  });
  return {
    ...getMemdaSubmitOrderMigrationStatus(db),
    batchSessions: sessions.length,
    batchRepaired: repaired,
    rowsReindexed,
  };
}

module.exports = {
  MIGRATION_KEY,
  getMemdaSubmitOrderMigrationStatus,
  runMemdaSubmitOrderMigration,
};
