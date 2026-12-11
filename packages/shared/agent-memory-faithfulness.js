'use strict';

/*
 * The PURE, SHARED closed quote-fidelity contract for an extractive owner note.
 *
 * THE DEFECT THIS REPLACES. The capture parser used to accept a free paraphrased `body` beside ONE
 * matching `quote`. A paraphrase is not the owner's words, and a CLIPPED quotation silently drops the
 * condition that qualified it ("If schema changes, run checks." reduced to "run checks." turns a
 * conditional into a standing imperative). This module makes the note's own content an EXACT span of
 * the source: the assertion must be one or more COMPLETE CONTIGUOUS PARAGRAPHS, and every other
 * content field (summary, application condition, stated reason, reach, qualifiers) must be a literal
 * subspan of that assertion.
 *
 * WHAT "COMPLETE PARAGRAPH" MEANS. A paragraph boundary is the beginning/end of the source or a
 * BLANK LINE (`\n[\t \r]*\n`) — never sentence punctuation and never a single line break. So
 * "Use staging. Only after approval." cannot be clipped to its first sentence, and a bullet or a
 * condition on the adjacent line stays inside the assertion. Sentence segmentation was considered
 * and rejected: Unicode UAX#29 / ECMA-402 locate LANGUAGE boundaries, not the semantic scope of a
 * qualifier.
 *
 * WHAT THIS IS NOT. Paragraph-span validation proves EXTRACTIVE FIDELITY (the note is the owner's
 * bytes, and intra-paragraph conditions are preserved). It does NOT prove that every cross-paragraph
 * condition relevant to the statement was selected — that is a model decision, and it still has to
 * pass independent real-extractor qualification. Nothing here publishes a memory capability.
 *
 * THE SAME MODULE OWNS REACH (`validateAssertionReach`): a supplied reach span is validated
 * here for every wider scope, and the ONE phrase policy that GRANTS a scope — the global
 * generalization — lives here too, so the parser, the writer and any later reader ask ONE module. A
 * repository hint is a fallible classification whose ID comes from the source's verified historical
 * project boundary, so it needs no phrase; its `repository_phrase` flag is diagnostic only.
 *
 * WHERE THE OWNER'S WORDS COME FROM (owner-answer-provenance). The `source` a caller
 * passes is the RAW stored source, and the assertion must be one complete contiguous paragraph of the
 * OWNER's OWN words. A recognized native structured reply (a question-card reply persisted as one
 * enveloped user row) is projected by the shared `projectOwnerAnswerText` primitive, and the whole
 * paragraph contract above then runs INDEPENDENTLY against each decoded answer section: the wrapper,
 * the agent's own question, its options and its ids supply ZERO owner words, and a quote stitched
 * together from two answers is not the owner's either. The raw source — and the `source_too_long`
 * bound on it — is unchanged, so a caller's custody/sha comparison is still over the original bytes.
 * No caller-supplied owner text, section list or offset is ever trusted: this module is the only
 * place the projection happens.
 *
 * PURE: `node:crypto` and the shared bounded-id rule only. No filesystem, database, network, clock or
 * process state; no CTM and no Memda import.
 */

const crypto = require('node:crypto');
const { isBoundedId } = require('./agent-memory-contract');
// The owner-answer-provenance module: the ONE pure projection of a
// raw owner-role row into the owner's own words. This validator enforces it INSIDE itself, so the
// parser, the planner, the writer and recall all project the SAME actual raw source once — no caller
// ever supplies owner text, sections or offsets, and no second implementation can drift.
const { projectOwnerAnswerText } = require('./owner-answer-text');

const FIDELITY_VERSION = 1;
// The source bound is the ACTUAL existing extraction-projection preview cap: a note may only quote
// text the extractor was actually shown. A longer source is a typed refusal — a truncated prefix is
// NEVER validated as if it were the whole source.
const MAX_SOURCE = 8000;
const MAX_ASSERTION = 2000;
const MAX_SUMMARY = 200;
const MAX_SPAN = 2000;
const MAX_QUALIFIERS = 20;
const SCOPE_ID_MAX = 1024;
const SCOPES = Object.freeze(['session', 'repository', 'global']);
// Domain separation for the assertion fingerprint: the version is both in the prefix and in the
// hashed tuple, so a v2 rule can never collide with a v1 digest.
const FINGERPRINT_NAMESPACE = 'agent-memory-assertion-fingerprint/v1\n';

