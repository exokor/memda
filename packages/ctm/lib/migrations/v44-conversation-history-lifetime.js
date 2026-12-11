'use strict';

const { HISTORY_LIFETIME_COLUMN_SQL } = require('../conversation-session-generation-schema');

// Explicit offline writers prepare an existing old shape before their first write.
// Missing tables follow their existing fresh-schema paths; present IDs await ladder44.
function prepareHistoryLifetimeForOfflineWrite(db) {
  const columns = db.prepare('PRAGMA table_info(conversation_session_generation_v2)').all();
  if (columns.length > 0 && !columns.some(column => column.name === 'history_lifetime_id')) {
    upgradeConversationHistoryLifetime(db);
  }
}

// Row identity is independent of the ordering counter and the database epoch.
// Shared only by the versioned ladder and explicit offline backfill preparation.
function upgradeConversationHistoryLifetime(db) {
  db.transaction(() => {
    const columns = db.prepare('PRAGMA table_info(conversation_session_generation_v2)').all();
    if (!columns.some(column => column.name === 'history_lifetime_id')) {
      db.exec(`ALTER TABLE conversation_session_generation_v2 ADD COLUMN ${HISTORY_LIFETIME_COLUMN_SQL}`);
    }
    const malformed = `typeof(history_lifetime_id) != 'text' OR
      (history_lifetime_id != '' AND (length(history_lifetime_id) != 32 OR
        length(CAST(history_lifetime_id AS BLOB)) != 32 OR history_lifetime_id GLOB '*[^0-9a-f]*'))`;
    if (db.prepare(`SELECT 1 FROM conversation_session_generation_v2 WHERE ${malformed} LIMIT 1`).get()) {
      throw new Error('Malformed history lifetime metadata before v44 backfill');
    }
    db.prepare(`UPDATE conversation_session_generation_v2
      SET history_lifetime_id=lower(hex(randomblob(16))) WHERE history_lifetime_id=''`).run();
    if (db.prepare(`SELECT 1 FROM conversation_session_generation_v2
      WHERE (${malformed}) OR history_lifetime_id='' LIMIT 1`).get()) {
      throw new Error('Malformed history lifetime metadata after v44 backfill');
    }
  })();
}

// A failed BASE stamp can retry without rotating committed FIREHOSE IDs.
function migrateToV44({ getDb, setSchemaVersion } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  upgradeConversationHistoryLifetime(getDb());
  setSchemaVersion(44);
}

module.exports = { migrateToV44, upgradeConversationHistoryLifetime, prepareHistoryLifetimeForOfflineWrite };
