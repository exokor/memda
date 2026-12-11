'use strict';

/*
 * The shared agent-memory integrity contract: the PURE shared
 * origin/result/capability contract.
 *
 * Why a pure module: the reviewed authority for "who wrote this prompt" must not be a function that
 * can open a database, read the filesystem or import an application module — a contract that could
 * do those things could not be reviewed as data, and could not be shared by CTM and Memda without
 * creating a dependency edge. This module therefore requires NOTHING (no fs, no app module, no
 * native dependency) and never touches process state. Both applications validate their own producer
 * and consumer seams against it.
 *
 * The closed vocabularies below are literals. Nothing here accepts a caller-supplied string, a
 * regular expression admitting arbitrary text, or a value decoded from request JSON as authority:
 * ACTORS/ORIGIN_SOURCES are fixed sets and the ACTOR_SOURCES map is the complete set of legal pairs
 * ("pure closed actors/source pairs validate; invalid actor-source fails").
 *
 * PROCESS-LOCAL SEAL. An origin fact is only trusted if it was produced IN THIS PROCESS by a
 * validated producer, never because a field on a wire object says so. `sealPromptOrigin` records
 * that proof in a module-local WeakSet; `isSealedPromptOrigin` reads it. A JSON round-trip, a
 * structuredClone, a postMessage transfer or any other copy CANNOT reproduce membership — the mark
 * is not a property, so it can neither be serialized nor forged ("client JSON cannot mint
 * proof"). The seal is process-local by construction and is deliberately NOT part of the wire
 * shape: `toWireOrigin` is what a transport may serialize.
 */

const ORIGIN_SCHEMA_VERSION = 1;

// The closed actor vocabulary. `owner` is the only actor that may be recorded as owner authority,
// and only an authenticated owner door or a journaled internal producer may name it.
const ACTORS = Object.freeze(['owner', 'application', 'peer', 'unknown']);

// The closed source vocabulary — WHERE the bytes came from. A generated fleet-resolver root is an
// `application` source; a real owner composer turn is an `owner_*` source.
const ORIGIN_SOURCES = Object.freeze([
  'owner_ui', 'owner_terminal', 'owner_phone', 'fleet_resolver',
  'best_of', 'delegate_worker', 'program_lane', 'program_event', 'session_peer',
  'runtime_api', 'queue_internal', 'maintenance', 'unknown',
]);

// The COMPLETE set of legal (actor, source) pairs. Anything else is refused before a write, so a
// producer bug that labels an application-generated root `owner` (or an owner turn
// `application`) cannot reach the journal.
const ACTOR_SOURCES = Object.freeze({
  owner: Object.freeze(['owner_ui', 'owner_terminal', 'owner_phone']),
  application: Object.freeze([
    'fleet_resolver', 'best_of', 'delegate_worker', 'program_lane', 'program_event',
    'runtime_api', 'queue_internal', 'maintenance',
  ]),
  peer: Object.freeze(['session_peer']),
  unknown: Object.freeze(['unknown']),
});

// The proof states an authority resolution can settle on. There is deliberately no third state: a
// caller that cannot PROVE an actor/source must be told `unknown`, never handed a guess.
const ORIGIN_AUTHORITY_STATES = Object.freeze(['proved', 'unknown']);

// Required versions at the END of this change. This module only DECLARES them: producers export the
// values they actually loaded, and nothing publishes these as observed runtime values yet.
//
// The compatibility comparison reads THIS map as the required side of the loaded-capability comparison,
// so the two sides can never drift: the closed key SET below is the comparison's key set, and every
// observed value is normalized against a loaded module export (`query_context_policy` is the one
// later surface `packages/shared/agent-memory-query.js` declares for both processes).
const REQUIRED_MEMORY_CAPABILITIES = Object.freeze({
  ctm: Object.freeze({
    broker_policy: 2, attempt_schema: 4, origin_schema: 1, repository_scope: 1, query_context_policy: 1,
  }),
  memda: Object.freeze({
    capture_policy: 3, recall_policy: 3, usage_schema: 2, context_state_policy: 2, query_context_policy: 1,
  }),
});

