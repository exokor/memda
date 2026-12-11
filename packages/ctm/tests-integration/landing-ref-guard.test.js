'use strict';
// acceptance: the reference-transaction target fence.
//
// Everything here runs on SCRATCH repositories under os.tmpdir(), with their own identity and with
// the host's global/system git config switched off (tools/git-test-env.js); every test-side `git`
// child passes that sanitized env inline, so an ambient GIT_DIR can never redirect a fixture ref
// update into a real repository. The guard is installed into a scratch repo's own `.git/hooks/`,
// never into this repository's or the shared main checkout's `.git`.
//
// No case asserts wall-clock time (test-timing lint): "the fast path costs nothing" is
// asserted as a BEHAVIOUR (the update succeeds with the lease record absent and unreadable), and
// the 200-update timing measurement lives in the report, not here.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { waitFor } = require('../../../tools/wait-for');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { CTM_ENV_GUARD_PATH } = require('../../../tools/lib-test-env');
const { detachedFixtureNodeOptions, stripEnvGuardPreload } = require('../tests/helpers/detached-fixture-env');
// the trust fixture — the loopback CTM fake the `bin/land.js` children read
// `trusted_repo_roots` from, plus the in-process reader pin for this file's own `loadTargetLandingConfig`.
const { trustEnv, trustRepos } = require('../tests/helpers/landing-world');
const trustedRepos = require('../lib/trusted-repos');
// the certified
// engine pin, driven through the real `land` CLI in the last describe block below.
const runtimePin = require('../lib/landing/runtime-pin');
const pinGate = require('../lib/landing/gate');
const publicationStore = require('../lib/landing/publication-store');
const landingState = require('../lib/landing/state');
const { loadTargetLandingConfig, gatesHash } = require('../lib/landing/config');
// the receipts/ledger the manual-move record writes live under `<git-common-dir>/landing`.
const { commonDir } = require('../lib/landing/git');

const CTM_ROOT = path.join(__dirname, '..');
const LAND = path.join(CTM_ROOT, 'bin', 'land.js');
// The guard is a REPO-ROOT bin script (not packages/ctm/bin): land.js resolves it as
// `path.resolve(__dirname, '../../../tools/landing-ref-guard.sh')`, and so does this test.
const GUARD_SRC = path.join(CTM_ROOT, '..', '..', 'tools', 'landing-ref-guard.sh');
const GUARD_MARKER = '# landing-ref-guard (managed)';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Ref Guard Test',
  GIT_AUTHOR_EMAIL: 'landing-ref-guard-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Ref Guard Test',
  GIT_COMMITTER_EMAIL: 'landing-ref-guard-test@example.com',
};

const tmpDirs = [];

// The v2 hook installer's own probe — lib/landing/eventual-hooks-install.js resolves the hooks
// directory and then runs `git config --get core.hooksPath` through lib/landing/git.js#runGitRaw,
// whose child env is `process.env` minus the GIT_* list. The INSTALLER runs IN-PROCESS here
// (guardInstall.installGuard / eventual-enrollment#enroll), so on a host whose SYSTEM git config
// sets core.hooksPath (this Mac: `git config --system --get core.hooksPath` →
// a managed /Library/<org>/git/hook_chains dir) the probe would find it and every install into
// `<repo>/.git/hooks` would refuse `eventual_hooks_path_redirected` — the product check is right,
// the fixture was simply not isolated from host config. Point the PROCESS at no system/global
// config for the life of this file (the fixture's own child git and hook processes already do this
// through gitEnv), and restore whatever the runner had afterwards. Identity still comes from the
// repo-local config the fixtures write through the existing IDENTITY env.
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
});

function mkTmp(prefix) {
  // CANONICAL path, not the raw mkdtemp result: on macOS `os.tmpdir()` is `/var/folders/…`, and
  // `/var` is a symlink to `/private/var`. Production resolves a repo's path through git
  // (`rev-parse --git-common-dir`) or a real chdir, both of which answer with the canonical
  // `/private/var/…`; a fixture that kept the unresolved spelling would build its expected paths from
  // `/var/…` while the installer baked `/private/var/…`, so byte-for-byte comparisons
  // (`content.includes(path.join(pinned.dir, DRIVER_REL))`) would differ on nothing but the symlink.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  // every scratch root this file hands out is trusted, so a world built under it may
  // run the gate its committed `.ctm.json` names (read in process by `pinEngine` below, and by the
  // `land` children this file spawns).
  trustRepos(dir);
  return dir;
}

after(() => {
  // A fixture git (gc/pack-refs/fsmonitor) can still be writing under the dir as it is removed:
  // ENOTEMPTY is that race, so retry the removal.
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // drop this file's trust reader pin (the scratch roots it trusted no longer exist).
  trustedRepos._reset();
});

