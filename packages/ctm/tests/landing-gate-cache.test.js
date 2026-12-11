'use strict';
// The gate's tree-keyed verdict cache. What is pinned here is the SURVIVING behaviour:
//
//   1. `readCachedVerdict` is the exact-key read it has always been — the record at
//      `verdicts/<tree>.json`, honoured when the gates hash matches and the verdict is PASS, and
//      nothing else. No age bound, no commit-distance bound, no expiry.
//      The rationale: the key is the merged train tree's CONTENT
//      ADDRESS, so a hit is already exact and a tip whose merge produced a different tree has no
//      candidate to compare — a freshness window on this store can only EXPIRE hits, never turn the
//      misses it aimed at into reuse.
//   2. `runGate` writes `target` (the train base the verdict was taken on) and `tip` (the job's own
//      tip) on the verdict row.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gate = require('../lib/landing/gate');
const state = require('../lib/landing/state');
const landingTrain = require('../lib/landing/train');
const depsTree = require('../lib/landing/deps-tree');
const { gatesHash } = require('../lib/landing/config');
// The shared fixture world's sanitized-env git spawn, so this file never requires child_process itself.
const { mkTmp, initRepo, runOk } = require('./helpers/landing-world').createWorldRegistry();
// The project directory as THIS tree spells it, never a literal (tools/layout-literal-lint.js): it
// comes from the layout table.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;
// The shared project dir as THIS tree spells it (`packages/shared`) — the workspace the farm fixtures
// link, and the stale-code case the link farm exists to prevent.
const SHARED_DIR = projectDirs()['shared-storage'];

const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);

function mkRoot(t, prefix = 'landing-gate-cache-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

describe('the verdict cache is the exact (tree, gatesHash) key — and nothing else', () => {
  test('a PASS under the same gates hash is the hit', (t) => {
    const root = mkRoot(t);
    state.ensureDirs(root);
    gate.recordVerdict(root, { tree: 'tree-1', verdict: 'PASS', gatesHash: HASH, at: new Date().toISOString(), seconds: 1, reason: null });

    const cached = gate.readCachedVerdict(root, 'tree-1', HASH);
    assert.ok(cached, 'the same merged tree under the same gates hash is a hit');
    assert.strictEqual(cached.verdict, 'PASS');
    assert.strictEqual(cached.gatesHash, HASH);
    assert.strictEqual(cached.tree, 'tree-1');
    assert.strictEqual(cached.contract, state.CONTRACT);
  });

  test('a changed gate list is a different question and is not a hit', (t) => {
    const root = mkRoot(t);
    state.ensureDirs(root);
    gate.recordVerdict(root, { tree: 'tree-1', verdict: 'PASS', gatesHash: OTHER_HASH, at: new Date().toISOString(), seconds: 1, reason: null });
    assert.strictEqual(gate.readCachedVerdict(root, 'tree-1', HASH), null);
  });

  test('a cached FAIL is evidence, never a decision', (t) => {
    const root = mkRoot(t);
    state.ensureDirs(root);
    gate.recordVerdict(root, { tree: 'tree-1', verdict: 'FAIL', gatesHash: HASH, at: new Date().toISOString(), seconds: 1, reason: 'gate_failed' });
    assert.strictEqual(gate.readCachedVerdict(root, 'tree-1', HASH), null);
  });

  test('the hit has NO expiry: a verdict written years ago is still the hit', (t) => {
    const root = mkRoot(t);
    state.ensureDirs(root);
    gate.recordVerdict(root, { tree: 'tree-1', verdict: 'PASS', gatesHash: HASH, at: '2020-01-01T00:00:00.000Z', seconds: 1, reason: null });
    const cached = gate.readCachedVerdict(root, 'tree-1', HASH);
    assert.ok(cached, 'a content-addressed hit cannot go stale');
    assert.strictEqual(cached.verdict, 'PASS');
  });

  test('no record, no tree and no hash are all nulls, never a throw', (t) => {
    const root = mkRoot(t);
    state.ensureDirs(root);
    assert.strictEqual(gate.readCachedVerdict(root, 'tree-missing', HASH), null);
    assert.strictEqual(gate.readCachedVerdict(root, null, HASH), null);
    assert.strictEqual(gate.readCachedVerdict(root, 'tree-1', null), null);
  });
});

describe('runGate records the two identities the verdict was measured against', () => {
  test('the verdict row carries `target` (the train base) and `tip` (the job tip)', async (t) => {
    const saved = {
      runShell: landingTrain.runShell,
      addTrainWorktree: landingTrain.addTrainWorktree,
      removeTrainWorktree: landingTrain.removeTrainWorktree,
      linkCachePaths: landingTrain.linkCachePaths,
    };
    landingTrain.runShell = async () => ({ status: 0, signal: null });
    landingTrain.addTrainWorktree = () => {};
    landingTrain.removeTrainWorktree = () => ({ removed: true });
    landingTrain.linkCachePaths = () => [];
    try {
      const root = mkRoot(t);
      state.ensureDirs(root);
      // The train worktree must be a clean repository: `runGate` ends with the dirt check.
      const dir = mkTmp('landing-gate-cache-train-');
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      initRepo(dir);
      runOk(dir, ['commit', '-q', '--allow-empty', '-m', 'train']);
      const config = { gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }], cachePaths: [] };
      const built = { train: 'train-1', base: 'base-1', tree: 'tree-1' };
      const result = await gate.runGate({
        cwd: root, dir, config, job: { id: 'job-1', tip: 'tip-1' },
        built, token: 'tok', root, logFile: path.join(root, 'logs', 'job-1.log'), sourceDir: root,
      });
      assert.strictEqual(result.verdict, 'PASS');
      const row = JSON.parse(fs.readFileSync(gate.verdictFile(root, built.tree), 'utf8'));
      assert.strictEqual(row.target, 'base-1');
      assert.strictEqual(row.tip, 'tip-1');
      assert.strictEqual(row.gatesHash, gatesHash(config.gates));
      // …and the row is still exactly the hit the cache honours.
      assert.ok(gate.readCachedVerdict(root, built.tree, gatesHash(config.gates)));
    } finally {
      Object.assign(landingTrain, saved);
    }
  });
});

