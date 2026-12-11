'use strict';

// @test-inputs: ../lib/program/lane-model.js ../lib/program/lane-model-rules.js ../lib/program/lane-create.js ../lib/program/lane-review-level.js ../lib/program/staffing.js ../lib/lane-policy/lead-policy.js ../lib/lane-policy/role-pair.js ../bin/lead-policy.js

// The seven-step model selection order. Tier: unit — pure functions only (no db, no port, no network, no
// child process). Every id and model name below is INVENTED (route slugs are `portkey-int-example-…`);
// nothing reads a live store, and the env flags are set in before() and restored in after().
//
//   - the seven-step table, one row each, with gates Q2..Q5 still refusing.
//   - 1000 synthetic ticket ids: the step-7 delegate share is 20% ± 3%, and one id is stable.
//   - home unreachable (a throwing `fetchRoutingRules`) → today's class-gate answer + `rules_unavailable`.
//   - the brief's `Model:` line contains every cited rule id.
//   - `CTM_SA_LANE_MODEL_RULES=0` restores today's output byte-for-byte (rules are ignored).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test, before, after } = require('node:test');

const laneModel = require('../lib/program/lane-model');
const rules = require('../lib/program/lane-model-rules');
const { modelBriefLine } = require('../lib/program/lane-create');
// The tree's own layout, never re-spelled (tools/lib-repo-layout.js#projectDirs): the oss export moves
// `packages/ctm/` -> `packages/ctm/`, so a literal directory name is stale there.
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

const RULES_FLAG = rules.LANE_MODEL_RULES_FLAG;
const EXPLORE_FLAG = rules.LANE_EXPLORE_FLAG;
const SAVED = {};
before(() => {
  SAVED[RULES_FLAG] = process.env[RULES_FLAG];
  SAVED[EXPLORE_FLAG] = process.env[EXPLORE_FLAG];
  delete process.env[RULES_FLAG];
  delete process.env[EXPLORE_FLAG];
});
after(() => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// Invented ids only — no real vendor route, host or user appears anywhere in this file.
const DELEGATE = Object.freeze({ model: 'model-alpha', route: 'portkey-example-route', lane: 'routed' });
const HEALTHY = () => ({ healthy: true });
const STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'model-tl-strong', effort: 'high' } }, placement: { prefer_not: [] }, set_by: [],
});

/** The staffing deps `recommendLaneModel`/`defaultChoice` read (no catalog, no network). */
function staffingDeps() {
  return {
    getSetting: (key, def) => (key === 'staffing_defaults' ? STAFFING : def),
    listModelOptions: async () => [],
  };
}

/** The eligibility inputs a `mechanical` lane gets (Q2..Q5 all satisfiable). */
function laneArgs(extra = {}) {
  return {
    harness: 'claude-code',
    laneClass: 'mechanical',
    // Q2 now refuses a WRITING lane that declares no scope, so the fixture declares a
    // real, tracked, repo-relative, NON-protected file (a test that wants the refusal overrides it).
    scopePaths: [`${CTM_DIR}/lib/program/report.js`],
    protectedPaths: [],
    rulings: [],
    delegateDefault: DELEGATE,
    routeHealth: HEALTHY,
    policy: {},
    ticketId: 'ticket-0001',
    needs: [],
    ...extra,
  };
}

/** One active stated rule scoped to a ticket. */
function ticketRule(extra = {}) {
  return {
    id: 'rule-ticket', key: 'routing/stated/abcd1234abcd', origin: 'stated', verdict: null,
    scope: { kind: 'ticket', id: 'ticket-0001' }, model: 'model-beta', route: 'portkey-int-example-beta',
    status: 'active', ...extra,
  };
}

describe('the seven-step selection order', () => {
  test('step 1 — gates Q2..Q5 still refuse the delegate (Q1 is NOT a gate on this path)', async () => {
    const q2 = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], scopePaths: ['lib/migrations/v64-program-store.js'] }), staffingDeps(),
    );
    assert.equal(q2.tier, 'default');
    assert.match(q2.reason, /^protected_path:/, 'Q2 refuses a protected surface');
    const q3 = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], rulings: [{ textVerbatim: 'no delegate model on this program' }] }), staffingDeps(),
    );
    assert.equal(q3.reason, 'ruling_forbids_economy', 'Q3 refuses a forbid ruling');
    const q4 = await laneModel.recommendLaneModel(laneArgs({ rules: [], delegateDefault: null }), staffingDeps());
    assert.equal(q4.reason, 'economy_default_unset', 'Q4 refuses an unset delegate default');
    const q5 = await laneModel.recommendLaneModel(laneArgs({ rules: [], singleWriter: true }), staffingDeps());
    assert.equal(q5.reason, 'single_writer_lane', 'Q5 refuses a single-writer lane');
    // A `design` lane is NOT refused by the rules path (Q1 dissolved): with no deciding rule it explores.
    const design = await laneModel.recommendLaneModel(laneArgs({ rules: [], laneClass: 'design' }), staffingDeps());
    assert.notEqual(design.reason, 'lane_class_default_only', 'Q1 no longer refuses a design lane on the rules path');
  });

  test('step 2 — a stated rule scoped to THIS ticket wins (source stated)', async () => {
    const choice = await laneModel.recommendLaneModel(laneArgs({ rules: [ticketRule()] }), staffingDeps());
    assert.equal(choice.source, 'stated');
    assert.equal(choice.tier, 'default');
    assert.equal(choice.model, 'model-beta');
    assert.equal(choice.route, 'portkey-int-example-beta');
    assert.equal(choice.rules.length, 1);
    assert.equal(choice.rules[0].id, 'rule-ticket');
    // A rule scoped to a DIFFERENT ticket never steers this one.
    const other = await laneModel.recommendLaneModel(
      laneArgs({ rules: [ticketRule({ scope: { kind: 'ticket', id: 'ticket-9999' } })], ticketId: 'ticket-0001' }), staffingDeps(),
    );
    assert.notEqual(other.source, 'stated');
  });

  test('step 3 — a capability lacks rule on the delegate route for a DECLARED need refuses delegate', async () => {
    const rule = {
      id: 'rule-capability', key: 'routing/capability/portkey-example-route/lacks/WebSearch',
      origin: 'capability', verdict: 'lacks', route: 'portkey-example-route', need: 'web_research', status: 'active',
    };
    const refused = await laneModel.recommendLaneModel(laneArgs({ rules: [rule], needs: ['web_research'] }), staffingDeps());
    assert.equal(refused.tier, 'default');
    assert.equal(refused.refusals[0], 'rule-capability', 'the refusal names the capability rule');
    // The same rule is INERT when the need was not declared.
    const inert = await laneModel.recommendLaneModel(laneArgs({ rules: [rule], needs: [] }), staffingDeps());
    assert.notEqual(inert.refusals && inert.refusals[0], 'rule-capability');
  });

  test('step 4 — a learned unfit rule for the delegate model and jobKey refuses delegate', async () => {
    const rule = {
      id: 'rule-unfit', key: 'routing/tl/model-alpha/class=mechanical/unfit', origin: 'summarized', verdict: 'unfit',
      model: 'model-alpha', job: { class: 'mechanical' }, status: 'active',
    };
    const refused = await laneModel.recommendLaneModel(laneArgs({ rules: [rule] }), staffingDeps());
    assert.equal(refused.tier, 'default');
    assert.equal(refused.refusals[0], 'rule-unfit');
    // A DISPUTED rule no longer steers.
    const disputed = await laneModel.recommendLaneModel(laneArgs({ rules: [{ ...rule, status: 'disputed' }] }), staffingDeps());
    assert.notEqual(disputed.refusals && disputed.refusals[0], 'rule-unfit');
  });

  test('step 5 — stated prefer:delegate OR a learned fit rule chooses the delegate', async () => {
    // An `auto` create NEVER lands on economy — step 5 still DECIDES the
    // delegate (its rule is cited and `auto_economy_declined` carries the step's why-token), but the
    // lane runs the TL staffing default. The delegate tier is reached only by an explicit `model_tier`.
    const stated = await laneModel.recommendLaneModel(
      laneArgs({ rules: [{ id: 'rule-delegate', key: 'routing/stated/beefbeefbeef', origin: 'stated', verdict: null, prefer: 'delegate', scope: { kind: 'global' }, status: 'active' }] }),
      staffingDeps(),
    );
    assert.equal(stated.tier, 'default', 'auto declines the economy tier');
    assert.equal(stated.source, 'rule');
    assert.equal(stated.model, 'model-tl-strong', 'the TL staffing default');
    assert.equal(stated.auto_economy_declined, 'owner_stated', 'the step-5 rule still decided the delegate');
    assert.equal(stated.rules[0].id, 'rule-delegate', 'the cited rule survives the decline');
    const learned = await laneModel.recommendLaneModel(
      laneArgs({ rules: [{ id: 'rule-fit-learned', key: 'routing/tl/model-alpha/class=mechanical/fit', origin: 'summarized', verdict: 'fit', model: 'model-alpha', job: { class: 'mechanical' }, status: 'active' }] }),
      staffingDeps(),
    );
    assert.equal(learned.tier, 'default');
    assert.equal(learned.source, 'rule');
    assert.equal(learned.auto_economy_declined, 'rule-fit-learned', 'the deciding rule id rides the decline');
  });

  // The daily job's MEASURED rules are evidence for humans and for the fold, never an instruction to
  // this order. `measured` is not one of the closed ORIGINS above, so `steerableRules` drops the note before
  // any step reads it — proven by the same payload steering under a KNOWN origin.
  test('a MEASURED note never steers: `measured` is not an origin this order acts on', async () => {
    const measured = {
      id: 'rule-measured', key: 'routing/measured/reviewer/bugfix/judgement/ordinary/tools=probe',
      origin: 'measured', role: 'reviewer', verdict: 'insufficient', prefer: 'delegate',
      incumbent: { model: 'model-alpha', route: '' }, condition_key: 'tools=probe', status: 'active',
    };
    const without = await laneModel.recommendLaneModel(laneArgs({ rules: [], needs: ['web_research'] }), staffingDeps());
    const withMeasured = await laneModel.recommendLaneModel(
      laneArgs({ rules: [measured], needs: ['web_research'] }), staffingDeps(),
    );
    assert.equal(rules.ORIGINS.includes('measured'), false, 'the closed origin set omits `measured`');
    assert.equal(JSON.stringify(withMeasured), JSON.stringify(without), 'a measured note changes no field of the choice');
    // The SAME fields DO steer under a known origin — so the invariance above is the origin filter, not
    // a payload the order happens to ignore (step 5: a stated `prefer:delegate`).
    const asStated = await laneModel.recommendLaneModel(
      laneArgs({ rules: [{ ...measured, origin: 'stated', verdict: null }], needs: ['web_research'] }), staffingDeps(),
    );
    assert.notEqual(JSON.stringify(asStated), JSON.stringify(without), 'the same fields DO steer under a known origin');
  });

  test('step 6 — a stated prefer:default chooses the TL default', async () => {
    const choice = await laneModel.recommendLaneModel(
      laneArgs({ rules: [{ id: 'rule-default', key: 'routing/stated/cafecafecafe', origin: 'stated', verdict: null, prefer: 'default', scope: { kind: 'global' }, status: 'active' }] }),
      staffingDeps(),
    );
    assert.equal(choice.tier, 'default');
    assert.equal(choice.source, 'stated');
    assert.equal(choice.model, 'model-tl-strong');
  });

  test('step 7 — no deciding rule: deterministic exploration, else the TL default', async () => {
    // Find one ticket in and one out of the 1-in-5 share (deterministic by construction).
    let inside = null;
    let outside = null;
    for (let i = 0; i < 50 && (!inside || !outside); i += 1) {
      const id = `ticket-${i}`;
      if (rules.exploreFor(id)) inside = inside || id;
      else outside = outside || id;
    }
    const explored = await laneModel.recommendLaneModel(laneArgs({ rules: [], laneClass: 'design', ticketId: inside }), staffingDeps());
    assert.equal(explored.tier, 'default', 'even a step-7 exploration draw declines economy on auto');
    assert.equal(explored.source, 'rule');
    assert.equal(explored.auto_economy_declined, 'exploration', 'the exploration draw is still recorded as the cause');
    const plain = await laneModel.recommendLaneModel(laneArgs({ rules: [], laneClass: 'design', ticketId: outside }), staffingDeps());
    assert.equal(plain.tier, 'default');
    assert.equal(plain.reason, 'no_deciding_rule');
  });

  test('step 7 — legacy: a lane the class gate already sends to the delegate keeps it when no rule decides', async () => {
    let outside = null;
    for (let i = 0; i < 50 && !outside; i += 1) if (!rules.exploreFor(`ticket-${i}`)) outside = `ticket-${i}`;
    const choice = await laneModel.recommendLaneModel(laneArgs({ rules: [], ticketId: outside }), staffingDeps());
    assert.equal(choice.tier, 'default', 'the auto path never lands on economy');
    assert.equal(choice.source, 'rule');
    assert.equal(choice.auto_economy_declined, 'lane_class_economy_eligible', 'the class gate is the recorded cause');
  });
});

