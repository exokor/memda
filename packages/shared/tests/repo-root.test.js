'use strict';

// packages/shared/repo-root.js: resolveScriptsDir()/scriptFile() -- the resolver that routes a repo-root
// script-directory join (packages/ctm/lib/db-schema-source-files.js's GUARD_FILE) through a
// PROBE instead of a literal `'scripts'` segment. `tools/` is a separate source directory in the
// tools checkout, but the export folds it into the SAME destination directory as `tools/` (`tools/`;
// the export project-dir-token rules: "`tools/` and `tools/` both map to `tools/`"), so this
// resolver falls back to resolveBinDir's answer once the tools-only `tools/` directory is gone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveScriptsDir, scriptFile, resolveBinDir, resolveRepoRoot, binScript, binDirName,
  BIN_PROBE_SCRIPT, BIN_DIR_CANDIDATES, SCRIPTS_DIR_NAME, CORE_DIR_ENV_VAR,
} = require('../repo-root');

// Layout names come from the resolver's own table, never a spelled directory: the export re-spells
// this tree's layout, and tools/layout-literal-lint.js keeps literals out of tests for that reason.
const [SOURCE_BIN_DIR, EXPORT_BIN_DIR] = BIN_DIR_CANDIDATES;

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const tmpRoots = [];

function makeTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// ── this tree (tools: tools/ and tools/ are separate directories) ────────────

// The expected directory is built from the exported SCRIPTS_DIR_NAME constant, never a literal
// 'scripts' segment on this REPO_ROOT base -- tools/repo-root-join-lint.js forbids exactly that join
// shape on this tree now (the same rule this module's own resolver exists to satisfy elsewhere).
// Portable: in a tree that keeps a separate tools/ directory the answer is that directory; in the
// export layout (tools/ folded into the bin dir) it is resolveBinDir's answer.
function expectedScriptsDir() {
  const own = path.join(REPO_ROOT, SCRIPTS_DIR_NAME);
  return fs.existsSync(own) ? own : resolveBinDir(REPO_ROOT);
}

test('resolveScriptsDir: this tree\'s script directory, from a nested dir and from the root', () => {
  assert.equal(resolveScriptsDir(__dirname), expectedScriptsDir());
  assert.equal(resolveScriptsDir(REPO_ROOT), expectedScriptsDir());
});

test('scriptFile: names a real file in this tree\'s tools/ directory', () => {
  const file = scriptFile('conversation-storage-v2-migration.js', __dirname);
  assert.equal(file, path.join(expectedScriptsDir(), 'conversation-storage-v2-migration.js'));
  assert.equal(fs.existsSync(file), true);
});

// ── a modeled export-shaped tree (tools/ folded into the bin dir) ──────────

test('resolveScriptsDir: falls back to resolveBinDir\'s answer once tools/ no longer exists on its own (export layout)', () => {
  const root = makeTmp('repo-root-scripts-export-');
  const toolsDir = path.join(root, EXPORT_BIN_DIR);
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.writeFileSync(path.join(toolsDir, BIN_PROBE_SCRIPT), '// bin-dir probe\n');
  fs.writeFileSync(path.join(toolsDir, 'conversation-storage-v2-migration.js'), '// migration script\n');
  const libDir = path.join(root, 'pkg', 'lib');
  fs.mkdirSync(libDir, { recursive: true });

  assert.equal(resolveScriptsDir(libDir, { root }), toolsDir);
  assert.equal(scriptFile('conversation-storage-v2-migration.js', libDir, { root }),
    path.join(toolsDir, 'conversation-storage-v2-migration.js'));
  // Same answer resolveBinDir itself gives: the merge is real, not a second copy of the probe.
  assert.equal(resolveScriptsDir(libDir, { root }), resolveBinDir(libDir, { root }));
});