// The closed refusal vocabulary. Fixed literals only: a rejected quote is never echoed, so a reason
// code can be logged or counted without carrying prompt text.
const FAITHFULNESS_REASONS = Object.freeze([
  'input_invalid', 'source_invalid', 'source_too_long',
  'invalid_assertion', 'assertion_not_in_source', 'assertion_incomplete_paragraph', 'assertion_ambiguous',
  'invalid_summary', 'summary_not_in_assertion',
  'invalid_application_quote', 'invalid_reason_quote', 'invalid_reach_quote',
  'invalid_qualifier_quotes', 'too_many_qualifiers', 'qualifier_duplicate', 'qualifier_not_in_assertion',
  'scope_kind_invalid', 'scope_id_invalid', 'scope_invalid',
  // The reach guard: an unknown scope kind, and the ONE remaining reach refusal — a global
  // hint with no source-exact span carrying the owner's own explicit generalization.
  'invalid_scope_hint', 'global_not_generalized',
]);

const PREFIX_REASONS = Object.freeze(['input_invalid', 'source_invalid', 'source_too_long']);
const ASSERTION_PARAGRAPH_REASONS = Object.freeze([
  'invalid_assertion', 'assertion_not_in_source', 'assertion_incomplete_paragraph', 'assertion_ambiguous',
]);

function fail(reason) {
  if (!FAITHFULNESS_REASONS.includes(reason)) throw new TypeError('faithfulness reason outside the closed vocabulary');
  return { ok: false, reason };
}

// A paragraph boundary: the edge of the source, or (optionally surrounded by horizontal whitespace)
// a BLANK LINE. `\n` alone is a line break INSIDE a paragraph and is never a boundary.
const BEFORE_BREAK_RE = /\n[\t \r]*\n[\t \r]*$/;
const AFTER_BREAK_RE = /^[\t \r]*\n[\t \r]*\n/;
const HAS_NON_SPACE_RE = /\S/;

function isParagraphStart(source, index) {
  if (index === 0) return true;
  const before = source.slice(0, index);
  if (!HAS_NON_SPACE_RE.test(before)) return true;
  return BEFORE_BREAK_RE.test(before);
}

function isParagraphEnd(source, index) {
  if (index >= source.length) return true;
  const after = source.slice(index);
  if (!HAS_NON_SPACE_RE.test(after)) return true;
  return AFTER_BREAK_RE.test(after);
}

// Every occurrence of the trimmed assertion that begins and ends on a paragraph boundary. Zero is a
// clipped fragment; more than one is an ambiguous location, which is refused rather than guessed.
function alignedOccurrences(source, needle) {
  const spans = [];
  let from = 0;
  for (;;) {
    const index = source.indexOf(needle, from);
    if (index === -1) break;
    const end = index + needle.length;
    if (isParagraphStart(source, index) && isParagraphEnd(source, end)) spans.push({ start: index, end });
    from = index + 1;
  }
  return spans;
}

function readOptionalSpan(value, haystack, reason) {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'string') return fail(reason);
  if (value.length === 0 || value.length > MAX_SPAN) return fail(reason);
  if (!haystack.includes(value)) return fail(reason);
  return { ok: true, value };
}

// Qualifiers are literal subspans of the assertion, deduplicated and re-ordered by their ACTUAL
// source offset — never left in the model's arbitrary list order.
function readQualifiers(value, assertion, assertionStart) {
  if (value === null || value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value)) return fail('invalid_qualifier_quotes');
  if (value.length > MAX_QUALIFIERS) return fail('too_many_qualifiers');
  const seen = new Set();
  const spans = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return fail('invalid_qualifier_quotes');
    if (entry.length === 0 || entry.length > MAX_SPAN) return fail('invalid_qualifier_quotes');
    if (!assertion.includes(entry)) return fail('qualifier_not_in_assertion');
    if (seen.has(entry)) return fail('qualifier_duplicate');
    seen.add(entry);
    spans.push({ quote: entry, start: assertionStart + assertion.indexOf(entry), end: assertionStart + assertion.indexOf(entry) + entry.length });
  }
  spans.sort((a, b) => (a.start - b.start) || (a.quote < b.quote ? -1 : a.quote > b.quote ? 1 : 0));
  return { ok: true, value: spans };
}

