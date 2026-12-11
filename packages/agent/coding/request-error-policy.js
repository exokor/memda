'use strict';

const crypto = require('node:crypto');
const { stableReplayFingerprint } = require('../llm/replay-codec');

const REQUEST_ERROR_CHANNELS = Object.freeze({
  REQUEST_INVARIANT: 'request_invariant',
  REQUEST_COMPATIBILITY: 'request_compatibility',
  CONTEXT_OVERFLOW: 'context_overflow',
  TRANSIENT_TRANSPORT: 'transient_transport',
  REMOTE_PROVIDER_INVALID: 'remote_provider_invalid',
  CANCELLATION: 'cancellation',
});

const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
  'ECONNABORTED', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'MEMDA_STREAM_STALL', 'MEMDA_STREAM_IDLE',
  'MEMDA_PROVIDER_STREAM_CLOSED', 'MEMDA_REQUEST_TIMEOUT', 'MEMDA_TURN_TIMEOUT',
  'MEMDA_REQUEST_DEADLINE',
]);
const CANCELLATION_CODES = new Set([
  'MEMDA_CANCELLED', 'MEMDA_TURN_ABORTED', 'MEMDA_STEER_INTERRUPT',
  'ABORT_ERR', 'ERR_CANCELED', 'ERR_CANCELLED',
]);
const OVERFLOW_CODES = new Set([
  'MEMDA_CONTEXT_OVERFLOW', 'CONTEXT_LENGTH_EXCEEDED', 'CONTEXT_WINDOW_EXCEEDED',
]);
const REQUEST_INVARIANT_CODES = new Set([
  'ANTHROPIC_BLOCK_OBJECT_REQUIRED',
  'ANTHROPIC_BLOCK_TYPE_REQUIRED',
  'ANTHROPIC_BLOCK_TYPE_UNSUPPORTED',
  'ANTHROPIC_CANONICAL_MEDIA_MISSING',
  'ANTHROPIC_CANONICAL_REPLAY_ORDER_MISMATCH',
  'ANTHROPIC_CANONICAL_TOOL_USE_MISMATCH',
  'ANTHROPIC_CANONICAL_TOOL_USE_MISSING',
  'ANTHROPIC_CONTENT_ARRAY_REQUIRED',
  'ANTHROPIC_MEDIA_SOURCE_FIELD_REQUIRED',
  'ANTHROPIC_MEDIA_SOURCE_REQUIRED',
  'ANTHROPIC_MEDIA_SOURCE_TYPE_REQUIRED',
  'ANTHROPIC_MEDIA_SOURCE_TYPE_UNSUPPORTED',
  'ANTHROPIC_NATIVE_MEDIA_UNCLAIMED',
  'ANTHROPIC_NATIVE_TOOL_USE_UNCLAIMED',
  'ANTHROPIC_TOOL_USE_ID_REQUIRED',
  'ANTHROPIC_TOOL_USE_INPUT_INVALID',
  'ANTHROPIC_TOOL_USE_NAME_REQUIRED',
  'MEMDA_EMPTY_PROVIDER_MESSAGES',
  'MEMDA_INVALID_PROVIDER_MESSAGES',
  'MEMDA_REPLAY_REQUEST_INVARIANT',
  'MEMDA_UNPAIRED_TOOL_BLOCKS',
  'MEMDA_UNSUPPORTED_REPLAY_ARTIFACT',
]);
const REQUEST_PATH_SEGMENTS = new Set([
  'messages', 'canonical', 'content', 'role', 'type', 'id', 'name', 'input',
  'source', 'media_type', 'data', 'url', 'path', 'signature', 'thinking',
  'text', 'tool_use_id',
]);
const REQUEST_ITEM_KINDS = new Set([
  'assistant', 'user', 'text', 'thinking', 'redacted_thinking', 'tool_use',
  'tool_result', 'image', 'document', 'audio', 'object', 'array', 'string',
]);
const OFFENDING_SHAPE_FIELDS = new Set([
  ...REQUEST_PATH_SEGMENTS,
  'kind', 'fields', 'length', 'value_type', 'required', 'empty',
]);

