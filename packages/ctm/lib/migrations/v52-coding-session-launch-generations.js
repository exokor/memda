'use strict';

/*
 * v52: durable coding-session launch generations.
 *
 * Numbered v52, not v51: main's own v50 (lib/migrations/v50-subagent-launch-effort.js)
 * already owns that slot for the native subagent launch reasoning effort column, and pinned
 * main's v51 (lib/migrations/v51-native-lead-transport.js) owns the NEXT one for the
 * session_lead_token native transport carrier/fingerprint/settings reference. Nothing about
 * the schema, the floor-only seeding or the replay validation below changed in the move —
 * only the version number it stamps and the file it lives in.
 *
 * THE 51→52 COMPATIBILITY BRIDGE. This migration shipped on our branch as v51, so a database
 * that branch already opened is stamped 51 with the generation table present and NO native
 * transport columns. On the merged ladder such a database would SKIP main's v51 entirely, and
 * stamping 52 alone would then claim a native transport schema that is not installed while
 * main's token writers reference columns that do not exist. migrateToV52 therefore reconciles
 * BOTH legitimate 51 histories before it stamps 52: it runs main's schema-only
 * ensureNativeLeadTransportSchema (v51) FIRST, then this module's generation schema ensure,
 * then the unchanged floor seeding, and only stamps 52 once all of it validated. It never
 * lowers a saved marker to 51 and never invokes main's stamping v51 migration.
 *
 * Creates coding_session_launch_generations and SEEDS each existing session's highest
 * known generation as a FLOOR (retired_through_generation = 0 and
 * last_reserved_generation = 0 — a seeded floor is not a launch reservation, so it can
 * never authorize an owner; see lib/storage/coding-session-generation-store.js).
 *
 * Seeded sources: the per-session maximum of coding_session_model_state,
 * session_lead_route, session_lead_token, session_lead_token_staging,
 * session_subagent_pick_launch and coding_model_transitions source/target generations.
 * Malformed values (negative, fractional, unsafe/overflowing, non-numeric) fail the
 * migration closed rather than being silently reset to 0 — resetting a floor would make a
 * retired owner admissible again. Tables from earlier ladders (v42/v45/v46/v48/v49) are
 * guarded by an existence check so an isolated fixture that intentionally lacks one still
 * migrates.
 */

const {
  LAUNCH_GENERATION_TABLE,
  GENERATION_FLOOR_SOURCES,
  assertSafeGenerationValue,
} = require('../storage/coding-session-generation-store');
// v51 stays v51: main's native lead transport schema. v52 (this file) consumes its schema-only
// half as the FIRST half of the compatibility bridge described in the header above.
const { ensureNativeLeadTransportSchema } = require('./v51-native-lead-transport');

// Declared shape of the v52 table, checked column-by-column on every replay. `notnull` is
// the DECLARED flag (SQLite's pragma reports the declaration, not the implicit STRICT
// NOT NULL of the primary key), hence `null` for the PK column: PK-ness is asserted
// separately, and the three value columns must be explicitly NOT NULL with a 0 default.
const EXPECTED_COLUMNS = Object.freeze([
  Object.freeze({ name: 'ctm_session_id', type: 'TEXT', notnull: null, pk: 1, dflt: null }),
  Object.freeze({ name: 'generation', type: 'INTEGER', notnull: 1, pk: 0, dflt: null }),
  Object.freeze({ name: 'retired_through_generation', type: 'INTEGER', notnull: 1, pk: 0, dflt: '0' }),
  Object.freeze({ name: 'last_reserved_generation', type: 'INTEGER', notnull: 1, pk: 0, dflt: '0' }),
]);

// Every non-negative CHECK, as a tolerant regex over the normalized DDL.
const EXPECTED_CHECKS = Object.freeze([
  Object.freeze(['generation', /check\s*\(\s*generation\s*>=\s*0\s*\)/]),
  Object.freeze(['retired_through_generation', /check\s*\(\s*retired_through_generation\s*>=\s*0\s*\)/]),
  Object.freeze(['last_reserved_generation', /check\s*\(\s*last_reserved_generation\s*>=\s*0\s*\)/]),
]);

const SCHEMA_MISMATCH = `existing v52 ${LAUNCH_GENERATION_TABLE} table is not the exact v52 schema`;

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name);
}

