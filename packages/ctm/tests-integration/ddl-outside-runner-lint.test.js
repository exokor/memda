'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', '..', '..', 'tools', 'ddl-outside-runner-lint.js');

function fixture(files = {}, configOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ddl-outside-runner-lint-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, 'lint'), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const configPath = path.join(project, 'lint', 'ddl-outside-runner.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    roots: ['src'],
    exclude: [],
    sanctioned: [],
    baselinePath: 'ddl-outside-runner-baseline.json',
    ...configOverrides,
  }, null, 2));
  return { root, project, configPath };
}

function run(ctx, args = []) {
  return spawnSync(process.execPath, [script, '--config', ctx.configPath, ...args], {
    cwd: ctx.project,
    env: { ...process.env, DDL_OUTSIDE_RUNNER_LINT_ROOT: ctx.project },
    encoding: 'utf8',
  });
}

function writeBaseline(ctx, files) {
  fs.writeFileSync(path.join(ctx.project, 'lint', 'ddl-outside-runner-baseline.json'), JSON.stringify({
    version: 1,
    files,
  }, null, 2));
}

function readBaseline(ctx) {
  return JSON.parse(fs.readFileSync(
    path.join(ctx.project, 'lint', 'ddl-outside-runner-baseline.json'),
    'utf8',
  ));
}

test('ddl-outside-runner lint accepts a generated baseline', () => {
  const ctx = fixture({
    'src/a.js': "db.exec(`CREATE TABLE IF NOT EXISTS foo (id INTEGER)`);\n",
  });
  const write = run(ctx, ['--write-baseline']);
  assert.equal(write.status, 0, write.stderr);
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
});

// (a) +1 CREATE TABLE beyond the frozen ceiling fails, naming the file/count/ceiling/delta.
test('ddl-outside-runner lint fails when a file grows one CREATE TABLE beyond ceiling', () => {
  const ctx = fixture({
    'src/a.js': [
      "db.exec(`CREATE TABLE IF NOT EXISTS foo (id INTEGER)`);",
      "db.exec(`CREATE TABLE IF NOT EXISTS bar (id INTEGER)`);",
    ].join('\n'),
  });
  writeBaseline(ctx, { 'src/a.js': 1 });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/a\.js: DDL count 2 exceeds ceiling 1 \(delta \+1\)/);
  assert.match(result.stderr, /lines 1, 2/);
});

// (b) a DDL keyword in a JS comment is never counted; the SAME keyword inside a
// plain (non-SQL) string literal IS counted -- that is the actual, documented
// behavior of "strip comments, then scan string/template bodies" (see the
// masking-methodology comment at the top of tools/ddl-outside-runner-lint.js).
test('ddl-outside-runner lint excludes comments but counts DDL keywords inside any string literal', () => {
  const ctx = fixture({
    'src/a.js': [
      '// the CREATE TABLE docs say this helper predates the runner',
      "const policy = 'no rm -rf, no CREATE TABLE without a migration review';",
    ].join('\n'),
  });
  writeBaseline(ctx, {});
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /files with findings: 1/);
  assert.match(result.stdout, /src\/a\.js: 1 \(lines 2\)/);
});

