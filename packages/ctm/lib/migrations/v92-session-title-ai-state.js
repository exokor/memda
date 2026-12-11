'use strict';

// v92: the four AI-title
// bookkeeping columns on `ctm_sessions` — how many human prompts the last CTM AI title saw, how many
// CTM AI titles the session has had, how many attempts the current checkpoint has burned, and when the
// next attempt is due. The generator reads and writes them; this migration only adds the storage.
//
// RENUMBERED v91 -> v92 by the main merge: main's v91 is lib/migrations/v91-probe-receipts.js.
// This branch originally claimed v91.
//
// ENSURE-ONLY, LIKE v65/v80..v91 (the CTM numbered ladder is frozen at v64, packages/shared/release-schema.json):
// this module's caller is the boot ensures catalog (db/parts/05-migrate-to.js#_bootEnsuresCatalog), on
// the same flip-aware CORE handle `ctm_sessions` lives on (`ctm_sessions` is classified 'core' in
// lib/db-domain-tables.js, so the catalog passes writeLock.dbFor('ctm_sessions')). Idempotence is by
// construction: each column is added only when `PRAGMA table_info` does not already list it — SQLite has
// no `ADD COLUMN IF NOT EXISTS`, and a second boot therefore writes nothing at all.
//
// ONE LITERAL PER ALTER (never `${name}`-templated). tests/migrate-column-classes.test.js's guard
// reads each `ALTER TABLE <t> ADD COLUMN <c>` literal out of the migration file it is named in and
// requires the installer manifest to class that column; a template would hide every column from that
// guard (the same reason v89 spells its ALTERs out). The four statements are verbatim.

// The four columns, in the canonical order.
const SESSION_TITLE_AI_STATE_ALTERS = Object.freeze([
  'ALTER TABLE ctm_sessions ADD COLUMN title_ai_msg_count INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE ctm_sessions ADD COLUMN title_ai_generations INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE ctm_sessions ADD COLUMN title_ai_attempts INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE ctm_sessions ADD COLUMN title_ai_next_at TEXT',
]);

/** Whether `table` exists on `db` (a bare test handle may not have run the boot catalog yet). */
function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

/** Whether `table` already carries `column` (PRAGMA table_info). */
function _hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((col) => col.name === column);
}

/** ADD COLUMN only when the column is genuinely absent (the v24 pattern). */
function _addColumnIfMissing(db, table, column, alterSql) {
  if (_tableExists(db, table) && !_hasColumn(db, table, column)) db.prepare(alterSql).run();
}

/**
 * Ensure the four AI-title bookkeeping columns exist on `ctm_sessions`. Idempotent: each column is
 * added only when `PRAGMA table_info` lacks it, so a second boot is a no-op.
 *
 * @param {{getDb:() => import('better-sqlite3').Database, log?: object}} deps the boot catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the ALTERs ran on
 */
function ensureSessionTitleAiStateSchema({ getDb, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  _addColumnIfMissing(db, 'ctm_sessions', 'title_ai_msg_count', SESSION_TITLE_AI_STATE_ALTERS[0]);
  _addColumnIfMissing(db, 'ctm_sessions', 'title_ai_generations', SESSION_TITLE_AI_STATE_ALTERS[1]);
  _addColumnIfMissing(db, 'ctm_sessions', 'title_ai_attempts', SESSION_TITLE_AI_STATE_ALTERS[2]);
  _addColumnIfMissing(db, 'ctm_sessions', 'title_ai_next_at', SESSION_TITLE_AI_STATE_ALTERS[3]);
  log.log('[db] session-title AI state columns ensured (v92)');
  return db;
}

module.exports = {
  ensureSessionTitleAiStateSchema,
  SESSION_TITLE_AI_STATE_ALTERS,
};
