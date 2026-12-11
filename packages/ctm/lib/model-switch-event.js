'use strict';

/*
 * WP-1A.
 *
 * The bounded, durable evidence record for a native PostModelSwitch hook. This module owns
 * exactly three things and nothing else:
 *
 *   1. The server-owned receipt. `receivedAtMs` is minted from SERVER time and kept in a
 *      module-private WeakMap keyed by the forwarded payload object, so no client-supplied
 *      field can ever become the authoritative receipt time. The receipt is frozen and is
 *      bound to the payload identity, which is why the receiver must capture the payload
 *      BEFORE it waits on the session-token link promise.
 *   2. The bounded capture of the switch fields and root identifiers out of a hook body —
 *      direct property wins even when explicitly null, an ABSENT direct property falls back
 *      to the embedded raw hook JSON an older installed wrapper sends. A malformed value is
 *      REJECTED and recorded, never coerced into a label: `String({})` is not a model, a
 *      cause or a provider attribution.
 *   3. The canonical event shape, its validation, and the canonical-receipt reader that a
 *      runtime must use instead of trusting a writer's parsed JSON.
 *
 * It is deliberately NOT an authority: nothing here approves a model, selects a fallback or
 * creates session intent. It is evidence, and unknown provider cause stays unknown.
 */

const crypto = require('crypto');
const { validOwner, buildOwner } = require('./coding-session-model-owner');

const HOOK_POST_MODEL_SWITCH = 'PostModelSwitch';
// Same 256 UTF-8-byte model-field bound the adapters and the reducer already apply.
const MODEL_FIELD_MAX_BYTES = 256;
// An identifier/transcript path is copied, not aliased, and bounded in BYTES (never JS code
// units) before it is frozen.
const IDENTIFIER_MAX_BYTES = 4096;
// A bridge evidence id is one UUID; a launch generation is a safe-integer decimal; a hook
// timestamp is an epoch number or an ISO date. Each gets its OWN meaningful cap so a huge
// malformed string cannot remain in a supposedly bounded capture.
const EVIDENCE_ID_MAX_BYTES = 256;
const GENERATION_MAX_BYTES = 32;
const TIMESTAMP_MAX_BYTES = 64;
const INVALID_CODE = 'model_switch_event_invalid';
const CONFLICT_CODE = 'model_switch_event_conflict';
const SYNTHETIC = '<synthetic>';
// C0 controls + DEL. A native model name/source never contains one; a control byte means the
// value was not produced by the CLI's own hook serializer, and it is checked on the RAW value
// so a leading/trailing newline or tab is never trimmed away into a valid model name.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// Bounded bridge UUID: 8-4-4-4-12 hex. Deliberately version-agnostic — the bridge mints v4, but
// a future provider-supplied v7 identifier must not be silently replaced.
const BRIDGE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The canonical event's exact whitelist, in wire order. `validateModelSwitchEvent` rejects any
// other key, so no raw embedded hook body can ride along into durable storage.
const EVENT_KEYS = Object.freeze([
  'owner', 'hook', 'providerSource', 'fromModel', 'toModel',
  'requestedModel', 'receivedAtMs', 'observationRevision', 'evidenceId',
]);

/*
 * The capture is a two-tier classification rather than one flat whitelist, because the failure
 * modes differ:
 *   identifier — a malformed session/agent/parent/child id makes the WHOLE hook untrustworthy
 *                (no token capture, no forward).
 *   switch     — a malformed cause/from/to/requested value only invalidates the SWITCH evidence
 *                (the hook is still a legitimate lifecycle event for its session).
 *   other      — recorded and dropped; never blocks anything.
 */