function sanitizeInvariantCode(value) {
  const code = String(value || '').trim().toUpperCase();
  return REQUEST_INVARIANT_CODES.has(code) ? code : 'MEMDA_REQUEST_INVARIANT';
}

function normalizeInvariantPath(value) {
  const tokens = String(value || '').match(/[A-Za-z_]+|\[\d+\]/g) || [];
  const normalized = [];
  for (const token of tokens) {
    if (/^\[\d+\]$/.test(token)) {
      if (normalized.length > 0) normalized.push('[]');
    } else if (REQUEST_PATH_SEGMENTS.has(token)) {
      normalized.push(token);
    }
  }
  if (!normalized.length || !['messages', 'content', 'canonical'].includes(normalized[0])) return 'messages';
  return normalized.reduce((path, token) => (
    token === '[]' ? `${path}[]` : `${path}${path ? '.' : ''}${token}`
  ), '');
}

function sanitizeOffendingShape(value) {
  if (value === null) return { kind: 'null' };
  if (Array.isArray(value)) return { kind: 'array' };
  if (value && typeof value === 'object') {
    const declaredKind = String(value.kind || '').toLowerCase();
    const kind = REQUEST_ITEM_KINDS.has(declaredKind) ? declaredKind : 'object';
    const fields = Array.isArray(value.fields)
      ? value.fields
      : Object.keys(value);
    return {
      kind,
      fields: fields
        .map((field) => String(field || ''))
        .filter((field) => OFFENDING_SHAPE_FIELDS.has(field))
        .sort()
        .slice(0, 16),
    };
  }
  return { kind: typeof value };
}

function statusOf(error) {
  for (const candidate of [error?.providerError?.status, error?.status, error?.statusCode]) {
    const status = Number(candidate);
    if (Number.isInteger(status) && status >= 100 && status < 600) return status;
  }
  return null;
}

function classifyRequestError(error) {
  const type = String(error?.providerError?.type || error?.type || '').toLowerCase();
  const code = String(error?.providerError?.channelCode || error?.code || '').toUpperCase();
  const name = String(error?.providerError?.channelName || error?.name || '');
  const status = statusOf(error);
  if (type === REQUEST_ERROR_CHANNELS.REQUEST_INVARIANT || error?.replayInvariant) {
    return REQUEST_ERROR_CHANNELS.REQUEST_INVARIANT;
  }
  if (type === REQUEST_ERROR_CHANNELS.REQUEST_COMPATIBILITY) {
    return REQUEST_ERROR_CHANNELS.REQUEST_COMPATIBILITY;
  }
  if (OVERFLOW_CODES.has(code) || type === 'context_window' || type === 'overflow') {
    return REQUEST_ERROR_CHANNELS.CONTEXT_OVERFLOW;
  }
  if (CANCELLATION_CODES.has(code) || name === 'AbortError') {
    return REQUEST_ERROR_CHANNELS.CANCELLATION;
  }
  if (TRANSIENT_CODES.has(code)
      || ['network', 'timeout', 'provider_deadline', 'provider_unavailable', 'provider_unavailable_local', 'rate_limited', 'stream_stall', 'stream_closed'].includes(type)
      || status === 408 || status === 425 || status === 429 || status === 529
      || (status != null && status >= 500)) {
    return REQUEST_ERROR_CHANNELS.TRANSIENT_TRANSPORT;
  }
  // tool_schema carries status 400 in practice and would fall through the status
  // range below anyway, but a gateway can strip the status off a wrapped error —
  // listing the type keeps the channel correct when it does.
  if (['provider_rejected', 'invalid_request', 'tool_pairing', 'tool_schema'].includes(type)
      || (status != null && status >= 400 && status < 500)) {
    return REQUEST_ERROR_CHANNELS.REMOTE_PROVIDER_INVALID;
  }
  return REQUEST_ERROR_CHANNELS.TRANSIENT_TRANSPORT;
}

