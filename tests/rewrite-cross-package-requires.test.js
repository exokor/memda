'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { binScript } = require('../packages/shared/repo-root.js');

const TOOL = binScript('rewrite-cross-package-requires.js', __dirname);
let root;

function write(rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
// Buffer reads: under the hermetic runners the A4 test fs hook (tools/lib/a4-test-fs.js) returns ''
// for a utf8 read of an `// @a4-section` file issued from a test module; these fixtures are sections.
function readPhysical(rel) {
  return fs.readFileSync(path.join(root, rel)).toString('utf8');
}
function run(...args) {
  return cp.spawnSync(process.execPath, [TOOL, '--root', root, ...args], { encoding: 'utf8' });
}

test.before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'xpkg-requires-'));
  for (const p of ['a', 'b']) write(`packages/${p}/package.json`, JSON.stringify({ name: `@memda/${p}` }));
  write('packages/b/lib/x.js', "'use strict';\nmodule.exports = 1;\n");
  write('packages/a/own.js', "'use strict';\nmodule.exports = 2;\n");
  write('packages/a/main.js', [
    "const own = require('./own');",
    "const x = require('../b/lib/x');",
    "const r = require.resolve(\"../b/lib/x.js\");",
    "const p = require('path').join(__dirname, '../b/lib');",
    "const missing = require('../b/lib/nope');",
    '',
  ].join('\n'));
  // link-mode section: resolved from the ENTRY dir (a/entry.js), not from the section dir
  write('packages/a/entry.js', "'use strict';\n");
  write('packages/a/entry/1-sec.js', "// @a4-section entry/1-sec -- moved verbatim from ../entry.js (V lines 1-2) by tools/split-section.js.\nconst x = require('../b/lib/x');\n");
  // plain-mode section: resolved from its own dir
  write('packages/a/plain.js', "'use strict';\n");
  write('packages/a/plain/p.js', "// @a4-section plain/p mode=plain -- moved verbatim from ../plain.js (V lines 1-2) by tools/split-section.js.\nconst x = require('../../b/lib/x');\n");
});
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('check fails and lists every cross-package relative require, ignoring same-package and non-require strings', () => {
  const r = run('--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /4 cross-package relative require\(s\) in 3 file\(s\)/);
  assert.match(r.stderr, /packages\/a\/main\.js:2: '\.\.\/b\/lib\/x' -> '@memda\/b\/lib\/x'/);
  assert.match(r.stdout, /unresolved target.*main\.js:5: \.\.\/b\/lib\/nope/);
});

test('--write rewrites require and require.resolve (section aware) and leaves path strings alone; then check passes', () => {
  assert.equal(run('--write').status, 0);
  const main = readPhysical('packages/a/main.js');
  assert.match(main, /require\('\.\/own'\)/);
  assert.match(main, /require\('@memda\/b\/lib\/x'\)/);
  assert.match(main, /require\.resolve\("@memda\/b\/lib\/x\.js"\)/);
  assert.match(main, /join\(__dirname, '\.\.\/b\/lib'\)/);
  assert.match(readPhysical('packages/a/entry/1-sec.js'), /require\('@memda\/b\/lib\/x'\)/);
  assert.match(readPhysical('packages/a/plain/p.js'), /require\('@memda\/b\/lib\/x'\)/);
  const r = run('--check', '--report');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /non-require strings naming another package \(left unchanged\): 1/);
});

test('an allow entry exempts one require; an entry that no longer matches fails the check', () => {
  write('packages/a/boot.js', "const x = require('../b/lib/x');\n");
  assert.equal(run('--check').status, 1);
  write('lint/cross-package-requires.allow.json', JSON.stringify({ allow: [{ file: 'packages/a/boot.js', specifier: '../b/lib/x', reason: 'bootstrap' }] }));
  assert.equal(run('--check').status, 0);
  write('packages/a/boot.js', "const x = 1;\n");
  const r = run('--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stale entries/);
});

test('require(path.join/resolve(__dirname, <literals>)) across packages fails the check; a dynamic segment or same-package target does not', () => {
  fs.rmSync(path.join(root, 'lint'), { recursive: true, force: true });
  write('packages/a/boot.js', "const x = 1;\n");
  write('packages/a/dyn.js', [
    "const path = require('path');",
    "const a = require(path.resolve(__dirname, '..', 'b', 'lib', 'x'));",
    "const b = require(path.join(__dirname, 'own'));",
    "const name = 'x';",
    "const c = require(path.join(__dirname, '..', 'b', 'lib', name));",
    '',
  ].join('\n'));
  let r = run('--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /1 cross-package require\(s\) built with path\.join\/resolve/);
  assert.match(r.stderr, /packages\/a\/dyn\.js:2: path\.resolve\(__dirname, '\.\.', 'b', 'lib', 'x'\) -> '@memda\/b\/lib\/x'/);
  write('lint/cross-package-requires.allow.json', JSON.stringify({ allow: [{ file: 'packages/a/dyn.js', specifier: "path.resolve(__dirname, '..', 'b', 'lib', 'x')", reason: 'own root' }] }));
  r = run('--check');
  assert.equal(r.status, 0, r.stderr);
  fs.rmSync(path.join(root, 'lint'), { recursive: true, force: true });
  fs.rmSync(path.join(root, 'packages/a/dyn.js'));
});

test('import() and static import/export-from of a relative cross-package path are flagged and rewritten', () => {
  write('packages/a/esm.mjs', [
    "import x from '../b/lib/x.js';",
    "export { default as y } from '../b/lib/x.js';",
    "const lazy = () => import('../b/lib/x.js');",
    '',
  ].join('\n'));
  let r = run('--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /3 cross-package relative require\(s\) in 1 file\(s\)/);
  assert.equal(run('--write').status, 0);
  const esm = readPhysical('packages/a/esm.mjs');
  assert.equal((esm.match(/'@memda\/b\/lib\/x\.js'/g) || []).length, 3, esm);
  r = run('--check');
  assert.equal(r.status, 0, r.stderr);
});
