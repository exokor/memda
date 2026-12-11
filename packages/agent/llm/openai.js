'use strict';

const { toOpenAI, messagesToOpenAI, responseFromOpenAI, responseFormatToOpenAI } = require('./tool-adapter');
const { filterToSupportedModels, supportedModelsForProvider } = require('./supported-models');
const { isPortkeyProviderConfig, portkeyUsageMetadataHeader } = require('./portkey');
const { getUsageContext } = require('./usage-accounting');
const { applyPromptCache, flattenSystemPrompt } = require('./cache-policy');
const { providerReasoningParams } = require('./reasoning-control');
const { guardProviderFactory } = require('./message-guard');

// CTM only exposes the OpenAI models it actually routes/evaluates. The
// provider /v1/models endpoint includes legacy, audio, realtime, search, and
// product-internal aliases that are not valid Memda chat/coding choices.
const FALLBACK_MODELS = supportedModelsForProvider('openai');

// gpt-5.4+ and gpt-6+ (any suffix) reject reasoning_effort on a tool
// turn. NOT gpt-5, gpt-5.1..5.3, o-series. Value fixed by the live probe.
const OPENAI_TOOL_TURN_EFFORT = 'none';
const TOOL_TURN_REJECTS_REASONING_RE = /^gpt-(?:5\.(?:[4-9]|\d{2,})|[6-9]|\d{2,})(?:[-.@]|$)/i;
function chatCompletionsToolsRejectReasoning(model) {
  return TOOL_TURN_REJECTS_REASONING_RE.test(String(model || '').toLowerCase());
}
// Narrowed to require "function tools" in the same sentence — the bare
// "reasoning_effort ... not supported" pattern is broad enough to swallow
// unrelated 400s (e.g. an org-level reasoning_effort policy rejection with no
// tools involved at all).
const TOOL_TURN_REASONING_400_RE = /function tools[^.]*reasoning_effort[^.]*not supported|reasoning_effort[^.]*not supported[^.]*function tools/i;
// Model -> true once a 400 has taught us this model rejects
// reasoning_effort on a tool turn — learned once per model per process.
const _toolTurnReasoningRejected = new Map();
const _warnedToolTurnDegrade = new Set();
function warnToolTurnDegrade(model, reason, value) {
  const key = `${model}::${reason}`;
  if (_warnedToolTurnDegrade.has(key)) return;
  _warnedToolTurnDegrade.add(key);
  console.warn(`[openai] tool turn on ${model}: reasoning_effort degraded to ${value} (${reason})`);
}

function isPlaceholderApiKey(key) {
  return !key || /^(test|test-key|dummy|fake|example)(-|$)/i.test(key) || /^sk-test/i.test(key);
}

function isDefaultOpenAIBaseUrl(baseUrl) {
  if (!baseUrl) return true;
  return /^https:\/\/api\.openai\.com(?:\/v1)?\/?$/i.test(String(baseUrl).trim());
}

/**
 * Create an OpenAI-compatible LLM provider.
 * @param {{ apiKey: string, baseUrl?: string, customHeaders?: object, caCertPem?: string }} config
 */