const IDENTIFIER_FIELDS = Object.freeze(Object.assign(Object.create(null), {
  ctm_id: IDENTIFIER_MAX_BYTES, session_id: IDENTIFIER_MAX_BYTES, transcript_path: IDENTIFIER_MAX_BYTES,
  hook_event_name: IDENTIFIER_MAX_BYTES, agent_id: IDENTIFIER_MAX_BYTES,
  parent_session_id: IDENTIFIER_MAX_BYTES, child_session_id: IDENTIFIER_MAX_BYTES,
}));
const SWITCH_FIELDS = Object.freeze(Object.assign(Object.create(null), {
  source: MODEL_FIELD_MAX_BYTES, from_model: MODEL_FIELD_MAX_BYTES,
  to_model: MODEL_FIELD_MAX_BYTES, requested_model: MODEL_FIELD_MAX_BYTES,
}));
// Non-blocking: recorded and dropped, never relabelled and never a reason to refuse the hook.
// `model_event_id` is here (not an identifier) because a missing/malformed bridge id is a normal
// condition — the server simply mints its own UUID.
const OTHER_TEXT_FIELDS = Object.freeze(Object.assign(Object.create(null), {
  model: MODEL_FIELD_MAX_BYTES, model_event_id: EVIDENCE_ID_MAX_BYTES,
}));
/*
 * Typed pass-through: validated downstream (safeModelGeneration / the adapters' time()), never
 * coerced here. Objects/arrays/booleans are rejected so no mutable value survives the capture,
 * and a malformed GENERATION is an identifier-scope rejection — dropping it would let a caller
 * reach the legacy "no generation supplied" path by sending garbage instead of nothing.
 */
const PRIMITIVE_FIELDS = Object.freeze({
  process_generation: Object.freeze({ scope: 'identifier', maxBytes: GENERATION_MAX_BYTES }),
  timestamp: Object.freeze({ scope: 'other', maxBytes: TIMESTAMP_MAX_BYTES }),
});

// Capture field name -> the canonical event's camelCase field, for typed rejection reasons.
const SWITCH_REASON_FIELDS = Object.freeze({
  source: 'providerSource', from_model: 'fromModel', to_model: 'toModel', requested_model: 'requestedModel',
});

const receipts = new WeakMap();
const captureIssues = new WeakMap();
const NO_ISSUES = Object.freeze([]);

function typedError(code, reason) {
  const error = new Error(`${code}: ${reason}`);
  error.code = code;
  error.reason = reason;
  return error;
}

function invalid(reason) { return typedError(INVALID_CODE, reason); }
function conflict(reason) { return typedError(CONFLICT_CODE, reason); }

/*
 * Nullable bounded model/source text. Returns { ok:true, value:string|null } or a typed reason.
 * Control characters are rejected on the RAW value (before trimming); `''`/whitespace then
 * normalizes to null so an explicitly empty field is "unknown", never a value.
 */
function boundedModelField(value) {
  if (value == null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, reason: 'not_string' };
  if (CONTROL_CHARS.test(value)) return { ok: false, reason: 'control_chars' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.includes(SYNTHETIC)) return { ok: false, reason: 'synthetic' };
  if (Buffer.byteLength(trimmed, 'utf8') > MODEL_FIELD_MAX_BYTES) return { ok: false, reason: 'too_long' };
  return { ok: true, value: trimmed };
}

function uuidOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return BRIDGE_UUID.test(trimmed) ? trimmed : null;
}

/*
 * Server-owned receipt. Mints the evidence id (a valid bounded bridge UUID is honoured; a
 * missing/malformed one is replaced by a server UUID) and the receipt time from server time,
 * stores both in the module-private WeakMap under the payload identity, and returns the SAME
 * payload.
 *
 * `now` is a READ-ONLY seam: only a FUNCTION is accepted, so there is no exported setter that
 * takes an arbitrary numeric timestamp.
 */
function stampModelSwitchReceipt(payload, { now = Date.now } = {}) {
  if (!payload || (typeof payload !== 'object' && typeof payload !== 'function')) return payload;
  const evidenceId = uuidOrNull(payload.model_event_id) || crypto.randomUUID();
  const clock = typeof now === 'function' ? now : Date.now;
  let stamp;
  try { stamp = clock(); } catch { stamp = Date.now(); }
  const receivedAtMs = Number.isFinite(stamp) && stamp >= 0 ? Math.trunc(stamp) : Date.now();
  receipts.set(payload, Object.freeze({ evidenceId, receivedAtMs }));
  return payload;
}

