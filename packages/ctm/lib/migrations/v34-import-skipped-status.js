'use strict';

// v34 — transcript_files.status 'archived' -> 'import_skipped'.
// The old value meant "the importer skipped this giant file", which collides with the real archive
// states (source_archive_manifest.state 'archived'). Data-only, idempotent: a second run matches no rows.

function renameImportSkippedStatus(db) {
  if (!db) throw new TypeError('db is required');
  const table = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'transcript_files'").get();
  if (!table) return { changed: 0 };
  return { changed: db.prepare("UPDATE transcript_files SET status = 'import_skipped' WHERE status = 'archived'").run().changes };
}

function migrateToV34({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const { changed } = renameImportSkippedStatus(getDb());
  setSchemaVersion(34);
  log.log(`[db] Schema migrated to v34 (transcript_files status archived -> import_skipped, ${changed} rows)`);
}

module.exports = { renameImportSkippedStatus, migrateToV34 };
