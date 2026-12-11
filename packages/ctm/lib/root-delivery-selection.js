'use strict';

const { remoteCommandReceiptId, remoteCommandPayloadHash } = require('./remote-command-store');
const { normalizeSubmissionSource } = require('./prompt-submission-contract');
const { ROOT_DELIVERY_ACTION } = require('./remote-command-purpose');

const HASH_RE = /^[a-f0-9]{64}$/u;
const ROOT_COMMAND_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const STATES = new Set(['reserved', 'completed', 'unknown']);
const PREFLIGHT_BLOCKERS = new Set([
  'session_not_live', 'session_input_in_flight', 'session_resume_not_ready',
  'session_waiting_for_approval', 'command_deferred_until_idle', 'lead_model_switching',
  'provider_not_ready',
]);
const AUTOMATIC_BLOCKERS = new Set([
  'session_input_in_flight', 'session_resume_not_ready', 'command_deferred_until_idle',
  // the lead-model switch is relaunching the session: nothing was written; re-drive once it settles.
  'lead_model_switching',
  // the relaunched agent TUI has not drawn its composer yet: nothing was written; re-drive on ready.
  'provider_not_ready',
]);
const AUTO_LIMIT = 5;
const AUTO_AGE_MS = 30 * 60 * 1000;
// A parent row that reached one of these statuses is itself the recorded proof
// that the prompt reached the terminal (see prompt-submission-contract's
// TERMINAL_STATUS_MAP). Nothing to recover: the client is told "sent".
const SENT_PARENT_STATUSES = new Set([
  'sent', 'accepted_by_terminal', 'durable_user_message_seen', 'response_started', 'queued_by_agent',
]);

// The ONLY three verdicts the recovery classifier
// may return. `recoveryAction` is the action a client should offer; `deliveryState`
// is what CTM can prove about the prompt. Each is a frozen singleton so a caller can
// never mutate a verdict, and none carries a permit, proof, or receipt id -- this
// classifier never grants delivery authority.
const RECOVERY_SENT = Object.freeze({ recoveryAction: 'none', deliveryState: 'sent' });
const RECOVERY_NOT_STARTED = Object.freeze({ recoveryAction: 'resend', deliveryState: 'not_started' });
const RECOVERY_UNKNOWN = Object.freeze({ recoveryAction: 'review', deliveryState: 'unknown' });
// A completed child whose wrapped result is `ok:true` proves the text and
// Enter reached the PTY, but NOT that the agent accepted the turn -- typed is not
// accepted (the observer exists for exactly that reason). So this is `delivering`
// (in progress), never `sent`: `sent` still requires durable evidence.
const RECOVERY_DELIVERING = Object.freeze({ recoveryAction: 'none', deliveryState: 'delivering' });

function unavailable() {
  return Object.freeze({ ok: false, code: 'root_job_unavailable', retryable: false });
}

function unresolved() {
  return Object.freeze({ ok: false, code: 'remote_command_unresolved', retryable: false });
}

function safeText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 160
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validParent(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
    || snapshot.ok !== true || !Object.hasOwn(snapshot, 'latest')
    || !snapshot.parent || typeof snapshot.parent !== 'object' || Array.isArray(snapshot.parent)) return null;
  const parent = snapshot.parent;
  if (typeof parent.namespaceHash !== 'string' || !HASH_RE.test(parent.namespaceHash)
    || typeof parent.commandId !== 'string' || !ROOT_COMMAND_ID_RE.test(parent.commandId)
    || parent.commandId.startsWith('remote-v2:')
    || !safeText(parent.instanceId) || !safeText(parent.sessionId)
    || typeof parent.intentHash !== 'string' || !HASH_RE.test(parent.intentHash)
    || typeof parent.textHash !== 'string' || !HASH_RE.test(parent.textHash)
    || !Number.isSafeInteger(parent.textBytes) || parent.textBytes < 1
    || typeof parent.source !== 'string' || normalizeSubmissionSource(parent.source) !== parent.source
    || !Number.isSafeInteger(parent.attempts) || parent.attempts < 0
    || !Number.isSafeInteger(parent.createdAt) || parent.createdAt < 0
    || !Number.isSafeInteger(parent.expiresAt) || parent.expiresAt <= parent.createdAt) return null;
  let receiptId;
  try { receiptId = remoteCommandReceiptId(parent.namespaceHash, parent.commandId); } catch { return null; }
  if (parent.receiptId !== receiptId) return null;
  return parent;
}

function certifiedNoEffect(parent, latest) {
  if (!latest || latest.state !== 'completed') return false;
  const wrapped = latest.result;
  const result = wrapped?.result;
  const evidence = result?.delivery_evidence;
  if (!wrapped || wrapped.ok !== false || wrapped.type !== ROOT_DELIVERY_ACTION
    || !result || result.ok !== false || typeof result.error !== 'string'
    || !evidence || evidence.version !== 1 || evidence.kind !== 'preflight_no_effect'
    || evidence.parent_receipt_id !== parent.receiptId || evidence.intent_hash !== parent.intentHash
    || evidence.text_hash !== parent.textHash || evidence.session_id !== parent.sessionId
    || evidence.delivery_sequence !== latest.sequence || evidence.blocker !== result.error
    || !PREFLIGHT_BLOCKERS.has(evidence.blocker)) return false;
  return true;
}

