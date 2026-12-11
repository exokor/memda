'use strict';

const { listProviderHealthStatuses } = require('./provider-health-state');

const DEFAULT_BACKPRESSURE_MAX_AGE_MS = 2 * 60 * 1000;
const HARD_BACKPRESSURE_MAX_AGE_MS = 30 * 60 * 1000;

const LOW_PRIORITY_LLM_JOBS = new Set([
  'skills',
  'initiative',
  'reflect',
  'memory-consolidation',
  'note-maintenance',
  'coding-journal-narrative',
]);

const BACKPRESSURE_ERROR_TYPES = new Set([
  'auth_error',
  'auth_forbidden',
  'model_unavailable',
  'network',
  'provider_unavailable',
  // "no eligible provider route" is the same back-off signal for low-priority jobs.
  'provider_unavailable_local',
  'quota_exceeded',
  'rate_limited',
  'timeout',
]);

function _durationMs(value, fallback, hardCap) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.trunc(n), hardCap);
}

function providerBackpressureMaxAgeMs() {
  return _durationMs(
    process.env.MEMDA_PROVIDER_BACKPRESSURE_MAX_AGE_MS,
    DEFAULT_BACKPRESSURE_MAX_AGE_MS,
    HARD_BACKPRESSURE_MAX_AGE_MS
  );
}

function providerBackpressureDisabled() {
  return process.env.MEMDA_PROVIDER_BACKPRESSURE_DISABLED === '1';
}

function isLowPriorityLlmJob(jobName) {
  return LOW_PRIORITY_LLM_JOBS.has(String(jobName || ''));
}

function isBackpressureError(status) {
  if (!status || status.ok === true) return false;
  const type = String(status.error_type || '').toLowerCase();
  if (!type) return true;
  return BACKPRESSURE_ERROR_TYPES.has(type);
}

function _normalize(value) {
  return String(value || '').trim().toLowerCase();
}

function _statusMatchesRoute(status, route = {}) {
  const provider = _normalize(status?.provider);
  if (!provider) return false;
  const routeProviders = [
    route.runtime_type,
    route.provider_type,
    route.type,
  ].map(_normalize).filter(Boolean);
  if (!routeProviders.includes(provider)) return false;
  const statusModel = _normalize(status?.model);
  const routeModel = _normalize(route.model || route.model_id);
  if (status.error_type === 'model_unavailable' && statusModel && routeModel && statusModel !== routeModel) {
    return false;
  }
  return true;
}

// Read the stored list itself (getFallbackRoutes), not the old
// circuit-relabelled getPersistedRoutingPolicy().chain — "is there a usable
// fallback route" must mean a route actually in the stored list.
function hasUsableFallbackRoute(brain, statuses) {
  if (!brain || typeof brain.getModelRoutingPolicy !== 'function') return false;
  let chain;
  try {
    chain = require('./routing-policy').getFallbackRoutes({ brain });
  } catch {
    return false;
  }
  if (!Array.isArray(chain) || chain.length <= 1) return false;
  const failures = statuses.filter(isBackpressureError);
  return chain.slice(1).some((route) => !failures.some((status) => _statusMatchesRoute(status, route)));
}

function shouldSkipLowPriorityLlmJob(options = {}) {
  const jobName = String(options.jobName || '');
  if (!isLowPriorityLlmJob(jobName)) return { skip: false, reason: 'not_low_priority' };
  if (providerBackpressureDisabled()) return { skip: false, reason: 'disabled' };

  const nowMs = options.nowMs || Date.now();
  const maxAgeMs = Number.isFinite(Number(options.maxAgeMs))
    ? Number(options.maxAgeMs)
    : providerBackpressureMaxAgeMs();
  const statuses = listProviderHealthStatuses({
    brain: options.brain,
    nowMs,
    maxAgeMs,
  });
  if (statuses.length === 0) return { skip: false, reason: 'no_recent_status' };
  if (statuses.some((status) => status.ok === true)) return { skip: false, reason: 'healthy_route_available' };
  if (hasUsableFallbackRoute(options.brain, statuses)) return { skip: false, reason: 'fallback_route_available' };

  const failures = statuses.filter(isBackpressureError);
  if (failures.length === 0) return { skip: false, reason: 'no_backpressure_failure' };
  const failure = failures[0];
  return {
    skip: true,
    reason: 'provider-backpressure',
    job_name: jobName,
    provider: failure.provider || '',
    model: failure.model || '',
    error_type: failure.error_type || 'provider_error',
    age_ms: failure.age_ms,
    retry_after_ms: failure.age_ms == null ? maxAgeMs : Math.max(0, maxAgeMs - failure.age_ms),
  };
}

module.exports = {
  BACKPRESSURE_ERROR_TYPES,
  LOW_PRIORITY_LLM_JOBS,
  isLowPriorityLlmJob,
  providerBackpressureMaxAgeMs,
  hasUsableFallbackRoute,
  shouldSkipLowPriorityLlmJob,
};
