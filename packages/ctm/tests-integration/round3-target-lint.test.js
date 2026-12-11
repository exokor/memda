'use strict';

// Meta-tests for bin/round3-target-lint.js. Builds a
// minimal fixture "repo" (a tmp dir shaped like <root>/packages/ctm +
// <root>/packages/agent + top-level tools/) with exactly the files each reader in
// round3-target-lint.js looks at, points the real lint script at it via
// ROUND3_TARGET_LINT_ROOT, and runs it as a real child process — the same
// way the reviewer will exercise it from the commit gate.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const LINT_BIN = path.resolve(REPO_ROOT, 'packages', 'ctm', 'bin', 'round3-target-lint.js');

function frozenFnSource(name, isAsync, bodyLines) {
  const body = Array.from({ length: bodyLines - 2 }, (_, i) => `  // b${i}`).join('\n');
  return `${isAsync ? 'async ' : ''}function ${name}() {\n${body}\n}\nmodule.exports = { ${name} };\n`;
}

// Builds a fixture repo tree with exactly one instance of each metric this
// lint reads, all consistent with the manifest rows passed in.
function buildFixtureRepo(prefix, { wsSwitchLength = 3, routeChainLength = 3, handleCreateLines = 20 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `round3-target-lint-${prefix}-`));

  const ctmDir = path.join(root, 'packages', 'ctm');
  const ctmLintDir = path.join(ctmDir, 'lint');
  fs.mkdirSync(ctmLintDir, { recursive: true });
  fs.mkdirSync(path.join(ctmDir, 'public', 'js'), { recursive: true });

  // server.js with a handleCreate() of a known span.
  fs.writeFileSync(path.join(ctmDir, 'server.js'), frozenFnSource('handleCreate', false, handleCreateLines));

  // index.html with one registered projection writer and one unregistered writer. The
  // active lint and round3-target-lint.js reader must both apply the configured registry exclusion.
  fs.writeFileSync(
    path.join(ctmDir, 'public', 'index.html'),
    'function showCoverOverlay() {\n  // routed through arbiter\n}\n' +
      'function dismissCoverOverlay() {\n  // direct writer\n}\n',
  );
  fs.writeFileSync(
    path.join(ctmDir, 'public', 'js', 'presentation-arbiter.js'),
    "module.exports = { REGISTERED_PROJECTION_WRITERS: ['showCoverOverlay'] };\n",
  );
  fs.writeFileSync(
    path.join(ctmLintDir, 'occluding-dom-writer.config.json'),
    JSON.stringify({
      projectRoot: '..',
      baselinePath: 'occluding-dom-writer-baseline.json',
      roots: ['public/index.html', 'public/js'],
      exclude: [],
      projectionRegistry: 'public/js/presentation-arbiter.js',
      writeVerbs: ['show', 'dismiss'],
      coverNouns: ['Overlay'],
    }, null, 2),
  );
  fs.writeFileSync(path.join(ctmLintDir, 'occluding-dom-writer-baseline.json'), JSON.stringify({ files: { 'public/index.html': 1 } }, null, 2));

  // ws-golden / route-golden.
  fs.writeFileSync(
    path.join(ctmLintDir, 'ws-golden.json'),
    JSON.stringify({ switch: Array.from({ length: wsSwitchLength }, (_, i) => `type-${i}`) }, null, 2),
  );
  fs.writeFileSync(
    path.join(ctmLintDir, 'route-golden.json'),
    JSON.stringify({ chain: Array.from({ length: routeChainLength }, (_, i) => ({ kind: 'exact', spec: `/r${i}` })) }, null, 2),
  );

  // CTM silent-catch: one file, one empty catch.
  fs.writeFileSync(path.join(ctmDir, 'thing.js'), 'try {\n  doIt();\n} catch {}\n');
  fs.writeFileSync(
    path.join(ctmLintDir, 'silent-catch.config.json'),
    JSON.stringify({ roots: ['thing.js'], exclude: [], baselinePath: 'silent-catch-baseline.json', recognizedSinks: [] }, null, 2),
  );

  // memda side.
  const memdaDir = path.join(root, 'packages', 'agent');
  const memdaLintDir = path.join(memdaDir, 'lint');
  fs.mkdirSync(memdaLintDir, { recursive: true });

  fs.writeFileSync(path.join(memdaDir, 'api-memda.js'), frozenFnSource('handleMemdaApi', false, 15));
  fs.writeFileSync(path.join(memdaDir, 'coding-orchestrator.js'), frozenFnSource('runAgentLoopInternal', true, 15));
  fs.writeFileSync(path.join(memdaDir, 'chat.js'), frozenFnSource('chat', true, 15));

  // brain.js in a 3-node require cycle with two siblings, so memda-scc-size
  // has a real SCC (size 3) to find.
  fs.writeFileSync(path.join(memdaDir, 'brain.js'), "require('./cyc-a.js');\nmodule.exports = {};\n");
  fs.writeFileSync(path.join(memdaDir, 'cyc-a.js'), "require('./cyc-b.js');\nmodule.exports = {};\n");
  fs.writeFileSync(path.join(memdaDir, 'cyc-b.js'), "require('./brain.js');\nmodule.exports = {};\n");
  fs.writeFileSync(
    path.join(memdaLintDir, 'dependency-rules.json'),
    JSON.stringify({
      projectRoot: '..',
      baselinePath: 'dependency-baseline.json',
      roots: ['.'],
      exclude: ['lint'],
      cycleScope: ['**'],
    }, null, 2),
  );

  // memda silent-catch: one file, one comment-catch.
  fs.writeFileSync(path.join(memdaDir, 'other-thing.js'), 'try {\n  doIt();\n} catch (e) {\n  // swallowed\n}\n');
  fs.writeFileSync(
    path.join(memdaLintDir, 'silent-catch.config.json'),
    JSON.stringify({ roots: ['other-thing.js'], exclude: [], baselinePath: 'silent-catch-baseline.json', recognizedSinks: [] }, null, 2),
  );

  return { root, ctmLintDir };
}

