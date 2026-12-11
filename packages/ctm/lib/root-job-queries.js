'use strict';

const { remoteCommandReceiptId, remoteCommandPayloadHash, getRemoteCommandReceipt } = require('./remote-command-store');
const { normalizeSubmissionSource } = require('./prompt-submission-contract');
const { ROOT_PROMPT_ACTION, ROOT_DELIVERY_ACTION } = require('./remote-command-purpose');
const { REMOTE_COMMAND_RESULT_MAX_BYTES } = require('./remote-command-limits');
const crypto = require('node:crypto');

const HASH_RE = /^[a-f0-9]{64}$/u;
const ROOT_COMMAND_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const MAX_ID = 160;

function invalidSelector() {
  return new TypeError('invalid root job selector');
}

function safeText(value, max = MAX_ID) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validateSelector(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) throw invalidSelector();
  const { namespaceHash, commandId, instanceId, sessionId, intentHash } = value;
  if (typeof namespaceHash !== 'string' || !HASH_RE.test(namespaceHash)
    || typeof commandId !== 'string' || !ROOT_COMMAND_ID_RE.test(commandId)
    || commandId.startsWith('remote-v2:')
    || !safeText(instanceId) || !safeText(sessionId)
    || typeof intentHash !== 'string' || !HASH_RE.test(intentHash)) throw invalidSelector();
  return { namespaceHash, commandId, instanceId, sessionId, intentHash };
}

function requireDb(db) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('readonly database handle is required');
}

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validSubmissionStatus(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
    && /^[a-z][a-z0-9_]*$/u.test(value);
}

function withinResultLimit(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= REMOTE_COMMAND_RESULT_MAX_BYTES;
  } catch {
    return false;
  }
}

function readParent(db, selector) {
  const receiptId = remoteCommandReceiptId(selector.namespaceHash, selector.commandId);
  let parent;
  try {
    parent = getRemoteCommandReceipt(db, { namespaceHash: selector.namespaceHash, commandId: selector.commandId });
  } catch (error) {
    if (/no such table:\s*ctm_remote_command_receipts/i.test(String(error?.message))) throw error;
    return null;
  }
  if (!parent) return null;
  const expectedPayloadHash = remoteCommandPayloadHash({
    session_id: selector.sessionId, intent_version: 1, intent_hash: selector.intentHash,
  });
  if (parent.receiptId !== receiptId || parent.namespaceHash !== selector.namespaceHash
    || parent.commandId !== selector.commandId || parent.instanceId !== selector.instanceId
    || parent.action !== ROOT_PROMPT_ACTION || parent.sessionId !== selector.sessionId
    || !safeText(parent.claimNonce) || parent.state !== 'completed'
    || parent.payloadHash !== expectedPayloadHash) return null;

  const wrapped = parent.result;
  const result = wrapped?.result;
  const job = result?.root_job;
  if (!withinResultLimit(wrapped) || !wrapped || wrapped.ok !== true || wrapped.type !== ROOT_PROMPT_ACTION
    || !result || result.ok !== true || result.status !== 'accepted'
    || result.submission_id !== selector.commandId || !job || job.version !== 1
    || job.session_id !== selector.sessionId || job.intent_hash !== selector.intentHash
    || typeof job.text_hash !== 'string' || !HASH_RE.test(job.text_hash)
    || !Number.isSafeInteger(job.text_bytes) || job.text_bytes < 1
    || typeof job.source !== 'string' || normalizeSubmissionSource(job.source) !== job.source
    || !Number.isSafeInteger(job.expires_at)) return null;

  let submission;
  try {
    submission = db.prepare(`SELECT message_id, session_id, message_type, text_hash, status, attempts, created_at, expires_at
      FROM ctm_remote_submissions WHERE message_id = ? LIMIT 1`).get(receiptId);
  } catch (error) {
    if (/no such table:\s*ctm_remote_submissions/i.test(String(error?.message))) return null;
    throw error;
  }
  if (!submission) return null;
  if (submission.message_id !== receiptId || submission.session_id !== selector.sessionId
    || submission.message_type !== ROOT_PROMPT_ACTION || submission.text_hash !== job.text_hash.slice(0, 32)
    || !validCount(submission.created_at) || !validCount(submission.attempts)
    || !validSubmissionStatus(submission.status)
    || !Number.isSafeInteger(submission.expires_at) || submission.expires_at <= submission.created_at
    || job.expires_at !== submission.expires_at) return null;
  return Object.freeze({
    receiptId, namespaceHash: selector.namespaceHash, commandId: selector.commandId,
    instanceId: selector.instanceId, sessionId: selector.sessionId, intentHash: selector.intentHash,
    textHash: job.text_hash, textBytes: job.text_bytes, source: job.source, createdAt: submission.created_at,
    expiresAt: submission.expires_at,
    attempts: submission.attempts, status: submission.status,
  });
}