// Tool/domain recall reasons are fixed literals; no regex admits arbitrary strings.
//
// The four RESULT
// reasons the recall tool layer itself reports are part of this ONE closed vocabulary, so a reason
// Memda reports reaches the CTM attempt row unchanged. CTM re-derives its two lists
// (`ATTEMPT_REASONS`, `BACKEND_DIAGNOSTIC_CODES`) from THIS array rather than re-declaring literals, so
// the two sides can never drift:
//   * `caller_deadline`  — the call finished after the caller's `deadline_ms` (or had none left), so the
//                          verdict is `degraded` even though a local answer exists;
//   * `budget_omitted`   — the store SELECTED a note and the renderer delivered none of it;
//   * `no_signal_terms`  — the query carried no searchable term, so no lexical leg was built;
//   * `candidates_withheld` — candidates existed but every one was withheld before validation
//                          (the caller's `exclude_ids` no-repeat window, or the judge's standing set),
//                          so nothing was ever validated — a healthy `empty`, never `degraded`;
//   * `no_candidates`    — both legs really ran and matched nothing.
// They are literals of the same closed set: no regex, no caller-supplied string and no free error text
// is admitted here, so the "no arbitrary string becomes a reason" rule is unchanged.
const TOOL_RECALL_REASONS = Object.freeze([
  'caller_unresolved', 'scope_changed', 'scope_unavailable', 'invalid_query', 'invalid_budget',
  'caller_deadline', 'budget_omitted', 'no_signal_terms', 'candidates_withheld', 'no_candidates',
  // The CTM turn gate's own reason. A
  // harness/machine turn (task_notification, local_command, compaction, interrupted,
  // harness_context) sends NO recall request and records exactly ONE attempt settled `skipped`, so
  // the reason has to be a legal member of the shared closed vocabulary — otherwise
  // `api/agent-memory.js#attemptReason` would collapse it to `unknown` and the skip would be
  // unobservable. It arrives through this spread in both CTM lists (ATTEMPT_REASONS and
  // BACKEND_DIAGNOSTIC_CODES), never as a duplicated literal.
  'machine_turn',
  // The memory planner's own decline
  // reason. When the planner's background-role call returns `need_memory:false` the recall still
  // runs — situation (running facts) and the owner voice pack are rendered — but the query-text leg
  // and the standing-guidance fallback are skipped, so the result must record WHY it carries no text
  // notes, as a legal literal of this closed vocabulary. As with `machine_turn`, it arrives through
  // this spread in both CTM lists (ATTEMPT_REASONS and BACKEND_DIAGNOSTIC_CODES), never as a
  // duplicated literal.
  'planner_declined',
]);

// The ONE closed vocabulary for a SOURCE-INTEGRITY omission on the
// automatic recall read path — the note was a candidate, but its own proof no longer holds:
//   * `source_authority_unproved` — a cited projection source exists but its retained custody is not a
//     proved owner proof;
//   * `source_authority_changed` — the reference's stored authority snapshot is missing/malformed, or
//     its origin/binding revision no longer matches the source's CURRENT proof (the text can be
//     byte-identical and custody can still have moved);
//   * `assertion_unverified` — the stored fidelity record is absent/malformed, or the note's readable
//     content no longer re-derives to the stored assertion fingerprint.
//
// The list is a closed SET OF LITERALS (no regex admits arbitrary text) declared ONCE here and
// imported/spread by every consumer — the Memda recall producer's omission counts, CTM's broker
// backend-code allowlist and Memda's usage-reason vocabulary — so the three can never drift and no
// source id, hash, path or free error text can ever become a reason key.
const SOURCE_INTEGRITY_OMISSION_REASONS = Object.freeze([
  'source_authority_unproved', 'source_authority_changed', 'assertion_unverified',
]);

// The explicit work bounds. They are read by producers and validated by the resolver; they
// are not tunables, and nothing widens them at runtime.
const ORIGIN_LIMITS = Object.freeze({
  maxBatchItems: 500,
  maxCandidateOrigins: 1000,
  maxSourceKeyLength: 512,
  sha256HexLength: 64,
});

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
// A bounded stable key: an allowlist of printable, non-control characters. It deliberately PERMITS
// '/' and ':' because production stable keys are path-shaped (a source identifier can contain a
// slash), so this is a character-class guard against control bytes and oversized values — the ACTUAL
// grammar is decided by whoever parses the key, never by this pattern.
const SOURCE_KEY_RE = /^[A-Za-z0-9._:@+/=-]{1,512}$/;

