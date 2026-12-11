'use strict';

// chrF (character n-gram F-score, beta=2), sentence level — parity with
// sacrebleu 2.6.0 `sentence_chrf` DEFAULTS: char_order=6, word_order=0, beta=2,
// eps_smoothing=False, lowercase=False. Score is in 0..100.
//
// Pure and dependency-free on purpose: `packages/agent/lib` may require only `packages/shared/`
// and `packages/agent/lib` (lint/dependency-rules.json `shared-memda` ladder) and this
// module requires nothing at all, so it stays usable from any layer.
//
// Method (mirrors sacrebleu/metrics/chrf.py; the fixture in
// packages/agent/tests/fixtures/chrf-sacrebleu.json is the contract and was generated
// with sacrebleu 2.6.0):
//   1. whitespace is removed from BOTH sides before character n-grams are
//      extracted (sacrebleu's `_remove_whitespace`; chrF never scores spaces);
//   2. for each order n in 1..char_order a side is "effective" only when it has
//      at least one n-gram; an order where either side is empty is skipped and
//      does NOT count toward the average (sacrebleu's `effective_order`);
//   3. precision = matches / hyp_ngrams, recall = matches / ref_ngrams;
//   4. per-order F_beta = (1 + beta^2) * P * R / (beta^2 * P + R); a
//      zero-match order contributes exactly 0 (sacrebleu carries a 1e-16
//      denominator epsilon, which is numerically identical here — the brief
//      asks for no eps smoothing);
//   5. the sentence score is 100 * (sum of per-order F_beta) / effective_order,
//      or 0 when no order was effective (empty hypothesis/reference).

const CHAR_ORDER = 6;
const BETA = 2;

/** Drop every whitespace character — chrF's character n-grams are whitespace-free. */
function stripWhitespace(text) {
  return String(text == null ? '' : text).replace(/\s+/g, '');
}

/** Count the n-grams of `text`: Map<gram, count>. */
function ngramCounts(text, n) {
  const counts = new Map();
  for (let i = 0; i + n <= text.length; i += 1) {
    const gram = text.slice(i, i + n);
    counts.set(gram, (counts.get(gram) || 0) + 1);
  }
  return counts;
}

function totalCount(counts) {
  let total = 0;
  for (const value of counts.values()) total += value;
  return total;
}

/** Clipped n-gram matches (sum of min counts), as sacrebleu's `_get_match_statistics`. */
function matchCount(a, b) {
  let matches = 0;
  for (const [gram, count] of a) {
    const other = b.get(gram);
    if (other) matches += Math.min(count, other);
  }
  return matches;
}

/**
 * Sentence chrF between one hypothesis and one reference, in 0..100.
 * @param {string} hypothesis
 * @param {string} reference
 * @param {{charOrder?: number, beta?: number}} [options]
 * @returns {number}
 */
function sentenceChrf(hypothesis, reference, options = {}) {
  const charOrder = Number.isInteger(options.charOrder) ? options.charOrder : CHAR_ORDER;
  const beta = Number.isFinite(options.beta) ? options.beta : BETA;
  const hyp = stripWhitespace(hypothesis);
  const ref = stripWhitespace(reference);
  const factor = beta * beta;

  let sum = 0;
  let effectiveOrders = 0;
  for (let n = 1; n <= charOrder; n += 1) {
    const hypCounts = ngramCounts(hyp, n);
    const refCounts = ngramCounts(ref, n);
    const hypTotal = totalCount(hypCounts);
    const refTotal = totalCount(refCounts);
    if (hypTotal === 0 || refTotal === 0) continue;
    effectiveOrders += 1;
    const matches = matchCount(hypCounts, refCounts);
    const precision = matches / hypTotal;
    const recall = matches / refTotal;
    const denominator = factor * precision + recall;
    if (denominator === 0) continue; // zero matches: contributes 0 (sacrebleu's eps denominator)
    sum += ((1 + factor) * precision * recall) / denominator;
  }

  if (effectiveOrders === 0) return 0;
  return 100 * (sum / effectiveOrders);
}

module.exports = { sentenceChrf, CHAR_ORDER, BETA };
