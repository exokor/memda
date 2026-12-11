'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeScore, selectBestModels, getWeights, TASK_WEIGHTS, defaultStatsFromRegistry } = require('../../evaluation/scorecard.js');

// -- Mock brain --
const mockBrain = {
  getModelScorecard: (id, _days) => {
    const data = {
      'model-a': { total_evals: 100, avg_quality: 0.9, avg_latency_ms: 1200, total_cost: 5.0, wins: 80 },
      'model-b': { total_evals: 50, avg_quality: 0.7, avg_latency_ms: 800, total_cost: 2.0, wins: 30 },
      'model-c': { total_evals: 80, avg_quality: 0.5, avg_latency_ms: 500, total_cost: 0.5, wins: 20 },
    };
    return data[id] || { total_evals: 0, avg_quality: null, avg_latency_ms: null, total_cost: null, wins: null };
  },
};

describe('getWeights', () => {
  it('returns correct weights for each known task type', () => {
    for (const [taskType, expected] of Object.entries(TASK_WEIGHTS)) {
      if (taskType === 'default') continue;
      const weights = getWeights(taskType);
      assert.deepStrictEqual(weights, expected, `Mismatch for task type: ${taskType}`);
    }
  });

  it('returns default weights for unknown task type', () => {
    const weights = getWeights('unknown-task');
    assert.deepStrictEqual(weights, TASK_WEIGHTS.default);
  });

  it('weights always sum to 1.0', () => {
    for (const [taskType, w] of Object.entries(TASK_WEIGHTS)) {
      const sum = w.quality + w.cost + w.speed;
      assert.ok(Math.abs(sum - 1.0) < 0.001, `Weights for ${taskType} sum to ${sum}`);
    }
  });
});

describe('computeScore', () => {
  it('returns high score for good stats', () => {
    const stats = { total_evals: 100, avg_quality: 0.95, avg_latency_ms: 500, total_cost: 0.5, wins: 90 };
    const result = computeScore(stats, 'coding');
    assert.ok(result.compositeScore > 0.7, `Expected high score, got ${result.compositeScore}`);
    assert.ok(result.breakdown.quality > 0.9);
    assert.ok(result.breakdown.speed > 0.5);
  });

  it('returns low score for poor stats', () => {
    const stats = { total_evals: 10, avg_quality: 0.2, avg_latency_ms: 25000, total_cost: 0.8, wins: 1 };
    const result = computeScore(stats, 'coding');
    assert.ok(result.compositeScore < 0.4, `Expected low score, got ${result.compositeScore}`);
    assert.ok(result.breakdown.quality < 0.3);
  });

  it('handles null stats gracefully (defaults)', () => {
    const stats = { total_evals: 0, avg_quality: null, avg_latency_ms: null, total_cost: null, wins: null };
    const result = computeScore(stats, 'chat');
    assert.ok(typeof result.compositeScore === 'number');
    assert.ok(result.compositeScore >= 0 && result.compositeScore <= 1);
  });

  it('uses task-specific weights', () => {
    const stats = { total_evals: 50, avg_quality: 0.8, avg_latency_ms: 2000, total_cost: 1.0, wins: 40 };
    const chatResult = computeScore(stats, 'chat');
    const codingResult = computeScore(stats, 'coding');
    // Coding weights quality more (0.6 vs 0.3), chat weights speed more (0.5 vs 0.3)
    // With high quality and moderate speed, coding should score differently
    assert.notEqual(chatResult.compositeScore, codingResult.compositeScore);
  });

  it('without shadowStats behaves as before', () => {
    const stats = { total_evals: 100, avg_quality: 0.8, avg_latency_ms: 1000, total_cost: 1.0, wins: 70 };
    const withoutShadow = computeScore(stats, 'coding');
    const withNull = computeScore(stats, 'coding', {}, null);
    assert.deepStrictEqual(withoutShadow, withNull);
  });

  it('blends quality score when shadowStats provided', () => {
    const stats = { total_evals: 100, avg_quality: 0.6, avg_latency_ms: 1000, total_cost: 1.0, wins: 50 };
    const shadowStats = { total_evals: 50, avg_score: 0.9 };
    const withShadow = computeScore(stats, 'coding', {}, shadowStats);
    const withoutShadow = computeScore(stats, 'coding');
    // Shadow has higher quality (0.9 vs 0.6), so blended quality should be higher
    assert.ok(withShadow.breakdown.quality > withoutShadow.breakdown.quality,
      `Expected blended quality ${withShadow.breakdown.quality} > base ${withoutShadow.breakdown.quality}`);
  });

  it('shadow blending weight increases with more evals', () => {
    const stats = { total_evals: 100, avg_quality: 0.5, avg_latency_ms: 1000, total_cost: 1.0, wins: 40 };
    const fewEvals = computeScore(stats, 'coding', {}, { total_evals: 20, avg_score: 0.9 });
    const manyEvals = computeScore(stats, 'coding', {}, { total_evals: 80, avg_score: 0.9 });
    // More shadow evals means more weight on shadow quality (0.9), so higher blended quality
    assert.ok(manyEvals.breakdown.quality > fewEvals.breakdown.quality,
      `Expected more evals quality ${manyEvals.breakdown.quality} > fewer evals ${fewEvals.breakdown.quality}`);
  });

  it('ignores shadowStats with fewer than 10 evals', () => {
    const stats = { total_evals: 100, avg_quality: 0.6, avg_latency_ms: 1000, total_cost: 1.0, wins: 50 };
    const withShadow = computeScore(stats, 'coding', {}, { total_evals: 5, avg_score: 0.95 });
    const withoutShadow = computeScore(stats, 'coding');
    assert.deepStrictEqual(withShadow, withoutShadow);
  });
});

