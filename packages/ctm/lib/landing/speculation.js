'use strict';
// The per-box SPECULATIVE DEPTH and its hit-rate guard.
//
// The rule, verbatim: "Speculative gating is enabled per box, not globally, and only above a hit-rate bar.
// LAND_SPECULATIVE_DEPTH (default 0 = off) is honoured only when the box's recent speculation hit rate
// ≥ LAND_SPECULATION_MIN_HIT (default 0.8); below the bar the depth is forced to 1." The rule is
// explicit that this is LAST and per-box for a reason: on a box already under load, parallelism
// converts queueing into slowdown, and the open question (is that load self-inflicted by gates?) is unanswered
// — so the SOURCE default is 0/off and nothing here turns anything on by itself.
//
// What lives here, and nothing else:
//   * the two flags, read per call the way every other landing flag is (`intFlag`/`strFlag`, never a
//     raw `process.env` read — the flag lint owns that);
//   * the hit rate, computed exactly as the scorecard computes it: `1 - bystanders.extraStarts /
//     startsPerLanded.n` over the wall-clock window (24 h), `null` when nothing landed in it;
//   * `effectiveDepth`, the whole decision (0 → 0; `null`/below the bar → 1; else the configured
//     depth), pure and therefore directly testable;
//   * a gate limiter — the N-slot semaphore a speculative depth is spent through, so the bound
//     asserts ("at most N gates in flight") is enforced by the one object that counts them.
//
// What is NOT here, deliberately: the train CHAINING (train i built on the merged result of 1..i-1)
// and the ordering rule (a FAIL of train i cancels/rebuilds i+1..N, landed strictly in order). Those
// live in the admissions/landing half — `lib/landing/batch-runner.js` builds a train and owns its base
// — and a depth this module enabled without them would run N trains off ONE base: safe against the CAS
// (a stale base loses it) but NOT "strictly in order", which is the property required here. So
// the depth is honoured only by a caller that passes the chaining capability, and `speculation.js`
// states that requirement instead of silently ignoring it.

const stats = require('./stats');
const { intFlag, strFlag } = require('../env-flags');

// `LAND_SPECULATIVE_DEPTH` default 0 = off (the one flag kept OFF in source), and the
// bar is the merge queue's own number.
const DEPTH_FLAG = 'LAND_SPECULATIVE_DEPTH';
const MIN_HIT_FLAG = 'LAND_SPECULATION_MIN_HIT';
const DEFAULT_MIN_HIT = 0.8;

// The window: "the box's recent speculation hit rate" — the scorecard's own 24 h.
const WINDOW_MS = 24 * 60 * 60 * 1000;

// The configured depth: a positive integer, or 0 for "off". A negative, fractional or non-numeric
// value reads as 0 — an unusable depth is off, never "as many as possible".
function configuredDepth() {
  const value = intFlag(DEPTH_FLAG, 0);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 0;
}

// The bar: a finite fraction in [0, 1]. Anything else falls back to the documented default rather than
// turning into a bar of NaN (which every comparison would answer `false` for — a silent "always on").
function minHit() {
  const value = Number(strFlag(MIN_HIT_FLAG, String(DEFAULT_MIN_HIT)));
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : DEFAULT_MIN_HIT;
}

// `1 - extraStarts/startsPerLanded.n`, over the report's own landed jobs — `bystanders.extraStarts`
// is Σ(starts − 1) across the landed jobs that were started more than once without a re-tip, and `n`
// is the number of landed jobs. `null` when nothing landed: an unmeasured rate is NOT a rate of 0 and
// NOT a rate of 1 — the caller decides, and `effectiveDepth` reads `null` as below the bar.
function hitRate(report) {
  if (!report || typeof report !== 'object') return null;
  const landed = report.startsPerLanded;
  const bystanders = report.bystanders;
  if (!landed || !bystanders) return null;
  const n = landed.n;
  if (!Number.isFinite(n) || n <= 0) return null;
  const extra = Number.isFinite(bystanders.extraStarts) ? bystanders.extraStarts : 0;
  return 1 - extra / n;
}

// The box's measured rate over the last `windowMs`, read from the one metrics stream `land stats`
// reads and filtered the same way it filters (`row.at` inside the window; a row without a parseable
// timestamp is not in it). Async, like every other read in `stats.js`, so no sync fs call is added.
async function measuredHitRate(root, { now = Date.now(), windowMs = WINDOW_MS } = {}) {
  const { rows } = await stats.readMetrics(root);
  const sinceMs = now - (Number.isFinite(windowMs) && windowMs > 0 ? windowMs : WINDOW_MS);
  const windowRows = rows.filter((row) => Number.isFinite(Date.parse(row.at)) && Date.parse(row.at) >= sinceMs);
  return hitRate(stats.summarize(windowRows, { since: new Date(sinceMs).toISOString(), until: new Date(now).toISOString() }));
}

// The whole decision in one pure function:
//   depth <= 0            -> 0   (speculation off; byte-identical behaviour — "nothing speculative runs")
//   rate === null         -> 1   (nothing measured in the window: below the bar, by definition)
//   rate <  minHit        -> 1   (measured, and not good enough: depth is FORCED to 1, not refused)
//   otherwise             -> depth
function effectiveDepth({ depth, hitRate: rate, minHit: bar } = {}) {
  const configured = Number.isFinite(depth) && depth >= 1 ? Math.floor(depth) : 0;
  if (configured < 1) return 0;
  const threshold = Number.isFinite(bar) ? bar : DEFAULT_MIN_HIT;
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return 1;
  return rate >= threshold ? configured : 1;
}

// The decision for THIS box: the configured depth against the box's own measured rate.
async function depthFor(root, options = {}) {
  return effectiveDepth({
    depth: configuredDepth(),
    hitRate: await measuredHitRate(root, options),
    minHit: minHit(),
  });
}

// The bound, as an object: at most `max` holders at once. `acquire()` returns a release function
// when a slot was free and `null` when the limit is already reached — a caller that gets `null` waits
// (today's "a train is in flight" behaviour) instead of queueing a gate it cannot run. The counter is
// the authority: `inFlight()` can never exceed `max`, and `release` on an unheld slot is not an error
// (the process may be unwinding after a throw), it is simply a no-op that cannot go negative.
function createLimiter(max) {
  const limit = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 1;
  let held = 0;
  return {
    max: limit,
    inFlight: () => held,
    acquire() {
      if (held >= limit) return null;
      held += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (held > 0) held -= 1;
      };
    },
  };
}

module.exports = {
  DEPTH_FLAG,
  MIN_HIT_FLAG,
  DEFAULT_MIN_HIT,
  WINDOW_MS,
  configuredDepth,
  minHit,
  hitRate,
  measuredHitRate,
  effectiveDepth,
  depthFor,
  createLimiter,
};
