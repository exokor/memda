'use strict';

const crypto = require('crypto');

const {
  cleanLooseString,
  cleanString,
  normalizeAdapter,
} = require('./runtime-contract');
const {
  callOwnerMutation,
  chainOwnerMutation,
} = require('./owner-mutation-disposition');

function _hash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 16);
}

function stableInputId(input = {}) {
  const explicit = cleanString(input.inputId || input.input_id || '', 200);
  if (explicit) return explicit;
  const source = cleanString(input.source || 'runtime', 80);
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  const seed = [
    ctmSessionId,
    cleanString(input.agentSessionId || input.agent_session_id || '', 200),
    source,
    cleanString(input.requestId || input.request_id || input.messageId || input.message_id || input.clientMessageId || input.client_message_id || '', 220),
    cleanLooseString(input.text || '', 4000),
    JSON.stringify(input.attachments || input.attachments_json || []),
    cleanString(input.action || '', 120),
  ].join('\n');
  return `input:${source}:${ctmSessionId || 'unknown'}:${_hash(seed)}`;
}

function _eventId(prefix, inputId, suffix = '') {
  return `${prefix}:${_hash(inputId)}${suffix ? `:${suffix}` : ''}`;
}

function _metadata(input = {}) {
  const base = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? { ...input.metadata }
    : {};
  if (input.requestId || input.request_id) base.requestId = cleanString(input.requestId || input.request_id, 220);
  if (input.messageId || input.message_id) base.messageId = cleanString(input.messageId || input.message_id, 220);
  if (input.deviceId || input.device_id) base.deviceId = cleanString(input.deviceId || input.device_id, 220);
  if (input.action) base.action = cleanString(input.action, 120);
  if (input.reason) base.reason = cleanString(input.reason, 500);
  return base;
}

function _attachments(input = {}) {
  const value = input.attachments || input.attachments_json || [];
  return Array.isArray(value) ? value : [];
}

function _shouldAppendUserInput(input = {}) {
  if (input.appendUserInputEvent === false || input.append_user_input_event === false) return false;
  const text = cleanLooseString(input.text || '', 200000);
  return !!(text || _attachments(input).length);
}

// `text`/`attachments`/`resultReason`/
// `metadata` on `input` below are NOT durably persisted by the envelope sink —
// ctm_runtime_input_envelopes is payload-minimized to 10 columns
// and the
// companion `user_input`/`input_status` runtime-event rows these functions also emit are
// themselves either dropped outright (`user_input` matches db.js's `_RUNTIME_EVENT_DROP_PATTERN`)
// or minimized to nothing (`input_status` isn't in `_RUNTIME_CONTEXT_EVENT_TYPES`, so its
// payload columns come back all-null). Callers may keep passing these fields — nothing breaks —
// but treat them as request-shape-only, never as a durable record: nothing here should be relied
// on to survive a read-back after this call returns.
function recordRuntimeInputAccepted(db, input = {}) {
  if (!db || typeof db.upsertRuntimeInputEnvelope !== 'function') return null;
  const inputId = stableInputId(input);
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  if (!inputId || !ctmSessionId) return null;
  const acceptedAtMs = Number(input.acceptedAtMs || input.accepted_at_ms || 0) || Date.now();
  const adapter = normalizeAdapter(input.adapter || input.provider || input.providerId || input.provider_id || 'unknown');
  const envelope = callOwnerMutation(db, 'upsertRuntimeInputEnvelope', [{
    inputId,
    ctmSessionId,
    agentSessionId: input.agentSessionId || input.agent_session_id || '',
    mode: input.mode || 'mailbox',
    source: input.source || 'runtime',
    text: input.text || '',
    attachments: _attachments(input),
    createdAtMs: input.createdAtMs || input.created_at_ms || acceptedAtMs,
    acceptedAtMs,
    deliveredAtMs: input.deliveredAtMs || input.delivered_at_ms || 0,
    result: input.result || 'accepted',
    resultReason: input.resultReason || input.result_reason || '',
    metadata: _metadata(input),
  }], 'runtime-input-accepted-envelope');
  return chainOwnerMutation(envelope, (storedEnvelope) => {
    if (!_shouldAppendUserInput(input) || typeof db.appendRuntimeEvent !== 'function') {
      return { inputId, envelope: storedEnvelope, event: null };
    }
    const event = callOwnerMutation(db, 'appendRuntimeEvent', [{
      eventId: input.userInputEventId || input.user_input_event_id || _eventId('evt:user-input', inputId),
      idempotencyKey: `runtime-input:user:${inputId}`,
      ctmSessionId,
      agentSessionId: input.agentSessionId || input.agent_session_id || '',
      turnId: input.turnId || input.turn_id || '',
      adapter,
      type: 'user_input',
      payload: {
        inputId,
        text: cleanLooseString(input.text || '', 200000),
        attachments: _attachments(input),
        source: cleanString(input.source || 'runtime', 120),
        mode: cleanString(input.mode || 'mailbox', 80),
        metadata: _metadata(input),
      },
      createdAtMs: acceptedAtMs,
    }], 'runtime-input-accepted-event');
    return chainOwnerMutation(event, (storedEvent) => ({
      inputId,
      envelope: storedEnvelope,
      event: storedEvent,
    }), 'runtime-input-accepted-result');
  }, 'runtime-input-accepted');
}

