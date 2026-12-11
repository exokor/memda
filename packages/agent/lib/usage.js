'use strict';

// Shared token-usage helpers for the Memda coding agent and chat, so both surfaces
// produce the SAME numbers (context occupancy, cumulative tokens, cost) and persist
// usage the way Claude Code records it in its session JSONL (per-assistant-message
// `message.usage` + `message.model`). See docs/architecture.md.
//
// Two distinct numbers callers care about:
//   - context occupancy = the last turn's full prompt size (input + cache_read +
//     cache_creation) ≈ how full the window is (predicts compaction).
//   - cumulative tokens / cost = summed across turns (predicts spend).

const {
  fallbackRatesFor,
} = require('@memda/shared/model-pricing');
const {
  normalizeTokenUsage,
  priceTokenUsage,
} = require('@memda/shared/usage-contract');
const { resolveFactsCore } = require('./model-facts-core');

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Normalize a raw provider usage object (Anthropic `input_tokens`/`cache_*`, or
// OpenAI `prompt_tokens`/`completion_tokens`, or Memda's normalized
// `{input,output,cacheRead,cacheWrite}`) into a Claude-Code-parity shape.
function normalizeUsage(rawUsage, { model, provider } = {}) {
  const raw = rawUsage && typeof rawUsage === 'object' ? rawUsage : {};
  const providerType = String(provider || raw.modelProvider || raw.provider || '').toLowerCase();
  const shape = providerType.includes('anthropic')
    && (Object.hasOwn(raw, 'input_tokens') || Object.hasOwn(raw, 'cache_read_input_tokens')) ? 'anthropic'
    : (providerType.includes('openai') || providerType.includes('codex'))
      && (Object.hasOwn(raw, 'input_tokens') || Object.hasOwn(raw, 'prompt_tokens')) ? 'openai'
      : Object.hasOwn(raw, 'prompt_tokens') || Object.hasOwn(raw, 'completion_tokens') ? 'openai'
        : undefined;
  const canonical = normalizeTokenUsage(raw, { provider: providerType, shape });
  const cacheSeparatedInput = canonical._applicability.exclusive_input
    || (canonical._shape === 'memda' && (Object.hasOwn(raw, 'cacheRead') || Object.hasOwn(raw, 'cacheWrite')));
  const input = cacheSeparatedInput
    ? canonical.input_total === null ? null : canonical.input_total - canonical.cache_read_input - canonical.cache_write_input
    : canonical.input_total;
  const output = canonical.output_total;
  const cacheRead = canonical.cache_read_input;
  const cacheWrite = canonical.cache_write_input;
  const inputIncludesCache = !cacheSeparatedInput;
  const total = canonical.input_total === null || output === null ? null : canonical.input_total + output;
  return {
    model: model || raw.model || '',
    modelProvider: provider || '',
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: cacheWrite,
    cache_read_input_tokens: cacheRead,
    reasoning_output_tokens: canonical.reasoning_output,
    accepted_prediction_output_tokens: canonical.accepted_prediction_output,
    rejected_prediction_output_tokens: canonical.rejected_prediction_output,
    total_tokens: total,
    input_includes_cache: inputIncludesCache,
    output_includes_reasoning: true,
    service_tier: raw.service_tier || null,
    canonical_usage: canonical,
    usageProvided: canonical.valid && (canonical.input_total !== null || canonical.output_total !== null),
  };
}

// The full prompt size of the most recent turn = how full the context window is.
// Accepts either a raw provider usage object or Memda's normalized `{input,...}`
// (where `input` already includes cache_read + cache_creation).
function contextOccupancy(rawUsage, options = {}) {
  return normalizeUsage(rawUsage, options).canonical_usage.input_total;
}

// The one resolver's context
// window, keyed by model id alone (no provider override lookup — callers that
// have a providerId/registryRow use resolveContextCapacity below instead).
// Never returns a bundled-catalog guess; unknown is null.
// `brainArg` is an optional injected brain (matching resolveModelFacts's own
// DI param) — every production caller omits it (the resolver's own lazy
// require('../brain') applies); tests inject a fake object so this stays a
// hermetic unit test with no real DB.
function contextWindowFor(model, provider, brainArg) {
  const id = String(model || '');
  if (!id) return null;
  try {
    const { resolveModelFacts } = require('./model-facts');
    return resolveModelFacts({ modelId: id, providerId: provider, brain: brainArg }).contextWindow;
  } catch { /* resolver optional (brain may not be initialized in isolated clients) */ }
  return null;
}

// Explicit arg wins outright (verified, source 'explicit' unless the
// caller already attributes a source); otherwise the one resolver
// (resolveModelFacts, given whatever providerId/registryRow the caller has);
// otherwise unknown. The `providerClient.*` 11-candidate list is gone — no
// provider client sets those fields (verified by grep across packages/agent/llm/).
// `brain` (optional) is the same injected-brain DI resolveModelFacts itself
// supports — omitted by every production caller.
function resolveContextCapacity({ model, provider, providerClient, providerId, registryRow, contextWindow, contextWindowSource, brain } = {}) {
  const explicit = num(contextWindow);
  if (explicit) return { tokens: explicit, verified: true, source: contextWindowSource || 'explicit' };
  try {
    const { resolveModelFacts } = require('./model-facts');
    const facts = resolveModelFacts({
      modelId: model,
      providerId: providerId || providerClient?.providerId || providerClient?.provider_id || provider,
      registryRow,
      brain,
    });
    if (facts.contextWindow != null && facts.contextWindow > 0) {
      return { tokens: facts.contextWindow, verified: true, source: facts.source.context };
    }
  } catch { /* resolver optional (brain may not be initialized in isolated clients) */ }
  return { tokens: null, verified: false, source: 'unknown' };
}

// Cost in USD for a single turn's usage, applying Anthropic cache discounts
// (cache read 0.1x, cache write 1.25x) and preferring the brain model registry's
// price, then a fallback table. Mirrors the prior inline coding-agent math.
function costDetailsFor(usage, model, provider, {
  brain, providerId, modelRegistryId, registryRow,
} = {}) {
  const canonical = normalizeUsage(usage, { model, provider }).canonical_usage;
  let rates = null;
  let rateBasis = 'unknown';
  // This pure adapter never opens the brain itself. Owner-side callers can
  // inject its read facade, which preserves registry-route -> facts precedence
  // without turning a display/pricing helper into a daemon DB reader.
  let route = registryRow || null;
  if (!route && brain?.findModelRegistryForUsage) {
    try {
      route = brain.findModelRegistryForUsage({ providerType: provider, providerId, modelId: model, modelRegistryId }) || null;
    } catch { /* defensive optional read */ }
  }
  if (brain?.getModelFacts) {
    const facts = resolveFactsCore({ modelId: model, overrideRow: route, getFactRow: brain.getModelFacts });
    if (Object.values(facts.cost).some((value) => value !== null) || route) {
      rates = {
        ...facts.cost,
        cacheWrite5m: route?.cost_per_1m_cache_write_5m ?? route?.cost_per_1m_cache_write_5m_input,
        cacheWrite1h: route?.cost_per_1m_cache_write_1h ?? route?.cost_per_1m_cache_write_1h_input,
      };
      rateBasis = facts.source.cost;
    }
  }
  if (!rates) {
    const fallback = fallbackRatesFor(model, { providerType: provider });
    if (fallback) {
      rates = { input: fallback.input, output: fallback.output, cacheRead: fallback.cacheRead, cacheWrite: fallback.cacheWrite };
      rateBasis = fallback.source || 'list_price_fallback';
    }
  }
  // A reported TTL partition that equals the measured total proves the other
  // partition is zero. This is deduction from two measurements, not a default
  // for an absent provider counter; it lets the shared pricer use the known
  // TTL tariff without requesting an irrelevant one.
  const pricingCanonical = { ...canonical };
  if (canonical.cache_write_input !== null
    && canonical.cache_write_1h_input !== null
    && canonical.cache_write_input === canonical.cache_write_1h_input
    && canonical.cache_write_5m_input === null) pricingCanonical.cache_write_5m_input = 0;
  if (canonical.cache_write_input !== null
    && canonical.cache_write_5m_input !== null
    && canonical.cache_write_input === canonical.cache_write_5m_input
    && canonical.cache_write_1h_input === null) pricingCanonical.cache_write_1h_input = 0;
  const priced = priceTokenUsage(pricingCanonical, rates || {});
  return { ...priced, recordedRateBasis: rateBasis };
}

function costFor(usage, model, provider) {
  return costDetailsFor(usage, model, provider).cost_usd;
}

// Build the snapshot the UI consumes (per-session + top-bar counters).
// `brain` (optional): the same injected-brain DI
// contextWindowFor/resolveModelFacts already support — omitted by every
// production caller (they resolve through the real singleton), but lets a
// test prove "unknown -> suppressed" / "known via facts -> verified"
// deterministically against an explicit fake brain instead of depending on
// whatever ambient brain state (or lack of one) the test process happens
// to have.
function usageSnapshot({
  rawUsage, cumulativeInput, cumulativeOutput, costUsd, model, provider,
  contextWindow, contextWindowSource, providerId,
  compactionGeneration = 0, observedAt, brain,
} = {}) {
  const contextTokens = rawUsage ? contextOccupancy(rawUsage, { model, provider }) : null;
  const explicitWindow = num(contextWindow);
  // Never resolve the model's facts when the caller already supplied a
  // window — an explicit number always wins, no bypass lookup needed.
  const factsWindow = explicitWindow ? null : contextWindowFor(model, provider, brain);
  const contextMax = explicitWindow || factsWindow || null;
  // capacityVerified is a function of SOURCE only —
  // the caller-supplied contextWindowVerified boolean this function used to
  // accept was already dead (never read below) and is deleted; an explicit
  // window recorded with source 'floor' (the resolver's own floor fallback)
  // must never read as verified, only 'unknown'/'floor' are unverified.
  const resolvedSource = contextWindowSource || (explicitWindow ? 'explicit' : (factsWindow ? 'model-facts' : 'unknown'));
  const capacityVerified = resolvedSource !== 'unknown' && resolvedSource !== 'floor';
  const contextPct = capacityVerified && contextMax && contextTokens !== null
    ? Math.round((contextTokens / contextMax) * 100)
    : null;
  return {
    snapshotVersion: 1,
    modelRouteId: [provider, providerId, model].filter(Boolean).join(':'),
    observedAt: observedAt || new Date().toISOString(),
    model: model || '',
    provider: provider || '',
    contextTokens,
    contextMax: contextMax || null,
    contextPct,
    overflowTokens: contextMax && contextTokens !== null ? Math.max(0, contextTokens - contextMax) : 0,
    capacityVerified,
    windowSource: resolvedSource,
    suppressPct: !capacityVerified || !contextMax,
    exact: contextTokens !== null,
    capacity: {
      advertisedTokens: contextMax,
      effectiveTokens: contextMax,
      source: resolvedSource,
      verified: capacityVerified,
    },
    occupancy: {
      residentTokens: contextTokens,
      usedPct: contextPct,
      source: 'provider-native',
      exact: contextTokens !== null,
    },
    compaction: { generation: Math.max(0, Math.round(Number(compactionGeneration) || 0)) },
    cumulativeTokens: num(cumulativeInput) + num(cumulativeOutput),
    cumulativeInput: num(cumulativeInput),
    cumulativeOutput: num(cumulativeOutput),
    cacheRead: num(rawUsage?.cacheRead ?? rawUsage?.cache_read_input_tokens),
    cacheWrite: num(rawUsage?.cacheWrite ?? rawUsage?.cache_creation_input_tokens),
    costUsd: Number.isFinite(costUsd) ? costUsd : null,
  };
}

module.exports = {
  normalizeUsage,
  contextOccupancy,
  contextWindowFor,
  resolveContextCapacity,
  costFor,
  costDetailsFor,
  usageSnapshot,
};
