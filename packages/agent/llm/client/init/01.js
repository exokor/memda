'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');



{ const __split_t = require('../../../evaluation/tier-selector'); S.DEFAULT_TIER_MODELS = __split_t.DEFAULT_TIER_MODELS; }
S.providerRegistry = require('../../registry');
{ const __split_t = require('../../portkey'); S.isPortkeyProviderConfig = __split_t.isPortkeyProviderConfig; S.effectiveAuthMethod = __split_t.effectiveAuthMethod; S.isPortkeyIntegrationRow = __split_t.isPortkeyIntegrationRow; S.portkeyRequestHeaders = __split_t.portkeyRequestHeaders; }
{ const __split_t = require('../../message-guard'); S.withProviderMessageGuard = __split_t.withProviderMessageGuard; }
{ const __split_t = require('../../synthetic-chat-stream'); S.withStreamFallback = __split_t.withStreamFallback; }
{ const __split_t = require('../../usage-accounting'); S.withUsageAccounting = __split_t.withUsageAccounting; }
S.errorSink = require('../../../lib/error-sink');
{ const __split_t = require('../../../lib/runtime-execution-context'); S.withRuntimeExecutionSignal = __split_t.withRuntimeExecutionSignal; }

S.LOCAL_PROVIDER_TYPES = new Set(['ollama', 'mlx', 'lmstudio']);
S.DEFAULT_PROVIDER_HEALTH_FAILURE_TYPES = new Set([
  'network',
  'timeout',
  'provider_unavailable',
  'rate_limited',
  'auth_error',
  // A 403 became `auth_forbidden`; keep it in the default
  // health-failure vocabulary so it is still credited, as `auth_error` was.
  'auth_forbidden',
  'quota_exceeded',
  'model_unavailable',
]);

// ============================================================
// Default provider + model helpers
// ============================================================

S._defaultClient = null;

S.__module.exports = {
  createClient: functions1.createClient,
  withStreamFallback: S.withStreamFallback,
  withProviderMessageGuard: S.withProviderMessageGuard,
  getDefaultClient: functions1.getDefaultClient,
  getDefaultProviderType: functions1.getDefaultProviderType,
  getDefaultAuthMethod: functions1.getDefaultAuthMethod,
  getDefaultModel: functions1.getDefaultModel,
  getDefaultModelForProvider: functions1.getDefaultModelForProvider,
  getProviderRuntimeConfig: functions1.getProviderRuntimeConfig,
  getProviderRuntimeRow: functions1.getProviderRuntimeRow,
  resolveCompatibleModel: functions1.resolveCompatibleModel,
  resetDefaultClient: functions1.resetDefaultClient,
  DEFAULT_TIER_MODELS: S.DEFAULT_TIER_MODELS,
  // Exported for tests: the routing-notice fallback notifier (verifies it recovers
  // the reason from the primary's stored health error on the steady-state skip path).
  _notifyDefaultFallback: functions1._notifyDefaultFallback,
  // Re-exported for callers that want to introspect the manifest
  // (chat router, setup page) without poking at the registry directly.
  detectProviderForModel: (model) => {
    S.providerRegistry.ensureBootstrapped();
    return S.providerRegistry.detectProviderForModel(model);
  },
  modelMatchesProvider: (model, provider) => {
    S.providerRegistry.ensureBootstrapped();
    return S.providerRegistry.modelMatchesProvider(model, provider);
  },
  _internals: {
    _resolvePrimaryDefault: functions1._resolvePrimaryDefault,
    _notifyDefaultExhausted: functions1._notifyDefaultExhausted,
    _resolveHealthAwareIsDown: functions1._resolveHealthAwareIsDown,
    _resolveProviderRowCandidate: functions1._resolveProviderRowCandidate,
    _resolvePrimaryDefault: functions1._resolvePrimaryDefault,
    _configFromProviderRow: functions1._configFromProviderRow,
    _getProviderConfigFromDb: functions1._getProviderConfigFromDb,
  },
};