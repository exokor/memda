'use strict';

const crypto = require('node:crypto');
const { exclusiveTokenBuckets } = require('./usage-contract');

const MAX_DIGITS = 80;
const RATE_FIELDS = ['ordinary_input', 'cached_input', 'cache_write_5m', 'cache_write_1h', 'cache_write_unspecified', 'generated_output'];
const V2_APPLICABILITY_FIELDS = ['service_tier', 'region', 'inference_geo', 'speed', 'context_threshold'];
const VALIDITY_KINDS = new Set(['source_effective', 'observed_catalog', 'legacy_asserted']);
const VIEWS = new Set(['original_estimate', 'explicit_reprice']);
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function decimal(value, { nonNegative = false } = {}) {
  if (typeof value !== 'string' || !/^-?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)$/.test(value) || value.length > MAX_DIGITS) throw new TypeError('expected a canonical finite decimal string');
  const negative = value.startsWith('-');
  if (negative && nonNegative) throw new RangeError('expected a nonnegative decimal');
  let [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  whole = whole.replace(/^0+(?=\d)/, '');
  fraction = fraction.replace(/0+$/, '');
  const coefficient = BigInt((negative ? '-' : '') + whole + fraction);
  return { coefficient, scale: fraction.length };
}

function render({ coefficient, scale }) {
  const negative = coefficient < 0n;
  let raw = (negative ? -coefficient : coefficient).toString();
  if (scale) raw = raw.padStart(scale + 1, '0');
  const whole = scale ? raw.slice(0, -scale) : raw;
  const fraction = scale ? raw.slice(-scale).replace(/0+$/, '') : '';
  return `${negative ? '-' : ''}${whole || '0'}${fraction ? `.${fraction}` : ''}`;
}

function align(a, b) {
  const scale = Math.max(a.scale, b.scale);
  return [a.coefficient * 10n ** BigInt(scale - a.scale), b.coefficient * 10n ** BigInt(scale - b.scale), scale];
}

function decimalAdd(a, b) { const [x, y, scale] = align(decimal(a), decimal(b)); return render({ coefficient: x + y, scale }); }
function decimalSubtract(a, b) { const [x, y, scale] = align(decimal(a), decimal(b)); return render({ coefficient: x - y, scale }); }
function decimalMultiply(a, b) { const x = decimal(a); const y = decimal(b); return render({ coefficient: x.coefficient * y.coefficient, scale: x.scale + y.scale }); }
function decimalDivide(a, b, { scale = 12 } = {}) {
  if (!Number.isInteger(scale) || scale < 0 || scale > 12) throw new RangeError('scale must be an integer from 0 to 12');
  const x = decimal(a); const y = decimal(b);
  if (y.coefficient === 0n) throw new RangeError('division by zero');
  const numerator = x.coefficient * 10n ** BigInt(scale + y.scale);
  const denominator = y.coefficient * 10n ** BigInt(x.scale);
  let quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if ((remainder < 0n ? -remainder : remainder) * 2n >= (denominator < 0n ? -denominator : denominator)) quotient += (numerator < 0n) === (denominator < 0n) ? 1n : -1n;
  return render({ coefficient: quotient, scale });
}

// Parse a finite non-negative number or decimal/exponent string into { coefficient, scale } with scale >= 0.
// Leading-dot forms ('.5') are rejected on purpose: rates must be written with a leading digit.
function parseRateLiteral(value) {
  const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : typeof value === 'string' ? value.trim() : '';
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match || text.length > MAX_DIGITS) throw new TypeError('expected a finite non-negative decimal');
  const fraction = match[2] || '';
  const exponent = match[3] ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) throw new TypeError('exponent out of range');
  return { coefficient: BigInt(match[1] + fraction), scale: fraction.length - exponent };
}

function normalizeScale({ coefficient, scale }) {
  return scale < 0 ? { coefficient: coefficient * 10n ** BigInt(-scale), scale: 0 } : { coefficient, scale };
}

/** Exact digit shift of a decimal literal (never multiplies a float). power10 is an integer in [-12, 12]. */
function scaleDecimal(value, power10) {
  if (!Number.isInteger(power10) || power10 < -12 || power10 > 12) throw new TypeError('power10 must be an integer from -12 to 12');
  const parsed = parseRateLiteral(value);
  return render(normalizeScale({ coefficient: parsed.coefficient, scale: parsed.scale - power10 }));
}

