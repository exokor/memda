'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { decimalMultiply, canonicalRate, canonicalRateNumber } = require('./usage-pricing');

const CACHE_READ_MULTIPLIER = 0.1;
const CACHE_WRITE_MULTIPLIER = 1.25;

const MODEL_FACTS_SEED_PATH = path.join(__dirname, '..', 'agent', 'data', 'model-facts.seed.json');

// The rate fields a conditional-context tier may carry. A published
// tier is `{input_tokens_gt, <any of these>, ...}`; the threshold selects it from
// the call's INCLUSIVE input, and only the fields the source actually published are
// present.
const TIER_RATE_FIELDS = Object.freeze([
  'cost_per_1m_input', 'cost_per_1m_output', 'cost_per_1m_cache_read', 'cost_per_1m_cache_write',
]);

// An explicit resource ceiling on how many conditional
// regimes ONE row may declare. The current public catalog's 561-row snapshot tops out
// at one tier per model, so this is a design bound with a lot of headroom — it exists
// so a hostile/corrupt catalog cannot make a per-call selection scan an unbounded
// list. The ceiling is checked on the collection BEFORE anything is allocated or
// sorted, and an over-long list invalidates the whole collection (never "keep the
// first 16": a truncated tier list is a silently different price regime).
const MAX_PRICING_TIERS = 16;

function escapeRegExpLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A positive integer token threshold, or null. Accepts the numeric form the
// generator writes and the decimal-string form the IPC projection writes, but
// never a float, a 0, a negative, or a non-numeric placeholder.
function positiveIntegerOrNull(value) {
  const n = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null;
}

// A canonical non-negative decimal rate string, or null. `canonicalRate` is the
// repo's one exact-decimal form; a value that is present but not canonical is
// "unusable", never 0.
function canonicalRateOrNull(value) {
  if (value == null || value === '') return null;
  try {
    return canonicalRate(value);
  } catch {
    return null; // expected: a malformed catalog rate means this field is unavailable
  }
}

// The ONE validator every producer/consumer shares (the LiteLLM mapping, the seed
// loader, the fallback rows, the usage-tariff row projection, and the resolver's own
// reads), so a conditional regime means the same thing everywhere. Three outcomes,
// and they are NOT interchangeable:
//
//   undefined -> the row declares NO conditional regimes (`null`/`undefined`/`[]`).
//                It prices at its flat rates, exactly as before this feature existed.
//   Array     -> ALL declared regimes are valid and sanitized; the caller may select
//                from them. A valid regime may publish only SOME rate fields: an
//                omitted field is "not published for this regime" and the row's own
//                rate for it still applies (that is what LiteLLM's own cost util does
//                for an omitted above-threshold field). `explicit 0` survives as
//                `'0'` — a published rate, not an absence.
//   null      -> malformed conditional data. The WHOLE collection is invalid: an
//                invalid threshold, a present-but-non-canonical rate, a threshold-only
//                entry, a non-object entry, a non-array collection, a conflicting
//                duplicate threshold, or more than MAX_PRICING_TIERS entries. The
//                caller MUST reject the entire ROW (never strip the bad regimes and
//                keep its flat rates, which would turn a broken tier table into a
//                confident short-context price).
function boundedPricingTiers(value) {
  if (value == null) return undefined; // no definitions
  if (!Array.isArray(value)) return null; // a definition of the wrong shape is malformed
  if (value.length === 0) return undefined; // no definitions
  if (value.length > MAX_PRICING_TIERS) return null; // ceiling checked BEFORE allocating
  const byThreshold = new Map();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const threshold = positiveIntegerOrNull(entry.input_tokens_gt);
    if (threshold === null) return null;
    const tier = { input_tokens_gt: threshold };
    let published = 0;
    for (const field of TIER_RATE_FIELDS) {
      if (entry[field] == null) continue; // unpublished for this regime: may inherit the row's rate
      const rate = canonicalRateOrNull(entry[field]);
      if (rate === null) return null; // present but not a canonical non-negative decimal
      tier[field] = rate;
      published += 1;
    }
    if (published === 0) return null; // a threshold alone prices nothing and is not a regime
    const prior = byThreshold.get(threshold);
    if (prior) {
      if (!sameTierRates(prior, tier)) return null; // two different regimes at one threshold
      continue; // an exact duplicate says nothing new
    }
    byThreshold.set(threshold, tier);
  }
  return Array.from(byThreshold.values()).sort((a, b) => a.input_tokens_gt - b.input_tokens_gt);
}

