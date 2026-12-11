'use strict';

// Characterization pins for the six retry/backoff engines
// BEFORE they delegate delay computation to lib/kernel/retry-policy.js. Every assertion below
// was recorded against the pre-delegation engine; the delegation swap must keep this file
// green unchanged. Each engine's *distinctive* shape is what's pinned — jitter bounds with an
// injected rng, breaker open/half-open ladder, idle-poll ceiling, boot-retry budget, fixed
// channel schedule, llm cap/band — not the kernel's own curve (tests/kernel-retry-policy.test.js).

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { Scheduler } = require('../lib/scheduler');
const { JobBreakerRegistry } = require('../lib/job-breaker');
const { startBootJobWithRetry } = require('../lib/boot-job-retry');
const { retryablePoll, DEFAULT_BACKOFF_MS, DEFAULT_MAX_ATTEMPTS } = require('../channels/channel-retry');
const { createIdlePollTracker } = require('../channels/idle-poll-backoff');
const llmRetry = require('../llm/retry');

describe('scheduler budget backoff (full jitter, retryAfterMs-seeded, capped)', () => {
  const schedulers = [];
  after(async () => { for (const s of schedulers) await s.shutdown(); });
  function make(rng) {
    const s = new Scheduler({ minRefireGapMs: 0, backoffRng: rng });
    schedulers.push(s);
    return s;
  }
  const failure = (retryAfterMs) => ({ code: 'MEMDA_SQLITE_CONNECTION_BUDGET', retryAfterMs });
  const job = (consecutiveFailures) => ({ descriptor: {}, state: { consecutiveFailures } });

  it('rng=1 yields the exact ceiling: retryAfterMs·2^(n-1), floored at 1s, capped at 300000', () => {
    const s = make(() => 1);
    const seq = [];
    for (let n = 1; n <= 12; n++) seq.push(s._budgetBackoffMs(job(n), failure(1000)));
    assert.deepEqual(seq, [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000, 300000]);
    assert.equal(s._budgetBackoffMs(job(1), failure(250)), 1000, 'retryAfterMs floors at 1s');
    assert.equal(s._budgetBackoffMs(job(1), failure(undefined)), 1000, 'missing retryAfterMs floors at 1s');
    assert.equal(s._budgetBackoffMs(job(1), failure(900000)), 300000, 'seed above cap is capped');
    assert.equal(s._budgetBackoffMs(job(0), failure(1000)), 1000, 'consecutiveFailures 0/undefined behaves as 1');
    assert.equal(s._budgetBackoffMs(job(undefined), failure(1000)), 1000);
  });

  it('rng scales the ceiling linearly and rounds (full jitter: [0, ceiling])', () => {
    const s = make(() => 0.37);
    assert.equal(s._budgetBackoffMs(job(3), failure(1000)), Math.round(0.37 * 4000));
    assert.equal(s._budgetBackoffMs(job(20), failure(1000)), Math.round(0.37 * 300000));
    const zero = make(() => 0);
    assert.equal(zero._budgetBackoffMs(job(5), failure(1000)), 0);
  });

  it('a huge consecutiveFailures count never overflows past the cap', () => {
    const s = make(() => 1);
    assert.equal(s._budgetBackoffMs(job(500), failure(1000)), 300000);
  });
});

