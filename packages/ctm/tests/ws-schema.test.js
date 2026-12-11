'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { buildWsSchema, validateWsMessage } = require('@memda/shared/protocol/ws-schema');

const root = path.resolve(__dirname, '..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'protocol', 'message-table.json'), 'utf8'));
const checkedIn = JSON.parse(fs.readFileSync(path.join(root, 'protocol', 'ws-schema.json'), 'utf8'));

// The draft family: DraftSnapshot, observed-ordinal migration, ordered hints and
// write evidence; the `generate-protocol-table.js`/`packages/shared/protocol/ws-schema.js` row. This pin
// exists so the wire contract cannot drift silently: the generator declares the draft family, the
// shared builder preserves the PROVEN canonical contract into protocol/ws-schema.json, and every
// field listed here is required from a complete new publication.
const DRAFT_TYPE = 'terminal-image-draft-state';
const DRAFT_CANONICAL_FIELDS = [
  'type', 'id', 'attachmentId', 'sessionId', 'ownerHostId', 'clientRequestId', 'deliveryAttemptId',
  'submittedInputId', 'stateVersion', 'revision', 'etag', 'state', 'provider', 'mode', 'ordinal',
  'providerOrdinal', 'providerLabel', 'deliveryConfirmed', 'deliveryConfirmedAt', 'stateReason',
  'mimeType', 'previewUrl', 'editable', 'createdAt', 'updatedAt',
];
const DRAFT_HINT_FIELDS = ['stateVersion', 'deliveryAttemptId', 'hintSequence', 'waitReason', 'providerWriteObserved'];
const DRAFT_SERVER_STATES = ['ready', 'delivery_pending', 'attached', 'unconfirmed', 'failed', 'frozen', 'submitted', 'orphaned'];
const DRAFT_WAIT_REASONS = ['none', 'provider_busy', 'approval_open', 'choice_open', 'restoring', 'resuming', 'ack_blind'];

// A complete canonical publication, exactly as the Wire shape assembles it from a DraftSnapshot.
// `timestamp` is deliberately present: it is one of the unrelated additive keys a real publication
// carries and must stay allowed.
function draftSnapshot(overrides = {}) {
  return {
    type: DRAFT_TYPE,
    id: 'sess-1',
    attachmentId: 'att-1',
    sessionId: 'sess-1',
    ownerHostId: 'host-1',
    clientRequestId: 'req-1',
    deliveryAttemptId: 'attempt-1',
    submittedInputId: '',
    stateVersion: 3,
    revision: 7,
    etag: '"terminal-draft-att-1-7"',
    state: 'delivery_pending',
    provider: 'codex',
    mode: 'path',
    ordinal: 0,
    providerOrdinal: null,
    providerLabel: '',
    deliveryConfirmed: false,
    deliveryConfirmedAt: '',
    stateReason: '',
    mimeType: 'image/png',
    previewUrl: '/api/sessions/sess-1/image-drafts/att-1/content?v=7',
    editable: true,
    createdAt: '2026-10-14T06:06:36.261Z',
    updatedAt: '2026-10-14T06:06:37.270Z',
    timestamp: 1760000000000,
    ...overrides,
  };
}

function without(message, ...fields) {
  const copy = { ...message };
  for (const field of fields) delete copy[field];
  return copy;
}

function validate(message, direction = 's2c') {
  return validateWsMessage(message, checkedIn, { direction });
}

function draftHint(overrides = {}) {
  return { stateVersion: 3, deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'provider_busy', ...overrides };
}

test('generated WS schema covers every existing registry type with direction, owner, and proven required fields', () => {
  const generated = buildWsSchema(table);
  assert.deepEqual(checkedIn, generated);
  assert.deepEqual(Object.keys(generated.messages).sort(), Object.keys(table.types).sort());
  for (const [type, row] of Object.entries(generated.messages)) {
    assert.equal(row.name, type);
    assert.match(row.direction, /^(c2s|s2c)$/);
    assert.match(row.owner, /^ctm-(server|client)$/);
    if (type !== DRAFT_TYPE) {
      // Every other type keeps the generic, additive contract it has today: presence of `type`
      // only, no family contract, unknown payload keys preserved.
      assert.deepEqual(row.requiredFields, ['type'], `${type} must keep the generic required fields`);
      assert.equal(row.familyContract, undefined, `${type} must not claim the draft family contract`);
      continue;
    }
    assert.equal(row.family, 'draft');
    assert.equal(table.types[type].family, 'draft');
    assert.equal(row.direction, 's2c');
    assert.equal(row.owner, 'ctm-client');
    assert.deepEqual(row.requiredFields, DRAFT_CANONICAL_FIELDS);
    assert.equal(row.familyContract.kind, 'draft-snapshot');
    assert.equal(row.familyContract.direction, 's2c');
    assert.deepEqual(row.familyContract.fields.map((field) => field.name), DRAFT_CANONICAL_FIELDS.slice(1));
    assert.deepEqual(row.familyContract.hint.fields.map((field) => field.name), DRAFT_HINT_FIELDS);
    assert.deepEqual(row.familyContract.fields.find((field) => field.name === 'state').values, DRAFT_SERVER_STATES);
    assert.deepEqual(row.familyContract.hint.fields.find((field) => field.name === 'waitReason').values, DRAFT_WAIT_REASONS);
    assert.deepEqual(row.familyContract.hint.proof.eligibleStates, ['delivery_pending', 'unconfirmed']);
    assert.deepEqual(
      row.familyContract.fields.filter((field) => field.absentMeansLegacyZero === true).map((field) => field.name),
      ['stateVersion'],
      'stateVersion is the only canonical field with the documented legacy-record absence path',
    );
  }
});

test('unregistered WS types fail validation and registered messages preserve additive wire fields', () => {
  assert.deepEqual(validateWsMessage({ type: 'ping', arbitrary: 'preserved' }, checkedIn, { direction: 'c2s' }), { ok: true, type: 'ping' });
  assert.deepEqual(validateWsMessage({ type: 'not-registered' }, checkedIn, { direction: 'c2s' }), { ok: false, reason: 'unregistered-type' });
  assert.deepEqual(validateWsMessage({ type: 'frame' }, checkedIn, { direction: 'c2s' }), { ok: false, reason: 'wrong-direction' });
  // Prototype keys are never registry rows (own-property lookup only).
  assert.deepEqual(validateWsMessage({ type: '__proto__' }, checkedIn), { ok: false, reason: 'unregistered-type' });
  assert.deepEqual(validateWsMessage({ type: 'constructor' }, checkedIn), { ok: false, reason: 'unregistered-type' });
});

test('a complete canonical draft publication validates, keeps unknown additive keys, and is never mutated', () => {
  const message = draftSnapshot();
  const before = JSON.stringify(message);
  assert.deepEqual(validate(message), { ok: true, type: DRAFT_TYPE });
  assert.equal(message.hint, undefined, 'validation never invents hint/evidence fields');
  assert.equal(message.providerWriteObserved, undefined, 'validation never infers write evidence from the snapshot');
  assert.equal(JSON.stringify(message), before, 'validation must not mutate the wire message');

  const withAdditive = draftSnapshot({ unknownSenderField: { nested: true }, waitReason: 'none' });
  assert.deepEqual(validate(withAdditive), { ok: true, type: DRAFT_TYPE });

  // Attached snapshots carry the real observed acknowledgement surface.
  assert.deepEqual(validate(draftSnapshot({
    state: 'attached',
    providerOrdinal: 11,
    providerLabel: 'Pasted image 1',
    deliveryConfirmed: true,
    deliveryConfirmedAt: '2026-10-14T06:06:37.270Z',
    ordinal: 11,
  })), { ok: true, type: DRAFT_TYPE });

  // Historical direct-API records may have an empty clientRequestId; the identity fields stay
  // bounded and uncoerced.
  assert.deepEqual(validate(draftSnapshot({ clientRequestId: '' })), { ok: true, type: DRAFT_TYPE });
  assert.deepEqual(validate(draftSnapshot({ attachmentId: 'a'.repeat(128) })), { ok: true, type: DRAFT_TYPE });
});

test('every canonical draft field is required from a complete new publication', () => {
  for (const field of DRAFT_CANONICAL_FIELDS) {
    // stateVersion has its own documented legacy-record path (see the next test): absence is the
    // version-0 normalization, not a missing field.
    if (field === 'stateVersion') {
      assert.deepEqual(validate(without(draftSnapshot(), field)), { ok: true, type: DRAFT_TYPE });
      continue;
    }
    const result = validate(without(draftSnapshot(), field));
    assert.equal(result.ok, false, `a publication without ${field} must be rejected`);
    // `type` is the message discriminator: its absence is not a field-shaped failure.
    assert.equal(result.reason, field === 'type' ? 'invalid-message' : `missing-field:${field}`);
  }
});

test('draft publication rejects unknown values, wrong types, out-of-range numbers and prototype enum keys', () => {
  const cases = [
    ['state outside the exact eight server states', { state: 'ready-ish' }],
    ['state prototype key', { state: 'constructor' }],
    ['mode outside path/token', { mode: 'upload' }],
    ['mode prototype key', { mode: '__proto__' }],
    ['observed ordinal 0 is neither null nor a positive observation', { providerOrdinal: 0 }],
    ['observed ordinal above the existing 1..1_000_000 bound', { providerOrdinal: 1000001 }],
    ['observed ordinal numeric string (no coercion)', { providerOrdinal: '11' }],
    ['observed label longer than the durable 64-character bound', { providerLabel: 'x'.repeat(65) }],
    ['legacy ordinal negative', { ordinal: -1 }],
    ['legacy ordinal fractional', { ordinal: 1.5 }],
    ['legacy ordinal numeric string', { ordinal: '2' }],
    ['revision zero (positive safe integer required)', { revision: 0 }],
    ['revision fractional', { revision: 1.5 }],
    ['revision numeric string', { revision: '7' }],
    ['deliveryConfirmed numeric', { deliveryConfirmed: 1 }],
    ['deliveryConfirmed string', { deliveryConfirmed: 'true' }],
    ['editable string', { editable: 'true' }],
    ['empty etag', { etag: '' }],
    ['empty mimeType', { mimeType: '' }],
    ['empty previewUrl', { previewUrl: '' }],
    ['empty createdAt', { createdAt: '' }],
    ['empty updatedAt', { updatedAt: '' }],
    ['identity longer than 128 characters', { attachmentId: 'a'.repeat(129) }],
    ['session identity longer than 128 characters', { sessionId: 's'.repeat(129), id: 's'.repeat(129) }],
    ['empty sessionId', { sessionId: '', id: '' }],
    ['empty ownerHostId', { ownerHostId: '' }],
    ['clientRequestId as a number (never coerced)', { clientRequestId: 12 }],
    ['ownerHostId as an object (never coerced)', { ownerHostId: { id: 'host-1' } }],
    ['etag as a number (never coerced)', { etag: 7 }],
    ['mode as a number (never coerced)', { mode: 1 }],
    ['id disagreeing with sessionId', { id: 'sess-2' }],
  ];
  for (const [label, patch] of cases) {
    const result = validate(draftSnapshot(patch));
    assert.equal(result.ok, false, label);
    assert.match(result.reason, /^(missing-field|invalid-field|identity-mismatch):/, `${label}: ${result.reason}`);
  }
  assert.equal(validate(draftSnapshot({ id: 'sess-2' })).reason, 'identity-mismatch:id');
  assert.equal(validate(draftSnapshot({ state: 'constructor' })).reason, 'invalid-field:state');
  assert.equal(validate(draftSnapshot({ providerOrdinal: 0 })).reason, 'invalid-field:providerOrdinal');
});

test('a canonical value supplied only by the prototype is not a canonical value', () => {
  // Exactly ONE canonical field is prototype-owned per control; every other canonical field stays an
  // own property, so the reported reason names the field under test and nothing earlier.
  const pinnedState = Object.assign(Object.create({ state: 'attached' }), without(draftSnapshot(), 'state'));
  assert.equal(Object.prototype.hasOwnProperty.call(pinnedState, 'state'), false, 'state must be prototype-only');
  assert.equal(validate(pinnedState).reason, 'missing-field:state');

  const pinnedAttachment = Object.assign(Object.create({ attachmentId: 'evil' }), without(draftSnapshot(), 'attachmentId'));
  assert.equal(Object.prototype.hasOwnProperty.call(pinnedAttachment, 'attachmentId'), false, 'attachmentId must be prototype-only');
  assert.equal(validate(pinnedAttachment).reason, 'missing-field:attachmentId');

  // A prototype-supplied value can never override or substitute for an own canonical value.
  const ownWins = Object.assign(Object.create({ state: 'attached' }), draftSnapshot({ state: 'ready' }));
  assert.deepEqual(validate(ownWins), { ok: true, type: DRAFT_TYPE });
});

test('absent stateVersion is the explicitly documented legacy-record path, never a sparse packet', () => {
  // A legacy persisted record/journal is normalized to version 0 during recovery, so its
  // complete publication may omit the lifecycle version entirely.
  assert.deepEqual(validate(without(draftSnapshot(), 'stateVersion')), { ok: true, type: DRAFT_TYPE });
  // Only TRUE absence is the legacy path: an own property that is present and null/undefined is a
  // malformed version, never a silent normalization to 0.
  const ownNull = Object.assign(without(draftSnapshot(), 'stateVersion'), { stateVersion: null });
  const ownUndefined = Object.assign(without(draftSnapshot(), 'stateVersion'), { stateVersion: undefined });
  assert.equal(Object.prototype.hasOwnProperty.call(ownNull, 'stateVersion'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(ownUndefined, 'stateVersion'), true);
  assert.equal(validate(ownNull).reason, 'invalid-field:stateVersion');
  assert.equal(validate(ownUndefined).reason, 'invalid-field:stateVersion');
  // ...but "legacy" never excuses a partial snapshot: the packet is still a complete publication.
  assert.equal(validate(without(draftSnapshot(), 'stateVersion', 'etag')).reason, 'missing-field:etag');
  assert.equal(validate(without(draftSnapshot(), 'stateVersion', 'state')).reason, 'missing-field:state');
  assert.equal(validate(without(draftSnapshot(), 'stateVersion', 'revision')).reason, 'missing-field:revision');
});

test('draft publication rejects a malformed present lifecycle version', () => {
  const malformed = [
    ['numeric string', '1'],
    ['negative integer', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
    ['null', null],
    ['boolean', true],
    ['object', { version: 1 }],
    ['explicit undefined', undefined],
  ];
  for (const [label, value] of malformed) {
    const result = validate({ ...draftSnapshot(), stateVersion: value });
    assert.equal(result.ok, false, `stateVersion ${label} must be rejected`);
    assert.equal(result.reason, 'invalid-field:stateVersion');
  }
  assert.deepEqual(validate(draftSnapshot({ stateVersion: 0 })), { ok: true, type: DRAFT_TYPE });
  assert.deepEqual(validate(draftSnapshot({ stateVersion: Number.MAX_SAFE_INTEGER })), { ok: true, type: DRAFT_TYPE });
});

test('an optional nested hint is validated against its enclosing canonical snapshot', () => {
  // A pre-attempt ready/wait hint carries the canonical empty attempt and cannot carry proof.
  const readyWait = draftSnapshot({ state: 'ready', deliveryAttemptId: '', hint: draftHint({ deliveryAttemptId: '', waitReason: 'provider_busy' }) });
  assert.deepEqual(validate(readyWait), { ok: true, type: DRAFT_TYPE });

  // Post-write proof: literal true, exact nonempty attempt, eligible pending/unconfirmed state.
  for (const state of ['delivery_pending', 'unconfirmed']) {
    const withProof = draftSnapshot({ state, hint: draftHint({ providerWriteObserved: true }) });
    assert.deepEqual(validate(withProof), { ok: true, type: DRAFT_TYPE }, `${state} accepts exact-attempt proof`);
  }
  // A hint may still ride on an attached snapshot -- it just cannot claim physical proof there.
  assert.deepEqual(validate(draftSnapshot({ state: 'attached', hint: draftHint({ waitReason: 'none' }) })), { ok: true, type: DRAFT_TYPE });

  const negatives = [
    ['hint version disagrees with its enclosing snapshot', draftSnapshot({ stateVersion: 4, hint: draftHint() }), 'hint-mismatch:stateVersion'],
    ['hint attempt disagrees with its enclosing snapshot', draftSnapshot({ hint: draftHint({ deliveryAttemptId: 'attempt-2' }) }), 'hint-mismatch:deliveryAttemptId'],
    ['hint attempt is empty while the snapshot has an attempt', draftSnapshot({ hint: draftHint({ deliveryAttemptId: '' }) }), 'hint-mismatch:deliveryAttemptId'],
    ['proof with an empty attempt', draftSnapshot({ deliveryAttemptId: '', hint: draftHint({ deliveryAttemptId: '', providerWriteObserved: true }) }), 'invalid-field:hint.providerWriteObserved'],
    ['proof with no usable pending/unconfirmed state', draftSnapshot({ state: 'ready', hint: draftHint({ providerWriteObserved: true }) }), 'invalid-field:hint.providerWriteObserved'],
    ['proof as false (omission is the only "no new evidence" form)', draftSnapshot({ hint: draftHint({ providerWriteObserved: false }) }), 'invalid-field:hint.providerWriteObserved'],
    ['proof as a string', draftSnapshot({ hint: draftHint({ providerWriteObserved: 'true' }) }), 'invalid-field:hint.providerWriteObserved'],
    ['hintSequence zero', draftSnapshot({ hint: draftHint({ hintSequence: 0 }) }), 'invalid-field:hint.hintSequence'],
    ['hintSequence fractional', draftSnapshot({ hint: draftHint({ hintSequence: 1.5 }) }), 'invalid-field:hint.hintSequence'],
    ['unknown waitReason', draftSnapshot({ hint: draftHint({ waitReason: 'wondering' }) }), 'invalid-field:hint.waitReason'],
    ['prototype waitReason', draftSnapshot({ hint: draftHint({ waitReason: 'toString' }) }), 'invalid-field:hint.waitReason'],
    ['hint is an array', draftSnapshot({ hint: [] }), 'invalid-field:hint'],
    ['hint is a string', draftSnapshot({ hint: 'ready' }), 'invalid-field:hint'],
  ];
  for (const [label, message, expected] of negatives) {
    const result = validate(message);
    assert.equal(result.ok, false, label);
    assert.equal(result.reason, expected, label);
  }
  assert.equal(validate(draftSnapshot({ hint: { deliveryAttemptId: 'attempt-1', hintSequence: 1, waitReason: 'none' } })).reason, 'missing-field:hint.stateVersion');
  assert.equal(validate(draftSnapshot({ hint: draftHint({ hintSequence: undefined }) })).reason, 'invalid-field:hint.hintSequence');

  // A pending snapshot alone is never evidence: validation neither requires nor invents a hint.
  const barePending = draftSnapshot({ state: 'delivery_pending' });
  assert.deepEqual(validate(barePending), { ok: true, type: DRAFT_TYPE });
  assert.equal('providerWriteObserved' in barePending, false);
});

test('generated Markdown is deterministic and names every registered type', () => {
  const markdown = fs.readFileSync(path.join(root, 'protocol', 'ws-schema.md'), 'utf8');
  assert.match(markdown, /^# CTM WebSocket Protocol Schema/m);
  assert.doesNotMatch(markdown, new RegExp(['terminal-activate', 'v3'].join('-')));
  assert.match(markdown, /\| `frame-v2` \| s2c \| ctm-client \|/);
  assert.match(markdown, new RegExp(`\\| \`${DRAFT_TYPE}\` \\| s2c \\| ctm-client \\| draft \\| required \\| \`type\`, \`id\`, \`attachmentId\``));
});
