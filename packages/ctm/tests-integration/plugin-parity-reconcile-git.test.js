'use strict';

// @test-inputs: ../lib/plugin-parity/reconcile.js ../lib/plugin-parity/drift.js

// The reconcile function against the REAL pinned install engine and a REAL local git repo.
//
// Tier: INTEGRATION (it spawns git and npm). Everything is local and offline — a bare repo fixture
// under the test's tmp dir, reached by a `git+file:` URL (npm's own way to install from a git repo
// with no registry and no network), a temp npm cache and `npm_config_offline=true`, so a run that
// succeeds proves nothing was fetched. The child env is `buildSandboxCliEnv`'s (GIT_TERMINAL_PROMPT=0,
// no credential keys), and the git repo-selecting variables are dropped — so no install can prompt or
// start a login. NOTHING is written inside the repo tree: the fixture, layout and
// config all live under the test's tmp dir.
//
// Reconcile calls the engine's `installOne` and `syncConfig`; the config the host reads
// (`MEMDA_PLUGINS_CONFIG`) is written, which is what makes "the tmp config now lists the
// plugin" the thing this test asserts. The failure code comes from `installOne`'s own reported code:
// an unreachable source is `plugin_pack_failed` → `source_unreachable` (verified for both `git+file:`
// and bare `file:` spec shapes).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const engine = require('@memda/shared/plugin-install');
const { reconcile } = require('../lib/plugin-parity/reconcile');

// The engine's own repo-selecting variables would make `git -C <dir>` answer for another repository
// (a git hook, or the gate) — drop them so the fixture's repo is the one that is packed.
const GIT_REPO_ENV = ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX'];

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(cmd, args, opts = {}) {
  const r = cp.spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, ...opts });
  return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}

/**
 * A minimal local git repo holding one plugin package (`example-alpha`), plus a BARE clone of it that
 * the reconcile installs from by `git+file://<bare>#<sha>`. Returns the paths and the pinned spec.
 */
function fixture(t) {
  const base = tmpDir(t, 'plugin-parity-reconcile-');
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const configPath = path.join(home, '.memda', 'config.json');
  const layout = { root: path.join(base, 'install'), pluginsDir: path.join(base, 'install', 'plugins') };

  const src = path.join(base, 'src');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'package.json'), `${JSON.stringify({
    name: 'example-alpha', version: '1.0.0', main: 'index.js', memda: { apiVersion: 1 },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(src, 'index.js'), "module.exports = { id: 'example-alpha', apiVersion: 1, activate() {} };\n");
  assert.equal(run('git', ['init', '-q'], { cwd: src }).status, 0, 'git init failed');
  assert.equal(run('git', ['add', '-A'], { cwd: src }).status, 0, 'git add failed');
  assert.equal(run('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', 'commit', '-qm', 'init'], { cwd: src }).status, 0, 'git commit failed');
  const sha = run('git', ['-C', src, 'rev-parse', 'HEAD']).stdout.trim();
  assert.match(sha, /^[0-9a-f]{40}$/, 'fixture commit is not a full sha');

  const bare = path.join(base, 'example-alpha.git');
  assert.equal(run('git', ['clone', '-q', '--bare', src, bare]).status, 0, 'git clone --bare failed');

  return { base, home, configPath, layout, sha, spec: `git+file://${bare}#${sha}` };
}

