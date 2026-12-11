'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { buildServiceHealth } = require('../lib/service-health');
// Service health: the phone banner and the view controls.
const providerStatus = require('../lib/health/parts/01-provider-status');
const alertStore = require('../lib/service-alert-store');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-22T12:00:00.000Z');

function fakeBrain() {
  let value = '';
  return { getKv: () => value, setKv: (_key, next) => { value = next; } };
}

function authRow(createdAt) {
  return {
    id: `ai_provider:anthropic:auth_error:${createdAt}`,
    service: 'ai_provider',
    type: 'ai_provider:anthropic:auth_error',
    provider: 'anthropic',
    model: 'claude',
    message: 'anthropic error: invalid x-api-key',
    provider_error: {
      type: 'auth_error',
      title: 'AI provider authentication failed',
      userMessage: 'anthropic error: invalid x-api-key',
      provider: 'anthropic',
      model: 'claude',
    },
    created_at: createdAt,
  };
}

test('service health promotes recent active provider issue and demotes other provider history', () => {
  const nowMs = Date.parse('2026-05-19T23:30:00.000Z');
  const health = buildServiceHealth([
    {
      id: 'ai_provider:openai:quota:old',
      service: 'ai_provider',
      type: 'ai_provider:openai:quota',
      provider: 'openai',
      model: 'gpt-5.5',
      message: 'OpenAI quota exhausted.',
      provider_error: {
        type: 'quota_exhausted',
        title: 'AI provider quota exhausted',
        userMessage: 'OpenAI quota exhausted.',
        provider: 'openai',
        model: 'gpt-5.5',
      },
      created_at: '2026-05-19T19:27:03.000Z',
    },
    {
      id: 'ai_provider:deepseek:timeout:latest',
      service: 'ai_provider',
      type: 'ai_provider:deepseek:timeout',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      message: 'DeepSeek timed out.',
      provider_error: {
        type: 'timeout',
        title: 'AI provider timed out',
        userMessage: 'DeepSeek timed out.',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      },
      created_at: '2026-05-19T22:59:15.000Z',
    },
  ], {
    activeProvider: 'deepseek',
    activeModel: 'deepseek-v4-pro',
    nowMs,
  });

  assert.equal(health.level, 'error');
  assert.equal(health.current_issue.id, 'ai_provider:deepseek:timeout:latest');
  assert.equal(health.provider_history.length, 1);
  assert.equal(health.provider_history[0].provider, 'openai');
});

test('service health does not treat stale transient provider timeout as current blocker', () => {
  const nowMs = Date.parse('2026-05-19T23:30:00.000Z');
  const health = buildServiceHealth([
    {
      id: 'ai_provider:deepseek:timeout:stale',
      service: 'ai_provider',
      type: 'ai_provider:deepseek:timeout',
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      message: 'DeepSeek timed out yesterday.',
      provider_error: {
        type: 'timeout',
        title: 'AI provider timed out',
        userMessage: 'DeepSeek timed out yesterday.',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      },
      created_at: '2026-05-18T22:00:00.000Z',
    },
  ], {
    activeProvider: 'deepseek',
    activeModel: 'deepseek-v4-pro',
    nowMs,
  });

  assert.equal(health.level, 'info');
  assert.equal(health.current_issue, null);
  assert.equal(health.provider_history.length, 1);
});

test('service health demotes transient provider timeout after matching healthy probe', () => {
  const nowMs = Date.parse('2026-05-19T23:30:00.000Z');
  const health = buildServiceHealth([
    {
      id: 'ai_provider:ollama:timeout:recent',
      service: 'ai_provider',
      type: 'ai_provider:ollama:timeout',
      provider: 'ollama',
      model: 'gemma4:e4b',
      message: 'Ollama timed out.',
      provider_error: {
        type: 'timeout',
        title: 'AI provider timed out',
        userMessage: 'Ollama timed out.',
        provider: 'ollama',
        model: 'gemma4:e4b',
      },
      created_at: '2026-05-19T23:20:00.000Z',
    },
  ], {
    activeProvider: 'ollama',
    activeModel: 'gemma4:e4b',
    providerStatus: {
      provider: 'ollama',
      model: 'gemma4:e4b',
      ok: true,
      source: 'model-admin-test',
      checked_at: '2026-05-19T23:29:00.000Z',
    },
    nowMs,
  });

  assert.equal(health.level, 'info');
  assert.equal(health.current_issue, null);
  assert.equal(health.provider_status.ok, true);
  assert.equal(health.provider_history.length, 1);
});