// The landing side of the strict changed-test window rides the SAME env contract as LAND_BASE/LAND_TIP --
// `LAND_CHANGED_BASE` on every gate command -- never `.ctm.json` (whose gatesHash keys every proof and
// the verdict cache, so a new key there would invalidate the fleet's proofs), and the run's `[gate]`
// header names it. A caller that sets no `built.changedBase` (the commit hook, the pre-commit gate, the nightly,
// any author train) exports LAND_BASE itself, i.e. exactly the earlier behaviour.
describe('the strict changed-test base rides the landing env contract', () => {
  async function runGateCapturingEnv(t, built) {
    const saved = {
      runShell: landingTrain.runShell,
      addTrainWorktree: landingTrain.addTrainWorktree,
      removeTrainWorktree: landingTrain.removeTrainWorktree,
      linkCachePaths: landingTrain.linkCachePaths,
    };
    const calls = [];
    landingTrain.runShell = async (command, options) => { calls.push({ command, options }); return { status: 0, signal: null }; };
    landingTrain.addTrainWorktree = () => {};
    landingTrain.removeTrainWorktree = () => ({ removed: true });
    landingTrain.linkCachePaths = () => [];
    try {
      const root = mkRoot(t);
      state.ensureDirs(root);
      const dir = mkTmp('landing-gate-cache-train-');
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      initRepo(dir);
      runOk(dir, ['commit', '-q', '--allow-empty', '-m', 'train']);
      const config = { gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }], cachePaths: [] };
      const logFile = path.join(root, 'logs', 'job-1.log');
      const result = await gate.runGate({
        cwd: root, dir, config, job: { id: 'job-1', tip: 'tip-1' },
        built, token: 'tok', root, logFile, sourceDir: root,
      });
      return { result, calls, log: fs.readFileSync(logFile, 'utf8') };
    } finally {
      Object.assign(landingTrain, saved);
    }
  }

  test('built.changedBase is exported as LAND_CHANGED_BASE and named in the [gate] line', async (t) => {
    const strict = await runGateCapturingEnv(t, { train: 'train-1', base: 'base-1', changedBase: 'strict-1', tree: 'tree-1' });
    assert.strictEqual(strict.result.verdict, 'PASS');
    assert.strictEqual(strict.calls.length, 1);
    assert.strictEqual(strict.calls[0].options.extra.LAND_CHANGED_BASE, 'strict-1');
    assert.strictEqual(strict.calls[0].options.extra.LAND_BASE, 'base-1', 'the plan base is untouched');
    assert.match(strict.log, /changedBase=strict-1/, 'the run header names the strict base');
    assert.match(strict.log, /\[gate\] job=job-1 train=train-1 base=base-1 tip=tip-1 tree=tree-1 changedBase=strict-1/);
  });

  test('without built.changedBase the export is LAND_BASE itself -- today\'s behaviour, byte for byte', async (t) => {
    const plain = await runGateCapturingEnv(t, { train: 'train-1', base: 'base-1', tree: 'tree-1' });
    assert.strictEqual(plain.result.verdict, 'PASS');
    assert.strictEqual(plain.calls[0].options.extra.LAND_CHANGED_BASE, 'base-1');
    assert.match(plain.log, /changedBase=base-1/);
  });
});

