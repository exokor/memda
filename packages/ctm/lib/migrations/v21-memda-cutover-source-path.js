'use strict';

// The Memda v2 cutover row (conversation_session_cutover_v2) gains a `source_path` column
// recording the realpath this generation is importing from, so a different file sharing the same
// sessionId/sourceId (for example a legacy `<id>.jsonl` and a `memda-<id>.jsonl`, both resolving
// to sourceId `memda:<id>`) can never silently reset an in-progress generation.
//
// db.js already ensures conversation_session_cutover_v2 unconditionally on every boot, BEFORE
// the migration ladder runs (see _runMigrationsInner's ensureMemdaHistoryCutoverV2(getDb())
// call, which precedes migrateSchemaIfNeeded()). So by the time this migration runs the table
// always exists; a fresh install's CREATE TABLE already includes source_path (see
// lib/memda-history-cutover-v2.js's schema), so the ALTER below is a no-op there and only does
// real work on a database that reached the table's old (pre-source_path) shape.
function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function _hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((col) => col.name === column);
}

function migrateToV21({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  if (_tableExists(db, 'conversation_session_cutover_v2')
      && !_hasColumn(db, 'conversation_session_cutover_v2', 'source_path')) {
    db.prepare(
      "ALTER TABLE conversation_session_cutover_v2 ADD COLUMN source_path TEXT NOT NULL DEFAULT ''",
    ).run();
  }
  setSchemaVersion(21);
  log.log('[db] Schema migrated to v21 (Memda import cutover source-path authority column)');
}

module.exports = { migrateToV21 };
