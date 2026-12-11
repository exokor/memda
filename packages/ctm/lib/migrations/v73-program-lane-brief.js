'use strict';

// The ONE column the lane
// brief's DELIVERY STATE needs on `program_lanes` — `brief_json`, the JSON record
// `{"state":"pending"|"delivered"|"unconfirmed","at":<ISO>,"session_id":<ctm id>}` written by the
// acknowledgement watch (lib/program/lane-brief-ack.js) through the program store's own
// `programLaneUpdate` op.
//
// WHY AN ENSURE-ONLY MODULE (no ladder step), and why a NEW column rather than an existing JSON one.
// The CTM migration ladder is frozen at v61 (packages/shared/release-schema.json `domains.ctm.versions`), and
// this is the fourth column added the way v63/v64/v66/v67/v68/v69/v70 do it: the DDL lives in
// lib/migrations/** (the sanctioned home for DDL outside the runner, lint/ddl-outside-runner.config.json)
// and the program store reaches it on its first use through lib/storage/program-store.js#ensureProgramStore
// — nothing calls this module at boot, and a database that never launches a lane never grows the column.
//
// The five JSON columns `program_lanes` already carries each belong to another feature and are read by
// other readers: `placement_json` (where the lane runs, lib/program/placement.js), `waiting_on_json`
// (what the lane waits on, lib/program/stage.js), `model_choice_json` (the staffing pick),
// `ended_json` (lane end) and `delivery_error` (a TEXT error string, not JSON). Overloading one of them
// would make an unrelated reader see a `brief_state` it does not expect — a delivery state is a NEW
// fact, so it gets its own column. v64's `CREATE TABLE IF NOT EXISTS` cannot widen an existing table,
// so the column is reconciled by name:
//
//   brief_json — `brief_state` + `brief_state_at`, one nullable JSON object. NULL means "this
//     lane predates this change, or its brief was never watched" — a lane with no row reads exactly as it did
//     before, which is why the board exposes `brief_state: null` rather than inventing `pending`.
//
// DOMAIN. `program_lanes` is classified 'core' in lib/db-domain-tables.js (v64's header: the hub's
// program state sits beside the `ctm_sessions` rows it names), so one core handle serves the feature.
// Nothing here creates a table; the file is listed in lib/db-schema-source-files.js beside v64/v66/v67/v68
// for the same reason those are — the schema source list is an explicit, reviewable list.
//
// Idempotent by construction: the statement is a guarded ALTER (its own PRAGMA read), so a re-run (a
// restored snapshot, a partially upgraded file, or a database that already took this step) writes
// nothing.

// Ordered so a failure leaves an obvious half-applied state rather than a silent one.
const ENSURE_ONLY_LANE_BRIEF_COLUMNS = Object.freeze([
  ['brief_json', 'TEXT'],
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
 * The idempotent schema ensure. The ONLY caller is lib/storage/program-store.js, once per db handle
 * and strictly AFTER v64's DDL (`program_lanes` must exist first).
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureProgramLaneBriefSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v64 owns the table; a database that has never run a program has nothing to alter, and the next
  // ensure after v64's DDL adds the column.
  if (!_tableExists(db, 'program_lanes')) return db;
  for (const [column, ddl] of ENSURE_ONLY_LANE_BRIEF_COLUMNS) {
    if (!_tableHasColumn(db, 'program_lanes', column)) {
      db.exec(`ALTER TABLE program_lanes ADD COLUMN ${column} ${ddl}`);
    }
  }
  return db;
}

/** Once per handle: the store calls this, never a hot path. Idempotent. */
function ensureProgramLaneBrief(db) {
  if (!db || _ensured.has(db)) return db;
  ensureProgramLaneBriefSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  ensureProgramLaneBriefSchema,
  ensureProgramLaneBrief,
  ENSURE_ONLY_LANE_BRIEF_COLUMNS,
};
