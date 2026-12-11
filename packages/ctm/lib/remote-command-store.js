'use strict';

// Local durable receipts for the future trusted remote-command adapter. The
// caller supplies namespaceHash only after resolving authenticated identity;
// this store never derives authority from message fields, device labels, or
// installation IDs. Payload digests provide identity checks, not authentication.

const crypto = require('node:crypto');
const { REMOTE_COMMAND_RESULT_MAX_BYTES } = require('./remote-command-limits');

const INVALID_CODE = 'CTM_REMOTE_COMMAND_INVALID';
const MAX_PAYLOAD_BYTES = 256 * 1024;
const REASONS = new Set(['dispatch_unresolved', 'completion_unavailable', 'reconciliation_required']);

function invalid() {
  const error = new Error('Remote command input is invalid');
  error.code = INVALID_CODE;
  return error;
}

function isWellFormedUtf16(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function requireString(value, maxLength, { allowEmpty = false, controls = true } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.length > maxLength
      || !isWellFormedUtf16(value) || (controls && /[\u0000-\u001f\u007f]/u.test(value))) throw invalid();
  return value;
}

function requireHash(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw invalid();
  return value;
}

function validateEntry(entry) {
  try {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid();
    const namespaceHash = requireHash(entry.namespaceHash);
    const commandId = requireString(entry.commandId, 160);
    const instanceId = requireString(entry.instanceId, 160);
    const action = requireString(entry.action, 128);
    const sessionId = requireString(entry.sessionId, 160, { allowEmpty: true });
    const payloadHash = requireHash(entry.payloadHash);
    const claimNonce = requireString(entry.claimNonce, 160);
    return { namespaceHash, commandId, instanceId, action, sessionId, payloadHash, claimNonce };
  } catch (error) {
    if (error?.code === INVALID_CODE) throw error;
    throw invalid();
  }
}

function remoteCommandReceiptId(namespaceHash, commandId) {
  requireHash(namespaceHash);
  requireString(commandId, 160);
  return `remote-v2:${crypto.createHash('sha256')
    .update(JSON.stringify([namespaceHash, commandId]), 'utf8').digest('hex')}`;
}

function canonicalJson(value, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw invalid();
  const seen = new Set();
  const chunks = [];
  let remaining = maxBytes;
  function emit(token) {
    const bytes = Buffer.byteLength(token, 'utf8');
    if (bytes < 1 || bytes > remaining) throw invalid();
    remaining -= bytes;
    chunks.push(token);
  }
  function emitJsonString(value) {
    // UTF-8 output cannot be shorter than the JS string's UTF-16 code-unit
    // count. Check both cheap and encoded byte bounds before allocating the
    // escaped JSON token; the emitted token is charged exactly afterward.
    if (value.length > remaining || Buffer.byteLength(value, 'utf8') > remaining) throw invalid();
    emit(JSON.stringify(value));
  }
  function visit(item, depth) {
    if (depth > 64) throw invalid();
    if (item === null) { emit('null'); return; }
    if (typeof item === 'boolean') { emit(item ? 'true' : 'false'); return; }
    if (typeof item === 'string') { emitJsonString(item); return; }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw invalid();
      emit(JSON.stringify(item));
      return;
    }
    if (typeof item !== 'object') throw invalid();
    if (seen.has(item)) throw invalid();
    seen.add(item);
    try {
      if (Array.isArray(item)) {
        emit('[');
        // Every JSON array item and separator costs at least one byte, plus
        // the closing bracket. Reject impossible lengths before own-key scans.
        if (item.length > Math.floor(remaining / 2)) throw invalid();
        const ownKeys = Reflect.ownKeys(item);
        if (ownKeys.length !== item.length + 1) throw invalid();
        if (ownKeys.some((key) => key !== 'length'
            && !(typeof key === 'string' && /^(0|[1-9]\d*)$/u.test(key) && Number(key) < item.length))) throw invalid();
        for (let i = 0; i < item.length; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(item, i)) throw invalid();
          const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
          if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) throw invalid();
          if (i > 0) emit(',');
          visit(descriptor.value, depth + 1);
        }
        emit(']');
        return;
      }
      const proto = Object.getPrototypeOf(item);
      if (proto !== Object.prototype && proto !== null) throw invalid();
      emit('{');
      const keys = Reflect.ownKeys(item);
      if (keys.length > Math.floor(remaining / 5)) throw invalid();
      if (keys.some((key) => typeof key !== 'string')) throw invalid();
      // Before sorting, bound both key count and aggregate key bytes. A
      // serialized property needs at least an empty quoted key, colon, value,
      // and the object needs commas/its closing brace.
      let minimumRemaining = keys.length === 0 ? 1 : keys.length;
      for (const key of keys) {
        if (key.length > remaining - minimumRemaining - 4) throw invalid();
        minimumRemaining += Buffer.byteLength(key, 'utf8') + 4;
        if (minimumRemaining > remaining) throw invalid();
      }
      keys.sort();
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) throw invalid();
        if (i > 0) emit(',');
        emitJsonString(key);
        emit(':');
        visit(descriptor.value, depth + 1);
      }
      emit('}');
      return;
    } finally {
      seen.delete(item);
    }
  }
  visit(value, 0);
  return chunks.join('');
}

