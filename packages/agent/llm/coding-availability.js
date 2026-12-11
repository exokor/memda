'use strict';

const { checkPermanentFailure, deriveConfigFingerprint } = require('./negative-cache');
const { portkeyRequestHeaders } = require('./portkey');
const { isDecideOnlyModel } = require('./decide-only');
// The oauth_proxy availability probe is a legacy relay caller too, so it authenticates
// with the per-spawn client secret read per request (llm/oauth-proxy-client-secret.js).
const { oauthProxyClientConfig } = require('./oauth-proxy-client-secret');

const NON_CODING_MODEL_RE = /(?:^|[-_:])(sora|image|audio|realtime|transcribe|transcription|speech|tts|whisper|embedding|embed|moderation|similarity|search|rerank|babbage|davinci|canary)(?:$|[-_:])/i;
const NON_CODING_NAME_RE = /\b(sora|image|audio|realtime|transcription|speech|tts|whisper|embedding|moderation|similarity|search|rerank)\b/i;
const CLI_AUTH_METHODS = new Set(['claude_cli', 'codex_cli']);
const KNOWN_CHAT_PROVIDER_TYPES = new Set(['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'zai', 'ollama', 'lmstudio', 'mlx']);

function parseJsonMaybe(value, fallback = undefined) {
  if (!value) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function parseAnthropicEnvHeaders() {
  const raw = process.env.ANTHROPIC_CUSTOM_HEADERS_B64
    ? Buffer.from(process.env.ANTHROPIC_CUSTOM_HEADERS_B64, 'base64').toString()
    : (process.env.ANTHROPIC_CUSTOM_HEADERS || '');
  const headers = {};
  for (const line of raw.split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return headers;
}

function normalizeCapabilities(capabilities, providerType = '') {
  const out = new Set();
  if (Array.isArray(capabilities)) {
    for (const cap of capabilities) if (cap) out.add(String(cap).toLowerCase());
  } else if (capabilities && typeof capabilities === 'object') {
    for (const [key, value] of Object.entries(capabilities)) {
      if (value) out.add(String(key).toLowerCase());
    }
  } else if (typeof capabilities === 'string') {
    const parsed = parseJsonMaybe(capabilities, null);
    if (parsed && parsed !== capabilities) {
      for (const cap of normalizeCapabilities(parsed, providerType)) out.add(cap);
    } else {
      for (const cap of capabilities.split(/[,\s]+/)) if (cap) out.add(cap.toLowerCase());
    }
  }
  if (KNOWN_CHAT_PROVIDER_TYPES.has(String(providerType || '').toLowerCase())) out.add('chat');
  if (out.has('tool') || out.has('tool_calls') || out.has('tool-use') || out.has('tool_use')) out.add('tools');
  return Array.from(out).sort();
}

function isNonCodingModel(model = {}) {
  const id = String(model.id || model.model_id || model.modelId || '').toLowerCase();
  const name = String(model.name || model.display_name || model.displayName || '').toLowerCase();
  if (!id && !name) return true;
  if (/^(dall[-_]?e|gpt-image|gpt-audio|gpt-realtime|text-embedding|omni-moderation|computer-use)/i.test(id)) return true;
  if (NON_CODING_MODEL_RE.test(id)) return true;
  if (NON_CODING_NAME_RE.test(name)) return true;
  return false;
}

function isProviderModelFamily(model = {}, providerType = '') {
  const type = String(providerType || '').toLowerCase();
  const id = String(model.id || model.model_id || model.modelId || '').toLowerCase();
  if (!id) return false;
  if (type === 'anthropic') return id.startsWith('claude-');
  if (type === 'openai') return /^(gpt-|o[0-9]|codex|chatgpt-)/.test(id);
  if (type === 'google') return id.startsWith('gemini-');
  if (type === 'deepseek') return id.startsWith('deepseek-');
  if (type === 'moonshot') return id.startsWith('kimi-') || id.startsWith('moonshot-');
  if (type === 'zai') return id.startsWith('glm-');
  return true;
}

function codingCapabilityReason(model = {}, providerType = '') {
  if (isNonCodingModel(model)) return { ok: false, reason: 'non-coding model family' };
  if (!isProviderModelFamily(model, providerType)) return { ok: false, reason: 'not a known chat model family' };
  const capabilities = normalizeCapabilities(model.capabilities, providerType);
  if (isDecideOnlyModel({ providerType, modelId: model.id || model.model_id })) return { ok: false, reason: 'decide-only model' };
  if (!capabilities.includes('chat')) return { ok: false, reason: 'missing chat capability' };
  if (!capabilities.includes('tools')) return { ok: false, reason: 'missing tool-call capability' };
  return { ok: true, reason: 'chat+tools' };
}

function isCodingCapableModel(model, providerType) {
  return codingCapabilityReason(model, providerType).ok;
}

// Look up the negative cache (negative-cache.js) for a permanent,
// config-caused block on this provider/model. This is deliberately isolated
// from `codingCapabilityReason` above: that function answers "is this
// structurally a chat+tools model", which never changes for a given model id,
// while this answers "did THIS account's config permanently reject it" — a
// fact that lives in the brain KV, not in the model shape. Any failure here
// (brain KV unavailable, unset, or mid-init) degrades to "not blocked": the
// catalog must never throw or hang because the negative cache couldn't be
// read, it just falls back to showing the model as available, as it does today.
function negativeCacheBlockFor(providerType, modelId, opts) {
  if (!modelId) return { blocked: false };
  try {
    const fingerprint = deriveConfigFingerprint(providerType, modelId, opts);
    return checkPermanentFailure(providerType, modelId, fingerprint, opts);
  } catch {
    return { blocked: false };
  }
}

// Human-actionable text for a blocked model: prefer the recorded failure
// message (already the full remediation body composed by provider-error.js,
// e.g. "...Enable it in Console > Settings > Workspaces > Privacy controls,
// or pick a different model in Setup."), then the signature's short action
// label, then a generic fallback so the field is never empty.
function negativeCacheReasonText(block) {
  if (block && block.message) return block.message;
  if (block && block.remediation && block.remediation.label) return block.remediation.label;
  return 'This model is permanently blocked for this account configuration.';
}

// Combines the structural chat+tools check with the negative cache. A model
// that fails the structural check is returned unchanged (negative cache never
// makes a non-coding model "more" non-coding). A structurally-fine model that
// the negative cache has permanently blocked comes back not-ok with a
// human-actionable reason instead of the generic 'chat+tools' reason.
function codingCapabilityReasonWithNegativeCache(model = {}, providerType = '', opts) {
  const base = codingCapabilityReason(model, providerType);
  if (!base.ok) return base;
  const modelId = model.id || model.model_id || model.modelId;
  const block = negativeCacheBlockFor(providerType, modelId, opts);
  if (!block.blocked) return base;
  return {
    ok: false,
    reason: negativeCacheReasonText(block),
    blocked: true,
    remediation: block.remediation || null,
  };
}

function providerRuntimeForAvailability(provider = {}) {
  const type = String(provider.type || '').toLowerCase();
  const authMethod = String(provider.auth_method || 'api_key').toLowerCase();
  if (CLI_AUTH_METHODS.has(authMethod)) {
    return {
      skip: true,
      source: 'subscription-cli',
      status: 'unsupported_auth_method',
      error: 'CLI-backed auth does not expose provider tool-call model availability for Memda coding.',
    };
  }

  const config = {};
  if (provider.api_key_encrypted) config.apiKey = provider.api_key_encrypted;
  if (provider.base_url) config.baseUrl = provider.base_url;
  // A private-authority endpoint must be probed with its own root.
  if (provider.ca_cert_pem) config.caCertPem = provider.ca_cert_pem;
  // A Portkey integration row's stored headers are bare — the runtime is
  // the single writer of `x-portkey-api-key` (llm/portkey.js
  // portkeyRequestHeaders), otherwise this availability probe authenticates
  // with `x-api-key` against the gateway and reports the row unusable.
  const customHeaders = portkeyRequestHeaders(provider);
  if (customHeaders && Object.keys(customHeaders).length > 0) config.customHeaders = customHeaders;

  if (type === 'anthropic' && authMethod === 'oauth_proxy') {
    Object.assign(config, oauthProxyClientConfig({
      port: process.env.OAUTH_PROXY_PORT || '3459', apiKey: config.apiKey, baseUrl: config.baseUrl,
    }));
  } else if (type === 'anthropic' && require('@memda/shared/plugin-host').getAuthMethod(authMethod)?.usesDetectedEnv) {
    // Plugin auth method backed by detected gateway credentials injected into the env at boot.
    config.apiKey = process.env.ANTHROPIC_API_KEY || config.apiKey;
    config.authToken = process.env.ANTHROPIC_AUTH_TOKEN || undefined;
    config.baseUrl = config.baseUrl || process.env.ANTHROPIC_BASE_URL;
    config.customHeaders = config.customHeaders || parseAnthropicEnvHeaders();
  } else if (type === 'google' && authMethod === 'gemini_cli') {
    config.authMode = 'oauth';
    config.refreshToken = process.env.GOOGLE_REFRESH_TOKEN || undefined;
  }

  return { type, config, source: 'live', status: 'pending' };
}

function normalizeCodingModel(model, provider, generatedAt, negativeCacheOpts) {
  const capabilities = normalizeCapabilities(model.capabilities, provider.type);
  const reason = codingCapabilityReasonWithNegativeCache(model, provider.type, negativeCacheOpts);
  const modelId = model.id || model.model_id || model.modelId;
  return {
    id: `${provider.id}:${modelId}`,
    provider_id: provider.id,
    provider_type: provider.type,
    provider_name: provider.name || provider.type,
    model_id: modelId,
    display_name: model.name || model.display_name || model.displayName || modelId,
    capabilities,
    max_context_tokens: model.maxContextTokens || model.max_context_tokens || null,
    max_output_tokens: model.maxOutputTokens || model.max_output_tokens || null,
    size: model.size || null,
    enabled: 1,
    available: true,
    coding_capable: reason.ok,
    coding_reason: reason.reason,
    source: 'live',
    last_seen_at: generatedAt,
  };
}

async function listCodingModelAvailability({
  providers = [],
  getProviderWithKey,
  createClient,
  now = () => new Date(),
  // Test-only override for the negative-cache brain lookup (see
  // negative-cache.js's `{ brain, clock }` opts) — production callers never
  // set this and get the real brain singleton via the module default.
  negativeCacheOpts,
} = {}) {
  if (typeof createClient !== 'function') throw new Error('createClient is required');
  const generatedAt = now().toISOString();
  const models = [];
  const providerResults = [];

  for (const provider of providers) {
    if (!provider || provider.enabled === 0 || provider.enabled === false) continue;
    const full = typeof getProviderWithKey === 'function'
      ? (getProviderWithKey(provider.id) || provider)
      : provider;
    const base = {
      id: provider.id,
      name: provider.name || provider.type,
      type: provider.type,
      auth_method: full.auth_method || provider.auth_method || 'api_key',
      source: 'live',
      status: 'pending',
      models_count: 0,
      coding_count: 0,
      error: null,
    };

    const runtime = providerRuntimeForAvailability({ ...provider, ...full });
    if (runtime.skip) {
      providerResults.push({
        ...base,
        source: runtime.source,
        status: runtime.status,
        error: runtime.error,
      });
      continue;
    }

    try {
      const client = createClient(runtime.type, runtime.config);
      if (!client || typeof client.listModels !== 'function') {
        providerResults.push({ ...base, status: 'unsupported', error: 'Provider does not expose listModels()' });
        continue;
      }
      if (typeof client.isAvailable === 'function') {
        const available = await client.isAvailable();
        if (!available) {
          providerResults.push({ ...base, status: 'unavailable', error: 'Provider is not reachable' });
          continue;
        }
      }
      const listed = await client.listModels({ exact: true, liveOnly: true });
      const all = Array.isArray(listed) ? listed : [];
      const coding = all
        .filter((model) => isCodingCapableModel(model, provider.type))
        .map((model) => normalizeCodingModel(model, provider, generatedAt, negativeCacheOpts));
      models.push(...coding);
      providerResults.push({
        ...base,
        status: coding.length > 0 ? 'available' : (all.length > 0 ? 'no_coding_models' : 'empty'),
        models_count: all.length,
        coding_count: coding.length,
      });
    } catch (err) {
      providerResults.push({
        ...base,
        status: 'error',
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  models.sort((a, b) => {
    const providerCmp = (a.provider_name || '').localeCompare(b.provider_name || '');
    if (providerCmp) return providerCmp;
    return (a.display_name || '').localeCompare(b.display_name || '', undefined, { numeric: true });
  });

  return {
    source: 'live',
    generated_at: generatedAt,
    models,
    providers: providerResults,
  };
}

module.exports = {
  normalizeCapabilities,
  isNonCodingModel,
  codingCapabilityReason,
  codingCapabilityReasonWithNegativeCache,
  isCodingCapableModel,
  normalizeCodingModel,
  providerRuntimeForAvailability,
  listCodingModelAvailability,
};
