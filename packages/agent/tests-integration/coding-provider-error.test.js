'use strict';

// Regression: a coding/work run whose LLM provider is unreachable must surface a clear,
// classified message ("AI provider network error: …could not reach the provider
// endpoint…") naming the model — NOT a raw, cryptic "fetch failed". The stream runtime is
// mandatory; even old opt-out callers are routed through its provider-error classifier.
// The friendly text flows up as the run's `stderr`, which becomes the Memda chat reply
// for an inline coding task.

const { before, beforeEach, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const brain = require('../brain');
const orchestrator = require('../coding-orchestrator');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const {
  getProviderHealthStatus,
  recordProviderHealthStatus,
} = require('../llm/provider-health-state');

let testDir;
let repoDir;
let memdaSessionsStorage;

function fetchFailingProvider() {
  return {
    type: 'anthropic',
    async chat() { throw new Error('fetch failed'); },
    // eslint-disable-next-line require-yield
    async *stream() { throw new Error('fetch failed'); },
  };
}

before(() => {
  memdaSessionsStorage = useTempMemdaSessionsDir();
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-provider-error-'));
  repoDir = path.join(testDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  try { execFileSync('git', ['init', '-q'], { env: sanitizedGitEnv(), cwd: repoDir }); } catch {}
  // One clone of the shared schema template
  // instead of walking the full createTables()/migration ladder for this
  // file's single db.
  cloneDb(testDir, { name: 'brain.db' });
  brain.setOwner('name', 'Test User');
});

beforeEach(() => {
  brain.setKv('provider_health_status', JSON.stringify({}));
  brain.setKv('provider_model_circuit_breakers', JSON.stringify({}));
});

after(() => {
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  memdaSessionsStorage.cleanup();
});

async function runWith(opts) {
  return orchestrator.runAgentLoop('make a small change', {
    provider: fetchFailingProvider(),
    model: 'claude-opus-4-8',
    cwd: repoDir,
    maxTurns: 1,
    // These cases assert terminal presentation/health recording, not retry.
    // Keep the new outer retry budget at zero; retry behavior has its own chaos
    // harness in coding-step-retry-resilience.test.js.
    headless: true,
    stepRetryMax: 0,
    delivery: 'commit',
    ...opts,
  });
}

test('coding run: unreachable provider surfaces a friendly classified stderr (stream path)', async () => {
  const result = await runWith({}); // default → stream processor
  assert.equal(result.success, false);
  assert.notEqual(result.stderr, 'fetch failed', 'must not leak the raw "fetch failed"');
  assert.match(result.stderr, /could not reach the provider endpoint/i);
  assert.match(result.stderr, /claude-opus-4-8/, 'should name the model');
  const health = getProviderHealthStatus('anthropic', 'claude-opus-4-8', { brain });
  assert.equal(health.status, 'error');
  assert.equal(health.source, 'coding-agent-stream');
  assert.equal(health.error_type, 'network');
});

test('coding run: legacy stream opt-out still uses the stream classifier', async () => {
  const result = await runWith({ useStreamProcessor: false });
  assert.equal(result.success, false);
  assert.notEqual(result.stderr, 'fetch failed');
  assert.match(result.stderr, /could not reach the provider endpoint/i);
  assert.match(result.stderr, /claude-opus-4-8/);
  const health = getProviderHealthStatus('anthropic', 'claude-opus-4-8', { brain });
  assert.equal(health.status, 'error');
  assert.equal(health.source, 'coding-agent-stream');
  assert.equal(health.error_type, 'network');
});

test('coding run: a local transcript error named fetch failed does not poison provider health', async () => {
  const provider = {
    type: 'anthropic',
    capabilities: { tools: true },
    async chat() {
      return {
        content: 'provider completed successfully',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'claude-opus-4-8',
        provider: 'anthropic',
      };
    },
  };
  const result = await runWith({
    provider,
    benchmark: true,
    transcript: {
      ensureSession() {},
      appendUserMessage() {},
      appendRuntimeEvent() {},
      appendLaneEvent() {},
      appendPart(record) {
        if (record.partType === 'text') throw new Error('fetch failed');
      },
    },
  });

  assert.equal(result.success, false);
  assert.equal(result.providerError, null, 'local persistence failure must retain local provenance');
  assert.deepEqual(JSON.parse(brain.getKv('provider_health_status')), {}, 'provider health must remain unchanged');
});

test('coding model router skips a circuit-open routed model before createClient', async () => {
  const llmClient = require('../llm/client');
  const originalGetDefaultClient = llmClient.getDefaultClient;
  const originalCreateClient = llmClient.createClient;
  let defaultCalls = 0;
  let createCalls = 0;
  llmClient.getDefaultClient = () => ({
    type: 'deepseek',
    capabilities: { tools: true },
    async chat() {
      defaultCalls += 1;
      return {
        content: 'completed on default route',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        model: 'deepseek-v4-pro',
        provider: 'deepseek',
      };
    },
  });
  llmClient.createClient = (type) => {
    createCalls += 1;
    return {
      type,
      capabilities: { tools: true },
      async chat() {
        throw new Error('circuit-open routed model should not be created or called');
      },
    };
  };

  try {
    const base = Date.now();
    for (let i = 0; i < 4; i++) {
      recordProviderHealthStatus({
        provider: 'openai',
        model: 'gpt-5.4',
        ok: false,
        error_type: 'timeout',
        checked_at: new Date(base + i * 1000).toISOString(),
      }, { brain });
    }

    const result = await orchestrator.runAgentLoop('explain architecture tradeoffs', {
      cwd: repoDir,
      maxTurns: 1,
      delivery: 'commit',
      useStreamProcessor: false,
      difficulty: 'hard',
      routerModels: {
        local: { provider: 'deepseek', model: 'deepseek-v4-pro' },
        strong: { provider: 'openai', model: 'gpt-5.4' },
      },
    });

    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.output, 'completed on default route');
    assert.equal(defaultCalls, 1);
    assert.equal(createCalls, 0, 'open circuit must skip router-selected direct createClient');
  } finally {
    llmClient.getDefaultClient = originalGetDefaultClient;
    llmClient.createClient = originalCreateClient;
  }
});

test('coding model router defaults on for an unpinned session and records its decision in run metrics', async () => {
  const llmClient = require('../llm/client');
  const originalGetDefaultClient = llmClient.getDefaultClient;
  const originalCreateClient = llmClient.createClient;
  const originalRuntimeConfig = llmClient.getProviderRuntimeConfig;
  const records = [];
  let defaultCalls = 0;
  const created = [];
  llmClient.getDefaultClient = () => ({
    type: 'anthropic', capabilities: { tools: true },
    async chat(request) {
      defaultCalls += 1;
      assert.equal(request.model, 'claude-opus-4-7');
      return {
        content: 'strong route completed', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 1, output: 1 }, model: 'claude-opus-4-7', provider: 'anthropic',
      };
    },
  });
  llmClient.getProviderRuntimeConfig = () => ({ apiKey: 'unit-key' });
  llmClient.createClient = (type, config) => {
    created.push({ type, config });
    return {
      type, capabilities: { tools: true },
      async chat(request) {
        assert.equal(request.model, 'claude-opus-4-7');
        return {
          content: 'strong route completed', toolCalls: [], stopReason: 'end_turn',
          usage: { input: 1, output: 1 }, model: 'claude-opus-4-7', provider: type,
        };
      },
    };
  };

  try {
    const result = await orchestrator.runAgentLoop('explain architecture tradeoffs', {
      cwd: repoDir, maxTurns: 1, difficulty: 'hard', benchmark: true,
      transcript: {
        ensureSession() {}, appendUserMessage() {}, appendRuntimeEvent() {}, appendLaneEvent() {},
        appendPart(record) { records.push(record); },
      },
    });

    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.output, 'strong route completed');
    assert.equal(defaultCalls, 1);
    assert.equal(created.length, 0, 'same-provider routing must retain the configured authenticated client');
    const metrics = records.find((record) => record.partType === 'run_metrics');
    assert.ok(metrics);
    assert.deepEqual(metrics.data.modelRoute, {
      difficulty: 'hard', score: 1, reasons: ['explicit difficulty: hard'],
      routedTo: 'strong', provider: 'anthropic', model: 'claude-opus-4-7',
      applied: true, skippedReason: '',
    });
  } finally {
    llmClient.getDefaultClient = originalGetDefaultClient;
    llmClient.createClient = originalCreateClient;
    llmClient.getProviderRuntimeConfig = originalRuntimeConfig;
  }
});