describe('exploration is 1-in-5 and deterministic', () => {
  test('1000 synthetic ticket ids give a delegate share of 20% ± 3%, and one id is stable', () => {
    let delegate = 0;
    for (let i = 0; i < 1000; i += 1) {
      const id = `run-${i}-ticket`;
      const decision = rules.selectLaneModel({
        eligibility: { allowed: true, delegate_default: DELEGATE, reason: 'lane_class_economy_eligible' },
        fallback: { model: 'model-tl-strong' },
        rules: [], needs: [], jobKey: { laneClass: 'mechanical' }, ticketId: id,
      });
      if (decision.tier === 'economy' && decision.source === 'exploration') delegate += 1;
    }
    const share = delegate / 1000;
    assert.ok(share >= 0.17 && share <= 0.23, `delegate share ${share} outside 20% ± 3%`);
    const id = 'run-7-ticket';
    assert.equal(rules.exploreFor(id), rules.exploreFor(id), 'the same id always answers the same way');
  });

  test('CTM_SA_LANE_EXPLORE=0 makes step 7 always answer the TL default', async () => {
    process.env[EXPLORE_FLAG] = '0';
    try {
      let inside = null;
      for (let i = 0; i < 50 && !inside; i += 1) if (rules.exploreFor(`ticket-${i}`)) inside = `ticket-${i}`;
      const choice = await laneModel.recommendLaneModel(laneArgs({ rules: [], laneClass: 'design', ticketId: inside }), staffingDeps());
      assert.equal(choice.tier, 'default');
      assert.equal(choice.reason, 'no_deciding_rule');
    } finally {
      delete process.env[EXPLORE_FLAG];
    }
  });
});

describe('home unreachable → legacy class gate + rules_unavailable', () => {
  test('a throwing fetchRoutingRules leaves today\'s answer and marks the outage', async () => {
    const deps = { ...staffingDeps(), fetchRoutingRules: async () => { throw new Error('home down'); } };
    const offline = await laneModel.recommendLaneModel(laneArgs(), deps);
    assert.equal(offline.rules_unavailable, true, 'the outage is visible on the choice');
    // The read's REAL cause rides beside the marker — a plain throw (no `code`) says `threw`.
    assert.equal(offline.rules_unavailable_reason, 'threw', 'the outage cause is not flattened away');
    // Today's answer, apart from the two outage markers.
    const { rules_unavailable: _marker, rules_unavailable_reason: _cause, ...rest } = offline;
    assert.equal(_marker, true);
    const legacy = await laneModel.recommendLaneModel(laneArgs(), { ...staffingDeps(), fetchRoutingRules: undefined });
    assert.deepEqual(rest, legacy, 'the outage answer is the legacy one');
    // A design lane is refused by the legacy class gate while offline (Q1 still applies here).
    const design = await laneModel.recommendLaneModel(laneArgs({ laneClass: 'design' }), deps);
    assert.equal(design.rules_unavailable, true);
    assert.equal(design.refusals[0], 'lane_class_default_only', 'Q1 is the legacy fallback when rules are unavailable');
  });

  test('a rules-aware fetch that succeeds runs the order', async () => {
    const deps = { ...staffingDeps(), fetchRoutingRules: async () => ({ ok: true, rules: [ticketRule()] }) };
    const choice = await laneModel.recommendLaneModel(laneArgs(), deps);
    assert.equal(choice.source, 'stated');
    assert.equal(choice.model, 'model-beta');
    assert.equal(choice.rules_unavailable, undefined);
  });
});

describe('the brief\'s Model: line names every cited rule', () => {
  test('cited rules render as rules=<ids>, related versions as related=<ids>', async () => {
    const choice = await laneModel.recommendLaneModel(laneArgs({ rules: [ticketRule()] }), staffingDeps());
    const line = modelBriefLine(choice);
    assert.match(line, /rules=rule-ticket/, `line names the cited rule: ${line}`);
    const relatedChoice = {
      tier: 'default', model: 'model-tl-strong', route: null, effort: null,
      reason: 'no_deciding_rule', source: 'rule', refusals: [],
      rules_related: [{ id: 'rule-related', key: 'routing/tl/model-alphav2/class=mechanical/fit', origin: 'summarized', verdict: 'related', counts: null }],
    };
    assert.match(modelBriefLine(relatedChoice), /related=rule-related/, 'a same-family other-version rule shows as related');
    // No cited rules ⇒ no suffix at all (a legacy line is unchanged).
    assert.equal(
      modelBriefLine({ tier: 'default', model: 'model-tl-strong', route: null, effort: null, reason: 'tl_staffing_default', source: 'rule' }),
      'Model: model-tl-strong (native) · tier=TL default · why=tl_staffing_default',
    );
  });
});

describe('CTM_SA_LANE_MODEL_RULES=0 restores today\'s output byte-for-byte', () => {
  test('with the flag off, provided rules are ignored and the choice is the legacy object', async () => {
    const legacy = await laneModel.recommendLaneModel(laneArgs(), staffingDeps());
    process.env[RULES_FLAG] = '0';
    try {
      const withRules = await laneModel.recommendLaneModel(laneArgs({ rules: [ticketRule()] }), staffingDeps());
      assert.deepEqual(withRules, legacy, 'flag off ignores the rules entirely');
      const offline = await laneModel.recommendLaneModel(
        laneArgs(), { ...staffingDeps(), fetchRoutingRules: async () => { throw new Error('down'); } },
      );
      assert.deepEqual(offline, legacy, 'flag off never even fetches, so no marker appears');
      assert.equal(offline.rules_unavailable, undefined);
    } finally {
      delete process.env[RULES_FLAG];
    }
  });
});

// =====================================================================================================
// The create-time LEAD POLICY on the AUTO path.
//
// The policy is the `leadPolicy` input object the create site (resolveLaneReview) builds; the AUTO path
// (selectLaneModel/rulesChoice) reads it and decides the lane's LEAD ROLE (never a model). An
// explicit `model_tier`, and a stated owner rule, keep today's behaviour exactly.
// =====================================================================================================

const laneReviewLevel = require('../lib/program/lane-review-level');
const { pairKeyOf } = require('../lib/lane-policy/role-pair');
const { BREAKEVEN_DEFAULT, PROBATION_CONCURRENT_MAX } = require('../lib/lane-policy/lead-policy');

// The pair key the fixture's (strong, economy) roles hash to — computed, never a bare hex literal beside a
// `*Key` name (the test-literal rule). `pairKeyOf` is the SAME digest role-pair.js exposes.
const PAIR_KEY = pairKeyOf('model-tl-strong', 'model-alpha');
const CELL = 'bugfix/recipe/ordinary';

/** The leadPolicy input the create site hands the recommender, with per-row overrides. */
function policy(extra = {}) {
  return {
    cell: CELL, workType: 'bugfix', nature: 'recipe', risk: 'ordinary',
    pair: { pairKey: PAIR_KEY, degenerate: false },
    calibration: null, economyInFlightForCell: 0, explore: false, stated: null, review: 'L1', ...extra,
  };
}

