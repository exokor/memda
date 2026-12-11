'use strict';

// Every function exported from the platform seam is exercised in a test with platform: 'win32' and
// one with platform: 'linux'. The check reads the seam modules' own exports and scans the seam's test
// sources for calls, so a new seam export with no Windows (or no Linux) call fails here and is named.
// A function whose parameter list mentions neither `platform` nor `flavor` has no platform branch to
// take, so one call satisfies it. The check is deliberately textual: it proves a call exists, not
// that the call asserts the right thing (that is a review rule).
// A guard keeps the check honest: a fixture module with one export tested on only one platform must be
// reported and named.
// The module sources are read with `fs.readFileSync` and evaluated with `Module#_compile` (the way a
// fixture tree is loaded elsewhere in this suite) because the specifiers are computed; a computed
// `require()` would be an undeclared dynamic-require site for tools/dynamic-require-lint.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Module } = require('node:module');
const { after, test } = require('node:test');
const { projectDirs, REPO_ROOT } = require('../tools/lib-repo-layout');

// Resolved, never spelled: a test file may not name this repository's layout literally
// (tools/layout-literal-lint.js).
const SEAM_DIR = path.dirname(require.resolve('../packages/shared/platform/capabilities.js'));
// The browser copy of the path rules lives in the CTM project's tree. Its directory comes from the
// layout table, so the OSS export's `packages/ctm/` spelling resolves here too; the specifier below
// is computed from it rather than written out.
const BROWSER_RULES_FILE = path.join(REPO_ROOT, projectDirs().ctm, 'public', 'js', 'core', 'fs-path.js');
const TEST_DIR = __dirname;
const SELF = path.basename(__filename);

const tempRoots = [];

after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-seam-coverage-'));
  tempRoots.push(dir);
  return dir;
}

// Load a module from a computed path without a computed require() (see the header).
function loadModule(file) {
  const source = fs.readFileSync(file, 'utf8');
  const mod = new Module(file, null);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(source, file);
  return mod.exports;
}

function moduleFiles(dir) {
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'))
    .sort();
}

function seamTestSources(dirs) {
  return dirs.flatMap((dir) => fs.readdirSync(dir)
    .filter((name) => name.endsWith('.test.js') && name !== SELF)
    .sort()
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8')));
}

// This file sits in the test root; the seam's own tests live one directory down (tests/platform/).
const SEAM_TEST_DIRS = [TEST_DIR, path.join(TEST_DIR, 'platform')];

// The declared parameter list of a function, from its own source text.
function parameterText(fn) {
  const text = Function.prototype.toString.call(fn);
  const open = text.indexOf('(');
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return '';
}

function takesPlatform(fn) {
  return /\b(?:platform|flavor)\b/.test(parameterText(fn));
}

// The top-level argument text of every `<name>(...)` call in `source`.
function callArgumentTexts(source, name) {
  const re = new RegExp(`(?<![\\w$])${name}\\s*\\(`, 'g');
  const found = [];
  let match;
  while ((match = re.exec(source)) !== null) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      const char = source[i];
      if (char === '(' || char === '[' || char === '{') depth += 1;
      else if (char === ')' || char === ']' || char === '}') {
        depth -= 1;
        if (depth === 0) { found.push(source.slice(open + 1, i)); break; }
      }
    }
  }
  return found;
}

// Names every export that lacks a win32 call, a linux call, or any call at all.
function coverageReport({ modules, sources }) {
  const missing = [];
  for (const [moduleName, exported] of Object.entries(modules)) {
    for (const [name, value] of Object.entries(exported)) {
      if (typeof value !== 'function') continue;
      const calls = sources.flatMap((source) => callArgumentTexts(source, name));
      if (calls.length === 0) {
        missing.push(`${moduleName}: ${name} is never called in a seam test`);
        continue;
      }
      if (!takesPlatform(value)) continue;
      if (!calls.some((args) => args.includes("'win32'"))) missing.push(`${moduleName}: ${name} is never called with platform 'win32'`);
      if (!calls.some((args) => args.includes("'linux'"))) missing.push(`${moduleName}: ${name} is never called with platform 'linux'`);
    }
  }
  return missing;
}

function seamModules(dir) {
  const modules = {};
  for (const name of moduleFiles(dir)) modules[name] = loadModule(path.join(dir, name));
  return modules;
}

// Every module specifier in `source` (the seam may use node: builtins and its own siblings only).
function requireSpecifiers(source) {
  const found = [];
  const re = /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
  let match;
  while ((match = re.exec(source)) !== null) found.push(match[2]);
  return found;
}

