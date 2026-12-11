'use strict';
// Acceptance cases for the proof store and its refusals, and the
// queue reusing the author's own gate PASS and running no gate at all — until the
// (tree, plan base, gates hash) triple changes.
//
// The fixture's gate is a `/bin/sh` script that APPENDS to a counter outside the train worktree and
// prints the gate's terminal PASS line, so "the gate ran" and "the gate did not run" are both
// observable facts (a counter file), not inferences from timing.
//
// Everything runs on scratch repositories under os.tmpdir() with the host's system/global git config
// switched off, driving the real `node bin/land.js` as a child process, exactly like
// tests-integration/landing-queue.test.js. Every `git` spawn names tools/git-test-env.js's
// sanitizedGitEnv() IN THE CALL EXPRESSION (tools/tier-placement-lint.js reads the call site, so a
// helper that sanitizes internally is still a violation).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { binDirName, BIN_PROBE_SCRIPT } = require('@memda/shared/repo-root');
const { detachedFixtureNodeOptions } = require('../tests/helpers/detached-fixture-env');
// The trust fixture — the loopback CTM fake the `bin/land.js` children read
// `trusted_repo_roots` from, plus the in-process reader pin for this file's own config loads.
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');
const proof = require('../lib/landing/proof');
const state = require('../lib/landing/state');
const { loadLandingConfig, loadTargetLandingConfig, gatesHash } = require('../lib/landing/config');

const CTM_ROOT = path.join(__dirname, '..');
const LAND = path.join(CTM_ROOT, 'bin', 'land.js');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Proof Reuse Test',
  GIT_AUTHOR_EMAIL: 'landing-proof-reuse-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Proof Reuse Test',
  GIT_COMMITTER_EMAIL: 'landing-proof-reuse-test@example.com',
};

// The one terminal line tools/test-gate.sh prints on a green run (its harness greps it with
// `grep -Fqx`, so it is matched as a whole line everywhere below).
const PASS_LINE = '[test-gate] VERDICT: PASS';
const PASS_LOG = `[test-gate] phase lint ok\n${PASS_LINE}\n`;

const tmpDirs = [];
const children = new Set();

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  // Every scratch root this file hands out is trusted, so the policy its world commits
  // on main (`loadTargetLandingConfig`) and the gate it names may be used.
  trustRepos(dir);
  return dir;
}

// The base env for every child this file starts: the host /etc/gitconfig installs hooks for every
// repo on this machine (`sanitizedGitEnv` switches the system config off) and the explicit identity
// keeps the scratch repos' commits deterministic.
const GIT_ENV_BASE = { ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: '/dev/null' };

function runOk(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    env: sanitizedGitEnv(GIT_ENV_BASE),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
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
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
}

// --- the scratch world ---------------------------------------------------------------------------

// The fixture gate: one line appended to a counter file OUTSIDE the train worktree (a gate that
// dirtied its own worktree would be `gate_dirtied_tree`, a different failure), then the terminal
// line `tools/test-gate.sh` prints on a green run.
function writeFakeGate(dir, opts = {}) {
  const counter = path.join(dir, 'gate-count');
  const script = path.join(dir, 'fake-gate.sh');
  fs.writeFileSync(counter, '');
  // `flaky` is the one thing refused besides a non-PASS: a green run whose log carries a
  // runner's FLAKY evidence line (this is the exact text `tools/test-runner-adapter.js:869` prints).
  const flaky = opts.flaky ? `echo '[test-gate] FLAKY (passed on isolated rerun): x :: y'\n` : '';
  fs.writeFileSync(script, `#!/bin/sh\necho run >> ${JSON.stringify(counter)}\n${flaky}echo "[test-gate] VERDICT: PASS"\n`);
  fs.chmodSync(script, 0o755);
  return { counter, script };
}

function gateCount(world) {
  try {
    return fs.readFileSync(world.counter, 'utf8').split('\n').filter(Boolean).length;
  } catch (error) {
    /* expected: the counter file is created by the fixture before anything can run a gate */
    return 0;
  }
}

function ctmJson(world, name = 'fake') {
  return `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: false,
      // these worlds test the GATE-FIRST proof-reuse path (a proved tip on
      // a moved target is gated once on the train). Merge-first, the default, would admit that tip
      // without a gate, which landing-merge-first.test.js covers, so they pin the admission mode.
      admission: 'gate-first',
      gates: [{ name, run: `/bin/sh ${world.gate.script}`, timeoutSeconds: 60 }],
    },
  }, null, 2)}\n`;
}

// `.worktrees/` is ignored so the train worktree takes the repo-root path, and the landing
// policy is COMMITTED on main (loadTargetLandingConfig reads the policy at the target).
function mkWorld(opts = {}) {
  const dir = mkTmp('landing-proof-reuse-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  initRepo(repo);
  const world = { dir, repo, gate: writeFakeGate(dir, opts), counter: path.join(dir, 'gate-count') };
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(repo, '.ctm.json'), ctmJson(world));
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  world.base = runOk(repo, ['rev-parse', 'main']).trim();
  // A log file holding exactly what `tools/test-gate.sh` writes on a green run: what the hook hands
  // `land record-proof --log`.
  world.passLog = path.join(dir, 'pass.log');
  fs.writeFileSync(world.passLog, PASS_LOG);
  return world;
}

function treeOf(repo, rev) {
  return runOk(repo, ['rev-parse', `${rev}^{tree}`]).trim();
}

function commitIn(repo, file, content, message) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  return runOk(repo, ['rev-parse', 'HEAD']).trim();
}

