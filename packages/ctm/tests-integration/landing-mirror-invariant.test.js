'use strict';
// Acceptance (stranded landing work).
//
// THE INVARIANT. On a MIRROR the local landing `order` must never contain an ACTIVE job (the
// canonical `queue.ACTIVE_STATES` set — imported here, never re-spelled). Such a job is un-drainable on
// this box by construction: forwarding is push-only and runs exactly once, inside `land submit` (there
// is no `land forward` verb and no pull op), and the runner refuses on a mirror
// (`forward.requireIntegrator`). So the pass must FORWARD it — or ALARM, leaving the job exactly where
// it is, never fabricating a terminal state.
//
// THE FAILURE THIS REPRODUCES. A job submitted before the flip was
// enqueued locally, because `integrator.role()` then saw no `landing.integrator` key and returned
// `{role:'integrator',configured:false}` — so `maybeForward` returned `null` and nothing ever
// re-checked it. That race is the point here: the pre-flip submit is a no-op, and ONE pass after the flip
// forwards the orphan.
//
// WHAT THIS FILE DRIVES. `forward.replayAllPendingForwards(ctx, deps)` — the sweep `syncRepo`'s mirror
// branch already runs on the box's only always-on landing timer (the CTM origin-follower's 15-minute
// tick: lib/fleet-origin-follower.js → `land sync --pull-only` → `replayParkedForwards`). The pass's
// body is `sync-cli.js#forwardOrphanActive`, reached as the sweep's third arm. The integrator is the
// existing `deps.transport` seam (two-method `put`/`exec`, the duck type `forward.js#send` branches
// on), so nothing here uses ssh, a port, a clock or a running CTM.
//
// @test-inputs: ../lib/landing/forward.js
// @test-inputs: ../lib/landing/sync-cli.js
// @test-inputs: ../lib/landing/queue.js
// @test-inputs: ../lib/landing/config.js
// @test-inputs: ../lib/landing/integrator.js
// @test-inputs: ../lib/landing/state.js
// @test-inputs: ../lib/trusted-repos.js
// @test-inputs: ../../../tools/git-test-env.js
// @test-inputs: ../tests/helpers/landing-world.js

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');
const configLib = require('../lib/landing/config');
const forward = require('../lib/landing/forward');
const integrator = require('../lib/landing/integrator');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const syncCli = require('../lib/landing/sync-cli');

// Opaque fixture box ids (`landing.integrator` names a box by id, `landing.boxId` is this clone).
const INTEGRATOR_BOX = 'bx-fixture-integrator';
const MIRROR_BOX = 'bx-fixture-mirror';
const LANE = 'lane/stranded';
// What the integrator's `land import` is stubbed to answer. The value is the integrator's own job id —
// the one fact the mirror records in `forwarded.integratorJobId`.
const INTEGRATOR_JOB_ID = 'job-on-integrator-7';
// The `--repo` the transport is told to run the import in. A path is needed and a real checkout is not:
// the transport is a stub, so this never has to exist.
const INTEGRATOR_REPO = '/integrator/checkout';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Mirror Invariant Test',
  GIT_AUTHOR_EMAIL: 'landing-mirror-invariant@example.com',
  GIT_COMMITTER_NAME: 'Landing Mirror Invariant Test',
  GIT_COMMITTER_EMAIL: 'landing-mirror-invariant@example.com',
};

