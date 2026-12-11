'use strict';

// Launch-time deps preflight/repair for this checkout itself (see
// bin/ctm-deps-preflight.js). The CTM server process dies at `require` time
// on a missing module (e.g. MODULE_NOT_FOUND: parse5),
// before any in-process repair can run — unlike memda, which is a
// supervised child process and repairs itself after the fact via
// lib/memda-deps-repair.js. This preflight closes that gap by reusing the
// SAME marker-guarded attemptDepsRepair primitive.
//
// Repo test rules followed: no process.env mutation at module top level, no
// real npm/subprocess for the lib/CLI seams (every npm call is a stub), tmp
// dirs created via fs.mkdtempSync and removed in a finally/t.after.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { attemptDepsRepair } = require('../lib/memda-deps-repair');
const { checkDeps, checkTree } = require('../../../tools/deps-doctor');
const { runDepsPreflight, markerKeyFor } = require('../bin/ctm-deps-preflight');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const LAUNCH_SCRIPT = path.join(REPO_ROOT, 'tools', 'ctm-launch.sh');

// -----------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------

// Mirrors the memda-supervisor-deps-repair.test.js fixture style: a
// recording fake runNpmForNode that also performs the fixture's own
// "install" side effect (writing the fake package into node_modules) so a
// REAL attemptDepsRepair call's post-install checkDeps() sees a fixed tree.
function makeFixturePkg({ writeOnInstall = true } = {}) {
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-fixture-'));
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'fx', dependencies: { 'left-pad-fake': '^1.0.0' } }, null, 2)
  );
  fs.mkdirSync(path.join(pkgDir, 'node_modules'), { recursive: true });

  const calls = [];
  const runNpmForNode = async (opts) => {
    calls.push({ cwd: opts.cwd, nodePath: opts.nodePath, args: opts.args });
    if (writeOnInstall) {
      const depDir = path.join(pkgDir, 'node_modules', 'left-pad-fake');
      fs.mkdirSync(depDir, { recursive: true });
      fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    }
    return { err: null, stdout: '', stderr: '', command: `node <stub-npm-cli.js> ${opts.args.join(' ')}` };
  };
  runNpmForNode.calls = calls;

  return { pkgDir, runNpmForNode };
}

function makeOkFixturePkg() {
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-ok-'));
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: 'fx', dependencies: {} }, null, 2)
  );
  fs.mkdirSync(path.join(pkgDir, 'node_modules'), { recursive: true });
  return pkgDir;
}