/**
 * Validate the closed quote contract of one extractive owner note.
 *
 * @param {{source: string, assertion_quote: string, summary_quote: string,
 *          application_quote?: string|null, reason_quote?: string|null,
 *          qualifier_quotes?: string[], reach_quote?: string|null}} input
 * @returns {{ok: true, value: object} | {ok: false, reason: string}}
 *   `value` is bounded and every content field is a literal owner span; `reason` is one of the fixed
 *   literals in `FAITHFULNESS_REASONS`.
 */
function validateFaithfulQuote(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return fail('input_invalid');
  const source = input.source;
  if (typeof source !== 'string' || source.length === 0) return fail('source_invalid');
  if (source.length > MAX_SOURCE) return fail('source_too_long');

  const rawAssertion = input.assertion_quote;
  if (typeof rawAssertion !== 'string') return fail('invalid_assertion');
  const assertion = rawAssertion.trim();
  if (!assertion || rawAssertion.length > MAX_ASSERTION) return fail('invalid_assertion');

  // …then the SEMANTIC source: the owner's own words, projected ONCE from this exact raw source. A
  // plain row yields exactly one section — the original bytes — so the unstructured path below is the
  // unchanged algorithm; a recognized structured reply yields one section per decoded answer.
  const sections = projectOwnerAnswerText(source).sections;
  let selected = null;
  let occurrences = 0;
  for (const section of sections) {
    if (!section.includes(assertion)) continue;
    occurrences += 1;
    for (const span of alignedOccurrences(section, assertion)) {
      // Two qualifying locations — inside one answer or across two — are an ambiguous owner claim and
      // are never guessed between. One location in exactly one section is the only success.
      if (selected !== null) return fail('assertion_ambiguous');
      selected = { section, span };
    }
  }
  // A wrapper that mentions the reserved tag but is malformed or oversize projects NO section at all,
  // so it fails closed here as a typed refusal — never as a raw fallback and never as owner words.
  if (selected === null) return fail(occurrences === 0 ? 'assertion_not_in_source' : 'assertion_incomplete_paragraph');
  const assertionSpan = selected.span;

  const rawSummary = input.summary_quote;
  if (typeof rawSummary !== 'string' || !rawSummary || rawSummary.length > MAX_SUMMARY) return fail('invalid_summary');
  if (!assertion.includes(rawSummary)) return fail('summary_not_in_assertion');

  const application = readOptionalSpan(input.application_quote, assertion, 'invalid_application_quote');
  if (!application.ok) return application;
  const reason = readOptionalSpan(input.reason_quote, assertion, 'invalid_reason_quote');
  if (!reason.ok) return reason;
  const reach = readOptionalSpan(input.reach_quote, assertion, 'invalid_reach_quote');
  if (!reach.ok) return reach;
  const qualifiers = readQualifiers(input.qualifier_quotes, assertion, assertionSpan.start);
  if (!qualifiers.ok) return qualifiers;

  return {
    ok: true,
    value: {
      summary: rawSummary,
      body: assertion,
      why: reason.value,
      how_to_apply: application.value,
      reach: reach.value,
      qualifiers: qualifiers.value.map((span) => span.quote),
      qualifier_spans: qualifiers.value,
      assertion_span: { start: assertionSpan.start, end: assertionSpan.end },
    },
  };
}

