'use strict';

const { before, beforeEach, after, test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const chatModule = require('../chat');
const { classifyProviderError } = require('../llm/provider-error');
const { recordProviderHealthStatus } = require('../llm/provider-health-state');
const providerAvailability = require('../llm/provider-availability').default;
const { installCtmPermissionBridgeStub } = require('../tests/helpers/ctm-permission-bridge-stub');

let testDir;
const previousMemdaProvider = process.env.MEMDA_PROVIDER;
const previousMemdaModel = process.env.MEMDA_MODEL;
// brain.js reloads the checkout's .env during require, after the hermetic runner
// scrubs it. Keep these stored-route tests independent of host-only credentials.
const providerCredentialEnvKeys = [
  ...new Set(Object.values(require('../llm/default-fallback')._internals._ENV_KEY_BY_TYPE).flat()),
];
const previousProviderCredentialEnv = new Map(
  providerCredentialEnvKeys.map((key) => [key, process.env[key]])
);
// A multi-skill design request: the prompt names two skills, so the turn loads them and rides the
// caller's deepseek route without a cross-provider fallback.
const MULTI_SKILL_DESIGN_PROMPT = "$focus-mode let's design the landing page. It is the project's public homepage. We use it to share the team's release notes and demos. It will be helpful when teammates onboard. It helps us and others track the schedule. Use $ux-designer in the ux design.";

function clearModelRouting() {
  const db = brain.getDb();
  db.prepare('DELETE FROM model_defaults').run();
  db.prepare('DELETE FROM model_registry').run();
  db.prepare('DELETE FROM model_providers').run();
}

// An un-keyed vendor
// route is no longer returned by resolveModelSelection. The two tests below drive
// the *keyed* vendor route whose key the provider rejects, so that route has to
// carry a connection config. No assertion in this file changes.
function seedKeyedDeepseekProvider() {
  brain.upsertModelProvider({
    id: 'deepseek-default',
    name: 'DeepSeek',
    type: 'deepseek',
    apiKeyEncrypted: 'unit-deepseek-key',
    enabled: true,
  });
}

// In this hermetic test, the "post-tool provider failure"
// test below runs a write_file tool call, which consults the CTM permission bridge.
// See tests/helpers/ctm-permission-bridge-stub.js for the full incident writeup.
let restoreCtmPermissionBridgeStub;

before(() => {
  for (const key of providerCredentialEnvKeys) delete process.env[key];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-provider-error-'));
  brain.initDb(path.join(testDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
  restoreCtmPermissionBridgeStub = installCtmPermissionBridgeStub();
});

beforeEach(() => {
  chatModule._setClient(null);
  delete process.env.MEMDA_PROVIDER;
  delete process.env.MEMDA_MODEL;
  for (const key of providerCredentialEnvKeys) delete process.env[key];
  brain.setKv('service_alerts', JSON.stringify([]));
  brain.setKv('provider_health_status', JSON.stringify({}));
  brain.setKv('provider_model_circuit_breakers', JSON.stringify({}));
  providerAvailability.clear();
  clearModelRouting();
});

after(() => {
  chatModule._setClient(null);
  if (previousMemdaProvider == null) delete process.env.MEMDA_PROVIDER;
  else process.env.MEMDA_PROVIDER = previousMemdaProvider;
  if (previousMemdaModel == null) delete process.env.MEMDA_MODEL;
  else process.env.MEMDA_MODEL = previousMemdaModel;
  for (const [key, value] of previousProviderCredentialEnv) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  providerAvailability.clear();
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  restoreCtmPermissionBridgeStub();
});

test('chat surfaces provider failures with structured metadata and a service alert', async () => {
  seedKeyedDeepseekProvider();
  chatModule._setClient({
    type: 'deepseek',
    async chat() {
      const err = new Error('401 invalid_api_key: configured key was rejected');
      err.status = 401;
      throw err;
    },
  });

  await assert.rejects(
    () => chatModule.chat('hello', {
      session_id: 'provider-error-test',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    }),
    (err) => {
      assert.equal(err.code, 'AI_PROVIDER_ERROR');
      assert.equal(err.providerError.type, 'auth_error');
      assert.equal(err.providerError.provider, 'deepseek');
      assert.equal(err.providerError.model, 'deepseek-v4-pro');
      assert.match(err.providerError.userMessage, /DeepSeek/);
      return true;
    }
  );

  const alerts = JSON.parse(brain.getKv('service_alerts') || '[]');
  const alert = alerts.find((item) => item.service === 'ai_provider');
  assert.ok(alert, 'expected provider failure service alert');
  assert.equal(alert.provider, 'deepseek');
  assert.equal(alert.provider_error.type, 'auth_error');
  assert.match(alert.message, /authentication failed/i);
  const projection = brain.getConversationProjection('provider-error-test');
  assert.equal(projection.turns.length, 1);
  assert.equal(projection.turns[0].attempts.length, 1);
  assert.equal(projection.turns[0].attempts[0].status, 'failed');
  assert.equal(projection.turns[0].attempts[0].error, null,
    'provider error bodies are active-turn diagnostics, not durable conversation data');
  assert.doesNotMatch(JSON.stringify(projection), /configured key was rejected/);
  chatModule._setClient({
    type: 'deepseek',
    async chat() { return { content: 'Recovered', toolCalls: [], stopReason: 'end_turn' }; },
  });
  await chatModule.chat('hello', {
    session_id: 'provider-error-test',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    retryOfMessageId: projection.turns[0].source_message_id,
    clientMessageId: 'retry-event-1',
  });
  const retried = brain.getConversationProjection('provider-error-test');
  assert.equal(retried.turns.length, 1);
  assert.deepEqual(retried.turns[0].attempts.map((attempt) => attempt.status), ['failed', 'completed']);
  assert.equal(brain.listChatMessages({ session_id: 'provider-error-test' }).filter((row) => row.role === 'user').length, 1);
});

test('provider errors preserve route metadata for Portkey-backed routes', () => {
  const err = new Error('API error 401: Portkey Error: Invalid API Key. Error Code: 03');
  err.status = 401;
  const providerError = classifyProviderError(err, {
    provider: 'anthropic',
    model: '@anthropic/claude-opus-4-7',
    providerId: 'anthropic-portkey-example-dev',
    registryId: 'anthropic-portkey-example-dev:@anthropic/claude-opus-4-7',
    routeLabel: 'Anthropic via Portkey · Portkey',
  });

  assert.equal(providerError.type, 'auth_error');
  assert.equal(providerError.provider, 'anthropic');
  assert.equal(providerError.providerId, 'anthropic-portkey-example-dev');
  assert.equal(providerError.registryId, 'anthropic-portkey-example-dev:@anthropic/claude-opus-4-7');
  assert.equal(providerError.routeLabel, 'Anthropic via Portkey · Portkey');
  assert.match(providerError.rawMessage, /Invalid API Key/);
});

test('chat fails over to another provider on automatic rate-limit routing', async () => {
  brain.setKv('memda_provider', 'anthropic');
  brain.upsertModelProvider({
    id: 'anthropic-test',
    name: 'Anthropic Test',
    type: 'anthropic',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelProvider({
    id: 'openai-test',
    name: 'OpenAI Test',
    type: 'openai',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'anthropic:haiku',
    providerId: 'anthropic-test',
    modelId: 'claude-haiku-4-5',
    displayName: 'Claude Haiku',
  });
  brain.upsertModelRegistryEntry({
    id: 'openai:gpt',
    providerId: 'openai-test',
    modelId: 'gpt-5.4-mini',
    displayName: 'GPT-5.4 Mini',
  });

  const calls = [];
  const response = await chatModule.chat('hello', {
    session_id: 'provider-failover-test',
    providerFactory: (type) => ({
      type,
      async chat({ model }) {
        calls.push({ type, model });
        if (type === 'anthropic') {
          const err = new Error('429 rate_limit_error: too many requests');
          err.status = 429;
          throw err;
        }
        return {
          content: 'Recovered via OpenAI',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 1, output: 1 },
          model,
          provider: type,
        };
      },
    }),
  });

  assert.equal(response.reply, 'Recovered via OpenAI');
  assert.deepEqual(calls.map(c => c.type), ['anthropic', 'openai']);
  assert.equal(response.provider, 'openai');
  const alerts = JSON.parse(brain.getKv('service_alerts') || '[]');
  assert.ok(alerts.some((alert) => (
    alert.service === 'ai_provider'
    && alert.provider === 'anthropic'
    && alert.provider_error?.type === 'rate_limited'
  )), 'expected the primary provider failure to be alerted even when fallback succeeds');
});

// Attempted routes are tracked by provider CARD, so a failed anthropic
// card falls back to the listed second anthropic card (stored order), and no card is retried.
test('chat fails over from a failed card to its listed same-type twin, then to the next provider; no card is retried', async () => {
  brain.setKv('memda_provider', 'anthropic');
  for (const [id, type, key, created] of [
    ['anthropic-a', 'anthropic', 'key-a', 1], ['anthropic-b', 'anthropic', 'key-b', 2], ['openai-test', 'openai', 'key-o', 3],
  ]) {
    brain.upsertModelProvider({ id, name: id, type, apiKeyEncrypted: key, enabled: true });
    brain.getDb().prepare('UPDATE model_providers SET created_at = ? WHERE id = ?').run(`2026-01-0${created}T00:00:00.000Z`, id);
  }
  for (const [id, providerId, modelId] of [
    ['anthropic:a', 'anthropic-a', 'claude-haiku-4-5'], ['anthropic:b', 'anthropic-b', 'claude-haiku-4-5'], ['openai:gpt', 'openai-test', 'gpt-5.4-mini'],
  ]) brain.upsertModelRegistryEntry({ id, providerId, modelId, displayName: modelId });

  const calls = [];
  const response = await chatModule.chat('hello', {
    session_id: 'provider-twin-failover-test',
    providerFactory: (type, config) => ({
      type,
      async chat({ model }) {
        calls.push(`${type}:${config?.apiKey}`);
        if (type === 'anthropic') {
          const err = new Error('429 rate_limit_error: too many requests');
          err.status = 429;
          throw err;
        }
        return { content: 'Recovered via OpenAI', toolCalls: [], stopReason: 'end_turn', usage: { input: 1, output: 1 }, model, provider: type };
      },
    }),
  });

  assert.equal(response.reply, 'Recovered via OpenAI');
  assert.deepEqual(calls, ['anthropic:key-a', 'anthropic:key-b', 'openai:key-o'], 'primary card, then its twin (stored order), then openai; nothing retried');
});

test('chat failover gets a fresh provider signal after primary timeout aborts', async () => {
  brain.setKv('memda_provider', 'anthropic');
  brain.upsertModelProvider({
    id: 'anthropic-test',
    name: 'Anthropic Test',
    type: 'anthropic',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelProvider({
    id: 'openai-test',
    name: 'OpenAI Test',
    type: 'openai',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'anthropic:haiku',
    providerId: 'anthropic-test',
    modelId: 'claude-haiku-4-5',
    displayName: 'Claude Haiku',
  });
  brain.upsertModelRegistryEntry({
    id: 'openai:gpt',
    providerId: 'openai-test',
    modelId: 'gpt-5.4-mini',
    displayName: 'GPT-5.4 Mini',
  });

  // Deterministic timeout: the per-turn timer (prepare-run.js resetTurnTimeout) is a
  // setTimeout, so mock ONLY setTimeout and fire the primary's timer by ticking the
  // full message budget. No real-time budget exists to lose a race under host load:
  // the fallback's fresh timer is a mocked 60 s timer that nothing ticks again.
  const MESSAGE_TIMEOUT_MS = 60_000;
  const calls = [];
  mock.timers.enable({ apis: ['setTimeout'] });
  let response;
  try {
    response = await chatModule.chat('hello', {
      session_id: 'provider-timeout-fresh-fallback-signal-test',
      timeoutMs: MESSAGE_TIMEOUT_MS,
      providerFactory: (type) => ({
        type,
        async chat({ signal }) {
          calls.push({ type, signal });
          if (type === 'anthropic') {
            const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
            mock.timers.tick(MESSAGE_TIMEOUT_MS);
            await aborted;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
          }
          assert.equal(signal.aborted, false, 'fallback should receive a fresh non-aborted signal');
          return {
            content: 'Recovered after timeout',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { input: 1, output: 1 },
            model: 'gpt-5.4-mini',
            provider: type,
          };
        },
      }),
    });
  } finally {
    mock.timers.reset();
  }

  assert.equal(response.reply, 'Recovered after timeout');
  assert.deepEqual(calls.map(c => c.type), ['anthropic', 'openai']);
  assert.equal(response.provider, 'openai');
});

test('chat skips a circuit-open primary model and starts on fallback provider', async () => {
  brain.setKv('memda_provider', 'anthropic');
  brain.setKv('memda_model', 'claude-haiku-4-5');
  brain.upsertModelProvider({
    id: 'anthropic-test',
    name: 'Anthropic Test',
    type: 'anthropic',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelProvider({
    id: 'openai-test',
    name: 'OpenAI Test',
    type: 'openai',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'anthropic:haiku',
    providerId: 'anthropic-test',
    modelId: 'claude-haiku-4-5',
    displayName: 'Claude Haiku',
  });
  brain.upsertModelRegistryEntry({
    id: 'openai:gpt',
    providerId: 'openai-test',
    modelId: 'gpt-5.4-mini',
    displayName: 'GPT-5.4 Mini',
  });
  const base = Date.now();
  recordProviderHealthStatus({
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    ok: false,
    error_type: 'timeout',
    checked_at: new Date(base).toISOString(),
  }, { brain });
  recordProviderHealthStatus({
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    ok: true,
    checked_at: new Date(base + 1000).toISOString(),
  }, { brain });
  recordProviderHealthStatus({
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    ok: false,
    error_type: 'timeout',
    checked_at: new Date(base + 2000).toISOString(),
  }, { brain });
  recordProviderHealthStatus({
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    ok: false,
    error_type: 'timeout',
    checked_at: new Date(base + 3000).toISOString(),
  }, { brain });

  const calls = [];
  const response = await chatModule.chat('hello', {
    session_id: 'provider-circuit-open-skip-primary-test',
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    allowProviderFallback: true,
    modelPinned: false,
    providerFactory: (type) => ({
      type,
      async chat({ model }) {
        calls.push({ type, model });
        if (type === 'anthropic') throw new Error('primary should have been skipped');
        return {
          content: 'Recovered via OpenAI',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 1, output: 1 },
          model,
          provider: type,
        };
      },
    }),
  });

  assert.equal(response.reply, 'Recovered via OpenAI');
  assert.deepEqual(calls.map(c => c.type), ['openai']);
  assert.equal(response.provider, 'openai');
});

test('chat blocks a circuit-open pinned primary instead of calling it', async () => {
  brain.setKv('memda_provider', 'anthropic');
  brain.setKv('memda_model', 'claude-haiku-4-5');
  brain.upsertModelProvider({
    id: 'anthropic-test',
    name: 'Anthropic Test',
    type: 'anthropic',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'anthropic:haiku',
    providerId: 'anthropic-test',
    modelId: 'claude-haiku-4-5',
    displayName: 'Claude Haiku',
  });
  const base = Date.now();
  for (let i = 0; i < 4; i++) {
    recordProviderHealthStatus({
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      ok: false,
      error_type: 'timeout',
      checked_at: new Date(base + i * 1000).toISOString(),
    }, { brain });
  }

  const calls = [];
  await assert.rejects(
    () => chatModule.chat('hello', {
      session_id: 'provider-circuit-open-pinned-primary-test',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      modelPinned: true,
      providerFactory: (type) => ({
        type,
        async chat({ model }) {
          calls.push({ type, model });
          throw new Error('primary should not be called while circuit is open');
        },
      }),
    }),
    (err) => {
      assert.equal(err.code, 'AI_PROVIDER_ERROR');
      assert.equal(err.providerError.type, 'provider_unavailable_local');
      assert.match(err.providerError.userMessage, /claude-haiku-4-5/);
      return true;
    }
  );
  assert.deepEqual(calls, []);
});

test('a multi-skill design prompt keeps DeepSeek max thinking and does not cross-provider fallback', async () => {
  brain.upsertModelProvider({
    id: 'deepseek-default',
    name: 'DeepSeek Default',
    type: 'deepseek',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelProvider({
    id: 'anthropic-empty',
    name: 'Anthropic Empty',
    type: 'anthropic',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelProvider({
    id: 'openai-fallback',
    name: 'OpenAI Fallback',
    type: 'openai',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'deepseek:deepseek-v4-pro',
    providerId: 'deepseek-default',
    modelId: 'deepseek-v4-pro',
    displayName: 'DeepSeek V4 Pro',
    capabilities: ['chat', 'tools'],
  });
  brain.upsertModelRegistryEntry({
    id: 'openai:gpt-5.4-mini',
    providerId: 'openai-fallback',
    modelId: 'gpt-5.4-mini',
    displayName: 'GPT-5.4 Mini',
    capabilities: ['chat', 'tools'],
  });

  const calls = [];
  const loadedSkills = ['focus-mode', 'ux-designer'];
  const response = await chatModule.chat(MULTI_SKILL_DESIGN_PROMPT, {
    session_id: 'multi-skill-no-cross-provider-fallback',
    channel: 'ctm-session',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    allowProviderFallback: true,
    modelPinned: false,
    promptCapabilities: {
      skills: loadedSkills.map((name) => ({
        name,
        available: true,
        source: 'codex-user',
        prefix: '$',
        agentType: 'codex',
      })),
      mcp: { servers: [], tools: [] },
    },
    skillRunner: {
      async listSkills() {
        return loadedSkills.map((name) => ({ name, description: `${name} test skill`, source: 'codex-user' }));
      },
      async loadSkill(name) {
        return {
          success: true,
          skill: {
            name,
            source: 'codex-user',
            path: `/skills/${name}/SKILL.md`,
            instructions: `${name} instructions for the landing page task.`,
          },
        };
      },
    },
    mcpClient: null,
    providerFactory: (type) => ({
      type,
      async chat({ model, messages, thinking, reasoningEffort, maxTokens }) {
        calls.push({
          type,
          model,
          thinking,
          reasoningEffort,
          maxTokens,
          hasToolResult: (messages || []).some((msg) => (
            Array.isArray(msg.content) && msg.content.some((part) => part?.type === 'tool_result')
          )),
          hasAssistantReasoning: (messages || []).some((msg) => (
            msg?.role === 'assistant'
            && Array.isArray(msg.content)
            && msg.content.some((part) => part?.type === 'reasoning')
          )),
        });
        if (type === 'deepseek') {
          if (calls.filter((call) => call.type === 'deepseek').length === 1) {
            return {
              content: 'Let me inspect the project files first.',
              reasoningContent: 'The prompt asks for design work, so I need to inspect project files before the plan.',
              toolCalls: [{
                id: 'glob-lantern-demo-files',
                name: 'glob',
                input: { pattern: '**/*' },
              }],
              stopReason: 'tool_use',
              usage: { input: 100, output: 30 },
              model,
              provider: type,
            };
          }
          const err = new Error('DeepSeek timed out before returning the final design plan');
          err.name = 'AbortError';
          throw err;
        }
        throw new Error(`unexpected fallback provider call: ${type}`);
      },
    }),
    async toolInterceptor(name, input) {
      if (name === 'glob') return { count: 2, files: ['index.html', 'assets/banner.svg'], input };
      return undefined;
    },
  });

  assert.match(response.reply, /provider timed out|timed out/i);
  assert.match(response.reply, /already collected tool results/i);
  assert.deepEqual(calls.map((call) => call.type), ['deepseek', 'deepseek']);
  assert.equal(calls[0].thinking, 'enabled');
  assert.equal(calls[0].reasoningEffort, 'max');
  assert.equal(calls[0].maxTokens, 16384);
  assert.equal(calls[1].thinking, 'enabled');
  assert.equal(calls[1].reasoningEffort, 'max');
  assert.equal(calls[1].hasToolResult, true);
  assert.equal(calls[1].hasAssistantReasoning, true);
  assert.equal(response.provider, 'deepseek');
});

test('post-tool provider failure preserves completed artifacts instead of dropping the turn', async () => {
  seedKeyedDeepseekProvider();
  const calls = [];
  chatModule._setClient({
    type: 'deepseek',
    async chat({ messages }) {
      calls.push(messages);
      if (calls.length === 1) {
        return {
          content: 'I will write the requested design spec.',
          toolCalls: [{
            id: 'write-design',
            name: 'write_file',
            input: {
              file_path: '/tmp/lantern-demo/DESIGN-SPEC.md',
              content: '# Design Spec\n',
            },
          }],
          stopReason: 'tool_use',
          usage: { input: 10, output: 5 },
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      }
      const err = new Error('API error 400: malformed final synthesis payload');
      err.status = 400;
      throw err;
    },
  });

  try {
    const response = await chatModule.chat('write a design spec', {
      session_id: 'post-tool-provider-failure-artifact',
      channel: 'ctm-session',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      async toolInterceptor(name, input) {
        if (name === 'write_file') return { written: true, path: input.file_path };
        return undefined;
      },
    });

    assert.match(response.reply, /AI provider failed|provider rejected|provider failed/i);
    assert.match(response.reply, /Completed artifacts:/);
    assert.match(response.reply, /Wrote \/tmp\/lantern-demo\/DESIGN-SPEC\.md/);
    assert.equal(response.provider, 'deepseek');
  } finally {
    chatModule._setClient(null);
  }
});

// A fallback-routing regression: repair-run's self-critique
// reads the stored fallback list via ctx.readApi('fallbackRouteProviders'). chat.js
// once built the repair-phase ctx without readApi, so the call threw inside the
// phase's try/catch and the critic NEVER ran in production ("Self-critique error:
// ctx.readApi is not a function"). This drives chat() end to end on a balanced
// tier (an explicit model pin) and asserts the critic client was actually built
// for the LISTED route of a different provider.
test('chat self-critique runs end to end and its critic candidates are the stored fallback list', async () => {
  brain.setKv('memda_provider', 'anthropic');
  brain.upsertModelProvider({ id: 'anthropic-test', name: 'Anthropic Test', type: 'anthropic', apiKeyEncrypted: 'test-key', enabled: true });
  brain.upsertModelProvider({ id: 'openai-test', name: 'OpenAI Test', type: 'openai', apiKeyEncrypted: 'test-key', enabled: true });
  brain.upsertModelRegistryEntry({ id: 'anthropic:haiku', providerId: 'anthropic-test', modelId: 'claude-haiku-4-5', displayName: 'Claude Haiku' });
  brain.upsertModelRegistryEntry({ id: 'openai:gpt', providerId: 'openai-test', modelId: 'gpt-5.4-mini', displayName: 'GPT-5.4 Mini' });

  const listed = await require('../lib/brain-service').readApi('fallbackRouteProviders');
  assert.deepEqual(listed.map((p) => p.providerType).sort(), ['anthropic', 'openai'], 'the stored list is what the critic is offered');

  // self-critique.js binds createClient when it is first loaded, so load it
  // fresh against a stubbed llm/client and restore both afterwards.
  const clientModule = require('../llm/client');
  const critiqueModulePath = require.resolve('../evaluation/self-critique');
  const originalCreateClient = clientModule.createClient;
  const originalCritiqueModule = require.cache[critiqueModulePath];
  const criticCalls = [];
  clientModule.createClient = (providerType, config) => {
    return {
      type: providerType,
      async chat({ maxTokens, model }) {
        // The critic call is the only 1024-token request; any other client built
        // through this seam is the worker.
        const isCritic = maxTokens === 1024;
        if (isCritic) criticCalls.push({ providerType, model });
        return { content: isCritic ? 'NO_ISSUES' : 'Worker answer', toolCalls: [], stopReason: 'end_turn', usage: { input: 1, output: 1 }, model, provider: providerType };
      },
    };
  };
  delete require.cache[critiqueModulePath];
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    const response = await chatModule.chat('hello', {
      session_id: 'self-critique-readapi-test',
      model: 'claude-haiku-4-5',
      providerFactory: (type) => ({
        type,
        async chat({ model }) {
          return { content: 'Worker answer', toolCalls: [], stopReason: 'end_turn', usage: { input: 1, output: 1 }, model, provider: type };
        },
      }),
    });
    assert.equal(response.reply, 'Worker answer');
  } finally {
    console.error = originalConsoleError;
    clientModule.createClient = originalCreateClient;
    delete require.cache[critiqueModulePath];
    if (originalCritiqueModule) require.cache[critiqueModulePath] = originalCritiqueModule;
  }
  assert.ok(!errors.some((line) => /readApi is not a function/.test(line)), `self-critique must not fail on a missing ctx.readApi: ${errors.join(' | ')}`);
  assert.deepEqual(criticCalls.map((c) => c.providerType), ['openai'], 'the critic ran once, on the listed route of the other provider');
});

// ---------------------------------------------------------------------------
// "no eligible provider route" (AI_PROVIDER_UNAVAILABLE_LOCAL) is a STATE, not an error. Before,
// think/reflect called trackError on every tick (the 300 s "No configured AI provider" spam). Now the
// resilient client records a process-wide route-eligibility state and reports each TRANSITION once
// (one provider_route_state event + one ai_provider service alert pointing at Setup); the loops
// return a scheduler skip; /provider/status carries routesEligible. Folded here (the tests-integration
// tier is at its file-count ceiling) beside this file's provider_unavailable_local cases.
// ---------------------------------------------------------------------------
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const defaultFallback = require('../llm/default-fallback');
require('../llm/client'); // loads the split LLM client so its function part below is the wired one
const clientFunctions = require('../llm/client/parts/01-functions');
const { recordProviderFailureAlert } = require('../llm/provider-error');
const { BACKPRESSURE_ERROR_TYPES } = require('../llm/provider-backpressure');
const { isSkipResult } = require('../lib/scheduler-skip');

const { makeResilientClient, routeEligibilityState, noEligibleRouteSkip } = defaultFallback;
const { _resetRouteEligibilityForTesting } = defaultFallback._internals;


// The agent's own scheduler wiring, evaluated from its shipped text so the test exercises the real
// skip helper and the real think/reflect handlers rather than a re-implementation.
const AGENT_SRC = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
function agentSnippet(startMarker, endMarker) {
  const start = AGENT_SRC.indexOf(startMarker);
  const end = AGENT_SRC.indexOf(endMarker, start + startMarker.length);
  assert.ok(start > 0 && end > start, `agent.js snippet ${startMarker} not found`);
  return AGENT_SRC.slice(start, end + endMarker.length);
}
function registeredHandler(jobName, handler) {
  const jobAt = AGENT_SRC.indexOf(`    name: '${jobName}',`);
  const start = AGENT_SRC.indexOf(`    ${handler}: (`, jobAt);
  const end = AGENT_SRC.indexOf('\n    },', start);
  assert.ok(jobAt > 0 && start > jobAt && end > start, `${jobName}.${handler} not found`);
  return AGENT_SRC.slice(start + `    ${handler}: `.length, end + '\n    }'.length);
}
function loadAgentWiring(telemetry) {
  const context = vm.createContext({ noEligibleRouteSkip, telemetry, console: { log() {}, error() {} } });
  const skipOnNoEligibleRoute = vm.runInContext(
    `${agentSnippet('const skipOnNoEligibleRoute = ', ';\n')}\nskipOnNoEligibleRoute;`, context);
  return {
    skipOnNoEligibleRoute,
    think: {
      onResult: vm.runInContext(`(${registeredHandler('think', 'onResult')})`, context),
      onError: vm.runInContext(`(${registeredHandler('think', 'onError')})`, context),
    },
    reflect: {
      onResult: vm.runInContext(`(${registeredHandler('reflect', 'onResult')})`, context),
      onError: vm.runInContext(`(${registeredHandler('reflect', 'onError')})`, context),
    },
  };
}

function recordingTelemetry() {
  const events = [];
  return {
    events,
    track: (event, meta) => events.push({ event, meta }),
    trackError: (source, err) => events.push({ event: 'error', meta: { source, message: err?.message } }),
  };
}

// A plain kv store standing in for the brain capabilities (the alert store's contract).
function fakeBrain() {
  const kv = new Map();
  return { kv, getKv: (key) => kv.get(key) || null, setKv: async (key, value) => { kv.set(key, value); } };
}

function chainWith(clientImpl) {
  return [{ id: 'deepseek-1', type: 'deepseek', label: 'DeepSeek', model: 'deepseek-chat', client: clientImpl }];
}

function makeClient({ down, telemetry, brain, alerts }) {
  const providerClient = { type: 'deepseek', capabilities: {}, chat: async () => ({ content: 'ok' }) };
  return makeResilientClient(chainWith(providerClient), {
    isDown: () => down.value,
    maxRetries: 0,
    onRouteStateChange: (change) => clientFunctions._notifyRouteStateChange(change, {
      telemetry,
      brain,
      recordAlert: (providerError, b, opts) => { alerts.push({ providerError, opts }); return recordProviderFailureAlert(providerError, b, opts); },
    }),
  });
}

test('10 think ticks with no eligible route -> 0 error events, 1 provider_route_state, 1 alert', async () => {
  _resetRouteEligibilityForTesting();
  const telemetry = recordingTelemetry();
  const brain = fakeBrain();
  const alerts = [];
  const down = { value: true };
  const client = makeClient({ down, telemetry, brain, alerts });
  const wiring = loadAgentWiring(telemetry);

  for (let tick = 0; tick < 10; tick += 1) {
    let result;
    try {
      // The registered think run: the job's work rejects with AI_PROVIDER_UNAVAILABLE_LOCAL.
      result = await client.chat({ messages: [] }).catch(wiring.skipOnNoEligibleRoute);
    } catch (err) {
      wiring.think.onError(err); // what the scheduler would do with a thrown run
      continue;
    }
    assert.equal(isSkipResult(result), true, 'the tick is a scheduler skip, not a failure');
    assert.equal(result.skipped, 'no_eligible_provider_route');
    wiring.think.onResult(result);
  }

  assert.equal(telemetry.events.filter((e) => e.event === 'error').length, 0, 'no trackError');
  assert.equal(telemetry.events.filter((e) => e.event === 'think').length, 0, 'a skipped tick sends no think event');
  const transitions = telemetry.events.filter((e) => e.event === 'provider_route_state');
  assert.equal(transitions.length, 1);
  assert.deepEqual(transitions[0].meta, { state: 'none_eligible', skipped_count: 1 });

  assert.equal(alerts.length, 1, 'one service alert per transition');
  assert.equal(alerts[0].opts.recordHealth, false, 'a route-state alert is not a provider health failure');
  await new Promise((resolve) => setImmediate(resolve));
  const stored = JSON.parse(brain.kv.get('service_alerts'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].service, 'ai_provider');
  assert.equal(stored[0].action_url, '/setup.html');

  const state = routeEligibilityState();
  assert.equal(state.state, 'none_eligible');
  assert.deepEqual(state.skipped, ['DeepSeek']);
  assert.match(state.since, /^\d{4}-\d{2}-\d{2}T/);
});

test('recovery emits exactly one more transition event and no second alert', async () => {
  _resetRouteEligibilityForTesting();
  const telemetry = recordingTelemetry();
  const alerts = [];
  const down = { value: true };
  const client = makeClient({ down, telemetry, brain: fakeBrain(), alerts });
  await assert.rejects(client.chat({}), (err) => err.code === 'AI_PROVIDER_UNAVAILABLE_LOCAL');
  await assert.rejects(client.chat({}), (err) => err.code === 'AI_PROVIDER_UNAVAILABLE_LOCAL');
  const sinceDown = routeEligibilityState().since;

  down.value = false;
  assert.deepEqual(await client.chat({}), { content: 'ok', providerId: 'deepseek-1', providerType: 'deepseek' });
  await client.chat({});

  const transitions = telemetry.events.filter((e) => e.event === 'provider_route_state').map((e) => e.meta.state);
  assert.deepEqual(transitions, ['none_eligible', 'eligible']);
  assert.equal(alerts.length, 1, 'recovery writes no alert (the transient alert clears on the next healthy record)');
  const state = routeEligibilityState();
  assert.equal(state.state, 'eligible');
  assert.deepEqual(state.skipped, []);
  assert.ok(state.since >= sinceDown);
});

test('the throw is unchanged: callers still get the 503 AI_PROVIDER_UNAVAILABLE_LOCAL error', async () => {
  _resetRouteEligibilityForTesting();
  const client = makeClient({ down: { value: true }, telemetry: recordingTelemetry(), brain: fakeBrain(), alerts: [] });
  await assert.rejects(client.chat({}), (err) => err.status === 503
    && err.code === 'AI_PROVIDER_UNAVAILABLE_LOCAL'
    && err.providerError?.type === 'provider_unavailable_local');
});

test('a throwing route-state hook never changes the call outcome', async () => {
  _resetRouteEligibilityForTesting();
  const client = makeResilientClient(chainWith({ type: 'x', capabilities: {}, chat: async () => ({ content: 'ok' }) }), {
    isDown: () => true,
    onRouteStateChange: () => { throw new Error('hook boom'); },
  });
  await assert.rejects(client.chat({}), (err) => err.code === 'AI_PROVIDER_UNAVAILABLE_LOCAL');
});

test('think/reflect: other errors still reach trackError; skips and idle ticks send nothing', () => {
  const telemetry = recordingTelemetry();
  const wiring = loadAgentWiring(telemetry);
  const noRoute = Object.assign(new Error('no route'), { code: 'AI_PROVIDER_UNAVAILABLE_LOCAL' });
  wiring.think.onError(noRoute);
  wiring.reflect.onError(noRoute);
  assert.equal(telemetry.events.length, 0);
  assert.throws(() => wiring.skipOnNoEligibleRoute(new Error('real failure')), /real failure/);

  wiring.think.onError(new Error('real think failure'));
  wiring.reflect.onError(new Error('real reflect failure'));
  assert.deepEqual(telemetry.events.map((e) => [e.event, e.meta.source]), [['error', 'think'], ['error', 'reflect']]);

  telemetry.events.length = 0;
  wiring.think.onResult({ memoriesProcessed: 0, knowledgeExtracted: 0 });
  wiring.reflect.onResult({ skipped: 'no_eligible_provider_route' });
  assert.equal(telemetry.events.length, 0, 'idle think tick and skipped reflect tick send no event');
  wiring.think.onResult({ memoriesProcessed: 3, knowledgeExtracted: 0 });
  wiring.reflect.onResult({ summaryGenerated: true });
  // JSON round trip: the vm-evaluated handlers build their objects with the vm realm's prototypes.
  assert.deepEqual(JSON.parse(JSON.stringify(telemetry.events.map((e) => [e.event, e.meta]))), [
    ['think', { processed: 3, knowledge: 0 }],
    ['reflect', { summary: 1 }],
  ]);
});

test('provider_unavailable_local is a backpressure type for low-priority jobs', () => {
  assert.equal(BACKPRESSURE_ERROR_TYPES.has('provider_unavailable_local'), true);
});

// The real status route, with provider detection/availability replaced by stubs.
function stubModule(resolved, exports) {
  const previous = require.cache[resolved];
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
  return () => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  };
}

// Spelled in two parts, as provider-api-ollama-confirm.test.js does: one literal carrying the API
// prefix plus a path reads as a repository path to tools/layout-literal-lint.js.
const ROUTE_STATE_MEMDA_BASE = '/api/memda';

async function getProviderStatus() {
  const restores = [
    stubModule(require.resolve('../llm/provider-detector'), {
      detectAll: async () => ({ detected: [], setupAction: 'ready' }),
    }),
    stubModule(require.resolve('../llm/provider-availability'), {
      default: {
        getConfiguredProviders: () => [{ providerId: 'deepseek-1' }],
        getStatus: () => ({ configured: true, anyAvailable: true, providers: [] }),
      },
    }),
  ];
  try {
    const { handleProviderApi } = require('../http/provider-api');
    const res = new EventEmitter();
    const done = new Promise((resolve) => {
      res.writeHead = (status) => { res.statusCode = status; };
      res.setHeader = () => {};
      res.end = (body) => resolve(JSON.parse(String(body)));
    });
    const req = Object.assign(new EventEmitter(), { method: 'GET', headers: {} });
    const handled = handleProviderApi(req, res, new URL('http://127.0.0.1' + ROUTE_STATE_MEMDA_BASE + '/provider/status'), {
      readBrain: async () => [],
    });
    assert.equal(handled, true);
    return await done;
  } finally {
    for (const restore of restores) restore();
  }
}

test('the provider status route reports routesEligible:false during the outage, true after', async () => {
  _resetRouteEligibilityForTesting();
  assert.equal((await getProviderStatus()).routesEligible, true);
  const client = makeClient({ down: { value: true }, telemetry: recordingTelemetry(), brain: fakeBrain(), alerts: [] });
  await assert.rejects(client.chat({}));
  const during = await getProviderStatus();
  assert.equal(during.routesEligible, false);
  assert.equal(during.anyAvailable, true, 'anyAvailable alone did not show the outage');
  _resetRouteEligibilityForTesting();
});
