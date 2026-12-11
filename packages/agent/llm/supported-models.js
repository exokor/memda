'use strict';

// model-facts-core.js's
// canonicalModelFactsId/resolveFactsCore have zero requires of brain/* or
// lib/model-facts.js, so this module can require it directly at load time
// with no cycle risk (this module IS required directly by brain.js, so it
// could never require lib/model-facts.js itself here — that module
// requires '../brain' back, which would close a real module-graph cycle).
const modelFactsCore = require('../lib/model-facts-core');

const SUPPORTED_MODEL_CATALOG = Object.freeze({
  anthropic: Object.freeze([
    {
      id: 'claude-fable-5',
      name: 'Claude Fable 5',
      capabilities: Object.freeze({ chat: true, vision: true, tools: true, streaming: true, reasoning: true, code: true }),
    },
    {
      id: 'claude-opus-5',
      name: 'Claude Opus 5',
      capabilities: Object.freeze({ chat: true, vision: true, tools: true, streaming: true, reasoning: true, code: true }),
    },
    {
      id: 'claude-sonnet-5',
      name: 'Claude Sonnet 5',
      capabilities: Object.freeze({ chat: true, vision: true, tools: true, streaming: true, reasoning: true, code: true }),
    },
    {
      id: 'claude-haiku-5',
      name: 'Claude Haiku 5',
      capabilities: Object.freeze({ chat: true, vision: true, tools: true, streaming: true, reasoning: true, code: true }),
    },
    {
      id: 'claude-opus-4-7',
      name: 'Claude Opus 4.7',
      capabilities: Object.freeze({ chat: true, vision: true, tools: true, streaming: true, reasoning: true, code: true }),
    },
    {
      id: 'claude-opus-4-6',
      name: 'Claude Opus 4.6',
      capabilities: Object.freeze({ chat: true, vision: true, tools: true, streaming: true, reasoning: true, code: true }),
    },
    {
      id: 'claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      capabilities: Object.freeze({ chat: true, vision: true, tools: true, streaming: true, reasoning: true, code: true }),
    },
    {
      id: 'claude-haiku-4-5-20251001',
      name: 'Claude Haiku 4.5',
      capabilities: Object.freeze({ chat: true, vision: true, tools: true, streaming: true, code: true }),
    },
  ]),
  openai: Object.freeze([
    {
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'reasoning', 'code']),
    },
    {
      id: 'gpt-5.4',
      name: 'GPT-5.4',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'reasoning', 'code']),
    },
    {
      id: 'gpt-5.4-mini',
      name: 'GPT-5.4 Mini',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'reasoning', 'code']),
    },
    {
      id: 'gpt-5.3-codex',
      name: 'GPT-5.3 Codex',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code']),
    },
  ]),
  google: Object.freeze([
    {
      id: 'gemini-2.5-pro',
      name: 'Gemini 2.5 Pro',
      capabilities: Object.freeze(['chat', 'code', 'tools', 'reasoning', 'vision']),
    },
    {
      id: 'gemini-2.5-flash',
      name: 'Gemini 2.5 Flash',
      capabilities: Object.freeze(['chat', 'code', 'tools', 'vision']),
    },
  ]),
  deepseek: Object.freeze([
    {
      id: 'deepseek-v4-pro',
      name: 'DeepSeek V4 Pro',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code']),
    },
    {
      id: 'deepseek-v4-flash',
      name: 'DeepSeek V4 Flash',
      capabilities: Object.freeze(['chat', 'tools', 'code']),
    },
  ]),
  moonshot: Object.freeze([
    {
      id: 'kimi-k2.6',
      name: 'Kimi K2.6',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'reasoning', 'code', 'streaming', 'json']),
    },
    {
      id: 'kimi-k2.5',
      name: 'Kimi K2.5',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'reasoning', 'code', 'streaming', 'json']),
    },
    {
      id: 'kimi-k2-turbo-preview',
      name: 'Kimi K2 Turbo Preview',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'kimi-k2-thinking',
      name: 'Kimi K2 Thinking',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'kimi-k2-thinking-turbo',
      name: 'Kimi K2 Thinking Turbo',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'kimi-k2-0905-preview',
      name: 'Kimi K2 0905 Preview',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'moonshot-v1-128k',
      name: 'Moonshot V1 128K',
      capabilities: Object.freeze(['chat', 'tools', 'code', 'streaming']),
    },
    {
      id: 'moonshot-v1-32k',
      name: 'Moonshot V1 32K',
      capabilities: Object.freeze(['chat', 'tools', 'code', 'streaming']),
    },
    {
      id: 'moonshot-v1-8k',
      name: 'Moonshot V1 8K',
      capabilities: Object.freeze(['chat', 'tools', 'code', 'streaming']),
    },
    {
      id: 'moonshot-v1-128k-vision-preview',
      name: 'Moonshot V1 128K Vision Preview',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'streaming']),
    },
    {
      id: 'moonshot-v1-32k-vision-preview',
      name: 'Moonshot V1 32K Vision Preview',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'streaming']),
    },
    {
      id: 'moonshot-v1-8k-vision-preview',
      name: 'Moonshot V1 8K Vision Preview',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'streaming']),
    },
  ]),
  zai: Object.freeze([
    {
      id: 'glm-5.2',
      name: 'GLM-5.2',
      capabilities: Object.freeze(['chat', 'tools', 'vision', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-5.1',
      name: 'GLM-5.1',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-5',
      name: 'GLM-5',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-5-code',
      name: 'GLM-5 Code',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-5-turbo',
      name: 'GLM-5 Turbo',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-4.7',
      name: 'GLM-4.7',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-4.6',
      name: 'GLM-4.6',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-4.5',
      name: 'GLM-4.5',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-4.5-air',
      name: 'GLM-4.5 Air',
      capabilities: Object.freeze(['chat', 'tools', 'reasoning', 'code', 'streaming']),
    },
    {
      id: 'glm-4.5-flash',
      name: 'GLM-4.5 Flash',
      capabilities: Object.freeze(['chat', 'tools', 'code', 'streaming']),
    },
  ]),
  // Decide-only (TypeSafe System One): no chat, tools or code, so no chat,
  // coding or fallback ranking can offer these.
  typesafe: Object.freeze([
    { id: 'jev-latest', name: 'jev (latest)', capabilities: Object.freeze(['decide']) },
    { id: 'jev-1.13', name: 'jev 1.13', capabilities: Object.freeze(['decide']) },
  ]),
  ollama: Object.freeze([
    {
      id: 'gemma4:e4b-it-qat',
      name: 'Gemma 4 E4B IT QAT',
      capabilities: Object.freeze(['chat', 'code', 'tools', 'reasoning']),
    },
    {
      id: 'gemma4:e4b',
      name: 'Gemma 4 E4B',
      capabilities: Object.freeze(['chat', 'code', 'tools', 'reasoning']),
    },
    {
      id: 'gemma4:26b',
      name: 'Gemma 4 26B',
      capabilities: Object.freeze(['chat', 'code', 'tools', 'reasoning']),
    },
  ]),
});

