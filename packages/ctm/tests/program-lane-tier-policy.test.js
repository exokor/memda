'use strict';

// @test-inputs: ../lib/program/lane-model.js ../lib/program/staffing.js ../lib/program/lane-create.js

// The generic vocabulary, the `lane_tier_policy` settings row, and the five-signal rule.
//
// Tier: unit, PURE. No DB, no port, no process.env write, no fs writes: the rule takes its inputs as
// arguments and the policy reader takes a `getSetting` double, exactly like lib/program/staffing.js
// itself. The end-to-end wiring (a real lane row created from a policy row) lives in
// tests/program-lane-create.test.js, which owns the store fixture.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const gitUtils = require('../git-utils');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const laneModel = require('../lib/program/lane-model');
const staffing = require('../lib/program/staffing');
// The ONE glob matcher (lib/landing/train.js) — the deny-list pin runs against real `git ls-files`
// paths through it, so the pin and the rule can never read a glob two different ways.
const { globToRegExp } = require('../lib/landing/train');
// The tree's own layout, never re-spelled (tools/lib-repo-layout.js#projectDirs): the oss export moves
// `packages/ctm/` -> `packages/ctm/` and `packages/agent/` -> `packages/agent/`, so a literal directory
// name is true in one tree and stale in the other (the export's layout-literal view).
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;
// The repo-root script directory (`bin` here, `tools` in the oss export), resolved rather than spelled.
const ROOT_BIN = require('@memda/shared/repo-root').binDirName(__dirname);
// Each project directory is looked up by its PACKAGE NAME (NAME_TO_PROJECT), never by a layout
// directory spelling: the package name is the same in both trees, the directory is not.
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];
// The data migrator is `packages/installer/` HERE and the create-memda workspace (`packages/installer/`) in
// the export, where no `installer` project exists (tools/lib-repo-layout.js#NAME_TO_PROJECT): the first
// directory that resolves names it in each tree.
const INSTALLER_DIR = projectDirs().installer || projectDirs()[NAME_TO_PROJECT.get('create-memda')];

const HEALTHY = () => ({ healthy: true });
const UNHEALTHY = () => ({ healthy: false });
const ROUTED = Object.freeze({ model: 'a-routed-model', route: 'route-alpha', lane: 'routed' });
const NATIVE = Object.freeze({ model: 'a-native-model', route: null, lane: 'native' });

// --- No vendor literal in the rule ------------------------------------------------------

test('lib/program/lane-model.js names no vendor — the pick is the owner\'s, and it is the only match', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'program', 'lane-model.js'), 'utf8');
  // The one deprecated exception: the vendor-named legacy matcher, so rulings already filed
  // keep working. Everything else in the file must be vendor-free.
  const offenders = source.split('\n')
    .map((line, index) => ({ line, index: index + 1 }))
    .filter(({ line }) => /deepseek|openai|anthropic|gemini|mistral|llama|qwen|grok|claude|gpt-|sonnet|opus|haiku/i.test(line));
  assert.equal(offenders.length, 1, `expected only the deprecated legacy matcher, got:\n${offenders.map((o) => `${o.index}: ${o.line}`).join('\n')}`);
  assert.match(offenders[0].line, /LEGACY_FORBIDDEN_RE = \/\\bno\\s\+deepseek\\b\/i/, 'the one hit is the deprecated legacy matcher');
});

// This grep runs for real over the directory.
test('grep -rn deepseek lib/program/ has exactly one hit (the deprecated matcher)', () => {
  const dir = path.join(__dirname, '..', 'lib', 'program');
  const hits = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    text.split('\n').forEach((line, index) => {
      if (line.includes('deepseek')) hits.push(`${name}:${index + 1}`);
    });
  }
  assert.equal(hits.length, 1, `only the deprecated legacy matcher may name a vendor, got ${hits.join(', ')}`);
  assert.match(hits[0], /^lane-model\.js:\d+$/, 'the one hit is in the rule module');
});

// --- The generic matcher + the legacy one -----------------------------------------------

test('the generic matcher forbids every generic phrasing, and the legacy one still forbids', () => {
  for (const text of [
    'no delegate model for this program',
    'no delegate model',
    'no cheap tier on this one',
    'no downgrade please',
    'no economy here',
    'NO DELEGATE MODEL — the owner said so',
    'we should have no cheap tier work',
  ]) {
    assert.equal(laneModel.rulingForbidsEconomy([{ textVerbatim: text }]), text, `${text} must forbid`);
  }
  // The deprecated vendor-named matcher keeps working for rulings already filed.
  assert.equal(laneModel.rulingForbidsEconomy([{ textVerbatim: 'NO DEEPSEEK on this program' }]), 'NO DEEPSEEK on this program');
  // …and the snake_case spelling the store uses is read too.
  assert.equal(laneModel.rulingForbidsEconomy([{ text_verbatim: 'no cheap tier' }]), 'no cheap tier');
  // A ruling that only says something else never forbids.
  for (const text of ['go with your recommendation', 'no risky lanes', 'the cheapest option is fine']) {
    assert.equal(laneModel.rulingForbidsEconomy([{ textVerbatim: text }]), null, `${text} must not forbid`);
  }
  assert.equal(laneModel.rulingForbidsEconomy(null), null);
});

// --- Each signal fails alone, with its own typed reason ---------------------------------

test('each signal failing alone produces its own reason, and `signal` carries all five booleans', () => {
  const base = { laneClass: 'mechanical', scopePaths: ['lib/program/report.js'], rulings: [], delegateDefault: ROUTED, routeHealth: HEALTHY };

  const ok = laneModel.economyEligibility(base);
  assert.equal(ok.allowed, true);
  assert.deepEqual(ok.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });

  const q1 = laneModel.economyEligibility({ ...base, laneClass: 'risky' });
  assert.equal(q1.reason, 'lane_class_default_only');
  assert.deepEqual(q1.signal, { q1: false, q2: false, q3: false, q4: false, q5: false });

  const q2 = laneModel.economyEligibility({ ...base, scopePaths: ['lib/migrations/v64-program-store.js'] });
  assert.equal(q2.reason, 'protected_path:**/migrations/**');
  assert.deepEqual(q2.signal, { q1: true, q2: false, q3: false, q4: false, q5: false });

  const q3 = laneModel.economyEligibility({ ...base, rulings: [{ textVerbatim: 'no delegate model' }] });
  assert.equal(q3.reason, 'ruling_forbids_economy');
  assert.deepEqual(q3.signal, { q1: true, q2: true, q3: false, q4: false, q5: false });

  const q4 = laneModel.economyEligibility({ ...base, delegateDefault: null });
  assert.equal(q4.reason, 'economy_default_unset');
  assert.deepEqual(q4.signal, { q1: true, q2: true, q3: true, q4: false, q5: false });

  const q5 = laneModel.economyEligibility({ ...base, singleWriter: true });
  assert.equal(q5.reason, 'single_writer_lane');
  assert.deepEqual(q5.signal, { q1: true, q2: true, q3: true, q4: true, q5: false });

  const q5b = laneModel.economyEligibility({ ...base, ownerData: true });
  assert.equal(q5b.reason, 'owner_data_path');
  assert.deepEqual(q5b.signal, { q1: true, q2: true, q3: true, q4: true, q5: false });

  // The three Q4 states are DISTINCT: a missing row, a native pick, a sick route.
  assert.equal(laneModel.economyEligibility({ ...base, delegateDefault: undefined }).reason, 'economy_default_unset');
  assert.equal(laneModel.economyEligibility({ ...base, delegateDefault: NATIVE }).reason, 'economy_route_native');
  assert.equal(laneModel.economyEligibility({ ...base, delegateDefault: { model: 'm', route: 'native' } }).reason, 'economy_route_native');
  assert.equal(laneModel.economyEligibility({ ...base, routeHealth: UNHEALTHY }).reason, 'economy_route_unhealthy');
  // The evidence names the row that was read.
  assert.deepEqual(laneModel.economyEligibility({ ...base, delegateDefault: ROUTED }).delegate_default,
    { model: 'a-routed-model', lane: 'routed', route: 'route-alpha' });
  assert.equal(laneModel.economyEligibility({ ...base, delegateDefault: null }).delegate_default, null);
});

