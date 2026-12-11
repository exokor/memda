'use strict';

// The LIVE DEMOTION
// of an `active` measured routing rule — "live demotion is a bound, not a vibe".
//
// THE RULE. "An `active` rule is re-checked by the daily routing-rules job against live rows
// for its key. Quality: the same window rule as the lead policy (≥ 2 bad in the last 5). ROI: the mean
// cost of the last 5 costed live units is ≥ the incumbent's measured mean. Either one moves the rule to
// `demoted`, and the incumbent is restored." Because the launch rung only applies a rule whose stored
// state is `active` (`llm/measured-rung.js:116`), a rule written `demoted` is simply never applied — the
// incumbent comes back with no second mechanism.
//
// WHAT THIS MODULE IS. The PURE half of that step: it reads no database, dials nothing and holds no state
// (the store read, the live-unit read and the write stay in `routing-rules.js`). It answers three
// questions, each from a value that arrived: is the last-five window bad (quality), is the last-five
// costed mean over the incumbent's (ROI), and — given the state `computeRule` computed, the state the
// store held and whether the underlying study evidence moved — what the rule's state is now.
//
// WHAT IT IS NOT. It names no model, route or provider: a model id is a DATA value
// that arrived in `rule.prefer`/`rule.incumbent`. It authors no text — the text is always
// `computeRule`'s. It invents no reviewer escape proxy: a reviewer rule's quality demotion is
// `unavailable:escapes_7d` and its ROI `unavailable:no_live_units`, because no live reviewer-unit read
// exists that this job can reach (see the role note below). It never flips a demoted rule back to
// `active` on the SAME evidence — only a new study (a changed evidence set) may re-compute it.

/** Quality + ROI window — the SAME five slots the lead policy demotes on (`packages/shared/lead-policy-roi.js:56`). */
const DEMOTE_WINDOW = 5;
/** quality: this many `redone` in the window demote (`packages/shared/lead-policy-roi.js:57`). */
const DEMOTE_BAD_IN_WINDOW = 2;
/** The one worker live-unit label that counts against the model ("bad" = redone). */
const WORKER_REDONE = 'redone';

// Reviewer quality demotion has no signal today — `escapes_7d` is written NULL
// (`packages/ctm/lib/program/lane-outcome.js:657,678`), so the marker is the honest reading until
// that writer exists. The string is fixed here, never a sentence this module authored.
const QUALITY_UNAVAILABLE_REVIEWER = 'unavailable:escapes_7d';
// Reviewer live units would be final-review outcomes, but the Memda job reaches CTM
// only through the closed operation set (`packages/ctm/lib/population-readthrough.js:77-83`) —
// `lane_outcomes.list` (whose rows are lead-only, `role:'tl'`) and `routing_measurements.list` (imported
// studies, never live). There is no op that serves a reviewer-model live unit, so no read is invented
// ROI demotion is unavailable for reviewers, and that is recorded as a value, not a silent skip.
const ROI_UNAVAILABLE_NO_LIVE_UNITS = 'unavailable:no_live_units';
// The two readings a role CAN carry when its live check ran. A role that ran the
// check and found nothing reads `none` — never the unavailable markers above.
const DEMOTION_APPLIED = 'applied';
const DEMOTION_NONE = 'none';

