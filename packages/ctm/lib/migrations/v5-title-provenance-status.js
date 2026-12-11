'use strict';

// Schema v5: Add observable title provenance/status fields.
//
// These are additive and nullable/default-empty so existing databases and old
// rows remain valid. ctm_sessions.title/user_renamed keep their old contract.
//
// Extracted verbatim from db.js's inline migrateToV5 (per-version extraction).

function migrateToV5(deps) {
  const { getDb, setSchemaVersion } = deps;
  const d = getDb();
  const addColIfMissing = (table, col, type) => {
    const cols = d.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.find(c => c.name === col)) {
      d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
    }
  };
  addColIfMissing('ctm_sessions', 'title_source', "TEXT DEFAULT ''");
  addColIfMissing('ctm_sessions', 'title_status', "TEXT DEFAULT ''");
  addColIfMissing('ctm_sessions', 'title_status_reason', "TEXT DEFAULT ''");
  addColIfMissing('ctm_sessions', 'title_updated_at', 'TEXT');
  setSchemaVersion(5);
  console.log('[db] Schema migrated to v5 (title provenance/status)');
}

module.exports = { migrateToV5 };
