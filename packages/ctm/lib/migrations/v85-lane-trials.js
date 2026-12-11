'use strict';

// v85: the two-arm lane TRIAL schema — `lane_trials`, its `lane_trial_enrollments`
// ledger and the `checkpoint_reviews` table the later checkpoint steps write through.
//
// ENSURE-ONLY (the v65+ pattern): the CTM numbered ladder is frozen at v64 (packages/shared/release-schema.json),
// so this ships as an ensure-only module whose caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog), on the same CORE handle the program tables live on
// (`dbFor('program_lanes')` — the table is classified 'core' in lib/db-domain-tables.js). Idempotence is
// by construction: every statement is `IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
//
// `checkpoint_reviews` is created HERE (not by the later checkpoint step) so that step only adds code.

const LANE_TRIALS_DDL = `
CREATE TABLE IF NOT EXISTS lane_trials (
  id TEXT PRIMARY KEY, program_id TEXT NOT NULL, title TEXT NOT NULL,
  arm_b_model TEXT NOT NULL, reviewer_model TEXT NOT NULL, reviewer_route TEXT NOT NULL,
  basis_ruling_id TEXT NOT NULL,
  allocation TEXT NOT NULL DEFAULT 'efron' CHECK (allocation IN ('alternate','efron')),
  target_per_arm INTEGER NOT NULL DEFAULT 20,
  state TEXT NOT NULL CHECK (state IN ('active','paused','ended')),
  pause_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS lane_trials_one_live ON lane_trials(program_id) WHERE state != 'ended';
CREATE TABLE IF NOT EXISTS lane_trial_enrollments (
  ticket_id TEXT PRIMARY KEY, trial_id TEXT NOT NULL, arm TEXT NOT NULL CHECK (arm IN ('A','B')),
  seq INTEGER NOT NULL, lead_model TEXT NOT NULL, enrolled_at TEXT NOT NULL, alloc_json TEXT, UNIQUE (trial_id, seq));
CREATE TABLE IF NOT EXISTS checkpoint_reviews (
  id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, trial_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('diff','plan')), tree TEXT, head TEXT, round INTEGER NOT NULL,
  worker_ctm_session_id TEXT, reviewer_model TEXT NOT NULL, reviewer_route TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('requested','done','invalid')),
  verdict TEXT CHECK (verdict IN ('approve','request_changes')), confidence INTEGER,
  findings_count INTEGER, diff_stats_json TEXT, invalid_reason TEXT,
  requested_at TEXT NOT NULL, settled_at TEXT);
CREATE INDEX IF NOT EXISTS checkpoint_reviews_ticket ON checkpoint_reviews(ticket_id, requested_at);
`;

/**
 * Ensure the three lane-trial tables exist on the caller's handle. Idempotent.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureLaneTrialsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(LANE_TRIALS_DDL);
  return db;
}

module.exports = { ensureLaneTrialsSchema, LANE_TRIALS_DDL };
