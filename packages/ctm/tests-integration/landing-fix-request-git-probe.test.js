'use strict';

// (tier placement): the ONE case that drives the DEFAULT probe end to end —
// `readFixProof` -> `git merge-base --is-ancestor` — needs a real scratch repository and a child
// `git`, so it lives in the integration tier. It was moved here verbatim from
// `tests/landing-fix-request.test.js`, which injects `isAncestor` for every remaining case and
// must stay a unit file (a bare `require('child_process')` is what made it classify as
// integration). The spawn is sanitized with `sanitizedGitEnv()` so a leaked GIT_DIR/GIT_WORK_TREE
// in the ambient env can never point these `git init`/`commit` calls at the real repository.

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const fixRequest = require('../lib/landing/fix-request');
const { sanitizedGitEnv } = require('../../../tools/git-test-env.js');
const { createWorldRegistry } = require('../tests/helpers/landing-world');

const { mkTmp, cleanup } = createWorldRegistry();

after(async () => {
  await cleanup();
});

function root() {
  return mkTmp('fix-request-probe-');
}

// One `{event:'verify'}` metrics row, exactly the shape `stats.readMetrics` hands back: the writer is
// `merge-first.js` (`tip` + `identities`), and the day file is name-sorted.
function writeVerifyRow(dir, row) {
  const file = path.join(dir, 'metrics', `${String(row.at).slice(0, 10)}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

test('readFixProof defaults to `git merge-base --is-ancestor` (the real probe)', async () => {
  // A real scratch repository: base -> fix -> tip, so `fix` IS an ancestor of `tip`.
  const repo = root();
  const gitRun = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: sanitizedGitEnv(process.env) });
  assert.strictEqual(gitRun(['init', '-q', '.']).status, 0, 'git init');
  const commit = (message) => {
    assert.strictEqual(gitRun(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', message]).status, 0, message);
    return gitRun(['rev-parse', 'HEAD']).stdout.trim();
  };
  commit('base');
  const fix = commit('fix');
  const tip = commit('tip');
  // The landing root lives where production puts it: `<common dir>/landing`.
  const landing = path.join(repo, '.git', 'landing');
  writeVerifyRow(landing, { event: 'verify', at: '2026-11-19T12:00:00.000Z', target: 'main', tip, verdict: 'PASS', identities: [] });
  const proof = await fixRequest.readFixProof(landing, { units: [{ identityKey: 'k' }] }, { fixCommit: fix });
  assert.deepStrictEqual(proof, { identities: ['k'], red: [], tip, at: '2026-11-19T12:00:00.000Z', verdict: 'PASS' });
  // A commit the repository does not contain is never "contained": the proof is simply absent.
  const absent = await fixRequest.readFixProof(landing, { units: [{ identityKey: 'k' }] }, { fixCommit: 'f'.repeat(40) });
  assert.strictEqual(absent.tip, null, 'an unknown commit proves nothing');
});

// ---------------------------------------------------------------------------------------------------
// Folded from tests-integration/landing-publication-hold.test.js.
// The block scopes the folded top-level declarations so they cannot collide with this file's;
// test()/describe()/after() calls inside the block still register against this file's root suite.
// ---------------------------------------------------------------------------------------------------
{

'use strict';
// @test-inputs: ../bin/land.js ../lib/landing/publication-hold-cli.js ../lib/landing/publication-hold-queue.js ../lib/landing/publication-hold-ledger.js ../lib/landing/hold-ledger-cli.js ../lib/landing/forward-op.js ../lib/program/hold-propagate.js ../lib/landing/forward.js ../lib/landing/forward-program.js ../lib/program/lane-marker.js ../lib/landing/submit.js ../lib/program/publication-hold.js ../lib/landing/unaccounted-alarm.js ../lib/api/program-publication-hold.js ../lib/program/hold-reseed.js ../lib/hub-bridge-relay-ops.js ../lib/landing/batch-runner.js ../lib/landing/batch-runner/parts/01-fast-path.js ../lib/storage/program-store.js

// The END-TO-END
// proof that the publication-hold guard is wired into the REAL `bin/land.js` CLI — the layer a human,
// a hook or a script reaches without ever passing through the landing route (`lib/api/landing.js`).
//
// Everything runs in a scratch world under os.tmpdir(): a BARE origin plus a clone, built the way
// tests-integration/landing-sync.test/parts/01-mk-tmp.js builds one, with the committed `.ctm.json`
// carrying `landing.publish = {remote, branch, auto:true}` — the policy behind "the queue
// auto-publishes". The lane identity is the marker lib/program/lane-marker.js writes into the
// submitting worktree's OWN git dir (`<git dir>/ctm-program-lane.json`); the CLI guard reads it
// from there with no hub call, no db and no port.
//
// The cases:
//  a held lane is refused with `program_publication_held` — no job, no queue, origin unmoved;
//  the hold released, the same lane lands and PUBLISHES (origin advances);
//  the server's `CTM_LANDING_PUBLICATION_ADMISSION` pair admits a held lane and rides
//          the job record; a pair naming ANOTHER program is still refused;
//  a held lane whose target queue does NOT auto-publish submits as it always did;
//  a worktree with no lane marker at all is untouched (the fail-safe direction).
//
// The cases drive the QUEUE-side half through the real `land run` CLI:
//  a job queued BEFORE the hold stays `queued` and origin never moves;
//  the hold released, the very next pass lands it and origin advances;
//  a job carrying a `publicationAdmission` is selected despite the hold;
//  the hold never blocks another lane;
//  a held-only queue is IDLE: `run --once` exits 0 at once and leaves no runner lease.
//
// Tier: integration. Every case spawns `bin/land.js` as a child; the gate is the file sentinel
// (tests-integration/fixtures/landing/gate-sentinel.sh), never this repository's own suite.

const { test, describe, afterEach, after } = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('fs');
const path = require('path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { writeLaneMarker } = require('../lib/program/lane-marker');
const { laneHoldOf } = require('../lib/landing/publication-hold-cli');
const { NEXT_STEP } = require('../lib/program/publication-hold');
const unaccountedAlarm = require('../lib/landing/unaccounted-alarm');

const {
  SENTINEL, IDENTITY, mkTmp, runOk, makeBranch, addWorktree, landSync, payloadOf,
  waitUntil, jobs, jobById, queueOrder, refusalRows, killChildren, cleanup,
  holdLease, leasePathOf, landingDir, sentinelPath, releaseGates, gateCount, waitTerminal,
  startLand, recordProofFor, landEnv, seedJob,
} = createWorldRegistry();

// The landing-root LEDGER the runner reads for a PROGRAM-STAMPED job, the pure
// predicate (so a case can name the exact wait reason), and the mirror packet builder the two-machine
// world drives by hand (no CTM, no hub, no port).
const { publicationHoldReason, releaseLeaseExpired, RELEASE_LEASE_MS } = require('../lib/landing/publication-hold-queue');
const { writeHoldEntry, readHoldLedger, LEDGER_FILENAME } = require('../lib/landing/publication-hold-ledger');
const forward = require('../lib/landing/forward');
const { loadTargetLandingConfig } = require('../lib/landing/config');
// The hub op's receiver half (driven directly, with an injected link identity) and the sender
// half the home box's CTM runs.
const forwardOp = require('../lib/landing/forward-op');
const holdPropagate = require('../lib/program/hold-propagate');

const PROGRAM = 'prg_0123456789abcdef';
const TICKET = 'lane_0123456789abcdef';
const LANE_BRANCH = 'lane-one-abc123';
const ADMISSION_ENV = 'CTM_LANDING_PUBLICATION_ADMISSION';
const HELD = { held: true, at: '2026-11-24T00:00:00.000Z', reason: 'release freeze' };

// The one env every child needs beyond `landEnv`'s own: the restart scheduler is suppressed. Its
// subject is a scratch repository (lib/fleet-update.js refuses a foreign repo), and this keeps a
// landing case from ever reaching for a real CTM whatever the host's own state is.
const CHILD_ENV = { LAND_SYNC_NO_RESTART: '1' };

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

function configure(dir) {
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
}

// --- the scratch world -----------------------------------------------------------------------------

// A bare `origin.git`, the seed commit that carries the landing policy, and the submitting clone.
// `opts.publish` overrides the publish block; `opts.publish === null` means no `landing.publish` key
// at all (the rule's other half).
function mkHoldWorld(opts = {}) {
  const dir = mkTmp('landing-hold-');
  const origin = path.join(dir, 'origin.git');
  runOk(dir, ['init', '-q', '--bare', '-b', 'main', origin]);

  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(sentinelDir);
  // The gate's runner-pid walk stops at the process that owns the world (gate-sentinel.sh#stop-pid).
  fs.writeFileSync(path.join(sentinelDir, 'stop-pid'), `${process.pid}\n`);

  const seed = path.join(dir, 'seed');
  runOk(dir, ['clone', '-q', origin, seed]);
  configure(seed);
  fs.writeFileSync(path.join(seed, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktrees/\n');
  const landing = {
    target: 'main',
    mode: 'serial',
    guard: false,
    gates: [{ name: 'sentinel', run: `/bin/sh ${SENTINEL}`, timeoutSeconds: 60 }],
    ...(opts.publish === null ? {} : { publish: { remote: 'origin', branch: 'main', auto: true, ...(opts.publish || {}) } }),
  };
  fs.writeFileSync(path.join(seed, '.ctm.json'), `${JSON.stringify({ landing }, null, 2)}\n`);
  runOk(seed, ['add', '-A']);
  runOk(seed, ['commit', '-qm', 'seed']);
  runOk(seed, ['push', '-q', 'origin', 'main']);

  const repo = path.join(dir, 'repo');
  runOk(dir, ['clone', '-q', origin, repo]);
  configure(repo);
  return { dir, origin, sentinelDir, seed, repo, base: runOk(origin, ['rev-parse', 'main']).trim() };
}

function originTip(world) {
  return runOk(world.origin, ['rev-parse', 'main']).trim();
}

// A lane worktree: the branch, its commit and (optionally) the marker the lane's own creation writes.
async function laneWorktree(world, { branch = LANE_BRANCH, file = 'lane.txt', hold } = {}) {
  makeBranch(world.repo, branch, { [file]: `${branch}\n` }, `${branch}: a file`);
  const wt = addWorktree(world.repo, path.join(world.dir, `wt-${branch}`), branch);
  if (hold !== undefined) {
    await writeLaneMarker({ worktreePath: wt, programId: PROGRAM, ticketId: TICKET, branch, publicationHold: hold });
  }
  return wt;
}

function submit(world, cwd, extra) {
  return landSync(world, cwd, ['submit', '--json'], { ...CHILD_ENV, ...(extra || {}) });
}

function waitJob(world, cwd, jobId) {
  return landSync(world, cwd, ['wait', jobId], CHILD_ENV);
}

// -----------------------------------------------------------------------------------------

// A job that was ALREADY queued when the program's publication hold was set must not be
// selected into a train — and so must not reach origin — until the hold is released. The submit-time
// guards never see this job: it was written while the lane was NOT held.
//
// How the "queued before the hold" state is built deterministically: the helper's `holdLease` writes a
// lease held by a LIVE pid (this test process), so `land submit` reports `runner: 'other'`, starts no
// detached runner, and the job it writes stays `queued` (tests/helpers/landing-world.js#holdLease —
// the documented way to observe a queued job before any runner looks). The marker is then rewritten
// held, the lease is dropped, and a real `land run --once` pass is the observation.

function releaseLease(world) {
  fs.rmSync(leasePathOf(world), { force: true });
}

/** Queue a job on `cwd`'s lane and leave it `queued` (no detached runner). */
function queueJob(world, cwd, extra) {
  holdLease(world);
  const submitted = landSync(world, cwd, ['submit', '--json'], { ...CHILD_ENV, ...(extra || {}) });
  assert.strictEqual(submitted.status, 0, `${submitted.stdout}${submitted.stderr}`);
  return payloadOf(submitted).jobId;
}

describe('a job queued before the publication hold does not land until it is released', () => {
  test('the hold set after the job was queued keeps it `queued` and origin unmoved', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { branch: LANE_BRANCH, file: 'lane.txt' });
    const jobId = queueJob(world, wt);
    assert.strictEqual(jobById(world, jobId).state, 'queued');
    assert.strictEqual(jobById(world, jobId).submittedBy.cwd, wt, 'the job names its lane worktree');

    // The EM sets the hold on the lane marker AFTER the job is queued.
    await writeLaneMarker({ worktreePath: wt, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, publicationHold: HELD });
    assert.equal((await laneHoldOf(wt, LANE_BRANCH)).held, true);

    releaseLease(world);
    const ran = landSync(world, world.repo, ['run', '--once'], CHILD_ENV);
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);

    assert.strictEqual(jobById(world, jobId).state, 'queued', 'a publication-held job is never selected into a train');
    assert.strictEqual(originTip(world), world.base, 'origin never moved');
  });

  test('released, the very next runner pass lands it and origin advances', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { branch: LANE_BRANCH, file: 'lane.txt' });
    const jobId = queueJob(world, wt);
    await writeLaneMarker({ worktreePath: wt, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, publicationHold: HELD });
    releaseLease(world);

    const blocked = landSync(world, world.repo, ['run', '--once'], CHILD_ENV);
    assert.strictEqual(blocked.status, 0, `${blocked.stdout}${blocked.stderr}`);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'held while the marker says so');

    // The EM releases the hold — the marker is rewritten and the key is GONE, never `{held:false}`.
    await writeLaneMarker({ worktreePath: wt, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });
    assert.equal((await laneHoldOf(wt, LANE_BRANCH)).held, false);

    const ran = landSync(world, world.repo, ['run', '--once'], CHILD_ENV);
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.strictEqual(jobById(world, jobId).state, 'landed', 'the release lets the next pass select it');
    await waitUntil(() => originTip(world) !== world.base, 120000, 'origin to advance after the release');
    assert.strictEqual(originTip(world), jobById(world, jobId).tip);
  });

  test('a job carrying a publicationAdmission is selected despite the hold', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { branch: LANE_BRANCH, hold: HELD });
    holdLease(world);
    const admitted = landSync(world, wt, ['submit', '--json'], {
      ...CHILD_ENV,
      [ADMISSION_ENV]: JSON.stringify({ kind: 'grant', grantId: 'grant-6c', standing: true, programId: PROGRAM }),
    });
    assert.strictEqual(admitted.status, 0, `${admitted.stdout}${admitted.stderr}`);
    const jobId = payloadOf(admitted).jobId;
    assert.strictEqual(jobById(world, jobId).publicationAdmission.grantId, 'grant-6c');

    releaseLease(world);
    const ran = landSync(world, world.repo, ['run', '--once'], CHILD_ENV);
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.strictEqual(jobById(world, jobId).state, 'landed', 'an admitted job is never held back');
  });

  test('the hold never blocks another lane — a non-held job still lands', async () => {
    const world = mkHoldWorld();
    const heldWt = await laneWorktree(world, { branch: 'lane-held-6d', file: 'held.txt' });
    const freeWt = await laneWorktree(world, { branch: 'lane-free-6d', file: 'free.txt' });

    holdLease(world);
    const heldJob = payloadOf(landSync(world, heldWt, ['submit', '--json'], CHILD_ENV)).jobId;
    const freeJob = payloadOf(landSync(world, freeWt, ['submit', '--json'], CHILD_ENV)).jobId;
    await writeLaneMarker({ worktreePath: heldWt, programId: PROGRAM, ticketId: TICKET, branch: 'lane-held-6d', publicationHold: HELD });
    releaseLease(world);

    // One pass takes the free lane's job (the held one is never drawn); a second finds nothing left.
    const first = landSync(world, world.repo, ['run', '--once'], CHILD_ENV);
    assert.strictEqual(first.status, 0, `${first.stdout}${first.stderr}`);
    const second = landSync(world, world.repo, ['run', '--once'], CHILD_ENV);
    assert.strictEqual(second.status, 0, `${second.stdout}${second.stderr}`);

    assert.strictEqual(jobById(world, freeJob).state, 'landed', 'the non-held lane is served');
    assert.strictEqual(jobById(world, heldJob).state, 'queued', 'the held lane is the only job the hold stops');
    await waitUntil(() => originTip(world) !== world.base, 120000, 'origin to advance for the free lane');
    assert.strictEqual(originTip(world), jobById(world, freeJob).tip);
  });

  // the NO-SPIN half: a queue whose ONLY queued job is publication-held must behave like
  // an IDLE queue. The pass draws nothing, releases the lease and exits — no busy loop, no repeated wake,
  // no runner left holding a lease against a queue it will never draw from.
  test('a held-only queue is idle — `run --once` exits 0 at once, the job stays `queued`, no lease remains', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { branch: LANE_BRANCH, file: 'lane.txt' });
    const jobId = queueJob(world, wt);
    await writeLaneMarker({ worktreePath: wt, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, publicationHold: HELD });
    releaseLease(world);

    const ran = landSync(world, world.repo, ['run', '--once'], CHILD_ENV);

    // "Promptly" is proved STRUCTURALLY, never with a wall-clock bound (a duration bound in a
    // test is a load verdict): `landSync` is a `spawnSync` with no timeout, so a pass that spun on a
    // queue it cannot draw from would never reach the next line at all, and the file's own hang guard
    // would name it. What comes back is the idle verdict.
    assert.strictEqual(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'the held job is still queued, untouched');
    assert.strictEqual(queueOrder(world).includes(jobId), true, 'and still holds its place in `order`');
    assert.strictEqual(originTip(world), world.base, 'origin never moved');
    assert.strictEqual(fs.existsSync(leasePathOf(world)), false, 'the idle pass left no runner lease behind');
  });

  // the ALARM half (ORDER_WITHOUT_RUNNER): a held-only queue is IDLE
  // work, not STRANDED work. `order` is non-empty and no runner holds the lease — the exact shape the
  // stranded-work alarm fires on — but the hold is WHY nothing is drawing it, so nothing is wrong.
  test('a held-only queue raises no stranded-work alarm, and the release re-arms it', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { branch: LANE_BRANCH, file: 'lane.txt' });
    const jobId = queueJob(world, wt);
    await writeLaneMarker({ worktreePath: wt, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH, publicationHold: HELD });
    releaseLease(world);
    const root = landingDir(world);

    // The held-job read is the one async half; from there the alarm's decision is pure.
    const heldIds = await unaccountedAlarm.readPublicationHeldIds(root);
    assert.deepEqual(heldIds, [jobId], 'the queued job is the one the hold covers');

    const heldFacts = unaccountedAlarm.readUnaccountedFacts(root, Date.now(), { publicationHeldIds: heldIds });
    assert.strictEqual(heldFacts.orderDepth, 1, 'the queue really does hold work');
    assert.strictEqual(heldFacts.heldOrderDepth, 1, 'and the hold covers all of it');
    assert.strictEqual(heldFacts.runnerLive, false, 'and no runner is drawing it');
    assert.strictEqual(
      unaccountedAlarm.unaccountedAlarm({ ...heldFacts, role: 'integrator', box: 'box-a' }),
      null,
      'an idle, held queue is not stranded work',
    );

    // NEGATIVE CONTROL: the EM releases the hold (the key is GONE) and the very same box, with the
    // very same empty `runner/`, is stranded work again — the alarm was suppressed by the hold, not lost.
    await writeLaneMarker({ worktreePath: wt, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });
    const releasedIds = await unaccountedAlarm.readPublicationHeldIds(root);
    assert.deepEqual(releasedIds, [], 'nothing is held once the marker is rewritten');
    const releasedFacts = unaccountedAlarm.readUnaccountedFacts(root, Date.now(), { publicationHeldIds: releasedIds });
    assert.deepEqual(
      unaccountedAlarm.unaccountedAlarm({ ...releasedFacts, role: 'integrator', box: 'box-a' }).reasons,
      ['order-without-runner'],
      'the release makes the same queue alarm again',
    );
  });
});

// ----------------------------------------------------------------------------------------

describe('the publication-hold guard on the real `land submit` CLI', () => {
  test('a held lane is refused before anything is written — no job, no queue move, origin unmoved', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { hold: HELD });
    // The marker really is the one the CLI guard reads, read back through the guard's own reader.
    assert.deepStrictEqual((await laneHoldOf(wt, LANE_BRANCH)).publicationHold, {
      held: true, at: HELD.at, reason: HELD.reason,
    });

    const refused = submit(world, wt);
    assert.strictEqual(refused.status, 1, `expected the typed refusal: ${refused.stdout}${refused.stderr}`);
    const payload = payloadOf(refused);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error.code, 'program_publication_held');
    assert.strictEqual(payload.error.next_step, NEXT_STEP);
    assert.match(payload.error.message, new RegExp(PROGRAM));
    assert.match(payload.error.message, /origin\/main/);

    assert.deepStrictEqual(jobs(world), [], 'the refusal wrote no job record');
    assert.deepStrictEqual(queueOrder(world), [], 'the refusal never enqueued');
    assert.deepStrictEqual(refusalRows(world), [], 'the refusal precedes the metrics writer');
    assert.strictEqual(originTip(world), world.base, 'origin never moved');

    // A runner pass over the (empty) queue changes nothing: there is nothing to take.
    const ran = landSync(world, world.repo, ['run', '--once'], CHILD_ENV);
    assert.strictEqual(ran.status, 0, ran.stderr);
    assert.deepStrictEqual(jobs(world), []);
    assert.strictEqual(originTip(world), world.base);
  });

  test('the hold released, the same lane lands and the queue publishes it', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { hold: HELD });
    // The EM releases the hold: the marker is rewritten and the key is GONE — never `{held:false}`.
    await writeLaneMarker({ worktreePath: wt, programId: PROGRAM, ticketId: TICKET, branch: LANE_BRANCH });
    assert.equal((await laneHoldOf(wt, LANE_BRANCH)).held, false);

    const submitted = submit(world, wt);
    assert.strictEqual(submitted.status, 0, `${submitted.stdout}${submitted.stderr}`);
    const jobId = payloadOf(submitted).jobId;

    const waited = waitJob(world, wt, jobId);
    assert.strictEqual(waited.status, 0, `${waited.stdout}${waited.stderr}`);
    assert.strictEqual(jobById(world, jobId).state, 'landed');
    // No admission was needed, so the job record carries no `publicationAdmission`.
    assert.strictEqual('publicationAdmission' in jobById(world, jobId), false);

    await waitUntil(() => originTip(world) !== world.base, 120000, 'origin to catch up with the landing');
    assert.strictEqual(originTip(world), jobById(world, jobId).tip, 'origin/main is the landed tip');
  });

  test('the server admission pair admits a held lane and a foreign pair does not', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { hold: HELD });

    const admittedEnv = {
      [ADMISSION_ENV]: JSON.stringify({ kind: 'grant', grantId: 'grant-1', standing: true, programId: PROGRAM }),
    };
    const submitted = submit(world, wt, admittedEnv);
    assert.strictEqual(submitted.status, 0, `${submitted.stdout}${submitted.stderr}`);
    const jobId = payloadOf(submitted).jobId;
    const record = jobById(world, jobId).publicationAdmission;
    assert.strictEqual(record.kind, 'grant');
    assert.strictEqual(record.grantId, 'grant-1');
    assert.strictEqual(record.standing, true);
    assert.strictEqual(record.programId, PROGRAM);
    assert.ok(!Number.isNaN(Date.parse(record.at)), `the admission carries an ISO \`at\`: ${JSON.stringify(record)}`);

    const waited = waitJob(world, wt, jobId);
    assert.strictEqual(waited.status, 0, `${waited.stdout}${waited.stderr}`);
    assert.strictEqual(jobById(world, jobId).state, 'landed');

    // The pair is believed only when it names THIS lane's program: one for another program is refused
    // exactly like no admission at all — the CLI never invents a lane's own authority.
    const other = mkHoldWorld();
    const otherWt = await laneWorktree(other, { hold: HELD });
    const foreign = submit(other, otherWt, {
      [ADMISSION_ENV]: JSON.stringify({ kind: 'grant', grantId: 'grant-2', standing: false, programId: 'prg_other' }),
    });
    assert.strictEqual(foreign.status, 1, `${foreign.stdout}${foreign.stderr}`);
    assert.strictEqual(payloadOf(foreign).error.code, 'program_publication_held');
    assert.deepStrictEqual(jobs(other), []);
  });

  test('a held lane whose target queue does not auto-publish submits as it always did', async () => {
    const world = mkHoldWorld({ publish: { auto: false } });
    const wt = await laneWorktree(world, { hold: HELD });

    const submitted = submit(world, wt);
    assert.strictEqual(submitted.status, 0, `${submitted.stdout}${submitted.stderr}`);
    const jobId = payloadOf(submitted).jobId;
    const waited = waitJob(world, wt, jobId);
    assert.strictEqual(waited.status, 0, `${waited.stdout}${waited.stderr}`);
    assert.strictEqual(jobById(world, jobId).state, 'landed', 'the landing itself is unchanged');
    assert.strictEqual(originTip(world), world.base, '`auto:false` never publishes — and never holds');
  });

  test('a worktree with no lane marker is untouched', async () => {
    const world = mkHoldWorld();
    const wt = await laneWorktree(world, { branch: 'plain-branch', file: 'plain.txt' });
    assert.equal(await laneHoldOf(wt, 'plain-branch'), null, 'no marker, no lane');

    const submitted = submit(world, wt);
    assert.strictEqual(submitted.status, 0, `${submitted.stdout}${submitted.stderr}`);
    const jobId = payloadOf(submitted).jobId;
    assert.strictEqual('publicationAdmission' in jobById(world, jobId), false);

    const waited = waitJob(world, wt, jobId);
    assert.strictEqual(waited.status, 0, `${waited.stdout}${waited.stderr}`);
    assert.strictEqual(jobById(world, jobId).state, 'landed');
    await waitUntil(() => originTip(world) !== world.base, 120000, 'origin to catch up with the landing');
  });
});

