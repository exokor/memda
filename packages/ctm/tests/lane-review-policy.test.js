'use strict';

// @test-inputs: ../lib/lane-review/constants.js ../lib/lane-review/final-review-flag.js ../lib/program/lane-create-args.js ../lib/program/lane-create.js ../lib/program/lane-marker.js ../lib/lane-trial/enroll.js ../lib/storage/lane-trial-store.js ../lib/storage/program-store.js ../lib/env-flags.js

// The enforced-final-review POLICY — the two flags, the resolution rule and its one refusal, the marker
// field, and the create site that ties them together.
//
// Tier: unit. One in-memory better-sqlite3 handle per case; the lane's workspace is a real throwaway git
// repo (lane creation classifies its workspace), but nothing launches: the marker writer and the worktree
// creator are injected spies, exactly as tests/program-lane-create.test.js drives them.
//
// A non-enrolled ECONOMY lane resolves to 'final' (flag on) and its result says so.
// With CTM_FINAL_REVIEW_POLICY=0 the same lane resolves to 'none'.
// An enrolled ARM-B lane resolves to 'checkpoint' (the trial's own door, unchanged).
// review_policy:'none' on an economy lane with no override_reason is refused `invalid_request`.
//
// The END-TO-END marker cases drive createLane with the REAL
// `writeLaneMarker` (no spy): the lane's worktree is a throwaway directory carrying a `.git`, and the
// marker file is read back with `readLaneMarker` — so `lib/program/lane-workspace.js` forwarding
// `reviewPolicy` into its marker request is exercised, not assumed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const gitUtils = require('../git-utils');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const { createProgramStore } = require('../lib/storage/program-store');
const { createLaneTrialStore } = require('../lib/storage/lane-trial-store');
const laneCreate = require('../lib/program/lane-create');
const { writeLaneMarker, readLaneMarker, MARKER_FILENAME } = require('../lib/program/lane-marker');
const { parseReviewPolicy, resolveReviewPolicy } = require('../lib/program/lane-create-args');
const { REVIEW_POLICIES } = require('../lib/lane-review/constants');
const { finalReviewPolicyEnabled, warmReviewerEnabled } = require('../lib/lane-review/final-review-flag');
const { ProgramError } = require('../lib/program/staffing');

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } }
});

function memoryDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

const AT = '2026-11-27T00:00:00.000Z';
const EM = 'sess-em';
// A writing lane that declares NO scope is refused `scope_paths_required`, so the
// shared fixture below declares a real, tracked, repo-relative, NON-protected file — the shape a lane
// brief's `scope_paths` carries. Resolved off the layout table, so it differs between this checkout
// and the OSS export.
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;
// The transform allowlist, and the tree's own bin directory name — the export renames
// `bin/` to `tools/`, so the tool path is never spelled here.
const { transformToolNames } = require('../lib/lane-review/transform-tools');
const { binDirName } = require('@memda/shared/repo-root.js');
const BIN_DIR = binDirName(__dirname);
const LANE_SCOPE = [`${CTM_DIR}/lib/program/report.js`];
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const ARM_B_MODEL = 'deepseek-v4p1-flash';
const REVIEWER_RULING = `Run the two-arm trial; ${REVIEWER_MODEL} reviews every checkpoint through ${REVIEWER_ROUTE}.`;

const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-final-review-repo-'));
TEMP_DIRS.push(REPO);
test.before(async () => {
  const gitEnv = sanitizedGitEnv();
  const runGit = (args) => gitUtils.git(REPO, args, undefined, { env: gitEnv });
  await runGit(['init', '-q', '--initial-branch=main']);
  fs.writeFileSync(path.join(REPO, 'README.md'), '# base\n');
  await runGit(['add', '.']);
  await runGit(['-c', 'user.email=ctm@test', '-c', 'user.name=CTM Test', 'commit', '-q', '-m', 'init']);
});

// ---------------------------------------------------------------------------------------------------
// The pure rule and the two flags
// ---------------------------------------------------------------------------------------------------

