'use strict';

const { stableDigest } = require('./stable-digest');

const STEP_CONTEXT_FIELDS = new Set([
  'schemaVersion',
  'runId',
  'turnId',
  'stepId',
  'stepIndex',
  'objectiveContractHash',
  'agentRunContext',
  'promptEnvelope',
  'promptManifestDigest',
  'conversationSnapshot',
  'inputQueueRevision',
  'workspaceRevision',
  'modelRoute',
  'toolDefinitionDigest',
  'permissionSnapshot',
  'budgetSnapshot',
  'evidenceSnapshot',
  'abortSignal',
]);
const SHA256_RE = /^[a-f0-9]{64}$/i;

function requiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} is required`);
  return value.trim();
}

function digest(value, label) {
  const normalized = requiredString(value, label).replace(/^sha256:/, '').toLowerCase();
  if (!SHA256_RE.test(normalized)) throw new TypeError(`${label} must be a sha256 digest`);
  return normalized;
}

function canonicalValue(value, label = 'value', seen = new Set()) {
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label} must contain finite numbers`);
    return value;
  }
  if (typeof value !== 'object') throw new TypeError(`${label} must contain serializable values`);
  if (seen.has(value)) throw new TypeError(`${label} must not contain cycles`);
  seen.add(value);
  let normalized;
  if (Array.isArray(value)) {
    normalized = value.map((item, index) => canonicalValue(item, `${label}[${index}]`, seen));
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${label} must contain only arrays and plain objects`);
    }
    normalized = {};
    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const key of Object.keys(descriptors).sort()) {
      const descriptor = descriptors[key];
      if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
        throw new TypeError(`${label} accessor fields are forbidden: ${key}`);
      }
      normalized[key] = canonicalValue(descriptor.value, `${label}.${key}`, seen);
    }
  }
  seen.delete(value);
  return normalized;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function safeRevision(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} must be a non-negative integer`);
  return value;
}

function createStepContext(input = {}) {
  for (const key of Object.keys(input)) {
    if (!STEP_CONTEXT_FIELDS.has(key)) throw new TypeError(`unknown StepContext field: ${key}`);
  }
  const persistable = {
    schemaVersion: input.schemaVersion ?? 1,
    runId: requiredString(input.runId, 'runId'),
    turnId: requiredString(input.turnId, 'turnId'),
    stepId: requiredString(input.stepId, 'stepId'),
    stepIndex: safeRevision(input.stepIndex, 'stepIndex'),
    objectiveContractHash: digest(input.objectiveContractHash, 'objectiveContractHash'),
    agentRunContext: canonicalValue(input.agentRunContext || {}, 'agentRunContext'),
    promptEnvelope: canonicalValue(input.promptEnvelope || {}, 'promptEnvelope'),
    promptManifestDigest: digest(input.promptManifestDigest, 'promptManifestDigest'),
    conversationSnapshot: canonicalValue(input.conversationSnapshot || {}, 'conversationSnapshot'),
    inputQueueRevision: safeRevision(input.inputQueueRevision, 'inputQueueRevision'),
    workspaceRevision: canonicalValue(input.workspaceRevision || {}, 'workspaceRevision'),
    modelRoute: canonicalValue(input.modelRoute || {}, 'modelRoute'),
    toolDefinitionDigest: digest(input.toolDefinitionDigest, 'toolDefinitionDigest'),
    permissionSnapshot: canonicalValue(input.permissionSnapshot || {}, 'permissionSnapshot'),
    budgetSnapshot: canonicalValue(input.budgetSnapshot || {}, 'budgetSnapshot'),
    evidenceSnapshot: canonicalValue(input.evidenceSnapshot || {}, 'evidenceSnapshot'),
  };
  if (persistable.schemaVersion !== 1) throw new TypeError('StepContext schemaVersion must be exactly 1');
  deepFreeze(persistable);
  return Object.freeze({ ...persistable, abortSignal: input.abortSignal || null, persistable });
}

function stepContextDigest(context) {
  return stableDigest(context?.persistable || context);
}

module.exports = {
  STEP_CONTEXT_FIELDS,
  canonicalValue,
  createStepContext,
  deepFreeze,
  stepContextDigest,
};
