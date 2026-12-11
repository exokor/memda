'use strict';
const S = require('../state');
// The one reader for the CTM proxy's legacy caller secret. Every oauth_proxy client
// below is built through it, so the secret is read per request and a rotation is never cached here.
const { oauthProxyClientConfig } = require('../../oauth-proxy-client-secret');
// Open the sealed provider key wherever this file reads the raw
// column itself instead of going through a brain/models.js row helper.
const { openProviderKey } = require('../../../lib/provider-key-at-rest');



function normalizeProviderType(type) {
  const text = String(type || '').trim().toLowerCase().replace(/_/g, '-');
  if (text === 'kimi' || text === 'kimi-k2' || text === 'moonshot-ai') return 'moonshot';
  if (text === 'z-ai' || text === 'zhipu' || text === 'zhipu-ai') return 'zai';
  if (text === 'openai-compatible' || text.startsWith('openai-compatible-')) return 'openai';
  return text;
}

// ============================================================
// Factory
// ============================================================

/**
 * Create an LLM provider by type. Backwards-compatible signature with
 * the original FACTORIES map; under the hood, the provider is looked up
 * via the plugin registry which scans packages/agent/llm/*.plugin.json on
 * first call.
 *
 * @param {'anthropic'|'openai'|'google'|'deepseek'|'moonshot'|'ollama'|'mlx'|string} type
 * @param {object} config - Provider-specific configuration
 * @returns {object} Provider instance with { type, chat, listModels }
 */
function createClient(type, config = {}) {
  S.providerRegistry.ensureBootstrapped();
  const providerType = normalizeProviderType(type);
  const providerConfig = { ...config };
  const rawProviderType = String(type || '').trim().toLowerCase().replace(/_/g, '-');
  if (rawProviderType === 'openai-compatible' || rawProviderType.startsWith('openai-compatible-')) {
    providerConfig.allowUnknownModels = true;
  }
  let provider = S.providerRegistry.createProvider(providerType, providerConfig);
  if (!provider && S.isPortkeyProviderConfig(config)) {
    provider = S.providerRegistry.createProvider('openai', providerConfig);
  }
  if (!provider) {
    throw new Error(`Unknown provider type: ${type}`);
  }
  // Wrap the raw provider before adding a synthetic stream. This means the
  // synthetic stream delegates through the single accounted chat call.
  return S.withStreamFallback(S.withUsageAccounting(S.withProviderMessageGuard(S.withRuntimeExecutionSignal(provider))));
}

function getDefaultProviderType() {
  // The brain kv holds the user's CURRENT default — every UI/API default change
  // writes it — so it must win. MEMDA_PROVIDER in process.env is loaded from the
  // repo .env (written by the FIRST-RUN setup wizard) and inherited by the daemon
  // on every restart; reading it first let a stale .env resurrect a long-replaced
  // provider after each restart (the recurring "deepseek unreachable" banner while
  // the kv said ollama).
  // The kv is the ONE store for this key. The old `brain_metadata` fallback is
  // deleted: no build ever wrote `memda_provider` there. The only writers of
  // brain_metadata in this tree's history are `local_engine` (api-memda.js, later
  // admin-api.js through the owner client), the migrator's `storage_brand` stamp,
  // and test fixtures — and the single commit that read this key from
  // brain_metadata persisted the setup value to kv_store, so the fallback was
  // dead from birth. See the provider-fallback writer census in the change report.
  try {
    const brain = require('../../../lib/brain-events').getBrainCapabilities();
    const val = brain.getKv('memda_provider');
    if (val) return normalizeProviderType(val);
  } catch (error) {
    S.errorSink.report('llm', 'default-provider-read', error);
  }
  // Fresh install with no kv: the provider default. MEMDA_PROVIDER is seeded into
  // kv once at daemon boot (agent.js seedChatDefaultFromEnv), never read here.
  return 'anthropic';
}

function getDefaultModel() {
  S.providerRegistry.ensureBootstrapped();
  const providerType = getDefaultProviderType();
  // Same precedence as getDefaultProviderType: kv (user's current UI choice)
  // first, then the provider default. The provider-match guard skips a kv
  // model left behind by a partial provider switch. Like the provider read above,
  // this goes through getKv only — no `brain_metadata` fallback exists (or ever
  // had a writer).
  try {
    const brain = require('../../../lib/brain-events').getBrainCapabilities();
    const val = brain.getKv('memda_model');
    if (val && _modelMatchesProvider(val, providerType)) return val;
  } catch (error) {
    S.errorSink.report('llm', 'default-model-read', error, { provider: providerType });
  }
  return getDefaultModelForProvider(providerType);
}

function getDefaultModelForProvider(providerType) {
  S.providerRegistry.ensureBootstrapped();
  return S.providerRegistry.getDefaultModel(providerType) || S.providerRegistry.getDefaultModel('anthropic');
}

