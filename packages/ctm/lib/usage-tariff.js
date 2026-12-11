'use strict';

// CTM-side tariff resolver for the transcript usage ledger.
//
// This is NOT a second pricing formula. Snapshots come from packages/shared/usage-tariff-catalog.js and
// the money from packages/shared/usage-pricing.js priceCanonicalUsage (exact decimals, distinct 5m/1h
// cache-write rates). This module only decides WHICH rate row feeds them:
//   1. pricing rows fetched from Memda (injected by the caller, never imported here),
//   2. the checked-in seed (packages/shared/model-pricing.js fallbackPricingRows) when the fetch is
//      unavailable or has no priced row for the model.
// resolve() is synchronous so the pure adapters can price per record; refresh() is the one
// async step the caller runs per tick to (re)load the fetched rows.

const crypto = require('node:crypto');
const { fallbackPricingRows, modelCandidates, boundedPricingTiers, CACHE_READ_MULTIPLIER, CACHE_WRITE_MULTIPLIER } = require('@memda/shared/model-pricing');
const { createUsageTariffResolver, normalizeUsageProvider } = require('@memda/shared/usage-tariff-catalog');
const { createTariffSnapshot, priceCanonicalUsage, decimalMultiply, decimalDivide, canonicalRate, dropSentinelBillingDimensions } = require('@memda/shared/usage-pricing');

const DEFAULT_TTL_MS = 10 * 60 * 1000;
// Anthropic's published list price for a 1-hour cache write is twice the base input rate
// (5-minute writes are 1.25x). Memda's pricing rows and the seed carry one undifferentiated
// cache-write rate, so the 1h rate is derived here, once, and recorded in the snapshot's
// provenance (it feeds the source_version hash). An explicit row value always wins.
const ANTHROPIC_1H_WRITE_INPUT_MULTIPLIER = '2';

// Non-throwing canonical form of a rate field; null when absent or not a canonical decimal.
function canonicalOrNull(value) {
  try { return canonicalRate(value); } catch { /* expected: a non-decimal rate is simply "not priced". */ return null; }
}
const RATE_FIELDS = Object.freeze(['cost_per_1m_input', 'input', 'cost_per_1m_cache_read', 'cacheRead', 'cache_read', 'cost_per_1m_cache_write_5m', 'cache_write_5m',
  'cost_per_1m_cache_write_1h', 'cache_write_1h', 'cost_per_1m_cache_write', 'cacheWrite', 'cache_write', 'cost_per_1m_output', 'output']);
function finiteCost(value) { return canonicalOrNull(value) !== null; }
// Priced: both base rates canonicalize, no other present rate field is malformed, AND the row's
// optional conditional-context data (if any) is well formed. A row whose tier table is
// malformed is not priced at its flat rates — it is REJECTED here, so every consumer of pricedRow
// (candidate lookup, family scan, seed pool, payload projection) drops the whole row and the
// resolver can fall through to an independent valid seed row or report the model unknown.
// Memoized per row object: resolve() scans every catalog row per attempt, and canonicalizing 14
// fields per row per scan is not free.
const pricedMemo = new WeakMap();
function pricedRow(row) {
  if (!row || typeof row !== 'object') return false;
  let verdict = pricedMemo.get(row);
  if (verdict === undefined) {
    verdict = finiteCost(row.cost_per_1m_input) && finiteCost(row.cost_per_1m_output)
      && RATE_FIELDS.every((field) => row[field] == null || row[field] === '' || finiteCost(row[field]))
      && boundedPricingTiers(row.pricing_tiers) !== null;
    pricedMemo.set(row, verdict);
  }
  return verdict;
}
function rowModelId(row) {
  return String(row?.model_id || row?.id || row?.match || '').trim().toLowerCase();
}
// Which tier a fetched Memda row belongs to, from the source Memda itself reports.
function tierOfFetchedRow(row) {
  const source = String(row?.source || row?.cost_source || '').toLowerCase();
  if (source === 'brain_fallback') return 'brain_fallback';
  if (source === 'model_registry') return 'model_registry';
  if (source === 'list_price_fallback' || source === 'seed') return 'seed';
  return 'model_facts';
}
// Returns { row, derived } where derived names every rate this module computed rather than
// read from the row, so callers can tell a published rate from a derived one. An explicit row value always wins.
function withDerivedRates(provider, row) {
  if (!row) return { row, derived: [] };
  if (!finiteCost(row.cost_per_1m_input)) return { row, derived: [] };
  const next = { ...row }; const derived = [];
  if (!['cost_per_1m_cache_read', 'cacheRead', 'cache_read'].some((key) => finiteCost(row[key]))) {
    next.cost_per_1m_cache_read = decimalMultiply(String(row.cost_per_1m_input), String(CACHE_READ_MULTIPLIER)); derived.push('cache_read');
  }
  if (!['cost_per_1m_cache_write', 'cacheWrite', 'cache_write', 'cost_per_1m_cache_write_5m', 'cache_write_5m'].some((key) => finiteCost(row[key]))) {
    next.cost_per_1m_cache_write = decimalMultiply(String(row.cost_per_1m_input), String(CACHE_WRITE_MULTIPLIER)); derived.push('cache_write');
  }
  if (provider === 'anthropic' && !finiteCost(row.cost_per_1m_cache_write_1h) && !finiteCost(row.cache_write_1h)) {
    next.cost_per_1m_cache_write_1h = decimalMultiply(String(row.cost_per_1m_input), ANTHROPIC_1H_WRITE_INPUT_MULTIPLIER); derived.push('cache_write_1h');
  }
  return derived.length ? { row: next, derived } : { row, derived: [] };
}

