'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');

function withBrain(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-scorecard-batch-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  try {
    return fn();
  } finally {
    brain.closeDb(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedModel(id) {
  const providerId = id.split(':')[0];
  try { brain.upsertModelProvider({ id: providerId, name: providerId, type: 'openai' }); } catch {}
  brain.upsertModelRegistryEntry({
    id, providerId, modelId: id.split(':')[1] || id, displayName: id, capabilities: ['chat'],
  });
}

test('getModelScorecardsBatch matches per-model getModelScorecard', () => {
  withBrain(() => {
    const ids = ['openai-default:a', 'openai-default:b', 'anthropic-default:c'];
    ids.forEach(seedModel);
    seedModel('openai-default:no-evals'); // model with zero evaluations

    // Seed varied evaluations
    brain.insertModelEvaluation({ modelRegistryId: ids[0], taskType: 'chat', qualityScore: 0.8, latencyMs: 1000, costEstimate: 0.01, wasSelected: true });
    brain.insertModelEvaluation({ modelRegistryId: ids[0], taskType: 'chat', qualityScore: 0.4, latencyMs: 3000, costEstimate: 0.03, wasSelected: false });
    brain.insertModelEvaluation({ modelRegistryId: ids[1], taskType: 'coding', qualityScore: 0.9, latencyMs: 500, costEstimate: 0.05, wasSelected: true });
    brain.insertModelEvaluation({ modelRegistryId: ids[2], taskType: 'chat', qualityScore: 0.6, latencyMs: 1500, costEstimate: 0.02, wasSelected: true });

    const batch = brain.getModelScorecardsBatch(0); // 0 = all-time (no cutoff)
    for (const id of ids) {
      const single = brain.getModelScorecard(id, 0);
      const batched = batch.get(id);
      assert.ok(batched, `batch should contain ${id}`);
      assert.equal(batched.total_evals, single.total_evals, `${id} total_evals`);
      assert.equal(batched.wins, single.wins, `${id} wins`);
      // Floating aggregates: compare with tolerance
      assert.ok(Math.abs((batched.avg_quality || 0) - (single.avg_quality || 0)) < 1e-9, `${id} avg_quality`);
      assert.ok(Math.abs((batched.avg_latency_ms || 0) - (single.avg_latency_ms || 0)) < 1e-9, `${id} avg_latency_ms`);
      assert.ok(Math.abs((batched.total_cost || 0) - (single.total_cost || 0)) < 1e-9, `${id} total_cost`);
    }
  });
});

test('models with no evaluations are absent from the batch', () => {
  withBrain(() => {
    seedModel('openai-default:lonely');
    const batch = brain.getModelScorecardsBatch(0);
    assert.equal(batch.has('openai-default:lonely'), false, 'no-eval model should not be in the map');
  });
});

test('getModelScorecardsBatch honors the days cutoff', () => {
  withBrain(() => {
    seedModel('openai-default:timed');
    const oldId = brain.insertModelEvaluation({ modelRegistryId: 'openai-default:timed', taskType: 'chat', qualityScore: 0.2, wasSelected: false });
    brain.getDb().prepare('UPDATE model_evaluations SET created_at = ? WHERE id = ?').run('2020-01-02T00:00:00.000Z', oldId);
    brain.insertModelEvaluation({ modelRegistryId: 'openai-default:timed', taskType: 'chat', qualityScore: 0.8, wasSelected: true });

    const allTime = brain.getModelScorecardsBatch(0).get('openai-default:timed');
    assert.equal(allTime.total_evals, 2, 'all-time counts both');
    const recent = brain.getModelScorecardsBatch(7).get('openai-default:timed');
    assert.equal(recent.total_evals, 1, '7-day window excludes the 2020 eval');
  });
});
