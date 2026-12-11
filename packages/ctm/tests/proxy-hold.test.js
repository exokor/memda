'use strict';

// The 50-waiter meta AC, then lib/session-create/proxy-hold.js in isolation, with an
// injected clock/timer/random so the backoff schedule is ASSERTED, not awaited: no real timer
// fires here, and the whole file runs in milliseconds.
//
// FOLDED: tests/proxy-route-readiness-hold.test.js (the throw sites + the ctm-proxy waiter wiring)
// and tests/oauth-proxy-retire-holder.test.js (retire then spawn) now live here, verbatim, inside the
// two `describe`s at the bottom of this file --
// only their `require`s were hoisted to the top and deduped. No test or assertion changed.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const proxyHold = require('../lib/session-create/proxy-hold');
const { createProxyRouteReadiness, DelegateError, ROUTE_REGISTRY_TIMEOUT_MS } = require('../lib/session-create/proxy-route-readiness');
const workerObservability = require('../lib/session-create/worker-observability');
const supervisor = require('../lib/oauth-proxy-supervisor');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');

const {
  PROXY_HOLD_ROUTE,
  FALLBACK_AFTER_MS,
  PROBE_INITIAL_MS,
  PROBE_MULTIPLIER,
  PROBE_MAX_MS,
  PROBE_JITTER,
  HOLD_CODES,
  noteUnavailable,
  noteAvailable,
  snapshot,
  waitForClear,
  _resetForTest,
} = proxyHold;

// A deterministic virtual clock. `setTimer` records the requested delay (what the backoff AC
// asserts) and only fires when the test advances time; `random` is fixed so the jitter factor is
// exactly 1.0 unless a test overrides it.
function makeClock({ random = () => 0.5 } = {}) {
  let now = 0;
  let seq = 0;
  let timers = [];
  return {
    now: () => now,
    random,
    setTimer(fn, ms) {
      const handle = { id: ++seq, at: now + ms, ms, fn };
      timers.push(handle);
      return handle;
    },
    clearTimer(handle) {
      timers = timers.filter((t) => t !== handle);
    },
    delays: () => timers.map((t) => t.ms),
    // Fires every timer due at or before now+ms, in order, flushing microtasks between them so the
    // async probe chain can schedule its next attempt.
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id);
        if (!due.length) break;
        const next = due[0];
        timers = timers.filter((t) => t !== next);
        now = next.at;
        next.fn();
        await flush();
      }
      now = target;
    },
  };
}

function flush(turns = 8) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i++) p = p.then(() => new Promise((r) => setImmediate(r)));
  return p;
}

describe('proxy-hold constants', () => {
  test('the route alias, the 60 s fallback and the probe schedule are fixed values', () => {
    assert.equal(PROXY_HOLD_ROUTE, 'ctm-proxy');
    assert.equal(FALLBACK_AFTER_MS, 60000);
    assert.equal(PROBE_INITIAL_MS, 1000);
    assert.equal(PROBE_MULTIPLIER, 1.6);
    assert.equal(PROBE_MAX_MS, 10000);
    assert.equal(PROBE_JITTER, 0.2);
    assert.deepEqual([...HOLD_CODES].sort(), ['proxy_unready', 'route_registry_unavailable']);
  });
});

describe('the episode (noteUnavailable / noteAvailable / snapshot)', () => {
  beforeEach(() => _resetForTest({}));

  test('two refusals 10 s apart share since/fallback_at; fallback_now flips at fallback_at', () => {
    const t0 = 1_700_000_000_000;
    const first = noteUnavailable({ code: 'proxy_unready', detail: 'oauth-proxy is not healthy', now: t0 });
    const second = noteUnavailable({ code: 'proxy_unready', detail: 'route push failed: nope', now: t0 + 10_000 });
    assert.equal(first.route, PROXY_HOLD_ROUTE);
    assert.equal(second.route, PROXY_HOLD_ROUTE);
    assert.equal(first.since, new Date(t0).toISOString());
    assert.equal(second.since, first.since, 'since is the FIRST failure in the episode');
    assert.equal(first.fallback_after_ms, 60000);
    assert.equal(first.fallback_at, new Date(t0 + 60000).toISOString());
    assert.equal(second.fallback_at, first.fallback_at);
    assert.equal(second.held_ms, 10_000);
    assert.equal(second.fallback_now, false, '10 s in, the lead may still wait');
    const atDeadline = noteUnavailable({ code: 'proxy_unready', detail: 'still down', now: t0 + FALLBACK_AFTER_MS });
    assert.equal(atDeadline.fallback_now, true, 'at fallback_at the lead stops waiting');
    assert.equal(atDeadline.since, first.since);
    assert.equal(noteUnavailable({ code: 'proxy_unready', detail: 'later', now: t0 + 9 * 60_000 }).fallback_now, true, 'refusals inside the idle window keep the episode');
  });

  test('an episode with no refusal for EPISODE_IDLE_RESET_MS is over: the next refusal opens a new one', () => {
    _resetForTest({});
    const { EPISODE_IDLE_RESET_MS } = require('../lib/session-create/proxy-hold');
    assert.equal(EPISODE_IDLE_RESET_MS, 600_000);
    const t0 = 1_000;
    const first = noteUnavailable({ code: 'proxy_unready', detail: 'down', now: t0 });
    // Last refusal exactly at the window edge still continues the episode.
    assert.equal(noteUnavailable({ code: 'proxy_unready', detail: 'down', now: t0 + EPISODE_IDLE_RESET_MS }).since, first.since);
    // A refusal more than the window after the LAST refusal is a new outage with its own 60 s wait.
    const fresh = noteUnavailable({ code: 'proxy_unready', detail: 'new outage', now: t0 + 2 * EPISODE_IDLE_RESET_MS + 1 });
    assert.equal(fresh.since, new Date(t0 + 2 * EPISODE_IDLE_RESET_MS + 1).toISOString());
    assert.equal(fresh.fallback_now, false);
    assert.equal(fresh.held_ms, 0);
  });

  test('the reason is mapped from the code and the refusal detail', () => {
    _resetForTest({});
    assert.equal(noteUnavailable({ code: 'proxy_unready', detail: 'oauth-proxy is not healthy', now: 1 }).reason, 'proxy_unready');
    assert.equal(noteUnavailable({ code: 'proxy_unready', detail: 'route push failed: proxy port held by pid 4711', now: 1 }).reason, 'port_held');
    assert.equal(noteUnavailable({ code: 'proxy_unready', detail: 'the oauth-proxy process is not running', now: 1 }).reason, 'proxy_down');
    assert.equal(noteUnavailable({ code: 'route_registry_unavailable', detail: 'fetch failed', now: 1 }).reason, 'registry_unavailable');
    assert.equal(noteUnavailable({ code: 'route_registry_unavailable', detail: '', now: 1 }).reason, 'registry_unavailable');
  });

  test('noteAvailable clears the episode; the next refusal opens a NEW one', () => {
    const t0 = 5_000;
    noteUnavailable({ code: 'proxy_unready', detail: 'down', now: t0 });
    assert.ok(snapshot({ now: t0 }), 'an open episode snapshots');
    noteAvailable();
    assert.equal(snapshot({ now: t0 }), null, 'the hold is cleared');
    const reopened = noteUnavailable({ code: 'proxy_unready', detail: 'down again', now: t0 + 30_000 });
    assert.equal(reopened.since, new Date(t0 + 30_000).toISOString(), 'a new episode has a new since');
    assert.equal(reopened.held_ms, 0);
  });

  test('noteAvailable is a no-op with no episode open', () => {
    _resetForTest({});
    assert.equal(snapshot(), null);
    assert.doesNotThrow(() => noteAvailable());
    assert.equal(snapshot(), null);
  });
});

