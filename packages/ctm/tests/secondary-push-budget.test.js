'use strict';

// "push budget":
// per-recipient-socket admission for secondary pushes -- at most one push per second,
// and at most one unacknowledged push outstanding. Pure `admit` decision is tested here
// standalone; server.js's `_pushSecondarySnapshots` wiring is covered by the fixtures in
// tests/secondary-push-summary.test.js and tests/state-sync-activation-retirement.test.js
// staying green.
//
// Fixtures below use a non-zero BASE for `sentAt` (real usage is `Date.now()`, never 0):
// `ackedAt: 0` is the "not yet acked" sentinel (`ackedAt >= sentAt` reads as acked), which
// only works when `sentAt` is itself non-zero -- `sentAt: 0, ackedAt: 0` would satisfy
// `0 >= 0` and misread as already-acked.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { admit } = require('../lib/state-sync/secondary-push-budget');

const BASE = 10000;

test('admit: no entry yet -> ok', () => {
  assert.deepEqual(admit({ entry: undefined, now: 0 }), { admit: true, reason: 'ok' });
});

test('admit: 500ms after send, unacked -> interval', () => {
  const entry = { sentAt: BASE, ackedAt: 0 };
  assert.deepEqual(admit({ entry, now: BASE + 500 }), { admit: false, reason: 'interval' });
});

test('admit: 1.5s after send, unacked -> unacked', () => {
  const entry = { sentAt: BASE, ackedAt: 0 };
  assert.deepEqual(admit({ entry, now: BASE + 1500 }), { admit: false, reason: 'unacked' });
});

test('admit: 1.5s after send, acked -> ok', () => {
  const entry = { sentAt: BASE, ackedAt: BASE + 200 };
  assert.deepEqual(admit({ entry, now: BASE + 1500 }), { admit: true, reason: 'ok' });
});

test('admit: 5.2s after send, still unacked -> ok (ack timeout)', () => {
  const entry = { sentAt: BASE, ackedAt: 0 };
  assert.deepEqual(admit({ entry, now: BASE + 5200 }), { admit: true, reason: 'ok' });
});

test('admit: default minIntervalMs/ackTimeoutMs match 1000/5000', () => {
  const entry = { sentAt: BASE, ackedAt: 0 };
  assert.deepEqual(admit({ entry, now: BASE + 999 }), { admit: false, reason: 'interval' });
  assert.deepEqual(admit({ entry, now: BASE + 1000 }), { admit: false, reason: 'unacked' });
  assert.deepEqual(admit({ entry, now: BASE + 4999 }), { admit: false, reason: 'unacked' });
  assert.deepEqual(admit({ entry, now: BASE + 5000 }), { admit: true, reason: 'ok' });
});

test('meta: 200 pushes over 2s (10ms apart), no acks -> exactly 1 admitted, next only at >=5s', () => {
  let entry;
  let admittedCount = 0;
  let firstAdmitAt = null;
  let secondAdmitAt = null;
  for (let now = BASE; now < BASE + 2000; now += 10) {
    const decision = admit({ entry, now });
    if (decision.admit) {
      admittedCount += 1;
      if (firstAdmitAt === null) firstAdmitAt = now;
      else if (secondAdmitAt === null) secondAdmitAt = now;
      entry = { sentAt: now, ackedAt: 0 };
    }
  }
  assert.equal(admittedCount, 1, 'no ack ever arrives, so only the very first push in the 2s window is admitted');
  assert.equal(firstAdmitAt, BASE);
  assert.equal(secondAdmitAt, null);

  // Continue past 5s: the next admission is at/after the 5s ack-timeout mark.
  let nextAdmitAt = null;
  for (let now = BASE + 2000; now <= BASE + 5000; now += 10) {
    const decision = admit({ entry, now });
    if (decision.admit) { nextAdmitAt = now; break; }
  }
  assert.ok(nextAdmitAt !== null && nextAdmitAt >= BASE + 5000, `expected next admit at >=${BASE + 5000}, got ${nextAdmitAt}`);
});

test('meta: 200 pushes over 2s, acked 100ms after each send -> admitted at t=0 and t>=1000 (count 2)', () => {
  let entry;
  let admittedCount = 0;
  const admittedAts = [];
  for (let now = BASE; now < BASE + 2000; now += 10) {
    // Simulate the prior admitted push's ack landing 100ms after it was sent.
    if (entry && entry.ackedAt === 0 && now - entry.sentAt >= 100) entry = { ...entry, ackedAt: entry.sentAt + 100 };
    const decision = admit({ entry, now });
    if (decision.admit) {
      admittedCount += 1;
      admittedAts.push(now);
      entry = { sentAt: now, ackedAt: 0 };
    }
  }
  assert.equal(admittedCount, 2, 'acked pushes still respect the 1s interval floor');
  assert.equal(admittedAts[0], BASE);
  assert.ok(admittedAts[1] >= BASE + 1000, `expected second admit at >=${BASE + 1000}, got ${admittedAts[1]}`);
});

test('two sockets budget independently', () => {
  const entryA = { sentAt: BASE, ackedAt: 0 };
  const entryB = undefined;
  assert.deepEqual(admit({ entry: entryA, now: BASE + 500 }), { admit: false, reason: 'interval' });
  assert.deepEqual(admit({ entry: entryB, now: BASE + 500 }), { admit: true, reason: 'ok' });
});