/** A well-formed calibration record for a cell rule. */
const calibration = (state, lead, extra = {}) => ({
  state, lead, n: 12, bad: 0, upper95: 0.26, lower95: 0, breakeven: BREAKEVEN_DEFAULT, level: 'cell', ...extra,
});

/** The `selectLaneModel` input for a lane (the recommender builds this); `leadPolicy` rides at top level. */
function selectArgs(extra = {}) {
  return {
    eligibility: { allowed: true, reason: 'lane_class_economy_eligible', delegate_default: DELEGATE },
    fallback: { model: 'model-tl-strong', route: null, effort: null, reason: 'tl_staffing_default', source: 'rule' },
    rules: [], needs: [], jobKey: { laneClass: 'mechanical', shape: null }, ticketId: 'ticket-0001',
    exploreOneIn: 5, ...extra,
  };
}

describe('selectLaneModel decides the LEAD from the policy', () => {
  test('a judgement cell is a strong lead (basis default), whatever the calibration says', () => {
    const d = rules.selectLaneModel(selectArgs({ leadPolicy: policy({ nature: 'judgement', cell: 'bugfix/judgement/ordinary' }) }));
    assert.equal(d.tier, 'default', 'strong maps to the default tier');
    assert.equal(d.source, 'policy');
    assert.equal(d.reason, 'default');
    assert.equal(d.policy.lead, 'strong');
    assert.equal(d.policy.basis, 'default');
    assert.equal(d.policy.review, null, 'a strong lead records no review');
  });

  test('a recipe cell with a calibrated economy rule is an economy lead (basis calibrated)', () => {
    const d = rules.selectLaneModel(selectArgs({ leadPolicy: policy({ calibration: calibration('calibrated', 'economy') }) }));
    assert.equal(d.tier, 'economy');
    assert.equal(d.source, 'policy');
    assert.equal(d.reason, 'calibrated');
    assert.equal(d.policy.lead, 'economy');
    assert.equal(d.policy.review, 'L1', 'the caller-computed review rides an economy lead');
  });

  test('a protected-risk recipe cell is a strong lead whatever the calibration says', () => {
    const d = rules.selectLaneModel(selectArgs({
      leadPolicy: policy({ risk: 'protected', cell: 'bugfix/recipe/protected', calibration: calibration('calibrated', 'economy') }),
    }));
    assert.equal(d.policy.lead, 'strong');
    assert.equal(d.policy.basis, 'fixed');
  });

  test('a degenerate pair is a strong lead, basis single_model', () => {
    const d = rules.selectLaneModel(selectArgs({ leadPolicy: policy({ pair: { pairKey: null, degenerate: true } }) }));
    assert.equal(d.policy.lead, 'strong');
    assert.equal(d.policy.basis, 'single_model');
    assert.equal(d.tier, 'default');
  });

  test('a demoted cell is strong; with explore it is economy (basis demoted, reason exploration)', () => {
    const demoted = rules.selectLaneModel(selectArgs({ leadPolicy: policy({ calibration: calibration('demoted', 'strong') }) }));
    assert.equal(demoted.policy.lead, 'strong');
    assert.equal(demoted.policy.basis, 'demoted');
    const explored = rules.selectLaneModel(selectArgs({
      leadPolicy: policy({ calibration: calibration('demoted', 'strong'), explore: true }),
    }));
    assert.equal(explored.tier, 'economy');
    assert.equal(explored.policy.basis, 'demoted');
    assert.ok(explored.policy.reasons.includes('exploration'), 'the exploration reason is named');
  });

  test('probation at the concurrency cap flips the lead to strong (basis probation_cap)', () => {
    const atCap = rules.selectLaneModel(selectArgs({
      leadPolicy: policy({ calibration: calibration('probation', 'economy'), economyInFlightForCell: PROBATION_CONCURRENT_MAX }),
    }));
    assert.equal(atCap.policy.lead, 'strong');
    assert.equal(atCap.policy.basis, 'probation_cap');
    const underCap = rules.selectLaneModel(selectArgs({
      leadPolicy: policy({ calibration: calibration('probation', 'economy'), economyInFlightForCell: PROBATION_CONCURRENT_MAX - 1 }),
    }));
    assert.equal(underCap.policy.lead, 'economy');
    assert.equal(underCap.policy.basis, 'probation');
  });

  test('no leadPolicy input ⇒ today\'s path, and no `policy` key on the decision', () => {
    const d = rules.selectLaneModel(selectArgs());
    assert.equal(d.source, 'rule');
    assert.equal(d.reason, 'no_deciding_rule');
    assert.equal(d.policy, undefined, 'the non-policy branch attaches no policy');
  });
});

