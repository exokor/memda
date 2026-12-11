'use strict';

// The
// PURE measures the writing-rules job describes a surface with.
//
// What separates one surface from another is FORM, and form over whole messages is
// countable. Seven of the nine measures are the ones `computeVoiceMetrics` already defines (its
// `warm_per_100w` is deliberately excluded — a hand-written warm-word list may not decide a verdict;
// the two the message needs and the sentence cannot see are `blocks` (runs of non-blank
// lines) and `bullet_lines`.
//
// There is NO hand-written style vocabulary here: every number is a count over the caller's own text.
//
// This module is a leaf of the `packages/agent/lib` layer (lint/dependency-rules.json ladder: `packages/agent/lib`
// may reach only `shared` and `packages/agent/lib`), so it imports the one sibling metrics module and nothing
// else. No fs, no db, no clock, no randomness.

const { computeVoiceMetrics } = require('./writing-metrics');

// The nine measures, in the order the job's table and prompt present them.
const WRITING_MEASURES = Object.freeze([
  'words', 'sentences', 'words_per_sentence', 'exclamations_per_100w',
  'colons_per_100w', 'em_dashes', 'quotes',
  'blocks',
  'bullet_lines',
]);

// The bullet markers. A line is a bullet line when its first non-whitespace character is `-`,
// `*` or a bullet dot (`•`/`·`/`◦`), or when it opens with a digit run followed by `.` or `)`.
const BULLET_LINE_RE = /^\s*(?:[-*•·◦]|\d+[.)])/;
const RATE_DECIMALS = 2;

/** A run of non-blank lines is one block; blank lines separate them. */
function _countBlocks(raw) {
  let blocks = 0;
  let inBlock = false;
  for (const line of raw.split('\n')) {
    const blank = line.trim().length === 0;
    if (blank) {
      inBlock = false;
    } else if (!inBlock) {
      blocks += 1;
      inBlock = true;
    }
  }
  return blocks;
}

/** The lines whose first non-whitespace run is a bullet marker. */
function _countBulletLines(raw) {
  let count = 0;
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue;
    if (BULLET_LINE_RE.test(line)) count += 1;
  }
  return count;
}

/**
 * All nine measures of one text.
 * @param {*} text
 * @returns {{words:number, sentences:number, words_per_sentence:number, exclamations_per_100w:number,
 *   colons_per_100w:number, em_dashes:number, quotes:number, blocks:number, bullet_lines:number}}
 */
function computeWritingMeasures(text) {
  const raw = text === null || text === undefined ? '' : String(text);
  const voice = computeVoiceMetrics(raw);
  return {
    words: voice.words,
    sentences: voice.sentences,
    words_per_sentence: voice.words_per_sentence,
    exclamations_per_100w: voice.exclamations_per_100w,
    colons_per_100w: voice.colons_per_100w,
    em_dashes: voice.em_dashes,
    quotes: voice.quotes,
    blocks: _countBlocks(raw),
    bullet_lines: _countBulletLines(raw),
  };
}

function _round(value) {
  const factor = 10 ** RATE_DECIMALS;
  return Math.round(value * factor) / factor;
}

/** Nearest rank at index floor(p * (n - 1)) -- the same rule as voice-band.js's bandFromPercentiles. */
function _percentile(sorted, p) {
  return sorted[Math.floor((sorted.length - 1) * p)];
}

/**
 * The p10/p50/p90 table over a surface's own texts: one row per measure, in
 * {@link WRITING_MEASURES} order. An empty corpus has no table ([]).
 *
 * @param {string[]} texts
 * @returns {Array<{name:string, p10:number, p50:number, p90:number}>}
 */
function measureTable(texts) {
  const list = Array.isArray(texts) ? texts : [];
  if (!list.length) return [];
  const measured = list.map((text) => computeWritingMeasures(text));
  return WRITING_MEASURES.map((name) => {
    const sorted = measured.map((row) => Number(row[name]) || 0).sort((a, b) => a - b);
    return {
      name,
      p10: _round(_percentile(sorted, 0.1)),
      p50: _round(_percentile(sorted, 0.5)),
      p90: _round(_percentile(sorted, 0.9)),
    };
  });
}

module.exports = {
  WRITING_MEASURES,
  computeWritingMeasures,
  measureTable,
};
