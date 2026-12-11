'use strict';

// @test-inputs: ../lib/lane-trial/store.js ../lib/storage/lane-trial-store.js ../lib/lane-trial/enroll.js ../lib/lane-trial/trial-route.js ../lib/migrations/v85-lane-trials.js ../lib/program/lane-model.js ../lib/program/lane-create.js ../lib/program/lane-workspace.js ../lib/program/lane-marker.js ../lib/api/programs/ ../lib/program/escalation.js ../lib/program/program-ops.js ../lib/program/store-read.js ../lib/lane-trial/escalation-inputs.js ../lib/landing/fix-request.js ../lib/landing/rewake-watch.js ../lib/landing/git.js

// The lane-trial READER + its OWNER WRITER, the ENROLLMENT rule, the CONTROL DOOR and the
// lane-create ENROLMENT — unit-tested over an in-memory better-sqlite3 handle with a seeded `rand` and
// every other dependency injected. No port, no process, no clock.
//
// The WRITE half is exercised through lib/storage/lane-trial-store.js (`createLaneTrialStore`), the same
// module the DB-owner worker runs: every seam is handed a `laneTrialMutate` built from it, so these tests
// prove the serving side never writes the three tables itself.
//
// `allocateArm` — `alternate` yields A,B,A,B…; `efron` with a seeded `rand` never lets |A − B|
// exceed 3 over 1 000 draws and stays balanced within ±40 of 500.
// `enrollLane` — one case per skip reason, IN ORDER, plus the byte-identical no-trial case and the
// enrolment case (arm's `model_choice`, `source:'trial'`, `trial:{id,arm,seq}`).
// `runTrialAction` (lib/lane-trial/trial-route.js) refuses `not_em`, `ruling_not_active`,
// `ruling_does_not_name_reviewer`, `trial_exists`, an unverified `owner_said` and a non-paused resume;
// the HTTP glue is driven through the exported handler.
// A created arm-B lane carries the economy tier, the trial's arm-B model, `source:'trial'`,
// `trial.arm:'B'`, an enrollment row, a marker with `trialArm:'B'` and the "Trial arm B" brief section;
// an arm-A lane is `tier:'default'` with no section; a stated-`model` lane is not enrolled.
//
// (live in THIS file rather than a separate route test file.)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const gitUtils = require('../git-utils');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const { createProgramStore } = require('../lib/storage/program-store');
const { createLaneTrialStore } = require('../lib/storage/lane-trial-store');
const programsApi = require('../lib/api/programs');
const laneCreate = require('../lib/program/lane-create');
const { writeLaneMarker, MARKER_FILENAME } = require('../lib/program/lane-marker');
const { runTrialAction, trialRefusalStatus } = require('../lib/lane-trial/trial-route');

const store = require('../lib/lane-trial/store');
const { allocateArm, enrollLane, laneTrialChoice, settleEnrollment } = require('../lib/lane-trial/enroll');

// The escalation half — the report-boundary hook, its two lane-trial inputs, and the
// fix-request reader the terminal-red set is built from. (The suite lives HERE, not its own file: the
// tests tier sits at its `test-file-count` ceiling, so a change adds tests to a host file.)
const { startProgram } = require('../lib/program/program-ops');
const { getLane } = require('../lib/program/store-read');
const { escalationTrigger, escalateAfterReport } = require('../lib/program/escalation');
const { trialEscalationInputs } = require('../lib/lane-trial/escalation-inputs');
const fixRequest = require('../lib/landing/fix-request');
// The tree's own layout, never re-spelled (tools/lib-repo-layout.js#projectDirs): the oss export moves
// `packages/ctm/` -> `packages/ctm/`, so a literal directory name is stale there.
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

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

const AT = '2026-11-25T00:00:00.000Z';

/**
 * The lane-trial WRITER (lib/storage/lane-trial-store.js) over a temp handle — the production write
 * path (the same code the DB-owner worker runs), minus the worker hop. This is also the
 * `laneTrialMutate` every seam below is injected with: the serving thread holds no write handle, so
 * every test supplies the owner mutation rather than writing the tables directly.
 */
function ownerStore(db) {
  return createLaneTrialStore({ getCoreDb: () => db });
}

/** The single owner mutation over `db`, bound the way db.js binds `laneTrialStoreMutate`. */
function laneTrialMutateFor(db) {
  return (op, args) => ownerStore(db).mutate(op, args);
}