// Fixture git: no leaked GIT_*, no system config, no user global config.
//
// MEMDA_CORE_DIR names ANOTHER checkout's tool directory (packages/shared/repo-root.js#_resolveCoreDir).
// A scratch world here has no bin/ or tools/ of its own, so leaving it in makes `binScript()` resolve
// the core checkout's tools/test-runner-adapter.js for a base-replay worktree; train.js then reads the
// replay as `canonical` and reports every file `unproven` (job reason `base_unproven`) instead of the
// fixture's own reds. Dropped at the scratch-world boundary only; `extra` can still set it back.
function gitEnv(extra) {
  const base = sanitizedGitEnv({ ...process.env, ...IDENTITY });
  delete base.MEMDA_CORE_DIR;
  return {
    ...base,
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

// The `land` CLI as a child process (submit starts its own detached runner, so the watchdog is
// pushed far past the life of this file — the same seam landing-queue.test.js uses).
function runLand(cwd, args, extraEnv) {
  const env = gitEnv({
    CTM_SESSION_ID: '',
    // Runner lifetime: a runner is handed to a transient
    // `systemd-run --user --scope` unit whenever INVOCATION_ID is set, which a gate run inside
    // ctm.service exports to every descendant. A scratch world must never ask the HOST's user manager
    // for a unit; cleared BEFORE `extraEnv` so a case can set it back deliberately.
    INVOCATION_ID: '',
    // The warm plan is ON in source and moves one reusable `land-warm` checkout after
    // every landing; these worlds assert the queue's own worktrees, so it is off here (the warm
    // path is covered by tests/landing-warm.test.js). A case that wants it passes LAND_WARM: '1'.
    LAND_WARM: '0',
    CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
    // ... and the guard's START-UP check is the half that interval cannot reach: submit's detached
    // runner is re-parented the moment submit exits, so its recorded spawner (CTM_TEST_SPAWNER_PID)
    // is gone when it loads and lib-test-parent-watchdog#orphanedAtStart exits 75 before the runner
    // claims the lease — the job then sits `queued` forever. Shared fixture helper, so this file and
    // the landing-queue fixtures cannot drift; the network guard and exit tripwire stay.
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

// --- fixtures ------------------------------------------------------------------------------------

function repoGitDir(repo) {
  return path.join(repo, '.git');
}

function hookPath(repo) {
  return path.join(repoGitDir(repo), 'hooks', 'reference-transaction');
}

function chainedPath(repo) {
  return path.join(repoGitDir(repo), 'hooks', 'reference-transaction.chained');
}

// lib/landing/lease.js writes the runner lease to `<common>/landing/runner/lease/owner.json`
// (RUNNER_DIRNAME / LEASE_DIRNAME / OWNER_FILENAME); the guard reads exactly that path.
function leaseFilePath(repo) {
  return path.join(repoGitDir(repo), 'landing', 'runner', 'lease', 'owner.json');
}

function writeLease(repo, token) {
  const file = leaseFilePath(repo);
  writeFile(file, `${JSON.stringify({ contract: 1, pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), token, jobId: null, host: 'test' })}\n`);
  return file;
}

// the in-flight train's own claim, as `lib/landing/train-claim.js` writes it (pretty
// JSON, the atomic writer's shape — the guard reads it with `sed`, so the exact bytes matter).
function trainClaimFilePath(repo) {
  return path.join(repoGitDir(repo), 'landing', 'train-claim.json');
}

function writeTrainClaim(repo, { token, pid = process.pid, trainId = 'train-claim-test', jobIds = [] }) {
  const file = trainClaimFilePath(repo);
  writeFile(file, `${JSON.stringify({ contract: 1, pid, token, trainId, jobIds, base: null, since: new Date().toISOString() }, null, 2)}\n`);
  return file;
}

// A pid in a high, unwatched range that is NOT alive — the dead-holder probe (`kill -0` answers ESRCH).
function deadPid() {
  for (let pid = 40000; pid < 44000; pid += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error && error.code === 'ESRCH') return pid;
    }
  }
  throw new Error('no dead pid found in 40000..44000');
}

// A repository with `main` (the target), a descendant branch `side` (the fast-forward target) and
// nothing else. Every commit is made BEFORE a guard is installed: `git commit` on main moves
// refs/heads/main, which the guard would (correctly) refuse.
function mkRepo(prefix) {
  const dir = mkTmp(prefix);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  writeFile(path.join(repo, 'f.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  runOk(repo, ['checkout', '-qb', 'side']);
  writeFile(path.join(repo, 's.txt'), 'side\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'side']);
  runOk(repo, ['checkout', '-q', 'main']);
  return { dir, repo, base: tipOf(repo, 'main'), side: tipOf(repo, 'side') };
}

function installGuard(repo) {
  const res = runLand(repo, ['guard', 'install']);
  assert.strictEqual(res.status, 0, `land guard install failed: ${res.stderr}`);
  return res;
}

// - runLand's env: the detached runner keeps its other preloads ---------------------------------
//
// Regression pin for the fixture defect: `land
// submit` starts its runner DETACHED and exits at once, so the runner's recorded spawner
// (CTM_TEST_SPAWNER_PID, the submit process) is already gone when tests/env-guard.js loads and
// tools/lib-test-parent-watchdog.js#orphanedAtStart exits 75 BEFORE the runner claims the lease -- no
// CTM_TEST_PARENT_WATCHDOG_MS value can prevent that, so the job would stay `queued` and the wait
// never settle. The fix is fixture-only and narrow: drop the env-guard preload token, keep every other
// token (the network guard and the exit tripwire are different preloads and stay). These cases pin
// the filtering itself; the real `land submit` in 'runner path' below is the behavioural proof.
describe('runLand fixture', () => {
  const NETWORK_GUARD = '--require=/repo/shared/network/external-network-guard.js';
  const EXIT_TRIPWIRE = '--require=/repo/bin/test-exit-tripwire.js';

  test('drops only the env-guard preload and keeps every other token, in order', () => {
    const raw = [NETWORK_GUARD, EXIT_TRIPWIRE, `--require=${CTM_ENV_GUARD_PATH}`, '--max-old-space-size=4096'].join(' ');
    assert.strictEqual(
      stripEnvGuardPreload(raw),
      [NETWORK_GUARD, EXIT_TRIPWIRE, '--max-old-space-size=4096'].join(' '),
    );
  });

  test('handles the space-separated form without leaving a dangling flag', () => {
    const raw = `${NETWORK_GUARD} --require ${CTM_ENV_GUARD_PATH} --conditions=lts`;
    const out = stripEnvGuardPreload(raw);
    assert.strictEqual(out, `${NETWORK_GUARD} --conditions=lts`);
    assert.ok(!/(?:^|\s)(?:--require|-r)(?:\s|$)/.test(out), `a bare flag was left behind: ${out}`);
  });

  test('handles -r, is idempotent, and survives an empty NODE_OPTIONS', () => {
    const raw = `-r ${CTM_ENV_GUARD_PATH} ${EXIT_TRIPWIRE}`;
    const once = stripEnvGuardPreload(raw);
    assert.strictEqual(once, EXIT_TRIPWIRE);
    assert.strictEqual(stripEnvGuardPreload(once), EXIT_TRIPWIRE, 'a second pass changes nothing');
    assert.strictEqual(stripEnvGuardPreload(''), '');
    assert.strictEqual(stripEnvGuardPreload(undefined), '');
  });

  test('drops the same file spelled repo-relative, and never a different preload', () => {
    const relative = 'packages/ctm/tests/env-guard.js';
    assert.strictEqual(stripEnvGuardPreload(`--require=${relative}`), '');
    assert.strictEqual(stripEnvGuardPreload(`${NETWORK_GUARD} --require=${relative}`), NETWORK_GUARD);
    // A different env-guard is not this preload: both sibling preloads survive their own name shape.
    assert.strictEqual(stripEnvGuardPreload('--require=/other/tests/env-guard.js'), '--require=/other/tests/env-guard.js');
    assert.strictEqual(stripEnvGuardPreload(NETWORK_GUARD), NETWORK_GUARD);
  });

  test("the land children's own env carries no env-guard preload and no bare flag", () => {
    const stripped = detachedFixtureNodeOptions();
    assert.ok(
      !stripped.split(/\s+/).includes(`--require=${CTM_ENV_GUARD_PATH}`),
      `the env-guard preload survived: ${stripped}`,
    );
    for (const token of stripped.split(/\s+/).filter(Boolean)) {
      assert.ok(token !== '--require' && token !== '-r', `dangling flag in ${JSON.stringify(stripped)}`);
    }
  });

  // The runner that composed NODE_OPTIONS may live in ANOTHER checkout of this repo: the export
  // renames packages/ctm/ to packages/ctm/, so neither this module's own composed path
  // nor its repo-relative tail can name the preload the runner appended. The runner publishes that
  // exact path (CTM_TEST_ENV_GUARD_PATH), and these two cases pin the resolution order.
  test('strips the preload the runner published, from another layout, and keeps every other token', () => {
    // Neutral synthetic trees, no repository layout literal: only the published path identifies the
    // preload to drop.
    const fixture = mkTmp('detached-guard-');
    const builtLayout = path.join(fixture, 'built-layout', 'guard', 'env-guard.js');
    const unrelated = path.join(fixture, 'unrelated-layout', 'watchdog', 'env-guard.js');
    const env = {
      NODE_OPTIONS: [`--require=${builtLayout}`, NETWORK_GUARD, `-r ${unrelated}`, EXIT_TRIPWIRE].join(' '),
      CTM_TEST_ENV_GUARD_PATH: builtLayout,
    };

    const stripped = detachedFixtureNodeOptions(env);
    assert.strictEqual(stripped, [NETWORK_GUARD, `-r ${unrelated}`, EXIT_TRIPWIRE].join(' '));
    // The drop took the flag WITH its own path: the kept `-r` still owns the path that follows it.
    const tokens = stripped.split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] === '--require' || tokens[i] === '-r') {
        assert.ok(tokens[i + 1] && !tokens[i + 1].startsWith('-'), `dangling ${tokens[i]} in ${stripped}`);
      }
    }
  });

  test('precedence: explicit argument, then published metadata, then this module\'s own path', () => {
    const fixture = mkTmp('detached-guard-');
    const builtLayout = path.join(fixture, 'built-layout', 'guard', 'env-guard.js');
    const unrelated = path.join(fixture, 'unrelated-layout', 'watchdog', 'env-guard.js');
    const env = { NODE_OPTIONS: `--require=${builtLayout} -r ${unrelated}`, CTM_TEST_ENV_GUARD_PATH: builtLayout };

    // The explicit second argument wins over the published metadata.
    assert.strictEqual(detachedFixtureNodeOptions(env, unrelated), `--require=${builtLayout}`);

    // Empty (or blank) metadata falls back to this module's own composed path, which is a different
    // file from the published one -- so nothing here is removed.
    const own = { NODE_OPTIONS: `--require=${CTM_ENV_GUARD_PATH} ${EXIT_TRIPWIRE}` };
    assert.strictEqual(detachedFixtureNodeOptions(own), EXIT_TRIPWIRE);
    assert.strictEqual(detachedFixtureNodeOptions({ ...own, CTM_TEST_ENV_GUARD_PATH: '   ' }), EXIT_TRIPWIRE);
  });
});

// - the fence ----------------------------------------------------------------------------

describe('target fence', () => {
  test('a plain update of the target ref is refused with the exact message and leaves it alone', () => {
    const { repo, base, side } = mkRepo('guard-refuse-');
    installGuard(repo);

    const res = runGit(repo, ['update-ref', 'refs/heads/main', side]);
    assert.notStrictEqual(res.status, 0, 'the update must not succeed');
    assert.match(res.stderr, /refused: main is queue-owned; run land submit/);
    assert.strictEqual(tipOf(repo, 'main'), base, 'the refused update must not have moved the ref');
  });

  // the
  // move the fence exists to refuse is a HAND `git merge --ff-only` on the
  // target. `git merge` updates the ref inside a reference transaction, so the same hook decides it;
  // the fixture's own `.ctm.json` (`landing.guard: true`) is what put the hook there.
  test('a hand `git merge --ff-only` on the target is refused once .ctm.json asks for the fence', () => {
    const { repo, base, side } = mkRepo('guard-ff-refuse-');
    writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', guard: true } }, null, 2)}\n`);
    installGuard(repo);

    const merged = runGit(repo, ['merge', '--ff-only', 'side']);
    assert.notStrictEqual(merged.status, 0, 'the hand fast-forward must not succeed');
    assert.match(merged.stderr, /refused: main is queue-owned; run land submit/);
    assert.strictEqual(tipOf(repo, 'main'), base, 'the refused merge must not have moved the target');
    assert.strictEqual(runOk(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main', 'HEAD is undisturbed');

    // The human's documented escape hatch still works, and only for a pure fast-forward. Since
    //  it also needs a REASON: the same move without one is refused — this case is the
    // reason-present half of that pair.
    const manual = runGit(repo, ['merge', '--ff-only', 'side'], { LAND_ALLOW_MANUAL: '1', LAND_MANUAL_REASON: 'flush: gate first, record after' });
    assert.strictEqual(manual.status, 0, `LAND_ALLOW_MANUAL=1 must allow the ff: ${manual.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), side);
  });

  test('the runner lease token is accepted; a wrong or absent token is refused', () => {
    const { repo, base, side } = mkRepo('guard-token-');
    installGuard(repo);
    writeLease(repo, 'tok-6a-token');

    const wrong = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_TOKEN: 'not-the-token' });
    assert.notStrictEqual(wrong.status, 0, 'a wrong token must not move the target');
    assert.match(wrong.stderr, /refused: main is queue-owned; run land submit/);
    assert.strictEqual(tipOf(repo, 'main'), base);

    const right = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_TOKEN: 'tok-6a-token' });
    assert.strictEqual(right.status, 0, `the runner token must be accepted: ${right.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), side);
  });

  test('LAND_ALLOW_MANUAL=1 fast-forwards (with \'s reason), and refuses a rewind or a delete', () => {
    const { repo, base, side } = mkRepo('guard-manual-');
    installGuard(repo);

    // the reason is part of the opt-in now (is the same call without it).
    const ff = runGit(repo, ['merge', '--ff-only', 'side'], { LAND_ALLOW_MANUAL: '1', LAND_MANUAL_REASON: 'flush' });
    assert.strictEqual(ff.status, 0, `a manual fast-forward must be allowed: ${ff.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), side);

    // Explicit old value (the form landTrain's casUpdateRef uses) ...
    const explicit = runGit(repo, ['update-ref', 'refs/heads/main', base, side], { LAND_ALLOW_MANUAL: '1' });
    assert.notStrictEqual(explicit.status, 0, 'a manual rewind must be refused');
    // ... and the bare form, where git hands the hook an all-zero old oid for an existing ref.
    const bare = runGit(repo, ['update-ref', 'refs/heads/main', base], { LAND_ALLOW_MANUAL: '1' });
    assert.notStrictEqual(bare.status, 0, 'a bare manual rewind must be refused too');
    assert.match(bare.stderr, /refused: main is queue-owned; run land submit/);

    const del = runGit(repo, ['update-ref', '-d', 'refs/heads/main'], { LAND_ALLOW_MANUAL: '1' });
    assert.notStrictEqual(del.status, 0, 'a manual delete must be refused');
    assert.strictEqual(tipOf(repo, 'main'), side, 'nothing manual moved the target');
  });

  test('a creation of the target ref is allowed manually', () => {
    // `resolveMainBranch` falls back to `main` when neither main nor master exists, so a repository
    // on `trunk` is guarded for refs/heads/main while that ref is still absent.
    const dir = mkTmp('guard-create-');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    runOk(repo, ['init', '-q', '-b', 'trunk', '.']);
    runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    writeFile(path.join(repo, 'f.txt'), 'base\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'base']);
    const sha = tipOf(repo, 'trunk');
    installGuard(repo);

    const unallowed = runGit(repo, ['update-ref', 'refs/heads/main', sha]);
    assert.notStrictEqual(unallowed.status, 0, 'creating the target ref still needs the opt-in');

    // a creation is a (b) move too, so it needs the reason like any other.
    const created = runGit(repo, ['update-ref', 'refs/heads/main', sha], { LAND_ALLOW_MANUAL: '1', LAND_MANUAL_REASON: 'flush: creating main' });
    assert.strictEqual(created.status, 0, `creating the target ref manually must be allowed: ${created.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), sha);
  });
});

// - the train claim, rule (a′) ------------------------------------------------------------

// At a runner handoff the OLD runner has already released the lease to its
// successor while its train is still gating,
// so the train's one CAS carries a token rule (a) no longer matches. The train's cross-process claim —
// `landing/train-claim.json` — is what vouches for it, and only while the gating pid is ALIVE: a stale
// claim grants nothing, exactly like a stale lease, and its absence leaves rule (a) as the only door.
describe('train claim rule (a′)', () => {
  test('a live claim token is accepted where the lease token is not', () => {
    const { repo, base, side } = mkRepo('guard-claim-live-');
    installGuard(repo);
    // No lease at all: rule (a) cannot be what lets the train through.
    writeTrainClaim(repo, { token: 'tok-train-live', trainId: 'train-1', jobIds: ['job-a'] });

    const wrong = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_TOKEN: 'not-the-claim-token' });
    assert.notStrictEqual(wrong.status, 0, 'a token that matches neither the lease nor the claim is refused');
    assert.match(wrong.stderr, /refused: main is queue-owned; run land submit/);
    assert.strictEqual(tipOf(repo, 'main'), base, 'and nothing moved');

    const claim = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_TOKEN: 'tok-train-live' });
    assert.strictEqual(claim.status, 0, `the live train claim must be accepted: ${claim.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), side);
  });

  test('a claim naming a DEAD pid is refused, and the same token is refused with no claim at all', () => {
    const { repo, base, side } = mkRepo('guard-claim-dead-');
    installGuard(repo);
    writeTrainClaim(repo, { token: 'tok-train-dead', pid: deadPid(), trainId: 'train-dead', jobIds: ['job-a'] });

    const dead = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_TOKEN: 'tok-train-dead' });
    assert.notStrictEqual(dead.status, 0, 'a stale claim grants nothing');
    assert.match(dead.stderr, /refused: main is queue-owned; run land submit/);
    assert.strictEqual(tipOf(repo, 'main'), base);

    // ... and the missing-claim half: the same token with no claim file at all is still refused.
    fs.rmSync(trainClaimFilePath(repo));
    const missing = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_TOKEN: 'tok-train-dead' });
    assert.notStrictEqual(missing.status, 0, 'with no claim the only door is the lease token');
    assert.strictEqual(tipOf(repo, 'main'), base);
  });

  test('the claim is a TOKEN door only: no LAND_TOKEN, or an unreadable claim, grants nothing', () => {
    const { repo, base, side } = mkRepo('guard-claim-shape-');
    installGuard(repo);
    const claim = writeTrainClaim(repo, { token: 'tok-train-shape', trainId: 'train-shape', jobIds: ['job-a'] });

    // (i) a live claim with no token presented: rule (a′) is never consulted.
    const noToken = runGit(repo, ['update-ref', 'refs/heads/main', side]);
    assert.notStrictEqual(noToken.status, 0, 'a claim alone moves nothing');
    assert.strictEqual(tipOf(repo, 'main'), base);

    // (ii) an unreadable/garbled claim (a runner caught mid-write): `sed` extracts no token, so the
    // claim is simply not a match — never a crash, and never an allow.
    fs.writeFileSync(claim, '{ not json');
    const garbled = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_TOKEN: 'tok-train-shape' });
    assert.notStrictEqual(garbled.status, 0, 'a claim that cannot be read is not a holder');
    assert.match(garbled.stderr, /refused: main is queue-owned; run land submit/);
    assert.strictEqual(tipOf(repo, 'main'), base, 'nothing moved');
  });
});

// - the manual-move record --
//
// is decided in `prepared` and in `committed`, so these cases drive the REAL hook through
// scratch git: the hand path used is `LAND_ALLOW_MANUAL=1` plus either a bare
// `git update-ref refs/heads/main <oid>` or a plain `git merge --ff-only`.
//
// Two seams make that observable without a real gate or a real `om-` attestation:
//   * `LAND_MANUAL_NODE` + `LAND_MANUAL_RECORD_MODULE` point the DETACHED launch at a wrapper in the
//     fixture, which requires the SHIPPED module and calls its own `main()` with `startCheck`
//     injected — production argv parsing and production recording, no durable job;
//   * the wrapper writes `record-call.json` SYNCHRONOUSLY as its first statement, so "was it
//     launched at all?" is answerable (a case that expects no launch waits it out with `waitFor`,
//     1.2 s — the detached child is not awaited by git, so absence is only provable by waiting).
// `NODE_OPTIONS: ''` keeps this file's own preloads (the env-guard watchdog re-parents a detached
// child, the exit tripwire) out of the launched record: the subject of these cases is the guard.
const MANUAL_MOVE_MODULE = path.join(CTM_ROOT, 'lib', 'landing', 'manual-move.js');
const RECORD_CALL = 'record-call.json';
const RECEIPTS_DIRNAME = 'owner-merges';
const FAILED_LEDGER = 'manual-moves.failed.jsonl';

function landingDir(repo) {
  return path.join(commonDir(repo), 'landing');
}

function receiptsDirOf(repo) {
  return path.join(landingDir(repo), RECEIPTS_DIRNAME);
}

function receiptFiles(repo) {
  try {
    return fs.readdirSync(receiptsDirOf(repo)).filter((name) => name.endsWith('.json'));
  } catch (error) {
    /* expected: nothing has been recorded in this fixture yet — an empty list, never an error */
    return [];
  }
}

function metricsRowsOf(repo) {
  const dir = path.join(landingDir(repo), 'metrics');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: no metrics have ever been appended in this fixture */
    return [];
  }
  const rows = [];
  for (const name of names.filter((entry) => entry.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

// The record the guard launches, run for real with the check STARTER injected ("the check is
// started through an injectable starter, so the test never runs a real gate").
function writeRecordWrapper(dir) {
  const file = path.join(dir, 'record-wrapper.js');
  writeFile(file, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const record = require(${JSON.stringify(MANUAL_MOVE_MODULE)});`,
    "const dir = __dirname;",
    // Synchronous and FIRST: this file's existence is the launch witness, whatever the record does next.
    `fs.writeFileSync(path.join(dir, ${JSON.stringify(RECORD_CALL)}), JSON.stringify({ argv: process.argv.slice(2), reason: process.env.LAND_MANUAL_REASON || null, cwd: process.cwd() }));`,
    'record.main(process.argv.slice(2), {',
    '  cwd: process.cwd(),',
    '  startCheck: async (receipt, opts) => {',
    "    fs.writeFileSync(path.join(dir, 'check-started.json'), JSON.stringify({ id: receipt.id, state: receipt.state, cwd: opts && opts.cwd }));",
    "    return { dir: path.join(dir, 'check-stub') };",
    '  },',
    '}).then((code) => { process.exitCode = code; }, (error) => {',
    "  fs.writeFileSync(path.join(dir, 'record-threw.txt'), String((error && error.stack) || error));",
    '  process.exitCode = 1;',
    '});',
    '',
  ].join('\n'));
  return file;
}

// The env every case runs `git` with: the hand path's own opt-in, the two launch seams, and
// nothing inherited that could decide the child's fate.
function manualEnv(dir, extra) {
  return {
    LAND_ALLOW_MANUAL: '1',
    LAND_MANUAL_NODE: process.execPath,
    LAND_MANUAL_RECORD_MODULE: writeRecordWrapper(dir),
    NODE_OPTIONS: '',
    ...(extra || {}),
  };
}

// `waitFor` REJECTS on its attempt budget, so "nothing was launched" is provable with it: the
// witness file never appears within the guard.
async function launchedNothing(dir) {
  await assert.rejects(
    waitFor(() => fs.existsSync(path.join(dir, RECORD_CALL)), { timeoutMs: 1200, intervalMs: 50, label: 'the guard launched no record' }), /* timing-keep: one-sided absence proof, the deadline is the only witness */
  );
}

async function waitForLaunch(dir) {
  const file = path.join(dir, RECORD_CALL);
  await waitFor(() => fs.existsSync(file), { intervalMs: 25, label: 'the guard launched the record' });
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The receipt is written in steps (create, then the manual facts, then the check), each one an atomic
// rename, so "the file exists" is not yet "the record is finished": wait for the COMPLETE record.
async function waitForReceipt(repo) {
  const read = () => {
    const names = receiptFiles(repo);
    if (names.length !== 1) return null;
    const parsed = JSON.parse(fs.readFileSync(path.join(receiptsDirOf(repo), names[0]), 'utf8'));
    return parsed && parsed.check && parsed.check.state ? parsed : null;
  };
  return waitFor(read, { intervalMs: 25, label: 'one finished manual receipt' });
}

describe('manual-move record', () => {
  test('a manual move with no reason is refused, the message names LAND_MANUAL_REASON, nothing moved', () => {
    const { repo, dir, base, side } = mkRepo('wp1-a-');
    installGuard(repo);

    // The bare `update-ref` the hand path used ...
    const bare = runGit(repo, ['update-ref', 'refs/heads/main', side], {
      LAND_ALLOW_MANUAL: '1', LAND_MANUAL_REASON: '', LAND_MANUAL_NODE: process.execPath, NODE_OPTIONS: '',
    });
    assert.notStrictEqual(bare.status, 0, 'a manual move with no reason must not happen');
    assert.match(bare.stderr, /refused: manual_unrecorded/);
    assert.match(bare.stderr, /LAND_MANUAL_REASON/, 'the refusal must name the variable that fixes it');

    // ... and the hand `git merge --ff-only` of the case, which is the same (b) move.
    const merged = runGit(repo, ['merge', '--ff-only', 'side'], {
      LAND_ALLOW_MANUAL: '1', LAND_MANUAL_NODE: process.execPath, LAND_MANUAL_RECORD_MODULE: writeRecordWrapper(dir), NODE_OPTIONS: '',
    });
    assert.notStrictEqual(merged.status, 0, 'a manual fast-forward with no reason must not happen either');
    assert.match(merged.stderr, /refused: manual_unrecorded/);

    assert.strictEqual(tipOf(repo, 'main'), base, 'the target did not move');
    assert.strictEqual(runOk(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main', 'HEAD is undisturbed');
    assert.ok(!fs.existsSync(path.join(dir, RECORD_CALL)), 'nothing was launched, so nothing was recorded');
    assert.deepStrictEqual(receiptFiles(repo), [], 'the receipts directory is empty');
    assert.ok(!fs.existsSync(path.join(landingDir(repo), FAILED_LEDGER)), 'and no failed-move row was written');
  });

  test('with LAND_MANUAL_REASON the move lands and one kind:manual receipt records it with its check pending', async () => {
    const { repo, dir, base, side } = mkRepo('wp1-b-');
    installGuard(repo);
    const reason = 'flush: fix on top; land now, verify after';

    const merged = runGit(repo, ['update-ref', 'refs/heads/main', side], manualEnv(dir, { LAND_MANUAL_REASON: reason }));
    assert.strictEqual(merged.status, 0, `a reasoned manual move must be allowed: ${merged.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), side, 'the target moved to the reasoned oid');

    // launch: the new oid, the ref the guard is fencing — and the old oid, which the bare
    // `update-ref` form (the shape used) hands the hook as the NULL oid. Git cannot tell the
    // guard what main held before, so the record resolves it from the reflog (`previousValue`); the
    // receipt below is where the real `from` must appear.
    const call = await waitForLaunch(dir);
    assert.deepStrictEqual(call.argv, ['record', '--from', call.argv[2], '--to', side, '--target', 'refs/heads/main']);
    assert.match(call.argv[2], /^[0-9a-f]{40}$/, 'the guard passes an oid, never a ref name');
    assert.strictEqual(call.reason, reason, 'the reason travels to the record through the environment');

    const receipt = await waitForReceipt(repo);
    assert.strictEqual(receipt.kind, 'manual');
    assert.strictEqual(receipt.state, 'merged');
    assert.strictEqual(receipt.shape, 'manual');
    assert.strictEqual(receipt.branch, '(manual)');
    assert.strictEqual(receipt.target, 'main', 'the receipt names the branch, not the full ref');
    assert.strictEqual(receipt.from, base, 'the receipt names the value main held BEFORE the move');
    assert.strictEqual(receipt.quote, reason);
    assert.strictEqual(receipt.session, null);
    assert.strictEqual(receipt.to, side);
    assert.ok(receipt.id.startsWith('om-'), `the id is an om- receipt: ${receipt.id}`);
    assert.ok(receipt.host, 'the receipt names the host');
    assert.ok(receipt.finished_at, 'and the moment it finished');
    // The check is started through the injected starter, so it is `pending` with the starter\'s dir.
    assert.strictEqual(receipt.check.state, 'pending');
    assert.strictEqual(receipt.check.dir, path.join(dir, 'check-stub'));
    assert.deepStrictEqual(receipt.check.failedPhases, []);
    const started = JSON.parse(fs.readFileSync(path.join(dir, 'check-started.json'), 'utf8'));
    assert.strictEqual(started.id, receipt.id, 'the starter got the finished receipt');
    assert.strictEqual(started.state, 'merged');

    // The metrics row is the owner-merge one, with the manual shape — no second reader is needed.
    const rows = metricsRowsOf(repo);
    assert.strictEqual(rows.length, 1, `exactly one metrics row: ${JSON.stringify(rows)}`);
    assert.deepStrictEqual(rows[0], {
      contract: 2,
      event: 'owner_merge',
      receiptId: receipt.id,
      session: null,
      branch: '(manual)',
      from: base,
      to: side,
      shape: 'manual',
      at: rows[0].at,
    });
    assert.ok(!Number.isNaN(Date.parse(rows[0].at)), `the row is timestamped: ${rows[0].at}`);
  });

  test('fault injection: a record that cannot write its receipt leaves the move standing and reports one row', async () => {
    const { repo, dir, base, side } = mkRepo('wp1-r3-');
    installGuard(repo);
    // The receipts PATH is a regular file, so the record cannot create the receipts directory: the
    // write fails, exactly like a full disk or a read-only .git. The move itself is unaffected.
    writeFile(path.join(landingDir(repo), RECEIPTS_DIRNAME), 'not a directory\n');

    const merged = runGit(repo, ['update-ref', 'refs/heads/main', side], manualEnv(dir, { LAND_MANUAL_REASON: 'flush: forced record failure' }));
    assert.strictEqual(merged.status, 0, `the move must stand: ${merged.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), side, 'a failed record never undoes the move');

    await waitForLaunch(dir);
    const ledger = path.join(landingDir(repo), FAILED_LEDGER);
    await waitFor(() => fs.existsSync(ledger), { intervalMs: 25, label: 'the failed-move row' });
    const row = JSON.parse(fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).pop());
    assert.strictEqual(row.target, 'main');
    assert.strictEqual(row.from, base, 'the row names the value main had before the move');
    assert.strictEqual(row.to, side);
    assert.match(row.reason, /forced record failure/);
    assert.ok(row.host && row.pid, 'the row is attributable to a host and a process');
    assert.ok(row.error && row.error.code, `the row carries a typed error: ${JSON.stringify(row.error)}`);
  });

  test('(runner half): a move the runner lease authorizes writes no manual receipt, even opted in', async () => {
    const { repo, dir, base, side } = mkRepo('wp1-d-');
    installGuard(repo);
    writeLease(repo, 'tok-wp1-d');

    const moved = runGit(repo, ['update-ref', 'refs/heads/main', side], manualEnv(dir, { LAND_TOKEN: 'tok-wp1-d' }));
    assert.strictEqual(moved.status, 0, `the runner move must be allowed: ${moved.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), side);
    // rule (a) is not manual. The runner wrote its own queue records; the guard adds nothing.
    await launchedNothing(dir);
    assert.deepStrictEqual(receiptFiles(repo), [], 'no manual receipt for a runner move');
  });

  test('a transaction that never names the target ref is still on the fast path in both phases', async () => {
    const { repo, dir, base } = mkRepo('wp1-e-');
    installGuard(repo);
    runOk(repo, ['branch', 'other', base]);

    const moved = runGit(repo, ['update-ref', 'refs/heads/other', base], manualEnv(dir, {}));
    assert.strictEqual(moved.status, 0, `an unrelated ref is never fenced: ${moved.stderr}`);
    await launchedNothing(dir);
  });

  test('LAND_MANUAL_RECORD=0 restores the pre-behaviour exactly (allowed, nothing written)', async () => {
    const { repo, dir, base, side } = mkRepo('wp1-f-');
    installGuard(repo);

    // No reason, feature off: today's answer is "allowed", and today wrote nothing.
    const merged = runGit(repo, ['merge', '--ff-only', 'side'], manualEnv(dir, { LAND_MANUAL_RECORD: '0' }));
    assert.strictEqual(merged.status, 0, `LAND_MANUAL_RECORD=0 must keep today's decision: ${merged.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), side);
    await launchedNothing(dir);
    assert.deepStrictEqual(receiptFiles(repo), []);
    assert.ok(!fs.existsSync(path.join(landingDir(repo), FAILED_LEDGER)));
    assert.deepStrictEqual(metricsRowsOf(repo), [], 'nothing at all was written');

    // ... and the rewind/delete refusals are untouched by the flag: those are rule (b)'s own terms.
    const rewind = runGit(repo, ['update-ref', 'refs/heads/main', base, side], manualEnv(dir, { LAND_MANUAL_RECORD: '0' }));
    assert.notStrictEqual(rewind.status, 0, 'a rewind is still refused with the record off');
    assert.match(rewind.stderr, /refused: main is queue-owned/);
  });
});

// - every other ref is on the fast path ---------------------------------------------------

describe('other refs', () => {
  test('an update to another branch succeeds and never opens the lease record', () => {
    const { repo, base } = mkRepo('guard-fastpath-');
    installGuard(repo);

    // (i) no lease record at all — an implementation that opened it would have to tolerate ENOENT
    const absent = runGit(repo, ['update-ref', 'refs/heads/feature', base]);
    assert.strictEqual(absent.status, 0, `an unrelated ref must never be fenced: ${absent.stderr}`);

    // (ii) a lease record that exists but cannot be read — opening it is now a hard failure, so a
    // pass here proves the guard never touched the file (this is the AC's "unreadable" probe).
    const file = writeLease(repo, 'tok-6b-unreadable');
    fs.chmodSync(file, 0o000);
    try {
      const unreadable = runGit(repo, ['update-ref', 'refs/heads/feature', base]);
      assert.strictEqual(unreadable.status, 0, `an unrelated ref must never be fenced: ${unreadable.stderr}`);
    } finally {
      fs.chmodSync(file, 0o600);
    }

    // (iii) ... and the same via a path where reading would fail differently: a directory.
    fs.rmSync(file, { force: true });
    fs.mkdirSync(file, { recursive: true });
    const asDir = runGit(repo, ['update-ref', 'refs/heads/feature', base]);
    assert.strictEqual(asDir.status, 0, `an unrelated ref must never be fenced: ${asDir.stderr}`);
    assert.strictEqual(tipOf(repo, 'main'), base, 'the target was never touched either');
  });
});

// - land doctor ---------------------------------------------------------------------------

function doctorLine(repo) {
  const res = runLand(repo, ['doctor']);
  const match = /^guard: (\S+)$/m.exec(res.stdout);
  assert.ok(match, `doctor printed no guard line: stdout=${res.stdout} stderr=${res.stderr}`);
  return { state: match[1], status: res.status, stdout: res.stdout };
}

describe('land doctor guard state', () => {
  test('missing without the hook, foreign with a foreign or retargeted hook, present when installed', () => {
    const { repo } = mkRepo('guard-doctor-');

    // No .ctm.json asks for the fence, so `missing` is reported and is NOT a problem.
    const missing = doctorLine(repo);
    assert.strictEqual(missing.state, 'missing');
    assert.strictEqual(missing.status, 0, 'a repository that never opted in must still be healthy');

    // A foreign hook is never ours.
    writeFile(hookPath(repo), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(hookPath(repo), 0o755);
    assert.strictEqual(doctorLine(repo).state, 'foreign');

    // Our marker, but baked for a different target: the fence would guard the wrong branch.
    writeFile(hookPath(repo), `${GUARD_MARKER}\nLANDING_TARGET_REF=refs/heads/develop\n`);
    fs.chmodSync(hookPath(repo), 0o755);
    assert.strictEqual(doctorLine(repo).state, 'foreign');

    // Installed for the configured target.
    fs.rmSync(hookPath(repo));
    installGuard(repo);
    const present = doctorLine(repo);
    assert.strictEqual(present.state, 'present');
    assert.strictEqual(present.status, 0, '`guard: present` is never a problem');
  });

  test('missing is a problem exactly when .ctm.json asks for the fence', () => {
    const { repo } = mkRepo('guard-doctor-required-');
    writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', guard: true } }, null, 2)}\n`);

    const missing = doctorLine(repo);
    assert.strictEqual(missing.state, 'missing');
    assert.strictEqual(missing.status, 1, 'a required fence that is not installed is a problem');

    writeFile(hookPath(repo), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(hookPath(repo), 0o755);
    const foreign = doctorLine(repo);
    assert.strictEqual(foreign.state, 'foreign');
    assert.strictEqual(foreign.status, 1, 'a required fence held by someone else\'s hook is a problem');
    fs.rmSync(hookPath(repo));

    installGuard(repo);
    const present = doctorLine(repo);
    assert.strictEqual(present.state, 'present');
    assert.strictEqual(present.status, 0);
  });

  // A landing config that leaves the fence off can have main
  // moved by hand, which throws away whatever the queue gated. Doctor says so — as a WARNING
  // line, never a finding, so the exit code is unchanged (doctor has no warning channel of its own).
  test('doctor warns exactly while the config leaves the fence off', () => {
    const WARNING = 'guard: disabled in .ctm.json (landing.guard: false) — main can be moved outside the queue';
    const { repo } = mkRepo('guard-doctor-warn-');

    // No `.ctm.json` at all: the fence is off by default, and the warning is not a finding.
    const absent = runLand(repo, ['doctor']);
    assert.strictEqual(absent.status, 0, `a warning must not fail doctor: ${absent.stderr}`);
    assert.ok(absent.stdout.split('\n').includes(WARNING), `expected the warning line: ${absent.stdout}`);

    // ... and an explicit `guard: false` says the same.
    writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', guard: false } }, null, 2)}\n`);
    const explicitOff = runLand(repo, ['doctor']);
    assert.strictEqual(explicitOff.status, 0, explicitOff.stderr);
    assert.ok(explicitOff.stdout.split('\n').includes(WARNING), `expected the warning line: ${explicitOff.stdout}`);

    // With the fence asked for AND installed, the line is gone.
    writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', guard: true } }, null, 2)}\n`);
    installGuard(repo);
    const on = runLand(repo, ['doctor']);
    assert.strictEqual(on.status, 0, on.stderr);
    assert.ok(!on.stdout.split('\n').includes(WARNING), `no warning once the fence is on: ${on.stdout}`);
    assert.match(on.stdout, /^guard: present$/m);
  });
});

// --- installation: idempotence and chaining -------------------------------------------------------

describe('installation', () => {
  test('land init --guard is idempotent and preserves a foreign hook as .chained, which still runs', () => {
    const { dir, repo, base, side } = mkRepo('guard-init-');
    const marker = path.join(dir, 'chained-ran.txt');
    // A foreign hook that records every phase it is invoked with.
    writeFile(hookPath(repo), `#!/bin/sh\necho "$1" >> ${JSON.stringify(marker)}\nexit 0\n`);
    fs.chmodSync(hookPath(repo), 0o755);

    const first = runLand(repo, ['init', '--guard']);
    assert.strictEqual(first.status, 0, first.stderr);
    assert.ok(fs.existsSync(chainedPath(repo)), 'the foreign hook must be moved aside, not deleted');
    assert.match(fs.readFileSync(chainedPath(repo), 'utf8'), /chained-ran/, 'the moved file is the foreign hook');
    const installed = fs.readFileSync(hookPath(repo), 'utf8');
    assert.ok(installed.includes(GUARD_MARKER), 'the installed hook is ours');
    assert.ok(installed.includes('LANDING_TARGET_REF=refs/heads/main'), 'baked for the configured target');
    assert.strictEqual(fs.statSync(hookPath(repo)).mode & 0o111, 0o111, 'the hook is executable');

    const second = runLand(repo, ['init', '--guard']);
    assert.strictEqual(second.status, 0, second.stderr);
    assert.strictEqual(fs.readFileSync(hookPath(repo), 'utf8'), installed, 'a second init writes identical bytes');
    assert.match(fs.readFileSync(chainedPath(repo), 'utf8'), /chained-ran/, 'no second .chained is written');
    assert.strictEqual(fs.readdirSync(path.dirname(chainedPath(repo))).filter((name) => name.includes('.chained')).length, 1);

    // An ALLOWED transaction reaches the chained hook (and only then).
    fs.rmSync(marker, { force: true });
    const refused = runGit(repo, ['update-ref', 'refs/heads/main', side]);
    assert.notStrictEqual(refused.status, 0);
    assert.strictEqual(fs.existsSync(marker), false, 'a refused transaction must not reach the chained hook');

    // the opt-in move also carries its reason now, so the transaction is ALLOWED here.
    const allowed = runGit(repo, ['update-ref', 'refs/heads/main', side], { LAND_ALLOW_MANUAL: '1', LAND_MANUAL_REASON: 'flush (chained-hook case)' });
    assert.strictEqual(allowed.status, 0, allowed.stderr);
    assert.strictEqual(tipOf(repo, 'main'), side);
    assert.match(fs.readFileSync(marker, 'utf8'), /prepared/, 'the chained hook saw the same phase argument');

    // `land guard install` is the same installer through the narrow verb.
    const viaVerb = runLand(repo, ['guard', 'install']);
    assert.strictEqual(viaVerb.status, 0, viaVerb.stderr);
    assert.strictEqual(fs.readFileSync(hookPath(repo), 'utf8'), installed);
  });

  test('the guard script the installer copies is the repo-root bin script', () => {
    assert.ok(fs.existsSync(GUARD_SRC), `missing ${GUARD_SRC}`);
    assert.ok(fs.readFileSync(GUARD_SRC, 'utf8').includes(GUARD_MARKER));
    const { repo } = mkRepo('guard-src-');
    installGuard(repo);
    const expected = fs.readFileSync(GUARD_SRC, 'utf8').replace(/^LANDING_TARGET_REF=.*$/m, () => 'LANDING_TARGET_REF=refs/heads/main');
    assert.strictEqual(fs.readFileSync(hookPath(repo), 'utf8'), expected);
  });
});

// --- the runner path, end to end ------------------------------------------------------------------

// A repository configured for the queue with a trivial gate, `main` checked out at the root, and
// `.worktrees/` ignored so the train worktree takes the repo-root path.
function mkWorld() {
  const dir = mkTmp('guard-world-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  writeFile(path.join(repo, '.gitignore'), '.worktrees/\n');
  writeFile(path.join(repo, 'count.txt'), 'base\n');
  writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: {
      target: 'main',
      mode: 'serial',
      guard: true,
      gates: [{ name: 'ok', run: 'true', timeoutSeconds: 60 }],
    },
  }, null, 2)}\n`);
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, base: tipOf(repo, 'main') };
}

describe('runner path', () => {
  test('a real land submit + land run --once lands with the guard installed', async () => {
    const world = mkWorld();
    const wt = path.join(world.dir, 'wt-b1');
    runOk(world.repo, ['worktree', 'add', '-q', '-b', 'b1', wt]);
    writeFile(path.join(wt, 'one.txt'), 'one\n');
    runOk(wt, ['add', '-A']);
    runOk(wt, ['commit', '-qm', 'b1: add one']);

    // Install the fence LAST: every fixture commit is already made.
    installGuard(world.repo);

    const submit = runLand(wt, ['submit', '--json']);
    assert.strictEqual(submit.status, 0, `land submit failed: ${submit.stderr}`);
    const payload = JSON.parse(submit.stdout.trim().split('\n').filter(Boolean).pop());
    assert.ok(payload.jobId, `no jobId in ${submit.stdout}`);

    // The submit starts a DETACHED runner; `land wait` blocks until the job is terminal and exits
    // 0 only for `landed` (1 failed/blocked, 75 timeout).
    const waited = runLand(wt, ['wait', payload.jobId, '--timeout-s', '120']);
    assert.strictEqual(waited.status, 0, `job did not land: stdout=${waited.stdout} stderr=${waited.stderr}`);
    // `land wait` returns once the job is terminal, but the detached runner keeps working inside the
    // fixture repo after that (bin/land.js drain: the next takeNextBatch releases the lease on the
    // empty queue, then the process exits). If after() removes the world while that runner still
    // writes, rmSync fails ENOTEMPTY. submit records the runner pid on the job (bin/land.js
    // `queue.updateJob(..., { runnerPid })`); wait for it to exit.
    const job = JSON.parse(fs.readFileSync(path.join(repoGitDir(world.repo), 'landing', 'jobs', `${payload.jobId}.json`), 'utf8'));
    assert.strictEqual(typeof job.runnerPid, 'number', `the job must record its runner pid: ${JSON.stringify(job)}`);
    await waitFor(() => {
      try { process.kill(job.runnerPid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
    }, { label: `land runner ${job.runnerPid} to exit` });

    const landed = runOk(world.repo, ['show', 'main:one.txt']);
    assert.strictEqual(landed, 'one\n', 'the branch content is on the target');
    assert.notStrictEqual(tipOf(world.repo, 'main'), world.base, 'the target moved');

    const once = runLand(world.repo, ['run', '--once']);
    assert.strictEqual(once.status, 0, `land run --once failed on an empty queue: ${once.stderr}`);
  });
});

const ZERO = '0'.repeat(40);

function runHook(repo, rows) {
  const res = spawnSync('sh', [hookPath(repo), 'prepared'], { cwd: repo, env: gitEnv(), input: rows, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

test('git pack-refs --all --no-prune succeeds and leaves the target where it was', () => {
  const { repo, base } = mkRepo('land-guard-packrefs-');
  installGuard(repo);
  const res = runGit(repo, ['pack-refs', '--all', '--no-prune']);
  assert.strictEqual(res.status, 0, `pack-refs aborted: ${res.stderr}`);
  assert.strictEqual(tipOf(repo, 'main'), base);
  assert.strictEqual(runGit(repo, ['rev-parse', '--verify', 'side']).status, 0);
});

// `git pack-refs --all --prune` is what git's own auto gc runs (`gc --auto` / `maintenance run
// --auto`). It moves the loose target into packed-refs and then prunes the loose file in a SECOND
// transaction whose row is `<old> <zeros> refs/heads/main` — identity, not a delete. Before the
// guard's (c′) rule this row was refused and auto gc died with `fatal: ref updates aborted by hook`,
// so loose objects piled up.
test('git pack-refs --all --prune succeeds, prunes the loose target, and leaves main where it was', () => {
  const { repo, base } = mkRepo('land-guard-packprune-');
  installGuard(repo);
  const loose = path.join(repoGitDir(repo), 'refs', 'heads', 'main');
  assert.ok(fs.existsSync(loose), 'precondition: the target ref is loose before packing');
  const res = runGit(repo, ['pack-refs', '--all', '--prune']);
  assert.strictEqual(res.status, 0, `pack-refs --prune aborted: ${res.stderr}`);
  assert.strictEqual(tipOf(repo, 'main'), base, 'the target did not move');
  assert.ok(!fs.existsSync(loose), 'the loose target was pruned');
  // Identity, now served from packed-refs: the exact line is present and `side` is untouched.
  assert.ok(
    fs.readFileSync(path.join(repoGitDir(repo), 'packed-refs'), 'utf8').includes(`${base} refs/heads/main`),
    'packed-refs carries the pruned target line',
  );
  assert.strictEqual(runGit(repo, ['rev-parse', '--verify', '--quiet', 'side']).status, 0);
});

// A mirror: `main`'s committed `.ctm.json` names an integrator this box is not (local config
// `landing.boxId` differs), which arms the guard's mirror rule. A local `git pack-refs` needs no
// origin, so this fixture is minimal.
function mkMirrorRepo(prefix) {
  const dir = mkTmp(prefix);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', integrator: 'box-integrator' } }, null, 2)}\n`);
  writeFile(path.join(repo, 'f.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  runOk(repo, ['config', '--local', 'landing.boxId', 'box-mirror']);
  return { dir, repo, base: tipOf(repo, 'main') };
}

test('git pack-refs --all --prune succeeds on a mirror box too (the prune runs before the mirror rule)', () => {
  const { repo, base } = mkMirrorRepo('land-guard-mirror-packprune-');
  installGuard(repo);
  const loose = path.join(repoGitDir(repo), 'refs', 'heads', 'main');
  assert.ok(fs.existsSync(loose), 'precondition: the target ref is loose before packing');
  const res = runGit(repo, ['pack-refs', '--all', '--prune']);
  assert.strictEqual(res.status, 0, `pack-refs --prune aborted on a mirror: ${res.stderr}`);
  assert.strictEqual(tipOf(repo, 'main'), base, 'the mirror target did not move');
  assert.ok(!fs.existsSync(loose), 'the loose mirror target was pruned');
});

test('real deletes of the target stay refused in every packing state', () => {
  // Loose only.
  const looseWorld = mkRepo('land-guard-del-loose-');
  installGuard(looseWorld.repo);
  const d1 = runGit(looseWorld.repo, ['update-ref', '-d', 'refs/heads/main', looseWorld.base]);
  assert.notStrictEqual(d1.status, 0, 'a loose-only delete must be refused');
  assert.match(d1.stderr, /refused: main is queue-owned/);
  assert.strictEqual(tipOf(looseWorld.repo, 'main'), looseWorld.base, 'nothing was deleted');

  // Packed only (`--prune` removes the loose file), with and without an explicit old oid.
  const packedWorld = mkRepo('land-guard-del-packed-');
  installGuard(packedWorld.repo);
  assert.strictEqual(runGit(packedWorld.repo, ['pack-refs', '--all', '--prune']).status, 0);
  const d2 = runGit(packedWorld.repo, ['update-ref', '-d', 'refs/heads/main']);
  assert.notStrictEqual(d2.status, 0, 'deleting a packed target must be refused');
  assert.match(d2.stderr, /refused: main is queue-owned/);
  const d3 = runGit(packedWorld.repo, ['update-ref', '-d', 'refs/heads/main', packedWorld.base]);
  assert.notStrictEqual(d3.status, 0, 'deleting a packed target with an explicit old must be refused');
  assert.strictEqual(tipOf(packedWorld.repo, 'main'), packedWorld.base, 'nothing was deleted');

  // Packed + loose (`--no-prune` keeps the loose file alongside packed-refs).
  const bothWorld = mkRepo('land-guard-del-both-');
  installGuard(bothWorld.repo);
  assert.strictEqual(runGit(bothWorld.repo, ['pack-refs', '--all', '--no-prune']).status, 0);
  const d4 = runGit(bothWorld.repo, ['update-ref', '-d', 'refs/heads/main']);
  assert.notStrictEqual(d4.status, 0, 'deleting a packed+loose target must be refused');
  assert.strictEqual(tipOf(bothWorld.repo, 'main'), bothWorld.base, 'nothing was deleted');
});

test('a forged prune row is refused without the packed-refs evidence or while the lock is held', () => {
  const { repo, base } = mkRepo('land-guard-forged-prune-');
  installGuard(repo);

  // No packed-refs file at all (main is loose): a zero-new row has no evidence it is a prune.
  assert.ok(!fs.existsSync(path.join(repoGitDir(repo), 'packed-refs')), 'precondition: nothing is packed yet');
  const noLine = runHook(repo, `${base} ${ZERO} refs/heads/main\n`);
  assert.strictEqual(noLine.status, 1, 'a zero-new row with no packed-refs line must be refused');
  assert.match(noLine.stderr, /refused: main is queue-owned/);

  // Pack main (no prune), then hold the lock: the identical row is refused while packed-refs.lock exists.
  assert.strictEqual(runGit(repo, ['pack-refs', '--all', '--no-prune']).status, 0);
  const lock = path.join(repoGitDir(repo), 'packed-refs.lock');
  fs.writeFileSync(lock, '');
  try {
    const locked = runHook(repo, `${base} ${ZERO} refs/heads/main\n`);
    assert.strictEqual(locked.status, 1, 'a zero-new row is refused while packed-refs.lock is held');
    assert.match(locked.stderr, /refused: main is queue-owned/);
  } finally {
    fs.rmSync(lock, { force: true });
  }

  // The genuine prune identity — line present, no lock, old == actual — IS allowed.
  const identity = runHook(repo, `${base} ${ZERO} refs/heads/main\n`);
  assert.strictEqual(identity.status, 0, `the real prune identity must be allowed: ${identity.stderr}`);
});

test('an identity row with an all-zero old value is allowed through', () => {
  const { repo, base } = mkRepo('land-guard-zeroold-');
  installGuard(repo);
  const res = runHook(repo, `${ZERO} ${base} refs/heads/main\n`);
  assert.strictEqual(res.status, 0, `identity row refused: ${res.stderr}`);
});

test('a forged old=new row for an object the target does not hold is refused', () => {
  const { repo, side } = mkRepo('land-guard-forged-');
  installGuard(repo);
  const res = runHook(repo, `${side} ${side} refs/heads/main\n`);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /refused: main is queue-owned; run land submit/);
  assert.match(res.stderr, /sync --wait --json/);
});

test('an identity row does not rescue another unauthorized movement row', () => {
  const { repo, base, side } = mkRepo('land-guard-mixed-');
  installGuard(repo);
  const res = runHook(repo, `${ZERO} ${base} refs/heads/main\n${base} ${side} refs/heads/main\n`);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /refused: main is queue-owned; run land submit/);
});

test('a chained foreign hook still vetoes identity rows and sees the whole buffer', () => {
  const { repo, base } = mkRepo('land-guard-chained-');
  installGuard(repo);
  writeFile(chainedPath(repo), '#!/bin/sh\ncat >&2\nexit 41\n');
  fs.chmodSync(chainedPath(repo), 0o755);
  const rows = `${ZERO} ${base} refs/heads/other\n${ZERO} ${base} refs/heads/main\n`;
  const res = runHook(repo, rows);
  assert.strictEqual(res.status, 41, res.stderr);
  assert.strictEqual(res.stderr, rows, 'identity rows reach the foreign hook byte-for-byte');
});

test('packing does not authorize a real delete or a zero-new row with no packed-refs line', () => {
  const { repo, base } = mkRepo('land-guard-prune-');
  installGuard(repo);

  // A forged zero-new row is refused when there is no packed-refs evidence it is a prune: the target
  // is still loose here, so `<common-dir>/packed-refs` does not exist and nothing vouches for the row.
  const forged = runHook(repo, `${base} ${ZERO} refs/heads/main\n`);
  assert.strictEqual(forged.status, 1, 'a zero-new row with no packed-refs line receives no identity exemption');
  assert.match(forged.stderr, /refused: main is queue-owned/);

  // Even after packing (packed-refs now names the target), deleting the packed target is refused: git
  // holds packed-refs.lock for that transaction, and a real delete's row is never the prune row.
  const safe = runGit(repo, ['pack-refs', '--all', '--no-prune']);
  assert.strictEqual(safe.status, 0, `safe packing aborted: ${safe.stderr}`);
  const del = runGit(repo, ['update-ref', '-d', 'refs/heads/main', base]);
  assert.notStrictEqual(del.status, 0, 'deleting the packed target must be refused');
  assert.match(del.stderr, /refused: main is queue-owned/);
  assert.strictEqual(tipOf(repo, 'main'), base);
  assert.strictEqual(runOk(repo, ['status', '--porcelain']), '');
});

// - the certified engine pin, through the real CLI ---------------------------------
//
// A red local-main move cannot schedule or apply primary code, and the loaded engine is pinned to a
// validated revision. The proof is a REAL process: `land run --once` (this repository's own CLI)
// re-execs the script the pin names, so the child reports its own path — the one fact a fall-back to
// main cannot fake. Every fixture commit here lands BEFORE any control is written, so nothing in this
// block touches a real repository's refs, hooks or state.

const PIN_MARKER = 'pinned-engine-ran';
const RUNTIME_SEGMENT = `${path.sep}.git${path.sep}landing${path.sep}runtime${path.sep}`;

// The path the marker script reports it was started from. The pin's own directory is named by spelling-
// independent facts (the `.git/landing/runtime/<oid>/` segment), so the assertion holds on hosts whose
// os.tmpdir() is a symlink (/var vs /private/var) — the same reason tests/landing-runner-code.test.js
// realpaths its scratch base.
function reportedScriptPath(output) {
  const line = String(output || '').split('\n').find((row) => row.startsWith(`${PIN_MARKER} `));
  return line ? line.slice(PIN_MARKER.length + 1).trim() : null;
}

// The pinned engine, as a script that reports the fact that it ran and the path it was started from.
function pinScript(marker) {
  return `#!/usr/bin/env node\nprocess.stdout.write('${marker} ' + __filename + '\\n');\n`;
}

// A repository whose `main` committed tree carries the CLI at the layout path the production pin
// module derives (`runtimePin.RELATIVE_CLI` — never a project-name literal).
function mkPinWorld() {
  const dir = mkTmp('pin-world-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  runOk(repo, ['init', '-q', '-b', 'main', '.']);
  runOk(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  writeFile(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: { target: 'main', mode: 'serial', guard: false, gates: [{ name: 'ok', run: 'true', timeoutSeconds: 60 }] },
  }, null, 2)}\n`);
  writeFile(path.join(repo, runtimePin.LANDING_LIB_REL, 'git.js'), '// landing lib v1\n');
  writeFile(path.join(repo, runtimePin.RELATIVE_CLI), pinScript(PIN_MARKER));
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return { dir, repo, oid: tipOf(repo, 'main') };
}

// Enroll v2 exactly as the store's own initializer demands: held, generation 1, no intent.
function enrollEventual(repo) {
  return publicationStore.initializeEventualControl(landingState.landingDir(repo), {
    contract: 1, controlVersion: 2, revision: 1,
    installationId: 'inst-pin', publisherId: 'inst-pin', target: 'main',
    remote: 'origin', remoteUrl: 'git@example.invalid:repo.git', remoteBranch: 'refs/heads/main',
    activeEpochId: 'epoch-1', publication: 'held', owner: 'pin-test', reason: 'engine pin test', promotion: null,
    integration: {
      mode: 'optimistic-main', ref: 'refs/heads/main', validatedRef: 'refs/heads/validated/main',
      generation: 1, intentId: null, expectedFrom: null, expectedTo: null,
    },
  });
}

// The proof a gate run leaves for this tree, then the pin itself — both through the production code.
function pinEngine(world) {
  const root = landingState.landingDir(world.repo);
  const config = loadTargetLandingConfig(world.repo);
  const tree = tipOf(world.repo, `${world.oid}^{tree}`);
  const proofLogPath = path.join(world.dir, 'gate.log');
  writeFile(proofLogPath, 'gate ran\n');
  pinGate.recordVerdict(root, {
    tree, verdict: 'PASS', gatesHash: gatesHash(config.gates), at: new Date().toISOString(), seconds: 1, jobId: 'pin', logPath: proofLogPath, reason: null,
  });
  return runtimePin.prepareRuntimePin({ cwd: world.repo, root, config }, { oid: world.oid, gatesHash: gatesHash(config.gates) });
}

describe('certified engine pin', () => {
  test('an enrolled repo runs the pinned checkout after main moves, and refuses without a pin', () => {
    const world = mkPinWorld();

    // Before enrollment the legacy answer stands: main's OWN committed copy runs, and the runtime
    // directory does not exist yet.
    const legacy = runLand(world.repo, ['run', '--once']);
    assert.strictEqual(legacy.status, 0, `legacy run failed: ${legacy.stderr}`);
    const legacyScript = reportedScriptPath(legacy.stdout);
    assert.ok(legacyScript, `main's own script ran: ${legacy.stdout}`);
    assert.strictEqual(fs.realpathSync(legacyScript), fs.realpathSync(path.join(world.repo, runtimePin.RELATIVE_CLI)));
    assert.ok(!legacy.stdout.includes(RUNTIME_SEGMENT), `legacy mode never uses the runtime root: ${legacy.stdout}`);

    const prepared = pinEngine(world);
    assert.strictEqual(prepared.written, true);
    enrollEventual(world.repo);

    // The UNVERIFIED move this AC is about: main advances to a different CLI after the pin was made.
    writeFile(path.join(world.repo, runtimePin.RELATIVE_CLI), pinScript('main-advanced-script'));
    runOk(world.repo, ['add', '-A']);
    runOk(world.repo, ['commit', '-qm', 'unverified main move']);
    assert.notStrictEqual(tipOf(world.repo, 'main'), world.oid, 'main really moved');

    const enrolled = runLand(world.repo, ['run', '--once']);
    assert.strictEqual(enrolled.status, 0, `enrolled run failed: ${enrolled.stderr}`);
    const enrolledOut = `${enrolled.stdout}${enrolled.stderr}`;
    const frozenScript = reportedScriptPath(enrolled.stdout);
    assert.ok(frozenScript, `the pinned engine ran: ${enrolled.stdout}`);
    assert.ok(frozenScript.includes(`${RUNTIME_SEGMENT}${world.oid}${path.sep}`), `the pinned checkout is what ran: ${frozenScript}`);
    assert.strictEqual(fs.realpathSync(frozenScript), fs.realpathSync(prepared.script), 'exactly the pinned script');
    assert.ok(!enrolledOut.includes('main-advanced-script'), 'main\'s newer script never ran');
    // `land run` reports its own outcome on stderr (progress writes there): reaching it would mean this
    // CLI kept its own code path instead of handing over to the pinned engine.
    assert.ok(!enrolledOut.includes('queue is empty'), 'the pinned engine replaced this CLI entirely');

    // A pin that is gone is a typed refusal — never a quiet fall back to main's code.
    fs.rmSync(runtimePin.pinFile(landingState.landingDir(world.repo)));
    const refused = runLand(world.repo, ['run', '--once']);
    assert.strictEqual(refused.status, 1, `expected a typed refusal: stdout=${refused.stdout}`);
    assert.match(refused.stderr, /runtime_pin_unproven/);
    assert.ok(!`${refused.stdout}${refused.stderr}`.includes(PIN_MARKER), 'nothing ran without a pin');
  });
});
// - the v2 publication hooks (installer + pinned driver) -----------------------------------
//
// The installer, the v2 dispatch and the pinned driver are covered by
// tests/helpers/landing-installed-hooks-suite.js, extracted so this file keeps its size headroom without adding a test file or a
// ceiling. Registration is STATIC — one literal require and one call — so the test plan's import reach
// still sees every case as part of this file's own tier.
const { registerInstalledHooksSuite } = require('../tests/helpers/landing-installed-hooks-suite');

registerInstalledHooksSuite({
  mkTmp, runGit, runOk, runLand, writeFile, tipOf, repoGitDir, writeLease, gitEnv, IDENTITY,
  detachedFixtureNodeOptions,
});

// - the composed enrollment controller -----------------------------------------------------
//
// The composition of control/hold/pin/refs/hooks/progress is covered by
// tests/helpers/landing-enrollment-suite.js, extracted for the same size-headroom reason and
// registered here the same STATIC way (one literal require, one call), so the test plan's import reach
// still sees every case as part of this file's own tier.
const { registerEnrollmentSuite } = require('../tests/helpers/landing-enrollment-suite');

registerEnrollmentSuite({ mkTmp, runGit, runOk, writeFile, tipOf, IDENTITY });
