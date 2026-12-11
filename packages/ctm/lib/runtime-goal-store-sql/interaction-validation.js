'use strict';

// External-interaction input normalization and credential rejection.

const crypto = require('node:crypto');
const {
  commandHash, ensureEnum, optionalString, plainSerializable, requiredString, safeInteger,
  stableJson,
} = require('./primitives');
const {
  BROWSER_CAPABILITIES, BROWSER_CONTROL_OWNERS, BROWSER_INTERACTION_FIELDS, BROWSER_MODES, COMPLETION_INTERACTION_FIELDS, CONTINUATION_FIELDS,
  CONTINUATION_IDENTITY_FIELDS, EXTERNAL_AUTH_RECOVERY_ACTIONS, EXTERNAL_INTERACTION_ACTIONS, EXTERNAL_INTERACTION_KINDS, MAX_PROTECTED_FALLBACK_BYTES, QUESTION_FIELDS,
  QUESTION_OPTION_FIELDS, QUESTION_PREVIEW_FIELDS, QUESTION_PREVIEW_TYPES, SENSITIVE_INTERACTION_EXACT_FIELDS, SENSITIVE_INTERACTION_FIELD, SENSITIVE_INTERACTION_TEXT,
  SENSITIVE_INTERACTION_TOKEN_FIELD,
} = require('./store-values');

function normalizeProtectedFallbackPayload(value, expectedSource = '') {
  if (value == null) return null;
  const payload = plainSerializable(value, 'fallbackPayload');
  rejectUnknownInteractionFields(payload, new Set(['content', 'source', 'revision', 'contentDigest']), 'fallbackPayload');
  const content = requiredString(payload.content, 'fallbackPayload.content', { preserve: true });
  const byteLength = Buffer.byteLength(content);
  if (byteLength > MAX_PROTECTED_FALLBACK_BYTES) {
    throw new TypeError(`fallbackPayload.content exceeds ${MAX_PROTECTED_FALLBACK_BYTES} bytes`);
  }
  const source = ensureEnum(requiredString(payload.source, 'fallbackPayload.source'),
    new Set(['manual', 'connector']), 'fallback payload source');
  if (expectedSource && source !== expectedSource) throw new TypeError('fallbackPayload.source does not match resolution source');
  const revision = boundedInteractionString(payload.revision, 'fallbackPayload.revision', 512);
  const contentDigest = crypto.createHash('sha256').update(content).digest('hex');
  if (payload.contentDigest != null && String(payload.contentDigest) !== contentDigest) {
    throw new TypeError('fallbackPayload.contentDigest does not match content');
  }
  return { content, source, revision, byteLength, contentDigest };
}

function normalizeInteractionLifecycle(value, interactionId = '') {
  const lifecycle = value == null ? {} : plainSerializable(value, 'lifecycle');
  rejectSensitiveInteractionMetadata(lifecycle, 'lifecycle');
  const encoded = stableJson(lifecycle);
  if (Buffer.byteLength(encoded) > 64 * 1024) {
    throw new TypeError(`interaction ${interactionId} lifecycle exceeds 65536 bytes`);
  }
  return lifecycle;
}

function externalInteractionActionRequestDigest(interactionId, input = {}) {
  const action = requiredString(input.action, 'action');
  const text = optionalString(input.text, 'text');
  const metadata = input.metadata == null ? {} : plainSerializable(input.metadata, 'metadata');
  rejectSensitiveInteractionMetadata(metadata, 'metadata');
  return commandHash('externalInteractionActionRequest', requiredString(interactionId, 'interactionId'), {
    action, textDigest: crypto.createHash('sha256').update(text).digest('hex'), metadata,
  });
}

function rejectSensitiveInteractionMetadata(value, path = 'metadata') {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (SENSITIVE_INTERACTION_FIELD.test(normalizedKey)
      || SENSITIVE_INTERACTION_EXACT_FIELDS.has(normalizedKey)
      || SENSITIVE_INTERACTION_TOKEN_FIELD.test(normalizedKey)) {
      throw new TypeError(`${path} must not contain credentials`);
    }
    rejectSensitiveInteractionMetadata(child, `${path}.${key}`);
  }
}

