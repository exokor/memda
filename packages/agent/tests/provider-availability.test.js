'use strict';
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');

describe('ProviderAvailability', () => {
  let ProviderAvailability, pa;

  beforeEach(() => {
    ({ ProviderAvailability } = require('../llm/provider-availability'));
    pa = new ProviderAvailability();
  });

  describe('registerProvider', () => {
    it('creates state with unknown status', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-test' });
      const state = pa.getProviderState('claude');
      assert.strictEqual(state.status, 'unknown');
      assert.strictEqual(state.consecutiveFailures, 0);
      assert.strictEqual(state.lastCheck, 0);
      assert.strictEqual(state.backoffMs, 60000);
      assert.strictEqual(state.lastError, null);
    });

    it('registers multiple providers', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.registerProvider({ providerId: 'gpt', providerType: 'openai' });
      pa.registerProvider({ providerId: 'gemini', providerType: 'google' });
      assert.strictEqual(pa.getConfiguredProviders().length, 3);
    });
  });

  describe('isAnyProviderAvailable', () => {
    it('returns false when no providers registered', () => {
      assert.strictEqual(pa.isAnyProviderAvailable(), false);
    });

    it('returns true when at least one provider is not unhealthy (unknown counts)', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      assert.strictEqual(pa.isAnyProviderAvailable(), true);
    });

    it('returns false when all providers are unhealthy', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.registerProvider({ providerId: 'gpt', providerType: 'openai' });
      // Make both unhealthy (2 consecutive failures each)
      pa.recordFailure('claude', 'err1');
      pa.recordFailure('claude', 'err2');
      pa.recordFailure('gpt', 'err1');
      pa.recordFailure('gpt', 'err2');
      assert.strictEqual(pa.isAnyProviderAvailable(), false);
    });
  });

  describe('circuit breaker transitions', () => {
    it('unknown -> healthy on success', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      assert.strictEqual(pa.getProviderState('claude').status, 'unknown');
      pa.recordSuccess('claude');
      assert.strictEqual(pa.getProviderState('claude').status, 'healthy');
    });

    it('healthy -> still healthy after 1 failure (needs 2)', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordSuccess('claude');
      assert.strictEqual(pa.getProviderState('claude').status, 'healthy');
      pa.recordFailure('claude', 'timeout');
      assert.strictEqual(pa.getProviderState('claude').status, 'healthy');
      assert.strictEqual(pa.getProviderState('claude').consecutiveFailures, 1);
    });

    it('healthy -> unhealthy after 2 consecutive failures', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordSuccess('claude');
      pa.recordFailure('claude', 'err1');
      pa.recordFailure('claude', 'err2');
      assert.strictEqual(pa.getProviderState('claude').status, 'unhealthy');
    });

    it('unhealthy -> healthy after 1 success, resets backoff', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordFailure('claude', 'err1');
      pa.recordFailure('claude', 'err2');
      assert.strictEqual(pa.getProviderState('claude').status, 'unhealthy');
      const backoffBefore = pa.getProviderState('claude').backoffMs;
      assert.ok(backoffBefore > 60000); // backoff was doubled
      pa.recordSuccess('claude');
      assert.strictEqual(pa.getProviderState('claude').status, 'healthy');
      assert.strictEqual(pa.getProviderState('claude').backoffMs, 60000);
    });

    it('consecutiveFailures reset to 0 on success', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordFailure('claude', 'err1');
      assert.strictEqual(pa.getProviderState('claude').consecutiveFailures, 1);
      pa.recordSuccess('claude');
      assert.strictEqual(pa.getProviderState('claude').consecutiveFailures, 0);
    });
  });

  describe('staleness', () => {
    it('fresh check is not stale', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordSuccess('claude');
      assert.strictEqual(pa.isStale('claude'), false);
    });

    it('old check is stale', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      // Manually set lastCheck to 2 minutes ago
      const state = pa.getProviderState('claude');
      state.lastCheck = Date.now() - 120000;
      assert.strictEqual(pa.isStale('claude'), true);
    });

    it('unhealthy provider uses backoff threshold, not 60s', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordFailure('claude', 'err1');
      pa.recordFailure('claude', 'err2');
      assert.strictEqual(pa.getProviderState('claude').status, 'unhealthy');
      // backoffMs should be 120000 (60000 * 2)
      const state = pa.getProviderState('claude');
      assert.strictEqual(state.backoffMs, 120000);
      // Set lastCheck to 90 seconds ago - within backoff window (120s), so not stale
      state.lastCheck = Date.now() - 90000;
      assert.strictEqual(pa.isStale('claude'), false);
      // Set lastCheck to 130 seconds ago - outside backoff window, so stale
      state.lastCheck = Date.now() - 130000;
      assert.strictEqual(pa.isStale('claude'), true);
    });
  });

  describe('ensureFresh', () => {
    it('probe that returns true makes provider healthy', async () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      const probeFn = async () => true;
      await pa.ensureFresh('claude', probeFn);
      assert.strictEqual(pa.getProviderState('claude').status, 'healthy');
    });

    it('probe that throws records failure', async () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      const probeFn = async () => { throw new Error('connection refused'); };
      await pa.ensureFresh('claude', probeFn);
      assert.strictEqual(pa.getProviderState('claude').consecutiveFailures, 1);
    });

    it('deduplicates concurrent probes (fires only one)', async () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      let probeCount = 0;
      const probeFn = async () => {
        probeCount++;
        await new Promise(r => setImmediate(r));
        return true;
      };
      // Fire 3 concurrent ensureFresh calls
      await Promise.all([
        pa.ensureFresh('claude', probeFn),
        pa.ensureFresh('claude', probeFn),
        pa.ensureFresh('claude', probeFn),
      ]);
      assert.strictEqual(probeCount, 1);
      assert.strictEqual(pa.getProviderState('claude').status, 'healthy');
    });

    it('skips probe if provider is fresh', async () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordSuccess('claude'); // makes it fresh
      let probeCount = 0;
      const probeFn = async () => { probeCount++; return true; };
      await pa.ensureFresh('claude', probeFn);
      assert.strictEqual(probeCount, 0);
    });
  });

  describe('getStatus', () => {
    it('returns correct structure', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordSuccess('claude');
      const status = pa.getStatus();
      assert.strictEqual(status.configured, true);
      assert.strictEqual(status.anyAvailable, true);
      assert.ok(Array.isArray(status.providers));
      assert.strictEqual(status.providers.length, 1);
      assert.strictEqual(status.providers[0].providerId, 'claude');
    });

    it('never carries a provider key (the API view the provider-status route returns)', () => {
      pa.registerProvider({ providerId: 'keyed', providerType: 'openai', apiKey: 'sk-test-status-0000000000wxyz' });
      pa.registerProvider({ providerId: 'keyless', providerType: 'ollama' });
      const status = pa.getStatus();
      assert.equal(JSON.stringify(status).includes('sk-test-status-0000000000wxyz'), false, 'the key never reaches the response');
      const keyed = status.providers.find((p) => p.providerId === 'keyed');
      assert.equal('apiKey' in keyed, false);
      assert.equal(keyed.hasKey, true);
      assert.equal(status.providers.find((p) => p.providerId === 'keyless').hasKey, false);
      assert.equal(pa.getConfiguredProviders().find((p) => p.providerId === 'keyed').apiKey, 'sk-test-status-0000000000wxyz', 'in-process callers keep the key');
    });

    it('returns configured false when empty', () => {
      const status = pa.getStatus();
      assert.strictEqual(status.configured, false);
      assert.strictEqual(status.anyAvailable, false);
      assert.strictEqual(status.providers.length, 0);
    });
  });

  describe('getAvailableProviders', () => {
    it('excludes unhealthy providers', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.registerProvider({ providerId: 'gpt', providerType: 'openai' });
      pa.recordSuccess('claude');
      pa.recordFailure('gpt', 'err1');
      pa.recordFailure('gpt', 'err2');
      const available = pa.getAvailableProviders();
      assert.strictEqual(available.length, 1);
      assert.strictEqual(available[0].providerId, 'claude');
    });
  });

  describe('resetBackoff', () => {
    it('forces re-check by resetting lastCheck and backoff', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.recordFailure('claude', 'err1');
      pa.recordFailure('claude', 'err2');
      const state = pa.getProviderState('claude');
      assert.ok(state.backoffMs > 60000);
      assert.ok(state.lastCheck > 0);
      pa.resetBackoff('claude');
      assert.strictEqual(pa.getProviderState('claude').backoffMs, 60000);
      assert.strictEqual(pa.getProviderState('claude').lastCheck, 0);
      assert.strictEqual(pa.isStale('claude'), true);
    });
  });

  describe('clear', () => {
    it('removes all state', () => {
      pa.registerProvider({ providerId: 'claude', providerType: 'anthropic' });
      pa.clear();
      assert.strictEqual(pa.getConfiguredProviders().length, 0);
      assert.strictEqual(pa.getProviderState('claude'), null);
    });
  });
});
