'use strict';
const S = require('../state');
const isGemma4 = require('./01-is-gemma4');



function responseFromOllamaNative(raw, latencyMs) {
  const msg = raw?.message || {};
  const toolCalls = (msg.tool_calls || []).map((call, index) => ({
    id: call.id || call.toolCallId || call.tool_use_id || `ollama_tool_${index}`,
    name: call.name || call.tool || call.function?.name || '',
    input: call.input || call.arguments || call.function?.arguments || {},
  })).filter((call) => call.name);
  const evalDurationNs = raw?.eval_duration || 0;
  const evalCount = raw?.eval_count || 0;
  const promptEvalDurationNs = raw?.prompt_eval_duration || 0;
  const promptEvalCount = raw?.prompt_eval_count || 0;
  const genTokPerSec = evalDurationNs > 0 ? evalCount / (evalDurationNs / 1e9) : null;
  const prefillTokPerSec = promptEvalDurationNs > 0 ? promptEvalCount / (promptEvalDurationNs / 1e9) : null;
  return {
    content: msg.content || null,
    reasoningContent: msg.thinking || msg.reasoning || msg.reasoning_content || null,
    reasoningVisibility: (msg.thinking || msg.reasoning || msg.reasoning_content) ? 'raw' : 'unknown',
    toolCalls,
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    usage: {
      input: promptEvalCount,
      output: evalCount,
      genTokPerSec,
      prefillTokPerSec,
      evalDurationMs: evalDurationNs / 1e6,
      promptEvalDurationMs: promptEvalDurationNs / 1e6,
      requestLatencyMs: latencyMs,
    },
    latencyMs,
    raw,
  };
}

async function fetchJson(url, opts = {}, fetchImpl = fetch) {
  const timeoutMs = opts.timeoutMs || 5000;
  const init = { ...opts };
  delete init.timeoutMs;
  if (!init.signal && timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
  const resp = await fetchImpl(url, init);
  const text = await resp.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!resp.ok) {
    const detail = json?.error || text || `HTTP ${resp.status}`;
    const err = new Error(`Ollama API error ${resp.status}: ${detail}`);
    err.status = resp.status;
    err.body = text;
    throw err;
  }
  return json;
}

function ollamaModelName(model) {
  return String(model?.name || model?.model || '').trim();
}