// The main verifier's gate cap is raised to VERIFIER_GATE_TIMEOUT_SECONDS; a train keeps
// its configured cap exactly, and a configured cap above the verifier's is never lowered.
describe('gateTimeoutSeconds: the verifier gets its own cap, a train keeps the configured one', () => {
  test('a verifier job is bounded by the verifier cap, a train by its entry', () => {
    const entry = { name: 'commit-gate', run: 'true', timeoutSeconds: 10800 };
    assert.equal(gate.VERIFIER_GATE_TIMEOUT_SECONDS, 21600);
    assert.equal(gate.gateTimeoutSeconds(entry, { id: 'verify-main-abc', kind: 'verifier' }), 21600);
    assert.equal(gate.gateTimeoutSeconds(entry, { id: 'j1' }), 10800);
    assert.equal(gate.gateTimeoutSeconds(entry, { id: 'j2', kind: 'train' }), 10800);
  });

  test('a configured cap above the verifier cap is kept for the verifier too', () => {
    const entry = { name: 'commit-gate', run: 'true', timeoutSeconds: 30000 };
    assert.equal(gate.gateTimeoutSeconds(entry, { kind: 'verifier' }), 30000);
  });
});

// ================================================================================================
// The pre-gate DEPS reconciliation and its deps TREE.
// ================================================================================================
// A train tree borrows the integrator checkout's install (`linkCachePaths`) and carries tracked files
// only. When main's lockfile moves a package and nobody re-installs the shared checkout, the tree's
// manifest and its borrowed install disagree, and tools/test-gate.sh's `deps` preflight FAILs (exit 76)
// on a mismatch that tested nothing. `deps-tree.js#ensureTreeDeps` runs the SAME check the `deps` phase
// reaches (`tools/deps-doctor.js#checkTree`) against the train tree and, on a mismatch, relinks the
// tree's cache paths from a REUSABLE deps tree built once per (lockfile + workspace manifests) key.
// The temp repos here are real fs trees; `run` (the npm runner) is always injected, so no npm and no
// network is ever reached, and `resolveInstalledVersion`'s walk-up finds nothing above them.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

// A temp repository whose root manifest declares `deps`, with the lockfile committed beside it. The
// `packages/<ctm>` sub-manifest is deliberately absent, so `checkTree`'s only verdict is the root's.
function mkTreeRepo(t, { deps = { leftpad: '1.0.0' }, lock = true } = {}) {
  const dir = mkTmp('landing-deps-tree-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initRepo(dir);
  writeJson(path.join(dir, 'package.json'), { name: 'tree', version: '1.0.0', dependencies: deps });
  if (lock) writeJson(path.join(dir, 'package-lock.json'), { name: 'tree', lockfileVersion: 3, requires: true, packages: {} });
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-q', '-m', 'tree']);
  return dir;
}

// A temp repository whose ROOT manifest is an npm workspace, with `packages/<ctm>` wanting one
// version of a package the root also wants — the shape `train.js#linkWorkspacePackages` shadows.
function mkWorkspaceRepo(t) {
  const dir = mkTmp('landing-deps-shadow-train-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initRepo(dir);
  writeJson(path.join(dir, 'package.json'), {
    name: 'tree', version: '1.0.0', private: true, workspaces: ['packages/*'], devDependencies: { '@playwright/test': '^1.59.1' },
  });
  writeJson(path.join(dir, CTM_DIR, 'package.json'), {
    name: '@memda/ctm', version: '1.0.0', devDependencies: { '@playwright/test': '1.59.1' },
  });
  writeJson(path.join(dir, 'package-lock.json'), { name: 'tree', lockfileVersion: 3, requires: true, packages: {} });
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-q', '-m', 'tree']);
  return dir;
}

// Mark a deps tree READY at a chosen LRU clock (mtime of `.ready`).
function mkReadyTree(root, key, mtimeMs) {
  const dir = path.join(root, key);
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.ready'), JSON.stringify({ key }));
  if (mtimeMs !== undefined) fs.utimesSync(path.join(dir, '.ready'), new Date(mtimeMs), new Date(mtimeMs));
  return dir;
}

// Plant an ordinary (non-workspace) package into a `node_modules` dir.
function plantDep(nodeModules, name, version = '1.0.0') {
  writeJson(path.join(nodeModules, name, 'package.json'), { name, version });
}

// Plant npm's workspace link into a `node_modules` dir: `<name> -> <relative>/<sub>`, the shape
// `npm ci` writes for `@memda/shared -> ../../packages/shared`. `sub` is relative to `repoDir`, the
// tree the workspace manifests live in (NOT the nested node_modules dir).
function plantWorkspace(nodeModules, repoDir, name, sub) {
  const link = path.join(nodeModules, name);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(link), path.join(repoDir, sub)), link, 'dir');
}

