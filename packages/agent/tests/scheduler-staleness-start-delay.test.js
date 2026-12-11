'use strict';
// @test-inputs: ../lib/scheduler.js
//
// getJobsStaleness() must not flag a job as stale before its own startDelayMs has elapsed. Without
// that, a job registered with intervalMs 2000 / startDelayMs 75000 reads stale seconds after boot,
// well before its first run is due; a job with 5000 / 60000 behaves the same way. The baseline for
// a job with no recorded success is boot + startDelayMs: a job is stale only once 3x its interval
// has passed since its FIRST run was due.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler } = require('../lib/scheduler');

const BOOT_AT = 1_700_000_000_000;

function freshScheduler(t) {
  const scheduler = new Scheduler({ tickMs: 50, shutdownTimeoutMs: 500, minRefireGapMs: 0 });
  // Pure computation only: set the boot time directly instead of start() (no tick loop, no dispatch).
  scheduler._startedAt = BOOT_AT;
  t.after(async () => { await scheduler.shutdown(); });
  return scheduler;
}

function job(name, intervalMs, startDelayMs) {
  return { name, intervalMs, startDelayMs, run: async () => ({ ok: true }) };
}

test('a delayed job that has not reached its first run is not stale', (t) => {
  const scheduler = freshScheduler(t);
  scheduler.register(job('brain-join-import', 2000, 75000));
  scheduler.register(job('brain-clock-seed', 5000, 60000));
  // 30 s after boot: both are far past 3x their interval since boot, but neither is due yet.
  const result = scheduler.getJobsStaleness({ nowMs: BOOT_AT + 30000 });
  assert.equal(result.count, 0, JSON.stringify(result));
  assert.deepEqual(result.names, []);
});

test('a delayed job with no success goes stale 3x its interval after its first run was due', (t) => {
  const scheduler = freshScheduler(t);
  scheduler.register(job('brain-join-import', 2000, 75000));
  assert.equal(scheduler.getJobsStaleness({ nowMs: BOOT_AT + 75000 + 6000 }).count, 0, 'exactly at the threshold is not stale');
  const result = scheduler.getJobsStaleness({ nowMs: BOOT_AT + 75000 + 6001 });
  assert.equal(result.count, 1);
  assert.equal(result.worst.name, 'brain-join-import');
  assert.equal(result.worst.threshold_ms, 6000);
});

test('a job without a start delay keeps the boot baseline', (t) => {
  const scheduler = freshScheduler(t);
  scheduler.register(job('tick', 1000, 0));
  assert.equal(scheduler.getJobsStaleness({ nowMs: BOOT_AT + 3000 }).count, 0);
  assert.equal(scheduler.getJobsStaleness({ nowMs: BOOT_AT + 3001 }).count, 1);
});

test('a recorded success still wins over the start-delay baseline', (t) => {
  const scheduler = freshScheduler(t);
  scheduler.register(job('brain-join-import', 2000, 75000));
  scheduler._jobs.get('brain-join-import').state.lastSuccessAt = BOOT_AT + 80000;
  assert.equal(scheduler.getJobsStaleness({ nowMs: BOOT_AT + 86000 }).count, 0);
  assert.equal(scheduler.getJobsStaleness({ nowMs: BOOT_AT + 86001 }).count, 1);
});