describe('scheduler timeout cooldown (_applyFailureCooldown: base·2^min(8,n-1) capped)', () => {
  const schedulers = [];
  after(async () => { for (const s of schedulers) await s.shutdown(); });
  it('doubles per consecutive timeout, exponent caps at 8, delay caps at max', () => {
    const s = new Scheduler({ minRefireGapMs: 0, timeoutBackoffBaseMs: 1000, timeoutBackoffMaxMs: 1_000_000 });
    schedulers.push(s);
    const job = { descriptor: {}, state: {} };
    const err = { code: 'MEMDA_WORKER_REQUEST_TIMEOUT' };
    const seq = [];
    for (let n = 1; n <= 11; n++) {
      const until = s._applyFailureCooldown(job, err, 5000);
      seq.push(until - 5000);
    }
    assert.deepEqual(seq, [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 256000, 256000]);
    assert.equal(job.state.consecutiveTimeouts, 11);
    const capped = new Scheduler({ minRefireGapMs: 0, timeoutBackoffBaseMs: 1000, timeoutBackoffMaxMs: 3000 });
    schedulers.push(capped);
    const j2 = { descriptor: {}, state: {} };
    assert.deepEqual([1, 2, 3].map(() => capped._applyFailureCooldown(j2, err, 0)), [1000, 2000, 3000]);
    // descriptor override wins over the scheduler default
    const j3 = { descriptor: { timeoutBackoffBaseMs: 10, timeoutBackoffMaxMs: 25 }, state: {} };
    assert.deepEqual([1, 2, 3].map(() => capped._applyFailureCooldown(j3, err, 0)), [10, 20, 25]);
    // max below base: the max wins (min(max, base))
    const j4 = { descriptor: { timeoutBackoffBaseMs: 100, timeoutBackoffMaxMs: 40 }, state: {} };
    assert.equal(capped._applyFailureCooldown(j4, err, 0), 40);
  });
  it('non-timeout errors reset the counter and return 0; zero base/max disables cooldown', () => {
    const s = new Scheduler({ minRefireGapMs: 0, timeoutBackoffBaseMs: 1000, timeoutBackoffMaxMs: 9000 });
    schedulers.push(s);
    const job = { descriptor: {}, state: { consecutiveTimeouts: 4 } };
    assert.equal(s._applyFailureCooldown(job, { code: 'SOMETHING_ELSE' }, 0), 0);
    assert.equal(job.state.consecutiveTimeouts, 0);
    assert.equal(job.state.timeoutCooldownUntil, null);
    const off = new Scheduler({ minRefireGapMs: 0, timeoutBackoffBaseMs: 0, timeoutBackoffMaxMs: 0 });
    schedulers.push(off);
    const j = { descriptor: {}, state: {} };
    assert.equal(off._applyFailureCooldown(j, { code: 'MEMDA_SCHEDULER_WATCHDOG_TIMEOUT' }, 0), 0);
    assert.equal(j.state.consecutiveTimeouts, 1);
    assert.equal(j.state.timeoutCooldownUntil, null);
  });
});