function getDefaultAuthMethod(providerType) {
  const type = normalizeProviderType(providerType || getDefaultProviderType());
  try {
    const brain = require('../../../lib/brain-events').getBrainCapabilities();
    const dbMethod = typeof brain.getProviderAuthMethod === 'function'
      ? brain.getProviderAuthMethod(type)
      : null;
    if (dbMethod) return dbMethod;
  } catch (error) {
    S.errorSink.report('llm', 'default-auth-read', error, { provider: type });
  }
  if (type === 'anthropic' || type === 'openai') {
    return process.env.MEMDA_AUTH_METHOD || '';
  }
  return '';
}

function resolveCompatibleModel(model, providerType) {
  S.providerRegistry.ensureBootstrapped();
  const targetProvider = normalizeProviderType(providerType || getDefaultProviderType());
  if (model && _modelMatchesProvider(model, targetProvider)) return model;
  return getDefaultModelForProvider(targetProvider);
}

/**
 * Guard against model-provider mismatch. Delegates to the registry's
 * manifest-driven prefix matching (replaces the old hardcoded
 * regex-per-provider switch).
 */
function _modelMatchesProvider(model, provider) {
  S.providerRegistry.ensureBootstrapped();
  return S.providerRegistry.modelMatchesProvider(model, normalizeProviderType(provider));
}

function _configFromProviderRow(row = {}) {
  const config = {};
  // Identity on a row that already came through a brain row helper.
  if (row.api_key_encrypted) config.apiKey = openProviderKey(row.api_key_encrypted);
  if (row.base_url) config.baseUrl = row.base_url;
  // portkeyRequestHeaders re-adds `x-portkey-api-key` from the row's own
  // key for a Portkey route row; other rows get their stored headers unchanged.
  const customHeaders = S.portkeyRequestHeaders(row);
  if (customHeaders && Object.keys(customHeaders).length > 0) config.customHeaders = customHeaders;
  // The openai-compatible/ollama provider factories ignore this
  // unless baseUrl is https:// — see llm/ca-trust-fetch.js header.
  if (row.ca_cert_pem) config.caCertPem = row.ca_cert_pem;
  return config;
}

function _resolveProviderRowCandidate(row = {}) {
  S.providerRegistry.ensureBootstrapped();
  const providerType = normalizeProviderType(row.type);
  if (!providerType || !row.enabled) return null;
  // Per-row Portkey markers beat a type-wide auth_method setting: a gateway route
  // row must never resolve to the CLI client (see llm/portkey.js effectiveAuthMethod).
  const authMethod = S.effectiveAuthMethod(row);

  if (providerType === 'anthropic' && authMethod === 'claude_cli') {
    return { id: 'claude-cli', type: 'claude-cli', label: row.name || 'Claude CLI', client: createClient('claude-cli', {}), model: getDefaultModelForProvider('claude-cli') };
  }

  if (providerType === 'anthropic' && authMethod === 'oauth_proxy') {
    const port = process.env.OAUTH_PROXY_PORT || '3459';
    return {
      id: row.id || `${providerType}-oauth`,
      type: providerType,
      label: row.name || 'Anthropic OAuth',
      client: createClient('anthropic', oauthProxyClientConfig({ port })),
      model: getDefaultModelForProvider(providerType),
    };
  }

  if (providerType === 'openai' && authMethod === 'codex_cli') {
    return { id: 'codex-cli', type: 'codex-cli', label: row.name || 'Codex CLI', client: createClient('codex-cli', {}), model: getDefaultModelForProvider('codex-cli') };
  }

  if (authMethod && authMethod !== 'api_key') return null;

  const config = _applyProviderEnvConfig(providerType, _configFromProviderRow(row));
  if (!S.LOCAL_PROVIDER_TYPES.has(providerType) && !_hasProviderConnectionConfig(config)) return null;
  return {
    id: row.id || `${providerType}-default`,
    type: providerType,
    label: row.name || providerType,
    client: createClient(providerType, config),
    model: getDefaultModelForProvider(providerType),
  };
}

/**
 * Get or create the default LLM client for the kv default provider.
 * Falls back to Anthropic if not set. Cached after first call.
 */
