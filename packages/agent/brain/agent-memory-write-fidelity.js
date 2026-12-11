'use strict';

// The WRITE-DOOR fidelity check.
//
// WHY THIS EXISTS. `brain/agent-memory-evidence.js` proves WHO the source is (an owner-attributed
// memory row, or a projection row with validated retained owner custody); it says nothing about
// WHETHER the note's readable content is actually the owner's words. Before this module the writer
// checked only that ONE caller-supplied quote was a substring of the source, then persisted whatever
// free prose the caller supplied beside it — so a paraphrase, a clipped condition or an invented
// rationale could be stored as if the owner had said it, under the capture policy that advertises the
// verified path.
//
// WHAT IT DOES. It re-derives the note's content from the ACTUAL resolved source through the shared
// closed quote contract (`packages/shared/agent-memory-faithfulness.js#validateFaithfulQuote`) and refuses any
// content the source does not carry:
//   * the note's `body` IS the assertion: it must be one or more COMPLETE contiguous paragraphs of the
//     source, so a clipped condition is refused rather than turned into a standing imperative;
//   * `summary`, the optional `application`/`reason` and every qualifier must be LITERAL subspans of
//     that assertion (a null condition/rationale is valid — nothing is ever invented);
//   * the authorizing reference is one whose own outer-trimmed `quote` equals that assertion, so a
//     clipped or unrelated quote can never authorize a larger body, and NO other reference can add
//     words the authorizing one does not carry.
//   * the REACH behind the caller's TRUSTED scope is asked of the same shared module that owns the
// policy (`validateAssertionReach`): a repository reach needs NO literal phrase (the
//     reach is the source's verified historical project boundary, checked by the write door), a
//     provided span is still validated as a literal subspan, global is NOT relaxed (an explicit
//     literal generalization is still required), and a provided qualifier list of the wrong shape is
//     refused rather than emptied.
//
// TWO CALLERS, ONE RULE.
//   * The automatic lane ships the parser's plain-data `faithfulness` record (IPC data, never
//     authority). Its version must be 1, every quote field is revalidated against the source, the
//     claimed `assertion_span` is IGNORED and recomputed, and the revalidated record must match the
//     note's own normalized fields exactly — so a record edited between planning and writing is
//     refused rather than trusted.
//   * An explicit/manual caller omits it, and the same rule is RECONSTRUCTED from the note itself
//     (`body`/`summary`/`why`/`how_to_apply` plus any literal `qualifiers`). Reach is never GRANTED
//     from a model field: the scope kind comes from the trusted context, a repository reach is proved
//     by the source's verified historical boundary rather than by any phrase, and a global reach
//     still has to carry the owner's own explicit generalization inside the assertion.
//
// The assertion identity is the shared `assertionFingerprint` (scope + whole assertion). The assertions module uses it
// later for indexed lookup; nothing here dedupes and nothing here indexes.
//
// PURE: no database, no filesystem, no network, no clock, no process state. It reads only the
// already-resolved sources it is handed and the shared contracts.

const {
  validateFaithfulQuote, validateAssertionReach, assertionFingerprint, FIDELITY_VERSION,
} = require('@memda/shared/agent-memory-faithfulness');
const { isBoundedId, isSha256Hex } = require('@memda/shared/agent-memory-contract');

// The ONE write-door reason for "the note's content is not the source's content" (an absent
// authorizing reference, a fidelity record of the wrong version or one that does not match the note,
// and a note field the assertion does not literally contain). A fixed literal: no quote, body or
// source text is ever echoed into it.
const ASSERTION_CONTENT_MISMATCH = 'assertion_content_mismatch';

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _optional(value) {
  return value === undefined ? null : value;
}

// The note's content, normalized the SAME way for both callers: the assertion is the outer-trimmed
// body; the remaining fields are compared verbatim (the shared contract already requires them to be
// literal subspans of that assertion, so any padding is a refusal, never a silent trim).
function _normalizedNote(note) {
  return {
    body: typeof note.body === 'string' ? note.body.trim() : null,
    summary: note.summary,
    why: _optional(note.why),
    how_to_apply: _optional(note.how_to_apply),
  };
}