test('an economy lane is final while the flag is on, none while it is off', () => {
  assert.equal(resolveReviewPolicy({ tier: 'economy', flagOn: true }), 'final');
  assert.equal(resolveReviewPolicy({ tier: 'economy', flagOn: false }), 'none');
  // A non-economy, non-enrolled lane is never gated, flag or no flag.
  assert.equal(resolveReviewPolicy({ tier: 'default', flagOn: true }), 'none');
  assert.equal(resolveReviewPolicy({ tier: '', flagOn: true }), 'none');
  // A caller-named policy wins.
  assert.equal(resolveReviewPolicy({ requested: 'final', tier: 'default', flagOn: false }), 'final');
  assert.equal(resolveReviewPolicy({ requested: 'checkpoint', tier: 'default' }), 'checkpoint');
  // 'none' on an economy lane needs a reason; with one it is allowed.
  assert.equal(resolveReviewPolicy({ requested: 'none', tier: 'economy', flagOn: true, overrideReason: 'trivial doc-only lane' }), 'none');
});

test('an enrolled arm B lane is checkpoint, whatever the flag says', () => {
  assert.equal(resolveReviewPolicy({ enrolledArm: 'B', tier: 'economy', flagOn: true }), 'checkpoint');
  assert.equal(resolveReviewPolicy({ enrolledArm: 'B', tier: 'economy', flagOn: false }), 'checkpoint');
  // An arm A lane is an ordinary lane: its tier decides.
  assert.equal(resolveReviewPolicy({ enrolledArm: 'A', tier: 'default', flagOn: true }), 'none');
});

test('`review_policy:none` on an economy lane with no override_reason is refused invalid_request', () => {
  for (const overrideReason of ['', '   ', undefined]) {
    let caught = null;
    try {
      resolveReviewPolicy({ requested: 'none', tier: 'economy', flagOn: true, overrideReason });
    } catch (err) { caught = err; }
    assert.ok(caught instanceof ProgramError, 'a refusal is thrown');
    assert.equal(caught.code, 'invalid_request');
    assert.equal(caught.field, 'review_policy');
    assert.match(String(caught.message), /override_reason/);
  }
  // The refusal fires even on an arm-B lane the caller is trying to un-gate (checked before the arm rule).
  assert.throws(
    () => resolveReviewPolicy({ requested: 'none', enrolledArm: 'B', tier: 'economy', overrideReason: '' }),
    (err) => err instanceof ProgramError && err.code === 'invalid_request',
  );
});

test('parseReviewPolicy accepts the closed set, refuses anything else, and treats absent as empty', () => {
  assert.deepEqual(REVIEW_POLICIES, ['none', 'checkpoint', 'final', 'final2']);
  assert.equal(parseReviewPolicy({}), '');
  assert.equal(parseReviewPolicy({ review_policy: undefined }), '');
  assert.equal(parseReviewPolicy({ review_policy: null }), '');
  assert.equal(parseReviewPolicy({ review_policy: 'final' }), 'final');
  assert.equal(parseReviewPolicy({ reviewPolicy: 'checkpoint' }), 'checkpoint');
  assert.equal(parseReviewPolicy({ review_policy: '  final  ' }), 'final');
  for (const bad of ['', 'nope', 'FINAL', 7]) {
    assert.throws(
      () => parseReviewPolicy({ review_policy: bad }),
      (err) => err instanceof ProgramError && err.code === 'invalid_request' && err.field === 'review_policy',
    );
  }
});

test('the two flags default ON and an explicit falsy token turns them off (their own env, never process.env)', () => {
  assert.equal(finalReviewPolicyEnabled({}), true);
  assert.equal(finalReviewPolicyEnabled({ CTM_FINAL_REVIEW_POLICY: '0' }), false);
  assert.equal(finalReviewPolicyEnabled({ CTM_FINAL_REVIEW_POLICY: 'false' }), false);
  assert.equal(finalReviewPolicyEnabled({ CTM_FINAL_REVIEW_POLICY: '1' }), true);
  assert.equal(warmReviewerEnabled({}), true);
  assert.equal(warmReviewerEnabled({ CTM_FINAL_REVIEW_WARM: 'off' }), false);
});

// ---------------------------------------------------------------------------------------------------
// The marker writer's reviewPolicy contract (the marker half)
// ---------------------------------------------------------------------------------------------------

