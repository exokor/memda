'use strict';
// The durable, ATOMIC, BOUNDED
// single-flight claim for the queue-owned red fixer — `lib/landing/fixer-spawn-guard.js`'s FIXER CLAIM.
//
// Why this suite exists: the fixer's single-flight lock used to be the `fixer` STAMP on the request
// records, written only AFTER the session existed and cleared the moment an attempt was settled. A
// settled-but-still-live session therefore owned nothing on disk and the very next pass spawned a second
// fixer over the same request set. The claim moves the lock to `<landing root>/fixer-claim.json`,
// acquired under one named mutex BEFORE any workspace exists.
//
// Two changes the tests below pin down:
//   * the store is a SET of per-cluster claims (`{contract:2, claims:[…]}`), never one record: a live
//     claim for set A is APPENDED BESIDE, not overwritten by, a later disjoint set B — so A is never
//     un-owned while A's fixer is alive (the first revision reintroduced the defect in a new shape);
//   * there is NO pid probe. The recorded `pid` is CTM's, not the fixer's, so `kill(pid,0)` would only
//     prove CTM is alive — a CTM restart would take over every live fixer. A "dead pid, live session"
//     claim therefore KEEPS its ownership; the honest release is the session-liveness read.
//
// Unit tier, no I/O beyond a scratch `mkdtemp` root: no session, no port, no network, no git, no child
// process, no real CTM state.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const claim = require('../lib/landing/fixer-spawn-guard');

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: best-effort scratch cleanup in tests */
    }
  }
});

/** A scratch landing root (`<tmp>/landing`) — nothing else is created for the claim. */
function root() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fixer-claim-'));
  tmpDirs.push(dir);
  return dir;
}

const T0 = '2026-11-24T13:00:00.000Z';
const T0_MS = Date.parse(T0);
const HOUR = 60 * 60 * 1000;

