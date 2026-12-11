'use strict';
// Acceptance: the LOCAL-transport forward path.
//
// THE FEATURE. A mirror whose integrator is on the SAME HOST forwards over `landing.transport local` +
// `landing.integratorRepo <abs path of the integrator checkout>`: the packet is copied into the temp dir
// and the integrator's own `land import` runs as a LOCAL child. No scp, no ssh, no credential. It is the
// ssh carrier's {put, exec} seam with the wire removed — same packet, same import, same receiver
// dedupe — so this file deliberately installs NO ssh shims: if anything here needed one, the
// carrier would be wrong.
//
// WHAT THIS FILE DRIVES. The real `bin/land.js` CLI as a child process (`land submit`, `land wait`,
// `land integrator status`) against scratch clones under `os.tmpdir()`, and the real local carrier: the
// integrator's CLI is reachable at exactly the path the transport derives
// (`forward.integratorCliPath(A)`), so `localTransport.exec` runs the SAME `land import` production
// runs. The gate is the repo's own sentinel (`fixtures/landing/gate-sentinel.sh`) so a case that needs
// the integrator to stay MID-GATE can hold it by file and release it by file — no clock, no sleep.
//
// @test-inputs: ../lib/landing/forward.js
// @test-inputs: ../lib/landing/integrator-cli.js
// @test-inputs: ../lib/landing/config.js
// @test-inputs: ../lib/landing/queue.js
// @test-inputs: ../lib/landing/state.js
// @test-inputs: ../lib/landing/integrator.js
// @test-inputs: ../lib/landing/sync-cli.js
// @test-inputs: ../lib/landing/mirror-cli.js
// @test-inputs: ../lib/landing/cli-spec.js
// @test-inputs: ../bin/land.js
// @test-inputs: ../tests/helpers/landing-world.js
// @test-inputs: ../../../tools/git-test-env.js
// @test-inputs: fixtures/landing/gate-sentinel.sh

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const configLib = require('../lib/landing/config');
const forward = require('../lib/landing/forward');
const integrator = require('../lib/landing/integrator');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

// One registry for this file: it owns every scratch dir and every child this file spawns, releases the
// sentinel gates and waits for every recorded writer to die before removing a tree.
const world = createWorldRegistry();

after(() => world.cleanup());

// --- the fixture ----------------------------------------------------------------------------------

function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function runGit(cwd, args) {
  return world.runOk(cwd, args).trim();
}

// The value of a LOCAL git-config key, or `null` when it is UNSET. `runGit` above asserts status 0,
// and `git config --get` exits non-zero for a key that was never written — which is exactly the fact a
// WRITE-NOTHING refusal must prove. `--local` so the fixture's own repo is the only thing read.
function gitConfig(cwd, key) {
  const res = spawnSync('git', ['config', '--local', '--get', key], { cwd, env: sanitizedGitEnv(process.env), encoding: 'utf8' });
  return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

// Commit the given paths (default: everything). The CLI symlink `installCli` drops into a clone is
// deliberately NOT committed: an `add -A` in the INTEGRATOR clone would carry `packages/ctm/bin/land.js`
// into the commit it publishes, and a mirror's `land sync` fast-forward would then refuse to overwrite
// its own untracked symlink (`target_dirty`) — a fixture artefact, not the carrier under test.
function commitPaths(dir, message, paths = ['-A']) {
  runGit(dir, ['add', ...paths]);
  runGit(dir, ['commit', '-qm', message]);
  return runGit(dir, ['rev-parse', 'HEAD']);
}

function commitIn(dir, message) {
  return commitPaths(dir, message);
}

// The `land` CLI as a child process, with this world's sentinel dir on its env and `TMPDIR` pointed at
// the world's own temp directory — so the packet copies `localTransport.put` makes land inside the world
// and are removed with it, never in the host's shared `/tmp`. `node` (the argv[0] `importArgv` builds)
// is put on PATH explicitly, so the carrier's local child resolves the same runtime this file runs under.
// `session` becomes the caller session id a mirror's `land submit` REQUIRES (forward.js#assertCallerSession):
// the helper takes it by name and sets `CTM_SESSION_ID`, exactly as `tests-integration/landing-forward.test.js`
// does, rather than leaking a stray `session` env var the CLI never reads.
function land(w, cwd, args, { session = '', ...extra } = {}) {
  return world.landSync(w, cwd, args, {
    TMPDIR: w.tmp,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
    CTM_SESSION_ID: session,
    ...extra,
  });
}

function lastJson(stdout) {
  const lines = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      return JSON.parse(lines[index]);
    } catch (error) {
      /* expected: a human progress line on the same stream — keep looking for the payload */
    }
  }
  return null;
}

function jobsOf(repo) {
  return queue.listJobs(state.landingDir(repo));
}

function jobOf(repo, id) {
  return jobsOf(repo).find((job) => job.id === id) || null;
}

function orderOf(repo) {
  return queue.readQueue(state.landingDir(repo)).order;
}

function inboxRefsOf(repo) {
  return runGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/landing/inbox/'])
    .split('\n').map((line) => line.trim()).filter(Boolean).sort();
}

// The merges this integrator made for `branch` — the exactly-once assertion
// (`git log --merges`, subject `land(<branch>): <title>`). One job landed is one merge commit, but ONLY
// when the target diverged from the tip: `mkLocalWorld` advances the integrator's main for exactly that
// reason (train.js `buildBatchTrain`'s fast-forward shortcut would otherwise land the tip itself).
function mergesFor(repo, branch) {
  const out = runGit(repo, ['log', '--merges', '--format=%s', 'main']);
  return out.split('\n').map((line) => line.trim()).filter((line) => line.startsWith(`land(${branch})`));
}