describe('recommendLaneModel forwards and attaches the policy', () => {
  test('a calibrated economy recipe cell lands the DELEGATE model, with the policy on the choice', async () => {
    const choice = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ calibration: calibration('calibrated', 'economy') }) }), staffingDeps(),
    );
    assert.equal(choice.tier, 'economy');
    assert.equal(choice.model, 'model-alpha', 'the economy lead is the delegate default');
    assert.equal(choice.route, 'portkey-example-route');
    assert.equal(choice.source, 'policy');
    assert.equal(choice.auto_economy_declined, undefined, 'a policy economy is NOT declined by the auto rule');
    assert.equal(choice.policy.lead, 'economy');
    assert.equal(choice.policy.basis, 'calibrated');
    assert.equal(choice.policy.review, 'L1');
  });

  test('a judgement cell keeps the TL staffing default, with a strong policy on the choice', async () => {
    const choice = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ nature: 'judgement', cell: 'bugfix/judgement/ordinary' }) }), staffingDeps(),
    );
    assert.equal(choice.tier, 'default');
    assert.equal(choice.model, 'model-tl-strong');
    assert.equal(choice.policy.lead, 'strong');
    assert.equal(choice.policy.basis, 'default');
  });

  test('a stated prefer:default rule outranks the policy (source stated, no policy)', async () => {
    const choice = await laneModel.recommendLaneModel(
      laneArgs({
        rules: [{ id: 'rule-default', key: 'routing/stated/cafecafecafe', origin: 'stated', verdict: null, prefer: 'default', scope: { kind: 'global' }, status: 'active' }],
        leadPolicy: policy({ calibration: calibration('calibrated', 'economy') }),
      }),
      staffingDeps(),
    );
    assert.equal(choice.source, 'stated');
    assert.equal(choice.tier, 'default');
    assert.equal(choice.policy, undefined, 'the stated rule won, so no policy decided');
  });

  test('a stated prefer:delegate rule outranks the policy too', async () => {
    const choice = await laneModel.recommendLaneModel(
      laneArgs({
        rules: [{ id: 'rule-delegate', key: 'routing/stated/beefbeefbeef', origin: 'stated', verdict: null, prefer: 'delegate', scope: { kind: 'global' }, status: 'active' }],
        leadPolicy: policy({ nature: 'judgement', cell: 'bugfix/judgement/ordinary' }),
      }),
      staffingDeps(),
    );
    // The stated step 5a decided delegate; auto declines economy, recording the stated rule as the
    // cause — the policy never ran.
    assert.equal(choice.tier, 'default');
    assert.equal(choice.auto_economy_declined, 'owner_stated');
    assert.equal(choice.policy, undefined);
  });

  test('an explicit model_tier is untouched by any leadPolicy', async () => {
    const economy = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], modelTier: 'economy', leadPolicy: policy({ nature: 'judgement', cell: 'bugfix/judgement/ordinary' }) }),
      staffingDeps(),
    );
    assert.equal(economy.tier, 'economy');
    assert.equal(economy.source, 'rule', 'the legacy economy request path');
    assert.equal(economy.policy, undefined, 'an explicit tier never consults the policy');
    const dflt = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], modelTier: 'default', leadPolicy: policy({ calibration: calibration('calibrated', 'economy') }) }),
      staffingDeps(),
    );
    assert.equal(dflt.tier, 'default');
    assert.equal(dflt.source, 'rule');
    assert.equal(dflt.policy, undefined);
  });

  test('a PROBATION recipe cell on auto RUNS the economy lead (owner ruling)', async () => {
    const choice = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ calibration: calibration('probation', 'economy') }) }), staffingDeps(),
    );
    assert.equal(choice.tier, 'economy', 'the owner ruling supersedes the auto-never-economy rule for a probation recipe cell');
    assert.equal(choice.model, 'model-alpha', 'the economy lead is the delegate default');
    assert.equal(choice.route, 'portkey-example-route');
    assert.equal(choice.source, 'policy');
    assert.equal(choice.auto_economy_declined, undefined, 'nothing was declined');
    assert.equal(choice.policy.lead, 'economy', 'the marker says the economy role leads');
    assert.equal(choice.policy.basis, 'probation');
    assert.equal(choice.policy.review, 'L1', 'one strong final review at the cell level (≥ L1)');
    assert.ok(choice.policy.reasons.includes(laneModel.OWNER_PROBATION_REASON), 'the probation reason is recorded');
    assert.ok(!choice.policy.reasons.includes('auto_never_economy'), 'no decline is recorded');
  });

  test('a recipe cell with NO rule yet (probation) on auto runs the economy lead too', async () => {
    const choice = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ calibration: null }) }), staffingDeps(),
    );
    assert.equal(choice.tier, 'economy');
    assert.equal(choice.model, 'model-alpha');
    assert.equal(choice.auto_economy_declined, undefined);
    assert.equal(choice.policy.lead, 'economy');
    assert.equal(choice.policy.basis, 'probation');
    assert.equal(choice.policy.review, 'L1', 'the review is the cell level, never below L1');
    assert.ok(choice.policy.reasons.includes(laneModel.OWNER_PROBATION_REASON));
  });

  test('a probation recipe lane AT the concurrency cap is STRONG (basis probation_cap)', async () => {
    const atCap = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ calibration: calibration('probation', 'economy'), economyInFlightForCell: PROBATION_CONCURRENT_MAX }) }),
      staffingDeps(),
    );
    assert.equal(atCap.tier, 'default', 'the cap keeps the lane on the TL default');
    assert.equal(atCap.model, 'model-tl-strong');
    assert.equal(atCap.policy.lead, 'strong');
    assert.equal(atCap.policy.basis, 'probation_cap');
    assert.equal(atCap.auto_economy_declined, undefined, 'a strong probation_cap lead is not a declined economy');
    // One under the cap is still economy-led.
    const underCap = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ calibration: calibration('probation', 'economy'), economyInFlightForCell: PROBATION_CONCURRENT_MAX - 1 }) }),
      staffingDeps(),
    );
    assert.equal(underCap.tier, 'economy');
    assert.equal(underCap.policy.lead, 'economy');
    assert.equal(underCap.policy.basis, 'probation');
  });

  test('judgement, protected, demoted (explore on/off) and no-code are unchanged (declined, strong)', async () => {
    // judgement → strong, basis default (no decline field: nothing was ever economy).
    const judgement = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ nature: 'judgement', cell: 'bugfix/judgement/ordinary' }) }), staffingDeps(),
    );
    assert.equal(judgement.tier, 'default');
    assert.equal(judgement.policy.lead, 'strong');
    assert.equal(judgement.policy.basis, 'default');
    assert.ok(!judgement.policy.reasons.includes(laneModel.OWNER_PROBATION_REASON));
    // protected → strong, basis fixed.
    const protectedLane = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ risk: 'protected', cell: 'bugfix/recipe/protected' }) }), staffingDeps(),
    );
    assert.equal(protectedLane.tier, 'default');
    assert.equal(protectedLane.policy.lead, 'strong');
    assert.equal(protectedLane.policy.basis, 'fixed');
    // demoted, explore OFF → strong, basis demoted (its own branch — nothing to decline).
    const demotedOff = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ calibration: calibration('demoted', 'strong'), explore: false }) }), staffingDeps(),
    );
    assert.equal(demotedOff.tier, 'default');
    assert.equal(demotedOff.policy.lead, 'strong');
    assert.equal(demotedOff.policy.basis, 'demoted');
    assert.equal(demotedOff.auto_economy_declined, undefined);
    // demoted, explore ON → the exploration draw is DECLINED (the owner ruling covers recipe-on-probation only).
    const demotedOn = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ calibration: calibration('demoted', 'strong'), explore: true }) }), staffingDeps(),
    );
    assert.equal(demotedOn.tier, 'default');
    assert.equal(demotedOn.auto_economy_declined, 'demoted', 'the exploration draw is still declined');
    assert.equal(demotedOn.policy.lead, 'strong');
    assert.equal(demotedOn.policy.basis, 'demoted');
  });

  test('a no-code cell on auto is DECLINED to the TL default too', async () => {
    const choice = await laneModel.recommendLaneModel(
      laneArgs({ rules: [], leadPolicy: policy({ nature: 'none', cell: 'docs/none/ordinary', calibration: null }) }), staffingDeps(),
    );
    assert.equal(choice.tier, 'default');
    assert.equal(choice.model, 'model-tl-strong');
    assert.equal(choice.auto_economy_declined, 'fixed');
    assert.equal(choice.policy.lead, 'strong');
    assert.equal(choice.policy.basis, 'fixed');
  });

  test('a recipe TOOLING lane on probation is economy-led with review ≥ L2 (the CELL level)', async () => {
    const TOOLING_PATH = laneModel.TOOLING_GLOBS[0].replace('*', 'file-size');
    const built = laneReviewLevel.buildLeadPolicy({
      cell: { cell: 'tooling/recipe/gate_tooling', workType: 'tooling', nature: 'recipe', risk: 'gate_tooling' },
      rolePair: { pairKey: PAIR_KEY, degenerate: false },
      ruleArgs: { scopePaths: [TOOLING_PATH], protectedPaths: [], policy: {} },
    });
    assert.equal(built.review, 'L2', 'the review is the cell level — L2 for gate_tooling, not L1');
    const choice = await laneModel.recommendLaneModel(laneArgs({ rules: [], leadPolicy: built }), staffingDeps());
    assert.equal(choice.tier, 'economy');
    assert.equal(choice.policy.lead, 'economy');
    assert.equal(choice.policy.basis, 'probation');
    assert.equal(choice.policy.review, 'L2', 'the economy lead keeps the gate_tooling cell level L2');
    assert.ok(choice.policy.reasons.includes(laneModel.OWNER_PROBATION_REASON));
  });

  test('the cell calibration is read from the FETCHED rules (no pre-fetched list)', async () => {
    const cellRule = {
      id: 'rule-cell', key: `routing/cell/${PAIR_KEY}/${CELL}`, origin: 'calibrated', job: CELL,
      verdict: 'calibrated', prefer: 'economy', counts: { n: 12, bad: 0 }, status: 'active',
    };
    const choice = await laneModel.recommendLaneModel(
      laneArgs({ rules: undefined, leadPolicy: policy({ calibration: null }) }),
      { ...staffingDeps(), fetchRoutingRules: async () => [cellRule] },
    );
    assert.equal(choice.tier, 'economy', 'the fetched calibrated rule earns the economy lead');
    assert.equal(choice.source, 'policy');
    assert.equal(choice.policy.basis, 'calibrated');
    assert.equal(choice.policy.lead, 'economy');
    assert.equal(choice.auto_economy_declined, undefined, 'a calibrated economy is NOT declined');
  });

  test('a rule with NO key is matched by its string `job` (the cell) and `pair_key`', async () => {
    const cellRule = {
      origin: 'calibrated', job: CELL, pair_key: PAIR_KEY, verdict: 'calibrated', prefer: 'economy',
      counts: { n: 12, bad: 0 }, status: 'active',
    };
    const hit = await laneModel.recommendLaneModel(
      laneArgs({ leadPolicy: policy({ calibration: null }) }),
      { ...staffingDeps(), fetchRoutingRules: async () => [cellRule] },
    );
    assert.equal(hit.policy.basis, 'calibrated', 'job === cell plus the matching pair_key is the cell rule');
    // the SAME job under ANOTHER pair_key is ignored → probation → the economy lead is kept.
    const miss = await laneModel.recommendLaneModel(
      laneArgs({ leadPolicy: policy({ calibration: null }) }),
      { ...staffingDeps(), fetchRoutingRules: async () => [{ ...cellRule, pair_key: pairKeyOf('x', 'y') }] },
    );
    assert.equal(miss.tier, 'economy', 'no matching cell rule ⇒ probation ⇒ the economy lead');
    assert.equal(miss.policy.basis, 'probation');
    assert.equal(miss.policy.lead, 'economy');
  });
});

describe('the calibration and probation-count helpers', () => {
  test('cellRuleLevel matches the exact cell, the parent form, and nothing else', () => {
    assert.equal(laneReviewLevel.cellRuleLevel(`routing/cell/${PAIR_KEY}/bugfix/recipe/ordinary`, PAIR_KEY, CELL), 'cell');
    assert.equal(laneReviewLevel.cellRuleLevel(`routing/cell/${PAIR_KEY}/*/recipe/ordinary`, PAIR_KEY, CELL), 'parent');
    // another pair, a different risk/nature, or a malformed key never matches.
    assert.equal(laneReviewLevel.cellRuleLevel(`routing/cell/${pairKeyOf('x', 'y')}/bugfix/recipe/ordinary`, PAIR_KEY, CELL), null);
    assert.equal(laneReviewLevel.cellRuleLevel(`routing/cell/${PAIR_KEY}/bugfix/recipe/protected`, PAIR_KEY, CELL), null);
    assert.equal(laneReviewLevel.cellRuleLevel('routing/stated/x', PAIR_KEY, CELL), null);
  });

  test('a malformed calibration rule is IGNORED (treated as no calibration)', () => {
    const key = `routing/cell/${PAIR_KEY}/bugfix/recipe/ordinary`;
    assert.equal(laneReviewLevel.cellCalibration([], PAIR_KEY, CELL), null, 'no rules ⇒ no calibration');
    // no counts ⇒ probation (ignored)
    assert.equal(laneReviewLevel.cellCalibration([{ key, status: 'active', verdict: 'calibrated', prefer: 'economy' }], PAIR_KEY, CELL), null);
    // an unknown verdict ⇒ ignored
    assert.equal(laneReviewLevel.cellCalibration([{ key, status: 'active', verdict: 'yolo', prefer: 'economy', counts: { n: 1, bad: 0 } }], PAIR_KEY, CELL), null);
    // a non-active rule ⇒ ignored
    assert.equal(laneReviewLevel.cellCalibration([{ key, status: 'disputed', verdict: 'calibrated', prefer: 'economy', counts: { n: 1, bad: 0 } }], PAIR_KEY, CELL), null);
    // a well-formed rule maps to the calibration record
    const cal = laneReviewLevel.cellCalibration(
      [{ key, status: 'active', verdict: 'calibrated', prefer: 'economy', counts: { n: 12, bad: 1, upper95: 0.3, lower95: 0.01, breakeven: BREAKEVEN_DEFAULT } }],
      PAIR_KEY, CELL,
    );
    assert.equal(cal.state, 'calibrated');
    assert.equal(cal.lead, 'economy');
    assert.equal(cal.n, 12);
    assert.equal(cal.bad, 1);
    assert.equal(cal.level, 'cell');
  });

  test('the probation count reads the whole store, counting only the SAME pair+cell, not-ended, economy/probation — across every program', () => {
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT, model_choice_json TEXT, ended_json TEXT, created_at TEXT)');
    const insert = db.prepare('INSERT INTO program_lanes (ticket_id, program_id, model_choice_json, ended_json, created_at) VALUES (?, ?, ?, ?, ?)');
    const mc = (p) => JSON.stringify({ policy: p });
    // two of the right kind (same pair+cell, probation, economy, open)
    insert.run('t1', 'p1', mc({ lead: 'economy', basis: 'probation', pairKey: PAIR_KEY, cell: CELL }), null, '2026-01-01');
    insert.run('t2', 'p1', mc({ lead: 'economy', basis: 'probation', pairKey: PAIR_KEY, cell: CELL }), null, '2026-01-02');
    // wrong lead / basis / pair / cell / ended — none counts
    insert.run('t3', 'p1', mc({ lead: 'strong', basis: 'probation', pairKey: PAIR_KEY, cell: CELL }), null, '2026-01-03');
    insert.run('t4', 'p1', mc({ lead: 'economy', basis: 'calibrated', pairKey: PAIR_KEY, cell: CELL }), null, '2026-01-04');
    insert.run('t5', 'p1', mc({ lead: 'economy', basis: 'probation', pairKey: pairKeyOf('x', 'y'), cell: CELL }), null, '2026-01-05');
    insert.run('t6', 'p1', mc({ lead: 'economy', basis: 'probation', pairKey: PAIR_KEY, cell: 'bugfix/recipe/protected' }), null, '2026-01-06');
    insert.run('t7', 'p1', mc({ lead: 'economy', basis: 'probation', pairKey: PAIR_KEY, cell: CELL }), JSON.stringify({ at: '2026-01-01' }), '2026-01-07');
    // The count is STORE-WIDE per (pair, cell), so a matching lane under ANOTHER program counts too.
    insert.run('t8', 'p2', mc({ lead: 'economy', basis: 'probation', pairKey: PAIR_KEY, cell: CELL }), null, '2026-01-08');
    assert.equal(laneReviewLevel.economyInFlightForCell(db, PAIR_KEY, CELL), 3, 'the two p1 lanes AND the p2 lane — the count spans every program');
    assert.equal(laneReviewLevel.economyInFlightForCell(db, pairKeyOf('x', 'y'), CELL), 1, 'the other pair sees its own lane');
    assert.equal(laneReviewLevel.economyInFlightForCell(db, PAIR_KEY, 'other/cell/here'), 0);
    assert.equal(laneReviewLevel.economyInFlightForCell(null, PAIR_KEY, CELL), 0, 'an unreadable store counts nothing');
    db.close();
  });
});

