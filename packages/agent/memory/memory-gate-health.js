'use strict';

// The memory
// GATE health check — a way to track a memory-injection gate that silently declines every turn, so the
// symptom "it just says nothing needs to be injected" becomes visible.
//
// WHAT IT ANSWERS. Automatic memory injection has TWO per-turn gates: the planner's need decision
// (memory/memory-planner.js, closed outcomes `planned` / `declined` / `fallback_*` / `planner_unavailable`
// / `planner_off`) and the per-note verifier (memory/memory-verifier.js, empty
// reason `verifier_withheld`). A bug that makes EITHER gate decline every turn silently stops all
// injection: the box keeps running, the logs say nothing, and the only symptom is that remembered notes
// never appear. This module turns the CTM attempt telemetry (`agent-memory-attempt` rows) and the judged
// shadow rows into a small, closed set of ALARM signals so that failure is visible on a dashboard,
// instead of being indistinguishable from "nothing needed to be injected today."
//
// PURE, NO I/O. `assessGateHealth` reads only its arguments (the attempt records the CTM telemetry
// reader produces and the judged shadow verdicts the brain reader produces) and never touches a
// database, a file, a clock or the network. The caller windows the data; the thresholds are exported
// constants whose comments explain how each bar was set.
//
// Two more signals say
// the recalled notes have got WORSE, not just that the gate is broken — `useful_drop` (the PRIMARY
// useful rate fell) and `coverage_drop` (fewer needed=yes turns get a useful note). Both compare two
// non-overlapping windows of the newest judged traffic (gonogo passes the per-row session id + delivery
// time) with a SESSION-CLUSTERED bootstrap (`memory/cluster-bootstrap.js` `clusterBootstrap`, imported
// — never re-spelled here), firing only when the drop is real (upper 95% bound < 0) AND at least
// LIVE_MIN_EFFECT_PP points. The module stays pure: it imports only that pure function. The
// bootstrap lives in the RUNTIME (memory/) rather than the eval implementation it was written for
// (eval/memory-replay/stats.js), because eval/ is excluded from the public payload and this file
// ships in it; stats.js re-exports the same function for its eval callers.

const { clusterBootstrap } = require('./cluster-bootstrap');
//
// THE BASELINE these bars were set against is a normal, healthy window: most plan-carrying attempts
// resolve without a decline, unavailable/fallback outcomes stay a small minority, and the longest run
// of one identical outcome is short. A genuinely broken gate settles ~100%, so the bars below sit
// comfortably above a healthy window and well below the failure mode.

// ── the thresholds, in ONE place so the signal and its comment cannot drift ──────────────────────

// The sample floor: a window with fewer plan-carrying attempts than this is too small to judge. A
// normal week carries a few hundred of them, so a per-day run clears it.
const MIN_ATTEMPTS = 20;
// The human-turn floor for `all_declined_with_human_turns`: below this many owner/human turns a
// "everything declined" window is just a quiet stretch, not a broken gate.
const MIN_HUMAN = 10;
// The judged-shadow floor for `missed_need`: the verifier has only just gone live, so this is set to
// accumulate a real sample before it can alarm.
const MIN_SHADOW = 10;
// declined ÷ plan-carrying. A healthy window tops out well under half; the 80% bar leaves room above
// it, and a stuck-decline gate hits ~100%.
const DECLINE_SHARE_MAX = 0.8;
// planner_unavailable + fallback_* ÷ plan-carrying: errors masquerading as abstains. A healthy window
// keeps this small; the 50% bar sits well above it, and a provider-broken planner hits ~100%.
const UNAVAILABLE_MAX = 0.5;
// needed=yes-and-useful shadow rows on declined/withheld turns ÷ judged shadow rows. The intended target
// is a ≤ 20% miss (80% coverage); the alarm bar is the looser 50% until shadow traffic accumulates.
const MISSED_MAX = 0.5;

// ── The LIVE regression drop signals ────────────────────────────────────────────────

// The window sizes: the newest CLAIM_N = 100 judged notes vs the 100 notes
// delivered before them (the claim needs n >= 100), and the newest 30
// needed=yes turns vs the previous 30. Two of each is the sample floor before any window is judged.
const DROP_WINDOW_NOTES = 100;
const DROP_WINDOW_TURNS = 30;
const DROP_MIN_NOTES = 2 * DROP_WINDOW_NOTES;
const DROP_MIN_TURNS = 2 * DROP_WINDOW_TURNS;

