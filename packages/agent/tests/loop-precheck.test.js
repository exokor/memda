'use strict';
/**
 * Centralized loop precheck — should this periodic loop spend an LLM call
 * this tick? Borrowed from OpenClaw's isHeartbeatContentEffectivelyEmpty
 * (src/auto-reply/heartbeat.ts:32-60), generalized for Memda.
 *
 * Tests cover:
 *   - shouldRunLoop returns {run:true} when provider configured + healthy
 *   - {run:false, reason:'no-provider'} when configured but down
 *   - {run:true} when no provider configured (local-only OK)
 *   - {run:false, reason:'no-fresh-signal'} when hasFreshSignal returns false
 *   - hasFreshSignal that throws still runs (logs warning, fail-open)
 *   - skipProviderCheck:true ignores provider entirely (for io-only loops)
 *   - skipped() returns the canonical skip-result object
 *   - throws on missing loopName
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { shouldRunLoop, skipped } = require('../loops/loop-precheck');

function fakeProviderAvailability({ configured = [], healthy = true } = {}) {
  return {
    getConfiguredProviders: () => configured,
    isAnyProviderAvailable: () => healthy,
  };
}

describe('loop-precheck shouldRunLoop', () => {
  test('returns {run:true} when provider configured + healthy', () => {
    const result = shouldRunLoop({
      loopName: 'test-loop',
      providerAvailabilityForTest: fakeProviderAvailability({ configured: ['anthropic'], healthy: true }),
    });
    assert.deepEqual(result, { run: true });
  });

  test('returns {run:false, reason:no-provider} when configured but down', () => {
    const result = shouldRunLoop({
      loopName: 'test-loop',
      providerAvailabilityForTest: fakeProviderAvailability({ configured: ['anthropic'], healthy: false }),
    });
    assert.deepEqual(result, { run: false, reason: 'no-provider' });
  });

  test('returns {run:true} when NO provider configured (local-only OK)', () => {
    const result = shouldRunLoop({
      loopName: 'test-loop',
      providerAvailabilityForTest: fakeProviderAvailability({ configured: [], healthy: false }),
    });
    assert.deepEqual(result, { run: true });
  });

  test('returns {run:false, reason:no-fresh-signal} when hasFreshSignal returns false', () => {
    const result = shouldRunLoop({
      loopName: 'test-loop',
      providerAvailabilityForTest: fakeProviderAvailability({ configured: ['anthropic'], healthy: true }),
      hasFreshSignal: () => false,
    });
    assert.deepEqual(result, { run: false, reason: 'no-fresh-signal' });
  });

  test('hasFreshSignal that returns truthy passes', () => {
    const result = shouldRunLoop({
      loopName: 'test-loop',
      providerAvailabilityForTest: fakeProviderAvailability({ configured: ['anthropic'], healthy: true }),
      hasFreshSignal: () => 'some-pending-thing',
    });
    assert.deepEqual(result, { run: true });
  });

  test('throwing hasFreshSignal does not crash — fail-open with warning', () => {
    const origWarn = console.warn;
    let warned = '';
    console.warn = (...args) => { warned = args.join(' '); };
    try {
      const result = shouldRunLoop({
        loopName: 'test-loop',
        providerAvailabilityForTest: fakeProviderAvailability({ configured: ['anthropic'], healthy: true }),
        hasFreshSignal: () => { throw new Error('db lock timeout'); },
      });
      assert.deepEqual(result, { run: true });
      assert.match(warned, /test-loop/);
      assert.match(warned, /db lock timeout/);
    } finally {
      console.warn = origWarn;
    }
  });

  test('skipProviderCheck:true bypasses provider gate', () => {
    const result = shouldRunLoop({
      loopName: 'io-loop',
      providerAvailabilityForTest: fakeProviderAvailability({ configured: ['anthropic'], healthy: false }),
      skipProviderCheck: true,
    });
    assert.deepEqual(result, { run: true });
  });

  test('throws on missing loopName', () => {
    assert.throws(
      () => shouldRunLoop({}),
      /loopName/
    );
  });
});

describe('loop-precheck skipped()', () => {
  test('returns canonical skip-result object', () => {
    const result = skipped({ loopName: 'foo', reason: 'no-provider' });
    assert.deepEqual(result, {
      skipped: true,
      loop: 'foo',
      reason: 'no-provider',
    });
  });

  test('returns reason undefined if not given', () => {
    const result = skipped({ loopName: 'foo' });
    assert.deepEqual(result, {
      skipped: true,
      loop: 'foo',
      reason: undefined,
    });
  });
});