/** A `lane_trials` row, camelCase, as the store takes it. */
function trialRow(overrides = {}) {
  return {
    id: 'trl_1',
    programId: 'prg_1',
    title: 'Trial: opus reviews',
    armBModel: 'deepseek-v4p1-flash',
    reviewerModel: 'claude-opus-4-5',
    reviewerRoute: 'opencode',
    basisRulingId: 'rul_1',
    allocation: 'alternate',
    targetPerArm: 20,
    state: 'active',
    pauseJson: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function enrollmentRow(overrides = {}) {
  return {
    ticketId: 'lane_a',
    trialId: 'trl_1',
    arm: 'A',
    seq: 1,
    leadModel: 'claude-opus-4-5',
    enrolledAt: AT,
    allocJson: null,
    ...overrides,
  };
}

// --- lib/lane-trial/store.js (reads) + lib/storage/lane-trial-store.js (writes) ---------------------

test('store: the tables are created by the FIRST OWNER WRITE, and a trial round-trips camelCase', () => {
  const db = memoryDb();
  // The READER creates nothing: a handle with no tables reads as empty (never a `no such table` throw).
  assert.equal(store.readLiveTrial(db, 'prg_1'), null, 'an un-migrated handle reads as no trial');
  assert.equal(store.readTrialById(db, 'trl_1'), null);
  assert.deepEqual(store.listEnrollments(db, 'trl_1'), []);
  assert.deepEqual(store.countEnrollments(db, 'trl_1'), { A: 0, B: 0 });
  const write = ownerStore(db);
  const inserted = write.mutate('trialInsert', trialRow());
  assert.deepEqual(inserted, trialRow(), 'the writer hands back the row it wrote');
  assert.deepEqual(store.readTrialById(db, 'trl_1'), trialRow());
  assert.deepEqual(store.readLiveTrial(db, 'prg_1'), trialRow());
  assert.equal(store.readTrialById(db, 'trl_nope'), null);
  // The closed op switch refuses an unknown name — the map IS the write vocabulary.
  assert.throws(() => write.mutate('trialDrop', {}), /Unknown lane-trial store op/);
});

test('store: one LIVE trial per program (the partial index), and an ended one no longer counts', () => {
  const db = memoryDb();
  const write = ownerStore(db);
  write.mutate('trialInsert', trialRow({ id: 'trl_1' }));
  assert.throws(() => write.mutate('trialInsert', trialRow({ id: 'trl_2' })), /UNIQUE|constraint/i,
    'a second live trial for the same program is refused by lane_trials_one_live');
  const ended = write.mutate('trialUpdateState', { id: 'trl_1', state: 'ended', updatedAt: AT });
  assert.equal(ended.state, 'ended');
  assert.equal(store.readLiveTrial(db, 'prg_1'), null, 'an ended trial is not live');
  assert.equal(store.readTrialById(db, 'trl_1').state, 'ended', 'but it is still readable by id');
  write.mutate('trialInsert', trialRow({ id: 'trl_2' }));
  assert.equal(store.readLiveTrial(db, 'prg_1').id, 'trl_2', 'a fresh trial may open once the old one ended');
});

test('store: trialUpdateState carries and clears the pause note', () => {
  const db = memoryDb();
  const write = ownerStore(db);
  write.mutate('trialInsert', trialRow());
  const paused = write.mutate('trialUpdateState', { id: 'trl_1', state: 'paused', pauseJson: '{"by":"owner"}', updatedAt: AT });
  assert.equal(paused.state, 'paused');
  assert.equal(paused.pauseJson, '{"by":"owner"}');
  const resumed = write.mutate('trialUpdateState', { id: 'trl_1', state: 'active', updatedAt: AT });
  assert.equal(resumed.pauseJson, null, 'resume clears the note');
});

test('store: the allocation default is `efron`, and a trial without one records it', () => {
  const db = memoryDb();
  const write = ownerStore(db);
  const inserted = write.mutate('trialInsert', trialRow({ allocation: undefined }));
  assert.equal(inserted.allocation, 'efron', 'the column default IS the shipped default');
});

test('store: enrollments list oldest-first, are idempotent on ticket_id, and count per arm', () => {
  const db = memoryDb();
  const write = ownerStore(db);
  write.mutate('trialInsert', trialRow());
  write.mutate('enrollmentInsert', enrollmentRow({ ticketId: 'lane_b', arm: 'B', seq: 2, leadModel: 'deepseek-v4p1-flash' }));
  write.mutate('enrollmentInsert', enrollmentRow({ ticketId: 'lane_a', arm: 'A', seq: 1 }));
  assert.deepEqual(store.listEnrollments(db, 'trl_1').map((row) => row.ticketId), ['lane_a', 'lane_b'], 'ORDER BY seq, not insert order');
  // Idempotent on ticket_id: a second insert for the same ticket changes nothing (the seq UNIQUE also
  // makes a real duplicate impossible).
  write.mutate('enrollmentInsert', enrollmentRow({ ticketId: 'lane_a', arm: 'B', seq: 9, leadModel: 'other' }));
  assert.equal(store.listEnrollments(db, 'trl_1').length, 2);
  assert.equal(store.readEnrollment(db, 'lane_a').arm, 'A', 'the first write wins');
  assert.deepEqual(store.countEnrollments(db, 'trl_1'), { A: 1, B: 1 });
  assert.deepEqual(store.countEnrollments(db, 'trl_nope'), { A: 0, B: 0 });
  assert.equal(store.readEnrollment(db, 'lane_nope'), null);
  assert.deepEqual(store.listEnrollments(db, 'trl_nope'), []);
});

// --- allocateArm ---------------------------------------------------------------------------

test('`alternate` yields A,B,A,B… — no prior is A, then the opposite of the last arm', () => {
  const prior = [];
  const seen = [];
  for (let index = 0; index < 8; index += 1) {
    const { arm } = allocateArm({ allocation: 'alternate', prior, rand: () => 0.99 });
    seen.push(arm);
    prior.push({ arm });
  }
  assert.deepEqual(seen, ['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B']);
  // …and it ignores `rand` entirely (the switch is what decides, not the coin).
  assert.equal(allocateArm({ allocation: 'alternate', prior: [{ arm: 'A' }], rand: () => 0 }).arm, 'B');
  assert.equal(allocateArm({ allocation: 'alternate', prior: [{ arm: 'B' }], rand: () => 1 }).arm, 'A');
  // The audit rides every assignment: policy, counts, the draw (null — no draw was made)
  // and the effective probability (null — the switch has none).
  assert.deepEqual(allocateArm({ allocation: 'alternate', prior: [{ arm: 'A' }], rand: () => 0 }).audit, {
    allocation: 'alternate', count_a: 1, count_b: 0, u: null, p_toward: null, bound_hit: false,
  });
  // An ABSENT/odd policy falls back to the DEFAULT allocation, never a third mode.
  assert.equal(allocateArm({ prior: [{ arm: 'A' }] }).audit.allocation, 'efron');
  assert.equal(allocateArm({ allocation: 'coin-flip', prior: [{ arm: 'A' }] }).audit.allocation, 'efron');
});

/** A deterministic LCG — the "seeded rand" asks for.*/
function seededRand(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

test('`efron` with a seeded rand never lets |A − B| exceed 3 over 1 000 draws, and balances', () => {
  const rand = seededRand(20261125);
  const prior = [];
  let a = 0;
  let b = 0;
  let worst = 0;
  for (let index = 0; index < 1000; index += 1) {
    const { arm, audit } = allocateArm({ allocation: 'efron', prior, rand });
    assert.equal(arm === 'A' || arm === 'B', true);
    assert.equal(audit.allocation, 'efron');
    prior.push({ arm });
    if (arm === 'A') a += 1; else b += 1;
    worst = Math.max(worst, Math.abs(a - b));
    assert.equal(Math.abs(a - b) <= 3, true, `|A − B| = ${Math.abs(a - b)} after ${index + 1} draws`);
  }
  assert.equal(worst, 3, 'the bound is reached, so the clamp is really exercised');
  assert.equal(Math.abs(a - 500) <= 40, true, `A = ${a}, B = ${b}`);
});

test('`efron` at a 0 imbalance is a fair coin; off-balance it favours the minority at p = 2/3', () => {
  const prior = [];
  assert.equal(allocateArm({ allocation: 'efron', prior, rand: () => 0.49 }).arm, 'A');
  assert.equal(allocateArm({ allocation: 'efron', prior, rand: () => 0.51 }).arm, 'B');
  const dPositive = [{ arm: 'A' }, { arm: 'A' }]; // d = 2 → B with p = 2/3
  assert.equal(allocateArm({ allocation: 'efron', prior: dPositive, rand: () => 0.66 }).arm, 'B');
  assert.equal(allocateArm({ allocation: 'efron', prior: dPositive, rand: () => 0.67 }).arm, 'A');
  const dNegative = [{ arm: 'B' }]; // d = −1 → A with p = 2/3
  assert.equal(allocateArm({ allocation: 'efron', prior: dNegative, rand: () => 0.66 }).arm, 'A');
  assert.equal(allocateArm({ allocation: 'efron', prior: dNegative, rand: () => 0.67 }).arm, 'B');
  // The audit reports the draw AND the effective probability the caller actually applied.
  assert.deepEqual(allocateArm({ allocation: 'efron', prior: dPositive, rand: () => 0.5 }).audit, {
    allocation: 'efron', count_a: 2, count_b: 0, u: 0.5, p_toward: 2 / 3, bound_hit: false,
  });
  // At the hard bound the minority is taken with certainty: p = 1, no draw, bound_hit true.
  const atBound = [{ arm: 'A' }, { arm: 'A' }, { arm: 'A' }];
  assert.deepEqual(allocateArm({ allocation: 'efron', prior: atBound, rand: () => { throw new Error('no draw at the bound'); } }).audit, {
    allocation: 'efron', count_a: 3, count_b: 0, u: null, p_toward: 1, bound_hit: true,
  });
});

// --- enrollLane ----------------------------------------------------------------------------

const CHOICE = Object.freeze({
  tier: 'default', model: 'claude-opus-4-5', route: null, effort: 'high', reason: 'tl_staffing_default', source: 'rule',
});

// The real create site hands the rule a declared scope, so the fixture declares a real,
// tracked, repo-relative, NON-protected file. Without it Q2 refuses `scope_paths_required` before the
// trial's own state machine is ever reached.
const SCOPE = [`${CTM_DIR}/lib/program/report.js`];

function request(overrides = {}) {
  return {
    programId: 'prg_1',
    laneArgs: { lane_class: 'implementation' },
    ruleArgs: {
      harness: 'claude-code',
      laneClass: 'implementation',
      scopePaths: SCOPE,
      delegateDefault: { model: 'deepseek-v4p1-flash', route: 'opencode' },
      routeHealth: () => true,
    },
    modelChoice: CHOICE,
    harness: 'claude-code',
    ...overrides,
  };
}

/** A world with (or without) one trial and its prior enrollments (written through the OWNER store). */
function world({ trial = null, enrollments = [] } = {}) {
  const db = memoryDb();
  const write = ownerStore(db);
  if (trial) write.mutate('trialInsert', trial);
  for (const row of enrollments) write.mutate('enrollmentInsert', row);
  return db;
}

test('1/8 `flag_off`: the input choice comes back UNCHANGED (no `trial_skip` key at all)', async () => {
  const db = world({ trial: trialRow() });
  const result = await enrollLane(request(), { db, flag: () => false });
  assert.equal(result.skip, 'flag_off');
  assert.equal(result.enrollment, null);
  assert.equal(result.modelChoice, CHOICE, 'the very same object');
  assert.equal('trial_skip' in result.modelChoice, false);
});

test('2/8 `no_trial`: a program with no trial is byte-identical to today', async () => {
  const db = world();
  const result = await enrollLane(request(), { db, flag: () => true });
  assert.equal(result.skip, 'no_trial');
  assert.equal(result.enrollment, null);
  assert.equal(result.modelChoice, CHOICE, 'the very same object');
  assert.equal('trial_skip' in result.modelChoice, false);
  assert.deepEqual(result.modelChoice, CHOICE);
});

test('3/8 `trial_paused`: a paused trial skips, and the choice carries only `trial_skip`', async () => {
  const db = world({ trial: trialRow({ state: 'paused' }) });
  const result = await enrollLane(request(), { db, flag: () => true });
  assert.equal(result.skip, 'trial_paused');
  assert.equal(result.enrollment, null);
  assert.notEqual(result.modelChoice, CHOICE);
  assert.deepEqual(result.modelChoice, { ...CHOICE, trial_skip: 'trial_paused' });
});

test('a guardrail verdict of `paused` skips exactly like the trial state — and runs before allocation', async () => {
  const db = world({ trial: trialRow() });
  const seen = [];
  const result = await enrollLane(request(), {
    db,
    flag: () => true,
    guardrail: async (input) => { seen.push(input); return { paused: true }; },
    rand: () => { throw new Error('allocateArm must not be reached'); },
  });
  assert.equal(result.skip, 'trial_paused');
  assert.deepEqual(result.modelChoice, { ...CHOICE, trial_skip: 'trial_paused' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].trial.id, 'trl_1');
});

test('4/8 `model_stated`: a stated model skips', async () => {
  const db = world({ trial: trialRow() });
  const result = await enrollLane(request({ laneArgs: { lane_class: 'implementation', model: 'claude-opus-4-5' } }), { db, flag: () => true });
  assert.equal(result.skip, 'model_stated');
  assert.deepEqual(result.modelChoice, { ...CHOICE, trial_skip: 'model_stated' });
});

test('5/8 `tier_explicit`: an explicit non-auto tier skips (either spelling)', async () => {
  for (const laneArgs of [
    { lane_class: 'implementation', model_tier: 'economy' },
    { lane_class: 'implementation', modelTier: 'default' },
  ]) {
    const result = await enrollLane(request({ laneArgs }), { db: world({ trial: trialRow() }), flag: () => true });
    assert.equal(result.skip, 'tier_explicit', JSON.stringify(laneArgs));
    assert.deepEqual(result.modelChoice, { ...CHOICE, trial_skip: 'tier_explicit' });
  }
  // `auto` (and an absent tier) is not explicit.
  const auto = await enrollLane(request({ laneArgs: { lane_class: 'implementation', model_tier: 'auto' } }), {
    db: world({ trial: trialRow() }), flag: () => true, recommend: async () => ({ tier: 'economy', model: 'x', route: 'r', effort: null, reason: 'r' }),
  });
  assert.equal(auto.skip, null);
});

test('6/8 `not_eligible:<reason>`: the rule\'s own refusal reason rides the skip', async () => {
  const db = world({ trial: trialRow() });
  const design = await enrollLane(request({ ruleArgs: { laneClass: 'design', scopePaths: SCOPE } }), { db, flag: () => true });
  assert.equal(design.skip, 'not_eligible:lane_class_default_only');
  assert.deepEqual(design.modelChoice, { ...CHOICE, trial_skip: 'not_eligible:lane_class_default_only' });
  const noDelegate = await enrollLane(request({ ruleArgs: { laneClass: 'implementation', scopePaths: SCOPE } }), { db, flag: () => true });
  assert.equal(noDelegate.skip, 'not_eligible:economy_default_unset');
});

test('7/8 `b_model_not_default_pick`: a delegate pick that is not the trial\'s arm-B model skips', async () => {
  const db = world({ trial: trialRow({ armBModel: 'deepseek-v4p1-flash' }) });
  const result = await enrollLane(request({
    ruleArgs: { laneClass: 'implementation', scopePaths: SCOPE, delegateDefault: { model: 'gpt-6.1-sol', route: 'opencode' }, routeHealth: () => true },
  }), { db, flag: () => true });
  assert.equal(result.skip, 'b_model_not_default_pick');
  assert.deepEqual(result.modelChoice, { ...CHOICE, trial_skip: 'b_model_not_default_pick' });
});

test('8/8 `target_reached`: both arms at the target skips; one arm short still enrolls', async () => {
  const full = world({
    trial: trialRow({ targetPerArm: 1 }),
    enrollments: [enrollmentRow({ ticketId: 'lane_a', arm: 'A', seq: 1 }), enrollmentRow({ ticketId: 'lane_b', arm: 'B', seq: 2 })],
  });
  const reached = await enrollLane(request(), { db: full, flag: () => true });
  assert.equal(reached.skip, 'target_reached');
  assert.deepEqual(reached.modelChoice, { ...CHOICE, trial_skip: 'target_reached' });

  const half = world({
    trial: trialRow({ targetPerArm: 2 }),
    enrollments: [enrollmentRow({ ticketId: 'lane_a', arm: 'A', seq: 1 }), enrollmentRow({ ticketId: 'lane_b', arm: 'B', seq: 2 })],
  });
  const enrolled = await enrollLane(request(), { db: half, flag: () => true, recommend: fakeRecommend });
  assert.equal(enrolled.skip, null, 'only one arm is full — the trial is still open');
});

test('ORDER: the first hit wins (paused beats a stated model; a stated model beats an explicit tier)', async () => {
  const pausedAndStated = await enrollLane(
    request({ laneArgs: { lane_class: 'implementation', model: 'claude-opus-4-5', model_tier: 'economy' } }),
    { db: world({ trial: trialRow({ state: 'paused' }) }), flag: () => true },
  );
  assert.equal(pausedAndStated.skip, 'trial_paused');
  const statedAndTier = await enrollLane(
    request({ laneArgs: { lane_class: 'implementation', model: 'claude-opus-4-5', model_tier: 'economy' } }),
    { db: world({ trial: trialRow() }), flag: () => true },
  );
  assert.equal(statedAndTier.skip, 'model_stated');
});

/** A fake resolver: it echoes the tier it was handed, so the caller's forcing is visible. */
async function fakeRecommend(args) {
  return {
    tier: args.modelTier,
    model: args.modelTier === 'economy' ? 'deepseek-v4p1-flash' : 'claude-opus-4-5',
    route: 'opencode',
    effort: null,
    reason: 'rule',
    source: 'rule',
    sawOverrideReason: args.overrideReason || null,
  };
}

test('enrolment: arm A forces the default tier (with the trial as the recorded override) and stamps the trial', async () => {
  const db = world({ trial: trialRow({ allocation: 'alternate' }) });
  const result = await enrollLane(request(), { db, flag: () => true, recommend: fakeRecommend });
  assert.equal(result.skip, null);
  const { alloc_json, ...enrollment } = result.enrollment;
  assert.deepEqual(enrollment, { trial_id: 'trl_1', arm: 'A', seq: 1, lead_model: 'claude-opus-4-5' });
  // The allocation audit rides the enrollment row (every assignment is recorded, draw or not).
  assert.deepEqual(JSON.parse(alloc_json), { allocation: 'alternate', count_a: 0, count_b: 0, u: null, p_toward: null, bound_hit: false });
  assert.deepEqual(result.modelChoice, {
    tier: 'default', model: 'claude-opus-4-5', route: 'opencode', effort: null,
    reason: 'trial_arm_A', source: 'trial', sawOverrideReason: 'lane_trial_arm_A',
    trial: { id: 'trl_1', arm: 'A', seq: 1 },
  });
});

test('enrolment: the next lane takes arm B — the economy tier — with seq = enrollments + 1', async () => {
  const db = world({ trial: trialRow({ allocation: 'alternate' }), enrollments: [enrollmentRow({ ticketId: 'lane_a', arm: 'A', seq: 1 })] });
  const result = await enrollLane(request(), { db, flag: () => true, recommend: fakeRecommend });
  assert.equal(result.skip, null);
  const { alloc_json, ...enrollment } = result.enrollment;
  assert.deepEqual(enrollment, { trial_id: 'trl_1', arm: 'B', seq: 2, lead_model: 'deepseek-v4p1-flash' });
  assert.deepEqual(JSON.parse(alloc_json), { allocation: 'alternate', count_a: 1, count_b: 0, u: null, p_toward: null, bound_hit: false });
  assert.deepEqual(result.modelChoice, {
    tier: 'economy', model: 'deepseek-v4p1-flash', route: 'opencode', effort: null,
    reason: 'trial_arm_B', source: 'trial', sawOverrideReason: null,
    trial: { id: 'trl_1', arm: 'B', seq: 2 },
  });
});

test('enrolment: the DEFAULT allocation policy is `efron`, and its audit records the draw', async () => {
  // trialRow() omits `allocation` → the row default ('efron') applies, so this create is a real draw.
  const db = world({ trial: trialRow({ allocation: undefined }) });
  const result = await enrollLane(request(), { db, flag: () => true, rand: () => 0.25, recommend: fakeRecommend });
  assert.equal(result.skip, null);
  assert.deepEqual(JSON.parse(result.enrollment.alloc_json), { allocation: 'efron', count_a: 0, count_b: 0, u: 0.25, p_toward: 0.5, bound_hit: false });
  assert.equal(result.enrollment.arm, 'A', 'd = 0 draws a fair coin; 0.25 < 0.5 takes A');
});

test('enrolment: the arm\'s choice is built by the EXISTING resolver (the injected `recommend` is what runs)', async () => {
  const db = world({ trial: trialRow() });
  const calls = [];
  await enrollLane(request(), {
    db,
    flag: () => true,
    recommend: async (args, deps) => { calls.push([args, deps]); return fakeRecommend(args); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].modelTier, 'default');
  assert.equal(calls[0][0].laneClass, 'implementation', 'the rule args are handed through');
  assert.equal(calls[0][0].harness, 'claude-code');
});

// --- the two create-site seams (lib/lane-trial/enroll.js#laneTrialChoice / #settleEnrollment) ---------

test('laneTrialChoice: resolves the rule choice through the injected `recommend`, then enrolls the lane', async () => {
  const db = world({ trial: trialRow({ allocation: 'alternate' }) });
  const calls = [];
  const result = await laneTrialChoice({
    programId: 'prg_1',
    laneArgs: { lane_class: 'implementation' }, // no `needs` — the seam must not throw on that
    ruleArgs: request().ruleArgs,
    harness: 'claude-code',
    staffingDeps: {},
    modelTier: 'auto',
    recommend: async (args) => { calls.push(args); return fakeRecommend(args); },
  }, { db, flag: () => true });
  // FIRST the rule's own choice (no tier forced — exactly what an ordinary lane create asks for), THEN
  // the arm's forced tier: the create site makes one rule decision, and the trial only re-tiers it.
  assert.equal(calls.length, 2, 'the rule resolved the choice, then the arm forced its tier');
  assert.equal(calls[0].modelTier, undefined);
  assert.equal(calls[1].modelTier, 'default', 'arm A forces the TL default tier');
  assert.equal(result.skip, null);
  const { alloc_json, ...enrollment } = result.enrollment;
  assert.deepEqual(enrollment, { trial_id: 'trl_1', arm: 'A', seq: 1, lead_model: 'claude-opus-4-5' });
  assert.deepEqual(JSON.parse(alloc_json).allocation, 'alternate');
  assert.deepEqual(result.modelChoice.trial, { id: 'trl_1', arm: 'A', seq: 1 });
  assert.equal(result.modelChoice.source, 'trial');
});

test('settleEnrollment: writes the enrollment row through the OWNER mutate (idempotent on ticket_id)', async () => {
  const db = world({ trial: trialRow() });
  const laneTrialMutate = laneTrialMutateFor(db);
  const first = settleEnrollment(laneTrialMutate, {
    ticketId: 'T-lane-b',
    enrollment: { trial_id: 'trl_1', arm: 'B', seq: 1, lead_model: 'deepseek-v4p1-flash', alloc_json: '{"allocation":"efron","u":0.9}' },
    modelChoice: { trial: { id: 'trl_1', arm: 'B', seq: 1 } },
    enrolledAt: AT,
  });
  assert.deepEqual(first, { trialId: 'trl_1', trialArm: 'B' });
  assert.deepEqual(store.readEnrollment(db, 'T-lane-b'), {
    ticketId: 'T-lane-b', trialId: 'trl_1', arm: 'B', seq: 1, leadModel: 'deepseek-v4p1-flash', enrolledAt: AT,
    allocJson: '{"allocation":"efron","u":0.9}',
  });
  // A second settle for the same ticket is a no-op, never a duplicate row.
  settleEnrollment(laneTrialMutate, {
    ticketId: 'T-lane-b',
    enrollment: { trial_id: 'trl_1', arm: 'A', seq: 2, lead_model: 'claude-opus-4-5' },
    modelChoice: { trial: { id: 'trl_1', arm: 'A', seq: 2 } },
    enrolledAt: AT,
  });
  assert.equal(store.listEnrollments(db, 'trl_1').length, 1);
  assert.equal(store.readEnrollment(db, 'T-lane-b').arm, 'B');
  // The write really is owner-routed: with no mutate at all, an enrollment can never be written.
  assert.throws(() => settleEnrollment(null, {
    ticketId: 'T-lane-c',
    enrollment: { trial_id: 'trl_1', arm: 'A', seq: 2, lead_model: 'x' },
    modelChoice: CHOICE,
    enrolledAt: AT,
  }), /laneTrialMutate is required/);
  assert.equal(store.readEnrollment(db, 'T-lane-c'), null);
});

test('settleEnrollment: a lane with no enrollment writes nothing and reports `null` identity', () => {
  const db = world();
  const identity = settleEnrollment(laneTrialMutateFor(db), { ticketId: 'T-plain', enrollment: null, modelChoice: CHOICE, enrolledAt: AT });
  assert.deepEqual(identity, { trialId: null, trialArm: null });
  assert.equal(store.readEnrollment(db, 'T-plain'), null);
});

// ===================================================================================================
// POST /api/programs/:programId/trial — the CONTROL DOOR (lib/lane-trial/trial-route.js)
// ===================================================================================================

const EM = 'sess-em';
const TL = 'sess-tl';
const REVIEWER_MODEL = 'claude-opus-4-5';
const REVIEWER_ROUTE = 'opencode';
const ARM_B_MODEL = 'deepseek-v4p1-flash';
/** A basis ruling that NAMES the reviewer pair (`quoteNamesOverride` reads the model id and the route). */
const REVIEWER_RULING = `Run the two-arm trial; ${REVIEWER_MODEL} reviews every checkpoint through ${REVIEWER_ROUTE}.`;

// A REAL temp git repository: lane creation classifies its workspace from the folder, and only a git top
// level with a commit takes the worktree path this file pins.
const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-trial-repo-'));
TEMP_DIRS.push(REPO);
test.before(async () => {
  const gitEnv = sanitizedGitEnv();
  const runGit = (args) => gitUtils.git(REPO, args, undefined, { env: gitEnv });
  await runGit(['init', '-q', '--initial-branch=main']);
  fs.writeFileSync(path.join(REPO, 'README.md'), '# base\n');
  await runGit(['add', '.']);
  await runGit(['-c', 'user.email=ctm@test', '-c', 'user.name=CTM Test', 'commit', '-q', '-m', 'init']);
});

/** One program (EM = sess-em) over the real store, plus its rulings. */
function programWorld({ rulings = [{ scope: 'program', text: REVIEWER_RULING }] } = {}) {
  const db = memoryDb();
  const programStore = createProgramStore({ getCoreDb: () => db });
  const laneTrialStore = createLaneTrialStore({ getCoreDb: () => db });
  const mutate = (op, args) => programStore.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT,
  }).id;
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: AT });
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId: null, joinedAt: AT });
  const rulingIds = {};
  for (const ruling of rulings) {
    rulingIds[ruling.scope] = mutate('programRulingAdd', {
      scope: ruling.scope === 'program' ? programId : 'global', textVerbatim: ruling.text, saidAt: AT,
    }).id;
  }
  let setting = defaultStaffing();
  const dbModule = {
    db,
    store: programStore,
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => programStore.mutate(op, args),
    // The lane-trial owner write the route and the create site are handed — the db.js
    // binding `laneTrialStoreMutate`, backed here by the real store over the temp handle.
    laneTrialStoreMutate: (op, args) => laneTrialStore.mutate(op, args),
    getSetting: (key, def) => (key === 'staffing_defaults' ? setting : def),
    setSetting: (key, value) => { if (key === 'staffing_defaults') setting = value; },
    flushWal: () => {},
  };
  return { db, store: programStore, laneTrialStore, mutate, dbModule, programId, rulingIds };
}

