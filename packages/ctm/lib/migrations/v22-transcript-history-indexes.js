'use strict';

// The transcript table is ensured before the version ladder. Keep new index DDL
// here so opening a history reader never performs schema work. The boot ensure also
// supports installations where the v18 domain split intentionally remains pending.
function migrateToV22({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') {
    throw new TypeError('migration database and version owner are required');
  }
  ensureTranscriptHistoryIndexes(getDb());
  setSchemaVersion(22);
  log.log('[db] Schema migrated to v22 (indexed transcript history windows)');
}

function ensureTranscriptHistoryIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_transcript_events_agent_history
      ON transcript_events(agent_session_id, COALESCE(timestamp, ''), seq, id);
    CREATE INDEX IF NOT EXISTS idx_transcript_events_ctm_history
      ON transcript_events(ctm_session_id, COALESCE(timestamp, ''), agent_session_id, seq, id);
  `);
}

module.exports = { migrateToV22, ensureTranscriptHistoryIndexes };
