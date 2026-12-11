'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'bin', 'browser-open-lint.js');

function fixture(files = {}, configOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-browser-open-lint-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, 'lint'), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const configPath = path.join(project, 'lint', 'browser-open.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['src'],
    exclude: [],
    baselinePath: 'browser-open-baseline.json',
    ...configOverrides,
  }, null, 2));
  return { root, project, configPath };
}

function run(ctx, args = []) {
  return spawnSync(process.execPath, [script, '--config', ctx.configPath, ...args], {
    cwd: ctx.project,
    env: { ...process.env, BROWSER_OPEN_LINT_ROOT: ctx.project },
    encoding: 'utf8',
  });
}

function writeBaseline(ctx, files) {
  fs.writeFileSync(path.join(ctx.project, 'lint', 'browser-open-baseline.json'), JSON.stringify({
    version: 1,
    files,
  }, null, 2));
}

function readBaseline(ctx) {
  return JSON.parse(fs.readFileSync(
    path.join(ctx.project, 'lint', 'browser-open-baseline.json'),
    'utf8',
  ));
}

test('browser-open lint accepts a generated baseline', () => {
  const ctx = fixture({
    'src/a.js': "execFile('open', [url], cb);\n",
  });
  const write = run(ctx, ['--write-baseline']);
  assert.equal(write.status, 0, write.stderr);
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
});

// A fixture file with a violating call site (a brand-new file, not frozen in
// the baseline) fails, naming file:line.
test('browser-open lint fails on a new unfrozen browser-open call site, naming file:line', () => {
  const ctx = fixture({
    'src/new.js': "const { execFile } = require('child_process');\nexecFile('open', [url], cb);\n",
  });
  writeBaseline(ctx, {});
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/new\.js: new browser-open call site/);
  assert.match(result.stderr, /lines 2/);
});

test('browser-open lint fails when a frozen file grows one more call site beyond its ceiling', () => {
  const ctx = fixture({
    'src/a.js': [
      "execFile('open', [url1], cb);",
      "execFile('open', [url2], cb);",
    ].join('\n'),
  });
  writeBaseline(ctx, { 'src/a.js': 1 });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/a\.js: browser-open count 2 exceeds ceiling 1 \(delta \+1\)/);
});

test('browser-open lint recognizes execFileAsync/spawn/xdg-open/osascript "open location" shapes', () => {
  const ctx = fixture({
    'src/a.js': [
      "const execFileAsync = promisify(execFile);",
      "await execFileAsync('open', [url]);",
      "spawnSync('open', ['-a', appName]);",
      "execSync(\"xdg-open '\" + url + \"'\");",
      "execFileSync('osascript', ['-e', 'tell application \"Safari\" to open location \"https://example.com\"']);",
    ].join('\n'),
  });
  writeBaseline(ctx, {});
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /files with findings: 1/);
  assert.match(result.stdout, /src\/a\.js: 4/);
});

// An `open`/`xdg-open`/`osascript` mention inside a // or /* */ comment is
// never counted -- only real call sites are.
test('browser-open lint excludes call-shaped text inside comments', () => {
  const ctx = fixture({
    'src/a.js': [
      "// legacy code used to do execFile('open', [url]) here",
      "/* xdg-open was removed */",
      "function noop() { return 1; }",
    ].join('\n'),
  });
  writeBaseline(ctx, {});
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /files with findings: 0/);
});

test('browser-open lint allows removals and ratchets ceilings downward', () => {
  const ctx = fixture({
    'src/a.js': "execFile('open', [url], cb);\n",
  });
  writeBaseline(ctx, { 'src/a.js': 3 });
  const before = run(ctx);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /below ceiling: 1 < 3/);

  const ratchet = run(ctx, ['--ratchet']);
  assert.equal(ratchet.status, 0, ratchet.stderr);
  assert.deepEqual(readBaseline(ctx).files, { 'src/a.js': 1 });

  const after = run(ctx);
  assert.equal(after.status, 0, after.stderr);
});

test('browser-open lint --report prints file:count inventory and totals', () => {
  const ctx = fixture({
    'src/a.js': "execFile('open', [url], cb);\n",
    'src/b.js': "execFileSync('xdg-open', [url]);\n",
  });
  writeBaseline(ctx, {});
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /total browser-open call sites: 2/);
  assert.match(result.stdout, /files with findings: 2/);
  assert.match(result.stdout, /src\/a\.js: 1 \(lines 1\)/);
  assert.match(result.stdout, /src\/b\.js: 1 \(lines 1\)/);
});

test('browser-open lint excludes configured paths entirely', () => {
  const ctx = fixture({
    'src/excluded/a.js': "execFile('open', [url], cb);\n",
  }, {
    exclude: ['src/excluded'],
  });
  writeBaseline(ctx, {});
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /files with findings: 0/);
});
