'use strict';

// The four
// columns the v76 `memory_injections` ledger did not carry, so a turn can say WHERE its recall time went
// and WHY it delivered nothing:
//
//   * `retrieval_ms`    — wall ms the recall LEGS took (`_recallLegs`, before the verifier); NULL = not
//                         measured (an old row);
//   * `verifier_ms`     — wall ms the pre-injection verifier took; NULL = the verifier did not run;
//   * `candidate_count` — the notes that ENTERED the verifier, BEFORE the keep cap; NULL = not measured;
//   * `empty_reason`    — a literal of the CLOSED recall-reason vocabulary (planner_declined |
//                         verifier_withheld | no_candidates | no_signal_terms | budget_omitted |
//                         candidates_withheld); NULL on a delivered row.
//
// Every column is NULLABLE and each is bounded at the write boundary
// (lib/agent-memory-plan-fields.js#boundedStageMs / #boundedEmptyReason), never free text: no prompt,
// no query, no note body. The `[memory-verifier]` console log line is not touched by this improvement.
//
// NUMBERING (report). The CTM numbered ladder is FROZEN at v64 for this release line
// (packages/shared/release-schema.json `domains.ctm.versions`), so — exactly like v65..v99 — this module
// is ENSURE-ONLY: its caller is lib/storage/memory-injections-store.js#ensureOnce, on the SAME handle
// that just ran v76's `CREATE TABLE IF NOT EXISTS` and v85/v87/v99's guarded ALTERs (the db-owner writer
// path the ledger writes through), so this pass must stay AFTER all four. Idempotence is by
// construction: each column is added only when `PRAGMA table_info` does not already name it, so a
// re-run writes nothing. The number is the tools repo's own v100 (the latest on base is
// v97-program-followups.js; the ladder tolerates gaps — v18 and v98 are others), so a later tools -> oss
// tree export of the SAME feature merges as a no-op.
//
// DOMAIN. `memory_injections` is classified 'firehose' in lib/db-domain-tables.js (v76's header) — the
// base task-manager.db file — so the columns are added on that same handle; an ordinary column copies
// with the table under lib/domain-split-migration.js's rowid copy.

// `ALTER TABLE ... ADD COLUMN` has no `IF NOT EXISTS` in SQLite, so the ensure reads the live column set
// first. One statement per column, each guarded, so a database that already took the step is left
// byte-for-byte alone.
const STAGE_TIMING_COLUMNS = Object.freeze([
  { name: 'retrieval_ms', ddl: 'ALTER TABLE memory_injections ADD COLUMN retrieval_ms INTEGER' },
  { name: 'verifier_ms', ddl: 'ALTER TABLE memory_injections ADD COLUMN verifier_ms INTEGER' },
  { name: 'candidate_count', ddl: 'ALTER TABLE memory_injections ADD COLUMN candidate_count INTEGER' },
  { name: 'empty_reason', ddl: 'ALTER TABLE memory_injections ADD COLUMN empty_reason TEXT' },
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
 * The idempotent schema ensure over a LIVE handle. Adds each STAGE_TIMING_COLUMNS column to
 * `memory_injections` only when the table exists and does not already carry it.
 *
 * @param {{getDb: () => import('better-sqlite3').Database}} deps
 * @returns {import('better-sqlite3').Database} the handle it ensured
 */
function ensureMemoryInjectionStageTimingSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v76 owns the table; a database that has never recorded an injection has nothing to widen, and the
  // next ensure — after v76's DDL on the same handle — adds the columns.
  if (!_tableExists(db, 'memory_injections')) return db;
  for (const column of STAGE_TIMING_COLUMNS) {
    if (_hasColumn(db, 'memory_injections', column.name)) continue;
    db.exec(column.ddl);
  }
  return db;
}

module.exports = {
  ensureMemoryInjectionStageTimingSchema,
  STAGE_TIMING_COLUMNS,
};
