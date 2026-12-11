'use strict';
// @test-inputs: ../tools/lib-tree-subs.sh ../tools/deps-doctor.js
// ctm_dep_source is the ONE place every dependency materializer's `--source` is chosen. It prints
// the committing tree when any TREE_SUBS tree under it has node_modules, and otherwise the canonical
// checkout -- the parent of the git common dir. A fresh `git worktree add` has no node_modules,
// which is exactly the case that used to link nothing (a sync worktree could not commit until four
// node_modules trees were symlinked by hand).
//
// Every case runs the REAL function out of tools/lib-tree-subs.sh inside a throwaway git fixture
// (never this checkout's git state, never a real commit in this repo), launched as
// `bash -c '. <lib>; ctm_dep_source <root>'`.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { binScript, binDirName } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const REPO_ROOT = path.resolve(__dirname, '..');
// The repo's own bin directory NAME ('bin' here, 'tools' in the oss export), and one real
// dependency tree, both taken from the layout tables rather than spelled (layout-literal-lint).
const REPO_BIN_DIR = binDirName(__dirname);
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const LIB = binScript('lib-tree-subs.sh', __dirname, { root: REPO_ROOT });
const DEPS_DOCTOR = binScript('deps-doctor.js', __dirname, { root: REPO_ROOT });

const roots = new Set();

function tmpRoot(tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ctm-dep-source-${tag}-`)));
  roots.add(dir);
  return dir;
}

function fixtureEnv(home) {
  return sanitizedGitEnv({
    ...process.env,
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    // The lib's ctm_load_tree_subs shells out to `node`; the fixture must find the one running this test.
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}`,
  });
}

function git(args, cwd, env) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

// A fixture repo whose tools/ carries the REAL lib + deps-doctor, plus one tracked dependency
// tree (optionally) so deps-doctor's TREE_SUBS is more than the bare root. `node_modules/` is
// gitignored so an install can be dropped in untracked, exactly as in a real checkout.
function seedRepo(root, { sub = null, gitInit = true } = {}) {
  const env = fixtureEnv(root);
  const binDir = path.join(root, REPO_BIN_DIR);
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(LIB, path.join(binDir, 'lib-tree-subs.sh'));
  fs.copyFileSync(DEPS_DOCTOR, path.join(binDir, 'deps-doctor.js'));
  if (sub) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
    fs.writeFileSync(path.join(root, sub, 'package.json'), '{ "name": "fixture", "version": "0.0.0", "private": true }\n');
  }
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n');
  if (gitInit) {
    git(['init', '-q', '-b', 'main'], root, env);
    git(['config', 'user.email', 'fixture@example.com'], root, env);
    git(['config', 'user.name', 'Fixture'], root, env);
    git(['add', '-A'], root, env);
    git(['commit', '-q', '-m', 'seed'], root, env);
  }
  return env;
}

function install(root, sub) {
  fs.mkdirSync(path.join(root, sub, 'node_modules'), { recursive: true });
}

// The REAL ctm_dep_source, in a bash that has only sourced the lib. Paths travel as argv so a
// space or apostrophe in the fixture name can never be mangled by quoting.
function depSource(root) {
  const result = spawnSync(
    'bash',
    ['-c', '. "$1"; ctm_dep_source "$2"', 'ctm-dep-source', LIB, root],
    { encoding: 'utf8', env: fixtureEnv(path.dirname(root)) },
  );
  assert.strictEqual(result.status, 0, `ctm_dep_source exited ${result.status}: ${result.stderr}`);
  return result.stdout.trim();
}

// The REAL ctm_dep_fallback: the canonical checkout, or NOTHING. "Nothing" is the whole
// signal -- it is not an error -- so the status is asserted separately from the empty stdout.
function depFallback(root) {
  const result = spawnSync(
    'bash',
    ['-c', '. "$1"; ctm_dep_fallback "$2"', 'ctm-dep-fallback', LIB, root],
    { encoding: 'utf8', env: fixtureEnv(path.dirname(root)) },
  );
  assert.strictEqual(result.status, 0, `ctm_dep_fallback exited ${result.status}: ${result.stderr}`);
  return result.stdout.trim();
}

test('ctm_dep_source: a root with a root-tree install resolves to itself', () => {
  const root = tmpRoot('root-install');
  seedRepo(root);
  install(root, '');
  assert.strictEqual(depSource(root), root);
});

test('ctm_dep_source: a root with an install only under a TREE_SUBS subtree resolves to itself', () => {
  const root = tmpRoot('subtree-install');
  seedRepo(root, { sub: CTM_DIR });
  install(root, CTM_DIR);
  assert.strictEqual(depSource(root), root);
});

test('ctm_dep_source: a linked worktree with no installs resolves to the canonical checkout', () => {
  const outer = tmpRoot('worktree');
  const canonical = path.join(outer, 'canonical');
  fs.mkdirSync(canonical);
  const env = seedRepo(canonical, { sub: CTM_DIR });
  install(canonical, '');
  install(canonical, CTM_DIR);
  const worktree = path.join(outer, 'linked');
  git(['worktree', 'add', '--detach', '--quiet', worktree, 'HEAD'], canonical, env);
  assert.ok(!fs.existsSync(path.join(worktree, 'node_modules')), 'precondition: a fresh worktree carries no node_modules');
  assert.strictEqual(depSource(worktree), fs.realpathSync(canonical));
});

test('ctm_dep_source: the canonical checkout itself with no installs resolves to itself', () => {
  const root = tmpRoot('canonical-self');
  seedRepo(root, { sub: CTM_DIR });
  assert.strictEqual(depSource(root), root);
});

test('ctm_dep_source: a tree that is not a git checkout resolves to itself (never a different path)', () => {
  const root = tmpRoot('no-git');
  seedRepo(root, { gitInit: false });
  assert.strictEqual(depSource(root), root);
});

// ---------------------------------------------------------------------------
// ctm_dep_fallback -- the SECOND, per-project source a partially-linked worktree may borrow
// from. It prints the canonical checkout when there is one, and NOTHING (still exit 0) when there is
// not, so a caller can pass it through unconditionally and `ctm_dep_source` keeps deciding alone.
// ---------------------------------------------------------------------------

test('ctm_dep_fallback: a linked worktree prints the canonical checkout', () => {
  const outer = tmpRoot('fallback-worktree');
  const canonical = path.join(outer, 'canonical');
  fs.mkdirSync(canonical);
  const env = seedRepo(canonical, { sub: CTM_DIR });
  const worktree = path.join(outer, 'linked');
  git(['worktree', 'add', '--detach', '--quiet', worktree, 'HEAD'], canonical, env);

  assert.strictEqual(depFallback(worktree), fs.realpathSync(canonical));
});

test('ctm_dep_fallback: the canonical checkout itself prints nothing', () => {
  const root = tmpRoot('fallback-self');
  seedRepo(root, { sub: CTM_DIR });

  assert.strictEqual(depFallback(root), '');
});

test('ctm_dep_fallback: a tree that is not a git checkout prints nothing (never a different path)', () => {
  const root = tmpRoot('fallback-no-git');
  seedRepo(root, { gitInit: false });

  assert.strictEqual(depFallback(root), '');
});

after(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
  roots.clear();
});
