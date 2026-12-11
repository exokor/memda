'use strict';

// Meta-tests for bin/session-access-lint.js. Runs the linter as a real child process against fixture
// trees built fresh in a tmp dir per test, mirroring
// tests/file-size-lint-meta.test.js's structure.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const LINT_BIN = path.resolve(__dirname, '..', 'bin', 'session-access-lint.js');

function makeFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-session-access-lint-${prefix}-`));
  const configDir = path.join(root, 'lint');
  fs.mkdirSync(configDir, { recursive: true });
  return {
    root,
    configDir,
    configPath: path.join(configDir, 'session-access.config.json'),
    baselinePath: path.join(configDir, 'session-access-baseline.json'),
  };
}

function writeConfig(fixture, config) {
  fs.writeFileSync(fixture.configPath, JSON.stringify({
    baselinePath: 'session-access-baseline.json',
    roots: ['.'],
    include: ['*.js'],
    exclude: ['lint'],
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

test('file at exactly its baselined raw-read count passes; one extra fails', () => {
  const fixture = makeFixture('at-baseline');
  fs.writeFileSync(path.join(fixture.root, 'a.js'), 'sessions.get(id);\nsessions.get(other);\n');
  writeConfig(fixture, {});
  writeBaseline(fixture, { counts: { 'a.js': 2 } });

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);

  fs.writeFileSync(path.join(fixture.root, 'a.js'), 'sessions.get(id);\nsessions.get(other);\nsessions.get(third);\n');
  const bad = run(fixture);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /a\.js: 3 raw session-map accesses exceeds baseline ceiling 2/);
});

test('new (un-baselined) file with a raw read fails at the default maxNewFileOccurrences of 0', () => {
  const fixture = makeFixture('new-file');
  writeConfig(fixture, {});
  writeBaseline(fixture, {});

  fs.writeFileSync(path.join(fixture.root, 'b.js'), 'sessions.get(id);\n');
  const bad = run(fixture);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /b\.js: 1 raw session-map accesses exceeds maxNewFileOccurrences 0/);

  fs.writeFileSync(path.join(fixture.root, 'b.js'), 'getSession(id);\n');
  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);
});

test('all four raw-read methods are counted; masked comments/strings are not', () => {
  const fixture = makeFixture('methods');
  fs.writeFileSync(path.join(fixture.root, 'c.js'), [
    'sessions.get(id);',
    'sessions.has(id);',
    'sessions.delete(id);',
    'sessions.set(id, value);',
    '// sessions.get(commented) does not count',
    'const s = "sessions.get(stringified) does not count";',
  ].join('\n'));
  writeConfig(fixture, {});
  writeBaseline(fixture, { counts: { 'c.js': 4 } });

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);
});

test('--update-baseline on a grown file errors and leaves the baseline unchanged', () => {
  const fixture = makeFixture('grown');
  fs.writeFileSync(path.join(fixture.root, 'd.js'), 'sessions.get(id);\nsessions.get(other);\n');
  writeConfig(fixture, {});
  writeBaseline(fixture, { counts: { 'd.js': 1 } });

  const before = fs.readFileSync(fixture.baselinePath, 'utf8');
  const result = run(fixture, ['--update-baseline']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /current 2 exceeds baseline 1/);
  assert.equal(fs.readFileSync(fixture.baselinePath, 'utf8'), before);
});

test('--update-baseline lowers a shrunk entry and bootstraps a missing baseline', () => {
  const fixture = makeFixture('shrink');
  fs.writeFileSync(path.join(fixture.root, 'e.js'), 'sessions.get(id);\n');
  writeConfig(fixture, {});
  writeBaseline(fixture, { counts: { 'e.js': 3 } });

  const update = run(fixture, ['--update-baseline']);
  assert.equal(update.status, 0, update.stderr);
  assert.equal(readBaseline(fixture).counts['e.js'], 1);

  // Re-running with no baseline file at all bootstraps one — this is the
  // repo convention's equivalent of a separate --init-baseline flag (see
  // tools/file-size-lint.js): --update-baseline creates the file if missing.
  fs.rmSync(fixture.baselinePath);
  const init = run(fixture, ['--update-baseline']);
  assert.equal(init.status, 0, init.stderr);
  // 1 access exceeds maxNewFileOccurrences default 0, so the bootstrap
  // baselines it at its current count (same "capture over-threshold new
  // files" bootstrap semantics as tools/file-size-lint.js).
  assert.equal(readBaseline(fixture).counts['e.js'], 1);
});

test('a file that drops to zero raw reads is removed from the baseline on --update-baseline', () => {
  const fixture = makeFixture('zeroed');
  fs.writeFileSync(path.join(fixture.root, 'f.js'), 'getSession(id);\n');
  writeConfig(fixture, {});
  writeBaseline(fixture, { counts: { 'f.js': 2 } });

  const update = run(fixture, ['--update-baseline']);
  assert.equal(update.status, 0, update.stderr);
  assert.equal(Object.prototype.hasOwnProperty.call(readBaseline(fixture).counts, 'f.js'), false);
});

test('--report prints inventory without mutating exit status semantics', () => {
  const fixture = makeFixture('report');
  fs.writeFileSync(path.join(fixture.root, 'g.js'), 'sessions.get(id);\n');
  writeConfig(fixture, {});
  writeBaseline(fixture, { counts: { 'g.js': 5 } });

  const result = run(fixture, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /g\.js: 1 \(baseline 5\)/);
});