// Resolve ONLY the user's chosen default provider into a client + identity,
// applying the full auth_method handling (claude_cli / oauth_proxy / codex_cli /
// DB config / env). This is the FIRST link of the resilient chain.
function _resolvePrimaryDefault() {
  S.providerRegistry.ensureBootstrapped();
  const providerType = getDefaultProviderType();
  const dbKey = _getProviderKeyFromDb(providerType);
  const authMethod = getDefaultAuthMethod(providerType);

  // Anthropic auth_method=claude_cli routes through the user's `claude`
  // CLI (subscription billing) instead of the SDK against api.anthropic.com.
  if (providerType === 'anthropic' && authMethod === 'claude_cli') {
    return { id: 'claude-cli', type: 'claude-cli', client: createClient('claude-cli', {}), model: getDefaultModel() };
  }

  // Anthropic auth_method=oauth_proxy points the SDK at the local proxy
  // (CTM-managed, see packages/ctm/oauth-proxy.js). The proxy forwards
  // requests with the user's claude.ai OAuth Bearer token.
  if (providerType === 'anthropic' && authMethod === 'oauth_proxy') {
    const port = process.env.OAUTH_PROXY_PORT || '3459';
    return {
      id: `${providerType}-oauth`,
      type: providerType,
      client: createClient('anthropic', oauthProxyClientConfig({ port })),
      model: getDefaultModel(),
    };
  }

  // OpenAI auth_method=codex_cli routes through the user's `codex` CLI
  // (ChatGPT subscription billing) instead of api.openai.com.
  if (providerType === 'openai' && authMethod === 'codex_cli') {
    return { id: 'codex-cli', type: 'codex-cli', client: createClient('codex-cli', {}), model: resolveCompatibleModel(getDefaultModel(), 'codex-cli') };
  }

  // The AI Routing panel's persisted DEFAULT ROUTE names the provider ROW that serves the
  // primary — that choice, not getPreferredModelProviderForType()'s route-policy sort with
  // its updated_at tie-break, is the authority. Several enabled rows of the same type could
  // tie on route_policy, and the most-recently-updated one (a catalog row with a dead
  // credential) could beat the panel's chosen row, so EVERY default-client call burned a
  // failed primary attempt and was silently served by a fallback candidate. Honor role='primary'
  // when its row is enabled,
  // matches the default provider type, and is plain api_key auth (CLI/OAuth auth methods
  // keep their dedicated branches above); fall through to the legacy resolution otherwise.
  try {
    // Read the RAW persisted routes, not getPersistedRoutingPolicy().chain: the public
    // chain is circuit-FILTERED and then relabels roles positionally (routing-policy.js
    // _publicPolicyFromPersisted: `role: index === 0 ? 'primary'`), so when the true
    // primary's provider+model circuit is open — the failure case, where the
    // STALE row's 403s poisoned the shared `anthropic:<model>` circuit key — the panel's
    // primary vanishes from the chain and an unrelated survivor wears the 'primary'
    // label. Which ROW serves the primary is construction-time truth; circuit skipping
    // stays the resilient chain's CALL-time job (isDown), and recovery probes close a
    // poisoned circuit once this correctly-chosen row starts answering.
    const brainMod = require('../../../lib/brain-events').getBrainCapabilities();
    // A pure read of the stored list — no read path writes or regenerates it.
    const rawRoutes = typeof brainMod.listModelRoutingPolicyRoutes === 'function'
      ? (brainMod.listModelRoutingPolicyRoutes('default', 'effective') || [])
      : [];
    const primaryRoute = rawRoutes.find(
      (r) => r && r.role === 'primary' && r.provider_id
    );
    if (primaryRoute) {
      const row = require('../../../lib/brain-events').getBrainCapabilities().getModelProvider(primaryRoute.provider_id);
      if (
        row && row.enabled
        && normalizeProviderType(row.type) === providerType
        && S.effectiveAuthMethod(row) === 'api_key'
      ) {
        const config = _applyProviderEnvConfig(providerType, _configFromProviderRow(row));
        if (S.LOCAL_PROVIDER_TYPES.has(providerType) || _hasProviderConnectionConfig(config)) {
          return {
            id: row.id,
            type: providerType,
            client: createClient(providerType, config),
            model: getDefaultModel(),
          };
        }
      }
    }
  } catch { /* expected: policy read is best-effort provenance — the legacy resolution below always works */ }

  // ONE row fetch feeds both config and identity below —
  // the ranker/policy pick can no longer hand out a row's credentials under a
  // different row's id.
  let preferredRow = null;
  try {
    preferredRow = require('../../../lib/brain-events').getBrainCapabilities().getPreferredModelProviderForType?.(providerType) || null;
  } catch { /* expected: best-effort — env/CLI config below still resolves without a row */ }

  let client;
  if (providerType === 'anthropic') {
    const config = _getProviderConfigFromDb(providerType, preferredRow);
    const hasSpecificConfig = !!(config.apiKey || config.baseUrl || config.customHeaders);
    if (hasSpecificConfig) {
      if (!config.apiKey) config.apiKey = dbKey || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN;
      client = createClient('anthropic', config);
    } else {
      // If DB has the key, set it in env so createAnthropicFromEnv picks it up
      if (dbKey && !process.env.ANTHROPIC_API_KEY) process.env.ANTHROPIC_API_KEY = dbKey;
      const fromEnv = S.providerRegistry.createProviderFromEnv('anthropic');
      // The env factory bypasses createClient's factory boundary, so account it
      // here.  withUsageAccounting is marker-idempotent for future factories.
      client = fromEnv
        ? S.withUsageAccounting(S.withProviderMessageGuard(S.withRuntimeExecutionSignal(fromEnv)))
        : createClient('anthropic', { apiKey: dbKey });
    }
  } else {
    const config = _getProviderConfigFromDb(providerType, preferredRow);
    if (providerType === 'openai') {
      config.apiKey = config.apiKey || dbKey || process.env.OPENAI_API_KEY;
      if (!config.baseUrl && process.env.OPENAI_BASE_URL) config.baseUrl = process.env.OPENAI_BASE_URL;
    } else if (providerType === 'google') {
      config.apiKey = config.apiKey || dbKey || process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
      if (process.env.GOOGLE_AUTH_MODE === 'oauth') {
        config.authMode = 'oauth';
        config.refreshToken = process.env.GOOGLE_REFRESH_TOKEN;
      }
    } else if (providerType === 'ollama') {
      if (!config.baseUrl && process.env.OLLAMA_BASE_URL) config.baseUrl = process.env.OLLAMA_BASE_URL;
    } else if (providerType === 'mlx') {
      if (process.env.MLX_MODEL) config.model = process.env.MLX_MODEL;
    } else if (providerType === 'deepseek') {
      config.apiKey = config.apiKey || dbKey || process.env.DEEPSEEK_API_KEY;
      if (!config.baseUrl && process.env.DEEPSEEK_BASE_URL) config.baseUrl = process.env.DEEPSEEK_BASE_URL;
    } else if (providerType === 'moonshot') {
      config.apiKey = config.apiKey || dbKey || process.env.MOONSHOT_API_KEY;
      if (!config.baseUrl && process.env.MOONSHOT_BASE_URL) config.baseUrl = process.env.MOONSHOT_BASE_URL;
    } else if (providerType === 'zai') {
      config.apiKey = config.apiKey || dbKey || process.env.ZAI_API_KEY;
      if (!config.baseUrl && process.env.ZAI_BASE_URL) config.baseUrl = process.env.ZAI_BASE_URL;
    }
    client = createClient(providerType, config);
  }

  // Identity comes from the SAME row the config above was built
  // from — no second lookup that could name a different row (env-only config
  // keeps the `${type}-default` placeholder id).
  const id = preferredRow?.id || `${providerType}-default`;
  return { id, type: providerType, client, model: getDefaultModel() };
}