function boundedInteractionString(value, name, maxLength, { optional = false } = {}) {
  if (value == null && optional) return '';
  const normalized = optional ? optionalString(value, name).trim() : requiredString(value, name);
  if (normalized.length > maxLength) throw new TypeError(`${name} must be at most ${maxLength} characters`);
  if (SENSITIVE_INTERACTION_TEXT.test(normalized)) throw new TypeError(`${name} must not contain credentials`);
  return normalized;
}

function rejectUnknownInteractionFields(value, allowed, name) {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new TypeError(`${name} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${name} contains unsupported field ${key}`);
  }
}

function normalizeInteractionOrigin(value, name) {
  const raw = boundedInteractionString(value, name, 2_048, { optional: true });
  if (!raw) return '';
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password
    || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new TypeError(`${name} must be a credential-free https origin`);
  }
  return parsed.origin;
}

function normalizeInteractionBrowser(value) {
  const browser = value == null ? {} : plainSerializable(value, 'browser');
  rejectSensitiveInteractionMetadata(browser, 'browser');
  rejectUnknownInteractionFields(browser, BROWSER_INTERACTION_FIELDS, 'browser');
  const normalized = {};
  for (const field of ['contextId', 'pageId', 'leaseGeneration', 'authCycleId']) {
    if (browser[field] != null) normalized[field] = boundedInteractionString(browser[field], `browser.${field}`, 256);
  }
  if (browser.navigationEpoch != null) {
    normalized.navigationEpoch = safeInteger(browser.navigationEpoch, 'browser.navigationEpoch');
  }
  if (browser.mode != null) {
    normalized.mode = ensureEnum(requiredString(browser.mode, 'browser.mode'), BROWSER_MODES, 'browser mode');
  }
  if (browser.controlOwner != null) {
    normalized.controlOwner = ensureEnum(requiredString(browser.controlOwner, 'browser.controlOwner'),
      BROWSER_CONTROL_OWNERS, 'browser control owner');
  }
  if (browser.requiredCapability != null) {
    normalized.requiredCapability = ensureEnum(requiredString(browser.requiredCapability, 'browser.requiredCapability'),
      BROWSER_CAPABILITIES, 'browser required capability');
  }
  if (browser.grantedOrigin != null) {
    normalized.grantedOrigin = normalizeInteractionOrigin(browser.grantedOrigin, 'browser.grantedOrigin');
  }
  if (browser.pendingRequestDigest != null) {
    const digest = boundedInteractionString(browser.pendingRequestDigest, 'browser.pendingRequestDigest', 64);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new TypeError('browser.pendingRequestDigest must be a SHA-256 digest');
    normalized.pendingRequestDigest = digest;
  }
  return normalized;
}

