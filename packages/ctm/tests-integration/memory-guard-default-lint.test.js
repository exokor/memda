'use strict';

// No new default-off memory guard.
// Lint under test: bin/memory-guard-default-lint.js, config lint/memory-guard-default.config.json.
//
// These cases exist to prove the lint BITES, not merely that it runs. Each one writes a
// synthetic source file containing exactly one violation and asserts the lint rejects it, so a
// future refactor that quietly turns the lint into a no-op fails here rather than passing
// silently forever. The real repo files are also linted (last case) so a green run means the
// live configuration is honest, not just that the machinery works on fixtures.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { run, stripComments, extractNumericDefault } = require('../bin/memory-guard-default-lint');

// Builds a throwaway tree shaped like the repo (a `lint/` dir beside a `lib/` dir) so the
// lint's own path resolution is exercised rather than stubbed.
function scratch(files, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-guard-lint-'));
  for (const [relative, contents] of Object.entries(files)) {
    const abs = path.join(root, relative);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, contents);
  }
  const configPath = path.join(root, 'lint', 'memory-guard-default.config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config));
  return { root, configPath, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const GOOD_SOURCE = [
  "const RIGHTSIZE = process.env.CTM_MIRROR_RIGHTSIZE !== '0';",
  'const ROWS = Number(process.env.CTM_MIRROR_BACKGROUND_ROWS) || 300;',
].join('\n');

const BASE_CONFIG = {
  roots: ['lib/sample.js'],
  exclude: ['node_modules', 'tests', 'public', 'docs'],
  prefixes: ['CTM_MIRROR_'],
  guards: {
    CTM_MIRROR_RIGHTSIZE: { file: 'lib/sample.js', form: 'default-on' },
    CTM_MIRROR_BACKGROUND_ROWS: { file: 'lib/sample.js', form: 'numeric', default: '300' },
  },
};

test('passes on a correctly declared, default-ON guard set', () => {
  const s = scratch({ 'lib/sample.js': GOOD_SOURCE }, BASE_CONFIG);
  try {
    assert.equal(run(s.configPath).ok, true);
  } finally { s.cleanup(); }
});

test('accepts the canonical boolFlag parser only with an explicit true default', () => {
  const canonical = GOOD_SOURCE.replace(
    "process.env.CTM_MIRROR_RIGHTSIZE !== '0'",
    "boolFlag('CTM_MIRROR_RIGHTSIZE', true)",
  );
  const s = scratch({ 'lib/sample.js': canonical }, BASE_CONFIG);
  try {
    assert.equal(run(s.configPath).ok, true);
  } finally { s.cleanup(); }
});

test('rejects a canonical boolFlag read whose explicit default is false', () => {
  const defaultOff = GOOD_SOURCE.replace(
    "process.env.CTM_MIRROR_RIGHTSIZE !== '0'",
    "boolFlag('CTM_MIRROR_RIGHTSIZE', false)",
  );
  const s = scratch({ 'lib/sample.js': defaultOff }, BASE_CONFIG);
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false);
    assert.match(result.output, /boolFlag\('CTM_MIRROR_RIGHTSIZE', true\)/);
    assert.match(result.output, /opt-in\/default-off/);
  } finally { s.cleanup(); }
});

test("the lint fails when a default-ON guard is rewritten as === '1'", () => {
  const s = scratch(
    { 'lib/sample.js': GOOD_SOURCE.replace("!== '0'", "=== '1'") },
    BASE_CONFIG,
  );
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false);
    assert.match(result.output, /CTM_MIRROR_RIGHTSIZE must be read as/);
    assert.match(result.output, /opt-IN — the fix ships inert/);
  } finally { s.cleanup(); }
});

test('the lint fails on an undeclared guard matching a covered prefix', () => {
  const s = scratch(
    { 'lib/sample.js': `${GOOD_SOURCE}\nconst NEW = process.env.CTM_MIRROR_BRAND_NEW === '1';` },
    BASE_CONFIG,
  );
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false);
    assert.match(result.output, /CTM_MIRROR_BRAND_NEW is an undeclared memory guard/);
  } finally { s.cleanup(); }
});

