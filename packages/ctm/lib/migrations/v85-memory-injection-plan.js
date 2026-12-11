'use strict';

// v85 (packages/agent): the two PLAN-TELEMETRY
// columns the v76 `memory_injections` ledger did not carry:
//
//   * plan_outcome — the planner's own closed verdict for the turn (`PLAN_OUTCOMES`: planned,
//     declined, fallback_timeout, fallback_error, fallback_parse, planner_unavailable, planner_off),
//     or NULL for a row written before this feature. A short, fixed-vocabulary code: it names WHICH
//     path the turn took and never carries a prompt, a query, a planner query or a reason text (v76's
//     rule — the ledger stores ids, counts, closed codes and times only).
//   * planner_ms — the planner's own bounded measurement (an integer in [0, 60000], the same bound
//     lib/agent-memory-plan-fields.js#boundedPlannerMs admits), or NULL when no planner ran.
//
// NUMBERING (report). The CTM numbered ladder is FROZEN at v64 for this release line
// (packages/shared/release-schema.json `domains.ctm.versions`), so — exactly like v65..v84 — this module is
// ENSURE-ONLY: its caller is lib/storage/memory-injections-store.js#ensureOnce, on the SAME handle
// that just ran v76's `CREATE TABLE IF NOT EXISTS` (the db-owner writer path the ledger writes
// through), so this pass must stay AFTER v76's DDL. Idempotence is by construction: each column is
// added only when `PRAGMA table_info` does not already name it, so a re-run writes nothing.
//
// DOMAIN. `memory_injections` is classified 'firehose' in lib/db-domain-tables.js (v76's header) —
// the base task-manager.db file — so both columns are added on that same handle; ordinary columns copy
// with the table under lib/domain-split-migration.js's rowid copy.

// `ALTER TABLE ... ADD COLUMN` has no `IF NOT EXISTS` in SQLite, so the ensure reads the live column
// set first. One statement per column, each guarded, so a database that already took the step is left
// byte-for-byte alone. Neither column is TEXT-bearing free-form: `plan_outcome` is a closed code and
// `planner_ms` an integer (no text column is added).
const PLAN_COLUMNS = Object.freeze([
  { name: 'plan_outcome', ddl: 'ALTER TABLE memory_injections ADD COLUMN plan_outcome TEXT' },
  { name: 'planner_ms', ddl: 'ALTER TABLE memory_injections ADD COLUMN planner_ms INTEGER' },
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
 * The idempotent schema ensure over a LIVE handle. Adds each PLAN_COLUMNS column to
 * `memory_injections` only when the table exists and does not already carry it.
 *
 * @param {{getDb: () => import('better-sqlite3').Database}} deps
 * @returns {import('better-sqlite3').Database} the handle it ensured
 */
function ensureMemoryInjectionPlanSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v76 owns the table; a database that has never recorded an injection has nothing to widen, and the
  // next ensure — after v76's DDL on the same handle — adds the columns.
  if (!_tableExists(db, 'memory_injections')) return db;
  for (const column of PLAN_COLUMNS) {
    if (_hasColumn(db, 'memory_injections', column.name)) continue;
    db.exec(column.ddl);
  }
  return db;
}

module.exports = {
  ensureMemoryInjectionPlanSchema,
  PLAN_COLUMNS,
};
