'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

describe('multi-model integration', () => {
  let brain;
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-integ-'));
    brain = require('../../brain');
    brain.initDb(path.join(tmpDir, 'test.db'));
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------
  // 1. Full workflow: providers -> models -> defaults -> evaluations
  // ---------------------------------------------------------------

  describe('full workflow', () => {
    it('adds providers, models, defaults, evaluations, and verifies scorecard', () => {
      // --- Providers ---
      brain.upsertModelProvider({
        id: 'test-anthropic',
        name: 'Anthropic',
        type: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        enabled: true,
      });
      brain.upsertModelProvider({
        id: 'test-openai',
        name: 'OpenAI',
        type: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        enabled: true,
      });

      const providers = brain.listModelProviders();
      assert.ok(providers.length >= 2, 'should have at least 2 providers');
      assert.ok(providers.find(p => p.id === 'test-anthropic'));
      assert.ok(providers.find(p => p.id === 'test-openai'));

      // --- Models ---
      brain.upsertModelRegistryEntry({
        id: 'integ-haiku',
        providerId: 'test-anthropic',
        modelId: 'claude-3-5-haiku-20241022',
        displayName: 'Claude Haiku',
        capabilities: ['chat'],
        costPer1mInput: 0.25,
        costPer1mOutput: 1.25,
        maxContextTokens: 200000,
        maxOutputTokens: 8192,
        speedTier: 1,
      });
      brain.upsertModelRegistryEntry({
        id: 'integ-sonnet',
        providerId: 'test-anthropic',
        modelId: 'claude-sonnet-4-20250514',
        displayName: 'Claude Sonnet',
        capabilities: ['chat', 'tools', 'vision'],
        costPer1mInput: 3.0,
        costPer1mOutput: 15.0,
        maxContextTokens: 200000,
        maxOutputTokens: 8192,
        speedTier: 2,
      });
      brain.upsertModelRegistryEntry({
        id: 'integ-gpt4o',
        providerId: 'test-openai',
        modelId: 'gpt-4o',
        displayName: 'GPT-4o',
        capabilities: ['chat', 'tools'],
        costPer1mInput: 2.5,
        costPer1mOutput: 10.0,
        maxContextTokens: 128000,
        maxOutputTokens: 4096,
        speedTier: 2,
      });

      const allModels = brain.listAllModels();
      assert.ok(allModels.length >= 3, 'should have at least 3 models');
      const gpt = allModels.find(m => m.id === 'integ-gpt4o');
      assert.equal(gpt.provider_name, 'OpenAI');
      assert.equal(gpt.provider_type, 'openai');

      const anthropicModels = brain.listModelsByProvider('test-anthropic');
      assert.equal(anthropicModels.length, 2);
      assert.ok(anthropicModels.every(m => m.provider_id === 'test-anthropic'));

      // --- Defaults ---
      brain.setModelDefault('chat', 'integ-sonnet', 'single', 1);
      brain.setModelDefault('coding', 'integ-gpt4o', 'single', 1);

      const chatDefault = brain.getModelDefault('chat');
      assert.equal(chatDefault.model_registry_id, 'integ-sonnet');
      assert.equal(chatDefault.strategy, 'single');

      const codingDefault = brain.getModelDefault('coding');
      assert.equal(codingDefault.model_registry_id, 'integ-gpt4o');

      const defaults = brain.listModelDefaults();
      assert.ok(defaults.length >= 2);
      const chatD = defaults.find(d => d.task_type === 'chat');
      assert.equal(chatD.model_name, 'Claude Sonnet');
      assert.equal(chatD.provider_name, 'Anthropic');
      const codingD = defaults.find(d => d.task_type === 'coding');
      assert.equal(codingD.model_name, 'GPT-4o');
      assert.equal(codingD.provider_name, 'OpenAI');

      // --- Evaluations ---
      brain.insertModelEvaluation({
        modelRegistryId: 'integ-sonnet',
        taskType: 'chat',
        qualityScore: 0.95,
        latencyMs: 1500,
        inputTokens: 1000,
        outputTokens: 500,
        costEstimate: 0.01,
        wasSelected: true,
      });
      brain.insertModelEvaluation({
        modelRegistryId: 'integ-sonnet',
        taskType: 'chat',
        qualityScore: 0.85,
        latencyMs: 1100,
        inputTokens: 800,
        outputTokens: 400,
        costEstimate: 0.008,
        wasSelected: true,
      });
      brain.insertModelEvaluation({
        modelRegistryId: 'integ-sonnet',
        taskType: 'chat',
        qualityScore: 0.90,
        latencyMs: 1300,
        inputTokens: 900,
        outputTokens: 450,
        costEstimate: 0.009,
        wasSelected: false,
      });

      // --- Scorecard ---
      const card = brain.getModelScorecard('integ-sonnet', 30);
      assert.equal(card.total_evals, 3);
      assert.ok(Math.abs(card.avg_quality - 0.9) < 0.01, `avg_quality: ${card.avg_quality}`);
      // Stored-data check, not a timing verdict: the scorecard's average of the three
      // latencyMs fixtures (1500, 1100, 1300) is exact.
      assert.equal(card.avg_latency_ms, 1300, `avg_latency: ${card.avg_latency_ms}`);
      assert.ok(Math.abs(card.total_cost - 0.027) < 0.001, `total_cost: ${card.total_cost}`);
      assert.equal(card.wins, 2); // two with wasSelected=true
    });
  });

  // ---------------------------------------------------------------
  // 2. createClient works with DB-backed config
  // ---------------------------------------------------------------

  describe('createClient with DB-backed config', () => {
    it('creates a client from a provider stored in the DB', () => {
      const { createClient } = require('../../llm/client');

      const provider = brain.getModelProvider('test-anthropic');
      assert.ok(provider, 'provider should exist in DB');

      const client = createClient(provider.type, { apiKey: 'test-key' });
      assert.equal(client.type, 'anthropic');
      assert.equal(typeof client.chat, 'function');
      assert.equal(typeof client.listModels, 'function');
    });
  });

  // ---------------------------------------------------------------
  // 3. All provider types create successfully
  // ---------------------------------------------------------------

  describe('all provider types create successfully', () => {
    it('creates all four provider types', () => {
      const { createClient } = require('../../llm/client');

      const anthropic = createClient('anthropic', { apiKey: 'test' });
      assert.equal(anthropic.type, 'anthropic');
      assert.equal(typeof anthropic.chat, 'function');

      const openai = createClient('openai', { apiKey: 'test' });
      assert.equal(openai.type, 'openai');
      assert.equal(typeof openai.chat, 'function');

      const google = createClient('google', { apiKey: 'test' });
      assert.equal(google.type, 'google');
      assert.equal(typeof google.chat, 'function');

      const ollama = createClient('ollama', {});
      assert.equal(ollama.type, 'ollama');
      assert.equal(typeof ollama.chat, 'function');
    });
  });

  // ---------------------------------------------------------------
  // 4. Tool adapter round-trip
  // ---------------------------------------------------------------

  describe('tool adapter round-trip', () => {
    it('converts Anthropic tool to OpenAI and Gemini formats', () => {
      const { toOpenAI, toGemini, responseFromAnthropic } = require('../../llm/tool-adapter');

      const anthropicTools = [
        {
          name: 'get_weather',
          description: 'Get weather for a city',
          input_schema: {
            type: 'object',
            properties: {
              city: { type: 'string', description: 'City name' },
            },
            required: ['city'],
          },
        },
      ];

      // -> OpenAI
      const openaiTools = toOpenAI(anthropicTools);
      assert.equal(openaiTools.length, 1);
      assert.equal(openaiTools[0].type, 'function');
      assert.equal(openaiTools[0].function.name, 'get_weather');
      assert.equal(openaiTools[0].function.description, 'Get weather for a city');
      assert.deepEqual(openaiTools[0].function.parameters, anthropicTools[0].input_schema);

      // -> Gemini
      const geminiTools = toGemini(anthropicTools);
      assert.equal(geminiTools.length, 1);
      assert.ok(geminiTools[0].functionDeclarations);
      assert.equal(geminiTools[0].functionDeclarations.length, 1);
      assert.equal(geminiTools[0].functionDeclarations[0].name, 'get_weather');
      assert.deepEqual(geminiTools[0].functionDeclarations[0].parameters, anthropicTools[0].input_schema);

      // responseFromAnthropic normalizes correctly
      const fakeResp = {
        content: [
          { type: 'text', text: 'Let me check the weather.' },
          { type: 'tool_use', id: 'call_123', name: 'get_weather', input: { city: 'SF' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 100, output_tokens: 50 },
      };

      const normalized = responseFromAnthropic(fakeResp);
      assert.equal(normalized.content, 'Let me check the weather.');
      assert.equal(normalized.toolCalls.length, 1);
      assert.equal(normalized.toolCalls[0].id, 'call_123');
      assert.equal(normalized.toolCalls[0].name, 'get_weather');
      assert.deepEqual(normalized.toolCalls[0].input, { city: 'SF' });
      assert.equal(normalized.stopReason, 'tool_use');
      assert.equal(normalized.usage.input, 100);
      assert.equal(normalized.usage.output, 50);
    });
  });

  // ---------------------------------------------------------------
  // 5. Migration columns exist
  // ---------------------------------------------------------------

  describe('migration columns exist', () => {
    it('chat_messages has model_provider and model_id columns', () => {
      const db = brain.getDb();
      const cols = db.prepare("PRAGMA table_info(chat_messages)").all();
      const colNames = cols.map(c => c.name);
      assert.ok(colNames.includes('model_provider'), 'chat_messages should have model_provider column');
      assert.ok(colNames.includes('model_id'), 'chat_messages should have model_id column');
    });

    it('sessions has default_model_id column', () => {
      const db = brain.getDb();
      const cols = db.prepare("PRAGMA table_info(sessions)").all();
      const colNames = cols.map(c => c.name);
      assert.ok(colNames.includes('default_model_id'), 'sessions should have default_model_id column');
    });
  });
});