// The closed, plain-data record the next reader re-validates. `assertion_span` is the RECOMPUTED
// offset inside the source, never the caller's claim; `reach_quote` is the reach span the SHARED
// reach guard admitted (null for a session scope), so a later reader re-runs the same policy.
function _faithfulnessRecord(value, reachQuote) {
  return {
    version: FIDELITY_VERSION,
    assertion_quote: value.body,
    summary_quote: value.summary,
    application_quote: value.how_to_apply,
    reason_quote: value.why,
    qualifier_quotes: [...value.qualifiers],
    reach_quote: reachQuote,
    assertion_span: { start: value.assertion_span.start, end: value.assertion_span.end },
  };
}

// The shared contract's input fields from a supplied v1 record. A record of another version, or one
// that is not a plain object, is not a v1 record at all; `assertion_span` is deliberately not read.
function _faithfulnessInput(record) {
  if (!_isPlainObject(record)) return null;
  if (record.version !== FIDELITY_VERSION) return null;
  const qualifiers = record.qualifier_quotes === undefined || record.qualifier_quotes === null
    ? [] : record.qualifier_quotes;
  return {
    assertion_quote: record.assertion_quote,
    summary_quote: record.summary_quote,
    application_quote: _optional(record.application_quote),
    reason_quote: _optional(record.reason_quote),
    qualifier_quotes: qualifiers,
    reach_quote: _optional(record.reach_quote),
  };
}

/**
 * Validate ONE note's readable content against the ACTUAL resolved sources it cites.
 *
 * @param {object} input
 * @param {{body:string, summary:string, why?:string|null, how_to_apply?:string|null}} input.note
 *        the caller's note (already validated as declared types by the writer)
 * @param {{kind:string, id:string}} input.scope the note's TRUSTED scope (the fingerprint input)
 * @param {Array<{source_id:string, quote:string, content:string}>} input.sources
 *        the resolved evidence references, each carrying the source content INTERNALLY
 * @param {string[]} [input.qualifiers] literal qualifier spans supplied beside the note (optional)
 * @param {object|null} [input.faithfulness] the parser's plain-data v1 record, when there is one
 * @returns {{ok:true, value:{fidelity:object, assertion_fingerprint:string}}
 *          |{ok:false, reason:string}}
 *   `reason` is a fixed literal: the shared closed-vocabulary reason when the content itself is
 *   refused, else `assertion_content_mismatch`.
 */
