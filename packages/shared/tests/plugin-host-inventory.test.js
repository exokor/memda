'use strict';

// Every loaded plugin record carries the
// git identity of the copy that was loaded (`commit`, `dirty`), and `pluginInventory()` reports the
// path-free Inventory view. Fixtures use only made-up `example-*` ids.

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const host = require('../plugin-host');
const { readGitIdentity, GIT_IDENTITY_TIMEOUT_MS } = require('../plugin-host/inventory');

const silent = { log() {}, warn() {}, error() {} };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-host-inventory-'));
const HOME = path.join(tmp, 'home');
const NO_REPO = path.join(tmp, 'no-repo');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(NO_REPO, { recursive: true });

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// The repo-selecting variables a git hook exports (the pre-commit hook sets GIT_INDEX_FILE). A
// fixture that inherits them makes `git -C <tmp>` answer for the OUTER repository, so every fixture
// call drops them — the same set inventory.js drops from the probe env.
const GIT_REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX'];

// A sandboxed git environment: HOME points at the test tmp dir, no system/global config is read (so
// the developer's ~/.gitconfig can never leak in), identity is supplied per-call with -c, and no call
// can prompt (mirrors the repo rule that no test starts a login). Runs correctly inside a git hook,
// where the parent env carries the repo-selecting variables above.
function gitEnv() {
  const env = {
    ...process.env,
    HOME,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of GIT_REPO_ENV) delete env[key];
  return env;
}

function writePlugin(dir, { name, id, main = 'index.js' }) {
  fs.mkdirSync(path.dirname(path.join(dir, main)), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main, memda: { apiVersion: 1, id } }));
  fs.writeFileSync(path.join(dir, main),
    `module.exports = { id: ${JSON.stringify(id)}, apiVersion: 1, version: '1.0.0', activate() {} };\n`);
  return dir;
}

// Turn `dir` into a clean one-commit git work tree and return its HEAD sha. Every call carries its
// own identity via -c (the sandboxed env reads no global config) and the hook-safe env from gitEnv().
function gitInit(dir) {
  const run = (args) => execFileSync(
    'git',
    ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { stdio: 'pipe', env: gitEnv() },
  );
  run(['init', '-q']);
  run(['add', '-A']);
  run(['commit', '-qm', 'fixture']);
  return run(['rev-parse', 'HEAD']).toString().trim();
}

