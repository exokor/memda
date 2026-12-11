'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const SCHEMA_VERSION = 1;
const PURPOSE = 'memda.goal.local-witness.v1';
const DOMAIN = `${PURPOSE}\0`;
const MAX_CANONICAL_BYTES = 8_192;
const PAYLOAD_FIELDS = [
  'schemaVersion', 'purpose', 'kid', 'authorityEpoch', 'goalId', 'contractVersion',
  'objectiveHash', 'attemptNo', 'providerRunId', 'toolCallId', 'projectRoot', 'path',
  'operation', 'before', 'after',
];
const RECEIPT_FIELDS = [...PAYLOAD_FIELDS, 'signature'];
const CONTEXT_FIELDS = [
  'goalId', 'contractVersion', 'objectiveHash', 'attemptNo', 'providerRunId',
  'toolCallId', 'projectRoot',
];
const SAFE_REASONS = new Set([
  'invalid_shape', 'unknown_field', 'unsupported_schema', 'invalid_identifier',
  'invalid_hash', 'invalid_path', 'invalid_project_root', 'invalid_state',
  'invalid_operation', 'invalid_transition', 'witness_too_large', 'invalid_signature',
  'authority_not_ready', 'authority_generation_mismatch', 'context_required',
  'invalid_context', 'context_mismatch',
]);

function fail(code, message = code) {
  const error = new TypeError(message);
  error.code = code;
  throw error;
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertOnlyFields(value, fields) {
  const allowed = new Set(fields);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.has(key)) fail('unknown_field', 'unknown witness field');
  }
}

function text(value, name, maxLength, code = 'invalid_identifier') {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    fail(code, `invalid witness ${name}`);
  }
  return value;
}

function identifier(value, name, maxLength = 160) {
  const result = text(value, name, maxLength);
  if (result.includes('\0')) fail('invalid_identifier', `invalid witness ${name}`);
  return result;
}

function positiveSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) fail('invalid_state', `invalid witness ${name}`);
  return value;
}

function sha256(value, name) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    fail('invalid_hash', `invalid witness ${name}`);
  }
  return value.toLowerCase();
}

function normalizeProjectRoot(value) {
  const root = text(value, 'project root', 2_048, 'invalid_project_root');
  if (root.includes('\0') || root.includes('\uFFFD')) fail('invalid_project_root');
  if (/^[A-Za-z]:[\\/]/.test(root) || /^\\\\/.test(root) || !path.isAbsolute(root)) {
    fail('invalid_project_root');
  }
  if (path.resolve(root) !== root) fail('invalid_project_root');
  return root;
}

function normalizeRelativePath(value) {
  const raw = text(value, 'path', 512, 'invalid_path');
  if (raw.includes('\0') || raw.includes('\uFFFD')) fail('invalid_path');
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || path.posix.isAbsolute(normalized)) {
    fail('invalid_path');
  }
  const components = normalized.split('/');
  if (components.some((component) => !component || component === '.' || component === '..')) {
    fail('invalid_path');
  }
  if (normalized.length > 512) fail('invalid_path');
  return normalized;
}

function normalizeState(value, name) {
  if (!isPlainRecord(value)) fail('invalid_state', `invalid witness ${name}`);
  assertOnlyFields(value, ['exists', 'digest']);
  if (typeof value.exists !== 'boolean') fail('invalid_state', `invalid witness ${name}`);
  if (!value.exists) {
    if (value.digest !== null) fail('invalid_state', `invalid witness ${name}`);
    return { exists: false, digest: null };
  }
  return { exists: true, digest: sha256(value.digest, `${name} digest`) };
}

function assertTransition(operation, before, after) {
  if (!['create', 'modify', 'delete', 'read'].includes(operation)) fail('invalid_operation');
  const valid = operation === 'create'
    ? !before.exists && after.exists
    : operation === 'modify'
      ? before.exists && after.exists && before.digest !== after.digest
      : operation === 'delete'
        ? before.exists && !after.exists
        : before.exists && after.exists && before.digest === after.digest;
  if (!valid) fail('invalid_transition');
}

function normalizeLocalWitnessPayload(payload) {
  if (!isPlainRecord(payload)) fail('invalid_shape');
  assertOnlyFields(payload, PAYLOAD_FIELDS);
  if (payload.schemaVersion !== SCHEMA_VERSION || payload.purpose !== PURPOSE) {
    fail('unsupported_schema');
  }
  const normalized = {
    schemaVersion: SCHEMA_VERSION,
    purpose: PURPOSE,
    kid: identifier(payload.kid, 'kid'),
    authorityEpoch: identifier(payload.authorityEpoch, 'authority epoch'),
    goalId: identifier(payload.goalId, 'goal id'),
    contractVersion: positiveSafeInteger(payload.contractVersion, 'contract version'),
    objectiveHash: sha256(payload.objectiveHash, 'objective hash'),
    attemptNo: positiveSafeInteger(payload.attemptNo, 'attempt number'),
    providerRunId: identifier(payload.providerRunId, 'provider run id', 200),
    toolCallId: identifier(payload.toolCallId, 'tool call id'),
    projectRoot: normalizeProjectRoot(payload.projectRoot),
    path: normalizeRelativePath(payload.path),
    operation: payload.operation,
    before: normalizeState(payload.before, 'before state'),
    after: normalizeState(payload.after, 'after state'),
  };
  assertTransition(normalized.operation, normalized.before, normalized.after);
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_CANONICAL_BYTES) {
    fail('witness_too_large');
  }
  return normalized;
}