// Surface a fallback to the user/operator: the live default was unreachable and a
// different set-up provider (or a CLI) answered. Logged + emitted on the health bus
// (consumed by chat-api / model-admin → UI). Never throws.
function _notifyDefaultFallback(from, to, error) {
  const fromLabel = from?.label || from?.type || from?.id || 'default provider';
  const toLabel = to?.label || to?.type || to?.id || 'fallback provider';
  const message = `Default provider "${fromLabel}" is unreachable — answering via "${toLabel}" until it recovers.`;
  // Surface WHY (secret-redacted) so a misconfig — e.g. a model/virtual-key mismatch —
  // doesn't look like a generic outage in the routing-notice banner.
  let detail = '';
  try { detail = require('../../provider-error').fallbackErrorDetail(error); } catch { /* expected: provider-error.fallbackErrorDetail(error) — throws on exotic error shapes; the routing-notice banner still shows the fallback message, only its 'why' detail is blank */ }
  // Steady-state path: once the primary is health-marked 'down', activeChain() skips
  // it entirely so the fallback loop never re-throws — `error` is undefined and the
  // banner would lose its reason. Recover it from the primary's stored health error
  // (the failure that marked it down is exactly why we're still falling back).
  if (!detail && from?.id) {
    try {
      const le = require('../../health').default.getProviderHealth?.(from.id)?.lastError;
      if (le && (le.message || le.code != null)) {
        const synth = { message: le.message, code: le.code };
        if (typeof le.code === 'number') synth.status = le.code;
        detail = require('../../provider-error').fallbackErrorDetail(synth);
      }
    } catch { /* expected: recovering the primary's stored lastError from llm/health — throws when health is unloaded or the entry is malformed; detail stays '' and the banner shows the fallback message without a reason */ }
  }
  S.errorSink.report('llm', 'default-provider-fallback', error || new Error(message), {
    from: from?.type || from?.id || null,
    to: to?.type || to?.id || null,
    detail,
  });
  if (error) {
    try {
      const providerErrorMod = require('../../provider-error');
      const providerError = providerErrorMod.classifyProviderError(error, {
        provider: from?.type || from?.id || null,
        model: from?.model || null,
        providerId: from?.id || null,
      });
      providerErrorMod.recordProviderFailureAlert(providerError, require('../../../lib/brain-events').getBrainCapabilities(), { recordHealth: false });
    } catch (recordError) {
      S.errorSink.report('llm', 'provider-failure-alert', recordError, {
        provider: from?.type || from?.id || null,
      });
    }
  }
  try {
    const health = require('../../health').default;
    health.emit('default-provider-fallback', { from: { id: from?.id, type: from?.type }, to: { id: to?.id, type: to?.type }, detail });
    health.recordRoutingNotice({ kind: 'fallback', severity: 'warning', from: { id: from?.id, type: from?.type, label: fromLabel }, to: { id: to?.id, type: to?.type, label: toLabel }, message, detail });
  } catch (error) { S.errorSink.report('llm', 'routing-notice-fallback', error, { from: from?.id || from?.type || null, to: to?.id || to?.type || null }); }
}

