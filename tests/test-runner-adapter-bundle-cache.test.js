'use strict';

// The ADAPTER half of the bundle-member cache annotation moved out of
// tests/test-runner-adapter.test.js (a frozen file that may only shrink) into its
// own file. Nothing about the cases changed -- only which file they live in.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { annotateCacheEligibility, runProjectTestFiles } = require('../tools/test-runner-adapter');
const { TestProcessLauncher } = require('../tools/test-process-launcher');
const cacheLib = require('../tools/test-result-cache');
const graphLib = require('../tools/test-impact-graph');
const digestLib = require('../tools/test-input-digest');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binDirName } = require('../packages/shared/repo-root');

// ONE file-level temp root, removed in after(). Every fixture tree and the
// per-call adapter cache file live INSIDE it, so a run adds a single $TMPDIR entry.
let tempRoot;
test.before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-adapter-bundle-cache-'));
});
test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// `recordBundleMembers`: the ADAPTER half of the bundle-member cache
// annotation. A bundle entry runs its members inside ONE shared child, so the
// members never get their own fileSpec -- `annotateCacheEligibility` must put on
// the bundle entry exactly the `{ eligible, digest }` descriptor a standalone run
// of the same member carries, under `fileSpec.cache.members[<member rel>]`.
// Nothing else may be looked up (and nothing recorded) for a bundled member.
//
// The launcher half is covered by
// tests/test-process-launcher-bundle-cache.test.js; these two cases fix the
// adapter->launcher interface production actually uses, against a real-git
// fixture (the digest binds the member's own blob, its closure and the toolchain
// identity, so the fixture must be a git repository with the three tooling files
// the identity hashes).

// The tooling files `tools/test-runner-adapter.js` CORE_INPUTS binds the toolchain
// identity to -- named through the layout helper so this test spells no
// repository path of its own (tools/layout-literal-lint.js).
const CACHE_TOOLING_FILES = ['test-runner-adapter.js', 'test-process-launcher.js', 'lib-test-env.js'];
const CACHE_BIN_DIR = binDirName(__dirname);

function gitInFixture(cwd, args) {
  const result = spawnSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// A private real-git fixture: `proj/<member rel>` files (the bundle's members)
// plus the tracked tooling files the toolchain identity hashes. Removed with the
// file-level temp root.
function writeCacheFixture(name, members) {
  const repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, `${name}-`)));
  const projectRoot = path.join(repoRoot, 'proj');
  for (const rel of members) {
    const abs = path.join(projectRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "const test = require('node:test');\ntest('passes', () => {});\n");
  }
  fs.mkdirSync(path.join(repoRoot, CACHE_BIN_DIR), { recursive: true });
  for (const file of CACHE_TOOLING_FILES) fs.writeFileSync(path.join(repoRoot, CACHE_BIN_DIR, file), '// tracked helper-only tooling identity\n');
  gitInFixture(repoRoot, ['init', '-q', '-b', 'main']);
  gitInFixture(repoRoot, ['config', 'user.email', 'test@example.com']);
  gitInFixture(repoRoot, ['config', 'user.name', 'Test']);
  gitInFixture(repoRoot, ['add', '.']);
  gitInFixture(repoRoot, ['commit', '-qm', 'fixture']);
  return { repoRoot, projectRoot };
}

// The adapter's own annotation inputs: the impact graph + blob shas of the
// fixture repo, and the toolchain identity that binds the three tooling files
// (`cacheSourceKnown` refuses an unknown source authority).
function cacheAnnotationOptions(repoRoot, projectRoot) {
  const loaded = graphLib.loadOrBuildGraph(repoRoot, { roots: ['proj'], cachePath: path.join(repoRoot, '.graph-cache.json') });
  loaded.graph.cacheSource = loaded.sourceAuthority;
  const blobShaOf = digestLib.blobShaMap(repoRoot);
  const shaOf = (file) => blobShaOf.get(`${CACHE_BIN_DIR}/${file}`);
  const toolchainIdentity = { root: repoRoot, shas: {
    adapterSha: shaOf(CACHE_TOOLING_FILES[0]),
    launcherSha: shaOf(CACHE_TOOLING_FILES[1]),
    envLibSha: shaOf(CACHE_TOOLING_FILES[2]),
  } };
  return {
    projectRoot, repoRoot, project: 'root', graph: loaded.graph, blobShaOf, toolchainIdentity,
    quarantinedFiles: new Set(), flakyFile: path.join(repoRoot, 'no-such-ledger.jsonl'), fileTimeoutFn: () => 60_000,
  };
}