test('the marker writer carries reviewPolicy only when it is one of REVIEW_POLICIES', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-final-review-marker-'));
  TEMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, '.git'));

  const plain = await writeLaneMarker({ worktreePath: dir, programId: 'prg_1', ticketId: 'lane_1', branch: 'lane-1' });
  const plainMarker = JSON.parse(fs.readFileSync(plain.path, 'utf8'));
  assert.equal(plainMarker.version, 1);
  assert.equal('reviewPolicy' in plainMarker, false, 'no policy named ⇒ the marker is byte-for-byte today\'s');

  const gated = await writeLaneMarker({ worktreePath: dir, programId: 'prg_1', ticketId: 'lane_1', branch: 'lane-1', reviewPolicy: 'final' });
  const gatedMarker = JSON.parse(fs.readFileSync(gated.path, 'utf8'));
  assert.equal(gatedMarker.version, 1);
  assert.equal(gatedMarker.reviewPolicy, 'final');

  // The trial identity and the review policy ride together for an arm-B lane.
  const armB = await writeLaneMarker({ worktreePath: dir, programId: 'prg_1', ticketId: 'lane_1', branch: 'lane-1', trialId: 'trl_1', trialArm: 'B', reviewPolicy: 'checkpoint' });
  const armBMarker = JSON.parse(fs.readFileSync(armB.path, 'utf8'));
  assert.equal(armBMarker.trialArm, 'B');
  assert.equal(armBMarker.reviewPolicy, 'checkpoint');

  // A value outside the closed set is dropped, never written.
  const bogus = await writeLaneMarker({ worktreePath: dir, programId: 'prg_1', ticketId: 'lane_1', branch: 'lane-1', reviewPolicy: 'gated' });
  assert.equal('reviewPolicy' in JSON.parse(fs.readFileSync(bogus.path, 'utf8')), false);
});

// ---------------------------------------------------------------------------------------------------
// The create site: the resolved policy reaches the result object (end to end)
// ---------------------------------------------------------------------------------------------------

function defaultStaffing() {
  return {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: REVIEWER_MODEL, effort: 'high' } },
    placement: { prefer_not: [] },
    set_by: [],
  };
}

function machine() {
  return {
    id: '',
    healthy: true,
    harnesses: { 'claude-code': { installed: true, authed: true } },
    repos: [REPO],
    sample: { load1: 1, cores: 10, memUsedBytes: 4 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 2 } },
  };
}

function programWorld() {
  const db = memoryDb();
  const programStore = createProgramStore({ getCoreDb: () => db });
  const laneTrialStore = createLaneTrialStore({ getCoreDb: () => db });
  const mutate = (op, args) => programStore.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  let setting = defaultStaffing();
  const rulingId = mutate('programRulingAdd', { scope: programId, textVerbatim: REVIEWER_RULING, saidAt: AT }).id;
  return {
    db, programStore, laneTrialStore, mutate, programId, rulingId,
    getSetting: (key, def) => (key === 'staffing_defaults' ? setting : def),
    setSetting: (key, value) => { if (key === 'staffing_defaults') setting = value; },
  };
}

/** A live trial whose next enrollment is arm B (one prior arm A is seeded). */
function openTrial(w) {
  const trial = w.laneTrialStore.mutate('trialInsert', {
    id: 'trl_1', programId: w.programId, title: 'Trial: opus reviews',
    armBModel: ARM_B_MODEL, reviewerModel: REVIEWER_MODEL, reviewerRoute: REVIEWER_ROUTE,
    basisRulingId: w.rulingId, allocation: 'alternate', targetPerArm: 20, state: 'active',
    pauseJson: null, createdAt: AT, updatedAt: AT,
  });
  w.laneTrialStore.mutate('enrollmentInsert', { ticketId: 'lane_prev', trialId: trial.id, arm: 'A', seq: 1, leadModel: REVIEWER_MODEL, enrolledAt: AT });
  return trial;
}

function launchSpies() {
  const calls = { create: [], markers: [], leadRoutes: [] };
  return {
    calls,
    createSession: async (msg) => { calls.create.push(msg); return { id: msg.id }; },
    submitPrompt: async () => ({ ok: true }),
    recordBriefSubmission: async () => ({ message_id: 'm1' }),
  };
}

function argsFor(programId, overrides = {}) {
  return {
    program_id: programId,
    caller_session_id: EM,
    slug: 'lane-alpha',
    lane_class: 'implementation',
    why_session: 'multi_wp',
    scope_md: 'Land the alpha piece.',
    source_md: 'source bytes',
    repo_root: REPO,
    scope_paths: LANE_SCOPE,
    ...overrides,
  };
}

