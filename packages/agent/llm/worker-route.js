'use strict';

// A pure, provider-agnostic primitive
// that turns one `model_providers` row into a "ready to send" worker route
// descriptor — which upstream wire shape(s) it can serve, its normalized
// base URL, its ready-to-send headers (or just a credential flag), and the
// per-effort-level reasoning request fields. Protocol is derived ONLY from
// `type` + the Portkey markers (isPortkeyRouteRow) — never from the
// per-provider-type auth setting field (that is a type-wide setting, not
// per-row routing truth — see packages/agent/llm/portkey.js effectiveAuthMethod)
// and never from a base_url substring test (a Portkey/OpenAI-compatible
// gateway can sit behind any hostname).

const { parseCustomHeaders, isPortkeyRouteRow, portkeyRequestHeaders } = require('./portkey');
const { providerReasoningParams, resolveReasoningControl } = require('@memda/shared/reasoning-control');
const { validateModelDeployments, canonicalJson } = require('@memda/shared/coding-model-deployment');
const crypto = require('node:crypto');

/** @typedef {'anthropic-messages'|'openai-responses'|'openai-chat'} UpstreamApi */

const ANTHROPIC_MESSAGES_API = 'anthropic-messages';
const OPENAI_RESPONSES_API = 'openai-responses';
const OPENAI_CHAT_API = 'openai-chat';

const NATIVE_WIRE_ONLY_TYPES = ['google', 'mlx', 'typesafe'];
const RESPONSES_AND_CHAT_TYPES = ['openai', 'openrouter'];
const REASONING_PROVIDER_TYPES = ['openai', 'deepseek', 'moonshot', 'zai', 'ollama'];
const HOSTED_OPENAI_REASONING_TYPES = ['modal']; // extend only with a recorded probe
const REASONING_LEVELS = ['low', 'medium', 'xhigh', 'off'];

// The vendor URL a keyed direct row of this type uses when base_url is blank -- the same value the
// in-process client of that type falls back to (pinned by test to those modules' DEFAULT_BASE_URL).
const VENDOR_DEFAULT_BASE_URLS = { deepseek: 'https://api.deepseek.com', moonshot: 'https://api.moonshot.ai/v1', zai: 'https://api.z.ai/api/paas/v4/' };

function normalizeRowType(row) {
  return String((row && row.type) || '').trim().toLowerCase();
}

// Trim; strip trailing slashes; keep an existing `/v<N>` version
// segment as-is, else append `/v1`. Empty input normalizes to null.
function normalizeRouteBaseUrl(baseUrl) {
  const trimmed = String(baseUrl || '').trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/\/+$/, '');
  if (!stripped) return null;
  const segments = stripped.split('/');
  const lastSegment = segments[segments.length - 1];
  if (/^v\d+$/i.test(lastSegment)) return stripped;
  return `${stripped}/v1`;
}

// Routability + the upstream wire shape(s) a row can serve. Never
// inspects the per-type auth setting field or tests base_url for a vendor
// substring — only `type` (lowercased/trimmed) decides protocol.
function upstreamApisForRow(row) {
  const type = normalizeRowType(row);

  if (type === 'portkey_gateway') {
    return { routable: false, unroutable_reason: 'gateway_credential_row', upstream_apis: [] };
  }
  if (NATIVE_WIRE_ONLY_TYPES.indexOf(type) !== -1) {
    return { routable: false, unroutable_reason: 'native_wire_only', upstream_apis: [] };
  }

  const rawBaseUrl = (row && (row.base_url || row.baseUrl)) || '';
  if (!String(rawBaseUrl).trim()) {
    // A keyed direct row of a type with a vendor-default URL is routable
    // on the openai-chat wire shape (the same shape it serves with a URL --
    // these three types land in the final everything-else branch below);
    // buildWorkerRoute folds base_url_default into the route base URL.
    const base_url_default = VENDOR_DEFAULT_BASE_URLS[type] || null;
    if (base_url_default) {
      return { routable: true, unroutable_reason: null, upstream_apis: [OPENAI_CHAT_API], base_url_default };
    }
    return { routable: false, unroutable_reason: 'no_base_url', upstream_apis: [] };
  }

  if (type === 'anthropic') {
    return { routable: true, unroutable_reason: null, upstream_apis: [ANTHROPIC_MESSAGES_API] };
  }
  if (RESPONSES_AND_CHAT_TYPES.indexOf(type) !== -1) {
    return { routable: true, unroutable_reason: null, upstream_apis: [OPENAI_RESPONSES_API, OPENAI_CHAT_API] };
  }
  return { routable: true, unroutable_reason: null, upstream_apis: [OPENAI_CHAT_API] };
}