function remoteCommandPayloadHash(body) {
  try {
    return crypto.createHash('sha256').update(canonicalJson(body, MAX_PAYLOAD_BYTES), 'utf8').digest('hex');
  } catch (error) {
    if (error?.code === INVALID_CODE) throw error;
    throw invalid();
  }
}

/**
 * the ONE body-normalisation point that keeps a
 * secret out of durable storage. The message type declares which of its body fields must never be
 * written in the clear (`MESSAGE_REGISTRY[type].redactBody`, lib/remote-relay-protocol.js); this
 * replaces each named field with its sha256 and its LENGTH, so a receipt, a submission-ledger row, a
 * session diagnostic or a log line can prove what was sent without ever carrying it.
 *
 * The rule lives on the type, never on a `switch (message.type)` here: a new envelope that carries a
 * secret gets the same treatment by declaring the field, and nothing in this store has to be edited.
 *
 * @param {{redactBody?: string[]}|null|undefined} registryEntry  the type's MESSAGE_REGISTRY row
 * @param {object} body
 * @returns {object} `body` unchanged when the type declares no redaction, else a copy with each
 *   named field replaced by `<field>_sha256` + `<field>_length`
 */
function redactRemoteCommandBodyFields(registryEntry, body) {
  const keys = registryEntry && Array.isArray(registryEntry.redactBody) ? registryEntry.redactBody : [];
  if (!keys.length || !body || typeof body !== 'object') return body;
  const out = { ...body };
  for (const key of keys) {
    const value = out[key];
    delete out[key];
    if (typeof value !== 'string') continue;
    out[`${key}_sha256`] = crypto.createHash('sha256').update(value, 'utf8').digest('hex');
    out[`${key}_length`] = value.length;
  }
  return out;
}

function checkedNow(nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw invalid();
  return nowMs;
}

function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

function resultFromRow(row) {
  if (row.result_json == null) return null;
  try {
    return freezeDeep(JSON.parse(row.result_json));
  } catch {
    const error = new Error('Remote command receipt result is invalid');
    error.code = 'CTM_REMOTE_COMMAND_RESULT_INVALID';
    throw error;
  }
}

