'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createRetryPolicy } = require('../lib/kernel/retry-policy');

function fakeSleep(log) {
  return (ms) => { log.push(ms); return Promise.resolve(); };
}

test('retry-policy: succeeds on first try with no delay', async () => {
  const delays = [];
  const policy = createRetryPolicy({ baseMs: 100, maxMs: 1000, maxAttempts: 5, sleep: fakeSleep(delays) });
  const result = await policy.run(async () => 'ok');
  assert.equal(result, 'ok');
  assert.deepEqual(delays, []);
});

test('retry-policy: retries transient failures then succeeds, delays follow full-jitter cap', async () => {
  const delays = [];
  let attempts = 0;
  const policy = createRetryPolicy({
    baseMs: 100, maxMs: 1000, maxAttempts: 5, jitter: 0,
    sleep: fakeSleep(delays),
  });
  const result = await policy.run(async () => {
    attempts++;
    if (attempts < 3) throw new Error('transient failure');
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
  // jitter=0 -> delay = min(maxMs, base*2^(attempt-1)) for the delay BEFORE attempt 2 and 3
  assert.deepEqual(delays, [100, 200]);
});

test('retry-policy: permanent classification stops immediately without retrying', async () => {
  const delays = [];
  let attempts = 0;
  const policy = createRetryPolicy({
    baseMs: 10, maxAttempts: 5, sleep: fakeSleep(delays),
    classify: (err) => (err.message === 'fatal' ? 'permanent' : 'transient'),
  });
  await assert.rejects(
    policy.run(async () => { attempts++; throw new Error('fatal'); }),
    /fatal/,
  );
  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
});

test('retry-policy: exhausting maxAttempts rethrows the last error', async () => {
  const delays = [];
  let attempts = 0;
  const policy = createRetryPolicy({ baseMs: 1, maxAttempts: 3, sleep: fakeSleep(delays) });
  await assert.rejects(
    policy.run(async () => { attempts++; throw new Error(`fail-${attempts}`); }),
    /fail-3/,
  );
  assert.equal(attempts, 3);
  assert.equal(delays.length, 2, 'waits between attempts but not after the last failure');
});

test('retry-policy: onRetry observer is called with attempt/error/nextDelayMs', async () => {
  const observed = [];
  let attempts = 0;
  const policy = createRetryPolicy({ baseMs: 10, maxAttempts: 3, jitter: 0, sleep: () => Promise.resolve() });
  await policy.run(
    async () => { attempts++; if (attempts < 2) throw new Error('e'); return 'done'; },
    { onRetry: (info) => observed.push(info) },
  );
  assert.equal(observed.length, 1);
  assert.equal(observed[0].attempt, 1);
  assert.equal(observed[0].nextDelayMs, 10);
});

test('retry-policy: AbortSignal aborts between attempts', async () => {
  const controller = new AbortController();
  let attempts = 0;
  const policy = createRetryPolicy({ baseMs: 5, maxAttempts: 10, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  const promise = policy.run(async () => {
    attempts++;
    if (attempts === 2) controller.abort();
    throw new Error('always fails');
  }, { signal: controller.signal });
  await assert.rejects(promise, /aborted/i);
  assert.ok(attempts <= 3, `expected abort to cut attempts short, got ${attempts}`);
});

test('retry-policy: delayFn override reproduces an existing linear backoff exactly', () => {
  const policy = createRetryPolicy({ baseMs: 1000, maxAttempts: 5, delayFn: (attempt) => 1000 * attempt });
  assert.equal(policy.delayForAttempt(1), 1000);
  assert.equal(policy.delayForAttempt(2), 2000);
  assert.equal(policy.delayForAttempt(5), 5000);
});

test('retry-policy: delayForAttempt respects maxMs cap', () => {
  const policy = createRetryPolicy({ baseMs: 100, maxMs: 500, maxAttempts: 20, jitter: 0 });
  assert.equal(policy.delayForAttempt(1), 100);
  assert.equal(policy.delayForAttempt(2), 200);
  assert.equal(policy.delayForAttempt(3), 400);
  assert.equal(policy.delayForAttempt(4), 500, 'capped at maxMs');
  assert.equal(policy.delayForAttempt(10), 500);
});