function _notifyDefaultExhausted(error) {
  // Secret-redacted detail (replaces the old raw error.message, which could echo creds).
  let detail = '';
  try { detail = require('../../provider-error').fallbackErrorDetail(error); } catch { /* expected: provider-error.fallbackErrorDetail(error) — throws on exotic error shapes; the unreachable notice still carries the message, only its 'why' detail is blank */ }
  const localUnavailable = error?.suppressProviderHealthRecord === true
    || error?.providerError?.type === 'provider_unavailable_local'
    || error?.code === 'AI_PROVIDER_UNAVAILABLE_LOCAL';
  const message = localUnavailable
    ? `Every configured provider/model route is currently skipped by health policy. Memda will wait for recovery probes or Setup changes.${detail ? ' (' + detail + ')' : ''}`
    : `Every configured provider is unreachable. Check connectivity or Setup.${detail ? ' (' + detail + ')' : ''}`;
  S.errorSink.report('llm', 'all-providers-exhausted', error || new Error(message), {
    detail,
    local_unavailable: localUnavailable,
  });
  if (error && !localUnavailable) {
    try {
      const providerErrorMod = require('../../provider-error');
      const providerError = providerErrorMod.classifyProviderError(error);
      providerErrorMod.recordProviderFailureAlert(providerError, require('../../../lib/brain-events').getBrainCapabilities());
    } catch (recordError) {
      S.errorSink.report('llm', 'all-providers-exhausted-record', recordError);
    }
  }
  try {
    const health = require('../../health').default;
    health.emit('default-provider-unreachable', { error: detail || String(error?.message || error || '') });
    health.recordRoutingNotice({ kind: 'unreachable', severity: 'error', message, detail });
  } catch (error) { S.errorSink.report('llm', 'routing-notice-unreachable', error); }
}

// "no eligible provider route" is a
// state. The resilient client calls this ONCE per process-wide transition (default-fallback
// recordRouteEligibility): one provider_route_state event, and — on entering none_eligible — one
// ai_provider service alert pointing at Setup, through the same alert writer the exhausted path uses.
// Recovery needs no alert write: the alert is a transient ai_provider alert ("unavailable"), which the
// next healthy provider record clears (provider-health-state clearTransientAlerts).
// deps: test seam ({ telemetry, recordAlert, brain }); production resolves the real modules lazily.
function _notifyRouteStateChange(change, deps = {}) {
  if (!change || (change.state !== 'eligible' && change.state !== 'none_eligible')) return;
  const skippedCount = Array.isArray(change.skipped) ? change.skipped.length : 0;
  try {
    const telemetry = deps.telemetry || require('../../../telemetry');
    telemetry.track('provider_route_state', { state: change.state, skipped_count: skippedCount });
  } catch (error) { S.errorSink.report('llm', 'provider-route-state-telemetry', error, { state: change.state }); }
  if (change.state !== 'none_eligible') return;
  try {
    const providerErrorMod = require('../../provider-error');
    const error = change.error || null;
    const providerError = error?.providerError || providerErrorMod.classifyProviderError(error || new Error('No eligible provider route'), {
      type: 'provider_unavailable_local',
    });
    const recordAlert = deps.recordAlert || providerErrorMod.recordProviderFailureAlert;
    const brain = deps.brain || require('../../../lib/brain-events').getBrainCapabilities();
    recordAlert({ ...providerError, actionUrl: '/setup.html' }, brain, { recordHealth: false });
  } catch (error) { S.errorSink.report('llm', 'provider-route-state-alert', error, { skipped_count: skippedCount }); }
}

function _clearDefaultRoutingNotice() {
  try { require('../../health').default.clearRoutingNotice(); } catch { /* expected: health.clearRoutingNotice on primary success — throws only when llm/health failed to load, in which case no routing notice was ever recorded to clear */ }
}

function _recordDefaultProviderHealthFailure({ provider, model, error, type, willRetry }) {
  if (willRetry) return;
  const providerType = provider?.type || provider?.id || '';
  if (!providerType) return;
  let providerError = null;
  try {
    const providerErrorMod = require('../../provider-error');
    providerError = providerErrorMod.classifyProviderError(error, {
      provider: providerType,
      model: model || provider?.model || '',
      providerId: provider?.id || null,
    });
  } catch { /* expected: classifyProviderError of the failed candidate — throws on non-Error shapes; errorType falls back to the explicit type or 'provider_error' and the health record below still lands */ }
  const errorType = type || providerError?.type || 'provider_error';
  if (!S.DEFAULT_PROVIDER_HEALTH_FAILURE_TYPES.has(errorType)) return;
  try {
    require('../../provider-health-state').recordProviderHealthStatus({
      provider: providerType,
      provider_id: provider?.id || null,
      runtime_type: providerType,
      provider_type: providerType,
      model: model || provider?.model || '',
      ok: false,
      source: 'default-client',
      error_type: errorType,
      error: providerError?.rawMessage || error?.message || String(error || ''),
      checked_at: providerError?.createdAt || new Date().toISOString(),
    }, { brain: require('../../../lib/brain-events').getBrainCapabilities(), clearTransientAlerts: false });
  } catch (error) { S.errorSink.report('llm', 'provider-health-record-failure', error, { provider: providerType, provider_id: provider?.id || null }); }
}

function _recordDefaultProviderHealthOk(provider, model) {
  try {
    require('../../provider-health-state').recordProviderHealthStatus({
      provider: provider?.type || provider?.id || 'default',
      provider_id: provider?.id || null,
      runtime_type: provider?.type || '',
      provider_type: provider?.type || '',
      model: model || provider?.model || '',
      ok: true,
      source: 'default-client',
    }, { brain: require('../../../lib/brain-events').getBrainCapabilities() });
  } catch (error) { S.errorSink.report('llm', 'provider-health-record-ok', error, { provider: provider?.type || provider?.id || null }); }
}