// A branch off the current HEAD with TWO commits; HEAD is left where it was. Returns [c1, c2].
function twoCommitBranch(repo, name) {
  const from = runOk(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  runOk(repo, ['checkout', '-q', '-b', name]);
  const c1 = commitIn(repo, `${name}-1.txt`, 'one\n', `${name}: 1`);
  const c2 = commitIn(repo, `${name}-2.txt`, 'two\n', `${name}: 2`);
  runOk(repo, ['checkout', '-q', from]);
  return [c1, c2];
}

// Advance `refs/heads/main` by one commit WITHOUT checking it out (the queue's world leaves the
// target detached, so the landing goes through the compare-and-swap).
function advanceTarget(world, file, content, message) {
  const branch = `park-${Math.abs(file.length * 31 + message.length)}`;
  const dir = path.join(world.dir, branch);
  runOk(world.repo, ['worktree', 'add', '-q', '-b', branch, dir, 'main']);
  fs.writeFileSync(path.join(dir, file), content);
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', message]);
  const sha = runOk(dir, ['rev-parse', 'HEAD']).trim();
  runOk(world.repo, ['update-ref', 'refs/heads/main', sha]);
  runOk(world.repo, ['worktree', 'remove', '--force', dir]);
  return sha;
}

function addWorktree(repo, dir, branch) {
  runOk(repo, ['worktree', 'add', '-q', dir, branch]);
  return dir;
}

// --- driving the CLI -----------------------------------------------------------------------------

function landEnv(world, extra) {
  return {
    ...sanitizedGitEnv(GIT_ENV_BASE),
    CTM_SESSION_ID: '',
    // Runner lifetime: a runner is handed to a transient
    // `systemd-run --user --scope` unit whenever INVOCATION_ID is set, which a gate run inside
    // ctm.service exports to every descendant. A scratch world must never ask the HOST's user manager
    // for a unit; cleared BEFORE `extra` so a case can set it back deliberately.
    INVOCATION_ID: '',
    // `land submit` starts its runner as a DETACHED child that is re-parented the moment the
    // submit exits; tests/env-guard.js reads exactly that as an orphan elsewhere. Same seam as
    // tests-integration/landing-queue.test.js: no env-guard preload for these children.
    CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
    NODE_OPTIONS: detachedFixtureNodeOptions(),
    // Land-first is on in source; these fixtures assert the gate-first/proof path.
    LAND_FIRST: '0',
    // The warm plan is ON in source and moves one reusable `land-warm` checkout after
    // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
    // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
    LAND_WARM: '0',
    // The loopback CTM this child reads `trusted_repo_roots` from. Spread BEFORE
    // `extra`, so a case that deliberately points a child elsewhere still wins.
    ...trustEnv(),
    ...(extra || {}),
  };
}

function landSync(world, cwd, args, extra) {
  return spawnSync(process.execPath, [LAND, ...args], {
    cwd, env: landEnv(world, extra), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
}

function landAsync(world, cwd, args, extra) {
  const child = spawn(process.execPath, [LAND, ...args], {
    cwd, env: landEnv(world, extra), stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  const sink = { out: '', err: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { sink.out += chunk; });
  child.stderr.on('data', (chunk) => { sink.err += chunk; });
  return new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      children.delete(child);
      resolve({ code, signal, out: sink.out, err: sink.err });
    });
  });
}

function payloadOf(result) {
  const text = result.out === undefined ? result.stdout : result.out;
  const line = String(text || '').split('\n').map((value) => value.trim()).filter(Boolean).pop();
  assert.ok(line, `expected a JSON payload, got stdout=${JSON.stringify(text)} stderr=${JSON.stringify(result.err)}`);
  return JSON.parse(line);
}

const TERMINAL = ['landed', 'failed', 'blocked', 'canceled'];

// The landing state directory, for a world or a bare repo path. It is the same `<common-dir>/landing`
// `lib/landing/state.js` owns, spelled as a pure path here because `jobs()`/`metricLines()` are
// polled every 5 ms and must not spawn git; the CLI test below pins the two to the same directory.
function landingDir(worldOrRepo) {
  const repo = typeof worldOrRepo === 'string' ? worldOrRepo : worldOrRepo.repo;
  return path.join(repo, '.git', 'landing');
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

async function waitTerminal(world, jobId, timeoutMs = 60000) {
  return waitUntil(() => {
    const job = jobs(world).find((candidate) => candidate.id === jobId);
    return job && TERMINAL.includes(job.state) ? job : null;
  }, timeoutMs, `job ${jobId} to reach a terminal state`);
}

// `finishJobLocked` (lib/landing/queue.js) writes the terminal job file and THEN appends its metrics
// row, both under the landing mutex. `waitTerminal` reads the job file without that mutex, so it can
// return between the two writes. A test that asserts the terminal row waits for the row itself.
async function waitLandedRow(world, jobId, timeoutMs = 60000) {
  return waitUntil(() => {
    const rows = metricLines(world).filter((line) => line.jobId === jobId && line.to === 'landed');
    return rows.length ? rows : null;
  }, timeoutMs, `the landed metrics row of job ${jobId}`);
}

// Record the author's own commit-gate proofs through the CLI the hook calls — one per commit,
// each proving the commit against its own parent, exactly what the hook would have written.
function recordProofs(world, pairs) {
  for (const [commit, planBase] of pairs) {
    const res = landSync(world, world.repo, [
      'record-proof',
      '--tree', treeOf(world.repo, commit),
      '--plan-base', planBase,
      '--log', world.passLog,
      '--seconds', '1',
      '--commit', commit,
    ]);
    assert.strictEqual(res.status, 0, `record-proof failed for ${commit}: ${res.stderr}`);
  }
}

// The proof file name is the pair (`<tree>.<planBaseTree>.json`) under `verdicts/` — one
// implementation of that layout, in lib/landing/proof.js.
function proofFileFor(worldOrRepo, tree, planBaseTree) {
  return proof.proofFile(landingDir(worldOrRepo), tree, planBaseTree);
}

// The proof a commit's own gate would record: the commit's tree against its parent's tree.
function recordFor(repo, root, hash, commit, planBase) {
  return proof.recordProof(root, {
    tree: treeOf(repo, commit),
    planBaseTree: treeOf(repo, planBase),
    gatesHash: hash,
    verdict: 'PASS',
    source: 'commit',
    commit,
    seconds: 1,
    at: new Date().toISOString(),
    logPath: path.join(repo, 'gate.log'),
    selection: null,
  });
}

// `land record-proof`, the CLI the pre-commit hook calls, started the same way every other
// `land` child in this file is.
function landProof(repo, args) {
  return landSync(null, repo, ['record-proof', ...args]);
}

function proofArgs(tree, planBase, log, extra = []) {
  return ['--tree', tree, '--plan-base', planBase, '--log', log, '--seconds', '2.5', ...extra];
}

// The gates hash the runner computes for the SAME committed policy.
function hashOf(repo) {
  return gatesHash(loadLandingConfig(repo).gates);
}

function jobLog(world, jobId) {
  try {
    return fs.readFileSync(path.join(landingDir(world), 'logs', `${jobId}.log`), 'utf8');
  } catch (error) {
    /* expected: the caller asserts the log EXISTS (it is the evidence the refusal read) */
    return '';
  }
}

function readProofFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    /* expected: the caller is asserting that a proof EXISTS; a missing file is the failure */
    return null;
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
  // ENOTEMPTY is a detached runner (or fixture git) a moment away from finishing its own cleanup in the
  // directory being removed — the same race landing-priority/landing-owner-merge retry. Observed here
  // twice in the flake record, with every test in the file passing.
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  tmpDirs.length = 0;
  // Drop this file's trust reader pin (the scratch roots it trusted no longer exist).
  trustedRepos._reset();
});

