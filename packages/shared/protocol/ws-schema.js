'use strict';

// DraftSnapshot ordering: observed-ordinal migration, ordered hints and write evidence.
//
// Every other WS type keeps the presence-only contract it has always had (`requiredFields: ['type']`,
// payload additive). The versioned draft publication is the first type whose payload is a complete
// canonical snapshot plus an optional nested hint, so its contract is declared here as DATA —
// JSON-serializable field specs plus the cross-field rules they imply — and preserved verbatim into
// protocol/ws-schema.json by buildWsSchema(). The generator declares the family; this module is the
// one place that knows what the family's canonical fields mean, so no dependency, feature flag or
// extra module is needed and the generated artifacts stay a pure function of the message table.
//
// Validation is deliberately fail-closed and non-coercing: a canonical field is read as an OWN
// property (a prototype-supplied value is never a canonical value), enums are matched against
// explicit arrays (so `constructor`/`__proto__`/`toString` are never enum members), and nothing is
// guessed or invented — in particular, pending state is never turned into write evidence.

function ownerForDirection(direction) {
  if (direction === 'c2s') return 'ctm-server';
  if (direction === 's2c') return 'ctm-client';
  throw new Error(`unknown WS direction: ${direction}`);
}

const DRAFT_FAMILY = 'draft';
const DRAFT_SNAPSHOT_KIND = 'draft-snapshot';
const IDENTITY_MAX_LENGTH = 128;
const DRAFT_LABEL_MAX_LENGTH = 64;
const DRAFT_OBSERVED_ORDINAL_MAX = 1000000;
// The exact eight server states a canonical draft snapshot may carry.
const DRAFT_SERVER_STATES = Object.freeze([
  'ready', 'delivery_pending', 'attached', 'unconfirmed', 'failed', 'frozen', 'submitted', 'orphaned',
]);
// Mode is a closed pair; `token` is the durable default for anything that is not `path`.
const DRAFT_MODES = Object.freeze(['path', 'token']);
// The reconciler's existing wait reasons (lib/image-delivery-reconciler.js WAIT_REASONS).
const DRAFT_WAIT_REASONS = Object.freeze([
  'none', 'provider_busy', 'approval_open', 'choice_open', 'restoring', 'resuming', 'ack_blind',
]);
// Physical-write proof is only meaningful for an in-flight attachment.
const DRAFT_WRITE_PROOF_STATES = Object.freeze(['delivery_pending', 'unconfirmed']);

// Field kinds: identity (= bounded string, never coerced), string, boolean, integer, nullableInteger,
// enum, literalTrue. A spec may also carry `nonempty`, `maxLength`, `min`, `max` and the explicit
// legacy marker `absentMeansLegacyZero`.
const DRAFT_SNAPSHOT_FIELDS = Object.freeze([
  Object.freeze({ name: 'id', kind: 'identity', nonempty: true }),
  Object.freeze({ name: 'attachmentId', kind: 'identity', nonempty: true }),
  Object.freeze({ name: 'sessionId', kind: 'identity', nonempty: true }),
  Object.freeze({ name: 'ownerHostId', kind: 'identity', nonempty: true }),
  // Historical direct-API records may carry an empty request ID; a local upload still requires its
  // exact reserved ID, which is a producer rule, not a wire-shape rule.
  Object.freeze({ name: 'clientRequestId', kind: 'identity' }),
  // Empty for a pre-attempt hint whose producer has no tracked delivery yet.
  Object.freeze({ name: 'deliveryAttemptId', kind: 'identity' }),
  Object.freeze({ name: 'submittedInputId', kind: 'identity' }),
  // The ONLY absent-tolerant canonical field, and only for the documented legacy-record
  // path (a record/journal normalized to version 0 during recovery). A present-but-malformed value
  // is rejected; absence never turns a partial packet into a complete publication.
  Object.freeze({ name: 'stateVersion', kind: 'integer', min: 0, absentMeansLegacyZero: true }),
  Object.freeze({ name: 'revision', kind: 'integer', min: 1 }),
  Object.freeze({ name: 'etag', kind: 'string', nonempty: true }),
  Object.freeze({ name: 'state', kind: 'enum', values: DRAFT_SERVER_STATES }),
  Object.freeze({ name: 'provider', kind: 'string' }),
  Object.freeze({ name: 'mode', kind: 'enum', values: DRAFT_MODES }),
  Object.freeze({ name: 'ordinal', kind: 'integer', min: 0 }),
  // Observed scanner evidence: null, or the existing 1..1_000_000 bound — never inferred from
  // the legacy staging `ordinal` above.
  Object.freeze({ name: 'providerOrdinal', kind: 'nullableInteger', min: 1, max: DRAFT_OBSERVED_ORDINAL_MAX }),
  Object.freeze({ name: 'providerLabel', kind: 'string', maxLength: DRAFT_LABEL_MAX_LENGTH }),
  Object.freeze({ name: 'deliveryConfirmed', kind: 'boolean' }),
  Object.freeze({ name: 'deliveryConfirmedAt', kind: 'string' }),
  Object.freeze({ name: 'stateReason', kind: 'string' }),
  Object.freeze({ name: 'mimeType', kind: 'string', nonempty: true }),
  Object.freeze({ name: 'previewUrl', kind: 'string', nonempty: true }),
  Object.freeze({ name: 'editable', kind: 'boolean' }),
  Object.freeze({ name: 'createdAt', kind: 'string', nonempty: true }),
  Object.freeze({ name: 'updatedAt', kind: 'string', nonempty: true }),
]);