test('service health keeps sticky auth provider issue current even after probe status', () => {
  const nowMs = Date.parse('2026-05-19T23:30:00.000Z');
  const health = buildServiceHealth([
    {
      id: 'ai_provider:openai:auth:recent',
      service: 'ai_provider',
      type: 'ai_provider:openai:auth',
      provider: 'openai',
      model: 'gpt-5.5',
      message: 'OpenAI authentication failed.',
      provider_error: {
        type: 'auth_error',
        title: 'AI provider authentication failed',
        userMessage: 'OpenAI authentication failed.',
        provider: 'openai',
        model: 'gpt-5.5',
      },
      created_at: '2026-05-19T23:20:00.000Z',
    },
  ], {
    activeProvider: 'openai',
    activeModel: 'gpt-5.5',
    providerStatus: {
      provider: 'openai',
      model: 'gpt-5.5',
      ok: true,
      source: 'model-admin-test',
      checked_at: '2026-05-19T23:29:00.000Z',
    },
    nowMs,
  });

  assert.equal(health.level, 'error');
  assert.equal(health.current_issue.id, 'ai_provider:openai:auth:recent');
});

test('service health exposes failed provider probe as a dismissible current issue', () => {
  const nowMs = Date.parse('2026-05-19T23:30:00.000Z');
  const health = buildServiceHealth([], {
    activeProvider: 'ollama',
    activeModel: 'gemma4:e4b',
    providerStatus: {
      provider: 'ollama',
      model: 'gemma4:e4b',
      ok: false,
      source: 'model-admin-test',
      error: 'This operation was aborted',
      checked_at: '2026-05-19T23:29:00.000Z',
    },
    nowMs,
  });

  assert.equal(health.level, 'warning');
  assert.equal(health.counts.total, 0);
  assert.equal(health.counts.current, 1);
  assert.equal(health.current_issue.id, 'provider_status:ollama:gemma4%3Ae4b');
  assert.equal(health.current_issue.title, 'Provider probe failed');
  assert.equal(health.current_issue.message, 'This operation was aborted');
});

test('service health separates disabled skills from integration alerts', () => {
  const health = buildServiceHealth([
    {
      id: 'mcp-scan:skill_disabled:1',
      service: 'mcp-scan',
      type: 'skill_disabled',
      message: 'Skill "mcp-scan" disabled after repeated failures.',
      created_at: '2026-04-27T07:22:57.000Z',
    },
    {
      id: 'gws:auth_expired:1',
      service: 'gws',
      type: 'auth_expired',
      message: 'Google account user@example.com needs reconnection.',
      action: 'gws_reauth',
      action_label: 'Reconnect',
      created_at: '2026-05-19T18:00:00.000Z',
    },
  ], {
    activeProvider: 'deepseek',
    activeModel: 'deepseek-v4-pro',
    nowMs: Date.parse('2026-05-19T23:30:00.000Z'),
  });

  assert.equal(health.level, 'warning');
  assert.equal(health.disabled_skills.length, 1);
  assert.equal(health.disabled_skills[0].skill, 'mcp-scan');
  assert.equal(health.integration_alerts.length, 1);
});