describe('resolveLaneReview builds the policy and attaches it end to end', () => {
  const CTM_REL = `${CTM_DIR}/lib/program/report.js`;
  const reviewRuleArgs = (extra = {}) => ({
    harness: 'claude-code', laneClass: 'mechanical', scopePaths: [CTM_REL], rules: [], delegateDefault: DELEGATE,
    ticketId: 'ticket-0001', ...extra,
  });
  const call = (args, ruleArgs, deps = {}, staffing = staffingDeps()) => laneReviewLevel.resolveLaneReview({
    args, ruleArgs, harness: 'claude-code', staffingDeps: staffing, deps, programId: 'prog-1', laneArgs: {},
  });
  // A git workspace + a git probe that always resolves, so a declared `recipe_ref` makes the cell NATURE
  // `recipe` (the one nature whose lead the calibration may move).
  const GIT_DEPS = { runGit: async () => ({ status: 0, stdout: '', stderr: '' }) };
  const callRecipe = (args, ruleArgs, deps = {}, staffing = staffingDeps()) => laneReviewLevel.resolveLaneReview({
    args, ruleArgs, workspace: { kind: 'git', path: '/tmp/ctm-lane-policy-fixture' },
    harness: 'claude-code', staffingDeps: staffing, deps: { ...GIT_DEPS, ...deps }, programId: 'prog-1', laneArgs: {},
  });

  test('a judgement lane carries a strong policy on the choice and the marker input', async () => {
    const r = await call({ work_type: 'bugfix', nature: 'judgement' }, reviewRuleArgs());
    assert.equal(r.lanePolicy.cell.cell, 'bugfix/judgement/ordinary');
    assert.equal(r.lanePolicy.policy.lead, 'strong');
    assert.equal(r.lanePolicy.policy.basis, 'default');
    assert.equal(r.modelChoice.policy.lead, 'strong');
  });

  test('no resolvable work_type ⇒ no cell ⇒ no policy key (today\'s path)', async () => {
    const r = await call({}, reviewRuleArgs({ scopePaths: [] }));
    assert.equal(r.lanePolicy.cell, null);
    assert.equal(r.lanePolicy.policy, null);
    assert.equal(r.modelChoice.policy, undefined);
  });

  test('with CTM_LEAD_POLICY=0 the create site never builds a policy', async () => {
    const saved = process.env.CTM_LEAD_POLICY;
    process.env.CTM_LEAD_POLICY = '0';
    try {
      const r = await call({ work_type: 'bugfix', nature: 'judgement' }, reviewRuleArgs());
      assert.equal(r.lanePolicy.cell.cell, 'bugfix/judgement/ordinary', 'the cell still resolves');
      assert.equal(r.lanePolicy.policy, null, 'but no policy is built');
      assert.equal(r.modelChoice.policy, undefined);
    } finally {
      if (saved === undefined) delete process.env.CTM_LEAD_POLICY;
      else process.env.CTM_LEAD_POLICY = saved;
    }
  });

  test('an explicit model_tier request is untouched even with a cell+pair', async () => {
    const r = await call({ work_type: 'bugfix', nature: 'judgement' }, reviewRuleArgs({ modelTier: 'economy' }));
    assert.equal(r.modelChoice.tier, 'economy');
    assert.equal(r.lanePolicy.policy, null, 'the explicit tier skips the policy');
  });

  test('a no-code lane on the auto path carries a STRONG policyLead (the marker says what leads)', async () => {
    const r = await call({ work_type: 'docs' }, reviewRuleArgs());
    assert.equal(r.lanePolicy.cell.nature, 'none', 'a no-code type has nature none');
    assert.match(r.lanePolicy.cell.cell, /^docs\/none\//);
    assert.equal(r.lanePolicy.policy.lead, 'strong', 'the marker input leads with the TL default');
    assert.equal(r.lanePolicy.policy.basis, 'fixed');
    assert.equal(r.modelChoice.tier, 'default', 'auto never lands the no-code lane on economy');
    assert.equal(r.modelChoice.auto_economy_declined, 'fixed');
  });

  test('a calibrated cell rule FETCHED through the recommender earns the economy lead end to end', async () => {
    const cellRule = {
      id: 'rule-cell', key: `routing/cell/${PAIR_KEY}/${CELL}`, origin: 'calibrated', job: CELL,
      verdict: 'calibrated', prefer: 'economy', counts: { n: 12, bad: 0 }, status: 'active',
    };
    const r = await callRecipe(
      { work_type: 'bugfix', recipe_ref: CTM_REL }, reviewRuleArgs({ rules: undefined }),
      {}, { ...staffingDeps(), fetchRoutingRules: async () => [cellRule] },
    );
    assert.equal(r.lanePolicy.cell.cell, CELL, 'a declared recipe_ref makes the cell recipe');
    assert.equal(r.lanePolicy.policy.basis, 'calibrated');
    assert.equal(r.lanePolicy.policy.lead, 'economy');
    assert.equal(r.modelChoice.tier, 'economy');
  });

  test('a probation recipe lane created end to end is economy-led; the marker says economy/probation', async () => {
    // No cell rule ⇒ probation. The owner ruling keeps the recipe lane on the economy lead end to end.
    const r = await callRecipe({ work_type: 'bugfix', recipe_ref: CTM_REL }, reviewRuleArgs({ rules: [] }));
    assert.equal(r.lanePolicy.cell.cell, CELL, 'a declared recipe_ref makes the cell recipe');
    assert.ok(r.modelChoice.policy, 'the policy rides the choice');
    assert.equal(r.modelChoice.tier, 'economy', 'the probation recipe lane stays on the economy lead');
    assert.equal(r.modelChoice.model, 'model-alpha', 'the economy lead is the delegate default');
    assert.equal(r.modelChoice.auto_economy_declined, undefined, 'nothing was declined');
    // The marker fields lane-workspace.js writes from `lanePolicy.policy`.
    assert.equal(r.lanePolicy.policy.lead, 'economy', 'marker policyLead');
    assert.equal(r.lanePolicy.policy.basis, 'probation', 'marker policyBasis');
    assert.equal(r.reviewLevel.level, 'L1', 'one strong final review at the cell level');
  });
});

// =====================================================================================================
// `bin/lead-policy.js explain` (the read-only CLI).
// MOVED here from tests/lane-policy-lead-policy.test.js: that file must not require bin/lead-policy.js
// (test-reach-lint: the CLI pulled a 1031-module closure and tipped 4 hubs over the 25% ceiling). This
// file already reaches lib/program/lane-review-level.js through its resolveLaneReview cases, so the edge
// adds no new test reach. Every id below is invented; the fixture rules file lives in a fresh mkdtemp dir.
// =====================================================================================================
const explainCli = require('../bin/lead-policy.js');
// --- `bin/lead-policy.js explain` (the read-only CLI) --------------------------------------
//
// Tier: unit. No DB, no server, no port: `explain` opens no store (`buildLeadPolicy`'s one store read
// takes a null db ⇒ `in_flight: "not read"`), and the fixture rules file lives in a fresh mkdtemp dir.
// The CLI is driven IN-PROCESS through its exported `main(argv, io)`.
//
// For each fixture row the test calls `recommendLaneModel` ITSELF on the very input the CLI built
// (`buildExplainInput`) and asserts the printed `policy` is deep-equal, so the CLI can never drift from
// the decision it claims to render.

const EXPLAIN_STRONG = 'model-explain-strong';
const EXPLAIN_ECONOMY = 'model-explain-economy';
const EXPLAIN_PAIR = pairKeyOf(EXPLAIN_STRONG, EXPLAIN_ECONOMY);
const EXPLAIN_CELL = 'feature/recipe/ordinary';
const RECIPE_REF = `${CTM_DIR}/lib/program/lane-model.js`;
const EXPLAIN_SCOPE = [`${CTM_DIR}/lib/program/report.js`];
const EXPLAIN_DOC = `${CTM_DIR}/lead-policy-notes`;

const EXPLAIN_DIRS = [];
after(() => {
  for (const dir of EXPLAIN_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: an already-removed temp dir */ }
  }
});
function explainTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-policy-explain-'));
  EXPLAIN_DIRS.push(dir);
  return dir;
}

function explainSink() {
  const chunks = [];
  return { write: (text) => { chunks.push(String(text)); return true; }, text: () => chunks.join('') };
}

