'use strict';

const { normalizeTokenUsage, sumTokenUsage } = require('./usage-contract');
const { reduceUsageObservations } = require('./usage-accounting');

const RECONCILED_FIELDS = [
  'input_total', 'output_total', 'cache_read_input', 'cache_write_input',
  'cache_write_5m_input', 'cache_write_1h_input', 'reasoning_output',
];
const CAPABILITY_FIELDS = [
  'count_semantics', 'counter_scope', 'final_output', 'tree_model_usage',
  'child_lineage', 'retry_visibility', 'resume_semantics', 'fixture_id',
  'runtime_version', 'adapter_version',
];
const unavailableCapabilities = () => Object.fromEntries(CAPABILITY_FIELDS.map((field) => [field, 'unavailable']));
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const scalar = (value) => value === null || value === undefined ? null : String(value);
const same = (left, right) => left !== null && left !== undefined && right !== null && right !== undefined && String(left) === String(right);
const opaque = (value, max = 160) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const CAPABILITY_VALUES = {
  count_semantics: new Set(['inclusive', 'exclusive', 'disjoint', 'unknown']),
  counter_scope: new Set(['root_only', 'tree_inclusive', 'turn', 'session', 'unknown']),
  final_output: new Set(['terminal', 'provisional', 'unknown']),
  tree_model_usage: new Set(['supported', 'unsupported', 'unknown']),
  child_lineage: new Set(['supported', 'unsupported', 'unknown']),
  retry_visibility: new Set(['attempt', 'operation_only', 'unknown']),
  resume_semantics: new Set(['epoch', 'reset', 'inherited_baseline', 'unknown']),
};

function canonicalUsage(usage) {
  const source = object(usage) ? usage : {};
  return normalizeTokenUsage(source, {
    shape: source.normalization_version || Object.prototype.hasOwnProperty.call(source, 'input_total') ? 'canonical' : undefined,
  });
}

function attemptMetadata(raw, selected) {
  const candidates = raw.filter((row) => object(row) && same(row.owner, selected.owner) && same(row.attempt_id, selected.attempt_id));
  const matching = candidates.find((row) => same(row.source_record_id, selected.source_record_id)
    && Number(row.revision ?? 0) === Number(selected.revision ?? 0));
  const metadata = object((matching || candidates[0])?.accounting_metadata) ? (matching || candidates[0]).accounting_metadata : {};
  return {
    owner: selected.owner,
    attempt_id: selected.attempt_id,
    scope_identity: scalar(metadata.scope_identity ?? matching?.scope_identity),
    epoch: metadata.epoch ?? matching?.epoch ?? selected.epoch,
    normalization_version: scalar(metadata.normalization_version ?? matching?.normalization_version),
    served_model: selected.served_model,
    usage_final: selected.usage_final === true,
    usage: selected.usage,
  };
}

function selectDetails(attempts) {
  const reduced = reduceUsageObservations(attempts.map((attempt) => ({ ...attempt, observation_type: 'attempt' })));
  return { details: reduced.attempts.map((selected) => attemptMetadata(attempts, selected)), diagnostics: reduced.diagnostics };
}

function aggregateKey(row) {
  const identity = opaque(row.source_record_id) ?? opaque(row.id);
  const owner = opaque(row.owner);
  return identity && owner ? `${identity}\u0000${owner}` : null;
}

function latestAggregates(aggregates) {
  const chosen = new Map();
  const invalid = [];
  for (const aggregate of aggregates) {
    if (!object(aggregate)) continue;
    const key = aggregateKey(aggregate);
    if (key === null) { invalid.push({ aggregate, revision_conflict: false }); continue; }
    const old = chosen.get(key);
    if (!old || Number(aggregate.revision ?? 0) > Number(old.aggregate.revision ?? 0)) chosen.set(key, { aggregate, revision_conflict: false });
    else if (Number(aggregate.revision ?? 0) === Number(old.aggregate.revision ?? 0)
      && JSON.stringify(aggregate) !== JSON.stringify(old.aggregate)) old.revision_conflict = true;
  }
  return [...chosen.values(), ...invalid];
}

