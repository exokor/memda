'use strict';

// v75: the durable no-echo scan offset — ONE row per session holding how far a model-pin
// backfill has already looked in this session's provider transcript, plus the file identity
// (dev/ino) that offset belongs to. A restore whose transcript is unchanged then reads NOTHING
// instead of re-scanning the whole transcript file (the backfill's cost is dominated by the bytes
// it reads, and a settled transcript in practice yields a no-echo scan).
//
// WHY AN ENSURE-ONLY MODULE (no ladder step). The CTM migration ladder is CLOSED at v64
// (packages/shared/release-schema.json `domains.ctm.versions` = 1..64), so a new table cannot add a step to
// it: every v65+ module (v70-owner-questions, v71-oneoff-attempts, v72-turn-routes,
// v74-session-groups) is ensure-only and reached from its own store. That is the case here too —
// lib/storage/session-lead-model-store.js#createSessionLeadModelStore runs this DDL the first time a
// scan is recorded on a given handle (the lib/storage/session-edit-paths-store.js convention). This
// module is also what lib/db-schema-source-files.js lists, so tests/domain-tagging-gate.test.js's
// "every declared table is classified" sweep sees it and lib/db-domain-tables.js's
// `lead_model_pin_scans: 'core'` entry is the classification it checks.
//
// ONLY `CREATE TABLE IF NOT EXISTS`, so a re-run (a restored snapshot, a partially upgraded file,
// or a database that already took this step) writes nothing. No foreign key: a row is a cache of a
// fact about a file on disk, and the session-delete path PURGES it explicitly
// (lib/prompt-purge-store.js lists the table beside session_diagnostics, exactly as the pin row).
//
// DOMAIN. 'core' in lib/db-domain-tables.js, beside `session_lead_model`: it is read on the restore
// path next to the pin and written once per no-echo scan, so it belongs on the same writer.
//
// `scanned_to_bytes` is a LINE BOUNDARY (the byte after the last `\n` the scan covered), never a
// mid-line offset: the caller only ever resumes from an offset it can start a line at. `file_dev` /
// `file_ino` are the identity the offset was measured against, so a replaced file (a new ino)
// rescans from 0 instead of trusting a stale offset.

const LEAD_MODEL_PIN_SCANS_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS lead_model_pin_scans (
    ctm_session_id   TEXT PRIMARY KEY,
    scanned_to_bytes INTEGER NOT NULL,
    file_dev         INTEGER NOT NULL,
    file_ino         INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
  )`,
]);

const _ensured = new WeakSet();

/**
 * The idempotent schema ensure. The only caller is
 * lib/storage/session-lead-model-store.js#createSessionLeadModelStore's first write on a handle.
 * @param {{getDb: () => object}} deps
 * @returns {object} the handle it ensured
 */
function ensureLeadModelPinScansSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  for (const sql of LEAD_MODEL_PIN_SCANS_DDL) db.exec(sql);
  return db;
}

/** Once per handle: the store calls this, never a hot path. Idempotent. */
function ensureLeadModelPinScans(db) {
  if (!db || _ensured.has(db)) return db;
  ensureLeadModelPinScansSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

module.exports = {
  LEAD_MODEL_PIN_SCANS_DDL,
  ensureLeadModelPinScansSchema,
  ensureLeadModelPinScans,
};