describe('waitForClear', () => {
  test('no episode -> route_clear immediately', async () => {
    _resetForTest({});
    let probes = 0;
    const handle = waitForClear({ waitMs: 60_000, probe: async () => { probes += 1; } });
    const result = await handle.promise;
    assert.deepEqual(result, { why: 'route_clear' });
    assert.equal(probes, 0, 'no episode means nothing to probe');
    handle.release();
  });

  test('probe fails twice, then succeeds -> route_clear with ~1000 ms then ~1600 ms gaps', async () => {
    const clock = makeClock();
    _resetForTest({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: clock.random });
    const t0 = 0;
    noteUnavailable({ code: 'proxy_unready', detail: 'down', now: t0 });
    const delays = [];
    let calls = 0;
    const probe = async () => {
      calls += 1;
      delays.push(clock.now() - t0);
      if (calls <= 2) throw new Error('proxy not healthy');
    };
    const handle = waitForClear({ waitMs: 600_000, probe });
    let settled = null;
    handle.promise.then((r) => { settled = r; });
    await flush();
    assert.equal(calls, 1, 'attempt 1 runs immediately');
    const gaps = [];
    // First re-attempt: record the gap by advancing one delay at a time.
    await clock.advance(1000);
    assert.equal(calls, 2);
    gaps.push(delays[1] - delays[0]);
    await clock.advance(1600);
    assert.equal(calls, 3, 'the third probe succeeds');
    gaps.push(delays[2] - delays[1]);
    await flush();
    assert.deepEqual(settled, { why: 'route_clear' });
    assert.equal(snapshot({ now: clock.now() }), null, 'the episode is closed after the proof');
    for (const [i, expected] of [[0, 1000], [1, 1600]]) {
      const g = gaps[i];
      assert.ok(g >= expected * (1 - PROBE_JITTER) && g <= expected * (1 + PROBE_JITTER),
        `gap ${i} = ${g} ms must be ${expected} ms +/-20 %`);
    }
    handle.release();
  });

  test('the recorded backoff is capped at 10 s and never grows past it', async () => {
    const clock = makeClock();
    _resetForTest({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: clock.random });
    noteUnavailable({ code: 'proxy_unready', detail: 'down', now: 0 });
    const at = [];
    const handle = waitForClear({
      waitMs: 600_000,
      probe: async () => { at.push(clock.now()); throw new Error('still down'); },
    });
    await flush();
    // 0, 1000, 2600, 5160, 9256, 15810, 25810, 35810, ... (nominal, jitter-injected = 0 here)
    await clock.advance(120_000);
    assert.ok(at.length >= 8, `expected the loop to keep probing, saw ${at.length} attempts`);
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    assert.equal(gaps[0], 1000);
    assert.equal(gaps[1], 1600);
    // Attempt 6's delay is the first at the 10 s cap (1000 * 1.6^5 = 10485.76 -> 10000), and it
    // stays there: the schedule must never render 10 s * 1.6 = 16 s.
    assert.equal(gaps[5], 10000);
    assert.ok(gaps.every((g) => g <= PROBE_MAX_MS), `no gap may exceed the 10 s cap: ${JSON.stringify(gaps)}`);
    handle.release();
  });

  test('two concurrent waiters run the SAME number of probes as one', async () => {
    async function run(waiterCount) {
      const clock = makeClock();
      _resetForTest({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: clock.random });
      noteUnavailable({ code: 'proxy_unready', detail: 'down', now: 0 });
      let calls = 0;
      let succeed = false;
      const probe = async () => { calls += 1; if (!succeed) throw new Error('down'); };
      const handles = [];
      for (let i = 0; i < waiterCount; i++) handles.push(waitForClear({ waitMs: 600_000, probe }));
      await flush();
      await clock.advance(30_000);
      const probesWhileFailing = calls;
      succeed = true;
      await flush();
      await clock.advance(11_000);
      const results = await Promise.all(handles.map((h) => h.promise));
      handles.forEach((h) => h.release());
      return { probesWhileFailing, calls, results };
    }
    const one = await run(1);
    const two = await run(2);
    assert.equal(two.probesWhileFailing, one.probesWhileFailing, 'concurrent waiters do not multiply probe calls');
    assert.ok(two.results.every((r) => r.why === 'route_clear'));
  });

  test('the promise resolves timeout at waitMs and the loop stops with the last waiter', async () => {
    const clock = makeClock();
    _resetForTest({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: clock.random });
    noteUnavailable({ code: 'proxy_unready', detail: 'down', now: 0 });
    let calls = 0;
    const handle = waitForClear({ waitMs: 3000, probe: async () => { calls += 1; throw new Error('down'); } });
    let settled = null;
    handle.promise.then((r) => { settled = r; });
    await flush();
    await clock.advance(3000);
    assert.deepEqual(settled, { why: 'timeout' });
    const afterTimeout = calls;
    await clock.advance(60_000);
    assert.equal(calls, afterTimeout, 'no waiter left -> the probe loop stops');
  });

  test('release() settles the waiter and stops the loop when it was the last one', async () => {
    const clock = makeClock();
    _resetForTest({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: clock.random });
    noteUnavailable({ code: 'proxy_unready', detail: 'down', now: 0 });
    let calls = 0;
    const handle = waitForClear({ waitMs: 600_000, probe: async () => { calls += 1; throw new Error('down'); } });
    await flush();
    assert.equal(calls, 1);
    handle.release();
    assert.deepEqual(await handle.promise, { why: 'timeout' });
    await clock.advance(60_000);
    assert.equal(calls, 1, 'the loop is gone with the last waiter');
  });
});

