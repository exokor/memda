// @test-inputs: ../bin/lib/fair-compare/arms.js ../bin/lib/fair-compare/runner.js ../bin/lib/fair-compare/fake-driver.js ../bin/lib/fair-compare/cost.js ../bin/lib/fair-compare/task.js ../bin/lib/fair-compare/cmd-run.js ../lib/program/lane-create.js
'use strict';

// the arms catalogue + seeded order + purity gate, the per-task LANE runner with the continued DL
// observation, and the scripted fake LANE driver. The runner is exercised against a REAL temp git repo
// through a minimal inline `replay` dep (the replay module is tested in its own WP); the driver, clock
// and cost reader are fakes, so this file runs in seconds with no network, no CTM and no model.
//
// No model id, session id, machine name or home path is a literal here: the
// symbolic models are named `strong-model` / `economy-model`, and every path is under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The git fixture spawn lives in tests/helpers/ (a shared fixture dir the tier classifier skips):
// a `git` spawn in a tests/**.test.js file is an integration signal (tools/classify-test-tier.js
// SPAWN_CALL_RE -> uses-child-process) and would put this unit-tier file over
// tools/tier-placement-lint.js. gitIn() also routes env through tools/git-test-env.js.
const { gitIn } = require('./helpers/git-repo-fixture');

const {
  ARMS, ARM_IDS, RUN_ORDER_ARMS, TL_STAFFING_SAID, DL_SEGMENTS, resolveArmModels, permuteArms, checkArmPurity,
  normalizeArms, laneArmsFor, laneArmOf, laneSpendRecords, spendOfRecords,
} = require('../bin/lib/fair-compare/arms');
const {
  runTask, observeLane, waitForLaneReady, clampDoneCriteria, laneParamsFor, laneSlugFor, NUDGE_TEXT,
  readRetriesOf,
} = require('../bin/lib/fair-compare/runner');
// The run JSON’s OWN retry total (the `emRetries` row sum) is `cmd-run.js#summarize`.
// The run’s own spend total is `cmd-run.js#spentSoFar` (one record per LANE).
const { summarize, spentSoFar } = require('../bin/lib/fair-compare/cmd-run');
// The door's OWN slug rule (exported, `packages/ctm/lib/program/lane-create.js:99`, enforced at
// :1164) — imported so the harness's slug is checked against the single source of truth, never a copy.
const { SLUG_RE } = require('../lib/program/lane-create');
const { renderArmBrief } = require('../bin/lib/fair-compare/task');
const { createFakeDriver } = require('../bin/lib/fair-compare/fake-driver');
// the vendor-dialog surface, moved to its own focused file to stay under
// the file-size cap: tests/fair-compare-dialog.test.js (the `dialog` lane script + the stage-decorating
// wrapper stay in the shared helper tests/helpers/fair-compare-fakes.js).
const { readCost, MICROS_PER_USD } = require('../bin/lib/fair-compare/cost');
// fair-compare `--force-t4` (test-only): the runner's seed call site + its head resolver. The LANE-START
// test below drives the REAL seed path against a temp DEV core.db, so it needs the real table DDL too.
const { runForceT4Seed, resolveSeedHead, FORCED_T4_MARKER } = require('../bin/lib/fair-compare/force-t4');
const { LANE_FINAL_REVIEWS_DDL } = require('../lib/migrations/v86-lane-final-reviews');

/* ------------------------------------------------------------------ *
 * fixtures
 * ------------------------------------------------------------------ */

const STRONG = 'strong-model';
const ECONOMY = 'economy-model';
const RUN_CONFIG = {
  runId: 'run-fixture',
  seed: 20261127,
  ctmSha: 'abc1234',
  models: {
    strong: { model: STRONG, route: 'strong-route' },
    economy: { model: ECONOMY, route: 'economy-route' },
  },
};
const ABSENT_SHA = '0'.repeat(40);

/** The harness git seam: `git(args, {cwd})` -- argv, never a shell. */
function gitDep(args, { cwd } = {}) {
  return gitIn(cwd)(...args);
}