// The launcher's own lease contract, without a host-wide broker: this suite never
// joins the shared slot directory.
function cacheStubScheduler() {
  let issued = 0;
  return {
    async acquire(request = {}) {
      issued += 1;
      const leaseId = `adapter-bundle-cache-lease-${issued}`;
      return {
        leaseId,
        id: leaseId,
        resources: Object.freeze([...(request.resources || ['pure'])]),
        tokens: Object.freeze([]),
        ports: Object.freeze([]),
        acquiredAt: new Date().toISOString(),
        queueWaitMs: 0,
        resource: null,
        reservationDescriptor: null,
        release: () => ({ ok: true, alreadyReleased: false, leaseId }),
      };
    },
    snapshot: () => ({ active: [], queued: [] }),
    inFlightCount: () => 0,
    retryFailedAdmissions: () => ({ ok: true, pending: [] }),
    retryFailedReleases: () => ({ ok: true, pending: [] }),
  };
}

function cacheRowsIn(cacheDir) {
  const rows = [];
  for (const shard of fs.readdirSync(cacheDir, { withFileTypes: true })) {
    if (!shard.isDirectory()) continue;
    for (const name of fs.readdirSync(path.join(cacheDir, shard.name))) {
      if (name.endsWith('.json')) rows.push(JSON.parse(fs.readFileSync(path.join(cacheDir, shard.name, name), 'utf8')));
    }
  }
  return rows;
}

// The property the whole feature rests on -- a member's descriptor inside a
// bundle is DEEP-EQUAL (same digest) to the descriptor the same file gets when it
// is annotated as a standalone single with resources ['pure'].
test('a bundle member carries the digest the same file gets as a single', () => {
  const { repoRoot, projectRoot } = writeCacheFixture('bundle-digest-identity', ['tests/a.test.js']);
  const options = cacheAnnotationOptions(repoRoot, projectRoot);

  const singles = [{ file: path.join(projectRoot, 'tests', 'a.test.js'), resources: ['pure'] }];
  annotateCacheEligibility(singles, options);
  assert.equal(singles[0].cache.eligible, true, 'the fixture member must be cache-eligible, else this case proves nothing');

  // Exactly the shape the runners build for a bundle (planBundles/buildUnitBundleEntries).
  const bundles = [{ bundle: { id: 'unit-bundle-0', files: ['tests/a.test.js'] }, resources: ['pure'], fileTimeoutMs: 30_000 }];
  annotateCacheEligibility(bundles, options);
  assert.deepEqual(bundles[0].cache.members['tests/a.test.js'], singles[0].cache,
    'a bundle member is looked up under exactly the digest a standalone run of the same file carries');
});

// The same annotation, driven through the REAL launcher with a private cache
// dir -- run 1 records all three members under their own digests (one bundle
// child), run 2 serves all three from that cache without spawning anything.
test('an adapter-annotated bundle records its members and serves them on the next run', async () => {
  const members = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'];
  const { repoRoot, projectRoot } = writeCacheFixture('bundle-annotated-run', members);
  const options = cacheAnnotationOptions(repoRoot, projectRoot);
  const cacheDir = path.join(repoRoot, 'private-cache');
  const spawns = [];
  const launcher = new TestProcessLauncher({
    scheduler: cacheStubScheduler(),
    resultCache: {
      lookup: (digest, lookupOptions) => cacheLib.lookup(digest, { ...lookupOptions, dir: cacheDir }),
      record: (digest, row) => cacheLib.record(digest, row, { dir: cacheDir }),
    },
    // Real children: the count is what proves whether a bundle process was started.
    spawnImpl: (...args) => { spawns.push(args[0]); return spawn(...args); },
  });

  // The REAL adapter annotation, recomputed per run.
  const bundleSpec = () => {
    const fileSpec = { bundle: { id: 'unit-bundle-0', files: members }, resources: ['pure'], fileTimeoutMs: 30_000 };
    annotateCacheEligibility([fileSpec], options);
    return fileSpec;
  };
  const request = (runName) => ({
    project: 'ctm',
    rootDir: projectRoot,
    runRoot: path.join(repoRoot, runName),
    lane: 'unit',
    mode: 'development',
    files: [bundleSpec()],
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
    fileTimeoutMs: 30_000,
    processTimeoutMs: 35_000,
    tree: 'a'.repeat(40),
    resultPath: path.join(repoRoot, `${runName}-results`, 'result.json'),
  });

  const first = await launcher.runSuite(request('run1'));
  assert.deepEqual(first.tests.map((row) => row.file).sort(), [...members].sort(), 'every member reports one row');
  assert.deepEqual(first.tests.map((row) => row.verdict), ['PASS', 'PASS', 'PASS']);
  assert.deepEqual(first.tests.map((row) => row.cacheDecision), ['bundle', 'bundle', 'bundle'],
    'a bundled member reports its provenance, not a phantom hit');
  assert.equal(spawns.length, 1, 'one bundle child ran the three members');

  const annotated = bundleSpec().cache.members;
  for (const rel of members) assert.equal(annotated[rel].eligible, true, `${rel} must be annotated cache-eligible`);
  const recorded = cacheRowsIn(cacheDir);
  assert.deepEqual(recorded.map((row) => row.file).sort(), [...members].sort(), 'one record per member');
  assert.deepEqual(recorded.map((row) => row.inputDigest).sort(), members.map((rel) => annotated[rel].digest).sort(),
    'each record is keyed by the digest the ADAPTER annotated for that member');

  const second = await launcher.runSuite(request('run2'));
  assert.deepEqual(second.tests.map((row) => row.file).sort(), [...members].sort());
  for (const row of second.tests) {
    assert.equal(row.verdict, 'CACHED', `${row.file} must be served from the cache`);
    assert.equal(row.cacheDecision, 'hit');
  }
  assert.equal(spawns.length, 1, 'the second run spawned no bundle child for the three cached members');
});

