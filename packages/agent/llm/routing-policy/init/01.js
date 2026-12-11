'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const functions2 = require('../parts/02-functions');



S.providerRegistry = require('../../registry');
{ const __split_t = require('../../default-fallback'); S.isCliBinaryAvailable = __split_t.isCliBinaryAvailable; S.fallbackInternals = __split_t._internals; }
{ const __split_t = require('../../portkey'); S.effectiveAuthMethod = __split_t.effectiveAuthMethod; }
{ const __split_t = require('../../provider-health-state'); S.DEFAULT_PROVIDER_STATUS_MAX_AGE_MS = __split_t.DEFAULT_PROVIDER_STATUS_MAX_AGE_MS; S.getFirstProviderModelCircuit = __split_t.getFirstProviderModelCircuit; S.getFirstProviderModelCircuitStats = __split_t.getFirstProviderModelCircuitStats; S.getProviderHealthStatus = __split_t.getProviderHealthStatus; S.listProviderModelCircuits = __split_t.listProviderModelCircuits; }

S.POLICY_KEYS = {
  mode: 'model_routing_policy_mode',
  cliTail: 'model_routing_policy_cli_tail',
  finalizationFallback: 'model_routing_policy_finalization_fallback',
  lastRefreshAt: 'model_routing_policy_last_refresh_at',
};

S.ROUTING_POLICY_DISPLAY_HEALTH_MAX_AGE_MS = S.DEFAULT_PROVIDER_STATUS_MAX_AGE_MS;
S.VALID_MODES = new Set(['smart', 'strict']);
S.LOCAL_PROVIDER_TYPES = new Set(['ollama', 'mlx', 'lmstudio']);
// Gateway credential rows and decide-only providers never join a chat route.
{ const __split_t = require('../../decide-only'); S.DECIDE_ONLY_PROVIDER_TYPES = __split_t.DECIDE_ONLY_PROVIDER_TYPES; S.isDecideOnlyModel = __split_t.isDecideOnlyModel; }
S.GATEWAY_ONLY_TYPES = new Set(['portkey_gateway', ...S.DECIDE_ONLY_PROVIDER_TYPES]);

// Seed/available computations must not depend on transient health or circuit state
// A provider that is momentarily down is still a valid list member.
S.NEUTRAL_HEALTH = Object.freeze({
  status: 'unknown', consecutive_failures: 0, failures: null, total: 0, failure_rate: null,
  failure_rate_pct: null, failure_rate_source: '', failure_rate_window_ms: null,
  failure_rate_threshold: null, min_calls: null, min_failures: null, low_sample: false,
  last_error: '', last_success_at: null, persisted_status: null, circuit_breaker: null, circuit_stats: null,
});

// ---------------------------------------------------------------------------
// Fallback list: ONE stored list, seeded once, changed only by explicit user
// actions.
// "The list" = model_routing_policy_routes rows with policy_id='default',
// source='effective', in route_order. Nothing here regenerates, merges, or
// re-materializes on read; reads never write.
// ---------------------------------------------------------------------------


// Seeding and the "available" projection are independent of the user's mode /
// CLI-tail toggles (those are applied at READ time by getFallbackRoutes) and
// of transient health (buildRoutingPolicy's ignoreHealth): a provider that is
// momentarily down must still be seeded.
S.SEED_SETTINGS = { mode: 'smart', fallback_enabled: true, cli_tail: true };

S.RoutingPolicyError = class RoutingPolicyError extends Error {
  constructor(code, message, props = {}) {
    super(message || code);
    this.name = 'RoutingPolicyError';
    this.code = code;
    Object.assign(this, props);
  }
};

S.__module.exports = {
  buildRoutingPolicy: functions1.buildRoutingPolicy,
  getFallbackPolicy: functions1.getFallbackPolicy,
  getFallbackRoutes: functions1.getFallbackRoutes,
  seedFallbackRoutes: functions1.seedFallbackRoutes,
  setFallbackRoutes: functions1.setFallbackRoutes,
  setFallbackPrimary: functions2.setFallbackPrimary,
  routeIdentity: functions1.routeIdentity,
  getPersistedRoutingPolicy: functions2.getPersistedRoutingPolicy,
  getRoutingPolicySettings: functions1.getRoutingPolicySettings,
  setRoutingPolicySettings: functions1.setRoutingPolicySettings,
  RoutingPolicyError: S.RoutingPolicyError,
  _internals: {
    POLICY_KEYS: S.POLICY_KEYS,
    normalizeProviderType: functions1.normalizeProviderType,
    providerRuntimeAccess: functions1.providerRuntimeAccess,
    providerRuntimeType: functions1.providerRuntimeType,
    defaultModelForProvider: functions1.defaultModelForProvider,
    firstEnabledModelForProvider: functions1.firstEnabledModelForProvider,
    _routeKey: functions1._routeKey,
  },
};