/** A temp source repo with a `base` commit and a later `future` commit (the forbidden object). */
function makeSourceRepo(root) {
  const dir = path.join(root, 'source');
  fs.mkdirSync(dir, { recursive: true });
  gitDep(['init', '-q', '-b', 'main'], { cwd: dir });
  gitDep(['config', 'user.email', 'src@invalid'], { cwd: dir });
  gitDep(['config', 'user.name', 'src'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
  gitDep(['add', '-A'], { cwd: dir });
  gitDep(['commit', '-q', '-m', 'base', '--no-gpg-sign'], { cwd: dir });
  const base = gitDep(['rev-parse', 'HEAD'], { cwd: dir }).trim();
  fs.writeFileSync(path.join(dir, 'future.txt'), 'future\n');
  gitDep(['add', '-A'], { cwd: dir });
  gitDep(['commit', '-q', '-m', 'future', '--no-gpg-sign'], { cwd: dir });
  const future = gitDep(['rev-parse', 'HEAD'], { cwd: dir }).trim();
  return { dir, base, future };
}

/** The minimal inline `replay` dep: a real `git clone` of the source, checked out at base. */
function makeReplay(source) {
  return {
    createReplayClone({ base, dest, git = gitDep }) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      git(['clone', '-q', '--no-hardlinks', source, dest]);
      git(['checkout', '-q', '-B', 'main', base], { cwd: dest });
      try { git(['remote', 'remove', 'origin'], { cwd: dest }); } catch { /* expected: no origin */ }
    },
    prepareCloneEnv({ clone }) {
      fs.mkdirSync(path.join(clone, '.fair-compare'), { recursive: true });
    },
    assertNoFuture({ clone, forbidden, git = gitDep }) {
      for (const sha of forbidden || []) {
        if (!sha) continue;
        try {
          git(['cat-file', '-e', sha], { cwd: clone });
        } catch {
          continue; // expected: object absent -> not reachable
        }
        const err = new Error('future_object_reachable');
        err.code = 'future_object_reachable';
        throw err;
      }
    },
  };
}

/** A fake clock whose `sleep` only advances time -- no timer, no real wait (clean). */
function makeClock(start = 1000000) {
  const state = { t: start };
  return { now: () => state.t, sleep: async (ms) => { state.t += Number(ms) || 0; }, at: () => state.t };
}

function makeTask(source, over = {}) {
  return {
    taskId: 'fixture-task',
    slug: 'fixture-task',
    base: source.base,
    landedMerge: ABSENT_SHA,
    laneTip: '1'.repeat(40),
    doneCriteria: ['The obvious thing works', 'No new files at the repo root'],
    ...over,
  };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writePatchFile(dir, name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body);
  return p;
}

const ADD_FIX_TXT = [
  'diff --git a/fix.txt b/fix.txt',
  'new file mode 100644',
  'index 0000000000000000000000000000000000000000..e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '--- /dev/null',
  '+++ b/fix.txt',
  '@@ -0,0 +1 @@',
  '+fixed',
  '',
].join('\n');

/** A second patch that MODIFIES the first patch's file, so a two-fix lane moves its head twice. */
const MODIFY_FIX_TXT = [
  'diff --git a/fix.txt b/fix.txt',
  '--- a/fix.txt',
  '+++ b/fix.txt',
  '@@ -1 +1 @@',
  '-fixed',
  '+fixed-2',
  '',
].join('\n');

const CAPS = {
  totalUsd: 100, runUsd: 15, runWallMs: 1000000, pollMs: 50, idleNudgeMs: 1000000,
  concurrency: 3, effort: 'e1', maxObservedRounds: 6,
};

// `spentSoFar` defaults to NOTHING injected, so `runTask`'s cap falls back to its own
// `state.spentThisCall`. A test that cares about the cap passes the disk-based reader explicitly.
function makeDeps({ driver, replay, clock, spentSoFar = null, readCost }) {
  return {
    driver,
    replay,
    clock: clock.now,
    sleep: clock.sleep,
    git: gitDep,
    readCost: readCost || driver.readCost.bind(driver),
    spentSoFar,
    log: () => {},
  };
}

/* ------------------------------------------------------------------ *
 * arms: permuteArms, resolveArmModels, purity
 * ------------------------------------------------------------------ */

test('permuteArms is deterministic per (taskId, seed) and is a permutation of RUN_ORDER_ARMS', () => {
  const a = permuteArms('task-a', 20261127);
  const b = permuteArms('task-a', 20261127);
  assert.deepEqual(a, b);
  assert.deepEqual([...a].sort(), [...RUN_ORDER_ARMS].sort());
  assert.notEqual(a, RUN_ORDER_ARMS);
  const c = permuteArms('task-a', 999);
  assert.deepEqual(permuteArms('task-a', 999), c);
});

test('permuteArms differs across tasks for some seed', () => {
  const seed = 20261127;
  const orders = Array.from({ length: 12 }, (_, i) => permuteArms(`task-${i}`, seed).join(','));
  assert.ok(new Set(orders).size > 1, 'expected at least two tasks to get a different order');
});

test('resolveArmModels reads model ids from runConfig (no literals) and DL resolves as DD', () => {
  assert.deepEqual(resolveArmModels('OO', RUN_CONFIG), {
    lead: { model: STRONG, route: 'strong-route' }, worker: { model: STRONG, route: 'strong-route' },
  });
  assert.deepEqual(resolveArmModels('OL', RUN_CONFIG), {
    lead: { model: STRONG, route: 'strong-route' }, worker: { model: ECONOMY, route: 'economy-route' },
  });
  assert.deepEqual(resolveArmModels('DD', RUN_CONFIG), resolveArmModels('DL', RUN_CONFIG));
  assert.equal(ARMS.DL.nestedIn, 'DD');
});

test('lanes carry the arm parameters: OO/OL default/none, DD/DL economy/final', () => {
  assert.deepEqual(laneParamsFor('OO'), { modelTier: 'default', reviewPolicy: 'none', workerRole: 'strong' });
  assert.deepEqual(laneParamsFor('OL'), { modelTier: 'default', reviewPolicy: 'none', workerRole: 'economy' });
  assert.deepEqual(laneParamsFor('DD'), { modelTier: 'economy', reviewPolicy: 'final', workerRole: 'economy' });
  assert.deepEqual(laneParamsFor('DL'), { modelTier: 'economy', reviewPolicy: 'final', workerRole: 'economy' });
});

/* ------------------------------------------------------------------ *
 * the --arms subset (normalizeArms / laneArmsFor / runTask)
 * ------------------------------------------------------------------ */

test('normalizeArms: default is all four; a comma list is validated, de-duplicated and ordered', () => {
  assert.deepEqual(ARM_IDS, ['OO', 'OL', 'DD', 'DL']);
  assert.deepEqual(normalizeArms(undefined), ['OO', 'OL', 'DD', 'DL'], 'absent -> the unchanged default');
  assert.deepEqual(normalizeArms('DL'), ['DL']);
  assert.deepEqual(normalizeArms('DL,OO'), ['OO', 'DL'], 'catalogue order, not input order');
  assert.deepEqual(normalizeArms(['OO', 'OO', 'DL']), ['OO', 'DL'], 'duplicates collapse');
  assert.deepEqual(normalizeArms(' OO , OL '), ['OO', 'OL'], 'whitespace is trimmed');
});

test('normalizeArms refuses an unknown arm and an explicit empty subset (code, not fallback)', () => {
  assert.throws(() => normalizeArms('XX'), (e) => e.code === 'unknown_arm' && /XX/.test(e.message));
  assert.throws(() => normalizeArms('OO,ZZ'), (e) => e.code === 'unknown_arm');
  assert.throws(() => normalizeArms(''), (e) => e.code === 'empty_arms');
  assert.throws(() => normalizeArms(' , '), (e) => e.code === 'empty_arms');
  assert.throws(() => normalizeArms([]), (e) => e.code === 'empty_arms');
});

test('laneArmOf/laneArmsFor fold DL onto its DD lane; the full subset is the three permuted lanes', () => {
  assert.equal(laneArmOf('DL'), 'DD');
  assert.equal(laneArmOf('OO'), 'OO');
  assert.deepEqual(laneArmsFor(['DL']), ['DD'], 'DL runs the one DD lane');
  assert.deepEqual(laneArmsFor(['OO', 'OL', 'DD', 'DL']), [...RUN_ORDER_ARMS], 'the default lane set is unchanged');
  assert.deepEqual(laneArmsFor(['DL', 'DD']), ['DD'], 'DD and DL share one lane');
});

test('runTask --arms DL starts only the DL/DD lane and yields the DD row plus the DL row', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-arms-dl-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const patchPath = writePatchFile(root, 'fix.patch', ADD_FIX_TXT);
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath }], review: ['request_changes', 'approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps,
    arms: ['DL'], briefText: 'brief',
  });

  // Exactly ONE lane started — the DL (DD-continued) lane — never OO/OL, never a second DD lane. The
  // lane is identified by its explicit `arm` label: the slug is a neutral hash that names
  // neither the arm nor the task, so it can no longer be read for the arm.
  const created = driver.calls.filter((c) => c.op === 'createLane');
  assert.equal(created.length, 1, JSON.stringify(created.map((c) => c.args.slug)));
  assert.equal(created[0].args.arm, 'DD', 'the DL lane is served by the DD lane');
  assert.match(created[0].args.slug, SLUG_RE, 'the lane slug satisfies the program door rule');
  assert.equal(created[0].args.reviewPolicy, 'final');
  assert.equal(created[0].args.modelTier, 'economy');

  // The DD row rides along (DD IS the DL first draft), plus the DL row.
  assert.deepEqual(records.map((r) => r.arm).sort(), ['DD', 'DL']);
  const dd = records.find((r) => r.arm === 'DD');
  const dl = records.find((r) => r.arm === 'DL');
  assert.equal(dd.firstDraftHead, source.base);
  assert.equal(dl.firstDraftHead, dd.head, 'DL first draft == the DD head');
  assert.deepEqual(dl.segments.map((s) => s.label), [DL_SEGMENTS.FIRST_DRAFT, DL_SEGMENTS.POST_REVIEW]);
  assert.equal(dl.segments[0].head, dd.head, 'the DL first-draft segment is the DD row');
  assert.equal(dl.rounds.length, 2);

  fs.rmSync(root, { recursive: true, force: true });
});

test('the lane slug is door-legal, neutral, deterministic and distinct per arm', () => {
  const runId = 'replay-v27';
  const taskId = 'docs-index-determinism';
  const slug = laneSlugFor(runId, taskId, 'DD');
  // The door's OWN rule (SLUG_RE, lib/program/lane-create.js#99 enforced at :1164) — the exact rule
  // the old `fc-${taskId}-${arm}` (28 chars, uppercase) was refused by with a 400.
  assert.match(slug, SLUG_RE, `slug ${slug} must satisfy the program door rule`);
  assert.equal(slug.length, 13, 'fc- + 10 hex chars');
  assert.match(slug, /^fc-[0-9a-f]{10}$/);
  // Deterministic for the same run/task/arm, so a re-run of the same lane is recognisable.
  assert.equal(laneSlugFor(runId, taskId, 'DD'), slug);
  // Distinct across the arms of ONE task, and across runs and tasks.
  const perArm = ['OO', 'OL', 'DD', 'DL'].map((arm) => laneSlugFor(runId, taskId, arm));
  assert.equal(new Set(perArm).size, 4, 'each arm of one task gets its own slug');
  assert.notEqual(laneSlugFor('other-run', taskId, 'DD'), slug);
  assert.notEqual(laneSlugFor(runId, 'other-task', 'DD'), slug);
  // Neutral: the slug names neither the arm id nor the task id (it is `fc-` + lowercase hex only).
  for (const arm of ['OO', 'OL', 'DD', 'DL']) {
    assert.equal(laneSlugFor(runId, taskId, arm).includes(arm), false, `slug must not name the arm ${arm}`);
  }
  for (const s of perArm) assert.equal(s.includes(taskId), false, 'slug must not name the task');
});

test('every record records the neutral lane slug it was created with (slug -> task/arm join)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-slug-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief',
  });

  const slugsCreated = driver.calls.filter((c) => c.op === 'createLane').map((c) => c.args.slug);
  assert.equal(new Set(slugsCreated).size, 3, 'one (distinct) lane per runnable arm');
  for (const rec of records) {
    assert.match(rec.laneSlug, SLUG_RE, `${rec.arm} record laneSlug is door-legal`);
    assert.ok(slugsCreated.includes(rec.laneSlug), `${rec.arm} record laneSlug is one of the created lanes`);
  }
  // DL is DD continued: its row joins the DD lane's slug.
  assert.equal(records.find((r) => r.arm === 'DL').laneSlug, records.find((r) => r.arm === 'DD').laneSlug);

  fs.rmSync(root, { recursive: true, force: true });
});

test('runTask --arms DD stops at the first draft: no final review is opened', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-arms-dd-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { DD: { kind: 'noop-ready' }, review: ['request_changes', 'approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps,
    arms: ['DD'], briefText: 'brief',
  });

  assert.deepEqual(records.map((r) => r.arm), ['DD']);
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, 1);
  // No review round was observed for a DD-only request.
  const snaps = driver.calls.filter((c) => c.op === 'laneSnapshot');
  assert.equal(snaps.length, 1, `DD-only should poll once for the ready report, saw ${snaps.length}`);

  fs.rmSync(root, { recursive: true, force: true });
});