describe('meta: 50 concurrent waiters', () => {
  test('50 waiters over a 30 s outage run ~7 probes (not 50x) and all wake once on success', async () => {
    const clock = makeClock();
    _resetForTest({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: clock.random });
    noteUnavailable({ code: 'proxy_unready', detail: 'down', now: 0 });
    let calls = 0;
    let succeed = false;
    const probe = async () => { calls += 1; if (!succeed) throw new Error('down'); };
    const handles = [];
    for (let i = 0; i < 50; i++) handles.push(waitForClear({ waitMs: 600_000, probe }));
    let wakes = 0;
    const results = handles.map((h) => h.promise.then((r) => { wakes += 1; return r; }));
    await flush();
    await clock.advance(30_000);
    assert.ok(calls >= 5 && calls <= 9, `~7 probes in 30 s, saw ${calls}`);
    assert.equal(calls, 7, 'the deterministic schedule puts the 7th attempt at 25810 ms');
    assert.equal(wakes, 0, 'nobody wakes while the probe keeps failing');
    succeed = true;
    await flush();
    await clock.advance(11_000);
    const settled = await Promise.all(results);
    assert.equal(wakes, 50, 'every waiter wakes exactly once');
    assert.ok(settled.every((r) => r.why === 'route_clear'));
    assert.equal(snapshot({ now: clock.now() }), null, 'the episode is over');
    handles.forEach((h) => h.release());
  });
});

// =============================================================================================
// Folded from tests/proxy-route-readiness-hold.test.js (verbatim; only the wrapper is new)
// =============================================================================================

// This block also covers the `ctm-proxy` waiter wiring.
//
// 1. Every throwing readiness site attaches the SAME typed hold, and a successful route
// push PROVES the outage is over -- the episode closes.
// 2. The route-registry read is bounded.
// 3. worker-observability.waitForRouteClear({alias:'ctm-proxy'}) delegates to proxy-hold.js and
// probes with start() -> waitForHealth({timeoutMs:2000}) -> pushRoutesNow().
// The supervisor is stubbed through require.cache -- the real one spawns a process.