test('isCurrentProviderIssue takes an age window: inside it is current, older than it is not', () => {
  const opts = { activeProvider: 'anthropic', activeModel: 'claude' };
  const at = (ms) => new Date(ms).toISOString();

  assert.equal(providerStatus.isCurrentProviderIssue(authRow(at(NOW - DAY)), opts, NOW), true, 'one day old is current');
  assert.equal(providerStatus.isCurrentProviderIssue(authRow(at(NOW - 8 * DAY)), opts, NOW), false, 'eight days old is stale');
  assert.equal(providerStatus.isCurrentProviderIssue(authRow('2026-07-20T00:00:00.000Z'), opts, NOW), false, 'a four-month-old row cannot supply the title');

  // Boundaries: exactly 7 d is inside the window, 7 d + 1 ms is not.
  const window = providerStatus.PROVIDER_ISSUE_TITLE_MAX_AGE_MS;
  assert.equal(window, 7 * DAY, 'the default title window is 7 days');
  assert.equal(providerStatus.isCurrentProviderIssue(authRow(at(NOW - window)), opts, NOW), true, 'exactly 7 d');
  assert.equal(providerStatus.isCurrentProviderIssue(authRow(at(NOW - window - 1)), opts, NOW), false, '7 d + 1 ms');

  // An unparseable or missing created_at cannot be proven stale, so the row stays eligible.
  assert.equal(providerStatus.isCurrentProviderIssue(authRow('not-a-date'), opts, NOW), true, 'unparseable created_at');
  assert.equal(providerStatus.isCurrentProviderIssue(authRow(''), opts, NOW), true, 'missing created_at');

  // The window is overridable per call.
  assert.equal(providerStatus.isCurrentProviderIssue(authRow(at(NOW - 8 * DAY)), { ...opts, maxAgeMs: 30 * DAY }, NOW), true);
});

test('a stale-only provider list never headlines the summary', () => {
  const health = buildServiceHealth([authRow('2026-07-20T00:00:00.000Z')], {
    activeProvider: 'anthropic',
    activeModel: 'claude',
    nowMs: NOW,
  });

  assert.equal(health.current_issue, null, 'the four-month-old auth row is not current');
  assert.match(health.title, /^Memda services/, 'the title falls back to the generic surface');
  assert.doesNotMatch(health.title, /authentication/i);
  // The record is never deleted: it stays in the body history, it just is not promoted.
  assert.equal(health.provider_history.length, 1, 'the row stays in the body history');
  assert.equal(health.counts.provider_history, 0, 'but it is not promoted into the summary counts');
});

test('summaryEligible drops a >30-day row from the summary while the store keeps it', async () => {
  const at = (ms) => new Date(ms).toISOString();
  const max = alertStore.SUMMARY_MAX_AGE_MS;
  assert.equal(max, 30 * DAY, 'the summary window is 30 days');

  assert.equal(alertStore.summaryEligible({ created_at: at(NOW - 120 * DAY) }, NOW), false, 'a 120-day-old row is out');
  assert.equal(alertStore.summaryEligible({ created_at: at(NOW - DAY) }, NOW), true, 'a one-day-old row is in');
  assert.equal(alertStore.summaryEligible({ created_at: at(NOW - max) }, NOW), true, 'exactly 30 d is inside');
  assert.equal(alertStore.summaryEligible({ created_at: at(NOW - max - 1) }, NOW), false, '30 d + 1 ms is out');
  assert.equal(alertStore.summaryEligible({ created_at: 'not-a-date' }, NOW), true, 'an unparseable created_at cannot be proven stale');
  assert.equal(alertStore.summaryEligible({}, NOW), true, 'a row with no created_at stays eligible');

  // Through the store path: the record is written, is still returned by getServiceAlerts, and is
  // only dropped from the summary — never deleted.
  const brain = fakeBrain();
  await alertStore.addServiceAlert(brain, {
    service: 'ai_provider', type: 'auth_error', message: 'anthropic error: invalid x-api-key',
  }, { now: () => NOW - 120 * DAY });
  const stored = alertStore.getServiceAlerts(brain);
  assert.equal(stored.length, 1, 'the record is still in the store');
  assert.equal(alertStore.summaryEligible(stored[0], NOW), false, 'but it is dropped from the summary');

  const health = buildServiceHealth(stored, { activeProvider: 'anthropic', activeModel: 'claude', nowMs: NOW });
  assert.equal(health.counts.provider_history, 0, 'not counted in the summary');
  assert.equal(health.provider_history.length, 1, 'still present in the body list');
});
