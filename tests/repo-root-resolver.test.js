'use strict';

// r12 E1 flowback, part A: packages/shared/repo-root.js `resolveRepoRootByBinDir` — the REPOSITORY ROOT found
// by walking up to the directory that carries the tree's own bin dir.
//
// Why a second resolver and not the marker walk: a caller whose DEPTH differs between the two shipped
// layouts (`packages/agent/lib` in tools, `packages/agent/lib` in the OSS export) cannot count `..`s, and it
// does not own the root manifest the marker walk reads — packages/agent/lib/boot-preflight.js is the caller
// (the export's `path.join(pkgDir, '..')` names `<repo>/packages`, which carries no bin dir, so
// deps-doctor.js was never found there). The bin-dir PROBE answers it: `<dir>/bin/bounded.js` in
// tools, `<dir>/tools/bounded.js` in the export, and the directory that carries one is the root.
//
// The two shapes are modelled exactly as packages/installer/tests/package-scripts-layout.test.js models them,
// with relative directory NAMES in a table and never a `path.join(root, 'bin', …)` window: the
// export's path-literal pass rewrites a resolvable `'bin'` window, and the export row would then
// collapse onto the tools row. Both rows must keep working in the exported copy of this file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveRepoRoot, resolveRepoRootByBinDir, resolveBinDir, binScript, BIN_PROBE_SCRIPT, BIN_PROBE_SCRIPTS,
} = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
const tmpRoots = [];

function makeTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(dir);
  return dir;
}

// Core-root mode (repo-root.js's own MEMDA_CORE_DIR fallback) redirects resolveBinDir/binScript to a
// separate CORE checkout's bin dir whenever the caller's own tree lacks the probe or the named file.
// That is not the layout this file models — its fixtures are the ONLY tree — and its own coverage
// lives in packages/shared/tests/repo-root.test.js. So the ambient variable is neutralized (and
// restored) for the whole file; without this, an operator/CI host that exports MEMDA_CORE_DIR makes
// binScript answer with the real checkout instead of the fixture.
const SAVED_CORE_DIR = process.env.MEMDA_CORE_DIR;
delete process.env.MEMDA_CORE_DIR;

test.after(() => {
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (SAVED_CORE_DIR === undefined) delete process.env.MEMDA_CORE_DIR;
  else process.env.MEMDA_CORE_DIR = SAVED_CORE_DIR;
});

// The two shipped shapes: the bin dir's NAME, and a package directory whose DEPTH differs between
// them (`<root>/memda/lib` vs `<root>/packages/agent/lib`).
const LAYOUTS = [
  { name: 'tools', binDir: 'bin', pkgRel: 'memda' },
  { name: 'oss export', binDir: 'tools', pkgRel: 'packages/agent' },
];

for (const layout of LAYOUTS) {
  test(`resolveRepoRootByBinDir: finds the root from a package dir (${layout.name} layout)`, () => {
    const root = makeTmp(`repo-root-bin-${layout.name.replace(/\W+/g, '-')}-`);
    const pkgDir = path.join(root, layout.pkgRel);
    const libDir = path.join(pkgDir, 'lib');
    fs.mkdirSync(path.join(root, layout.binDir), { recursive: true });
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(path.join(root, layout.binDir, BIN_PROBE_SCRIPT), '// the bin-dir probe\n');

    assert.equal(resolveRepoRootByBinDir(libDir), root, 'from the package lib dir');
    assert.equal(resolveRepoRootByBinDir(pkgDir), root, 'from the package dir');
    assert.equal(resolveRepoRootByBinDir(root), root, 'from the root itself');

    // The root it hands back is exactly the base resolveBinDir probes, so a caller can chain them
    // and name the entry script the way binScript does — which is what boot-preflight.js does.
    assert.equal(resolveBinDir(libDir, { root: resolveRepoRootByBinDir(libDir) }), path.join(root, layout.binDir));
    assert.equal(binScript('deps-doctor.js', libDir, { root: resolveRepoRootByBinDir(libDir) }),
      path.join(root, layout.binDir, 'deps-doctor.js'));
  });

  test(`resolveRepoRootByBinDir: skips sibling packages that carry no bin dir (${layout.name} layout)`, () => {
    const root = makeTmp(`repo-root-bin-deep-${layout.name.replace(/\W+/g, '-')}-`);
    fs.mkdirSync(path.join(root, layout.binDir), { recursive: true });
    fs.writeFileSync(path.join(root, layout.binDir, BIN_PROBE_SCRIPT), '');
    const nested = path.join(root, 'nested', 'deeper', 'deepest');
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(resolveRepoRootByBinDir(nested), root);
  });
}