describe('proxy-route-readiness-hold.test.js', () => {
const SUPERVISOR_PATH = require.resolve('../lib/oauth-proxy-supervisor');

// The probe in worker-observability.js requires the supervisor lazily; swap the resolved module in
// the require cache so no real proxy process is ever spawned here.
function stubSupervisor(fake) {
  const saved = require.cache[SUPERVISOR_PATH];
  require.cache[SUPERVISOR_PATH] = { id: SUPERVISOR_PATH, filename: SUPERVISOR_PATH, loaded: true, exports: fake };
  return () => {
    if (saved) require.cache[SUPERVISOR_PATH] = saved;
    else delete require.cache[SUPERVISOR_PATH];
  };
}

// A readiness instance whose supervisor is entirely injected (never the real module).
function makeReadiness(deps) {
  return createProxyRouteReadiness({ getDeps: () => deps });
}

function fakeSupervisor(overrides = {}) {
  return {
    startCalls: 0,
    pushes: 0,
    start() { this.startCalls += 1; },
    async waitForHealth() { return true; },
    async pushRoutesNow() { this.pushes += 1; },
    ...overrides,
  };
}

describe('readiness throw sites carry the typed hold', () => {
  beforeEach(() => proxyHold._resetForTest({}));

  test('site 1 resolveRoute: route_registry_unavailable with a registry_unavailable hold', async () => {
    const readiness = makeReadiness({
      listProviders: async () => { throw new Error('fetch failed'); },
      oauthProxySupervisor: fakeSupervisor(),
    });
    await assert.rejects(
      () => readiness.resolveRoute({ route: 'box-a-glm', model: 'glm-4.6', agent: 'claude' }),
      (err) => {
        assert.ok(err instanceof DelegateError);
        assert.equal(err.code, 'route_registry_unavailable');
        assert.equal(err.status, 503);
        assert.equal(err.extra.hold.route, 'ctm-proxy');
        assert.equal(err.extra.hold.reason, 'registry_unavailable');
        assert.equal(err.extra.hold.fallback_after_ms, 60000);
        assert.equal(Date.parse(err.extra.hold.fallback_at) - Date.parse(err.extra.hold.since), 60000);
        assert.equal(err.extra.hold.fallback_now, false);
        assert.match(err.extra.hold.detail, /route registry unavailable while resolving "box-a-glm"/);
        return true;
      },
    );
  });

  test('site 2 waitForProxyHealth: proxy_unready with a proxy_unready hold', async () => {
    const readiness = makeReadiness({
      listProviders: async () => [],
      oauthProxySupervisor: fakeSupervisor({ waitForHealth: async () => false }),
    });
    await assert.rejects(
      () => readiness.waitForProxyHealth(1000),
      (err) => {
        assert.equal(err.code, 'proxy_unready');
        assert.equal(err.extra.hold.route, 'ctm-proxy');
        assert.equal(err.extra.hold.reason, 'proxy_unready');
        assert.equal(err.extra.hold.detail, 'oauth-proxy is not healthy');
        return true;
      },
    );
  });

  test('site 3 pushRoutesIfNeeded: a port-held push failure maps to reason port_held', async () => {
    const readiness = makeReadiness({
      listProviders: async () => [],
      oauthProxySupervisor: fakeSupervisor({
        pushRoutesNow: async () => { throw new Error('proxy_port_held: port 3459 is held by pid 4711'); },
      }),
    });
    await assert.rejects(
      () => readiness.pushRoutesIfNeeded('box-a-glm'),
      (err) => {
        assert.equal(err.code, 'proxy_unready');
        assert.equal(err.extra.hold.route, 'ctm-proxy');
        assert.equal(err.extra.hold.reason, 'port_held');
        assert.match(err.extra.hold.detail, /route push failed: .*held by pid 4711/);
        return true;
      },
    );
  });

  test('all three sites share ONE episode: the same since/fallback_at', async () => {
    proxyHold._resetForTest({});
    const readiness = makeReadiness({
      listProviders: async () => { throw new Error('fetch failed'); },
      oauthProxySupervisor: fakeSupervisor({
        waitForHealth: async () => false,
        pushRoutesNow: async () => { throw new Error('route push exploded'); },
      }),
    });
    const first = await readiness.resolveRoute({ route: 'box-a-glm', model: 'glm-4.6', agent: 'claude' }).catch((e) => e);
    const second = await readiness.waitForProxyHealth(1000).catch((e) => e);
    const third = await readiness.pushRoutesIfNeeded('box-a-glm').catch((e) => e);
    assert.equal(first.extra.hold.since, second.extra.hold.since);
    assert.equal(second.extra.hold.since, third.extra.hold.since);
    assert.equal(first.extra.hold.fallback_at, third.extra.hold.fallback_at);
    assert.ok(proxyHold.snapshot(), 'the episode is still open');
  });

  test('a successful route push clears the episode, and the built-in alias never opens one', async () => {
    const sup = fakeSupervisor();
    const readiness = makeReadiness({ listProviders: async () => [], oauthProxySupervisor: sup });
    proxyHold.noteUnavailable({ code: 'proxy_unready', detail: 'oauth-proxy is not healthy' });
    assert.ok(proxyHold.snapshot());
    await readiness.pushRoutesIfNeeded('box-a-glm');
    assert.equal(sup.pushes, 1);
    assert.equal(proxyHold.snapshot(), null, 'proof of a working admin channel ends the hold');
    // The built-in alias is always available: no push, and no hold is opened or cleared by it.
    proxyHold.noteUnavailable({ code: 'proxy_unready', detail: 'still down' });
    await readiness.pushRoutesIfNeeded('anthropic-oauth');
    assert.equal(sup.pushes, 1, 'the built-in alias still skips the push');
    assert.ok(proxyHold.snapshot(), 'skipping the push is not proof: the episode stays open');
  });
});

describe('the route-registry read is bounded', () => {
  beforeEach(() => proxyHold._resetForTest({}));

  test('the exported bound is 5000 ms', () => {
    assert.equal(ROUTE_REGISTRY_TIMEOUT_MS, 5000);
  });

  test('a caller passing no signal gets an AbortSignal, and a hung read rejects within the bound', async () => {
    let captured = null;
    const readiness = makeReadiness({
      listProviders: ({ signal }) => {
        captured = signal;
        return new Promise((_resolve, reject) => {
          if (!signal) { reject(new Error('no signal')); return; }
          signal.addEventListener('abort', () => reject(new Error('listProviders aborted')), { once: true });
        });
      },
      oauthProxySupervisor: fakeSupervisor(),
    });
    const started = Date.now();
    const err = await readiness.resolveRoute({ route: 'box-a-glm', model: 'glm-4.6', agent: 'claude' }).catch((e) => e);
    const elapsed = Date.now() - started;
    assert.ok(captured instanceof AbortSignal, 'listProviders must receive an AbortSignal');
    assert.ok(captured.aborted, 'the injected signal aborted the hung read');
    assert.equal(err.code, 'route_registry_unavailable');
    assert.equal(err.extra.hold.reason, 'registry_unavailable');
    assert.ok(elapsed <= ROUTE_REGISTRY_TIMEOUT_MS + 1000, `a hung registry read must reject within ~${ROUTE_REGISTRY_TIMEOUT_MS} ms, took ${elapsed}`);
  });

  test('a caller signal wins over the injected timeout', async () => {
    let captured = null;
    const controller = new AbortController();
    const readiness = makeReadiness({
      listProviders: async ({ signal }) => {
        captured = signal;
        return [{ id: 'box-a-glm', enabled: true, upstream_apis: ['anthropic-messages'], base_url: 'http://127.0.0.1:1' }];
      },
      oauthProxySupervisor: fakeSupervisor(),
    });
    const result = await readiness.resolveRoute({ route: 'box-a-glm', model: 'glm-4.6', agent: 'claude', signal: controller.signal });
    assert.equal(captured, controller.signal, 'the caller signal is passed through, not replaced');
    assert.equal(result.alias, 'box-a-glm');
  });
});

describe('waitForRouteClear({alias:"ctm-proxy"}) delegates to the hold', () => {
  test('no episode: resolves route_clear at once, with no probe', async () => {
    proxyHold._resetForTest({});
    const sup = fakeSupervisor();
    const restore = stubSupervisor(sup);
    try {
      const handle = workerObservability.waitForRouteClear({ alias: 'ctm-proxy', waitMs: 5000 });
      assert.deepEqual(await handle.promise, { why: 'route_clear', workerId: null });
      assert.equal(sup.startCalls, 0, 'nothing to probe when no episode is open');
      handle.release();
    } finally {
      restore();
    }
  });

  test('an open episode probes start -> waitForHealth -> pushRoutesNow and wakes route_clear', async () => {
    const sup = fakeSupervisor();
    const restore = stubSupervisor(sup);
    try {
      proxyHold._resetForTest({});
      proxyHold.noteUnavailable({ code: 'proxy_unready', detail: 'oauth-proxy is not healthy' });
      const handle = workerObservability.waitForRouteClear({ alias: 'ctm-proxy', waitMs: 5000 });
      const result = await handle.promise;
      assert.deepEqual(result, { why: 'route_clear', workerId: null });
      assert.equal(sup.startCalls, 1, 'the probe starts the supervisor');
      assert.equal(sup.pushes, 1, 'the probe pushes routes as its proof');
      assert.equal(proxyHold.snapshot(), null, 'the proof closed the episode');
      handle.release();
    } finally {
      restore();
    }
  });

  test('a failed probe does not wake the waiter, and release() settles it', async () => {
    const sup = fakeSupervisor({ waitForHealth: async () => false });
    const restore = stubSupervisor(sup);
    try {
      proxyHold._resetForTest({});
      proxyHold.noteUnavailable({ code: 'proxy_unready', detail: 'oauth-proxy is not healthy' });
      const handle = workerObservability.waitForRouteClear({ alias: 'ctm-proxy', waitMs: 60000 });
      let settled = null;
      handle.promise.then((r) => { settled = r; });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(settled, null, 'a failed probe parks the waiter, it does not wake it');
      assert.equal(sup.startCalls, 1);
      assert.equal(sup.pushes, 0, 'no push after a failed health wait');
      handle.release();
      assert.deepEqual(await handle.promise, { why: 'timeout', workerId: null });
      assert.ok(proxyHold.snapshot(), 'release() does not clear the hold -- only proof does');
    } finally {
      restore();
    }
  });

  test('the lead\'s own human input wakes the ctm-proxy waiter with user_input', async () => {
    const { humanInputEvents, emitHumanSubmit } = require('../lib/session-create/human-input-events');
    const sup = fakeSupervisor({ waitForHealth: async () => false });
    const restore = stubSupervisor(sup);
    const before = humanInputEvents.listenerCount('humanSubmit');
    try {
      proxyHold._resetForTest({});
      proxyHold.noteUnavailable({ code: 'proxy_unready', detail: 'oauth-proxy is not healthy' });
      const handle = workerObservability.waitForRouteClear({ alias: 'ctm-proxy', leadId: 'lead-1', waitMs: 60000 });
      assert.equal(humanInputEvents.listenerCount('humanSubmit'), before + 1, 'the waiter subscribes');
      emitHumanSubmit('someone-else');
      emitHumanSubmit('lead-1');
      assert.deepEqual(await handle.promise, { why: 'user_input', workerId: null });
      assert.equal(humanInputEvents.listenerCount('humanSubmit'), before, 'the listener is removed on the wake');
      assert.ok(proxyHold.snapshot(), 'human input does not clear the hold -- only proof does');
      handle.release();
    } finally {
      restore();
    }
  });

  test('a non-proxy alias keeps the admission path (guard against a widened condition)', async () => {    // No episode is open, so the admission branch answers route_clear for its own reason: the
    // alias must NOT be routed into the proxy probe.
    proxyHold._resetForTest({});
    const admission = {
      snapshot: () => ({}),
      onChange: () => {},
    };
    const handle = workerObservability.waitForRouteClear({ alias: 'box-a-glm', waitMs: 50, admission });
    assert.deepEqual(await handle.promise, { why: 'route_clear', workerId: null });
  });
});

// Keep `path` referenced: the SUPERVISOR_PATH resolution above is the only place a raw path is
// built, and this pins which module worker-observability's lazy require resolves to.
test('SUPERVISOR_PATH resolves to the same module the probe requires', () => {
  assert.equal(SUPERVISOR_PATH, path.resolve(__dirname, '..', 'lib', 'oauth-proxy-supervisor.js'));
});
});