// --- ---------------------------------------------------------------------------------------

describe('the author’s own proofs land the branch with no gate run', () => {
  test('a proved 2-commit fast-forward lands PROVEN, gate.mode "proven", and the fake gate never runs', async () => {
    const world = mkWorld();
    const [c1, c2] = twoCommitBranch(world.repo, 'b1');
    recordProofs(world, [[c1, world.base], [c2, c1]]);
    assert.strictEqual(gateCount(world), 0, 'recording a proof must not run a gate');

    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const submit = landSync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.status, 0, submit.stderr);
    const job = await waitTerminal(world, payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PROVEN');
    assert.strictEqual(job.gate.mode, 'proven');
    assert.strictEqual(job.gate.executed, 0);
    assert.strictEqual(job.gate.planBase, world.base);
    assert.strictEqual(job.train, c2, 'an unchanged target makes the tip its own train');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), c2);

    // The proof — the whole point: no gate process was spawned for this job.
    assert.strictEqual(gateCount(world), 0, 'a proven train must not run the gate');

    // The terminal metrics row says the same thing the job file does, with 0 gate seconds.
    await waitLandedRow(world, job.id);
    const terminal = metricLines(world).filter((line) => line.jobId === job.id && line.to === 'landed');
    assert.strictEqual(terminal.length, 1, `expected exactly one landed metrics row: ${JSON.stringify(metricLines(world))}`);
    assert.strictEqual(terminal[0].gateSeconds, 0);
    assert.strictEqual(terminal[0].gate.mode, 'proven');

    // `land status` prints the mode for a proven job (`gate proven 0/?`).
    const status = landSync(world, world.repo, ['status']);
    assert.strictEqual(status.status, 0, status.stderr);
    const row = status.stdout.split('\n').find((line) => line.includes(job.id));
    assert.ok(row, `expected a status row for ${job.id}: ${status.stdout}`);
    assert.match(row, / gate proven 0\/\?$/, `the row ends with the gate tag: ${row}`);
    const statusJson = payloadOf(landSync(world, world.repo, ['status', '--json']));
    assert.strictEqual(statusJson.jobs.find((entry) => entry.id === job.id).gate.mode, 'proven');
  });
});

// --- ---------------------------------------------------------------------------------------

describe('a target that moved is a merge the branch never proved', () => {
  test('the gate runs once and the train records its own source:"train" proof', async () => {
    const world = mkWorld();
    const [c1, c2] = twoCommitBranch(world.repo, 'b1');
    recordProofs(world, [[c1, world.base], [c2, c1]]);
    const moved = advanceTarget(world, 'main-moved.txt', 'moved\n', 'main: move');

    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const submit = landSync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.status, 0, submit.stderr);
    const job = await waitTerminal(world, payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.base, moved, 'the train is built on the moved target');
    assert.notStrictEqual(job.train, c2, 'a moved target makes the train a merge commit');
    assert.strictEqual(job.verdict, 'PASS', 'the gate decided this train, not a proof');
    assert.strictEqual(gateCount(world), 1, 'the gate ran exactly once for the merge train');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), job.train);

    // The train's PASS is recorded as a proof against the base it was built on, so the next
    // train built on this tree does not have to re-run it.
    const entry = readProofFile(proofFileFor(world, job.tree, treeOf(world.repo, moved)));
    assert.ok(entry, `expected a train proof at verdicts/${job.tree}.${treeOf(world.repo, moved)}.json`);
    assert.strictEqual(entry.verdict, 'PASS');
    assert.strictEqual(entry.source, 'train');
    assert.strictEqual(entry.commit, job.train);
    assert.strictEqual(entry.tree, job.tree);
    assert.strictEqual(typeof entry.seconds, 'number');
    assert.ok(entry.seconds >= 0);
  });
});

// --- ---------------------------------------------------------------------------------------

describe('a PASS that carries a FLAKY rerun is not a proof', () => {
  test('the merge train still lands, but no source:"train" proof is recorded for it', async () => {
    const world = mkWorld({ flaky: true });
    twoCommitBranch(world.repo, 'b1');
    const moved = advanceTarget(world, 'main-moved.txt', 'moved\n', 'main: move');

    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const submit = landSync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.status, 0, submit.stderr);
    const job = await waitTerminal(world, payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS', 'the gate passed — the flake is evidence about the proof');
    assert.strictEqual(gateCount(world), 1);
    // The log really carried the FLAKY line and was readable, so the missing proof below is the
    // refusal, and not an unreadable-log skip.
    assert.match(jobLog(world, job.id), /FLAKY \(passed on isolated rerun\)/);

    const planBaseTree = treeOf(world.repo, moved);
    assert.strictEqual(
      readProofFile(proofFileFor(world, job.tree, planBaseTree)),
      null,
      `a FLAKY PASS must not be recorded as a proof (verdicts/${job.tree}.${planBaseTree}.json)`,
    );
    // …and a plain listing agrees, so the next train built on this tree still has to gate. The
    // legacy tree-keyed verdict (`<tree>.json`, written by the gate itself, `gate.js` `recordVerdict`)
    // is expected to be there, and so is its durable PASS sidecar (`<tree>.pass.json`); a PROOF
    // (`<tree>.<planBaseTree>.json`) must not be.
    const files = fs.existsSync(path.join(landingDir(world), 'verdicts'))
      ? fs.readdirSync(path.join(landingDir(world), 'verdicts'))
      : [];
    assert.deepStrictEqual(
      files.filter((name) => name.startsWith(`${job.tree}.`) && name !== `${job.tree}.json` && name !== `${job.tree}.pass.json`),
      [],
    );
  });
});

// --- ---------------------------------------------------------------------------------------

