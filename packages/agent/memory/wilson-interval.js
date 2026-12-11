'use strict';

// test-reach remedy (tools/test-reach-lint.js hubFilesOver25Pct): the ONE Wilson score interval,
// moved VERBATIM out of `memory-gonogo-coverage.js`.
//
// WHY IT MOVED. `memory-gonogo-coverage.js` requires `./memory-judge.js`, which reaches a hub in the
// merged tree; a study RULES module that needs only a Wilson interval therefore pulled that hub into
// its unit test's require graph and pushed the hub over the 25 % ceiling. This leaf is hub-clean (it
// requires nothing at all), so a rules module can compute a rate interval without the hub.
//
// NOT A SECOND COPY. `memory-gonogo-coverage.js` requires this module and re-exports both names
// unchanged, so every existing caller (the go/no-go report and the study) is untouched and each
// body lives in exactly ONE file. Same shape `shared/agent-memory-accept-support.js`'s own extraction
// follows.

/** The Wilson z (two-sided 95%), in ONE place so the print and the tests cannot drift. */
const WILSON_Z = 1.96;

/**
 * Wilson score interval (z = `WILSON_Z`) for `useful` of `judged`, as PERCENT with 1 dp: `[lo, hi]`.
 * `null` when nothing was judged. The default z is the exported constant, never a repeated literal.
 */
function wilsonInterval(useful, judged, z = WILSON_Z) {
  if (!judged || judged <= 0) return null;
  const n = judged;
  const p = useful / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  const toPct1 = (x) => Math.round(Math.max(0, Math.min(1, x)) * 1000) / 10;
  return [toPct1(center - half), toPct1(center + half)];
}

module.exports = { WILSON_Z, wilsonInterval };
