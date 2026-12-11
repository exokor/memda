'use strict';

// v86: the ENFORCED FINAL REVIEW's
// storage — `lane_final_reviews` (one row per final-review request/verdict) and `lane_review_findings`
// (the findings ledger, with finding ids stable across rounds).
//
// ENSURE-ONLY (the v65+ pattern): the CTM numbered ladder is frozen at v64 (packages/shared/release-schema.json),
// so this ships as an ensure-only module whose caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog), on the same CORE handle the program tables live on
// (`dbFor('program_lanes')` — both tables are classified 'core' in lib/db-domain-tables.js). Idempotence
// is by construction: every statement is `IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
//
// WHY A NEW TABLE, NOT `checkpoint_reviews.kind`. `checkpoint_reviews.kind` has a
// `CHECK (kind IN ('diff','plan'))` and `trial_id TEXT NOT NULL` (decision row "Store: a new table,
// not checkpoint_reviews"): SQLite cannot alter a CHECK without a table rebuild, and a final-review lane
// has no trial. The partial unique index `lane_final_reviews_open` makes "one open review per lane" a
// database fact, which backs `review_in_flight` under concurrency.

const LANE_FINAL_REVIEWS_DDL = `
CREATE TABLE IF NOT EXISTS lane_final_reviews (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  head TEXT NOT NULL,
  merge_base TEXT NOT NULL,
  patch_id TEXT,
  lead_model TEXT NOT NULL,
  worker_ctm_session_id TEXT,
  worker_generation INTEGER,
  reviewer_mode TEXT CHECK (reviewer_mode IN ('fresh','warm')),
  reviewer_reason TEXT,
  reviewer_model TEXT NOT NULL, reviewer_route TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('requested','done','invalid')),
  verdict TEXT CHECK (verdict IN ('approve','request_changes')),
  confidence INTEGER, findings_count INTEGER, invalid_reason TEXT,
  escalated_trigger TEXT,
  requested_at TEXT NOT NULL, settled_at TEXT);
CREATE INDEX IF NOT EXISTS lane_final_reviews_ticket ON lane_final_reviews(ticket_id, requested_at);
CREATE UNIQUE INDEX IF NOT EXISTS lane_final_reviews_open ON lane_final_reviews(ticket_id) WHERE state = 'requested';

CREATE TABLE IF NOT EXISTS lane_review_findings (
  review_id TEXT NOT NULL REFERENCES lane_final_reviews(id),
  finding_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('new','persisting','fixed','introduced_by_fix')),
  severity TEXT NOT NULL CHECK (severity IN ('blocking','nit')),
  file TEXT, line INTEGER, text TEXT NOT NULL,
  PRIMARY KEY (review_id, finding_id));
`;

/**
 * Ensure the two final-review tables exist on the caller's handle. Idempotent.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureLaneFinalReviewsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(LANE_FINAL_REVIEWS_DDL);
  return db;
}

module.exports = { ensureLaneFinalReviewsSchema, LANE_FINAL_REVIEWS_DDL };