describe('changing the gates on main invalidates the proofs', () => {
  test('the same branch, proved under the old policy, runs the gate under the new one', async () => {
    const world = mkWorld();
    const [c1, c2] = twoCommitBranch(world.repo, 'b1');
    recordProofs(world, [[c1, world.base], [c2, c1]]);

    // The policy changes on main: different gate NAME, so a different gates hash.
    const dir = path.join(world.dir, 'policy');
    runOk(world.repo, ['worktree', 'add', '-q', '-b', 'policy', dir, 'main']);
    fs.writeFileSync(path.join(dir, '.ctm.json'), ctmJson(world, 'fake2'));
    runOk(dir, ['add', '-A']);
    runOk(dir, ['commit', '-qm', 'main: change the gates']);
    const moved = runOk(dir, ['rev-parse', 'HEAD']).trim();
    runOk(world.repo, ['update-ref', 'refs/heads/main', moved]);
    runOk(world.repo, ['worktree', 'remove', '--force', dir]);

    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const submit = landSync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.status, 0, submit.stderr);
    const job = await waitTerminal(world, payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS', 'the proofs were recorded under a different gates hash');
    assert.strictEqual(gateCount(world), 1, 'the gate must run when the policy changed');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), job.train);
  });
});

// =================================================================================================
// The proof store itself — moved here from
// tests/landing-proof-store.test.js: it spawns git and `node bin/land.js`, so it is an integration
// test, not a unit test (tools/tier-placement-lint.js).
//
//   keying       — a proof is returned ONLY for the exact (tree, planBaseTree, gatesHash)
//   refusal      — no_pass / flaky / dependency_change, and null for a clean PASS log
//   chain        — a 3-commit linear branch, a missing middle proof, a merge of base
//                  proven by the merged-in parent, and a proof against a NON-ancestor parent
//   record-proof — the CLI the pre-commit hook calls: exit 0 + file for a PASS, exit 3 + no
//                  write for every refusal
// =================================================================================================

describe('the proof store is keyed by (tree, planBaseTree, gatesHash)', () => {
  test('recordProof/readProof round-trip, and only the exact triple is returned', () => {
    const world = mkWorld();
    const repo = world.repo;
    const root = landingDir(repo);
    const hash = hashOf(repo);
    const tree = treeOf(repo, 'HEAD');
    const planBaseTree = treeOf(repo, 'HEAD~0');

    const file = proof.recordProof(root, {
      tree,
      planBaseTree,
      gatesHash: hash,
      verdict: 'PASS',
      source: 'commit',
      commit: runOk(repo, ['rev-parse', 'HEAD']).trim(),
      seconds: 12.5,
      at: new Date().toISOString(),
      logPath: '/tmp/gate.log',
      selection: null,
    });
    assert.strictEqual(file, proof.proofFile(root, tree, planBaseTree));
    assert.match(file, new RegExp(`verdicts/${tree}\\.${planBaseTree}\\.json$`));
    assert.ok(fs.existsSync(file), `the proof file must exist: ${file}`);

    const read = proof.readProof(root, { tree, planBaseTree, gatesHash: hash });
    assert.strictEqual(read.tree, tree);
    assert.strictEqual(read.planBaseTree, planBaseTree);
    assert.strictEqual(read.gatesHash, hash);
    assert.strictEqual(read.verdict, 'PASS');
    assert.strictEqual(read.source, 'commit');
    assert.strictEqual(read.seconds, 12.5);
    assert.strictEqual(read.contract, state.CONTRACT, 'every state file carries the contract');

    // A different gates hash is a MISS (changing `gates` invalidates every proof) ...
    assert.strictEqual(proof.readProof(root, { tree, planBaseTree, gatesHash: 'f'.repeat(64) }), null);
    // ... and so is a different tree or a different plan base.
    assert.strictEqual(proof.readProof(root, { tree: '0'.repeat(40), planBaseTree, gatesHash: hash }), null);
    assert.strictEqual(proof.readProof(root, { tree, planBaseTree: '0'.repeat(40), gatesHash: hash }), null);

    // A torn/garbage file reads as "no proof", never as a throw (unknown is a miss).
    fs.writeFileSync(file, '{ not json');
    assert.strictEqual(proof.readProof(root, { tree, planBaseTree, gatesHash: hash }), null);

    // The key is a path component, so a revision that is not an object id is a bug, not a refusal.
    assert.throws(() => proof.proofFile(root, 'main', planBaseTree), (error) => error.code === 'proof_invalid');
  });

  test('recordProof refuses to write anything but PASS (proof_not_pass)', () => {
    const world = mkWorld();
    const repo = world.repo;
    const root = landingDir(repo);
    const hash = hashOf(repo);
    const tree = treeOf(repo, 'HEAD');
    const entry = {
      tree,
      planBaseTree: tree,
      gatesHash: hash,
      verdict: 'FAIL',
      source: 'train',
      commit: null,
      seconds: 1,
      at: new Date().toISOString(),
      logPath: '/tmp/gate.log',
      selection: null,
    };
    assert.throws(() => proof.recordProof(root, entry), (error) => error.code === 'proof_not_pass');
    assert.throws(() => proof.recordProof(root, { ...entry, verdict: 'INCONCLUSIVE' }), (error) => error.code === 'proof_not_pass');
    assert.throws(() => proof.recordProof(root, { ...entry, verdict: undefined }), (error) => error.code === 'proof_not_pass');
    assert.strictEqual(proof.readProof(root, { tree, planBaseTree: tree, gatesHash: hash }), null);
    assert.strictEqual(fs.existsSync(proof.proofFile(root, tree, tree)), false, 'a refused proof writes nothing');
  });
});

// --- proofRefusal ------------------------------------------------------------------