test('resolveScriptsDir: a tools-shaped tree with a real separate tools/ directory never falls back', () => {
  const root = makeTmp('repo-root-scripts-tools-');
  const binDir = path.join(root, SOURCE_BIN_DIR);
  const scriptsDir = path.join(root, SCRIPTS_DIR_NAME);
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, BIN_PROBE_SCRIPT), '');
  fs.writeFileSync(path.join(scriptsDir, 'migrate.js'), '');
  const libDir = path.join(root, 'pkg', 'lib');
  fs.mkdirSync(libDir, { recursive: true });

  assert.equal(resolveScriptsDir(libDir, { root }), scriptsDir);
  assert.notEqual(resolveScriptsDir(libDir, { root }), resolveBinDir(libDir, { root }));
});

// ── a third, core-root layout (example-private: a tree with no marker and no complete bin dir) ──
//
// example-private carries its own package.json (no memdaRuntime/memdaRuntime key at all) and only a
// PARTIAL bin dir (`tools/audit/**`, no `bounded.js`/`node-bin.sh`); the full tree is reached only
// through MEMDA_CORE_DIR. Every case below models exactly that: an "own" tree with no marker and a
// partial bin dir, and a separate "core" tree that carries the marker and a complete one.

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function markerManifest() {
  return { memdaRuntime: { schemaVersion: 1, role: 'source' } };
}

// Builds { ownRoot, ownCallerDir, coreRoot } — ownRoot carries a plain (unmarked) package.json and
// only `<ownRoot>/<SOURCE_BIN_DIR>/audit/<OWN_ONLY_FILE>`; coreRoot carries the marker, the probe,
// and `<coreRoot>/<SOURCE_BIN_DIR>/<CORE_ONLY_FILE>` (a script the own tree never has). ownCallerDir
// is nested two levels under ownRoot, the same depth a test under `tests/` or
// `packages/ctm/tests-integration/` sits relative to its own repo root.
const OWN_ONLY_FILE = path.join('audit', 'fresh-root.js');
const CORE_ONLY_FILE = 'derived-merge.js';

