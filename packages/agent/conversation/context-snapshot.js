'use strict';

const crypto = require('node:crypto');

const POLICIES = new Set([
  'inherit_parent_context',
  'inherit_session_checkpoint',
  'fresh_context',
]);

function normalizeContextPolicy(value, fallback = 'inherit_parent_context') {
  const normalized = String(value || '').trim();
  if (POLICIES.has(normalized)) return normalized;
  return POLICIES.has(fallback) ? fallback : 'inherit_parent_context';
}

function clone(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.keys(value).forEach((key) => deepFreeze(value[key]));
  return Object.freeze(value);
}

function buildContextSnapshot({
  sessionId = '',
  branchId = '',
  forkedFromMessageId = '',
  headMessageId = '',
  policy = 'inherit_parent_context',
  generation = 0,
  messages = [],
  sourceRange = null,
  modelRouteId = '',
  observedAt = '',
} = {}) {
  const snapshotMessages = clone(Array.isArray(messages) ? messages : []);
  const identity = {
    sessionId: String(sessionId || ''),
    branchId: String(branchId || ''),
    forkedFromMessageId: String(forkedFromMessageId || ''),
    headMessageId: String(headMessageId || ''),
    policy: normalizeContextPolicy(policy),
    compactionGeneration: Math.max(0, Number(generation) || 0),
    messages: snapshotMessages,
    sourceRange: clone(sourceRange),
    modelRouteId: String(modelRouteId || ''),
    head_uuid: String(headMessageId || ''),
    active_path_leaf_count: snapshotMessages.length,
  };
  const digest = crypto.createHash('sha256').update(canonicalJson(identity)).digest('hex');
  return deepFreeze({
    schemaVersion: 1,
    snapshotId: 'ctx_' + digest.slice(0, 24),
    contentHash: digest,
    observedAt: observedAt || new Date().toISOString(),
    ...identity,
    messageCount: snapshotMessages.length,
  });
}

module.exports = {
  buildContextSnapshot,
  normalizeContextPolicy,
};
