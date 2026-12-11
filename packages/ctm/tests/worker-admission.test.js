'use strict';

// Per-route admission for delegated workers. Pure, in-memory, no I/O -- admit() is a pure
// read that refuses a LAUNCH only on a provider-sourced hold (quota, a 429's Retry-After, or
// repeated 429 endings); there is no concurrency cap. onWorkerEnd records a worker's ending.
// snapshot() is the read-only view GET /api/sessions/delegate/admission and
// memda_list_worker_routes both consume. Every test injects `now` so nothing here depends on
// a real clock or a real 300s wait.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const admission = require('../lib/worker-admission');

function fakeNow(startMs) {
  let t = startMs;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test.beforeEach(() => {
  admission._reset();
});

test('admit: an alias with no history admits', () => {
  const result = admission.admit('route-a');
  assert.deepEqual(result, { ok: true });
});

test('two 429-ending workers on alias A within the window -> a third admit on A is refused with retry_after_ms > 0; alias B is unaffected', () => {
  const clock = fakeNow(1_000_000);
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  clock.advance(1000);
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });

  const blocked = admission.admit('route-a', { now: clock.now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.recent_throttles, 2);
  assert.equal(blocked.reason, 'recent_429s');
  assert.ok(blocked.retry_after_ms > 0, 'retry_after_ms must be > 0');
  assert.equal(typeof blocked.until, 'string');

  const unaffected = admission.admit('route-b', { now: clock.now });
  assert.deepEqual(unaffected, { ok: true });
});

test('threshold: exactly one 429-ending does not throttle; a second does', () => {
  const clock = fakeNow(0);
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, true, 'one throttle must not trip admission');

  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, false, 'two throttles must trip admission');
});

test('an unclassified failure (http_status null) never trips admission, even with class:"transient"', () => {
  const clock = fakeNow(0);
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: null }, { now: clock.now });
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: null }, { now: clock.now });
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, true, 'http_status must be exactly 429, not merely truthy-class');
});

// Quota now DOES throttle (see the cases below); only a terminal
// failure stays inert, even at http_status 429.
test('a terminal failure never records a throttle timestamp, even at http_status 429', () => {
  const clock = fakeNow(0);
  for (const klass of ['terminal']) {
    admission.admit('route-a', { now: clock.now });
    admission.onWorkerEnd('route-a', { class: klass, http_status: 429 }, { now: clock.now });
  }
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, true);
  assert.equal(admission.snapshot({ now: clock.now })['route-a'].recent_throttles, 0);
});

test('a null failure (clean exit) never records a throttle timestamp', () => {
  const clock = fakeNow(0);
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', null, { now: clock.now });
  assert.equal(admission.snapshot({ now: clock.now })['route-a'].recent_throttles, 0);
});

test('window expiry: a throttle timestamp ages out of the window and admission reopens', () => {
  const clock = fakeNow(0);
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, false);

  clock.advance(admission.WINDOW_MS + 1);
  const reopened = admission.admit('route-a', { now: clock.now });
  assert.equal(reopened.ok, true, 'both throttle timestamps must have aged out of the window');
});

test('window expiry at the boundary: exactly windowMs old is still counted; one tick later it is pruned', () => {
  const clock = fakeNow(0);
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  clock.advance(admission.WINDOW_MS);
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, false, 'a timestamp exactly windowMs old is still within the window');
  clock.advance(1);
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, true, 'one tick past windowMs, both timestamps are pruned');
});

test('per-alias isolation: a hold on route-a never affects route-b', () => {
  const clock = fakeNow(0);
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });

  assert.equal(admission.admit('route-a', { now: clock.now }).ok, false);
  assert.deepEqual(admission.admit('route-b', { now: clock.now }), { ok: true });
  const snap = admission.snapshot({ now: clock.now });
  assert.equal(snap['route-b'].recent_throttles, 0);
  assert.equal(snap['route-b'].throttled_until, null);
  assert.equal(snap['route-b'].reason, null);
  assert.equal(snap['route-b'].refusals, 0);
});

test('admit() 50 times in a row with no endings is ok:true every time (no cap)', () => {
  for (let i = 0; i < 50; i += 1) assert.deepEqual(admission.admit('route-a'), { ok: true });
  assert.equal(admission.snapshot()['route-a'].refusals, 0);
});