function normalizeInteractionCompletion(value) {
  const completion = value == null ? {} : plainSerializable(value, 'completion');
  rejectSensitiveInteractionMetadata(completion, 'completion');
  rejectUnknownInteractionFields(completion, COMPLETION_INTERACTION_FIELDS, 'completion');
  const normalized = {};
  if (completion.mode != null) {
    normalized.mode = boundedInteractionString(completion.mode, 'completion.mode', 64);
  }
  if (completion.retryOperationRef != null) {
    normalized.retryOperationRef = boundedInteractionString(
      completion.retryOperationRef, 'completion.retryOperationRef', 512,
    );
  }
  if (completion.operationName != null) {
    normalized.operationName = boundedInteractionString(completion.operationName, 'completion.operationName', 128);
  }
  if (completion.argsDigest != null) {
    normalized.argsDigest = boundedInteractionString(completion.argsDigest, 'completion.argsDigest', 64);
    if (!/^[a-f0-9]{64}$/i.test(normalized.argsDigest)) {
      throw new TypeError('completion.argsDigest must be a SHA-256 hex digest');
    }
    normalized.argsDigest = normalized.argsDigest.toLowerCase();
  }
  if (completion.predicate != null) {
    if (typeof completion.predicate === 'string') {
      normalized.predicate = boundedInteractionString(completion.predicate, 'completion.predicate', 1_024);
    } else {
      const predicate = plainSerializable(completion.predicate, 'completion.predicate');
      rejectSensitiveInteractionMetadata(predicate, 'completion.predicate');
      const encoded = stableJson(predicate);
      if (Buffer.byteLength(encoded) > 1_024) throw new TypeError('completion.predicate exceeds 1024 bytes');
      normalized.predicate = encoded;
    }
  }
  if (completion.deadlineAt != null) {
    const deadlineAt = boundedInteractionString(completion.deadlineAt, 'completion.deadlineAt', 64);
    const parsedDeadline = Date.parse(deadlineAt);
    if (!Number.isFinite(parsedDeadline)) throw new TypeError('completion.deadlineAt must be an ISO-8601 timestamp');
    normalized.deadlineAt = new Date(parsedDeadline).toISOString();
  }
  if (completion.deadlineAtMs != null) {
    normalized.deadlineAtMs = safeInteger(completion.deadlineAtMs, 'completion.deadlineAtMs');
  }
  return normalized;
}

function normalizeContinuationJson(value, name = 'continuation.args') {
  const visit = (child, path) => {
    if (child === null || typeof child === 'string' || typeof child === 'boolean') return child;
    if (typeof child === 'number' && Number.isFinite(child)) return child;
    if (Array.isArray(child)) return child.map((item, index) => visit(item, `${path}[${index}]`));
    if (!child || typeof child !== 'object' || Object.getPrototypeOf(child) !== Object.prototype) {
      throw new TypeError(`${path} must be plain JSON`);
    }
    const output = {};
    for (const key of Object.keys(child).sort()) {
      if (/^(?:__proto__|prototype|constructor)$/i.test(key)) throw new TypeError(`${path} contains unsafe key ${key}`);
      output[key] = visit(child[key], `${path}.${key}`);
    }
    return output;
  };
  const normalized = visit(value == null ? {} : value, name);
  if (Buffer.byteLength(JSON.stringify(normalized)) > 65_536) throw new TypeError(`${name} exceeds 65536 bytes`);
  return normalized;
}

function normalizeInteractionContinuation(value, kind, completion, correlation) {
  if (!['external_auth', 'pending_origin_consent', 'approval'].includes(kind)) {
    if (value != null) throw new TypeError('continuation is only supported for resumable interactions');
    return null;
  }
  if (kind === 'approval' && value == null) return null;
  const continuation = plainSerializable(value, 'continuation');
  rejectUnknownInteractionFields(continuation, CONTINUATION_FIELDS, 'continuation');
  const callIdentity = plainSerializable(continuation.callIdentity, 'continuation.callIdentity');
  rejectUnknownInteractionFields(callIdentity, CONTINUATION_IDENTITY_FIELDS, 'continuation.callIdentity');
  const normalized = {
    operationName: boundedInteractionString(continuation.operationName, 'continuation.operationName', 128),
    args: normalizeContinuationJson(continuation.args),
    argsDigest: boundedInteractionString(continuation.argsDigest, 'continuation.argsDigest', 64).toLowerCase(),
    retryOperationRef: boundedInteractionString(continuation.retryOperationRef, 'continuation.retryOperationRef', 512),
    callIdentity: {
      providerTurnId: boundedInteractionString(callIdentity.providerTurnId, 'continuation.callIdentity.providerTurnId', 512),
      toolCallId: boundedInteractionString(callIdentity.toolCallId, 'continuation.callIdentity.toolCallId', 512),
    },
  };
  const argsDigest = crypto.createHash('sha256').update(stableJson(normalized.args)).digest('hex');
  const expectedRef = `continuation_${crypto.createHash('sha256').update(JSON.stringify({
    operationName: normalized.operationName,
    providerTurnId: normalized.callIdentity.providerTurnId,
    toolCallId: normalized.callIdentity.toolCallId,
  })).digest('hex')}`;
  if (normalized.argsDigest !== argsDigest || normalized.argsDigest !== completion.argsDigest
    || normalized.operationName !== completion.operationName
    || normalized.retryOperationRef !== completion.retryOperationRef
    || normalized.retryOperationRef !== expectedRef
    || normalized.callIdentity.providerTurnId !== correlation.providerTurnId
    || normalized.callIdentity.toolCallId !== correlation.toolCallId) {
    throw new TypeError('continuation binding does not match its immutable correlation');
  }
  return normalized;
}