// ── Reach: a GLOBAL reach needs the owner's own source-exact generalization ────
//
// A candidate carries a scope HINT, and a hint is a FALLIBLE CLASSIFICATION, never authority:
//   * `session` needs no reach span at all — the narrowest scope is the default, and nothing here
//     widens it.
//   * `repository` needs no reach span either. The repository ID is decided by the source's VERIFIED
//     HISTORICAL PROJECT BOUNDARY (the planner and the write door compare it against the validated
//     source-time custody), never by a lexical phrase in the note and never by the CURRENT checkout.
//     A span MAY be supplied; when it is, it must be a literal, non-empty, bounded subspan of the
//     already validated assertion, and the repository phrase it may contain is DIAGNOSTIC ONLY —
//     reported for quality measurement, never a condition of admission. The independent gold's own
//     source ("The sandbox label is copper.", scope `repository`) is exactly this case.
//   * `global` is the ONE scope that is granted by the owner's own words: it requires a supplied
//     literal span carrying an explicit generalization (GLOBAL_PHRASES below), because nothing else
//     can show the owner meant every project or session.
// The capture parser calls this after it has validated fidelity and the scope hint.
//
// WHAT A LEXICAL PHRASE MATCH IS NOT. For `global` it is a necessary admission condition, not proof of
// the owner's intent: a quoted third party, a negated statement ("do not do this in this repository")
// or a time-limited one can still carry the phrase, and deciding that the span IS the owner's own
// assertion remains a model decision that must still pass the independent frozen-gold evaluation,
// whose quality is UNMEASURED here. There is deliberately NO runtime blacklist of known negative
// phrases: a phrase list can only ever admit, and a blacklist would trade a visible refusal for an
// invisible guess. Nothing here infers a scope ID or a grant from a model field or server context.

// The exact, closed phrase list for a GLOBAL reach: an explicit generalization in the owner's own
// words. This list MOVED here from the capture parser, which now re-exports it, so ONE module owns the
// policy. This adds the ordinary first-person + `all` wording the independent gold actually uses,
// which the earlier artificial list omitted; no other semantic claim is added.
const GLOBAL_PHRASES = Object.freeze([
  'across all projects', 'for all projects', 'in every project',
  'across all sessions', 'in every session',
  'across my projects', 'across my sessions', 'in all my projects', 'in all my sessions',
  'across all my projects', 'across all my sessions',
]);

// The exact, closed phrase list for a repository/project reach span. DIAGNOSTIC ONLY: a
// repository hint is admitted with or without one of these phrases; the flag exists so quality
// reports can count how often the owner actually named their project.
const REPOSITORY_PHRASES = Object.freeze([
  'this repository', 'this repo', 'this project',
  'for the repository', 'in the repository', 'for the project', 'in the project',
]);

// Word-boundary phrase admission: `across my projectsish` and `xthis repo` are NOT a phrase match, so
// a phrase counts only as a whole word sequence (`\p{L}\p{N}_` are the word characters, Unicode
// included). Patterns are compiled once per fixed phrase and carry no `g` flag, so `test` is stateless.
const phrasePatterns = new Map();
function phrasePattern(phrase) {
  let pattern = phrasePatterns.get(phrase);
  if (pattern === undefined) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
    phrasePatterns.set(phrase, pattern);
  }
  return pattern;
}

function mentionsPhrase(text, phrases) {
  if (typeof text !== 'string' || text.length === 0) return false;
  return phrases.some((phrase) => phrasePattern(phrase).test(text));
}

// The reach guard's own closed vocabulary. `invalid_reach_quote` (reused from the fidelity contract
// above) covers a structurally unusable supplied span; these two cover the scope-kind and global-grant
// failures. A repository hint has no refusal of its own any more.
const ASSERTION_REACH_REASONS = Object.freeze([
  'invalid_scope_hint', 'global_not_generalized',
]);

/**
 * Validate the reach behind one scope hint against an ALREADY validated assertion.
 *
 * @param {{scope_kind: string, assertion_quote: string, reach_quote?: string|null}} input
 *        `assertion_quote` is the validated assertion (the parser passes its trimmed body);
 *        `reach_quote` is an OPTIONAL literal span, or null when the candidate stated none.
 * @returns {{ok: true, value: {scope_kind: string, reach: string|null, repository_phrase: boolean,
 *           global_phrase: boolean}} | {ok: false, reason: string}}
 *   `reach` is the admitted literal span (null for `session`, and for a `repository` hint that stated
 *   none); `repository_phrase` is a DIAGNOSTIC that never decides admission; `global_phrase` is the
 *   ONLY source of a global flag anywhere — a model-supplied field can never grant one. Fixed reasons
 *   only; no input text is ever echoed.
 */
