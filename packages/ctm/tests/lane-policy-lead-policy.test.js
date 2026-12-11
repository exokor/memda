// The PURE cell rule — a lane's NATURE from its two declared fields, and its RISK from paths and class —
// plus the decision table replayed as a fixture over natureOf/riskOf/cellOf.
//
// Tier: unit. No DB, no server, no port, no clock, no git: every function here is pure, and the two glob
// lists it is parameterized with come from the import-light leaf lib/lane-review/protected-globs.js.
//
// @test-inputs: ../lib/lane-policy/lead-policy.js ../lib/lane-review/review-level.js ../lib/lane-review/protected-globs.js ../lib/program/lane-model.js ../lib/program/lane-model-rules.js ../lib/lane-policy/diff-detectors.js ../lib/lane-policy/lane-diff.js ../lib/lane-policy/role-pair.js
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const {
  LEAD_ROLES, NATURES, JUDGEMENT_KINDS, RISKS, CELL_STATES,
  PROBATION_CONCURRENT_MAX, PROMOTE_MIN_N, PROMOTE_MAX_MEAN_ROUNDS,
  DEMOTE_WINDOW, DEMOTE_BAD_IN_WINDOW, BREAKEVEN_DEFAULT, BREAKEVEN_MIN_LANES,
  natureOf, riskOf, cellOf, clopperPearson, leadPolicyFor,
} = require('../lib/lane-policy/lead-policy');
const { reviewLevelFor } = require('../lib/lane-review/review-level');
const { DENY_PATHS, TOOLING_GLOBS } = require('../lib/lane-review/protected-globs');
// The golden decision fixture runs the two real entry points (no db, no port,
// no network — the staffing deps below are an in-memory stub) with `CTM_LEAD_POLICY=0`.
const laneModel = require('../lib/program/lane-model');
const laneRules = require('../lib/program/lane-model-rules');
// The tree's own layout, never re-spelled: the oss export renames the project directory (layout-literal-lint).
const CTM_DIR = require('../../../tools/lib-repo-layout.js').projectDirs().ctm;
const { pairKeyOf } = require('../lib/lane-policy/role-pair');
const POLICY_PAIR = pairKeyOf('strong-test-model', 'economy-test-model');

// A repo-root path that DENY_PATHS protects (`**/lib/landing/**`) and one TOOLING_GLOBS names (`bin/*-lint.js`),
// both written the way a lane brief writes `scope_paths`.
const PROTECTED_PATH = `${CTM_DIR}/lib/landing/submit.js`;
// Derived from the glob itself, so the fixture keeps matching if the repo-root script dir is renamed.
const TOOLING_PATH = TOOLING_GLOBS[0].replace('*', 'file-size');
const ORDINARY_PATH = `${CTM_DIR}/lib/program/report.js`;

// --- The frozen constants, verbatim ------------------------------------------------------------

test('the constants are fixed values, frozen', () => {
  assert.deepEqual(LEAD_ROLES, ['strong', 'economy']);
  assert.deepEqual(NATURES, ['none', 'recipe', 'judgement']);
  assert.deepEqual(JUDGEMENT_KINDS, [
    'matcher', 'ordering', 'contract', 'timing', 'external_contract', 'design_choice', 'per_site_behaviour',
  ]);
  assert.deepEqual(RISKS, ['ordinary', 'owner_facing', 'gate_tooling', 'protected']);
  assert.deepEqual(CELL_STATES, ['fixed', 'default', 'probation', 'calibrated', 'demoted']);
  assert.equal(PROBATION_CONCURRENT_MAX, 2);
  assert.equal(PROMOTE_MIN_N, 10);
  assert.equal(PROMOTE_MAX_MEAN_ROUNDS, 2);
  assert.equal(DEMOTE_WINDOW, 5);
  assert.equal(DEMOTE_BAD_IN_WINDOW, 2);
  assert.equal(BREAKEVEN_DEFAULT, 0.20);
  assert.equal(BREAKEVEN_MIN_LANES, 3);
  for (const list of [LEAD_ROLES, NATURES, JUDGEMENT_KINDS, RISKS, CELL_STATES]) {
    assert.equal(Object.isFrozen(list), true, 'every vocabulary is frozen');
  }
});

// --- natureOf ---------------------------------------------------------------------------

test('an undeclared nature is judgement/nature_undeclared — computed, never refused', () => {
  for (const workType of ['bugfix', 'feature', 'test_fix', 'burndown', 'owner_text', 'tooling', 'transform']) {
    assert.deepEqual(natureOf({ workType }), { nature: 'judgement', reason: 'nature_undeclared' },
      `${workType} with nothing declared is judgement work`);
  }
  // An EMPTY (or non-string) judgement_kinds list is not a declaration either.
  assert.deepEqual(natureOf({ workType: 'bugfix', judgementKinds: [] }), { nature: 'judgement', reason: 'nature_undeclared' });
  assert.deepEqual(natureOf({ workType: 'bugfix', judgementKinds: [null, 7, ''] }), { nature: 'judgement', reason: 'nature_undeclared' });
});

test('the no-code types are none/no_code, whatever else is declared', () => {
  for (const workType of ['facts', 'design_doc', 'docs', 'ops']) {
    assert.deepEqual(natureOf({ workType }), { nature: 'none', reason: 'no_code' });
    // Even a declared judgement kind does not make a no-code lane judgement work.
    assert.deepEqual(natureOf({ workType, judgementKinds: ['matcher'], recipeRef: 'x/y.js', recipeRefResolves: true }),
      { nature: 'none', reason: 'no_code' });
  }
});

test('a transform is none/transform_replayable only WITH a replayable command', () => {
  assert.deepEqual(natureOf({ workType: 'transform', transformReplayable: true }),
    { nature: 'none', reason: 'transform_replayable' });
  // No replayable command: the transform FALLS THROUGH — declared judgement wins, else undeclared.
  assert.deepEqual(natureOf({ workType: 'transform', transformReplayable: false, judgementKinds: ['contract'] }),
    { nature: 'judgement', reason: 'judgement_declared' });
  assert.deepEqual(natureOf({ workType: 'transform', transformReplayable: false }),
    { nature: 'judgement', reason: 'nature_undeclared' });
});

