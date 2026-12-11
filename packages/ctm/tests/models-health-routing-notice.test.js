'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  currentDefaultProviderType,
  normalizeRoutingProviderType,
  providerTaskOverrideScopes,
  routingNoticeFromProviderType,
  sanitizeModelsHealthRoutingNotice,
} = require('../lib/models-health-routing-notice');

describe('models health routing notice sanitizer', () => {
  it('normalizes runtime provider display names and route ids', () => {
    assert.equal(normalizeRoutingProviderType('Ollama (Local)'), 'ollama');
    assert.equal(normalizeRoutingProviderType('Google Gemini'), 'google');
    assert.equal(normalizeRoutingProviderType('deepseek-default'), 'deepseek');
  });

  it('normalizes current default provider from Memda status', () => {
    assert.equal(currentDefaultProviderType({ memda_provider: 'Ollama (Local)' }, {}), 'ollama');
    assert.equal(currentDefaultProviderType({ default_provider: 'DeepSeek' }, {}), 'deepseek');
  });

  it('normalizes the failed provider from a Memda fallback notice', () => {
    assert.equal(
      routingNoticeFromProviderType({ from: { type: 'deepseek' } }),
      'deepseek',
    );
  });

  it('finds task override scopes for a provider', () => {
    assert.deepEqual(
      providerTaskOverrideScopes({
        defaults: [
          { task_type: 'chat', provider_type: 'deepseek', model_registry_id: 'deepseek-default:deepseek-v4-pro' },
          { task_type: 'embeddings', provider_type: 'ollama', model_registry_id: 'ollama-local:gemma4:e4b' },
        ],
      }, 'deepseek-default'),
      ['chat'],
    );
  });

  it('suppresses stale fallback notices after the CTM default provider changes', () => {
    const health = {
      providers: {},
      routingNotice: {
        kind: 'fallback',
        severity: 'warning',
        from: { id: 'deepseek-default', type: 'deepseek' },
        message: 'Default provider "deepseek" is unreachable.',
      },
    };
    const sanitized = sanitizeModelsHealthRoutingNotice(health, { memda_provider: 'ollama' }, {});

    assert.equal(sanitized.routingNotice, undefined);
    assert.deepEqual(sanitized.routingNoticeSuppressed, {
      reason: 'stale_default_provider',
      stale_provider: 'deepseek',
      current_provider: 'ollama',
    });
  });

  it('keeps and rewords fallback notices for task overrides after the default changes', () => {
    const health = {
      providers: {},
      routingNotice: {
        kind: 'fallback',
        severity: 'warning',
        from: { id: 'deepseek-default', type: 'deepseek' },
        to: { id: 'openrouter-portkey', label: 'OpenRouter via Portkey catalog' },
        message: 'Default provider "deepseek" is unreachable.',
      },
    };
    const sanitized = sanitizeModelsHealthRoutingNotice(
      health,
      { memda_provider: 'ollama' },
      {},
      {
        defaults: [
          { task_type: 'chat', provider_type: 'deepseek', model_registry_id: 'deepseek-default:deepseek-v4-pro' },
        ],
      },
    );

    assert.equal(sanitized.routingNotice.scope, 'task_override');
    assert.deepEqual(sanitized.routingNotice.task_types, ['chat']);
    assert.equal(
      sanitized.routingNotice.message,
      'Chat task override provider "DeepSeek" is unreachable — answering via "OpenRouter via Portkey catalog" until it recovers.',
    );
  });

  it('keeps current fallback notices for the active default provider', () => {
    const health = {
      routingNotice: {
        kind: 'fallback',
        from: { id: 'deepseek-default', type: 'deepseek' },
      },
    };

    assert.equal(
      sanitizeModelsHealthRoutingNotice(health, { memda_provider: 'deepseek' }, {}).routingNotice,
      health.routingNotice,
    );
  });

  it('keeps all-providers-unreachable notices', () => {
    const health = {
      routingNotice: {
        kind: 'unreachable',
        severity: 'error',
        message: 'Every AI provider is unreachable.',
      },
    };

    assert.equal(
      sanitizeModelsHealthRoutingNotice(health, { memda_provider: 'ollama' }, {}).routingNotice,
      health.routingNotice,
    );
  });
});
