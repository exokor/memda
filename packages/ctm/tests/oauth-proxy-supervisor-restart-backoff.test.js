'use strict';

// The
// DEFERRED restart with a k8s-shaped back-off. A death inside the fixed 10 s window defers the
// restart (writing `model-proxy-restart-suppressed`) rather than dropping it, so the proxy is not
// left dead and later leads still launch with their delegate subagent pick. These cases pin the
// deferral contract.
//
// Fake clock only (`t.mock.timers`) -- no case waits 10 s, let alone 300 s. `start()` really spawns, so
// the cases that reach it spawn a REAL child on a leased port and reap it explicitly: a child left alive
// after a simulated death would hold the port and turn the next spawn into an EADDRINUSE feedback loop,
// which would show up as a flaky count instead of a verdict.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const supervisor = require('../lib/oauth-proxy-supervisor');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');
const { pushRoutesWithRetry, ROUTE_PUSH_RETRY_DELAYS_MS } = require('../lib/oauth-proxy-supervisor/route-push-retry');
const { pickPortNumber } = require('./helpers/server-fixture');

const internals = supervisor._internals;

// Captured BEFORE any case enables the fake clock: a wait on real elapsed time cannot itself be faked.
const realSetTimeout = setTimeout;
const realDelay = (ms) => new Promise((resolve) => { realSetTimeout(resolve, ms); });
// node:test's fake Date starts at 0, which would make EVERY first death look "inside the window"
// (due = 0 + 10 s) and turn these cases into tests of the deferral path only. Start the fake clock at a
// real epoch so the rate limit's own arithmetic -- the thing under test -- is exercised as in production.
const REAL_EPOCH_MS = Date.now();

const LEAD_TOKEN = `ctml_${'a'.repeat(32)}`;
// A pid no host will ever hand out (Linux caps pid_max far below this), used where a case needs a proxy
// identity with no process behind it. It must NOT be a live pid: teardown reaps whatever the module
// currently owns, and naming the test process there would SIGKILL the suite.
const FAKE_PID = 0x7fffffff;
// Every spawn kicks off an un-awaited token replay. Pointing it at an EMPTY feed for the whole file
// keeps it off the live Memda feed on 3457; the runner gives each file its own process, so this cannot
// leak into another file.
internals._setRouteFetcherForTest(async () => []);

/** SIGKILL a real child and wait for the OS to reap it, so the port is free for the next spawn. */
async function reap(pid) {
  if (!Number.isSafeInteger(pid)) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* expected: it already exited on its own */ }
  await until(() => !instanceRecord.isProcessAlive(pid), `pid ${pid} to be reaped`);
}

/**
 * Poll on REAL elapsed time until `predicate()` holds, or fail with the label. The module is under a
 * fake clock, so this cannot use the module's own `setTimeout` -- hence the capture above.
 */