describe('proofRefusal decides what is not a proof', () => {
  test('null for a clean PASS log', () => {
    const world = mkWorld();
    const repo = world.repo;
    assert.strictEqual(proof.proofRefusal(repo, { planBase: runOk(repo, ['rev-parse', 'HEAD']).trim(), tree: treeOf(repo, 'HEAD'), logText: PASS_LOG }), null);
  });

  test('no_pass when the log has no line exactly `[test-gate] VERDICT: PASS`', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'HEAD']).trim();
    const tree = treeOf(repo, 'HEAD');
    assert.strictEqual(proof.proofRefusal(repo, { planBase: base, tree, logText: '[test-gate] VERDICT: FAIL (lint)\n' }), 'no_pass');
    assert.strictEqual(proof.proofRefusal(repo, { planBase: base, tree, logText: '' }), 'no_pass');
    // An INDENTED or decorated line is not the byte-exact token the pre-push hook greps.
    assert.strictEqual(proof.proofRefusal(repo, { planBase: base, tree, logText: '  [test-gate] VERDICT: PASS\n' }), 'no_pass');
    assert.strictEqual(proof.proofRefusal(repo, { planBase: base, tree, logText: '[test-gate] VERDICT: PASS (with 1 cached)\n' }), 'no_pass');
    // A \r\n line ending (a gate run through a Windows-ish pipe) is still the exact line.
    assert.strictEqual(proof.proofRefusal(repo, { planBase: base, tree, logText: `[test-gate] VERDICT: PASS\r\n` }), null);
  });

  test('flaky for every FLAKY evidence line the runners print', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'HEAD']).trim();
    const tree = treeOf(repo, 'HEAD');
    const cases = [
      // tools/test-runner-adapter.js:869 — the ctm suite lane (stdout) and the memda lane (stderr).
      '[test-suite] FLAKY (passed on isolated rerun): tests/a.test.js :: a case\n',
      '[run-hermetic] FLAKY (passed on isolated rerun): tests/b.test.js :: (file)\n',
      // tools/test-browser-selection-rerun.js:260 and tools/test-browser-selection.js:793.
      '[browser-selection] FLAKY (rerun passed alone): e2e/c.spec.js — first attempt: 1 failed case(s): x\n',
      '[browser-selection] VERDICT: PASS (with 2 FLAKY file(s), evidence appended to /tmp/store.jsonl)\n',
    ];
    for (const line of cases) {
      assert.strictEqual(
        proof.proofRefusal(repo, { planBase: base, tree, logText: `${PASS_LOG}${line}` }),
        'flaky',
        `a rerun-pass must not become a proof: ${line}`,
      );
    }
    // ... but a log that merely NAMES a flaky-related file is not evidence that anything flaked.
    assert.strictEqual(
      proof.proofRefusal(repo, { planBase: base, tree, logText: `${PASS_LOG}ok 1 - tests/flaky-report.test.js\n[flaky-report] top 3 of 3 distinct FLAKY test(s)\n` }),
      null,
    );
  });

  test('dependency_change when the diff against the plan base touches a manifest or lockfile', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'HEAD']).trim();
    const lock = commitIn(repo, 'package-lock.json', '{}\n', 'add a lockfile');
    assert.strictEqual(proof.proofRefusal(repo, { planBase: base, tree: treeOf(repo, lock), logText: PASS_LOG }), 'dependency_change');

    const nested = commitIn(repo, 'pkg/package.json', '{}\n', 'a nested manifest');
    assert.strictEqual(proof.proofRefusal(repo, { planBase: lock, tree: treeOf(repo, nested), logText: PASS_LOG }), 'dependency_change');

    const shrinkwrap = commitIn(repo, 'npm-shrinkwrap.json', '{}\n', 'a shrinkwrap');
    assert.strictEqual(proof.proofRefusal(repo, { planBase: nested, tree: treeOf(repo, shrinkwrap), logText: PASS_LOG }), 'dependency_change');

    // A change that is NOT a dependency manifest is proved normally.
    const code = commitIn(repo, 'lib/code.js', 'module.exports = 1;\n', 'real code');
    assert.strictEqual(proof.proofRefusal(repo, { planBase: shrinkwrap, tree: treeOf(repo, code), logText: PASS_LOG }), null);
    // The manifest check is ordered AFTER the log checks: a FAIL log is `no_pass`, whatever it touched.
    assert.strictEqual(proof.proofRefusal(repo, { planBase: base, tree: treeOf(repo, lock), logText: '[test-gate] VERDICT: FAIL (x)\n' }), 'no_pass');
  });
});

// --- The chain -------------------------------------------------------------------------

