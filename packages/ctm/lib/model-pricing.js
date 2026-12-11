'use strict';

// CTM-side wrapper around the repo-shared pricing formula. CTM exact token
// summaries keep their UI-facing breakdown shape; this adapter normalizes that
// into the cost-engine shape without importing Memda runtime modules.
const {
  fallbackRatesFor,
  priceUsage,
  ratesFromRow,
} = require('@memda/shared/model-pricing');

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function _modelPricingKey(value) {
  return String(value || '').trim().toLowerCase();
}

function _modelCandidates(model) {
  const raw = _modelPricingKey(model);
  if (!raw) return [];
  const stripped = raw.replace(/@default$/, '');
  const split = stripped.includes(':') ? stripped.split(':').pop() : stripped;
  return Array.from(new Set([raw, stripped, split].filter(Boolean)));
}

function _providerCandidates(provider) {
  const key = _modelPricingKey(provider);
  if (!key || key === 'opencode') return [];
  if (key === 'codex') return ['codex', 'openai'];
  if (key === 'claude') return ['claude', 'anthropic'];
  return [key];
}

// The rows from the pricing catalog that could price this (model, provider), in catalog order.
//
// This exists because the read-pool payload for computeSessionTokenUsage was carrying the ENTIRE
// pricing catalog, which `worker.postMessage()` structured-clones ON THE MAIN THREAD, once per
// session per broadcast tick, so the clone itself — not the work — dominated main-loop time in a
// live profile. The consumer only ever wants the FIRST matching row, so the
// caller can narrow first and ship a handful of rows instead of the whole catalog.
//
// _ratesFromPricingRows is defined in terms of this, so there is exactly ONE match predicate:
// narrowing then matching cannot diverge from matching the full list.
function narrowPricingRows(rows, { model = '', provider = '' } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return [];
  const providerKeys = _providerCandidates(provider);
  const candidates = _modelCandidates(model);
  if (!candidates.length) return [];
  const out = [];
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const rowProvider = _modelPricingKey(row.provider_type || row.providerType || row.provider);
    if (providerKeys.length && rowProvider && !providerKeys.includes(rowProvider)) continue;
    const rowKeys = _modelCandidates(row.model_id || row.modelId || row.name);
    const registryId = _modelPricingKey(row.id || row.model_registry_id || row.modelRegistryId);
    if (registryId) {
      rowKeys.push(registryId);
      if (registryId.includes(':')) rowKeys.push(registryId.split(':').pop());
    }
    if (!rowKeys.some((key) => candidates.includes(key))) continue;
    out.push(row);
  }
  return out;
}

function _ratesFromPricingRows(rows, { model = '', provider = '' } = {}) {
  for (const row of narrowPricingRows(rows, { model, provider })) {
    const rates = ratesFromRow(row, row.source || 'model_registry');
    if (rates) return rates;
  }
  return null;
}

// What a read-pool payload should carry instead of the whole catalog.
//
// Distinct from narrowPricingRows in ONE respect that matters: it preserves a null/non-array input
// as-is. The server passes `null` when cost accounting is off (CTM_AGENT_SESSION_COST=0) or the
// catalog has not loaded yet, and the consumer treats that differently from "loaded, but nothing
// matched" ([]). Collapsing null into [] would silently change which pricing fallback runs.
function narrowPricingRowsForPayload(rows, model, provider) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  return narrowPricingRows(rows, { model, provider });
}

function estimateCostFromBreakdown(breakdown, { model = '', provider = '', pricingRows = null } = {}) {
  if (!breakdown || typeof breakdown !== 'object') return null;
  const rates = _ratesFromPricingRows(pricingRows, { model, provider })
    || fallbackRatesFor(model, { providerType: provider });
  if (!rates) return null;
  const providerKey = String(provider || '').toLowerCase();
  const modelKey = String(model || '').toLowerCase();
  const cacheRead = num(breakdown.cacheRead);
  const cacheWrite = num(breakdown.cacheCreate);
  const rawInput = num(breakdown.input);
  const inputUncached = (providerKey === 'codex' || /^(gpt|o[1-9])/.test(modelKey))
    ? Math.max(0, rawInput - cacheRead)
    : rawInput;
  const priced = priceUsage({
    inputTokens: inputUncached,
    outputTokens: num(breakdown.output),
    cachedInputTokens: cacheRead,
    cacheWriteInputTokens: cacheWrite,
    reasoningOutputTokens: num(breakdown.reasoning),
  }, rates);
  if (!Number.isFinite(priced.costUsd) || priced.costUsd < 0) return null;
  return {
    costUsd: priced.costUsd,
    costSource: rates.source || 'list_price_fallback',
    costFormula: priced.costFormula,
  };
}

module.exports = {
  estimateCostFromBreakdown,
  narrowPricingRows,
  narrowPricingRowsForPayload,
  _ratesFromPricingRows,
};