test('judgement_kinds makes a code lane judgement; a resolving recipe_ref alone makes it recipe', () => {
  assert.deepEqual(natureOf({ workType: 'bugfix', judgementKinds: ['matcher'] }),
    { nature: 'judgement', reason: 'judgement_declared' });
  assert.deepEqual(natureOf({ workType: 'bugfix', recipeRef: 'lib/a.js', recipeRefResolves: true }),
    { nature: 'recipe', reason: 'recipe_ref' });
  // A recipe_ref that does NOT resolve is not a declaration (the refusal is the caller's job).
  assert.deepEqual(natureOf({ workType: 'bugfix', recipeRef: 'lib/a.js', recipeRefResolves: false }),
    { nature: 'judgement', reason: 'nature_undeclared' });
});

test('judgement_kinds AND a resolving recipe_ref is judgement — judgement wins', () => {
  assert.deepEqual(
    natureOf({ workType: 'feature', judgementKinds: ['per_site_behaviour'], recipeRef: 'lib/a.js', recipeRefResolves: true }),
    { nature: 'judgement', reason: 'judgement_declared' },
  );
});

// --- riskOf agrees with reviewLevelFor ---------------------------------------------------

test('riskOf is protected exactly when reviewLevelFor is L3, across the whole parameterized set', () => {
  const cases = [
    { name: 'charter glob', input: { workType: 'bugfix', scopePaths: ['app/lib/x.js'], protectedGlobs: ['app/lib/**'], toolingGlobs: TOOLING_GLOBS }, risk: 'protected' },
    { name: 'DENY_PATHS glob', input: { workType: 'bugfix', scopePaths: [PROTECTED_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }, risk: 'protected' },
    { name: 'risky class', input: { workType: 'bugfix', laneClass: 'risky', scopePaths: [ORDINARY_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }, risk: 'protected' },
    { name: 'tooling glob', input: { workType: 'bugfix', scopePaths: [TOOLING_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }, risk: 'gate_tooling' },
    { name: 'tooling work type', input: { workType: 'tooling', scopePaths: [ORDINARY_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }, risk: 'gate_tooling' },
    { name: 'owner_text', input: { workType: 'owner_text', scopePaths: [ORDINARY_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }, risk: 'owner_facing' },
    { name: 'owner_facing class', input: { workType: 'feature', laneClass: 'owner_facing', scopePaths: [ORDINARY_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }, risk: 'owner_facing' },
    { name: 'ordinary path', input: { workType: 'bugfix', scopePaths: [ORDINARY_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }, risk: 'ordinary' },
  ];
  for (const row of cases) {
    const { risk } = riskOf(row.input);
    assert.equal(risk, row.risk, `riskOf(${row.name})`);
    const level = reviewLevelFor(row.input).level;
    assert.equal(risk === 'protected', level === 'L3', `riskOf agrees with reviewLevelFor on ${row.name} (${level})`);
  }
});

test('a docs lane whose scope names a protected path is NOT protected — it writes nothing protected', () => {
  const input = { workType: 'docs', scopePaths: [PROTECTED_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS };
  assert.equal(reviewLevelFor(input).level, 'L0', 'the protected overlay never applies to a no-code type');
  assert.equal(reviewLevelFor(input).protectedHit, DENY_PATHS[1], 'the hit is still REPORTED');
  assert.deepEqual(riskOf(input), { risk: 'ordinary', hit: null });
});

test('the protected hit names the glob, or risky_class when the CLASS is the reason', () => {
  assert.deepEqual(
    riskOf({ workType: 'bugfix', scopePaths: [PROTECTED_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }),
    { risk: 'protected', hit: '**/lib/landing/**' },
  );
  assert.deepEqual(
    riskOf({ workType: 'bugfix', laneClass: 'risky', scopePaths: [ORDINARY_PATH], protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS }),
    { risk: 'protected', hit: 'risky_class' },
  );
});

// --- The decision table as a fixture ---------------------------------------------------------
//
// One row per line of the table (the leading `.briefs/**` "no-code", "recipe code", "recipe tooling",
// "judgement code" and "protected overlay" rows), each mapped to the cell parts the table states.

test('the decision table maps each row to its cell parts', () => {
  const rows = [
    {
      name: 'no-code: docs',
      input: { workType: 'docs', scopePaths: [] },
      parts: { nature: 'none', reason: 'no_code', risk: 'ordinary' },
    },
    {
      name: 'no-code: facts',
      input: { workType: 'facts', scopePaths: [] },
      parts: { nature: 'none', reason: 'no_code', risk: 'ordinary' },
    },
    {
      name: 'no-code: a transform whose replay passes',
      input: { workType: 'transform', transformReplayable: true, scopePaths: ['lib/a.js'] },
      parts: { nature: 'none', reason: 'transform_replayable', risk: 'ordinary' },
    },
    {
      name: 'recipe code: bugfix following a tracked path',
      input: { workType: 'bugfix', recipeRef: 'lib/a.js', recipeRefResolves: true, scopePaths: ['lib/a.js'] },
      parts: { nature: 'recipe', reason: 'recipe_ref', risk: 'ordinary' },
    },
    {
      name: 'recipe code: owner_text (its risk is owner_facing)',
      input: { workType: 'owner_text', recipeRef: 'lib/a.js', recipeRefResolves: true, scopePaths: ['lib/a.js'] },
      parts: { nature: 'recipe', reason: 'recipe_ref', risk: 'owner_facing' },
    },
    {
      name: 'recipe tooling: a tooling lane following a tracked path',
      input: { workType: 'tooling', recipeRef: 'lib/a.js', recipeRefResolves: true, scopePaths: ['lib/a.js'] },
      parts: { nature: 'recipe', reason: 'recipe_ref', risk: 'gate_tooling' },
    },
    {
      name: 'recipe tooling: a recipe cell whose paths hit TOOLING_GLOBS',
      input: { workType: 'bugfix', recipeRef: 'lib/a.js', recipeRefResolves: true, scopePaths: [TOOLING_PATH] },
      parts: { nature: 'recipe', reason: 'recipe_ref', risk: 'gate_tooling' },
    },
    {
      name: 'judgement code: a declared judgement kind',
      input: { workType: 'bugfix', judgementKinds: ['matcher'], scopePaths: ['lib/a.js'] },
      parts: { nature: 'judgement', reason: 'judgement_declared', risk: 'ordinary' },
    },
    {
      name: 'judgement code: undeclared nature',
      input: { workType: 'feature', scopePaths: ['lib/a.js'] },
      parts: { nature: 'judgement', reason: 'nature_undeclared', risk: 'ordinary' },
    },
    {
      name: 'protected overlay: a protected scope path',
      input: { workType: 'bugfix', judgementKinds: ['contract'], scopePaths: [PROTECTED_PATH] },
      parts: { nature: 'judgement', reason: 'judgement_declared', risk: 'protected' },
    },
    {
      name: 'protected overlay: lane_class risky',
      input: { workType: 'bugfix', laneClass: 'risky', scopePaths: ['lib/a.js'] },
      parts: { nature: 'judgement', reason: 'nature_undeclared', risk: 'protected' },
    },
  ];

  for (const row of rows) {
    const in3 = { protectedGlobs: DENY_PATHS, toolingGlobs: TOOLING_GLOBS, ...row.input };
    const { nature, reason } = natureOf(in3);
    const { risk } = riskOf(in3);
    assert.equal(nature, row.parts.nature, `${row.name}: nature`);
    assert.equal(reason, row.parts.reason, `${row.name}: reason`);
    assert.equal(risk, row.parts.risk, `${row.name}: risk`);
    assert.equal(cellOf({ workType: in3.workType, nature, risk }), `${in3.workType}/${row.parts.nature}/${row.parts.risk}`,
      `${row.name}: the cell name`);
  }
});

// --- cellOf --------------------------------------------------------------------------------------

test('cellOf is `<work_type>/<nature>/<risk>` and refuses anything else', () => {
  assert.equal(cellOf({ workType: 'bugfix', nature: 'judgement', risk: 'ordinary' }), 'bugfix/judgement/ordinary');
  assert.equal(cellOf({ workType: 'tooling', nature: 'recipe', risk: 'gate_tooling' }), 'tooling/recipe/gate_tooling');
  for (const bad of [
    { workType: 'nope', nature: 'recipe', risk: 'ordinary' },
    { workType: 'bugfix', nature: 'nope', risk: 'ordinary' },
    { workType: 'bugfix', nature: 'recipe', risk: 'nope' },
    {},
  ]) {
    assert.throws(() => cellOf(bad), TypeError, `cellOf(${JSON.stringify(bad)}) throws`);
  }
});

// --- clopperPearson (the bar math) ----------------------------------------------------

test('clopperPearson is the exact 95% interval, pinned to fixed values', () => {
  const close = (actual, expected, tol = 0.0001) => Math.abs(actual - expected) <= tol;
  // (0, 10): no bad in ten → the upper bound is 0.3085, the lower is exactly 0.
  const a = clopperPearson(0, 10);
  assert.equal(a.lower, 0, 'k = 0 ⇒ lower 0');
  assert.ok(close(a.upper, 0.3085), `(0,10).upper ${a.upper} ≈ 0.3085`);
  // (0, 9): one fewer clean lane ⇒ a HIGHER upper bound (0.3363).
  assert.ok(close(clopperPearson(0, 9).upper, 0.3363), '(0,9).upper ≈ 0.3363');
  // (12, 14) and (4, 20) bracket both tails.
  const b = clopperPearson(12, 14);
  assert.ok(close(b.lower, 0.5719) && close(b.upper, 0.9822), `(12,14) ${JSON.stringify(b)}`);
  const c = clopperPearson(4, 20);
  assert.ok(close(c.lower, 0.0573) && close(c.upper, 0.4366), `(4,20) ${JSON.stringify(c)}`);
  // The degenerate ends: every trial bad ⇒ upper 1; no trials ⇒ the whole [0, 1].
  assert.equal(clopperPearson(10, 10).upper, 1, 'k = n ⇒ upper 1');
  assert.equal(clopperPearson(3, 3).upper, 1, 'k = n ⇒ upper 1 (any n)');
  assert.deepEqual(clopperPearson(0, 0), { lower: 0, upper: 1 }, 'n = 0 ⇒ {0, 1}');
  // An out-of-range k is clamped, never a throw.
  assert.deepEqual(clopperPearson(-4, 5), clopperPearson(0, 5));
  assert.deepEqual(clopperPearson(99, 5), clopperPearson(5, 5));
});

// --- leadPolicyFor ---------------------------------
//
// One row per line of the decision table, plus the edge cases. Every row states
// the cell parts, the calibration record and the exploration/cap inputs, and asserts the {lead, basis}
// — never a model (roles, not models).

const POLICY_CELL = Object.freeze({ workType: 'bugfix', nature: 'recipe', risk: 'ordinary', pairKey: POLICY_PAIR, degenerate: false });
const cal = (state, lead, extra = {}) => ({ state, lead, n: 12, bad: 0, upper95: 0.26, lower95: 0.0, breakeven: BREAKEVEN_DEFAULT, level: 'cell', ...extra });

/** Build the leadPolicyFor input from a compact row. */
function policyInput(row) {
  return {
    cell: `${row.workType}/${row.nature}/${row.risk}`,
    workType: row.workType,
    nature: row.nature,
    risk: row.risk,
    pair: { pairKey: row.pairKey || POLICY_PAIR, degenerate: Boolean(row.degenerate) },
    calibration: row.calibration || null,
    economyInFlightForCell: row.inFlight || 0,
    explore: row.explore === true,
    stated: row.stated || null,
    review: row.review === undefined ? 'L1' : row.review,
  };
}

test('the decision table maps every row to its lead + basis', () => {
  const rows = [
    // no-code rows: a no-code cell is fixed economy at the caller's review (L0).
    { name: 'docs/no-code', row: { workType: 'docs', nature: 'none', risk: 'ordinary', review: 'L0' }, lead: 'economy', basis: 'fixed', review: 'L0' },
    { name: 'facts/no-code', row: { workType: 'facts', nature: 'none', risk: 'ordinary', review: 'L0' }, lead: 'economy', basis: 'fixed', review: 'L0' },
    // Judgement rows: strong lead, whatever the calibration says (calibration is NOT consulted).
    { name: 'judgement code', row: { workType: 'bugfix', nature: 'judgement', risk: 'ordinary' }, lead: 'strong', basis: 'default', review: null },
    { name: 'judgement + a calibrated economy rule is STILL strong', row: { workType: 'bugfix', nature: 'judgement', risk: 'ordinary', calibration: cal('calibrated', 'economy') }, lead: 'strong', basis: 'default', review: null },
    { name: 'judgement + explore is STILL strong (exploration never makes judgement economy)', row: { workType: 'bugfix', nature: 'judgement', risk: 'ordinary', calibration: cal('demoted', 'strong'), explore: true }, lead: 'strong', basis: 'default', review: null },
    // Protected rows: fixed strong, whatever the calibration says.
    { name: 'protected overlay', row: { workType: 'bugfix', nature: 'recipe', risk: 'protected', calibration: cal('calibrated', 'economy') }, lead: 'strong', basis: 'fixed', review: null },
    { name: 'owner_facing risk is NOT protected (ordinary recipe rules apply)', row: { workType: 'owner_text', nature: 'recipe', risk: 'owner_facing' }, lead: 'economy', basis: 'probation', review: 'L1' },
    // Recipe rows: probation until a calibration says otherwise.
    { name: 'recipe, no calibration → probation', row: { ...POLICY_CELL }, lead: 'economy', basis: 'probation', review: 'L1' },
    { name: 'recipe gate_tooling, no calibration → probation', row: { workType: 'tooling', nature: 'recipe', risk: 'gate_tooling' }, lead: 'economy', basis: 'probation', review: 'L1' },
    { name: 'recipe, calibrated economy → economy', row: { ...POLICY_CELL, calibration: cal('calibrated', 'economy') }, lead: 'economy', basis: 'calibrated', review: 'L1' },
    { name: 'recipe, calibrated strong → strong', row: { ...POLICY_CELL, calibration: cal('calibrated', 'strong') }, lead: 'strong', basis: 'calibrated', review: null },
    { name: 'recipe, demoted → strong', row: { ...POLICY_CELL, calibration: cal('demoted', 'strong') }, lead: 'strong', basis: 'demoted', review: null },
    { name: 'recipe, demoted + explore → economy (reason exploration)', row: { ...POLICY_CELL, calibration: cal('demoted', 'strong'), explore: true }, lead: 'economy', basis: 'demoted', review: 'L1', reason: 'exploration' },
    { name: 'recipe, probation at the cap → strong (probation_cap)', row: { ...POLICY_CELL, calibration: cal('probation', 'economy'), inFlight: PROBATION_CONCURRENT_MAX }, lead: 'strong', basis: 'probation_cap', review: null },
    { name: 'recipe, probation one under the cap → economy', row: { ...POLICY_CELL, calibration: cal('probation', 'economy'), inFlight: PROBATION_CONCURRENT_MAX - 1 }, lead: 'economy', basis: 'probation', review: 'L1' },
    // A stated owner rule wins over every cell rule.
    { name: 'stated (economy)', row: { ...POLICY_CELL, calibration: cal('demoted', 'strong'), stated: { lead: 'economy', ruleId: 'R-1' } }, lead: 'economy', basis: 'stated', review: 'L1' },
    { name: 'stated (strong) over a calibrated economy rule', row: { ...POLICY_CELL, calibration: cal('calibrated', 'economy'), stated: { lead: 'strong', ruleId: 'R-1' } }, lead: 'strong', basis: 'stated', review: null },
    // A degenerate pair has no economy path.
    { name: 'degenerate pair → strong, single_model', row: { ...POLICY_CELL, degenerate: true }, lead: 'strong', basis: 'single_model', review: null },
  ];
  for (const { name, row, lead, basis, review, reason } of rows) {
    const decision = leadPolicyFor(policyInput(row));
    assert.equal(decision.lead, lead, `${name}: lead`);
    assert.equal(decision.basis, basis, `${name}: basis`);
    assert.equal(decision.review, review, `${name}: review`);
    if (reason) assert.ok(decision.reasons.includes(reason), `${name}: reasons names ${reason} (${decision.reasons})`);
  }
});

test('the policy carries the calibration evidence and the cell/pair identity', () => {
  const decision = leadPolicyFor(policyInput({ ...POLICY_CELL, calibration: cal('calibrated', 'economy') }));
  assert.equal(decision.cell, 'bugfix/recipe/ordinary');
  assert.equal(decision.pairKey, POLICY_PAIR);
  assert.deepEqual(decision.evidence, { n: 12, bad: 0, bound: 0.26, breakeven: BREAKEVEN_DEFAULT, level: 'cell' });
  // No calibration at all → the zero evidence and the `default` level.
  const none = leadPolicyFor(policyInput({ ...POLICY_CELL }));
  assert.deepEqual(none.evidence, { n: 0, bad: 0, bound: null, breakeven: BREAKEVEN_DEFAULT, level: 'default' });
  // A calibration with a missing `counts`-derived field is still total (never NaN).
  const partial = leadPolicyFor(policyInput({ ...POLICY_CELL, calibration: { state: 'calibrated', lead: 'economy' } }));
  assert.deepEqual(partial.evidence, { n: 0, bad: 0, bound: null, breakeven: BREAKEVEN_DEFAULT, level: 'default' });
});

test('leadPolicyFor is total — a missing/odd argument never throws', () => {
  for (const bad of [undefined, null, {}, 7, 'x', []]) {
    const decision = leadPolicyFor(bad);
    assert.ok(decision.lead === 'strong' || decision.lead === 'economy');
    assert.equal(typeof decision.basis, 'string');
    assert.equal(Array.isArray(decision.reasons), true);
  }
});

// --- The golden decision fixture (flag off ⇒ today's decisions, byte for byte) -----------
//
// Built from the code BEFORE the policy was wired (`git archive HEAD`) and re-checked against it: with
// `CTM_LEAD_POLICY=0`, `selectLaneModel` and `recommendLaneModel` reproduce these recorded values
// EXACTLY over 11 mixed lanes (classes, shapes, rules, tiers). Every id is invented.

const CTM_REL = `${CTM_DIR}/lib/program/report.js`;
const DELEGATE = Object.freeze({ model: 'model-alpha', route: 'portkey-example-route', lane: 'routed' });
const HEALTHY = () => ({ healthy: true });
const STAFFING = Object.freeze({ v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-strong', effort: 'high' } }, placement: { prefer_not: [] }, set_by: [] });
const staffingDeps = () => ({ getSetting: (k, d) => (k === 'staffing_defaults' ? STAFFING : d), listModelOptions: async () => [] });
const TICKET_RULE = { id: 'R-2', key: 'routing/stated/abcd1234abcd', origin: 'stated', verdict: null, scope: { kind: 'ticket', id: 'ticket-0001' }, model: 'model-beta', route: 'portkey-int-example-beta', status: 'active' };
const CAP_RULE = { id: 'R-3', key: 'routing/capability/portkey-example-route/lacks/WebSearch', origin: 'capability', verdict: 'lacks', route: 'portkey-example-route', need: 'web_research', status: 'active' };
const UNFIT_RULE = { id: 'R-4', key: 'routing/tl/model-alpha/class=mechanical/unfit', origin: 'summarized', verdict: 'unfit', model: 'model-alpha', job: { class: 'mechanical' }, status: 'active' };
const FIT_RULE = { id: 'R-5b', key: 'routing/tl/model-alpha/class=mechanical/fit', origin: 'summarized', verdict: 'fit', model: 'model-alpha', job: { class: 'mechanical' }, status: 'active' };
const PREFER_DELEGATE = { id: 'R-5', key: 'routing/stated/beefbeefbeef', origin: 'stated', verdict: null, prefer: 'delegate', scope: { kind: 'global' }, status: 'active' };
const PREFER_DEFAULT = { id: 'R-6', key: 'routing/stated/cafecafecafe', origin: 'stated', verdict: null, prefer: 'default', scope: { kind: 'global' }, status: 'active' };
// The two ticket ids the deterministic 1-in-5 share puts inside/outside exploration (from exploreFor).
const INSIDE = 'ticket-14';
const OUTSIDE = 'ticket-0';

/** The eligibility inputs a lane gets (Q2..Q5 all satisfiable). */
function laneArgs(extra = {}) {
  return {
    harness: 'claude-code', laneClass: 'mechanical', scopePaths: [CTM_REL],
    protectedPaths: [], rulings: [], delegateDefault: DELEGATE, routeHealth: HEALTHY, policy: {},
    ticketId: 'ticket-0001', needs: [], ...extra,
  };
}

const FIXTURE_LANES = [
  { name: 'mechanical, no rule, outside explore', args: laneArgs({ rules: [], ticketId: OUTSIDE }) },
  { name: 'design, no rule, outside explore (Q1 dissolved)', args: laneArgs({ rules: [], laneClass: 'design', ticketId: OUTSIDE }) },
  { name: 'mechanical, exploration draw', args: laneArgs({ rules: [], ticketId: INSIDE }) },
  { name: 'mechanical, ticket stated model rule', args: laneArgs({ rules: [TICKET_RULE] }) },
  { name: 'mechanical, capability lacks + declared need', args: laneArgs({ rules: [CAP_RULE], needs: ['web_research'] }) },
  { name: 'mechanical, learned unfit', args: laneArgs({ rules: [UNFIT_RULE] }) },
  { name: 'mechanical, learned fit (auto declines economy)', args: laneArgs({ rules: [FIT_RULE] }) },
  { name: 'mechanical, stated prefer delegate', args: laneArgs({ rules: [PREFER_DELEGATE] }) },
  { name: 'mechanical, stated prefer default', args: laneArgs({ rules: [PREFER_DEFAULT] }) },
  { name: 'protected scope (Q2 refuses)', args: laneArgs({ rules: [], scopePaths: ['lib/migrations/v64-program-store.js'] }) },
  { name: 'implementation + work_shape', args: laneArgs({ rules: [], laneClass: 'implementation', workShape: 'implementation', ticketId: OUTSIDE }) },
];

/** The `selectLaneModel` inputs the recommender's rules path builds for one lane. */
function selectInputs(args) {
  return {
    eligibility: laneModel.economyEligibility({ ...args, skipClassGate: true }),
    fallback: { model: 'model-tl-strong', route: null, effort: null, reason: 'tl_staffing_default', source: 'rule' },
    rules: args.rules, needs: args.needs, jobKey: { laneClass: args.laneClass, shape: args.workShape || null },
    ticketId: args.ticketId, exploreOneIn: 5,
  };
}

// The recorded selectLaneModel decision for each lane, in FIXTURE_LANES order.
const GOLDEN_SELECT = [
  { tier: 'default', source: 'rule', reason: 'no_deciding_rule', refusals: [], rules: [], related: [], model: null, route: null },
  { tier: 'default', source: 'rule', reason: 'no_deciding_rule', refusals: [], rules: [], related: [], model: null, route: null },
  { tier: 'economy', source: 'exploration', reason: 'exploration', refusals: [], rules: [], related: [], model: null, route: null },
  { tier: 'default', source: 'stated', reason: 'owner_stated', refusals: [], rules: [{ id: 'R-2', key: 'routing/stated/abcd1234abcd', origin: 'stated', verdict: null, counts: null }], related: [], model: 'model-beta', route: 'portkey-int-example-beta' },
  { tier: 'default', source: 'rule', reason: 'R-3', refusals: ['R-3'], rules: [{ id: 'R-3', key: 'routing/capability/portkey-example-route/lacks/WebSearch', origin: 'capability', verdict: 'lacks', counts: null }], related: [], model: null, route: null },
  { tier: 'default', source: 'rule', reason: 'R-4', refusals: ['R-4'], rules: [{ id: 'R-4', key: 'routing/tl/model-alpha/class=mechanical/unfit', origin: 'summarized', verdict: 'unfit', counts: null }], related: [], model: null, route: null },
  { tier: 'economy', source: 'rule', reason: 'R-5b', refusals: [], rules: [{ id: 'R-5b', key: 'routing/tl/model-alpha/class=mechanical/fit', origin: 'summarized', verdict: 'fit', counts: null }], related: [], model: null, route: null },
  { tier: 'economy', source: 'stated', reason: 'owner_stated', refusals: [], rules: [{ id: 'R-5', key: 'routing/stated/beefbeefbeef', origin: 'stated', verdict: null, counts: null }], related: [], model: null, route: null },
  { tier: 'default', source: 'stated', reason: 'owner_stated', refusals: [], rules: [{ id: 'R-6', key: 'routing/stated/cafecafecafe', origin: 'stated', verdict: null, counts: null }], related: [], model: null, route: null },
  { tier: 'default', source: 'rule', reason: 'protected_path:**/migrations/**', refusals: ['protected_path:**/migrations/**'], rules: [], related: [], model: null, route: null },
  { tier: 'default', source: 'rule', reason: 'no_deciding_rule', refusals: [], rules: [], related: [], model: null, route: null },
];

// The recorded recommendLaneModel choice for each lane, in FIXTURE_LANES order.
const GOLDEN_RECOMMEND = JSON.parse(`[
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"tl_staffing_default","source":"rule","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":[],"auto_economy_declined":"lane_class_economy_eligible"},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"no_deciding_rule","source":"rule","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":[]},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"tl_staffing_default","source":"rule","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":[],"auto_economy_declined":"exploration"},
{"tier":"default","model":"model-beta","route":"portkey-int-example-beta","effort":null,"reason":"owner_stated","source":"stated","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":[],"rules":[{"id":"R-2","key":"routing/stated/abcd1234abcd","origin":"stated","verdict":null,"counts":null}]},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"R-3","source":"rule","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":["R-3"],"rules":[{"id":"R-3","key":"routing/capability/portkey-example-route/lacks/WebSearch","origin":"capability","verdict":"lacks","counts":null}]},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"R-4","source":"rule","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":["R-4"],"rules":[{"id":"R-4","key":"routing/tl/model-alpha/class=mechanical/unfit","origin":"summarized","verdict":"unfit","counts":null}]},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"tl_staffing_default","source":"rule","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":[],"auto_economy_declined":"R-5b","rules":[{"id":"R-5b","key":"routing/tl/model-alpha/class=mechanical/fit","origin":"summarized","verdict":"fit","counts":null}]},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"tl_staffing_default","source":"rule","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":[],"auto_economy_declined":"owner_stated","rules":[{"id":"R-5","key":"routing/stated/beefbeefbeef","origin":"stated","verdict":null,"counts":null}]},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"owner_stated","source":"stated","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":[],"rules":[{"id":"R-6","key":"routing/stated/cafecafecafe","origin":"stated","verdict":null,"counts":null}]},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"protected_path:**/migrations/**","source":"rule","signal":{"q1":true,"q2":false,"q3":false,"q4":false,"q5":false},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":["protected_path:**/migrations/**"]},
{"tier":"default","model":"model-tl-strong","route":null,"effort":"high","reason":"tl_staffing_default","source":"rule","signal":{"q1":true,"q2":true,"q3":true,"q4":true,"q5":true},"delegate_default":{"model":"model-alpha","lane":"routed","route":"portkey-example-route"},"refusals":[],"auto_economy_declined":"lane_class_economy_eligible"}
]`);

test('with CTM_LEAD_POLICY=0, selectLaneModel and recommendLaneModel reproduce today byte for byte', async () => {
  const saved = process.env.CTM_LEAD_POLICY;
  process.env.CTM_LEAD_POLICY = '0';
  try {
    for (let i = 0; i < FIXTURE_LANES.length; i += 1) {
      const { name, args } = FIXTURE_LANES[i];
      assert.deepEqual(laneRules.selectLaneModel(selectInputs(args)), GOLDEN_SELECT[i], `selectLaneModel: ${name}`);
      // eslint-disable-next-line no-await-in-loop
      const choice = await laneModel.recommendLaneModel(args, staffingDeps());
      assert.deepEqual(choice, GOLDEN_RECOMMEND[i], `recommendLaneModel: ${name}`);
      assert.equal(choice.policy, undefined, `${name}: flag off attaches no policy`);
    }
  } finally {
    if (saved === undefined) delete process.env.CTM_LEAD_POLICY;
    else process.env.CTM_LEAD_POLICY = saved;
  }
});

test('with the flag OFF the create path attaches no leadPolicy, so the non-policy branch is unchanged', () => {
  // The fixture above proves the DECISION is unchanged; this pins the flag's own default polarity.
  assert.equal(laneRules.laneModelRulesEnabled(), true);
  assert.equal(typeof require('../lib/env-flags').leadPolicyEnabled, 'function');
  const saved = process.env.CTM_LEAD_POLICY;
  try {
    delete process.env.CTM_LEAD_POLICY;
    assert.equal(require('../lib/env-flags').leadPolicyEnabled(), true, 'default ON');
    process.env.CTM_LEAD_POLICY = '0';
    assert.equal(require('../lib/env-flags').leadPolicyEnabled(), false, "'0' turns it off");
    process.env.CTM_LEAD_POLICY = '1';
    assert.equal(require('../lib/env-flags').leadPolicyEnabled(), true, "'1' is on");
  } finally {
    if (saved === undefined) delete process.env.CTM_LEAD_POLICY;
    else process.env.CTM_LEAD_POLICY = saved;
  }
});

// --- role and review policy --------------------
//
// The record-only DIFF detectors and the diff reader. This is a census: no policy or model reader may
// name the signals. One case is the edge-case table over `detectNatureSignals`; the others drive
// `readLaneDiff` with an injected fake `runGit` — canned git output and the real failure shapes — so the
// unit tier never spawns a child process (tools/tier-placement-lint.js), never a live store, never a port.

const { detectNatureSignals } = require('../lib/lane-policy/diff-detectors');
const { readLaneDiff } = require('../lib/lane-policy/lane-diff');

// --- The census, and the no-behaviour-change assertion ----------------------------------------

test('no policy or model reader names nature_signals (record-only)', () => {
  for (const rel of [
    '../lib/lane-policy/lead-policy.js',
    '../lib/lane-review/review-level.js',
    '../lib/program/lane-model.js',
    '../lib/program/lane-model-rules.js',
  ]) {
    const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    assert.equal(src.includes('nature_signals'), false, `${rel} must not name nature_signals`);
    assert.equal(src.includes('natureSignals'), false, `${rel} must not name natureSignals`);
  }
});

test('heavy matcher signals never change a recipe lane\'s lead or review', () => {
  const base = leadPolicyFor(policyInput({ ...POLICY_CELL }));
  const noisy = leadPolicyFor({
    ...policyInput({ ...POLICY_CELL }),
    natureSignals: { v: 1, matcher: 99, comparator: 9, timer_retry: 5, error_code: 3, files: 12, read: 'ok' },
  });
  assert.deepEqual(noisy, base, 'the extra signals are ignored by the policy');
  assert.equal(base.lead, 'economy');
  assert.equal(base.review, 'L1');
});

// --- The edge-case table ---------------------------------------------------------------------

const ZERO = Object.freeze({ v: 1, matcher: 0, comparator: 0, timer_retry: 0, error_code: 0, files: 0 });

/** One file hunk exactly as `git diff` prints it: the headers, then the added lines. */
function hunk(pathName, addedLines) {
  return [
    `diff --git a/${pathName} b/${pathName}`,
    `index 1111111..2222222 100644`,
    `--- a/${pathName}`,
    `+++ b/${pathName}`,
    `@@ -0,0 +1,${addedLines.length} @@`,
    ...addedLines.map((line) => `+${line}`),
  ].join('\n');
}

test('a matcher literal counts only in expression position — never in a string or a comment', () => {
  assert.equal(detectNatureSignals(hunk('src/a.js', ['const re = /foo/g;'])).matcher, 1, 'a regex literal');
  assert.equal(detectNatureSignals(hunk('src/a.js', ["const s = '/foo/';"])).matcher, 0, 'a regex inside a string');
  assert.equal(detectNatureSignals(hunk('src/a.js', ['// /foo/ is a regex'])).matcher, 0, 'a regex inside a comment');
  assert.equal(detectNatureSignals(hunk('src/a.js', ['/* /foo/ */ const x = 1;'])).matcher, 0, 'a regex inside a block comment');
  assert.equal(detectNatureSignals(hunk('src/a.js', ['const x = a / b / c;'])).matcher, 0, 'a division is not a regex');
  for (const [name, line] of [
    ['new RegExp(', "const r = new RegExp('x');"],
    ['.match(', 'const m = s.match(/x/);'],
    ['.matchAll(', 'for (const m of s.matchAll(/x/g)) {}'],
    ['.replace(/', "const y = s.replace(/x/g, 'z');"],
    ['.test(', 'const ok = /x/.test(s);'],
  ]) {
    assert.equal(detectNatureSignals(hunk('src/a.js', [line])).matcher, 1, `${name} counts`);
  }
});

test('a comparator is a sort, localeCompare, or a two-argument comparison function', () => {
  assert.equal(detectNatureSignals(hunk('src/a.js', ['arr.sort((a, b) => a - b);'])).comparator, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['arr.toSorted(cmp);'])).comparator, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['a.localeCompare(b);'])).comparator, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['const cmp = (a, b) => (a < b ? -1 : 1);'])).comparator, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['const x = a - b;'])).comparator, 0, 'a bare subtraction is not a comparator');
});

test('a timer or retry counts only when declared or assigned', () => {
  assert.equal(detectNatureSignals(hunk('src/a.js', ['setTimeout(fn, 10);'])).timer_retry, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['setInterval(fn, 10);'])).timer_retry, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['setImmediate(fn);'])).timer_retry, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['AbortSignal.timeout(500);'])).timer_retry, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['const retryCount = 0;'])).timer_retry, 1, 'a declaration');
  assert.equal(detectNatureSignals(hunk('src/a.js', ['this.attempts = 0;'])).timer_retry, 1, 'an assignment');
  assert.equal(detectNatureSignals(hunk('src/a.js', ['if (retryCount > 3) {}'])).timer_retry, 0, 'a mere mention');
});