test('runTask refuses an unknown arm before any lane starts (zero spawns)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-arms-bad-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, script: { OO: { kind: 'noop-ready' } } });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  await assert.rejects(
    runTask({ task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, arms: ['XX'], briefText: 'brief' }),
    (e) => e.code === 'unknown_arm'
  );
  assert.equal(driver.calls.length, 0, 'nothing was started');

  fs.rmSync(root, { recursive: true, force: true });
});

test('runTask with no --arms is unchanged: three lanes, four records (OO, OL, DD, DL)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-arms-default-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({ task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief' });

  assert.deepEqual(records.map((r) => r.arm).sort(), ['DD', 'DL', 'OL', 'OO']);
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, 3, 'the default lane set is the three permuted arms');

  fs.rmSync(root, { recursive: true, force: true });
});

test('checkArmPurity: DD impure on a strong row, OO impure on an economy row, DL segment-aware', () => {
  const ddImpure = checkArmPurity('DD', {
    models: { lead: [ECONOMY], workers: [ECONOMY], reviewers: [] },
    byModel: { [ECONOMY]: 0.5, [STRONG]: 0.2 },
  }, RUN_CONFIG);
  assert.equal(ddImpure.pure, false);
  assert.ok(ddImpure.violations.some((v) => v.includes(STRONG)), JSON.stringify(ddImpure.violations));

  const ooImpure = checkArmPurity('OO', {
    models: { lead: [STRONG], workers: [ECONOMY], reviewers: [] }, byModel: {},
  }, RUN_CONFIG);
  assert.equal(ooImpure.pure, false);

  assert.equal(checkArmPurity('OO', { models: { lead: [STRONG], workers: [STRONG], reviewers: [] }, byModel: {} }, RUN_CONFIG).pure, true);
  assert.equal(checkArmPurity('OL', { models: { lead: [STRONG], workers: [ECONOMY], reviewers: [] }, byModel: {} }, RUN_CONFIG).pure, true);
  assert.equal(checkArmPurity('DD', { models: { lead: [ECONOMY], workers: [ECONOMY], reviewers: [] }, byModel: { [ECONOMY]: 0.8 } }, RUN_CONFIG).pure, true);
  // DL post_review: an economy lead + strong reviewer passes; a strong LEAD before any takeover fails.
  assert.equal(checkArmPurity('DL', { models: { lead: [ECONOMY], workers: [ECONOMY], reviewers: [STRONG] }, byModel: {} }, RUN_CONFIG, { segment: DL_SEGMENTS.POST_REVIEW }).pure, true);
  assert.equal(checkArmPurity('DL', { models: { lead: [STRONG], workers: [ECONOMY], reviewers: [STRONG] }, byModel: {} }, RUN_CONFIG, { segment: DL_SEGMENTS.POST_REVIEW }).pure, false);
  // DL post_takeover: the strong lead is allowed (that is the takeover).
  assert.equal(checkArmPurity('DL', { models: { lead: [ECONOMY, STRONG], workers: [ECONOMY], reviewers: [STRONG] }, byModel: {} }, RUN_CONFIG, { segment: DL_SEGMENTS.POST_TAKEOVER }).pure, true);
  assert.equal(checkArmPurity('DL', { models: { reviewers: [ECONOMY] }, byModel: {} }, RUN_CONFIG).pure, false);
});

test('the TL staffing line names the four flavours and the brief is arm-neutral with the lane READY protocol', () => {
  assert.match(TL_STAFFING_SAID, /opus only, opus led, Deepseek led\. Deepseek only/);
  const task = { taskId: 't', scopeMd: 'Do the thing.', doneCriteria: ['A', 'B'] };
  const brief = renderArmBrief(task);
  assert.match(brief, /memda_program_report/);
  assert.match(brief, /never call `memda_landing_submit`/);
  for (const arm of ['OO', 'OL', 'DD', 'DL']) assert.equal(brief.includes(arm), false, 'the brief never spells an arm');
  assert.equal(renderArmBrief(task), renderArmBrief(task), 'same task -> same bytes');
});

test('clampDoneCriteria truncates to 8 lines of 200 chars and reports it', () => {
  const long = [Array.from({ length: 10 }, (_, i) => `criterion ${i}`)];
  const r = clampDoneCriteria(long[0]);
  assert.equal(r.criteria.length, 8);
  assert.equal(r.truncated, true);
  const wide = clampDoneCriteria(['x'.repeat(250)]);
  assert.equal(wide.criteria[0].length, 200);
  assert.equal(wide.truncated, true);
  const fine = clampDoneCriteria(['a', 'b']);
  assert.equal(fine.truncated, false);
});

/* ------------------------------------------------------------------ *
 * runner: lane happy path, DD-before-review, DL segments, EM, caps, no-future
 * ------------------------------------------------------------------ */

test('all arms run as lanes; DD record lands before any review round; DL sees 2 rounds and segments', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-runner-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const patchPath = writePatchFile(root, 'fix.patch', ADD_FIX_TXT);
  const task = makeTask(source);
  const ddRecordPath = path.join(runRoot, 'arms', task.taskId, 'DD', 'record.json');

  // Capture DD's record at the moment the DD lane's FIRST review round is opened (a `laneSnapshot`
  // call whose lane already has a ready report), to prove the record predates the first review.
  let ddTicket = null;
  let ddSnapshotAtFirstReview = null;
  let ddSnapshots = 0;
  const driver = createFakeDriver({
    git: gitDep,
    clock: clock.now,
    script: {
      OO: { kind: 'noop-ready' },
      OL: { kind: 'noop-ready' },
      DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath }],
      review: ['request_changes', 'approve'],
    },
    onCall: (entry) => {
      // The arm rides the explicit `arm` label, not the (now neutral) slug.
      if (entry.op === 'createLane' && entry.args.arm === 'DD') ddTicket = entry.args.ticketId;
      if (entry.op === 'laneSnapshot' && entry.args.ticketId === ddTicket) {
        ddSnapshots += 1;
        // The DD record must already exist at the FIRST snapshot that opens a review round.
        const rec = readJson(ddRecordPath);
        if (rec && ddSnapshotAtFirstReview === null) ddSnapshotAtFirstReview = rec;
      }
    },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps,
    briefText: 'arm-neutral brief',
  });

  assert.deepEqual(records.map((r) => r.arm).sort(), ['DD', 'DL', 'OL', 'OO'].sort());
  for (const r of records) {
    assert.ok(r.conditions, `${r.arm} conditions`);
    assert.equal(r.conditions.leadModel, r.arm === 'OO' || r.arm === 'OL' ? STRONG : ECONOMY);
    assert.equal(r.conditions.effort, 'e1');
    assert.equal(r.conditions.ctmSha, 'abc1234');
    assert.equal(typeof r.conditions.claudeVersionStart, 'string');
    assert.equal(typeof r.conditions.claudeVersionEnd, 'string');
  }

  // when the DD lane's first review round opens, DD's record already exists with H1.
  assert.ok(ddSnapshotAtFirstReview, 'the DD lane was polled');
  assert.equal(ddSnapshotAtFirstReview.status, 'ready');
  assert.equal(ddSnapshotAtFirstReview.head, source.base);
  assert.equal(ddSnapshotAtFirstReview.firstDraftHead, source.base);

  // Exactly one lane per runnable arm; the DL record comes from DD's lane, never a fourth lane.
  const lanesCreated = driver.calls.filter((c) => c.op === 'createLane');
  assert.equal(lanesCreated.length, 3);
  assert.deepEqual(lanesCreated.map((c) => c.args.modelTier).sort(), ['default', 'default', 'economy']);
  assert.equal(driver.calls.filter((c) => c.op === 'startProgram').length, 1);
  assert.equal(driver.calls.filter((c) => c.op === 'endProgram').length, 1);
  // The TL staffing carries the harness's own line.
  const staffing = driver.calls.find((c) => c.op === 'setStaffing');
  assert.equal(staffing.args.said, TL_STAFFING_SAID);
  assert.equal(staffing.args.model, STRONG);

  // DD: H1 with no review round of its own; the review rounds live on the DL continuation.
  const dd = records.find((r) => r.arm === 'DD');
  const dl = records.find((r) => r.arm === 'DL');
  assert.equal(dd.head, source.base);
  assert.equal(dd.firstDraftHead, source.base);
  assert.deepEqual(dd.rounds, []);
  assert.equal(dd.setupDefects.length, 0, 'DD is pure');

  // Request-changes then approve: 2 rounds, the DD lead fixed, DL head moved.
  assert.equal(dl.firstDraftHead, source.base);
  assert.notEqual(dl.head, source.base);
  assert.equal(dl.rounds.length, 2);
  assert.deepEqual(dl.rounds.map((r) => r.verdict), ['request_changes', 'approve']);
  assert.equal(dl.tookOver, false);
  assert.deepEqual(dl.segments.map((s) => s.label), [DL_SEGMENTS.FIRST_DRAFT, DL_SEGMENTS.POST_REVIEW]);
  assert.equal(dl.segments[0].head, source.base);
  assert.equal(dl.setupDefects.length, 0, 'DL is pure');

  // OO/OL never get a review round (review_policy:'none').
  for (const arm of ['OO', 'OL']) {
    const rec = records.find((r) => r.arm === arm);
    assert.deepEqual(rec.rounds, [], `${arm} has no review round`);
    assert.equal(rec.segments, undefined, `${arm} carries no segments`);
    assert.equal(rec.status, 'ready');
    assert.equal(rec.leadSessionId ? true : false, true);
  }
  // The DD lead's picks are economy only (never switched to strong).
  const leadPicks = driver.calls.filter((c) => c.op === 'setDelegatePick' && c.args.ctmSessionId === dd.leadSessionId);
  assert.ok(leadPicks.length >= 1);
  assert.ok(leadPicks.every((c) => c.args.model === ECONOMY));

  fs.rmSync(root, { recursive: true, force: true });
});