// Field widths. Every id/epoch/cursor/repository value crossing this contract is a bounded,
// control-character-free string; a longer or nastier value is refused rather than truncated, so it
// can never reach a journal row, a log line or an error message.
const MAX_FIELD_LENGTH = 512;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/** A bounded identifier: a non-empty string within the field width and free of control bytes. */
function isBoundedId(value, { maxLength = MAX_FIELD_LENGTH } = {}) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    && !CONTROL_CHARS_RE.test(value);
}

/**
 * An OPTIONAL bounded identifier: absent (undefined) or null is allowed; an EMPTY STRING is refused,
 * exactly like any other non-bounded value. Validation is strict on purpose — a caller cannot smuggle a
 * blank field through as "present but empty".
 */
function isOptionalBoundedId(value, options) {
  if (value === null || value === undefined) return true;
  return isBoundedId(value, options);
}

function isOriginActor(value) {
  return typeof value === 'string' && ACTORS.includes(value);
}

function isOriginSource(value) {
  return typeof value === 'string' && ORIGIN_SOURCES.includes(value);
}

function isSha256Hex(value) {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

/**
 * The ONE validator for an actor/source pair. Returns a fixed reason code — never throws for a
 * merely invalid input — so both a producer and a resolver can share it.
 */
function validateActorSource(input) {
  const actor = input && input.actor;
  const source = input && input.source;
  if (!isOriginActor(actor)) return { ok: false, reason: 'actor_invalid' };
  if (!isOriginSource(source)) return { ok: false, reason: 'source_invalid' };
  if (!ACTOR_SOURCES[actor].includes(source)) return { ok: false, reason: 'actor_source_invalid' };
  return { ok: true, actor, source };
}

/**
 * Validate the OPTIONAL source-binding extension of the scope request. Both options must be absent
 * (the existing, unchanged no-source request) or both present and bounded; a half-supplied pair is
 * refused rather than silently defaulted.
 */
function normalizeSourceBinding(input = {}) {
  const rawKey = input.sourceKey === undefined ? null : input.sourceKey;
  const rawRevision = input.sourceRevision === undefined ? null : input.sourceRevision;
  // ABSENT means the caller did not send the parameter at all (null/undefined — `URLSearchParams.get`
  // returns null for a missing parameter). A PRESENT-BUT-EMPTY string (`source_key=`) is MALFORMED,
  // never silently absent: the caller explicitly supplied the field, so it must carry a real value.
  const keyAbsent = rawKey === null || rawKey === undefined;
  const revisionAbsent = rawRevision === null || rawRevision === undefined;
  if (keyAbsent && revisionAbsent) return { ok: true, bound: false, sourceKey: null, sourceRevision: null };
  if (keyAbsent !== revisionAbsent) return { ok: false, reason: 'source_binding_incomplete' };
  if (typeof rawKey !== 'string' || !SOURCE_KEY_RE.test(rawKey)) {
    return { ok: false, reason: 'source_key_invalid' };
  }
  if (!isSha256Hex(rawRevision)) return { ok: false, reason: 'source_revision_invalid' };
  return { ok: true, bound: true, sourceKey: rawKey, sourceRevision: rawRevision };
}

// ── The process-local seal ──────────────────────────────────────────────────────────────────────
// Membership is the proof; the Symbol is only a debugging aid and is non-enumerable, so it can
// neither be serialized nor produced by JSON.parse.
const ORIGIN_SEAL = Symbol('memda.agent-memory.origin-seal');
const sealedOrigins = new WeakSet();

function sealPromptOrigin(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('sealPromptOrigin requires a flat object');
  }
  // A sealed origin is a FLAT record of primitives, so the shallow freeze below is genuinely
  // sufficient — there is no nested object to mutate through. Own DATA descriptors are inspected
  // directly (never `value[key]`), so sealing can never invoke a caller-supplied getter; a symbol key,
  // an accessor, or any nested object/function/symbol value is refused. The messages are fixed: an
  // error must never echo prompt content or a field value.
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') throw new TypeError('sealPromptOrigin rejects symbol-keyed fields');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      throw new TypeError('sealPromptOrigin rejects accessor properties');
    }
    const field = descriptor.value;
    if (field === null) continue;
    const type = typeof field;
    if (type !== 'string' && type !== 'number' && type !== 'boolean' && type !== 'undefined') {
      throw new TypeError('sealPromptOrigin accepts only primitive field values');
    }
  }
  Object.defineProperty(value, ORIGIN_SEAL, {
    value: true, enumerable: false, writable: false, configurable: false,
  });
  sealedOrigins.add(value);
  // Immutable once marked: membership in the WeakSet is the proof, and freezing the value means the
  // actor/source/hash fields cannot be rewritten across an `await` after `isSealedPromptOrigin` has
  // already reported true. Because the record is validated flat, `Object.freeze` is a complete
  // guarantee here. (It does not affect WeakSet membership, so the seal still holds.)
  return Object.freeze(value);
}