function validateWriteFidelity({ note, scope, sources, qualifiers = [], faithfulness = null } = {}) {
  if (!_isPlainObject(note)) return { ok: false, reason: ASSERTION_CONTENT_MISMATCH };
  const normalized = _normalizedNote(note);
  if (!normalized.body) return { ok: false, reason: 'invalid_assertion' };
  // A PROVIDED qualifier list of the wrong shape is refused, never silently replaced with an empty
  // list: an empty list would drop a qualifier the caller actually supplied. `null`/`undefined` mean
  // "no qualifiers" and are the only absent forms the shared contract accepts.
  if (qualifiers !== null && qualifiers !== undefined && !Array.isArray(qualifiers)) {
    return { ok: false, reason: 'invalid_qualifier_quotes' };
  }
  const list = Array.isArray(sources) ? sources : [];

  let provided = null;
  if (faithfulness !== null && faithfulness !== undefined) {
    provided = _faithfulnessInput(faithfulness);
    // A record whose version is not 1, or which is not a plain record at all, is never trusted.
    if (provided === null) return { ok: false, reason: ASSERTION_CONTENT_MISMATCH };
    if (typeof provided.assertion_quote !== 'string' || provided.assertion_quote.trim() !== normalized.body) {
      return { ok: false, reason: ASSERTION_CONTENT_MISMATCH };
    }
  }

  // The authorizing references: the caller's own quote IS the assertion (outer trim only). A clipped
  // or unrelated quote is simply not an authorizing reference — it can never widen the body.
  const authorizing = list.filter((ref) => _isPlainObject(ref)
    && typeof ref.quote === 'string' && ref.quote.trim() === normalized.body);
  if (!authorizing.length) return { ok: false, reason: ASSERTION_CONTENT_MISMATCH };

  const reconstructed = {
    assertion_quote: normalized.body,
    summary_quote: normalized.summary,
    application_quote: normalized.how_to_apply,
    reason_quote: normalized.why,
    // Never coerced here: the shared contract is the one place that decides whether a qualifier list
    // is usable, and a malformed one was already refused above.
    qualifier_quotes: qualifiers === undefined ? null : qualifiers,
    reach_quote: null,
  };
  // The TRUSTED scope kind the reach guard judges. A note whose scope is not one of the closed kinds
  // is refused by the shared guard itself (`invalid_scope_hint`), never defaulted to a narrow scope.
  const scopeKind = scope && typeof scope.kind === 'string' ? scope.kind : null;
  // At least one fully-authorizing reference suffices; the others are only validity-checked, never
  // used to authorize extra words.
  let firstReason = null;
  for (const ref of authorizing) {
    if (typeof ref.content !== 'string') {
      firstReason = firstReason || ASSERTION_CONTENT_MISMATCH;
      continue;
    }
    const validated = validateFaithfulQuote({ source: ref.content, ...(provided || reconstructed) });
    if (!validated.ok) {
      firstReason = firstReason || validated.reason;
      continue;
    }
    const value = validated.value;
    // The validated record must describe exactly THIS note — this is the same rule for both callers
    // (an omitted record is reconstructed from the note, so it matches by construction).
    if (value.body !== normalized.body
      || value.summary !== normalized.summary
      || value.why !== normalized.why
      || value.how_to_apply !== normalized.how_to_apply) {
      firstReason = firstReason || ASSERTION_CONTENT_MISMATCH;
      continue;
    }
    // REACH: the policy lives in the SHARED guard, never in a second copy here.
    //   * session    — no reach at all.
    //   * repository — NO required literal phrase. Repository eligibility is the source's VERIFIED
    //                  HISTORICAL PROJECT BOUNDARY, which the write door already checked by scope
    //                  equality (`_bindEvidence`); a repository scope hint is a fallible
    //                  CLASSIFICATION and never authority to choose an ID, so no phrase in the
    //                  assertion can grant or withhold it. A caller that supplied a span still has it
    //                  validated as a literal, bounded subspan (a malformed one is refused); an
    //                  absent/null span is admitted, and nothing here infers a wider reach from it.
    //   * global     — UNCHANGED and NOT relaxed: the owner's own explicit literal generalization must
    //                  be present. An explicit/manual caller states no separate reach field, so the
    //                  whole validated assertion is its literal span and the shared guard still
    //                  requires the explicit generalization inside it; a PROVIDED record is judged
    //                  as-is, so a null span for a global scope is still refused.
    const manualReach = scopeKind === 'global' ? value.body : null;
    const reach = validateAssertionReach({
      scope_kind: scopeKind,
      assertion_quote: value.body,
      reach_quote: provided ? provided.reach_quote : manualReach,
    });
    if (!reach.ok) return { ok: false, reason: reach.reason };
    const fingerprint = assertionFingerprint({ scope, assertion_quote: value.body });
    if (!fingerprint.ok) return { ok: false, reason: fingerprint.reason };
    return {
      ok: true,
      value: {
        fidelity: _faithfulnessRecord(value, reach.value.reach),
        assertion_fingerprint: fingerprint.fingerprint,
      },
    };
  }
  return { ok: false, reason: firstReason || ASSERTION_CONTENT_MISMATCH };
}