function defaultStaffing() {
  return {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: REVIEWER_MODEL, effort: 'high' }, 'codex-cli': { model: 'gpt-5-codex', effort: null } },
    placement: { prefer_not: [] },
    set_by: [],
  };
}

function machine(overrides = {}) {
  return {
    id: '',
    healthy: true,
    harnesses: { 'claude-code': { installed: true, authed: true } },
    repos: [REPO],
    sample: { load1: 1, cores: 10, memUsedBytes: 4 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 2 } },
    ...overrides,
  };
}

function launchSpies() {
  const calls = { create: [], submit: [], records: [], markers: [], leadRoutes: [] };
  return {
    calls,
    createSession: async (msg) => { calls.create.push(msg); return { id: msg.id }; },
    submitPrompt: async (args) => { calls.submit.push(args); return { ok: true }; },
    recordBriefSubmission: async (args) => { calls.records.push(args); return { message_id: args.messageId }; },
  };
}

const ARGS = Object.freeze({
  program_id: 'PROGRAM',
  caller_session_id: EM,
  slug: 'lane-alpha',
  lane_class: 'implementation',
  why_session: 'multi_wp',
  scope_md: 'Land the alpha piece.',
  source_md: 'source bytes',
  repo_root: REPO,
  // The create-site fixture declares a real, tracked, repo-relative, NON-protected scope.
  scope_paths: SCOPE,
});

