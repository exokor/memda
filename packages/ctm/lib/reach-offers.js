'use strict';

// The reach CODE — the B side
// (the machine that is REACHED) of a link that carries no pool at all.
//
// Path M needs B to be H's pool hub: H creates the link with a peer-control call, because the pool
// bearer already proves who H is. Path C is the generic case — the two machines share no secret — so
// the ONE act that establishes the relationship is a short-lived, single-use code the owner reads off
// B and types into H. This module owns B's half of it: mint, hold, redeem, burn.
//
// WHY THIS IS NOT lib/machine-pairing.js. A `purpose` column would be added to
// `machine_pairing_offers`. That table lives in db.js, which is FROZEN with zero lines of headroom, so
// reach codes are held IN MEMORY here instead. They live ten minutes and are single-use, so a restart
// invalidating them is safe and honest — there is no durable state a restart could lose. A pool code
// and a reach code can therefore never redeem as one another: they are SEPARATE STORES by
// construction, not by a discriminator column either side could get wrong.
//
// The primitives are NOT copied: alphabet, length, TTL, the live-offer ceiling, the wrong-redeem burn,
// the normalizer and the constant-time hash compare all come from lib/machine-pairing.js, so
// the two code stories cannot drift.
//
//   * Only `hashCode(code)` is ever retained — the code itself exists in wire form exactly once, in
//     the offer response (B's own act of showing it to the operator). Nothing is logged.
//   * `redeem` compares hashes with crypto.timingSafeEqual over equal-length buffers (fixed-width
//     sha256 digests), so a malformed value is a miss, never a timing oracle.
//   * A wrong code, an expired code and an already-used code are INDISTINGUISHABLE: `redeem` answers
//     `false` for all three, so the endpoint cannot become an oracle for "was there ever an offer".
//   * `MAX_FAILED_REDEEMS` consecutive misses burn EVERY live offer. The counter is in memory on
//     purpose: persisting an attacker-controlled number would be worse than clearing it on restart.
//   * No timers. Expiry is evaluated against the injected `now()` on every call.
//
// LEAF module: node built-ins plus lib/machine-pairing.js. Everything is injectable (`now`,
// `randomBytes`) so the unit test never touches the real clock or the real CSPRNG (clock-free rule).

const crypto = require('node:crypto');
const {
  CODE_LENGTH,
  OFFER_TTL_MS,
  MAX_LIVE_OFFERS,
  MAX_FAILED_REDEEMS,
  normalizeCode,
  formatCode,
  hashCode,
  codeHashEquals,
  mintCode,
} = require('./machine-pairing');

/**
 * B's reach-code store.
 *
 * @param {{now?: () => number, randomBytes?: (n: number) => Buffer}} [deps]
 * @returns {{mint: () => {code: string, expiresAt: number}, redeem: (code: string) => boolean,
 *   liveCount: () => number}}
 */
function createReachOffers(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const randomBytes = typeof deps.randomBytes === 'function' ? deps.randomBytes : (n) => crypto.randomBytes(n);

  // The in-memory authority. A row is `{codeHash, createdAt, expiresAt}` — never a code.
  let offers = [];
  // The same in-memory counter lib/machine-pairing.js keeps, for the same reason (see the header).
  let failedRedeems = 0;

  function _now() {
    return Math.trunc(Number(now()) || 0);
  }

  /** Drop every row that is past its TTL. Called first by all three operations, so nothing stale is
   *  ever counted, matched or evicted — and no timer is needed to do it. */
  function _sweep(at) {
    offers = offers.filter((offer) => offer.expiresAt > at);
  }

  /**
   * mint one `XXXX-XXXX` code, valid OFFER_TTL_MS. At most MAX_LIVE_OFFERS exist at once;
   * minting past the ceiling EVICTS THE OLDEST rather than refusing, because the owner is standing at
   * the other machine with a code in hand and a "try again later" here would be a dead end.
   */
  function mint() {
    const at = _now();
    _sweep(at);
    while (offers.length >= MAX_LIVE_OFFERS) offers.shift();
    const code = mintCode(randomBytes);
    const expiresAt = at + OFFER_TTL_MS;
    offers.push({ codeHash: hashCode(code), createdAt: at, expiresAt });
    return { code: formatCode(code), expiresAt };
  }

  /**
   * single use, hash-compared. `true` only for a live code that was not yet spent — which
   * is also the moment it is spent. Everything else (`false`): a wrong code, a code whose TTL passed,
   * a code already redeemed. After MAX_FAILED_REDEEMS consecutive misses EVERY live offer is burned
   * and the counter resets, so a scripted brute force loses the offers it was guessing against.
   */
  function redeem(code) {
    const at = _now();
    _sweep(at);
    const wanted = hashCode(normalizeCode(code));
    const index = offers.findIndex((offer) => codeHashEquals(offer.codeHash, wanted));
    if (index === -1) {
      failedRedeems += 1;
      if (failedRedeems >= MAX_FAILED_REDEEMS) {
        failedRedeems = 0;
        offers = [];
      }
      return false;
    }
    failedRedeems = 0;
    offers.splice(index, 1);
    return true;
  }

  /** how many codes are live right now (a count, never a code). */
  function liveCount() {
    _sweep(_now());
    return offers.length;
  }

  return { mint, redeem, liveCount };
}

// The process singleton lib/api/reach.js's B routes mint and redeem against. Reach codes are
// deliberately NOT persisted, so there is nothing to load at boot (see the file header).
let _singleton = null;

function getReachOffers() {
  if (!_singleton) _singleton = createReachOffers();
  return _singleton;
}

/** Test seam: drop the singleton so a test can start from an empty store. */
function _resetReachOffersForTests() {
  _singleton = null;
}

module.exports = {
  CODE_LENGTH,
  OFFER_TTL_MS,
  MAX_LIVE_OFFERS,
  MAX_FAILED_REDEEMS,
  createReachOffers,
  getReachOffers,
  _resetReachOffersForTests,
};
