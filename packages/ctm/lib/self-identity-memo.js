'use strict';

// The 30 s memo the
// hub-bridge's `selfIdentity` production dep is wrapped in.
//
// WHY. `S.hubBridge.selfIdentity()`'s dep builds a WHOLE instance manifest (`_buildInstanceManifest`,
// which reads the DB) on every call, and one upstream session-list frame read it ~8 times — once per
// `self()` in lib/api/owner-asks.js:1162 and once per `_collect()`/hub read (lib/owner-asks.js:1185,
// lib/owner-asks-hub.js:486). A manifest build is expensive and its inputs are the machine's own
// identity, which changes on the scale of a rename (machine_self), not a broadcast — so the SAME
// 30 s contract `selfName` already gives (server/init/03.js:418-432) is enough: callers are unchanged
// and a rename still shows within seconds.
//
// PURITY. `build`, `now` and `ttlMs` are injected, so the memo is unit-testable on a fake clock and
// holds no module state. `now` defaults to `Date.now`, `ttlMs` to `SELF_IDENTITY_TTL_MS` (30 s).
//
// FAILURE. A `build` that THROWS is deliberately NOT cached: the memo answers the empty identity
// (`{instanceId:'',displayName:''}`, the same "name nothing" answer the call site used to return) and
// leaves its clock stamp untouched, so the very next call retries the build rather than pinning the
// empty answer for a whole TTL. (This is the one place that deliberately tightens 03.js's `selfName`,
// which stamps `at` even on a throw, so the next call retries instead of pinning the empty answer.)

/** The memo interval: the same 30 s `selfName` uses (same contract and interval). */
const SELF_IDENTITY_TTL_MS = 30_000;

/** The identity a failed build answers with — never a throw into a frame read. */
function emptyIdentity() {
  return { instanceId: '', displayName: '' };
}

/**
 * Build the memoized identity getter.
 * @param {object} opts
 * @param {Function} opts.build () => {instanceId:string, displayName:string} — the canonical manifest
 *   read. May throw; a throw is not cached.
 * @param {Function} [opts.now] () => number — the clock (default `Date.now`); injected for tests
 * @param {number} [opts.ttlMs] the freshness window in ms (default `SELF_IDENTITY_TTL_MS`)
 * @returns {() => {instanceId:string, displayName:string}}
 */
function createSelfIdentityMemo({ build, now = Date.now, ttlMs = SELF_IDENTITY_TTL_MS } = {}) {
  if (typeof build !== 'function') throw new TypeError('createSelfIdentityMemo: build must be a function');
  const clock = typeof now === 'function' ? now : Date.now;
  const ttl = Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : SELF_IDENTITY_TTL_MS;
  let cached = null;
  let at = 0;
  let building = false;
  return function selfIdentity() {
    // A falsy `at` means "nothing is cached yet" — the same guard 03.js's `selfName` keeps.
    if (at && clock() - at < ttl) return cached;
    // RE-ENTRY: the build is a whole manifest build, and that build reads
    // this identity again (manifest -> hub role -> population snapshot -> machine list -> live-member
    // reach -> hub-bridge selfIdentity). A nested call never builds: it answers the last good identity
    // (stale is fine for one nested read), or names nothing when there is none yet.
    if (building) return cached || emptyIdentity();
    building = true;
    let value;
    try {
      value = build();
    } catch {
      // expected: a failed canonical build names nothing rather than throwing into a frame read, and is
      // NOT cached — `at` is left as it was, so the next call retries.
      return emptyIdentity();
    } finally {
      building = false;
    }
    cached = value;
    at = clock();
    return cached;
  };
}

module.exports = { createSelfIdentityMemo, SELF_IDENTITY_TTL_MS };
