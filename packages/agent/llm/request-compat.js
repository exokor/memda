'use strict';

const { parseClaudeModel, claudeAtLeast } = require('@memda/shared/reasoning-control');

const ANTHROPIC_SAMPLING_PARAMS = Object.freeze([
  'temperature',
  'top_p',
  'topP',
  'top_k',
  'topK',
]);

function normalizeModelId(model) {
  if (!model) return '';
  let id = typeof model === 'string' ? model : String(model.id || model.model || model.name || '');
  id = id.trim();
  id = id.replace(/^@anthropic\//i, '');
  id = id.replace(/^anthropic[.:/]/i, '');
  id = id.replace(/@(default|[a-z0-9_.-]+)$/i, '');
  return id.toLowerCase();
}

function anthropicModelRejectsSamplingParams(model) {
  const parsed = parseClaudeModel(normalizeModelId(model));
  return Boolean(parsed && claudeAtLeast(parsed, 4, 7));
}

function stripParams(request, keys, reason) {
  const stripped = [];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(request, key) && request[key] !== undefined) {
      delete request[key];
      stripped.push(key);
    }
  }
  return stripped.length > 0 ? [{ reason, keys: stripped }] : [];
}

function stripAnthropicUnsupportedParams(request = {}, { model = request.model, force = false } = {}) {
  const next = { ...request };
  const shouldStrip = force || anthropicModelRejectsSamplingParams(model);
  if (!shouldStrip) return { request: next, warnings: [] };
  const warnings = stripParams(
    next,
    ANTHROPIC_SAMPLING_PARAMS,
    `Removed Anthropic sampling parameter(s) unsupported by ${normalizeModelId(model) || 'selected model'}.`
  );
  return { request: next, warnings };
}

const ANTHROPIC_SAMPLING_COMPATIBILITY_CODES = new Set(['UNSUPPORTED_PARAMETER']);
const ANTHROPIC_SAMPLING_PARAMETER_ALIASES = new Map([
  ['temperature', 'temperature'],
  ['top_p', 'top_p'],
  ['topp', 'top_p'],
  ['top_k', 'top_k'],
  ['topk', 'top_k'],
]);

function isAllowlistedAnthropicSamplingCompatibilityError(error, { provider, model } = {}) {
  if (String(provider || '').toLowerCase() !== 'anthropic') return false;
  if (!parseClaudeModel(normalizeModelId(model))) return false;
  const structured = error?.providerError || {};
  if (structured.compatibilityRepairAttempted === true
      || error?.compatibilityRepairAttempted === true) return false;
  const code = String(structured.signatureCode || structured.channelCode || '').trim().toUpperCase();
  const parameter = String(structured.parameter || '').trim().toLowerCase();
  return ANTHROPIC_SAMPLING_COMPATIBILITY_CODES.has(code)
    && ANTHROPIC_SAMPLING_PARAMETER_ALIASES.has(parameter);
}

module.exports = {
  ANTHROPIC_SAMPLING_PARAMS,
  anthropicModelRejectsSamplingParams,
  isAllowlistedAnthropicSamplingCompatibilityError,
  normalizeModelId,
  stripAnthropicUnsupportedParams,
};
