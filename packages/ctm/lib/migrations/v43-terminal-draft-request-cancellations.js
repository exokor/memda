'use strict';

function migrateToV43({ getDb, setSchemaVersion }) {
  const db = getDb();
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS terminal_draft_request_cancellations (
      session_id TEXT NOT NULL REFERENCES ctm_sessions(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      cancelled_at_ms INTEGER NOT NULL CHECK(cancelled_at_ms >= 0),
      PRIMARY KEY(session_id, request_id)
    ) STRICT;`);
    const columns = new Set(db.prepare('PRAGMA table_info(media_journal_applied)').all().map(column => column.name));
    for (const column of ['request_session_id', 'request_id']) {
      if (!columns.has(column)) db.exec(`ALTER TABLE media_journal_applied ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
  })();
  // The BASE version stamp follows the committed CORE schema when domains are split.
  setSchemaVersion(43);
}

module.exports = { migrateToV43 };
