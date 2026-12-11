'use strict';

// The ONE home of the lead-policy
// COST MATH and the CELL
// VERDICT. Both consumers require THIS file — Memda's daily routing fold (`packages/agent/memory/routing-rules.js`,
// which writes the cell rules and posts the moves) and CTM's read-only `bin/lead-policy.js roi` CLI — so
// the decision and the number a human reads off the CLI can never drift into two answers.
//
// PURE. No I/O, no clock, no database, no require of either project: this module speaks only the ledger
// row's own fields. It names no model, vendor or product — the two LEAD ROLES the
// vocabulary already owns are all it knows.
//
// THE COST MATH. For one (pair, cell)'s settled, costed ledger rows:
//   * `strong_baseline` — the mean total cost of the cell's strong-led lanes, MEASURED when ≥ 3 such
//     lanes exist, else the documented estimate $2.54 (an Opus-led lane, trial arm A, n = 17).
//   * `c_econ1` — the mean of the economy-led lanes that took exactly ONE review round and no takeover;
//     measured at ≥ 3, else the estimate $1.19.
//   * `c_takeover` — the mean of the economy-led lanes that ended in a T4/T7/T8 takeover; measured at
//     ≥ 3, else the estimate $5.29.
//   * `b = (strong_baseline − c_econ1) / (c_takeover − c_econ1)`, clamped to [0, 1]. When the denominator
//     is not positive the placeholder 0.20 governs (`b_source: 'placeholder'`) — the earlier fallback.
//     `b_source` is `measured` only when EVERY one of the three means rests on ≥ 3 lanes; otherwise the
//     number is estimate-derived and is labelled `estimate`.
//   * `savings_per_lane = strong_baseline − econ_mean` (null when the cell has no costed economy lane).
//
// THE CELL VERDICT. `cellVerdict(rows, current)` is the fold's promote/demote
// decision, moved here unchanged — the exact Clopper–Pearson bound, the 2-bad-in-the-last-5 tripwire,
// promotion at n ≥ 10 with 0 escapes and a mean ≤ 2 rounds — except that the break-even is the pair/cell's
// OWN `roiOf(...).b` rather than the 0.20 placeholder. It adds one bar: over the cell's LAST FIVE
// settled, costed economy-led lanes, an economy mean at or above `strong_baseline` DEMOTES the cell
// (reason `roi`) — cheap-first has stopped paying. Fewer than five costed lanes give no ROI verdict, and
// demotion wins over promotion. An owner-stated rule is still the fold's own concern: this module
// only answers, it never writes.

// The three documented estimates, used until a mean has ≥ 3 measured lanes.
const STRONG_BASELINE_ESTIMATE = 2.54; // an Opus-led lane, trial arm A (n = 17)
const ECON1_ESTIMATE = 1.19; // one-round economy lane under the fixed review
const TAKEOVER_ESTIMATE = 5.29; // an economy lane ending in a takeover
const BREAKEVEN_PLACEHOLDER = 0.20; // b0, used only when c_takeover ≤ c_econ1
const MIN_MEASURED_LANES = 3; // the mean is measured once this many lanes back it

// The two labels a ROLE can be. A row with neither is outside every mean.
const LEAD_ECONOMY = 'economy';
const LEAD_STRONG = 'strong';
// The takeover triggers that make a lane a BAD outcome for its first (economy) lead.
const TAKEOVER_TRIGGERS = Object.freeze(['T4', 'T7', 'T8']);
// Only `recipe` cells calibrate; `protected` is fixed strong.
const CELL_NATURE_RECIPE = 'recipe';
const CELL_RISK_PROTECTED = 'protected';
// The label that decides a lane, and the one drop cause the model did not cause.
const LABEL_NOT_DELIVERED = 'not_delivered';
const NON_MODEL_DROP_CAUSES = Object.freeze(['owner_cancelled']);
// The promotion/demotion bars (the CTM policy holds the same numbers; they must agree).
const PROMOTE_MIN_N = 10;
const PROMOTE_MAX_MEAN_ROUNDS = 2;
const DEMOTE_WINDOW = 5;
const DEMOTE_BAD_IN_WINDOW = 2;

