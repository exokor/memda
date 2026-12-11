'use strict';
// SQLite connection-budget failures retain exponential backoff.
// Resource-governor deferrals are a scheduling outcome, not a failed run:
// they use the governor's fixed retry hint and do not poison job health.
//
// A retryable failure retries after its backoff — but only when that
// backoff is positive and shorter than the interval; otherwise the gap stays
// interval + backoff, exactly as before. Only the full-jitter test below needs
// an interval longer than the cap to observe the raw backoff; the rest of this
// file is unchanged and its assertions still hold under the new rule.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler } = require('../lib/scheduler');

const BUDGET_CODES = ['MEMDA_SQLITE_CONNECTION_BUDGET'];
const LONG_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000; // longer than every backoff cap below

// Drives a job's dispatch directly (bypassing _tick's nextEligibleAt gate) so
// consecutive-failure backoff growth can be observed without waiting out real
// wall-clock delays between iterations — mirrors the existing pattern of
// calling scheduler._tick() directly (see "diagnostic metrics" in
// tests/scheduler.test.js), one level deeper.
async function runOnce(scheduler, name) {
  const job = scheduler._jobs.get(name);
  scheduler._dispatch(job);
  await job.runPromise;
  return job;
}

function makeBudgetJob(name, code, overrides = {}) {
  return {
    name,
    intervalMs: overrides.intervalMs ?? 1000,
    priority: 5,
    run: overrides.run || (async () => {
      const err = new Error(`synthetic ${code}`);
      err.code = code;
      err.retryAfterMs = overrides.retryAfterMs ?? 1000;
      throw err;
    }),
  };
}

