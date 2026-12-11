'use strict';
// abuse cases:
// what the serial queue does when sessions misbehave rather than merely overlap.
//
//   the runner is SIGKILLed mid-gate with three jobs queued; the next submitter reaps its lease
//         and every job still lands, in order.
//   ten submitters arrive inside the same instant; exactly ONE of them ever runs a gate, and the
//         order they run in is queue.json's order.
//   a foreign writer advances the target every time the gate runs; the job blocks with
//         `target_moving` after exactly three rounds and the target is never rewound.
//
// Clock-free by construction: every wait is on a file the sentinel or the queue wrote, and the only
// sleeps are the ≤5 ms polls inside `waitUntil`. The gate is `fixtures/landing/gate-sentinel.sh`,
// never this repository's own test suite.
//
// Ordering evidence: `queue.json`'s `order` array is the single ordering authority, and `enqueue` /
// `takeNextJob` append their metrics line inside the same mutex that rewrites it. Once every job is
// terminal `order` is empty, so FIFO is proven by `metrics` — the `to: 'queued'` sequence IS
// queue.json's order at the moment it was written, and the `to: 'in_progress'` sequence must match it.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { detachedFixtureNodeOptions } = require('../tests/helpers/detached-fixture-env');
// the trust fixture — the loopback CTM fake the `bin/land.js` children read
// `trusted_repo_roots` from, plus the in-process reader pin for this file's own loads.
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');

const CTM_ROOT = path.join(__dirname, '..');
const LAND = path.join(CTM_ROOT, 'bin', 'land.js');
const SENTINEL = path.join(__dirname, 'fixtures', 'landing', 'gate-sentinel.sh');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Queue Abuse Test',
  GIT_AUTHOR_EMAIL: 'landing-queue-abuse@example.com',
  GIT_COMMITTER_NAME: 'Landing Queue Abuse Test',
  GIT_COMMITTER_EMAIL: 'landing-queue-abuse@example.com',
};

// The gate's own 120 s hard bound plus slack: a wedged round fails the test, it never hangs it.
const WAIT_MS = 180000;

// job states that mean "no runner will touch this job again".
const TERMINAL = ['landed', 'failed', 'blocked', 'canceled'];

const tmpDirs = [];
const children = new Set();

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  // every scratch root this file hands out is trusted, so the `.ctm.json` gate its
  // world commits is allowed to run.
  trustRepos(dir);
  return dir;
}

// the fixture SUITES this file registers below (tests/helpers/landing-eventual-suite.js
// and landing-eventual-intake-suite.js, both driven by tests/helpers/landing-eventual-world.js) build
// their scratch repos themselves, and the suite drives the real controller, which loads each
// repo's committed `.ctm.json` IN PROCESS (`eventual-controller.js#prepareTrain` ->
// `loadTargetLandingConfig`) — so those directories have to be on this process's trust list too, and
// they are only named once the suite makes them. Trusting the run's own tmp root covers exactly that
// and nothing else: inside a test child `os.tmpdir()` IS the runner's per-run root (tools/lib-test-env.js
// re-points TMPDIR at it), landing-world's scan is bounded (depth 5, `.git`/`node_modules` skipped)
// and re-reads the current tree on every read, so a world created later is trusted for its own cases.
// `trustRepos(dir)` in mkTmp above keeps listing this file's own roots the same way it always did.
trustRepos(os.tmpdir());

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runOk(cwd, args) {
  const res = spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function waitUntil(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

function pidAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    /* expected: ESRCH — the process is gone, which is exactly what the caller waits for */
    return false;
  }
}

// --- the scratch world -------------------------------------------------------------------------

