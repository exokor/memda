const S = require('../state');
const handleMemda = require('./04-handle-memda');



// A best-effort DB write contending with the write lock surfaces as a raw
// `SQLITE_WRITE_LOCK_BUSY` Error whose message embeds the lock-file path
// (packages/shared/sqlite-write-lock.js). During a cold-start post-restart boot storm the
// db-owner worker can hold the write lock for 20s+, so a main-thread write in a
// phone-facing handler (e.g. the remote-relay message persistence) fail-fasts and
// throws. That raw lock string must never reach a client — it leaked to the phone as
// a scary red "SQLite write lock busy pid=… label=statement" banner. Map it (and the
// brain-db variant, matched by message as a belt-and-braces fallback if a layer
// rethrew without preserving `code`) to a graceful, retryable 503 so the UI can show
// "busy, retry" instead of an internal path. Returns null for any other error so the
// caller keeps its existing handling.
function _writeLockBusyApiError(err) {
  const isBusy = err && (err.code === 'SQLITE_WRITE_LOCK_BUSY' ||
    (typeof err.message === 'string' && /SQLite write lock busy/.test(err.message)));
  return isBusy ? { status: 503, body: { error: 'database_busy', retryable: true } } : null;
}

// Shared catch for the phone-facing async dispatch boundaries (mobile-auth, push,
// remote). Returns a retryable 503 for a write-lock-busy error, else the existing
// raw-message 500. Centralizes the sanitization so no phone path leaks the lock path.
function _endApiDispatchError(res, err, fallbackError) {
  if (res.writableEnded) return;
  const busy = _writeLockBusyApiError(err);
  if (busy) {
    res.writeHead(busy.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(busy.body));
    return;
  }
  res.writeHead(500, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: err?.message || fallbackError }));
}
async function memdaOwnerWrite(pathname, { method = 'POST', body = null } = {}) {
  try {
    await S.memdaSupervisor.whenRestartSettled(); const upstream = await requestMemdaJsonWithTimeout(pathname, { method, body }, 15000);
    if (upstream.status >= 200 && upstream.status < 300 && upstream.json && upstream.json.ok !== false) {
      return { ...upstream.json, owner_write: 'memda-api' };
    }
    const message = upstream.json?.error || upstream.json?.reason || upstream.body || `Memda API returned ${upstream.status}`;
    const err = Object.assign(new Error(message), { status: upstream.status, upstream: upstream.json });
    throw err;
  } catch (err) {
    if (S.serverConfig.MEMDA_DISABLED === '1' && !err.status) {
      throw createMemdaOwnerApiRequiredError(err);
    }
    if (!err.status) err.status = 503;
    throw err;
  }
}

function createMemdaOwnerApiRequiredError(cause = null) {
  const legacyEmbeddedFlag = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  const err = new Error(
    legacyEmbeddedFlag === '1'
      ? 'Memda owner writes require the Memda API; MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM no longer enables CTM-side model-admin execution.'
      : 'Memda owner writes require the Memda API; embedded Memda brain access from CTM is disabled.'
  );
  err.status = 503;
  err.code = 'MEMDA_OWNER_API_REQUIRED';
  if (cause) err.cause = cause;
  return err;
}

async function requestMemdaJsonWithTimeout(pathname, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (timer.unref) timer.unref();
  try {
    return await S.memdaClient.requestJson(pathname, { ...options, signal: controller.signal });
  } catch (error) {
    if (!timedOut) throw error;
    const timeoutError = new Error(`Memda request timed out after ${timeoutMs}ms`);
    timeoutError.status = 503;
    timeoutError.code = 'MEMDA_REQUEST_TIMEOUT';
    timeoutError.cause = error;
    throw timeoutError;
  } finally {
    clearTimeout(timer);
  }
}

async function requestMemdaData(pathname, options = {}, timeoutMs = 5000) {
  const upstream = await requestMemdaJsonWithTimeout(pathname, options, timeoutMs);
  if (upstream.status >= 200 && upstream.status < 300) {
    if (upstream.json && Object.prototype.hasOwnProperty.call(upstream.json, 'data')) return upstream.json.data;
    return upstream.json || {};
  }
  throw S.memdaDataError(upstream); // upstream: Memda's structured body (code/tls/hint)
}

async function getMemdaStatusData(timeoutMs = 1500) {
  return requestMemdaData('/api/memda/status', {}, timeoutMs);
}

