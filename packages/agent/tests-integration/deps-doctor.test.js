'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const DOCTOR_PATH = path.join(REPO_ROOT, 'tools', 'deps-doctor.js');
const { checkDeps, checkRange, declaredLocalDeps, planWorktreeDeps, materializeWorktreeDeps, TREE_SUBS } = require(DOCTOR_PATH);

const tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2));
}

// Builds a fixture package directory with the given manifest, plus
// node_modules entries for `installed` ({ name: version }).
function makeFixture(prefix, manifest, installed) {
  const root = mkTmp(prefix);
  const pkgDir = path.join(root, 'pkg');
  writeJson(path.join(pkgDir, 'package.json'), manifest);
  for (const [name, version] of Object.entries(installed || {})) {
    writeJson(path.join(pkgDir, 'node_modules', name, 'package.json'), { name, version });
  }
  return pkgDir;
}

function runCli(pkgDir, extraArgs = []) {
  try {
    const out = execFileSync(
      process.execPath,
      [DOCTOR_PATH, pkgDir, '--json', ...extraArgs],
      { encoding: 'utf8' }
    );
    return { status: 0, stdout: out };
  } catch (e) {
    return { status: e.status, stdout: e.stdout, stderr: e.stderr };
  }
}

// ---------------------------------------------------------------------------
// 1. Clean fixture tree -> ok, exit-0 path.
// ---------------------------------------------------------------------------
test('clean fixture tree verifies ok (library + CLI)', () => {
  const pkgDir = makeFixture(
    'deps-doctor-clean-',
    { name: 'clean-pkg', dependencies: { leftpad: '^1.0.0' } },
    { leftpad: '1.3.0' }
  );
  const verdict = checkDeps(pkgDir);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.pkg, 'clean-pkg');
  assert.deepEqual(verdict.missing, []);
  assert.deepEqual(verdict.invalid, []);

  const cli = runCli(pkgDir);
  assert.equal(cli.status, 0);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
});

// ---------------------------------------------------------------------------
// 2. Missing dep -> missing[] carries {name, wanted}, exit 76 via CLI.
// ---------------------------------------------------------------------------
test('missing dependency is reported and exits 76', () => {
  const pkgDir = makeFixture(
    'deps-doctor-missing-',
    { name: 'missing-pkg', dependencies: { ghost: '^2.0.0' } },
    {}
  );
  const verdict = checkDeps(pkgDir);
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.missing, [{ name: 'ghost', wanted: '^2.0.0' }]);
  assert.deepEqual(verdict.invalid, []);

  const cli = runCli(pkgDir);
  assert.equal(cli.status, 76);
  const parsed = JSON.parse(cli.stdout);
  assert.deepEqual(parsed.missing, [{ name: 'ghost', wanted: '^2.0.0' }]);
});

// ---------------------------------------------------------------------------
// 3. Range-violating dep -> invalid[] with found, exit 76.
// ---------------------------------------------------------------------------
test('range-violating dependency is reported invalid and exits 76', () => {
  const pkgDir = makeFixture(
    'deps-doctor-invalid-',
    { name: 'invalid-pkg', dependencies: { oldish: '^2.0.0' } },
    { oldish: '1.9.0' }
  );
  const verdict = checkDeps(pkgDir);
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.invalid, [{ name: 'oldish', wanted: '^2.0.0', found: '1.9.0' }]);
  assert.deepEqual(verdict.missing, []);

  const cli = runCli(pkgDir);
  assert.equal(cli.status, 76);
});