/** Write a routing-rules list into a fresh temp file and return its path. */
function explainRulesFile(rules) {
  const file = path.join(explainTempDir(), 'rules.json');
  fs.writeFileSync(file, JSON.stringify(rules), 'utf8');
  return file;
}

/** The calibration rule for (EXPLAIN_PAIR, EXPLAIN_CELL): the cell key + a counts record. */
function explainCellRule(verdict, prefer) {
  return {
    id: 'rule-cell', key: `routing/cell/${EXPLAIN_PAIR}/${EXPLAIN_CELL}`, origin: 'cell',
    verdict, prefer, status: 'active',
    counts: { n: 12, bad: 0, upper95: 0.26, lower95: 0, breakeven: BREAKEVEN_DEFAULT },
  };
}

test('explain --json prints the same policy recommendLaneModel computes for the same input', async () => {
  const rows = [
    { name: 'calibrated-economy recipe', args: ['--work-type', 'feature', '--recipe-ref', RECIPE_REF, '--scope-paths', EXPLAIN_SCOPE.join(',')], rules: [explainCellRule('calibrated', 'economy')], lead: 'economy', basis: 'calibrated', declined: false },
    { name: 'probation recipe (keeps the economy lead)', args: ['--work-type', 'feature', '--recipe-ref', RECIPE_REF, '--scope-paths', EXPLAIN_SCOPE.join(',')], rules: [], lead: 'economy', basis: 'probation', declined: false },
    { name: 'no-code (docs)', args: ['--work-type', 'docs', '--scope-paths', EXPLAIN_DOC], rules: [], lead: 'strong', basis: 'fixed', declined: true },
    { name: 'protected (risky class)', args: ['--work-type', 'bugfix', '--lane-class', 'risky', '--scope-paths', EXPLAIN_SCOPE.join(',')], rules: [], lead: 'strong', basis: 'fixed', declined: false },
    { name: 'judgement', args: ['--work-type', 'bugfix', '--judgement-kinds', 'matcher', '--scope-paths', EXPLAIN_SCOPE.join(',')], rules: [], lead: 'strong', basis: 'default', declined: false },
    { name: 'demoted cell', args: ['--work-type', 'feature', '--recipe-ref', RECIPE_REF, '--scope-paths', EXPLAIN_SCOPE.join(',')], rules: [explainCellRule('demoted', 'strong')], lead: 'strong', basis: 'demoted', declined: false },
  ];
  for (const row of rows) {
    const rulesFile = explainRulesFile(row.rules);
    const argv = ['explain', '--strong', EXPLAIN_STRONG, '--economy', EXPLAIN_ECONOMY, ...row.args, '--rules-json', rulesFile];
    const parsed = explainCli.parseArgs(argv);
    const { args, deps } = explainCli.buildExplainInput(parsed);
    // eslint-disable-next-line no-await-in-loop
    const expected = await laneModel.recommendLaneModel(args, deps);

    const out = explainSink();
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await explainCli.main([...argv, '--json'], { out }), 0, `${row.name}: exit 0`);
    const json = JSON.parse(out.text());

    assert.deepEqual(json.policy, expected.policy === undefined ? null : expected.policy, `${row.name}: policy deep-equals recommendLaneModel`);
    assert.equal(json.policy.lead, row.lead, `${row.name}: lead`);
    assert.equal(json.policy.basis, row.basis, `${row.name}: basis`);
    assert.equal(json.declined_by_owner_rule, row.declined, `${row.name}: owner-rule decline flag`);
    assert.equal(json.in_flight, 'not read', `${row.name}: no store is opened`);
    // Nothing model-shaped is echoed, only the hash pair key
    assert.ok(!out.text().includes(EXPLAIN_STRONG) && !out.text().includes(EXPLAIN_ECONOMY), `${row.name}: no model id`);
  }
});

test('a degenerate pair (--economy == --strong) resolves single_model, never economy', async () => {
  const argv = ['explain', '--strong', EXPLAIN_STRONG, '--economy', EXPLAIN_STRONG,
    '--work-type', 'feature', '--recipe-ref', RECIPE_REF, '--scope-paths', EXPLAIN_SCOPE.join(',')];
  const parsed = explainCli.parseArgs(argv);
  const { args, deps } = explainCli.buildExplainInput(parsed);
  const expected = await laneModel.recommendLaneModel(args, deps);
  const out = explainSink();
  assert.equal(await explainCli.main([...argv, '--json'], { out }), 0);
  const json = JSON.parse(out.text());
  assert.deepEqual(json.policy, expected.policy === undefined ? null : expected.policy);
  assert.equal(json.policy.lead, 'strong');
  assert.equal(json.policy.basis, 'single_model');
});

test('the one-line form renders the cell, the lead and the owner-rule decline', async () => {
  const calFile = explainRulesFile([explainCellRule('calibrated', 'economy')]);
  const calOut = explainSink();
  assert.equal(await explainCli.main(['explain', '--strong', EXPLAIN_STRONG, '--economy', EXPLAIN_ECONOMY,
    '--work-type', 'feature', '--recipe-ref', RECIPE_REF, '--scope-paths', EXPLAIN_SCOPE.join(','),
    '--rules-json', calFile], { out: calOut }), 0);
  assert.match(calOut.text(), new RegExp(`${EXPLAIN_CELL} → economy lead · L1`));

  const probationOut = explainSink();
  assert.equal(await explainCli.main(['explain', '--strong', EXPLAIN_STRONG, '--economy', EXPLAIN_ECONOMY,
    '--work-type', 'feature', '--recipe-ref', RECIPE_REF, '--scope-paths', EXPLAIN_SCOPE.join(',')], { out: probationOut }), 0);
  // Owner ruling: a probation recipe cell is economy-led with a review ≥ L1 — no owner-rule decline.
  assert.match(probationOut.text(), /feature\/recipe\/ordinary → economy lead · L1/);
  assert.ok(!probationOut.text().includes('owner rule'), 'the economy lead stays on the auto path');
});

test('explain writes nothing — the rules dir is byte-identical after a run', async () => {
  const dir = explainTempDir();
  const rulesFile = path.join(dir, 'rules.json');
  fs.writeFileSync(rulesFile, JSON.stringify([explainCellRule('calibrated', 'economy')]), 'utf8');
  const before = fs.readdirSync(dir).sort();
  const ruleBefore = fs.readFileSync(rulesFile, 'utf8');
  assert.equal(await explainCli.main(['explain', '--strong', EXPLAIN_STRONG, '--economy', EXPLAIN_ECONOMY,
    '--work-type', 'feature', '--recipe-ref', RECIPE_REF, '--scope-paths', EXPLAIN_SCOPE.join(','), '--rules-json', rulesFile, '--json'],
  { out: explainSink() }), 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), before, 'no file was created');
  assert.equal(fs.readFileSync(rulesFile, 'utf8'), ruleBefore, 'the rules file is unchanged');
});

test('explain: exit codes are 0 ok / 2 usage error, and --help prints the usage', async () => {
  const help = explainSink();
  assert.equal(await explainCli.main(['--help'], { out: help }), 0);
  assert.match(help.text(), /usage: node bin\/lead-policy\.js explain/);

  const cases = [
    ['--work-type', 'nope', '--strong', EXPLAIN_STRONG],
    ['--work-type', 'feature', '--judgement-kinds', 'not_a_kind', '--strong', EXPLAIN_STRONG],
    ['--work-type', 'feature', '--model-tier', 'turbo', '--strong', EXPLAIN_STRONG],
    ['--work-type', 'feature'],
    ['--work-type', 'feature', '--pair-key', 'nope', '--strong', EXPLAIN_STRONG],
    ['--work-type', 'feature', '--strong', EXPLAIN_STRONG, '--bogus'],
  ];
  for (const argv of cases) {
    const err = explainSink();
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await explainCli.main(['explain', ...argv], { out: explainSink(), err }), 2, `usage error: ${argv.join(' ')}`);
    assert.match(err.text(), /lead-policy:/);
  }
});

// --- `bin/lead-policy.js roi` (the read-only ROI CLI) ------------------------------------
//
// Tier: unit. No server, no port, no live store: the ledger is a fresh core.db in a temp dir (built with
// node:sqlite, like `bin/final-review-report.js#openReadOnlyDb` reads it), and the CLI is driven
// IN-PROCESS through its exported `main(argv, io)`. The CLI renders aggregates that reconcile — never a
// ticket id, model id or session id — and the last test here is the CLI half of one shared check: the
// rows `roiTable` folds and prints are the SAME array fed to the shared verdict and cost math the fold
// calls (packages/agent/tests/routing-rules-job.test.js drives its half against those two functions as well).

const { DatabaseSync } = require('node:sqlite');
// The count columns are the SHARED lists — the fixture and
// the reader agree by construction, so a renamed column cannot pass here while the CLI still reads the
// old name.
const { roiOf, cellVerdict, LEDGER_COUNT_COLUMNS, PROBE_COUNT_COLUMNS } = require('@memda/shared/lead-policy-roi');

const ROI_PAIR = pairKeyOf('roi-strong', 'roi-economy');
const ROI_CELL = 'feature/recipe/ordinary';
const ROI_DIRS = [];
after(() => {
  for (const dir of ROI_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: an already-removed temp dir */ }
  }
});