describe('scheduler slow-run failure backoff (_failureBackoffMs: base·min(8,2^min(3,n-1)) capped)', () => {
  const schedulers = [];
  after(async () => { for (const s of schedulers) await s.shutdown(); });
  it('multiplier ladder 1,2,4,8 then plateaus; base = max(min, min(max, interval), duration/4)', () => {
    const s = new Scheduler({ minRefireGapMs: 0, slowRunBackoffMinMs: 1000, slowRunBackoffMaxMs: 20_000 });
    schedulers.push(s);
    const timeout = { code: 'MEMDA_WORKER_REQUEST_TIMEOUT' };
    const seq = [];
    for (let n = 1; n <= 6; n++) seq.push(s._failureBackoffMs({ descriptor: { intervalMs: 1500 }, state: { errorCount: n } }, timeout, 0));
    assert.deepEqual(seq, [1500, 3000, 6000, 12000, 12000, 12000]);
    // duration term: 0.25 * 30000 = 7500 > interval → base 7500; n=4 → 60000 capped to 20000
    assert.equal(s._failureBackoffMs({ descriptor: { intervalMs: 1500 }, state: { errorCount: 4 } }, timeout, 30_000), 20_000);
    // a duration term above max is still capped to max even at n=1
    assert.equal(s._failureBackoffMs({ descriptor: { intervalMs: 1500 }, state: { errorCount: 1 } }, timeout, 200_000), 20_000);
    // interval above max is clamped to max before the multiplier
    assert.equal(s._failureBackoffMs({ descriptor: { intervalMs: 90_000 }, state: { errorCount: 1 } }, timeout, 0), 20_000);
    // interval below min → min
    assert.equal(s._failureBackoffMs({ descriptor: { intervalMs: 10 }, state: { errorCount: 2 } }, timeout, 0), 2000);
    // errorCount 0/undefined behaves as 1
    assert.equal(s._failureBackoffMs({ descriptor: { intervalMs: 1500 }, state: {} }, timeout, 0), 1500);
  });
  it('only timeout-class failures back off; budget code takes the budget-backoff path; disabled → 0', () => {
    const s = new Scheduler({ minRefireGapMs: 0, slowRunBackoffMinMs: 1000, slowRunBackoffMaxMs: 20_000, backoffRng: () => 1 });
    schedulers.push(s);
    const job = { descriptor: { intervalMs: 1500 }, state: { errorCount: 2, consecutiveFailures: 3 } };
    assert.equal(s._failureBackoffMs(job, { code: 'ENOENT', message: 'nope' }, 0), 0);
    assert.equal(s._failureBackoffMs(job, { message: 'operation timeout' }, 0), 3000, 'message /timeout/i is retryable');
    assert.equal(s._failureBackoffMs(job, { code: 'SQLITE_WRITE_LOCK_BUSY' }, 0), 3000);
    assert.equal(s._failureBackoffMs(job, { code: 'MEMDA_SQLITE_CONNECTION_BUDGET', retryAfterMs: 1000 }, 0), 4000, 'budget path: 1000·2^(3-1)');
    assert.equal(s._failureBackoffMs({ ...job, descriptor: { ...job.descriptor, adaptiveBackoff: false } }, { code: 'SQLITE_WRITE_LOCK_BUSY' }, 0), 0);
    const off = new Scheduler({ minRefireGapMs: 0, slowRunBackoffEnabled: false });
    schedulers.push(off);
    assert.equal(off._failureBackoffMs(job, { code: 'SQLITE_WRITE_LOCK_BUSY' }, 0), 0);
  });
});

