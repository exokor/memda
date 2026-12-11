'use strict';

function _marks(values) {
  return values.map(() => '?').join(',');
}

function _tableExists(db, table) {
  return !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
  ).get(table);
}

function purgeLegacyRowsAndManifest(db, {
  sessionId,
  sourceIds,
  eventKeys,
}) {
  const hasRows = _tableExists(db, 'session_message_rows');
  const rowUuids = hasRows && sourceIds.length
    ? db.prepare(`SELECT message_uuid FROM session_message_rows WHERE ctm_session_id=?
      AND (message_uuid IN (${_marks(sourceIds)}) OR source_event_key IN (${_marks(eventKeys)}))`)
      .all(sessionId, ...sourceIds, ...eventKeys).map((row) => String(row.message_uuid))
    : [];
  let deleted = 0;
  if (rowUuids.length) {
    deleted += Number(db.prepare(`DELETE FROM session_message_rows WHERE ctm_session_id=?
      AND message_uuid IN (${_marks(rowUuids)})`).run(sessionId, ...rowUuids).changes || 0);
  }
  if (eventKeys.length && _tableExists(db, 'conversation_source_manifest')) {
    const rowClause = rowUuids.length ? ` OR row_uuid IN (${_marks(rowUuids)})` : '';
    deleted += Number(db.prepare(`DELETE FROM conversation_source_manifest
      WHERE source_event_key IN (${_marks(eventKeys)})${rowClause}`)
      .run(...eventKeys, ...rowUuids).changes || 0);
  }
  if (hasRows) {
    const rows = db.prepare(`SELECT id,message_index FROM session_message_rows WHERE ctm_session_id=?
      ORDER BY CASE WHEN order_key='' THEN printf('%020d',message_index) ELSE order_key END,message_uuid,id`)
      .all(sessionId);
    const update = db.prepare('UPDATE session_message_rows SET message_index=? WHERE id=?');
    const boundary = rows.findIndex((row, index) => Number(row.message_index) !== index);
    if (boundary >= 0) {
      for (let index = boundary; index < rows.length; index += 1) {
        update.run(-(index + 1), rows[index].id);
      }
      for (let index = boundary; index < rows.length; index += 1) {
        update.run(index, rows[index].id);
      }
    }
  }
  return deleted;
}

function countLegacyRows(db, sourceIds, eventKeys) {
  if (!sourceIds.length || !_tableExists(db, 'session_message_rows')) return 0;
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM session_message_rows
    WHERE message_uuid IN (${_marks(sourceIds)}) OR source_event_key IN (${_marks(eventKeys)})`)
    .get(...sourceIds, ...eventKeys)?.n || 0);
}

module.exports = { countLegacyRows, purgeLegacyRowsAndManifest };
