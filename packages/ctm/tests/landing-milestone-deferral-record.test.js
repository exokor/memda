'use strict';
// @test-inputs: ../lib/landing/never-block-settle.js ../lib/landing/never-block.js ../lib/landing/fix-request.js ../lib/landing/failure-identity.js
// A deferred red still owes a record.
//
// When a FAIL is found at a NON-TIP verifier milestone (`{steps:1, of:17}`),
// `never-block-settle.js` took no side effect at all on that branch — `fixRequest:null, job:null` on
// the durable row — so nothing owned the red: no fix-request, no quarantine job.
//
// This file is the regression: the same shape (a non-tip milestone, the red's identities, one member
// so `decide` commits to `revert`/`single_member`) must leave a fix-request behind. It FAILS on the
// pre-fix branch, where the deferral returns `fixRequestId:null`.
//
// This fix does NOT weaken the milestone guard: the deferral still takes NO side effect on main — no
// revert, no quarantine job, no spawned session, no member record. It writes the RECORD and nothing
// else — "no side effect on main" must never mean "no record".

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');

const neverBlockSettle = require('../lib/landing/never-block-settle');
const fixRequest = require('../lib/landing/fix-request');
const failureIdentity = require('../lib/landing/failure-identity');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// Every project directory below comes from the tree's own layout table (`tools/lib-repo-layout.js`), so no
// directory name is ever spelled in this file (`tools/layout-literal-lint.js` fails a test that does).
const DIRS = projectDirs();
const CTM_DIR = DIRS.ctm;

const {
  mkWorld, commitFile, landingDir, metricLines, cleanup, killChildren,
} = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// A walk paused at a non-tip milestone.
const INCIDENT_MILESTONE = Object.freeze({ steps: 2, of: 9, files: 12 });
const CLOCK = Date.parse('2026-01-02T03:04:05Z');

// The two identities the FAIL named: one create-memda test file and one ctm test file.
const IDENTITY_FILES = Object.freeze([
  `${DIRS['create-memda']}/tests/egress-launch-env.test.js`,
  `${CTM_DIR}/tests/program-lane-pin.test.js`,
]);

// A gate transcript naming BOTH files. The phase is a ROOT phase (bin/landing/train-log-parser.js
// `ROOT_PHASES`), whose rows are already repository-relative, so each row's path survives verbatim —
// the same two identities the red carried.
function incidentLog() {
  return [
    '[test-gate] >>> create-memda-selected',
    `[test-suite] FAILED (${IDENTITY_FILES.length} file(s)):`,
    ...IDENTITY_FILES.map((file) => `  - ${file}: the recorded case`),
  ].join('\n');
}

// ONE member (the red's `single_member`), the two identities and the non-tip milestone.
// Every main-side executor is a COUNTER, so "the deferral touched nothing on main" is a count, not a
// promise about a branch nobody exercised.
function incidentCase() {
  const world = mkWorld();
  const tip = commitFile(world.repo, `${CTM_DIR}/tests/filler.test.js`, 'x\n', 'member 0');
  const logText = incidentLog();
  // The identities come from the SAME reader `settle` uses, never a hand-spelled key: the log is the
  // input, and the identities are whatever the production parser mints for it.
  const { identities } = failureIdentity.identitiesFromLog(logText);
  const calls = {
    buildRevert: 0, enqueueRevert: 0, quarantine: 0, regenerate: 0, record: 0, advisory: 0,
  };
  const args = {
    ctx: { root: landingDir(world), cwd: world.repo },
    due: {
      target: 'main',
      tip,
      base: world.base,
      config: { regenerate: [] },
      milestone: INCIDENT_MILESTONE,
    },
    logText,
    base: world.base,
    members: [{
      id: 'job-0', jobId: 'job-0', tip, job: { id: 'job-0', kind: 'submit', state: 'landed', title: 'member 0' },
    }],
    diagnosis: { identities, triaged: { skipped: null } },
    jobId: 'verify-main-000000000000',
    row: (entry) => entry,
    deps: {
      nowMs: CLOCK,
      buildRevert: async () => { calls.buildRevert += 1; return { ok: true, commit: 'a'.repeat(40), ref: 'refs/heads/land-revert/job-0' }; },
      enqueueRevert: () => { calls.enqueueRevert += 1; return { id: 'job-revert' }; },
      quarantine: async () => { calls.quarantine += 1; return { jobId: 'job-quarantine' }; },
      regenerate: async () => { calls.regenerate += 1; return { jobId: 'job-regenerate' }; },
      recordVerdict: () => { calls.record += 1; },
      findCulprit: async () => { calls.advisory += 1; return { reason: 'found', culprit: null, runs: 0, seconds: 0 }; },
      reproducesAt: async () => { calls.advisory += 1; return { reason: 'reproduced', identity: null, runs: 0, seconds: 0 }; },
    },
  };
  return { world, tip, calls, args };
}