test('an error code is a code/error string, a non-zero exit, or a new *Error', () => {
  assert.equal(detectNatureSignals(hunk('src/a.js', ["throw Object.assign(new Error('x'), { code: 'bad_thing' });"])).error_code, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ["const e = { error: 'boom-thing' };"])).error_code, 1, 'kebab-case');
  assert.equal(detectNatureSignals(hunk('src/a.js', ['process.exit(1);'])).error_code, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['process.exit(0);'])).error_code, 0, 'exit 0 is success');
  assert.equal(detectNatureSignals(hunk('src/a.js', ['process.exitCode = 2;'])).error_code, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ['process.exitCode = 0;'])).error_code, 0);
  assert.equal(detectNatureSignals(hunk('src/a.js', ["throw new TypeError('x');"])).error_code, 1);
  assert.equal(detectNatureSignals(hunk('src/a.js', ["const code = 'Not snake or kebab';"])).error_code, 0);
});

test('only added non-test source lines are measured', () => {
  // A removed line never counts, whatever it holds.
  const removed = ['diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -1,1 +0,0 @@', '-const re = /foo/;'].join('\n');
  assert.deepEqual(detectNatureSignals(removed), ZERO);
  // A pure rename carries no added lines.
  const renamed = ['diff --git a/src/old.js b/src/new.js', 'similarity index 100%', 'rename from src/old.js', 'rename to src/new.js'].join('\n');
  assert.deepEqual(detectNatureSignals(renamed), ZERO);
  // A test file's added regex counts 0 (every test tree, and the *.test.js form).
  for (const p of ['tests/x.test.js', 'proj/tests-integration/y.js', 'a/tests-e2e/z.js', 'w/tests-slow/s.js', 'lib/thing.test.js']) {
    assert.deepEqual(detectNatureSignals(hunk(p, ['const re = /foo/;'])), ZERO, `${p} is skipped`);
  }
  // Docs and data files are skipped too.
  for (const p of ['docs/a.js', 'x.md', 'x.json', 'x.html']) {
    assert.deepEqual(detectNatureSignals(hunk(p, ['const re = /foo/;'])), ZERO, `${p} is skipped`);
  }
  // A binary hunk counts 0.
  const binary = ['diff --git a/img.png b/img.png', 'index 1111111..2222222 100644', 'Binary files a/img.png and b/img.png differ'].join('\n');
  assert.deepEqual(detectNatureSignals(binary), ZERO);
});

