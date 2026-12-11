'use strict';

// EVERY MISS NAMES WHAT WAS MISSING.
//
// The pure matcher (lib/program/owner-words-match.js#matchOwnerWordsRow) keeps answering the bare
// `quote_not_found` — it has no store and never will. The two doors that HOLD the freshness
// (`attemptOwnerWords` in lib/program/grants.js, and the owner-question close in
// lib/program/owner-questions.js) turn that one internal reason into the sentence the EM can act on:
//
//   quote_empty              the normalized quote is empty (nothing to look for)
//   transcript_behind        the store had not caught up by the deadline — CTM re-checks by itself, so
//                            the EM must NOT ask the owner to retype (detail: behind_bytes, import)
//   quote_not_in_transcript  the store is fresh and no owner row in the window carries the quote
//                            (detail: window_start, nearest_owner_rows — the owner rows to compare)
//
// The mapping lives HERE, not in either door, for two reasons: the two doors must give the same answer
// for the same evidence, and both files sit at the 1500-line ratchet, so the mapping
// cannot grow inside them. PURE: no store, no clock, no I/O — `normalizeQuoteText` is the matcher's own
// normalization, so "the quote" means the same string in both places.

const { normalizeQuoteText } = require('./owner-words-match');

/** at most three owner rows are shown, and their previews are at most this many characters. */
const NEAREST_OWNER_ROWS_MAX = 3;
const PREVIEW_MAX_CHARS = 60;

/** The provenance values that mean "the owner spoke". */
const OWNER_ROW_PROVENANCE = Object.freeze(['human', 'owner_device']);

/**
 * The two hint sentences, VERBATIM from. They are the whole point of the mapping: the EM
 * relays them, so a paraphrase would lose the "do not ask the owner to retype" instruction.
 */
const OWNER_WORDS_HINTS = Object.freeze({
  transcript_behind: "CTM has not imported this session's latest prompt yet; it re-checks the owner's words automatically when the prompt arrives — do not ask the owner to retype or click.",
  quote_not_in_transcript: "No owner prompt in the last 2 hours contains that quote; pass the owner's exact words (see nearest_owner_rows).",
  // gives no sentence for `quote_empty`; this one keeps the "every mapped answer carries a hint"
  // contract without inventing a wait instruction the other two carry.
  quote_empty: "The quote was empty after whitespace normalization; pass the owner's exact words.",
  // The implicit go refuses on
  // AMBIGUITY, and the EM must be able to tell the owner why a plain "approved" did not bind. NEITHER
  // re-attests (`pendingReasonFor` returns null for both): a re-check cannot disambiguate a second
  // pending push or a second READY lane.
  ambiguous_ready_targets: 'Two lanes are ready to push; name the sha.',
  ambiguous_pending_grants: 'More than one push is waiting; name the sha or use its card.',
});

