'use strict';

// Per-directory silent-catch ceilings — tools/silent-catch-lint.js
// (shared with CTM) gained a `directoryCeilings` config field so a directory's
// TOTAL silent-catch count can't grow even when no single file's own per-file baseline entry
// moves. This test drives the shared script directly against a throwaway fixture project — it
// lives here rather than in packages/ctm/tests-integration/silent-catch-lint.test.js
// because a concurrent change is in flight in packages/ctm/.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', '..', '..', 'tools', 'silent-catch-lint.js');

function fixture(files = {}, configOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-silent-catch-dir-ceiling-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, 'lint'), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const configPath = path.join(project, 'lint', 'silent-catch.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['src'],
    exclude: [],
    baselinePath: 'silent-catch-baseline.json',
    recognizedSinks: ['errorSink.', 'sink.report', 'ClientErrors.', 'reportError('],
    ...configOverrides,
  }, null, 2));
  return { root, project, configPath };
}

function run(ctx, args = []) {
  return spawnSync(process.execPath, [script, '--config', ctx.configPath, ...args], {
    cwd: ctx.project,
    encoding: 'utf8',
  });
}

function writeBaseline(ctx, files) {
  fs.writeFileSync(path.join(ctx.project, 'lint', 'silent-catch-baseline.json'), JSON.stringify({
    version: 1,
    files,
  }, null, 2));
}

test('directoryCeilings: passes when a directory total is at its ceiling', () => {
  const ctx = fixture({
    'src/eval/a.js': 'try { first(); } catch {}\n',
    'src/eval/b.js': 'try { second(); } catch {}\n',
  }, { directoryCeilings: { 'src/eval': 2 } });
  try {
    const write = run(ctx, ['--write-baseline']);
    assert.equal(write.status, 0, write.stderr);
    const result = run(ctx);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /directory src\/eval: 2 \/ 2/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('directoryCeilings: fails when a directory total exceeds its ceiling even though every file is within its own per-file baseline (RED without the feature)', () => {
  const ctx = fixture({
    'src/eval/a.js': 'try { first(); } catch {}\n',
    'src/eval/b.js': 'try { second(); } catch {}\n',
  }, { directoryCeilings: { 'src/eval': 1 } });
  try {
    writeBaseline(ctx, {
      'src/eval/a.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
      'src/eval/b.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
    });
    const result = run(ctx);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /directory src\/eval: count 2 exceeds ceiling 1 \(delta \+1\)/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('directoryCeilings: longest-prefix-match — a nested directory is not double-counted into its parent', () => {
  const ctx = fixture({
    'src/lib/a.js': 'try { first(); } catch {}\n',
    'src/lib/kernel/b.js': 'try { second(); } catch {}\n',
  }, { directoryCeilings: { 'src/lib': 1, 'src/lib/kernel': 1 } });
  try {
    const write = run(ctx, ['--write-baseline']);
    assert.equal(write.status, 0, write.stderr);
    const result = run(ctx);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /directory src\/lib: 1 \/ 1/);
    assert.match(result.stdout, /directory src\/lib\/kernel: 1 \/ 1/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('directoryCeilings: supports a single-file prefix (e.g. telemetry.js)', () => {
  const ctx = fixture({
    'src/telemetry.js': 'try { first(); } catch {}\ntry { second(); } catch {}\ntry { third(); } catch {}\n',
  }, { directoryCeilings: { 'src/telemetry.js': 2 } });
  try {
    writeBaseline(ctx, {
      'src/telemetry.js': { 'empty-catch': 3, 'comment-catch': 0, 'noop-promise-catch': 0 },
    });
    const result = run(ctx);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /directory src\/telemetry\.js: count 3 exceeds ceiling 2 \(delta \+1\)/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('memda config: every configured directoryCeilings prefix is currently at (not over) its ceiling', () => {
  const configPath = path.join(__dirname, '..', 'lint', 'silent-catch.config.json');
  const result = spawnSync(process.execPath, [script, '--config', configPath], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
});