// (c) removal + re-freeze (--ratchet) passes and lowers the ceiling.
test('ddl-outside-runner lint allows removals and ratchets ceilings downward', () => {
  const ctx = fixture({
    'src/a.js': "db.exec(`CREATE TABLE IF NOT EXISTS foo (id INTEGER)`);\n",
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

// (d) --report prints a file:count inventory.
test('ddl-outside-runner lint --report prints file:count inventory and totals', () => {
  const ctx = fixture({
    'src/a.js': [
      "db.exec(`CREATE TABLE IF NOT EXISTS foo (id INTEGER)`);",
      "db.exec(`CREATE INDEX IF NOT EXISTS idx_foo ON foo(id)`);",
    ].join('\n'),
    'src/b.js': "db.exec(`DROP TABLE IF EXISTS bar`);\n",
  });
  writeBaseline(ctx, {});
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /total DDL statements outside runner: 3/);
  assert.match(result.stdout, /files with findings: 2/);
  assert.match(result.stdout, /src\/a\.js: 2 \(lines 1, 2\)/);
  assert.match(result.stdout, /src\/b\.js: 1 \(lines 1\)/);
  assert.match(result.stdout, /top files:/);
});

// (e) a new file (not sanctioned, not in the baseline) with DDL > 0 fails.
test('ddl-outside-runner lint fails a new out-of-band DDL file not in the baseline', () => {
  const ctx = fixture({
    'src/new.js': "db.exec(`CREATE TABLE IF NOT EXISTS ghost (id INTEGER)`);\n",
  });
  writeBaseline(ctx, {});
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/new\.js: new out-of-band DDL file \(count 1\)/);
});

test('ddl-outside-runner lint excludes sanctioned files entirely', () => {
  const ctx = fixture({
    'src/runner-owned.js': "db.exec(`CREATE TABLE IF NOT EXISTS owned (id INTEGER)`);\n",
  }, {
    sanctioned: ['src/runner-owned.js'],
  });
  writeBaseline(ctx, {});
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /files with findings: 0/);
});

// A table a registered migration
// DROPs is retired for good -- ensureTableSchema('<retired>') recreating it anywhere
// outside lib/migrations/ is a hard invariant failure, never satisfied by --write-baseline/
// --ratchet (unlike the DDL-count ratchet above). 'session_message_rows' is one of the
// nine real names in packages/shared/conversation-storage-v2-contract.js's CTM_RETIRED_HISTORY_TABLES.
test('ddl-outside-runner lint flags a fixture file recreating a retired table via ensureTableSchema', () => {
  const ctx = fixture({
    'src/a.js': "ensureTableSchema('session_message_rows', `CREATE TABLE IF NOT EXISTS session_message_rows (id INTEGER)`);\n",
  });
  writeBaseline(ctx, { 'src/a.js': 1 });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /retired-table resurrection/);
  assert.match(result.stderr, /src\/a\.js:1: ensureTableSchema\('session_message_rows'\) recreates a retired table outside lib\/migrations\//);
});

test('ddl-outside-runner lint never clears a retired-table violation via --write-baseline or --ratchet', () => {
  const ctx = fixture({
    'src/a.js': "ensureTableSchema('session_message_rows', `CREATE TABLE IF NOT EXISTS session_message_rows (id INTEGER)`);\n",
  });
  for (const mode of [['--write-baseline'], ['--ratchet'], ['--report']]) {
    const result = run(ctx, mode);
    assert.notEqual(result.status, 0, `mode ${mode.join(' ')} must still fail`);
    assert.match(result.stderr, /retired-table resurrection/);
  }
});

test('ddl-outside-runner lint allows a retired-table ensureTableSchema call inside lib/migrations/', () => {
  const ctx = fixture({
    'lib/migrations/v99-example.js': "ensureTableSchema('session_message_rows', `CREATE TABLE IF NOT EXISTS session_message_rows (id INTEGER)`);\n",
  }, { roots: ['src', 'lib/migrations'] });
  writeBaseline(ctx, { 'lib/migrations/v99-example.js': 1 });
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
});

test('ddl-outside-runner lint is case-insensitive and handles IF NOT EXISTS / UNIQUE variants', () => {
  const ctx = fixture({
    'src/a.js': [
      'db.exec(`create table if not exists foo (id integer)`);',
      'db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_foo ON foo(id)`);',
      'db.exec(`Create Virtual Table foo_fts using fts5(content)`);',
      'db.exec(`alter table foo add column bar text`);',
      'db.exec(`drop trigger if exists foo_trg`);',
    ].join('\n'),
  });
  writeBaseline(ctx, {});
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /src\/a\.js: 5/);
});