// =============================================================================================
// Folded from tests/oauth-proxy-retire-holder.test.js (verbatim; only the wrapper is new)
// =============================================================================================

// A live, ps-proven proxy of this checkout that CTM cannot authenticate to is RETIRED and then replaced --
// never spawned over.
//
// Why: on one Linux box and one laptop a live proxy of this checkout held 127.0.0.1:3459 while
// CTM could not authenticate to it. Two shapes were broken: `start()` spawned over the holder when no
// secret was on disk (:389), and the rejected-adoption branch SIGTERMed the holder and spawned in the SAME
// tick (:484 -> :497), so the child died on EADDRINUSE until the holder's own linger exit (~28 and ~30
// minutes). The fix sends every record-less start through the port-holder probe; it spawns only once the
// holder's pid is gone.
//
// UNIT TIER: no child process is created and no pid is ever signalled. The port answer (`fetch`), the ps
// proof (`instanceRecord.isCheckoutProxy` / `probeProxyProcess`), the liveness check
// (`instanceRecord.isProcessAlive`), `process.kill` and the pre-spawn log descriptor are all injected, so
// every case below is a pure function of its stubs.

describe('oauth-proxy-retire-holder.test.js', () => {
const internals = supervisor._internals;
// The record module's real functions, captured ONCE: a case may stub the same name twice, so restoring to
// the CURRENT value would leave a stub behind for every later case in this process.
const REAL_PROBE = instanceRecord.probeProxyProcess;
const REAL_CHECKOUT_PROXY = instanceRecord.isCheckoutProxy;
const REAL_ALIVE = instanceRecord.isProcessAlive;
const REAL_OPEN_LOG_FD = instanceRecord.openProxyLogFd;

const PORT = 43317; // Nothing binds it: the fetch stub answers for it.
// A pid no host hands out (Linux caps pid_max far below this): naming it can never signal a live process.
const RECORD_PID = 0x7ffffffe;
const CLOSURE_HASH = 'c'.repeat(64);

function tmpDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-retire-holder-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureStderr(t) {
  const lines = [];
  t.mock.method(process.stderr, 'write', (chunk) => { lines.push(String(chunk)); return true; });
  return {
    lines,
    matching: (needle) => lines.filter((line) => line.includes(needle)),
    only: (needle) => {
      const hits = lines.filter((line) => line.includes(needle));
      assert.equal(hits.length, 1, `expected exactly one "${needle}" line, got ${JSON.stringify(lines)}`);
      return hits[0];
    },
  };
}

function writeRecord(dataDir, port, pid = RECORD_PID) {
  return instanceRecord.writeInstanceRecord({
    dataDir,
    record: { v: 1, pid, port, protocol: 'proxy-v1', generation: 3 },
  });
}

function freshState(t) {
  internals._resetForTest();
  t.after(() => internals._resetForTest());
  // Any un-awaited token replay must never reach a live feed; the runner gives each file its own process.
  internals._setRouteFetcherForTest(async () => []);
  internals._setLivenessProbeMsForTest(3_600_000);
}

function healthBody(pid = RECORD_PID, overrides = {}) {
  return { pid, protocol: 'proxy-v1', generation: 3, floor_version: 0, draining: false, open_streams: 2, ...overrides };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** The error shape undici's fetch rejects with when nothing is listening (cause carries the errno). */
function refusedError() {
  const err = new TypeError('fetch failed');
  err.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  return err;
}

/**
 * The whole wire, injected: `/_health` answers `health` (or refuses the connection when null, which is the
 * one answer that means "the port is free"), `/_admin/*` answers `adminStatus`, and the ps proof returns
 * `checkoutProxy`. Every event is pushed into `events` so a case can pin the ORDER of the effects.
 */
function stubWire(t, { health = null, adminStatus = 401, checkoutProxy = true, events = [] } = {}) {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const href = String(url);
    if (href.endsWith('/_health')) {
      events.push('health');
      if (health === null) throw refusedError();
      return jsonResponse(typeof health === 'function' ? health() : health);
    }
    if (href.includes('/_admin/')) {
      events.push('admin');
      return new Response('{}', { status: adminStatus, headers: { 'content-type': 'application/json' } });
    }
    events.push(`unexpected:${href}`);
    return new Response('{}', { status: 404 });
  });
  instanceRecord.isCheckoutProxy = () => checkoutProxy;
  t.after(() => { instanceRecord.isCheckoutProxy = REAL_CHECKOUT_PROXY; });
}

/** The ps probe, resolved off the module object exactly as the supervisor's call sites do. */
function stubProbe(t, verdict) {
  instanceRecord.probeProxyProcess = verdict;
  t.after(() => { instanceRecord.probeProxyProcess = REAL_PROBE; });
}

/** A ps proof that says "yes, this pid is THIS checkout's oauth-proxy". */
const provenProxy = () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 3, error: null });

