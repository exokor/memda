'use strict';

// Meta-tests for tools/flag-registry-lint.js.
// Runs the linter as a real child process against fixture
// trees built fresh in a tmp dir per test, mirroring
// tests-integration/flag-lint-meta.test.js's conventions.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', '..', '..', 'tools', 'flag-registry-lint.js');

function fixture({ files = {}, features = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-flag-registry-lint-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(project, 'lint'), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }

  const flagLintConfigPath = path.join(project, 'lint', 'flag-read.config.json');
  fs.writeFileSync(flagLintConfigPath, JSON.stringify({
    roots: ['src', 'lib'],
    exclude: [],
    prefixes: ['CTM', 'MEMDA'],
    baselinePath: 'flag-read-baseline.json',
  }, null, 2));

  const registryConfigPath = path.join(project, 'lint', 'feature-registry.config.json');
  fs.writeFileSync(registryConfigPath, JSON.stringify({
    projectRoot: '..',
    featureRegistryRequire: '../lib/feature-registry.js',
    flagLintConfig: 'flag-read.config.json',
    countBaselinePath: 'feature-count-baseline.json',
    healthBaselinePath: 'feature-health-baseline.json',
  }, null, 2));

  const manifestLines = features.map((f) => `registerFeature(${JSON.stringify(f)});`).join('\n');
  fs.writeFileSync(path.join(project, 'lib', 'feature-manifest.js'), [
    "'use strict';",
    `const { registerFeature } = require(${JSON.stringify(path.join(__dirname, '..', '..', '..', 'tools', 'lib-feature-registry-core.js'))});`,
    manifestLines,
    'module.exports = {};',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(project, 'lib', 'feature-registry.js'), [
    "'use strict';",
    "require('./feature-manifest');",
    `module.exports = require(${JSON.stringify(path.join(__dirname, '..', '..', '..', 'tools', 'lib-feature-registry-core.js'))});`,
    '',
  ].join('\n'));

  return {
    root,
    project,
    registryConfigPath,
    countBaselinePath: path.join(project, 'lint', 'feature-count-baseline.json'),
    healthBaselinePath: path.join(project, 'lint', 'feature-health-baseline.json'),
  };
}

function run(ctx, args = []) {
  return spawnSync(process.execPath, [script, '--config', ctx.registryConfigPath, ...args], {
    cwd: ctx.project,
    encoding: 'utf8',
  });
}

test('flag-registry-lint passes when every raw read has a manifest entry and count baseline exists', () => {
  const ctx = fixture({
    files: { 'src/a.js': "const x = process.env.CTM_FOO !== '0';\n" },
    features: [{ id: 'foo', env: 'CTM_FOO', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' }],
  });
  const init = run(ctx, ['--init-baseline']);
  assert.equal(init.status, 0, init.stderr);
  const result = run(ctx);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[flag-registry-lint\] ok/);
});

test('a seeded new raw read with NO manifest entry fails the lint', () => {
  const ctx = fixture({
    files: { 'src/a.js': "const x = process.env.CTM_FOO !== '0';\nconst y = process.env.CTM_UNREGISTERED === '1';\n" },
    features: [{ id: 'foo', env: 'CTM_FOO', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' }],
  });
  run(ctx, ['--init-baseline']);
  const result = run(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CTM_UNREGISTERED/);
  assert.match(result.stderr, /NO feature-manifest entry/);

  // Removing the seeded read (meta-test cleanup) restores green.
  fs.writeFileSync(path.join(ctx.project, 'src', 'a.js'), "const x = process.env.CTM_FOO !== '0';\n");
  const clean = run(ctx);
  assert.equal(clean.status, 0, clean.stderr);
});

test('flag-count ratchet: growing the non-removed entry count without updating the baseline fails', () => {
  const ctx = fixture({
    files: { 'src/a.js': "const x = process.env.CTM_FOO !== '0';\n" },
    features: [{ id: 'foo', env: 'CTM_FOO', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' }],
  });
  run(ctx, ['--init-baseline']);
  const baseline = JSON.parse(fs.readFileSync(ctx.countBaselinePath, 'utf8'));
  assert.equal(baseline.nonRemovedCount, 1);

  // Simulate growth: freeze the baseline artificially lower than reality.
  fs.writeFileSync(ctx.countBaselinePath, JSON.stringify({ version: 1, nonRemovedCount: 0 }, null, 2));
  const result = run(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /flag-count ratchet/);
});

test('an injected manifest with an expired experimental entry fails the lint', () => {
  const ctx = fixture({
    files: { 'src/a.js': "const x = process.env.CTM_EXP === '1';\n" },
    features: [{ id: 'exp_old', env: 'CTM_EXP', stage: 'experimental', defaultOn: false, since: '2020-01-01', owner: 'test-owner', expires: '2020-02-01' }],
  });
  run(ctx, ['--init-baseline']);
  const result = run(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expired experimental/);
  assert.match(result.stderr, /exp_old/);
});

test('--report exits 0 and prints the histogram without requiring a count baseline', () => {
  const ctx = fixture({
    files: { 'src/a.js': "const x = process.env.CTM_FOO !== '0';\n" },
    features: [{ id: 'foo', env: 'CTM_FOO', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' }],
  });
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /stage histogram/);
});

test('a fixture flag past its expires date lowers health% and fails the ratchet even though it is stage stable, not experimental', () => {
  const ctx = fixture({
    files: { 'src/a.js': "const x = process.env.CTM_FOO !== '0';\nconst y = process.env.CTM_BAR !== '0';\n" },
    features: [
      { id: 'foo', env: 'CTM_FOO', stage: 'stable', defaultOn: true, since: '2026-08-24', owner: 'test-owner' },
      { id: 'bar', env: 'CTM_BAR', stage: 'stable', defaultOn: true, since: '2020-01-01', owner: 'test-owner', expires: '2020-02-01' },
    ],
  });
  const init = run(ctx, ['--init-baseline']);
  assert.equal(init.status, 0, init.stderr);
  const baselineBefore = JSON.parse(fs.readFileSync(ctx.healthBaselinePath, 'utf8'));
  assert.equal(baselineBefore.healthPercent, 50, 'one of two entries is already past its expires date at seed time');

  // Freeze the baseline higher than reality (simulates a prior, healthier
  // state) so the ratchet has something to detect dropping below.
  fs.writeFileSync(ctx.healthBaselinePath, JSON.stringify({ version: 1, healthPercent: 100 }, null, 2));
  const result = run(ctx);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /health% ratchet/);
  assert.match(result.stderr, /\bbar\b/);
});

test('registerFeature requires since and owner (red-first)', () => {
  const ctx = fixture({ files: {}, features: [] });
  fs.writeFileSync(path.join(ctx.project, 'lib', 'feature-manifest.js'), [
    "'use strict';",
    `const { registerFeature } = require(${JSON.stringify(path.join(__dirname, '..', '..', '..', 'tools', 'lib-feature-registry-core.js'))});`,
    "registerFeature({ id: 'no_since', env: 'CTM_NO_SINCE', stage: 'stable', defaultOn: true, owner: 'test-owner' });",
    'module.exports = {};',
    '',
  ].join('\n'));
  const result = run(ctx, ['--report']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /since is required/);
});
