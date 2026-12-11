'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { routeRequest, buildCandidates } = require('../../evaluation/router.js');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMockBrain(overrides = {}) {
  return {
    listAllModels: overrides.listAllModels || (() => [
      { id: 'a:haiku', provider_id: 'anthropic', model_id: 'claude-haiku-4-5', speed_tier: 5, cost_per_1m_input: 0.25 },
      { id: 'o:gpt4o', provider_id: 'openai', model_id: 'gpt-4o', speed_tier: 4, cost_per_1m_input: 2.5 },
    ]),
    listModelProviders: overrides.listModelProviders || (() => [
      { id: 'anthropic', type: 'anthropic', api_key_encrypted: 'test-key', enabled: 1 },
      { id: 'openai', type: 'openai', api_key_encrypted: 'test-key', enabled: 1 },
    ]),
    getModelProvider: overrides.getModelProvider || ((id) => ({
      id, type: id, api_key_encrypted: 'test-key', enabled: 1,
    })),
    getModelDefault: overrides.getModelDefault || (() => null),
    getModelScorecard: overrides.getModelScorecard || (() => ({
      total_evals: 10, avg_quality: 0.85, avg_latency_ms: 1000, total_cost: 1, wins: 7,
    })),
    getBenchmarkLeaderboard: overrides.getBenchmarkLeaderboard || (() => []),
    insertModelEvaluation: overrides.insertModelEvaluation || (() => {}),
  };
}

function makeMockClientFactory(overrides = {}) {
  return (type, config) => ({
    type,
    chat: async ({ model }) => ({
      content: overrides.content
        ? (typeof overrides.content === 'function' ? overrides.content(model) : overrides.content)
        : `Response from ${model}`,
      toolCalls: overrides.toolCalls || [],
      stopReason: overrides.stopReason || 'end_turn',
      usage: overrides.usage || { input: 100, output: 50 },
      latencyMs: overrides.latencyMs || 500,
      model,
      provider: type,
    }),
  });
}

