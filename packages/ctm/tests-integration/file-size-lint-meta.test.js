'use strict';

// Meta-tests for tools/file-size-lint.js. Runs the linter as a real child
// process against fixture trees built fresh in a tmp dir per test, the same
// way the reviewer will exercise it from the CLI.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const LINT_BIN = path.resolve(__dirname, '..', '..', '..', 'tools', 'file-size-lint.js');

function makeFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-file-size-lint-${prefix}-`));
  const configDir = path.join(root, 'lint');
  fs.mkdirSync(configDir, { recursive: true });
  return { root, configDir, configPath: path.join(configDir, 'file-size.config.json'), baselinePath: path.join(configDir, 'file-size-baseline.json') };
}

function writeConfig(fixture, config) {
  fs.writeFileSync(fixture.configPath, JSON.stringify({
    baselinePath: 'file-size-baseline.json',
    ...config,
  }, null, 2));
}

function writeBaseline(fixture, baseline) {
  fs.writeFileSync(fixture.baselinePath, JSON.stringify({ version: 1, files: {}, functions: {}, ...baseline }, null, 2));
}

function linesOf(count) {
  return `${Array.from({ length: count }, (_, i) => `// line ${i}`).join('\n')}\n`;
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

test('file at exactly its baseline passes; one line over fails', () => {
  const fixture = makeFixture('file-baseline');
  fs.writeFileSync(path.join(fixture.root, 'a.js'), linesOf(10));
  writeConfig(fixture, { roots: ['.'], include: ['*.js'], exclude: ['lint'] });
  writeBaseline(fixture, { files: { 'a.js': 10 } });

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);

  fs.writeFileSync(path.join(fixture.root, 'a.js'), linesOf(11));
  const bad = run(fixture);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /a\.js: 11 lines exceeds baseline ceiling 10/);
});

test('new (un-baselined) file at 1499 lines passes; 1501 fails', () => {
  const fixture = makeFixture('new-file');
  writeConfig(fixture, { roots: ['.'], include: ['*.js'], exclude: ['lint'], maxFileLines: 1500 });
  writeBaseline(fixture, {});

  fs.writeFileSync(path.join(fixture.root, 'b.js'), linesOf(1499));
  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);

  fs.writeFileSync(path.join(fixture.root, 'b.js'), linesOf(1501));
  const bad = run(fixture);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /b\.js: 1501 lines exceeds maxFileLines 1500 \(not frozen\)/);
});

function frozenFunctionSource(bodyLines) {
  const body = bodyLines.map((line) => `  ${line}`).join('\n');
  return `function target(a, b) {\n${body}\n}\n`;
}

test('frozen function grown by one line fails; shrunk passes and --update-baseline lowers it', () => {
  const fixture = makeFixture('frozen-fn');
  writeConfig(fixture, {
    roots: ['.'],
    include: ['*.js'],
    exclude: ['lint'],
    frozenFunctions: [{ file: 'c.js', name: 'target', startPattern: '^function target\\(' }],
  });
  const baseSource = frozenFunctionSource(['const x = 1;', 'const y = 2;']);
  fs.writeFileSync(path.join(fixture.root, 'c.js'), baseSource);
  const baseLines = baseSource.split('\n').length - 1; // trailing newline
  writeBaseline(fixture, { functions: { 'c.js::target': baseLines } });

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);

  // Grow by one line.
  const grownSource = frozenFunctionSource(['const x = 1;', 'const y = 2;', 'const z = 3;']);
  fs.writeFileSync(path.join(fixture.root, 'c.js'), grownSource);
  const grown = run(fixture);
  assert.equal(grown.status, 1);
  assert.match(grown.stderr, /c\.js::target: \d+ lines exceeds frozen-function baseline \d+/);

  // Shrink below baseline: passes, and --update-baseline lowers the entry.
  const shrunkSource = frozenFunctionSource(['const x = 1;']);
  fs.writeFileSync(path.join(fixture.root, 'c.js'), shrunkSource);
  const shrunkOk = run(fixture);
  assert.equal(shrunkOk.status, 0, shrunkOk.stderr);

  const update = run(fixture, ['--update-baseline']);
  assert.equal(update.status, 0, update.stderr);
  const newBaseline = JSON.parse(fs.readFileSync(fixture.baselinePath, 'utf8'));
  const shrunkLines = shrunkSource.split('\n').length - 1;
  assert.equal(newBaseline.functions['c.js::target'], shrunkLines);
  assert.ok(shrunkLines < baseLines, 'sanity: shrunk baseline should be lower than original');
});

test('--update-baseline on a grown file errors and leaves the baseline unchanged', () => {
  const fixture = makeFixture('update-grown');
  writeConfig(fixture, { roots: ['.'], include: ['*.js'], exclude: ['lint'] });
  fs.writeFileSync(path.join(fixture.root, 'd.js'), linesOf(10));
  writeBaseline(fixture, { files: { 'd.js': 10 } });
  const before = fs.readFileSync(fixture.baselinePath, 'utf8');

  fs.writeFileSync(path.join(fixture.root, 'd.js'), linesOf(15));
  const result = run(fixture, ['--update-baseline']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /baseline update aborted/);
  assert.match(result.stderr, /d\.js: current 15 lines exceeds baseline 10/);

  const after = fs.readFileSync(fixture.baselinePath, 'utf8');
  assert.equal(after, before, 'baseline file must be byte-identical after an aborted update');
});

test('brace-depth walker is not fooled by a closing brace inside a string or template literal', () => {
  const fixture = makeFixture('mask');
  const source = [
    'function target(a) {',
    '  const s = "not a } real brace";',
    '  const t = `also not a } real brace ${a}`;',
    '  // a comment with a } in it',
    '  return s + t;',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(fixture.root, 'e.js'), source);
  writeConfig(fixture, {
    roots: ['.'],
    include: ['*.js'],
    exclude: ['lint'],
    frozenFunctions: [{ file: 'e.js', name: 'target', startPattern: '^function target\\(' }],
  });
  // The real function body is 6 lines (1..6). If the walker were fooled by
  // the `}` inside the string on line 2, it would measure only 2 lines.
  writeBaseline(fixture, { functions: { 'e.js::target': 6 } });

  const ok = run(fixture);
  assert.equal(ok.status, 0, ok.stderr);

  writeBaseline(fixture, { functions: { 'e.js::target': 5 } });
  const bad = run(fixture);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /e\.js::target: 6 lines exceeds frozen-function baseline 5/);
});
