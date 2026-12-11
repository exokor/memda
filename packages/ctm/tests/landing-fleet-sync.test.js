'use strict';

// `land sync --fleet` — the
// multi-repo successor of `land sync`.
//
// Tier: unit. The walk is driven table-style with an INJECTED single-repo sync (no git, no gate, no
// runner), and the real-repository cases go through the real CLI IN-PROCESS — `land.parseArgs` +
// `syncCli.cmdFleetSync` with the module's own `configure()` seam (the same seam
// tests-integration/landing-sync.test/parts/01-mk-tmp.js uses for `land resolve`) — so nothing here
// spawns a node child. The git fixtures come from the shared helper (tests/helpers/git-repo-fixture.js)
// and every repository lives under os.tmpdir(), so `tools/tier-placement-lint.js` classifies this file
// `unit` (nothing is written inside the tree).
//
// The data dir is ALWAYS a scratch dir (passed to `runFleetSync` as `dataDir`), never the real
// `<home>/.memda/data` and never the process's `CTM_DATA_DIR`.
//
// @test-inputs: ../lib/landing/fleet-sync.js ../lib/landing/sync-cli.js ../lib/landing/cli-spec.js ../bin/land.js

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { gitIn, makeRepoTracker } = require('./helpers/git-repo-fixture');
const { binDirName } = require('@memda/shared/repo-root');
const fleet = require('../lib/landing/fleet-sync');
const fleetUpdate = require('../lib/fleet-update');
const syncCli = require('../lib/landing/sync-cli');
const land = require('../bin/land.js');

// The scratch checkouts below carry no `bin/`/`tools/` dir of their own, so the product's repo-root
// resolver (`@memda/shared/repo-root`#binScript/resolveBinDir, read by `lib/fleet-update.js`) would fall
// back to the host's `MEMDA_CORE_DIR` checkout and read a DIFFERENT tree's `tools/fleet-apply.js`,
// turning a real `no_helper` refusal into a launch. This suite owns the whole env of its own test
// process (the runner spawns one per test file), so it drops the host routing knob for its run.
before(() => { delete process.env.MEMDA_CORE_DIR; });

const tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const repos = makeRepoTracker();

after(() => {
  repos.cleanup();
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a fixture directory already removed (or a busy handle on a slow filesystem) — the
         OS tmp dir is swept regardless */
    }
  }
});

/** The process-level helper bin/land.js injects as `context` (bin/land.js:237), reproduced here
 *  because this file drives the verb in-process: the paths come from git, so no layout is spelled. */
function contextOf(cwd) {
  const run = gitIn(cwd);
  const top = run('rev-parse', '--show-toplevel').trim();
  const common = path.resolve(cwd, run('rev-parse', '--git-common-dir').trim());
  return { cwd, top, common, root: path.join(common, 'landing') };
}

/** One bare origin plus one clone of it whose committed `.ctm.json` carries (or omits) the publish
 *  policy — exactly what `land sync` reads. */