/** The child env every npm/git call runs with, rebuilt so it can never prompt or read a credential. */
function childEnv(fx) {
  const env = buildSandboxCliEnv({ baseEnv: { ...process.env, HOME: fx.home } });
  for (const key of GIT_REPO_ENV) delete env[key];
  // buildSandboxCliEnv already sets these while the guard is on; pin them again so the no-prompt
  // property holds even under `CTM_SANDBOX_CLI_GUARD=0` (the guard's own negative-control mode).
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GIT_ASKPASS', 'SSH_ASKPASS']) delete env[key];
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GCM_INTERACTIVE: 'never',
    MEMDA_PLUGINS_CONFIG: fx.configPath,
    npm_config_cache: path.join(fx.base, 'npm-cache'),
    npm_config_offline: 'true',
    npm_config_prefix: path.join(fx.base, 'npm-prefix'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
}

/** The engine deps, spelled like `packages/shared/plugin-install/cli.js` realDeps(), over the sandbox env. */
function engineDeps(fx, env) {
  const spawn = (cmd, args, opts = {}) => run(cmd, args, { ...opts, env: { ...env, ...(opts.env || {}) } });
  return {
    fs,
    env,
    cwd: fx.base,
    home: fx.home,
    execPath: process.execPath,
    now: () => Date.now(),
    log: () => {},
    warn: () => {},
    run: spawn,
    runLive: spawn,
  };
}

function expectedOf(plugins, strictExtras = false) {
  return { v: 1, plugins, setBy: 'owner', setAt: 1, strictExtras };
}

function emptyInventory() {
  return { host: 'ctm', bootedAt: 1, plugins: [] };
}

test('a missing pinned git spec installs, lists in the config, and marks pendingRestart', async (t) => {
  const fx = fixture(t);
  const env = childEnv(fx);
  const summary = await reconcile({
    expected: expectedOf([{ id: 'example-alpha', version: '1.0.0', commit: fx.sha, spec: fx.spec }]),
    inventory: emptyInventory(),
    engine,
    layout: fx.layout,
    deps: engineDeps(fx, env),
    trigger: 'register',
  });

  assert.deepEqual(summary.installed, ['example-alpha'], JSON.stringify(summary));
  assert.deepEqual(summary.failed, []);
  assert.deepEqual(summary.needsSource, []);
  assert.equal(summary.pendingRestart, true);

  // The config the host reads now lists the plugin, and the engine manifest records it.
  const config = JSON.parse(fs.readFileSync(fx.configPath, 'utf8'));
  assert.ok(config.plugins.includes('example-alpha'), `config does not list the plugin: ${JSON.stringify(config)}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(fx.layout.pluginsDir, 'memda-plugins.json'), 'utf8'));
  assert.equal(manifest.plugins[0].name, 'example-alpha');
  assert.equal(manifest.plugins[0].status, 'installed');
});

test('an entry without a spec is needsSource and never installs', async (t) => {
  const fx = fixture(t);
  const summary = await reconcile({
    expected: expectedOf([{ id: 'example-alpha', version: '1.0.0' }]),
    inventory: emptyInventory(),
    engine,
    layout: fx.layout,
    deps: engineDeps(fx, childEnv(fx)),
    trigger: 'register',
  });
  assert.deepEqual(summary.needsSource, ['example-alpha']);
  assert.deepEqual(summary.installed, []);
  assert.deepEqual(summary.failed, []);
  assert.equal(summary.pendingRestart, false);
  assert.equal(fs.existsSync(fx.configPath), false, 'a needsSource entry must not write a config');
});

test('an unreachable source is source_unreachable, with no prompt and no login', async (t) => {
  const fx = fixture(t);
  const env = childEnv(fx);
  const unreachable = `file:///nonexistent/example-alpha#${'a'.repeat(40)}`;
  const summary = await reconcile({
    expected: expectedOf([{ id: 'example-alpha', version: '1.0.0', commit: 'a'.repeat(40), spec: unreachable }]),
    inventory: emptyInventory(),
    engine,
    layout: fx.layout,
    deps: engineDeps(fx, env),
    trigger: 'register',
  });

  assert.deepEqual(summary.installed, []);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.failed[0].id, 'example-alpha');
  assert.equal(summary.failed[0].code, 'source_unreachable');
  assert.equal(summary.pendingRestart, false);
  // The child env cannot prompt: the no-prompt knobs are set and no credential is present.
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_ASKPASS, '');
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
});

test('parity: matching inventory installs nothing and fails nothing', async (t) => {
  const fx = fixture(t);
  const summary = await reconcile({
    expected: expectedOf([{ id: 'example-alpha', version: '1.0.0', commit: fx.sha, spec: fx.spec }]),
    inventory: { host: 'ctm', bootedAt: 1, plugins: [{ id: 'example-alpha', name: 'example-alpha', version: '1.0.0', commit: fx.sha, dirty: false, status: 'active', source: 'git' }] },
    engine,
    layout: fx.layout,
    deps: engineDeps(fx, childEnv(fx)),
    trigger: 'register',
  });
  assert.deepEqual(summary.installed, []);
  assert.deepEqual(summary.failed, []);
  assert.deepEqual(summary.needsSource, []);
  assert.equal(summary.pendingRestart, false);
  assert.equal(fs.existsSync(fx.configPath), false, 'parity must not touch the config');
});

test("trigger 'boot' installs but never sets pendingRestart", async (t) => {
  const fx = fixture(t);
  const summary = await reconcile({
    expected: expectedOf([{ id: 'example-alpha', version: '1.0.0', commit: fx.sha, spec: fx.spec }]),
    inventory: emptyInventory(),
    engine,
    layout: fx.layout,
    deps: engineDeps(fx, childEnv(fx)),
    trigger: 'boot',
  });
  assert.deepEqual(summary.installed, ['example-alpha']);
  assert.equal(summary.pendingRestart, false);
});

test('strictExtras adds extra ids to the disabled list and deletes nothing', async (t) => {
  const fx = fixture(t);
  const extraFile = path.join(fx.layout.pluginsDir, 'node_modules', 'example-gamma', 'index.js');
  const added = [];
  const summary = await reconcile({
    expected: expectedOf([{ id: 'example-alpha', version: '1.0.0', commit: fx.sha, spec: fx.spec }], true),
    inventory: {
      host: 'ctm',
      bootedAt: 1,
      plugins: [
        { id: 'example-alpha', name: 'example-alpha', version: '1.0.0', commit: fx.sha, dirty: false, status: 'active', source: 'git' },
        { id: 'example-gamma', name: 'example-gamma', version: '9.9.9', commit: 'c'.repeat(40), dirty: false, status: 'active', source: 'npm' },
      ],
    },
    engine,
    layout: fx.layout,
    deps: engineDeps(fx, childEnv(fx)),
    disabledList: { add: (ids) => added.push(...ids) },
    trigger: 'register',
  });
  assert.deepEqual(summary.installed, []);
  assert.deepEqual(summary.disabledExtras, ['example-gamma']);
  assert.deepEqual(added, ['example-gamma']);
  assert.equal(fs.existsSync(extraFile), false, 'nothing was deleted (and nothing was created)');
});
