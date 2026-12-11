'use strict';

// v90: the DOUBT
// CHECK ledger — one row per `doubts[]` row a final-review verdict carries, so "did the reviewer row the
// doubt the worker raised, and what did it find" is a stored fact rather than prose.
//
// ENSURE-ONLY, LIKE v78/v86/v88/v89 (the CTM numbered ladder is frozen at v64, packages/shared/release-schema.json):
// this module's caller is the boot ensures catalog (db/parts/05-migrate-to.js#_bootEnsuresCatalog), on the
// same flip-aware CORE handle the final-review tables live on (`lane_review_doubt_checks` references
// `lane_final_reviews`, which v86 classifies 'core' in lib/db-domain-tables.js). Idempotence is by
// construction: v86's own `IF NOT EXISTS` DDL runs FIRST so the referenced table exists on a bare handle,
// then this module's one `CREATE TABLE IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
//
// THE DDL IS VERBATIM. The `check_result` CHECK keeps the vocabulary closed to the three values
// lib/lane-review/constants.js#DOUBT_CHECKS names. Adds four ALTERs on
// `lane_review_findings` (`source`, `changes_test`, `test_ref`, `basis`) to the SAME ensure: v86's base
// tables run FIRST (the findings table the ALTERs need), then each ALTER is applied only when `PRAGMA
// table_info(lane_review_findings)` lacks the column, so a second boot is a byte-for-byte no-op.
//
// Adds the NINE
// outcome columns `program_lane_outcomes` gains, plus the two review-time facts (`ledger_json`,
// `receipt_state`) `lane_final_reviews` gains — all guarded ALTERs on the SAME core handle, each applied
// only when absent, so a second boot is a byte-for-byte no-op.

const { LANE_FINAL_REVIEWS_DDL } = require('./v86-lane-final-reviews');
const { ensureProgramLaneOutcomesSchema } = require('./v78-program-lane-outcomes');

// ONE literal (never concatenated): tests/migrate-column-classes.test.js's guards read table/column text
// out of a migration file, and this file is the DDL contract — copied exactly.
const LANE_REVIEW_DOUBT_CHECKS_DDL = `
CREATE TABLE IF NOT EXISTS lane_review_doubt_checks (
  review_id TEXT NOT NULL REFERENCES lane_final_reviews(id),
  doubt_id TEXT NOT NULL,
  check_result TEXT NOT NULL CHECK (check_result IN ('handled_ok','real_gap','not_a_gap')),
  evidence TEXT NOT NULL,
  PRIMARY KEY (review_id, doubt_id));`;

// The four columns the findings gain on `lane_review_findings`, as LITERAL
// `ALTER TABLE … ADD COLUMN …` text (tests/migrate-column-classes.test.js reads exactly this form out of
// this repository's SCHEMA_SOURCE_FILES files, and this file is the DDL contract — copied exactly). Each is
// applied only when `PRAGMA table_info(lane_review_findings)` lacks the column, so a second boot is a
// no-op and the base table (v86, ensured FIRST) always exists before the ALTER runs.
const LANE_REVIEW_FINDINGS_ADD_COLUMNS = Object.freeze([
  ['source', "ALTER TABLE lane_review_findings ADD COLUMN source TEXT NOT NULL DEFAULT 'reviewer'"],
  ['changes_test', 'ALTER TABLE lane_review_findings ADD COLUMN changes_test INTEGER NOT NULL DEFAULT 0'],
  ['test_ref', 'ALTER TABLE lane_review_findings ADD COLUMN test_ref TEXT'],
  ['basis', 'ALTER TABLE lane_review_findings ADD COLUMN basis TEXT'],
]);

// The NINE outcome columns `program_lane_outcomes` gains so one lane row
// can answer "what did the ledgers hold, and did the receipt measure the round". ENSURE-ONLY on the
// SAME CORE handle (v89 classifies `program_lane_outcomes` 'core'; this module's catalog entry runs on
// `dbFor('program_lanes')`, the same handle), v78's base table first, then each guarded ALTER. ONE
// literal per statement (never a template): tests/migrate-column-classes.test.js's guard reads
// each `ALTER TABLE <t> ADD COLUMN <c>` out of this file and requires the installer manifest to class
// that column, and this file is the DDL contract — copied exactly. `reasoning_unlisted` exists even though
// it is skipped, so a later writer needs no migration.
const LANE_OUTCOME_LEDGER_ALTERS = Object.freeze([
  `ALTER TABLE program_lane_outcomes ADD COLUMN ledger_sources INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN ledger_invalid INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN doubts_total INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN doubts_open INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN doubts_real_gap INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN reasoning_unlisted INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN note_test_conflicts INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN receipt_introduced INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN receipt_unmeasured INTEGER`,
]);

