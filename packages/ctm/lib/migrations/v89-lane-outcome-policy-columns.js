'use strict';

// v89: the POLICY
// columns the lane-outcome ledger gains so one row can answer "which cell, which role pair, how many
// review rounds, which takeover, what did it cost, how many escapes".
//
// ENSURE-ONLY, LIKE v78/v86/v88 (the CTM numbered ladder is frozen at v64, packages/shared/release-schema.json):
// this module's caller is the boot ensures catalog (db/parts/05-migrate-to.js#_bootEnsuresCatalog), on
// the same flip-aware CORE handle the program tables live on (`program_lane_outcomes` is classified
// 'core' in lib/db-domain-tables.js) — and lib/program/lane-outcome.js#ensureLaneOutcomeSchema runs it
// on its own first write too. Idempotence is by construction:
//   - v78's own `CREATE TABLE IF NOT EXISTS` runs FIRST, so a handle that never ended a lane still gets
//     the base table (the call order here: v78 ensure, then v89),
//   - each column is added only when `PRAGMA table_info` does not already list it — SQLite has no
//     `ADD COLUMN IF NOT EXISTS`, and a second run therefore writes nothing at all.
//
// WHY ONE ALTER PER COLUMN, VERBATIM (not a template). This file is the DDL contract;
// tests/migrate-column-classes.test.js's guard reads each `ALTER TABLE <t> ADD COLUMN <c>`
// literal out of this file and requires the installer manifest to class that column — a `${name}`
// template would hide every column from that guard. `judgement_kinds TEXT NOT NULL DEFAULT '[]'` and
// the `lead_role` CHECK are the two typed constraints and are copied exactly.
//
// TWO COLUMNS ARE DELIBERATELY ALWAYS NULL from the writer: `nature_observed` (the declaration
// miss) needs the verdict parser + final-review prompt a sibling lane owns, and `escapes_7d` waits for
// a later detector. They exist here so that later code writes a value rather than a migration.

const { ensureProgramLaneOutcomesSchema } = require('./v78-program-lane-outcomes');

// The 20 columns, in the canonical order. ONE literal per statement (never concatenated):
// columnNameOf() reads the column name out of each ALTER's text, and the boot catalog's table_info guard keys
// off the same name.
const LANE_OUTCOME_POLICY_ALTERS = Object.freeze([
  `ALTER TABLE program_lane_outcomes ADD COLUMN work_type TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN nature TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN nature_observed TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN judgement_kinds TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN risk TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN cell TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN pair_key TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN strong_model TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN economy_model TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN lead_role TEXT CHECK (lead_role IN ('strong','economy'))`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN policy_basis TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN review_level_initial TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN review_level_final TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN review_rounds INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN first_review_verdict TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN takeover_trigger TEXT`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN cost_usd_total REAL`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN cost_usd_strong REAL`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN cost_usd_economy REAL`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN escapes_7d INTEGER`,
]);

/** The column an ALTER literal adds — `ADD COLUMN <name>` read back off the statement's own text. */
function columnNameOf(alterSql) {
  const match = /ADD\s+COLUMN\s+([A-Za-z_]\w*)/i.exec(String(alterSql));
  return match ? match[1] : null;
}

/** Whether `table` already carries `column` (the pre-v89 check that makes each ALTER idempotent). */
function columnExists(db, table, column) {
  return db.pragma(`table_info('${table}')`).some((row) => String(row.name) === column);
}

/**
 * Ensure every policy column exists on `program_lane_outcomes`. Idempotent: v78 creates the base
 * table when it is absent, then each column is ALTERed in only when `PRAGMA table_info` lacks it, so a
 * second call is a byte-for-byte no-op.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureLaneOutcomePolicyColumnsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // v78 FIRST: on a handle that never ended a lane the base table does not exist yet, and an ALTER on
  // a missing table is an error rather than a no-op.
  ensureProgramLaneOutcomesSchema({ getDb: () => db });
  for (const sql of LANE_OUTCOME_POLICY_ALTERS) {
    const column = columnNameOf(sql);
    if (!columnExists(db, 'program_lane_outcomes', column)) db.exec(sql);
  }
  return db;
}

module.exports = {
  ensureLaneOutcomePolicyColumnsSchema,
  LANE_OUTCOME_POLICY_ALTERS,
  columnNameOf,
};