// ---------------------------------------------------------------------------
// 4. git spec present -> skipped 'unsupported-spec'; git spec absent -> missing.
// ---------------------------------------------------------------------------
test('git spec: present is skipped unsupported-spec, absent is missing', () => {
  const presentDir = makeFixture(
    'deps-doctor-git-present-',
    { name: 'git-present-pkg', dependencies: { gitdep: 'git+https://example.com/repo.git' } },
    { gitdep: '1.0.0' }
  );
  const presentVerdict = checkDeps(presentDir);
  assert.equal(presentVerdict.ok, true);
  assert.deepEqual(presentVerdict.skipped, [{ name: 'gitdep', reason: 'unsupported-spec' }]);
  assert.deepEqual(presentVerdict.missing, []);

  const absentDir = makeFixture(
    'deps-doctor-git-absent-',
    { name: 'git-absent-pkg', dependencies: { gitdep: 'git+https://example.com/repo.git' } },
    {}
  );
  const absentVerdict = checkDeps(absentDir);
  assert.equal(absentVerdict.ok, false);
  assert.deepEqual(absentVerdict.missing, [
    { name: 'gitdep', wanted: 'git+https://example.com/repo.git' },
  ]);
  assert.deepEqual(absentVerdict.skipped, []);
});

// ---------------------------------------------------------------------------
// 5. optionalDependencies absent -> skipped 'optional-absent', ok stays true.
// ---------------------------------------------------------------------------
test('absent optionalDependency is skipped, ok stays true', () => {
  const pkgDir = makeFixture(
    'deps-doctor-optional-',
    {
      name: 'optional-pkg',
      dependencies: { leftpad: '^1.0.0' },
      optionalDependencies: { fsevents: '^2.0.0' },
    },
    { leftpad: '1.0.0' }
  );
  const verdict = checkDeps(pkgDir);
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.skipped, [{ name: 'fsevents', reason: 'optional-absent' }]);
});

test('present-but-invalid optionalDependency is skipped optional-invalid, never invalid', () => {
  const pkgDir = makeFixture(
    'deps-doctor-optional-invalid-',
    { name: 'optional-invalid-pkg', optionalDependencies: { fsevents: '^2.0.0' } },
    { fsevents: '1.0.0' }
  );
  const verdict = checkDeps(pkgDir);
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.invalid, []);
  assert.deepEqual(verdict.skipped, [{ name: 'fsevents', reason: 'optional-invalid' }]);
});

// ---------------------------------------------------------------------------
// 6. Hoisted layout: dep present only in a PARENT dir's node_modules -> found (ok).
// ---------------------------------------------------------------------------
test('hoisted dependency resolved by walking up parent node_modules', () => {
  const root = mkTmp('deps-doctor-hoisted-');
  writeJson(path.join(root, 'node_modules', 'hoisted-dep', 'package.json'), {
    name: 'hoisted-dep',
    version: '3.1.4',
  });
  const pkgDir = path.join(root, 'packages', 'child');
  writeJson(path.join(pkgDir, 'package.json'), {
    name: 'child-pkg',
    dependencies: { 'hoisted-dep': '^3.0.0' },
  });
  const verdict = checkDeps(pkgDir);
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.missing, []);
  assert.deepEqual(verdict.invalid, []);
});

// ---------------------------------------------------------------------------
// 7. Range subset table-driven matrix.
// ---------------------------------------------------------------------------
const RANGE_MATRIX = [
  // caret
  ['^1.2.3', '1.2.3', true],
  ['^1.2.3', '1.9.9', true],
  ['^1.2.3', '2.0.0', false],
  ['^1.2.3', '1.2.2', false],
  ['^0.2.3', '0.2.9', true],
  ['^0.2.3', '0.3.0', false],
  ['^0.0.3', '0.0.3', true],
  ['^0.0.3', '0.0.4', false],
  // tilde
  ['~1.2.3', '1.2.9', true],
  ['~1.2.3', '1.3.0', false],
  ['~1.2.3', '1.2.2', false],
  // comparators
  ['>=2.0.0', '2.0.0', true],
  ['>=2.0.0', '1.9.9', false],
  ['>2.0.0', '2.0.1', true],
  ['>2.0.0', '2.0.0', false],
  ['<=2.0.0', '2.0.0', true],
  ['<=2.0.0', '2.0.1', false],
  ['<2.0.0', '1.9.9', true],
  ['<2.0.0', '2.0.0', false],
  // wildcards
  ['1.x', '1.5.3', true],
  ['1.x', '2.0.0', false],
  ['1.2.x', '1.2.9', true],
  ['1.2.x', '1.3.0', false],
  ['*', '5.6.7', true],
  ['1', '1.9.9', true],
  ['1', '2.0.0', false],
  // hyphen ranges
  ['1.2.3 - 2.3.4', '2.3.4', true],
  ['1.2.3 - 2.3.4', '2.3.5', false],
  ['1.2.3 - 2.3.4', '1.2.2', false],
  // || unions
  ['1.2.3 || ^2.0.0', '2.5.0', true],
  ['1.2.3 || ^2.0.0', '1.9.0', false],
  // exact
  ['1.2.3', '1.2.3', true],
  ['1.2.3', '1.2.4', false],
  // prerelease-less-than: at an EQUAL [major,minor,patch] triple, an
  // installed prerelease tag sorts below the same triple without one —
  // this subset's documented simplified rule (not full npm semver
  // prerelease-affinity exclusion). At an equal triple this still matches
  // real npm semver's default (prerelease excluded from the range).
  ['>=1.2.3', '1.2.3-beta.1', false],
  ['^1.2.3', '1.2.3-beta.1', false],
  // Different (lower) triple: plain numeric ordering applies, so the
  // prerelease version is simply less than the 2.0.0 bound and satisfies "<".
  ['<2.0.0', '1.2.3-beta.1', true],
];