function getAcceptedRootJobMetadata(db, rawSelector) {
  const selector = validateSelector(rawSelector);
  requireDb(db);
  return readParent(db, selector);
}

function getAcceptedRootJobText(db, rawSelector) {
  const selector = validateSelector(rawSelector);
  const expectedTextBytes = rawSelector.expectedTextBytes;
  if (!Number.isSafeInteger(expectedTextBytes) || expectedTextBytes < 1
    || expectedTextBytes > Number.MAX_SAFE_INTEGER - 16 * 1024) {
    throw new TypeError('invalid root job text byte budget');
  }
  requireDb(db);
  const metadata = readParent(db, selector);
  if (!metadata || metadata.textBytes !== expectedTextBytes) return null;
  let row;
  try {
    row = db.prepare(`SELECT text FROM ctm_remote_submission_text WHERE message_id = ? LIMIT 1`)
      .get(metadata.receiptId);
  } catch (error) {
    if (/no such table:\s*ctm_remote_submission_text/i.test(String(error?.message))) return null;
    throw error;
  }
  if (!row || typeof row.text !== 'string') return null;
  const buffer = Buffer.from(row.text, 'utf8');
  if (buffer.byteLength !== expectedTextBytes
    || crypto.createHash('sha256').update(buffer).digest('hex') !== metadata.textHash) return null;
  return { metadata, buffer };
}

function getLatestRootJobDeliveryReceipt(db, rawSelector) {
  const selector = validateSelector(rawSelector);
  requireDb(db);
  const parent = readParent(db, selector);
  if (!parent) return { ok: false, code: 'root_job_unavailable' };
  const commandPrefix = `${parent.receiptId}:delivery`;
  const prefix = `${commandPrefix}:`;
  const latest = db.prepare(`SELECT command_id FROM ctm_remote_command_receipts
    WHERE namespace_hash = ? AND command_id >= ? AND command_id < ?
    ORDER BY command_id DESC LIMIT 1`).get(selector.namespaceHash, prefix, `${commandPrefix};`);
  if (!latest) return { ok: true, parent, latest: null };
  const suffix = typeof latest.command_id === 'string' && latest.command_id.startsWith(prefix)
    ? latest.command_id.slice(prefix.length) : '';
  if (!/^[0-9]{16}$/u.test(suffix)) return { ok: false, code: 'root_job_unavailable' };
  const sequence = Number(suffix);
  if (!Number.isSafeInteger(sequence) || sequence < 1 || String(sequence).padStart(16, '0') !== suffix) {
    return { ok: false, code: 'root_job_unavailable' };
  }
  const commandId = latest.command_id;
  let receipt;
  try {
    receipt = getRemoteCommandReceipt(db, { namespaceHash: selector.namespaceHash, commandId });
  } catch {
    return { ok: false, code: 'root_job_unavailable' };
  }
  if (!receipt || receipt.commandId !== commandId || receipt.namespaceHash !== selector.namespaceHash
    || receipt.receiptId !== remoteCommandReceiptId(selector.namespaceHash, commandId)
    || receipt.instanceId !== selector.instanceId || receipt.action !== ROOT_DELIVERY_ACTION
    || receipt.sessionId !== selector.sessionId || !safeText(receipt.claimNonce)
    || !['reserved', 'completed', 'unknown'].includes(receipt.state)) {
    return { ok: false, code: 'root_job_unavailable' };
  }
  if (receipt.state === 'completed' && !withinResultLimit(receipt.result)) {
    return { ok: false, code: 'root_job_unavailable' };
  }
  const expectedHash = remoteCommandPayloadHash({
    parent_receipt_id: parent.receiptId, intent_hash: parent.intentHash,
    text_hash: parent.textHash, session_id: parent.sessionId, delivery_sequence: sequence,
  });
  if (receipt.payloadHash !== expectedHash) return { ok: false, code: 'root_job_unavailable' };
  return { ok: true, parent, latest: Object.freeze({ ...receipt, sequence }) };
}

module.exports = { getAcceptedRootJobMetadata, getAcceptedRootJobText, getLatestRootJobDeliveryReceipt };