test('two 429 endings in the window -> recent_429s refusal with retry_after_ms > 0 and an ISO until; alias B admits', () => {
  const clock = fakeNow(1_000_000);
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  clock.advance(1000);
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  const blocked = admission.admit('route-a', { now: clock.now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'recent_429s');
  assert.equal(blocked.recent_throttles, 2);
  assert.equal(blocked.retry_after_ms, 1_000_000 + admission.WINDOW_MS - 1_001_000);
  assert.equal(blocked.until, new Date(1_001_000 + blocked.retry_after_ms).toISOString());
  assert.deepEqual(admission.admit('route-b', { now: clock.now }), { ok: true });
});

test('a 429 ending with retry_after_ms 20000 refuses provider_retry_after for 20 s, admits at +20001 ms', () => {
  const clock = fakeNow(7_000_000);
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429, retry_after_ms: 20_000 }, { now: clock.now });
  clock.advance(10_000);
  const blocked = admission.admit('route-a', { now: clock.now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'provider_retry_after');
  assert.equal(blocked.retry_after_ms, 10_000);
  assert.equal(blocked.until, new Date(7_020_000).toISOString());
  clock.advance(10_001);
  assert.deepEqual(admission.admit('route-a', { now: clock.now }), { ok: true });
});

test('reason precedence: quota_held beats provider_retry_after beats recent_429s', () => {
  const clock = fakeNow(0);
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429, retry_after_ms: 5_000 }, { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  assert.equal(admission.admit('route-a', { now: clock.now }).reason, 'provider_retry_after');
  assert.equal(admission.snapshot({ now: clock.now })['route-a'].reason, 'provider_retry_after');
  admission.onWorkerEnd('route-a', { class: 'quota', retry_after_ms: null }, { now: clock.now });
  assert.equal(admission.admit('route-a', { now: clock.now }).reason, 'quota_held');
  assert.equal(admission.snapshot({ now: clock.now })['route-a'].reason, 'quota_held');
});

test('refusal counters: two refusals -> refusals 2, last_refusal_at ISO, snapshot reason matches; ok paths do not bump', () => {
  const clock = fakeNow(9_000_000);
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  assert.equal(admission.admit('route-b', { now: clock.now }).ok, true);
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, false);
  clock.advance(5);
  const second = admission.admit('route-a', { now: clock.now });
  const snap = admission.snapshot({ now: clock.now });
  assert.equal(snap['route-a'].refusals, 2);
  assert.equal(snap['route-a'].last_refusal_at, new Date(9_000_005).toISOString());
  assert.equal(snap['route-a'].reason, second.reason);
  assert.equal(snap['route-b'].refusals, 0);
  assert.equal(snap['route-b'].last_refusal_at, null);
  // reading the snapshot never bumps the counter
  assert.equal(admission.snapshot({ now: clock.now })['route-a'].refusals, 2);
});

test('onChange fires with the alias after onWorkerEnd, onUpstreamReady, restoreQuotaHold and an admit that observed an expiry; unsubscribe stops it; a throwing listener breaks nothing', () => {
  const clock = fakeNow(0);
  const seen = [];
  const off = admission.onChange((alias) => seen.push(alias));
  admission.onWorkerEnd('route-a', { class: 'transient', http_status: 429 }, { now: clock.now });
  assert.deepEqual(seen, ['route-a']);
  admission.onUpstreamReady('route-b');
  admission.restoreQuotaHold('route-c', { class: 'quota', retry_after_ms: 1000 }, { observedAtMs: 0, now: clock.now });
  assert.deepEqual(seen, ['route-a', 'route-b', 'route-c']);

  seen.length = 0;
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, true);
  assert.deepEqual(seen, [], 'an admit that expires nothing does not notify');
  clock.advance(admission.WINDOW_MS + 1);
  assert.equal(admission.admit('route-a', { now: clock.now }).ok, true);
  assert.deepEqual(seen, ['route-a'], 'prune of an aged-out throttle notifies');
  seen.length = 0;
  admission.admit('route-c', { now: clock.now });
  assert.deepEqual(seen, ['route-c'], 'an expired quota hold being cleared notifies');

  off();
  seen.length = 0;
  admission.onWorkerEnd('route-a', null, { now: clock.now });
  assert.deepEqual(seen, [], 'unsubscribed listener hears nothing');

  const origWarn = console.warn;
  const warns = [];
  console.warn = (...args) => warns.push(args.join(' '));
  try {
    admission.onChange(() => { throw new Error('boom'); });
    assert.doesNotThrow(() => admission.onWorkerEnd('route-a', null, { now: clock.now }));
    assert.deepEqual(admission.admit('route-a', { now: clock.now }), { ok: true });
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warns.some((w) => w.includes('[worker-admission] onChange listener failed:') && w.includes('boom')));
});

