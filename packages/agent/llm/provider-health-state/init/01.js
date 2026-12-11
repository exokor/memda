'use strict';
const S = require('../state');
const publicModel = require('../parts/01-public-model');
const getProvider = require('../parts/02-get-provider');
const MODEL_CIRCUIT_KV_KEY = 'provider_model_circuit_breakers';
const DEFAULT_MODEL_CIRCUIT_MIN_CALLS = 4;
const DEFAULT_MODEL_CIRCUIT_MIN_FAILURES = 2;
const DEFAULT_MODEL_CIRCUIT_ERROR_RATE = 0.5;
const DEFAULT_MODEL_CIRCUIT_MAX_EVENTS = 200;
const DEFAULT_MODEL_CIRCUIT_FAST_CONSECUTIVE_FAILURES = 3;
const DEFAULT_MODEL_CIRCUIT_RECOVERY_SUCCESSES = 2;



S.DEFAULT_PROVIDER_STATUS_MAX_AGE_MS = 10 * 60 * 1000;

S.DEFAULT_MODEL_CIRCUIT_WINDOW_MS = 2 * 60 * 60 * 1000;
S.DEFAULT_MODEL_CIRCUIT_PROBE_INTERVAL_MS = 5 * 60 * 1000;
S.DEFAULT_MODEL_CIRCUIT_MAX_PROBE_INTERVAL_MS = 60 * 60 * 1000;





S.DEFAULT_MODEL_CIRCUIT_FAST_WINDOW_MS = 15 * 60 * 1000;

// Types whose single occurrence opens the model circuit immediately (a
// configuration-class failure that will not fix itself).
//
// `auth_forbidden`
// is added for the 403 / authority refusal. `auth_error` STAYS: a status-decided
// 401 (a bad API key) must keep tripping the circuit on one occurrence, exactly
// as it did before. The prose-only exemption is applied where
// the event is inspected — see `isImmediateCircuitFailure` in
// parts/01-public-model.js, which skips ONLY an explicit `auth_signal: 'prose'`.
S.IMMEDIATE_CIRCUIT_ERROR_TYPES = new Set([
  'auth_error',
  'auth_forbidden',
  'model_unavailable',
  'quota_exceeded',
]);
S.NON_CIRCUIT_ERROR_TYPES = new Set([
  'abort',
  'aborted',
  'cancelled',
  'canceled',
  'user_cancelled',
  'user_canceled',
  'model_circuit_open',
  'skipped_circuit',
]);

S.__module.exports = {
  // Exported for the meta-test: it asserts every type
  // `classifyType` can return has a deliberate circuit-set membership.
  IMMEDIATE_CIRCUIT_ERROR_TYPES: S.IMMEDIATE_CIRCUIT_ERROR_TYPES,
  NON_CIRCUIT_ERROR_TYPES: S.NON_CIRCUIT_ERROR_TYPES,
  clearProviderHealthStatus: getProvider.clearProviderHealthStatus,
  DEFAULT_MODEL_CIRCUIT_ERROR_RATE,
  DEFAULT_MODEL_CIRCUIT_FAST_CONSECUTIVE_FAILURES,
  DEFAULT_MODEL_CIRCUIT_FAST_WINDOW_MS: S.DEFAULT_MODEL_CIRCUIT_FAST_WINDOW_MS,
  DEFAULT_MODEL_CIRCUIT_MAX_EVENTS,
  DEFAULT_MODEL_CIRCUIT_MAX_PROBE_INTERVAL_MS: S.DEFAULT_MODEL_CIRCUIT_MAX_PROBE_INTERVAL_MS,
  DEFAULT_MODEL_CIRCUIT_MIN_CALLS,
  DEFAULT_MODEL_CIRCUIT_MIN_FAILURES,
  DEFAULT_MODEL_CIRCUIT_PROBE_INTERVAL_MS: S.DEFAULT_MODEL_CIRCUIT_PROBE_INTERVAL_MS,
  DEFAULT_MODEL_CIRCUIT_RECOVERY_SUCCESSES,
  DEFAULT_MODEL_CIRCUIT_WINDOW_MS: S.DEFAULT_MODEL_CIRCUIT_WINDOW_MS,
  DEFAULT_PROVIDER_STATUS_MAX_AGE_MS: S.DEFAULT_PROVIDER_STATUS_MAX_AGE_MS,
  buildProviderModelCircuitLookup: getProvider.buildProviderModelCircuitLookup,
  circuitStateFor: getProvider.circuitStateFor,
  getFirstProviderModelCircuit: getProvider.getFirstProviderModelCircuit,
  getFirstProviderModelCircuitStats: getProvider.getFirstProviderModelCircuitStats,
  getProviderModelCircuit: getProvider.getProviderModelCircuit,
  getProviderModelCircuitStats: getProvider.getProviderModelCircuitStats,
  getProviderHealthStatus: publicModel.getProviderHealthStatus,
  isProviderModelCircuitOpen: getProvider.isProviderModelCircuitOpen,
  listProviderModelCircuits: getProvider.listProviderModelCircuits,
  MODEL_CIRCUIT_KV_KEY,
  publicModelCircuit: publicModel.publicModelCircuit,
  listProviderHealthStatuses: publicModel.listProviderHealthStatuses,
  parseProviderStatusIssueId: publicModel.parseProviderStatusIssueId,
  providerModelKey: publicModel.providerModelKey,
  providerStatusIssueId: publicModel.providerStatusIssueId,
  publicProviderStatus: publicModel.publicProviderStatus,
  recordProviderHealthStatus: publicModel.recordProviderHealthStatus,
  reserveProviderModelCircuitProbe: getProvider.reserveProviderModelCircuitProbe,
};