// --- Conditional context tiers ------------------------------------------------
//
// A catalog row may publish a second, higher rate regime that applies once the request's
// INCLUSIVE input exceeds a token threshold (`pricing_tiers`, produced by the LiteLLM mapping
// from the source's own `*_above_<N>k_tokens` fields). Three rules keep this honest:
//
//   1. The threshold is selected from the MEASURED inclusive input of the call
//      (`usage.input_total`), never from the current context card or a card's window.
//   2. The regime is overlaid on the RAW row and the derived-rate policy runs AFTER it, so every
//      rate the regime does not publish is derived from the APPLICABLE input rate (this is what
//      keeps Anthropic 1h writes at 2x the long-context input). Nothing already published — in
//      the row or in the regime — is ever replaced by a derived value.
//   3. The row's conditional data must be well formed (`boundedPricingTiers`); a malformed
//      collection rejects the whole row instead of degrading to a flat short-context price.
//
// Which fields the regime supplied is part of the tariff's source_version hash and its returned
// metadata, so the basis is recorded rather than assumed.
//
// `pricing_tiers` is intentionally NOT mirrored into `snapshot.applicability.context_threshold`:
// packages/shared/usage-pricing.js's applicabilityIssues() requires the supplied billing dimension to
// equal the snapshot's, so stamping a threshold there would reject every tiered call (the ledger
// does not carry that dimension). The selection is proved by the token count itself, and is
// preserved through source_version + pricing_tier metadata instead.
const TIER_RATE_KEYS = Object.freeze({
  cost_per_1m_input: 'cost_per_1m_input',
  cost_per_1m_output: 'cost_per_1m_output',
  cost_per_1m_cache_read: 'cost_per_1m_cache_read',
  cost_per_1m_cache_write: 'cost_per_1m_cache_write',
});

// The canonical value of one base rate on a row, or null when the row publishes none.
function baseRateOf(row, key) {
  return canonicalOrNull(row?.[key]);
}

// "Every applicable canonical base rate equals the seed's" — the guard that lets a fetched FLAT
// row (Memda's model_facts has no tiers column) inherit the exact seed model's published tiers.
// A row is only eligible when all four canonical rates match the seed's, present-or-absent; any
// custom/unequal rate keeps its own explicit flat estimate and is never scaled by a tier.
function sameBaseRates(a, b) {
  for (const key of Object.keys(TIER_RATE_KEYS)) {
    if (baseRateOf(a, key) !== baseRateOf(b, key)) return false;
  }
  return true;
}

