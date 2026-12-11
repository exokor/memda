'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { runBrowserRelease } = require('../tools/test-browser-release');
const { ReleaseCompletionReporter } = require('../packages/ctm/tests/rendering/helpers/release-completion-reporter');
// The repository's entry-script directory NAME, from the tree's own resolver ('bin' here, 'tools'
// in the memda-oss export).
const { binDirName } = require('../packages/shared/repo-root.js');
const BIN_DIR_NAME = binDirName(__dirname);

// core.hooksPath=/dev/null: the machine-level hook chain (a network call per commit) must
// never run inside a fixture repo; under load it alone outran the file's 300 s hang guard.
function git(root, args, env) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args], { encoding: 'utf8', env: sanitizedGitEnv(env), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-receipt-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'); fs.mkdirSync(path.join(home, '.cache'), { recursive: true, mode: 0o700 });
  const repo = path.join(root, 'repo'); fs.mkdirSync(repo); fs.writeFileSync(path.join(repo, 'tracked.txt'), 'fixture\n');
  git(repo, ['init', '--quiet'], {}); git(repo, ['config', 'user.email', 'receipt@example.test'], {}); git(repo, ['config', 'user.name', 'receipt'], {}); git(repo, ['add', '.'], {}); git(repo, ['commit', '--quiet', '-m', 'fixture'], {});
  return { root, home, repo, env: {
    HOME: home, GIT_DIR: '/poison', GIT_WORK_TREE: '/poison', GIT_INDEX_FILE: '/poison', GIT_COMMON_DIR: '/poison',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.bare', GIT_CONFIG_VALUE_0: 'true',
  } };
}
function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function cliFixture(t) {
  const world = fixture(t);
  const project = path.join(world.repo, 'packages', 'ctm');
  const rendering = path.join(project, 'tests', 'rendering');
  const pkg = path.join(project, 'node_modules', 'playwright');
  fs.mkdirSync(rendering, { recursive: true }); fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(rendering, 'playwright.config.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'playwright', version: '1.0.0', bin: 'cli.js' }));
  fs.writeFileSync(path.join(pkg, 'cli.js'), '// controlled metadata, never executed\n');
  git(world.repo, ['add', '.'], {}); git(world.repo, ['commit', '--quiet', '-m', 'inspection metadata'], {});
  return world;
}
function runCli(world, args, preload) {
  return spawnSync(process.execPath, [...(preload ? ['--require', preload] : []),
    path.resolve(__dirname, '..', BIN_DIR_NAME, 'nightly-receipt.js'), ...args], {
    cwd: world.root, encoding: 'utf8', env: { ...process.env, ...world.env },
  });
}
function receipt(runId) { return { schema: 2, runId, verdict: 'FAIL', failures: ['expected advisory storage'], phases: [] }; }
function diagnosticReceipt(runId, source) {
  return { schema: 2, runId, headOid: source.headOid, sourceTree: source.sourceTree,
    toolchain: { nodeVersion: source.nodeVersion, playwrightVersion: source.playwrightVersion,
      cliHash: source.cliHash, configHash: source.configHash, packageJsonHash: source.packageJsonHash },
    verdict: 'INCONCLUSIVE', failures: ['controlled interruption'], phases: [] };
}
function toolchain() { return { nodeVersion: 'v25.2.1', playwrightVersion: '1.0.0', cliHash: 'a'.repeat(64), configHash: 'b'.repeat(64), packageJsonHash: 'c'.repeat(64) }; }
function passingReceipt(runId, log, manifest, overrides = {}) {
  const tools = toolchain(); const start = 1_000; const finish = 2_000;
  return { schema: 2, runId, headOid: 'd'.repeat(40), sourceTree: 'e'.repeat(40), tier: 'full', startedAtMs: start, finishedAtMs: finish, verdict: 'PASS', failures: [], toolchain: tools,
    phases: [
      { name: 'node', verdict: 'PASS', startedAtMs: start, finishedAtMs: 1_500, logPath: log, logSha256: sha(log) },
      { name: 'rendering-non-soak', verdict: 'PASS', startedAtMs: 1_500, finishedAtMs: 1_900, logPath: log, logSha256: sha(log) },
    ], browserRelease: { manifestPath: manifest, manifestSha256: sha(manifest) }, ...overrides };
}
async function actualManifest(t, expectedSource) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-operator-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifactParent = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-artifacts-'));
  t.after(() => fs.rmSync(artifactParent, { recursive: true, force: true }));
  const artifactRoot = path.join(artifactParent, 'run');
  const source = expectedSource || {
    repoRoot: root, projectRoot: root, testRoot: root,
    headOid: 'a'.repeat(40), sourceTree: 'b'.repeat(40),
    cli: path.join(root, 'cli.js'), config: path.join(root, 'config.js'),
    cliHash: 'c'.repeat(64), configHash: 'd'.repeat(64), packageJsonHash: 'e'.repeat(64),
    playwrightVersion: '1', node: process.execPath, nodeVersion: process.version,
  };
  if (!expectedSource) fs.writeFileSync(source.cli, '');
  let clock = expectedSource ? Date.now() : 100;
  const reportRoot = source.testRoot;
  const report = { config: { rootDir: reportRoot }, errors: [], suites: [{ specs: [{
    id: 'case', file: 'case.spec.js', title: 'case', line: 1, column: 1,
    tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed',
      results: [{ status: 'passed', retry: 0, errors: [] }] }],
  }], suites: [] }] };
  const execute = async (_command, args, options) => {
    fs.writeFileSync(options.outputFile, JSON.stringify(report));
    if (!args.includes('--list')) {
      const context = JSON.parse(options.env.CTM_BROWSER_RELEASE_REPORTER_CONTEXT);
      const testCase = { id: 'case', parent: { project: () => ({ name: 'full' }) } };
      const reporter = new ReleaseCompletionReporter(context);
      reporter.onBegin({ rootDir: reportRoot }, { allTests: () => [testCase] });
      reporter.onTestEnd(testCase, { status: 'passed', retry: 0 });
      reporter.onEnd({ status: 'passed' });
      reporter.onExit();
    }
    return { error: null, signal: null, code: 0 };
  };
  const result = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] },
    inspectSource: () => ({ ...source }), execute, now: () => clock++ });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  return { manifestPath: result.manifestPath, manifest: JSON.parse(fs.readFileSync(result.manifestPath, 'utf8')) };
}