function canonicalPayloadBytes(payload) {
  // normalizeLocalWitnessPayload projects onto a fixed key order and excludes
  // caller-supplied extras before the domain-separated signature is computed.
  const normalized = normalizeLocalWitnessPayload(payload);
  return Buffer.concat([
    Buffer.from(DOMAIN, 'utf8'),
    Buffer.from(JSON.stringify(normalized), 'utf8'),
  ]);
}

function resolveAuthority(supplied, needsPrivateKey) {
  const authority = supplied || require('./artifact-authority').defaultArtifactAuthority;
  const key = needsPrivateKey ? authority?.privateKey : authority?.publicKey;
  if (!authority || typeof authority !== 'object' || !key
      || key.type !== (needsPrivateKey ? 'private' : 'public')) {
    fail('authority_not_ready');
  }
  return {
    kid: identifier(authority.kid, 'authority kid'),
    authorityEpoch: identifier(authority.authorityEpoch, 'authority epoch'),
    key,
  };
}

function signLocalWitness(payload, { authority: suppliedAuthority } = {}) {
  if (!isPlainRecord(payload)) fail('invalid_shape');
  const authority = resolveAuthority(suppliedAuthority, true);
  if (payload.kid !== undefined && payload.kid !== authority.kid) fail('authority_generation_mismatch');
  if (payload.authorityEpoch !== undefined && payload.authorityEpoch !== authority.authorityEpoch) {
    fail('authority_generation_mismatch');
  }
  const normalized = normalizeLocalWitnessPayload({
    ...payload,
    kid: authority.kid,
    authorityEpoch: authority.authorityEpoch,
  });
  const signature = crypto.sign(null, canonicalPayloadBytes(normalized), authority.key).toString('base64');
  const receipt = { ...normalized, signature };
  if (Buffer.byteLength(JSON.stringify(receipt), 'utf8') > MAX_CANONICAL_BYTES) fail('witness_too_large');
  return receipt;
}

function normalizeContext(context) {
  if (!isPlainRecord(context)) fail('context_required');
  for (const field of CONTEXT_FIELDS) {
    if (!Object.hasOwn(context, field)) fail('context_required');
  }
  const normalized = {
    goalId: identifier(context.goalId, 'context goal id'),
    contractVersion: positiveSafeInteger(context.contractVersion, 'context contract version'),
    objectiveHash: sha256(context.objectiveHash, 'context objective hash'),
    attemptNo: positiveSafeInteger(context.attemptNo, 'context attempt number'),
    providerRunId: identifier(context.providerRunId, 'context provider run id', 200),
    toolCallId: identifier(context.toolCallId, 'context tool call id'),
    projectRoot: normalizeProjectRoot(context.projectRoot),
  };
  if (context.path !== undefined) normalized.path = normalizeRelativePath(context.path);
  return normalized;
}

function verifyLocalWitness(receipt, { authority: suppliedAuthority, context } = {}) {
  try {
    if (!isPlainRecord(receipt)) fail('invalid_shape');
    assertOnlyFields(receipt, RECEIPT_FIELDS);
    const payload = {};
    for (const field of PAYLOAD_FIELDS) payload[field] = receipt[field];
    const normalized = normalizeLocalWitnessPayload(payload);
    const authority = resolveAuthority(suppliedAuthority, false);
    if (normalized.kid !== authority.kid || normalized.authorityEpoch !== authority.authorityEpoch) {
      fail('authority_generation_mismatch');
    }
    const expected = normalizeContext(context);
    for (const field of CONTEXT_FIELDS) {
      if (normalized[field] !== expected[field]) fail('context_mismatch');
    }
    if (expected.path !== undefined && normalized.path !== expected.path) fail('context_mismatch');
    if (typeof receipt.signature !== 'string' || receipt.signature.length !== 88) {
      fail('invalid_signature');
    }
    const signature = Buffer.from(receipt.signature, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== receipt.signature) {
      fail('invalid_signature');
    }
    if (!crypto.verify(null, canonicalPayloadBytes(normalized), authority.key, signature)) {
      fail('invalid_signature');
    }
    if (Buffer.byteLength(JSON.stringify({ ...normalized, signature: receipt.signature }), 'utf8') > MAX_CANONICAL_BYTES) {
      fail('witness_too_large');
    }
    return { ok: true, payload: normalized };
  } catch (error) {
    return { ok: false, reason: SAFE_REASONS.has(error?.code) ? error.code : 'invalid_shape' };
  }
}

module.exports = {
  normalizeLocalWitnessPayload,
  signLocalWitness,
  verifyLocalWitness,
};