function aggregateComparison(aggregate, details, revisionConflict = false) {
  const diagnostics = [];
  const suppliedCoverage = Array.isArray(aggregate.covered_attempt_ids) ? aggregate.covered_attempt_ids : [];
  const coverageValid = suppliedCoverage.length > 0 && suppliedCoverage.length <= 500
    && suppliedCoverage.every((value) => opaque(value) !== null);
  const covered = coverageValid ? suppliedCoverage : [];
  const unique = new Set(covered);
  const usage = canonicalUsage(aggregate.usage);
  const record = {
    id: opaque(aggregate.id), owner: opaque(aggregate.owner), scope_identity: opaque(aggregate.scope_identity),
    epoch: aggregate.epoch ?? null, normalization_version: scalar(aggregate.normalization_version),
    served_model: opaque(aggregate.served_model), covered_attempt_ids: covered, usage, usage_final: aggregate.usage_final === true,
    comparable: false, reasons: [], origin_prompt_id: scalar(aggregate.origin_prompt_id), occurred_at: scalar(aggregate.occurred_at),
  };
  if (aggregate.comparable !== true) record.reasons.push('aggregate_not_declared_comparable');
  if (revisionConflict) {
    record.reasons.push('conflicting_aggregate_revision');
    diagnostics.push({ code: 'conflicting_aggregate_revision', aggregate_id: record.id, message: 'Equal aggregate revisions have different payloads.' });
  }
  if (!record.owner || !record.scope_identity || record.epoch === null || !record.normalization_version || !record.usage_final || !record.served_model) record.reasons.push('missing_comparability_metadata');
  if (usage.valid === false) record.reasons.push('invalid_aggregate_usage');
  if (!coverageValid || unique.size !== covered.length) {
    record.reasons.push('aggregate_only_unknown_overlap');
    diagnostics.push({ code: 'aggregate_only_unknown_overlap', aggregate_id: record.id, message: 'Aggregate has no explicit unique covered attempt IDs.' });
  }
  const selected = [];
  for (const attemptId of covered) {
    const matches = details.filter((detail) => detail.owner === record.owner && detail.attempt_id === attemptId);
    if (matches.length !== 1) { record.reasons.push('unknown_or_ambiguous_covered_attempt'); continue; }
    const detail = matches[0]; selected.push(detail);
    if (detail.scope_identity !== record.scope_identity || detail.epoch !== record.epoch
      || detail.normalization_version !== record.normalization_version || detail.served_model !== record.served_model
      || detail.usage_final !== true || detail.usage.valid === false) {
      record.reasons.push('incompatible_covered_attempt');
    }
  }
  record.reasons = [...new Set(record.reasons)];
  record.comparable = record.reasons.length === 0;
  return { record, selected, diagnostics };
}

function residualUsage(aggregateUsage, detailedUsage, diagnostics, aggregateId) {
  const signed = {};
  for (const field of RECONCILED_FIELDS) {
    const aggregateValue = aggregateUsage[field];
    const detailedValue = detailedUsage[field];
    signed[field] = aggregateValue === null || detailedValue === null ? null : aggregateValue - detailedValue;
    if (signed[field] !== null && signed[field] < 0) diagnostics.push({ code: 'negative_residual_conflict', field, aggregate_id: aggregateId, residual: signed[field] });
  }
  return { signed, usage: canonicalUsage(signed) };
}

