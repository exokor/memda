'use strict';

// Unit tests for lib/package-closure.js on synthetic trees: the walk finds every static require,
// classifies it (builtin / inside-package / outside-package / workspace package / bare npm), vendors
// the outside-package files, and refuses the edges it cannot resolve. Nothing here touches the real
// repository layout: the directory names come from the module under test, and every tree is a fresh
// temp dir (packages/installer/tests/helpers.js tmpDir).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers');
const closure = require('../lib/package-closure');

const { ENTRY_DIRS, VENDOR_DIR } = closure;
const PKG = 'pkg';
const OUT = 'outside';
// The synthetic workspace package the fixtures require by NAME. Its scope is deliberately NOT the
// export's real workspace scope: the export's unresolved-specifier check reads every
// `@scope/...` require in an exported JS file as an edge the export must carry, so a fixture that
// spelled the real scope would look like an unresolved dependency of the shipped test.
const WS_NAME = '@example/dep';

// A synthetic checkout: root/.git + root/<PKG>/<entrydirs> + root/<OUT>/** , all git-tracked unless a
// test says otherwise. Returns the paths the cases need.
function makeTree(t, { files = {}, extraDirs = {} } = {}) {
  const root = tmpDir(t);
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  const pkgDir = path.join(root, PKG);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), `${JSON.stringify({ name: 'create-memda', version: '1.0.0' })}\n`);
  for (const dir of ENTRY_DIRS) fs.mkdirSync(path.join(pkgDir, dir), { recursive: true });
  const write = (rel, body) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  };
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  for (const [rel, body] of Object.entries(extraDirs)) write(rel, body);
  const tracked = new Set(['.git', 'package.json']);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else tracked.add(path.relative(root, abs).split(path.sep).join('/'));
    }
  };
  walk(root);
  return { root, pkgDir, tracked, write };
}

const analyze = (root, pkgDir, extra = {}) => closure.analyze({ packageDir: pkgDir, checkoutRoot: root, tracked: extra.tracked, workspaceDirs: extra.workspaceDirs });

test('an outside-package require is vendored and its specifier rewritten', (t) => {
  const rel = `${OUT}/helper.js`;
  const { root, pkgDir, tracked } = makeTree(t, { files: { [`${PKG}/${ENTRY_DIRS[1]}/a.js`]: `module.exports = require('../../${OUT}/helper.js');\n`, [rel]: 'module.exports = 1;\n' } });
  const result = analyze(root, pkgDir, { tracked });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.vendored.map((v) => v.path), [`${VENDOR_DIR}/${rel}`]);
  assert.equal(result.vendored[0].source, path.join(root, rel));
  assert.deepEqual(result.rewrites, [{ file: `${ENTRY_DIRS[1]}/a.js`, start: result.rewrites[0].start, end: result.rewrites[0].end, from: `../../${OUT}/helper.js`, to: `../${VENDOR_DIR}/${rel}` }]);
});

test('a vendored file’s own outside require is followed, recursively, with no rewrite between two vendored files', (t) => {
  const files = {
    [`${PKG}/${ENTRY_DIRS[1]}/a.js`]: `require('../../${OUT}/helper.js');\n`,
    [`${OUT}/helper.js`]: `require('./nested.js');\n`,
    [`${OUT}/nested.js`]: 'module.exports = 2;\n',
  };
  const { root, pkgDir, tracked } = makeTree(t, { files });
  const result = analyze(root, pkgDir, { tracked });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.vendored.map((v) => v.path), [`${VENDOR_DIR}/${OUT}/helper.js`, `${VENDOR_DIR}/${OUT}/nested.js`]);
  // Only the package->vendor edge is rewritten; helper.js -> ./nested.js is structure-preserving.
  assert.deepEqual(result.rewrites.map((r) => r.file), [`${ENTRY_DIRS[1]}/a.js`]);
});

test('a workspace specifier inside a VENDORED file is rewritten too', (t) => {
  const files = {
    'package.json': `${JSON.stringify({ name: 'root', workspaces: ['members/*'] })}\n`,
    'members/dep/package.json': `${JSON.stringify({ name: WS_NAME })}\n`,
    'members/dep/tool.js': `module.exports = require('${WS_NAME}/nested.js');\n`,
    'members/dep/nested.js': 'module.exports = 4;\n',
    [`${PKG}/${ENTRY_DIRS[1]}/a.js`]: `require('${WS_NAME}/tool.js');\n`,
  };
  const { root, pkgDir, tracked } = makeTree(t, { files });
  const result = analyze(root, pkgDir, { tracked });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.vendored.map((v) => v.path), [`${VENDOR_DIR}/members/dep/nested.js`, `${VENDOR_DIR}/members/dep/tool.js`]);
  const fromVendored = result.rewrites.find((r) => r.from === `${WS_NAME}/nested.js`);
  assert.ok(fromVendored, 'the workspace specifier in the vendored file is rewritten');
  assert.equal(fromVendored.file, `${VENDOR_DIR}/members/dep/tool.js`);
  assert.equal(fromVendored.to, './nested.js');
});

