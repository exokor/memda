'use strict';

// @test-inputs: ../lib/reach-offers.js ../lib/machine-pairing.js

// B's one-time reach code, unit tier.
//
// Pure by construction: lib/reach-offers.js is a LEAF module (node built-ins plus lib/machine-pairing.js)
// and every case here injects `now` and `randomBytes`. Clock-free: no sleeps, no wall-clock reads —
// TTL and burn behaviour are driven by moving the injected `now` forward.
//
// What is asserted, and why each one matters:
//   * a mint answers `XXXX-XXXX` sized for a human to read aloud, and nothing else about it is echoed;
//   * a code is spent EXACTLY once, whatever the caller's spacing or case — formatting is not content;
//   * expiry is evaluated against the injected clock, never a timer;
//   * the live-offer ceiling EVICTS the oldest rather than refusing (the owner is standing at the
//     other machine with a code in hand, so "try later" there is a dead end);
//   * MAX_FAILED_REDEEMS consecutive misses burn every live offer;
//   * expired, used and wrong codes are INDISTINGUISHABLE — all three are `false`.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CODE_LENGTH, OFFER_TTL_MS, MAX_LIVE_OFFERS, MAX_FAILED_REDEEMS,
  createReachOffers, getReachOffers, _resetReachOffersForTests,
} = require('../lib/reach-offers');
const { CODE_ALPHABET, formatCode } = require('../lib/machine-pairing');

const T0 = 1_700_000_000_000;

/**
 * A `randomBytes` that yields one SCRIPTED code per call. Each byte is the letter's index in the
 * alphabet (0..20, all below mintCode's rejection threshold), and the remainder of the 16-byte draw is
 * padded with 240 — the rejected tail — so a script can never accidentally mint extra letters.
 */
function scriptedBytes(...codes) {
  let drawn = 0;
  return function randomBytes(size = 16) {
    const code = codes[Math.min(drawn, codes.length - 1)];
    drawn += 1;
    const out = Buffer.alloc(size, 240);
    for (let i = 0; i < code.length && i < size; i += 1) {
      const index = CODE_ALPHABET.indexOf(code[i]);
      assert.ok(index >= 0, `scripted letter ${JSON.stringify(code[i])} is in the alphabet`);
      out[i] = index;
    }
    return out;
  };
}

/** A reach-offer store with a movable clock and a scripted CSPRNG (one code per draw). */
function storeWith(...codes) {
  const clock = { at: T0 };
  const store = createReachOffers({ now: () => clock.at, randomBytes: scriptedBytes(...codes) });
  return { store, clock };
}

test('constants are the ones the reach design names', () => {
  assert.equal(CODE_LENGTH, 8);
  assert.equal(OFFER_TTL_MS, 600_000);
  assert.equal(MAX_LIVE_OFFERS, 3);
  assert.equal(MAX_FAILED_REDEEMS, 5);
});

test('mint answers a display-formatted code and one expiry — and nothing else', () => {
  const { store } = storeWith('BCDFGHJK');
  const offer = store.mint();
  assert.deepEqual(Object.keys(offer).sort(), ['code', 'expiresAt'], 'a mint hands back a code and its expiry, never a hash or an id');
  assert.equal(offer.code, 'BCDF-GHJK', 'the code is the XXXX-XXXX form');
  assert.equal(offer.code, formatCode(offer.code), 'and it is exactly formatCode\'s output');
  assert.equal(offer.expiresAt, T0 + OFFER_TTL_MS, 'ten minutes, measured against the injected clock');
  assert.equal(store.liveCount(), 1);
});

test('redeem spends the code exactly once, whatever case or spacing the caller typed', () => {
  const { store } = storeWith('BCDFGHJK');
  store.mint();
  assert.equal(store.redeem('bcdf ghjk'), true, 'lowercase and a space are formatting, not content');
  assert.equal(store.liveCount(), 0, 'the offer is gone the moment it is spent');
  assert.equal(store.redeem('BCDF-GHJK'), false, 'a second attempt on the same code is a miss');
});

test('two mints of the same code are two independent single-use offers (rows are keyed by hash)', () => {
  const { store } = storeWith('BCDFGHJK');
  const first = store.mint();
  const second = store.mint();
  assert.equal(first.code, second.code, 'fixture: the scripted CSPRNG repeats itself');
  assert.equal(store.liveCount(), 2, 'identical codes are still two rows');
  assert.equal(store.redeem(first.code), true);
  assert.equal(store.redeem(second.code), true, 'the second row survives the first redemption');
  assert.equal(store.redeem(first.code), false);
});