/**
 * Canonical rate: plain decimal string, <= maxScale (12) fractional digits, trailing zeros trimmed.
 * More fractional digits than maxScale is float noise and is rounded half-up. Returns null for
 * null/undefined/''/boolean; throws TypeError for NaN, Infinity, negatives and non-decimal text
 * (including '.5': a leading digit is required).
 */
function canonicalRate(value, { maxScale = 12 } = {}) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  if (!Number.isInteger(maxScale) || maxScale < 0 || maxScale > 12) throw new RangeError('maxScale must be an integer from 0 to 12');
  const { coefficient, scale } = normalizeScale(parseRateLiteral(value));
  if (scale <= maxScale) return render({ coefficient, scale });
  const divisor = 10n ** BigInt(scale - maxScale);
  let quotient = coefficient / divisor;
  if ((coefficient % divisor) * 2n >= divisor) quotient += 1n;
  return render({ coefficient: quotient, scale: maxScale });
}

/** Number form for SQLite REAL columns. */
function canonicalRateNumber(value) {
  const canonical = canonicalRate(value);
  return canonical === null ? null : Number(canonical);
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}
function deepFreeze(value) { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(deepFreeze); Object.freeze(value); } return value; }
function requiredText(input, key, max = 160) {
  if (typeof input?.[key] !== 'string' || !input[key].trim() || input[key].trim().length > max || /[\u0000-\u001f\u007f]/.test(input[key])) throw new TypeError(`invalid ${key}`);
  return input[key].trim();
}
function timestamp(input, key, nullable = false) {
  if (nullable && input?.[key] == null) return null;
  const value = requiredText(input, key, 64);
  if (!ISO_WITH_ZONE.test(value) || Number.isNaN(Date.parse(value))) throw new TypeError(`invalid ${key}`);
  return new Date(value).toISOString();
}
function sourceText(input) {
  const value = requiredText(input, 'source', 1024);
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TypeError('unsafe source URL');
    return url.toString();
  }
  return value;
}
function canonicalCurrency(input, key = 'currency') { const value = requiredText(input, key, 3); if (!/^[A-Z]{3}$/.test(value)) throw new TypeError(`invalid ${key}`); return value; }
function strictRate(value) { const parsed = decimal(value, { nonNegative: true }); if (parsed.scale > 12) throw new RangeError('rate precision exceeds 12 decimal places'); return render(parsed); }

function createV1TariffSnapshot(input) {
  const rates = {};
  for (const key of RATE_FIELDS) {
    const value = input?.rates?.[key];
    rates[key] = value == null ? null : strictRate(value);
  }
  const applicability = {};
  for (const key of ['service_tier', 'region', 'context_threshold']) if (input?.applicability?.[key] != null) {
    applicability[key] = key === 'context_threshold'
      ? render(decimal(String(input.applicability[key]), { nonNegative: true }))
      : requiredText(input.applicability, key);
  }
  const snapshot = {
    provider: requiredText(input, 'provider'), served_model: requiredText(input, 'served_model'), route: requiredText(input, 'route'), currency: canonicalCurrency(input),
    effective_from: timestamp(input, 'effective_from'), effective_to: timestamp(input, 'effective_to', true), captured_at: timestamp(input, 'captured_at'),
    source: sourceText(input), source_version: requiredText(input, 'source_version'), rates,
    billing_basis: input?.billing_basis == null ? 'list_estimate' : requiredText(input, 'billing_basis'),
    applicability,
  };
  if (snapshot.effective_to && Date.parse(snapshot.effective_to) <= Date.parse(snapshot.effective_from)) throw new RangeError('effective_to must be after effective_from');
  const payload = JSON.stringify(stable(snapshot));
  return deepFreeze({ tariff_snapshot_id: crypto.createHash('sha256').update(payload).digest('hex'), ...snapshot });
}

