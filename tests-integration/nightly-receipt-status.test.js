'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const { execFileSync, spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const crypto = require('node:crypto');
const api = require('../tools/nightly-receipt');
const { inspectReleaseSource, runBrowserRelease } = require('../tools/test-browser-release');
const { ReleaseCompletionReporter } = require('../packages/ctm/tests/rendering/helpers/release-completion-reporter');
const { copyFixtureClosure } = require('../tests/helpers/fixture-tree');
// The repository's entry-script directory NAME, from the tree's own resolver ('bin' here, 'tools'
// in the memda-oss export): the fixture lays out `<fixture>/<BIN_DIR_NAME>/...`, so the copied CLI
// finds its siblings in either layout.
const { binDirName } = require('../packages/shared/repo-root.js');
const BIN_DIR_NAME = binDirName(__dirname);
const REPO = path.join(__dirname, '..');
// The fseventsd-runaway recurrence contract:
// the fixture copies only the relative-require closure of the CLI it
// spawns -- never all 1,031 files of tools. And every fixture `git` command disarms auto gc and auto
// maintenance on its own command line, with the fixture repo's local config as the same disarm for
// child processes: `git commit` otherwise spawns a DETACHED `git maintenance run --auto --quiet
// --detach` child (ppid 1, `git repack -d -l --cruft ... --write-midx`) that keeps writing
// `.git/objects/info/packs` and `.git/info/refs` after the test returns -- exactly the writer that
// made the world teardown `fs.rmSync` fail with ENOTEMPTY (same disarm as
// tests-integration/release-repair-policy.test.js and test-gate-red-attribution.test.js:77-81).
const FIXTURE_TREE_ENTRIES = [`${BIN_DIR_NAME}/nightly-receipt-status.js`];
function git(root, args) { return execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', root, ...args], { encoding: 'utf8', env: sanitizedGitEnv() }).trim(); }
function fixture(t) {
  const worldRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-status-')); t.after(() => fs.rmSync(worldRoot, { recursive: true, force: true }));
  const root = path.join(worldRoot, 'repo'); fs.mkdirSync(root);
  copyFixtureClosure({ sourceRoot: REPO, destRoot: root, entries: FIXTURE_TREE_ENTRIES });
  const project = path.join(root, 'packages', 'ctm'); fs.mkdirSync(path.join(project, 'tests', 'rendering'), { recursive: true }); fs.mkdirSync(path.join(project, 'node_modules', 'playwright'), { recursive: true });
  fs.writeFileSync(path.join(project, 'tests', 'rendering', 'playwright.config.js'), 'module.exports = {};\n'); fs.writeFileSync(path.join(project, 'node_modules', 'playwright', 'package.json'), JSON.stringify({ name: 'playwright', version: '1.0.0', bin: 'cli.js' })); fs.writeFileSync(path.join(project, 'node_modules', 'playwright', 'cli.js'), '// fixture\n');
  const home = path.join(worldRoot, 'home'); fs.mkdirSync(path.join(home, '.cache'), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(root, 'tracked'), 'x\n');
  // A fixture commit otherwise spawns a detached `git maintenance run --auto` writer that
  // keeps repacking .git/objects after teardown (ENOTEMPTY on .git/objects/info/packs);
  // disarm it repo-locally before the fixture makes any commit.
  git(root, ['init', '--quiet', '-b', 'main']); git(root, ['config', 'gc.auto', '0']); git(root, ['config', 'maintenance.auto', 'false']); git(root, ['config', 'user.email', 'x@example.test']); git(root, ['config', 'user.name', 'x']); git(root, ['add', '.']); git(root, ['commit', '--quiet', '-m', 'fixture']); return { root, home };
}
function run(world, args = []) { return spawnSync(process.execPath, [path.join(world.root, BIN_DIR_NAME, 'nightly-receipt-status.js'), ...args], { cwd: world.root, encoding: 'utf8', env: sanitizedGitEnv({ ...process.env, HOME: world.home }) }); }
test('status rejects legacy files and malformed arguments without a tracked fallback', (t) => { const world = fixture(t); const legacy = path.join(world.home, 'legacy.json'); fs.writeFileSync(legacy, JSON.stringify({ verdict: 'PASS' })); assert.notEqual(run(world, [legacy]).status, 0); for (const args of [['relative'], ['--bad'], [legacy, 'bad', 'extra']]) assert.notEqual(run(world, args).status, 0); assert.notEqual(run(world).status, 0); });
test('status reads a private external schema-2 FAIL receipt through the shared pointer', (t) => { const world = fixture(t); const api = require('../tools/nightly-receipt'); const paths = api.resolveNightlyPaths({ repoRoot: world.root, env: { HOME: world.home } }); const source = require('../tools/test-browser-release').inspectReleaseSource({ repoRoot: world.root }); const receipt = { schema: 2, runId: 'status-fail', headOid: source.headOid, sourceTree: source.sourceTree, toolchain: { nodeVersion: source.nodeVersion, playwrightVersion: source.playwrightVersion, cliHash: source.cliHash, configHash: source.configHash, packageJsonHash: source.packageJsonHash }, tier: 'full', verdict: 'FAIL', failures: ['controlled'], phases: [] }; api.writeNightlyReceipt({ paths, runId: receipt.runId, receipt }); const result = run(world); assert.notEqual(result.status, 0); assert.match(result.stdout, /verdict=FAIL/); assert.match(result.stdout, /evidence=/); });

// The nightly runs in its own worktree (tools/nightly-gate.sh:70), so a dirty main
// checkout does not touch the receipt -- the status tool must still read the last receipt and
// say that freshness against this checkout was not judged, instead of reporting it as missing.
test('status reads the last receipt on a dirty checkout and states that freshness was not judged', (t) => {
  const world = fixture(t);
  const paths = api.resolveNightlyPaths({ repoRoot: world.root, env: { HOME: world.home } });
  const source = inspectReleaseSource({ repoRoot: world.root });
  const receipt = { schema: 2, runId: 'status-dirty', headOid: source.headOid, sourceTree: source.sourceTree, toolchain: {}, tier: 'full', verdict: 'FAIL', failures: ['controlled'], phases: [] };
  const written = api.writeNightlyReceipt({ paths, runId: receipt.runId, receipt });
  fs.writeFileSync(path.join(world.root, 'untracked-dirty'), 'x\n');

  const result = run(world);
  assert.equal(result.status, 1, 'an unjudged freshness is still a non-zero verdict');
  assert.ok(result.stdout.includes(`[nightly-receipt] unjudged verdict=FAIL head=${source.headOid} evidence=${written.receiptPath} `), result.stdout);
  assert.match(result.stdout, /\(freshness against this checkout not judged\)/);
  assert.match(result.stdout, /\[nightly-health\] state=/);
  assert.doesNotMatch(result.stdout, /verdict=missing/, 'the receipt exists and must not be reported missing');
  assert.doesNotMatch(result.stderr, /\n\s+at /, 'the dirty checkout is a verdict, not a crash');

  // The caller-supplied receipt path is honoured, and an expected commit cannot be judged
  // against an uninspectable checkout -- the exit code stays non-zero either way.
  for (const args of [[written.receiptPath], [written.receiptPath, source.headOid]]) {
    const explicit = run(world, args);
    assert.equal(explicit.status, 1, explicit.stdout + explicit.stderr);
    assert.ok(explicit.stdout.includes(`unjudged verdict=FAIL head=${source.headOid} evidence=${written.receiptPath} `), explicit.stdout);
    assert.match(explicit.stdout, /\(freshness against this checkout not judged\)/);
  }
});

test('status on a dirty checkout with no receipt reports missing without throwing', (t) => {
  const world = fixture(t);
  fs.writeFileSync(path.join(world.root, 'untracked-dirty'), 'x\n');
  const result = run(world);
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes('[nightly-receipt] unjudged verdict=missing head=unknown evidence=missing '), result.stdout);
  assert.match(result.stdout, /\(freshness against this checkout not judged\)/);
  assert.match(result.stdout, /\[nightly-health\] state=/);
  assert.doesNotMatch(result.stderr, /\n\s+at /, 'no receipt is a verdict, not a crash');
});