function argsFor(programId, overrides = {}) {
  return { ...ARGS, program_id: programId, ...overrides };
}

function depsFor(w, spies, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    // The create site's trial-enrollment write is owner-routed, never a local handle.
    laneTrialMutate: (op, args) => w.laneTrialStore.mutate(op, args),
    staffingDeps: { getSetting: w.dbModule.getSetting, listModelOptions: async () => ([{ model: REVIEWER_MODEL, health: 'healthy' }]) },
    machines: [machine()],
    launchDeps: {
      createSession: spies.createSession,
      submitPrompt: spies.submitPrompt,
      recordBriefSubmission: spies.recordBriefSubmission,
      // The economy tier is a ROUTED pick, so the launch path insists on the lead-route writer
      // (lib/program/lane-launch.js: "A routed lane requires deps.writeLeadRoute").
      writeLeadRoute: async (args) => { spies.calls.leadRoutes.push(args); return { ok: true }; },
    },
    now: () => new Date(AT),
    // The economy deps the trial's eligibility rule reads: the delegate pick IS the trial's arm-B model,
    // on a healthy route — so an eligible lane qualifies.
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

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

/** The daemon-free deps `runTrialAction` takes (no HTTP, no router) — owner-routed like production. */
function trialDeps(w, overrides = {}) {
  return { db: w.db, laneTrialMutate: (op, args) => w.laneTrialStore.mutate(op, args), now: () => AT, flag: () => true, ...overrides };
}

/** The `start` body every success case uses. */
function startBody(w, overrides = {}) {
  return {
    action: 'start',
    arm_b_model: ARM_B_MODEL,
    reviewer_model: REVIEWER_MODEL,
    reviewer_route: REVIEWER_ROUTE,
    basis_ruling_id: w.rulingIds.program,
    ...overrides,
  };
}

test('only the program\'s EM may control the trial — 403 not_em, and the status map says so', async () => {
  const w = programWorld();
  for (const callerSessionId of [TL, 'sess-nobody', '']) {
    await assert.rejects(
      runTrialAction({ programId: w.programId, callerSessionId, action: 'status' }, trialDeps(w)),
      (error) => {
        assert.equal(error.code, 'not_em');
        return true;
      },
    );
  }
  assert.equal(trialRefusalStatus('not_em'), 403);
  assert.equal(trialRefusalStatus('program_unknown'), 404);
  assert.equal(trialRefusalStatus('invalid_request'), 400);
  assert.equal(trialRefusalStatus('trial_exists'), 409);
  assert.equal(trialRefusalStatus('ruling_not_active'), 409);
  assert.equal(trialRefusalStatus('ruling_does_not_name_reviewer'), 409);
  assert.equal(trialRefusalStatus('owner_said_not_verified'), 409);
  assert.equal(trialRefusalStatus('trial_not_paused'), 409);
  assert.equal(trialRefusalStatus('no_trial'), 409);
  assert.equal(trialRefusalStatus('trial_disabled'), 409);
});

test('`status` on a program with no trial is `no_trial`; a caller who is no program\'s EM is not_em', async () => {
  const w = programWorld();
  assert.deepEqual(await runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'status' }, trialDeps(w)),
    { ok: true, code: 'no_trial', trial: null });
  await assert.rejects(
    runTrialAction({ programId: 'prg-nope', callerSessionId: EM, action: 'status' }, trialDeps(w)),
    (error) => { assert.equal(error.code, 'not_em'); return true; },
  );
});