async function until(predicate, label) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await realDelay(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

/**
 * + settle the module's in-flight adoption WITHOUT trusting a faked timer.
 *
 * The module's own readiness waits call the GLOBAL `setTimeout`, which `makeCase` replaces with
 * `t.mock.timers`: `_pollHealth`'s inter-attempt sleep (`HEALTH_POLL_INTERVAL_MS` in
 * lib/oauth-proxy-supervisor.js) and retireHolder's exit wait
 * (lib/oauth-proxy-supervisor/retire-holder.js `_sleep`). Such a wait only runs when THIS FILE advances
 * the clock, so a bare `await internals._adoptionPromise` deadlocks whenever a real fetch inside that
 * adoption fails after the proxy answered the adoption probe (the proxy died between the probe and the
 * replay's readiness poll — likelier on a loaded box): the case blocks on an adoption that blocks on a
 * timer only the case could fire, TAP never reports a plan, the process never exits and charges ~0 CPU.
 * That is the launcher's exit-hang signature.
 *
 * Pumping the fake clock while we wait removes the deadlock and changes no verdict: the clock it
 * advances only feeds the module's own deadline arithmetic, never an assertion.
*/
async function settleAdoption(t, { maxRungs = 120, rungMs = 100 } = {}) {
  for (let rung = 0; rung < maxRungs; rung += 1) {
    const pending = internals._adoptionPromise;
    if (!pending) return;
    let settled = false;
    await Promise.race([
      pending.then(() => { settled = true; }, () => { settled = true; }),
      // A real-I/O yield: the module's continuation after a tick runs as a microtask.
      realDelay(0),
    ]);
    if (settled) return;
    t.mock.timers.tick(rungMs);
  }
  assert.fail('the adoption never settled, even with the fake clock pumped');
}

/** a record-less start() with a secret on disk decides asynchronously (mode 'adopting').*/
async function startSettled(t, args) {
  const started = supervisor.start(args);
  await settleAdoption(t);
  return started;
}

/** The per-case harness: fresh module globals, a leased port, live lead tokens and a stderr capture. */
function makeCase(t, { tokens = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(REAL_EPOCH_MS);
  internals._resetForTest();
  // Keep the liveness probe (a real 10 s cadence) out of every fake-clock window.
  internals._setLivenessProbeMsForTest(3_600_000);
  if (tokens) internals._leadTokens.set(LEAD_TOKEN, { ctmSessionId: 'wp1-case', aliases: ['wp1-alias'] });
  const lines = [];
  t.mock.method(process.stderr, 'write', (chunk) => { lines.push(String(chunk)); return true; });
  return {
    lines,
    text: () => lines.join(''),
    spawned: () => lines.filter((line) => line.includes('spawned proxy pid=')).length,
    deferredLines: () => lines.filter((line) => line.includes('model-proxy-restart-deferred')),
    cleanup: async () => { await reap(internals._child && internals._child.pid); internals._resetForTest(); },
  };
}

test('the delay ladder is 10 s, 20 s, 40 s … capped at 300 s', () => {
  assert.equal(supervisor._restartDelayMs(0), 10_000);
  assert.equal(supervisor._restartDelayMs(1), 20_000);
  assert.equal(supervisor._restartDelayMs(4), 160_000);
  assert.equal(supervisor._restartDelayMs(5), 300_000);
  assert.equal(supervisor._restartDelayMs(9), 300_000);
  // A negative or absent count is the same as "no failures yet" -- never a sub-10 s hot loop.
  assert.equal(supervisor._restartDelayMs(-1), 10_000);
  assert.equal(supervisor.PROXY_RESTART_MAX_DELAY_MS, 300_000);
  assert.equal(supervisor.PROXY_RESTART_RESET_AFTER_MS, 600_000);
});

test('a death inside the window DEFERS onto one timer, which fires exactly once', async (t) => {
  const harness = makeCase(t);
  t.after(harness.cleanup);
  const port = await pickPortNumber();

  // (1) The first unrequested death: the window is already open, so start() runs at once.
  const started = await startSettled(t, { port });
  assert.equal(started.ok, true);
  const firstChild = internals._child && internals._child.pid;
  const dataDir = internals._activeChildDataDir;

  // A REAL death of the proxy we own, so the recovery below is the module's own handler and not a
  // re-implementation of it in the test.
  process.kill(firstChild, 'SIGKILL');
  await until(() => harness.spawned() === 2, 'the first death to restart the proxy');
  assert.equal(harness.deferredLines().length, 0, 'an open window never defers');
  assert.equal(internals._restartFailures, 1);

  // (2) A second death 1 s later is INSIDE the window: deferred, not dropped, and nothing restarted yet.
  t.mock.timers.tick(1_000);
  const liveChild = internals._child && internals._child.pid;
  internals._onProxyGone({ code: null, signal: 'SIGKILL', port, dataDir });
  assert.equal(harness.spawned(), 2, 'a deferred retry must not start anything yet');
  assert.ok(internals._deferredRestartTimer, 'the retry is armed on its own timer');
  assert.equal(internals._restartFailures, 2);
  assert.deepEqual(
    harness.deferredLines().map((line) => line.trim()),
    ['[oauth-proxy-supervisor] model-proxy-restart-deferred delayMs=19000 failures=2'],
  );
  assert.doesNotMatch(harness.text(), /model-proxy-restart-suppressed/, 'the drop-and-forget line is gone');
  await reap(liveChild);

  // (3) A third death while the timer is armed arms NO second timer.
  const armed = internals._deferredRestartTimer;
  t.mock.timers.tick(1_000);
  internals._onProxyGone({ code: null, signal: 'SIGKILL', port, dataDir });
  assert.equal(internals._deferredRestartTimer, armed, 'the one armed timer still owns the next attempt');
  assert.equal(harness.spawned(), 2);

  // (4) When it fires: exactly one start().
  t.mock.timers.tick(20_000);
  await until(() => harness.spawned() === 3, 'the deferred retry really did bring the proxy back');
  assert.equal(internals._deferredRestartTimer, null, 'a fired retry is disarmed');
});

test('the fired timer does not start() when a proxy is already running', async (t) => {
  const harness = makeCase(t);
  t.after(harness.cleanup);
  const port = await pickPortNumber();

  await startSettled(t, { port });
  const dataDir = internals._activeChildDataDir;
  const firstChild = internals._child && internals._child.pid;
  process.kill(firstChild, 'SIGKILL');
  await until(() => harness.spawned() === 2, 'the first death to restart the proxy');
  await reap(firstChild);

  t.mock.timers.tick(1_000);
  const live = internals._child && internals._child.pid;
  internals._onProxyGone({ code: null, signal: 'SIGKILL', port, dataDir });
  assert.ok(internals._deferredRestartTimer, 'armed');
  await reap(live);

  // A lead launch brings the proxy back by another route before the retry fires. Pinned through the
  // identity seam rather than a real spawn, so the case stays about the FIRE-TIME CHECK.
  internals._setOwnedIdentityForTest({ mode: 'child', pid: FAKE_PID });
  t.mock.timers.tick(600_000);
  assert.equal(harness.spawned(), 2, 'the retry stood down for the proxy already running');
  assert.equal(internals._deferredRestartTimer, null);
});

test('a start() that returns ok drops the armed retry too', async (t) => {
  const harness = makeCase(t);
  t.after(harness.cleanup);
  const port = await pickPortNumber();

  await startSettled(t, { port });
  const dataDir = internals._activeChildDataDir;
  const firstChild = internals._child && internals._child.pid;
  process.kill(firstChild, 'SIGKILL');
  await until(() => harness.spawned() === 2, 'the first death to restart the proxy');
  await reap(firstChild);

  t.mock.timers.tick(1_000);
  const live = internals._child && internals._child.pid;
  internals._onProxyGone({ code: null, signal: 'SIGKILL', port, dataDir });
  assert.ok(internals._deferredRestartTimer, 'armed');
  await reap(live);

  // A lead launch brings the proxy back by another route before the retry fires, and that start() returns
  // ok -- so the armed retry is dropped rather than left to report itself as pending behind a live proxy.
  internals._setOwnedIdentityForTest({ mode: 'child', pid: FAKE_PID });
  const again = supervisor.start({ port });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyRunning, true, 'a live proxy answers alreadyRunning');
  assert.equal(internals._deferredRestartTimer, null, 'the ok-returning start() disarmed the retry');

  t.mock.timers.tick(600_000);
  assert.equal(harness.spawned(), 2, 'the disarmed retry spawned nothing');
  assert.equal((await supervisor.status({ port })).deferred_restart_armed, false);
});

test('stop() while the retry is armed cancels it', async (t) => {
  const harness = makeCase(t);
  t.after(harness.cleanup);
  const port = await pickPortNumber();

  await startSettled(t, { port });
  const dataDir = internals._activeChildDataDir;
  const firstChild = internals._child && internals._child.pid;
  process.kill(firstChild, 'SIGKILL');
  await until(() => harness.spawned() === 2, 'the first death to restart the proxy');
  await reap(firstChild);

  t.mock.timers.tick(1_000);
  const live = internals._child && internals._child.pid;
  internals._onProxyGone({ code: null, signal: 'SIGKILL', port, dataDir });
  assert.ok(internals._deferredRestartTimer, 'armed');
  await reap(live);

  // The supervisor is already 'stopped' here (the death reset it), so this exercises the early-return
  // path of stop() as well: a stopped CTM must not be resurrected by its own timer.
  assert.equal(supervisor.isRunning(), false);
  assert.equal(supervisor.stop().ok, true);
  assert.equal(internals._deferredRestartTimer, null, 'stop() dropped the armed retry');

  t.mock.timers.tick(600_000);
  assert.equal(harness.spawned(), 2, 'no start() after the cancelled delay');
  const status = await supervisor.status({ port });
  assert.equal(status.deferred_restart_armed, false);
});

test('no lead tokens -> no restart and no timer', async (t) => {
  const harness = makeCase(t, { tokens: false });
  t.after(harness.cleanup);
  const port = await pickPortNumber();

  await startSettled(t, { port });
  const dataDir = internals._activeChildDataDir;
  const child = internals._child && internals._child.pid;
  internals._onProxyGone({ code: null, signal: 'SIGKILL', port, dataDir });

  assert.equal(harness.spawned(), 1, 'nothing was restarted');
  assert.equal(internals._deferredRestartTimer, null, 'nothing was armed');
  assert.equal(supervisor.isRunning(), false);
  await reap(child);
});

test('a death after the proxy had been ours for 10 min resets the ladder', async (t) => {
  const harness = makeCase(t);
  t.after(harness.cleanup);
  const port = await pickPortNumber();

  await startSettled(t, { port });
  const dataDir = internals._activeChildDataDir;
  const firstChild = internals._child && internals._child.pid;
  process.kill(firstChild, 'SIGKILL');
  await until(() => harness.spawned() === 2, 'the first death to restart the proxy');
  assert.equal(internals._restartFailures, 1);
  await reap(firstChild);
  const longLived = internals._child && internals._child.pid;

  // Ten minutes of healthy up time before this death: not one more failure in the same storm.
  t.mock.timers.tick(supervisor.PROXY_RESTART_RESET_AFTER_MS);
  process.kill(longLived, 'SIGKILL');
  await until(() => harness.spawned() === 3, 'the long-lived death to restart the proxy');
  // 1 (the reset) rather than 2 (one more rung): the next delay is the 10 s floor again.
  assert.equal(internals._restartFailures, 1);
});

test('meta: 50 unrequested deaths in 60 s give <= 4 starts and never a second armed timer', async (t) => {
  const harness = makeCase(t);
  t.after(harness.cleanup);
  const port = await pickPortNumber();

  let armedSeen = 0;
  let previousTimer = null;
  let deaths = 0;
  for (let i = 0; i < 50; i += 1) {
    t.mock.timers.tick(1_000);
    const live = internals._child && internals._child.pid;
    internals._onProxyGone({ code: null, signal: 'SIGKILL', port, dataDir: internals._activeChildDataDir });
    deaths += 1;
    // A restart's start() decides after an async port probe; a real death needs a live
    // proxy first, so the decision always settles before the next one. settle it by pumping the
    // fake clock, not by trusting a wait parked on it (see settleAdoption).
    await settleAdoption(t);
    // A child that outlived its simulated death would hold the port; reap it as soon as the module has
    // moved on (its late 'exit' is then superseded, exactly as a stop()->start() pair behaves).
    await reap(live);
    const timer = internals._deferredRestartTimer;
    if (timer !== null && timer !== previousTimer) armedSeen += 1;
    previousTimer = timer;
    assert.ok(
      harness.deferredLines().length === armedSeen,
      `death ${deaths}: every armed retry is logged exactly once (${armedSeen} armed, ${harness.deferredLines().length} lines)`,
    );
    assert.ok(armedSeen <= deaths, 'a retry is only ever armed by a death');
  }

  // Let whatever is still armed fire, then count what the storm actually cost.
  t.mock.timers.tick(300_000);
  await settleAdoption(t);
  assert.ok(harness.spawned() <= 4, `at most 4 start() calls in the storm, saw ${harness.spawned()}`);
  // ... and that the storm was not merely absorbed in silence: the ladder restarted the proxy and
  // deferred the rest. 50 deaths must NEVER mean 0 attempts or 50 spawns.
  assert.ok(harness.spawned() >= 2, `the proxy really came back, saw ${harness.spawned()} starts`);
  assert.ok(harness.deferredLines().length >= 1, 'the storm was deferred, not dropped');
  const failures = harness.deferredLines().map((line) => Number(/failures=(\d+)/.exec(line)[1]));
  for (let i = 1; i < failures.length; i += 1) {
    assert.ok(failures[i] > failures[i - 1], 'each deferral counts a strictly higher failure total');
  }
});

// ── the replay's route push ──
//
// The failure this guards: on an upgrade restart the replay can push the lead tokens into a successor whose
// route table is empty, and the SINGLE pushRoutesNow() that should have filled it may fetch Memda before
// Memda is listening. It fails `connect ECONNREFUSED 127.0.0.1:3457`, is logged, and is
// never retried, so every routed request gets a terminal 404 `unknown route alias`.
// pushRoutesWithRetry is the retry loop; pins that _replayLeadTokens actually uses it.

test('a route push that fails twice then resolves reports ok at attempt 3', async () => {
  assert.equal(ROUTE_PUSH_RETRY_DELAYS_MS.length, 7, 'the ladder is fixed at seven rungs');
  assert.deepEqual([...ROUTE_PUSH_RETRY_DELAYS_MS], [250, 500, 1000, 2000, 4000, 8000, 15000]);
  const sleeps = [];
  const lines = [];
  let calls = 0;
  const result = await pushRoutesWithRetry({
    push: () => {
      calls += 1;
      return calls <= 2
        ? Promise.reject(new Error(`connect ECONNREFUSED 127.0.0.1:3457 (${calls})`))
        : Promise.resolve('routes-applied');
    },
    isCurrent: () => true,
    sleep: async (ms) => { sleeps.push(ms); },
    log: (line) => { lines.push(line); },
  });

  assert.deepEqual(result, { ok: true, attempts: 3 });
  assert.equal(calls, 3, 'exactly one push per attempt');
  assert.deepEqual(sleeps, [250, 500], 'the first two rungs, and nothing after the success');
  assert.deepEqual(lines, [
    '[oauth-proxy-supervisor] lead replay route push retry attempt=1 in=250ms: connect ECONNREFUSED 127.0.0.1:3457 (1)\n',
    '[oauth-proxy-supervisor] lead replay route push retry attempt=2 in=500ms: connect ECONNREFUSED 127.0.0.1:3457 (2)\n',
    '[oauth-proxy-supervisor] lead replay route push recovered attempt=3\n',
  ]);
});

test('a generation superseded after the first failure is abandoned with no further attempt', async () => {
  const sleeps = [];
  const lines = [];
  let calls = 0;
  let current = true;
  const result = await pushRoutesWithRetry({
    push: () => { calls += 1; current = false; return Promise.reject(new Error('ECONNREFUSED 127.0.0.1:3457')); },
    isCurrent: () => current,
    sleep: async (ms) => { sleeps.push(ms); },
    log: (line) => { lines.push(line); },
  });

  assert.deepEqual(result, { ok: false, attempts: 1 }, 'abandoned, not failed -- the caller must distinguish');
  assert.equal(calls, 1, 'a superseded generation is pushed into exactly once');
  assert.deepEqual(sleeps, [], 'no wait after the flip');
  assert.deepEqual(lines, [], 'an abandoned push is silent');
});

test('a generation superseded DURING the first wait never pushes again', async () => {
  const sleeps = [];
  let calls = 0;
  let current = true;
  const result = await pushRoutesWithRetry({
    push: () => { calls += 1; return Promise.reject(new Error('ECONNREFUSED')); },
    isCurrent: () => current,
    sleep: async (ms) => { sleeps.push(ms); current = false; },
    log: () => {},
  });

  assert.deepEqual(result, { ok: false, attempts: 1 });
  assert.equal(calls, 1, 'the post-wait isCurrent() check stops the loop before the next push');
  assert.deepEqual(sleeps, [250]);
});

test('a push that throws SYNCHRONOUSLY is caught, retried, and never rejects', async () => {
  let calls = 0;
  const result = await pushRoutesWithRetry({
    push: () => {
      calls += 1;
      if (calls === 1) throw new Error('sync boom');
      return Promise.resolve();
    },
    isCurrent: () => true,
    sleep: async () => {},
    log: () => {},
  });

  assert.deepEqual(result, { ok: true, attempts: 2 });
  // The explicit no-reject form: a synchronous throw must not escape as an unhandled rejection.
  await assert.doesNotReject(() => pushRoutesWithRetry({
    push: () => { throw new Error('always sync'); },
    isCurrent: () => false,
    sleep: async () => {},
    log: () => {},
  }));
});

test('past the ladder the wait stays at 15000 ms forever', async () => {
  const sleeps = [];
  let calls = 0;
  const result = await pushRoutesWithRetry({
    push: () => { calls += 1; return Promise.reject(new Error('ECONNREFUSED 127.0.0.1:3457')); },
    isCurrent: () => calls < 12,
    sleep: async (ms) => { sleeps.push(ms); },
    log: () => {},
  });

  assert.deepEqual(result, { ok: false, attempts: 12 });
  assert.equal(sleeps.length, 11, 'one wait per failure that was not the last');
  assert.deepEqual(sleeps, [250, 500, 1000, 2000, 4000, 8000, 15000, 15000, 15000, 15000, 15000]);
  assert.ok(sleeps.slice(ROUTE_PUSH_RETRY_DELAYS_MS.length - 1).every((ms) => ms === 15000), 'never a hot loop');
});

test('_replayLeadTokens retries the route push until the route feed answers', async (t) => {
  const RETRY_PORT = 43218;            // Nothing binds it: global fetch is stubbed for this case.
  const RETRY_RECORD_PID = 0x7ffffffe; // A pid no host hands out.
  const CLOSURE_HASH = 'c'.repeat(64);

  internals._resetForTest();
  t.after(() => internals._resetForTest());
  internals._setLivenessProbeMsForTest(3_600_000);
  internals._setProbeAdminSecretForTest(async () => true);
  internals._setHashClosureFilesForTest(() => CLOSURE_HASH);
  internals._leadTokens.set(LEAD_TOKEN, { ctmSessionId: 'wp1-route-push', aliases: ['wp1-alias'] });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-route-push-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  // Disarm the ONE path out of start() that creates a process (the adoption below succeeds, so it must
  // never be reached) and put the ps probe and the record in place, exactly as 's cases do.
  const REAL_PROBE = instanceRecord.probeProxyProcess;
  const REAL_OPEN_LOG_FD = instanceRecord.openProxyLogFd;
  instanceRecord.probeProxyProcess = () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 2, error: null });
  instanceRecord.openProxyLogFd = () => 'no-child-process-in-unit-tier';
  t.after(() => { instanceRecord.probeProxyProcess = REAL_PROBE; instanceRecord.openProxyLogFd = REAL_OPEN_LOG_FD; });
  instanceRecord.writeInstanceRecord({ dataDir, record: { v: 1, pid: RETRY_RECORD_PID, port: RETRY_PORT, protocol: 'proxy-v1', generation: 3 } });
  instanceRecord.writeAdminSecret({ dataDir, secret: 'a'.repeat(64) });

  // The route feed IS Memda on :3457, and during a CTM boot it is not listening yet: two refusals, then
  // the routes. The pre-fix supervisor pushed ONCE, so the retry is what turns these refusals into a table.
  let feedAttempts = 0;
  internals._setRouteFetcherForTest(async () => {
    feedAttempts += 1;
    if (feedAttempts <= 2) {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:3457');
      err.code = 'ECONNREFUSED';
      throw err;
    }
    return [{ alias: 'anthropic-oauth', provider: 'anthropic' }];
  });
  t.after(() => internals._setRouteFetcherForTest(async () => []));

  const logs = [];
  t.mock.method(process.stderr, 'write', (chunk) => { logs.push(String(chunk)); return true; });

  const routePosts = [];
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    const target = String(url);
    if (target.endsWith('/_health')) {
      return new Response(JSON.stringify({
        pid: RETRY_RECORD_PID, protocol: 'proxy-v1', floor_version: 0,
        closure_hash: CLOSURE_HASH, closure_files: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.endsWith('/_admin/routes')) {
      routePosts.push(JSON.parse(opts.body));
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  });

  supervisor.start({ port: RETRY_PORT, dataDir });
  await internals._adoptionPromise;
  assert.equal(internals._mode, 'adopted', 'precondition: the successor was adopted and is replaying');

  // The push is NOT awaited by the replay, so observe the wire, not the promise.
  await until(() => routePosts.length === 1, 'the route table to be pushed after the retries');
  assert.equal(feedAttempts, 3, 'two refused fetches, then the route feed answered');
  assert.deepEqual(routePosts[0], { routes: [{ alias: 'anthropic-oauth', provider: 'anthropic' }] });
  assert.match(logs.join(''), /lead replay route push retry attempt=1 in=250ms: connect ECONNREFUSED 127\.0\.0\.1:3457\n/);
  assert.match(logs.join(''), /lead replay route push recovered attempt=3\n/);
});
