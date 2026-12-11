'use strict';

// v93: the MEASUREMENT STORE — one row per (study, item, role, candidate, condition) observation, with its
// truth, label quality, grades and cost, so a routing rule is computed from stored measurements rather
// than from prose in a verdict.
//
// ENSURE-ONLY, LIKE v91/v92 (the CTM numbered ladder is frozen at v64, packages/shared/release-schema.json):
// this module's caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog, label `routing-measurements`), on the flip-aware
// CORE handle the routing tables live on (lib/db-domain-tables.js classifies all three 'core').
// Nothing here references another table, so idempotence needs no create-order: three
// `CREATE TABLE IF NOT EXISTS` + one `CREATE INDEX IF NOT EXISTS`, so a second boot is a byte-for-byte
// no-op.
//
// THE DDL IS WRITTEN OUT IN FULL. The CHECK sets keep the vocabularies closed to the values the importer
// validates in JS (study-format.js: role lead|worker|reviewer, truth defect|control|task, stage
// stage1|stage2|full|imported, verdict approve|request_changes, label_quality ok|suspect|gap,
// cost_source usage_ledger|budget_ledger|study_file), so a hand-written row can never widen them.
// No session id, prompt text or box name is stored: `item_id` is the study's own opaque packet or
// task id.

// ONE literal (never concatenated): the tests/migrate-column-classes sweep reads table/column text out
// of a migration file, and this DDL text is the contract — copied exactly.
const ROUTING_MEASUREMENTS_DDL = `
CREATE TABLE IF NOT EXISTS routing_studies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  role TEXT NOT NULL CHECK (role IN ('lead','worker','reviewer')),
  condition_key TEXT NOT NULL,
  incumbent_model TEXT NOT NULL, incumbent_route TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL CHECK (stage IN ('stage1','stage2','full','imported')),
  grader_json TEXT NOT NULL,
  source_root TEXT NOT NULL,
  imported_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (name, revision));
CREATE TABLE IF NOT EXISTS routing_item_labels (
  study_id TEXT NOT NULL, item_id TEXT NOT NULL,
  truth TEXT NOT NULL CHECK (truth IN ('defect','control','task')),
  label_quality TEXT NOT NULL CHECK (label_quality IN ('ok','suspect','gap')),
  reason TEXT NOT NULL DEFAULT '',
  adjudicated_by TEXT, adjudicated_at TEXT,
  PRIMARY KEY (study_id, item_id));
CREATE TABLE IF NOT EXISTS routing_measurements (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL, item_id TEXT NOT NULL,
  job TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('lead','worker','reviewer')),
  model TEXT NOT NULL, route TEXT NOT NULL DEFAULT '', harness TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT '',
  condition_key TEXT NOT NULL,
  verdict TEXT CHECK (verdict IN ('approve','request_changes')),
  resolved INTEGER CHECK (resolved IN (0,1)),
  findings_json TEXT NOT NULL DEFAULT '[]',
  best_grade TEXT CHECK (best_grade IN ('right','partly','wrong','harmful','none')),
  cost_usd REAL, cost_source TEXT NOT NULL CHECK (cost_source IN ('usage_ledger','budget_ledger','study_file')),
  provenance_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS routing_measurements_key ON routing_measurements(role, job, condition_key);`;

/**
 * Ensure the three routing-measurement tables and their index exist on the caller's handle.
 * Idempotent: the `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` statements are no-ops on
 * a second call.
 *
 * @param {{getDb:() => import('better-sqlite3').Database}} deps the boot ensures catalog's getDb seam
 * @returns {import('better-sqlite3').Database} the handle the DDL ran on
 */
function ensureRoutingMeasurementsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(ROUTING_MEASUREMENTS_DDL);
  return db;
}

module.exports = {
  ensureRoutingMeasurementsSchema,
  ROUTING_MEASUREMENTS_DDL,
};