function mkRepo(world, name, { publish = true } = {}) {
  const run = gitIn(world);
  const origin = path.join(world, `${name}.git`);
  const repo = path.join(world, name);
  run('init', '-q', '--bare', '-b', 'main', origin);
  run('clone', '-q', origin, repo);
  fs.writeFileSync(path.join(repo, '.ctm.json'), `${JSON.stringify({
    landing: { target: 'main', mode: 'serial', guard: false, ...(publish ? { publish: { remote: 'origin', branch: 'main' } } : {}) },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(repo, 'count.txt'), 'base\n');
  run('-C', repo, 'add', '-A');
  run('-C', repo, 'config', 'user.name', 'Fleet Sync Test');
  run('-C', repo, 'config', 'user.email', 'fleet-sync-test@example.invalid');
  run('-C', repo, 'commit', '-qm', 'seed');
  run('-C', repo, 'push', '-q', 'origin', 'main');
  return { origin, repo, git: gitIn(repo) };
}

function writeFleetConfig(dataDir, entries) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(fleet.fleetConfigPath(dataDir), `${JSON.stringify({ repos: entries }, null, 2)}\n`);
}

/**
 * The real CLI verb, IN-PROCESS: `land.parseArgs` (the CLI's own flag spec) + `syncCli.cmdFleetSync`
 * with the emitters captured through the module's `configure()` seam. No child process, no stdout.
 *
 * @returns {Promise<{code: number, payload: object|null, lines: string[], progress: string[]}>}
 */
async function runFleet(cwd, args, { dataDir, env = {} }) {
  const out = { payload: null, lines: [], progress: [] };
  // Every environment read these paths make (`lib/data-dir.js` for the fleet list,
  // `lib/fleet-idle-restart.js#restartRefusalReason` for the restart guards) is pinned for the length
  // of this call and restored in the `finally` — the runner's own CTM environment is never used, so a
  // case that leaves the CTM knobs unset can never dial the box this test happens to run on.
  const saved = ['CTM_DATA_DIR', 'CTM_PORT', 'CTM_INSTANCE_TAG'].map((name) => [name, process.env[name]]);
  process.env.CTM_DATA_DIR = dataDir;
  process.env.CTM_PORT = env.CTM_PORT === undefined ? '' : String(env.CTM_PORT);
  process.env.CTM_INSTANCE_TAG = env.CTM_INSTANCE_TAG === undefined ? '' : String(env.CTM_INSTANCE_TAG);
  try {
    return await runFleetWithDataDir(cwd, args, out);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

async function runFleetWithDataDir(cwd, args, out) {
  syncCli.configure({
    progress: (line) => out.progress.push(line),
    emitLine: (line) => out.lines.push(line),
    emitJson: (payload) => { out.payload = payload; },
    emitJsonOrLine: (opts, payload, line) => {
      if (opts.flags.has('json')) out.payload = payload; else out.lines.push(line);
    },
    delay: () => Promise.resolve(),
    context: contextOf,
    branchRef: (name) => `refs/heads/${name}`,
    // Nothing in this file may start a runner: every fixture repo is in_sync, pushed, pulled or
    // refused, and none of those enqueues a job.
    spawnRunner: () => { throw new Error('the fleet verb must not start a runner in this fixture'); },
    readGuardState: () => 'present',
    CONTRACT: 1,
    WAIT_TIMEOUT_MS: 4 * 60 * 60 * 1000,
    POLL_MS: 200,
  });
  const opts = land.parseArgs(args, land.FLAG_SPECS.sync);
  const code = await syncCli.cmdFleetSync(opts, cwd);
  return { code, payload: out.payload, lines: out.lines, progress: out.progress };
}

/** The walk's injected single-repo sync: records `(repo, opts)` and answers from a script. */
function scriptedSync(script) {
  const calls = [];
  const run = async (repo, opts) => {
    calls.push({ repo, pullOnly: opts.flags.has('pull-only') });
    const next = script[calls.length - 1];
    if (!next) throw new Error(`scriptedSync: no answer for call ${calls.length} (${repo})`);
    if (next.throws) throw next.throws;
    return { code: next.code, payload: next.payload };
  };
  return { run, calls };
}

const ok = (verdict, extra = {}) => ({ code: 0, payload: { contract: 1, verdict, ...extra } });
const opts = (flags = []) => ({ flags: new Set(['fleet', ...flags]), values: {}, positionals: [] });

// --- the walk: order, stopping, per-repo push rule ------------------------------------------------

describe('fleet walk (injected single-repo sync)', () => {
  test('two in-sync repos: exit 0, both reported, in list order', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const b = mkRepo(world, 'private');
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }, { path: b.repo, push: false }]);

    const scripted = scriptedSync([ok('in_sync', { tip: 'a'.repeat(40) }), ok('in_sync', { tip: 'b'.repeat(40) })]);
    const result = await fleet.runFleetSync({ cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly });

    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.payload.verdict, 'in_sync');
    assert.deepEqual(result.payload.repos.map((row) => row.path), [a.repo, b.repo]);
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['in_sync', 'in_sync']);
    assert.deepEqual(scripted.calls.map((call) => call.repo), [a.repo, b.repo], 'walked in list order');
    assert.equal(result.lines.length, 4, 'one line per repo, the summary and the run restart');
    assert.match(result.lines[2], /^fleet: in_sync \(2 repos, in order\)$/);
    assert.equal(result.lines[3], 'restart: skipped (no_move)', 'nothing moved ⇒ nothing to restart onto');
    assert.deepEqual(result.payload.restart, { status: 'skipped', reason: 'no_move' });
  });

  test('the first repo fails ⇒ the walk stops, the rest is skipped, the exit code is the first one', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const b = mkRepo(world, 'private');
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }, { path: b.repo }, { path: b.repo }]);

    const scripted = scriptedSync([{ code: 1, payload: { contract: 1, verdict: 'conflict', jobId: 'j-1', reason: 'conflict' } }]);
    const result = await fleet.runFleetSync({ cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly });

    assert.strictEqual(result.code, 1, "the run exits with the first failing repo's code");
    assert.strictEqual(result.payload.verdict, 'failed');
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['conflict', 'skipped', 'skipped']);
    assert.deepEqual(result.payload.repos.slice(1).map((row) => row.reason), [fleet.SKIPPED_REASON, fleet.SKIPPED_REASON]);
    assert.equal(scripted.calls.length, 1, 'later repos were never run');
    assert.deepEqual(result.lines[1], `${b.repo}: skipped (${fleet.SKIPPED_REASON})`);
  });

  test('`push: false` runs that repo in the existing pull-only mode, and only that repo', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const b = mkRepo(world, 'private');
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }, { path: b.repo, push: false }]);

    const scripted = scriptedSync([ok('pushed', { tip: 'a'.repeat(40) }), ok('in_sync', { tip: 'b'.repeat(40) })]);
    const result = await fleet.runFleetSync({ cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly });

    assert.strictEqual(result.code, 0);
    assert.deepEqual(scripted.calls.map((call) => call.pullOnly), [false, true]);
  });

  test('the walk refuses to run without the single-repo sync it is supposed to reuse', async () => {
    const dataDir = mkTmp('fleet-data-');
    await assert.rejects(
      () => fleet.runFleetSync({ cwd: dataDir, dataDir, opts: opts(), syncRepo: null, withPullOnly: null }),
      /runFleetSync requires syncRepo/,
    );
  });

  test('a repo with no publish policy is reported, not fatal: the walk continues and exits 0', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core', { publish: false });
    const b = mkRepo(world, 'private');
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }, { path: b.repo }]);

    const unconfigured = new Error('no landing.publish block');
    unconfigured.code = 'sync_not_configured';
    const scripted = scriptedSync([{ throws: unconfigured }, ok('in_sync', { tip: 'b'.repeat(40) })]);
    const result = await fleet.runFleetSync({ cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly });

    assert.strictEqual(result.code, 0, 'sync_not_configured is not a failure of the run');
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['sync_not_configured', 'in_sync']);
    assert.equal(scripted.calls.length, 2, 'the next repo still ran');
  });

  // A machine whose list names a checkout it does