// LIVE_MIN_EFFECT_PP — the `useful_drop` practical-effect floor, in percentage points. The bar is the
// upper tail of |Δ| between consecutive 100-note windows, re-measured weekly over the judged
// `memory_judgments` traffic (judge='model',
// arm='inject', the current rubric). CAVEAT: a fortnight holds few window pairs — re-measure weekly; if
// a later window holds fewer than 5 pairs, fall back to the analytic worst-case binomial 95th
// percentile of |Δ| for two INDEPENDENT 100-note windows under null p = 0.5
// (1.96 × sqrt(0.5·0.5·(1/100 + 1/100)) = 13.9 pp).
const LIVE_MIN_EFFECT_PP = 12.8;
// LIVE_MIN_EFFECT_COVERAGE_PP — the same floor for `coverage_drop` over 30-TURN windows. PROVISIONAL:
// a fortnight rarely holds enough needed=yes turns for the ≥ 5-pair floor, so no percentile is taken
// yet; this is the analytic worst-case binomial 95th percentile of |Δ| for two INDEPENDENT 30-turn
// windows under null p = 0.5 — 1.96 × sqrt(0.5·0.5·(1/30 + 1/30)) = 25.1 pp — the looser bar the
// smaller window forces. Replace with the measured percentile once ≥ 5 turn pairs exist.
const LIVE_MIN_EFFECT_COVERAGE_PP = 25.1;

// ── Is the coverage LABEL itself validated? ──────────────────────────────────────────────────
//
// memory-eval's blind-label check put the judge's two "needed"
// labels against a 3-labeller blind majority on a fresh sample and NEITHER agreed:
//   * the pooled per-turn `needed` label marked far more turns needed than the majority did (kappa 0.07);
//   * the note-free `need-first` label marked far fewer (kappa 0.26 overall, negative on held-out turns).
// The decision: until some needed label reaches COVERAGE_LABEL_MIN_KAPPA on a fresh blind sample,
// no coverage figure may drive an exit code or a pass/fail claim, and a fired `coverage_drop` is
// ADVISORY ONLY — it still reports its numbers, but never enters `signals` (so `ok` is unaffected).
const COVERAGE_LABEL_MIN_KAPPA = 0.6; // the validation bar for a needed label
const COVERAGE_LABEL_BEST_KAPPA = 0.26; // best observed kappa of either needed label (need-first, overall)
// false today — no needed label has cleared the bar. Overridable via `thresholds.coverageLabelValidated`
// so a test can drive both states (no env flag).
const COVERAGE_LABEL_VALIDATED = COVERAGE_LABEL_BEST_KAPPA >= COVERAGE_LABEL_MIN_KAPPA;

// ── A one-class judge label is an ALARM, not a reading ────────────────────────────────
//
// The note-free need label
// `needed_first` can answer `no` on every label row in a window and nothing alarms — a
// label collapsed to ONE class cannot estimate anything (the degenerate end of the judge-reliability
// concern ARES/chance-corrected agreement names). The floor is the same n the gonogo header already
// requires for a claim (CLAIM_N = 100) relaxed to a sample that accumulates in days, not weeks.
const LABEL_COLLAPSE_MIN_ROWS = 50;
// The three judge labels the collapse check watches, and where each rides: the two receipt-level NEED
// labels on the `labelRows` input (`{needed, needed_first}` per `note_id = ''` label row), the
// note-level RELEVANCE on the delivery-ordered `primaryNotes` rows.
const COLLAPSE_LABEL_FIELDS = Object.freeze(['needed', 'needed_first']);

// ── The delivery-rate floor alarm ──────────────────────────────────────────────────────
//
// The delivered/candidate TURN ratio is the one number that falls when the pipeline quietly stops
// delivering ("it just says nothing needs to be injected as always"). The rule is the
// one: the newest rolling 24 h rate below half the trailing 7-day median of DAILY rates, judged only
// once the 24 h window holds `DELIVERY_FLOOR_MIN_TURNS` candidate turns. A window with NONE is
// `no_traffic` — no traffic is never a clean pass. (Its pure rule + formatters follow the module.)
const DAY_MS = 24 * 60 * 60 * 1000;
const DELIVERY_FLOOR_MIN_TURNS = 100;
const DELIVERY_FLOOR_FRACTION = 0.5;
const DELIVERY_FLOOR_TRAILING_DAYS = 7;

