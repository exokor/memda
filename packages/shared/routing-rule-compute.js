'use strict';

// packages/shared/routing-rule-compute.js: turn per-model measurement rows into a
// routing rule as DATA, with an honest confidence state. PURE: no I/O, no clock, no database, and no
// model, route or provider name anywhere — candidates, the incumbent, roles, jobs and
// conditions all come from the rows and the caller's spec.
//
// It builds on the two shared primitives and nothing else:
//   * packages/shared/routing-stats.js — wilson, dPrimeLogLinear, pairedNonInferiority, probWorse,
//     nPairedNonInferiority;
//   * packages/shared/lead-policy-roi.js — cellVerdict, which the lead role's `binary_breakeven` kind calls
//     UNCHANGED: the lead role is an instance, never a second promotion path.
//
// `computeRule(rows, spec)` returns a rule whose `state` is one of RULE_STATES. The exact state
// function is the state definition:
//   `vetoed` if `previous.state === 'vetoed'`. Else `insufficient` if any truth class among the
//   judgeable items has < `nMinPerClass` (reviewer: defects AND controls; worker/lead: the judgeable
//   total). A candidate is `rejected` if P(inferior) ≥ 0.95 on the primary metric. It is `eligible`
//   if P(non-inferior) ≥ 0.95 on the primary and on every paired guardrail, and no rate guardrail is
//   breached. A derived candidate whose kind is not in `launchShapes` is never eligible (reason
//   `launch_shape_missing`). The rule is `active` with `prefer` = the cheapest eligible candidate if
//   that one is cheaper than the incumbent. Otherwise it is `inconclusive` (prefer = incumbent).
//   `demoted` is set only by the live check, never by `computeRule`.
//
// The finding-quality guardrails: they are `gating` only once a second blind grader has
// graded ≥ 20% of the study's graded findings (κ ≥ 0.6); otherwise `advisory`. An advisory guardrail
// still blocks a promotion (it never demotes an incumbent), so either way a failed finding guardrail
// keeps a challenger out of `eligible` — the difference is only what the report says.

const {
  wilson,
  dPrimeLogLinear,
  pairedNonInferiority,
  probWorse,
  nPairedNonInferiority,
} = require('./routing-stats');
const { cellVerdict } = require('./lead-policy-roi');

/** The closed state vocabulary a rule may carry. */
const RULE_STATES = Object.freeze([
  'insufficient',
  'inconclusive',
  'active',
  'rejected',
  'demoted',
  'vetoed',
]);

/**
 * The statistical constants. None is model-specific; a caller overrides
 * any of them through `spec.config`. `defaultPd` is the fallback discordance.
 */
const DEFAULTS = Object.freeze({
  nMinPerClass: 10,
  pDecide: 0.95,
  guardrailBreachP: 0.8,
  guardrailDelta: 0.05,
  margin: 0.1,
  kappaMin: 0.6,
  kappaSampleShare: 0.2,
  stageShare: 0.15,
  defaultPd: 0.15,
});

/** The per-role metric registry. `kind` ∈ paired_binary | rate | dprime | mean_usd | binary_breakeven. */
const METRICS = Object.freeze({
  reviewer: Object.freeze([
    { id: 'verdict_correct', kind: 'paired_binary', gate: 'primary', items: 'judgeable' },
    { id: 'right_best_finding', kind: 'paired_binary', gate: 'guardrail', items: 'judgeable_defects', grades: true },
    { id: 'harmful_finding_rate', kind: 'rate', gate: 'guardrail', unit: 'finding', grades: true, lowerIsBetter: true },
    { id: 'sdt', kind: 'dprime', gate: 'report' },
    { id: 'usd_per_review', kind: 'mean_usd', gate: 'report' },
  ]),
  worker: Object.freeze([
    { id: 'accepted', kind: 'paired_binary', gate: 'primary', items: 'judgeable' },
    { id: 'redone_rate', kind: 'rate', gate: 'guardrail', unit: 'unit', lowerIsBetter: true },
    { id: 'usd_per_unit', kind: 'mean_usd', gate: 'report' },
  ]),
  lead: Object.freeze([
    { id: 'bad_outcome', kind: 'binary_breakeven', gate: 'primary' },
    { id: 'usd_per_lane', kind: 'mean_usd', gate: 'report' },
  ]),
});

