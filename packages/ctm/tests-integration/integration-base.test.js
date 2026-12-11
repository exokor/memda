'use strict';

// The integration-base primitive and
// the two producers that stand on it, driven against REAL throwaway git repositories.
//
// WHY INTEGRATION. Every fact under test is a git fact — "which of local <T> and its upstream contains
// the other", "how many commits are not on that base" — so the fixtures are actual repos (a bare
// `origin` plus a clone, all under os.tmpdir(); H-7: never in-tree) and the runner under test is the
// production shape: `git(cwd, argv) -> Promise<stdout>` that REJECTS on a non-zero exit with
// `error.code` = the exit status, which is how `merge-base --is-ancestor` (1 = not an ancestor) and
// `rev-parse --verify --quiet` (1 = no such ref) become readable answers.
//
// The contract this file pins: the base is the fresher ref (never a stale local
// `main`), a `mode:'both'` count never claims patch-equivalence, and a comparison that could not run
// reports null — never 0.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { resolveIntegrationBase, countAgainstBase } = require('../lib/integration-base');
const createWorktreeGitObservation = require('../lib/worktree-git-observation');
const { parseStatusPorcelainV2 } = require('../lib/git-status-v2')(() => Promise.resolve(''));
const { workspaceTrackingCompatibility } = require('../lib/session-workspace-projection');
const { worktreeUnlandedWork, laneUnlandedWork, unlandedWorkMessage } = require('../lib/program/lane-unlanded');

// --- isolated git environment (H-7: no in-tree writes; no network; no host git config) ------------
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-integration-base-home-'));
const created = [isolatedHome];
after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

// GIT_CONFIG_NOSYSTEM + HOME pointed at a scratch dir: the fixture never reads (or writes) the host's
// global git config, and `maintenance.auto=false`/`gc.auto=0` stop a detached repack racing cleanup.
// The spread is written at each spawn on purpose (tools/tier-placement-lint.js#git-spawn-lint requires
// `sanitizedGitEnv` to appear INSIDE the spawn call's own argument list).
const isolatedXdg = path.join(isolatedHome, '.config');

