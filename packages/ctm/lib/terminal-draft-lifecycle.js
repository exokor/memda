'use strict';

// Canonical draft comparison and version allocation have no journal or database dependency.
const DRAFT_CANONICAL_FIELD_MAP = [
  ['attachmentId', 'attachment_id', 'attachmentId', 'string'],
  ['sessionId', 'session_id', 'sessionId', 'string'],
  ['ownerHostId', 'owner_host_instance_id', 'ownerHostId', 'string'],
  ['provider', 'provider', 'provider', 'string'],
  ['mode', 'mode', 'mode', 'mode'],
  ['clientRequestId', 'client_request_id', 'clientRequestId', 'string'],
  ['revision', 'revision', 'revision', 'number'],
  ['mimeType', 'mime_type', 'mimeType', 'string'],
  ['workingPath', 'working_path', 'workingPath', 'string'],
  ['currentFilename', 'current_filename', 'currentFilename', 'string'],
  ['currentHash', 'current_hash', 'currentHash', 'string'],
  ['state', 'state', 'state', 'string'],
  // The legacy staging rank (provider_ordinal) is the value existing callers already read as
  // `ordinal`; it stays mapped exactly as before.
  ['ordinal', 'provider_ordinal', 'ordinal', 'number'],
  // The DISTINCT real scanner evidence — never inferred from the legacy staging rank above.
  ['observedProviderOrdinal', 'observed_provider_ordinal', 'providerOrdinal', 'numberNullable'],
  ['providerLabel', 'provider_label', 'providerLabel', 'string'],
  ['deliveryAttemptId', 'delivery_attempt_id', 'deliveryAttemptId', 'string'],
  ['deliveryConfirmedAt', 'delivery_confirmed_at', 'deliveryConfirmedAt', 'string'],
  ['stateReason', 'state_reason', 'stateReason', 'string'],
  ['submittedInputId', 'submitted_input_id', 'submittedInputId', 'string'],
];
const DRAFT_CANONICAL_FIELDS = DRAFT_CANONICAL_FIELD_MAP.map(field => field[0]);

function draftLifecycleError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function _draftCanonicalRaw(value, rowKey, itemKey) {
  if (value == null) return undefined;
  if (Object.prototype.hasOwnProperty.call(value, rowKey) && value[rowKey] !== undefined) return value[rowKey];
  return value[itemKey];
}

// The complete canonical projection of a draft, from EITHER shape. This is the projection the
// equal-lifecycle-version diagnostic compares and the one the SQL writers persist.
function canonicalDraftProjection(value = {}) {
  const projection = {};
  for (const [name, rowKey, itemKey, type] of DRAFT_CANONICAL_FIELD_MAP) {
    const raw = _draftCanonicalRaw(value, rowKey, itemKey);
    if (type === 'number') projection[name] = Number(raw || 0);
    else if (type === 'numberNullable') projection[name] = raw == null || raw === '' ? null : Number(raw);
    // Both lanes already normalize the upload mode to 'token' when it is anything but 'path'
    // (the column default), so the comparator normalizes it the same way instead of treating a
    // legacy record that predates the field as a conflict.
    else if (type === 'mode') projection[name] = raw === 'path' ? 'path' : 'token';
    else projection[name] = raw == null ? '' : String(raw);
  }
  return projection;
}

/** Canonical field names that differ between the two records ([] = canonical-identical). */
function canonicalDraftDiff(left, right) {
  const a = canonicalDraftProjection(left);
  const b = canonicalDraftProjection(right);
  return DRAFT_CANONICAL_FIELDS.filter(field => a[field] !== b[field]);
}

function canonicalDraftEqual(left, right) {
  return canonicalDraftDiff(left, right).length === 0;
}

const DRAFT_STATE_VERSION_MAX = Number.MAX_SAFE_INTEGER;

// Strict lifecycle-version read for EVERY comparison/allocation boundary. The ONLY value that may
// normalize to legacy 0 is an ABSENT one (undefined/null/''). An explicitly malformed, negative,
// non-integer, non-numeric or oversized value fails closed — corrupt data is never reclassified as
// "legacy" and so can never silently win or lose an ordering decision.
function readDraftStateVersion(value, label = 'draft lifecycle version') {
  if (value == null || value === '') return { explicit: false, version: 0 };
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw draftLifecycleError('CTM_DRAFT_STATE_VERSION_INVALID', `${label} is invalid`);
  }
  return { explicit: true, version: value };
}

// Tolerant read for DISPLAY/API projections of a row that may predate state_version. Never used to
// make an ordering decision.
function legacyDraftStateVersion(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Legacy-0 base for version 0/absent, version+1 otherwise. Overflow fails before any write. */
function nextDraftStateVersion(value, label = 'draft lifecycle version') {
  const current = readDraftStateVersion(value, label).version;
  if (current >= DRAFT_STATE_VERSION_MAX) {
    throw draftLifecycleError('CTM_DRAFT_STATE_VERSION_OVERFLOW', `${label} would overflow`);
  }
  return current + 1;
}

module.exports = { DRAFT_CANONICAL_FIELDS, DRAFT_STATE_VERSION_MAX, canonicalDraftProjection, canonicalDraftDiff, canonicalDraftEqual, readDraftStateVersion, legacyDraftStateVersion, nextDraftStateVersion };
