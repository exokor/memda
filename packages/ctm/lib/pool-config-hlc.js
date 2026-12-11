'use strict';

// The HYBRID LOGICAL
// CLOCK that stamps every register revision.
//
// WHY NOT A BROWSER CLOCK. Capture is server-side, from the store, so there is no browser
// clock in the loop; and last-writer-wins on a raw wall clock keeps the OLDER value when two
// machines' clocks are skewed. An HLC fixes that: `next() = max(now(), maxSeen + 1)` is
// monotone no matter how the wall clock moves, and `observe(rev)` folds a rev seen on the wire into
// the local max so this machine's next value still sorts above anything it has already seen.
//
// Pure: injects `now` and requires nothing, so the unit test drives it with a frozen clock.
function createHlc({ now = () => Date.now() } = {}) {
  let maxSeen = -1;

  // Strictly increasing: with a frozen wall clock the counter carries the ordering (witnessed by
  // the 10,000-call assertion); with a moving one it stays at least the wall clock.
  function next() {
    const wall = Number(now());
    const floor = Number.isFinite(wall) ? wall : 0;
    maxSeen = Math.max(floor, maxSeen + 1);
    return maxSeen;
  }

  // Fold a rev seen elsewhere (a peer's register) into the local max. Returns the new max so a
  // caller can log or assert it. A non-finite rev is ignored (never poisons the clock).
  function observe(rev) {
    const seen = Number(rev);
    if (Number.isFinite(seen) && seen > maxSeen) maxSeen = seen;
    return maxSeen;
  }

  return { next, observe };
}

module.exports = { createHlc };
