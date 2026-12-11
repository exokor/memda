'use strict';

// The lint is what keeps the
// per-version approval policy from growing back — a pinned release literal in a runtime path used to
// refuse an installed newer version, and the later policy change removed the qualified-version table
// from every runtime path. Both directions are proven here: the
// finished lib tree is clean, and an injected failure is reported as `file:line: <what>` — for a
// pinned release literal and for a runtime reference to the historical table (direct, aliased,
// destructured or reached as a static string key).
//
// Every fixture lives in a mkdtemp'd copy (no in-tree writes) and is scanned through the
// lint's exported functions, no child process — the CLI exit code is what the lint chain itself
// runs (tools/lint-parallel.js), and spawning here would (correctly) read as an integration signal
// (tools/classify-test-tier.js), moving this file out of the unit tier.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  scanSource, scanForbiddenSource, lintTree, OWNER_BASENAME, VERSION_LITERAL, FORBIDDEN_IDENTIFIERS,
} = require('../../../tools/codex-version-literal-lint');

const LIB_ROOT = path.resolve(__dirname, '..', 'lib');
// Path inside a fixture's scan root, and the display path the lint reports for it: fixtures are
// scanned at the LIB directory itself, exactly as the default `--lib packages/ctm/lib` does,
// so the historical table module sits at the scan root and is the only path exempt from the walk.
const NATIVE_HISTORY_CONTROL = 'native-history-control.js';

function fixtureTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-version-literal-lint-'));
  const lib = path.join(root, 'lib');
  fs.cpSync(LIB_ROOT, lib, { recursive: true });
  return { root, lib };
}

test('a version literal in a code token is a hit, in a comment it is not', () => {
  assert.deepEqual(scanSource("const v = '0.164.0';\n"), [{ line: 1, literal: '0.164.0' }]);
  assert.deepEqual(scanSource('const v = `codex-0.163.0`;\n'), [{ line: 1, literal: '0.163.0' }]);
  assert.deepEqual(scanSource('const matcher = /^0\\.162\\.1$/;\n'), [{ line: 1, literal: '0.162.1' }]);
  assert.deepEqual(scanSource('// measured on 0.162.1\n'), [], 'a comment records a measurement, it is not a pin');
  assert.deepEqual(scanSource('/* 0.162.1 */\n'), []);
  assert.deepEqual(scanSource('const n = 0.162;\n'), [], 'a partial version is not a version literal');
  assert.deepEqual(scanSource("const v = '0.199.9';\n"), [{ line: 1, literal: '0.199.9' }],
    'the walk is not limited to the versions in the table');
});

test('a hit carries its own line, not the enclosing token line', () => {
  const source = ['const template = `', 'line two 0.165.0', '`;'].join('\n');
  assert.deepEqual(scanSource(source), [{ line: 2, literal: '0.165.0' }]);
});

test('the lint pattern does not match a longer digit run', () => {
  VERSION_LITERAL.lastIndex = 0;
  assert.equal(VERSION_LITERAL.test('10.162.1'), false);
  VERSION_LITERAL.lastIndex = 0;
  assert.equal(VERSION_LITERAL.test('0.162.1'), true);
});

test('the finished lib tree has no version literal outside the qualified table', () => {
  const { scanned, failures } = lintTree(LIB_ROOT);
  assert.ok(scanned > 1000, `the walk really visited the lib tree (${scanned} files)`);
  assert.deepEqual(failures, [], `no version literals outside lib/${OWNER_BASENAME}`);
  assert.equal(fs.existsSync(path.join(LIB_ROOT, OWNER_BASENAME)), true,
    'the one file allowed to write the table exists');
});

