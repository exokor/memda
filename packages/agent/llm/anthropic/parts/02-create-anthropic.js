'use strict';
const S = require('../state');
const portkeyMessages = require('./01-portkey-messages');
const Anthropic = require('@anthropic-ai/sdk');



function _stripCacheControl(block) {
  if (block && typeof block === 'object') {
    const { cache_control, cacheScope, cache_scope, ...rest } = block;
    return rest;
  }
  return block;
}

// Thinking blocks can't carry cache_control; empty text blocks are rejected.
function _blockSupportsCacheControl(block) {
  if (!block || typeof block !== 'object') return false;
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return false;
  if (block.type === 'text' && !String(block.text || '').length) return false;
  return true;
}

/**
 * Place prompt-cache breakpoints on a /v1/messages request:
 * last tool definition, last system block, and a sliding breakpoint on the
 * last content block of the last message (re-placed every turn so turn N+1
 * reads turn N's prefix from cache). Uses 3 of the 4 allowed breakpoints.
 *
 * Pure: returns a new request object; never mutates the caller's messages
 * (the agent loop reuses message objects across turns — mutating them would
 * accumulate stale breakpoints and blow the 4-breakpoint API limit).
 */
function applyAnthropicPromptCaching(reqParams) {
  const { cacheStableSystem, ...out } = reqParams;

  if (typeof out.system === 'string' && out.system.length > 0) {
    const stable = typeof cacheStableSystem === 'string' ? cacheStableSystem : '';
    if (stable && out.system.startsWith(stable)) {
      const volatile = out.system.slice(stable.length);
      out.system = [
        { type: 'text', text: stable, cache_control: S.EPHEMERAL },
        ...(volatile ? [{ type: 'text', text: volatile }] : []),
      ];
    } else {
      out.system = [{ type: 'text', text: out.system, cache_control: S.EPHEMERAL }];
    }
  } else if (Array.isArray(out.system) && out.system.length > 0) {
    let stableIndex = -1;
    const blocks = out.system.map((block, index) => {
      if (block?.cacheScope === 'stable' || block?.cache_scope === 'stable') stableIndex = index;
      return _stripCacheControl(block);
    });
    const cacheIndex = stableIndex >= 0 ? stableIndex : blocks.length - 1;
    if (_blockSupportsCacheControl(blocks[cacheIndex])) {
      blocks[cacheIndex] = { ...blocks[cacheIndex], cache_control: S.EPHEMERAL };
    }
    out.system = blocks;
  }

  if (Array.isArray(out.tools) && out.tools.length > 0) {
    const tools = out.tools.map(_stripCacheControl);
    tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: S.EPHEMERAL };
    out.tools = tools;
  }

  if (Array.isArray(out.messages) && out.messages.length > 0) {
    const messages = out.messages.map((msg) => (
      msg && Array.isArray(msg.content)
        ? { ...msg, content: msg.content.map(_stripCacheControl) }
        : msg
    ));
    const lastIdx = messages.length - 1;
    const last = messages[lastIdx];
    if (last && typeof last === 'object') {
      if (typeof last.content === 'string' && last.content.length > 0) {
        messages[lastIdx] = { ...last, content: [{ type: 'text', text: last.content, cache_control: S.EPHEMERAL }] };
      } else if (Array.isArray(last.content) && last.content.length > 0) {
        const blocks = [...last.content];
        const lastBlock = blocks.length - 1;
        if (_blockSupportsCacheControl(blocks[lastBlock])) {
          blocks[lastBlock] = { ...blocks[lastBlock], cache_control: S.EPHEMERAL };
          messages[lastIdx] = { ...last, content: blocks };
        }
      }
    }
    out.messages = messages;
  }

  return out;
}

// Build a human-readable display name from a model id, e.g.
// "claude-opus-4-7" -> "Claude Opus 4.7"
function _prettyAnthropicName(id, providedDisplayName) {
  if (providedDisplayName && typeof providedDisplayName === 'string') return providedDisplayName;
  const m = id.match(/^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-\d{8})?$/);
  if (m) {
    const tier = m[1].charAt(0).toUpperCase() + m[1].slice(1);
    return `Claude ${tier} ${m[2]}.${m[3]}`;
  }
  const m2 = id.match(/^claude-(\d)-(\d)-(opus|sonnet|haiku)-\d{8}$/);
  if (m2) {
    const tier = m2[3].charAt(0).toUpperCase() + m2[3].slice(1);
    return `Claude ${m2[1]}.${m2[2]} ${tier}`;
  }
  return id;
}