// The two facts a settled review must persist for the outcome writer, because
// they exist only at review time today (the lane worktree may be gone when the lane ends): the ledger's
// AGGREGATE (source labels + ok state + per-source doubt/conflict counts, as JSON text — never the
// ledger body) and the receipt's measured/unmeasured state. Same ensure, same handle as v86's table.
const LANE_FINAL_REVIEW_LEDGER_ADD_COLUMNS = Object.freeze([
  ['ledger_json', 'ALTER TABLE lane_final_reviews ADD COLUMN ledger_json TEXT'],
  ['receipt_state', 'ALTER TABLE lane_final_reviews ADD COLUMN receipt_state TEXT'],
]);

// The FOUR review-time
// counts `lane_final_reviews` gains. Their inputs exist ONLY in memory at settle — the effective
// evidence kind (`evidence_kind_effective`), CTM's door label (`unsettleable`) and the UNTRUNCATED
// finding text (`fullText`, non-enumerable, never stored; the stored `text` is capped at 300) — so
// they are computed once, at the settle, by lib/lane-review/finding-evidence.js#reviewEvidenceCounts
// and carried on the row the settle already writes. The lane outcome writer SUMS them per lane.
//
// DECLARED AFTER EVERY EARLIER DDL STATEMENT ON PURPOSE. tools/stabilization-lint.js keys a
// `persistence-format` surface by its ORDINAL within this file (`…:ddl#N`, `numberedSurfaces`), so
// appending keeps every existing registry row's locator and fingerprint intact and adds rows only for
// the new statements — inserting in the middle would silently re-point the earlier rows at the wrong
// statement. Same ensure, same handle, same guard as the two columns above.
const LANE_FINAL_REVIEW_PROBE_ADD_COLUMNS = Object.freeze([
  ['probe_receipts_cited', 'ALTER TABLE lane_final_reviews ADD COLUMN probe_receipts_cited INTEGER'],
  ['decisive_unchecked', 'ALTER TABLE lane_final_reviews ADD COLUMN decisive_unchecked INTEGER'],
  ['rc_unchecked_only', 'ALTER TABLE lane_final_reviews ADD COLUMN rc_unchecked_only INTEGER'],
  ['evidence_downgraded', 'ALTER TABLE lane_final_reviews ADD COLUMN evidence_downgraded INTEGER'],
]);

// The SIX probe/refusal counts `program_lane_outcomes` gains, so one lane row
// can answer "how many probe calls did this lane make, how many receipts did the review cite, how many
// decisive rows were unchecked, how many settles the refusal path turned away, how many RCs were
// unchecked-only, and how many findings were downgraded". MEASUREMENT ONLY: they change no cell key, no
// lead pick, no review level and no ROI arithmetic. One literal per statement, guarded ALTERs
// on the same core handle as the nine, and declared after them for the ordinal reason above.
const LANE_OUTCOME_PROBE_ALTERS = Object.freeze([
  `ALTER TABLE program_lane_outcomes ADD COLUMN probe_calls INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN probe_receipts_cited INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN decisive_unchecked INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN unchecked_decisive_refusals INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN rc_unchecked_only INTEGER`,
  `ALTER TABLE program_lane_outcomes ADD COLUMN evidence_downgraded INTEGER`,
]);