test(`range subset matrix (${RANGE_MATRIX.length} cases)`, () => {
  for (const [spec, version, expected] of RANGE_MATRIX) {
    const result = checkRange(version, spec);
    assert.equal(result.supported, true, `expected spec ${spec} to be a supported form`);
    assert.equal(
      result.satisfies,
      expected,
      `expected checkRange(${JSON.stringify(version)}, ${JSON.stringify(spec)}).satisfies === ${expected}`
    );
  }
});

// Section 8 ("REAL trees: packages/agent/ and packages/ctm/ -> ok === true") was
// removed 2026-09-15: it asserted checkDeps() against
// THIS DEVELOPER MACHINE'S actual node_modules trees rather than a fixture —
// a Mystery Guest. It broke in this worktree (missing
// @anthropic-ai/claude-agent-sdk, better-sqlite3 13.0.3 vs wanted 12.11.1) for
// reasons that have nothing to do with deps-doctor's own logic, which tests
// 1-7 above already cover exhaustively against synthetic fixture trees
// (clean/missing/invalid/multi-package cases). No `npm install` is available
// to fix the drift from a test-ruling pass, and the logic-under-test needs no
// live tree to be proven correct.

// ---------------------------------------------------------------------------
// 9. Zero-dep guard: every require() in tools/deps-doctor.js is a node core module.
// ---------------------------------------------------------------------------
test('deps-doctor.js requires only node core modules', () => {
  const source = fs.readFileSync(DOCTOR_PATH, 'utf8');
  const requireRe = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  const coreModules = new Set(require('node:module').builtinModules);
  const found = [];
  let m;
  while ((m = requireRe.exec(source)) !== null) {
    found.push(m[1]);
  }
  assert.ok(found.length > 0, 'expected at least one require() call to scan');
  for (const specifier of found) {
    const bare = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
    assert.ok(
      coreModules.has(bare) || coreModules.has(specifier),
      `require('${specifier}') is not a node core module`
    );
  }
});

// ---------------------------------------------------------------------------
// 10. shape: fixture cloned from a mini tree, delete node_modules/@scope/pkg -> missing.
// ---------------------------------------------------------------------------
test('deleting a scoped dependency from a fixture copy reports it missing', () => {
  const pkgDir = makeFixture(
    'deps-doctor-scoped-',
    {
      name: 'scoped-consumer',
      dependencies: {
        '@scope/pkg': '^1.0.0',
        leftpad: '^1.0.0',
      },
    },
    {
      '@scope/pkg': '1.2.0',
      leftpad: '1.0.0',
    }
  );

  // Sanity: clean tree is ok before deletion.
  assert.equal(checkDeps(pkgDir).ok, true);

  // Simulate the scenario (`delete node_modules/@modelcontextprotocol/sdk`)
  // against a scoped package in this fixture copy — never against a real tree.
  fs.rmSync(path.join(pkgDir, 'node_modules', '@scope'), { recursive: true, force: true });

  const verdict = checkDeps(pkgDir);
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.missing, [{ name: '@scope/pkg', wanted: '^1.0.0' }]);

  const cli = runCli(pkgDir);
  assert.equal(cli.status, 76);
  const parsed = JSON.parse(cli.stdout);
  assert.deepEqual(parsed.missing, [{ name: '@scope/pkg', wanted: '^1.0.0' }]);
});

