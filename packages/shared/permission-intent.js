'use strict';

const crypto = require('node:crypto');

const VERSION = 2;
const MAX_TEXT = 2_048;
const EXPECTED_FIELDS = Object.freeze([
  'intentHash',
  'revision',
  'permissionContextId',
  'ctmSessionId',
  'memdaSessionId',
  'turnId',
  'toolCallId',
  'actionHash',
  'planHash',
]);

function invalid(message = 'invalid permission intent') {
  throw new TypeError(message);
}

function text(value, name, { allowEmpty = false, max = MAX_TEXT } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.length > max) {
    invalid(`invalid permission intent ${name}`);
  }
  return value;
}

function time(value, name, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) invalid(`invalid permission intent ${name}`);
  return value;
}

function normalizePermissionIntent(value, { requireHash = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const schemaVersion = value.schemaVersion === undefined ? VERSION : value.schemaVersion;
  if (schemaVersion !== VERSION) invalid('invalid permission intent schemaVersion');
  const approvalOptions = value.approvalOptions;
  if (!Array.isArray(approvalOptions) || approvalOptions.length < 1 || approvalOptions.length > 8) {
    invalid('invalid permission intent approvalOptions');
  }
  const normalized = {
    schemaVersion: VERSION,
    requestId: text(value.requestId, 'requestId', { max: 128 }),
    permissionContextId: text(value.permissionContextId, 'permissionContextId'),
    ctmSessionId: text(value.ctmSessionId, 'ctmSessionId'),
    memdaSessionId: text(value.memdaSessionId, 'memdaSessionId'),
    turnId: text(value.turnId, 'turnId'),
    toolCallId: text(value.toolCallId, 'toolCallId'),
    tool: text(value.tool, 'tool', { max: 256 }),
    actionHash: text(value.actionHash, 'actionHash', { max: 256 }),
    planHash: text(value.planHash, 'planHash', { max: 256 }),
    decisionId: text(value.decisionId, 'decisionId', { max: 256 }),
    approvalOptions: approvalOptions.map((option) => text(option, 'approval option', { max: 64 })),
    createdAtMs: time(value.createdAtMs, 'createdAtMs'),
    expiresAtMs: time(value.expiresAtMs ?? null, 'expiresAtMs', { nullable: true }),
    revision: time(value.revision, 'revision'),
  };
  if (normalized.revision < 1) invalid('invalid permission intent revision');
  if (normalized.expiresAtMs !== null && normalized.expiresAtMs <= normalized.createdAtMs) {
    invalid('invalid permission intent expiry');
  }
  if (requireHash) normalized.intentHash = text(value.intentHash, 'intentHash', { max: 128 });
  return normalized;
}

function canonicalPermissionIntentBytes(value) {
  const intent = normalizePermissionIntent(value);
  return Buffer.from(JSON.stringify([
    intent.schemaVersion,
    intent.requestId,
    intent.permissionContextId,
    intent.ctmSessionId,
    intent.memdaSessionId,
    intent.turnId,
    intent.toolCallId,
    intent.tool,
    intent.actionHash,
    intent.planHash,
    intent.decisionId,
    intent.approvalOptions,
    intent.createdAtMs,
    intent.expiresAtMs,
    intent.revision,
  ]));
}

function createPermissionIntent(value) {
  const normalized = normalizePermissionIntent(value);
  const digest = crypto.createHash('sha256').update(canonicalPermissionIntentBytes(normalized)).digest('hex');
  return Object.freeze({ ...normalized, intentHash: `sha256:${digest}` });
}

function fixedEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function expectedPermissionIntent(intent) {
  const normalized = normalizePermissionIntent(intent, { requireHash: true });
  return Object.freeze(Object.fromEntries(EXPECTED_FIELDS.map((field) => [field, normalized[field]])));
}

function comparePermissionIntentExpected(intent, expected) {
  let authoritative;
  try {
    authoritative = expectedPermissionIntent(intent);
  } catch {
    return { matches: false, field: 'intent' };
  }
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return { matches: false, field: 'expected' };
  for (const field of EXPECTED_FIELDS) {
    const matches = field.endsWith('Hash')
      ? fixedEqual(authoritative[field], expected[field])
      : authoritative[field] === expected[field];
    if (!matches) return { matches: false, field };
  }
  return { matches: true, field: '' };
}

function normalizePermissionReply(value) {
  if (!value || typeof value !== 'object' || value.schemaVersion !== VERSION) invalid('invalid permission reply schemaVersion');
  const decision = value.decision;
  const mode = value.mode;
  if (!['allow', 'deny'].includes(decision) || !['once', 'always_project', 'always_user'].includes(mode)) {
    invalid('invalid permission reply decision or mode');
  }
  if (decision === 'deny' && mode !== 'once') invalid('invalid permission reply deny mode');
  const expected = {};
  for (const field of EXPECTED_FIELDS) expected[field] = value.expected?.[field];
  return Object.freeze({
    schemaVersion: VERSION,
    resolutionId: text(value.resolutionId, 'resolutionId', { max: 128 }),
    expected: Object.freeze(expected),
    decision,
    mode,
    message: text(value.message ?? '', 'message', { allowEmpty: true, max: 4_096 }),
    sandboxAction: text(value.sandboxAction ?? '', 'sandboxAction', { allowEmpty: true, max: 256 }),
  });
}

module.exports = {
  EXPECTED_FIELDS,
  VERSION,
  canonicalPermissionIntentBytes,
  comparePermissionIntentExpected,
  createPermissionIntent,
  expectedPermissionIntent,
  normalizePermissionIntent,
  normalizePermissionReply,
};