describe('Scheduler budget/deferral backoff', () => {
  let scheduler;

  afterEach(async () => {
    try { await scheduler?.shutdown(); } catch {}
    scheduler = null;
  });

  for (const code of BUDGET_CODES) {
    it(`grows ${code} backoff geometrically from retryAfterMs and caps at the default 300000ms`, async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0, backoffRng: () => 1 });
      const intervalMs = 1000;
      scheduler.register(makeBudgetJob('budget-job', code, { intervalMs, retryAfterMs: 1000 }));

      const capMs = 300000;
      let expected = 1000;
      for (let i = 1; i <= 10; i++) {
        const job = await runOnce(scheduler, 'budget-job');
        const delay = job.state.nextEligibleAt - job.state.lastFinishedAt - intervalMs;
        const want = Math.min(capMs, expected);
        assert.equal(delay, want, `iteration ${i}: expected backoff ${want}, got ${delay}`);
        assert.equal(job.state.consecutiveFailures, i);
        expected *= 2;
      }
    });

    it(`keeps ${code} full-jitter delay within [0, min(cap, base*2^n)]`, async () => {
      scheduler = new Scheduler({ minRefireGapMs: 0 }); // default rng (Math.random)
      const intervalMs = LONG_INTERVAL_MS;
      scheduler.register(makeBudgetJob('budget-job-jitter', code, { intervalMs, retryAfterMs: 1000 }));

      let boundMs = 1000;
      for (let i = 1; i <= 4; i++) {
        const job = await runOnce(scheduler, 'budget-job-jitter');
        const gap = job.state.nextEligibleAt - job.state.lastFinishedAt;
        // interval > cap, so a positive jittered backoff (the gap) is bounded by
        // min(cap, base*2^n); a zero draw falls back to interval + 0 = interval.
        assert.ok(gap === intervalMs || (gap > 0 && gap <= boundMs), `iteration ${i}: gap ${gap} outside (0, ${boundMs}] with fallback ${intervalMs}`);
        boundMs *= 2;
      }
    });
  }

  it('treats resource deferral as a fixed-delay scheduling outcome without failure growth', async () => {
    scheduler = new Scheduler({ minRefireGapMs: 0, backoffRng: () => 1 });
    scheduler.register(makeBudgetJob('resource-deferred', 'MEMDA_RESOURCE_DEFERRED', {
      intervalMs: 1000,
      retryAfterMs: 90000,
    }));

    for (let i = 1; i <= 50; i++) {
      const job = await runOnce(scheduler, 'resource-deferred');
      const delay = job.state.nextEligibleAt - job.state.lastFinishedAt;
      assert.equal(delay, 60000, `iteration ${i}: retry cadence must be fixed and capped at 60s`);
      assert.equal(job.state.errorCount, 0);
      assert.equal(job.state.consecutiveFailures, 0);
      assert.equal(job.state.deferralCount, i);
      assert.ok(job.state.lastDeferredAt);
    }
  });

  it('retries a deferred long-interval job from the governor hint instead of its normal interval', async () => {
    scheduler = new Scheduler({ minRefireGapMs: 0 });
    scheduler.register(makeBudgetJob('long-interval-deferred', 'MEMDA_RESOURCE_DEFERRED', {
      intervalMs: 15 * 60_000,
      retryAfterMs: 5_000,
    }));

    const job = await runOnce(scheduler, 'long-interval-deferred');
    assert.equal(job.state.nextEligibleAt - job.state.lastFinishedAt, 5_000);
    assert.equal(job.state.errorCount, 0);
    assert.equal(job.state.consecutiveFailures, 0);
  });

  it('resets backoff to baseline after a success', async () => {
    scheduler = new Scheduler({ minRefireGapMs: 0, backoffRng: () => 1 });
    const intervalMs = 1000;
    let shouldFail = true;
    scheduler.register({
      name: 'budget-job-reset',
      intervalMs,
      priority: 5,
      run: async () => {
        if (shouldFail) {
          const err = new Error('synthetic budget error');
          err.code = 'MEMDA_SQLITE_CONNECTION_BUDGET';
          err.retryAfterMs = 1000;
          throw err;
        }
        return { ok: true };
      },
    });

    let job = await runOnce(scheduler, 'budget-job-reset');
    assert.equal(job.state.nextEligibleAt - job.state.lastFinishedAt - intervalMs, 1000);

    job = await runOnce(scheduler, 'budget-job-reset');
    assert.equal(job.state.nextEligibleAt - job.state.lastFinishedAt - intervalMs, 2000);

    shouldFail = false;
    job = await runOnce(scheduler, 'budget-job-reset');
    assert.equal(job.state.consecutiveFailures, 0, 'success should reset the consecutive-failure counter');

    shouldFail = true;
    job = await runOnce(scheduler, 'budget-job-reset');
    assert.equal(
      job.state.nextEligibleAt - job.state.lastFinishedAt - intervalMs,
      1000,
      'backoff should restart from baseline after a success'
    );
  });

  it('caps backoff at the MEMDA_JOB_BACKOFF_CAP_MS env override', async () => {
    const saved = process.env.MEMDA_JOB_BACKOFF_CAP_MS;
    process.env.MEMDA_JOB_BACKOFF_CAP_MS = '5000';
    try {
      scheduler = new Scheduler({ minRefireGapMs: 0, backoffRng: () => 1 });
      const intervalMs = 1000;
      scheduler.register(makeBudgetJob('budget-job-cap', 'MEMDA_SQLITE_CONNECTION_BUDGET', { intervalMs, retryAfterMs: 1000 }));

      const expectedSeq = [1000, 2000, 4000, 5000, 5000];
      for (let i = 0; i < expectedSeq.length; i++) {
        const job = await runOnce(scheduler, 'budget-job-cap');
        const delay = job.state.nextEligibleAt - job.state.lastFinishedAt - intervalMs;
        assert.equal(delay, expectedSeq[i], `iteration ${i}: expected ${expectedSeq[i]}, got ${delay}`);
      }
    } finally {
      if (saved === undefined) delete process.env.MEMDA_JOB_BACKOFF_CAP_MS;
      else process.env.MEMDA_JOB_BACKOFF_CAP_MS = saved;
    }
  });

  it('leaves MEMDA_WORKER_REQUEST_TIMEOUT backoff unchanged (regression)', async () => {
    // Disable the timeout-cooldown mechanism (_applyFailureCooldown) so this
    // test isolates _failureBackoffMs's own (pre-existing) contribution —
    // that cooldown is unrelated to this task and untouched by it.
    scheduler = new Scheduler({
      minRefireGapMs: 0,
      timeoutBackoffBaseMs: 0,
      timeoutBackoffMaxMs: 0,
      slowRunBackoffMinMs: 25,
      slowRunBackoffMaxMs: 100,
    });
    const intervalMs = 10;
    scheduler.register({
      name: 'timeout-job',
      intervalMs,
      priority: 5,
      run: async () => {
        const err = new Error('worker request timed out');
        err.code = 'MEMDA_WORKER_REQUEST_TIMEOUT';
        throw err;
      },
    });

    const job = await runOnce(scheduler, 'timeout-job');
    const delay = job.state.nextEligibleAt - job.state.lastFinishedAt - intervalMs;
    assert.ok(delay >= 25 && delay <= 100, `expected legacy slow-run backoff shape, got ${delay}`);
    assert.equal(job.state.consecutiveTimeouts, 1, 'timeout-only counter should still track as before');
  });
});

