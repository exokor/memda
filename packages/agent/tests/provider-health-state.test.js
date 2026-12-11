'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  clearProviderHealthStatus,
  DEFAULT_MODEL_CIRCUIT_MAX_EVENTS,
  DEFAULT_MODEL_CIRCUIT_MIN_CALLS,
  DEFAULT_MODEL_CIRCUIT_WINDOW_MS,
  getProviderModelCircuit,
  getProviderModelCircuitStats,
  getProviderHealthStatus,
  listProviderModelCircuits,
  parseProviderStatusIssueId,
  providerStatusIssueId,
  recordProviderHealthStatus,
  reserveProviderModelCircuitProbe,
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

test('provider health issue ids round-trip provider and model with colons', () => {
  const id = providerStatusIssueId('ollama', 'gemma4:e4b');
  assert.equal(id, 'provider_status:ollama:gemma4%3Ae4b');
  assert.deepEqual(parseProviderStatusIssueId(id), {
    provider: 'ollama',
    model: 'gemma4:e4b',
  });
});

test('clearProviderHealthStatus removes the matching stored probe status', () => {
  const brain = fakeBrain();
  recordProviderHealthStatus({
    provider: 'ollama',
    model: 'gemma4:e4b',
    ok: false,
    error: 'This operation was aborted',
    checked_at: '2026-05-19T23:29:00.000Z',
  }, { brain });
  recordProviderHealthStatus({
    provider: 'openai',
    model: 'gpt-5.5',
    ok: false,
    error: 'quota',
    checked_at: '2026-05-19T23:29:00.000Z',
  }, { brain });

  assert.equal(getProviderHealthStatus('ollama', 'gemma4:e4b', {
    brain,
    nowMs: Date.parse('2026-05-19T23:30:00.000Z'),
  }).ok, false);

  assert.deepEqual(clearProviderHealthStatus({
    provider: 'ollama',
    model: 'gemma4:e4b',
  }, { brain }), { cleared: 1 });

  assert.equal(getProviderHealthStatus('ollama', 'gemma4:e4b', {
    brain,
    nowMs: Date.parse('2026-05-19T23:30:00.000Z'),
  }), null);
  assert.equal(getProviderHealthStatus('openai', 'gpt-5.5', {
    brain,
    nowMs: Date.parse('2026-05-19T23:30:00.000Z'),
  }).ok, false);
});

test('provider health does not borrow another model status for model-specific routes', () => {
  const brain = fakeBrain();
  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.3-codex',
    ok: true,
    checked_at: '2026-06-22T10:00:00.000Z',
  }, { brain });
  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.5',
    ok: false,
    error_type: 'timeout',
    error: 'Aborted',
    checked_at: '2026-06-22T10:19:00.000Z',
  }, { brain });

  const status = getProviderHealthStatus('codex-cli', 'gpt-5.3-codex', {
    brain,
    nowMs: Date.parse('2026-06-22T10:20:00.000Z'),
    maxAgeMs: 10 * 60 * 1000,
  });

  assert.equal(status, null);
});

test('provider health uses explicit provider-wide status for model-specific routes', () => {
  const brain = fakeBrain();
  recordProviderHealthStatus({
    provider: 'codex-cli',
    model: '',
    ok: false,
    error_type: 'timeout',
    error: 'Provider gateway timed out',
    checked_at: '2026-06-22T10:19:00.000Z',
  }, { brain });

  const status = getProviderHealthStatus('codex-cli', 'gpt-5.3-codex', {
    brain,
    nowMs: Date.parse('2026-06-22T10:20:00.000Z'),
    maxAgeMs: 10 * 60 * 1000,
  });

  assert.equal(status.status, 'error');
  assert.equal(status.model, '');
  assert.equal(status.error_type, 'timeout');
});

test('provider model circuit defaults use a bounded two-hour rolling window', () => {
  assert.equal(DEFAULT_MODEL_CIRCUIT_WINDOW_MS, 2 * 60 * 60 * 1000);
  assert.equal(DEFAULT_MODEL_CIRCUIT_MIN_CALLS, 4);
  assert.equal(DEFAULT_MODEL_CIRCUIT_MAX_EVENTS, 200);
});

