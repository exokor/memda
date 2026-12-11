'use strict';

// @test-inputs: ../lib/self-identity-memo.js ../server/init/13.js

// The 30 s memo the
// hub-bridge `selfIdentity` production dep is wrapped in (lib/self-identity-memo.js).
//
//   100 calls inside the window build the manifest ONCE — the memo answers every other call from
//          its cache.
//   A call at/after the TTL rebuilds; a build that THROWS is answered with the empty identity and
//          is NOT cached, so the very next call retries (the brief's one deviation from 03.js `selfName`).
//
// Tier: unit. Pure module, no DB, no port, no clock read (the clock is injected) — so nothing here leaks
// a handle or mutates process.env.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSelfIdentityMemo, SELF_IDENTITY_TTL_MS } = require('../lib/self-identity-memo');

const TTL = SELF_IDENTITY_TTL_MS;
const IDENTITY = { instanceId: 'ctm-x-3456', displayName: 'host-a' };

/** A fake clock: `now()` reads `t`, `advance()` moves it. */
function fakeClock(t = 1_000_000) {
  const clock = { t };
  clock.now = () => clock.t;
  return clock;
}

test('100 calls inside the 30 s window build the manifest exactly once', () => {
  const clock = fakeClock();
  let builds = 0;
  const memo = createSelfIdentityMemo({
    build: () => { builds += 1; return IDENTITY; },
    now: clock.now,
    ttlMs: TTL,
  });

  for (let i = 0; i < 100; i += 1) {
    assert.equal(memo(), IDENTITY, 'every call answers the built identity');
    clock.t += 100; // 100 × 100 ms = 10 s, still inside the 30 s window
  }
  assert.equal(builds, 1, 'one build for 100 calls');
});

test('a call at or after the TTL rebuilds', () => {
  const clock = fakeClock();
  let builds = 0;
  const memo = createSelfIdentityMemo({
    build: () => { builds += 1; return { instanceId: `id-${builds}`, displayName: `name-${builds}` }; },
    now: clock.now,
    ttlMs: TTL,
  });

  assert.equal(memo().instanceId, 'id-1');
  clock.t += TTL - 1;
  assert.equal(memo().instanceId, 'id-1', 'still inside the window');
  assert.equal(builds, 1);

  clock.t += 1; // exactly the TTL: the window is `< ttl`, so this rebuilds
  assert.equal(memo().instanceId, 'id-2', 'rebuilt at the TTL');
  assert.equal(builds, 2);
});

test('a build that THROWS answers the empty identity and is NOT cached', () => {
  let builds = 0;
  let mode = 'throw';
  const memo = createSelfIdentityMemo({
    build: () => {
      builds += 1;
      if (mode === 'throw') throw new Error('manifest unavailable');
      return IDENTITY;
    },
    now: () => 1_000_000,
    ttlMs: TTL,
  });

  // First call: throws → the empty identity, no throw escapes.
  assert.deepEqual(memo(), { instanceId: '', displayName: '' });
  assert.equal(builds, 1);

  // Second call: the failure was NOT cached, so the build runs AGAIN (a retry, not a pinned empty answer).
  assert.deepEqual(memo(), { instanceId: '', displayName: '' });
  assert.equal(builds, 2, 'a throwing build is retried, never cached');

  // And once the build recovers, the real identity is served — and then IS cached.
  mode = 'ok';
  assert.equal(memo(), IDENTITY);
  assert.equal(builds, 3);
  assert.equal(memo(), IDENTITY);
  assert.equal(builds, 3, 'a successful build is cached');
});

test('the TTL defaults to the exported 30 s constant', () => {
  const clock = fakeClock();
  let builds = 0;
  const memo = createSelfIdentityMemo({ build: () => { builds += 1; return IDENTITY; }, now: clock.now });

  assert.equal(SELF_IDENTITY_TTL_MS, 30_000);
  memo();
  clock.t += SELF_IDENTITY_TTL_MS - 1;
  memo();
  assert.equal(builds, 1, 'inside the default window');
  clock.t += 1;
  memo();
  assert.equal(builds, 2, 'the default window is the exported constant');
});

test('the factory refuses a missing build (a wiring error, not a silent empty identity)', () => {
  assert.throws(() => createSelfIdentityMemo({}), TypeError);
  assert.throws(() => createSelfIdentityMemo(), TypeError);
});

// Box Alpha crash loop (exit 7, `Maximum call stack size exceeded`, every 30 s memo expiry):
// the build is a whole instance-manifest build, and that build reads this box's own identity again
// (manifest -> hub role -> population snapshot -> machine list -> live-member reach -> hub-bridge
// selfIdentity -> this memo). With nothing fresh cached, the nested call built again, unbounded,
// until the stack overflowed in whatever frame happened to be on top.
test('a build that re-enters the memo builds once and the nested call answers without building', () => {
  const clock = fakeClock();
  let builds = 0;
  let nested = null;
  let memo = null;
  memo = createSelfIdentityMemo({
    now: clock.now,
    build: () => {
      builds += 1;
      if (builds > 50) throw new Error(`re-entered ${builds} times`);
      nested = memo();
      return IDENTITY;
    },
  });
  assert.deepEqual(memo(), IDENTITY);
  assert.equal(builds, 1, 'the nested call must not start a second build');
  assert.deepEqual(nested, { instanceId: '', displayName: '' }, 'nothing cached yet: the nested call names nothing');

  // After expiry the nested call is served the last good identity, still without a second build.
  clock.t += SELF_IDENTITY_TTL_MS;
  nested = null;
  assert.deepEqual(memo(), IDENTITY);
  assert.equal(builds, 2);
  assert.deepEqual(nested, IDENTITY, 'a re-entry during a rebuild serves the stale identity');
});
