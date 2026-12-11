'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  computeQualityScore,
  computeWeightedEvaluatorAvg,
  checkPromotionDemotion,
} = require('../evaluation/scorecard.js');

describe('computeQualityScore', () => {
  it('returns 0.7 baseline when no signals', () => {
    assert.strictEqual(computeQualityScore({}), 0.7);
  });

  it('computes from evaluator scores (high)', () => {
    const score = computeQualityScore({
      evaluatorScores: { correctness: 5, completeness: 4, relevance: 5, clarity: 4 },
    });
    assert.strictEqual(score, 0.91);
  });

  it('computes from evaluator scores (low)', () => {
    const score = computeQualityScore({
      evaluatorScores: { correctness: 2, completeness: 2, relevance: 2, clarity: 2 },
    });
    assert.strictEqual(score, 0.4);
  });

  it('adds 0.05 for selfCritique no-issues', () => {
    assert.strictEqual(computeQualityScore({ selfCritique: 'no-issues' }), 0.75);
  });

  it('subtracts 0.1 for selfCritique refined', () => {
    assert.strictEqual(computeQualityScore({ selfCritique: 'refined' }), 0.6);
  });

  it('adds 0.1 for positive user feedback', () => {
    assert.strictEqual(computeQualityScore({ userFeedback: 'positive' }), 0.8);
  });

  it('subtracts 0.2 for negative user feedback', () => {
    assert.strictEqual(computeQualityScore({ userFeedback: 'negative' }), 0.5);
  });

  it('combines selfCritique no-issues + positive feedback', () => {
    assert.strictEqual(
      computeQualityScore({ selfCritique: 'no-issues', userFeedback: 'positive' }),
      0.85
    );
  });

  it('clamps to 1.0 when all signals are maxed', () => {
    const score = computeQualityScore({
      evaluatorScores: { correctness: 5, completeness: 5, relevance: 5, clarity: 5 },
      selfCritique: 'no-issues',
      userFeedback: 'positive',
    });
    assert.strictEqual(score, 1.0);
  });
});

describe('computeWeightedEvaluatorAvg', () => {
  it('returns weighted average', () => {
    const avg = computeWeightedEvaluatorAvg({
      correctness: 5, completeness: 4, relevance: 5, clarity: 4,
    });
    assert.strictEqual(avg, 4.55);
  });
});

describe('checkPromotionDemotion', () => {
  it('returns promote when score >= 0.8 and evals >= 50', () => {
    assert.strictEqual(checkPromotionDemotion(0.85, 60), 'promote');
  });

  it('returns stable when score >= 0.8 but evals < 50', () => {
    assert.strictEqual(checkPromotionDemotion(0.85, 40), 'stable');
  });

  it('returns demote when score < 0.5 and evals >= 30', () => {
    assert.strictEqual(checkPromotionDemotion(0.4, 35), 'demote');
  });

  it('returns stable when score < 0.5 but evals < 30', () => {
    assert.strictEqual(checkPromotionDemotion(0.4, 20), 'stable');
  });

  it('returns warning when score in [0.5, 0.65) and evals >= 30', () => {
    assert.strictEqual(checkPromotionDemotion(0.55, 40), 'warning');
  });

  it('returns stable when score is good but below promotion threshold', () => {
    assert.strictEqual(checkPromotionDemotion(0.7, 100), 'stable');
  });
});
