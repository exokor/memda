'use strict';

// The ruling for this lane:
// landing gate commands that come from a repository's own `.ctm.json` ARE gated — but ONLY while
// enforcement is ON (`repo_trust_enforce` literal `true` together with a usable `trusted_repo_roots`
// list). This file drives the ENFORCED lane (its reader answers `enforce: true`); the flag-off cases
// pin the other half of contract rule 2, which is the incident fix.
//
//   (a) an untrusted repo's `land submit` is REFUSED with ONE actionable message naming the repo root
//       realpath and how to trust it — never a silent skip, never a fall back to autodetected gate
//       commands — and zero gate commands are executed;
//   (b) a job already QUEUED when trust is missing is HELD with reason `repo_not_trusted` (not failed
//       terminally), stays in the queue, and proceeds on the next tick once the repo is trusted;
//   (c) a trusted repo lands exactly as before;
//   (d) with enforcement OFF — the flag never written, `false`, CTM unreachable, a 401/403/404 or a
//       malformed body — NOTHING is refused and NOTHING is held: every directory is trusted, exactly
//       the earlier behaviour, which is what makes this CLI safe to run against a CTM that still runs
//       an older build.
//
// Everything is a temp directory: no real repo, no live data, no CTM process. The subprocess cases do
// start real detached runners in those temp repos, so `after()` waits for each of them to exit.