function nullableTimestamp(input, key) {
  return input?.[key] == null ? null : timestamp(input, key);
}
function v2Rates(input) {
  const supplied = input?.rates;
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new TypeError('invalid rates');
  for (const key of Object.keys(supplied)) if (!RATE_FIELDS.includes(key)) throw new TypeError(`invalid rates.${key}`);
  const rates = {};
  for (const key of RATE_FIELDS) rates[key] = supplied[key] == null ? null : strictRate(supplied[key]);
  return rates;
}
function v2Applicability(input) {
  const supplied = input?.applicability;
  if (supplied != null && (typeof supplied !== 'object' || Array.isArray(supplied))) throw new TypeError('invalid applicability');
  for (const key of Object.keys(supplied || {})) if (!V2_APPLICABILITY_FIELDS.includes(key)) throw new TypeError(`invalid applicability.${key}`);
  const applicability = {};
  for (const key of V2_APPLICABILITY_FIELDS) {
    const value = supplied?.[key];
    applicability[key] = value == null ? null : key === 'context_threshold'
      ? strictRate(String(value))
      : requiredText(supplied, key);
  }
  return applicability;
}
function v2Validity(input) {
  const supplied = input?.validity;
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new TypeError('invalid validity');
  for (const key of Object.keys(supplied)) if (!['kind', 'effective_from', 'effective_to'].includes(key)) throw new TypeError(`invalid validity.${key}`);
  const kind = requiredText(supplied, 'kind', 32);
  if (!VALIDITY_KINDS.has(kind)) throw new TypeError('invalid validity.kind');
  const effective_from = nullableTimestamp(supplied, 'effective_from');
  const effective_to = nullableTimestamp(supplied, 'effective_to');
  if (kind === 'source_effective' && !effective_from) throw new TypeError('source_effective validity requires effective_from');
  if (kind === 'observed_catalog' && (effective_from || effective_to)) throw new TypeError('observed_catalog validity dates must be null');
  if (effective_to && !effective_from) throw new TypeError('effective_to requires effective_from');
  if (effective_to && Date.parse(effective_to) <= Date.parse(effective_from)) throw new RangeError('effective_to must be after effective_from');
  return { kind, effective_from, effective_to };
}
function createV2TariffSnapshot(input) {
  const snapshot = {
    schema_version: 2,
    provider: requiredText(input, 'provider'), served_model: requiredText(input, 'served_model'), route: requiredText(input, 'route'), currency: canonicalCurrency(input),
    captured_at: timestamp(input, 'captured_at'), validity: v2Validity(input),
    source: sourceText(input), source_version: requiredText(input, 'source_version'), rates: v2Rates(input),
    billing_basis: input?.billing_basis == null ? 'list_estimate' : requiredText(input, 'billing_basis'), applicability: v2Applicability(input),
  };
  const payload = JSON.stringify(stable(snapshot));
  return deepFreeze({ tariff_snapshot_id: crypto.createHash('sha256').update(payload).digest('hex'), ...snapshot });
}
function createTariffSnapshot(input) {
  if (input?.schema_version === undefined || input?.schema_version === null || input?.schema_version === 1) return createV1TariffSnapshot(input);
  if (input.schema_version === 2) return createV2TariffSnapshot(input);
  throw new TypeError('invalid schema_version');
}