function validateAssertionReach(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return fail('input_invalid');
  const scopeKind = input.scope_kind;
  const assertionQuote = input.assertion_quote;
  const reachQuote = input.reach_quote;
  if (typeof scopeKind !== 'string' || !SCOPES.includes(scopeKind)) return fail('invalid_scope_hint');
  if (typeof assertionQuote !== 'string' || assertionQuote.length === 0 || assertionQuote.length > MAX_ASSERTION) {
    return fail('invalid_assertion');
  }
  // The narrowest scope is the DEFAULT and needs no reach proof: an owner who stated no reach is
  // recalled in their own session, and nothing here widens that.
  if (scopeKind === 'session') {
    return {
      ok: true,
      value: { scope_kind: scopeKind, reach: null, repository_phrase: false, global_phrase: false },
    };
  }
  // An OPTIONAL supplied span is validated identically for every wider scope: literal, non-empty,
  // bounded and inside the already validated assertion. An absent one is not an error here.
  const supplied = reachQuote !== null && reachQuote !== undefined;
  if (supplied) {
    if (typeof reachQuote !== 'string' || reachQuote.length === 0 || reachQuote.length > MAX_SPAN) {
      return fail('invalid_reach_quote');
    }
    if (!assertionQuote.includes(reachQuote)) return fail('invalid_reach_quote');
  }
  if (scopeKind === 'repository') {
    // The hint is a fallible classification and the actual ID is the source's verified
    // historical project boundary (planner / write door). No phrase is required, and no ID is inferred
    // here — not from the note, not from the current checkout.
    return {
      ok: true,
      value: {
        scope_kind: scopeKind,
        reach: supplied ? reachQuote : null,
        repository_phrase: supplied && mentionsPhrase(reachQuote, REPOSITORY_PHRASES),
        global_phrase: false,
      },
    };
  }
  // `global` is granted only by the owner's own explicit generalization: no span, or a span without an
  // admitted phrase, is the refusal — never a silent promotion and never a silent rescope.
  if (!supplied) return fail('global_not_generalized');
  if (!mentionsPhrase(reachQuote, GLOBAL_PHRASES)) return fail('global_not_generalized');
  return {
    ok: true,
    value: {
      scope_kind: scopeKind,
      reach: reachQuote,
      repository_phrase: mentionsPhrase(reachQuote, REPOSITORY_PHRASES),
      global_phrase: true,
    },
  };
}

/**
 * The exact-assertion identity: a versioned SHA256 over the closed tuple
 * `[1, scope.kind, scope.id, whole assertion]`, domain-separated by a namespace prefix.
 *
 * Deliberately EXCLUDED: the model's key, its summary, the cited source id and the derived
 * application/reason/qualifier/reach selections. Those selections are literal subspans already covered
 * by the whole assertion, so a model that omits or re-orders an optional annotation cannot manufacture
 * a second identity for one statement — while any changed qualifier, negation or condition (which
 * changes the assertion itself) does produce a different fingerprint, as does a different scope.
 *
 * @returns {{ok: true, fingerprint: string} | {ok: false, reason: string}}
 */
function assertionFingerprint({ scope, assertion_quote: assertionQuote } = {}) {
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) return fail('scope_invalid');
  const kind = scope.kind;
  if (typeof kind !== 'string' || !SCOPES.includes(kind)) return fail('scope_kind_invalid');
  const id = scope.id;
  if (typeof id !== 'string' || !isBoundedId(id, { maxLength: SCOPE_ID_MAX })) return fail('scope_id_invalid');
  if (typeof assertionQuote !== 'string') return fail('invalid_assertion');
  const assertion = assertionQuote.trim();
  if (!assertion || assertionQuote.length > MAX_ASSERTION) return fail('invalid_assertion');
  const fingerprint = crypto.createHash('sha256')
    .update(`${FINGERPRINT_NAMESPACE}${JSON.stringify([FIDELITY_VERSION, kind, id, assertion])}`, 'utf8')
    .digest('hex');
  return { ok: true, fingerprint };
}

module.exports = {
  validateFaithfulQuote,
  validateAssertionReach,
  assertionFingerprint,
  FIDELITY_VERSION,
  FAITHFULNESS_REASONS,
  ASSERTION_REACH_REASONS,
  PREFIX_REASONS,
  ASSERTION_PARAGRAPH_REASONS,
  GLOBAL_PHRASES,
  REPOSITORY_PHRASES,
  MAX_SOURCE,
  MAX_ASSERTION,
  MAX_SUMMARY,
  MAX_SPAN,
  MAX_QUALIFIERS,
  SCOPE_ID_MAX,
  SCOPES,
};