test('onWorkerEnd on an alias with no history never throws and leaves recent_throttles 0', () => {
  assert.doesNotThrow(() => admission.onWorkerEnd('route-a', null));
  assert.doesNotThrow(() => admission.onWorkerEnd('route-a', null));
  assert.equal(admission.snapshot()['route-a'].recent_throttles, 0);
});

test('snapshot: shape is { recent_throttles, throttled_until, quota_held, reason, refusals, last_refusal_at } per alias', () => {
  const clock = fakeNow(5_000_000);
  admission.admit('route-a', { now: clock.now });
  admission.onWorkerEnd('route-b', { class: 'transient', http_status: 429 }, { now: clock.now });
  admission.onWorkerEnd('route-b', { class: 'transient', http_status: 429 }, { now: clock.now });

  const snap = admission.snapshot({ now: clock.now });
  assert.deepEqual(Object.keys(snap).sort(), ['route-a', 'route-b']);
  assert.deepEqual(snap['route-a'], { recent_throttles: 0, throttled_until: null, quota_held: false, reason: null, refusals: 0, last_refusal_at: null });
  assert.deepEqual(Object.keys(snap['route-b']).sort(), ['last_refusal_at', 'quota_held', 'reason', 'recent_throttles', 'refusals', 'throttled_until']);
  assert.equal(snap['route-b'].recent_throttles, 2);
  assert.equal(snap['route-b'].reason, 'recent_429s');
  assert.equal(typeof snap['route-b'].throttled_until, 'string');
  assert.equal(new Date(snap['route-b'].throttled_until).toISOString(), snap['route-b'].throttled_until);
});

test('source contract: this module contains no setTimeout/setInterval -- admission gates launches, it never re-issues one', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'worker-admission.js'), 'utf8');
  const timerMatches = source.match(/\bset(Timeout|Interval)\s*\(/g) || [];
  assert.equal(timerMatches.length, 0, `worker-admission.js must have zero timers, found: ${JSON.stringify(timerMatches)}`);
});

