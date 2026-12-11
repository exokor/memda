'use strict';

const { describe, it } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {
  updateModelPreferences,
  getPerformanceSummary,
  MIN_EVALS_AUTO,
  MIN_EVALS_RECOMMEND,
} = require('../../evaluation/learner.js');

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function makeMockBrain({
  models = [],
  scorecards = {},      // { `${modelId}:${taskType}:${days}` => stats }
  defaults = {},        // { taskType => { model_registry_id, strategy, quorum_size } }
  appliedDefaults = [], // collects setModelDefault calls
} = {}) {
  return {
    listAllModels: () => models,
    listModelProviders: () => [...new Set(models.map((m) => m.provider_id))].map((id) => ({ id, enabled: 1 })),
    getModelDefault: (taskType) => defaults[taskType] || null,
    setModelDefault: (taskType, modelRegistryId, strategy, quorumSize) => {
      appliedDefaults.push({ taskType, modelRegistryId, strategy, quorumSize });
      defaults[taskType] = { model_registry_id: modelRegistryId, strategy, quorum_size: quorumSize };
    },
    getModelScorecard: (modelId, days) => {
      // Fallback: return aggregate across task types (not used when getModelScorecardForTask exists)
      return scorecards[`${modelId}:*:${days}`] || { total_evals: 0, avg_quality: null, avg_latency_ms: null, total_cost: null, wins: 0 };
    },
    getModelScorecardForTask: (modelId, taskType, days) => {
      return scorecards[`${modelId}:${taskType}:${days}`] || { total_evals: 0, avg_quality: null, avg_latency_ms: null, total_cost: null, wins: 0 };
    },
  };
}

// The learner's candidates are the registry rows of LISTED providers; these tests list all three.
const listed = (...providerIds) => () => providerIds.map((provider_id) => ({ provider_id }));
const ALL_LISTED = listed('p-a', 'p-b', 'p-c');

