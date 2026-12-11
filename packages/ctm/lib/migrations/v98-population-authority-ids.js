'use strict';

// The AUTHORITY coordinator-id list a stored population assignment was written with, kept
// verbatim in a NEW nullable column so a LOCAL machine-id re-key can never fork the assignment's
// identity.
//
// WHY A NEW COLUMN. A local machine-id re-key rewrites `population_assignment.coordinator_ids_json`
// in place and keeps `authority_revision` (lib/storage/hub-role-store.js#rekeyCoordinatorIds). The digest
// every machine compares is computed from that rewritten list, so two machines at the same authority
// revision end up with DIFFERENT digests whenever one of them learned an alias the other had not, and
// the interest check (lib/population-runtime.js) then refuses `population_assignment_mismatch` forever.
// `authority_coordinator_ids_json` is the list as the AUTHORITY wrote it: a re-key never touches it, so
// the digest derived from it is the same on every machine at a given revision.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is frozen at v61
// (packages/shared/release-schema.json `domains.ctm.versions`) and this ships exactly the way
// v92/v93/v95/v97 do: the DDL lives in lib/migrations/** — the sanctioned home for DDL outside the
// runner (lint/ddl-outside-runner.config.json) — and it is reached on the boot ensures catalog
// (db/parts/05-migrate-to.js, label `population-authority-ids`, AFTER the `hub-role-schema` entry that
// creates `population_assignment`) and again on the hub-role store's own first use
// (lib/storage/hub-role-store.js#ensureHubRole). A store-only caller that never boots still grows the
// column, exactly the v97 pattern.
//
// GUARDED DDL. `ALTER TABLE ... ADD COLUMN` has no `IF NOT EXISTS` in SQLite, so the column arrives as
// a PRAGMA-guarded ALTER: a table that already owns it is skipped byte-for-byte, and a handle with no
// `population_assignment` table at all (a fresh database whose hub-role DDL has not run yet) is left
// untouched on the ALTER pass — its own ensure runs immediately before this one.
//
// NULL MEANS LEGACY. A row written before this migration reads as "the authority list equals the
// working list": the name for a row that was never forkable, which is exactly today's behavior. There
// is deliberately NO backfill from the alias table — the inverse mapping is ambiguous (one machine
// can hold several prior ids for one successor), so a guessed authority list would be a fork of its own.

// The one nullable column this migration adds. TEXT, no default and no NOT NULL: NULL is the legacy
// sentinel, never a partial write.
const AUTHORITY_COORDINATOR_IDS_COLUMN = 'authority_coordinator_ids_json';

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot) has nothing to alter
  }
}

function _tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false; // expected: no such table on an old/partial database -> nothing to alter
  }
}

/**
 * Ensure `population_assignment` carries the nullable `authority_coordinator_ids_json` column.
 * Idempotent: the PRAGMA guard skips a database that already owns the column, so a second call (a
 * re-run, a restored snapshot, a second boot) writes nothing.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the store/boot getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensurePopulationAuthorityIdsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  const table = 'population_assignment';
  if (_tableExists(db, table) && !_tableHasColumn(db, table, AUTHORITY_COORDINATOR_IDS_COLUMN)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${AUTHORITY_COORDINATOR_IDS_COLUMN} TEXT`);
  }
  return db;
}

module.exports = {
  ensurePopulationAuthorityIdsSchema,
  AUTHORITY_COORDINATOR_IDS_COLUMN,
};