// not have yet — before its cut-over — reports it `absent` and keeps going.
  test('a list entry that is not a checkout is `absent`, not fatal: the rest of the walk still runs', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const plainDir = path.join(world, 'plain');
    fs.mkdirSync(plainDir);
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }, { path: path.join(world, 'gone') }, { path: plainDir }]);

    const scripted = scriptedSync([ok('in_sync', { tip: 'a'.repeat(40) })]);
    const result = await fleet.runFleetSync({ cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly });

    assert.strictEqual(result.code, 0, 'an absent checkout is a report, never a failure');
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['in_sync', 'absent', 'absent']);
    assert.deepEqual(result.payload.repos.slice(1).map((row) => row.reason), ['path_missing', 'not_a_git_repo']);
    assert.equal(scripted.calls.length, 1, 'only the real checkout was synced');
  });

  test('a path that is not absolute, or on the wrong branch, is still a named failure that stops the walk', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: 'ws/core-repo' }, { path: a.repo }]);

    const scripted = scriptedSync([ok('in_sync')]);
    const result = await fleet.runFleetSync({ cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly });

    assert.strictEqual(result.code, 1);
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['failed', 'skipped']);
    assert.equal(result.payload.repos[0].reason, 'relative_path');
    assert.equal(scripted.calls.length, 0);
  });
});

// --- the ONE restart a fleet run owns, after the whole walk ------------------------------------

/**
 * An injected launcher: records its arguments and answers from a script (never spawns anything). The
 * answer is the restart report itself — the shape `lib/fleet-update.js#scheduleFleetIdleRestart`
 * returns — so a case can pin both a scheduled launch and a launcher-side refusal.
 */
function scriptedLauncher(answer = {
  status: 'scheduled',
  reason: null,
  unit: 'ctm-fleet-apply-idle-restart',
  pid: 4242,
  verdictFile: '/tmp/last-restart.json',
}) {
  const calls = [];
  const run = async (args) => { calls.push(args); return answer; };
  return { run, calls };
}

