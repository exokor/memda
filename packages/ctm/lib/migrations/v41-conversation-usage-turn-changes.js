'use strict';

// Durable conversation turn-change outbox schema for usage attribution.
// Event production is owned by a later change.
function migrateToV41({ getDb, setSchemaVersion } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_usage_turn_changes_v1 (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      turn_id TEXT,
      change_kind TEXT NOT NULL CHECK (change_kind IN ('insert', 'reown', 'rekey', 'remove', 'snapshot', 'purge')),
      conversation_epoch TEXT NOT NULL,
      committed_at_ms INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS conversation_usage_turn_changes_v1_session_event
      ON conversation_usage_turn_changes_v1(session_id, event_id);
  `);
  setSchemaVersion(41);
}

module.exports = { migrateToV41 };
