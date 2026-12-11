'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../../brain');

describe('Model management tables', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-models-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // --- Providers ---

  it('should insert and retrieve a provider', () => {
    brain.upsertModelProvider({
      id: 'anthropic',
      name: 'Anthropic',
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      enabled: true,
    });
    const p = brain.getModelProvider('anthropic');
    assert.strictEqual(p.id, 'anthropic');
    assert.strictEqual(p.name, 'Anthropic');
    assert.strictEqual(p.type, 'anthropic');
    assert.strictEqual(p.base_url, 'https://api.anthropic.com');
    assert.strictEqual(p.enabled, 1);
  });

  it('should update an existing provider via upsert', () => {
    brain.upsertModelProvider({
      id: 'anthropic',
      name: 'Anthropic (Updated)',
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v2',
    });
    const p = brain.getModelProvider('anthropic');
    assert.strictEqual(p.name, 'Anthropic (Updated)');
    assert.strictEqual(p.base_url, 'https://api.anthropic.com/v2');
  });

  it('should list providers', () => {
    brain.upsertModelProvider({ id: 'openai', name: 'OpenAI', type: 'openai' });
    const list = brain.listModelProviders();
    assert.ok(list.length >= 2);
    // ordered by name
    const names = list.map(p => p.name);
    assert.ok(names.indexOf('Anthropic (Updated)') < names.indexOf('OpenAI'));
  });

  // --- Model Registry ---

  it('should insert and retrieve a model registry entry', () => {
    brain.upsertModelRegistryEntry({
      id: 'claude-sonnet',
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-20250514',
      displayName: 'Claude Sonnet',
      capabilities: ['chat', 'tools', 'vision'],
      costPer1mInput: 3.0,
      costPer1mOutput: 15.0,
      maxContextTokens: 200000,
      maxOutputTokens: 8192,
      speedTier: 2,
    });
    const m = brain.getModelRegistryEntry('claude-sonnet');
    assert.strictEqual(m.id, 'claude-sonnet');
    assert.strictEqual(m.provider_id, 'anthropic');
    assert.strictEqual(m.model_id, 'claude-sonnet-4-20250514');
    assert.deepStrictEqual(m.capabilities, ['chat', 'tools', 'vision']);
    assert.strictEqual(m.cost_per_1m_input, 3.0);
    assert.strictEqual(m.speed_tier, 2);
    assert.strictEqual(m.enabled, 1);
    assert.strictEqual(m.is_fine_tuned, 0);
  });

  it('should list models by provider', () => {
    brain.upsertModelRegistryEntry({
      id: 'claude-haiku',
      providerId: 'anthropic',
      modelId: 'claude-3-5-haiku-20241022',
      displayName: 'Claude Haiku',
      capabilities: ['chat'],
      speedTier: 1,
    });
    const models = brain.listModelsByProvider('anthropic');
    assert.ok(models.length >= 2);
    assert.ok(models.every(m => m.provider_id === 'anthropic'));
  });

  it('should list all models with provider info', () => {
    brain.upsertModelRegistryEntry({
      id: 'gpt-4o',
      providerId: 'openai',
      modelId: 'gpt-4o',
      displayName: 'GPT-4o',
      capabilities: ['chat', 'tools'],
    });
    const all = brain.listAllModels();
    assert.ok(all.length >= 3);
    const gpt = all.find(m => m.id === 'gpt-4o');
    assert.strictEqual(gpt.provider_name, 'OpenAI');
    assert.strictEqual(gpt.provider_type, 'openai');
  });

  // --- Evaluations ---

  it('should insert evaluation and get scorecard', () => {
    brain.insertModelEvaluation({
      modelRegistryId: 'claude-sonnet',
      taskType: 'chat',
      qualityScore: 0.9,
      latencyMs: 1200,
      inputTokens: 500,
      outputTokens: 300,
      costEstimate: 0.006,
      wasSelected: true,
    });
    brain.insertModelEvaluation({
      modelRegistryId: 'claude-sonnet',
      taskType: 'chat',
      qualityScore: 0.8,
      latencyMs: 1000,
      inputTokens: 400,
      outputTokens: 200,
      costEstimate: 0.004,
      wasSelected: false,
    });
    const card = brain.getModelScorecard('claude-sonnet', 30);
    assert.strictEqual(card.total_evals, 2);
    assert.ok(Math.abs(card.avg_quality - 0.85) < 0.01);
    // Stored-data check, not a timing verdict: the scorecard's average of the two
    // latencyMs fixtures (1200, 1000) is exact.
    assert.strictEqual(card.avg_latency_ms, 1100);
    assert.ok(Math.abs(card.total_cost - 0.01) < 0.001);
    assert.strictEqual(card.wins, 1);
  });

  it('should support all-time scorecard and timeline ranges', () => {
    brain.upsertModelProvider({ id: 'alltime-provider', name: 'All Time Provider', type: 'openai' });
    brain.upsertModelRegistryEntry({
      id: 'alltime-model',
      providerId: 'alltime-provider',
      modelId: 'alltime-model',
      displayName: 'All Time Model',
      capabilities: ['chat'],
    });

    const oldId = brain.insertModelEvaluation({
      modelRegistryId: 'alltime-model',
      taskType: 'chat',
      qualityScore: 0.4,
      latencyMs: 2000,
      inputTokens: 100,
      outputTokens: 50,
      costEstimate: 0.001,
      wasSelected: false,
    });
    brain.getDb().prepare('UPDATE model_evaluations SET created_at = ? WHERE id = ?')
      .run('2020-01-02T00:00:00.000Z', oldId);

    brain.insertModelEvaluation({
      modelRegistryId: 'alltime-model',
      taskType: 'chat',
      qualityScore: 0.8,
      latencyMs: 1000,
      inputTokens: 100,
      outputTokens: 50,
      costEstimate: 0.002,
      wasSelected: true,
    });

    const recentCard = brain.getModelScorecard('alltime-model', 30);
    assert.strictEqual(recentCard.total_evals, 1);
    assert.ok(Math.abs(recentCard.avg_quality - 0.8) < 0.01);

    const allCard = brain.getModelScorecard('alltime-model', null);
    assert.strictEqual(allCard.total_evals, 2);
    assert.ok(Math.abs(allCard.avg_quality - 0.6) < 0.01);

    const taskCard = brain.getModelScorecardForTask('alltime-model', 'chat', null);
    assert.strictEqual(taskCard.total_evals, 2);

    const timeline = brain.getModelEvaluationTimeline('alltime-model', null);
    assert.ok(timeline.some((row) => row.day === '2020-01-02' && row.evals === 1));
    assert.strictEqual(timeline.reduce((sum, row) => sum + row.evals, 0), 2);
  });

  // --- Defaults ---

  it('should set and get model defaults', () => {
    brain.setModelDefault('chat', 'claude-sonnet', 'single', 1);
    const d = brain.getModelDefault('chat');
    assert.strictEqual(d.task_type, 'chat');
    assert.strictEqual(d.model_registry_id, 'claude-sonnet');
    assert.strictEqual(d.strategy, 'single');
    assert.strictEqual(d.quorum_size, 1);
  });

  it('should list defaults with joined info', () => {
    brain.setModelDefault('reflect', 'claude-haiku', 'single', 1);
    const list = brain.listModelDefaults();
    assert.ok(list.length >= 2);
    const chat = list.find(d => d.task_type === 'chat');
    assert.strictEqual(chat.model_name, 'Claude Sonnet');
    assert.strictEqual(chat.provider_name, 'Anthropic (Updated)');
  });

  // A model-defaults select (originally the Coding Agents tab's worker select) sends
  // `PUT /api/models/defaults {taskType:'coding', modelRegistryId:
  // null, ...}` when a user picks the built-in option -- model-admin.js's
  // PUT handler passes body.modelRegistryId straight through to
  // brain.setModelDefault(taskType, modelRegistryId, ...) with no
  // existence/non-null check (that check lives only in the separate, unused-by-
  // this-route setTaskModelDefault). schema.js's model_defaults.model_registry_id
  // column has no NOT NULL constraint (just a nullable FK reference), so this
  // must upsert cleanly rather than 400 or violate a constraint -- and the row
  // must persist with model_registry_id = NULL (never deleted), because the
  // resolvers that read it treat a NULL model_registry_id the same as "no row".
  it('setModelDefault(taskType, null, ...) clears a previously-saved model_registry_id without throwing or deleting the row', () => {
    brain.setModelDefault('coding', 'claude-haiku', 'single', 1);
    assert.strictEqual(brain.getModelDefault('coding').model_registry_id, 'claude-haiku');

    // The exact call model-admin.js's `PUT /api/models/defaults` handler makes
    // when the client sends `modelRegistryId: null` (JSON round-trip: the client's
    // `saveModelDefault('coding', null, 'single')` -> fetch body
    // `{modelRegistryId: null}` -> `JSON.parse` -> `null` here, not `undefined`).
    assert.doesNotThrow(() => brain.setModelDefault('coding', null, 'single', 1));

    const row = brain.getModelDefault('coding');
    assert.ok(row, 'the row must still exist -- setModelDefault upserts, it never deletes');
    assert.strictEqual(row.task_type, 'coding');
    assert.strictEqual(row.model_registry_id, null);
    assert.strictEqual(row.strategy, 'single');

    const listed = brain.listModelDefaults().find((d) => d.task_type === 'coding');
    assert.ok(listed, 'listModelDefaults (GET /api/models/defaults) must still return the row');
    assert.strictEqual(listed.model_registry_id, null);
    // LEFT JOIN against model_registry/model_providers on a NULL model_registry_id
    // yields NULL joined columns, not a thrown error and not a stale value from
    // the previous 'claude-haiku' row.
    assert.strictEqual(listed.model_name, null);
    assert.strictEqual(listed.provider_name, null);
  });

  // --- Delete provider (cascade) ---

  it('should delete a provider and return changes count', () => {
    brain.upsertModelProvider({ id: 'temp-provider', name: 'Temp', type: 'openai' });
    const changes = brain.deleteModelProvider('temp-provider');
    assert.strictEqual(changes, 1);
    assert.strictEqual(brain.getModelProvider('temp-provider'), null);
  });

  it('should return null for non-existent entries', () => {
    assert.strictEqual(brain.getModelProvider('nonexistent'), null);
    assert.strictEqual(brain.getModelRegistryEntry('nonexistent'), null);
    assert.strictEqual(brain.getModelDefault('nonexistent'), null);
  });
});