function _defaultProviderModelCircuitBlocks(id, cand, callOpts, brain) {
  try {
    const model = callOpts?.model || cand?.model || '';
    // Row identity FIRST, type as fallback (never the reverse): `cand.id` (== `id`
    // here — see default-fallback.js's isDown(c.id, c, ...) call) is the
    // candidate's own row id when one exists (buildDefaultProviderChain /
    // _resolveProviderRowCandidate). Checking the bare TYPE first — as before —
    // let one row's poisoned circuit deny service through a healthy sibling row of
    // the same type+model. The type fallback still matters and stays second: CLI/
    // oauth-proxy-routed candidates (claude-cli, codex-cli, oauth_proxy) share one
    // real backend across whatever DB row picked them, so their health is
    // legitimately type/runtime-scoped, not row-scoped — see
    // provider-health-state.js updateProviderModelCircuit for the write-side rule.
    const routeId = cand?.id || id;
    const providers = [routeId, cand?.type].filter(Boolean);
    const healthState = require('../../provider-health-state');
    const circuit = healthState.getFirstProviderModelCircuit(providers, model, { brain });
    if (!circuit) return false;
    if (circuit.probe_due) {
      healthState.reserveProviderModelCircuitProbe(circuit.route_id || circuit.matched_provider || circuit.provider, circuit.model, { brain });
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Health-aware isDown used by the full fallback chain (see getDefaultClient()
// below). Consults llm/health.js's down latch FIRST — but only blocks while
// the latch is down AND no probe is due (health.isProbeDue). Once due,
// control falls through to the provider-model circuit check exactly as
// before. Extracted to a named function (rather than an inline closure) so
// this exact code path is directly testable — see
// tests/provider-health-latch-recovery.test.js.
function _resolveHealthAwareIsDown(id, cand, callOpts, { health, brain } = {}) {
  try {
    const h = health?.getProviderHealth?.(id);
    if (h?.status === 'down' && !health.isProbeDue(id)) return true;
  } catch { /* expected: health-latch read for candidate id — throws when health is null (not loaded) or has no entry; control falls through to the provider-model circuit check, the pre-latch behaviour */ }
  return _defaultProviderModelCircuitBlocks(id, cand, callOpts, brain);
}

function getDefaultClient() {
  if (S._defaultClient) return S._defaultClient;

  const primary = _resolvePrimaryDefault();

  // Opt-out: behave exactly as before (single provider, no fallback).
  if (String(process.env.MEMDA_DEFAULT_FALLBACK || '').trim() === '0') {
    S._defaultClient = primary.client;
    return S._defaultClient;
  }
  let routingSettings = { mode: 'smart', cli_tail: true, fallback_enabled: true };
  try {
    routingSettings = require('../../routing-policy').getRoutingPolicySettings(require('../../../lib/brain-events').getBrainCapabilities());
  } catch { /* expected: routing-policy read from the brain — throws before the brain DB is initialised (early boot); routingSettings keeps the smart/fallback-enabled defaults and the chain built below reflects them */ }

  // Wrap the default in a resilient chain: user default → the stored fallback
  // list, in stored order → any CLI-tail route it names. Any failure here
  // falls back to the bare primary client so fallback wiring can never break
  // basic operation.
  try {
    const { buildDefaultProviderChain, makeResilientClient } = require('../../default-fallback');
    const brain = require('../../../lib/brain-events').getBrainCapabilities();
    let health = null;
    try { health = require('../../health').default; } catch { /* expected: require of llm/health — absent in trimmed eval fixtures; health stays null and the chain runs without the down-latch (isDown falls through to the circuit check) */ }
    // Strict mode collapses into the primitive — getFallbackRoutes() itself
    // returns [routes[0]] under settings.mode === 'strict' — so the chain
    // this builds is already just the primary; no separate strict branch needed.
    let routes = [];
    try {
      routes = require('../../routing-policy').getFallbackRoutes({ brain, settings: routingSettings });
    } catch { /* expected: getFallbackRoutes reads the brain routing-policy tables — throws before
      the brain KV/policy tables exist (early boot / hermetic test stubs); routes stays [] and the
      chain below degrades to "primary + resilient retries", never to the old unranked
      enumeration. */ }
    const chain = buildDefaultProviderChain({
      brain,
      createClient,
      buildPrimary: () => primary,
      buildRowCandidate: _resolveProviderRowCandidate,
      resolveModelForType: (type) => {
        try { return getDefaultModelForProvider(type); } catch { return undefined; }
      },
      isCliAvailable: routingSettings.cli_tail === false ? () => false : undefined,
      routes,
      env: process.env,
    });
    if (!chain.length || (chain.length === 1 && chain[0].id === primary.id)) {
      // Nothing to fall back to — still add transient retries around the primary.
      // buildDefaultProviderChain attaches the refused non-CLI links as a
      // non-enumerable `chain.excluded`. When the chain collapsed to just the
      // primary (the production case where every non-primary link was excluded), a
      // fresh [primary] array would drop that list and lose the 503's "why". Pass
      // the built chain through when it already is [primary]; otherwise carry
      // `excluded` onto the one-element array we build.
      const primaryOnly = chain.length === 1 ? chain : [primary];
      if (primaryOnly !== chain && Array.isArray(chain.excluded) && chain.excluded.length) {
        Object.defineProperty(primaryOnly, 'excluded', { value: chain.excluded, enumerable: false });
      }
      S._defaultClient = makeResilientClient(primaryOnly, {
        health,
        isDown: (id, cand, callOpts) => _defaultProviderModelCircuitBlocks(id, cand, callOpts, brain),
        onCandidateFailure: _recordDefaultProviderHealthFailure,
        onExhausted: ({ error }) => _notifyDefaultExhausted(error),
        onRouteStateChange: (change) => _notifyRouteStateChange(change),
      });
      return S._defaultClient;
    }
    S._defaultClient = makeResilientClient(chain, {
      health,
      isDown: (id, cand, callOpts) => _resolveHealthAwareIsDown(id, cand, callOpts, { health, brain }),
      onCandidateOk: ({ provider, model }) => {
        _recordDefaultProviderHealthOk(provider, model);
      },
      onCandidateFailure: _recordDefaultProviderHealthFailure,
      onFallback: ({ from, to, error }) => _notifyDefaultFallback(from, to, error),
      onPrimaryOk: () => _clearDefaultRoutingNotice(),
      onExhausted: ({ error }) => _notifyDefaultExhausted(error),
      onRouteStateChange: (change) => _notifyRouteStateChange(change),
    });
  } catch (e) {
    try { console.error('[llm] resilient default wiring failed, using bare primary:', e.message); } catch { /* expected: console.error of the wiring failure — the only failure is a closed stderr (EPIPE); the bare-primary fallback on the next line proceeds regardless */ }
    S._defaultClient = primary.client;
  }
  return S._defaultClient;
}

/**
 * Read API key from model_providers DB table.
 * Returns the key string or null if not found.
 */
function _getProviderKeyFromDb(type) {
  try {
    const brain = require('../../../lib/brain-events').getBrainCapabilities();
    if (typeof brain.getPreferredModelProviderForType === 'function') {
      return brain.getPreferredModelProviderForType(type)?.api_key_encrypted || null;
    }
    // raw-SQL bypass (no brain row helper mounted) — the column is sealed
    // at rest, so open it here or the client would send ciphertext as the key.
    const row = brain.getDb().prepare(
      'SELECT api_key_encrypted FROM model_providers WHERE type = ? AND enabled = 1 AND api_key_encrypted IS NOT NULL ORDER BY updated_at DESC LIMIT 1'
    ).get(type);
    return row?.api_key_encrypted ? openProviderKey(row.api_key_encrypted, { db: brain.getDb() }) : null;
  } catch { return null; }
}

function _hasProviderConnectionConfig(config = {}) {
  return !!(
    config.apiKey
    || config.baseUrl
    || config.customHeaders
    || config.authMode
    || config.refreshToken
  );
}

function _applyProviderEnvConfig(providerType, config) {
  if (providerType === 'openai') {
    config.apiKey = config.apiKey || process.env.OPENAI_API_KEY;
    if (!config.baseUrl && process.env.OPENAI_BASE_URL) config.baseUrl = process.env.OPENAI_BASE_URL;
  } else if (providerType === 'google') {
    config.apiKey = config.apiKey || process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
    if (!config.authMode && process.env.GOOGLE_AUTH_MODE === 'oauth') {
      config.authMode = 'oauth';
      config.refreshToken = config.refreshToken || process.env.GOOGLE_REFRESH_TOKEN;
    }
  } else if (providerType === 'ollama') {
    if (!config.baseUrl && process.env.OLLAMA_BASE_URL) config.baseUrl = process.env.OLLAMA_BASE_URL;
  } else if (providerType === 'mlx') {
    if (!config.model && process.env.MLX_MODEL) config.model = process.env.MLX_MODEL;
  } else if (providerType === 'deepseek') {
    config.apiKey = config.apiKey || process.env.DEEPSEEK_API_KEY;
    if (!config.baseUrl && process.env.DEEPSEEK_BASE_URL) config.baseUrl = process.env.DEEPSEEK_BASE_URL;
  } else if (providerType === 'moonshot') {
    config.apiKey = config.apiKey || process.env.MOONSHOT_API_KEY;
    if (!config.baseUrl && process.env.MOONSHOT_BASE_URL) config.baseUrl = process.env.MOONSHOT_BASE_URL;
  } else if (providerType === 'zai') {
    config.apiKey = config.apiKey || process.env.ZAI_API_KEY;
    if (!config.baseUrl && process.env.ZAI_BASE_URL) config.baseUrl = process.env.ZAI_BASE_URL;
  } else if (providerType === 'typesafe') {
    // A direct key wins over a Portkey integration row (decide-only provider).
    const envKey = process.env.TYPESAFE_API_KEY;
    if (envKey && S.isPortkeyProviderConfig(config)) {
      delete config.customHeaders;
      delete config.baseUrl;
      delete config.apiKey;
    }
    config.apiKey = config.apiKey || envKey;
    if (!config.baseUrl && process.env.TYPESAFE_BASE_URL) config.baseUrl = process.env.TYPESAFE_BASE_URL;
  } else if (providerType === 'anthropic') {
    config.apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN;
    if (!config.baseUrl && process.env.ANTHROPIC_BASE_URL) config.baseUrl = process.env.ANTHROPIC_BASE_URL;
  }
  return config;
}

function getProviderRuntimeConfig(type, config = {}) {
  S.providerRegistry.ensureBootstrapped();
  const providerType = normalizeProviderType(type);
  const supplied = { ...(config || {}) };
  const base = _hasProviderConnectionConfig(supplied)
    ? {}
    : _getProviderConfigFromDb(providerType);
  return _applyProviderEnvConfig(providerType, { ...base, ...supplied });
}

// The DB row getProviderRuntimeConfig(type) built its config from, so a
// caller that rebuilds a client BY TYPE (e.g. the coding difficulty router)
// can still stamp the real row id instead of null.
function getProviderRuntimeRow(type) {
  try {
    const providerType = normalizeProviderType(type);
    const brain = require('../../../lib/brain-events').getBrainCapabilities();
    return typeof brain.getPreferredModelProviderForType === 'function'
      ? brain.getPreferredModelProviderForType(providerType)
      : null;
  } catch {
    /* expected: brain capabilities not mounted yet (boot) or DB unavailable; caller stamps providerId null */
    return null;
  }
}

// `row` lets a caller that already fetched the preferred row (e.g.
// _resolvePrimaryDefault's legacy branch) reuse it instead of a second lookup,
// so config and identity (`id`) always come from the SAME row.
function _getProviderConfigFromDb(type, row = null) {
  try {
    if (!row) {
      const brain = require('../../../lib/brain-events').getBrainCapabilities();
      row = typeof brain.getPreferredModelProviderForType === 'function'
        ? brain.getPreferredModelProviderForType(type)
        : null;
    }
    if (!row) return {};
    const config = {};
    // Identity on a row that already came through a brain row helper.
    if (row.api_key_encrypted) config.apiKey = openProviderKey(row.api_key_encrypted);
    if (row.base_url) config.baseUrl = row.base_url;
    // Same single runtime header writer as _configFromProviderRow.
    const customHeaders = S.portkeyRequestHeaders(row);
    if (customHeaders && Object.keys(customHeaders).length > 0) {
      const providerHeader = customHeaders['x-portkey-provider'];
      const isSlugAddressed = typeof providerHeader === 'string' && providerHeader.startsWith('@');
      const isBareIntegrationRow = !providerHeader && S.isPortkeyIntegrationRow(row);
      if ((isSlugAddressed || isBareIntegrationRow) && 'x-portkey-virtual-key' in customHeaders) {
        delete customHeaders['x-portkey-virtual-key'];
      }
      if (Object.keys(customHeaders).length > 0) config.customHeaders = customHeaders;
    }
    if (row.ca_cert_pem) config.caCertPem = row.ca_cert_pem;
    return config;
  } catch {
    return {};
  }
}

/**
 * Clear the cached default client (for testing or env changes).
 */
function resetDefaultClient() {
  S._defaultClient = null;
  _clearDefaultRoutingNotice();
}
exports.normalizeProviderType = normalizeProviderType;
exports.createClient = createClient;
exports.getDefaultProviderType = getDefaultProviderType;
exports.getDefaultModel = getDefaultModel;
exports.getDefaultModelForProvider = getDefaultModelForProvider;
exports.getDefaultAuthMethod = getDefaultAuthMethod;
exports.resolveCompatibleModel = resolveCompatibleModel;
exports._modelMatchesProvider = _modelMatchesProvider;
exports._configFromProviderRow = _configFromProviderRow;
exports._resolveProviderRowCandidate = _resolveProviderRowCandidate;
exports._resolvePrimaryDefault = _resolvePrimaryDefault;
exports._notifyDefaultFallback = _notifyDefaultFallback;
exports._notifyDefaultExhausted = _notifyDefaultExhausted;
exports._clearDefaultRoutingNotice = _clearDefaultRoutingNotice;
exports._notifyRouteStateChange = _notifyRouteStateChange;
exports._recordDefaultProviderHealthFailure = _recordDefaultProviderHealthFailure;
exports._recordDefaultProviderHealthOk = _recordDefaultProviderHealthOk;
exports._defaultProviderModelCircuitBlocks = _defaultProviderModelCircuitBlocks;
exports._resolveHealthAwareIsDown = _resolveHealthAwareIsDown;
exports.getDefaultClient = getDefaultClient;
exports._getProviderKeyFromDb = _getProviderKeyFromDb;
exports._hasProviderConnectionConfig = _hasProviderConnectionConfig;
exports._applyProviderEnvConfig = _applyProviderEnvConfig;
exports.getProviderRuntimeConfig = getProviderRuntimeConfig;
exports.getProviderRuntimeRow = getProviderRuntimeRow;
exports._getProviderConfigFromDb = _getProviderConfigFromDb;
exports.resetDefaultClient = resetDefaultClient;