function depsFor(w, spies, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    laneTrialMutate: (op, args) => w.laneTrialStore.mutate(op, args),
    staffingDeps: { getSetting: w.getSetting, listModelOptions: async () => ([{ model: REVIEWER_MODEL, health: 'healthy' }]) },
    machines: [machine()],
    launchDeps: {
      createSession: spies.createSession,
      submitPrompt: spies.submitPrompt,
      recordBriefSubmission: spies.recordBriefSubmission,
      writeLeadRoute: async (args) => { spies.calls.leadRoutes.push(args); return { ok: true }; },
    },
    now: () => new Date(AT),
    delegateDefault: () => ({ model: ARM_B_MODEL, route: REVIEWER_ROUTE }),
    routeHealth: () => true,
    createWorktree: async () => ({ path: path.join(REPO, '.claude', 'worktrees', 'lane-alpha') }),
    writeLaneMarker: async (args) => {
      spies.calls.markers.push(args);
      return { path: path.join(args.worktreePath, '.git', MARKER_FILENAME), marker: {} };
    },
    ...overrides,
  };
}

/** Run `fn` with CTM_FINAL_REVIEW_POLICY set to `value`, restoring the environment afterwards. */
async function withPolicyFlag(value, fn) {
  return withEnvFlag('CTM_FINAL_REVIEW_POLICY', value, fn);
}

/** Run `fn` with CTM_REVIEW_BY_WORK_TYPE set to `value`, restoring the environment afterwards. */
async function withWorkTypeFlag(value, fn) {
  return withEnvFlag('CTM_REVIEW_BY_WORK_TYPE', value, fn);
}

async function withEnvFlag(name, value, fn) {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

test('a non-enrolled economy lane resolves to `final` (create result)', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const result = await laneCreate.createLane(argsFor(w.programId, { model_tier: 'economy', work_type: 'bugfix' }), depsFor(w, spies));
  assert.equal(result.review_policy, 'final');
  assert.equal(result.model_choice.tier, 'economy');
  // The level the economy lane declared rides the create result too.
  assert.equal(result.work_type, 'bugfix');
  assert.equal(result.review_level, 'L1');
  assert.equal(result.review_level_scenario, 'S8');
});

test('with CTM_FINAL_REVIEW_POLICY=0 the same lane resolves to `none`', async () => {
  const w = programWorld();
  const spies = launchSpies();
  // The level's own policy (L1 ⇒ 'final') is independent of the flag, so this case — the flag
  // governing the ECONOMY default — is the lane with NO level: the work-type rule is switched off, which
  // is also the byte-identical behaviour (no work_type is demanded and nothing is gated).
  const result = await withWorkTypeFlag('0', () => withPolicyFlag('0', () => laneCreate.createLane(
    argsFor(w.programId, { model_tier: 'economy' }), depsFor(w, spies),
  )));
  assert.equal(result.review_policy, 'none');
  assert.equal(result.model_choice.tier, 'economy', 'the tier itself is unchanged — only the policy follows the flag');
  assert.equal('review_level' in result, false, 'no level was decided, so no level field is added');
});

test('with CTM_REVIEW_BY_WORK_TYPE=0 an economy lane needs no work_type and is not gated', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const result = await withWorkTypeFlag('0', () => laneCreate.createLane(
    argsFor(w.programId, { model_tier: 'economy' }), depsFor(w, spies),
  ));
  assert.equal(result.review_policy, 'final', 'the economy default before the change, byte-for-byte');
  assert.equal(result.model_choice.tier, 'economy');
  assert.equal('work_type' in result, false);
  assert.equal('reviewLevel' in spies.calls.markers[0], false, 'the marker gains no level key at all');
});

test('an enrolled arm-B lane resolves to `checkpoint`', async () => {
  const w = programWorld();
  openTrial(w);
  const spies = launchSpies();
  const result = await laneCreate.createLane(argsFor(w.programId), depsFor(w, spies));
  assert.equal(result.model_choice.tier, 'economy', 'arm B runs the economy tier');
  assert.equal(result.review_policy, 'checkpoint');
});

test('review_policy:`none` on an economy lane with no override_reason is refused invalid_request', async () => {
  const w = programWorld();
  const spies = launchSpies();
  await assert.rejects(
    () => laneCreate.createLane(
      argsFor(w.programId, { model_tier: 'economy', work_type: 'bugfix', review_policy: 'none' }),
      depsFor(w, spies),
    ),
    (err) => err instanceof ProgramError && err.code === 'invalid_request' && err.field === 'review_policy',
  );
  // Refused BEFORE any write: no lane row, no worktree, no marker.
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
  assert.equal(spies.calls.markers.length, 0);
  assert.equal(spies.calls.create.length, 0);
});