// The maximum tier whose threshold the call's inclusive input strictly exceeds, or null when the
// call sits at/below every published threshold. Invalid/partial tiers are already dropped by
// boundedPricingTiers (fail closed); the strict `>` is the 272000-base / 272001-long boundary.
function selectTier(tiers, inputTokens) {
  if (!Array.isArray(tiers) || !tiers.length) return null;
  if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) return null;
  let best = null;
  for (const tier of tiers) {
    if (!(inputTokens > tier.input_tokens_gt)) continue;
    if (!best || tier.input_tokens_gt > best.input_tokens_gt) best = tier;
  }
  return best;
}

// The RAW row with the selected tier's PUBLISHED rates overlaid, plus the descriptor recorded in
// the tariff's provenance. Returns { row, tier } where `tier` is null for an untiered call.
//
// The overlay happens BEFORE withDerivedRates, so every rate the regime does not
// publish is derived from the SELECTED input rate by the established documented policy — e.g.
// Anthropic 1h writes stay 2x the APPLICABLE input, which is the long-context input once the
// long regime is selected (deriving first would pin 1h to 2x the short-context input). Rates the
// regime publishes, and rates the row already publishes, are never overwritten.
function applyTier(row, tiers, inputTokens, inheritedFrom) {
  const tier = selectTier(tiers, inputTokens);
  if (!tier) return { row, tier: null };
  const next = { ...row };
  const fields = [];
  for (const [field, key] of Object.entries(TIER_RATE_KEYS)) {
    if (tier[field] == null) continue;
    next[key] = tier[field];
    fields.push(field);
  }
  if (!fields.length) return { row, tier: null };
  return {
    row: next,
    tier: {
      input_tokens_gt: tier.input_tokens_gt,
      fields: fields.sort(),
      ...(inheritedFrom ? { inherited_from: inheritedFrom } : {}),
    },
  };
}

// The tiers to consider for a resolved row: the row's own published tiers, else — for a row that
// came from the fetched catalog, which cannot carry them — the EXACT seed model's tiers, and only
// when every canonical base rate matches (compared on the BASE rows, before any tier is applied).
//
// Returns { tiers, inheritedFrom } or { invalid: true }. A malformed collection — on the row, or
// on the seed twin we would inherit from — invalidates the attempt: the caller must not price the
// row at its flat rates.
function tiersForRow(row, source, seedRowById, provider) {
  const own = boundedPricingTiers(row?.pricing_tiers);
  if (own === null) return { invalid: true };
  if (own) return { tiers: own, inheritedFrom: null };
  if (source === 'seed') return { tiers: null, inheritedFrom: null };
  const id = rowModelId(row);
  if (!id) return { tiers: null, inheritedFrom: null };
  const seed = seedRowById(id);
  if (!seed) return { tiers: null, inheritedFrom: null };
  const seedTiers = boundedPricingTiers(seed.pricing_tiers);
  if (seedTiers === null) return { invalid: true };
  if (!seedTiers) return { tiers: null, inheritedFrom: null };
  const fetchedRates = withDerivedRates(provider, row).row;
  const seedRates = withDerivedRates(provider, seed).row;
  if (!sameBaseRates(fetchedRates, seedRates)) return { tiers: null, inheritedFrom: null };
  return { tiers: seedTiers, inheritedFrom: id };
}

// Candidate ids for a model: the alias forms of packages/shared/model-pricing.js modelCandidates, each also without a trailing -YYYYMMDD.
function candidateIds(model) {
  const out = [];
  for (const id of modelCandidates(model)) for (const form of [id, id.replace(/-\d{8}$/, '')]) if (form && !out.includes(form)) out.push(form);
  return out;
}
const FAMILY_BOUNDARY = new Set(['-', '.', '@', ':']);
const vendorToken = (id) => String(id).split(/[-.]/)[0];
// Longest row id that is a prefix of a candidate at a token boundary, or null.
function longestPrefixRow(rows, candidates) {
  let best = null; let bestLen = 0;
  for (const row of rows) {
    const id = rowModelId(row); if (!id || id.length <= bestLen) continue;
    if (candidates.some((candidate) => candidate.startsWith(id) && (candidate.length === id.length || FAMILY_BOUNDARY.has(candidate[id.length])))) { best = row; bestLen = id.length; }
  }
  return best;
}