// The tip is in `repo`'s main history (a ff landing and a merge landing both satisfy this).
function mainContains(repo, sha) {
  runGit(repo, ['merge-base', '--is-ancestor', sha, 'main']);
}

// Install the CLI where the transport derives it (`<repo>/<layout>/bin/land.js`), as a symlink to the
// very script this test runs — so the integrator's `land import` is THIS build, not a stale copy.
function installCli(repo) {
  const cli = forward.integratorCliPath(repo);
  const rel = path.relative(repo, cli);
  assert.ok(!rel.startsWith('..'), `the derived CLI path ${cli} must live under the integrator repo ${repo}`);
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  try { fs.unlinkSync(cli); } catch (error) { /* expected: nothing there yet */ }
  fs.symlinkSync(world.LAND, cli);
}

/**
 * One world: a bare origin, the INTEGRATOR clone A (`box-a`, the id `.ctm.json#landing.integrator`
 * names), the MIRROR clone B (`box-b`, `landing.transport local` + `landing.integratorRepo A`) and a
 * third clone C (`box-c`) used as a misconfigured target. The committed policy carries
 * `landing.publish` (so `land sync`'s mirror branch is reachable) and the sentinel gate.
 * Every clone gets the CLI symlink; nothing here ever runs scp/ssh.
 */
function mkLocalWorld({ publish = true } = {}) {
  const dir = world.mkTmp('landing-local-');
  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(sentinelDir, { recursive: true });
  // The sentinel's runner-pid walk never crosses this pid, so it can only ever record a `land.js` this
  // world spawned (never an ancestor of the test process).
  fs.writeFileSync(path.join(sentinelDir, 'stop-pid'), `${process.pid}\n`);
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });

  const origin = path.join(dir, 'origin.git');
  world.runOk(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
  const seed = path.join(dir, 'seed');
  fs.mkdirSync(seed);
  world.initRepo(seed);
  const landing = {
    target: 'main',
    gates: [{ name: 'sentinel', run: `/bin/sh ${world.SENTINEL}`, timeoutSeconds: 60 }],
    integrator: 'box-a',
    ...(publish ? { publish: { remote: 'origin', branch: 'main' } } : {}),
  };
  write(seed, '.ctm.json', `${JSON.stringify({ landing }, null, 2)}\n`);
  write(seed, '.gitignore', '.worktrees/\n');
  write(seed, 'src/base.txt', 'base\n');
  commitIn(seed, 'base');
  world.runOk(seed, ['remote', 'add', 'origin', origin]);
  world.runOk(seed, ['push', '-q', 'origin', 'main']);
  const base = runGit(seed, ['rev-parse', 'main']);

  const clone = (name, boxId) => {
    const target = path.join(dir, name);
    world.runOk(dir, ['clone', '-q', origin, target]);
    runGit(target, ['config', 'user.name', name === 'A' ? 'Local Integrator' : 'Local Mirror']);
    runGit(target, ['config', 'user.email', `${name.toLowerCase()}@landing-local.test`]);
    if (boxId) runGit(target, ['config', 'landing.boxId', boxId]);
    installCli(target);
    return target;
  };
  const A = clone('A', 'box-a');
  const B = clone('B', 'box-b');
  const C = clone('C', 'box-c');
  // The same-host carrier is selected by LOCal config only — never inferred, never a fallback.
  runGit(B, ['config', 'landing.transport', 'local']);
  runGit(B, ['config', 'landing.integratorRepo', A]);

  // The integrator's main ADVANCES one commit past the clone point, and the mirror fetches it. Without
  // this the forwarded tip would descend from the target and the landing would take the
  // fast-forward shortcut — `buildBatchTrain` returns the member's OWN commit as the train when the
  // target is an ancestor of the tip (lib/landing/train.js:355-360) — so `git log --merges` would see
  // NO `land(<branch>)` commit and the "exactly one merge" assertion would be vacuous. With
  // the target diverged the landing builds the real two-parent merge commit described above.
  write(A, 'src/integrator.txt', 'moved on\n');
  commitPaths(A, 'integrator moved on', ['src/integrator.txt']);
  runGit(A, ['push', '-q', 'origin', 'main']);
  runGit(B, ['fetch', '-q', 'origin']);
  runGit(C, ['fetch', '-q', 'origin']);
  const integratorBase = runGit(A, ['rev-parse', 'main']);

  // B's lane: a linked worktree of B on its own branch, branched off the ORIGINAL main (so the tip
  // diverges from the integrator's advanced target above), exactly as a runtime checkout hands work over.
  const lane = path.join(dir, 'lane');
  world.runOk(B, ['worktree', 'add', '-q', '-b', 'work', lane]);

  const w = { dir, sentinelDir, tmp, origin, seed, A, B, C, base, integratorBase, lane };
  return w;
}

function holdGates(w) {
  fs.writeFileSync(path.join(w.sentinelDir, 'hold'), '1\n');
}

function releaseGates(w) {
  world.releaseGates(w, 999);
}