test('`start` refuses a basis ruling that is not active, and never inserts a row', async () => {
  const w = programWorld();
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'start', body: startBody(w, { basis_ruling_id: 'rul_nope' }) }, trialDeps(w)),
    (error) => { assert.equal(error.code, 'ruling_not_active'); return true; },
  );
  assert.equal(store.readLiveTrial(w.db, w.programId), null);
});

test('`start` refuses a basis ruling that does not name the reviewer model/route', async () => {
  const w = programWorld({ rulings: [{ scope: 'program', text: 'Run the two-arm trial; a reviewer checks your work.' }] });
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'start', body: startBody(w) }, trialDeps(w)),
    (error) => { assert.equal(error.code, 'ruling_does_not_name_reviewer'); return true; },
  );
  assert.equal(store.readLiveTrial(w.db, w.programId), null);
  // A GLOBAL ruling is in scope too (the same read the lane door makes).
  const global = programWorld({ rulings: [{ scope: 'global', text: REVIEWER_RULING }] });
  const started = await runTrialAction(
    { programId: global.programId, callerSessionId: EM, action: 'start', body: startBody(global, { basis_ruling_id: global.rulingIds.global }) },
    trialDeps(global),
  );
  assert.equal(started.ok, true);
});

test('`start` refuses a second live trial with `trial_exists`', async () => {
  const w = programWorld();
  const first = await runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'start', body: startBody(w) }, trialDeps(w));
  assert.match(first.trial.id, /^trl_[0-9a-f]{16}$/);
  assert.equal(first.trial.state, 'active');
  assert.equal(first.trial.arm_b_model, ARM_B_MODEL);
  assert.equal(first.trial.allocation, 'efron', 'the route defaults the allocation to the shipped default');
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'start', body: startBody(w) }, trialDeps(w)),
    (error) => { assert.equal(error.code, 'trial_exists'); return true; },
  );
  // Once it ends, a new one may open.
  await runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'end' }, trialDeps(w));
  const again = await runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'start', body: startBody(w) }, trialDeps(w));
  assert.equal(again.ok, true);
});

test('`start` validates its fields (invalid_request) before any write', async () => {
  const w = programWorld();
  const bad = [
    startBody(w, { arm_b_model: '' }),
    startBody(w, { reviewer_model: '' }),
    startBody(w, { reviewer_route: '' }),
    startBody(w, { basis_ruling_id: '' }),
    startBody(w, { allocation: 'coin-flip' }),
    startBody(w, { target_per_arm: 1 }),
    startBody(w, { target_per_arm: 201 }),
    startBody(w, { target_per_arm: 2.5 }),
  ];
  for (const body of bad) {
    await assert.rejects(
      runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'start', body }, trialDeps(w)),
      (error) => { assert.equal(error.code, 'invalid_request', JSON.stringify(body)); return true; },
    );
  }
  assert.equal(store.readLiveTrial(w.db, w.programId), null);
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'pause' }, trialDeps(w)),
    (error) => { assert.equal(error.code, 'invalid_request'); return true; },
  );
});

test('the flag off refuses every action with `trial_disabled`', async () => {
  const w = programWorld();
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'status' }, trialDeps(w, { flag: () => false })),
    (error) => { assert.equal(error.code, 'trial_disabled'); return true; },
  );
});

test('`resume` refuses an unverified `owner_said` and a trial that is not paused', async () => {
  const w = programWorld();
  await runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'start', body: startBody(w) }, trialDeps(w));
  const trialId = store.readLiveTrial(w.db, w.programId).id;

  // (a) ACTIVE trial: resume is `trial_not_paused` — checked before the owner's words.
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'resume', body: { owner_said: 'resume the trial' } },
      trialDeps(w, { ownerEvidence: async () => ({ transcriptRows: [], programmaticSubmissions: [] }) })),
    (error) => { assert.equal(error.code, 'trial_not_paused'); return true; },
  );

  // (b) PAUSED, but the owner's words are not in the retained evidence: `owner_said_not_verified`.
  w.laneTrialStore.mutate('trialUpdateState', { id: trialId, state: 'paused', pauseJson: '{"by":"em"}', updatedAt: AT });
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'resume', body: { owner_said: 'keep going' } },
      trialDeps(w, { ownerEvidence: async () => ({ transcriptRows: [{ text: 'something else entirely', at: AT, provenance: 'human' }], programmaticSubmissions: [] }) })),
    (error) => { assert.equal(error.code, 'owner_said_not_verified'); return true; },
  );
  assert.equal(store.readLiveTrial(w.db, w.programId).state, 'paused', 'a refused resume leaves the state alone');

  // (c) an empty owner_said is invalid_request, never an unverified one.
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'resume', body: {} },
      trialDeps(w, { ownerEvidence: async () => ({ transcriptRows: [], programmaticSubmissions: [] }) })),
    (error) => { assert.equal(error.code, 'invalid_request'); return true; },
  );

  // (d) PAUSED and the owner's own words really are there: the trial goes active again.
  const resumed = await runTrialAction(
    { programId: w.programId, callerSessionId: EM, action: 'resume', body: { owner_said: 'resume the trial' } },
    trialDeps(w, {
      ownerEvidence: async () => ({
        transcriptRows: [{ text: 'please resume the trial', at: AT, provenance: 'human' }],
        programmaticSubmissions: [],
      }),
    }),
  );
  assert.equal(resumed.ok, true);
  assert.equal(resumed.trial.state, 'active');
  assert.equal(store.readLiveTrial(w.db, w.programId).state, 'active');
});

test('`status` reports the live trial with its per-arm counts; `end` moves it to `ended`', async () => {
  const w = programWorld();
  await runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'start', body: startBody(w) }, trialDeps(w));
  const trialId = store.readLiveTrial(w.db, w.programId).id;
  w.laneTrialStore.mutate('enrollmentInsert', { ticketId: 'lane_a', trialId, arm: 'A', seq: 1, leadModel: REVIEWER_MODEL, enrolledAt: AT });
  w.laneTrialStore.mutate('enrollmentInsert', { ticketId: 'lane_b', trialId, arm: 'B', seq: 2, leadModel: ARM_B_MODEL, enrolledAt: AT });

  const status = await runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'status' }, trialDeps(w));
  assert.equal(status.ok, true);
  assert.equal(status.trial.id, trialId);
  assert.deepEqual(status.trial.counts, { A: { enrolled: 1 }, B: { enrolled: 1 } });

  const ended = await runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'end' }, trialDeps(w));
  assert.equal(ended.trial.state, 'ended');
  assert.equal(store.readLiveTrial(w.db, w.programId), null);
  await assert.rejects(
    runTrialAction({ programId: w.programId, callerSessionId: EM, action: 'end' }, trialDeps(w)),
    (error) => { assert.equal(error.code, 'no_trial'); return true; },
  );
});

test('the HTTP glue drives the same door — 401 without the bearer, 403 for a non-EM, 200 for the EM', async () => {
  const w = programWorld();
  programsApi.configure({ dbModule: w.dbModule, machines: [machine()], now: () => new Date(AT) });

  const unauthed = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi.handlePostProgramTrial(
    jsonReq({ action: 'status' }, { sessionId: EM }), unauthed, w.programId,
  ));
  assert.equal(unauthed.status, 401);
  assert.equal(JSON.parse(unauthed.body).error, 'caller_unauthenticated');

  const notEm = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi.handlePostProgramTrial(
    jsonReq({ action: 'status' }, { bearer: 'the-token', sessionId: TL }), notEm, w.programId,
  ));
  assert.equal(notEm.status, 403);
  assert.equal(JSON.parse(notEm.body).code, 'not_em');

  const none = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi.handlePostProgramTrial(
    jsonReq({ action: 'status' }, { bearer: 'the-token', sessionId: EM }), none, w.programId,
  ));
  assert.equal(none.status, 200);
  assert.deepEqual(JSON.parse(none.body), { ok: true, code: 'no_trial', trial: null });

  const started = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi.handlePostProgramTrial(
    jsonReq(startBody(w), { bearer: 'the-token', sessionId: EM }), started, w.programId,
  ));
  assert.equal(started.status, 200);
  const body = JSON.parse(started.body);
  assert.equal(body.ok, true);
  assert.match(body.trial.id, /^trl_[0-9a-f]{16}$/);

  // A refusal maps to its own status through the same glue.
  const exists = responseRecorder();
  await withRuntimeToken('the-token', async () => programsApi.handlePostProgramTrial(
    jsonReq(startBody(w), { bearer: 'the-token', sessionId: EM }), exists, w.programId,
  ));
  assert.equal(exists.status, 409);
  assert.equal(JSON.parse(exists.body).code, 'trial_exists');
});

test('the trial route row is registered on the program surface', () => {
  assert.equal(
    programsApi.OPS_ROUTES.some((route) => route.method === 'POST'
      && route.regex instanceof RegExp && route.regex.test('/api/programs/prg_1/trial')),
    true,
  );
  assert.equal(typeof programsApi.handlePostProgramTrial, 'function', 'the door\'s handler is exported for a caller with no router');
});

// ===================================================================================================
// Enrolment at lane create
// ===================================================================================================

/** The live trial both cases use; `seq` 1 is pre-seeded so the first create takes arm B.*/
function openTrial(w, { withPriorArmA = false, allocation = 'alternate' } = {}) {
  const trial = w.laneTrialStore.mutate('trialInsert', {
    id: 'trl_1', programId: w.programId, title: 'Trial: opus reviews',
    armBModel: ARM_B_MODEL, reviewerModel: REVIEWER_MODEL, reviewerRoute: REVIEWER_ROUTE,
    basisRulingId: w.rulingIds.program, allocation, targetPerArm: 20, state: 'active',
    pauseJson: null, createdAt: AT, updatedAt: AT,
  });
  if (withPriorArmA) {
    w.laneTrialStore.mutate('enrollmentInsert', { ticketId: 'lane_prev', trialId: trial.id, arm: 'A', seq: 1, leadModel: REVIEWER_MODEL, enrolledAt: AT });
  }
  return trial;
}