function sameTierRates(a, b) {
  for (const field of TIER_RATE_FIELDS) {
    const left = a[field] == null ? null : a[field];
    const right = b[field] == null ? null : b[field];
    if (left !== right) return false;
  }
  return true;
}

// The exact-id rows below are built from the checked-in
// model-facts seed at module load — this file no longer carries its own
// hand-maintained price literals of any kind. Each seed row with cost data
// yields one EXACT (not family-pattern) match, so e.g. `claude-opus-5`
// resolves to the seed's own $5/$25. There is no family-pattern fallback
// tier any more — an id the seed does not carry at all prices as null (unknown-is-null is intentional).
function loadExactSeedRows(seedPath = MODEL_FACTS_SEED_PATH) {
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  } catch {
    return []; // expected: the seed is a checked-in fixture; a missing/corrupt file degrades to family-fallback-only, never a throw
  }
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(row?.model_id || '').trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    // source-fidelity guard: a seed row that publishes NO base rate is
    // "unavailable", never free. `Number(null)`/`Number('')` are 0, which used to
    // turn every image/audio/video row (and any row the catalog lost a price for)
    // into a manufactured $0 estimate. An EXPLICIT 0 is still 0 (finiteNonNegative
    // returns 0 for it) — the distinction is presence, not truthiness.
    const input = finiteNonNegative(row.cost_per_1m_input);
    const output = finiteNonNegative(row.cost_per_1m_output);
    if (input == null || output == null) continue;
    const cacheRead = finiteNonNegative(row.cost_per_1m_cache_read);
    const cacheWrite = finiteNonNegative(row.cost_per_1m_cache_write);
    const tiers = boundedPricingTiers(row.pricing_tiers);
    // Blocker 4: a row whose conditional data is malformed is not "a row with no
    // conditional data". Reject the row entirely rather than falling back to its flat
    // rates — the resolver may then use an independent valid seed row, or leave the
    // model unknown.
    if (tiers === null) continue;
    seen.add(id);
    out.push({
      id,
      match: id,
      re: new RegExp(`^${escapeRegExpLiteral(id)}$`, 'i'),
      input,
      output,
      cacheRead: cacheRead == null ? undefined : cacheRead,
      cacheWrite: cacheWrite == null ? undefined : cacheWrite,
      // Optional, and absent (not `undefined`) when the seed row publishes none, so
      // this loader's rows keep the exact legacy key set for tier-free models.
      ...(tiers ? { pricing_tiers: tiers } : {}),
      ...(typeof row.source_key === 'string' && row.source_key.trim() ? { source_key: row.source_key.trim() } : {}),
    });
  }
  return out;
}

// seed-derived exact rows only — no hand-maintained family-pattern
// fallback tier. fallbackRatesFor iterates this array and returns the
// first regex match (each row's regex is an exact-id anchor).
const FALLBACK_PRICING_ROWS = loadExactSeedRows();