async function getMemdaModelProviders(timeoutMs = 1500) {
  const data = await requestMemdaData('/api/models/providers', {}, timeoutMs);
  return Array.isArray(data.providers) ? data.providers : [];
}

function modelOverviewProviderConnectionKind(provider = {}) {
  // Per-row Portkey markers (gateway base URL / x-portkey-* headers) win over the
  // provider TYPE's auth_method: auth_method is stamped per provider type, so a CLI
  // auth_method (e.g. codex_cli) set for the type would otherwise mask individual
  // Portkey gateway route rows that share that type.
  const baseUrl = String(provider.base_url || provider.baseUrl || '');
  const headers = typeof provider.custom_headers === 'string'
    ? provider.custom_headers
    : (provider.custom_headers || provider.customHeaders ? JSON.stringify(provider.custom_headers || provider.customHeaders) : '');
  if (/(\.|\/\/)portkey\.ai(?:\/|$)/i.test(baseUrl) || /x-portkey-/i.test(headers)) return 'portkey';
  const method = String(provider.auth_method || provider.authMethod || 'api_key').trim();
  if (method && method !== 'api_key') return method;
  return 'direct';
}

function modelOverviewCredentialSource(type, provider = {}, runtime = {}) {
  const rawType = String(type || '').trim().toLowerCase();
  const setupType = S.sanitizeSetupProviderType(rawType);
  const authMethod = String(runtime.authMethod || provider.auth_method || provider.authMethod || 'api_key').trim();
  const existingSource = String(provider.credential_source || provider.credentialSource || '').trim();
  if (existingSource) return existingSource;
  if (runtime.hasStoredKey) return 'stored';
  if (S.SETUP_LOCAL_PROVIDER_TYPES.includes(setupType) || rawType === 'mlx' || rawType === 'local') return 'local';
  if (authMethod && authMethod !== 'api_key' && S.setupProviderAuthMethodHasRuntimeAccess(setupType, authMethod)) return authMethod;
  const envKey = S.SETUP_PROVIDER_ENV_KEYS[setupType];
  if (envKey && process.env[envKey]) return 'environment';
  if (setupType === 'anthropic' && (S.serverConfig.ANTHROPIC_AUTH_TOKEN || S.serverConfig.ANTHROPIC_BASE_URL)) return 'environment';
  if (setupType === 'google' && S.serverConfig.GEMINI_API_KEY) return 'environment';
  if (modelOverviewProviderConnectionKind(provider) === 'portkey') return 'gateway';
  return '';
}

function normalizeModelOverviewProviderCredentialState(provider = {}) {
  if (!provider || typeof provider !== 'object') return provider;
  const rawType = String(provider.type || provider.provider_type || provider.providerType || '').trim().toLowerCase();
  if (!rawType) return provider;
  const setupType = S.sanitizeSetupProviderType(rawType);
  const runtimeType = S.SETUP_PROVIDER_TYPES.includes(setupType) || S.SETUP_LOCAL_PROVIDER_TYPES.includes(setupType)
    ? setupType
    : rawType;
  const runtime = providerRuntimeStateFromRow(runtimeType, provider);
  const connectionKind = String(provider.connection_kind || provider.connectionKind || modelOverviewProviderConnectionKind(provider));
  const source = modelOverviewCredentialSource(runtimeType, provider, runtime);
  const hasStoredKey = !!runtime.hasStoredKey;
  const hasRuntimeAccess = !!(
    runtime.hasRuntimeAccess
    || provider.has_runtime_access
    || provider.hasRuntimeAccess
    || provider.has_api_key
    || provider.hasApiKey
    || provider.credential_set
    || provider.credentialSet
    || connectionKind === 'portkey'
    || source === 'gateway'
  );
  const status = hasRuntimeAccess
    ? (hasStoredKey ? 'stored' : (source === 'gateway' ? 'gateway' : 'available'))
    : 'missing';
  return {
    ...provider,
    has_key: hasRuntimeAccess,
    has_api_key: hasRuntimeAccess,
    has_stored_key: hasStoredKey,
    has_runtime_access: hasRuntimeAccess,
    credential_set: hasRuntimeAccess,
    credential_status: status,
    credential_source: source || (hasRuntimeAccess ? 'runtime' : ''),
    connection_kind: connectionKind,
  };
}

function normalizeModelOverviewProviders(providers) {
  return Array.isArray(providers) ? providers.map(normalizeModelOverviewProviderCredentialState) : [];
}

