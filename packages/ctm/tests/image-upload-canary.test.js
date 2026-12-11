'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createImageUploadCanary } = require('../lib/image-upload-canary');

test('image upload canary reports a successful real-path probe', async () => {
  let now = 1_000;
  const logs = [];
  const canary = createImageUploadCanary({
    probe: async () => { now += 37; },
    now: () => now,
    logger: { log: value => logs.push(value), error: () => {} },
  });

  const status = await canary.run();

  assert.equal(status.state, 'healthy');
  assert.equal(status.durationMs, 37);
  assert.equal(status.code, '');
  assert.match(logs[0], /^\[img-canary\] ok ms=37$/);
});

test('image upload canary exposes a stable failure and records one alert', async () => {
  const alerts = [];
  const errors = [];
  const failure = Object.assign(new Error('request-zone database access'), {
    code: 'CTM_MAIN_DB_REQUEST_FORBIDDEN',
  });
  const canary = createImageUploadCanary({
    probe: async () => { throw failure; },
    recordAlert: alert => alerts.push(alert),
    logger: { log: () => {}, error: value => errors.push(value) },
  });

  const status = await canary.run();

  assert.deepEqual(status, {
    state: 'failing',
    code: 'CTM_MAIN_DB_REQUEST_FORBIDDEN',
    reason: 'request-zone database access',
    checkedAt: status.checkedAt,
    durationMs: status.durationMs,
    failingSince: status.failingSince,
    failingSinceMs: status.failingSinceMs,
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].failingSince, status.failingSince);
  assert.equal(alerts[0].code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN');
  assert.match(errors[0], /^\[img-canary\] failed code=CTM_MAIN_DB_REQUEST_FORBIDDEN ms=/);
});

test('image upload canary failingSince is set on the first failing probe, held while failing, cleared on recovery', async () => {
  let t = 0;
  const outcomes = [false, false, true, false];
  let call = 0;
  const canary = createImageUploadCanary({
    probe: async () => { if (!outcomes[call++]) throw new Error('boom'); },
    now: () => t,
    logger: { log: () => {}, error: () => {} },
  });

  t = 1000;
  let status = await canary.run();
  assert.equal(status.failingSince, new Date(1000).toISOString());
  assert.equal(status.failingSinceMs, 1000);

  t = 2000;
  status = await canary.run();
  assert.equal(status.failingSince, new Date(1000).toISOString());
  assert.equal(status.failingSinceMs, 1000);
  assert.equal(status.checkedAt, new Date(2000).toISOString());

  t = 3000;
  status = await canary.run();
  assert.equal(status.state, 'healthy');
  assert.equal(status.failingSince, null);
  assert.equal(status.failingSinceMs, null);

  t = 4000;
  status = await canary.run();
  assert.equal(status.failingSinceMs, 4000);
  assert.equal(status.failingSince, new Date(4000).toISOString());
});

test('image upload canary is single-flight', async () => {
  let resolveProbe;
  let calls = 0;
  const canary = createImageUploadCanary({
    probe: () => {
      calls += 1;
      return new Promise(resolve => { resolveProbe = resolve; });
    },
    logger: { log: () => {}, error: () => {} },
  });

  const first = canary.run();
  const second = canary.run();
  assert.equal(first, second);
  assert.equal(calls, 1);
  resolveProbe();
  await first;
});

test('image upload canary schedules boot and periodic probes and stops cleanly', async () => {
  const timeouts = [];
  const intervals = [];
  const cleared = [];
  const canary = createImageUploadCanary({
    probe: async () => {},
    startDelayMs: 25,
    intervalMs: 600,
    logger: { log: () => {}, error: () => {} },
    setTimeoutFn: (fn, ms) => { const timer = { fn, ms, unref() {} }; timeouts.push(timer); return timer; },
    clearTimeoutFn: timer => cleared.push(timer),
    setIntervalFn: (fn, ms) => { const timer = { fn, ms, unref() {} }; intervals.push(timer); return timer; },
    clearIntervalFn: timer => cleared.push(timer),
  });

  canary.start();
  assert.equal(timeouts[0].ms, 25);
  assert.equal(intervals[0].ms, 600);
  await timeouts[0].fn();
  canary.stop();
  assert.deepEqual(cleared, [timeouts[0], intervals[0]]);
});