test('every record stores the costWindow it was read with, beside costUsd', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-window-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps,
    briefText: 'arm-neutral brief',
  });

  for (const rec of records) {
    assert.ok(rec.costWindow, `${rec.arm} carries a costWindow`);
    assert.equal(typeof rec.costWindow.since, 'number', `${rec.arm} window.since`);
    assert.equal(typeof rec.costWindow.until, 'number', `${rec.arm} window.until`);
    assert.ok(rec.costWindow.until >= rec.costWindow.since, `${rec.arm} window is ordered`);
    assert.ok(rec.costWindow.rootCtmSessionIds.length >= 1, `${rec.arm} window names its roots`);
    assert.ok(rec.costWindow.rootCtmSessionIds.every((id) => typeof id === 'string' && id), `${rec.arm} roots are ids`);
  }
  const oo = records.find((r) => r.arm === 'OO');
  assert.deepEqual(oo.costWindow.rootCtmSessionIds, [oo.leadSessionId]);

  const onDisk = readJson(path.join(runRoot, 'arms', task.taskId, 'OO', 'record.json'));
  assert.deepEqual(onDisk.costWindow, oo.costWindow);
  assert.deepEqual(onDisk.costUsd, oo.costUsd);

  fs.rmSync(root, { recursive: true, force: true });
});

test('every record carries its own emRetries and the run total is their sum', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-retries-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const base = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  // The scripted fake has no retry counter (it never talks to a dev CTM), so wrap it — every
  // laneSnapshot is one retried read here, exactly the counter shape the real lane driver exposes.
  // `concurrency: 1` makes the lanes run SERIALLY, so each record's own polling is deterministic.
  let retries = 0;
  const driver = {
    ...base,
    retryCount: () => retries,
    laneSnapshot: async (args) => { retries += 1; return base.laneSnapshot(args); },
  };
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock, readCost: base.readCost.bind(base) });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: { ...CAPS, concurrency: 1 }, deps, briefText: 'arm-neutral brief',
  });

  assert.equal(records.length, 4);
  for (const rec of records) assert.ok(Number.isInteger(rec.emRetries) && rec.emRetries >= 0, `${rec.arm} emRetries is a count`);
  assert.ok(retries >= 4, 'the lanes polled their boards');
  // The rows sum EXACTLY to the driver counter: no retry is double-counted, none is lost.
  assert.equal(records.reduce((n, r) => n + r.emRetries, 0), retries, 'the rows sum to the driver counter');
  for (const arm of ['OO', 'OL', 'DD', 'DL']) {
    assert.ok(records.find((r) => r.arm === arm).emRetries >= 1, `${arm} claims at least one retry`);
  }

  // The run JSON (cmd-run.js#summarize) carries the same total, so an operator reads the retry cost off
  // the run itself.
  const summary = summarize(RUN_CONFIG.runId, records, runRoot, ARM_IDS);
  assert.equal(summary.emRetries, retries);
  assert.ok(summary.records.every((row) => typeof row.emRetries === 'number'), 'every row exposes emRetries');

  // A driver with NO counter (the un-instrumented shape) reads 0 — never NaN/undefined.
  const plain = createFakeDriver({ git: gitDep, clock: clock.now, script: { OO: { kind: 'noop-ready' } } });
  assert.equal(readRetriesOf(plain), 0);
  assert.equal(readRetriesOf(null), 0);

  fs.rmSync(root, { recursive: true, force: true });
});

test('two tasks each open and CLOSE their own program — no already_member on task 2', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-programs-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  // ONE driver for BOTH tasks (exactly what cmd-run's task loop / run-em's loop does): the fake driver
  // enforces the door's membership rule, so a task that leaves its program open makes the NEXT task's
  // startProgram throw `already_member`.
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const taskA = makeTask(source, { taskId: 'task-a', slug: 'task-a' });
  const taskB = makeTask(source, { taskId: 'task-b', slug: 'task-b' });
  const arms = ['DD', 'DL'];

  const recsA = await runTask({ task: taskA, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, arms, briefText: 'brief-a' });
  const recsB = await runTask({ task: taskB, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, arms, briefText: 'brief-b' });

  // Both tasks ran to the end: one program opened + CLOSED per task, never two open at once.
  const starts = driver.calls.filter((c) => c.op === 'startProgram');
  const ends = driver.calls.filter((c) => c.op === 'endProgram');
  assert.equal(starts.length, 2, 'one program per task');
  assert.equal(ends.length, 2, 'each task CLOSED its program');
  assert.ok(ends.every((c) => c.args.outcome === 'completed'), 'the door outcome is the accepted `completed`');
  assert.deepEqual(recsA.map((r) => r.arm).sort(), ['DD', 'DL']);
  assert.deepEqual(recsB.map((r) => r.arm).sort(), ['DD', 'DL']);
  // Both tasks' lanes were created (task 2 was never refused).
  const lanes = driver.calls.filter((c) => c.op === 'createLane');
  assert.ok(lanes.length >= 2, 'both tasks created their lanes');

  fs.rmSync(root, { recursive: true, force: true });
});

test('a takeover script yields a post_takeover segment with a strong lead, and DD stays pure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-takeover-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const patchPath = writePatchFile(root, 'fix.patch', ADD_FIX_TXT);
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: {
      OO: { kind: 'noop-ready' },
      OL: { kind: 'noop-ready' },
      DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath }, { kind: 'apply-patch', patchPath }],
      review: ['request_changes', 'approve'],
      takeoverAfterRound: 1,
    },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps,
    briefText: 'brief',
  });

  const dd = records.find((r) => r.arm === 'DD');
  const dl = records.find((r) => r.arm === 'DL');
  assert.equal(dd.setupDefects.length, 0, 'DD is pure even when the DL continuation takes over');
  assert.equal(dl.tookOver, true);
  assert.equal(typeof dl.takeoverAt, 'number');
  assert.ok(dl.takeoverTrigger, 'a takeover trigger is recorded');
  assert.deepEqual(dl.segments.map((s) => s.label), [
    DL_SEGMENTS.FIRST_DRAFT, DL_SEGMENTS.POST_REVIEW, DL_SEGMENTS.POST_TAKEOVER,
  ]);
  // The post_takeover segment's lead models include the strong model (allowed there).
  const postTakeover = dl.segments.find((s) => s.label === DL_SEGMENTS.POST_TAKEOVER);
  assert.ok(postTakeover.models.lead.includes(STRONG), JSON.stringify(postTakeover.models));
  // The DL record is pure under the post_takeover segment rule.
  assert.equal(dl.setupDefects.length, 0, JSON.stringify(dl.setupDefects));

  fs.rmSync(root, { recursive: true, force: true });
});

// ── the takeover fields come from OBSERVED events, never a spend line alone ──

/** Deps for a bare `observeLane` drive: no git spawn (unit tier), a fake clock and a scripted cost. */
function observeDeps(laneSnapshot, { readCost = async () => ({ usd: 0 }) } = {}) {
  const clock = makeClock();
  return {
    clock,
    deps: {
      driver: { laneSnapshot, messageLane: async () => {}, readCost },
      clock: clock.now,
      sleep: clock.sleep,
      git: () => { throw new Error('no git in this test'); },
      readCost,
      log: () => {},
    },
    caps: { maxObservedRounds: 6, runWallMs: 10_000_000, runUsd: 1000, idleNudgeMs: 10_000_000, pollMs: 0 },
  };
}