// The CLOSED vocabularies the verdict and the EM message speak — imported by the CTM route so the wire
// validation can never spell a source or a reason this module does not produce.
/** Why a cell moved (or did not): the promote bar, the four demote bars, or nothing. */
const REASONS = Object.freeze(['promote', 'bad_in_window', 'bound', 'escape', 'roi']);
/** Where `strong_baseline` came from. */
const BASELINE_SOURCES = Object.freeze(['measured', 'estimate']);
/** Where `b` came from — plus the earlier placeholder. */
const B_SOURCES = Object.freeze(['measured', 'estimate', 'placeholder']);

const PAIR_KEY_RE = /^p_[0-9a-f]{12}$/;

/** A trimmed non-empty string, or null. */
function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A finite number, or null (an explicit null/undefined/'' column is NOT 0). */
function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** The mean of a numeric list, or null when it is empty. */
function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

const clamp01 = (value) => Math.min(1, Math.max(0, Number.isFinite(Number(value)) ? Number(value) : 0));
const round3 = (value) => Math.round(value * 1000) / 1000;
/** Dollars to 4 dp, so a float sum is stable and two reads are byte-identical (mirrors lane-cost.js). */
const roundUsd = (value) => Math.round(value * 1e4) / 1e4;

// --- The exact Clopper–Pearson bounds (mirrored in packages/ctm/lib/lane-policy/lead-policy.js;
//     the two must agree on the pins the tests name). Moved here from packages/agent/memory/routing-rules.js so the
//     fold and the CLI share ONE implementation. -------------------------------------------------------

/** The Lanczos g = 7, n = 9 coefficients — the only special function the exact bounds need. */
const LANCZOS_G = Object.freeze([
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
]);

