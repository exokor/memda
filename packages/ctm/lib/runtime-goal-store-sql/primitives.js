'use strict';

// Pure primitive validation, canonical JSON and hash helpers.

const crypto = require('node:crypto');
const {
  GoalStoreCorruptionError, GoalStoreLeaseError,
} = require('./errors');

function requiredString(value, name, { preserve = false } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return preserve ? value : value.trim();
}

function optionalString(value, name) {
  if (value == null) return '';
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  return value;
}

function safeInteger(value, name, { min = 0 } = {}) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new TypeError(`${name} must be a safe integer >= ${min}`);
  }
  return value;
}

function finiteNumber(value, name, { min = 0 } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new TypeError(`${name} must be a finite number >= ${min}`);
  }
  return value;
}

function plainSerializable(value, name) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol'
    || typeof value === 'bigint') {
    throw new TypeError(`${name} must be JSON-serializable`);
  }
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new TypeError(`${name} must be JSON-serializable`);
  }
  if (encoded === undefined) throw new TypeError(`${name} must be JSON-serializable`);
  return JSON.parse(encoded);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function stableJson(value) {
  return JSON.stringify(canonicalize(plainSerializable(value, 'value')));
}

function commandHash(operation, goalId, payload) {
  return crypto.createHash('sha256')
    .update(stableJson({ operation, goalId, payload }), 'utf8')
    .digest('hex');
}

function leaseAuthorizationHash(goalId, owner, leaseToken) {
  return crypto.createHash('sha256')
    .update('runtime-goal-lease-authorization-v1\0', 'utf8')
    .update(goalId, 'utf8')
    .update('\0', 'utf8')
    .update(owner, 'utf8')
    .update('\0', 'utf8')
    .update(leaseToken, 'utf8')
    .digest('hex');
}

function hashesEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  return leftBuffer.length === rightBuffer.length
    && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function revealWaitInput(keyring, value, goalId) {
  if (!value?.protectedInput) return value;
  const decoded = keyring.reveal(value.protectedInput, goalId);
  return { ...value, ...decoded, protectedInput: undefined };
}

function protectAttemptContinuation(keyring, result, goalId) {
  const detail = result?.waitState?.detail;
  if (!detail?.continuation) return result;
  return { ...result, waitState: { ...result.waitState, detail: { ...detail,
    protectedContinuation: keyring.protect(detail.continuation, goalId), continuation: undefined } } };
}

function revealAttemptContinuation(keyring, result, goalId) {
  const detail = result?.waitState?.detail;
  if (!detail?.protectedContinuation) return result;
  return { ...result, waitState: { ...result.waitState, detail: { ...detail,
    continuation: keyring.reveal(detail.protectedContinuation, goalId), protectedContinuation: undefined } } };
}

function projectAttemptContinuation(keyring, result, goalId, includeProtectedContinuation) {
  if (includeProtectedContinuation) return revealAttemptContinuation(keyring, result, goalId);
  const detail = result?.waitState?.detail;
  if (!detail?.protectedContinuation) return result;
  return { ...result, waitState: { ...result.waitState, detail: { ...detail,
    protectedContinuation: undefined, continuation: undefined } } };
}

function optionalLeaseAuthorization(goalId, ownerValue, tokenValue) {
  const hasOwner = ownerValue != null;
  const hasToken = tokenValue != null;
  if (hasOwner !== hasToken) {
    throw new GoalStoreLeaseError(goalId, 'lease owner and token must be presented together');
  }
  if (!hasOwner) return null;
  return {
    owner: requiredString(ownerValue, 'leaseOwner'),
    leaseToken: requiredString(tokenValue, 'leaseToken'),
  };
}

function goalEventId(goalId, operation, idempotencyKey) {
  return `goal_evt_${crypto.createHash('sha256')
    .update(stableJson({ goalId, operation, idempotencyKey }), 'utf8')
    .digest('hex')}`;
}

function parsePersistedJson(value, table, rowKey, field) {
  try {
    return JSON.parse(value);
  } catch (cause) {
    throw new GoalStoreCorruptionError(table, rowKey, field, cause);
  }
}

function normalizeContract(raw, expectedVersion = null) {
  const contract = plainSerializable(raw, 'contract');
  if (!contract || Array.isArray(contract) || typeof contract !== 'object') {
    throw new TypeError('contract must be an object');
  }
  const contractVersion = safeInteger(contract.contractVersion, 'contract.contractVersion', { min: 1 });
  if (expectedVersion != null && contractVersion !== expectedVersion) {
    throw new TypeError(`contract.contractVersion must be ${expectedVersion}`);
  }
  const objectiveText = requiredString(contract.objectiveText, 'contract.objectiveText', { preserve: true });
  const objectiveHash = requiredString(contract.objectiveHash, 'contract.objectiveHash');
  if (!Array.isArray(contract.requirements)) throw new TypeError('contract.requirements must be an array');
  const requirementIds = new Set();
  const requirements = contract.requirements.map((requirement, index) => {
    const copy = plainSerializable(requirement, `contract.requirements[${index}]`);
    const requirementId = requiredString(copy.requirementId, `contract.requirements[${index}].requirementId`);
    if (requirementIds.has(requirementId)) throw new TypeError(`duplicate requirementId: ${requirementId}`);
    requirementIds.add(requirementId);
    return { requirementId, requirement: copy, order: index };
  });
  return {
    contract,
    contractVersion,
    objectiveText,
    objectiveHash,
    contractJson: stableJson(contract),
    requirements,
  };
}

function ensureEnum(value, allowed, name) {
  if (!allowed.has(value)) throw new TypeError(`unknown ${name}: ${String(value)}`);
  return value;
}

module.exports = {
  canonicalize,
  commandHash,
  ensureEnum,
  finiteNumber,
  goalEventId,
  hashesEqual,
  leaseAuthorizationHash,
  normalizeContract,
  optionalLeaseAuthorization,
  optionalString,
  parsePersistedJson,
  plainSerializable,
  projectAttemptContinuation,
  protectAttemptContinuation,
  requiredString,
  revealAttemptContinuation,
  revealWaitInput,
  safeInteger,
  stableJson,
};