function makeFailingClientFactory(errorMsg = 'Model call failed') {
  return (type, config) => ({
    type,
    chat: async () => { throw new Error(errorMsg); },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('router', () => {
  describe('buildCandidates', () => {
    it('builds candidates from brain registry', () => {
      const brain = makeMockBrain();
      const candidates = buildCandidates(brain);
      assert.equal(candidates.length, 2);
      assert.equal(candidates[0].registryId, 'a:haiku');
      assert.equal(candidates[0].providerType, 'anthropic');
      assert.equal(candidates[0].modelId, 'claude-haiku-4-5');
      assert.equal(candidates[1].registryId, 'o:gpt4o');
      assert.equal(candidates[1].providerType, 'openai');
    });

    it('filters out candidates without API key (unless ollama)', () => {
      const brain = makeMockBrain({
        listAllModels: () => [
          { id: 'local:llama', provider_id: 'local-ollama', model_id: 'llama3', speed_tier: 3 },
          { id: 'nokey:model', provider_id: 'nokey', model_id: 'some-model', speed_tier: 3 },
        ],
        // Both rows must be listed identities (buildCandidates is an
        // automatic pick, restricted to the stored fallback list) for the
        // apiKey/ollama filter itself to be exercised below.
        listModelProviders: () => [
          { id: 'local-ollama', type: 'ollama', enabled: 1 },
          { id: 'nokey', type: 'openai', enabled: 1 }, // no api_key_encrypted
        ],
        getModelProvider: (id) => {
          if (id === 'local-ollama') return { id, type: 'ollama', enabled: 1 };
          return { id, type: 'openai', enabled: 1 }; // no api_key_encrypted
        },
      });
      const candidates = buildCandidates(brain);
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0].providerType, 'ollama');
    });
  });

  describe('routeRequest', () => {
    it('routes simple task to single best model', async () => {
      const brain = makeMockBrain();
      const clientFactory = makeMockClientFactory();

      const result = await routeRequest(
        { prompt: 'hello there', taskType: 'chat' },
        { brain, clientFactory }
      );

      assert.ok(result.content);
      assert.equal(result.routing.strategy, 'single');
      assert.equal(result.routing.quorumSize, 1);
      assert.equal(result.routing.tier, 'simple');
      assert.ok(result.routing.selectedModel);
      assert.equal(result.routing.candidatesConsidered, 2);
    });

    it('routes complex task through quorum (quorumSize > 1)', async () => {
      const brain = makeMockBrain();
      const clientFactory = makeMockClientFactory();

      // Use a prompt that triggers 'complex' tier
      const result = await routeRequest(
        { prompt: 'Please help me refactor the entire architecture of this system with a focus on optimization', taskType: 'coding' },
        { brain, clientFactory }
      );

      assert.ok(result.content);
      assert.equal(result.routing.strategy, 'quorum');
      assert.ok(result.routing.quorumSize > 1);
      assert.equal(result.routing.tier, 'complex');
      assert.ok(result.routing.candidatesConsidered, 2);
    });

    it('falls back to default client when no models configured', async () => {
      const brain = makeMockBrain({
        listAllModels: () => [],
      });

      const mockDefaultClient = async (options) => ({
        content: 'Default response',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 50, output: 25 },
        latencyMs: 300,
        model: 'claude-sonnet-4-20250514',
        provider: 'anthropic',
      });

      const result = await routeRequest(
        { prompt: 'hello', taskType: 'chat' },
        { brain, defaultClientFactory: mockDefaultClient }
      );

      assert.equal(result.content, 'Default response');
      assert.equal(result.routing.strategy, 'default-fallback');
      assert.equal(result.routing.candidatesConsidered, 0);
    });

    it('falls back to default client when no brain provided', async () => {
      const mockDefaultClient = async (options) => ({
        content: 'Fallback response',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 50, output: 25 },
        latencyMs: 200,
        model: 'default-model',
        provider: 'anthropic',
      });

      const result = await routeRequest(
        { prompt: 'hi', taskType: 'chat' },
        { defaultClientFactory: mockDefaultClient }
      );

      assert.equal(result.content, 'Fallback response');
      assert.equal(result.routing.strategy, 'default-fallback');
    });

    it('respects model_defaults setting for task type', async () => {
      const brain = makeMockBrain({
        getModelDefault: (taskType) => {
          if (taskType === 'coding') {
            return { strategy: 'single', modelId: 'claude-haiku-4-5' };
          }
          return null;
        },
      });
      const clientFactory = makeMockClientFactory();

      // Even though "refactor architecture" would trigger complex/quorum,
      // model_defaults overrides to single
      const result = await routeRequest(
        { prompt: 'Please help me refactor this architecture', taskType: 'coding' },
        { brain, clientFactory }
      );

      assert.equal(result.routing.strategy, 'single');
      assert.equal(result.routing.quorumSize, 1);
    });

    it('returns routing metadata (tier, strategy, etc.)', async () => {
      const brain = makeMockBrain();
      const clientFactory = makeMockClientFactory();

      const result = await routeRequest(
        { prompt: 'What is the meaning of life?', taskType: 'chat' },
        { brain, clientFactory }
      );

      assert.ok(result.routing, 'routing metadata should exist');
      assert.ok(result.routing.tier, 'tier should exist');
      assert.ok(result.routing.strategy, 'strategy should exist');
      assert.ok(typeof result.routing.quorumSize === 'number', 'quorumSize should be a number');
      assert.ok(typeof result.routing.candidatesConsidered === 'number', 'candidatesConsidered should be a number');
      assert.ok(result.routing.selectedModel, 'selectedModel should exist');

      // Standard response fields
      assert.ok(typeof result.content === 'string', 'content should be a string');
      assert.ok(Array.isArray(result.toolCalls), 'toolCalls should be an array');
      assert.ok(result.usage, 'usage should exist');
      assert.ok(typeof result.latencyMs === 'number', 'latencyMs should be a number');
      assert.ok(result.model, 'model should exist');
      assert.ok(result.provider, 'provider should exist');
    });

    it('handles error gracefully — model fails then falls back', async () => {
      const brain = makeMockBrain();
      const clientFactory = makeFailingClientFactory('Primary model exploded');

      const mockDefaultClient = async (options) => ({
        content: 'Recovered via fallback',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 50, output: 25 },
        latencyMs: 400,
        model: 'fallback-model',
        provider: 'anthropic',
      });

      const result = await routeRequest(
        { prompt: 'hi', taskType: 'chat' },
        { brain, clientFactory, defaultClientFactory: mockDefaultClient }
      );

      assert.equal(result.content, 'Recovered via fallback');
      assert.equal(result.routing.strategy, 'default-fallback');
      assert.ok(result.routing.error, 'should include error info');
      assert.ok(result.routing.error.includes('Primary model exploded'));
    });

    it('throws when both primary and fallback fail', async () => {
      const brain = makeMockBrain();
      const clientFactory = makeFailingClientFactory('Primary failed');
      const defaultClientFactory = async () => { throw new Error('Fallback also failed'); };

      await assert.rejects(
        () => routeRequest(
          { prompt: 'hello', taskType: 'chat' },
          { brain, clientFactory, defaultClientFactory }
        ),
        /all providers failed.*fallback also failed/i
      );
    });

    it('uses default taskType of chat when not specified', async () => {
      const brain = makeMockBrain();
      const clientFactory = makeMockClientFactory();

      const result = await routeRequest(
        { prompt: 'hi' },
        { brain, clientFactory }
      );

      assert.ok(result.content);
      assert.equal(result.routing.strategy, 'single');
    });

    it('only promotes benchmark candidates with trusted support', async () => {
      const trustedBrain = makeMockBrain({
        listAllModels: () => [],
        getBenchmarkLeaderboard: () => [
          { provider: 'openai', model: 'bench-gpt', avg_score: 0.99, trusted_avg_score: 0.82, total_evals: 50, trusted_evals: 10 },
        ],
      });
      const trustedResult = await routeRequest(
        { prompt: 'hello', taskType: 'chat' },
        { brain: trustedBrain, clientFactory: makeMockClientFactory() }
      );
      assert.equal(trustedResult.routing.strategy, 'single');
      assert.equal(trustedResult.model, 'bench-gpt');
      assert.equal(trustedResult.routing.candidatesConsidered, 1);

      const untrustedBrain = makeMockBrain({
        listAllModels: () => [],
        getBenchmarkLeaderboard: () => [
          { provider: 'openai', model: 'legacy-gpt', avg_score: 0.99, trusted_avg_score: null, total_evals: 50, trusted_evals: 0 },
        ],
      });
      const fallbackResult = await routeRequest(
        { prompt: 'hello', taskType: 'chat' },
        {
          brain: untrustedBrain,
          clientFactory: makeMockClientFactory(),
          defaultClientFactory: async () => ({
            content: 'Default response',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { input: 1, output: 1 },
            latencyMs: 1,
            model: 'default-model',
            provider: 'anthropic',
          }),
        }
      );
      assert.equal(fallbackResult.routing.strategy, 'default-fallback');
      assert.equal(fallbackResult.routing.candidatesConsidered, 0);
    });
  });
});