// A job record exactly as an un-forwarded submit leaves it: `queued`, in the order, its lane carrying
// real commits — the shape the orphan sweep exists for.
function seedQueuedJob(w, { id = 'job-stranded-1', branch = 'work', tip, session = null } = {}) {
  const now = queue.nowIso();
  const job = {
    contract: 1,
    id,
    repo: path.join(w.B, '.git'),
    branch,
    tip,
    title: `${id}: stranded`,
    titleExplicit: false,
    submittedBy: { session, pid: process.pid, cwd: w.B },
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
    timestamps: { queued: now },
    gateLog: null,
  };
  queue.enqueue(state.landingDir(w.B), job);
  return job;
}

// --- The carrier tag and the declared order ------------------------------------------------

describe('the local carrier is tagged `local` and declared by config alone', () => {
  test('a local-only mirror declares exactly `local`, tagged `local` rather than `ssh`', () => {
    const w = mkLocalWorld();
    // The built carrier from B's own local config is the local one...
    const transport = forward.transportFor(w.B);
    assert.strictEqual(transport.carrier, 'local');
    // ...and the declared walk names it `local`, NOT `ssh` — a local transport also has put/exec, so
    // without the explicit tag read FIRST it would be mistaken for the ssh carrier.
    const [carrier] = forward.carriersFor(w.B);
    assert.strictEqual(carrier.name, 'local');
    assert.strictEqual(carrier.transport.carrier, 'local');
    // Declared ONLY because `landing.transport = local`; B has no `landing.integratorRemote`, so the ssh
    // carrier is not in the walk, and `local` is ordered before pool.
    assert.deepStrictEqual(forward.carriersFor(w.B).map((entry) => entry.name), ['local']);
  });

  test('a clone with no `landing.transport` declares no local carrier — it is never inferred', () => {
    const w = mkLocalWorld();
    // C is a plain clone: no transport config at all. Nothing is declared, so nothing is tried.
    assert.deepStrictEqual(forward.carriersFor(w.C).map((entry) => entry.name), []);
    // Give C a full ssh destination (remote AND repo — `carrierTransport` builds ssh only when both are
    // set, forward.js:313-315): the walk declares ssh, and still NOT local.
    runGit(w.C, ['config', 'landing.integratorRemote', 'box-a']);
    runGit(w.C, ['config', 'landing.integratorRepo', w.A]);
    assert.deepStrictEqual(forward.carriersFor(w.C).map((entry) => entry.name), ['ssh']);
  });

  test('a `local` transport with no target names the ONE missing key', () => {
    const w = mkLocalWorld();
    runGit(w.B, ['config', '--unset', 'landing.integratorRepo']);
    assert.throws(() => forward.transportFor(w.B), (error) => {
      assert.strictEqual(error.code, 'integrator_unreachable');
      assert.deepStrictEqual(error.missing, ['landing.integratorRepo']);
      return true;
    });
  });
});

// --- The same-host forward lands once ----------------------------------------------