// --- the deterministic Monte Carlo memo ----------------------------------------------------------
//
// pairedNonInferiority and probWorse are PURE functions of their arguments (the seed is fixed in
// packages/shared/routing-stats.js), so caching a result changes no number. It exists only so the
// meta-test — 10,000 seeded studies at 20,000 draws — stays inside its 60 s budget: random studies
// repeat a small set of (b, c, n) keys and the memo collapses them. The table is cleared, never grown
// past the cap, so a long-lived process cannot leak.
const MONTE_CARLO_CACHE = new Map();
const MONTE_CARLO_CACHE_MAX = 50000;

function cachedMonteCarlo(key, compute) {
  const hit = MONTE_CARLO_CACHE.get(key);
  if (hit !== undefined) return hit;
  const value = compute();
  if (MONTE_CARLO_CACHE.size >= MONTE_CARLO_CACHE_MAX) MONTE_CARLO_CACHE.clear();
  MONTE_CARLO_CACHE.set(key, value);
  return value;
}

function pairedNI({ b, c, n, margin, draws }) {
  return cachedMonteCarlo(`p|${b}|${c}|${n}|${margin}|${draws}`, () => (draws
    ? pairedNonInferiority({ b, c, n, margin, draws })
    : pairedNonInferiority({ b, c, n, margin })));
}

function worse(xChal, nChal, xInc, nInc, { delta, draws }) {
  return cachedMonteCarlo(`w|${xChal}|${nChal}|${xInc}|${nInc}|${delta}|${draws}`, () => (draws
    ? probWorse(xChal, nChal, xInc, nInc, { delta, draws })
    : probWorse(xChal, nChal, xInc, nInc, { delta })));
}

// --- small helpers -------------------------------------------------------------------------------

const routeOf = (row) => (typeof row.route === 'string' ? row.route : '');
const identityOf = (row) => `${row.model}|${routeOf(row)}`;

function conditionKey(obj) {
  if (!obj || typeof obj !== 'object') return '';
  return Object.keys(obj)
    .filter((key) => obj[key] !== undefined && obj[key] !== null)
    .sort()
    .map((key) => `${key}=${obj[key]}`)
    .join(';');
}

/** A reviewer row is WRONG when its verdict disagrees with the truth; a lead/worker row when unresolved. */
function rowWrong(row, role) {
  if (role === 'reviewer') return (row.verdict !== 'approve') !== (row.truth === 'defect');
  return row.resolved !== true;
}

/** A reviewer row is RIGHT when its verdict matches the truth; a lead/worker row when resolved. */
function rowRight(row, role) {
  return !rowWrong(row, role);
}

/** Any finding graded `right` on this row. */
function hasRightFinding(row) {
  return Array.isArray(row.findings) && row.findings.some((f) => f && f.grade === 'right');
}

/** The graded findings of a row (grade !== null). */
function gradedFindings(row) {
  return Array.isArray(row.findings) ? row.findings.filter((f) => f && f.grade !== null) : [];
}

function primaryMetricId(role) {
  return role === 'reviewer' ? 'verdict_correct' : 'accepted';
}

function meanOf(values) {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
}

/**
 * The PURE label screen, over rows of ONE role+job spanning possibly several conditions
 * (`row.condition_key`). An item is `suspect` — reason `unanimous_wrong:<condition_key>` — when, in
 * ANY condition, every row for that item is wrong. Returns a Map of suspect items only.
 *
 * @param {Array<object>} rows import rows, each carrying `role`, `condition_key`, `item`, and its outcome
 * @returns {Map<string, {label_quality:string, reason:string}>}
 */
function screenItems(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const role = list.length ? list[0].role : 'reviewer';
  const conditions = [...new Set(list.map((row) => row.condition_key || ''))].sort();
  const items = [...new Set(list.map((row) => row.item))];
  const suspect = new Map();
  for (const item of items) {
    for (const condition of conditions) {
      const cell = list.filter((row) => row.item === item && (row.condition_key || '') === condition);
      if (cell.length && cell.every((row) => rowWrong(row, role))) {
        suspect.set(item, { label_quality: 'suspect', reason: `unanimous_wrong:${condition}` });
        break;
      }
    }
  }
  return suspect;
}

