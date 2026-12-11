'use strict';

// Registry/provider row -> createClient() runtime config. Lifted out of
// chat.js so llm/model-identity.js's pinned verify call builds its client
// through the same row join without requiring chat.js (which would close a
// require cycle). chat.js re-exports both names unchanged.
const { effectiveAuthMethod, portkeyRequestHeaders } = require('./portkey');
// An oauth_proxy row's client authenticates to CTM's legacy OAuth relay with the
// per-spawn client secret, read per request (llm/oauth-proxy-client-secret.js).
const { oauthProxyClientConfig } = require('./oauth-proxy-client-secret');

// (A): the row -> RUNTIME provider type — the same remap every other row->client site
// applies (`llm/client/parts/01-functions.js` _resolveProviderRowCandidate,
// `llm/routing-policy/parts/01-functions.js` providerRuntimeType, `chat.js` _providerRuntimeType).
// Kept local on purpose: importing `./routing-policy` from this leaf module closes a require cycle
// (measured with tools/test-reach-lint.js: largestCycle 58 -> 59, over its 58 ceiling) and the
// dependency ratchet forbids a cycle (baseline cycles: 0). `auth_method` is per-row truth about
// where a row actually routes, so a claude_cli/codex_cli row must resolve to the CLI runtime, not
// an SDK client it holds no credential for.
function _normalizeProviderType(value) {
  return String(value || '').trim().toLowerCase().replace(/_/g, '-');
}

function _providerRuntimeType(row = {}) {
  const type = _normalizeProviderType(row.type || row.provider_type);
  const authMethod = effectiveAuthMethod(row);
  if (type === 'anthropic' && authMethod === 'claude_cli') return 'claude-cli';
  if (type === 'openai' && authMethod === 'codex_cli') return 'codex-cli';
  return type;
}

// (B): the row auth methods a row-scoped write may set, per provider TYPE. The CLI/OAuth
// methods are type-specific (mirrors packages/ctm/lib/setup-provider-config.js
// SETUP_KEYLESS_AUTH_METHODS and packages/agent/skills/skill-planner.js's keyless sets); every other type
// carries only api_key.
const ROW_API_KEY_ONLY = Object.freeze(['api_key']);
const ROW_AUTH_METHODS_BY_TYPE = Object.freeze({
  anthropic: Object.freeze(['api_key', 'claude_cli', 'oauth_proxy']),
  openai: Object.freeze(['api_key', 'codex_cli']),
});

// Validate a row-scoped `authMethod` write. `undefined`/`null` means "leave the row's stored
// auth_method unchanged" and returns null; any other value must be allowed for the type or this
// throws, so the HTTP route can answer 400 instead of writing a method the runtime cannot use.
function assertProviderRowAuthMethod(type, method) {
  if (method === undefined || method === null) return null;
  const text = String(method);
  const allowed = ROW_AUTH_METHODS_BY_TYPE[_normalizeProviderType(type)] || ROW_API_KEY_ONLY;
  if (!allowed.includes(text)) {
    throw new Error(`Invalid authMethod: ${text} for provider type ${type}. Must be one of: ${allowed.join(', ')}`);
  }
  return text;
}

function _providerConfigFromRegistryRow(row) {
  const config = {};
  if (!row) return config;
  const type = String(row.type || row.provider_type || '').toLowerCase();
  if (row.api_key_encrypted) config.apiKey = row.api_key_encrypted;
  if (row.base_url) config.baseUrl = row.base_url;
  // The private-authority root the row was saved with (llm/ca-trust-fetch.js).
  if (row.ca_cert_pem) config.caCertPem = row.ca_cert_pem;
  if (!config.apiKey) {
    if (type === 'anthropic') config.apiKey = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || undefined;
    if (type === 'openai') config.apiKey = process.env.OPENAI_API_KEY || undefined;
    if (type === 'google') config.apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || undefined;
    if (type === 'deepseek') config.apiKey = process.env.DEEPSEEK_API_KEY || undefined;
    if (type === 'moonshot') config.apiKey = process.env.MOONSHOT_API_KEY || undefined;
    if (type === 'zai') config.apiKey = process.env.ZAI_API_KEY || undefined;
    if (type === 'typesafe') config.apiKey = process.env.TYPESAFE_API_KEY || undefined;
  }
  if (!config.baseUrl) {
    if (type === 'anthropic' && process.env.ANTHROPIC_BASE_URL) config.baseUrl = process.env.ANTHROPIC_BASE_URL;
    if (type === 'openai' && process.env.OPENAI_BASE_URL) config.baseUrl = process.env.OPENAI_BASE_URL;
    if (type === 'deepseek' && process.env.DEEPSEEK_BASE_URL) config.baseUrl = process.env.DEEPSEEK_BASE_URL;
    if (type === 'moonshot' && process.env.MOONSHOT_BASE_URL) config.baseUrl = process.env.MOONSHOT_BASE_URL;
    if (type === 'zai' && process.env.ZAI_BASE_URL) config.baseUrl = process.env.ZAI_BASE_URL;
    if (type === 'typesafe') config.baseUrl = process.env.TYPESAFE_BASE_URL || 'https://api.typesafe.ai';
  }
  // The runtime re-adds `x-portkey-api-key` from the row's own key for a
  // Portkey route row (stored headers are bare — llm/portkey.js
  // portkeyRequestHeaders).
  const customHeaders = portkeyRequestHeaders(row);
  if (Object.keys(customHeaders).length > 0) config.customHeaders = customHeaders;
  return config;
}

function _providerRuntimeConfig(row = {}) {
  // (A): a CLI row's client reads its own config from the installed CLI
  // (llm/claude-cli.js, llm/codex-cli.js); a registry-shaped apiKey/baseUrl is meaningless to it
  // and was the second half of the pinned-row failure loop (model-roles.js _clientFromRow built an
  // Anthropic SDK client for a claude_cli row, the call failed, and the fallback chain silently
  // answered). Hand CLI runtimes the empty CLI config instead.
  const runtimeType = _providerRuntimeType(row);
  if (runtimeType === 'claude-cli' || runtimeType === 'codex-cli') return {};
  const type = row.type || row.provider_type;
  if (type === 'anthropic' && effectiveAuthMethod(row) === 'oauth_proxy') {
    return oauthProxyClientConfig({ port: process.env.OAUTH_PROXY_PORT || '3459' });
  }
  return _providerConfigFromRegistryRow(row);
}

module.exports = { _providerConfigFromRegistryRow, _providerRuntimeConfig, _providerRuntimeType, assertProviderRowAuthMethod };