const MODEL_A = { id: 'model-a', provider_id: 'p-a', display_name: 'Model A', model_id: 'a:haiku', speed_tier: 1, cost_per_1m_input: 0.25 };
const MODEL_B = { id: 'model-b', provider_id: 'p-b', display_name: 'Model B', model_id: 'l:llama', speed_tier: 2, cost_per_1m_input: 0.0 };
const MODEL_C = { id: 'model-c', provider_id: 'p-c', display_name: 'Model C', model_id: 'o:gpt4o', speed_tier: 3, cost_per_1m_input: 5.0 };

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('updateModelPreferences', () => {

  it('auto-updates when clear winner exists', async () => {
    const appliedDefaults = [];
    const brain = makeMockBrain({
      models: [MODEL_A, MODEL_B],
      defaults: {
        chat: { model_registry_id: 'model-a', strategy: 'single', quorum_size: 1 },
      },
      scorecards: {
        // Model A: decent but not great for chat
        'model-a:chat:30': { total_evals: 50, avg_quality: 0.6, avg_latency_ms: 3000, total_cost: 2.0, wins: 20 },
        'model-a:chat:7':  { total_evals: 15, avg_quality: 0.6, avg_latency_ms: 3000, total_cost: 0.5, wins: 5 },
        // Model B: clearly better for chat (faster, similar quality, cheaper)
        'model-b:chat:30': { total_evals: 40, avg_quality: 0.7, avg_latency_ms: 800, total_cost: 0.0, wins: 30 },
        'model-b:chat:7':  { total_evals: 12, avg_quality: 0.7, avg_latency_ms: 800, total_cost: 0.0, wins: 10 },
      },
      appliedDefaults,
    });

    const result = await updateModelPreferences({ brain, getFallbackRoutes: ALL_LISTED });

    assert.ok(result.updates.length > 0, 'Should have at least one update');
    const chatUpdate = result.updates.find(u => u.taskType === 'chat');
    assert.ok(chatUpdate, 'Should have chat update');
    assert.equal(chatUpdate.oldModel, 'model-a');
    assert.equal(chatUpdate.newModel, 'model-b');
    assert.equal(chatUpdate.autoApplied, true);

    // Verify setModelDefault was called
    assert.ok(appliedDefaults.some(d => d.taskType === 'chat' && d.modelRegistryId === 'model-b'));
  });

  it('creates recommendation when borderline improvement', async () => {
    const brain = makeMockBrain({
      models: [MODEL_A, MODEL_B],
      defaults: {
        coding: { model_registry_id: 'model-a', strategy: 'single', quorum_size: 1 },
      },
      scorecards: {
        // Model A: good for coding
        'model-a:coding:30': { total_evals: 50, avg_quality: 0.85, avg_latency_ms: 2000, total_cost: 3.0, wins: 40 },
        'model-a:coding:7':  { total_evals: 15, avg_quality: 0.85, avg_latency_ms: 2000, total_cost: 1.0, wins: 12 },
        // Model B: only slightly better (< 10% improvement)
        'model-b:coding:30': { total_evals: 45, avg_quality: 0.88, avg_latency_ms: 1900, total_cost: 2.8, wins: 38 },
        'model-b:coding:7':  { total_evals: 13, avg_quality: 0.88, avg_latency_ms: 1900, total_cost: 0.9, wins: 11 },
      },
    });

    const result = await updateModelPreferences({ brain, getFallbackRoutes: ALL_LISTED });

    // Should not auto-update (improvement < 10%)
    const codingUpdate = result.updates.find(u => u.taskType === 'coding');
    assert.ok(!codingUpdate, 'Should NOT auto-update for borderline improvement');

    // Should have a recommendation
    const codingRec = result.recommendations.find(r => r.taskType === 'coding');
    assert.ok(codingRec, 'Should have recommendation for coding');
    assert.equal(codingRec.currentModel, 'model-a');
    assert.equal(codingRec.suggestedModel, 'model-b');
  });

  it('does not auto-update with insufficient evaluations', async () => {
    const appliedDefaults = [];
    const brain = makeMockBrain({
      models: [MODEL_A, MODEL_B],
      defaults: {
        chat: { model_registry_id: 'model-a', strategy: 'single', quorum_size: 1 },
      },
      scorecards: {
        // Model A: limited data
        'model-a:chat:30': { total_evals: 10, avg_quality: 0.5, avg_latency_ms: 3000, total_cost: 1.0, wins: 3 },
        'model-a:chat:7':  { total_evals: 3, avg_quality: 0.5, avg_latency_ms: 3000, total_cost: 0.3, wins: 1 },
        // Model B: much better but only 8 evaluations (below MIN_EVALS_AUTO=20)
        'model-b:chat:30': { total_evals: 8, avg_quality: 0.9, avg_latency_ms: 500, total_cost: 0.1, wins: 7 },
        'model-b:chat:7':  { total_evals: 3, avg_quality: 0.9, avg_latency_ms: 500, total_cost: 0.05, wins: 3 },
      },
      appliedDefaults,
    });

    const result = await updateModelPreferences({ brain, getFallbackRoutes: ALL_LISTED });

    // Should NOT auto-update
    const chatUpdate = result.updates.find(u => u.taskType === 'chat');
    assert.ok(!chatUpdate, 'Should NOT auto-update with insufficient evals');

    // Should have a recommendation (>= MIN_EVALS_RECOMMEND=5)
    const chatRec = result.recommendations.find(r => r.taskType === 'chat');
    assert.ok(chatRec, 'Should recommend even with limited data');
    assert.ok(chatRec.reason.includes('Needs more data'), `Reason should mention data: ${chatRec.reason}`);

    // setModelDefault should NOT have been called
    assert.equal(appliedDefaults.length, 0);
  });

  it('does not change when current model is already best', async () => {
    const appliedDefaults = [];
    const brain = makeMockBrain({
      models: [MODEL_A, MODEL_B],
      defaults: {
        chat: { model_registry_id: 'model-a', strategy: 'single', quorum_size: 1 },
      },
      scorecards: {
        // Model A: best for chat
        'model-a:chat:30': { total_evals: 100, avg_quality: 0.9, avg_latency_ms: 500, total_cost: 1.0, wins: 90 },
        'model-a:chat:7':  { total_evals: 30, avg_quality: 0.9, avg_latency_ms: 500, total_cost: 0.3, wins: 25 },
        // Model B: worse
        'model-b:chat:30': { total_evals: 50, avg_quality: 0.6, avg_latency_ms: 3000, total_cost: 2.0, wins: 10 },
        'model-b:chat:7':  { total_evals: 15, avg_quality: 0.6, avg_latency_ms: 3000, total_cost: 0.5, wins: 3 },
      },
      appliedDefaults,
    });

    const result = await updateModelPreferences({ brain, getFallbackRoutes: ALL_LISTED });

    assert.equal(result.updates.length, 0, 'No updates when current is best');
    // No recommendations for chat either (current model is already best)
    const chatRec = result.recommendations.find(r => r.taskType === 'chat');
    assert.ok(!chatRec, 'No recommendation when current is already best');
    assert.equal(appliedDefaults.length, 0);
  });

  it('handles empty evaluation data gracefully', async () => {
    const brain = makeMockBrain({
      models: [MODEL_A, MODEL_B],
      defaults: {},
      scorecards: {},  // No evaluation data at all
    });

    const result = await updateModelPreferences({ brain, getFallbackRoutes: ALL_LISTED });

    assert.deepStrictEqual(result.updates, []);
    assert.deepStrictEqual(result.recommendations, []);
  });

  it('handles no brain gracefully', async () => {
    const result = await updateModelPreferences({});
    assert.deepStrictEqual(result.updates, []);
    assert.deepStrictEqual(result.recommendations, []);
  });

  it('handles no models gracefully', async () => {
    const brain = makeMockBrain({ models: [] });
    const result = await updateModelPreferences({ brain, getFallbackRoutes: ALL_LISTED });
    assert.deepStrictEqual(result.updates, []);
    assert.deepStrictEqual(result.recommendations, []);
  });
});

