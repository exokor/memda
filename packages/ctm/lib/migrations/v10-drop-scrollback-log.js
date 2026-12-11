'use strict';

// Schema v10: Drop the dormant `scrollback_log` table.
//
// Scrollback moved off SQLite to per-session snapshot files
// (lib/scrollback-snapshot-store.js). The table was the last high-frequency
// per-session DB-lock writer; it is now written by nothing and read only by
// vestigial (table-existence-guarded) paths. Dropping it reclaims its rows
// (~tens of MB on an active install) and removes the table for good. Idempotent
// via DROP TABLE IF EXISTS. We do NOT VACUUM here — a full VACUUM on a large DB
// (esp. on network-synced storage) is expensive; the freed pages are reused.
//
// Extracted verbatim from db.js's inline migrateToV10 (per-version extraction).

function migrateToV10(deps) {
  const { getDb, setSchemaVersion } = deps;
  getDb().exec('DROP TABLE IF EXISTS scrollback_log');
  setSchemaVersion(10);
  console.log('[db] Schema migrated to v10 (dropped dormant scrollback_log; scrollback is now file-based)');
}

module.exports = { migrateToV10 };