function createOpenAIProvider(config = {}) {
  const { apiKey, baseUrl, customHeaders, allowUnknownModels, caCertPem, _fetch } = config;
  const allowRawModelList = Boolean(allowUnknownModels || (baseUrl && !isDefaultOpenAIBaseUrl(baseUrl)) || isPortkeyProviderConfig({ baseUrl, customHeaders }));
  // A CA is only ever honored for an https:// base URL — the row can
  // carry one for a plaintext local endpoint too (e.g. a stale Add-dialog
  // save), but it must be silently ignored there rather than applied.
  const trustedCaCertPem = (typeof caCertPem === 'string' && caCertPem.trim() && /^https:/i.test(String(baseUrl || '')))
    ? caCertPem
    : null;

  let _client;
  function client() {
    if (!_client) {
      // Lazy-load to avoid import cost when provider isn't used
      const OpenAI = require('openai');
      _client = new OpenAI({
        apiKey,
        ...(baseUrl ? { baseURL: baseUrl } : {}),
        ...(customHeaders && typeof customHeaders === 'object' && Object.keys(customHeaders).length > 0
          ? { defaultHeaders: customHeaders }
          : {}),
        // The provider HTTP shim.
        // It carries the row's CA AND the connect-phase bound
        // (MEMDA_PROVIDER_CONNECT_TIMEOUT_MS), so a route whose TCP connect never
        // completes rejects fast with UND_ERR_CONNECT_TIMEOUT instead of hanging
        // until the caller's own abort. Passed to THIS client only — no global
        // dispatcher is installed, so other fetches are untouched.
        // `_fetch` is the test-injection seam — the same convention the Anthropic
        // provider honours (llm/anthropic/parts/02-create-anthropic.js). Production
        // callers never set it, so the shim above stays the default transport.
        fetch: typeof _fetch === 'function'
          ? _fetch
          : require('./ca-trust-fetch').createProviderFetch({ caCertPem: trustedCaCertPem }),
        // Retries belong to our own resilient layer, not to the SDK's.
        // The SDK's default (maxRetries: 2) would re-dial a dead route three
        // times — measured: 3 fetch calls, ~1.27s of SDK backoff — so the first
        // rejection the completion path (and the health circuit) could see would
        // land at ~4.5s, i.e. AFTER the caller's own ~3.5s abort, which would
        // mask it as an AbortError and count nothing (the exact failure this change
        // removes). The Anthropic path already runs with maxRetries: 0
        // (llm/anthropic/parts/02-create-anthropic.js:151/169), so this also
        // makes the two provider kinds agree on where retries happen.
        maxRetries: 0,
      });
    }
    return _client;
  }

  return {
    type: 'openai',

    /**
     * Send a chat completion request.
     * @param {{ model: string, messages: Array, tools?: Array, system?: string|object|Array, maxTokens?: number, temperature?: number, signal?: AbortSignal }} opts
     */
    async chat({ model, messages, tools, system, maxTokens, temperature, signal, promptCache, sessionId, reasoningEffort, onResponseHeaders, responseFormat } = {}) {
      const t0 = Date.now();

      // Build messages array — prepend system as first message
      const converted = messagesToOpenAI(messages || []);
      if (system) {
        const systemText = flattenSystemPrompt(system);
        converted.unshift({ role: 'system', content: systemText });
      }

      let params = {
        model,
        messages: converted,
      };

      if (tools && tools.length > 0) {
        params.tools = toOpenAI(tools);
      }
      if (maxTokens != null) {
        params.max_completion_tokens = maxTokens;
      }
      if (temperature != null) {
        params.temperature = temperature;
      }
      // Identity verify: opt-in JSON mode or a JSON schema; only callers that ask pay for it.
      const responseFormatParam = responseFormatToOpenAI(responseFormat);
      if (responseFormatParam) params.response_format = responseFormatParam;
      // A tool turn on a gpt-5.4+ (or process-learned) model degrades
      // reasoning_effort to OPENAI_TOOL_TURN_EFFORT before send — the model
      // rejects tools + any other effort, including an omitted one.
      const hasTools = Array.isArray(params.tools) && params.tools.length > 0;
      // Key the memo/warn-dedup on the lowercased model so a casing
      // variant of an already-learned model (e.g. 'GPT-9x-Quantum' vs
      // 'gpt-9x-quantum') hits the same memo entry.
      const modelKey = String(model || '').toLowerCase();
      let effortToSend = (reasoningEffort == null || reasoningEffort === '') ? null : reasoningEffort;
      let reasoningDegraded = null;
      if (hasTools && (chatCompletionsToolsRejectReasoning(model) || _toolTurnReasoningRejected.has(modelKey))) {
        reasoningDegraded = (reasoningEffort == null || reasoningEffort === '') ? 'tool-turn-default' : 'tool-turn-family';
        effortToSend = OPENAI_TOOL_TURN_EFFORT;
        warnToolTurnDegrade(modelKey, reasoningDegraded, effortToSend);
      }
      Object.assign(params, providerReasoningParams('openai', effortToSend));
      if (promptCache) {
        params = applyPromptCache(params, 'openai', sessionId || model || 'memda-coding');
      }

      // Executor attribution: a route-group caller passes
      // onResponseHeaders to read the Portkey attribution headers
      // (x-portkey-last-used-option-index etc.) off the raw HTTP response —
      // withResponse() is the only way the OpenAI SDK exposes them without
      // changing this adapter's return shape.
      const portkeyOpts = () => {
        const h = isPortkeyProviderConfig({ baseUrl, customHeaders }) ? portkeyUsageMetadataHeader(customHeaders, getUsageContext()) : {};
        return Object.keys(h).length ? { headers: h } : {};
      };
      const send = () => {
        if (typeof onResponseHeaders === 'function') {
          return client().chat.completions
            .create(params, { ...(signal ? { signal } : {}), ...portkeyOpts() })
            .withResponse()
            .then(({ data, response }) => {
              onResponseHeaders(response.headers);
              return data;
            });
        }
        return client().chat.completions.create(params, {
          ...(signal ? { signal } : {}), ...portkeyOpts(),
        });
      };

      // One reactive retry, memoised — only when tools were present,
      // the request did not already send OPENAI_TOOL_TURN_EFFORT, and the
      // SDK's 400 names reasoning_effort as the rejected param. A second
      // failure (the retry itself) rethrows unchanged.
      let raw;
      try {
        raw = await send();
      } catch (err) {
        const retryable = hasTools && err && err.status === 400
          && params.reasoning_effort !== OPENAI_TOOL_TURN_EFFORT
          && ((err.error && err.error.param === 'reasoning_effort') || TOOL_TURN_REASONING_400_RE.test(err.message || ''));
        if (!retryable) throw err;
        params.reasoning_effort = OPENAI_TOOL_TURN_EFFORT;
        effortToSend = OPENAI_TOOL_TURN_EFFORT;
        reasoningDegraded = 'tool-turn-retry';
        _toolTurnReasoningRejected.set(modelKey, true);
        warnToolTurnDegrade(modelKey, reasoningDegraded, effortToSend);
        raw = await send();
      }

      const latencyMs = Date.now() - t0;
      const normalized = responseFromOpenAI(raw);

      // Map OpenAI finish_reason to our standard stopReason
      let stopReason = 'end_turn';
      if (normalized.stopReason === 'tool_calls') {
        stopReason = 'tool_use';
      } else if (normalized.stopReason === 'stop') {
        stopReason = 'end_turn';
      } else if (normalized.stopReason) {
        stopReason = normalized.stopReason;
      }

      return {
        content: normalized.content,
        toolCalls: normalized.toolCalls || [],
        stopReason,
        usage: normalized.usage || { input: 0, output: 0 },
        latencyMs,
        model: raw.model || model,
        provider: 'openai',
        raw,
        reasoningEffortApplied: params.reasoning_effort !== undefined ? params.reasoning_effort : null,
        reasoningDegraded,
      };
    },

    /**
     * List supported OpenAI models. Direct OpenAI remains constrained to CTM's
     * supported catalog; Portkey/OpenAI-compatible gateways may surface models
     * that CTM does not know yet, so callers can import raw gateway ids.
     */
    async listModels(options = {}) {
      const exact = Boolean(options.exact || options.liveOnly);
      const includeUnknown = Boolean(
        options.includeUnknown
        || options.allowUnknown
        || allowRawModelList
      );
      // Skip the API call entirely when the key is a known dummy placeholder
      // (e.g. a gateway's 'sk-ant-api03-unused'). Avoids 401s and unnecessary
      // network round-trips on first boot before the user configures keys.
      if (isPlaceholderApiKey(apiKey)) return exact || includeUnknown ? [] : FALLBACK_MODELS;
      try {
        const response = await client().models.list();
        const raw = [];
        const seen = new Set();
        for await (const m of response) {
          const id = m.id;
          if (seen.has(id)) continue;
          seen.add(id);
          raw.push({ id });
        }
        if (includeUnknown) {
          const supportedById = new Map(supportedModelsForProvider('openai').map((model) => [model.id, model]));
          return raw.map((model) => supportedById.get(model.id) || {
            id: model.id,
            name: model.id,
            capabilities: ['chat'],
          });
        }
        const models = filterToSupportedModels('openai', raw);
        return models.length > 0 ? models : supportedModelsForProvider('openai');
      } catch (err) {
        if (exact) throw err;
        if (includeUnknown) throw err;
        console.warn('[openai] Failed to list models from API, using fallback:', err.message);
        return supportedModelsForProvider('openai');
      }
    },
  };
}

module.exports = {
  createOpenAIProvider: guardProviderFactory(createOpenAIProvider),
  chatCompletionsToolsRejectReasoning,
  TOOL_TURN_REJECTS_REASONING_RE,
};
