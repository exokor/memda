'use strict';

const crypto = require('node:crypto');

const HARNESS_IDS = new Set(['codex-cli', 'claude-code']);
const PROTOCOLS = new Set(['openai-chat', 'openai-responses', 'anthropic-messages']);
const LIMIT_SOURCES = new Set(['deployment-override', 'endpoint', 'vendor', 'unknown']);
const MODALITIES = new Set(['text', 'image']);
const SAFE_ID = /^[@A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/;
const URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\//i;
const SECRET_VALUE = /(?:\bauthorization\s*:|\bbearer\s+[A-Za-z0-9._~-]{16,}|\bapi[_-]?key\s*[:=]|\b(?:token|secret|password)\s*[:=])/i;

function _id(value, field) {
  if (typeof value !== 'string' || !SAFE_ID.test(value) || URL_VALUE.test(value) || (field === 'sourceKey' && SECRET_VALUE.test(value))) {
    throw new TypeError(`${field} must be a bounded sanitized identifier`);
  }
  return value;
}

function _limit(value, field) {
  if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new TypeError(`${field} must be a positive safe integer or null`);
  }
  return value;
}

function validateModelDeployment(input, expected = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('deployment must be an object');
  if (input.version !== 1) throw new TypeError('deployment version must be 1');
  const providerId = _id(input.providerId, 'providerId');
  const routeId = _id(input.routeId, 'routeId');
  const wireModelId = _id(input.wireModelId, 'wireModelId');
  const identityId = _id(input.identityId, 'identityId');
  const factsRevision = _id(input.factsRevision, 'factsRevision');
  if (!/^[a-f0-9]{64}$/.test(factsRevision)) throw new TypeError('factsRevision must be a lowercase SHA-256 digest');
  const sourceKey = input.sourceKey === 'unknown' ? 'unknown' : _id(input.sourceKey, 'sourceKey');
  if (expected.providerId !== undefined && providerId !== String(expected.providerId)) throw new TypeError('deployment providerId mismatch');
  if (expected.routeId !== undefined && routeId !== String(expected.routeId)) throw new TypeError('deployment routeId mismatch');
  if (expected.wireModelId !== undefined && wireModelId !== String(expected.wireModelId)) throw new TypeError('deployment wireModelId mismatch');
  if (expected.harness !== undefined && !HARNESS_IDS.has(expected.harness)) throw new TypeError('unsupported harness');
  if (!PROTOCOLS.has(input.protocol)) throw new TypeError('unsupported deployment protocol');
  if (!LIMIT_SOURCES.has(input.limitsSource)) throw new TypeError('unsupported limitsSource');
  for (const key of ['contextTokens', 'inputTokens', 'maxOutputTokens']) _limit(input[key], key);
  if (typeof input.observedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(input.observedAt) || !Number.isFinite(Date.parse(input.observedAt))) {
    throw new TypeError('observedAt must be an ISO UTC timestamp');
  }
  if (!Array.isArray(input.inputModalities) || input.inputModalities.some((v) => !MODALITIES.has(v)) || new Set(input.inputModalities).size !== input.inputModalities.length) {
    throw new TypeError('inputModalities must contain unique text|image values');
  }
  if (input.toolCalling !== null && typeof input.toolCalling !== 'boolean') throw new TypeError('toolCalling must be boolean or null');
  if (!Array.isArray(input.reasoningLevels) || input.reasoningLevels.length > 8 || input.reasoningLevels.some((v) => typeof v !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(v)) || new Set(input.reasoningLevels).size !== input.reasoningLevels.length) {
    throw new TypeError('reasoningLevels must contain bounded identifiers');
  }
  const hasLimits = input.contextTokens !== null || input.inputTokens !== null || input.maxOutputTokens !== null;
  if (hasLimits === (input.limitsSource === 'unknown')) throw new TypeError('limitsSource must match known numeric limits');
  return Object.freeze({
    version: 1, providerId, routeId, wireModelId, identityId, factsRevision,
    protocol: input.protocol, contextTokens: input.contextTokens, inputTokens: input.inputTokens,
    maxOutputTokens: input.maxOutputTokens, limitsSource: input.limitsSource, sourceKey,
    observedAt: input.observedAt, inputModalities: Object.freeze([...input.inputModalities]),
    toolCalling: input.toolCalling, reasoningLevels: Object.freeze([...input.reasoningLevels]),
  });
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function modelDeploymentSemanticView(value) {
  const deployment = validateModelDeployment(value);
  const { observedAt, ...semantic } = deployment;
  return semantic;
}

function modelDeploymentHash(value) {
  const deployment = modelDeploymentSemanticView(value);
  return crypto.createHash('sha256').update(canonicalJson(deployment)).digest('hex');
}

function modelDeploymentsHash(values) {
  const deployments = validateModelDeployments(values);
  return crypto.createHash('sha256').update(canonicalJson(deployments.map(modelDeploymentSemanticView))).digest('hex');
}

function validateModelDeployments(values, expected = {}) {
  if (!Array.isArray(values)) throw new TypeError('model_deployments must be an array');
  const seen = new Set();
  return values.map((value) => {
    const descriptor = validateModelDeployment(value, expected);
    const key = `${descriptor.routeId}\0${descriptor.providerId}\0${descriptor.wireModelId}`;
    if (seen.has(key)) throw new TypeError('duplicate deployment within route');
    seen.add(key);
    return descriptor;
  });
}

module.exports = { validateModelDeployment, validateModelDeployments, modelDeploymentSemanticView, modelDeploymentHash, modelDeploymentsHash, canonicalJson };