describe('fixer claim — acquire / single-flight', () => {
  test('a fresh root is free: the first acquire writes a claim and names the request set', () => {
    const dir = root();
    const record = claim.acquireFixerClaim(dir, { requests: ['r1', 'r2'], sessionId: '', startedAt: T0 });
    assert.ok(record, 'the first acquire wins');
    assert.strictEqual(typeof record.token, 'string');
    assert.ok(record.token.length > 0);
    assert.deepStrictEqual(record.requests, ['r1', 'r2']);
    // The record is ON DISK, in the SET store, not just in the return value.
    const onDisk = claim.readFixerClaims(dir);
    assert.strictEqual(onDisk.length, 1);
    assert.strictEqual(onDisk[0].token, record.token);
  });

  test('a second acquire while a LIVE owner holds the SAME request is refused (null)', () => {
    const dir = root();
    const first = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    assert.ok(first);
    const second = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    assert.strictEqual(second, null, 'the live owner keeps the request');
    assert.deepStrictEqual(claim.readFixerClaims(dir).map((c) => c.token), [first.token], 'nothing else was written');
  });

  test('a DISJOINT set is APPENDED beside a live claim, never replacing it', () => {
    const dir = root();
    const a = claim.acquireFixerClaim(dir, { requests: ['a1', 'a2'], sessionId: 'fixer-a', startedAt: T0, nowMs: T0_MS });
    assert.ok(a);
    // B is DISJOINT from A and its owner is live: it must be ACQUIRED, and A must remain owned.
    const b = claim.acquireFixerClaim(dir, { requests: ['b1'], sessionId: 'fixer-b', startedAt: T0, nowMs: T0_MS });
    assert.ok(b, 'a disjoint live set never blocks a new fixer');
    const held = claim.readFixerClaims(dir);
    assert.deepStrictEqual(held.map((c) => c.token).sort(), [a.token, b.token].sort(), 'BOTH claims are kept');
    assert.deepStrictEqual(held.find((c) => c.token === a.token).requests, ['a1', 'a2'], 'A is not un-owned by B');
  });

  test('a third acquire overlapping a still-live claim is refused', () => {
    const dir = root();
    const a = claim.acquireFixerClaim(dir, { requests: ['a1', 'a2'], startedAt: T0, nowMs: T0_MS });
    const b = claim.acquireFixerClaim(dir, { requests: ['b1'], startedAt: T0, nowMs: T0_MS });
    assert.ok(a && b);
    assert.strictEqual(
      claim.acquireFixerClaim(dir, { requests: ['a2', 'x'], startedAt: T0, nowMs: T0_MS }),
      null,
      'a request A already owns is never handed to a second fixer',
    );
    // A request NEITHER holds is still free even while two live claims sit in the store.
    const c = claim.acquireFixerClaim(dir, { requests: ['x'], startedAt: T0, nowMs: T0_MS });
    assert.ok(c, 'an unowned request is never parked behind two unrelated live attempts');
  });

  test('one claim EXPIRING leaves the other live claim intact', async () => {
    const dir = root();
    const a = claim.acquireFixerClaim(dir, { requests: ['a1'], sessionId: 'fixer-a', startedAt: T0, nowMs: T0_MS });
    // B starts 90 min later, so at t0+3h only A (age 3 h) is past the 2 h max; B (age 1.5 h) is not.
    const bStart = T0_MS + 1.5 * HOUR;
    const b = claim.acquireFixerClaim(dir, { requests: ['b1'], sessionId: 'fixer-b', startedAt: new Date(bStart).toISOString(), nowMs: bStart });
    assert.ok(a && b);
    const resolved = await claim.readClaimFacts(dir, { nowMs: () => T0_MS + 3 * HOUR, liveness: () => 'alive' });
    assert.deepStrictEqual(resolved.expiredClaims.map((c) => c.token), [a.token], 'only the over-age claim expires');
    assert.deepStrictEqual(resolved.claimedIds, ['b1'], 'the live claim still owns its request');
    // A remains on disk as the hand-off record; B is untouched.
    const held = claim.readFixerClaims(dir);
    assert.strictEqual(held.length, 2);
    assert.strictEqual(held.find((c) => c.token === a.token).expiredReason, 'max_age');
    assert.strictEqual(held.find((c) => c.token === b.token).expiredAt, undefined);
  });

  test('an EXPIRED claim is taken over (its requests are handed off), the hand-off record survives', () => {
    const dir = root();
    const first = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    assert.ok(first);
    // 3 h later, same (2 h) max age: expired, so the next acquirer wins.
    const later = T0_MS + 3 * HOUR;
    const second = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: new Date(later).toISOString(), nowMs: later });
    assert.ok(second, 'an expired claim does not block');
    assert.notStrictEqual(second.token, first.token);
    // Both records are on disk — the expired hand-off is evidence, not a deletion.
    const held = claim.readFixerClaims(dir);
    assert.deepStrictEqual(held.map((c) => c.token).sort(), [first.token, second.token].sort());
  });

  test('a claim whose recorded pid is DEAD but whose session is LIVE keeps ownership', async () => {
    const dir = root();
    // pid 1 is almost certainly not this process's; the point is the claim records a pid at all.
    const first = claim.acquireFixerClaim(dir, { requests: ['r1'], sessionId: 'fixer-1', pid: 1, startedAt: T0, nowMs: T0_MS });
    assert.ok(first);
    assert.strictEqual(first.pid, 1);
    // A dead recorded pid must NOT free the claim: a second acquire for the same request is refused, and
    // the pure blocking predicate still says "owned" (no pid probe).
    assert.strictEqual(claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS }), null);
    assert.strictEqual(claim.fixerClaimBlocking(first, { nowMs: T0_MS }), true, 'a dead pid is not a release signal');
    const facts = await claim.readClaimFacts(dir, { nowMs: () => T0_MS, liveness: () => 'alive' });
    assert.deepStrictEqual(facts.claimedIds, ['r1'], 'the live session keeps its request owned');
    assert.deepStrictEqual(facts.expiredClaims, []);
  });

  test('an UNREADABLE claim file is OCCUPIED: the acquire refuses rather than overwriting', () => {
    const dir = root();
    fs.writeFileSync(claim.fixerClaimPath(dir), '{ this is not json');
    const refused = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    assert.strictEqual(refused, null, 'a torn stamp is never silently overwritten');
    // `readFixerClaims` is the LENIENT reader: unreadable reads as "no claim" for display only.
    assert.deepStrictEqual(claim.readFixerClaims(dir), []);
  });

  test('the same token re-acquiring keeps its own record (idempotent)', () => {
    const dir = root();
    const first = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    const again = claim.acquireFixerClaim(dir, { token: first.token, requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    assert.ok(again);
    assert.strictEqual(again.token, first.token);
    assert.strictEqual(claim.readFixerClaims(dir).length, 1, 'an idempotent re-acquire does not duplicate');
  });

  test('ownership is PER REQUEST: an overlapping live claim is refused, a disjoint one is acquired', () => {
    const dir = root();
    claim.acquireFixerClaim(dir, { requests: ['a', 'b'], startedAt: T0, nowMs: T0_MS });
    assert.strictEqual(
      claim.acquireFixerClaim(dir, { requests: ['b', 'c'], startedAt: T0, nowMs: T0_MS }),
      null,
      'a shared request means the same live fixer owns it — refused even when the sets are not identical',
    );
    const taken = claim.acquireFixerClaim(dir, { requests: ['c', 'd'], startedAt: T0, nowMs: T0_MS });
    assert.ok(taken, 'a disjoint request is never parked behind an unrelated live attempt');
    assert.deepStrictEqual(taken.requests, ['c', 'd']);
    assert.strictEqual(claim.fixerClaimOverlaps(taken, ['a', 'b']), false);
    assert.strictEqual(claim.fixerClaimOverlaps(taken, ['d']), true);
  });

  test('the store bounds itself: only the newest CLAIMS_MAX claims survive', () => {
    const dir = root();
    for (let index = 0; index <= claim.CLAIMS_MAX; index += 1) {
      // Disjoint sets ⇒ every acquire appends while each owner is live.
      claim.acquireFixerClaim(dir, { requests: [`r${index}`], startedAt: T0, nowMs: T0_MS });
    }
    assert.ok(claim.readFixerClaims(dir).length <= claim.CLAIMS_MAX);
  });
});