describe('the deps tree is a reusable, bounded install keyed by the tree\'s own lockfile', () => {
  test('the key is 16 hex, stable per content, and changes with the lockfile or a manifest', async (t) => {
    const dir = mkTreeRepo(t);
    const key = await depsTree.depsTreeKey(dir);
    assert.match(key, /^[0-9a-f]{16}$/);
    assert.strictEqual(await depsTree.depsTreeKey(dir), key, 'the same content hashes to the same key');
    writeJson(path.join(dir, 'package.json'), { name: 'tree', version: '1.0.0', dependencies: { leftpad: '2.0.0' } });
    assert.notStrictEqual(await depsTree.depsTreeKey(dir), key, 'a changed manifest is a different install');
    writeJson(path.join(dir, 'package.json'), { name: 'tree', version: '1.0.0', dependencies: { leftpad: '1.0.0' } });
    assert.strictEqual(await depsTree.depsTreeKey(dir), key, 'and reverting it comes back');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{ "changed": true }');
    assert.notStrictEqual(await depsTree.depsTreeKey(dir), key, 'a changed lockfile is a different install');
  });

  test('a READY tree is reused: no build, no npm, and the borrow is relinked from it', async (t) => {
    const dir = mkTreeRepo(t);
    const key = await depsTree.depsTreeKey(dir);
    const depsDir = mkReadyTree(depsTree.depsTreesRoot(dir), key, Date.now());
    plantDep(path.join(depsDir, 'node_modules'), 'left-pad', '1.0.0');
    const calls = [];
    const run = async (command, options) => { calls.push({ command, options }); return { status: 0 }; };
    const lines = [];
    const res = await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: (l) => lines.push(l), run });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.checked, true);
    assert.strictEqual(res.mismatch, true, 'the tree DID disagree with its borrow');
    assert.strictEqual(res.reused, true);
    assert.strictEqual(res.built, false);
    assert.strictEqual(calls.length, 0, 'reuse never runs npm');
    assert.strictEqual(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false, 'the borrow is a real dir (a link farm)');
    assert.ok(fs.realpathSync(path.join(dir, 'node_modules', 'left-pad')).startsWith(fs.realpathSync(path.join(depsDir, 'node_modules'))), 'the borrow comes from the deps tree');
    assert.match(lines.join('\n'), new RegExp(`\\[deps\\] reuse ${key}`));
  });

  test('a missing tree is built under the lock, marked READY, linked, and pruned after', async (t) => {
    const dir = mkTreeRepo(t);
    const key = await depsTree.depsTreeKey(dir);
    const depsDir = depsTree.depsTreeDir(dir, key);
    const calls = [];
    const run = async (command, options) => {
      calls.push({ command, options });
      plantDep(path.join(options.cwd, 'node_modules'), 'left-pad', '1.0.0');
      return { status: 0 };
    };
    const lines = [];
    const res = await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: (l) => lines.push(l), run });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.built, true);
    assert.strictEqual(res.reused, false);
    assert.strictEqual(calls.length, 1, 'exactly one install');
    assert.strictEqual(calls[0].options.cwd, depsDir, 'the install runs IN the deps tree');
    assert.match(calls[0].command, /npm ci/);
    const ready = JSON.parse(fs.readFileSync(path.join(depsDir, '.ready'), 'utf8'));
    assert.strictEqual(ready.key, key);
    assert.ok(ready.tip && ready.at, 'the marker records the tip and the time');
    assert.strictEqual(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false, 'the built install is borrowed as a farm');
    assert.ok(fs.realpathSync(path.join(dir, 'node_modules', 'left-pad')).startsWith(fs.realpathSync(path.join(depsDir, 'node_modules'))));
    assert.match(lines.join('\n'), new RegExp(`\\[deps\\] built ${key} in `));
    assert.strictEqual(fs.existsSync(path.join(depsTree.depsTreesRoot(dir), `${key}.lock`)), false, 'the lock is released');
  });

  test('a tree with no lockfile builds with `npm install --no-save`, under the caller\'s bound', async (t) => {
    const dir = mkTreeRepo(t, { lock: false });
    const depsDir = depsTree.depsTreeDir(dir, await depsTree.depsTreeKey(dir));
    const calls = [];
    const run = async (command, options) => {
      calls.push({ command, options });
      fs.mkdirSync(path.join(options.cwd, 'node_modules'), { recursive: true });
      return { status: 0 };
    };
    const res = await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: () => {}, run, timeoutMs: 4242 });
    assert.strictEqual(res.built, true);
    assert.strictEqual(calls.length, 1);
    assert.match(calls[0].command, /npm install --no-save/);
    assert.strictEqual(calls[0].options.timeoutMs, 4242, 'the caller\'s bound reaches the runner');
    assert.strictEqual(calls[0].options.cwd, depsDir);
  });

  test('a FAILED build removes the tree and reports not-ok, never linking a half-built install', async (t) => {
    const dir = mkTreeRepo(t);
    const key = await depsTree.depsTreeKey(dir);
    const depsDir = depsTree.depsTreeDir(dir, key);
    const run = async () => ({ status: 1 });
    const lines = [];
    const res = await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: (l) => lines.push(l), run });
    assert.strictEqual(res.ok, false, 'the caller must see the mismatch was not repaired');
    assert.strictEqual(res.built, false);
    assert.strictEqual(res.reused, false);
    assert.strictEqual(res.reason, 'install exited 1');
    assert.strictEqual(fs.existsSync(depsDir), false, 'the half-built tree is gone');
    assert.match(lines.join('\n'), new RegExp(`\\[deps\\] build failed ${key}: install exited 1`));
    assert.strictEqual(fs.existsSync(path.join(dir, 'node_modules')), false, 'nothing was linked from a failed build');
    assert.strictEqual(fs.existsSync(path.join(depsTree.depsTreesRoot(dir), `${key}.lock`)), false, 'the lock is released');
  });

  test('a tree that already satisfies its borrow is left alone: no tree, no link, no npm', async (t) => {
    const dir = mkTreeRepo(t, { deps: {} });
    const run = async () => { throw new Error('a matching tree must not install anything'); };
    const res = await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: () => {}, run });
    assert.strictEqual(res.checked, true);
    assert.strictEqual(res.mismatch, false, 'the ordinary case is a no-op');
    assert.strictEqual(fs.existsSync(path.join(dir, 'node_modules')), false);
    assert.strictEqual(fs.existsSync(depsTree.depsTreesRoot(dir)), false, 'no deps tree was even created');
  });

  test('a build in progress (a held lock) is never contended: the gate keeps today\'s borrow', async (t) => {
    const dir = mkTreeRepo(t);
    const key = await depsTree.depsTreeKey(dir);
    const root = depsTree.depsTreesRoot(dir);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, `${key}.lock`), `${process.pid}\n`);
    const run = async () => { throw new Error('a held lock must stop the build'); };
    const lines = [];
    const res = await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: (l) => lines.push(l), run });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.built, false);
    assert.strictEqual(res.reason, 'locked');
    assert.match(lines.join('\n'), new RegExp(`\\[deps\\] build busy ${key}`));
    assert.strictEqual(fs.existsSync(path.join(dir, 'node_modules')), false, 'the borrow is untouched');
  });
});

