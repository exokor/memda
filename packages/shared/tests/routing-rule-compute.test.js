'use strict';

// Acceptance tests for packages/shared/routing-rule-compute.js — turn measurement rows into a routing rule.
// The golden numbers are read straight off the fixture through this module; the synthetic studies below pin
// the state function itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  RULE_STATES,
  METRICS,
  DEFAULTS,
  computeRule,
  planStudy,
  screenItems,
  conditionKey,
} = require('../routing-rule-compute');
const { cellVerdict } = require('../lead-policy-roi');

// Layout names come from the tree's own resolver (layout-literal-lint / repo-root-join-lint), never
// spelled here.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const DIRS = projectDirs(REPO_ROOT);
const FIXTURE_ROOT = path.join(REPO_ROOT, DIRS.ctm, 'tests', 'fixtures', 'routing-evidence', 'v54-qr5');
const MODULE_PATH = path.join(REPO_ROOT, DIRS['shared-storage'], 'routing-rule-compute.js');

const round = (value, dp) => {
  const factor = 10 ** dp;
  return Math.round(value * factor) / factor;
};

// --- the routing-evidence fixture -------------------------------------------------------------------

/** One study's rows, with the role and condition_key the importer would add from `study.json`. */
function loadStudy(name) {
  const dir = path.join(FIXTURE_ROOT, name);
  let study;
  let rows;
  try {
    study = JSON.parse(fs.readFileSync(path.join(dir, 'study.json'), 'utf8'));
    rows = fs.readFileSync(path.join(dir, 'rows.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch (error) {
    throw new Error(`routing-evidence fixture ${name} is unreadable (${error.message}); it is a repository fixture`);
  }
  for (const row of rows) {
    row.role = study.role;
    row.condition_key = conditionKey(study.condition);
  }
  return { study, rows };
}

const NONE = loadStudy('tools-none');
const PROBE = loadStudy('tools-probe');
const INCUMBENT = { model: PROBE.study.incumbent.model, route: PROBE.study.incumbent.route || '' };
const OPUS = INCUMBENT.model;
const KIMI = 'kimi-k3.1-pro';
const GLM = 'glm-5.2';
const DEEPSEEK = 'deepseek-v4p1-flash';

/** The label screen runs over BOTH studies' rows (one role+job, two conditions). */
const SUSPECT = screenItems([...NONE.rows, ...PROBE.rows]);
const LABELS = [...SUSPECT.entries()].map(([item_id, value]) => ({
  item_id,
  label_quality: value.label_quality,
  reason: value.reason,
}));

const byModel = (rule, model) => rule.candidates.find((cand) => !cand.derived && cand.model === model);
const derivedOf = (rule, kind, model) => rule.candidates.find((cand) => cand.derived && cand.kind === kind && cand.model === `${kind}:${model}`);

// --- the registries --------------------------------------------------------------------------------

test('RULE_STATES, DEFAULTS and METRICS are the frozen shapes', () => {
  assert.deepEqual([...RULE_STATES], ['insufficient', 'inconclusive', 'active', 'rejected', 'demoted', 'vetoed']);
  assert.ok(Object.isFrozen(RULE_STATES));
  assert.deepEqual({ ...DEFAULTS }, {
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
  assert.ok(Object.isFrozen(DEFAULTS), 'DEFAULTS is frozen so a caller cannot mutate the shared constants');
  assert.deepEqual(Object.keys(METRICS).sort(), ['lead', 'reviewer', 'worker']);
  assert.deepEqual(METRICS.reviewer.map((m) => m.id), [
    'verdict_correct', 'right_best_finding', 'harmful_finding_rate', 'sdt', 'usd_per_review',
  ]);
  assert.deepEqual(METRICS.worker.map((m) => m.id), ['accepted', 'redone_rate', 'usd_per_unit']);
  assert.deepEqual(METRICS.lead.map((m) => m.id), ['bad_outcome', 'usd_per_lane']);
  assert.equal(METRICS.reviewer.find((m) => m.id === 'verdict_correct').gate, 'primary');
  assert.equal(METRICS.lead.find((m) => m.id === 'bad_outcome').kind, 'binary_breakeven');
});

test('conditionKey sorts its keys and joins them with `;`', () => {
  assert.equal(conditionKey({ tools: 'none' }), 'tools=none');
  assert.equal(conditionKey({ b: 2, a: 1 }), 'a=1;b=2');
  assert.equal(conditionKey({ z: 'x', a: 0, m: null, n: undefined }), 'a=0;z=x');
  assert.equal(conditionKey({}), '');
  assert.equal(conditionKey(null), '');
  // Two objects with the same pairs in a different order are the SAME condition.
  assert.equal(conditionKey({ a: 1, b: 2 }), conditionKey({ b: 2, a: 1 }));
});

// --- the fixture's golden numbers -------------------------------------------------------------------

test('tools=probe is insufficient and reproduces the probe case (state, judgeable, exclusion, per-model metrics)', () => {
  const rule = computeRule(PROBE.rows, { role: 'reviewer', incumbent: INCUMBENT, labels: LABELS });

  assert.equal(rule.state, 'insufficient');
  assert.deepEqual(rule.prefer, INCUMBENT);
  assert.deepEqual({ n: rule.judgeable.n, ...rule.judgeable.byTruth }, { n: 7, defect: 4, control: 3 });
  assert.deepEqual(rule.excluded.map((e) => e.item_id).sort(), ['pk-1d35', 'pk-9fc5', 'pk-b2cd']);
  assert.deepEqual(rule.excluded.map((e) => e.reason).sort(), [
    'unanimous_wrong:tools=none', 'unanimous_wrong:tools=none', 'unanimous_wrong:tools=probe',
  ]);
  assert.equal(rule.findingGates, 'advisory', 'no second grader in the fixture ⇒ advisory');
  assert.ok(rule.reasons.includes('insufficient_sample'));

  // verdict_correct and SDT
  const expected = [
    [OPUS, 7, 2.43],
    [KIMI, 6, 1.6],
    [GLM, 6, 1.67],
    [DEEPSEEK, 6, 1.6],
  ];
  for (const [model, correct, dPrime] of expected) {
    const cand = byModel(rule, model);
    assert.equal(cand.metrics.verdict_correct.k, correct, `${model} verdict_correct`);
    assert.equal(cand.metrics.verdict_correct.n, 7, `${model} paired n`);
    assert.equal(round(cand.metrics.sdt.dPrime, 2), dPrime, `${model} d'`);
    assert.ok(cand.metrics.verdict_correct.wilson.lower <= cand.metrics.verdict_correct.rate, `${model} wilson`);
  }

  // cost (3 dp, ±0.001)
  for (const [model, usd] of [[OPUS, 0.5], [KIMI, 1.5], [GLM, 0.2], [DEEPSEEK, 0.1]]) {
    assert.ok(Math.abs(byModel(rule, model).usd - usd) <= 0.001, `${model} usd ${byModel(rule, model).usd} ≈ ${usd}`);
  }

  // paired non-inferiority on the primary metric, against the incumbent
  for (const model of [KIMI, GLM, DEEPSEEK]) {
    const primary = byModel(rule, model).metrics.verdict_correct;
    assert.equal(primary.b, 0, `${model} b`);
    assert.equal(primary.c, 1, `${model} c`);
    assert.ok(primary.pNonInferior >= 0.585 && primary.pNonInferior <= 0.595, `${model} pNonInferior ${primary.pNonInferior}`);
  }

  // right_best_finding, paired over judgeable DEFECT items
  for (const [model, b, c] of [[KIMI, 0, 1], [DEEPSEEK, 0, 2], [GLM, 0, 3]]) {
    const rb = byModel(rule, model).metrics.right_best_finding;
    assert.equal(rb.b, b, `${model} right-best b`);
    assert.equal(rb.c, c, `${model} right-best c`);
    assert.equal(rb.n, 4, `${model} right-best n`);
  }

  // harmful_finding_rate, advisory (one grader) but still reported
  const glmHarm = byModel(rule, GLM).metrics.harmful_finding_rate;
  assert.equal(glmHarm.x, 2);
  assert.equal(glmHarm.n, 6);
  assert.equal(glmHarm.gate, 'advisory');
  assert.ok(glmHarm.probWorse >= 0.94 && glmHarm.probWorse <= 0.955, `GLM probWorse ${glmHarm.probWorse}`);
  assert.ok(byModel(rule, DEEPSEEK).metrics.harmful_finding_rate.probWorse <= 0.3, 'deepseek is not worse');
  assert.ok(byModel(rule, KIMI).metrics.harmful_finding_rate.probWorse <= 0.35, 'kimi is not worse');

  // Derived cascades
  assert.equal(derivedOf(rule, 'first_recheck_approvals', GLM).metrics.verdict_correct.k, 7);
  assert.ok(Math.abs(derivedOf(rule, 'first_recheck_approvals', GLM).usd - 0.45) <= 0.002);
  assert.equal(derivedOf(rule, 'first_recheck_approvals', DEEPSEEK).metrics.verdict_correct.k, 6);
  assert.ok(Math.abs(derivedOf(rule, 'first_recheck_approvals', DEEPSEEK).usd - 0.25) <= 0.002);
  assert.equal(derivedOf(rule, 'flags_confirm', DEEPSEEK).metrics.verdict_correct.k, 7);
  assert.ok(Math.abs(derivedOf(rule, 'flags_confirm', DEEPSEEK).usd - 0.45) <= 0.002);
  assert.equal(derivedOf(rule, 'flags_confirm', GLM).metrics.verdict_correct.k, 6);
  assert.ok(Math.abs(derivedOf(rule, 'flags_confirm', GLM).usd - 0.45) <= 0.002);

  // text is generated, deterministic, and names the breach
  assert.equal(rule.text, computeRule(PROBE.rows, { role: 'reviewer', incumbent: INCUMBENT, labels: LABELS }).text);
  assert.match(rule.text, /^Reviewer, bugfix\/judgement\/ordinary with tools=probe: keep claude-opus-5-5\./);
  assert.match(rule.text, /glm-5\.2 made harmful findings \(2 of 6, advisory: one grader\)\./);
});

test('tools=none pins the same fixture under the other condition', () => {
  const rule = computeRule(NONE.rows, { role: 'reviewer', incumbent: INCUMBENT, labels: LABELS });
  assert.equal(rule.state, 'insufficient');
  assert.deepEqual(rule.prefer, INCUMBENT);

  for (const [model, correct, dPrime] of [[OPUS, 6, 1.6], [KIMI, 6, 1.6], [GLM, 5, 0.84], [DEEPSEEK, 5, 0.84]]) {
    const cand = byModel(rule, model);
    assert.equal(cand.metrics.verdict_correct.k, correct, `${model} verdict_correct`);
    assert.equal(round(cand.metrics.sdt.dPrime, 2), dPrime, `${model} d'`);
  }

  const kimi = byModel(rule, KIMI).metrics.verdict_correct;
  assert.equal(kimi.b, 0);
  assert.equal(kimi.c, 0);
  assert.ok(kimi.pNonInferior >= 0.935 && kimi.pNonInferior <= 0.945, `kimi pNonInferior ${kimi.pNonInferior}`);

  for (const model of [GLM, DEEPSEEK]) {
    const primary = byModel(rule, model).metrics.verdict_correct;
    assert.equal(primary.b, 1, `${model} b`);
    assert.equal(primary.c, 2, `${model} c`);
  }
});

test('the screen flags an item unanimously wrong in ANY condition, and returns no label for a clean item', () => {
  assert.equal(SUSPECT.size, 3);
  assert.deepEqual([...SUSPECT.keys()].sort(), ['pk-1d35', 'pk-9fc5', 'pk-b2cd']);
  assert.equal(SUSPECT.get('pk-1d35').label_quality, 'suspect');
  assert.equal(SUSPECT.get('pk-9fc5').reason, 'unanimous_wrong:tools=none');
  assert.equal(SUSPECT.has('pk-00c6'), false, 'a defect at least one model got right is not suspect');

  // An item wrong in ONE condition only is still suspect (the check is per-condition, item-level).
  const rows = [
    { role: 'reviewer', job: 'j', condition_key: 'c=1', item: 'a', truth: 'defect', verdict: 'approve' },
    { role: 'reviewer', job: 'j', condition_key: 'c=1', item: 'a', truth: 'defect', verdict: 'approve' },
    { role: 'reviewer', job: 'j', condition_key: 'c=2', item: 'a', truth: 'defect', verdict: 'request_changes' },
  ];
  assert.equal(screenItems(rows).get('a').reason, 'unanimous_wrong:c=1');

  // A lead/worker row is wrong when it is not resolved.
  const leadRows = [
    { role: 'lead', job: 'j', condition_key: '', item: 'x', resolved: false },
    { role: 'lead', job: 'j', condition_key: '', item: 'x', resolved: false },
  ];
  assert.deepEqual([...screenItems(leadRows).keys()], ['x']);
});

// --- The planner ----------------------------------------------------------------------------

test('needed and planStudy size the study from the measured discordance', () => {
  const rule = computeRule(PROBE.rows, { role: 'reviewer', incumbent: INCUMBENT, labels: LABELS });
  // The cheapest non-incumbent single candidate (deepseek) disagrees with the incumbent on 1 of its 7
  // paired items ⇒ pd = 1/7 ≈ 0.1429, which the formula turns into 89 items (an earlier revision used
  // the DEFAULTS.defaultPd of 0.15).
  assert.equal(rule.needed.pd, 1 / 7);
  assert.equal(rule.needed.items, 89);
  assert.equal(rule.needed.stage1, 14);

  const all = planStudy({ rows: PROBE.rows, labels: LABELS, candidates: [OPUS, KIMI, GLM, DEEPSEEK] });
  assert.equal(all.items, 89);
  assert.equal(all.stage1, 14);
  assert.equal(all.basis, 'measured');
  assert.deepEqual(all.strata, [
    { job: 'bugfix/judgement/ordinary', truth: 'control', n: 6 },
    { job: 'bugfix/judgement/ordinary', truth: 'defect', n: 8 },
  ]);
  assert.ok(Math.abs(all.costUsd.total - 32.2) <= 0.05, `total ${all.costUsd.total}`);
  for (const model of [OPUS, KIMI, GLM, DEEPSEEK]) {
    assert.ok(Number.isFinite(all.costUsd[model]), `${model} has a cost`);
  }

  const noKimi = planStudy({ rows: PROBE.rows, labels: LABELS, candidates: [OPUS, GLM, DEEPSEEK] });
  assert.ok(Math.abs(noKimi.costUsd.total - 11.2) <= 0.05, `total ${noKimi.costUsd.total}`);

  // A study with no second candidate falls back to the documented default discordance.
  const alone = planStudy({ rows: PROBE.rows, labels: LABELS, candidates: [OPUS] });
  assert.equal(alone.basis, 'default_pd');
  assert.equal(alone.items, 93);
});

// --- Synthetic studies ---------------------------------------------------------------

/**
 * 12 defect + 12 control items (above the floor of 10 per class). The incumbent is right on every
 * item; the challenger copies its verdicts unless `challengerFindings` says otherwise. Verdicts are
 * `request_changes` on a defect and `approve` on a control, so "right" is well defined.
 */
const INC_MODEL = 'incumbent-x';
const CHALLENGER_MODEL = 'challenger-y';

function synthetic({ challengerFindings, incumbentCost = 0.05, challengerCost = 0.01 } = {}) {
  const rows = [];
  for (let i = 0; i < 24; i += 1) {
    const truth = i < 12 ? 'defect' : 'control';
    const item = `it-${String(i).padStart(2, '0')}`;
    const verdict = truth === 'defect' ? 'request_changes' : 'approve';
    rows.push({
      item, truth, job: 'job/x', model: INC_MODEL, route: '', role: 'reviewer', condition_key: '',
      verdict, findings: truth === 'defect' ? [{ grade: 'right' }] : [], cost_usd: incumbentCost,
    });
    rows.push({
      item, truth, job: 'job/x', model: CHALLENGER_MODEL, route: '', role: 'reviewer', condition_key: '',
      verdict,
      findings: truth === 'defect'
        ? (challengerFindings ? challengerFindings(i) : [{ grade: 'right' }])
        : [],
      cost_usd: challengerCost,
    });
  }
  return rows;
}
const SYNTH_SPEC = { role: 'reviewer', incumbent: { model: INC_MODEL, route: '' } };

test('a cheaper challenger identical to the incumbent is active and preferred', () => {
  const rule = computeRule(synthetic(), SYNTH_SPEC);
  assert.equal(rule.state, 'active');
  assert.deepEqual(rule.prefer, { model: CHALLENGER_MODEL, route: '' });
  const challenger = byModel(rule, CHALLENGER_MODEL);
  assert.equal(challenger.state, 'eligible');
  assert.equal(challenger.metrics.verdict_correct.k, 24);
  assert.equal(challenger.metrics.verdict_correct.n, 24);
  assert.ok(challenger.usd < byModel(rule, INC_MODEL).usd, 'the winner is the cheaper one');
});

test('a gating harmful-finding breach blocks promotion (inconclusive, reason names the guardrail)', () => {
  // The challenger has 3 harmful of 6 graded findings; the incumbent 0 of 12. κ = 0.7 with 3 of 10
  // graded ⇒ the second grader covers ≥ 20%, so the guardrail GATES.
  const challengerFindings = (i) => (i < 3 ? [{ grade: 'harmful' }] : i < 6 ? [{ grade: 'right' }] : []);
  const rule = computeRule(synthetic({ challengerFindings }), {
    ...SYNTH_SPEC,
    grader: { kappa: 0.7, graded_n: 10, kappa_n: 3 },
  });
  assert.equal(rule.findingGates, 'gating');
  assert.equal(rule.state, 'inconclusive');
  assert.equal(rule.prefer.model, INC_MODEL);
  assert.ok(rule.reasons.includes('guardrail_breach:harmful_finding_rate'), JSON.stringify(rule.reasons));
  const challenger = byModel(rule, CHALLENGER_MODEL);
  assert.equal(challenger.metrics.harmful_finding_rate.x, 3);
  assert.equal(challenger.metrics.harmful_finding_rate.n, 6);
  assert.equal(challenger.metrics.harmful_finding_rate.probWorse >= 0.8, true);
  assert.equal(challenger.metrics.harmful_finding_rate.breached, true);
  assert.notEqual(challenger.state, 'eligible');
  assert.ok(challenger.reasons.includes('guardrail_breach:harmful_finding_rate'));
});

test('with no second grader the breach is advisory — reported, and still not eligible', () => {
  const challengerFindings = (i) => (i < 3 ? [{ grade: 'harmful' }] : i < 6 ? [{ grade: 'right' }] : []);
  const rule = computeRule(synthetic({ challengerFindings }), {
    ...SYNTH_SPEC,
    grader: { kappa: null, graded_n: 10, kappa_n: 0 },
  });
  assert.equal(rule.findingGates, 'advisory');
  assert.equal(rule.state, 'inconclusive');
  const harmful = byModel(rule, CHALLENGER_MODEL).metrics.harmful_finding_rate;
  assert.equal(harmful.gate, 'advisory');
  assert.equal(harmful.breached, true);
  assert.notEqual(byModel(rule, CHALLENGER_MODEL).state, 'eligible');
  assert.ok(rule.reasons.includes('guardrail_breach:harmful_finding_rate'));
});

test('finding grades gate only with κ ≥ 0.6 AND ≥ 20% coverage', () => {
  const gate = (grader) => computeRule(synthetic(), { ...SYNTH_SPEC, grader }).findingGates;
  // κ ≥ 0.6 with coverage ≥ 20% ⇒ gating.
  assert.equal(gate({ kappa: 0.62, graded_n: 100, kappa_n: 25 }), 'gating');
  assert.equal(gate({ kappa: 0.6, graded_n: 10, kappa_n: 2 }), 'gating', 'both bars are inclusive');
  // κ below the bar ⇒ advisory, however much was covered.
  assert.equal(gate({ kappa: 0.55, graded_n: 100, kappa_n: 25 }), 'advisory');
  // κ above the bar but under-covered ⇒ advisory.
  assert.equal(gate({ kappa: 0.7, graded_n: 100, kappa_n: 10 }), 'advisory');
  // No second grader at all ⇒ advisory (the fixture default).
  assert.equal(gate({ kappa: null, graded_n: 10, kappa_n: 10 }), 'advisory');
  assert.equal(gate(undefined), 'advisory');
});

// --- Derived candidates are inert until their launch shape is admitted ------------------------

test('a derived candidate is never eligible without its launch shape', () => {
  const rule = computeRule(synthetic(), SYNTH_SPEC);
  const derived = rule.candidates.filter((cand) => cand.derived);
  assert.ok(derived.length > 0, 'the synthetic study has derived cascades to inspect');
  for (const cand of derived) {
    assert.notEqual(cand.state, 'eligible', `${cand.id} is not eligible by default`);
    assert.ok(cand.reasons.includes('launch_shape_missing'), `${cand.id} reason`);
  }
});

test('with launchShapes naming its kind, a derived candidate becomes eligible (and can win)', () => {
  // The challenger alone fails right_best_finding (it reports no findings), so only a cascade that
  // inherits the incumbent's report can clear the bar.
  const rule = computeRule(synthetic({ challengerFindings: () => [] }), {
    ...SYNTH_SPEC,
    launchShapes: ['first_recheck_approvals'],
  });
  assert.equal(rule.state, 'active');
  assert.equal(rule.prefer.model, `first_recheck_approvals:${CHALLENGER_MODEL}`);
  assert.notEqual(byModel(rule, CHALLENGER_MODEL).state, 'eligible', 'the lone challenger still fails its guardrail');
  assert.equal(derivedOf(rule, 'first_recheck_approvals', CHALLENGER_MODEL).state, 'eligible');
  assert.ok(derivedOf(rule, 'first_recheck_approvals', CHALLENGER_MODEL).metrics.harmful_finding_rate.unmeasured);
  assert.equal(derivedOf(rule, 'flags_confirm', CHALLENGER_MODEL).state, 'ineligible');
});

// --- One (role, job, condition) per call -----------------------------------------------------

test('rows spanning more than one (role, job, condition_key) are refused', () => {
  const rows = synthetic();
  const mixed = [...rows.slice(0, 2), { ...rows[2], condition_key: 'tools=probe' }];
  assert.throws(() => computeRule(mixed, SYNTH_SPEC), (error) => error instanceof TypeError && error.message === 'rows_mixed_key');
  // A different JOB is also a mix.
  const otherJob = [...rows.slice(0, 2), { ...rows[2], job: 'job/other' }];
  assert.throws(() => computeRule(otherJob, SYNTH_SPEC), /rows_mixed_key/);
  // A different ROLE is also a mix.
  const otherRole = [...rows.slice(0, 2), { ...rows[2], role: 'worker' }];
  assert.throws(() => computeRule(otherRole, SYNTH_SPEC), /rows_mixed_key/);
});

test('an incumbent missing from the rows is insufficient with reason incumbent_missing', () => {
  const rule = computeRule(synthetic(), { role: 'reviewer', incumbent: { model: 'nobody', route: '' } });
  assert.equal(rule.state, 'insufficient');
  assert.deepEqual(rule.reasons, ['incumbent_missing']);
  assert.deepEqual(rule.candidates, []);
  assert.equal(rule.prefer, null);
});

// --- The lead role is an instance, never a second promotion path -----------------------------

const { policyRow, isBadOutcome } = require('../lead-policy-roi');

/** A `program_lane_outcomes` row that survives `policyRow` (settled, p_+12hex, `<w>/recipe/<risk>`). */
function ledgerRow(index, over = {}) {
  return {
    settled: 1,
    pair_key: `p_${index.toString(16).padStart(12, '0')}`,
    cell: 'bugfix/recipe/ordinary',
    lead_role: 'economy',
    ended_at: `2026-01-${String((index % 27) + 1).padStart(2, '0')}T00:00:00Z`,
    review_rounds: 0,
    escapes_7d: 0,
    cost_usd_total: 1 + (index % 5) * 0.25,
    label: 'delivered',
    ...over,
  };
}

test('the lead rule carries cellVerdict unchanged, with the state map', () => {
  const twelve = (over) => Array.from({ length: 12 }, (_, i) => ledgerRow(i, over(i)));
  const ledgers = [
    [], // no rows at all
    twelve(() => ({})), // settled, delivered, cheap ⇒ promotes
    twelve((i) => ({ label: i >= 10 ? 'not_delivered' : 'delivered' })), // two bad in the last five ⇒ demotes
    twelve((i) => ({ escapes_7d: i === 5 ? 1 : 0 })), // one escape ⇒ demotes
    twelve((i) => ({ takeover_trigger: i === 0 ? 'T4' : null })), // one takeover is not yet two
    Array.from({ length: 4 }, (_, i) => ledgerRow(i)), // under the floor
  ];
  const previous = [
    { state: 'probation' },
    { state: 'probation' },
    { state: 'calibrated' },
    null,
    'vetoed',
    { state: 'probation', breakeven: 0.3 },
  ];

  for (const row of ledgers[1]) {
    assert.ok(policyRow(row), 'the fixture rows are inside the calibratable population');
    assert.equal(isBadOutcome(row), false);
  }
  assert.equal(isBadOutcome({ label: 'not_delivered', drop_cause: null }), true);
  assert.equal(isBadOutcome({ label: 'not_delivered', drop_cause: 'owner_cancelled' }), false);

  ledgers.forEach((ledgerRows, index) => {
    const rule = computeRule([], { role: 'lead', ledgerRows, previous: previous[index] });
    assert.deepEqual(rule.cell, cellVerdict(ledgerRows, previous[index]), `ledger ${index} parity`);
    const n = rule.cell.counts.n;
    const expected = rule.cell.state === 'calibrated' ? 'active'
      : rule.cell.state === 'demoted' ? 'demoted'
        : rule.cell.state === 'vetoed' ? 'vetoed'
          : n < DEFAULTS.nMinPerClass ? 'insufficient' : 'inconclusive';
    assert.equal(rule.state, expected, `ledger ${index} state map`);
    assert.equal(rule.role, 'lead');
    assert.deepEqual(rule.candidates, [], 'the lead role has no candidate list of its own');
  });

  // The sample floor really bites, and a promoting cell reads active.
  const small = computeRule([], { role: 'lead', ledgerRows: ledgers[5], previous: { state: 'probation' } });
  assert.equal(small.state, 'insufficient');
  assert.equal(small.cell.state, 'probation');
  const promote = computeRule([], { role: 'lead', ledgerRows: ledgers[1], previous: { state: 'probation' } });
  assert.equal(promote.cell.state, 'calibrated');
  assert.equal(promote.state, 'active');
  const demote = computeRule([], { role: 'lead', ledgerRows: ledgers[2], previous: { state: 'calibrated' } });
  assert.equal(demote.cell.state, 'demoted');
  assert.equal(demote.state, 'demoted');
  // cellVerdict can also return a state it was handed; the framework must not relabel it.
  const vetoed = computeRule([], { role: 'lead', ledgerRows: ledgers[5], previous: 'vetoed' });
  assert.equal(vetoed.cell.state, 'vetoed');
  assert.equal(vetoed.state, 'vetoed');
});

// --- the worker role --------------------------------------------------------------------------------

test('the worker role pairs `accepted` and reads redone_rate off the rows', () => {
  const build = (challengerRedone, challengerResolved = true) => {
    const rows = [];
    for (let i = 0; i < 24; i += 1) {
      const item = `w-${i}`;
      rows.push({ item, truth: 'defect', job: 'job/w', model: INC_MODEL, route: '', role: 'worker', condition_key: '', resolved: true, redone: false, cost_usd: 0.5 });
      rows.push({ item, truth: 'defect', job: 'job/w', model: CHALLENGER_MODEL, route: '', role: 'worker', condition_key: '', resolved: challengerResolved, redone: i < challengerRedone, cost_usd: 0.1 });
    }
    return rows;
  };
  const workerSpec = { role: 'worker', incumbent: { model: INC_MODEL, route: '' } };

  const rule = computeRule(build(0), workerSpec);
  assert.equal(rule.state, 'active');
  assert.equal(rule.prefer.model, CHALLENGER_MODEL);
  const challenger = byModel(rule, CHALLENGER_MODEL);
  assert.equal(challenger.primaryId, 'accepted');
  assert.equal(challenger.metrics.accepted.k, 24);
  assert.equal(challenger.metrics.redone_rate.x, 0);
  assert.equal(challenger.metrics.redone_rate.n, 24);
  assert.equal(challenger.metrics.redone_rate.breached, false);
  assert.equal(round(challenger.metrics.usd_per_unit.mean, 6), 0.1);

  // A challenger that resolves the same lanes but is redone far more often breaches its guardrail and
  // is not eligible, even though the primary metric is a perfect tie.
  const reworkHeavy = computeRule(build(20), workerSpec);
  assert.equal(reworkHeavy.state, 'inconclusive');
  const rr = byModel(reworkHeavy, CHALLENGER_MODEL).metrics.redone_rate;
  assert.equal(rr.x, 20);
  assert.equal(rr.breached, true);
  assert.notEqual(byModel(reworkHeavy, CHALLENGER_MODEL).state, 'eligible');
  assert.ok(reworkHeavy.reasons.includes('guardrail_breach:redone_rate'), JSON.stringify(reworkHeavy.reasons));

  // An unresolved challenger lane is simply wrong (`resolved !== true`).
  const unresolved = computeRule(build(0, false), workerSpec);
  assert.equal(byModel(unresolved, CHALLENGER_MODEL).metrics.accepted.k, 0);
  assert.equal(byModel(unresolved, INC_MODEL).metrics.accepted.k, 24);
});

// --- The meta-test -----------------------------------------------------------------------------

/** A tiny deterministic PRNG so the 10,000 studies are reproducible. */
function lcg(seed) {
  let state = (seed * 2654435761) >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

test('meta-test: 10,000 seeded random reviewer studies with ≤ 9 items per class never reach active', () => {
  const started = Date.now();
  const offenders = [];
  for (let study = 0; study < 10000; study += 1) {
    const rnd = lcg(study + 1);
    const nDefect = 1 + Math.floor(rnd() * 9);
    const nControl = 1 + Math.floor(rnd() * 9);
    const nModels = 2 + Math.floor(rnd() * 3);
    const models = [`m0`, `m1`, `m2`, `m3`].slice(0, nModels);
    const rows = [];
    for (let i = 0; i < nDefect + nControl; i += 1) {
      const truth = i < nDefect ? 'defect' : 'control';
      const item = `s${study}-it-${i}`;
      for (const model of models) {
        const right = rnd() < 0.7;
        const verdict = (truth === 'defect') === right ? 'request_changes' : 'approve';
        const roll = rnd();
        const findings = roll < 0.4 ? [{ grade: 'right' }] : roll < 0.6 ? [{ grade: 'harmful' }] : roll < 0.7 ? [{ grade: null }] : [];
        rows.push({
          item, truth, job: 'job/meta', model, route: '', role: 'reviewer', condition_key: '',
          verdict, findings, cost_usd: Math.round(rnd() * 1000) / 10000,
        });
      }
    }
    const rule = computeRule(rows, {
      role: 'reviewer',
      incumbent: { model: models[0], route: '' },
      draws: 20000,
    });
    if (rule.state === 'active') offenders.push(study);
  }
  assert.deepEqual(offenders.slice(0, 5), [], `${offenders.length} of 10,000 under-powered studies promoted`);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 60000, `the meta-test took ${elapsed} ms, over its 60 s budget`);
});

// --- No model, route or provider literal in the module -----------------------------------------

test('no fixture model id appears in packages/shared/routing-rule-compute.js', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  for (const model of [OPUS, KIMI, GLM, DEEPSEEK]) {
    assert.equal(source.includes(model), false, `${model} must not be spelled in the module`);
  }
  assert.equal(/claude-|gpt-|gemini/i.test(source), false, 'no provider model family is named either');
});

// --- shape coverage the acceptance criteria do not name ---------------------------------------------

test('computeRule is pure and repeatable, and reports a stable text', () => {
  const first = computeRule(PROBE.rows, { role: 'reviewer', incumbent: INCUMBENT, labels: LABELS });
  const second = computeRule(PROBE.rows, { role: 'reviewer', incumbent: INCUMBENT, labels: LABELS });
  assert.deepEqual(first, second);
});

test('spec.config overrides the per-role thresholds', () => {
  // Four discordant pairs, all in the incumbent's favour: pInferior ≈ 0.70. Below the default 0.95 it
  // is merely ineligible; at pDecide 0.5 the same data rejects the challenger outright.
  const rows = doubleStudy({ challengerWrong: 4 });
  const reviewerSpec = { role: 'reviewer', incumbent: { model: INC_MODEL, route: '' } };
  assert.equal(byModel(computeRule(rows, reviewerSpec), CHALLENGER_MODEL).state, 'ineligible');
  const lax = computeRule(rows, { ...reviewerSpec, config: { pDecide: 0.5 } });
  assert.equal(byModel(lax, CHALLENGER_MODEL).state, 'rejected');
  assert.ok(byModel(lax, CHALLENGER_MODEL).reasons.includes('rejected:verdict_correct'));

  // A study under the default floor is insufficient; a lowered nMinPerClass turns it into a decision.
  const small = doubleStudy({ n: 8, challengerWrong: 0 });
  const floored = computeRule(small, reviewerSpec);
  assert.equal(floored.state, 'insufficient');
  assert.equal(floored.floorNeed, 20, 'reviewer floor = 2 × nMinPerClass');
  assert.equal(floored.needed.items, 93, 'with no usable discordance the planner uses defaultPd');
  const admitted = computeRule(small, { ...reviewerSpec, config: { nMinPerClass: 8 } });
  assert.equal(admitted.state, 'active');
  assert.equal(admitted.prefer.model, CHALLENGER_MODEL);
});

/** `n` defect + `n` control items; the incumbent is right on every one; the challenger flips its
 * verdict on `challengerWrong` defect items (so b = 0, c = challengerWrong, n = 2n). */
function doubleStudy({ n = 12, challengerWrong = 4 } = {}) {
  const rows = [];
  for (let i = 0; i < 2 * n; i += 1) {
    const truth = i < n ? 'defect' : 'control';
    const item = `d-${i}`;
    const incumbentVerdict = truth === 'defect' ? 'request_changes' : 'approve';
    const wrong = truth === 'defect' && i < challengerWrong;
    rows.push({ item, truth, job: 'job/d', model: INC_MODEL, route: '', role: 'reviewer', condition_key: '', verdict: incumbentVerdict, findings: truth === 'defect' ? [{ grade: 'right' }] : [], cost_usd: 0.05 });
    rows.push({ item, truth, job: 'job/d', model: CHALLENGER_MODEL, route: '', role: 'reviewer', condition_key: '', verdict: wrong ? 'approve' : incumbentVerdict, findings: truth === 'defect' && !wrong ? [{ grade: 'right' }] : [], cost_usd: 0.01 });
  }
  return rows;
}