/** The items that may be scored: every item with a row, minus the suspect/gap labels. */
function splitJudgeable({ list, labels }) {
  const labelMap = new Map();
  for (const label of Array.isArray(labels) ? labels : []) {
    const id = label.item_id !== undefined ? label.item_id : label.item;
    labelMap.set(id, { label_quality: label.label_quality, reason: label.reason || label.label_quality });
  }
  const excluded = [];
  const judgeableItems = [];
  for (const item of [...new Set(list.map((row) => row.item))].sort()) {
    const label = labelMap.get(item);
    if (label && (label.label_quality === 'suspect' || label.label_quality === 'gap')) {
      excluded.push({ item_id: item, reason: label.reason });
    } else {
      judgeableItems.push(item);
    }
  }
  const truthOf = (item) => {
    const row = list.find((r) => r.item === item);
    return row ? row.truth : undefined;
  };
  const byTruth = {};
  for (const item of judgeableItems) {
    const t = truthOf(item) || 'task';
    byTruth[t] = (byTruth[t] || 0) + 1;
  }
  return { excluded, judgeableItems, byTruth, truthOf };
}

/** A finding guardrail gates only with a second grader's agreement and coverage. */
function findingGateOf(spec, cfg) {
  const grader = spec.grader && typeof spec.grader === 'object' ? spec.grader : {};
  const kappaOk = typeof grader.kappa === 'number' && grader.kappa >= cfg.kappaMin;
  const gradedN = Number(grader.graded_n) || 0;
  const kappaN = Number(grader.kappa_n) || 0;
  const coverageOk = gradedN > 0 && kappaN / gradedN >= cfg.kappaSampleShare;
  return kappaOk && coverageOk ? 'gating' : 'advisory';
}

// --- per-candidate metrics ------------------------------------------------------------