describe('the deps tree is bounded: prune keeps the newest and skips a locked key', () => {
  test('keeps MAX newest by `.ready` mtime and reaps an unlocked older/half-built dir', async (t) => {
    const dir = mkTreeRepo(t);
    const root = depsTree.depsTreesRoot(dir);
    fs.mkdirSync(root, { recursive: true });
    const newest = mkReadyTree(root, 'aaaa', 3_000_000);
    const middle = mkReadyTree(root, 'bbbb', 2_000_000);
    const oldest = mkReadyTree(root, 'cccc', 1_000_000);
    const halfBuilt = path.join(root, 'dddd');
    fs.mkdirSync(halfBuilt, { recursive: true });
    // The OLDEST ready tree is held by THIS live process: it must never be reaped.
    fs.writeFileSync(path.join(root, 'cccc.lock'), `${process.pid}\n`);
    const lines = [];
    const first = await depsTree.pruneDepsTrees(dir, { keep: 2, log: (l) => lines.push(l) });
    assert.deepStrictEqual([...first.skipped].sort(), ['cccc']);
    assert.deepStrictEqual([...first.pruned].sort(), ['dddd'], 'the half-built dir is reaped');
    assert.strictEqual(fs.existsSync(newest), true);
    assert.strictEqual(fs.existsSync(middle), true);
    assert.strictEqual(fs.existsSync(oldest), true, 'a locked key is never reaped');
    assert.strictEqual(fs.existsSync(halfBuilt), false);
    // Release the lock: the oldest is over the cap and goes.
    fs.rmSync(path.join(root, 'cccc.lock'));
    const second = await depsTree.pruneDepsTrees(dir, { keep: 2, log: (l) => lines.push(l) });
    assert.deepStrictEqual([...second.pruned].sort(), ['cccc']);
    assert.strictEqual(fs.existsSync(oldest), false);
    assert.match(lines.join('\n'), /\[deps\] pruned cccc/);
    assert.match(lines.join('\n'), /\[deps\] pruned dddd/);
  });

  test('keep: 0 reaps every unlocked READY tree', async (t) => {
    const dir = mkTreeRepo(t);
    const root = depsTree.depsTreesRoot(dir);
    fs.mkdirSync(root, { recursive: true });
    const a = mkReadyTree(root, 'aaaa', 2_000_000);
    const b = mkReadyTree(root, 'bbbb', 1_000_000);
    const res = await depsTree.pruneDepsTrees(dir, { keep: 0, log: () => {} });
    assert.deepStrictEqual([...res.pruned].sort(), ['aaaa', 'bbbb']);
    assert.strictEqual(fs.existsSync(a), false);
    assert.strictEqual(fs.existsSync(b), false);
  });

  test('the cap is `LAND_DEPS_TREES_MAX` through the sanctioned accessor, default 2 in source', () => {
    assert.strictEqual(depsTree.LAND_DEPS_TREES_MAX_DEFAULT, 2);
    assert.strictEqual(depsTree.depsTreesMax(), 2);
    process.env.LAND_DEPS_TREES_MAX = '5';
    try {
      assert.strictEqual(depsTree.depsTreesMax(), 5);
      process.env.LAND_DEPS_TREES_MAX = '0';
      assert.strictEqual(depsTree.depsTreesMax(), 0);
    } finally {
      delete process.env.LAND_DEPS_TREES_MAX;
    }
  });

  test('an unparseable `LAND_DEPS_TREES_MAX` falls back to the source default (never a silent 0-cap)', () => {
    process.env.LAND_DEPS_TREES_MAX = 'not-a-number';
    try {
      assert.strictEqual(depsTree.depsTreesMax(), 2);
    } finally {
      delete process.env.LAND_DEPS_TREES_MAX;
    }
  });
});

