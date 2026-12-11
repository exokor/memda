'use strict';

const { createHash } = require('node:crypto');

// The five
// pure per-row Portkey markers live in the shared leaf ../shared/portkey-config.js, which
// packages/shared/storage/pg-backend.js (and its vendored mirror) reaches directly. They are
// re-exported unchanged below, so every existing importer of this module keeps the exact
// same surface and behaviour, and neither copy can drift from the storage layer's rule.
const {
  normalizeHeaderMap,
  parseCustomHeaders,
  isPortkeyBaseUrl,
  isPortkeyHeaders,
  isPortkeyProviderConfig,
} = require('@memda/shared/portkey-config');

// One default for every provider type. Vendor-specific base URLs
// used to live here (openai vs anthropic); each adapter now derives its own
// path from the same generic gateway URL (the Anthropic adapter already does
// this — packages/agent/llm/anthropic.js:95-99).
const DEFAULT_BASE_URLS = 'https://api.portkey.ai/v1';

function defaultPortkeyBaseUrl(_providerType) {
  return DEFAULT_BASE_URLS;
}

// POST target for the decide-only TypeSafe route on a Portkey gateway row.
function decisionsUrl(row = {}) {
  return `${normalizePortkeyBaseUrl(row.base_url || row.baseUrl)}/decisions`;
}

function buildPortkeyHeaders({
  apiKey,
  providerSlug,
  virtualKey,
  configId,
  traceId,
  metadata,
  headers,
} = {}) {
  const out = normalizeHeaderMap(headers);
  if (apiKey) out['x-portkey-api-key'] = String(apiKey).trim();
  if (providerSlug) out['x-portkey-provider'] = String(providerSlug).trim();
  if (virtualKey) out['x-portkey-virtual-key'] = String(virtualKey).trim();
  if (configId) out['x-portkey-config'] = String(configId).trim();
  if (traceId) out['x-portkey-trace-id'] = String(traceId).trim();
  if (metadata) {
    out['x-portkey-metadata'] = typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
  }
  return out;
}

function isPortkeyRouteRow(row = {}) {
  return isPortkeyProviderConfig({
    baseUrl: row.base_url || row.baseUrl,
    customHeaders: row.custom_headers || row.customHeaders,
  });
}

// Per-row Portkey markers (base URL / x-portkey-* headers) are per-row truth about
// where a provider row actually routes. `auth_method` is a per-provider-TYPE setting
// (e.g. "use Codex CLI for openai") that gets stamped onto every row of that type,
// including gateway route rows. A gateway row must never be re-labeled or re-routed
// by that type-wide setting, so it always reports 'api_key' downstream regardless of
// what auth_method says.
function effectiveAuthMethod(row = {}) {
  const method = String(row.auth_method || row.authMethod || 'api_key');
  if (method !== 'api_key' && isPortkeyRouteRow(row)) return 'api_key';
  return method;
}

function connectionKind({ authMethod, baseUrl, customHeaders } = {}) {
  // Test Portkey markers FIRST: they are per-row truth and must win over a
  // type-wide auth_method setting (see effectiveAuthMethod above) so a gateway
  // route row is never misclassified as claude_cli/codex_cli/etc.
  if (isPortkeyBaseUrl(baseUrl) || isPortkeyHeaders(customHeaders)) return 'portkey';
  if (authMethod === 'claude_cli') return 'claude_cli';
  if (authMethod === 'codex_cli') return 'codex_cli';
  if (authMethod === 'oauth_proxy') return 'oauth_proxy';
  if (authMethod === 'gemini_cli') return 'gemini_cli';
  // Plugin-registered auth methods (packages/shared/plugin-host) are their own connection kind.
  if (authMethod && require('@memda/shared/plugin-host').getAuthMethod(authMethod)) return authMethod;
  return 'direct';
}

function connectionLabel(kind) {
  switch (kind) {
    case 'portkey': return 'Portkey';
    case 'claude_cli': return 'Claude CLI';
    case 'codex_cli': return 'Codex CLI';
    case 'oauth_proxy': return 'OAuth proxy';
    case 'gemini_cli': return 'Gemini CLI';
    default: {
      const method = kind && kind !== 'direct' ? require('@memda/shared/plugin-host').getAuthMethod(kind) : null;
      return method ? method.label : 'Direct';
    }
  }
}