function candidateMetrics({ role, candRows, incumbentRows, judgeableItems, defectItems, cfg, draws, findingGates, isIncumbent }) {
  const byItem = new Map(candRows.map((row) => [row.item, row]));
  const incByItem = new Map(incumbentRows.map((row) => [row.item, row]));
  const seen = judgeableItems.filter((item) => byItem.has(item));
  const primaryId = primaryMetricId(role);

  const correct = seen.filter((item) => rowRight(byItem.get(item), role)).length;
  const primary = {
    kind: 'paired_binary',
    k: correct,
    n: seen.length,
    rate: seen.length ? correct / seen.length : null,
    wilson: wilson(correct, seen.length),
  };

  const metrics = { [primaryId]: primary };

  if (role === 'reviewer') {
    // right-best-finding over the judgeable DEFECT items
    const defectsSeen = defectItems.filter((item) => byItem.has(item));
    const rbCorrect = defectsSeen.filter((item) => hasRightFinding(byItem.get(item))).length;
    const rightBest = {
      kind: 'paired_binary',
      k: rbCorrect,
      n: defectsSeen.length,
      rate: defectsSeen.length ? rbCorrect / defectsSeen.length : null,
      wilson: wilson(rbCorrect, defectsSeen.length),
    };

    // harmful-finding rate over the graded findings on judgeable defect items
    const graded = defectsSeen.flatMap((item) => gradedFindings(byItem.get(item)));
    const bad = graded.filter((f) => f.grade === 'harmful').length;
    const harmful = {
      kind: 'rate',
      x: bad,
      n: graded.length,
      rate: graded.length ? bad / graded.length : null,
      wilson: wilson(bad, graded.length),
      gate: findingGates,
      breached: false,
    };

    // SDT: hits on defects, false alarms on controls, over the judgeable items
    const hitItems = defectItems.filter((item) => byItem.has(item));
    const noiseItems = judgeableItems.filter((item) => !defectItems.includes(item) && byItem.has(item));
    const hits = hitItems.filter((item) => rowRight(byItem.get(item), role)).length;
    const falseAlarms = noiseItems.filter((item) => rowWrong(byItem.get(item), role)).length;
    const d = dPrimeLogLinear(hits, hitItems.length, falseAlarms, noiseItems.length);

    Object.assign(metrics, {
      right_best_finding: rightBest,
      harmful_finding_rate: harmful,
      sdt: { kind: 'dprime', dPrime: d.dPrime, H: d.H, F: d.F, criterion: d.criterion },
    });
  } else if (role === 'worker') {
    const units = candRows.filter((row) => judgeableItems.includes(row.item));
    const flagged = units.filter((row) => row.redone === true).length;
    metrics.redone_rate = {
      kind: 'rate',
      x: flagged,
      n: units.length,
      rate: units.length ? flagged / units.length : null,
      wilson: wilson(flagged, units.length),
      gate: 'gating',
      breached: false,
    };
  }

  // usd = the mean cost over ALL this candidate's rows in this (role, job, condition), judgeable or not.
  const usd = meanOf(candRows.map((row) => Number(row.cost_usd)).filter((v) => Number.isFinite(v)));
  metrics[role === 'worker' ? 'usd_per_unit' : 'usd_per_review'] = { kind: 'mean_usd', mean: usd };

  // --- paired against the incumbent; the incumbent is its own reference (0 discordant pairs) ---
  if (isIncumbent) {
    Object.assign(primary, { b: 0, c: 0, paired_n: 0, pNonInferior: 1, pInferior: 0 });
    if (metrics.right_best_finding) {
      Object.assign(metrics.right_best_finding, { b: 0, c: 0, paired_n: 0, pNonInferior: 1, pInferior: 0 });
    }
  } else {
    let b = 0;
    let c = 0;
    let n = 0;
    for (const item of judgeableItems) {
      const a = byItem.get(item);
      const inc = incByItem.get(item);
      if (!a || !inc) continue;
      n += 1;
      const aRight = rowRight(a, role);
      const iRight = rowRight(inc, role);
      if (aRight && !iRight) b += 1;
      if (iRight && !aRight) c += 1;
    }
    const ni = pairedNI({ b, c, n, margin: cfg.margin, draws });
    Object.assign(primary, { b, c, paired_n: n, pNonInferior: ni.pNonInferior, pInferior: ni.pInferior });

    if (metrics.right_best_finding) {
      let rb = 0;
      let rc = 0;
      let rn = 0;
      for (const item of defectItems) {
        const a = byItem.get(item);
        const inc = incByItem.get(item);
        if (!a || !inc) continue;
        rn += 1;
        const aRight = hasRightFinding(a);
        const iRight = hasRightFinding(inc);
        if (aRight && !iRight) rb += 1;
        if (iRight && !aRight) rc += 1;
      }
      const rni = pairedNI({ b: rb, c: rc, n: rn, margin: cfg.margin, draws });
      Object.assign(metrics.right_best_finding, { b: rb, c: rc, paired_n: rn, pNonInferior: rni.pNonInferior, pInferior: rni.pInferior });
    }
  }

  // the harmful guardrail: P(challenger rate − incumbent rate > delta) over graded findings
  if (role === 'reviewer') {
    const harmful = metrics.harmful_finding_rate;
    const incGraded = defectItems.flatMap((item) => (incByItem.has(item) ? gradedFindings(incByItem.get(item)) : []));
    const incBad = incGraded.filter((f) => f.grade === 'harmful').length;
    harmful.incumbent_x = incBad;
    harmful.incumbent_n = incGraded.length;
    if (isIncumbent) {
      harmful.probWorse = 0;
      harmful.breached = false;
    } else {
      // An arm with no graded findings has no measurable harmful rate, so there is nothing to compare:
      // P(worse) is undefined there and the guardrail is simply not breached. (probWorse rejects n = 0.)
      harmful.probWorse = harmful.n > 0 && incGraded.length > 0
        ? worse(harmful.x, harmful.n, incBad, incGraded.length, { delta: cfg.guardrailDelta, draws })
        : 0;
      harmful.breached = harmful.probWorse >= cfg.guardrailBreachP;
    }
  }

  // the rework guardrail: P(challenger redone rate − incumbent redone rate > delta) over judgeable units
  if (role === 'worker') {
    const rr = metrics.redone_rate;
    const incUnits = judgeableItems.filter((item) => incByItem.has(item));
    const incRedone = incUnits.filter((item) => incByItem.get(item).redone === true).length;
    rr.incumbent_x = incRedone;
    rr.incumbent_n = incUnits.length;
    rr.probWorse = !isIncumbent && rr.n > 0 && incUnits.length > 0
      ? worse(rr.x, rr.n, incRedone, incUnits.length, { delta: cfg.guardrailDelta, draws })
      : 0;
    rr.breached = !isIncumbent && rr.probWorse >= cfg.guardrailBreachP;
  }

  return { metrics, usd, primaryId };
}

/**
 * Compose a derived candidate from A (a non-incumbent) with B (the incumbent).
 *   flags_confirm           — request changes only if BOTH do; B runs only when A flags.
 *   first_recheck_approvals — request changes if EITHER does; B runs only when A approves.
 * Cost = cost_A on every item + cost_B on the items where B runs. Finding guardrails are unmeasured.
 */
