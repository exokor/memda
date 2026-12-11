'use strict';

const crypto = require('node:crypto');
const { fallbackPricingRows } = require('./model-pricing');
const { createTariffSnapshot, canonicalRate } = require('./usage-pricing');

const LOCAL = new Set(['ollama', 'mlx', 'lmstudio']);
const ALIASES = Object.freeze({ 'claude-cli': 'anthropic', 'codex-cli': 'openai' });
const KEYS = Object.freeze({ ordinary_input: ['cost_per_1m_input', 'input'], cached_input: ['cost_per_1m_cache_read', 'cacheRead', 'cache_read'], cache_write_5m: ['cost_per_1m_cache_write_5m', 'cache_write_5m'], cache_write_1h: ['cost_per_1m_cache_write_1h', 'cache_write_1h'], cache_write_unspecified: ['cost_per_1m_cache_write', 'cacheWrite', 'cache_write'], generated_output: ['cost_per_1m_output', 'output'] });
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
function rate(value) { if (value == null || typeof value === 'boolean' || value === '') return null; try { return canonicalRate(value); } catch { return null; } }
function pick(row, fields) { for (const field of fields) { const value = rate(row?.[field]); if (value != null) return value; } return null; }
function text(value, fallback = null) { if (typeof value !== 'string') return fallback; const out = value.trim(); return out && out.length <= 160 && !/[\x00-\x1f]/.test(out) ? out : fallback; }
function normalizeUsageProvider(value) {
  const provider = text(value, '');
  if (!provider) return null;
  const normalized = provider.toLowerCase();
  return ALIASES[normalized] || normalized;
}
function rawRates(row, provider) {
  const rates = Object.fromEntries(Object.entries(KEYS).map(([name, fields]) => [name, pick(row, fields)]));
  if (LOCAL.has(provider)) return Object.fromEntries(Object.keys(KEYS).map((key) => [key, '0']));
  if (provider === 'anthropic') { rates.cache_write_5m = rates.cache_write_5m || rates.cache_write_unspecified; rates.cache_write_unspecified = null; }
  return rates;
}
function rowForExactSeed(model) { return fallbackPricingRows().find((row) => row.id === String(model).toLowerCase() || row.match === String(model).toLowerCase()) || null; }
function call(callback, input) { try { return callback ? callback(input) : null; } catch { return null; } }
function timestamp(value) {
  if (typeof value !== 'string' || !value.trim() || !ISO_WITH_ZONE.test(value)) return null;
  try { return new Date(value).toISOString(); } catch { return null; }
}
function sourceProvenance(candidate, row) {
  const provenance = candidate?.source_provenance || row?.source_provenance;
  if (!provenance || typeof provenance !== 'object') return null;
  const effectiveFrom = timestamp(provenance.effective_from);
  const effectiveTo = provenance.effective_to == null ? null : timestamp(provenance.effective_to);
  if (!effectiveFrom || (provenance.effective_to != null && !effectiveTo) || (effectiveTo && Date.parse(effectiveTo) <= Date.parse(effectiveFrom))) return null;
  return { kind: 'source_effective', effective_from: effectiveFrom, effective_to: effectiveTo };
}
function requestedV2(row) { return row?.tariff_schema_version === 2 || row?.schema_version === 2; }
function createUsageTariffResolver({ findModelRegistryForUsage = null, getModelFacts = null, now = () => new Date().toISOString() } = {}) {
  const fail = (reason) => ({ snapshot: null, reason });
  function detailed(row = {}) {
    const servedModel = text(row.served_model); if (!servedModel) return fail('invalid_served_model');
    const provider = normalizeUsageProvider(row.provider || row.provider_type);
    if (!provider) return fail('invalid_provider');
    const route = text(row?.accounting_metadata?.route_id || row?.metadata?.route_id || row.route_id || row.route, 'default');
    const lookup = { providerType: provider, providerId: text(row?.accounting_metadata?.provider_id || row?.metadata?.provider_id || row.provider_id), modelId: servedModel, route };
    let source = 'registry_as_observed'; let candidate = call(findModelRegistryForUsage, lookup);
    if (!candidate) { source = 'facts_as_observed'; candidate = call(getModelFacts, servedModel); }
    if (!candidate) { source = 'seed_as_observed'; candidate = rowForExactSeed(servedModel); }
    if (!candidate && !LOCAL.has(provider)) return fail('no_candidate');
    if (LOCAL.has(provider)) source = 'local_token_fee';
    const rates = rawRates(candidate || {}, provider);
    if (!LOCAL.has(provider) && (rates.ordinary_input == null || rates.generated_output == null)) return fail('missing_base_rates');
    const v2 = requestedV2(row);
    const effectiveFrom = row.occurred_at || row.occurredAt; if (!v2 && !effectiveFrom) return fail('missing_occurred_at');
    const provenance = { source, provider, provider_id: lookup.providerId, served_model: servedModel, route, rates, candidate: candidate && Object.fromEntries(Object.keys(KEYS).flatMap((key) => KEYS[key]).filter((key) => candidate[key] !== undefined).sort().map((key) => [key, candidate[key]])) };
    const derivedSourceVersion = crypto.createHash('sha256').update(JSON.stringify(provenance)).digest('hex');
    const sourceVersion = v2 ? (text(candidate?.source_version) || derivedSourceVersion) : derivedSourceVersion;
    const capturedAt = v2 ? (row.tariff_captured_at || row.captured_at || candidate?.captured_at || now()) : now();
    const sourceValue = v2 ? (text(candidate?.source) || source) : source;
    const currency = v2 ? (text(candidate?.currency) || 'USD') : 'USD';
    const billingBasis = v2
      ? (text(candidate?.billing_basis) || (LOCAL.has(provider) ? 'local_token_fee_estimate' : 'api_equivalent_estimate'))
      : (LOCAL.has(provider) ? 'local_token_fee_estimate' : 'api_equivalent_estimate');
    try {
      const base = { provider, served_model: servedModel, route, currency, captured_at: capturedAt, source: sourceValue, source_version: sourceVersion, billing_basis: billingBasis, rates };
      const snapshot = v2
        ? createTariffSnapshot({ ...base, schema_version: 2, validity: sourceProvenance(candidate, row) || { kind: 'observed_catalog', effective_from: null, effective_to: null }, applicability: candidate?.applicability || row?.applicability })
        : createTariffSnapshot({ ...base, effective_from: effectiveFrom });
      return { snapshot, reason: null };
    } catch (error) { return fail(`snapshot_invalid:${error?.message || error}`); }
  }
  const resolveTariff = (row = {}) => detailed(row).snapshot;
  resolveTariff.detailed = detailed;
  return resolveTariff;
}
module.exports = { createUsageTariffResolver, normalizeUsageProvider };