test('a non-economy, non-enrolled lane resolves to `none` (today\'s behaviour)', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const result = await laneCreate.createLane(argsFor(w.programId), depsFor(w, spies));
  assert.equal(result.review_policy, 'none');
  assert.equal(result.model_choice.tier, 'default');
  // A `none` lane's create hands NO policy on: the resolved value is `'none'`, so nothing is forwarded
  // (the marker request below is what lib/program/lane-workspace.js built — see this file's header).
  assert.equal('reviewPolicy' in spies.calls.markers[0], false);
});

test('a caller-named review_policy wins where the rule allows it', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const result = await laneCreate.createLane(
    argsFor(w.programId, { review_policy: 'final' }),
    depsFor(w, spies),
  );
  assert.equal(result.review_policy, 'final', 'a default-tier lane may still be gated on request');
});

// ---------------------------------------------------------------------------------------------------
// End to end: the REAL marker file (the marker half; no key for a plain lane)
// ---------------------------------------------------------------------------------------------------

/** Create a lane whose worktree is a real directory, using the REAL `writeLaneMarker`; read it back. */
async function createLaneWithRealMarker(w, argsOverrides = {}) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-final-review-wt-'));
  TEMP_DIRS.push(worktree);
  fs.mkdirSync(path.join(worktree, '.git'));
  const spies = launchSpies();
  const deps = depsFor(w, spies, { createWorktree: async () => ({ path: worktree }) });
  delete deps.writeLaneMarker; // fall back to lib/program/lane-marker.js#writeLaneMarker
  const result = await laneCreate.createLane(argsFor(w.programId, argsOverrides), deps);
  return { result, worktree, marker: await readLaneMarker(worktree) };
}

test('(end to end): an economy, non-enrolled lane\'s REAL marker carries reviewPolicy:\'final\'', async () => {
  const w = programWorld();
  const { result, marker } = await createLaneWithRealMarker(w, { model_tier: 'economy', work_type: 'bugfix' });
  assert.equal(marker.version, 1);
  assert.equal(marker.reviewPolicy, 'final');
  assert.equal(marker.ticketId, result.ticket_id);
  assert.equal('trialArm' in marker, false, 'no trial ⇒ no trial identity on the marker');
  assert.equal(result.review_policy, 'final');
  // The level's keys ride the REAL marker file.
  assert.equal(marker.workType, 'bugfix');
  assert.equal(marker.reviewLevel, 'L1');
  assert.deepEqual(marker.allowedWrites, LANE_SCOPE);
});

test('(end to end): an arm-B enrolled lane\'s REAL marker carries reviewPolicy:\'checkpoint\' and trialArm:\'B\'', async () => {
  const w = programWorld();
  openTrial(w);
  const { result, marker } = await createLaneWithRealMarker(w);
  assert.equal(result.model_choice.tier, 'economy', 'arm B runs the economy tier');
  assert.equal(marker.trialArm, 'B');
  assert.equal(marker.trialId, 'trl_1');
  assert.equal(marker.reviewPolicy, 'checkpoint');
  assert.equal(result.review_policy, 'checkpoint');
});

test('a non-economy, non-enrolled lane\'s REAL marker has no reviewPolicy key at all', async () => {
  const w = programWorld();
  const { marker } = await createLaneWithRealMarker(w);
  assert.equal(marker.version, 1);
  assert.equal('reviewPolicy' in marker, false, 'a `none` lane keeps today\'s marker byte-for-byte');
  assert.equal('trialArm' in marker, false);
});


// ---------------------------------------------------------------------------------------------------
// The enforced-final-review policy cases
// ---------------------------------------------------------------------------------------------------

/** The refusal the case must raise: `invalid_request` naming `field`. */
function refusalFor(field) {
  return (err) => err instanceof ProgramError && err.code === 'invalid_request' && err.field === field;
}

test('an economy lane with no work_type is refused invalid_request, field work_type', async () => {
  const w = programWorld();
  const spies = launchSpies();
  await assert.rejects(
    () => laneCreate.createLane(argsFor(w.programId, { model_tier: 'economy' }), depsFor(w, spies)),
    refusalFor('work_type'),
  );
  // The refusal lists the closed set, and it lands BEFORE any write.
  await assert.rejects(
    () => laneCreate.createLane(argsFor(w.programId, { model_tier: 'economy' }), depsFor(w, spies)),
    (err) => /facts, design_doc, docs, ops, transform, burndown, test_fix, bugfix, feature, tooling, owner_text/.test(err.message),
  );
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
  assert.equal(spies.calls.markers.length, 0);
  assert.equal(spies.calls.create.length, 0);
});

