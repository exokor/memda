'use strict';

// Pure tests for the fixture-tree primitive: no git, no
// child process, no port — hence the unit tier.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { resolveRepoRoot, binDirName } = require('../packages/shared/repo-root');
const { requireClosure, copyFixtureClosure } = require('./helpers/fixture-tree');

const REPO_ROOT = resolveRepoRoot(__dirname);
// The sync engine's entry and the relative require the closure must follow out of it. The bin
// directory's NAME comes from this tree's own probe (packages/shared/repo-root.js: `bin` in the tools
// checkout, `tools` in the OSS export) rather than a literal, so the paths below are the tree's
// own in both layouts. The engine itself is TOOLS-ONLY -- the export keeps it, with its own tests,
// in the tools checkout -- so the export carries no engine to walk, and the case below skips there
// instead of asserting on a file it does not have.
const BIN_DIR = binDirName(__dirname);
const ENGINE_ENTRY = `${BIN_DIR}/export.js`;
const ENGINE_GIT = `${BIN_DIR}/export/lib/git.js`;

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test(`requireClosure follows relative requires from ${ENGINE_ENTRY} and never enters node_modules`, (t) => {
  if (!fs.existsSync(path.join(REPO_ROOT, ENGINE_ENTRY))) {
    return t.skip(`${ENGINE_ENTRY} is tools-only (routing rule export-tool), so this tree has no engine closure to walk`);
  }
  const closure = requireClosure(REPO_ROOT, [ENGINE_ENTRY]);
  assert.ok(closure.includes(ENGINE_ENTRY), `entry missing from closure: ${closure.join(', ')}`);
  assert.ok(
    closure.includes(ENGINE_GIT),
    `${ENGINE_GIT} missing from closure: ${closure.join(', ')}`,
  );
  assert.equal(closure.filter((p) => p.includes('node_modules')).length, 0, 'closure must not contain node_modules paths');
  // Sorted, repo-relative, no duplicates.
  assert.deepEqual(closure, [...closure].sort());
  assert.equal(new Set(closure).size, closure.length);
  for (const rel of closure) assert.ok(!path.isAbsolute(rel), `not repo-relative: ${rel}`);
});

test('copyFixtureClosure copies exactly closure ∪ include and throws on a missing include', () => {
  const destRoot = mkTempDir('fixture-tree-copy-');
  try {
    const entries = ['tools/render-edited-select.js'];
    const include = ['tools/lib/lint-mask.js'];
    const copied = copyFixtureClosure({ sourceRoot: REPO_ROOT, destRoot, entries, include });

    const expected = [...new Set([...requireClosure(REPO_ROOT, entries), ...include])].sort();
    assert.deepEqual(copied, expected);
    assert.ok(copied.includes('tools/lib/lint-mask.js'), 'the include file must be copied');

    for (const rel of copied) {
      const dst = path.join(destRoot, rel);
      assert.ok(fs.statSync(dst).isFile(), `expected a copied file at ${rel}`);
      assert.equal(fs.readFileSync(dst).length, fs.readFileSync(path.join(REPO_ROOT, rel)).length, `size mismatch for ${rel}`);
    }

    assert.throws(
      () => copyFixtureClosure({ sourceRoot: REPO_ROOT, destRoot, entries: [], include: ['lib/definitely-not-here.js'] }),
      /fixture-tree: include path missing: lib\/definitely-not-here\.js/,
    );
  } finally {
    fs.rmSync(destRoot, { recursive: true, force: true });
  }
});

test('copyFixtureClosure preserves the exec bit and expands a directory include', () => {
  const sourceRoot = mkTempDir('fixture-tree-src-');
  const destRoot = mkTempDir('fixture-tree-dst-');
  try {
    fs.mkdirSync(path.join(sourceRoot, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(sourceRoot, 'lib', 'entry.js'), "require('./dep');\n");
    fs.writeFileSync(path.join(sourceRoot, 'lib', 'dep.js'), 'module.exports = 1;\n');
    fs.chmodSync(path.join(sourceRoot, 'lib', 'dep.js'), 0o755);
    fs.writeFileSync(path.join(sourceRoot, 'lib', 'outside.js'), 'module.exports = 2;\n');

    const copied = copyFixtureClosure({ sourceRoot, destRoot, entries: ['lib/entry.js'], include: ['lib'] });
    assert.deepEqual(copied, ['lib/dep.js', 'lib/entry.js', 'lib/outside.js']);
    assert.notEqual(fs.statSync(path.join(destRoot, 'lib', 'dep.js')).mode & 0o100, 0, 'exec bit must be preserved');
    assert.equal(fs.statSync(path.join(destRoot, 'lib', 'entry.js')).mode & 0o100, 0, 'non-exec entry stays non-exec');
  } finally {
    fs.rmSync(sourceRoot, { recursive: true, force: true });
    fs.rmSync(destRoot, { recursive: true, force: true });
  }
});

test('copyFixtureClosure leaves an excluded closure file out, and refuses an exclude the copy would not contain', () => {
  const sourceRoot = mkTempDir('fixture-tree-src-');
  const destRoot = mkTempDir('fixture-tree-dst-');
  try {
    fs.mkdirSync(path.join(sourceRoot, 'lib'), { recursive: true });
    // A lazy, guarded probe for an optional module -- the shape the export snapshot module uses
    // for the privacy engine, whose mere presence in a tree changes what the sync does.
    fs.writeFileSync(path.join(sourceRoot, 'lib', 'entry.js'), "require('./dep');\ntry { require('./engine'); } catch {}\n");
    fs.writeFileSync(path.join(sourceRoot, 'lib', 'dep.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(sourceRoot, 'lib', 'engine.js'), 'module.exports = 2;\n');

    const copied = copyFixtureClosure({ sourceRoot, destRoot, entries: ['lib/entry.js'], exclude: ['lib/engine.js'] });
    assert.deepEqual(copied, ['lib/dep.js', 'lib/entry.js']);
    assert.equal(fs.existsSync(path.join(destRoot, 'lib', 'engine.js')), false, 'the excluded file is not copied');
    assert.throws(() => copyFixtureClosure({ sourceRoot, destRoot, entries: ['lib/entry.js'], exclude: ['lib/absent.js'] }),
      /exclude path not in the copy: lib\/absent\.js/);
  } finally {
    fs.rmSync(sourceRoot, { recursive: true, force: true });
    fs.rmSync(destRoot, { recursive: true, force: true });
  }
});
