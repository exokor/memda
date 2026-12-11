'use strict';

// The ONE pure projection of a raw owner-role transcript row into the words the OWNER actually said.
//
// THE DEFECT THIS REPLACES. A native structured reply the owner sends from the question card is
// persisted as ONE user row whose raw text is the whole harness envelope
//
//   <send_user_message_question_reply>[{"answer":"…","question":"…","questionItemId":"…"}]</…>
//
// Every owner-word reader downstream (attestation for merge/grants/watch, Memda quotation, recall and
// the integrity audit) took that raw row text as the owner speaking, so a QUOTE FROM THE AGENT'S OWN
// QUESTION authorized the action even when the owner's selected answer was `No`.
// The agent writes the question; only the selected answer is the owner's.
//
// WHAT THIS MODULE IS. A pure, dependency-free (native JS only) primitive with two exports:
//   * `projectOwnerAnswerText(raw)` — the closed projection, and
//   * `ownerTextIncludes(raw, quote)` — "is this quote in exactly ONE projected section?"
//
// PILLARS. The inner JSON is decoded by the runtime's own `JSON.parse` — no handwritten
// grammar, no dependency — so escape and duplicate-member semantics are the language's, not this
// module's. This is a DERIVED VIEW: the raw bytes, hashes, custody and provider identity are
// untouched (never rewrites, re-stores or re-keys). Question, options,
// IDs and every other field supply ZERO owner words — the question can never inherit the reply's
// human role.
//
// THE RULES.
//   * A row with no reserved tag is a PLAIN message: exactly one section, the original bytes.
//   * A row that MENTIONS the reserved tag anywhere is recognized as a structured-reply attempt:
//     it must then be ONE complete, exact, lowercase wrapper with nothing but whitespace around it,
//     at most MAX_REPLY_SOURCE_CHARS long, whose inner text is exactly a non-empty JSON array of
//     non-array objects each carrying its OWN non-blank string `answer`.
//   * Anything else — malformed attributes, wrong case, a partial or closing-only tag, trailing
//     prose, invalid JSON, a wrong top-level type, a bad/missing/blank answer — yields NO sections.
//     There is deliberately NO fallback to the raw text and NO partial admission: one invalid
//     element makes the whole wrapper wordless, because the alternative is letting the
//     question, an unselected option, or a mixed envelope through as the owner's words.
//   * Detection is conservative on PURPOSE: prose that merely discusses the tag is omitted, never
//     read as the owner's words.
//
// WHAT THIS IS NOT. It proves STRUCTURAL ATTRIBUTION of bytes — that these characters came from the
// answer field — not the owner's intent. A bare "Yes" still cannot inherit a command, branch, reach
// or constraint from the question; durability/quality classification remains a separate concern.
// No lexical NLP classifier is added here.

// The ONE recognized native tag, exactly. Recognized only in this exact lowercase spelling;
// every other case/attribute/partial variant is DETECTED (so it fails closed) but never projected.
const REPLY_TAG = 'send_user_message_question_reply';

// The existing extraction-projection source cap (packages/shared/agent-memory-faithfulness.js MAX_SOURCE).
// The bound is checked BEFORE parsing: an oversize raw row is wordless rather than truncated, so a
// prefix is never read as if it were the whole reply.
const MAX_REPLY_SOURCE_CHARS = 8000;

// Detection: the reserved tag NAME as a token — opening or closing, any case, with or without
// attributes, with or without its `>`, and at end of input (a truncated/partial ending). Runs over
// the WHOLE raw text, not just the start: a wrapper buried under leading prose is still recognized,
// and then fails the exact-wrapper test below instead of leaking through as a plain message.
const RESERVED_TAG_RE = /<\/?send_user_message_question_reply(?=[\s/>]|$)/i;

// The ONE admitted form: the exact lowercase open/close pair, whitespace only around it, and the
// inner text is exactly the (greedy) body — so a second wrapper, or any text after the last closing
// tag, fails the parse rather than being treated as two replies.
const WRAPPER_RE = new RegExp(`^\\s*<${REPLY_TAG}>([\\s\\S]*)</${REPLY_TAG}>\\s*$`);

// A wordless projection. `structured` records only whether the reserved tag was DETECTED; it
// never decides admissibility on its own — sections is what every reader consumes.
function wordless(structured) {
  return { structured, sections: [] };
}

/**
 * Project one raw owner-role row into the owner's own decoded answer sections.
 *
 * Pure: no I/O, no clock, no registry, no identity inference, no mutation of `raw`. No provenance or
 * role decision is made here (the caller classifies the RAW text itself).
 *
 * @param {string} raw the row's raw text exactly as stored
 * @returns {{structured:boolean, sections:string[]}} `sections` holds the decoded `answer` bytes,
 *   one entry per answer, in the array's own order. A plain message has exactly one section, byte-
 *   identical to `raw`. A recognized structured reply has one section per valid answer (never
 *   concatenated). A malformed/partial/mixed/oversize wrapper, or a non-string source, has none.
 */
function projectOwnerAnswerText(raw) {
  if (typeof raw !== 'string') return wordless(false);
  if (!RESERVED_TAG_RE.test(raw)) return { structured: false, sections: [raw] };
  if (raw.length > MAX_REPLY_SOURCE_CHARS) return wordless(true);
  const match = WRAPPER_RE.exec(raw);
  if (!match) return wordless(true);
  let parsed;
  try {
    // The runtime's own decoder — duplicates take the language's last-key semantics.
    parsed = JSON.parse(match[1]);
  } catch {
    // expected: a malformed wrapper carries no owner words (fail closed) — never a raw fallback
    return wordless(true);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return wordless(true);
  const sections = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return wordless(true);
    if (!Object.prototype.hasOwnProperty.call(item, 'answer')) return wordless(true);
    const answer = item.answer;
    // Trimmed ONLY to test emptiness; the decoded bytes are preserved as-is.
    if (typeof answer !== 'string' || answer.trim() === '') return wordless(true);
    sections.push(answer);
  }
  return { structured: true, sections };
}

/**
 * Is `quote` present in exactly ONE projected answer section?
 *
 * Sections are tested SEPARATELY and never joined: a quote stitched together from two answers is not
 * the owner's words, and neither is a question's. The caller owns any whitespace normalization
 * (lib/program/grants.js#normalizeQuoteText); this predicate is a literal substring test.
 *
 * @param {string} raw the row's raw text exactly as stored
 * @param {string} quote the claimed owner words
 * @returns {boolean} false for an empty/non-string quote, and false for a wordless projection
 */
function ownerTextIncludes(raw, quote) {
  if (typeof quote !== 'string' || quote.length === 0) return false;
  return projectOwnerAnswerText(raw).sections.some((section) => section.includes(quote));
}

module.exports = {
  projectOwnerAnswerText,
  ownerTextIncludes,
  MAX_REPLY_SOURCE_CHARS,
};