test('observeLane names the takeover trigger the DEV policy recorded', async () => {
  let call = 0;
  const { deps, caps } = observeDeps(async () => {
    call += 1;
    if (call === 1) {
      return {
        leadSessionId: 'lead-1',
        reports: [],
        finalReviews: [{ round: 1, state: 'done', verdict: 'request_changes', escalatedTrigger: null }],
        modelChoice: { source: 'default', tier: 'economy' },
      };
    }
    return {
      leadSessionId: 'lead-1',
      reports: [],
      finalReviews: [
        { round: 1, state: 'done', verdict: 'request_changes', escalatedTrigger: null },
        { round: 2, state: 'done', verdict: 'approve', escalatedTrigger: null },
      ],
      // The dev policy names its verdict (a T-code) as `model_choice.reason`.
      modelChoice: { source: 'escalation', tier: 'default', reason: 'T4' },
    };
  });

  const observed = await observeLane({ caps, deps }, {
    programId: 'p1', ticketId: 't1', leadSessionId: 'lead-1', clone: '/nonexistent', branch: 'main', startedAt: deps.clock(),
  });

  assert.equal(observed.status, 'ready');
  assert.equal(typeof observed.takeoverAt, 'number', 'the escalation IS the observed takeover');
  assert.equal(observed.takeoverTrigger, 'T4', 'the trigger is the policy-recorded verdict, not a guess');
});

test('a big spend with no escalation is NOT a takeover (no spend line alone)', async () => {
  const { deps, caps } = observeDeps(
    async () => ({
      leadSessionId: 'lead-1',
      reports: [],
      finalReviews: [{ round: 1, state: 'done', verdict: 'request_changes', escalatedTrigger: null }],
      modelChoice: { source: 'default', tier: 'economy' },
    }),
    // The only spend line left is the run cap, and it stops the lane rather than "taking it over".
    { readCost: async () => ({ usd: 999 }) },
  );
  caps.runUsd = 1;

  const observed = await observeLane({ caps, deps }, {
    programId: 'p1', ticketId: 't1', leadSessionId: 'lead-1', clone: '/nonexistent', branch: 'main', startedAt: deps.clock(),
  });

  assert.equal(observed.status, 'cap_hit');
  assert.equal(observed.takeoverAt, null, 'spend alone never fires a takeover');
  assert.equal(observed.takeoverTrigger, null);
});

test('the observation stops at maxObservedRounds when the reviewer never approves', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-rounds-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: {
      OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' },
      DD: { kind: 'noop-ready' }, review: ['request_changes'],
    },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: { ...CAPS, maxObservedRounds: 3 }, deps, briefText: 'brief',
  });

  const dl = records.find((r) => r.arm === 'DL');
  assert.equal(dl.rounds.length, 3);
  assert.equal(dl.rounds.every((r) => r.verdict === 'request_changes'), true);
  assert.equal(dl.status, 'cap_hit');
  assert.equal(dl.reason, 'max_observed_rounds');

  fs.rmSync(root, { recursive: true, force: true });
});

test('once cost crosses totalUsd, no further lane launches and status is cap_hit', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-cap-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, cost: 0.4 });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: { ...CAPS, totalUsd: 0.3, concurrency: 1 }, arms: ['OO', 'OL'], deps, briefText: 'brief',
  });

  // The first lane launched (spent was 0); the second lane create was refused by the total cap.
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, 1);
  assert.equal(records.length, 2);
  assert.equal(records[0].status, 'ready');
  assert.equal(records[1].status, 'cap_hit');
  assert.equal(records[1].reason, 'total_cap');

  fs.rmSync(root, { recursive: true, force: true });
});

test('the total cap uses the injected DISK total alone, so a task is not counted twice', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-cap-disk-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, cost: 0.4 });
  // What cmd-run.js#spentSoFar / cmd-run-em.js inject: the authoritative, LANE-DEDUPED total read off
  // the records already written. `finalize()` writes each finished lane's record before returning, so
  // this total already contains this call's own money.
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock, spentSoFar: () => spentSoFar(runRoot) });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: { ...CAPS, totalUsd: 0.8, concurrency: 1 }, arms: ['OO', 'OL', 'DD'], deps, briefText: 'brief',
  });

  // Two $0.4 lanes fit exactly under $0.8; the third lane is refused AT the cap (0.8 >= 0.8). Under the
  // old `spentSoFar() + spentThisCall` double count the second lane already read 0.4 + 0.4 = 0.8 and
  // was refused, so only ONE lane would have launched — the cap would trip at half the real spend.
  assert.equal(records.length, 3, 'one record per requested arm');
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, 2, 'exactly two lanes launched');
  assert.equal(records.filter((rec) => rec.status === 'ready').length, 2, 'two lanes completed');
  const refused = records.filter((rec) => rec.status === 'cap_hit');
  assert.equal(refused.length, 1, 'the third lane is refused');
  assert.equal(refused[0].reason, 'total_cap');
  assert.equal(spentSoFar(runRoot), 0.8, 'the run total is the two completed lanes, read once');

  fs.rmSync(root, { recursive: true, force: true });
});

test('the scripted EM nudges a silent lane 3 times, then records no_head', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-silent-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, script: { OO: { kind: 'silent' } } });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: { ...CAPS, idleNudgeMs: 100, pollMs: 50 }, arms: ['OO'], deps, briefText: 'brief',
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'no_head');
  assert.equal(records[0].emNudges, 3);
  const nudges = driver.calls.filter((c) => c.op === 'messageLane');
  assert.equal(nudges.length, 3);
  assert.ok(nudges.every((c) => c.args.text === NUDGE_TEXT));
  assert.match(NUDGE_TEXT, /Proceed with your stated default; when done, report ready\./);

  fs.rmSync(root, { recursive: true, force: true });
});

test('assertNoFuture throwing marks the run invalid and launches no lane (no-future refusal)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-future-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  // The forbidden sha (the source's `future` commit) IS reachable in the clone.
  const task = makeTask(source, { landedMerge: source.future });
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, script: { OO: { kind: 'noop-ready' } } });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps,
    arms: ['OO'], briefText: 'brief',
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'invalid');
  assert.ok(records[0].setupDefects.some((d) => d.includes('assertNoFuture')));
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, 0);

  fs.rmSync(root, { recursive: true, force: true });
});

test('re-running runTask skips arms whose record.json already carries a final status', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-rerun-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, script: { OO: { kind: 'noop-ready' } } });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  await runTask({ task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, arms: ['OO'], briefText: 'brief' });
  const launchesAfterFirst = driver.calls.filter((c) => c.op === 'createLane').length;

  await runTask({ task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, arms: ['OO'], briefText: 'brief' });
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, launchesAfterFirst);

  await runTask({ task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, arms: ['OO'], briefText: 'brief', rerunArms: ['fixture-task:OO'] });
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, launchesAfterFirst + 1);

  fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * DL segment costs: cumulative + incremental, reviewer roots, per-lead takeover
 * ------------------------------------------------------------------ */

/** A two-DB cost fixture under os.tmpdir(): `worker_sessions` (the tree) + `usage_calls` (the money). */
function buildCostFixture({ workers = [], usage = [] } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dlcost-'));
  const coreDbPath = path.join(root, 'core.db');
  const usageDbPath = path.join(root, 'usage.db');

  const core = new DatabaseSync(coreDbPath);
  try {
    core.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, launch_json TEXT, agent_session_id TEXT)');
    const ins = core.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, launch_json, agent_session_id) VALUES (?, ?, ?, ?)');
    for (const row of workers) ins.run(row.ctmSessionId, row.parentCtmSessionId || null, row.launchJson || null, row.agentSessionId || null);
  } finally {
    core.close();
  }

  const usageDb = new DatabaseSync(usageDbPath);
  try {
    usageDb.exec('CREATE TABLE usage_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, cost_micros INTEGER, ts TEXT)');
    const ins = usageDb.prepare('INSERT INTO usage_calls (session_id, model, cost_micros, ts) VALUES (?, ?, ?, ?)');
    for (const row of usage) ins.run(row.sessionId, row.model, row.costMicros, row.ts);
  } finally {
    usageDb.close();
  }

  return { root, coreDbPath, usageDbPath };
}

/** A deterministic money reader: each session root contributes a fixed amount, so a CUMULATIVE
 *  window (which accumulates roots) makes each later DL segment's usd strictly larger. */
function rampCostReader() {
  const windows = [];
  const readCost = async (win = {}) => {
    windows.push(win);
    const roots = (win.rootCtmSessionIds || []).length;
    const reviewers = (win.reviewerRootIds || []).length;
    const usd = Math.round((roots * 1 + reviewers * 0.5) * 1e6) / 1e6;
    return { usd, models: { lead: [], workers: [], reviewers: [] }, byModel: {}, calls: {}, settled: true };
  };
  readCost.windows = windows;
  return readCost;
}

