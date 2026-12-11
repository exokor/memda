'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', '..', '..', 'tools', 'silent-catch-lint.js');

function fixture(files = {}, configOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-silent-catch-lint-'));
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
    env: { ...process.env, CTM_SILENT_CATCH_LINT_ROOT: ctx.project },
    encoding: 'utf8',
  });
}

function writeBaseline(ctx, files) {
  fs.writeFileSync(path.join(ctx.project, 'lint', 'silent-catch-baseline.json'), JSON.stringify({
    version: 1,
    files,
  }, null, 2));
}

// The tool's own write format is `JSON.stringify(value, null, 2) + '\n'` (see writeJson in
// tools/silent-catch-lint.js), so a fixture baseline that must be compared byte-for-byte is written
// the same way. `extra` carries any additional top-level keys (in insertion order).
function writeRawBaseline(ctx, files, extra = {}) {
  const baselinePath = path.join(ctx.project, 'lint', 'silent-catch-baseline.json');
  fs.writeFileSync(baselinePath, `${JSON.stringify({ version: 1, files, ...extra }, null, 2)}\n`);
  return baselinePath;
}

test('silent-catch lint accepts a generated baseline', () => {
  const ctx = fixture({
    'src/a.js': 'try { work(); } catch {}\n',
  });
  const write = run(ctx, ['--write-baseline']);
  assert.equal(write.status, 0, write.stderr);
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
});

test('silent-catch lint fails when a file adds one empty catch', () => {
  const ctx = fixture({
    'src/a.js': 'try { first(); } catch {}\ntry { second(); } catch {}\n',
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/a\.js: empty-catch count 2 exceeds ceiling 1 \(delta \+1\)/);
  assert.match(result.stderr, /lines 1, 2/);
});

test('silent-catch lint allows removals and ratchets ceilings downward only', () => {
  const ctx = fixture({
    'src/a.js': 'try { first(); } catch {}\n',
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 2, 'comment-catch': 1, 'noop-promise-catch': 0 },
  });
  const before = run(ctx);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /below ceiling/);

  const ratchet = run(ctx, ['--ratchet']);
  assert.equal(ratchet.status, 0, ratchet.stderr);
  const baseline = JSON.parse(fs.readFileSync(
    path.join(ctx.project, 'lint', 'silent-catch-baseline.json'),
    'utf8',
  ));
  assert.deepEqual(baseline.files['src/a.js'], {
    'empty-catch': 1,
    'comment-catch': 0,
    'noop-promise-catch': 0,
  });
});