/** The liveness poll the retire waits on. `events` records every answer it gave. */
function stubAlive(t, answers, events = []) {
  let calls = 0;
  instanceRecord.isProcessAlive = () => {
    calls += 1;
    const alive = typeof answers === 'function' ? answers(calls) : answers;
    events.push(`alive:${alive}`);
    return alive;
  };
  t.after(() => { instanceRecord.isProcessAlive = REAL_ALIVE; });
  return () => calls;
}

/**
 * Disarm `_spawnFresh` -- the ONE path out of start() that creates a process. This file is unit tier, so
 * the pre-spawn log descriptor is stubbed to a value `spawn` rejects SYNCHRONOUSLY, which sends
 * `_spawnFresh` down its own failure branch: `_child` stays null. Every case asserts that null, so
 * "nothing was spawned" is checked, not assumed.
 */
function suppressSpawn(t, events = []) {
  instanceRecord.openProxyLogFd = () => { events.push('spawn'); return 'no-child-process-in-unit-tier'; };
  t.after(() => { instanceRecord.openProxyLogFd = REAL_OPEN_LOG_FD; });
}

/** Every signal the module sends, so a case can prove which pids were (and were not) signalled. */
function captureSignals(t) {
  const signals = [];
  t.mock.method(process, 'kill', (pid, signal) => { signals.push([pid, signal]); return true; });
  return signals;
}

const sigterms = (signals) => signals.filter(([, signal]) => signal === 'SIGTERM');

/** The effects that are NOT wire traffic, in order: the liveness answers and the spawn. */
const effects = (events) => events.filter((event) => event !== 'health' && event !== 'admin');

// ── the supervisor's retire-then-spawn decisions ────────────────────────────────────────

test('no record, no secret, a ps-proven holder is SIGTERMed once and the spawn waits for its exit', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  const events = [];
  freshState(t);
  // With NO record AND NO secret on disk, the listener is still asked first.
  stubWire(t, { health: healthBody(), events });
  suppressSpawn(t, events);
  const signals = captureSignals(t);
  stubAlive(t, (call) => call === 1, events); // alive on the first poll, gone on the second
  stubProbe(t, provenProxy);

  const res = supervisor.start({ port: PORT, dataDir });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mode, 'adopting', 'a record-less start is decided asynchronously, secret or not');
  await internals._adoptionPromise;

  assert.deepEqual(sigterms(signals), [[RECORD_PID, 'SIGTERM']], 'exactly one SIGTERM, to the ps-proven pid');
  assert.deepEqual(effects(events), ['alive:true', 'alive:false', 'spawn'], 'the spawn follows the false liveness answer');
  assert.equal(internals._child, null, 'the spawn was reached (and suppressed)');
  assert.equal(
    stderr.only('retiring unauthenticated holder'),
    `[oauth-proxy-supervisor] retiring unauthenticated holder pid=${RECORD_PID} reason=admin_secret_missing open_streams=2\n`,
  );
  assert.match(stderr.only('retired holder'), new RegExp(`^\\[oauth-proxy-supervisor\\] retired holder pid=${RECORD_PID} waited_ms=\\d+\\n$`));
});

test('a record whose secret the holder rejects is admin_rejected, with the same retire-then-spawn order', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  const events = [];
  freshState(t);
  // The admin probe answers 401: the proxy ANSWERED, so `proxy_not_answering` would be a lie.
  stubWire(t, { health: healthBody(), adminStatus: 401, events });
  suppressSpawn(t, events);
  const signals = captureSignals(t);
  stubAlive(t, (call) => call === 1, events);
  stubProbe(t, provenProxy);
  writeRecord(dataDir, PORT);
  instanceRecord.writeAdminSecret({ dataDir, secret: 'f'.repeat(64) });

  const res = supervisor.start({ port: PORT, dataDir });
  assert.equal(res.mode, 'adopting', JSON.stringify(res));
  await internals._adoptionPromise;

  assert.equal(stderr.only('proxy record rejected').includes('admin_rejected'), true);
  assert.equal(
    stderr.only('retiring unauthenticated holder'),
    `[oauth-proxy-supervisor] retiring unauthenticated holder pid=${RECORD_PID} reason=admin_rejected open_streams=2\n`,
  );
  assert.deepEqual(sigterms(signals), [[RECORD_PID, 'SIGTERM']]);
  assert.deepEqual(effects(events), ['alive:true', 'alive:false', 'spawn']);
});