// --- The built-in deny list and Q5, on top of the class gate --------------------------------

test('the built-in deny list refuses an otherwise-eligible lane, with the glob as its reason', () => {
  const base = { laneClass: 'fanout', delegateDefault: ROUTED, routeHealth: HEALTHY };
  const expectations = [
    ['bin/land.js', '**/bin/land*'],
    ['lib/landing/train.js', '**/lib/landing/**'],
    ['lib/migrations/v64-x.js', '**/migrations/**'],
    ['lib/auth/session.js', '**/auth*/**'],
    ['config/secrets/prod.json', '**/secrets/**'],
    ['certs/server.pem', '**/*.pem'],
    [`${CTM_DIR}/lib/landing/never-block-settle.js`, '**/lib/landing/**'],
    [`${CTM_DIR}/bin/land.js`, '**/bin/land*'],
    ['.github/workflows/ci.yml', '**/.github/workflows/**'],
  ];
  for (const [scope, glob] of expectations) {
    const verdict = laneModel.economyEligibility({ ...base, scopePaths: [scope] });
    assert.equal(verdict.allowed, false, `${scope} must be refused`);
    assert.equal(verdict.reason, `protected_path:${glob}`, scope);
  }
  // A repo-relative scope nothing protects still qualifies.
  assert.equal(laneModel.economyEligibility({ ...base, scopePaths: ['lib/program/report.js'] }).allowed, true);
});

test('a single-writer lane is refused with its own reason even when the class is eligible', () => {
  const verdict = laneModel.economyEligibility({
    laneClass: 'mechanical', scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, singleWriter: true,
  });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, 'single_writer_lane');
});

// --- The policy row -------------------------------------------------------------------

test('with NO policy row the rule admits fanout|mechanical|implementation, and the two default-only classes are out', () => {
  // The RULE's own fail-closed default (lib/program/lane-model.js#ECONOMY_LANE_CLASSES):
  // `implementation` is admitted wholesale, and `design`/`risky` are the two classes that stay on the
  // owner's default model (design lanes produce the judgment implementation follows; risky lanes are
  // owner data, migrations, security and landing infrastructure).
  const policy = laneModel.laneTierPolicy(undefined);
  assert.deepEqual(policy.eligible_classes, ['fanout', 'mechanical', 'implementation']);
  assert.deepEqual(policy.work_shapes, laneModel.WORK_SHAPES, 'the default is the whole closed enum');
  assert.deepEqual(policy.deny_paths, laneModel.DENY_PATHS);
  assert.deepEqual(policy.single_writer_lanes, []);
  assert.deepEqual(policy.owner_data_paths, []);

  const base = { scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy };
  // The classes that were eligible before are still eligible, unchanged.
  assert.equal(laneModel.economyEligibility({ ...base, laneClass: 'mechanical' }).allowed, true);
  assert.equal(laneModel.economyEligibility({ ...base, laneClass: 'fanout' }).allowed, true);
  // An `implementation` lane with NO work_shape is admitted BY ITS CLASS: no lane ever stored a
  // shape (`program_lanes` has no column for one), so the class is what qualifies it.
  const byClass = laneModel.economyEligibility({ ...base, laneClass: 'implementation' });
  assert.equal(byClass.allowed, true);
  assert.equal(byClass.model, 'a-routed-model');
  assert.equal(byClass.route, 'route-alpha');
  // The `work_shape` path still works and is now redundant for this class (kept for a row that removes
  // it from `eligible_classes`).
  const claimed = laneModel.economyEligibility({ ...base, laneClass: 'implementation', workShape: 'test-fix' });
  assert.equal(claimed.allowed, true);
  assert.equal(claimed.model, 'a-routed-model');
  // …and the DEFAULT-ONLY classes are refused first, with their own reason, however the work is shaped.
  assert.equal(laneModel.economyEligibility({ ...base, laneClass: 'risky', workShape: 'test-fix' }).reason, 'lane_class_default_only');
  assert.equal(laneModel.economyEligibility({ ...base, laneClass: 'design' }).reason, 'lane_class_default_only');
  // A class outside the set is still `lane_class_not_eligible` — the default-only reason is the two
  // named classes, not every refusal.
  assert.equal(laneModel.economyEligibility({ ...base, laneClass: 'owner_facing' }).reason, 'lane_class_not_eligible');
});

test('`design`/`risky` are refused `lane_class_default_only` even when a policy row lists them', () => {
  for (const laneClass of ['design', 'risky']) {
    const listed = staffing.normalizeLaneTierPolicy({ eligible_classes: [laneClass, 'implementation'] });
    const verdict = laneModel.economyEligibility({
      laneClass, scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy: listed,
    });
    assert.equal(verdict.allowed, false, `${laneClass} never runs economy`);
    assert.equal(verdict.reason, 'lane_class_default_only', `${laneClass}: its OWN reason, not lane_class_not_eligible`);
    assert.deepEqual(verdict.signal, { q1: false, q2: false, q3: false, q4: false, q5: false }, 'Q1 refuses first');
    // …and the policy row DOES still admit the class it may admit.
    assert.equal(laneModel.economyEligibility({
      laneClass: 'implementation', scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy: listed,
    }).allowed, true);
  }
  // The rule's own default set names exactly the two default-only classes and no more.
  assert.deepEqual(laneModel.DEFAULT_ONLY_CLASSES, ['design', 'risky']);
  assert.equal(laneModel.DEFAULT_ONLY_REASON, 'lane_class_default_only');
});

test('an `implementation` lane\'s own signals decide — protected path, unset default, all-clear', () => {
  const base = { laneClass: 'implementation', scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY };
  const ok = laneModel.economyEligibility(base);
  assert.equal(ok.allowed, true, 'an implementation lane whose Q2–Q5 pass runs economy');
  assert.equal(ok.model, 'a-routed-model', 'with the delegate model');
  assert.equal(ok.route, 'route-alpha', 'reached through its route');
  assert.equal(ok.reason, 'lane_class_economy_eligible');
  assert.deepEqual(ok.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });
  // Q2 still wins over the widened class: a protected path keeps it on the owner's model (the reason
  // the reason carries the glob exactly as it is written in the list, `**/`-prefixed and repo-relative).
  assert.equal(laneModel.economyEligibility({
    ...base, scopePaths: ['lib/landing/train.js'],
  }).reason, 'protected_path:**/lib/landing/**');
  assert.equal(laneModel.economyEligibility({
    ...base, scopePaths: ['lib/migrations/v64-x.js'],
  }).reason, 'protected_path:**/migrations/**');
  // Q4's own state when no delegate default was read at all.
  assert.equal(laneModel.economyEligibility({ ...base, delegateDefault: null }).reason, 'economy_default_unset');
  assert.equal(laneModel.economyEligibility({ ...base, delegateDefault: undefined }).reason, 'economy_default_unset');
  // Q5: a single-writer or owner-data lane stays off the tier whatever its class.
  assert.equal(laneModel.economyEligibility({ ...base, singleWriter: true }).reason, 'single_writer_lane');
  assert.equal(laneModel.economyEligibility({ ...base, ownerData: true }).reason, 'owner_data_path');
});