function createCtmTariffResolver({ fetchPricingRows = null, seedRows = fallbackPricingRows(), ttlMs = DEFAULT_TTL_MS, now = Date.now, clock = () => new Date().toISOString() } = {}) {
  let fetched = [];
  let fetchedByModel = new Map(); // lowercased model id -> priced rows, rebuilt whenever `fetched` is replaced
  let loadedAt = 0;
  let lastError = null;
  let inflight = null;
  let candidate = null;
  // captured_at is part of the snapshot hash, so it must be the moment the RATE ROWS were captured
  // (fetch time / resolver creation for the seed), not the moment of each call: the same rows and
  // the same occurred_at must always yield the same tariff_snapshot_id.
  const seedCapturedAt = clock();
  let fetchedCapturedAt = seedCapturedAt;
  let stamp = seedCapturedAt;
  // The shared resolver is asked to price exactly the one candidate row we hand it; the tier
  // label (model_registry / model_facts / seed) is ours because we know where the row came from.
  const snapshotFor = createUsageTariffResolver({ findModelRegistryForUsage: () => candidate, now: () => stamp });

  async function refresh({ force = false } = {}) {
    if (typeof fetchPricingRows !== 'function') return { fetched: false, rows: 0, error: null };
    if (!force && loadedAt && now() - loadedAt < ttlMs) return { fetched: false, rows: fetched.length, error: lastError };
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const rows = await fetchPricingRows();
        if (Array.isArray(rows) && rows.length) {
          fetched = rows.filter((row) => row && typeof row === 'object');
          fetchedByModel = new Map();
          for (const row of fetched) { if (!pricedRow(row)) continue; const key = rowModelId(row); const list = fetchedByModel.get(key); if (list) list.push(row); else fetchedByModel.set(key, [row]); }
          loadedAt = now();
          fetchedCapturedAt = clock();
          lastError = null;
          return { fetched: true, rows: fetched.length, error: null };
        }
        lastError = 'pricing_rows_unavailable';
      } catch (error) {
        // expected: a Memda pricing outage degrades to the seed; the cause is surfaced via status().
        lastError = String(error?.message || error).slice(0, 200);
      }
      // Keep any previously loaded rows; retry on the next refresh instead of waiting a full TTL.
      return { fetched: false, rows: fetched.length, error: lastError };
    })().finally(() => { inflight = null; });
    return inflight;
  }

  function fetchedCandidate(provider, id, { anyProvider = false } = {}) {
    const matches = fetchedByModel.get(id);
    if (!matches || !matches.length) return null;
    const sameProvider = matches.find((row) => normalizeUsageProvider(row.provider_type || row.provider) === provider);
    return sameProvider || (anyProvider ? matches[0] : null);
  }
  function seedCandidate(id) {
    return (seedRows || []).find((row) => pricedRow(row) && (String(row.id || '').toLowerCase() === id || String(row.match || '').toLowerCase() === id)) || null;
  }
  // Exact seed-id index for the conditional-context inheritance check, built once per resolver
  // (i.e. per catalog generation) instead of scanning the whole seed on every priced call: the
  // reprice pass prices thousands of rows per step, and the seed has hundreds.
  const seedTierIndex = new Map();
  for (const row of seedRows || []) {
    const id = rowModelId(row);
    if (id && !seedTierIndex.has(id)) seedTierIndex.set(id, row);
  }
  const seedRowById = (id) => seedTierIndex.get(id) || null;
  // The same-provider family rung: fetched rows of the provider, or (when the provider has none fetched) seed rows of the same vendor.
  function familyCandidate(provider, candidates) {
    const sameProviderFetched = [];
    for (const list of fetchedByModel.values()) for (const row of list) if (normalizeUsageProvider(row.provider_type || row.provider) === provider) sameProviderFetched.push(row);
    if (sameProviderFetched.length) { const row = longestPrefixRow(sameProviderFetched, candidates); return row ? [tierOfFetchedRow(row), row] : null; }
    const vendors = new Set(candidates.map(vendorToken));
    const seedPool = (seedRows || []).filter((row) => pricedRow(row)).map((row) => ({ row, id: String(row.id || row.match || '').toLowerCase() })).filter((entry) => entry.id && vendors.has(vendorToken(entry.id)));
    const best = longestPrefixRow(seedPool.map((entry) => ({ ...entry.row, model_id: entry.id })), candidates);
    if (!best) return null;
    return ['seed', seedPool.find((entry) => entry.id === rowModelId(best)).row];
  }

  function resolve(provider, servedModel, { occurredAt, inputTokens } = {}) {
    const normalizedProvider = normalizeUsageProvider(provider);
    if (!normalizedProvider || typeof servedModel !== 'string' || !servedModel.trim() || !occurredAt) return { tariff: null, tried: [{ source: 'input', reason: 'invalid_input' }] };
    const model = servedModel.trim();
    const candidates = candidateIds(model);
    const rungs = [
      ['exact', () => {
        const id = candidates[0]; const fromFetch = fetchedCandidate(normalizedProvider, id);
        if (fromFetch) return [tierOfFetchedRow(fromFetch), fromFetch];
        const seed = seedCandidate(id); return seed ? ['seed', seed] : null;
      }],
      ['alias', () => {
        for (const id of candidates.slice(1)) {
          const fromFetch = fetchedCandidate(normalizedProvider, id, { anyProvider: true });
          if (fromFetch) return [tierOfFetchedRow(fromFetch), fromFetch];
          const seed = seedCandidate(id); if (seed) return ['seed', seed];
        }
        return null;
      }],
      ['family', () => familyCandidate(normalizedProvider, candidates)],
    ];
    const tried = [];
    for (const [rung, find] of rungs) {
      const found = find(); if (!found) continue;
      const [source, row] = found;
      const tiers = tiersForRow(row, source, seedRowById, normalizedProvider);
      if (tiers.invalid) {
        // Malformed conditional data is never silently priced at the flat rates.
        tried.push({ source, rung, reason: 'invalid_pricing_tiers' });
        continue;
      }
      // Order matters: overlay the SELECTED published regime on the raw row, and only
      // then fill in genuinely absent rates — so the derivation policy uses the applicable input
      // rate, and nothing published is ever replaced by a derived value.
      const applied = applyTier(row, tiers.tiers, inputTokens, tiers.inheritedFrom);
      const withRates = withDerivedRates(normalizedProvider, applied.row);
      // The selected context regime is part of what identified these rates, so it feeds the
      // snapshot's source_version hash just like the rung and the derived-rate list do.
      const sourceVersion = crypto.createHash('sha256').update(JSON.stringify([String(row.source_version || ''), rung, withRates.derived, applied.tier])).digest('hex');
      candidate = { ...withRates.row, source_version: sourceVersion };
      stamp = source === 'seed' ? seedCapturedAt : fetchedCapturedAt;
      let outcome = null;
      try {
        // Every catalog generation is a schema-v2 observation. `stamp` is captured once
        // for that generation, so retries of a record retain the tariff that was seen.
        outcome = snapshotFor.detailed({ ...candidate, provider: normalizedProvider, served_model: model, occurred_at: occurredAt,
          tariff_schema_version: 2, tariff_captured_at: stamp });
      } finally {
        candidate = null;
      }
      const { snapshot } = outcome;
      if (snapshot) return { tariff_snapshot_id: snapshot.tariff_snapshot_id, source, rung, matched_model: rowModelId(row), rates: snapshot.rates, derived_rates: withRates.derived, pricing_tier: applied.tier, snapshot };
      tried.push({ source, rung, reason: outcome.reason });
    }
    return { tariff: null, tried };
  }

  function status() {
    let catalogSource = null;
    if (fetched.length > 0) catalogSource = fetched.some((row) => String(row?.source || '').toLowerCase() === 'brain_fallback') ? 'brain_fallback' : 'memda';
    else if ((seedRows || []).length > 0) catalogSource = 'seed_only';
    return { fetched_rows: fetched.length, loaded_at: loadedAt || null, last_error: lastError, catalog_source: catalogSource };
  }
  return { resolve, refresh, status };
}