test('every seam export is called with platform win32 and with platform linux', () => {
  const modules = seamModules(SEAM_DIR);
  assert.ok(Object.keys(modules).length >= 10, 'the seam is ten modules');
  const missing = coverageReport({ modules, sources: seamTestSources(SEAM_TEST_DIRS) });
  assert.deepEqual(missing, [], `seam exports without a win32/linux test:\n  ${missing.join('\n  ')}`);
});

test('the coverage check names a fixture export tested on only one platform', () => {
  const dir = makeTempRoot();
  fs.writeFileSync(path.join(dir, 'fixture.js'), [
    "'use strict';",
    'module.exports = {',
    '  bothPlatforms({ platform = process.platform } = {}) { return platform; },',
    '  linuxOnly({ platform = process.platform } = {}) { return platform; },',
    '  platformFree(value) { return value; },',
    '  uncalled({ platform = process.platform } = {}) { return platform; },',
    '};',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'fixture.test.js'), [
    "'use strict';",
    "const fixture = require('./fixture.js');",
    "fixture.bothPlatforms({ platform: 'win32' });",
    "fixture.bothPlatforms({ platform: 'linux' });",
    "fixture.linuxOnly({ platform: 'linux' });",
    "fixture.platformFree('x');",
    '',
  ].join('\n'));

  const missing = coverageReport({
    modules: seamModules(dir),
    sources: seamTestSources([dir]),
  });
  assert.deepEqual(missing, [
    "fixture.js: linuxOnly is never called with platform 'win32'",
    'fixture.js: uncalled is never called in a seam test',
  ]);
});

// A seam module requires Node core and its own
// siblings, with ONE deliberate exception. `packages/shared/platform/fs-path.js` re-exports the browser copy of
// the path rules (the CTM project's `public/js/core/fs-path.js`, loaded by the pages as a classic
// script), because the rules live in exactly one file: two copies is the drift this exists
// to prevent. No other seam module may require outside Node core, and this one may require nothing
// else -- the map is name -> the single specifier each may use. The repository's cross-package rule
// makes that specifier the CTM project's workspace name plus the file's path inside the project; both
// halves are derived here (the name from the project's own package.json, the path from the layout
// table) so no repository layout name is spelled (tools/layout-literal-lint.js).
const CTM_PROJECT_DIR = path.join(REPO_ROOT, projectDirs().ctm);
const CTM_WORKSPACE_NAME = JSON.parse(fs.readFileSync(path.join(CTM_PROJECT_DIR, 'package.json'), 'utf8')).name;
const CROSS_SIBLING_REQUIRES = new Map([
  ['fs-path.js', `${CTM_WORKSPACE_NAME}/${path.relative(CTM_PROJECT_DIR, BROWSER_RULES_FILE).split(path.sep).join('/')}`],
]);

test('every seam module requires Node core and its own siblings, nothing else', () => {
  // Non-vacuity: the one allowed cross-sibling specifier must still name a file that EXISTS. Had the
  // exception gone stale (the browser copy moved, the CTM project renamed in the layout), the entry
  // would silently allow nothing and this rule would stop covering the module it names.
  for (const [name, specifier] of CROSS_SIBLING_REQUIRES) {
    // Resolved by hand through the workspace link npm ci creates (a computed require.resolve would be
    // an undeclared dynamic-require site, see the header).
    const resolved = path.join(REPO_ROOT, 'node_modules', ...specifier.split('/'));
    assert.ok(fs.existsSync(resolved), `${name}: allowed specifier ${specifier} does not resolve to a file`);
    assert.equal(fs.realpathSync(resolved), fs.realpathSync(BROWSER_RULES_FILE),
      `${name}: allowed specifier ${specifier} resolves to ${resolved}, not the browser copy of the path rules`);
  }
  const exceptions = new Set(CROSS_SIBLING_REQUIRES.keys());
  const seen = new Set();
  const violations = [];
  for (const name of moduleFiles(SEAM_DIR)) {
    const source = fs.readFileSync(path.join(SEAM_DIR, name), 'utf8');
    const allowed = CROSS_SIBLING_REQUIRES.get(name);
    for (const specifier of requireSpecifiers(source)) {
      if (specifier === allowed) { seen.add(name); continue; }
      if (!specifier.startsWith('node:') && !specifier.startsWith('./')) violations.push(`${name}: ${specifier}`);
    }
  }
  // Non-vacuity: the exception is exercised, not merely declared -- fs-path.js really does carry the
  // one cross-sibling require this rule exists to permit.
  assert.deepEqual([...exceptions].filter((name) => !seen.has(name)), [],
    'seam module holds no cross-sibling require to exempt');
  assert.deepEqual(violations, [], `seam modules requiring outside Node core:\n  ${violations.join('\n  ')}`);
});
