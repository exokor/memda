'use strict';

// The repository's ONE sentence rule. The same bytes were restated in three modules — memory/writing-pairs.js:82,
// memory/accepted-finals.js:62 and memory/note-dedupe.js:45 — each spelling
// `/(?<=[.!?])\s+|\n+/` with the same `splitSentences` wrapper. This module is the single definition;
// the three callers require it, so the rule cannot drift between them.
//
// The rule is a SPLIT, never a style judgement: `/(?<=[.!?])\s+|\n+/` breaks after a sentence-final
// `.` / `!` / `?` followed by whitespace, or on a run of newlines, then trims and drops empties.
//
// This is deliberately NOT the rule lib/writing-check.js:26 and lib/writing-metrics.js:27 use
// (`/[.!?]+\s|\n{2,}/`) for their own metrics — those are a different contract and are not folded in.

const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+|\n+/;

/**
 * Split `text` into trimmed, non-empty sentences.
 *
 * @param {*} text anything; `null`/`undefined` yields []
 * @returns {string[]}
 */
function splitSentences(text) {
  return String(text ?? '').split(SENTENCE_SPLIT_RE).map((part) => part.trim()).filter(Boolean);
}

module.exports = { SENTENCE_SPLIT_RE, splitSentences };
