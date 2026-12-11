'use strict';

const cacheByDb = new WeakMap();

function _dataVersion(db) {
  const value = db.pragma('data_version', { simple: true });
  return Math.max(0, Number(value) || 0);
}

function querySessionSearchStatus(db, model = '') {
  if (!db) throw new Error('querySessionSearchStatus requires a database');
  let normalizedModel = String(model || '');
  if (!normalizedModel) {
    try {
      normalizedModel = String(db.prepare(`
        SELECT model FROM embedding_map
        WHERE entity_type = 'session_analysis'
        GROUP BY model ORDER BY COUNT(*) DESC, model LIMIT 1
      `).get()?.model || '');
    } catch {}
  }
  const dataVersion = _dataVersion(db);
  const cached = cacheByDb.get(db);
  if (cached && cached.dataVersion === dataVersion && cached.model === normalizedModel) {
    return { ...cached.value, cacheHit: true, dataVersion };
  }

  const row = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM session_analyses) AS total_sessions,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_analyses_fts') AS has_analysis_fts,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_messages_fts') AS has_message_fts,
      (SELECT COUNT(*) FROM embedding_map WHERE entity_type = 'session_analysis' AND model = ?) AS embedded_sessions
  `).get(normalizedModel) || {};
  const embeddedSessions = Math.max(0, Number(row.embedded_sessions) || 0);
  const value = {
    totalSessions: Math.max(0, Number(row.total_sessions) || 0),
    fts5: !!row.has_analysis_fts,
    messageFts: !!row.has_message_fts,
    embeddingModel: normalizedModel || null,
    embeddedSessions,
    // Truthful status for the semantic-search leg specifically — callers
    // (apiAiSearch's semantic branch, searchSessionVectors) already guard on
    // embeddedSessions <= 0 and return { rows: [] } as a no-op; this field lets
    // UI/status consumers say WHY instead of silently implying a capability
    // that isn't there yet (search surfaces must not imply semantic
    // capability they don't have).
    semantic: {
      available: embeddedSessions > 0,
      embeddedSessions,
      reason: embeddedSessions > 0 ? null : 'no_embedded_sessions',
    },
  };
  cacheByDb.set(db, { dataVersion, model: normalizedModel, value });
  return { ...value, cacheHit: false, dataVersion };
}

module.exports = { querySessionSearchStatus };