function finiteNonNegative(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function nonNegativeInteger(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(0, Math.round(n));
}

function modelCandidates(modelId) {
  const raw = String(modelId || '').trim().toLowerCase();
  if (!raw) return [];
  const stripped = raw.replace(/@default$/, '');
  const split = stripped.includes(':') ? stripped.split(':').pop() : stripped;
  // Dash-to-dot alias: worker route model ids can arrive as "glm-5-3" while the
  // price rows are exact-anchored on "glm-5.3". Kept last so exact ids still win.
  const dotted = split.replace(/(\d)-(?=\d)/g, '$1.');
  return Array.from(new Set([raw, stripped, split, dotted].filter(Boolean)));
}

// Derived cache rate = input * multiplier as an exact decimal product, so
// 3.3 * 0.1 is 0.33 (not 0.32999999999999996).
function derivedRate(input, multiplier) {
  return canonicalRateNumber(decimalMultiply(canonicalRate(String(input)), String(multiplier)));
}

function ratesFromRow(row, source = 'model_registry') {
  const input = finiteNonNegative(row?.cost_per_1m_input ?? row?.input);
  const output = finiteNonNegative(row?.cost_per_1m_output ?? row?.output);
  if (input == null || output == null) return null;
  const explicitRead = finiteNonNegative(row?.cost_per_1m_cache_read ?? row?.cacheRead ?? row?.cache_read);
  const explicitWrite = finiteNonNegative(row?.cost_per_1m_cache_write ?? row?.cacheWrite ?? row?.cache_write);
  const cacheRead = explicitRead == null ? derivedRate(input, CACHE_READ_MULTIPLIER) : explicitRead;
  const cacheWrite = explicitWrite == null ? derivedRate(input, CACHE_WRITE_MULTIPLIER) : explicitWrite;
  return {
    cost_per_1m_input: input,
    cost_per_1m_output: output,
    cost_per_1m_cache_read: cacheRead,
    cost_per_1m_cache_write: cacheWrite,
    input,
    output,
    cacheRead,
    cacheWrite,
    source,
    cache_source: explicitRead == null || explicitWrite == null ? 'derived_multiplier' : source,
  };
}

function fallbackRatesFor(modelId, { providerType } = {}) {
  if (String(providerType || '').trim().toLowerCase() === 'ollama') {
    return ratesFromRow({
      cost_per_1m_input: 0,
      cost_per_1m_output: 0,
      cost_per_1m_cache_read: 0,
      cost_per_1m_cache_write: 0,
    }, 'local_free');
  }
  const candidates = modelCandidates(modelId);
  for (const row of FALLBACK_PRICING_ROWS) {
    if (candidates.some((candidate) => row.re.test(candidate))) {
      return ratesFromRow(row, 'list_price_fallback');
    }
  }
  return null;
}

function effectiveRates({ registryRow, modelId, providerType } = {}) {
  return ratesFromRow(registryRow, 'model_registry')
    || fallbackRatesFor(modelId || registryRow?.model_id || registryRow?.id, { providerType: providerType || registryRow?.provider_type });
}

function priceUsage(usage, rates) {
  const r = ratesFromRow(rates, rates?.source || 'rates');
  if (!r) {
    return {
      costUsd: null,
      costFormula: 'missing_price',
      rates: null,
    };
  }
  const input = nonNegativeInteger(usage?.input_uncached ?? usage?.inputTokens ?? usage?.input ?? usage?.input_tokens);
  const cacheRead = nonNegativeInteger(usage?.cache_read ?? usage?.cachedInputTokens ?? usage?.cacheRead ?? usage?.cache_read_input_tokens);
  const cacheWrite = nonNegativeInteger(usage?.cache_write ?? usage?.cacheWriteInputTokens ?? usage?.cacheWrite ?? usage?.cache_creation_input_tokens);
  const output = nonNegativeInteger(usage?.outputTokens ?? usage?.output ?? usage?.output_tokens);
  const reasoning = nonNegativeInteger(usage?.reasoningOutputTokens ?? usage?.reasoning ?? usage?.reasoning_output_tokens);
  const costUsd = (
    input * r.cost_per_1m_input
    + cacheRead * r.cost_per_1m_cache_read
    + cacheWrite * r.cost_per_1m_cache_write
    + (output + reasoning) * r.cost_per_1m_output
  ) / 1_000_000;
  return {
    costUsd,
    costFormula: [
      `input_uncached*${r.cost_per_1m_input}/1M`,
      `cache_read*${r.cost_per_1m_cache_read}/1M`,
      `cache_write*${r.cost_per_1m_cache_write}/1M`,
      `(output+reasoning)*${r.cost_per_1m_output}/1M`,
    ].join(' + '),
    breakdown: { input, cacheRead, cacheWrite, output, reasoning },
    rates: r,
  };
}

function fallbackPricingRows() {
  return FALLBACK_PRICING_ROWS.map((row) => ({
    id: row.id,
    match: row.match,
    cost_per_1m_input: row.input,
    cost_per_1m_output: row.output,
    cost_per_1m_cache_read: row.cacheRead,
    cost_per_1m_cache_write: row.cacheWrite,
    source: 'list_price_fallback',
    ...(row.pricing_tiers ? { pricing_tiers: row.pricing_tiers } : {}),
    ...(row.source_key ? { source_key: row.source_key } : {}),
  }));
}

module.exports = {
  CACHE_READ_MULTIPLIER,
  CACHE_WRITE_MULTIPLIER,
  MAX_PRICING_TIERS,
  boundedPricingTiers,
  effectiveRates,
  fallbackPricingRows,
  fallbackRatesFor,
  finiteNonNegative,
  loadExactSeedRows,
  modelCandidates,
  nonNegativeInteger,
  priceUsage,
  ratesFromRow,
  // Exported for packages/shared/tests/model-pricing.test.js's introspection only —
  // not part of any reader's public contract.
  FALLBACK_PRICING_ROWS_FOR_TEST: FALLBACK_PRICING_ROWS,
};
