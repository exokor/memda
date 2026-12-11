'use strict';

// The pure text layer of
// the source-corpus read model: no I/O, no database, no clock. Every function here is deterministic,
// so scan.js can run it inside a worker thread and the same bytes produce the same passages.
//
// The constants are the values verbatim; the probe measured them against the real corpus.

const { UNDELIMITED_RE, tokenizeRun } = require('@memda/shared/owner-sinks');

const SHINGLE_N = 5;                 // same n as packages/shared/owner-sinks.js DEFAULT_SHINGLE_N
const PASSAGE_CHARS = 900;           // target passage size; probe value
const PASSAGE_HARD_MAX = 1440;       // 1.6 x PASSAGE_CHARS; a longer line is split every 900 chars
const AUTHORED_CONTAINMENT = 0.5;    // probe value; equals owner-sinks MATCH_JACCARD
const MIN_SHARED_TERMS = 2;
const PER_SENTENCE = 3;
const DEFAULT_BUDGET_CHARS = 60000;  // the probe used <= 59,258

// A file reader prints a line-number gutter ("  12→text" or "  12\ttext"); the gutter is transport
// noise, not source text, so every downstream step reads the unguttered line.
const GUTTER_RE = /^[ \t]*\d+[→\t]/;
// `\p{M}` keeps a combining mark with the character it follows: without it a Devanagari, Arabic or
// Vietnamese word is cut into one run per mark, and `terms()` loses the word entirely.
const TOKEN_RE = /[\p{L}\p{N}\p{M}]+(?:\.\d+)?/gu;
const THOUSANDS_RE = /(\d),(\d{3})/g;
// NFKC is only meaningful for text that holds a non-ASCII character; ASCII text skips both the test's
// result and the copy, so the common case stays on the path it was on before.
const NON_ASCII_RE = /[^\x00-\x7f]/;
// Used only when the engine carries no Intl.Segmenter: UAX #29's own sentence terminal property.
const SENTENCE_TERMINAL_SPLIT_RE = /(?<=\p{Sentence_Terminal})\s*/u;
// Every Unicode decimal digit (\p{Nd}) is one UTF-16 unit, and every Nd block is ten contiguous code
// points starting at its zero (UAX #44), so a digit's value is its offset inside its own block.
const DECIMAL_DIGIT_RE = /\p{Nd}/u;
const DIGIT_RUN_RE = /[\p{Nd}]+/gu;
const DIGIT_RUN_AT_RE = /[\p{Nd}]+/uy;
// The separators a writer may put between digit groups. A space-like separator joins the number
// only when the group it introduces has exactly three digits: "1 234" is one number,
// "1 2" is two.
// U+2019 right single quote, U+0020 space, U+00A0 no-break space, U+202F narrow no-break space,
// U+2009 thin space.
const SEPARATOR_CHARS = new Set([',', '.', "'", '\u2019', '\u0020', '\u00A0', '\u202F', '\u2009']);
const SPACE_SEPARATOR_CHARS = new Set(['\u0020', '\u00A0', '\u202F', '\u2009']);

/** Remove the `^\s*\d+[→\t]` gutter from the start of every line. */
function stripGutter(text) {
  return String(text == null ? '' : text)
    .split('\n')
    .map((line) => line.replace(GUTTER_RE, ''))
    .join('\n');
}

// The one text transform every token rule below starts from: NFKC (so a decomposed spelling and its
// composed form give the same tokens), every \p{Nd} digit mapped to ASCII (so a number is the same
// retrieval term whichever digit set it is written in, matching quantityForms), lower-case, then the
// `,` thousands separators dropped. ASCII-only text skips the NFKC and digit passes entirely, so it
// produces exactly what the original implementation produced.
function normalise(text) {
  const raw = String(text == null ? '' : text);
  const folded = NON_ASCII_RE.test(raw) ? mapDigitsToAscii(raw.normalize('NFKC')) : raw;
  return folded.toLowerCase().replace(THOUSANDS_RE, '$1$2');
}

