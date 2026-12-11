'use strict';

const { randomUUID } = require('node:crypto');
const { createClient } = require('../../llm/client');
const { heuristicScore } = require('./evaluator');
const { scoreTraitsDetailed, TRAIT_MATCHERS, UNSCORABLE_TRAITS } = require('./benchmarks');
const { brainWrite } = require('../../loops/brain-write');

// runHeadToHead takes `brain` via a caller-supplied
// parameter (its own unit tests pass a lightweight mock) — route through
// brainWrite only when the caller's `brain` IS the real singleton.
const _realBrain = require('../../brain');
function _write(brain, method, ...args) {
  return brain === _realBrain ? brainWrite(method, ...args) : brain[method](...args);
}

// ============================================================
// Concurrency limiter (inline, no external dependency)
// ============================================================

function pLimit(concurrency) {
  let active = 0;
  const queue = [];
  function next() {
    if (queue.length > 0 && active < concurrency) queue.shift()();
  }
  return function limit(fn) {
    return new Promise((resolve, reject) => {
      queue.push(() => {
        active++;
        fn().then(resolve, reject).finally(() => {
          active--;
          next();
        });
      });
      next();
    });
  };
}

// ============================================================
// Cost estimation
// ============================================================

const COST_TABLE = {
  // Per-model costs ($/1M tokens)
  'claude-opus-4-6':          { input: 5.0,  output: 25.0 },
  'claude-sonnet-4-6':        { input: 3.0,  output: 15.0 },
  'claude-haiku-4-5-20251001': { input: 0.25, output: 1.25 },
  'claude-haiku-4-5':         { input: 0.25, output: 1.25 },
  // OpenAI GPT-5.x uses the provider-level fallback until the pricing sync
  // records exact per-model rates.
  'gemini-2.5-pro':           { input: 2.0,  output: 12.0 },
  'gemini-2.5-flash':         { input: 0.08, output: 0.30 },
  // DeepSeek V4 - OpenAI-compatible API, $/1M tokens.
  'deepseek-v4-flash':        { input: 0.14,  output: 0.28 },
  'deepseek-v4-pro':          { input: 1.74,  output: 3.48 },
  // Moonshot / Kimi - OpenAI-compatible API, $/1M tokens.
  'kimi-k2.6':                 { input: 0.95,  output: 4.00 },
  'kimi-k2.5':                 { input: 0.60,  output: 3.00 },
  'kimi-k2-0905-preview':      { input: 0.60,  output: 2.50 },
  // Local models = free
  'gemma4:e4b':               { input: 0,    output: 0 },
  'gemma4:26b':               { input: 0,    output: 0 },
  'qwen2.5:7b-instruct-q4_K_M': { input: 0, output: 0 },
  // Provider-level fallbacks (for backward compat)
  anthropic: { input: 3.0,  output: 15.0 },
  openai:    { input: 2.0,  output: 10.0 },
  google:    { input: 1.5,  output: 8.0 },
  deepseek:  { input: 0.30, output: 0.60 },
  moonshot:  { input: 0.95, output: 4.00 },
  ollama:    { input: 0,    output: 0 },
  mlx:       { input: 0,    output: 0 },
};

/**
 * Estimate cost in dollars for a provider call.
 * @param {{ inputTokens: number, outputTokens: number }} usage
 * @param {string} providerType
 * @param {string} [model] - Optional model ID for per-model cost lookup
 * @returns {number}
 */
function estimateProviderCost(usage, providerType, model) {
  if (!usage) return 0;
  // Check model-specific rates first, then fall back to provider type
  const rates = (model && COST_TABLE[model]) || COST_TABLE[providerType] || COST_TABLE.anthropic;
  const inputCost = ((usage.inputTokens || 0) / 1_000_000) * rates.input;
  const outputCost = ((usage.outputTokens || 0) / 1_000_000) * rates.output;
  return Math.round((inputCost + outputCost) * 1_000_000) / 1_000_000;
}

// ============================================================
// Provider discovery
// ============================================================

/**
 * Discover all configured and credentialed providers from brain's model registry.
 * @param {Object} brain
 * @returns {Array<{ provider: string, model: string, apiKey: string|null, baseUrl: string|null, registryId: string }>}
 */
