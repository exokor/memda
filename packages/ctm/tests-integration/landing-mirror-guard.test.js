'use strict';
// acceptance: the split-brain refusal, the post-publish nudge, and
// the cut-over verbs.
//
//  * the REAL reference-transaction guard (repo-root `tools/landing-ref-guard.sh`, copied
//    into a scratch repository's own `.git/hooks/` exactly as the installer would) on a MIRROR box.
//    A mirror is refused `not_integrator` for anything but a fast-forward to `origin/main`, even with
//    LAND_ALLOW_MANUAL=1 and even with the runner's lease token.
//  * two clones and a bare origin: after the integrator publishes, ONE nudge moves the
//    mirror's `main` onto origin, and the mirror's own guard lets that fast-forward through.
//  * `land integrator identify|status|handover` (the runbook is the doc itself).
//
// Every fixture is a SCRATCH repository under os.tmpdir() with the host's global/system git config
// switched off (tools/git-test-env.js); nothing here touches this repository or its worktrees.
//
// INFERENCE (recorded so a reviewer can weigh it): the mirror's own `land` entry inside the fixture is
// a stub implementing only the contract the nudge relies on (`sync --pull-only --json`). The
// nudge command, its quoting, its transport, its metric row and the guard it runs through are the
// real production code paths.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
// the "no manual record was launched" wait (a detached launch is not awaited by git).
const { waitFor } = require('../../../tools/wait-for');
const { binScript } = require('@memda/shared/repo-root');
const { detachedFixtureNodeOptions } = require('../tests/helpers/detached-fixture-env');
// the trust fixture — the loopback CTM fake the `bin/land.js` children read
// `trusted_repo_roots` from, plus the in-process reader pin for this file's own loads.
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');
const follower = require('../lib/fleet-origin-follower');
const nudge = require('../lib/landing/nudge');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');

const CTM_ROOT = path.join(__dirname, '..');
const LAND = require.resolve('../bin/land.js');
// The guard is a REPO-ROOT bin script: land.js resolves it as `../../../tools/landing-ref-guard.sh`.
const GUARD_SRC = binScript('landing-ref-guard.sh', CTM_ROOT);

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Mirror Guard Test',
  GIT_AUTHOR_EMAIL: 'landing-mirror-guard-test@example.invalid',
  GIT_COMMITTER_NAME: 'Landing Mirror Guard Test',
  GIT_COMMITTER_EMAIL: 'landing-mirror-guard-test@example.invalid',
};

const tmpDirs = [];
let prevGitConfigEnv = null;

before(() => {
  prevGitConfigEnv = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
});