function composeDerived({ kind, aRows, bRows, judgeableItems, cfg, draws }) {
  const aByItem = new Map(aRows.map((row) => [row.item, row]));
  const bByItem = new Map(bRows.map((row) => [row.item, row]));
  const allItems = [...new Set([...aRows.map((r) => r.item), ...bRows.map((r) => r.item)])];
  const flagOf = (row) => row.verdict !== 'approve';
  const runsB = (aRow) => (kind === 'flags_confirm' ? flagOf(aRow) : !flagOf(aRow));

  const composed = new Map();
  for (const item of judgeableItems) {
    const a = aByItem.get(item);
    const b = bByItem.get(item);
    if (!a || !b) continue;
    composed.set(item, kind === 'flags_confirm' ? flagOf(a) && flagOf(b) : flagOf(a) || flagOf(b));
  }

  let correct = 0;
  let n = 0;
  for (const item of judgeableItems) {
    if (!composed.has(item)) continue;
    n += 1;
    const truth = (aByItem.get(item) || bByItem.get(item)).truth;
    if (composed.get(item) === (truth === 'defect')) correct += 1;
  }
  const primary = {
    kind: 'paired_binary',
    derived: true,
    k: correct,
    n,
    rate: n ? correct / n : null,
    wilson: wilson(correct, n),
  };

  let b = 0;
  let c = 0;
  let pn = 0;
  for (const item of judgeableItems) {
    const a = aByItem.get(item);
    const inc = bByItem.get(item);
    if (!a || !inc) continue;
    pn += 1;
    const composedFlag = composed.get(item);
    const incFlag = flagOf(inc);
    if (composedFlag && !incFlag) b += 1;
    if (incFlag && !composedFlag) c += 1;
  }
  const ni = pairedNI({ b, c, n: pn, margin: cfg.margin, draws });
  Object.assign(primary, { b, c, paired_n: pn, pNonInferior: ni.pNonInferior, pInferior: ni.pInferior });

  let cost = 0;
  for (const item of allItems) {
    const a = aByItem.get(item);
    const bRow = bByItem.get(item);
    if (a && Number.isFinite(Number(a.cost_usd))) cost += Number(a.cost_usd);
    if (bRow && a && runsB(a) && Number.isFinite(Number(bRow.cost_usd))) cost += Number(bRow.cost_usd);
  }
  const usd = allItems.length ? cost / allItems.length : null;

  return {
    metrics: {
      verdict_correct: primary,
      right_best_finding: { kind: 'paired_binary', unmeasured: true },
      harmful_finding_rate: { kind: 'rate', unmeasured: true, gate: 'advisory', breached: false },
      usd_per_review: { kind: 'mean_usd', mean: usd },
    },
    usd,
  };
}

// --- state ---------------------------------------------------------------------------------------

function candidateReasons(cand, role, cfg, launchShapes) {
  const reasons = [];
  if (cand.derived && !launchShapes.includes(cand.kind)) reasons.push('launch_shape_missing');
  const primary = cand.metrics[cand.primaryId];
  if (primary.pInferior >= cfg.pDecide) reasons.push(`rejected:${cand.primaryId}`);
  if (role === 'reviewer' && cand.metrics.harmful_finding_rate && cand.metrics.harmful_finding_rate.breached) {
    reasons.push('guardrail_breach:harmful_finding_rate');
  }
  if (role === 'worker' && cand.metrics.redone_rate && cand.metrics.redone_rate.breached) {
    reasons.push('guardrail_breach:redone_rate');
  }
  return reasons;
}

function isEligible(cand, role, cfg, launchShapes) {
  if (cand.derived && !launchShapes.includes(cand.kind)) return false;
  const m = cand.metrics;
  const primary = m[cand.primaryId];
  if (primary.unmeasured || !(primary.pNonInferior >= cfg.pDecide)) return false;
  if (role === 'reviewer') {
    const rb = m.right_best_finding;
    if (rb && !rb.unmeasured && !(rb.pNonInferior >= cfg.pDecide)) return false;
    const h = m.harmful_finding_rate;
    if (h && h.breached) return false;
  } else if (role === 'worker') {
    const rr = m.redone_rate;
    if (rr && rr.breached) return false;
  }
  return true;
}

// --- generated text (never authored) ---------------------------------------------------------

const ROLE_NOUN = Object.freeze({ reviewer: 'Reviewer', worker: 'Worker', lead: 'Lead' });