test('a bare npm specifier is refused', (t) => {
  const { root, pkgDir, tracked } = makeTree(t, { files: { [`${PKG}/${ENTRY_DIRS[1]}/a.js`]: `require('lodash');\n` } });
  const result = analyze(root, pkgDir, { tracked });
  assert.equal(result.ok, false);
  assert.match(result.refusals[0].reason, /bare npm specifier/);
  assert.equal(result.refusals[0].spec, 'lodash');
});

test('an outside-package file that is not git-tracked is refused', (t) => {
  const rel = `${OUT}/secret.js`;
  const { root, pkgDir, tracked } = makeTree(t, { files: { [`${PKG}/${ENTRY_DIRS[1]}/a.js`]: `require('../../${OUT}/secret.js');\n`, [rel]: 'module.exports = 1;\n' } });
  tracked.delete(rel);
  const result = analyze(root, pkgDir, { tracked });
  assert.equal(result.ok, false);
  assert.match(result.refusals[0].reason, /not tracked by git/);
});

test('an outside-package edge with no checkout root is refused', (t) => {
  const { pkgDir } = makeTree(t, { files: { [`${PKG}/${ENTRY_DIRS[1]}/a.js`]: `require('../../${OUT}/helper.js');\n`, [`${OUT}/helper.js`]: 'module.exports = 1;\n' } });
  const result = closure.analyze({ packageDir: pkgDir });
  assert.equal(result.ok, false);
  assert.match(result.refusals[0].reason, /no checkout root/);
});

test('a workspace package specifier is vendored through the root manifest', (t) => {
  const rel = `members/dep/tool.js`;
  const { root, pkgDir, tracked } = makeTree(t, {
    files: {
      'package.json': `${JSON.stringify({ name: 'root', workspaces: ['members/*'] })}\n`,
      'members/dep/package.json': `${JSON.stringify({ name: WS_NAME })}\n`,
      [rel]: 'module.exports = 3;\n',
      [`${PKG}/${ENTRY_DIRS[1]}/a.js`]: `require('${WS_NAME}/tool.js');\n`,
    },
  });
  const result = analyze(root, pkgDir, { tracked });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.vendored.map((v) => v.path), [`${VENDOR_DIR}/${rel}`]);
  assert.equal(result.rewrites[0].to, `../${VENDOR_DIR}/${rel}`);
});

test('a non-literal require is refused unless the source marks it as a run-time lookup', (t) => {
  const guarded = `const fs = require('fs');\n// ${closure.RUNTIME_REQUIRE_MARKER}\nfor (const candidate of list) if (fs.existsSync(candidate)) require(candidate);\n`;
  const unmarkedGuard = `const fs = require('fs');\nfor (const candidate of list) if (fs.existsSync(candidate)) require(candidate);\n`;
  const marked = `const picked = choose();\n// ${closure.RUNTIME_REQUIRE_MARKER}\nrequire(picked);\n`;
  const plain = `const picked = choose();\nrequire(picked);\n`;
  const bad = makeTree(t, { files: { [`${PKG}/${ENTRY_DIRS[1]}/bad.js`]: plain } });
  const refused = analyze(bad.root, bad.pkgDir, { tracked: bad.tracked });
  assert.equal(refused.ok, false);
  assert.match(refused.refusals[0].reason, /non-literal require/);
  const shape = makeTree(t, { files: { [`${PKG}/${ENTRY_DIRS[1]}/unmarked.js`]: unmarkedGuard } });
  assert.equal(analyze(shape.root, shape.pkgDir, { tracked: shape.tracked }).ok, false, 'an existence guard alone is not a marker');

  const good = makeTree(t, { files: { [`${PKG}/${ENTRY_DIRS[1]}/guarded.js`]: guarded, [`${PKG}/${ENTRY_DIRS[1]}/marked.js`]: marked } });
  const ok = analyze(good.root, good.pkgDir, { tracked: good.tracked });
  assert.equal(ok.ok, true, JSON.stringify(ok.refusals));
  assert.deepEqual(ok.vendored, []);
});

test('builtins, in-package relatives and requires inside literals/comments are left alone', (t) => {
  const body = [
    "const path = require('node:path');",
    "const fs = require('fs');",
    "require('./sibling.js');",
    "const text = `require('./nope.js')`;",
    "// require('../../nowhere');",
    'module.exports = 0;',
    '',
  ].join('\n');
  const { root, pkgDir, tracked } = makeTree(t, { files: { [`${PKG}/${ENTRY_DIRS[1]}/a.js`]: body, [`${PKG}/${ENTRY_DIRS[1]}/sibling.js`]: 'module.exports = 1;\n' } });
  const result = analyze(root, pkgDir, { tracked });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.vendored, []);
  assert.deepEqual(result.rewrites, []);
});

test('findCheckoutRoot walks up to the .git holder and readWorkspaceDirs reads the root manifest', (t) => {
  const { root, pkgDir } = makeTree(t, { files: { 'package.json': `${JSON.stringify({ workspaces: ['members/*'] })}\n`, 'members/dep/package.json': `${JSON.stringify({ name: WS_NAME })}\n` } });
  assert.equal(closure.findCheckoutRoot(path.join(pkgDir, ENTRY_DIRS[1]), fs), fs.realpathSync(root));
  const dirs = closure.readWorkspaceDirs(root, fs);
  assert.equal(dirs.get(WS_NAME), path.join(root, 'members', 'dep'));
});