// The trusted receipt for this payload identity, or null. Never trusts a payload field.
function getModelSwitchReceipt(payload) {
  if (!payload || (typeof payload !== 'object' && typeof payload !== 'function')) return null;
  return receipts.get(payload) || null;
}

/*
 * Read one field with the boundary rule WP-1A needs: an OWN direct property wins EVEN WHEN
 * EXPLICITLY NULL (the corrected bridge sends `requested_model: null`), and only a genuinely
 * absent direct property falls back to the embedded raw hook JSON an older wrapper sends.
 */
function readOwnOrEmbedded(payload, name) {
  if (payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, name)) {
    const direct = payload[name];
    if (direct !== undefined) return direct;
  }
  const raw = payload && typeof payload === 'object' ? payload.payload : undefined;
  if (raw == null) return undefined;
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return undefined; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  return Object.prototype.hasOwnProperty.call(parsed, name) ? parsed[name] : undefined;
}

function _captureTextField(captured, issues, scope, field, raw, maxBytes) {
  if (raw === undefined) return;
  if (raw === null) { captured[field] = null; return; }
  if (typeof raw !== 'string') { issues.push(Object.freeze({ scope, field, reason: 'not_string' })); return; }
  if (scope === 'switch' && CONTROL_CHARS.test(raw)) { issues.push(Object.freeze({ scope, field, reason: 'control_chars' })); return; }
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) { issues.push(Object.freeze({ scope, field, reason: 'too_long' })); return; }
  captured[field] = raw;
}

/*
 * Normalize the bounded switch fields and root identifiers into a FROZEN capture taken before
 * the forward waits on the session-token link promise. Copying + freezing the provider session
 * id is what makes caller mutation during that wait unable to retarget the observation; the
 * bounded by-BYTES rejection is what keeps a malformed or oversized value from being relabelled,
 * and the whitelist keeps a raw embedded hook body out of the durable event.
 */
function captureNativeHookPayload(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const captured = {};
  const issues = [];
  for (const [field, maxBytes] of Object.entries(IDENTIFIER_FIELDS)) {
    _captureTextField(captured, issues, 'identifier', field, readOwnOrEmbedded(source, field), maxBytes);
  }
  for (const [field, maxBytes] of Object.entries(SWITCH_FIELDS)) {
    _captureTextField(captured, issues, 'switch', field, readOwnOrEmbedded(source, field), maxBytes);
  }
  for (const [field, maxBytes] of Object.entries(OTHER_TEXT_FIELDS)) {
    _captureTextField(captured, issues, 'other', field, readOwnOrEmbedded(source, field), maxBytes);
  }
  for (const [field, rule] of Object.entries(PRIMITIVE_FIELDS)) {
    const raw = readOwnOrEmbedded(source, field);
    if (raw === undefined) continue;
    // An explicit null is a legitimate legacy "not supplied" and stays null.
    if (raw === null) { captured[field] = null; continue; }
    if (typeof raw === 'number') { captured[field] = raw; continue; }
    if (typeof raw === 'string' && Buffer.byteLength(raw, 'utf8') <= rule.maxBytes) { captured[field] = raw; continue; }
    issues.push(Object.freeze({
      scope: rule.scope, field, reason: typeof raw === 'string' ? 'too_long' : 'not_primitive',
    }));
  }
  const frozen = Object.freeze(captured);
  captureIssues.set(frozen, issues.length ? Object.freeze(issues) : NO_ISSUES);
  return frozen;
}

// The malformed-field record for this capture ({ scope, field, reason }), never a payload field.
function capturedCaptureIssues(captured) {
  if (!captured || typeof captured !== 'object') return NO_ISSUES;
  return captureIssues.get(captured) || NO_ISSUES;
}

function capturedHasIssueInScope(captured, scope) {
  return capturedCaptureIssues(captured).some((issue) => issue.scope === scope);
}