describe('job-breaker cooldown ladder (open → half-open probe → re-open at ×factor, capped)', () => {
  function make(config) {
    let now = 1_000_000;
    const registry = new JobBreakerRegistry({ now: () => now, logger: () => {}, config });
    return { registry, advance: (ms) => { now += ms; } };
  }
  function tripOpen(registry, job, n) {
    for (let i = 0; i < n; i++) registry.recordOutcome(job, { success: false, isTimeout: true });
  }
  it('factor 2: base, 2·base, 4·base … capped at max; snapshot shape is stable', () => {
    const { registry, advance } = make({ consecutiveFailuresToOpen: 3, baseCooldownMs: 1000, maxCooldownMs: 5000, backoffFactor: 2, halfOpenProbes: 1 });
    tripOpen(registry, 'j', 3);
    assert.equal(registry.getState('j').state, 'open');
    const ladder = [registry.getState('j').cooldownMs];
    for (let i = 0; i < 5; i++) {
      advance(registry.getState('j').cooldownMs + 1);
      assert.deepEqual(registry.admit('j'), { allowed: true, isProbe: true });
      registry.recordOutcome('j', { success: false, isTimeout: true });
      ladder.push(registry.getState('j').cooldownMs);
    }
    assert.deepEqual(ladder, [1000, 2000, 4000, 5000, 5000, 5000]);
    // Pre-existing snapshot keys must all survive (additive-only: `ladderStep` is new).
    for (const key of ['consecutiveTimeouts', 'cooldownMs', 'openedAt', 'probesUsed', 'state', 'totalSkips']) {
      assert.ok(key in registry.getState('j'), `getState() lost pre-existing key ${key}`);
    }
  });
  it('factor 3: base, 3·base, 9·base … capped', () => {
    const { registry, advance } = make({ consecutiveFailuresToOpen: 1, baseCooldownMs: 100, maxCooldownMs: 1000, backoffFactor: 3, halfOpenProbes: 1 });
    tripOpen(registry, 'j', 1);
    const ladder = [registry.getState('j').cooldownMs];
    for (let i = 0; i < 4; i++) {
      advance(registry.getState('j').cooldownMs + 1);
      registry.admit('j');
      registry.recordOutcome('j', { success: false, isTimeout: true });
      ladder.push(registry.getState('j').cooldownMs);
    }
    assert.deepEqual(ladder, [100, 300, 900, 1000, 1000]);
  });
  it('an inconclusive (non-timeout) probe re-opens at the SAME cooldown — no ladder step', () => {
    const { registry, advance } = make({ consecutiveFailuresToOpen: 1, baseCooldownMs: 100, maxCooldownMs: 1000, backoffFactor: 2, halfOpenProbes: 1 });
    tripOpen(registry, 'j', 1);
    advance(101); registry.admit('j');
    registry.recordOutcome('j', { success: false, isTimeout: true });
    assert.equal(registry.getState('j').cooldownMs, 200);
    advance(201); registry.admit('j');
    registry.recordOutcome('j', { success: false, isTimeout: false });
    assert.equal(registry.getState('j').state, 'open');
    assert.equal(registry.getState('j').cooldownMs, 200, 'inconclusive probe keeps the cooldown');
    advance(201); registry.admit('j');
    registry.recordOutcome('j', { success: false, isTimeout: true });
    assert.equal(registry.getState('j').cooldownMs, 400, 'the next timeout probe steps from 200, not from base');
    // success closes and resets: the next open starts again at base
    advance(401); registry.admit('j');
    registry.recordOutcome('j', { success: true });
    assert.equal(registry.getState('j').state, 'closed');
    assert.equal(registry.getState('j').cooldownMs, 0);
    tripOpen(registry, 'j', 1);
    assert.equal(registry.getState('j').cooldownMs, 100);
  });
  it('while open within cooldown: admit() is denied and counts skips; at most halfOpenProbes probes', () => {
    const { registry, advance } = make({ consecutiveFailuresToOpen: 1, baseCooldownMs: 100, maxCooldownMs: 1000, backoffFactor: 2, halfOpenProbes: 1 });
    tripOpen(registry, 'j', 1);
    assert.deepEqual(registry.admit('j'), { allowed: false, isProbe: false });
    advance(50);
    assert.deepEqual(registry.admit('j'), { allowed: false, isProbe: false });
    assert.equal(registry.getState('j').totalSkips, 2);
    advance(51);
    assert.deepEqual(registry.admit('j'), { allowed: true, isProbe: true });
    assert.deepEqual(registry.admit('j'), { allowed: false, isProbe: false }, 'second probe denied while the first is outstanding');
    assert.equal(registry.getState('j').totalSkips, 3);
  });
});

describe('idle-poll backoff ceiling (multiplier ladder, capped, reset on traffic)', () => {
  it('defaults: base×[1,2,4,6,12] capped at 60s', () => {
    const t = createIdlePollTracker({ channel: 'x', baseIntervalMs: 5000 });
    const seq = [t.getNextInterval()];
    for (let i = 0; i < 6; i++) { t.recordPoll(false); seq.push(t.getNextInterval()); }
    assert.deepEqual(seq, [5000, 10000, 20000, 30000, 60000, 60000, 60000]);
    t.recordPoll(true);
    assert.equal(t.getNextInterval(), 5000);
    assert.deepEqual(t.getStatus(), { channel: 'x', consecutive_empty: 0, base_interval_ms: 5000, current_interval_ms: 5000, max_backoff_ms: 60000 });
  });
  it('base 10s hits the cap at the 4th step; custom ladder + cap honored; cap below base wins', () => {
    const t = createIdlePollTracker({ channel: 'x', baseIntervalMs: 10_000 });
    const seq = [t.getNextInterval()];
    for (let i = 0; i < 4; i++) { t.recordPoll(false); seq.push(t.getNextInterval()); }
    assert.deepEqual(seq, [10000, 20000, 40000, 60000, 60000]);
    const c = createIdlePollTracker({ channel: 'x', baseIntervalMs: 1000, escalationMultipliers: [1, 5, 10], maxBackoffMs: 7000 });
    const cs = [c.getNextInterval()];
    for (let i = 0; i < 3; i++) { c.recordPoll(false); cs.push(c.getNextInterval()); }
    assert.deepEqual(cs, [1000, 5000, 7000, 7000]);
    const low = createIdlePollTracker({ channel: 'x', baseIntervalMs: 5000, maxBackoffMs: 2000 });
    assert.equal(low.getNextInterval(), 2000, 'a cap below base clamps even the base');
    const r = createIdlePollTracker({ channel: 'x', baseIntervalMs: 5000 });
    r.recordPoll(false); r.recordPoll(false); r.getNextInterval(); r.reset();
    assert.equal(r.getNextInterval(), 5000);
  });
});