function rm(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

// A wrapper that forwards a fake runNpmForNode through the REAL
// attemptDepsRepair.
function makeInjectedAttemptDepsRepair(runNpmForNode) {
  return (opts) => attemptDepsRepair({ ...opts, runNpmForNode });
}

// -----------------------------------------------------------------------
// T1: lib — first repair attempt runs the fixed CTM npm args, writes marker
// -----------------------------------------------------------------------

test('T1: attemptDepsRepair via runDepsPreflight repairs a broken tree with the fixed CTM npm args and writes a marker', async () => {
  const { pkgDir, runNpmForNode } = makeFixturePkg();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-marker-'));
  try {
    const nodeBin = '/fake/node';
    const verdictBefore = checkDeps(pkgDir);
    assert.equal(verdictBefore.ok, false, 'fixture must start broken');

    const result = await runDepsPreflight({
      pkgDir,
      nodeBin,
      markerDir,
      repair: true,
      checkDeps,
      attemptDepsRepair: makeInjectedAttemptDepsRepair(runNpmForNode),
      log: () => {},
      stdout: () => {},
    });

    assert.equal(runNpmForNode.calls.length, 1, 'repair attempted exactly once');
    assert.equal(runNpmForNode.calls[0].cwd, pkgDir);
    assert.equal(runNpmForNode.calls[0].nodePath, nodeBin);
    assert.deepEqual(runNpmForNode.calls[0].args, ['install', '--no-audit', '--no-fund', '--loglevel=warn']);
    assert.equal(result.exitCode, 0, 'post-repair verdict is ok');

    // The marker key folds in the resolved pkgDir (sha256-truncated),
    // not just the manifest hash — see markerKeyFor's header comment for why a
    // manifest-only key is unsafe across a shared marker dir (e.g. $HOME/.memda/logs
    // shared by every worktree + the live checkout).
    const markerKey = markerKeyFor(pkgDir, verdictBefore.manifestHash);
    const markerPath = path.join(markerDir, `deps-repair-${markerKey}.json`);
    assert.ok(fs.existsSync(markerPath), 'marker file must exist in markerDir, keyed by manifest+pkgDir');
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(marker.result.ok, true);
  } finally {
    rm(pkgDir, markerDir);
  }
});

// -----------------------------------------------------------------------
// T2: lib — marker pre-written (under the manifest+pkgDir key) short-circuits
// -----------------------------------------------------------------------

test('T2: a pre-existing marker for the same manifest+pkgDir key skips npm entirely (marker_exists)', async () => {
  const { pkgDir, runNpmForNode } = makeFixturePkg();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-marker-'));
  try {
    const verdict = checkDeps(pkgDir);
    const markerKey = markerKeyFor(pkgDir, verdict.manifestHash);
    fs.writeFileSync(
      path.join(markerDir, `deps-repair-${markerKey}.json`),
      JSON.stringify({ at: new Date().toISOString(), pid: 1, manifestHash: markerKey, result: { ok: false } })
    );

    const result = await runDepsPreflight({
      pkgDir,
      nodeBin: '/fake/node',
      markerDir,
      repair: true,
      checkDeps,
      attemptDepsRepair: makeInjectedAttemptDepsRepair(runNpmForNode),
      log: () => {},
      stdout: () => {},
    });

    assert.equal(runNpmForNode.calls.length, 0, 'npm must not be invoked when the marker already exists');
    assert.equal(result.exitCode, 76);
    assert.equal(result.repair.detail, 'marker_exists');
  } finally {
    rm(pkgDir, markerDir);
  }
});

// -----------------------------------------------------------------------
// T3: lib — repair:false never touches npm, never writes a marker
// -----------------------------------------------------------------------

test('T3: repair:false on a broken tree never calls npm and writes no marker', async () => {
  const { pkgDir, runNpmForNode } = makeFixturePkg();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-marker-'));
  try {
    const result = await runDepsPreflight({
      pkgDir,
      nodeBin: '/fake/node',
      markerDir,
      repair: false,
      checkDeps,
      attemptDepsRepair: makeInjectedAttemptDepsRepair(runNpmForNode),
      log: () => {},
      stdout: () => {},
    });

    assert.equal(runNpmForNode.calls.length, 0, 'npm must never run without --repair');
    assert.equal(result.exitCode, 76);
    assert.equal(result.repair, null);
    assert.deepEqual(fs.readdirSync(markerDir), [], 'no marker written');
  } finally {
    rm(pkgDir, markerDir);
  }
});

// -----------------------------------------------------------------------
// T4: lib — an already-ok tree never repairs
// -----------------------------------------------------------------------

test('T4: an ok tree short-circuits with exit 0 and never calls npm', async () => {
  const pkgDir = makeOkFixturePkg();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-marker-'));
  try {
    let npmCalls = 0;
    const attemptDepsRepairSpy = async () => { npmCalls += 1; return { attempted: false, ok: true, detail: 'tree_ok' }; };

    const result = await runDepsPreflight({
      pkgDir,
      nodeBin: '/fake/node',
      markerDir,
      repair: true,
      checkDeps,
      attemptDepsRepair: attemptDepsRepairSpy,
      log: () => {},
      stdout: () => {},
    });

    assert.equal(npmCalls, 0, 'attemptDepsRepair must not even be invoked when the doctor verdict is already ok');
    assert.equal(result.exitCode, 0);
    assert.equal(result.repair, null);
    assert.deepEqual(fs.readdirSync(markerDir), []);
  } finally {
    rm(pkgDir, markerDir);
  }
});

// -----------------------------------------------------------------------
// T5: CLI — spawnSync, ok fixture exits 0 / broken fixture without --repair exits 76
// -----------------------------------------------------------------------

test('T5: CLI — an ok fixture exits 0 and stdout contains "fx: OK"', () => {
  const pkgDir = makeOkFixturePkg();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-cli-'));
  try {
    const cliPath = path.join(__dirname, '..', 'bin', 'ctm-deps-preflight.js');
    const res = spawnSync(process.execPath, [cliPath, pkgDir, '--node', process.execPath, '--marker-dir', markerDir], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /fx: OK/);
  } finally {
    rm(pkgDir, markerDir);
  }
});

test('T5: CLI — a broken fixture without --repair exits 76 and writes no marker', () => {
  const { pkgDir } = makeFixturePkg();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-cli-'));
  try {
    const cliPath = path.join(__dirname, '..', 'bin', 'ctm-deps-preflight.js');
    const res = spawnSync(process.execPath, [cliPath, pkgDir, '--node', process.execPath, '--marker-dir', markerDir], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 76);
    assert.deepEqual(fs.readdirSync(markerDir), [], 'no marker written without --repair');
  } finally {
    rm(pkgDir, markerDir);
  }
});

// -----------------------------------------------------------------------
// T6: launch script — CTM_LAUNCH_PRINT_CHOICE never triggers a repair
// -----------------------------------------------------------------------

test('T6: ctm-launch.sh under CTM_LAUNCH_PRINT_CHOICE runs the doctor check but never repairs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-launch-deps-'));
  try {
    const res = spawnSync('bash', [LAUNCH_SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CTM_LAUNCH_PRINT_CHOICE: '1',
        CTM_LAUNCH_NODE_BIN: process.execPath,
        CTM_DEPS_LOG_DIR: tmpDir,
      },
    });
    assert.equal(res.status, 0, res.stderr);

    const logPath = path.join(tmpDir, 'ctm-boot-deps-check.log');
    assert.ok(fs.existsSync(logPath), 'deps check log must be written');
    const log = fs.readFileSync(logPath, 'utf8');
    assert.match(log, /=== ctm ===/);

    const markerFiles = fs.readdirSync(tmpDir).filter((f) => f.startsWith('deps-repair-'));
    assert.deepEqual(markerFiles, [], 'repair must be off under CTM_LAUNCH_PRINT_CHOICE — no marker written');
  } finally {
    rm(tmpDir);
  }
});