/** Synchronous git for fixture setup. */
function sh(dir, args) {
  return execFileSync('git', args, { cwd: dir, env: { ...sanitizedGitEnv(), HOME: isolatedHome, XDG_CONFIG_HOME: isolatedXdg }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

/**
 * The PRODUCTION runner contract: `git(cwd, argv) -> Promise<stdout>`, REJECTING on a non-zero
 * exit with `error.code` = the exit status. Built on the raw callback form on purpose — the hermetic
 * test harness swaps `child_process.execFile` for a guard that drops `util.promisify.custom`, so
 * `promisify(execFile)` would resolve the bare stdout here while production (lib/process-launch.js,
 * which preserves the symbol) resolves `{stdout, stderr}`. The callback is the one shape both agree on.
 */
function git(cwd, argv) {
  return new Promise((resolve, reject) => {
    execFile('git', argv, { cwd, env: { ...sanitizedGitEnv(), HOME: isolatedHome, XDG_CONFIG_HOME: isolatedXdg }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) { reject(error); return; }
      resolve(String(stdout));
    });
  });
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function configure(dir) {
  sh(dir, ['config', 'user.email', 'ctm-test@example.com']);
  sh(dir, ['config', 'user.name', 'ctm-test']);
}

function commit(dir, file, text, message) {
  fs.writeFileSync(path.join(dir, file), text);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '-m', message]);
  return sh(dir, ['rev-parse', 'HEAD']).trim();
}

/** A repo with local `main` only — no remote at all. */
function localRepo(prefix = 'ctm-ib-local-', branch = 'main') {
  const dir = tempDir(prefix);
  sh(dir, ['init', '-q', '-b', branch]);
  configure(dir);
  commit(dir, 'a.txt', 'a\n', 'init');
  return dir;
}

/**
 * A bare `origin`, a `seed` clone that publishes to it, and a `clone` under test. `advance(n)` lands
 * n commits on origin/main through the seed (the forwarding box's shape: nothing fast-forwards the
 * clone's local main).
 */
function world(prefix) {
  const dir = tempDir(`ctm-ib-${prefix}-`);
  const origin = path.join(dir, 'origin.git');
  sh(dir, ['init', '-q', '--bare', origin]);
  const seed = path.join(dir, 'seed');
  fs.mkdirSync(seed);
  sh(seed, ['init', '-q', '-b', 'main']);
  configure(seed);
  commit(seed, 'a.txt', 'a\n', 'init');
  sh(seed, ['remote', 'add', 'origin', origin]);
  sh(seed, ['push', '-q', 'origin', 'main']);
  sh(origin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  sh(seed, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const clone = path.join(dir, 'clone');
  sh(dir, ['clone', '-q', origin, clone]);
  configure(clone);
  return {
    dir, origin, seed, clone,
    advance(n, tag = 'adv') {
      for (let index = 0; index < n; index += 1) commit(seed, `${tag}${index}.txt`, `${index}\n`, `${tag}${index}`);
      sh(seed, ['push', '-q', 'origin', 'main']);
    },
    fetch(where = clone) { sh(where, ['fetch', '-q', 'origin']); },
  };
}

function oid(dir, ref) { return sh(dir, ['rev-parse', ref]).trim(); }

// --- the observation, over the production runner --------------------------------------------------
function observer(overrides = {}) {
  return createWorktreeGitObservation({
    git, gitStrict: git, parseStatusPorcelainV2,
    resolveMainBranch: async () => 'main', statKey: async () => 'constant-key',
    ...overrides,
  }).observeWorktree;
}

// ============================ resolveIntegrationBase / countAgainstBase =====================

test('no remote -> mode local, label main, 3 patch-unique commits', async () => {
  const dir = localRepo();
  sh(dir, ['checkout', '-q', '-b', 'lane']);
  commit(dir, 'f0.txt', '0\n', 'c0');
  commit(dir, 'f1.txt', '1\n', 'c1');
  commit(dir, 'f2.txt', '2\n', 'c2');

  const base = await resolveIntegrationBase({ cwd: dir, git, target: 'main' });
  assert.equal(base.state, 'known');
  assert.equal(base.mode, 'local');
  assert.equal(base.label, 'main');
  assert.equal(base.bases.length, 1);
  assert.equal(base.bases[0].ref, 'refs/heads/main');

  const counts = await countAgainstBase({ cwd: dir, git, headOid: oid(dir, 'lane'), base });
  assert.equal(counts.state, 'known');
  assert.equal(counts.patchUniqueCommits, 3);
  assert.equal(counts.patchEquivalence, true);
});

test('neither local nor upstream target exists -> unavailable, no chip', async () => {
  const dir = localRepo('ctm-ib-trunk-', 'trunk');
  const base = await resolveIntegrationBase({ cwd: dir, git, target: null });
  assert.equal(base.state, 'unavailable');
  assert.equal(base.reason, 'no_target_ref');  // `main`/`master` are both absent here
  assert.deepEqual(base.bases, []);
  assert.equal(base.label, '');
});

test('stale local main, upstream ahead -> mode upstream, base origin/main', async () => {
  const w = world('stale');
  w.advance(4);
  w.fetch();

  const base = await resolveIntegrationBase({ cwd: w.clone, git, target: 'main' });
  assert.equal(base.state, 'known');
  assert.equal(base.mode, 'upstream');
  assert.equal(base.label, 'origin/main');
  assert.equal(base.bases[0].ref, 'refs/remotes/origin/main');
});

test('local main ahead of origin/main -> mode local', async () => {
  const w = world('local-ahead');
  commit(w.clone, 'landed.txt', 'landed\n', 'landed on local main unpushed');

  const base = await resolveIntegrationBase({ cwd: w.clone, git, target: 'main' });
  assert.equal(base.mode, 'local');
  assert.equal(base.label, 'main');
});

test('local main = origin/main + 1 (integrator box); a lane merged into it counts 0', async () => {
  const w = world('integrator');
  commit(w.clone, 'landed.txt', 'landed\n', 'landed-unpublished on local main');

  const base = await resolveIntegrationBase({ cwd: w.clone, git, target: 'main' });
  assert.equal(base.mode, 'local');

  sh(w.clone, ['checkout', '-q', '-b', 'lane', 'main']);
  const counts = await countAgainstBase({ cwd: w.clone, git, headOid: oid(w.clone, 'lane'), base });
  assert.equal(counts.patchUniqueCommits, 0);
});

test('diverged bases -> mode both, `--not` count, patchEquivalence false', async () => {
  const w = world('diverged');
  commit(w.clone, 'local.txt', 'local\n', 'local only');
  w.advance(1, 'remote');
  w.fetch();

  const base = await resolveIntegrationBase({ cwd: w.clone, git, target: 'main' });
  assert.equal(base.mode, 'both');
  assert.equal(base.label, 'main or origin/main');   // the tooltip's own string
  assert.equal(base.bases.length, 2);

  const counts = await countAgainstBase({ cwd: w.clone, git, headOid: oid(w.clone, 'main'), base });
  assert.equal(counts.state, 'known');
  assert.equal(counts.patchEquivalence, false);       // Never presented as patch-deduped
  assert.equal(counts.patchUniqueCommits, 0);         // HEAD === local main, excluded by --not
  assert.equal(counts.rawAhead, null);
  assert.equal(counts.rawBehind, null);

  // A branch with 2 own commits on top of the diverged local main still counts its own 2.
  sh(w.clone, ['checkout', '-q', '-b', 'lane', 'main']);
  commit(w.clone, 'l1.txt', '1\n', 'l1');
  commit(w.clone, 'l2.txt', '2\n', 'l2');
  const own = await countAgainstBase({ cwd: w.clone, git, headOid: oid(w.clone, 'lane'), base });
  assert.equal(own.patchUniqueCommits, 2);
});

test('the upstream is read from branch.<T>.remote/merge (a non-origin remote is honoured)', async () => {
  const w = world('upstream');
  const other = path.join(w.dir, 'other.git');
  sh(w.dir, ['init', '-q', '--bare', other]);
  sh(w.clone, ['remote', 'add', 'upstream', other]);
  sh(w.clone, ['push', '-q', 'upstream', 'main']);
  sh(w.clone, ['fetch', '-q', 'upstream']);
  sh(w.clone, ['config', 'branch.main.remote', 'upstream']);
  sh(w.clone, ['config', 'branch.main.merge', 'refs/heads/main']);

  const base = await resolveIntegrationBase({ cwd: w.clone, git, target: 'main' });
  assert.equal(base.state, 'known');
  assert.equal(base.label, 'upstream/main');
  assert.equal(base.bases[0].ref, 'refs/remotes/upstream/main');
});

test('uncountable: a target name that exists nowhere is unavailable, never a count', async () => {
  const dir = localRepo('ctm-ib-noref-');
  const base = await resolveIntegrationBase({ cwd: dir, git, target: 'no-such-branch' });
  assert.equal(base.state, 'unavailable');
  const counts = await countAgainstBase({ cwd: dir, git, headOid: oid(dir, 'main'), base });
  assert.equal(counts.state, 'unavailable');
  assert.equal(counts.patchUniqueCommits, null);     // Unknown is absent, not 0
});

// ============================ The session-row observation ==================================

test('a checkout at origin/main with local main behind counts 0', async () => {
  const w = world('frozen');
  w.advance(4);
  w.fetch();
  sh(w.clone, ['checkout', '-q', '--detach', 'origin/main']);

  const observation = await observer()(w.clone);
  assert.equal(observation.integration.state, 'known');
  assert.equal(observation.integration.patchUniqueCommits, 0);        // The patch-uniqueness bug is gone
  assert.equal(observation.integration.baseRef, 'origin/main');
  assert.equal(observation.integration.baseMode, 'upstream');
  assert.deepEqual(observation.integration.baseOids, [oid(w.clone, 'origin/main')]);
  assert.equal(observation.integration.patchEquivalence, true);
  assert.equal(observation.integration.repoRoot, fs.realpathSync(w.clone));
});

test('two own commits in the observed repo count 2 against origin/main', async () => {
  const w = world('em');
  w.advance(4);
  w.fetch();
  sh(w.clone, ['checkout', '-q', '-b', 'work', 'origin/main']);
  commit(w.clone, 'o1.txt', '1\n', 'o1');
  commit(w.clone, 'o2.txt', '2\n', 'o2');

  const observation = await observer()(w.clone);
  assert.equal(observation.integration.patchUniqueCommits, 2);
  assert.equal(observation.integration.baseRef, 'origin/main');
});

test('lane = origin/main + 2 with stale local main counts 2', async () => {
  const w = world('lane');
  w.advance(4);
  w.fetch();
  sh(w.clone, ['checkout', '-q', '-b', 'lane', 'origin/main']);
  commit(w.clone, 'l1.txt', '1\n', 'l1');
  commit(w.clone, 'l2.txt', '2\n', 'l2');

  const observation = await observer()(w.clone);
  assert.equal(observation.integration.state, 'known');
  assert.equal(observation.integration.patchUniqueCommits, 2);
  assert.equal(observation.integration.baseRef, 'origin/main');
  assert.equal(observation.integration.baseTarget, 'main');
  // The merge-tree probe runs against the RESOLVED base (here the upstream
  // `origin/main`, baseMode 'upstream'), never the stale local `main` — so two net-new commits are a
  // real change and the desktop title must not fall into the "merging changes nothing" clause.
  assert.equal(observation.integration.baseMode, 'upstream');
  assert.equal(observation.integration.mergeEffect, 'changes');
  const status = workspaceTrackingCompatibility({
    git: {
      vcs: true, freshness: 'fresh', checkoutProvenance: 'current-snapshot', checkout: observation.checkout,
      tracked: { state: 'known', dirtyPaths: 0 }, integration: observation.integration,
    },
    selection: { path: w.clone, evidence: 'tool-file-path', observedAt: 1 },
  }).status;
  assert.equal(status.netContentDiffers, true, 'a net change is not the "merging changes nothing" noop');
  assert.equal(status.unmergedCommits, 2);
});

test('the projection status carries baseRef, repoRoot and headOid', async () => {
  const w = world('projection');
  w.advance(4);
  w.fetch();
  sh(w.clone, ['checkout', '-q', '--detach', 'origin/main']);

  const observation = await observer()(w.clone);
  const compatibility = workspaceTrackingCompatibility({
    git: {
      vcs: true, freshness: 'fresh', checkoutProvenance: 'current-snapshot', checkout: observation.checkout,
      tracked: { state: 'known', dirtyPaths: 0 }, integration: observation.integration,
    },
    selection: { path: w.clone, evidence: 'tool-file-path', observedAt: 1 },
  });
  assert.equal(compatibility.status.baseRef, 'origin/main');
  assert.equal(compatibility.status.repoRoot, fs.realpathSync(w.clone));
  assert.equal(compatibility.status.headOid, observation.checkout.oid);
  assert.equal(compatibility.status.comparisonState, 'known');
});

test('an explicit requestedBaseRef keeps today\'s single-ref behaviour', async () => {
  const w = world('explicit');
  w.advance(4);
  w.fetch();

  const observation = await observer()(w.clone, 'main');
  assert.equal(observation.integration.baseRef, 'main');   // the caller's own spelling, not a label
  assert.equal(observation.integration.baseMode, null);
  assert.equal(observation.integration.baseTarget, null);
  // local main is 4 behind origin/main -> counting HEAD (= local main) against main is 0
  assert.equal(observation.integration.patchUniqueCommits, 0);
});

test('the integration memo is keyed on the base ref@oid, so a second observation reuses it', async () => {
  const w = world('memo');
  w.advance(4);
  w.fetch();
  sh(w.clone, ['checkout', '-q', '--detach', 'origin/main']);

  const calls = [];
  const countingGit = async (cwd, argv) => { calls.push(argv.join(' ')); return git(cwd, argv); };
  const observe = observer({ git: countingGit, gitStrict: countingGit });

  const first = await observe(w.clone);
  const cold = calls.length;
  const second = await observe(w.clone);
  assert.ok(cold > 0, 'the cold observation spawns git');
  assert.ok(calls.length - cold < cold, 'the unchanged triple is a memo hit, not a full re-read');
  assert.deepEqual(second.integration, first.integration);
});

test('a diverged base keeps patchEquivalence false and computes no merge effect', async () => {
  const w = world('obs-diverged');
  commit(w.clone, 'local.txt', 'local\n', 'local only');
  w.advance(1, 'remote');
  w.fetch();

  const observation = await observer()(w.clone);
  assert.equal(observation.integration.state, 'known');
  assert.equal(observation.integration.baseMode, 'both');
  assert.equal(observation.integration.baseRef, 'main or origin/main');
  assert.equal(observation.integration.patchEquivalence, false);
  assert.equal(observation.integration.baseOids.length, 2);
  assert.equal(observation.integration.mergeEffect, 'unknown');
});

// ============================ The unlanded-work reading ====================================

/** A repo with a landing policy so the production landing view resolves a target. */
function landingWorld(prefix) {
  const w = world(prefix);
  fs.writeFileSync(path.join(w.clone, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main' } })}\n`);
  return w;
}

test('a branch created at origin/main with stale local main is ahead 0 (no notice)', async () => {
  const w = landingWorld('wp2-base');
  w.advance(4);
  w.fetch();
  sh(w.clone, ['checkout', '-q', '-b', 'lane', 'origin/main']);

  // No injected git: the production runner + production landing view, end to end.
  const reading = await worktreeUnlandedWork({ cwd: w.clone });
  assert.equal(reading.checked, true);
  assert.equal(reading.ahead, 0);
  assert.equal(reading.target, 'origin/main');   // the notice names the counted base, not the raw target
  assert.equal(reading.carriedBy, null);
});

test('one own commit is ahead 1 and the notice names origin/main', async () => {
  const w = landingWorld('wp2-own');
  w.advance(4);
  w.fetch();
  sh(w.clone, ['checkout', '-q', '-b', 'lane', 'origin/main']);
  commit(w.clone, 'own.txt', 'own\n', 'own commit');

  const reading = await worktreeUnlandedWork({ cwd: w.clone });
  assert.equal(reading.checked, true);
  assert.equal(reading.ahead, 1);
  assert.equal(reading.target, 'origin/main');
  assert.match(unlandedWorkMessage({ slug: 'lane-x' }, reading), /not on origin\/main/);
});

test('the lane-door caller (laneUnlandedWork) counts too', async () => {
  const w = landingWorld('wp2-lane');
  w.advance(4);
  w.fetch();
  sh(w.clone, ['checkout', '-q', '-b', 'lane', 'origin/main']);

  const lane = { repoRoot: w.clone, placement: { workspace: { kind: 'git', path: w.clone, branch: 'lane' } } };
  const atBase = await laneUnlandedWork(lane);
  assert.equal(atBase.checked, true);
  assert.equal(atBase.ahead, 0);
  assert.equal(atBase.target, 'origin/main');

  commit(w.clone, 'own.txt', 'own\n', 'own commit');
  const one = await laneUnlandedWork(lane);
  assert.equal(one.ahead, 1);
  assert.equal(one.target, 'origin/main');
});