test('the lint fails when a numeric default moves without its declaration', () => {
  const s = scratch({ 'lib/sample.js': GOOD_SOURCE.replace('|| 300', '|| 0') }, BASE_CONFIG);
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false);
    assert.match(result.output, /CTM_MIRROR_BACKGROUND_ROWS defaults to `0`/);
  } finally { s.cleanup(); }
});

test('fails on a stale declaration, so a removed guard cannot leave the config lying', () => {
  const s = scratch(
    { 'lib/sample.js': "const RIGHTSIZE = process.env.CTM_MIRROR_RIGHTSIZE !== '0';" },
    BASE_CONFIG,
  );
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false);
    assert.match(result.output, /CTM_MIRROR_BACKGROUND_ROWS is declared .* but no longer appears/);
  } finally { s.cleanup(); }
});

test('fails when a scanned file disappears, rather than passing on an empty scan', () => {
  const s = scratch({}, { ...BASE_CONFIG, guards: {} });
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false);
    assert.match(result.output, /cannot be read/);
  } finally { s.cleanup(); }
});

test('a guard NAME mentioned only in a comment is not mistaken for a read of it', () => {
  // lib/terminal-snapshot-options.js does exactly this with CTM_SCROLLBACK_ARCHIVE.
  const source = '// see CTM_MIRROR_GHOST for context\n/* and CTM_MIRROR_GHOST again */\n';
  assert.equal(stripComments(source).includes('CTM_MIRROR_GHOST'), false);
  // ...but a string literal is code, not prose, and must still be seen.
  assert.equal(stripComments("envInt(env, 'CTM_MIRROR_REAL', 5)").includes('CTM_MIRROR_REAL'), true);
});

test('numeric defaults are read from both shapes this repo uses, including expressions', () => {
  assert.equal(extractNumericDefault('Number(process.env.CTM_X) || 30 * 60_000', 'CTM_X'), '30 * 60_000');
  assert.equal(extractNumericDefault("envInt(env, 'CTM_X', 30 * 60_000)", 'CTM_X'), '30 * 60_000');
  assert.equal(extractNumericDefault("envInt(env, 'CTM_X', defaultFor(a, b), 1)", 'CTM_X'), 'defaultFor(a, b)');
  assert.equal(extractNumericDefault('nothing here', 'CTM_X'), null);
});

test('the live repo configuration passes its own lint', () => {
  const result = run(path.join(__dirname, '..', 'lint', 'memory-guard-default.config.json'));
  assert.equal(result.ok, true, result.output);
  // Guard the guard: a config that declared nothing would also "pass".
  assert.match(result.output, /passed \([1-9]\d* memory guard\(s\) checked/);
});

// -------------------------------------------------------------------------------------
// scan-scope and lexer regressions: the lint was disarmed two ways. These cases
// prove the re-armed lint actually bites on both, rather than merely running.

test('a declared default-on guard rewritten as === \'1\' in a ROOT-scanned file, ' +
  'not in config.files, is caught by a directory walk', () => {
  const s = scratch(
    { 'lib/scrollback-archive-store.js': "const ARCHIVE_ENABLED = process.env.CTM_SCROLLBACK_ARCHIVE === '1';" },
    {
      roots: ['lib'],
      exclude: ['node_modules', 'tests', 'public', 'docs'],
      prefixes: ['CTM_SCROLLBACK_ARCHIVE'],
      guards: {
        CTM_SCROLLBACK_ARCHIVE: { file: 'lib/scrollback-archive-store.js', form: 'default-on' },
      },
    },
  );
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false);
    assert.match(result.output, /lib\/scrollback-archive-store\.js.*CTM_SCROLLBACK_ARCHIVE must be read as/s);
  } finally { s.cleanup(); }
});

test('the demonstrated bypass on the OLD files-list config: the same rewrite ' +
  'passes silently when the guard has no entry and the file is not in config.files', () => {
  const s = scratch(
    { 'lib/scrollback-archive-store.js': "const ARCHIVE_ENABLED = process.env.CTM_SCROLLBACK_ARCHIVE === '1';" },
    {
      files: ['lib/unrelated.js'],
      prefixes: ['CTM_SCROLLBACK_ARCHIVE'],
      guards: {},
    },
  );
  fs.writeFileSync(path.join(s.root, 'lib', 'unrelated.js'), '// nothing here\n');
  try {
    const result = run(s.configPath);
    // Demonstrates the bypass: files-list scan never looks at the file with the flipped
    // guard, and the prefix has no guards entry, so nothing fires. This assertion documents
    // the OLD lint's disarmed behavior; it is not a claim that this is desirable.
    assert.equal(result.ok, true);
  } finally { s.cleanup(); }
});

