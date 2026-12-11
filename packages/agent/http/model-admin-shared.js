'use strict';

// Generic HTTP/provider-catalog helpers shared by
// model-admin.js and model-gateways.js. Split out of model-admin.js so the
// two route modules can both reach them WITHOUT a require cycle between
// them — model-admin.js requires model-gateways.js (for
// handleModelGatewayRoute) and both of those require this module, but
// neither model-admin.js nor model-gateways.js ever requires the other's
// sibling. No behaviour change: same functions, same bodies, just moved.
const { jsonResponse: _jsonResponseDataFirst } = require('./api-utils');
const { isPortkeyProviderRow } = require('../llm/portkey-sync');

const PORTKEY_GATEWAY_PROVIDER_TYPES = ['anthropic', 'deepseek', 'google', 'moonshot', 'openai', 'zai'];

// NOTE: this module's local `jsonResponse` keeps (res, status, data) ordering
// for readability of HTTP-status-first dispatch chains, while the project-wide
// helper in `./api-utils` uses (res, data, status). Delegate so the two
// implementations can never drift apart silently. Callers in this file should
// continue to pass `(res, status, data)`.
function jsonResponse(res, status, data) {
  return _jsonResponseDataFirst(res, data, status);
}

function readSmallJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); }
      catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function parseCustomHeaders(value) {
  if (!value) return undefined;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { /* expected: JSON.parse of the user-typed customHeaders field — non-JSON text yields undefined so the provider is saved without custom headers */ }
  return undefined;
}

function isSqliteCatalogReadError(err) {
  return !!err && (
    err.code === 'SQLITE_CORRUPT'
    || /database disk image is malformed|malformed database schema|btree/i.test(err.message || '')
  );
}

function addCatalogWarning(warnings, where, err, extra = {}) {
  if (!warnings) return;
  const warning = {
    code: 'model_registry_unavailable',
    where,
    message: err && err.message ? err.message : String(err || 'Model registry read failed'),
    ...extra,
  };
  const key = JSON.stringify([warning.code, warning.where, warning.provider_id || '', warning.message]);
  if (!warnings.some((item) => item._key === key)) warnings.push({ ...warning, _key: key });
}

function publicCatalogWarnings(warnings) {
  return (warnings || []).map(({ _key, ...warning }) => warning);
}

function catalogStatusPayload(warnings) {
  return warnings && warnings.length
    ? {
      catalog_status: 'partial',
      catalog_unavailable: true,
      catalog_warnings: publicCatalogWarnings(warnings),
    }
    : { catalog_status: 'ok' };
}

function safeGetProviderWithKey(brainApi, provider, warnings) {
  try {
    return brainApi.getModelProviderWithKey(provider.id);
  } catch (err) {
    if (!isSqliteCatalogReadError(err)) throw err;
    addCatalogWarning(warnings, 'model_provider_key', err, { provider_id: provider.id });
    return provider;
  }
}

function safeProviderRoutePolicy(brainApi, type, warnings) {
  if (typeof brainApi.getProviderRoutePolicy !== 'function') return 'auto';
  try {
    return brainApi.getProviderRoutePolicy(type);
  } catch (err) {
    if (!isSqliteCatalogReadError(err)) throw err;
    addCatalogWarning(warnings, 'provider_route_policy', err, { provider_type: type });
    return 'auto';
  }
}

function safeListModelsByProvider(brainApi, providerId, warnings) {
  try {
    return { ok: true, models: brainApi.listModelsByProvider(providerId) || [] };
  } catch (err) {
    if (!isSqliteCatalogReadError(err)) throw err;
    addCatalogWarning(warnings, 'models_by_provider', err, { provider_id: providerId });
    return { ok: false, models: [], error: err };
  }
}

function getVerifiedPortkeyProviderTypes(brainApi, warnings = null) {
  const providers = brainApi.listModelProviders()
    .map((provider) => safeGetProviderWithKey(brainApi, provider, warnings) || provider)
    .filter(isPortkeyProviderRow);
  const supported = new Set(
    providers
      .filter((provider) => {
        const modelRead = safeListModelsByProvider(brainApi, provider.id, warnings);
        return modelRead.ok && modelRead.models.some((model) => model.source === 'portkey');
      })
      .map((provider) => provider.type)
  );
  const known = PORTKEY_GATEWAY_PROVIDER_TYPES.filter((type) => supported.has(type));
  const custom = Array.from(supported).filter((type) => !PORTKEY_GATEWAY_PROVIDER_TYPES.includes(type)).sort();
  return known.concat(custom);
}

module.exports = {
  PORTKEY_GATEWAY_PROVIDER_TYPES,
  jsonResponse,
  readSmallJsonBody,
  parseCustomHeaders,
  isSqliteCatalogReadError,
  addCatalogWarning,
  publicCatalogWarnings,
  catalogStatusPayload,
  safeGetProviderWithKey,
  safeProviderRoutePolicy,
  safeListModelsByProvider,
  getVerifiedPortkeyProviderTypes,
};