test('a mixed class list — the implementation lanes are eligible, design/risky are default-only', () => {
  // A synthetic class mixture: the bulk implementation, 3 risky, 2 owner_facing, 1 design. Under the
  // old rule every lane was refused; under the router only the two default-only classes stay on the
  // owner's model.
  const classes = ['implementation', 'implementation', 'risky', 'risky', 'owner_facing', 'design',
    'implementation', 'implementation', 'implementation', 'implementation', 'implementation',
    'implementation', 'risky', 'owner_facing', 'implementation', 'implementation', 'implementation'];
  const policy = laneModel.laneTierPolicy(undefined);
  const verdicts = classes.map((laneClass) => ({
    laneClass,
    verdict: laneModel.economyEligibility({ laneClass, scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy }),
  }));
  assert.equal(verdicts.length, 17);
  for (const { laneClass, verdict } of verdicts) {
    if (laneClass === 'implementation') {
      assert.equal(verdict.allowed, true, 'implementation: 12 of the 17, on the delegate default');
    } else if (laneClass === 'design' || laneClass === 'risky') {
      assert.equal(verdict.reason, 'lane_class_default_only', `${laneClass}: default-only`);
    } else {
      assert.equal(verdict.reason, 'lane_class_not_eligible', `${laneClass}: outside the set`);
    }
  }
  // The two reasons partition the 17 exactly: none of them is a bare/untyped refusal.
  assert.deepEqual([...new Set(verdicts.filter((v) => !v.verdict.allowed).map((v) => v.verdict.reason))].sort(),
    ['lane_class_default_only', 'lane_class_not_eligible']);
});

test('eligible_classes:[implementation] + work_shape:test-fix runs on the delegate default', () => {
  const policy = staffing.normalizeLaneTierPolicy({ eligible_classes: ['implementation'], work_shapes: ['test-fix'] });
  const base = { scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy };
  const verdict = laneModel.economyEligibility({ ...base, laneClass: 'implementation', workShape: 'test-fix' });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.model, 'a-routed-model');
  assert.equal(verdict.route, 'route-alpha');

  // The ENUM widening on its own: the row keeps the class OUT of `eligible_classes` — since
  // the fail-closed default set includes `implementation`, so a row that wants the older, narrower path
  // has to say so — and the lane's own work_shape is what admits it. A shape the row does not list does
  // NOT qualify.
  const enumOnly = staffing.normalizeLaneTierPolicy({ eligible_classes: [], work_shapes: ['test-fix', 'lint-burndown'] });
  const rowBase = { ...base, policy: enumOnly };
  assert.equal(laneModel.economyEligibility({ ...rowBase, laneClass: 'implementation', workShape: 'test-fix' }).allowed, true);
  assert.equal(laneModel.economyEligibility({ ...rowBase, laneClass: 'implementation', workShape: 'lint-burndown' }).allowed, true);
  assert.equal(laneModel.economyEligibility({ ...rowBase, laneClass: 'implementation', workShape: 'docs' }).reason, 'lane_class_not_eligible');
  assert.equal(laneModel.economyEligibility({ ...rowBase, laneClass: 'implementation' }).reason, 'lane_class_not_eligible');

  // A row can NARROW the enum to nothing, and an explicit `[]` means exactly that (never "use the
  // defaults"): with the class out of `eligible_classes` AND `work_shapes: []`, no shape admits an
  // `implementation` lane at all.
  const narrowed = staffing.normalizeLaneTierPolicy({ eligible_classes: [], work_shapes: [] });
  assert.deepEqual(narrowed.work_shapes, []);
  assert.equal(laneModel.economyEligibility({
    ...base, policy: narrowed, laneClass: 'implementation', workShape: 'test-fix',
  }).reason, 'lane_class_not_eligible');
  // `work_shapes: []` on its own narrows only the OLDER path: the class is in the fail-closed default
  // set, so the lane still qualifies by its class.
  const noShapes = staffing.normalizeLaneTierPolicy({ work_shapes: [] });
  assert.deepEqual(noShapes.work_shapes, []);
  assert.equal(laneModel.economyEligibility({
    ...base, policy: noShapes, laneClass: 'implementation', workShape: 'test-fix',
  }).allowed, true);
  // …while the other keys still answer with their own defaults.
  assert.deepEqual(narrowed.eligible_classes, []);
  assert.deepEqual(noShapes.eligible_classes, ['fanout', 'mechanical', 'implementation']);
  assert.deepEqual(narrowed.deny_paths, laneModel.DENY_PATHS);
});

test('a widened set (fanout|mechanical|implementation) still refuses a risky lane — with the default-only reason', () => {
  const policy = staffing.normalizeLaneTierPolicy({ eligible_classes: ['fanout', 'mechanical', 'implementation'] });
  assert.equal(laneModel.economyEligibility({
    laneClass: 'risky', scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy,
  }).reason, 'lane_class_default_only');
  // `implementation` is in this row, so it is admitted by class, with no work_shape.
  assert.equal(laneModel.economyEligibility({
    laneClass: 'implementation', scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy,
  }).allowed, true);
});

// --- Fail closed on a corrupt row -------------------------------------------------------

test('a corrupt or unreadable policy row leaves the tier at the defaults — never wider', () => {
  for (const corrupt of ['nonsense', 42, [], true, { eligible_classes: 'risky' }]) {
    const policy = staffing.normalizeLaneTierPolicy(corrupt);
    assert.deepEqual(policy.eligible_classes, ['fanout', 'mechanical', 'implementation'], `${JSON.stringify(corrupt)} must fall back`);
    assert.deepEqual(policy.deny_paths, laneModel.DENY_PATHS);
    assert.deepEqual(policy.work_shapes, laneModel.WORK_SHAPES);
  }
  // An EXPLICIT empty list is not corruption: it is a row saying "none" (it narrows, never widens).
  const none = staffing.normalizeLaneTierPolicy({ eligible_classes: [] });
  assert.deepEqual(none.eligible_classes, []);
  assert.equal(laneModel.economyEligibility({
    laneClass: 'mechanical', scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy: none,
  }).reason, 'lane_class_not_eligible');
  // A reader whose settings read throws still answers, once-logged and never thrown.
  const throwing = staffing.readLaneTierPolicy({ getSetting: () => { throw new Error('main-db request forbidden'); } });
  assert.deepEqual(throwing.eligible_classes, ['fanout', 'mechanical', 'implementation']);
  const absent = staffing.readLaneTierPolicy({ getSetting: (_key, def) => def });
  assert.deepEqual(absent.eligible_classes, ['fanout', 'mechanical', 'implementation']);
  assert.deepEqual(absent.deny_paths, laneModel.DENY_PATHS);
  // No reader at all is the same fail-closed answer (a caller that wired none).
  assert.deepEqual(staffing.readLaneTierPolicy({}).eligible_classes, ['fanout', 'mechanical', 'implementation']);
  // And a VALID row is honoured, with unknown keys dropped.
  const valid = staffing.readLaneTierPolicy({ getSetting: () => ({ eligible_classes: ['fanout'], weird_key: 'x', v: 99 }) });
  assert.deepEqual(valid.eligible_classes, ['fanout']);
  assert.equal(valid.weird_key, undefined, 'unknown keys are dropped, like normalizeStaffing');
  assert.equal(valid.v, 1);
});

test('a policy row owns Q2\'s list — named paths replace it, and `[]` means none of them', () => {
  // A row that names its own deny paths replaces the list; an ABSENT key keeps the built-in one.
  const custom = staffing.normalizeLaneTierPolicy({ deny_paths: ['docs/**'] });
  assert.deepEqual(custom.deny_paths, ['docs/**']);
  assert.equal(laneModel.economyEligibility({
    laneClass: 'mechanical', scopePaths: ['docs/readme.md'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy: custom,
  }).reason, 'protected_path:docs/**');
  // …and with the custom list, a landing path is no longer denied by the policy (charter globs still are).
  assert.equal(laneModel.economyEligibility({
    laneClass: 'mechanical', scopePaths: ['lib/landing/train.js'], delegateDefault: ROUTED, routeHealth: HEALTHY, policy: custom,
  }).allowed, true);
});

// --- lib/program/lane-model.js ---------------------------------------------------------------

test('recommendLaneModel: the TL staffing default, tier default, and no fallback when it is unset', async () => {
  const set = await laneModel.recommendLaneModel({ harness: 'claude-code' }, {
    getSetting: (key, def) => (key === 'staffing_defaults' ? defaultStaffing() : def),
    listModelOptions: async () => [],
  });
  assert.deepEqual(set, {
    tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule',
    // The rule's own evidence rides every result, even the plain default.
    signal: { q1: false, q2: false, q3: false, q4: false, q5: false },
    refusals: ['lane_class_not_eligible'], delegate_default: null,
  });

  await assert.rejects(
    laneModel.recommendLaneModel({ harness: 'claude-code' }, {
      getSetting: (_key, def) => def,
      listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }, { model: 'throttled-model', health: 'unavailable' }]),
    }),
    (error) => {
      assert.equal(error.code, 'staffing_default_unset');
      assert.deepEqual(error.options, [{ model: 'claude-opus-4-5', health: 'healthy' }], 'only the healthy option is offered');
      return true;
    },
  );
});