function invariantMetadata(error = {}) {
  const source = error.replayInvariant || {};
  const rawItemKind = String(source.blockType || source.itemKind || error.requestInvariant?.itemKind || '').toLowerCase();
  return {
    channel: REQUEST_ERROR_CHANNELS.REQUEST_INVARIANT,
    provider: source.provider || error.providerError?.provider || 'unknown',
    code: sanitizeInvariantCode(source.code || error.providerError?.channelCode || error.code),
    path: normalizeInvariantPath(source.path || error.requestInvariant?.path),
    blockType: REQUEST_ITEM_KINDS.has(rawItemKind) ? rawItemKind : '',
    field: REQUEST_PATH_SEGMENTS.has(String(source.field || '')) ? String(source.field) : '',
    offendingShape: sanitizeOffendingShape(source.offendingShape ?? error.requestInvariant?.offendingShape),
  };
}

function requestInvariantFailure(error, context = {}, policy = {}) {
  const invariant = invariantMetadata(error);
  const provider = String(context.provider || invariant.provider || 'unknown').toLowerCase();
  const modelFamily = String(context.modelFamily || '').toLowerCase();
  const fingerprint = policy.fingerprint
    || stableReplayFingerprint(invariant, { provider, modelFamily });
  const diagnosticId = `diag-${crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 16)}`;
  return {
    name: 'PreparedRequestError',
    channel: REQUEST_ERROR_CHANNELS.REQUEST_INVARIANT,
    code: String(invariant.code),
    provider,
    modelFamily,
    itemKind: invariant.blockType || null,
    path: invariant.path,
    offendingShape: invariant.offendingShape,
    fingerprint,
    diagnosticId,
    repairAttempted: Boolean(policy.repairAttempted),
    occurrences: Number(policy.occurrences || 1),
    providerCalled: false,
    toolExecutionAllowed: false,
    compactionAllowed: false,
    retryAllowed: Boolean(policy.retryAllowed),
    userMessage: 'Memda stopped before sending an invalid provider request.',
  };
}

class RequestInvariantCircuitBreaker {
  constructor() {
    this.failures = new Map();
  }

  attempt(error, context, normalize) {
    const failure = requestInvariantFailure(error, context);
    const existing = this.failures.get(failure.fingerprint);
    if (existing) {
      existing.occurrences += 1;
      existing.lastSeenAt = Date.now();
      return {
        ok: false,
        error: requestInvariantFailure(error, context, {
          repairAttempted: existing.normalizationAttempts > 0,
          occurrences: existing.occurrences,
          retryAllowed: false,
        }),
      };
    }

    const entry = {
      firstSeenAt: Date.now(),
      lastSeenAt: Date.now(),
      normalizationAttempts: 1,
      providerAttempts: 0,
      occurrences: 1,
    };
    // Mark before invoking caller code so an exception cannot reopen the budget.
    this.failures.set(failure.fingerprint, entry);
    try {
      return {
        ok: true,
        value: normalize(),
        fingerprint: failure.fingerprint,
        normalizationAttempted: true,
      };
    } catch (normalizationError) {
      return {
        ok: false,
        cause: normalizationError,
        error: requestInvariantFailure(error, context, {
          repairAttempted: true,
          occurrences: 1,
          retryAllowed: false,
        }),
      };
    }
  }

  trip(fingerprint, error, context) {
    const entry = this.failures.get(fingerprint);
    if (entry) {
      entry.occurrences += 1;
      entry.lastSeenAt = Date.now();
    }
    return {
      ok: false,
      error: requestInvariantFailure(error, context, {
        fingerprint,
        repairAttempted: true,
        occurrences: entry?.occurrences || 1,
        retryAllowed: false,
      }),
    };
  }
}

module.exports = {
  REQUEST_ERROR_CHANNELS,
  RequestInvariantCircuitBreaker,
  classifyRequestError,
  requestInvariantFailure,
};
