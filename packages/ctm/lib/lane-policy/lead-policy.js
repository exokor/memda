'use strict';

// The lane's CELL — `work_type/nature/risk` — and the two DERIVED facts a declarer states a lane with:
// its nature (recipe or judgement) from two declared fields, and its risk from paths and class.
//
// PURE. No I/O, no clock, no environment, no database, no model call: the caller hands in the already
// resolved facts and this module only classifies. Nature is NOT computed from prose text and NOT
// scored — the declarer answers surface yes/no facts, never a hardness judgement.
//
// ONE VOCABULARY. A cell is exactly `<work_type>/<nature>/<risk>`; nothing here invents a second
// category name. `lane_class` and `work_shape` stay inputs that resolve `work_type` elsewhere
// (lib/lane-review/review-level.js#resolveWorkType), not categories of their own.
//
// RISK AGREES WITH THE LEVEL. `riskOf` derives its answer by CALLING the landed `reviewLevelFor`, so the
// risk recorded at create and the review level chosen at create can never disagree: a level `L3` is
// `protected`, and the tooling/owner-facing branches are the ones that function already applied.
//
// NAMING. This file names no model, vendor or product — not even in a comment. The census test
// (tests/lane-policy-role-pair.test.js) scans every `.js` under lib/lane-policy/ for one.

const { WORK_TYPES, WRITES_NOTHING_PROTECTED, reviewLevelFor } = require('../lane-review/review-level');

/** The two lead roles a policy rule may speak of — never a model id. */
const LEAD_ROLES = Object.freeze(['strong', 'economy']);

/** A lane's nature. `none` writes no code, `recipe` follows a named pattern, `judgement` invents one. */
const NATURES = Object.freeze(['none', 'recipe', 'judgement']);

/** The closed set a declarer picks from. Non-empty ⇒ the lane is judgement work. */
const JUDGEMENT_KINDS = Object.freeze([
  'matcher', 'ordering', 'contract', 'timing', 'external_contract', 'design_choice', 'per_site_behaviour',
]);

/** Risk, from paths and class, in the precedence `reviewLevelFor` already applies. */
const RISKS = Object.freeze(['ordinary', 'owner_facing', 'gate_tooling', 'protected']);

/** The calibration state of a (pair, cell). */
const CELL_STATES = Object.freeze(['fixed', 'default', 'probation', 'calibrated', 'demoted']);

/** At most this many economy-led lanes in flight per (pair, cell) while a cell is on probation. */
const PROBATION_CONCURRENT_MAX = 2;
/** The smallest clean n whose exact Clopper–Pearson upper bound clears the default break-even. */
const PROMOTE_MIN_N = 10;
/** Promotion also needs this mean review rounds or fewer. */
const PROMOTE_MAX_MEAN_ROUNDS = 2;
/** Demotion looks at this many of the cell's last settled lanes. */
const DEMOTE_WINDOW = 5;
/** This many bad outcomes inside the window demotes the cell. */
const DEMOTE_BAD_IN_WINDOW = 2;
/** The break-even the promotion bar is measured against until each cost mean has PROBATION-scale data. */
const BREAKEVEN_DEFAULT = 0.20;
/** A pair's own break-even replaces the default only once each cost mean rests on this many lanes. */
const BREAKEVEN_MIN_LANES = 3;

/** The no-code rows: these write nothing tracked or protected, so their nature is fixed `none`. */
const NO_CODE_TYPES = Object.freeze(['facts', 'design_doc', 'docs', 'ops']);

/** A declared judgement-kinds list with at least one real value. '' and 'none' are NOT kinds. */
function declaredKinds(values) {
  if (!Array.isArray(values)) return [];
  return values.filter((kind) => typeof kind === 'string' && kind.length > 0);
}

/**
 * This lane's nature from the two declared fields, in the stated ORDER.
 *
 *   1. facts | design_doc | docs | ops            → none / no_code
 *   2. transform whose command replays           → none / transform_replayable
 *      (a transform WITHOUT a replayable command FALLS THROUGH to the rules below)
 *   3. a non-empty judgement_kinds               → judgement / judgement_declared
 *   4. a resolving recipe_ref                    → recipe / recipe_ref
 *   5. otherwise                                 → judgement / nature_undeclared
 *
 * Rule 5 is the safe side: an undeclared nature is RECORDED as judgement and is never refused
 * (refusing an undeclared lane is a possible later rule), so a missing declaration costs money, never quality.
 *
 * @param {{workType?:string, judgementKinds?:string[], recipeRef?:string|null,
 *   recipeRefResolves?:boolean, transformReplayable?:boolean}} [input]
 * @returns {{nature:'none'|'recipe'|'judgement', reason:string}}
 */