test('CRLF lines are handled and an empty diff is all zeros with files: 0', () => {
  const crlf = hunk('src/a.js', ['const re = /foo/;']).split('\n').join('\r\n');
  assert.equal(detectNatureSignals(crlf).matcher, 1);
  assert.equal(detectNatureSignals(crlf).files, 1);
  assert.deepEqual(detectNatureSignals(''), ZERO);
  assert.deepEqual(detectNatureSignals(undefined), ZERO);
});

// --- readLaneDiff with an injected fake runGit (no child process, no real repo) -------

/**
 * A fake git runner the reader is injected with: `runGit(args, {cwd})` records every call and answers from
 * `replies` — the merge-base output, the diff output, and the error each command should REJECT with (a
 * real git's exit status is the error's `code`). No child process is ever spawned.
 * @param {{mergeBase?:string, diff?:string, mergeBaseError?:Error, diffError?:Error}} replies
 * @returns {{runGit:Function, calls:Array<{args:string[], cwd:string}>}}
 */
function fakeGit(replies = {}) {
  const calls = [];
  const runGit = async (args, opts) => {
    calls.push({ args, cwd: opts && opts.cwd });
    const failure = args[0] === 'merge-base' ? replies.mergeBaseError : replies.diffError;
    if (failure) throw failure;
    const output = args[0] === 'merge-base' ? replies.mergeBase : replies.diff;
    return output === undefined ? '' : output;
  };
  return { runGit, calls };
}