const DRAFT_HINT_FIELDS = Object.freeze([
  Object.freeze({ name: 'stateVersion', kind: 'integer', min: 0 }),
  Object.freeze({ name: 'deliveryAttemptId', kind: 'identity' }),
  Object.freeze({ name: 'hintSequence', kind: 'integer', min: 1 }),
  Object.freeze({ name: 'waitReason', kind: 'enum', values: DRAFT_WAIT_REASONS }),
  // Optional: omission means "no new evidence". When present the only admissible value is the
  // literal true — never false, so a hint can never revoke evidence it did not observe.
  Object.freeze({ name: 'providerWriteObserved', kind: 'literalTrue', optional: true }),
]);

// A hint may never override canonical identity/version: it is validated against its enclosing
// snapshot, and its write proof requires a nonempty, exactly matching attempt in an eligible state.
const DRAFT_HINT = Object.freeze({
  name: 'hint',
  optional: true,
  fields: DRAFT_HINT_FIELDS,
  mirrors: Object.freeze([
    Object.freeze({ field: 'stateVersion', parent: 'stateVersion', legacyAbsent: 0 }),
    Object.freeze({ field: 'deliveryAttemptId', parent: 'deliveryAttemptId' }),
  ]),
  proof: Object.freeze({ field: 'providerWriteObserved', attemptField: 'deliveryAttemptId', eligibleStates: DRAFT_WRITE_PROOF_STATES }),
});

const DRAFT_FAMILY_CONTRACT = Object.freeze({
  kind: DRAFT_SNAPSHOT_KIND,
  direction: 's2c',
  fields: DRAFT_SNAPSHOT_FIELDS,
  crossFields: Object.freeze([Object.freeze({ rule: 'id-equals-sessionId' })]),
  hint: DRAFT_HINT,
});

const FAMILY_CONTRACTS = Object.freeze({ [DRAFT_FAMILY]: DRAFT_FAMILY_CONTRACT });

function hasOwn(value, key) {
  return !!value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key);
}

function familyContractFor(family) {
  // Own-property lookup only: a family literally named `constructor`/`__proto__` is not a contract.
  return typeof family === 'string' && Object.prototype.hasOwnProperty.call(FAMILY_CONTRACTS, family)
    ? FAMILY_CONTRACTS[family]
    : null;
}

function jsonCopy(value) {
  return JSON.parse(JSON.stringify(value));
}