// While the host load holds the night back, the health line says so -- the load
// it saw, the CPUs it compared against, and since when -- instead of reading as a plain "live".
test('health line names a host-busy deferral with its load and start time, and stays quiet about it otherwise', (t) => {
  const world = fixture(t);
  const paths = api.resolveNightlyPaths({ repoRoot: world.root, env: { HOME: world.home } });
  const healthPath = path.join(paths.root, 'health.json');
  const clock = (ms) => { const at = new Date(ms); return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`; };
  const atMs = Date.now() - 5 * 60000;
  const sinceMs = atMs - 45 * 60000;
  const write = (health) => fs.writeFileSync(healthPath, JSON.stringify({ schema: 1, atMs, state: 'stale', detail: 'no nightly receipt yet', runId: null, ...health }), { mode: 0o600 });

  write({ deferred: { sinceMs, load1: 69.87, ncpu: 16 } });
  const deferred = run(world);
  assert.equal(deferred.status, 1, 'receipt validity still owns the exit code');
  assert.match(deferred.stdout, new RegExp(`\\[nightly-health\\] state=stale age=5m scheduler live deferred \\(host busy: load 69\\.9 on 16 CPUs since ${clock(sinceMs)}\\)`));

  write({});
  assert.doesNotMatch(run(world).stdout, /deferred/);

  // A silent scheduler has a louder line of its own and does not also print the deferral.
  fs.writeFileSync(healthPath, JSON.stringify({ schema: 1, atMs: Date.now() - 3 * 3600000, state: 'stale', detail: 'no nightly receipt yet', runId: null, deferred: { sinceMs, load1: 69.87, ncpu: 16 } }), { mode: 0o600 });
  const silent = run(world);
  assert.match(silent.stdout, /\[nightly-health\] state=stale age=3h0m scheduler silent/);
  assert.doesNotMatch(silent.stdout, /deferred/);
});

test('status accepts actual controlled full proof and rejects independent identity, time, and source failures', async (t) => {
  const world = fixture(t);
  const source = inspectReleaseSource({ repoRoot: world.root });
  const paths = api.resolveNightlyPaths({ repoRoot: world.root, env: { HOME: world.home } });
  const artifactRoot = path.join(world.home, 'controlled-browser');
  const log = path.join(world.home, 'phase.log'); fs.writeFileSync(log, 'controlled phase\n', { mode: 0o600 });
  const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const startedAtMs = Date.now();
  const execute = async (_command, args, options) => {
    const report = { config: { rootDir: source.testRoot }, errors: [], suites: [{ specs: [{
      id: 'status-case', file: 'case.spec.js', title: 'controlled status case', line: 1, column: 1,
      tests: [{ projectName: 'full', projectId: 'full', expectedStatus: 'passed', results: [{ status: 'passed', retry: 0, errors: [] }] }],
    }], suites: [] }] };
    fs.writeFileSync(options.outputFile, JSON.stringify(report));
    if (!args.includes('--list')) {
      const context = JSON.parse(options.env.CTM_BROWSER_RELEASE_REPORTER_CONTEXT);
      const item = { id: 'status-case', parent: { project: () => ({ name: 'full' }) } };
      const reporter = new ReleaseCompletionReporter(context);
      reporter.onBegin({ rootDir: source.testRoot }, { allTests: () => [item] });
      reporter.onTestEnd(item, { status: 'passed', retry: 0 }); reporter.onEnd({ status: 'passed' }); reporter.onExit();
    }
    return { error: null, signal: null, code: 0 };
  };
  const proof = await runBrowserRelease({ artifactRoot, reservation: { processRegistries: [] }, inspectSource: () => source, execute });
  assert.equal(proof.ok, true, proof.errors.join('; '));
  const finishedAtMs = Date.now();
  const original = { schema: 2, runId: 'status-positive', headOid: source.headOid, sourceTree: source.sourceTree,
    toolchain: Object.fromEntries(api.TOOLCHAIN_FIELDS.map(field => [field, source[field]])),
    tier: 'full', verdict: 'PASS', failures: [], startedAtMs, finishedAtMs,
    phases: api.REQUIRED_PHASES.map(name => ({ name, verdict: 'PASS', startedAtMs, finishedAtMs, logPath: log, logSha256: sha(log) })),
    browserRelease: { manifestPath: proof.manifestPath, manifestSha256: sha(proof.manifestPath) } };
  const written = api.writeNightlyReceipt({ paths, runId: original.runId, receipt: original });
  for (const args of [[], [written.receiptPath], [written.receiptPath, source.headOid]]) {
    const result = run(world, args); assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /fresh verdict=PASS/);
  }
  assert.notEqual(run(world, [written.receiptPath, 'f'.repeat(40)]).status, 0);
  const mutations = [
    { verdict: 'FAIL' }, { verdict: 'INCONCLUSIVE' }, { tier: 'fast' },
    { headOid: 'f'.repeat(40) }, { sourceTree: 'f'.repeat(40) },
    { startedAtMs: Date.now() - 37 * 3600000 }, { finishedAtMs: Date.now() + 3600000 },
    { toolchain: { ...original.toolchain, cliHash: 'f'.repeat(64) } },
    { phases: [original.phases[0]] }, { failures: ['controlled failure'] },
  ];
  for (const [index, mutation] of mutations.entries()) {
    const receipt = { ...original, ...mutation, runId: `status-negative-${index}` };
    api.writeNightlyReceipt({ paths, runId: receipt.runId, receipt });
    const result = run(world); assert.notEqual(result.status, 0, JSON.stringify({ mutation, ...result }));
    assert.match(result.stdout, /stale/, result.stdout + result.stderr);
  }
  api.writeNightlyReceipt({ paths, runId: 'status-restored', receipt: { ...original, runId: 'status-restored' } });
  fs.writeFileSync(path.join(world.root, 'tracked'), 'changed\n');
  const dirty = run(world); assert.notEqual(dirty.status, 0); assert.match(dirty.stderr, /clean source worktree/);
});

// Fixture Git maintenance: a fixture `git commit` spawns a detached
// `git maintenance run --auto` child that keeps repacking the fixture's .git/objects after
// the test has finished with the directory -- the landing queue lost that race as ENOTEMPTY
// on .git/objects/info/packs. The fixture disarms it with a repo-local `maintenance.auto
// false`; this proves the real command spawns no such child (a config mirror could not).
test('fixture Git commits spawn no automatic `git maintenance run` child', (t) => {
  const world = fixture(t);
  const tracePath = path.join(path.dirname(world.root), 'git-trace2.jsonl');
  fs.appendFileSync(path.join(world.root, 'tracked'), 'next\n');
  execFileSync('git', ['-C', world.root, 'commit', '--quiet', '-am', 'next'], {
    encoding: 'utf8', env: { ...sanitizedGitEnv(), GIT_TRACE2_EVENT: tracePath },
  });
  const events = fs.readFileSync(tracePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const maintenance = events.filter((event) => event.event === 'child_start'
    && Array.isArray(event.argv) && event.argv.includes('maintenance') && event.argv.includes('run'));
  assert.deepEqual(maintenance, [], `a fixture commit must not spawn a background maintenance writer: ${JSON.stringify(maintenance)}`);
});