/** The `git merge-base` exit-1 error (no common ancestor) — `code` is the exit status. */
function exitOne() { return Object.assign(new Error('Command failed: git merge-base main HEAD'), { code: 1 }); }
/** The launch failure git-not-installed produces — a string `code`. */
function enoent() { return Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); }
/** The over-buffer failure — the code node/process-launch set when a diff exceeds maxBuffer. */
function maxBufferError() {
  return Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
}

test('a lane diff reads 1/1/1/1 with files 1, and a test-file regex leaves it unchanged', async () => {
  const DIFF = hunk('src/thing.js', [
    'const re = /foo/g;',
    'const sorted = list.sort((a, b) => a - b);',
    'const t = setTimeout(run, 10);',
    "throw Object.assign(new Error('x'), { code: 'bad_thing' });",
  ]);
  const first = fakeGit({ mergeBase: 'abc1234\n', diff: DIFF });
  const diff = await readLaneDiff('/lane/wt', { runGit: first.runGit });
  assert.equal(diff.read, 'ok');
  assert.deepEqual(
    detectNatureSignals(diff.text),
    { v: 1, matcher: 1, comparator: 1, timer_retry: 1, error_code: 1, files: 1 },
  );
  // The reader runs `merge-base` then `diff` in the lane worktree, the merge-base in the diff range.
  assert.deepEqual(first.calls.map((call) => call.args), [
    ['merge-base', 'main', 'HEAD'],
    ['diff', '--no-color', '--no-ext-diff', 'abc1234..HEAD'],
  ]);
  assert.deepEqual(first.calls.map((call) => call.cwd), ['/lane/wt', '/lane/wt']);

  // A regex added to a TEST file leaves the counts unchanged (the detector skips test trees).
  const withTest = `${DIFF}\n${hunk('tests/x.test.js', ['const re = /foo/;'])}`;
  const second = fakeGit({ mergeBase: 'abc1234', diff: withTest });
  const diff2 = await readLaneDiff('/lane/wt', { runGit: second.runGit });
  assert.deepEqual(detectNatureSignals(diff2.text), detectNatureSignals(diff.text), 'the test file is skipped');
});