// -----------------------------------------------------------------------
// T7: two distinct trees sharing one markerDir + identical package.json (so
// identical manifest hash) both get their own repair attempt — the whole point
// of folding pkgDir into the marker key.
// -----------------------------------------------------------------------

test('T7: two fixture pkg dirs with an identical package.json sharing ONE markerDir both get repaired, with distinct markers', async () => {
  const fixtureA = makeFixturePkg();
  const fixtureB = makeFixturePkg();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-deps-preflight-shared-marker-'));
  try {
    const verdictA = checkDeps(fixtureA.pkgDir);
    const verdictB = checkDeps(fixtureB.pkgDir);
    assert.equal(verdictA.manifestHash, verdictB.manifestHash, 'fixtures must share one manifest hash for this test to be meaningful');
    assert.notEqual(fixtureA.pkgDir, fixtureB.pkgDir);

    const resultA = await runDepsPreflight({
      pkgDir: fixtureA.pkgDir,
      nodeBin: '/fake/node',
      markerDir,
      repair: true,
      checkDeps,
      attemptDepsRepair: makeInjectedAttemptDepsRepair(fixtureA.runNpmForNode),
      log: () => {},
      stdout: () => {},
    });
    const resultB = await runDepsPreflight({
      pkgDir: fixtureB.pkgDir,
      nodeBin: '/fake/node',
      markerDir,
      repair: true,
      checkDeps,
      attemptDepsRepair: makeInjectedAttemptDepsRepair(fixtureB.runNpmForNode),
      log: () => {},
      stdout: () => {},
    });

    assert.equal(resultA.exitCode, 0, 'tree A repaired');
    assert.equal(resultB.exitCode, 0, 'tree B repaired independently, despite the shared markerDir');
    assert.equal(fixtureA.runNpmForNode.calls.length, 1, 'fake npm called once for tree A');
    assert.equal(fixtureB.runNpmForNode.calls.length, 1, 'fake npm called once for tree B');

    const markerKeyA = markerKeyFor(fixtureA.pkgDir, verdictA.manifestHash);
    const markerKeyB = markerKeyFor(fixtureB.pkgDir, verdictB.manifestHash);
    assert.notEqual(markerKeyA, markerKeyB, 'distinct trees must get distinct marker keys');

    const markerFiles = fs.readdirSync(markerDir).filter((f) => f.startsWith('deps-repair-'));
    assert.equal(markerFiles.length, 2, 'two distinct marker files, one per tree');
    assert.ok(fs.existsSync(path.join(markerDir, `deps-repair-${markerKeyA}.json`)));
    assert.ok(fs.existsSync(path.join(markerDir, `deps-repair-${markerKeyB}.json`)));
  } finally {
    rm(fixtureA.pkgDir, fixtureB.pkgDir, markerDir);
  }
});