test('R11e2b-1 exposes the external nightly receipt contract', () => {
  const receipt = require('../tools/nightly-receipt');
  assert.deepEqual(Object.keys(receipt).sort(), [
    'ADVISORY_PHASES', 'MAX_AGE_MS', 'REQUIRED_PHASES', 'TOOLCHAIN_FIELDS',
    'readLastReceipt', 'resolveNightlyPaths', 'validateNightlyReceipt', 'writeNightlyReceipt',
  ]);
});

test('R11e2b-2 CLI rejects invalid arguments before source inspection or store allocation', (t) => {
  const world = fixture(t);
  for (const args of [[], ['unknown'], ['prepare'], ['inspect', '--repo-root'], ['finalize'],
    ['prepare', '--repo-root', 'relative'], ['inspect', '--unknown', world.repo],
    ['prepare', '--repo-root', world.repo, '--repo-root', world.repo]]) {
    const child = runCli(world, args);
    assert.notEqual(child.status, 0, JSON.stringify(child));
    assert.match(child.stderr, /usage/i, JSON.stringify(child));
    assert.doesNotMatch(child.stderr, /clean source|installed Playwright|git rev-parse/i);
    assert.deepEqual(fs.readdirSync(path.join(world.home, '.cache')), []);
  }
});

test('R11e2b-2 finalize rejects symlinked or outside run inputs before receipt publication', (t) => {
  const world = cliFixture(t);
  const preparedResult = runCli(world, ['prepare', '--repo-root', world.repo]);
  assert.equal(preparedResult.status, 0, JSON.stringify(preparedResult));
  const prepared = JSON.parse(preparedResult.stdout);
  const runId = `${prepared.runId}-diagnostic`;
  const preparedFile = path.join(prepared.runDir, 'prepared.json');
  fs.writeFileSync(preparedFile, JSON.stringify(prepared), { mode: 0o600 });
  const outside = path.join(world.root, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify(diagnosticReceipt(runId, prepared.source)), { mode: 0o600 });
  const linked = path.join(prepared.runDir, 'receipt.json');
  fs.symlinkSync(outside, linked);
  const rejected = runCli(world, ['finalize', '--repo-root', world.repo, '--prepared', preparedFile,
    '--receipt', linked, '--pinned-head', prepared.source.headOid, '--run-id', runId]);
  assert.notEqual(rejected.status, 0, JSON.stringify(rejected));
  assert.match(rejected.stderr, /unsafe|outside/i, JSON.stringify(rejected));
  assert.equal(fs.existsSync(prepared.paths.lastRunPath), false);
  assert.deepEqual(fs.readdirSync(prepared.paths.receiptsDir), []);
});

test('R11e2b-2 CLI inspects the actual checkout and prepares distinct private parents without publishing receipts', (t) => {
  const world = cliFixture(t);
  const inspect = runCli(world, ['inspect', '--repo-root', world.repo]);
  assert.equal(inspect.status, 0, JSON.stringify(inspect));
  const source = JSON.parse(inspect.stdout);
  assert.equal(source.repoRoot, fs.realpathSync(world.repo));
  assert.equal(source.headOid, git(world.repo, ['rev-parse', 'HEAD'], {}));
  assert.equal(source.sourceTree, git(world.repo, ['rev-parse', 'HEAD^{tree}'], {}));
  assert.equal(source.nodeVersion, process.version);
  assert.deepEqual(fs.readdirSync(path.join(world.home, '.cache')), []);
  const parents = [];
  for (let i = 0; i < 2; i++) {
    const child = runCli(world, ['prepare', '--repo-root', world.repo]);
    assert.equal(child.status, 0, JSON.stringify(child));
    const prepared = JSON.parse(child.stdout);
    assert.deepEqual(prepared.source, source);
    assert.equal(prepared.runDir, path.join(prepared.paths.root, prepared.runId));
    assert.equal(fs.statSync(prepared.runDir).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(prepared.runDir), []);
    assert.equal(fs.existsSync(prepared.paths.lastRunPath), false);
    assert.deepEqual(fs.readdirSync(prepared.paths.receiptsDir), []);
    parents.push(prepared.runDir);
  }
  assert.notEqual(parents[0], parents[1]);
  assert.equal(git(world.repo, ['status', '--porcelain=v1'], {}), '');
});

