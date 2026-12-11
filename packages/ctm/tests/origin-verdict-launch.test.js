'use strict';

// The LAUNCH-path origin read.
//
// A lead create must never wait on a TLS probe whose answer this process already holds. `originVerdict`
// serves a cached verdict only while it is FRESHER than ORIGIN_TTL_MS (10 min), and users open
// sessions more than 10 minutes apart, so most creates paid a fresh origin probe. The launch read
// is stale-while-revalidate (RFC 5861): a cached verdict of ANY age is returned at once — a stale one
// revalidates in the background — and only an origin this process has NEVER probed awaits the probe
// (waiting there is what keeps the refusal honest: "unknown" launches into a 502).
//
// Every probe in this file is an injected stub: no test here opens a socket, and every clock is the
// injected `now`, so the TTL arithmetic is asserted rather than slept through.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const availability = require('../lib/model-availability');
const { ORIGIN_TTL_MS } = availability;
const { resolveSubagentPick } = require('../lib/session-create/subagent-pick');
const { createLeadChainClock, formatLeadChainLine } = require('../lib/session-create/lead-chain-clock');

const T0 = 1_700_000_000_000;
const CACHED = Object.freeze({
  reach: 'reachable', status: 200, connectMs: 9, probedAt: new Date(T0 - 60_000).toISOString(),
});

/** A cache holding ONE entry for `origin` whose age is `age` ms at the injected clock. */
const cacheWith = (origin, age) => new Map([[origin, { result: { ...CACHED }, at: T0 - age }]]);
/** Older than ORIGIN_TTL_MS: `originVerdict` would probe again, the launch read must not wait. */
const staleCache = (origin) => cacheWith(origin, ORIGIN_TTL_MS);
/** Younger than ORIGIN_TTL_MS: `originVerdict` would serve it too. */
const freshCache = (origin) => cacheWith(origin, ORIGIN_TTL_MS - 1);