describe('proofChain walks the per-commit induction the commit gate relies on', () => {
  test('a 3-commit linear branch with a proof per commit holds; deleting the middle one emits it', () => {
    const world = mkWorld();
    const repo = world.repo;
    const root = landingDir(repo);
    const hash = hashOf(repo);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    runOk(repo, ['checkout', '-q', '-b', 'b']);
    const c1 = commitIn(repo, 'one.txt', 'one\n', 'c1');
    const c2 = commitIn(repo, 'two.txt', 'two\n', 'c2');
    const c3 = commitIn(repo, 'three.txt', 'three\n', 'c3');
    recordFor(repo, root, hash, c1, base);
    recordFor(repo, root, hash, c2, c1);
    recordFor(repo, root, hash, c3, c2);

    assert.deepStrictEqual(proof.proofChain(repo, root, { base, tip: c3, gatesHash: hash }), { ok: true, missing: [], checked: 3, via: 'commits' });

    fs.rmSync(proof.proofFile(root, treeOf(repo, c2), treeOf(repo, c1)));
    assert.deepStrictEqual(proof.proofChain(repo, root, { base, tip: c3, gatesHash: hash }), { ok: false, missing: [c2], checked: 3, via: 'commits' });

    // A chain with a gates hash the proofs were not recorded under is broken everywhere.
    assert.strictEqual(proof.proofChain(repo, root, { base, tip: c3, gatesHash: 'f'.repeat(64) }).missing.length, 3);
    // An empty range proves nothing and needs nothing.
    assert.deepStrictEqual(proof.proofChain(repo, root, { base: c3, tip: c3, gatesHash: hash }), { ok: true, missing: [], checked: 0, via: 'commits' });
  });

  test('a merge of base is proven by the merged-in parent (the author-merge snapshot)', () => {
    const world = mkWorld();
    const repo = world.repo;
    const root = landingDir(repo);
    const hash = hashOf(repo);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    runOk(repo, ['checkout', '-q', '-b', 'b']);
    const c1 = commitIn(repo, 'one.txt', 'one\n', 'c1');
    recordFor(repo, root, hash, c1, base);
    // main moves: this is what the author merges up-to-date.
    runOk(repo, ['checkout', '-q', 'main']);
    const base2 = commitIn(repo, 'main.txt', 'main\n', 'main: move');
    runOk(repo, ['checkout', '-q', 'b']);
    runOk(repo, ['merge', '-q', '--no-ff', '-m', 'merge main', 'main']);
    const merge = runOk(repo, ['rev-parse', 'HEAD']).trim();
    assert.deepStrictEqual(runOk(repo, ['rev-list', '--parents', '-n', '1', merge]).trim().split(' ').slice(1), [c1, base2]);

    // The hook proves a merge snapshot against the TARGET side of the merge, i.e. base2.
    recordFor(repo, root, hash, merge, base2);
    assert.deepStrictEqual(proof.proofChain(repo, root, { base: base2, tip: merge, gatesHash: hash }), { ok: true, missing: [], checked: 2, via: 'commits' });
  });

  test('a proof against a second parent that is NOT an ancestor of base is not accepted', () => {
    const world = mkWorld();
    const repo = world.repo;
    const root = landingDir(repo);
    const hash = hashOf(repo);
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    runOk(repo, ['checkout', '-q', '-b', 'b']);
    const c1 = commitIn(repo, 'one.txt', 'one\n', 'c1');
    recordFor(repo, root, hash, c1, base);
    runOk(repo, ['checkout', '-q', 'main']);
    const base2 = commitIn(repo, 'main.txt', 'main\n', 'main: move');
    // A side branch off the OLD base that main never took.
    runOk(repo, ['checkout', '-q', '-b', 'side', base]);
    const side = commitIn(repo, 'side.txt', 'side\n', 'side');
    runOk(repo, ['checkout', '-q', 'b']);
    runOk(repo, ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
    const merge = runOk(repo, ['rev-parse', 'HEAD']).trim();
    assert.deepStrictEqual(runOk(repo, ['rev-list', '--parents', '-n', '1', merge]).trim().split(' ').slice(1), [c1, side]);

    // The ONLY proof for the merge names the side parent — not the target side, so nothing is proven.
    recordFor(repo, root, hash, merge, side);
    assert.deepStrictEqual(proof.proofChain(repo, root, { base: base2, tip: merge, gatesHash: hash }), { ok: false, missing: [merge], checked: 2, via: 'commits' });
  });
});

// --- `land record-proof` ------------------------------------------------------

describe('land record-proof', () => {
  test('exit 0, prints the proof path and writes a source:"commit" proof for a PASS log', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const commit = commitIn(repo, 'lib/code.js', 'module.exports = 1;\n', 'real code');
    const tree = treeOf(repo, commit);

    const res = landProof(repo, proofArgs(tree, base, world.passLog, ['--commit', commit]));
    assert.strictEqual(res.status, 0, `expected exit 0: stdout=${res.stdout} stderr=${res.stderr}`);
    const expected = proofFileFor(repo, tree, treeOf(repo, base));
    // The CLI prints git's physical path; os.tmpdir() is a symlink on macOS (/var -> /private/var).
    assert.strictEqual(fs.realpathSync(res.stdout.trim()), fs.realpathSync(expected));

    // The directory the CLI writes into is the one lib/landing/state.js names: the polling
    // helpers above use the equivalent pure path, and this pins the two together (realpath, because
    // git reports the physical path and os.tmpdir() is a symlink on macOS).
    assert.strictEqual(fs.realpathSync(landingDir(repo)), fs.realpathSync(state.landingDir(repo)));

    const entry = JSON.parse(fs.readFileSync(expected, 'utf8'));
    assert.strictEqual(entry.verdict, 'PASS');
    assert.strictEqual(entry.source, 'commit');
    assert.strictEqual(entry.tree, tree);
    assert.strictEqual(entry.planBaseTree, treeOf(repo, base));
    assert.strictEqual(entry.commit, commit);
    assert.strictEqual(entry.seconds, 2.5);
    assert.strictEqual(entry.logPath, world.passLog);
    assert.strictEqual(entry.contract, state.CONTRACT);
    // The hash is the one the runner computes for the SAME committed policy.
    assert.strictEqual(entry.gatesHash, gatesHash(loadTargetLandingConfig(repo).gates));
  });

  test('exit 3 and no write for a FLAKY log', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const commit = commitIn(repo, 'lib/code.js', 'module.exports = 1;\n', 'real code');
    const tree = treeOf(repo, commit);
    const log = path.join(world.dir, 'flaky.log');
    fs.writeFileSync(log, `${PASS_LOG}[test-suite] FLAKY (passed on isolated rerun): tests/a.test.js :: a\n`);

    const res = landProof(repo, proofArgs(tree, base, log));
    assert.strictEqual(res.status, 3, `expected exit 3: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /^\[land\] record-proof: refused \(flaky\)$/m);
    assert.strictEqual(fs.existsSync(proofFileFor(repo, tree, treeOf(repo, base))), false);
  });

  test('exit 3 and no write for a tree that changes package-lock.json', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const commit = commitIn(repo, 'package-lock.json', '{}\n', 'a lockfile');
    const tree = treeOf(repo, commit);

    const res = landProof(repo, proofArgs(tree, base, world.passLog));
    assert.strictEqual(res.status, 3, `expected exit 3: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /refused \(dependency_change\)/);
    assert.strictEqual(fs.existsSync(proofFileFor(repo, tree, treeOf(repo, base))), false);
  });

  test('exit 3 and no write for a FLAKY-free log that is not a PASS', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const commit = commitIn(repo, 'lib/code.js', 'module.exports = 1;\n', 'real code');
    const log = path.join(world.dir, 'inconclusive.log');
    fs.writeFileSync(log, '[test-gate] VERDICT: INCONCLUSIVE (starvation)\n');

    const res = landProof(repo, proofArgs(treeOf(repo, commit), base, log));
    assert.strictEqual(res.status, 3, `expected exit 3: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /refused \(no_pass\)/);
  });

  test('exit 3 with no landing config at all (not a repository)', () => {
    const world = mkWorld();
    const dir = mkTmp('landing-proof-norepo-');
    const log = path.join(dir, 'gate.log');
    fs.writeFileSync(log, PASS_LOG);
    const res = landProof(dir, proofArgs(treeOf(world.repo, 'HEAD'), 'HEAD', log));
    assert.strictEqual(res.status, 3, `expected exit 3: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /refused \(not_a_repo\)/);
    assert.strictEqual(res.stdout.trim(), '');
  });

  test('changing `gates` on main changes the hash, so the earlier proof stops matching', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const commit = commitIn(repo, 'lib/code.js', 'module.exports = 1;\n', 'real code');
    const tree = treeOf(repo, commit);

    assert.strictEqual(landProof(repo, proofArgs(tree, base, world.passLog)).status, 0);
    const hashBefore = gatesHash(loadTargetLandingConfig(repo).gates);
    assert.ok(proof.readProof(landingDir(repo), { tree, planBaseTree: treeOf(repo, base), gatesHash: hashBefore }));

    // The policy changes on main — a different gate command, so a different hash.
    commitIn(repo, '.ctm.json', ctmJson(world, 'fake2'), 'main: change the gate');
    const hashAfter = gatesHash(loadTargetLandingConfig(repo).gates);
    assert.notStrictEqual(hashAfter, hashBefore, 'a different gates array must hash differently');

    assert.strictEqual(landProof(repo, proofArgs(tree, base, world.passLog)).status, 0);
    const file = proofFileFor(repo, tree, treeOf(repo, base));
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).gatesHash, hashAfter);
    assert.strictEqual(proof.readProof(landingDir(repo), { tree, planBaseTree: treeOf(repo, base), gatesHash: hashBefore }), null, 'the pre-change proof no longer matches');
  });

  // A refusal is about a GATE's own evidence line, not about text that merely names one.
  // A real green gate prints its own runner self-tests, and their TAP output quotes the runner's
  // FLAKY line verbatim — as a `#` comment (`# Subtest:` echoes a nested name too) and inside a
  // top-level `ok N - …` test title. None of those is the runner's control line, so a PASS log that
  // carries them is still a proof. Measured on a normal-gate log (a real PASS, all required files
  // covered, no retries and no real flakes): ALL FOUR matches were passing
  // runner self-test TAP data, exactly as reproduced below.
  test('exit 0 and a proof for a clean PASS log whose TAP self-test output quotes the FLAKY line', () => {
    const world = mkWorld();
    const repo = world.repo;
    const base = runOk(repo, ['rev-parse', 'main']).trim();
    const commit = commitIn(repo, 'lib/code.js', 'module.exports = 1;\n', 'real code');
    const tree = treeOf(repo, commit);

    const quoted = 'FLAKY (passed on isolated rerun)';
    const log = path.join(world.dir, 'quoted-flaky.log');
    fs.writeFileSync(log, [
      '[test-gate] phase lint ok',
      PASS_LINE,
      `# [test-suite] ${quoted}: tests/hangs.test.js :: (exit-hang)`,
      `# [test-suite] ${quoted}: tests/hangs.test.js :: (exit-hang)`,
      `# Subtest: no "${quoted}" line for a row that ended FAIL or QUARANTINED`,
      `ok 30 - no "${quoted}" line for a row that ended FAIL or QUARANTINED`,
      // ... and the browser lane's verdict line, quoted by a comment instead of printed as a verdict.
      '# a self-test above names "[browser-selection] VERDICT: PASS (with 2 FLAKY file(s))"',
    ].join('\n') + '\n');

    const res = landProof(repo, proofArgs(tree, base, log, ['--commit', commit]));
    assert.strictEqual(res.status, 0, `expected exit 0 for a PASS log that only QUOTES a flaky line: stdout=${res.stdout} stderr=${res.stderr}`);

    const expected = proofFileFor(repo, tree, treeOf(repo, base));
    assert.strictEqual(fs.realpathSync(res.stdout.trim()), fs.realpathSync(expected), 'the CLI prints the proof path it wrote');

    const entry = JSON.parse(fs.readFileSync(expected, 'utf8'));
    assert.strictEqual(entry.verdict, 'PASS');
    assert.strictEqual(entry.source, 'commit');
    assert.strictEqual(entry.tree, tree);
    assert.strictEqual(entry.planBaseTree, treeOf(repo, base));
    assert.strictEqual(entry.commit, commit);
    assert.strictEqual(entry.logPath, log);
  });
});