function normalizeQuestionPreview(value, name) {
  if (value == null) return null;
  const preview = plainSerializable(value, name);
  rejectSensitiveInteractionMetadata(preview, name);
  rejectUnknownInteractionFields(preview, QUESTION_PREVIEW_FIELDS, name);
  const type = ensureEnum(requiredString(preview.type, `${name}.type`), QUESTION_PREVIEW_TYPES,
    'question preview type');
  const normalized = { type };
  for (const [field, limit] of [['title', 160], ['content', type === 'markdown' || type === 'html' ? 12_000 : 2_000],
    ['path', 2_000], ['mimeType', 120]]) {
    if (preview[field] != null) {
      normalized[field] = boundedInteractionString(preview[field], `${name}.${field}`, limit, { optional: true });
    }
  }
  if (type === 'html' && (/<\s*(?:script|style|iframe|object|embed|link|meta)\b/i.test(normalized.content || '')
    || /\son[a-z]+\s*=/i.test(normalized.content || '') || /javascript\s*:/i.test(normalized.content || ''))) {
    throw new TypeError(`${name}.content contains unsafe HTML`);
  }
  return normalized;
}

function normalizeInteractionQuestion(value, kind) {
  if (kind !== 'question') {
    if (value != null) throw new TypeError('question is only supported for question interactions');
    return {};
  }
  const question = plainSerializable(value, 'question');
  rejectSensitiveInteractionMetadata(question, 'question');
  rejectUnknownInteractionFields(question, QUESTION_FIELDS, 'question');
  const options = question.options == null ? [] : question.options;
  if (!Array.isArray(options) || options.length > 10) throw new TypeError('question.options must contain at most 10 options');
  const normalized = {
    question: boundedInteractionString(question.question, 'question.question', 4_000),
    header: boundedInteractionString(question.header, 'question.header', 30, { optional: true }),
    multiple: question.multiple === true,
    preview: normalizeQuestionPreview(question.preview, 'question.preview'),
    options: options.map((option, index) => {
      const name = `question.options[${index}]`;
      const clean = plainSerializable(option, name);
      rejectSensitiveInteractionMetadata(clean, name);
      rejectUnknownInteractionFields(clean, QUESTION_OPTION_FIELDS, name);
      return {
        label: boundedInteractionString(clean.label, `${name}.label`, 80),
        description: boundedInteractionString(clean.description, `${name}.description`, 1_000, { optional: true }),
        preview: normalizeQuestionPreview(clean.preview, `${name}.preview`),
      };
    }),
  };
  return normalized;
}

