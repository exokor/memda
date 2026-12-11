'use strict';

// buildProviderModelCircuitLookup
// parses/prunes the circuit KV map exactly ONCE per call, then returns a
// closure every row can query without touching the KV again -- unlike
// getFirstProviderModelCircuit, which re-reads+re-parses+re-prunes the WHOLE
// map on every single call (the GET /api/models/identity regression this
// fixes: one getKv() per row for a large registry).

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  buildProviderModelCircuitLookup,
  getFirstProviderModelCircuit,
  recordProviderHealthStatus,
} = require('../llm/provider-health-state');

function countingBrain() {
  const kv = new Map();
  let getKvCalls = 0;
  return {
    getKv(key) {
      getKvCalls += 1;
      return kv.get(key) || '';
    },
    setKv(key, value) {
      kv.set(key, value);
    },
    get getKvCalls() { return getKvCalls; },
  };
}

const FAST_OPTS = {
  windowMs: 10 * 60 * 1000,
  probeIntervalMs: 60 * 1000,
  minCalls: 3,
  minFailures: 2,
  errorRate: 0.5,
  fastConsecutiveFailures: 3,
  fastWindowMs: 15 * 60 * 1000,
};

function openCircuitFor(brain, providerId, model) {
  let last;
  for (let i = 0; i < 3; i += 1) {
    last = recordProviderHealthStatus({
      provider: 'anthropic',
      provider_id: providerId,
      model,
      ok: false,
      error_type: 'server_error',
      checked_at: new Date().toISOString(),
    }, { brain, ...FAST_OPTS });
  }
  return last;
}

test('buildProviderModelCircuitLookup: getKv is called exactly once for 200 row lookups', () => {
  const brain = countingBrain();
  openCircuitFor(brain, 'row-open', 'model-a');
  const callsAfterSetup = brain.getKvCalls;
  void callsAfterSetup; // setup itself may read/write KV; only the lookup's own calls matter below

  const before = brain.getKvCalls;
  const lookup = buildProviderModelCircuitLookup({ brain, ...FAST_OPTS });
  const afterBuild = brain.getKvCalls;
  assert.equal(afterBuild - before, 1, 'building the lookup must read the KV map exactly once');

  for (let i = 0; i < 200; i += 1) {
    lookup([`row-${i % 2 === 0 ? 'open' : 'closed'}`], i % 2 === 0 ? 'model-a' : 'model-b');
  }
  assert.equal(brain.getKvCalls, afterBuild, '200 row lookups against the built closure must never touch getKv again');
});

test('buildProviderModelCircuitLookup: matches getFirstProviderModelCircuit for both an open and a closed route', () => {
  const brain = countingBrain();
  openCircuitFor(brain, 'row-open', 'model-a');

  const viaPerCall = getFirstProviderModelCircuit(['row-open'], 'model-a', { brain, ...FAST_OPTS });
  const lookup = buildProviderModelCircuitLookup({ brain, ...FAST_OPTS });
  const viaLookup = lookup(['row-open'], 'model-a');

  assert.ok(viaPerCall, 'sanity: the circuit is actually open');
  assert.equal(viaLookup.state, viaPerCall.state);
  assert.equal(viaLookup.matched_provider, viaPerCall.matched_provider);

  assert.equal(lookup(['row-closed'], 'model-b'), null);
  assert.equal(getFirstProviderModelCircuit(['row-closed'], 'model-b', { brain, ...FAST_OPTS }), null);
});

test('buildProviderModelCircuitLookup: dedups provider identities within one lookup call, same as getFirstProviderModelCircuit', () => {
  const brain = countingBrain();
  openCircuitFor(brain, 'row-open', 'model-a');
  const lookup = buildProviderModelCircuitLookup({ brain, ...FAST_OPTS });

  // Passing the same identity twice must not throw or double-count -- the
  // `seen` de-dup guard ported from getFirstProviderModelCircuit.
  const result = lookup(['row-open', 'row-open', 'other-row'], 'model-a');
  assert.equal(result.matched_provider, 'row-open');
});

test('buildProviderModelCircuitLookup: no brain returns a lookup that always answers null, never throws', () => {
  const lookup = buildProviderModelCircuitLookup({ brain: null });
  assert.equal(lookup(['any-row'], 'any-model'), null);
});
