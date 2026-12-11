'use strict';

// Provider health/circuit
// state must carry provider-ROW identity so one row's failures cannot poison a
// same-type+model sibling row.
//
// The failure mode this covers: circuit-breaker entries in brain KV
// `provider_model_circuit_breakers` were keyed `${providerType}:${model}`
// (e.g. `anthropic:claude-opus-5`). A stale anthropic gateway row (dead
// credential) kept failing and opened `anthropic:claude-opus-5`; after the
// routing fix made a DIFFERENT, healthy anthropic row the primary, that shared
// key still blocked it at call time. This test proves the fix: circuits are now
// keyed by route identity (candidate/row id when known, else provider type), so
// rowA's failures cannot deny rowB.
//
// RED-FIRST: run against the pre-fix `provider-health-state.js` (git show HEAD:
// copy in scratch). On base,
// the "poisoned circuit does not block a sibling row" assertions FAIL because
// the shared type-keyed entry blocks both rows identically.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  getFirstProviderModelCircuit,
  getProviderModelCircuit,
  recordProviderHealthStatus,
} = require('../llm/provider-health-state');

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

const FAST_OPTS = {
  windowMs: 10 * 60 * 1000,
  probeIntervalMs: 60 * 1000,
  minCalls: 3,
  minFailures: 2,
  errorRate: 0.5,
  fastConsecutiveFailures: 3,
  fastWindowMs: 15 * 60 * 1000,
};

function openCircuitFor(brain, providerId, model, baseMs) {
  // fast_consecutive_failures trip: 3 consecutive failures opens immediately,
  // matching a rapid-fire burst of 403s.
  let last;
  for (let i = 0; i < 3; i++) {
    last = recordProviderHealthStatus({
      provider: 'anthropic',
      provider_id: providerId,
      model,
      ok: false,
      error_type: 'auth_error',
      error: 'Portkey 403',
      checked_at: new Date(baseMs + i * 1000).toISOString(),
    }, { brain, ...FAST_OPTS });
  }
  return last.circuit;
}

test('poisoning scenario (row identity): rowA opens a circuit, rowB (same type+model) is NOT blocked', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-08-22T10:00:00.000Z');
  const model = 'claude-opus-5';

  const opened = openCircuitFor(brain, 'anthropic-portkey-stale', model, base);
  assert.equal(opened.state, 'open', 'rowA (stale) circuit must open');

  // Reader used at call time (client.js _defaultProviderModelCircuitBlocks):
  // checks the candidate's own route id FIRST, type as fallback — mirrors the
  // real [routeId, cand.type] shape so the type fallback (needed for CLI/oauth
  // shared-backend candidates) can't accidentally resurrect the poisoning bug.
  const rowBBlocked = getFirstProviderModelCircuit(
    ['anthropic-portkey-good', 'anthropic'],
    model,
    { brain, ...FAST_OPTS, nowMs: base + 5000 }
  );
  assert.equal(rowBBlocked, null, 'a healthy sibling row must not inherit rowA\'s poisoned circuit');

  // Reader used by routing-policy's route-level check (a route row checks its own
  // id first, then `${runtime_type||provider_type}:${model}` as fallback).
  const routeBlocked = getFirstProviderModelCircuit(
    ['anthropic-portkey-good', 'anthropic', 'anthropic'],
    model,
    { brain, ...FAST_OPTS, nowMs: base + 5000 }
  );
  assert.equal(routeBlocked, null, 'routing-policy route-level check must not see rowA\'s circuit either');

  // Sanity: the legacy bare-type key is NOT how this got opened — confirms the
  // fix actually re-keyed by route id, not just coincidentally passing.
  const legacyTypeCircuit = getProviderModelCircuit('anthropic', model, { brain, ...FAST_OPTS, nowMs: base + 5000 });
  assert.equal(legacyTypeCircuit, null, 'the bare type key must be untouched — the circuit lives under rowA\'s own id');
});

