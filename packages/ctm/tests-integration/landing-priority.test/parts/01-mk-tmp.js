'use strict';
const S = require('../state');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');



function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  S.tmpDirs.push(dir);
  // Every scratch root this file hands out is trusted, so a world it builds by hand under one (the repo, its worktrees) may run the gate its committed `.ctm.json` names.
  S.trustRepos(dir);
  return dir;
}

// Fixture git: no leaked GIT_* (git-test-env), no system config, no user global config.
function gitEnv(extra) {
  return {
    ...S.sanitizedGitEnv({ ...process.env, ...S.IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runOk(cwd, args) {
  const res = S.spawnSync('git', args, { cwd, env: S.sanitizedGitEnv(gitEnv()), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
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

function initRepo(dir) {
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', S.IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', S.IDENTITY.GIT_AUTHOR_EMAIL]);
}

// --- the scratch world -------------------------------------------------------------------------

// A repository with the sentinel gate configured and `.worktrees/` ignored (so the train worktree
// takes the repo-root path). The gate blocks only when the test writes `sentinel/hold`.
function mkWorld() {
  const dir = mkTmp('landing-priority-');
  const repo = path.join(dir, 'repo');
  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(repo);
  fs.mkdirSync(sentinelDir);
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'sentinel', run: `/bin/sh ${S.SENTINEL}`, timeoutSeconds: 60 }],
    },
  }, null, 2)}\n`);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, sentinelDir, base: runOk(repo, ['rev-parse', 'main']).trim() };
}

// A branch off the current HEAD that writes `files`, leaving HEAD where it was.
function makeBranch(repo, name, files) {
  const from = runOk(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  runOk(repo, ['checkout', '-q', '-b', name]);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', name]);
  runOk(repo, ['checkout', '-q', from]);
  return runOk(repo, ['rev-parse', name]).trim();
}

function addWorktree(repo, dir, branch) {
  runOk(repo, ['worktree', 'add', '-q', dir, branch]);
  return dir;
}

// One branch + worktree per name, each with a distinct file so no two tips coincide.
function addJobs(world, names) {
  const out = {};
  for (const name of names) {
    makeBranch(world.repo, name, { [`${name}.txt`]: `${name}\n` });
    out[name] = addWorktree(world.repo, path.join(world.dir, `wt-${name}`), name);
  }
  return out;
}

// --- sentinel / queue-state readers --------------------------------------------------------------

function sentinelPath(world, name) {
  return path.join(world.sentinelDir, name);
}

function readSentinel(world, name) {
  try {
    return fs.readFileSync(sentinelPath(world, name), 'utf8');
  } catch (error) {
    /* expected: the sentinel file is only created by a gate that has already run in this world */
    return '';
  }
}

function gateCount(world) {
  return Number(readSentinel(world, 'gate-count').trim()) || 0;
}

// Hold every gate open until the test says so; `release-count >= gate-count` is the sentinel's
// release condition, so a single large write frees every round.
function releaseGates(world, count = 999) {
  fs.writeFileSync(sentinelPath(world, 'release-count'), `${count}\n`);
}

function landingDir(world) {
  return path.join(world.repo, '.git', 'landing');
}

function jobs(world) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(landingDir(world), 'jobs'));
  } catch (error) {
    /* expected: nothing has been submitted in this world yet */
    return [];
  }
  return names.filter((name) => name.endsWith('.json')).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(landingDir(world), 'jobs', name), 'utf8')));
}

function jobById(world, id) {
  return jobs(world).find((job) => job.id === id) || null;
}

function queueOrder(world) {
  return JSON.parse(fs.readFileSync(path.join(landingDir(world), 'queue.json'), 'utf8')).order;
}

function metricLines(world) {
  const dir = path.join(landingDir(world), 'metrics');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: no transition has been recorded yet */
    return [];
  }
  const out = [];
  for (const name of names.slice().sort()) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean)) {
      out.push(JSON.parse(line));
    }
  }
  return out;
}

function leasePathOf(world) {
  return path.join(landingDir(world), 'runner', 'lease', 'owner.json');
}

// --- driving the CLI ---------------------------------------------------------------------------

function landEnv(world, extra) {
  return gitEnv({
    ...(world && world.sentinelDir ? { LAND_SENTINEL_DIR: world.sentinelDir } : {}),
    // No CTM session by default: every child is its own session, so the duplicate-submitter check
    // never fires by accident.
    CTM_SESSION_ID: '',
    // Runner lifetime: lib/landing/runner-launch.js hands a runner to a
    // transient `systemd-run --user --scope` unit whenever INVOCATION_ID is set, and a gate run
    // inside ctm.service exports it to every descendant — this test process included. A scratch world
    // must never ask the HOST's user manager for a unit. Cleared here, BEFORE `extra`, so a case that
    // wants the scope branch sets it back explicitly (and injects its launch).
    INVOCATION_ID: '',
    // The detached runner has to outlive its spawner (see the file header): drop the env-guard
    // preload from NODE_OPTIONS, one shared helper so this fixture cannot drift from its siblings.
    NODE_OPTIONS: S.detachedFixtureNodeOptions(),
    // Land-first is on in source; these fixtures assert the gate-first/proof path.
    LAND_FIRST: '0',
    // The warm plan is ON in source and moves one reusable `land-warm` checkout after
    // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
    // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
    LAND_WARM: '0',
    // The loopback CTM the child reads `trusted_repo_roots` from. Spread BEFORE
    // `extra`, so a case that deliberately points a child elsewhere still wins.
    ...S.trustEnv(),
    ...(extra || {}),
  });
}

function startLand(world, cwd, args, extra) {
  const child = S.spawn(process.execPath, [S.LAND, ...args], {
    cwd, env: landEnv(world, extra), stdio: ['ignore', 'pipe', 'pipe'],
  });
  S.children.add(child);
  const sink = { out: '', err: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { sink.out += chunk; });
  child.stderr.on('data', (chunk) => { sink.err += chunk; });
  const done = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      S.children.delete(child);
      resolve({ code, signal, out: sink.out, err: sink.err });
    });
  });
  return { child, done };
}

async function landAsync(world, cwd, args, extra) {
  return startLand(world, cwd, args, extra).done;
}

function landSync(world, cwd, args, extra) {
  return S.spawnSync(process.execPath, [S.LAND, ...args], {
    cwd, env: landEnv(world, extra), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
}

// The CLI writes progress to stderr and exactly one payload line to stdout.
function payloadOf(result) {
  const text = result.out === undefined ? result.stdout : result.out;
  const line = String(text || '').split('\n').map((value) => value.trim()).filter(Boolean).pop();
  assert.ok(line, `expected a JSON payload, got stdout=${JSON.stringify(text)} stderr=${JSON.stringify(result.err)}`);
  return JSON.parse(line);
}

async function waitTerminal(world, id, timeoutMs = 60000) {
  return waitUntil(() => {
    const job = jobById(world, id);
    return job && S.TERMINAL.includes(job.state) ? job : null;
  }, timeoutMs, `job ${id} to reach a terminal state`);
}

async function waitAllTerminal(world, timeoutMs = 120000) {
  return waitUntil(() => {
    const all = jobs(world);
    return all.length > 0 && all.every((job) => S.TERMINAL.includes(job.state)) ? all : null;
  }, timeoutMs, 'every job to reach a terminal state');
}

// The lease file is the only honest "the runner is done" signal: a live runner that has just taken
// its last job still counts as busy.
async function waitNoRunner(world, timeoutMs = 60000) {
  await waitUntil(() => !fs.existsSync(leasePathOf(world)), timeoutMs, 'the runner to release the lease');
}

// Submit from the job's own worktree and return the parsed payload.
async function submit(world, worktrees, name, extraArgs) {
  const result = await landAsync(world, worktrees[name], ['submit', '--json', ...(extraArgs || [])]);
  assert.strictEqual(result.code, 0, `submit ${name} failed: ${result.err}`);
  return payloadOf(result);
}

// A world whose gate is a real `sleep 30`, optionally with a `regenerate` entry that also sleeps.
function mkStopWorld(opts = {}) {
  const dir = mkTmp('landing-stop-');
  const repo = path.join(dir, 'repo');
  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(repo);
  fs.mkdirSync(sentinelDir);
  initRepo(repo);
  fs.mkdirSync(path.join(repo, 'gen'));
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, 'gen', 'INDEX.txt'), 'gen-base\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  const gateFile = path.join(dir, 'stop-gate.sh');
  fs.writeFileSync(gateFile, S.STOP_GATE);
  fs.chmodSync(gateFile, 0o755);
  const landing = {
    target: 'main',
    mode: 'serial',
    guard: false,
    gates: [{ name: 'stop-gate', run: `/bin/sh ${gateFile}`, timeoutSeconds: 180 }],
  };
  if (opts.regenerate) {
    const regenFile = path.join(dir, 'regen.sh');
    fs.writeFileSync(regenFile, opts.regenerate);
    fs.chmodSync(regenFile, 0o755);
    landing.regenerate = [{ paths: ['gen/INDEX.txt'], run: `/bin/sh ${regenFile}` }];
  }
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing }, null, 2)}\n`);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, sentinelDir, base: runOk(repo, ['rev-parse', 'main']).trim() };
}