// Ollama's
// /api/show returns model_info keyed by architecture, e.g.
// "llama.context_length" or "gemma3.context_length" — the key name isn't
// known up front, so scan for the first `*.context_length` entry. Returns
// null (never NaN/0) when /api/show fails or reports nothing usable.
function extractContextLengthFromModelInfo(modelInfo) {
  if (!modelInfo || typeof modelInfo !== 'object') return null;
  for (const [key, value] of Object.entries(modelInfo)) {
    if (!/\.context_length$/i.test(key)) continue;
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

// Best-effort: a just-pulled model's context_length via Ollama's /api/show, or null.
// Never throws — a failed lookup must not fail the pull/registration flow.
async function fetchOllamaModelContextLength(baseUrl, model) {
  const base = String(baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  try {
    const json = await fetchJson(`${base}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: model, model }),
      timeoutMs: 10000,
    });
    return extractContextLengthFromModelInfo(json?.model_info);
  } catch {
    return null; // expected: /api/show is best-effort — the caller already registered the model
  }
}

// After a pull, if Ollama reports a context_length for
// the model, write it as a provider-api model_facts row. Never touches the
// model_registry route (capacity overrides never come from here).
async function recordOllamaPulledModelContextFact(baseUrl, model) {
  const contextLength = await fetchOllamaModelContextLength(baseUrl, model);
  if (!contextLength) return false;
  return S.recordProviderApiContextWindow(model, contextLength, { vendor: 'ollama' });
}

function isLocalCallInFlight() {
  return S._localCallsInFlight > 0;
}

function _inFlightCount() {
  return S._localCallsInFlight;
}

async function withInFlightTracking(fn) {
  S._localCallsInFlight += 1;
  try {
    return await fn();
  } finally {
    S._localCallsInFlight -= 1;
  }
}

/**
 * Create an Ollama local-model LLM provider.
 * Uses Ollama's OpenAI-compatible API — no npm dependency needed.
 * @param {{ baseUrl?: string }} config
 */
function createOllamaProvider(config = {}) {
  const baseUrl = (config.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  // Only ever trusted for an https:// base URL — see llm/ca-trust-fetch.js header.
  const trustedCaCertPem = (typeof config.caCertPem === 'string' && config.caCertPem.trim() && /^https:/i.test(baseUrl))
    ? config.caCertPem
    : null;
  const caFetch = trustedCaCertPem ? require('../../ca-trust-fetch').createCaTrustFetch(trustedCaCertPem) : fetch;
  const defaultThink = config.think ?? false;
  // 5m matches Ollama's own documented default. It used to be 30m here, which pins the model — and
  // on Apple Silicon a GPU-resident model is WIRED memory: unswappable, uncompressible. See
  // coding-orchestrator's DEFAULT_OLLAMA_CODING_KEEP_ALIVE for the full reasoning.
  const defaultKeepAlive = config.keepAlive ?? process.env.OLLAMA_KEEP_ALIVE ?? '5m';

  return {
    type: 'ollama',

    async chat({ model, messages, tools, system, maxTokens, temperature, signal, thinking, reasoningEffort, options, keepAlive, responseFormat } = {}) {
      return withInFlightTracking(() => this._chatImpl({ model, messages, tools, system, maxTokens, temperature, signal, thinking, reasoningEffort, options, keepAlive, responseFormat }));
    },

    async _chatImpl({ model, messages, tools, system, maxTokens, temperature, signal, thinking, reasoningEffort, options, keepAlive, responseFormat } = {}) {
      const modelId = model || 'gemma4:e4b';
      const openaiMessages = [];
      const nativeMessages = isGemma4.messagesToOllamaNative([
        ...(system ? [{ role: 'system', content: system }] : []),
        ...((messages && messages.length > 0) ? messages : []),
      ]);

      // System prompt as first message
      if (system) {
        openaiMessages.push({ role: 'system', content: system });
      }

      // Convert messages to OpenAI format
      if (messages && messages.length > 0) {
        openaiMessages.push(...S.messagesToOpenAI(messages));
      }

      // Native Ollama API honors options/keep_alive and returns eval_duration
      // timing. Keep tool calls on the OpenAI-compatible path by default: it is
      // currently more reliable for Gemma4 coding-agent tool selection. Native
      // tools remain available for explicit probes via config.useNativeTools.
      const useNativeApi = !tools || tools.length === 0 || config.useNativeTools === true;
      if (useNativeApi) {
        const nativeFormat = S.responseFormatToOllama(responseFormat);
        const resolvedThink = isGemma4.resolveThinkValue({ model: modelId, thinking, reasoningEffort });
        const nativeBody = {
          model: modelId,
          messages: nativeMessages,
          stream: false, ...(nativeFormat ? { format: nativeFormat } : {}),
          think: resolvedThink !== undefined ? resolvedThink : defaultThink,
        };
        const resolvedKeepAlive = keepAlive ?? defaultKeepAlive;
        if (resolvedKeepAlive != null && resolvedKeepAlive !== '') nativeBody.keep_alive = resolvedKeepAlive;
        const nativeOptions = isGemma4.buildOllamaOptions({ model: modelId, maxTokens, temperature, options });
        if (nativeOptions) nativeBody.options = nativeOptions;
        const openaiTools = S.toOpenAI(tools);
        if (openaiTools && openaiTools.length > 0) nativeBody.tools = openaiTools;

        const start = Date.now();
        let resp = await caFetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(nativeBody),
          signal,
        });

        if (!resp.ok && resp.status === 400 && nativeBody.tools) {
          const errText = await resp.text().catch(() => '');
          if (errText.includes('does not support tools')) {
            console.log(`[ollama] ${model} does not support tools — retrying without`);
            delete nativeBody.tools;
            resp = await caFetch(`${baseUrl}/api/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(nativeBody),
              signal,
            });
          } else {
            throw new Error(`Ollama API error ${resp.status}: ${errText}`);
          }
        }

        if (!resp.ok) {
          const text = await resp.text().catch(() => '');
          throw new Error(`Ollama API error ${resp.status}: ${text}`);
        }

        const raw = await resp.json();
        const latencyMs = Date.now() - start;
        return {
          ...responseFromOllamaNative(raw, latencyMs),
          model: modelId,
          provider: 'ollama',
        };
      }

      // Fall back to OpenAI-compat API for tool use
      const compatFormat = S.responseFormatToOpenAI(responseFormat);
      const resolvedThink = isGemma4.resolveThinkValue({ model: modelId, thinking, reasoningEffort });
      const body = {
        model: modelId,
        messages: openaiMessages,
        stream: false, ...(compatFormat ? { response_format: compatFormat } : {}),
        think: resolvedThink !== undefined ? resolvedThink : defaultThink,
      };

      const openaiTools = S.toOpenAI(tools);
      if (openaiTools) body.tools = openaiTools;

      if (maxTokens != null) body.max_tokens = maxTokens;
      if (temperature != null) body.temperature = temperature;
      const start = Date.now();
      let resp = await caFetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });

      // Retry without tools if model doesn't support them
      if (!resp.ok && resp.status === 400 && body.tools) {
        const errText = await resp.text().catch(() => '');
        if (errText.includes('does not support tools')) {
          console.log(`[ollama] ${model} does not support tools — retrying without`);
          delete body.tools;
          resp = await caFetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal,
          });
        } else {
          throw new Error(`Ollama API error ${resp.status}: ${errText}`);
        }
      }

      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`Ollama API error ${resp.status}: ${text}`);
      }

      const raw = await resp.json();
      const normalized = S.responseFromOpenAI(raw);
      const latencyMs = Date.now() - start;

      let stopReason = 'end_turn';
      if (normalized.stopReason === 'tool_calls') stopReason = 'tool_use';
      else if (normalized.stopReason === 'stop' || !normalized.stopReason) stopReason = 'end_turn';

      return {
        ...normalized,
        usage: isGemma4.usageFromOpenAICompat(raw, latencyMs),
        stopReason,
        latencyMs,
        model: modelId,
        provider: 'ollama',
        raw,
      };
    },

    async prewarm({ model, keepAlive, timeoutMs = 120000 } = {}) {
      return withInFlightTracking(async () => {
        const modelId = model || config.model || 'gemma4:e4b';
        const body = {
          model: modelId,
          messages: [{ role: 'user', content: 'Reply OK.' }],
          stream: false,
          think: false,
          keep_alive: keepAlive ?? defaultKeepAlive,
          options: { num_predict: 8, num_ctx: Math.min(isGemma4.defaultNumCtxForModel(modelId) || 2048, 2048) },
        };
        const started = Date.now();
        const raw = await fetchJson(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          timeoutMs,
        }, caFetch);
        return {
          ok: Boolean(raw?.message?.content),
          latencyMs: Date.now() - started,
          totalDurationMs: isGemma4.durationNsToMs(raw?.total_duration),
          loadDurationMs: isGemma4.durationNsToMs(raw?.load_duration),
          promptEvalCount: raw?.prompt_eval_count ?? null,
          evalCount: raw?.eval_count ?? null,
          raw,
        };
      });
    },

    // What is currently RESIDENT, and what it costs. On Apple Silicon a "100% GPU" model sits in
    // unified memory, which is WIRED — it cannot be swapped or compressed, so this number is a hole
    // punched straight out of the machine's usable RAM, not just a cache that will yield under
    // pressure. That is why it is worth surfacing in the UI.
    async loadedModels({ timeoutMs = 3000 } = {}) {
      try {
        const data = await fetchJson(`${baseUrl}/api/ps`, { timeoutMs }, caFetch);
        const models = Array.isArray(data?.models) ? data.models : [];
        return models.map((m) => ({
          name: ollamaModelName(m),
          sizeBytes: Number(m.size) || 0,
          sizeVramBytes: Number(m.size_vram) || 0,
          expiresAt: m.expires_at || null,
        }));
      } catch {
        return [];
      }
    },

    // The inverse of prewarm(). Ollama unloads a model when it receives keep_alive: 0, so this
    // reclaims the memory NOW rather than waiting out the keep-alive timer.
    async unloadAll({ timeoutMs = 15000 } = {}) {
      const loaded = await this.loadedModels({ timeoutMs: Math.min(timeoutMs, 3000) });
      const unloaded = [];
      for (const m of loaded) {
        if (!m.name) continue;
        try {
          await fetchJson(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // No messages + keep_alive 0 = "unload this model", per Ollama's API. It does not run
            // inference, so it is cheap and cannot re-pin the model as a side effect.
            body: JSON.stringify({ model: m.name, messages: [], keep_alive: 0 }),
            timeoutMs,
          }, caFetch);
          unloaded.push({ name: m.name, freedBytes: m.sizeBytes });
        } catch (err) {
          unloaded.push({ name: m.name, freedBytes: 0, error: String(err?.message || err).slice(0, 120) });
        }
      }
      return { unloaded, freedBytes: unloaded.reduce((n, u) => n + (u.freedBytes || 0), 0) };
    },

    async listModels() {
      try {
        const data = await fetchJson(`${baseUrl}/api/tags`, { timeoutMs: 3000 }, caFetch);
        return (data.models || [])
          // Drop embedding models — they're not chat-capable.
          .filter((m) => !/embed|embedding/i.test(m.name || ''))
          .map((m) => ({
            id: m.name,
            name: m.name,
            capabilities: isGemma4.capabilitiesForOllamaModel(m.name),
            size: m.size,
          }));
      } catch {
        return [];
      }
    },

    async isAvailable() {
      try {
        await fetchJson(`${baseUrl}/api/tags`, { timeoutMs: 3000 }, caFetch);
        return true;
      } catch {
        return false;
      }
    },

    // Uninstall a model from disk via Ollama's DELETE /api/delete.
    async deleteModel(name) {
      const model = String(name || '').trim();
      if (!model) throw new Error('deleteModel requires a model name');
      await fetchJson(`${baseUrl}/api/delete`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: model }),
        timeoutMs: 15000,
      }, caFetch);
      return { ok: true, model };
    },

    async probeConnection({ model, timeoutMs = 25000, chatTimeoutMs, keepAlive } = {}) {
      const started = Date.now();
      const modelId = model || config.model || 'gemma4:e4b';
      const probe = {
        ok: false,
        provider: 'ollama',
        model: modelId,
        base_url: baseUrl,
        checked_at: new Date().toISOString(),
        daemon_ok: false,
        model_present: false,
        loaded: null,
        diagnostics: {},
      };
      try {
        const tags = await fetchJson(`${baseUrl}/api/tags`, { timeoutMs: Math.min(timeoutMs, 5000) }, caFetch);
        probe.daemon_ok = true;
        const models = Array.isArray(tags.models) ? tags.models : [];
        probe.models = models
          .map((m) => ollamaModelName(m))
          .filter(Boolean)
          .filter((name) => !/embed|embedding/i.test(name));
        probe.model_present = probe.models.includes(modelId);
        if (!probe.model_present) {
          probe.error_type = 'model_missing';
          probe.error = `Ollama model "${modelId}" is not installed.`;
          probe.latency_ms = Date.now() - started;
          return probe;
        }

        try {
          const ps = await fetchJson(`${baseUrl}/api/ps`, { timeoutMs: Math.min(timeoutMs, 5000) }, caFetch);
          const loadedModels = Array.isArray(ps.models) ? ps.models : [];
          const loaded = loadedModels.find((m) => ollamaModelName(m) === modelId) || null;
          const contextLength = loaded ? (loaded.context_length ?? loaded.details?.context_length ?? null) : null;
          probe.loaded = loaded ? {
            loaded: true,
            context_length: contextLength,
            expires_at: loaded.expires_at || null,
            size_vram: loaded.size_vram ?? null,
          } : { loaded: false };
          // /api/ps's own context_length
          // is the provider-api source of truth for this loaded model's
          // context window — record it into model_facts.
          if (contextLength) S.recordProviderApiContextWindow(modelId, contextLength, { vendor: 'ollama' });
        } catch (err) {
          probe.loaded = { loaded: null, error: isGemma4.compactError(err) };
        }

        const chatStart = Date.now();
        const chat = await fetchJson(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: 'Reply with OK.' }],
            stream: false,
            think: false,
            keep_alive: keepAlive ?? defaultKeepAlive,
            options: { num_predict: 8, num_ctx: 2048 },
          }),
          timeoutMs: chatTimeoutMs || timeoutMs,
        }, caFetch);
        const content = String(chat?.message?.content || '').trim();
        probe.ok = content.length > 0;
        probe.error_type = probe.ok ? '' : 'empty_response';
        probe.error = probe.ok ? '' : 'Ollama returned an empty probe response.';
        probe.latency_ms = Date.now() - started;
        probe.diagnostics = {
          chat_latency_ms: Date.now() - chatStart,
          total_duration_ms: isGemma4.durationNsToMs(chat?.total_duration),
          load_duration_ms: isGemma4.durationNsToMs(chat?.load_duration),
          prompt_eval_count: chat?.prompt_eval_count ?? null,
          eval_count: chat?.eval_count ?? null,
        };
        return probe;
      } catch (err) {
        probe.error_type = isGemma4.compactError(err);
        probe.error = String(err?.message || err || 'Ollama probe failed').slice(0, 240);
        probe.latency_ms = Date.now() - started;
        return Object.defineProperty(probe, 'error_object', { value: err }); // non-enumerable: never serialised; lets the admin route classify a TLS failure
      }
    },
  };
}
exports.responseFromOllamaNative = responseFromOllamaNative;
exports.fetchJson = fetchJson;
exports.ollamaModelName = ollamaModelName;
exports.extractContextLengthFromModelInfo = extractContextLengthFromModelInfo;
exports.fetchOllamaModelContextLength = fetchOllamaModelContextLength;
exports.recordOllamaPulledModelContextFact = recordOllamaPulledModelContextFact;
exports.isLocalCallInFlight = isLocalCallInFlight;
exports._inFlightCount = _inFlightCount;
exports.withInFlightTracking = withInFlightTracking;
exports.createOllamaProvider = createOllamaProvider;
