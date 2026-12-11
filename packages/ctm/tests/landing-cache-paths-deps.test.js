'use strict';

// lint-flow every landing
// worktree gets complete deps, and a lint that crashed on a declared-but-missing package is infra.
// The failure: `triage.rerunLintsInWorktree` linked `landing.cachePaths` from the job's workdir, the
// submitter's linked worktree, which can lack `packages/ctm/node_modules`. Admission lints
// then crashed with `Cannot find module 'acorn-walk'`, and those crashes were read as lint failures.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// a loader anchored at a scratch file. `createRequire(file)('<literal>')` is a STATIC form —
// tools/dynamic-require-lint.js only flags a bare `require(<computed>)`, and the module still has to
// actually EXECUTE (the "X is not a function" cases), which a resolution-only read cannot do.
const { createRequire } = require('node:module');

const landingTrain = require('../lib/landing/train');
const triage = require('../lib/landing/triage');
const failureIdentity = require('../lib/landing/failure-identity');
const lintCache = require('../lib/landing/lint-cache');
// The shared fixture world's sanitized-env git spawn, so this file never requires child_process itself.
const { mkTmp, initRepo, runOk } = require('./helpers/landing-world').createWorldRegistry();

const CACHE_PATHS = ['node_modules', 'pkg/node_modules'];

