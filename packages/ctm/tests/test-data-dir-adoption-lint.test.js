'use strict';

// the adoption lint's own contract, exercised in-process over synthetic sources -- no child
// process, so this file stays in the unit tier (tools/classify-test-tier.js reads a spawn as an
// integration signal). The CLI exit code is what tools/lint-parallel.js runs; `lintSource` /
// `scan` are what the rules are asserted through here.
//
// Both directions are proven: direct adoption, fallback adoption and the incident's
// indirect `dataDir = prevDataDir` shape) fire, and the four things that must NOT fire -- the
// save/restore pattern, a bare guard read, an inline-exempted line, and a commented-out line --
// stay silent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lintSource, scan } = require('../../../tools/test-data-dir-adoption-lint');

const lines = (...parts) => `${parts.join('\n')}\n`;
const rulesOf = (source) => lintSource(source, 'fixture.test.js').map((finding) => finding.rule);

test('R1: an assignment from the inherited data-dir env var is a finding', () => {
  assert.deepEqual(rulesOf(lines('const dataDir = process.env.CTM_DATA_DIR;')), ['R1']);
  assert.deepEqual(rulesOf(lines('dataDir = process.env.MEMDA_DATA_DIR;')), ['R1']);
});

test('R1: the value wrapped in one call is still a finding', () => {
  assert.deepEqual(rulesOf(lines('const dataDir = assertDisposableDataDir(process.env.MEMDA_DATA_DIR);')), ['R1']);
});

test('R1: a save-named variable is not a finding', () => {
  for (const name of ['prevDataDir', 'previousDataDir', 'savedDataDir', 'origDataDir', 'originalDataDir', 'oldDataDir']) {
    assert.deepEqual(rulesOf(lines(`const ${name} = process.env.MEMDA_DATA_DIR;`)), [], `${name} must not fire`);
  }
});

test('R1: a path built from the env var is not an adoption (only the value itself is)', () => {
  assert.deepEqual(rulesOf(lines("const dir = path.join(process.env.MEMDA_DATA_DIR, 'coding-logs');")), []);
});

test('R2: a fallback assignment to the data-dir env var is a finding', () => {
  assert.deepEqual(rulesOf(lines("process.env.CTM_DATA_DIR = process.env.CTM_DATA_DIR || require('os').tmpdir();")), ['R2']);
  assert.deepEqual(rulesOf(lines('process.env.MEMDA_DATA_DIR = process.env.MEMDA_DATA_DIR ?? fallback;')), ['R2']);
});

test('R2: a guard read of the env var is not a finding', () => {
  assert.deepEqual(rulesOf(lines("if (!process.env.CTM_DATA_DIR || path.resolve(process.env.CTM_DATA_DIR) !== expected) return;")), []);
});

test('R3: the incident shape -- a saved dir handed to the test\'s own data dir -- is a finding', () => {
  const source = lines(
    'const prevDataDir = process.env.MEMDA_DATA_DIR;',
    'let dataDir = null;',
    'dataDir = prevDataDir;',
  );
  assert.deepEqual(rulesOf(source), ['R3'], 'the save itself (R1, save-named) and the adoption (R3)');
  assert.deepEqual(
    rulesOf(lines('const prevDataDir = process.env.MEMDA_DATA_DIR;', 'dataDir = assertDisposableDataDir(prevDataDir);')),
    ['R3'],
  );
});

test('R3: a save-named variable that was not bound from the env var is not a finding', () => {
  assert.deepEqual(rulesOf(lines('dataDir = prevDataDir;')), []);
});

test('save/restore does not fire, by name or by shape', () => {
  // By name: the historical pattern -- save at the top, restore in after().
  assert.deepEqual(rulesOf(lines(
    'const prevDataDir = process.env.MEMDA_DATA_DIR;',
    'process.env.MEMDA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "x-"));',
    'process.env.MEMDA_DATA_DIR = prevDataDir;',
  )), []);
  // By shape: any name, as long as the file writes the value back to the same env var.
  assert.deepEqual(rulesOf(lines(
    'const envDir = process.env.CTM_DATA_DIR;',
    'process.env.CTM_DATA_DIR = owned;',
    'process.env.CTM_DATA_DIR = envDir;',
  )), []);
  // By shape, `delete` form: restored under a null guard.
  assert.deepEqual(rulesOf(lines(
    'const priorDir = process.env.CTM_DATA_DIR;',
    'process.env.CTM_DATA_DIR = owned;',
    'if (priorDir === undefined) delete process.env.CTM_DATA_DIR;',
    'else process.env.CTM_DATA_DIR = priorDir;',
  )), []);
});

test('the inline exemption suppresses the line it is on and the line below it', () => {
  assert.deepEqual(rulesOf(lines(
    '// live-data-adoption-ok: asserts the ambient CTM_DATA_DIR, it is not adopted',
    'const declared = process.env.CTM_DATA_DIR;',
  )), []);
  assert.deepEqual(rulesOf(lines(
    'const declared = process.env.CTM_DATA_DIR; // live-data-adoption-ok: environment-guard assertion',
  )), []);
  // A bare marker with no reason is not an exemption.
  assert.deepEqual(rulesOf(lines(
    '// live-data-adoption-ok:',
    'const declared = process.env.CTM_DATA_DIR;',
  )), ['R1']);
});

test('a commented-out adoption line does not fire', () => {
  assert.deepEqual(rulesOf(lines('// const dataDir = process.env.CTM_DATA_DIR;')), []);
  assert.deepEqual(rulesOf(lines('/* dataDir = process.env.CTM_DATA_DIR; */')), []);
});

test('findings carry the file label and a 1-based line number', () => {
  const findings = lintSource(lines('const ok = 1;', 'const dataDir = process.env.MEMDA_DATA_DIR;'), 'planted.test.js');
  assert.deepEqual(findings, [{ line: 2, rule: 'R1', text: 'const dataDir = process.env.MEMDA_DATA_DIR;', file: 'planted.test.js' }]);
});

test('scan() flags a planted file in a fixture tree and passes a clean one', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adoption-lint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'planted.test.js'), lines('const dataDir = process.env.MEMDA_DATA_DIR;'));
  fs.writeFileSync(path.join(root, 'tests', 'clean.test.js'), lines('const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "x-"));'));

  const planted = scan({ root, files: ['tests/planted.test.js'] });
  assert.equal(planted.length, 1);
  assert.equal(planted[0].file, 'tests/planted.test.js');
  assert.equal(planted[0].rule, 'R1');

  assert.deepEqual(scan({ root, files: ['tests/clean.test.js'] }), []);
});