// Run `fn` with the repo-selecting GIT_* variables removed from the process env, restoring them
// after. The fixture git calls use gitEnv() for this; the test's own loads need it too because the
// production dev-override probe (`readGitRevision`, 01-plugin-error.js) reads `process.env` directly,
// so inside a git hook it would answer for the OUTER repository. That production gap is reported to
// the lead (see the report's open risks) — it is not fixed here because 01-plugin-error.js is not an
// owned file.
function withoutRepoEnv(fn) {
  const saved = {};
  for (const key of GIT_REPO_ENV) { saved[key] = process.env[key]; delete process.env[key]; }
  try {
    return fn();
  } finally {
    for (const key of GIT_REPO_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function load(env, extra = {}) {
  return withoutRepoEnv(() => host.loadPlugins({ force: true, host: 'ctm', env, home: HOME, logger: silent, repoRoot: NO_REPO, ...extra }));
}

const warnOrError = () => host.getDiagnostics().filter((d) => d.level === 'warn' || d.level === 'error');

beforeEach(() => {
  fs.rmSync(path.join(tmp, 'cases'), { recursive: true, force: true });
  host.resetPluginHost();
});
after(() => {
  host.resetPluginHost();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── Bounded, injectable git probe ───────────────────────────────────

test('the git calls are bounded to 2000 ms and disable the terminal prompt', (t) => {
  if (!gitAvailable()) return t.skip('git is not installed');
  const repo = writePlugin(path.join(tmp, 'cases', 'timeout', 'example-alpha'), { name: 'example-alpha', id: 'example-alpha' });
  const sha = gitInit(repo);

  const calls = [];
  const spy = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    return spawnSync(cmd, args, options);
  };
  const identity = readGitIdentity(repo, { spawn: spy });

  assert.deepEqual(identity, { commit: sha, dirty: false });
  assert.equal(calls.length, 2, 'one rev-parse then one status');
  for (const call of calls) {
    assert.equal(call.cmd, 'git');
    assert.equal(call.options.timeout, 2000, 'every git call carries the 2000 ms deadline');
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0', 'git can never prompt');
    assert.ok(call.options.env.HOME, 'the process env is still handed to git');
  }
  assert.equal(GIT_IDENTITY_TIMEOUT_MS, 2000);
});

test('the probe env drops repo-selecting GIT_* vars even when the parent env carries them', (t) => {
  if (!gitAvailable()) return t.skip('git is not installed');
  const repo = writePlugin(path.join(tmp, 'cases', 'hookenv', 'example-alpha'), { name: 'example-alpha', id: 'example-alpha' });
  const sha = gitInit(repo);

  // Simulate running inside a git hook: the parent process exports the repo-selecting variables.
  const saved = {};
  for (const key of GIT_REPO_ENV) {
    saved[key] = process.env[key];
    process.env[key] = '/nonexistent';
  }
  try {
    const calls = [];
    const spy = (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return spawnSync(cmd, args, options);
    };
    const identity = readGitIdentity(repo, { spawn: spy });

    assert.deepEqual(identity, { commit: sha, dirty: false }, 'the probe still reads the tmp work tree');
    assert.equal(calls.length, 2);
    for (const call of calls) {
      for (const key of GIT_REPO_ENV) {
        assert.ok(!Object.prototype.hasOwnProperty.call(call.options.env, key), `the probe env drops ${key}`);
      }
      assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
    }
  } finally {
    for (const key of GIT_REPO_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('an injected hung git yields commit:null and the load continues', () => {
  const dir = writePlugin(path.join(tmp, 'cases', 'hung', 'example-alpha'), { name: 'example-alpha', id: 'example-alpha' });
  let hungCalls = 0;
  const hungGit = () => {
    hungCalls += 1;
    // Exactly what spawnSync returns when its own timeout SIGTERMs the child.
    return { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' };
  };
  const status = load({ MEMDA_PLUGINS: dir }, { gitRunner: hungGit });

  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['example-alpha', 'active']], 'the plugin still loads');
  assert.equal(status.plugins[0].commit, null);
  assert.equal(status.plugins[0].dirty, null);
  assert.equal(hungCalls, 1, 'a hung rev-parse short-circuits before status');
  assert.deepEqual(warnOrError(), [], 'a hung git is silent, never a diagnostic');
});

// ── Identity for a plugin inside a git work tree ────────────────────

test('a repo copy reports its commit and dirty:false; editing a tracked file flips dirty', (t) => {
  if (!gitAvailable()) return t.skip('git is not installed');
  const repo = writePlugin(path.join(tmp, 'cases', 'repo', 'example-alpha'), { name: 'example-alpha', id: 'example-alpha' });
  const sha = gitInit(repo);

  const clean = load({ MEMDA_PLUGINS: repo });
  assert.equal(clean.plugins[0].commit, sha, 'commit equals git rev-parse HEAD');
  assert.equal(clean.plugins[0].dirty, false);
  assert.equal(clean.plugins[0].name, 'example-alpha');

  fs.appendFileSync(path.join(repo, 'index.js'), '// dirty\n');
  const dirty = load({ MEMDA_PLUGINS: repo });
  assert.equal(dirty.plugins[0].commit, sha, 'the commit is unchanged');
  assert.equal(dirty.plugins[0].dirty, true, 'a modified tracked file reads dirty on the next load');
});

// ── A copy outside any work tree is silent ──────────────────────────

test('a copy outside any git repo reports null/null and emits no warning', () => {
  const dir = writePlugin(path.join(tmp, 'cases', 'plain', 'example-alpha'), { name: 'example-alpha', id: 'example-alpha' });
  const status = load({ MEMDA_PLUGINS: dir });

  assert.deepEqual(status.plugins.map((p) => [p.id, p.status]), [['example-alpha', 'active']]);
  assert.equal(status.plugins[0].commit, null);
  assert.equal(status.plugins[0].dirty, null);
  assert.deepEqual(warnOrError(), [], 'no diagnostic is emitted for a non-repo copy');
});

// ── The Inventory view ──────────────────────────────────────────────

test('pluginInventory() is sorted by id, carries exactly the canonical fields and no path', (t) => {
  const alpha = writePlugin(path.join(tmp, 'cases', 'inv', 'dir-alpha'), { name: 'example-alpha', id: 'example-alpha' });
  const bravo = writePlugin(path.join(tmp, 'cases', 'inv', 'dir-bravo'), { name: 'example-bravo', id: 'example-bravo' });
  const charlie = writePlugin(path.join(tmp, 'cases', 'inv', 'dir-charlie'), { name: 'example-charlie', id: 'example-charlie' });
  if (!gitAvailable()) return t.skip('git is not installed');
  const sha = gitInit(alpha);

  // Deliberately not id order, so a pass proves the sort rather than the input order.
  load({ MEMDA_PLUGINS: [charlie, alpha, bravo].join(',') });
  const inventory = host.pluginInventory();

  assert.deepEqual(inventory.plugins.map((p) => p.id), ['example-alpha', 'example-bravo', 'example-charlie'], 'sorted by id');
  assert.equal(inventory.host, 'ctm');
  assert.equal(typeof inventory.bootedAt, 'number');
  assert.ok(Number.isFinite(inventory.bootedAt));
  for (const record of inventory.plugins) {
    assert.deepEqual(Object.keys(record).sort(), ['commit', 'dirty', 'id', 'name', 'source', 'status', 'version'], 'exactly the canonical fields');
    assert.ok(!Object.prototype.hasOwnProperty.call(record, 'path'), 'no filesystem path');
  }
  assert.equal(inventory.plugins.find((p) => p.id === 'example-alpha').commit, sha);
  assert.equal(inventory.plugins.find((p) => p.id === 'example-bravo').commit, null, 'a non-repo copy reports a null commit');
});

test('pluginInventory accepts a host override and defaults to null before any load', () => {
  assert.equal(host.pluginInventory().host, null, 'no host name known yet');
  assert.deepEqual(host.pluginInventory().plugins, []);
  assert.equal(host.pluginInventory({ host: 'memda' }).host, 'memda', 'an explicit option wins');
});

// ── unlisted shapes ────────────────────────────────────────────────────────

test('a dev override keeps its sha/dirty and also reports commit = sha', (t) => {
  if (!gitAvailable()) return t.skip('git is not installed');
  const repo = writePlugin(path.join(tmp, 'cases', 'dev', 'example-alpha'), { name: 'example-alpha', id: 'example-alpha' });
  const sha = gitInit(repo);
  const config = path.join(tmp, 'cases', 'dev', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ plugins: [], devOverrides: { 'example-alpha': repo } }));

  const clean = load({ MEMDA_PLUGINS_CONFIG: config });
  assert.equal(clean.plugins[0].source, 'dev');
  assert.equal(clean.plugins[0].sha, sha);
  assert.equal(clean.plugins[0].dirty, false);
  assert.equal(clean.plugins[0].commit, sha, 'dev also gets commit = sha');

  fs.appendFileSync(path.join(repo, 'index.js'), '// dirty\n');
  const dirty = load({ MEMDA_PLUGINS_CONFIG: config });
  assert.equal(dirty.plugins[0].dirty, true);
  assert.equal(dirty.plugins[0].commit, sha, 'the caller-supplied sha is kept verbatim');
});

test('a package whose main lives in a subdirectory still probes the package directory', (t) => {
  if (!gitAvailable()) return t.skip('git is not installed');
  const repo = writePlugin(path.join(tmp, 'cases', 'nested', 'example-alpha'), { name: 'example-alpha', id: 'example-alpha', main: 'dist/index.js' });
  const sha = gitInit(repo);

  const status = load({ MEMDA_PLUGINS: repo });
  assert.equal(status.plugins[0].status, 'active');
  assert.equal(status.plugins[0].name, 'example-alpha', 'the name comes from the package.json, not the main file dir');
  assert.equal(status.plugins[0].commit, sha, 'the probe walks up to the package directory');
  assert.equal(status.plugins[0].dirty, false);
});

test('readGitIdentity survives a spawn that throws (missing git binary)', () => {
  const boom = () => { throw new Error('spawn git ENOENT'); };
  assert.deepEqual(readGitIdentity(path.join(tmp, 'cases', 'gone'), { spawn: boom }), { commit: null, dirty: null });
});

test('readGitIdentity reports dirty:null when rev-parse works but status fails', (t) => {
  if (!gitAvailable()) return t.skip('git is not installed');
  const repo = writePlugin(path.join(tmp, 'cases', 'half', 'example-alpha'), { name: 'example-alpha', id: 'example-alpha' });
  const sha = gitInit(repo);
  let n = 0;
  const flaky = (cmd, args, options) => {
    n += 1;
    if (n === 1) return spawnSync(cmd, args, options);
    return { status: null, signal: 'SIGTERM', error: new Error('ETIMEDOUT'), stdout: '', stderr: '' };
  };
  assert.deepEqual(readGitIdentity(repo, { spawn: flaky }), { commit: sha, dirty: null });
});