// The identity half of validLatest, split out UNCHANGED (same checks, same order) so a
// completed successful child (certifiedDelivered) is validated with exactly the same
// identity proof a certified no-effect child is. Returns true/false.
function validChildIdentity(parent, latest) {
  if (!latest || typeof latest !== 'object' || Array.isArray(latest)
    || latest.namespaceHash !== parent.namespaceHash || latest.instanceId !== parent.instanceId
    || latest.action !== ROOT_DELIVERY_ACTION || latest.sessionId !== parent.sessionId
    || !safeText(latest.claimNonce) || !STATES.has(latest.state)
    || !Number.isSafeInteger(latest.sequence) || latest.sequence < 1) return false;
  const expectedCommandId = `${parent.receiptId}:delivery:${String(latest.sequence).padStart(16, '0')}`;
  let receiptId;
  let payloadHash;
  try {
    receiptId = remoteCommandReceiptId(parent.namespaceHash, expectedCommandId);
    payloadHash = remoteCommandPayloadHash({
      parent_receipt_id: parent.receiptId, intent_hash: parent.intentHash,
      text_hash: parent.textHash, session_id: parent.sessionId, delivery_sequence: latest.sequence,
    });
  } catch { return false; }
  return latest.commandId === expectedCommandId && latest.receiptId === receiptId
    && latest.payloadHash === payloadHash;
}

// A completed child whose wrapped result is `ok:true` for THIS parent: the runtime
// wrote the payload and pressed Enter, so the prompt is on its way but not yet
// confirmed. Requires the same identity proof as any other child.
function certifiedDelivered(parent, latest) {
  return !!latest && latest.state === 'completed' && validChildIdentity(parent, latest)
    && latest.result?.ok === true && latest.result?.type === ROOT_DELIVERY_ACTION
    && latest.result?.result?.ok === true;
}

function validLatest(parent, latest) {
  if (latest === null) return { sequence: 0, blocker: null };
  if (!validChildIdentity(parent, latest)) return null;
  if (!certifiedNoEffect(parent, latest)) return null;
  return { sequence: latest.sequence, blocker: latest.result.result.delivery_evidence.blocker };
}

function selectRootDeliveryAttempt(snapshot, { automatic = false, nowMs = Date.now() } = {}) {
  const parent = validParent(snapshot);
  if (!parent) return unavailable();
  const latest = validLatest(parent, snapshot.latest);
  if (!latest) return unresolved();
  if (latest.sequence >= Number.MAX_SAFE_INTEGER) {
    return Object.freeze({ ok: false, code: 'root_delivery_sequence_exhausted', retryable: false });
  }
  const sequence = latest.sequence + 1;
  if (automatic) {
    if (!Number.isSafeInteger(nowMs) || nowMs < parent.createdAt) return unavailable();
    if (parent.attempts >= AUTO_LIMIT || latest.sequence >= AUTO_LIMIT || sequence > AUTO_LIMIT) {
      return Object.freeze({ ok: false, code: 'autosend_attempts_exhausted', retryable: false });
    }
    if (nowMs - parent.createdAt > AUTO_AGE_MS) {
      return Object.freeze({ ok: false, code: 'autosend_age_exceeded', retryable: false });
    }
    if (latest.blocker && !AUTOMATIC_BLOCKERS.has(latest.blocker)) {
      return Object.freeze({ ok: false, code: 'root_delivery_user_action_required', retryable: false });
    }
  }
  const body = Object.freeze({
    parent_receipt_id: parent.receiptId, intent_hash: parent.intentHash,
    text_hash: parent.textHash, session_id: parent.sessionId, delivery_sequence: sequence,
  });
  return Object.freeze({
    ok: true, sequence, commandId: `${parent.receiptId}:delivery:${String(sequence).padStart(16, '0')}`, body,
  });
}

// Truthful recovery classification for a parent whose local delivery job is gone
// (process restart, replayed id, lost registry). It answers one question only:
// may the user resend the SAME text, or must a human review first?
//
//   confirmed sent parent status                     -> sent / none
//   completed ok child, identity valid                -> delivering / none
//   valid no-child or valid certified no-effect child -> not_started / resend
//   everything else (invalid, read-failed, reserved,
//   unknown, ambiguous, exhausted)                    -> unknown / review
//
// `sent` requires the durable parent row itself to say so. A proven no-child
// snapshot (`latest: null`) and a certified preflight_no_effect child both permit
// `resend`; a snapshot whose `latest` field is absent or malformed proves nothing
// and stays `review`. A completed successful child is `delivering`:
// the prompt was written and entered, so it must never be answered `review`, but
// nothing proves acceptance yet, so it is never answered `sent` either.
function selectRootDeliveryRecovery(snapshot) {
  const parent = validParent(snapshot);
  if (!parent) return RECOVERY_UNKNOWN;
  if (SENT_PARENT_STATUSES.has(parent.status)) return RECOVERY_SENT;
  if (certifiedDelivered(parent, snapshot.latest)) return RECOVERY_DELIVERING;
  const selected = selectRootDeliveryAttempt(snapshot, { automatic: false });
  return selected?.ok === true ? RECOVERY_NOT_STARTED : RECOVERY_UNKNOWN;
}

module.exports = {
  selectRootDeliveryAttempt, selectRootDeliveryRecovery, RECOVERY_DELIVERING_STATE: 'delivering',
};