after(() => {
  for (const [key, value] of Object.entries(prevGitConfigEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // drop this file's trust reader pin (the scratch roots it trusted no longer exist).
  trustedRepos._reset();
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// --- fixtures ------------------------------------------------------------------------------------

function mkTmp(prefix) {
  // CANONICAL path (see landing-ref-guard.test.js): os.tmpdir() is a symlink target on macOS.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  // every scratch root this file hands out is trusted, so the `.ctm.json` a world
  // commits (and the `land integrator …` children read) may be used.
  trustRepos(dir);
  return dir;
}

function gitEnv(extra) {
  return {
    ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...(extra || {}),
  };
}

function runGit(cwd, args, extraEnv) {
  return spawnSync('git', args, { cwd, env: sanitizedGitEnv(gitEnv(extraEnv)), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function runOk(cwd, args, extraEnv) {
  const res = runGit(cwd, args, extraEnv);
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function runLand(cwd, args, extraEnv) {
  const env = gitEnv({
    CTM_SESSION_ID: '',
    INVOCATION_ID: '',
    // The warm plan is ON in source and moves one reusable `land-warm` checkout after
    // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
    // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
    LAND_WARM: '0',
    CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
    NODE_OPTIONS: detachedFixtureNodeOptions(),
    // the loopback CTM this child reads `trusted_repo_roots` from. Spread BEFORE
    // `extraEnv`, so a case that deliberately points a child elsewhere still wins.
    ...trustEnv(),
    ...(extraEnv || {}),
  });
  delete env.CTM_SESSION_ID;
  return spawnSync(process.execPath, [LAND, ...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function tipOf(repo, rev) {
  return runOk(repo, ['rev-parse', rev]).trim();
}

// The guard as the installer writes it: the same bytes, with only the target line rewritten.
function installGuardAt(repo, target = 'refs/heads/main') {
  const content = fs.readFileSync(GUARD_SRC, 'utf8').replace(/^LANDING_TARGET_REF=.*$/m, () => `LANDING_TARGET_REF=${target}`);
  const hook = path.join(repo, '.git', 'hooks', 'reference-transaction');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, content, { mode: 0o755 });
  return hook;
}

// lib/landing/lease.js writes the runner lease to `<common>/landing/runner/lease/owner.json`.
function writeLease(repo, token) {
  writeFile(path.join(repo, '.git', 'landing', 'runner', 'lease', 'owner.json'), `${JSON.stringify({
    contract: 1, pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), token, jobId: null, host: 'test',
  })}\n`);
}

// A repository with `main`, an `origin` bare repo, and a `side` branch that origin does NOT hold.
function mkWorld({ boxId = null, integratorId = null, publish = false } = {}) {
  const dir = mkTmp('mirror-guard-');
  const bare = path.join(dir, 'origin.git');
  fs.mkdirSync(bare);
  runOk(bare, ['init', '-q', '--bare', '-b', 'main', '.']);

  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  const landing = { target: 'main' };
  if (integratorId) landing.integrator = integratorId;
  if (publish) landing.publish = { remote: 'origin', branch: 'main' };
  writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing }, null, 2)}\n`);
  writeFile(path.join(repo, 'f.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  runOk(repo, ['remote', 'add', 'origin', bare]);
  runOk(repo, ['push', '-q', '-u', 'origin', 'main']);
  runOk(repo, ['fetch', '-q', 'origin']);
  // A branch origin has never seen: the split brain the guard exists to refuse.
  runOk(repo, ['checkout', '-qb', 'side']);
  writeFile(path.join(repo, 's.txt'), 'side\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'side']);
  runOk(repo, ['checkout', '-q', 'main']);
  if (boxId) runOk(repo, ['config', '--local', 'landing.boxId', boxId]);
  return { dir, bare, repo, main: tipOf(repo, 'main'), side: tipOf(repo, 'side') };
}

// - the reference-transaction guard on a mirror -------------------------------------------

describe('split-brain refusal on a mirror', () => {
  test('LAND_ALLOW_MANUAL=1 cannot fast-forward a mirror onto a branch origin does not hold', () => {
    const { repo, main, side } = mkWorld({ boxId: 'box-mirror', integratorId: 'box-integrator' });
    installGuardAt(repo);

    const res = runGit(repo, ['merge', '--ff-only', 'side'], { LAND_ALLOW_MANUAL: '1' });
    assert.notStrictEqual(res.status, 0, 'the mirror must refuse the move');
    assert.match(res.stderr, /not_integrator/, res.stderr);
    assert.strictEqual(tipOf(repo, 'main'), main, 'the refused move left main alone');
  });

  test('the runner lease token does not move a mirror either', () => {
    const { repo, main, side } = mkWorld({ boxId: 'box-mirror', integratorId: 'box-integrator' });
    installGuardAt(repo);
    writeLease(repo, 'tok-mirror');

    const res = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_TOKEN: 'tok-mirror' });
    assert.notStrictEqual(res.status, 0, 'a mirror has no second writer');
    assert.match(res.stderr, /not_integrator/, res.stderr);
    assert.strictEqual(tipOf(repo, 'main'), main);
  });

  test('an UNSET box id is a mirror too (the safe default)', () => {
    const { repo, main, side } = mkWorld({ integratorId: 'box-integrator' });
    installGuardAt(repo);
    const res = runGit(repo, ['merge', '--ff-only', 'side'], { LAND_ALLOW_MANUAL: '1' });
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /not_integrator/);
    assert.strictEqual(tipOf(repo, 'main'), main);
  });

  test('a fast-forward to origin/main is allowed on a mirror', () => {
    const { repo, bare } = mkWorld({ boxId: 'box-mirror', integratorId: 'box-integrator' });
    installGuardAt(repo);

    // Stand in for the integrator's publish: origin/main gains one commit.
    runOk(repo, ['checkout', '-q', '-b', 'advance', 'main']);
    writeFile(path.join(repo, 'a.txt'), 'advance\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'advance']);
    runOk(repo, ['push', '-q', 'origin', 'advance:main']);
    runOk(repo, ['checkout', '-q', 'main']);
    runOk(repo, ['fetch', '-q', 'origin']);
    const originTip = tipOf(bare, 'refs/heads/main');

    const res = runGit(repo, ['merge', '--ff-only', 'origin/main']);
    assert.strictEqual(res.status, 0, `the mirror's own pull must be allowed: ${res.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), originTip);
  });

  test('the integrator box keeps the pre-Track-B manual path', () => {
    const { repo, side } = mkWorld({ boxId: 'box-integrator', integratorId: 'box-integrator' });
    installGuardAt(repo);
    // on the integrator the manual path is (b), so it needs its reason like any other.
    const res = runGit(repo, ['merge', '--ff-only', 'side'], { LAND_ALLOW_MANUAL: '1', LAND_MANUAL_REASON: 'flush (integrator path)' });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(tipOf(repo, 'main'), side);
  });

  test('a repository with no landing.integrator is not a mirror (pre-Track-B)', () => {
    const { repo, side } = mkWorld({ boxId: 'box-mirror' });
    installGuardAt(repo);
    const res = runGit(repo, ['merge', '--ff-only', 'side'], { LAND_ALLOW_MANUAL: '1', LAND_MANUAL_REASON: 'flush (no integrator configured)' });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(tipOf(repo, 'main'), side);
  });

  // (mirror half): the mirror's own pull is the ONE writer a mirror has, and it is
  // not a manual move — no manual receipt, no metrics row, no failed-move row. The move runs under
  // the follower's OWN environment (the documented `land sync --pull-only`), i.e. with no
  // LAND_ALLOW_MANUAL, which is exactly why the guard's committed phase cannot mistake it for a
  // manual move. The record module is caged behind a canary path: if the guard ever launched it
  // here, the canary file would appear.
  test('the mirror\'s own pull writes no manual receipt', async () => {
    const { dir, repo, bare } = mkWorld({ boxId: 'box-mirror', integratorId: 'box-integrator' });
    installGuardAt(repo);
    runOk(repo, ['checkout', '-q', '-b', 'advance', 'main']);
    writeFile(path.join(repo, 'a.txt'), 'advance\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'advance']);
    runOk(repo, ['push', '-q', 'origin', 'advance:main']);
    runOk(repo, ['checkout', '-q', 'main']);
    runOk(repo, ['fetch', '-q', 'origin']);
    const originTip = tipOf(bare, 'refs/heads/main');

    // The canary: the guard's own launch seams, pointed at a module that records having run.
    const canary = path.join(dir, 'record-canary.js');
    writeFile(canary, `require('node:fs').writeFileSync(${JSON.stringify(path.join(dir, 'record-ran.txt'))}, 'ran\\n');\n`);
    const res = runGit(repo, ['merge', '--ff-only', 'origin/main'], {
      LAND_MANUAL_NODE: process.execPath, LAND_MANUAL_RECORD_MODULE: canary, NODE_OPTIONS: '',
    });
    assert.strictEqual(res.status, 0, `the mirror's own pull must be allowed: ${res.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), originTip);

    // A detached launch is not awaited by git, so "it never ran" is only provable by waiting it out.
    await assert.rejects(
      waitFor(() => fs.existsSync(path.join(dir, 'record-ran.txt')), { timeoutMs: 1200, intervalMs: 50, label: 'the mirror launched no record' }), /* timing-keep: detached launch has no causal barrier, only the deadline */
    );
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'landing', 'owner-merges')), 'no receipts directory was created');
  });

  test('a ref other than the target is never fenced, mirror or not', () => {
    const { repo, side } = mkWorld({ boxId: 'box-mirror', integratorId: 'box-integrator' });
    installGuardAt(repo);
    const res = runGit(repo, ['update-ref', 'refs/heads/feature', side]);
    assert.strictEqual(res.status, 0, res.stderr);
  });
});

// - the pull rule on a box that is NOT a mirror ------------------------------
//
// `land sync --pull-only` moves the target with NO runner lease, so rule (a) cannot vouch for
// it. Rule (c) is what does: LAND_PULL_FF=1 AND a fast-forward AND the new tip is reachable from
// `refs/remotes/<publish remote>/<target>`. It grants NOTHING else — the same moves are still
// refused without the flag, and the flag is not a second LAND_ALLOW_MANUAL.

describe('the pull rule', () => {
  // A non-mirror world whose origin HOLDS a commit the local main does not: `advance` is pushed to
  // origin/main and fetched, so main is one fast-forward behind. Returns the tips the cases need.
  function mkPullWorld() {
    const world = mkWorld({});
    runOk(world.repo, ['checkout', '-q', '-b', 'advance', 'main']);
    writeFile(path.join(world.repo, 'advance.txt'), 'advance\n');
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'advance']);
    runOk(world.repo, ['push', '-q', 'origin', 'advance:main']);
    runOk(world.repo, ['checkout', '-q', 'main']);
    runOk(world.repo, ['fetch', '-q', 'origin']);
    installGuardAt(world.repo);
    return { ...world, origin: tipOf(world.bare, 'refs/heads/main'), ahead: tipOf(world.repo, 'advance') };
  }

  test('LAND_PULL_FF=1 fast-forwards main onto a commit origin holds', () => {
    const { repo, main, origin } = mkPullWorld();
    assert.notStrictEqual(main, origin, 'precondition: main is behind origin');

    const res = runGit(repo, ['update-ref', 'refs/heads/main', origin, main], { LAND_PULL_FF: '1' });
    assert.strictEqual(res.status, 0, `the pull's own fast-forward must be allowed: ${res.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), origin);
  });

  test('the flag grants nothing without origin reachability, and nothing to a rewind', () => {
    const world = mkPullWorld();
    const { repo, main, side } = world;
    // A pure fast-forward — but to a commit origin has never seen.
    const res = runGit(repo, ['merge', '--ff-only', 'side'], { LAND_PULL_FF: '1' });
    assert.notStrictEqual(res.status, 0, 'the pull rule must not move main onto an unpublished branch');
    assert.match(res.stderr, /refused: main is queue-owned; run land submit/, res.stderr);
    assert.strictEqual(tipOf(repo, 'main'), main);

    // ... and with origin reachable, a REWIND is still refused: the new tip descends from origin, but
    // the old one is not its ancestor. The bare form also exercises the all-zero old-oid resolution.
    const moved = runGit(repo, ['update-ref', 'refs/heads/main', world.origin, main], { LAND_PULL_FF: '1' });
    assert.strictEqual(moved.status, 0, `the ff itself is allowed: ${moved.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), world.origin);

    const rewind = runGit(repo, ['update-ref', 'refs/heads/main', main], { LAND_PULL_FF: '1' });
    assert.notStrictEqual(rewind.status, 0, 'a rewind must stay refused');
    assert.match(rewind.stderr, /refused: main is queue-owned; run land submit/, rewind.stderr);
    assert.strictEqual(tipOf(repo, 'main'), world.origin);
  });

  test('without LAND_PULL_FF the same fast-forward is refused (no new bypass)', () => {
    const { repo, main, origin } = mkPullWorld();
    const res = runGit(repo, ['update-ref', 'refs/heads/main', origin, main]);
    assert.notStrictEqual(res.status, 0, 'the pull rule is the only thing that allows this move');
    assert.match(res.stderr, /refused: main is queue-owned; run land submit/, res.stderr);
    assert.strictEqual(tipOf(repo, 'main'), main);
  });

  test('a mirror is still judged by the mirror rule, flag or not', () => {
    const world = mkWorld({ boxId: 'box-mirror', integratorId: 'box-integrator' });
    installGuardAt(world.repo);
    // `side` is off-origin: the mirror rule refuses it, and LAND_PULL_FF must not re-open it.
    const res = runGit(world.repo, ['merge', '--ff-only', 'side'], { LAND_PULL_FF: '1' });
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /not_integrator/, res.stderr);
    assert.strictEqual(tipOf(world.repo, 'main'), world.main);
  });

  test('a pull whose origin ref is missing grants nothing', () => {
    const world = mkWorld({});
    runOk(world.repo, ['checkout', '-q', '-b', 'advance', 'main']);
    writeFile(path.join(world.repo, 'advance.txt'), 'advance\n');
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'advance']);
    runOk(world.repo, ['push', '-q', 'origin', 'advance:main']);
    runOk(world.repo, ['checkout', '-q', 'main']);
    // Origin really does hold the tip, but this clone's tracking ref is gone: with nothing to check
    // reachability against, the rule cannot prove the move and refuses.
    runOk(world.repo, ['update-ref', '-d', 'refs/remotes/origin/main']);
    installGuardAt(world.repo);
    const res = runGit(world.repo, ['update-ref', 'refs/heads/main', tipOf(world.repo, 'advance'), world.main], { LAND_PULL_FF: '1' });
    assert.notStrictEqual(res.status, 0, 'no tracking ref means no proof origin holds the tip');
    assert.strictEqual(tipOf(world.repo, 'main'), world.main);
  });
});

// - one nudge converges the mirror -------------------------------------------------------

// The fixture ssh transport: drop the options and the destination, run the remote command locally.
// Production's `defaultExec` wraps the same command string in a real `ssh -o BatchMode=yes`.
function writeSshShim(dir) {
  writeFile(path.join(dir, 'ssh'), [
    '#!/bin/sh',
    '# fixture ssh: the command the nudge built, run locally',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    -o) shift 2 ;;',
    '    -*) shift ;;',
    '    *) break ;;',
    '  esac',
    'done',
    'shift',
    'exec /bin/sh -c "$1"',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(dir, 'ssh'), 0o755);
  return dir;
}

// The fixture mirror's `land`, at the path the nudge command names. Only contract is
// implemented: fetch origin and fast-forward `main` onto `refs/remotes/origin/main`.
const STUB_LAND = [
  "#!/usr/bin/env node",
  "'use strict';",
  "const { execFileSync } = require('node:child_process');",
  "const path = require('node:path');",
  "const repo = path.resolve(__dirname, '..', '..');",
  "execFileSync('git', ['-C', repo, 'fetch', '--prune', 'origin'], { stdio: 'ignore' });",
  "execFileSync('git', ['-C', repo, 'merge', '--ff-only', 'refs/remotes/origin/main'], { stdio: ['ignore', 'pipe', 'pipe'] });",
  "process.stdout.write(`${JSON.stringify({ verdict: 'pulled' })}\\n`);",
  '',
].join('\n');

function shimExec({ shimDir }) {
  const nodeDir = path.dirname(process.execPath);
  return async function transport({ command, timeoutMs }) {
    const res = spawnSync('/bin/sh', ['-c', command], {
      env: { ...process.env, PATH: `${shimDir}:${nodeDir}:${process.env.PATH || ''}` },
      encoding: 'utf8',
      timeout: timeoutMs,
    });
    return { ok: res.status === 0, code: Number.isInteger(res.status) ? res.status : null, stderr: String(res.stderr || '').trim() };
  };
}

// The integrator's clone, the mirror's clone, and the bare origin they share. The mirror's guard is
// installed, so its convergence exercises and together.
function mkMirrorPair() {
  const dir = mkTmp('mirror-pair-');
  const bare = path.join(dir, 'origin.git');
  fs.mkdirSync(bare);
  runOk(bare, ['init', '-q', '--bare', '-b', 'main', '.']);

  const integratorRepo = path.join(dir, 'integrator');
  fs.mkdirSync(integratorRepo);
  runOk(integratorRepo, ['init', '-q', '-b', 'main', '.']);
  writeFile(path.join(integratorRepo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', integrator: 'box-integrator', publish: { remote: 'origin', branch: 'main' } } }, null, 2)}\n`);
  writeFile(path.join(integratorRepo, 'f.txt'), 'base\n');
  runOk(integratorRepo, ['add', '-A']);
  runOk(integratorRepo, ['commit', '-qm', 'base']);
  runOk(integratorRepo, ['remote', 'add', 'origin', bare]);
  runOk(integratorRepo, ['push', '-q', '-u', 'origin', 'main']);
  runOk(integratorRepo, ['config', '--local', 'landing.boxId', 'box-integrator']);

  const mirrorRepo = path.join(dir, 'mirror');
  runOk(dir, ['clone', '-q', bare, mirrorRepo]);
  runOk(mirrorRepo, ['config', '--local', 'landing.boxId', 'box-mirror']);
  installGuardAt(mirrorRepo);

  // The integrator publishes: one more commit on origin/main, which the mirror does not have yet.
  writeFile(path.join(integratorRepo, 'published.txt'), 'published\n');
  runOk(integratorRepo, ['add', '-A']);
  runOk(integratorRepo, ['commit', '-qm', 'integrate: published']);
  runOk(integratorRepo, ['push', '-q', 'origin', 'main']);
  return { dir, bare, integratorRepo, mirrorRepo, originTip: tipOf(bare, 'refs/heads/main') };
}

describe('the nudge converges the mirror', () => {
  test('one nudge moves the mirror main onto origin, through its own guard', async () => {
    const world = mkMirrorPair();
    const shimDir = writeSshShim(path.join(world.dir, 'shim'));
    // The mirror's own `land` entry, at the path the nudge command resolves against the MIRROR.
    writeFile(follower.landScriptPath(world.mirrorRepo), STUB_LAND); // exactly where the production nudge command looks
    runOk(world.integratorRepo, ['config', '--local', '--add', 'landing.mirrors', `box-mirror:${world.mirrorRepo}`]);

    const before = tipOf(world.mirrorRepo, 'main');
    assert.notStrictEqual(before, world.originTip, 'the fixture must start with the mirror BEHIND origin');

    const root = state.landingDir(world.integratorRepo);
    const config = { target: 'main', integrator: 'box-integrator', publish: { remote: 'origin', branch: 'main' } };
    const result = await nudge.nudgeMirrors({ cwd: world.integratorRepo, root, config, run: shimExec({ shimDir }), log: () => {} });

    assert.strictEqual(result.skipped, null);
    assert.deepStrictEqual(result.results, [{ mirror: `box-mirror:${world.mirrorRepo}`, ok: true, code: 0 }]);
    assert.strictEqual(tipOf(world.mirrorRepo, 'main'), world.originTip, "one nudge moved the mirror's main onto origin");
    const rows = readEventRows(root);
    assert.deepStrictEqual(rows.map((row) => [row.event, row.mirror, row.ok]), [['nudge', `box-mirror:${world.mirrorRepo}`, true]]);
  });

  test('an unreachable mirror is one failed row and never stops the reachable one', async () => {
    const world = mkMirrorPair();
    const shimDir = writeSshShim(path.join(world.dir, 'shim'));
    writeFile(follower.landScriptPath(world.mirrorRepo), STUB_LAND); // exactly where the production nudge command looks
    const missing = path.join(world.dir, 'gone');
    runOk(world.integratorRepo, ['config', '--local', '--add', 'landing.mirrors', `box-gone:${missing}`]);
    runOk(world.integratorRepo, ['config', '--local', '--add', 'landing.mirrors', `box-mirror:${world.mirrorRepo}`]);

    const root = state.landingDir(world.integratorRepo);
    const config = { target: 'main', integrator: 'box-integrator', publish: { remote: 'origin', branch: 'main' } };
    const result = await nudge.nudgeMirrors({ cwd: world.integratorRepo, root, config, run: shimExec({ shimDir }), log: () => {} });

    assert.deepStrictEqual(result.results.map((row) => row.ok), [false, true]);
    assert.strictEqual(tipOf(world.mirrorRepo, 'main'), world.originTip, 'the reachable mirror still converged');
  });
});

// - the cut-over verbs and the runbook -----------------------------------------------------

describe('land integrator', () => {
  test('identify writes LOCAL git config, and status reports the role, the box and the counts', () => {
    const { repo } = mkWorld({ publish: true });
    const identified = runLand(repo, ['integrator', 'identify', '--box-id', 'box-a']);
    assert.strictEqual(identified.status, 0, identified.stderr);
    assert.strictEqual(runOk(repo, ['config', '--local', '--get', 'landing.boxId']).trim(), 'box-a');
    // ... and it is LOCAL config: nothing was staged or committed by the verb.
    assert.strictEqual(runOk(repo, ['status', '--porcelain']).trim(), '', 'identify must not touch the working tree');

    const status = runLand(repo, ['integrator', 'status']);
    assert.strictEqual(status.status, 0, status.stderr);
    assert.match(status.stdout, /integrator: integrator/, status.stdout);
    assert.match(status.stdout, /boxId: box-a/, status.stdout);
    assert.match(status.stdout, /main: 0 ahead \/ 0 behind origin\/main/, status.stdout);
  });

  test('handover --check passes when main == origin and the queue is empty', () => {
    const { repo } = mkWorld({ boxId: 'box-a', publish: true });
    const res = runLand(repo, ['integrator', 'handover', '--check']);
    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  });

  test('handover --check refuses, non-zero, naming the box and the counts', () => {
    const { repo } = mkWorld({ boxId: 'box-a', publish: true });
    writeFile(path.join(repo, 'local.txt'), 'unpublished\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'local only']);

    const res = runLand(repo, ['integrator', 'handover', '--check']);
    assert.strictEqual(res.status, 1, `expected a refusal: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /box-a/, res.stdout);
    assert.match(res.stdout, /1 ahead \/ 0 behind/, res.stdout);
    assert.match(res.stdout, /refused/);
  });

  test('--outgoing also refuses while the queue is not empty', () => {
    const { repo } = mkWorld({ boxId: 'box-a', publish: true });
    queue.writeQueue(state.landingDir(repo), ['01examplejobid000']);

    const ready = runLand(repo, ['integrator', 'handover', '--check']);
    assert.strictEqual(ready.status, 0, 'without --outgoing an empty-in-sync box is ready');

    const res = runLand(repo, ['integrator', 'handover', '--check', '--outgoing']);
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /box-a/, res.stdout);
    assert.match(res.stdout, /1 job\(s\) still queued/, res.stdout);
  });
});

function readEventRows(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

// - /the two guards that keep "nobody integrates" from being reachable -------------

// the failure this section exists for is a config commit that reaches a box whose own
// `landing.boxId` was never set. That box is a mirror, so the flip "succeeds" and NOBODY integrates —
// and the read verb that a human runs to confirm the cut-over reported the opposite ("this box is a
// mirror" was printed even with no integrator configured at all, where `role()` says integrator).

describe('`land integrator status` / `handover` say what is TRUE', () => {
  test('with NO integrator configured the box is an integrator, and status does not call it a mirror', () => {
    const { repo } = mkWorld({ boxId: 'box-a' });
    const res = runLand(repo, ['integrator', 'status']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /integrator: integrator/, res.stdout);
    assert.match(res.stdout, /none configured — every box integrates/, res.stdout);
    assert.doesNotMatch(res.stdout, /MIRROR/, res.stdout);
  });

  test('with an integrator configured and NO box id, status says MIRROR and prints the exact repair command', () => {
    const { repo } = mkWorld({ integratorId: 'box-integrator' });
    const res = runLand(repo, ['integrator', 'status']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /boxId: \(unset — this box is a MIRROR of box-integrator\)/, res.stdout);
    // the repair is the MIRROR-side verb, never `land integrator identify --box-id <integrator>`
    // (which would write the INTEGRATOR's id here and make a second integrator). With no local
    // `landing.integratorRepo` the path is the verb's own placeholder, spelled in cli-spec.js.
    assert.match(res.stdout, /`land mirror init --integrator-repo <integrator-repo>`/, res.stdout);
    assert.doesNotMatch(res.stdout, /land integrator identify --box-id box-integrator/, res.stdout);
    // ... and identifying the box makes the same verb say so.
    runOk(repo, ['config', '--local', 'landing.boxId', 'box-integrator']);
    const after = runLand(repo, ['integrator', 'status']);
    assert.match(after.stdout, /boxId: box-integrator/, after.stdout);
    assert.doesNotMatch(after.stdout, /MIRROR/, after.stdout);
  });

  test('handover --check refuses a box that is not the integrator (nobody would integrate)', () => {
    const { repo } = mkWorld({ integratorId: 'box-integrator' }); // no `landing.boxId` => a mirror
    const res = runLand(repo, ['integrator', 'handover', '--check', '--json']);
    assert.strictEqual(res.status, 1, `expected a refusal: ${res.stdout}${res.stderr}`);
    const payload = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error, 'not_integrator');
    assert.strictEqual(payload.role, 'mirror');
  });

  test('handover --check refuses the same box in plain text, naming the box meant to integrate', () => {
    const { repo } = mkWorld({ integratorId: 'box-integrator' });
    const res = runLand(repo, ['integrator', 'handover', '--check']);
    assert.strictEqual(res.status, 1, `${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /is NOT the integrator/, res.stdout);
    assert.match(res.stdout, /land integrator identify --box-id box-integrator/, res.stdout);
  });

  // The outgoing half of the hand-over is EXEMPT: `--outgoing` is the box that is about to STOP being
  // the integrator judging itself, so "this box is not the integrator" cannot be the fact it is
  // checking. Its own two facts (main == origin, empty queue) still decide — here both hold, so the
  // same mirror world that is refused above passes with `--outgoing`.
  test('--outgoing keeps its existing semantics — no not_integrator refusal', () => {
    const { repo } = mkWorld({ integratorId: 'box-integrator', publish: true });
    const res = runLand(repo, ['integrator', 'handover', '--check', '--outgoing', '--json']);
    assert.strictEqual(res.status, 0, `--outgoing is exempt from the role fact: ${res.stdout}${res.stderr}`);
    const payload = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.notStrictEqual(payload.error, 'not_integrator');
  });
});

// a mirror's `land sync` must converge, never publish. Without the guard the local-only commit
// below is pushed to origin from a box that is not the integrator — exactly the split brain
// exists to prevent — and a runner is started whose own first act is to refuse.

describe('a mirror is pull-only', () => {
  // A mirror world: an integrator is configured, this clone has no `landing.boxId`, and the publish
  // policy is committed, so `land sync` has everything it needs to push.
  function mirrorWorld() {
    const world = mkWorld({ integratorId: 'box-integrator', publish: true });
    writeFile(path.join(world.repo, 'local.txt'), 'local only\n');
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'local only']);
    return { ...world, localTip: tipOf(world.repo, 'main'), originTip: tipOf(world.bare, 'refs/heads/main') };
  }

  test('`land sync` on a mirror runs pull-only, pushes nothing and starts no runner', () => {
    const world = mirrorWorld();
    assert.notStrictEqual(world.localTip, world.originTip, 'precondition: main is ahead of origin');

    const res = runLand(world.repo, ['sync', '--json']);
    assert.strictEqual(res.status, 1, `the pull-only answer is "ahead", not a publish: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /this box is a mirror, so it ran pull-only/, res.stderr);
    const payload = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.strictEqual(payload.verdict, 'ahead', `verdict=${payload.verdict}`);
    assert.strictEqual(tipOf(world.bare, 'refs/heads/main'), world.originTip, 'origin was NOT moved by a mirror');
    assert.strictEqual(tipOf(world.repo, 'main'), world.localTip, 'the local commit is untouched');
    assert.ok(!fs.existsSync(path.join(world.repo, '.git', 'landing', 'logs')), 'no runner was started');
  });

  test('`land resolve` on a mirror refuses not_integrator before it enqueues anything', () => {
    const world = mirrorWorld();
    const res = runLand(world.repo, ['resolve', '01examplejobid000', '--worktree', world.repo, '--json']);
    assert.strictEqual(res.status, 1, `expected a refusal: ${res.stdout}${res.stderr}`);
    const payload = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error.code, 'not_integrator');
    assert.ok(!fs.existsSync(path.join(world.repo, '.git', 'landing', 'jobs')), 'nothing was enqueued');
  });
});