// The OTHER production shape of the same red — and the one `never-block-settle.js` step 6 swallowed:
// `"action":"quarantine"`, `"reason":"untouched"`, `"job":null, "deferred":true`, `fix-request`
// `kind:"main_red"`, `quarantineJobId:null`. The SAME non-tip milestone, but `decide()` commits to
// `quarantine`: the two identity files are untouched by BOTH members (so step 2 has no single offender
// and step 4 quarantines them). The deferral branch then reported `decision.action` while forcing
// `job:null` and writing a `main_red`/`milestone_deferred` record — the decision was computed, then
// discarded.
//
// TWO members, never one: a single member would make step 2 answer `revert`/`single_member` (the
// incidentCase above) and never reach the quarantine branch.
function quarantineCase() {
  const world = mkWorld();
  const tipA = commitFile(world.repo, `${CTM_DIR}/tests/filler-a.test.js`, 'a\n', 'member 0');
  const tipB = commitFile(world.repo, `${CTM_DIR}/tests/filler-b.test.js`, 'b\n', 'member 1');
  const logText = incidentLog();
  const { identities } = failureIdentity.identitiesFromLog(logText);
  const calls = {
    buildRevert: 0, enqueueRevert: 0, quarantine: 0, record: 0,
  };
  const args = {
    ctx: { root: landingDir(world), cwd: world.repo },
    due: {
      target: 'main',
      tip: tipB,
      base: world.base,
      config: { regenerate: [] },
      milestone: INCIDENT_MILESTONE,
    },
    logText,
    base: world.base,
    members: [
      { id: 'job-0', jobId: 'job-0', tip: tipA, job: { id: 'job-0', kind: 'submit', state: 'landed', title: 'member 0' } },
      { id: 'job-1', jobId: 'job-1', tip: tipB, job: { id: 'job-1', kind: 'submit', state: 'landed', title: 'member 1' } },
    ],
    diagnosis: { identities, triaged: { skipped: null } },
    jobId: 'verify-main-quarantine',
    row: (entry) => entry,
    deps: {
      nowMs: CLOCK,
      // The real executor, stubbed: a quarantine that is RUN must produce a job id (main-safe).
      quarantine: async () => { calls.quarantine += 1; return { jobId: 'job-quarantine' }; },
      buildRevert: async () => { calls.buildRevert += 1; return { ok: true, commit: 'a'.repeat(40), ref: 'refs/heads/land-revert/job-0' }; },
      enqueueRevert: () => { calls.enqueueRevert += 1; return { id: 'job-revert' }; },
      recordVerdict: () => { calls.record += 1; },
      findCulprit: async () => { throw new Error('a quarantine runs no advisory scan'); },
      reproducesAt: async () => { throw new Error('a quarantine runs no advisory scan'); },
    },
  };
  return { world, args, calls };
}

describe('a non-tip milestone red that decides `quarantine` is quarantined, never swallowed', () => {
  test('the decision produces a quarantine JOB (quarantine_fix + quarantineJobId), not a bare main_red record', async () => {
    const { world, args, calls } = quarantineCase();
    const result = await neverBlockSettle.settle(args);

    // The quarantine ran: `executeDecision` reached its `decision.action === 'quarantine'` arm.
    assert.strictEqual(result.action, 'quarantine');
    assert.strictEqual(result.decision, 'quarantined');
    assert.strictEqual(result.job, 'job-quarantine', 'the red is quarantined — a JOB, never `null`');
    assert.strictEqual(calls.quarantine, 1, 'the real executor was called exactly once');
    assert.strictEqual(calls.buildRevert, 0, 'a quarantine is append-only — nothing is reverted');
    assert.strictEqual(calls.enqueueRevert, 0);

    // ONE red, ONE owner: a `quarantine_fix` request carrying the job — and NO `main_red`/
    // `milestone_deferred` deferral record with `quarantineJobId:null`.
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, `exactly one record: ${JSON.stringify(requests)}`);
    const [request] = requests;
    assert.strictEqual(request.kind, 'quarantine_fix');
    assert.strictEqual(request.quarantineJobId, 'job-quarantine');
    assert.strictEqual(request.id, result.fixRequest);
    assert.ok(
      !requests.some((row) => row.kind === 'main_red' && row.reason === 'milestone_deferred'),
      `the deferral record must not be written for a quarantined red: ${JSON.stringify(requests)}`,
    );

    // The row reports the executed action AND stays truthful about the deferral: `deferred` is NOT set,
    // because something WAS executed on main.
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'quarantine');
    assert.strictEqual(rows[0].reason, 'quarantined');
    assert.strictEqual(rows[0].job, 'job-quarantine');
    assert.strictEqual(rows[0].fixRequest, request.id);
    assert.strictEqual(rows[0].deferred, undefined, 'a row that executed a quarantine is not a deferral');
  });
});