describe('getPerformanceSummary', () => {

  it('returns per-task-type data', () => {
    const brain = makeMockBrain({
      models: [MODEL_A, MODEL_B],
      defaults: {
        chat: { model_registry_id: 'model-a', strategy: 'single', quorum_size: 1 },
      },
      scorecards: {
        'model-a:chat:30': { total_evals: 100, avg_quality: 0.9, avg_latency_ms: 500, total_cost: 1.0, wins: 90 },
        'model-b:chat:30': { total_evals: 50, avg_quality: 0.7, avg_latency_ms: 800, total_cost: 0.5, wins: 30 },
        'model-a:coding:30': { total_evals: 30, avg_quality: 0.85, avg_latency_ms: 1500, total_cost: 2.0, wins: 25 },
      },
    });

    const summary = getPerformanceSummary({ brain });

    // Should have entries for all task types
    assert.ok(summary.chat, 'Should have chat summary');
    assert.ok(summary.coding, 'Should have coding summary');

    // Chat should have two models
    assert.equal(summary.chat.models.length, 2);
    assert.equal(summary.chat.currentDefault, 'model-a');
    assert.equal(summary.chat.totalEvals, 150);

    // Models should be sorted by composite score
    assert.ok(summary.chat.models[0].compositeScore >= summary.chat.models[1].compositeScore);

    // Default model should be marked
    const defaultModel = summary.chat.models.find(m => m.isDefault);
    assert.ok(defaultModel, 'Should mark default model');
    assert.equal(defaultModel.modelId, 'model-a');

    // Each model should have breakdown
    for (const m of summary.chat.models) {
      assert.ok(m.breakdown, 'Should have breakdown');
      assert.ok(typeof m.compositeScore === 'number');
      assert.ok(typeof m.evalCount === 'number');
    }

    // Coding should have one model
    assert.equal(summary.coding.models.length, 1);
    assert.equal(summary.coding.models[0].modelId, 'model-a');
  });

  it('returns empty object when no brain', () => {
    const summary = getPerformanceSummary({});
    assert.deepStrictEqual(summary, {});
  });

  it('returns empty summary when no models', () => {
    const brain = makeMockBrain({ models: [] });
    const summary = getPerformanceSummary({ brain });
    assert.deepStrictEqual(summary, {});
  });

  it('handles task types with no evaluations', () => {
    const brain = makeMockBrain({
      models: [MODEL_A],
      scorecards: {
        // Only chat has data
        'model-a:chat:30': { total_evals: 10, avg_quality: 0.8, avg_latency_ms: 1000, total_cost: 0.5, wins: 8 },
      },
    });

    const summary = getPerformanceSummary({ brain });
    assert.ok(summary.chat);
    assert.equal(summary.chat.models.length, 1);

    // Other task types should exist but have no models
    assert.ok(summary.coding);
    assert.equal(summary.coding.models.length, 0);
    assert.equal(summary.coding.totalEvals, 0);
  });
});

// Nothing automatic writes model_defaults. Only the user-driven routes and
// the brain/storage layer may; the learner is not scheduled or required.
describe('model_defaults has no automatic writer', () => {
  const root = path.join(__dirname, '..', '..');
  const SKIP_DIRS = new Set(['node_modules', 'tests', 'tests-integration', 'tests-e2e', '.git', 'brain', 'shared']);
  const ALLOWED = new Set([
    'brain.js',
    'http/model-task-default-route.js', // PUT /api/models/defaults (user)
    'http/setup-api.js', // POST /api/memda/setup/task-default (user)
  ]);
  function productFiles(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) productFiles(path.join(dir, entry.name), out);
      } else if (entry.name.endsWith('.js')) out.push(path.join(dir, entry.name));
    }
    return out;
  }

  it('only user routes and the brain module call setTaskModelDefault or write model_defaults', () => {
    const offenders = [];
    for (const file of productFiles(root)) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (ALLOWED.has(rel)) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (/setTaskModelDefault|(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(memda\.)?model_defaults/i.test(text.replace(/\/\/.*$/gm, ''))) offenders.push(rel);
    }
    assert.deepEqual(offenders, []);
  });

  it('no production file requires the learner (it is not scheduled)', () => {
    const offenders = [];
    for (const file of productFiles(root)) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (rel === 'evaluation/learner.js') continue;
      if (/require\([^)]*evaluation\/learner|require\(['"]\.\/learner/.test(fs.readFileSync(file, 'utf8'))) offenders.push(rel);
    }
    assert.deepEqual(offenders, []);
  });
});