test('an arm-B lane runs the economy tier, is enrolled, marked and briefed as an arm-B lane', async () => {
  const w = programWorld();
  openTrial(w, { withPriorArmA: true });
  const spies = launchSpies();
  const result = await laneCreate.createLane(argsFor(w.programId), depsFor(w, spies));

  // The lane row's `model_choice`: the trial's arm B, recorded as such.
  const row = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id);
  const choice = JSON.parse(row.model_choice_json);
  assert.equal(choice.tier, 'economy');
  assert.equal(choice.model, ARM_B_MODEL, 'arm B runs the trial\'s arm_b_model');
  assert.equal(choice.source, 'trial');
  assert.equal(choice.reason, 'trial_arm_B');
  assert.deepEqual(choice.trial, { id: 'trl_1', arm: 'B', seq: 2 });
  assert.equal('trial_skip' in choice, false);

  // The enrollment row.
  const enrollment = store.readEnrollment(w.db, result.ticket_id);
  assert.equal(enrollment.trialId, 'trl_1');
  assert.equal(enrollment.arm, 'B');
  assert.equal(enrollment.seq, 2);
  assert.equal(enrollment.leadModel, ARM_B_MODEL);
  assert.equal(JSON.parse(enrollment.allocJson).allocation, 'alternate', 'the audit records the policy that drew the arm');
  assert.deepEqual(store.countEnrollments(w.db, 'trl_1'), { A: 1, B: 1 });

  // The worktree marker carries the trial identity.
  assert.equal(spies.calls.markers.length, 1);
  assert.equal(spies.calls.markers[0].trialId, 'trl_1');
  assert.equal(spies.calls.markers[0].trialArm, 'B');

  // The brief carries EXACTLY the arm-B section, line 1 naming the model it leads on.
  const brief = spies.calls.create[0].args.at(-1);
  assert.equal(brief.includes('## Trial arm B — Opus checkpoint rules (enforced)'), true);
  assert.equal(brief.includes(`You lead this lane on ${ARM_B_MODEL}. An Opus reviewer checks your work:`), true);
  assert.equal(brief.includes('The pre-commit hook refuses a commit whose staged tree has no approve receipt.'), true);
  assert.equal(brief.includes('Never skip or bypass the commit hooks.'), true);
  assert.equal(result.model_choice.tier, 'economy', 'the door\'s own payload agrees with the row');
});

test('an arm-A lane runs the TL default tier, is enrolled as A, and gets NO trial section', async () => {
  const w = programWorld();
  openTrial(w);
  const spies = launchSpies();
  const result = await laneCreate.createLane(argsFor(w.programId), depsFor(w, spies));

  const row = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id);
  const choice = JSON.parse(row.model_choice_json);
  assert.equal(choice.tier, 'default');
  assert.equal(choice.model, REVIEWER_MODEL, 'arm A runs the TL staffing default');
  assert.equal(choice.source, 'trial');
  assert.equal(choice.reason, 'trial_arm_A');
  assert.deepEqual(choice.trial, { id: 'trl_1', arm: 'A', seq: 1 });

  const enrollment = store.readEnrollment(w.db, result.ticket_id);
  assert.equal(enrollment.arm, 'A');
  assert.equal(enrollment.seq, 1);
  assert.equal(spies.calls.markers[0].trialArm, 'A');

  const brief = spies.calls.create[0].args.at(-1);
  assert.equal(brief.includes('## Trial arm B'), false, 'an arm-A brief carries no trial section');
  assert.equal(brief.includes('You lead this lane on'), false);
});

test('a stated-`model` lane is NOT enrolled, and its choice says why (`trial_skip`)', async () => {
  const w = programWorld();
  openTrial(w);
  const spies = launchSpies();
  const result = await laneCreate.createLane(
    argsFor(w.programId, { model: REVIEWER_MODEL, owner_said: 'use the reviewer model for this lane' }),
    depsFor(w, spies),
  );
  const row = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id);
  const choice = JSON.parse(row.model_choice_json);
  assert.equal(choice.source, 'stated');
  assert.equal(choice.trial_skip, 'model_stated');
  assert.equal('trial' in choice, false);
  assert.equal(store.readEnrollment(w.db, result.ticket_id), null, 'no enrollment row for a skipped lane');
  assert.deepEqual(store.countEnrollments(w.db, 'trl_1'), { A: 0, B: 0 });
  assert.equal('trialId' in spies.calls.markers[0], false, 'a skipped lane\'s marker request carries no trial id at all');
  assert.equal('trialArm' in spies.calls.markers[0], false);
  assert.equal(spies.calls.create[0].args.at(-1).includes('## Trial arm B'), false);
});

test('with NO trial the lane is byte-for-byte what it was (no `trial_skip`, no trial keys)', async () => {
  const w = programWorld();
  const spies = launchSpies();
  const result = await laneCreate.createLane(argsFor(w.programId), depsFor(w, spies));
  const row = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id);
  const choice = JSON.parse(row.model_choice_json);
  assert.equal('trial_skip' in choice, false);
  assert.equal('trial' in choice, false);
  // The ordinary rule still runs, but an `auto` create (this lane passes
  // no `model_tier`) NEVER lands on economy — the delegate tier is reached only by an explicit
  // `model_tier:'economy'`. The healthy delegate pick is still recorded as evidence on the choice.
  assert.equal(choice.tier, 'default', 'without a trial auto runs the TL staffing default');
  assert.equal(choice.source, 'rule');
  assert.equal(choice.reason, 'tl_staffing_default');
  assert.equal(choice.auto_economy_declined, 'lane_class_economy_eligible', 'the class gate is recorded, not applied');
  assert.equal(choice.delegate_default.model, ARM_B_MODEL, 'the healthy delegate pick still rides the choice');
  assert.deepEqual(choice.refusals, []);
  // The create result now also carries the resolved
  // `review_policy` (this non-economy, non-enrolled lane resolves to 'none').
  assert.deepEqual(Object.keys(result).sort(), ['ctm_session_id', 'harness', 'machine', 'model_choice', 'placement', 'review_policy', 'ticket_id', 'workspace']);
  assert.equal(result.review_policy, 'none');
});

test('a paused trial skips every lane, recorded as `trial_paused`', async () => {
  const w = programWorld();
  const trial = openTrial(w);
  w.laneTrialStore.mutate('trialUpdateState', { id: trial.id, state: 'paused', pauseJson: '{"by":"owner"}', updatedAt: AT });
  const spies = launchSpies();
  const result = await laneCreate.createLane(argsFor(w.programId), depsFor(w, spies));
  const choice = JSON.parse(w.db.prepare('SELECT model_choice_json FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id).model_choice_json);
  assert.equal(choice.trial_skip, 'trial_paused');
  assert.equal(store.readEnrollment(w.db, result.ticket_id), null);
});

test('the marker writer records the trial identity only when it is given one (version stays 1)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-marker-'));
  TEMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, '.git'));
  const plain = await writeLaneMarker({ worktreePath: dir, programId: 'prg_1', ticketId: 'lane_1', branch: 'lane-1' });
  const plainMarker = JSON.parse(fs.readFileSync(plain.path, 'utf8'));
  assert.equal(plainMarker.version, 1);
  assert.equal('trialId' in plainMarker, false);
  assert.equal('trialArm' in plainMarker, false);

  const enrolled = await writeLaneMarker({ worktreePath: dir, programId: 'prg_1', ticketId: 'lane_2', branch: 'lane-2', trialId: 'trl_1', trialArm: 'B' });
  const enrolledMarker = JSON.parse(fs.readFileSync(enrolled.path, 'utf8'));
  assert.equal(enrolledMarker.version, 1);
  assert.equal(enrolledMarker.trialId, 'trl_1');
  assert.equal(enrolledMarker.trialArm, 'B');
  // A half-specified identity (an id with no arm, or the reverse) is omitted rather than guessed at.
  const half = await writeLaneMarker({ worktreePath: dir, programId: 'prg_1', ticketId: 'lane_3', branch: 'lane-3', trialId: 'trl_1' });
  const halfMarker = JSON.parse(fs.readFileSync(half.path, 'utf8'));
  assert.equal('trialId' in halfMarker, false);
  assert.equal('trialArm' in halfMarker, false);
});

// ===================================================================================================
// Escalation.
// The two lane-trial escalation triggers — T4 (the two newest settled diff
// reviews both `request_changes`) and T5 (a lane landing job is the culprit of a terminal-escalated
// fix request) — plus the inputs builder that feeds them (lib/lane-trial/escalation-inputs.js) and
// their end-to-end application at a report boundary.
//
// Tier: unit. No port, no child process, no process.env write, no clock. The program side runs over an
// in-memory better-sqlite3 handle through the real program store; the trial side runs over the SAME
// handle through the real lane-trial owner store (`createLaneTrialStore({getCoreDb})`), so the readers
// exercised here are the production ones; the fix-request read is injected (a temp directory / stub).
// ===================================================================================================

