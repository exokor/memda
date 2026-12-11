'use strict';

// Both
// directions are proven here -- a planted credential-directory fixture is reported as
// `file:line segment callee`, and the pure-string assertions deliberately kept are not.
// Fixtures live in mkdtemp'd trees (no in-tree writes) or in-memory strings, and are scanned
// through the lint's exported functions, no child process -- the CLI exit code is what the lint
// chain runs (tools/lint-parallel.js).
//
// The fixture TEXT is data, not code: it is held in no-expression template literals (the `${`
// inside them is escaped) so this test file is not itself a hit when the real-tree case below
// scans it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lintSource, lintTree, formatHit, ROOT } = require('../bin/credential-dir-fixture-lint');

// The four shapes the rule must catch, one per edge it climbs.
const POSITIVE_FIXTURE = `const home = '/tmp/h';
fs.mkdirSync(path.join(home, '.ssh'));
fs.mkdirSync(path.join(home, '.aws', 'x'));
fs.writeFileSync(home + '/.kube/config', '');
fs.mkdirSync(\`\${home}/.gnupg\`);
`;

// Nothing here may fail: a pure-string assertion, a NON-forbidden segment ('.git'), a prose
// comment, and a deliberate line carrying the allow-list annotation.
const NEGATIVE_FIXTURE = `assert.equal(isSensitive('/Users/example-u/.ssh/config'), true);
fs.mkdirSync(path.join(home, '.git'));
// a prose mention of .ssh in a comment is not a literal and must not trip the lint
fs.mkdirSync(path.join(home, '.ssh')) // ctm-allow credential-dir-fixture: subject of the test
`;

const CLEAN_TREE_FIXTURE = `const home = '/tmp/h';
fs.mkdirSync(path.join(home, '.git'));
assert.equal(isSensitive('/u/.ssh/config'), true);
`;

const PLANTED_TREE_FIXTURE = `const home = '/tmp/h';
fs.mkdirSync(path.join(home, '.ssh'));
`;

test('a bare path.join / path.resolve of a credential segment is NOT a hit (it creates nothing)', () => {
  const src = "const p = path.join(home, '.ssh', 'config');\nconst q = path.resolve(home, '.aws');\nfs.statSync(path.join(home, '.ssh'));\n";
  assert.deepEqual(lintSource(src, { sourcePath: 'tests/x.test.js' }), []);
});

test('(a) the four fixture shapes are hits, and the outermost listed callee is the one named', () => {
  const hits = lintSource(POSITIVE_FIXTURE, { sourcePath: 'tests/planted.test.js' });
  assert.deepEqual(hits.map((hit) => hit.line), [2, 3, 4, 5], 'one hit per line, in order');
  assert.deepEqual(hits.map((hit) => hit.segment), ['.ssh', '.aws', '.kube', '.gnupg']);
  assert.deepEqual(hits.map((hit) => hit.callee), ['mkdirSync', 'mkdirSync', 'writeFileSync', 'mkdirSync'],
    'fs.mkdirSync(path.join(home, \'.ssh\')) reports mkdirSync, not the inner join; the '
    + 'template-literal hole (`${home}/.gnupg`) reports the same');
  assert.equal(hits.every((hit) => hit.allowed === false), true);
});

test('(b) a pure-string assertion, a .git segment, and a comment are not hits; the annotation is allowed', () => {
  const hits = lintSource(NEGATIVE_FIXTURE, { sourcePath: 'tests/negative.test.js' });
  assert.deepEqual(hits.map((hit) => hit.line), [4], 'only the written .ssh join is a literal hit');
  assert.equal(hits[0].allowed, true, 'allow-list: the trailing ctm-allow comment makes it allowed');
  assert.deepEqual(hits.filter((hit) => !hit.allowed), [], '0 failing hits');
});

test('the report line is `file:LINE  segment  callee` with `  [allowed]` only when annotated', () => {
  const [allowed] = lintSource(NEGATIVE_FIXTURE, { sourcePath: 'tests/negative.test.js' });
  assert.equal(formatHit(allowed), 'tests/negative.test.js:4  .ssh  mkdirSync  [allowed]');
  const [failing] = lintSource("fs.mkdirSync(path.join(home, '.ssh'));\n", { sourcePath: 'tests/x.test.js' });
  assert.equal(formatHit(failing), 'tests/x.test.js:1  .ssh  mkdirSync');
});

test('the allow-list annotation only counts on the literal\'s own line', () => {
  const elsewhere = `// ctm-allow credential-dir-fixture: not on the hit line\nfs.mkdirSync(path.join(h, '.ssh'));\n`;
  const [hit] = lintSource(elsewhere, { sourcePath: 'tests/elsewhere.test.js' });
  assert.equal(hit.line, 2);
  assert.equal(hit.allowed, false);
});

test('literal edge forms: exact segment, inner /seg/, trailing /seg, leading seg/, and non-matching neighbours', () => {
  const forms = [
    ["fs.writeFileSync(h + '/.ssh', '');", 1],
    ["fs.writeFileSync(h + '/x/.aws/y', '');", 1],
    ["fs.writeFileSync(h + '/x/.ssh/y', '');", 1],
    ["fs.writeFileSync('.kube/config', '');", 1],
    ["fs.openSync('.gnupg', 'r');", 1],
    ["fs.writeFileSync(h + '/.sshx', '');", 0],
    ["fs.writeFileSync(h + '/xssh/y', '');", 0],
  ];
  for (const [source, expected] of forms) {
    assert.equal(lintSource(source, { sourcePath: 'tests/forms.test.js' }).length, expected, source);
  }
});

test('a literal handed to a non-listed callee is never a hit, even nested in one', () => {
  assert.deepEqual(lintSource("expect(someCall('/a/.ssh/b')).toBe(1);\n", { sourcePath: 'x.test.js' }), []);
  assert.deepEqual(lintSource("const p = { '.ssh': 1 };\n", { sourcePath: 'x.test.js' }), []);
});

test('lintTree flags a planted fixture in a temp tree and passes clean neighbours', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-dir-fixture-lint-'));
  try {
    for (const dir of ['tests', 'tests-integration', 'tests-e2e']) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'clean.test.js'), CLEAN_TREE_FIXTURE);
    fs.writeFileSync(path.join(root, 'tests-integration', 'planted.test.js'), PLANTED_TREE_FIXTURE);
    fs.writeFileSync(path.join(root, 'tests-e2e', 'prose.test.js'), "// .ssh mentioned in prose\nconst ok = 1;\n");

    const hits = lintTree(root);
    assert.deepEqual(hits.map((hit) => `${hit.file}:${hit.line}`), ['tests-integration/planted.test.js:2']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The hit list is printed in the failure message so the annotation that clears it is
// unambiguous.
test('(c) the real tree has no failing credential-dir fixture', () => {
  const hits = lintTree(ROOT);
  const failing = hits.filter((hit) => !hit.allowed).map((hit) => `${hit.file}:${hit.line}  ${hit.segment}  ${hit.callee}`);
  assert.deepEqual(failing, [], 'every hit must be annotated with // ctm-allow credential-dir-fixture: <reason>');
});
