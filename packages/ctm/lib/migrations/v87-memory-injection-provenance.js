'use strict';

// The PROVENANCE column the v76
// `memory_injections` ledger did not carry — `provenance_json`, one JSON entry per injected note
// (aligned index-for-index with `note_ids_json`), each `{leg, query_index, query_rank}`:
//
//   * leg         — the closed recall leg that produced the note ('planned' | 'lexical' | 'standing');
//   * query_index — the 0-based index of the planner query in THIS turn's query list whose result gave
//                   the note its merged (max) score, or NULL for the unplanned/standing legs;
//   * query_rank  — the note's 1-based position in that query's own result list (its search position on
//                   the lexical leg), or NULL for the standing leg.
//
// NO QUERY TEXT. Exactly like v76 (:12-16) and v85 (:6-9), the ledger stores ids, counts, closed codes
// and times only: the query TEXT is deliberately NOT a column — only the index that lets a reader JOIN
// the row back to the planner's own per-turn query list (not persisted anywhere yet; a follow-up).
// The store also refuses any field a caller grows beyond these three.
//
// NUMBERING (report). The CTM numbered ladder is FROZEN at v64 for this release line
// (packages/shared/release-schema.json `domains.ctm.versions`), so — exactly like v65..v86 — this module is
// ENSURE-ONLY: its caller is lib/storage/memory-injections-store.js#ensureOnce, on the SAME handle
// that just ran v76's `CREATE TABLE IF NOT EXISTS` and v85's guarded ALTERs (the db-owner writer path
// the ledger writes through), so this pass must stay AFTER both. Idempotence is by construction: the
// column is added only when `PRAGMA table_info` does not already name it, so a re-run writes nothing.
//
// DOMAIN. `memory_injections` is classified 'firehose' in lib/db-domain-tables.js (v76's header) —
// the base task-manager.db file — so the column is added on that same handle; an ordinary column copies
// with the table under lib/domain-split-migration.js's rowid copy.

// `ALTER TABLE ... ADD COLUMN` has no `IF NOT EXISTS` in SQLite, so the ensure reads the live column
// set first. One statement per column, each guarded, so a database that already took the step is left
// byte-for-byte alone. The column is NOT free-form text: the write boundary admits only the three
// bounded fields above (lib/agent-memory-plan-fields.js#boundedRecallProvenance), never a query.
const PROVENANCE_COLUMNS = Object.freeze([
  { name: 'provenance_json', ddl: 'ALTER TABLE memory_injections ADD COLUMN provenance_json TEXT' },
]);

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot) has nothing to alter
  }
}

function _hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row && row.name === column);
  } catch {
    return false; // expected: no such table on an old/partial database -> nothing to alter
  }
}

/**
 * The idempotent schema ensure over a LIVE handle. Adds each PROVENANCE_COLUMNS column to
 * `memory_injections` only when the table exists and does not already carry it.
 *
 * @param {{getDb: () => import('better-sqlite3').Database}} deps
 * @returns {import('better-sqlite3').Database} the handle it ensured
 */
function ensureMemoryInjectionProvenanceSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v76 owns the table; a database that has never recorded an injection has nothing to widen, and the
  // next ensure — after v76's DDL on the same handle — adds the column.
  if (!_tableExists(db, 'memory_injections')) return db;
  for (const column of PROVENANCE_COLUMNS) {
    if (_hasColumn(db, 'memory_injections', column.name)) continue;
    db.exec(column.ddl);
  }
  return db;
}

module.exports = {
  ensureMemoryInjectionProvenanceSchema,
  PROVENANCE_COLUMNS,
};