test('DL segments are CUMULATIVE from lane start, and each records its own incremental figure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-cumulative-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const patchPath = writePatchFile(root, 'fix.patch', ADD_FIX_TXT);
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: {
      OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' },
      DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath }],
      review: ['request_changes', 'approve'], takeoverAfterRound: 1,
      relaunchLeadOnTakeover: true,
    },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock, readCost: rampCostReader() });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief',
  });

  const dd = records.find((r) => r.arm === 'DD');
  const dl = records.find((r) => r.arm === 'DL');
  assert.deepEqual(dl.segments.map((s) => s.label), [
    DL_SEGMENTS.FIRST_DRAFT, DL_SEGMENTS.POST_REVIEW, DL_SEGMENTS.POST_TAKEOVER,
  ]);
  // Every segment reads from the lane's start (cumulative), so smoke-report's "last segment cost" is
  // the whole arm — never a sub-window's undercount.
  const startedAt = dd.costWindow.since;
  for (const seg of dl.segments) {
    assert.equal(seg.costWindow.since, startedAt, `${seg.label} reads cumulatively from lane start`);
  }
  const [first, second, third] = dl.segments;
  // The first segment adds its entire cumulative total; each later one adds only what it grew by.
  assert.equal(first.incrementalUsd, first.costUsd.usd, 'the first segment adds its whole cumulative total');
  assert.equal(second.incrementalUsd, second.costUsd.usd - first.costUsd.usd, JSON.stringify(dl.segments));
  assert.equal(third.incrementalUsd, third.costUsd.usd - second.costUsd.usd, JSON.stringify(dl.segments));
  assert.ok(second.costUsd.usd > first.costUsd.usd && third.costUsd.usd > second.costUsd.usd, 'cumulative usd grows monotonically');
  // The incremental figures sum to the last segment's cumulative total.
  assert.equal(
    Math.round((first.incrementalUsd + second.incrementalUsd + third.incrementalUsd) * 1e6) / 1e6,
    third.costUsd.usd,
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test('a reviewer worker root is bucketed under reviewers (never workers) and keeps post_review pure', async () => {
  // (a) cost.js: a reviewer launched under its OWN parent (not a descendant of the lead) is invisible
  // to the descendant walk, so `reviewerRootIds` is what buckets it — and it must never land in workers.
  const fixture = buildCostFixture({
    workers: [
      { ctmSessionId: 'L1', parentCtmSessionId: null, launchJson: null, agentSessionId: null },
      { ctmSessionId: 'W1', parentCtmSessionId: 'L1', launchJson: null, agentSessionId: null },
      // The reviewer: no launch_json flag (nothing classifies it by itself), parent null (out of tree).
      { ctmSessionId: 'R1', parentCtmSessionId: null, launchJson: null, agentSessionId: null },
    ],
    usage: [
      { sessionId: 'L1', model: 'economy-model', costMicros: 1 * MICROS_PER_USD, ts: '2026-11-27T10:00:00.000Z' },
      { sessionId: 'W1', model: 'economy-model', costMicros: 0.5 * MICROS_PER_USD, ts: '2026-11-27T10:00:01.000Z' },
      { sessionId: 'R1', model: 'strong-model', costMicros: 0.25 * MICROS_PER_USD, ts: '2026-11-27T10:00:02.000Z' },
    ],
  });
  try {
    const cost = await readCost({
      usageDbPath: fixture.usageDbPath, coreDbPath: fixture.coreDbPath,
      rootCtmSessionIds: ['L1'], reviewerRootIds: ['R1'], settleMs: 0,
    });
    assert.equal(cost.workers, 0.5, 'only the in-tree worker is a worker');
    assert.equal(cost.reviewers, 0.25, 'the out-of-tree reviewer root is a reviewer');
    assert.equal(cost.usd, 1.75);
    assert.deepEqual(cost.models.workers, ['economy-model']);
    assert.deepEqual(cost.models.reviewers, ['strong-model']);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }

  // (b) the runner: a review round's reviewer worker id is threaded as a reviewer root on the
  // post_review segment, and the segment stays pure (economy lead, strong reviewer only).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reviewer-root-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief',
  });
  const dl = records.find((r) => r.arm === 'DL');
  const postReview = dl.segments.find((s) => s.label === DL_SEGMENTS.POST_REVIEW);
  assert.equal(postReview.costWindow.reviewerRootIds.length, 1, 'the reviewer worker is a cost root');
  assert.equal(postReview.costWindow.rootCtmSessionIds.includes(postReview.costWindow.reviewerRootIds[0]), true);
  assert.deepEqual(postReview.models.reviewers, [STRONG], JSON.stringify(postReview.models));
  assert.equal(postReview.models.workers.includes(STRONG), false, 'the reviewer is never a worker');
  assert.equal(postReview.purity.pure, true, JSON.stringify(postReview.purity));

  fs.rmSync(root, { recursive: true, force: true });
});

test('a takeover under a NEW lead session id attributes the strong lead rows to post_takeover only', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-newlead-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const patchPath = writePatchFile(root, 'fix.patch', ADD_FIX_TXT);
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: {
      OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' },
      DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath }],
      review: ['request_changes', 'approve'], takeoverAfterRound: 1,
      relaunchLeadOnTakeover: true,
    },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief',
  });
  const dl = records.find((r) => r.arm === 'DL');
  const firstDraft = dl.segments.find((s) => s.label === DL_SEGMENTS.FIRST_DRAFT);
  const postReview = dl.segments.find((s) => s.label === DL_SEGMENTS.POST_REVIEW);
  const postTakeover = dl.segments.find((s) => s.label === DL_SEGMENTS.POST_TAKEOVER);
  assert.ok(postTakeover, 'the takeover produced a post_takeover segment');

  // The relaunched (strong) lead id appears as a root ONLY from post_takeover onward.
  const newLead = postTakeover.costWindow.rootCtmSessionIds.find((id) => !postReview.costWindow.rootCtmSessionIds.includes(id));
  assert.ok(newLead, 'a second lead session id is introduced by the takeover');
  assert.equal(firstDraft.costWindow.rootCtmSessionIds.includes(newLead), false, 'the new lead never counts as the first draft');
  assert.equal(postReview.costWindow.rootCtmSessionIds.includes(newLead), false, 'the new lead never counts toward post_review');
  assert.equal(postTakeover.costWindow.rootCtmSessionIds.includes(newLead), true, 'post_takeover claims every lead id');
  assert.equal(firstDraft.costWindow.rootCtmSessionIds.length, 1, 'the first draft owns a single lead root');

  // The strong LEAD row lands in post_takeover only — post_review stays an economy lead.
  assert.equal(postReview.models.lead.includes(STRONG), false, JSON.stringify(postReview.models));
  assert.ok(postTakeover.models.lead.includes(STRONG), JSON.stringify(postTakeover.models));
  assert.equal(postReview.purity.pure, true, JSON.stringify(postReview.purity));
  assert.equal(dl.setupDefects.length, 0, JSON.stringify(dl.setupDefects));

  fs.rmSync(root, { recursive: true, force: true });
});

test('post_review head is the LAST reviewed head before the takeover, never the first review head', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reviewhead-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const patch1 = writePatchFile(root, 'fix1.patch', ADD_FIX_TXT);
  const patch2 = writePatchFile(root, 'fix2.patch', MODIFY_FIX_TXT);
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: {
      OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' },
      // Two fix rounds before the takeover, so the second round's head ≠ the first round's head.
      DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath: patch1 }, { kind: 'apply-patch', patchPath: patch2 }],
      review: ['request_changes', 'request_changes', 'approve'], takeoverAfterRound: 2,
    },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief',
  });
  const dl = records.find((r) => r.arm === 'DL');
  assert.equal(dl.rounds.length, 3, JSON.stringify(dl.rounds));
  assert.equal(dl.rounds[0].head, source.base, 'reviewed the base');
  assert.notEqual(dl.rounds[1].head, dl.rounds[0].head, 'reviewed the first fix');

  const postReview = dl.segments.find((s) => s.label === DL_SEGMENTS.POST_REVIEW);
  assert.equal(postReview.head, dl.rounds[1].head, 'post_review is the LAST settled review before the takeover');
  assert.notEqual(postReview.head, dl.rounds[0].head, 'post_review is never the FIRST review head');

  fs.rmSync(root, { recursive: true, force: true });
});


/* ------------------------------------------------------------------ *
 * the run's spend total counts each LANE once
 * ------------------------------------------------------------------ */