function mkWorld() {
  const dir = mkTmp('landing-abuse-');
  const repo = path.join(dir, 'repo');
  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(repo);
  fs.mkdirSync(sentinelDir);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'sentinel', run: `/bin/sh ${SENTINEL}`, timeoutSeconds: 120 }],
      // The abuse cases count gates per job (one runner, one gate per landing); batched trains have
      // their own cases in landing-queue.test.js, so this world keeps the window at one.
      batch: { max: 1 },
    },
  }, null, 2)}\n`);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, sentinelDir, base: runOk(repo, ['rev-parse', 'main']).trim() };
}

// `n` sibling branches off the current HEAD, each adding a distinct file, so no two jobs can conflict.
function makeBranches(repo, n) {
  const from = runOk(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const branches = [];
  for (let index = 1; index <= n; index += 1) {
    const name = `b${String(index).padStart(2, '0')}`;
    runOk(repo, ['checkout', '-q', '-b', name]);
    fs.writeFileSync(path.join(repo, `${name}.txt`), `${name}\n`);
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', `${name}: own file`]);
    runOk(repo, ['checkout', '-q', from]);
    branches.push(name);
  }
  return branches;
}

function commitFile(repo, file, content, message) {
  fs.writeFileSync(path.join(repo, file), content);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  return runOk(repo, ['rev-parse', 'HEAD']).trim();
}

// --- sentinel / queue-state readers --------------------------------------------------------------

function readSentinel(world, name) {
  try {
    return fs.readFileSync(path.join(world.sentinelDir, name), 'utf8');
  } catch (error) {
    /* expected: the sentinel file is only created by a gate that has already run in this world */
    return '';
  }
}

function gateCount(world) {
  return Number(readSentinel(world, 'gate-count').trim()) || 0;
}

function gatePids(world) {
  return readSentinel(world, 'gate-pids.txt').split('\n').filter(Boolean);
}

function runnerPids(world) {
  return readSentinel(world, 'runner-pids.txt').split('\n').filter(Boolean);
}

function holdGates(world) {
  fs.writeFileSync(path.join(world.sentinelDir, 'hold'), '');
  fs.writeFileSync(path.join(world.sentinelDir, 'release-count'), '0\n');
}

function releaseGates(world, count = 999) {
  fs.writeFileSync(path.join(world.sentinelDir, 'release-count'), `${count}\n`);
}

function jobs(world) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(world.repo, '.git', 'landing', 'jobs'));
  } catch (error) {
    /* expected: nothing has been submitted in this world yet */
    return [];
  }
  return names.filter((name) => name.endsWith('.json')).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(world.repo, '.git', 'landing', 'jobs', name), 'utf8')));
}

function jobById(world, id) {
  const found = jobs(world).filter((job) => job.id === id);
  assert.strictEqual(found.length, 1, `expected exactly one job ${id}`);
  return found[0];
}

function metricLines(world) {
  const dir = path.join(world.repo, '.git', 'landing', 'metrics');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: no transition has been recorded yet */
    return [];
  }
  const out = [];
  for (const name of names.slice().sort()) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch (error) {
      /* expected: a metrics file rotated away between readdir and read — older files still count */
      continue;
    }
    for (const line of raw.split('\n').filter(Boolean)) {
      try {
        out.push(JSON.parse(line));
      } catch (error) {
        // A metrics file is append-only evidence and the writer can be killed mid-append:
        // SIGKILLs the runner while it is running a gate, so the file's last line may be torn (the
        // failure: `Expected ',' or '}' after property value in JSON at position 244`). Production's own readers tolerate
        // exactly this (lib/landing/eta.js#recentTrainSeconds: "a torn final line from a process
        // killed mid-append — one unparseable row never invalidates the rows around it"), and so does
        // this reader: a torn row was never committed, and the rows the cases assert are appended by
        // live writers.
        /* expected: a torn final line from a killed writer */
        continue;
      }
    }
  }
  return out;
}

function metricSequence(world, to) {
  return metricLines(world).filter((line) => line.to === to).map((line) => line.jobId);
}

// queue.json's order at submission time, recovered from the metrics: enqueue appends its line inside
// the same mutex that appends to `order`, so the first occurrence of each id is arrival order.
function arrivalOrder(world) {
  return [...new Set(metricSequence(world, 'queued'))];
}

// `land-warm` is left out: the warm plan keeps that ONE reusable checkout alive by design
// (lib/landing/warm.js), so it is never a leaked train worktree.
function worktreeNames(world) {
  return runOk(world.repo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.basename(line.slice('worktree '.length).trim()))
    .filter((name) => name !== 'land-warm')
    .sort();
}

// --- driving the CLI ---------------------------------------------------------------------------

function landEnv(world, extra) {
  return gitEnv({
    ...(world && world.sentinelDir ? { LAND_SENTINEL_DIR: world.sentinelDir } : {}),
    CTM_SESSION_ID: '',
    // Runner lifetime: lib/landing/runner-launch.js hands a runner to a
    // transient `systemd-run --user --scope` unit whenever INVOCATION_ID is set, and a gate run inside
    // ctm.service exports it to every descendant — this test process included. A scratch world must
    // never ask the HOST's user manager for a unit; cleared BEFORE `extra` so a case can set it back.
    INVOCATION_ID: '',
    // The submit-spawned runner is a DETACHED child and is therefore re-parented as soon as
    // its submitter exits — which `tests/env-guard.js`'s parent-death watchdog reads as an orphan and
    // exits 75 on within its interval. The remote interval is the watchdog's documented test seam;
    // pushing it past the life of the file is what lets these cases observe the runner the queue is
    // specified to start. The watchdog's START-UP check is not interval-bounded, so the land children
    // also get no env-guard preload at all (one shared fixture helper — the network guard and the
    // exit tripwire stay); without it the runner exits 75 before claiming the lease and every gate
    // below never starts.
    CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
    NODE_OPTIONS: detachedFixtureNodeOptions(),
    // Land-first is on in source; these fixtures assert the gate-first/proof path (land-first-test-after).
    LAND_FIRST: '0',
    // The warm plan is ON in source and moves one reusable `land-warm` checkout after
    // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
    // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
    LAND_WARM: '0',
    // the loopback CTM this child reads `trusted_repo_roots` from. Spread BEFORE
    // `extra`, so a case that deliberately points a child elsewhere still wins.
    ...trustEnv(),
    ...(extra || {}),
  });
}

function startLand(world, args, extra) {
  const child = spawn(process.execPath, [LAND, ...args], {
    cwd: world.repo, env: landEnv(world, extra), stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const done = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      children.delete(child);
      resolve({ code, signal, out, err });
    });
  });
  return { child, done };
}

function landSync(world, args, extra) {
  return spawnSync(process.execPath, [LAND, ...args], {
    cwd: world.repo, env: landEnv(world, extra), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
}

function payloadOf(result) {
  const text = result.out === undefined ? result.stdout : result.out;
  const line = String(text || '').split('\n').map((value) => value.trim()).filter(Boolean).pop();
  assert.ok(line, `expected a JSON payload, got stdout=${JSON.stringify(text)} stderr=${JSON.stringify(result.err)}`);
  return JSON.parse(line);
}

// Every gate shell a killed runner may have orphaned, from the pid file the sentinel keeps for it.
function killGateShells(sentinelDir) {
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(sentinelDir, 'gate-pids.txt'), 'utf8');
  } catch (error) {
    /* expected: no gate ever ran in this world — nothing to clean up */
    return;
  }
  for (const pid of raw.split('\n').filter(Boolean)) {
    try {
      process.kill(Number(pid), 'SIGKILL');
    } catch (error) {
      /* expected: the gate already exited — nothing to clean up */
    }
  }
}

afterEach(() => {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch (error) {
      /* expected: the child exited between the snapshot and the kill */
    }
  }
  children.clear();
});

after(() => {
  for (const dir of tmpDirs) {
    killGateShells(path.join(dir, 'sentinel'));
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tmpDirs.length = 0;
  // drop this file's trust reader pin (the scratch roots it trusted no longer exist).
  trustedRepos._reset();
});

// - -------------------------------------------------------------------------------------

describe('the runner is killed mid-gate', () => {
  test('the next submitter reaps the dead runner and every queued job still lands, in order', async () => {
    const world = mkWorld();
    const branches = makeBranches(world.repo, 4);
    holdGates(world);

    // starts a DETACHED runner and returns at once; the runner is the process that parks inside
    // gate 1, so the submit process is already gone by the time we look for the runner's pid.
    const first = await startLand(world, ['submit', '--branch', branches[0], '--json']).done;
    assert.strictEqual(first.code, 0, first.err);
    assert.strictEqual(payloadOf(first).runner, 'self', 'a submit with no live runner starts one');
    await waitUntil(() => gateCount(world) >= 1, WAIT_MS, 'gate 1 to start');

    // Two more sessions queue behind it and, finding a live runner, return immediately.
    for (const branch of branches.slice(1, 3)) {
      // eslint-disable-next-line no-await-in-loop -- the three submits are ordered on purpose
      const queued = await startLand(world, ['submit', '--branch', branch, '--json']).done;
      assert.strictEqual(queued.code, 0, queued.err);
      assert.strictEqual(payloadOf(queued).runner, 'other', 'only one process may be the runner');
    }
    assert.strictEqual(jobs(world).length, 3, 'three jobs queued for the doomed runner');
    assert.strictEqual(gateCount(world), 1, 'the non-runners spawned no gate');

    // The runner's pid comes from the gate itself: the sentinel walks its own ancestry up to the
    // `land.js` process that spawned it. (It is a detached child, so the test never held its handle.)
    // `gate-count` above is a START observation, not a PID-publication barrier: the sentinel writes it
    // before the ancestry walk appends to `runner-pids.txt`, so readiness waits on the pid itself.
    const killedPid = await waitUntil(() => {
      const pid = Number(runnerPids(world)[0]);
      return Number.isInteger(pid) && pid > 1 ? pid : null;
    }, WAIT_MS, 'the sentinel to record the runner pid');
    const killedCmd = spawnSync('ps', ['-o', 'command=', '-p', String(killedPid)], { encoding: 'utf8' }).stdout || '';
    assert.match(killedCmd, /land\.js/, `the recorded pid must be a land.js process, got ${JSON.stringify(killedCmd)}`);
    process.kill(killedPid, 'SIGKILL');
    await waitUntil(() => !pidAlive(killedPid), WAIT_MS, 'the doomed runner to die');

    // The orphaned gate is still looping in its hold; let it exit so the reaper is not racing it.
    const orphanGates = gatePids(world);
    assert.strictEqual(orphanGates.length, 1, 'exactly one gate ran under the doomed runner');
    releaseGates(world);
    await waitUntil(() => orphanGates.every((pid) => !pidAlive(pid)), 60000, 'the orphaned gate shell to exit');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), world.base, 'nothing landed before the kill');

    // A fourth session submits: it finds a dead lease holder, reaps it, requeues the in_progress job
    // at the head, and starts the runner that drains everything.
    const reaper = await startLand(world, ['submit', '--branch', branches[3], '--json']).done;
    assert.strictEqual(reaper.code, 0, reaper.err);
    assert.strictEqual(payloadOf(reaper).runner, 'self', 'the next submitter must take over');

    // Everything landed, in arrival order, and nothing is left in flight.
    const all = await waitUntil(() => {
      const every = jobs(world);
      return every.length === 4 && every.every((job) => TERMINAL.includes(job.state)) ? every : null;
    }, WAIT_MS, 'all four jobs to reach a terminal state');
    const arrival = arrivalOrder(world);
    assert.strictEqual(arrival.length, 4, `expected four distinct jobs, got ${JSON.stringify(arrival)}`);
    assert.strictEqual(all.length, 4);
    for (const job of all) assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);

    // The reap really happened: the dead runner's in_progress job was requeued, not restarted in place.
    const reaped = metricLines(world).filter((line) => line.reason === 'runner_reaped');
    assert.strictEqual(reaped.length, 1, `expected exactly one reap, got ${JSON.stringify(reaped)}`);
    assert.strictEqual(reaped[0].jobId, arrival[0], 'the job the dead runner held is the one requeued');
    assert.strictEqual(reaped[0].from, 'in_progress');
    assert.strictEqual(reaped[0].to, 'queued');
    assert.strictEqual(reaped[0].contract, 1);

    // FIFO: the requeued job restarts at the head, then the rest run in arrival order.
    assert.deepStrictEqual(
      metricSequence(world, 'in_progress'),
      [arrival[0], ...arrival],
      'the reaped job runs first, then the queue drains in order',
    );

    // Two distinct runner processes ran gates: the killed one and the reaper. Never three.
    const distinct = [...new Set(runnerPids(world))];
    assert.strictEqual(distinct.length, 2, `expected two runner processes, got ${JSON.stringify(distinct)}`);
    assert.ok(distinct.includes(String(killedPid)), 'the doomed runner is one of the two');

    // No train worktree survives the kill — the reaper's `prepareTrainDir` cleaned up the orphan.
    assert.deepStrictEqual(worktreeNames(world), ['repo']);
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), jobById(world, arrival[arrival.length - 1]).train);
    assert.doesNotThrow(() => runOk(world.repo, ['merge-base', '--is-ancestor', world.base, 'main']));
  });
});

// - -------------------------------------------------------------------------------------

describe('ten submitters at once', () => {
  test('exactly one runner ever runs a gate, and the run order is queue.json order', async () => {
    const world = mkWorld();
    const branches = makeBranches(world.repo, 10);
    holdGates(world);

    // All ten submits run concurrently and all ten return immediately: the work happens in a detached
    // runner child, so "the submitters exited" proves nothing any more. What must be true is that
    // exactly ONE process ever works the queue.
    const results = await Promise.all(
      branches.map((branch) => startLand(world, ['submit', '--branch', branch, '--json']).done),
    );
    for (const result of results) assert.strictEqual(result.code, 0, result.err);
    const payloads = results.map(payloadOf);
    assert.strictEqual(new Set(payloads.map((payload) => payload.jobId)).size, 10, 'ten distinct jobs');

    // Wait until every job is ENQUEUED and a runner is parked inside gate 1 — the queue is then in its
    // fully-loaded state and nothing can slip past the release below.
    await waitUntil(() => jobs(world).length === 10, WAIT_MS, 'all ten jobs to be queued');
    await waitUntil(() => gateCount(world) >= 1, WAIT_MS, 'a runner to start gate 1');

    releaseGates(world);
    await waitUntil(() => {
      const every = jobs(world);
      return every.length === 10 && every.every((job) => TERMINAL.includes(job.state)) ? every : null;
    }, WAIT_MS, 'all ten jobs to reach a terminal state');

    // The gate is the witness: one distinct runner process across all ten gate invocations. Several
    // racing submitters may each start a `land run` child, but only the lease holder ever runs a gate,
    // and the losers exit without touching the queue.
    const distinct = [...new Set(runnerPids(world))];
    assert.strictEqual(distinct.length, 1, `one runner process, got ${JSON.stringify(distinct)}`);
    assert.strictEqual(gateCount(world), 10, 'ten landings, ten gate invocations');

    // The run order is queue.json's order. queue.json is kept sorted (landing priority): with every
    // job `normal`, the tie-break is arrival = the job id, which `land submit` mints BEFORE it takes the
    // mutex — so under concurrent submits it can differ from the order the enqueue metric lines were
    // appended in. The first job is taken as soon as it is enqueued; every later take happens with all
    // ten queued (gate 1 is held until then), so the other nine run in id order.
    const queued = metricSequence(world, 'queued');
    assert.strictEqual(queued.length, 10);
    const ran = metricSequence(world, 'in_progress');
    assert.deepStrictEqual(ran, [ran[0], ...queued.filter((id) => id !== ran[0]).sort()]);
    assert.strictEqual(new Set(queued).size, 10);
    assert.deepStrictEqual(
      [...queued].sort(),
      jobs(world).map((job) => job.id).sort(),
      'every queued id is one of the ten jobs',
    );

    for (const job of jobs(world)) assert.strictEqual(job.state, 'landed', `${job.id}: ${JSON.stringify(job)}`);
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), jobById(world, ran[ran.length - 1]).train);
    assert.deepStrictEqual(worktreeNames(world), ['repo'], 'no train worktree survives ten landings');
  });
});

// - -------------------------------------------------------------------------------------

describe('a foreign writer advances the target under every gate', () => {
  test('blocks with target_moving after exactly three rounds and never rewinds the target', async () => {
    const world = mkWorld();
    runOk(world.repo, ['checkout', '-q', '-b', 'b1']);
    fs.writeFileSync(path.join(world.repo, 'own.txt'), 'own\n');
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'b1: own file']);
    runOk(world.repo, ['checkout', '-q', 'main']);
    holdGates(world);

    const submit = await startLand(world, ['submit', '--branch', 'b1', '--json']).done;
    assert.strictEqual(submit.code, 0, 'the submit itself succeeds; the JOB is what blocks');
    const jobId = payloadOf(submit).jobId;

    const foreign = [];
    for (let round = 1; round <= 3; round += 1) {
      // Each round: wait for the gate to be running on THIS round's base, move the target out from
      // under it, then let the gate finish. File-coordinated, so no clock is involved.
      // eslint-disable-next-line no-await-in-loop -- rounds are strictly ordered by construction
      await waitUntil(() => gateCount(world) >= round, WAIT_MS, `gate ${round}`);
      foreign.push(commitFile(world.repo, `foreign-${round}.txt`, `foreign ${round}\n`, `foreign: advance ${round}`));
      fs.writeFileSync(path.join(world.sentinelDir, 'release-count'), `${round}\n`);
    }

    const job = await waitUntil(() => {
      const found = jobs(world).find((candidate) => candidate.id === jobId);
      return found && TERMINAL.includes(found.state) ? found : null;
    }, WAIT_MS, 'the job to reach a terminal state');
    assert.strictEqual(job.state, 'blocked');
    assert.strictEqual(job.reason, 'target_moving');
    assert.strictEqual(gateCount(world), 3, 'exactly three rounds — never a fourth');
    assert.deepStrictEqual(job.foreignCommits, foreign, 'every foreign commit is named');

    // The target is exactly where the foreign writer left it: never rewound, never advanced past it.
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), foreign[foreign.length - 1]);
    assert.strictEqual(runOk(world.repo, ['rev-list', '--count', `${world.base}..main`]).trim(), '3');
    assert.deepStrictEqual(worktreeNames(world), ['repo'], 'the blocked job leaves no train worktree');

    // the exit-code contract reports the blocked job as 1.
    const waited = landSync(world, ['wait', job.id]);
    assert.strictEqual(waited.status, 1, waited.stdout);
    assert.match(waited.stdout, /blocked \(target_moving\)/);
  });
});

// - the durable integration journal and the eventual-progress store -----------------------
// The cases for these two stores are registered from tests/helpers/landing-eventual-suite.js so this
// suite keeps file-size headroom; same tests, same process, same tier (see that module's header).
require('../tests/helpers/landing-eventual-suite');
// the eventual controller's integration acceptance suite registers the same way.
require('../tests/helpers/landing-eventual-intake-suite');
// the durable candidate reservation suite registers the same way (require + call only).
require('../tests/helpers/landing-candidate-store-suite').registerLandingCandidateStoreSuite();

// - the durable integration transaction ----------------------------------------------------
// Helpers for the eventual-control and progress paths live in
// tests/helpers/landing-eventual-world.js. These cases drive the REAL module against a throwaway Git
// repository with real stores — the ref move is the production `train.landTrain` — and inject only what
// a scratch repo cannot produce: the proof-verified engine pin, plus the one fault each case names.
(() => {
  const {
    commitFile, tipOnBranch, emptyTip, mkEventualWorld, cleanupWorlds, ref, control, progress, writeJob,
    readJob, request, projection, deps, moverSpy, storeFault, commit, recover, capture, codeOf, journalIntent,
    recordingStore, dirFsyncFault, git, train, queue, state, eventual, publicationStore, runtimePin, journal,
  } = require('../tests/helpers/landing-eventual-world');

  // A pending intent, without any ref movement: the mover refuses before it starts, so the transaction
  // journals its intent and blocks — the state every recovery case below starts from.
  function pendingCommit(world, tip) {
    writeJob(world, 'job-a', { tip });
    const mover = moverSpy({ before: () => { throw new Error('the move never started'); } });
    return capture(() => commit(world, request(world, { newOid: tip, jobPins: [{ jobId: 'job-a', tip }] }), { train: mover.module }));
  }

  function pendingIntent(world) {
    const current = control(world);
    return publicationStore.replaceControl(world.root, current.revision, {
      ...current,
      revision: current.revision + 1,
      integration: { ...current.integration, intentId: 'intent-x', expectedFrom: world.base, expectedTo: world.base },
    });
  }

  describe('integration transaction: the guarded move and its durable projection', () => {
    after(cleanupWorlds);

    test('moves the real ref, projects both pinned jobs, and clears the intent', () => {
      const world = mkEventualWorld();
      const tip = tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' });
      writeJob(world, 'job-a', { tip });
      writeJob(world, 'job-b', { tip });
      const mover = moverSpy();
      const pins = [{ jobId: 'job-a', tip }, { jobId: 'job-b', tip }];
      const result = commit(world, request(world, { newOid: tip, jobPins: pins }), { train: mover.module });

      assert.deepStrictEqual(result, { intentId: 'intent-1', oid: tip, jobIds: ['job-a', 'job-b'], disposition: 'integrated' });
      assert.strictEqual(mover.calls.length, 1, 'exactly one guarded move and no gate');
      assert.strictEqual(mover.calls[0].env.LAND_TOKEN, world.lease.token);
      assert.deepStrictEqual(JSON.parse(mover.calls[0].env.LAND_INTEGRATION_AUTH), { intentId: 'intent-1', generation: 1 });
      assert.strictEqual(ref(world), tip, 'the real main ref advanced to the train');
      assert.deepStrictEqual(
        [progress(world).revision, progress(world).integratedOid, progress(world).pendingThroughOid, progress(world).debtBatchIds, progress(world).publication],
        [2, tip, tip, ['batch-1'], 'held'],
      );
      assert.strictEqual(control(world).revision, 3, 'intent written, then cleared, one revision apart');
      assert.deepStrictEqual(
        [control(world).integration.intentId, control(world).integration.expectedFrom, control(world).integration.expectedTo],
        [null, null, null],
      );
      for (const id of ['job-a', 'job-b']) {
        assert.strictEqual(readJob(world, id).state, 'landed', id);
        assert.strictEqual(readJob(world, id).verdict, null, id);
        assert.deepStrictEqual(readJob(world, id).progress, projection(tip), id);
      }
      const intent = journalIntent(world, 'intent-1');
      assert.deepStrictEqual(
        [intent.intent.event.revision, intent.intent.event.debtBatchIds, intent.latestOutcome.event.status],
        [1, ['batch-1'], 'committed'],
      );
      assert.deepStrictEqual(recover(world), { completedIntentIds: [], blockedIntentIds: [], dispositions: {} },
        'a settled installation recovers to nothing');
      assert.deepStrictEqual(runOk(world.repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).length, 1,
        'the move never created a train worktree or ran a gate');
    });

    test('refuses every stale, unproven or unqueued transaction before the mover runs', () => {
      let branchCount = 0;
      const otherTip = (w) => {
        branchCount += 1;
        return tipOnBranch(w, `job/other-${branchCount}`, { 'other.txt': `other ${branchCount}\n` });
      };
      const pin = (w, overrides = {}) => request(w, { jobPins: [{ jobId: 'job-a', tip: w.base }], ...overrides });
      const cases = [
        ['a stale writer token', 'integration_lease_not_held', (w) => ({ ctx: { ...w.ctx, token: 'not-the-lease' } })],
        ['a stale generation', 'integration_control_mismatch', (w) => ({ req: pin(w, { generation: 2 }) })],
        ['a stale progress revision', 'integration_revision_conflict', (w) => ({ req: pin(w, { expectedRevision: 2 }) })],
        ['empty job pins', 'integration_request_invalid', (w) => ({ req: request(w, { jobPins: [] }) })],
        ['duplicate job pins', 'integration_request_invalid', (w) => ({ req: request(w, { jobPins: [{ jobId: 'job-a', tip: w.base }, { jobId: 'job-a', tip: w.base }] }) })],
        ['a pin with no job', 'integration_job_invalid', (w) => ({ req: request(w, { jobPins: [{ jobId: 'ghost', tip: w.base }] }) })],
        ['a job whose tip moved', 'integration_job_invalid', (w) => {
          const other = otherTip(w);
          writeJob(w, 'job-a', { tip: other });
          return { req: pin(w) };
        }],
        ['a cancelled job', 'integration_job_invalid', (w) => {
          writeJob(w, 'job-a', { tip: w.base, stopRequest: { kind: 'cancel', by: 'wp2-test', reason: null, at: new Date(0).toISOString() } });
          return { req: pin(w) };
        }],
        ['a moved integration ref', 'integration_base_mismatch', (w) => {
          runOk(w.repo, ['update-ref', 'refs/heads/main', otherTip(w)]);
          return { req: pin(w) };
        }],
        ['a pending integration intent', 'integration_intent_pending', (w) => {
          pendingIntent(w);
          return { req: pin(w), intent: 'intent-x' };
        }],
        ['integration debt at its cap', 'integration_debt_limit', (w) => {
          eventual.replaceProgress(w.root, 1, { ...progress(w), revision: 2, debtBatchIds: ['d1', 'd2'] });
          return { req: pin(w, { expectedRevision: 2 }) };
        }],
        ['a batch already recorded as debt', 'integration_duplicate_batch', (w) => {
          eventual.replaceProgress(w.root, 1, { ...progress(w), revision: 2, debtBatchIds: ['batch-1'] });
          return { req: pin(w, { expectedRevision: 2 }) };
        }],
        ['a pin record that moved under the proof', 'integration_pin_drift', (w) => ({
          deps: deps(w, { resolveRuntimePin: () => {
            publicationStore.writeDurableJson(runtimePin.pinFile(w.root), { ...w.pin, proofLogPath: `${w.dir}/other.log` });
            return { pin: w.pin, dir: w.dir, script: 'land.js' };
          } }),
        })],
        ['a train that does not contain the submitted tip', 'integration_oid_invalid', (w) => {
          const other = otherTip(w);
          writeJob(w, 'job-a', { tip: other });
          return { req: request(w, { jobPins: [{ jobId: 'job-a', tip: other }] }) };
        }],
      ];

      for (const [label, code, setup] of cases) {
        const world = mkEventualWorld();
        // Seed the job the default request pins, so EVERY case starts from a request that passes the
        // earlier checks and then mutates exactly the one condition it names (a case that needs a
        // different job record overwrites this one inside its own setup).
        writeJob(world, 'job-a', { tip: world.base });
        const spec = setup(world) || {};
        const mover = moverSpy();
        const error = capture(() => commit(world, spec.req || pin(world), { ...(spec.deps || {}), train: mover.module }, spec.ctx || world.ctx));
        assert.strictEqual(error && error.code, code, label);
        assert.strictEqual(mover.calls.length, 0, `${label}: the mover never ran`);
        assert.strictEqual(control(world).integration.intentId, spec.intent === undefined ? null : spec.intent,
          `${label}: no control intent was written`);
        assert.strictEqual(fs.existsSync(journal.journalDir(world.root)), false, `${label}: no journal intent was written`);
      }
    });

    test('a move that then throws is finished by recovery, never by a second move', () => {
      const world = mkEventualWorld();
      const tip = tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' });
      writeJob(world, 'job-a', { tip });
      const mover = moverSpy({ after: () => { throw new Error('mover exploded after the move'); } });
      const error = capture(() => commit(world, request(world, { newOid: tip, jobPins: [{ jobId: 'job-a', tip }] }), { train: mover.module }));

      assert.strictEqual(error.message, 'mover exploded after the move');
      assert.strictEqual(error.disposition, 'committed', 'the observed ref decides the disposition');
      assert.strictEqual(error.actualOid, tip);
      assert.strictEqual(ref(world), tip, 'the ref really moved; the throw did not undo it');
      assert.strictEqual(control(world).integration.intentId, 'intent-1', 'the intent is left for recovery');
      assert.strictEqual(progress(world).integratedOid, world.base, 'no projection is claimed from a throw');
      assert.strictEqual(readJob(world, 'job-a').state, 'queued');
      assert.strictEqual(journalIntent(world, 'intent-1').latestOutcome.event.status, 'committed');

      assert.deepStrictEqual(recover(world, { train: mover.module }).completedIntentIds, ['intent-1']);
      assert.strictEqual(mover.calls.length, 1, 'recovery never moved the ref again');
      assert.strictEqual(progress(world).integratedOid, tip);
      assert.strictEqual(readJob(world, 'job-a').state, 'landed');
      assert.strictEqual(control(world).integration.intentId, null);
    });

    test('a mover failure whose observation also fails keeps the mover error', () => {
      const world = mkEventualWorld();
      const tip = tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' });
      writeJob(world, 'job-a', { tip });
      const boom = new Error('mover exploded');
      let moving = false;
      const mover = moverSpy({ before: () => { moving = true; throw boom; } });
      // The precheck reads succeed; every read AFTER the mover ran fails. The observation is therefore
      // unknown, and the mover's own failure must be the error that surfaces.
      const blindGit = {
        ...git,
        revParseOrNull: (cwd, rev, opts) => {
          if (moving) throw new Error('injected ref read failure');
          return git.revParseOrNull(cwd, rev, opts);
        },
      };
      const error = capture(() => commit(world, request(world, { newOid: tip, jobPins: [{ jobId: 'job-a', tip }] }), { train: mover.module, git: blindGit }));
      assert.strictEqual(error, boom, 'the mover error is the error that surfaces, unchanged');
      assert.deepStrictEqual([error.disposition, error.actualOid], ['unknown', null]);
      assert.match(error.observationError.message, /injected ref read failure/);
      assert.strictEqual(ref(world), world.base, 'nothing moved, and nothing is claimed to have moved');
      assert.strictEqual(control(world).integration.intentId, 'intent-1', 'the intent is retained for recovery');
      assert.strictEqual(progress(world).integratedOid, world.base, 'no projection was claimed');
      assert.strictEqual(readJob(world, 'job-a').state, 'queued');
      assert.deepStrictEqual(journalIntent(world, 'intent-1').outcomes, [], 'an unreadable ref journals no outcome');
    });

    test('a crash before the job projections recovers idempotently and never downgrades', () => {
      const world = mkEventualWorld();
      const tip = tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' });
      writeJob(world, 'job-a', { tip });
      writeJob(world, 'job-b', { tip });
      const mover = moverSpy();
      const fault = storeFault((file) => { if (file.endsWith('job-b.json')) throw new Error('injected job projection failure'); });
      const pins = [{ jobId: 'job-a', tip }, { jobId: 'job-b', tip }];
      const error = capture(() => commit(world, request(world, { newOid: tip, jobPins: pins }), { train: mover.module, store: fault }));

      assert.match(error.message, /injected job projection failure/);
      assert.strictEqual(progress(world).integratedOid, tip, 'the progress projection landed before the crash');
      assert.strictEqual(readJob(world, 'job-a').state, 'landed');
      assert.strictEqual(readJob(world, 'job-b').state, 'queued', 'the crash stopped before job-b');
      assert.strictEqual(control(world).integration.intentId, 'intent-1');
      // A later verifier/publisher moved job-a on: the replay must not pull it back.
      const advanced = { ...readJob(world, 'job-a'), progress: { ...readJob(world, 'job-a').progress, verification: 'pass', publication: 'published' } };
      state.writeJsonAtomic(queue.jobFile(world.root, 'job-a'), advanced);

      const recording = recordingStore();
      assert.deepStrictEqual(recover(world, { store: recording.module }).completedIntentIds, ['intent-1']);
      assert.deepStrictEqual(recording.writes.map((write) => path.basename(write.file)), ['progress.json', 'job-a.json', 'job-b.json'],
        'the already-projected progress and job-a are re-written for durability, then the missing job-b');
      assert.deepStrictEqual(recording.writes[1].value, advanced, 'the re-write is byte-identical, so a stronger state survives it');
      assert.strictEqual(progress(world).revision, 2, 'the replay never advances the revision again');
      assert.deepStrictEqual(readJob(world, 'job-a').progress, advanced.progress, 'a stronger state survives the replay');
      assert.deepStrictEqual(readJob(world, 'job-b').progress, projection(tip), 'the missing projection is written');
      assert.strictEqual(control(world).integration.intentId, null);
      assert.deepStrictEqual(recover(world), { completedIntentIds: [], blockedIntentIds: [], dispositions: {} });
    });

    test('a replay refuses a retipped job and leaves the intent', () => {
      const world = mkEventualWorld();
      const tip = tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' });
      writeJob(world, 'job-a', { tip });
      const fault = storeFault(() => { throw new Error('injected early job failure'); });
      capture(() => commit(world, request(world, { newOid: tip, jobPins: [{ jobId: 'job-a', tip }] }), { store: fault }));

      const retipped = tipOnBranch(world, 'job/a-retip', { 'a2.txt': 'a2\n' });
      writeJob(world, 'job-a', { tip: retipped });
      assert.strictEqual(codeOf(() => recover(world)), 'integration_job_conflict');
      assert.strictEqual(control(world).integration.intentId, 'intent-1', 'the conflict leaves the intent for a human');
      assert.strictEqual(readJob(world, 'job-a').tip, retipped, 'the retipped job is never overwritten');
      assert.strictEqual(ref(world), tip);
    });

    test('recovery reports retry and external_move without touching the ref', () => {
      const old = mkEventualWorld();
      const oldTip = tipOnBranch(old, 'job/a', { 'a.txt': 'a\n' });
      writeJob(old, 'job-a', { tip: oldTip });
      const never = moverSpy({ before: () => { throw new Error('the move never started'); } });
      const stopped = capture(() => commit(old, request(old, { newOid: oldTip, jobPins: [{ jobId: 'job-a', tip: oldTip }] }), { train: never.module }));
      assert.strictEqual(stopped.disposition, 'retry');
      assert.strictEqual(ref(old), old.base, 'a failed move leaves the ref where it was');
      assert.strictEqual(control(old).integration.intentId, 'intent-1', 'the intent survives for recovery');
      const retried = recover(old);
      assert.deepStrictEqual([retried.blockedIntentIds, retried.dispositions['intent-1'], retried.completedIntentIds], [['intent-1'], 'retry', []]);
      assert.strictEqual(progress(old).integratedOid, old.base, 'a retry projects nothing');
      assert.strictEqual(readJob(old, 'job-a').state, 'queued');
      assert.strictEqual(control(old).integration.intentId, 'intent-1');

      const moved = mkEventualWorld();
      const movedTip = tipOnBranch(moved, 'job/a', { 'a.txt': 'a\n' });
      const elsewhere = tipOnBranch(moved, 'foreign', { 'foreign.txt': 'foreign\n' });
      writeJob(moved, 'job-a', { tip: movedTip });
      const external = moverSpy({ after: () => {
        runOk(moved.repo, ['update-ref', 'refs/heads/main', elsewhere]);
        throw new Error('a foreign writer moved the ref');
      } });
      const externalError = capture(() => commit(moved, request(moved, { newOid: movedTip, jobPins: [{ jobId: 'job-a', tip: movedTip }] }), { train: external.module }));
      assert.strictEqual(externalError.disposition, 'external_move');
      assert.strictEqual(ref(moved), elsewhere);
      const blocked = recover(moved);
      assert.deepStrictEqual([blocked.blockedIntentIds, blocked.dispositions['intent-1']], [['intent-1'], 'external_move']);
      assert.strictEqual(ref(moved), elsewhere, 'recovery never resets or re-forces a ref it did not move');
      assert.strictEqual(control(moved).publication, 'held');
      assert.strictEqual(readJob(moved, 'job-a').state, 'queued');
    });
  });

  describe('integration recovery: proofs, durability and projection drift', () => {
    after(cleanupWorlds);

    test('an unproven or moved engine pin blocks and mutates nothing', () => {
      const unproven = mkEventualWorld();
      const unprovenTip = tipOnBranch(unproven, 'job/a', { 'a.txt': 'a\n' });
      pendingCommit(unproven, unprovenTip);
      const before = control(unproven);
      const noPin = () => {
        const error = new Error('no runtime pin is recorded');
        error.code = 'runtime_pin_unproven';
        throw error;
      };
      const blocked = recover(unproven, { resolveRuntimePin: noPin });
      assert.deepStrictEqual(
        [blocked.blockedIntentIds, blocked.dispositions['intent-1'], blocked.completedIntentIds],
        [['intent-1'], 'pin_unproven', []],
      );
      assert.deepStrictEqual(control(unproven), before, 'a blocked recovery writes nothing');
      assert.strictEqual(progress(unproven).integratedOid, unproven.base);
      assert.strictEqual(readJob(unproven, 'job-a').state, 'queued');

      const drifted = mkEventualWorld();
      const driftedTip = tipOnBranch(drifted, 'job/a', { 'a.txt': 'a\n' });
      pendingCommit(drifted, driftedTip);
      const drift = recover(drifted, { resolveRuntimePin: () => {
        publicationStore.writeDurableJson(runtimePin.pinFile(drifted.root), { ...drifted.pin, proofLogPath: `${drifted.dir}/other.log` });
        return { pin: drifted.pin, dir: drifted.dir, script: 'land.js' };
      } });
      assert.deepStrictEqual([drift.blockedIntentIds, drift.dispositions['intent-1']], [['intent-1'], 'pin_drift']);
      assert.strictEqual(control(drifted).integration.intentId, 'intent-1');
    });

    test('an identity or engine disagreement blocks without rewriting the projection', () => {
      const cases = [
        ['a progress engine revision the pin never proved', { engineRevision: `${'e'.repeat(40)}:${'f'.repeat(40)}` }, 'mismatch:progress.engineRevision'],
        ['a progress publisher that is not the control publisher', { publisherId: 'someone-else' }, 'mismatch:progress.publisherId'],
        ['a progress generation the intent never saw', { generation: 2 }, 'mismatch:progress.generation'],
      ];
      for (const [label, patch, disposition] of cases) {
        const world = mkEventualWorld();
        pendingCommit(world, tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' }));
        const file = eventual.progressFile(world.root);
        publicationStore.writeDurableJson(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...patch });
        const bytes = fs.readFileSync(file, 'utf8');
        const result = recover(world);
        assert.deepStrictEqual([result.blockedIntentIds, result.dispositions['intent-1'], result.completedIntentIds], [['intent-1'], disposition, []], label);
        assert.strictEqual(fs.readFileSync(file, 'utf8'), bytes, `${label}: the record is left byte-identical`);
      }
    });

    test('a drifted progress record is reported, never overwritten', () => {
      const shapes = [
        ['the new oid at the intent revision', (current, event) => ({ ...current, integratedOid: event.newOid })],
        ['post-projection debts that are not the intent debt', (current, event) => ({ ...current, revision: current.revision + 1, integratedOid: event.newOid, debtBatchIds: ['other-batch'] })],
        ['a revision neither projection can be', (current) => ({ ...current, revision: current.revision + 2 })],
      ];
      for (const [label, mutate] of shapes) {
        const world = mkEventualWorld();
        const tip = tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' });
        writeJob(world, 'job-a', { tip });
        const mover = moverSpy({ after: () => { throw new Error('moved, then threw'); } });
        capture(() => commit(world, request(world, { newOid: tip, jobPins: [{ jobId: 'job-a', tip }] }), { train: mover.module }));
        assert.strictEqual(ref(world), tip, label);
        const file = eventual.progressFile(world.root);
        publicationStore.writeDurableJson(file, mutate(JSON.parse(fs.readFileSync(file, 'utf8')), { newOid: tip }));
        const bytes = fs.readFileSync(file, 'utf8');
        const result = recover(world);
        assert.deepStrictEqual([result.blockedIntentIds, result.dispositions['intent-1'], result.completedIntentIds], [['intent-1'], 'progress_drift', []], label);
        assert.strictEqual(fs.readFileSync(file, 'utf8'), bytes, `${label}: the drifted record is not rewritten`);
        assert.strictEqual(control(world).integration.intentId, 'intent-1', label);
        assert.strictEqual(readJob(world, 'job-a').state, 'queued', label);
      }
    });

    test('a visible-but-unsynced projection is re-written durably before the intent is cleared', () => {
      const world = mkEventualWorld();
      const tip = tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' });
      writeJob(world, 'job-a', { tip });
      const fault = dirFsyncFault();
      const brokenProgress = {
        ...eventual,
        replaceProgressLocked: (root, revision, next) => eventual.replaceProgressLocked(root, revision, next, { fsImpl: fault.fsImpl }),
      };
      const error = capture(() => commit(world, request(world, { newOid: tip, jobPins: [{ jobId: 'job-a', tip }] }), { progressStore: brokenProgress }));
      assert.strictEqual(error, fault.boom, 'the post-rename directory fsync failure is surfaced unchanged');
      assert.strictEqual(progress(world).integratedOid, tip, 'the record reached the directory before the fsync failed');
      assert.strictEqual(control(world).integration.intentId, 'intent-1');

      const recording = recordingStore();
      assert.deepStrictEqual(recover(world, { store: recording.module }).completedIntentIds, ['intent-1']);
      assert.deepStrictEqual(recording.writes.map((write) => path.basename(write.file)), ['progress.json', 'job-a.json'],
        'the progress durability barrier runs first, then the job projection');
      assert.strictEqual(recording.writes[0].value.revision, 2, 'the barrier re-writes the SAME revision');
      assert.deepStrictEqual(recording.writes[0].value, progress(world), 'the barrier writes back the record it read');
      assert.strictEqual(progress(world).revision, 2, 'durability is never faked by bumping the revision');
      assert.strictEqual(readJob(world, 'job-a').state, 'landed');
      assert.strictEqual(control(world).integration.intentId, null);
    });

    test('a failing durability barrier leaves the intent in place', () => {
      const world = mkEventualWorld();
      const tip = tipOnBranch(world, 'job/a', { 'a.txt': 'a\n' });
      writeJob(world, 'job-a', { tip });
      const fault = dirFsyncFault();
      const brokenProgress = {
        ...eventual,
        replaceProgressLocked: (root, revision, next) => eventual.replaceProgressLocked(root, revision, next, { fsImpl: fault.fsImpl }),
      };
      capture(() => commit(world, request(world, { newOid: tip, jobPins: [{ jobId: 'job-a', tip }] }), { progressStore: brokenProgress }));

      const failing = recordingStore((file) => { if (file.endsWith('progress.json')) throw new Error('injected barrier failure'); });
      const error = capture(() => recover(world, { store: failing.module }));
      assert.match(error.message, /injected barrier failure/);
      assert.deepStrictEqual(failing.writes, [], 'the barrier failed before any write was recorded');
      assert.strictEqual(control(world).integration.intentId, 'intent-1', 'the barrier gates the clear');
      assert.strictEqual(readJob(world, 'job-a').state, 'queued', 'no projection runs before the barrier');
    });
  });

  describe('buildBatchTrain: an explicit pinned base', () => {
    after(cleanupWorlds);

    test('roots the train at the pinned base, same tree or not', () => {
      const world = mkEventualWorld();
      const sameTree = emptyTip(world, 'same-tree');
      const pinned = train.buildBatchTrain(world.repo, 'main', [{ id: 'job-1', tip: sameTree }], { baseOid: world.base });
      assert.deepStrictEqual([pinned.kind, pinned.base, pinned.train], ['train', world.base, sameTree],
        'a different commit with an identical tree is still a train, so the submitted ancestry is retained');
      const legacy = train.buildBatchTrain(world.repo, 'main', [{ id: 'job-1', tip: sameTree }]);
      assert.deepStrictEqual([legacy.kind, legacy.train], ['unchanged', world.base], 'the no-option path is untouched');

      const moved = mkEventualWorld();
      const tip = tipOnBranch(moved, 'job/a', { 'a.txt': 'a\n' });
      const foreign = commitFile(moved.repo, 'foreign.txt', 'foreign\n', 'foreign');
      const built = train.buildBatchTrain(moved.repo, 'main', [{ id: 'job-1', tip }], { baseOid: moved.base });
      assert.deepStrictEqual([built.base, built.kind, built.train], [moved.base, 'train', tip],
        'the pinned base wins over a target that moved, and the member tip is kept whole');
      assert.strictEqual(runOk(moved.repo, ['rev-parse', 'main']).trim(), foreign, 'building never moves the target');
    });

    test('refuses a base that is not the exact full commit oid', () => {
      const world = mkEventualWorld();
      for (const bad of ['main', world.base.slice(0, 8), '0'.repeat(40), 'f'.repeat(40), `${world.base} `]) {
        assert.strictEqual(codeOf(() => train.buildBatchTrain(world.repo, 'main', [{ id: 'job-1', tip: world.base }], { baseOid: bad })), 'train_base_invalid', String(bad));
      }
    });
  });
})();