describe('fixer claim — attach / release / expire', () => {
  test('attachFixerSession names the session, but only while the token still matches', () => {
    const dir = root();
    const first = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    const attached = claim.attachFixerSession(dir, { token: first.token, sessionId: 'fixer-1' });
    assert.strictEqual(attached.sessionId, 'fixer-1');
    // A stale token (another claim took over) is a no-op.
    const ignored = claim.attachFixerSession(dir, { token: 'not-our-token', sessionId: 'nope' });
    assert.strictEqual(ignored, null);
    assert.strictEqual(claim.readFixerClaims(dir)[0].sessionId, 'fixer-1');
  });

  test('releaseFixerClaim removes ONLY the named claim so its request is free again', async () => {
    const dir = root();
    const a = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    const b = claim.acquireFixerClaim(dir, { requests: ['r2'], startedAt: T0, nowMs: T0_MS });
    assert.ok(a && b);
    const released = await claim.releaseFixerClaim(dir, { token: a.token });
    assert.strictEqual(released, true);
    assert.deepStrictEqual(claim.readFixerClaims(dir).map((c) => c.token), [b.token], 'only A was released');
    const second = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    assert.ok(second, 'the released request is free again');
  });

  test('release with a stale token does NOT touch the current owner', async () => {
    const dir = root();
    const first = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    const released = await claim.releaseFixerClaim(dir, { token: 'someone-elses-token' });
    assert.strictEqual(released, false);
    assert.strictEqual(claim.readFixerClaims(dir)[0].token, first.token);
  });

  test('expireFixerClaim marks the hand-off ON DISK and keeps the file (an operator can see it)', () => {
    const dir = root();
    const first = claim.acquireFixerClaim(dir, { requests: ['r1'], startedAt: T0, nowMs: T0_MS });
    const marked = claim.expireFixerClaim(dir, { token: first.token, reason: 'max_age', at: '2026-11-24T16:00:00.000Z' });
    assert.strictEqual(marked.expiredAt, '2026-11-24T16:00:00.000Z');
    assert.strictEqual(marked.expiredReason, 'max_age');
    const onDisk = claim.readFixerClaims(dir)[0];
    assert.strictEqual(onDisk.expiredAt, '2026-11-24T16:00:00.000Z', 'the record survives; nothing is deleted');
    assert.strictEqual(onDisk.token, first.token, 'the owner is still named, never signalled');
    // The first expiry instant is the record: a second expire is a no-op.
    assert.strictEqual(claim.expireFixerClaim(dir, { token: first.token, reason: 'second', at: '2026-11-24T17:00:00.000Z' }), null);
    assert.strictEqual(claim.readFixerClaims(dir)[0].expiredReason, 'max_age');
  });
});

