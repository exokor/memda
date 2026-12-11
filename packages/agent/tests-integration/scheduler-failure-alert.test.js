'use strict';
/**
 * Scheduler-level failure-alert-after-N-consecutive with cooldown.
 *
 * Borrowed from OpenClaw (src/cron/service/timer.ts:300-465). After
 * FAILURE_ALERT_AFTER consecutive errors on a single scheduler job (default
 * 2), write a Service Alert that the CTM Memda tab surfaces. Cooldown
 * (default 1h) prevents spam. Recovery (a successful run) clears the
 * alert and resets the counter.
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Scheduler } = require('../lib/scheduler');
const failureAlert = require('../lib/scheduler-failure-alert');

let tmpDir;
let brain;
let previousNetworkClassEnforce;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-scheduler-fa-'));
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));

  // These tests exercise the failure-alert mechanism, not networkClass
  // admission. run-hermetic.js sets CTM_NETWORK_MODE=local-only for
  // every test process, and Scheduler#start() pauses any job whose
  // networkClass isn't 'local' under that mode (default 'llm' — see
  // _applyNetworkClassGate in lib/scheduler.js). None of the jobs registered
  // below set networkClass, so without this they'd never run. That gate is
  // covered separately by tests/scheduler-network-class.test.js.
  previousNetworkClassEnforce = process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
  process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
});

after(() => {
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  if (previousNetworkClassEnforce === undefined) delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
  else process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = previousNetworkClassEnforce;
});

beforeEach(() => {
  // Clear service_alerts before each test
  try { brain.setKv('service_alerts', JSON.stringify([])); } catch {}
});

function getSchedulerAlerts() {
  try {
    const raw = brain.getKv('service_alerts');
    const all = raw ? JSON.parse(raw) : [];
    return all.filter((a) => a.service === 'scheduler');
  } catch { return []; }
}

describe('Scheduler failure-alert', () => {
  test('1 failure → no alert (under threshold)', async () => {
    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      failureAlert: true, failureAlertBrain: brain,
    });
    s.register({
      name: 'flaky-1',
      run: async () => { throw new Error('boom-1'); },
      intervalMs: 60000, // long — only the kick fires it
      pool: 'io', priority: 1,
    });
    s.start();
    // EVENT: the run's own terminal event replaces the fixed sleep — the
    // verdict is the scheduler's jobError, never how fast the host ran the job.
    const failed = once(s, 'jobError');
    s.wake('flaky-1', 'kick');
    await failed;
    await s.shutdown();

    const alerts = getSchedulerAlerts();
    assert.equal(alerts.length, 0, '1 failure must NOT emit alert');
  });

  test('2 failures → alert is written', async () => {
    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      failureAlert: true, failureAlertBrain: brain,
    });
    let calls = 0;
    s.register({
      name: 'flaky-2',
      run: async () => { calls++; throw new Error(`boom-${calls}`); },
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    s.start();
    // Two wake-fires in a row, each awaited on its own jobError (EVENT)
    const first = once(s, 'jobError');
    s.wake('flaky-2', 'first');
    await first;
    const second = once(s, 'jobError');
    s.wake('flaky-2', 'second');
    await second;
    await s.shutdown();

    assert.equal(calls, 2, 'job should have run twice');
    const alerts = getSchedulerAlerts();
    assert.equal(alerts.length, 1, 'exactly one scheduler alert');
    assert.equal(alerts[0].type, 'job_failure:flaky-2');
    assert.match(alerts[0].message, /flaky-2.*failed 2 times/);
    assert.match(alerts[0].message, /boom-2/);
    assert.equal(alerts[0].action_url, '/memda');
  });

  test('3rd failure within cooldown → no duplicate', async () => {
    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      failureAlert: true, failureAlertBrain: brain,
      // cooldown: 1h (default) — even 3rd failure shouldn't add a 2nd alert
    });
    let calls = 0;
    s.register({
      name: 'flaky-3',
      run: async () => { calls++; throw new Error(`boom-${calls}`); },
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    s.start();
    // Three wake-fires, each awaited on its own jobError (EVENT) — the
    // cooldown verdict is read only after the third failure has been recorded.
    for (const reason of ['first', 'second', 'third']) {
      const failed = once(s, 'jobError');
      s.wake('flaky-3', reason);
      await failed;
    }
    await s.shutdown();

    assert.equal(calls, 3, 'job ran 3x');
    const alerts = getSchedulerAlerts();
    assert.equal(alerts.length, 1, 'still only one alert (cooldown deduped 3rd)');
    // The dedupe-by-service+type in _addAlert means even if the 3rd attempt
    // got past the cooldown gate it would still produce a single alert row.
  });

  test('recovery (success after failures) clears the alert', async () => {
    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      failureAlert: true, failureAlertBrain: brain,
    });
    let mode = 'fail';
    s.register({
      name: 'flaky-4',
      run: async () => {
        if (mode === 'fail') throw new Error('still broken');
        return { ok: true };
      },
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    s.start();
    const first = once(s, 'jobError');
    s.wake('flaky-4', 'first');
    await first;
    const second = once(s, 'jobError');
    s.wake('flaky-4', 'second');
    await second;
    let alerts = getSchedulerAlerts();
    assert.equal(alerts.length, 1, 'alert active after 2 failures');

    // Now flip to success — the clear happens before jobComplete is emitted
    mode = 'ok';
    const recovered = once(s, 'jobComplete');
    s.wake('flaky-4', 'recovery');
    await recovered;
    await s.shutdown();

    alerts = getSchedulerAlerts();
    assert.equal(alerts.length, 0, 'alert cleared on successful recovery');
  });

  test('failureAlert disabled (default) writes no alerts', async () => {
    const s = new Scheduler({
      tickMs: 50, minRefireGapMs: 0,
      // failureAlert: false (omitted)
    });
    s.register({
      name: 'silent-flaky',
      run: async () => { throw new Error('whatever'); },
      intervalMs: 60000,
      pool: 'io', priority: 1,
    });
    s.start();
    // Each failure is awaited on its own jobError (EVENT); the "no alert"
    // verdict is read after the third run has already been recorded.
    for (const reason of ['a', 'b', 'c']) {
      const failed = once(s, 'jobError');
      s.wake('silent-flaky', reason);
      await failed;
    }
    await s.shutdown();

    const alerts = getSchedulerAlerts();
    assert.equal(alerts.length, 0, 'no alerts when failureAlert disabled');
  });
});

describe('failure-alert module direct API', () => {
  test('alertAfter override (1) emits on first failure', () => {
    const state = {};
    const result = failureAlert.recordJobError({
      jobName: 'direct-1',
      err: new Error('first-only'),
      state,
      brain,
      opts: { alertAfter: 1, cooldownMs: 0 },
    });
    assert.equal(result.alerted, true);
    assert.equal(result.consecutiveErrors, 1);

    const alerts = getSchedulerAlerts();
    assert.ok(alerts.some(a => a.type === 'job_failure:direct-1'));
  });

  test('cooldown 0 allows immediate re-alert (deduped by service+type)', () => {
    const state = {};
    failureAlert.recordJobError({
      jobName: 'direct-2', err: new Error('e1'), state, brain,
      opts: { alertAfter: 1, cooldownMs: 0 },
    });
    const r2 = failureAlert.recordJobError({
      jobName: 'direct-2', err: new Error('e2'), state, brain,
      opts: { alertAfter: 1, cooldownMs: 0 },
    });
    assert.equal(r2.alerted, true);
    const alerts = getSchedulerAlerts();
    const matching = alerts.filter(a => a.type === 'job_failure:direct-2');
    assert.equal(matching.length, 1, 'deduped to 1 row');
    assert.match(matching[0].message, /e2/, 'latest error wins');
  });

  test('module exports defaults', () => {
    assert.equal(failureAlert.FAILURE_ALERT_AFTER, 2);
    assert.equal(failureAlert.FAILURE_ALERT_COOLDOWN_MS, 60 * 60 * 1000);
  });
});