describe('a same-host forward from B\'s worktree lands on A exactly once', () => {
  test('bundle + proofs reach A, A\'s runner lands the tip, one merge', async () => {
    const w = mkLocalWorld();
    write(w.lane, 'src/work.txt', 'work\n');
    const tip = commitIn(w.lane, 'work');

    const res = land(w, w.lane, ['submit', '--branch', 'work', '--json'], { session: 'sess-local' });
    assert.strictEqual(res.status, 0, `submit failed: ${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.ok(payload, `no payload on stdout: ${res.stdout}`);
    assert.strictEqual(payload.state, 'forwarded');
    assert.strictEqual(payload.forwarded.integrator, 'box-a');
    assert.match(payload.forwarded.integratorJobId, /^[0-9A-Za-z]+$/);
    const jobId = payload.jobId;
    const integratorJobId = payload.forwarded.integratorJobId;

    // The bundle is on A under the ref the job owns, and A's queue holds a job forwarded FROM B.
    assert.strictEqual(runGit(w.A, ['rev-parse', `refs/landing/inbox/box-b/${jobId}`]), tip);
    const remoteJob = jobOf(w.A, integratorJobId);
    assert.ok(remoteJob, 'the integrator holds a job for the forward');
    assert.strictEqual(remoteJob.tip, tip);
    assert.strictEqual(remoteJob.forwarded.from, 'box-b');
    assert.strictEqual(remoteJob.submittedBy.session, 'sess-local');

    // A's own runner lands it — `land wait` on B follows it over the SAME local transport.
    const waited = land(w, w.B, ['wait', jobId, '--timeout-s', '60']);
    assert.strictEqual(waited.status, 0, `expected the integrator's terminal state: ${waited.stdout}${waited.stderr}`);
    assert.match(waited.stdout, new RegExp(`job ${jobId} landed on box-a \\(as ${integratorJobId}\\)`), waited.stdout);
    const settled = jobOf(w.B, jobId);
    assert.strictEqual(settled.state, 'landed');
    assert.match(settled.forwarded.landedCommit, /^[0-9a-f]{40}$/, `landedCommit=${settled.forwarded.landedCommit}`);
    assert.strictEqual(runGit(w.A, ['rev-parse', 'refs/heads/main']), settled.forwarded.landedCommit, 'the commit the integrator landed is the one the mirror recorded');
    mainContains(w.A, tip);
    assert.strictEqual(mergesFor(w.A, 'work').length, 1, 'exactly one land(work) merge commit');
    assert.strictEqual(runGit(w.B, ['rev-parse', 'refs/heads/main']), w.base, 'B moved no branch');
  });
});

// --- A duplicate delivery dedupes on the integrator ----------------------------------------

describe('a resubmit of the same tip dedupes to ONE integrator job and ONE merge', () => {
  test('the integrator is held mid-gate, the tip is handed over twice, then released', async () => {
    const w = mkLocalWorld();
    holdGates(w);
    write(w.lane, 'src/dup.txt', 'dup\n');
    const tip = commitIn(w.lane, 'dup');

    const first = lastJson(land(w, w.lane, ['submit', '--branch', 'work', '--json'], { session: 'sess-1' }).stdout);
    assert.strictEqual(first.state, 'forwarded');
    // The integrator's job is non-terminal (it is gated), which is exactly the window the dedupe covers.
    await world.waitUntil(() => {
      const job = jobOf(w.A, first.forwarded.integratorJobId);
      return job && job.state === 'in_progress';
    }, 30000, 'the integrator to take the forwarded job');

    const second = lastJson(land(w, w.lane, ['submit', '--branch', 'work', '--json'], { session: 'sess-1' }).stdout);
    assert.strictEqual(second.state, 'forwarded');
    assert.notStrictEqual(second.jobId, first.jobId, 'the mirror made its own job for the resubmit');
    assert.strictEqual(second.forwarded.integratorJobId, first.forwarded.integratorJobId, 'the integrator answered with the SAME job');
    assert.strictEqual(jobsOf(w.A).length, 1, 'the integrator queued the work once');
    assert.strictEqual(jobsOf(w.B).length, 2, 'the mirror keeps both of its own records');

    releaseGates(w);
    await world.waitUntil(() => (jobOf(w.A, first.forwarded.integratorJobId) || {}).state === 'landed', 60000, 'the integrator to land the deduped job');
    mainContains(w.A, tip);
    assert.strictEqual(mergesFor(w.A, 'work').length, 1, 'a duplicate delivery never lands twice');
  });
});

// --- A wrong target is refused, and NOTHING merges ---------------------------------

describe('a misconfigured `landing.integratorRepo` is refused before anything merges', () => {
  test('the target is B\'s own checkout — integrator_unreachable, job failed/forward_failed', () => {
    const w = mkLocalWorld();
    runGit(w.B, ['config', 'landing.integratorRepo', w.B]);
    write(w.lane, 'src/self.txt', 'self\n');
    commitIn(w.lane, 'self');

    const res = land(w, w.lane, ['submit', '--branch', 'work', '--json'], { session: 'sess-self' });
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.error.code, 'integrator_unreachable');
    assert.match(payload.error.message, /own checkout/, payload.error.message);

    const jobs = jobsOf(w.B);
    assert.strictEqual(jobs.length, 1, JSON.stringify(jobs.map((job) => job.state)));
    assert.strictEqual(jobs[0].state, 'failed');
    assert.strictEqual(jobs[0].reason, 'forward_failed');
    assert.strictEqual(jobs[0].error.code, 'integrator_unreachable');
    assert.deepStrictEqual(orderOf(w.B), [], 'the refused job left the runnable order');
    assert.deepStrictEqual(jobsOf(w.A), [], 'nothing reached the real integrator');
    assert.strictEqual(runGit(w.A, ['rev-parse', 'main']), w.integratorBase, 'the integrator moved nothing');
  });

  test('the target is a clone that is not the integrator — not_integrator is relayed, no merge anywhere', () => {
    const w = mkLocalWorld();
    runGit(w.B, ['config', 'landing.integratorRepo', w.C]);
    write(w.lane, 'src/wrong.txt', 'wrong\n');
    commitIn(w.lane, 'wrong');

    const res = land(w, w.lane, ['submit', '--branch', 'work', '--json'], { session: 'sess-wrong' });
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.error.code, 'not_integrator');
    assert.match(payload.error.message, /is not the integrator/, payload.error.message);

    const jobs = jobsOf(w.B);
    assert.strictEqual(jobs.length, 1, JSON.stringify(jobs.map((job) => job.state)));
    assert.strictEqual(jobs[0].state, 'failed');
    assert.strictEqual(jobs[0].reason, 'not_integrator');
    assert.deepStrictEqual(orderOf(w.B), []);
    // Neither A nor C merged anything, and neither holds a job: the refusal is a no-op on both.
    assert.strictEqual(runGit(w.A, ['rev-parse', 'main']), w.integratorBase);
    assert.strictEqual(runGit(w.C, ['rev-parse', 'main']), w.base);
    assert.deepStrictEqual(jobsOf(w.A), []);
    assert.deepStrictEqual(jobsOf(w.C), []);
    assert.deepStrictEqual(inboxRefsOf(w.C), [], 'a refused import leaves no inbox ref behind');
  });
});

// --- The local forward probe line -------------------------------------------------------------