// =================================================================================================
// The SHADOW merge-delta record.
//
// Both halves are pinned here: the landing outcome is UNCHANGED (the fixture's gate counter still
// reads 1 for a merge train), and the job's `gate.intersection` carries the measurement — the mode,
// the fallback reason, the sizes, the planner time, the sha256 of S and (after a FAIL) the failing
// files that S does not contain.
//
// The planner seam is the PLANNER ITSELF, not an env flag: lib/landing/merge-delta.js resolves
// `tools/test-plan.js` from the TRAIN WORKTREE — the same file tools/test-gate.sh runs
// (`$SCRIPT_ROOT/bin/test-plan.js`, test-gate.sh:1282) — so a fixture stub committed at
// `tools/test-plan.js` exercises the real spawn path with a twelve-line script on the other end. No
// test-only branch in production code (an env seam is reserved for "only if a real test-plan.js
// can't run in the fixture"; a stub at the planner's own path is strictly closer to production).
// =================================================================================================

const PLANNER_STUB = `#!/usr/bin/env node
'use strict';
// A stand-in for the fixture repo's own tools/test-plan.js: one narrow plan, two files. It
// answers both calls — sel(B→T) and sel(P→T) — so S is their intersection, i.e. both files.
process.stdout.write(JSON.stringify({
  version: 1,
  fallback: false,
  dispositions: [
    { file: 'tests/both.test.js', project: 'ctm', disposition: 'run', reasons: [] },
    { file: 'tests/only-base.test.js', project: 'ctm', disposition: 'run', reasons: [] },
  ],
}) + '\\n');
`;

// tree(B) has to be proved before S is even computed. The queue records exactly this proof
// for every train it lands (source:"train"), so the fixture records the one the moved commit would
// have had: through the same `land record-proof` CLI the pre-commit hook calls.
function recordBaseProof(world, tree, planBase) {
  const res = landSync(world, world.repo, [
    'record-proof', '--tree', tree, '--plan-base', planBase, '--log', world.passLog, '--seconds', '1',
  ]);
  assert.strictEqual(res.status, 0, `record-proof failed for base tree ${tree}: ${res.stderr}`);
}