describe('fleet restart (one idle restart, after the walk)', () => {
  /** A world of two scratch checkouts, one of which is BEHIND its origin (so its local tip moves). */
  function movedWorld() {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const b = mkRepo(world, 'private');
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }, { path: b.repo }]);
    return { world, a, b, dataDir };
  }

  const pulled = (from, tip) => ({ code: 0, payload: { contract: 1, verdict: 'pulled', from, tip, restart: { spawned: false, reason: 'suppressed' } } });

  test('every per-repo sync runs with --no-restart, and ONE restart is scheduled after the walk', async () => {
    const { world, a, b, dataDir } = movedWorld();
    const scripted = scriptedSync([pulled('a'.repeat(40), 'b'.repeat(40)), pulled('c'.repeat(40), 'd'.repeat(40))]);
    const launcher = scriptedLauncher();

    const result = await fleet.runFleetSync({
      cwd: world,
      dataDir,
      opts: opts(),
      syncRepo: scripted.run,
      withPullOnly: syncCli.withPullOnly,
      env: { CTM_DATA_DIR: dataDir, CTM_PORT: '39999' },
      restartLauncher: launcher.run,
    });

    assert.strictEqual(result.code, 0);
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['pulled', 'pulled']);
    assert.equal(launcher.calls.length, 1, 'exactly ONE restart for the whole run');
    assert.deepEqual(launcher.calls[0].repos, [a.repo, b.repo], 'the launcher is told which repos were walked');
    assert.deepEqual(result.payload.restart, {
      status: 'scheduled',
      reason: null,
      unit: 'ctm-fleet-apply-idle-restart',
      pid: 4242,
      verdictFile: '/tmp/last-restart.json',
    });
    assert.equal(result.lines[result.lines.length - 1], 'restart: scheduled');
  });

  test('nothing moved ⇒ nothing is spawned, and the walk still reports in full', async () => {
    const { world, dataDir } = movedWorld();
    const scripted = scriptedSync([ok('in_sync', { tip: 'a'.repeat(40) }), ok('pushed', { tip: 'b'.repeat(40) })]);
    const launcher = scriptedLauncher();

    const result = await fleet.runFleetSync({
      cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly,
      env: { CTM_DATA_DIR: dataDir, CTM_PORT: '39999' }, restartLauncher: launcher.run,
    });

    // A `pushed` moves ORIGIN, never this box's own checkout: there is nothing to converge onto.
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['in_sync', 'pushed']);
    assert.equal(launcher.calls.length, 0);
    assert.deepEqual(result.payload.restart, { status: 'skipped', reason: 'no_move' });
  });

  test('a walk that STOPPED at a failing repo still restarts for the repos that moved first', async () => {
    const { world, dataDir } = movedWorld();
    const scripted = scriptedSync([
      pulled('a'.repeat(40), 'b'.repeat(40)),
      { code: 1, payload: { contract: 1, verdict: 'conflict', jobId: 'j-1' } },
    ]);
    const launcher = scriptedLauncher();

    const result = await fleet.runFleetSync({
      cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly,
      env: { CTM_DATA_DIR: dataDir, CTM_PORT: '39999' }, restartLauncher: launcher.run,
    });

    assert.strictEqual(result.code, 1, 'the first failing repo still owns the exit code');
    assert.equal(launcher.calls.length, 1, 'the core moved before the second one failed — this box still converges');
    assert.equal(result.payload.restart.status, 'scheduled');
  });

  test('the box guards are answered SYNCHRONOUSLY: no CTM environment or a dev-* instance spawns nothing', async () => {
    for (const [label, env, reason] of [
      ['no CTM_DATA_DIR', { CTM_PORT: '39999' }, 'no_env'],
      ['no CTM_PORT', { CTM_DATA_DIR: '/tmp/whatever' }, 'no_env'],
      ['a dev instance', { CTM_DATA_DIR: '/tmp/whatever', CTM_PORT: '39999', CTM_INSTANCE_TAG: 'dev-abc' }, 'dev_instance'],
    ]) {
      const { world, dataDir } = movedWorld();
      const scripted = scriptedSync([pulled('a'.repeat(40), 'b'.repeat(40)), ok('in_sync')]);
      const launcher = scriptedLauncher();
      // eslint-disable-next-line no-await-in-loop -- three one-shot guards, asserted in turn
      const result = await fleet.runFleetSync({
        cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly,
        env, restartLauncher: launcher.run,
      });
      assert.deepEqual(result.payload.restart, { status: 'refused', reason }, label);
      assert.equal(launcher.calls.length, 0, `${label}: nothing may be launched`);
    }
  });

  test('a launcher refusal (a scratch-repo rundown) is reported, never turned into a failed sync', async () => {
    const { world, dataDir } = movedWorld();
    const scripted = scriptedSync([pulled('a'.repeat(40), 'b'.repeat(40)), ok('in_sync')]);
    const launcher = scriptedLauncher({ status: 'refused', reason: 'foreign_repo' });

    const result = await fleet.runFleetSync({
      cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly,
      env: { CTM_DATA_DIR: dataDir, CTM_PORT: '39999' }, restartLauncher: launcher.run,
    });

    assert.strictEqual(result.code, 0, 'the sync really happened; the restart is best-effort by contract');
    assert.deepEqual(result.payload.restart, { status: 'refused', reason: 'foreign_repo' });
  });

  test('a launcher that throws is a refused restart, not a failed run', async () => {
    const { world, dataDir } = movedWorld();
    const scripted = scriptedSync([pulled('a'.repeat(40), 'b'.repeat(40)), ok('in_sync')]);

    const result = await fleet.runFleetSync({
      cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly,
      env: { CTM_DATA_DIR: dataDir, CTM_PORT: '39999' },
      restartLauncher: async () => { throw new Error('spawn EACCES'); },
    });

    assert.strictEqual(result.code, 0);
    assert.equal(result.payload.restart.status, 'refused');
    assert.equal(result.payload.restart.reason, 'spawn_failed');
  });

  test('`--no-restart` (and LAND_SYNC_NO_RESTART=1) suppress the run\'s only restart', async () => {
    const { world, dataDir } = movedWorld();
    const scripted = scriptedSync([pulled('a'.repeat(40), 'b'.repeat(40)), ok('in_sync')]);
    const launcher = scriptedLauncher();

    const flag = await fleet.runFleetSync({
      cwd: world, dataDir, opts: opts(['no-restart']), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly,
      env: { CTM_DATA_DIR: dataDir, CTM_PORT: '39999' }, restartLauncher: launcher.run,
    });
    assert.deepEqual(flag.payload.restart, { status: 'suppressed', reason: null });

    const scripted2 = scriptedSync([pulled('a'.repeat(40), 'b'.repeat(40)), ok('in_sync')]);
    const launcher2 = scriptedLauncher();
    const env2 = { CTM_DATA_DIR: dataDir, CTM_PORT: '39999' };
    const result2 = await fleet.runFleetSync({
      cwd: world, dataDir, opts: opts(), syncRepo: scripted2.run, withPullOnly: syncCli.withPullOnly,
      env: env2, restartLauncher: launcher2.run,
    });
    assert.equal(result2.payload.restart.status, 'scheduled', 'the same walk without the flag does restart');
    assert.equal(launcher.calls.length + launcher2.calls.length, 1, 'exactly one launch across both runs');
  });
});