function receiptFromRow(row) {
  if (!row) return null;
  return freezeDeep({
    receiptId: row.receipt_id,
    namespaceHash: row.namespace_hash,
    commandId: row.command_id,
    instanceId: row.instance_id,
    action: row.action,
    sessionId: row.session_id,
    payloadHash: row.payload_hash,
    claimNonce: row.claim_nonce,
    state: row.state,
    result: resultFromRow(row),
    reason: row.reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function identityMatches(row, entry) {
  return row.namespace_hash === entry.namespaceHash
    && row.command_id === entry.commandId
    && row.instance_id === entry.instanceId
    && row.action === entry.action
    && row.session_id === entry.sessionId
    && row.payload_hash === entry.payloadHash;
}

function conflict() {
  return { state: 'conflict', acquired: false, error: 'remote_command_conflict' };
}

function reserveRemoteCommand(db, rawEntry, nowMs = Date.now()) {
  const entry = validateEntry(rawEntry);
  const at = checkedNow(nowMs);
  const receiptId = remoteCommandReceiptId(entry.namespaceHash, entry.commandId);
  return db.transaction(() => {
    const existing = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE receipt_id = ?').get(receiptId);
    if (existing) {
      if (!identityMatches(existing, entry)) return conflict();
      const receipt = receiptFromRow(existing);
      if (existing.state === 'completed') return { state: 'completed', acquired: false, receipt, result: receipt.result };
      return { state: existing.state, acquired: false, receipt };
    }
    db.prepare(`
      INSERT INTO ctm_remote_command_receipts
        (receipt_id, namespace_hash, command_id, instance_id, action, session_id, payload_hash,
         claim_nonce, state, result_json, reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, '', ?, ?)
    `).run(receiptId, entry.namespaceHash, entry.commandId, entry.instanceId, entry.action,
      entry.sessionId, entry.payloadHash, entry.claimNonce, at, at);
    const row = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE receipt_id = ?').get(receiptId);
    return { state: 'reserved', acquired: true, receipt: receiptFromRow(row) };
  }).immediate();
}

function serializeResult(result) {
  try {
    return canonicalJson(result, REMOTE_COMMAND_RESULT_MAX_BYTES);
  } catch (error) {
    if (error?.code === INVALID_CODE) throw error;
    throw invalid();
  }
}

function completeRemoteCommand(db, rawEntry, result, nowMs = Date.now()) {
  const entry = validateEntry(rawEntry);
  const at = checkedNow(nowMs);
  const receiptId = remoteCommandReceiptId(entry.namespaceHash, entry.commandId);
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE receipt_id = ?').get(receiptId);
    if (!row) return { state: 'not_found', acquired: false };
    if (!identityMatches(row, entry) || row.claim_nonce !== entry.claimNonce) return conflict();
    if (row.state === 'completed') {
      const receipt = receiptFromRow(row);
      return { state: 'completed', acquired: false, receipt, result: receipt.result };
    }
    if (row.state === 'unknown' && row.reason === 'reconciliation_required') {
      return { state: 'unknown', acquired: false, receipt: receiptFromRow(row) };
    }
    const resultJson = serializeResult(result);
    db.prepare(`
      UPDATE ctm_remote_command_receipts
         SET state = 'completed', result_json = ?, reason = '', updated_at = ?
       WHERE receipt_id = ? AND claim_nonce = ? AND state IN ('reserved', 'unknown')
    `).run(resultJson, at, receiptId, entry.claimNonce);
    const completed = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE receipt_id = ?').get(receiptId);
    const receipt = receiptFromRow(completed);
    return { state: 'completed', acquired: false, receipt, result: receipt.result };
  }).immediate();
}

function markRemoteCommandUnknown(db, rawEntry, reason, nowMs = Date.now()) {
  const entry = validateEntry(rawEntry);
  if (!REASONS.has(reason)) throw invalid();
  const at = checkedNow(nowMs);
  const receiptId = remoteCommandReceiptId(entry.namespaceHash, entry.commandId);
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE receipt_id = ?').get(receiptId);
    if (!row) return { state: 'not_found', acquired: false };
    if (!identityMatches(row, entry) || row.claim_nonce !== entry.claimNonce) return conflict();
    if (row.state === 'completed') {
      return { state: row.state, acquired: false, receipt: receiptFromRow(row) };
    }
    if (row.state === 'unknown') {
      if (reason !== 'reconciliation_required' || row.reason === 'reconciliation_required') {
        return { state: 'unknown', acquired: false, receipt: receiptFromRow(row) };
      }
      db.prepare(`
        UPDATE ctm_remote_command_receipts
           SET reason = ?, updated_at = ?
         WHERE receipt_id = ? AND claim_nonce = ? AND state = 'unknown'
           AND reason <> 'reconciliation_required'
      `).run('reconciliation_required', at, receiptId, entry.claimNonce);
      const updated = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE receipt_id = ?').get(receiptId);
      return { state: 'unknown', acquired: false, receipt: receiptFromRow(updated) };
    }
    db.prepare(`
      UPDATE ctm_remote_command_receipts
         SET state = 'unknown', reason = ?, updated_at = ?
       WHERE receipt_id = ? AND claim_nonce = ? AND state = 'reserved'
    `).run(reason, at, receiptId, entry.claimNonce);
    const updated = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE receipt_id = ?').get(receiptId);
    return { state: 'unknown', acquired: false, receipt: receiptFromRow(updated) };
  }).immediate();
}

function getRemoteCommandReceipt(db, selector) {
  if (!db || typeof db.prepare !== 'function') throw invalid();
  let namespaceHash;
  let commandId;
  try {
    if (!selector || typeof selector !== 'object' || Array.isArray(selector)) throw invalid();
    namespaceHash = requireHash(selector.namespaceHash);
    commandId = requireString(selector.commandId, 160);
  } catch (error) {
    if (error?.code === INVALID_CODE) throw error;
    throw invalid();
  }
  const receiptId = remoteCommandReceiptId(namespaceHash, commandId);
  const row = db.prepare('SELECT * FROM ctm_remote_command_receipts WHERE receipt_id = ?').get(receiptId);
  if (!row) return null;
  if (row.namespace_hash !== namespaceHash || row.command_id !== commandId) return null;
  return receiptFromRow(row);
}

module.exports = {
  completeRemoteCommand,
  getRemoteCommandReceipt,
  markRemoteCommandUnknown,
  redactRemoteCommandBodyFields,
  remoteCommandPayloadHash,
  remoteCommandReceiptId,
  reserveRemoteCommand,
};