function writeManifest(ctmLintDir, rows) {
  const manifestPath = path.join(ctmLintDir, 'round3-targets.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ repoRoot: '../../..', rows }, null, 2));
  return manifestPath;
}

const BASELINE_ROWS = [
  { id: 'ws-golden-switch-types', metric: 'ws-golden switch types', ceiling: 3, target: 0, wp: 'WP-5' },
  { id: 'route-golden-chain-routes', metric: 'route-golden chain routes', ceiling: 3, target: 0, wp: 'WP-5' },
  { id: 'occluding-dom-writers-index-html', metric: 'occluding-dom-writers (index.html)', ceiling: 1, target: 0, wp: 'WP-4' },
  { id: 'handle-create-span', metric: 'handleCreate span', ceiling: 20, target: 8, wp: 'WP-5' },
  { id: 'handle-memda-api-span', metric: 'handleMemdaApi span', ceiling: 15, target: 8, wp: 'WP-7' },
  { id: 'run-agent-loop-internal-span', metric: 'runAgentLoopInternal span', ceiling: 15, target: 8, wp: 'WP-7' },
  { id: 'chat-span', metric: 'chat span', ceiling: 15, target: 8, wp: 'WP-7' },
  { id: 'memda-scc-size', metric: 'memda SCC size', ceiling: 3, target: 1, wp: 'WP-7' },
  { id: 'server-js-lines', metric: 'server.js lines', ceiling: 999999, target: 1, wp: 'WP-5' },
  { id: 'index-html-lines', metric: 'index.html lines', ceiling: 999999, target: 1, wp: 'WP-6' },
  { id: 'ctm-silent-catches', metric: 'CTM silent catches', ceiling: 1, target: 1, wp: 'direction-only' },
  { id: 'memda-silent-catches', metric: 'memda silent catches', ceiling: 1, target: 1, wp: 'direction-only' },
];

function run(manifestPath, root, args = []) {
  // spawnSync (not execFileSync) -- the nightly-run WARNING path
  // writes to stderr on a SUCCESSFUL (exit 0) run, and execFileSync only surfaces
  // stderr content via the thrown error on a NONZERO exit, discarding it silently
  // on success.
  const result = spawnSync(process.execPath, [LINT_BIN, '--config', manifestPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ROUND3_TARGET_LINT_ROOT: root },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('round3-target-lint: green when every row matches measured reality', () => {
  const { root, ctmLintDir } = buildFixtureRepo('green');
  const manifestPath = writeManifest(ctmLintDir, BASELINE_ROWS);
  const result = run(manifestPath, root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ok \(12 rows, no regressions\)/);
});

test('round3-target-lint: fails when a recorded ceiling is lower than measured reality (regression)', () => {
  const { root, ctmLintDir } = buildFixtureRepo('regression', { wsSwitchLength: 5 });
  const rows = BASELINE_ROWS.map(row => (row.id === 'ws-golden-switch-types' ? { ...row, ceiling: 3 } : row));
  const manifestPath = writeManifest(ctmLintDir, rows);
  const result = run(manifestPath, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ws-golden-switch-types.*measured 5 exceeds recorded ceiling 3/);
});

test('round3-target-lint: report distinguishes measured value, ceiling, target, and remaining distance', () => {
  const { root, ctmLintDir } = buildFixtureRepo('report-columns');
  const manifestPath = writeManifest(ctmLintDir, BASELINE_ROWS);
  const result = run(manifestPath, root, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /metric \| measured \| ceiling \| target \| distance \| wp/);
  assert.match(result.stdout, /ws-golden switch types: measured=3 ceiling=3 target=0 distance=3 \[WP-5\]/);
  assert.doesNotMatch(result.stdout, /current/);
});

test('round3-target-lint: a configured file with only registered projection writers measures zero', () => {
  const { root, ctmLintDir } = buildFixtureRepo('registered-writers');
  fs.writeFileSync(
    path.join(root, 'packages', 'ctm', 'public', 'js', 'presentation-arbiter.js'),
    "module.exports = { REGISTERED_PROJECTION_WRITERS: ['showCoverOverlay', 'dismissCoverOverlay'] };\n",
  );
  const rows = BASELINE_ROWS.map(row => (
    row.id === 'occluding-dom-writers-index-html' ? { ...row, ceiling: 0 } : row
  ));
  const manifestPath = writeManifest(ctmLintDir, rows);
  const result = run(manifestPath, root, ['--report']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /occluding-dom-writers \(index\.html\): measured=0 ceiling=0/);
});

test('round3-target-lint: rejects the deprecated current field with a migration error', () => {
  const { root, ctmLintDir } = buildFixtureRepo('legacy-current');
  const rows = BASELINE_ROWS.map(({ ceiling, ...row }) => ({ ...row, current: ceiling }));
  const manifestPath = writeManifest(ctmLintDir, rows);
  const result = run(manifestPath, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deprecated "current" field.*rename it to "ceiling"/);
});

test('round3-target-lint: a broken reader (unknown row id) fails loudly rather than skipping', () => {
  const { root, ctmLintDir } = buildFixtureRepo('broken-reader');
  const rows = [...BASELINE_ROWS, { id: 'no-such-reader', metric: 'nonsense metric', ceiling: 0, target: 0, wp: 'WP-9' }];
  const manifestPath = writeManifest(ctmLintDir, rows);
  const result = run(manifestPath, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no reader registered for row id "no-such-reader"/);
});

test('round3-target-lint: a reader that throws (target file missing) fails loudly rather than skipping', () => {
  const { root, ctmLintDir } = buildFixtureRepo('reader-throws');
  fs.rmSync(path.join(root, 'packages', 'ctm', 'server.js'));
  const manifestPath = writeManifest(ctmLintDir, BASELINE_ROWS);
  const result = run(manifestPath, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /handle-create-span.*failed/);
});