test('same-row still blocks, and recovery-success path still closes it', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-08-22T11:00:00.000Z');
  const model = 'claude-opus-5';

  const opened = openCircuitFor(brain, 'anthropic-portkey-stale', model, base);
  assert.equal(opened.state, 'open');

  const stillBlocked = getFirstProviderModelCircuit(
    ['anthropic-portkey-stale'],
    model,
    { brain, ...FAST_OPTS, nowMs: base + 5000 }
  );
  assert.ok(stillBlocked, 'rowA must still be blocked by its own circuit');
  assert.equal(stillBlocked.route_id, 'anthropic-portkey-stale');

  // Recovery: two successive OK probes (recoverySuccesses default option = 2)
  // close the circuit — identity-only fix, no behavior change to recovery logic.
  recordProviderHealthStatus({
    provider: 'anthropic', provider_id: 'anthropic-portkey-stale', model, ok: true,
    checked_at: new Date(base + 65000).toISOString(),
  }, { brain, ...FAST_OPTS, recoverySuccesses: 2 });
  recordProviderHealthStatus({
    provider: 'anthropic', provider_id: 'anthropic-portkey-stale', model, ok: true,
    checked_at: new Date(base + 130000).toISOString(),
  }, { brain, ...FAST_OPTS, recoverySuccesses: 2 });

  const afterRecovery = getFirstProviderModelCircuit(
    ['anthropic-portkey-stale'],
    model,
    { brain, ...FAST_OPTS, recoverySuccesses: 2, nowMs: base + 131000 }
  );
  assert.equal(afterRecovery, null, 'rowA closes after its required recovery successes');
});

test('identity-less fallback: entries recorded without a row id use the type key (legacy behavior preserved)', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-08-22T12:00:00.000Z');
  const model = 'gpt-5.5';

  // e.g. http/model-admin.js's Setup "Test connection" probe — no instance_id,
  // so no provider_id is known at write time.
  let last;
  for (let i = 0; i < 3; i++) {
    last = recordProviderHealthStatus({
      provider: 'openai',
      model,
      ok: false,
      error_type: 'auth_error',
      error: 'bad key',
      checked_at: new Date(base + i * 1000).toISOString(),
    }, { brain, ...FAST_OPTS });
  }
  assert.equal(last.circuit.state, 'open');
  assert.equal(last.circuit.route_id, 'openai', 'no provider_id -> route_id collapses to the bare type');

  // A caller checking by bare type (no id available either) still matches —
  // this IS the legacy shape and must keep working.
  const byType = getProviderModelCircuit('openai', model, { brain, ...FAST_OPTS, nowMs: base + 5000 });
  assert.ok(byType, 'type-keyed circuit must still be reachable for identity-less checks');
});

test('CLI/oauth-proxy shared-backend fallback: a DB row routed through codex-cli is still caught by the runtime-type circuit', () => {
  // Two different DB rows can both route through the single local codex CLI
  // (auth_method=codex_cli) — that backend is genuinely shared, so its health is
  // runtime-type-scoped, not row-scoped. This mirrors
  // routing-policy.test.js "persisted routing policy filters circuit-open
  // default model into auto-fallback": the write has no provider_id (routes
  // through the CLI, identity-less), and the read must still find it via the
  // type/runtime-type fallback that comes AFTER the row-id check.
  const brain = fakeBrain();
  const base = Date.parse('2026-08-22T13:00:00.000Z');
  const model = 'gpt-5.5';

  let last;
  for (let i = 0; i < 3; i++) {
    last = recordProviderHealthStatus({
      provider: 'codex-cli',
      model,
      ok: false,
      error_type: 'timeout',
      error: 'codex CLI timed out',
      checked_at: new Date(base + i * 1000).toISOString(),
    }, { brain, ...FAST_OPTS });
  }
  assert.equal(last.circuit.state, 'open');

  // Reader shape matching routing-policy.js publicRuntimeHealth: [row.id,
  // runtimeType, providerType] — row.id ('openai-portkey') has no entry of its
  // own, so it must fall through to the shared 'codex-cli' entry.
  const found = getFirstProviderModelCircuit(
    ['openai-portkey', 'codex-cli', 'openai'],
    model,
    { brain, ...FAST_OPTS, nowMs: base + 5000 }
  );
  assert.ok(found, 'the row must still see the shared codex-cli circuit via the fallback');
  assert.equal(found.route_id, 'codex-cli');
});