test('the pure rule — glob matcher, ruling matcher and route health', () => {
  assert.equal(laneModel.protectedPathHit(['lib/migrations/v64.js'], ['**/migrations/**']), '**/migrations/**');
  assert.equal(laneModel.protectedPathHit(['lib/program/report.js'], ['**/migrations/**']), null);
  assert.equal(laneModel.rulingForbidsEconomy([{ textVerbatim: 'NO DEEPSEEK on this program' }]), 'NO DEEPSEEK on this program');
  assert.equal(laneModel.rulingForbidsEconomy([{ textVerbatim: 'go with your recommendation' }]), null);
  assert.equal(laneModel.routeIsHealthy(HEALTHY, 'r'), true);
  assert.equal(laneModel.routeIsHealthy(UNHEALTHY, 'r'), false);
  assert.equal(laneModel.routeIsHealthy(() => { throw new Error('catalog down'); }, 'r'), false, 'a throwing catalog fails CLOSED');
});

// --- the class is ONE input, not the qualifier -----------------------------------------------------
//
// The skill text and the tool descriptions used to imply `work_shape` is what qualifies an
// `implementation` lane. The class gate (Q1) admits `implementation` wholesale: it passes with NO
// declared shape and Q2..Q5 all pass, so the delegate tier is eligible. But the class is one input
// only — the program decides the actual lead from the lane's declared cell (work_type / nature / risk),
// so an `auto` lane is economy-led only in a calibrated cell, never by its class alone.
test('an `implementation` lane passes the class gate with no `work_shape`', async () => {
  // Class gate only, no `work_shape`: Q2..Q5 all pass, so Q1 admits the delegate tier.
  const byClass = laneModel.economyEligibility({
    laneClass: 'implementation', scopePaths: ['lib/program/report.js'], delegateDefault: ROUTED, routeHealth: HEALTHY,
  });
  assert.equal(byClass.allowed, true, 'the class gate admits `implementation` with no shape required');
  assert.equal(byClass.reason, 'lane_class_economy_eligible');
  assert.equal(byClass.model, 'a-routed-model');
  assert.equal(byClass.route, 'route-alpha');
});

// --- `auto` NEVER lands a lane on economy ----------------------------------------------------------
//
// The owner ruled: a TL lane session runs the TL staffing default; the economy (delegate-default) tier is
// reached ONLY by an EM's EXPLICIT `model_tier:'economy'` on an eligible class. An `auto` create whose
// class gate WOULD have chosen the delegate still returns the TL default and records why on
// `auto_economy_declined`.

/** The staffing deps `recommendLaneModel`/`defaultChoice` read (no catalog, no network). */
function tlDeps() {
  return { getSetting: (key, def) => (key === 'staffing_defaults' ? defaultStaffing() : def), listModelOptions: async () => [] };
}

/** The `recommendLaneModel` args a healthy, eligible lane gets (Q1..Q5 all satisfiable). */
function tlArgs(extra = {}) {
  return {
    harness: 'claude-code',
    laneClass: 'implementation',
    scopePaths: ['lib/program/report.js'],
    protectedPaths: [],
    rulings: [],
    delegateDefault: ROUTED,
    routeHealth: HEALTHY,
    policy: {},
    ticketId: 'ticket-0001',
    needs: [],
    ...extra,
  };
}

test('`auto` on implementation|fanout|mechanical returns the TL default, never economy', async () => {
  for (const laneClass of ['implementation', 'fanout', 'mechanical']) {
    const choice = await laneModel.recommendLaneModel(tlArgs({ laneClass }), tlDeps());
    assert.equal(choice.tier, 'default', `${laneClass}: auto never lands on economy`);
    assert.equal(choice.model, 'claude-opus-4-5', `${laneClass}: the TL staffing model`);
    assert.equal(choice.source, 'rule');
    assert.equal(choice.reason, 'tl_staffing_default');
    assert.equal(choice.auto_economy_declined, 'lane_class_economy_eligible', `${laneClass}: the class gate is the recorded cause`);
    // The rule's own evidence still rides the declined result.
    assert.deepEqual(choice.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });
    assert.deepEqual(choice.refusals, []);
    assert.equal(choice.delegate_default.model, 'a-routed-model');
  }
});

test('rules path: an unreadable store and a would-be-economy rule both keep the TL default', async () => {
  // (a) A throwing fetchRoutingRules (the client's own `code`) → TL default + the outage markers.
  const throwing = {
    ...tlDeps(),
    fetchRoutingRules: async () => { throw Object.assign(new Error('routing rules unavailable: transport'), { code: 'transport' }); },
  };
  const offline = await laneModel.recommendLaneModel(tlArgs(), throwing);
  assert.equal(offline.tier, 'default');
  assert.equal(offline.model, 'claude-opus-4-5');
  assert.equal(offline.rules_unavailable, true);
  assert.equal(offline.rules_unavailable_reason, 'transport', 'the real cause is not flattened away');

  // (b) A rules list that WOULD decide the delegate (step 5, stated prefer:delegate) still declines.
  const step5 = await laneModel.recommendLaneModel(tlArgs({
    rules: [{ id: 'R-5', key: 'routing/stated/beefbeefbeef', origin: 'stated', verdict: null, prefer: 'delegate', scope: { kind: 'global' }, status: 'active' }],
  }), tlDeps());
  assert.equal(step5.tier, 'default', 'step 5 decides the delegate, but auto declines the tier');
  assert.equal(step5.model, 'claude-opus-4-5');
  assert.equal(step5.auto_economy_declined, 'owner_stated', 'the deciding rule is recorded');
  assert.equal(step5.rules[0].id, 'R-5', 'the cited rule survives');
});

test('an EXPLICIT `economy` is honoured on an eligible class, refused otherwise', async () => {
  // Eligible class, everything healthy → economy (unchanged).
  const impl = await laneModel.recommendLaneModel(tlArgs({ laneClass: 'implementation', modelTier: 'economy' }), tlDeps());
  assert.equal(impl.tier, 'economy');
  assert.equal(impl.model, 'a-routed-model');
  assert.equal(impl.route, 'route-alpha');
  // The two DEFAULT-ONLY classes and every class outside the policy are refused, each with its own reason.
  for (const [laneClass, reason] of [['design', 'lane_class_default_only'], ['risky', 'lane_class_default_only'], ['owner_facing', 'lane_class_not_eligible']]) {
    await assert.rejects(
      () => laneModel.recommendLaneModel(tlArgs({ laneClass, modelTier: 'economy' }), tlDeps()),
      (error) => {
        assert.equal(error.code, 'economy_not_allowed', laneClass);
        assert.equal(error.reason, reason, `${laneClass}: its own refusal reason`);
        return true;
      },
      `${laneClass}: an explicit economy is refused`,
    );
  }
  // A ruling forbidding economy refuses even an eligible class.
  await assert.rejects(
    () => laneModel.recommendLaneModel(tlArgs({ modelTier: 'economy', rulings: [{ textVerbatim: 'no economy for this program' }] }), tlDeps()),
    (error) => {
      assert.equal(error.code, 'economy_not_allowed');
      assert.equal(error.reason, 'ruling_forbids_economy');
      return true;
    },
  );
});

