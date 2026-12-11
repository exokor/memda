'use strict';

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const { workerCapabilityForModel } = require('../model-proxy/routes');
const USABLE_STATES = new Set(['conformant', 'production']);

function selectDefaultEffort({ capabilities, modelId, harness, now = Date.now() } = {}) {
  if (harness !== 'claude-code' || typeof modelId !== 'string') return null;
  const record = (Array.isArray(capabilities) ? capabilities : []).find((candidate) =>
    candidate && candidate.model_id === modelId && candidate.harness === harness);
  if (!record || !USABLE_STATES.has(record.state)
    || !Number.isFinite(Date.parse(record.expires_at)) || Date.parse(record.expires_at) <= now
    || !VALID_EFFORTS.has(record.default_effort)) return null;
  return record.default_effort;
}

function effectiveEffort({ callerEffort, capabilities, modelId, harness, now = Date.now() } = {}) {
  if (callerEffort !== undefined && callerEffort !== null) return callerEffort;
  return selectDefaultEffort({ capabilities, modelId, harness, now });
}

function inspectCapabilities({ capabilities, modelId, harness, now = Date.now() } = {}) {
  if (typeof modelId !== 'string' || !modelId || !['claude-code', 'codex-cli'].includes(harness)) {
    return { capability: null, error: 'worker_capability_unavailable' };
  }
  const matches = (Array.isArray(capabilities) ? capabilities : []).filter((candidate) =>
    candidate && candidate.model_id === modelId && candidate.harness === harness);
  if (!matches.length) return { capability: null, error: '' };
  if (matches.length !== 1 || matches.some((record) => record.state === 'quarantined')) {
    return { capability: null, error: 'worker_capability_unavailable' };
  }
  const [record] = matches;
  if (!USABLE_STATES.has(record.state)) return { capability: null, error: '' };
  const expiresAt = Date.parse(record.expires_at);
  if (Number.isFinite(expiresAt) && expiresAt <= now) return { capability: null, error: '' };
  const inspected = workerCapabilityForModel({ workerCapabilities: [record] }, modelId, harness, { now });
  if (!inspected.capability || inspected.invalid) return { capability: null, error: 'worker_capability_unavailable' };
  return { capability: inspected.capability, error: '' };
}

function selectCapability(options = {}) {
  return inspectCapabilities(options).capability;
}

function forLaunch({ workerProfile, callerEffort, capabilities, modelId, harness, now = Date.now() } = {}) {
  const profiled = workerProfile && workerProfile !== 'legacy';
  const inspected = profiled ? inspectCapabilities({ capabilities, modelId, harness, now }) : { capability: null, error: '' };
  const capability = inspected.capability;
  return {
    capability, missing: Boolean(profiled && inspected.error), error: inspected.error,
    basis: profiled && !capability && !inspected.error ? 'route-default-v1' : '',
    effort: effectiveEffort({ callerEffort, capabilities: capability ? [capability] : capabilities, modelId, harness }),
    revision: capability ? String(capability.revision) : '',
  };
}

module.exports = { selectDefaultEffort, effectiveEffort, inspectCapabilities, selectCapability, forLaunch };