// ============================================================
// Provider factory
// ============================================================

/**
 * Create an Anthropic provider instance.
 *
 * @param {object} config
 * @param {string}  [config.apiKey]        - Anthropic API key (X-Api-Key header)
 * @param {string}  [config.authToken]     - OAuth bearer token (Authorization: Bearer)
 *                                            Use for `sk-ant-oat-…` tokens issued by
 *                                            Claude Code's `claude.ai login` flow.
 * @param {string}  [config.baseUrl]       - Base URL (e.g. Portkey gateway)
 * @param {object}  [config.customHeaders] - Extra headers (Portkey detection key: x-portkey-api-key)
 * @returns {object} Provider with { type, chat, listModels, _isPortkey }
 */
function createAnthropicProvider(config = {}) {
  const { apiKey, authToken, baseUrl, customHeaders = {}, _client, _fetch } = config;
  const isPortkey = Boolean(customHeaders['x-portkey-api-key']);

  // Build the underlying client
  let client;
  if (isPortkey) {
    // Portkey gateway: SDK sends x-api-key which breaks auth. Use fetch wrapper.
    if (!baseUrl) {
      throw new Error(
        'Anthropic provider has Portkey custom headers (x-portkey-api-key) but no baseUrl. ' +
        'Set ANTHROPIC_BASE_URL to your Portkey gateway URL (e.g. https://api.portkey.ai) ' +
        'or remove the x-portkey-api-key header from ANTHROPIC_CUSTOM_HEADERS.'
      );
    }
    const messagesUrl = portkeyMessages.portkeyMessagesUrl(baseUrl);

    client = {
      messages: {
        async create(params, fetchOpts) {
          const res = await S.fetchWithRetry(messagesUrl, {
            method: 'POST',
            headers: portkeyMessages.portkeyMessagesHeaders(customHeaders),
            body: JSON.stringify(params),
            signal: fetchOpts?.signal,
          }, { maxRetries: 0, _fetch });
          // A route-group caller reads Portkey attribution headers
          // (x-portkey-last-used-option-index etc.) off the raw response —
          // this fetch wrapper is the only place they're still attached.
          if (typeof fetchOpts?.onResponseHeaders === 'function') fetchOpts.onResponseHeaders(res.headers);
          return res.json();
        },
      },
    };
  } else {
    // SDK constructor uses destructuring defaults — `apiKey = readEnv(…) ?? null`
    // only triggers the env fallback when the prop is `undefined`. When we want
    // authToken auth, we must explicitly null `apiKey` to suppress the env-read,
    // otherwise SDK picks up ANTHROPIC_API_KEY from env and sends BOTH
    // X-Api-Key + Authorization headers (which Anthropic rejects with 401
    // "invalid x-api-key").
    // The coding orchestrator is the sole retry owner. Hidden SDK retries
    // would multiply its bounded step/run policy.
    const sdkOpts = { maxRetries: 0 };
    // Claude.ai OAuth Bearer tokens (`sk-ant-oat01-…`) require the
    // `anthropic-beta` OAuth header on every request — without it
    // /v1/messages rejects with 401 "OAuth authentication is currently not
    // supported." Auto-inject the beta header alongside customHeaders so the
    // user doesn't have to remember it.
    const headersWithOauthBeta = { ...customHeaders };
    if (authToken) {
      sdkOpts.authToken = authToken;
      sdkOpts.apiKey = null;          // suppress env-fallback
      const existingBeta = headersWithOauthBeta['anthropic-beta'] || headersWithOauthBeta['Anthropic-Beta'];
      if (!existingBeta) {
        headersWithOauthBeta['anthropic-beta'] = 'oauth-2025-04-20';
      } else if (!/oauth-2025-04-20/.test(existingBeta)) {
        headersWithOauthBeta['anthropic-beta'] = existingBeta + ',oauth-2025-04-20';
      }
    } else if (apiKey) {
      sdkOpts.apiKey = apiKey;
      sdkOpts.authToken = null;       // suppress env-fallback
    }
    if (baseUrl) sdkOpts.baseURL = baseUrl;
    if (Object.keys(headersWithOauthBeta).length > 0) sdkOpts.defaultHeaders = headersWithOauthBeta;
    client = _client || new Anthropic(sdkOpts);
  }

  const provider = {
    type: 'anthropic',
    _isPortkey: isPortkey,
    capabilities: { streaming: process.env.MEMDA_PROVIDER_STREAMING !== '0' },

    /**
     * Send a chat request to the Anthropic API.
     *
     * @param {object} params
     * @param {string}  params.model       - Model ID
     * @param {Array}   params.messages    - Anthropic-format messages
     * @param {Array}   [params.tools]     - Anthropic-format tool definitions
     * @param {string}  [params.system]    - System prompt
     * @param {number}  [params.maxTokens] - Max output tokens (default 4096)
     * @param {number}  [params.temperature]
     * @param {number}  [params.top_p]
     * @param {number}  [params.top_k]
     * @param {AbortSignal} [params.signal]
     * @returns {Promise<object>} Normalized response
     */
    async chat({ model, messages, tools, system, maxTokens = 4096, temperature, top_p, topP, top_k, topK, signal, promptCache, cacheStableSystem, reasoningEffort, onResponseHeaders } = {}) {
      const start = Date.now();
      const toolNameCodec = S.createAnthropicToolNameCodec({ tools: tools || [], messages: messages || [] });

      let reqParams = {
        model,
        messages: toolNameCodec.encodeMessages(messages || []),
        max_tokens: maxTokens,
      };
      if (system) reqParams.system = system;
      if (tools && tools.length > 0) reqParams.tools = toolNameCodec.encodeTools(tools);
      if (temperature !== undefined) reqParams.temperature = temperature;
      if (top_p !== undefined) reqParams.top_p = top_p;
      if (topP !== undefined && reqParams.top_p === undefined) reqParams.top_p = topP;
      if (top_k !== undefined) reqParams.top_k = top_k;
      if (topK !== undefined && reqParams.top_k === undefined) reqParams.top_k = topK;
      Object.assign(reqParams, S.providerReasoningParams('anthropic', reasoningEffort));
      if (promptCache && cacheStableSystem) reqParams.cacheStableSystem = cacheStableSystem;
      if (promptCache) reqParams = applyAnthropicPromptCaching(reqParams);

      const compat = S.stripAnthropicUnsupportedParams(reqParams, { model });
      const providerReqParams = compat.request;
      // Last gate before serialization — see assertWireToolNames.
      S.assertWireToolNames(providerReqParams.tools);

      // onResponseHeaders is only ever honored by the Portkey fetch wrapper
      // above (isPortkey) — passing it to the real Anthropic SDK's own
      // request-options object would be an unrecognized key on a typed
      // options bag, so it's only attached on that branch.
      const fetchOpts = (signal || (isPortkey && typeof onResponseHeaders === 'function'))
        ? { ...(signal ? { signal } : {}), ...((isPortkey && typeof onResponseHeaders === 'function') ? { onResponseHeaders } : {}) }
        : undefined;
      let raw;
      try {
        raw = await client.messages.create(providerReqParams, fetchOpts);
      } catch (err) {
        // Resolve any "tools.<n>" ordinal against the catalog we actually sent
        // before this leaves the client — downstream only ever sees the message.
        S.annotateProviderToolOrdinal(err, providerReqParams?.tools);
        const fallback = S.stripAnthropicUnsupportedParams(reqParams, { model, force: true });
        const didStrip = fallback.warnings.some((warning) => warning.keys?.length > 0);
        if (!didStrip || !S.isAllowlistedAnthropicSamplingCompatibilityError(err, {
          provider: 'anthropic', model,
        })) throw err;
        try {
          raw = await client.messages.create(fallback.request, fetchOpts);
        } catch (compatibilityError) {
          S.annotateProviderToolOrdinal(compatibilityError, fallback.request?.tools);
          throw portkeyMessages.markCompatibilityRepairAttempted(compatibilityError);
        }
      }
      const latencyMs = Date.now() - start;
      const decodedContent = toolNameCodec.decodeResponseContent(raw.content || []);
      const canonicalRaw = { ...raw, content: decodedContent };

      // Normalize response
      const textParts = decodedContent.filter((b) => b.type === 'text');
      const toolUses = decodedContent.filter((b) => b.type === 'tool_use');
      const reasoningParts = portkeyMessages.reasoningCaptureEnabled()
        ? decodedContent.flatMap((block) => {
          if (block.type === 'thinking') return [{ text: String(block.thinking || ''), redacted: false, visibility: 'raw' }];
          if (block.type === 'redacted_thinking') return [{ text: '', redacted: true, visibility: 'redacted' }];
          return [];
        })
        : [];

      return {
        content: textParts.map((b) => b.text).join('\n') || null,
        reasoningContent: reasoningParts.filter((part) => !part.redacted).map((part) => part.text).join('\n'),
        reasoningVisibility: reasoningParts.some((part) => !part.redacted && part.text) ? 'raw' : 'unknown',
        reasoningParts,
        toolCalls: toolUses.map((tu) => ({
          id: tu.id,
          name: tu.name,
          input: tu.input,
        })),
        stopReason: raw.stop_reason === 'end_turn' ? 'end_turn' : raw.stop_reason === 'tool_use' ? 'tool_use' : raw.stop_reason,
        // `input` is the TOTAL effective input (uncached + cache hits + cache
        // writes) so context-size consumers (compaction triggers) see the real
        // prompt size; cacheRead/cacheWrite let cost accounting discount them.
        usage: raw.usage ? portkeyMessages.normalizeAnthropicUsage(raw.usage) : undefined,
        latencyMs,
        model: raw.model || model,
        provider: 'anthropic',
        providerHistory: portkeyMessages.captureAnthropicProviderResponse(decodedContent),
        raw: canonicalRaw,
      };
    },

    /**
     * List available Anthropic models. Fetches /v1/models with the configured
     * key/headers; falls back to hardcoded MODELS on any failure (no key,
     * non-2xx, network error). Always async to allow live fetch.
     * @returns {Promise<Array<{id: string, name: string, capabilities: object}>>}
     */
    async listModels(options = {}) {
      const exact = Boolean(options.exact || options.liveOnly);
      const includeUnknown = Boolean(
        options.includeUnknown
        || options.allowUnknown
        || S.isPortkeyProviderConfig({ baseUrl, customHeaders })
      );
      const configuredHeaders = customHeaders || {};
      const hasHeaderCredential = Boolean(
        configuredHeaders['x-api-key']
        || configuredHeaders['X-Api-Key']
        || configuredHeaders.authorization
        || configuredHeaders.Authorization
      );
      const credential = apiKey || authToken;
      if (!credential && !hasHeaderCredential) return exact ? [] : [...S.MODELS];
      const endpoint = (baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/models?limit=1000';
      const headers = {
        'anthropic-version': '2023-06-01',
        ...configuredHeaders,
      };
      // OAuth tokens (sk-ant-oat-*) use Bearer; everything else (api keys, gateway tokens) uses x-api-key.
      if (!hasHeaderCredential && credential) {
        if (authToken || (typeof credential === 'string' && credential.startsWith('sk-ant-oat-'))) {
          headers['authorization'] = `Bearer ${credential}`;
        } else {
          headers['x-api-key'] = credential;
        }
      }
      try {
        const resp = await fetch(endpoint, { headers, signal: AbortSignal.timeout(8000) });
        if (!resp.ok) {
          if (exact) throw new Error(`Anthropic models API returned HTTP ${resp.status}`);
          return [...S.MODELS];
        }
        const data = await resp.json();
        const list = Array.isArray(data?.data) ? data.data : [];
        if (list.length === 0) return exact ? [] : [...S.MODELS];
        const out = [];
        for (const m of list) {
          if (!m?.id) continue;
          const id = m.id;
          // Best-effort capability inference — Anthropic /v1/models doesn't expose them
          const capabilities = { vision: true, tools: true, streaming: true };
          if (/opus/i.test(id) || /-4-7/.test(id)) capabilities.reasoning = true;
          out.push({ id, name: _prettyAnthropicName(id, m.display_name), capabilities });
        }
        if (includeUnknown) return out;
        const supported = S.filterToSupportedModels('anthropic', out);
        return supported.length > 0 ? supported : S.supportedModelsForProvider('anthropic');
      } catch (err) {
        if (exact) throw err;
        console.warn('[anthropic] Failed to list models from API, using fallback:', err.message);
        return S.supportedModelsForProvider('anthropic');
      }
    },
  };

  if (process.env.MEMDA_PROVIDER_STREAMING !== '0') {
    provider.chatStream = async function* chatStream({
      model,
      messages,
      tools,
      system,
      maxTokens = 4096,
      temperature,
      top_p,
      topP,
      top_k,
      topK,
      signal,
      promptCache,
      cacheStableSystem,
      reasoningEffort,
    } = {}) {
      const startedAt = Date.now();
      const toolNameCodec = S.createAnthropicToolNameCodec({ tools: tools || [], messages: messages || [] });
      let reqParams = {
        model,
        messages: toolNameCodec.encodeMessages(messages || []),
        max_tokens: maxTokens,
      };
      if (system) reqParams.system = system;
      if (tools?.length) reqParams.tools = toolNameCodec.encodeTools(tools);
      if (temperature !== undefined) reqParams.temperature = temperature;
      if (top_p !== undefined) reqParams.top_p = top_p;
      if (topP !== undefined && reqParams.top_p === undefined) reqParams.top_p = topP;
      if (top_k !== undefined) reqParams.top_k = top_k;
      if (topK !== undefined && reqParams.top_k === undefined) reqParams.top_k = topK;
      Object.assign(reqParams, S.providerReasoningParams('anthropic', reasoningEffort));
      if (promptCache && cacheStableSystem) reqParams.cacheStableSystem = cacheStableSystem;
      if (promptCache) reqParams = applyAnthropicPromptCaching(reqParams);
      const originalReqParams = reqParams;
      let providerReqParams = S.stripAnthropicUnsupportedParams(reqParams, { model }).request;
      let retriedSamplingParams = false;
      for (;;) {
        let emitted = false;
        try {
          // Inside the loop: the compatibility retry below reassigns
          // providerReqParams, so the assertion must cover what is sent NOW.
          S.assertWireToolNames(providerReqParams.tools);
          let rawEvents;
          if (isPortkey) {
            const headers = portkeyMessages.portkeyMessagesHeaders(customHeaders);
            // Keep transport retries disabled. This one compatibility retry is
            // allowed only before the stream emits output, so it cannot replay
            // a partial assistant response.
            const response = await S.fetchWithRetry(portkeyMessages.portkeyMessagesUrl(baseUrl), {
              method: 'POST',
              headers,
              body: JSON.stringify({ ...providerReqParams, stream: true }),
              signal,
            }, { maxRetries: 0, _fetch });
            rawEvents = portkeyMessages.parseAnthropicSse(response.body);
          } else {
            rawEvents = client.messages.stream(providerReqParams, signal ? { signal } : undefined);
          }
          for await (const event of portkeyMessages.normalizeAnthropicStream(rawEvents, { model, startedAt, toolNameCodec })) {
            emitted = true;
            yield event;
          }
          return;
        } catch (err) {
          // Same contract as the non-streaming path: the ordinal is only
          // resolvable here, where the sent catalog is still in scope.
          S.annotateProviderToolOrdinal(err, providerReqParams?.tools);
          const selfHealEnabled = process.env.MEMDA_STREAM_PARAM_SELF_HEAL !== '0';
          const fallback = S.stripAnthropicUnsupportedParams(originalReqParams, { model, force: true });
          const didStrip = fallback.warnings.some((warning) => warning.keys?.length > 0);
          if (retriedSamplingParams) throw portkeyMessages.markCompatibilityRepairAttempted(err);
          if (!selfHealEnabled || emitted || !didStrip
              || !S.isAllowlistedAnthropicSamplingCompatibilityError(err, {
                provider: 'anthropic', model,
              })) {
            throw err;
          }
          retriedSamplingParams = true;
          providerReqParams = fallback.request;
        }
      }
    };
  }
  return provider;
}

/**
 * Create an Anthropic provider from environment variables.
 * Convenience wrapper around buildClientOptsFromEnv + createAnthropicProvider.
 *
 * @returns {object} Provider instance
 */
function createAnthropicFromEnv() {
  const opts = portkeyMessages.buildClientOptsFromEnv();
  return createAnthropicProvider({
    apiKey: opts.apiKey,
    authToken: opts.authToken,
    baseUrl: opts.baseURL,
    customHeaders: opts.defaultHeaders,
  });
}
exports._stripCacheControl = _stripCacheControl;
exports._blockSupportsCacheControl = _blockSupportsCacheControl;
exports.applyAnthropicPromptCaching = applyAnthropicPromptCaching;
exports._prettyAnthropicName = _prettyAnthropicName;
exports.createAnthropicProvider = createAnthropicProvider;
exports.createAnthropicFromEnv = createAnthropicFromEnv;