// --- the fleet restart launcher (lib/fleet-update.js#scheduleFleetIdleRestart) -----------------
//
// The launcher `land sync --fleet` reaches through its lib-internal require. It cannot be a lib -> bin
// require: the published payload ships every `packages/ctm/lib/**` module and no `bin/` script,
// and its runtime-closure guard refuses exactly that static relative require. Everything below is
// driven through the injected seams — a scratch "own repository" fixture and an injected spawner — so
// no case starts a process, reads the real data dir, or touches the box this test runs on.
describe('scheduleFleetIdleRestart (the fleet run\'s launcher)', () => {
  const TMP = [];
  after(() => {
    for (const dir of TMP) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        /* expected: best-effort scratch cleanup (a busy handle on a slow filesystem) */
      }
    }
  });

  function mkTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    TMP.push(dir);
    return dir;
  }

  /**
   * A scratch checkout that is its OWN main worktree: `.git` is a DIRECTORY (which is what
   * `lib/fleet-update.js#mainWorktreeOf` calls one) and its entry-script directory carries the
   * resolver's probe file, so the launcher accepts it as "the repository I ship in". `helper: false`
   * models the published payload, which ships the directory but not its `fleet-apply.js`.
   */
  function mkOwnCheckout({ helper = true } = {}) {
    const root = fs.realpathSync(mkTmpDir('fleet-own-'));
    fs.mkdirSync(path.join(root, '.git'));
    const binDir = path.join(root, binDirName(__dirname));
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'node-bin.sh'), '#!/bin/sh\n');
    if (helper) fs.writeFileSync(path.join(binDir, 'fleet-apply.js'), '// the detached helper\n');
    return root;
  }

  const env = (dataDir) => ({ CTM_DATA_DIR: dataDir, CTM_PORT: '39999' });
  const SHA = 'c'.repeat(40);
  const runGitSha = (sha) => async () => sha;

  function spy() {
    const spawned = [];
    const spawner = async (mode) => { spawned.push(mode); return { unit: null, pid: 1234 }; };
    return { spawned, spawner };
  }

  test('no CTM environment / a dev-* instance is refused, and nothing is spawned', async () => {
    for (const [label, pin, reason] of [
      ['no CTM_DATA_DIR', { CTM_PORT: '39999' }, 'no_env'],
      ['no CTM_PORT', { CTM_DATA_DIR: '/tmp/whatever' }, 'no_env'],
      ['a dev instance', { CTM_DATA_DIR: '/tmp/whatever', CTM_PORT: '39999', CTM_INSTANCE_TAG: 'dev-abc' }, 'dev_instance'],
    ]) {
      const { spawned, spawner } = spy();
      // eslint-disable-next-line no-await-in-loop -- three one-shot guards, asserted in turn
      const result = await fleetUpdate.scheduleFleetIdleRestart({ repoPaths: [], env: pin, spawner });
      assert.deepStrictEqual(result, { status: 'refused', reason }, label);
      assert.deepStrictEqual(spawned, [], `${label}: nothing may be launched`);
    }
  });

  test('a walk over other checkouts is foreign_repo: nothing is spawned', async () => {
    const mine = mkOwnCheckout();
    const { spawned, spawner } = spy();
    const result = await fleetUpdate.scheduleFleetIdleRestart({
      repoPaths: [mkTmpDir('fleet-foreign-'), path.join(os.tmpdir(), 'no-such-checkout-here')],
      env: env(mkTmpDir('fleet-data-')),
      repoRoot: mine,
      runGit: runGitSha(SHA),
      spawner,
    });
    assert.deepStrictEqual(result, { status: 'refused', reason: 'foreign_repo' });
    assert.deepStrictEqual(spawned, []);
  });

  test('a checkout with no helper (the published payload), or no entry-script dir at all, is no_helper', async () => {
    const payloadLike = mkOwnCheckout({ helper: false });
    const { spawned, spawner } = spy();
    const result = await fleetUpdate.scheduleFleetIdleRestart({
      repoPaths: [payloadLike], env: env(mkTmpDir('fleet-data-')), repoRoot: payloadLike,
      runGit: runGitSha(SHA), spawner,
    });
    assert.deepStrictEqual(result, { status: 'refused', reason: 'no_helper' });

    const bare = fs.realpathSync(mkTmpDir('fleet-bare-'));
    fs.mkdirSync(path.join(bare, '.git'));
    const bareResult = await fleetUpdate.scheduleFleetIdleRestart({
      repoPaths: [bare], env: env(mkTmpDir('fleet-data-')), repoRoot: bare, runGit: runGitSha(SHA), spawner,
    });
    assert.deepStrictEqual(bareResult, { status: 'refused', reason: 'no_helper' });
    assert.deepStrictEqual(spawned, [], 'neither refusal started a process');
  });

  test('a core checkout whose HEAD cannot be read is no_core_build, never a launch', async () => {
    const mine = mkOwnCheckout();
    const { spawned, spawner } = spy();
    const result = await fleetUpdate.scheduleFleetIdleRestart({
      repoPaths: [mine], env: env(mkTmpDir('fleet-data-')), repoRoot: mine,
      runGit: async () => '', spawner,
    });
    assert.deepStrictEqual(result, { status: 'refused', reason: 'no_core_build' });
    assert.deepStrictEqual(spawned, []);
  });

  test('the happy path launches the mode flag through the one launcher, clearing the stale verdict first', async () => {
    const mine = mkOwnCheckout();
    const dataDir = mkTmpDir('fleet-data-');
    const { spawned, spawner } = spy();
    // A previous run's verdict: its ABSENCE is what makes "the parent returned first" observable.
    const stale = fleetUpdate.fleetRestartVerdictPath(dataDir);
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, '{"contract":1,"status":"confirmed"}\n');

    const result = await fleetUpdate.scheduleFleetIdleRestart({
      repoPaths: [mine], env: env(dataDir), repoRoot: mine, runGit: runGitSha(SHA), spawner,
    });

    assert.deepStrictEqual(spawned, [fleetUpdate.IDLE_RESTART_FLAG], 'the mode flag is the positional tail');
    assert.deepStrictEqual(result, { status: 'scheduled', reason: null, unit: null, pid: 1234, verdictFile: stale });
    assert.strictEqual(fs.existsSync(stale), false, 'the stale verdict was cleared before the launch');
  });

  test('a launcher that throws is a refused restart, never a throw into the walk', async () => {
    const mine = mkOwnCheckout();
    const result = await fleetUpdate.scheduleFleetIdleRestart({
      repoPaths: [mine], env: env(mkTmpDir('fleet-data-')), repoRoot: mine, runGit: runGitSha(SHA),
      spawner: () => { throw new Error('EACCES'); },
    });
    assert.deepStrictEqual(result, { status: 'refused', reason: 'spawn_failed' });
  });

  test('the ONE detached launcher spells the mode flag as the positional tail — never as a sha', async () => {
    const mine = mkOwnCheckout();
    const dataDir = mkTmpDir('fleet-data-');
    const spawned = [];
    // The real launcher's own seam, so the argv is the product's and no process is started.
    const spawnImpl = (cmd, argv) => { spawned.push([cmd, argv]); return { unref() { /* detached */ } }; };
    await fleetUpdate._spawnFleetApplyDetached(fleetUpdate.IDLE_RESTART_FLAG, {
      repoRoot: mine, dataDir, port: '39999', platform: 'darwin', env: {}, spawnImpl,
    });
    const script = path.join(mine, binDirName(__dirname), 'fleet-apply.js');
    assert.deepStrictEqual(spawned, [[process.execPath, [script, '--idle-restart']]]);
    assert.ok(
      fs.existsSync(path.join(dataDir, 'fleet', 'apply-idle-restart.log')),
      'the launch log is named after the mode, not a sha slice',
    );
  });
});