async function getMemdaStatusDataOrNull(timeoutMs = 1000) {
  try {
    return await getMemdaStatusData(timeoutMs);
  } catch (_) {
    return null;
  }
}

async function getMemdaModelDefaultsOrNull(timeoutMs = 1000) {
  try {
    return await requestMemdaData('/api/models/defaults', {}, timeoutMs);
  } catch (_) {
    return null;
  }
}

function _modelOverviewWarningsFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const warnings = Array.isArray(payload.catalog_warnings) ? payload.catalog_warnings : [];
  if (warnings.length) return warnings;
  if (payload.catalog_status && payload.catalog_status !== 'ok') {
    return [{ message: 'Model catalog returned a degraded response.' }];
  }
  return [];
}

function _modelOverviewMergeWarnings(...groups) {
  const out = [];
  for (const group of groups) {
    for (const warning of Array.isArray(group) ? group : []) {
      if (!warning || out.length >= 20) continue;
      out.push(warning);
    }
  }
  return out;
}

function _modelOverviewError(err) {
  const message = err && err.message ? err.message : 'Memda unavailable';
  return {
    message,
    status: err && err.status ? err.status : 503,
    code: err && err.code ? err.code : undefined,
  };
}

async function _fetchOptionalModelOverviewPath(pathname, key, timeoutMs) {
  try {
    const data = await requestMemdaData(pathname, {}, timeoutMs);
    if (pathname === '/api/models/health') {
      const [status, defaults] = await Promise.all([
        getMemdaStatusDataOrNull(900),
        getMemdaModelDefaultsOrNull(900),
      ]);
      return { key, data: S.sanitizeModelsHealthRoutingNotice(data, status || {}, process.env, defaults || {}) };
    }
    return { key, data };
  } catch (err) {
    return { key, error: _modelOverviewError(err) };
  }
}


function _applyOptionalModelOverviewResult(overview, result) {
  if (!result || !result.key) return;
  if (result.error) {
    overview.optional_failures = overview.optional_failures || [];
    overview.optional_failures.push({
      where: result.key,
      message: result.error.message,
      status: String(result.error.status || ''),
    });
    return;
  }
  const data = result.data || {};
  overview.catalog_warnings = _modelOverviewMergeWarnings(
    overview.catalog_warnings,
    _modelOverviewWarningsFromPayload(data)
  );
  if (data.catalog_status && data.catalog_status !== 'ok') overview.catalog_status = data.catalog_status;
  // A successful live gateways fetch REPLACES the list —
  // never re-stamped by the brain-fallback/cache state, and never padded
  // with a cached gateway the live payload omits (that gateway is gone).
  if (result.key === 'gateways') overview.gateways = S.gatewaysFromLivePayload(data.gateways);
  if (result.key === 'health') overview.health = data;
  if (result.key === 'tier_defaults') overview.tier_defaults = data;
  if (result.key === 'defaults') overview.defaults = data;
  if (result.key === 'routing_policy') overview.routing_policy = data;
  if (result.key === 'shadow_config') overview.shadow_config = data;
}

async function buildLiveModelOverview(options = {}) {
  const full = !!options.full;
  const cached = options.cached || null;
  const providerData = await requestMemdaData('/api/models/providers', {}, full ? 3000 : 1800);
  const overview = S.sanitizeOverviewPayload({
    providers: normalizeModelOverviewProviders(providerData.providers),
    models: [],
    gateways: cached && Array.isArray(cached.gateways) ? cached.gateways : [],
    health: cached && cached.health ? cached.health : {},
    tier_defaults: cached && cached.tier_defaults ? cached.tier_defaults : {},
    defaults: cached && cached.defaults ? cached.defaults : { defaults: [] },
    routing_policy: cached && cached.routing_policy ? cached.routing_policy : {},
    shadow_config: cached && cached.shadow_config ? cached.shadow_config : { shadow: { enabled: false }, counts: {} },
    catalog_status: providerData.catalog_status || (cached && cached.catalog_status) || 'ok',
    catalog_warnings: _modelOverviewWarningsFromPayload(providerData),
  });
  overview.source = 'live';
  overview.stale = false;
  overview.generated_at = new Date().toISOString();
  overview.memda = { reachable: true, port: S.MEMDA_PORT };

  if (!full) return overview;

  const optionalResults = await Promise.all([
    _fetchOptionalModelOverviewPath('/api/models/gateways', 'gateways', 2500),
    _fetchOptionalModelOverviewPath('/api/models/health', 'health', 1800),
    _fetchOptionalModelOverviewPath('/api/models/tier-defaults', 'tier_defaults', 1800),
    _fetchOptionalModelOverviewPath('/api/models/defaults', 'defaults', 1800),
    _fetchOptionalModelOverviewPath('/api/models/routing-policy', 'routing_policy', 1800),
    _fetchOptionalModelOverviewPath('/api/models/shadow-config', 'shadow_config', 1800),
  ]);
  optionalResults.forEach((result) => _applyOptionalModelOverviewResult(overview, result));
  if (overview.optional_failures && overview.optional_failures.length && overview.catalog_status === 'ok') {
    overview.catalog_status = 'partial';
  }
  return {
    ...S.sanitizeOverviewPayload(overview),
    source: 'live',
    stale: false,
    generated_at: overview.generated_at,
    memda: overview.memda,
  };
}