test('a foreign holder is never signalled, and the spawn runs as today', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  const events = [];
  freshState(t);
  stubWire(t, { health: healthBody(), checkoutProxy: false, events });
  suppressSpawn(t, events);
  const signals = captureSignals(t);
  const aliveCalls = stubAlive(t, () => { throw new Error('a foreign holder is never liveness-polled'); }, events);

  const res = supervisor.start({ port: PORT, dataDir });
  assert.equal(res.mode, 'adopting', JSON.stringify(res));
  await internals._adoptionPromise;

  assert.deepEqual(signals, [], 'a pid ps did not prove is never signalled');
  assert.equal(aliveCalls(), 0, 'and is never polled for an exit either');
  assert.deepEqual(effects(events), ['spawn']);
  assert.equal(stderr.only('port holder not adoptable'), `[oauth-proxy-supervisor] port holder not adoptable pid=${RECORD_PID} reason=not_checkout_proxy\n`);
});

test('a draining holder is neither signalled nor spawned over', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  const events = [];
  freshState(t);
  stubWire(t, { health: healthBody(RECORD_PID, { draining: true }), events });
  suppressSpawn(t, events);
  const signals = captureSignals(t);
  stubAlive(t, true, events); // it is still there -- but it is on its way out by its own choice
  stubProbe(t, provenProxy);

  const res = supervisor.start({ port: PORT, dataDir });
  assert.equal(res.mode, 'adopting', JSON.stringify(res));
  await internals._adoptionPromise;

  assert.deepEqual(signals, [], 'a draining holder is never signalled');
  assert.equal(events.includes('spawn'), false, 'and never raced by a spawn');
  assert.equal(internals._mode, 'stopped');
  assert.equal(internals._lastForeignHealthPid, RECORD_PID, 'the caller can name the holder it could not use');
  assert.deepEqual(stderr.matching('retiring unauthenticated holder'), [], 'nothing was retired');
});

test('a holder that outlives the retire window is not spawned over; proxy_port_held names it, and a later start() retries', async (t) => {
  const dataDir = tmpDataDir(t);
  const stderr = captureStderr(t);
  const events = [];
  freshState(t);
  stubWire(t, { health: healthBody(), events });
  suppressSpawn(t, events);
  const signals = captureSignals(t);
  stubAlive(t, true, events); // the holder never exits within RETIRE_EXIT_WAIT_MS
  stubProbe(t, provenProxy);

  const started = supervisor.start({ port: PORT, dataDir });
  assert.equal(started.mode, 'adopting', JSON.stringify(started));
  await internals._adoptionPromise;

  assert.equal(events.includes('spawn'), false, 'nothing is spawned over a holder that outlived the window');
  assert.equal(internals._mode, 'stopped');
  assert.equal(internals._lastForeignHealthPid, RECORD_PID);
  assert.match(stderr.only('retire failed'), new RegExp(`^\\[oauth-proxy-supervisor\\] retire failed pid=${RECORD_PID} reason=exit_timeout\\n$`));
  await assert.rejects(
    supervisor.pushRoutesNow({ port: PORT }),
    (err) => err.code === 'proxy_port_held' && err.message.includes(String(RECORD_PID)),
    'an admin call names the pid holding the port',
  );

  // The next start() re-probes and retires again; this time the holder is gone, so the spawn runs.
  instanceRecord.isProcessAlive = () => false;
  const again = supervisor.start({ port: PORT, dataDir });
  assert.equal(again.mode, 'adopting', JSON.stringify(again));
  await internals._adoptionPromise;

  assert.equal(events.filter((event) => event === 'spawn').length, 1, 'the retry spawned');
  assert.equal(sigterms(signals).length, 2, 'each start() retires the holder again');
});

test('a free port with no secret still spawns, with nothing signalled and nothing waited on', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  stubWire(t, { health: null, events }); // ECONNREFUSED: the only answer that means "nothing is there"
  suppressSpawn(t, events);
  const signals = captureSignals(t);
  const aliveCalls = stubAlive(t, () => { throw new Error('a free port has no pid'); }, events);

  const res = supervisor.start({ port: PORT, dataDir });
  assert.equal(res.mode, 'adopting', JSON.stringify(res));
  await internals._adoptionPromise;

  assert.deepEqual(signals, []);
  assert.equal(aliveCalls(), 0, 'no retire, so no exit wait');
  assert.deepEqual(effects(events), ['spawn']);
});

// ── retireHolder itself: every effect injected, so the contract is a pure function ────────────

const { retireHolder, RETIRE_EXIT_WAIT_MS, RETIRE_POLL_MS } = require('../lib/oauth-proxy-supervisor/retire-holder');

test('retireHolder: the budget and cadence are fixed', () => {
  assert.equal(RETIRE_EXIT_WAIT_MS, 5000);
  assert.equal(RETIRE_POLL_MS, 100);
});

test('retireHolder: a pid ps does not prove is never signalled, never read and never logged', async () => {
  const calls = { fetch: 0, kill: 0 };
  const result = await retireHolder({
    pid: 4242,
    port: 1,
    reason: 'admin_secret_missing',
    probeProcess: () => ({ isProxy: false }),
    fetchHealth: async () => { calls.fetch += 1; return null; },
    kill: () => { calls.kill += 1; },
    isProcessAlive: () => assert.fail('an unproven pid is never polled'),
    log: () => assert.fail('an unproven pid is never logged'),
  });
  assert.deepEqual(result, { retired: false, reason: 'not_checkout_proxy', openStreams: null });
  assert.deepEqual(calls, { fetch: 0, kill: 0 }, 'a failed proof is not a licence to probe or signal');
});

test('retireHolder: a ps proof that THROWS is a failed proof, not a licence to signal', async () => {
  const result = await retireHolder({
    pid: 4242,
    port: 1,
    reason: 'admin_rejected',
    probeProcess: () => { throw new Error('ps exploded'); },
    fetchHealth: async () => assert.fail('an unproven holder is never read'),
    kill: () => assert.fail('an unproven pid is never signalled'),
    isProcessAlive: () => assert.fail('and never polled'),
  });
  assert.deepEqual(result, { retired: false, reason: 'not_checkout_proxy', openStreams: null });
});

test('retireHolder: a draining holder is reported, never signalled', async () => {
  const lines = [];
  const result = await retireHolder({
    pid: 77,
    port: 1,
    reason: 'admin_secret_missing',
    probeProcess: () => ({ isProxy: true }),
    fetchHealth: async () => ({ pid: 77, draining: true, open_streams: 3 }),
    kill: () => assert.fail('a draining holder is never signalled'),
    isProcessAlive: () => assert.fail('and never polled for an exit against its will'),
    log: (line) => lines.push(line),
  });
  assert.deepEqual(result, { retired: false, reason: 'draining', openStreams: 3 });
  assert.deepEqual(lines, [], 'nothing was retired, so nothing is logged as retired');
});