describe('boot-job retry budget (retryAfterMs-seeded, floored 1s, capped maxRetryMs, elapsed budget)', () => {
  function harness({ maxElapsedMs, maxRetryMs, plan }) {
    let now = 0;
    const delays = [];
    let attempts = 0;
    const reports = [];
    const controller = startBootJobWithRetry('job', async () => {
      attempts += 1;
      const step = plan[attempts - 1];
      if (step === 'ok') return `ok@${attempts}`;
      const error = new Error('deferred');
      error.code = step.code || 'MEMDA_RESOURCE_DEFERRED';
      if (step.retryAfterMs !== undefined) error.retryAfterMs = step.retryAfterMs;
      throw error;
    }, {
      now: () => now,
      maxElapsedMs,
      maxRetryMs,
      logger: { error() {}, warn() {} },
      onReport: (details) => reports.push(details),
      setTimer(fn, delay) { delays.push(delay); now += delay; fn(); return { unref() {} }; },
      clearTimer() {},
    });
    return { controller, delays, reports, attempts: () => attempts };
  }
  it('delay = min(maxRetryMs, max(1000, retryAfterMs)); missing/small hints floor at 1s', async () => {
    const h = harness({ maxElapsedMs: 600_000, maxRetryMs: 60_000, plan: [
      { retryAfterMs: 90_000 }, { retryAfterMs: 200 }, { retryAfterMs: undefined }, { retryAfterMs: 2500 }, 'ok',
    ] });
    const result = await h.controller.completion;
    assert.deepEqual(h.delays, [60_000, 1000, 1000, 2500]);
    assert.deepEqual(result, { ok: true, name: 'job', attempts: 5, value: 'ok@5' });
    const first = await h.controller.firstAttempt;
    assert.equal(first.ok, false);
    assert.equal(first.error.code, 'MEMDA_RESOURCE_DEFERRED');
    assert.equal(h.reports.length, 0);
  });
  it('a retry that would overrun maxElapsedMs is not scheduled — reported instead, with attempts + elapsed', async () => {
    const h = harness({ maxElapsedMs: 120_000, maxRetryMs: 60_000, plan: [
      { retryAfterMs: 60_000 }, { retryAfterMs: 60_000 }, { retryAfterMs: 60_000 }, 'ok',
    ] });
    const result = await h.controller.completion;
    assert.deepEqual(h.delays, [60_000, 60_000]);
    assert.equal(h.attempts(), 3);
    assert.equal(result.ok, false);
    assert.equal(result.reported, true);
    assert.equal(result.attempts, 3);
    assert.equal(result.elapsed_ms, 120_000);
    assert.equal(result.code, 'MEMDA_RESOURCE_DEFERRED');
    assert.equal(h.reports.length, 1);
  });
  it('a non-deferral error is terminal on the first attempt (no retry, no delay)', async () => {
    const h = harness({ maxElapsedMs: 120_000, maxRetryMs: 60_000, plan: [{ code: 'EFATAL', retryAfterMs: 1000 }, 'ok'] });
    const result = await h.controller.completion;
    assert.deepEqual(h.delays, []);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EFATAL');
    assert.equal(result.attempts, 1);
  });
  it('maxElapsedMs/maxRetryMs floor at 1s; a deferral after the budget elapsed reports immediately', async () => {
    const h = harness({ maxElapsedMs: 10, maxRetryMs: 10, plan: [{ retryAfterMs: 5000 }, { retryAfterMs: 5000 }, 'ok'] });
    const result = await h.controller.completion;
    // maxRetryMs floors to 1000, maxElapsedMs floors to 1000: first retry (1000) fits exactly (0+1000 > 1000 is false)
    assert.deepEqual(h.delays, [1000]);
    assert.equal(result.ok, false);
    assert.equal(result.attempts, 2);
    assert.equal(result.elapsed_ms, 1000);
  });
  it('the first attempt runs on a microtask, not synchronously inside startBootJobWithRetry', async () => {
    let ran = false;
    const controller = startBootJobWithRetry('job', async () => { ran = true; return 1; }, { logger: { error() {}, warn() {} } });
    assert.equal(ran, false);
    await controller.completion;
    assert.equal(ran, true);
  });
});