describe('`land integrator status` proves the local hop, or names its refusal', () => {
  test('ok (local, <repo>) with the integrator\'s own role as the proof', () => {
    const w = mkLocalWorld();
    const res = land(w, w.B, ['integrator', 'status', '--json']);
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.role, 'mirror');
    assert.strictEqual(payload.boxId, 'box-b');
    assert.deepStrictEqual(payload.forward_probe, { ok: true, local: true, repo: w.A, boxId: 'box-a', role: 'integrator' });

    const human = land(w, w.B, ['integrator', 'status']);
    assert.strictEqual(human.status, 0, human.stderr);
    assert.match(human.stdout, new RegExp(`forward: ok \\(local, ${w.A.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`), human.stdout);
  });

  test('REFUSED not_integrator when the local checkout does not integrate', () => {
    const w = mkLocalWorld();
    runGit(w.B, ['config', 'landing.integratorRepo', w.C]);
    const payload = lastJson(land(w, w.B, ['integrator', 'status', '--json']).stdout);
    assert.strictEqual(payload.forward_probe.ok, false);
    assert.strictEqual(payload.forward_probe.code, 'not_integrator');
    const human = land(w, w.B, ['integrator', 'status']);
    assert.match(human.stdout, /forward: REFUSED not_integrator/, human.stdout);
  });

  test('REFUSED integrator_unreachable when the local target is unset, and NO probe line on the integrator', () => {
    const w = mkLocalWorld();
    runGit(w.B, ['config', '--unset', 'landing.integratorRepo']);
    const payload = lastJson(land(w, w.B, ['integrator', 'status', '--json']).stdout);
    assert.strictEqual(payload.forward_probe.ok, false);
    assert.strictEqual(payload.forward_probe.code, 'integrator_unreachable');

    // A (the integrator) prints nothing new: it runs the op itself, so a forward line would invent a hop.
    const onIntegrator = lastJson(land(w, w.A, ['integrator', 'status', '--json']).stdout);
    assert.strictEqual(onIntegrator.role, 'integrator');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(onIntegrator, 'forward_probe'), false);
  });
});

// --- strand-then-heal through the sweep ----------------------------------------------------

describe('a job stranded before config is swept, forwarded once and landed once', () => {
  test('the orphan sweep forwards the queued job and A\'s runner lands it', async () => {
    const w = mkLocalWorld();
    // The lane already carries branch `work` (mkLocalWorld adds the worktree); commit there and record
    // the queued job a config-less submit would have stranded, exactly as the fixture's own record shows.
    write(w.lane, 'src/stranded.txt', 'stranded\n');
    const tip = commitIn(w.lane, 'stranded');
    const job = seedQueuedJob(w, { tip });
    assert.deepStrictEqual(orderOf(w.B), [job.id], 'the fixture starts with the job in the local order');

    // The sweep is `land sync`'s mirror arm (sync-cli.js `replayParkedForwards` → forward.js
    // `replayAllPendingForwards` → `sync-cli.js#forwardOrphanActive`), run through the real CLI so the
    // integrator's detached runner inherits the fixture environment a detached child needs. The carrier
    // is still resolved from B's OWN local config (no injected transport, no shims).
    const synced = land(w, w.B, ['sync', '--json'], { session: 'sess-stranded' });
    assert.strictEqual(synced.status, 0, `${synced.stdout}${synced.stderr}`);

    const after = jobOf(w.B, job.id);
    assert.strictEqual(after.state, 'forwarded');
    assert.strictEqual(after.forwarded.integrator, 'box-a');
    const integratorJobId = after.forwarded.integratorJobId;
    assert.ok(integratorJobId, `the sweep recorded no integrator job id: ${JSON.stringify(after.forwarded)}`);
    assert.deepStrictEqual(orderOf(w.B), [], 'the mirrored job left the runnable order');
    assert.strictEqual(jobOf(w.A, integratorJobId).forwarded.from, 'box-b');

    await world.waitUntil(() => (jobOf(w.A, integratorJobId) || {}).state === 'landed', 60000, 'the integrator to land the swept job');
    mainContains(w.A, tip);
    assert.strictEqual(mergesFor(w.A, 'work').length, 1);
  });
});

// --- The split-brain hazard is visible ----------------------------------------------------

describe('B carrying A\'s box id reports role integrator', () => {
  test('a runtime clone given the integrator\'s OWN id is no longer a mirror', () => {
    const w = mkLocalWorld();
    // The forbidden configuration — a second clone claiming the integrator's box id.
    runGit(w.B, ['config', 'landing.boxId', 'box-a']);

    const payload = lastJson(land(w, w.B, ['integrator', 'status', '--json']).stdout);
    assert.strictEqual(payload.role, 'integrator');
    assert.strictEqual(payload.boxId, 'box-a');
    // The in-process reader agrees, and `maybeForward` would return null: this box would land locally
    // instead of forwarding, starting a second runner on the same origin — the split brain to avoid.
    assert.strictEqual(integrator.role(configLib.loadTargetLandingConfig(w.B), w.B).role, 'integrator');
    assert.strictEqual(forward.requireIntegrator(w.B).role, 'integrator');
    // The check step is a grep for the minted id; pin the fact the check reads.
    assert.strictEqual(payload.boxId, runGit(w.A, ['config', 'landing.boxId']), 'both boxes would claim the same id');
  });
});

// --- meta-test: exactly-once under three deliveries -------------------------------------------

