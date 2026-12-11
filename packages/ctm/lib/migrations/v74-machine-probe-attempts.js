'use strict';

// The two columns
// that make a probe ATTEMPT a stored fact — `machines.last_attempt_at` and `machines.last_probe_code`.
//
// WHY THEY EXIST. `machines.health`/`last_seen_at` only ever carried the SUCCESS side of a probe: a row
// whose box has never answered kept `last_seen_at = 0` and, because the sweep's miss branch required
// `lastSeenAt > 0` before it would say `unreachable` (01-probe-agent.js), kept whatever verdict it was
// seeded with (`unknown`) for ever. This is the phone consequence: a registered box that had never
// answered was indistinguishable from one the hub had not probed yet. With the attempt stamped
// separately, "we tried, at T, and the code was X" is readable, and a never-seen row can leave
// `unknown` on a FAILED attempt instead of waiting for a success that never comes.
//
// SHAPE — ENSURE-ONLY, no ladder step (v63/v66/v67/v68/v72's choice; the ctm ladder is frozen at v61 in
// packages/shared/release-schema.json). SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so each add is
// guarded by its own PRAGMA read and the handle is remembered (WeakSet) so the guard runs once per
// connection rather than once per probe. `DEFAULT 0` / `DEFAULT ''` are constants, which SQLite's
// non-constant-default restriction for ADD COLUMN requires.
//
// NOT LISTED IN lib/db-schema-source-files.js, deliberately: that list is the CREATE TABLE census
// (tests/migrate-column-classes.test.js sweeps for a real CREATE TABLE), and this file only ALTERs a
// table v1 already owns. Nothing calls it at boot; the ONE caller is
// db/parts/14-record-sync.js#recordMachineProbe, immediately before the UPDATE that writes them.
//
// Idempotent by construction: a re-run (restored snapshot, partially upgraded file, or a database that
// already took this step) reads the column present and writes nothing.

// Ordered so a failure leaves an obvious half-applied state rather than a silent one.
const ENSURE_ONLY_PROBE_ATTEMPT_COLUMNS = Object.freeze([
  ['last_attempt_at', 'INTEGER DEFAULT 0'],
  ['last_probe_code', "TEXT DEFAULT ''"],
]);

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

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure. The ONLY caller is db/parts/14-record-sync.js#recordMachineProbe (once
 * per db handle, before it stamps an attempt).
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureMachineProbeAttemptsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  if (!_tableExists(db, 'machines')) return db; // a database with no registry has nothing to alter
  for (const [column, ddl] of ENSURE_ONLY_PROBE_ATTEMPT_COLUMNS) {
    if (!_tableHasColumn(db, 'machines', column)) {
      db.exec(`ALTER TABLE machines ADD COLUMN ${column} ${ddl}`);
    }
  }
  return db;
}

/**
 * Once per handle: the probe path calls this, never a hot loop. Idempotent.
 *
 * The memo is only taken when the ALTER could actually be evaluated (the `machines` table is present):
 * a handle read before the registry DDL exists must NOT be remembered as "already ensured", or the
 * columns would never be added on a database whose table appears later in the boot.
 */
function ensureMachineProbeAttempts(db) {
  if (!db || _ensured.has(db)) return db;
  if (!_tableExists(db, 'machines')) return db; // expected: no registry yet ⇒ nothing to alter, nothing to memo
  ensureMachineProbeAttemptsSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureMachineProbeAttemptsSchema,
  ensureMachineProbeAttempts,
  ENSURE_ONLY_PROBE_ATTEMPT_COLUMNS,
};