test('an explicit `default` needs no override reason, and one is still recorded', async () => {
  // Without a reason: the rule's own default placement, never a refusal.
  const plain = await laneModel.recommendLaneModel(tlArgs({ modelTier: 'default' }), tlDeps());
  assert.equal(plain.tier, 'default');
  assert.equal(plain.source, 'rule');
  assert.equal(plain.reason, 'tl_staffing_default');
  // With a reason: an EM override, recorded.
  const overridden = await laneModel.recommendLaneModel(
    tlArgs({ modelTier: 'default', overrideReason: 'owner asked for the strong model on this lane' }), tlDeps(),
  );
  assert.equal(overridden.source, 'em_override');
  assert.equal(overridden.reason, 'owner asked for the strong model on this lane');
  assert.equal(overridden.tier, 'default');
});

// --- the lane-create-level fixtures (the wiring tests) ------------------------------------------
//
// The rule-level tests above need no store; the policy-row tests need a real program row, the
// real store and the lane-create order, so they carry the minimum of tests/program-lane-create.test.js's
// world fixture rather than a second, divergent copy of the whole thing.

const Database = require('better-sqlite3');
const { createProgramStore } = require('../lib/storage/program-store');
const laneCreate = require('../lib/program/lane-create');

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

const EM = 'sess-em';
const AT = '2026-11-06T00:00:00.000Z';
const REPO = '/repo/prog';
const ECONOMY_DELEGATE = Object.freeze({ model: 'a-routed-model', route: 'route-alpha', lane: 'routed' });
const HARNESS_BOTH = Object.freeze({ 'claude-code': { installed: true, authed: true }, 'codex-cli': { installed: true, authed: true } });

function defaultStaffing(overrides = {}) {
  return {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' }, 'codex-cli': { model: 'gpt-5-codex', effort: null }, ...(overrides.tl || {}) },
    placement: { prefer_not: [] },
    set_by: [],
  };
}

/** A machine row shaped exactly as lib/program/placement.js reads it. */
function machine(overrides = {}) {
  return {
    id: '', healthy: true, harnesses: { ...HARNESS_BOTH }, repos: [REPO],
    sample: { load1: 1, cores: 10, memUsedBytes: 4 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 2 } },
    ...overrides,
  };
}

function launchSpies() {
  const calls = { create: [], submit: [] };
  return {
    calls,
    createSession: async (msg) => { calls.create.push(msg); return { id: msg.id }; },
    submitPrompt: async (args) => { calls.submit.push(args); return { ok: true }; },
  };
}

/** A ROUTED lane writes its session_lead_route row through the launch path (lib/program/lane-launch.js). */
const routedLaunch = (spies) => ({
  createSession: spies.createSession, submitPrompt: spies.submitPrompt, writeLeadRoute: async (args) => args,
});

/** One program (EM = sess-em) over the real store, with an optional `lane_tier_policy` row. */
function world({ charter = {}, tierPolicy = null, staffingRow = defaultStaffing() } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go', ...charter }), createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  const dbModule = {
    db, store,
    getSetting: (key, def) => (key === 'staffing_defaults' ? staffingRow : (key === 'lane_tier_policy' ? tierPolicy : def)),
    setSetting: () => {},
  };
  return { db, store, mutate, dbModule, programId };
}

const ARGS = Object.freeze({
  program_id: 'PROGRAM', caller_session_id: EM, slug: 'lane-alpha', lane_class: 'implementation',
  why_session: 'multi_wp', scope_md: 'Land the alpha piece.', source_md: 'source bytes', repo_root: REPO,
});

function argsFor(programId, overrides = {}) {
  return { ...ARGS, program_id: programId, ...overrides };
}

function depsFor(w, spies, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: { getSetting: w.dbModule.getSetting, listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]) },
    machines: [machine()],
    launchDeps: { createSession: spies.createSession, submitPrompt: spies.submitPrompt },
    now: () => new Date(AT),
    // REPO is a fixture path, not a folder; classification is covered by
    // tests/program-lane-workspace.test.js, so this world's lanes are git lanes.
    classifyLaneWorkspace: async () => ({ kind: 'git', path: REPO }),
    ...overrides,
  };
}

// --- the policy row and Q5, end to end -------------------------------------------------------------
//
// An `auto` create (no `model_tier`) ALWAYS runs the TL staffing default,
// whatever the class gate would have said. The class gate is still consulted (its verdict rides `signal`,
// `refusals` and `delegate_default`, and the would-be reason rides `auto_economy_declined`), but the
// delegate tier is reached only by an explicit `model_tier:'economy'`.

test('an `implementation` lane (with or without a work_shape) runs the TL default on auto', async () => {
  const w = world();
  const spies = launchSpies();
  const lane = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-shape', lane_class: 'implementation', work_shape: 'test-fix', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, spies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(spies) }),
  );
  assert.equal(lane.model_choice.tier, 'default', 'auto never lands on economy');
  assert.equal(lane.model_choice.model, 'claude-opus-4-5', 'the TL staffing default');
  assert.equal(lane.model_choice.auto_economy_declined, 'lane_class_economy_eligible', 'the class gate is recorded');
  assert.deepEqual(lane.model_choice.delegate_default, { model: 'a-routed-model', lane: 'routed', route: 'route-alpha' });

  // The SAME class without the positive claim is the same answer (the class is in the
  // fail-closed set). A ROUTED lane needs `writeLeadRoute`.
  const noShapeSpies = launchSpies();
  const noShape = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-noshape', lane_class: 'implementation', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, noShapeSpies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(noShapeSpies) }),
  );
  assert.equal(noShape.model_choice.tier, 'default');
  assert.equal(noShape.model_choice.model, 'claude-opus-4-5', 'the class alone does not move the tier');
  assert.equal(noShape.model_choice.auto_economy_declined, 'lane_class_economy_eligible');
  assert.deepEqual(noShape.model_choice.refusals, []);
});

test('a policy row can still NARROW the enum to nothing — `eligible_classes: []` + `work_shapes: []` refuses the claim', async () => {
  const w = world({ tierPolicy: { v: 1, eligible_classes: [], work_shapes: [] } });
  const spies = launchSpies();
  const lane = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-narrowed', lane_class: 'implementation', work_shape: 'test-fix' }),
    depsFor(w, spies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY }),
  );
  assert.equal(lane.model_choice.tier, 'default');
  assert.deepEqual(lane.model_choice.refusals, ['lane_class_not_eligible']);
});

test('an unknown work_shape is refused invalid_request before any write', async () => {
  const w = world({ tierPolicy: { eligible_classes: ['implementation'], work_shapes: ['test-fix'] } });
  const spies = launchSpies();
  await assert.rejects(
    () => laneCreate.createLane(
      argsFor(w.programId, { slug: 'lane-badshape', lane_class: 'implementation', work_shape: 'make-it-cheap' }),
      depsFor(w, spies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY }),
    ),
    (error) => {
      assert.equal(error.code, 'invalid_request');
      assert.equal(error.field, 'work_shape');
      return true;
    },
  );
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'nothing is written');
});