test('an injected version literal fails the lint naming file:line', () => {
  const { root, lib } = fixtureTree();
  try {
    const file = path.join(lib, NATIVE_HISTORY_CONTROL);
    const before = fs.readFileSync(file, 'utf8');
    // The file ends with a newline, so the appended statement lands on the next line number.
    const injectedLine = before.split('\n').length;
    fs.writeFileSync(file, `${before}const injectedQualifiedVersion = '0.164.0';\n`);
    const { failures } = lintTree(lib);
    assert.equal(failures.length, 1, 'exactly the injected literal is reported');
    assert.equal(failures[0].file, NATIVE_HISTORY_CONTROL);
    assert.equal(failures[0].line, injectedLine);
    assert.equal(failures[0].literal, '0.164.0');
    assert.equal(failures[0].message, `${NATIVE_HISTORY_CONTROL}:${injectedLine}: 0.164.0`,
      'the message is the CLI\'s `file:line: literal` line');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a comment naming a version does not fail the lint', () => {
  const { root, lib } = fixtureTree();
  try {
    const file = path.join(lib, NATIVE_HISTORY_CONTROL);
    fs.appendFileSync(file, '// measured on 0.162.1 (comment sites in lib/ are deliberate)\n');
    assert.deepEqual(lintTree(lib).failures, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the qualified table itself is exempt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-version-literal-lint-owner-'));
  try {
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(LIB_ROOT, OWNER_BASENAME), path.join(root, 'lib', OWNER_BASENAME));
    const { failures } = lintTree(path.join(root, 'lib'));
    assert.deepEqual(failures, [], 'the table module carries the literal by design');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── A runtime reference to the historical table is the other way the approval policy
// grows back, so the walk rejects the identifiers themselves, not just version literals ──

function scratchLib(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-version-authority-lint-'));
  for (const [rel, source] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

test('every forbidden name is a runtime identifier, never a version literal', () => {
  assert.deepEqual([...FORBIDDEN_IDENTIFIERS].sort(), [
    'CODEX_QUALIFIED_FLOOR', 'CODEX_QUALIFIED_VERSIONS', 'LATEST_QUALIFIED_CODEX_VERSION',
    'codexQualification', 'isQualifiedCodexVersion',
  ]);
});

test('a direct call, an aliased destructure, a shorthand and a member access are all hits', () => {
  const cases = [
    ['direct call', "const ok = isQualifiedCodexVersion('0.162.1');\n"],
    ['qualified call', "const q = codexQualification(latest);\n"],
    ['table read', "const rows = CODEX_QUALIFIED_VERSIONS;\n"],
    ['latest read', "const newest = LATEST_QUALIFIED_CODEX_VERSION;\n"],
    ['floor read', "const floor = CODEX_QUALIFIED_FLOOR;\n"],
    ['aliased destructure', "const { codexQualification: check } = require('./codex-harness-qualification');\n"],
    ['shorthand destructure', "const { CODEX_QUALIFIED_VERSIONS } = require('./codex-harness-qualification');\n"],
    ['esm import specifier', "import { isQualifiedCodexVersion } from './codex-harness-qualification.js';\n"],
    ['namespace member', "const table = qualification.CODEX_QUALIFIED_FLOOR;\n"],
    ['static string key', "const floor = qualification['CODEX_QUALIFIED_FLOOR'];\n"],
    ['template key', 'const rows = qualification[`CODEX_QUALIFIED_VERSIONS`];\n'],
    ['object literal key', "module.exports = { LATEST_QUALIFIED_CODEX_VERSION: 1 };\n"],
    // Quoted/computed destructuring keys: the key is a Literal, not an Identifier, so the name is
    // only visible through the property key.
    ['quoted destructure key', "const { 'codexQualification': allowed } = require('./codex-harness-qualification');\n"],
    ['computed destructure key', "const { ['isQualifiedCodexVersion']: allowed } = qualification;\n"],
    ['computed template destructure key', 'const { [`CODEX_QUALIFIED_VERSIONS`]: allowed } = qualification;\n'],
    ['quoted object key', "module.exports = { 'LATEST_QUALIFIED_CODEX_VERSION': 1 };\n"],
    ['computed object key', "const row = { ['CODEX_QUALIFIED_FLOOR']: '0.162.1' };\n"],
  ];
  for (const [label, source] of cases) {
    const hits = scanForbiddenSource(source);
    assert.equal(hits.length, 1, `${label} is one hit`);
    assert.equal(hits[0].line, 1, `${label} reports its own line`);
    assert.ok(FORBIDDEN_IDENTIFIERS.includes(hits[0].name), label);
  }
});

test('comments and unrelated names never trip the reference walk', () => {
  assert.deepEqual(scanForbiddenSource('// the table (isQualifiedCodexVersion) is evidence\n'), []);
  assert.deepEqual(scanForbiddenSource('/* codexQualification, CODEX_QUALIFIED_FLOOR */\n'), []);
  // The adapter/schema identity constants stay legal, and so does a same-prefix name.
  assert.deepEqual(scanForbiddenSource("const a = CODEX_CONTROL_ADAPTER;\nconst b = CODEX_COMPACTION_SCHEMA_RECEIPT;\n"), []);
  assert.deepEqual(scanForbiddenSource("const a = codexQualificationRevision;\n"), []);
  assert.deepEqual(scanForbiddenSource("const a = 'CODEX_QUALIFIED_FLOOR';\n"), [], 'a bare string is not a reference');
});

test('an injected runtime reference fails the lint naming file:line and the concrete alternative', () => {
  const root = scratchLib({ 'lib/wiring.js': "const { codexQualification } = require('./codex-harness-qualification');\n" });
  try {
    const { failures } = lintTree(path.join(root, 'lib'));
    assert.equal(failures.length, 1);
    assert.equal(failures[0].file, 'wiring.js');
    assert.equal(failures[0].line, 1);
    assert.equal(failures[0].identifier, 'codexQualification');
    assert.match(failures[0].message, /^wiring\.js:1: codexQualification \(/);
    assert.match(failures[0].message, /validate the concrete operation/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('only the exact root-level owner is exempt, never a nested file with the same basename', () => {
  const source = "const { isQualifiedCodexVersion } = require('../codex-harness-qualification');\n";
  const nested = scratchLib({ [`lib/vendor/${OWNER_BASENAME}`]: source });
  try {
    const { failures } = lintTree(path.join(nested, 'lib'));
    assert.equal(failures.length, 1, 'a nested module that re-implements the gate is not exempt');
    assert.equal(failures[0].file, `vendor/${OWNER_BASENAME}`);
  } finally {
    fs.rmSync(nested, { recursive: true, force: true });
  }
  const root = scratchLib({ [`lib/${OWNER_BASENAME}`]: source });
  try {
    assert.deepEqual(lintTree(path.join(root, 'lib')).failures, [], 'the historical module itself may name its own exports');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
