'use strict';

// The one write
// path llm/google.js and llm/ollama.js share for recording a provider's own
// reported context-window limit (Gemini's models.list() inputTokenLimit,
// Ollama's /api/ps context_length) into model_facts with source
// 'provider-api'. provider-api outranks litellm for context_window (see
// brain/models.js's upsertModelFacts ON CONFLICT guard) but never
// overwrites a 'manual' fact.
//
// lint/dependency-rules.json forbids packages/agent/llm/** from requiring
// packages/agent/brain.js directly (the SCC cut) — this goes through
// lib/brain-events.js's getBrainCapabilities(), the same legal seam every
// other llm/*.js write/read uses (see llm/client.js). model-facts-core.js has
// zero requires of brain/*, so it is safe to require directly for
// canonicalization.
const { canonicalModelFactsId } = require('../lib/model-facts-core');

function recordProviderApiContextWindow(modelId, contextWindow, { vendor } = {}) {
  const canonicalId = canonicalModelFactsId(modelId);
  const window = Number(contextWindow);
  if (!canonicalId || !Number.isFinite(window) || window <= 0) return false;
  let brain = null;
  try { brain = require('../lib/brain-events').getBrainCapabilities(); } catch { return false; /* expected: brain.js not loaded in this process (e.g. a unit test against a mocked HTTP client) */ }
  if (typeof brain.upsertModelFacts !== 'function') return false;
  try {
    // Preserve an existing fact row's other columns (vendor, costs) — this
    // call only ever carries a context_window; without reading the existing
    // row first, the ON CONFLICT UPDATE would blank vendor/cost to '' /NULL
    // for every field this write doesn't know about.
    const existing = typeof brain.getModelFacts === 'function' ? brain.getModelFacts(canonicalId) : null;
    brain.upsertModelFacts({
      model_id: canonicalId,
      vendor: vendor || existing?.vendor || '',
      context_window: window,
      max_output_tokens: existing?.max_output_tokens ?? null,
      cost_per_1m_input: existing?.cost_per_1m_input ?? null,
      cost_per_1m_output: existing?.cost_per_1m_output ?? null,
      cost_per_1m_cache_read: existing?.cost_per_1m_cache_read ?? null,
      cost_per_1m_cache_write: existing?.cost_per_1m_cache_write ?? null,
      source: 'provider-api',
      source_key: String(modelId || canonicalId),
      fetched_at: new Date().toISOString(),
    });
    return true;
  } catch {
    return false; // expected: a best-effort fact write must not fail the caller's listModels()/probeConnection() call
  }
}

module.exports = { recordProviderApiContextWindow };