const DEFAULT_THRESHOLDS = Object.freeze({
  minAttempts: MIN_ATTEMPTS,
  minHuman: MIN_HUMAN,
  minShadow: MIN_SHADOW,
  declineShareMax: DECLINE_SHARE_MAX,
  unavailableMax: UNAVAILABLE_MAX,
  missedMax: MISSED_MAX,
  liveMinEffectPp: LIVE_MIN_EFFECT_PP,
  liveMinEffectCoveragePp: LIVE_MIN_EFFECT_COVERAGE_PP,
  // Whether the coverage LABEL is validated — false today (see COVERAGE_LABEL_VALIDATED).
  coverageLabelValidated: COVERAGE_LABEL_VALIDATED,
  // The label-collapse floor — a label with at least this many non-null values that holds
  // exactly one class is degenerate and alarms (see LABEL_COLLAPSE_MIN_ROWS).
  labelCollapseMinRows: LABEL_COLLAPSE_MIN_ROWS,
  // The delivery-rate floor — the 24 h candidate-turn sample floor and the fraction of the
  // trailing daily median the 24 h rate must fall below (see DELIVERY_FLOOR_MIN_TURNS / _FRACTION).
  deliveryFloorMinTurns: DELIVERY_FLOOR_MIN_TURNS,
  deliveryFloorFraction: DELIVERY_FLOOR_FRACTION,
});

// The closed signal vocabulary. A reader that switches on `code` can never meet an unlisted value.
const SIGNAL_CODES = Object.freeze([
  'decline_share_high',
  'all_declined_with_human_turns',
  'single_outcome',
  'planner_unavailable_high',
  'missed_need',
  'useful_drop',
  'coverage_drop',
  'label_collapse',
  // The delivery-rate floor — a withhold-everything verifier collapses the delivered/candidate
  // ratio, and `no_traffic` when the 24 h window carried no candidate turn at all (never "healthy").
  'delivery_floor',
  'no_traffic',
]);