// -----------------------------------------------------------------------
// deps-doctor --dev (devDependencies on request), and a
// whole-tree check whose remedy names the checkout that owns node_modules.
// -----------------------------------------------------------------------

const DOCTOR_CLI = path.join(REPO_ROOT, 'tools', 'deps-doctor.js');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function installFake(nodeModules, name, version) {
  fs.mkdirSync(path.join(nodeModules, name), { recursive: true });
  fs.writeFileSync(path.join(nodeModules, name, 'package.json'), JSON.stringify({ name, version }));
}

test('deps-doctor --dev reports a missing dependency (rc 76); a devDependency gap shows only with --dev', () => {
  const pkgDir = tmpDir('deps-doctor-dev-');
  try {
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: 'fx', dependencies: { 'real-dep': '^1.0.0' }, devDependencies: { 'dev-only-gap': '^3.0.0' },
    }));
    installFake(path.join(pkgDir, 'node_modules'), 'real-dep', '1.2.0');

    const without = spawnSync(process.execPath, [DOCTOR_CLI, pkgDir], { encoding: 'utf8' });
    assert.equal(without.status, 0, without.stdout + without.stderr);
    assert.ok(checkDeps(pkgDir).ok);
    assert.equal(checkDeps(pkgDir, { includeDev: false }).missing.length, 0);

    const withDev = spawnSync(process.execPath, [DOCTOR_CLI, pkgDir, '--dev'], { encoding: 'utf8' });
    assert.equal(withDev.status, 76, withDev.stdout + withDev.stderr);
    assert.match(withDev.stdout, /missing: dev-only-gap \(wanted \^3\.0\.0\)/);
    const verdict = checkDeps(pkgDir, { includeDev: true });
    assert.deepEqual(verdict.missing, [{ name: 'dev-only-gap', wanted: '^3.0.0' }]);

    // Same buckets as dependencies: an installed-but-wrong devDependency is `invalid`.
    installFake(path.join(pkgDir, 'node_modules'), 'dev-only-gap', '2.0.0');
    assert.deepEqual(checkDeps(pkgDir, { includeDev: true }).invalid, [{ name: 'dev-only-gap', wanted: '^3.0.0', found: '2.0.0' }]);

    // A plain missing dependency fails with and without --dev.
    fs.rmSync(path.join(pkgDir, 'node_modules', 'real-dep'), { recursive: true });
    const plain = spawnSync(process.execPath, [DOCTOR_CLI, pkgDir], { encoding: 'utf8' });
    assert.equal(plain.status, 76);
    assert.match(plain.stdout, /missing: real-dep/);
  } finally {
    rm(pkgDir);
  }
});