const tmpDirs = [];
after(() => {
  // This file pinned its own in-process trust reader for the scratch roots it made; leave the
  // process exactly as it was found, so a later file in the same process does not inherit the pin.
  trustedRepos._reset();
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function baseEnv() {
  return { ...process.env, ...IDENTITY };
}

function git(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    env: { ...sanitizedGitEnv(baseEnv()), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout.trim();
}

// --- the world ------------------------------------------------------------------------------------

/**
 * A mirror box: a real checkout on `main` whose committed `.ctm.json` names the integrator, whose LOCAL
 * git config carries this clone's `landing.boxId`, and whose `origin/main` ref is the base a forward is
 * built against. `integratorBox: null` is the PRE-FLIP world (no `landing.integrator` key at all);
 * `boxId: null` is a clone that never ran `land integrator identify`.
 */
function mirrorWorld({ boxId = MIRROR_BOX, integratorBox = INTEGRATOR_BOX } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-mirror-'));
  tmpDirs.push(dir);
  // Everything below this root is trusted, for this process's own config loads and for any child.
  trustRepos([dir]);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main', '.']);
  git(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  git(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  const landing = { target: 'main', gates: [] };
  if (integratorBox) landing.integrator = integratorBox;
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing }, null, 2)}\n`);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  const base = git(repo, ['rev-parse', 'main']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', base]);
  if (boxId) git(repo, ['config', 'landing.boxId', boxId]);
  // The stranded work: one commit on its own lane, off `main` — a job a mirror cannot drain.
  git(repo, ['checkout', '-q', '-b', LANE]);
  fs.writeFileSync(path.join(repo, 'lane.txt'), 'the stranded work\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'the stranded work']);
  const laneTip = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', 'main']);
  return { dir, repo, base, laneTip };
}

/** The 80-seconds-later flip: the commit that first sets `landing.integrator`. */
function flipIntegrator(world, integratorBox = INTEGRATOR_BOX) {
  const file = path.join(world.repo, '.ctm.json');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  parsed.landing.integrator = integratorBox;
  fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
  git(world.repo, ['add', '-A']);
  git(world.repo, ['commit', '-qm', 'the flip: landing.integrator']);
  return git(world.repo, ['rev-parse', 'main']);
}

/**
 * The stranded job exactly as an un-forwarded submit leaves it: state `queued`, IN `queue.json`'s
 * order, its lane branch carrying real commits — which is what makes it un-drainable on a mirror.
 */
function seedOrphan(world, { id = 'job-orphan-1', session = null } = {}) {
  const job = {
    contract: 1,
    id,
    repo: path.join(world.repo, '.git'),
    branch: LANE,
    tip: world.laneTip,
    title: `${id}: stranded`,
    submittedBy: { session, pid: process.pid, cwd: world.repo },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: 'main',
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
  };
  queue.enqueue(state.landingDir(world.repo), job);
  return job;
}

// --- the transport seam ---------------------------------------------------------------------------

/**
 * The ssh carrier (`deps.transport` — `forward.js#transportCarrierName` reads exactly this duck type,
 * so no `landing.integratorRemote` and no ssh binary are involved): `put` copies a file and returns the
 * path the integrator will read, `exec` runs the `land import` command line.
 */
function transport({ jobId = INTEGRATOR_JOB_ID } = {}) {
  const calls = { put: [], exec: [] };
  return {
    calls,
    async put(localPath) { calls.put.push(localPath); return `${INTEGRATOR_REPO}/tmp/${path.basename(localPath)}`; },
    async exec(argv) {
      calls.exec.push(argv);
      return { status: 0, stdout: `${JSON.stringify({ contract: 3, ok: true, jobId, state: 'queued' })}\n`, stderr: '' };
    },
  };
}

/** An integrator whose precheck REFUSED the packet (a refusal is data: status 0, `ok: false`). */
function refusingTransport({ code = 'conflict_at_submit', message = 'the target moved under this job' } = {}) {
  const calls = { put: [], exec: [] };
  return {
    calls,
    async put(localPath) { calls.put.push(localPath); return `${INTEGRATOR_REPO}/tmp/${path.basename(localPath)}`; },
    async exec(argv) {
      calls.exec.push(argv);
      return { status: 0, stdout: `${JSON.stringify({ contract: 3, ok: false, error: { code, message } })}\n`, stderr: '' };
    },
  };
}

/** A reach link that never reached the integrator at all (the 4-day case: nothing listening). */
function unreachableTransport() {
  return {
    calls: { put: [], exec: [] },
    async put(localPath) { return `${INTEGRATOR_REPO}/tmp/${path.basename(localPath)}`; },
    async exec() { return { status: 255, stdout: '', stderr: 'ssh: connect to host integrator port 22: Connection refused' }; },
  };
}

// --- driving the pass -----------------------------------------------------------------------------

function ctxOf(world) {
  return { cwd: world.repo, top: world.repo, common: world.repo, root: state.landingDir(world.repo) };
}

/**
 * ONE pass of the mirror beat — byte-for-byte the call `sync-cli.js#replayParkedForwards` makes
 * (`forward.replayAllPendingForwards(ctx, deps)`) when `bin/land.js sync --pull-only` runs on a mirror.
 */
function onePass(world, deps = {}) {
  return forward.replayAllPendingForwards(ctxOf(world), { integratorRepo: INTEGRATOR_REPO, ...deps });
}

function jobOf(world, id) {
  return queue.listJobs(state.landingDir(world.repo)).find((job) => job.id === id) || null;
}

function orderOf(world) {
  return queue.readQueue(state.landingDir(world.repo)).order;
}

function metricRows(world) {
  const dir = path.join(state.landingDir(world.repo), 'metrics');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort()
    .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n'))
    .filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function alarmRows(world) {
  return metricRows(world).filter((row) => row.event === 'mirror_active_stranded');
}

/** The wire packet the transport was handed (`put` #2 is the packet JSON; #1 is the bundle). */
function packetOf(t) {
  return JSON.parse(fs.readFileSync(t.calls.put[1], 'utf8'));
}

// --- the acceptance criteria ----------------------------------------------------------------------

describe('a mirror forwards, or alarms about, an ACTIVE job, in one pass', () => {
  test('the sweep calls a pass this module exports (the third arm\'s own API)', () => {
    // The arm in `forward.js#replayAllPendingForwards` reaches the pass as
    // `require('./sync-cli').forwardOrphanActive`. A rename there would be a runtime TypeError on a
    // 15-minute timer — the worst place to learn about one — so the name itself is pinned here.
    assert.strictEqual(typeof syncCli.forwardOrphanActive, 'function');
  });

  test('a mirror with one queued job in order forwards it within one call', async () => {
    const world = mirrorWorld();
    const job = seedOrphan(world);
    const t = transport();

    assert.deepStrictEqual(orderOf(world), [job.id], 'the fixture starts with the job in the order');

    const results = await onePass(world, { transport: t });

    assert.strictEqual(results.length, 1, 'one entry, for the one stranded job');
    assert.strictEqual(results[0].jobId, job.id);
    const after = jobOf(world, job.id);
    assert.strictEqual(after.state, 'forwarded');
    assert.strictEqual(after.reason, null, 'a forward is not a failure');
    assert.strictEqual(after.forwarded.integrator, INTEGRATOR_BOX);
    assert.strictEqual(after.forwarded.integratorJobId, INTEGRATOR_JOB_ID);
    // The invariant itself: the order no longer holds an ACTIVE job, which is the whole invariant.
    assert.deepStrictEqual(orderOf(world), []);
    assert.strictEqual(queue.ACTIVE_STATES.includes(after.state), false);
    // The packet is THIS branch against THIS box's fetched origin tip — not a local landing.
    const packet = packetOf(t);
    assert.strictEqual(packet.meta.jobId, job.id);
    assert.strictEqual(packet.meta.branch, LANE);
    assert.strictEqual(packet.meta.tip, world.laneTip);
    assert.strictEqual(packet.meta.base, world.base);
    assert.strictEqual(packet.meta.from, MIRROR_BOX);
    // …and the mirror keeps its own ledger row, the same one a submit-time forward writes.
    const row = metricRows(world).find((entry) => entry.event === 'forwarded' && entry.jobId === job.id);
    assert.ok(row, 'the forward is on the metrics channel');
    assert.strictEqual(row.integratorJobId, INTEGRATOR_JOB_ID);
    assert.strictEqual(row.from, MIRROR_BOX);
  });

  test('an integrator refusal alarms, naming the box and the job, and leaves the job queued', async () => {
    const world = mirrorWorld();
    const job = seedOrphan(world);

    const results = await onePass(world, { transport: refusingTransport() });

    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].code, 'conflict_at_submit');
    assert.strictEqual(results[0].stranded, true);
    // Never a fabricated terminal state: the job is exactly where it was, refused and un-drained.
    const after = jobOf(world, job.id);
    assert.strictEqual(after.state, 'queued');
    assert.strictEqual(queue.TERMINAL_STATES.includes(after.state), false);
    assert.strictEqual(after.forwarded, undefined);
    assert.deepStrictEqual(orderOf(world), [job.id]);
    // The alarm: one row, naming THIS box and THIS job.
    const rows = alarmRows(world);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].jobId, job.id);
    assert.strictEqual(rows[0].boxId, MIRROR_BOX);
    assert.strictEqual(rows[0].integrator, INTEGRATOR_BOX);
    assert.strictEqual(rows[0].code, 'conflict_at_submit');
    assert.strictEqual(rows[0].message, 'the target moved under this job');
    assert.strictEqual(rows[0].severity, 'structural');
    assert.strictEqual(typeof rows[0].at, 'string');
  });

  test('an unreachable integrator alarms too, and the job stays queued', async () => {
    const world = mirrorWorld();
    const job = seedOrphan(world);

    const results = await onePass(world, { transport: unreachableTransport() });

    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].code, 'integrator_unreachable');
    assert.strictEqual(jobOf(world, job.id).state, 'queued');
    assert.deepStrictEqual(orderOf(world), [job.id]);
    const rows = alarmRows(world);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].code, 'integrator_unreachable');
    assert.strictEqual(rows[0].jobId, job.id);
    assert.match(rows[0].message, /Connection refused/);
  });

  test('on an integrator the pass is a no-op — a queued job is drainable there', async () => {
    const world = mirrorWorld({ boxId: INTEGRATOR_BOX });
    const job = seedOrphan(world);
    const t = transport();

    const results = await onePass(world, { transport: t });

    assert.deepStrictEqual(results, [], 'nothing was touched');
    assert.strictEqual(jobOf(world, job.id).state, 'queued');
    assert.deepStrictEqual(orderOf(world), [job.id], 'the integrator keeps its own order');
    assert.deepStrictEqual(t.calls.put, [], 'no packet was built');
    assert.deepStrictEqual(t.calls.exec, [], 'no import was attempted');
    assert.deepStrictEqual(alarmRows(world), [], 'and nothing was alarmed');
  });

  test('the flip race — enqueued pre-flip, forwarded by the next pass', async () => {
    // The world as it was just before the flip: the committed config names no integrator.
    const world = mirrorWorld({ integratorBox: null });
    const job = seedOrphan(world);
    const preFlip = configLib.loadTargetLandingConfig(world.repo);
    assert.strictEqual(integrator.role(preFlip, world.repo).configured, false, 'pre-flip: no integrator key');

    // The submit path saw an integrator and returned null — the job was enqueued locally and
    // nothing re-checked it. This is the disposition the incident had, reproduced.
    const t = transport();
    const submitted = await forward.maybeForward(
      { ctx: ctxOf(world), config: preFlip, cwd: world.repo, job, branch: job.branch, tip: job.tip, session: null, opts: { flags: new Set() } },
      {},
    );
    assert.strictEqual(submitted, null, 'the pre-flip submit did not forward');
    assert.strictEqual(jobOf(world, job.id).state, 'queued');
    assert.deepStrictEqual(orderOf(world), [job.id]);
    // …and while the box is (still) an integrator, the pass agrees: nothing to do here.
    assert.deepStrictEqual(await onePass(world, { transport: t }), []);

    // 80 seconds later the flip lands on main and this box is a MIRROR holding an orphan job.
    flipIntegrator(world);

    const results = await onePass(world, { transport: t });

    assert.strictEqual(results.length, 1, 'the orphan is forwarded by ONE pass');
    const after = jobOf(world, job.id);
    assert.strictEqual(after.state, 'forwarded');
    assert.strictEqual(after.forwarded.integratorJobId, INTEGRATOR_JOB_ID);
    assert.deepStrictEqual(orderOf(world), [], 'the mirror holds no ACTIVE job afterwards');
  });

  test('a no-boxId mirror SUBMIT finishes its job failed/forward_failed, never queued', async () => {
    // The refusal used to be thrown
    // BEFORE `maybeForward`'s own try, so the job `resolveOwnJob` had just enqueued stayed `queued` for
    // ever — the observed 5-hour strand. It is now the try's FIRST statement, so the SAME catch that
    // finishes every other forward failure finishes this one, with the refusal's own text.
    const world = mirrorWorld({ boxId: null });
    const job = seedOrphan(world);
    const t = transport();
    const config = configLib.loadTargetLandingConfig(world.repo);

    await assert.rejects(
      () => forward.maybeForward(
        { ctx: ctxOf(world), config, cwd: world.repo, job, branch: job.branch, tip: job.tip, session: null, opts: { flags: new Set() } },
        { transport: t },
      ),
      (error) => error.code === 'forward_failed',
      'the submit path fails loudly, naming the missing box id',
    );

    const after = jobOf(world, job.id);
    assert.strictEqual(after.state, 'failed');
    assert.strictEqual(after.reason, 'forward_failed');
    assert.strictEqual(queue.TERMINAL_STATES.includes(after.state), true, 'a terminal job, not a strand');
    assert.deepStrictEqual(orderOf(world), [], 'a finished job is not left in the order');
    assert.deepStrictEqual(t.calls.put, [], 'nothing could be built, so nothing was sent');
    assert.match(after.error.message, /has no `git config landing\.boxId`/);
    // The repair names the MIRROR-side verb, never `land integrator identify --box-id
    // <integrator>` — that writes the INTEGRATOR's id into this clone and makes a SECOND integrator
    // — the exact state a mirror must never be pushed into.
    assert.match(after.error.message, /land mirror init --integrator-repo /);
    assert.doesNotMatch(after.error.message, /land integrator identify/);
  });

  test('kept: the ORPHAN SWEEP still alarms on a no-boxId mirror and leaves the job queued', async () => {
    // Changes only the SUBMIT path. The sweep (`sync-cli.js#forwardOrphanActive`) is unchanged and
    // must stay so: a pass that cannot forward an ACTIVE job ALARMS, naming the box it could not
    // name and leaving the record exactly where it was — never fabricating a terminal state. This is the
    // alarm coverage carried before the submit-path assertion above was split out.
    const world = mirrorWorld({ boxId: null });
    const job = seedOrphan(world);
    const t = transport();

    const results = await onePass(world, { transport: t });

    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].code, 'mirror_box_unnamed');
    const rows = alarmRows(world);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].jobId, job.id);
    assert.strictEqual(rows[0].boxId, null, 'the row says plainly which box could not be named');
    assert.strictEqual(jobOf(world, job.id).state, 'queued');
    assert.deepStrictEqual(t.calls.put, []);
  });

  test('a job with no branch/tip alarms rather than throwing out of the sweep', async () => {
    const world = mirrorWorld();
    const job = seedOrphan(world);
    // A record that cannot become a packet: the sweep must survive it (it runs unattended).
    queue.updateJob(state.landingDir(world.repo), job.id, { tip: null });

    const results = await onePass(world, { transport: transport() });

    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].code, 'job_not_forwardable');
    assert.strictEqual(jobOf(world, job.id).state, 'queued');
  });
});

