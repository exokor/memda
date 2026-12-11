'use strict';

// Meta-tests for tools/dependency-lint.js. Runs the
// linter as a real child process against fixture trees built fresh in a tmp dir per test,
// the same way the reviewer will exercise it from the CLI (same convention as
// tests-integration/file-size-lint-meta.test.js).
//
// The CTM and Memda copies of this file both pointed
// at THIS SAME root tools/dependency-lint.js via a two-levels-up path.resolve — running
// either copy exercised the identical binary against identical fixtures, so they were a
// true duplicate rather than a per-project test. One copy lives here now; both project
// copies were deleted (see the earlier deflake consolidation notes).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const LINT_BIN = path.resolve(__dirname, '..', 'tools', 'dependency-lint.js');

function makeFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dependency-lint-${prefix}-`));
  const configDir = path.join(root, 'lint');
  fs.mkdirSync(configDir, { recursive: true });
  return { root, configDir, configPath: path.join(configDir, 'dependency-rules.json'), baselinePath: path.join(configDir, 'dependency-baseline.json') };
}

function writeConfig(fixture, config) {
  fs.writeFileSync(fixture.configPath, JSON.stringify({
    baselinePath: 'dependency-baseline.json',
    projectRoot: '..',
    ...config,
  }, null, 2));
}

function writeBaseline(fixture, baseline) {
  fs.writeFileSync(fixture.baselinePath, JSON.stringify({ version: 1, violations: 0, cycles: 0, orphans: 0, ...baseline }, null, 2));
}

function writeFile(fixture, rel, content) {
  const full = path.join(fixture.root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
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

// RED-FIRST: a synthetic forbidden edge (src/** -> server.js) must fail the gate.
test('RED-FIRST: a synthetic forbidden edge (src -> server.js) fails the gate', () => {
  const fixture = makeFixture('forbidden-edge');
  writeFile(fixture, 'server.js', "'use strict';\nmodule.exports = {};\n");
  writeFile(fixture, 'src/reaches-monolith.js', "'use strict';\nconst server = require('../server.js');\nmodule.exports = { server };\n");
  writeConfig(fixture, {
    roots: ['src', 'server.js'],
    forbid: [{ from: 'src/**', to: 'server.js', reason: 'src must not reach the monolith; inject via ctx' }],
  });
  writeBaseline(fixture, {});

  const result = run(fixture);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /src\/reaches-monolith\.js -> server\.js/);
  assert.match(result.stderr, /src must not reach the monolith/);
});

// GREEN: the same graph without the forbidden edge passes.
test('GREEN: removing the forbidden edge passes the gate', () => {
  const fixture = makeFixture('forbidden-edge-fixed');
  writeFile(fixture, 'server.js', "'use strict';\nmodule.exports = {};\n");
  writeFile(fixture, 'src/clean.js', "'use strict';\nmodule.exports = {};\n");
  writeConfig(fixture, {
    roots: ['src', 'server.js'],
    forbid: [{ from: 'src/**', to: 'server.js', reason: 'src must not reach the monolith; inject via ctx' }],
    orphanScope: [],
  });
  writeBaseline(fixture, {});

  const result = run(fixture);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('catches require(), dynamic import(), import ... from, and new URL(x, import.meta.url)', () => {
  const fixture = makeFixture('extraction-forms');
  writeFile(fixture, 'src/target-a.js', "'use strict';\nmodule.exports = {};\n");
  writeFile(fixture, 'src/target-b.js', "'use strict';\nmodule.exports = {};\n");
  writeFile(fixture, 'src/target-c.mjs', "export default {};\n");
  writeFile(fixture, 'src/target-d.js', "'use strict';\nmodule.exports = {};\n");
  writeFile(fixture, 'src/user.js', [
    "'use strict';",
    "const a = require('./target-a');",
    "async function loadB() { return import('./target-b'); }",
    "import c from './target-c.mjs';",
    "const dUrl = new URL('./target-d.js', import.meta.url);",
    'module.exports = { a, loadB, c, dUrl };',
    '',
  ].join('\n'));
  writeConfig(fixture, { roots: ['src'], orphanScope: ['src/**'], entrypoints: ['src/user.js'] });
  writeBaseline(fixture, {});

  const report = run(fixture, ['--report']);
  assert.equal(report.status, 0, report.stdout + report.stderr);
  for (const target of ['target-a.js', 'target-b.js', 'target-c.mjs', 'target-d.js']) {
    assert.match(report.stdout, new RegExp(`orphans: 0`), `${target} must not be reported as orphaned — every extraction form must have registered an edge`);
  }
});

test('unescapes a \\u-escaped require path before resolving', () => {
  const fixture = makeFixture('unicode-escape');
  writeFile(fixture, 'src/hidden-target.js', "'use strict';\nmodule.exports = {};\n");
  // '.' 'h' 'i' 'd' 'd' 'e' 'n'... spelled with a i escape in place of the 'i' in "hidden".
  writeFile(fixture, 'src/user.js', "'use strict';\nconst t = require('./h\\u0069dden-target');\nmodule.exports = { t };\n");
  writeConfig(fixture, { roots: ['src'], orphanScope: ['src/**'], entrypoints: ['src/user.js'] });
  writeBaseline(fixture, {});

  const report = run(fixture, ['--report']);
  assert.equal(report.status, 0, report.stdout + report.stderr);
  assert.match(report.stdout, /orphans: 0/, 'the unicode-escaped require must have resolved to src/hidden-target.js, not left it orphaned');
});

// No wall-clock budget: a catastrophically backtracking comment scan over these 20 000 lines does not
// finish inside the file's hang guard, which fails the file; a timing assertion would only flake under load.
test('a commented-out require never counts as an edge (a hostile comment file)', () => {
  const fixture = makeFixture('hostile-comment');
  const lines = [];
  for (let i = 0; i < 20000; i += 1) {
    lines.push(`// require('./not-a-real-module-${i}'); /* import('./also-fake-${i}') */`);
  }
  writeFile(fixture, 'src/only-comments.js', `'use strict';\n${lines.join('\n')}\nmodule.exports = {};\n`);
  writeConfig(fixture, { roots: ['src'], orphanScope: ['src/**'], entrypoints: ['src/only-comments.js'] });
  writeBaseline(fixture, {});

  const result = run(fixture, ['--report']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /not-a-real-module/, 'a require() inside a comment must never register as an edge');
});