/**
 * Lower-case; drop thousands separators; runs of Unicode letters/digits, decimals kept. A run in an
 * undelimited script (packages/shared/owner-sinks.js#UNDELIMITED_RE) is split into overlapping character
 * bigrams by the SAME rule the publish gate uses — one implementation, so the corpus vocabulary and
 * the shingle test can never drift. Text with none of those characters returns exactly what the old
 * implementation returned (one regex test, no allocation).
 */
function tokens(text) {
  const s = normalise(text);
  const matches = s.match(TOKEN_RE);
  if (!matches) return [];
  if (!UNDELIMITED_RE.test(s)) return matches;
  const out = [];
  for (const match of matches) for (const part of tokenizeRun(match)) out.push(part.token);
  return out;
}

/** The same tokens as `tokens`, each tagged with whether it came from an undelimited segment. */
function tokenParts(text) {
  const s = normalise(text);
  const matches = s.match(TOKEN_RE);
  if (!matches) return [];
  if (!UNDELIMITED_RE.test(s)) return matches.map((token) => ({ token, undelimited: false }));
  const out = [];
  for (const match of matches) for (const part of tokenizeRun(match)) out.push(part);
  return out;
}

/**
 * A token of 3+ chars (or 2+ leading digits); a non-numeric token longer than 6 chars is cut to its
 * first 6 — so the retrieval vocabulary is bounded and a long identifier cannot dominate a score.
 * A bigram from an undelimited segment is exempt from both: it is at most two code points by
 * construction, and cutting it would leave a fragment no passage could ever share.
 */
function terms(text) {
  const out = [];
  for (const part of tokenParts(text)) {
    if (part.undelimited) { out.push(part.token); continue; }
    const token = part.token;
    const longEnough = token.length >= 3 || /^\d{2}/.test(token);
    if (!longEnough) continue;
    out.push(/^\d/.test(token) || token.length <= 6 ? token : token.slice(0, 6));
  }
  return out;
}

const DIGIT_VALUES = new Map();

/** Is this single code unit a Unicode decimal digit (\p{Nd})? */
function isDecimalDigit(ch) {
  return ch !== undefined && DECIMAL_DIGIT_RE.test(ch);
}

/**
 * The ASCII value of one \p{Nd} character. UAX #44 orders every Nd block as ten contiguous code
 * points with the zero first, so the value is found by stepping back at most nine code points while
 * the previous one is still Nd. Cached per character.
 */
function asciiDigit(ch) {
  const cached = DIGIT_VALUES.get(ch);
  if (cached !== undefined) return cached;
  let zero = ch.codePointAt(0);
  for (let steps = 0; steps < 9 && isDecimalDigit(String.fromCodePoint(zero - 1)); steps += 1) zero -= 1;
  const value = ch.codePointAt(0) - zero;
  DIGIT_VALUES.set(ch, value);
  return value;
}

function digitsToAscii(run) {
  let out = '';
  for (const ch of run) out += String(asciiDigit(ch));
  return out;
}

/** Every \p{Nd} character in a text rewritten as its ASCII digit; text with none is returned as is. */
function mapDigitsToAscii(text) {
  if (!DECIMAL_DIGIT_RE.test(text)) return text;
  let out = '';
  for (const ch of text) out += isDecimalDigit(ch) ? String(asciiDigit(ch)) : ch;
  return out;
}

/** The ascii digit run starting exactly at `start`, or null — the group following a separator. */
function digitRunAt(text, start) {
  DIGIT_RUN_AT_RE.lastIndex = start;
  const match = DIGIT_RUN_AT_RE.exec(text);
  return match ? digitsToAscii(match[0]) : null;
}

/** All groups after the first are three digits, or the Indian 2,2,…,3 pattern. */
function isGroupedInteger(groups) {
  const rest = groups.slice(1);
  if (rest.length === 0) return false;
  if (rest.every((group) => group.length === 3)) return true;
  return rest.length >= 2
    && rest[rest.length - 1].length === 3
    && rest.slice(0, -1).every((group) => group.length === 2);
}

/** A one-digit integer is not quotable: a number is quotable from two digits up. */
function keepReading(reading) {
  return reading.length >= 2;
}

