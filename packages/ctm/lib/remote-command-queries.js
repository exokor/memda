'use strict';

const { submissionFromRow } = require('./remote-relay-store');
const { remoteCommandReceiptId } = require('./remote-command-store');
const { CARRIED_INPUT_ACTION, submissionTypeForAction } = require('./remote-command-purpose');

const HASH_RE = /^[a-f0-9]{64}$/u;
const RECEIPT_ID_RE = /^remote-v2:[a-f0-9]{64}$/u;
const MAX_IDENTIFIER_LENGTH = 160;
const SUBMISSION_COLUMNS = `s.message_id, s.session_id, s.device_id, s.message_type, s.text_hash,
  s.text_preview, s.status, s.result_json, s.attempts, s.created_at, s.updated_at,
  s.accepted_at, s.expires_at, s.last_error`;

function invalidSelector() {
  return new TypeError('invalid remote command selector');
}

function invalidStoredIdentity() {
  return new Error('invalid stored remote command identity');
}

function validText(value, { allowEmpty = false, maxLength = MAX_IDENTIFIER_LENGTH } = {}) {
  return typeof value === 'string'
    && value.length <= maxLength
    && value.trim() === value
    && (allowEmpty || value.length > 0)
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function requireDb(db) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('readonly database handle is required');
}

function validateIdentity(row, receiptId) {
  if (!row
    || row.receipt_id !== receiptId
    || typeof row.receipt_id !== 'string'
    || !RECEIPT_ID_RE.test(row.receipt_id)
    || typeof row.namespace_hash !== 'string'
    || !HASH_RE.test(row.namespace_hash)
    || !validText(row.command_id)
    || !validText(row.instance_id)
    || !validText(row.action, { maxLength: 128 })
    || !validText(row.session_id, { allowEmpty: true })) {
    throw invalidStoredIdentity();
  }
  try {
    if (remoteCommandReceiptId(row.namespace_hash, row.command_id) !== row.receipt_id) {
      throw invalidStoredIdentity();
    }
  } catch {
    throw invalidStoredIdentity();
  }
  return {
    receiptId: row.receipt_id,
    namespaceHash: row.namespace_hash,
    commandId: row.command_id,
    instanceId: row.instance_id,
    action: row.action,
    sessionId: row.session_id,
  };
}

function hasLegacyRemoteCommandPresence(db, selector) {
  const commandId = selector && selector.commandId;
  if (!validText(commandId)) throw invalidSelector();
  requireDb(db);
  for (const table of ['ctm_remote_message_idempotency', 'ctm_remote_submissions']) {
    try {
      if (db.prepare(`SELECT 1 FROM ${table} WHERE message_id = ? LIMIT 1`).get(commandId)) return true;
    } catch (error) {
      if (/no such table/i.test(String(error && error.message))) continue;
      throw error;
    }
  }
  return false;
}

function getRemoteCommandPublicIdentity(db, selector) {
  const receiptId = selector && selector.receiptId;
  if (typeof receiptId !== 'string' || !RECEIPT_ID_RE.test(receiptId)) throw invalidSelector();
  requireDb(db);
  const row = db.prepare(`
    SELECT receipt_id, namespace_hash, command_id, instance_id, action, session_id
    FROM ctm_remote_command_receipts
    WHERE receipt_id = ?
  `).get(receiptId);
  if (!row) return null;
  return Object.freeze(validateIdentity(row, receiptId));
}

function requireListSelector(options) {
  const namespaceHash = options && options.namespaceHash;
  const instanceId = options && options.instanceId;
  const sessionId = options && options.sessionId === undefined ? '' : options?.sessionId;
  const sinceMs = options && options.sinceMs === undefined ? 0 : options?.sinceMs;
  const limit = options && options.limit === undefined ? 50 : options?.limit;
  if (typeof namespaceHash !== 'string' || !HASH_RE.test(namespaceHash)
    || !validText(instanceId)
    || !validText(sessionId, { allowEmpty: true })
    || !Number.isSafeInteger(sinceMs) || sinceMs < 0
    || !Number.isFinite(limit) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw invalidSelector();
  }
  return { namespaceHash, instanceId, sessionId, sinceMs, limit };
}

function listScopedRemoteSubmissions(db, options = {}) {
  const selector = requireListSelector(options);
  requireDb(db);

  // A missing receipt table means core schema is not ready; only submissions are lazy.
  db.prepare('SELECT 1 FROM ctm_remote_command_receipts LIMIT 0').all();
  const sessionClause = selector.sessionId ? 'AND s.session_id = ?' : '';
  const sql = `
    SELECT ${SUBMISSION_COLUMNS},
      r.receipt_id AS _remote_receipt_id,
      r.namespace_hash AS _remote_namespace_hash,
      r.command_id AS _remote_command_id,
      r.instance_id AS _remote_instance_id,
      r.action AS _remote_action,
      r.session_id AS _remote_session_id
    FROM ctm_remote_submissions AS s
    INNER JOIN ctm_remote_command_receipts AS r ON s.message_id = r.receipt_id
    WHERE r.namespace_hash = ?
      AND r.instance_id = ?
      AND s.updated_at >= ?
      AND (s.message_type = r.action OR (r.action = ? AND s.message_type = ?))
      AND s.session_id = r.session_id
      ${sessionClause}
    ORDER BY s.updated_at DESC, s.message_id ASC
    LIMIT ?
  `;
  let rows;
  try {
    rows = selector.sessionId
      ? db.prepare(sql).all(selector.namespaceHash, selector.instanceId, selector.sinceMs,
        CARRIED_INPUT_ACTION, submissionTypeForAction(CARRIED_INPUT_ACTION),
        selector.sessionId, selector.limit)
      : db.prepare(sql).all(selector.namespaceHash, selector.instanceId, selector.sinceMs,
        CARRIED_INPUT_ACTION, submissionTypeForAction(CARRIED_INPUT_ACTION), selector.limit);
  } catch (error) {
    if (/no such table:\s*ctm_remote_submissions/i.test(String(error && error.message))) return [];
    throw error;
  }
  return rows.map((row) => {
    const identity = validateIdentity({
      receipt_id: row._remote_receipt_id,
      namespace_hash: row._remote_namespace_hash,
      command_id: row._remote_command_id,
      instance_id: row._remote_instance_id,
      action: row._remote_action,
      session_id: row._remote_session_id,
    }, row._remote_receipt_id);
    const submission = submissionFromRow(row);
    return { ...submission, _remoteCommand: identity };
  });
}

module.exports = {
  getRemoteCommandPublicIdentity,
  hasLegacyRemoteCommandPresence,
  listScopedRemoteSubmissions,
};