// The REVIEWER-DOUBT ledger.
//
// An approve whose verdict dismisses a doubt on `reasoning` evidence — a `doubts[]` row with `check`
// `handled_ok`/`not_a_gap` whose final evidence kind is `reasoning` — opens one R doubt per such row
// (Extending the same counting from findings to `doubts[]` rows). `doubts_open` counts them on the
// covering approve row; `reviewer_doubt_ids` carries their ids (`R<round>.<row id>`) as a JSON array so
// the landing gate can NAME the open doubts. The gate admits the tip once every id is
// closed (`lane_review_doubt_closures`), so the refusal can never wedge a lane forever.
//
// DECLARED AFTER EVERY EARLIER DDL STATEMENT ON PURPOSE (the same ordinal rule as
// LANE_FINAL_REVIEW_PROBE_ADD_COLUMNS above): tools/stabilization-lint.js keys a `persistence-format`
// surface by its ORDINAL within this file (`…:ddl#N`), so appending keeps every existing registry row's
// locator and fingerprint intact and adds rows only for the four new statements. Each ALTER is guarded
// by `PRAGMA table_info`; each `CREATE TABLE IF NOT EXISTS` is a no-op on a second boot.
const LANE_FINAL_REVIEW_DOUBT_ADD_COLUMNS = Object.freeze([
  ['doubts_open', 'ALTER TABLE lane_final_reviews ADD COLUMN doubts_open INTEGER NOT NULL DEFAULT 0'],
  ['reviewer_doubt_ids', 'ALTER TABLE lane_final_reviews ADD COLUMN reviewer_doubt_ids TEXT'],
]);

// Copied verbatim. The `kind` CHECK keeps the vocabulary closed to OPEN_QUESTION_KINDS.
const LANE_REVIEW_OPEN_QUESTIONS_DDL = `
CREATE TABLE IF NOT EXISTS lane_review_open_questions (
  review_id TEXT NOT NULL REFERENCES lane_final_reviews(id),
  question_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('preexisting','scope','spec_conflict','unverifiable')),
  text TEXT NOT NULL, file TEXT, line INTEGER,
  PRIMARY KEY (review_id, question_id));`;

// Copied verbatim. The `how` CHECK keeps the closure vocabulary closed. `review_id` is the
// APPROVE row whose doubt closes (a re-review writes a closure against the original row's id).
const LANE_REVIEW_DOUBT_CLOSURES_DDL = `
CREATE TABLE IF NOT EXISTS lane_review_doubt_closures (
  review_id TEXT NOT NULL REFERENCES lane_final_reviews(id),
  doubt_id TEXT NOT NULL,
  how TEXT NOT NULL CHECK (how IN ('ctm_test_run','re_review','new_head')),
  evidence TEXT NOT NULL,
  closed_at TEXT NOT NULL,
  PRIMARY KEY (review_id, doubt_id));`;

/** Whether `table` exists on `db` (a bare test handle may not have run the boot catalog yet). */
function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

/** The columns `table` currently lists, as a mutable Set — `PRAGMA table_info`, or empty when absent. */
function columnSet(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  } catch {
    // expected: a table that does not exist yet has no columns — its ALTERs are then all applied
    return new Set();
  }
}

/** Add each `[column, ddl]` whose column `PRAGMA table_info` does not already list. A second run is a no-op. */
function ensureColumns(db, table, columns) {
  const present = columnSet(db, table);
  for (const [column, ddl] of columns) {
    if (present.has(column)) continue;
    db.exec(ddl);
    present.add(column);
  }
}

/** Add each `lane_review_findings` column that `PRAGMA table_info` does not already list. */
function ensureFindingsColumns(db) {
  // A handle that carries `lane_final_reviews` without its v86 sibling (a hand-built test fixture) has no
  // findings table to ALTER, and an ALTER on a missing table is an error, not a no-op — so skip it.
  if (!tableExists(db, 'lane_review_findings')) return;
  ensureColumns(db, 'lane_review_findings', LANE_REVIEW_FINDINGS_ADD_COLUMNS);
}

/** Add each outcome column that `PRAGMA table_info(program_lane_outcomes)` does not already list. */
function ensureOutcomeLedgerColumns(db) {
  ensureColumns(db, 'program_lane_outcomes', LANE_OUTCOME_LEDGER_ALTERS.map((ddl) => [columnNameOf(ddl), ddl]));
  // The six probe/refusal counts, same table, same guard, same handle.
  ensureColumns(db, 'program_lane_outcomes', LANE_OUTCOME_PROBE_ALTERS.map((ddl) => [columnNameOf(ddl), ddl]));
}