// Ready-to-send headers for a non-Portkey, routable row. `stored` is
// the already-parsed (lowercase-keyed) custom_headers map.
function directHeaders(type, stored, key) {
  if (type === 'anthropic') {
    if (stored['x-api-key'] || stored.authorization) return { ...stored };
    if (/^sk-ant-oat/i.test(key)) {
      const existingBeta = stored['anthropic-beta'] || '';
      const beta = existingBeta
        ? (existingBeta.indexOf('oauth-2025-04-20') !== -1 ? existingBeta : `${existingBeta},oauth-2025-04-20`)
        : 'oauth-2025-04-20';
      return { ...stored, authorization: `Bearer ${key}`, 'anthropic-beta': beta };
    }
    if (key) return { ...stored, 'x-api-key': key };
    return { ...stored };
  }
  if (stored.authorization) return { ...stored };
  if (key) return { ...stored, authorization: `Bearer ${key}` };
  return { ...stored };
}

function hasStoredCredential(stored, key) {
  return Boolean(key) || Boolean(stored['x-portkey-api-key'] || stored.authorization || stored['x-api-key']);
}

// Per-effort-level reasoning request fields. Only meaningful for rows
// that can serve the OpenAI chat/completions wire shape.
// modal (SGLang behind Portkey) takes the OpenAI-standard reasoning_effort, off -> 'none'.
function reasoningParamsForRoute(type, upstreamApis) {
  const out = {};
  const chatCapable = upstreamApis.indexOf(OPENAI_CHAT_API) !== -1;
  for (const level of REASONING_LEVELS) {
    if (!chatCapable) {
      out[level] = {};
      continue;
    }
    if (type === 'openai-compatible' || type.indexOf('openai-compatible-') === 0) {
      out[level] = level === 'off' ? {} : { reasoning_effort: level };
      continue;
    }
    if (HOSTED_OPENAI_REASONING_TYPES.indexOf(type) !== -1) {
      out[level] = { reasoning_effort: level === 'off' ? 'none' : level };
      continue;
    }
    if (REASONING_PROVIDER_TYPES.indexOf(type) !== -1) {
      const params = JSON.parse(JSON.stringify(providerReasoningParams(type, level)));
      // 'off' is not a valid reasoning_effort value — the shared helper just
      // echoes the level for openai/deepseek, so drop the field here rather
      // than send reasoning_effort:'off' (moonshot/zai/ollama's disabled/false
      // shape is a real value and is left untouched).
      const keys = Object.keys(params);
      out[level] = (level === 'off' && keys.length === 1 && keys[0] === 'reasoning_effort') ? {} : params;
      continue;
    }
    out[level] = {};
  }
  return out;
}

// The CLI effort levels a route can carry upstream. A level counts only when its
// request fragment is a non-empty object; 'off' is never offered (Claude --effort has no
// off; Codex 'none' reaches the proxy as the route default,
// packages/ctm/lib/model-proxy/chat-upstream.js).
const CLI_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'xhigh']);

// The ordered subset of CLI_EFFORT_LEVELS whose per-level upstream request
// fragment is a non-null, non-array object with at least one key. Anything else
// (null, a non-object, a string/number fragment, an empty object) is not an
// expressible level and is dropped, so a route that sends nothing upstream
// publishes [].
function routeReasoningLevels(reasoningParams) {
  if (!reasoningParams || typeof reasoningParams !== 'object' || Array.isArray(reasoningParams)) return [];
  return CLI_EFFORT_LEVELS.filter((level) => {
    const fragment = reasoningParams[level];
    return !!fragment && typeof fragment === 'object' && !Array.isArray(fragment) && Object.keys(fragment).length > 0;
  });
}

function routeReasoningLevelsForRow(row) {
  return routeReasoningLevels(reasoningParamsForRoute(normalizeRowType(row), upstreamApisForRow(row).upstream_apis));
}

