'use strict';

const FIELDS = [
  'input_total', 'output_total', 'processed_total', 'provider_total',
  'cache_read_input', 'cache_write_input', 'cache_write_5m_input',
  'cache_write_1h_input', 'reasoning_output', 'input_without_cache_hit',
  'provider_cache_read_output', 'provider_cache_write_output',
  'accepted_prediction_output', 'rejected_prediction_output',
];

const RAW_SCALARS = new Set([
  ...FIELDS, 'input', 'output', 'input_tokens', 'output_tokens',
  'prompt_tokens', 'completion_tokens', 'cacheRead', 'cacheWrite',
  'cache_read_input_tokens', 'cache_creation_input_tokens', 'total_tokens',
  'cache_read_output_tokens', 'cache_write_output_tokens',
  'reasoning', 'reasoning_tokens', 'reasoning_output_tokens',
  'accepted_prediction_tokens', 'rejected_prediction_tokens',
]);
const DETAIL_FIELDS = [
  'cached_tokens', 'cache_write_tokens', 'reasoning_tokens',
  'accepted_prediction_tokens', 'rejected_prediction_tokens',
];
const APPLICABILITY = new Set(['reported', 'default_zero', 'not_applicable', 'unknown']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function has(object, key) {
  return isObject(object) && Object.prototype.hasOwnProperty.call(object, key);
}

function tokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function addDiagnostic(diagnostics, field, code, message) {
  diagnostics.push({ field, code, message });
}

function readCount(source, key, diagnostics, field = key) {
  if (!has(source, key) || source[key] === null) return null;
  const value = tokenCount(source[key]);
  if (value === null) {
    addDiagnostic(diagnostics, field, 'invalid_non_negative_safe_integer',
      `${field} must be a non-negative safe integer`);
  }
  return value;
}

function firstCount(source, keys, diagnostics, field) {
  for (const key of keys) {
    if (has(source, key)) return readCount(source, key, diagnostics, field);
  }
  return null;
}

function emptyValues() {
  return Object.fromEntries(FIELDS.map((field) => [field, null]));
}

function safeRawScalar(value) {
  return value === null || typeof value === 'number' || typeof value === 'boolean';
}

function rawUsage(source) {
  const raw = {};
  for (const key of RAW_SCALARS) {
    if (has(source, key) && safeRawScalar(source[key])) raw[key] = source[key];
  }
  for (const parent of [
    'input_tokens_details', 'prompt_tokens_details',
    'output_tokens_details', 'completion_tokens_details', 'cache_creation',
  ]) {
    if (!isObject(source[parent])) continue;
    const nested = {};
    const allowed = parent === 'cache_creation'
      ? ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']
      : DETAIL_FIELDS;
    for (const key of allowed) {
      if (has(source[parent], key) && safeRawScalar(source[parent][key])) {
        nested[key] = source[parent][key];
      }
    }
    raw[parent] = nested;
  }
  return raw;
}

function inferShape(source, provider, diagnostics) {
  if (has(source, 'input_total') || has(source, 'output_total')) return 'canonical';
  if (['input_tokens_details', 'prompt_tokens_details', 'output_tokens_details', 'completion_tokens_details']
    .some((key) => isObject(source[key]))) return 'openai';
  if (has(source, 'cache_read_input_tokens') || has(source, 'cache_creation_input_tokens')
    || isObject(source.cache_creation)) return 'anthropic';
  if (['input', 'output', 'cacheRead', 'cacheWrite'].some((key) => has(source, key))) return 'memda';
  const normalizedProvider = String(provider || '').toLowerCase();
  if (['anthropic', 'openai', 'codex', 'memda', 'disjoint'].includes(normalizedProvider)) {
    return normalizedProvider;
  }
  addDiagnostic(diagnostics, 'shape', 'unknown_usage_shape', 'The usage shape is unknown or ambiguous.');
  return 'unknown';
}

function setDerived(values, field, total) {
  values[field] = Number.isSafeInteger(total) && total >= 0 ? total : null;
}

function validateSubset(values, diagnostics, child, parent) {
  if (values[child] !== null && values[parent] !== null && values[child] > values[parent]) {
    addDiagnostic(diagnostics, child, 'subset_contradiction', `${child} cannot exceed ${parent}`);
  }
}

function normalizeApplicability(source) {
  const supplied = isObject(source._applicability) ? source._applicability : {};
  const value = (key) => APPLICABILITY.has(supplied[key]) ? supplied[key] : 'unknown';
  return {
    cache_read: value('cache_read'),
    cache_write: value('cache_write'),
    reasoning: value('reasoning'),
    exclusive_input: supplied.exclusive_input === true,
  };
}

function normalizeTokenUsage(raw, options = {}) {
  const source = isObject(raw) ? raw : {};
  const diagnostics = [];
  const requestedShape = options.shape === undefined ? null : String(options.shape).toLowerCase();
  const knownShapes = new Set(['anthropic', 'openai', 'codex', 'memda', 'disjoint', 'canonical']);
  const shape = requestedShape || inferShape(source, options.provider, diagnostics);
  const values = emptyValues();
  let applicability = {
    cache_read: 'unknown', cache_write: 'unknown', reasoning: 'unknown', exclusive_input: false,
  };

  if (requestedShape && !knownShapes.has(shape)) {
    addDiagnostic(diagnostics, 'shape', 'unknown_usage_shape', 'The requested usage shape is unsupported.');
  } else if (shape === 'canonical') {
    for (const field of FIELDS) {
      if (has(source, field)) values[field] = readCount(source, field, diagnostics, field);
    }
    applicability = normalizeApplicability(source);
    if (values.input_total !== null && values.cache_read_input !== null) {
      setDerived(values, 'input_without_cache_hit', values.input_total - values.cache_read_input);
    }
  } else if (shape === 'anthropic') {
    const baseInput = firstCount(source, ['input_tokens'], diagnostics, 'input_total');
    values.cache_read_input = firstCount(source, ['cache_read_input_tokens'], diagnostics, 'cache_read_input');
    values.cache_write_input = firstCount(source, ['cache_creation_input_tokens'], diagnostics, 'cache_write_input');
    values.cache_write_5m_input = firstCount(source.cache_creation || {},
      ['ephemeral_5m_input_tokens'], diagnostics, 'cache_write_5m_input');
    values.cache_write_1h_input = firstCount(source.cache_creation || {},
      ['ephemeral_1h_input_tokens'], diagnostics, 'cache_write_1h_input');
    values.output_total = firstCount(source, ['output_tokens'], diagnostics, 'output_total');
    applicability = {
      cache_read: values.cache_read_input !== null ? 'reported' : has(source, 'cache_read_input_tokens') ? 'unknown' : 'default_zero',
      cache_write: values.cache_write_input !== null ? 'reported' : has(source, 'cache_creation_input_tokens') ? 'unknown' : 'default_zero',
      reasoning: 'not_applicable',
      exclusive_input: true,
    };
    if (applicability.cache_read === 'default_zero') values.cache_read_input = 0;
    if (applicability.cache_write === 'default_zero') values.cache_write_input = 0;
    if (baseInput !== null && values.cache_read_input !== null && values.cache_write_input !== null) {
      setDerived(values, 'input_total', baseInput + values.cache_read_input + values.cache_write_input);
    }
    if (baseInput !== null && values.cache_write_input !== null) {
      setDerived(values, 'input_without_cache_hit', baseInput + values.cache_write_input);
    }
    if (values.cache_write_input !== null && values.cache_write_5m_input !== null
      && values.cache_write_1h_input !== null
      && values.cache_write_input !== values.cache_write_5m_input + values.cache_write_1h_input) {
      addDiagnostic(diagnostics, 'cache_write_input', 'subset_contradiction',
        'cache_write_input must equal known TTL partitions');
    }
  } else if (shape === 'openai' || shape === 'codex') {
    values.input_total = firstCount(source, ['input_tokens', 'prompt_tokens'], diagnostics, 'input_total');
    values.output_total = firstCount(source, ['output_tokens', 'completion_tokens'], diagnostics, 'output_total');
    const inputDetails = {
      ...(isObject(source.prompt_tokens_details) ? source.prompt_tokens_details : {}),
      ...(isObject(source.input_tokens_details) ? source.input_tokens_details : {}),
    };
    const outputDetails = {
      ...(isObject(source.completion_tokens_details) ? source.completion_tokens_details : {}),
      ...(isObject(source.output_tokens_details) ? source.output_tokens_details : {}),
    };
    values.cache_read_input = firstCount(inputDetails, ['cached_tokens'], diagnostics, 'cache_read_input');
    values.cache_write_input = firstCount(inputDetails, ['cache_write_tokens'], diagnostics, 'cache_write_input');
    values.reasoning_output = firstCount(outputDetails, ['reasoning_tokens'], diagnostics, 'reasoning_output');
    values.accepted_prediction_output = firstCount(outputDetails,
      ['accepted_prediction_tokens'], diagnostics, 'accepted_prediction_output');
    values.rejected_prediction_output = firstCount(outputDetails,
      ['rejected_prediction_tokens'], diagnostics, 'rejected_prediction_output');
    applicability = {
      cache_read: values.cache_read_input === null ? 'unknown' : 'reported',
      cache_write: values.cache_write_input === null ? 'unknown' : 'reported',
      reasoning: values.reasoning_output === null ? 'unknown' : 'reported',
      exclusive_input: false,
    };
    if (values.input_total !== null && values.cache_read_input !== null) {
      setDerived(values, 'input_without_cache_hit', values.input_total - values.cache_read_input);
    }
  } else if (shape === 'memda') {
    values.input_total = firstCount(source, ['input'], diagnostics, 'input_total');
    values.output_total = firstCount(source, ['output'], diagnostics, 'output_total');
    values.cache_read_input = firstCount(source, ['cacheRead'], diagnostics, 'cache_read_input');
    values.cache_write_input = firstCount(source, ['cacheWrite'], diagnostics, 'cache_write_input');
    applicability = {
      cache_read: values.cache_read_input === null ? 'unknown' : 'reported',
      cache_write: values.cache_write_input === null ? 'unknown' : 'reported',
      reasoning: 'not_applicable',
      exclusive_input: false,
    };
    if (values.input_total !== null && values.cache_read_input !== null) {
      setDerived(values, 'input_without_cache_hit', values.input_total - values.cache_read_input);
    }
  } else if (shape === 'disjoint') {
    const input = firstCount(source, ['input'], diagnostics, 'input_total');
    const output = firstCount(source, ['output'], diagnostics, 'output_total');
    values.cache_read_input = firstCount(source, ['cacheRead'], diagnostics, 'cache_read_input');
    values.cache_write_input = firstCount(source, ['cacheWrite'], diagnostics, 'cache_write_input');
    values.reasoning_output = firstCount(source, ['reasoning'], diagnostics, 'reasoning_output');
    applicability = {
      cache_read: values.cache_read_input === null ? 'unknown' : 'reported',
      cache_write: values.cache_write_input === null ? 'unknown' : 'reported',
      reasoning: values.reasoning_output === null ? 'unknown' : 'reported',
      exclusive_input: true,
    };
    if (input !== null && values.cache_read_input !== null && values.cache_write_input !== null) {
      setDerived(values, 'input_total', input + values.cache_read_input + values.cache_write_input);
      setDerived(values, 'input_without_cache_hit', input + values.cache_write_input);
    }
    if (output !== null && values.reasoning_output !== null) {
      setDerived(values, 'output_total', output + values.reasoning_output);
    }
  }

  if (values.provider_cache_read_output === null) {
    values.provider_cache_read_output = firstCount(source,
      ['provider_cache_read_output', 'cache_read_output_tokens'], diagnostics, 'provider_cache_read_output');
  }
  if (values.provider_cache_write_output === null) {
    values.provider_cache_write_output = firstCount(source,
      ['provider_cache_write_output', 'cache_write_output_tokens'], diagnostics, 'provider_cache_write_output');
  }
  if (values.reasoning_output === null) {
    values.reasoning_output = firstCount(source,
      ['reasoning_output', 'reasoning_output_tokens', 'reasoning_tokens'], diagnostics, 'reasoning_output');
  }
  if (values.accepted_prediction_output === null) {
    values.accepted_prediction_output = firstCount(source,
      ['accepted_prediction_output', 'accepted_prediction_tokens'], diagnostics, 'accepted_prediction_output');
  }
  if (values.rejected_prediction_output === null) {
    values.rejected_prediction_output = firstCount(source,
      ['rejected_prediction_output', 'rejected_prediction_tokens'], diagnostics, 'rejected_prediction_output');
  }

  if (shape === 'canonical' && source.valid === false) {
    addDiagnostic(diagnostics, 'usage', 'invalid_source_evidence', 'Source normalization rejected this evidence.');
  }
  validateSubset(values, diagnostics, 'cache_write_input', 'input_total');
  if (values.input_total !== null && values.cache_read_input !== null && values.cache_write_input !== null &&
    values.cache_read_input + values.cache_write_input > values.input_total) {
    addDiagnostic(diagnostics, 'cache_write_input', 'subset_contradiction', 'Disjoint input cache buckets cannot exceed input_total.');
  }
  for (const ttl of ['cache_write_5m_input', 'cache_write_1h_input']) validateSubset(values, diagnostics, ttl, 'cache_write_input');
  if (values.cache_write_input !== null && values.cache_write_5m_input !== null && values.cache_write_1h_input !== null &&
    values.cache_write_5m_input + values.cache_write_1h_input !== values.cache_write_input) {
    addDiagnostic(diagnostics, 'cache_write_input', 'subset_contradiction', 'Known TTL partitions must equal cache_write_input.');
  }
  validateSubset(values, diagnostics, 'cache_read_input', 'input_total');
  for (const field of [
    'reasoning_output', 'accepted_prediction_output', 'rejected_prediction_output',
    'provider_cache_read_output', 'provider_cache_write_output',
  ]) validateSubset(values, diagnostics, field, 'output_total');

  if (values.input_total !== null && values.output_total !== null) {
    const processed = values.input_total + values.output_total;
    if (shape === 'canonical' && has(source, 'processed_total')
      && tokenCount(source.processed_total) !== null && source.processed_total !== processed) {
      addDiagnostic(diagnostics, 'processed_total', 'reported_total_mismatch',
        'processed_total does not match input_total plus output_total');
    }
    setDerived(values, 'processed_total', processed);
    values.provider_total = processed;
  }
  if (has(source, 'total_tokens') && values.processed_total !== null
    && tokenCount(source.total_tokens) !== null && source.total_tokens !== values.processed_total) {
    addDiagnostic(diagnostics, 'total_tokens', 'reported_total_mismatch',
      'total_tokens does not match derived processed_total');
  }
  if (diagnostics.length) {
    values.processed_total = null;
    values.provider_total = null;
    if (diagnostics.some((entry) => entry.field === 'cache_read_input')) {
      values.input_without_cache_hit = null;
    }
  }
  return {
    ...values,
    normalization_version: '1',
    valid: diagnostics.length === 0,
    diagnostics,
    raw_usage: rawUsage(shape === 'canonical' && isObject(source.raw_usage) ? source.raw_usage : source),
    _shape: shape,
    _source_shape: knownShapes.has(source._source_shape) ? source._source_shape : knownShapes.has(source._shape) ? source._shape : shape,
    _applicability: applicability,
  };
}

function exclusiveTokenBuckets(canonical) {
  if (!isObject(canonical) || canonical.normalization_version !== '1' || canonical.valid === false) return null;
  const input = tokenCount(canonical.input_total);
  const output = tokenCount(canonical.output_total);
  const cacheRead = tokenCount(canonical.cache_read_input);
  const cacheWrite = tokenCount(canonical.cache_write_input);
  const reasoning = tokenCount(canonical.reasoning_output);
  const app = normalizeApplicability(canonical);
  const inputUncached = input === null || cacheRead === null || cacheWrite === null
    ? null : input - cacheRead - cacheWrite;
  const outputNonReasoning = output === null || (reasoning === null && app.reasoning === 'unknown')
    ? null : output - (reasoning || 0);
  return {
    input_uncached: inputUncached !== null && inputUncached >= 0 ? inputUncached : null,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    cache_write_5m: tokenCount(canonical.cache_write_5m_input),
    cache_write_1h: tokenCount(canonical.cache_write_1h_input),
    output_non_reasoning: outputNonReasoning !== null && outputNonReasoning >= 0 ? outputNonReasoning : null,
    reasoning,
    output_total: output,
  };
}

function normalizeCacheObservation(raw) {
  const source = isObject(raw) ? raw : {};
  const diagnostics = [];
  const validLayers = new Set(['provider_prefix', 'provider_output', 'application_response']);
  const validDirections = new Set(['input', 'output']);
  const validDecisions = new Set(['hit', 'partial_hit', 'miss', 'bypass', 'disabled', 'unknown']);
  for (const [field, allowed] of [
    ['layer', validLayers], ['direction', validDirections], ['decision', validDecisions],
  ]) if (!allowed.has(source[field])) addDiagnostic(diagnostics, field, `invalid_${field}`, `invalid ${field}`);
  const value = {
    layer: typeof source.layer === 'string' ? source.layer : null,
    direction: typeof source.direction === 'string' ? source.direction : null,
    decision: typeof source.decision === 'string' ? source.decision : null,
  };
  for (const field of ['eligible_tokens', 'hit_tokens', 'miss_tokens', 'write_tokens']) {
    value[field] = readCount(source, field, diagnostics, field);
  }
  if (value.eligible_tokens !== null && value.hit_tokens !== null && value.hit_tokens > value.eligible_tokens) {
    addDiagnostic(diagnostics, 'hit_tokens', 'subset_contradiction', 'hit_tokens cannot exceed eligible_tokens');
  }
  if (value.eligible_tokens !== null && value.miss_tokens !== null && value.miss_tokens > value.eligible_tokens) {
    addDiagnostic(diagnostics, 'miss_tokens', 'subset_contradiction', 'miss_tokens cannot exceed eligible_tokens');
  }
  if (value.eligible_tokens !== null && value.hit_tokens !== null && value.miss_tokens !== null
    && value.hit_tokens + value.miss_tokens > value.eligible_tokens) {
    addDiagnostic(diagnostics, 'miss_tokens', 'subset_contradiction', 'hit_tokens plus miss_tokens cannot exceed eligible_tokens');
  }
  if (value.miss_tokens === null && value.eligible_tokens !== null && value.hit_tokens !== null
    && value.layer === 'provider_prefix' && value.direction === 'input'
    && ['hit', 'miss', 'partial_hit'].includes(value.decision)) {
    value.miss_tokens = value.eligible_tokens - value.hit_tokens;
  }
  value.reused_response_tokens = readCount(source, 'reused_response_tokens', diagnostics, 'reused_response_tokens');
  value.reused_response_token_basis = typeof source.reused_response_token_basis === 'string'
    && source.reused_response_token_basis.length <= 64 ? source.reused_response_token_basis : null;
  if (has(source, 'reused_response_token_basis') && source.reused_response_token_basis !== null
    && value.reused_response_token_basis === null) {
    addDiagnostic(diagnostics, 'reused_response_token_basis', 'invalid_token_basis',
      'reused_response_token_basis must be a short string or null');
  }
  value.provider_dispatch_avoided = typeof source.provider_dispatch_avoided === 'boolean'
    ? source.provider_dispatch_avoided : null;
  if (has(source, 'provider_dispatch_avoided') && source.provider_dispatch_avoided !== null
    && value.provider_dispatch_avoided === null) {
    addDiagnostic(diagnostics, 'provider_dispatch_avoided', 'invalid_boolean',
      'provider_dispatch_avoided must be a boolean or null');
  }
  value.origin_response_id = typeof source.origin_response_id === 'string'
    && source.origin_response_id.length <= 256 ? source.origin_response_id : null;
  if (has(source, 'origin_response_id') && source.origin_response_id !== null
    && value.origin_response_id === null) {
    addDiagnostic(diagnostics, 'origin_response_id', 'invalid_origin_response_id',
      'origin_response_id must be a bounded opaque string or null');
  }
  return {
    ...value,
    is_miss: value.decision === 'miss',
    is_miss_for_metrics: value.decision === 'miss',
    bypassed: value.decision === 'bypass' || value.decision === 'disabled',
    valid: diagnostics.length === 0,
    diagnostics,
    normalization_version: '1',
  };
}

function sumTokenUsage(list) {
  const rows = Array.isArray(list) ? list.filter(isObject) : [];
  const values = {};
  const known_subtotals = {};
  const missing_counts = {};
  for (const field of FIELDS) {
    let total = 0;
    let missing = 0;
    for (const row of rows) {
      const value = row.valid === false ? null : tokenCount(row[field]);
      if (value === null) missing += 1;
      else total += value;
    }
    values[field] = rows.length > 0 && missing === 0 && Number.isSafeInteger(total) ? total : null;
    known_subtotals[field] = total;
    missing_counts[field] = missing;
  }
  if (values.input_total === null || values.output_total === null) values.processed_total = null;
  return { ...values, known_subtotals, missing_counts };
}

function priceTokenUsage(canonical, rates = {}) {
  const buckets = exclusiveTokenBuckets(canonical);
  const missing_categories = [];
  const line_items = [];
  const basis = {};
  let known_subtotal_usd = 0;
  let complete = !!buckets && canonical.valid !== false;
  const rate = (field) => typeof rates[field] === 'number' && Number.isFinite(rates[field]) && rates[field] >= 0
    ? rates[field] : null;
  function addLine(label, tokens, rateField, applicable = true) {
    const tariff = rate(rateField);
    basis[rateField] = tariff;
    if (!applicable || tokens === 0) return;
    if (tokens === null || tariff === null) {
      complete = false;
      if (!missing_categories.includes(label)) missing_categories.push(label);
      return;
    }
    const cost = tokens * tariff / 1_000_000;
    known_subtotal_usd += cost;
    line_items.push({ label, count: tokens, rate_per_1m_usd: tariff, cost_usd: cost });
  }
  if (!buckets) {
    complete = false;
    missing_categories.push('input');
  } else {
    const app = normalizeApplicability(canonical);
    addLine('input', buckets.input_uncached, 'input');
    addLine('cacheRead', buckets.cache_read, 'cacheRead', app.cache_read !== 'not_applicable');
    const ttl5m = buckets.cache_write_5m;
    const ttl1h = buckets.cache_write_1h;
    if (ttl5m !== null || ttl1h !== null) {
      addLine('cacheWrite5m', ttl5m, 'cacheWrite5m');
      addLine('cacheWrite1h', ttl1h, 'cacheWrite1h');
      addLine('cacheWrite', buckets.cache_write === null ? null : buckets.cache_write - (ttl5m || 0) - (ttl1h || 0), 'cacheWrite');
    } else {
      addLine('cacheWrite', buckets.cache_write, 'cacheWrite', app.cache_write !== 'not_applicable');
    }
    addLine('output', buckets.output_total, 'output');
  }
  known_subtotal_usd = Math.round(known_subtotal_usd * 1e15) / 1e15;
  return {
    cost_usd: complete ? known_subtotal_usd : null,
    known_subtotal_usd,
    complete,
    missing_categories,
    buckets: buckets || {
      input_uncached: null, cache_read: null, cache_write: null, cache_write_5m: null,
      cache_write_1h: null, output_non_reasoning: null, reasoning: null, output_total: null,
    },
    line_items,
    rates: basis,
    rate_basis: 'dollars_per_1m_tokens',
  };
}

module.exports = {
  normalizeTokenUsage,
  exclusiveTokenBuckets,
  normalizeCacheObservation,
  sumTokenUsage,
  priceTokenUsage,
};