test('the built-in deny list and a charter single_writer_lanes lane keep an eligible class off the tier', async () => {
  // A class the rule admits, a scope path the built-in deny list protects.
  const landing = world();
  const landingLane = await laneCreate.createLane(
    argsFor(landing.programId, { slug: 'lane-landing', lane_class: 'mechanical', scope_paths: ['lib/landing/train.js'] }),
    depsFor(landing, launchSpies(), { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY }),
  );
  assert.equal(landingLane.model_choice.tier, 'default');
  assert.deepEqual(landingLane.model_choice.refusals, ['protected_path:**/lib/landing/**']);

  // …and the program's designated single writer, however it is labelled.
  const writer = world({ charter: { single_writer_lanes: ['lane-oss'] } });
  const writerLane = await laneCreate.createLane(
    argsFor(writer.programId, { slug: 'lane-oss', lane_class: 'mechanical', scope_paths: [CTM_REPORT_JS] }),
    depsFor(writer, launchSpies(), { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY }),
  );
  assert.equal(writerLane.model_choice.tier, 'default');
  assert.deepEqual(writerLane.model_choice.refusals, ['single_writer_lane']);
  // A different lane of the same program is not the single writer — its class gate passes (recorded on
  // `auto_economy_declined`), but auto still runs the TL default.
  const otherSpies = launchSpies();
  const other = await laneCreate.createLane(
    argsFor(writer.programId, { slug: 'lane-other', lane_class: 'mechanical', scope_paths: [CTM_REPORT_JS] }),
    depsFor(writer, otherSpies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(otherSpies) }),
  );
  assert.equal(other.model_choice.tier, 'default');
  assert.equal(other.model_choice.auto_economy_declined, 'lane_class_economy_eligible');
});

test('a corrupt policy row is exactly "no row" — the defaults, one log line, never wider', async () => {
  const w = world({ tierPolicy: 'not-an-object' });
  // A torn row leaves the DEFAULTS standing — which admit `implementation` by class
  // (both a claimed and an unclaimed lane of that class clear the gate), while the default-only classes
  // and the built-in deny list are unchanged. "Clearing the gate" still means the TL default on
  // auto, so the class is recorded on `auto_economy_declined`, never applied.
  const claimedSpies = launchSpies();
  const claimed = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-corrupt', lane_class: 'implementation', work_shape: 'test-fix', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, claimedSpies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(claimedSpies) }),
  );
  assert.equal(claimed.model_choice.tier, 'default');
  assert.equal(claimed.model_choice.auto_economy_declined, 'lane_class_economy_eligible');

  const unclaimedSpies = launchSpies();
  const unclaimed = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-corrupt-2', lane_class: 'implementation', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, unclaimedSpies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(unclaimedSpies) }),
  );
  assert.equal(unclaimed.model_choice.tier, 'default', 'the fail-closed default set clears the gate, but auto declines');
  assert.equal(unclaimed.model_choice.model, 'claude-opus-4-5', 'the TL staffing default');

  const risky = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-corrupt-3', lane_class: 'risky', work_shape: 'test-fix', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, launchSpies(), { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY }),
  );
  assert.equal(risky.model_choice.tier, 'default');
});

// The WIRED-path proof — the defaults `readLaneTierPolicy` materializes for a program
// with NO policy row are the SAME literals the rule reads, so an `implementation` lane clears the class
// gate through the real lane-create order. The gate clearing is only RECORDED (`signal`,
// `auto_economy_declined`) — the lane runs the TL staffing default unless the EM asks for economy.
test('an `implementation` lane with Q2–Q5 passing keeps the TL default on the WIRED path', async () => {
  const w = world();
  const spies = launchSpies();
  const lane = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-impl', lane_class: 'implementation', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, spies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(spies) }),
  );
  assert.equal(lane.model_choice.tier, 'default', 'auto runs the TL default — no work_shape, no policy row');
  assert.equal(lane.model_choice.model, 'claude-opus-4-5');
  assert.equal(lane.model_choice.auto_economy_declined, 'lane_class_economy_eligible', 'the class gate still cleared');
  assert.deepEqual(lane.model_choice.refusals, []);
  assert.deepEqual(lane.model_choice.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });
  assert.deepEqual(lane.model_choice.delegate_default, { model: 'a-routed-model', lane: 'routed', route: 'route-alpha' });
  // …and the same lane with no delegate default read says so, in Q4's own words.
  const noDefault = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-impl-2', lane_class: 'implementation', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, launchSpies(), { delegateDefault: null, routeHealth: HEALTHY }),
  );
  assert.deepEqual(noDefault.model_choice.refusals, ['economy_default_unset']);
});

test('CTM_SA_LANE_TIER_POLICY_ROW=0 ignores the row (default ON in source)', () => {
  const row = { eligible_classes: ['implementation'], work_shapes: ['test-fix'] };
  const read = () => staffing.readLaneTierPolicy({ getSetting: (key, def) => (key === 'lane_tier_policy' ? row : def) });
  assert.deepEqual(read().eligible_classes, ['implementation'], 'default ON: the row is read');
  const previous = process.env[staffing.LANE_TIER_POLICY_FLAG];
  process.env[staffing.LANE_TIER_POLICY_FLAG] = '0';
  try {
    assert.deepEqual(read().eligible_classes, ['fanout', 'mechanical', 'implementation'], 'off: today\'s rule, never the row');
  } finally {
    if (previous === undefined) delete process.env[staffing.LANE_TIER_POLICY_FLAG];
    else process.env[staffing.LANE_TIER_POLICY_FLAG] = previous;
  }
  assert.deepEqual(read().eligible_classes, ['implementation'], 'restored');
});

test('a lane create with no model_tier on an implementation lane stores the TL staffing default', async () => {
  const w = world();
  const spies = launchSpies();
  const lane = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-auto-impl', lane_class: 'implementation', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, spies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(spies) }),
  );
  assert.equal(lane.model_choice.tier, 'default', 'auto never resolves to economy');
  assert.equal(lane.model_choice.model, 'claude-opus-4-5', 'the TL staffing model');
  assert.equal(lane.model_choice.auto_economy_declined, 'lane_class_economy_eligible');
  // The same choice is what the row stores.
  const row = w.db.prepare('SELECT model_choice_json FROM program_lanes WHERE ticket_id = ?').get(lane.ticket_id);
  const stored = JSON.parse(row.model_choice_json);
  assert.equal(stored.tier, 'default');
  assert.equal(stored.model, 'claude-opus-4-5');
  // An EXPLICIT economy on the same lane still runs the delegate (the door is unchanged). A lane
  // that claims economy must declare a scope, so this fixture names a real non-protected path.
  // It must also declare a `work_type`.
  const econSpies = launchSpies();
  const econ = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-exp-econ', lane_class: 'implementation', model_tier: 'economy', work_type: 'bugfix', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, econSpies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(econSpies) }),
  );
  assert.equal(econ.model_choice.tier, 'economy');
  assert.equal(econ.model_choice.model, ECONOMY_DELEGATE.model);
});

// --- the protected-path glob check --------------------------------------------
//
// `DENY_PATHS` held globs written without the repository root in front (`bin/land*`,
// `lib/landing/**`). `globToRegExp` (lib/landing/train.js) anchors at `^`, so a scope path written the
// way a lane brief writes it — from the repository root — matched none of them, and an economy lane
// holding landing or schema-ensure code passed the protected-path check. The globs are now repo-relative
// (the `**/` prefix where a project-relative spelling must hit too; a bare `bin/...` entry is rooted at
// the repo root) and every one is pinned below against a real `git ls-files` path.
//
// `protectedPathHit` returns `null` when the scope list is EMPTY, so an economy lane that declared
// no scope at all passed Q2 (`signal.q2:true`). A writing lane must now declare a scope
// (`scope_paths_required`); `protectedPathHit` itself is unchanged and stays pure.

/** A real, tracked, NON-protected repo-relative path — the shape a lane brief's `scope_paths` carries. */
const CTM_REPORT_JS = `${CTM_DIR}/lib/program/report.js`;

/** The repository root, resolved from THIS test file's location (`packages/ctm/tests...`). */
const REPO_ROOT = path.join(__dirname, '..', '..', '..');

let TRACKED_FILES = null;
// The tracked-file census, read through the repo's own git helper (`git-utils.js`) and its sanitized
// env (`tools/git-test-env.js`): a test file that spawns `git` itself is classified integration/e2e by
// tools/classify-test-tier.js and refused by tools/tier-placement-lint.js, and an unsanitized spawn is
// refused by its git-spawn rule — this file is a UNIT test and must stay one.
/** Every tracked path, once per file (the census surface). */
function trackedFiles() {
  if (TRACKED_FILES === null) {
    TRACKED_FILES = gitUtils.git(REPO_ROOT, ['ls-files'], undefined, { env: sanitizedGitEnv() })
      .then((out) => out.split('\n').filter(Boolean));
  }
  return TRACKED_FILES;
}