/** A probe stub that records every call and settles only when the test says so. */
function deferredProbe() {
  const calls = [];
  const probe = () => new Promise((resolve, reject) => { calls.push({ resolve, reject }); });
  return { calls, probe };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Resolve `promise`, but fail the test if it takes longer than `ms` — an awaited probe shows up here. */
async function beforeDeadline(promise, ms, label) {
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not resolve within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// ── The stale read is served at once and revalidates in the background ─────────────────────

test('a stale verdict resolves at once as cache:stale and starts exactly ONE background probe', async () => {
  const origin = 'https://stale-launch.example.test';
  const cache = staleCache(origin);
  const p = deferredProbe();

  const verdict = await beforeDeadline(
    availability.originVerdictForLaunch(origin, { probe: p.probe, cache, now: () => T0 }), 50,
    'a stale origin read',
  );

  assert.equal(verdict.cache, 'stale', 'the create is told it is running on a stale verdict');
  assert.equal(verdict.reach, 'reachable');
  assert.equal(verdict.status, 200, 'every cached field survives the cache marker');
  assert.equal(verdict.connectMs, 9);
  assert.equal(verdict.probedAt, CACHED.probedAt);

  await tick();
  assert.equal(p.calls.length, 1, 'the stale read starts exactly one background refresh');

  // …and that one refresh lands in the cache for the NEXT create (same write originVerdict makes).
  p.calls[0].resolve({ reach: 'reachable', status: 401, connectMs: 12, probedAt: new Date(T0).toISOString() });
  await tick();
  assert.equal(cache.get(origin).result.status, 401, 'the refresh wrote its own verdict');
  assert.equal(cache.get(origin).at, T0, 'stamped through the injected clock, like every other probe write');
});

// ── A fresh entry is a hit, and nothing is probed ─────────────────────────────────────────

test('a fresh verdict is a hit: the probe is never called', async () => {
  const origin = 'https://fresh-launch.example.test';
  const cache = freshCache(origin);
  const p = deferredProbe();

  const verdict = await availability.originVerdictForLaunch(origin, { probe: p.probe, cache, now: () => T0 });
  assert.equal(verdict.cache, 'hit');
  assert.equal(verdict.reach, 'reachable');

  await tick();
  assert.equal(p.calls.length, 0, 'a fresh entry never probes');
});

// ── Only a never-probed origin waits ──────────────────────────────────────────────────────

test('a never-probed origin awaits the probe, answers cache:miss and caches the result', async () => {
  const origin = 'https://miss-launch.example.test';
  const cache = new Map();
  const result = { reach: 'unreachable', status: null, connectMs: 4, probedAt: new Date(T0).toISOString() };
  let probes = 0;
  const probe = async () => { probes += 1; await Promise.resolve(); return result; };

  // The KEY is the normalized origin, exactly as originVerdict keys it (a `/v1` path never reaches it).
  const verdict = await availability.originVerdictForLaunch(origin + '/v1', { probe, cache, now: () => T0 });
  assert.equal(verdict.cache, 'miss');
  assert.equal(verdict.reach, 'unreachable');
  assert.equal(probes, 1, 'the miss waits for the one probe it cannot avoid');
  assert.deepEqual(cache.get(origin), { result, at: T0 }, 'cached exactly like originVerdict caches one');

  // The very next read of that origin is served from the entry just written — no second probe.
  const again = await availability.originVerdictForLaunch(origin + '/other', { probe, cache, now: () => T0 });
  assert.equal(again.cache, 'hit');
  assert.equal(probes, 1);
});

test('an origin that is not an http(s) URL is cache:none and is never probed', async () => {
  const p = deferredProbe();
  for (const value of ['not a url', 'ftp://files.example.test', '', null, undefined]) {
    const verdict = await availability.originVerdictForLaunch(value, { probe: p.probe, cache: new Map() });
    assert.deepEqual(verdict, { reach: 'unknown', status: null, connectMs: null, probedAt: null, cache: 'none' },
      `no probe target for ${JSON.stringify(value)}`);
  }
  assert.equal(p.calls.length, 0, 'an invalid origin is never a probe target');
});

// ── One probe, however many callers ───────────────────────────────────────────────────────

test('20 concurrent launch reads of ONE stale origin cost exactly ONE refresh', async () => {
  const origin = 'https://concurrent-stale.example.test';
  const cache = staleCache(origin);
  const p = deferredProbe();

  const verdicts = await beforeDeadline(Promise.all(Array.from({ length: 20 }, () => (
    availability.originVerdictForLaunch(origin, { probe: p.probe, cache, now: () => T0 })
  ))), 50, 'twenty stale origin reads');

  for (const verdict of verdicts) assert.equal(verdict.cache, 'stale');
  await tick();
  assert.equal(p.calls.length, 1, 'twenty callers, one revalidation (single-flighted by _inflight)');

  p.calls.forEach((call) => call.resolve({ reach: 'reachable', status: 200, connectMs: 3, probedAt: new Date(T0).toISOString() }));
  await tick();
  assert.equal(p.calls.length, 1, 'settling the refresh starts nothing else');
});

test('20 concurrent launch reads of a NEVER-probed origin cost exactly ONE probe', async () => {
  const origin = 'https://concurrent-miss.example.test';
  const cache = new Map();
  const p = deferredProbe();

  const pending = Promise.all(Array.from({ length: 20 }, () => (
    availability.originVerdictForLaunch(origin, { probe: p.probe, cache, now: () => T0 })
  )));
  await tick();
  assert.equal(p.calls.length, 1, 'the miss path is single-flighted too');

  p.calls[0].resolve({ reach: 'reachable', status: 204, connectMs: 6, probedAt: new Date(T0).toISOString() });
  const verdicts = await beforeDeadline(pending, 50, 'twenty miss origin reads');
  for (const verdict of verdicts) {
    assert.equal(verdict.cache, 'miss');
    assert.equal(verdict.status, 204);
  }
  assert.equal(p.calls.length, 1);
});

// ── A failed revalidation is reported, never thrown ───────────────────────────────────────

test('a stale read still answers when its background refresh rejects, and reports it once', async () => {
  const origin = 'https://refused-launch.example.test';
  const cache = staleCache(origin);
  const p = deferredProbe();
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  const originalWrite = process.stderr.write;
  const stderr = [];
  process.on('unhandledRejection', onUnhandled);
  // Pass every write through — recording must never hide a real failure — and keep a copy.
  process.stderr.write = function write(chunk, ...rest) {
    stderr.push(String(chunk));
    return originalWrite.apply(process.stderr, [chunk, ...rest]);
  };

  try {
    const verdict = await beforeDeadline(
      availability.originVerdictForLaunch(origin, { probe: p.probe, cache, now: () => T0 }), 50,
      'a stale origin read whose refresh will fail',
    );
    assert.equal(verdict.cache, 'stale', 'the create still gets the verdict this process held');
    assert.equal(verdict.reach, 'reachable');

    await tick();
    assert.equal(p.calls.length, 1);
    p.calls[0].reject(new Error('TLS handshake failed'));
    await tick();
    await tick();

    assert.deepEqual(unhandled, [], 'the fire-and-forget refresh never surfaces as an unhandled rejection');
    assert.ok(
      stderr.join('').includes('[model-availability] origin refresh failed: TLS handshake failed'),
      `the failed refresh is reported once: ${JSON.stringify(stderr.join(''))}`,
    );
    // A failed refresh writes nothing: the next create sees the same stale entry (and one refresh).
    assert.equal(cache.get(origin).at, T0 - ORIGIN_TTL_MS, 'the stale entry survives a failed refresh');
    assert.equal(cache.get(origin).result.status, 200);
  } finally {
    process.stderr.write = originalWrite;
    process.off('unhandledRejection', onUnhandled);
  }
});

// ── the refusal holds on a STALE verdict ──────────────────────────────────────────────

/** The deps a routed Claude pick resolves through: one delegate-prefs read and one route resolve. */
function routedDeps(originVerdict) {
  return {
    memdaClient: {
      requestJson: async () => ({
        status: 200,
        json: {
          effective: { lane: 'routed', model: 'delegate-model', route_id: 'route-1', source: 'session', effort: 'high' },
          ladder: [],
        },
      }),
    },
    readiness: {
      resolveRoute: async () => ({
        alias: 'alias-1', baseUrl: 'https://upstream.example.test/v1', deployment: { factsRevision: 'rev-1' },
      }),
    },
    originVerdict,
  };
}

test('a STALE unreachable/no_server verdict still refuses the pick as origin_unreachable', async () => {
  for (const reach of ['unreachable', 'no_server']) {
    let calls = 0;
    const pick = await resolveSubagentPick({ ctmSessionId: 'sess-lead-a', agent: 'claude' }, {
      ...routedDeps(async () => { calls += 1; return { reach, cache: 'stale' }; }),
    });
    assert.equal(calls, 1, 'the gate consulted the read exactly once');
    assert.equal(pick.kind, 'unservable', `a stale ${reach} verdict is still a refusal: ${JSON.stringify(pick)}`);
    assert.equal(pick.reason, 'origin_unreachable');
  }
});

test('a stale REACHABLE verdict serves the routed pick', async () => {
  const pick = await resolveSubagentPick({ ctmSessionId: 'sess-lead-a-ok', agent: 'claude' }, {
    ...routedDeps(async () => ({ reach: 'reachable', status: 200, cache: 'stale' })),
  });
  assert.equal(pick.kind, 'routed');
  assert.equal(pick.alias, 'alias-1');
});

// ── The [create-lead] line carries the cache state the launch actually saw ────────────────

test('[create-lead] prints originCache= right after pick=, from the read the launch made', async () => {
  const clock = createLeadChainClock();
  const pick = await resolveSubagentPick({ ctmSessionId: 'sess-ldb', agent: 'claude', clock }, {
    ...routedDeps(async () => ({ reach: 'reachable', status: 200, cache: 'stale' })),
  });
  assert.equal(pick.kind, 'routed');
  assert.equal(clock.originCache(), 'stale', 'the launch read records its own cache state');
  assert.match(
    formatLeadChainLine({ id: 'sess-ldb', agent: 'claude', clock }),
    /^\[create-lead\] id=sess-ldb agent=claude pick=routed originCache=stale pickReadMs=/,
    'the cache state sits between pick= and the spans',
  );

  // A pick that never reaches the origin read (a `native` lane) measures nothing and prints '-'.
  const nativeClock = createLeadChainClock();
  const native = await resolveSubagentPick({ ctmSessionId: 'sess-ldb-native', agent: 'claude', clock: nativeClock }, {
    memdaClient: {
      requestJson: async () => ({ status: 200, json: { effective: { lane: 'native', model: 'm', source: 'session' }, ladder: [] } }),
    },
  });
  assert.equal(native.kind, 'native');
  assert.equal(nativeClock.originCache(), '', 'no origin read, no cache state');
  assert.match(
    formatLeadChainLine({ id: 'x', agent: 'claude', clock: nativeClock }),
    /^\[create-lead\] id=x agent=claude pick=native originCache=- pickReadMs=/,
  );
});