test('checkTree through a node_modules symlink names the owning checkout in the remedy', () => {
  const root = tmpDir('deps-tree-');
  const owner = tmpDir('deps-tree-owner-');
  try {
    const project = path.join(root, 'packages', 'ctm');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({
      name: 'ctm-fx', dependencies: { present: '^1.0.0', 'openid-client': '6.8.8' },
    }));
    installFake(path.join(owner, 'node_modules'), 'present', '1.0.0');
    fs.symlinkSync(path.join(owner, 'node_modules'), path.join(project, 'node_modules'), 'dir');

    const tree = checkTree(root);
    assert.equal(tree.ok, false);
    assert.deepEqual(tree.results.map((r) => r.sub), ['packages/ctm'], 'dirs without a package.json are not checked');
    const failing = tree.results[0];
    assert.equal(failing.ok, false);
    assert.deepEqual(failing.missing, [{ name: 'openid-client', wanted: '6.8.8' }]);
    assert.equal(failing.remedy, `npm --prefix ${fs.realpathSync(owner)} install --no-save`);
    assert.ok(!failing.remedy.includes('--ignore-scripts'));

    // The fix makes the same tree pass.
    installFake(path.join(owner, 'node_modules'), 'openid-client', '6.8.8');
    assert.equal(checkTree(root).ok, true);
  } finally {
    rm(root, owner);
  }
});

test('checkTree checks devDependencies by default and falls back to the package dir when node_modules is absent', () => {
  const root = tmpDir('deps-tree-dev-');
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root-fx', devDependencies: { 'dev-gap': '^1.0.0' } }));
    const tree = checkTree(root);
    assert.equal(tree.ok, false);
    assert.equal(tree.results[0].sub, '');
    assert.equal(tree.results[0].remedy, `npm --prefix ${root} install --no-save`);
    assert.equal(checkTree(root, { includeDev: false }).ok, true);
  } finally {
    rm(root);
  }
});

test('deps-doctor --tree prints one line per dir and exits 0 / 76 / 2', () => {
  const root = tmpDir('deps-tree-cli-');
  const owner = tmpDir('deps-tree-cli-owner-');
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root-fx', dependencies: { present: '^1.0.0' }, devDependencies: { 'dev-ok': '^1.0.0' } }));
    installFake(path.join(root, 'node_modules'), 'present', '1.0.0');
    installFake(path.join(root, 'node_modules'), 'dev-ok', '1.1.0');
    const good = spawnSync(process.execPath, [DOCTOR_CLI, '--tree', root], { encoding: 'utf8' });
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.equal(good.stdout, 'deps: . OK (1 deps, 1 dev)\n');

    const project = path.join(root, 'packages', 'agent');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'md-fx', dependencies: { 'openid-client': '6.8.8' } }));
    fs.symlinkSync(path.join(owner, 'node_modules'), path.join(project, 'node_modules'), 'dir');
    fs.mkdirSync(path.join(owner, 'node_modules'));
    const bad = spawnSync(process.execPath, [DOCTOR_CLI, '--tree', root], { encoding: 'utf8' });
    assert.equal(bad.status, 76, bad.stdout + bad.stderr);
    const lines = bad.stdout.trim().split('\n');
    assert.equal(lines[0], 'deps: . OK (1 deps, 1 dev)');
    assert.equal(lines[1], `deps: packages/agent FAIL missing openid-client (wanted 6.8.8); remedy: npm --prefix ${fs.realpathSync(owner)} install --no-save`);

    fs.writeFileSync(path.join(project, 'package.json'), '{not json');
    const unreadable = spawnSync(process.execPath, [DOCTOR_CLI, '--tree', root], { encoding: 'utf8' });
    assert.equal(unreadable.status, 2, unreadable.stdout + unreadable.stderr);
    assert.equal(spawnSync(process.execPath, [DOCTOR_CLI, '--tree'], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [DOCTOR_CLI], { encoding: 'utf8' }).status, 2);
  } finally {
    rm(root, owner);
  }
});