// 'https://host', 'https://host/', 'https://host/v1/' -> 'https://host/v1'.
// Throws on a non-https URL — Portkey gateway credentials are never sent over plain HTTP.
function normalizePortkeyBaseUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!/^https:\/\//i.test(raw)) {
    throw new Error(`Portkey base URL must be https: ${raw || '(empty)'}`);
  }
  let normalized = raw.replace(/\/+$/, '');
  if (!/\/v1$/i.test(normalized)) normalized = `${normalized}/v1`;
  return normalized;
}

// Identity is the credential, not the label. A dedupe/lookup key over
// (host, key) — never persisted, never logged.
// `portkeyHostKey`: the same https-validated, /v1-normalised base URL
// `normalizePortkeyBaseUrl` produces, lower-cased so `https://H/v1/` and
// `https://h/v1` collide.
function portkeyHostKey(baseUrl) {
  return normalizePortkeyBaseUrl(baseUrl).toLowerCase();
}

// `portkeyKeyFingerprint`: first 12 hex chars of SHA-256(trim(apiKey)).
// Empty input -> empty fingerprint (never hash/log an absent key).
function portkeyKeyFingerprint(apiKey) {
  const trimmed = String(apiKey || '').trim();
  if (!trimmed) return '';
  return createHash('sha256').update(trimmed).digest('hex').slice(0, 12);
}