/** The median of a numeric array, or null for an empty one. */
function median(values) {
  const list = (Array.isArray(values) ? values : []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

/**
 * The delivery-rate floor. `deliveryTurns` are CANDIDATE-turn rows
 * `{delivered: 0|1, at_ms}` (one per turn that carried a candidate note — the report's own
 * `deliveryTurnRows`). Returns `{ summary, signal }`: `summary` is ALWAYS present (so the print shows the
 * 24 h rate and the trailing median), `signal` only when the rule fires — `delivery_floor` when the
 * newest 24 h rate is below `fraction` x the trailing-day median over >= `minTurns` candidate turns, or
 * `no_traffic` when the 24 h window holds none. Pure over its inputs.
 */
function deliveryFloorSignal(deliveryTurns, { now = Date.now(), minTurns = DELIVERY_FLOOR_MIN_TURNS, fraction = DELIVERY_FLOOR_FRACTION } = {}) {
  const rows = (Array.isArray(deliveryTurns) ? deliveryTurns : []).filter((row) => row && Number.isFinite(Number(row.at_ms)));
  const since = now - DAY_MS;
  const window24 = rows.filter((row) => Number(row.at_ms) > since);
  const n24 = window24.length;
  const delivered24 = window24.filter((row) => row.delivered === 1).length;
  const rate24 = n24 ? delivered24 / n24 : null;
  // The trailing days BEFORE the 24 h window: one rate per UTC day that carried any candidate turn.
  const priorByDay = new Map();
  for (const row of rows) {
    const at = Number(row.at_ms);
    if (at > since || at <= since - DELIVERY_FLOOR_TRAILING_DAYS * DAY_MS) continue;
    const day = new Date(at).toISOString().slice(0, 10);
    const cell = priorByDay.get(day) || { candidates: 0, delivered: 0 };
    cell.candidates += 1;
    if (row.delivered === 1) cell.delivered += 1;
    priorByDay.set(day, cell);
  }
  const trailingMedian = median([...priorByDay.values()].map((cell) => cell.delivered / cell.candidates));
  const summary = { n24, delivered24, rate24: pp(rate24), trailing_median: pp(trailingMedian), days: priorByDay.size, floor: null };
  if (n24 === 0) {
    return { summary, signal: { code: 'no_traffic', detail: 'no candidate turns in the last 24 h (no traffic is not a clean pass)' } };
  }
  if (n24 < minTurns || trailingMedian == null) return { summary, signal: null };
  const floor = fraction * trailingMedian;
  summary.floor = pp(floor);
  if (rate24 < floor) {
    return {
      summary,
      signal: {
        code: 'delivery_floor',
        detail: `delivery ${delivered24}/${n24} = ${pp(rate24)}% < ${fraction} x trailing median ${pp(trailingMedian)}% `
          + `(= ${pp(floor)}%) over ${n24} candidate turns`,
      },
    };
  }
  return { summary, signal: null };
}

// The judge's own useful vocabulary (memory/memory-judge.js RELEVANCE_LABELS): a withheld note the
// judge called relevant or partial is one the gate should NOT have thrown away.
const USEFUL_LABELS = new Set(['relevant', 'partial']);

/** Percent with 1 dp, for a signal's human-readable detail line. */
function pct(x) {
  return Math.round(x * 1000) / 10;
}

/** A plan-carrying attempt: the planner settled (any closed outcome), not a turn it never saw. */
function isPlanCarrying(attempt) {
  return Boolean(attempt) && typeof attempt.plan_outcome === 'string' && attempt.plan_outcome.length > 0;
}

/** A declined/withheld attempt: the planner declined, OR the verifier withheld everything. */
function isDeclinedOrWithheld(attempt) {
  if (!attempt) return false;
  return attempt.plan_outcome === 'declined' || attempt.reason === 'verifier_withheld';
}

/** An unavailable attempt: the planner errored to its lexical path (an error wearing an abstain). */
function isUnavailable(attempt) {
  if (!attempt) return false;
  const outcome = typeof attempt.plan_outcome === 'string' ? attempt.plan_outcome : '';
  return outcome === 'planner_unavailable' || outcome.startsWith('fallback_');
}

/** A turn that passed CTM's own turn gate (a human/owner-typed turn), not a harness/machine turn. */
function isHumanTurn(attempt) {
  if (!attempt) return false;
  return !(attempt.status === 'skipped' && attempt.reason === 'machine_turn');
}

/** A judged shadow verdict: it carries a relevance the judge's closed vocabulary admits. */
function isJudgedVerdict(verdict) {
  if (!verdict) return false;
  return typeof verdict.relevance === 'string' && (USEFUL_LABELS.has(verdict.relevance)
    || verdict.relevance === 'irrelevant' || verdict.relevance === 'stale_or_wrong');
}

/** A verdict is USEFUL when the judge called the withheld note relevant or partial (or said so directly). */
function isUsefulVerdict(verdict) {
  if (!verdict) return false;
  return verdict.useful === true || USEFUL_LABELS.has(verdict.relevance);
}

/** The mean of a 0/1 `field` over a row sample, as a FRACTION — the metric `clusterBootstrap` bootstraps. */
function rateMetric(field) {
  return (rows) => {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return null;
    let hit = 0;
    for (const row of list) if (row && row[field] === 1) hit += 1;
    return hit / list.length;
  };
}

/** 0/1 for one note row: the judge called the note relevant or partial (the PRIMARY useful flag). */
const noteRate = rateMetric('useful');
/** 0/1 for one needed=yes turn row: at least one useful injected note (the COVERAGE flag). */
const turnRate = rateMetric('covered');

/** Percent with 1 dp from a FRACTION (or null). */
function pp(fraction) {
  return fraction == null || !Number.isFinite(fraction) ? null : Math.round(fraction * 1000) / 10;
}

/**
 * Compare the newest `windowSize` rows against the `windowSize` before them, ordered by delivery time
 * (`at_ms`), with a SESSION-CLUSTERED percentile bootstrap (`clusterBootstrap`). Returns
 * `{ summary, signal }`:
 *  * `summary` is always present — `{n, window, enough, delta_pp, ci95, fired}` — so the caller can
 *    print "not enough data (n=…)" instead of passing silently.
 *  * `signal` is non-null only when the drop is real: `ci95[1] < 0` (the upper 95% bound is below zero)
 *    AND `delta_pp <= -minEffectPp` (the practical-effect floor).
 * Pure over its inputs.
 */
function dropWindow(rows, { code, windowSize, minEffectPp, metric }) {
  const ordered = (Array.isArray(rows) ? [...rows] : []).sort((a, b) => Number(a.at_ms) - Number(b.at_ms));
  const n = ordered.length;
  const summary = { n, window: windowSize, enough: false, delta_pp: null, ci95: null, fired: false };
  if (n < 2 * windowSize) return { summary, signal: null };
  const newest = ordered.slice(n - windowSize);
  const previous = ordered.slice(n - 2 * windowSize, n - windowSize);
  const boot = clusterBootstrap(newest, previous, metric, { cluster: 'session_id' });
  summary.enough = boot.hi != null;
  summary.delta_pp = pp(boot.delta);
  summary.ci95 = boot.lo == null ? null : [pp(boot.lo), pp(boot.hi)];
  if (!summary.enough || summary.delta_pp == null) return { summary, signal: null };
  if (boot.hi < 0 && summary.delta_pp <= -minEffectPp) {
    summary.fired = true;
    return {
      summary,
      signal: {
        code,
        detail: `${code === 'coverage_drop' ? 'coverage' : 'primary useful'} ${summary.delta_pp} pp over the newest `
          + `${windowSize} vs the previous ${windowSize} (ci95 [${summary.ci95[0]}, ${summary.ci95[1]}] < 0, `
          + `<= -${minEffectPp} pp)`,
      },
    };
  }
  return { summary, signal: null };
}

/**
 * The class-collapse check for ONE judge label. `values` are the label's raw values across
 * the window; null/undefined/'' read as "not judged" and are ignored. A label with at least `minRows`
 * non-null values that hold exactly ONE distinct class is degenerate — a one-class label measures
 * nothing — and returns its signal `{code, detail, label, rows, class}`; otherwise null.
 *
 * Pure over its inputs, so the caller windows the rows and the check stays in one place.
 */
function labelCollapseSignal(label, values, minRows) {
  const nonNull = (Array.isArray(values) ? values : [])
    .filter((value) => value !== null && value !== undefined && value !== '')
    .map((value) => String(value));
  if (nonNull.length < minRows) return null;
  const classes = [...new Set(nonNull)];
  if (classes.length !== 1) return null;
  return {
    code: 'label_collapse',
    detail: `${label} label holds ONE class '${classes[0]}' over ${nonNull.length} rows (>= ${minRows})`,
    label,
    rows: nonNull.length,
    class: classes[0],
  };
}

/**
 * The report's stale-label line, or `[]` when the window holds enough label rows (or no
 * label check was computed). A window with fewer than `min` label rows cannot estimate any label, so
 * the collapse alarm is not raised and the report SAYS so — never a silent pass (stale mode).
 */
function fmtLabelCheck(labelCheck) {
  if (!labelCheck) return [];
  const rows = Number(labelCheck.rows);
  const min = Number(labelCheck.min);
  if (!Number.isFinite(rows) || !Number.isFinite(min) || rows >= min) return [];
  return [`  label check: ${rows} < ${min}`];
}

/** The report's exit code from its gate-health block — 3 on any fired signal, else 0. */
function gateHealthExitCode(gateHealth) {
  return gateHealth && !gateHealth.ok ? 3 : 0;
}

/**
 * Assess the memory gate's health over a window of attempt records and judged shadow verdicts.
 *
 * Adds two optional, delivery-ordered row sets for the LIVE regression signals:
 *  * `primaryNotes` — `{useful: 0|1, session_id: string, at_ms: number}` per judged PRIMARY note
 *    (rubric-current, arm='inject'), newest last.
 *  * `coverageTurns` — `{covered: 0|1, session_id: string, at_ms: number}` per needed=yes turn.
 * When either is supplied the return also carries `drop_windows` (its sample size and result), so a
 * window too small to judge is REPORTED as "not enough data (n=…)", never a silent pass. The return
 * ALWAYS carries `advisories`: while the coverage LABEL is unvalidated a fired `coverage_drop`
 * lands there instead of in `signals`, so `ok` — and any exit code — is unaffected.
 *
 * @param {{attempts?: Array<{status?:string, plan_outcome?:string|null, reason?:string|null}>,
 *          shadowVerdicts?: Array<{needed?:string|null, relevance?:string|null, useful?:boolean}>,
 *          primaryNotes?: Array<{useful:0|1, relevance?:string|null, session_id:string, at_ms:number}>,
 *          coverageTurns?: Array<{covered:0|1, session_id:string, at_ms:number}>,
 *          labelRows?: Array<{needed?:string|null, needed_first?:string|null}>,
 *          thresholds?: object}} input
 * @returns {{ok: boolean, signals: Array<{code: string, detail: string, label?: string, rows?: number, class?: string}>,
 *   advisories: Array<{code: string, detail: string}>, label_check?: object, drop_windows?: object}}
 *   `ok` is true iff no signal fired (advisories never clear it)
 */
function assessGateHealth({ attempts, shadowVerdicts, primaryNotes, coverageTurns, labelRows, deliveryTurns, now = Date.now(), thresholds } = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...(thresholds || {}) };
  const list = Array.isArray(attempts) ? attempts : [];
  const planCarrying = list.filter(isPlanCarrying);
  const declined = planCarrying.filter(isDeclinedOrWithheld);
  const unavailable = planCarrying.filter(isUnavailable);
  const human = list.filter(isHumanTurn);
  const humanDeclined = human.filter(isDeclinedOrWithheld);
  const signals = [];
  // Advisories are REPORTED but never set `ok`, so no exit code follows them. Always present.
  const advisories = [];

  // decline_share_high: the planner + verifier decline share over plan-carrying turns.
  if (planCarrying.length >= t.minAttempts) {
    const share = declined.length / planCarrying.length;
    if (share > t.declineShareMax) {
      signals.push({
        code: 'decline_share_high',
        detail: `declined/withheld ${declined.length}/${planCarrying.length} = ${pct(share)}%`
          + ` > ${pct(t.declineShareMax)}% over ${planCarrying.length} plan-carrying attempts`,
      });
    }
  }

  // all_declined_with_human_turns: EVERY human turn declined/withheld — the "it always says nothing" bug.
  if (human.length >= t.minHuman && humanDeclined.length === human.length) {
    signals.push({
      code: 'all_declined_with_human_turns',
      detail: `all ${human.length} human turn(s) declined/withheld (>= ${t.minHuman})`,
    });
  }

  // single_outcome: every plan-carrying attempt settled the SAME non-`planned` outcome (a gate stuck
  // on decline, a timeout or an error). All-`planned` is excluded: the measured baseline already holds
  // a healthy run of 28 consecutive `planned`, so it is the planner's normal state, not
  // the always-decline failure the owner named.
  if (planCarrying.length >= t.minAttempts) {
    const values = new Set(planCarrying.map((a) => String(a.plan_outcome)));
    if (values.size === 1 && !values.has('planned')) {
      signals.push({
        code: 'single_outcome',
        detail: `all ${planCarrying.length} plan-carrying attempts settled ${[...values][0]}`,
      });
    }
  }

  // planner_unavailable_high: errors masquerading as abstains.
  if (planCarrying.length >= t.minAttempts) {
    const share = unavailable.length / planCarrying.length;
    if (share > t.unavailableMax) {
      signals.push({
        code: 'planner_unavailable_high',
        detail: `planner_unavailable+fallback_* ${unavailable.length}/${planCarrying.length} = ${pct(share)}%`
          + ` > ${pct(t.unavailableMax)}%`,
      });
    }
  }

  // missed_need: the gate withheld notes the judge then said the turn NEEDED and found useful.
  const judged = (Array.isArray(shadowVerdicts) ? shadowVerdicts : []).filter(isJudgedVerdict);
  if (judged.length >= t.minShadow) {
    const missed = judged.filter((v) => v.needed === 'yes' && isUsefulVerdict(v));
    const share = missed.length / judged.length;
    if (share > t.missedMax) {
      signals.push({
        code: 'missed_need',
        detail: `needed=yes withheld-useful ${missed.length}/${judged.length} = ${pct(share)}%`
          + ` > ${pct(t.missedMax)}% over ${judged.length} judged shadow rows`,
      });
    }
  }

  // label_collapse: a judge label with at least `labelCollapseMinRows` non-null values in
  // the window that holds exactly ONE class cannot estimate anything. The two receipt-level need labels
  // ride on `labelRows` (`{needed, needed_first}` per `note_id = ''` row); the note-level `relevance`
  // rides on the delivery-ordered `primaryNotes` rows. A missing `labelRows` raises nothing, so today's
  // callers are unchanged; the stale case (`rows < min`) is reported through `label_check` (see
  // `fmtLabelCheck`) rather than silently passing.
  let labelCheck = null;
  if (Array.isArray(labelRows)) {
    labelCheck = { rows: labelRows.length, min: t.labelCollapseMinRows };
    for (const label of COLLAPSE_LABEL_FIELDS) {
      const signal = labelCollapseSignal(label, labelRows.map((row) => row && row[label]), t.labelCollapseMinRows);
      if (signal) signals.push(signal);
    }
  }
  // `relevance` is judged per NOTE, and `primaryNotes` is already the delivery-ordered note row set the
  // drop windows read — the same rows, so the collapse check adds no new reader.
  if (Array.isArray(primaryNotes)) {
    const signal = labelCollapseSignal('relevance', primaryNotes.map((row) => row && row.relevance), t.labelCollapseMinRows);
    if (signal) signals.push(signal);
  }

  // useful_drop / coverage_drop: the LIVE regression signals, over the delivery-ordered
  // row sets gonogo passes. A set that was not supplied is not judged at all (no `drop_windows` entry),
  // so a caller that has no per-row data never gets a false "not enough data".
  const dropWindows = {};
  if (Array.isArray(primaryNotes)) {
    const { summary, signal } = dropWindow(primaryNotes, {
      code: 'useful_drop', windowSize: DROP_WINDOW_NOTES, minEffectPp: t.liveMinEffectPp, metric: noteRate,
    });
    dropWindows.useful_drop = summary;
    if (signal) signals.push(signal);
  }
  if (Array.isArray(coverageTurns)) {
    const { summary, signal } = dropWindow(coverageTurns, {
      code: 'coverage_drop', windowSize: DROP_WINDOW_TURNS, minEffectPp: t.liveMinEffectCoveragePp, metric: turnRate,
    });
    dropWindows.coverage_drop = summary;
    // While the coverage LABEL is unvalidated a fired coverage_drop is ADVISORY ONLY — it still
    // reports its numbers in `drop_windows.coverage_drop`, but it never enters `signals`, so `ok` is
    // unaffected and no exit code follows. Once validated, today's behaviour holds (it is a signal).
    if (signal) (t.coverageLabelValidated ? signals : advisories).push(signal);
  }

  // delivery_floor / no_traffic: the delivery-rate collapse over the candidate-turn
  // rows the report passes. A set that was not supplied is not judged at all (like the drop windows), so
  // a caller with no per-turn delivery evidence never gets a false `no_traffic`.
  const deliveryWindows = {};
  if (Array.isArray(deliveryTurns)) {
    const { summary, signal } = deliveryFloorSignal(deliveryTurns, {
      now, minTurns: t.deliveryFloorMinTurns, fraction: t.deliveryFloorFraction,
    });
    deliveryWindows.delivery_floor = summary;
    if (signal) signals.push(signal);
  }

  return {
    ok: signals.length === 0,
    signals,
    advisories,
    ...(labelCheck ? { label_check: labelCheck } : {}),
    ...(Object.keys(dropWindows).length ? { drop_windows: dropWindows } : {}),
    ...(Object.keys(deliveryWindows).length ? { delivery_windows: deliveryWindows } : {}),
  };
}

// ── The report's GATE HEALTH line formatters ─────────────────────────────────────────────────────
// These lived in bin/memory-retrieval-gonogo.js; they format THIS module's own block, so they now sit
// beside it (the report requires them back and re-exports them, so every caller is untouched).

/** `[lo, hi]`, or `null` — the one CI formatter these lines use. */
function fmtCi(ci) {
  return Array.isArray(ci) ? `[${ci[0]}, ${ci[1]}]` : 'null';
}

/**
 * The GATE HEALTH block body: not-read, `ok` (when nothing ALARMED), one ALARM line per fired signal,
 * one `[ADVISORY]` line per advisory AFTER the alarms — then one sample line per drop
 * window, so a window too small to judge reads "not enough data (n=…)" instead of looking like a clean
 * pass, plus a `label check: n < 50` line when the label window is too small to judge, plus
 * the delivery-rate floor line. An advisory-only block keeps the `GATE HEALTH ok` line.
 */
function fmtGateHealth(gateHealth) {
  if (!gateHealth) return ['  GATE HEALTH not read (pass --telemetry <path>)'];
  const advisories = Array.isArray(gateHealth.advisories) ? gateHealth.advisories : [];
  const lines = [];
  if (gateHealth.ok) lines.push('  GATE HEALTH ok');
  for (const signal of gateHealth.signals) lines.push(`  [ALARM] ${signal.code} ${signal.detail}`);
  for (const advisory of advisories) lines.push(`  [ADVISORY] ${advisory.code} ${advisory.detail}`);
  for (const line of [...fmtLabelCheck(gateHealth.label_check), ...fmtDropWindows(gateHealth.drop_windows), ...fmtDeliveryWindows(gateHealth.delivery_windows)]) lines.push(line);
  return lines;
}

/** One line per drop window: its measured delta+CI, or "not enough data (n=…)" below the window size. */
function fmtDropWindows(windows) {
  if (!windows) return [];
  const lines = [];
  for (const code of ['useful_drop', 'coverage_drop']) {
    const w = windows[code];
    if (!w) continue;
    lines.push(w.enough
      ? `  ${code} measured (n=${w.n}, window ${w.window}, delta ${w.delta_pp} pp, ci95 ${fmtCi(w.ci95)})`
      : `  ${code} not enough data (n=${w.n}, need ${2 * w.window})`);
  }
  return lines;
}

/** One line for the delivery-rate floor window: the 24 h rate vs the trailing median, or no traffic. */
function fmtDeliveryWindows(windows) {
  const w = windows && windows.delivery_floor;
  if (!w) return [];
  if (!w.n24) return ['  delivery_floor: no candidate turns in the last 24 h (no_traffic)'];
  if (w.trailing_median == null) return [`  delivery_floor: 24 h ${w.delivered24}/${w.n24} = ${w.rate24}% (no trailing baseline yet)`];
  return [`  delivery_floor: 24 h ${w.delivered24}/${w.n24} = ${w.rate24}% vs trailing ${w.days}-day median ${w.trailing_median}% (floor ${w.floor}%)`];
}

module.exports = {
  assessGateHealth,
  SIGNAL_CODES,
  DEFAULT_THRESHOLDS,
  MIN_ATTEMPTS, MIN_HUMAN, MIN_SHADOW,
  DECLINE_SHARE_MAX, UNAVAILABLE_MAX, MISSED_MAX,
  // The drop windows, their floors and the pure window comparator.
  DROP_WINDOW_NOTES, DROP_WINDOW_TURNS, DROP_MIN_NOTES, DROP_MIN_TURNS,
  LIVE_MIN_EFFECT_PP, LIVE_MIN_EFFECT_COVERAGE_PP, dropWindow,
  // The coverage-label validation bar, the best measured kappa and the derived flag.
  COVERAGE_LABEL_MIN_KAPPA, COVERAGE_LABEL_BEST_KAPPA, COVERAGE_LABEL_VALIDATED,
  // The label-collapse floor, the pure check, the stale-label line and the exit-code rule.
  LABEL_COLLAPSE_MIN_ROWS, COLLAPSE_LABEL_FIELDS, labelCollapseSignal, fmtLabelCheck, gateHealthExitCode,
  // The delivery-rate floor — its constants, pure rule and the block formatters that
  // moved here from the report (which requires them back, so `gonogo.fmtGateHealth` is unchanged).
  DAY_MS, DELIVERY_FLOOR_MIN_TURNS, DELIVERY_FLOOR_FRACTION, DELIVERY_FLOOR_TRAILING_DAYS,
  median, deliveryFloorSignal, fmtGateHealth, fmtDropWindows, fmtDeliveryWindows,
  // exported for tests and for a caller that wants the same predicates the signals use.
  isPlanCarrying, isDeclinedOrWithheld, isUnavailable, isHumanTurn, isJudgedVerdict, isUsefulVerdict,
};
