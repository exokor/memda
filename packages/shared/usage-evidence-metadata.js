'use strict';

// Metadata is bounded evidence about an accounting row, never SDK output.
const MAX_METADATA_BYTES = 16 * 1024;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const CLOCK_BASIS = new Set(['dispatch', 'event', 'source_occurrence', 'observed_fallback']);
const OUTCOME_KIND = new Set(['completed', 'cancelled', 'error', 'unknown', 'verified_success', 'failure', 'user_accepted']);
const OUTCOME_SOURCE = new Set(['provider', 'runtime', 'adapter', 'verification', 'user_feedback']);
const CAPABILITY_ENUMS = {
  count_semantics: new Set(['inclusive', 'exclusive', 'disjoint', 'unknown']), counter_scope: new Set(['root_only', 'tree_inclusive', 'turn', 'session', 'unknown']),
  final_output: new Set(['terminal', 'provisional', 'unknown']), tree_model_usage: new Set(['supported', 'unsupported', 'unknown']), child_lineage: new Set(['supported', 'unsupported', 'unknown']),
  retry_visibility: new Set(['attempt', 'operation_only', 'unknown']), resume_semantics: new Set(['epoch', 'reset', 'inherited_baseline', 'unknown']),
};
// Transcript-ledger provenance: fidelity, tariff and file evidence the adapters attach to each attempt.
const COUNT_FIDELITY = new Set(['provider_record', 'transcript_output_lower_bound', 'counter_delta']);
const PROMPT_RESOLUTION = new Set(['resolved', 'unresolved']);
const TARIFF_SOURCE = new Set(['model_registry', 'model_facts', 'seed', 'brain_fallback']);
const MEMBER_KIND = new Set(['main', 'subagent']);
const SOURCE_EVIDENCE_GRADE = new Set(['provider_record', 'transcript_output_lower_bound', 'counter_delta', 'unknown']);
const SOURCE_FINALITY = new Set(['final', 'provisional', 'unknown']);
const BILLING_DIMENSIONS = new Set(['provider_api', 'billing_provider', 'account_scope', 'route', 'product', 'project', 'service_tier', 'inference_geo', 'speed', 'context_class']);
const LONG_ID_LIMIT = 240;
const MAX_LABELS = 16;
const OPAQUE = /^[A-Za-z0-9._:@/+\-]+$/;
function opaque(value, max = 160) { if (typeof value !== 'string' && typeof value !== 'number') return null; const text = String(value).trim(); return text && text.length <= max && OPAQUE.test(text) ? text : null; }
function finite(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SAFE ? value : null; }
function diagnostic(code) { return { code, source: 'metadata_normalizer' }; }
function capability(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = { verified: raw.verified === true, universal_completeness: false };
  for (const field of ['fixture_id', 'runtime_version', 'adapter_version']) { const value = opaque(raw[field]); if (value) out[field] = value; }
  for (const [field, allowed] of Object.entries(CAPABILITY_ENUMS)) if (allowed.has(raw[field])) out[field] = raw[field];
  return out;
}
function normalizeUsageMetadata(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const result = {};
  if (typeof raw.sdk_reported_cost_usd === 'number' && Number.isFinite(raw.sdk_reported_cost_usd) && raw.sdk_reported_cost_usd >= 0) result.sdk_reported_cost_usd = raw.sdk_reported_cost_usd;
  if (['claude_sdk_result', 'sdk_model_usage'].includes(raw.sdk_cost_source)) result.sdk_cost_source = raw.sdk_cost_source;
  for (const field of ['scope_identity', 'epoch', 'normalization_version', 'runtime_version', 'adapter_version', 'route_id', 'native_prompt_id', 'clock_id', 'requested_effort', 'applied_effort']) { const value = opaque(raw[field]); if (value) result[field] = value; }
  for (const field of ['provider_request_id', 'client_request_id', 'invocation_id', 'parent_invocation_id', 'agent_run_id', 'parent_agent_run_id', 'source_event', 'authority_source']) { const value = opaque(raw[field]); if (value) result[field] = value; }
  // Durable delegation identity is bounded evidence, not usage or proof that
  // the provider accepted a turn.  A missing provider turn remains explicitly null.
  for (const field of ['worker_session_id', 'caller_tool_use_id', 'client_message_id']) { const value = opaque(raw[field]); if (value) result[field] = value; }
  if (Number.isSafeInteger(raw.worker_generation) && raw.worker_generation > 0) result.worker_generation = raw.worker_generation;
  if (raw.worker_provider_turn_id === null) result.worker_provider_turn_id = null;
  else { const value = opaque(raw.worker_provider_turn_id); if (value) result.worker_provider_turn_id = value; }
  if (SOURCE_EVIDENCE_GRADE.has(raw.source_evidence_grade)) result.source_evidence_grade = raw.source_evidence_grade;
  if (SOURCE_FINALITY.has(raw.source_finality)) result.source_finality = raw.source_finality;
  if (raw.billing_dimensions && typeof raw.billing_dimensions === 'object' && !Array.isArray(raw.billing_dimensions)) {
    const dimensions = {}; for (const [key, value] of Object.entries(raw.billing_dimensions)) if (BILLING_DIMENSIONS.has(key)) { const clean = opaque(value); if (clean) dimensions[key] = clean; }
    if (Object.keys(dimensions).length) result.billing_dimensions = dimensions;
  }
  if (raw.field_sources && typeof raw.field_sources === 'object' && !Array.isArray(raw.field_sources)) {
    const fieldSources = {}; for (const [key, value] of Object.entries(raw.field_sources)) if (['requested_model', 'served_model', 'agent_role', 'invocation_id', 'billing_dimensions'].includes(key)) { const clean = opaque(value); if (clean) fieldSources[key] = clean; }
    if (Object.keys(fieldSources).length) result.field_sources = fieldSources;
  }
  if (CLOCK_BASIS.has(raw.clock_basis)) result.clock_basis = raw.clock_basis;
  for (const [field, allowed] of [['count_fidelity', COUNT_FIDELITY], ['prompt_resolution', PROMPT_RESOLUTION], ['tariff_source', TARIFF_SOURCE], ['member_kind', MEMBER_KIND]]) {
    if (allowed.has(raw[field])) result[field] = raw[field];
  }
  // supersedes: the observation id a reprice correction row replaces; repriced_at: its ISO stamp (both inside the opaque alphabet).
  for (const field of ['tariff_snapshot_id', 'agent_id', 'source_event', 'supersedes', 'repriced_at']) { const value = opaque(raw[field]); if (value) result[field] = value; }
  for (const field of ['file_identity', 'unpriced_reason']) { const value = opaque(raw[field], LONG_ID_LIMIT); if (value) result[field] = value; }
  for (const field of ['priced_components', 'derived_rates']) {
    if (!Array.isArray(raw[field])) continue;
    const labels = [...new Set(raw[field].map((value) => (typeof value === 'string' ? opaque(value) : null)).filter(Boolean))].slice(0, MAX_LABELS);
    if (labels.length) result[field] = labels;
  }
  if (Number.isSafeInteger(raw.line_byte_start) && raw.line_byte_start >= 0) result.line_byte_start = raw.line_byte_start;
  for (const field of ['aggregate', 'comparable']) if (typeof raw[field] === 'boolean') result[field] = raw[field];
  if (raw.pricing_applicability && typeof raw.pricing_applicability === 'object' && !Array.isArray(raw.pricing_applicability)) {
    const pricing = {}; for (const field of ['service_tier', 'region', 'context_threshold']) { const value = opaque(raw.pricing_applicability[field]); if (value) pricing[field] = value; }
    if (Object.keys(pricing).length) result.pricing_applicability = pricing;
  }
  if (Array.isArray(raw.covered_attempt_ids)) {
    const ids = raw.covered_attempt_ids.map((value) => opaque(value)); const invalid = ids.some((value) => value === null) || new Set(ids.filter(Boolean)).size > 500;
    if (invalid) { result.comparable = false; result.diagnostic = diagnostic('invalid_covered_attempt_ids'); } else if (ids.length) result.covered_attempt_ids = [...new Set(ids)];
  }
  const described = capability(raw.capabilities); if (described) result.capabilities = described;
  if (raw.timing && typeof raw.timing === 'object' && !Array.isArray(raw.timing)) {
    const timing = {}; const clockId = opaque(raw.timing.clock_id); for (const field of ['start_ms', 'end_ms', 'first_usable_ms', 'api_duration_ms']) { const value = finite(raw.timing[field]); if (value !== null) timing[field] = value; }
    const ordered = (timing.start_ms === undefined || timing.first_usable_ms === undefined || timing.start_ms <= timing.first_usable_ms) && (timing.first_usable_ms === undefined || timing.end_ms === undefined || timing.first_usable_ms <= timing.end_ms) && (timing.start_ms === undefined || timing.end_ms === undefined || timing.start_ms <= timing.end_ms);
    if (clockId && ordered && Object.keys(timing).length) result.timing = { clock_id: clockId, ...timing }; else if (Object.keys(raw.timing).length) result.diagnostic = diagnostic('invalid_timing_evidence');
  }
  if (raw.outcome_evidence && typeof raw.outcome_evidence === 'object' && !Array.isArray(raw.outcome_evidence)) {
    const { kind, source } = raw.outcome_evidence; const evidenceId = opaque(raw.outcome_evidence.evidence_id); const needsEvidence = kind === 'verified_success'; const needsFeedback = kind === 'user_accepted';
    if (OUTCOME_KIND.has(kind) && OUTCOME_SOURCE.has(source) && (!needsEvidence || (source === 'verification' && evidenceId)) && (!needsFeedback || source === 'user_feedback')) { result.outcome_evidence = { kind, source }; if (evidenceId) result.outcome_evidence.evidence_id = evidenceId; }
  }
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_METADATA_BYTES) return { rejected: true, comparable: false, diagnostic: diagnostic('metadata_size_exceeded') };
  return result;
}
module.exports = { MAX_METADATA_BYTES, MAX_SAFE, normalizeUsageMetadata };
