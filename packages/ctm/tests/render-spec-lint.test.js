'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanProject, compareToBaseline, loadConfig } = require('../../../tools/render-spec-lint');

const REAL_CONFIG = path.join(__dirname, '..', 'lint', 'render-spec.config.json');

let tmp;
let configPath;

function writeSpec(rel, body) {
  const abs = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
}

function clearSpecs() {
  fs.rmSync(path.join(tmp, 'tests'), { recursive: true, force: true });
}

function scan() {
  return scanProject(loadConfig(['--config', configPath]));
}

const CLEAN = [
  "const { installRenderIsolation } = require('../helpers/terminal-helpers');",
  'installRenderIsolation(test);',
  "test.describe('x', () => {",
  "  test('a', async ({ page }) => { await page.screenshot({ path: test.info().outputPath('a.png') }); });",
  '});',
  '',
].join('\n');

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'render-spec-lint-'));
  fs.mkdirSync(path.join(tmp, 'lint'), { recursive: true });
  configPath = path.join(tmp, 'lint', 'render-spec.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['tests/rendering'],
    exclude: ['tests/rendering/soak/**'],
    rules: ['R-1', 'R-2'],
    baselinePath: 'render-spec-baseline.json',
  }));
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('flags a cwd-relative test-results literal at the right line', () => {
  clearSpecs();
  writeSpec('tests/rendering/scenarios/a.spec.js', CLEAN.replace(
    "test.info().outputPath('a.png')", "'test-results/x.png'"));
  const byRule = scan();
  assert.equal(byRule['R-1'].length, 0);
  assert.equal(byRule['R-2'].length, 1);
  assert.equal(byRule['R-2'][0].line, 4);
  assert.match(byRule['R-2'][0].reason, /outputPath/);
});

test('flags path.join test-results and hardcoded /tmp write targets', () => {
  clearSpecs();
  writeSpec('tests/rendering/scenarios/a.spec.js', [
    CLEAN,
    "const f = path.join('test-results', 'n.png');",
    "fs.writeFileSync('/tmp/proof.png', data);",
    "page.screenshot({ path: '/private/tmp/proof.png' });",
    "const ok = fs.writeFileSync(path.join(os.tmpdir(), 'ok.png'), data);",
    '',
  ].join('\n'));
  const lines = scan()['R-2'].map((v) => v.line);
  assert.deepEqual(lines, [7, 8, 9]);
});

test('flags a spec with no install call', () => {
  clearSpecs();
  writeSpec('tests/rendering/scenarios/a.spec.js', "test('a', async () => {});\n");
  const r1 = scan()['R-1'];
  assert.equal(r1.length, 1);
  assert.match(r1[0].reason, /missing top-level installRenderIsolation/);
});

test('flags an install that comes after test.beforeAll and says it must precede', () => {
  clearSpecs();
  writeSpec('tests/rendering/scenarios/a.spec.js', [
    'test.beforeAll(async () => {});',
    'installRenderIsolation(test);',
    "test('a', async () => {});",
    '',
  ].join('\n'));
  const r1 = scan()['R-1'];
  assert.equal(r1.length, 1);
  assert.match(r1[0].reason, /must precede test\.beforeAll\(/);
  assert.match(r1[0].reason, /registration order/);
});

test('flags an install nested in a describe body and installSessionCleanup', () => {
  clearSpecs();
  writeSpec('tests/rendering/scenarios/a.spec.js', [
    "test.describe('x', () => {",
    '  installRenderIsolation(test);',
    '  installSessionCleanup(test);',
    '});',
    '',
  ].join('\n'));
  const reasons = scan()['R-1'].map((v) => v.reason).join('\n');
  assert.match(reasons, /top level/);
  assert.match(reasons, /installSessionCleanup/);
});

test('a clean spec reports zero violations', () => {
  clearSpecs();
  writeSpec('tests/rendering/scenarios/a.spec.js', CLEAN);
  const byRule = scan();
  assert.equal(byRule['R-1'].length + byRule['R-2'].length, 0);
});

test('soak specs are excluded from the scan', () => {
  clearSpecs();
  writeSpec('tests/rendering/soak/long.spec.js', "test('s', async () => { fs.writeFileSync('test-results/s.png', d); });\n");
  const byRule = scan();
  assert.equal(byRule['R-1'].length + byRule['R-2'].length, 0);
});

test('baseline suppresses a violation and reports a fixed entry as removable', () => {
  clearSpecs();
  writeSpec('tests/rendering/scenarios/a.spec.js', CLEAN.replace(
    "test.info().outputPath('a.png')", "'test-results/x.png'"));
  const byRule = scan();
  const [violation] = byRule['R-2'];
  const { keyOf } = require('../../../tools/render-spec-lint');
  const baseline = { 'R-1': [], 'R-2': [keyOf(violation)] };

  const suppressed = compareToBaseline(byRule, baseline, ['R-1', 'R-2']);
  assert.equal(suppressed.newViolations.length, 0);
  assert.equal(suppressed.removable.length, 0);

  writeSpec('tests/rendering/scenarios/a.spec.js', CLEAN);
  const fixed = compareToBaseline(scan(), baseline, ['R-1', 'R-2']);
  assert.equal(fixed.newViolations.length, 0);
  assert.deepEqual(fixed.removable.map((r) => r.key), [keyOf(violation)]);

  const unlisted = compareToBaseline(byRule, { 'R-1': [], 'R-2': [] }, ['R-1', 'R-2']);
  assert.equal(unlisted.newViolations.length, 1);
});

test('the real render tree has zero violations and an empty committed baseline', () => {
  const byRule = scanProject(loadConfig(['--config', REAL_CONFIG]));
  for (const rule of Object.keys(byRule)) {
    assert.deepEqual(byRule[rule].map((v) => `${v.file}:${v.line}`), [], `${rule} violations`);
  }
  const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'render-spec-baseline.json'), 'utf8'));
  for (const rule of Object.keys(baseline)) assert.deepEqual(baseline[rule], [], `${rule} baseline must be empty`);
});