/**
 * A program with ONE lane, optionally enrolled in a trial arm, with the given checkpoint reviews seeded
 * through the lane-trial owner store. `deps` is what `escalateAfterReport` takes — a real `db`/`mutate`
 * plus the fix-request reader (defaulting to an empty list). `repoRoot` default is EMPTY (a lane
 * with no repo): `escalation.js#landingRootOf` then takes the wired `landingRoot`; a lane WITH a
 * `repoRoot` always wins with its own repo's landing dir (pass `repoRoot: REPO` for the real repo).
 */
async function escalationWorld({
  arm = null, modelChoice = ECONOMY_CHOICE, reviews = [], fixRequests = [], readFixRequests = null,
  repoRoot = '', landingRoot = '/tmp/lane-trial-escalation-landing',
} = {}) {
  const db = memoryDb();
  const programStore = createProgramStore({ getCoreDb: () => db });
  programStore.ensureOnce(db);
  const laneTrialStore = createLaneTrialStore({ getCoreDb: () => db });
  const started = await startProgram({ callerSessionId: 'sess-em', slug: 'prog-trial' }, {
    db, mutate: programStore.mutate, staffingDeps: escalationStaffingDeps(),
  });
  const lane = programStore.mutate('programLaneCreate', {
    programId: started.program_id, slug: 'lane-trial', title: 'prog-trial/lane-trial', laneClass: 'mechanical',
    whySession: 'multi_wp', scopeMd: 's', sourceMd: 'src', repoRoot, ctmSessionId: 'sess-tl',
    harness: 'claude-code', modelChoiceJson: JSON.stringify(modelChoice), createdAt: AT,
  });
  if (arm === 'A' || arm === 'B') {
    laneTrialStore.mutate('enrollmentInsert', {
      ticketId: lane.ticket_id, trialId: 'trl_1', arm, seq: 1, leadModel: modelChoice.model, enrolledAt: AT,
    });
  }
  reviews.forEach((review, index) => {
    laneTrialStore.mutate('checkpointInsert', {
      id: review.id, ticketId: lane.ticket_id, trialId: 'trl_1', kind: review.kind,
      head: `head_${index}`, round: index + 1, reviewerModel: 'claude-opus-4-5', reviewerRoute: 'opencode',
      state: review.state, verdict: review.verdict || null,
      requestedAt: review.requestedAt || AT,
      settledAt: review.state === 'requested' ? null : (review.settledAt || review.requestedAt || AT),
    });
  });
  const deps = {
    db,
    mutate: programStore.mutate,
    staffingDeps: escalationStaffingDeps(),
    now: () => new Date(AT),
    landingRoot,
    readFixRequests: readFixRequests || (async () => fixRequests),
  };
  return { db, programStore, laneTrialStore, programId: started.program_id, ticketId: lane.ticket_id, deps };
}

const TL_ESCALATION_STAFFING = Object.freeze({
  v: 1, em: {}, tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' } },
  placement: { prefer_not: [] }, set_by: [],
});
const ECONOMY_CHOICE = Object.freeze({
  tier: 'economy', model: 'deepseek-v4p1-flash', route: 'routed-deepseek', effort: null,
  reason: 'trial_arm_B', source: 'trial',
});

function escalationStaffingDeps() {
  return {
    getSetting: (key, def) => (key === 'staffing_defaults' ? TL_ESCALATION_STAFFING : def),
    listModelOptions: async () => [],
  };
}

/** The newest `lane.stage` event payload for the one program, or null. */
function latestStageEvent(db) {
  const row = db.prepare("SELECT payload_json FROM program_events WHERE kind = 'lane.stage' ORDER BY id DESC LIMIT 1").get();
  return row ? JSON.parse(row.payload_json) : null;
}

// --- escalationTrigger — T4, T5, their order, and the unchanged T1/T2/T3 -------------------

test('T4 fires on the two newest settled done/request_changes diff reviews', () => {
  assert.deepEqual(
    escalationTrigger({
      checkpointReviews: [
        { id: 'rv_new', state: 'done', verdict: 'request_changes' },
        { id: 'rv_old', state: 'done', verdict: 'request_changes' },
      ],
    }),
    { trigger: 'T4', evidence: { review_ids: ['rv_new', 'rv_old'] } },
  );
});

test('T4 does not fire on [request_changes, approve], [request_changes, invalid], or a single request_changes', () => {
  assert.equal(escalationTrigger({
    checkpointReviews: [{ id: 'a', state: 'done', verdict: 'request_changes' }, { id: 'b', state: 'done', verdict: 'approve' }],
  }), null, 'a newer approve (checked first, newest first) is not a request_changes');
  assert.equal(escalationTrigger({
    checkpointReviews: [{ id: 'a', state: 'done', verdict: 'request_changes' }, { id: 'b', state: 'invalid', verdict: null }],
  }), null, 'an invalid row is not `done`, so it does not count');
  assert.equal(escalationTrigger({
    checkpointReviews: [{ id: 'a', state: 'done', verdict: 'request_changes' }],
  }), null, 'one request_changes alone is not a streak');
  // A newer approve/invalid breaks a streak even when older rows were request_changes.
  assert.equal(escalationTrigger({
    checkpointReviews: [
      { id: 'c', state: 'done', verdict: 'approve' },
      { id: 'b', state: 'done', verdict: 'request_changes' },
      { id: 'a', state: 'done', verdict: 'request_changes' },
    ],
  }), null, 'only the two NEWEST rows are read');
});

test('T5 fires when a lane landing job is a terminal-red culprit, and not otherwise', () => {
  assert.deepEqual(
    escalationTrigger({ landingJobs: [{ id: 'job_ok' }, { id: 'job_red' }], terminalRedJobIds: new Set(['job_red']) }),
    { trigger: 'T5', evidence: { job_id: 'job_red' } },
  );
  assert.equal(
    escalationTrigger({ landingJobs: [{ id: 'job_ok' }], terminalRedJobIds: new Set(['job_red']) }),
    null, 'no lane job matches the terminal-red set',
  );
  assert.equal(
    escalationTrigger({ landingJobs: [{ id: 'job_red' }] }),
    null, 'no terminal-red set at all — T5 cannot fire',
  );
});

test('T1/T2/T3 still win when they also hold (order)', () => {
  const trial = {
    checkpointReviews: [{ id: 'x', state: 'done', verdict: 'request_changes' }, { id: 'y', state: 'done', verdict: 'request_changes' }],
    landingJobs: [{ id: 'job_red', state: 'landed', branch: 'b' }],
    terminalRedJobIds: new Set(['job_red']),
  };
  assert.equal(escalationTrigger({ ...trial, reports: [{ state: 'blocked' }, { state: 'failed' }] }).trigger, 'T1');
  assert.equal(escalationTrigger({
    ...trial,
    reports: [],
    landingJobs: [{ state: 'failed', branch: 'b1' }, { state: 'failed', branch: 'b1' }],
  }).trigger, 'T2');
  assert.equal(escalationTrigger({ ...trial, reports: [], stallCount: 3 }).trigger, 'T3');
  // …and with none of T1/T2/T3 holding, T4 wins over T5.
  assert.equal(escalationTrigger({ ...trial, reports: [], stallCount: 0 }).trigger, 'T4');
});

test('with no new inputs the output is exactly today\'s T1/T2/T3', () => {
  assert.deepEqual(
    escalationTrigger({ reports: [{ state: 'blocked' }, { state: 'failed' }] }),
    { trigger: 'T1', evidence: { states: ['failed', 'blocked'] } },
  );
  assert.deepEqual(
    escalationTrigger({ landingJobs: [{ state: 'failed', branch: 'b1' }, { state: 'failed', branch: 'b1' }] }),
    { trigger: 'T2', evidence: { branch: 'b1', failures: 2 } },
  );
  assert.deepEqual(escalationTrigger({ stallCount: 3 }), { trigger: 'T3', evidence: { stall_count: 3 } });
  assert.equal(escalationTrigger({}), null, 'nothing at all is still null');
  // An explicit empty set/array is the same as omitting them.
  assert.equal(escalationTrigger({ checkpointReviews: [], terminalRedJobIds: new Set() }), null);
});

// --- trialEscalationInputs — arm gating, the newest-first diff reviews, the terminal-reds ---

test('an arm-A lane (or a lane with no enrollment) gets EMPTY inputs, and no fix-request read', async () => {
  let reads = 0;
  const readFixRequests = async () => { reads += 1; return [{ culpritJobId: 'job_red', escalated: { reason: 'attempts' } }]; };

  const armA = await escalationWorld({ arm: 'A', readFixRequests });
  assert.deepEqual(
    await trialEscalationInputs({ ticketId: armA.ticketId, landingJobs: [{ id: 'job_red' }] }, armA.deps),
    { checkpointReviews: [], terminalRedJobIds: new Set() },
  );

  const none = await escalationWorld({ readFixRequests });
  assert.deepEqual(
    await trialEscalationInputs({ ticketId: none.ticketId, landingJobs: [{ id: 'job_red' }] }, none.deps),
    { checkpointReviews: [], terminalRedJobIds: new Set() },
  );

  assert.equal(reads, 0, 'an arm-A / unenrolled lane never reaches the fix-request read');
});

