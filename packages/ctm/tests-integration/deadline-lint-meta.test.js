'use strict';

// Meta-tests for bin/deadline-lint.js and the enforcement rules it implements. Runs the linter as a
// real child process against fixture trees built fresh in a
// tmp dir per test, mirroring tests-integration/session-access-lint-meta.test.js's structure.
//
// RED-FIRST: this file is red until bin/deadline-lint.js exists.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const LINT_BIN = path.resolve(__dirname, '..', 'bin', 'deadline-lint.js');

function makeFixture(prefix, relFiles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-deadline-lint-${prefix}-`));
  const configDir = path.join(root, 'lint');
  fs.mkdirSync(configDir, { recursive: true });
  for (const rel of relFiles) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  }
  return {
    root,
    configDir,
    configPath: path.join(configDir, 'deadline-lint.config.json'),
    baselinePath: path.join(configDir, 'deadline-baseline.json'),
  };
}

function writeConfig(fixture, config) {
  fs.writeFileSync(fixture.configPath, JSON.stringify({
    projectRoot: '..',
    baselinePath: 'deadline-baseline.json',
    ...config,
  }, null, 2));
}

function writeBaseline(fixture, baseline) {
  fs.writeFileSync(fixture.baselinePath, JSON.stringify({ version: 1, counts: {}, ...baseline }, null, 2));
}

function readBaseline(fixture) {
  return JSON.parse(fs.readFileSync(fixture.baselinePath, 'utf8'));
}

function run(fixture, extraArgs = []) {
  try {
    const output = execFileSync(process.execPath, [LINT_BIN, '--config', fixture.configPath, ...extraArgs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout: output, stderr: '' };
  } catch (error) {
    return { status: error.status, stdout: error.stdout, stderr: error.stderr };
  }
}

test('a bare setTimeout with no registration and no exemption fails at maxNewFileOccurrences 0', () => {
  const fixture = makeFixture('bare', ['a.js']);
  fs.writeFileSync(path.join(fixture.root, 'a.js'), [
    'function scheduleFoo(callerMs) {',
    '  setTimeout(() => {}, 10);',
    '}',
    'module.exports = { scheduleFoo };',
  ].join('\n'));
  writeConfig(fixture, { files: ['a.js'] });
  writeBaseline(fixture, {});

  const bad = run(fixture);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /a\.js: 1 unregistered\/unexempt timer sites exceeds maxNewFileOccurrences 0/);
});

test('a setTimeout whose enclosing function references deriveInnerBudget passes unbaselined', () => {
  const fixture = makeFixture('registered', ['b.js']);
  fs.writeFileSync(path.join(fixture.root, 'b.js'), [
    'function scheduleBar(callerMs) {',
    '  const budget = deriveInnerBudget(callerMs);',
    '  setTimeout(() => {}, budget);',
    '}',
    'module.exports = { scheduleBar };',
  ].join('\n'));
  writeConfig(fixture, { files: ['b.js'] });
  writeBaseline(fixture, {});

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);
});

test('a setTimeout whose enclosing function references createDeadlineRegistry passes unbaselined', () => {
  const fixture = makeFixture('registry', ['b2.js']);
  fs.writeFileSync(path.join(fixture.root, 'b2.js'), [
    'function arm(registry) {',
    '  const handle = createDeadlineRegistry();',
    '  setTimeout(() => {}, 10);',
    '}',
    'module.exports = { arm };',
  ].join('\n'));
  writeConfig(fixture, { files: ['b2.js'] });
  writeBaseline(fixture, {});

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);
});

test('a /* deadline-exempt: <reason> */ comment on the same line exempts the site', () => {
  const fixture = makeFixture('exempt-same', ['c.js']);
  fs.writeFileSync(path.join(fixture.root, 'c.js'), [
    'function scheduleBaz() {',
    '  setTimeout(() => {}, 10); /* deadline-exempt: fixture, no caller budget applies */',
    '}',
    'module.exports = { scheduleBaz };',
  ].join('\n'));
  writeConfig(fixture, { files: ['c.js'] });
  writeBaseline(fixture, {});

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);
});

test('a /* deadline-exempt: <reason> */ comment on the preceding line exempts the site', () => {
  const fixture = makeFixture('exempt-prev', ['c2.js']);
  fs.writeFileSync(path.join(fixture.root, 'c2.js'), [
    'function scheduleQux() {',
    '  /* deadline-exempt: fixture, no caller budget applies */',
    '  setTimeout(() => {}, 10);',
    '}',
    'module.exports = { scheduleQux };',
  ].join('\n'));
  writeConfig(fixture, { files: ['c2.js'] });
  writeBaseline(fixture, {});

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);
});

test('an unregistered setTimeout inside an if-block still resolves to its enclosing FUNCTION, not the if-block', () => {
  const fixture = makeFixture('control-flow', ['d.js']);
  fs.writeFileSync(path.join(fixture.root, 'd.js'), [
    'function scheduleQuux(cond, callerMs) {',
    '  const budget = deriveInnerBudget(callerMs);',
    '  if (cond) {',
    '    setTimeout(() => {}, budget);',
    '  }',
    '}',
    'module.exports = { scheduleQuux };',
  ].join('\n'));
  writeConfig(fixture, { files: ['d.js'] });
  writeBaseline(fixture, {});

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);
});

test('file at exactly its baselined ceiling passes; one extra unregistered site fails', () => {
  const fixture = makeFixture('ceiling', ['e.js']);
  fs.writeFileSync(path.join(fixture.root, 'e.js'), [
    'function one() { setTimeout(() => {}, 1); }',
    'module.exports = { one };',
  ].join('\n'));
  writeConfig(fixture, { files: ['e.js'] });
  writeBaseline(fixture, { counts: { 'e.js': 1 } });

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);

  fs.writeFileSync(path.join(fixture.root, 'e.js'), [
    'function one() { setTimeout(() => {}, 1); }',
    'function two() { setTimeout(() => {}, 2); }',
    'module.exports = { one, two };',
  ].join('\n'));
  const bad = run(fixture);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /e\.js: 2 unregistered\/unexempt timer sites exceeds baseline ceiling 1/);
});

test('--update-baseline only lowers: a grown file errors and leaves the baseline unchanged', () => {
  const fixture = makeFixture('grown', ['f.js']);
  fs.writeFileSync(path.join(fixture.root, 'f.js'), [
    'function one() { setTimeout(() => {}, 1); }',
    'function two() { setTimeout(() => {}, 2); }',
    'module.exports = { one, two };',
  ].join('\n'));
  writeConfig(fixture, { files: ['f.js'] });
  writeBaseline(fixture, { counts: { 'f.js': 1 } });

  const before = fs.readFileSync(fixture.baselinePath, 'utf8');
  const result = run(fixture, ['--update-baseline']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /current 2 exceeds baseline 1/);
  assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), before);
});

test('--update-baseline lowers a shrunk entry', () => {
  const fixture = makeFixture('shrink', ['g.js']);
  fs.writeFileSync(path.join(fixture.root, 'g.js'), [
    'function one() { setTimeout(() => {}, 1); }',
    'module.exports = { one };',
  ].join('\n'));
  writeConfig(fixture, { files: ['g.js'] });
  writeBaseline(fixture, { counts: { 'g.js': 3 } });

  const update = run(fixture, ['--update-baseline']);
  assert.equal(update.status, 0, update.stderr);
  assert.equal(readBaseline(fixture).counts['g.js'], 1);
});

test('--report prints inventory including the flagged site line numbers', () => {
  const fixture = makeFixture('report', ['h.js']);
  fs.writeFileSync(path.join(fixture.root, 'h.js'), [
    'function one() {',
    '  setTimeout(() => {}, 1);',
    '}',
    'module.exports = { one };',
  ].join('\n'));
  writeConfig(fixture, { files: ['h.js'] });
  writeBaseline(fixture, { counts: { 'h.js': 5 } });

  const result = run(fixture, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /h\.js: 1 \(baseline 5\)/);
  assert.match(result.stdout, /setTimeout@L2/);
});

test('setInterval is counted the same as setTimeout', () => {
  const fixture = makeFixture('interval', ['i.js']);
  fs.writeFileSync(path.join(fixture.root, 'i.js'), [
    'function one() { setInterval(() => {}, 1); }',
    'module.exports = { one };',
  ].join('\n'));
  writeConfig(fixture, { files: ['i.js'] });
  writeBaseline(fixture, {});

  const bad = run(fixture);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /i\.js: 1 unregistered\/unexempt timer sites/);
});

test('a setTimeout inside a comment or string is not counted', () => {
  const fixture = makeFixture('masked', ['j.js']);
  fs.writeFileSync(path.join(fixture.root, 'j.js'), [
    '// setTimeout(() => {}, 1); this is commented out',
    "const s = 'setTimeout(() => {}, 1); this is a string';",
    'module.exports = {};',
  ].join('\n'));
  writeConfig(fixture, { files: ['j.js'] });
  writeBaseline(fixture, {});

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);
});

// bin/read-pool-caller-lint.js (read-pool calls in lib/api/ without an explicit timeoutMs).
const RP_LINT = path.resolve(__dirname, '..', 'bin', 'read-pool-caller-lint.js');
function rpFixture(sources) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rp-caller-lint-'));
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true }); fs.mkdirSync(path.join(root, 'lib', 'api'), { recursive: true });
  for (const [name, text] of Object.entries(sources)) fs.writeFileSync(path.join(root, 'lib', 'api', name), text);
  const config = path.join(root, 'lint', 'c.json');
  fs.writeFileSync(config, JSON.stringify({ projectRoot: '..', baselinePath: 'b.json', dirs: ['lib/api'] }));
  return { root, config, baseline: path.join(root, 'lint', 'b.json') };
}
function rpRun(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [RP_LINT, ...args], { encoding: 'utf8', stdio: 'pipe' }), stderr: '' }; } catch (error) { return { status: error.status, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') }; }
}

test('read-pool-caller-lint fails on an offender, passes with it baselined, and ignores compliant calls', () => {
  const f = rpFixture({ 'a.js': [
    "const deps = {};",
    "deps.requestOnActiveReadPool('badOp', { a: 1 });",
    "deps.requestOnActiveReadPool('badObj', { a: 1 }, { requestClass: 'interactive' });",
    "deps.requestOnActiveReadPool('okOp', { a: 1 }, { timeoutMs: 5000, requestClass: 'interactive' });",
    "deps._runReadPoolOp('okVar', { a: 1 }, opts);",
    "// deps.requestOnActiveReadPool('inComment', {});",
  ].join('\n') });
  const bad = rpRun(['--config', f.config]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /lib\/api\/a\.js:2:badOp/); assert.match(bad.stderr, /lib\/api\/a\.js:3:badObj/);
  assert.doesNotMatch(bad.stderr, /okOp|okVar|inComment/); assert.match(bad.stderr, /timeoutMs/);
  assert.equal(rpRun(['--config', f.config, '--write-baseline']).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.baseline, 'utf8')).rows.map((r) => r.op), ['badOp', 'badObj']);
  assert.equal(rpRun(['--config', f.config]).status, 0);
  fs.appendFileSync(path.join(f.root, 'lib', 'api', 'a.js'), "\ndeps.requestOnActiveReadPool('newBad', {});\n");
  assert.equal(rpRun(['--config', f.config]).status, 1);
  assert.equal(rpRun(['--config', f.config, '--write-baseline']).status, 1, 'the baseline never grows');
});

test('read-pool-caller-lint passes on the real lib/api with the committed baseline', () => {
  const res = rpRun(['--config', path.resolve(__dirname, '..', 'lint', 'read-pool-caller-lint.config.json')]);
  assert.equal(res.status, 0, res.stderr);
});