// The root/sidechain guard inputs, read from the capture (so an embedded agent_id is rejected too).
function capturedRootIdentifiers(captured) {
  return {
    agentId: captured ? captured.agent_id : undefined,
    parentSessionId: captured ? captured.parent_session_id : undefined,
    childSessionId: captured ? captured.child_session_id : undefined,
  };
}

/*
 * The canonical bounded switch event, or a thrown typed `model_switch_event_invalid`. Nullable
 * fields stay PRESENT as null; only the whitelist keys survive.
 */
function validateModelSwitchEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw invalid('not_object');
  for (const key of Object.keys(event)) if (!EVENT_KEYS.includes(key)) throw invalid(`unknown_key:${key}`);
  for (const key of EVENT_KEYS) if (!Object.hasOwn(event, key)) throw invalid(`missing_key:${key}`);

  // Canonical owner validation — the same 7-key contract the owner wire and the store enforce,
  // including a legitimate legacy generation 0.
  const owner = event.owner;
  if (!validOwner(owner, owner && owner.agentType)) throw invalid('owner');
  if (event.hook !== HOOK_POST_MODEL_SWITCH) throw invalid('hook');

  const providerSource = boundedModelField(event.providerSource);
  if (!providerSource.ok) throw invalid(`providerSource:${providerSource.reason}`);
  const fromModel = boundedModelField(event.fromModel);
  if (!fromModel.ok) throw invalid(`fromModel:${fromModel.reason}`);
  const toModel = boundedModelField(event.toModel);
  if (!toModel.ok) throw invalid(`toModel:${toModel.reason}`);
  if (toModel.value === null) throw invalid('toModel:empty');
  const requestedModel = boundedModelField(event.requestedModel);
  if (!requestedModel.ok) throw invalid(`requestedModel:${requestedModel.reason}`);

  if (!Number.isSafeInteger(event.receivedAtMs) || event.receivedAtMs < 0) throw invalid('receivedAtMs');
  const observationRevision = event.observationRevision;
  if (observationRevision !== null && (!Number.isSafeInteger(observationRevision) || observationRevision < 0)) {
    throw invalid('observationRevision');
  }
  const evidenceId = boundedModelField(event.evidenceId);
  if (!evidenceId.ok) throw invalid(`evidenceId:${evidenceId.reason}`);
  if (evidenceId.value === null) throw invalid('evidenceId:empty');

  return Object.freeze({
    owner: Object.freeze(buildOwner(owner)),
    hook: HOOK_POST_MODEL_SWITCH,
    providerSource: providerSource.value,
    fromModel: fromModel.value,
    toModel: toModel.value,
    requestedModel: requestedModel.value,
    receivedAtMs: event.receivedAtMs,
    observationRevision,
    evidenceId: evidenceId.value,
  });
}

/*
 * Translate the bridge's snake_case fields (preserving nulls) into the canonical event, then
 * validate. The receipt is the ONLY source of `receivedAtMs`/`evidenceId`; a payload with no
 * trusted receipt cannot produce an event at all.
 *
 * WP-1A final correction 3: a field the CAPTURE rejected is not the same thing as an absent
 * field. Rejection is recorded privately, so the builder must consult that record and refuse with
 * the SAME typed camelCase reason direct validation would have produced — otherwise a dropped
 * value would silently become "not supplied" and a malformed cause/model would be accepted as
 * null. An identifier/owner rejection is refused here too, before any caller mutates state.
 * A legitimate explicit null is still valid.
 */
function buildModelSwitchEvent(owner, payload, receipt) {
  const captureRejection = _captureRejection(payload);
  if (captureRejection) throw captureRejection;
  const trusted = receipt || getModelSwitchReceipt(payload);
  const source = payload && typeof payload === 'object' ? payload : {};
  return validateModelSwitchEvent({
    owner,
    hook: source.hook_event_name,
    providerSource: source.source,
    fromModel: source.from_model,
    toModel: source.to_model,
    requestedModel: source.requested_model,
    receivedAtMs: trusted ? trusted.receivedAtMs : undefined,
    observationRevision: null,
    evidenceId: trusted ? trusted.evidenceId : undefined,
  });
}