test('source contract: no inflight/maxConcurrent/release()/restore()/onWorkerStart remain in worker-admission.js', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'worker-admission.js'), 'utf8');
  const matches = source.match(/\b(inflight|maxConcurrent|release\(|restore\(|onWorkerStart)\b/g) || [];
  assert.deepEqual(matches, []);
  const stale = source.match(/inflight|maxConcurrent|DEFAULT_MAX_CONCURRENT|onWorkerStart|\brelease\(|\brestore\(/g) || [];
  assert.deepEqual(stale, []);
});

test('source contract: maxConcurrentPerRoute appears once in worker-admission-exit.js (the ignored-key warn) and never in delegate-worker.js or worker-continuation.js', () => {
  const dir = path.join(__dirname, '..', 'lib', 'session-create');
  const count = (f) => (fs.readFileSync(path.join(dir, f), 'utf8').match(/maxConcurrentPerRoute/g) || []).length;
  assert.equal(count('worker-admission-exit.js'), 1);
  assert.equal(count('delegate-worker.js'), 0);
  assert.equal(count('worker-continuation.js'), 0);
});

test('with more than THROTTLE_THRESHOLD throttles the window clears when the (n - threshold)th oldest ages out', () => {
  const t = 10_000_000;
  const clock = fakeNow(t);
  for (const dt of [0, 10_000, 20_000]) {
    clock.advance(dt === 0 ? 0 : 10_000);
    admission.onWorkerEnd('route-f1', { class: 'transient', http_status: 429 }, { now: clock.now });
  }
  const untilIso = new Date(t + 310_000).toISOString();
  clock.advance(301_000 - 20_000);
  const refused = admission.admit('route-f1', { now: clock.now });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'recent_429s');
  assert.equal(refused.retry_after_ms, 9_000);
  assert.equal(refused.until, untilIso);
  assert.equal(admission.snapshot({ now: clock.now })['route-f1'].throttled_until, untilIso);
  clock.advance(9_001);
  assert.equal(admission.admit('route-f1', { now: clock.now }).ok, true);
});

test('meta-test: 50 interleaved admit/onWorkerEnd/onUpstreamReady calls never throw, keep recent_throttles in [0, 50], and admit() never mutates state on ok:true', () => {
  const clock = fakeNow(1_000_000);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
  const alias = 'route-load';
  let endings = 0;
  for (let i = 0; i < 50; i += 1) {
    clock.advance(rnd() % 60_000);
    const pick = rnd() % 3;
    if (pick === 0) {
      const before = JSON.stringify(admission.snapshot({ now: clock.now }));
      const result = admission.admit(alias, { now: clock.now });
      if (result.ok) assert.equal(JSON.stringify(admission.snapshot({ now: clock.now })), before, 'ok:true must not mutate state');
    } else if (pick === 1) {
      endings += 1;
      assert.doesNotThrow(() => admission.onWorkerEnd(alias, { class: 'transient', http_status: 429 }, { now: clock.now }));
    } else {
      assert.doesNotThrow(() => admission.onUpstreamReady(alias));
    }
    const entry = admission.snapshot({ now: clock.now })[alias];
    const recent = entry ? entry.recent_throttles : 0;
    assert.ok(recent >= 0 && recent <= 50, `recent_throttles ${recent} out of range`);
  }
  assert.ok(endings >= 0);
});

test('a single quota failure throttles the route; a second admit inside the window answers not-ok', () => {
  const clock = fakeNow(2_000_000);
  admission.admit('route-q', { now: clock.now });
  admission.onWorkerEnd('route-q', { class: 'quota', http_status: 429, retry_after_ms: null }, { now: clock.now });
  clock.advance(1000);
  const blocked = admission.admit('route-q', { now: clock.now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retry_after_ms, null);
  assert.equal(blocked.reason, 'quota_held');
  assert.equal(blocked.until, null, 'no trusted reset -> no horizon');
  assert.equal(admission.snapshot({ now: clock.now })['route-q'].throttled_until, null);
  assert.equal(admission.snapshot({ now: clock.now })['route-q'].quota_held, true);
  // Window expiry does not clear unknown quota; a successful probe does.
  clock.advance(admission.WINDOW_MS);
  assert.equal(admission.admit('route-q', { now: clock.now }).reason, 'quota_held');
  admission.onUpstreamReady('route-q');
  assert.deepEqual(admission.admit('route-q', { now: clock.now }), { ok: true });
});

test('unknown quota reset stays held after the ordinary 300000 ms window', () => {
  const clock = fakeNow(2_000_000);
  admission.admit('route-unknown', { now: clock.now });
  admission.onWorkerEnd('route-unknown', { class: 'quota', http_status: 429, retry_after_ms: null }, { now: clock.now });
  clock.advance(300_001);

  const blocked = admission.admit('route-unknown', { now: clock.now });
  assert.deepEqual(blocked, {
    ok: false,
    reason: 'quota_held',
    retry_after_ms: null,
    until: null,
    recent_throttles: 0,
  });
  assert.deepEqual(admission.snapshot({ now: clock.now })['route-unknown'], {
    recent_throttles: 0,
    throttled_until: null,
    quota_held: true,
    reason: 'quota_held',
    refusals: 1,
    last_refusal_at: new Date(clock.now()).toISOString(),
  });
  admission.onUpstreamReady('route-unknown');
  assert.deepEqual(admission.admit('route-unknown', { now: clock.now }), { ok: true });
});

test('known quota reset remains held independently, then clears at reset', () => {
  const clock = fakeNow(4_000_000);
  admission.onWorkerEnd('route-known', { class: 'quota', retry_after_ms: 600_000 }, { now: clock.now });
  clock.advance(300_001);
  const blocked = admission.admit('route-known', { now: clock.now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'quota_held');
  assert.equal(blocked.retry_after_ms, 299_999);
  assert.equal(blocked.until, new Date(4_600_000).toISOString());
  assert.equal(admission.snapshot({ now: clock.now })['route-known'].quota_held, true);
  clock.advance(300_000);
  assert.equal(admission.admit('route-known', { now: clock.now }).ok, true);
});

test('restoreQuotaHold subtracts elapsed time from a known reset ', () => {
  const observedAtMs = 5_000_000;
  const nowMs = observedAtMs + 400_000;
  admission.restoreQuotaHold('route-restored', { class: 'quota', retry_after_ms: 600_000 }, {
    observedAtMs,
    now: () => nowMs,
  });

  const blocked = admission.admit('route-restored', { now: () => nowMs });
  assert.equal(blocked.reason, 'quota_held');
  assert.equal(blocked.retry_after_ms, 200_000);
  assert.equal(blocked.until, new Date(nowMs + 200_000).toISOString());
});

test('restoreQuotaHold keeps an unknown quota held with no reset horizon', () => {
  const nowMs = 6_000_000;
  admission.restoreQuotaHold('route-restored-unknown', { class: 'quota', retry_after_ms: null }, {
    observedAtMs: nowMs - 86_400_000,
    now: () => nowMs,
  });

  const blocked = admission.admit('route-restored-unknown', { now: () => nowMs });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'quota_held');
  assert.equal(blocked.retry_after_ms, null);
  assert.equal(blocked.until, null);
  assert.equal(admission.snapshot({ now: () => nowMs })['route-restored-unknown'].quota_held, true);
});

// The boot restore runs at restore-complete, seconds after listen. A route
// this process has already touched since listen (a probe succeeded, or a new quota hold landed)
// holds first-hand state; a durable terminal row from a PREVIOUS incarnation must not overwrite it.
test('a boot restoreQuotaHold never overwrites first-hand state from this process (onUpstreamReady release, onWorkerEnd hold)', () => {
  const clock = fakeNow(1_000_000);
  const observedAtMs = clock.now() - 1000; // the durable row's effect is still live at restore time
  // (a) a successful probe released the route; the stale terminal row must not re-hold it.
  admission.onUpstreamReady('route-released', { now: clock.now });
  assert.equal(
    admission.restoreQuotaHold('route-released', { class: 'quota', retry_after_ms: 600_000 }, { observedAtMs, now: clock.now }),
    false, 'a skipped report says "nothing restored" to the boot caller',
  );
  assert.equal(admission.snapshot({ now: clock.now })['route-released'].quota_held, false, 'the release survives the boot restore');
  assert.deepEqual(admission.admit('route-released', { now: clock.now }), { ok: true });

  // (b) a fresh quota hold from this process is the truth, not the restored row's older horizon.
  admission.onWorkerEnd('route-fresh-hold', { class: 'quota', retry_after_ms: 60_000 }, { now: clock.now });
  assert.equal(
    admission.restoreQuotaHold('route-fresh-hold', { class: 'quota', retry_after_ms: 600_000 }, { observedAtMs, now: clock.now }),
    false, 'a route this process already holds is not restored again',
  );
  assert.equal(admission.snapshot({ now: clock.now })['route-fresh-hold'].throttled_until, new Date(1_060_000).toISOString(), 'the first-hand hold horizon is unchanged');

  // A route this process never touched still restores (the guard is per-route, not global).
  assert.equal(
    admission.restoreQuotaHold('route-untouched', { class: 'quota', retry_after_ms: 600_000 }, { observedAtMs, now: clock.now }),
    true, 'an untouched route reports the applied hold',
  );
  assert.equal(admission.snapshot({ now: clock.now })['route-untouched'].quota_held, true);

  // A non-quota failure is not a restore at all.
  assert.equal(admission.restoreQuotaHold('route-other', { class: 'terminal' }, { observedAtMs, now: clock.now }), false);
});

test('a positive retry_after_ms sets the horizon (max of existing and now + retry_after_ms)', () => {
  const clock = fakeNow(3_000_000);
  admission.admit('route-r', { now: clock.now });
  admission.onWorkerEnd('route-r', { class: 'quota', retry_after_ms: 900_000 }, { now: clock.now });
  assert.equal(admission.snapshot({ now: clock.now })['route-r'].throttled_until, new Date(3_900_000).toISOString());
  // a shorter later horizon never shortens it
  admission.onWorkerEnd('route-r', { class: 'quota', retry_after_ms: 1000 }, { now: clock.now });
  assert.equal(admission.snapshot({ now: clock.now })['route-r'].throttled_until, new Date(3_900_000).toISOString());
  clock.advance(600_000); // past the 300 s window, inside the provider's horizon
  const blocked = admission.admit('route-r', { now: clock.now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retry_after_ms, 300_000);
});

test('a terminal failure and an unclassified failure still never throttle', () => {
  admission.admit('route-t');
  admission.onWorkerEnd('route-t', { class: 'terminal', http_status: 401 });
  admission.admit('route-t');
  admission.onWorkerEnd('route-t', { class: 'unclassified', http_status: null, retry_after_ms: 5000 });
  assert.equal(admission.snapshot()['route-t'].throttled_until, null);
});