describe('channel-retry fixed schedule ([1s,3s,10s], clamped to the last entry beyond its length)', () => {
  it('defaults: 3 attempts, delays 1000 then 3000; a longer budget clamps to 10000', async () => {
    assert.deepEqual(DEFAULT_BACKOFF_MS, [1000, 3000, 10_000]);
    assert.equal(DEFAULT_MAX_ATTEMPTS, 3);
    const delays = [];
    let calls = 0;
    await assert.rejects(retryablePoll('telegram', async () => { calls++; throw Object.assign(new Error('x'), { status: 503 }); }, {
      delay: (ms) => { delays.push(ms); return Promise.resolve(); },
    }), /x/);
    assert.equal(calls, 3);
    assert.deepEqual(delays, [1000, 3000]);
    const d2 = [];
    await assert.rejects(retryablePoll('telegram', async () => { throw Object.assign(new Error('y'), { status: 429 }); }, {
      maxAttempts: 6, delay: (ms) => { d2.push(ms); return Promise.resolve(); },
    }), /y/);
    assert.deepEqual(d2, [1000, 3000, 10_000, 10_000, 10_000]);
  });
  it('auth/fatal classifications never wait; success after retry returns the value', async () => {
    const delays = [];
    let n = 0;
    await assert.rejects(retryablePoll('imessage', async () => { throw Object.assign(new Error('nope'), { status: 401 }); }, { delay: (ms) => { delays.push(ms); } }), /nope/);
    assert.deepEqual(delays, []);
    const value = await retryablePoll('telegram', async () => { n++; if (n < 3) throw new Error('ECONNRESET'); return 'got'; }, { delay: (ms) => { delays.push(ms); } });
    assert.equal(value, 'got');
    assert.deepEqual(delays, [1000, 3000]);
    // an empty backoffMs array falls back to the default schedule
    const d3 = [];
    await assert.rejects(retryablePoll('telegram', async () => { throw new Error('socket hang up'); }, { backoffMs: [], delay: (ms) => { d3.push(ms); } }));
    assert.deepEqual(d3, [1000, 3000]);
  });
});

