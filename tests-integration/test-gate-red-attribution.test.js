'use strict';

// The red-attribution contract: a fixture repo with three commits
// (x red at the merge base, red on
// the branch under test, fixed on main) proves the reconcile path end to end through
// the REAL runProjectTestFiles pipeline -- no manual digest arithmetic. The
// fixture runs the suite for real while checked out on `main` (after the fix)
// so the cache records a genuine PASS row at main's real digest, then checks
// out the branch under test (HEAD, still red) and runs again: that second
// run is what this file asserts against.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { sanitizedGitEnv } = require('../tools/git-test-env');
// The fseventsd event-table overflow contract: every fixture
// family in this file (and the migrated section's own root) reuses its root name per run.
const { acquireStableTempRoot } = require('../tests/helpers/stable-temp-root');

const { attributeRedFailures, annotateCacheEligibility } = require('../tools/test-runner-adapter');
const graphLib = require('../tools/test-impact-graph');
const digestLib = require('../tools/test-input-digest');
const REPO_ROOT = path.resolve(__dirname, '..');
const { binDirName } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
const { requireClosure } = require('../tests/helpers/fixture-tree');
// The directories the fixture copies are the layout's own: this tree's entry-script directory, the
// layout-table directory that holds the copied runner's own helpers, and the shared package. The CTM
// project directory is where its node_modules link belongs.
const REPO_BIN_DIR = binDirName(__dirname);
const REPO_LIB_DIR = path.relative(REPO_ROOT, path.dirname(require.resolve('../tools/lib/lint-mask.js')));
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const SHARED_DIR = projectDirs(REPO_ROOT)['shared-storage'];
// The copied runner's relative-require closure also reaches files OUTSIDE those three directories, and
// the fixture world must carry them too: tools/lib-test-env.js lazily loads the SHIPPED
// packages/ctm/lib/tier-constants.js and tools/test-process-launcher.js reads it through
// fileTimeoutMsFor when it spawns a test file, so a world without it dies with MODULE_NOT_FOUND before
// any test runs. The list is COMPUTED from the closure rather than hand-listed, so a later escaping
// require cannot silently re-break the fixture world.
const COPIED_DIRS = [REPO_BIN_DIR, REPO_LIB_DIR, SHARED_DIR];
const RUNNER_ENTRIES = [`${REPO_BIN_DIR}/test-runner-adapter.js`];
const ESCAPING_RUNNER_FILES = requireClosure(REPO_ROOT, RUNNER_ENTRIES)
  .filter((rel) => !COPIED_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`)));

function copyOwnedRunner(root) {
  for (const dir of COPIED_DIRS) fs.cpSync(path.join(REPO_ROOT, dir), path.join(root, dir), { recursive: true });
  for (const rel of ESCAPING_RUNNER_FILES) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), target);
  }
  fs.mkdirSync(path.join(root, CTM_DIR), { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, CTM_DIR, 'node_modules'), path.join(root, CTM_DIR, 'node_modules'), 'dir');
  // Destination extra (kept): the OSS export hoists every workspace dependency to the repository
  // root, so the fixture's own `require`s resolve through this link, not through a package-local one.
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\nrun-*\nresult-*\ntimings-*\n.output\ncache\n');
  fs.writeFileSync(path.join(root, 'fixture-driver.cjs'), [
    "const path = require('node:path');",
    `const { runProjectTestFiles } = require('./${REPO_BIN_DIR}/test-runner-adapter');`,
    "const [runId, ...files] = process.argv.slice(2);",
    'runProjectTestFiles({ noBroker: true, project: "root", projectRoot: __dirname, repoRoot: __dirname,',
    ' files, concurrency: 1, attempts: 1, runRoot: path.join(__dirname, `run-${runId}`),',
    ' resultPath: path.join(__dirname, `result-${runId}.json`), timingsPath: path.join(__dirname, `timings-${runId}.json`),',
    ' baseEnv: { PATH: process.env.PATH }, quiet: false }).then(receipt => { process.exitCode = receipt.exitCode; })',
    '.catch(error => { console.error(error); process.exitCode = 3; });',
    '',
  ].join('\n'));
}

function helperAuthority(repoRoot) {
  const loaded = graphLib.loadOrBuildGraph(repoRoot, { roots: ['proj'], cachePath: path.join(repoRoot, '.graph-cache.json') });
  const graph = loaded.graph;
  graph.cacheSource = loaded.sourceAuthority;
  const blobShaOf = digestLib.blobShaMap(repoRoot);
  // The runner tooling lives in THIS tree's script directory, which the export renames (tools/ ->
  // tools/): spelled through REPO_BIN_DIR so the key matches where writeHelperTooling wrote, in both
  // layouts. A literal 'tools...' is file-relative, not repo-relative, to the export transform.
  const toolchainIdentity = { root: repoRoot, shas: {
    adapterSha: blobShaOf.get(`${REPO_BIN_DIR}/test-runner-adapter.js`),
    launcherSha: blobShaOf.get(`${REPO_BIN_DIR}/test-process-launcher.js`),
    envLibSha: blobShaOf.get(`${REPO_BIN_DIR}/lib-test-env.js`),
  } };
  for (const sha of Object.values(toolchainIdentity.shas)) assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(graph.cacheSource.root, repoRoot);
  assert.equal(graph.cacheSource.records.get('proj/tests/z.test.js').blobSha, blobShaOf.get('proj/tests/z.test.js'));
  return { graph, blobShaOf, toolchainIdentity };
}

function writeHelperTooling(repoRoot) {
  fs.mkdirSync(path.join(repoRoot, REPO_BIN_DIR), { recursive: true });
  for (const file of ['test-runner-adapter.js', 'test-process-launcher.js', 'lib-test-env.js']) {
    fs.writeFileSync(path.join(repoRoot, REPO_BIN_DIR, file), '// tracked helper-only tooling identity\n');
  }
}

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// repoRoot/
//   tests/x.test.js -- RED at the merge base, unchanged on `feature` (HEAD),
//                      FIXED via terminal JSON input on `main`.
//   tests/y.test.js -- GREEN at the merge base, broken only on `feature`
//                      (HEAD) -- an introduced failure, unrelated to `main`.
function buildFixtureRepo(t) {
  const { root, release } = acquireStableTempRoot('gate-red-attribution');
  const repoRoot = fs.realpathSync(root);
  t.after(() => release());
  const write = (rel, content) => {
    const abs = path.join(repoRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  copyOwnedRunner(repoRoot);
  const caseSource = name => `const input = require('../fixture-inputs/${name}.json');\nrequire('node:test')('${name}', () => { if (!input.pass) throw new Error('${name} fails'); });\n`;

  git(repoRoot, ['init', '-q', '-b', 'main']);
  git(repoRoot, ['config', 'user.email', 'test@example.com']);
  git(repoRoot, ['config', 'user.name', 'Test']);

  // base: x red, y green -- common ancestor of main and feature.
  write('tests/x.test.js', caseSource('x'));
  write('tests/y.test.js', caseSource('y'));
  write('fixture-inputs/x.json', '{"pass":false}\n');
  write('fixture-inputs/y.json', '{"pass":true}\n');
  git(repoRoot, ['add', '.']);
  git(repoRoot, ['commit', '-qm', 'base']);
  const mergeBaseSha = git(repoRoot, ['rev-parse', 'HEAD']);

  // feature (HEAD, the branch under test): x unchanged (still red -- same
  // digest as the base), y broken (introduced).
  git(repoRoot, ['checkout', '-qb', 'feature']);
  write('fixture-inputs/y.json', '{"pass":false}\n');
  git(repoRoot, ['add', '.']);
  git(repoRoot, ['commit', '-qm', 'feature: break y']);

  // main: x fixed (different content, passes) -- ahead of the merge base.
  git(repoRoot, ['checkout', '-q', 'main']);
  write('fixture-inputs/x.json', '{"pass":true}\n');
  git(repoRoot, ['add', '.']);
  git(repoRoot, ['commit', '-qm', 'main: fix x']);
  const mainSha = git(repoRoot, ['rev-parse', 'HEAD']);

  git(repoRoot, ['checkout', '-q', 'feature']);

  return { repoRoot, mergeBaseSha, mainSha };
}

function runSuite(repoRoot, files, { runId }) {
  const child = spawnSync(process.execPath, [path.join(repoRoot, 'fixture-driver.cjs'), runId, ...files], {
    cwd: repoRoot, env: { ...process.env, XDG_CACHE_HOME: path.join(repoRoot, 'cache'), NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: '' }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(child.error, undefined, child.stderr);
  assert.equal(child.signal, null, child.stderr);
  process.stdout.write(child.stdout);
  process.stderr.write(child.stderr);
  const result = JSON.parse(fs.readFileSync(path.join(repoRoot, `result-${runId}.json`), 'utf8'));
  for (const row of result.tests) {
    assert.equal(row.attempts.length, 1);
    assert.notEqual(row.verdict, 'CACHED');
    assert.equal(row.attempts[0].outputTruncated, false);
    const output = fs.readFileSync(row.attempts[0].outputPath, 'utf8');
    assert.match(output, /^# tests 1$/m);
    assert.match(output, /^# cancelled 0$/m);
    assert.match(output, /^# skipped 0$/m);
    assert.match(output, /^# todo 0$/m);
    assert.equal(row.attempts[0].cleanup.ok, true);
  }
  // The caller's raw log retains complete receipts before the owned world is removed.
  process.stdout.write(`FIXTURE_RECEIPT ${runId} numericExit=${child.status} ${JSON.stringify(result)}\n`);
  return { exitCode: child.status, result, stdout: child.stdout, stderr: child.stderr };
}

test('red attribution against a real three-commit fixture', async (t) => {
  const { repoRoot, mergeBaseSha, mainSha } = buildFixtureRepo(t);
  const cacheDir = path.join(repoRoot, 'cache');

  // Step 1: check out `main` (x fixed) for real and run it for real, so the
  // cache records a genuine PASS row at main's actual digest -- no manual
  // digest computation anywhere in this test.
  git(repoRoot, ['checkout', '-q', 'main']);
  const mainReceipt = await runSuite(repoRoot, ['tests/x.test.js'], { runId: 'main' });
  assert.equal(mainReceipt.exitCode, 0, 'x must pass for real on main so the cache holds a real PASS row for its digest');
  assert.equal(mainReceipt.result.tests[0].verdict, 'PASS');
  const cacheRoot = path.join(cacheDir, 'ctm-memda-test-results');
  const cachedRows = fs.readdirSync(cacheRoot, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .flatMap(entry => fs.readdirSync(path.join(cacheRoot, entry.name)).filter(file => file.endsWith('.json'))
      .map(file => JSON.parse(fs.readFileSync(path.join(cacheRoot, entry.name, file), 'utf8'))));
  assert.equal(cachedRows.length, 1, 'the real main execution must qualify exactly one cache row');
  assert.equal(cachedRows[0].verdict, 'PASS');
  assert.equal(cachedRows[0].receiptPath, path.join(repoRoot, 'result-main.json'));
  process.stdout.write(`FIXTURE_MAIN_CACHE ${JSON.stringify(cachedRows)}\n`);

  // Step 2: back to `feature` (HEAD) -- x is still red (unchanged since the
  // merge base), y is newly broken.
  git(repoRoot, ['checkout', '-q', 'feature']);
  const receipt = await runSuite(repoRoot, ['tests/x.test.js', 'tests/y.test.js'], { runId: 'head' });
  const captured = receipt.stdout;

  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.result.verdict, 'FAIL');
  const xRow = receipt.result.tests.find((row) => row.file === 'tests/x.test.js');
  const yRow = receipt.result.tests.find((row) => row.file === 'tests/y.test.js');
  assert.equal(xRow.verdict, 'FAIL');
  assert.equal(yRow.verdict, 'FAIL');

  // X is red at the merge base and at HEAD with equal digests (its
  // content never changed on `feature`) -- preExisting.sameDigest = true, and
  // the row's verdict stays FAIL (pre-existing is a diagnosis, never an
  // exemption).
  assert.deepEqual(xRow.preExisting, { tree: mergeBaseSha, sameDigest: true });
  assert.equal(xRow.verdict, 'FAIL');

  // Main holds a green row for a DIFFERING digest of x (the fix
  // commit) -- fixedOn names that commit.
  assert.equal(xRow.fixedOn, mainSha);

  // Y is green at the merge base (differing digest from HEAD, and no
  // FAIL row was ever recorded for the base digest) -- an introduced failure,
  // never counted as pre-existing.
  assert.equal(yRow.preExisting, undefined);
  assert.equal(yRow.fixedOn, undefined);

  // The runner's own summary line (not tools/test-gate.sh's VERDICT grep
  // target): introduced 1 (y), pre-existing 1 (x), 1 fixed on main.
  assert.match(captured, /\[run-hermetic\] FAIL \(introduced 1, pre-existing 1 — 1 fixed on main at [0-9a-f]{9}: merge main first\)/);

  // Even a real cached main PASS cannot authorize different historical JS.
  git(repoRoot, ['checkout', '-q', 'main']);
  fs.appendFileSync(path.join(repoRoot, 'tests/x.test.js'), '// changed executable source on main\n');
  git(repoRoot, ['add', 'tests/x.test.js']);
  git(repoRoot, ['commit', '-qm', 'main: change executable source']);
  const changedMain = await runSuite(repoRoot, ['tests/x.test.js'], { runId: 'changed-main-js' });
  assert.equal(changedMain.exitCode, 0);
  git(repoRoot, ['checkout', '-q', 'feature']);
  const unknownMain = await runSuite(repoRoot, ['tests/x.test.js'], { runId: 'unknown-main-js' });
  assert.equal(unknownMain.exitCode, 1);
  assert.deepEqual(unknownMain.result.tests[0].preExisting, { tree: mergeBaseSha, sameDigest: true });
  assert.equal(unknownMain.result.tests[0].fixedOn, undefined, 'current parsed JS cannot authorize historical-main executable changes');

  // Current parsed JS must not authorize different executable bytes at base.
  fs.appendFileSync(path.join(repoRoot, 'tests/x.test.js'), '// changed executable source on feature\n');
  git(repoRoot, ['add', 'tests/x.test.js']);
  git(repoRoot, ['commit', '-qm', 'feature: change executable source']);
  const changed = await runSuite(repoRoot, ['tests/x.test.js'], { runId: 'changed-js' });
  assert.equal(changed.exitCode, 1);
  assert.equal(changed.result.tests[0].verdict, 'FAIL');
  assert.equal(changed.result.tests[0].preExisting, undefined);
  assert.equal(changed.result.tests[0].fixedOn, undefined);
});

test('attribution is a silent no-op when `main` does not resolve (a repo with no main branch at all)', async (t) => {
  const { root, release } = acquireStableTempRoot('gate-red-attribution-nomain');
  const repoRoot = fs.realpathSync(root);
  t.after(() => release());
  copyOwnedRunner(repoRoot);
  git(repoRoot, ['init', '-q', '-b', 'trunk']);
  git(repoRoot, ['config', 'user.email', 'test@example.com']);
  git(repoRoot, ['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'tests', 'x.test.js'), "require('node:test')('x', () => { throw new Error('fails'); });\n");
  git(repoRoot, ['add', '.']);
  git(repoRoot, ['commit', '-qm', 'only commit, no main branch exists']);

  const receipt = await runSuite(repoRoot, ['tests/x.test.js'], { runId: 'nomain' });
  assert.equal(receipt.exitCode, 1);
  const row = receipt.result.tests.find((r) => r.file === 'tests/x.test.js');
  assert.equal(row.verdict, 'FAIL');
  assert.equal(row.preExisting, undefined, 'no main branch to resolve -- attribution must be a silent no-op, never a crash');
  assert.equal(row.fixedOn, undefined);
});

// Fixture Git maintenance: a fixture `git commit` spawns
// `git maintenance run --auto --quiet --detach`, and that detached child keeps
// writing under the fixture's .git after the test is done with it -- the
// landing queue lost that race as ENOTEMPTY on .git/objects/info/packs. Every
// fixture git() call therefore disarms auto gc and auto maintenance, and this
// test proves the flags are EFFECTIVE on the real command line: the fixture's
// own local config is deliberately left holding the aggressive values.
test('fixture Git commands disable automatic maintenance and auto gc', (t) => {
  const { root, release } = acquireStableTempRoot('gate-red-maintenance');
  const repoRoot = fs.realpathSync(root);
  t.after(() => release());
  git(repoRoot, ['init', '-q', '-b', 'main']);
  git(repoRoot, ['config', 'user.email', 'test@example.com']);
  git(repoRoot, ['config', 'user.name', 'Test']);
  git(repoRoot, ['config', '--local', 'gc.auto', '1']);
  git(repoRoot, ['config', '--local', 'maintenance.auto', 'true']);
  assert.equal(git(repoRoot, ['config', '--get', 'gc.auto']), '0', 'the helper must disarm auto gc on the fixture command line');
  assert.equal(git(repoRoot, ['config', '--get', 'maintenance.auto']), 'false', 'the helper must disarm auto maintenance on the fixture command line');
  // The local file still holds what the fixture wrote, so the two effective
  // values above can only come from the helper's own -c flags.
  assert.equal(git(repoRoot, ['config', '--local', '--get', 'gc.auto']), '1');
  assert.equal(git(repoRoot, ['config', '--local', '--get', 'maintenance.auto']), 'true');
});

// A digest built from a manifest with an
// empty file/closure blob sha is content-blind -- two content-blind digests
// can compare equal even when the underlying (unknown) content differs, which
// would wrongly label a genuinely introduced failure pre-existing. This test
// calls attributeRedFailures directly (the same direct-fixture style as
// tests/test-runner-adapter.test.js's equivalent test) against a repo whose
// failing test's closure includes a gitignored dependency -- exactly the
// own unknown-blob case -- and asserts the row gets neither field.
test('a failing test whose closure includes a gitignored dependency gets neither preExisting nor fixedOn', () => {
  const { root, release } = acquireStableTempRoot('gate-red-attribution-unknown-blob');
  const repoRoot = fs.realpathSync(root);
  const projectRoot = path.join(repoRoot, 'proj');
  try {
    const write = (rel, content) => {
      const abs = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    };
    write('proj/tests/z.test.js', "require('node:test')('z', () => { require('../lib/helper'); throw new Error('z fails'); });\n");
    write('proj/lib/helper.js', "module.exports = require('./ignored');\n");
    write('proj/lib/ignored.js', 'module.exports = 1;\n');
    write('.gitignore', 'proj/lib/ignored.js\n');
    writeHelperTooling(repoRoot);
    git(repoRoot, ['init', '-q', '-b', 'main']);
    git(repoRoot, ['config', 'user.email', 'test@example.com']);
    git(repoRoot, ['config', 'user.name', 'Test']);
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '-qm', 'z fails, closure includes a gitignored dependency']);

    const { graph, blobShaOf, toolchainIdentity } = helperAuthority(repoRoot);
    const fileSpecs = [{ file: path.join(projectRoot, 'tests', 'z.test.js'), resources: ['pure'] }];
    annotateCacheEligibility(fileSpecs, {
      projectRoot, repoRoot, project: 'root', graph, blobShaOf, toolchainIdentity,
      quarantinedFiles: new Set(), flakyFile: path.join(repoRoot, 'no-such-ledger.jsonl'), fileTimeoutFn: () => 60_000,
    });
    // Sanity: this closure member is exactly the unknown-blob case.
    assert.equal(fileSpecs[0].cache.eligible, false);
    assert.equal(fileSpecs[0].cache.reason, 'unknown-blob');

    const result = { tests: [{ file: 'tests/z.test.js', verdict: 'FAIL', attempts: [{ verdict: 'FAIL' }] }] };
    attributeRedFailures(result, {
      fileSpecs, graph, blobShaOf, repoRoot, projectRoot, project: 'root', fileTimeoutFn: () => 60_000, toolchainIdentity,
    });
    const row = result.tests[0];
    assert.equal(row.preExisting, undefined, 'a content-blind digest must never be read as "same content"');
    assert.equal(row.fixedOn, undefined);
  } finally {
    release();
  }
});

test('a failing test whose terminal source read is gitignored is cache-ineligible and never attributed', () => {
  const { root, release } = acquireStableTempRoot('gate-red-attribution-source-read-unknown-blob');
  const repoRoot = fs.realpathSync(root);
  const projectRoot = path.join(repoRoot, 'proj');
  try {
    const write = (rel, content) => {
      const abs = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    };
    write('proj/tests/z.test.js', [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.readFileSync(path.join(__dirname, '..', 'lib', 'ignored.js'), 'utf8');",
      "require('node:test')('z', () => { throw new Error('z fails'); });",
      '',
    ].join('\n'));
    write('proj/lib/ignored.js', 'module.exports = 1;\n');
    write('.gitignore', 'proj/lib/ignored.js\n');
    writeHelperTooling(repoRoot);
    git(repoRoot, ['init', '-q', '-b', 'main']);
    git(repoRoot, ['config', 'user.email', 'test@example.com']);
    git(repoRoot, ['config', 'user.name', 'Test']);
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '-qm', 'z fails and reads gitignored source as text']);

    const { graph, blobShaOf, toolchainIdentity } = helperAuthority(repoRoot);
    assert.ok(graph.readEdges.get('proj/tests/z.test.js').has('proj/lib/ignored.js'), 'the ignored source target remains a terminal graph read edge');
    assert.equal(blobShaOf.has('proj/lib/ignored.js'), false, 'the ignored source target has no content blob');
    const fileSpecs = [{ file: path.join(projectRoot, 'tests', 'z.test.js'), resources: ['pure'] }];
    annotateCacheEligibility(fileSpecs, {
      projectRoot, repoRoot, project: 'root', graph, blobShaOf, toolchainIdentity,
      quarantinedFiles: new Set(), flakyFile: path.join(repoRoot, 'no-such-ledger.jsonl'), fileTimeoutFn: () => 60_000,
    });
    assert.equal(fileSpecs[0].cache.eligible, false);
    assert.equal(fileSpecs[0].cache.reason, 'unknown-blob');

    const result = { tests: [{ file: 'tests/z.test.js', verdict: 'FAIL', attempts: [{ verdict: 'FAIL' }] }] };
    attributeRedFailures(result, {
      fileSpecs, graph, blobShaOf, repoRoot, projectRoot, project: 'root', fileTimeoutFn: () => 60_000, toolchainIdentity,
    });
    assert.equal(result.tests[0].preExisting, undefined);
    assert.equal(result.tests[0].fixedOn, undefined);
  } finally {
    release();
  }
});

test('a failing test with an undeclared product-source read is cache-ineligible and never attributed', () => {
  const { root, release } = acquireStableTempRoot('gate-red-attribution-undeclared-read');
  const repoRoot = fs.realpathSync(root);
  const projectRoot = path.join(repoRoot, 'proj');
  try {
    const write = (rel, content) => {
      const abs = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    };
    write('proj/tests/z.test.js', [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const name = 'a';",
      "fs.readFileSync(path.join(__dirname, '..', 'lib', name + '.js'), 'utf8');",
      "require('node:test')('z', () => { throw new Error('z fails'); });",
      '',
    ].join('\n'));
    write('proj/lib/a.js', 'module.exports = 1;\n');
    writeHelperTooling(repoRoot);
    git(repoRoot, ['init', '-q', '-b', 'main']);
    git(repoRoot, ['config', 'user.email', 'test@example.com']);
    git(repoRoot, ['config', 'user.name', 'Test']);
    git(repoRoot, ['add', '.']);
    git(repoRoot, ['commit', '-qm', 'z fails and reads computed source path']);

    const { graph, blobShaOf, toolchainIdentity } = helperAuthority(repoRoot);
    const fileSpecs = [{ file: path.join(projectRoot, 'tests', 'z.test.js'), resources: ['pure'] }];
    const original = process.stdout.write;
    let captured = '';
    process.stdout.write = (chunk) => { captured += String(chunk); return true; };
    try {
      annotateCacheEligibility(fileSpecs, {
        projectRoot, repoRoot, project: 'root', graph, blobShaOf, toolchainIdentity,
        quarantinedFiles: new Set(), flakyFile: path.join(repoRoot, 'no-such-ledger.jsonl'), fileTimeoutFn: () => 60_000,
      });
    } finally {
      process.stdout.write = original;
    }
    assert.equal(fileSpecs[0].cache.eligible, false);
    assert.equal(fileSpecs[0].cache.reason, 'undeclared-source-read');
    assert.match(captured, /uncached: undeclared source read proj\/tests\/z\.test\.js:4/);

    const result = { tests: [{ file: 'tests/z.test.js', verdict: 'FAIL', attempts: [{ verdict: 'FAIL' }] }] };
    attributeRedFailures(result, {
      fileSpecs, graph, blobShaOf, repoRoot, projectRoot, project: 'root', fileTimeoutFn: () => 60_000, toolchainIdentity,
    });
    assert.equal(result.tests[0].preExisting, undefined);
    assert.equal(result.tests[0].fixedOn, undefined);
  } finally {
    release();
  }
});

// ---------------------------------------------------------------------------
// The clock-and-load-independent tests and the signal-witness work
// (tools/signal-witness.pl against real processes). Every wait is on a
// record line, a child pid, a process exit or the stdout EOF -- never a sleep
// or an elapsed-time bound.
// ---------------------------------------------------------------------------
const { spawn, execFileSync } = require('node:child_process');
const { waitFor } = require('../tools/wait-for');

const WITNESS = path.join(REPO_ROOT, 'tools', 'signal-witness.pl');

function readRecord(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function childrenOf(pid) {
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  } catch (error) {
    if (error.status === 1) return []; // pgrep: no match
    throw error;
  }
}

// The command line of a live pid (argv, as ps prints it), or '' once the pid is
// gone.
function commandOf(pid) {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch (error) {
    if (error.status === 1) return ''; // ps: no such process
    throw error;
  }
}

// Spawns the witness detached (its own process group, so the witness is the
// group leader and a group kill reaches exactly it and its child) and kills
// that whole group in t.after.
function startWitness(t, command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-witness-'));
  const record = path.join(dir, 'phase.signals.jsonl');
  const proc = spawn('/usr/bin/perl', [WITNESS, '--record', record, '--', ...command], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const state = { stdout: '', stderr: '', exit: null };
  proc.stdout.on('data', (chunk) => { state.stdout += chunk; });
  proc.stderr.on('data', (chunk) => { state.stderr += chunk; });
  proc.on('close', (code, signal) => { state.exit = { code, signal }; });
  const tracked = new Set();
  t.after(() => {
    for (const pid of tracked) if (alive(pid)) process.kill(pid, 'SIGKILL');
    if (state.exit === null) {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    proc, record, dir, state, track: (pid) => tracked.add(pid),
    // The witness forks the command first and its childless sentinel
    // after it, so the command is always the LOWER of the two pids.
    child: async () => {
      const pids = await waitFor(() => { const found = childrenOf(proc.pid); return found.length ? found : null; }, { label: 'witness children started' });
      const pid = Math.min(...pids);
      tracked.add(pid);
      return pid;
    },
    // Two children prove both group members exist -- a group send that goes out
    // before the sentinel is forked reaches the witness alone, and is recorded
    // from its own (soon overwritten) siginfo slot, not the sentinel's.
    group: async () => {
      const pids = await waitFor(() => { const found = childrenOf(proc.pid); return found.length >= 2 ? found : null; }, { label: 'witness command and sentinel started' });
      const pid = Math.min(...pids);
      tracked.add(pid);
      return pid;
    },
    exited: () => waitFor(() => state.exit, { label: 'witness exit' }),
  };
}

test('a TERM aimed at the witness records the sending pid with scope direct, forwards it, and exits 143', async (t) => {
  const w = startWitness(t, ['sleep', '3600']);
  const child = await w.child();
  const pidFile = path.join(w.dir, 'sender.pid');
  execFileSync('bash', ['-c', `echo $$ > '${pidFile}'; kill -TERM ${w.proc.pid}`]);
  const senderPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  const exit = await w.exited();
  assert.equal(exit.code, 143, w.state.stderr);
  const events = readRecord(w.record);
  const signals = events.filter((e) => e.event === 'signal');
  assert.equal(signals.length, 1, JSON.stringify(events));
  assert.equal(signals[0].signal, 'TERM');
  assert.equal(signals[0].scope, 'direct', 'a signal aimed at the witness itself is not a group send');
  assert.equal(signals[0].senderPid, senderPid);
  assert.equal(signals[0].senderUid, process.getuid());
  assert.equal(signals[0].witnessPid, w.proc.pid);
  assert.equal(signals[0].childPid, child);
  assert.ok(Array.isArray(signals[0].senderAncestry));
  const exits = events.filter((e) => e.event === 'exit');
  assert.deepEqual(exits.map((e) => [e.childPid, e.exitCode, e.termSignal]), [[child, null, 'TERM']]);
  assert.equal(alive(child), false);
  assert.ok(fs.existsSync(`${w.record}.ps-1.txt`), 'ps snapshot written');
});

test('a group TERM with the witness as leader gives one signal line with scope group, one exit line, exit 143', async (t) => {
  const w = startWitness(t, ['sleep', '3600']);
  const child = await w.group();
  const pidFile = path.join(w.dir, 'sender.pid');
  // A group kill, sent by a bash whose own pid the test records: the command
  // dies of it, which is the case the witness's own siginfo slot loses.
  execFileSync('bash', ['-c', `echo $$ > '${pidFile}'; kill -TERM -${w.proc.pid}`]);
  const senderPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  const exit = await w.exited();
  assert.equal(exit.code, 143, w.state.stderr);
  const events = readRecord(w.record);
  const signals = events.filter((e) => e.event === 'signal');
  assert.equal(signals.length, 1, JSON.stringify(events));
  assert.equal(events.filter((e) => e.event === 'exit').length, 1, JSON.stringify(events));
  assert.equal(signals[0].signal, 'TERM');
  assert.equal(signals[0].scope, 'group', 'attributed from the childless sentinel, not the witness own slot');
  assert.equal(signals[0].senderPid, senderPid);
  assert.equal(signals[0].senderUid, process.getuid());
  assert.notEqual(signals[0].senderPid, child, 'never the command the group kill also killed');
  assert.notEqual(signals[0].senderPid, w.proc.pid);
  assert.equal(alive(child), false);
  assert.deepEqual(childrenOf(w.proc.pid), []);
});

test('a group TERM the command ignores is recorded once, from the sentinel (dedupe)', async (t) => {
  // The command survives the group TERM, so the witness's own handler is
  // certain to run and its own copy must not add a second line.
  const w = startWitness(t, ['bash', '-c', "trap '' TERM; exec sleep 3600"]);
  const child = await w.group();
  // bash ignores TERM only once its `trap` line has run, and the `exec` makes
  // that observable: the group send must not race bash's own startup, or the
  // command dies of the TERM instead of surviving to be SIGKILLed.
  await waitFor(() => commandOf(child) === 'sleep 3600', { label: 'command ignores TERM' });
  process.kill(-w.proc.pid, 'SIGTERM');
  // The single line is the completion signal; the command cannot exit of TERM.
  await waitFor(() => readRecord(w.record).some((e) => e.event === 'signal'), { label: 'group signal recorded' });
  process.kill(child, 'SIGKILL');
  const exit = await w.exited();
  assert.equal(exit.code, 137, w.state.stderr);
  const events = readRecord(w.record);
  const signals = events.filter((e) => e.event === 'signal');
  assert.equal(signals.length, 1, JSON.stringify(events));
  assert.equal(signals[0].signal, 'TERM');
  assert.equal(signals[0].scope, 'group');
  assert.equal(signals[0].senderPid, process.pid);
  const exits = events.filter((e) => e.event === 'exit');
  assert.deepEqual(exits.map((e) => [e.exitCode, e.termSignal]), [[null, 'KILL']]);
});

test('the exit line names the sentinel, already reaped when the witness exits', async (t) => {
  const w = startWitness(t, ['bash', '-c', 'exit 0']);
  const exit = await w.exited();
  assert.equal(exit.code, 0, w.state.stderr);
  const exits = readRecord(w.record).filter((e) => e.event === 'exit');
  assert.equal(exits.length, 1, JSON.stringify(exits));
  assert.ok(Number.isInteger(exits[0].sentinelPid), `sentinelPid recorded: ${exits[0].sentinelPid}`);
  assert.equal(alive(exits[0].sentinelPid), false, 'the witness reaped the sentinel before writing the exit line');
});

test('the witness stdout pipe reaches EOF, so the sentinel holds no stdio', async (t) => {
  // The witness's own exit event first, then the EOF on its stdout: a sentinel
  // holding a copy of that pipe would keep the reader open past both.
  const w = startWitness(t, ['bash', '-c', 'printf abc']);
  const exit = await new Promise((resolve) => w.proc.once('exit', (code, signal) => resolve({ code, signal })));
  await waitFor(() => w.proc.stdout.readableEnded === true, { label: 'witness stdout EOF' });
  assert.deepEqual(exit, { code: 0, signal: null }, w.state.stderr);
  assert.equal(w.state.stdout, 'abc', 'stdout bytes passed through unchanged before the EOF');
});

test('a TERM aimed only at the child leaves no signal line and an exit line with termSignal TERM', async (t) => {
  const w = startWitness(t, ['sleep', '3600']);
  const child = await w.child();
  process.kill(child, 'SIGTERM');
  const exit = await w.exited();
  assert.equal(exit.code, 143, w.state.stderr);
  const events = readRecord(w.record);
  assert.equal(events.filter((e) => e.event === 'signal').length, 0, JSON.stringify(events));
  const exits = events.filter((e) => e.event === 'exit');
  assert.equal(exits.length, 1);
  assert.equal(exits[0].termSignal, 'TERM');
  assert.equal(exits[0].exitCode, null);
  assert.equal(exits[0].childPid, child);
});

test('a child that exits 3 passes its status and stdout/stderr bytes through unchanged', async (t) => {
  const w = startWitness(t, ['bash', '-c', 'printf abc; printf def >&2; exit 3']);
  const exit = await w.exited();
  assert.equal(exit.code, 3);
  assert.equal(w.state.stdout, 'abc');
  assert.equal(w.state.stderr, 'def');
  const events = readRecord(w.record);
  assert.equal(events.length, 1, JSON.stringify(events));
  assert.equal(events[0].event, 'exit');
  assert.equal(events[0].exitCode, 3);
  assert.equal(events[0].termSignal, null);
});

// ---------------------------------------------------------------------------
// Migrated from tests/test-runner-adapter.test.js (the adapter cache/attribution
// fixture family): every case below drives a
// REAL git repository and/or a REAL child process under os.tmpdir(), which is
// integration-tier work -- the unit lane's 60 s per-file budget
// (tools/lib-test-env.js tierForFile) was being spent on real git/Node spawns.
//
// The whole section lives in its OWN lexical block so the migrated git()/
// graphLib/digestLib/annotateOne helpers cannot collide with this file's own
// helpers of the same name; the original relative requires stay correct
// because both files are one directory below the repo root. It keeps its OWN
// file-level temp root below -- every migrated fixture
// tree and adapter-cache graph file lives inside it, so the migration adds
// exactly one $TMPDIR entry.
// ---------------------------------------------------------------------------
{
const { annotateCacheEligibility, attributeRedFailures, runProjectTestFiles } = require('../tools/test-runner-adapter');
const { safeKillTree, withReportOnSignal } = require('../tools/test-process-launcher');
// The migrated digest toolchain input uses the canonical unit tier file budget
// (tools/lib-test-env.js's frozen TIER_FILE_TIMEOUT_MS) rather than a duplicate literal.
const { TIER_FILE_TIMEOUT_MS } = require('../tools/lib-test-env');

// ONE file-level temp root for the migrated section, removed in after(). Every
// fixture tree and the per-call adapter cache file live INSIDE it, so a run adds a single $TMPDIR
// entry -- and the `adapter-cache-graph-*.json` file (the one producer here with no per-test
// cleanup) is removed with the root instead of accumulating one per annotateOne() call.
let tempRoot;
let releaseTempRoot = () => {};
// Per-file counter: the graph cache file name repeats across runs (that is the point) but stays
// unique per call within a run, which is what loadOrBuildGraph needs.
let adapterCacheGraphSeq = 0;
// The fseventsd event-table overflow contract: the section's own root
// reuses its name across runs too; the per-call graph cache file below repeats its NAME instead of
// carrying pid/timestamp/random, which is what the fseventsd attribution counted.
test.before(() => {
  const acquired = acquireStableTempRoot('test-gate-red-attribution-migrated');
  tempRoot = acquired.root;
  releaseTempRoot = acquired.release;
});
test.after(() => {
  releaseTempRoot();
});

// ---------------------------------------------------------------------------
// annotateCacheEligibility against a
// real git fixture under os.tmpdir() -- isolated from the live monorepo tree
// (whose declared-sites/DEFAULT_ROOTS quirks are covered separately by
// tests-integration/test-impact-graph.test.js's equivalent test).
// ---------------------------------------------------------------------------

const graphLib = require('../tools/test-impact-graph');
const digestLib = require('../tools/test-input-digest');
const resultCacheLib = require('../tools/test-result-cache');

for (const reason of ['changed-test', 'quarantine', 'e2e', 'missing-declaration']) {
  test(`red attribution independently refuses unresolved inputs despite ${reason} annotation`, () => {
    const root = annotateFixtureRepo();
    try {
      const file = 'proj/tests/x.test.js';
      if (reason === 'missing-declaration') {
        fs.writeFileSync(path.join(root, file), '// @test-inputs: proj/absent.js\n' + fs.readFileSync(path.join(root, file), 'utf8'));
        git(root, ['add', '.']); git(root, ['commit', '-qm', 'missing declaration']);
      }
      git(root, ['branch', '-M', 'main']);
      const loaded = graphLib.loadOrBuildGraph(root, { roots: ['proj'] });
      const graph = loaded.graph; graph.cacheSource = loaded.sourceAuthority;
      if (reason !== 'missing-declaration') graph.undeclaredSourceReads.set(file, [{ line: 1, expression: 'computed product read' }]);
      const blobShaOf = digestLib.blobShaMap(root);
      const toolchainIdentity = { root, shas: { adapterSha: blobShaOf.get('tools/test-runner-adapter.js'), launcherSha: blobShaOf.get('tools/test-process-launcher.js'), envLibSha: blobShaOf.get('tools/lib-test-env.js') } };
      const row = { file: 'tests/x.test.js', verdict: 'FAIL' };
      assert.doesNotThrow(() => attributeRedFailures({ tests: [row] }, { fileSpecs: [{ file: path.join(root, file), resources: ['pure'], cache: { eligible: false, reason } }],
        graph, blobShaOf, repoRoot: root, projectRoot: path.join(root, 'proj'), project: 'root', fileTimeoutFn: () => 60_000, toolchainIdentity }));
      assert.equal(row.preExisting, undefined);
      assert.equal(row.fixedOn, undefined);
      assert.equal(row.verdict, 'FAIL');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('red attribution refuses historical closure bytes not proved by the assembled graph', () => {
  const root = annotateFixtureRepo();
  try {
    git(root, ['branch', '-M', 'main']);
    fs.writeFileSync(path.join(root, 'proj/lib/helper.js'), 'module.exports = { greet: () => "changed" };\n');
    const loaded = graphLib.loadOrBuildGraph(root, { roots: ['proj'] });
    const graph = loaded.graph; graph.cacheSource = loaded.sourceAuthority;
    const blobShaOf = digestLib.blobShaMap(root);
    const toolchainIdentity = { root, shas: { adapterSha: blobShaOf.get('tools/test-runner-adapter.js'), launcherSha: blobShaOf.get('tools/test-process-launcher.js'), envLibSha: blobShaOf.get('tools/lib-test-env.js') } };
    const row = { file: 'tests/x.test.js', verdict: 'FAIL' };
    attributeRedFailures({ tests: [row] }, { fileSpecs: [{ file: path.join(root, 'proj/tests/x.test.js'), resources: ['pure'] }],
      graph, blobShaOf, repoRoot: root, projectRoot: path.join(root, 'proj'), project: 'root', fileTimeoutFn: () => 60_000, toolchainIdentity,
      resultCache: { lookup: () => ({ verdict: 'FAIL' }) } });
    assert.equal(row.preExisting, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('red attribution retains known declared-input proof with controlled source ownership', () => {
  const root = annotateFixtureRepo();
  try {
    const file = 'proj/tests/x.test.js';
    fs.writeFileSync(path.join(root, file), '// @test-inputs: ../lib/helper.js\n' + fs.readFileSync(path.join(root, file), 'utf8'));
    git(root, ['add', '.']); git(root, ['commit', '-qm', 'declared input']); git(root, ['branch', '-M', 'main']);
    const loaded = graphLib.loadOrBuildGraph(root, { roots: ['proj'] });
    const graph = loaded.graph; graph.cacheSource = loaded.sourceAuthority;
    graph.undeclaredSourceReads.set(file, [{ line: 1 }]);
    const blobShaOf = digestLib.blobShaMap(root);
    const toolchainIdentity = { root, shas: { adapterSha: blobShaOf.get('tools/test-runner-adapter.js'), launcherSha: blobShaOf.get('tools/test-process-launcher.js'), envLibSha: blobShaOf.get('tools/lib-test-env.js') } };
    const row = { file: 'tests/x.test.js', verdict: 'FAIL' };
    const unqualified = { ...row, qualification: { ok: false, reasons: ['cleanup proof unverified'] } };
    attributeRedFailures({ tests: [unqualified] }, { fileSpecs: [{ file: path.join(root, file), resources: ['pure'], cache: { eligible: false, reason: 'changed-test' } }],
      graph, blobShaOf, repoRoot: root, projectRoot: path.join(root, 'proj'), project: 'root', fileTimeoutFn: () => 60_000, toolchainIdentity });
    assert.equal(unqualified.preExisting, undefined, 'unverified cleanup cannot earn historical credit');
    assert.equal(unqualified.fixedOn, undefined);
    attributeRedFailures({ tests: [row] }, { fileSpecs: [{ file: path.join(root, file), resources: ['pure'], cache: { eligible: false, reason: 'changed-test' } }],
      graph, blobShaOf, repoRoot: root, projectRoot: path.join(root, 'proj'), project: 'root', fileTimeoutFn: () => 60_000, toolchainIdentity });
    assert.equal(row.preExisting.sameDigest, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

// repoRoot/
//   proj/tests/x.test.js  -- requires ../lib/helper.js
//   proj/lib/helper.js    -- requires ./ignored.js
//   proj/lib/ignored.js   -- gitignored (tracked by the graph's filesystem
//                            walk, which does not consult .gitignore, but
//                            absent from blobShaMap, which does)
function annotateFixtureRepo({ ignoreHelperClosureMember = false, failingTest = false } = {}) {
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'adapter-cache-fixture-')));
  const write = (rel, content) => {
    const abs = path.join(repoRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  write('proj/tests/x.test.js', failingTest ? "require('node:test')('x', () => { throw new Error('fixture failure'); });\n" : "require('node:test')('x', () => { require('../lib/helper'); });\n");
  write('proj/lib/helper.js', ignoreHelperClosureMember
    ? "module.exports = require('./ignored');\n"
    : 'module.exports = { greet: () => "hi" };\n');
  if (ignoreHelperClosureMember) {
    write('proj/lib/ignored.js', 'module.exports = 1;\n');
    write('.gitignore', 'proj/lib/ignored.js\n');
  }
  // The runner tooling rides in THIS tree's entry-script directory (root `bin/` in the tools
  // checkout, `tools/` in the memda-oss export), so the fixture must write it where this file's
  // own lookups (all spelled through REPO_BIN_DIR) read it -- a literal `bin/` is file-relative
  // to the export transform and would leave every toolchain sha undefined.
  for (const file of ['test-runner-adapter.js', 'test-process-launcher.js', 'lib-test-env.js']) write(`${REPO_BIN_DIR}/${file}`, 'module.exports = {};\n');
  git(repoRoot, ['init', '-q']);
  git(repoRoot, ['config', 'user.email', 'test@example.com']);
  git(repoRoot, ['config', 'user.name', 'Test']);
  git(repoRoot, ['add', '.']);
  git(repoRoot, ['commit', '-qm', 'base']);
  return repoRoot;
}

function annotateOne(repoRoot, { projectRoot = path.join(repoRoot, 'proj'), fileAbs, resources = ['pure'], roots = ['proj'], alter, useActualTooling = false } = {}) {
  const loaded = graphLib.loadOrBuildGraph(repoRoot, { roots, cachePath: path.join(tempRoot, `adapter-cache-graph-${++adapterCacheGraphSeq}.json`) });
  const graph = loaded.graph;
  graph.cacheSource = loaded.sourceAuthority;
  const blobShaOf = digestLib.blobShaMap(repoRoot);
  const toolchainIdentity = { root: repoRoot, shas: { adapterSha: blobShaOf.get('tools/test-runner-adapter.js'), launcherSha: blobShaOf.get('tools/test-process-launcher.js'), envLibSha: blobShaOf.get('tools/lib-test-env.js') } };
  alter?.({ graph, blobShaOf, toolchainIdentity });
  const fileSpecs = [{ file: fileAbs || path.join(projectRoot, 'tests', 'x.test.js'), resources }];
  annotateCacheEligibility(fileSpecs, {
    projectRoot,
    repoRoot,
    project: 'root',
    graph,
    blobShaOf,
    quarantinedFiles: new Set(),
    flakyFile: path.join(repoRoot, 'no-such-ledger.jsonl'),
    fileTimeoutFn: () => 60_000,
    ...(!useActualTooling ? { toolchainIdentity } : {}),
  });
  return fileSpecs[0];
}

for (const path of ['tools/test-runner-adapter.js', 'tools/test-process-launcher.js', 'tools/lib-test-env.js']) {
  test(`cache refuses missing core source SHA ${path}`, () => {
    const root = annotateFixtureRepo();
    try {
      const spec = annotateOne(root, { alter: ({ blobShaOf }) => blobShaOf.delete(path) });
      assert.equal(spec.cache.eligible, false);
      assert.equal(spec.cache.reason, 'unknown-blob');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('cache refuses a foreign execution root even with identical known core bytes', () => {
  const root = annotateFixtureRepo();
  try {
    const spec = annotateOne(root, { alter: ({ toolchainIdentity }) => { toolchainIdentity.root = path.join(root, 'foreign'); } });
    assert.equal(spec.cache.eligible, false);
    const actual = annotateOne(root, { useActualTooling: true });
    assert.equal(actual.cache.eligible, false, 'fixture copied bin filenames cannot impersonate the actually loaded modules');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cache refuses known core blobs that differ from the executed module identity', () => {
  const root = annotateFixtureRepo();
  try {
    const spec = annotateOne(root, { alter: ({ toolchainIdentity }) => { toolchainIdentity.shas.launcherSha = 'f'.repeat(40); } });
    assert.equal(spec.cache.eligible, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cache refuses a selected test absent from the actual scanned graph', () => {
  const root = annotateFixtureRepo();
  try { assert.equal(annotateOne(root, { roots: [REPO_BIN_DIR] }).cache.eligible, false); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cache refuses a tracked unsupported selected format without an actual parsed record', () => {
  const root = annotateFixtureRepo();
  try {
    const file = path.join(root, 'proj/tests/x.test.cts');
    fs.writeFileSync(file, "require('node:test')('x', () => { require('../lib/helper'); });\n");
    git(root, ['add', '.']); git(root, ['commit', '-qm', 'unsupported selected format']);
    const spec = annotateOne(root, { fileAbs: file, alter: ({ graph, blobShaOf }) => {
      assert.ok(blobShaOf.get('proj/tests/x.test.cts'));
      assert.equal(graph.cacheSource.records.has('proj/tests/x.test.cts'), false);
      graph.edges.set('proj/tests/x.test.cts', new Set());
    } });
    assert.equal(spec.cache.eligible, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cache refuses an unsupported transitive executable member rather than omitting its deeper inputs', () => {
  const root = annotateFixtureRepo();
  try {
    fs.writeFileSync(path.join(root, 'proj/lib/helper.js'), "module.exports = require('./bridge.cts');\n");
    fs.writeFileSync(path.join(root, 'proj/lib/bridge.cts'), "module.exports = require('./deep.js');\n");
    fs.writeFileSync(path.join(root, 'proj/lib/deep.js'), 'module.exports = 1;\n');
    git(root, ['add', '.']); git(root, ['commit', '-qm', 'unsupported transitive source']);
    const spec = annotateOne(root, { alter: ({ graph, blobShaOf }) => {
      assert.ok(blobShaOf.get('proj/lib/bridge.cts'));
      assert.ok(graph.edges.has('proj/lib/bridge.cts'));
      assert.equal(graph.cacheSource.records.has('proj/lib/bridge.cts'), false);
      assert.equal(digestLib.closureFor(graph, 'proj/tests/x.test.js').has('proj/lib/deep.js'), false);
    } });
    assert.equal(spec.cache.eligible, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cache retains known required JSON as terminal data and fingerprints its bytes', () => {
  const root = annotateFixtureRepo();
  try {
    fs.writeFileSync(path.join(root, 'proj/lib/helper.js'), "module.exports = require('./data.json');\n");
    fs.writeFileSync(path.join(root, 'proj/lib/data.json'), '{"value":1}\n');
    git(root, ['add', '.']); git(root, ['commit', '-qm', 'required terminal JSON']);
    const before = annotateOne(root);
    assert.equal(before.cache.eligible, true);
    fs.writeFileSync(path.join(root, 'proj/lib/data.json'), '{"value":2}\n');
    const after = annotateOne(root);
    assert.equal(after.cache.eligible, true);
    assert.notEqual(after.cache.digest, before.cache.digest);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cache refuses unknown declaration source blobs while known sources retain eligibility', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'adapter-declaration-pure-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tests'));
  const file = 'tests/x.test.js';
  fs.writeFileSync(path.join(root, file), 'module.exports = 1;\n');
  const controls = ['tests/test-contracts.json', 'tests/dynamic-requires.json'];
  fs.writeFileSync(path.join(root, controls[0]), '{"version":1,"contracts":[]}');
  fs.writeFileSync(path.join(root, controls[1]), '{"version":1,"sites":[]}');
  const blobs = new Map([[file, 'a'.repeat(40)], ['tools/test-runner-adapter.js', 'b'.repeat(40)], ['tools/test-process-launcher.js', 'c'.repeat(40)], ['tools/lib-test-env.js', 'd'.repeat(40)], [controls[0], 'e'.repeat(40)], [controls[1], 'f'.repeat(40)]]);
  const graph = { edges: new Map([[file, new Set()]]), dynamicCounts: new Map(), readEdges: new Map(), cacheSource: { root, records: new Map([[file, { blobSha: blobs.get(file), scanError: null }]]) } };
  const annotate = () => {
    const specs = [{ file: path.join(root, file), resources: ['pure'] }];
    annotateCacheEligibility(specs, { projectRoot: root, repoRoot: root, project: 'root', graph, blobShaOf: blobs, quarantinedFiles: new Set(), flakyFile: path.join(root, 'absent-flakes.jsonl'), fileTimeoutFn: () => 60000,
      toolchainIdentity: { root, shas: { adapterSha: blobs.get('tools/test-runner-adapter.js'), launcherSha: blobs.get('tools/test-process-launcher.js'), envLibSha: blobs.get('tools/lib-test-env.js') } } });
    return specs[0].cache;
  };
  assert.equal(annotate().eligible, true);
  for (const control of controls) {
    const known = blobs.get(control); blobs.delete(control);
    assert.deepEqual(annotate(), { eligible: false, reason: 'unknown-blob' }, control);
    blobs.set(control, known);
  }
});

test('cache refuses an unscanned synthetic dependency node even with known dependency bytes', () => {
  const root = annotateFixtureRepo();
  try {
    const loaded = graphLib.loadOrBuildGraph(root, { roots: ['proj/tests'] });
    assert.ok(loaded.graph.edges.has('proj/lib/helper.js'), 'the old synthetic target node exists');
    assert.equal(annotateOne(root, { roots: ['proj/tests'] }).cache.eligible, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cache refuses a changed parsed source identity despite a current known input blob', () => {
  const root = annotateFixtureRepo();
  try {
    const spec = annotateOne(root, { alter: ({ graph }) => { graph.cacheSource.records.get('proj/lib/helper.js').blobSha = 'f'.repeat(40); } });
    assert.equal(spec.cache.eligible, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('actual foreign tooling cannot earn pre-existing credit through a fallback digest', async () => {
  const root = annotateFixtureRepo({ failingTest: true });
  try {
    git(root, ['branch', '-M', 'main']);
    const receipt = await runProjectTestFiles({ noBroker: true, project: 'root', projectRoot: path.join(root, 'proj'), repoRoot: root, files: ['tests/x.test.js'], attempts: 1,
      tree: 'a'.repeat(40), runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath: path.join(root, 'flakes.jsonl'), baseEnv: { PATH: process.env.PATH }, quiet: true });
    assert.equal(receipt.result.tests[0].verdict, 'FAIL');
    assert.equal(receipt.result.tests[0].preExisting, undefined, 'known fixture filenames cannot claim ownership of the actual foreign runner');
    assert.equal(receipt.result.tests[0].fixedOn, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a nonGit fixture still executes with explicit test-only tree provenance and no cache credit', async () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'adapter-nongit-cache-'));
  try {
    fs.mkdirSync(path.join(root, 'tests'));
    fs.writeFileSync(path.join(root, 'tests', 'x.test.js'), "require('node:test')('x', () => {});\n");
    const receipt = await runProjectTestFiles({ noBroker: true, project: 'root', projectRoot: root, repoRoot: root, files: ['tests/x.test.js'], attempts: 1,
      tree: 'a'.repeat(40), runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath: path.join(root, 'flakes.jsonl'), baseEnv: { PATH: process.env.PATH }, quiet: true });
    assert.equal(receipt.result.tests[0].verdict, 'PASS');
    assert.equal(receipt.result.cachedCount, 0);
    assert.equal(receipt.result.tests[0].attempts.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a real fixture is eligible; its digestForTest manifest carries the test\'s own non-empty blob sha and its closure member', () => {
  const repoRoot = annotateFixtureRepo();
  try {
    const projectRoot = path.join(repoRoot, 'proj');
    const graph = graphLib.loadOrBuildGraph(repoRoot, { roots: ['proj'] }).graph;
    const blobShaOf = digestLib.blobShaMap(repoRoot);
    const { digest, manifest } = digestLib.digestForTest('proj/tests/x.test.js', {
      graph, rootDir: repoRoot, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'root', blobShaOf,
    });
    assert.ok(digest);
    const fileRow = manifest.find((row) => row[0] === 'file' && row[1] === 'proj/tests/x.test.js');
    assert.ok(fileRow && fileRow[2], 'the file row must carry a non-empty blob sha');
    const closureRow = manifest.find((row) => row[0] === 'closure' && row[1] === 'proj/lib/helper.js');
    assert.ok(closureRow && closureRow[2], 'the closure row for the required helper must be present with a non-empty sha');

    const spec = annotateOne(repoRoot);
    assert.equal(spec.cache.eligible, true, JSON.stringify(spec.cache));
    assert.ok(spec.cache.digest);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('editing the required helper changes the digest', () => {
  const repoRoot = annotateFixtureRepo();
  try {
    const before = annotateOne(repoRoot);
    assert.equal(before.cache.eligible, true);

    fs.writeFileSync(path.join(repoRoot, 'proj/lib/helper.js'), 'module.exports = { greet: () => "bye" };\n');
    const after = annotateOne(repoRoot);
    assert.equal(after.cache.eligible, true);
    assert.notEqual(after.cache.digest, before.cache.digest, 'editing the closure member (uncommitted -- picked up via git status/hash-object) must change the digest');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('a spec carrying sqlite-writer:<...> is ineligible', () => {
  const repoRoot = annotateFixtureRepo();
  try {
    const spec = annotateOne(repoRoot, { resources: ['filesystem', 'sqlite-writer:root/proj/tests/x.test.js'] });
    assert.equal(spec.cache.eligible, false);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

test('a file outside the repo is ineligible with reason unknown-blob (the content-blind-hit regression guard)', () => {
  const repoRoot = annotateFixtureRepo();
  const outside = fs.mkdtempSync(path.join(tempRoot, 'adapter-cache-outside-'));
  try {
    const outsideFile = path.join(outside, 'x.test.js');
    fs.writeFileSync(outsideFile, "require('node:test')('x', () => {});\n");
    const spec = annotateOne(repoRoot, { projectRoot: outside, fileAbs: outsideFile });
    assert.equal(spec.cache.eligible, false);
    assert.equal(spec.cache.reason, 'unknown-blob');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a file whose closure includes a gitignored dependency is ineligible with reason unknown-blob', () => {
  const repoRoot = annotateFixtureRepo({ ignoreHelperClosureMember: true });
  try {
    const spec = annotateOne(repoRoot);
    assert.equal(spec.cache.eligible, false);
    assert.equal(spec.cache.reason, 'unknown-blob');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

// The adapter enrols itself as the controller's delegate, but test files
// link through the adapter's registry (broker descriptor), so they must NOT see
// the raw controller variable.
test('runProjectTestFiles enrols as the controller delegate but does not forward the controller variable to test files', async () => {
  const crypto = require('node:crypto');
  const { processStart } = require('../tools/test-broker-context.js');
  const { descendantState } = require('../tools/test-process-registry.js');
  const root = fs.mkdtempSync(path.join(tempRoot, 'controller-probe-adapter-'));
  try {
    const outFile = path.join(root, 'probe.out');
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'probe.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      "test('probe', () => {",
      `  require('node:fs').writeFileSync(${JSON.stringify(outFile)}, String(Object.prototype.hasOwnProperty.call(process.env, 'CTM_TEST_PARENT_PROCESS_REGISTRY')));`,
      '});',
      '',
    ].join('\n'));
    const file = path.join(root, 'controller', 'children.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const generation = crypto.randomUUID();
    const ownerStart = processStart(process.pid);
    fs.writeFileSync(file, JSON.stringify({ generation, ownerPid: process.pid, ownerStart, children: [] }));
    const descriptor = { path: fs.realpathSync(file), generation, ownerPid: process.pid, ownerStart };
    const receipt = await runProjectTestFiles({
      noBroker: true,
      project: 'ctm',
      projectRoot: root,
      repoRoot: root,
      files: ['tests/probe.test.js'],
      concurrency: 1,
      mode: 'development',
      runRoot: path.join(root, 'run'),
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath: path.join(root, 'flaky.jsonl'),
      attempts: 1,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH, PROBE_OUT: outFile, CTM_TEST_PARENT_PROCESS_REGISTRY: JSON.stringify(descriptor) },
      quiet: true,
    });
    assert.equal(receipt.result.tests[0].verdict, 'PASS', JSON.stringify(receipt.result.tests[0]).slice(0, 3000));
    assert.equal(fs.readFileSync(outFile, 'utf8'), 'false');
    const links = fs.readdirSync(`${file}.delegates`).filter((n) => n.endsWith('.json'));
    assert.equal(links.length, 1, `delegate links: ${links}`);
    const link = JSON.parse(fs.readFileSync(path.join(`${file}.delegates`, links[0]), 'utf8'));
    assert.ok(fs.existsSync(link.path), `link path ${link.path}`);
    assert.equal(descendantState(descriptor, { ownerPid: process.pid }), 'DEAD');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adapter CLI exit guard: a never-settling run exits 1 with a message; a settled receipt keeps its code', (t) => {
  const { spawnSync } = require('node:child_process');
  const adapterPath = JSON.stringify(path.resolve(__dirname, '../tools/test-runner-adapter'));
  const hung = spawnSync(process.execPath, ['-e', `require(${adapterPath}).runAdapterCli(() => new Promise(() => {}));`], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(hung.status, 1);
  assert.match(hung.stderr, /exited before a verdict \(event loop drained\)/);
  const ok = spawnSync(process.execPath, ['-e', `require(${adapterPath}).runAdapterCli(async () => ({ exitCode: 0 }));`], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stderr, /event loop drained/);
});

// T2's child is a fake -- it proves the launcher's
// OWN wiring (composes the flag, waits for the report, records the path) but not
// that Node's `--report-on-signal` + SIGUSR2 actually produces a real diagnostic
// report on this platform/Node version. This test spawns a REAL child process
// (no node:test involved at all) with a real lingering handle, sends it a real
// SIGUSR2 via the same safeKillTree() the launcher uses, and polls for a real
// report file -- independent, real-process proof of the mechanism the launcher relies
// on to eventually name the incidents' still-unidentified live handle.
test('real-process proof: safeKillTree(child, SIGUSR2) with withReportOnSignal-composed NODE_OPTIONS produces a real diagnostic report', async () => {
  const tmpDir = fs.mkdtempSync(path.join(tempRoot, 'test-process-launcher-sigusr2-'));
  let child;
  let closed = null;
  try {
    // The child announces readiness by writing a marker once its own startup
    // (NODE_OPTIONS parsed, --report-on-signal armed) has completed -- a fixed
    // sleep raced that startup under host load (the signal was dropped, no report
    // appeared, and the un-killed child's live
    // handle held this file's process open indefinitely).
    const readyFile = path.join(tmpDir, 'ready');
    child = spawn(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(readyFile)}, '1'); setInterval(() => {}, 1000);`], {
      env: { ...process.env, NODE_OPTIONS: withReportOnSignal(process.env.NODE_OPTIONS, tmpDir) },
      stdio: ['ignore', 'ignore', 'ignore'],
      detached: process.platform !== 'win32',
    });
    closed = new Promise((resolve) => child.once('close', resolve));

    await waitFor(() => fs.existsSync(readyFile), { label: 'the real child reached its ready marker' });
    safeKillTree(child, 'SIGUSR2');
    // Node writes the report incrementally; a directory listing can see the
    // file before its last byte lands, so "found" means "parses", not "exists".
    const report = await waitFor(() => {
      const found = fs.readdirSync(tmpDir).filter((name) => name.endsWith('.json'));
      if (!found.length) return null;
      try { return JSON.parse(fs.readFileSync(path.join(tmpDir, found[0]), 'utf8')); } catch { return null; /* expected: still being written */ }
    }, { intervalMs: 50, label: `a complete report.*.json in ${tmpDir}` });
    assert.ok(Array.isArray(report.libuv), 'a real Node diagnostic report must include a libuv handle array');
  } finally {
    // Always reap the real child: a live process handle would otherwise keep
    // this file's node --test process alive forever after a failed assertion.
    if (child && child.exitCode === null && child.signalCode === null) {
      safeKillTree(child, 'SIGKILL');
      if (closed) await closed;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
}