test('an arm-B lane gets the newest-first SETTLED diff reviews, plan and requested rows excluded', async () => {
  const w = await escalationWorld({
    arm: 'B',
    reviews: [
      { id: 'rv_old', kind: 'diff', state: 'done', verdict: 'request_changes', requestedAt: '2026-11-01T00:00:00.000Z' },
      { id: 'rv_plan', kind: 'plan', state: 'done', verdict: 'approve', requestedAt: '2026-11-02T00:00:00.000Z' },
      { id: 'rv_mid', kind: 'diff', state: 'done', verdict: 'approve', requestedAt: '2026-11-03T00:00:00.000Z' },
      { id: 'rv_req', kind: 'diff', state: 'requested', verdict: null, requestedAt: '2026-11-04T00:00:00.000Z' },
      { id: 'rv_inv', kind: 'diff', state: 'invalid', verdict: null, requestedAt: '2026-11-05T00:00:00.000Z' },
      { id: 'rv_new', kind: 'diff', state: 'done', verdict: 'request_changes', requestedAt: '2026-11-06T00:00:00.000Z' },
    ],
  });

  const inputs = await trialEscalationInputs({ ticketId: w.ticketId, landingJobs: [] }, w.deps);
  assert.deepEqual(inputs.checkpointReviews.map((row) => row.id), ['rv_new', 'rv_inv', 'rv_mid', 'rv_old'],
    'newest first; the plan row and the requested (unsettled) diff row are excluded');
  assert.equal(inputs.checkpointReviews.every((row) => row.kind === 'diff' && row.state !== 'requested'), true);
  assert.deepEqual(inputs.terminalRedJobIds, new Set());
});

test('terminalRedJobIds is the culprit ids of terminal-escalated fix requests ONLY', async () => {
  const w = await escalationWorld({
    arm: 'B',
    // No injected predicate: the module's default (lib/landing/fix-request.js#isTerminalEscalation) runs,
    // so this pins the SAME terminal rule planFixer reads.
    readFixRequests: async () => ([
      { id: 'fr_1', culpritJobId: 'job_terminal_attempts', escalated: { reason: 'attempts' } },
      { id: 'fr_2', culpritJobId: 'job_cap', escalated: { reason: 'daily_cap' } },
      { id: 'fr_3', culpritJobId: 'job_overdue', escalated: { reason: 'overdue' } },
      { id: 'fr_4', culpritJobId: 'job_open' },
      { id: 'fr_5', culpritJobId: 'job_terminal_spawn', escalated: { reason: 'spawn_failed' } },
      { id: 'fr_6', escalated: { reason: 'attempts' } },
    ]),
  });

  assert.equal(fixRequest.isTerminalEscalation({ escalated: { reason: 'daily_cap' } }), false, 'the fixture relies on the real rule');
  const inputs = await trialEscalationInputs({ ticketId: w.ticketId, landingJobs: [] }, w.deps);
  assert.deepEqual(inputs.terminalRedJobIds, new Set(['job_terminal_attempts', 'job_terminal_spawn']));
});

test('a throwing read is the EMPTY answer, never a boundary failure', async () => {
  const w = await escalationWorld({
    arm: 'B',
    readFixRequests: async () => { throw new Error('fix-request directory is unreadable'); },
  });
  assert.deepEqual(
    await trialEscalationInputs({ ticketId: w.ticketId, landingJobs: [{ id: 'job_x' }] }, w.deps),
    { checkpointReviews: [], terminalRedJobIds: new Set() },
  );
});

test('the real readFixRequests reads a landing root (a directory with no fix-requests reads empty)', async () => {
  const w = await escalationWorld({ arm: 'B' });
  // No injected reader: the module's own lib/landing/fix-request.js#readFixRequests runs over the root.
  const inputs = await trialEscalationInputs(
    { ticketId: w.ticketId, landingJobs: [] },
    { ...w.deps, readFixRequests: undefined, landingRoot: '/nonexistent/lane-trial/landing/root' },
  );
  assert.deepEqual(inputs, { checkpointReviews: [], terminalRedJobIds: new Set() });
});

// --- escalateAfterReport end-to-end — T4/T5 switch the lane, arm A never does ---------------

test('an arm-B economy lane with two request_changes reviews switches to the TL model on T4', async () => {
  const w = await escalationWorld({
    arm: 'B',
    reviews: [
      { id: 'rv_rc_old', kind: 'diff', state: 'done', verdict: 'request_changes', requestedAt: '2026-11-01T00:00:00.000Z' },
      { id: 'rv_rc_new', kind: 'diff', state: 'done', verdict: 'request_changes', requestedAt: '2026-11-02T00:00:00.000Z' },
    ],
  });
  const switched = [];
  const result = await escalateAfterReport({ ticketId: w.ticketId }, {
    ...w.deps, switchLeadModel: async (args) => { switched.push(args); return { ok: true }; },
  });

  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T4');
  assert.deepEqual(result.evidence, { review_ids: ['rv_rc_new', 'rv_rc_old'] });
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.model, 'claude-opus-4-5', 'the TL staffing default');
  assert.equal(choice.tier, 'default');
  assert.equal(choice.source, 'escalation');
  assert.equal(choice.reason, 'T4');
  assert.equal(switched.length, 1, 'park + relaunch once, at the boundary');
  assert.equal(latestStageEvent(w.db).trigger, 'T4', 'the stage event names T4');
});

test('an arm-B lane whose landed job is a terminal-red culprit switches on T5', async () => {
  const w = await escalationWorld({
    arm: 'B',
    fixRequests: [{ id: 'fr_red', culpritJobId: 'job_red_culprit', escalated: { reason: 'attempts' } }],
  });
  const result = await escalateAfterReport(
    { ticketId: w.ticketId, landingJobs: [{ id: 'job_red_culprit', state: 'landed', branch: 'lane-trial-abc' }] },
    { ...w.deps, switchLeadModel: async () => ({ ok: true }) },
  );

  assert.equal(result.escalated, true);
  assert.equal(result.trigger, 'T5');
  assert.deepEqual(result.evidence, { job_id: 'job_red_culprit' });
  const choice = getLane(w.db, w.ticketId).modelChoice;
  assert.equal(choice.model, 'claude-opus-4-5');
  assert.equal(choice.source, 'escalation');
  assert.equal(choice.reason, 'T5');
  assert.equal(latestStageEvent(w.db).trigger, 'T5', 'the stage event names T5');
});

test('an arm-A lane with the SAME reviews does not switch', async () => {
  const w = await escalationWorld({
    arm: 'A',
    reviews: [
      { id: 'rv_rc_old', kind: 'diff', state: 'done', verdict: 'request_changes', requestedAt: '2026-11-01T00:00:00.000Z' },
      { id: 'rv_rc_new', kind: 'diff', state: 'done', verdict: 'request_changes', requestedAt: '2026-11-02T00:00:00.000Z' },
    ],
  });
  const switched = [];
  const result = await escalateAfterReport({ ticketId: w.ticketId }, {
    ...w.deps, switchLeadModel: async (args) => { switched.push(args); return { ok: true }; },
  });

  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'no_trigger');
  assert.equal(switched.length, 0);
  assert.equal(getLane(w.db, w.ticketId).modelChoice.source, 'trial', 'the recorded choice is untouched');
  assert.equal(latestStageEvent(w.db), null, 'no escalation event is enqueued for an arm-A lane');
});

test('an arm-B lane with neither reviews nor terminal reds is a plain no_trigger boundary', async () => {
  const w = await escalationWorld({ arm: 'B' });
  const result = await escalateAfterReport({ ticketId: w.ticketId, landingJobs: [{ id: 'job_ok', state: 'landed', branch: 'b' }] }, w.deps);
  assert.equal(result.escalated, false);
  assert.equal(result.reason, 'no_trigger');
});

test('escalateAfterReport forwards the landing root to readFixRequests — the lane repo first, the wired root as fallback', async () => {
  // (1) A lane with NO repoRoot falls back to the explicitly wired root, forwarded verbatim.
  const wired = await escalationWorld({ arm: 'B' });
  const seenWired = [];
  await escalateAfterReport({ ticketId: wired.ticketId, landingJobs: [] }, {
    ...wired.deps,
    landingRoot: '/explicit/landing/root',
    readFixRequests: async (root) => { seenWired.push(root); return []; },
  });
  assert.deepEqual(seenWired, ['/explicit/landing/root'], 'deps.landingRoot rides through to the reader');

  // (1b) A lane WITH a repoRoot uses its own repo's landing dir even when a root is wired: the watchdog's
  // CTM-root default must never point a lane in another repository at the wrong queue.
  const both = await escalationWorld({ arm: 'B', repoRoot: REPO });
  const seenBoth = [];
  await escalateAfterReport({ ticketId: both.ticketId, landingJobs: [] }, {
    ...both.deps,
    landingRoot: '/explicit/landing/root',
    readFixRequests: async (root) => { seenBoth.push(root); return []; },
  });
  assert.deepEqual(seenBoth, [path.join(REPO, '.git', 'landing')], 'the lane repo wins over a wired root');

  // (2) With NO wired root, the lane's own repoRoot is resolved through the repo resolver, so the two
  // production boundaries (the capped report route and the watchdog bundle) reach the fix-request
  // directory without either caller wiring a key. REPO is a real git repo (see test.before above), so
  // `<git common dir>/landing` is `<REPO>/.git/landing`.
  const resolved = await escalationWorld({ arm: 'B', repoRoot: REPO });
  const seenResolved = [];
  const depsNoRoot = { ...resolved.deps, readFixRequests: async (root) => { seenResolved.push(root); return []; } };
  delete depsNoRoot.landingRoot;
  await escalateAfterReport({ ticketId: resolved.ticketId, landingJobs: [] }, depsNoRoot);
  assert.deepEqual(seenResolved, [path.join(REPO, '.git', 'landing')],
    'the lane repoRoot resolved to <git common dir>/landing');
});