// An unpriced reason is stored as accounting_metadata.unpriced_reason, whose alphabet is the store's
// opaque-token alphabet. Sanitise at the source so every reason emitted here is storable as-is.
const REASON_MAX = 200;
function storableReason(text) {
  return String(text).replace(/[^A-Za-z0-9._:@/+\-]+/g, '_').slice(0, REASON_MAX);
}

function unpriced(reason, tariff = null, pricedComponents = []) {
  return {
    cost_usd: null, pricing_basis: 'unknown',
    tariff_snapshot_id: tariff ? tariff.tariff_snapshot_id : null,
    tariff_source: tariff ? tariff.source : null,
    derived_rates: tariff ? tariff.derived_rates : [],
    // Recorded only when a tariff row was actually resolved: with no row there is no selected
    // regime to report, and the shape stays exactly as it was.
    ...(tariff ? { pricing_tier: tariff.pricing_tier || null } : {}),
    priced_components: pricedComponents, unpriced_reason: storableReason(reason), tariff_snapshot: null, price_evidence: null,
  };
}

// The call's canonical INCLUSIVE input, which is the quantity a catalog's `*_above_<N>k_tokens`
// threshold is stated against. Defensive by construction: `usage` may be absent or a hostile
// object (an ingest tick must never abort on a malformed record), and a count that is not a
// non-negative safe integer is simply "no measured context", which keeps the base rates.
function tierInputTokens(usage) {
  try {
    const value = usage?.input_total;
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch (error) {
    return undefined; // expected: an unreadable usage object never selects a tier
  }
}

// Price one attempt from its canonical usage. Never throws: a model or component the tariff
// cannot price is cost_usd:null / 'unknown' with the reason, and the tokens stay untouched.
function priceAttempt(resolver, { provider, served_model: servedModel, configured_model: configuredModel = null, usage, billing_dimensions: billingDimensions, occurred_at: occurredAt } = {}) {
  const pricingModel = servedModel || configuredModel;
  if (!pricingModel) return unpriced('no_model_evidence');
  // `usage.input_total` is the canonical INCLUSIVE input (cache read + write included), which is
  // exactly the quantity the catalog's `*_above_<N>k_tokens` threshold is stated against.
  const resolved = resolver.resolve(provider, pricingModel, { occurredAt, inputTokens: tierInputTokens(usage) });
  // Success is the tariff object itself; failure is { tariff: null, tried }.
  const tariff = resolved.tariff === null ? null : resolved;
  if (!tariff) return unpriced(resolved.tried.length === 0 ? 'no_tariff_row' : `tariff_rejected:${resolved.tried[0].reason}`);
  let snapshot = tariff.snapshot;
  const rebased = !servedModel ? 'configured_model_estimate' : tariff.rung === 'family' ? 'family_estimate' : null;
  if (rebased) {
    try { snapshot = createTariffSnapshot({ ...snapshot, billing_basis: rebased }); } catch (error) { return unpriced(`pricing_error:${error?.message || error}`); }
  }
  let priced;
  try {
    priced = priceCanonicalUsage(usage, snapshot, { billingDimensions: dropSentinelBillingDimensions(billingDimensions), occurredAt });
  } catch (error) {
    // expected: malformed canonical usage must not abort an ingest tick; it prices as unknown with the reason.
    return unpriced(`pricing_error:${error?.message || error}`, tariff);
  }
  const pricedComponents = priced.components.filter((part) => part.status === 'priced' && part.tokens > 0).map((part) => part.category);
  const evidence = priced;
  if (!priced.complete) {
    const reason = priced.diagnostics[0]?.code || `missing_components:${priced.missing_components.join('+')}`;
    return { ...unpriced(reason, tariff, pricedComponents), tariff_snapshot_id: snapshot.tariff_snapshot_id, currency: priced.currency, known_cost_decimal: priced.known_estimate_decimal,
      pricing_complete: false, evidence_schema_version: 1, tariff_snapshot: snapshot, price_evidence: evidence };
  }
  return {
    cost_usd: priced.currency === 'USD' ? Number(decimalDivide(priced.known_estimate_decimal, '1', { scale: 12 })) : null,
    // pricing_basis is the store's coarse enum (estimate); the rung-specific basis is the price evidence's billing_basis, which the read-side basis_counts and the page's est. mark use.
    pricing_basis: 'estimate', billing_basis: priced.billing_basis,
    tariff_rung: tariff.rung, matched_model: tariff.matched_model,
    tariff_snapshot_id: snapshot.tariff_snapshot_id,
    tariff_source: tariff.source,
    derived_rates: tariff.derived_rates,
    priced_components: pricedComponents,
    unpriced_reason: null, currency: priced.currency, known_cost_decimal: priced.known_estimate_decimal,
    pricing_complete: true, evidence_schema_version: 1, tariff_snapshot: snapshot, price_evidence: evidence,
    pricing_tier: tariff.pricing_tier || null,
  };
}

// The pricing catalog is ~2.5 MB, too big to ship to the read-pool worker on every tick. The resolver and the shared
// catalog read exactly these keys of a row (model identity, tier source, provider, and the rate fields of
// packages/shared/usage-tariff-catalog.js KEYS); nothing else feeds a price or a tariff snapshot id, so the projection prices
// identically. Only priced rows are kept.
const TARIFF_ROW_KEYS = Object.freeze([
  'model_id', 'id', 'match', 'source', 'source_key', 'cost_source', 'provider', 'provider_type',
  'cost_per_1m_input', 'input', 'cost_per_1m_cache_read', 'cacheRead', 'cache_read', 'cost_per_1m_cache_write_5m', 'cache_write_5m',
  'cost_per_1m_cache_write_1h', 'cache_write_1h', 'cost_per_1m_cache_write', 'cacheWrite', 'cache_write', 'cost_per_1m_output', 'output',
  'pricing_tiers',
  'tariff_schema_version', 'schema_version', 'captured_at', 'tariff_captured_at', 'source_version', 'currency', 'billing_basis', 'route', 'route_id', 'applicability', 'source_provenance',
]);
const PROVENANCE_TEXT = /^[A-Za-z0-9._:@/+\-]+$/;
function boundedText(value) { return typeof value === 'string' && value.length > 0 && value.length <= 160 && PROVENANCE_TEXT.test(value) ? value : null; }
function iso(value) { return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null; }
function boundedApplicability(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  for (const key of ['service_tier', 'region', 'inference_geo', 'speed', 'context_threshold']) {
    if (value[key] == null) continue;
    const clean = boundedText(String(value[key])); if (clean) out[key] = clean;
  }
  return Object.keys(out).length ? out : undefined;
}
function boundedSourceProvenance(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const effective_from = iso(value.effective_from); const effective_to = value.effective_to == null ? null : iso(value.effective_to);
  if (!effective_from || (value.effective_to != null && !effective_to) || (effective_to && Date.parse(effective_to) <= Date.parse(effective_from))) return undefined;
  return { effective_from, effective_to };
}
function projectPricingRows(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!pricedRow(row)) continue;
    const projected = {};
    for (const key of RATE_FIELDS) {
      if (row[key] == null) continue;
      const rate = canonicalOrNull(row[key]); if (rate !== null) projected[key] = rate;
    }
    for (const key of ['model_id', 'id', 'match', 'source', 'cost_source', 'provider', 'provider_type', 'source_version', 'billing_basis', 'route', 'route_id']) {
      const value = boundedText(row[key]); if (value) projected[key] = value;
    }
    for (const key of ['captured_at', 'tariff_captured_at']) { const value = iso(row[key]); if (value) projected[key] = value; }
    if (row.tariff_schema_version === 2 || row.tariff_schema_version === 1) projected.tariff_schema_version = row.tariff_schema_version;
    if (row.schema_version === 2 || row.schema_version === 1) projected.schema_version = row.schema_version;
    if (typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency)) projected.currency = row.currency;
    const applicability = boundedApplicability(row.applicability); if (applicability) projected.applicability = applicability;
    const sourceProvenance = boundedSourceProvenance(row.source_provenance); if (sourceProvenance) projected.source_provenance = sourceProvenance;
    // Transport the row's optional conditional-context tiers through the payload narrowing: the
    // worker's resolver selects from these rows, so dropping them would silently price every
    // long-context call at the short-context rate. boundedPricingTiers is the same validator the
    // seed loader uses, so a projected row prices identically to the row it came from.
    const pricingTiers = boundedPricingTiers(row.pricing_tiers); if (pricingTiers) projected.pricing_tiers = pricingTiers;
    const sourceKey = boundedText(row.source_key); if (sourceKey) projected.source_key = sourceKey;
    out.push(projected);
  }
  return out;
}

module.exports = { createCtmTariffResolver, priceAttempt, projectPricingRows, TARIFF_ROW_KEYS, ANTHROPIC_1H_WRITE_INPUT_MULTIPLIER };