// Commit `content` to `file` on the current branch. Used to move `main` under a branch that already
// changed the same path, which is the conflict the regenerate entry is allowed to resolve.
function commitFile(repo, file, content, message) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  return runOk(repo, ['rev-parse', 'HEAD']).trim();
}

// `kill(-pgid, 0)` -> ESRCH is the only honest proof that every process in the group is gone.
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    /* expected: ESRCH means the whole group is gone; EPERM would still mean it is alive */
    return error.code !== 'ESRCH';
  }
}

// --- The two lease paths of `land cancel --force` --------------------------

// Write an owner stamp by hand: this is exactly what a runner spawned from an older `land.js` (or
// this test process itself, standing in for "a live pid") leaves behind.
function writeLease(world, record) {
  const file = leasePathOf(world);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`);
}

// An `in_progress` job with NO runner behind it, so the only thing that decides the cancel path is
// the lease record the test writes.
function writeHeldJob(world, id) {
  const rootDir = landingDir(world);
  S.queue.writeJob(rootDir, {
    contract: 1,
    id,
    branch: `b-${id}`,
    tip: world.base,
    title: id,
    state: 'in_progress',
    submittedBy: { session: null, pid: process.pid, cwd: world.repo },
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    stopRequest: null,
    runnerPid: null,
    timestamps: { queued: S.queue.nowIso(), started: S.queue.nowIso() },
  });
  S.queue.writeQueue(rootDir, [id]);
  return rootDir;
}

// A pid the OS has already reaped — `spawnSync` only returns after the child has exited.
function reapedPid() {
  return S.spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid;
}

function mkPreemptWorld() {
  const dir = mkTmp('landing-preempt-');
  const repo = path.join(dir, 'repo');
  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(repo);
  fs.mkdirSync(sentinelDir);
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  const gateFile = path.join(dir, 'preempt-gate.sh');
  fs.writeFileSync(gateFile, S.PREEMPT_GATE);
  fs.chmodSync(gateFile, 0o755);
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'preempt-gate', run: `/bin/sh ${gateFile}`, timeoutSeconds: 180 }],
    },
  }, null, 2)}\n`);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, sentinelDir, base: runOk(repo, ['rev-parse', 'main']).trim() };
}