function textOf(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** One `preview`: whitespace collapsed, at most PREVIEW_MAX_CHARS characters. */
function previewOf(value) {
  const flat = textOf(value).replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_MAX_CHARS ? flat.slice(0, PREVIEW_MAX_CHARS) : flat;
}

/** One usable row timestamp in ms (a finite number is already ms; anything else goes through Date.parse). */
function atMsOf(row) {
  const raw = row && row.at;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  return Date.parse(textOf(raw));
}

/**
 * the `nearest_owner_rows`: the owner's own rows in the evidence window, newest first, at most
 * `limit`. A row whose `at` cannot be read sorts last rather than being dropped — the EM still gets to
 * see the words, which is the whole point of showing them.
 * @param {Array} transcriptRows the evidence reader's rows
 * @returns {Array<{at:string|number|null, preview:string}>}
 */
function nearestOwnerRows(transcriptRows, limit = NEAREST_OWNER_ROWS_MAX) {
  const max = Math.max(0, Math.trunc(Number(limit) || 0));
  if (!max) return [];
  const rows = (Array.isArray(transcriptRows) ? transcriptRows : [])
    .filter((row) => row && typeof row === 'object' && OWNER_ROW_PROVENANCE.includes(String(row.provenance || '').trim()));
  return rows
    .map((row, index) => ({ row, index, atMs: atMsOf(row) }))
    .sort((a, b) => {
      const aOk = Number.isFinite(a.atMs);
      const bOk = Number.isFinite(b.atMs);
      if (aOk && bOk && a.atMs !== b.atMs) return b.atMs - a.atMs;
      if (aOk !== bOk) return aOk ? -1 : 1;
      return a.index - b.index;
    })
    .slice(0, max)
    .map(({ row }) => ({ at: row.at === undefined ? null : row.at, preview: previewOf(row.text) }));
}

/**
 * the mapping, as the field set a door spreads into its answer.
 *
 * `reason !== 'quote_not_found'` passes through UNCHANGED — literally `{reason}`, no extra key — because
 * rules 2 and 3 keep their own reasons (the matcher is still the only authority on those) and their
 * callers already assert that exact shape. Only a mapped rule-1 miss carries `will_recheck`/`detail`/`hint`.
 *
 * @param {string} reason the matcher's own reason
 * @param {string} quote the raw quote the owner was credited with
 * @param {object} [evidence] the evidence object (its `freshness`/`transcriptRows` are read, never mutated)
 * @param {string|null} [windowStart] the ISO start of the owner-words window
 * @returns {{reason:string, detail?:object, will_recheck?:boolean, hint?:string}}
 */
function ownerWordsMissFields(reason, quote, evidence = null, windowStart = null) {
  const why = String(reason || '').trim() || 'quote_not_found';
  if (why !== 'quote_not_found') {
    // The two ambiguity reasons carry their own plain text; every other reason passes
    // through unchanged (rules 2/3 and `target_not_named` keep their existing bare shape).
    const hint = OWNER_WORDS_HINTS[why];
    return hint ? { reason: why, hint } : { reason: why };
  }
  if (!normalizeQuoteText(quote)) return { reason: 'quote_empty', will_recheck: false, hint: OWNER_WORDS_HINTS.quote_empty };
  const freshness = evidence && typeof evidence === 'object' ? evidence.freshness : null;
  if (freshness && freshness.fresh === false) {
    // CTM knows why the words are not there yet, and it re-checks by itself — the EM must
    // not ask the owner to retype or click.
    return {
      reason: 'transcript_behind',
      detail: { behind_bytes: Math.max(0, Math.trunc(Number(freshness.behind_bytes) || 0)), import: String(freshness.import || 'unavailable') },
      will_recheck: true,
      hint: OWNER_WORDS_HINTS.transcript_behind,
    };
  }
  return {
    reason: 'quote_not_in_transcript',
    detail: {
      window_start: windowStart === undefined ? null : windowStart,
      nearest_owner_rows: nearestOwnerRows(evidence && evidence.transcriptRows),
    },
    will_recheck: false,
    hint: OWNER_WORDS_HINTS.quote_not_in_transcript,
  };
}

/**
 * The bag-shaped form the owner-question close reads. Same mapping, named arguments.
 * @param {{reason?:string, quote?:string, evidence?:object, windowStart?:string|null}} input
 */
function mapOwnerWordsMiss(input = {}) {
  return ownerWordsMissFields(input.reason, input.quote, input.evidence, input.windowStart);
}

/**
 * the stamp: the `pending_reason` a mapped rule-1 miss writes, or null when the miss is not one of
 * the two the re-attest registry keys on. `quote_empty` never re-attests (nothing will arrive).
 */
function pendingReasonFor(mapped) {
  const reason = mapped && mapped.reason;
  return reason === 'transcript_behind' || reason === 'quote_not_in_transcript' ? reason : null;
}

module.exports = {
  NEAREST_OWNER_ROWS_MAX,
  PREVIEW_MAX_CHARS,
  OWNER_WORDS_HINTS,
  previewOf,
  nearestOwnerRows,
  ownerWordsMissFields,
  mapOwnerWordsMiss,
  pendingReasonFor,
};
