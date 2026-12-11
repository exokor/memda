'use strict';

// Client network scheduler (CTMNet).
//
// Every timing assertion runs on an injected fake clock (never a real sleep and
// never a measured wall-clock budget).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createNetScheduler, BULK_MAX_INFLIGHT } = require('../public/js/net-scheduler');

const ROOT = path.join(__dirname, '..');

// A deterministic clock: `now()` is a counter, timers live in a map and only run when
// `advance()` reaches them, lowest deadline first.
function makeClock() {
  let t = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => t,
    setTimeoutImpl: (fn, ms) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: t + (Number(ms) || 0), fn });
      return id;
    },
    clearTimeoutImpl: (id) => { timers.delete(id); },
    advance: (ms) => {
      const target = t + ms;
      for (;;) {
        let dueId = null;
        let dueAt = Infinity;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < dueAt) { dueAt = timer.at; dueId = id; }
        }
        if (dueId === null) break;
        const timer = timers.get(dueId);
        timers.delete(dueId);
        t = dueAt;
        timer.fn();
      }
      t = target;
    },
  };
}

// A fetch that records each call and only settles when the test says so. It honours the
// abort signal exactly as the real fetch does (rejects with the abort reason).
function recordingFetch() {
  const calls = [];
  function fetchImpl(url, init) {
    return new Promise((resolve, reject) => {
      const call = { url: url, init: init, resolve: resolve, reject: reject };
      calls.push(call);
      if (init && init.signal) {
        init.signal.addEventListener('abort', () => {
          const reason = init.signal.reason;
          reject(reason instanceof Error ? reason : Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }
    });
  }
  return { fetchImpl: fetchImpl, calls: calls };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function response(status, headers) {
  return new Response(null, { status: status, headers: headers || {} });
}

function scheduler(overrides) {
  const clock = makeClock();
  const server = recordingFetch();
  const net = createNetScheduler(Object.assign({
    fetchImpl: server.fetchImpl,
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  }, overrides || {}));
  return { net: net, clock: clock, server: server };
}

const ORIGIN_A = 'http://a.test';
const ORIGIN_B = 'http://b.test';

test('index.html loads js/net-scheduler.js before js/stream-view.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const schedulerTag = html.indexOf('<script src="js/net-scheduler.js');
  const streamViewTag = html.indexOf('<script src="js/stream-view.js');
  assert.ok(schedulerTag >= 0, 'index.html must load js/net-scheduler.js');
  assert.ok(streamViewTag >= 0, 'index.html must load js/stream-view.js');
  assert.ok(schedulerTag < streamViewTag, 'net-scheduler.js must load before stream-view.js');
  assert.equal((html.match(/<script src="js\/net-scheduler\.js/g) || []).length, 1,
    'index.html loads net-scheduler.js exactly once');
});

test('BULK_MAX_INFLIGHT is 3 (6 sockets − 1 WebSocket − 2 reserved)', () => {
  assert.equal(BULK_MAX_INFLIGHT, 3);
});

test('as a classic browser script it installs window.CTMNet only when fetch exists and nothing claimed the name', () => {
  const code = fs.readFileSync(path.join(ROOT, 'public', 'js', 'net-scheduler.js'), 'utf8');
  const realm = (options) => {
    const win = { performance: { now: () => 0 }, setTimeout: setTimeout, clearTimeout: clearTimeout };
    win.window = win;
    if (options.fetch) win.fetch = function () {};
    if (options.preinstall !== undefined) win.CTMNet = options.preinstall;
    vm.runInContext(code, vm.createContext(win), { filename: 'net-scheduler.js' });
    return win;
  };
  const installed = realm({ fetch: true });
  assert.equal(typeof installed.CTMNet.bulk, 'function');
  assert.equal(typeof installed.CTMNet.stats, 'function');
  assert.equal(realm({ fetch: false }).CTMNet, undefined, 'no fetch means no singleton');
  assert.equal(realm({ fetch: true, preinstall: 'SENTINEL' }).CTMNet, 'SENTINEL', 'an existing global is never overwritten');
});

test('the browser-installed CTMNet dispatches through the window.fetch present at DISPATCH time, so a later replacement is used', async () => {
  const code = fs.readFileSync(path.join(ROOT, 'public', 'js', 'net-scheduler.js'), 'utf8');
  const win = { performance: { now: () => 0 }, setTimeout: setTimeout, clearTimeout: clearTimeout, AbortController: AbortController };
  win.window = win;
  const loadTimeCalls = [];
  win.fetch = function () { loadTimeCalls.push(1); return Promise.resolve(response(200)); };
  vm.runInContext(code, vm.createContext(win), { filename: 'net-scheduler.js' });
  assert.equal(typeof win.CTMNet.bulk, 'function', 'the singleton installed against the load-time fetch');

  // A page wrapper (or a spec mock) swaps window.fetch AFTER the script ran; a bulk read
  // must go through the replacement, never the load-time binding captured by .bind(window).
  const dispatchCalls = [];
  win.fetch = function (url, init) {
    dispatchCalls.push({ url: url, init: init });
    return Promise.resolve(response(200));
  };

  const res = await win.CTMNet.bulk('http://a.test/api/session-prompts?session_id=x');
  assert.equal(res.status, 200);
  assert.equal(dispatchCalls.length, 1, 'the replacement fetch served the bulk read');
  assert.equal(loadTimeCalls.length, 0, 'the load-time fetch is never used by a later bulk call');
  assert.equal(dispatchCalls[0].url, 'http://a.test/api/session-prompts?session_id=x');
});


test('20 bulk calls to one origin dispatch exactly 3; resolving one dispatches the 4th', async () => {
  const { net, server } = scheduler();
  const promises = [];
  for (let i = 0; i < 20; i += 1) promises.push(net.bulk(`${ORIGIN_A}/api/session-prompts?id=${i}`));
  assert.equal(server.calls.length, 3, 'only 3 in flight on the origin');
  const before = net.stats()[ORIGIN_A];
  assert.equal(before.inflight, 3);
  assert.equal(before.queued, 17);

  server.calls[0].resolve(response(200));
  await promises[0];
  assert.equal(server.calls.length, 4, 'the freed slot dispatches the 4th');
  const after = net.stats()[ORIGIN_A];
  assert.equal(after.inflight, 3);
  assert.equal(after.queued, 16);
  assert.equal(after.served, 1);
});

test('two origins each get their own budget of 3 (6 dispatched)', () => {
  const { net, server } = scheduler();
  for (let i = 0; i < 5; i += 1) net.bulk(`${ORIGIN_A}/api/x?i=${i}`);
  for (let i = 0; i < 5; i += 1) net.bulk(`${ORIGIN_B}/api/x?i=${i}`);
  assert.equal(server.calls.length, 6, '3 per origin');
  const stats = net.stats();
  assert.equal(stats[ORIGIN_A].inflight, 3);
  assert.equal(stats[ORIGIN_B].inflight, 3);
  assert.equal(stats[ORIGIN_A].queued, 2);
  assert.equal(stats[ORIGIN_B].queued, 2);
});

test('a 30 s queue wait never consumes the deadline; stats reports queueMsP95 ≈ 30000', async () => {
  const { net, clock, server } = scheduler();
  // Three fillers with a deadline far beyond the queue wait, so they hold their slots.
  for (let i = 0; i < 3; i += 1) net.bulk(`${ORIGIN_A}/api/hold?i=${i}`, {}, { timeoutMs: 60000 });
  assert.equal(server.calls.length, 3);

  // The 4th waits 30 s (fake clock) for a slot; its deadline only starts at dispatch.
  let fourthError = null;
  const p4 = net.bulk(`${ORIGIN_A}/api/queued`, {}, { timeoutMs: 20000 });
  p4.catch((err) => { fourthError = err; });
  clock.advance(30000);
  assert.equal(server.calls.length, 3, 'still queued after 30 s: no slot, no dispatch');
  assert.equal(fourthError, null, 'the deadline does not run while queued');

  // Free a slot; the 4th dispatches with its FULL 20000 ms from this moment.
  server.calls[0].resolve(response(200));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(server.calls.length, 4, 'the 4th dispatches when the slot frees');

  const stats = net.stats()[ORIGIN_A];
  /* fake-clock: the manual clock makes the queue wait exactly 30000, never a measured wall time */
  assert.ok(Math.abs(stats.queueMsP95 - 30000) <= 1, `queueMsP95 ≈ 30000 (got ${stats.queueMsP95})`);

  clock.advance(19999);
  await tick();
  assert.equal(fourthError, null, 'not yet timed out 19999 ms after dispatch');
  clock.advance(1);
  await tick();
  assert.ok(fourthError, 'times out exactly timeoutMs after dispatch');
  assert.equal(fourthError.name, 'TimeoutError');
});

test('abort while queued removes the job without dispatching it', async () => {
  const { net, server } = scheduler();
  for (let i = 0; i < 3; i += 1) net.bulk(`${ORIGIN_A}/api/hold?i=${i}`, {}, { timeoutMs: 60000 });
  assert.equal(server.calls.length, 3);

  const controller = new AbortController();
  const queued = net.bulk(`${ORIGIN_A}/api/queued`, {}, { signal: controller.signal });
  assert.equal(net.stats()[ORIGIN_A].queued, 1);

  controller.abort();
  await assert.rejects(queued, (err) => err.name === 'AbortError');
  assert.equal(server.calls.length, 3, 'the aborted queued job is never fetched');
  assert.equal(net.stats()[ORIGIN_A].queued, 0);

  // Freeing a slot must not resurrect it.
  server.calls[0].resolve(response(200));
  await tick();
  assert.equal(server.calls.length, 3);
});

test('abort while in flight aborts the fetch and frees the slot', async () => {
  const { net, server } = scheduler();
  const controller = new AbortController();
  const promise = net.bulk(`${ORIGIN_A}/api/inflight`, {}, { signal: controller.signal });
  assert.equal(server.calls.length, 1);
  assert.equal(net.stats()[ORIGIN_A].inflight, 1);
  assert.equal(server.calls[0].init.signal.aborted, false);

  controller.abort();
  await assert.rejects(promise, (err) => err.name === 'AbortError');
  assert.equal(server.calls[0].init.signal.aborted, true, 'the fetch signal is aborted');
  assert.equal(net.stats()[ORIGIN_A].inflight, 0, 'the slot is freed');

  // A later call dispatches immediately into the freed slot.
  net.bulk(`${ORIGIN_A}/api/after`);
  assert.equal(server.calls.length, 2);
});

test('a 429 with Retry-After pauses the origin for 2 s then resumes; the 429 is returned unchanged', async () => {
  const { net, clock, server } = scheduler();
  const limited = response(429, { 'Retry-After': '2' });
  const first = net.bulk(`${ORIGIN_A}/api/first`, {}, { timeoutMs: 60000 });
  assert.equal(server.calls.length, 1);
  server.calls[0].resolve(limited);
  assert.strictEqual(await first, limited, 'the 429 Response is returned to its caller unchanged');

  const paused = net.stats()[ORIGIN_A];
  assert.ok(paused.pausedUntil > 0, 'the origin is paused');

  net.bulk(`${ORIGIN_A}/api/second`, {}, { timeoutMs: 60000 });
  assert.equal(server.calls.length, 1, 'no new dispatch while paused');

  clock.advance(1999);
  await tick();
  assert.equal(server.calls.length, 1, 'still paused just before 2 s');

  clock.advance(1);
  await tick();
  assert.equal(server.calls.length, 2, 'the queue resumes at 2 s');
  assert.equal(net.stats()[ORIGIN_A].pausedUntil, 0, 'the pause is cleared');
});

test('Retry-After as an HTTP-date also pauses the origin', async () => {
  const { net, clock, server } = scheduler();
  const when = new Date(Date.now() + 5000).toUTCString();
  const first = net.bulk(`${ORIGIN_A}/api/dated`, {}, { timeoutMs: 60000 });
  server.calls[0].resolve(response(429, { 'Retry-After': when }));
  await first;
  assert.ok(net.stats()[ORIGIN_A].pausedUntil > 0);

  const pauseUntil = net.stats()[ORIGIN_A].pausedUntil;
  assert.ok(pauseUntil > 0, 'the HTTP-date parsed to a positive pause');
  net.bulk(`${ORIGIN_A}/api/after-date`, {}, { timeoutMs: 60000 });
  clock.advance(pauseUntil - 1);
  await tick();
  assert.equal(server.calls.length, 1, 'no dispatch before the date');
  clock.advance(1);
  await tick();
  assert.equal(server.calls.length, 2, 'dispatch resumes at the date');
});

test('a raw fetch TypeError propagates with name TypeError', async () => {
  const clock = makeClock();
  const net = createNetScheduler({
    fetchImpl: () => Promise.reject(new TypeError('Failed to fetch')),
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  });
  await assert.rejects(net.bulk(`${ORIGIN_A}/api/x`, {}, { timeoutMs: 60000 }), (err) => err.name === 'TypeError');
});

test('a caller abort propagates the signal reason (AbortError) with the fetch aborted', async () => {
  const { net, server } = scheduler();
  const controller = new AbortController();
  const promise = net.bulk(`${ORIGIN_A}/api/x`, {}, { signal: controller.signal, timeoutMs: 60000 });
  controller.abort();
  await assert.rejects(promise, (err) => err.name === 'AbortError');
  assert.equal(server.calls[0].init.signal.aborted, true);
});

test('a timeout propagates name TimeoutError and aborts the fetch', async () => {
  const { net, clock, server } = scheduler();
  const promise = net.bulk(`${ORIGIN_A}/api/x`, {}, { timeoutMs: 5000 });
  let caught = null;
  promise.catch((err) => { caught = err; });
  clock.advance(4999);
  await tick();
  assert.equal(caught, null);
  clock.advance(1);
  await tick();
  assert.ok(caught, 'the deadline fires');
  assert.equal(caught.name, 'TimeoutError');
  assert.equal(server.calls[0].init.signal.aborted, true, 'the fetch is aborted at the deadline');
  assert.equal(net.stats()[ORIGIN_A].inflight, 0);
});

test('a signal already aborted at call time never dispatches and rejects AbortError', async () => {
  const { net, server } = scheduler();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(net.bulk(`${ORIGIN_A}/api/x`, {}, { signal: controller.signal }), (err) => err.name === 'AbortError');
  assert.equal(server.calls.length, 0);
});

// --- The per-path telemetry recorder (recordPing / recordIdentity / pathSnapshot). -----

test('pathSnapshot reports null for every metric with no samples (unknown, not 0)', () => {
  const { net } = scheduler();
  assert.deepEqual(net.pathSnapshot(), {
    pingRttP50: null,
    pingRttP99: null,
    bulkQueueMsP95: null,
    identityDispatchToResponseP99: null,
  });
});

test('recordPing/recordIdentity feed nearest-rank p50/p99 fields (exact values, no wall clock)', () => {
  const { net } = scheduler();
  [10, 20, 30, 40].forEach((rtt) => net.recordPing(rtt));
  [5, 7, 9].forEach((ms) => net.recordIdentity(ms));
  const snapshot = net.pathSnapshot();
  // nearest rank: p50 of [10,20,30,40] -> idx ceil(2)-1 = 1 -> 20; p99 -> idx 3 -> 40.
  assert.equal(snapshot.pingRttP50, 20);
  assert.equal(snapshot.pingRttP99, 40);
  // p99 of [5,7,9] -> idx ceil(2.97)-1 = 2 -> 9; no bulk reads yet -> null.
  assert.equal(snapshot.identityDispatchToResponseP99, 9);
  assert.equal(snapshot.bulkQueueMsP95, null);
});

test('the sample rings are bounded at 256 (oldest samples are dropped)', () => {
  const { net } = scheduler();
  for (let i = 0; i < 300; i += 1) net.recordPing(i);
  const snapshot = net.pathSnapshot();
  // The last 256 samples are 44..299: p50 -> sorted[127] = 171, p99 -> sorted[253] = 297.
  assert.equal(snapshot.pingRttP50, 171);
  assert.equal(snapshot.pingRttP99, 297);
});

test('non-finite/negative samples are ignored', () => {
  const { net } = scheduler();
  net.recordPing(Number.NaN);
  net.recordPing(-3);
  net.recordIdentity('nope');
  assert.deepEqual(net.pathSnapshot(), {
    pingRttP50: null,
    pingRttP99: null,
    bulkQueueMsP95: null,
    identityDispatchToResponseP99: null,
  });
});

test('bulkQueueMsP95 is the WORST origin p95 queue wait over the bulk queue rings', async () => {
  const { net, clock, server } = scheduler();
  // Origin A: three holders, then one queued read. Origin B: the same.
  for (let i = 0; i < 3; i += 1) net.bulk(`${ORIGIN_A}/api/hold?i=${i}`, {}, { timeoutMs: 600000 });
  net.bulk(`${ORIGIN_A}/api/queued`, {}, { timeoutMs: 600000 });
  for (let i = 0; i < 3; i += 1) net.bulk(`${ORIGIN_B}/api/hold?i=${i}`, {}, { timeoutMs: 600000 });
  net.bulk(`${ORIGIN_B}/api/queued`, {}, { timeoutMs: 600000 });
  assert.equal(server.calls.length, 6, 'three holders per origin, the queued reads wait');

  // Free a B slot at t=5000 -> B's queued read dispatches after a 5000 ms wait.
  clock.advance(5000);
  server.calls[3].resolve(response(200));
  await tick();
  // Free an A slot at t=30000 -> A's queued read dispatches after a 30000 ms wait.
  clock.advance(25000);
  server.calls[0].resolve(response(200));
  await tick();

  // The snapshot reports the WORST origin's p95 queue wait (A: 30000 beats B: 5000).
  assert.equal(net.pathSnapshot().bulkQueueMsP95, 30000);
});