// The minimal authority snapshot a persisted projection reference carries: the proof's own identity
// axes, read from the VALIDATED stored custody — never from a caller-supplied hash. A later read
// compares it to the source's CURRENT proof; an absent snapshot is a legacy reference, not a pass.
function authoritySnapshotOf(authority) {
  if (!_isPlainObject(authority) || !_isPlainObject(authority.origin)) return null;
  const { origin_id: originId, authority_revision: authorityRevision } = authority.origin;
  const bindingRevision = authority.binding_revision;
  if (typeof originId !== 'string' || typeof authorityRevision !== 'string' || typeof bindingRevision !== 'string') {
    return null;
  }
  return Object.freeze({
    origin_id: originId,
    authority_revision: authorityRevision,
    binding_revision: bindingRevision,
  });
}

// The stored snapshot of one persisted reference, in the closed three-field shape, or null when the
// reference carries none (a legacy reference) or one that is malformed.
function storedAuthoritySnapshot(ref) {
  if (!_isPlainObject(ref)) return null;
  const snapshot = ref.authority;
  if (!_isPlainObject(snapshot)) return null;
  const { origin_id: originId, authority_revision: authorityRevision, binding_revision: bindingRevision } = snapshot;
  if (typeof originId !== 'string' || typeof authorityRevision !== 'string' || typeof bindingRevision !== 'string') {
    return null;
  }
  return { origin_id: originId, authority_revision: authorityRevision, binding_revision: bindingRevision };
}

/**
 * Classify the proof snapshot a CALLER supplied on one reference, distinguishing ABSENT from
 * MALFORMED.
 *
 * The write door must require a provided snapshot to be well formed — the closed three-field shape,
 * with a bounded journal id and the two real SHA256 revisions — because a snapshot of the wrong shape
 * is not a weaker proof, it is a caller error that must be refused rather than silently treated as
 * "no snapshot" (which would let a malformed claim pass as a plain manual write). A truly ABSENT
 * snapshot stays allowed for a new explicit/manual write; the reference the writer persists still
 * carries the source's CURRENT validated snapshot, so the stored proof is never merely the caller's.
 *
 * @returns {{present:boolean, valid:boolean, snapshot:object|null}}
 */
function classifyStoredAuthority(ref) {
  const absent = { present: false, valid: false, snapshot: null };
  if (!_isPlainObject(ref)) return absent;
  const value = ref.authority;
  if (value === undefined || value === null) return absent;
  const snapshot = storedAuthoritySnapshot(ref);
  if (snapshot === null) return { present: true, valid: false, snapshot: null };
  if (!isBoundedId(snapshot.origin_id)
    || !isSha256Hex(snapshot.authority_revision)
    || !isSha256Hex(snapshot.binding_revision)) {
    return { present: true, valid: false, snapshot: null };
  }
  return { present: true, valid: true, snapshot };
}

/**
 * Compare one reference's STORED proof snapshot with the source's CURRENT validated proof.
 *
 * @param {object} ref the persisted reference (or a caller's reference carrying `authority`)
 * @param {object|null} current the minimal snapshot of the source's current proof, or null when the
 *        source no longer proves anything
 * @returns {{ok:true, legacy:boolean}|{ok:false, reason:string}}
 *   An absent stored snapshot is a legacy reference: allowed for an explicit old-note inspect, and
 *   reported as `legacy:true` so a caller can refuse to treat it as re-validated. A snapshot that no
 *   longer matches the current proof is `source_authority_changed`.
 */
function compareStoredAuthority(ref, current) {
  const stored = storedAuthoritySnapshot(ref);
  if (stored === null) return { ok: true, legacy: true };
  if (!_isPlainObject(current)) return { ok: false, reason: 'source_authority_changed' };
  if (stored.origin_id !== current.origin_id
    || stored.authority_revision !== current.authority_revision
    || stored.binding_revision !== current.binding_revision) {
    return { ok: false, reason: 'source_authority_changed' };
  }
  return { ok: true, legacy: false };
}

module.exports = {
  validateWriteFidelity,
  authoritySnapshotOf,
  storedAuthoritySnapshot,
  classifyStoredAuthority,
  compareStoredAuthority,
  ASSERTION_CONTENT_MISMATCH,
};
