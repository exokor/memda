'use strict';

// The derivation-home resolution and its cache.
//
// Hermetic by construction: every case injects `fetchStatus`, so no test ever reaches a CTM
// (the real default is `memory/hub-bridge-client.js#fetchStatus`, which a test process's
// network guard refuses on port 3456 anyway).

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  resolvePlacement,
  isDerivationHome,
  placementSkip,
  runIfHome,
  _resetPlacementCacheForTests,
  CACHE_TTL_MS,
  REASON_ROLE_UNKNOWN,
  REASON_BOX,
  REASON_NOT_BOX,
  REASON_MEMBER,
  REASON_HOME_MARKER,
  REASON_PAUSED,
} = require('../lib/derivation-home');

// Never touch process.env: hand the resolver an empty env object so the seam is the only input.
const ENV = {};

function statusStub(status, { throws = false, counter = null } = {}) {
  return async () => {
    if (counter) counter.n += 1;
    if (throws) throw new Error('ctm unreachable');
    return status;
  };
}

describe('resolvePlacement', () => {
  beforeEach(() => _resetPlacementCacheForTests());

  test("a durable membership marker -> not home, reason 'member', without asking CTM", async () => {
    let asked = 0;
    const placement = await resolvePlacement({
      env: ENV,
      readMembership: () => ({ role: 'member', homeInstanceId: 'ctm-hub-1' }),
      fetchStatus: async () => { asked += 1; return { role: 'none', hubs: [] }; },
    });
    assert.deepEqual(placement, { home: false, role: 'member', reason: 'member' });
    assert.equal(asked, 0, 'the local marker decides; an idle box reporting role none cannot flip it');
  });

  test("an idle box (no open hub link -> role 'none') with no marker is still the home: the marker is what the resolution writes", async () => {
    const placement = await resolvePlacement({ env: ENV, readMembership: () => null, fetchStatus: statusStub({ role: 'none', hubs: [] }) });
    assert.equal(placement.home, true);
  });

  // The marker's other two roles decide on their own, and all three are read
  // BEFORE any network — a marker is a local fact, the CTM role is only what a link happens to report.
  test("a 'home' marker -> home, reason 'home_marker', and CTM is never asked", async () => {
    let asked = 0;
    const placement = await resolvePlacement({
      env: ENV,
      readMembership: () => ({ role: 'home', homeInstanceId: 'ctm-hub-1', homeRevision: 4 }),
      fetchStatus: async () => { asked += 1; return { role: 'box', hubs: [] }; },
    });
    assert.deepEqual(placement, { home: true, role: 'home', reason: 'home_marker' });
    assert.equal(asked, 0);
  });

  test("a 'home' marker WINS over a CTM role of 'box' (the durable fact is the stronger one)", async () => {
    // The exact arrangement a switch leaves for one round trip: this node is the home, and the CTM
    // link-role probe still reports the old role. Derived work must run HERE regardless.
    const placement = await resolvePlacement({
      env: ENV,
      readMembership: () => ({ role: 'home', homeInstanceId: 'ctm-hub-1', homeRevision: 7 }),
      fetchStatus: statusStub({ role: 'box', hubs: [], poolMembers: 1 }),
    });
    assert.deepEqual(placement, { home: true, role: 'home', reason: 'home_marker' });
    _resetPlacementCacheForTests();
    assert.equal(await isDerivationHome({
      env: ENV,
      readMembership: () => ({ role: 'home', homeInstanceId: 'ctm-hub-1', homeRevision: 7 }),
      fetchStatus: statusStub({ role: 'box' }),
    }), true);
  });

  test("a 'paused' marker -> not home, reason 'paused' (a home being moved away mints nothing)", async () => {
    let asked = 0;
    const placement = await resolvePlacement({
      env: ENV,
      readMembership: () => ({ role: 'paused', homeInstanceId: 'ctm-hub-1', homeRevision: 8 }),
      fetchStatus: async () => { asked += 1; return { role: 'hub' }; },
    });
    assert.deepEqual(placement, { home: false, role: 'paused', reason: 'paused' });
    assert.equal(asked, 0);
  });

  test('an unrecognized marker role falls through to the CTM probe (the marker is not an oracle)', async () => {
    const placement = await resolvePlacement({
      env: ENV,
      readMembership: () => ({ role: 'something-else', homeInstanceId: 'ctm-hub-1' }),
      fetchStatus: statusStub({ role: 'hub', hubs: [] }),
    });
    assert.deepEqual(placement, { home: true, role: 'hub', reason: 'not_box' });

    _resetPlacementCacheForTests();
    const noRole = await resolvePlacement({
      env: ENV,
      readMembership: () => ({ homeInstanceId: 'ctm-hub-1' }),
      fetchStatus: statusStub({ role: 'box', hubs: [] }),
    });
    assert.deepEqual(noRole, { home: false, role: 'box', reason: 'box' });
  });

  test("role 'box' -> not home, reason 'box'", async () => {
    const placement = await resolvePlacement({ env: ENV, fetchStatus: statusStub({ role: 'box', hubs: [], poolMembers: 0 }) });
    assert.deepEqual(placement, { home: false, role: 'box', reason: 'box' });
    assert.equal(await isDerivationHome({ env: ENV, fetchStatus: statusStub({ role: 'box' }) }), false);
  });

  test("role 'hub' -> home, reason 'not_box'", async () => {
    const placement = await resolvePlacement({ env: ENV, fetchStatus: statusStub({ role: 'hub', hubs: [], poolMembers: 2 }) });
    assert.deepEqual(placement, { home: true, role: 'hub', reason: 'not_box' });
    _resetPlacementCacheForTests();
    assert.equal(await isDerivationHome({ env: ENV, fetchStatus: statusStub({ role: 'hub' }) }), true);
  });

  test('a standalone install (any non-box role) is the home', async () => {
    const placement = await resolvePlacement({ env: ENV, fetchStatus: statusStub({ role: 'standalone' }) });
    assert.deepEqual(placement, { home: true, role: 'standalone', reason: 'not_box' });
  });

  test("missing role key -> not home, reason 'role_unknown'", async () => {
    const placement = await resolvePlacement({ env: ENV, fetchStatus: statusStub({ hubs: [], poolMembers: 0 }) });
    assert.deepEqual(placement, { home: false, role: null, reason: 'role_unknown' });
  });

  test("explicit null role -> not home, reason 'role_unknown'", async () => {
    const placement = await resolvePlacement({ env: ENV, fetchStatus: statusStub({ role: null }) });
    assert.deepEqual(placement, { home: false, role: null, reason: 'role_unknown' });
  });

  test("null status (CTM unreachable) -> not home, reason 'role_unknown'", async () => {
    const placement = await resolvePlacement({ env: ENV, fetchStatus: statusStub(null) });
    assert.deepEqual(placement, { home: false, role: null, reason: 'role_unknown' });
  });

  test("a throwing probe is the same named 'role_unknown', never a crash", async () => {
    const placement = await resolvePlacement({ env: ENV, fetchStatus: statusStub(null, { throws: true }) });
    assert.deepEqual(placement, { home: false, role: null, reason: 'role_unknown' });
  });

  test('caches positive and negative answers for 60 s, then re-probes', async () => {
    let current = { role: 'hub' };
    const counter = { n: 0 };
    const fetchStatus = async () => { counter.n += 1; return current; };
    let clock = 1_000_000;
    const now = () => clock;

    const first = await resolvePlacement({ env: ENV, fetchStatus, now });
    assert.equal(first.home, true);
    assert.equal(counter.n, 1);

    // The role flips to box, but the cached answer holds inside the TTL (both directions).
    current = { role: 'box' };
    const cached = await resolvePlacement({ env: ENV, fetchStatus, now });
    assert.equal(cached.home, true, 'a cached positive is reused inside the TTL');
    assert.equal(counter.n, 1);

    clock += CACHE_TTL_MS - 1;
    await resolvePlacement({ env: ENV, fetchStatus, now });
    assert.equal(counter.n, 1, 'still inside the TTL just below the boundary');

    clock += 1; // exactly CACHE_TTL_MS old -> expired
    const revalidated = await resolvePlacement({ env: ENV, fetchStatus, now });
    assert.deepEqual(revalidated, { home: false, role: 'box', reason: 'box' });
    assert.equal(counter.n, 2);

    // A negative answer is cached too: flipping back to hub does not take effect until expiry.
    current = { role: 'hub' };
    const negativeCached = await resolvePlacement({ env: ENV, fetchStatus, now });
    assert.equal(negativeCached.home, false);
    assert.equal(counter.n, 2);
  });
});