describe('updateModelPreferences: candidates are restricted to listed providers', () => {
  const chatScorecards = {
    'model-a:chat:30': { total_evals: 50, avg_quality: 0.6, avg_latency_ms: 3000, total_cost: 2.0, wins: 20 },
    'model-a:chat:7':  { total_evals: 15, avg_quality: 0.6, avg_latency_ms: 3000, total_cost: 0.5, wins: 5 },
    // B is clearly the best chat model; C is better than A too but worse than B.
    'model-b:chat:30': { total_evals: 40, avg_quality: 0.95, avg_latency_ms: 500, total_cost: 0.0, wins: 38 },
    'model-b:chat:7':  { total_evals: 12, avg_quality: 0.95, avg_latency_ms: 500, total_cost: 0.0, wins: 11 },
    'model-c:chat:30': { total_evals: 40, avg_quality: 0.7, avg_latency_ms: 800, total_cost: 0.0, wins: 30 },
    'model-c:chat:7':  { total_evals: 12, avg_quality: 0.7, avg_latency_ms: 800, total_cost: 0.0, wins: 10 },
  };
  const chatDefaults = () => ({ chat: { model_registry_id: 'model-a', strategy: 'single', quorum_size: 1 } });

  it('never sets a better-scoring model on an UNLISTED provider as a default; a listed one can be chosen', async () => {
    const appliedDefaults = [];
    const brain = makeMockBrain({ models: [MODEL_A, MODEL_B, MODEL_C], defaults: chatDefaults(), scorecards: chatScorecards, appliedDefaults });
    const result = await updateModelPreferences({ brain, getFallbackRoutes: listed('p-a', 'p-c') });
    const chat = result.updates.find((u) => u.taskType === 'chat');
    assert.ok(chat, 'a listed model still wins');
    assert.equal(chat.newModel, 'model-c');
    assert.ok(appliedDefaults.every((d) => d.modelRegistryId !== 'model-b'), 'the unlisted provider model is never applied');
    assert.ok(result.recommendations.every((r) => r.suggestedModel !== 'model-b'), 'nor recommended');
  });

  it('a listed provider whose card is disabled is not a candidate', async () => {
    const appliedDefaults = [];
    const brain = makeMockBrain({ models: [MODEL_A, MODEL_B, MODEL_C], defaults: chatDefaults(), scorecards: chatScorecards, appliedDefaults });
    brain.listModelProviders = () => [{ id: 'p-a', enabled: 1 }, { id: 'p-b', enabled: 0 }, { id: 'p-c', enabled: 1 }];
    await updateModelPreferences({ brain, getFallbackRoutes: ALL_LISTED });
    assert.ok(appliedDefaults.length > 0 && appliedDefaults.every((d) => d.modelRegistryId === 'model-c'));
  });

  it('an unreadable fallback list makes no updates (fail closed) and is reported', async () => {
    const appliedDefaults = [];
    const brain = makeMockBrain({ models: [MODEL_A, MODEL_B], defaults: chatDefaults(), scorecards: chatScorecards, appliedDefaults });
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    let result;
    try {
      result = await updateModelPreferences({ brain, getFallbackRoutes: () => { throw new Error('list unreadable'); } });
    } finally {
      console.warn = realWarn;
    }
    assert.deepEqual(result, { updates: [], recommendations: [] });
    assert.equal(appliedDefaults.length, 0);
    assert.ok(warnings.some((w) => /fallback list unreadable/.test(w)), `reported, got ${warnings}`);
  });

  it('an empty list means no candidates and no updates', async () => {
    const appliedDefaults = [];
    const brain = makeMockBrain({ models: [MODEL_A, MODEL_B], defaults: chatDefaults(), scorecards: chatScorecards, appliedDefaults });
    const result = await updateModelPreferences({ brain, getFallbackRoutes: () => [] });
    assert.deepEqual(result, { updates: [], recommendations: [] });
    assert.equal(appliedDefaults.length, 0);
  });
});
