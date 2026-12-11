'use strict';

// v91: the PROBE RECEIPT ledger —
// one row per probe-door call, so "what ran, at which rev, with which outcome" is a stored fact a
// reviewer can cite (`PR-<12hex>`) rather than prose in a verdict.
//
// ENSURE-ONLY, LIKE v78/v86/v88/v89/v90 (the CTM numbered ladder is frozen at v64,
// packages/shared/release-schema.json): this module's caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog, label `probe-receipts`), on the same flip-aware CORE
// handle the program_lanes tables live on. Nothing here references another table, so idempotence needs
// no create-order: one `CREATE TABLE IF NOT EXISTS` + one `CREATE INDEX IF NOT EXISTS`, so a second
// boot is a byte-for-byte no-op.
//
// THE DDL IS VERBATIM. The two CHECK sets keep the vocabularies closed to the values
// lib/storage/probe-receipt-store.js#insertReceipt validates in JS (requester_role lead|worker|reviewer, kind
// test|probe, rev_label head|merge_base), so a hand-written row can never widen them.

// ONE literal (never concatenated): tests/migrate-column-classes.test.js's guards read table/column
// text out of a migration file, and this file is the DDL contract — copied exactly.
const PROBE_RECEIPTS_DDL = `
CREATE TABLE IF NOT EXISTS probe_receipts (
  id TEXT PRIMARY KEY,
  lane_ticket_id TEXT,
  requester_session TEXT NOT NULL,
  requester_role TEXT NOT NULL CHECK (requester_role IN ('lead','worker','reviewer')),
  kind TEXT NOT NULL CHECK (kind IN ('test','probe')),
  rev_label TEXT NOT NULL CHECK (rev_label IN ('head','merge_base')),
  rev_sha TEXT NOT NULL,
  files_json TEXT,
  script_sha256 TEXT,
  interpreter TEXT,
  exit_code INTEGER,
  timed_out INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL,
  output_tail TEXT NOT NULL,
  output_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS probe_receipts_lane ON probe_receipts(lane_ticket_id, rev_sha);`;

/**
 * Ensure `probe_receipts` and its lane index exist on the caller's handle. Idempotent: the single
 * `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` are no-ops on a second call.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureProbeReceiptsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(PROBE_RECEIPTS_DDL);
  return db;
}

module.exports = {
  ensureProbeReceiptsSchema,
  PROBE_RECEIPTS_DDL,
};