function getAvailableProviders(brain) {
  const models = brain.listAllModels();
  const results = [];
  const seen = new Set();

  for (const m of models) {
    if (!m.enabled) continue;
    const provider = brain.getModelProvider(m.provider_id);
    if (!provider || !provider.enabled) continue;

    // Ollama/mlx don't need API keys
    const needsKey = provider.type !== 'ollama' && provider.type !== 'mlx';
    if (needsKey && !provider.api_key_encrypted) continue;

    const key = `${provider.type}:${m.model_id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    results.push({
      provider: provider.type,
      model: m.model_id,
      apiKey: provider.api_key_encrypted || null,
      baseUrl: provider.base_url || null,
      registryId: m.id,
    });
  }

  return results;
}

// ============================================================
// Trait matching
// ============================================================

function traitScore(response, expectedTraits) {
  if (!expectedTraits || expectedTraits.length === 0) return null;
  const text = String(response || '').toLowerCase();
  let matched = 0;
  let scored = 0;

  const knownTraits = [];
  for (const trait of expectedTraits) {
    if (UNSCORABLE_TRAITS.has(trait)) continue;
    if (TRAIT_MATCHERS[trait]) {
      knownTraits.push(trait);
      continue;
    }
    scored++;
    if (text.includes(String(trait).toLowerCase())) matched++;
  }

  if (knownTraits.length > 0) {
    const detail = scoreTraitsDetailed(response, knownTraits);
    matched += detail.matched.length;
    scored += detail.scoredCount;
  }

  return scored > 0 ? matched / scored : 0;
}

// ============================================================
// Head-to-head runner
// ============================================================

/**
 * Run head-to-head evaluation across multiple providers.
 *
 * @param {Object} brain - Brain module for DB access
 * @param {Object} options
 * @param {Array|string} options.prompts - Array of { prompt, taskType, expectedTraits? } or single prompt string
 * @param {Array} [options.providers] - Provider filter; if omitted, use all from getAvailableProviders
 * @param {Function} [options.judgeFn] - LLM judge: (prompt, response, taskType) => { score, reasoning }
 * @param {number} [options.concurrency=3] - Max parallel provider calls
 * @param {Function} [options.clientFactory] - Override createClient (for testing)
 * @returns {Promise<{ runId: string, results: Array, leaderboard: Array }>}
 */
async function runHeadToHead(brain, options = {}) {
  const runId = randomUUID();
  const concurrency = options.concurrency || 3;
  const limit = pLimit(concurrency);
  const factory = options.clientFactory || createClient;

  // Normalize prompts
  let prompts = options.prompts;
  if (typeof prompts === 'string') {
    prompts = [{ prompt: prompts, taskType: 'chat' }];
  }
  if (!Array.isArray(prompts) || prompts.length === 0) {
    return { runId, results: [], leaderboard: [] };
  }

  // Resolve providers
  const providers = options.providers || getAvailableProviders(brain);
  if (providers.length === 0) {
    return { runId, results: [], leaderboard: [] };
  }

  const allResults = [];

  for (const item of prompts) {
    const prompt = typeof item === 'string' ? item : item.prompt;
    const taskType = (typeof item === 'object' && item.taskType) || 'chat';
    const expectedTraits = (typeof item === 'object' && item.expectedTraits) || null;

    const providerPromises = providers.map((prov) =>
      limit(async () => {
        const start = Date.now();
        try {
          const client = factory(prov.provider, {
            apiKey: prov.apiKey,
            baseUrl: prov.baseUrl,
          });

          const response = await client.chat({
            model: prov.model,
            messages: [{ role: 'user', content: prompt }],
            maxTokens: 4096,
          });

          const latencyMs = Date.now() - start;
          const content = typeof response.content === 'string'
            ? response.content
            : (response.text || JSON.stringify(response.content));

          const usage = response.usage || {};

          // Score independently (no reference/primary response)
          const hScore = heuristicScore(null, content, taskType);
          const tScore = traitScore(content, expectedTraits);
          let judgeResult = null;
          if (options.judgeFn) {
            try {
              judgeResult = await options.judgeFn(prompt, content, taskType);
            } catch (_) {
              judgeResult = null;
            }
          }

          const judgeScore = judgeResult ? Math.min(1, (judgeResult.score || 0) / 10) : null;

          // Composite: weighted average of available scores
          const components = [];
          components.push({ score: hScore, weight: 1.0 });
          if (tScore !== null) components.push({ score: tScore, weight: 1.5 });
          if (judgeScore !== null) components.push({ score: judgeScore, weight: 2.0 });

          const totalWeight = components.reduce((s, c) => s + c.weight, 0);
          const composite = Math.round(
            (components.reduce((s, c) => s + c.score * c.weight, 0) / totalWeight) * 1000
          ) / 1000;

          const inputTokens = usage.input_tokens || usage.inputTokens || usage.input || 0;
          const outputTokens = usage.output_tokens || usage.outputTokens || usage.output || 0;

          const cost = estimateProviderCost(
            { inputTokens, outputTokens },
            prov.provider,
            prov.model
          );

          // Store in brain if insertModelEvaluation is available
          if (brain.insertModelEvaluation && prov.registryId) {
            try {
              await _write(brain, 'insertModelEvaluation', {
                modelRegistryId: prov.registryId,
                taskType,
                qualityScore: composite,
                latencyMs,
                inputTokens,
                outputTokens,
                costEstimate: cost,
                wasSelected: false,
                quorumId: runId,
              });
            } catch (_) {
              /* expected: brain.insertModelEvaluation writes the model_evaluations history row;
                 it throws on a write-locked brain or a registryId whose foreign key no longer
                 resolves. The scored comparison is returned to the caller immediately below and
                 is what the head-to-head report is built from, so only the stored history — and
                 therefore this quorum's contribution to the promoter's trend — is lost. */
            }
          }

          return {
            runId,
            provider: prov.provider,
            model: prov.model,
            registryId: prov.registryId,
            prompt,
            taskType,
            content,
            scores: {
              heuristic: hScore,
              trait: tScore,
              judge: judgeScore,
              composite,
            },
            latencyMs,
            cost,
            genTokPerSec: usage.genTokPerSec || null,
            error: null,
          };
        } catch (err) {
          return {
            runId,
            provider: prov.provider,
            model: prov.model,
            registryId: prov.registryId,
            prompt,
            taskType,
            content: null,
            scores: { heuristic: 0, trait: null, judge: null, composite: 0 },
            latencyMs: Date.now() - start,
            cost: 0,
            error: err.message,
          };
        }
      })
    );

    const promptResults = await Promise.all(providerPromises);
    allResults.push(...promptResults);
  }

  const leaderboard = buildLeaderboard(allResults);
  return { runId, results: allResults, leaderboard };
}

// ============================================================
// Leaderboard
// ============================================================

/**
 * Build a leaderboard from head-to-head results.
 * @param {Array} results - Per-prompt per-provider results from runHeadToHead
 * @returns {Array<{ provider: string, model: string, avgComposite: number, avgLatencyMs: number, totalCost: number, runs: number, errors: number, rank: number }>}
 */
function buildLeaderboard(results) {
  const byKey = {};

  for (const r of results) {
    const key = `${r.provider}:${r.model}`;
    if (!byKey[key]) {
      byKey[key] = {
        provider: r.provider,
        model: r.model,
        totalComposite: 0,
        totalLatency: 0,
        totalCost: 0,
        runs: 0,
        errors: 0,
      };
    }
    const entry = byKey[key];
    entry.runs++;
    if (r.error) {
      entry.errors++;
    } else {
      entry.totalComposite += r.scores.composite;
      entry.totalLatency += r.latencyMs;
    }
    entry.totalCost += r.cost;
  }

  const entries = Object.values(byKey).map((e) => {
    const successRuns = e.runs - e.errors;
    return {
      provider: e.provider,
      model: e.model,
      avgComposite: successRuns > 0
        ? Math.round((e.totalComposite / successRuns) * 1000) / 1000
        : 0,
      avgLatencyMs: successRuns > 0
        ? Math.round(e.totalLatency / successRuns)
        : 0,
      totalCost: Math.round(e.totalCost * 1_000_000) / 1_000_000,
      runs: e.runs,
      errors: e.errors,
    };
  });

  // Sort by composite score descending, then by latency ascending as tiebreaker
  entries.sort((a, b) => {
    if (b.avgComposite !== a.avgComposite) return b.avgComposite - a.avgComposite;
    return a.avgLatencyMs - b.avgLatencyMs;
  });

  // Assign ranks
  entries.forEach((e, i) => { e.rank = i + 1; });

  return entries;
}

module.exports = {
  pLimit,
  estimateProviderCost,
  getAvailableProviders,
  traitScore,
  runHeadToHead,
  buildLeaderboard,
};