/** One group (itself), or a valid grouped integer: the integer part a decimal reading may carry. */
function isOneOrGroupedInteger(groups) {
  return groups.length === 1 || isGroupedInteger(groups);
}

/**
 * The value READINGS of one number literal, given its digit groups and the separators between them.
 * A literal can be read more than one way — the same characters are a grouped integer for one writer
 * and a decimal for another — so it carries every reading its own characters support, and two numbers
 * match when their readings intersect. Readings are canonical strings: ASCII digits, no grouping, no
 * trailing zeros in the fraction.
 *
 * - one group: that group;
 * - grouping reading: `isGroupedInteger(groups)` and every separator is the same character (or all
 *   are space-class) -> the groups joined;
 * - decimal reading: the last separator is `.` or `,`, it differs from every earlier separator (or is
 *   the only one), and the groups before it are one group or a valid grouped integer ->
 *   `<those groups joined>.<last group>`.
 *
 * A reading is dropped only when it is a single-digit integer. When neither reading is valid (an IPv4
 * address, a version number) each group is its own number, which is why this returns `string[][]`.
 * @returns {string[][]}
 */
function canonicalForms(groups, separators) {
  if (groups.length === 1) return keepReading(groups[0]) ? [[groups[0]]] : [];
  const readings = [];
  const add = (reading) => { if (!readings.includes(reading)) readings.push(reading); };
  const allSpace = separators.every((s) => SPACE_SEPARATOR_CHARS.has(s));
  const allSame = separators.every((s) => s === separators[0]);
  if (isGroupedInteger(groups) && (allSame || allSpace)) add(groups.join(''));
  const last = separators[separators.length - 1];
  if ((last === '.' || last === ',')
      && separators.slice(0, -1).every((s) => s !== last)
      && isOneOrGroupedInteger(groups.slice(0, -1))) {
    const integer = groups.slice(0, -1).join('');
    const fraction = groups[groups.length - 1].replace(/0+$/, '');
    add(fraction ? `${integer}.${fraction}` : integer);
  }
  const kept = readings.filter(keepReading);
  if (kept.length) return [kept];                      // ONE number with every reading it supports
  return groups.filter(keepReading).map((group) => [group]);   // no reading: each group is a number
}

/**
 * Every number in a text, as its SET of value readings (first-seen order). Digits of any script are
 * mapped to ASCII first, so an Arabic-Indic or Devanagari number is compared with a Latin one.
 * @returns {string[][]}
 */
function quantityForms(text) {
  const s = String(text == null ? '' : text);
  const out = [];
  DIGIT_RUN_RE.lastIndex = 0;
  let match;
  while ((match = DIGIT_RUN_RE.exec(s)) !== null) {
    const groups = [digitsToAscii(match[0])];
    const separators = [];
    let end = match.index + match[0].length;
    for (;;) {
      const separator = s[end];
      if (separator === undefined || !SEPARATOR_CHARS.has(separator)) break;
      const group = digitRunAt(s, end + 1);
      if (group === null) break;
      // A space-separated group joins the number only at exactly three digits, and only while every
      // group so far is three digits; anything else leaves the two runs as separate numbers.
      if (SPACE_SEPARATOR_CHARS.has(separator)
        && (group.length !== 3 || groups.slice(1).some((g) => g.length !== 3))) break;
      separators.push(separator);
      groups.push(group);
      end += 1 + group.length;
    }
    DIGIT_RUN_RE.lastIndex = end;
    for (const readings of canonicalForms(groups, separators)) out.push(readings);
  }
  return out;
}

/**
 * The de-duplicated canonical forms of every number in a text, first-seen order. For text that spells
 * numbers as plain ASCII integers (with optional `,` grouping) this is what the previous
 * implementation returned: `'1,234 apples, 7 pears, 58%'` -> `['1234', '58']`.
 */
function quantities(text) {
  const out = [];
  const seen = new Set();
  for (const forms of quantityForms(text)) {
    for (const form of forms) {
      if (seen.has(form)) continue;
      seen.add(form);
      out.push(form);
    }
  }
  return out;
}