// ---------------------------------------------------------------------------
// The release-mode red the bundled ctm-unit tier exposed on
// packages/ctm/tests/process-footprint.test.js. A bundle ENTRY has no `.file` of its
// own, so before the fix every member reached the launcher with an EMPTY expected-skip
// list and release mode refused its manifest-declared platform skip. The fix carries
// each member's declared skips on the bundle spec (the adapter's
// `bundleFileSpecWithDeclaredSkips`) and the launcher reads them per member. This drives
// the REAL adapter + launcher on a real bundle child in release mode: the
// manifest-declared skip must PASS, an undeclared one must still be refused.
test('release mode honours a bundled member\'s declared platform skip but still refuses an undeclared one', async () => {
  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'bundle-platform-skips-')));
  const testsDir = path.join(projectRoot, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'declared.test.js'),
    "const test = require('node:test');\ntest('declared platform skip', (t) => t.skip('darwin only'));\n");
  fs.writeFileSync(path.join(testsDir, 'undeclared.test.js'),
    "const test = require('node:test');\ntest('undeclared skip', (t) => t.skip('surprise'));\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries: [] }));
  fs.writeFileSync(path.join(testsDir, 'platform-skips.json'), JSON.stringify({
    entries: [{
      file: 'tests/declared.test.js',
      test: 'declared platform skip',
      platforms: ['darwin', 'linux', 'win32'],
      reason: 'fixture: this test is declared skipped on every platform',
      owner: 'maintainer',
      created: '2026-11-27',
    }],
  }));

  const receipt = await runProjectTestFiles({
    noBroker: true, // never join the real host-wide slot directory from a test
    project: 'ctm',
    projectRoot,
    repoRoot: projectRoot,
    mode: 'release',
    concurrency: 1,
    runRoot: path.join(projectRoot, 'run'),
    resultPath: path.join(projectRoot, 'result.json'),
    timingsPath: path.join(projectRoot, 'timings.json'),
    flakyLedgerPath: path.join(projectRoot, 'flaky-ledger.jsonl'),
    files: [{ bundle: { id: 'platform-skip-bundle', files: ['tests/declared.test.js', 'tests/undeclared.test.js'] }, resources: ['pure'], fileTimeoutMs: 30_000 }],
    processTimeoutMs: 35_000,
    tree: 'a'.repeat(40),
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
    quiet: true,
  });

  const declared = receipt.result.tests.find((row) => row.file === 'tests/declared.test.js');
  const undeclared = receipt.result.tests.find((row) => row.file === 'tests/undeclared.test.js');
  assert.ok(declared && undeclared, `both bundle members must report a row: ${JSON.stringify(receipt.result.tests.map((row) => row.file))}`);
  assert.equal(declared.verdict, 'PASS', `a member's declared platform skip must be honoured in release mode (reasons: ${(declared.reasons || []).join('; ')})`);
  assert.equal(undeclared.verdict, 'FAIL', 'an UNDECLARED skip on a bundle member is still refused');
  assert.ok((undeclared.reasons || []).some((reason) => /unexpected skip/.test(reason)), `the undeclared reason must name the unexpected skip: ${(undeclared.reasons || []).join('; ')}`);
});
