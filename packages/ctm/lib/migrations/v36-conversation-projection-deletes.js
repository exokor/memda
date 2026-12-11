'use strict';

// v36: durable delete log + store epoch
// for the CTM conversation change feed. conversation_projection_deletes_v2 records
// hard deletes (session delete saga, prompt purge) that would otherwise remove the
// outbox rows a subscriber needs; conversation_store_epoch_v2 carries a one-time
// random epoch so a subscriber can detect a store rebuild. Both live in the
// firehose file with the rest of the conversation_*_v2 tables.
function migrateToV36({ getDb, setSchemaVersion } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_projection_deletes_v2 (
      delete_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT NOT NULL,
      stable_key    TEXT,
      deleted_at_ms INTEGER NOT NULL,
      published_at_ms INTEGER
    ) STRICT;

    CREATE INDEX IF NOT EXISTS conversation_projection_deletes_v2_pending
      ON conversation_projection_deletes_v2(published_at_ms, delete_id);

    CREATE TABLE IF NOT EXISTS conversation_store_epoch_v2 (
      id    INTEGER PRIMARY KEY CHECK (id = 1),
      epoch TEXT NOT NULL
    ) STRICT;

    INSERT INTO conversation_store_epoch_v2(id, epoch)
      VALUES (1, lower(hex(randomblob(16))))
      ON CONFLICT(id) DO NOTHING;
  `);
  setSchemaVersion(36);
  console.log('[db] Schema migrated to v36 (conversation projection delete log + store epoch)');
}

module.exports = { migrateToV36 };
