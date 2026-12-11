'use strict';

// "every retry on a dev instance
// produces a memda.retry record with a layer" — this test proves it directly against each of the
// six retry engines lib/kernel/retry-policy.js's header comment names, using the diag ring
// (lib/kernel/diag-retry.js) rather than a live dev instance, so it runs hermetically.

const assert = require('node:assert/strict');
const test = require('node:test');
const { getRetryRecords, __clearRetryRecords } = require('../lib/kernel/diag-retry');

function lastRecordFor(layer) {
  const records = getRetryRecords();
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].layer === layer) return records[i];
  }
  return null;
}

test.beforeEach(() => { __clearRetryRecords(); });

test('kernel retry records: channel-retry (channels/channel-retry.js) emits on retry', async () => {
  const { retryablePoll } = require('../channels/channel-retry.js');
  let calls = 0;
  await retryablePoll('test_channel', async () => {
    calls += 1;
    if (calls < 2) {
      const err = new Error('ECONNRESET');
      err.code = 'ECONNRESET';
      throw err;
    }
    return 'ok';
  }, { delay: () => Promise.resolve() });
  const rec = lastRecordFor('channel');
  assert.ok(rec, 'expected a channel-layer memda.retry record');
  assert.equal(rec.kind, 'NETWORK_TRANSIENT');
  assert.ok(rec.attempt >= 1);
});

test('kernel retry records: llm/retry.js withRetry emits on retry', async () => {
  const { withRetry } = require('../llm/retry.js');
  let calls = 0;
  const origLog = console.log;
  const origSetTimeout = global.setTimeout;
  console.log = () => {};
  // withRetry has no injectable sleep — collapse the real backoff wait so this test doesn't
  // burn RETRY_INITIAL_DELAY (2s) of real wall-clock time.
  global.setTimeout = (fn) => { fn(); return 0; };
  try {
    await withRetry(async () => {
      calls += 1;
      if (calls < 2) {
        const err = new Error('rate limited');
        err.status = 429;
        throw err;
      }
      return 'ok';
    }, 2);
  } finally {
    console.log = origLog;
    global.setTimeout = origSetTimeout;
  }
  const rec = lastRecordFor('llm');
  assert.ok(rec, 'expected an llm-layer memda.retry record');
  assert.equal(rec.operation, 'chat');
});

test('kernel retry records: boot-job-retry.js emits on retry', async () => {
  const { startBootJobWithRetry } = require('../lib/boot-job-retry.js');
  let calls = 0;
  const job = startBootJobWithRetry('test_boot_job', async () => {
    calls += 1;
    if (calls < 2) {
      const err = new Error('deferred');
      err.code = 'MEMDA_RESOURCE_DEFERRED';
      err.retryAfterMs = 1;
      throw err;
    }
    return 'ok';
  }, {
    maxElapsedMs: 5000,
    maxRetryMs: 10,
    setTimer: (cb) => { cb(); return null; },
    clearTimer: () => {},
    logger: { error: () => {}, warn: () => {} },
  });
  await job.completion;
  const rec = lastRecordFor('boot');
  assert.ok(rec, 'expected a boot-layer memda.retry record');
  assert.equal(rec.operation, 'test_boot_job');
  assert.equal(rec.kind, 'RESOURCE_DEFERRED');
});

test('kernel retry records: job-breaker.js emits on cooldown-open', () => {
  const { JobBreakerRegistry } = require('../lib/job-breaker.js');
  const registry = new JobBreakerRegistry({ enabled: true, logger: () => {}, config: { consecutiveFailuresToOpen: 1 } });
  registry.recordOutcome('test_job', { success: false, isTimeout: true });
  const rec = lastRecordFor('job-breaker');
  assert.ok(rec, 'expected a job-breaker-layer memda.retry record');
  assert.equal(rec.kind, 'WATCHDOG_TIMEOUT');
});

test('kernel retry records: scheduler.js timeout-cooldown curve emits on retry', async () => {
  const { Scheduler } = require('../lib/scheduler.js');
  const scheduler = new Scheduler({ minRefireGapMs: 0 });
  try {
    const job = { descriptor: { timeoutBackoffBaseMs: 10, timeoutBackoffMaxMs: 100 }, state: {} };
    const err = new Error('timed out');
    err.code = 'MEMDA_SCHEDULER_WATCHDOG_TIMEOUT';
    scheduler._applyFailureCooldown(job, err, Date.now());
    const rec = lastRecordFor('scheduler');
    assert.ok(rec, 'expected a scheduler-layer memda.retry record');
    assert.equal(rec.operation, 'timeout_cooldown');
  } finally {
    await scheduler.shutdown?.();
  }
});

test('kernel retry records: idle-poll-backoff.js emits on escalation', () => {
  const { createIdlePollTracker } = require('../channels/idle-poll-backoff.js');
  const tracker = createIdlePollTracker({ channel: 'test_idle_channel', baseIntervalMs: 10, maxBackoffMs: 1000 });
  tracker.recordPoll(false);
  tracker.getNextInterval();
  tracker.recordPoll(false);
  tracker.getNextInterval();
  const rec = lastRecordFor('channel');
  assert.ok(rec, 'expected a channel-layer memda.retry record from idle-poll escalation');
  assert.equal(rec.kind, 'NONE');
});