// Rule: "a retryable failure retries after its backoff, not after the job's
// full interval" — but only when the backoff is positive AND shorter than the
// interval; otherwise the gap is interval + backoff (today's behaviour). Every
// case below drives one run through scheduler._dispatch and reads nextEligibleAt.
describe('Scheduler retryable-failure gap', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WEEK_MS = 7 * DAY_MS;
  let scheduler;

  afterEach(async () => {
    try { await scheduler?.shutdown(); } catch {}
    scheduler = null;
  });

  function registerThrower(name, intervalMs, code, descriptor = {}) {
    scheduler.register({
      name,
      intervalMs,
      priority: 5,
      ...descriptor,
      run: async () => { const err = new Error(code || 'boom'); if (code) err.code = code; throw err; },
    });
  }

  it('a retryable failure on a weekly job retries after its backoff, not the full interval', async () => {
    scheduler = new Scheduler({ minRefireGapMs: 0, slowRunBackoffMinMs: 25, slowRunBackoffMaxMs: 10 * 60_000 });
    registerThrower('weekly-lock', WEEK_MS, 'SQLITE_WRITE_LOCK_BUSY');

    const job = await runOnce(scheduler, 'weekly-lock');
    const gap = job.state.nextEligibleAt - job.state.lastFinishedAt;
    assert.ok(gap <= 10 * 60_000, `retry gap ${gap} must be <= slowRunBackoffMaxMs, not >= 7 days`);
    assert.ok(gap >= 25, `retry gap ${gap} must be at least the backoff/min-refire floor`);
    assert.ok(gap < WEEK_MS, 'a retryable failure must not wait a full interval plus backoff');
  });

  it('a non-retryable failure keeps the full interval (regression)', async () => {
    scheduler = new Scheduler({ minRefireGapMs: 0 });
    scheduler.register({ name: 'weekly-boom', intervalMs: WEEK_MS, priority: 5, run: async () => { throw new Error('boom'); } });

    const job = await runOnce(scheduler, 'weekly-boom');
    assert.ok(
      job.state.nextEligibleAt - job.state.lastFinishedAt >= WEEK_MS,
      'a non-retryable failure still waits out its full interval',
    );
  });

  it('past the ladder (> 4 retryable failures) the gap returns to >= the interval', async () => {
    scheduler = new Scheduler({ minRefireGapMs: 0, slowRunBackoffMinMs: 25, slowRunBackoffMaxMs: 10 * 60_000 });
    registerThrower('weekly-lock-ladder', WEEK_MS, 'SQLITE_WRITE_LOCK_BUSY');

    let job;
    for (let i = 1; i <= 5; i++) job = await runOnce(scheduler, 'weekly-lock-ladder');
    assert.equal(job.state.errorCount, 5);
    assert.ok(
      job.state.nextEligibleAt - job.state.lastFinishedAt >= WEEK_MS,
      'past the ladder the gap is intervalMs + backoffMs again',
    );
  });

  it('a job with intervalMs shorter than the backoff keeps intervalMs + backoff', async () => {
    scheduler = new Scheduler({ minRefireGapMs: 0, slowRunBackoffMinMs: 60_000, slowRunBackoffMaxMs: 600_000 });
    registerThrower('short-interval-lock', 1_000, 'SQLITE_WRITE_LOCK_BUSY');

    const job = await runOnce(scheduler, 'short-interval-lock');
    const gap = job.state.nextEligibleAt - job.state.lastFinishedAt;
    // interval (1 s) < backoff (60 s floor), so the gap stays interval + backoff.
    assert.equal(gap, 1_000 + 60_000, `expected interval + backoff, got ${gap}`);
  });

  it('a retryable failure with a zero backoff still waits at least the interval', async () => {
    scheduler = new Scheduler({ minRefireGapMs: 0 });
    // adaptiveBackoff:false nulls _failureBackoffMs's contribution (backoff 0), so
    // min(interval, backoff) would collapse the retry to the 2 s floor — it must not.
    registerThrower('no-backoff-lock', 60_000, 'SQLITE_WRITE_LOCK_BUSY', { adaptiveBackoff: false });

    const job = await runOnce(scheduler, 'no-backoff-lock');
    const gap = job.state.nextEligibleAt - job.state.lastFinishedAt;
    assert.ok(gap >= 60_000, `a zero-backoff retryable failure must not collapse below the interval, got ${gap}`);
  });
});
