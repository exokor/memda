'use strict';

// v88:
// the reviewer SLOT on `lane_final_reviews` — level L2 (`reviewPolicy:'final2'`) runs TWO blind final
// reviews per head, one in each slot, so one row per (ticket, reviewer_slot) and one OPEN row per slot.
//
// ENSURE-ONLY, LIKE v86 (the CTM numbered ladder is frozen at v64, packages/shared/release-schema.json): this
// module's caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog), on the same flip-aware CORE handle v86 runs on
// (`program_lanes` is classified 'core' in lib/db-domain-tables.js). Idempotence is by construction:
//   - the base table is created only when it is absent (v86's own `IF NOT EXISTS` DDL),
//   - the column is added only when `PRAGMA table_info` does not already list it (SQLite has no
//     `ADD COLUMN IF NOT EXISTS`),
//   - the partial unique index is dropped and recreated with its new key; a second run recreates the
//     identical index, so `sqlite_master` is byte-for-byte the same.
//
// WHY THE COLUMN, NOT A SECOND TABLE. The contract keeps ONE store: a row's `reviewer_slot` (1 or 2)
// is all the door, the store and the landing gate need to tell the two blind reviewers of an L2 lane
// apart. The partial index `lane_final_reviews_open` widens from `(ticket_id)` to `(ticket_id,
// reviewer_slot)`, so "one open review per slot" stays a DATABASE fact rather than a read-then-write
// window — and a pre-migration row (all of them slot 1) keeps its meaning.

const { LANE_FINAL_REVIEWS_DDL } = require('./v86-lane-final-reviews');

// SQLite cannot `ADD COLUMN IF NOT EXISTS`; the caller checks `PRAGMA table_info` first. `NOT NULL
// DEFAULT 1` is what lets the column be added to a populated table (every existing row becomes slot 1),
// and the CHECK keeps the vocabulary closed to the two reviewer slots REVIEWER_SLOTS names.
// ONE literal (never concatenated): tests/migrate-column-classes.test.js's guard reads the
// `ALTER TABLE <t> ADD COLUMN <c>` text out of this file and requires the installer manifest to class
// the column — a split string hides the statement from that guard.
const LANE_FINAL_REVIEW_SLOT_ADD = `ALTER TABLE lane_final_reviews
  ADD COLUMN reviewer_slot INTEGER NOT NULL DEFAULT 1 CHECK (reviewer_slot IN (1,2))`;
// The "one open review per (ticket, slot)" index, in its post-v88 shape.
const LANE_FINAL_REVIEW_OPEN_INDEX = "CREATE UNIQUE INDEX IF NOT EXISTS lane_final_reviews_open "
  + "ON lane_final_reviews(ticket_id, reviewer_slot) WHERE state = 'requested'";

/** Whether `table` exists on `db` (a bare test handle may not have run the boot catalog yet). */
function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

/** Whether `table` already carries `column` (the pre-v88 check that makes the ALTER idempotent). */
function columnExists(db, table, column) {
  return db.pragma(`table_info('${table}')`).some((row) => String(row.name) === column);
}

/**
 * Ensure `lane_final_reviews.reviewer_slot` and the widened `lane_final_reviews_open` index exist on the
 * caller's handle. Idempotent: a second call is a byte-for-byte no-op.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureLaneFinalReviewSlotSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  // The base table (and its pre-v88 index) is v86's; recreate it only when it is genuinely absent so a
  // bare test handle that never ran v86 is still usable.
  if (!tableExists(db, 'lane_final_reviews')) db.exec(LANE_FINAL_REVIEWS_DDL);
  if (!columnExists(db, 'lane_final_reviews', 'reviewer_slot')) db.exec(LANE_FINAL_REVIEW_SLOT_ADD);
  // DROP then CREATE (never CREATE IF NOT EXISTS alone): a pre-v88 index has the OLD key and would
  // otherwise survive; the second run's drop+create yields the same SQL text, so sqlite_master is stable.
  db.exec('DROP INDEX IF EXISTS lane_final_reviews_open');
  db.exec(LANE_FINAL_REVIEW_OPEN_INDEX);
  return db;
}

module.exports = {
  ensureLaneFinalReviewSlotSchema,
  LANE_FINAL_REVIEW_SLOT_ADD,
  LANE_FINAL_REVIEW_OPEN_INDEX,
};
