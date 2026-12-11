'use strict';

// Regression: the go-live plan re-verifies every step on each getPlan(), and getPlan() runs on a
// 30s timer AND on every GET /api/setup/golive. Each pass shelled out to the devtunnel/cloudflared
// CLIs, and a CLI spawn costs MAIN-THREAD time (execFile is async, but fork/exec runs synchronously
// on the calling thread, so forking a Node process is expensive). The memo below bounds the spawn
// count per TTL instead of per tick; the invocation count is what the tests assert.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createGoliveProbeMemo,
  createGoliveRefreshLease,
  DEFAULT_TTL_MS,
} = require('../lib/golive-probe-memo');

function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('repeat probes inside the TTL spawn the CLI once, not once per tick', async () => {
  const clock = fakeClock();
  const memo = createGoliveProbeMemo({ ttlMs: 300000, now: clock.now });
  let spawns = 0;
  const probe = () => { spawns += 1; return Promise.resolve({ ok: true }); };

  // 20 timer ticks, 30s apart = 10 minutes of an idle machine, each verifying login + detect.
  for (let tick = 0; tick < 20; tick++) {
    await memo.run('devtunnel:login', probe);
    await memo.run('devtunnel:detect', probe);
    clock.advance(30000);
  }

  // Without the memo this is 40 spawns. With a 5min TTL over 10min: 2 keys x 2 windows.
  assert.equal(spawns, 4, 'spawns are bounded by the TTL, not by the tick rate');
});

test('concurrent callers share one spawn instead of stampeding', async () => {
  const memo = createGoliveProbeMemo({ ttlMs: 300000 });
  let spawns = 0;
  const probe = () => { spawns += 1; return new Promise((r) => setTimeout(() => r('x'), 5)); };

  // The 30s timer tick racing a wizard GET: both want the same probe at the same instant.
  const results = await Promise.all([
    memo.run('devtunnel:detect', probe),
    memo.run('devtunnel:detect', probe),
    memo.run('devtunnel:detect', probe),
  ]);

  assert.equal(spawns, 1, 'the in-flight promise is shared');
  assert.deepEqual(results, ['x', 'x', 'x'], 'every caller still gets the result');
});

test('a state mutation invalidates the memo so the next verify sees the truth', async () => {
  const memo = createGoliveProbeMemo({ ttlMs: 300000 });
  let state = 'before';
  const probe = () => Promise.resolve(state);

  assert.equal(await memo.run('devtunnel:detect', probe), 'before');
  state = 'after'; // e.g. applySetup / startLogin / a watchdog recovery flipped the tunnel URL
  assert.equal(await memo.run('devtunnel:detect', probe), 'before', 'still memoized until invalidated');

  memo.invalidate();
  assert.equal(await memo.run('devtunnel:detect', probe), 'after', 'invalidation exposes the new state');
});

test('a failed probe is not cached for the whole TTL', async () => {
  const memo = createGoliveProbeMemo({ ttlMs: 300000 });
  let calls = 0;
  const flaky = () => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error('devtunnel: not logged in')) : Promise.resolve('ok');
  };

  await assert.rejects(() => memo.run('devtunnel:login', flaky), /not logged in/);
  // A transient CLI failure must not pin a broken verdict on the wizard for 5 minutes.
  assert.equal(await memo.run('devtunnel:login', flaky), 'ok');
  assert.equal(calls, 2);
});

test('ttlMs=0 disables memoization entirely (the escape hatch)', async () => {
  const memo = createGoliveProbeMemo({ ttlMs: 0 });
  let spawns = 0;
  const probe = () => { spawns += 1; return Promise.resolve('x'); };

  await memo.run('k', probe);
  await memo.run('k', probe);
  assert.equal(spawns, 2, 'every call probes live when the TTL is 0');
});

test('the default TTL is long enough to beat the 30s plan timer', () => {
  assert.ok(DEFAULT_TTL_MS >= 60000,
    'a TTL below the 30s timer interval would not remove the recurring spawn');
});

test('local refresh ticks require a fresh client lease while peer ticks stay independent', async () => {
  const clock = fakeClock();
  const scheduled = [];
  let localRefreshes = 0;
  let peerRefreshes = 0;
  const lease = createGoliveRefreshLease({
    leaseMs: 90000,
    now: clock.now,
    schedule: (run) => { scheduled.push(run); },
    refreshLocal: async () => { localRefreshes += 1; },
    refreshPeers: async () => { peerRefreshes += 1; },
  });

  for (let tick = 0; tick < 60; tick++) {
    lease.tick();
    clock.advance(30000);
  }
  await Promise.resolve();
  assert.equal(localRefreshes, 0, 'idle 30-minute soak performs no local probes');
  assert.equal(peerRefreshes, 60, 'peer refresh remains on its independent periodic path');

  assert.equal(lease.touch(), true, 'first GET resumes an expired lease');
  assert.equal(scheduled.length, 1, 'resumption schedules local refresh asynchronously');
  await scheduled.shift()();
  assert.equal(localRefreshes, 1);

  lease.tick();
  await Promise.resolve();
  assert.equal(localRefreshes, 2, 'periodic local refresh runs with an active lease');
  assert.equal(peerRefreshes, 61);

  clock.advance(90000);
  lease.tick();
  await Promise.resolve();
  assert.equal(localRefreshes, 2, 'expired lease suppresses local refresh again');
  assert.equal(peerRefreshes, 62);
});

test('flag-off refresh lease restores the legacy local periodic path', async () => {
  let localRefreshes = 0;
  let peerRefreshes = 0;
  const lease = createGoliveRefreshLease({
    enabled: false,
    refreshLocal: async () => { localRefreshes += 1; },
    refreshPeers: async () => { peerRefreshes += 1; },
  });

  lease.tick();
  await Promise.resolve();
  assert.equal(localRefreshes, 1);
  assert.equal(peerRefreshes, 1);
});
