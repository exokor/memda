'use strict';

const { recordDraftRequestCancellation } = require('./terminal-draft-cancellation-record');

// This ledger is separate from the current draft snapshot. Supersede/replay must never replace it.
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function requireTransaction(d) {
  if (d.inTransaction !== true) {
    fail('CTM_DRAFT_ADMISSION_TRANSACTION_REQUIRED', 'Draft delivery decisions require an active core transaction');
  }
}
function identity(value) { return typeof value === 'string' && value.trim().length > 0; }
function timestamp(value) { return Number.isSafeInteger(value) && value >= 0; }
function validClaim(input) {
  return identity(input.attachmentId) && identity(input.attemptId) && identity(input.grantNonce);
}
function readAttempt(d, attachmentId, attemptId) {
  return d.prepare(`SELECT * FROM terminal_draft_delivery_ledger
    WHERE attachment_id = ? AND attempt_id = ?`).get(attachmentId, attemptId) || null;
}

// A fresh insert is the only dispatch grant. A read/replay, even with the same nonce, never grants.
function grantDispatchOnHandle(d, input = {}) {
  requireTransaction(d);
  if (!validClaim(input) || !identity(input.sessionId) || !timestamp(input.nowMs)
    || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
    return { dispatchGranted: false, reason: 'invalid-request' };
  }
  const row = d.prepare(`SELECT session_id, revision, state, delivery_attempt_id, client_request_id,
    current_image_id, working_path FROM terminal_draft_images WHERE attachment_id = ?`).get(input.attachmentId);
  if (!row) return { dispatchGranted: false, reason: 'not-found' };
  if (row.session_id !== input.sessionId) return { dispatchGranted: false, reason: 'owner-mismatch' };
  if (Number(row.revision) !== input.expectedRevision) return { dispatchGranted: false, reason: 'revision-conflict' };
  if (row.state !== 'delivery_pending') return { dispatchGranted: false, reason: 'not-pending' };
  if (row.delivery_attempt_id !== input.attemptId) return { dispatchGranted: false, reason: 'attempt-not-current' };
  if (row.current_image_id == null || !d.prepare('SELECT 1 FROM images WHERE id = ?').get(row.current_image_id)) {
    return { dispatchGranted: false, reason: 'image-not-found' };
  }
  if (row.client_request_id && d.prepare(`SELECT 1 FROM terminal_draft_request_cancellations
    WHERE session_id = ? AND request_id = ?`).get(row.session_id, row.client_request_id)) {
    return { dispatchGranted: false, reason: 'request-cancelled' };
  }
  if (d.prepare(`SELECT 1 FROM media_journal_applied
    WHERE kind = 'terminal-draft-purge' AND attachment_id = ? LIMIT 1`).get(input.attachmentId)) {
    return { dispatchGranted: false, reason: 'purged' };
  }
  const result = d.prepare(`INSERT INTO terminal_draft_delivery_ledger
    (attachment_id, attempt_id, session_id, request_id, revision, image_id, working_path,
      grant_nonce, state, granted_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'admitted', ?)
    ON CONFLICT(attachment_id, attempt_id) DO NOTHING`).run(input.attachmentId, input.attemptId,
    row.session_id, row.client_request_id || '', row.revision, row.current_image_id,
    row.working_path || '', input.grantNonce, input.nowMs);
  return result.changes === 1
    ? { dispatchGranted: true, grantNonce: input.grantNonce }
    : { dispatchGranted: false, reason: 'already-granted' };
}

function claimedAttempt(d, input) {
  requireTransaction(d);
  if (!validClaim(input) || !identity(input.sessionId) || !timestamp(input.nowMs)) return { ok: false, reason: 'invalid-request' };
  const row = readAttempt(d, input.attachmentId, input.attemptId);
  if (!row) return { ok: false, reason: 'ledger-missing' };
  if (row.session_id !== input.sessionId) return { ok: false, reason: 'owner-mismatch' };
  if (row.grant_nonce !== input.grantNonce) return { ok: false, reason: 'nonce-mismatch' };
  return { ok: true, row };
}

function markDraftDeliveryPostedOnHandle(d, input = {}) {
  const found = claimedAttempt(d, input);
  if (!found.ok) return found;
  if (found.row.state !== 'admitted') return { ok: false, reason: 'state', state: found.row.state };
  const result = d.prepare(`UPDATE terminal_draft_delivery_ledger
    SET state = 'posted_unproven', posted_at_ms = ?
    WHERE attachment_id = ? AND attempt_id = ? AND grant_nonce = ? AND state = 'admitted'`)
    .run(input.nowMs, input.attachmentId, input.attemptId, input.grantNonce);
  return { ok: result.changes === 1, state: 'posted_unproven' };
}