describe('the link is from the deps tree ALONE — the shared install it replaced is never written', () => {
  test('a real tree-local directory is never replaced, and the borrowed source is untouched', async (t) => {
    // The "integrator checkout's install": a directory OUTSIDE the tree, borrowed through a symlink.
    const shared = mkTmp('landing-deps-shared-');
    t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
    writeJson(path.join(shared, 'leftpad', 'package.json'), { name: 'leftpad', version: '2.0.0' });
    const dir = mkTreeRepo(t);
    fs.symlinkSync(shared, path.join(dir, 'node_modules'), 'dir');
    const listing = fs.readdirSync(shared).sort();
    const mtime = fs.statSync(shared).mtimeMs;
    const key = await depsTree.depsTreeKey(dir);
    const depsDir = mkReadyTree(depsTree.depsTreesRoot(dir), key, Date.now());
    plantDep(path.join(depsDir, 'node_modules'), 'left-pad', '1.0.0');
    const run = async () => { throw new Error('a READY tree must be reused, not rebuilt'); };
    // A REAL directory at a cache path is tree-local and wins over any link.
    fs.mkdirSync(path.join(dir, CTM_DIR, 'node_modules'), { recursive: true });
    const res = await depsTree.ensureTreeDeps(dir, {
      cachePaths: ['node_modules', `${CTM_DIR}/node_modules`], log: () => {}, run,
    });
    assert.strictEqual(res.reused, true);
    assert.strictEqual(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false, 'today\'s borrowed symlink is replaced by the farm');
    assert.ok(fs.realpathSync(path.join(dir, 'node_modules', 'left-pad')).startsWith(fs.realpathSync(path.join(depsDir, 'node_modules'))), '…and its entries come from the deps tree');
    assert.strictEqual(fs.lstatSync(path.join(dir, CTM_DIR, 'node_modules')).isSymbolicLink(), false, 'a real dir is never replaced');
    assert.deepStrictEqual(fs.readdirSync(shared).sort(), listing, 'the shared install is untouched');
    assert.strictEqual(fs.statSync(shared).mtimeMs, mtime, 'and so is its mtime');
  });

  test('a workspace link resolves inside the TRAIN, an ordinary dep into the deps tree — root and nested', async (t) => {
    const dir = mkTreeRepo(t);
    // The TRAIN's own workspace source — the code under test. A whole-dir borrow would shadow it.
    writeJson(path.join(dir, SHARED_DIR, 'package.json'), { name: '@ws/shared', version: '1.0.0' });
    fs.writeFileSync(path.join(dir, SHARED_DIR, 'marker.txt'), 'train');
    const key = await depsTree.depsTreeKey(dir); // AFTER the workspace file, so the key matches what ensure computes
    const depsDir = mkReadyTree(depsTree.depsTreesRoot(dir), key, Date.now());
    // The deps tree's install: a workspace link and an ordinary package, at the root AND nested.
    plantWorkspace(path.join(depsDir, 'node_modules'), depsDir, '@ws/shared', SHARED_DIR);
    plantDep(path.join(depsDir, 'node_modules'), 'left-pad', '1.0.0');
    plantWorkspace(path.join(depsDir, CTM_DIR, 'node_modules'), depsDir, '@ws/shared', SHARED_DIR);
    plantDep(path.join(depsDir, CTM_DIR, 'node_modules'), 'left-pad', '1.0.0');
    // `.bin` is an ordinary entry whose own relative target must still resolve through the farm.
    plantDep(path.join(depsDir, 'node_modules'), 'acorn', '1.0.0');
    writeJson(path.join(depsDir, 'node_modules', 'acorn', 'bin', 'acorn.js'), { name: 'acorn' });
    fs.mkdirSync(path.join(depsDir, 'node_modules', '.bin'), { recursive: true });
    fs.symlinkSync(path.join('..', 'acorn', 'bin', 'acorn.js'), path.join(depsDir, 'node_modules', '.bin', 'acorn'));
    writeJson(path.join(depsDir, SHARED_DIR, 'package.json'), { name: '@ws/shared', version: '1.0.0' });
    fs.writeFileSync(path.join(depsDir, SHARED_DIR, 'marker.txt'), 'deps-stale');
    const run = async () => { throw new Error('a READY tree must be reused, not rebuilt'); };
    const res = await depsTree.ensureTreeDeps(dir, {
      cachePaths: ['node_modules', `${CTM_DIR}/node_modules`], log: () => {}, run,
    });
    assert.strictEqual(res.reused, true);
    for (const rel of ['node_modules', `${CTM_DIR}/node_modules`]) {
      const nm = path.join(dir, rel);
      assert.strictEqual(fs.lstatSync(nm).isSymbolicLink(), false, `${rel} is a real dir (a link farm), not one symlink`);
      assert.strictEqual(fs.realpathSync(path.join(nm, '@ws/shared')), fs.realpathSync(path.join(dir, SHARED_DIR)), `${rel}: the workspace link realpaths inside the TRAIN`);
      assert.strictEqual(fs.readFileSync(path.join(nm, '@ws/shared', 'marker.txt'), 'utf8'), 'train', `${rel}: the code under test is the TRAIN's, never the deps tree's stale copy`);
      assert.ok(fs.realpathSync(path.join(nm, 'left-pad')).startsWith(fs.realpathSync(path.join(depsDir, rel))), `${rel}: an ordinary dep resolves into the deps tree`);
    }
    // `.bin` links are relative into node_modules — they resolve through the farm, not into the train.
    assert.ok(fs.existsSync(path.join(dir, 'node_modules', '.bin', 'acorn')), '.bin entries still resolve through the farm');
    assert.strictEqual(fs.realpathSync(path.join(dir, 'node_modules', '.bin', 'acorn')), fs.realpathSync(path.join(depsDir, 'node_modules', 'acorn', 'bin', 'acorn.js')));
  });

  // The production train's `node_modules` is NOT a whole-dir
  // symlink — `train.js#linkWorkspacePackages` (reached through `addTrainWorktree`, which the gate
  // calls before this seam) makes a REAL directory holding one relative symlink per top-level entry,
  // pointing back into the checkout the train borrows from. A rule that only replaced a symlinked
  // `node_modules` skipped it silently, the train kept the checkout's stale install, and the `deps`
  // phase failed the run on the mismatch the relink claimed to have repaired.
  test('a REAL `node_modules` shadow is a borrow and IS replaced — the row the whole-dir rule missed', async (t) => {
    const shared = mkTmp('landing-deps-shadow-shared-');
    t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
    plantDep(path.join(shared, 'node_modules'), '@playwright/test', '1.64.1');
    plantDep(path.join(shared, 'node_modules'), 'leftpad', '2.0.0');
    const listing = fs.readdirSync(path.join(shared, 'node_modules')).sort();
    const mtime = fs.statSync(path.join(shared, 'node_modules')).mtimeMs;
    const dir = mkWorkspaceRepo(t);
    landingTrain.linkWorkspacePackages(dir, shared);
    assert.strictEqual(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false, 'the shadow is a REAL dir, and its entries are the checkout\'s');
    const key = await depsTree.depsTreeKey(dir);
    const depsDir = mkReadyTree(depsTree.depsTreesRoot(dir), key, Date.now());
    plantDep(path.join(depsDir, 'node_modules'), '@playwright/test', '1.59.1');
    plantDep(path.join(depsDir, 'node_modules'), 'leftpad', '2.0.0');
    const lines = [];
    const run = async () => { throw new Error('a READY tree must be reused, not rebuilt'); };
    const res = await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: (m) => lines.push(m), run });
    assert.strictEqual(res.reused, true);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), false, 'the shadow is a farm now');
    assert.strictEqual(
      fs.realpathSync(path.join(dir, 'node_modules', '@playwright', 'test')),
      fs.realpathSync(path.join(depsDir, 'node_modules', '@playwright', 'test')),
      'the failing package resolves into the DEPS TREE, not the checkout the train borrowed from',
    );
    assert.ok(lines.includes('[deps] after relink: ok'), 'and the run says the relink took');
    assert.deepStrictEqual(fs.readdirSync(path.join(shared, 'node_modules')).sort(), listing, 'the shared install is untouched');
    assert.strictEqual(fs.statSync(path.join(shared, 'node_modules')).mtimeMs, mtime, 'and so is its mtime');
  });

  test('a relink that cannot repair the tree logs `still` — never a silent pass', async (t) => {
    const shared = mkTmp('landing-deps-shadow-shared-');
    t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
    plantDep(path.join(shared, 'node_modules'), '@playwright/test', '1.64.1');
    const dir = mkWorkspaceRepo(t);
    landingTrain.linkWorkspacePackages(dir, shared);
    const key = await depsTree.depsTreeKey(dir);
    const depsDir = mkReadyTree(depsTree.depsTreesRoot(dir), key, Date.now()); // READY, but without the failing package
    const lines = [];
    const run = async () => { throw new Error('a READY tree must be reused, not rebuilt'); };
    await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: (m) => lines.push(m), run });
    assert.ok(fs.existsSync(depsDir), 'the deps tree was still reused');
    assert.ok(
      lines.some((line) => line.startsWith('[deps] after relink: still ') && line.includes('@playwright/test')),
      `the run names what is still wrong: ${JSON.stringify(lines)}`,
    );
  });

  test('a real tree-local install WITH content is still never replaced', async (t) => {
    const dir = mkTreeRepo(t); // the root manifest wants leftpad 1.0.0
    const key = await depsTree.depsTreeKey(dir);
    const depsDir = mkReadyTree(depsTree.depsTreesRoot(dir), key, Date.now());
    plantDep(path.join(depsDir, 'node_modules'), 'left-pad', '1.0.0');
    writeJson(path.join(dir, 'node_modules', 'leftpad', 'package.json'), { name: 'leftpad', version: '0.1.0' });
    fs.writeFileSync(path.join(dir, 'node_modules', 'leftpad', 'marker.txt'), 'tree-local');
    const lines = [];
    const run = async () => { throw new Error('a READY tree must be reused, not rebuilt'); };
    await depsTree.ensureTreeDeps(dir, { cachePaths: ['node_modules'], log: (m) => lines.push(m), run });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'node_modules', 'leftpad', 'marker.txt'), 'utf8'), 'tree-local', 'a real install is left exactly as it was');
    assert.strictEqual(fs.lstatSync(path.join(dir, 'node_modules', 'leftpad')).isSymbolicLink(), false);
    assert.ok(lines.some((line) => line.startsWith('[deps] after relink: still ')), 'and the log says the tree is STILL unrepaired');
  });
});