function normalizeExternalInteraction(goalId, goal, input) {
  const kind = ensureEnum(requiredString(input.kind, 'kind'), EXTERNAL_INTERACTION_KINDS, 'interaction kind');
  let origin = boundedInteractionString(input.origin, 'origin', 2_048, { optional: true });
  let displayUrl = boundedInteractionString(input.displayUrl, 'displayUrl', 2_048, { optional: true });
  if (origin) {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new TypeError('origin must be a credential-free https origin');
    origin = parsed.origin;
  }
  if (displayUrl) {
    const parsed = new URL(displayUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new TypeError('displayUrl must be a credential-free https URL');
    parsed.search = '';
    parsed.hash = '';
    displayUrl = parsed.toString();
  }
  const completion = normalizeInteractionCompletion(input.completion);
  const deadlineAtMs = completion.deadlineAtMs == null
    ? (completion.deadlineAt == null
      ? (input.deadlineAtMs == null ? null : safeInteger(input.deadlineAtMs, 'deadlineAtMs'))
      : Date.parse(completion.deadlineAt))
    : safeInteger(completion.deadlineAtMs, 'completion.deadlineAtMs');
  const allowedActions = plainSerializable(input.allowedActions, 'allowedActions');
  if (!Array.isArray(allowedActions) || allowedActions.length === 0
    || allowedActions.some((value) => typeof value !== 'string' || !value.trim())) {
    throw new TypeError('allowedActions must be a non-empty array of non-empty strings');
  }
  const message = boundedInteractionString(input.message, 'message', 2_048);
  const browser = normalizeInteractionBrowser(input.browser);
  const question = normalizeInteractionQuestion(input.question, kind);
  if (['external_auth', 'pending_origin_consent'].includes(kind)
    && (!completion.retryOperationRef || !completion.operationName || !completion.argsDigest)) {
    throw new TypeError('resumable interaction completion requires retryOperationRef, operationName, and argsDigest');
  }
  const normalized = {
    interactionId: requiredString(input.interactionId, 'interactionId'),
    goalId: requiredString(goalId, 'goalId'),
    ctmSessionId: goal.ctmSessionId,
    attemptNo: safeInteger(input.attemptNo, 'attemptNo', { min: 1 }),
    contractVersion: goal.contractVersion,
    providerTurnId: requiredString(input.providerTurnId, 'providerTurnId'),
    toolCallId: requiredString(input.toolCallId, 'toolCallId'),
    requestId: requiredString(input.requestId, 'requestId'),
    kind,
    source: boundedInteractionString(input.source, 'source', 128),
    origin,
    displayUrl,
    message,
    browser,
    completion,
    question,
    allowedActions: [...new Set(allowedActions.map((value) => value.trim()))],
    deadlineAtMs,
  };
  normalized.continuation = normalizeInteractionContinuation(input.continuation, kind, completion, normalized);
  normalized.operationKey = commandHash('externalInteractionOperation', normalized.goalId, {
    attemptNo: normalized.attemptNo,
    providerTurnId: normalized.providerTurnId,
    toolCallId: normalized.toolCallId,
  });
  normalized.semanticHash = commandHash('externalInteractionRequest', normalized.goalId, normalized);
  const actionSet = EXTERNAL_INTERACTION_ACTIONS[kind];
  for (const action of normalized.allowedActions) {
    if (!actionSet.has(action)) throw new TypeError(`allowedActions for ${kind} contains unsupported action ${action}`);
  }
  const requiredActions = kind === 'question' ? ['answer', 'cancel']
    : (kind === 'approval' ? ['approve', 'deny', 'cancel'] : ['cancel']);
  for (const action of requiredActions) {
    if (!normalized.allowedActions.includes(action)) {
      throw new TypeError(`allowedActions for ${kind} must include ${action}`);
    }
  }
  if (kind === 'external_auth'
    && !normalized.allowedActions.some((action) => EXTERNAL_AUTH_RECOVERY_ACTIONS.has(action))) {
    throw new TypeError('allowedActions for external_auth must include a recovery action');
  }
  return normalized;
}

module.exports = {
  boundedInteractionString,
  externalInteractionActionRequestDigest,
  normalizeContinuationJson,
  normalizeExternalInteraction,
  normalizeInteractionBrowser,
  normalizeInteractionCompletion,
  normalizeInteractionContinuation,
  normalizeInteractionLifecycle,
  normalizeInteractionOrigin,
  normalizeInteractionQuestion,
  normalizeProtectedFallbackPayload,
  normalizeQuestionPreview,
  rejectSensitiveInteractionMetadata,
  rejectUnknownInteractionFields,
};