// The two-machine world (box I = integrator clone, box M = mirror clone) -------------------

// a program-stamped job carries no lane marker on the box that QUEUES it (a program
// batch runs from the integrator's own checkout; a forwarded job is queued into the integrator's root
// from another machine). Its hold therefore lives in the LANDING-ROOT LEDGER
// (`<landing root>/program-publication-holds.json`), which the runner reads once per pass.
//
// The world is two clones of one bare origin. `world.repo` is box I, so the shared queue readers
// (`jobs`/`jobById`/`landingDir`/`holdLease`) all read box I's landing root; box M is reached by its
// own path. Nothing starts CTM, the hub or a port.
function mkTwoBoxWorld() {
  const dir = mkTmp('landing-hold-2box-');
  const origin = path.join(dir, 'origin.git');
  runOk(dir, ['init', '-q', '--bare', '-b', 'main', origin]);

  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(sentinelDir);
  fs.writeFileSync(path.join(sentinelDir, 'stop-pid'), `${process.pid}\n`);

  const seed = path.join(dir, 'seed');
  runOk(dir, ['clone', '-q', origin, seed]);
  configure(seed);
  fs.writeFileSync(path.join(seed, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(seed, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'sentinel', run: `/bin/sh ${SENTINEL}`, timeoutSeconds: 60 }],
      publish: { remote: 'origin', branch: 'main', auto: true },
    },
  }, null, 2)}\n`);
  runOk(seed, ['add', '-A']);
  runOk(seed, ['commit', '-qm', 'seed']);
  runOk(seed, ['push', '-q', 'origin', 'main']);

  const clone = (name) => {
    const target = path.join(dir, name);
    runOk(dir, ['clone', '-q', origin, target]);
    configure(target);
    return target;
  };
  const boxI = clone('box-i'); // the integrator: its own queue, its own landing root
  const boxM = clone('box-m'); // the mirror: holds the lane worktree the forward comes from
  return {
    dir, origin, sentinelDir, seed, base: runOk(origin, ['rev-parse', 'main']).trim(),
    repo: boxI, boxI, boxM,
    iRoot: path.join(boxI, '.git', 'landing'),
    mRoot: path.join(boxM, '.git', 'landing'),
  };
}

/** Box I's target branch (`main`) — the local ref the runner fast-forwards. */
function iTarget(world) {
  return runOk(world.boxI, ['rev-parse', 'main']).trim();
}

/** The bare origin's `main` — the ref the auto-publish pushes to. */
function iOrigin(world) {
  return runOk(world.origin, ['rev-parse', 'main']).trim();
}

function ledgerFile(world) {
  return path.join(world.iRoot, LEDGER_FILENAME);
}

/*Hold ledger is CTM's to write; a case writes it here the way the hold route would. */
function setLedger(world, programId, entry) {
  return writeHoldEntry(world.iRoot, programId, entry);
}

/** Per-case evidence: box I's target `main` sha beside the origin's. */
function printShas(t, world, label) {
  t.diagnostic(`${label}: box-I main=${iTarget(world)} origin/main=${iOrigin(world)} (base=${world.base})`);
}

// The program-stamped job path: `bin/land.js submit --branch program-batch/<id>` from box I's own
// checkout, exactly what lib/program/batch-verdict.js#landSubmit runs, with the program handed down as
// `CTM_LANDING_PROGRAM`. The lease is held across the submit so the job stays `queued` and the
// pass under test is the only thing that can draw it.
function submitBatch(world, branch, extra) {
  holdLease(world);
  const res = landSync(world, world.boxI, ['submit', '--branch', branch, '--json'], {
    ...CHILD_ENV, CTM_LANDING_PROGRAM: JSON.stringify({ id: PROGRAM }), ...(extra || {}),
  });
  releaseLease(world);
  assert.strictEqual(res.status, 0, `land submit --branch ${branch} failed: ${res.stdout}${res.stderr}`);
  return payloadOf(res).jobId;
}

/** Rewrite one field on a queued job's record. */
function patchJob(world, id, fields) {
  const file = path.join(landingDir(world), 'jobs', `${id}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, `${JSON.stringify({ ...record, ...fields }, null, 2)}\n`, 'utf8');
}