describe('meta-test — the same job delivered three ways lands once', () => {
  test('orphan sweep + explicit resubmit + replayed packet → one integrator job, one merge', async () => {
    const w = mkLocalWorld();
    holdGates(w);
    write(w.lane, 'src/once.txt', 'once\n');
    const tip = commitIn(w.lane, 'once');

    // ARM 1 — the orphan sweep: the call `land sync`'s mirror branch makes, driven through the CLI so
    // the integrator's detached runner inherits the fixture env.
    const seeded = seedQueuedJob(w, { id: 'job-once-1', tip });
    const synced = land(w, w.B, ['sync', '--json'], { session: 'sess-once' });
    assert.strictEqual(synced.status, 0, `${synced.stdout}${synced.stderr}`);
    const integratorJobId = jobOf(w.B, seeded.id).forwarded.integratorJobId;
    assert.ok(integratorJobId, JSON.stringify(jobOf(w.B, seeded.id).forwarded));
    await world.waitUntil(() => (jobOf(w.A, integratorJobId) || {}).state === 'in_progress', 30000, 'the integrator to take the swept job');

    // ARM 2 — an explicit resubmit of the same tip from B's worktree.
    const second = lastJson(land(w, w.lane, ['submit', '--branch', 'work', '--json'], { session: 'sess-once' }).stdout);
    assert.strictEqual(second.state, 'forwarded');
    assert.strictEqual(second.forwarded.integratorJobId, integratorJobId, 'the resubmit dedupes onto the same integrator job');

    // ARM 3 — the same parked packet replayed straight through the local carrier (the `landing-forward/1`
    // wire, `send`'s put/put/exec branch): the receiver's identity key (`from` + `originalJobId`) is what
    // makes this the same work, and it must be answered, never queued again.
    const config = configLib.loadTargetLandingConfig(w.B);
    const packet = forward.buildPacket(w.B, config, {
      jobId: seeded.id, base: w.base, tip, branch: 'work', session: null, boxId: 'box-b', title: seeded.title,
    });
    const transport = forward.localTransport({ repo: w.A, cwd: w.B });
    const replayed = await forward.send(packet, { transport, integratorRepo: w.A, from: 'box-b', session: null });
    assert.strictEqual(replayed.ok, true, JSON.stringify(replayed.payload));
    assert.strictEqual(replayed.integratorJobId, integratorJobId, 'a replayed packet resolves to the SAME integrator job');
    assert.strictEqual(replayed.payload.deduped, true, 'the integrator answers `deduped: true`');

    // Exactly-once: ONE integrator job for three deliveries.
    assert.strictEqual(jobsOf(w.A).length, 1, JSON.stringify(jobsOf(w.A).map((job) => job.id)));

    releaseGates(w);
    await world.waitUntil(() => (jobOf(w.A, integratorJobId) || {}).state === 'landed', 60000, 'the integrator to land the job once');
    mainContains(w.A, tip);
    assert.strictEqual(mergesFor(w.A, 'work').length, 1, 'three deliveries, one merge');
  });
});

// --- `land mirror init` — a checkout becomes a same-host forwarding MIRROR ------------------
//
// The verb that configures a checkout INTO a mirror through the CLI: it writes the three LOCAL keys it reads
// (`landing.boxId`, `landing.transport=local`, `landing.integratorRepo=<abs>`), mints the box id when
// none is given, and proves the hop with the SAME probe `land integrator status` runs. The bug it
// replaces is the repair line that told a MIRROR to run `land integrator identify --box-id <integrator>`
// — a command that writes the INTEGRATOR's own id here and makes a SECOND INTEGRATOR, which is
// how a runtime checkout can become a rogue integrator.