function ruleText({ role, job, condition, state, incumbentLabel, n, floorNeed, prefer, breaches }) {
  const noun = ROLE_NOUN[role] || 'Rule';
  const head = `${noun}, ${job}${condition ? ` with ${condition}` : ''}:`;
  let sentence;
  if (state === 'active') {
    sentence = `${head} prefer ${prefer} over ${incumbentLabel}.`;
  } else if (state === 'insufficient') {
    sentence = `${head} keep ${incumbentLabel}. Not enough data to move: ${n} of ${floorNeed} judgeable items.`;
  } else if (state === 'rejected') {
    sentence = `${head} keep ${incumbentLabel}. ${n} judgeable items; the challengers are rejected.`;
  } else if (state === 'demoted') {
    sentence = `${head} keep ${incumbentLabel}. The rule is demoted.`;
  } else if (state === 'vetoed') {
    sentence = `${head} keep ${incumbentLabel}. The rule is vetoed.`;
  } else {
    sentence = `${head} keep ${incumbentLabel}. ${n} judgeable items; no challenger clears the bar.`;
  }
  const tail = breaches
    .map((br) => `${br.model} made harmful findings (${br.x} of ${br.n}, ${br.gate === 'gating' ? 'gating: two graders' : 'advisory: one grader'}).`)
    .join(' ');
  return tail ? `${sentence} ${tail}` : sentence;
}

// --- the rule ------------------------------------------------------------------------------------

/** The lead role is an instance — `cellVerdict` decides, this only maps its state. */
function leadRule(spec, cfg) {
  const ledgerRows = Array.isArray(spec.ledgerRows) ? spec.ledgerRows : [];
  const cell = cellVerdict(ledgerRows, spec.previous);
  const n = cell && cell.counts ? cell.counts.n : 0;
  // A pure map of the verdict cellVerdict reached: calibrated → active, demoted → demoted, and a
  // vetoed cell (the suppression, which reaches `from`) stays vetoed. Anything else carries no
  // verdict of its own, so the sample floor decides. foldCells is still the only writer of the cell.
  let state;
  if (cell.state === 'calibrated') state = 'active';
  else if (cell.state === 'demoted') state = 'demoted';
  else if (cell.state === 'vetoed') state = 'vetoed';
  else state = n < cfg.nMinPerClass ? 'insufficient' : 'inconclusive';
  return {
    state,
    role: 'lead',
    prefer: null,
    incumbent: null,
    excluded: [],
    judgeable: { n, byTruth: {} },
    candidates: [],
    needed: null,
    findingGates: 'advisory',
    reasons: state === 'insufficient' ? ['insufficient_sample'] : [],
    floorNeed: cfg.nMinPerClass,
    text: `Lead: ${state}.`,
    cell,
  };
}

function incumbentMissing(spec, job, conditionKeyValue, excluded, judgeable) {
  const role = (spec && spec.role) || 'reviewer';
  return {
    state: 'insufficient',
    role,
    job,
    condition_key: conditionKeyValue,
    prefer: null,
    incumbent: spec && spec.incumbent
      ? { model: spec.incumbent.model, route: spec.incumbent.route || '' }
      : null,
    excluded,
    judgeable,
    candidates: [],
    needed: null,
    findingGates: 'advisory',
    reasons: ['incumbent_missing'],
    floorNeed: role === 'reviewer' ? 2 * DEFAULTS.nMinPerClass : DEFAULTS.nMinPerClass,
    text: '',
  };
}

/**
 * Turn measurement rows of ONE (role, job, condition_key) into a rule. PURE.
 * @param {Array<object>} rows the import rows (`item, truth, model, route, verdict|resolved, findings[{grade}], cost_usd`)
 * @param {object} spec `{role, incumbent, labels, grader, margin?, config?, derived?, launchShapes?, previous?, draws?}`
 * @returns {object} `{state, prefer, incumbent, excluded, judgeable, candidates, needed, findingGates, text, …}`
 * @throws {TypeError} `rows_mixed_key` when rows span more than one (role, job, condition_key)
 */