function withdrawDraftDeliveryOnHandle(d, input = {}) {
  const found = claimedAttempt(d, input);
  if (!found.ok) return found;
  // The caller owns the nonce and must have definitive evidence that its dispatch never entered.
  if (!['preflight-refused', 'pre-dispatch-abandoned'].includes(input.evidence)) {
    return { ok: false, reason: 'insufficient-evidence' };
  }
  if (found.row.state !== 'admitted') return { ok: false, reason: 'state', state: found.row.state };
  const result = d.prepare(`UPDATE terminal_draft_delivery_ledger SET state = 'withdrawn', settled_at_ms = ?
    WHERE attachment_id = ? AND attempt_id = ? AND grant_nonce = ? AND state = 'admitted'`)
    .run(input.nowMs, input.attachmentId, input.attemptId, input.grantNonce);
  return { ok: result.changes === 1, state: 'withdrawn' };
}

function recordDraftDeliveryAckOnHandle(d, input = {}) {
  requireTransaction(d);
  if (!['written', 'failed'].includes(input.outcome)) {
    fail('CTM_DRAFT_DELIVERY_ACK_INVALID', 'Draft write acknowledgement requires an explicit outcome');
  }
  const found = claimedAttempt(d, input);
  if (!found.ok) return found;
  const next = input.outcome === 'written' ? 'write_confirmed' : 'write_failed';
  if (found.row.state === next) return { ok: true, replay: true, state: next };
  if (!['admitted', 'posted_unproven'].includes(found.row.state)) {
    return { ok: false, reason: 'state', state: found.row.state };
  }
  const result = d.prepare(`UPDATE terminal_draft_delivery_ledger SET state = ?, settled_at_ms = ?
    WHERE attachment_id = ? AND attempt_id = ? AND grant_nonce = ? AND state IN ('admitted', 'posted_unproven')`)
    .run(next, input.nowMs, input.attachmentId, input.attemptId, input.grantNonce);
  return { ok: result.changes === 1, state: next };
}

// Tombstone and answer share the admission transaction. Confirmed/partial writes cannot be cancelled.
function cancelDraftRequestOnHandle(d, input = {}) {
  requireTransaction(d);
  if (!identity(input.sessionId) || !identity(input.requestId) || !timestamp(input.nowMs)) {
    fail('CTM_DRAFT_IDENTITY_INVALID', 'Draft cancellation requires a session, request and timestamp');
  }
  recordDraftRequestCancellation(d,
    { sessionId: input.sessionId, requestId: input.requestId, cancelledAtMs: input.nowMs });
  const retained = d.prepare(`SELECT attempt_id, state FROM terminal_draft_delivery_ledger
    WHERE session_id = ? AND request_id = ? AND state != 'withdrawn' ORDER BY attempt_id`)
    .all(input.sessionId, input.requestId);
  return retained.length
    ? { dispatchCancelled: false, reason: 'dispatch-admitted', attempts: retained.map(row => row.attempt_id) }
    : { dispatchCancelled: true, reason: 'no-admitted-attempt' };
}

function hasRetainedDraftDeliveryOnHandle(d, { attachmentId, workingPath, imageId } = {}) {
  requireTransaction(d);
  const predicates = [];
  const values = [];
  for (const [column, value] of [['attachment_id', attachmentId], ['working_path', workingPath], ['image_id', imageId]]) {
    if (value == null || value === '') continue;
    predicates.push(`${column} = ?`);
    values.push(value);
  }
  return predicates.length > 0 && !!d.prepare(`SELECT 1 FROM terminal_draft_delivery_ledger
    WHERE state != 'withdrawn' AND (${predicates.join(' OR ')}) LIMIT 1`).get(...values);
}

function retainDraftImagesForPromptDeletionOnHandle(d, promptIds) {
  requireTransaction(d);
  const detach = d.prepare(`UPDATE images SET prompt_id = NULL WHERE prompt_id = ? AND EXISTS (
    SELECT 1 FROM terminal_draft_delivery_ledger l WHERE l.image_id = images.id AND l.state != 'withdrawn')`);
  for (const id of new Set(promptIds)) detach.run(id);
}

module.exports = { retainDraftImagesForPromptDeletionOnHandle, hasRetainedDraftDeliveryOnHandle, grantDispatchOnHandle,
  markDraftDeliveryPostedOnHandle, withdrawDraftDeliveryOnHandle,
  recordDraftDeliveryAckOnHandle, cancelDraftRequestOnHandle };