describe('`land mirror init` writes the three LOCAL keys, or refuses with nothing written', () => {
  test('mints `bx-<6 hex>`, writes exactly the three LOCAL keys, probe is `forward: ok`', () => {
    const w = mkLocalWorld();
    // C is a plain clone; strip its box id so the verb has to MINT one (the `--box-id`-absent path).
    runGit(w.C, ['config', '--unset', 'landing.boxId']);
    assert.strictEqual(gitConfig(w.C, 'landing.boxId'), null, 'the fixture starts C with no box id');

    const res = land(w, w.C, ['mirror', 'init', '--integrator-repo', w.A, '--json']);
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.ok, true, res.stdout);
    assert.match(payload.boxId, /^bx-[0-9a-f]{6}$/, `a minted id: ${payload.boxId}`);
    assert.strictEqual(payload.transport, 'local');
    assert.strictEqual(payload.integratorRepo, w.A);
    assert.strictEqual(payload.written, true);

    // The three keys are LOCAL and hold exactly the requested values.
    assert.strictEqual(gitConfig(w.C, 'landing.boxId'), payload.boxId);
    assert.strictEqual(gitConfig(w.C, 'landing.transport'), 'local');
    assert.strictEqual(gitConfig(w.C, 'landing.integratorRepo'), w.A);

    // The SAME probe `land integrator status` runs — the integrator's own role as the proof.
    assert.deepStrictEqual(payload.forward_probe, { ok: true, local: true, repo: w.A, boxId: 'box-a', role: 'integrator' });
  });

  test('the human output names the minted id and the local probe line', () => {
    const w = mkLocalWorld();
    runGit(w.C, ['config', '--unset', 'landing.boxId']);
    const res = land(w, w.C, ['mirror', 'init', '--integrator-repo', w.A]);
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /boxId: bx-[0-9a-f]{6} \(minted\)/, res.stdout);
    assert.match(res.stdout, new RegExp(`forward: ok \\(local, ${w.A.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`), res.stdout);
  });

  test('`--box-id <id>` names this box\'s own id and is never minted over', () => {
    const w = mkLocalWorld();
    runGit(w.C, ['config', '--unset', 'landing.boxId']);
    const res = land(w, w.C, ['mirror', 'init', '--integrator-repo', w.A, '--box-id', 'box-mirror-7', '--json']);
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.strictEqual(lastJson(res.stdout).boxId, 'box-mirror-7');
    assert.strictEqual(gitConfig(w.C, 'landing.boxId'), 'box-mirror-7');
  });

  test('a box id equal to the integrator repo\'s own id is refused, nothing written', () => {
    const w = mkLocalWorld();
    runGit(w.C, ['config', '--unset', 'landing.boxId']);
    // `box-a` is A's own `landing.boxId`; taking it here is the split brain, not a mirror.
    const res = land(w, w.C, ['mirror', 'init', '--integrator-repo', w.A, '--box-id', 'box-a', '--json']);
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    assert.strictEqual(lastJson(res.stdout).error.code, 'mirror_init_box_id_conflict');
    assert.strictEqual(gitConfig(w.C, 'landing.transport'), null, 'the refusal wrote no carrier key');
    assert.strictEqual(gitConfig(w.C, 'landing.integratorRepo'), null, 'the refusal wrote no target key');
    assert.strictEqual(gitConfig(w.C, 'landing.boxId'), null, 'the refusal wrote no box id');
  });

  test('the integrator repo resolving to THIS checkout is refused (realpath)', () => {
    const w = mkLocalWorld();
    const res = land(w, w.C, ['mirror', 'init', '--integrator-repo', w.C, '--json']);
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    assert.strictEqual(lastJson(res.stdout).error.code, 'mirror_init_self');
    assert.strictEqual(gitConfig(w.C, 'landing.transport'), null, 'a self-target wrote nothing');
    assert.strictEqual(gitConfig(w.C, 'landing.integratorRepo'), null);
  });

  test('a linked worktree of THIS checkout is the same repository (git common dir)', () => {
    const w = mkLocalWorld();
    // `w.lane` is a worktree of B: a different directory, the SAME repository.
    const res = land(w, w.B, ['mirror', 'init', '--integrator-repo', w.lane, '--json']);
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    assert.strictEqual(lastJson(res.stdout).error.code, 'mirror_init_self');
    assert.strictEqual(gitConfig(w.B, 'landing.integratorRepo'), w.A, 'B kept its real target');
  });

  test('a target that is not a git repository is refused, nothing written', () => {
    const w = mkLocalWorld();
    const notRepo = path.join(w.dir, 'not-a-repo');
    fs.mkdirSync(notRepo, { recursive: true });
    const res = land(w, w.C, ['mirror', 'init', '--integrator-repo', notRepo, '--json']);
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    assert.strictEqual(lastJson(res.stdout).error.code, 'integrator_unreachable');
    assert.strictEqual(gitConfig(w.C, 'landing.transport'), null);
  });

  test('the integrator itself cannot be made a mirror', () => {
    const w = mkLocalWorld();
    const res = land(w, w.A, ['mirror', 'init', '--integrator-repo', w.B, '--json']);
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    assert.strictEqual(lastJson(res.stdout).error.code, 'mirror_init_integrator');
  });

  test('a re-run over the same three values is a no-op that KEEPS the existing id', () => {
    const w = mkLocalWorld(); // B already is the mirror: transport local, integratorRepo A, boxId box-b
    const res = land(w, w.B, ['mirror', 'init', '--integrator-repo', w.A, '--json']);
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.written, false);
    assert.strictEqual(payload.alreadyConfigured, true);
    assert.strictEqual(payload.boxId, 'box-b', 'an existing non-integrator id is KEPT, never re-minted');
    assert.strictEqual(gitConfig(w.B, 'landing.boxId'), 'box-b');

    const human = land(w, w.B, ['mirror', 'init', '--integrator-repo', w.A]);
    assert.strictEqual(human.status, 0, human.stderr);
    assert.match(human.stdout, /already configured/, human.stdout);
  });

  test('a probe refusal exits non-zero, KEEPS the keys, and says so', () => {
    const w = mkLocalWorld();
    runGit(w.C, ['config', '--unset', 'landing.boxId']);
    // B is a MIRROR, so the probe cannot prove an integrator hop through it.
    const res = land(w, w.C, ['mirror', 'init', '--integrator-repo', w.B, '--json']);
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error, 'forward_refused');
    assert.strictEqual(payload.code, 'not_integrator');
    assert.strictEqual(payload.written, true, 'the keys are written before the probe runs');
    // ...and they STAY written: the operator fixes the refusal and re-runs the verb.
    assert.strictEqual(gitConfig(w.C, 'landing.transport'), 'local');
    assert.strictEqual(gitConfig(w.C, 'landing.integratorRepo'), w.B);
    assert.match(gitConfig(w.C, 'landing.boxId'), /^bx-[0-9a-f]{6}$/);

    const human = land(w, w.C, ['mirror', 'init', '--integrator-repo', w.B]);
    assert.strictEqual(human.status, 1, human.stdout);
    assert.match(human.stdout, /forward: REFUSED not_integrator/, human.stdout);
    assert.match(human.stdout, /the keys were already configured/, human.stdout);
  });

  test('`--integrator-repo` is required (usage error, exit 2, nothing written)', () => {
    const w = mkLocalWorld();
    const res = land(w, w.C, ['mirror', 'init', '--json']);
    assert.strictEqual(res.status, 2, `${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /usage: land mirror init --integrator-repo/, res.stderr);
    assert.strictEqual(gitConfig(w.C, 'landing.transport'), null);
  });

  test('the top-level usage text lists the new verb', () => {
    const w = mkLocalWorld();
    const res = land(w, w.C, ['mirror']); // no verb => the usage error prints the whole table
    assert.strictEqual(res.status, 2, `${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /land mirror init --integrator-repo <path> \[--box-id <id>\] \[--json\]/, res.stderr);
  });
});