/** A non-empty, trimmed string, or null. */
function _text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** One live unit's finite cost, or null when it carries none ("costed"). */
function _costOf(unit) {
  const n = unit ? Number(unit.cost_usd) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** The arithmetic mean of `values`, or null for an empty list. */
function _mean(values) {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
}

/**
 * The `task_class` a WORKER rule's job names — the job string is `class=<task_class>` with an
 * optional `+risk=<risk>` (the measurement row's own `job`). Anything else (a reviewer/lead cell, an
 * empty string) yields `null`, so a rule whose job cannot be tied to a task class is skipped rather than
 * matched against a guess (the caller reports the skip).
 * @param {unknown} job
 * @returns {string|null}
 */
function workerTaskClassOf(job) {
  const text = _text(job);
  if (!text) return null;
  for (const part of text.split('+')) {
    if (part.startsWith('class=')) {
      const value = _text(part.slice('class='.length));
      if (value) return value;
    }
  }
  return null;
}

/** The last `n` units of `units` — `units` arrives NEWEST FIRST (the read orders by time DESC). */
function liveWindow(units, n = DEMOTE_WINDOW) {
  const list = Array.isArray(units) ? units : [];
  const size = Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : DEMOTE_WINDOW;
  return list.slice(0, size);
}

/**
 * Quality: ≥ `DEMOTE_BAD_IN_WINDOW` `redone` among the last `DEMOTE_WINDOW` live units.
 * PURE.
 * @param {Array<{label?:string}>} units newest-first
 * @returns {{demote:boolean, redone:number, window:number}}
 */
function workerQualityDemotion(units) {
  const window = liveWindow(units);
  const redone = window.filter((unit) => _text(unit && unit.label) === WORKER_REDONE).length;
  return { demote: redone >= DEMOTE_BAD_IN_WINDOW, redone, window: window.length };
}

/**
 * ROI: the mean cost of the last `DEMOTE_WINDOW` COSTED live units, against the
 * incumbent's measured mean cost. FEWER THAN `DEMOTE_WINDOW` costed units ⇒ no ROI verdict — the same
 * floor the lead policy uses (`packages/shared/lead-policy-roi.js:412-417`). PURE.
 * @param {Array<{cost_usd?:number}>} units newest-first
 * @param {number|null} incumbentMeanCost the incumbent's measured mean cost, or null when unknown
 * @returns {{demote:boolean, costed:number, mean:number|null, incumbentMean:number|null}}
 */
function roiDemotion(units, incumbentMeanCost) {
  const costed = (Array.isArray(units) ? units : []).map(_costOf).filter((value) => value !== null);
  const window = costed.slice(0, DEMOTE_WINDOW);
  const mean = _mean(window);
  const incumbent = Number.isFinite(Number(incumbentMeanCost)) ? Number(incumbentMeanCost) : null;
  return {
    demote: window.length >= DEMOTE_WINDOW && incumbent !== null && mean >= incumbent,
    costed: costed.length,
    mean,
    incumbentMean: incumbent,
  };
}

/**
 * The live-demotion reading for ONE measured rule, from the role and the live units that
 * arrived. A REVIEWER never demotes here (both markers are `unavailable` — no live reviewer-unit read
 * exists); a WORKER is checked on the quality window and the ROI window. The verdict is honest
 * about what was CHECKED: `quality_demotion`/`roi_demotion` are `applied` only when that check demoted.
 * PURE.
 *
 * @param {{role?:string, liveUnits?:Array<object>, incumbentMeanCost?:number|null}} [input]
 * @returns {{demote:boolean, reasons:string[], quality_demotion:string, roi_demotion:string,
 *   window:{units:number, redone:number, costed:number, mean_cost:number|null, incumbent_mean:number|null}}}
 */
function demotionReading({ role = null, liveUnits = [], incumbentMeanCost = null } = {}) {
  if (_text(role) === 'reviewer') {
    return {
      demote: false,
      reasons: [],
      quality_demotion: QUALITY_UNAVAILABLE_REVIEWER,
      roi_demotion: ROI_UNAVAILABLE_NO_LIVE_UNITS,
      window: { units: 0, redone: 0, costed: 0, mean_cost: null, incumbent_mean: null },
    };
  }
  const quality = workerQualityDemotion(liveUnits);
  const roi = roiDemotion(liveUnits, incumbentMeanCost);
  const reasons = [];
  if (quality.demote) reasons.push('quality');
  if (roi.demote) reasons.push('roi');
  return {
    demote: reasons.length > 0,
    reasons,
    quality_demotion: quality.demote ? DEMOTION_APPLIED : DEMOTION_NONE,
    roi_demotion: roi.demote ? DEMOTION_APPLIED : DEMOTION_NONE,
    window: {
      units: quality.window,
      redone: quality.redone,
      costed: roi.costed,
      mean_cost: roi.mean,
      incumbent_mean: roi.incumbentMean,
    },
  };
}

/**
 * The state a folded rule is written with. `computeRule` computed `computedState`; the live
 * check says `demote`. Two rules decide it:
 *   - a computed-`active` rule the live units demote becomes `demoted` (the incumbent is restored);
 *   - a rule the store already held `demoted` STAYS `demoted` unless the study evidence changed — a
 *     demotion is not undone by the same evidence ("do not flap back"), only a NEW study
 *     (`evidenceChanged`) may re-compute it.
 * PURE.
 *
 * @param {{computedState:string, priorState?:string|null, evidenceChanged?:boolean, demote?:boolean}} input
 * @returns {string} the state to write
 */
function demotionStateOf({ computedState, priorState = null, evidenceChanged = false, demote = false } = {}) {
  const computed = _text(computedState) || computedState;
  if (_text(computedState) === 'active' && demote) return 'demoted';
  if (_text(priorState) === 'demoted' && !evidenceChanged) return 'demoted';
  return computed;
}

/** The two references name the same candidate (model + route — `computeRule`'s own identity). */
function _sameRef(a, b) {
  if (!a || !b) return false;
  return _text(a.model) === _text(b.model) && (_text(a.route) || '') === (_text(b.route) || '');
}

/**
 * The incumbent's measured mean cost, read off the COMPUTED rule's own candidate (`candidateMetrics`
 * sets `usd` to the mean over that candidate's rows — `packages/shared/routing-rule-compute.js:294`). Null when
 * the rule carries no such candidate or no finite mean, so ROI simply gets no verdict (never a guess).
 * PURE.
 * @param {object} rule a `computeRule` result
 * @returns {number|null}
 */
function incumbentMeanCostOf(rule) {
  const incumbent = rule && rule.incumbent ? rule.incumbent : null;
  const candidates = Array.isArray(rule && rule.candidates) ? rule.candidates : [];
  const found = candidates.find((cand) => _sameRef(cand, incumbent));
  const usd = found ? Number(found.usd) : NaN;
  return Number.isFinite(usd) ? usd : null;
}

/** True when the two study-id lists name the same set (order-insensitive). */
function sameEvidence(a, b) {
  const left = Array.isArray(a) ? a.map(String) : [];
  const right = Array.isArray(b) ? b.map(String) : [];
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((id) => set.has(id));
}

module.exports = {
  DEMOTE_WINDOW,
  DEMOTE_BAD_IN_WINDOW,
  WORKER_REDONE,
  QUALITY_UNAVAILABLE_REVIEWER,
  ROI_UNAVAILABLE_NO_LIVE_UNITS,
  DEMOTION_APPLIED,
  DEMOTION_NONE,
  workerTaskClassOf,
  liveWindow,
  workerQualityDemotion,
  roiDemotion,
  demotionReading,
  demotionStateOf,
  incumbentMeanCostOf,
  sameEvidence,
};