// Globs that can NEVER match a tracked path — and must not: their whole job is to refuse a scope that
// only exists OUTSIDE git. Exempting them is not a hole in the pin below; the pin FAILS if one of them
// ever starts matching (the exemption cannot rot) and FAILS on any OTHER glob that matches nothing.
const UNTRACKABLE_DENY_GLOBS = Object.freeze({
  '**/secrets/**': 'a `secrets/` directory holds only git-ignored material; no tracked path has that segment',
  '**/*.pem': '`.gitignore` forbids committing a certificate (`*.pem`, `*.key`), so no `.pem` can be tracked',
  // Only in the oss export (root `bin/` renamed `tools/`): the export routing registry keeps
  // `tools/docs-index.js` out of the destination, so the glob has no file there to match.
  ...(ROOT_BIN === 'bin' ? {} : { [`${ROOT_BIN}/docs-index.js`]: 'docs-index.js is not exported to the oss destination' }),
});

test('a repo-relative scope path hits the built-in deny list', () => {
  // The probe: before this change it returned `null` for both, so the gate never fired.
  assert.equal(laneModel.protectedPathHit([`${CTM_DIR}/lib/landing/never-block-settle.js`], laneModel.DENY_PATHS), '**/lib/landing/**');
  assert.equal(laneModel.protectedPathHit([`${CTM_DIR}/bin/land.js`], laneModel.DENY_PATHS), '**/bin/land*');
  // The two schema-ensure globs the plan left OPEN, named from `git grep -l REQUIRED_INDEXES`.
  assert.equal(laneModel.protectedPathHit([`${AGENT_DIR}/brain/schema-ensures.js`], laneModel.DENY_PATHS), '**/brain/schema-ensure*.js');
  assert.equal(laneModel.protectedPathHit([`${CTM_DIR}/lib/schema-indexes.js`], laneModel.DENY_PATHS), '**/lib/schema-indexes.js');
  // …and the project-relative spelling a charter may still use hits too (the `**/` prefix matches zero
  // or more leading directories, so both spellings are covered).
  assert.equal(laneModel.protectedPathHit(['lib/landing/x.js'], laneModel.DENY_PATHS), '**/lib/landing/**');
  assert.equal(laneModel.protectedPathHit(['bin/land.js'], laneModel.DENY_PATHS), '**/bin/land*');
});

test('every deny/tooling glob matches a real tracked file (or is a documented untrackable one)', async () => {
  const files = await trackedFiles();
  assert.ok(files.length > 1000, `git ls-files answered ${files.length} paths under ${REPO_ROOT}`);
  const globs = [...laneModel.DENY_PATHS, ...staffing.TOOLING_GLOBS];
  const unmatched = globs.filter((glob) => !files.some((file) => globToRegExp(glob).test(file)));
  const unexpected = unmatched.filter((glob) => !Object.prototype.hasOwnProperty.call(UNTRACKABLE_DENY_GLOBS, glob));
  assert.deepEqual(unexpected, [], `these globs match no tracked file: ${unexpected.join(', ')}`);
  // The exemption cannot rot: a glob that NOW matches a tracked path must leave the list.
  const stale = Object.keys(UNTRACKABLE_DENY_GLOBS).filter((glob) => !unmatched.includes(glob));
  assert.deepEqual(stale, [], `these globs now match a tracked file and must leave UNTRACKABLE_DENY_GLOBS: ${stale.join(', ')}`);
});

test('a real tracked path exists for a representative glob from each family', async () => {
  const files = await trackedFiles();
  const example = (glob) => files.find((file) => globToRegExp(glob).test(file));
  // Named examples so a reader sees the pin is against real files, not a synthetic list.
  assert.equal(example('**/lib/landing/**'), `${CTM_DIR}/lib/landing/accounting-cli.js`);
  assert.equal(example('**/migrations/**'), `${CTM_DIR}/lib/migrations/approval-rule-burn-down.js`);
  assert.equal(example('**/installer/lib/migrate/**'), `${INSTALLER_DIR}/lib/migrate/agent-config.js`);
  assert.equal(example('**/lib/schema-indexes.js'), `${CTM_DIR}/lib/schema-indexes.js`);
  assert.equal(example(`${ROOT_BIN}/*-lint.js`), `${ROOT_BIN}/answer-owner-lint.js`);
});

test('an EMPTY scope list is refused `scope_paths_required`; a `verify` lane is exempt', () => {
  const base = { laneClass: 'implementation', delegateDefault: ROUTED, routeHealth: HEALTHY };
  // An empty list…
  const empty = laneModel.economyEligibility({ ...base, scopePaths: [] });
  assert.equal(empty.allowed, false);
  assert.equal(empty.reason, 'scope_paths_required');
  assert.equal(empty.reason, laneModel.SCOPE_PATHS_REQUIRED_REASON, 'the constant is the contract');
  assert.equal(empty.signal.q2, false, 'Q2 is the signal that refused');
  // …a MISSING list…
  const missing = laneModel.economyEligibility({ ...base });
  assert.equal(missing.reason, 'scope_paths_required');
  assert.equal(missing.signal.q2, false);
  // …and a list of blanks all mean "nothing was declared".
  assert.equal(laneModel.economyEligibility({ ...base, scopePaths: ['', '   '] }).reason, 'scope_paths_required');
  // `verify` is a non-writing type: it is NOT refused for this reason, and Q2 passes.
  const verify = laneModel.economyEligibility({ ...base, workShape: 'verify', scopePaths: [] });
  assert.equal(verify.allowed, true);
  assert.deepEqual(verify.signal, { q1: true, q2: true, q3: true, q4: true, q5: true });
});

test('a repo-root protected scope refuses `protected_path:**/lib/landing/**` through the rule', () => {
  const verdict = laneModel.economyEligibility({
    laneClass: 'mechanical', scopePaths: [`${CTM_DIR}/lib/landing/never-block-settle.js`],
    delegateDefault: ROUTED, routeHealth: HEALTHY,
  });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, 'protected_path:**/lib/landing/**');
  assert.equal(verdict.signal.q2, false);
  // A non-protected repo-relative path still passes (the gate is not a blanket refusal).
  const ok = laneModel.economyEligibility({ laneClass: 'implementation', scopePaths: [CTM_REPORT_JS], delegateDefault: ROUTED, routeHealth: HEALTHY });
  assert.equal(ok.allowed, true);
});

test('the explicit-economy door refuses `economy_not_allowed` carrying the rule\'s own reason', async () => {
  // A protected repo-root scope: the emitted refusal carries `protected_path:**/lib/landing/**`.
  await assert.rejects(
    () => laneModel.recommendLaneModel({
      harness: 'claude-code', laneClass: 'mechanical', modelTier: 'economy',
      scopePaths: [`${CTM_DIR}/lib/landing/never-block-settle.js`],
      delegateDefault: ROUTED, routeHealth: HEALTHY,
    }, tlDeps()),
    (error) => {
      assert.equal(error.code, 'economy_not_allowed');
      assert.equal(error.reason, 'protected_path:**/lib/landing/**');
      assert.deepEqual(error.refusals, ['protected_path:**/lib/landing/**']);
      return true;
    },
  );
  // An EMPTY scope on the same door carries `scope_paths_required` (the same refusal, same door), and
  // the MESSAGE names the fix — never a bare reason code.
  await assert.rejects(
    () => laneModel.recommendLaneModel({
      harness: 'claude-code', laneClass: 'mechanical', modelTier: 'economy',
      scopePaths: [], delegateDefault: ROUTED, routeHealth: HEALTHY,
    }, tlDeps()),
    (error) => {
      assert.equal(error.code, 'economy_not_allowed');
      assert.equal(error.reason, 'scope_paths_required');
      assert.deepEqual(error.refusals, ['scope_paths_required']);
      assert.match(error.message, /declare scope_paths/, 'the refusal names the fix, not only the reason code');
      // Every OTHER reason keeps its exact pre-change text — the hint is reason-specific, not global.
      return true;
    },
  );
  await assert.rejects(
    () => laneModel.recommendLaneModel({
      harness: 'claude-code', laneClass: 'mechanical', modelTier: 'economy',
      scopePaths: [`${CTM_DIR}/lib/landing/never-block-settle.js`], delegateDefault: ROUTED, routeHealth: HEALTHY,
    }, tlDeps()),
    (error) => {
      assert.equal(error.reason, 'protected_path:**/lib/landing/**');
      assert.ok(!/declare scope_paths/.test(error.message), 'the hint belongs to scope_paths_required alone');
      return true;
    },
  );
});