test('work_shape alone decides the work type (lint-burndown ⇒ burndown/L1/\'final\')', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const result = await laneCreate.createLane(
    argsFor(w.programId, { model_tier: 'economy', work_shape: 'lint-burndown' }), depsFor(w, spies),
  );
  assert.equal(result.work_type, 'burndown');
  assert.equal(result.review_level, 'L1');
  assert.equal(result.review_level_scenario, 'S6');
  assert.equal(result.review_policy, 'final');
  assert.equal(spies.calls.markers[0].reviewLevel, 'L1');
  assert.equal(spies.calls.markers[0].reviewPolicy, 'final');
});

test('a writing type with an empty scope is refused invalid_request, field scope_paths', async () => {
  const w = programWorld();
  const spies = launchSpies();
  await assert.rejects(
    () => laneCreate.createLane(
      argsFor(w.programId, { model_tier: 'economy', work_type: 'feature', scope_paths: [] }), depsFor(w, spies),
    ),
    refusalFor('scope_paths'),
  );
  assert.equal(spies.calls.create.length, 0);
});

test('transform without a transform_cmd is refused invalid_request, field transform_cmd', async () => {
  const w = programWorld();
  const spies = launchSpies();
  await assert.rejects(
    () => laneCreate.createLane(
      argsFor(w.programId, { model_tier: 'economy', work_type: 'transform' }), depsFor(w, spies),
    ),
    refusalFor('transform_cmd'),
  );
  // With the command the lane is created at transform's own level (S5, L0) and the command rides the marker.
  const created = await laneCreate.createLane(
    argsFor(w.programId, { model_tier: 'economy', work_type: 'transform', transform_cmd: 'node tools/split-file.js x.js' }),
    depsFor(w, launchSpies()),
  );
  assert.equal(created.review_level, 'L0');
  assert.equal(created.review_policy, 'none');
});

test('a transform_cmd that is not a runnable transform is refused invalid_request, field transform_cmd', async () => {
  // The land gate RE-RUNS the declared command verbatim at the merge-base, so a marker
  // naming an unlisted tool, a shell operator or an escaping path must be refused at CREATE — never
  // discovered at landing, where the lane would be raised and reviewed for a reason it could not fix.
  const w = programWorld();
  const tool = `${BIN_DIR}/split-file.js`;
  const refused = [
    ['node bin/not-a-transform.js x', 'tool is not on the transform allowlist'],
    [`node ${tool}.bak x`, 'tool is not on the transform allowlist'],
    [`node ${tool} plan big.js; rm -rf .`, 'shell metacharacter not allowed: ;'],
    [`node ${tool} plan big.js | tee out`, 'shell metacharacter not allowed: |'],
    [`node ${tool} plan $(rm -rf .)`, 'shell metacharacter not allowed: $'],
    [`node ${tool} plan \`whoami\``, 'shell metacharacter not allowed: `'],
    [`node ${tool} plan big.js > out.json`, 'shell metacharacter not allowed: >'],
    [`node ${tool} plan /etc/passwd`, 'absolute path not allowed: /etc/passwd'],
    [`node ${tool} plan ../../etc/passwd`, "'..' path segment not allowed: ../../etc/passwd"],
    ['rm -rf /', "only 'node <tool> …args' or 'git mv <a> <b>' steps are allowed"],
  ];
  for (const [cmd, reason] of refused) {
    const spies = launchSpies();
    await assert.rejects(
      () => laneCreate.createLane(
        argsFor(w.programId, { model_tier: 'economy', work_type: 'transform', transform_cmd: cmd }),
        depsFor(w, spies),
      ),
      (err) => {
        assert.ok(err instanceof ProgramError, `${cmd}: a ProgramError`);
        assert.equal(err.code, 'invalid_request', `${cmd}: code`);
        assert.equal(err.field, 'transform_cmd', `${cmd}: field`);
        assert.ok(err.message.includes(reason), `${cmd}: the message names the reason (${err.message})`);
        // The refusal lists the admitted tools, so the author can fix it without reading the source.
        for (const name of transformToolNames()) {
          assert.ok(err.message.includes(name), `${cmd}: the message lists ${name}`);
        }
        return true;
      },
    );
    assert.equal(spies.calls.create.length, 0, `${cmd}: nothing was launched`);
    assert.equal(spies.calls.markers.length, 0, `${cmd}: no marker was written`);
  }
  // A REFUSAL IS A REFUSAL: no lane row was created by any of the ten.
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0);
});