function summarizeModelOverviewPayload(payload = {}) {
  return {
    ...payload,
    models: [],
    cache: {
      ...(payload.cache || {}),
      model_list_omitted: true,
    },
  };
}

function scheduleModelOverviewRefresh(reason = 'background') {
  if (S._modelOverviewRefreshPromise) return S._modelOverviewRefreshPromise;
  const cached = S.readModelOverviewCache(S.CONFIG_DIR);
  S._modelOverviewRefreshPromise = buildLiveModelOverview({ full: true, cached })
    .then((overview) => S.writeModelOverviewCache(S.CONFIG_DIR, overview))
    .catch((err) => {
      S.errorSink.report(`models-overview:background-refresh:${reason}`, err);
      return null;
    })
    .finally(() => {
      S._modelOverviewRefreshPromise = null;
    });
  return S._modelOverviewRefreshPromise;
}

async function handleModelOverviewApi(req, res, url) {
  if (req.method !== 'GET') {
    handleMemda.sendJsonResponse(res, 405, { error: 'method_not_allowed' });
    return;
  }
  const forceLive = url.searchParams.get('live') === '1' || url.searchParams.get('refresh') === '1';
  const fullLive = forceLive && url.searchParams.get('summary') !== '1';
  const cached = S.readModelOverviewCache(S.CONFIG_DIR);
  if (cached && !forceLive) {
    scheduleModelOverviewRefresh('cache-first');
    const payload = {
      ...cached,
      refreshing: true,
      memda: { reachable: null, port: S.MEMDA_PORT, status: 'refreshing' },
    };
    handleMemda.sendJsonResponse(res, 200, summarizeModelOverviewPayload(payload));
    return;
  }

  try {
    const live = await buildLiveModelOverview({ full: fullLive, cached });
    if (fullLive) S.writeModelOverviewCache(S.CONFIG_DIR, live);
    else if (forceLive) scheduleModelOverviewRefresh('summary-live');
    else scheduleModelOverviewRefresh('initial-live');
    handleMemda.sendJsonResponse(res, 200, summarizeModelOverviewPayload(live));
  } catch (err) {
    const fallbackRead = cached || S.readModelOverviewCache(S.CONFIG_DIR) || S.readBrainModelOverview({ includeModels: false });
    // A cached overview served because Memda is unreachable must not
    // keep claiming a live gateway state. The brain fallback already stamps
    // its own 'unknown'/'brain-fallback' and is left alone.
    const fallback = fallbackRead && fallbackRead.source !== 'brain-fallback'
      ? S.stampOfflineGatewayState(fallbackRead)
      : fallbackRead;
    if (fallback) {
      scheduleModelOverviewRefresh('fallback-after-error');
      const payload = {
        ...fallback,
        source: fallback.source || 'cache',
        stale: true,
        refreshing: true,
        memda: S.overviewMemdaState(err, S.MEMDA_PORT, _modelOverviewError(err).message),
      };
      handleMemda.sendJsonResponse(res, 200, summarizeModelOverviewPayload(payload));
      return;
    }
    const error = _modelOverviewError(err);
    handleMemda.sendJsonResponse(res, error.status || 503, {
      error: `Memda unavailable: ${error.message}`,
      retryable: true,
      memda: S.overviewMemdaState(err, S.MEMDA_PORT, error.message),
    });
  }
}

