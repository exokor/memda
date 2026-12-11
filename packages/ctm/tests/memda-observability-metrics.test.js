'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const metrics = require('../lib/memda-history-repair-metrics');

test.beforeEach(() => metrics.resetForTests());

test('a failed turn logs and increments exactly once per turn id', () => {
  const lines = [];
  const error = Object.assign(new Error('guard tripped'), {
    code: 'MEMDA_FOREGROUND_CONTRACT',
  });
  const input = {
    turnId: 'turn-1',
    sessionId: 'session-1',
    source: 'internal',
    error,
    logger: { error: (...args) => lines.push(args.join(' ')) },
  };

  assert.equal(metrics.recordTurnFailure(input), true);
  assert.equal(metrics.recordTurnFailure(input), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[memda-turn\] failed session=session-1 turn=turn-1 code=MEMDA_FOREGROUND_CONTRACT/);
  assert.match(lines[0], /guard tripped/);
  assert.deepEqual(metrics.snapshot().memda_turn_failed_total, {
    internal: 1,
    provider: 0,
  });
});

test('provider failures include bounded raw diagnostics in the failure line', () => {
  const lines = [];
  const error = Object.assign(new Error('provider request failed'), {
    code: 'AI_PROVIDER_ERROR',
    providerError: { rawMessage: 'temperature is deprecated for this model' },
  });
  assert.equal(metrics.recordTurnFailure({
    turnId: 'turn-provider',
    sessionId: 'session-provider',
    source: 'provider',
    error,
    logger: { error: (...args) => lines.push(args.join(' ')) },
  }), true);
  assert.match(lines[0], /provider_error="temperature is deprecated for this model"/);
});

test('projection health is surfaced without mutating the counter snapshot', () => {
  metrics.setProjectionHealth({
    invalidManifests: [
      { status: 'invalid_transient', error: 'row_count_mismatch', count: 2 },
    ],
    oldestInvalidAgeSeconds: 901,
  });

  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.invalid_manifests, [
    { status: 'invalid_transient', error: 'row_count_mismatch', count: 2 },
  ]);
  assert.equal(snapshot.oldest_invalid_age_seconds, 901);
  assert.equal(snapshot.invalid_manifest_alert, true);
});
