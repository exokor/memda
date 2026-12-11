'use strict';

// `land sync --fleet --bootstrap`
// — the ONE command that gives a machine every repo it should carry.
//
// Tier: integration — it drives the REAL CLI (`packages/ctm/bin/land.js`) as a child process against
// scratch bare remotes under os.tmpdir(), with a scratch HOME, data dir and XDG config dir. Nothing
// here reaches the network: every "remote" is a local bare repository, and the fixture repos carry no
// `package-lock.json`, so the `npm ci` step never runs and no registry is touched.
//
// The restart must never fire (the walk would otherwise reap this very test's cgroup): the child env
// carries no `CTM_DATA_DIR`/`CTM_PORT`, so `lib/restart-guard.js#restartRefusalReason` answers
// `no_env` before anything is spawned (and a fresh clone moves no local tip, so the schedule is
// `skipped` anyway). Every case asserts the run reported a NON-`scheduled` restart and that no
// `<dataDir>/fleet` helper directory exists.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const CTM_DIR = path.join(__dirname, '..');
const LAND = path.join(CTM_DIR, 'bin', 'land.js');

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Fleet Bootstrap Test',
  GIT_AUTHOR_EMAIL: 'fleet-bootstrap@example.com',
  GIT_COMMITTER_NAME: 'Fleet Bootstrap Test',
  GIT_COMMITTER_EMAIL: 'fleet-bootstrap@example.com',
};