async function handleModelsHealthApi(req, res) {
  if (req.method !== 'GET') {
    handleMemda.sendJsonResponse(res, 405, { error: 'method_not_allowed' });
    return;
  }
  try {
    const [health, status, defaults] = await Promise.all([
      requestMemdaData('/api/models/health', {}, 2500),
      getMemdaStatusDataOrNull(1000),
      getMemdaModelDefaultsOrNull(1000),
    ]);
    handleMemda.sendJsonResponse(res, 200, S.sanitizeModelsHealthRoutingNotice(health, status || {}, process.env, defaults || {}));
  } catch (err) {
    const error = _modelOverviewError(err);
    handleMemda.sendJsonResponse(res, error.status || 503, {
      providers: {},
      hasHealthyProvider: false,
      error: error.message || 'Memda unavailable',
    });
  }
}

async function findMemdaProviderInstance(type, timeoutMs = 1500) {
  const providerType = S.sanitizeSetupProviderType(type);
  const providers = await getMemdaModelProviders(timeoutMs);
  return providers.find((provider) => provider.type === providerType && provider.enabled !== 0 && provider.enabled !== false)
    || providers.find((provider) => provider.type === providerType)
    || null;
}

async function createMemdaBrainBackupForCopy() {
  try {
    const upstream = await requestMemdaJsonWithTimeout('/api/memda/backups', { method: 'POST' }, 10000);
    if (upstream.status >= 200 && upstream.status < 300 && upstream.json?.data?.backupPath) {
      return { ...upstream.json.data, owner_write: 'memda-api' };
    }
    const message = upstream.json?.error || upstream.body || `Memda API returned ${upstream.status}`;
    const err = new Error(message);
    err.status = upstream.status;
    throw err;
  } catch (err) {
    if (!err.status) err.status = 503;
    throw err;
  }
}

function getProviderRuntimeState(type) {
  const providerType = S.sanitizeSetupProviderType(type);
  const authMethod = providerType === 'anthropic' || providerType === 'openai'
    ? (S.serverConfig.MEMDA_AUTH_METHOD || '')
    : '';
  return {
    type: providerType,
    authMethod,
    hasStoredKey: false,
    hasRuntimeAccess: S.setupProviderHasRuntimeAccess({
      type: providerType,
      env: process.env,
      authMethod,
      hasStoredKey: false,
    }),
  };
}

async function getProviderRuntimeStateFromMemda(type) {
  const providerType = S.sanitizeSetupProviderType(type);
  try {
    const row = await findMemdaProviderInstance(providerType);
    const authMethod = row?.auth_method
      || ((providerType === 'anthropic' || providerType === 'openai') ? (S.serverConfig.MEMDA_AUTH_METHOD || '') : '');
    const hasStoredKey = !!row?.has_key;
    return {
      type: providerType,
      authMethod,
      hasStoredKey,
      hasRuntimeAccess: S.setupProviderHasRuntimeAccess({
        type: providerType,
        env: process.env,
        authMethod,
        hasStoredKey,
      }),
    };
  } catch (e) {
    return getProviderRuntimeState(providerType);
  }
}

async function getMemdaDefaultModelSelection() {
  try {
    const status = await getMemdaStatusData();
    const provider = S.sanitizeSetupProviderType(status.memda_provider || 'anthropic') || 'anthropic';
    const model = status.memda_model || '';
    return { model_id: model, model_provider: provider };
  } catch {
    // Memda unreachable: no env fallback, leave the default unset.
    return { model_id: '', model_provider: '' };
  }
}

function memdaStatusBrainAdapter(status) {
  return {
    getKv(key) {
      if (key === 'memda_provider') return status?.memda_provider || '';
      if (key === 'memda_model') return status?.memda_model || '';
      if (key === `memda_model_${status?.memda_provider || ''}`) return status?.memda_model || '';
      return '';
    },
  };
}

async function resolveMemdaDefaultModelSelectionFromOwner() {
  try {
    const status = await getMemdaStatusData();
    S._lastMemdaDefaultModelSelection = S.resolveMemdaDefaultModelSelection({
      brain: memdaStatusBrainAdapter(status),
    });
    return S._lastMemdaDefaultModelSelection;
  } catch {
    // Memda unreachable: no env fallback, leave the default unset.
    return { model_id: '', model_provider: '' };
  }
}

function getActiveMemdaProviderState(providerType) {
  return getProviderRuntimeState(providerType || 'anthropic');
}