/** The Claude Code --effort vocabulary (code.claude.com/docs/en/model-config). Frozen; display order. */
const CLAUDE_CLI_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * The CLI effort levels a (route, wire model) pair can carry.
 *  - upstream_apis includes 'anthropic-messages' -> CLAUDE_CLI_EFFORT_LEVELS
 *    filtered to the Claude matrix for `model_id`
 *    (resolveReasoningControl({ providerType: 'anthropic', modelId }).values;
 *    a 'fixed' control, or an unparseable id, yields []).
 *    A passthrough anthropic-messages route relays the Claude CLI's own
 *    `output_config.effort` verbatim, so the CLI vocabulary -- not the
 *    chat-translate fragment map, which is empty for this wire shape -- is
 *    the truth here.
 *  - otherwise -> routeReasoningLevels(reasoningParamsForRoute(type,
 *    upstream_apis)) unchanged: the chat-translate fragment producer
 *    still decides for every other upstream API.
 * Always returns a NEW array; never null; never throws on garbage input.
 * @param {{ type?: string, upstream_apis?: string[], model_id?: string }} [args]
 * @returns {string[]}
 */
function routeModelReasoningLevels(args) {
  // Tolerate a null/undefined/garbage argument container: callers project rows
  // from the brain and a malformed row must read as "no levels", never throw.
  const { type = '', upstream_apis = [], model_id = '' } = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
  const apis = Array.isArray(upstream_apis) ? upstream_apis : [];
  if (apis.indexOf(ANTHROPIC_MESSAGES_API) !== -1) {
    const control = resolveReasoningControl({ providerType: 'anthropic', modelId: model_id });
    const allowed = new Set((Array.isArray(control?.values) ? control.values : []).map((option) => option?.value));
    return CLAUDE_CLI_EFFORT_LEVELS.filter((level) => allowed.has(level));
  }
  return routeReasoningLevels(reasoningParamsForRoute(String(type || '').toLowerCase(), apis));
}

/** Row convenience, mirrors routeReasoningLevelsForRow. */
function routeModelReasoningLevelsForRow(row, modelId) {
  const { upstream_apis } = upstreamApisForRow(row);
  return routeModelReasoningLevels({ type: normalizeRowType(row), upstream_apis, model_id: modelId });
}

function publicWorkerCapability(row) {
  const capabilities = row.capabilities || JSON.parse(row.capabilities_json || '{}');
  const expired = row.state === 'unknown';
  return {
    model_id: row.model_id,
    harness: row.harness,
    state: row.state,
    revision: row.revision,
    expires_at: row.expires_at,
    generation_protocol: expired ? null : (row.generation_protocol ?? capabilities.generation_protocol ?? null),
    count_tokens_mode: expired ? null : (row.count_tokens_mode ?? capabilities.count_tokens_mode ?? null),
    max_output_tokens: expired ? null : (row.max_output_tokens ?? capabilities.max_output_tokens ?? null),
    reasoning_field: expired ? null : (row.reasoning_field ?? capabilities.reasoning_field ?? null),
    reasoning_replay: expired ? null : (row.reasoning_replay ?? capabilities.reasoning_replay ?? null),
    count_tokenizer: expired ? null : (row.count_tokenizer ?? capabilities.count_tokenizer ?? null),
    effort_params: expired ? null : (row.effort_params ?? capabilities.effort_params ?? null),
    default_effort: expired ? null : (row.default_effort ?? capabilities.default_effort ?? null),
  };
}

function routeDeploymentConfigRevision({ row, capabilityRows = [] } = {}) {
  const route = row || {};
  const type = normalizeRowType(route);
  const classified = upstreamApisForRow(route);
  const baseUrl = normalizeRouteBaseUrl((route.base_url || route.baseUrl) || classified.base_url_default || '');
  let endpoint = null;
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      endpoint = { protocol: parsed.protocol, hostname: parsed.hostname, port: parsed.port, pathname: parsed.pathname };
    } catch { endpoint = { invalidEndpoint: true }; }
  }
  const capabilities = capabilityRows.map((capability) => {
    const item = publicWorkerCapability(capability);
    return {
      model_id: item.model_id, harness: item.harness, state: item.state,
      revision: item.revision, expires_at: item.expires_at,
      generation_protocol: item.generation_protocol, count_tokens_mode: item.count_tokens_mode,
      max_output_tokens: item.max_output_tokens, reasoning_field: item.reasoning_field,
      reasoning_replay: item.reasoning_replay, effort_params: item.effort_params,
      default_effort: item.default_effort,
    };
  });
  const policy = {
    providerId: String(route.id || ''), type, endpoint,
    upstream_apis: classified.upstream_apis,
    reasoning_field: route.reasoning_field || null,
    reasoning_effort_default: route.reasoning_effort_default || null,
    reasoning_params: reasoningParamsForRoute(type, classified.upstream_apis),
    max_output_tokens: Number.isSafeInteger(route.max_output_tokens) ? route.max_output_tokens : null,
    capabilities,
  };
  return crypto.createHash('sha256').update(canonicalJson(policy)).digest('hex');
}