// --- the machine-local list: absence, `~`, refusals ----------------------------------------------

describe('fleet config (<dataDir>/fleet-sync.json)', () => {
  test('an absent file means the list is the repo of the cwd alone (today\'s `land sync`)', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const dataDir = mkTmp('fleet-data-'); // no fleet-sync.json written

    const scripted = scriptedSync([ok('in_sync', { tip: 'a'.repeat(40) })]);
    const result = await fleet.runFleetSync({ cwd: a.repo, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly });

    assert.strictEqual(result.code, 0);
    assert.deepEqual(result.payload.repos.map((row) => row.path), [a.repo]);
    assert.deepEqual(scripted.calls.map((call) => call.repo), [a.repo]);
    assert.strictEqual(await fleet.readFleetRepos({ dataDir }), null);
  });

  test('`~` expands to the home directory; a relative path is refused by name', async () => {
    assert.strictEqual(fleet.expandHome('~/ws/core-repo', '/home/example'), path.join('/home/example', 'ws/core-repo'));
    assert.strictEqual(fleet.expandHome('~', '/home/example'), '/home/example');
    assert.strictEqual(fleet.expandHome('/abs/x', '/home/example'), '/abs/x');

    const relative = await fleet.preflightRepo({ path: 'ws/core-repo' });
    assert.equal(relative.ok, false);
    assert.equal(relative.reason, 'relative_path');
  });

  test('a missing path / a non-repository are `absent` (reported), a wrong branch is a failure that stops', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const plainDir = path.join(world, 'plain');
    fs.mkdirSync(plainDir);
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [
      { path: path.join(world, 'gone') },
      { path: plainDir },
      { path: a.repo },
    ]);

    assert.equal((await fleet.preflightRepo({ path: path.join(world, 'gone') })).reason, 'path_missing');
    assert.equal((await fleet.preflightRepo({ path: plainDir })).reason, 'not_a_git_repo');

    // A checkout this machine does not have is a REPORT, not a failure — the walk carries on.
    const scripted = scriptedSync([ok('in_sync')]);
    const result = await fleet.runFleetSync({ cwd: world, dataDir, opts: opts(), syncRepo: scripted.run, withPullOnly: syncCli.withPullOnly });
    assert.strictEqual(result.code, 0);
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['absent', 'absent', 'in_sync']);
    assert.deepEqual(result.payload.repos.slice(0, 2).map((row) => row.reason), ['path_missing', 'not_a_git_repo']);
    assert.equal(scripted.calls.length, 1, 'the real checkout still ran');

    // A checkout on another branch is a CONFIGURATION fault, not an absence: it stops the walk.
    a.git('checkout', '-q', '-b', 'side');
    const branch = await fleet.preflightRepo({ path: a.repo });
    assert.equal(branch.ok, false);
    assert.equal(branch.reason, 'branch_mismatch');
    const stopped = await fleet.runFleetSync({ cwd: world, dataDir, opts: opts(), syncRepo: scriptedSync([ok('in_sync')]).run, withPullOnly: syncCli.withPullOnly });
    assert.strictEqual(stopped.code, 1);
    assert.equal(stopped.payload.repos[2].verdict, 'failed');
    assert.equal(stopped.payload.repos[2].reason, 'branch_mismatch');
    a.git('checkout', '-q', 'main');
  });

  test('a malformed list is a typed refusal, not a silent cwd-only run', async () => {
    const dataDir = mkTmp('fleet-data-');
    const injected = { syncRepo: async () => ok('in_sync'), withPullOnly: (b) => b };
    fs.writeFileSync(fleet.fleetConfigPath(dataDir), '{ not json');
    await assert.rejects(
      () => fleet.runFleetSync({ cwd: dataDir, dataDir, opts: opts(), ...injected }),
      (error) => error.code === 'fleet_config_invalid',
    );

    fs.writeFileSync(fleet.fleetConfigPath(dataDir), '{ "repos": [] }');
    await assert.rejects(
      () => fleet.runFleetSync({ cwd: dataDir, dataDir, opts: opts(), ...injected }),
      (error) => error.code === 'fleet_config_invalid',
    );
  });
});

