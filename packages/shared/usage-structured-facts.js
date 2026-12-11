'use strict';

const crypto = require('node:crypto');

const OPAQUE = /^[A-Za-z0-9._:@/+\-]+$/;
const ID_LIMIT = 160;
const DIMENSIONS = new Set(['provider_api', 'billing_provider', 'account_scope', 'route', 'product', 'project', 'service_tier', 'inference_geo', 'speed', 'context_class']);
const EVENT_KINDS = new Set(['source_usage', 'identity_correction', 'price_correction']);
const ROLES = new Set(['primary', 'subagent', 'delegated', 'unknown']);
const ROLE_SOURCES = new Set(['member_kind', 'tool_result', 'explicit_root_mapping', 'explicit_parent_link', 'provider_query_source', 'unknown']);
const REQUESTED_MODEL_SOURCES = new Set(['api_request', 'invocation_request', 'turn_configuration', 'unknown']);
const SERVED_MODEL_SOURCES = new Set(['response_record', 'cli_reported', 'turn_configuration', 'unknown']);
const PRICE_VIEWS = new Set(['original_estimate', 'explicit_reprice']);

function opaque(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if ((typeof value !== 'string' && typeof value !== 'number') || !OPAQUE.test(String(value).trim()) || Buffer.byteLength(String(value).trim()) > ID_LIMIT) throw new TypeError(`${field} must be a bounded opaque ID`);
  return String(value).trim();
}
function member(value, field, allowed) {
  if (value === undefined || value === null || value === '') return null;
  if (!allowed.has(value)) throw new TypeError(`${field} is not allowed`);
  return value;
}
function sourceKey(value, field) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || Buffer.byteLength(value.trim()) > ID_LIMIT) throw new TypeError(`${field} must be a bounded source identity`);
  return value.trim();
}
function money(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 80 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new TypeError('known_cost_decimal must be canonical non-negative decimal text');
  return value.includes('.') ? value.replace(/(?:\.0+|(?<=\d)0+)$/, '').replace(/\.$/, '') : value;
}
function dimensions(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('billing_dimensions must be an object');
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!DIMENSIONS.has(key)) throw new TypeError(`billing_dimensions.${key} is not allowed`);
    result[key] = opaque(raw, `billing_dimensions.${key}`);
  }
  return result;
}
function createCanonicalCallId(owner, source, sourceRecordId) {
  const cleanOwner = opaque(owner, 'owner'); const cleanSource = sourceKey(source, 'source'); const cleanRecord = sourceKey(sourceRecordId, 'source_record_id');
  if (!cleanOwner || !cleanSource || !cleanRecord) throw new TypeError('owner, source and source_record_id are required');
  return crypto.createHash('sha256').update(JSON.stringify(['ctm-call-v1', cleanOwner, cleanSource, cleanRecord])).digest('hex');
}
function normalizeStructuredUsageFacts(owner, raw = {}, { allowCanonicalMaterialization = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('structured usage facts must be an object');
  const source = raw.source == null ? null : sourceKey(raw.source, 'source'); const sourceRecordId = raw.source_record_id == null ? null : sourceKey(raw.source_record_id, 'source_record_id');
  const derived = source && sourceRecordId ? createCanonicalCallId(owner, source, sourceRecordId) : null;
  const supplied = opaque(raw.canonical_call_id, 'canonical_call_id');
  const reservedCanonical = source === 'usage_canonical';
  if (reservedCanonical && !allowCanonicalMaterialization) throw new TypeError('usage_canonical is reserved for owner materialization');
  if (reservedCanonical) {
    if (!/^[a-f0-9]{64}$/.test(sourceRecordId || '') || supplied !== sourceRecordId) throw new TypeError('canonical materialization must use its elected canonical_call_id');
  } else if (supplied && derived && supplied !== derived) throw new TypeError('canonical_call_id must match the derived source identity');
  const sourceRevision = raw.source_revision === undefined || raw.source_revision === null || raw.source_revision === '' ? null : raw.source_revision;
  if (sourceRevision !== null && (!Number.isSafeInteger(sourceRevision) || sourceRevision < 1)) throw new TypeError('source_revision must be a positive safe integer');
  const currency = raw.currency === undefined || raw.currency === null || raw.currency === '' ? null : raw.currency;
  if (currency !== null && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))) throw new TypeError('currency must be a three-letter uppercase code');
  if (raw.pricing_complete !== undefined && raw.pricing_complete !== null && typeof raw.pricing_complete !== 'boolean') throw new TypeError('pricing_complete must be boolean');
  const schemaVersion = raw.evidence_schema_version === undefined || raw.evidence_schema_version === null || raw.evidence_schema_version === '' ? null : raw.evidence_schema_version;
  if (schemaVersion !== null && (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1)) throw new TypeError('evidence_schema_version must be a positive safe integer');
  return {
    canonical_call_id: supplied || derived, provider_request_id: opaque(raw.provider_request_id, 'provider_request_id'), client_request_id: opaque(raw.client_request_id, 'client_request_id'),
    invocation_id: opaque(raw.invocation_id, 'invocation_id'), parent_invocation_id: opaque(raw.parent_invocation_id, 'parent_invocation_id'), source_revision: sourceRevision,
    event_kind: member(raw.event_kind, 'event_kind', EVENT_KINDS), usage_source_observation_id: opaque(raw.usage_source_observation_id, 'usage_source_observation_id'),
    price_view: member(raw.price_view, 'price_view', PRICE_VIEWS), agent_role: member(raw.agent_role, 'agent_role', ROLES), role_source: member(raw.role_source, 'role_source', ROLE_SOURCES),
    requested_model_source: member(raw.requested_model_source, 'requested_model_source', REQUESTED_MODEL_SOURCES), served_model_source: member(raw.served_model_source, 'served_model_source', SERVED_MODEL_SOURCES),
    billing_dimensions: dimensions(raw.billing_dimensions), currency, known_cost_decimal: money(raw.known_cost_decimal), pricing_complete: raw.pricing_complete ?? null, evidence_schema_version: schemaVersion,
  };
}

module.exports = { createCanonicalCallId, normalizeStructuredUsageFacts };