function _captureRejection(payload) {
  for (const issue of capturedCaptureIssues(payload)) {
    if (issue.scope === 'switch') {
      return invalid(`${SWITCH_REASON_FIELDS[issue.field] || issue.field}:${issue.reason}`);
    }
    if (issue.scope === 'identifier') return invalid(`${issue.field}:${issue.reason}`);
  }
  return null;
}

/*
 * The semantic identity of a receipt: the fields a replayed ID must agree on. `receivedAtMs`,
 * `observationRevision` and `evidenceId` are deliberately excluded — the first two are
 * per-delivery association, and the third is the ID being deduplicated.
 */
function _normalizedOptionalOwnerText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function modelSwitchSemanticKey(event) {
  const o = event && event.owner ? event.owner : {};
  return JSON.stringify([
    o.ctmSessionId ?? null, o.agentType ?? null, o.providerSessionId ?? null, o.processGeneration ?? null,
    // The full canonical owner, including the optional route keys the owner wire carries. Null and
    // omitted both canonicalize to null, so a replay that merely left them out is still a replay.
    _normalizedOptionalOwnerText(o.profileFingerprint), _normalizedOptionalOwnerText(o.factsRevision),
    _normalizedOptionalOwnerText(o.routeId),
    event ? event.hook : null, event ? event.providerSource : null,
    event ? event.fromModel : null, event ? event.toModel : null, event ? event.requestedModel : null,
  ]);
}

/*
 * WP-1A correction 5: read a writer's FLATTENED canonical receipt. A row is usable only when it
 * carries a positive safe-integer id and a valid canonical event whose owner (INCLUDING the
 * optional route keys) and semantic identity agree exactly with the event the caller accepted;
 * `receivedAtMs`/`observationRevision` always come from the FIRST RETAINED row. Anything else
 * returns null so the caller can report an explicit deferred audit failure instead of decoding,
 * binding or projecting a malformed or foreign receipt.
 */
function readCanonicalSwitchReceipt(row, accepted) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (!Number.isSafeInteger(row.id) || row.id <= 0) return null;
  let event;
  try {
    event = validateModelSwitchEvent({
      owner: row.owner,
      hook: row.hook,
      providerSource: row.providerSource,
      fromModel: row.fromModel,
      toModel: row.toModel,
      requestedModel: row.requestedModel,
      receivedAtMs: row.receivedAtMs,
      observationRevision: row.observationRevision,
      evidenceId: row.evidenceId,
    });
  } catch {
    return null;
  }
  if (JSON.stringify(event.owner) !== JSON.stringify(accepted.owner)) return null;
  // Correction 6: the semantic key deliberately EXCLUDES the evidence id (dedup needs it that
  // way), so identity must be asserted here explicitly — a writer that stored a different
  // receipt under this name is not this operation's row.
  if (event.evidenceId !== accepted.evidenceId) return null;
  if (modelSwitchSemanticKey(event) !== modelSwitchSemanticKey(accepted)) return null;
  return Object.freeze({ id: row.id, ...event });
}

module.exports = {
  HOOK_POST_MODEL_SWITCH,
  MODEL_FIELD_MAX_BYTES,
  IDENTIFIER_MAX_BYTES,
  MODEL_SWITCH_EVENT_INVALID_CODE: INVALID_CODE,
  MODEL_SWITCH_EVENT_CONFLICT_CODE: CONFLICT_CODE,
  EVENT_KEYS,
  stampModelSwitchReceipt,
  getModelSwitchReceipt,
  captureNativeHookPayload,
  capturedCaptureIssues,
  capturedHasIssueInScope,
  capturedRootIdentifiers,
  validateModelSwitchEvent,
  buildModelSwitchEvent,
  modelSwitchSemanticKey,
  readCanonicalSwitchReceipt,
};