/**
 * Build a worker route descriptor from one `model_providers` row.
 *
 * @param {object} row
 * @param {{includeSecrets?: boolean}} [opts]
 */
function buildWorkerRoute(row, opts = { includeSecrets: true }) {
  const includeSecrets = opts ? opts.includeSecrets !== false : true;
  const type = normalizeRowType(row);
  const portkey = isPortkeyRouteRow(row || {});
  const { routable, unroutable_reason, upstream_apis, base_url_default } = upstreamApisForRow(row);
  // A blank base_url falls back to the vendor default for the three
  // keyed direct types, then normalizes the same way as a stored URL.
  const base_url = normalizeRouteBaseUrl((row && (row.base_url || row.baseUrl)) || base_url_default || '');
  const stored = parseCustomHeaders((row && (row.custom_headers || row.customHeaders)) || null);
  const key = (row && (row.api_key_encrypted || row.api_key)) || '';

  // The per-level fragment map is computed once and published both raw
  // (reasoning_params, unchanged) and projected to the CLI-expressible subset
  // (reasoning_levels) the coding agents' model catalogs read.
  const reasoning_params = reasoningParamsForRoute(type, upstream_apis);

  const result = {
    id: String(row && row.id),
    type,
    routable,
    unroutable_reason,
    upstream_apis,
    base_url,
    ca_cert_pem: (row && row.ca_cert_pem) || null,
    max_output_tokens: row && Number.isFinite(row.max_output_tokens) ? row.max_output_tokens : null,
    reasoning_field: (row && row.reasoning_field) || null,
    reasoning_effort_default: (row && row.reasoning_effort_default) || null,
    reasoning_params,
    reasoning_levels: routeReasoningLevels(reasoning_params),
    worker_capabilities: (opts && Array.isArray(opts.capabilityRows) ? opts.capabilityRows : [])
      .filter((capability) => capability && typeof capability.model_id === 'string'
        && ['claude-code', 'codex-cli'].includes(capability.harness)
        && (capability.provider_id === undefined || String(capability.provider_id) === String(row && row.id)))
    .map(publicWorkerCapability),
    execution_profiles: (opts && opts.profileFacts && opts.profileFacts.execution_profiles) || {},
    max_output_tokens_facts: (opts && opts.profileFacts && opts.profileFacts.max_output_tokens_facts) || {},
    pricing: (opts && opts.profileFacts && opts.profileFacts.pricing) || {},
  };

  const profileFacts = opts && opts.profileFacts;
  if (profileFacts && Array.isArray(profileFacts.model_deployments)) {
    result.model_deployments = validateModelDeployments(profileFacts.model_deployments, { providerId: String(row && row.id), routeId: String(row && row.id) });
    result.metadata_revision = profileFacts.metadata_revision;
    result.metadata_status = 'available';
  } else if (profileFacts && profileFacts.metadata_status === 'unavailable') {
    result.model_deployments = null;
    result.metadata_revision = null;
    result.metadata_status = 'unavailable';
  }

  if (includeSecrets) {
    if (!routable) {
      result.headers = {};
    } else if (portkey) {
      result.headers = portkeyRequestHeaders(row || {});
    } else {
      result.headers = directHeaders(type, stored, key);
    }
  } else {
    result.has_credential = hasStoredCredential(stored, key);
  }

  return result;
}

// `apis` from upstreamApisForRow/buildWorkerRoute → which coding agents this
// route can serve. Order is always ['claude', 'codex'].
function servableAgents(upstreamApis) {
  const apis = upstreamApis || [];
  const agents = [];
  if (apis.indexOf(ANTHROPIC_MESSAGES_API) !== -1 || apis.indexOf(OPENAI_CHAT_API) !== -1) agents.push('claude');
  if (apis.indexOf(OPENAI_RESPONSES_API) !== -1 || apis.indexOf(OPENAI_CHAT_API) !== -1) agents.push('codex');
  return agents;
}

module.exports = {
  buildWorkerRoute,
  routeDeploymentConfigRevision,
  normalizeRouteBaseUrl,
  upstreamApisForRow,
  servableAgents,
  VENDOR_DEFAULT_BASE_URLS,
  CLI_EFFORT_LEVELS,
  reasoningParamsForRoute,
  routeReasoningLevels,
  routeReasoningLevelsForRow,
  CLAUDE_CLI_EFFORT_LEVELS,
  routeModelReasoningLevels,
  routeModelReasoningLevelsForRow,
};