function reconcileUsageEvidence({ attempts = [], aggregates = [] } = {}) {
  if (!Array.isArray(attempts) || !Array.isArray(aggregates)) throw new TypeError('attempts and aggregates must be arrays');
  const selected = selectDetails(attempts);
  const diagnostics = [...selected.diagnostics];
  const comparisons = [];
  const residuals = [];
  const candidates = latestAggregates(aggregates).map(({ aggregate, revision_conflict }) => aggregateComparison(aggregate, selected.details, revision_conflict));
  const coverageFrequency = new Map();
  for (const candidate of candidates) if (candidate.record.comparable) {
    for (const detail of candidate.selected) {
      const key = `${detail.owner}\u0000${detail.attempt_id}`;
      coverageFrequency.set(key, (coverageFrequency.get(key) ?? 0) + 1);
    }
  }
  let nonAdditive = 0;
  for (const result of candidates) {
    diagnostics.push(...result.diagnostics);
    const comparison = result.record;
    const coverageKeys = result.selected.map((detail) => `${detail.owner}\u0000${detail.attempt_id}`);
    if (comparison.comparable && coverageKeys.some((key) => coverageFrequency.get(key) > 1)) {
      comparison.comparable = false;
      comparison.reasons.push('overlapping_aggregate_coverage');
      diagnostics.push({ code: 'overlapping_aggregate_coverage', aggregate_id: comparison.id, message: 'Overlapping aggregate residual is ambiguous and was excluded.' });
    }
    if (comparison.comparable) {
      const detailUsage = sumTokenUsage(result.selected.map((detail) => detail.usage));
      const residual = residualUsage(comparison.usage, detailUsage, diagnostics, comparison.id);
      comparison.signed_residual = residual.signed;
      if (RECONCILED_FIELDS.some((field) => residual.signed[field] !== null && residual.signed[field] < 0)) {
        comparison.comparable = false;
        comparison.reasons.push('negative_residual_conflict');
      } else if (residual.usage.valid === false) {
        comparison.comparable = false;
        comparison.reasons.push('invalid_residual_usage');
        diagnostics.push({ code: 'invalid_residual_usage', aggregate_id: comparison.id, message: 'Residual category relationships are invalid.' });
      } else residuals.push({ aggregate_id: comparison.id, owner: comparison.owner, scope_identity: comparison.scope_identity, usage: residual.usage, covered_attempt_ids: comparison.covered_attempt_ids });
    }
    if (!comparison.comparable) nonAdditive += 1;
    comparisons.push(comparison);
  }
  const totals = sumTokenUsage([...selected.details.map((detail) => detail.usage), ...residuals.map((row) => row.usage)]);
  return {
    comparisons, residuals, diagnostics,
    coverage: { selected_attempts: selected.details.length, comparable_aggregates: comparisons.filter((row) => row.comparable).length, additive_aggregates: residuals.length, non_additive_aggregates: nonAdditive, aggregate_only_unknown_overlap: comparisons.filter((row) => row.reasons.includes('aggregate_only_unknown_overlap')).length },
    totals,
  };
}

function describeUsageCapability({ adapter, runtimeVersion, descriptor = null } = {}) {
  const values = unavailableCapabilities();
  const adapterName = opaque(adapter);
  const runtime = opaque(runtimeVersion);
  const valid = object(descriptor) && adapterName !== null && runtime !== null
    && same(descriptor.adapter, adapterName) && same(descriptor.runtime_version, runtime)
    && opaque(descriptor.fixture_id) !== null && opaque(descriptor.adapter_version) !== null
    && Object.entries(CAPABILITY_VALUES).every(([field, allowed]) => descriptor[field] === undefined || allowed.has(descriptor[field]));
  if (valid) {
    values.fixture_id = descriptor.fixture_id;
    values.runtime_version = descriptor.runtime_version;
    values.adapter_version = descriptor.adapter_version;
    for (const [field, allowed] of Object.entries(CAPABILITY_VALUES)) values[field] = allowed.has(descriptor[field]) ? descriptor[field] : 'unavailable';
  }
  return { ...values, adapter: adapterName, runtime_version: runtime, verified: valid, universal_completeness: false };
}

module.exports = { reconcileUsageEvidence, describeUsageCapability };