function runOnce(world) {
  const res = landSync(world, world.boxI, ['run', '--once'], CHILD_ENV);
  assert.strictEqual(res.status, 0, `land run --once failed: ${res.stdout}${res.stderr}`);
  return res;
}

describe('the publication hold on a program-stamped job (a batch or a forwarded hand-in)', () => {
  test('a batch job is HELD by the ledger — it stays queued and neither target nor origin moves', async (t) => {
    const world = mkTwoBoxWorld();
    makeBranch(world.boxI, 'program-batch/b_7a', { 'batch-a.txt': 'a\n' }, 'batch a');
    const jobId = submitBatch(world, 'program-batch/b_7a');
    assert.deepStrictEqual(jobById(world, jobId).program, { id: PROGRAM, ticketId: '' }, 'the batch env stamped the job');

    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });
    runOnce(world);

    assert.strictEqual(jobById(world, jobId).state, 'queued', 'a held program job is never selected');
    assert.strictEqual(iTarget(world), world.base, 'box I\'s main never moved');
    assert.strictEqual(iOrigin(world), world.base, 'origin never moved');
    printShas(t, world, 'batch held');
  });

  test('a hold set AFTER the hand-in waits; the release lands it and origin advances', async (t) => {
    const world = mkTwoBoxWorld();
    makeBranch(world.boxI, 'program-batch/b_7b', { 'batch-b.txt': 'b\n' }, 'batch b');
    await setLedger(world, PROGRAM, { held: false }); // known here, not held
    const jobId = submitBatch(world, 'program-batch/b_7b');

    // The EM sets the hold between the hand-in and the next runner pass.
    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'the flip before the pass holds it');
    assert.strictEqual(iOrigin(world), world.base);
    printShas(t, world, 'held after hand-in');

    //  Release is a rewrite, never a delete.
    await setLedger(world, PROGRAM, { held: false });
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'landed', 'the next pass selects it');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'origin to advance after the release');
    assert.strictEqual(iOrigin(world), jobById(world, jobId).tip);
    printShas(t, world, 'released');
  });

  test('a job forwarded from box M carries its program and the ledger holds it; the release lands it', async (t) => {
    const world = mkTwoBoxWorld();
    // Box M holds the lane worktree + marker; its own submit stamps `job.program`.
    makeBranch(world.boxM, 'lane-m-7c', { 'lane-m.txt': 'm\n' }, 'lane m');
    const wtM = addWorktree(world.boxM, path.join(world.dir, 'wt-m-7c'), 'lane-m-7c');
    await writeLaneMarker({ worktreePath: wtM, programId: PROGRAM, ticketId: TICKET, branch: 'lane-m-7c' });
    // Box M has its OWN landing root and its own lease: hold box M's so its submit records the job
    // without starting a runner there (a runner on box M would land the branch on box M's own main).
    const boxM = { repo: world.boxM, dir: world.dir, sentinelDir: world.sentinelDir };
    holdLease(boxM);
    const mirrorJob = payloadOf(landSync(world, wtM, ['submit', '--json'], CHILD_ENV)).jobId;
    releaseLease(boxM);
    const tip = runOk(world.boxM, ['rev-parse', 'lane-m-7c']).trim();
    // The author's own commit gate proof, so the packet carries one (`land record-proof`'s shape).
    recordProofFor(boxM, tip, world.base);
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(landingDir(boxM), 'jobs', `${mirrorJob}.json`), 'utf8')).program,
      { id: PROGRAM, ticketId: TICKET },
      'the mirror\'s job carries the program',
    );

    // The packet is built the way the mirror's sweep builds one — WITHOUT naming the program, so
    // `buildPacket` derives it from box M's own queue record (forward.js + forward-program.js).
    const packet = forward.buildPacket(world.boxM, loadTargetLandingConfig(world.boxM), {
      jobId: mirrorJob, base: world.base, tip, branch: 'lane-m-7c', session: 'sess-m-7c', boxId: 'box-m',
    });
    assert.deepStrictEqual(packet.meta.program, { id: PROGRAM, ticketId: TICKET }, 'the packet metadata carries the program');

    // The import runs ON box I, exactly as the `landing.forward` op runs it.
    holdLease(world);
    const imported = landSync(world, world.boxI, [
      'import', '--repo', world.boxI, '--bundle', packet.bundlePath, '--proofs', packet.packetPath, '--from', 'box-m', '--json',
    ], CHILD_ENV);
    releaseLease(world);
    assert.strictEqual(imported.status, 0, `land import failed: ${imported.stdout}${imported.stderr}`);
    const jobId = payloadOf(imported).jobId;
    assert.deepStrictEqual(jobById(world, jobId).program, { id: PROGRAM, ticketId: TICKET }, 'the imported job is stamped from the packet');

    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'the forwarded job is held by box I\'s ledger');
    assert.strictEqual(iOrigin(world), world.base);
    printShas(t, world, 'forwarded, held');

    await setLedger(world, PROGRAM, { held: false });
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'landed');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'origin to advance after the release');
    printShas(t, world, 'forwarded, released');
  });

  // The OTHER forward shape: the PRODUCTION mirror path builds the packet WITH
  // the program named (lib/landing/forward.js:1204 passes `program: programOfJob(job)` from the record in
  // hand). This case drives that shape and asserts the imported job carries the program and is held by the
  // ledger — the normal path, where the queue-derivation fallback above is never needed.
  test('a packet built WITH the program in its meta (the production mirror path) imports stamped and held', async (t) => {
    const world = mkTwoBoxWorld();
    makeBranch(world.boxM, 'lane-m-7c2', { 'lane-m2.txt': 'm2\n' }, 'lane m2');
    const wtM = addWorktree(world.boxM, path.join(world.dir, 'wt-m-7c2'), 'lane-m-7c2');
    await writeLaneMarker({ worktreePath: wtM, programId: PROGRAM, ticketId: TICKET, branch: 'lane-m-7c2' });
    const boxM = { repo: world.boxM, dir: world.dir, sentinelDir: world.sentinelDir };
    holdLease(boxM);
    const mirrorJob = payloadOf(landSync(world, wtM, ['submit', '--json'], CHILD_ENV)).jobId;
    releaseLease(boxM);
    const tip = runOk(world.boxM, ['rev-parse', 'lane-m-7c2']).trim();
    recordProofFor(boxM, tip, world.base);

    // The production shape: the caller holds the record, so it NAMES the program in the packet meta.
    const packet = forward.buildPacket(world.boxM, loadTargetLandingConfig(world.boxM), {
      jobId: mirrorJob, base: world.base, tip, branch: 'lane-m-7c2', session: 'sess-m-7c2', boxId: 'box-m',
      program: { id: PROGRAM, ticketId: TICKET },
    });
    assert.deepStrictEqual(packet.meta.program, { id: PROGRAM, ticketId: TICKET }, 'the packet meta carries the named program');

    holdLease(world);
    const imported = landSync(world, world.boxI, [
      'import', '--repo', world.boxI, '--bundle', packet.bundlePath, '--proofs', packet.packetPath, '--from', 'box-m', '--json',
    ], CHILD_ENV);
    releaseLease(world);
    assert.strictEqual(imported.status, 0, `land import failed: ${imported.stdout}${imported.stderr}`);
    const jobId = payloadOf(imported).jobId;
    assert.deepStrictEqual(jobById(world, jobId).program, { id: PROGRAM, ticketId: TICKET }, 'the imported job is stamped from the named meta');

    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'the named-program forward is held by box I\'s ledger');
    assert.strictEqual(iOrigin(world), world.base);
    printShas(t, world, 'named meta, held');

    await setLedger(world, PROGRAM, { held: false });
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'landed');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'origin to advance after the release');
    printShas(t, world, 'named meta, released');
  });

  test('a program-stamped job with NO entry — and one with an UNREADABLE ledger — waits, `publication_hold_unverified`', async (t) => {
    const world = mkTwoBoxWorld();
    makeBranch(world.boxI, 'program-batch/b_7d', { 'batch-d.txt': 'd\n' }, 'batch d');
    const jobId = submitBatch(world, 'program-batch/b_7d');
    const config = loadTargetLandingConfig(world.boxI);

    assert.strictEqual(fs.existsSync(ledgerFile(world)), false, 'no ledger at all');
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'queued');
    assert.strictEqual(await publicationHoldReason(jobById(world, jobId), { config }), 'publication_hold_unverified');
    assert.strictEqual(iOrigin(world), world.base);
    printShas(t, world, 'no entry');

    // A torn ledger is unreadable — the same fail-closed verdict, never a crash and never a release.
    fs.writeFileSync(ledgerFile(world), '{torn\n', 'utf8');
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'queued');
    assert.strictEqual(await publicationHoldReason(jobById(world, jobId), { config }), 'publication_hold_unverified');
    assert.strictEqual(iOrigin(world), world.base);
    printShas(t, world, 'unreadable ledger');
  });

  test('an unstamped non-program job lands while another program is held', async (t) => {
    const world = mkTwoBoxWorld();
    makeBranch(world.boxI, 'program-batch/b_7e', { 'batch-e.txt': 'e\n' }, 'batch e');
    holdLease(world);
    const heldJob = payloadOf(landSync(world, world.boxI, ['submit', '--branch', 'program-batch/b_7e', '--json'], {
      ...CHILD_ENV, CTM_LANDING_PROGRAM: JSON.stringify({ id: PROGRAM }),
    })).jobId;
    // A plain, UNSTAMPED lane job: a worktree with no marker at all.
    makeBranch(world.boxI, 'free-7e', { 'free.txt': 'f\n' }, 'free');
    const freeWt = addWorktree(world.boxI, path.join(world.dir, 'wt-free-7e'), 'free-7e');
    const freeJob = payloadOf(landSync(world, freeWt, ['submit', '--json'], CHILD_ENV)).jobId;
    releaseLease(world);

    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });
    runOnce(world);
    runOnce(world);

    assert.strictEqual(jobById(world, freeJob).state, 'landed', 'the unstamped lane is served');
    assert.strictEqual(jobById(world, heldJob).state, 'queued', 'the program lane is the only one the hold stops');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'origin to advance for the free lane');
    assert.strictEqual(iOrigin(world), jobById(world, freeJob).tip);
    printShas(t, world, 'unrelated lane passes');
  });

  test('a program-stamped job carrying a publicationAdmission lands despite the hold', async (t) => {
    const world = mkTwoBoxWorld();
    makeBranch(world.boxI, 'program-batch/b_7f', { 'batch-f.txt': 'f\n' }, 'batch f');
    const jobId = submitBatch(world, 'program-batch/b_7f');
    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });
    // A BATCH submit can never carry an admission itself: the CLI believes the server's pair only
    // against a LANE MARKER (publication-hold-cli.js#admissionFromEnv calls only when the lane is
    // held), and a batch job has no marker. The record is therefore patched here to the shape the
    // server's admitted path writes, so the runner's eligibility rule is what is under test.
    patchJob(world, jobId, {
      publicationAdmission: { kind: 'grant', grantId: 'g-7f', standing: false, programId: PROGRAM, at: new Date().toISOString() },
    });
    assert.strictEqual(await publicationHoldReason(jobById(world, jobId), { config: loadTargetLandingConfig(world.boxI) }), null, 'an admitted job is out of the rule\'s scope');

    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'landed', 'the owner\'s grant admits it');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'origin to advance for the admitted job');
    assert.strictEqual(iOrigin(world), jobById(world, jobId).tip);
    printShas(t, world, 'admitted');
  });

  // MEASURE the train, never change it. This case proves that a train ALREADY SELECTED and
  // gating when the hold is set still completes. The hold is read ONCE per
  // pass (`lib/landing/batch-runner/parts/01-fast-path.js:210 publicationHeldIdsForPass`) and only ever
  // feeds the take's `exclude` set (`:180 takeOptions` → `:188`, consumed at `:200`); downstream the
  // push (`lib/landing/sync.js:174 pushMain`) and the adapter that admits it
  // (`lib/landing/publication-push.js#runAdmittedPush`) are both program-blind, so nothing between the
  // take and `origin` can re-read the hold. A pre-merge re-check would be a NEW ejection point and is
  // deliberately NOT added — the closest thing that exists is
  // `lib/landing/eventual-controller.js:268` ("re-checked against the pre-merge expectation"), which
  // checks identity/revision/base/debt and no hold.
  test('a hold set after the job was SELECTED into a train does not eject it — the train completes', async (t) => {
    const world = mkTwoBoxWorld();
    makeBranch(world.boxI, 'program-batch/b_7g', { 'batch-g.txt': 'g\n' }, 'batch g');
    // Hold the sentinel gate open, so the runner takes the job and then parks inside the gate.
    fs.writeFileSync(sentinelPath(world, 'hold'), '');
    fs.writeFileSync(sentinelPath(world, 'release-count'), '0\n');

    const jobId = submitBatch(world, 'program-batch/b_7g');
    // The program is KNOWN-RELEASED before the pass, so the job is selectable at all (a program job
    // with NO ledger entry is `publication_hold_unverified` and would never be drawn).
    await setLedger(world, PROGRAM, { held: false });
    // `submitBatch` releases the lease, so the next pass is drawn by this explicit `land run` — spawned
    // ASYNC (never `spawnSync`): this case has to interleave with the pass while it sits in the gate.
    const run = startLand(world, world.boxI, ['run', '--once'], CHILD_ENV); // parks inside the gate
    await waitUntil(() => gateCount(world) >= 1, 60000, 'the train to enter the gate');
    assert.strictEqual(jobById(world, jobId).state, 'in_progress', 'the job is selected and gating');

    // The EM sets the hold WHILE the train is in flight.
    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });
    releaseGates(world);

    const finished = await run.done;
    assert.strictEqual(finished.code, 0, `${finished.out}${finished.err}`);
    const settled = await waitTerminal(world, jobId, 120000);
    assert.strictEqual(settled.state, 'landed', 'an in-flight train is never ejected by a hold');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'the in-flight train publishes');
    assert.strictEqual(iOrigin(world), jobById(world, jobId).tip);
    printShas(t, world, 'hold set mid-train');
  });
});

