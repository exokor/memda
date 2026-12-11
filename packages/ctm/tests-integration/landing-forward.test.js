'use strict';
// Acceptance coverage for the mirror role and the drain refusal: a MIRROR forwards a landing job to the
// configured INTEGRATOR as one `git bundle` + its commit-gate proofs.
//
// The fixture is the one the cases name: a bare origin, clone A (the integrator, `landing.boxId
// box-a`) and clone B (the mirror, `box-b`), each with the transport pointed at the other by LOCAL
// git config only (`landing.integratorRemote` / `landing.integratorRepo`) — nothing committed, which
// is the deviation from the pool file channel (ssh instead).
//
// The default transport is exercised FOR REAL: `ssh`/`scp` are shimmed on the child's PATH, and the
// shims do what the real pair does for this one case — copy the file, run the command string — so
// `land submit` on B runs `land import` in A through the same code path production uses.
//
// B never starts a runner and nothing here touches the network.
// The integrator half changed: `land import` on A starts A's OWN runner the way a local
// submit does, so A's forwarded job really is drained within a second or two — the cases below say
// what they need about A without depending on the moment that happens, and `land wait` on B is
// exercised against the terminal state it writes back.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { detachedFixtureNodeOptions } = require('../tests/helpers/detached-fixture-env');
const { loadLandingConfig, loadTargetLandingConfig } = require('../lib/landing/config');
const forward = require('../lib/landing/forward');
const integrator = require('../lib/landing/integrator');
const proof = require('../lib/landing/proof');
const queue = require('../lib/landing/queue');
const submit = require('../lib/landing/submit');
// The trust fixture — the loopback CTM fake that answers `trusted_repo_roots` for
// the `bin/land.js` children this file spawns, and the in-process reader pin `trustRepos()` uses.
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');

const LAND = require.resolve('../bin/land.js');
// The project directory the layout puts this CLI in (`packages/ctm/` here, `packages/ctm/` in
// the OSS export) — derived from the resolved script, never spelled.
const CTM_DIR = path.dirname(path.dirname(LAND));

const IDENTITY = { GIT_AUTHOR_NAME: 'Landing Forward Test', GIT_AUTHOR_EMAIL: 'landing-forward-test@example.com', GIT_COMMITTER_NAME: 'Landing Forward Test', GIT_COMMITTER_EMAIL: 'landing-forward-test@example.com' };

const tmpDirs = [];

after(() => {
  // This file pinned its own trust reader for the scratch roots it made; leave the
  // process exactly as it was found (a later file in the same process must not inherit the pin).
  trustedRepos._reset();
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args) {
  const res = spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv()), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function commit(dir, message) {
  runGit(dir, ['add', '-A']);
  runGit(dir, ['commit', '-qm', message]);
  return runGit(dir, ['rev-parse', 'HEAD']).trim();
}

// The `land` CLI as a child process. INVOCATION_ID and CTM_SESSION_ID are cleared so a scratch world
// can never be handed to the host's user manager, and `PATH` is prefixed with the ssh/scp shims.
// `...trustEnv()` is the trust fixture's loopback CTM — the address a child needs to
// read the `trusted_repo_roots` setting, and the only reason a scratch repo's committed `.ctm.json`
// is allowed to run its gate. It is spread BEFORE `extra`, so a case that wants another address wins.
function land(cwd, args, { shims, session } = {}) {
  const env = gitEnv({
    CTM_SESSION_ID: session || '',
    INVOCATION_ID: '',
    // The warm plan is ON in source and moves one reusable `land-warm` checkout after
    // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
    // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
    LAND_WARM: '0',
    CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
    NODE_OPTIONS: detachedFixtureNodeOptions(),
    PATH: shims ? `${shims}${path.delimiter}${process.env.PATH}` : process.env.PATH,
    ...trustEnv(),
  });
  if (!session) delete env.CTM_SESSION_ID;
  const res = spawnSync(process.execPath, [LAND, ...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function lastJson(stdout) {
  const lines = String(stdout).split('\n').map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue;
    try {
      return JSON.parse(lines[index]);
    } catch (error) {
      /* expected: a human line ending in punctuation on the same stream — keep looking for the payload */
    }
  }
  return null;
}

function landingRoot(dir) {
  return path.join(dir, '.git', 'landing');
}

function jobOf(dir, id) {
  return JSON.parse(fs.readFileSync(path.join(landingRoot(dir), 'jobs', `${id}.json`), 'utf8'));
}

function jobsOf(dir) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(landingRoot(dir), 'jobs'));
  } catch (error) {
    /* expected: nothing has ever been submitted or imported in this clone, so jobs/ does not exist */
    return [];
  }
  return names.filter((name) => name.endsWith('.json')).map((name) => jobOf(dir, name.slice(0, -'.json'.length)));
}

// Every ref under the inbox namespace on the integrator, sorted. The atomic-import cases are
// stated over this set (a refusal leaves it unchanged, an acceptance adds exactly the job's own ref).
function inboxRefsOf(dir) {
  return runGit(dir, ['for-each-ref', '--format=%(refname)', 'refs/landing/inbox/']).split('\n').map((line) => line.trim()).filter(Boolean).sort();
}

function queueOrder(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(landingRoot(dir), 'queue.json'), 'utf8')).order;
  } catch (error) {
    /* expected: no job has ever been queued in this clone, so queue.json does not exist */
    return [];
  }
}

function metricsOf(dir) {
  const dirPath = path.join(landingRoot(dir), 'metrics');
  let names = [];
  try {
    names = fs.readdirSync(dirPath);
  } catch (error) {
    /* expected: nothing has been recorded in this clone yet */
    return [];
  }
  const rows = [];
  for (const name of names.filter((entry) => entry.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dirPath, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch (error) {
        /* expected: a torn final line from a process killed mid-append */
      }
    }
  }
  return rows;
}

function runnerLogsOf(dir) {
  try {
    return fs.readdirSync(path.join(landingRoot(dir), 'logs')).filter((name) => name.startsWith('runner-'));
  } catch (error) {
    /* expected: no runner ever started here, so landing/logs/ does not exist */
    return [];
  }
}

// `ssh`/`scp` shims. The real transport passes `-o BatchMode=yes [-q] <src> <remote>:<dest>` to scp
// and `-o BatchMode=yes <remote> <command string>` to ssh, so the shims are the identity for both: a
// local copy (the "remote" is this same filesystem) and `sh -c` (the command string is already
// shell-quoted by `train.shQuote`).
function writeShims(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const scp = '#!/bin/sh\n# -o BatchMode=yes -q <src> <remote>:<dest>\nsrc="$4"\nspec="$5"\ncp -f "$src" "${spec#*:}"\n';
  const ssh = '#!/bin/sh\n# -o BatchMode=yes <remote> <command>\nexec sh -c "$4"\n';
  fs.writeFileSync(path.join(dir, 'scp'), scp, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'ssh'), ssh, { mode: 0o755 });
  return dir;
}