test('the live repo config walk covers the previously-unscanned files and ' +
  'guards', () => {
  const result = run(path.join(__dirname, '..', 'lint', 'memory-guard-default.config.json'));
  assert.equal(result.ok, true, result.output);
  assert.ok(Array.isArray(result.files), 'run() must expose the scanned file list');
  assert.ok(result.files.includes('lib/scrollback-archive-store.js'));
  assert.ok(result.files.includes('server.js'));
  assert.ok(Array.isArray(result.guards), 'run() must expose the checked guard list');
  assert.ok(result.guards.includes('CTM_SCROLLBACK_ARCHIVE'));
  assert.ok(result.guards.includes('CTM_EXITED_SNAPSHOT_MAX_BYTES'));
  assert.ok(result.guards.includes('CTM_PTY_QUEUE_MAX_CHARS'));
});

test('a regex literal containing a quote above a guard-naming comment does not ' +
  'produce a false "undeclared memory guard"', () => {
  const source = [
    "const re = /['\"]/;",
    '// comment mentioning CTM_SCROLLBACK_ARCHIVE',
    "const x = process.env.CTM_MIRROR_RIGHTSIZE !== '0';",
  ].join('\n');
  const s = scratch(
    { 'lib/sample.js': source },
    {
      roots: ['lib'],
      exclude: ['node_modules', 'tests', 'public', 'docs'],
      prefixes: ['CTM_MIRROR_', 'CTM_SCROLLBACK_ARCHIVE'],
      guards: {
        CTM_MIRROR_RIGHTSIZE: { file: 'lib/sample.js', form: 'default-on' },
      },
    },
  );
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, true, result.output);
  } finally { s.cleanup(); }
});

test('(multi-file form check): the same declared default-on guard read correctly in one ' +
  'file and as === \'1\' in another is caught, naming the bad file', () => {
  const s = scratch(
    {
      'lib/a.js': "const A = process.env.CTM_SCROLLBACK_ARCHIVE !== '0';",
      'lib/b.js': "const B = process.env.CTM_SCROLLBACK_ARCHIVE === '1';",
    },
    {
      roots: ['lib'],
      exclude: ['node_modules', 'tests', 'public', 'docs'],
      prefixes: ['CTM_SCROLLBACK_ARCHIVE'],
      guards: {
        CTM_SCROLLBACK_ARCHIVE: { file: ['lib/a.js', 'lib/b.js'], form: 'default-on' },
      },
    },
  );
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false);
    assert.match(result.output, /lib\/b\.js.*CTM_SCROLLBACK_ARCHIVE must be read as/s);
    assert.doesNotMatch(result.output, /lib\/a\.js.*CTM_SCROLLBACK_ARCHIVE must be read as/s);
  } finally { s.cleanup(); }
});

test('(same-file mixed reads): one correct !== \'0\' read must not shield a flipped ' +
  '=== \'1\' read of the same guard in the SAME file', () => {
  const s = scratch(
    {
      'lib/two-reads.js': [
        "const ON = process.env.CTM_SCROLLBACK_ARCHIVE !== '0';",
        "const ALSO = process.env.CTM_SCROLLBACK_ARCHIVE === '1';",
        'module.exports = { ON, ALSO };',
        '',
      ].join('\n'),
    },
    {
      roots: ['lib'],
      exclude: ['node_modules', 'tests', 'public', 'docs'],
      prefixes: ['CTM_SCROLLBACK_ARCHIVE'],
      guards: {
        CTM_SCROLLBACK_ARCHIVE: { file: 'lib/two-reads.js', form: 'default-on' },
      },
    },
  );
  try {
    const result = run(s.configPath);
    assert.equal(result.ok, false,
      'a same-file mix of correct and flipped reads must fail — this is the exact live ' +
      'bypass shape of lib/scrollback-archive-store.js, which has two read sites');
    assert.match(result.output, /two-reads\.js/);
    assert.match(result.output, /===\s*'1'/);
  } finally { s.cleanup(); }
});