const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: best-effort scratch cleanup under os.tmpdir() */
    }
  }
});

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function write(repo, file, content) {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function git(cwd, args, extra) {
  const res = spawnSync('git', args, {
    cwd,
    env: sanitizedGitEnv({ ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: '/dev/null', ...(extra || {}) }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} in ${cwd} failed: ${res.stderr}`);
  return res.stdout;
}

function gitOut(cwd, args, extra) {
  return git(cwd, args, extra).trim();
}

// The shared landing policy a scratch repo commits, so `land sync` has a target to move. Mirrors the
// real fixture world (tests-integration/landing-sync.test) — no gate, no network remote.
const CTM_JSON = `${JSON.stringify({
  landing: { target: 'main', mode: 'serial', guard: false, gates: [], publish: { remote: 'origin', branch: 'main' } },
}, null, 2)}\n`;

// A committed shell script that installs the pre-commit hook the verify step looks for.
const INSTALL_HOOKS = [
  '#!/bin/sh',
  'set -e',
  'mkdir -p .git/hooks',
  'printf \'#!/bin/sh\\nexit 0\\n\' > .git/hooks/pre-commit',
  'chmod +x .git/hooks/pre-commit',
  '',
].join('\n');

// A committed stub for the core repo's plugin-host CLI. `status --expect <ids...> --json` is the ONE
// invocation the bootstrap verify makes; the two env switches let a case drive the missing/unknown
// answers without a second fixture tree.
const PLUGIN_HOST_CLI = [
  "#!/usr/bin/env node",
  "'use strict';",
  'const args = process.argv.slice(2);',
  "if (args[0] !== 'status') { process.stderr.write('unknown subcommand\\n'); process.exit(2); }",
  'const expect = [];',
  "for (let i = 1; i < args.length; i += 1) { if (args[i] === '--expect') { while (args[i + 1] && !args[i + 1].startsWith('--')) expect.push(args[++i]); } }",
  "if (process.env.FIXTURE_REJECT_EXPECT === '1') { process.stderr.write('unknown option --expect\\n'); process.exit(2); }",
  "const missing = process.env.FIXTURE_EXPECT_MISSING === '1' ? expect : [];",
  "process.stdout.write(JSON.stringify({ status: missing.length ? 'missing' : 'ok', expect, missing }) + '\\n');",
  'process.exit(missing.length ? 3 : 0);',
  '',
].join('\n');

/**
 * Build a bare "remote" from a tree of files, on branch `main`. Returns the bare repo path; the
 * bootstrap clones it into the manifest's `path`.
 */
function makeBareRemote(dir, name, files) {
  const seed = path.join(dir, `seed-${name}`);
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ['init', '-q', '-b', 'main']);
  git(seed, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  git(seed, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  for (const [file, content] of Object.entries(files)) write(seed, file, content);
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-qm', `seed ${name}`]);
  const bare = path.join(dir, `${name}.git`);
  git(dir, ['clone', '-q', '--bare', seed, bare]);
  git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  return bare;
}

/** A fresh scratch machine: HOME, data dir, XDG config dir, profile log — all in their own temp dir. */
function mkMachine() {
  const dir = mkTmp('fleet-bootstrap-');
  const machine = {
    dir,
    home: path.join(dir, 'home'),
    dataDir: path.join(dir, 'data'),
    xdg: path.join(dir, 'xdg'),
    profileLog: path.join(dir, 'profile-applied.log'),
    manifest: path.join(dir, 'manifest.json'),
  };
  for (const sub of ['home', 'dataDir', 'xdg']) fs.mkdirSync(machine[sub], { recursive: true });

  // A no-op policy command writes here; a profile command records its argument here.
  const policyScript = [
    '#!/bin/sh',
    'set -e',
    'mkdir -p "$XDG_CONFIG_HOME/ctm-memda/privacy"',
    'printf \'{"policy":"fixture"}\\n\' > "$XDG_CONFIG_HOME/ctm-memda/privacy/test.json"',
    '',
  ].join('\n');
  const profileScript = ['#!/bin/sh', `printf '%s\\n' "$1" >> ${JSON.stringify(machine.profileLog)}`, ''].join('\n');

  machine.coreBare = makeBareRemote(dir, 'core-repo', {
    '.ctm.json': CTM_JSON,
    'tools/install-hooks.sh': INSTALL_HOOKS,
    'packages/shared/plugin-host/cli.js': PLUGIN_HOST_CLI,
  });
  machine.pluginBare = makeBareRemote(dir, 'plugin-repo', {
    '.ctm.json': CTM_JSON,
    'install-hooks.sh': INSTALL_HOOKS,
    'install-policy.sh': policyScript,
    'tools/apply-profile.sh': profileScript,
    'profiles/acme.txt': 'a profile a plugin repo carries\n',
  });
  return machine;
}

/** The env the real CLI runs with: a scratch machine, no CTM, no restart, no network. */
function machineEnv(machine, extra) {
  const env = sanitizedGitEnv({
    ...process.env,
    HOME: machine.home,
    MEMDA_DATA_DIR: machine.dataDir,
    // tests/env-guard.js (preloaded into every spawned node via NODE_OPTIONS) rewrites CTM_DATA_DIR
    // to a private dir unless this var names the exact path it should honour — and the walk writes
    // its data-dir manifest through CTM_DATA_DIR. Point it at THIS machine's scratch data dir.
    CTM_TEST_CHILD_DATA_DIR: machine.dataDir,
    XDG_CONFIG_HOME: machine.xdg,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...IDENTITY,
    // A dead loopback port: the trust snapshot read (bootstrap reads it like every verb) refuses at
    // once, so enforcement stays OFF and no real CTM on 3456 is ever dialled.
    CTM_API_BASE_URL: 'http://127.0.0.1:1',
    // Never ask the host's user manager for a unit, and never let a detached child outlive the test.
    INVOCATION_ID: '',
    CTM_TEST_PARENT_WATCHDOG_MS: '3600000',
    LAND_FIRST: '0',
    LAND_WARM: '0',
    ...(extra || {}),
  });
  // The restart guard's own two vars must be ABSENT: their presence is what would let a schedule fire.
  for (const key of ['CTM_DATA_DIR', 'CTM_PORT', 'CTM_INSTANCE_TAG', 'CTM_INSTANCE_ID', 'CTM_PROCESS_ROLE', 'MEMDA_API_TOKEN']) delete env[key];
  return env;
}

function runLand(machine, args, extra) {
  const res = spawnSync(process.execPath, [LAND, ...args], {
    cwd: machine.dir,
    env: machineEnv(machine, extra),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120000,
  });
  assert.notStrictEqual(res.status, null, `land ${args.join(' ')} did not finish: ${res.error && res.error.message}`);
  let payload = null;
  const line = String(res.stdout || '').trim().split('\n').filter(Boolean).pop();
  if (line) {
    try {
      payload = JSON.parse(line);
    } catch (error) {
      payload = null;
    }
  }
  return { code: res.status, payload, stdout: res.stdout, stderr: res.stderr };
}

function writeManifest(machine, repos) {
  fs.writeFileSync(machine.manifest, `${JSON.stringify({ repos }, null, 2)}\n`);
}

/** No walk may have launched a helper: the restart is never `scheduled`, and no fleet dir was made. */
function assertNoRestart(machine, payload) {
  assert.ok(payload && payload.restart, 'the run reports a restart verdict');
  assert.notStrictEqual(payload.restart.status, 'scheduled', `a scratch machine must not restart: ${JSON.stringify(payload.restart)}`);
  const fleetDir = path.join(machine.dataDir, 'fleet');
  assert.strictEqual(fs.existsSync(fleetDir), false, 'no fleet-apply helper directory was created');
}

describe('land sync --fleet --bootstrap', () => {
  test('one run clones, installs hooks, writes policy and applies the profile; the second is idempotent', () => {
    const machine = mkMachine();
    const core = path.join(machine.dir, 'ws', 'core-repo');
    const plugin = path.join(machine.dir, 'ws', 'plugin-repo');
    writeManifest(machine, [
      { path: core, url: machine.coreBare, branch: 'main', role: 'core', hooks: 'bash tools/install-hooks.sh', expectPlugins: ['acme-plugin'], trust: 'owner' },
      {
        path: plugin,
        url: machine.pluginBare,
        branch: 'main',
        role: 'plugins',
        hooks: 'bash install-hooks.sh',
        policy: 'bash install-policy.sh',
        profiles: ['profiles/acme.txt'],
        profileCommand: 'bash tools/apply-profile.sh {profile}',
      },
    ]);

    const first = runLand(machine, ['sync', '--fleet', '--bootstrap', '--manifest', machine.manifest, '--json']);
    assert.strictEqual(first.code, 0, `${first.stdout}\n${first.stderr}`);
    assert.strictEqual(first.payload.verdict, 'synced', JSON.stringify(first.payload));
    assert.deepStrictEqual(first.payload.repos.map((row) => row.verdict), ['cloned', 'cloned']);

    // The manifest was copied into the machine's data dir.
    assert.ok(fs.existsSync(path.join(machine.dataDir, 'fleet-sync.json')), 'the manifest was installed into the data dir');

    // Both repos were cloned at main and both hooks installed.
    for (const repo of [core, plugin]) {
      assert.strictEqual(gitOut(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
      const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
      assert.ok(fs.existsSync(hook), `pre-commit hook installed in ${repo}`);
      assert.match(fs.readFileSync(hook, 'utf8'), /exit 0/);
    }

    // The plugin repo's policy ran (core never names what it writes), and the profile was applied with
    // the absolute path.
    const policyFile = path.join(machine.xdg, 'ctm-memda', 'privacy', 'test.json');
    assert.ok(fs.existsSync(policyFile), 'the policy command wrote its private file');
    const applied = fs.readFileSync(machine.profileLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.deepStrictEqual(applied, [path.join(plugin, 'profiles', 'acme.txt')]);

    // Verify passed: hooks present, plugins present through the core repo's CLI.
    assert.deepStrictEqual(first.payload.verify.failures, []);
    assert.deepStrictEqual(first.payload.verify.plugins, { status: 'present', expect: ['acme-plugin'] });

    assertNoRestart(machine, first.payload);

    // SECOND RUN: idempotent — no clone, exit 0, nothing re-done.
    const second = runLand(machine, ['sync', '--fleet', '--bootstrap', '--manifest', machine.manifest, '--json']);
    assert.strictEqual(second.code, 0, `${second.stdout}\n${second.stderr}`);
    for (const row of second.payload.repos) {
      assert.notStrictEqual(row.verdict, 'cloned', 'the second run re-cloned a repo');
      const steps = (row.steps || []).map((step) => step.step);
      assert.ok(!steps.includes('clone'), `the second run re-cloned ${row.path}`);
    }
    // The profile log gained exactly one more line (the same absolute path), never a second clone.
    const appliedAgain = fs.readFileSync(machine.profileLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.deepStrictEqual(appliedAgain, [
      path.join(plugin, 'profiles', 'acme.txt'),
      path.join(plugin, 'profiles', 'acme.txt'),
    ]);
    assert.deepStrictEqual(second.payload.verify.failures, []);
    assertNoRestart(machine, second.payload);
  });

  test('--manifest refuses a DIFFERENT existing manifest (fleet_config_exists)', () => {
    const machine = mkMachine();
    writeManifest(machine, [
      { path: path.join(machine.dir, 'ws', 'core-repo'), url: machine.coreBare, branch: 'main', role: 'core' },
    ]);
    const installed = path.join(machine.dataDir, 'fleet-sync.json');
    fs.mkdirSync(machine.dataDir, { recursive: true });
    fs.writeFileSync(installed, JSON.stringify({ repos: [{ path: '/somewhere/else' }] }));

    const res = runLand(machine, ['sync', '--fleet', '--bootstrap', '--manifest', machine.manifest, '--json']);
    assert.strictEqual(res.code, 1, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.payload.error.code, 'fleet_config_exists');
    assert.strictEqual(JSON.parse(fs.readFileSync(installed, 'utf8')).repos[0].path, '/somewhere/else', 'the existing list was left untouched');
  });

  test('expectPlugins missing -> verify exit 3 names plugins_missing', () => {
    const machine = mkMachine();
    const core = path.join(machine.dir, 'ws', 'core-repo');
    writeManifest(machine, [
      { path: core, url: machine.coreBare, branch: 'main', role: 'core', hooks: 'bash tools/install-hooks.sh', expectPlugins: ['acme-plugin'] },
    ]);
    const res = runLand(machine, ['sync', '--fleet', '--bootstrap', '--manifest', machine.manifest, '--json'], { FIXTURE_EXPECT_MISSING: '1' });
    assert.strictEqual(res.code, 3, `${res.stdout}\n${res.stderr}`);
    assert.deepStrictEqual(res.payload.verify.plugins, { status: 'missing', expect: ['acme-plugin'] });
    assert.ok(res.payload.verify.failures.some((failure) => failure.reason === 'plugins_missing'));
  });

  test('a plugin-host CLI that rejects --expect reads as unmeasured and still exits 3', () => {
    const machine = mkMachine();
    const core = path.join(machine.dir, 'ws', 'core-repo');
    writeManifest(machine, [
      { path: core, url: machine.coreBare, branch: 'main', role: 'core', hooks: 'bash tools/install-hooks.sh', expectPlugins: ['acme-plugin'] },
    ]);
    const res = runLand(machine, ['sync', '--fleet', '--bootstrap', '--manifest', machine.manifest, '--json'], { FIXTURE_REJECT_EXPECT: '1' });
    assert.strictEqual(res.code, 3, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.payload.verify.plugins.status, 'unmeasured');
  });
});

describe('bootstrap branch rule', () => {
  test('a dirty tree on the wrong branch is refused branch_mismatch_dirty and left byte-identical', () => {
    const machine = mkMachine();
    const repo = path.join(machine.dir, 'ws', 'wrong-branch');
    git(machine.dir, ['clone', '-q', machine.coreBare, repo]);
    git(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    git(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    // A dirty edit on main, while the manifest declares `release`.
    write(repo, 'dirty.txt', 'uncommitted work\n');
    const before = {
      head: gitOut(repo, ['rev-parse', 'HEAD']),
      branch: gitOut(repo, ['rev-parse', '--abbrev-ref', 'HEAD']),
      status: gitOut(repo, ['status', '--porcelain']),
      dirty: fs.readFileSync(path.join(repo, 'dirty.txt'), 'utf8'),
    };

    writeManifest(machine, [{ path: repo, url: machine.coreBare, branch: 'release' }]);
    const res = runLand(machine, ['sync', '--fleet', '--bootstrap', '--manifest', machine.manifest, '--json']);
    assert.strictEqual(res.code, 1, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.payload.verdict, 'failed');
    assert.strictEqual(res.payload.repos[0].reason, 'branch_mismatch_dirty');
    assert.match(res.payload.repos[0].detail, /uncommitted changes/);

    // Byte-identical: same HEAD, same branch, same porcelain, same file bytes.
    assert.strictEqual(gitOut(repo, ['rev-parse', 'HEAD']), before.head);
    assert.strictEqual(gitOut(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), before.branch);
    assert.strictEqual(gitOut(repo, ['status', '--porcelain']), before.status);
    assert.strictEqual(fs.readFileSync(path.join(repo, 'dirty.txt'), 'utf8'), before.dirty);
    assertNoRestart(machine, res.payload);
  });

  test('a clean tree on another branch is switched and reported branch_switched', () => {
    const machine = mkMachine();
    const repo = path.join(machine.dir, 'ws', 'switch-me');
    git(machine.dir, ['clone', '-q', machine.coreBare, repo]);
    git(repo, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
    git(repo, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
    // A local `release` branch at main, checked out as `main`: a clean switch is possible.
    git(repo, ['branch', 'release']);

    writeManifest(machine, [{ path: repo, url: machine.coreBare, branch: 'release' }]);
    const res = runLand(machine, ['sync', '--fleet', '--bootstrap', '--manifest', machine.manifest, '--json']);
    assert.strictEqual(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(gitOut(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'release');
    assert.strictEqual(res.payload.repos[0].branchSwitched, true);
    assertNoRestart(machine, res.payload);
  });
});

describe('bootstrap verify: hooks', () => {
  test('a hooks command that installs nothing exits 3 and names hooks_missing', () => {
    const machine = mkMachine();
    const repo = path.join(machine.dir, 'ws', 'no-hooks');
    writeManifest(machine, [{ path: repo, url: machine.coreBare, branch: 'main', hooks: 'true' }]);
    const res = runLand(machine, ['sync', '--fleet', '--bootstrap', '--manifest', machine.manifest, '--json']);
    assert.strictEqual(res.code, 3, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.payload.verdict, 'failed_verify');
    assert.deepStrictEqual(res.payload.verify.failures, [{ path: repo, reason: 'hooks_missing' }]);
    assert.strictEqual(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')), false);
    assertNoRestart(machine, res.payload);
  });
});

describe('bootstrap dry run', () => {
  test('--dry-run prints the plan and writes nothing on disk', () => {
    const machine = mkMachine();
    const core = path.join(machine.dir, 'ws', 'dry-core');
    const plugin = path.join(machine.dir, 'ws', 'dry-plugin');
    writeManifest(machine, [
      { path: core, url: machine.coreBare, branch: 'main', role: 'core', hooks: 'bash tools/install-hooks.sh' },
      { path: plugin, url: machine.pluginBare, branch: 'main', role: 'plugins', hooks: 'bash install-hooks.sh', policy: 'bash install-policy.sh', profiles: ['profiles/acme.txt'], profileCommand: 'bash tools/apply-profile.sh {profile}' },
    ]);

    const res = runLand(machine, ['sync', '--fleet', '--bootstrap', '--dry-run', '--manifest', machine.manifest, '--json']);
    assert.strictEqual(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.strictEqual(res.payload.verdict, 'dry_run');
    assert.deepStrictEqual(res.payload.repos.map((row) => row.verdict), ['planned', 'planned']);
    assert.ok(res.payload.repos[0].plan.some((line) => line.startsWith('clone ')), JSON.stringify(res.payload.repos[0]));

    // NOTHING on disk: no clone, no manifest copy, no hooks, no policy file, no profile record.
    assert.strictEqual(fs.existsSync(core), false, 'a dry run cloned the core repo');
    assert.strictEqual(fs.existsSync(plugin), false, 'a dry run cloned the plugin repo');
    assert.strictEqual(fs.existsSync(path.join(machine.dataDir, 'fleet-sync.json')), false, 'a dry run wrote the manifest');
    assert.strictEqual(fs.existsSync(path.join(machine.xdg, 'ctm-memda', 'privacy', 'test.json')), false, 'a dry run ran the policy');
    assert.strictEqual(fs.existsSync(machine.profileLog), false, 'a dry run applied a profile');
    assert.strictEqual(res.payload.restart.status, 'skipped');
  });
});