test('provider model circuit opens on rolling-window error rate and closes after two recovery successes', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const opts = {
    brain,
    windowMs: 10 * 60 * 1000,
    probeIntervalMs: 60 * 1000,
    minCalls: 3,
    minFailures: 2,
    errorRate: 0.5,
  };

  recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: false, checked_at: new Date(base).toISOString(), error_type: 'timeout' }, opts);
  recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: true, checked_at: new Date(base + 1000).toISOString() }, opts);
  const opened = recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: false, checked_at: new Date(base + 2000).toISOString(), error_type: 'timeout' }, opts).circuit;

  assert.equal(opened.state, 'open');
  assert.equal(opened.failures, 2);
  assert.equal(opened.total, 3);
  assert.equal(opened.failure_rate_pct, 67);
  assert.equal(getProviderModelCircuit('codex-cli', 'gpt-5.3-codex', { ...opts, nowMs: base + 3000 }).probe_due, false);
  assert.equal(getProviderModelCircuit('codex-cli', 'gpt-5.3-codex', { ...opts, nowMs: base + 65000 }).probe_due, true);
  assert.equal(listProviderModelCircuits({ ...opts, nowMs: base + 3000 }).length, 1);

  recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: true, checked_at: new Date(base + 66000).toISOString() }, opts);

  assert.equal(getProviderModelCircuit('codex-cli', 'gpt-5.3-codex', { ...opts, nowMs: base + 67000 }).state, 'open');

  recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: true, checked_at: new Date(base + 126000).toISOString() }, opts);

  assert.equal(getProviderModelCircuit('codex-cli', 'gpt-5.3-codex', { ...opts, nowMs: base + 127000 }), null);
  const stats = getProviderModelCircuitStats('codex-cli', 'gpt-5.3-codex', { ...opts, nowMs: base + 127000 });
  assert.equal(stats.state, 'closed');
  assert.equal(stats.total, 5);
  assert.equal(stats.failures, 2);
});

test('provider model circuit does not open before the rolling-window minimum sample', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const opts = {
    brain,
    windowMs: 10 * 60 * 1000,
    probeIntervalMs: 60 * 1000,
    minCalls: 4,
    minFailures: 2,
    errorRate: 0.5,
  };

  recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: false, checked_at: new Date(base).toISOString(), error_type: 'timeout' }, opts);
  recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: true, checked_at: new Date(base + 1000).toISOString() }, opts);
  recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: false, checked_at: new Date(base + 2000).toISOString(), error_type: 'timeout' }, opts);

  assert.equal(getProviderModelCircuit('codex-cli', 'gpt-5.3-codex', { ...opts, nowMs: base + 3000 }), null);
  assert.equal(getProviderModelCircuitStats('codex-cli', 'gpt-5.3-codex', { ...opts, nowMs: base + 3000 }).low_sample, true);

  const opened = recordProviderHealthStatus({ provider: 'codex-cli', model: 'gpt-5.3-codex', ok: false, checked_at: new Date(base + 3000).toISOString(), error_type: 'timeout' }, opts).circuit;

  assert.equal(opened.state, 'open');
  assert.equal(opened.failures, 3);
  assert.equal(opened.total, 4);
  assert.equal(opened.failure_rate_pct, 75);
});

test('provider model circuit ignores failures outside the rolling window', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const opts = {
    brain,
    windowMs: 60 * 1000,
    probeIntervalMs: 60 * 1000,
    minCalls: 4,
    minFailures: 2,
    errorRate: 0.5,
  };

  recordProviderHealthStatus({ provider: 'openai', model: 'gpt-5.4', ok: false, checked_at: new Date(base).toISOString(), error_type: 'timeout' }, opts);
  recordProviderHealthStatus({ provider: 'openai', model: 'gpt-5.4', ok: false, checked_at: new Date(base + 1000).toISOString(), error_type: 'timeout' }, opts);
  recordProviderHealthStatus({ provider: 'openai', model: 'gpt-5.4', ok: true, checked_at: new Date(base + 2 * 60 * 1000).toISOString() }, opts);
  recordProviderHealthStatus({ provider: 'openai', model: 'gpt-5.4', ok: false, checked_at: new Date(base + 2 * 60 * 1000 + 1000).toISOString(), error_type: 'timeout' }, opts);

  assert.equal(getProviderModelCircuit('openai', 'gpt-5.4', { ...opts, nowMs: base + 2 * 60 * 1000 + 2000 }), null);
  const stats = getProviderModelCircuitStats('openai', 'gpt-5.4', { ...opts, nowMs: base + 2 * 60 * 1000 + 2000 });
  assert.equal(stats.total, 2);
  assert.equal(stats.failures, 1);
});