/** `ln Γ(z)` by the Lanczos approximation (g = 7, n = 9), reflection covering `z < 0.5`. */
function _logGamma(z) {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - _logGamma(1 - z);
  const x = z - 1;
  let agg = LANCZOS_G[0];
  const t = x + 7.5;
  for (let i = 1; i < LANCZOS_G.length; i += 1) agg += LANCZOS_G[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(agg);
}

/** `ln C(n, k)` — the binomial coefficient in log space, so a large `n` cannot overflow. */
function _logChoose(n, k) {
  return _logGamma(n + 1) - _logGamma(k + 1) - _logGamma(n - k + 1);
}

/** `P(X ≤ k)` for `X ~ Binomial(n, p)`, summed in log space. Monotone DECREASING in `p`. */
function _binomCdf(k, n, p) {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  let sum = 0;
  for (let i = 0; i <= k; i += 1) sum += Math.exp(_logChoose(n, i) + i * logP + (n - i) * logQ);
  return sum > 1 ? 1 : (sum < 0 ? 0 : sum);
}

/** The `p ∈ [0, 1]` where the monotone `binomCdf(k, n, p)` equals `target`, by bisection. */
function _solveCdf(target, k, n) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    if (_binomCdf(k, n, mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * The exact Clopper–Pearson 95% interval for `k` successes in `n` trials, by bisection on the
 * binomial CDF (no dependency). Pins: `(0,10).upper = 0.3085`, `(0,9).upper = 0.3363`,
 * `(12,14) = [0.5719, 0.9822]`, `(4,20) = [0.0573, 0.4366]`; `n = 0 ⇒ {lower: 0, upper: 1}`.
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
  if (successes === 0) return { lower: 0, upper: _solveCdf(tail / 2, 0, trials) };
  if (successes === trials) return { lower: _solveCdf(1 - tail / 2, trials - 1, trials), upper: 1 };
  return {
    lower: _solveCdf(1 - tail / 2, successes - 1, trials),
    upper: _solveCdf(tail / 2, successes, trials),
  };
}

// --- the population and the bad predicate -------------------------------------------

/** This cell's nature/risk, or null when the cell is not a `<work_type>/<nature>/<risk>` triple. */
function cellShapeOf(cell) {
  const parts = typeof cell === 'string' ? cell.split('/') : [];
  if (parts.length !== 3 || parts.some((part) => !part)) return null;
  return { nature: parts[1], risk: parts[2] };
}

/** A bad outcome for the first lead — a takeover T4/T7/T8, or a model-attributed non-delivery. */
function isBadOutcome(row) {
  if (!row || typeof row !== 'object') return false;
  const trigger = text(row.takeover_trigger);
  if (trigger && TAKEOVER_TRIGGERS.includes(trigger)) return true;
  if (text(row.label) === LABEL_NOT_DELIVERED) {
    // The SAME attribution the fold makes — a drop the model did not cause is not bad.
    return !NON_MODEL_DROP_CAUSES.includes(text(row.drop_cause) || '');
  }
  return false;
}

/** A lane that ENDED in a T4/T7/T8 takeover (the C_takeover population). */
function isTakeoverRow(row) {
  const trigger = row && typeof row === 'object' ? text(row.takeover_trigger) : null;
  return Boolean(trigger && TAKEOVER_TRIGGERS.includes(trigger));
}

/**
 * One ledger row as this module reads it, or null when the row is outside the calibratable
 * population (settled, a valid pair_key + `<work_type>/<nature>/<risk>` cell, nature `recipe`; `protected`
 * and nature `none` cells are fixed). The lead role is carried but NOT required here — `roiOf` needs the
 * strong-led rows of the same cell for its baseline, while the counts require an economy first lead.
 *
 * @param {object} row a `program_lane_outcomes` row
 * @returns {{pairKey:string, cell:string, nature:string, risk:string, leadRole:?string, bad:boolean,
 *   takeover:boolean, escape:boolean, rounds:?number, cost:?number, endedAt:string}|null}
 */
function policyRow(row) {
  if (!row || typeof row !== 'object') return null;
  if (Number(row.settled) !== 1) return null;
  const pairKey = text(row.pair_key);
  const cell = text(row.cell);
  if (!pairKey || !cell) return null;
  if (!PAIR_KEY_RE.test(pairKey)) return null;
  const shape = cellShapeOf(cell);
  if (!shape || shape.nature !== CELL_NATURE_RECIPE || shape.risk === CELL_RISK_PROTECTED) return null;
  return {
    pairKey,
    cell,
    nature: shape.nature,
    risk: shape.risk,
    leadRole: text(row.lead_role),
    bad: isBadOutcome(row),
    takeover: isTakeoverRow(row),
    escape: Number(finiteOrNull(row.escapes_7d) || 0) > 0,
    rounds: finiteOrNull(row.review_rounds),
    // The ROI reads `cost_usd_total` specifically — never the strong/economy split columns.
    cost: finiteOrNull(row.cost_usd_total),
    endedAt: text(row.ended_at) || text(row.computed_at) || '',
  };
}

/** Rows in ENDED order (the demotion window is "the last 5"), oldest first. */
function endedOrder(facts) {
  return facts.slice().sort((a, b) => (a.endedAt < b.endedAt ? -1 : (a.endedAt > b.endedAt ? 1 : 0)));
}

/** A mean over the lane costs, MEASURED at ≥ MIN_MEASURED_LANES, else the documented estimate. */
function meanOrEstimate(costs, estimate) {
  if (costs.length >= MIN_MEASURED_LANES) return { value: roundUsd(mean(costs)), source: 'measured' };
  return { value: estimate, source: 'estimate' };
}

/**
 * The cost math for one (pair, cell)'s ledger rows. PURE. Every row is read through `policyRow`,
 * so only settled, costed, recipe, non-protected lanes count, and the three means fall back to their
 * documented estimates until each rests on `MIN_MEASURED_LANES` lanes.
 *
 * @param {object[]} rows the ledger rows for ONE (pair, cell)
 * @returns {object} `{n_econ, n_strong, econ_mean, strong_baseline, baseline_source, c_econ1,
 *   c_econ1_source, c_takeover, c_takeover_source, b, b_source, savings_per_lane, bad, bad_rate}`
 */
function roiOf(rows) {
  const facts = (Array.isArray(rows) ? rows : [])
    .map(policyRow)
    .filter((f) => f && f.cost !== null && (f.leadRole === LEAD_ECONOMY || f.leadRole === LEAD_STRONG));
  const econ = facts.filter((f) => f.leadRole === LEAD_ECONOMY);
  const strong = facts.filter((f) => f.leadRole === LEAD_STRONG);
  const econ1 = econ.filter((f) => !f.takeover && f.rounds === 1);
  const takeover = econ.filter((f) => f.takeover);

  const n_econ = econ.length;
  const n_strong = strong.length;
  const econ_mean = n_econ ? roundUsd(mean(econ.map((f) => f.cost))) : null;

  const baseline = meanOrEstimate(strong.map((f) => f.cost), STRONG_BASELINE_ESTIMATE);
  const clean = meanOrEstimate(econ1.map((f) => f.cost), ECON1_ESTIMATE);
  const escalated = meanOrEstimate(takeover.map((f) => f.cost), TAKEOVER_ESTIMATE);

  const denominator = escalated.value - clean.value;
  let b;
  let b_source;
  if (!(denominator > 0)) {
    // The estimates are degenerate (c_takeover ≤ c_econ1): the earlier placeholder governs.
    b = BREAKEVEN_PLACEHOLDER;
    b_source = 'placeholder';
  } else {
    b = clamp01((baseline.value - clean.value) / denominator);
    b_source = (baseline.source === 'measured' && clean.source === 'measured' && escalated.source === 'measured')
      ? 'measured'
      : 'estimate';
  }

  const bad = econ.filter((f) => f.bad).length;
  return {
    n_econ,
    n_strong,
    econ_mean,
    strong_baseline: baseline.value,
    baseline_source: baseline.source,
    c_econ1: clean.value,
    c_econ1_source: clean.source,
    c_takeover: escalated.value,
    c_takeover_source: escalated.source,
    b,
    b_source,
    savings_per_lane: n_econ ? roundUsd(baseline.value - econ_mean) : null,
    bad,
    bad_rate: n_econ ? bad / n_econ : null,
  };
}

// --- The ledger/receipt count columns, a READING AID only ------------------------------
//
// The lane outcome row gains ledger and receipt counts, and the ROI report shows them per cell.
// None of them changes the cell key, a lead pick, a review level, the cost math or the verdict — this is
// the ONE place the ROI report reads them, and nothing else in this module touches them.

/** The nine count columns `program_lane_outcomes` gained (v90), in order. */
const LEDGER_COUNT_COLUMNS = Object.freeze([
  'ledger_sources', 'ledger_invalid', 'doubts_total', 'doubts_open', 'doubts_real_gap',
  'reasoning_unlisted', 'note_test_conflicts', 'receipt_introduced', 'receipt_unmeasured',
]);

/**
 * The nine counts for one (pair, cell) group — a plain SUM over the group's rows, each column
 * NULL when NO row measured it (never a fabricated 0). PURE; a reading aid that changes no arithmetic.
 * @param {object[]} rows the group's `program_lane_outcomes` rows
 * @returns {object} the nine `LEDGER_COUNT_COLUMNS`, each a number or null
 */
function ledgerCountsOf(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const counts = {};
  for (const column of LEDGER_COUNT_COLUMNS) {
    const values = list.map((row) => finiteOrNull(row && row[column])).filter((value) => value !== null);
    counts[column] = values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  }
  return counts;
}

// --- The probe/refusal count columns, a READING AID only ----------------------
//
// The lane outcome row gains six probe and
// refusal counts and the ROI report shows them per cell. None of them changes the cell key, a lead
// pick, a review level, the cost math or the verdict — this is the ONE place the report reads them.
// They are NEVER a routing input.

/** The six count columns `program_lane_outcomes` gained (v90), in order. */
const PROBE_COUNT_COLUMNS = Object.freeze([
  'probe_calls', 'probe_receipts_cited', 'decisive_unchecked', 'unchecked_decisive_refusals',
  'rc_unchecked_only', 'evidence_downgraded',
]);

/**
 * The six probe/refusal counts for one (pair, cell) group — a plain SUM over the
 * group's rows, each column NULL when NO row measured it (never a fabricated 0). PURE; a reading aid
 * that changes no arithmetic.
 * @param {object[]} rows the group's `program_lane_outcomes` rows
 * @returns {object} the six `PROBE_COUNT_COLUMNS`, each a number or null
 */
function probeCountsOf(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const counts = {};
  for (const column of PROBE_COUNT_COLUMNS) {
    const values = list.map((row) => finiteOrNull(row && row[column])).filter((value) => value !== null);
    counts[column] = values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  }
  return counts;
}

/** The counts block a cell rule carries, over the ECONOMY-led population. */
function cellCounts(sorted, breakeven) {
  const n = sorted.length;
  const bad = sorted.filter((row) => row.bad).length;
  const escapes = sorted.filter((row) => row.escape).length;
  const meanRounds = mean(sorted.map((row) => row.rounds).filter((value) => value !== null));
  const bounds = clopperPearson(bad, n);
  return {
    n,
    bad,
    escapes,
    mean_rounds: meanRounds === null ? null : round3(meanRounds),
    upper95: bounds.upper,
    lower95: bounds.lower,
    breakeven,
  };
}

/** Normalise the `current` argument: a state string, or `{state, breakeven}` (the test seam). */
function normaliseCurrent(current) {
  if (current && typeof current === 'object') {
    return {
      state: text(current.state) || 'probation',
      breakeven: finiteOrNull(current.breakeven),
    };
  }
  return { state: text(current) || 'probation', breakeven: null };
}

/**
 * The state this (pair, cell)'s data supports, given the state it already
 * holds. Moved here UNCHANGED from the fold — the bad predicate, the exact CP bounds, the 2-in-5
 * tripwire, the n ≥ 10 / 0-escape / ≤ 2-round promotion — with two changes: the break-even is the
 * cell's own `roiOf(...).b` (an explicit `current.breakeven` still overrides it), and a cell whose last
 * five costed economy lanes average at or above `strong_baseline` DEMOTES on cost (reason `roi`).
 * Demotion wins over promotion; an inconclusive cell keeps the state it had.
 *
 * @param {object[]} rows the ledger rows for ONE (pair, cell) — economy AND strong led
 * @param {string|{state?:string, breakeven?:?number}} [current] the state the cell already holds
 * @returns {{state:string, reasons:string[], counts:object, roi:object}}
 */
function cellVerdict(rows, current) {
  const { state: from, breakeven: override } = normaliseCurrent(current);
  const facts = (Array.isArray(rows) ? rows : [])
    .map(policyRow)
    .filter((f) => f && f.leadRole === LEAD_ECONOMY);
  const sorted = endedOrder(facts);
  const roi = roiOf(rows);
  const breakeven = override === null ? roi.b : clamp01(override);
  const counts = cellCounts(sorted, breakeven);

  const reasons = [];
  const window = sorted.slice(-DEMOTE_WINDOW);
  if (window.filter((row) => row.bad).length >= DEMOTE_BAD_IN_WINDOW) reasons.push('bad_in_window');
  if (counts.lower95 > counts.breakeven) reasons.push('bound');
  if (counts.escapes >= 1) reasons.push('escape');
  // ROI: the cell's LAST FIVE settled, costed economy-led lanes; fewer than five ⇒ no ROI verdict.
  const costed = sorted.filter((row) => row.cost !== null);
  if (costed.length >= DEMOTE_WINDOW
    && mean(costed.slice(-DEMOTE_WINDOW).map((row) => row.cost)) >= roi.strong_baseline) {
    reasons.push('roi');
  }
  if (reasons.length) return { state: 'demoted', reasons, counts, roi };

  const promote = counts.n >= PROMOTE_MIN_N
    && counts.upper95 < counts.breakeven
    && counts.escapes === 0
    && (counts.mean_rounds === null || counts.mean_rounds <= PROMOTE_MAX_MEAN_ROUNDS);
  if (promote) return { state: 'calibrated', reasons: ['promote'], counts, roi };
  return { state: from, reasons: [], counts, roi };
}

module.exports = {
  // the estimates and the bars
  STRONG_BASELINE_ESTIMATE,
  ECON1_ESTIMATE,
  TAKEOVER_ESTIMATE,
  BREAKEVEN_PLACEHOLDER,
  MIN_MEASURED_LANES,
  PROMOTE_MIN_N,
  PROMOTE_MAX_MEAN_ROUNDS,
  DEMOTE_WINDOW,
  DEMOTE_BAD_IN_WINDOW,
  TAKEOVER_TRIGGERS,
  LEAD_ECONOMY,
  LEAD_STRONG,
  // the closed wire vocabularies
  REASONS,
  BASELINE_SOURCES,
  B_SOURCES,
  // the math
  clopperPearson,
  isBadOutcome,
  isTakeoverRow,
  policyRow,
  roiOf,
  cellVerdict,
  // the ledger/receipt counts (a reading aid; never part of the verdict)
  LEDGER_COUNT_COLUMNS,
  ledgerCountsOf,
  // the probe/refusal counts (a reading aid; never part of the verdict, never a routing input)
  PROBE_COUNT_COLUMNS,
  probeCountsOf,
};
