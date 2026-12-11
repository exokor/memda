'use strict';

// The
// verifier-label column the v76 `memory_injections` ledger did not carry — `verifier_labels_json`, the
// per-note labels the pre-injection verifier assigned this turn, one `{id, label}` per SHOWN candidate in
// display order:
//
//   * id    — the candidate note id (≤ 64 chars, the same bound the shadow ids cross at);
//   * label — the verifier's own closed relevance label (relevant | partial | irrelevant | stale_or_wrong),
//             ≤ 32 chars (the longest is `stale_or_wrong`, 14).
//
// The column is what lets a turn that injected NOTHING (ledger row `arm='shadow'`, `notice_chars=0`) be
// attributed from one row instead of inferred: before this, the verifier parsed the labels into a Map and
// threw it away, so nobody could tell which label each WITHHELD note earned. NULL means no verdict ran
// (an explicit caller, no model seam, the flag off); an EMPTY JSON array means a verdict ran and labelled
// nothing (a fail-closed turn), which stays distinct from NULL. The `[memory-verifier]` console log line
// is deliberately NOT touched — it stays counts-only, never an id or a label (in that module).
//
// NUMBERING (report). The CTM numbered ladder is FROZEN at v64 for this release line
// (packages/shared/release-schema.json `domains.ctm.versions`), so — exactly like v65..v97 — this module
// is ENSURE-ONLY: its caller is lib/storage/memory-injections-store.js#ensureOnce, on the SAME handle
// that just ran v76's `CREATE TABLE IF NOT EXISTS` and v85/v87's guarded ALTERs (the db-owner writer path
// the ledger writes through), so this pass must stay AFTER all three. Idempotence is by construction: the
// column is added only when `PRAGMA table_info` does not already name it, so a re-run writes nothing.
// The number is this release line's own v99 (no v98 exists here; the ladder tolerates gaps — v18 is one), so
// a later re-import of the SAME feature merges as a no-op.
//
// DOMAIN. `memory_injections` is classified 'firehose' in lib/db-domain-tables.js (v76's header) — the
// base task-manager.db file — so the column is added on that same handle; an ordinary column copies with
// the table under lib/domain-split-migration.js's rowid copy.

// `ALTER TABLE ... ADD COLUMN` has no `IF NOT EXISTS` in SQLite, so the ensure reads the live column set
// first. One statement per column, each guarded, so a database that already took the step is left
// byte-for-byte alone. The column is NOT free-form text: the write boundary admits only a bounded array
// of `{id, label}` (lib/agent-memory-plan-fields.js#boundedVerifierLabels), never a note body, a prompt
// or the verifier's card text.
const VERIFIER_LABEL_COLUMNS = Object.freeze([
  { name: 'verifier_labels_json', ddl: 'ALTER TABLE memory_injections ADD COLUMN verifier_labels_json TEXT' },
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
 * The idempotent schema ensure over a LIVE handle. Adds each VERIFIER_LABEL_COLUMNS column to
 * `memory_injections` only when the table exists and does not already carry it.
 *
 * @param {{getDb: () => import('better-sqlite3').Database}} deps
 * @returns {import('better-sqlite3').Database} the handle it ensured
 */
function ensureMemoryInjectionVerifierLabelsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v76 owns the table; a database that has never recorded an injection has nothing to widen, and the
  // next ensure — after v76's DDL on the same handle — adds the column.
  if (!_tableExists(db, 'memory_injections')) return db;
  for (const column of VERIFIER_LABEL_COLUMNS) {
    if (_hasColumn(db, 'memory_injections', column.name)) continue;
    db.exec(column.ddl);
  }
  return db;
}

module.exports = {
  ensureMemoryInjectionVerifierLabelsSchema,
  VERIFIER_LABEL_COLUMNS,
};