function computeRule(rows, spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const list = Array.isArray(rows) ? rows : [];
  const cfg = { ...DEFAULTS, ...(s.config && typeof s.config === 'object' ? s.config : {}) };
  const draws = Number.isInteger(s.draws) && s.draws > 0 ? s.draws : undefined;

  if (new Set(list.map((row) => `${row.role}|${row.job}|${row.condition_key}`)).size > 1) {
    throw new TypeError('rows_mixed_key');
  }

  const job = list.length ? list[0].job : s.job || '';
  const conditionKeyValue = list.length ? list[0].condition_key || '' : s.conditionKey || '';
  const role = s.role || (list.length && list[0].role) || 'reviewer';

  if (role === 'lead') return leadRule(s, cfg);

  const { excluded, judgeableItems, byTruth, truthOf } = splitJudgeable({ list, labels: s.labels });
  const judgeable = { n: judgeableItems.length, byTruth };
  const defectItems = judgeableItems.filter((item) => truthOf(item) === 'defect');
  const findingGates = findingGateOf(s, cfg);
  const launchShapes = Array.isArray(s.launchShapes) ? s.launchShapes : [];

  const inc = s.incumbent || {};
  const incId = `${inc.model}|${inc.route || ''}`;
  const groups = new Map();
  for (const row of list) {
    const id = identityOf(row);
    if (!groups.has(id)) groups.set(id, { id, model: row.model, route: routeOf(row), rows: [] });
    groups.get(id).rows.push(row);
  }
  if (!groups.has(incId)) return incumbentMissing(s, job, conditionKeyValue, excluded, judgeable);
  const incumbentRows = groups.get(incId).rows;

  const candidates = [...groups.values()].map((group) => {
    const isIncumbent = group.id === incId;
    const { metrics, usd, primaryId } = candidateMetrics({
      role, candRows: group.rows, incumbentRows, judgeableItems, defectItems, cfg, draws, findingGates, isIncumbent,
    });
    return { model: group.model, route: group.route, derived: false, id: group.id, primaryId, metrics, usd, reasons: [], state: 'insufficient' };
  });

  // Derived cascades: reviewer verdicts compose; each non-incumbent A with B = incumbent.
  if (s.derived !== false && role === 'reviewer') {
    for (const group of groups.values()) {
      if (group.id === incId) continue;
      for (const kind of ['flags_confirm', 'first_recheck_approvals']) {
        const composed = composeDerived({ kind, aRows: group.rows, bRows: incumbentRows, judgeableItems, cfg, draws });
        candidates.push({
          model: `${kind}:${group.model}`,
          route: group.route,
          derived: true,
          kind,
          id: `derived:${kind}:${group.id}`,
          source: group.id,
          primaryId: 'verdict_correct',
          metrics: composed.metrics,
          usd: composed.usd,
          reasons: [],
          state: 'insufficient',
        });
      }
    }
  }

  // --- the sample floor ---
  const sufficient = role === 'reviewer'
    ? (byTruth.defect || 0) >= cfg.nMinPerClass && (byTruth.control || 0) >= cfg.nMinPerClass
    : judgeableItems.length >= cfg.nMinPerClass;

  for (const cand of candidates) {
    cand.reasons = candidateReasons(cand, role, cfg, launchShapes);
    if (!sufficient) cand.state = 'insufficient';
    else if (cand.derived && !launchShapes.includes(cand.kind)) cand.state = 'ineligible';
    else if (cand.metrics[cand.primaryId].pInferior >= cfg.pDecide) cand.state = 'rejected';
    else if (isEligible(cand, role, cfg, launchShapes)) cand.state = 'eligible';
    else cand.state = 'ineligible';
  }

  // --- rule state ---
  let state;
  let prefer;
  const reasons = [];
  if (s.previous && s.previous.state === 'vetoed') {
    state = 'vetoed';
    prefer = { model: inc.model, route: inc.route || '' };
    reasons.push('vetoed');
  } else if (!sufficient) {
    state = 'insufficient';
    prefer = { model: inc.model, route: inc.route || '' };
    reasons.push('insufficient_sample');
  } else {
    const eligible = candidates
      .filter((cand) => cand.state === 'eligible')
      .sort((a, b) => (a.usd === null ? Infinity : a.usd) - (b.usd === null ? Infinity : b.usd));
    const incumbentUsd = candidates.find((cand) => cand.id === incId).usd;
    const cheapest = eligible[0];
    if (cheapest && cheapest.usd !== null && incumbentUsd !== null && cheapest.usd < incumbentUsd) {
      state = 'active';
      prefer = { model: cheapest.model, route: cheapest.route };
    } else {
      state = 'inconclusive';
      prefer = { model: inc.model, route: inc.route || '' };
      reasons.push('inconclusive');
    }
  }
  for (const cand of candidates) {
    for (const reason of cand.reasons) {
      if (reason.startsWith('guardrail_breach:') && !reasons.includes(reason)) reasons.push(reason);
    }
  }

  // --- needed when the rule is not decided ---
  let needed = null;
  if (state === 'insufficient' || state === 'inconclusive') {
    const singles = candidates
      .filter((cand) => !cand.derived && cand.id !== incId)
      .sort((a, b) => (a.usd === null ? Infinity : a.usd) - (b.usd === null ? Infinity : b.usd));
    let pd = cfg.defaultPd;
    if (singles.length) {
      const primary = singles[0].metrics[singles[0].primaryId];
      const discordant = (primary.b || 0) + (primary.c || 0);
      if (discordant > 0 && primary.paired_n > 0) pd = discordant / primary.paired_n;
    }
    const items = nPairedNonInferiority({ pd, margin: cfg.margin });
    needed = { items, stage1: Math.ceil(cfg.stageShare * items), pd };
  }

  const breaches = candidates
    .filter((cand) => cand.metrics.harmful_finding_rate && cand.metrics.harmful_finding_rate.breached)
    .map((cand) => ({
      model: cand.model,
      x: cand.metrics.harmful_finding_rate.x,
      n: cand.metrics.harmful_finding_rate.n,
      gate: cand.metrics.harmful_finding_rate.gate,
    }));

  const floorNeed = role === 'reviewer' ? cfg.nMinPerClass * 2 : cfg.nMinPerClass;
  const text = ruleText({
    role, job, condition: conditionKeyValue, state,
    incumbentLabel: inc.model, n: judgeable.n, floorNeed,
    prefer: prefer ? prefer.model : inc.model, breaches,
  });

  return {
    state,
    role,
    job,
    condition_key: conditionKeyValue,
    prefer,
    incumbent: { model: inc.model, route: inc.route || '' },
    excluded,
    judgeable,
    candidates,
    needed,
    findingGates,
    reasons,
    floorNeed,
    text,
  };
}