test('spentSoFar counts a nested DD+DL pair ONCE and OO/OL each once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-spend-'));
  const runRoot = path.join(root, 'run');
  const rec = (taskId, arm, usd) => ({ taskId, arm, costUsd: { usd } });
  const write = (taskId, arm, usd) => {
    const dir = path.join(runRoot, 'arms', taskId, arm);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'record.json'), `${JSON.stringify(rec(taskId, arm, usd))}\n`);
  };
  // t1: the DD lane produced a DD row (its FIRST-DRAFT window) AND a DL row (the whole lane, cumulative).
  write('t1', 'OO', 3.5);
  write('t1', 'OL', 2.0);
  write('t1', 'DD', 0.8);
  write('t1', 'DL', 2.25);
  // t2: a DD-only request — no DL row, so the DD row IS that lane's whole total.
  write('t2', 'DD', 1.5);

  // OO once + OL once + (DL once, the DD row it nests superseded) + t2's DD once.
  assert.equal(spentSoFar(runRoot), 3.5 + 2.0 + 2.25 + 1.5);

  // The rule is per LANE and order-independent: a DD row nested in DL is superseded whichever is seen first.
  const ddFirst = laneSpendRecords([rec('t1', 'DD', 0.8), rec('t1', 'DL', 2.25), rec('t1', 'OO', 3.5), rec('t1', 'OL', 2.0)]);
  assert.deepEqual(ddFirst.map((r) => r.arm), ['DL', 'OO', 'OL']);
  const dlFirst = laneSpendRecords([rec('t1', 'DL', 2.25), rec('t1', 'DD', 0.8)]);
  assert.deepEqual(dlFirst.map((r) => r.arm), ['DL']);
  assert.equal(spendOfRecords([rec('t1', 'DD', 0.8), rec('t1', 'DL', 2.25)]), 2.25, 'the nested first draft is not added twice');

  // OO/OL keep their own lane, and a bare-number cost reads the same as a `{usd}` object.
  assert.equal(spendOfRecords([rec('t3', 'OO', 1), rec('t3', 'OL', 2)]), 3);
  assert.equal(spendOfRecords([{ taskId: 't4', arm: 'OO', costUsd: 1.25 }]), 1.25);

  fs.rmSync(root, { recursive: true, force: true });
});

test('every record carries the attempt ledgersDir it was read against (or null)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-ledgersdir-'));
  const source = makeSourceRepo(root);
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, cost: 0.4 });
  const ledgersDir = path.join(root, 'dev-ledgers', '1700000000000');
  const deps = { ...makeDeps({ driver, replay: makeReplay(source.dir), clock }), ledgersDir };

  const records = await runTask({
    task, runRoot: path.join(root, 'run'), hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: CAPS, arms: ['OO'], deps, briefText: 'brief',
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].ledgersDir, ledgersDir);
  assert.equal(readJson(path.join(root, 'run', 'arms', task.taskId, 'OO', 'record.json')).ledgersDir, ledgersDir);

  // No `deps.ledgersDir` -> null, never a guessed path.
  const plain = makeDeps({ driver, replay: makeReplay(source.dir), clock });
  const none = await runTask({
    task, runRoot: path.join(root, 'run2'), hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed,
    caps: CAPS, arms: ['OO'], deps: plain, briefText: 'brief',
  });
  assert.equal(none[0].ledgersDir, null);

  fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * every lane is ENDED through the door, with an outcome it accepts
 * ------------------------------------------------------------------ */

test('the lane-end outcome the door ACCEPTS is what the runner sends (and the door would refuse without it)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-lane-end-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now,
    script: { OO: { kind: 'noop-ready' }, OL: { kind: 'noop-ready' }, DD: { kind: 'noop-ready' }, review: ['approve'] },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  const records = await runTask({
    task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, briefText: 'brief',
  });
  assert.deepEqual(records.map((r) => r.arm).sort(), ['DD', 'DL', 'OL', 'OO']);

  // Every lane end carried an outcome from the door's own vocabulary, and a `completed` replay lane
  // carried the accept reason the gate needs (a replay lane never lands).
  const ends = driver.calls.filter((c) => c.op === 'endLane');
  assert.ok(ends.length >= 3, 'every lane was ended');
  for (const call of ends) {
    assert.ok(['completed', 'dropped', 'stopped', 'adopted_closed'].includes(String(call.args.outcome)),
      `outcome ${String(call.args.outcome)} is one the door accepts`);
    if (call.args.outcome === 'completed') assert.ok(String(call.args.acceptUnverifiedReason).length > 0, 'completed carries the gate reason');
  }
  // …and the program closed with the door's own program-end outcome.
  const programEnd = driver.calls.filter((c) => c.op === 'endProgram');
  assert.equal(programEnd.length, 1);
  assert.equal(programEnd[0].args.outcome, 'completed');

  // The regression itself, driven through the fake (which mirrors the door): the OLD call shape — no
  // `outcome` — is refused `invalid_request` BEFORE any write, so the lane would keep no `ended` row and
  // `program_end` would then refuse `lanes_open`, leaving the EM a program member (replay-v34's defect).
  await assert.rejects(
    // `async` so the door's SYNCHRONOUS refusal arrives as a rejection `assert.rejects` can match.
    async () => driver.endLane({ ticketId: 'tkt-does-not-matter', reason: 'arm_complete' }),
    (err) => err.code === 'invalid_request' && /outcome must be one of/.test(err.message),
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test('a task whose lane reported no_head is followed by a successful next program_start', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-nohead-then-start-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  // ONE driver for BOTH tasks (exactly what cmd-run's / run-em's task loop does).
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, script: { OO: { kind: 'silent' } } });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });
  const caps = { ...CAPS, idleNudgeMs: 100, pollMs: 50 };
  const taskA = makeTask(source, { taskId: 'task-a', slug: 'task-a' });
  const taskB = makeTask(source, { taskId: 'task-b', slug: 'task-b' });

  const recsA = await runTask({ task: taskA, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps, deps, arms: ['OO'], briefText: 'brief-a' });
  assert.equal(recsA[0].status, 'no_head');
  assert.equal(recsA[0].emNudges, 3);
  // The no_head lane was STOPPED (a name the door accepts) — not left open.
  const stop = driver.calls.find((c) => c.op === 'endLane');
  assert.equal(stop.args.outcome, 'stopped');
  assert.equal(driver.calls.filter((c) => c.op === 'endProgram').length, 1, 'task A closed its program');

  // The next task's program_start is NOT refused already_member: membership was cleared by the end.
  const recsB = await runTask({ task: taskB, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps, deps, arms: ['OO'], briefText: 'brief-b' });
  assert.equal(recsB.length, 1);
  assert.equal(recsB[0].status, 'no_head');
  assert.equal(driver.calls.filter((c) => c.op === 'startProgram').length, 2, 'both tasks opened their program');
  assert.equal(driver.calls.filter((c) => c.op === 'endProgram').length, 2, 'both tasks closed their program');
  // No lane from either task was left open.
  assert.equal(driver.calls.filter((c) => c.op === 'endLane').length, 2);

  fs.rmSync(root, { recursive: true, force: true });
});

test('a REFUSED program_end surfaces its code and stops the run (never swallowed)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-endrefused-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now, script: { OO: { kind: 'noop-ready' } },
    // The door refuses the close for its own reason (the shape replay-v34 hit: a lane left open).
    endProgramRefuses: { code: 'lanes_open', status: 409, message: 'lanes still open' },
  });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });

  await assert.rejects(
    () => runTask({ task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps: CAPS, deps, arms: ['OO'], briefText: 'brief' }),
    (err) => {
      assert.equal(err.code, 'program_end_refused', 'the run failure is NAMED');
      assert.match(String(err.detail), /lanes_open/, 'the door\'s own code is in the detail');
      return true;
    },
  );
  // The record it wrote before the teardown still exists — a refused close never loses the measurement.
  assert.equal(readJson(path.join(runRoot, 'arms', task.taskId, 'OO', 'record.json')).status, 'ready');

  fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * a rerun replays ONLY the named arms — final records are kept
 * ------------------------------------------------------------------ */