// The THREE-box world (H = program home, M = lane mirror, I = integrator) -------------------
//
// The gap this closes: a program whose HOME box (its EM's CTM) is a MIRROR has
// no ledger entry on the INTEGRATOR box, so its forwarded jobs wait as `publication_hold_unverified`
// for ever and a hold/release never reaches the box that would act on it. The fix is a new stage of the
// SAME `landing.forward` op (`hold`) that runs one `land hold-ledger record` on the integrator.
//
// The world is three clones of one bare origin, each with its own local `landing.boxId`; the committed
// `.ctm.json` names `box-i` as the integrator, so box I is the integrator and H/M are mirrors. Nothing
// starts CTM, the hub or a port: the op's receiver is called DIRECTLY, and its child (the real
// `bin/land.js`) is reached through this checkout — the `packages/ctm/bin/land.js` path
// the op names, which a scratch clone does not carry, is swapped for this file's own CLI.
function mkThreeBoxWorld() {
  const dir = mkTmp('landing-hold-3box-');
  const origin = path.join(dir, 'origin.git');
  runOk(dir, ['init', '-q', '--bare', '-b', 'main', origin]);

  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(sentinelDir);
  fs.writeFileSync(path.join(sentinelDir, 'stop-pid'), `${process.pid}\n`);

  const seed = path.join(dir, 'seed');
  runOk(dir, ['clone', '-q', origin, seed]);
  configure(seed);
  fs.writeFileSync(path.join(seed, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktrees/\n');
  // `landing.integrator` is committed, so EVERY clone agrees box-i integrates; each clone learns its
  // own id from its local config below (the rule `land integrator status` reads).
  fs.writeFileSync(path.join(seed, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'sentinel', run: `/bin/sh ${SENTINEL}`, timeoutSeconds: 60 }],
      publish: { remote: 'origin', branch: 'main', auto: true },
      integrator: 'box-i',
    },
  }, null, 2)}\n`);
  runOk(seed, ['add', '-A']);
  runOk(seed, ['commit', '-qm', 'seed']);
  runOk(seed, ['push', '-q', 'origin', 'main']);

  const clone = (name, boxId) => {
    const target = path.join(dir, name);
    runOk(dir, ['clone', '-q', origin, target]);
    configure(target);
    runOk(target, ['config', 'landing.boxId', boxId]);
    return fs.realpathSync(target);
  };
  const boxH = clone('box-h', 'box-h'); // the program's HOME mirror (its EM's CTM)
  const boxM = clone('box-m', 'box-m'); // the lane mirror (the worktree + marker live here)
  const boxI = clone('box-i', 'box-i'); // the integrator
  return {
    dir, origin, sentinelDir, seed, base: runOk(origin, ['rev-parse', 'main']).trim(),
    repo: boxI, boxI, boxM, boxH,
    iRoot: path.join(boxI, '.git', 'landing'),
    mRoot: path.join(boxM, '.git', 'landing'),
  };
}

/** The op names `<repo>/<CTM dir>/bin/land.js` (forward-op.js#CTM_DIR); a scratch clone does not carry
 *  the tools checkout, so `opRunner` resolves that path to THIS checkout's real CLI — exactly what a box
 *  that really held the tools tree would run. Every child gets the fixture's trust env (so a land verb
 *  never reaches a real CTM). Neither path is spelled out: the CLI is resolved, and the project
 *  directory in the tail comes from this file's own location. */
const LAND_CLI = require.resolve('../bin/land.js');
const CLI_TAIL = [path.basename(path.join(__dirname, '..')), 'bin', 'land.js'].join(path.sep);

function opRunner(world) {
  const calls = [];
  const execFile = (file, argv, options, callback) => {
    const realArgv = [typeof argv[0] === 'string' && argv[0].endsWith(CLI_TAIL) ? LAND_CLI : argv[0], ...argv.slice(1)];
    calls.push({ file, argv: realArgv, options });
    return cp.execFile(file, realArgv, { ...options, env: landEnv(world, CHILD_ENV) }, callback);
  };
  return { calls, execFile };
}

/** Drive the `landing.forward` receiver DIRECTLY — the link identity is injected as the callCtx, so no
 *  hub and no relay is involved. The real `land land-ledger record` child runs on box I. */
function sendHold(world, runner, payload) {
  return forwardOp.runForwardOp(
    { stage: 'hold', repo: world.boxI, ...payload },
    { machineInstanceId: 'box-h' },
    { dataDir: () => path.join(world.dir, 'data'), roleCache: new Map(), execFile: runner.execFile },
  );
}

/** Build the M→I forward the way the case above does: a lane worktree + marker on box M, its queue record, the
 *  packet, and `land import` on box I. Returns the imported job id (stamped with the program).
 *
 *  Box M cannot RUN `land submit` here the way the two-box world does. Its committed `.ctm.json` names
 *  `box-i`, so it is a real MIRROR, and a mirror's submit refuses synchronously (`session_required`
 *  without a caller session, then `integrator_unreachable`) unless a forward carrier exists — this world
 *  has no hub, deliberately. So the record is written by the queue's OWN writer (`seedJob`, the exact
 *  record a submit writes: tests/helpers/landing-world.js) and the packet NAMES the program, which is
 *  the production mirror-sweep shape (`lib/landing/forward.js` `buildPacket({program})`). */
async function forwardMtoI(world, branch = 'lane-m-8') {
  makeBranch(world.boxM, branch, { 'lane-m8.txt': 'm\n' }, `${branch}: m`);
  const wtM = addWorktree(world.boxM, path.join(world.dir, `wt-${branch}`), branch);
  await writeLaneMarker({ worktreePath: wtM, programId: PROGRAM, ticketId: TICKET, branch });
  const boxM = { repo: world.boxM, dir: world.dir, sentinelDir: world.sentinelDir };
  const tip = runOk(world.boxM, ['rev-parse', branch]).trim();
  const mirrorJob = seedJob(boxM, { branch, tip }).id;
  recordProofFor(boxM, tip, world.base);

  const packet = forward.buildPacket(world.boxM, loadTargetLandingConfig(world.boxM), {
    jobId: mirrorJob, base: world.base, tip, branch, session: `sess-${branch}`, boxId: 'box-m',
    program: { id: PROGRAM, ticketId: TICKET },
  });
  holdLease(world);
  const imported = landSync(world, world.boxI, [
    'import', '--repo', world.boxI, '--bundle', packet.bundlePath, '--proofs', packet.packetPath, '--from', 'box-m', '--json',
  ], CHILD_ENV);
  releaseLease(world);
  assert.strictEqual(imported.status, 0, `box I import failed: ${imported.stdout}${imported.stderr}`);
  const jobId = payloadOf(imported).jobId;
  assert.deepStrictEqual(jobById(world, jobId).program, { id: PROGRAM, ticketId: TICKET }, 'the forwarded job is stamped with the program');
  return jobId;
}

describe('carrying a program hold from its home box to the integrator', () => {
  test('an unverified forward, the home box\'s hold, a foreign box refused, the release lands it', async (t) => {
    const world = mkThreeBoxWorld();
    const jobId = await forwardMtoI(world);
    const config = loadTargetLandingConfig(world.boxI);

    // No entry on box I — a program-stamped job waits, `publication_hold_unverified`, and
    // neither box I's `main` nor origin moves.
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'the forwarded job is not drawn');
    assert.strictEqual(await publicationHoldReason(jobById(world, jobId), { config }), 'publication_hold_unverified');
    assert.strictEqual(iTarget(world), world.base, 'box I main never moved');
    assert.strictEqual(iOrigin(world), world.base, 'origin never moved');
    printShas(t, world, 'forwarded M→I, no entry');

    // Box H — the program's HOME — ships the hold; box I's ledger now carries it, homed on H.
    const runnerB = opRunner(world);
    const held = await sendHold(world, runnerB, { programId: PROGRAM, held: true, at: HELD.at, reason: HELD.reason, from: 'box-h' });
    assert.strictEqual(held.status, 0, `stage hold failed: ${JSON.stringify(held)}`);
    assert.strictEqual(JSON.parse(held.stdout).ok, true);
    const entryB = (await readHoldLedger(world.iRoot)).programs[PROGRAM];
    assert.deepStrictEqual({ held: entryB.held, home: entryB.home, reason: entryB.reason }, { held: true, home: 'box-h', reason: HELD.reason }, 'the entry is box I\'s, homed on box H');
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'the held program job is still not drawn');
    assert.strictEqual(await publicationHoldReason(jobById(world, jobId), { config }), 'publication_hold');
    assert.strictEqual(iOrigin(world), world.base);
    printShas(t, world, 'H ships held:true');

    // A box that does NOT own the program cannot move its entry — `hold_home_mismatch`, exit 1,
    // and box I's entry is exactly what wrote.
    const runnerD = opRunner(world);
    const clash = await sendHold(world, runnerD, { programId: PROGRAM, held: false, from: 'box-m' });
    assert.strictEqual(clash.status, 1, `expected a refused record: ${JSON.stringify(clash)}`);
    assert.strictEqual(JSON.parse(clash.stdout).error, 'hold_home_mismatch');
    const entryD = (await readHoldLedger(world.iRoot)).programs[PROGRAM];
    assert.deepStrictEqual({ held: entryD.held, home: entryD.home }, { held: true, home: 'box-h' }, 'the foreign write left the entry untouched');
    printShas(t, world, 'box M refused');

    // The HOME box releases; the very next runner pass on box I lands the job and origin advances.
    const runnerC = opRunner(world);
    const released = await sendHold(world, runnerC, { programId: PROGRAM, held: false, from: 'box-h' });
    assert.strictEqual(released.status, 0, `stage hold (release) failed: ${JSON.stringify(released)}`);
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'landed', 'the release lets the next pass select it');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'origin to advance after the release');
    assert.strictEqual(iOrigin(world), jobById(world, jobId).tip);
    printShas(t, world, 'released, landed');
  });

  test('a malformed hold payload is refused before ANY child runs', async (t) => {
    const world = mkThreeBoxWorld();
    const runner = opRunner(world);
    const bad = [
      [{ programId: 'bad id!', held: true, from: 'box-h' }, 'program_invalid'],
      [{ programId: '', held: true, from: 'box-h' }, 'program_invalid'],
      [{ programId: PROGRAM, held: 'true', from: 'box-h' }, 'held_invalid'],
      [{ programId: PROGRAM, held: 1, from: 'box-h' }, 'held_invalid'],
      [{ programId: PROGRAM, held: true, reason: 'x'.repeat(501), from: 'box-h' }, 'reason_invalid'],
      [{ programId: PROGRAM, held: true, from: '../escape' }, 'segment_invalid'],
    ];
    for (const [payload, code] of bad) {
      await assert.rejects(() => sendHold(world, runner, payload), (error) => error && error.code === code);
    }
    assert.strictEqual(runner.calls.length, 0, 'a malformed payload started no child at all');
    assert.strictEqual(fs.existsSync(ledgerFile(world)), false, 'and wrote no ledger');
    printShas(t, world, 'no exec');
  });

  test('a sender whose box IS the integrator does not send — its own write is already the ledger', async (t) => {
    const world = mkThreeBoxWorld();
    const runner = opRunner(world);

    // The REAL role read: box I is the integrator by its own committed config + local box id.
    const roleI = await holdPropagate.readRole(world.boxI, { execFile: runner.execFile });
    assert.strictEqual(roleI.role, 'integrator');
    assert.strictEqual(roleI.boxId, 'box-i');
    // Box M is a mirror of the same repo — the role read is the one that decides.
    const roleM = await holdPropagate.readRole(world.boxM, { execFile: runner.execFile });
    assert.strictEqual(roleM.role, 'mirror');
    assert.strictEqual(roleM.integrator, 'box-i');

    const sent = [];
    const outcome = await holdPropagate.propagateHold(
      { repo: world.boxI, programId: PROGRAM, held: true, role: roleI },
      { execFile: runner.execFile, integratorRepo: path.join(world.dir, 'integrator-tools'), callBridge: async (request) => { sent.push(request); return { ok: true, result: {} }; } },
    );
    // the integrator's own ledger write IS the acknowledgement (`state:'local'`), so the
    // outcome is `acked:true` with no send — and `at` is the instant the route stamps its reply with.
    assert.strictEqual(outcome.sent, false, 'the integrator box never sends');
    assert.strictEqual(outcome.acked, true, 'its own rename completing is the ack');
    assert.strictEqual(outcome.skipped, 'integrator');
    assert.strictEqual(outcome.state, 'local');
    assert.strictEqual(outcome.boxId, 'box-i');
    assert.strictEqual(outcome.rev, null, 'no forwarded revision to report');
    assert.deepStrictEqual(outcome.failures, []);
    assert.ok(!Number.isNaN(Date.parse(outcome.at)), `integrator.at is an ISO stamp: ${outcome.at}`);
    assert.strictEqual(sent.length, 0, 'no bridge call from the integrator box');

    // The CONTRAST the case exists for: the same call from a MIRROR does send, naming box I as the machine.
    const mirrorSent = [];
    const mirror = await holdPropagate.propagateHold(
      { repo: world.boxM, programId: PROGRAM, held: true, reason: 'freeze', role: roleM },
      { integratorRepo: '/mnt/integrator-tools', callBridge: async (request) => { mirrorSent.push(request); return { ok: true, result: {} }; } },
    );
    assert.strictEqual(mirror.sent, true, JSON.stringify(mirror));
    assert.strictEqual(mirror.boxId, 'box-m', 'the entry is homed on the box that owns the program');
    assert.strictEqual(mirrorSent.length, 1);
    assert.strictEqual(mirrorSent[0].machine, 'box-i');
    assert.strictEqual(mirrorSent[0].op, 'landing.forward');
    assert.deepStrictEqual(mirrorSent[0].args, { stage: 'hold', repo: '/mnt/integrator-tools', programId: PROGRAM, held: true, reason: 'freeze', from: 'box-m' });

    // Neither box's own git state was touched by any of it.
    assert.strictEqual(iTarget(world), world.base);
    assert.strictEqual(iOrigin(world), world.base);
    printShas(t, world, 'integrator does not send');
  });
});

// The acknowledgement, the freshness re-check and the release lease -------------------------
//
// Three defects, one contract each:
//  a hold the EM set answered `ok:true` while the INTEGRATOR's runner-side ledger still said the
//        program was released, so a queued job could still be drawn and auto-published. The setter now
//        answers `effective` ("in force at the publishing integrator RIGHT NOW") and waits, bounded, for
//        the integrator's acknowledgement before it claims it.
//  a runner pass read the ledger ONCE and drew LATER, so a hold acknowledged in that window was
//        invisible to the take. Every write bumps the document's monotonic `rev`; the take re-reads the
//        ledger synchronously immediately before the draw and recomputes the held set from the pass's own
//        marker facts.
//  a RELEASE that came from a remote home (`by` = `forward:<box>`) is a LEASE: past
//        `RELEASE_LEASE_MS` with no refresh the runner reads it as `publication_hold_unverified`, and the
//        home box's watchdog re-sends `held:false` on cadence well inside that bound.
//
// THE TOPOLOGY. The home box's SENDER (`lib/program/hold-propagate.js`), the
// ACTUAL hub relay handler (`lib/hub-bridge-relay-ops.js` `createRelayOp('landing.forward','none',deps)`)
// and the integrator's RECEIVER (`lib/landing/forward-op.js` stage `hold`) run as IN-PROCESS calls with
// the transport injected (`deps.forward`) — the one seam a case holds open as a promise it releases,
// never a sleep. No CTM, no hub process, no port: the only children are box I's real `bin/land.js`.
// Every millisecond offset below is on `t.diagnostic`'s timeline (`setter_returned` with `effective`,
// `integrator_ack`, each `land run --once` start/outcome, and box-I `main` + origin `main` after it).

const { createRelayOp } = require('../lib/hub-bridge-relay-ops');
const holdApi = require('../lib/api/program-publication-hold');
const holdResponseLeaf = require('../lib/program/hold-response');
const holdReseed = require('../lib/program/hold-reseed');
const { createProgramStore } = require('../lib/storage/program-store');
const Database = require('better-sqlite3');

/** The `:memory:` program stores this file opens, closed once at teardown (close every handle). */
const OPEN_DBS = [];
after(() => {
  while (OPEN_DBS.length) {
    try {
      OPEN_DBS.pop().close();
    } catch {
      /* expected: a handle a test already closed — a double close is a no-op */
    }
  }
});

/** Per-case evidence: a millisecond-offset timeline (`t0` = the case's start), printed with `t.diagnostic`. */
function timeline(t) {
  const t0 = Date.now();
  const stamp = () => `+${String(Date.now() - t0).padStart(6, ' ')}ms`;
  return (label) => t.diagnostic(`${stamp()} ${label}`);
}

/** A promise the test releases by hand — the hub→integrator leg's hold-open, never a sleep. */
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** The sqlite program store the hold ROUTE reads: one `active` program whose EM is `sess-em`, plus one
 *  lane whose git workspace is `worktreePath` — the shape `getProgram`/`listLanes`/`programContextFor`
 *  hand the route. Returns the created row (its id keys the ledger entry the runner reads). */
function programDb(worktreePath, branch) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const program = store.mutate('programCreate', {
    slug: 'prog-nine', title: 'Program Nine', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
  });
  store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId: program.id, role: 'em' });
  db.prepare(
    'INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root, model_choice_json, placement_json, created_at, updated_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    'lane_9', program.id, 'lane-nine', 'Lane Nine', 'implementation', 'multi_wp', '', '', worktreePath, '{}',
    JSON.stringify({ workspace: { kind: 'git', path: worktreePath, branch } }), '2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z',
  );
  return { db, program };
}

/**
 * the ACTUAL hub relay handler (`createRelayOp('landing.forward','none',deps)`) between the
 * home box's sender and the integrator's receiver. `deps.forward` is the INJECTED transport: it runs box
 * I's real `bin/land.js` in-process and answers the `{ok,status,text}` frame `/api/hub-bridge/relay`
 * writes (`200` + `{ok:true,result}` / `{ok:false,error}`). No CTM, no hub process, no port.
 *
 * `gate`, when given, is a promise the hub→integrator leg waits on BEFORE it reaches box I — a case holds
 * the delivery open with it (never a sleep). `onAck(result)` fires inside the sender's own call, so a
 * timeline can prove the acknowledgement happened BEFORE the setter returned.
 */
function hubRig(world, { gate, onAck } = {}) {
  const boxIRunner = opRunner(world);
  const relay = createRelayOp('landing.forward', 'none', {
    machineRows: () => [{ instanceId: 'box-i', displayName: 'box-i', enabled: true }],
    selfInstanceId: () => 'hub',
    selfDisplayName: () => 'hub',
    access: { decideRelay: () => ({ allow: true }) },
    forward: async (request) => {
      const body = JSON.parse(request.body);
      if (gate) await gate.promise;
      try {
        const result = await forwardOp.runForwardOp(body.args, { machineInstanceId: body.actor.machineInstanceId }, {
          dataDir: () => path.join(world.dir, 'data'), roleCache: new Map(), execFile: boxIRunner.execFile,
        });
        if (typeof onAck === 'function') onAck(result);
        return { ok: true, status: 200, text: JSON.stringify({ ok: true, result }) };
      } catch (error) {
        // The integrator's own refusal, in the exact frame the relay route answers with (200 + {ok:false}).
        const code = (error && error.code) || 'op_failed';
        return { ok: true, status: 200, text: JSON.stringify({ ok: false, error: { code, message: (error && error.message) || code } }) };
      }
    },
  });
  // The sender's bridge seam: the relay handler itself, its refusal mapped to the `{ok:false,error}` the
  // loopback bridge client answers with (lib/landing/forward-pool-transport.js#createCtmBridgeClient).
  const callBridge = async (request) => {
    try {
      const result = await relay.run(
        { target: request.machine, args: request.args },
        { machineInstanceId: 'box-h', callerSessionId: request.callerSessionId || '' },
      );
      return { ok: true, result };
    } catch (error) {
      const code = (error && error.code) || 'hub_unreachable';
      return { ok: false, error: { code, message: (error && error.message) || code } };
    }
  };
  return { callBridge, boxIRunner };
}

/** The `propagateDeps` the route and the watchdog tick both hand `hold-propagate`: the async role child,
 *  the hub rig's bridge seam, and box I's checkout as the integrator repo (the path its own git config
 *  `landing.integratorRepo` would name). */
function propDeps(rig, world, extra) {
  return {
    execFile: rig.boxIRunner.execFile,
    callBridge: rig.callBridge,
    integratorRepo: world.boxI,
    callerSessionId: 'sess-h',
    ...(extra || {}),
  };
}

/* Drive the REAL hold ROUTE (`POST /api/programs/:id/publication-hold`) the way CTM does — an
 *  EM session header, a JSON body, and the response the EM reads. */
async function postHold(db, programId, body, deps) {
  // The hold route writes through the closed store op (programStoreMutate), never a raw handle —
  // the exact seam db.js binds, so the test injects a real store over the same core db.
  const store = createProgramStore({ getCoreDb: () => db });
  holdApi.configure({
    dbModule: { dbFor: () => db, programStoreMutate: (op, args) => store.mutate(op, args) },
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.payload = payload; },
    ...deps,
  });
  const res = { statusCode: null, payload: null, writeHead() {}, end() {} };
  await holdApi.handlePost(
    { headers: { 'x-ctm-session-id': 'sess-em' }, rawBody: JSON.stringify(body) },
    res, new URL('http://x/'), { '1': programId },
  );
  return res;
}

/** The integrator's own ledger entry for `programId`, read the runner's way (SYNC — this is the test
 *  process, never CTM's loop), or `false` when it is absent/torn. */
function heldOnDisk(world, programId) {
  try {
    const doc = JSON.parse(fs.readFileSync(ledgerFile(world), 'utf8'));
    return Boolean(doc && doc.programs && doc.programs[programId] && doc.programs[programId].held === true);
  } catch {
    /* expected: no ledger yet (or a torn one) — the acknowledgement has not landed */
    return false;
  }
}

/** One `integrator` row of the setter's answer, as the timeline prints it. */
function integratorRows(payload) {
  return JSON.stringify((payload.landing_roots || []).map((row) => row.integrator));
}

describe('the acknowledgement, the freshness re-check and the release lease', () => {
  test('the leaf and the route module expose the SAME response contract', () => {
    // The pure response moved to `lib/program/hold-response.js` so the CLI unit test pins it without the
    // route module's db graph; the route module re-exports it. Both spellings must be identical objects.
    assert.strictEqual(holdApi.holdResponse, holdResponseLeaf.holdResponse);
    assert.strictEqual(holdApi.NEXT_STEP, holdResponseLeaf.NEXT_STEP);
    assert.strictEqual(holdApi.NEXT_STEP_NO_ROOT, holdResponseLeaf.NEXT_STEP_NO_ROOT);
  });

  test('a DELAYED delivery — the setter reports `effective:false` while the stale release is still in force', async (t) => {
    const world = mkThreeBoxWorld();
    const { db, program } = programDb(world.boxH, 'lane-nine-9a');
    const tl = timeline(t);
    const gate = deferred();
    const rig = hubRig(world, { gate, onAck: (result) => tl(`integrator_ack: box-I ledger held=${result.held} rev=${result.rev}`) });

    // A PREVIOUSLY RELEASED program: box H's release reached box I through the `hold` stage, so box I's
    // entry is `by: forward:box-h` — a LEASE, not a durable fact.
    const seeded = await sendHold(world, opRunner(world), { programId: program.id, held: false, from: 'box-h' });
    assert.strictEqual(seeded.status, 0, JSON.stringify(seeded));
    const before = (await readHoldLedger(world.iRoot)).programs[program.id];
    assert.deepStrictEqual(
      { held: before.held, by: before.by, home: before.home },
      { held: false, by: 'forward:box-h', home: 'box-h' },
      'the program starts released, through the forward path',
    );
    tl(`setup: box-I released (by=${before.by} home=${before.home})`);

    makeBranch(world.boxI, 'program-batch/b_9a', { 'b9a.txt': 'a\n' }, 'batch 9a');
    const job1 = submitBatch(world, 'program-batch/b_9a', { CTM_LANDING_PROGRAM: JSON.stringify({ id: program.id }) });

    // THE DELAYED SET. The EM's POST waits, bounded, for the integrator — but the leg is held open, so
    // the setter must answer `effective:false` (state `pending`) rather than claim success.
    const set1 = await postHold(db, program.id, { held: true, reason: 'freeze' }, { propagateDeps: propDeps(rig, world, { deadlineMs: 30 }) });
    tl(`setter_returned: ok=${set1.payload.ok} effective=${set1.payload.effective} integrator=${integratorRows(set1.payload)}`);
    assert.strictEqual(set1.statusCode, 200);
    assert.strictEqual(set1.payload.ok, true, 'a non-effective set is still RECORDED (ok:true)');
    assert.strictEqual(set1.payload.effective, false, 'the setter must NOT report success before the integrator has it');
    assert.strictEqual(set1.payload.landing_roots.length, 1);
    assert.strictEqual(set1.payload.landing_roots[0].integrator.state, 'pending');
    assert.match(String(set1.payload.next_step), /acknowledg/i, 'a non-effective set names the next step');

    // THE WINDOW: the hold is not in force on box I, so its runner may still draw the queued job.
    const run1 = runOnce(world);
    tl(`land run --once (1, during the window) status=${run1.status} job1=${jobById(world, job1).state}`);
    tl(`   box-I main=${iTarget(world)} origin/main=${iOrigin(world)} (base=${world.base})`);
    assert.strictEqual(jobById(world, job1).state, 'landed', 'the stale release is still in force — the runner selects it');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'origin to advance during the window');
    assert.strictEqual(iOrigin(world), jobById(world, job1).tip);

    // THE LEG RELEASES: box I receives the hold and its `hold` stage acknowledges.
    gate.resolve();
    await waitUntil(() => heldOnDisk(world, program.id), 60000, 'box I to acknowledge the hold');
    tl('delivery released; box-I ledger now held=true');

    // THE RETRY: the home box's watchdog re-states the entry (the step's `sendAnyway`), and the next
    // setter READ reports the hold in force at box I.
    const retry = await holdReseed.reseedProgram(db, { id: program.id }, {
      now: () => Date.now(), readRole: holdPropagate.readRole, propagate: holdPropagate.propagateHold,
      propagateDeps: propDeps(rig, world), sendAnyway: true,
    });
    tl(`reseed/retry: sent=${retry.sent.length} failures=${retry.failures.length}`);
    const set2 = await postHold(db, program.id, { held: true, reason: 'freeze' }, { propagateDeps: propDeps(rig, world) });
    tl(`setter_returned (retry): ok=${set2.payload.ok} effective=${set2.payload.effective} integrator=${integratorRows(set2.payload)}`);
    assert.strictEqual(set2.payload.effective, true, 'once the integrator acked, the setter reports effective:true');
    assert.strictEqual(set2.payload.landing_roots[0].integrator.state, 'acknowledged');

    // EVERY RUN AFTER THE ACK WAITS. A second job, queued while the hold is in force, is never drawn.
    makeBranch(world.boxI, 'program-batch/b_9a2', { 'b9a2.txt': 'a2\n' }, 'batch 9a2');
    const job2 = submitBatch(world, 'program-batch/b_9a2', { CTM_LANDING_PROGRAM: JSON.stringify({ id: program.id }) });
    const frozen = { i: iTarget(world), o: iOrigin(world) };
    const run2 = runOnce(world);
    tl(`land run --once (2, after the ack) status=${run2.status} job2=${jobById(world, job2).state}`);
    tl(`   box-I main=${iTarget(world)} origin/main=${iOrigin(world)}`);
    assert.strictEqual(jobById(world, job2).state, 'queued', 'a run after the acknowledgement waits');
    assert.strictEqual(
      await publicationHoldReason(jobById(world, job2), { config: loadTargetLandingConfig(world.boxI) }),
      'publication_hold',
    );
    assert.deepStrictEqual({ i: iTarget(world), o: iOrigin(world) }, frozen, 'refs unchanged after the acknowledgement');

    // THE BOUND. The EM releases through the same forward path — a LEASE — and its `writtenAt` is
    // moved past `RELEASE_LEASE_MS` (exactly the age an unrefreshed release reaches): the next run waits,
    // and its reason is the fail-closed one.
    const rel = await sendHold(world, opRunner(world), { programId: program.id, held: false, from: 'box-h' });
    assert.strictEqual(rel.status, 0, JSON.stringify(rel));
    const lease = (await readHoldLedger(world.iRoot)).programs[program.id];
    assert.strictEqual(lease.by, 'forward:box-h', 'a forwarded release is a lease');
    assert.strictEqual(releaseLeaseExpired(lease, { now: Date.now() }), false, 'a fresh forwarded release is believed');
    await writeHoldEntry(world.iRoot, program.id, {
      held: false, by: 'forward:box-h', home: 'box-h',
      writtenAt: new Date(Date.now() - RELEASE_LEASE_MS - 60_000).toISOString(),
    }, { home: 'box-h' });
    const run3 = runOnce(world);
    tl(`lease advanced past RELEASE_LEASE_MS (${RELEASE_LEASE_MS} ms); land run --once (3) status=${run3.status} job2=${jobById(world, job2).state}`);
    tl(`   box-I main=${iTarget(world)} origin/main=${iOrigin(world)}`);
    assert.strictEqual(jobById(world, job2).state, 'queued', 'an expired release strands nothing — it WAITS, fail closed');
    assert.strictEqual(
      await publicationHoldReason(jobById(world, job2), { config: loadTargetLandingConfig(world.boxI) }),
      'publication_hold_unverified',
    );
    assert.strictEqual(iOrigin(world), frozen.o, 'origin never moved on a lease that ran out');
  });

  test('NORMAL delivery — the setter reports `effective:true` only after the integrator acknowledged; the release lands the job', async (t) => {
    const world = mkThreeBoxWorld();
    const { db, program } = programDb(world.boxH, 'lane-nine-9b');
    const tl = timeline(t);
    const rig = hubRig(world, { onAck: (result) => tl(`integrator_ack: box-I ledger held=${result.held} rev=${result.rev}`) });
    makeBranch(world.boxI, 'program-batch/b_9b', { 'b9b.txt': 'b\n' }, 'batch 9b');
    const jobId = submitBatch(world, 'program-batch/b_9b', { CTM_LANDING_PROGRAM: JSON.stringify({ id: program.id }) });

    // The setter returns ONLY after the ack — the timeline above prints `integrator_ack` first.
    const set1 = await postHold(db, program.id, { held: true, reason: 'freeze' }, { propagateDeps: propDeps(rig, world) });
    tl(`setter_returned: ok=${set1.payload.ok} effective=${set1.payload.effective} integrator=${integratorRows(set1.payload)}`);
    assert.strictEqual(set1.payload.ok, true);
    assert.strictEqual(set1.payload.effective, true, 'the integrator acked before the setter returned');
    assert.strictEqual(set1.payload.landing_roots[0].integrator.state, 'acknowledged');
    assert.deepStrictEqual(set1.payload.integrator_acked, [world.boxH], 'the shipped repo is the one the integrator acked');
    assert.strictEqual(heldOnDisk(world, program.id), true, 'the integrator\'s ledger carries the hold');

    const run1 = runOnce(world);
    tl(`land run --once (1, held) status=${run1.status} job=${jobById(world, jobId).state}`);
    tl(`   box-I main=${iTarget(world)} origin/main=${iOrigin(world)} (base=${world.base})`);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'an effective hold keeps the next pass from drawing it');
    assert.strictEqual(
      await publicationHoldReason(jobById(world, jobId), { config: loadTargetLandingConfig(world.boxI) }),
      'publication_hold',
    );
    assert.strictEqual(iOrigin(world), world.base, 'the held program never reaches origin');

    const set2 = await postHold(db, program.id, { held: false }, { propagateDeps: propDeps(rig, world) });
    tl(`setter_returned (release): ok=${set2.payload.ok} effective=${set2.payload.effective} integrator=${integratorRows(set2.payload)}`);
    assert.strictEqual(set2.payload.effective, true, 'a release is reported exactly like a set');
    assert.strictEqual(heldOnDisk(world, program.id), false);

    const run2 = runOnce(world);
    tl(`land run --once (2, released) status=${run2.status} job=${jobById(world, jobId).state}`);
    assert.strictEqual(jobById(world, jobId).state, 'landed', 'the released hold lets the next pass select it');
    await waitUntil(() => iOrigin(world) !== world.base, 120000, 'origin to advance after the release');
    tl(`   box-I main=${iTarget(world)} origin/main=${iOrigin(world)}`);
    assert.strictEqual(iTarget(world), jobById(world, jobId).tip);
    assert.strictEqual(iOrigin(world), jobById(world, jobId).tip);
  });

  test('a hold acknowledged BETWEEN the pass\'s read and its draw is not missed — the take re-reads the ledger', async () => {
    const world = mkThreeBoxWorld();
    // Requiring the runner's own entry populates the shared `S` (queue / state / config). The take's own
    // half of the pass is on the PART's exports — the facade does not re-export it.
    require('../lib/landing/batch-runner');
    const fastPath = require('../lib/landing/batch-runner/parts/01-fast-path');
    await setLedger(world, PROGRAM, { held: false }); // known-released at pass start
    makeBranch(world.boxI, 'program-batch/b_9c', { 'b9c.txt': 'c\n' }, 'batch 9c');
    const jobId = submitBatch(world, 'program-batch/b_9c');
    const ctx = { root: world.iRoot, cwd: world.boxI };

    // (1) The pass reads the ledger ONCE. Nothing is held, so the draw would take the job.
    const ids = await fastPath.publicationHeldIdsForPass(ctx);
    assert.deepStrictEqual(ids, [], 'the pass saw the released program');
    assert.deepStrictEqual(ctx.publicationHeldIds, []);
    const revs = Object.values(ctx.publicationHoldRevs || {});
    assert.strictEqual(revs.length, 1, `the pass recorded one ledger rev: ${JSON.stringify(ctx.publicationHoldRevs)}`);
    assert.ok(Number.isInteger(revs[0]) && revs[0] >= 1, `the release write is revision ${revs[0]}`);

    // (2) THE RACE: the hold route's write lands — and its `hold` stage is acknowledged — exactly here,
    // after the pass's read and before the take.
    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });

    // (3) The take's own half re-reads the ledger SYNCHRONOUSLY and excludes the job. Without the re-read, the draw
    // would use the stale `[]` from (1) and land a job the ledger has just frozen.
    const exclude = fastPath.publicationHoldExclude(ctx);
    assert.deepStrictEqual(exclude, [jobId], 'the take excludes the job the mid-pass write froze');
    assert.strictEqual(ctx.publicationHeldIds, null, 'the pass slot is consumed, never reused');

    // THE CONTROL: with no intervening write the same take hands the draw nothing to exclude.
    await setLedger(world, PROGRAM, { held: false });
    const clean = { root: world.iRoot, cwd: world.boxI };
    assert.deepStrictEqual(await fastPath.publicationHeldIdsForPass(clean), []);
    assert.deepStrictEqual(fastPath.publicationHoldExclude(clean), [], 'no write ⇒ nothing new to exclude');

    // The end-to-end confirmation: re-freeze the program and a real `land run --once` leaves the job queued
    // (the whole pass, not just the two halves, honours the ledger the mid-pass write left behind).
    await setLedger(world, PROGRAM, { held: true, reason: 'freeze' });
    runOnce(world);
    assert.strictEqual(jobById(world, jobId).state, 'queued', 'the frozen job is never drawn');
    assert.strictEqual(iOrigin(world), world.base, 'origin never moved for a job the ledger froze');
  });

  test('a forwarded release is a LEASE — the home box\'s watchdog refreshes it inside RELEASE_LEASE_MS; unrefreshed it expires', async (t) => {
    const world = mkThreeBoxWorld();
    const { db, program } = programDb(world.boxH, 'lane-nine-9d');
    const tl = timeline(t);
    const rig = hubRig(world);

    // The release reached box I through the `hold` stage: `by` = `forward:box-h`, a lease.
    const released = await sendHold(world, opRunner(world), { programId: program.id, held: false, from: 'box-h' });
    assert.strictEqual(released.status, 0, JSON.stringify(released));
    const entry = (await readHoldLedger(world.iRoot)).programs[program.id];
    assert.strictEqual(entry.by, 'forward:box-h');
    const writtenAt = Date.parse(entry.writtenAt);
    assert.strictEqual(releaseLeaseExpired(entry, { now: writtenAt + 1000 }), false, 'inside the lease it is believed');
    assert.strictEqual(
      releaseLeaseExpired({ ...entry, writtenAt: new Date(writtenAt - RELEASE_LEASE_MS - 60_000).toISOString() }, { now: writtenAt }),
      true,
      'past RELEASE_LEASE_MS an unrefreshed release expires',
    );

    // The watchdog tick on the HOME box re-states the release well inside the bound.
    const tick = holdReseed.createHoldReseedStep({
      db, env: {}, now: () => Date.now(), readRole: holdPropagate.readRole,
      propagate: holdPropagate.propagateHold, propagateDeps: propDeps(rig, world),
    });
    const summary = await tick.tickOnce();
    tl(`reseed tick: ${JSON.stringify(summary)}`);
    assert.ok(summary.refreshed >= 1, `the released program is refreshed on cadence: ${JSON.stringify(summary)}`);
    const refreshed = (await readHoldLedger(world.iRoot)).programs[program.id];
    assert.strictEqual(refreshed.by, 'forward:box-h');
    assert.ok(Date.parse(refreshed.writtenAt) >= writtenAt, 'the refresh re-stamps writtenAt');

    // The runner believes the refreshed release at the instant the unrefreshed one would have expired.
    makeBranch(world.boxI, 'program-batch/b_9d', { 'b9d.txt': 'd\n' }, 'batch 9d');
    const jobId = submitBatch(world, 'program-batch/b_9d', { CTM_LANDING_PROGRAM: JSON.stringify({ id: program.id }) });
    const config = loadTargetLandingConfig(world.boxI);
    const fresh = Date.parse(refreshed.writtenAt);
    assert.strictEqual(
      await publicationHoldReason(jobById(world, jobId), { config, now: fresh + RELEASE_LEASE_MS - 1000 }),
      null,
      'the refreshed release is still believed just inside the lease',
    );
    assert.strictEqual(
      await publicationHoldReason(jobById(world, jobId), { config, now: fresh + RELEASE_LEASE_MS + 60_000 }),
      'publication_hold_unverified',
      'an unrefreshed release expires — fail closed',
    );
    tl(`lease bound proven: believed at +${RELEASE_LEASE_MS - 1000}ms, expired at +${RELEASE_LEASE_MS + 60000}ms`);
  });
});
}