// `portkeyKeyMasked`: display-only — never enough to reconstruct or match
// the key (that's what the fingerprint above is for).
function portkeyKeyMasked(apiKey) {
  const trimmed = String(apiKey || '').trim();
  if (!trimmed) return '';
  // A short value would be mostly shown by its last 4; show no characters of it.
  if (trimmed.length < 12) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

// The headers an integration row (or a compiled per-request override)
// carries — the gateway-scoped provider slug, plus the gateway's own metadata
// if it has any. Never carries a virtual key or a bare vendor provider name.
function integrationHeaders({ slug, metadata = null } = {}) {
  const out = { 'x-portkey-provider': `@${slug}` };
  if (metadata) {
    out['x-portkey-metadata'] = typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
  }
  return out;
}

// Stored Portkey headers are BARE (a scoped `@slug`, at most
// metadata) — the gateway credential itself lives in the row's api_key column,
// never in custom_headers. The RUNTIME is therefore the single writer of
// `x-portkey-api-key`: every row -> provider-config site must go through this
// helper, because the adapters detect a Portkey route by that header alone
// (llm/anthropic.js `const isPortkey = Boolean(customHeaders['x-portkey-api-key'])`).
// Without it an integration row falls onto the real vendor SDK branch, which
// authenticates with `x-api-key` and requests `<base_url>/v1/messages` on a
// base_url that already ends in `/v1`.
// Non-Portkey rows get their parsed stored headers back unchanged.
function portkeyRequestHeaders(row = {}) {
  const stored = parseCustomHeaders(row.custom_headers || row.customHeaders);
  if (!isPortkeyRouteRow(row)) return stored;
  // A legacy row that still stores its own x-portkey-api-key keeps it — the
  // runtime only fills the header in when it is missing.
  if (stored['x-portkey-api-key']) return stored;
  const apiKey = row.api_key_encrypted || row.apiKeyEncrypted || row.apiKey || '';
  return buildPortkeyHeaders({ apiKey, headers: stored });
}

const BARE_GATEWAY_FORBIDDEN_HEADERS = ['x-portkey-provider', 'x-portkey-virtual-key', 'x-portkey-config'];

// A gateway credential row's custom_headers must never carry a provider
// slug, a virtual key or a config id — those name an integration, never
// the bare credential. Accepts an already-parsed, lowercase-keyed header map
// (parseCustomHeaders(row.custom_headers)) and returns it unchanged when clean.
function assertBareGatewayHeaders(headers) {
  const h = headers || {};
  for (const header of BARE_GATEWAY_FORBIDDEN_HEADERS) {
    if (h[header] != null && h[header] !== '') {
      const err = new Error(`Gateway credential headers must be bare (unexpected ${header})`);
      err.code = 'gateway_credential_not_bare';
      err.header = header;
      throw err;
    }
  }
  return h;
}

// An integration row is any Portkey row whose x-portkey-provider header
// names a scoped slug ('@<slug>'), never a bare vendor name.
function isPortkeyIntegrationRow(row = {}) {
  const h = parseCustomHeaders(row.custom_headers || row.customHeaders);
  return /^@[^/\s]+$/.test(h['x-portkey-provider'] || '');
}

function portkeySlugFromRow(row = {}) {
  const h = parseCustomHeaders(row.custom_headers || row.customHeaders);
  const provider = h['x-portkey-provider'] || '';
  return provider.startsWith('@') ? provider.slice(1) : '';
}

// Strips the `portkey-gateway-` prefix from a gateway row id — the
// one suffix derivation shared by `portkeyIntegrationRowId` below and by
// portkey-sync.js's legacy-catalog prune (finding `<type>-portkey-catalog-
// <suffix>` shapes a pre-migration runtime re-created for this gateway).
function portkeyGatewaySuffix(gatewayId) {
  return String(gatewayId || '').replace(/^portkey-gateway-/, '');
}

// `portkey-int-<gatewaySuffix>-<slug>` — gatewaySuffix strips the
// `portkey-gateway-` prefix from the gateway row id.
function portkeyIntegrationRowId(gatewayId, slug) {
  return `portkey-int-${portkeyGatewaySuffix(gatewayId)}-${slug}`;
}

function routeLabel(row = {}) {
  const providerName = row.provider_name || row.name || row.provider_type || row.type || 'Provider';
  const kind = connectionKind({
    authMethod: row.auth_method,
    baseUrl: row.base_url || row.baseUrl,
    customHeaders: row.custom_headers || row.customHeaders,
  });
  return `${providerName} · ${connectionLabel(kind)}`;
}

const METADATA_VALUE_MAX = 128;
function portkeyMetadataWithUsage(existingHeaderValue, usageContext) {
  const ctx = usageContext && typeof usageContext === 'object' ? usageContext : {};
  const add = {};
  for (const key of ['feature', 'role']) {
    const v = ctx[key];
    if (typeof v === 'string' && v.trim()) add[key] = v.slice(0, METADATA_VALUE_MAX);
  }
  if (!Object.keys(add).length) return existingHeaderValue;
  let base = {};
  try {
    const parsed = JSON.parse(existingHeaderValue);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed;
  } catch { /* expected: empty or invalid header value starts a fresh metadata object */ }
  const out = { ...base };
  for (const [k, v] of Object.entries(add)) if (!(k in out)) out[k] = v;
  return JSON.stringify(out);
}

// {} or { 'x-portkey-metadata': json } so a caller can spread it into headers.
function portkeyUsageMetadataHeader(customHeaders, usageContext) {
  const value = portkeyMetadataWithUsage((customHeaders || {})['x-portkey-metadata'], usageContext);
  return value === undefined || value === null || value === '' ? {} : { 'x-portkey-metadata': value };
}

module.exports = {
  portkeyMetadataWithUsage,
  portkeyUsageMetadataHeader,
  DEFAULT_BASE_URLS,
  defaultPortkeyBaseUrl,
  parseCustomHeaders,
  normalizeHeaderMap,
  isPortkeyBaseUrl,
  isPortkeyHeaders,
  isPortkeyProviderConfig,
  isPortkeyRouteRow,
  effectiveAuthMethod,
  buildPortkeyHeaders,
  portkeyRequestHeaders,
  connectionKind,
  connectionLabel,
  routeLabel,
  normalizePortkeyBaseUrl,
  portkeyHostKey,
  portkeyKeyFingerprint,
  portkeyKeyMasked,
  integrationHeaders,
  decisionsUrl,
  assertBareGatewayHeaders,
  isPortkeyIntegrationRow,
  portkeySlugFromRow,
  portkeyIntegrationRowId,
  portkeyGatewaySuffix,
};