// One world: a bare origin, the integrator clone A and the mirror clone B, both configured by LOCAL
// git config only. The integrator's CLI is reachable at the path the transport derives
// (`<integratorRepo>/<layout>/bin/land.js`), so the import runs the SAME script this test runs.
// `publish` adds the `landing.publish` block, which `land sync` requires to run at all (without it the
// verb refuses `sync_not_configured` before the mirror branch). It is OFF by default, so every case that
// does not ask for it keeps the exact config it had before.
function mkWorld({ publish = false } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-forward-')));
  tmpDirs.push(dir);
  trustRepos(dir); //the seed and both clones carry a committed `.ctm.json` this file loads in process
  const origin = path.join(dir, 'origin.git');
  runGit(dir, ['init', '-q', '--bare', '-b', 'main', origin]);

  const seed = path.join(dir, 'seed');
  runGit(dir, ['init', '-q', '-b', 'main', seed]);
  runGit(seed, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runGit(seed, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  const landing = { target: 'main', gates: [{ name: 'stub', run: 'true', timeoutSeconds: 60 }], integrator: 'box-a' };
  if (publish) landing.publish = { remote: 'origin', branch: 'main' };
  write(seed, '.ctm.json', `${JSON.stringify({ landing }, null, 2)}\n`);
  write(seed, 'src/base.txt', 'base\n');
  commit(seed, 'base');
  runGit(seed, ['remote', 'add', 'origin', origin]);
  runGit(seed, ['push', '-q', 'origin', 'main']);
  const base = runGit(seed, ['rev-parse', 'main']).trim();

  const clone = (name, boxId) => {
    const target = path.join(dir, name);
    runGit(dir, ['clone', '-q', origin, target]);
    runGit(target, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    runGit(target, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    runGit(target, ['config', 'landing.boxId', boxId]);
    return target;
  };
  const A = clone('A', 'box-a');
  const B = clone('B', 'box-b');
  const shims = writeShims(path.join(dir, 'shims'));
  runGit(B, ['config', 'landing.integratorRemote', 'box-a']);
  runGit(B, ['config', 'landing.integratorRepo', A]);
  // The CLI the transport will run on the "remote", at exactly the path it derives.
  const cli = forward.importArgv(A, 'bundle', 'proofs', 'box-b', null)[1];
  const cliRel = path.relative(A, cli);
  assert.ok(!cliRel.startsWith('..'), `the derived CLI path ${cli} must live under the integrator repo ${A}`);
  fs.mkdirSync(path.dirname(path.join(A, cliRel)), { recursive: true });
  try { fs.unlinkSync(path.join(A, cliRel)); } catch (error) { /* expected: nothing there yet */ }
  fs.symlinkSync(LAND, path.join(A, cliRel));
  return { dir, origin, seed, A, B, shims, base };
}

// A scratch repository with a committed `.ctm.json` (the policy an integrator is configured by, so it
// has to be in a COMMIT) and nothing else — no origin, no clone. `integratorId` is written verbatim,
// so a caller can hand in surrounding whitespace to prove the value is trimmed.
function mkScratch({ integratorId } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-integrator-')));
  tmpDirs.push(dir);
  trustRepos(dir); //its committed `.ctm.json` is loaded in process by the cases below
  runGit(dir, ['init', '-q', '-b', 'main', '.']);
  runGit(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runGit(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  const landing = { target: 'main', gates: [{ name: 'stub', run: 'true', timeoutSeconds: 60 }] };
  if (integratorId !== undefined) landing.integrator = integratorId;
  write(dir, '.ctm.json', `${JSON.stringify({ landing }, null, 2)}\n`);
  write(dir, 'README.md', 'base\n');
  commit(dir, 'base');
  return dir;
}

// A PASS proof for `commit`, keyed by (tree, planBaseTree) + the COMMITTED gates hash — exactly what
// a gate run records, and the only thing a forward is allowed to carry.
function recordProofFor(repo, commitSha, gatesHash) {
  const key = proof.commitProofKey(repo, commitSha);
  assert.ok(key, `no proof key for ${commitSha}`);
  proof.recordProof(landingRoot(repo), {
    tree: key.tree, planBaseTree: key.planBaseTree, gatesHash, verdict: 'PASS', source: 'commit', commit: commitSha, seconds: 3, at: new Date().toISOString(),
  });
  return key;
}

// A branch in `repo` that changes `file`, committed on top of the clone's current main.
function branchWith(repo, name, file, content) {
  runGit(repo, ['checkout', '-q', '-b', name, 'main']);
  write(repo, file, content);
  const tip = commit(repo, `${name} touches ${file}`);
  runGit(repo, ['checkout', '-q', 'main']);
  return tip;
}

// On real repositories: the half of the role that cannot be decided from a config object alone
// (a committed policy read through git, `landing.boxId` from local git config, the drain refusal).
describe('the integrator role', () => {
  test('the named box integrates, every other box is a mirror', () => {
    const { A, B } = mkWorld();
    const configA = loadLandingConfig(A);
    assert.strictEqual(configA.integrator, 'box-a');
    assert.deepStrictEqual(integrator.role(configA, A), { role: 'integrator', integrator: 'box-a', boxId: 'box-a', configured: true });
    assert.deepStrictEqual(integrator.role(configA, B), { role: 'mirror', integrator: 'box-a', boxId: 'box-b', configured: true });
    // A box that has not identified itself is a mirror: it must never be the one that moves the target.
    runGit(B, ['config', '--unset', 'landing.boxId']);
    assert.strictEqual(integrator.selfBoxId(B), null);
    assert.strictEqual(integrator.role(configA, B).role, 'mirror');
  });

  test('the committed policy surfaces `integrator` trimmed, and absent stays undefined', () => {
    assert.strictEqual(loadLandingConfig(mkScratch({ integratorId: '  box-a  ' })).integrator, 'box-a');
    const config = loadLandingConfig(mkScratch());
    assert.strictEqual(config.integrator, undefined);
    assert.ok(Object.prototype.hasOwnProperty.call(config, 'integrator'), 'the key is present-and-undefined, so a reader never has to guess');
  });

  test('a repository with no integrator configured never refuses', () => {
    const dir = mkScratch();
    assert.strictEqual(forward.requireIntegrator(dir).role, 'integrator');
    assert.strictEqual(forward.requireIntegrator(dir).configured, false);
  });

  test('a mirror refuses with not_integrator, naming both boxes and the target', () => {
    const { A, B } = mkWorld();
    assert.strictEqual(forward.requireIntegrator(A).role, 'integrator');
    assert.throws(() => forward.requireIntegrator(B), (error) => {
      assert.strictEqual(error.code, 'not_integrator');
      assert.strictEqual(error.integrator, 'box-a');
      assert.strictEqual(error.boxId, 'box-b');
      assert.strictEqual(error.target, 'main');
      assert.match(error.message, /box-b/);
      assert.match(error.message, /box-a/);
      return true;
    });
  });

  test('the forward base is this mirror\'s whole view of origin, and a clone with no such ref refuses', () => {
    const { A, seed } = mkWorld();
    assert.strictEqual(forward.originTip(A, loadLandingConfig(A)), runGit(seed, ['rev-parse', 'main']).trim());
    const bare = mkScratch();
    assert.throws(() => forward.originTip(bare, loadLandingConfig(bare)), (error) => error.code === 'integrator_unreachable');
  });

  test('a forwarded job is visible to `land status` here and is NOT active, so a later submit makes its own job', () => {
    const dir = mkScratch({ integratorId: 'box-a' });
    const root = landingRoot(dir);
    const id = queue.newJobId();
    queue.enqueue(root, {
      contract: 1, id, repo: path.join(dir, '.git'), branch: 'work', tip: 'a'.repeat(40), title: 'forwarded',
      titleExplicit: false, submittedBy: { session: 's1', pid: 1, cwd: dir }, state: 'forwarded', reason: null,
      priority: 'normal', priorityHistory: [], preemptions: 0, base: null, train: null, tree: null, verdict: null,
      conflictPaths: [], conflictPreview: null, overlapWithTarget: [], policySource: 'worktree', runnerPid: null,
      timestamps: { queued: queue.nowIso() }, gateLog: null,
      forwarded: { from: 'box-b', integrator: 'box-a', integratorJobId: 'j-remote', base: 'b'.repeat(40), at: queue.nowIso(), proofs: 0 },
    });
    assert.deepStrictEqual(queue.statusJobs(queue.listJobs(root)).map((job) => job.id), [id]);
    assert.strictEqual(queue.isActive(queue.readJob(root, id)), false);
    assert.strictEqual(queue.ownActiveJob(root, 's1', 'work'), null);
  });
});

describe('a mirror forwards to the integrator', () => {
  test('the whole forward: bundle + proofs on A, a `forwarded` local job on B, no runner anywhere', () => {
    const { A, B, shims, base } = mkWorld();
    const hash = require('../lib/landing/config').gatesHash(loadLandingConfig(B).gates);
    const tip = branchWith(B, 'work', 'src/work.txt', 'work\n');
    const key = recordProofFor(B, tip, hash);

    const res = land(B, ['submit', '--branch', 'work', '--json'], { shims, session: 'sess-b' });
    assert.strictEqual(res.status, 0, `submit failed: ${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.ok(payload, `no payload on stdout: ${res.stdout}`);

    // The bundle is on A, under refs/landing/inbox/<from>/<jobId>, and A queued the job ---
    // `land import` now starts the INTEGRATOR's own runner, exactly as a local submit does,
    // so A's job may be `in_progress`/`landed` by the time these lines run. The facts asserted here
    // are the ones that cannot race (the ref, the record's own fields, whose job it is); the drain
    // itself is asserted by name below, through the runner log and through the job's terminal state.
    assert.strictEqual(payload.state, 'forwarded');
    assert.strictEqual(payload.forwarded.integrator, 'box-a');
    assert.match(payload.forwarded.integratorJobId, /^[0-9A-Za-z]+$/);
    const jobId = payload.jobId;
    assert.strictEqual(runGit(A, ['rev-parse', `refs/landing/inbox/box-b/${jobId}`]).trim(), tip);
    // An accepted forward writes EXACTLY the one ref the job owns — no more.
    assert.deepStrictEqual(inboxRefsOf(A), [`refs/landing/inbox/box-b/${jobId}`], 'exactly one ref, the one the job owns');
    const remoteJob = jobOf(A, payload.forwarded.integratorJobId);
    assert.strictEqual(remoteJob.tip, tip);
    assert.deepStrictEqual(remoteJob.forwarded, { from: 'box-b', session: 'sess-b', originalJobId: jobId });
    assert.strictEqual(remoteJob.submittedBy.session, 'sess-b');
    assert.strictEqual(remoteJob.importRef, `refs/landing/inbox/box-b/${jobId}`);
    assert.ok(
      queueOrder(A).includes(payload.forwarded.integratorJobId) || queue.TERMINAL_STATES.includes(remoteJob.state),
      `A owns the job (order ${JSON.stringify(queueOrder(A))}, state ${remoteJob.state})`,
    );
    // The import spawned the integrator's runner (the log file is created with the
    // child), and B never spawns one — that is the whole point.
    assert.ok(runnerLogsOf(A).length >= 1, 'the import started the integrator runner');

    // --- the mirror's own record: forwarded, out of the runnable order, no ref moved, no runner ---
    assert.strictEqual(jobOf(B, jobId).state, 'forwarded');
    assert.strictEqual(jobOf(B, jobId).forwarded.integratorJobId, payload.forwarded.integratorJobId);
    assert.deepStrictEqual(queueOrder(B), [], 'a forwarded job never sits in the local runnable order');
    assert.strictEqual(runGit(B, ['rev-parse', 'refs/heads/main']).trim(), base, 'B moved no ref');
    assert.deepStrictEqual(runnerLogsOf(B), [], 'no local runner was spawned');

    // B's proof arrived, under the exact key + gates hash, and closes the chain ---
    const accepted = proof.readProof(landingRoot(A), { tree: key.tree, planBaseTree: key.planBaseTree, gatesHash: hash });
    assert.ok(accepted, 'the integrator accepted the forwarded proof');
    assert.strictEqual(accepted.verdict, 'PASS');
    assert.strictEqual(accepted.forwardedFrom, 'box-b');
    assert.strictEqual(accepted.commit, tip);
    // A proof for every link is what makes the integrator's gate run unnecessary — the job is
    // admitted merge-first on the strength of B's gate, not by gating it again here (INFERENCE: this
    // asserts the chain the admission reads, not the admission itself).
    assert.strictEqual(proof.proofChain(A, landingRoot(A), { base, tip, gatesHash: hash }).ok, true);
    assert.deepStrictEqual(proof.readProof(landingRoot(B), { tree: key.tree, planBaseTree: key.planBaseTree, gatesHash: hash }).forwardedFrom, undefined, 'B\'s own proof is not marked as forwarded');

    // The forward latency, on both sides ---
    const mirrored = metricsOf(B).filter((row) => row.event === 'forwarded');
    assert.strictEqual(mirrored.length, 1, 'exactly one forward metric row on the mirror');
    assert.strictEqual(mirrored[0].jobId, jobId);
    assert.strictEqual(mirrored[0].from, 'box-b');
    assert.ok(Number.isFinite(mirrored[0].seconds) && mirrored[0].seconds >= 0, `seconds=${mirrored[0].seconds}`);
    const integrated = metricsOf(A).filter((row) => row.event === 'forwarded');
    assert.strictEqual(integrated.length, 1, 'exactly one forward metric row on the integrator');
    assert.strictEqual(integrated[0].from, 'box-b');
    assert.strictEqual(integrated[0].originalJobId, jobId);
    assert.ok(Number.isFinite(integrated[0].seconds) && integrated[0].seconds >= 0, `seconds=${integrated[0].seconds}`);

    // `land wait` on the mirror follows the job to the integrator over the
    // same transport, and the integrator's answer is written BACK onto the local job, so this box's
    // own record becomes terminal with the state the integrator reported — not `forwarded` for ever.
    const waited = land(B, ['wait', jobId, '--timeout-s', '60'], { shims });
    assert.strictEqual(waited.status, 0, `expected the integrator's terminal state: ${waited.stdout}${waited.stderr}`);
    assert.match(waited.stdout, new RegExp(`job ${jobId} landed on box-a \\(as ${payload.forwarded.integratorJobId}\\)`), waited.stdout);
    const settled = jobOf(B, jobId);
    assert.strictEqual(settled.state, 'landed', 'the mirror\'s own job is terminal, not `forwarded`');
    assert.strictEqual(settled.forwarded.remoteState, 'landed');
    assert.match(settled.forwarded.landedCommit, /^[0-9a-f]{40}$/, `landedCommit=${settled.forwarded.landedCommit}`);
    assert.strictEqual(runGit(A, ['rev-parse', 'refs/heads/main']).trim(), settled.forwarded.landedCommit, 'the commit the integrator landed is the one the mirror recorded');
    // ... and it is NOT runnable here afterwards: B never picks up a job it forwarded.
    assert.deepStrictEqual(queueOrder(B), []);

    // The mirror refuses to run the queue, and refuses before it moves anything ---
    const refused = land(B, ['run', '--once'], { shims });
    assert.strictEqual(refused.status, 1);
    assert.match(refused.stderr, /not_integrator/);
    assert.strictEqual(runGit(B, ['rev-parse', 'refs/heads/main']).trim(), base);
    assert.deepStrictEqual(runnerLogsOf(B), []);
  });

  test('a conflict the INTEGRATOR finds is relayed to the mirror\'s session with the paths', () => {
    const { A, B, shims } = mkWorld();
    // A's main moves under the file, and B (which has not fetched) cannot see it: the local precheck
    // passes, so the refusal can only come from the integrator's own precheck.
    write(A, 'src/base.txt', 'integrator side\n');
    commit(A, 'integrator moves src/base.txt');
    const tip = branchWith(B, 'clash', 'src/base.txt', 'mirror side\n');
    assert.strictEqual(runGit(B, ['merge-base', '--is-ancestor', 'main', tip]).trim() === '', true, 'sanity: B\'s branch is clean against B\'s own main');

    const res = land(B, ['submit', '--branch', 'clash', '--json'], { shims, session: 'sess-b' });
    assert.strictEqual(res.status, 3, `expected the conflict exit code, got ${res.status}: ${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.error, 'conflict_at_submit');
    assert.ok(payload.paths.includes('src/base.txt'), `paths=${JSON.stringify(payload.paths)}`);
    assert.match(payload.message, /conflicts with main/);

    // The refusal is an event on BOTH boxes, and no job is left queued on the mirror.
    assert.ok(metricsOf(B).some((row) => row.event === 'refused' && row.reason === 'conflict_at_submit'), 'the mirror recorded the relayed refusal');
    assert.ok(metricsOf(A).some((row) => row.event === 'refused' && row.reason === 'conflict_at_submit'), 'the integrator recorded its own refusal');
    assert.deepStrictEqual(queueOrder(B), [], 'the mirror keeps nothing runnable');
    assert.deepStrictEqual(queueOrder(A), [], 'a refused job never enters the integrator queue');
    // The mirror's own record of the attempt is a failed job, and the integrator holds no job for it at
    // all. The refusal is a NO-OP on the integrator's ref store — the import fetches
    // the bundle into `refs/landing/inbox/<from>/<jobId>`, the precheck then refuses, and the guard
    // removes the ref it just wrote, so a refused forward leaves neither a job NOR a ref behind.
    const failed = jobsOf(B).filter((job) => job.state === 'failed');
    assert.strictEqual(failed.length, 1, `expected exactly one failed job on the mirror, got ${JSON.stringify(jobsOf(B).map((job) => job.state))}`);
    assert.strictEqual(failed[0].reason, 'conflict_at_submit');
    // The refusal's `{base, targetRef}` are recorded on the MIRROR's OWN job, not
    // only in the payload its session is thrown — `land inspect` on the mirror then answers "what do I
    // merge?" on its own. The base is the integrator's own main at refusal time (its precheck's target
    // tip), and the ref is the branch the job was submitted against.
    assert.strictEqual(failed[0].error.base, runGit(A, ['rev-parse', 'main']).trim(), 'the integrator\'s base is on the mirror\'s own job record');
    assert.strictEqual(failed[0].error.targetRef, 'refs/heads/main');
    assert.strictEqual(payload.base, failed[0].error.base, 'the thrown payload and the job record name the SAME base');
    assert.deepStrictEqual(inboxRefsOf(A), [], 'a refused forward leaves zero refs under refs/landing/inbox/');
    assert.deepStrictEqual(jobsOf(A), [], 'a refused forward creates no job record on the integrator');
  });

  test('a proof whose gatesHash is not this integrator\'s is refused, and the job still queues', () => {
    const { A, B, shims } = mkWorld();
    const tip = branchWith(B, 'work', 'src/work.txt', 'work\n');
    // A proof recorded under a hash the integrator does not have (a gate-policy change is exactly this
    // case): it must not be written into the integrator's store, and it must not fail the forward.
    const foreign = 'f'.repeat(64);
    assert.notStrictEqual(loadLandingConfig(B).gates.length, 0, 'sanity: the fixture has gates');
    recordProofFor(B, tip, foreign);

    const res = land(B, ['submit', '--branch', 'work', '--json'], { shims, session: 'sess-b' });
    assert.strictEqual(res.status, 0, res.stderr);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.state, 'forwarded');
    const key = proof.commitProofKey(B, tip);
    const own = require('../lib/landing/config').gatesHash(loadLandingConfig(B).gates);
    assert.strictEqual(proof.readProof(landingRoot(A), { tree: key.tree, planBaseTree: key.planBaseTree, gatesHash: own }), null, 'nothing was accepted under the integrator\'s own hash');
    assert.strictEqual(proof.readProof(landingRoot(A), { tree: key.tree, planBaseTree: key.planBaseTree, gatesHash: foreign }), null, 'and nothing was written under the foreign one');
    // A's import starts A's runner, so the job may already have moved on from `queued` —
    // what this case is about is that the foreign proof neither failed the forward nor blocked it.
    assert.notStrictEqual(jobOf(A, payload.forwarded.integratorJobId).state, 'failed', 'a foreign proof does not fail the forward');
  });
});

// The priority crosses the SSH carrier too -----------------------------------------
//
// The local-carrier cases live in `landing-forward-local.test.js`; this one proves the OTHER transport
// (`ssh`/`scp`, the pair the production `landing.integratorRemote` walk declares) carries the same
// packet fields, because both carriers ship the packet file verbatim and run the same `land import`.

describe('the priority rides the ssh carrier as well as the local one', () => {
  test('`--priority high --reason <r>` is high on the integrator over scp/ssh', () => {
    const { A, B, shims } = mkWorld();
    const hash = require('../lib/landing/config').gatesHash(loadLandingConfig(B).gates);
    const tip = branchWith(B, 'work', 'src/prio.txt', 'prio\n');
    recordProofFor(B, tip, hash);

    const res = land(B, ['submit', '--branch', 'work', '--priority', 'high', '--reason', 'owner asked', '--json'], { shims, session: 'sess-prio' });
    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.state, 'forwarded');

    const remote = jobOf(A, payload.forwarded.integratorJobId);
    assert.ok(remote, 'the integrator holds the forwarded job');
    assert.strictEqual(remote.tip, tip);
    assert.strictEqual(remote.priority, 'high', 'the level crossed the ssh carrier');
    const entry = remote.priorityHistory[remote.priorityHistory.length - 1];
    assert.strictEqual(entry.to, 'high');
    assert.strictEqual(entry.reason, 'owner asked');
    assert.strictEqual(entry.via, 'forward');
  });
});

// The mirror half, including the two failures it must not swallow ---------

describe('the import role check, the failed forward, and the write-back', () => {
  // `land import` runs ON the integrator. A box whose own `landing.boxId` says otherwise is a
  // mirror, and an import there would fetch another box's commits into a ref nobody drains.
  test('an import on a box that is not the integrator is refused not_integrator, relayed by name', () => {
    const { A, B, shims } = mkWorld();
    // A stops being the integrator for its own repository (the config commit names box-a).
    runGit(A, ['config', 'landing.boxId', 'box-other']);
    branchWith(B, 'work', 'src/work.txt', 'work\n');

    const res = land(B, ['submit', '--branch', 'work', '--json'], { shims, session: 'sess-b' });
    assert.strictEqual(res.status, 1, `expected the relayed refusal: ${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    // The code arrives BY NAME. `bin/land.js#reportFailure` writes every non-conflict
    // refusal as `error: { code, message }`, and reading only the bare-string form collapsed all of
    // them (this one included) to `forward_refused`, losing the integrator's own text with it.
    assert.strictEqual(payload.error.code, 'not_integrator', res.stdout);
    assert.match(payload.error.message, /is not the integrator/, payload.error.message);
    assert.match(payload.error.message, /box-a/, payload.error.message);

    // ... and the local job carries the REAL reason, not a collapsed `forward_refused`.
    const failed = jobsOf(B).filter((job) => job.state === 'failed');
    assert.strictEqual(failed.length, 1, JSON.stringify(jobsOf(B).map((job) => job.state)));
    assert.strictEqual(failed[0].reason, 'not_integrator');
    assert.strictEqual(failed[0].error.code, 'not_integrator');
    assert.deepStrictEqual(queueOrder(B), [], 'nothing is left runnable on the mirror');
    assert.deepStrictEqual(jobsOf(A), [], 'the integrator queued nothing');
  });

  // A forward that never reached the integrator used to leave the write in the mirror's own
  // queue order for ever — a job no runner on that box can ever run.
  test('a forward with no transport fails the local job with `forward_failed`, never leaves it queued', () => {
    const { B, shims } = mkWorld();
    // This mirror has no way to reach the integrator: no ssh destination, no pool target.
    runGit(B, ['config', '--unset', 'landing.integratorRemote']);
    runGit(B, ['config', '--unset', 'landing.integratorRepo']);
    branchWith(B, 'work', 'src/work.txt', 'work\n');

    const res = land(B, ['submit', '--branch', 'work', '--json'], { shims, session: 'sess-b' });
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    const payload = lastJson(res.stdout);
    assert.strictEqual(payload.error.code, 'integrator_unreachable');

    const jobs = jobsOf(B);
    assert.strictEqual(jobs.length, 1, JSON.stringify(jobs.map((job) => job.state)));
    assert.strictEqual(jobs[0].state, 'failed');
    assert.strictEqual(jobs[0].reason, 'forward_failed');
    assert.strictEqual(jobs[0].error.code, 'integrator_unreachable');
    assert.deepStrictEqual(queueOrder(B), [], 'the stranded job left the runnable order');
  });

  // The write-back and the poll interval, with the clock, the sleep and the remote read
  // injected — no transport, no ssh, no waiting.
  function forwardedScratch() {
    const dir = mkScratch({ integratorId: 'box-a' });
    const root = landingRoot(dir);
    const id = queue.newJobId();
    queue.enqueue(root, {
      contract: 1, id, repo: path.join(dir, '.git'), branch: 'work', tip: 'a'.repeat(40), title: 'forwarded',
      titleExplicit: false, submittedBy: { session: 's1', pid: 1, cwd: dir }, state: 'forwarded', reason: null,
      priority: 'normal', priorityHistory: [], preemptions: 0, base: null, train: null, tree: null, verdict: null,
      conflictPaths: [], conflictPreview: null, overlapWithTarget: [], policySource: 'worktree', runnerPid: null,
      timestamps: { queued: queue.nowIso() }, gateLog: null,
      forwarded: { integrator: 'box-a', integratorJobId: 'j-remote', base: 'b'.repeat(40), at: queue.nowIso(), proofs: 0 },
    });
    return { dir, root, id };
  }

  test('`land wait` polls at the ONE shared interval, re-exported by the rewake watcher', async () => {
    const { dir, root, id } = forwardedScratch();
    const watcher = require('../lib/landing/rewake-watch');
    assert.strictEqual(forward.DEFAULT_POLL_MS, watcher.DEFAULT_POLL_MS, 'one definition, two readers');

    const slept = [];
    let t = 0;
    const code = await forward.waitForwarded({ root, cwd: dir }, id, {
      now: () => t,
      sleep: async (ms) => { slept.push(ms); t += 60_000; },
      remote: { state: 'queued' },
    }, 30_000);
    assert.strictEqual(code, 75, 'a job that never settles reports 75');
    assert.deepStrictEqual(slept, [forward.DEFAULT_POLL_MS], 'the interval is the shared constant, not a literal');
  });

  test('a terminal remote state is written back onto the local job (and only once)', async () => {
    const { dir, root, id } = forwardedScratch();
    const train = 'c'.repeat(40);
    const synced = await forward.syncForwardedOnce({ root, cwd: dir }, id, { remote: { state: 'landed', reason: null, train } });
    assert.strictEqual(synced.terminal, true);
    const job = queue.readJob(root, id);
    assert.strictEqual(job.state, 'landed');
    assert.strictEqual(job.forwarded.remoteState, 'landed');
    assert.strictEqual(job.forwarded.landedCommit, train);
    assert.deepStrictEqual(queueOrder(dir), [], 'a settled forward is still not runnable here');
    // A job that is no longer `forwarded` is not a forwarded job: the second call is a no-op.
    assert.strictEqual(await forward.syncForwardedOnce({ root, cwd: dir }, id, { remote: { state: 'landed' } }), null);
  });
});

// The rewake watcher's forwarded half -----------------------------------------------
//
// The hook arms on `land submit`, and on a MIRROR that job is `forwarded` — NOT terminal
// (lib/landing/queue/init/01.js TERMINAL_STATES). Before this the watcher polled a queue-owned state
// for its whole 12 h deadline and the mirror's session was never woken. The read-back seam is forward
// .js's own `syncForwardedOnce`, injected here so no case needs a transport.

const rw = require('../lib/landing/rewake-watch');

/** The PostToolUse payload a scripted `land submit` produces, naming `id`. */
function submitHookStdin(id) {
  return JSON.stringify({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    cwd: '/repo',
    tool_input: { command: 'node bin/land.js submit --json' },
    tool_response: JSON.stringify({ ok: true, jobId: id, position: 1 }),
  });
}

/** A mirror's local job record (a real file, read by the watcher's own strict reader). */
function writeMirrorJob(root, id, state, extra = {}) {
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'jobs', `${id}.json`), JSON.stringify({
    contract: 1,
    id,
    branch: 'work',
    tip: 'a'.repeat(40),
    train: null,
    state,
    reason: null,
    target: 'main',
    submittedBy: { session: 'sess-w', pid: 1, cwd: '/repo' },
    timestamps: { queued: '2026-11-14T10:00:00.000Z' },
    forwarded: { integrator: 'box-a', integratorJobId: 'j-remote', base: 'b'.repeat(40), at: '2026-11-14T10:00:00.000Z', proofs: 0 },
    ...extra,
  }));
}

/** Run the watcher with stderr captured, the way bin/claude-hook.js does. */
async function runWatcher(args) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    return { code: await rw.main(args), stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

function metricRows(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort()
    .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n'))
    .filter((line) => line.trim()).map((line) => JSON.parse(line));
}

describe('a forwarded job wakes the session like a local one', () => {
  test('the remote terminal state is written back, and the watch wakes on it', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forward-rewake-')));
    tmpDirs.push(root);
    const id = queue.newJobId();
    const train = 'd'.repeat(40);
    let calls = 0;
    const syncForwarded = async (ctx, jobId) => {
      calls += 1;
      assert.strictEqual(ctx.root, root, 'the seam is handed the watcher\'s own landing root');
      assert.strictEqual(jobId, id);
      writeMirrorJob(root, id, 'landed', { train }); // exactly what forward.js writes back
      return { terminal: true, remote: { state: 'landed' } };
    };
    writeMirrorJob(root, id, 'forwarded');

    const { code, stderr } = await runWatcher({
      stdinText: submitHookStdin(id),
      env: { CTM_SESSION_ID: 'sess-w' },
      now: () => 0,
      sleep: async () => { throw new Error('the watch must not sleep after the write-back'); },
      landingRootFor: () => root,
      syncForwarded,
    });
    assert.strictEqual(code, 2, 'the forwarded job wakes the session');
    assert.strictEqual(calls, 1);
    assert.match(stderr, new RegExp(`Landing job ${id} \\(work@aaaaaaaaaaaa\\) landed`), stderr);
  });

  test('a transport fault on one poll is counted and the watch keeps polling', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forward-rewake-')));
    tmpDirs.push(root);
    const id = queue.newJobId();
    let calls = 0;
    const syncForwarded = async () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error('the integrator did not answer');
        error.code = 'integrator_unreachable';
        throw error;
      }
      writeMirrorJob(root, id, 'failed', { reason: 'forward_refused' });
      return { terminal: true, remote: { state: 'failed', reason: 'forward_refused' } };
    };
    writeMirrorJob(root, id, 'forwarded');

    const { code, stderr } = await runWatcher({
      stdinText: submitHookStdin(id),
      env: { CTM_SESSION_ID: 'sess-w' },
      now: () => 0,
      sleep: async () => {},
      landingRootFor: () => root,
      syncForwarded,
    });
    assert.strictEqual(calls, 2, 'one unreadable hop does not end the watch');
    assert.strictEqual(code, 2);
    assert.match(stderr, /failed/, stderr);
    const rows = metricRows(root).filter((row) => row.event === 'rewake-forward-unreadable');
    assert.strictEqual(rows.length, 1, 'the fault is REPORTED, never swallowed');
    assert.strictEqual(rows[0].reason, 'integrator_unreachable');
  });
});

// A forward that PARKED survives an unreachable integrator ------------------------------
//
// The pool link the transport rides was DOWN 24.4 h in the week measured before this change (224 drops;
// outage p50 0.4 min, p90 15.5 min, longest 190 min), so a mirror's `land submit` must WAIT for the
// link instead of failing the submitter's work: a TRANSIENT transport failure parks the job (state
// `forwarding`, packet moved into `<landing>/forward-outbox/<id>/`) and the same packet is replayed on a
// doubling backoff, for ever — a long outage is made visible by ONE `forward_pending_stale` row, never
// by a failure.
//
// Two harnesses, deliberately:
//  * the state machine (park / classify / replay / sweep) runs through the `deps.transport` seam in a
//    FRESH node process per step (`runDriver` below), which is also what proves the whole state — the
//    packet paths, the proofs, the schedule — lives on disk and nothing else;
//  * the end-to-end cases run the REAL CLI, with `mkWorld`'s ssh/scp shims broken to simulate the
//    outage.
//
// The stub-transport steps are children rather than in-process calls on purpose: those calls print to
// stdout, and a test that swaps `process.stdout.write` swallows the test runner's own TAP output for
// the tests in flight (a probe of `node --test` shows the count dropping). A child cannot do that.

describe('forward park and replay', () => {
  // The refusal shape `forward-pool-transport.js` raises: `landingError(code, message, { detail })`.
  function poolRefusal(detailCode) {
    const error = new Error(`${detailCode}: the pool link is down`);
    error.code = 'forward_transport_refused';
    error.detail = { code: detailCode, message: `${detailCode}: the pool link is down` };
    return error;
  }

  function permError(code) {
    const error = new Error(`${code}: refused`);
    error.code = code;
    return error;
  }

  /**
   * Run `body` in a FRESH node process, with `P` (the JSON params), `forward`, `submit`, `config`,
   * `state`, `path`, `ctxOf(repo)` and `transportFor(mode, detailCode, refuseJobId, calls)` in scope.
   * The body prints one JSON line; this returns it (plus the raw streams). No `process.stdout.write` is
   * ever swapped in the test process itself.
   *
   * `transportFor` modes: `down` (every call throws a transient `forward_transport_refused`),
   * `permanent` (every call throws `hub_grant_required`), `ok` (copies and answers with
   * `j-remote-<jobId>`; a `refuseJobId` in the packet path throws `hub_grant_required` for THAT job),
   * and `forward-op` (the pool transport as it now is — `probe`/`forwardPacket`, every call
   * throwing the named `detailCode`, so a case drives the rollout classifications through the ONE op
   * with no shell and no `put`/`exec` call at all).
   */
  function runDriver(cwd, body, params = {}) {
    const src = `
'use strict';
const path = require('path');
const CTM = ${JSON.stringify(CTM_DIR)};
const forward = require(path.join(CTM, 'lib/landing/forward.js'));
const submit = require(path.join(CTM, 'lib/landing/submit.js'));
const config = require(path.join(CTM, 'lib/landing/config.js'));
const state = require(path.join(CTM, 'lib/landing/state.js'));
const P = ${JSON.stringify(params)};
function refusal(code, detailCode) {
  const error = new Error(detailCode ? detailCode + ': the pool link is down' : code + ': refused');
  error.code = code;
  if (detailCode) error.detail = { code: detailCode, message: error.message };
  return error;
}
function transportFor(mode, detailCode, refuseJobId, calls) {
  const hit = (where, localPath) => { if (calls) calls.push(where); };
  if (mode === 'down') {
    return { put(localPath) { hit('put', localPath); throw refusal('forward_transport_refused', detailCode); }, exec() { hit('exec'); throw refusal('forward_transport_refused', detailCode); } };
  }
  if (mode === 'permanent') {
    return { put(localPath) { hit('put', localPath); throw refusal('hub_grant_required', null); }, exec() { hit('exec'); throw refusal('hub_grant_required', null); } };
  }
  if (mode === 'forward-op') {
    // The pool transport as it now is —
    // the purpose-scoped op. NO put and NO exec exists on it, so a case that parks or fails here
    // proves the new carrier alone decided the job's fate.
    return {
      async probe() { hit('probe'); return { ok: true, opVersion: 1, boxId: 'box-a', integrator: 'box-a', role: 'integrator' }; },
      async forwardPacket() { hit('forwardPacket'); throw refusal('forward_transport_refused', detailCode); },
    };
  }
  return {
    put(localPath) { hit('put', localPath); return '/remote/' + path.basename(localPath); },
    exec(argv) {
      hit('exec');
      const proofs = argv[argv.indexOf('--proofs') + 1] || '';
      if (refuseJobId && proofs.includes(refuseJobId)) throw refusal('hub_grant_required', null);
      const jobId = path.basename(proofs).replace(/^land-forward-/, '').replace(/\\.json$/, '');
      return { status: 0, stdout: JSON.stringify({ contract: 1, ok: true, jobId: 'j-remote-' + jobId }) + '\\n', stderr: '' };
    },
  };
}
function ctxOf(repo) { return { cwd: repo, common: path.join(repo, '.git'), top: repo, root: state.landingDir(repo) }; }
(async () => {
${body}
})().catch((error) => {
  process.stdout.write(JSON.stringify({ thrown: { code: (error && error.code) || 'unexpected', message: String((error && error.message) || error) } }) + '\\n');
  process.exitCode = 1;
});
`;
    const env = gitEnv({
      CTM_SESSION_ID: '',
      INVOCATION_ID: '',
      LAND_WARM: '0',
      CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
      NODE_OPTIONS: detachedFixtureNodeOptions(),
      ...trustEnv(),
    });
    delete env.CTM_SESSION_ID;
    const res = spawnSync(process.execPath, ['-e', src], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', value: lastJson(res.stdout || '') };
  }

  function outboxOf(dir, id) {
    return path.join(landingRoot(dir), 'forward-outbox', id);
  }

  /** Rewrite the parked schedule ON DISK — exactly what the wall clock (or a restart) does for it. */
  function patchPending(dir, id, patch) {
    const file = path.join(landingRoot(dir), 'jobs', `${id}.json`);
    const job = JSON.parse(fs.readFileSync(file, 'utf8'));
    job.forwardPending = { ...job.forwardPending, ...patch };
    fs.writeFileSync(file, JSON.stringify(job));
    return job;
  }

  const expireBackoff = (dir, id) => patchPending(dir, id, { nextAttemptAt: new Date(Date.now() - 1000).toISOString() });

  /** 7 h: past STALE_AFTER_MS (6 h ≈ 2× the longest outage of the last 7 days, 190 min). */
  const staleAge = (dir, id) => patchPending(dir, id, {
    firstAttemptAt: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(),
    nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
  });

  /**
   * The mirror's own submit path, in a fresh process, with the transport stubbed: create the job the way
   * `land submit` does and run `maybeForward`. Returns the driver's exit code, the job id and the tip.
   */
  function parkViaDriver(world, { branch = 'work', session = 'sess-b', mode = 'down', detailCode = 'hub_unreachable', fileName = `${branch}.txt` } = {}) {
    const tip = branchWith(world.B, branch, `src/${fileName}`, `${branch}\n`);
    const run = runDriver(world.B, `
      const ctx = ctxOf(P.repo);
      const cfg = config.loadTargetLandingConfig(P.repo);
      const opts = { flags: new Set(), values: {} };
      const by = { session: P.session, via: 'submit' };
      const resolved = submit.resolveOwnJob({ ctx, config: cfg, cwd: P.repo, branch: P.branch, tip: P.tip, session: P.session, opts, level: 'normal', reason: null, by });
      // The permanent case PROPAGATES out of maybeForward by design, so the driver reports it rather
      // than failing: both outcomes are data for the case that asked for them.
      let code = null;
      let thrown = null;
      try {
        code = await forward.maybeForward({ ctx, config: cfg, cwd: P.repo, job: resolved.job, branch: P.branch, tip: P.tip, session: P.session, opts }, { transport: transportFor(P.mode, P.detailCode, null), integratorRepo: P.integratorRepo });
      } catch (error) {
        thrown = { code: (error && error.code) || 'unexpected', message: String((error && error.message) || error) };
      }
      process.stdout.write(JSON.stringify({ code, thrown, jobId: resolved.job.id }) + '\\n');
    `, { repo: world.B, tip, branch, session, mode, detailCode, integratorRepo: world.A });
    assert.ok(run.value && run.value.jobId, `no job id from the park driver: ${run.stdout}${run.stderr}`);
    return { ...run, tip, jobId: run.value.jobId, code: run.value.code, thrown: run.value.thrown };
  }

  /** One replay of a parked job, in a fresh process. */
  function replayViaDriver(world, id, { mode = 'ok', detailCode = 'hub_unreachable', refuseJobId = null } = {}) {
    const run = runDriver(world.B, `
      const calls = [];
      const outcome = await forward.replayPendingForward(ctxOf(P.repo), P.id, { transport: transportFor(P.mode, P.detailCode, P.refuseJobId, calls), integratorRepo: P.integratorRepo });
      process.stdout.write(JSON.stringify({ outcome, calls }) + '\\n');
    `, { repo: world.B, id, mode, detailCode, refuseJobId, integratorRepo: world.A });
    assert.strictEqual(run.status, 0, `the replay driver failed: ${run.stdout}${run.stderr}`);
    return run;
  }

  /** The shims for "the integrator is unreachable": both hops fail, the way a down link does. */
  function writeDeadShims(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const dead = '#!/bin/sh\nexit 255\n';
    fs.writeFileSync(path.join(dir, 'scp'), dead, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'ssh'), dead, { mode: 0o755 });
    return dir;
  }

  /**
   * The shims for "the import HAPPENED but its answer was lost": `scp` copies the packet as usual,
   * while `ssh` runs the import and throws its answer away (exit 1) — the case that would queue the
   * same work twice if `land import` were not idempotent.
   */
  function writeLostAnswerShims(dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'scp'), '#!/bin/sh\nsrc="$4"\nspec="$5"\ncp -f "$src" "${spec#*:}"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'ssh'), '#!/bin/sh\nsh -c "$4" >/dev/null 2>&1\nexit 1\n', { mode: 0o755 });
    return dir;
  }

  test('the classifier names the transient shapes and only those', () => {
    assert.strictEqual(forward.isTransientForwardError(poolRefusal('hub_unreachable')), true);
    for (const detailCode of ['hub_unreachable', 'machine_unreachable', 'timed_out', 'deadline', 'socket_closed', 'target_side_unreachable']) {
      assert.strictEqual(forward.isTransientForwardError(poolRefusal(detailCode)), true, `${detailCode} is transient`);
    }
    // The ROLLOUT shapes are
    // transient too — a new mirror that meets an old integrator (or a hub that does not relay the op
    // yet) must PARK the job and replay the packet, never strand the submitter's work.
    for (const detailCode of ['op_unknown', 'relay_op_not_allowed']) {
      assert.strictEqual(forward.isTransientForwardError(poolRefusal(detailCode)), true, `${detailCode} is a rollout, not a failure`);
    }
    const unreachable = new Error('scp to box-a failed');
    unreachable.code = 'integrator_unreachable';
    assert.strictEqual(forward.isTransientForwardError(unreachable), true);
    // Permanent: everything that is not a dead link or a rollout gap. The first two are the shapes a
    // mirror with no transport at all produces — they must keep failing the job (they happen BEFORE a
    // packet exists).
    for (const code of ['hub_grant_required', 'usage', 'forward_failed', 'forward_refused', 'forward_packet_invalid']) {
      assert.strictEqual(forward.isTransientForwardError(permError(code)), false, `${code} is permanent`);
    }
    const noDetail = new Error('refused');
    noDetail.code = 'forward_transport_refused';
    assert.strictEqual(forward.isTransientForwardError(noDetail), false, 'a refusal with no named lane reason is not a dead link');
    assert.strictEqual(forward.isTransientForwardError(permError('integrator_unreachable')), true);
    assert.strictEqual(forward.isTransientForwardError(null), false);
    assert.strictEqual(forward.isTransientForwardError('integrator_unreachable'), false);
  });

  test('a transient failure parks the job in the outbox, and `land status` shows it as forwarding', () => {
    const world = mkWorld();
    const parked = parkViaDriver(world, { mode: 'down', detailCode: 'hub_unreachable' });
    assert.strictEqual(parked.thrown, null, parked.stdout);
    assert.strictEqual(parked.code, 0, 'a parked submit exits 0 — the work is not lost');

    const job = jobOf(world.B, parked.jobId);
    assert.strictEqual(job.state, 'forwarding');
    assert.strictEqual(job.reason, null, 'the details live in forwardPending, not in reason');
    const pending = job.forwardPending;
    assert.ok(pending, 'the job carries forwardPending');
    assert.strictEqual(pending.bundlePath, path.join(outboxOf(world.B, parked.jobId), `land-forward-${parked.jobId}.bundle`));
    assert.strictEqual(pending.packetPath, path.join(outboxOf(world.B, parked.jobId), `land-forward-${parked.jobId}.json`));
    assert.ok(fs.existsSync(pending.bundlePath) && fs.existsSync(pending.packetPath), 'both packet files are in the outbox');
    assert.strictEqual(fs.existsSync(path.join(os.tmpdir(), `land-forward-${parked.jobId}.bundle`)), false, 'the packet LEFT os.tmpdir()');
    assert.strictEqual(pending.base, runGit(world.B, ['rev-parse', 'origin/main']).trim());
    assert.strictEqual(pending.attempts, 1);
    assert.strictEqual(pending.lastError.code, 'forward_transport_refused');
    assert.strictEqual(pending.lastError.detailCode, 'hub_unreachable');
    assert.ok(pending.lastError.message.length <= 300, 'the recorded message is bounded');
    assert.ok(Date.parse(pending.nextAttemptAt) > Date.parse(pending.firstAttemptAt), 'the next attempt is scheduled forward');
    assert.strictEqual(job.timestamps.forwardingSince, pending.firstAttemptAt, 'the parking time rides timestamps (the job age)');
    assert.deepStrictEqual(queueOrder(world.B), [], 'a parked job is never runnable on the mirror');
    assert.deepStrictEqual(runnerLogsOf(world.B), [], 'and it starts no runner here');
    // The packet in the outbox is the real thing: its metadata names this job and this tip.
    const stored = JSON.parse(fs.readFileSync(pending.packetPath, 'utf8'));
    assert.strictEqual(stored.meta.jobId, parked.jobId);
    assert.strictEqual(stored.meta.tip, parked.tip);

    const rows = metricsOf(world.B).filter((row) => row.event === 'forward_pending');
    assert.strictEqual(rows.length, 1, 'exactly one forward_pending row');
    assert.strictEqual(rows[0].jobId, parked.jobId);
    assert.strictEqual(rows[0].from, 'box-b');
    assert.strictEqual(rows[0].code, 'forward_transport_refused');
    assert.strictEqual(rows[0].detailCode, 'hub_unreachable');

    // `land status` on the mirror shows the parked job as `forwarding`, with the age anchor it needs.
    const status = land(world.B, ['status', '--json']);
    assert.strictEqual(status.status, 0, `${status.stdout}${status.stderr}`);
    const row = (lastJson(status.stdout).jobs || []).find((entry) => entry.id === parked.jobId);
    assert.ok(row, `the parked job is listed: ${status.stdout}`);
    assert.strictEqual(row.state, 'forwarding');
    assert.strictEqual(row.timestamps.forwardingSince, pending.firstAttemptAt);
  });

  test('a PERMANENT refusal still fails the job, exactly as before', () => {
    const world = mkWorld();
    const parked = parkViaDriver(world, { mode: 'permanent' });
    assert.strictEqual(parked.thrown.code, 'hub_grant_required', parked.stdout);
    const job = jobOf(world.B, parked.jobId);
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(job.reason, 'forward_failed');
    assert.strictEqual(job.error.code, 'hub_grant_required');
    assert.strictEqual(job.forwardPending, undefined, 'nothing was parked');
    assert.strictEqual(fs.existsSync(outboxOf(world.B, parked.jobId)), false, 'no outbox was created');
    assert.deepStrictEqual(metricsOf(world.B).filter((row) => row.event === 'forward_pending'), []);
    assert.deepStrictEqual(queueOrder(world.B), []);
  });

  test('the link recovers, the replay forwards the SAME packet, and the outbox is removed', () => {
    const world = mkWorld();
    const parked = parkViaDriver(world, { mode: 'down', detailCode: 'socket_closed' });
    const pending = jobOf(world.B, parked.jobId).forwardPending;
    expireBackoff(world.B, parked.jobId);
    const replayed = replayViaDriver(world, parked.jobId, { mode: 'ok' });
    assert.strictEqual(replayed.value.outcome.pending, false);
    assert.strictEqual(replayed.value.outcome.failed, undefined);
    // The packet that went out is the one that was parked: same two files, same remote targets.
    assert.deepStrictEqual(replayed.value.calls, ['put', 'put', 'exec']);

    const job = jobOf(world.B, parked.jobId);
    assert.strictEqual(job.state, 'forwarded');
    assert.strictEqual(job.forwardPending, null, 'the park is cleared');
    assert.strictEqual(job.reason, null);
    assert.strictEqual(job.forwarded.integrator, 'box-a');
    assert.strictEqual(job.forwarded.integratorJobId, `j-remote-${parked.jobId}`);
    assert.strictEqual(job.forwarded.base, pending.base, 'the replayed forward keeps the parked base');
    assert.ok(Number.isFinite(job.forwarded.pendingSeconds) && job.forwarded.pendingSeconds >= 0, JSON.stringify(job.forwarded));
    assert.strictEqual(fs.existsSync(outboxOf(world.B, parked.jobId)), false, 'the outbox is gone');

    const rows = metricsOf(world.B).filter((row) => row.event === 'forwarded');
    assert.strictEqual(rows.length, 1, 'one forward row');
    assert.strictEqual(rows[0].jobId, parked.jobId);
    assert.strictEqual(rows[0].integratorJobId, `j-remote-${parked.jobId}`);
    assert.ok(Number.isFinite(rows[0].pendingSeconds) && rows[0].pendingSeconds >= 0, `pendingSeconds=${rows[0].pendingSeconds}`);

    // From here it is an ORDINARY forwarded job: the read-back path takes over.
    const synced = runDriver(world.B, `
      const synced = await forward.syncForwardedOnce(ctxOf(P.repo), P.id, { remote: { state: 'queued' } });
      process.stdout.write(JSON.stringify({ synced }) + '\\n');
    `, { repo: world.B, id: parked.jobId });
    assert.strictEqual(synced.status, 0, synced.stderr);
    assert.deepStrictEqual(synced.value.synced, { terminal: false, remote: { state: 'queued' } });
  });

  test('two replays inside one backoff window make exactly ONE transport call', () => {
    const world = mkWorld();
    const parked = parkViaDriver(world, { mode: 'down', detailCode: 'machine_unreachable' });
    expireBackoff(world.B, parked.jobId);
    const run = runDriver(world.B, `
      const calls = [];
      const transport = transportFor('down', 'machine_unreachable', null, calls);
      const first = await forward.replayPendingForward(ctxOf(P.repo), P.id, { transport, integratorRepo: P.integratorRepo });
      const second = await forward.replayPendingForward(ctxOf(P.repo), P.id, { transport, integratorRepo: P.integratorRepo });
      process.stdout.write(JSON.stringify({ first, second, calls }) + '\\n');
    `, { repo: world.B, id: parked.jobId, integratorRepo: world.A });
    assert.strictEqual(run.status, 0, run.stderr);
    assert.strictEqual(run.value.first.pending, true);
    assert.strictEqual(run.value.first.throttled, undefined, 'the first call really sent');
    assert.deepStrictEqual(run.value.second, { pending: true, throttled: true }, 'the second call is inside the window');
    assert.deepStrictEqual(run.value.calls, ['put'], 'only the first call reached the transport');
    const job = jobOf(world.B, parked.jobId);
    assert.strictEqual(job.state, 'forwarding', 'still parked, never failed');
    assert.strictEqual(job.forwardPending.attempts, 2);
    assert.ok(Date.parse(job.forwardPending.nextAttemptAt) > Date.parse(job.forwardPending.lastAttemptAt), 'the next attempt doubled forward');
  });

  test('past the stale threshold the job is STILL forwarding, with exactly one forward_pending_stale row', () => {
    const world = mkWorld();
    const parked = parkViaDriver(world, { mode: 'down', detailCode: 'timed_out' });
    staleAge(world.B, parked.jobId);
    const first = replayViaDriver(world, parked.jobId, { mode: 'down', detailCode: 'timed_out' });
    assert.strictEqual(first.value.outcome.pending, true);
    assert.strictEqual(first.value.outcome.stale, true);
    const job = jobOf(world.B, parked.jobId);
    assert.strictEqual(job.state, 'forwarding', 'a long outage never fails the job');
    assert.strictEqual(job.forwardPending.staleNotified, true);
    const rows = metricsOf(world.B).filter((row) => row.event === 'forward_pending_stale');
    assert.strictEqual(rows.length, 1, 'exactly one stale row per job');
    assert.strictEqual(rows[0].jobId, parked.jobId);
    assert.strictEqual(rows[0].attempts, 2);
    assert.ok(rows[0].pendingSeconds >= 6 * 60 * 60, `pendingSeconds=${rows[0].pendingSeconds}`);

    // The next attempt (also past the threshold) adds NO second row: the job stays visible, not noisy.
    expireBackoff(world.B, parked.jobId);
    replayViaDriver(world, parked.jobId, { mode: 'down', detailCode: 'timed_out' });
    assert.strictEqual(metricsOf(world.B).filter((row) => row.event === 'forward_pending_stale').length, 1);
    assert.strictEqual(jobOf(world.B, parked.jobId).state, 'forwarding');
  });

  test('a replay already in flight CLAIMS the job, so a second asker (watcher, wait, sync) sends nothing', () => {
    const world = mkWorld();
    const parked = parkViaDriver(world, { mode: 'down', detailCode: 'hub_unreachable' });
    expireBackoff(world.B, parked.jobId);
    // The second replay is asked for WHILE the first one is inside its send — the window two processes
    // share when the rewake watcher and `land wait` follow the same job.
    const run = runDriver(world.B, `
      const calls = [];
      const ok = transportFor('ok', null, null, calls);
      let inner = null;
      const transport = {
        async put(localPath) {
          if (!inner) inner = await forward.replayPendingForward(ctxOf(P.repo), P.id, { transport: ok, integratorRepo: P.integratorRepo });
          return ok.put(localPath);
        },
        exec(argv) { return ok.exec(argv); },
      };
      const outer = await forward.replayPendingForward(ctxOf(P.repo), P.id, { transport, integratorRepo: P.integratorRepo });
      process.stdout.write(JSON.stringify({ outer, inner, calls }) + '\\n');
    `, { repo: world.B, id: parked.jobId, integratorRepo: world.A });
    assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.deepStrictEqual(run.value.inner, { pending: true, throttled: true }, 'the second asker found the claim');
    assert.strictEqual(run.value.outer.pending, false, 'the claimant forwarded');
    assert.deepStrictEqual(run.value.calls, ['put', 'put', 'exec'], 'exactly one send reached the transport');
    const job = jobOf(world.B, parked.jobId);
    assert.strictEqual(job.state, 'forwarded', 'never failed by the second asker');
    assert.strictEqual(job.forwarded.integratorJobId, `j-remote-${parked.jobId}`);
  });

  test('the integrator REFUSING a replayed packet finishes the job with its reason and drops the outbox', () => {
    const world = mkWorld();
    const parked = parkViaDriver(world, { mode: 'down', detailCode: 'hub_unreachable' });
    expireBackoff(world.B, parked.jobId);
    const run = runDriver(world.B, `
      const transport = {
        put(localPath) { return '/remote/' + path.basename(localPath); },
        exec() { return { status: 1, stdout: JSON.stringify({ contract: 1, ok: false, error: { code: 'base_broken', message: 'main is red' } }) + '\\n', stderr: '' }; },
      };
      const synced = await forward.syncForwardedOnce(ctxOf(P.repo), P.id, { transport, integratorRepo: P.integratorRepo });
      process.stdout.write(JSON.stringify({ synced }) + '\\n');
    `, { repo: world.B, id: parked.jobId, integratorRepo: world.A });
    assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.deepStrictEqual(run.value.synced, { terminal: true, remote: { state: 'failed', reason: 'base_broken' } });
    const job = jobOf(world.B, parked.jobId);
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(job.reason, 'base_broken');
    assert.strictEqual(fs.existsSync(outboxOf(world.B, parked.jobId)), false, 'the refused packet leaves no outbox behind');
  });

  test('the sweep replays every parked job, one permanent failure does not stop the others, and the failed job KEEPS its outbox', () => {
    const world = mkWorld();
    const one = parkViaDriver(world, { branch: 'work', mode: 'down', detailCode: 'hub_unreachable' });
    const two = parkViaDriver(world, { branch: 'work2', mode: 'down', detailCode: 'hub_unreachable' });
    expireBackoff(world.B, one.jobId);
    expireBackoff(world.B, two.jobId);
    // The parked record carries the two outbox paths; capture them BEFORE the sweep clears `forwardPending`.
    const parkedOne = jobOf(world.B, one.jobId).forwardPending;
    const run = runDriver(world.B, `
      const results = await forward.replayAllPendingForwards(ctxOf(P.repo), { transport: transportFor('ok', null, P.refuseJobId), integratorRepo: P.integratorRepo });
      process.stdout.write(JSON.stringify({ results }) + '\\n');
    `, { repo: world.B, refuseJobId: one.jobId, integratorRepo: world.A });
    assert.strictEqual(run.status, 0, run.stderr);
    assert.strictEqual(run.value.results.length, 2, run.stdout);
    const failed = jobOf(world.B, one.jobId);
    assert.strictEqual(failed.state, 'failed', 'the permanent failure finishes THAT job');
    assert.strictEqual(failed.reason, 'forward_failed');
    assert.strictEqual(failed.error.code, 'hub_grant_required');
    // Keeps the commit recoverable: the bundle is the ONLY copy of this job's commits once the
    // branch is gone, so a permanent failure KEEPS the outbox and records where it is on the job — a
    // permanent failure is never the moment to delete the last copy of the work.
    assert.strictEqual(fs.existsSync(outboxOf(world.B, one.jobId)), true, 'the kept outbox survives the permanent failure');
    assert.ok(failed.forwardOutbox && typeof failed.forwardOutbox === 'object', `the job records where its packet lives: ${JSON.stringify(failed.forwardOutbox)}`);
    assert.strictEqual(failed.forwardOutbox.bundlePath, parkedOne.bundlePath, 'the kept bundle path is the one the packet was built at');
    assert.strictEqual(failed.forwardOutbox.packetPath, parkedOne.packetPath, 'the kept packet path is the one the packet was built at');
    assert.ok(fs.existsSync(failed.forwardOutbox.bundlePath) && fs.existsSync(failed.forwardOutbox.packetPath), 'both packet files are still on disk, re-importable');
    const forwarded = jobOf(world.B, two.jobId);
    assert.strictEqual(forwarded.state, 'forwarded', 'and never stops the next one');
    assert.strictEqual(forwarded.forwarded.integratorJobId, `j-remote-${two.jobId}`);
    assert.strictEqual(forwarded.forwardPending, null);
  });

  test('a NEW mirror against an OLD integrator parks the job (`op_unknown`), never strands it', () => {
    // Rollout: the mirror is running this build and the integrator is not. The op does not
    // exist there yet, so the rollout is TRANSIENT — the packet is parked and replays until the
    // integrator's restart supplies it, and the submitter's exit code stays 0.
    const world = mkWorld();
    const parked = parkViaDriver(world, { mode: 'forward-op', detailCode: 'op_unknown' });
    assert.strictEqual(parked.thrown, null, parked.stdout);
    assert.strictEqual(parked.code, 0, 'the rollout waits: the submit is not a failure');
    const job = jobOf(world.B, parked.jobId);
    assert.strictEqual(job.state, 'forwarding');
    assert.strictEqual(job.forwardPending.lastError.code, 'forward_transport_refused');
    assert.strictEqual(job.forwardPending.lastError.detailCode, 'op_unknown');
    assert.ok(fs.existsSync(job.forwardPending.bundlePath), 'the packet is in the outbox, ready to replay');
    assert.deepStrictEqual(queueOrder(world.B), [], 'and a parked job is never runnable on the mirror');
    const rows = metricsOf(world.B).filter((row) => row.event === 'forward_pending');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].detailCode, 'op_unknown');
  });

  test('the receiver\'s OWN refusals still fail the job through the op path (not_integrator, repo_invalid)', () => {
    // The mirror classified these as PERMANENT: a box that is not the integrator, or a repo that
    // is not a landing checkout, will not become one by waiting — so the job finishes `failed` and the
    // error propagates, exactly as the `hub_grant_required` case does over put/exec.
    for (const detailCode of ['not_integrator', 'repo_invalid']) {
      const world = mkWorld();
      const failed = parkViaDriver(world, { branch: 'work', mode: 'forward-op', detailCode });
      assert.strictEqual(failed.thrown.code, 'forward_transport_refused', failed.stdout);
      const job = jobOf(world.B, failed.jobId);
      assert.strictEqual(job.state, 'failed', `${detailCode} fails the job`);
      assert.strictEqual(job.reason, 'forward_failed');
      assert.strictEqual(job.error.code, 'forward_transport_refused');
      assert.strictEqual(job.forwardPending, undefined, `${detailCode} is not parked`);
      assert.strictEqual(fs.existsSync(outboxOf(world.B, failed.jobId)), false, 'and leaves no outbox');
      assert.deepStrictEqual(metricsOf(world.B).filter((row) => row.event === 'forward_pending'), [], 'no pending row for a permanent refusal');
    }
  });

  test('(a) an outage parks the job, and the link coming back queues it on the integrator exactly once', () => {
    // `publish` is what makes `land sync` run at all (see mkWorld) — it is the verb the mirror's origin
    // follower runs every 15 min, and the one that replays under this test.
    const world = mkWorld({ publish: true });
    const dead = writeDeadShims(path.join(world.dir, 'shims-dead'));
    const tip = branchWith(world.B, 'work', 'src/work.txt', 'work\n');

    const submitted = land(world.B, ['submit', '--branch', 'work', '--json'], { shims: dead, session: 'sess-b' });
    assert.strictEqual(submitted.status, 0, `${submitted.stdout}${submitted.stderr}`);
    const payload = lastJson(submitted.stdout);
    assert.strictEqual(payload.state, 'forwarding', submitted.stdout);
    assert.ok(payload.forwardPending && payload.forwardPending.packetPath, `the payload names the parked packet: ${submitted.stdout}`);
    const id = payload.jobId;
    assert.strictEqual(jobOf(world.B, id).state, 'forwarding');
    assert.deepStrictEqual(jobsOf(world.A), [], 'nothing reached the integrator');
    assert.deepStrictEqual(queueOrder(world.B), []);

    // The backoff window elapses — the schedule is ON DISK, so this is all it takes.
    expireBackoff(world.B, id);
    // A FRESH process: `land sync` is what the mirror's origin follower runs every 15 min, and the
    // replay reads nothing but the job record and the outbox.
    const synced = land(world.B, ['sync', '--json'], { shims: world.shims, session: 'sess-b' });
    assert.strictEqual(synced.status, 0, `${synced.stdout}${synced.stderr}`);
    const syncedPayload = lastJson(synced.stdout);
    assert.ok(syncedPayload && typeof syncedPayload.verdict === 'string', `the sync verdict is unchanged: ${synced.stdout}`);
    assert.strictEqual(syncedPayload.verdict, 'in_sync', `verdict=${syncedPayload.verdict}`);

    const jobs = jobsOf(world.A);
    assert.strictEqual(jobs.length, 1, `the integrator queued exactly one job: ${JSON.stringify(jobs.map((job) => job.id))}`);
    assert.strictEqual(jobs[0].tip, tip);
    assert.deepStrictEqual(jobs[0].forwarded, { from: 'box-b', session: 'sess-b', originalJobId: id });
    const mirrorJob = jobOf(world.B, id);
    assert.strictEqual(mirrorJob.state, 'forwarded');
    assert.strictEqual(mirrorJob.forwarded.integratorJobId, jobs[0].id);
    assert.strictEqual(mirrorJob.forwardPending, null);
    assert.strictEqual(fs.existsSync(outboxOf(world.B, id)), false, 'the job\'s outbox is gone');
    const rows = metricsOf(world.B).filter((row) => row.event === 'forwarded');
    assert.strictEqual(rows.length, 1);
    assert.ok(Number.isFinite(rows[0].pendingSeconds), `the wait is recorded: ${JSON.stringify(rows[0])}`);
  });

  test('(b) a lost answer does not queue the work twice: the replay dedupes on the integrator', () => {
    const world = mkWorld({ publish: true });
    const lost = writeLostAnswerShims(path.join(world.dir, 'shims-lost'));
    const tip = branchWith(world.B, 'work', 'src/work.txt', 'work\n');

    // The import RUNS on A and A queues the job, but the answer never gets back to B.
    const submitted = land(world.B, ['submit', '--branch', 'work', '--json'], { shims: lost, session: 'sess-b' });
    assert.strictEqual(submitted.status, 0, `${submitted.stdout}${submitted.stderr}`);
    const payload = lastJson(submitted.stdout);
    assert.strictEqual(payload.state, 'forwarding', submitted.stdout);
    const id = payload.jobId;
    const firstAnswer = jobsOf(world.A);
    assert.strictEqual(firstAnswer.length, 1, 'the first attempt reached the integrator');
    assert.strictEqual(firstAnswer[0].tip, tip);
    // The accepted import wrote exactly the one ref its job owns.
    assert.deepStrictEqual(inboxRefsOf(world.A), [`refs/landing/inbox/box-b/${id}`], 'the accepted import wrote exactly its own ref');

    expireBackoff(world.B, id);
    const replayed = land(world.B, ['sync', '--json'], { shims: world.shims, session: 'sess-b' });
    assert.strictEqual(replayed.status, 0, `${replayed.stdout}${replayed.stderr}`);

    const jobs = jobsOf(world.A);
    assert.strictEqual(jobs.length, 1, `the replay created no second integrator job: ${JSON.stringify(jobs.map((job) => job.id))}`);
    assert.strictEqual(jobs[0].id, firstAnswer[0].id, 'the SAME integrator job is the answer');
    assert.strictEqual(jobs[0].forwarded.originalJobId, id);
    // And no second ref — the replay's own ref IS the one the existing job owns, so
    // the guard leaves it alone (a dedupe that resolved to a DIFFERENT job would remove it).
    assert.deepStrictEqual(inboxRefsOf(world.A), [`refs/landing/inbox/box-b/${id}`], 'the replayed packet writes no second ref');
    const mirrorJob = jobOf(world.B, id);
    assert.strictEqual(mirrorJob.state, 'forwarded');
    assert.strictEqual(mirrorJob.forwarded.integratorJobId, firstAnswer[0].id);
    // One accepted forward on A, whatever the replay answered with.
    const integratorRows = metricsOf(world.A).filter((row) => row.event === 'forwarded');
    assert.strictEqual(integratorRows.length, 1, `one accepted forward on A: ${JSON.stringify(integratorRows)}`);
  });

  test('(c) the outbox survives a restart: a FRESH process replays what the parked one left on disk', () => {
    const world = mkWorld();
    const dead = writeDeadShims(path.join(world.dir, 'shims-dead'));
    const tip = branchWith(world.B, 'work', 'src/work.txt', 'work\n');
    const submitted = land(world.B, ['submit', '--branch', 'work', '--json'], { shims: dead, session: 'sess-b' });
    assert.strictEqual(submitted.status, 0, `${submitted.stdout}${submitted.stderr}`);
    const id = lastJson(submitted.stdout).jobId;
    assert.strictEqual(jobOf(world.B, id).state, 'forwarding');
    expireBackoff(world.B, id);

    // Nothing is handed to this process but the repository: the packet paths, the proofs, the metadata
    // and the schedule all come from the job record and the outbox the first process left behind.
    const waited = land(world.B, ['wait', id, '--timeout-s', '60'], { shims: world.shims });
    assert.strictEqual(waited.status, 0, `${waited.stdout}${waited.stderr}`);
    assert.match(waited.stdout, new RegExp(`job ${id} landed on box-a \\(as [0-9A-Za-z]+\\)`), waited.stdout);
    const jobs = jobsOf(world.A);
    assert.strictEqual(jobs.length, 1, `exactly one integrator job: ${JSON.stringify(jobs.map((job) => job.id))}`);
    assert.strictEqual(jobs[0].tip, tip);
    assert.strictEqual(jobOf(world.B, id).state, 'landed');
  });
});

// The RECEIVER op `landing.forward` driven for real — the two files go into its DERIVED inbox and the op
// runs the actual `land import` on the integrator through execFile, so the job that appears on A is
// the one this box's queue would hold, carrying the ACTOR (`forwarded.byMachine`) the relay proved.
//
// The mirror's own pool transport is NOT exercised here: this case calls the op directly, the
// way the relay route does, so it proves the receiver's half alone.
describe('the landing.forward op runs the real land import', () => {
  const forwardOp = require('../lib/landing/forward-op');
  const { PUT_CHUNK_BYTES } = require('../lib/hub-bridge-put-op');
  const crypto = require('crypto');
  // The verified caller the relay route hands the op: a pool instance id, never an args field.
  const MACHINE = 'ctm-mirror-box-9000';
  // A real CTM session id shape (the op validates `--session` against ^[0-9a-f-]{8,64}$).
  const SESSION = 'deadbeef-3b2d-4a68-9f01-0c5e8b7d2a34';

  const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

  test('probe, chunk, commit and import land the job with forwarded.byMachine; a replay dedupes', async () => {
    const { A, B, base } = mkWorld();
    const configB = loadLandingConfig(B);
    const hash = require('../lib/landing/config').gatesHash(configB.gates);
    const tip = branchWith(B, 'work', 'src/work.txt', 'work\n');
    recordProofFor(B, tip, hash);
    const jobId = queue.newJobId();
    const packet = forward.buildPacket(B, configB, { jobId, base, tip, branch: 'work', session: SESSION, boxId: 'box-b' });

    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-forward-op-data-')));
    tmpDirs.push(dataDir);
    const ctx = { machineInstanceId: MACHINE };
    const run = (args) => forwardOp.runForwardOp(args, ctx, { dataDir: () => dataDir });

    // The probe is a read — it answers the role and writes nothing.
    assert.deepStrictEqual(await run({ stage: 'probe', repo: A }), { ok: true, op_version: 1, role: 'integrator', boxId: 'box-a', integrator: 'box-a' });

    const inbox = path.join(dataDir, 'landing-inbox', 'box-b', jobId);
    const send = async (file, localPath) => {
      const bytes = fs.readFileSync(localPath);
      const uploadId = sha256(Buffer.from(`${file}:${jobId}`)).slice(0, 32);
      for (let offset = 0; offset < bytes.length; offset += PUT_CHUNK_BYTES) {
        const slice = bytes.subarray(offset, offset + PUT_CHUNK_BYTES);
        const chunk = await run({ stage: 'chunk', repo: A, from: 'box-b', jobId, file, uploadId, offset, data: slice.toString('base64'), chunkSha256: sha256(slice) });
        assert.strictEqual(chunk.received, offset + slice.length);
      }
      return run({ stage: 'commit', repo: A, from: 'box-b', jobId, file, uploadId, size: bytes.length, sha256: sha256(bytes) });
    };

    // The caller names the file as an enum and gets back the derived path nothing else may write.
    assert.strictEqual((await send('bundle', packet.bundlePath)).path, path.join(inbox, 'bundle'));
    assert.strictEqual((await send('proofs', packet.packetPath)).path, path.join(inbox, 'proofs.json'));

    // One execFile, the fixed argv, no shell.
    const result = await run({ stage: 'import', repo: A, from: 'box-b', jobId, session: SESSION });
    assert.strictEqual(result.status, 0, `the op's import failed: ${result.stdout}${result.stderr}`);
    const payload = lastJson(result.stdout);
    assert.ok(payload, `no payload from the import: ${result.stdout}`);
    assert.strictEqual(payload.ok, true);
    // `from` (the committed box id) and `byMachine` (the link's verified machine) are BOTH on the
    // job, beside the submitting session.
    assert.deepStrictEqual(payload.forwarded, { from: 'box-b', session: SESSION, originalJobId: jobId, byMachine: MACHINE });

    // The job really is on A: the fetched ref, the tip, the actor, and the proofs this mirror sent.
    assert.strictEqual(runGit(A, ['rev-parse', `refs/landing/inbox/box-b/${jobId}`]).trim(), tip);
    const remote = jobOf(A, payload.jobId);
    assert.strictEqual(remote.tip, tip);
    assert.strictEqual(remote.forwarded.byMachine, MACHINE);
    assert.strictEqual(remote.forwarded.from, 'box-b');
    assert.strictEqual(proof.readProof(landingRoot(A), { tree: proof.commitProofKey(B, tip).tree, planBaseTree: proof.commitProofKey(B, tip).planBaseTree, gatesHash: hash }).forwardedFrom, 'box-b');
    // A successful import consumed the packet, so its inbox dir is gone.
    assert.strictEqual(fs.existsSync(inbox), false, 'the job inbox dir is removed after a successful import');

    // The REPLAY (a re-forward whose answer was lost): the same packet is sent again and the EXISTING
    // land import dedupe answers with the same job — nothing is queued twice.
    const jobsBefore = jobsOf(A).length;
    const forwardRowsBefore = metricsOf(A).filter((row) => row.event === 'forwarded').length;
    await send('bundle', packet.bundlePath);
    await send('proofs', packet.packetPath);
    const replay = await run({ stage: 'import', repo: A, from: 'box-b', jobId, session: SESSION });
    assert.strictEqual(replay.status, 0, `the replay's import failed: ${replay.stdout}${replay.stderr}`);
    const replayPayload = lastJson(replay.stdout);
    assert.strictEqual(replayPayload.deduped, true, `expected a deduped replay: ${replay.stdout}`);
    assert.strictEqual(replayPayload.jobId, payload.jobId, 'the SAME integrator job is the answer');
    assert.strictEqual(jobsOf(A).length, jobsBefore, 'a replay creates no second job on the integrator');
    assert.strictEqual(metricsOf(A).filter((row) => row.event === 'forwarded').length, forwardRowsBefore, 'and no second forward metric row');
  });

  test('the op refuses a mirror repo, and a traversal jobId, without writing anything', async () => {
    const { A, B } = mkWorld();
    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-forward-op-data-')));
    tmpDirs.push(dataDir);
    const run = (args) => forwardOp.runForwardOp(args, { machineInstanceId: MACHINE }, { dataDir: () => dataDir });
    // Both checkouts are TOOLS checkouts in this fiction (mkWorld symlinks the CLI into A only): the
    // role read runs `<repo>/<ctm-dir>/bin/land.js`, exactly as the import does.
    const cliRel = path.relative(B, forward.importArgv(B, 'bundle', 'proofs.json', 'box-b', null)[1]);
    fs.mkdirSync(path.dirname(path.join(B, cliRel)), { recursive: true });
    try { fs.unlinkSync(path.join(B, cliRel)); } catch (error) { /* expected: nothing there yet */ }
    fs.symlinkSync(LAND, path.join(B, cliRel));

    // With the REAL launcher: the role comes from `land integrator status --json` in the checkout.
    const verdict = await forwardOp.validateRepo(A, { roleCache: new Map() });
    assert.strictEqual(verdict.role.role, 'integrator');
    assert.strictEqual(verdict.role.boxId, 'box-a');
    await assert.rejects(run({ stage: 'probe', repo: B }), (error) => error.code === 'not_integrator');
    await assert.rejects(
      run({ stage: 'import', repo: A, from: 'box-b', jobId: '../escape' }),
      (error) => error.code === 'segment_invalid',
    );
    assert.strictEqual(fs.existsSync(path.join(dataDir, 'landing-inbox')), false, 'nothing was written outside a refusal');
    assert.deepStrictEqual(jobsOf(A), [], 'and nothing reached the integrator queue');
  });
});