function recordRuntimeInputReceived(db, input = {}) {
  if (!db || typeof db.insertRuntimeInputEnvelopeIfAbsent !== 'function') return null;
  const inputId = stableInputId(input);
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  if (!inputId || !ctmSessionId) return null;
  const receivedAtMs = Number(input.createdAtMs || input.created_at_ms || 0) || Date.now();
  return callOwnerMutation(db, 'insertRuntimeInputEnvelopeIfAbsent', [{
    inputId,
    ctmSessionId,
    agentSessionId: input.agentSessionId || input.agent_session_id || '',
    mode: input.mode || 'mailbox',
    source: input.source || 'runtime',
    text: input.text || '',
    attachments: _attachments(input),
    createdAtMs: receivedAtMs,
    acceptedAtMs: 0,
    deliveredAtMs: 0,
    result: 'received',
    resultReason: input.resultReason || input.result_reason || 'lane_received',
    metadata: _metadata(input),
  }], 'runtime-input-received-envelope');
}

function recordRuntimeInputResult(db, inputIdOrInput, patch = {}) {
  if (!db || typeof db.updateRuntimeInputEnvelope !== 'function') return null;
  const input = typeof inputIdOrInput === 'string'
    ? { ...patch, inputId: inputIdOrInput }
    : { ...(inputIdOrInput || {}), ...(patch || {}) };
  const inputId = stableInputId(input);
  if (!inputId) return null;
  const result = cleanString(input.result || 'delivered', 120);
  const deliveredAtMs = result === 'delivered'
    ? (Number(input.deliveredAtMs || input.delivered_at_ms || 0) || Date.now())
    : (input.deliveredAtMs || input.delivered_at_ms || 0);
  const existing = typeof db.getRuntimeInputEnvelope === 'function' ? db.getRuntimeInputEnvelope(inputId) : null;
  const envelope = callOwnerMutation(db, 'updateRuntimeInputEnvelope', [inputId, {
    result,
    deliveredAtMs,
    resultReason: input.resultReason || input.result_reason || input.reason || '',
    metadata: {
      ...((existing && existing.metadata) || {}),
      ..._metadata(input),
    },
  }], 'runtime-input-result-envelope');
  const ctmSessionId = cleanString(
    input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || (existing && existing.ctmSessionId) || '',
    160
  );
  return chainOwnerMutation(envelope, (storedEnvelope) => {
    if (!ctmSessionId || typeof db.appendRuntimeEvent !== 'function') {
      return { inputId, envelope: storedEnvelope, event: null };
    }
    const event = callOwnerMutation(db, 'appendRuntimeEvent', [{
      eventId: input.statusEventId || input.status_event_id || _eventId('evt:input-status', inputId, _hash(result + ':' + (input.reason || input.resultReason || ''))),
      idempotencyKey: `runtime-input:status:${inputId}:${result}:${cleanString(input.resultReason || input.result_reason || input.reason || '', 120)}`,
      ctmSessionId,
      agentSessionId: input.agentSessionId || input.agent_session_id || (existing && existing.agentSessionId) || '',
      turnId: input.turnId || input.turn_id || '',
      adapter: normalizeAdapter(input.adapter || input.provider || input.providerId || input.provider_id || 'unknown'),
      type: 'input_status',
      payload: {
        inputId,
        result,
        reason: cleanString(input.resultReason || input.result_reason || input.reason || '', 500),
        metadata: _metadata(input),
      },
      createdAtMs: Date.now(),
    }], 'runtime-input-result-event');
    return chainOwnerMutation(event, (storedEvent) => ({
      inputId,
      envelope: storedEnvelope,
      event: storedEvent,
    }), 'runtime-input-result');
  }, 'runtime-input-result');
}

module.exports = {
  stableInputId,
  recordRuntimeInputReceived,
  recordRuntimeInputAccepted,
  recordRuntimeInputResult,
};
