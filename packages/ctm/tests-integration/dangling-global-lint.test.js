'use strict';

//  The lint lives
// at repo-root tools/dangling-global-lint.js (it scans both packages/ctm/public and
// packages/ctm/server.js+lib, so it isn't itself a packages/ctm/bin/ script).
// (1) a planted fixture with one undefined call must fail naming it; (2) the real
// served tree must be clean after Part B's fixes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', '..', '..', 'tools', 'dangling-global-lint.js');
const { browserSplitFixture } = require('../../../tests/helpers/browser-split-fixture');

function run(args, extraEnv = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
  });
}

function fixtureRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dangling-global-lint-'));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  return root;
}

test('client lint gives only a canonical unserved dual entry its own Node scope', t => {
  const root = fixtureRoot({});
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  browserSplitFixture(root, { entry: 'public/js/dual.js', source: '(function () { const MR = {}; window.MR = MR; if (typeof module !== "undefined") module.exports = MR; })();\n' });
  const valid = run(['--client'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  fs.writeFileSync(path.join(root, 'public/js/unclaimed.js'), 'children; __dirname; __filename;\n');
  const extra = run(['--client'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(extra.status, 1, extra.stdout + extra.stderr);
  for (const name of ['children', '__dirname', '__filename']) assert.match(extra.stdout, new RegExp('unclaimed\\.js:1 ' + name));
});

test('client lint refuses a served Node descriptor and cannot trust a forged or missing owner', t => {
  for (const mutation of ['served', 'forged', 'missing-record']) {
    const root = fixtureRoot({});
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const owner = browserSplitFixture(root, { entry: 'public/js/dual.js', source: '(function () { const MR = {}; window.MR = MR; if (typeof module !== "undefined") module.exports = MR; })();\n' });
    if (mutation === 'served') fs.appendFileSync(path.join(root, 'public/index.html'), '<script src="js/dual.js"></script>\n');
    if (mutation === 'forged') fs.appendFileSync(path.join(root, owner.entry), 'unknownCall();\n');
    if (mutation === 'missing-record') fs.unlinkSync(path.join(root, owner.manifest.logical.recordPath));
    const result = run(['--client'], { DANGLING_GLOBAL_LINT_ROOT: root });
    assert.notEqual(result.status, 0, mutation + result.stdout + result.stderr);
  }
});

// the server regime ratchets against lint/dangling-global-server-baseline.json.
function baselinePath(root) {
  return path.join(root, 'lint', 'dangling-global-server-baseline.json');
}

function writeBaseline(root, files) {
  fs.writeFileSync(baselinePath(root), `${JSON.stringify({ version: 1, files }, null, 2)}\n`);
}

function serverTreeFixture(files) {
  return fixtureRoot({ 'lint/server-globals.json': JSON.stringify({ globals: [] }), ...files });
}

test('dangling-global-lint --server fails a fixture with one undefined call, naming it', () => {
  const root = fixtureRoot({
    'server.js': "function ok() { return 1; }\nok();\n_thisFunctionWasNeverDeclared();\n",
    'lint/server-globals.json': JSON.stringify({ globals: [] }),
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /server\.js:3 _thisFunctionWasNeverDeclared/);
  // The declared call must NOT be reported.
  assert.doesNotMatch(result.stdout, /\bok\b/);
});

test('dangling-global-lint --server passes a fixture with no dangling calls', () => {
  const root = fixtureRoot({
    'server.js': "function ok() { return 1; }\nok();\n",
    'lint/server-globals.json': JSON.stringify({ globals: [] }),
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('dangling-global-lint --client fails a fixture with one undefined call in public/js', () => {
  const root = fixtureRoot({
    'public/index.html': '<html><body></body></html>\n',
    'public/js/fixture-module.js': "function ok() { return 1; }\nok();\n_thisGlobalDoesNotExist();\n",
    'lint/client-globals.json': JSON.stringify({ globals: [], loadOrderExceptions: {} }),
  });
  const result = run(['--client'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /fixture-module\.js:3 _thisGlobalDoesNotExist/);
});

// must catch a bare identifier READ, not just a call -- e.g. a served file with
// `if (_pendingClientUpdateAdvisory) _pendingClientUpdateAdvisoryPainted = false;`, both
// identifiers undeclared tree-wide.
test('dangling-global-lint --client fails on a bare identifier READ (not a call)', () => {
  const root = fixtureRoot({
    'public/index.html': '<html><body></body></html>\n',
    'public/js/fixture-module.js': "if (_thisReadIsNeverDeclared) { _thisWriteIsAlsoNeverDeclared = false; }\n",
    'lint/client-globals.json': JSON.stringify({ globals: [], loadOrderExceptions: {} }),
  });
  const result = run(['--client'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /fixture-module\.js:1 _thisReadIsNeverDeclared/);
  assert.match(result.stdout, /fixture-module\.js:1 _thisWriteIsAlsoNeverDeclared/);
});

// A function PARAMETER sharing a name with a real dangling call must
// never mask it -- params/catch bindings are excluded from the tree-wide declared set.
test('dangling-global-lint --server: an unrelated function param does not mask a real dangling call', () => {
  const root = fixtureRoot({
    'server.js': [
      'function helper(_recordRowsFlapDiagnostic) { return _recordRowsFlapDiagnostic; }',
      'helper(1);',
      '_recordRowsFlapDiagnostic();', // a DIFFERENT, real dangling call at module scope
    ].join('\n'),
    'lint/server-globals.json': JSON.stringify({ globals: [] }),
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /server\.js:3 _recordRowsFlapDiagnostic/);
});

// Companion: the SAME param name, called INSIDE its own function, must still resolve --
// params get real (if narrow) lexical scoping, not a blanket exclusion.
test('dangling-global-lint --server: a param IS resolvable inside its own function body', () => {
  const root = fixtureRoot({
    'server.js': [
      'function helper(callback) { return callback(); }',
      'helper(() => 1);',
    ].join('\n'),
    'lint/server-globals.json': JSON.stringify({ globals: [] }),
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// must exit 1 on a real (non-exempt) load-order finding, and the
// provider-order pass must see a UMD `root.X = ...` export (not just `window.X =`/
// `globalThis.X =`), since that's the real-world shape (terminal-projection-writer.js) an
// earlier version silently never saw.
test('dangling-global-lint --client: fails on an early UMD capture of a later UMD export', () => {
  const root = fixtureRoot({
    'public/index.html': [
      '<html><body>',
      '<script src="js/early.js"></script>',
      '<script src="js/provider.js"></script>',
      '</body></html>',
    ].join('\n'),
    // Module-top-level (inside the UMD factory) capture of globalThis.SomeGlobal -- exactly
    // the terminal-history-viewport.js:45 shape, but for a global whose ONLY provider is a
    // LATER <script>.
    'public/js/early.js': [
      "(function (root, factory) {",
      "  root.EarlyModule = factory();",
      "}(typeof globalThis !== 'undefined' ? globalThis : this, function () {",
      "  const captured = globalThis.SomeGlobal;",
      "  return { captured };",
      "}));",
    ].join('\n'),
    // UMD `root.X = ...` export -- NOT `window.X =`/`globalThis.X =` -- this is what the
    // provider-order pass never recognized.
    'public/js/provider.js': [
      "(function (root, factory) {",
      "  root.SomeGlobal = factory();",
      "}(typeof globalThis !== 'undefined' ? globalThis : this, function () {",
      "  return { value: 42 };",
      "}));",
    ].join('\n'),
    'lint/client-globals.json': JSON.stringify({ globals: [], loadOrderExceptions: {} }),
  });
  const result = run(['--client'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /early\.js:\d+ SomeGlobal/);
});

test('dangling-global-lint --client: passes once the capturing script loads AFTER its provider', () => {
  const root = fixtureRoot({
    'public/index.html': [
      '<html><body>',
      '<script src="js/provider.js"></script>',
      '<script src="js/early.js"></script>',
      '</body></html>',
    ].join('\n'),
    'public/js/early.js': [
      "(function (root, factory) {",
      "  root.EarlyModule = factory();",
      "}(typeof globalThis !== 'undefined' ? globalThis : this, function () {",
      "  const captured = globalThis.SomeGlobal;",
      "  return { captured };",
      "}));",
    ].join('\n'),
    'public/js/provider.js': [
      "(function (root, factory) {",
      "  root.SomeGlobal = factory();",
      "}(typeof globalThis !== 'undefined' ? globalThis : this, function () {",
      "  return { value: 42 };",
      "}));",
    ].join('\n'),
    'lint/client-globals.json': JSON.stringify({ globals: [], loadOrderExceptions: {} }),
  });
  const result = run(['--client'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// (2): the real served tree, after Part B's restore/delete fixes, resolves
// every call it makes -- this is the actual production gate this test exists to keep GREEN.
test('dangling-global-lint: the real client tree is clean', () => {
  const result = run(['--client']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// the real server tree must be reportable (exit 0, 0 unresolved
// page-context hits) and must agree with its ratchet baseline -- exit 0 once the baseline exists
// (written with --update-baseline in its own commit), exit 1 with the real hits
// listed before that. Both branches are the same contract, so this test passes either way.
test('dangling-global-lint: the real server tree is consistent with its baseline', () => {
  const report = run(['--server', '--report']);
  assert.equal(report.status, 0, report.stdout + report.stderr);
  assert.match(report.stdout, /0 unresolved page-context hit\(s\)/);

  const result = run(['--server']);
  assert.ok(result.status === 0 || result.status === 1, result.stdout + result.stderr);
  const hasBaseline = fs.existsSync(
    path.join(__dirname, '..', 'lint', 'dangling-global-server-baseline.json'),
  );
  assert.equal(result.status, hasBaseline ? 0 : 1, result.stdout + result.stderr);
  if (result.status === 1) {
    // Every line is a `file:line identifier` hit (the tool's own summary goes to stderr).
    for (const line of result.stdout.trim().split('\n')) {
      assert.match(line, /^[^\s:]+:\d+ \S+$/, line);
    }
  }
});

// -------------------------------------------------------------------------
// the masking defects this regime exists to catch
// -------------------------------------------------------------------------

// (a): the exact shape that shipped -- module A calls a name it never imported; sibling
// module B happens to declare it. The tree-wide `declared` set used to hide it (the mask);
// per-file resolution names A:line.
test('dangling-global-lint --server: a sibling file declaring the name does not mask an unimported use', () => {
  const root = serverTreeFixture({
    'lib/a.js': 'module.exports = function a() { return foo(); };\n',
    'lib/b.js': 'function foo() { return 1; }\nmodule.exports = foo;\n',
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /lib\/a\.js:1 foo/);
  assert.doesNotMatch(result.stdout, /lib\/b\.js/);
});

// (b): a block-scoped `const` used after its block (the runLaunchPlan shape) is reported --
// the naive model treated every let/const in the file as declared for the whole file.
test('dangling-global-lint --server: a block-scoped const used outside its block is reported', () => {
  const root = serverTreeFixture({
    'lib/c.js': 'try { const f = () => 1; void f; } catch { /* expected: nothing */ }\nf();\n',
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /lib\/c\.js:2 f/);
});

// -------------------------------------------------------------------------
// (c): the false-positive classes the resolver must NOT report
// -------------------------------------------------------------------------

test('dangling-global-lint --server: the sound-binding classes are not reported', () => {
  const root = serverTreeFixture({
    'lib/ok.js': [
      'hoisted();',                                              // hoisted function, used first
      'function hoisted() { return 1; }',
      'function withVarBeforeUse() { return v; var v = 2; }',    // var hoisted in its function
      'try { throw new Error("x"); } catch (err) { void err; }', // catch parameter
      'try { throw new Error("x"); } catch { }',                 // optional catch binding
      'function withDefault(a, b = a) { return [a, b]; }',       // earlier param in a later default
      'const named = function self(n) { return n > 0 ? self(n - 1) : 0; };',
      'class Klass { m() { return Klass; } }',                   // class declaration self-name
      'const KlassExpr = class SelfName { m() { return SelfName; } };',
      'function shorthand(x) { return { x }; }',                 // shorthand where x is bound
      'function guarded() { return typeof notDeclaredAnywhere; }',
      'function labelled() { outerLoop: for (;;) { break outerLoop; } }',
      'function props(obj) { return { keyName: 1, member: obj.somePropertyName }; }',
      'function usesArguments() { return arguments.length; }',    // non-arrow function binding
      'function cjs() { return [require, module, exports, __dirname, __filename]; }',
      'void [withVarBeforeUse, withDefault, named, Klass, KlassExpr, shorthand, guarded, labelled, props, usesArguments, cjs];',
    ].join('\n'),
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// -------------------------------------------------------------------------
// (d): the classes that MUST be reported
// -------------------------------------------------------------------------

test('dangling-global-lint --server: arguments at program scope, unbound shorthand, unbound default and a global leak are reported', () => {
  const root = serverTreeFixture({
    'lib/bad.js': [
      'void arguments;',                                          // no function scope -> unbound
      'const o = { y };',                                         // shorthand with y unbound
      'function withDefaultParam(x = unboundDefault) { return x; }',
      'leakedGlobal = 1;',                                        // sloppy-mode global leak
      'void [o, withDefaultParam];',
    ].join('\n'),
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /lib\/bad\.js:1 arguments/);
  assert.match(result.stdout, /lib\/bad\.js:2 y/);
  assert.match(result.stdout, /lib\/bad\.js:3 unboundDefault/);
  assert.match(result.stdout, /lib\/bad\.js:4 leakedGlobal/);
});

// -------------------------------------------------------------------------
// (e): page context
// -------------------------------------------------------------------------

test('dangling-global-lint --server: page callbacks resolve against browser builtins + the client tree, not this process', () => {
  const root = serverTreeFixture({
    'public/index.html': '<html><body></body></html>\n',
    // Declared ONLY in the client tree -- a page callback gets it from the browser page.
    'public/js/client-lib.js': 'function clientOnlyFn() { return 1; }\n',
    'lib/pagectx.js': [
      'async function run(page) {',
      '  await page.evaluate(() => window.x);',            // browser builtin -> NOT reported
      '  await page.evaluate(() => clientOnlyFn());',      // client tree declaration -> NOT reported
      '  await page.evaluate(() => notAClientGlobal());',  // neither -> reported
      '}',
      'void run;',
      'window.x;',                                         // outside any page callback -> reported
    ].join('\n'),
  });
  const result = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /lib\/pagectx\.js:4 notAClientGlobal/);
  assert.match(result.stdout, /lib\/pagectx\.js:7 window/);
  assert.doesNotMatch(result.stdout, /:2 /);
  assert.doesNotMatch(result.stdout, /:3 /);
});

// -------------------------------------------------------------------------
// ratchet meta-tests
// -------------------------------------------------------------------------

test('dangling-global-lint --server: a file above its baseline fails, a file below passes with a re-baseline hint and untouched bytes', () => {
  const above = serverTreeFixture({
    'lib/a.js': 'missingThing();\n',
  });
  writeBaseline(above, { 'lib/a.js': { count: 0, reason: 'unreviewed' } });
  const aboveResult = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: above });
  assert.equal(aboveResult.status, 1, aboveResult.stdout + aboveResult.stderr);
  assert.match(aboveResult.stdout, /lib\/a\.js:1 missingThing/);

  const below = serverTreeFixture({
    'lib/a.js': 'void 0;\n',
  });
  writeBaseline(below, { 'lib/a.js': { count: 3, reason: 'burn-down' } });
  const before = fs.readFileSync(baselinePath(below), 'utf8');
  const belowResult = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: below });
  assert.equal(belowResult.status, 0, belowResult.stdout + belowResult.stderr);
  assert.match(belowResult.stdout, /--update-baseline/);
  assert.equal(fs.readFileSync(baselinePath(below), 'utf8'), before, 'the gate must never rewrite the baseline');
});

test('dangling-global-lint --server: a parse failure and a file under no regime both fail closed with exit 2', () => {
  const broken = serverTreeFixture({
    'lib/broken.js': 'function ( {\n',
  });
  const brokenResult = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: broken });
  assert.equal(brokenResult.status, 2, brokenResult.stdout + brokenResult.stderr);
  assert.match(brokenResult.stderr, /FATAL: lib\/broken\.js: parse error/);

  const noRegime = serverTreeFixture({
    'lib/ok.js': 'void 0;\n',
    'newtop/stray.js': 'void 0;\n', // not in SERVER_TREE_DIRS, not public/** -> no regime
  });
  const noRegimeResult = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: noRegime });
  assert.equal(noRegimeResult.status, 2, noRegimeResult.stdout + noRegimeResult.stderr);
  assert.match(noRegimeResult.stderr, /newtop\/stray\.js: matches no regime/);

  const unanalyzable = serverTreeFixture({
    'lib/withstmt.js': 'with ({}) { void 0; }\n',
  });
  const unanalyzableResult = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: unanalyzable });
  assert.equal(unanalyzableResult.status, 2, unanalyzableResult.stdout + unanalyzableResult.stderr);
  assert.match(unanalyzableResult.stderr, /unanalyzable \(with at line 1\)/);

  const badBaseline = serverTreeFixture({ 'lib/ok.js': 'void 0;\n' });
  fs.writeFileSync(baselinePath(badBaseline), '{ not json');
  const badBaselineResult = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: badBaseline });
  assert.equal(badBaselineResult.status, 2, badBaselineResult.stdout + badBaselineResult.stderr);
  assert.match(badBaselineResult.stderr, /invalid JSON/);
});

test('dangling-global-lint --server --update-baseline: writes counts only, preserves reasons, drops zero entries, never ratchets up', () => {
  // Initial creation (no baseline file exists).
  const fresh = serverTreeFixture({
    'lib/a.js': 'missingThing();\nmissingOther();\n',
    'lib/clean.js': 'void 0;\n',
  });
  const created = run(['--server', '--update-baseline'], { DANGLING_GLOBAL_LINT_ROOT: fresh });
  assert.equal(created.status, 0, created.stdout + created.stderr);
  const written = JSON.parse(fs.readFileSync(baselinePath(fresh), 'utf8'));
  assert.deepEqual(written, {
    version: 1,
    files: { 'lib/a.js': { count: 2, reason: 'unreviewed' } },
  });
  // Counts only: no line numbers, no symbol names anywhere in the file's bytes.
  const raw = fs.readFileSync(baselinePath(fresh), 'utf8');
  assert.doesNotMatch(raw, /missingThing|missingOther/);

  // Re-run with one hit fixed: the reason is preserved, a zero-count entry is dropped.
  fs.writeFileSync(path.join(fresh, 'lib', 'a.js'), 'missingThing();\n');
  writeBaseline(fresh, {
    'lib/a.js': { count: 2, reason: 'burn-down' },
    'lib/clean.js': { count: 1, reason: 'stale' },
  });
  const shrunk = run(['--server', '--update-baseline'], { DANGLING_GLOBAL_LINT_ROOT: fresh });
  assert.equal(shrunk.status, 0, shrunk.stdout + shrunk.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath(fresh), 'utf8')), {
    version: 1,
    files: { 'lib/a.js': { count: 1, reason: 'burn-down' } },
  });

  // A count that would GROW an existing entry is refused, and nothing is written.
  fs.writeFileSync(path.join(fresh, 'lib', 'a.js'), 'missingThing();\nmissingOther();\n');
  const before = fs.readFileSync(baselinePath(fresh), 'utf8');
  const refused = run(['--server', '--update-baseline'], { DANGLING_GLOBAL_LINT_ROOT: fresh });
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /REFUSED, entry would grow -- lib\/a\.js: 2 > 1/);
  assert.equal(fs.readFileSync(baselinePath(fresh), 'utf8'), before);

  // --update-baseline is server-regime only.
  const wrongMode = run(['--update-baseline'], { DANGLING_GLOBAL_LINT_ROOT: fresh });
  assert.equal(wrongMode.status, 2, wrongMode.stdout + wrongMode.stderr);
});

test('dangling-global-lint --server --report: the full inventory, including page-context hits, always exits 0', () => {
  const root = serverTreeFixture({
    'public/index.html': '<html><body></body></html>\n',
    'lib/pagectx.js': 'async function run(page) { return page.evaluate(() => window.x); }\nvoid run;\n',
    'lib/a.js': 'missingThing();\n',
  });
  const result = run(['--server', '--report'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /UNRESOLVED lib\/a\.js:1 missingThing/);
  assert.match(result.stdout, /PAGE-CONTEXT lib\/pagectx\.js:1 window/);
  assert.match(result.stdout, /0 unresolved page-context hit\(s\)/);
});

// -------------------------------------------------------------------------
//  the --specs regime over tests/rendering
// -------------------------------------------------------------------------

test('dangling-global-lint --specs: a render spec calling a deleted helper fails, naming it', () => {
  // The exact shape here: the helper's declaration is gone, its call is not.
  const root = serverTreeFixture({
    'tests/rendering/scenarios/x.spec.js': [
      "const { test } = require('@playwright/test');",
      'test(\'prunes\', async ({ page }) => {',
      '  await stubPrune(page);',
      '});',
    ].join('\n'),
  });
  const result = run(['--specs'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^tests\/rendering\/scenarios\/x\.spec\.js:3 stubPrune$/m);
});

test('dangling-global-lint --specs: browser globals in a named page function and an addInitScript callback pass', () => {
  const root = serverTreeFixture({
    'lint/client-globals.json': JSON.stringify({ globals: ['Terminal'] }),
    'tests/rendering/helpers/h.js': [
      '// Runs in the PAGE: handed to page.evaluate by reference.',
      'function readRows() { return window._ctmState && document.title; }',
      'async function install(page) {',
      '  await page.addInitScript(() => { window.x = 1; });',
      '  await page.evaluate(() => new Terminal({}));',
      '  return page.evaluate(readRows);',
      '}',
      'module.exports = { install };',
    ].join('\n'),
  });
  const result = run(['--specs'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /--specs: clean \(1 file\(s\)\)/);
});

test('dangling-global-lint: a typeof-guarded branch may use the guarded name, and only that name', () => {
  const source = [
    "const a = typeof guardedFn === 'function' ? guardedFn(1) : null;",
    "const b = typeof otherGuard !== 'undefined' && otherGuard.run();",
    "const c = typeof guardedTwice === 'function' ? unguardedFn(1) : null;",
    "const d = typeof elseBranch === 'function' ? null : elseBranch();",
    'void a; void b; void c; void d;',
  ].join('\n');
  for (const [args, file] of [[['--server'], 'lib/g.js'], [['--specs'], 'tests/rendering/g.spec.js']]) {
    const result = run(args, { DANGLING_GLOBAL_LINT_ROOT: serverTreeFixture({ [file]: source }) });
    assert.equal(result.status, 1, `${args}: ${result.stdout}${result.stderr}`);
    const hits = result.stdout.trim().split('\n').sort();
    assert.deepEqual(hits, [`${file}:3 unguardedFn`, `${file}:4 elseBranch`].sort(), args.join(' '));
  }
});

test('dangling-global-lint --specs: a spec that does not parse fails closed with exit 2', () => {
  const root = serverTreeFixture({ 'tests/rendering/bad.spec.js': 'function (\n' });
  const result = run(['--specs'], { DANGLING_GLOBAL_LINT_ROOT: root });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /--specs: FATAL: tests\/rendering\/bad\.spec\.js: parse error/);
});

test('dangling-global-lint: the real render-spec tree is clean', () => {
  const result = run(['--specs']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// The canonical db.js split remains ordinary server code with independent CommonJS scopes.
test('dangling-global-lint --server checks database init and part modules independently', () => {
  const root = serverTreeFixture({
    'db/init/01.js': "'use strict'; const local = 1; module.exports = local;\n",
    'db/parts/01-query.js': "'use strict'; module.exports = local;\n",
  });
  try {
    const dangling = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
    assert.equal(dangling.status, 1, dangling.stdout + dangling.stderr);
    assert.match(dangling.stdout, /db\/parts\/01-query\.js:1 local/);
    assert.doesNotMatch(dangling.stderr, /matches no regime/);
    fs.writeFileSync(path.join(root, 'db', 'parts', '01-query.js'),
      "'use strict'; const local = 2; module.exports = local;\n");
    const bound = run(['--server'], { DANGLING_GLOBAL_LINT_ROOT: root });
    assert.equal(bound.status, 0, bound.stdout + bound.stderr);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