// A main checkout and a linked worktree of it (the submitter's `.claude/worktrees/<name>` shape).
function mainAndLinked(t) {
  const main = mkTmp('cache-main-');
  const linkedParent = mkTmp('cache-linked-');
  const target = mkTmp('cache-target-');
  t.after(() => {
    for (const dir of [main, linkedParent, target]) fs.rmSync(dir, { recursive: true, force: true });
  });
  initRepo(main);
  runOk(main, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const linked = path.join(linkedParent, 'wt');
  runOk(main, ['worktree', 'add', '-q', '--detach', linked]);
  return { main, linked, target };
}

function mkdirs(root, rels) {
  for (const rel of rels) fs.mkdirSync(path.join(root, rel), { recursive: true });
}

describe('lint-flow landing worktrees link deps from the main checkout', () => {
  test('a source worktree with NO node_modules still gets every cache path from main', (t) => {
    const { main, linked, target } = mainAndLinked(t);
    mkdirs(main, CACHE_PATHS);
    const linkedPaths = landingTrain.linkCachePaths(target, linked, CACHE_PATHS);
    assert.deepEqual(linkedPaths, CACHE_PATHS);
    for (const rel of CACHE_PATHS) {
      assert.equal(fs.realpathSync(path.join(target, rel)), fs.realpathSync(path.join(main, rel)));
    }
  });

  test('a PARTIAL source (root install only) gets the missing package install from main', (t) => {
    const { main, linked, target } = mainAndLinked(t);
    mkdirs(main, CACHE_PATHS);
    mkdirs(linked, ['node_modules']);
    landingTrain.linkCachePaths(target, linked, CACHE_PATHS);
    assert.equal(fs.realpathSync(path.join(target, 'pkg/node_modules')), fs.realpathSync(path.join(main, 'pkg/node_modules')));
    // The main checkout is asked first, so even the path the source has comes from main's install.
    assert.equal(fs.realpathSync(path.join(target, 'node_modules')), fs.realpathSync(path.join(main, 'node_modules')));
  });

  test('a path only the source has is still linked from the source', (t) => {
    const { linked, target } = mainAndLinked(t);
    mkdirs(linked, ['pkg/node_modules']);
    const linkedPaths = landingTrain.linkCachePaths(target, linked, CACHE_PATHS);
    assert.deepEqual(linkedPaths, ['pkg/node_modules']);
    assert.equal(fs.realpathSync(path.join(target, 'pkg/node_modules')), fs.realpathSync(path.join(linked, 'pkg/node_modules')));
  });

  test('nothing installed anywhere links nothing and does not throw', (t) => {
    const { linked, target } = mainAndLinked(t);
    assert.deepEqual(landingTrain.linkCachePaths(target, linked, CACHE_PATHS), []);
  });
});

// a land worktree resolves `@memda/*` to the BRANCH's own packages, never to the
// integrator checkout's. `git worktree add` copies no `node_modules`, so a `require('@memda/shared/…')`
// from a module in the train tree walked up out of the worktree into the PARENT checkout's install —
// whose `node_modules/@memda/*` links point back at the PARENT's `packages/*`, not this branch's. A
// branch that adds an export in `packages/shared` AND its caller in `packages/ctm` then loaded the
// parent's stale copy and died on "X is not a function" (the merge-first refresh/admission path links
// no `node_modules` at all). `train.addTrainWorktree` now links the worktree's own workspace packages
// into `<worktree>/node_modules`; these cases pin that layout down with scratch dirs only.
// The worktree is nested under the checkout (`.worktrees/land-<job>`, the real shape) so Node's own
// upward walk can reach the parent install — which is exactly what made the bug possible and what the
// non-workspace (`left-pad`) assertion below still relies on.
function wsWorld(t) {
  const root = mkTmp('ws-world-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'repo');
  fs.mkdirSync(main);
  initRepo(main);
  const put = (rel, content) => {
    const abs = path.join(main, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  // fixture layout. The workspace DIRECTORY names are deliberately NEUTRAL (`packages/alpha` …):
  // tools/layout-literal-lint.js fails a test that spells this repository's own `packages/<project>`
  // layout, so the export can re-spell it. What the linker keys on is each package's `name`, and those
  // stay the real `@memda/*` ones.
  put('package.json', JSON.stringify({ name: 'ws-root', private: true, workspaces: ['packages/*'] }));
  put('packages/alpha/package.json', JSON.stringify({ name: '@memda/shared', version: '1.0.0', main: 'index.js' }));
  put('packages/alpha/index.js', "module.exports = { who: () => 'integrator' };\n");
  put('packages/beta/package.json', JSON.stringify({ name: '@memda/ctm', version: '1.0.0' }));
  put('packages/gamma/package.json', JSON.stringify({ name: '@memda/agent', version: '1.0.0' }));
  put('.gitignore', '.worktrees/\n');
  runOk(main, ['add', '-A']);
  runOk(main, ['commit', '-qm', 'base']);

  // The integrator checkout's own install, exactly as `npm ci` leaves a workspace: the `@memda/*`
  // links point back at the PARENT's workspace dirs, and non-workspace packages (`left-pad`, `acorn`,
  // `@memda/other`, `.bin/x`) live only here.
  fs.mkdirSync(path.join(main, 'node_modules', '@memda'), { recursive: true });
  for (const [name, dir] of [['shared', 'alpha'], ['ctm', 'beta'], ['agent', 'gamma']]) {
    fs.symlinkSync(path.join('..', '..', 'packages', dir), path.join(main, 'node_modules', '@memda', name), 'dir');
  }
  put('node_modules/left-pad/package.json', JSON.stringify({ name: 'left-pad', version: '1.0.0', main: 'index.js' }));
  put('node_modules/left-pad/index.js', "module.exports = 'from-integrator-install';\n");
  // A bare (unscoped) dep a lint reads by RELATIVE path, and a `.bin` shim — neither walks up.
  put('node_modules/acorn/package.json', JSON.stringify({ name: 'acorn', version: '8.0.0', main: 'index.js' }));
  put('node_modules/acorn/index.js', "module.exports = 'acorn-from-integrator';\n");
  put('node_modules/.bin/x', '#!/bin/sh\necho x\n');
  // A SCOPED package that is NOT a workspace package: it must shadow the source, not be re-pointed.
  put('node_modules/@memda/other/package.json', JSON.stringify({ name: '@memda/other', version: '1.0.0', main: 'index.js' }));
  put('node_modules/@memda/other/index.js', "module.exports = 'other-from-integrator';\n");

  const wt = path.join(main, '.worktrees', 'land-ws');
  runOk(main, ['worktree', 'add', '-q', '--detach', wt]);

  // The branch under test: `@memda/shared`'s tree grows a NEW export, and a caller in `@memda/ctm` uses it.
  fs.writeFileSync(path.join(wt, 'packages', 'alpha', 'index.js'), "module.exports = { who: () => 'branch', newFn: () => 7 };\n");
  fs.writeFileSync(path.join(wt, 'packages', 'beta', 'caller.js'), "module.exports = require('@memda/shared').newFn();\n");
  return { main, wt };
}

describe('a land worktree resolves @memda/* to ITS OWN packages, never the integrator checkout\'s', () => {
  test('BEFORE: with no node_modules the caller loads the integrator copy and dies on the branch\'s new export', (t) => {
    const { main, wt } = wsWorld(t);
    assert.ok(!fs.existsSync(path.join(wt, 'node_modules')));
    const resolved = fs.realpathSync(require.resolve('@memda/shared/index.js', { paths: [path.join(wt, 'packages', 'beta')] }));
    assert.equal(resolved, fs.realpathSync(path.join(main, 'packages', 'alpha', 'index.js')));
    // The branch's caller is the reported failure: the parent copy has no `newFn`.
    const call = createRequire(path.join(wt, 'packages', 'beta', 'caller.js'));
    assert.throws(() => call('./caller.js'), /newFn is not a function/);
  });

  test('AFTER linkWorkspacePackages: the caller loads the worktree\'s own copy and returns its new export', (t) => {
    const { main, wt } = wsWorld(t);
    const linked = landingTrain.linkWorkspacePackages(wt);
    assert.deepEqual(linked.sort(), ['@memda/agent', '@memda/ctm', '@memda/shared']);

    const resolved = fs.realpathSync(require.resolve('@memda/shared/index.js', { paths: [path.join(wt, 'packages', 'beta')] }));
    assert.equal(resolved, fs.realpathSync(path.join(wt, 'packages', 'alpha', 'index.js')));
    assert.notEqual(resolved, fs.realpathSync(path.join(main, 'packages', 'alpha', 'index.js')));
    const call = createRequire(path.join(wt, 'packages', 'beta', 'caller.js'));
    assert.equal(call('./caller.js'), 7);
    // Everything that is NOT a workspace package still loads the integrator install's copy — now via a
    // shadow symlink in the worktree's own node_modules, so `realpath` still lands in the source tree.
    assert.equal(
      fs.realpathSync(require.resolve('left-pad', { paths: [path.join(wt, 'packages', 'beta')] })),
      fs.realpathSync(path.join(main, 'node_modules', 'left-pad', 'index.js')),
    );
  });

  test('the worktree SHADOWS the source install: relative deps, .bin and non-workspace scopes survive', (t) => {
    const { main } = wsWorld(t);
    const dir = path.join(main, '.worktrees', 'land-ws-shadow');
    landingTrain.addTrainWorktree(main, dir, 'HEAD', 'ws-shadow');

    // A lint reads its dep by RELATIVE path, which never walks up: it must exist inside the worktree.
    // (Read by PATH, not loaded — a load here would be a computed `require`, which the dynamic-require
    // ratchet forbids; the content is what the integrator install holds.)
    const acorn = path.join(dir, 'node_modules', 'acorn', 'index.js');
    assert.ok(fs.existsSync(acorn), 'shadowed acorn/index.js exists by path');
    assert.match(fs.readFileSync(acorn, 'utf8'), /acorn-from-integrator/);
    assert.ok(fs.existsSync(path.join(dir, 'node_modules', '.bin', 'x')), '.bin/x exists by path');
    assert.ok(fs.lstatSync(path.join(dir, 'node_modules')).isDirectory(), 'node_modules is a REAL dir');
    assert.ok(!fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), 'node_modules is not a symlink');

    // A non-workspace SCOPED package resolves to the source install; the workspace ones stay inside.
    assert.equal(
      fs.realpathSync(require.resolve('@memda/other', { paths: [path.join(dir, 'packages', 'beta')] })),
      fs.realpathSync(path.join(main, 'node_modules', '@memda', 'other', 'index.js')),
    );
    assert.equal(
      fs.realpathSync(require.resolve('@memda/shared/index.js', { paths: [path.join(dir, 'packages', 'beta')] })),
      fs.realpathSync(path.join(dir, 'packages', 'alpha', 'index.js')),
    );

    // The caller's next step, `linkCachePaths`, must NOT clobber the real dir with a symlink to the
    // integrator install (EEXIST -> "real directory wins"), and everything above must still hold.
    assert.deepEqual(landingTrain.linkCachePaths(dir, main, ['node_modules']), []);
    assert.ok(fs.lstatSync(path.join(dir, 'node_modules')).isDirectory());
    assert.ok(!fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink());
    assert.match(fs.readFileSync(acorn, 'utf8'), /acorn-from-integrator/);
    assert.ok(fs.existsSync(path.join(dir, 'node_modules', '.bin', 'x')));
    assert.equal(
      fs.realpathSync(require.resolve('@memda/other', { paths: [path.join(dir, 'packages', 'beta')] })),
      fs.realpathSync(path.join(main, 'node_modules', '@memda', 'other', 'index.js')),
    );
    assert.equal(
      fs.realpathSync(require.resolve('@memda/shared/index.js', { paths: [path.join(dir, 'packages', 'beta')] })),
      fs.realpathSync(path.join(dir, 'packages', 'alpha', 'index.js')),
    );
  });

  test('unlisted shape: a bare workspace name shadows the source copy; a non-workspace scope stays a symlink', (t) => {
    const root = mkTmp('ws-bare-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const main = path.join(root, 'repo');
    fs.mkdirSync(main);
    initRepo(main);
    const put = (rel, content) => {
      const abs = path.join(main, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    };
    put('package.json', JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }));
    put('packages/widget/package.json', JSON.stringify({ name: 'widget', version: '2.0.0', main: 'index.js' }));
    put('packages/widget/index.js', "module.exports = 'branch-widget';\n");
    put('.gitignore', '.worktrees/\n');
    runOk(main, ['add', '-A']);
    runOk(main, ['commit', '-qm', 'base']);
    // The source install ALSO has a `widget` (the parent's copy) and an unrelated scope `@types/node`.
    put('node_modules/widget/package.json', JSON.stringify({ name: 'widget', version: '1.0.0', main: 'index.js' }));
    put('node_modules/widget/index.js', "module.exports = 'parent-widget';\n");
    put('node_modules/@types/node/package.json', JSON.stringify({ name: '@types/node', version: '1.0.0', main: 'index.js' }));
    put('node_modules/@types/node/index.js', "module.exports = 'types-node';\n");

    const wt = path.join(main, '.worktrees', 'land-ws-bare');
    runOk(main, ['worktree', 'add', '-q', '--detach', wt]);
    landingTrain.addTrainWorktree(main, wt, 'HEAD', 'ws-bare');

    // The bare workspace name points at the worktree's own package, not the source's `widget`.
    assert.equal(fs.realpathSync(path.join(wt, 'node_modules', 'widget')), fs.realpathSync(path.join(wt, 'packages', 'widget')));
    assert.match(fs.readFileSync(path.join(wt, 'node_modules', 'widget', 'index.js'), 'utf8'), /branch-widget/);
    // A scope that holds no workspace package is a plain shadow symlink to the source.
    assert.equal(fs.realpathSync(path.join(wt, 'node_modules', '@types', 'node')), fs.realpathSync(path.join(main, 'node_modules', '@types', 'node')));
    assert.match(fs.readFileSync(path.join(wt, 'node_modules', '@types', 'node', 'index.js'), 'utf8'), /types-node/);
  });

  test('unlisted shape: a source checkout with NO install at all just gets the workspace links', (t) => {
    const root = mkTmp('ws-noinstall-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const main = path.join(root, 'repo');
    fs.mkdirSync(main);
    initRepo(main);
    const put = (rel, content) => {
      const abs = path.join(main, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    };
    put('package.json', JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }));
    put('packages/alpha/package.json', JSON.stringify({ name: '@memda/shared', version: '1.0.0', main: 'index.js' }));
    put('packages/alpha/index.js', "module.exports = { who: () => 'branch' };\n");
    put('.gitignore', '.worktrees/\n');
    runOk(main, ['add', '-A']);
    runOk(main, ['commit', '-qm', 'base']);
    assert.ok(!fs.existsSync(path.join(main, 'node_modules')));

    const wt = path.join(main, '.worktrees', 'land-ws-noinstall');
    runOk(main, ['worktree', 'add', '-q', '--detach', wt]);
    // No throw, no brake: only the workspace links are made.
    landingTrain.addTrainWorktree(main, wt, 'HEAD', 'ws-noinstall');
    assert.deepEqual(fs.readdirSync(path.join(wt, 'node_modules')), ['@memda']);
    assert.equal(
      fs.realpathSync(require.resolve('@memda/shared/index.js', { paths: [path.join(wt, 'packages', 'beta')] })),
      fs.realpathSync(path.join(wt, 'packages', 'alpha', 'index.js')),
    );
  });

  test('unlisted shape: a source scope that is a FILE is skipped, and the tree still links its own package', (t) => {
    const root = mkTmp('ws-scopefile-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const main = path.join(root, 'repo');
    fs.mkdirSync(main);
    initRepo(main);
    const put = (rel, content) => {
      const abs = path.join(main, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    };
    put('package.json', JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }));
    put('packages/thing/package.json', JSON.stringify({ name: '@weird/thing', version: '1.0.0', main: 'index.js' }));
    put('packages/thing/index.js', "module.exports = 'branch-thing';\n");
    put('.gitignore', '.worktrees/\n');
    runOk(main, ['add', '-A']);
    runOk(main, ['commit', '-qm', 'base']);
    // The source install has `@weird` as a FILE: `readdirSync` on it throws ENOTDIR and must be skipped.
    fs.mkdirSync(path.join(main, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(main, 'node_modules', '@weird'), 'not a directory\n');

    const wt = path.join(main, '.worktrees', 'land-ws-scopefile');
    runOk(main, ['worktree', 'add', '-q', '--detach', wt]);
    landingTrain.addTrainWorktree(main, wt, 'HEAD', 'ws-scopefile');
    assert.ok(fs.lstatSync(path.join(wt, 'node_modules', '@weird')).isDirectory(), '@weird is a real dir');
    assert.equal(fs.realpathSync(path.join(wt, 'node_modules', '@weird', 'thing')), fs.realpathSync(path.join(wt, 'packages', 'thing')));
  });

  test('the creation site links the worktree it makes: the fix is on the choke point, not on a caller', (t) => {
    const { main } = wsWorld(t);
    const dir = path.join(main, '.worktrees', 'land-ws-train');
    landingTrain.addTrainWorktree(main, dir, 'HEAD', 'ws-job');
    assert.equal(fs.realpathSync(path.join(dir, 'node_modules', '@memda', 'shared')), fs.realpathSync(path.join(dir, 'packages', 'alpha')));
    assert.equal(fs.realpathSync(path.join(dir, 'node_modules', '@memda', 'ctm')), fs.realpathSync(path.join(dir, 'packages', 'beta')));
    assert.equal(
      fs.realpathSync(require.resolve('@memda/shared/index.js', { paths: [path.join(dir, 'packages', 'beta')] })),
      fs.realpathSync(path.join(dir, 'packages', 'alpha', 'index.js')),
    );
  });

  test('teardown removes the worktree and nothing outside it — the links are unlinked, never followed', (t) => {
    const { main } = wsWorld(t);
    const dir = path.join(main, '.worktrees', 'land-ws-teardown');
    landingTrain.addTrainWorktree(main, dir, 'HEAD', 'ws-teardown');
    const outside = path.join(main, 'packages', 'alpha', 'index.js');
    const before = fs.readFileSync(outside, 'utf8');
    assert.equal(fs.realpathSync(path.join(dir, 'node_modules', '@memda', 'shared')), fs.realpathSync(path.join(dir, 'packages', 'alpha')));

    assert.deepEqual(landingTrain.removeTrainWorktree(main, dir), { removed: true });
    assert.ok(!fs.existsSync(dir));
    // The integrator checkout's own packages survive: the `node_modules/@memda/*` links were
    // unlinked, never traversed into the parent tree.
    assert.equal(fs.readFileSync(outside, 'utf8'), before);
  });

  test('the package list comes from the manifest (workspaces + each package name), never a hard-coded list', (t) => {
    const root = mkTmp('ws-derived-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const tree = path.join(root, 'tree');
    fs.mkdirSync(path.join(tree, 'libs', 'widget'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ name: 'r', private: true, workspaces: ['libs/*'] }));
    fs.writeFileSync(path.join(tree, 'libs', 'widget', 'package.json'), JSON.stringify({ name: '@other/widget' }));
    assert.deepEqual(landingTrain.linkWorkspacePackages(tree), ['@other/widget']);
    assert.equal(fs.realpathSync(path.join(tree, 'node_modules', '@other', 'widget')), fs.realpathSync(path.join(tree, 'libs', 'widget')));
    // A tree that declares no workspaces is left exactly as it was -- not even an empty node_modules.
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'package.json'), JSON.stringify({ name: 'plain' }));
    assert.deepEqual(landingTrain.linkWorkspacePackages(plain), []);
    assert.ok(!fs.existsSync(path.join(plain, 'node_modules')));
  });

  test('idempotent, and a node_modules already in the tree is left alone', (t) => {
    const { main, wt } = wsWorld(t);
    assert.equal(landingTrain.linkWorkspacePackages(wt).length, 3);
    assert.deepEqual(landingTrain.linkWorkspacePackages(wt), []);

    const installed = path.join(main, '.worktrees', 'land-installed');
    runOk(main, ['worktree', 'add', '-q', '--detach', installed]);
    fs.mkdirSync(path.join(installed, 'node_modules'));
    fs.writeFileSync(path.join(installed, 'node_modules', 'marker.txt'), 'a real install\n');
    assert.deepEqual(landingTrain.linkWorkspacePackages(installed), []);
    assert.equal(fs.readFileSync(path.join(installed, 'node_modules', 'marker.txt'), 'utf8'), 'a real install\n');
    assert.ok(!fs.existsSync(path.join(installed, 'node_modules', '@memda')));
  });

  test('a link that cannot be made is REPORTED on stderr, never silently swallowed, and never throws', (t) => {
    const { wt } = wsWorld(t);
    const realSymlink = fs.symlinkSync;
    const realWrite = process.stderr.write;
    const reported = [];
    fs.symlinkSync = () => { throw new Error('EACCES: fixture'); };
    process.stderr.write = (chunk) => { reported.push(String(chunk)); return true; };
    try {
      // Not a brake: the queue keeps going with whatever links it could make, here none.
      assert.deepEqual(landingTrain.linkWorkspacePackages(wt), []);
    } finally {
      fs.symlinkSync = realSymlink;
      process.stderr.write = realWrite;
    }
    assert.ok(reported.some((line) => line.includes('could not link workspace package @memda/shared')));
    assert.ok(reported.some((line) => line.includes('EACCES: fixture')));
  });
});

describe('lint-flow a lint that crashed on missing deps is infra, not a verdict', () => {
  const declared = new Set(['acorn-walk', '@scope/tool']);
  const nodeCrash = (spec) => [
    'node:internal/modules/cjs/loader:1423',
    `Error: Cannot find module '${spec}'`,
    "  code: 'MODULE_NOT_FOUND',",
  ].join('\n');

  test('depsCrashOf: a declared bare package is a deps crash', () => {
    assert.match(triage.depsCrashOf(nodeCrash('acorn-walk'), declared), /acorn-walk/);
    assert.match(triage.depsCrashOf(nodeCrash('@scope/tool/lib/x'), declared), /@scope\/tool/);
  });

  test('depsCrashOf: the split-file "is not installed" FATAL is a deps crash', () => {
    const out = '[split-file] FATAL: acorn/acorn-walk is not installed in pkg/node_modules';
    assert.match(triage.depsCrashOf(out, new Set()), /is not installed in/);
  });

  test('depsCrashOf: an undeclared package or a relative path stays the code\'s own failure', () => {
    assert.equal(triage.depsCrashOf(nodeCrash('left-pad'), declared), null);
    assert.equal(triage.depsCrashOf(nodeCrash('./lib/missing'), declared), null);
    assert.equal(triage.depsCrashOf(nodeCrash('/abs/missing.js'), declared), null);
    assert.equal(triage.depsCrashOf('  - lib/x.js:3 sync fs call', declared), null);
  });

  test('markDepsCrashes marks only crashed runs whose package a tree manifest declares, and the replay reads them as inconclusive', async (t) => {
    const dir = mkTmp('cache-tree-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pkg', 'package.json'), JSON.stringify({ devDependencies: { 'acorn-walk': '^8' } }));
    const crashed = { status: 1, timedOut: false, error: null, output: nodeCrash('acorn-walk') };
    const undeclared = { status: 1, timedOut: false, error: null, output: nodeCrash('left-pad') };
    const violation = { status: 1, timedOut: false, error: null, output: '  - lib/x.js:3 sync fs call' };
    const green = { status: 0, timedOut: false, error: null, output: nodeCrash('acorn-walk') };
    const runs = new Map([['a', crashed], ['b', undeclared], ['c', violation], ['d', green]]);
    const marked = await triage.markDepsCrashes(dir, runs, CACHE_PATHS);
    assert.equal(marked.length, 1);
    assert.equal(crashed.error.code, 'LANDING_DEPS_MISSING');
    assert.equal(undeclared.error, null);
    assert.equal(violation.error, null);
    assert.equal(green.error, null);
    const identity = { phase: 'ctm-lint', key: 'lint', detail: ['lib/x.js:3 sync fs call'] };
    assert.equal(triage.lintReplayClassification(identity, crashed), 'inconclusive');
  });
});

// lint-flow one run is one chain
// PHASE, so its output is lint-parallel's ~84-script transcript. Testing that whole blob let ONE
// script's missing module mark every FAIL as infra; the run is now read block by block.
describe('lint-flow a phase transcript is read per lint script, not as one blob', () => {
  const declared = new Set(['acorn-walk']);
  const CRASH_CMD = 'node ../bin/main-thread-lint.js';
  const REAL_CMD = 'node ../bin/silent-catch-lint.js';
  const DETAIL = "Cannot find module 'acorn-walk' (declared, not installed in this worktree)";

  function tree(t) {
    const dir = mkTmp('f8-tree-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { 'acorn-walk': '^8' } }));
    return dir;
  }

  // A lint-parallel transcript: a PASS block, a MODULE_NOT_FOUND FAIL block (its require stack prints
  // `- /abs/…` bullets, exactly the shape `failureIdentity.violationLines` reads as violations), and a
  // real FAIL block.
  const transcript = [
    '[lint-parallel] PASS node ../bin/file-size-lint.js (120ms)',
    `[lint-parallel] FAIL ${CRASH_CMD} (88ms)`,
    "Error: Cannot find module 'acorn-walk'",
    'Require stack:',
    '- /abs/wt/proj/tools/main-thread-lint.js',
    "  code: 'MODULE_NOT_FOUND',",
    `[lint-parallel] FAIL ${REAL_CMD} (40ms)`,
    '  - lib/x.js:3 sync fs call',
    '[lint-parallel] 3 scripts, 2 failed, wall 250ms, slowest: node ../bin/file-size-lint.js (120ms)',
  ].join('\n');

  test('one crashed block beside a real FAIL: no run.error, the crashed block is cut out, the raw bytes are kept', async (t) => {
    const dir = tree(t);
    const run = { status: 1, timedOut: false, error: null, output: transcript };
    const marked = await triage.markDepsCrashes(dir, new Map([['ctm-lint', run]]), CACHE_PATHS);
    assert.deepEqual(marked, [`${CRASH_CMD}: ${DETAIL}`]);
    assert.equal(run.error, null);
    assert.deepEqual(run.depsCrashed, [{ cmd: CRASH_CMD, detail: DETAIL }]);
    assert.equal(run.rawOutput, transcript);
    // The require-stack bullets are gone with their block: only the real violation line is a violation.
    assert.deepEqual(failureIdentity.violationLines(run.output), ['lib/x.js:3 sync fs call']);
    // Derived from the SAME constant the transcript is built from, so the assertion holds in the OSS
    // export layout too: the export rewrites a path inside a regex literal but leaves the string
    // constant (and therefore the transcript spelling) untouched.
    assert.ok(run.output.includes('[lint-parallel] FAIL ' + REAL_CMD));
    assert.ok(!run.output.includes('Require stack:'));
    // The identity the real FAIL carries is still read against base normally -- a partial base read is
    // not a verdict, so it is never 'inconclusive' when its lines ARE covered.
    const identity = { phase: 'ctm-lint', key: 'lint', detail: ['lib/x.js:3 sync fs call'] };
    assert.equal(triage.lintReplayClassification(identity, run), 'baseRed');
    // A partial reading is this job's verdict only: the tree-keyed lint cache never stores it.
    assert.equal(lintCache.phaseOfRun(run), null);
  });

  test('every FAIL block crashed: the phase run keeps LANDING_DEPS_MISSING, one entry per crashed script', async (t) => {
    const dir = tree(t);
    const allCrashed = [
      `[lint-parallel] FAIL ${CRASH_CMD} (88ms)`,
      "Error: Cannot find module 'acorn-walk'",
      '[lint-parallel] FAIL node ../bin/split-ledger-lint.js (9ms)',
      '[split-file] FATAL: acorn/acorn-walk is not installed in pkg/node_modules',
      '[lint-parallel] 2 scripts, 2 failed, wall 97ms, slowest: node ../bin/main-thread-lint.js (88ms)',
    ].join('\n');
    const run = { status: 1, timedOut: false, error: null, output: allCrashed };
    const marked = await triage.markDepsCrashes(dir, new Map([['ctm-lint', run]]), CACHE_PATHS);
    assert.equal(marked.length, 2);
    assert.match(marked[0], new RegExp(`^${CRASH_CMD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `));
    assert.match(marked[1], /is not installed in/);
    assert.equal(run.error.code, 'LANDING_DEPS_MISSING');
    // Exactly as before this change: the whole transcript is the run's output, and no script is
    // singled out -- nothing in the phase was judged.
    assert.equal(run.output, allCrashed);
    assert.equal(run.depsCrashed, undefined);
  });

  test('a base run that lost script blocks reads only the lines it still carries', () => {
    const crashedBase = {
      status: 1, timedOut: false, error: null, output: '  - lib/x.js:3 sync fs call',
      depsCrashed: [{ cmd: CRASH_CMD, detail: DETAIL }],
    };
    const uncovered = { phase: 'ctm-lint', key: 'lint', detail: ['lib/x.js:3 sync fs call', 'lib/y.js:9 silent catch'] };
    // The base never ran the script that would have printed lib/y.js:9 -- unfinished, not "not base-red".
    assert.equal(triage.lintClassification(uncovered, crashedBase, { timeoutIs: 'inconclusive' }), 'inconclusive');
    assert.equal(triage.lintClassification(uncovered, crashedBase), 'new');
    assert.equal(triage.lintReplayClassification(uncovered, crashedBase), 'inconclusive');
    // Every train line present: base is at least as red as the train, crashed blocks or not.
    const covered = { phase: 'ctm-lint', key: 'lint', detail: ['lib/x.js:3 sync fs call'] };
    assert.equal(triage.lintClassification(covered, crashedBase, { timeoutIs: 'inconclusive' }), 'baseRed');
    // A clean partial run (no depsCrashed) keeps today's reading exactly.
    const clean = { status: 1, timedOut: false, error: null, output: '  - lib/x.js:3 sync fs call' };
    assert.equal(triage.lintClassification(uncovered, clean, { timeoutIs: 'inconclusive' }), 'new');
    assert.equal(triage.lintClassification(covered, clean, { timeoutIs: 'inconclusive' }), 'baseRed');
  });
});