// The process group of every gate run so far, oldest first.
function gatePgids(world) {
  return readSentinel(world, 'gate-pgids.txt').split('\n').filter(Boolean).map(Number);
}

// Job file literals for the cases that need NO real runner: a hand-written live lease (a pid this
// test owns) is what makes `urgent` decide without one, exactly as `cancel --force` does.
function heldJob(world, id, patch) {
  return {
    contract: 1,
    id,
    branch: `b-${id}`,
    tip: world.base,
    title: id,
    submittedBy: { session: null, pid: process.pid, cwd: world.repo },
    state: 'in_progress',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    stopRequest: null,
    runnerPid: null,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    timestamps: { queued: S.queue.nowIso(), started: S.queue.nowIso() },
    gateLog: null,
    ...(patch || {}),
  };
}

function writeJobFile(world, job) {
  const dir = path.join(landingDir(world), 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${job.id}.json`), `${JSON.stringify(job)}\n`);
  return job;
}

// A live lease: `caps` decides — a runner that advertises `stop` is one that would honour the
// request, a runner without it predates the primitive.
function writeLiveLease(world, { jobId, caps }) {
  writeLease(world, {
    contract: 1,
    pid: process.pid,
    startedAt: S.queue.nowIso(),
    heartbeatAt: S.queue.nowIso(),
    token: 'preempt-test-token',
    jobId,
    host: os.hostname(),
    ...(caps === undefined ? {} : { caps }),
  });
}
exports.mkTmp = mkTmp;
exports.gitEnv = gitEnv;
exports.runOk = runOk;
exports.delay = delay;
exports.waitUntil = waitUntil;
exports.initRepo = initRepo;
exports.mkWorld = mkWorld;
exports.makeBranch = makeBranch;
exports.addWorktree = addWorktree;
exports.addJobs = addJobs;
exports.sentinelPath = sentinelPath;
exports.readSentinel = readSentinel;
exports.gateCount = gateCount;
exports.releaseGates = releaseGates;
exports.landingDir = landingDir;
exports.jobs = jobs;
exports.jobById = jobById;
exports.queueOrder = queueOrder;
exports.metricLines = metricLines;
exports.leasePathOf = leasePathOf;
exports.landEnv = landEnv;
exports.startLand = startLand;
exports.landAsync = landAsync;
exports.landSync = landSync;
exports.payloadOf = payloadOf;
exports.waitTerminal = waitTerminal;
exports.waitAllTerminal = waitAllTerminal;
exports.waitNoRunner = waitNoRunner;
exports.submit = submit;
exports.mkStopWorld = mkStopWorld;
exports.commitFile = commitFile;
exports.groupAlive = groupAlive;
exports.writeLease = writeLease;
exports.writeHeldJob = writeHeldJob;
exports.reapedPid = reapedPid;
exports.mkPreemptWorld = mkPreemptWorld;
exports.gatePgids = gatePgids;
exports.heldJob = heldJob;
exports.writeJobFile = writeJobFile;
exports.writeLiveLease = writeLiveLease;