describe('the gate reconciles a train tree whose borrowed install disagrees with its manifest', () => {
  test('runGate reaches the deps seam with the TRAIN dir, before the gate command', async (t) => {
    const savedTrain = {
      runShell: landingTrain.runShell,
      addTrainWorktree: landingTrain.addTrainWorktree,
      removeTrainWorktree: landingTrain.removeTrainWorktree,
      linkCachePaths: landingTrain.linkCachePaths,
    };
    const savedSeam = depsTree.ensureTreeDeps;
    const reconciled = [];
    const ran = [];
    landingTrain.runShell = async (command, options) => { ran.push({ command, options }); return { status: 0, signal: null }; };
    landingTrain.addTrainWorktree = () => {};
    landingTrain.removeTrainWorktree = () => ({ removed: true });
    landingTrain.linkCachePaths = () => [];
    depsTree.ensureTreeDeps = async (dir, opts) => { reconciled.push({ dir, opts }); return { ok: true, checked: true }; };
    try {
      const root = mkRoot(t);
      state.ensureDirs(root);
      const dir = mkTmp('landing-gate-cache-train-');
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      initRepo(dir);
      runOk(dir, ['commit', '-q', '--allow-empty', '-m', 'train']);
      const config = { gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }], cachePaths: [`${CTM_DIR}/node_modules`] };
      const result = await gate.runGate({
        cwd: root, dir, config, job: { id: 'job-1', tip: 'tip-1' },
        built: { train: 'train-1', base: 'base-1', tree: 'tree-1' },
        token: 'tok', root, logFile: path.join(root, 'logs', 'job-1.log'), sourceDir: root,
      });
      assert.strictEqual(result.verdict, 'PASS');
      assert.strictEqual(reconciled.length, 1, 'the gate reconciles exactly once');
      assert.strictEqual(reconciled[0].dir, dir, 'against the TRAIN dir — the tree under test');
      assert.deepStrictEqual(reconciled[0].opts.cachePaths, [`${CTM_DIR}/node_modules`], 'the borrowed cache paths are handed over');
      assert.strictEqual(reconciled[0].opts.timeoutMs, gate.DEP_MATERIALIZE_TIMEOUT_MS, 'and the gate\'s own bound');
      assert.strictEqual(ran.length, 1, 'and the gate command is the only shell the run needed');
      assert.strictEqual(ran[0].options.cwd, dir);
    } finally {
      Object.assign(landingTrain, savedTrain);
      depsTree.ensureTreeDeps = savedSeam;
    }
  });
});