// The one place a field spec is interpreted. Returns null when the value satisfies the spec, or a
// short failure class ('type' | 'length' | 'empty' | 'range' | 'value' | 'unsupported-kind').
function fieldFailure(value, spec) {
  switch (spec.kind) {
    case 'identity':
    case 'string': {
      if (typeof value !== 'string') return 'type';
      const maxLength = spec.maxLength || (spec.kind === 'identity' ? IDENTITY_MAX_LENGTH : 0);
      if (maxLength && value.length > maxLength) return 'length';
      if (spec.nonempty === true && value.length === 0) return 'empty';
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : 'type';
    case 'integer':
    case 'nullableInteger': {
      if (spec.kind === 'nullableInteger' && value === null) return null;
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return 'type';
      if (spec.min !== undefined && value < spec.min) return 'range';
      if (spec.max !== undefined && value > spec.max) return 'range';
      return null;
    }
    case 'enum':
      if (typeof value !== 'string') return 'type';
      return spec.values.includes(value) ? null : 'value';
    case 'literalTrue':
      return value === true ? null : 'value';
    default:
      return `unsupported-kind:${String(spec.kind)}`;
  }
}

function fieldIsLegacyOptional(contract, name) {
  return (contract.fields || []).some((spec) => spec.name === name && spec.absentMeansLegacyZero === true);
}

function hintFailure(message, hint) {
  if (!hasOwn(message, hint.name)) return null;
  const value = message[hint.name];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return `invalid-field:${hint.name}`;
  for (const spec of hint.fields) {
    if (!hasOwn(value, spec.name)) {
      if (spec.optional === true) continue;
      return `missing-field:${hint.name}.${spec.name}`;
    }
    if (fieldFailure(value[spec.name], spec)) return `invalid-field:${hint.name}.${spec.name}`;
  }
  for (const mirror of hint.mirrors || []) {
    const expected = hasOwn(message, mirror.parent) ? message[mirror.parent] : mirror.legacyAbsent;
    if (value[mirror.field] !== expected) return `hint-mismatch:${mirror.field}`;
  }
  const proof = hint.proof;
  if (proof && value[proof.field] === true) {
    const attempt = value[proof.attemptField];
    if (typeof attempt !== 'string' || attempt.length === 0) return `invalid-field:${hint.name}.${proof.field}`;
    if (!proof.eligibleStates.includes(message.state)) return `invalid-field:${hint.name}.${proof.field}`;
  }
  return null;
}

function contractFailure(message, contract) {
  if (contract.kind !== DRAFT_SNAPSHOT_KIND) return `unsupported-contract:${String(contract.kind)}`;
  for (const spec of contract.fields) {
    if (!hasOwn(message, spec.name)) {
      if (spec.absentMeansLegacyZero === true) continue;
      return `missing-field:${spec.name}`;
    }
    if (fieldFailure(message[spec.name], spec)) return `invalid-field:${spec.name}`;
  }
  if (message.id !== message.sessionId) return 'identity-mismatch:id';
  return contract.hint ? hintFailure(message, contract.hint) : null;
}

function buildWsSchema(table = {}) {
  if (table.version !== 1 || !table.types || typeof table.types !== 'object') {
    throw new Error('WS message table version 1 is required');
  }
  const messages = {};
  for (const name of Object.keys(table.types).sort()) {
    const source = table.types[name];
    const contract = familyContractFor(source.family);
    if (contract && contract.direction !== source.direction) {
      throw new Error(`WS type ${name}: family "${source.family}" requires direction "${contract.direction}"`);
    }
    const row = {
      name,
      direction: source.direction,
      owner: ownerForDirection(source.direction),
      family: source.family,
      envelope: source.envelope,
      requiredFields: contract ? ['type', ...contract.fields.map((spec) => spec.name)] : ['type'],
    };
    // Deterministic, caller-independent metadata: a fresh JSON copy in declared order.
    if (contract) row.familyContract = jsonCopy(contract);
    messages[name] = row;
  }
  return {
    schemaVersion: 1,
    generatedFrom: 'protocol/message-table.json',
    messages,
  };
}

function validateWsMessage(message, schema, { direction } = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
    return { ok: false, reason: 'invalid-message' };
  }
  const messages = schema && typeof schema === 'object' ? schema.messages : null;
  if (!hasOwn(messages, message.type)) return { ok: false, reason: 'unregistered-type' };
  const row = messages[message.type];
  if (direction && row.direction !== direction) return { ok: false, reason: 'wrong-direction' };
  for (const field of row.requiredFields || []) {
    if (hasOwn(message, field)) continue;
    if (row.familyContract && fieldIsLegacyOptional(row.familyContract, field)) continue;
    return { ok: false, reason: `missing-field:${field}` };
  }
  if (row.familyContract) {
    const reason = contractFailure(message, row.familyContract);
    if (reason) return { ok: false, reason };
  }
  return { ok: true, type: message.type };
}

function renderWsSchemaMarkdown(schema) {
  const lines = [
    '# CTM WebSocket Protocol Schema',
    '',
    'Generated from `protocol/message-table.json`. Payload fields remain additive; only fields proven by the registry are required.',
    '',
    '| Message | Direction | Owner | Family | Envelope | Required fields |',
    '|---|---|---|---|---|---|',
  ];
  for (const row of Object.values(schema.messages)) {
    lines.push(`| \`${row.name}\` | ${row.direction} | ${row.owner} | ${row.family} | ${row.envelope} | ${row.requiredFields.map((field) => `\`${field}\``).join(', ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

module.exports = { buildWsSchema, ownerForDirection, renderWsSchemaMarkdown, validateWsMessage, DRAFT_OBSERVED_ORDINAL_MAX };