/** FNV-1a 32-bit over one string, UTF-16 code unit by code unit. */
function fnv1a32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** FNV-1a 32-bit hashes of every SHINGLE_N-token window of stripGutter(text), joined by one space. */
function shingleHashes(text) {
  const toks = tokens(stripGutter(text));
  const out = [];
  for (let i = 0; i + SHINGLE_N <= toks.length; i += 1) {
    out.push(fnv1a32(toks.slice(i, i + SHINGLE_N).join(' ')));
  }
  return out;
}

/** A line longer than PASSAGE_HARD_MAX is cut into PASSAGE_CHARS pieces before accumulation. */
function splitLongLine(line) {
  const pieces = [];
  let rest = line;
  while (rest.length > PASSAGE_HARD_MAX) {
    pieces.push(rest.slice(0, PASSAGE_CHARS));
    rest = rest.slice(PASSAGE_CHARS);
  }
  pieces.push(rest);
  return pieces;
}

/**
 * Split on newlines; accumulate lines to >= PASSAGE_CHARS; never exceed PASSAGE_HARD_MAX. A passage
 * that would pass the hard max is closed first, so a line boundary is never crossed mid-passage
 * unless the single line itself is longer than the hard max (then it is pre-split into 900-char
 * pieces).
 */
function passagesOf(text) {
  const lines = stripGutter(text).split('\n');
  const passages = [];
  let current = [];
  let length = 0;
  const close = () => {
    if (current.length === 0) return;
    passages.push(current.join('\n'));
    current = [];
    length = 0;
  };
  for (const rawLine of lines) {
    for (const piece of splitLongLine(rawLine)) {
      if (length > 0 && length + piece.length > PASSAGE_HARD_MAX) close();
      current.push(piece);
      length += piece.length + 1; // + 1 for the joining newline
      if (length >= PASSAGE_CHARS) close();
    }
  }
  close();
  return passages;
}

// Built once, lazily, for the same reason as the word segmenter in packages/shared/owner-sinks.js: the
// constructor is the costly part and this runs on every retrieval. Locale `undefined` = the
// environment default, so no language is named or chosen here.
let sentenceSegmenter;
let sentenceSegmenterProbed = false;
function sentenceSegmenterInstance() {
  if (!sentenceSegmenterProbed) {
    sentenceSegmenterProbed = true;
    sentenceSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'sentence' })
      : null;
  }
  return sentenceSegmenter;
}

/** One line -> its sentences, by UAX #29 (or the sentence-terminal property when there is no segmenter). */
function splitSentences(line) {
  const segmenter = sentenceSegmenterInstance();
  if (!segmenter) return line.split(SENTENCE_TERMINAL_SPLIT_RE);
  const parts = [];
  for (const part of segmenter.segment(line)) parts.push(part.segment);
  return parts;
}

/**
 * Split a draft on newlines, then each line into sentences by UAX #29 — which knows the terminators
 * of every script the sentence-terminal property covers, unlike a fixed `.!?。！？` list. A part is kept
 * when it yields at least MIN_SHARED_TERMS retrieval terms: a one-term fragment can never share two
 * terms with a passage, so it could retrieve nothing anyway, and a character-count floor would drop
 * whole sentences of a script that says a lot in a few characters.
 */
function sentencesOf(draft) {
  const out = [];
  for (const line of String(draft == null ? '' : draft).split('\n')) {
    for (const raw of splitSentences(line)) {
      const part = raw.trim();
      if (!part || terms(part).length < MIN_SHARED_TERMS) continue;
      out.push(part);
    }
  }
  return out;
}

module.exports = {
  SHINGLE_N,
  PASSAGE_CHARS,
  PASSAGE_HARD_MAX,
  AUTHORED_CONTAINMENT,
  MIN_SHARED_TERMS,
  PER_SENTENCE,
  DEFAULT_BUDGET_CHARS,
  stripGutter,
  tokens,
  tokenParts,
  terms,
  quantities,
  quantityForms,
  fnv1a32,
  shingleHashes,
  passagesOf,
  sentencesOf,
};
