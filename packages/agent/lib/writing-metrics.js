'use strict';

// The PURE voice metrics.
//
// `computeVoiceMetrics(text)` is the only measurement the owner-voice feature needs from a message
// body: how long, how warm, how colon-heavy, how quotey, how dashy. `bandFrom(metricsList)` turns a
// set of exemplars into the tolerance band a later check (`memda_writing_check`) measures a
// draft against.
//
// This module is deliberately dependency-free (lint/dependency-rules.json ladder: `packages/agent/lib` may
// reach only `shared` and `packages/agent/lib`) so both the pack selector (packages/agent/memory/writing-pack.js) and
// the checker can share ONE definition of every metric. No fs, no db, no clock, no randomness.
//
// Definitions (frozen here so the pack, the checker and the tests cannot drift). ONE rule scopes the
// NFKC fold: it applies to the WORD TOKENS only. Sentences and every literal
// character count read the ORIGINAL text, so folding can never redefine what a sentence is or what
// counts as a digit/capital — it only makes a composed and a decomposed spelling tokenise the same.
//   words                 `\p{L}[\p{L}\p{N}\p{M}'’-]*` tokens (a leading letter, then letters/digits/
//                         combining marks/apostrophes/hyphens) — the token shape used across this module.
//                         `\p{M}` keeps a combining mark inside the word it follows (Devanagari,
//                         Arabic, Hebrew, Vietnamese, any decomposed spelling). The word array comes
//                         from the NFKC-folded text (`_normaliseForMatch`, guarded by NON_ASCII_RE),
//                         so the same word typed composed or decomposed tokenises the same —
//                         mirroring packages/shared/owner-sinks.js#normaliseForMatch without importing
//                         it (this module is deliberately dependency-free).
//   sentences             split on `[.!?]+\s` or a blank line ON THE UNFOLDED TEXT; a text with no
//                         terminator counts 1. (Folding here would turn `…`+space into `...`, a
//                         terminator the author never wrote.)
//   warm_per_100w         WARM_WORDS (whole word, case-insensitive) + the warm EMOJI, per 100 words.
//   colons_per_100w       literal ':' per 100 words.
//   quotes                `"…"` / `“…”` spans carrying at least QUOTE_MIN_WORDS words.
//   em_dashes             literal em dash '—' occurrences.
//   exclamations_per_100w literal '!' per 100 words.
// Rate metrics are rounded to 2 decimals: they exist to be compared inside a band, not to carry
// float noise into a `deepEqual`.

const WORD_RE = /[\p{L}][\p{L}\p{N}\p{M}'’-]*/gu;
const SENTENCE_SPLIT_RE = /[.!?]+\s|\n{2,}/;
const QUOTE_SPAN_RE = /"([^"\n]{1,1000})"|“([^”\n]{1,1000})”/g;
const QUOTE_MIN_WORDS = 4;
const RATE_DECIMALS = 2;
// NFKC is only meaningful for text that holds a non-ASCII character: this test keeps the common case
// (ASCII prose, JSON, code) on exactly the code path it was on before. Mirrors
// packages/shared/owner-sinks.js#normaliseForMatch's NON_ASCII_RE guard, locally, to keep this module
// dependency-free. Case is preserved — the caller lowercases where it wants to.
const NON_ASCII_RE = /[^\x00-\x7f]/;

/** NFKC-normalise only when the text holds a non-ASCII character (ASCII skips it entirely). */
function _normaliseForMatch(text) {
  const s = text === null || text === undefined ? '' : String(text);
  return NON_ASCII_RE.test(s) ? s.normalize('NFKC') : s;
}

// The register the owner actually uses for appreciation — roughly 4 warm words per 100.
const WARM_WORDS = new Set([
  'thank', 'thanks', 'thankful', 'grateful', 'gratitude', 'appreciate', 'appreciated', 'appreciation',
  'love', 'loved', 'lucky', 'happy', 'congrats', 'congratulations', 'cheers', 'proud', 'joy',
  'amazing', 'awesome', 'wonderful', 'glad', 'excited', 'fun', 'best', 'incredible', 'blessed', 'miss',
  // The appreciation register is respect/value words more than exclamations.
  'privilege', 'value', 'valued', 'respect', 'inspiring', 'inspired',
]);
// Multi-word warm phrases (same calibration), counted once each on the lowercased text.
const WARM_PHRASES = Object.freeze(['learned so much', 'great partner']);

// Emoji are not word tokens, so they are counted by literal occurrence on the raw text.
const WARM_EMOJI = Object.freeze(['\u{1F389}', '\u{1F973}', '❤️', '\u{1F64F}', '\u{1F60A}', '\u{1F49B}', '\u{1F382}']);

function _round(value) {
  const factor = 10 ** RATE_DECIMALS;
  return Math.round(value * factor) / factor;
}

function _per100(count, words) {
  if (!words) return 0;
  return _round((count / words) * 100);
}