function _columnExists(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

/*
 * "Exact v52 schema" has to mean more than "the column names are present": a lookalike with
 * a wrong TYPE, no PRIMARY KEY, a nullable/defaulting column, a missing non-negative CHECK or
 * an added FOREIGN KEY would be stamped as v52 and then quietly accept or reject generations
 * differently from the real table. The reservation deliberately has NO foreign key (an id is
 * reserved before its ctm_sessions row exists), so an FK here is a defect, not a nicety.
 */
function _verifyExactSchema(db) {
  const strict = db.prepare("SELECT strict FROM pragma_table_list WHERE name=? AND type='table'").get(LAUNCH_GENERATION_TABLE)?.strict;
  const columns = db.prepare(`PRAGMA table_info(${LAUNCH_GENERATION_TABLE})`).all();
  if (strict !== 1 || columns.length !== EXPECTED_COLUMNS.length) throw new Error(SCHEMA_MISMATCH);
  for (const [index, expected] of EXPECTED_COLUMNS.entries()) {
    const actual = columns[index];
    if (actual.name !== expected.name || String(actual.type || '').toUpperCase() !== expected.type) throw new Error(SCHEMA_MISMATCH);
    if (expected.notnull !== null && actual.notnull !== expected.notnull) throw new Error(SCHEMA_MISMATCH);
    if (actual.pk !== expected.pk) throw new Error(SCHEMA_MISMATCH);
    if (expected.dflt === null ? actual.dflt_value !== null : String(actual.dflt_value) !== expected.dflt) throw new Error(SCHEMA_MISMATCH);
  }
  const ddl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(LAUNCH_GENERATION_TABLE)?.sql || '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
  // sqlite_master keeps the statement text (modulo the optional IF NOT EXISTS), so both forms
  // are accepted — what matters is that the literal table name is what was declared.
  if (!/^create table (if not exists )?coding_session_launch_generations /.test(ddl)) throw new Error(SCHEMA_MISMATCH);
  if (!/\bstrict\b/.test(ddl)) throw new Error(SCHEMA_MISMATCH);
  for (const [column, pattern] of EXPECTED_CHECKS) {
    if (!pattern.test(ddl)) throw new Error(`${SCHEMA_MISMATCH} (missing CHECK on ${column})`);
  }
  if (/\breferences\b/.test(ddl) || db.prepare(`PRAGMA foreign_key_list(${LAUNCH_GENERATION_TABLE})`).all().length) {
    throw new Error(`${SCHEMA_MISMATCH} (must not declare a foreign key)`);
  }
}

function _seedFloors(db) {
  const floors = new Map();
  for (const [table, column] of GENERATION_FLOOR_SOURCES) {
    if (!_tableExists(db, table) || !_columnExists(db, table, column)) continue;
    for (const row of db.prepare(`SELECT ctm_session_id AS id, ${column} AS value FROM ${table}`).all()) {
      const id = row.id;
      if (typeof id !== 'string' || !id.trim()) continue;
      const value = assertSafeGenerationValue(row.value, `${table}.${column}`);
      if (value > (floors.get(id) || 0)) floors.set(id, value);
    }
  }
  // Idempotent replay: only ever RAISES an existing floor, and never rewrites the fence or
  // the reservation watermark (a real reservation must survive a repeated ladder walk).
  const upsert = db.prepare(`
    INSERT INTO ${LAUNCH_GENERATION_TABLE}
      (ctm_session_id, generation, retired_through_generation, last_reserved_generation)
    VALUES (?, ?, 0, 0)
    ON CONFLICT(ctm_session_id) DO UPDATE SET generation = MAX(generation, excluded.generation)
  `);
  const txn = db.transaction(() => {
    for (const [id, value] of floors) upsert.run(id, value);
  });
  txn();
  return floors.size;
}

/*
 * The ONE declaration of the v52 table, factored out of migrateToV52 so db.js's boot-ensure lane
 * can create it on EVERY boot rather than only on a boot whose version ladder reaches v52.
 *
 * Why that matters (merge-gate regression, 925 s FAIL): CTM_DB_DOMAIN_SPLIT=0 is a deliberate kill
 * switch, so migrateToV18() returns WITHOUT stamping 18 and the post-v18 ladder — v52 included —
 * never runs. While this table was created ONLY by the v52 ladder step, a cold flag-off boot stayed at
 * schema 17 with NO counter at all, and every session create was refused by the store's own
 * missing-table check (`coding_model_generation_unavailable`). The counter is a CORE-domain schema
 * object the launch path always needs, and the boot-ensure lane runs regardless of how far the
 * version ladder advances — so creation belongs there.
 *
 * Schema-only, deliberately: it never stamps a schema version and never seeds a floor (_seedFloors
 * stays migrateToV52's job). Existing floor discovery remains part of the migration and allocator;
 * this boot ensure only makes their schema available while the split migration remains pending.
 */
function ensureCodingSessionLaunchGenerationSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // The table name is written LITERALLY (never interpolated) so
  // tests/domain-tagging-gate.test.js's line-based schema scan can see the declaration
  // and match it against lib/db-domain-tables.js's 'core' classification — the same
  // requirement lib/delete-ctm-session-saga.js documents for ctm_session_tombstones.
  db.exec(`
    CREATE TABLE IF NOT EXISTS coding_session_launch_generations (
      ctm_session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL CHECK(generation >= 0),
      retired_through_generation INTEGER NOT NULL DEFAULT 0 CHECK(retired_through_generation >= 0),
      last_reserved_generation INTEGER NOT NULL DEFAULT 0 CHECK(last_reserved_generation >= 0)
    ) STRICT;
  `);
  // IF NOT EXISTS exists only so a replay against the exact current schema is idempotent: a
  // pre-existing but foreign/partial/wrong-typed table is rejected outright instead of being
  // stamped as v52 (same replay contract as v49).
  _verifyExactSchema(db);
  return db;
}

function migrateToV52({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  // STEP 1 — v51 native transport, on the SAME authoritative core handle. Idempotent: a database
  // that already carries the three columns is validated (type/default/CHECK/row pairing) and left
  // alone; a database that does not carries them added; a partial or lookalike schema throws here,
  // before anything is stamped. This is what makes an ours-style 51 (generation table, no native
  // columns) safe on the merged ladder — renumbering alone would skip main's v51.
  ensureNativeLeadTransportSchema({ getDb });
  // STEP 2 — generation schema, then the unchanged floor seeding. Both run on that same handle.
  const db = ensureCodingSessionLaunchGenerationSchema({ getDb });
  const seeded = _seedFloors(db);
  // Only now, with BOTH schemas present and validated, does the marker move — and it only ever
  // moves FORWARD (to 52). A saved 51 is never rewritten as 51 by this path.
  setSchemaVersion(52);
  log.log(`[db] Schema migrated to v52 (coding-session launch generations, seeded=${seeded})`);
}

module.exports = { migrateToV52, ensureCodingSessionLaunchGenerationSchema };
