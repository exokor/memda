'use strict';

// THE single acceptance rule. No other
// comparison of support against a threshold may exist in packages/agent/memory — the wording judge
// (memory/writing-profile.js) and the voice judge's validity check and verdict
// (memory/writing-eval.js via memory/writing-eval-judge.js) all read it from here.
//
// This module is a LEAF: it requires nothing from memory/. That is the whole reason it exists —
// memory/writing-profile.js requires memory/writing-eval.js at its own call site (to run the eval
// gate), so the eval and the judge can never require writing-profile.js back without closing the
// require cycle {writing-eval, writing-eval-judge, writing-profile} that lint:dependency refuses.
// Both sides require THIS file instead, so the rule stays in exactly one place.
//
// The verdict carries `wilson_low`, the bound it read, computed ONCE here: the eval reports that
// number as it is rather than recomputing it, so no caller ever needs `wilsonLower` itself.

const WILSON_Z = 1.96;       // two-sided 95%
const MIN_DISCORDANT = 10;   // the value MIN_DECIDED_PAIRS held today
const SUPPORT_DECIMALS = 4;

/** Round to `digits` decimals (the reported precision of every support bound). */
function round(value, digits = SUPPORT_DECIMALS) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

/** 95% Wilson score lower bound of `successes` / `n`. `n === 0` -> 0. */
function wilsonLower(successes, n, z = WILSON_Z) {
  const total = Number(n) || 0;
  if (total <= 0) return 0;
  const p = (Number(successes) || 0) / total;
  const zz = z * z;
  return (p + zz / (2 * total) - z * Math.sqrt((p * (1 - p)) / total + zz / (4 * total * total)))
    / (1 + zz / total);
}

/**
 * THE acceptance rule. No other comparison of support against a threshold may exist in
 * packages/agent/memory.
 *
 * `wilson_low` is the bound this rule read (0 when nothing is discordant), so a caller reports the
 * number the decision was actually made on instead of recomputing it.
 */
function acceptSupport({ supports, discordant } = {}) {
  const decided = Number(discordant) || 0;
  const bound = wilsonLower(Number(supports) || 0, decided); // 0 when nothing is discordant
  const wilson_low = round(bound);
  if (decided < MIN_DISCORDANT) return { ok: false, reason: 'discordant_below_min', wilson_low };
  if (bound <= 0.5) return { ok: false, reason: 'support_not_above_chance', wilson_low };
  return { ok: true, reason: null, wilson_low };
}

module.exports = {
  WILSON_Z,
  MIN_DISCORDANT,
  SUPPORT_DECIMALS,
  round,
  wilsonLower,
  acceptSupport,
};
