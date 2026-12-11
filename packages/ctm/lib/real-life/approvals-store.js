'use strict';

// The thin store over `real_life_approvals`.
//
// THE SCHEMA IS NOT HERE. The DDL lives in lib/migrations/v106-real-life-approvals.js — the sanctioned
// DDL home (lint/ddl-outside-runner.config.json) and a SCHEMA_SOURCE_FILE (lib/db-schema-source-files.js),
// exactly as v105 owns program_forward_outbox. This module is the thin store on top: it holds NO raw DDL
// and calls the migration's ensure-only guard on first use, so a caller may ensure on every write.
//
// ENSURE-ONLY, NO BOOT CALL. Nothing calls this module at boot (there is no ladder step — the ladder is
// frozen); a machine that never mints an approval never grows the table. The ensure is idempotent and
// remembered per handle by v106 itself.
//
// owner_words is the ONE sensitive column: `publicRow` deliberately omits it, and no function here logs a
// value or a row's text. The idempotency key is the partial unique index (active rows only), so a revoked
// row frees the key for a fresh approval.

const crypto = require('node:crypto');
const { ensureRealLifeApprovalsSchema } = require('../migrations/v106-real-life-approvals');

/** The columns every read selects; owner_words is deliberately NOT selected by `publicRow`'s callers. */
const ALL_COLUMNS = 'id, repo_root, path, family, value_sha256, basis, basis_ref, owner_words, requested_by_session, created_at, revoked_at, revoked_by_session, revoke_reason';

/** `rla_` + 16 lowercase hex characters (8 random bytes). */
function mintId() {
  return `rla_${crypto.randomBytes(8).toString('hex')}`;
}

function ensureApprovalsSchema(db) {
  if (db) ensureRealLifeApprovalsSchema({ getDb: () => db });
  return db;
}

/**
 * Mint one approval row. The caller has already passed the basis gate.
 * @param {object} db an already-ensured core handle
 * @param {{repo_root:string, path:string, family:string, value_sha256:string, basis:string,
 *   basis_ref:string|null, owner_words:string, requested_by_session:string}} fields
 * @returns {object} the stored row (all columns)
 */
function insertApproval(db, fields) {
  ensureApprovalsSchema(db);
  const id = mintId();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO real_life_approvals
      (id, repo_root, path, family, value_sha256, basis, basis_ref, owner_words, requested_by_session, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, String(fields.repo_root), String(fields.path), String(fields.family), String(fields.value_sha256),
      String(fields.basis), fields.basis_ref == null ? null : String(fields.basis_ref), String(fields.owner_words),
      String(fields.requested_by_session), now);
  return getApprovalById(db, id);
}

/** One row by id (all columns), or null. */
function getApprovalById(db, id) {
  if (!db || typeof db.prepare !== 'function') return null;
  ensureApprovalsSchema(db);
  return db.prepare(`SELECT ${ALL_COLUMNS} FROM real_life_approvals WHERE id = ?`).get(String(id)) || null;
}

/** The ACTIVE row for a key, or null — the idempotency read. */
function findActiveApproval(db, key) {
  ensureApprovalsSchema(db);
  return db.prepare(`SELECT ${ALL_COLUMNS} FROM real_life_approvals
      WHERE repo_root = ? AND path = ? AND family = ? AND value_sha256 = ? AND revoked_at IS NULL LIMIT 1`)
    .get(String(key.repo_root), String(key.path), String(key.family), String(key.value_sha256)) || null;
}

/** Revoke one active row; a no-op on an absent or already-revoked id. Returns the (re-read) row or null. */
function revokeApproval(db, id, { by_session, reason } = {}) {
  ensureApprovalsSchema(db);
  db.prepare(`UPDATE real_life_approvals SET revoked_at = ?, revoked_by_session = ?, revoke_reason = ?
      WHERE id = ? AND revoked_at IS NULL`)
    .run(new Date().toISOString(), by_session == null ? null : String(by_session),
      reason == null ? null : String(reason), String(id));
  return getApprovalById(db, id);
}

/** The public projection for GET — never carries owner_words. */
function publicRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    repo_root: String(row.repo_root),
    path: String(row.path),
    family: String(row.family),
    value_sha256: String(row.value_sha256),
    revoked: Boolean(row.revoked_at),
  };
}

module.exports = {
  ALL_COLUMNS,
  mintId,
  ensureApprovalsSchema,
  insertApproval,
  getApprovalById,
  findActiveApproval,
  revokeApproval,
  publicRow,
};