// --- A forward keeps the mirror's priority on the integrator ---------------------------
//
// The failure: a mirror submitted a job with
// `--priority high`; the integrator job it forwarded to read `priority: 'normal'`, `priorityReason:
// null`. Every high/urgent submit from a mirror queued as normal on the integrator. The whole path is
// `land submit` (the mirror's own job records the level) -> `buildPacket` (the level now rides `meta`)
// -> `land import` (reads the level back through `resolveOwnJob`, recorded `via: 'forward'`). These
// cases drive the REAL CLI on both ends over the LOCAL carrier.

describe('a forwarded job keeps its priority and reason on the integrator', () => {
  test('`--priority high --reason <r>` is high with that reason on the integrator', () => {
    const w = mkLocalWorld();
    write(w.lane, 'src/prio.txt', 'prio\n');
    const tip = commitIn(w.lane, 'prio');

    const res = land(w, w.lane, ['submit', '--branch', 'work', '--priority', 'high', '--reason', 'owner asked', '--json'], { session: 'sess-prio' });
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.state, 'forwarded');

    // The mirror's OWN record is what the packet is stamped from (the forward receipt carries no
    // `priority` of its own — the level that matters is the INTEGRATOR job's, below).
    const mirror = jobOf(w.B, payload.jobId);
    assert.strictEqual(mirror.priority, 'high', 'the mirror job is high');
    assert.strictEqual(mirror.priorityHistory[mirror.priorityHistory.length - 1].via, 'submit', 'the mirror records a submit, not a forward');

    const remote = jobOf(w.A, payload.forwarded.integratorJobId);
    assert.ok(remote, 'the integrator holds the forwarded job');
    assert.strictEqual(remote.tip, tip);
    assert.strictEqual(remote.priority, 'high', 'the integrator job is high');
    const entry = remote.priorityHistory[remote.priorityHistory.length - 1];
    assert.strictEqual(entry.from, 'normal');
    assert.strictEqual(entry.to, 'high');
    assert.strictEqual(entry.reason, 'owner asked');
    assert.strictEqual(entry.via, 'forward', 'the integrator records that the level came by forward');
  });

  test('`urgent` is carried too', () => {
    const w = mkLocalWorld();
    write(w.lane, 'src/urgent.txt', 'urgent\n');
    commitIn(w.lane, 'urgent');

    const res = land(w, w.lane, ['submit', '--branch', 'work', '--priority', 'urgent', '--reason', 'hotfix', '--json'], { session: 'sess-urgent' });
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    const remote = jobOf(w.A, payload.forwarded.integratorJobId);
    assert.strictEqual(remote.priority, 'urgent', 'urgent is carried, not clamped to high');
    assert.strictEqual(remote.priorityHistory[remote.priorityHistory.length - 1].reason, 'hotfix');
  });

  test('a mirror submit with no priority stays normal (no inflation)', () => {
    const w = mkLocalWorld();
    write(w.lane, 'src/plain.txt', 'plain\n');
    commitIn(w.lane, 'plain');

    const res = land(w, w.lane, ['submit', '--branch', 'work', '--json'], { session: 'sess-plain' });
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    // Neither end inflates: the mirror records normal and the packet carries no level at all.
    assert.strictEqual(jobOf(w.B, payload.jobId).priority, 'normal', 'the mirror job is normal');
    const remote = jobOf(w.A, payload.forwarded.integratorJobId);
    assert.strictEqual(remote.priority, 'normal', 'no priority flag never inflates');
    assert.deepStrictEqual(remote.priorityHistory, []);
  });

  test('a newer commit joining an existing high job does not lower it', async () => {
    const w = mkLocalWorld();
    holdGates(w); // keep A's job MID-GATE so the second forward meets it alive (the "joins this job" window)
    write(w.lane, 'src/join.txt', 'one\n');
    commitIn(w.lane, 'one');

    const first = lastJson(land(w, w.lane, ['submit', '--branch', 'work', '--priority', 'high', '--reason', 'keep me', '--json'], { session: 'sess-join' }).stdout);
    assert.strictEqual(first.state, 'forwarded');
    await world.waitUntil(() => (jobOf(w.A, first.forwarded.integratorJobId) || {}).state === 'in_progress', 30000, 'the integrator to take the high job');

    // A NEWER commit on the same branch, same session, and NO priority flag: the mirror forwards it
    // and A chains it behind the running job — the existing high job must keep its level and reason.
    write(w.lane, 'src/join2.txt', 'two\n');
    commitIn(w.lane, 'two');
    const second = lastJson(land(w, w.lane, ['submit', '--branch', 'work', '--json'], { session: 'sess-join' }).stdout);
    assert.strictEqual(second.state, 'forwarded');
    assert.notStrictEqual(second.forwarded.integratorJobId, first.forwarded.integratorJobId, 'the newer commit is its own integrator job');

    const firstRemote = jobOf(w.A, first.forwarded.integratorJobId);
    assert.strictEqual(firstRemote.priority, 'high', 'the existing high job is not lowered');
    assert.strictEqual(firstRemote.priorityHistory[firstRemote.priorityHistory.length - 1].reason, 'keep me');
    const secondRemote = jobOf(w.A, second.forwarded.integratorJobId);
    assert.strictEqual(secondRemote.priority, 'normal', 'the newer, unflagged commit is normal');
  });
});
