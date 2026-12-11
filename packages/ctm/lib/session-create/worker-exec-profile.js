'use strict';

// Worker execution profile: one pure resolver for the limits a delegated
// worker launches under. Per field the first rung that DEFINES the field wins:
// request -> route profile (Memda feed) -> `.ctm.json worker.*` -> baseline. A defined value
// that is not a positive safe integer is an error, never a silent fallback.

const { POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST } = require('../model-proxy/output-cap');
const { LEASE_CEILING } = require('../model-proxy/request-budget');

const BASELINE = Object.freeze({
  maxTurns: 60,
  maxProviderRequests: 128,
  maxOutputTokensTotal: 256000,
  deadlineMs: 30 * 60 * 1000,
  noProgressTerminalTurns: 40,
});
const FIELDS = Object.freeze(['maxTurns', 'maxProviderRequests', 'maxOutputTokensTotal', 'deadlineMs', 'noProgressTerminalTurns']);
const SNAKE = Object.freeze({
  maxTurns: 'max_turns',
  maxProviderRequests: 'max_provider_requests',
  maxOutputTokensTotal: 'max_output_tokens_total',
  deadlineMs: 'deadline_ms',
  noProgressTerminalTurns: 'no_progress_terminal_turns',
});

function _defined(value) { return value !== undefined && value !== null; }

function resolveExecutionProfile({ request, routeProfile, projectConfig, harness, proxied = false } = {}) {
  // The request's step budget (max_turns) is also its provider-request budget when it sets no other.
  const requestRung = request && typeof request === 'object' && _defined(request.maxTurns) && !_defined(request.maxProviderRequests)
    ? { ...request, maxProviderRequests: request.maxTurns } : request;
  const rungs = [
    ['request', requestRung, (f) => f],
    ['profile', routeProfile, (f) => SNAKE[f]],
    ['project', projectConfig, (f) => f],
  ];
  const values = {};
  const sources = {};
  for (const field of FIELDS) {
    values[field] = BASELINE[field];
    sources[field] = 'baseline';
    for (const [rung, source, key] of rungs) {
      const value = source && typeof source === 'object' ? source[key(field)] : undefined;
      if (!_defined(value)) continue;
      if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`execution profile: ${field} invalid at ${rung}`);
      values[field] = value;
      sources[field] = rung;
      break;
    }
  }
  return {
    values,
    sources,
    profile: routeProfile ? { source: routeProfile.source, revision: routeProfile.revision } : null,
    turnEnforcement: proxied ? 'proxy' : 'cli',
  };
}

// The CLI's own turn cap: a proxied worker's cap is the lease ceiling's worth of requests (the proxy is the
// authority); a proxyless worker's cap is its stored step budget.
function cliMaxTurns(values, proxied) {
  return proxied ? values.maxProviderRequests * LEASE_CEILING : values.maxTurns;
}

function policyFromValues(values) {
  return {
    revision: 'exec-profile-v1',
    maxProviderRequests: values.maxProviderRequests,
    maxOutputTokensTotal: values.maxOutputTokensTotal,
    maxOutputTokensPerRequest: POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST,
    maxConsecutiveTruncationsNoAction: 2,
    deadlineMs: values.deadlineMs,
  };
}

module.exports = { BASELINE, FIELDS, resolveExecutionProfile, cliMaxTurns, policyFromValues };
