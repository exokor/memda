'use strict';

function _cleanIds(values) {
  return Array.from(new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean)));
}

function queryBroadcastPayloadRows(db, { fileIds = [], ctmIds = [] } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('queryBroadcastPayloadRows requires a SQLite connection');
  }

  const cleanFileIds = _cleanIds(fileIds);
  const cleanCtmIds = _cleanIds(ctmIds);
  let fileRows = [];
  let agentRows = [];
  let surfacePreferenceRows = [];

  if (cleanFileIds.length > 0) {
    const placeholders = cleanFileIds.map(() => '?').join(',');
    fileRows = db.prepare(
      `SELECT ctm_session_id, agent_session_id, jsonl_path, file_size, modified_at
         FROM agent_sessions
        WHERE ctm_session_id IN (${placeholders}) OR agent_session_id IN (${placeholders})
        ORDER BY modified_at DESC, created_at DESC`
    ).all(...cleanFileIds, ...cleanFileIds);
  }

  if (cleanCtmIds.length > 0) {
    const placeholders = cleanCtmIds.map(() => '?').join(',');
    agentRows = db.prepare(
      `SELECT * FROM agent_sessions
        WHERE ctm_session_id IN (${placeholders})
        ORDER BY ctm_session_id,
          COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
          updated_at DESC, created_at DESC`
    ).all(...cleanCtmIds);
    surfacePreferenceRows = db.prepare(
      `SELECT ctm_session_id, agent_type, surface, source, created_at, updated_at
         FROM session_surface_preferences
        WHERE ctm_session_id IN (${placeholders})`
    ).all(...cleanCtmIds);
  }

  return { fileRows, agentRows, surfacePreferenceRows };
}

module.exports = { queryBroadcastPayloadRows };
