'use strict';

// Four columns on ctm_sessions that record
// the OUTCOME of mirroring a CTM title back to the owning coding-agent provider (the code that
// consumes these through db.js's setSessionTitleMirror/getSessionTitleMirror). Kept as
// plain TEXT/DEFAULT '' (never NULL, except title_mirror_at which is unset until the
// first mirror attempt) so a row with no mirror history reads back as an empty-but-valid
// object rather than needing null-guards at every call site — same shape convention as
// the title_status_reason columns added earlier on this table.
function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function _hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((col) => col.name === column);
}

function _addColumnIfMissing(db, table, column, columnSql) {
  if (_tableExists(db, table) && !_hasColumn(db, table, column)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${columnSql}`).run();
  }
}

function migrateToV24({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  _addColumnIfMissing(db, 'ctm_sessions', 'title_mirror_state', "title_mirror_state TEXT NOT NULL DEFAULT ''");
  _addColumnIfMissing(db, 'ctm_sessions', 'title_mirror_error', "title_mirror_error TEXT NOT NULL DEFAULT ''");
  _addColumnIfMissing(db, 'ctm_sessions', 'title_mirror_value', "title_mirror_value TEXT NOT NULL DEFAULT ''");
  _addColumnIfMissing(db, 'ctm_sessions', 'title_mirror_at', 'title_mirror_at TEXT');
  setSchemaVersion(24);
  log.log('[db] Schema migrated to v24 (session title-mirror outcome columns)');
}

module.exports = { migrateToV24 };