const { test, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { loadLandingConfig, loadTargetLandingConfig, wireTrustFromCtm, refreshTrustFromCtm } = require('../lib/landing/config');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const landFirst = require('../lib/landing/land-first');
const trustedRepos = require('../lib/trusted-repos');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { waitFor } = require('../../../tools/wait-for');
const lease = require('../lib/landing/lease');
const { sampleProcessBirth } = require('../lib/process-birth');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-landing-trust-'));
const GATE_SENTINEL = 'gate-ran.txt';
const LAND = require.resolve('../bin/land.js');

let trustedList = [];
let enforceFlag = true;
let counter = 0;

// Every pid that may still write under ROOT: the detached runner each `land submit` spawned (stamped
// on its job as `runnerPid`) and whoever holds a repo's runner lease. Job terminality precedes the
// runner's final queue/lease writes, so a case that waited only for a terminal job can leave a live
// runner behind; removing ROOT under it is the ENOTEMPTY this teardown exists to prevent.
function recordedWriterPids() {
  const pids = new Set();
  const repos = fs.existsSync(ROOT) ? fs.readdirSync(ROOT) : [];
  for (const name of repos) {
    const store = path.join(ROOT, name, '.git', 'landing');
    if (!fs.existsSync(store)) continue;
    for (const job of queue.listJobs(store)) pids.add(Number(job.runnerPid));
    const owner = lease.read(store);
    if (owner) pids.add(Number(owner.pid));
  }
  return [...pids].filter((pid) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
}

after(async () => {
  trustedRepos._reset();
  // Native death of every recorded writer before ROOT goes; an `unknown` sample never authorizes it.
  await waitFor(async () => {
    for (const pid of recordedWriterPids()) {
      if ((await sampleProcessBirth(pid)).state !== 'dead') return false;
    }
    return true;
  }, { intervalMs: 100, label: 'every landing runner this file started has exited' });
  fs.rmSync(ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  // The ENFORCED lane is this file's subject, so the flag is ON unless a case turns it off (the
  // `enforce:false` / absent / unreadable cases below do exactly that).
  trustedList = [];
  enforceFlag = true;
  trustedRepos.configure({
    getSetting: (key, fallback) => {
      if (key === trustedRepos.ENFORCE_KEY) return enforceFlag;
      if (key === trustedRepos.SETTING_KEY) return trustedList;
      return fallback;
    },
  });
});

afterEach(() => {
  trustedRepos._reset();
});

function trust(...dirs) {
  trustedList = [...trustedList, ...dirs.map((dir) => fs.realpathSync(dir))];
}

function revoke() {
  trustedList = [];
}

function setEnforce(value) {
  enforceFlag = value;
}

function git(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

// A real git repo whose `.ctm.json` declares a gate whose `run` writes a sentinel file. If any code
// path ever ran that gate, the sentinel would exist — which is exactly what case (a) forbids.
// `gateSentinel` is overridable so a case that WANTS the gate to run (and prove it did) can watch an
// absolute path the train worktree can still reach.
function mkRepo({ gateSentinel = GATE_SENTINEL } = {}) {
  counter += 1;
  const dir = path.join(ROOT, `repo-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'count.txt'), 'base\n');
  fs.writeFileSync(path.join(dir, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      gates: [{ name: 'sentinel', run: `printf ran > ${gateSentinel}`, timeoutSeconds: 60 }],
    },
  }, null, 2)}\n`);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'add', '-A']);
  git(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-qm', 'base']);
  return dir;
}

// --- (a) refusal at submit time ------------------------------------------------------------------

test('(a): an untrusted repo is refused with the repo realpath and the trust path, running no gate', () => {
  const repo = mkRepo();
  let error = null;
  try {
    loadLandingConfig(repo);
  } catch (e) {
    error = e;
  }
  assert.ok(error, 'the loader must refuse an untrusted repo');
  assert.equal(error.code, 'repo_not_trusted');
  assert.ok(error.message.includes(fs.realpathSync(repo)), `the message names the repo realpath: ${error.message}`);
  assert.ok(error.message.includes(`/api/admin/settings/${trustedRepos.SETTING_KEY}`), 'the message names the admin route');
  assert.ok(/Setup/.test(error.message), 'the message names the one-time Setup card');
  assert.equal(fs.existsSync(path.join(repo, GATE_SENTINEL)), false, 'zero gate commands were executed');
  assert.equal(error.repoRoot, fs.realpathSync(repo));
  assert.equal(error.setting, trustedRepos.SETTING_KEY);
});

test('(a): the target-committed policy is refused too when the repo toplevel is untrusted', () => {
  const repo = mkRepo();
  let error = null;
  try {
    loadTargetLandingConfig(repo);
  } catch (e) {
    error = e;
  }
  assert.ok(error);
  assert.equal(error.code, 'repo_not_trusted');
  assert.equal(fs.existsSync(path.join(repo, GATE_SENTINEL)), false);
});

test('(a): a repo with NO .ctm.json is not a trust question — autodetect still applies', () => {
  counter += 1;
  const dir = path.join(ROOT, `bare-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(dir, 'count.txt'), 'base\n');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'add', '-A']);
  git(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-qm', 'base']);
  const config = loadLandingConfig(dir);
  assert.equal(config.gates.length, 1);
  assert.equal(config.gates[0].name, 'npm-test');
  assert.equal(config.gates[0].run, 'npm test');
});

// --- (a-flag-off) contract rule 2: no refusal, no hold, no log line ---------------------------------
//
// The incident: `bin/land.js` runs the code on disk at every invocation while the running
// CTM is an OLDER build until a restart. That build answers an unknown settings key with `{"key":"…"}`
// (`value` omitted). Read as "nothing is trusted" it refused every submit and every runner; read
// correctly — ABSENT — enforcement is off and every directory is trusted.

test('(flag-off): an absent flag, `false`, and an unusable list all load the repo policy unharmed', () => {
  const repo = mkRepo();
  for (const value of [undefined, null, false, 'true', 1, { truthy: true }]) {
    trustedRepos._reset();
    setEnforce(value);
    trustedRepos.configure({
      getSetting: (key, fallback) => {
        if (key === trustedRepos.ENFORCE_KEY) return enforceFlag;
        if (key === trustedRepos.SETTING_KEY) return trustedList;
        return fallback;
      },
    });
    const config = loadLandingConfig(repo);
    assert.equal(config.gates[0].name, 'sentinel', `repo_trust_enforce = ${JSON.stringify(value)} must not gate`);
    assert.equal(loadTargetLandingConfig(repo).gates[0].name, 'sentinel');
  }
  // ...and an unreadable read is the same answer: OFF.
  for (const list of [undefined, null, 'nope', 7]) {
    trustedRepos._reset();
    setEnforce(true);
    trustedList = list;
    const config = loadLandingConfig(repo);
    assert.equal(config.gates[0].name, 'sentinel', `a list of ${JSON.stringify(list)} is not a list`);
  }
  trustedRepos._reset();
  trustedList = [];
  setEnforce(true);
});

test('(flag-off): no refusal, no hold and no log line with no flag at all', () => {
  trustedRepos._reset();
  const repo = mkRepo();
  const storeRoot = fs.mkdtempSync(path.join(ROOT, 'store-'));
  state.ensureDirs(storeRoot);
  seedJob(storeRoot, 'job-off', repo);
  // A reader with NO flag and NO list — an old CTM answering only the key it knows.
  trustedRepos.configure({ getSetting: (key, fallback) => (key === trustedRepos.SETTING_KEY ? undefined : fallback) });
  const lines = [];
  const original = console.warn;
  console.warn = (line) => lines.push(String(line));
  try {
    assert.equal(loadTargetLandingConfig(repo).gates[0].name, 'sentinel', 'the repo policy loads');
    // The runner's own entry point: with enforcement off this code cannot arise, and a stray one keeps
    // the ordinary terminal disposition instead of parking the job on a flag that is not set.
    const settled = queue.holdOrFailRepoNotTrusted(storeRoot, queue.readJob(storeRoot, 'job-off'), {
      code: 'repo_not_trusted', message: 'repository is not trusted', repoRoot: repo, configDir: repo,
    });
    assert.equal(settled.hold, undefined, 'never held while enforcement is off');
    assert.equal(queue.hasRepoTrustHolds(storeRoot), false);
  } finally {
    console.warn = original;
  }
  assert.deepEqual(lines, [], `an absent key is the normal state and logs nothing, got ${JSON.stringify(lines)}`);
});

// --- (c) a trusted repo lands as before ----------------------------------------------------------

test('(c): a trusted repo resolves its own gate commands exactly as before', () => {
  const repo = mkRepo();
  trust(repo);
  const config = loadLandingConfig(repo);
  assert.equal(config.gates.length, 1);
  assert.equal(config.gates[0].name, 'sentinel');
  assert.equal(config.gates[0].run, `printf ran > ${GATE_SENTINEL}`);
  assert.equal(config.target, 'main');
  const target = loadTargetLandingConfig(repo);
  assert.equal(target.gates[0].name, 'sentinel');
});

// --- (b) a job already queued is HELD, not failed ------------------------------------------------

function seedJob(root, id, cwd, { kind = null, branch = 'b1', tip = 'a'.repeat(40) } = {}) {
  queue.enqueue(root, {
    contract: state.CONTRACT,
    id,
    repo: path.join(root, '..'),
    branch,
    tip,
    title: 'b1: fixture',
    kind,
    submittedBy: { session: 'session-trust', pid: process.pid, cwd },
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
    policySource: 'refs/heads/main',
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
  });
  return queue.readJob(root, id);
}

test('(b): a queued job is HELD repo_not_trusted — still queued, still in the queue, not failed', () => {
  const storeRoot = fs.mkdtempSync(path.join(ROOT, 'store-'));
  state.ensureDirs(storeRoot);
  const repo = mkRepo();
  seedJob(storeRoot, 'job-1', repo);

  const held = queue.holdRepoNotTrusted(storeRoot, 'job-1', { repoRoot: repo });
  assert.equal(held.state, 'queued', 'a hold is not a terminal state');
  assert.equal(held.hold.reason, 'repo_not_trusted');
  assert.equal(queue.isTerminal(held), false);
  assert.deepEqual(queue.peekRunnable(storeRoot, {}), [], 'a held job is not runnable');
  assert.ok(queue.readQueue(storeRoot).order.includes('job-1'), 'the job keeps its place in the queue');
  const statusRow = queue.statusJobs(queue.listJobs(storeRoot)).find((row) => row.id === 'job-1');
  assert.ok(statusRow, 'the job stays visible in the queue view');
  assert.equal(statusRow.hold.reason, 'repo_not_trusted');
});

test('(b): after the realpath is added the next tick proceeds — the hold is released', () => {
  const storeRoot = fs.mkdtempSync(path.join(ROOT, 'store-'));
  state.ensureDirs(storeRoot);
  const repo = mkRepo();
  seedJob(storeRoot, 'job-2', repo);
  queue.holdRepoNotTrusted(storeRoot, 'job-2', { repoRoot: repo });
  assert.deepEqual(queue.peekRunnable(storeRoot, {}), []);

  // The repo becomes trusted (the settings write), then the queue tick releases the hold.
  trust(repo);
  const released = queue.releaseHold(storeRoot, 'job-2', { how: 'repo_trusted' });
  assert.equal(released.hold, undefined);
  assert.equal(released.holdHistory[released.holdHistory.length - 1].reason, 'repo_not_trusted');
  assert.deepEqual(queue.peekRunnable(storeRoot, {}), ['job-2'], 'the next tick runs it');
});

// --- (b) the release is the QUEUE TICK's, not a caller's ------------------------------------------

test('(b): the queue tick itself releases the hold — the job is TAKEN in the same tick', () => {
  const storeRoot = fs.mkdtempSync(path.join(ROOT, 'store-'));
  state.ensureDirs(storeRoot);
  const repo = mkRepo();
  seedJob(storeRoot, 'job-tick', repo);
  queue.holdRepoNotTrusted(storeRoot, 'job-tick', { repoRoot: repo, trustDir: repo });
  assert.deepEqual(queue.peekRunnable(storeRoot, {}), [], 'held ⇒ not runnable');

  // The settings write, then the very next take — the tick `bin/land.js` runs — releases and takes it.
  trust(repo);
  const members = queue.takeNextBatch(storeRoot, {});
  assert.deepEqual(members.map((member) => member.id), ['job-tick'], 'released and taken in one tick');
  const released = queue.readJob(storeRoot, 'job-tick');
  assert.equal(released.hold, undefined);
  const history = released.holdHistory[released.holdHistory.length - 1];
  assert.equal(history.reason, 'repo_not_trusted');
  assert.equal(history.how, 'repo_trusted');
});

test('(b): the hold text is the loader’s own actionable sentence, and names the command', () => {
  const storeRoot = fs.mkdtempSync(path.join(ROOT, 'store-'));
  state.ensureDirs(storeRoot);
  const repo = mkRepo();
  seedJob(storeRoot, 'job-text', repo);
  const held = queue.holdRepoNotTrusted(storeRoot, 'job-text', { repoRoot: repo, trustDir: repo });

  const text = `${held.attention.detail} ${held.attention.next_step}`;
  assert.ok(text.includes(fs.realpathSync(repo)), `the text names the repo realpath: ${text}`);
  assert.ok(text.includes(`/api/admin/settings/${trustedRepos.SETTING_KEY}`), 'the admin route is named');
  // Setup → "Trusted repos" is named FIRST, the loopback command is the from-the-machine fallback.
  assert.ok(text.includes('Trusted repos'), 'the Setup → Trusted repos section is named');
  assert.ok(text.includes('from the machine itself run: curl -X PUT http://127.0.0.1:'), 'the exact loopback command is named as the fallback');
  assert.ok(text.includes(`"${fs.realpathSync(repo)}"`), 'the command carries the directory to trust');
  assert.equal(held.hold.reason, 'repo_not_trusted');
  assert.equal(queue.isTerminal(held), false, 'a hold is never terminal');
});

// --- (b) the EM restart checklist: the FIRST tick after upgrade, two queued jobs, NO trusted roots --

// A branch off `main` carrying one commit, left checked out on `main`. Returns the branch tip.
function mkBranch(repo, name) {
  git(repo, ['checkout', '-q', '-b', name, 'main']);
  fs.writeFileSync(path.join(repo, `${name}.txt`), `${name}\n`);
  git(repo, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'add', '-A']);
  git(repo, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-qm', name]);
  const tip = git(repo, ['rev-parse', name]).trim();
  git(repo, ['checkout', '-q', 'main']);
  return tip;
}

// The runner's own per-member step, exactly as `bin/land.js#runJob` performs it: the policy is loaded
// from the SUBMITTER's worktree (`loadTargetLandingConfig`), and a `repo_not_trusted` throw becomes the
// HOLD — never a terminal `failed` and never a silent skip.
function runJobStep(storeRoot, workdir, member) {
  let refused = null;
  try {
    loadTargetLandingConfig(workdir);
  } catch (error) {
    refused = error;
  }
  if (!refused) return null;
  assert.equal(refused.code, 'repo_not_trusted', `expected a trust refusal, got ${refused.code}: ${refused.message}`);
  return queue.holdOrFailRepoNotTrusted(storeRoot, member, refused);
}

// ONE tick: the `takeNextBatch` the drain loop runs, then the runner's own per-member step above.
// `window` is the test's own — the hold/release semantics under test are per JOB, not per window, and
// a single take must not re-draw a job this process has not settled (`takeNextBatch` hands an
// `in_progress` job from a dead runner back to the head, which is exactly right for a real runner and
// would spin here).
function tick(storeRoot, workdir, window) {
  const members = queue.takeNextBatch(storeRoot, { window });
  for (const member of members) runJobStep(storeRoot, workdir, member);
  return members.map((member) => member.id).sort();
}

test('(b) EM restart checklist: the first tick after upgrade holds EVERY queued job, and the trust write releases both on the next tick', () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'upgrade-'));
  const sentinel = path.join(dir, 'gate-ran.txt');
  const repo = mkRepo({ gateSentinel: sentinel });
  const storeRoot = path.join(repo, '.git', 'landing');
  state.ensureDirs(storeRoot);
  // Two jobs, queued BEFORE any runner ticked — the upgrade case the checklist is about.
  const tipA = mkBranch(repo, 'feat-a');
  const tipB = mkBranch(repo, 'feat-b');
  seedJob(storeRoot, 'job-up-1', repo, { branch: 'feat-a', tip: tipA });
  seedJob(storeRoot, 'job-up-2', repo, { branch: 'feat-b', tip: tipB });
  const mainBefore = git(repo, ['rev-parse', 'main']).trim();

  // LAND_FIRST is at main's SOURCE DEFAULT (on): nothing in this case sets the flag.
  assert.equal(landFirst.landFirstEnabled(), true, 'LAND_FIRST must be at its main-source default here');

  // --- tick 1: NO trusted roots on the machine ---------------------------------------------------
  assert.deepEqual(trustedRepos.listTrusted(), [], 'the machine has no trusted roots');
  assert.deepEqual(tick(storeRoot, repo, 2), ['job-up-1', 'job-up-2'], 'the tick takes both jobs');

  for (const id of ['job-up-1', 'job-up-2']) {
    const job = queue.readJob(storeRoot, id);
    assert.equal(job.state, 'queued', `${id} is HELD, never terminal`);
    assert.equal(queue.isTerminal(job), false);
    assert.equal(job.hold.reason, 'repo_not_trusted');
    assert.ok(job.hold.paths.includes(fs.realpathSync(repo)), 'the hold names the repo realpath');
    assert.ok(queue.readQueue(storeRoot).order.includes(id), `${id} keeps its place in the queue`);
    const text = `${job.attention.detail} ${job.attention.next_step}`;
    assert.ok(text.includes(fs.realpathSync(repo)), `one clear message names the repo: ${text}`);
    assert.ok(text.includes(`/api/admin/settings/${trustedRepos.SETTING_KEY}`), 'and the trust route');
  }
  assert.deepEqual(queue.peekRunnable(storeRoot, {}), [], 'a held job is not runnable');
  assert.equal(queue.hasRepoTrustHolds(storeRoot), true, 'the queue knows it is waiting on trust');
  assert.equal(fs.existsSync(sentinel), false, 'zero gate commands were executed');
  assert.equal(git(repo, ['rev-parse', 'main']).trim(), mainBefore, 'nothing landed — LAND_FIRST did not land it');

  // --- the owner runs the trust command (the settings write), then the next tick -------------------
  trust(repo);
  assert.deepEqual(tick(storeRoot, repo, 2), ['job-up-1', 'job-up-2'], 'the next tick releases and takes both');
  for (const id of ['job-up-1', 'job-up-2']) {
    const job = queue.readJob(storeRoot, id);
    assert.equal(job.hold, undefined, `${id} is no longer held`);
    const last = job.holdHistory[job.holdHistory.length - 1];
    assert.equal(last.reason, 'repo_not_trusted');
    assert.equal(last.how, 'repo_trusted');
  }
  assert.equal(queue.hasRepoTrustHolds(storeRoot), false, 'nothing is waiting on trust any more');
  // ... and the released jobs are admissible by the ordinary path: the repo's OWN gate command now
  // resolves (nothing to resubmit, no special case). Landing them for real is the (a-subprocess) case.
  assert.equal(loadTargetLandingConfig(repo).gates.length, 1, 'the repo policy loads once trusted');
});

// --- (b) the BATCH path: a mid-round repo_not_trusted throw is a HOLD, never a terminal failure ----

// The batch half of the same ruling. `runBatchOnce` loads the target policy a SECOND time, after
// `batchConfigOf` already read it for the window — so a revocation between the two reaches
// `runGateFirst`'s catch. The singleton path (`bin/land.js#runJob`) turns that code into a HOLD; the
// batch path must do the same, or one member of a train is failed terminally for something that is not
// a verdict about its code.
test('(b): a batch round that hits repo_not_trusted HOLDS every member — it never fails them', async (t) => {
  // Under LAND_FIRST (default ON) a gate-first round is a singleton: `singletonFallback` requeues
  // every member but the first before anything runs, so the multi-member round this case is about
  // only exists with it off (the same pin landing-batch-attribution.test.js uses).
  const savedLandFirst = process.env.LAND_FIRST;
  process.env.LAND_FIRST = '0';
  t.after(() => { if (savedLandFirst === undefined) delete process.env.LAND_FIRST; else process.env.LAND_FIRST = savedLandFirst; });
  const storeRoot = fs.mkdtempSync(path.join(ROOT, 'store-batch-'));
  state.ensureDirs(storeRoot);
  const repo = mkRepo();
  // Loaded BEFORE the part below, so the split entry owns the module and the part is the cached copy.
  const batchRunner = require('../lib/landing/batch-runner');
  const S = require('../lib/landing/batch-runner/state');

  // Two members of ONE batch, in the state `takeNextBatch` leaves them in.
  const members = ['job-b-1', 'job-b-2'].map((id, index) => {
    const job = seedJob(storeRoot, id, repo, { branch: `batch-${index}`, tip: String(index + 1).repeat(40) });
    const member = { ...job, state: 'in_progress', batch: { id: 'batch-trust', attempt: 1 } };
    queue.writeJob(storeRoot, member);
    return member;
  });

  const progress = [];
  batchRunner.configure({ progress: (line) => progress.push(line), submitterWorkdir: () => repo });

  // The policy load inside `runBatchOnce` throws the REAL refusal (an untrusted repo's own
  // `.ctm.json`) — exactly what a revocation between `batchConfigOf` and the run produces.
  const savedLoad = S.loadTargetLandingConfig;
  S.loadTargetLandingConfig = (workdir) => loadTargetLandingConfig(workdir);
  t.after(() => { S.loadTargetLandingConfig = savedLoad; });

  const { runGateFirst } = require('../lib/landing/batch-runner/parts/02-fail-memo');
  const settled = await runGateFirst({ root: storeRoot, cwd: repo }, members, null, null);

  assert.deepEqual(settled.map((job) => job.id).sort(), ['job-b-1', 'job-b-2'], 'both members come back settled');
  for (const id of ['job-b-1', 'job-b-2']) {
    const job = queue.readJob(storeRoot, id);
    assert.equal(job.state, 'queued', `${id} is HELD, not failed`);
    assert.equal(queue.isTerminal(job), false, `${id} is never terminal`);
    assert.equal(job.error, undefined, `${id} carries no terminal error`);
    assert.equal(job.hold.reason, 'repo_not_trusted');
    assert.equal(job.hold.trustDir, fs.realpathSync(repo), 'the hold names the directory a trust check compares');
  }
  assert.ok(queue.hasRepoTrustHolds(storeRoot), 'the queue knows it is waiting on trust, not on code');
  assert.deepEqual(queue.peekRunnable(storeRoot, {}), [], 'a held member is not runnable');
  assert.ok(progress.some((line) => /repo_not_trusted/.test(line)), `the round reports the code it stopped on: ${progress}`);
});

// The same checklist question asked of the REAL CLI, and the part of the answer the tick above cannot
// show: while enforcement is ON with an empty trust list the runner never even reaches a take —
// `land run` refuses at the door (`cmdRun` → `forward.requireIntegrator` → the same
// `loadTargetLandingConfig` refusal), and the queued jobs are left exactly as they were. Nothing is
// dropped, nothing is failed, no gate command runs. The flag-off half of the case pins the incident
// fix: the SAME machine, the same empty list, an OLD build that answers only `trusted_repo_roots` — the
// runner starts and takes the job instead of refusing it.
test('(b) EM restart checklist: `land run` refuses at the door only while enforcement is ON', async () => {
  trustedRepos._reset(); // the CHILD does the read here
  const fake = await startFakeCtm({ enforce: true, list: [] });
  try {
    const repo = mkRepo();
    const storeRoot = path.join(repo, '.git', 'landing');
    state.ensureDirs(storeRoot);
    seedJob(storeRoot, 'job-door', repo);

    const run = await runLand(['run', '--once'], { cwd: repo, baseUrl: fake.url });
    assert.notEqual(run.code, 0, `the runner must refuse, got: ${run.out}${run.err}`);
    assert.match(run.err, /is not trusted/, run.err);
    assert.ok(run.err.includes(fs.realpathSync(repo)), 'the refusal names the repo realpath');

    const job = queue.readJob(storeRoot, 'job-door');
    assert.equal(job.state, 'queued', 'the job is untouched — not dropped, not failed');
    assert.equal(job.hold, undefined, 'the runner never got far enough to hold it');
    assert.ok(queue.readQueue(storeRoot).order.includes('job-door'), 'and it keeps its place');
    assert.equal(fs.existsSync(path.join(repo, GATE_SENTINEL)), false, 'zero gate commands were executed');

    // ...and the same command against a CTM that has never written the flag: no refusal, no
    // `repo_not_trusted`, the runner starts and takes the job. That is the earlier behaviour.
    fake.setEnforce(undefined);
    const runOff = await runLand(['run', '--once'], { cwd: repo, baseUrl: fake.url });
    assert.ok(!/is not trusted|repo_not_trusted/.test(`${runOff.out}${runOff.err}`), `no gate may fire with the flag absent: ${runOff.out}${runOff.err}`);
  } finally {
    await fake.close();
  }
});

// --- the trust list CTM could not be read --------------------------------------------------------
// Contract rule 2: a read that fails — CTM unreachable, 401/403/404, a malformed body — is NOT "this
// repo is untrusted" and NOT "nothing is trusted". It is a FAILED read, so enforcement is OFF and every
// directory is trusted: the earlier behaviour, which is the whole point of the fix (the incident was
// this read failing against a build that had not been restarted). The read itself is
// `bin/land.js`'s (lib/trusted-repos.js#wireFromCtm). It logs nothing: the reason stays on the read result.

async function expectEnforcementOff(read) {
  assert.equal(read.enforce, false, 'a failed read is enforcement OFF');
  assert.equal(read.state, 'unreadable');
  assert.ok(read.reason, 'the tri-state says why');
  return read;
}

test('(read): CTM unreachable ⇒ enforcement OFF, every repo trusted, reason named once', async () => {
  trustedRepos._reset(); // this case is about the CTM read itself, not the file's own reader
  const repo = mkRepo();
  const lines = [];
  const original = console.warn;
  console.warn = (line) => lines.push(String(line));
  try {
    const read = await expectEnforcementOff(await wireTrustFromCtm({
      baseUrl: 'http://127.0.0.1:1/',
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1'); },
    }));
    assert.match(read.reason, /CTM could not be read/);
    // The drain loop's own tick re-reads (`refreshTrustFromCtm`); a still-unreachable CTM stays OFF.
    const refreshed = await refreshTrustFromCtm();
    assert.equal(refreshed.enforce, false);

    // The policy loads — the repo's own gate resolves, nothing is refused and nothing is held.
    const config = loadTargetLandingConfig(repo);
    assert.equal(config.gates[0].name, 'sentinel', 'an unreachable CTM never refuses a repo');
    assert.equal(trustedRepos.isTrustedConfigDir(repo), true);
  } finally {
    console.warn = original;
  }
  // Silent: a CLI that cannot reach its CTM prints exactly what it printed before.
  assert.deepEqual(lines, [], `an unreachable CTM logs nothing: ${JSON.stringify(lines)}`);
});

test('(read): a 401/403/404 answer and a malformed body are failures too — never "nothing listed"', async () => {
  const repo = mkRepo();
  const failures = [
    async () => ({ status: 403, text: async () => '{"error":"forbidden"}' }),
    async () => ({ status: 404, text: async () => '{"error":"not found"}' }),
    async () => ({ status: 200, text: async () => '{not json' }),
  ];
  for (const fetchImpl of failures) {
    trustedRepos._reset();
    const read = await wireTrustFromCtm({ baseUrl: 'http://127.0.0.1:1', fetchImpl });
    await expectEnforcementOff(read);
    assert.deepEqual(trustedRepos.listTrusted(), [], 'a failed read has no list to trust from');
    assert.equal(trustedRepos.isTrustedConfigDir(repo), true, 'and it never refuses a repo');
  }
  // An HTTP 200 with an EMPTY body has no `value` at all — the absent key, not a failure.
  trustedRepos._reset();
  const empty = await wireTrustFromCtm({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => ({ status: 200, text: async () => '' }) });
  assert.deepEqual(empty, { enforce: false, state: 'absent', list: [], reason: null });
  assert.equal(trustedRepos.isTrustedConfigDir(repo), true);

  // A good read with the flag ON replaces it, so a repo listed later is enforced and one that is not
  // is refused — the read is per process and never cached across calls.
  trustedRepos._reset();
  const real = fs.realpathSync(repo);
  await wireTrustFromCtm({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async (url) => (String(url).includes(trustedRepos.ENFORCE_KEY)
      ? { status: 200, text: async () => JSON.stringify({ key: trustedRepos.ENFORCE_KEY, value: true }) }
      : { status: 200, text: async () => JSON.stringify({ key: trustedRepos.SETTING_KEY, value: [real] }) }),
  });
  assert.deepEqual(trustedRepos.listTrusted(), [real]);
  assert.equal(trustedRepos.readTrustState().enforce, true);
  assert.equal(trustedRepos.isTrustedConfigDir(repo), true);
  assert.equal(trustedRepos.lastReadError(), null);
  // A LATER unreadable read degrades open again — it never freezes the last answer into a refusal.
  await wireTrustFromCtm({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(trustedRepos.isTrustedConfigDir(repo), true);
});

test('(b): turning the flag OFF releases a job that was held for trust, on the next tick', async () => {
  trustedRepos._reset();
  const storeRoot = fs.mkdtempSync(path.join(ROOT, 'store-'));
  state.ensureDirs(storeRoot);
  const repo = mkRepo();
  seedJob(storeRoot, 'job-read', repo);
  // Enforcement ON with nothing trusted: the runner HOLDS the job.
  trustedList = [];
  setEnforce(true);
  trustedRepos.configure({
    getSetting: (key, fallback) => {
      if (key === trustedRepos.ENFORCE_KEY) return enforceFlag;
      if (key === trustedRepos.SETTING_KEY) return trustedList;
      return fallback;
    },
  });
  let error = null;
  try {
    loadTargetLandingConfig(repo);
  } catch (e) {
    error = e;
  }
  assert.equal(error.code, 'repo_not_trusted');
  const held = queue.holdOrFailRepoNotTrusted(storeRoot, queue.readJob(storeRoot, 'job-read'), error);
  assert.equal(held.hold.reason, 'repo_not_trusted');
  assert.deepEqual(queue.peekRunnable(storeRoot, {}), []);

  // The owner turns enforcement OFF (or the read starts failing): every directory is trusted again, so
  // the very next tick releases the job and takes it in the same pass.
  setEnforce(false);
  assert.deepEqual(queue.takeNextBatch(storeRoot, {}).map((member) => member.id), ['job-read']);
  const released = queue.readJob(storeRoot, 'job-read');
  assert.equal(released.hold, undefined);
  assert.equal(released.holdHistory[released.holdHistory.length - 1].how, 'repo_trusted');
  assert.equal(queue.hasRepoTrustHolds(storeRoot), false);
});

// --- one subprocess case: the real CLI, against a loopback CTM fake -------------------------------

// The loopback fake: exactly the routes the CLI reads (`GET /api/settings?key=repo_trust_enforce` and
// `…?key=trusted_repo_roots`), on an ephemeral port, never 3456/3457. Both halves are mutable so one
// case can move a repo from untrusted to trusted — and enforcement on and off — the way a settings
// write does. `enforce: undefined` is the OLD-BUILD body, `{ key }` with `value` omitted: the incident
// shape, which must read as ABSENT (enforcement off), never as "nothing is trusted".
async function startFakeCtm({ enforce = undefined, list = [] } = {}) {
  const served = { enforce, list };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = url.searchParams.get('key');
    if (url.pathname !== '/api/settings' || (key !== trustedRepos.SETTING_KEY && key !== trustedRepos.ENFORCE_KEY)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (key === trustedRepos.ENFORCE_KEY) {
      res.end(JSON.stringify(served.enforce === undefined ? { key } : { key, value: served.enforce }));
      return;
    }
    res.end(JSON.stringify({ key, value: served.list }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    set(next) { served.list = next; },
    setEnforce(next) { served.enforce = next; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// `bin/land.js` as a CHILD process (never a `spawnSync` here: the fake answers from THIS process, and
// `spawnSync` would block the loop that has to answer it).
function runLand(args, { cwd, baseUrl, extraEnv = {} }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [LAND, ...args], {
      cwd,
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        CTM_TOKEN: '',
        CTM_PORT: '',
        CTM_API_BASE_URL: baseUrl,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = ''; let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

function payloadLine(text) {
  const line = String(text || '').split('\n').map((value) => value.trim()).filter(Boolean).pop();
  assert.ok(line, `expected a JSON payload, got ${JSON.stringify(text)}`);
  return JSON.parse(line);
}

async function waitForJob(repo, id) {
  const root = path.join(repo, '.git', 'landing');
  let job = null;
  await waitFor(() => { job = queue.readJob(root, id); return Boolean(job && queue.isTerminal(job)); }, { label: `landing job ${id} settles` });
  // A terminal job is not a finished runner: the DETACHED runner `land submit` started keeps writing
  // into `.git/landing` (the next take releases the lease on the empty queue, then it exits). If the
  // file's after() removes ROOT while it still writes, rmSync fails ENOTEMPTY (a repeated main-branch
  // verifier failure). The submit records the runner pid on the job; wait for it to exit.
  if (Number.isSafeInteger(job.runnerPid) && job.runnerPid > 1) {
    await waitFor(() => {
      try { process.kill(job.runnerPid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
    }, { label: `land runner ${job.runnerPid} to exit` });
  }
  return job;
}

test('(a-subprocess): land submit is refused with the command and runs no gate; trusted, it lands', async () => {
  trustedRepos._reset(); // the CHILD does the read here; this process must not answer for it
  const fake = await startFakeCtm({ enforce: true, list: [] });
  try {
    const repo = mkRepo();

    // (1) untrusted: one actionable refusal, non-zero exit, no job and no gate command.
    const refused = await runLand(['submit', '--json'], { cwd: repo, baseUrl: fake.url });
    assert.equal(refused.code, 1, `expected a refusal, got ${refused.code}: ${refused.out}${refused.err}`);
    const refusePayload = payloadLine(refused.out);
    assert.equal(refusePayload.error.code, 'repo_not_trusted');
    assert.ok(refusePayload.error.message.includes(fs.realpathSync(repo)), refusePayload.error.message);
    // Setup → "Trusted repos" is named FIRST, the loopback command is the from-the-machine fallback.
    assert.ok(refusePayload.error.message.includes('Trusted repos'), refusePayload.error.message);
    assert.ok(refusePayload.error.message.includes('from the machine itself run: curl -X PUT http://127.0.0.1:'), refusePayload.error.message);
    assert.ok(refusePayload.error.message.includes(`/api/admin/settings/${trustedRepos.SETTING_KEY}`), refusePayload.error.message);
    assert.equal(fs.existsSync(path.join(repo, GATE_SENTINEL)), false, 'zero gate commands were executed');
    assert.equal(fs.existsSync(path.join(repo, '.git', 'landing', 'jobs')), false, 'no job was written');

    // (2) trusted (the settings write), the same command lands the job through the real runner.
    fake.set([fs.realpathSync(repo)]);
    const accepted = await runLand(['submit', '--json'], { cwd: repo, baseUrl: fake.url });
    assert.equal(accepted.code, 0, `expected a submit, got ${accepted.code}: ${accepted.out}${accepted.err}`);
    const jobId = payloadLine(accepted.out).jobId;
    assert.ok(jobId, 'the submit returned a job id');
    const settled = await waitForJob(repo, jobId);
    assert.equal(settled.state, 'landed', `the job lands with its repo trusted: ${JSON.stringify(settled.error || null)}`);

    // (3) and a repo the fake does NOT list is refused again — the read is per process, no caching.
    fake.set([]);
    const refusedAgain = await runLand(['submit', '--json'], { cwd: repo, baseUrl: fake.url });
    assert.equal(refusedAgain.code, 1);
    assert.equal(payloadLine(refusedAgain.out).error.code, 'repo_not_trusted');
  } finally {
    await fake.close();
  }
});

test('(a-subprocess, flag-off): an OLD build that answers only trusted_repo_roots refuses nothing', async () => {
  trustedRepos._reset();
  // The incident fixture: the flag key 404s (the build does not know it) and the list reads as ABSENT.
  const fake = await startFakeCtm({ enforce: undefined, list: undefined });
  try {
    const repo = mkRepo();
    const submitted = await runLand(['submit', '--json'], { cwd: repo, baseUrl: fake.url });
    assert.equal(submitted.code, 0, `the submit must not be refused: ${submitted.out}${submitted.err}`);
    assert.ok(!/is not trusted|repo_not_trusted/.test(`${submitted.out}${submitted.err}`), `${submitted.out}${submitted.err}`);
    const jobId = payloadLine(submitted.out).jobId;
    assert.ok(jobId, 'the submit returned a job id');
    const settled = await waitForJob(repo, jobId);
    assert.notEqual(settled.state, 'failed', `an untrusted-flavoured state must never appear: ${JSON.stringify(settled.error || null)}`);
    assert.ok(!JSON.stringify(settled).includes('repo_not_trusted'), 'the job record never carries the trust code');
  } finally {
    await fake.close();
  }
});

test('(b): a kind:sync job has no submitter to notify, so it keeps the ordinary failure', () => {
  const storeRoot = fs.mkdtempSync(path.join(ROOT, 'store-'));
  state.ensureDirs(storeRoot);
  const repo = mkRepo();
  seedJob(storeRoot, 'job-sync', repo, { kind: 'sync' });
  // The holder deliberately refuses a `kind: 'sync'` job (no session to act on a hold), so the runner's
  // entry point settles it terminally with the same typed code instead of re-taking it every tick.
  const settled = queue.holdOrFailRepoNotTrusted(storeRoot, queue.readJob(storeRoot, 'job-sync'), {
    code: 'repo_not_trusted',
    message: 'repository is not trusted',
    repoRoot: repo,
    configDir: repo,
  });
  assert.equal(settled.state, 'failed');
  assert.equal(settled.error.code, 'repo_not_trusted');
  assert.equal(settled.hold, undefined);
});

// ── trustEnv(): a spawning fixture hands its child an explicit loopback CTM, never the primary ──

const { trustEnv } = require('../tests/helpers/landing-world');

// The live workbench, and the one port pair no test may ever address (root CLAUDE.md: "NEVER test
// code changes against the primary instance (port 3456/3457)").
const PRIMARY_PORTS = ['3456', '3457'];

function portOf(url) {
  return new URL(url).port;
}

test('trustEnv() hands a spawning fixture an EXPLICIT loopback CTM address, never the primary', () => {
  const env = trustEnv();

  assert.deepStrictEqual(Object.keys(env).sort(), ['CTM_API_BASE_URL', 'CTM_TOKEN']);
  assert.match(env.CTM_API_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/, `unexpected address ${env.CTM_API_BASE_URL}`);
  assert.ok(!PRIMARY_PORTS.includes(portOf(env.CTM_API_BASE_URL)), `the fixture must never name the primary: ${env.CTM_API_BASE_URL}`);
  // A loopback trust read needs no bearer; a stray one inherited here would be sent to whatever the
  // child resolved, so it is pinned empty rather than left to the ambient environment.
  assert.strictEqual(env.CTM_TOKEN, '');
});

test('the address trustEnv() hands over is a real CTM read, and it answers trusted_repo_roots', async () => {
  const { CTM_API_BASE_URL } = trustEnv();
  const response = await fetch(`${CTM_API_BASE_URL}/api/settings?key=trusted_repo_roots`, {
    headers: { Accept: 'application/json' },
  });
  assert.strictEqual(response.status, 200, 'the fixture answers the exact route lib/trusted-repos.js reads');
  const body = await response.json();
  assert.strictEqual(body.key, 'trusted_repo_roots');
  assert.ok(Array.isArray(body.value), `the body carries a list, got ${JSON.stringify(body.value)}`);
});

test('the production resolver prefers an explicit CTM_API_BASE_URL, so a child dials the address it was given', () => {
  const { resolveApiBaseUrl } = require('../lib/landing/forward-pool-transport');
  const saved = {
    CTM_API_BASE_URL: process.env.CTM_API_BASE_URL,
    CTM_SESSION_MEMORY_API_BASE_URL: process.env.CTM_SESSION_MEMORY_API_BASE_URL,
    CTM_BASE_URL: process.env.CTM_BASE_URL,
    CTM_PORT: process.env.CTM_PORT,
    DEV_CTM_PORT: process.env.DEV_CTM_PORT,
  };
  try {
    delete process.env.CTM_SESSION_MEMORY_API_BASE_URL;
    delete process.env.CTM_BASE_URL;
    // A child that was handed the fixture's address keeps it even when CTM_PORT (production's own
    // switch) points elsewhere — which is what makes the per-fixture wiring sufficient.
    process.env.CTM_API_BASE_URL = 'http://127.0.0.1:4123';
    process.env.CTM_PORT = '3456';
    assert.strictEqual(resolveApiBaseUrl(), 'http://127.0.0.1:4123');
    // ...and the address is normalised: a trailing slash never becomes part of the route.
    process.env.CTM_API_BASE_URL = 'http://127.0.0.1:4123/';
    assert.strictEqual(resolveApiBaseUrl(), 'http://127.0.0.1:4123');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