test('rerunArms replays a no_head arm and KEEPS a ready arm; the dev path forwards --rerun', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-rerun-'));
  const source = makeSourceRepo(root);
  const runRoot = path.join(root, 'run');
  const clock = makeClock();
  const task = makeTask(source);
  const script = { OO: { kind: 'silent' }, OL: { kind: 'noop-ready' } };
  const driver = createFakeDriver({ git: gitDep, clock: clock.now, script });
  const deps = makeDeps({ driver, replay: makeReplay(source.dir), clock });
  const caps = { ...CAPS, idleNudgeMs: 100, pollMs: 50 };
  const call = (extra) => runTask({ task, runRoot, hiddenRoot: root, runConfig: RUN_CONFIG, seed: RUN_CONFIG.seed, caps, deps, arms: ['OO', 'OL'], briefText: 'brief', ...extra });

  const first = await call({});
  assert.deepEqual(first.map((r) => `${r.arm}:${r.status}`).sort(), ['OL:ready', 'OO:no_head']);
  const createdFirst = driver.calls.filter((c) => c.op === 'createLane').length;

  // (1) A plain rerun of the same run id: BOTH final records are kept as they are — no lane, no spend.
  const kept = await call({});
  assert.deepEqual(kept.map((r) => `${r.arm}:${r.status}`).sort(), ['OL:ready', 'OO:no_head']);
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, createdFirst, 'nothing was replayed');

  // (2) `--rerun OL`: only that arm is replayed; the no_head OO record is left exactly as it is.
  const onlyOl = await call({ rerunArms: ['OL'] });
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, createdFirst + 1, 'exactly one lane replayed');
  assert.deepEqual(onlyOl.map((r) => `${r.arm}:${r.status}`).sort(), ['OL:ready', 'OO:no_head']);

  // (3) `--rerun OO` — the replay-v34 rerun: OO replays, the READY OL record is kept untouched.
  const before = readJson(path.join(runRoot, 'arms', task.taskId, 'OL', 'record.json'));
  const onlyOo = await call({ rerunArms: ['OO'] });
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, createdFirst + 2, 'OO replayed');
  assert.equal(onlyOo.find((r) => r.arm === 'OO').status, 'no_head');
  assert.deepEqual(readJson(path.join(runRoot, 'arms', task.taskId, 'OL', 'record.json')), before, 'the ready record is byte-identical');

  // (4) The `<taskId>:<arm>` form names one task's arm.
  const scoped = await call({ rerunArms: [`${task.taskId}:OO`] });
  assert.equal(scoped.find((r) => r.arm === 'OO').status, 'no_head');
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, createdFirst + 3);

  fs.rmSync(root, { recursive: true, force: true });
});

/* fair-compare `--force-t4`: the runner seeds the DL lane ONCE, at LANE CREATION — right after
 * `createLane`, before the first draft is awaited — so the phantom predates every real review row. The
 * seed head is the lane's BASE commit; a DD-only run never seeds. Real seed path, temp DEV core.db. */

/** The DEV instance's core.db the seed opens: the REAL final-review schema (no v88 extras needed). */
function ft4CoreDb(root) {
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = path.join(root, 'dev-ledgers', 'core.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try { db.exec(LANE_FINAL_REVIEWS_DDL); } finally { db.close(); }
  return dbPath;
}

/** The ticket's final-review rows as the DEV db holds them (phantom and real alike), oldest first. */
function ft4Rows(dbPath, ticketId) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try { return db.prepare('SELECT id, head, round, state, verdict, reviewer_reason FROM lane_final_reviews WHERE ticket_id = ? ORDER BY requested_at').all(String(ticketId)).map((r) => ({ ...r })); } finally { db.close(); }
}

/** The LEAD's OWN review request: a REAL, unmarked row in the dev core.db (the one the old H1 seed raced). */
function ft4InsertRequested(dbPath, ticketId) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`INSERT INTO lane_final_reviews (id, ticket_id, round, head, merge_base, patch_id, lead_model,
      worker_ctm_session_id, worker_generation, reviewer_mode, reviewer_reason, reviewer_model, reviewer_route,
      state, verdict, confidence, findings_count, invalid_reason, escalated_trigger, requested_at, settled_at)
      VALUES (?, ?, 1, ?, ?, NULL, '', NULL, NULL, NULL, 'lead-requested', '', '', 'requested', NULL, NULL, 0, NULL, NULL, ?, NULL)`)
      .run(`frv_${ticketId}_1`, String(ticketId), 'c'.repeat(40), 'd'.repeat(40), '2026-11-29T00:00:00.000Z');
  } finally { db.close(); }
}

/** Run ONE task for `arms` on the REAL seed path, with the lead's `requested` review on disk from the
 *  runner's first glance at the lane (i.e. by H1 detection). `seen.rowsBeforeRequest` is the dev db's row
 *  count at that instant — 1 proves the phantom was written BEFORE the lead requested anything. */
async function runForceT4Lane(t, { arms, forceT4 }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-force-t4-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = makeSourceRepo(root);
  const clock = makeClock();
  const coreDbPath = ft4CoreDb(root);
  const seen = { ticketId: null, rowsBeforeRequest: null };
  const driver = createFakeDriver({
    git: gitDep, clock: clock.now, review: ['request_changes', 'approve'],
    script: { DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath: writePatchFile(root, 'fix.patch', ADD_FIX_TXT) }] },
    onCall: (entry) => {
      const args = entry.args || {};
      if (entry.op !== 'laneSnapshot' || seen.ticketId !== null) return;
      seen.ticketId = args.ticketId;
      seen.rowsBeforeRequest = ft4Rows(coreDbPath, args.ticketId).length;
      ft4InsertRequested(coreDbPath, args.ticketId); // the lead requested its review while the draft ran
    },
  });
  const deps = { ...makeDeps({ driver, replay: makeReplay(source.dir), clock }), coreDbPath };
  const records = await runTask({
    task: makeTask(source), runRoot: path.join(root, 'run'), hiddenRoot: root, runConfig: RUN_CONFIG,
    seed: RUN_CONFIG.seed, caps: CAPS, deps, arms, briefText: 'brief', ...(forceT4 ? { forceT4: true } : {}),
  });
  return { records, seen, coreDbPath, driver, source };
}

test('the DL lane seeds ONCE, at LANE CREATION, though a review is requested before H1; a DD-only run never seeds', async (t) => {
  const { records, seen, coreDbPath, driver, source } = await runForceT4Lane(t, { arms: ['DL'], forceT4: true });
  const dd = records.find((r) => r.arm === 'DD');
  const dl = records.find((r) => r.arm === 'DL');
  assert.ok(dd && dl, 'the DD first-draft row and the DL continuation row both exist');
  // THE TIMING: at the instant the runner first saw the lane, a REAL review was already requested…
  assert.equal(seen.rowsBeforeRequest, 1, 'the phantom predates the lead\'s own requested review');
  // …and the phantom is EXACTLY ONE, at the lane's BASE commit, carrying the exclusion marker.
  const rows = ft4Rows(coreDbPath, seen.ticketId);
  assert.equal(rows.length, 2, 'one phantom + the lead\'s own requested row');
  assert.deepEqual(rows.map((r) => r.state), ['done', 'requested']);
  const phantom = rows.filter((r) => r.reviewer_reason === FORCED_T4_MARKER);
  assert.equal(phantom.length, 1, 'exactly one seed row');
  assert.equal(phantom[0].head, source.base, 'stamped at the lane BASE commit');
  assert.equal(Number(phantom[0].round), 1);
  assert.equal(phantom[0].verdict, 'request_changes');
  assert.equal(driver.calls.filter((c) => c.op === 'createLane').length, 1, 'one lane -> one seed');
  // The seed result rides the DL record (carried from the lane-start call); the DD row carries none.
  assert.deepEqual(dl.forceT4, { seeded: true, reviewId: `fair-compare-forced-t4:${seen.ticketId}` });
  assert.equal(Object.hasOwn(dd, 'forceT4'), false, 'the DD first-draft row carries no seed result');

  // A DD-ONLY run never seeds — even with the flag — and a run without the flag seeds nothing either.
  const ddRun = await runForceT4Lane(t, { arms: ['DD'], forceT4: true });
  assert.equal(ddRun.records.length, 1, 'a DD-only request yields the DD row alone');
  assert.equal(Object.hasOwn(ddRun.records[0], 'forceT4'), false, 'no seed result on a DD-only run');
  assert.equal(ddRun.seen.rowsBeforeRequest, 0, 'the dev db was empty before the lead requested its review');
  const ddRows = ft4Rows(ddRun.coreDbPath, ddRun.seen.ticketId);
  assert.equal(ddRows.length, 1, 'only the lead\'s own requested row exists');
  assert.equal(ddRows.filter((r) => r.reviewer_reason === FORCED_T4_MARKER).length, 0, 'no phantom row was written');

  const offRun = await runForceT4Lane(t, { arms: ['DL'], forceT4: false });
  const offDl = offRun.records.find((r) => r.arm === 'DL');
  assert.ok(offDl, 'the DL row exists');
  assert.equal(Object.hasOwn(offDl, 'forceT4'), false, 'no forceT4 field on a normal run');
  assert.equal(ft4Rows(offRun.coreDbPath, offRun.seen.ticketId).filter((r) => r.reviewer_reason === FORCED_T4_MARKER).length, 0, 'no phantom row on a normal run');
});