/** A fresh core.db holding `program_lanes` + `program_lane_outcomes` seeded from `rows`. */
function buildRoiFixture(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-policy-roi-'));
  ROI_DIRS.push(dir);
  const core = new DatabaseSync(path.join(dir, 'core.db'));
  // The count columns, in the SHARED writer order — a row seeds
  // each one it names (a column no row names stays NULL, drawn as n/a).
  const countColumns = [...LEDGER_COUNT_COLUMNS, ...PROBE_COUNT_COLUMNS];
  core.exec(`
    CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT);
    CREATE TABLE program_lane_outcomes (ticket_id TEXT PRIMARY KEY, label TEXT, drop_cause TEXT, failure_codes TEXT,
      settled INTEGER, ended_at TEXT, nature TEXT, risk TEXT, cell TEXT, pair_key TEXT, lead_role TEXT,
      takeover_trigger TEXT, review_rounds INTEGER, escapes_7d INTEGER,
      cost_usd_total REAL, cost_usd_strong REAL, cost_usd_economy REAL,
      ${countColumns.map((column) => `${column} INTEGER`).join(', ')});
  `);
  const insLane = core.prepare('INSERT INTO program_lanes (ticket_id, program_id) VALUES (?,?)');
  const insRow = core.prepare(`INSERT INTO program_lane_outcomes (ticket_id, label, drop_cause, failure_codes, settled,
    ended_at, nature, risk, cell, pair_key, lead_role, takeover_trigger, review_rounds, escapes_7d,
    cost_usd_total, cost_usd_strong, cost_usd_economy, ${countColumns.join(', ')})
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,${countColumns.map(() => '?').join(',')})`);
  for (const row of rows) {
    insLane.run(row.ticket_id, row.program_id || 'prg_alpha');
    insRow.run(row.ticket_id, row.label || null, row.drop_cause || null, null, row.settled === undefined ? 1 : row.settled,
      row.ended_at || null, row.nature || null, row.risk || null, row.cell || null, row.pair_key || null,
      row.lead_role || null, row.takeover_trigger || null, row.review_rounds === undefined ? 1 : row.review_rounds,
      row.escapes_7d === undefined ? 0 : row.escapes_7d,
      row.cost_usd_total === undefined ? null : row.cost_usd_total, null, null,
      ...countColumns.map((column) => (row[column] === undefined ? null : row[column])));
  }
  core.close();
  return dir;
}

/** A pair-keyed ROI ledger: 5 costed economy lanes at $3.00 and 3 strong-led lanes at $2.00, plus one
 *  identity-less row that must fold into ONE (unrecorded) bucket. */
function roiLedger() {
  return [
    ...Array.from({ length: 5 }, (_, i) => ({ ticket_id: `roi-e${i}`, program_id: 'prg_alpha', cell: ROI_CELL, pair_key: ROI_PAIR, lead_role: 'economy', settled: 1, ended_at: `2027-02-0${i + 1}T00:00:00.000Z`, cost_usd_total: 3.0 })),
    ...Array.from({ length: 3 }, (_, i) => ({ ticket_id: `roi-s${i}`, program_id: 'prg_alpha', cell: ROI_CELL, pair_key: ROI_PAIR, lead_role: 'strong', settled: 1, ended_at: `2027-02-1${i}T00:00:00.000Z`, cost_usd_total: 2.0 })),
    { ticket_id: 'roi-n1', program_id: 'prg_beta', cell: ROI_CELL, pair_key: null, lead_role: 'economy', settled: 1, ended_at: '2027-02-20T00:00:00.000Z', cost_usd_total: 1.0 },
  ];
}

test('roi --json reconciles — Σ n = totals n = the in-scope ledger row count', async () => {
  const rows = roiLedger();
  const dir = buildRoiFixture(rows);
  const out = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', dir, '--json'], { out }), 0);
  const report = JSON.parse(out.text());

  const sum = report.rows.reduce((acc, row) => acc + row.n, 0);
  assert.equal(sum, report.totals.n, 'the per-row n values sum to the totals n');
  assert.equal(report.totals.n, rows.length, 'Σ n == the in-scope ledger row count');

  // The recorded (pair, cell) group carries the ROI math; the identity-less row is (unrecorded), LAST.
  const recorded = report.rows.find((row) => row.cell === ROI_CELL);
  assert.equal(recorded.n_economy, 5);
  assert.equal(recorded.n_strong, 3);
  assert.equal(recorded.econ_mean, 3.0);
  assert.equal(recorded.strong_baseline, 2.0, 'three strong-led lanes measure the baseline');
  assert.equal(recorded.baseline_source, 'measured');
  assert.equal(recorded.savings_per_lane, -1.0);
  assert.equal(recorded.bad, 0);
  assert.equal(recorded.bad_rate, 0);
  assert.equal(recorded.verdict, 'demoted', '5 costed lanes at $3.00 ≥ the $2.00 baseline ⇒ an ROI demotion');
  assert.equal(recorded.state, 'unknown', 'no --rules-json ⇒ the state is unknown');
  assert.equal(report.rows.at(-1).pair_key, '(unrecorded)');
  assert.equal(report.rows.at(-1).n, 1);

  // Aggregates only — no ticket id, model id or session id appears anywhere in the output.
  const text = out.text();
  for (const row of rows) assert.ok(!text.includes(row.ticket_id), `output names no ticket id (${row.ticket_id})`);
});

test('roi --rules-json prints the state the rule holds; --program/--since narrow the read', async () => {
  const dir = buildRoiFixture(roiLedger());
  const rulesFile = explainRulesFile([{ key: `routing/cell/${ROI_PAIR}/${ROI_CELL}`, verdict: 'calibrated' }]);

  const withRules = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', dir, '--rules-json', rulesFile, '--json'], { out: withRules }), 0);
  const recorded = JSON.parse(withRules.text()).rows.find((row) => row.cell === ROI_CELL);
  assert.equal(recorded.state, 'calibrated', 'the state comes from the rules list');

  // --program narrows through program_lanes.program_id: the (unrecorded) row is prg_beta, so it drops.
  const narrowed = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', dir, '--program', 'prg_alpha', '--json'], { out: narrowed }), 0);
  const alpha = JSON.parse(narrowed.text());
  assert.equal(alpha.totals.n, 8, 'only prg_alpha rows are in scope');
  assert.ok(!alpha.rows.some((row) => row.pair_key === '(unrecorded)'), 'the beta row is out of scope');

  // --since floors ended_at: only the strong lanes (and the identity-less row) end on/after 2027-02-10.
  const since = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', dir, '--since', '2027-02-10T00:00:00.000Z', '--json'], { out: since }), 0);
  const floored = JSON.parse(since.text());
  assert.equal(floored.totals.n, 4, 'three strong lanes and the one identity-less row are on/after the floor');
  assert.equal(floored.totals.n_strong, 3);
  assert.equal(floored.totals.n_economy, 0);
});

test('roi opens core.db READ-ONLY and tolerates a missing db (exit 0, empty table)', async () => {
  const dir = buildRoiFixture(roiLedger());
  // The handle the CLI opens is read-only and file-must-exist.
  const handle = explainCli.collectRoi({ dataDir: dir }).rows.length;
  assert.ok(handle >= 1, 'the reader returns the folded rows');

  // A data dir with no core.db reads as an empty table, exit 0, never a throw.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-policy-roi-empty-'));
  ROI_DIRS.push(empty);
  const out = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', empty, '--json'], { out }), 0);
  const report = JSON.parse(out.text());
  assert.equal(report.totals.n, 0);
  assert.deepEqual(report.rows, []);

  // The text form renders the header, the totals row and the aggregates-only footer.
  const text = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', dir], { out: text }), 0);
  assert.match(text.text(), /ROI report \(pair_key x cell\)/);
  assert.match(text.text(), /TOTAL/);
  assert.match(text.text(), /aggregates only/);
});

test('roi is read-only — the fixture dir is byte-identical after a run', async () => {
  const dir = buildRoiFixture(roiLedger());
  const before = fs.readdirSync(dir).sort();
  const dbBefore = fs.readFileSync(path.join(dir, 'core.db'));
  assert.equal(await explainCli.main(['roi', '--data-dir', dir, '--json'], { out: explainSink() }), 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), before, 'no file was created');
  assert.ok(fs.readFileSync(path.join(dir, 'core.db')).equals(dbBefore), 'core.db is unchanged');
});

test('an unreadable --rules-json is a usage error (exit 2), and --help names the roi command', async () => {
  const help = explainSink();
  assert.equal(await explainCli.main(['--help'], { out: help }), 0);
  assert.match(help.text(), /usage: node bin\/lead-policy\.js roi/);

  const err = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', buildRoiFixture([]), '--rules-json', '/no/such/rules.json'], { out: explainSink(), err }), 2);
  assert.match(err.text(), /lead-policy:/);
});

// --- the nine ledger/receipt counts in the ROI report ------------------------------
//
// The lane outcome row gains the nine counts and the ROI report shows them per (pair, cell). It
// is a READING AID: the report's arithmetic, verdict, state and cell key are unchanged, and the proof is
// that the SAME fixture with the count columns left NULL renders every other field identically.