describe('placementSkip / runIfHome', () => {
  beforeEach(() => _resetPlacementCacheForTests());

  test('placementSkip carries { skipped, reason, job, transient }', () => {
    assert.deepEqual(placementSkip('reflect', { home: false, role: 'box', reason: 'box' }), {
      skipped: true,
      reason: 'box',
      job: 'reflect',
      transient: false,
    });
    assert.deepEqual(placementSkip('reflect', { home: false, role: null, reason: 'role_unknown' }), {
      skipped: true,
      reason: 'role_unknown',
      job: 'reflect',
      transient: true,
    });
  });

  // `transient` is exactly "the placement could not be determined" — one REASON_*
  // constant, and only that one. A per-reason table keeps a future reason from silently inheriting
  // the 10-minute retry (or silently losing it).
  test('transient is true for role_unknown and false for every other reason', () => {
    const REASONS = [
      REASON_ROLE_UNKNOWN, REASON_BOX, REASON_NOT_BOX, REASON_MEMBER, REASON_HOME_MARKER, REASON_PAUSED,
    ];
    for (const reason of REASONS) {
      const skip = placementSkip('voice-freshness', { home: false, role: null, reason });
      assert.equal(skip.transient, reason === REASON_ROLE_UNKNOWN, `reason=${reason} transient=${skip.transient}`);
      assert.deepEqual(Object.keys(skip).sort(), ['job', 'reason', 'skipped', 'transient']);
    }
    // A placement with no reason at all is the same "we could not tell" case, so it is transient too.
    assert.equal(placementSkip('reflect', undefined).transient, true);
    assert.equal(placementSkip('reflect', { home: false, role: null }).transient, true);
  });

  test('on a box the body is never called and the skip shape is returned', async () => {
    let called = 0;
    const result = await runIfHome('reflect', () => { called += 1; return 'ran'; }, {
      env: ENV,
      fetchStatus: statusStub({ role: 'box' }),
    });
    assert.equal(called, 0);
    assert.deepEqual(result, { skipped: true, reason: 'box', job: 'reflect', transient: false });
  });

  test('an unknown role skips derived work with reason role_unknown', async () => {
    let called = 0;
    const result = await runIfHome('memory-consolidation', () => { called += 1; }, {
      env: ENV,
      fetchStatus: statusStub(null),
    });
    assert.equal(called, 0);
    assert.deepEqual(result, { skipped: true, reason: 'role_unknown', job: 'memory-consolidation', transient: true });
  });

  test('on the home the body runs and its value is returned verbatim', async () => {
    const result = await runIfHome('reflect', () => ({ summaryGenerated: true }), {
      env: ENV,
      fetchStatus: statusStub({ role: 'hub' }),
    });
    assert.deepEqual(result, { summaryGenerated: true });
  });
});