function cloneModel(model) {
  return {
    ...model,
    capabilities: Array.isArray(model.capabilities)
      ? [...model.capabilities]
      : { ...(model.capabilities || {}) },
  };
}

function supportedModelsForProvider(providerType) {
  const key = String(providerType || '').toLowerCase();
  return (SUPPORTED_MODEL_CATALOG[key] || []).map(cloneModel);
}

function supportedModelIdsForProvider(providerType) {
  return new Set(supportedModelsForProvider(providerType).map((model) => model.id));
}

function findSupportedModel(providerType, modelId) {
  const id = String(modelId || '');
  return supportedModelsForProvider(providerType).find((model) => model.id === id) || null;
}

// Merges model_facts onto each returned row. Every
// maxContextTokens/costPer1m* key was stripped out of SUPPORTED_MODEL_CATALOG itself (it
// is the picker allowlist only now — id/name/capabilities); this function's
// `live.* -> facts.* -> null` precedence is the only source of those numbers
// today. This used to take an optional `resolveFacts` DI
// param that six callers each passed lib/model-facts.js's resolveModelFacts
// into, and silently degraded to the static catalog when it was omitted —
// a resolver that's optional is a resolver a caller can forget. It now
// requires model-facts-core.js directly (zero requires of brain/* or
// lib/model-facts.js, so no cycle) and reaches brain through
// lib/brain-events.js's getBrainCapabilities() (see the require below) --
// lint/dependency-rules.json forbids packages/agent/llm/** from requiring
// packages/agent/brain.js directly (the SCC cut), so this is the
// one legal seam, not a raw `require('../brain')`. Live provider-reported
// metadata (`live.*`) still outranks the resolved facts — it is the most
// current data available, closer to "explicit" than a fact.
function filterToSupportedModels(providerType, listedModels = []) {
  const liveById = new Map();
  for (const model of listedModels || []) {
    const id = model && (model.id || model.model_id || model.modelId);
    if (id && !liveById.has(id)) liveById.set(id, model);
  }

  // lint/dependency-rules.json forbids packages/agent/llm/** -> packages/agent/brain.js
  // directly (the SCC cut) -- go through
  // lib/brain-events.js's getBrainCapabilities(), the one legal seam back
  // into brain.js, exactly like every other llm/*.js brain access. Read
  // defensively, matching llm/negative-cache.js and llm/provider-health-
  // state.js's own try/catch around this exact call: brain.js may never
  // have been required at all in a unit test that only exercises this
  // provider client against a mocked HTTP client -- that must degrade to
  // "no facts available" (null numbers, never a guess), never propagate up
  // and make the caller's outer try/catch swallow the whole listModels()
  // call as a network failure and fall back to the UNFILTERED catalog.
  let brain = null;
  try { brain = require('../lib/brain-events').getBrainCapabilities(); } catch { brain = null; /* expected: brain.js not loaded in this process */ }
  return supportedModelsForProvider(providerType)
    .filter((model) => liveById.has(model.id))
    .map((model) => {
      const live = liveById.get(model.id) || {};
      // Registry override rows are keyed `${providerId}:${modelId}`
      // (see lib/model-facts.js's own lookup), but none of this file's six
      // callers (zai.js, google.js, moonshot.js, openai.js, deepseek.js,
      // anthropic.js) carry a real providerId through their listModels()
      // closures -- only a static providerType literal ('anthropic',
      // 'openai', ...), which is not the same key space (a gateway/portkey
      // config can have multiple providerIds sharing one providerType).
      // Keying by type would silently miss the real override or, worse,
      // hit an unrelated provider's override row. No caller here has the real id,
      // so the override tier is
      // deleted outright -- facts tier only, never keyed by providerType.
      const facts = brain
        ? modelFactsCore.resolveFactsCore({
          modelId: model.id,
          getFactRow: (id) => {
            try { return brain.getModelFacts(id); } catch { return null; /* expected: defensive read */ }
          },
        })
        : {};
      return {
        ...model,
        maxContextTokens: live.maxContextTokens || live.max_context_tokens || facts.contextWindow || null,
        maxOutputTokens: live.maxOutputTokens || live.max_output_tokens || facts.maxOutputTokens || null,
        costPer1mInput: live.costPer1mInput ?? live.cost_per_1m_input ?? facts.cost?.input ?? null,
        costPer1mOutput: live.costPer1mOutput ?? live.cost_per_1m_output ?? facts.cost?.output ?? null,
      };
    });
}

module.exports = {
  SUPPORTED_MODEL_CATALOG,
  supportedModelsForProvider,
  supportedModelIdsForProvider,
  findSupportedModel,
  filterToSupportedModels,
};