function buildCoreRootFixture() {
  const ownRoot = makeTmp('repo-root-core-own-');
  writeJson(path.join(ownRoot, 'package.json'), { name: 'own-tree' });
  writeJson(path.join(ownRoot, SOURCE_BIN_DIR, 'audit', 'fresh-root.js'), { ownOnly: true });
  const ownCallerDir = path.join(ownRoot, 'pkg', 'tests');
  fs.mkdirSync(ownCallerDir, { recursive: true });

  const coreRoot = makeTmp('repo-root-core-core-');
  writeJson(path.join(coreRoot, 'package.json'), markerManifest());
  fs.mkdirSync(path.join(coreRoot, SOURCE_BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(coreRoot, SOURCE_BIN_DIR, BIN_PROBE_SCRIPT), '// bin-dir probe\n');
  fs.writeFileSync(path.join(coreRoot, SOURCE_BIN_DIR, CORE_ONLY_FILE), '// core-only script\n');

  return { ownRoot, ownCallerDir, coreRoot };
}

function withCoreDir(value, fn) {
  const prev = process.env[CORE_DIR_ENV_VAR];
  try {
    if (value === undefined) delete process.env[CORE_DIR_ENV_VAR];
    else process.env[CORE_DIR_ENV_VAR] = value;
    return fn();
  } finally {
    if (prev === undefined) delete process.env[CORE_DIR_ENV_VAR];
    else process.env[CORE_DIR_ENV_VAR] = prev;
  }
}

test('core-root mode: MEMDA_CORE_DIR unset -- resolveRepoRoot still throws REPO_ROOT_NOT_FOUND on an unmarked tree', () => {
  const { ownCallerDir } = buildCoreRootFixture();
  withCoreDir(undefined, () => {
    assert.throws(() => resolveRepoRoot(ownCallerDir), /REPO_ROOT_NOT_FOUND/);
  });
});

test('core-root mode: MEMDA_CORE_DIR unset -- resolveBinDir still throws BIN_DIR_NOT_FOUND, naming the probes', () => {
  const { ownRoot } = buildCoreRootFixture();
  withCoreDir(undefined, () => {
    assert.throws(() => resolveBinDir(ownRoot, { root: ownRoot }), /BIN_DIR_NOT_FOUND/);
  });
});

test('core-root mode: a MEMDA_CORE_DIR value that does not itself carry the marker is treated as unset', () => {
  const { ownCallerDir } = buildCoreRootFixture();
  const bogus = makeTmp('repo-root-core-bogus-');
  withCoreDir(bogus, () => {
    assert.throws(() => resolveRepoRoot(ownCallerDir), /REPO_ROOT_NOT_FOUND/);
  });
});

test('core-root mode: resolveRepoRoot falls back to the own tree\'s topmost (unmarked) manifest dir', () => {
  const { ownRoot, ownCallerDir, coreRoot } = buildCoreRootFixture();
  withCoreDir(coreRoot, () => {
    assert.equal(resolveRepoRoot(ownCallerDir), ownRoot);
  });
});

// A nested worktree: the caller runs in `<outer>/.claude/worktrees/<name>/…`, and the OUTER checkout
// above it is itself a manifest-carrying tree (it also carries the runtime marker, or — as here — at
// least a package.json). The walk never reaches this directory, because the caller's own worktree
// carries the marker, but a tree whose own manifest lost the marker must still not be answered with
// the checkout that merely CONTAINS it. `.git` is that boundary: a directory in a clone, a FILE in a
// linked worktree, which is exactly the shape `git worktree add` writes.
test('core-root mode: a nested worktree resolves to its OWN checkout, never the outer checkout that contains it', () => {
  const { coreRoot } = buildCoreRootFixture();
  const outerRoot = makeTmp('repo-root-outer-');
  writeJson(path.join(outerRoot, 'package.json'), { name: 'outer-checkout' });
  fs.writeFileSync(path.join(outerRoot, '.git'), 'gitdir: /somewhere/else\n');
  const ownRoot = path.join(outerRoot, '.claude', 'worktrees', 'nested');
  writeJson(path.join(ownRoot, 'package.json'), { name: 'nested-worktree' });
  fs.writeFileSync(path.join(ownRoot, '.git'), 'gitdir: /somewhere/else\n');
  const ownCallerDir = path.join(ownRoot, 'pkg', 'tests');
  fs.mkdirSync(ownCallerDir, { recursive: true });

  withCoreDir(coreRoot, () => {
    assert.equal(resolveRepoRoot(ownCallerDir), ownRoot);
    assert.notEqual(resolveRepoRoot(ownCallerDir), outerRoot);
  });
});

test('core-root mode: resolveBinDir returns the own tree\'s existing (incomplete) bin dir, not a redirect to core', () => {
  const { ownRoot, ownCallerDir, coreRoot } = buildCoreRootFixture();
  withCoreDir(coreRoot, () => {
    const dir = resolveBinDir(ownCallerDir);
    assert.equal(dir, path.join(ownRoot, SOURCE_BIN_DIR));
    assert.notEqual(dir, path.join(coreRoot, SOURCE_BIN_DIR));
  });
});

test('core-root mode: binDirName names the own tree\'s directory, not core\'s', () => {
  const { ownCallerDir, coreRoot } = buildCoreRootFixture();
  withCoreDir(coreRoot, () => {
    assert.equal(binDirName(ownCallerDir), SOURCE_BIN_DIR);
  });
});

test('core-root mode: binScript returns the own tree\'s file when the own (partial) bin dir has it', () => {
  const { ownRoot, ownCallerDir, coreRoot } = buildCoreRootFixture();
  withCoreDir(coreRoot, () => {
    assert.equal(binScript(OWN_ONLY_FILE, ownCallerDir), path.join(ownRoot, SOURCE_BIN_DIR, OWN_ONLY_FILE));
  });
});

test('core-root mode: binScript falls through to the core tree\'s file once the own tree lacks it', () => {
  const { ownCallerDir, coreRoot } = buildCoreRootFixture();
  withCoreDir(coreRoot, () => {
    assert.equal(binScript(CORE_ONLY_FILE, ownCallerDir), path.join(coreRoot, SOURCE_BIN_DIR, CORE_ONLY_FILE));
  });
});

test('core-root mode: binScript with an explicit own root behaves the same as the walked answer', () => {
  const { ownRoot, coreRoot } = buildCoreRootFixture();
  withCoreDir(coreRoot, () => {
    assert.equal(binScript(OWN_ONLY_FILE, ownRoot, { root: ownRoot }), path.join(ownRoot, SOURCE_BIN_DIR, OWN_ONLY_FILE));
    assert.equal(binScript(CORE_ONLY_FILE, ownRoot, { root: ownRoot }), path.join(coreRoot, SOURCE_BIN_DIR, CORE_ONLY_FILE));
  });
});

test('core-root mode: binScript still returns the plain join when neither tree has the file (no throw, matches the pre-core-root shape)', () => {
  const { ownRoot, ownCallerDir, coreRoot } = buildCoreRootFixture();
  withCoreDir(coreRoot, () => {
    const missing = binScript('no-such-script.js', ownCallerDir);
    assert.equal(missing, path.join(ownRoot, SOURCE_BIN_DIR, 'no-such-script.js'));
    assert.equal(fs.existsSync(missing), false);
  });
});

test('core-root mode: resolveBinDir redirects to core only when the own tree has neither candidate directory at all', () => {
  const ownRoot = makeTmp('repo-root-core-own-no-bin-');
  writeJson(path.join(ownRoot, 'package.json'), { name: 'own-tree-no-bin' });
  const { coreRoot } = buildCoreRootFixture();
  withCoreDir(coreRoot, () => {
    assert.equal(resolveBinDir(ownRoot, { root: ownRoot }), path.join(coreRoot, SOURCE_BIN_DIR));
  });
});

// ── the CTM project directory's private legacy name (the OPTIONAL `ctmDir` brand-file field) ──────
//
// The tools-layout CTM directory name is PRIVATE DATA, so repo-root.js no longer spells it: the name
// is an OPTIONAL `ctmDir` field of the same private legacy brand file legacy-names.js reads, and the
// candidates are computed at module load. The tests therefore load a FRESH module instance against a
// temp brand file named by the env override, then restore the cache/env so the rest of the file keeps
// its original bindings. A public user has no such file: the sole candidate is the export's own name,
// which the tests read back from the resolver's array rather than spelling (layout-literal-lint).

const BRAND_FILE_ENV_VAR = 'MEMDA_LEGACY_BRAND_FILE';
const BRAND_CONTRACT = 'memda-legacy-brand/1';

function writeBrandFile(value) {
  const dir = makeTmp('repo-root-ctm-brand-');
  const file = path.join(dir, 'legacy-brand.json');
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

// Re-require repo-root.js so its load-time CTM_DIR_CANDIDATES reflects the env var as set by the
// caller. Callers set/restore the env var themselves (env-mutation-lint wants the mutation inside the
// test body), so this only drops the cached instance.
function loadRepoRootFresh() {
  const entry = require.resolve('../repo-root');
  delete require.cache[entry];
  return require('../repo-root');
}

function withBrandFile(file, fn) {
  const prev = process.env[BRAND_FILE_ENV_VAR];
  process.env[BRAND_FILE_ENV_VAR] = file;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[BRAND_FILE_ENV_VAR];
    else process.env[BRAND_FILE_ENV_VAR] = prev;
  }
}

test('CTM candidates: no legacy ctmDir -> the export directory alone (an absent legacy name never becomes a segment)', () => {
  const file = writeBrandFile({ contract: BRAND_CONTRACT, stem: 'zorb', final: 'o' });
  withBrandFile(file, () => {
    const fresh = loadRepoRootFresh();
    assert.equal(fresh.CTM_DIR_CANDIDATES.length, 1);
  });
});

test('CTM candidates: an absent brand file -> the export directory alone', () => {
  withBrandFile(path.join(makeTmp('repo-root-ctm-none-'), 'missing.json'), () => {
    const fresh = loadRepoRootFresh();
    assert.equal(fresh.CTM_DIR_CANDIDATES.length, 1);
  });
});

test('CTM candidates: a valid legacy ctmDir leads, the export name follows', () => {
  const NAME = 'legacy-ctm-dir';
  const file = writeBrandFile({ contract: BRAND_CONTRACT, stem: 'zorb', final: 'o', ctmDir: NAME });
  withBrandFile(file, () => {
    const fresh = loadRepoRootFresh();
    assert.equal(fresh.CTM_DIR_CANDIDATES.length, 2);
    assert.equal(fresh.CTM_DIR_CANDIDATES[0], NAME);
    // The export's own name is read back from the no-legacy load, never spelled here.
    withBrandFile(writeBrandFile({ contract: BRAND_CONTRACT, stem: 'zorb', final: 'o' }), () => {
      const plain = loadRepoRootFresh();
      assert.equal(fresh.CTM_DIR_CANDIDATES[1], plain.CTM_DIR_CANDIDATES[0]);
    });
  });
});

test('CTM candidates: a ctmDir that is not a single path segment (or the wrong contract) is ignored', () => {
  const bad = ['a/b', 'a\\b', '.', '..', '', null, 42, ['x']];
  for (const value of bad) {
    const file = writeBrandFile({ contract: BRAND_CONTRACT, stem: 'zorb', final: 'o', ctmDir: value });
    withBrandFile(file, () => {
      const fresh = loadRepoRootFresh();
      assert.equal(fresh.CTM_DIR_CANDIDATES.length, 1, `ctmDir ${JSON.stringify(value)} must be ignored`);
    });
  }
  const wrongContract = writeBrandFile({ contract: 'other/9', stem: 'zorb', final: 'o', ctmDir: 'nope' });
  withBrandFile(wrongContract, () => {
    const fresh = loadRepoRootFresh();
    assert.equal(fresh.CTM_DIR_CANDIDATES.length, 1);
  });
});

test('resolveCtmDir: the private legacy name wins when both layouts exist (probe order)', () => {
  const NAME = 'legacy-ctm-dir';
  const file = writeBrandFile({ contract: BRAND_CONTRACT, stem: 'zorb', final: 'o', ctmDir: NAME });
  withBrandFile(file, () => {
    const fresh = loadRepoRootFresh();
    const [toolsName, exportName] = fresh.CTM_DIR_CANDIDATES;
    assert.equal(toolsName, NAME);
    const root = makeTmp('repo-root-ctm-both-');
    writeJson(path.join(root, toolsName, 'package.json'), { name: 'tools-ctm' });
    writeJson(path.join(root, exportName, 'package.json'), { name: 'export-ctm' });
    const caller = path.join(root, 'pkg', 'lib');
    fs.mkdirSync(caller, { recursive: true });
    assert.equal(fresh.resolveCtmDir(caller, { root }), path.join(root, toolsName));
  });
});

test('resolveCtmDir: falls back to the export directory when only it exists', () => {
  const file = writeBrandFile({ contract: BRAND_CONTRACT, stem: 'zorb', final: 'o', ctmDir: 'legacy-ctm-dir' });
  withBrandFile(file, () => {
    const fresh = loadRepoRootFresh();
    const exportName = fresh.CTM_DIR_CANDIDATES[fresh.CTM_DIR_CANDIDATES.length - 1];
    const root = makeTmp('repo-root-ctm-export-');
    writeJson(path.join(root, exportName, 'package.json'), { name: 'export-ctm' });
    const caller = path.join(root, 'pkg', 'lib');
    fs.mkdirSync(caller, { recursive: true });
    assert.equal(fresh.resolveCtmDir(caller, { root }), path.join(root, exportName));
  });
});