test('retireHolder: draining is only believed for the pid that answered', async () => {
  const killed = [];
  const result = await retireHolder({
    pid: 77,
    port: 1,
    reason: 'admin_rejected',
    probeProcess: () => ({ isProxy: true }),
    // A predecessor that is draining while a successor already holds the port: not OUR pid, so not ours to skip.
    fetchHealth: async () => ({ pid: 78, draining: true, open_streams: null }),
    kill: (pid, signal) => killed.push([pid, signal]),
    isProcessAlive: () => false,
    log: () => {},
    now: () => 0,
  });
  assert.deepEqual(killed, [[77, 'SIGTERM']]);
  assert.deepEqual(result, { retired: true, waitedMs: 0, openStreams: null });
});

test('retireHolder: the order is prove, read, log, SIGTERM, poll, log', async () => {
  const steps = [];
  const result = await retireHolder({
    pid: 99,
    port: 5555,
    reason: 'admin_rejected',
    probeProcess: (pid) => { steps.push(`prove:${pid}`); return { isProxy: true }; },
    fetchHealth: async (port) => { steps.push(`health:${port}`); return { pid: 99, open_streams: 4 }; },
    kill: (pid, signal) => steps.push(`kill:${pid}:${signal}`),
    isProcessAlive: (pid) => { steps.push(`alive:${pid}`); return false; },
    log: (line) => steps.push(line),
    now: () => 0,
  });
  assert.deepEqual(steps, [
    'prove:99',
    'health:5555',
    '[oauth-proxy-supervisor] retiring unauthenticated holder pid=99 reason=admin_rejected open_streams=4',
    'kill:99:SIGTERM',
    'alive:99',
    '[oauth-proxy-supervisor] retired holder pid=99 waited_ms=0',
  ]);
  assert.deepEqual(result, { retired: true, waitedMs: 0, openStreams: 4 });
});

test('retireHolder: open_streams reads "-" when the holder reports no count', async () => {
  const lines = [];
  await retireHolder({
    pid: 12,
    port: 1,
    reason: 'admin_secret_missing',
    probeProcess: () => ({ isProxy: true }),
    fetchHealth: async () => null,
    kill: () => {},
    isProcessAlive: () => false,
    log: (line) => lines.push(line),
    now: () => 0,
  });
  assert.equal(lines[0], '[oauth-proxy-supervisor] retiring unauthenticated holder pid=12 reason=admin_secret_missing open_streams=-');
});

test('retireHolder: the exit wait polls every pollMs and stops the moment the pid is gone', async () => {
  let clock = 0;
  const slept = [];
  const answers = [true, true, false];
  const result = await retireHolder({
    pid: 5,
    port: 1,
    reason: 'admin_rejected',
    probeProcess: () => ({ isProxy: true }),
    fetchHealth: async () => ({ pid: 5, open_streams: null }),
    kill: () => {},
    isProcessAlive: () => answers.shift(),
    sleep: async (ms) => { slept.push(ms); clock += ms; },
    now: () => clock,
    log: () => {},
  });
  assert.deepEqual(slept, [100, 100], 'one poll per RETIRE_POLL_MS, and no sleep after the pid is gone');
  assert.deepEqual(result, { retired: true, waitedMs: 200, openStreams: null });
});

test('retireHolder: a holder still alive at the deadline is exit_timeout -- SIGTERM only, no escalation', async () => {
  let clock = 0;
  const lines = [];
  const signals = [];
  const result = await retireHolder({
    pid: 6,
    port: 1,
    reason: 'admin_secret_missing',
    probeProcess: () => ({ isProxy: true }),
    fetchHealth: async () => null,
    kill: (pid, signal) => signals.push([pid, signal]),
    isProcessAlive: () => true,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    exitWaitMs: 300,
    pollMs: 100,
    log: (line) => lines.push(line),
  });
  assert.deepEqual(signals, [[6, 'SIGTERM']], 'anti-goal: SIGKILL is never sent');
  assert.deepEqual(result, { retired: false, reason: 'exit_timeout', openStreams: null });
  assert.deepEqual(lines, [
    '[oauth-proxy-supervisor] retiring unauthenticated holder pid=6 reason=admin_secret_missing open_streams=-',
    '[oauth-proxy-supervisor] retire failed pid=6 reason=exit_timeout',
  ]);
});

test('retireHolder: a signal that fails while the pid is alive is signal_failed', async () => {
  const result = await retireHolder({
    pid: 7,
    port: 1,
    reason: 'admin_rejected',
    probeProcess: () => ({ isProxy: true }),
    fetchHealth: async () => ({ pid: 7, open_streams: 1 }),
    kill: () => { const err = new Error('EPERM'); err.code = 'EPERM'; throw err; },
    isProcessAlive: () => true,
    log: () => {},
  });
  assert.deepEqual(result, { retired: false, reason: 'signal_failed', openStreams: 1 });
});

test('retireHolder: a signal that fails on an already-dead pid counts as retired', async () => {
  const result = await retireHolder({
    pid: 7,
    port: 1,
    reason: 'admin_rejected',
    probeProcess: () => ({ isProxy: true }),
    fetchHealth: async () => null,
    kill: () => { const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err; },
    isProcessAlive: () => false,
    log: () => {},
    now: () => 0,
  });
  assert.deepEqual(result, { retired: true, waitedMs: 0, openStreams: null });
});

test('retireHolder: a throwing health read is not fatal -- the retire still runs', async () => {
  const signals = [];
  const result = await retireHolder({
    pid: 8,
    port: 1,
    reason: 'admin_secret_missing',
    probeProcess: () => ({ isProxy: true }),
    fetchHealth: async () => { throw new Error('boom'); },
    kill: (pid, signal) => signals.push([pid, signal]),
    isProcessAlive: () => false,
    log: () => {},
    now: () => 0,
  });
  assert.deepEqual(signals, [[8, 'SIGTERM']]);
  assert.equal(result.retired, true, 'an unreadable /_health is not a draining holder');
});
});
