'use strict';

// One place that decides a request's output-token cap and says where it came from.
// Order: the worker capability record, then the model's Memda fact, then the route's
// configured value, then the worker request policy's per-request limit.
// output-cap requires nothing from request-budget (request-budget requires this file).
const POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST = 64000;
const OUTPUT_CAP_SOURCES = Object.freeze(['capability', 'fact', 'route', 'policy']);

function _positive(v) { return Number.isSafeInteger(v) && v > 0 ? v : null; }

function effectiveOutputCap({ capabilityMaxOutput, factMaxOutput, routeConfiguredMaxOutput, policyMaxOutput } = {}) {
  const cap = _positive(capabilityMaxOutput);
  if (cap !== null) return { cap, source: 'capability' };
  const fact = _positive(factMaxOutput);
  if (fact !== null) return { cap: fact, source: 'fact' };
  const route = _positive(routeConfiguredMaxOutput);
  if (route !== null) return { cap: route, source: 'route' };
  return { cap: _positive(policyMaxOutput) ?? POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST, source: 'policy' };
}

module.exports = { POLICY_MAX_OUTPUT_TOKENS_PER_REQUEST, OUTPUT_CAP_SOURCES, effectiveOutputCap };