/**
 * Ensure `lane_review_doubt_checks` exists on the caller's handle, that `lane_review_findings` carries
 * the four columns, that `lane_final_reviews` carries the two review-time facts, and — when the
 * outcome ledger is already there — that it carries the nine count columns. Idempotent: v86's base
 * tables are created only when genuinely absent (the FK target must exist, and the ALTERs need the
 * findings table), then the one `CREATE TABLE IF NOT EXISTS` and each guarded ALTER are no-ops on a
 * second call.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureLaneReviewDoubtChecksSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // The referenced table is v86's; recreate it only when it is genuinely absent so a bare test handle
  // that never ran v86 is still usable (an FK on a missing table is an error, not a no-op). It also
  // creates `lane_review_findings`, which the ALTERs below require.
  if (!tableExists(db, 'lane_final_reviews')) db.exec(LANE_FINAL_REVIEWS_DDL);
  ensureFindingsColumns(db);
  // The two review-time facts the lane outcome counts (ledger aggregate, receipt state).
  ensureColumns(db, 'lane_final_reviews', LANE_FINAL_REVIEW_LEDGER_ADD_COLUMNS);
  // The four review-time counts, on the same row the settle already writes.
  ensureColumns(db, 'lane_final_reviews', LANE_FINAL_REVIEW_PROBE_ADD_COLUMNS);
  // The reviewer-doubt count and its ids, on the same approve row.
  ensureColumns(db, 'lane_final_reviews', LANE_FINAL_REVIEW_DOUBT_ADD_COLUMNS);
  // When the outcome ledger is ALREADY there (v89 runs earlier in the boot ensures catalog),
  // give it the nine count columns. It is deliberately NOT created here: this ensure also runs from
  // lib/storage/lane-review-store.js's own ensure, which a final-review-only database reaches without ever
  // ending a lane — creating `program_lane_outcomes` there would grow a table that database never uses (and
  // write DDL the lane-outcome dry run promises not to). `ensureLaneOutcomeLedgerColumnsSchema` below (the
  // writer's path) is the one that creates the base when it is genuinely absent.
  if (tableExists(db, 'program_lane_outcomes')) ensureOutcomeLedgerColumns(db);
  db.exec(LANE_REVIEW_DOUBT_CHECKS_DDL);
  // The two companion tables — the open questions and the closures. The
  // FK target (`lane_final_reviews`) is ensured above, so a bare handle is usable; each is `IF NOT EXISTS`.
  db.exec(LANE_REVIEW_OPEN_QUESTIONS_DDL);
  db.exec(LANE_REVIEW_DOUBT_CLOSURES_DDL);
  return db;
}

/**
 * Ensure the NINE outcome count columns on `program_lane_outcomes`.
 *
 * A SEPARATE function from `ensureLaneReviewDoubtChecksSchema`, on purpose. The doubt-check ensure runs
 * from `lib/storage/lane-review-store.js`'s own ensure — which a final-review-only database reaches
 * WITHOUT ever ending a lane — and creating `program_lane_outcomes` there would grow a table that
 * database never uses (and break `tests/program-lane-outcome.test.js`'s "a dry run writes no DDL"). This
 * function is called by `lib/program/lane-outcome.js#ensureLaneOutcomeSchema` (its own first write — the
 * same v78/v89 contract) so the outcome ledger grows the columns exactly when the outcome ledger exists.
 * Idempotent: v78's `CREATE TABLE IF NOT EXISTS` FIRST, then each column only when `PRAGMA table_info`
 * lacks it, so a second boot is a byte-for-byte no-op.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureLaneOutcomeLedgerColumnsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  ensureProgramLaneOutcomesSchema({ getDb: () => db });
  ensureOutcomeLedgerColumns(db);
  return db;
}

/** The column an `ALTER TABLE … ADD COLUMN <name>` literal adds — read back off the statement's own text. */
function columnNameOf(alterSql) {
  const match = /ADD\s+COLUMN\s+([A-Za-z_]\w*)/i.exec(String(alterSql));
  return match ? match[1] : null;
}

module.exports = {
  ensureLaneReviewDoubtChecksSchema,
  ensureLaneOutcomeLedgerColumnsSchema,
  LANE_REVIEW_DOUBT_CHECKS_DDL,
  LANE_REVIEW_FINDINGS_ADD_COLUMNS,
  LANE_OUTCOME_LEDGER_ALTERS,
  LANE_FINAL_REVIEW_LEDGER_ADD_COLUMNS,
  // The four `lane_final_reviews` review-time counts and the six `program_lane_outcomes`.
  LANE_FINAL_REVIEW_PROBE_ADD_COLUMNS,
  LANE_OUTCOME_PROBE_ALTERS,
  // The reviewer-doubt count/ids and the two companion tables.
  LANE_FINAL_REVIEW_DOUBT_ADD_COLUMNS,
  LANE_REVIEW_OPEN_QUESTIONS_DDL,
  LANE_REVIEW_DOUBT_CLOSURES_DDL,
  columnNameOf,
};