describe('fixer claim — the pure facts', () => {
  test('fixerClaimBlocking: absent / expired are free; a live, in-bound claim blocks (NO pid probe)', () => {
    const claimRecord = { token: 't', pid: 1, startedAt: T0, sessionId: 's', requests: ['r1'] };
    const inBound = T0_MS + HOUR; // 1 h in — under the 2 h max age
    const past = T0_MS + 3 * HOUR; // 3 h — over it
    assert.strictEqual(claim.fixerClaimBlocking(null, { nowMs: inBound }), false, 'no claim never blocks');
    assert.strictEqual(claim.fixerClaimBlocking(claimRecord, { nowMs: inBound }), true, 'a live, in-bound claim blocks');
    assert.strictEqual(claim.fixerClaimBlocking(claimRecord, { nowMs: past }), false, 'an expired claim does not block');
    // A recorded pid is CTM's, not the fixer's — it is never probed, so it never frees a claim.
    assert.strictEqual(claim.fixerClaimBlocking({ ...claimRecord, pid: 1 }, { nowMs: inBound }), true, 'a dead pid does not block');
    assert.strictEqual(claim.fixerClaimBlocking({ ...claimRecord, token: '' }, { nowMs: inBound }), false, 'an empty token is no claim');
  });

  test('fixerClaimExpired / fixerClaimAgeMs: clamped, never negative, unparseable is 0', () => {
    const record = { token: 't', startedAt: T0 };
    assert.strictEqual(claim.fixerClaimAgeMs(record, T0_MS + 1000), 1000);
    assert.strictEqual(claim.fixerClaimAgeMs(record, T0_MS - 1000), 0, 'a clock skew never yields a negative age');
    assert.strictEqual(claim.fixerClaimAgeMs({ token: 't', startedAt: 'nonsense' }, T0_MS), 0, 'unparseable is "we cannot tell"');
    assert.strictEqual(claim.fixerClaimExpired(record, T0_MS + HOUR, 2 * HOUR), false);
    assert.strictEqual(claim.fixerClaimExpired(record, T0_MS + 3 * HOUR, 2 * HOUR), true);
    assert.strictEqual(claim.fixerClaimExpired({ ...record, expiredAt: T0 }, T0_MS, 2 * HOUR), true, 'an already-expired claim stays expired');
  });

  test('the max age defaults to 2 h and is overridable by LAND_RED_FIXER_CLAIM_MAX_MS', () => {
    assert.strictEqual(claim.FIXER_CLAIM_MAX_AGE_MS, 2 * 60 * 60 * 1000);
    const previous = process.env.LAND_RED_FIXER_CLAIM_MAX_MS;
    try {
      process.env.LAND_RED_FIXER_CLAIM_MAX_MS = '45000';
      assert.strictEqual(claim.fixerClaimMaxAgeMs(), 45000);
    } finally {
      if (previous === undefined) delete process.env.LAND_RED_FIXER_CLAIM_MAX_MS;
      else process.env.LAND_RED_FIXER_CLAIM_MAX_MS = previous;
    }
    assert.strictEqual(claim.fixerClaimMaxAgeMs(), 2 * 60 * 60 * 1000, 'the flag is not sticky');
  });
});