test('no worktree, no base and a git failure are reasons — never a throw', async () => {
  assert.equal((await readLaneDiff('')).read, 'no_worktree');
  assert.equal((await readLaneDiff(null)).read, 'no_worktree');
  // No common ancestor with the base: `git merge-base` exits 1 → no_base.
  const noBase = fakeGit({ mergeBaseError: exitOne() });
  assert.equal((await readLaneDiff('/lane/wt', { runGit: noBase.runGit })).read, 'no_base');
  // An empty merge-base output is no_base as well.
  assert.equal((await readLaneDiff('/lane/wt', { runGit: fakeGit({ mergeBase: '' }).runGit })).read, 'no_base');
  // git cannot be launched (ENOENT) → git_failed, never a throw.
  const launch = fakeGit({ mergeBaseError: enoent() });
  assert.equal((await readLaneDiff('/lane/wt', { runGit: launch.runGit })).read, 'git_failed');
  // A diff bigger than maxBuffer → too_large.
  const tooBig = fakeGit({ mergeBase: 'abc1234', diffError: maxBufferError() });
  assert.equal((await readLaneDiff('/lane/wt', { runGit: tooBig.runGit })).read, 'too_large');
  // A caller-supplied base is passed through verbatim.
  const custom = fakeGit({ mergeBase: 'abc1234', diff: '' });
  assert.equal((await readLaneDiff('/lane/wt', { baseRef: 'release', runGit: custom.runGit })).read, 'ok');
  assert.deepEqual(custom.calls[0].args, ['merge-base', 'release', 'HEAD']);
});