// --- real repositories through the real CLI verb -------------------------------------------------

describe('land sync --fleet against real repositories', () => {
  test('the CLI spec carries the flag (the dispatcher switches on it)', () => {
    assert.ok(land.FLAG_SPECS.sync.bool.includes('fleet'), '--fleet is a sync flag');
    assert.ok(land.FLAG_SPECS.sync.bool.includes('no-restart'), '--no-restart is a sync flag');
    assert.ok(land.FLAG_SPECS.sync.bool.includes('restart-now'), '--restart-now is a sync flag (urgent restart)');
    assert.match(land.USAGE, /land sync \[--wait\] \[--pull-only\] \[--no-restart\] \[--restart-now\] \[--json\] \[--fleet\]/);
  });

  test('two in-sync repos: exit 0, one JSON object, both reported in order', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const b = mkRepo(world, 'private');
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }, { path: b.repo, push: false }]);

    const result = await runFleet(a.repo, ['--fleet', '--json'], { dataDir });
    assert.strictEqual(result.code, 0, result.progress.join('\n'));
    assert.strictEqual(result.payload.contract, 1);
    assert.strictEqual(result.payload.verdict, 'in_sync');
    assert.deepEqual(result.payload.repos.map((row) => row.path), [a.repo, b.repo]);
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['in_sync', 'in_sync']);
    assert.deepEqual(result.payload.repos.map((row) => row.remote), ['origin', 'origin']);

    const text = await runFleet(a.repo, ['--fleet'], { dataDir });
    assert.strictEqual(text.code, 0, text.progress.join('\n'));
    // The text form is ONE write of newline-joined lines (cmdFleetSync), exactly as the CLI prints it.
    assert.deepEqual(text.lines.join('\n').split('\n'), [
      `${a.repo}: sync: in_sync (origin/main)`,
      `${b.repo}: sync: in_sync (origin/main)`,
      'fleet: in_sync (2 repos, in order)',
      'restart: skipped (no_move)',
    ]);
  });

  test('a repo that is behind is pulled, and a scratch repo never launches a restart helper', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const before = a.git('rev-parse', 'main').trim();
    const mover = path.join(world, 'mover');
    gitIn(world)('clone', '-q', a.origin, mover);
    fs.writeFileSync(path.join(mover, 'other.txt'), 'from the other box\n');
    const move = gitIn(mover);
    move('config', 'user.name', 'Fleet Sync Test');
    move('config', 'user.email', 'fleet-sync-test@example.invalid');
    move('add', '-A');
    move('commit', '-qm', 'mover: move on');
    move('push', '-q', 'origin', 'main');

    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }]);

    const result = await runFleet(a.repo, ['--fleet', '--json'], { dataDir, env: { CTM_PORT: '39999' } });
    assert.strictEqual(result.code, 0, result.progress.join('\n'));
    const row = result.payload.repos[0];
    assert.strictEqual(row.verdict, 'pulled');
    assert.strictEqual(row.from, before, 'the move is reported from the tip the repo was on');
    // The local tip moved, so a restart WAS decided — but this scratch world is not the repository
    // CTM ships from, so the launcher refuses (`foreign_repo`) before any process exists. Nothing was
    // spawned and no helper state was written.
    assert.equal(result.payload.restart.status, 'refused');
    assert.equal(result.payload.restart.reason, 'foreign_repo', 'a scratch repo is refused, not restarted');
    assert.equal(fs.existsSync(path.join(dataDir, 'fleet')), false, 'no fleet apply state was written');
    assert.equal(fs.existsSync(path.join(dataDir, 'fleet-sync')), false, 'no restart helper directory was created');
    assert.strictEqual(a.git('rev-parse', 'HEAD').trim(), row.tip, 'the checkout is on the pulled sha');
  });

  test('`push: false` is the pull-only mode: a local-only commit is reported `ahead`, never pushed', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const b = mkRepo(world, 'private');
    fs.writeFileSync(path.join(a.repo, 'local.txt'), 'local work\n');
    a.git('add', '-A');
    a.git('commit', '-qm', 'core: local commit');
    const before = b.git('rev-parse', 'main').trim();
    const originBefore = gitIn(b.origin)('rev-parse', 'main').trim();
    const dataDir = mkTmp('fleet-data-');
    writeFleetConfig(dataDir, [{ path: a.repo }, { path: b.repo, push: false }]);

    const result = await runFleet(a.repo, ['--fleet', '--json'], { dataDir });
    assert.strictEqual(result.code, 0, result.progress.join('\n'));
    assert.deepEqual(result.payload.repos.map((row) => row.verdict), ['pushed', 'in_sync']);
    assert.notStrictEqual(gitIn(a.origin)('rev-parse', 'main').trim(), before, 'the first repo pushed');
    assert.strictEqual(gitIn(b.origin)('rev-parse', 'main').trim(), originBefore, 'the pull-only repo pushed nothing');

    // The same repo with `push: false` and a local commit: pull-only answers `ahead` (exit 1), so the
    // walk stops there and reports it — nothing is pushed. (The first repo is level with origin by now,
    // because the run above pushed it.)
    fs.writeFileSync(path.join(b.repo, 'local.txt'), 'local work\n');
    b.git('add', '-A');
    b.git('commit', '-qm', 'private: local commit');
    const localHead = b.git('rev-parse', 'main').trim();

    const denied = await runFleet(b.repo, ['--fleet', '--json'], { dataDir });
    assert.strictEqual(denied.code, 1);
    assert.strictEqual(denied.payload.verdict, 'failed');
    assert.deepEqual(denied.payload.repos.map((row) => row.verdict), ['in_sync', 'ahead']);
    assert.strictEqual(gitIn(b.origin)('rev-parse', 'main').trim(), originBefore, 'still nothing pushed');
    assert.strictEqual(b.git('rev-parse', 'main').trim(), localHead, 'the local commit is untouched');
  });

  test('no list: the walk is today\'s `land sync` for the cwd repo', async () => {
    const world = mkTmp('fleet-world-');
    const a = mkRepo(world, 'core');
    const dataDir = mkTmp('fleet-data-'); // no list

    const result = await runFleet(a.repo, ['--fleet', '--json'], { dataDir });
    assert.strictEqual(result.code, 0, result.progress.join('\n'));
    assert.strictEqual(result.payload.verdict, 'in_sync');
    assert.deepEqual(result.payload.repos.map((row) => row.path), [a.repo]);
    assert.strictEqual(result.payload.repos[0].attempts, 1);
    assert.deepEqual(result.payload.repos[0].remote, 'origin');
    assert.ok(fs.existsSync(fleet.fleetConfigPath(dataDir)) === false, 'the walk wrote no list of its own');
  });
});