test('silent-catch lint safely relocates a source ceiling across extracted modules', () => {
  const ctx = fixture({
    'src/index.js': 'try { remaining(); } catch {}\n',
    'src/runtime/a.js': 'try { moved(); } catch {}\n',
  });
  writeBaseline(ctx, {
    'src/index.js': { 'empty-catch': 2, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx, ['--relocate-baseline', 'src/index.js=src/runtime']);
  assert.equal(result.status, 0, result.stderr);
  const baseline = JSON.parse(fs.readFileSync(
    path.join(ctx.project, 'lint', 'silent-catch-baseline.json'),
    'utf8',
  ));
  assert.equal(baseline.files['src/index.js']['empty-catch'], 1);
  assert.equal(baseline.files['src/runtime/a.js']['empty-catch'], 1);
  assert.equal(run(ctx).status, 0);
});

test('silent-catch baseline relocation refuses cohort growth and unrelated growth', () => {
  const grown = fixture({
    'src/index.js': 'try { remaining(); } catch {}\n',
    'src/runtime/a.js': 'try { moved(); } catch {}\ntry { extra(); } catch {}\n',
  });
  writeBaseline(grown, {
    'src/index.js': { 'empty-catch': 2, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const cohort = run(grown, ['--relocate-baseline', 'src/index.js=src/runtime']);
  assert.notEqual(cohort.status, 0);
  assert.match(cohort.stderr, /would grow empty-catch/);

  const unrelated = fixture({
    'src/index.js': 'try { remaining(); } catch {}\n',
    'src/runtime/a.js': 'try { moved(); } catch {}\n',
    'src/other.js': 'try { unrelated(); } catch {}\n',
  });
  writeBaseline(unrelated, {
    'src/index.js': { 'empty-catch': 2, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const outside = run(unrelated, ['--relocate-baseline', 'src/index.js=src/runtime']);
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /refuses unrelated growth/);
});

test('silent-catch relocation supports isolated prepare, code move, and finalize commits', () => {
  const ctx = fixture({
    'src/index.js': 'try { remaining(); } catch {}\n',
    'src/runtime/a.js': 'try { moved(); } catch {}\n',
  });
  writeBaseline(ctx, {
    'src/index.js': { 'empty-catch': 2, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const prepare = run(ctx, ['--prepare-relocation', 'src/index.js=src/runtime']);
  assert.equal(prepare.status, 0, prepare.stderr);
  let baseline = JSON.parse(fs.readFileSync(path.join(ctx.project, 'lint', 'silent-catch-baseline.json'), 'utf8'));
  assert.equal(baseline.files['src/index.js']['empty-catch'], 2, 'prepare keeps the source ceiling for the baseline-only commit');
  assert.equal(baseline.files['src/runtime/a.js']['empty-catch'], 1);
  assert.equal(baseline.relocations[0].ceilings['empty-catch'], 2);
  assert.equal(run(ctx).status, 0);

  fs.writeFileSync(path.join(ctx.project, 'src', 'index.js'),
    'try { remaining(); } catch {}\ntry { accidental(); } catch {}\n');
  const grown = run(ctx);
  assert.notEqual(grown.status, 0);
  assert.match(grown.stderr, /relocation src\/index\.js: empty-catch cohort count 3 exceeds ceiling 2/);

  fs.writeFileSync(path.join(ctx.project, 'src', 'index.js'), 'try { remaining(); } catch {}\n');
  const finalize = run(ctx, ['--finalize-relocation', 'src/index.js=src/runtime']);
  assert.equal(finalize.status, 0, finalize.stderr);
  baseline = JSON.parse(fs.readFileSync(path.join(ctx.project, 'lint', 'silent-catch-baseline.json'), 'utf8'));
  assert.equal(baseline.files['src/index.js']['empty-catch'], 1);
  assert.equal(baseline.files['src/runtime/a.js']['empty-catch'], 1);
  assert.equal(baseline.relocations, undefined);
});

test('silent-catch lint recognizes expected annotations and sink-only bodies', () => {
  const ctx = fixture({
    'src/a.js': [
      "try { close(); } catch { /* expected: peer already closed */ }",
      "try { write(); } catch (err) { errorSink.report('write', err); }",
      "try { render(); } catch (err) { ClientErrors.report('render', err) }",
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /expected annotations: 1/);
  assert.match(result.stdout, /peer already closed/);
  assert.match(result.stdout, /src\/a\.js empty-catch=0 comment-catch=0 noop-promise-catch=0 expected=1/);
  assert.match(result.stdout, /top files:/);
});

test('silent-catch lint rejects empty or generic comment catches', () => {
  const ctx = fixture({
    'src/a.js': [
      'try { one(); } catch { /* ignore */ }',
      'try { two(); } catch { /* expected: */ }',
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /comment-catch count 2 exceeds ceiling 0/);
});

test('silent-catch lint masks strings and comments containing catch syntax', () => {
  const ctx = fixture({
    'src/a.js': [
      "const example = 'try { x(); } catch {}';",
      "const continued = 'try { x(); } \\",
      "catch {}';",
      'const regex = /try { x(); } catch {}/;',
      'const template = `try { x(); } catch {}`;',
      '// try { x(); } catch {}',
      '/* promise.catch(() => {}) */',
      '<!-- try { x(); } catch {} -->',
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
});

test('silent-catch lint masks escaped CRLF string continuations', () => {
  const escapedCrLf = 'const continued = "x' + '\\' + '\r\n'
    + 'try { hidden(); } catch {}";\n';
  const ctx = fixture({
    'src/a.js': escapedCrLf,
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
});

test('silent-catch lint treats division after postfix increment and decrement as code', () => {
  const ctx = fixture({
    'src/a.js': [
      'try { value++ / divisor; } catch {}',
      'try { value-- / divisor; } catch {}',
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /empty-catch count 2 exceeds ceiling 0/);
  assert.match(result.stderr, /lines 1, 2/);
});

test('silent-catch lint preserves regex braces and scans template expressions', () => {
  const ctx = fixture({
    'src/a.js': [
      'try { const closeBrace = /}/; work(); } catch {}',
      'const value = `${try { work(); } catch {}}`;',
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /empty-catch count 2 exceeds ceiling 0/);
  assert.match(result.stderr, /lines 1, 2/);
});

test('silent-catch lint detects no-op promise catch variants', () => {
  const ctx = fixture({
    'src/a.js': [
      'a.catch(() => {});',
      'b.catch(function () {});',
      'c.catch(_ => false);',
      'd.catch(() => null);',
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /noop-promise-catch count 4 exceeds ceiling 0/);
});

test('silent-catch lint gives files absent from the baseline a zero ceiling', () => {
  const ctx = fixture({
    'src/new.js': 'try { work(); } catch {}\n',
  });
  writeBaseline(ctx, {});
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/new\.js: empty-catch count 1 exceeds ceiling 0/);
});

test('silent-catch lint parses destructured and nested language catch clauses', () => {
  const ctx = fixture({
    'src/a.js': [
      'try { first(); } catch ({ code }) {}',
      'try { outer(); } catch (err) { try { inner(); } catch {} }',
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /empty-catch count 2 exceeds ceiling 0/);
  assert.match(result.stderr, /lines 1, 2/);
});

test('silent-catch lint does not treat methods named catch as language clauses', () => {
  const ctx = fixture({
    'src/a.js': [
      'class Handler { prior() {} catch(error) {} }',
      'const handler = { prior() {}, catch(error) {} };',
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
});

test('silent-catch lint counts a function promise tail only as noop-promise-catch', () => {
  const ctx = fixture({
    'src/a.js': 'promise.catch(function () {});\n',
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /noop-promise-catch count 1 exceeds ceiling 0/);
  assert.doesNotMatch(result.stderr, /empty-catch count/);
});

test('silent-catch lint accepts annotations followed by comments and annotated promise tails', () => {
  const ctx = fixture({
    'src/a.js': [
      'try { close(); } catch { /* expected: peer closed */ /* keep cleanup moving */ }',
      'promise.catch(() => { /* expected: shutdown race */ });',
    ].join('\n'),
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /expected annotations: 2/);
  assert.match(result.stdout, /peer closed/);
  assert.match(result.stdout, /shutdown race/);
});

test('silent-catch lint inventories config-defined sink-only catches', () => {
  const ctx = fixture({
    'src/a.js': "try { write(); } catch (err) { CustomErrors.capture('write', err); }\n",
  }, {
    recognizedSinks: ['CustomErrors.capture'],
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /recognized sink catches: 1/);
});

test('silent-catch lint does not report deleted baseline files as below ceiling', () => {
  const ctx = fixture({
    'src/live.js': 'const live = true;\n',
  });
  writeBaseline(ctx, {
    'src/deleted.js': { 'empty-catch': 3, 'comment-catch': 2, 'noop-promise-catch': 1 },
    'src/live.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /deleted\.js/);
});

test('silent-catch lint rejects conflicting mutating CLI modes', () => {
  const ctx = fixture({
    'src/a.js': 'try { work(); } catch {}\n',
  });
  writeBaseline(ctx, {
    'src/a.js': { 'empty-catch': 0, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const baselinePath = path.join(ctx.project, 'lint', 'silent-catch-baseline.json');
  const before = fs.readFileSync(baselinePath, 'utf8');
  const result = run(ctx, ['--ratchet', '--write-baseline']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /only one mode/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before);
});

test('silent-catch lint globstar roots include direct and nested children', () => {
  const ctx = fixture({
    'src/direct.js': 'try { direct(); } catch {}\n',
    'src/nested/deep.js': 'try { deep(); } catch {}\n',
  }, {
    roots: ['src/**/*.js'],
  });
  writeBaseline(ctx, {});
  const result = run(ctx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/direct\.js: empty-catch count 1/);
  assert.match(result.stderr, /src\/nested\/deep\.js: empty-catch count 1/);
});

test('silent-catch lint rejects roots outside the project and deduplicates aliases', (t) => {
  const ctx = fixture({
    'src/a.js': 'try { work(); } catch {}\n',
  }, {
    roots: ['src', 'alias'],
  });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-silent-catch-outside-'));
  fs.writeFileSync(path.join(outside, 'outside.js'), 'try { escape(); } catch {}\n');
  try {
    try {
      fs.symlinkSync(path.join(ctx.project, 'src'), path.join(ctx.project, 'alias'));
      fs.symlinkSync(outside, path.join(ctx.project, 'outside'));
    } catch (error) {
      t.skip(`symlinks unavailable: ${error.message}`);
      return;
    }

    const write = run(ctx, ['--write-baseline']);
    assert.equal(write.status, 0, write.stderr);
    const baseline = JSON.parse(fs.readFileSync(
      path.join(ctx.project, 'lint', 'silent-catch-baseline.json'),
      'utf8',
    ));
    assert.deepEqual(Object.keys(baseline.files), ['src/a.js']);

    fs.writeFileSync(ctx.configPath, JSON.stringify({
      roots: ['outside'],
      exclude: [],
      baselinePath: 'silent-catch-baseline.json',
      recognizedSinks: [],
    }, null, 2));
    const escaped = run(ctx, ['--report']);
    assert.notEqual(escaped.status, 0);
    assert.match(escaped.stderr, /escapes project root/);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('silent-catch lint refuses mutating baselines outside the project', () => {
  const ctx = fixture({
    'src/a.js': 'try { work(); } catch {}\n',
  }, {
    baselinePath: '../../outside-baseline.json',
  });
  const outsideBaseline = path.join(ctx.root, 'outside-baseline.json');

  const result = run(ctx, ['--write-baseline']);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /baseline escapes project root/);
  assert.equal(fs.existsSync(outsideBaseline), false);
});

test('silent-catch lint refuses mutating baselines through symlinks', (t) => {
  const ctx = fixture({
    'src/a.js': 'const live = true;\n',
  }, {
    baselinePath: 'outside/silent-catch-baseline.json',
  });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-silent-catch-baseline-outside-'));
  const outsideBaseline = path.join(outside, 'silent-catch-baseline.json');
  fs.writeFileSync(outsideBaseline, JSON.stringify({ version: 1, files: {} }, null, 2));
  try {
    try {
      fs.symlinkSync(outside, path.join(ctx.project, 'lint', 'outside'));
    } catch (error) {
      t.skip(`symlinks unavailable: ${error.message}`);
      return;
    }
    const before = fs.readFileSync(outsideBaseline, 'utf8');

    for (const mode of ['--write-baseline', '--ratchet']) {
      const result = run(ctx, [mode]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /baseline escapes project root/);
      assert.equal(fs.readFileSync(outsideBaseline, 'utf8'), before);
    }
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// T2-09 (row): lib/api/{worktrees,diagnostics,setup}.js carry zero unannotated silent catches
// under the lint's own classification, using the real config's recognizedSinks.
test('T2-09 lib/api/{worktrees,diagnostics,setup}.js have no unannotated silent catches', () => {
  const lint = require('../../../tools/silent-catch-lint.js');
  const config = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'lint', 'silent-catch.config.json'),
    'utf8',
  ));
  const recognizedSinks = Array.isArray(config.recognizedSinks) ? config.recognizedSinks : [];
  const files = [
    'lib/api/worktrees.js',
    'lib/api/diagnostics.js',
    'lib/api/setup.js',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const { matches } = lint.scanSource(src, { recognizedSinks });
    assert.equal(matches['empty-catch'].length, 0,
      `${rel}: empty-catch at lines ${matches['empty-catch'].join(', ')}`);
    assert.equal(matches['comment-catch'].length, 0,
      `${rel}: comment-catch at lines ${matches['comment-catch'].join(', ')}`);
    assert.equal(matches['noop-promise-catch'].length, 0,
      `${rel}: noop-promise-catch at lines ${matches['noop-promise-catch'].join(', ')}`);
  }
});

test('silent-catch lint refuses a dangling baseline symlink targeting outside the project', (t) => {
  const ctx = fixture({
    'src/a.js': 'const live = true;\n',
  });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-silent-catch-dangling-outside-'));
  const baselinePath = path.join(ctx.project, 'lint', 'silent-catch-baseline.json');
  try {
    try {
      fs.symlinkSync(path.join(outside, 'not-created.json'), baselinePath);
    } catch (error) {
      t.skip(`symlinks unavailable: ${error.message}`);
      return;
    }

    const result = run(ctx, ['--write-baseline']);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /baseline escapes project root/);
    assert.equal(fs.existsSync(path.join(outside, 'not-created.json')), false);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// T2-21 (row): lib/session-file-resolver.js carries zero unannotated silent catches
// under the lint's own classification, using the real config's recognizedSinks.
test('T2-21 lib/session-file-resolver.js has no unannotated silent catches', () => {
  const lint = require('../../../tools/silent-catch-lint.js');
  const config = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'lint', 'silent-catch.config.json'),
    'utf8',
  ));
  const recognizedSinks = Array.isArray(config.recognizedSinks) ? config.recognizedSinks : [];
  const rel = 'lib/session-file-resolver.js';
  const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const { matches } = lint.scanSource(src, { recognizedSinks });
  assert.equal(matches['empty-catch'].length, 0,
    `${rel}: empty-catch at lines ${matches['empty-catch'].join(', ')}`);
  assert.equal(matches['comment-catch'].length, 0,
    `${rel}: comment-catch at lines ${matches['comment-catch'].join(', ')}`);
  assert.equal(matches['noop-promise-catch'].length, 0,
    `${rel}: noop-promise-catch at lines ${matches['noop-promise-catch'].join(', ')}`);
});

// --- scoped per-file ratchet (--ratchet <path>...) ---------------------------------------
// The whole-repo form rebuilds every row from the live scan, which silently drops top-level keys
// (a `relocations` array, a `note`) and rewrites ~3200 unchanged rows into the same diff. The
// scoped form exists to lower ONE named file's rows and leave every other byte identical, which
// test A proves with a line-level text comparison.

test('silent-catch lint scoped ratchet lowers only the named row and touches no other byte', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\ntry { two(); } catch {}\n',
    'src/b.js': 'try { three(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 3, 'comment-catch': 0, 'noop-promise-catch': 0 },
    'src/b.js': { 'empty-catch': 5, 'comment-catch': 0, 'noop-promise-catch': 0 },
  }, { note: 'fixture', relocations: [] });
  const before = fs.readFileSync(baselinePath, 'utf8');

  const result = run(ctx, ['--ratchet', 'src/a.js']);
  assert.equal(result.status, 0, result.stderr);

  const after = fs.readFileSync(baselinePath, 'utf8');
  const baseline = JSON.parse(after);
  assert.equal(baseline.files['src/a.js']['empty-catch'], 2, 'named row lowered to the live count');
  assert.equal(baseline.files['src/b.js']['empty-catch'], 5, 'unnamed row untouched');
  assert.deepEqual(baseline.relocations, [], 'top-level relocations array preserved');
  assert.equal(baseline.note, 'fixture', 'extra top-level key preserved');

  // The strong assertion: exactly one line of TEXT changed.
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  assert.equal(afterLines.length, beforeLines.length, 'line count unchanged');
  const changed = beforeLines
    .map((line, index) => (line === afterLines[index] ? null : index))
    .filter(index => index !== null);
  assert.equal(changed.length, 1, `exactly one line changed, got ${JSON.stringify(changed)}`);
  assert.match(afterLines[changed[0]], /"empty-catch": 2/);
});

test('silent-catch lint scoped ratchet refuses growth and writes nothing', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\ntry { two(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');

  const result = run(ctx, ['--ratchet', 'src/a.js']);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /src\/a\.js/);
  assert.match(result.stderr, /exceeds ceiling 1/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before, 'refused run leaves the baseline unchanged');
});

test('silent-catch lint scoped ratchet refuses paths outside the configured roots', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');

  for (const bad of ['../outside.js', 'nonexistent.js', '/etc/passwd', 'src/../outside.js', 'docs/x.js']) {
    const result = run(ctx, ['--ratchet', bad]);
    assert.notEqual(result.status, 0, `--ratchet ${bad} should be refused`);
    assert.match(result.stderr, /refuses/, `--ratchet ${bad} should print a refusal`);
    assert.equal(fs.readFileSync(baselinePath, 'utf8'), before, `--ratchet ${bad} wrote nothing`);
  }
});

test('silent-catch lint scoped ratchet tolerates ./ prefixes, trailing slashes and backslashes', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\ntry { two(); } catch {}\n',
  });
  const baselinePath = path.join(ctx.project, 'lint', 'silent-catch-baseline.json');
  for (const spelling of ['./src/a.js', 'src/a.js/', 'src\\a.js', './src\\a.js']) {
    writeRawBaseline(ctx, {
      'src/a.js': { 'empty-catch': 3, 'comment-catch': 0, 'noop-promise-catch': 0 },
    });
    const result = run(ctx, ['--ratchet', spelling]);
    assert.equal(result.status, 0, `${spelling}: ${result.stderr}`);
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    assert.equal(baseline.files['src/a.js']['empty-catch'], 2, `spelling ${spelling}`);
  }
});

// G/H: the real baseline carries rows for only a SUBSET of scanned files (its whole-repo rebuild
// grows 1090 -> 3215 rows), so a named file with no row must NOT gain a brand-new all-zero row.
test('silent-catch lint scoped ratchet leaves a rowless zero-finding file byte-identical', () => {
  const ctx = fixture({
    'src/a.js': 'const a = 1;\n',
    'src/b.js': 'try { three(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/b.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');

  const result = run(ctx, ['--ratchet', 'src/a.js']);

  assert.equal(result.status, 0, result.stderr);
  const after = fs.readFileSync(baselinePath, 'utf8');
  assert.equal(after, before, 'no new all-zero row for a rowless file');
  assert.doesNotMatch(after, /src\/a\.js/);
  assert.match(result.stdout, /ratcheted 0 row\(s\) downward/);
});

test('silent-catch lint scoped ratchet is a no-op for a row already at the live count', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\ntry { two(); } catch {}\n',
    'src/b.js': 'try { three(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 2, 'comment-catch': 0, 'noop-promise-catch': 0 },
    'src/b.js': { 'empty-catch': 5, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');

  const result = run(ctx, ['--ratchet', 'src/a.js']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before, 'a stale row elsewhere must not be touched');
  assert.match(result.stdout, /ratcheted 0 row\(s\) downward/);
});

// I–M: the argv contract. `--ratchet` is variadic (every consecutive non-dash token is a path); the
// rest of argv is consumed by an explicit arity table and anything left over is REFUSED, so a typo
// cannot escape as a silently-ignored positional.
test('silent-catch lint scoped ratchet accepts several paths after one flag', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\ntry { two(); } catch {}\n',
    'src/b.js': 'try { three(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 3, 'comment-catch': 0, 'noop-promise-catch': 0 },
    'src/b.js': { 'empty-catch': 5, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });

  const result = run(ctx, ['--ratchet', 'src/a.js', 'src/b.js']);

  assert.equal(result.status, 0, result.stderr);
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.files['src/a.js']['empty-catch'], 2);
  assert.equal(baseline.files['src/b.js']['empty-catch'], 1);
});

test('silent-catch lint scoped ratchet refuses a bad path listed after a good one', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\ntry { two(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 3, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');

  const result = run(ctx, ['--ratchet', 'src/a.js', 'no/such/file.js']);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refuses/);
  assert.match(result.stderr, /no\/such\/file\.js/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before, 'the good path must not be half-applied');
});

test('silent-catch lint refuses a stray positional argument with no flag', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');

  const result = run(ctx, ['stray.js']);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unexpected positional argument: stray\.js/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before);
});

test('silent-catch lint refuses an unknown option', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');

  const result = run(ctx, ['--bogus']);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown option: --bogus/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before);
});

test('silent-catch lint refuses a value flag with no value', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');

  const result = run(ctx, ['--prepare-relocation']);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--prepare-relocation requires a value/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before);
});

test('silent-catch lint bare ratchet still lowers every stale row', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\ntry { two(); } catch {}\n',
    'src/b.js': 'try { three(); } catch {}\n',
  });
  writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 3, 'comment-catch': 0, 'noop-promise-catch': 0 },
    'src/b.js': { 'empty-catch': 5, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });

  const result = run(ctx, ['--ratchet']);
  assert.equal(result.status, 0, result.stderr);
  const baseline = JSON.parse(fs.readFileSync(
    path.join(ctx.project, 'lint', 'silent-catch-baseline.json'),
    'utf8',
  ));
  assert.equal(baseline.files['src/a.js']['empty-catch'], 2);
  assert.equal(baseline.files['src/b.js']['empty-catch'], 1);
});

test('silent-catch lint scoped ratchet is repeatable and rejects a mixed bare form', () => {
  const ctx = fixture({
    'src/a.js': 'try { one(); } catch {}\ntry { two(); } catch {}\n',
    'src/b.js': 'try { three(); } catch {}\n',
  });
  const baselinePath = writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 3, 'comment-catch': 0, 'noop-promise-catch': 0 },
    'src/b.js': { 'empty-catch': 5, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });

  const both = run(ctx, ['--ratchet', 'src/a.js', '--ratchet', 'src/b.js']);
  assert.equal(both.status, 0, both.stderr);
  let baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.files['src/a.js']['empty-catch'], 2);
  assert.equal(baseline.files['src/b.js']['empty-catch'], 1);

  // A bare `--ratchet` mixed with a valued one is ambiguous and must be refused with nothing written.
  writeRawBaseline(ctx, {
    'src/a.js': { 'empty-catch': 3, 'comment-catch': 0, 'noop-promise-catch': 0 },
    'src/b.js': { 'empty-catch': 5, 'comment-catch': 0, 'noop-promise-catch': 0 },
  });
  const before = fs.readFileSync(baselinePath, 'utf8');
  const mixed = run(ctx, ['--ratchet', 'src/a.js', '--ratchet']);
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /ratchet/i);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before, 'ambiguous run wrote nothing');
});

// T2-48 (row): lib/session-history.js carries zero unannotated silent catches
// under the lint's own classification, using the real config's recognizedSinks.
test('T2-48 lib/session-history.js has no unannotated silent catches', () => {
  const lint = require('../../../tools/silent-catch-lint.js');
  const config = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'lint', 'silent-catch.config.json'),
    'utf8',
  ));
  const recognizedSinks = Array.isArray(config.recognizedSinks) ? config.recognizedSinks : [];
  const rel = 'lib/session-history.js';
  const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const { matches } = lint.scanSource(src, { recognizedSinks });
  assert.equal(matches['empty-catch'].length, 0,
    `${rel}: empty-catch at lines ${matches['empty-catch'].join(', ')}`);
  assert.equal(matches['comment-catch'].length, 0,
    `${rel}: comment-catch at lines ${matches['comment-catch'].join(', ')}`);
  assert.equal(matches['noop-promise-catch'].length, 0,
    `${rel}: noop-promise-catch at lines ${matches['noop-promise-catch'].join(', ')}`);
});
