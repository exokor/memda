'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { recordProviderHealthStatus } = require('../llm/provider-health-state');
const { shouldSkipLowPriorityLlmJob } = require('../llm/provider-backpressure');

function fakeBrain() {
  const kv = new Map();
  return {
    getKv(key) {
      return kv.get(key) || '';
    },
    setKv(key, value) {
      kv.set(key, value);
    },
  };
}

test('provider backpressure skips low-priority LLM jobs when every recent route is unhealthy', () => {
  const brain = fakeBrain();
  const nowMs = Date.parse('2026-06-17T12:00:00.000Z');
  recordProviderHealthStatus({
    provider: 'ollama',
    model: 'gemma4:e4b',
    ok: false,
    error_type: 'provider_unavailable',
    error: 'maximum pending requests exceeded',
    checked_at: new Date(nowMs - 10_000).toISOString(),
  }, { brain });

  const decision = shouldSkipLowPriorityLlmJob({ jobName: 'skills', brain, nowMs, maxAgeMs: 60_000 });
  assert.equal(decision.skip, true);
  assert.equal(decision.reason, 'provider-backpressure');
  assert.equal(decision.provider, 'ollama');
  assert.equal(decision.error_type, 'provider_unavailable');
});

test('provider backpressure keeps low-priority jobs runnable when a healthy route is recent', () => {
  const brain = fakeBrain();
  const nowMs = Date.parse('2026-06-17T12:00:00.000Z');
  recordProviderHealthStatus({
    provider: 'ollama',
    model: 'gemma4:e4b',
    ok: false,
    error_type: 'timeout',
    checked_at: new Date(nowMs - 10_000).toISOString(),
  }, { brain });
  recordProviderHealthStatus({
    provider: 'openai',
    model: 'gpt-5.5',
    ok: true,
    checked_at: new Date(nowMs - 5_000).toISOString(),
  }, { brain, clearTransientAlerts: false });

  const decision = shouldSkipLowPriorityLlmJob({ jobName: 'skills', brain, nowMs, maxAgeMs: 60_000 });
  assert.equal(decision.skip, false);
  assert.equal(decision.reason, 'healthy_route_available');
});

test('provider backpressure keeps low-priority jobs runnable when persisted fallback route is unused', () => {
  const brain = {
    ...fakeBrain(),
    getModelRoutingPolicy() {
      return {
        policy: {
          id: 'default',
          mode: 'smart',
          cli_tail: 1,
          finalization_fallback: 1,
          last_generated_at: '2026-06-17T11:59:00.000Z',
          last_effective_at: '2026-06-17T11:59:00.000Z',
          seeded_at: '2026-06-17T11:59:00.000Z',
        },
        routes: {
          effective: [
            {
              provider_type: 'ollama',
              runtime_type: 'ollama',
              provider_name: 'Ollama Local',
              model: 'gemma4:e4b',
              role: 'primary',
              source: 'provider-card',
            },
            {
              provider_type: 'openai',
              runtime_type: 'openai',
              provider_name: 'OpenAI',
              model: 'gpt-5.5',
              role: 'fallback',
              source: 'provider-card',
            },
          ],
        },
      };
    },
  };
  const nowMs = Date.parse('2026-06-17T12:00:00.000Z');
  recordProviderHealthStatus({
    provider: 'ollama',
    model: 'gemma4:e4b',
    ok: false,
    error_type: 'provider_unavailable',
    checked_at: new Date(nowMs - 10_000).toISOString(),
  }, { brain });

  const decision = shouldSkipLowPriorityLlmJob({ jobName: 'skills', brain, nowMs, maxAgeMs: 60_000 });
  assert.equal(decision.skip, false);
  assert.equal(decision.reason, 'fallback_route_available');
});

// hasUsableFallbackRoute must read the stored route list itself
// (getFallbackRoutes), not the old circuit-relabelled chain — a listed route
// whose provider card is disabled is skipped at read time, so it can
// never count as a usable fallback.
test('provider backpressure fallback check reads the stored route list — a disabled listed route does not count', () => {
  const brain = {
    ...fakeBrain(),
    getModelRoutingPolicy() {
      return {
        policy: { id: 'default', mode: 'smart', cli_tail: 1, seeded_at: '2026-06-17T11:59:00.000Z' },
        routes: {
          effective: [
            { provider_id: 'ollama-local', runtime_type: 'ollama', model_id: 'gemma4:e4b', role: 'primary' },
            { provider_id: 'openai-default', runtime_type: 'openai', model_id: 'gpt-5.5', role: 'fallback' },
          ],
        },
      };
    },
    getModelProvider(id) {
      if (id === 'ollama-local') return { id, enabled: 1 };
      if (id === 'openai-default') return { id, enabled: 0 }; // disabled card — skip
      return null;
    },
  };
  const nowMs = Date.parse('2026-06-17T12:00:00.000Z');
  recordProviderHealthStatus({
    provider: 'ollama',
    model: 'gemma4:e4b',
    ok: false,
    error_type: 'provider_unavailable',
    checked_at: new Date(nowMs - 10_000).toISOString(),
  }, { brain });

  const decision = shouldSkipLowPriorityLlmJob({ jobName: 'skills', brain, nowMs, maxAgeMs: 60_000 });
  assert.equal(decision.skip, true, 'the only listed fallback route is disabled, so there is nothing usable to fall back to');
  assert.equal(decision.reason, 'provider-backpressure');
});

test('provider backpressure ignores foreground and stale health states', () => {
  const brain = fakeBrain();
  const nowMs = Date.parse('2026-06-17T12:00:00.000Z');
  recordProviderHealthStatus({
    provider: 'ollama',
    model: 'gemma4:e4b',
    ok: false,
    error_type: 'provider_unavailable',
    checked_at: new Date(nowMs - 10 * 60 * 1000).toISOString(),
  }, { brain });

  assert.equal(shouldSkipLowPriorityLlmJob({ jobName: 'ingest', brain, nowMs, maxAgeMs: 60_000 }).skip, false);
  assert.equal(shouldSkipLowPriorityLlmJob({ jobName: 'skills', brain, nowMs, maxAgeMs: 60_000 }).skip, false);
});

test('the daily note-maintenance job is a low-priority LLM job', () => {
  const brain = fakeBrain();
  const nowMs = Date.parse('2026-06-17T12:00:00.000Z');
  recordProviderHealthStatus({
    provider: 'ollama',
    model: 'gemma4:e4b',
    ok: false,
    error_type: 'provider_unavailable',
    error: 'maximum pending requests exceeded',
    checked_at: new Date(nowMs - 10_000).toISOString(),
  }, { brain });
  const decision = shouldSkipLowPriorityLlmJob({ jobName: 'note-maintenance', brain, nowMs, maxAgeMs: 60_000 });
  assert.equal(decision.skip, true);
  assert.equal(decision.reason, 'provider-backpressure');
});