test('facts with no scope is ALLOWED, at L0, with policy \'none\' (S1 writes nothing protected)', async () => {
  const w = programWorld();
  const spies = launchSpies();
  // `work_shape:'verify'` is the declared exemption from the `scope_paths_required` rule (a facts lane
  // writes no tracked path) — the change does not touch that rule, so this is the one shape a scope-less economy
  // lane may take. The level rule then finds the declared work_type 'facts' (S1) and demands nothing.
  const result = await laneCreate.createLane(
    argsFor(w.programId, { model_tier: 'economy', work_type: 'facts', work_shape: 'verify', scope_paths: [] }),
    depsFor(w, spies),
  );
  assert.equal(result.model_choice.tier, 'economy');
  assert.equal(result.work_type, 'facts');
  assert.equal(result.review_level, 'L0');
  assert.equal(result.review_policy, 'none');
  assert.deepEqual(spies.calls.markers[0].allowedWrites, ['.briefs/**']);
});

test('an economy request on a PROTECTED scope (lib/landing) ends Opus-led at reviewLevel L3', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const landing = `${CTM_DIR}/lib/landing/never-block-settle.js`;
  const result = await laneCreate.createLane(
    argsFor(w.programId, { model_tier: 'economy', work_type: 'feature', scope_paths: [landing] }),
    depsFor(w, spies),
  );
  // The economy request is NOT refused: the L3 verdict moved the lead to the EXISTING tier default.
  assert.equal(result.model_choice.tier, 'default');
  assert.equal(result.model_choice.model, REVIEWER_MODEL, 'the tier default (Opus) lead, not the deepseek delegate');
  assert.equal(result.review_level, 'L3');
  assert.equal(result.review_level_scenario, 'S9+S12');
  assert.equal(result.review_policy, 'none', 'an L3 lane is Opus-led, not final-review gated');
  assert.equal(spies.calls.markers[0].reviewLevel, 'L3');
  assert.deepEqual(spies.calls.markers[0].allowedWrites, [landing]);
  assert.match(spies.calls.markers[0].workType, /^feature$/);
});

test('a staffing-default delegate lead on a protected scope is CREATED on the native lead at L3', async () => {
  // The staffing-default shape: the program's TL staffing row IS the delegate model, so every lane records
  // `tier:'default'` with that model. The change covers it through the LEAD MODEL comparison — and
  // requires the L3 lead to be a NATIVE lead AT CREATION ("whatever the program staffing default says"),
  // so the delegate lead is replaced by the catalog's top-ranked native option, with its own reason.
  const w = programWorld();
  w.setSetting('staffing_defaults', { ...defaultStaffing(), tl: { 'claude-code': { model: ARM_B_MODEL, effort: null } } });
  const spies = launchSpies();
  const landing = `${CTM_DIR}/lib/landing/never-block-settle.js`;
  const result = await laneCreate.createLane(
    argsFor(w.programId, { work_type: 'bugfix', scope_paths: [landing] }), depsFor(w, spies),
  );
  assert.equal(result.model_choice.model, REVIEWER_MODEL, 'the native lead, not the staffing-default delegate');
  assert.equal(result.model_choice.route, null, 'a native lead never carries a route');
  assert.equal(result.model_choice.source, 'review_level');
  assert.equal(result.model_choice.reason, 'review_level_l3_native_lead');
  assert.equal(result.review_level, 'L3');
  assert.equal(result.review_policy, 'none');
  assert.equal(spies.calls.markers[0].reviewLevel, 'L3');
});

test('with NO native lead in the catalog the L3 lane falls back to L2 (\'no_opus_lead\')', async () => {
  const w = programWorld();
  w.setSetting('staffing_defaults', { ...defaultStaffing(), tl: { 'claude-code': { model: ARM_B_MODEL, effort: null } } });
  const spies = launchSpies();
  const landing = `${CTM_DIR}/lib/landing/never-block-settle.js`;
  // The catalog serves ONE healthy option and it is the delegate — no native lead exists to place.
  const result = await laneCreate.createLane(
    argsFor(w.programId, { work_type: 'bugfix', scope_paths: [landing] }),
    depsFor(w, spies, {
      staffingDeps: { getSetting: w.getSetting, listModelOptions: async () => ([{ model: ARM_B_MODEL, health: 'healthy' }]) },
    }),
  );
  assert.equal(result.model_choice.model, ARM_B_MODEL);
  assert.equal(result.review_level, 'L2');
  assert.equal(result.review_policy, 'final2');
  assert.equal(spies.calls.markers[0].reviewLevel, 'L2');
  assert.equal(spies.calls.markers[0].reviewLevelFallback, 'no_opus_lead');
});