function isSealedPromptOrigin(value) {
  return value !== null && typeof value === 'object' && sealedOrigins.has(value);
}

/**
 * The wire projection of a sealed origin: only the closed, non-private columns. The seal itself is
 * never a property, so this is simply a positive allowlist — and it is what a transport may
 * serialize (a client cannot round-trip the result back into a trusted origin).
 */
function toWireOrigin(value) {
  if (value === null || typeof value !== 'object') return null;
  return {
    origin_id: typeof value.origin_id === 'string' ? value.origin_id : null,
    actor: isOriginActor(value.actor) ? value.actor : 'unknown',
    source: isOriginSource(value.source) ? value.source : 'unknown',
    text_sha256: isSha256Hex(value.text_sha256) ? value.text_sha256 : null,
    authority_revision: isSha256Hex(value.authority_revision) ? value.authority_revision : null,
  };
}

/**
 * Validate ONE journal write payload, then seal it. This is the producer seam: a value that failed
 * validation never becomes sealed, and a value that never passed THIS function never is one. No
 * client JSON ever carries `authority_revision`/`state` as proof — those are supplied by the store,
 * not by the caller (a caller-supplied one is refused, not persisted).
 */
function validateOriginWrite(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'origin_payload_invalid' };
  }
  if (input.authority_revision !== undefined || input.state !== undefined) {
    return { ok: false, reason: 'origin_authority_supplied' };
  }
  const pair = validateActorSource(input);
  if (!pair.ok) return pair;
  if (!isBoundedId(input.origin_id)) return { ok: false, reason: 'origin_id_invalid' };
  if (!isBoundedId(input.ctm_session_id)) return { ok: false, reason: 'session_invalid' };
  if (!Number.isSafeInteger(input.process_generation) || input.process_generation < 0) {
    return { ok: false, reason: 'generation_invalid' };
  }
  if (!isSha256Hex(input.text_sha256)) return { ok: false, reason: 'text_sha256_invalid' };
  if (!isBoundedId(input.coverage_epoch)) return { ok: false, reason: 'coverage_epoch_invalid' };
  for (const [field, reason] of [
    ['provider_session_id', 'provider_session_invalid'],
    ['submission_id', 'submission_id_invalid'],
    ['source_cursor', 'source_cursor_invalid'],
    ['matched_stable_key', 'matched_stable_key_invalid'],
    ['source_repository_id', 'source_repository_id_invalid'],
    ['source_memory_repository_id', 'source_memory_repository_id_invalid'],
  ]) {
    if (!isOptionalBoundedId(input[field])) return { ok: false, reason };
  }
  return { ok: true, actor: pair.actor, source: pair.source };
}

module.exports = {
  ORIGIN_SCHEMA_VERSION,
  ACTORS,
  ORIGIN_SOURCES,
  ACTOR_SOURCES,
  ORIGIN_AUTHORITY_STATES,
  REQUIRED_MEMORY_CAPABILITIES,
  TOOL_RECALL_REASONS,
  SOURCE_INTEGRITY_OMISSION_REASONS,
  ORIGIN_LIMITS,
  MAX_FIELD_LENGTH,
  isBoundedId,
  isOptionalBoundedId,
  isOriginActor,
  isOriginSource,
  isSha256Hex,
  validateActorSource,
  normalizeSourceBinding,
  sealPromptOrigin,
  isSealedPromptOrigin,
  toWireOrigin,
  validateOriginWrite,
};
