'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { toOpenAI, messagesToOpenAI, responseFromOpenAI } = require('./tool-adapter');
const { applyPromptCache, flattenSystemPrompt } = require('./cache-policy');
const { filterToSupportedModels, supportedModelsForProvider } = require('./supported-models');
const { guardProviderFactory } = require('./message-guard');

const DEFAULT_BASE_URL = 'https://api.z.ai/api/paas/v4/';
const CODING_PLAN_BASE_URL = 'https://api.z.ai/api/coding/paas/v4';
const DEFAULT_MODEL = 'glm-5.2';
const FALLBACK_MODELS = supportedModelsForProvider('zai');

function isPlaceholderApiKey(key) {
  return !key || /^(test|test-key|dummy|fake|example)(-|$)/i.test(key) || /^sk-test/i.test(key);
}

function normalizeThinkingMode(value) {
  if (value === true) return 'enabled';
  if (value === false) return 'disabled';
  if (value == null) return null;
  const text = String(value).trim().toLowerCase();
  if (!text) return null;
  if (text === 'true' || text === 'on') return 'enabled';
  if (text === 'false' || text === 'off') return 'disabled';
  if (text === 'enabled' || text === 'disabled') return text;
  return null;
}

function modelNameFromId(id) {
  return String(id || '')
    .replace(/^glm-/i, 'GLM ')
    .replace(/-/g, ' ')
    .replace(/\b(code|turbo|air|flash)\b/gi, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .replace(/^GLM\s+/, 'GLM-')
    .replace(/\s+(\d)/g, '-$1');
}

function sanitizeApiKey(value) {
  return typeof value === 'string' ? value.replace(/[\r\n\s]/g, '').slice(0, 200) : '';
}

function stripJsonComments(text) {
  return String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function readJsonMaybeJsonc(filePath, fsImpl = fs) {
  try {
    const raw = fsImpl.readFileSync(filePath, 'utf8');
    try { return JSON.parse(raw); }
    catch { return JSON.parse(stripJsonComments(raw)); }
  } catch {
    return null;
  }
}

function readOpenCodeZaiCodingPlanConfig(options = {}) {
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  const pathImpl = options.path || path;
  const envKey = sanitizeApiKey(env.ZAI_CODING_PLAN_API_KEY);
  if (envKey) {
    return {
      apiKey: envKey,
      baseUrl: CODING_PLAN_BASE_URL,
      source: 'env:ZAI_CODING_PLAN_API_KEY',
    };
  }

  const configDir = env.OPENCODE_CONFIG_DIR
    || (env.HOME ? pathImpl.join(env.HOME, '.config', 'opencode') : '');
  if (!configDir) return null;

  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const config = readJsonMaybeJsonc(pathImpl.join(configDir, name), fsImpl);
    const apiKey = sanitizeApiKey(config?.provider?.['zai-coding-plan']?.options?.apiKey);
    if (apiKey) {
      return {
        apiKey,
        baseUrl: CODING_PLAN_BASE_URL,
        source: `opencode:${name}:zai-coding-plan`,
      };
    }
  }
  return null;
}

function resolveZaiProviderConfig(config = {}, options = {}) {
  const env = options.env || process.env;
  const explicitBaseUrl = Boolean(config.baseUrl || env.ZAI_BASE_URL);
  const codingPlan = readOpenCodeZaiCodingPlanConfig(options);
  let apiKey = sanitizeApiKey(config.apiKey) || sanitizeApiKey(env.ZAI_API_KEY);
  let baseUrl = config.baseUrl || env.ZAI_BASE_URL || '';
  let source = apiKey ? 'zai-api' : 'placeholder';

  if (!explicitBaseUrl && codingPlan?.apiKey) {
    if (!apiKey || apiKey === codingPlan.apiKey) {
      apiKey = apiKey || codingPlan.apiKey;
      baseUrl = codingPlan.baseUrl;
      source = codingPlan.source;
    }
  }

  return {
    ...config,
    apiKey,
    baseUrl: baseUrl || DEFAULT_BASE_URL,
    authSource: source,
  };
}

function createZaiProvider(config = {}) {
  const resolvedConfig = resolveZaiProviderConfig(config);
  const { apiKey, baseUrl, thinking } = resolvedConfig;

  let _client;
  function client() {
    if (!_client) {
      // No key against Z.AI's own endpoint is never a real route. A
      // custom baseUrl (ZAI_BASE_URL / the coding-plan endpoint / CTM proxy) keeps
      // the 'placeholder' path exactly as before — including source 'placeholder'.
      if (!apiKey && (!baseUrl || baseUrl === DEFAULT_BASE_URL)) {
        const { ProviderCredentialMissingError } = require('./identity-route-fallback');
        throw new ProviderCredentialMissingError('zai');
      }
      const OpenAI = require('openai');
      _client = new OpenAI({
        apiKey: apiKey || 'placeholder',
        baseURL: baseUrl || DEFAULT_BASE_URL,
      });
    }
    return _client;
  }

  return {
    type: 'zai',
    baseUrl,
    authSource: resolvedConfig.authSource,

    async chat({ model, messages, tools, system, maxTokens, temperature, signal, promptCache, sessionId, thinking: thinkingOverride, reasoningEffort } = {}) {
      const t0 = Date.now();
      const targetModel = model || DEFAULT_MODEL;

      const converted = messagesToOpenAI(messages || []);
      if (system) {
        const systemText = flattenSystemPrompt(system);
        converted.unshift({ role: 'system', content: systemText });
      }

      let params = {
        model: targetModel,
        messages: converted,
      };

      if (tools && tools.length > 0) {
        params.tools = toOpenAI(tools);
      }
      if (maxTokens != null) {
        params.max_tokens = maxTokens;
      }
      if (temperature != null) {
        params.temperature = temperature;
      }
      if (promptCache) {
        params = applyPromptCache(params, 'openai', sessionId || targetModel);
      }

      const resolvedThinking = normalizeThinkingMode(
        reasoningEffort === 'off' ? 'disabled' : (reasoningEffort === 'on' ? 'enabled'
          : (thinkingOverride !== undefined ? thinkingOverride : thinking))
      );
      if (resolvedThinking) {
        params.extra_body = {
          ...(params.extra_body || {}),
          thinking: { type: resolvedThinking },
        };
      }

      const raw = await client().chat.completions.create(params, {
        ...(signal ? { signal } : {}),
      });

      const latencyMs = Date.now() - t0;
      const normalized = responseFromOpenAI(raw);
      const reasoning = raw?.choices?.[0]?.message?.reasoning_content;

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
        model: raw.model || targetModel,
        provider: 'zai',
        reasoningContent: reasoning && typeof reasoning === 'string' ? reasoning : null,
        reasoningVisibility: reasoning && typeof reasoning === 'string' ? 'raw' : 'unknown',
        raw,
      };
    },

    async listModels(options = {}) {
      const exact = Boolean(options.exact || options.liveOnly);
      if (isPlaceholderApiKey(apiKey)) return exact ? [] : FALLBACK_MODELS;
      try {
        const response = await client().models.list();
        const seen = new Set();
        const raw = [];
        for await (const m of response) {
          const id = m.id;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          raw.push({ id, name: modelNameFromId(id) });
        }
        const models = filterToSupportedModels('zai', raw);
        return models.length > 0 ? models : FALLBACK_MODELS;
      } catch (err) {
        if (exact) throw err;
        console.warn('[zai] Failed to list models from API, using fallback:', err.message);
        return FALLBACK_MODELS;
      }
    },
  };
}

module.exports = {
  createZaiProvider: guardProviderFactory(createZaiProvider),
  DEFAULT_BASE_URL,
  CODING_PLAN_BASE_URL,
  DEFAULT_MODEL,
  readOpenCodeZaiCodingPlanConfig,
  resolveZaiProviderConfig,
};