describe('shadow: a merge train lands exactly as before and records gate.intersection', () => {
  test('the gate runs once and the job carries a shadow record with a mode', async () => {
    const world = mkWorld();
    const [c1, c2] = twoCommitBranch(world.repo, 'b1');
    recordProofs(world, [[c1, world.base], [c2, c1]]);
    const moved = advanceTarget(world, 'main-moved.txt', 'moved\n', 'main: move');

    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const submit = landSync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.status, 0, submit.stderr);
    const job = await waitTerminal(world, payloadOf(submit).jobId);

    // No behaviour change: the same verdict, the same single gate run, the same target move.
    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.base, moved, 'the train is built on the moved target');
    assert.strictEqual(job.verdict, 'PASS');
    assert.strictEqual(gateCount(world), 1, 'the shadow measurement must not add or remove a gate run');
    assert.strictEqual(runOk(world.repo, ['rev-parse', 'main']).trim(), job.train);

    // …and the measurement is on the record. This world never proved tree(moved), so the rule
    // refuses before either planner pass — a real fallback, not a missing field.
    const intersection = job.gate.intersection;
    assert.ok(intersection, `expected gate.intersection on the job: ${JSON.stringify(job.gate)}`);
    assert.strictEqual(intersection.shadow, true);
    assert.strictEqual(intersection.mode, 'fallback');
    assert.strictEqual(intersection.reason, 'no_base_proof');
    assert.strictEqual(intersection.sizes, null);
    assert.strictEqual(intersection.sHash, null);
    assert.strictEqual(intersection.outsideFailing, null);

    // The terminal metrics row carries the same record.
    await waitLandedRow(world, job.id);
    const terminal = metricLines(world).filter((line) => line.jobId === job.id && line.to === 'landed');
    assert.strictEqual(terminal.length, 1, `expected exactly one landed metrics row: ${JSON.stringify(metricLines(world))}`);
    assert.strictEqual(terminal[0].gate.intersection.shadow, true);
    assert.strictEqual(terminal[0].gate.intersection.reason, 'no_base_proof');

    // The report reads those rows and counts the train.
    const report = payloadOf(landSync(world, world.repo, ['report', 'merge-delta', '--json']));
    assert.strictEqual(report.trains, 1);
    assert.strictEqual(report.modes['fallback:no_base_proof'], 1);
    assert.strictEqual(report.outsideFailingTrains, 0);
  });

  test('LAND_MERGE_DELTA=0 in the runner env records the `disabled` fallback and changes nothing', async () => {
    const world = mkWorld();
    const [c1, c2] = twoCommitBranch(world.repo, 'b1');
    recordProofs(world, [[c1, world.base], [c2, c1]]);
    const moved = advanceTarget(world, 'main-moved.txt', 'moved\n', 'main: move');

    const wt = addWorktree(world.repo, path.join(world.dir, 'wt-b1'), 'b1');
    const submit = landSync(world, wt, ['submit', '--json'], { LAND_MERGE_DELTA: '0' });
    assert.strictEqual(submit.status, 0, submit.stderr);
    const job = await waitTerminal(world, payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.base, moved);
    assert.strictEqual(gateCount(world), 1, 'the kill switch changes the measurement, never the gate');
    assert.deepStrictEqual(job.gate.intersection, {
      shadow: true, mode: 'fallback', reason: 'disabled', sizes: null, plannerMs: null, sHash: null, outsideFailing: null,
    });

    const report = payloadOf(landSync(world, world.repo, ['report', 'merge-delta', '--json']));
    assert.strictEqual(report.trains, 1);
    assert.strictEqual(report.modes['fallback:disabled'], 1);
  });

  test('a proved base, a proved chain and the repo’s own planner give mode "merge-delta"', async () => {
    const world = mkWorld();
    const repo = world.repo;
    // The planner the train worktree will run (see the seam note above). merge-delta finds it through
    // packages/shared/repo-root's resolver, which recognises a bin dir by its probe script, so plant one beside it.
    const binDir = binDirName(__dirname);
    fs.mkdirSync(path.join(repo, binDir), { recursive: true });
    fs.writeFileSync(path.join(repo, binDir, BIN_PROBE_SCRIPT), '// fixture: the bin-dir probe\n');
    const base = commitIn(repo, `${binDir}/test-plan.js`, PLANNER_STUB, 'the repo’s own planner');
    const [c1, c2] = twoCommitBranch(repo, 'b1');
    recordProofs(world, [[c1, base], [c2, c1]]);
    const moved = advanceTarget(world, 'main-moved.txt', 'moved\n', 'main: move');
    recordBaseProof(world, treeOf(repo, moved), base);

    const wt = addWorktree(repo, path.join(world.dir, 'wt-b1'), 'b1');
    const submit = landSync(world, wt, ['submit', '--json']);
    assert.strictEqual(submit.status, 0, submit.stderr);
    const job = await waitTerminal(world, payloadOf(submit).jobId);

    assert.strictEqual(job.state, 'landed', JSON.stringify(job));
    assert.strictEqual(job.verdict, 'PASS', 'shadow mode never changes the verdict');
    assert.strictEqual(gateCount(world), 1, 'shadow mode is observation only');

    const intersection = job.gate.intersection;
    assert.strictEqual(intersection.mode, 'merge-delta', JSON.stringify(job.gate));
    assert.strictEqual(intersection.reason, null);
    assert.deepStrictEqual(intersection.sizes, { fromBase: 2, fromTip: 2, intersection: 2 });
    assert.strictEqual(typeof intersection.plannerMs, 'number');
    assert.match(intersection.sHash, /^[0-9a-f]{64}$/);
    assert.strictEqual(intersection.outsideFailing, null, 'a PASS has no failing files to compare');

    // The full S is NOT on the job record — it is in the log directory, and `sHash` is its digest.
    const written = JSON.parse(fs.readFileSync(path.join(landingDir(world), 'logs', `${job.id}.merge-delta.json`), 'utf8'));
    assert.deepStrictEqual(written.files, ['tests/both.test.js', 'tests/only-base.test.js']);
    assert.strictEqual(written.jobId, job.id);
    assert.strictEqual(
      intersection.sHash,
      require('node:crypto').createHash('sha256').update(written.files.join('\n'), 'utf8').digest('hex'),
    );

    // `land status` still prints the gate tag, and the report sees the narrow train.
    const status = landSync(world, world.repo, ['status']);
    assert.strictEqual(status.status, 0, status.stderr);
    const row = status.stdout.split('\n').find((line) => line.includes(job.id));
    assert.ok(row, `expected a status row for ${job.id}: ${status.stdout}`);

    const report = payloadOf(landSync(world, world.repo, ['report', 'merge-delta', '--json']));
    assert.strictEqual(report.trains, 1);
    assert.strictEqual(report.modes['merge-delta'], 1);
    assert.strictEqual(report.medianPercentOfBase, 100);
    assert.strictEqual(report.outsideFailingTrains, 0);

    const human = landSync(world, world.repo, ['report', 'merge-delta']);
    assert.strictEqual(human.status, 0, human.stderr);
    assert.match(human.stdout, /merge-delta shadow: 1 train\(s\)/);
    assert.match(human.stdout, /median \|S\| \/ \|sel\(B→T\)\|: 100%/);
  });
});