// `land doctor`'s integrator-machine check (folded here from its own file to keep the
// tests-integration count under its ceiling). A MIRROR that forwards over the pool must name a pool
// MEMBER; when the integrator re-minted its instance id during its own switch, the mirror's cached id
// matches nothing and every forward fails PERMANENTLY. `integratorMachineState(cwd, config)` is the
// check; it reads this box's own roster, so the tests write a temp pool state and a temp git repo.
describe('land doctor integrator machine', () => {
  const { execFileSync: ldExecFileSync } = require('node:child_process');
  const LD_INTEGRATOR = 'bx-000aaa';
  const LD_LIVE = 'ctm-hosta-3456';
  const LD_DEAD = 'ctm-hosta-3456-abc123';

  function ldTmpDir(t, prefix) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function ldRepo(t, keys) {
    const dir = ldTmpDir(t, 'ldoctor-repo-');
    ldExecFileSync('git', ['init', '-q'], { cwd: dir, env: sanitizedGitEnv() });
    for (const [key, value] of Object.entries(keys)) ldExecFileSync('git', ['-C', dir, 'config', '--local', key, value], { cwd: dir, env: sanitizedGitEnv() });
    return dir;
  }

  // Point the pool reader at a temp data dir for the duration of one test.
  function ldWithPool(t, members, body) {
    const dataDir = ldTmpDir(t, 'ldoctor-pool-');
    fs.writeFileSync(path.join(dataDir, 'machine-pool.json'), JSON.stringify({ token: 'ctmpool1_abcdefghijkl.secret', members }));
    const saved = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = dataDir;
    t.after(() => {
      if (saved === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = saved;
    });
    return body();
  }

  const LD_MIRROR_CONFIG = Object.freeze({ integrator: LD_INTEGRATOR });

  test('a mirror naming a DEAD pool member FAILS with the remedy', async (t) => {
    await ldWithPool(t, [LD_LIVE], async () => {
      const cwd = ldRepo(t, { 'landing.boxId': 'bx-mirror1', 'landing.transport': 'pool', 'landing.integratorMachine': LD_DEAD });
      const state = await syncCli.integratorMachineState(cwd, LD_MIRROR_CONFIG);
      assert.equal(state.ok, false);
      assert.equal(state.detail, `landing.integratorMachine '${LD_DEAD}' is not a member of this pool; re-run the switch with --integrator-machine <successor id>`);
    });
  });

  test('a mirror naming a LIVE pool member is ok', async (t) => {
    await ldWithPool(t, [LD_LIVE], async () => {
      const cwd = ldRepo(t, { 'landing.boxId': 'bx-mirror1', 'landing.transport': 'pool', 'landing.integratorMachine': LD_LIVE });
      const state = await syncCli.integratorMachineState(cwd, LD_MIRROR_CONFIG);
      assert.deepEqual(state, { ok: true, detail: LD_LIVE });
    });
  });

  test('a mirror missing landing.integratorMachine FAILS with its own message', async (t) => {
    await ldWithPool(t, [LD_LIVE], async () => {
      const cwd = ldRepo(t, { 'landing.boxId': 'bx-mirror1', 'landing.transport': 'pool' });
      const state = await syncCli.integratorMachineState(cwd, LD_MIRROR_CONFIG);
      assert.equal(state.ok, false);
      assert.match(state.detail, /landing\.integratorMachine is not set/);
    });
  });

  test('the integrator itself is ok (not a pool mirror)', async (t) => {
    await ldWithPool(t, [LD_LIVE], async () => {
      const cwd = ldRepo(t, { 'landing.boxId': LD_INTEGRATOR, 'landing.transport': 'pool', 'landing.integratorMachine': LD_DEAD });
      const state = await syncCli.integratorMachineState(cwd, LD_MIRROR_CONFIG);
      assert.deepEqual(state, { ok: true, detail: 'not a pool mirror' });
    });
  });

  test('a mirror with a non-pool transport is ok (not a pool mirror)', async (t) => {
    await ldWithPool(t, [LD_LIVE], async () => {
      const cwd = ldRepo(t, { 'landing.boxId': 'bx-mirror1', 'landing.transport': 'ssh', 'landing.integratorMachine': LD_DEAD });
      const state = await syncCli.integratorMachineState(cwd, LD_MIRROR_CONFIG);
      assert.deepEqual(state, { ok: true, detail: 'not a pool mirror' });
    });
  });
});
