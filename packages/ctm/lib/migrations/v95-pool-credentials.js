'use strict';

// The two credential
// tables — the HUB-side ciphertext envelope store and the per-machine local item ledger.
//
//   * pool_credential_envelopes — HUB (any machine with members): one row per item revision, holding
//     the signed header, the SEALED payload (ciphertext only) and the per-recipient wraps. The hub
//     never decrypts and never stores plaintext.
//   * pool_credential_local — EVERY machine: one row per item, its group, rev (HLC), origin, the
//     local change digest, provenance own|pool, a display label (never secret) and a status code.
//
// ENSURE-ONLY, LIKE v79/v93 (the CTM numbered ladder is frozen at v64, packages/shared/release-schema.json
// `domains.ctm.versions`): the caller is the boot ensures catalog
// (db/parts/05-migrate-to.js#_bootEnsuresCatalog, label `pool-credentials`), on the flip-aware CORE
// handle the pool-config registers live on. Nothing here references another table, so idempotence
// needs no create-order: two `CREATE TABLE IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
//
// DOMAIN. Both tables are classified 'core' in lib/db-domain-tables.js, exactly like the
// pool_config_registers rows they sit beside.
//
// THE DDL IS VERBATIM (a single literal, never concatenated: the tests/migrate-column-classes
// sweep reads the table/column text out of this file, and this file is the DDL contract).

/* eslint-disable */
const POOL_CREDENTIALS_DDL = `
CREATE TABLE IF NOT EXISTS pool_credential_envelopes (
  item_key TEXT PRIMARY KEY, group_id TEXT NOT NULL, rev INTEGER NOT NULL, origin_instance_id TEXT NOT NULL,
  tombstone INTEGER NOT NULL DEFAULT 0,
  header_json TEXT NOT NULL, payload_json TEXT, sig TEXT NOT NULL,
  wraps_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS pool_credential_local (
  item_key TEXT PRIMARY KEY, group_id TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0,
  origin_instance_id TEXT NOT NULL DEFAULT '', digest TEXT NOT NULL DEFAULT '',
  provenance TEXT NOT NULL DEFAULT 'own' CHECK (provenance IN ('own','pool')),
  label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unknown', status_code TEXT NOT NULL DEFAULT '', status_detail TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')));`;
/* eslint-enable */

// The idempotent schema ensure. A getDb that is missing is a programming error and throws (never a
// silent no-op that would leave the tables uncreated and every later envelope write failing).
function ensurePoolCredentialsSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(POOL_CREDENTIALS_DDL);
  return db;
}

module.exports = {
  ensurePoolCredentialsSchema,
  POOL_CREDENTIALS_DDL,
};