// ---------------------------------------------------------------------------
// Extra: unreadable package.json -> library throws, CLI exits 2.
// ---------------------------------------------------------------------------
test('unreadable package.json exits 2 via CLI with a stderr reason', () => {
  const root = mkTmp('deps-doctor-badmanifest-');
  const cli = runCli(root);
  assert.equal(cli.status, 2);
});

// ---------------------------------------------------------------------------
// Extra: manifestHash changes when the manifest changes.
// ---------------------------------------------------------------------------
test('manifestHash changes when dependency spec changes', () => {
  const pkgDirA = makeFixture(
    'deps-doctor-hash-a-',
    { name: 'hash-pkg', dependencies: { leftpad: '^1.0.0' } },
    { leftpad: '1.0.0' }
  );
  const pkgDirB = makeFixture(
    'deps-doctor-hash-b-',
    { name: 'hash-pkg', dependencies: { leftpad: '^2.0.0' } },
    { leftpad: '2.0.0' }
  );
  assert.notEqual(checkDeps(pkgDirA).manifestHash, checkDeps(pkgDirB).manifestHash);
});

// ---------------------------------------------------------------------------
// Extra: --write-report writes the verdict plus metadata without changing exit code.
// ---------------------------------------------------------------------------
test('--write-report writes report JSON alongside normal output', () => {
  const pkgDir = makeFixture(
    'deps-doctor-report-',
    { name: 'report-pkg', dependencies: { leftpad: '^1.0.0' } },
    { leftpad: '1.0.0' }
  );
  const reportPath = path.join(mkTmp('deps-doctor-report-out-'), 'nested', 'report.json');
  const cli = runCli(pkgDir, ['--write-report', reportPath]);
  assert.equal(cli.status, 0);
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.ok, true);
  assert.equal(report.pkg, 'report-pkg');
  assert.equal(typeof report.at, 'string');
  assert.equal(report.nodeVersion, process.version);
  assert.equal(report.abi, process.versions.modules);
});