function natureOf({ workType, judgementKinds = [], recipeRef = null, recipeRefResolves = false, transformReplayable = false } = {}) {
  const type = typeof workType === 'string' ? workType.trim() : '';
  if (NO_CODE_TYPES.includes(type)) return { nature: 'none', reason: 'no_code' };
  if (type === 'transform' && transformReplayable === true) return { nature: 'none', reason: 'transform_replayable' };
  if (declaredKinds(judgementKinds).length) return { nature: 'judgement', reason: 'judgement_declared' };
  if (recipeRef && recipeRefResolves === true) return { nature: 'recipe', reason: 'recipe_ref' };
  return { nature: 'judgement', reason: 'nature_undeclared' };
}

/**
 * This lane's risk, derived exactly as `reviewLevelFor` derives the level — the two can never
 * disagree, because this asks that function first.
 *
 *   level L3 (a protected-glob hit, or lane_class 'risky') → protected (hit = the glob, else risky_class)
 *   a tooling hit on a WRITING type, or work_type tooling  → gate_tooling
 *   work_type owner_text, or lane_class 'owner_facing'      → owner_facing
 *   otherwise                                              → ordinary
 *
 * @param {{workType?:string, laneClass?:string, scopePaths?:string[], protectedGlobs?:string[],
 *   toolingGlobs?:string[]}} [input]
 * @returns {{risk:'ordinary'|'owner_facing'|'gate_tooling'|'protected', hit:string|null}}
 * @throws {TypeError} when `workType` is missing or unknown (the level function's own refusal — a cell
 *   is never minted for a work type the vocabulary does not hold)
 */
function riskOf({ workType, laneClass, scopePaths, protectedGlobs, toolingGlobs } = {}) {
  const level = reviewLevelFor({ workType, laneClass, scopePaths, protectedGlobs, toolingGlobs });
  if (level.level === 'L3') return { risk: 'protected', hit: level.protectedHit || 'risky_class' };
  const writes = !WRITES_NOTHING_PROTECTED.has(workType);
  if ((level.toolingHit && writes) || workType === 'tooling') {
    return { risk: 'gate_tooling', hit: level.toolingHit || 'tooling_class' };
  }
  if (workType === 'owner_text' || laneClass === 'owner_facing') {
    return { risk: 'owner_facing', hit: workType === 'owner_text' ? 'owner_text' : 'owner_facing_class' };
  }
  return { risk: 'ordinary', hit: null };
}

/**
 * The ONE name a cell has — `<work_type>/<nature>/<risk>`, e.g. `bugfix/judgement/ordinary`.
 * @param {{workType:string, nature:string, risk:string}} input
 * @returns {string}
 * @throws {TypeError} on a value outside WORK_TYPES / NATURES / RISKS — a cell is never minted from a
 *   value the vocabulary does not hold
 */
function cellOf({ workType, nature, risk } = {}) {
  if (!WORK_TYPES.includes(workType)) {
    throw new TypeError(`lead-policy: cellOf got an unknown work_type: ${JSON.stringify(workType)}`);
  }
  if (!NATURES.includes(nature)) {
    throw new TypeError(`lead-policy: cellOf got an unknown nature: ${JSON.stringify(nature)}`);
  }
  if (!RISKS.includes(risk)) {
    throw new TypeError(`lead-policy: cellOf got an unknown risk: ${JSON.stringify(risk)}`);
  }
  return `${workType}/${nature}/${risk}`;
}

// --- The exact Clopper–Pearson bounds --------------------------------------------------

/**
 * `ln Γ(z)` by the Lanczos approximation (g = 7, n = 9), accurate to ~1e-15 — the only
 * special function the exact bounds need, so no dependency is added. Reflection covers `z < 0.5`.
 * @param {number} z
 * @returns {number}
 */
const LANCZOS_G = Object.freeze([
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
]);