function component(category, tokens, rate) {
  if (!Number.isSafeInteger(tokens) || tokens < 0) return { category, tokens: null, rate_per_million: rate, amount_decimal: null, status: 'missing_usage' };
  if (tokens === 0) return { category, tokens, rate_per_million: rate, amount_decimal: '0', status: 'priced' };
  if (rate == null) return { category, tokens, rate_per_million: null, amount_decimal: null, status: 'missing_rate' };
  const parsedRate = decimal(rate, { nonNegative: true });
  // Rate coefficients are bounded to 80 input digits and safe token counts to
  // 16 digits, so this exact 96-digit intermediate is intentional and never
  // crosses a floating-point or JSON boundary.
  if (parsedRate.coefficient.toString().replace('-', '').length + String(tokens).length > 96) {
    return { category, tokens, rate_per_million: rate, amount_decimal: null, status: 'unsafe_amount' };
  }
  return { category, tokens, rate_per_million: rate, amount_decimal: render({
    coefficient: parsedRate.coefficient * BigInt(tokens), scale: parsedRate.scale + 6,
  }), status: 'priced' };
}
function usageContext(usage) { return usage?.pricing_applicability || usage?.applicability || {}; }
// A billing dimension whose value is a sentinel for "no value" (the SDK reports inference_geo: "not_available") says nothing about the tariff.
const SENTINEL_DIMENSION_VALUES = new Set(['not_available', 'unknown', 'unspecified', 'none', '']);
// Drops billing dimensions whose value is a sentinel for "no value"; never throws. Returns a new plain object (possibly empty); null/undefined/non-object input → {}.
function dropSentinelBillingDimensions(dimensions) {
  const out = {};
  if (!dimensions || typeof dimensions !== 'object' || Array.isArray(dimensions)) return out;
  for (const [key, value] of Object.entries(dimensions)) {
    if (typeof value !== 'string') continue;
    if (SENTINEL_DIMENSION_VALUES.has(value.trim().toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}
function applicabilityIssues(usage, snapshot, { billingDimensions, occurredAt } = {}) {
  const context = { ...dropSentinelBillingDimensions(usageContext(usage)) };
  const dimensions = dropSentinelBillingDimensions(billingDimensions);
  for (const key of V2_APPLICABILITY_FIELDS) if (dimensions[key] != null) context[key] = dimensions[key];
  const issues = []; const assumed = [];
  for (const [key, expected] of Object.entries(snapshot.applicability || {})) if (expected !== null && context[key] !== expected) issues.push(`applicability.${key}`);
  if (snapshot.schema_version === 2) {
    // A reported premium tier or geography without catalog proof is priced at the standard
    // rate and labelled standard_rate_estimate; it is never a reason to leave the row unpriced.
    for (const [key, standard] of [['service_tier', 'standard'], ['speed', 'standard'], ['inference_geo', 'global']]) {
      if (context[key] != null && context[key] !== standard && snapshot.applicability[key] == null) assumed.push(key);
    }
    if (snapshot.validity.kind === 'source_effective' && occurredAt != null) {
      const occurred = timestamp({ occurred_at: occurredAt }, 'occurred_at');
      if (occurred < snapshot.validity.effective_from || (snapshot.validity.effective_to && occurred >= snapshot.validity.effective_to)) issues.push('validity.occurred_at');
    }
  }
  return { issues, assumed };
}

function priceCanonicalUsage(usage, snapshot, { view = 'original_estimate', billingDimensions, occurredAt } = {}) {
  if (!VIEWS.has(view)) throw new TypeError('invalid view');
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.tariff_snapshot_id) throw new TypeError('snapshot is required');
  const suppliedId = snapshot.tariff_snapshot_id;
  snapshot = createTariffSnapshot(snapshot);
  if (snapshot.tariff_snapshot_id !== suppliedId) throw new TypeError('tariff snapshot ID does not match its payload');
  const diagnostics = []; const { issues: missing, assumed } = applicabilityIssues(usage, snapshot, { billingDimensions, occurredAt });
  const buckets = exclusiveTokenBuckets(usage);
  if (!buckets) {
    diagnostics.push({ code: 'invalid_canonical_usage' });
    return { tariff_snapshot_id: snapshot.tariff_snapshot_id, currency: snapshot.currency, view, cost_basis: 'model_estimate', known_estimate_decimal: '0', complete: false, components: [], missing_components: ['canonical_usage'], diagnostics, billing_basis: snapshot.billing_basis };
  }
  const writesKnown = buckets.cache_write_5m !== null || buckets.cache_write_1h !== null;
  const classifiedWrites = (buckets.cache_write_5m || 0) + (buckets.cache_write_1h || 0);
  const unspecifiedWrites = buckets.cache_write === null ? null : writesKnown ? buckets.cache_write - classifiedWrites : buckets.cache_write;
  const unsupportedOutputCache = ['provider_cache_read_output', 'provider_cache_write_output']
    .some((field) => Number.isSafeInteger(usage?.[field]) && usage[field] > 0);
  const parts = [
    component('ordinary_input', buckets.input_uncached, snapshot.rates.ordinary_input),
    component('cached_input', buckets.cache_read, snapshot.rates.cached_input),
    ...(buckets.cache_write_5m !== null ? [component('cache_write_5m', buckets.cache_write_5m, snapshot.rates.cache_write_5m)] : []),
    ...(buckets.cache_write_1h !== null ? [component('cache_write_1h', buckets.cache_write_1h, snapshot.rates.cache_write_1h)] : []),
    ...(unspecifiedWrites !== 0 ? [component('cache_write_unspecified', unspecifiedWrites, snapshot.rates.cache_write_unspecified)] : []),
    unsupportedOutputCache
      ? { category: 'generated_output', tokens: null, rate_per_million: null, amount_decimal: null, status: 'unsupported_output_cache_pricing' }
      : component('generated_output', buckets.output_total, snapshot.rates.generated_output),
  ];
  if (unsupportedOutputCache) diagnostics.push({ code: 'unsupported_output_cache_pricing' });
  if (missing.length) {
    diagnostics.push({ code: 'inapplicable_tariff', fields: [...missing] });
    const blocked = parts.map((part) => ({ ...part, amount_decimal: null, status: 'inapplicable_tariff' }));
    return { tariff_snapshot_id: snapshot.tariff_snapshot_id, currency: snapshot.currency, view, cost_basis: 'model_estimate', known_estimate_decimal: '0', complete: false, components: blocked, missing_components: [...new Set(missing)], diagnostics, billing_basis: snapshot.billing_basis };
  }
  if (assumed.length) diagnostics.push({ code: 'standard_rate_assumed', fields: [...assumed] });
  for (const part of parts) if (part.status !== 'priced') missing.push(part.category);
  let total = '0'; for (const part of parts) if (part.amount_decimal !== null) total = decimalAdd(total, part.amount_decimal);
  return { tariff_snapshot_id: snapshot.tariff_snapshot_id, currency: snapshot.currency, view, cost_basis: 'model_estimate', known_estimate_decimal: total, complete: missing.length === 0, components: parts, missing_components: [...new Set(missing)], diagnostics, billing_basis: assumed.length ? 'standard_rate_estimate' : snapshot.billing_basis };
}

function compareBillingReport({ local, providerReport }) {
  const reasons = [];
  const scope = (record, role) => {
    const out = {};
    for (const key of ['currency', 'provider', 'billing_basis']) try { out[key] = key === 'currency' ? canonicalCurrency(record, key) : requiredText(record, key); } catch { reasons.push(`scope.${key}`); }
    for (const key of ['from', 'to']) try { out[key] = timestamp(record, key); } catch { reasons.push(`scope.${key}`); }
    if (out.from && out.to && Date.parse(out.to) <= Date.parse(out.from)) reasons.push('scope.period');
    for (const key of ['project_id', 'served_model', 'account_scope', 'provider_api', 'billing_provider', 'service_tier', 'speed_tier', 'processing_geo', 'pricing_region', 'context_regime', 'rate_plan', 'route']) if (record?.[key] != null) try { out[key] = requiredText(record, key); } catch { reasons.push(`scope.${key}`); }
    return out;
  };
  const localScope = scope(local, 'local'); const reportScope = scope(providerReport, 'provider');
  try { requiredText(providerReport, 'report_id'); } catch { reasons.push('report_id'); }
  if (!Number.isSafeInteger(providerReport?.revision) || providerReport.revision <= 0) reasons.push('revision');
  for (const key of ['currency', 'from', 'to', 'provider', 'billing_basis', 'project_id', 'served_model', 'account_scope', 'provider_api', 'billing_provider', 'service_tier', 'speed_tier', 'processing_geo', 'pricing_region', 'context_regime', 'rate_plan', 'route']) if (localScope[key] !== reportScope[key]) reasons.push(`scope.${key}`);
  if (reasons.length) return { comparable: false, reasons: [...new Set(reasons)], difference_decimal: null, partial: Boolean(local && !local.complete), provider_report: providerReport ? { report_id: providerReport.report_id, revision: providerReport.revision, source: providerReport.source } : null };
  let difference;
  try { difference = decimalSubtract(requiredText(local, 'known_estimate_decimal'), requiredText(providerReport, 'amount_decimal')); } catch { return { comparable: false, reasons: ['amount_decimal'], difference_decimal: null, partial: Boolean(local && !local.complete), provider_report: { report_id: providerReport.report_id, revision: providerReport.revision, source: providerReport.source } }; }
  return { comparable: true, reasons: [], difference_decimal: difference, partial: !local.complete, provider_report: { report_id: providerReport.report_id, revision: providerReport.revision, source: providerReport.source } };
}

module.exports = { SENTINEL_DIMENSION_VALUES, dropSentinelBillingDimensions, createTariffSnapshot, priceCanonicalUsage, compareBillingReport, decimalAdd, decimalSubtract, decimalMultiply, decimalDivide, scaleDecimal, canonicalRate, canonicalRateNumber };