// --- the planner --------------------------------------------------------------------------

/**
 * Size the full study from the measured discordance. PURE, $0. `candidates[0]` is taken as the
 * incumbent reference for the discordance estimate (matching `computeRule`'s "against the incumbent"
 * convention); with no second candidate the planner falls back to `defaultPd`.
 *
 * @returns {{items:number, stage1:number, strata:Array<{job,truth,n}>, costUsd:Object, basis:string}}
 */
function planStudy({ rows, labels, candidates, margin = DEFAULTS.margin, stageShare = DEFAULTS.stageShare } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const role = list.length ? list[0].role : 'reviewer';
  const job = list.length ? list[0].job : '';
  const { judgeableItems } = splitJudgeable({ list, labels });
  const truthOf = (item) => {
    const row = list.find((r) => r.item === item);
    return row ? row.truth : 'task';
  };

  const modelIds = Array.isArray(candidates) && candidates.length
    ? candidates.map((c) => (typeof c === 'string' ? c : c.model))
    : [...new Set(list.map((row) => row.model))];
  const byItem = (model) => new Map(list.filter((row) => row.model === model).map((row) => [row.item, row]));
  const meanUsd = (model) => meanOf(list.filter((row) => row.model === model).map((row) => Number(row.cost_usd)).filter(Number.isFinite));

  const incByItem = byItem(modelIds[0]);
  const others = modelIds.slice(1)
    .map((model) => ({ model, mean: meanUsd(model) || 0, map: byItem(model) }))
    .sort((a, b) => a.mean - b.mean);
  let pd = DEFAULTS.defaultPd;
  let basis = 'default_pd';
  if (others.length) {
    let discordant = 0;
    let n = 0;
    for (const item of judgeableItems) {
      const a = incByItem.get(item);
      const b = others[0].map.get(item);
      if (!a || !b) continue;
      n += 1;
      if (rowRight(a, role) !== rowRight(b, role)) discordant += 1;
    }
    if (discordant > 0 && n > 0) {
      pd = discordant / n;
      basis = 'measured';
    }
  }

  const items = nPairedNonInferiority({ pd, margin });
  const stage1 = Math.ceil(stageShare * items);

  const counts = new Map();
  for (const item of judgeableItems) counts.set(truthOf(item), (counts.get(truthOf(item)) || 0) + 1);
  const classes = [...counts.keys()].sort();
  const total = judgeableItems.length || 1;
  const strata = [];
  let assigned = 0;
  classes.forEach((truth, index) => {
    const n = index === classes.length - 1
      ? Math.max(1, stage1 - assigned)
      : Math.max(1, Math.round((stage1 * counts.get(truth)) / total));
    assigned += n;
    strata.push({ job, truth, n });
  });

  const costUsd = {};
  let costTotal = 0;
  for (const model of modelIds) {
    const value = stage1 * (meanUsd(model) || 0);
    costUsd[model] = value;
    costTotal += value;
  }
  costUsd.total = costTotal;

  return { items, stage1, strata, costUsd, basis };
}

module.exports = {
  RULE_STATES,
  METRICS,
  DEFAULTS,
  computeRule,
  planStudy,
  screenItems,
  conditionKey,
};