function logGamma(z) {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const x = z - 1;
  let agg = LANCZOS_G[0];
  const t = x + 7.5;
  for (let i = 1; i < LANCZOS_G.length; i += 1) agg += LANCZOS_G[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(agg);
}

/** `ln C(n, k)` — the binomial coefficient in log space, so a large `n` cannot overflow. */
function logChoose(n, k) {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/** `P(X ≤ k)` for `X ~ Binomial(n, p)`, summed in log space. Monotone DECREASING in `p`. */
function binomCdf(k, n, p) {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  let sum = 0;
  for (let i = 0; i <= k; i += 1) sum += Math.exp(logChoose(n, i) + i * logP + (n - i) * logQ);
  return sum > 1 ? 1 : (sum < 0 ? 0 : sum);
}

/** The `p ∈ [0, 1]` where the monotone `binomCdf(k, n, p)` equals `target`, by bisection. */
function solveCdf(target, k, n) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    if (binomCdf(k, n, mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * The exact Clopper–Pearson 95% interval for `k` successes in `n` trials, by bisection on the
 * binomial CDF (no dependency). Pins: `(0,10).upper = 0.3085`, `(0,9).upper = 0.3363`,
 * `(12,14) = [0.5719, 0.9822]`, `(4,20) = [0.0573, 0.4366]`; `k = 0 ⇒ lower 0`, `k = n ⇒ upper 1`,
 * `n = 0 ⇒ {lower: 0, upper: 1}`.
 * @param {number} k successes (clamped to `[0, n]`)
 * @param {number} n trials
 * @param {number} [alpha] the two-sided tail (default 0.05)
 * @returns {{lower:number, upper:number}}
 */
function clopperPearson(k, n, alpha = 0.05) {
  const trials = Math.max(0, Math.trunc(Number(n) || 0));
  const successes = Math.max(0, Math.min(trials, Math.trunc(Number(k) || 0)));
  if (trials === 0) return { lower: 0, upper: 1 };
  const tail = Number.isFinite(Number(alpha)) && Number(alpha) > 0 && Number(alpha) < 1 ? Number(alpha) : 0.05;
  if (successes === 0) return { lower: 0, upper: solveCdf(tail / 2, 0, trials) };
  if (successes === trials) return { lower: solveCdf(1 - tail / 2, trials - 1, trials), upper: 1 };
  return {
    lower: solveCdf(1 - tail / 2, successes - 1, trials),
    upper: solveCdf(tail / 2, successes, trials),
  };
}

// --- The create-time lead decision -----------------------------------------------------

/** The closed set of WHY tokens a policy decision records. */
const POLICY_BASES = Object.freeze([
  'fixed', 'default', 'probation', 'calibrated', 'demoted', 'stated', 'single_model', 'probation_cap',
]);

/** A trimmed non-empty string, or ''. */
function policyText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A plain object, or null. */
function policyObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** A finite number, or the fallback (never NaN — a rule's counts are data, not a promise). */
function numberOr(value, fallback) {
  return Number.isFinite(Number(value)) ? Number(value) : fallback;
}

/**
 * The exact `routing/cell/<pair_key>/<cell>` grammar over ONE key string — `'cell'` for the exact
 * form, `'parent'` for the work_type-wildcard form, `null` otherwise. The pair segment must equal
 * `pairKey` and the nature/risk segments must equal the cell's, so a rule for ANOTHER pair or cell never
 * matches.
 * @returns {'cell'|'parent'|null}
 */
function cellKeyLevel(key, pairKey, cell) {
  const prefix = `routing/cell/${pairKey}/`;
  if (!key.startsWith(prefix)) return null;
  const parts = key.slice(prefix.length).split('/');
  const wanted = String(cell).split('/');
  if (parts.length !== 3 || wanted.length !== 3) return null;
  if (parts[1] !== wanted[1] || parts[2] !== wanted[2]) return null;
  if (parts[0] === wanted[0]) return 'cell';
  if (parts[0] === '*') return 'parent';
  return null;
}

/**
 * Does `rule` name the calibration rule for this (pairKey, cell)? The EXACT key
 * `routing/cell/<pairKey>/<cell>` matches as `'cell'`; the parent form, whose work_type segment is the
 * literal `'*'`, matches as `'parent'`. The pair segment must equal `pairKey`, so a rule for ANOTHER
 * pair never matches.
 *
 * Accepts a bare key STRING (the historical caller) or a rule OBJECT. A rule object is matched by its
 * `key` when it carries one (the code-derived identity Memda's recall projection projects). When it
 * carries NO key, its `job` — which Memda's projection also carries, as the CELL STRING itself — must
 * equal the cell, together with a `pair_key` field when the payload carries one. Anything else is
 * ignored (`null`).
 * @param {string|{key?:string, job?:string, pair_key?:string, pairKey?:string}} rule
 * @returns {'cell'|'parent'|null}
 */
function cellRuleLevel(rule, pairKey, cell) {
  const pair = policyText(pairKey);
  const wanted = policyText(cell);
  if (!pair || !wanted) return null;
  const source = rule && typeof rule === 'object' && !Array.isArray(rule) ? rule : { key: rule };
  const key = policyText(source.key);
  if (key) return cellKeyLevel(key, pair, wanted);
  // No key — the recall projection carries the CELL STRING on `job` instead.
  if (policyText(source.job) !== wanted) return null;
  const declaredPair = policyText(source.pair_key !== undefined ? source.pair_key : source.pairKey);
  if (declaredPair && declaredPair !== pair) return null;
  return 'cell';
}

/**
 * The CALIBRATION record for one (pairKey, cell), read from the rule list the recommender
 * already receives. A malformed rule (no `counts`, an unknown `verdict`) is IGNORED — treated as no
 * calibration, so the cell stays on probation. `null` when no active rule matches.
 * @returns {null|{state:string, lead:'strong'|'economy', n:number, bad:number,
 *   upper95:number|null, lower95:number|null, breakeven:number, level:'cell'|'parent'}}
 */
function cellCalibration(rules, pairKey, cell) {
  const pair = policyText(pairKey);
  const wanted = policyText(cell);
  if (!pair || !wanted) return null;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
    const status = policyText(rule.status);
    if (status && status !== 'active') continue;
    const level = cellRuleLevel(rule, pair, wanted);
    if (!level) continue;
    const state = policyText(rule.verdict);
    if (!CELL_STATES.includes(state)) continue; // An unknown verdict is not a calibration.
    if (!rule.counts || typeof rule.counts !== 'object' || Array.isArray(rule.counts)) continue; // No counts ⇒ probation.
    const counts = rule.counts;
    const prefer = policyText(rule.prefer);
    return {
      state,
      // `prefer` IS the lead role; a missing/unknown token is the safe `strong` (a role, never a model).
      lead: LEAD_ROLES.includes(prefer) ? prefer : 'strong',
      n: numberOr(counts.n, 0),
      bad: numberOr(counts.bad, 0),
      upper95: counts.upper95 === undefined || counts.upper95 === null ? null : numberOr(counts.upper95, null),
      lower95: counts.lower95 === undefined || counts.lower95 === null ? null : numberOr(counts.lower95, null),
      breakeven: numberOr(counts.breakeven, BREAKEVEN_DEFAULT),
      level,
    };
  }
  return null;
}

/**
 * Decide ONE lane's LEAD (and, for an economy lead, the review the caller
 * computed) from its CELL and the pair's calibration state. PURE — no I/O, no clock, no model or vendor
 * name in its logic or its comments; the caller hands in every fact.
 *
 * Decision order (roles, never models):
 *   1. a DEGENERATE pair (`single_model`) — the two roles are one model, so there is no economy path;
 *   2. a STATED owner rule (`stated`) — stated beats calibrated;
 *   3. a no-code cell (`none`) — economy, at the review the caller resolved (L0);
 *   4. a protected cell (`fixed`) — the strong role, whatever the calibration says;
 *   5. a judgement cell (`default`) — the strong role; calibration is NOT consulted;
 *   6. an (uncalibrated-by-nature) recipe cell — by the cell's calibration record:
 *        * `demoted` → strong (`demoted`); with `explore` → economy (`demoted`, reason `exploration`);
 *        * `calibrated` → its own recorded lead (`calibrated`);
 *        * no record / `probation` / `default` → economy (`probation`), unless
 *          `economyInFlightForCell ≥ PROBATION_CONCURRENT_MAX` → strong (`probation_cap`).
 *
 * `review` is `null` for a strong lead (a strong-led lane is not final-review gated); for an economy
 * lead it is the `review` the CALLER resolved — this function never re-derives a level.
 *
 * @param {{cell?:string, workType?:string, nature?:string, risk?:string,
 *   pair?:{pairKey?:string, degenerate?:boolean},
 *   calibration?:null|{state?:string, lead?:string, n?:number, bad?:number, upper95?:number|null,
 *     lower95?:number|null, breakeven?:number, level?:string},
 *   economyInFlightForCell?:number, explore?:boolean, stated?:null|{lead?:string, ruleId?:string},
 *   review?:string|null}} a
 * @returns {{lead:'strong'|'economy', review:'L0'|'L1'|'L2'|'L3'|null,
 *   basis:'fixed'|'default'|'probation'|'calibrated'|'demoted'|'stated'|'single_model'|'probation_cap',
 *   cell:string, pairKey:string,
 *   evidence:{n:number, bad:number, bound:number|null, breakeven:number, level:string},
 *   reasons:string[]}}
 */
function leadPolicyFor(a = {}) {
  const input = policyObject(a) || {};
  const cell = policyText(input.cell);
  const pair = policyObject(input.pair) || {};
  const pairKey = policyText(pair.pairKey);
  const calibration = policyObject(input.calibration);
  const level = calibration ? (policyText(calibration.level) || 'default') : 'default';
  const evidence = calibration
    ? {
      n: Number.isFinite(Number(calibration.n)) ? Number(calibration.n) : 0,
      bad: Number.isFinite(Number(calibration.bad)) ? Number(calibration.bad) : 0,
      bound: calibration.upper95 === undefined || calibration.upper95 === null ? null : Number(calibration.upper95),
      breakeven: Number.isFinite(Number(calibration.breakeven)) ? Number(calibration.breakeven) : BREAKEVEN_DEFAULT,
      level,
    }
    : { n: 0, bad: 0, bound: null, breakeven: BREAKEVEN_DEFAULT, level: 'default' };
  const callerReview = policyText(input.review) || null;
  const strong = (basis, reasons) => ({ lead: 'strong', review: null, basis, cell, pairKey, evidence, reasons });
  const economy = (basis, reasons) => ({ lead: 'economy', review: callerReview, basis, cell, pairKey, evidence, reasons });

  // 1. a degenerate pair (the two roles are one model) has no economy path.
  if (pair.degenerate === true) return strong('single_model', ['single_model']);

  // 2. a stated owner rule overrides the cell.
  const stated = policyObject(input.stated);
  if (stated) {
    const reasons = ['stated'];
    if (policyText(stated.ruleId)) reasons.push('stated_rule');
    return policyText(stated.lead) === 'economy' ? economy('stated', reasons) : strong('stated', reasons);
  }

  // 3. a no-code cell is fixed economy at the caller's review (L0).
  if (policyText(input.nature) === 'none') return economy('fixed', ['no_code']);

  // 4. a protected cell is fixed strong, whatever the calibration says.
  if (policyText(input.risk) === 'protected') return strong('fixed', ['protected']);

  // 5. a judgement cell is strong by default; calibration is never consulted.
  if (policyText(input.nature) === 'judgement') return strong('default', ['judgement']);

  // 6. a recipe cell, by its calibration record.
  const state = calibration ? policyText(calibration.state) : '';
  if (state === 'demoted') {
    if (input.explore === true) return economy('demoted', ['exploration']);
    return strong('demoted', ['demoted']);
  }
  if (state === 'calibrated') {
    return policyText(calibration.lead) === 'economy'
      ? economy('calibrated', ['calibrated'])
      : strong('calibrated', ['calibrated']);
  }
  // No record, or probation / default: economy under the concurrency cap, strong at it.
  const inFlight = Number.isFinite(Number(input.economyInFlightForCell)) ? Number(input.economyInFlightForCell) : 0;
  if (inFlight >= PROBATION_CONCURRENT_MAX) return strong('probation_cap', ['probation_cap']);
  return economy('probation', ['probation']);
}

module.exports = {
  LEAD_ROLES,
  NATURES,
  JUDGEMENT_KINDS,
  RISKS,
  CELL_STATES,
  POLICY_BASES,
  PROBATION_CONCURRENT_MAX,
  PROMOTE_MIN_N,
  PROMOTE_MAX_MEAN_ROUNDS,
  DEMOTE_WINDOW,
  DEMOTE_BAD_IN_WINDOW,
  BREAKEVEN_DEFAULT,
  BREAKEVEN_MIN_LANES,
  NO_CODE_TYPES,
  natureOf,
  riskOf,
  cellOf,
  clopperPearson,
  // The calibration RULE READERS — pure, keyed on the code-derived rule identity, moved here so
  // the recommender (lane-model-rules.js#selectLaneModel) can read a cell's calibration from the rule
  // list it already holds, without a create-site round trip.
  cellRuleLevel,
  cellCalibration,
  leadPolicyFor,
};