test('roi prints the nine ledger/receipt counts per cell, and nothing but the new columns moved', async () => {
  const counts = {
    ledger_sources: 2, ledger_invalid: 1, doubts_total: 2, doubts_open: 1, doubts_real_gap: 1,
    reasoning_unlisted: null, note_test_conflicts: 1, receipt_introduced: 3, receipt_unmeasured: 1,
  };
  const row = (id, cost, extra) => ({ ticket_id: id, program_id: 'prg_alpha', cell: ROI_CELL, pair_key: ROI_PAIR, lead_role: 'economy', settled: 1, ended_at: `2027-03-0${id.slice(-1)}T00:00:00.000Z`, cost_usd_total: cost, ...extra });
  const seeded = [row('ledger-1', 3.0, counts), row('ledger-2', 1.0, { ...counts, receipt_introduced: 1, receipt_unmeasured: 2 }), row('ledger-3', 2.0, {})];
  // The same three lanes with NO count seeded — every other field must render byte-for-byte the same.
  const bare = seeded.map((seededRow) => Object.fromEntries(Object.entries(seededRow).filter(([key]) => !LEDGER_COUNT_COLUMNS.includes(key))));

  const withCounts = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', buildRoiFixture(seeded), '--json'], { out: withCounts }), 0);
  const report = JSON.parse(withCounts.text());
  const recorded = report.rows.find((reportRow) => reportRow.cell === ROI_CELL);
  const totals = report.totals;

  // The per-cell value is the SUM over the cell's rows; a column NO row measured stays NULL, never 0.
  assert.deepEqual(Object.fromEntries(LEDGER_COUNT_COLUMNS.map((column) => [column, recorded[column]])), {
    ledger_sources: 4, ledger_invalid: 2, doubts_total: 4, doubts_open: 2, doubts_real_gap: 2,
    reasoning_unlisted: null, note_test_conflicts: 2, receipt_introduced: 4, receipt_unmeasured: 3,
  }, 'the counts sum over the cell’s rows, and reasoning_unlisted is NULL');
  assert.deepEqual(Object.fromEntries(LEDGER_COUNT_COLUMNS.map((column) => [column, totals[column]])), {
    ledger_sources: 4, ledger_invalid: 2, doubts_total: 4, doubts_open: 2, doubts_real_gap: 2,
    reasoning_unlisted: null, note_test_conflicts: 2, receipt_introduced: 4, receipt_unmeasured: 3,
  }, 'the totals row carries them too');

  // Strip the nine columns from both reports — every remaining field is identical.
  const stripCounts = (reportRow) => Object.fromEntries(Object.entries(reportRow).filter(([key]) => !LEDGER_COUNT_COLUMNS.includes(key)));
  const bareOut = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', buildRoiFixture(bare), '--json'], { out: bareOut }), 0);
  const bareRecorded = JSON.parse(bareOut.text()).rows.find((reportRow) => reportRow.cell === ROI_CELL);
  assert.deepEqual(stripCounts(recorded), stripCounts(bareRecorded), 'the output changed ONLY by the nine new columns');
  assert.deepEqual(LEDGER_COUNT_COLUMNS.map((column) => bareRecorded[column]), LEDGER_COUNT_COLUMNS.map(() => null), 'no row measured them ⇒ they read NULL (drawn as n/a), never 0');
  // The existing ROI assertions still hold verbatim on the seeded fixture.
  assert.equal(recorded.n, 3);
  assert.equal(recorded.n_economy, 3);
  assert.equal(recorded.econ_mean, 2.0);

  // The text form prints the nine columns after the existing ones.
  const text = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', buildRoiFixture(seeded)], { out: text }), 0);
  for (const label of ['ledg_src', 'ledg_bad', 'dbt_tot', 'dbt_open', 'dbt_gap', 'rsn_unl', 'conflicts', 'rcpt_intr', 'rcpt_unm']) {
    assert.match(text.text(), new RegExp(label), `the text form names ${label}`);
  }
});

// --- the six probe/refusal counts in the ROI report ------------------------------
//
// The lane outcome row gains six probe and refusal counts and the ROI report shows
// them per (pair, cell). Like the ledger counts above this is a READING AID: the report's arithmetic, verdict, state and
// cell key are unchanged, and the proof is that the SAME fixture with the six columns left NULL renders
// every other field identically. They are NEVER a routing input.

test('roi prints the six probe/refusal counts per cell, and nothing but the new columns moved', async () => {
  const counts = {
    probe_calls: 3, probe_receipts_cited: 2, decisive_unchecked: 1,
    unchecked_decisive_refusals: 1, rc_unchecked_only: 1, evidence_downgraded: 1,
  };
  const row = (id, cost, extra) => ({ ticket_id: id, program_id: 'prg_alpha', cell: ROI_CELL, pair_key: ROI_PAIR, lead_role: 'economy', settled: 1, ended_at: `2027-04-0${id.slice(-1)}T00:00:00.000Z`, cost_usd_total: cost, ...extra });
  const seeded = [row('probe-1', 3.0, counts), row('probe-2', 1.0, { ...counts, probe_calls: 0, probe_receipts_cited: 4 }), row('probe-3', 2.0, {})];
  // The same three lanes with NO probe count seeded — every other field must render byte-for-byte the same.
  const bare = seeded.map((seededRow) => Object.fromEntries(Object.entries(seededRow).filter(([key]) => !PROBE_COUNT_COLUMNS.includes(key))));

  const withCounts = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', buildRoiFixture(seeded), '--json'], { out: withCounts }), 0);
  const report = JSON.parse(withCounts.text());
  const recorded = report.rows.find((reportRow) => reportRow.cell === ROI_CELL);

  // The per-cell value is the SUM over the cell's rows; a row that measured none contributes 0, and a
  // column NO row measured stays NULL, never 0.
  assert.deepEqual(Object.fromEntries(PROBE_COUNT_COLUMNS.map((column) => [column, recorded[column]])), {
    probe_calls: 3, probe_receipts_cited: 6, decisive_unchecked: 2,
    unchecked_decisive_refusals: 2, rc_unchecked_only: 2, evidence_downgraded: 2,
  }, 'the six probe/refusal counts sum over the cell’s rows');
  assert.deepEqual(Object.fromEntries(PROBE_COUNT_COLUMNS.map((column) => [column, report.totals[column]])), {
    probe_calls: 3, probe_receipts_cited: 6, decisive_unchecked: 2,
    unchecked_decisive_refusals: 2, rc_unchecked_only: 2, evidence_downgraded: 2,
  }, 'the totals row carries them too');

  // Strip the count columns from both reports — every remaining field is identical.
  const stripCounts = (reportRow) => Object.fromEntries(Object.entries(reportRow)
    .filter(([key]) => !LEDGER_COUNT_COLUMNS.includes(key) && !PROBE_COUNT_COLUMNS.includes(key)));
  const bareOut = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', buildRoiFixture(bare), '--json'], { out: bareOut }), 0);
  const bareRecorded = JSON.parse(bareOut.text()).rows.find((reportRow) => reportRow.cell === ROI_CELL);
  assert.deepEqual(stripCounts(recorded), stripCounts(bareRecorded), 'the output changed ONLY by the count columns');
  assert.deepEqual(PROBE_COUNT_COLUMNS.map((column) => bareRecorded[column]), PROBE_COUNT_COLUMNS.map(() => null), 'no row measured them ⇒ they read NULL (drawn as n/a), never 0');
  // The existing ROI assertions still hold verbatim on the seeded fixture — the counts route nothing.
  assert.equal(recorded.n, 3);
  assert.equal(recorded.econ_mean, 2.0);

  // "never routes", stated positively: a fixture whose counts DIFFER in every column (and in which
  // they point the other way) renders the same verdict, state, cell key and arithmetic.
  const flipped = [row('probe-1', 3.0, { ...counts, probe_calls: 0, rc_unchecked_only: 0, evidence_downgraded: 0 }),
    row('probe-2', 1.0, { ...counts, decisive_unchecked: 9, unchecked_decisive_refusals: 7 }), row('probe-3', 2.0, { ...counts })];
  const flippedOut = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', buildRoiFixture(flipped), '--json'], { out: flippedOut }), 0);
  const flippedRecorded = JSON.parse(flippedOut.text()).rows.find((reportRow) => reportRow.cell === ROI_CELL);
  assert.deepEqual(stripCounts(flippedRecorded), stripCounts(recorded), 'the counts alone decide nothing — same verdict, state, cell key and arithmetic');

  // The text form prints the six columns after the existing ones.
  const text = explainSink();
  assert.equal(await explainCli.main(['roi', '--data-dir', buildRoiFixture(seeded)], { out: text }), 0);
  for (const label of ['probes', 'pr_cited', 'dec_unck', 'refusals', 'rc_unc', 'downgr']) {
    assert.match(text.text(), new RegExp(label), `the text form names ${label}`);
  }
});

// --- ONE corpus, ONE answer — the CLI half ---------------------------------------------
//
// The corpus packages/agent/tests/routing-rules-job.test.js drives its own half with: five costed
// economy lanes whose mean is $3.00, plus one strong-led lane at $2.00 — fewer than the three that would
// MEASURE the baseline, so the $2.54 estimate stands and the ROI bar demotes. `roiTable` (the table
// `roi --json` prints) and the shared `cellVerdict`/`roiOf` the fold calls are fed the SAME array here,
// so a second verdict or a second cost formula cannot hide behind one of the two callers.

/** One ledger row in the shape `readLaneOutcomeRows` returns (the CLI's own reader), economy-led unless told. */
function roiCorpusRow({ ticket, cell, pairKey, cost, leadRole = 'economy', endedAt }) {
  return {
    ticket_id: ticket, machine_id: 'machine-a', role: 'tl', harness: 'claude', model: 'ds-econ',
    route: 'portkey-int-example-ds', lane_class: 'bugfix', work_shape: null, needs_declared: '[]',
    needs_observed: '[]', label: 'delivered', failure_codes: '[]', drop_cause: null, model_history: '[]',
    rule_ids: '[]', choice_source: 'rule', counts_json: '{}',
    ended_at: endedAt, computed_at: endedAt, settled: 1,
    cell, pair_key: pairKey, lead_role: leadRole, takeover_trigger: null, review_rounds: 1,
    escapes_7d: null, cost_usd_total: cost,
  };
}

test('the `roi` table and the shared verdict/cost math agree for one row array', () => {
  const cell = 'bugfix/recipe/ordinary';
  const pairKey = pairKeyOf('roi', 'one-answer');
  const rows = [
    ...[0.4, 0.4, 0.4, 6.0, 6.0].map((cost, i) => roiCorpusRow({
      ticket: `corpus-e${i}`, cell, pairKey, cost, endedAt: `2026-11-19T00:00:0${i + 1}.000Z`,
    })),
    roiCorpusRow({ ticket: 'corpus-s0', cell, pairKey, cost: 2.0, leadRole: 'strong', endedAt: '2026-11-19T00:00:06.000Z' }),
  ];

  const expected = cellVerdict(rows, 'probation');
  const expectedRoi = roiOf(rows);
  assert.equal(expected.state, 'demoted', 'five costed lanes at a $3.00 mean ≥ the $2.54 estimate');
  assert.deepEqual(expected.reasons, ['roi']);

  const printed = explainCli.roiTable(rows, { rules: [] }).rows.find((row) => row.cell === cell);
  assert.equal(printed.verdict, expected.state, 'one verdict for one row array');
  assert.equal(printed.n_economy, 5);
  assert.equal(printed.n_strong, 1, 'one strong-led lane is a baseline candidate, never a measured one');
  // Every number the table prints is the shared math — never a second formula.
  for (const field of ['econ_mean', 'strong_baseline', 'baseline_source', 'savings_per_lane', 'b', 'b_source']) {
    assert.equal(printed[field], expectedRoi[field], `the table's ${field} is the shared math`);
  }
});
