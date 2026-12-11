'use strict';
// The PROVENANCE of one admission lint pass, as the metrics row spells it.
//
// The population is survivors only — a pass killed at the bound never prints a duration — so its
// 94% is a lower bound. The runner already knows which of the three things happened, and this module
// is the one place that turns it into flat row fields:
//
//   * the tree-keyed cache answered (`mergedTreeLints` returns `cached: true`, and `lint-cache.js`'s
//     `readLintCache`/`coversChain` only ever hand it a record whose every phase carries a numeric
//     status — a partial record is a MISS, never a hit);
//   * the chain RAN (`ran: true`, `cached: false`) — `triage.rerunLintsInWorktree` measures its own
//     wall time around the whole run (`seconds`), and `timedOut`/`boundMs` ride the return only on
//     this path, because they are facts about a process that existed;
//   * nothing ran at all (`ran: false`: the tree carries no chain, or land-first skipped the pass).
//
// The four fields `recordAdmission` spreads onto the admission row:
//
//   lintSource   'cache' | 'run' | 'none'   who answered
//   lintWallMs   the RUN's wall time in ms, or null when no process ran
//   lintBoundMs  the bound the run was started under (`triage.admissionLintTimeoutMs(config)`), or null
//   lintTimedOut true when any phase of the run hit that bound
//
// PURE: no fs, no clock, no config. The caller's object is the whole input, so a reader (or a test)
// re-derives the same four fields from a row it did not write.
//
// A cache hit is `cached: true` and nothing else: the `seconds: 0` that path carries is "no process
// ran", and reporting it as an instant run is exactly the reading this module prevents.
function lintFacts(lints) {
  const source = lints && typeof lints === 'object' ? lints : null;
  if (!source || source.ran !== true) {
    return { lintSource: 'none', lintWallMs: null, lintBoundMs: null, lintTimedOut: false };
  }
  if (source.cached === true) {
    return { lintSource: 'cache', lintWallMs: null, lintBoundMs: null, lintTimedOut: false };
  }
  return {
    lintSource: 'run',
    // `wallMs` is the field a caller may add; `seconds` is the run's own wall time, measured around
    // the whole chain by the launcher, and is what every row written before that field existed carries.
    lintWallMs: Number.isFinite(source.wallMs) ? source.wallMs : secondsToMs(source.seconds),
    lintBoundMs: Number.isFinite(source.boundMs) ? source.boundMs : null,
    lintTimedOut: source.timedOut === true,
  };
}

function secondsToMs(seconds) {
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
}

module.exports = { lintFacts };
