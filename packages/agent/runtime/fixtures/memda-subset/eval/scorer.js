'use strict';

/**
 * Simplified scoring with 3 dimensions:
 *   correctness (weight 0.5), efficiency (weight 0.3), quality (weight 0.2)
 */

const DIMENSIONS = {
  correctness: { weight: 0.5, min: 0, max: 1 },
  efficiency:  { weight: 0.3, min: 0, max: 1 },
  quality:     { weight: 0.2, min: 0, max: 1 },
};

/**
 * Clamp a value between min and max.
 */
function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/**
 * Compute a weighted composite score from individual dimension scores.
 * @param {object} scores - { correctness, efficiency, quality } each 0-1
 * @returns {object} { correctness, efficiency, quality, composite }
 */
function score(scores) {
  const result = {};
  let composite = 0;

  for (const [dim, config] of Object.entries(DIMENSIONS)) {
    const raw = scores[dim] ?? 0;
    const clamped = clamp(raw, config.min, config.max);
    result[dim] = Math.round(clamped * 1000) / 1000;
    composite += clamped * config.weight;
  }

  result.composite = Math.round(composite * 1000) / 1000;
  return result;
}

/**
 * Score based on trait matching.
 * @param {string[]} expectedTraits - traits the benchmark expects
 * @param {string[]} foundTraits - traits detected in the response
 * @returns {object} dimension scores
 */
function scoreFromTraits(expectedTraits, foundTraits) {
  if (!expectedTraits || expectedTraits.length === 0) {
    return score({ correctness: 0, efficiency: 0, quality: 0 });
  }

  const expected = new Set(expectedTraits);
  const found = new Set(foundTraits);

  let matched = 0;
  for (const t of expected) {
    if (found.has(t)) matched++;
  }

  const ratio = matched / expected.size;

  // Bonus for no extra spurious traits
  const spurious = [...found].filter(t => !expected.has(t)).length;
  const efficiencyPenalty = Math.min(spurious * 0.1, 0.3);

  return score({
    correctness: ratio,
    efficiency: Math.max(0, ratio - efficiencyPenalty),
    quality: ratio >= 0.8 ? 1.0 : ratio,
  });
}

module.exports = { score, scoreFromTraits, DIMENSIONS, clamp };