test('the lane-create door refuses an empty scope, turns a protected scope into an L3 Opus lane, and allows a clean one', async () => {
  const w = world();
  // On an economy lane a writing `work_type` with NO scope is refused by
  // itself, naming the field — the level must be decided before the model, so this now precedes Q2's
  // own `scope_paths_required`.
  await assert.rejects(
    () => laneCreate.createLane(
      argsFor(w.programId, { slug: 'lane-no-scope', lane_class: 'mechanical', model_tier: 'economy', work_type: 'bugfix' }),
      depsFor(w, launchSpies(), { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY }),
    ),
    (error) => {
      assert.equal(error.code, 'invalid_request');
      assert.equal(error.field, 'scope_paths');
      return true;
    },
  );
  // A repo-root protected scope is no longer a refusal — it is an L3 lane whose
  // lead is re-resolved to the tier default (Opus), whatever the program staffing default says.
  const protSpies = launchSpies();
  const prot = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-root-prot', lane_class: 'mechanical', model_tier: 'economy', work_type: 'bugfix', scope_paths: [`${CTM_DIR}/lib/landing/never-block-settle.js`] }),
    depsFor(w, protSpies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, opusLeadPlaceable: () => true }),
  );
  assert.equal(prot.model_choice.tier, 'default', 'L3 places the lead on the tier default');
  assert.equal(prot.model_choice.model, 'claude-opus-4-5');
  assert.equal(prot.review_level, 'L3', 'the protected hit raises the level to L3');
  // A clean, non-protected repo-relative scope still creates the economy lane.
  const spies = launchSpies();
  const ok = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-clean', lane_class: 'mechanical', model_tier: 'economy', work_type: 'bugfix', scope_paths: [CTM_REPORT_JS] }),
    depsFor(w, spies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(spies) }),
  );
  assert.equal(ok.model_choice.tier, 'economy');
  assert.deepEqual(ok.model_choice.refusals, []);
});

// --- normalise ONCE, where paths ENTER ------------------------------
//
// `normalizeScopePaths(paths, repoRoot)` is PURE and TOTAL: it never refuses, and it never resolves a
// path. Its job is that a caller cannot dodge a protected glob with a leading `./`, a `\`, a doubled
// `/`, or an absolute `<repoRoot>/…` prefix — and that a non-economy lane (whose scope may legitimately
// point outside the root) is entirely unaffected.

test('normalizeScopePaths trims, unifies separators, strips the root prefix and de-dupes', () => {
  const normalize = laneModel.normalizeScopePaths;
  assert.equal(typeof normalize, 'function', 'normalizeScopePaths is exported');

  // A table of (input, repoRoot, expected) — the literal contract table.
  const cases = [
    // `./` stripped; `\\` → `/`; `//` collapsed.
    [['./x.js'], '/r', ['x.js']],
    [['a\\b\\c.js'], '/r', ['a/b/c.js']],
    [['a//b.js'], '/r', ['a/b.js']],
    [['  spaced.js  '], '/r', ['spaced.js']],
    // An absolute path UNDER the root loses the `root/` prefix (the repo-relative spelling).
    [[`/r/${CTM_DIR}/lib/landing/x.js`], '/r', [`${CTM_DIR}/lib/landing/x.js`]],
    [['/r/x.js'], '/r/', ['x.js']], // the root's own trailing slash is ignored
    // A path OUTSIDE the root, or the root itself, is kept as written (never refused).
    [['/other/x.js'], '/r', ['/other/x.js']],
    [['/r'], '/r', ['/r']],
    // A `..` segment is kept as written — normalisation is spelling, not resolution.
    [['../x.js'], '/r', ['../x.js']],
    [['a/../b.js'], '/r', ['a/../b.js']],
    // De-dupe keeps FIRST-seen order; non-strings and blanks are dropped.
    [['x.js', './x.js', 'x.js', 'y.js'], '/r', ['x.js', 'y.js']],
    [[null, 7, {}, 'x.js', '', '   ', 'y.js'], '/r', ['x.js', 'y.js']],
    // A non-array is [] (never a throw), and no root means no prefix stripping.
    ['not-an-array', '/r', []],
    [['/r/x.js'], '', ['/r/x.js']],
    // Windows-drive absolute under the root also loses the prefix.
    [['C:/r/x.js'], 'C:/r', ['x.js']],
  ];
  for (const [paths, repoRoot, expected] of cases) {
    assert.deepEqual(normalize(paths, repoRoot), expected, `normalizeScopePaths(${JSON.stringify(paths)}, ${JSON.stringify(repoRoot)})`);
  }
});

test('an ABSOLUTE scope under the lane root is normalised at the create door — protected becomes L3, clean allowed', async () => {
  const w = world();
  // The lane root is `/repo/prog` (depsFor's classifyLaneWorkspace). Written as an ABSOLUTE path, the
  // protected file must still be normalised to its repo-relative spelling — the glob hit then applies
  // and raises the level to L3 rather than refusing (the normalisation is what makes the hit visible).
  const protSpies = launchSpies();
  const prot = await laneCreate.createLane(
    argsFor(w.programId, {
      slug: 'lane-abs-prot', lane_class: 'mechanical', model_tier: 'economy', work_type: 'bugfix',
      scope_paths: [`${REPO}/example-pkg/lib/landing/x.js`],
    }),
    depsFor(w, protSpies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, opusLeadPlaceable: () => true }),
  );
  assert.equal(prot.model_choice.tier, 'default', 'the absolute protected scope still hits `**/lib/landing/**`');
  assert.equal(prot.review_level, 'L3');

  // An absolute NON-protected path under the root normalises to the clean repo-relative spelling and the
  // economy lane is created (the gate is not a blanket refusal of absolute paths).
  const spies = launchSpies();
  const ok = await laneCreate.createLane(
    argsFor(w.programId, {
      slug: 'lane-abs-clean', lane_class: 'mechanical', model_tier: 'economy', work_type: 'bugfix',
      scope_paths: [`${REPO}/example-pkg/lib/program/report.js`],
    }),
    depsFor(w, spies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(spies) }),
  );
  assert.equal(ok.model_choice.tier, 'economy');
  assert.deepEqual(ok.model_choice.refusals, []);
});

test('normalisation does NOT change a NON-economy lane — a scope outside the root is left as written', async () => {
  // EM condition 1: a non-economy lane is unaffected. An `auto` lane on an economy-eligible class with an
  // OUT-OF-ROOT scope still resolves to the TL default — the out-of-root path is kept as written, and
  // nothing refuses (Q2 only refuses an EMPTY scope or a protected hit).
  const w = world();
  const spies = launchSpies();
  const lane = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-outside', lane_class: 'mechanical', scope_paths: ['/somewhere/else/x.js'] }),
    depsFor(w, spies, { delegateDefault: ECONOMY_DELEGATE, routeHealth: HEALTHY, launchDeps: routedLaunch(spies) }),
  );
  assert.equal(lane.model_choice.tier, 'default', 'an out-of-root scope never refuses a non-economy lane');
  assert.deepEqual(lane.model_choice.delegate_default, { model: 'a-routed-model', lane: 'routed', route: 'route-alpha' });
});