test('resolveRepoRootByBinDir: the same answer in both shapes, per their own root', () => {
  // The point of the resolver: each tree answers with ITS root, and the package depth never enters
  // the answer. Two independently shaped trees, one rule.
  const answers = LAYOUTS.map((layout) => {
    const root = makeTmp(`repo-root-bin-both-${layout.name.replace(/\W+/g, '-')}-`);
    fs.mkdirSync(path.join(root, layout.binDir), { recursive: true });
    fs.writeFileSync(path.join(root, layout.binDir, BIN_PROBE_SCRIPT), '');
    const libDir = path.join(root, layout.pkgRel, 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    return path.relative(root, resolveRepoRootByBinDir(libDir));
  });
  assert.deepEqual(answers, ['', ''], 'each tree answers with its own root, never the package dir');
});

test('resolveRepoRootByBinDir: throws when no directory above carries a bin dir', () => {
  const deep = path.join(makeTmp('repo-root-bin-absent-'), 'no', 'bin', 'here');
  fs.mkdirSync(deep, { recursive: true });
  assert.throws(() => resolveRepoRootByBinDir(deep), /REPO_ROOT_BIN_DIR_NOT_FOUND/);
});

// ── this tree ────────────────────────────────────────────────────────────────

test('resolveRepoRootByBinDir: agrees with the marker walk on every converted call site', () => {
  // The project dirs come from the layout table, so this holds in the export's layout too.
  const dirs = require('../tools/lib-repo-layout').projectDirs(REPO_ROOT);
  const agentLib = path.join(dirs['memda'], 'lib');
  for (const dir of [dirs['memda'], agentLib, path.join(dirs.ctm, 'lib', 'api'), path.relative(REPO_ROOT, resolveBinDir(REPO_ROOT)), dirs['shared-storage']]) {
    const from = path.join(REPO_ROOT, dir);
    assert.equal(resolveRepoRootByBinDir(from), REPO_ROOT, dir);
    assert.equal(resolveRepoRootByBinDir(from), resolveRepoRoot(from), dir);
  }
  assert.equal(binScript('deps-doctor.js', path.join(REPO_ROOT, agentLib)),
    path.join(resolveBinDir(REPO_ROOT), 'deps-doctor.js'));
});

// ---- the installed release (create-memda 0.10.5 smoke: CTM refused to start, BIN_DIR_NOT_FOUND) ------
// The npm package ships a runtime SUBSET of tools/ with no bounded.js, so the bin dir must resolve from a
// file that subset carries.
// The installed release keeps the tools layout's bin dir name (the npm package is built from tools).
const INSTALLED = LAYOUTS[0];

test('resolveBinDir and resolveRepoRootByBinDir resolve an installed release whose bin dir has no bounded.js', () => {
  const root = makeTmp('repo-root-installed-release-');
  const binDir = path.join(root, INSTALLED.binDir);
  const libDir = path.join(root, INSTALLED.pkgRel, 'lib');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'node-bin.sh'), '#!/bin/bash\n');
  fs.writeFileSync(path.join(binDir, 'deps-doctor.js'), '');
  assert.equal(fs.existsSync(path.join(binDir, BIN_PROBE_SCRIPT)), false, 'the fixture is the packaged shape');
  assert.equal(resolveRepoRootByBinDir(libDir), root);
  assert.equal(resolveBinDir(libDir, { root }), binDir);
  assert.equal(binScript('deps-doctor.js', libDir, { root }), path.join(binDir, 'deps-doctor.js'));
});

test('resolveBinDir still refuses a root with no probe file at all, naming every probe', () => {
  const root = makeTmp('repo-root-no-probe-');
  const binDir = path.join(root, INSTALLED.binDir);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'deps-doctor.js'), '');
  assert.throws(() => resolveBinDir(root, { root }), (error) => error.message.startsWith('BIN_DIR_NOT_FOUND')
    && BIN_PROBE_SCRIPTS.every((name) => error.message.includes(name)));
});