test('TTL: a code stops redeeming at its expiry instant, and liveCount forgets it too', () => {
  const { store, clock } = storeWith('BCDFGHJK');
  const offer = store.mint();
  clock.at = offer.expiresAt - 1;
  assert.equal(store.liveCount(), 1, 'one millisecond inside the window the offer is still live');
  assert.equal(store.redeem(offer.code), true, 'and it still redeems');
  const second = store.mint();
  clock.at = second.expiresAt;
  assert.equal(store.liveCount(), 0, 'at the expiry instant the row is swept, with no timer involved');
  assert.equal(store.redeem(second.code), false, 'and it no longer redeems');
});

test(`at most ${MAX_LIVE_OFFERS} offers are live: the next mint EVICTS the oldest`, () => {
  const { store } = storeWith('BCDFGHJK', 'LMNPQRST', 'VWXZBCDF', 'GHJKLMNP');
  const first = store.mint();
  const second = store.mint();
  const third = store.mint();
  assert.equal(store.liveCount(), MAX_LIVE_OFFERS);
  const fourth = store.mint();
  assert.equal(store.liveCount(), MAX_LIVE_OFFERS, 'the ceiling holds');
  assert.equal(store.redeem(first.code), false, 'the OLDEST is the one evicted');
  assert.equal(store.redeem(second.code), true);
  assert.equal(store.redeem(third.code), true);
  assert.equal(store.redeem(fourth.code), true, 'and the new code is live, not refused');
});

test(`${MAX_FAILED_REDEEMS} consecutive wrong codes burn EVERY live offer`, () => {
  const { store } = storeWith('BCDFGHJK', 'LMNPQRST');
  const first = store.mint();
  const second = store.mint();
  for (let i = 0; i < MAX_FAILED_REDEEMS - 1; i += 1) {
    assert.equal(store.redeem('VWXZ-VWXZ'), false, `wrong code ${i + 1} is a miss`);
    assert.equal(store.liveCount(), 2, 'a miss that has not reached the ceiling costs nothing');
  }
  assert.equal(store.redeem('VWXZ-VWXZ'), false, `wrong code ${MAX_FAILED_REDEEMS} is a miss`);
  assert.equal(store.liveCount(), 0, 'and it burns every live offer');
  assert.equal(store.redeem(first.code), false, 'the first real code is dead too');
  assert.equal(store.redeem(second.code), false, 'so is the second');
});

test('one success resets the failure counter, so a wrong guess does not accumulate', () => {
  const { store } = storeWith('BCDFGHJK', 'LMNPQRST');
  const survivor = store.mint();
  for (let i = 0; i < MAX_FAILED_REDEEMS - 1; i += 1) store.redeem('VWXZ-VWXZ');
  assert.equal(store.redeem(survivor.code), true, 'the fourth miss is forgiven by one success');
  const fresh = store.mint();
  for (let i = 0; i < MAX_FAILED_REDEEMS - 1; i += 1) store.redeem('VWXZ-VWXZ');
  assert.equal(store.redeem(fresh.code), true, 'the counter really did restart, not merely pause');
});

test('expired, used and wrong codes are indistinguishable: all three answer false', () => {
  const { store, clock } = storeWith('BCDFGHJK', 'LMNPQRST');
  const used = store.mint();
  const expiring = store.mint();
  assert.equal(store.redeem(used.code), true, 'fixture: one code is spent');
  clock.at = expiring.expiresAt + 1;
  const verdicts = [store.redeem(used.code), store.redeem(expiring.code), store.redeem('VWXZ-VWXZ'), store.redeem('')];
  assert.deepEqual(verdicts, [false, false, false, false], 'no verdict distinguishes its reason');
  assert.deepEqual(verdicts.map((v) => typeof v), ['boolean', 'boolean', 'boolean', 'boolean'], 'and every one is a plain boolean');
});

test('getReachOffers is a process singleton; the test seam drops it', () => {
  _resetReachOffersForTests();
  const first = getReachOffers();
  assert.equal(getReachOffers(), first, 'repeated calls hand back the same store');
  _resetReachOffersForTests();
  assert.notEqual(getReachOffers(), first, 'and the seam starts a fresh one');
  _resetReachOffersForTests();
});