function _countOccurrences(text, needle) {
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

function _countSentences(text) {
  const parts = text.split(SENTENCE_SPLIT_RE).filter((part) => part.trim().length > 0);
  return Math.max(1, parts.length);
}

function _countQuotes(text) {
  let count = 0;
  QUOTE_SPAN_RE.lastIndex = 0;
  let match = QUOTE_SPAN_RE.exec(text);
  while (match) {
    // The quoted span is tokenised on the text as written: NFKC applied to the whole span could fold
    // characters the author did not write. Only `computeVoiceMetrics`' word array
    // folds, and it does so per token.
    const inner = match[1] ?? match[2] ?? '';
    const words = inner.match(WORD_RE) || [];
    if (words.length >= QUOTE_MIN_WORDS) count += 1;
    match = QUOTE_SPAN_RE.exec(text);
  }
  return count;
}

/**
 * Measure one message body.
 * @param {*} text
 * @returns {{words:number, sentences:number, words_per_sentence:number, warm_per_100w:number,
 *   colons_per_100w:number, quotes:number, em_dashes:number, exclamations_per_100w:number}}
 */
function computeVoiceMetrics(text) {
  // The ORIGINAL text drives sentence splitting and every literal/character count, so NFKC cannot
  // redefine what a sentence is or invent a digit/terminator. NFKC is scoped
  // to the word array alone, where it is what makes a composed and a decomposed spelling agree.
  const raw = text === null || text === undefined ? '' : String(text);
  const words = _normaliseForMatch(raw).match(WORD_RE) || [];
  const wordCount = words.length;
  const sentences = _countSentences(raw);

  let warm = 0;
  for (const word of words) {
    if (WARM_WORDS.has(word.toLowerCase())) warm += 1;
  }
  for (const emoji of WARM_EMOJI) warm += _countOccurrences(raw, emoji);
  const lowered = raw.toLowerCase();
  for (const phrase of WARM_PHRASES) warm += _countOccurrences(lowered, phrase);

  return {
    words: wordCount,
    sentences,
    words_per_sentence: _round(wordCount / sentences),
    warm_per_100w: _per100(warm, wordCount),
    colons_per_100w: _per100(_countOccurrences(raw, ':'), wordCount),
    quotes: _countQuotes(raw),
    em_dashes: _countOccurrences(raw, '—'),
    exclamations_per_100w: _per100(_countOccurrences(raw, '!'), wordCount),
  };
}

/**
 * The tolerance band over a set of exemplar metrics, widened by 20% on each side
 * (lo * 0.8, hi * 1.2; quotes are a ceiling, not a range).
 * @param {Array<object>} metricsList
 * @returns {{warm_per_100w:[number,number], colons_per_100w:[number,number], quotes_max:number,
 *   words_per_sentence:[number,number]}|null}
 */
function bandFrom(metricsList) {
  const list = Array.isArray(metricsList) ? metricsList.filter(Boolean) : [];
  if (!list.length) return null;

  const range = (key) => {
    const values = list.map((m) => Number(m[key]) || 0);
    const lo = Math.min(...values);
    const hi = Math.max(...values);
    return [_round(lo * 0.8), _round(hi * 1.2)];
  };

  return {
    warm_per_100w: range('warm_per_100w'),
    // +1.0 absolute slack: a 0-colon exemplar set must not forbid one colon in a 100-word note
    // (a legitimate single colon would otherwise be failed at slack 0).
    colons_per_100w: ((r) => [r[0], _round(r[1] + 1)])(range('colons_per_100w')),
    quotes_max: Math.max(...list.map((m) => Number(m.quotes) || 0)),
    words_per_sentence: range('words_per_sentence'),
    // The owner's own em-dash habit: a draft may use as many as the most dash-heavy exemplar.
    em_dashes_max: Math.max(...list.map((m) => Number(m.em_dashes) || 0)),
  };
}

/** The ascending values of one metric key; a missing/NaN value counts as 0 (same as `bandFrom`). */
function _ascending(list, key) {
  return list.map((metrics) => Number(metrics[key]) || 0).sort((a, b) => a - b);
}

/** Nearest rank at index floor(p * (n - 1)) -- the same rule writing-scorer.js's held-out p10 uses. */
function _percentile(sorted, p) {
  return sorted[Math.floor((sorted.length - 1) * p)];
}

/**
 * The learned bands:
 * the band over the OWNER'S OWN corpus -- p10/p90 per metric and a p90 ceiling for the two counts.
 *
 * It carries no 0.8/1.2 widening: `bandFrom`'s slack exists because 3-5 served exemplars are a thin
 * sample, while a corpus of >= 50 owner rows (memory/voice-band.js enforces the floor) already IS the
 * owner's norm. `anchors_per_100w` is the density counterpart of the retired `fact_budget.max_anchors`.
 *
 * @param {Array<object>} metricsList one entry per corpus row: `computeVoiceMetrics(text)` plus
 *   `anchors_per_100w`
 * @returns {{warm_per_100w:number[], colons_per_100w:number[], words_per_sentence:number[],
 *   anchors_per_100w:number[], quotes_max:number, em_dashes_max:number, source:'owner_corpus',
 *   rows:number}|null}
 */
function bandFromPercentiles(metricsList) {
  const list = Array.isArray(metricsList) ? metricsList.filter(Boolean) : [];
  if (!list.length) return null;

  const range = (key) => {
    const sorted = _ascending(list, key);
    return [_round(_percentile(sorted, 0.1)), _round(_percentile(sorted, 0.9))];
  };

  return {
    warm_per_100w: range('warm_per_100w'),
    colons_per_100w: range('colons_per_100w'),
    words_per_sentence: range('words_per_sentence'),
    anchors_per_100w: range('anchors_per_100w'),
    quotes_max: _round(_percentile(_ascending(list, 'quotes'), 0.9)),
    em_dashes_max: _round(_percentile(_ascending(list, 'em_dashes'), 0.9)),
    source: 'owner_corpus',
    rows: list.length,
  };
}

module.exports = {
  computeVoiceMetrics,
  bandFrom,
  bandFromPercentiles,
  WARM_WORDS,
  WARM_EMOJI,
  QUOTE_MIN_WORDS,
};