describe('the replay: a red at a non-tip milestone still writes its record', () => {
  test('one fix-request naming EVERY identity of the red, kind main_red, reason milestone_deferred', async () => {
    const { world, args } = incidentCase();
    const result = await neverBlockSettle.settle(args);

    // The deferral still commits to `decide`'s action and takes NO side effect on main...
    assert.strictEqual(result.action, 'revert');
    assert.strictEqual(result.decision, 'single_member');
    assert.strictEqual(result.job, null, 'the deferral enqueues no job');

    // ...and the RECORD is what this fix adds: `fixRequestId` is no longer null (the pre-fix bug).
    assert.ok(result.fixRequest, `a deferred red must name its record, got ${JSON.stringify(result.fixRequest)}`);

    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, `exactly one record: ${JSON.stringify(requests)}`);
    const [request] = requests;
    assert.strictEqual(request.kind, 'main_red');
    assert.strictEqual(request.reason, 'milestone_deferred');
    assert.strictEqual(request.id, result.fixRequest);
    assert.deepStrictEqual(
      [...new Set(request.units.map((unit) => unit.file))].sort(),
      [...IDENTITY_FILES].sort(),
      'the record names every identity of the red',
    );
    assert.strictEqual(request.verifierTip, args.due.tip);

    // The durable row keeps the committed decision and is marked as the deferral it is.
    const rows = metricLines(world).filter((line) => line.event === 'never_block');
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].action, 'revert');
    assert.strictEqual(rows[0].reason, 'single_member');
    assert.strictEqual(rows[0].fixRequest, request.id, 'the row and the record name the same id');
    assert.strictEqual(rows[0].job, null);
    assert.strictEqual(rows[0].deferred, true);
    assert.deepStrictEqual(rows[0].milestone, INCIDENT_MILESTONE);
  });

  test('the same deferred red twice writes ONE file (idempotent by id)', async () => {
    const { world, args } = incidentCase();
    await neverBlockSettle.settle(args);
    const [first] = await fixRequest.readFixRequests(landingDir(world));

    const second = await neverBlockSettle.settle(args);
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.strictEqual(requests.length, 1, `a repeated deferral must not duplicate the record: ${JSON.stringify(requests)}`);
    assert.strictEqual(requests[0].id, first.id);
    // `writeFixRequest`'s existing idempotency (`fix-request.js:286-292`): an OPEN record on the same
    // (kind, units) and tip is re-found, not rewritten — so the record's own createdAt is untouched.
    assert.strictEqual(requests[0].createdAt, first.createdAt, 'the open record is re-found, never rewritten');
    assert.strictEqual(second.fixRequest, first.id);
  });

  test('the deferral itself reverts, quarantines, regenerates and records NOTHING', async () => {
    const { calls, args, world } = incidentCase();
    const result = await neverBlockSettle.settle(args);

    assert.deepStrictEqual(calls, {
      buildRevert: 0, enqueueRevert: 0, quarantine: 0, regenerate: 0, record: 0, advisory: 0,
    }, 'no main-side effect and no member record may be taken by a deferral');

    // Nothing was scheduled: the record is the ONLY artifact, and it is a `main_red` (main's debt, no
    // automatic change), never a quarantine/revert/fix plan that could be acted on.
    const requests = await fixRequest.readFixRequests(landingDir(world));
    assert.deepStrictEqual(requests.map((request) => request.kind), ['main_red']);
    assert.strictEqual(result.action, 'revert', 'the ROW still says what `decide` committed to');
    assert.strictEqual(result.job, null);
  });

  test('the IN-FLIGHT arm of the deferral writes the record too (the honest hold was silent)', async () => {
    // With an automatic action in flight the milestone branch answers `hold`/`milestone_red`,
    // and it too wrote no record. The record rule makes no exception for an honest hold — the red still has an owner.
    const { args } = incidentCase();
    args.actionInFlight = true;
    const result = await neverBlockSettle.settle(args);

    assert.strictEqual(result.action, 'hold');
    assert.strictEqual(result.decision, 'milestone_red');
    assert.ok(result.fixRequest, 'an in-flight deferral writes its record as well');
    const requests = await fixRequest.readFixRequests(args.ctx.root);
    assert.strictEqual(requests.length, 1, JSON.stringify(requests));
    assert.strictEqual(requests[0].reason, 'milestone_deferred');
  });
});