describe('llm/retry curve (2s·2^n capped at 30s; outer step equal-jitter band 0.5x..1.5x)', () => {
  it('parseRetryDelay fallback is 0-indexed exponential capped at 30000', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 20].map((n) => llmRetry.parseRetryDelay(null, n)), [2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    assert.equal(llmRetry.parseRetryDelay({ headers: { 'retry-after-ms': '123' } }, 0), 123);
    assert.equal(llmRetry.parseRetryDelay({ headers: { 'retry-after': '2' } }, 0), 2000);
    assert.equal(llmRetry.parseRetryDelay({ headers: { 'retry-after': '99' } }, 0), 30000, 'header advice is capped too');
  });
  it('outerRetryDelay: server advice wins verbatim; otherwise base·(0.5+r) capped at 30000, rounded', () => {
    assert.equal(llmRetry.outerRetryDelay({ retryAfterMs: 777 }, 3), 777);
    assert.equal(llmRetry.outerRetryDelay({ retryAfterMs: 90_000 }, 0), 90_000, 'server advice is NOT capped');
    const at = (attempt, r) => llmRetry.outerRetryDelay({}, attempt, { random: () => r });
    assert.equal(at(0, 0), 1000);
    assert.equal(at(0, 0.5), 2000);
    assert.equal(at(0, 1), 3000);
    assert.equal(at(1, 0.25), 3000);
    assert.equal(at(2, 0.1), Math.round(8000 * 0.6));
    assert.equal(at(3, 1), 24000);
    assert.equal(at(4, 0.1), Math.round(30000 * 0.6), 'base caps at 30000 before the band');
    assert.equal(at(4, 1), 30000, 'band result caps at 30000');
    assert.equal(at(-5, 0), 1000, 'negative attempt clamps to 0');
    assert.equal(llmRetry.outerRetryDelay({}, 0, { random: () => NaN }), 1000, 'NaN rng is treated as 0');
    assert.equal(llmRetry.outerRetryDelay({}, 0, { random: () => 7 }), 3000, 'rng above 1 clamps to 1');
  });
  it('withRetry sleeps the parseRetryDelay curve between retryable failures and stops on maxRetries', async () => {
    const delays = [];
    const origSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return origSetTimeout(fn, 0, ...rest); };
    const origLog = console.log;
    console.log = () => {};
    try {
      let n = 0;
      const value = await llmRetry.withRetry(async () => { n++; if (n < 4) throw Object.assign(new Error('overloaded'), { status: 529 }); return 'done'; }, 5);
      assert.equal(value, 'done');
      assert.deepEqual(delays, [2000, 4000, 8000]);
      delays.length = 0;
      let m = 0;
      await assert.rejects(llmRetry.withRetry(async () => { m++; throw Object.assign(new Error('rate limit'), { status: 429 }); }, 2), /rate limit/);
      assert.equal(m, 3, 'maxRetries=2 → 3 calls');
      assert.deepEqual(delays, [2000, 4000]);
      delays.length = 0;
      let k = 0;
      await assert.rejects(llmRetry.withRetry(async () => { k++; throw Object.assign(new Error('bad request'), { status: 400 }); }, 3), /bad request/);
      assert.equal(k, 1, 'non-retryable: one call, no sleep');
      assert.deepEqual(delays, []);
    } finally {
      global.setTimeout = origSetTimeout;
      console.log = origLog;
    }
  });
  it('fetchWithRetry: attempts = maxRetries+1, delay from headers else the curve', async () => {
    const delays = [];
    const origSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return origSetTimeout(fn, 0, ...rest); };
    try {
      let n = 0;
      const _fetch = async () => {
        n++;
        if (n <= 2) return { ok: false, status: 503, headers: { get: (k) => (n === 1 && k === 'retry-after-ms' ? '150' : null) }, text: async () => 'busy' };
        return { ok: true, status: 200, text: async () => '' };
      };
      const res = await llmRetry.fetchWithRetry('http://x', {}, { maxRetries: 3, _fetch });
      assert.equal(res.ok, true);
      assert.equal(n, 3);
      assert.deepEqual(delays, [150, 4000], 'header on attempt 0, curve (attempt 1 → 4000) on attempt 1');
      delays.length = 0;
      let m = 0;
      await assert.rejects(llmRetry.fetchWithRetry('http://x', {}, { maxRetries: 2, _fetch: async () => { m++; return { ok: false, status: 500, headers: { get: () => null }, text: async () => 'boom' }; } }), /API error 500/);
      assert.equal(m, 3);
      assert.deepEqual(delays, [2000, 4000]);
    } finally {
      global.setTimeout = origSetTimeout;
    }
  });
});