test('R11e2b-2 CLI refuses a run-parent collision without reusing or changing its contents', (t) => {
  const world = cliFixture(t);
  const paths = require('../tools/nightly-receipt').resolveNightlyPaths({ repoRoot: world.repo, env: world.env });
  const existing = path.join(paths.root, `run-${'ab'.repeat(16)}`);
  fs.mkdirSync(existing, { mode: 0o700 }); fs.writeFileSync(path.join(existing, 'sentinel'), 'keep');
  const preload = path.join(world.root, 'fixed-random.cjs');
  fs.writeFileSync(preload, "require('node:crypto').randomBytes = () => Buffer.alloc(16, 0xab);\n");
  const child = runCli(world, ['prepare', '--repo-root', world.repo], preload);
  assert.notEqual(child.status, 0, JSON.stringify(child));
  assert.match(child.stderr, /EEXIST|exist/i);
  assert.deepEqual(fs.readdirSync(existing), ['sentinel']);
  assert.equal(fs.readFileSync(path.join(existing, 'sentinel'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(paths.lastRunPath), false);
});

test('R11e2b-2 finalize writes a distinct diagnostic receipt from private run-owned files', (t) => {
  const world = cliFixture(t);
  const preparedResult = runCli(world, ['prepare', '--repo-root', world.repo]);
  assert.equal(preparedResult.status, 0, JSON.stringify(preparedResult));
  const prepared = JSON.parse(preparedResult.stdout);
  const runId = `${prepared.runId}-diagnostic`;
  const preparedFile = path.join(prepared.runDir, 'prepared.json');
  const receiptFile = path.join(prepared.runDir, 'receipt.json');
  fs.writeFileSync(preparedFile, JSON.stringify(prepared), { mode: 0o600 });
  const diagnostic = diagnosticReceipt(runId, prepared.source);
  fs.writeFileSync(receiptFile, JSON.stringify(diagnostic), { mode: 0o600 });
  const finalized = runCli(world, ['finalize', '--repo-root', world.repo, '--prepared', preparedFile,
    '--receipt', receiptFile, '--pinned-head', prepared.source.headOid, '--run-id', runId]);
  assert.equal(finalized.status, 0, JSON.stringify(finalized));
  const pointer = JSON.parse(fs.readFileSync(prepared.paths.lastRunPath, 'utf8'));
  assert.equal(pointer.receipt, `${runId}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(prepared.paths.receiptsDir, pointer.receipt), 'utf8')), diagnostic);
});

test('R11e2b-2 finalize records fast PASS as a diagnostic without qualification', (t) => {
  const world = cliFixture(t);
  const preparedResult = runCli(world, ['prepare', '--repo-root', world.repo]);
  assert.equal(preparedResult.status, 0, JSON.stringify(preparedResult));
  const prepared = JSON.parse(preparedResult.stdout);
  const runId = `${prepared.runId}-fast`;
  const preparedFile = path.join(prepared.runDir, 'prepared.json');
  const receiptFile = path.join(prepared.runDir, 'receipt.json');
  const fast = { ...diagnosticReceipt(runId, prepared.source), tier: 'fast', verdict: 'PASS', failures: [] };
  fs.writeFileSync(preparedFile, JSON.stringify(prepared), { mode: 0o600 });
  fs.writeFileSync(receiptFile, JSON.stringify(fast), { mode: 0o600 });
  const finalized = runCli(world, ['finalize', '--repo-root', world.repo, '--prepared', preparedFile,
    '--receipt', receiptFile, '--pinned-head', prepared.source.headOid, '--run-id', runId]);
  assert.equal(finalized.status, 0, JSON.stringify(finalized));
  assert.equal(JSON.parse(fs.readFileSync(prepared.paths.lastRunPath, 'utf8')).receipt, `${runId}.json`);
});

test('R11e2b-2 finalize retains an invalid PASS candidate without replacing the diagnostic pointer', (t) => {
  const world = cliFixture(t);
  const preparedResult = runCli(world, ['prepare', '--repo-root', world.repo]);
  assert.equal(preparedResult.status, 0, JSON.stringify(preparedResult));
  const prepared = JSON.parse(preparedResult.stdout);
  const pendingId = `${prepared.runId}-pending`;
  const preparedFile = path.join(prepared.runDir, 'prepared.json');
  const pendingFile = path.join(prepared.runDir, 'pending.json');
  fs.writeFileSync(preparedFile, JSON.stringify(prepared), { mode: 0o600 });
  fs.writeFileSync(pendingFile, JSON.stringify(diagnosticReceipt(pendingId, prepared.source)), { mode: 0o600 });
  const pending = runCli(world, ['finalize', '--repo-root', world.repo, '--prepared', preparedFile,
    '--receipt', pendingFile, '--pinned-head', prepared.source.headOid, '--run-id', pendingId]);
  assert.equal(pending.status, 0, JSON.stringify(pending));
  const priorPointer = fs.readFileSync(prepared.paths.lastRunPath);
  const passId = `${prepared.runId}-pass`;
  const passFile = path.join(prepared.runDir, 'pass.json');
  const afterFile = path.join(prepared.runDir, 'source-after.json');
  const invalidPass = { ...diagnosticReceipt(passId, prepared.source), tier: 'full', verdict: 'PASS', failures: [] };
  fs.writeFileSync(passFile, JSON.stringify(invalidPass), { mode: 0o600 });
  fs.writeFileSync(afterFile, JSON.stringify(prepared.source), { mode: 0o600 });
  const failed = runCli(world, ['finalize', '--repo-root', world.repo, '--prepared', preparedFile,
    '--receipt', passFile, '--source-after', afterFile, '--pinned-head', prepared.source.headOid, '--run-id', passId]);
  assert.notEqual(failed.status, 0, JSON.stringify(failed));
  assert.match(failed.stderr, /not publishable/i, JSON.stringify(failed));
  assert.deepEqual(fs.readFileSync(prepared.paths.lastRunPath), priorPointer);
  assert.equal(fs.existsSync(path.join(prepared.paths.receiptsDir, `${passId}.json`)), true);
});

test('R11e2b-2 finalize rejects source-after drift before publishing a PASS', (t) => {
  const world = cliFixture(t);
  const preparedResult = runCli(world, ['prepare', '--repo-root', world.repo]);
  assert.equal(preparedResult.status, 0, JSON.stringify(preparedResult));
  const prepared = JSON.parse(preparedResult.stdout);
  const runId = `${prepared.runId}-pass`;
  const preparedFile = path.join(prepared.runDir, 'prepared.json');
  const receiptFile = path.join(prepared.runDir, 'receipt.json');
  const afterFile = path.join(prepared.runDir, 'source-after.json');
  fs.writeFileSync(preparedFile, JSON.stringify(prepared), { mode: 0o600 });
  fs.writeFileSync(receiptFile, JSON.stringify({ ...diagnosticReceipt(runId, prepared.source), tier: 'full', verdict: 'PASS', failures: [] }), { mode: 0o600 });
  fs.writeFileSync(afterFile, JSON.stringify({ ...prepared.source, sourceTree: 'f'.repeat(40) }), { mode: 0o600 });
  const rejected = runCli(world, ['finalize', '--repo-root', world.repo, '--prepared', preparedFile,
    '--receipt', receiptFile, '--source-after', afterFile, '--pinned-head', prepared.source.headOid, '--run-id', runId]);
  assert.notEqual(rejected.status, 0, JSON.stringify(rejected));
  assert.match(rejected.stderr, /source changed/i, JSON.stringify(rejected));
  assert.equal(fs.existsSync(prepared.paths.lastRunPath), false);
  assert.equal(fs.existsSync(path.join(prepared.paths.receiptsDir, `${runId}.json`)), false);
});

test('R11e2b-2 finalize publishes controlled valid operator proof only after shared validation', async (t) => {
  const world = cliFixture(t);
  const preparedResult = runCli(world, ['prepare', '--repo-root', world.repo]);
  assert.equal(preparedResult.status, 0, JSON.stringify(preparedResult));
  const prepared = JSON.parse(preparedResult.stdout);
  const preparedFile = path.join(prepared.runDir, 'prepared.json');
  const afterFile = path.join(prepared.runDir, 'source-after.json');
  fs.writeFileSync(preparedFile, JSON.stringify(prepared), { mode: 0o600 });
  fs.writeFileSync(afterFile, JSON.stringify(prepared.source), { mode: 0o600 });
  const proof = await actualManifest(t, prepared.source);
  const runId = `${prepared.runId}-pass`;
  const log = path.join(prepared.runDir, 'phase.log');
  fs.writeFileSync(log, '[test-gate] VERDICT: PASS\n', { mode: 0o600 });
  const startedAtMs = proof.manifest.startedAtMs - 1;
  const finishedAtMs = proof.manifest.finishedAtMs + 1;
  const candidate = { ...diagnosticReceipt(runId, prepared.source), tier: 'full', startedAtMs, finishedAtMs,
    verdict: 'PASS', failures: [], phases: [
      { name: 'node', verdict: 'PASS', startedAtMs, finishedAtMs: proof.manifest.startedAtMs, logPath: log, logSha256: sha(log) },
      { name: 'rendering-non-soak', verdict: 'PASS', startedAtMs: proof.manifest.startedAtMs, finishedAtMs, logPath: log, logSha256: sha(log) },
    ], browserRelease: { manifestPath: proof.manifestPath, manifestSha256: sha(proof.manifestPath) } };
  const receiptFile = path.join(prepared.runDir, 'receipt.json');
  fs.writeFileSync(receiptFile, JSON.stringify(candidate), { mode: 0o600 });
  const finalized = runCli(world, ['finalize', '--repo-root', world.repo, '--prepared', preparedFile,
    '--receipt', receiptFile, '--source-after', afterFile, '--pinned-head', prepared.source.headOid, '--run-id', runId]);
  assert.equal(finalized.status, 0, JSON.stringify(finalized));
  assert.equal(JSON.parse(fs.readFileSync(prepared.paths.lastRunPath, 'utf8')).receipt, `${runId}.json`);
});

test('R11e2b-1 resolves one private canonical store for linked worktrees and distinct stores for independent repositories', (t) => {
  const { root, home, repo, env } = fixture(t); const receipt = require('../tools/nightly-receipt');
  const linked = path.join(root, 'linked'); git(repo, ['worktree', 'add', '--detach', linked, 'HEAD'], {});
  const first = receipt.resolveNightlyPaths({ repoRoot: repo, env });
  const second = receipt.resolveNightlyPaths({ repoRoot: linked, env });
  assert.equal(first.repoKey, second.repoKey); assert.equal(first.root, second.root);
  const other = path.join(root, 'other'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'tracked.txt'), 'other\n');
  git(other, ['init', '--quiet'], {}); git(other, ['config', 'user.email', 'other@example.test'], {}); git(other, ['config', 'user.name', 'other'], {}); git(other, ['add', '.'], {}); git(other, ['commit', '--quiet', '-m', 'other'], {});
  assert.notEqual(receipt.resolveNightlyPaths({ repoRoot: other, env }).repoKey, first.repoKey);
  for (const directory of [first.root, first.receiptsDir]) assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(first.home, fs.realpathSync(home));
});

test('R11e2b-1 writes immutable private receipts and atomically hash-binds the last pointer', (t) => {
  const { repo, env } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env });
  const stored = api.writeNightlyReceipt({ paths, runId: 'run_1-A', receipt: receipt('run_1-A') });
  assert.equal(fs.statSync(stored.receiptPath).mode & 0o777, 0o600); assert.equal(fs.statSync(stored.lastRunPath).mode & 0o777, 0o600);
  const firstBytes = fs.readFileSync(stored.receiptPath); const pointer = JSON.parse(fs.readFileSync(stored.lastRunPath, 'utf8'));
  assert.deepEqual(pointer, { schema: 1, receipt: 'run_1-A.json', receiptSha256: sha(stored.receiptPath) }); assert.equal(stored.receiptSha256, pointer.receiptSha256);
  assert.throws(() => api.writeNightlyReceipt({ paths, runId: 'run_1-A', receipt: receipt('run_1-A') }), /EEXIST|exist/i);
  assert.deepEqual(fs.readFileSync(stored.receiptPath), firstBytes);
  for (const runId of ['', '.', '..', '../escape', 'dot.name', 'white space']) assert.throws(() => api.writeNightlyReceipt({ paths, runId, receipt: receipt(runId) }), /runId/i);
});

test('R11e2b-1 preserves an immutable receipt when pointer publication is rejected and rejects symlinked storage', (t) => {
  const { repo, env, root } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env });
  fs.mkdirSync(paths.lastRunPath);
  assert.throws(() => api.writeNightlyReceipt({ paths, runId: 'pointer-fault', receipt: receipt('pointer-fault') }), /pointer/i);
  const immutable = path.join(paths.receiptsDir, 'pointer-fault.json'); assert.equal(fs.existsSync(immutable), true); assert.deepEqual(JSON.parse(fs.readFileSync(immutable, 'utf8')), receipt('pointer-fault'));
  const otherHome = path.join(root, 'other-home'); fs.mkdirSync(otherHome); fs.symlinkSync(path.join(root, 'outside'), path.join(otherHome, '.cache'));
  assert.throws(() => api.resolveNightlyPaths({ repoRoot: repo, env: { ...env, HOME: otherHome } }), /unsafe/i);
});

test('R11e2b-1 fails closed for corrupt pointers, receipt path escapes, and malformed expected inputs', (t) => {
  const { repo, env } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env });
  const stored = api.writeNightlyReceipt({ paths, runId: 'corrupt', receipt: receipt('corrupt') });
  fs.writeFileSync(paths.lastRunPath, JSON.stringify({ schema: 1, receipt: 'corrupt.json', receiptSha256: '0'.repeat(64) }), { mode: 0o600 });
  const expected = { nodeVersion: 'v25.2.1', playwrightVersion: '1.0.0', cliHash: 'a'.repeat(64), configHash: 'b'.repeat(64), packageJsonHash: 'c'.repeat(64) };
  const corrupt = api.validateNightlyReceipt({ paths, expectedHeadOid: 'a'.repeat(40), expectedSourceTree: 'b'.repeat(40), expectedToolchain: expected, now: 1 });
  assert.equal(corrupt.ok, false); assert.match(corrupt.errors.join('\n'), /pointer/i);
  const traversal = api.validateNightlyReceipt({ paths, receiptPath: path.join(paths.receiptsDir, '..', 'corrupt.json'), expectedHeadOid: 'bad', expectedSourceTree: 'bad', expectedToolchain: {}, now: -1 });
  assert.equal(traversal.ok, false); assert.match(traversal.errors.join('\n'), /expected|storage|unreadable/i);
  fs.unlinkSync(paths.lastRunPath); fs.symlinkSync(stored.receiptPath, paths.lastRunPath);
  const symlink = api.validateNightlyReceipt({ paths, expectedHeadOid: 'a'.repeat(40), expectedSourceTree: 'b'.repeat(40), expectedToolchain: expected, now: 1 });
  assert.equal(symlink.ok, false); assert.match(symlink.errors.join('\n'), /pointer/i);
});

test('R11e2b-1 gives every owned malformed receipt a concrete diagnostic', (t) => {
  const { repo, env } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env }); const expected = toolchain();
  for (const [name, value] of [['null', 'null'], ['array', '[]'], ['primitive', '7']]) {
    const file = path.join(paths.receiptsDir, `${name}.json`); fs.writeFileSync(file, value, { mode: 0o600, flag: 'wx' });
    const result = api.validateNightlyReceipt({ paths, receiptPath: file, expectedHeadOid: 'a'.repeat(40), expectedSourceTree: 'b'.repeat(40), expectedToolchain: expected, now: 1 });
    assert.equal(result.ok, false); assert.match(result.errors.join('\n'), /malformed/i);
  }
});

test('R11e2b-1 rejects malformed or public supplied storage paths before allocating anything', (t) => {
  const { repo, env, home, root } = fixture(t); const api = require('../tools/nightly-receipt'); const real = api.resolveNightlyPaths({ repoRoot: repo, env });
  const outside = path.join(root, 'outside'); const malformed = { ...real, root: outside, receiptsDir: path.join(outside, 'receipts') };
  assert.throws(() => api.writeNightlyReceipt({ paths: malformed, runId: 'no-mutation', receipt: receipt('no-mutation') }), /paths|storage/i);
  assert.equal(fs.existsSync(outside), false);
  const leaf = path.join(home, '.cache', 'ctm-memda'); fs.chmodSync(leaf, 0o755);
  assert.throws(() => api.resolveNightlyPaths({ repoRoot: repo, env }), /private/i);
});

test('R11e2b-1 bounds run IDs before receipt allocation', (t) => {
  const { repo, env } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env });
  const runId = 'a'.repeat(129);
  assert.throws(() => api.writeNightlyReceipt({ paths, runId, receipt: receipt(runId) }), /runId/i);
  assert.equal(fs.existsSync(path.join(paths.receiptsDir, `${runId}.json`)), false);
});

test('R11e2b-1 keeps the immutable receipt and disposes its owned pointer temporary on a deterministic rename fault', (t) => {
  const { repo, env } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env });
  const script = `const fs=require('node:fs'); const api=require(process.argv[1]); const paths=JSON.parse(process.argv[2]); const original=fs.renameSync; fs.renameSync=(from,to)=>{if(to===paths.lastRunPath){const e=new Error('injected rename failure');e.code='EIO';throw e;}return original(from,to)}; try{api.writeNightlyReceipt({paths,runId:'rename-fault',receipt:{schema:2,runId:'rename-fault'}});process.exit(2)}catch(e){const receipt=paths.receiptsDir+'/rename-fault.json';const temps=fs.readdirSync(paths.root).filter(n=>n.includes('last-run-'));if(e.code!=='EIO'||e.message!=='injected rename failure'||!fs.existsSync(receipt)||temps.length)process.exit(3)}`;
  const child = spawnSync(process.execPath, ['-e', script, path.join(__dirname, '..', BIN_DIR_NAME, 'nightly-receipt.js'), JSON.stringify(paths)], { encoding: 'utf8' });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
});

test('R11e2b-1 never removes a preexisting pointer temporary after exclusive allocation collision', (t) => {
  const { repo, env } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env });
  const initial = api.writeNightlyReceipt({ paths, runId: 'prior', receipt: receipt('prior') }); const priorPointer = fs.readFileSync(initial.lastRunPath);
  const script = `const crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'); crypto.randomBytes=()=>Buffer.alloc(12,0xaa); const api=require(process.argv[1]); const paths=JSON.parse(process.argv[2]); const temp=path.join(paths.root,'.last-run-'+process.pid+'-'+ 'aa'.repeat(12)+'.tmp'); fs.writeFileSync(temp,'foreign-temp'); try{api.writeNightlyReceipt({paths,runId:'collision',receipt:{schema:2,runId:'collision'}});process.exit(2)}catch(e){if(e.code!=='EEXIST'||fs.readFileSync(temp,'utf8')!=='foreign-temp'||!fs.existsSync(paths.receiptsDir+'/collision.json')||!fs.readFileSync(paths.lastRunPath).equals(Buffer.from(process.argv[3],'base64')))process.exit(3)}`;
  const child = spawnSync(process.execPath, ['-e', script, path.join(__dirname, '..', BIN_DIR_NAME, 'nightly-receipt.js'), JSON.stringify(paths), priorPointer.toString('base64')], { encoding: 'utf8' });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
});

test('R11e2b-1 hash-binds manifest source toolchain fields and reports time/log schema failures causally', (t) => {
  const { repo, env, root } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env });
  const log = path.join(root, 'phase.log'); fs.writeFileSync(log, 'phase evidence\n', { mode: 0o600 });
  const manifest = path.join(root, 'manifest.json'); fs.writeFileSync(manifest, JSON.stringify({ source: toolchain() }), { mode: 0o600 });
  const expected = toolchain();
  for (const [field, value] of Object.entries({ nodeVersion: 'v99', playwrightVersion: '9.9.9', cliHash: 'f'.repeat(64), configHash: 'e'.repeat(64), packageJsonHash: 'd'.repeat(64) })) {
    const runId = `tool-${field}`; const source = { ...toolchain(), [field]: value };
    fs.writeFileSync(manifest, JSON.stringify({ source }), { mode: 0o600 });
    const stored = api.writeNightlyReceipt({ paths, runId, receipt: passingReceipt(runId, log, manifest) });
    const result = api.validateNightlyReceipt({ paths, receiptPath: stored.receiptPath, expectedHeadOid: 'd'.repeat(40), expectedSourceTree: 'e'.repeat(40), expectedToolchain: expected, now: 2_000 });
    assert.equal(result.ok, false); assert.match(result.errors.join('\n'), new RegExp(`browser toolchain ${field} does not match`));
  }
  fs.writeFileSync(manifest, JSON.stringify({ source: toolchain() }), { mode: 0o600 });
  const stale = api.writeNightlyReceipt({ paths, runId: 'stale', receipt: passingReceipt('stale', log, manifest) });
  const staleResult = api.validateNightlyReceipt({ paths, receiptPath: stale.receiptPath, expectedHeadOid: 'd'.repeat(40), expectedSourceTree: 'e'.repeat(40), expectedToolchain: expected, now: 1_000 + api.MAX_AGE_MS + 1 });
  assert.match(staleResult.errors.join('\n'), /run window/i);
});

test('R11e2b-1 accepts one actual browser operator proof and rejects its independent identity, toolchain, log, and window mutations', async (t) => {
  const { repo, env, root } = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: repo, env }); const proof = await actualManifest(t);
  const log = path.join(root, 'phase.log'); fs.writeFileSync(log, 'external phase log\n', { mode: 0o600 });
  const source = proof.manifest.source; const start = proof.manifest.startedAtMs - 2; const finish = proof.manifest.finishedAtMs + 2;
  const base = (runId, overrides = {}) => ({ schema: 2, runId, headOid: source.headOid, sourceTree: source.sourceTree, tier: 'full', startedAtMs: start, finishedAtMs: finish, verdict: 'PASS', failures: [], toolchain: { nodeVersion: source.nodeVersion, playwrightVersion: source.playwrightVersion, cliHash: source.cliHash, configHash: source.configHash, packageJsonHash: source.packageJsonHash }, phases: [
    { name: 'node', verdict: 'PASS', startedAtMs: start, finishedAtMs: proof.manifest.startedAtMs, logPath: log, logSha256: sha(log) },
    { name: 'rendering-non-soak', verdict: 'PASS', startedAtMs: proof.manifest.startedAtMs, finishedAtMs: finish, logPath: log, logSha256: sha(log) },
  ], browserRelease: { manifestPath: proof.manifestPath, manifestSha256: sha(proof.manifestPath) }, ...overrides });
  const expected = { nodeVersion: source.nodeVersion, playwrightVersion: source.playwrightVersion, cliHash: source.cliHash, configHash: source.configHash, packageJsonHash: source.packageJsonHash };
  const positive = api.writeNightlyReceipt({ paths, runId: 'actual-positive', receipt: base('actual-positive') });
  assert.equal(api.validateNightlyReceipt({ paths, receiptPath: positive.receiptPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: expected, now: finish }).ok, true);
  assert.equal(api.validateNightlyReceipt({ paths, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: expected, now: finish }).ok, true, 'default pointer resolves the hash-bound immutable receipt');
  const boundary = api.writeNightlyReceipt({ paths, runId: 'actual-age-boundary', receipt: base('actual-age-boundary', { startedAtMs: 0, finishedAtMs: finish }) });
  assert.equal(api.validateNightlyReceipt({ paths, receiptPath: boundary.receiptPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: expected, now: api.MAX_AGE_MS }).ok, true, 'exact age boundary is valid');
  assert.match(api.validateNightlyReceipt({ paths, receiptPath: boundary.receiptPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: expected, now: api.MAX_AGE_MS + 1 }).errors.join('\n'), /run window/i);
  const cases = [
    ['head', { headOid: 'f'.repeat(source.headOid.length) }, /source identity/i],
    ['tree', { sourceTree: 'f'.repeat(source.sourceTree.length) }, /source identity/i],
    ...Object.keys(expected).map((field) => [`tool-${field}`, { toolchain: { ...expected, [field]: field.endsWith('Hash') ? 'f'.repeat(64) : `${expected[field]}-other` } }, new RegExp(`toolchain ${field}`)]),
    ['window', { phases: base('x').phases.map((phase) => phase.name === 'rendering-non-soak' ? { ...phase, startedAtMs: proof.manifest.startedAtMs + 1 } : phase) }, /browser proof/i],
    ['log', { phases: base('x').phases.map((phase) => ({ ...phase, logSha256: '0'.repeat(64) })) }, /phase log/i],
    ['legacy', { schema: 1 }, /schema/i], ['fast', { tier: 'fast' }, /clean full pass/i], ['fail', { verdict: 'FAIL' }, /clean full pass/i], ['inconclusive', { verdict: 'INCONCLUSIVE' }, /clean full pass/i], ['failures', { failures: ['node'] }, /clean full pass/i],
    ['empty-phases', { phases: [] }, /phases/i], ['one-phase', { phases: [base('x').phases[0]] }, /phases/i], ['duplicate-phase', { phases: [base('x').phases[0], base('x').phases[0]] }, /phase|incomplete/i], ['unknown-phase', { phases: base('x').phases.map((p, i) => i ? { ...p, name: 'unknown' } : p) }, /phase/i], ['failed-phase', { phases: base('x').phases.map((p, i) => i ? { ...p, verdict: 'FAIL' } : p) }, /phase/i],
    ...[null, '1', -1, Number.MAX_SAFE_INTEGER + 1].map((startedAtMs, i) => [`bad-start-${i}`, { startedAtMs }, /run window/i]), ['reversed-run', { startedAtMs: finish, finishedAtMs: start }, /run window/i], ['future-run', { finishedAtMs: finish + 1 }, /run window/i], ['phase-escape', { phases: base('x').phases.map((p, i) => i ? p : { ...p, startedAtMs: start - 1 }) }, /phase window/i],
    ['old-inner', (() => { const r = base('x'); return { startedAtMs: r.startedAtMs + 1000, finishedAtMs: r.finishedAtMs + 1000, phases: r.phases.map((p) => ({ ...p, startedAtMs: p.startedAtMs + 1000, finishedAtMs: p.finishedAtMs + 1000 })) }; })(), /browser proof/i, finish + 1000],
  ];
  for (const [name, overrides, pattern, caseNow = finish] of cases) {
    const input = base(`actual-${name}`, overrides); const stored = api.writeNightlyReceipt({ paths, runId: `actual-${name}`, receipt: overrides.schema && overrides.schema !== 2 ? base(`actual-${name}`) : input });
    if (overrides.schema && overrides.schema !== 2) fs.writeFileSync(stored.receiptPath, JSON.stringify(input), { mode: 0o600 });
    const result = api.validateNightlyReceipt({ paths, receiptPath: stored.receiptPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: expected, now: caseNow });
    assert.equal(result.ok, false, name); assert.match(result.errors.join('\n'), pattern, name);
    if (name === 'old-inner') assert.doesNotMatch(result.errors.join('\n'), /run window|phase window/i, 'outer run and phase remain valid and fresh');
  }
  for (const [label, options, pattern] of [
    ['expected-head', { expectedHeadOid: 'f'.repeat(source.headOid.length) }, /identity/i], ['expected-tree', { expectedSourceTree: 'f'.repeat(source.sourceTree.length) }, /identity/i], ['expected-tools-null', { expectedToolchain: null }, /expected toolchain/i], ['expected-tools-empty', { expectedToolchain: {} }, /expected toolchain/i], ['now-nan', { now: Number.NaN }, /validation time/i], ['now-negative', { now: -1 }, /validation time/i], ['now-string', { now: 'now' }, /validation time/i],
  ]) { const result = api.validateNightlyReceipt({ paths, receiptPath: positive.receiptPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: expected, now: finish, ...options }); assert.equal(result.ok, false, label); assert.match(result.errors.join('\n'), pattern, label); }
  const integrity = api.writeNightlyReceipt({ paths, runId: 'actual-integrity', receipt: base('actual-integrity') });
  const checkStored = () => api.validateNightlyReceipt({ paths, expectedHeadOid: source.headOid,
    expectedSourceTree: source.sourceTree, expectedToolchain: expected, now: finish });
  const assertStoredPass = (label) => { const result = checkStored(); assert.equal(result.ok, true, `${label}: ${result.errors.join('; ')}`); };
  assertStoredPass('new integrity pointer is valid');
  const originalManifest = fs.readFileSync(proof.manifestPath); const originalPointer = fs.readFileSync(paths.lastRunPath);
  try {
    for (const field of Object.keys(expected)) {
      const changed = JSON.parse(originalManifest); changed.source[field] = field.endsWith('Hash') ? 'f'.repeat(64) : `${changed.source[field]}-changed`;
      fs.writeFileSync(proof.manifestPath, JSON.stringify(changed), { mode: 0o600 });
      const stored = api.writeNightlyReceipt({ paths, runId: `source-${field}`, receipt: base(`source-${field}`) });
      const result = api.validateNightlyReceipt({ paths, receiptPath: stored.receiptPath, expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: expected, now: finish });
      assert.equal(result.ok, false); assert.match(result.errors.join('\n'), new RegExp(`browser toolchain ${field}`));
      fs.writeFileSync(proof.manifestPath, originalManifest, { mode: 0o600 });
    }
  } finally { fs.writeFileSync(proof.manifestPath, originalManifest, { mode: 0o600 }); fs.writeFileSync(paths.lastRunPath, originalPointer, { mode: 0o600 }); }
  assertStoredPass('manifest and valid pointer restored after source mutations');
  const receiptBytes = fs.readFileSync(integrity.receiptPath);
  try {
    fs.appendFileSync(integrity.receiptPath, '\n');
    const result = checkStored(); assert.equal(result.ok, false); assert.match(result.errors.join('\n'), /pointer/i);
  } finally { fs.writeFileSync(integrity.receiptPath, receiptBytes, { mode: 0o600 }); }
  assertStoredPass('receipt bytes restored');
  const linkedReceipt = path.join(root, 'linked-receipt.json');
  fs.writeFileSync(linkedReceipt, receiptBytes, { mode: 0o600 });
  fs.unlinkSync(integrity.receiptPath);
  try {
    fs.symlinkSync(linkedReceipt, integrity.receiptPath);
    const result = checkStored(); assert.equal(result.ok, false); assert.match(result.errors.join('\n'), /pointer/i);
  } finally {
    fs.unlinkSync(integrity.receiptPath);
    fs.writeFileSync(integrity.receiptPath, receiptBytes, { mode: 0o600, flag: 'wx' });
  }
  assertStoredPass('receipt regular file restored');
  const logBytes = fs.readFileSync(log);
  try {
    fs.appendFileSync(log, 'changed');
    const result = checkStored(); assert.equal(result.ok, false); assert.match(result.errors.join('\n'), /phase log/i);
  } finally { fs.writeFileSync(log, logBytes, { mode: 0o600 }); }
  assertStoredPass('log bytes restored');
  const linkedLog = path.join(root, 'linked-log'); fs.writeFileSync(linkedLog, logBytes, { mode: 0o600 });
  fs.unlinkSync(log);
  try {
    fs.symlinkSync(linkedLog, log);
    const result = checkStored(); assert.equal(result.ok, false); assert.match(result.errors.join('\n'), /phase log/i);
  } finally { fs.unlinkSync(log); fs.writeFileSync(log, logBytes, { mode: 0o600, flag: 'wx' }); }
  assertStoredPass('log regular file restored');
  fs.unlinkSync(paths.lastRunPath);
  try {
    const missing = checkStored(); assert.equal(missing.ok, false); assert.match(missing.errors.join('\n'), /pointer/i);
    fs.writeFileSync(paths.lastRunPath, '{broken', { mode: 0o600, flag: 'wx' });
    const corrupt = checkStored(); assert.equal(corrupt.ok, false); assert.match(corrupt.errors.join('\n'), /pointer/i);
  } finally { fs.writeFileSync(paths.lastRunPath, originalPointer, { mode: 0o600 }); }
  assertStoredPass('pointer restored');
});