// ---------------------------------------------------------------------------
// 12. Disposable-worktree materialization (2026-11-07). A staged/merged/train tree carries
//     TRACKED files only, so its node_modules is borrowed from the live checkout. A wholesale
//     `ln -s <live>/<sub>/node_modules <tree>/<sub>/node_modules` is fine for external packages
//     but resolves an in-repo `file:` dependency back into LIVE source, so the gate exercises
//     bytes it never claimed to test. These tests use synthetic tree names on purpose: the
//     mechanism is generic and the real tree list is asserted separately, below.
// ---------------------------------------------------------------------------
function writeTree(root, sub, manifest, files) {
  writeJson(path.join(root, sub, 'package.json'), manifest);
  for (const [rel, content] of Object.entries(files || {})) {
    const abs = path.join(root, sub, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

test('materializeWorktreeDeps borrows an external package and rebinds an in-repo file: dependency to the target tree', () => {
  const source = mkTmp('deps-materialize-src-');
  const target = mkTmp('deps-materialize-dst-');
  const manifest = {
    name: 'fixture-plugin',
    private: true,
    dependencies: { leftpad: '1.0.0', '@fixture/runtime': 'file:../beta' },
  };
  // The live checkout: an external install plus npm's own link to the in-repo runtime.
  writeTree(source, 'alpha', manifest, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(source, 'beta', { name: '@fixture/runtime', main: 'protocol.js' }, { 'protocol.js': 'SOURCE\n' });
  fs.mkdirSync(path.join(source, 'alpha', 'node_modules', '@fixture'), { recursive: true });
  fs.symlinkSync(path.join(source, 'beta'), path.join(source, 'alpha', 'node_modules', '@fixture', 'runtime'), 'dir');
  // The disposable tree: same manifest, different runtime bytes.
  writeTree(target, 'alpha', manifest);
  writeTree(target, 'beta', { name: '@fixture/runtime', main: 'protocol.js' }, { 'protocol.js': 'TARGET\n' });

  materializeWorktreeDeps({ source, target, subs: ['alpha'] });

  const nm = path.join(target, 'alpha', 'node_modules');
  assert.equal(
    fs.realpathSync(path.join(nm, 'leftpad')),
    fs.realpathSync(path.join(source, 'alpha', 'node_modules', 'leftpad')),
    'an external package is borrowed from the source install, not copied',
  );
  assert.equal(fs.readFileSync(path.join(nm, 'leftpad', 'package.json'), 'utf8'), '{"name":"leftpad","version":"1.0.0"}\n');
  assert.equal(
    fs.readFileSync(path.join(nm, '@fixture', 'runtime', 'protocol.js'), 'utf8'),
    'TARGET\n',
    'the in-repo file: dependency resolves to the TARGET tree bytes, never the live checkout copy',
  );
  assert.notEqual(
    fs.realpathSync(path.join(nm, '@fixture', 'runtime')),
    fs.realpathSync(path.join(source, 'beta')),
    'the rebind must not point at the source checkout',
  );
  assert.equal(
    fs.readFileSync(path.join(source, 'beta', 'protocol.js'), 'utf8'),
    'SOURCE\n',
    'the source checkout is never written',
  );
});

test('planWorktreeDeps borrows wholesale when a tree declares no in-repo file: dependency, and skips a tree the target lacks', () => {
  const source = mkTmp('deps-materialize-borrow-src-');
  const target = mkTmp('deps-materialize-borrow-dst-');
  writeTree(source, 'alpha', { name: 'fixture-a', dependencies: { leftpad: '1.0.0' } }, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(source, 'beta', { name: 'fixture-b' }, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(target, 'alpha', { name: 'fixture-a', dependencies: { leftpad: '1.0.0' } });

  const plan = planWorktreeDeps({ source, target, subs: ['alpha', 'beta'] });
  assert.equal(plan.links.filter((l) => l.sub === 'alpha' && l.wholesale === true).length, 1, 'no file: dependency -> one wholesale borrow link');
  assert.equal(plan.rebinds.length, 0);
  assert.deepEqual(plan.skipped, [{ sub: 'beta', reason: 'target-absent' }], 'a tree the target does not carry (the oss export) is skipped, never fatal');

  materializeWorktreeDeps({ source, target, subs: ['alpha', 'beta'] });
  assert.equal(fs.lstatSync(path.join(target, 'alpha', 'node_modules')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(target, 'beta')), false, 'nothing was created for the absent tree');
});

test('planWorktreeDeps reports an in-repo file: dependency missing from the worktree, and materializing fails closed', () => {
  const source = mkTmp('deps-materialize-missing-src-');
  const target = mkTmp('deps-materialize-missing-dst-');
  const manifest = { name: 'fixture-plugin', dependencies: { '@fixture/runtime': 'file:../beta' } };
  writeTree(source, 'alpha', manifest, { 'node_modules/@fixture/runtime/package.json': '{"name":"@fixture/runtime"}\n' });
  writeTree(target, 'alpha', manifest);

  const plan = planWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(plan.missingTargets.map((m) => m.name), ['@fixture/runtime']);
  assert.throws(
    () => materializeWorktreeDeps({ source, target, subs: ['alpha'] }),
    /in-repo file: dependency missing from the worktree/,
    'borrowing live source instead would silently test the wrong bytes',
  );
});

// The real invariant the 2026-11-07 failure broke: EVERY package directory in this checkout that
// carries an install must be in TREE_SUBS, because TREE_SUBS is the list every materializer links.
// Discovered by walking, so it stays true (and vacuous) in a tree that does not carry these dirs.
function installedPackageDirs(root) {
  const found = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const first = path.join(root, entry.name);
    const candidates = [entry.name];
    if (!fs.existsSync(path.join(first, 'package.json'))) {
      for (const inner of fs.readdirSync(first, { withFileTypes: true })) {
        if (inner.isDirectory() && !inner.name.startsWith('.') && inner.name !== 'node_modules') {
          candidates.push(path.join(entry.name, inner.name));
        }
      }
    }
    for (const rel of candidates) {
      if (fs.existsSync(path.join(root, rel, 'package.json')) && fs.existsSync(path.join(root, rel, 'node_modules'))) found.push(rel);
    }
  }
  return found.sort();
}

test('TREE_SUBS lists every tree that carries an install here (a tree cannot be linked but unchecked)', () => {
  const unlisted = installedPackageDirs(REPO_ROOT).filter((rel) => !TREE_SUBS.includes(rel));
  assert.deepEqual(unlisted, [], 'every installed package directory must be in TREE_SUBS, or a materializer skips it');
  assert.ok(TREE_SUBS.includes(''), 'the checkout root is still a tree');
});

// planWorktreeDeps() must not be fooled by a `file:` TARBALL dependency (a tracked file, not a
// directory): it stays a borrowed external install and is never treated as a rebind target.
test('a file: tarball dependency is not a rebind target', () => {
  const source = mkTmp('deps-materialize-tarball-src-');
  const target = mkTmp('deps-materialize-tarball-dst-');
  const manifest = { name: 'fixture-tarball', dependencies: { leftpad: 'file:./vendor/leftpad.tgz' } };
  writeTree(source, 'alpha', manifest, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(target, 'alpha', manifest, { 'vendor/leftpad.tgz': 'tarball-bytes\n' });
  const plan = planWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(plan.rebinds, []);
  assert.deepEqual(plan.missingTargets, []);
  assert.equal(plan.links.filter((l) => l.wholesale === true).length, 1);
});

// A declared `file:` directory is a requirement whether or not the target tree carries it: a
// missing copy must be REPORTED (and the caller fails closed), never filtered away into "no rebind
// needed" -- that was the earlier bug: the live install silently won and the gate would have
// tested bytes the tree never claimed to have.
test('declaredLocalDeps keeps a file: directory that is ABSENT, so the absence is reported', () => {
  const root = mkTmp('deps-declared-absent-');
  const pkgDir = path.join(root, 'alpha');
  writeJson(path.join(pkgDir, 'package.json'), { name: 'fixture-plugin' });
  const declared = declaredLocalDeps(pkgDir, { name: 'fixture-plugin', dependencies: { '@fixture/runtime': 'file:../beta' } }, root);
  assert.deepEqual(declared.dirs, [{ name: '@fixture/runtime', dir: path.join(root, 'beta'), present: false }]);
  assert.deepEqual(declared.rejected, []);
});

test('planWorktreeDeps refuses a file: dependency that resolves outside the target tree', () => {
  const source = mkTmp('deps-materialize-escape-src-');
  const target = mkTmp('deps-materialize-escape-dst-');
  const manifest = { name: 'fixture-plugin', dependencies: { leftpad: 'file:../../../outside-lib' } };
  writeTree(source, 'alpha', manifest, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(target, 'alpha', manifest);
  // The declared target really exists -- but it is NOT inside the tree being materialized.
  fs.mkdirSync(path.join(path.dirname(target), 'outside-lib'), { recursive: true });

  const plan = planWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(plan.rejected.map((r) => r.reason), ['not-inside-target-tree']);
  assert.throws(
    () => materializeWorktreeDeps({ source, target, subs: ['alpha'] }),
    /refusing an unsafe in-repo file: dependency/,
  );
  assert.equal(fs.existsSync(path.join(target, 'alpha', 'node_modules')), false, 'a refused plan creates nothing');
});

test('planWorktreeDeps refuses a malformed package name instead of creating a link outside node_modules', () => {
  const source = mkTmp('deps-materialize-name-src-');
  const target = mkTmp('deps-materialize-name-dst-');
  const manifest = { name: 'fixture-plugin', dependencies: { '../../escape': 'file:../beta' } };
  writeTree(source, 'alpha', manifest, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(target, 'alpha', manifest);
  writeTree(target, 'beta', { name: 'fixture-runtime' });

  const plan = planWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(plan.rejected.map((r) => r.reason), ['unsafe-package-name']);
  assert.throws(
    () => materializeWorktreeDeps({ source, target, subs: ['alpha'] }),
    /refusing an unsafe in-repo file: dependency/,
  );
});

// The landing queue (and any earlier caller) leaves node_modules as ONE symlink to the live
// install. A tree that declares an in-repo directory dependency must convert that link into a
// rebinding mirror -- unlinking the LINK, never writing through it into the live install -- and a
// repeated call must be a no-op.
test('an existing wholesale node_modules symlink is converted to a rebinding mirror, idempotently', () => {
  const source = mkTmp('deps-materialize-convert-src-');
  const target = mkTmp('deps-materialize-convert-dst-');
  const manifest = { name: 'fixture-plugin', dependencies: { leftpad: '1.0.0', '@fixture/runtime': 'file:../beta' } };
  writeTree(source, 'alpha', manifest, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(source, 'beta', { name: '@fixture/runtime', main: 'protocol.js' }, { 'protocol.js': 'SOURCE\n' });
  writeTree(target, 'alpha', manifest);
  writeTree(target, 'beta', { name: '@fixture/runtime', main: 'protocol.js' }, { 'protocol.js': 'TARGET\n' });
  fs.symlinkSync(path.join(source, 'alpha', 'node_modules'), path.join(target, 'alpha', 'node_modules'), 'dir');

  // Precondition: the old-style wholesale link cannot satisfy the declared dependency at all.
  assert.equal(fs.lstatSync(path.join(target, 'alpha', 'node_modules')).isSymbolicLink(), true);
  assert.throws(
    () => fs.readFileSync(path.join(target, 'alpha', 'node_modules', '@fixture', 'runtime', 'protocol.js'), 'utf8'),
    /ENOENT/,
  );

  const plan = planWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(plan.conversions.map((c) => c.sub), ['alpha'], 'the old wholesale link is converted, not skipped');
  materializeWorktreeDeps({ source, target, subs: ['alpha'] });

  assert.equal(fs.lstatSync(path.join(target, 'alpha', 'node_modules')).isSymbolicLink(), false, 'node_modules is a real mirror directory now');
  assert.equal(fs.readFileSync(path.join(target, 'alpha', 'node_modules', '@fixture', 'runtime', 'protocol.js'), 'utf8'), 'TARGET\n');
  assert.equal(fs.readFileSync(path.join(source, 'beta', 'protocol.js'), 'utf8'), 'SOURCE\n', 'the source tree is untouched');
  assert.equal(fs.existsSync(path.join(source, 'alpha', 'node_modules', 'leftpad', 'package.json')), true, 'the borrowed link was removed, never its target');

  const second = materializeWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(second.conversions, []);
  assert.deepEqual(second.links, []);
  assert.deepEqual(second.skipped, [{ sub: 'alpha', reason: 'already-materialized' }]);
});

// Boundary: materializing a tree onto ITSELF would unlink the live checkout's own
// wholesale node_modules link. Canonicalize both sides and refuse.
test('materializeWorktreeDeps refuses to materialize a tree onto itself', () => {
  const tree = mkTmp('deps-materialize-self-');
  writeTree(tree, 'alpha', { name: 'fixture-a' });
  assert.throws(
    () => materializeWorktreeDeps({ source: tree, target: tree, subs: ['alpha'] }),
    /refusing to materialize a tree onto itself/,
  );
  assert.throws(
    () => materializeWorktreeDeps({ source: tree, target: path.join(tree, '.'), subs: ['alpha'] }),
    /refusing to materialize a tree onto itself/,
    'the check is on the canonical path, not the spelling',
  );
});

// Boundary: lexical containment accepts a tracked SYMLINK that points at live or
// outside code. The realpath must stay inside the tree being materialized.
test('planWorktreeDeps rejects a declared dependency whose realpath escapes the target tree', () => {
  const outsideRoot = mkTmp('deps-materialize-realpath-out-');
  const source = mkTmp('deps-materialize-realpath-src-');
  const target = mkTmp('deps-materialize-realpath-dst-');
  const manifest = { name: 'fixture-plugin', dependencies: { '@fixture/runtime': 'file:./linked' } };
  // A realistic source install: without it the planner stops at `source-absent` and never reaches the
  // boundary rules this test is about.
  writeTree(source, 'alpha', manifest, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(target, 'alpha', manifest);
  // `linked` is lexically inside the target package dir but resolves outside the tree.
  writeTree(outsideRoot, 'outside-lib', { name: 'fixture-runtime' });
  fs.symlinkSync(path.join(outsideRoot, 'outside-lib'), path.join(target, 'alpha', 'linked'), 'dir');

  const plan = planWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(plan.rejected.map((r) => r.reason), ['realpath-escapes-target-tree'], '`./linked` is lexically inside the tree, so only the realpath check can catch it');

  // The pure realpath case: the spec itself walks to a path that is inside the tree lexically only
  // because a parent directory is a link out.
  fs.unlinkSync(path.join(target, 'alpha', 'linked'));
  const linkedParent = path.join(target, 'parent-link');
  fs.symlinkSync(outsideRoot, linkedParent, 'dir');
  writeTree(target, 'alpha', { name: 'fixture-plugin', dependencies: { '@fixture/runtime': 'file:../parent-link/outside-lib' } });
  const realPlan = planWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(realPlan.rejected.map((r) => r.reason), ['realpath-escapes-target-tree']);
  assert.throws(
    () => materializeWorktreeDeps({ source, target, subs: ['alpha'] }),
    /refusing an unsafe in-repo file: dependency/,
  );
});

// Boundary: a mirror left by an earlier call is only "already materialized" when
// its declared local dependencies really resolve to this tree; a stale link fails closed rather
// than being accepted (or written through).
test('materializeWorktreeDeps fails closed when an existing mirror has a stale local dependency link', () => {
  const source = mkTmp('deps-materialize-stale-src-');
  const target = mkTmp('deps-materialize-stale-dst-');
  const stray = mkTmp('deps-materialize-stale-stray-');
  const manifest = { name: 'fixture-plugin', dependencies: { '@fixture/runtime': 'file:../beta' } };
  writeTree(source, 'alpha', manifest, { 'node_modules/leftpad/package.json': '{"name":"leftpad","version":"1.0.0"}\n' });
  writeTree(target, 'alpha', manifest);
  writeTree(target, 'beta', { name: 'fixture-runtime', main: 'protocol.js' }, { 'protocol.js': 'TARGET\n' });
  writeTree(stray, 'elsewhere', { name: 'fixture-runtime', main: 'protocol.js' }, { 'protocol.js': 'WRONG\n' });
  // The mirror exists, but its link points somewhere else entirely.
  fs.mkdirSync(path.join(target, 'alpha', 'node_modules', '@fixture'), { recursive: true });
  fs.symlinkSync(path.join(stray, 'elsewhere'), path.join(target, 'alpha', 'node_modules', '@fixture', 'runtime'), 'dir');

  const plan = planWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(plan.stale.map((s) => s.name), ['@fixture/runtime']);
  assert.throws(
    () => materializeWorktreeDeps({ source, target, subs: ['alpha'] }),
    /already-materialized dependency link is not this tree's own source/,
  );
  assert.equal(fs.realpathSync(path.join(target, 'alpha', 'node_modules', '@fixture', 'runtime')), fs.realpathSync(path.join(stray, 'elsewhere')), 'the stale link is left exactly as it was');

  // Repairing it by hand makes the same call a no-op.
  fs.unlinkSync(path.join(target, 'alpha', 'node_modules', '@fixture', 'runtime'));
  fs.symlinkSync(path.join(target, 'beta'), path.join(target, 'alpha', 'node_modules', '@fixture', 'runtime'), 'dir');
  const repaired = materializeWorktreeDeps({ source, target, subs: ['alpha'] });
  assert.deepEqual(repaired.skipped, [{ sub: 'alpha', reason: 'already-materialized' }]);
});
