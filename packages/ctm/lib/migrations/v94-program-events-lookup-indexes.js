'use strict';

// v94 (WT-B): INDEX the two `program_events` lookups the 60 s program watchdog runs PER LANE PER TICK.
//
// The only index on `program_events` today is v64's `program_events_due
// ON program_events(state, next_retry_at_ms)` (lib/migrations/v64-program-store.js), so both readers
// below cost far more than a per-lane seek on the CTM main thread:
//
//   * lib/program/watchdog-wiring.js#lastLaneSilenceAtMs — TWO queries per open lane, one for the
//     newest `lane_silence` nudge (`kind='lane.message'`, `$.source='lane_silence'`) and one for the
//     newest `lane_silent` escalation (`kind='watchdog.alert'`, `$.type='lane_silent'`), each keyed by
//     the TICKET (`json_extract(payload_json,'$.ticket_id')`). Neither `kind`+`$.ticket_id` pair is
//     covered, so each is a bare `SEARCH program_events` (a scan) rather than a per-lane seek.
//   * lib/program/lane-message-kind.js#unackedCorrections — the delivered `lane.message` rows for one
//     lane (`program_id = ? AND target_ctm_session_id = ? AND kind='lane.message' …`). It has no
//     per-lane index either; the planner can only fall back to `program_events_due` on `state`, the
//     least selective of its predicates, and then sorts (`USE TEMP B-TREE FOR ORDER BY`).
//
// ENSURE-ONLY, LIKE v91/v92/v93 (the CTM numbered ladder is frozen at v64, packages/shared/release-schema.json):
// this module's caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog, label `program-events-lookup-indexes`), on the same
// flip-aware CORE handle `program_events` lives on (lib/db-domain-tables.js classifies it 'core').
// Two `CREATE INDEX IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
//
// NO-OP WHEN `program_events` IS ABSENT (the v92 pattern). `program_events` is created LAZILY by
// lib/storage/program-store.js#ensureProgramStore on the first program write — NOT at boot
// (lib/migrations/v64-program-store.js:14, "a database that never runs a program never grows a
// program table"). The boot catalog therefore meets a handle with no such table on a fresh database;
// that is "nothing to index", never an error, so this ensure returns without creating anything rather
// than throwing `no such table` and halting the boot.
//
// EXPRESSION INDEX (https://sqlite.org/expridx.html). `program_events_ticket` indexes
// `json_extract(payload_json, '$.ticket_id')`; SQLite only uses an expression index when the indexed
// expression parses identically to the one in the query, so the expression text here is byte-for-byte
// the text both `lastLaneSilenceAtMs` queries spell. `program_events_target` serves
// `unackedCorrections`' equality prefix (`target_ctm_session_id`, `kind`, `program_id`), chosen from
// the statement's own WHERE clause; both are confirmed with `EXPLAIN QUERY PLAN`
// (tests/program-events-index.test.js).

// ONE literal (never concatenated): tests/migrate-column-classes.test.js's guards read DDL text out of
// a migration file, and this is the whole contract — copied exactly.
const PROGRAM_EVENTS_LOOKUP_INDEXES_DDL = `
CREATE INDEX IF NOT EXISTS program_events_ticket
  ON program_events(kind, json_extract(payload_json, '$.ticket_id'));
CREATE INDEX IF NOT EXISTS program_events_target
  ON program_events(target_ctm_session_id, kind, program_id);`;

/**
 * Ensure the two `program_events` lookup indexes exist on the caller's handle. Idempotent: the
 * `CREATE INDEX IF NOT EXISTS` statements are no-ops on a second call.
 *
 * A handle that has no `program_events` table (a fresh database that never ran a program — the table is
 * created lazily by lib/storage/program-store.js, not at boot) is left untouched: there is nothing to
 * index, and an unguarded `CREATE INDEX … ON program_events` would throw `no such table` and halt the
 * boot ensures catalog.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureProgramEventsLookupIndexes({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  const present = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'program_events'",
  ).get();
  if (!present) return db;
  try {
    db.exec(PROGRAM_EVENTS_LOOKUP_INDEXES_DDL);
  } catch (error) {
    // REPORT: `program_events_ticket` is an EXPRESSION index over `json_extract(payload_json, …)`, and
    // SQLite refuses to build it — `SQLITE_ERROR: malformed JSON` — when ANY row's `payload_json` is not
    // well-formed JSON (json_extract raises on invalid JSON rather than yielding NULL). Writers store
    // `JSON.stringify(...)`, so such a row is corrupt/legacy rather than normal — but the boot ensures
    // catalog RE-THROWS (`packages/shared/db-migration-runner.js#runEnsures`), so letting this escape would abort
    // initDb entirely over one bad row. Report the cost and keep booting: the two lookups fall back to
    // their previous plans (`lastLaneSilenceAtMs` already tolerates the same malformed row and answers
    // "no receipt") until the row is fixed. This is the v92-style no-op-when-unsafe posture.
    console.error('[db] program_events lookup indexes not created:', String((error && error.message) || error));
  }
  return db;
}

module.exports = {
  ensureProgramEventsLookupIndexes,
  PROGRAM_EVENTS_LOOKUP_INDEXES_DDL,
};