test('provider model circuit opens on fast consecutive failures below the normal sample', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const opts = {
    brain,
    windowMs: 2 * 60 * 60 * 1000,
    probeIntervalMs: 60 * 1000,
    minCalls: 10,
    minFailures: 5,
    errorRate: 0.8,
    fastConsecutiveFailures: 3,
    fastWindowMs: 15 * 60 * 1000,
  };

  recordProviderHealthStatus({ provider: 'openai', model: 'gpt-5.4', ok: false, checked_at: new Date(base).toISOString(), error_type: 'timeout' }, opts);
  recordProviderHealthStatus({ provider: 'openai', model: 'gpt-5.4', ok: false, checked_at: new Date(base + 1000).toISOString(), error_type: 'timeout' }, opts);
  const opened = recordProviderHealthStatus({ provider: 'openai', model: 'gpt-5.4', ok: false, checked_at: new Date(base + 2000).toISOString(), error_type: 'timeout' }, opts).circuit;

  assert.equal(opened.state, 'open');
  assert.equal(opened.trigger, 'consecutive_failures');
  assert.equal(opened.total, 3);
});

test('provider model circuit opens immediately for configuration-class failures', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-06-22T10:00:00.000Z');
  const opened = recordProviderHealthStatus({
    provider: 'codex-cli',
    model: 'gpt-5.3-codex',
    ok: false,
    checked_at: new Date(base).toISOString(),
    error_type: 'model_unavailable',
    error: 'model is not supported in this mode',
  }, { brain }).circuit;

  assert.equal(opened.state, 'open');
  assert.equal(opened.trigger, 'immediate_failure');
  assert.equal(opened.total, 1);
});

test('provider model circuit probe reservation pushes out the next probe', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-06-22T11:00:00.000Z');
  const opts = {
    brain,
    windowMs: 10 * 60 * 1000,
    probeIntervalMs: 60 * 1000,
    minCalls: 3,
    minFailures: 2,
    errorRate: 0.5,
  };

  for (let i = 0; i < 3; i++) {
    recordProviderHealthStatus({
      provider: 'openai',
      model: 'gpt-5.4',
      ok: false,
      checked_at: new Date(base + i * 1000).toISOString(),
      error_type: 'timeout',
    }, opts);
  }

  const due = getProviderModelCircuit('openai', 'gpt-5.4', { ...opts, nowMs: base + 65000 });
  assert.equal(due.probe_due, true);

  const reserved = reserveProviderModelCircuitProbe('openai', 'gpt-5.4', { ...opts, nowMs: base + 65000 });
  assert.equal(reserved.probe_due, false);

  const after = getProviderModelCircuit('openai', 'gpt-5.4', { ...opts, nowMs: base + 66000 });
  assert.equal(after.probe_due, false);
  assert.ok(after.next_probe_in_ms > 50000);
});

test('provider model circuit keeps probe backoff until recovery threshold closes it', () => {
  const brain = fakeBrain();
  const base = Date.parse('2026-06-22T12:00:00.000Z');
  const opts = {
    brain,
    windowMs: 10 * 60 * 1000,
    probeIntervalMs: 60 * 1000,
    maxProbeIntervalMs: 5 * 60 * 1000,
    minCalls: 3,
    minFailures: 2,
    errorRate: 0.5,
    recoverySuccesses: 2,
  };

  for (let i = 0; i < 3; i++) {
    recordProviderHealthStatus({
      provider: 'openai',
      model: 'gpt-5.4',
      ok: false,
      checked_at: new Date(base + i * 1000).toISOString(),
      error_type: 'timeout',
    }, opts);
  }

  const failedProbe = recordProviderHealthStatus({
    provider: 'openai',
    model: 'gpt-5.4',
    ok: false,
    checked_at: new Date(base + 65 * 1000).toISOString(),
    error_type: 'timeout',
  }, opts).circuit;
  assert.equal(failedProbe.probe_interval_ms, 120000);

  const firstSuccess = recordProviderHealthStatus({
    provider: 'openai',
    model: 'gpt-5.4',
    ok: true,
    checked_at: new Date(base + 190 * 1000).toISOString(),
  }, opts).circuit;

  assert.equal(firstSuccess.state, 'open');
  assert.equal(firstSuccess.recovery_successes, 1);
  assert.equal(firstSuccess.probe_interval_ms, 120000);
  assert.ok(firstSuccess.next_probe_in_ms >= 119000);
});