test('cycles are detected via Tarjan SCC (2-file cycle)', () => {
  const fixture = makeFixture('cycle');
  writeFile(fixture, 'src/a.js', "'use strict';\nfunction f(){ return require('./b'); }\nmodule.exports = { f };\n");
  writeFile(fixture, 'src/b.js', "'use strict';\nconst { f } = require('./a');\nmodule.exports = { f };\n");
  writeConfig(fixture, { roots: ['src'], cycleScope: ['src/**'] });
  writeBaseline(fixture, {});

  const result = run(fixture);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /cycles: 1 exceeds baseline ceiling 0/);
});

test('--update-baseline only lowers entries; refuses to grow', () => {
  const fixture = makeFixture('baseline-growth');
  writeFile(fixture, 'server.js', "'use strict';\nmodule.exports = {};\n");
  writeFile(fixture, 'src/reaches-monolith.js', "'use strict';\nrequire('../server.js');\nmodule.exports = {};\n");
  writeConfig(fixture, {
    roots: ['src', 'server.js'],
    forbid: [{ from: 'src/**', to: 'server.js', reason: 'src must not reach the monolith' }],
  });
  writeBaseline(fixture, { violations: 0 });

  const result = run(fixture, ['--update-baseline']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /only lowers entries; would grow/);
  const baseline = JSON.parse(fs.readFileSync(fixture.baselinePath, 'utf8'));
  assert.equal(baseline.violations, 0, 'baseline file must be untouched on a refused growth');
});

test('a kernel leaf import outside src/kernel/index.js is forbidden, but kernel-internal sibling requires are allowed', () => {
  const fixture = makeFixture('kernel-leaf');
  writeFile(fixture, 'src/kernel/index.js', "'use strict';\nconst { helper } = require('./leaf');\nmodule.exports = { helper };\n");
  writeFile(fixture, 'src/kernel/leaf.js', "'use strict';\nfunction helper(){ return 1; }\nmodule.exports = { helper };\n");
  writeFile(fixture, 'src/consumer-wrong.js', "'use strict';\nconst { helper } = require('./kernel/leaf');\nmodule.exports = { helper };\n");
  writeConfig(fixture, {
    roots: ['src'],
    forbid: [{ from: '**', to: 'src/kernel/*.js', toExclude: 'src/kernel/index.js', fromExclude: 'src/kernel/**', reason: 'import kernel primitives through src/kernel/index.js' }],
  });
  writeBaseline(fixture, {});

  const result = run(fixture);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /consumer-wrong\.js -> src\/kernel\/leaf\.js/);
  assert.doesNotMatch(result.stderr, /kernel\/index\.js -> src\/kernel\/leaf\.js/, 'the barrel itself requiring its own sibling must not be flagged');
});