async function testMemdaProviderConnection({ type, apiKey, baseUrl, customHeaders, authMethod, caCert } = {}) {
  const providerType = S.sanitizeSetupProviderType(type);
  const body = S.buildOwnerTestConnectionBody({ type: providerType, apiKey, baseUrl, customHeaders, authMethod, caCert });
  if (!apiKey) { // instance_id lookup also feeds Memda's stored-row CA fallback (resolveTestConnectionCa)
    const provider = await findMemdaProviderInstance(providerType, 2500);
    if (provider?.id) body.instance_id = provider.id;
  }
  return requestMemdaData('/api/models/test-connection', {
    method: 'POST',
    body,
  }, 15000);
}

async function listMemdaModelsViaOwner({ provider, apiKey, baseUrl, customHeaders, authMethod, caCert } = {}) {
  const data = await testMemdaProviderConnection({
    type: provider,
    apiKey,
    baseUrl,
    customHeaders,
    authMethod,
    caCert,
  });
  return Array.isArray(data.models) ? data.models : [];
}

function firstModelLabel(models, fallback = '') {
  const first = Array.isArray(models) ? models[0] : null;
  if (!first) return fallback;
  return first.id || first.model_id || first.name || String(first);
}

function providerRuntimeStateFromRow(providerType, row) {
  const authMethod = row?.auth_method
    || ((providerType === 'anthropic' || providerType === 'openai') ? (S.serverConfig.MEMDA_AUTH_METHOD || '') : '');
  const hasStoredKey = !!(row?.has_stored_key || row?.hasStoredKey || row?.has_key || row?.hasKey);
  return {
    type: providerType,
    authMethod,
    hasStoredKey,
    hasRuntimeAccess: S.setupProviderHasRuntimeAccess({
      type: providerType,
      env: process.env,
      authMethod,
      hasStoredKey,
    }),
  };
}
exports._writeLockBusyApiError = _writeLockBusyApiError;
exports._endApiDispatchError = _endApiDispatchError;
exports.memdaOwnerWrite = memdaOwnerWrite;
exports.createMemdaOwnerApiRequiredError = createMemdaOwnerApiRequiredError;
exports.requestMemdaJsonWithTimeout = requestMemdaJsonWithTimeout;
exports.requestMemdaData = requestMemdaData;
exports.getMemdaStatusData = getMemdaStatusData;
exports.getMemdaModelProviders = getMemdaModelProviders;
exports.modelOverviewProviderConnectionKind = modelOverviewProviderConnectionKind;
exports.modelOverviewCredentialSource = modelOverviewCredentialSource;
exports.normalizeModelOverviewProviderCredentialState = normalizeModelOverviewProviderCredentialState;
exports.normalizeModelOverviewProviders = normalizeModelOverviewProviders;
exports.getMemdaStatusDataOrNull = getMemdaStatusDataOrNull;
exports.getMemdaModelDefaultsOrNull = getMemdaModelDefaultsOrNull;
exports._modelOverviewWarningsFromPayload = _modelOverviewWarningsFromPayload;
exports._modelOverviewMergeWarnings = _modelOverviewMergeWarnings;
exports._modelOverviewError = _modelOverviewError;
exports._fetchOptionalModelOverviewPath = _fetchOptionalModelOverviewPath;
exports._applyOptionalModelOverviewResult = _applyOptionalModelOverviewResult;
exports.buildLiveModelOverview = buildLiveModelOverview;
exports.summarizeModelOverviewPayload = summarizeModelOverviewPayload;
exports.scheduleModelOverviewRefresh = scheduleModelOverviewRefresh;
exports.handleModelOverviewApi = handleModelOverviewApi;
exports.handleModelsHealthApi = handleModelsHealthApi;
exports.findMemdaProviderInstance = findMemdaProviderInstance;
exports.createMemdaBrainBackupForCopy = createMemdaBrainBackupForCopy;
exports.getProviderRuntimeState = getProviderRuntimeState;
exports.getProviderRuntimeStateFromMemda = getProviderRuntimeStateFromMemda;
exports.getMemdaDefaultModelSelection = getMemdaDefaultModelSelection;
exports.memdaStatusBrainAdapter = memdaStatusBrainAdapter;
exports.resolveMemdaDefaultModelSelectionFromOwner = resolveMemdaDefaultModelSelectionFromOwner;
exports.getActiveMemdaProviderState = getActiveMemdaProviderState;
exports.testMemdaProviderConnection = testMemdaProviderConnection;
exports.listMemdaModelsViaOwner = listMemdaModelsViaOwner;
exports.firstModelLabel = firstModelLabel;
exports.providerRuntimeStateFromRow = providerRuntimeStateFromRow;