describe('selectBestModels', () => {
  const candidates = [
    { registryId: 'model-a', display_name: 'Model A', speed_tier: 4, cost_per_1m_input: 15.0 },
    { registryId: 'model-b', display_name: 'Model B', speed_tier: 2, cost_per_1m_input: 3.0 },
    { registryId: 'model-c', display_name: 'Model C', speed_tier: 1, cost_per_1m_input: 0.5 },
  ];

  it('picks highest-scored model for coding (quality-heavy)', () => {
    // Use a custom brain where quality differences dominate
    const codingBrain = {
      getModelScorecard: (id) => {
        const data = {
          'model-a': { total_evals: 100, avg_quality: 0.95, avg_latency_ms: 1000, total_cost: 3.0, wins: 90 },
          'model-b': { total_evals: 50, avg_quality: 0.5, avg_latency_ms: 900, total_cost: 2.5, wins: 20 },
          'model-c': { total_evals: 80, avg_quality: 0.3, avg_latency_ms: 800, total_cost: 2.0, wins: 10 },
        };
        return data[id] || { total_evals: 0, avg_quality: null, avg_latency_ms: null, total_cost: null, wins: null };
      },
    };
    const result = selectBestModels('coding', candidates, codingBrain, 1);
    assert.equal(result.length, 1);
    // model-a has highest quality (0.95) and coding weights quality at 0.6
    assert.equal(result[0].registryId, 'model-a');
    assert.ok(result[0].compositeScore > 0);
    assert.ok(result[0].hasEvalData);
  });

  it('returns requested count of models', () => {
    const result = selectBestModels('chat', candidates, mockBrain, 2);
    assert.equal(result.length, 2);
    // Sorted by score descending
    assert.ok(result[0].compositeScore >= result[1].compositeScore);
  });

  it('returns all candidates when count exceeds available', () => {
    const result = selectBestModels('chat', candidates, mockBrain, 10);
    assert.equal(result.length, 3);
  });

  it('falls back to registry metadata when no evaluation data', () => {
    const noDataCandidates = [
      { registryId: 'model-x', display_name: 'Model X', speed_tier: 1, cost_per_1m_input: 1.0 },
      { registryId: 'model-y', display_name: 'Model Y', speed_tier: 5, cost_per_1m_input: 20.0 },
    ];
    const result = selectBestModels('chat', noDataCandidates, mockBrain, 2);
    assert.equal(result.length, 2);
    // Both should have scores derived from registry metadata
    assert.ok(!result[0].hasEvalData);
    assert.ok(!result[1].hasEvalData);
    assert.ok(result[0].compositeScore > 0);
    assert.ok(result[1].compositeScore > 0);
  });

  it('NULL registry cost skips the cost term entirely (cost_unknown marker), 0 registry cost is free — the old `|| 3.0` conflated both', () => {
    const nullCost = defaultStatsFromRegistry({ speed_tier: 3, cost_per_1m_input: null });
    const zeroCost = defaultStatsFromRegistry({ speed_tier: 3, cost_per_1m_input: 0 });
    assert.equal(nullCost._estimated_cost_per_call, null, 'unknown cost must not read as $3/1M');
    assert.equal(zeroCost._estimated_cost_per_call, 0, 'a genuinely free model must not read as $3/1M either');

    const nullResult = selectBestModels('chat', [{ registryId: 'unknown-cost', cost_per_1m_input: null }], mockBrain, 1)[0];
    const zeroResult = selectBestModels('chat', [{ registryId: 'free-cost', cost_per_1m_input: 0 }], mockBrain, 1)[0];
    // The free model's cost breakdown is the best possible (1) and carries
    // no cost_unknown marker; the unknown-cost model's cost term is skipped
    // entirely (breakdown.cost === null) and the score is computed from the
    // remaining terms only, with a cost_unknown: true marker on the row.
    assert.equal(zeroResult.breakdown.cost, 1);
    assert.equal(zeroResult.cost_unknown, undefined, 'a priced (even free) model must not carry cost_unknown');
    assert.equal(nullResult.breakdown.cost, null, 'unknown cost must skip the cost term, not read as a neutral number');
    assert.equal(nullResult.cost_unknown, true);
    assert.ok(typeof nullResult.compositeScore === 'number' && nullResult.compositeScore >= 0 && nullResult.compositeScore <= 1,
      'compositeScore must still be computed from the remaining (quality/speed) terms');
  });

  it('computeScore skips the cost term and marks cost_unknown when total_cost is null even with eval data', () => {
    const { computeScore } = require('../../evaluation/scorecard.js');
    const stats = { total_evals: 40, avg_quality: 0.8, avg_latency_ms: 500, total_cost: null, wins: 30 };
    const result = computeScore(stats, 'coding');
    assert.equal(result.breakdown.cost, null);
    assert.equal(result.costUnknown, true);
    // compositeScore must be renormalized over quality+speed only (never NaN/undefined).
    assert.ok(Number.isFinite(result.compositeScore));
  });

  it('cost-sensitive task type ranks cheaper models higher', () => {
    // extraction: quality=0.4, cost=0.4, speed=0.2
    const result = selectBestModels('extraction', candidates, mockBrain, 3);
    // model-c is cheapest (total_cost=0.5 over 80 evals) with decent speed
    // model-a is expensive (total_cost=5.0 over 100 evals)
    // With cost weighted at 0.4, model-c should rank well
    const modelCRank = result.findIndex(r => r.registryId === 'model-c');
    const modelARank = result.findIndex(r => r.registryId === 'model-a');
    assert.ok(modelCRank < modelARank,
      `Expected model-c (cheap) to rank above model-a (expensive) for extraction task. ` +
      `model-c at ${modelCRank}, model-a at ${modelARank}`);
  });

  it('handles empty candidates', () => {
    const result = selectBestModels('chat', [], mockBrain, 1);
    assert.deepStrictEqual(result, []);
  });

  it('includes breakdown in results', () => {
    const result = selectBestModels('coding', candidates, mockBrain, 1);
    assert.ok(result[0].breakdown);
    assert.ok(typeof result[0].breakdown.quality === 'number');
    assert.ok(typeof result[0].breakdown.cost === 'number');
    assert.ok(typeof result[0].breakdown.speed === 'number');
  });
});