test('tooling: a -lint.js scope raises a writing type to L2 with policy \'final2\'', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const result = await laneCreate.createLane(
    argsFor(w.programId, { model_tier: 'economy', work_type: 'feature', scope_paths: ['tools/file-size-lint.js'] }),
    depsFor(w, spies),
  );
  assert.equal(result.review_level, 'L2');
  assert.equal(result.review_policy, 'final2');
  assert.equal(spies.calls.markers[0].reviewPolicy, 'final2');
  // work_type 'tooling' is L2 on its own, at S10.
  const declared = await laneCreate.createLane(
    argsFor(w.programId, { slug: 'lane-tool', model_tier: 'economy', work_type: 'tooling' }), depsFor(w, launchSpies()),
  );
  assert.deepEqual([declared.review_level, declared.review_level_scenario, declared.review_policy], ['L2', 'S10', 'final2']);
});

test('an unplaceable Opus lead falls back to L2 with reviewLevelFallback \'no_opus_lead\'', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const landing = `${CTM_DIR}/lib/landing/never-block-settle.js`;
  const result = await laneCreate.createLane(
    argsFor(w.programId, { model_tier: 'economy', work_type: 'feature', scope_paths: [landing] }),
    depsFor(w, spies, { opusLeadPlaceable: () => false }),
  );
  assert.equal(result.review_level, 'L2');
  assert.equal(result.review_policy, 'final2');
  assert.equal(spies.calls.markers[0].reviewLevel, 'L2');
  assert.equal(spies.calls.markers[0].reviewLevelFallback, 'no_opus_lead');
});

test('an explicit review_policy BELOW the level needs override_reason; with it, the lane is created', async () => {
  const w = programWorld();
  const spies = launchSpies();
  await assert.rejects(
    () => laneCreate.createLane(
      argsFor(w.programId, { model_tier: 'economy', work_type: 'bugfix', review_policy: 'none' }), depsFor(w, spies),
    ),
    refusalFor('review_policy'),
  );
  const allowed = await laneCreate.createLane(
    argsFor(w.programId, {
      model_tier: 'economy', work_type: 'bugfix', review_policy: 'none', override_reason: 'the fix is a one-line revert',
    }),
    depsFor(w, launchSpies()),
  );
  assert.equal(allowed.review_policy, 'none');
  assert.equal(allowed.review_level, 'L1', 'the LEVEL is unchanged — only the policy was lowered, with a reason');
});

test('an OPUS-led (default tier) lane with no work_type is not refused and gains no level', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const result = await laneCreate.createLane(argsFor(w.programId), depsFor(w, spies));
  assert.equal(result.model_choice.model, REVIEWER_MODEL);
  assert.equal('work_type' in result, false);
  assert.equal('review_level' in result, false);
  assert.equal('reviewLevel' in spies.calls.markers[0], false);
});

test('the marker writer drops a level unless workType + reviewLevel + allowedWrites are all real', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-review-level-marker-'));
  TEMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, '.git'));
  const base = { worktreePath: dir, programId: 'prg_1', ticketId: 'lane_1', branch: 'lane-1' };
  const full = await writeLaneMarker({
    ...base, workType: 'bugfix', reviewLevel: 'L1', allowedWrites: ['x.js'], transformCmd: 'node x.js',
    reviewLevelFallback: 'no_opus_lead',
  });
  const marker = JSON.parse(fs.readFileSync(full.path, 'utf8'));
  assert.equal(marker.workType, 'bugfix');
  assert.equal(marker.reviewLevel, 'L1');
  assert.deepEqual(marker.allowedWrites, ['x.js']);
  assert.equal(marker.transformCmd, 'node x.js');
  assert.equal(marker.reviewLevelFallback, 'no_opus_lead');
  // A level outside the closed set, or without its work type/scope, writes nothing.
  for (const bad of [
    { workType: 'bugfix', reviewLevel: 'L9', allowedWrites: ['x.js'] },
    { workType: '', reviewLevel: 'L1', allowedWrites: ['x.js'] },
    { workType: 'bugfix', reviewLevel: 'L1' },
  ]) {
    const written = await writeLaneMarker({ ...base, ...bad });
    const parsed = JSON.parse(fs.readFileSync(written.path, 'utf8'));
    assert.equal('reviewLevel' in parsed, false, JSON.stringify(bad));
  }
});
