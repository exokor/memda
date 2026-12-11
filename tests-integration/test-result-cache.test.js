'use strict';
// @test-inputs: ../packages/ctm/tests/geometry-output-quiet-refit.test.js ../packages/ctm/tests/terminal-history-viewport.01.test.js
// @test-inputs: ../packages/ctm/tests/helpers/load-memda-session-dependencies.js ../packages/ctm/bin/dashboard-client-source.js
// @test-inputs: ./ledger-merge-drivers.test.js ./test-file-count-lint.test.js

// Correctness tests for the input-digest and green-result-cache modules, run
// against synthetic git fixture trees under os.tmpdir() (never in-tree).
// Root tier (isolated-commit ceiling bump per the file-count lint).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const acorn = require('../node_modules/acorn');
const graphLib = require('../tools/test-impact-graph');
const { loadOrBuildGraph } = graphLib;
const { annotateCacheEligibility } = require('../tools/test-runner-adapter');
const { assetScopeFor, blobShaMap, closureFor, componentAssetDigest, digestForTest, isComponentAssetPath, parseDeclaredInputs, toolchainEntrySha } = require('../tools/test-input-digest');
// The digest MODEL's fileTimeoutMs inputs are the tier policy's own numbers
// (tools/lib-test-env.js TIER_FILE_TIMEOUT_MS). They are hashed model fields, NOT this
// file's runtime guards: nothing here schedules, waits on or bounds a deadline with them.
const { TIER_FILE_TIMEOUT_MS } = require('../tools/lib-test-env');
const resultCache = require('../tools/test-result-cache');
const { fCacheEWorld, cleanAttempt, nativePassRow, failedNativeRow, writeSourceReceipt,
  recordMetadata, recordAgedRow, consumerOptions } = require('../tests/helpers/cache-evidence');
const { createTestResult } = require('../tools/test-result-schema');
// This tree's own directory names and a git-less blob map (tests/helpers/tree-layout.js).
const { CTM_DIR, AGENT_DIR, BIN_DIR, ALL_LOCKFILES, treeBlobShaMap } = require('../tests/helpers/tree-layout');
const { projectDirs } = require('../tools/lib-repo-layout');
const ROOT_DIRS = Object.freeze([CTM_DIR, AGENT_DIR, projectDirs()['shared-storage'], BIN_DIR]); // layout table, never literals

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function gitFixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-result-cache-fixture-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  return root;
}

const BASE_FILES = {
  'tools/lib-test-env.js': fs.readFileSync(path.join(__dirname, '..', 'tools', 'lib-test-env.js'), 'utf8'),
  'tools/test-runner-adapter.js': 'module.exports = {};\n',
  'tools/test-process-launcher.js': 'module.exports = {};\n',
  'packages/ctm/lib/helper.js': 'module.exports = { greet: () => "hi" };\n',
  'packages/ctm/tests/example.test.js': "const helper = require('../lib/helper');\nrequire('node:test')('example', () => { helper.greet(); });\n",
  'packages/ctm/public/app.json': '{"version":1}\n',
};

function baseDigest(root) {
  const { graph } = loadOrBuildGraph(root, { roots: ROOT_DIRS });
  const blobShaOf = blobShaMap(root);
  return digestForTest('packages/ctm/tests/example.test.js', {
    graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf,
  });
}

function emptyDigestRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-input-digest-pure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function pureDigest(graph, blobShaOf, rootDir) {
  return digestForTest('tests/read-source.test.js', {
    graph,
    rootDir,
    tier: 'unit',
    fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit,
    resourceClass: ['pure'],
    component: 'root',
    blobShaOf,
    assetDigestFor: () => 'fixed-unit-asset-digest',
  });
}

function sourceReadRows(result) {
  return result.manifest.filter(([kind]) => kind === 'source-read');
}

test('loader source authority includes exact parsed and reused records, never synthetic targets', () => {
  const root = gitFixture({ ...BASE_FILES, 'proj/tests/a.test.js': "require('../lib/helper');\n", 'proj/lib/helper.js': 'module.exports = 1;\n' });
  try {
    const cachePath = path.join(root, 'graph.json');
    const first = loadOrBuildGraph(root, { roots: ['proj/tests'], cachePath });
    assert.ok(first.graph.edges.has('proj/lib/helper.js'));
    assert.ok(first.sourceAuthority, 'the loader must expose the actual assembled records');
    assert.equal(first.sourceAuthority.root, fs.realpathSync(root));
    assert.deepEqual(first.sourceAuthority.roots, ['proj/tests']);
    assert.equal(first.sourceAuthority.records.has('proj/lib/helper.js'), false, 'a synthetic edge is not a parsed source record');
    assert.equal(first.sourceAuthority.records.get('proj/tests/a.test.js').blobSha, blobShaMap(root).get('proj/tests/a.test.js'));
    const warm = loadOrBuildGraph(root, { roots: ['proj/tests'], cachePath });
    assert.equal(warm.reparsed, 0);
    assert.deepEqual([...warm.sourceAuthority.records], [...first.sourceAuthority.records]);
    fs.writeFileSync(path.join(root, 'proj/tests/a.test.js'), "require('../lib/helper'); // changed\n");
    const changed = loadOrBuildGraph(root, { roots: ['proj/tests'], cachePath });
    assert.equal(changed.reparsed, 1);
    assert.notEqual(changed.sourceAuthority.records.get('proj/tests/a.test.js').blobSha, first.sourceAuthority.records.get('proj/tests/a.test.js').blobSha);
    assert.equal(changed.sourceAuthority.records.get('proj/tests/a.test.js').blobSha, blobShaMap(root).get('proj/tests/a.test.js'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('loader refreshes an old record without actual parsed-byte evidence and reports scan errors', () => {
  const root = gitFixture({ ...BASE_FILES, 'proj/a.js': 'function broken( {\n' });
  try {
    const cachePath = path.join(root, 'graph.json');
    const first = loadOrBuildGraph(root, { roots: ['proj'], cachePath });
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    delete cached.records['proj/a.js'].contentBlobSha;
    fs.writeFileSync(cachePath, JSON.stringify(cached));
    const fresh = loadOrBuildGraph(root, { roots: ['proj'], cachePath });
    assert.equal(fresh.reparsed, 1);
    assert.ok(fresh.sourceAuthority.records.get('proj/a.js').scanError);
    assert.equal(fresh.sourceAuthority.records.get('proj/a.js').blobSha, blobShaMap(root).get('proj/a.js'));
    assert.ok(first.graph.scanErrors.has('proj/a.js'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('historical nested file-only key is policy-blind while common-root covered keys track runner identity', () => {
  const root = gitFixture({ ...BASE_FILES, 'proj/tests/a.test.js': "require('../lib/helper');\n", 'proj/lib/helper.js': 'module.exports = 1;\n' });
  try {
    const projectRoot = path.join(root, 'proj');
    const nested = blobShaMap(projectRoot);
    const full = blobShaMap(root);
    const oldGraph = graphLib.buildGraph(projectRoot);
    const fullGraph = graphLib.buildGraph(root, { roots: ['proj', 'bin'] });
    const opts = { tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'root' };
    const before = digestForTest('tests/a.test.js', { ...opts, rootDir: projectRoot, graph: oldGraph, blobShaOf: nested });
    const known = digestForTest('proj/tests/a.test.js', { ...opts, rootDir: root, graph: fullGraph, blobShaOf: full });
    fs.writeFileSync(path.join(root, 'tools/test-process-launcher.js'), '// changed policy\n');
    git(root, ['add', 'tools/test-process-launcher.js']);
    git(root, ['commit', '-qm', 'changed fixture runner policy']);
    const after = digestForTest('tests/a.test.js', { ...opts, rootDir: projectRoot, graph: oldGraph, blobShaOf: blobShaMap(projectRoot) });
    const corrected = digestForTest('proj/tests/a.test.js', { ...opts, rootDir: root, graph: fullGraph, blobShaOf: blobShaMap(root) });
    assert.equal(before.digest, after.digest);
    assert.notEqual(known.digest, corrected.digest);
    assert.notEqual(corrected.digest, after.digest);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('closureFor returns the file itself plus its transitive forward closure', () => {
  const root = gitFixture(BASE_FILES);
  try {
    const { graph } = loadOrBuildGraph(root, { roots: ROOT_DIRS });
    const closure = closureFor(graph, 'packages/ctm/tests/example.test.js');
    assert.ok(closure.has('packages/ctm/tests/example.test.js'));
    assert.ok(closure.has('packages/ctm/lib/helper.js'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Editing one leaf module invalidates exactly the files whose closure
// contains it.
test('editing a closure member changes the digest; editing an unrelated file does not', () => {
  const root = gitFixture(BASE_FILES);
  try {
    const before = baseDigest(root);

    fs.writeFileSync(path.join(root, 'packages/ctm/lib/helper.js'), 'module.exports = { greet: () => "bye" };\n');
    const afterClosureEdit = baseDigest(root);
    assert.notEqual(afterClosureEdit.digest, before.digest, 'editing a closure member must change the digest');

    // Revert, then edit a file OUTSIDE this test's closure and outside its
    // component asset set -- the digest must be unchanged.
    fs.writeFileSync(path.join(root, 'packages/ctm/lib/helper.js'), BASE_FILES['packages/ctm/lib/helper.js']);
    const unrelated = path.join(root, 'packages/agent/unrelated.js');
    fs.mkdirSync(path.dirname(unrelated), { recursive: true });
    fs.writeFileSync(unrelated, 'module.exports = 1;\n');
    const afterUnrelatedEdit = baseDigest(root);
    assert.equal(afterUnrelatedEdit.digest, before.digest, 'an unrelated file outside the closure/component must not change the digest');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Editing a public/*.json fixture under a component invalidates every
// cached file of that component (via componentAssetDigest) and none of the
// other components'.
test('editing a public/*.json asset changes the component asset digest, scoped to that component only', () => {
  const root = gitFixture({
    ...BASE_FILES,
    'packages/agent/data/seed.json': '{"seed":1}\n',
  });
  try {
    const blobShaBefore = blobShaMap(root);
    const ctmAssetBefore = componentAssetDigest(root, 'ctm', { blobShaOf: blobShaBefore });
    const memdaAssetBefore = componentAssetDigest(root, 'memda', { blobShaOf: blobShaBefore });

    fs.writeFileSync(path.join(root, 'packages/ctm/public/app.json'), '{"version":2}\n');
    const blobShaAfter = blobShaMap(root);
    const ctmAssetAfter = componentAssetDigest(root, 'ctm', { blobShaOf: blobShaAfter });
    const memdaAssetAfter = componentAssetDigest(root, 'memda', { blobShaOf: blobShaAfter });

    assert.notEqual(ctmAssetAfter, ctmAssetBefore, 'the ctm component asset digest must change');
    assert.equal(memdaAssetAfter, memdaAssetBefore, 'the memda component asset digest must NOT change');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('componentAssetDigest excludes JS, docs/, *.md, tests/.results and tests/.deflake', () => {
  const root = gitFixture({
    ...BASE_FILES,
    'packages/ctm/docs/notes.html': '<p>notes</p>\n',
    'packages/ctm/README.md': '# readme\n',
  });
  try {
    const blobShaOf = blobShaMap(root);
    const before = componentAssetDigest(root, 'ctm', { blobShaOf });

    fs.mkdirSync(path.join(root, 'packages/ctm/tests/.results'), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages/ctm/tests/.results/plan-1-1.json'), '{}\n');
    fs.writeFileSync(path.join(root, 'packages/ctm/docs/notes.html'), '<p>changed</p>\n');
    fs.writeFileSync(path.join(root, 'packages/ctm/README.md'), '# changed\n');
    fs.writeFileSync(path.join(root, 'packages/ctm/lib/helper.js'), 'module.exports = { greet: () => "changed js" };\n');

    const blobShaAfter = blobShaMap(root);
    const after = componentAssetDigest(root, 'ctm', { blobShaOf: blobShaAfter });
    assert.equal(after, before, 'docs/, *.md, tests/.results and JS edits must not move the asset digest');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assetScopeFor is served for non-unit tiers and server-spawning unit files, static otherwise', () => {
  assert.equal(assetScopeFor({ tier: 'unit', resourceClass: ['pure'] }), 'static');
  assert.equal(assetScopeFor({ tier: 'unit', resourceClass: [] }), 'static');
  assert.equal(assetScopeFor({ tier: 'unit' }), 'static');
  assert.equal(assetScopeFor({ tier: 'unit', resourceClass: ['local-server'] }), 'served');
  assert.equal(assetScopeFor({ tier: 'unit', resourceClass: ['spawns-server'] }), 'served');
  assert.equal(assetScopeFor({ tier: 'integration', resourceClass: ['pure'] }), 'served');
  assert.equal(assetScopeFor({ tier: 'e2e' }), 'served');
});

test('isComponentAssetPath excludes lint/ in both scopes and public/ only in the static scope', () => {
  for (const scope of ['served', 'static']) {
    assert.equal(isComponentAssetPath('packages/ctm/lint/x.json', scope), false, `lint/ excluded in ${scope}`);
    assert.equal(isComponentAssetPath('lint/x.json', scope), false);
    assert.equal(isComponentAssetPath('packages/ctm/lib/x.json', scope), true);
  }
  assert.equal(isComponentAssetPath('packages/ctm/public/index.html'), true, 'default scope is served');
  assert.equal(isComponentAssetPath('packages/ctm/public/index.html', 'served'), true);
  assert.equal(isComponentAssetPath('packages/ctm/public/index.html', 'static'), false);
});

test('scoped asset digest: static unit files ignore public/ and lint/, served files key on public/', () => {
  const file = 'packages/ctm/tests/a.test.js';
  const graph = { edges: new Map([[file, new Set()]]), readEdges: new Map() };
  const base = () => new Map([
    [file, 'test'],
    ['packages/ctm/public/index.html', 'html1'],
    ['packages/ctm/lint/x.json', 'lint1'],
    ['packages/ctm/lib/x.json', 'lib1'],
  ]);
  const digestOf = (blobShaOf, opts) => digestForTest(file, { graph, rootDir: os.tmpdir(), component: 'ctm', blobShaOf, fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, ...opts });
  const staticOpts = { tier: 'unit', resourceClass: ['pure'] };
  const servedOpts = { tier: 'unit', resourceClass: ['local-server'] };
  const integrationOpts = { tier: 'integration', resourceClass: ['pure'] };
  const mutated = (key, sha) => { const m = base(); m.set(key, sha); return m; };

  const staticBase = digestOf(base(), staticOpts);
  assert.ok(staticBase.manifest.some(([k, n, v]) => k === 'toolchain' && n === 'assetScope' && v === 'static'));
  assert.equal(digestOf(mutated('packages/ctm/public/index.html', 'html2'), staticOpts).digest, staticBase.digest);
  assert.equal(digestOf(mutated('packages/ctm/lint/x.json', 'lint2'), staticOpts).digest, staticBase.digest);
  assert.notEqual(digestOf(mutated('packages/ctm/lib/x.json', 'lib2'), staticOpts).digest, staticBase.digest);

  for (const opts of [servedOpts, integrationOpts]) {
    const served = digestOf(base(), opts);
    assert.ok(served.manifest.some(([k, n, v]) => k === 'toolchain' && n === 'assetScope' && v === 'served'));
    assert.notEqual(digestOf(mutated('packages/ctm/public/index.html', 'html2'), opts).digest, served.digest);
    assert.equal(digestOf(mutated('packages/ctm/lint/x.json', 'lint2'), opts).digest, served.digest);
    assert.notEqual(served.digest, staticBase.digest, 'scope participates in the digest');
  }
});

test('componentAssetDigest memoises per scope', () => {
  const blobShaOf = new Map([['packages/ctm/public/index.html', 'h'], ['packages/ctm/lib/x.json', 'l']]);
  const served = componentAssetDigest('/x', 'ctm', { blobShaOf, scope: 'served' });
  const stat = componentAssetDigest('/x', 'ctm', { blobShaOf, scope: 'static' });
  assert.notEqual(served, stat);
  assert.equal(componentAssetDigest('/x', 'ctm', { blobShaOf }), served);
  assert.equal(componentAssetDigest('/x', 'ctm', { blobShaOf, scope: 'static' }), stat);
});

// Changing process.version (simulated via an explicit toolchain input)
// or the tier/fileTimeoutMs changes every digest.
// Root tests can read a generated registry that sits outside every component
// asset root, so a registry change would not change their digests; the root
// component asset root must include that directory (tools/test-input-digest.js).
test('a change to bin/ownership-registry.json blob sha changes the root component asset digest', () => {
  const root = gitFixture({
    ...BASE_FILES,
    [`${BIN_DIR}/ownership-registry.json`]: '{"version":1,"entries":[]}\n',
  });
  try {
    const blobShaBefore = blobShaMap(root);
    const before = componentAssetDigest(root, 'root', { blobShaOf: blobShaBefore });

    fs.writeFileSync(path.join(root, BIN_DIR, 'ownership-registry.json'), '{"version":1,"entries":["tools/test-input-digest.js:node:child_process"]}\n');
    const blobShaAfter = blobShaMap(root);
    const after = componentAssetDigest(root, 'root', { blobShaOf: blobShaAfter });

    assert.notEqual(after, before, 'a bin/ownership-registry.json edit must change the root component asset digest');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a different tier, fileTimeoutMs, or resourceClass changes the digest', () => {
  const root = gitFixture(BASE_FILES);
  try {
    const { graph } = loadOrBuildGraph(root, { roots: ROOT_DIRS });
    const blobShaOf = blobShaMap(root);
    const base = digestForTest('packages/ctm/tests/example.test.js', {
      graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf,
    });
    const differentTier = digestForTest('packages/ctm/tests/example.test.js', {
      graph, rootDir: root, tier: 'integration', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf,
    });
    const differentTimeout = digestForTest('packages/ctm/tests/example.test.js', {
      graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.integration, resourceClass: ['pure'], component: 'ctm', blobShaOf,
    });
    const differentResourceClass = digestForTest('packages/ctm/tests/example.test.js', {
      graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['filesystem'], component: 'ctm', blobShaOf,
    });
    assert.notEqual(differentTier.digest, base.digest);
    assert.notEqual(differentTimeout.digest, base.digest);
    assert.notEqual(differentResourceClass.digest, base.digest);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the toolchain line includes the 24 hermeticity key NAMES and NODE_OPTIONS -- changing NODE_OPTIONS changes the digest', () => {
  const root = gitFixture(BASE_FILES);
  const originalNodeOptions = process.env.NODE_OPTIONS;
  try {
    const { graph } = loadOrBuildGraph(root, { roots: ROOT_DIRS });
    const blobShaOf = blobShaMap(root);
    delete process.env.NODE_OPTIONS;
    const before = digestForTest('packages/ctm/tests/example.test.js', {
      graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf,
    });
    process.env.NODE_OPTIONS = '--some-flag';
    const after = digestForTest('packages/ctm/tests/example.test.js', {
      graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf,
    });
    assert.notEqual(after.digest, before.digest);
  } finally {
    if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = originalNodeOptions;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('source reads by a test and an imported helper invalidate its digest', (t) => {
  const root = emptyDigestRoot(t);
  const graph = {
    edges: new Map([
      ['tests/read-source.test.js', new Set(['tests/helpers/source-reader.js'])],
      ['tests/helpers/source-reader.js', new Set()],
    ]),
    readEdges: new Map([
      ['tests/read-source.test.js', new Set(['lib/direct-source.js'])],
      ['tests/helpers/source-reader.js', new Set(['lib/helper-source.js'])],
    ]),
  };
  const blobs = new Map([
    ['tests/read-source.test.js', 'test-v1'],
    ['tests/helpers/source-reader.js', 'helper-v1'],
    ['lib/direct-source.js', 'direct-v1'],
    ['lib/helper-source.js', 'helper-source-v1'],
  ]);
  const before = pureDigest(graph, blobs, root);
  assert.deepEqual(sourceReadRows(before), [
    ['source-read', 'lib/direct-source.js', 'direct-v1'],
    ['source-read', 'lib/helper-source.js', 'helper-source-v1'],
  ]);
  blobs.set('lib/direct-source.js', 'direct-v2');
  assert.notEqual(pureDigest(graph, blobs, root).digest, before.digest, 'a direct source read must invalidate');
  blobs.set('lib/direct-source.js', 'direct-v1');
  blobs.set('lib/helper-source.js', 'helper-source-v2');
  assert.notEqual(pureDigest(graph, blobs, root).digest, before.digest, 'a helper source read must invalidate');
});

test('source-read manifests track added, removed, and deleted read targets', (t) => {
  const root = emptyDigestRoot(t);
  const graph = {
    edges: new Map([['tests/read-source.test.js', new Set()]]),
    readEdges: new Map([['tests/read-source.test.js', new Set(['lib/kept.js'])]]),
  };
  const blobs = new Map([
    ['tests/read-source.test.js', 'test-v1'],
    ['lib/kept.js', 'kept-v1'],
    ['lib/added.js', 'added-v1'],
  ]);
  const before = pureDigest(graph, blobs, root);
  graph.readEdges.get('tests/read-source.test.js').add('lib/added.js');
  const added = pureDigest(graph, blobs, root);
  assert.notEqual(added.digest, before.digest);
  graph.readEdges.get('tests/read-source.test.js').delete('lib/added.js');
  const removed = pureDigest(graph, blobs, root);
  assert.equal(removed.digest, before.digest);
  blobs.delete('lib/kept.js');
  const deleted = pureDigest(graph, blobs, root);
  assert.notEqual(deleted.digest, before.digest);
  assert.deepEqual(sourceReadRows(deleted), [['source-read', 'lib/kept.js', '']]);
});

test('source reads are deduplicated and do not execute a read target closure', (t) => {
  const root = emptyDigestRoot(t);
  const graph = {
    edges: new Map([
      ['tests/read-source.test.js', new Set(['tests/helpers/source-reader.js'])],
      ['tests/helpers/source-reader.js', new Set()],
      ['lib/read-target.js', new Set(['lib/read-target-import.js'])],
    ]),
    readEdges: new Map([
      ['tests/read-source.test.js', new Set(['lib/read-target.js'])],
      ['tests/helpers/source-reader.js', new Set(['lib/read-target.js'])],
      ['lib/read-target.js', new Set(['lib/read-target-further-read.js'])],
    ]),
  };
  const blobs = new Map([
    ['tests/read-source.test.js', 'test-v1'],
    ['tests/helpers/source-reader.js', 'helper-v1'],
    ['lib/read-target.js', 'target-v1'],
    ['lib/read-target-import.js', 'target-import-v1'],
    ['lib/read-target-further-read.js', 'target-further-read-v1'],
    ['lib/unrelated.js', 'unrelated-v1'],
  ]);
  const before = pureDigest(graph, blobs, root);
  assert.deepEqual(sourceReadRows(before), [['source-read', 'lib/read-target.js', 'target-v1']]);
  blobs.set('lib/read-target-import.js', 'target-import-v2');
  assert.equal(pureDigest(graph, blobs, root).digest, before.digest, 'imports of a read-only target are not executed inputs');
  blobs.set('lib/read-target-further-read.js', 'target-further-read-v2');
  assert.equal(pureDigest(graph, blobs, root).digest, before.digest, 'further reads of a read-only target are not executed inputs');
  blobs.set('lib/unrelated.js', 'unrelated-v2');
  assert.equal(pureDigest(graph, blobs, root).digest, before.digest, 'unrelated JavaScript remains outside the fingerprint');
});

test('an independently imported source-read target invalidates normally and old graphs remain import-only', (t) => {
  const root = emptyDigestRoot(t);
  const graph = {
    edges: new Map([['tests/read-source.test.js', new Set(['lib/source.js'])], ['lib/source.js', new Set()]]),
    readEdges: new Map([['tests/read-source.test.js', new Set(['lib/source.js'])]]),
  };
  const blobs = new Map([['tests/read-source.test.js', 'test-v1'], ['lib/source.js', 'source-v1']]);
  const before = pureDigest(graph, blobs, root);
  assert.ok(before.manifest.some((row) => row[0] === 'closure' && row[1] === 'lib/source.js'));
  assert.deepEqual(sourceReadRows(before), [['source-read', 'lib/source.js', 'source-v1']]);
  blobs.set('lib/source.js', 'source-v2');
  assert.notEqual(pureDigest(graph, blobs, root).digest, before.digest, 'a normal import still invalidates');
  const importOnly = pureDigest({ edges: graph.edges }, new Map([['tests/read-source.test.js', 'test-v1'], ['lib/source.js', 'source-v1']]), root);
  const explicitEmptyReads = pureDigest({ edges: graph.edges, readEdges: new Map() }, new Map([['tests/read-source.test.js', 'test-v1'], ['lib/source.js', 'source-v1']]), root);
  assert.equal(importOnly.digest, explicitEmptyReads.digest, 'old graphs without readEdges retain import-only behavior');
});

test('contract test globs fingerprint direct and nested matching specs without widening exact or nonmatching members', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-input-digest-contract-glob-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'test-contracts.json'), JSON.stringify({
    version: 1,
    contracts: [
      {
        tests: ['packages/ctm/tests/rendering/**/*.spec.js'],
        inputs: ['packages/ctm/lib/served/**/*.js'],
      },
      {
        tests: ['tests/exact-contract.test.js'],
        inputs: ['shared/exact-contract-input.js'],
      },
    ],
  }));
  const direct = 'packages/ctm/tests/rendering/direct.spec.js';
  const nested = 'packages/ctm/tests/rendering/nested/deep.spec.js';
  const exact = 'tests/exact-contract.test.js';
  const nonmatch = 'packages/ctm/tests/rendering/not-a-spec.test.js';
  const blobs = new Map([
    [direct, 'direct-v1'], [nested, 'nested-v1'], [exact, 'exact-v1'], [nonmatch, 'nonmatch-v1'],
    ['packages/ctm/lib/served/direct.js', 'served-direct-v1'],
    ['packages/ctm/lib/served/nested/module.js', 'served-nested-v1'],
    ['shared/exact-contract-input.js', 'exact-input-v1'],
    ['packages/ctm/lib/unrelated.js', 'unrelated-v1'],
  ]);
  const graph = { edges: new Map([[direct, new Set()], [nested, new Set()], [exact, new Set()], [nonmatch, new Set()]]) };
  const digest = (file) => digestForTest(file, {
    graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf: blobs,
    assetDigestFor: () => 'fixed-unit-asset-digest',
  });
  const inputRows = (result) => result.manifest.filter(([kind]) => kind === 'contract-input');
  const directBefore = digest(direct);
  const nestedBefore = digest(nested);
  assert.deepEqual(inputRows(directBefore), [
    ['contract-input', 'packages/ctm/lib/served/direct.js', 'served-direct-v1'],
    ['contract-input', 'packages/ctm/lib/served/nested/module.js', 'served-nested-v1'],
  ]);
  assert.deepEqual(inputRows(nestedBefore), inputRows(directBefore), 'the **/ pattern includes a direct and nested rendering spec');
  assert.deepEqual(inputRows(digest(exact)), [['contract-input', 'shared/exact-contract-input.js', 'exact-input-v1']], 'exact test names retain compatibility');
  const nonmatchBefore = digest(nonmatch);
  assert.deepEqual(inputRows(nonmatchBefore), []);
  blobs.set('packages/ctm/lib/served/direct.js', 'served-direct-v2');
  const directAfterInput = digest(direct);
  assert.notEqual(directAfterInput.digest, directBefore.digest, 'a matching contract JS input must invalidate');
  assert.notEqual(digest(nested).digest, nestedBefore.digest, 'the same matching input invalidates nested specs');
  assert.equal(digest(nonmatch).digest, nonmatchBefore.digest, 'a nonmatching test must not inherit contract inputs');
  blobs.set('packages/ctm/lib/unrelated.js', 'unrelated-v2');
  assert.equal(digest(direct).digest, directAfterInput.digest, 'an unrelated JavaScript blob is outside the input pattern');
});

// Lockfiles are cache inputs. A dependency bump must not
// keep old cached PASSes, so every file's digest carries all three lockfiles.
test('one byte in a lockfile changes the digest of a CTM test file and of a root test file; no change keeps them identical', () => {
  const root = gitFixture({
    ...BASE_FILES,
    'tests/root-example.test.js': "require('node:test')('root example', () => {});\n",
    'package-lock.json': '{"lockfileVersion":3,"root":1}\n',
    [`${CTM_DIR}/package-lock.json`]: '{"lockfileVersion":3,"ctm":1}\n',
    [`${AGENT_DIR}/package-lock.json`]: '{"lockfileVersion":3,"memda":1}\n',
  });
  try {
    const { graph } = loadOrBuildGraph(root, { roots: [...ROOT_DIRS, 'tests'] });
    const digests = () => {
      const blobShaOf = blobShaMap(root);
      const common = { graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], blobShaOf, assetDigestFor: () => 'fixed-asset-digest' };
      return {
        ctm: digestForTest('packages/ctm/tests/example.test.js', { ...common, component: 'ctm' }),
        root: digestForTest('tests/root-example.test.js', { ...common, component: 'root' }),
      };
    };
    const lockRows = (result) => result.manifest.filter(([kind, key]) => kind === 'toolchain' && String(key).startsWith('lockfile:'));
    const before = digests();
    // The product manifest pushes the three lockfile rows and then SORTS by key, so the expected
    // order is the sorted one. Deriving the list from this tree's own directory names keeps the
    // expected keys correct.
    assert.deepEqual(lockRows(before.ctm).map(([, key]) => key), ALL_LOCKFILES.map((lock) => `lockfile:${lock}`));
    for (const [, , sha] of lockRows(before.ctm)) assert.match(sha, /^[0-9a-f]{40}$/, 'blobShaMap supplies a real blob sha for each tracked lockfile');

    const unchanged = digests();
    assert.equal(unchanged.ctm.digest, before.ctm.digest);
    assert.equal(unchanged.root.digest, before.root.digest);

    fs.writeFileSync(path.join(root, `${CTM_DIR}/package-lock.json`), '{"lockfileVersion":3,"ctm":2}\n');
    const bumped = digests();
    assert.notEqual(bumped.ctm.digest, before.ctm.digest, 'a CTM lockfile byte invalidates a CTM test file');
    assert.notEqual(bumped.root.digest, before.root.digest, 'a CTM lockfile byte invalidates a root test file');

    for (const lock of ALL_LOCKFILES.filter((name) => name !== `${CTM_DIR}/package-lock.json`)) {
      const base = digests();
      fs.writeFileSync(path.join(root, lock), '{"lockfileVersion":3,"edited":true}\n');
      const edited = digests();
      assert.notEqual(edited.ctm.digest, base.ctm.digest, `${lock} invalidates a CTM test file`);
      assert.notEqual(edited.root.digest, base.root.digest, `${lock} invalidates a root test file`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a fixture without any lockfile records "absent" in the manifest instead of crashing', () => {
  const root = gitFixture(BASE_FILES);
  try {
    const result = baseDigest(root);
    const rows = result.manifest.filter(([kind, key]) => kind === 'toolchain' && String(key).startsWith('lockfile:'));
    assert.deepEqual(rows, ALL_LOCKFILES.map((lock) => ['toolchain', `lockfile:${lock}`, 'absent']));
    assert.match(result.digest, /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('blobShaMap: preserves clean index shas, hashes dirty regular files, drops deleted/nonregular paths, and fails closed on stat errors', (t) => {
  const root = gitFixture({ ...BASE_FILES, '.node-version': '22\n', '.gitignore': 'ignored.txt\n' });
  try {
    const link = path.join(root, 'tracked-link');
    fs.symlinkSync('packages/ctm/lib/helper.js', link);
    git(root, ['add', 'tracked-link']);
    git(root, ['commit', '-qm', 'tracked link']);
    const before = blobShaMap(root);
    const indexSha = before.get('packages/ctm/lib/helper.js');
    assert.ok(/^[0-9a-f]{40}$/.test(indexSha));
    const hiddenSha = git(root, ['rev-parse', 'HEAD:.node-version']).trim();
    assert.equal(before.get('.node-version'), hiddenSha);
    assert.equal(before.get('tracked-link'), git(root, ['rev-parse', 'HEAD:tracked-link']).trim());

    fs.writeFileSync(path.join(root, 'packages/ctm/lib/helper.js'), 'module.exports = { greet: () => "dirty" };\n');
    fs.writeFileSync(path.join(root, 'packages/ctm/lib/new-file.js'), 'module.exports = 2;\n');
    fs.unlinkSync(path.join(root, 'packages/ctm/public/app.json'));
    fs.writeFileSync(path.join(root, 'ignored.txt'), 'ignored\n');
    fs.unlinkSync(link);
    fs.symlinkSync(CTM_DIR, link);
    for (const [name, target] of [['linked-sibling', CTM_DIR], ['dangling-link', 'missing-target'], ['file-link', 'packages/ctm/lib/helper.js']]) {
      fs.symlinkSync(target, path.join(root, name));
    }
    const after = blobShaMap(root);
    assert.notEqual(after.get('packages/ctm/lib/helper.js'), indexSha);
    assert.ok(/^[0-9a-f]{40}$/.test(after.get('packages/ctm/lib/new-file.js')));
    assert.equal(after.has('packages/ctm/public/app.json'), false);
    assert.equal(after.get('.node-version'), hiddenSha);
    for (const name of ['tracked-link', 'linked-sibling', 'dangling-link', 'file-link', 'ignored.txt']) assert.equal(after.has(name), false, name);
    const lstat = fs.lstatSync;
    for (const code of ['EACCES', 'EIO', 'ENOENT']) {
      const error = Object.assign(new Error(`stat failed: ${code}`), { code });
      const stat = t.mock.method(fs, 'lstatSync', (file, ...args) => {
        if (file === path.join(root, 'packages/ctm/lib/helper.js')) throw error;
        return lstat(file, ...args);
      });
      try { assert.throws(() => blobShaMap(root), (caught) => caught === error); } finally { stat.mock.restore(); }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// tools/test-result-cache.js: lookup/record/eligible/prune semantics.
// ---------------------------------------------------------------------------

function makeCacheDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'test-result-cache-dir-'));
}

test('record/lookup round-trip a PASS row bound to real source evidence; a miss returns null', () => {
  const world = fCacheEWorld();
  try {
    assert.equal(resultCache.lookup(world.digest, { dir: world.dir }), null);
    writeSourceReceipt(world);
    recordMetadata(world);
    const hit = resultCache.lookup(world.digest, { dir: world.dir });
    assert.equal(hit.verdict, 'PASS');
    assert.equal(hit.file, world.file);
    assert.ok(hit.hostId);
    assert.ok(hit.recordedAt);
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('record refuses a verdict that is neither PASS nor FAIL (never records FLAKY/CACHED)', () => {
  const dir = makeCacheDir();
  try {
    assert.throws(() => resultCache.record('a'.repeat(64), { verdict: 'FLAKY' }, { dir }), /PASS or FAIL/);
    assert.throws(() => resultCache.record('a'.repeat(64), { verdict: 'CACHED' }, { dir }), /PASS or FAIL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a FAIL row is stored and returned by lookup, but is never a PASS hit', () => {
  const world = fCacheEWorld({ digest: 'c'.repeat(64) });
  try {
    writeSourceReceipt(world, { verdict: 'FAIL', rows: [failedNativeRow(world)] });
    resultCache.record(world.digest, { verdict: 'FAIL', file: world.file, tree: world.tree, receiptPath: world.receiptPath }, { dir: world.dir });
    const hit = resultCache.lookup(world.digest, { dir: world.dir });
    assert.equal(hit.verdict, 'FAIL');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('eligible(): unit/integration + pure/filesystem/local-server only; e2e/slow/rendering/quarantined/undeclared-dynamic are never eligible', () => {
  assert.equal(resultCache.eligible('tests/x.test.js', { tier: 'unit', resourceClass: ['pure'] }), true);
  assert.equal(resultCache.eligible('tests-integration/x.test.js', { tier: 'integration', resourceClass: ['local-server'] }), true);
  assert.equal(resultCache.eligible('tests-integration/x.test.js', { tier: 'integration', resourceClass: ['filesystem'] }), true);
  assert.equal(resultCache.eligible('tests-e2e/x.test.js', { tier: 'e2e', resourceClass: ['pure'] }), false);
  assert.equal(resultCache.eligible('tests-slow/x.test.js', { tier: 'slow', resourceClass: ['pure'] }), false);
  assert.equal(resultCache.eligible('tests/rendering/x.test.js', { tier: 'unit', resourceClass: ['pure'] }), false);
  assert.equal(resultCache.eligible('tests/x.test.js', { tier: 'unit', resourceClass: ['pure'], quarantine: true }), false);
  assert.equal(resultCache.eligible('tests/x.test.js', { tier: 'unit', resourceClass: ['pure'], undeclaredDynamic: true }), false);
  assert.equal(resultCache.eligible('tests/x.test.js', { tier: 'unit', resourceClass: ['platform-service'] }), false);
  assert.equal(resultCache.eligible('tests/x.test.js', { tier: 'unit', resourceClass: ['browser'] }), false);
  assert.equal(resultCache.eligible('tests/x.test.js', { tier: 'unit', resourceClass: ['sqlite-writer:ctm/tests/x.test.js'] }), false);
});

test('eligible(): a file with a counted flake-store row in the last 14 days is ineligible; an older row is not', () => {
  const dir = makeCacheDir();
  const ledgerPath = path.join(dir, 'flake-events.jsonl');
  const now = new Date('2026-09-22T00:00:00Z');
  const recentTs = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const oldTs = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(ledgerPath, `${JSON.stringify({ file: 'tests/recent.test.js', ts: recentTs })}\n${JSON.stringify({ file: 'tests/old.test.js', ts: oldTs })}\n`);
  try {
    assert.equal(resultCache.eligible('tests/recent.test.js', { tier: 'unit', resourceClass: ['pure'], ledgerPath, now }), false);
    assert.equal(resultCache.eligibilityDecision('tests/recent.test.js', { tier: 'unit', ledgerPath, now }).reason, 'recent-flake');
    assert.equal(resultCache.eligible('tests/old.test.js', { tier: 'unit', resourceClass: ['pure'], ledgerPath, now }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('eligible(): starved, burst and infra rows no longer make a file ineligible; an assertion flake still does', () => {
  const dir = makeCacheDir();
  const ledgerPath = path.join(dir, 'flake-events.jsonl');
  const now = new Date('2026-09-22T00:00:00Z');
  const ts = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const rows = [
    { file: 'tests/starved.test.js', ts, kind: 'flaky', cause: 'starved' },
    { file: 'tests/burst.test.js', ts, kind: 'burst' },
    { file: 'tests/infra.test.js', ts, kind: 'flaky', cause: 'infra' },
    { file: 'tests/assertion.test.js', ts, kind: 'flaky', cause: 'assertion' },
    { file: 'tests/other-project.test.js', ts, project: 'memda', kind: 'flaky', cause: 'assertion' },
  ];
  fs.writeFileSync(ledgerPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const eligibleFile = (file, extra = {}) => resultCache.eligible(file, { tier: 'unit', resourceClass: ['pure'], ledgerPath, now, ...extra });
  try {
    assert.equal(eligibleFile('tests/starved.test.js'), true);
    assert.equal(eligibleFile('tests/burst.test.js'), true);
    assert.equal(eligibleFile('tests/infra.test.js'), true);
    assert.equal(eligibleFile('tests/assertion.test.js'), false);
    assert.equal(eligibleFile('tests/other-project.test.js', { project: 'ctm' }), true, 'the store is shared: another project\'s flake does not count');
    assert.equal(eligibleFile('tests/other-project.test.js', { project: 'memda' }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prune() removes rows older than maxAgeDays and leaves recent ones', () => {
  const world = fCacheEWorld({ digest: 'f'.repeat(64) });
  const dir = world.dir;
  const now = new Date('2026-09-22T00:00:00Z');
  const oldDigest = 'e'.repeat(64);
  try {
    writeSourceReceipt(world);
    recordAgedRow(world, oldDigest, 40, now, {
      verdict: 'PASS', file: 'old.test.js', tree: world.tree, receiptPath: path.join(world.producerRoot, 'results', 'absent-old.json'),
    });
    recordAgedRow(world, world.digest, 1, now, {
      verdict: 'PASS', file: world.file, tree: world.tree, receiptPath: world.receiptPath,
    });
    const { removed } = resultCache.prune({ maxAgeDays: 30, dir, now });
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(resultCache.cachePathFor(oldDigest, dir)), false, 'the stale metadata row is gone');
    assert.equal(fs.existsSync(resultCache.cachePathFor(world.digest, dir)), true);
    assert.ok(resultCache.lookup(world.digest, { dir }), 'a metadata row with a real source still resolves');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('defaultCacheDir honours XDG_CACHE_HOME and never touches ~/.cache in these tests', () => {
  const original = process.env.XDG_CACHE_HOME;
  try {
    process.env.XDG_CACHE_HOME = '/tmp/xdg-cache-test';
    assert.equal(resultCache.defaultCacheDir(), path.join('/tmp/xdg-cache-test', 'ctm-memda-test-results'));
  } finally {
    if (original === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = original;
  }
});

test('durableRunDir creates a private run dir under <cache>/runs/<kind> and never the real cache', () => {
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-run-xdg-'));
  try {
    const env = { XDG_CACHE_HOME: xdg };
    const first = resultCache.durableRunDir('prepush', { env, now: new Date('2026-10-03T12:34:56Z') });
    const second = resultCache.durableRunDir('prepush', { env });
    const parent = path.join(xdg, 'ctm-memda-test-results', 'runs', 'prepush');
    assert.equal(path.dirname(first), parent);
    assert.match(path.basename(first), /^prepush-20261003T123456-[A-Za-z0-9]{6}$/);
    assert.notEqual(first, second);
    assert.equal(fs.statSync(first).mode & 0o777, 0o700);
    assert.equal(fs.statSync(parent).mode & 0o777, 0o700);
  } finally {
    fs.rmSync(xdg, { recursive: true, force: true });
  }
});

test('pruneRunDirs keeps the newest N, deletes only older-than-maxAge beyond N, and never touches symlinks or files', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-run-dirs-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-run-outside-'));
  try {
    const now = new Date('2026-10-03T00:00:00Z');
    const day = 24 * 60 * 60 * 1000;
    const make = (name, ageDays) => {
      const dir = path.join(parent, name);
      fs.mkdirSync(dir);
      fs.utimesSync(dir, new Date(now.getTime() - ageDays * day), new Date(now.getTime() - ageDays * day));
      return dir;
    };
    const newest = make('d1', 1);
    const recentBeyondKeep = make('d2', 2);
    const oldKept = make('d3', 30);
    const oldBeyond = make('d4', 40);
    const oldest = make('d5', 50);
    const link = path.join(parent, 'link');
    fs.symlinkSync(outside, link);
    fs.utimesSync(outside, new Date(now.getTime() - 90 * day), new Date(now.getTime() - 90 * day));
    const file = path.join(parent, 'note.txt');
    fs.writeFileSync(file, 'x');
    fs.utimesSync(file, new Date(now.getTime() - 90 * day), new Date(now.getTime() - 90 * day));

    const result = resultCache.pruneRunDirs(parent, { keep: 3, maxAgeMs: 14 * day, now });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.removed.sort(), [oldBeyond, oldest].sort());
    for (const kept of [newest, recentBeyondKeep, oldKept, link, file, outside]) assert.ok(fs.existsSync(kept), kept);

    // within keep, nothing is removed even when old; within age, nothing is removed even beyond keep
    const none = resultCache.pruneRunDirs(parent, { keep: 1, maxAgeMs: 100 * day, now });
    assert.deepEqual(none.removed, []);
    assert.deepEqual(resultCache.pruneRunDirs(path.join(parent, 'absent')), { removed: [], errors: [] });
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// An unresolvable read of product source is never silently a non-dependency
// ---------------------------------------------------------------------------

function parseExpr(code) {
  const ast = acorn.parse(`(${code});`, { ecmaVersion: 'latest' });
  return ast.body[0].expression;
}

test('resolveSpecNode: branches (||, ??, ternary) resolve to every string branch; plain shapes are unchanged', () => {
  const none = new Map();
  assert.equal(graphLib.resolveSpecNode(parseExpr("'a.js'"), none), 'a.js');
  assert.equal(graphLib.resolveSpecNode(parseExpr("path.join(__dirname, '..', 'server.js')"), none), './../server.js');
  assert.deepEqual(graphLib.resolveSpecNode(parseExpr("'a.js' || 'b.js'"), none), ['a.js', 'b.js']);
  assert.deepEqual(graphLib.resolveSpecNode(parseExpr("process.env.X ?? 'b.js'"), none), 'b.js');
  assert.equal(graphLib.resolveSpecNode(parseExpr("process.env.X || path.join(__dirname, '..', 'server.js')"), none), './../server.js');
  assert.deepEqual(graphLib.resolveSpecNode(parseExpr("cond ? 'a.js' : 'b.js'"), none), ['a.js', 'b.js']);
  assert.equal(graphLib.resolveSpecNode(parseExpr("'a.js' || 'a.js'"), none), 'a.js', 'deduped');
  assert.equal(graphLib.resolveSpecNode(parseExpr('process.env.X || other.thing'), none), null);
  // require()/require.resolve() pass no constSpecs and are not widened.
  assert.equal(graphLib.resolveSpecNode(parseExpr("'a.js' || 'b.js'"), null), null);
  // A const bound to branches contributes every branch as a path.join base.
  const ast = acorn.parse("const R = process.env.R || path.join(__dirname, '..');\nconst S = path.join(R, 'server.js');\n", { ecmaVersion: 'latest' });
  const consts = graphLib.collectConstSpecs(ast);
  assert.equal(consts.get('R'), './..');
  assert.equal(consts.get('S'), './../server.js');
  const two = acorn.parse("const R = cond ? path.join(__dirname, 'a') : path.join(__dirname, 'b');\nconst S = path.join(R, 'x.js');\n", { ecmaVersion: 'latest' });
  assert.deepEqual(graphLib.collectConstSpecs(two).get('S'), ['./a/x.js', './b/x.js']);
});

test('parseFile: an env-override || read of server.js is a read edge, not an undeclared read', () => {
  const result = graphLib.parseFile('t.test.js', "const fs = require('fs'); const path = require('path');\nconst P = process.env.X || path.join(__dirname, '..', 'server.js');\nfs.readFileSync(P, 'utf8');\n");
  assert.deepEqual(result.readEdges, ['./../server.js']);
  assert.deepEqual(result.undeclaredSourceReads, []);
  assert.equal(result.dynamicCount, 0);
});

const UNDECLARED_FIXTURE = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const name = 'a';",
  "fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name + '.js'), 'utf8');",
  "require('node:test')('x', () => {});",
  '',
].join('\n');

function undeclaredFixture(testSource) {
  const root = gitFixture({
    'tools/lib-test-env.js': BASE_FILES['tools/lib-test-env.js'],
    'tools/test-runner-adapter.js': 'module.exports = {};\n',
    'tools/test-process-launcher.js': 'module.exports = {};\n',
    'proj/public/js/a.js': 'module.exports = 1;\n',
    'proj/public/js/b.js': 'module.exports = 2;\n',
    'proj/tests/x.test.js': testSource,
  });
  const loaded = loadOrBuildGraph(root, { roots: ['proj', 'bin'], cachePath: path.join(root, '.graph-cache.json') });
  const graph = loaded.graph;
  graph.cacheSource = loaded.sourceAuthority;
  const blobShaOf = blobShaMap(root);
  return { root, graph, blobShaOf };
}

function annotate({ root, graph, blobShaOf }) {
  const fileSpecs = [{ file: path.join(root, 'proj', 'tests', 'x.test.js'), resources: ['pure'] }];
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    annotateCacheEligibility(fileSpecs, {
      projectRoot: path.join(root, 'proj'), repoRoot: root, project: 'ctm', graph, blobShaOf,
      quarantinedFiles: new Set(), flakyFile: path.join(root, 'no-such-ledger.jsonl'), fileTimeoutFn: () => 60_000,
      toolchainIdentity: { root: fs.realpathSync(root), shas: Object.fromEntries([['adapterSha', 'tools/test-runner-adapter.js'], ['launcherSha', 'tools/test-process-launcher.js'], ['envLibSha', 'tools/lib-test-env.js']].map(([key, rel]) => [key, toolchainEntrySha(rel, { rootDir: root, shaOf: (r) => blobShaOf.get(r) || '' })])) },
    });
  } finally {
    process.stdout.write = original;
  }
  return { cache: fileSpecs[0].cache, output: lines.join('') };
}

test('an unresolvable computed read of public/ is uncached and loud; a @test-inputs header makes it eligible with source-read rows', (t) => {
  const bare = undeclaredFixture(UNDECLARED_FIXTURE);
  t.after(() => fs.rmSync(bare.root, { recursive: true, force: true }));
  assert.equal(bare.graph.undeclaredSourceReads.get('proj/tests/x.test.js').length, 1);
  assert.equal(bare.graph.undeclaredSourceReads.get('proj/tests/x.test.js')[0].line, 4);
  const noHeader = annotate(bare);
  assert.equal(noHeader.cache.eligible, false);
  assert.equal(noHeader.cache.reason, 'undeclared-source-read');
  assert.match(noHeader.output, /\[test-suite\] uncached: undeclared source read proj\/tests\/x\.test\.js:4 \(declare with \/\/ @test-inputs:\)/);

  const declared = undeclaredFixture(`// @test-inputs: ../public/js/*.js\n${UNDECLARED_FIXTURE}`);
  t.after(() => fs.rmSync(declared.root, { recursive: true, force: true }));
  const withHeader = annotate(declared);
  assert.equal(withHeader.cache.eligible, true, JSON.stringify(withHeader));
  assert.equal(withHeader.output, '');
  const digest = digestForTest('proj/tests/x.test.js', {
    graph: declared.graph, rootDir: declared.root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf: declared.blobShaOf,
  });
  assert.deepEqual(sourceReadRows(digest).map(([, file]) => file), ['proj/public/js/a.js', 'proj/public/js/b.js']);
  assert.deepEqual(parseDeclaredInputs(path.join(declared.root, 'proj/tests/x.test.js')), [path.join(declared.root, 'proj/public/js/*.js')]);
});

test('a @test-inputs glob that matches nothing is ineligible declared-input-missing with its line', (t) => {
  const fx = undeclaredFixture(`// @test-inputs: ../public/nope/*.js\n${UNDECLARED_FIXTURE}`);
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  const { cache, output } = annotate(fx);
  assert.equal(cache.eligible, false);
  assert.equal(cache.reason, 'declared-input-missing');
  assert.match(output, /\[test-suite\] uncached: declared input not found proj\/tests\/x\.test\.js: proj\/public\/nope\/\*\.js/);
  assert.throws(() => digestForTest('proj/tests/x.test.js', {
    graph: fx.graph, rootDir: fx.root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf: fx.blobShaOf,
  }), /declared input not found: proj\/public\/nope\/\*\.js/);
});

test('reads of tmp paths and fixtures stay invisible: no undeclared entry, no line, still eligible', (t) => {
  const fx = undeclaredFixture([
    "const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');",
    "fs.readFileSync(path.join(os.tmpdir(), 'x.txt'), 'utf8');",
    "fs.readFileSync(path.join(__dirname, 'fixtures', 'data.json'), 'utf8');",
    "fs.readFileSync(process.argv[2], 'utf8');",
    "require('node:test')('x', () => {});",
    '',
  ].join('\n'));
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  assert.equal(fx.graph.undeclaredSourceReads.has('proj/tests/x.test.js'), false);
  const { cache, output } = annotate(fx);
  assert.equal(cache.eligible, true);
  assert.equal(output, '');
});

test('graph serialisation carries undeclaredSourceReads', () => {
  const graph = { edges: new Map(), dynamicCounts: new Map(), scanErrors: new Map(), readEdges: new Map(), undeclaredSourceReads: new Map([['a.test.js', [{ line: 3, text: "path.join(root, 'server.js')" }]]]) };
  const round = graphLib.deserializeGraph(JSON.parse(JSON.stringify(graphLib.serializeGraph(graph))));
  assert.deepEqual(round.undeclaredSourceReads.get('a.test.js'), [{ line: 3, text: "path.join(root, 'server.js')" }]);
});

test('an undeclared read in a required helper makes the test uncached; a header on the helper makes it eligible with its declared rows', (t) => {
  const helperSource = (header) => `${header}const fs = require('node:fs');\nconst path = require('node:path');\nmodule.exports = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name + '.js'), 'utf8');\n`;
  const testSource = "require('./helpers/reader'); require('node:test')('x', () => {});\n";
  const make = (header) => {
    const root = gitFixture({
      'tools/lib-test-env.js': BASE_FILES['tools/lib-test-env.js'],
      'tools/test-runner-adapter.js': 'module.exports = {};\n',
      'tools/test-process-launcher.js': 'module.exports = {};\n',
      'proj/public/js/a.js': 'module.exports = 1;\n',
      'proj/tests/helpers/reader.js': helperSource(header),
      'proj/tests/x.test.js': testSource,
    });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const loaded = loadOrBuildGraph(root, { roots: ['proj', 'bin'], cachePath: path.join(root, '.graph-cache.json') });
    const graph = loaded.graph;
    graph.cacheSource = loaded.sourceAuthority;
    return { root, graph, blobShaOf: blobShaMap(root) };
  };
  const bare = make('');
  const loud = annotate(bare);
  assert.equal(loud.cache.eligible, false);
  assert.equal(loud.cache.reason, 'undeclared-source-read');
  assert.match(loud.output, /uncached: undeclared source read proj\/tests\/helpers\/reader\.js:3 /);

  const declared = make('// @test-inputs: ../../public/js/*.js\n');
  const ok = annotate(declared);
  assert.equal(ok.cache.eligible, true, JSON.stringify(ok));
  assert.equal(ok.output, '');
  const digest = digestForTest('proj/tests/x.test.js', {
    graph: declared.graph, rootDir: declared.root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf: declared.blobShaOf,
  });
  assert.deepEqual(sourceReadRows(digest).map(([, file]) => file), ['proj/public/js/a.js']);
});

// ---------------------------------------------------------------------------
// The resolver follows the idioms real tests use; only truly computed names need a header
// ---------------------------------------------------------------------------

const READ_PREAMBLE = "const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');\n";
function parseRead(body) {
  return graphLib.parseFile('t.test.js', READ_PREAMBLE + body);
}

test('(a) a const declared inside a callback resolves; (b) require("node:path").join resolves; (c) a path-module alias resolves', () => {
  const inner = parseRead("it('x', () => { const root = path.resolve(__dirname, '..'); fs.readFileSync(path.join(root, 'server.js'), 'utf8'); });\n");
  assert.deepEqual(inner.readEdges, ['./../server.js']);
  assert.deepEqual(inner.undeclaredSourceReads, []);
  // The segment names below are deliberately synthetic (`sample-lib`): this test is about the
  // RESOLVER's idioms, not about this repository's layout, so the expectations stay independent of
  // any particular tree.
  const inline = parseRead("fs.readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');\nfs.readFileSync(require('path').join(__dirname, '..', 'sample-lib', 'a.js'), 'utf8');\n");
  assert.deepEqual(inline.readEdges, ['./../server.js', './../sample-lib/a.js']);
  assert.deepEqual(inline.undeclaredSourceReads, []);
  const alias = graphLib.parseFile('t.test.js', "const fs = require('fs'); const nodePath = require('node:path');\nfs.readFileSync(nodePath.join(__dirname, '..', 'server.js'), 'utf8');\n");
  assert.deepEqual(alias.readEdges, ['./../server.js']);
  assert.deepEqual(alias.undeclaredSourceReads, []);
  const imported = graphLib.parseFile('t.test.js', "import fs from 'fs'; import pathAnswers from 'node:path';\nfs.readFileSync(pathAnswers.join(__dirname, '..', 'server.js'), 'utf8');\n");
  assert.deepEqual(imported.readEdges, ['./../server.js']);
});

test('(d) require.resolve of a static string and (e) a const built from another const resolve', () => {
  const resolved = parseRead("fs.readFileSync(require.resolve('../sample-lib/example-model-truth'), 'utf8');\n");
  assert.deepEqual(resolved.readEdges, ['../sample-lib/example-model-truth']);
  assert.deepEqual(resolved.undeclaredSourceReads, []);
  const chained = parseRead("const repo = path.resolve(__dirname, '..');\nconst root = path.join(repo, 'sample-proj');\nfs.readFileSync(path.join(root, 'public/js/stream-view.js'), 'utf8');\n");
  assert.deepEqual(chained.readEdges, ['./../sample-proj/public/js/stream-view.js']);
  assert.deepEqual(chained.undeclaredSourceReads, []);
  // A same-named const in a sibling callback resolves to ITS OWN declaration (lexical scope).
  const sibling = parseRead("it('a', () => { const root = path.join(__dirname, 'a'); fs.readFileSync(path.join(root, 'server.js')); });\nit('b', () => { const root = path.join(__dirname, 'b'); fs.readFileSync(path.join(root, 'server.js')); });\n");
  assert.deepEqual(sibling.readEdges, ['./a/server.js', './b/server.js']);
});

test('an ambiguous name (redeclared with different specs, a loop variable, a parameter shadow) stays unresolved and listed', () => {
  const twice = parseRead("function f() { var root = path.join(__dirname, 'a'); var root = path.join(__dirname, 'b'); fs.readFileSync(path.join(root, 'server.js')); }\n");
  assert.deepEqual(twice.readEdges, []);
  assert.equal(twice.undeclaredSourceReads.length, 1);
  const loop = parseRead("for (const name of ['a', 'b']) fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name));\n");
  assert.equal(loop.undeclaredSourceReads.length, 1);
  const shadow = parseRead("const root = path.join(__dirname, '..');\nfunction g(root) { return fs.readFileSync(path.join(root, 'server.js')); }\n");
  assert.deepEqual(shadow.readEdges, [], 'the parameter shadows the module const');
  assert.equal(shadow.undeclaredSourceReads.length, 0);
  assert.equal(shadow.unknownBaseReads.length, 1);
});

test('a read under a declared temp dir is neither a dependency nor an undeclared read', () => {
  const tmp = parseRead([
    "const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-'));",
    "fs.readFileSync(path.join(tmpDir, 'server.js'), 'utf8');",
    "function makeTmpRoot() { const r = fs.mkdtempSync(path.join(os.tmpdir(), 'y-')); return r; }",
    "const viaHelper = makeTmpRoot();",
    "fs.readFileSync(path.join(viaHelper, 'lib', 'a.js'), 'utf8');",
    "let late; late = fs.mkdtempSync(path.join(os.tmpdir(), 'z-'));",
    "fs.readFileSync(path.join(late, 'public', 'index.html'), 'utf8');",
    '',
  ].join('\n'));
  assert.deepEqual(tmp.readEdges, []);
  assert.deepEqual(tmp.undeclaredSourceReads, []);
  assert.deepEqual(tmp.unknownBaseReads, []);
  // Declaration-based, never name-based: a variable merely NAMED tmpDir without a temp declaration is still listed.
  const named = parseRead("const tmpDir = somethingElse();\nfs.readFileSync(path.join(tmpDir, 'server.js'), 'utf8');\n");
  assert.equal(named.undeclaredSourceReads.length, 1);
});

test('a base from a parameter or process.argv is unknown-base, not undeclared', () => {
  // `lib/test-gate.sh` names no real file, so the classifier below neither lists it as a source read
  // nor treats it as product source.
  const unknown = parseRead("function load(wt) { return fs.readFileSync(path.join(wt, 'lib/test-gate.sh'), 'utf8'); }\nfs.readFileSync(path.join(process.argv[2], 'lib/x.js'), 'utf8');\n");
  assert.deepEqual(unknown.undeclaredSourceReads, []);
  assert.equal(unknown.unknownBaseReads.length, 2);
  const round = graphLib.deserializeGraph(JSON.parse(JSON.stringify(graphLib.serializeGraph({
    edges: new Map(), dynamicCounts: new Map(), scanErrors: new Map(), readEdges: new Map(), undeclaredSourceReads: new Map(),
    unknownBaseReads: new Map([['a.js', unknown.unknownBaseReads]]),
  }))));
  assert.deepEqual(round.unknownBaseReads.get('a.js'), unknown.unknownBaseReads);
});

test('a directory declaration digests every file beneath it; a byte change in a declared input changes the digest and the lint ignores unreachable members', (t) => {
  const fx = undeclaredFixture(`// @test-inputs: ../public/js/\n${UNDECLARED_FIXTURE}`);
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));
  assert.deepEqual(parseDeclaredInputs(path.join(fx.root, 'proj/tests/x.test.js')), [`${path.join(fx.root, 'proj/public/js')}/**`]);
  const opts = (blobShaOf) => ({ graph: fx.graph, rootDir: fx.root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm', blobShaOf });
  const before = digestForTest('proj/tests/x.test.js', opts(fx.blobShaOf));
  assert.deepEqual(sourceReadRows(before).map(([, file]) => file), ['proj/public/js/a.js', 'proj/public/js/b.js']);
  assert.equal(annotate(fx).cache.eligible, true);
  fs.writeFileSync(path.join(fx.root, 'proj/public/js/b.js'), 'module.exports = 3;\n');
  const after = digestForTest('proj/tests/x.test.js', opts(blobShaMap(fx.root)));
  assert.notEqual(after.digest, before.digest, 'editing a file under the declared directory must change the digest');
});

test('test-inputs-lint lists a reachable member only; an unreachable member goes under its own heading', (t) => {
  const lint = require('../tools/test-inputs-lint');
  // The fixture models the repository, so its directory names and the walk from the CTM test's own
  // directory back up to the bin directory come from this tree's layout.
  const upToRoot = '../'.repeat(CTM_DIR.split('/').length + 1);
  const root = gitFixture({
    [`${BIN_DIR}/lib-test-env.js`]: BASE_FILES[`${BIN_DIR}/lib-test-env.js`],
    [`${BIN_DIR}/test-runner-adapter.js`]: 'module.exports = {};\n',
    [`${BIN_DIR}/test-process-launcher.js`]: 'module.exports = {};\n',
    [`${BIN_DIR}/orphan.js`]: "const fs = require('node:fs'); const path = require('node:path');\nfor (const n of ['a']) fs.readFileSync(path.join(__dirname, '..', 'lib', n));\n",
    [`${BIN_DIR}/used.js`]: "const fs = require('node:fs'); const path = require('node:path');\nfor (const n of ['a']) fs.readFileSync(path.join(__dirname, '..', 'lib', n));\n",
    [`${CTM_DIR}/tests/x.test.js`]: `require('${upToRoot}${BIN_DIR}/used.js'); require('node:test')('x', () => {});\n`,
    'packages/installer/scripts/build-template.js': 'module.exports = {};\n',
    'packages/installer/tests/payload.test.js': "require(process.argv[2]); require('node:test')('payload', () => {});\n",
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [{
      file: 'packages/installer/tests/payload.test.js', kind: 'resolves',
      resolves: ['packages/installer/scripts/build-template.js'], reason: 'copied builder input',
    }] }),
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sites = lint.findSites(root);
  assert.deepEqual(sites.undeclared.map((site) => site.file), [`${BIN_DIR}/used.js`]);
  assert.deepEqual(sites.unreachable.map((site) => site.file), [`${BIN_DIR}/orphan.js`]);
});

test('pure declared-input parser preserves anchored first-40-line and relative-directory grammar', (t) => {
  const { parseDeclaredInputsFromText } = require('../tools/test-input-digest');
  const file = path.join(emptyDigestRoot(t), 'tests/a.test.js');
  const lines = ['// @test-inputs: ../assets/*.txt fixtures/\t../helper.js', ' // @test-inputs: ../indented.txt', '/* @test-inputs: ../block.txt */'];
  while (lines.length < 39) lines.push('// no declaration');
  lines.push('// @test-inputs: ../line-40.txt', '// @test-inputs: ../line-41.txt');
  assert.deepEqual(parseDeclaredInputsFromText(file, lines.join('\n')), [
    path.resolve(path.dirname(file), '../assets/*.txt'), `${path.resolve(path.dirname(file), 'fixtures')}/**`,
    path.resolve(path.dirname(file), '../helper.js'), path.resolve(path.dirname(file), '../line-40.txt'),
  ]);
  for (const text of [null, undefined, Buffer.from('header'), 42]) assert.throws(() => parseDeclaredInputsFromText(file, text), /string/);
  assert.deepEqual(parseDeclaredInputs(file), [], 'unreadable live files retain empty-header compatibility');
});

test('source-bound digest reads every closure header from the supplied pure reader', (t) => {
  const root = emptyDigestRoot(t);
  const file = 'tests/a.test.js'; const helper = 'tests/helpers/read.js';
  const graph = { edges: new Map([[file, new Set([helper])], [helper, new Set()]]), readEdges: new Map() };
  const texts = new Map([[file, '// @test-inputs: ../assets/a.txt\n'], [helper, '// @test-inputs: ../../assets/nested/\n']]);
  const blobShaOf = new Map([[file, 'test'], [helper, 'helper'], ['assets/a.txt', 'a'], ['assets/nested/b.txt', 'b']]);
  const seen = [];
  const result = digestForTest(file, { graph, rootDir: root, blobShaOf, component: 'root', assetDigestFor: () => 'asset', readText(relative) { seen.push(relative); assert.ok(texts.has(relative)); return texts.get(relative); } });
  assert.deepEqual(seen, [file, helper]);
  assert.deepEqual(sourceReadRows(result), [['source-read', 'assets/a.txt', 'a'], ['source-read', 'assets/nested/b.txt', 'b']]);
});

test('explicit digest readers propagate missing, closed, throwing and nonstring member bytes', (t) => {
  const file = 'tests/a.test.js'; const helper = 'tests/helpers/read.js';
  const graph = { edges: new Map([[file, new Set([helper])], [helper, new Set()]]), readEdges: new Map() };
  const opts = { graph, rootDir: emptyDigestRoot(t), blobShaOf: new Map([[file, 'test'], [helper, 'helper']]), assetDigestFor: () => 'asset' };
  for (const member of [file, helper]) {
    for (const code of ['ENOENT', 'HISTORICAL_SOURCE_VIEW_CLOSED', 'reader-sentinel']) {
      const sentinel = Object.assign(new Error(code), { code });
      assert.throws(() => digestForTest(file, { ...opts, readText(relative) { if (relative === member) throw sentinel; return ''; } }), error => error === sentinel);
    }
    assert.throws(() => digestForTest(file, { ...opts, readText: relative => relative === member ? Buffer.from('bytes') : '' }), /string/);
  }
  assert.throws(() => digestForTest(file, { ...opts, readText: {} }), /callable/);
});

test('source-bound contracts distinguish malformed presence, reader faults, and empty input matches', (t) => {
  const file = 'tests/a.test.js'; const declaration = 'tests/test-contracts.json';
  const opts = { graph: { edges: new Map([[file, new Set()]]) }, rootDir: emptyDigestRoot(t), blobShaOf: new Map([[file, 'test'], [declaration, 'contracts']]), assetDigestFor: () => 'asset' };
  const invalid = ['{bad', 'null', '{"version":2,"contracts":[]}', JSON.stringify({ version: 1, contracts: [{ tests: [file], inputs: [null] }] }), JSON.stringify({ version: 1, contracts: [{ tests: [' '], inputs: [] }] }), JSON.stringify({ version: 1, contracts: [{ tests: [file] }] })];
  for (const text of invalid) {
    assert.throws(() => digestForTest(file, { ...opts, readText: relative => relative === declaration ? text : '' }), error => error.code === 'DECLARED_CONTRACT_INVALID' && error.file === declaration && error.message.includes(declaration) && error.cause instanceof Error);
  }
  const sentinel = new Error('contract-reader-sentinel');
  assert.throws(() => digestForTest(file, { ...opts, readText(relative) { if (relative === declaration) throw sentinel; return ''; } }), error => error === sentinel);
  assert.throws(() => digestForTest(file, { ...opts, readText: relative => relative === declaration ? null : '' }), /string/);
  const contracts = JSON.stringify({ version: 1, contracts: [{ tests: [file], inputs: ['assets/missing/*.txt'] }] });
  assert.throws(() => digestForTest(file, { ...opts, readText: relative => relative === declaration ? contracts : '' }), error => error.code === 'DECLARED_INPUT_NOT_FOUND' && error.glob === 'assets/missing/*.txt');
  assert.throws(() => digestForTest(file, { ...opts, readText: relative => relative === declaration ? '{"version":1,"contracts":[]}' : '// @test-inputs: ../absent/*.txt\n' }), error => error.code === 'DECLARED_INPUT_NOT_FOUND' && error.glob === 'absent/*.txt');
});

test('declaration rows bind present control sources and expose unknown live blobs', (t) => {
  const root = emptyDigestRoot(t); const file = 'tests/a.test.js';
  fs.mkdirSync(path.join(root, 'tests'));
  const controls = ['tests/test-contracts.json', 'tests/dynamic-requires.json'];
  fs.writeFileSync(path.join(root, controls[0]), '{"version":1,"contracts":[]}');
  fs.writeFileSync(path.join(root, controls[1]), '{"version":1,"sites":[]}');
  const blobs = new Map([[file, 'test']]);
  const opts = { graph: { edges: new Map() }, rootDir: root, blobShaOf: blobs, assetDigestFor: () => 'asset' };
  const unknown = digestForTest(file, opts);
  assert.deepEqual(unknown.manifest.filter(([kind]) => kind === 'declaration'), [['declaration', controls[1], ''], ['declaration', controls[0], '']]);
  blobs.set(controls[0], 'contracts'); blobs.set(controls[1], 'dynamic');
  const known = digestForTest(file, opts);
  assert.deepEqual(known.manifest.filter(([kind]) => kind === 'declaration'), [['declaration', controls[1], 'dynamic'], ['declaration', controls[0], 'contracts']]);
  assert.notEqual(known.digest, unknown.digest);
  blobs.set(controls[0], 'contracts-new');
  assert.notEqual(digestForTest(file, opts).digest, known.digest, 'control bytes bind identity even when expansion stays empty');
});

test('explicit inventory absence omits optional declarations despite live malformed controls', (t) => {
  const root = emptyDigestRoot(t); const file = 'tests/a.test.js';
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'tests/test-contracts.json'), '{bad live JSON');
  fs.writeFileSync(path.join(root, 'tests/dynamic-requires.json'), '{bad live JSON');
  const opts = { graph: { edges: new Map() }, rootDir: root, blobShaOf: new Map([[file, 'test']]), assetDigestFor: () => 'asset' };
  const result = digestForTest(file, { ...opts, readText(relative) { assert.equal(relative, file, 'absent inventory declarations must not be read'); return ''; } });
  assert.deepEqual(result.manifest.filter(([kind]) => kind === 'declaration'), []);
  assert.doesNotThrow(() => digestForTest(file, opts), 'malformed-live compatibility remains unchanged');
});

// Phase 1 (live declared-contract inputs): no-match handling must be
// equally strict on the NO-reader (live filesystem) path and the source-bound
// path. Before the fix, declaredContractInputShas only threw a no-match glob
// when a `readText` reader was supplied, so a live contract whose input
// disappeared silently expanded to zero inputs and the file stayed cache
// eligible on that incomplete declared input set -- a missing declared input,
// not a reproduced skip or stale execution. Malformed-live declaration
// compatibility is intentionally unchanged (still an empty expansion).
test('live contract inputs without a source reader reject an unmatched exact and wildcard input with the failing glob, and bind matched inputs', (t) => {
  const root = emptyDigestRoot(t);
  const declaration = 'tests/test-contracts.json';
  const file = 'tests/live-contract.test.js';
  const other = 'tests/other-live-contract.test.js';
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  const blobs = new Map([
    [file, 'live-v1'],
    [other, 'other-v1'],
    ['shared/exact-input.js', 'exact-v1'],
    ['shared/glob/a.js', 'glob-a-v1'],
    ['shared/glob/b.js', 'glob-b-v1'],
    ['shared/unrelated.js', 'unrelated-v1'],
  ]);
  // The declaration's own bytes bind like production does: rewriting the
  // contracts file is a real digest input, not a free edit.
  const writeDeclaration = (text) => {
    fs.writeFileSync(path.join(root, declaration), text);
    blobs.set(declaration, crypto.createHash('sha256').update(text).digest('hex'));
  };
  const writeContracts = (contracts) => writeDeclaration(JSON.stringify({ version: 1, contracts }));
  const opts = {
    graph: { edges: new Map([[file, new Set()], [other, new Set()]]) },
    rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'ctm',
    blobShaOf: blobs, assetDigestFor: () => 'fixed-unit-asset-digest',
  };
  const contractRows = (result) => result.manifest.filter(([kind]) => kind === 'contract-input');

  writeContracts([{ tests: [file], inputs: ['shared/missing-exact.js'] }]);
  assert.throws(() => digestForTest(file, opts), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND' && error.glob === 'shared/missing-exact.js');

  writeContracts([{ tests: [file], inputs: ['shared/nowhere/*.js'] }]);
  assert.throws(() => digestForTest(file, opts), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND' && error.glob === 'shared/nowhere/*.js');

  writeContracts([{ tests: [file], inputs: ['shared/exact-input.js', 'shared/glob/*.js'] }]);
  const matched = digestForTest(file, opts);
  assert.deepEqual(contractRows(matched), [
    ['contract-input', 'shared/exact-input.js', 'exact-v1'],
    ['contract-input', 'shared/glob/a.js', 'glob-a-v1'],
    ['contract-input', 'shared/glob/b.js', 'glob-b-v1'],
  ]);
  blobs.set('shared/glob/b.js', 'glob-b-v2');
  const changed = digestForTest(file, opts);
  assert.deepEqual(contractRows(changed), [
    ['contract-input', 'shared/exact-input.js', 'exact-v1'],
    ['contract-input', 'shared/glob/a.js', 'glob-a-v1'],
    ['contract-input', 'shared/glob/b.js', 'glob-b-v2'],
  ]);
  assert.notEqual(changed.digest, matched.digest, 'a byte change in a matched contract input changes the digest');
  blobs.set('shared/unrelated.js', 'unrelated-v2');
  assert.equal(digestForTest(file, opts).digest, changed.digest, 'an unmatched tracked blob stays outside the contract globs');

  // A contract that belongs to a DIFFERENT test keeps its own unresolvable
  // inputs out of this file's digest: no throw, and no contract-input rows here.
  writeContracts([{ tests: [other], inputs: ['shared/absent-for-other/*.js'] }]);
  assert.deepEqual(contractRows(digestForTest(file, opts)), [], 'a nonmatching contract contributes nothing to this digest');

  fs.rmSync(path.join(root, declaration));
  blobs.delete(declaration);
  assert.deepEqual(contractRows(digestForTest(file, opts)), [], 'an absent declaration expands to no contract inputs');
  writeDeclaration('{bad live JSON');
  assert.deepEqual(contractRows(digestForTest(file, opts)), [], 'malformed-live compatibility remains unchanged');
});

test('the header\'d real files declare inputs that all exist, and a byte change in one is digested', () => {
  const repo = path.join(__dirname, '..');
  const files = [
    'packages/ctm/tests/geometry-output-quiet-refit.test.js',
    'packages/ctm/tests/terminal-history-viewport.01.test.js',
    'packages/ctm/tests/helpers/load-memda-session-dependencies.js',
    'packages/ctm/bin/dashboard-client-source.js',
    'tests-integration/ledger-merge-drivers.test.js',
    'tests-integration/test-file-count-lint.test.js',
  ];
  assert.deepEqual(
    parseDeclaredInputs(path.join(repo, 'tests-integration/test-result-cache.test.js')).sort(),
    files.map((file) => path.join(repo, file)).sort(),
    'the header census binds every real declaration it reads',
  );
  // The blob map here comes from the tree, not from git: this test runs against the real source tree,
  // which has no `.git` to run `git ls-files` against.
  const blobShaOf = treeBlobShaMap(repo);
  // A tree can carry files whose @test-inputs header names something it does not hold:
  // `declaredTestInputShas` refuses that with DECLARED_INPUT_NOT_FOUND, the same
  // absence tests-integration/ledger-merge-drivers.test.js skips a row for. Such a file drops out of
  // this census -- every file that stays is still bound for real, and at least one must stay.
  const carried = (file) => {
    try {
      require('../tools/test-input-digest').declaredTestInputShas(repo, [file], { blobShaOf });
      return true;
    } catch (error) {
      if (error.code === 'DECLARED_INPUT_NOT_FOUND') return false;
      throw error;
    }
  };
  const bound = files.filter(carried);
  assert.ok(bound.length > 0, 'at least one header\'d real file declares inputs this tree carries');
  for (const file of bound) {
    assert.ok(parseDeclaredInputs(path.join(repo, file)).length > 0, `${file} declares inputs`);
    const rows = require('../tools/test-input-digest').declaredTestInputShas(repo, [file], { blobShaOf });
    assert.ok(rows.length > 0, `${file} declared inputs have bytes in this tree`);
    const changed = new Map(blobShaOf);
    changed.set(rows[0][0], 'f'.repeat(40));
    assert.notDeepEqual(require('../tools/test-input-digest').declaredTestInputShas(repo, [file], { blobShaOf: changed }), rows, 'a byte change in a declared input changes its row');
  }
});

// A real cache owner is only reproducible if EVERY input its code consumes is
// bound. tests-integration/ledger-merge-drivers.test.js executes tools/ledger-merge.js through
// spawnSync -- a path string the import graph cannot follow -- and reads six
// checked-in ledgers with fs.readFileSync (its own REAL_LEDGERS table). None of
// those was in the owner's input manifest, so changes to them could leave
// its cache key unchanged. The expected list below is audited from that
// REAL_LEDGERS table plus DRIVER, deliberately NOT read out of the owner's own
// @test-inputs header, so a declaration that drifts from the code it describes
// cannot make this case pass.
// The owner consumes a ledger routed to another repository (packages/installer/ is not in the open-source
// export); where it is absent the owner skips that row, so this exact-set check has nothing to pin.
test('ledger input ownership: the real ledger-merge-driver owner digests every consumed input', { skip: !fs.existsSync(path.join(__dirname, '..', 'packages', 'installer', 'lib', 'runtime-closure-policy.json')) && 'packages/installer/ is not in this tree' }, () => {
  const repo = path.join(__dirname, '..');
  const installerDir = require('../tools/lib-repo-layout').projectDirs(repo)['create-memda'];
  const owner = 'tests-integration/ledger-merge-drivers.test.js';
  // The owner also drives tools/closure-policy-rebind.js, reads .gitattributes and .ctm.json for the
  // refresh/driver declarations, and no-op-merges the two timing baselines (REAL_LEDGERS grew to eight).
  const expected = [
    '.ctm.json',
    '.gitattributes',
    'tools/closure-policy-rebind.js',
    'tools/ledger-merge.js',
    `${CTM_DIR}/lint/browser-test-timing-baseline.json`,
    `${CTM_DIR}/lint/file-size-baseline.json`,
    `${CTM_DIR}/lint/test-file-count-baseline.json`,
    `${CTM_DIR}/lint/test-timing-baseline.json`,
    `${CTM_DIR}/lib/main-thread-lint-exemptions.json`,
    `${installerDir}/lib/runtime-closure-policy.json`,
    `${AGENT_DIR}/lint/file-size-baseline.json`,
    `${AGENT_DIR}/lint/test-file-count-baseline.json`,
  ];
  // The REAL tracked blob map, read-only: nothing here writes to the tree.
  const blobShaOf = blobShaMap(repo);
  for (const relPath of expected) assert.ok(blobShaOf.has(relPath), `${relPath} is a tracked file`);

  // The REAL owner's declaration, read from the real file (never synthetic
  // declaration text) and then resolved against the real blob map.
  const declaredGlobs = parseDeclaredInputs(path.join(repo, owner));
  for (const relPath of expected) assert.ok(declaredGlobs.includes(path.join(repo, relPath)), `${relPath} is declared by the owner`);
  assert.equal(declaredGlobs.length, expected.length, 'the owner declares no inputs beyond the ones it consumes');
  const declared = require('../tools/test-input-digest').declaredTestInputShas(repo, [owner], { blobShaOf }).map(([relPath]) => relPath).sort();
  assert.deepEqual(declared, [...expected].sort(), 'every declared input resolves against the tracked blob map');

  // A bounded synthetic graph: the owner's declaration is what supplies the rows
  // below, so no whole-repo graph scan is needed, and the asset digest is pinned
  // so only a declared input can move this digest.
  const opts = {
    graph: { edges: new Map([[owner, new Set()]]) },
    rootDir: repo,
    tier: 'integration',
    fileTimeoutMs: TIER_FILE_TIMEOUT_MS.integration,
    resourceClass: ['filesystem'],
    component: 'root',
    blobShaOf,
    assetDigestFor: () => 'fixed-ledger-owner-asset-digest',
  };
  const sourceReadRows = (result) => result.manifest.filter(([kind]) => kind === 'source-read');
  const baseline = digestForTest(owner, opts);
  assert.deepEqual(
    sourceReadRows(baseline).map(([, relPath]) => relPath).sort(),
    [...expected].sort(),
    'every consumed ledger input appears in the owner manifest',
  );

  // Each input independently binds identity: change exactly one fake blob value
  // and the digest must move. A fresh Map per case means no case can leak its
  // edit into the next, and the real repository files are never touched.
  for (const relPath of expected) {
    const changed = new Map(blobShaOf);
    changed.set(relPath, 'f'.repeat(40));
    const result = digestForTest(owner, { ...opts, blobShaOf: changed });
    assert.deepEqual(
      sourceReadRows(result).filter(([, key]) => key === relPath),
      [['source-read', relPath, 'f'.repeat(40)]],
      `${relPath} carries its changed bytes into the manifest`,
    );
    assert.notEqual(result.digest, baseline.digest, `a byte change in ${relPath} changes the owner digest`);
  }

  // Control: an unrelated tracked blob, with the asset digest pinned unchanged,
  // must not move this owner's digest.
  const unrelated = 'tools/deflake.sh';
  assert.ok(blobShaOf.has(unrelated), 'the control blob is tracked');
  assert.equal(baseline.manifest.some(([, key]) => key === unrelated), false, 'the control blob is outside the owner manifest');
  const unrelatedMap = new Map(blobShaOf);
  unrelatedMap.set(unrelated, 'e'.repeat(40));
  assert.equal(
    digestForTest(owner, { ...opts, blobShaOf: unrelatedMap }).digest,
    baseline.digest,
    'an unrelated tracked blob does not enter this owner digest',
  );
});


test('blobShaMap follows intent-to-add directory renames in either porcelain column', () => {
  const root = gitFixture(BASE_FILES);
  try {
    const original = `${CTM_DIR}/lib/helper.js`;
    const renamed = 'renamed-task-manager/lib/helper.js';
    const expected = git(root, ['rev-parse', `HEAD:${original}`]).trim();
    // The directory being renamed is the fixture's CTM project, so its name comes from this tree's
    // layout.
    fs.renameSync(path.join(root, CTM_DIR), path.join(root, 'renamed-task-manager'));
    git(root, ['add', '--intent-to-add', 'renamed-task-manager']);
    const status = git(root, ['status', '--porcelain', '-z']);
    assert.ok(status.includes(` R ${renamed}\0${original}\0`), 'fixture must exercise a worktree rename');
    const unstaged = blobShaMap(root);
    assert.equal(unstaged.get(renamed), expected);
    assert.equal(unstaged.has(original), false);
    git(root, ['add', '--all']);
    const staged = blobShaMap(root);
    assert.equal(staged.get(renamed), expected);
    assert.equal(staged.has(original), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('historical source reads follow the directory present in each revision', () => {
  const { readSourceAtRevision } = require('../packages/ctm/tests/helpers/git-history');
  // The helper's contract is (current-layout path in, legacy name tried too): the
  // fixture's base revision carries only the legacy name, the second commit only this tree's CTM directory.
  const root = gitFixture({ 'legacy-ctm/lib/sample.js': 'module.exports = "before";\n' });
  try {
    const before = git(root, ['rev-parse', 'HEAD']).trim();
    // The destination is this tree's CTM directory, so its parent has to exist before the rename.
    fs.mkdirSync(path.dirname(path.join(root, CTM_DIR)), { recursive: true });
    fs.renameSync(path.join(root, 'legacy-ctm'), path.join(root, CTM_DIR));
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'rename']);
    const file = `${CTM_DIR}/lib/sample.js`;
    assert.equal(readSourceAtRevision(root, before, file), 'module.exports = "before";\n');
    assert.equal(readSourceAtRevision(root, 'HEAD', file), 'module.exports = "before";\n');
    fs.mkdirSync(path.join(root, 'legacy-ctm', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'legacy-ctm', 'lib', 'sample.js'), '// ambiguous\n');
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'mixed']);
    assert.throws(() => readSourceAtRevision(root, 'HEAD', file), /missing or ambiguous/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A cached verdict must retain its ACTUAL source evidence.
//
// Every fixture below is SYNTHETIC PROTOCOL DATA: bytes and receipts this test
// itself writes under os.tmpdir(), in the shape a producer persists. Nothing
// here claims that this process ran a native child,
// and the producer's evidence root is always a DIFFERENT directory from the
// consuming run's, so "the recorded source still exists" can never be true by
// accident of both being the same tree.
// ---------------------------------------------------------------------------

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// The consuming run's own identity: where the owned snapshot must land, which
// receipt it belongs to, and the opaque per-run context that is the
// ONLY memoization authority.
function snapshotsUnder(dir) {
  const found = [];
  const walk = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile() && entry.name.endsWith('.json')) {
        try { found.push({ path: target, json: JSON.parse(fs.readFileSync(target, 'utf8')) }); } catch { /* not a JSON artifact */ }
      }
    }
  };
  walk(dir);
  return found;
}

function snapshotArtifacts(world) {
  return snapshotsUnder(world.consumerRoot).filter((entry) => entry.json && entry.json.lane === 'cache-source-file-snapshot');
}

// One world, one mutation, one verdict: every case is a mutation of an OTHERWISE
// valid, digest-bound first-native-PASS source.
function forEachSourceMutation(t, mutations, check) {
  for (const [name, mutate] of mutations) {
    const world = fCacheEWorld();
    world.cacheLookupContext = Object.freeze({});
    t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
    writeSourceReceipt(world);
    recordMetadata(world);
    mutate(world);
    check(world, name);
  }
}

test('a metadata-only row whose recorded source is gone is a MISS, never a hit', () => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  try {
    const deleted = path.join(world.producerRoot, 'results', 'deleted-worktree-receipt.json');
    resultCache.record(world.digest, { verdict: 'PASS', file: world.file, tree: world.tree, receiptPath: deleted }, { dir: world.dir });
    assert.equal(fs.existsSync(deleted), false);
    assert.equal(resultCache.lookup(world.digest, { dir: world.dir }), null,
      'metadata alone is not evidence: the recorded source must exist');
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null,
      'and it can never own a green hit');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('record() emits metadata version 2 bound to the input digest; an unbound legacy row is a miss and a fresh v2 row still hits', () => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  try {
    writeSourceReceipt(world);
    recordMetadata(world);
    const raw = JSON.parse(fs.readFileSync(resultCache.cachePathFor(world.digest, world.dir), 'utf8'));
    assert.equal(raw.version, 2);
    assert.equal(raw.inputDigest, world.digest);
    assert.match(raw.inputDigest, /^[a-f0-9]{64}$/);
    assert.equal(raw.verdict, 'PASS');
    assert.equal(raw.file, world.file);
    assert.match(raw.tree, /^[a-f0-9]{40}$/);
    assert.equal(raw.receiptPath, world.receiptPath);
    assert.ok(raw.recordedAt);
    assert.ok(raw.hostId);

    // Legacy/unbound metadata is rejected once, never silently upgraded.
    fs.writeFileSync(resultCache.cachePathFor(world.digest, world.dir), JSON.stringify({
      verdict: raw.verdict, file: raw.file, tree: raw.tree, receiptPath: raw.receiptPath, recordedAt: raw.recordedAt, hostId: raw.hostId,
    }));
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, 'an unbound v1 row is a miss');
    assert.equal(resultCache.lookup(world.digest, { dir: world.dir }), null, 'for attribution too');

    // A newly written v2 row is still reusable.
    recordMetadata(world);
    assert.ok(resultCache.lookup(world.digest, consumerOptions(world)), 'a valid v2 row still hits');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('absent, corrupt, non-regular, mismatched, duplicated and non-native sources are MISSes, never metadata-only hits', (t) => {
  forEachSourceMutation(t, [
    ['source receipt absent', (world) => fs.rmSync(world.receiptPath)],
    ['source receipt corrupt', (world) => fs.writeFileSync(world.receiptPath, '{ not json')],
    ['source receipt non-regular', (world) => { fs.rmSync(world.receiptPath); fs.mkdirSync(world.receiptPath); }],
    ['wrong file', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { file: 'tests/other.test.js' })] })],
    ['wrong tree', (world) => writeSourceReceipt(world, { tree: 'e'.repeat(40) })],
    ['row not bound to the input digest', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { digest: 'f'.repeat(64) })] })],
    ['duplicate source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world), nativePassRow(world)] })],
    ['cached source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [{ attempt: 0, verdict: 'CACHED', cached: true, outputPath: world.outputPath, outputDigest: world.outputDigest }] })] })],
    ['rerun source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world), cleanAttempt(world, { attempt: 2 })] })] })],
    ['bundled source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { bundle: { id: 'fixture-bundle' } })] })] })],
    ['qualified-away source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { qualification: { ok: false, reasons: ['cleanup proof unverified for attempt 1'] } })] })],
    ['unverified fixture cleanup', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { cleanup: { ok: true, terminal: true, fixture: { ok: false }, lease: { ok: true } } })] })] })],
    ['unverified lease cleanup', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { cleanup: { ok: true, terminal: true, fixture: { ok: true }, lease: { ok: false } } })] })] })],
    ['timed-out source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { timedOut: true })] })] })],
    ['cancelled source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { cancelled: true })] })] })],
    ['signalled source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { signal: 'SIGKILL' })] })] })],
    ['truncated output source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { outputTruncated: true })] })] })],
    ['non-zero exit source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { exitCode: 1 })] })] })],
    ['terminal cleanup unproven', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { cleanup: { ok: true, terminal: false, fixture: { ok: true }, lease: { ok: true } } })] })] })],
    ['terminal summary incomplete', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { terminalSummaryComplete: false })] })] })],
    ['exit-hang source row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { terminalExitStall: true, exitHang: true })] })] })],
    ['source receipt is a symlink', (world) => {
      const real = path.join(world.producerRoot, 'real-receipt.json');
      fs.renameSync(world.receiptPath, real);
      fs.symlinkSync(real, world.receiptPath);
    }],
  ], (world, name) => {
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, `${name}: no owned green hit`);
  });
});

test('metadata that does not bind to the source (inputDigest, file, tree) is a MISS', (t) => {
  for (const [name, mutate] of [
    ['metadata inputDigest mismatched', (raw) => ({ ...raw, inputDigest: 'f'.repeat(64) })],
    ['metadata file mismatched', (raw) => ({ ...raw, file: 'tests/other.test.js' })],
    ['metadata tree mismatched', (raw) => ({ ...raw, tree: 'e'.repeat(40) })],
    ['metadata version unbound', (raw) => { const copy = { ...raw }; delete copy.version; delete copy.inputDigest; return copy; }],
    ['metadata verdict not a cacheable verdict', (raw) => ({ ...raw, verdict: 'FLAKY' })],
    ['metadata is not an object', () => []],
  ]) {
    const world = fCacheEWorld();
    world.cacheLookupContext = Object.freeze({});
    t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
    writeSourceReceipt(world);
    recordMetadata(world);
    const target = resultCache.cachePathFor(world.digest, world.dir);
    fs.writeFileSync(target, JSON.stringify(mutate(JSON.parse(fs.readFileSync(target, 'utf8')))));
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, `${name}: no owned green hit`);
  }
});

test('missing, tampered, truncated and non-regular raw output are MISSes', (t) => {
  forEachSourceMutation(t, [
    ['output absent', (world) => fs.rmSync(world.outputPath)],
    ['output tampered', (world) => fs.appendFileSync(world.outputPath, 'appended bytes\n')],
    ['output truncated', (world) => fs.writeFileSync(world.outputPath, world.outputBytes.subarray(0, 8))],
    ['output non-regular', (world) => { fs.rmSync(world.outputPath); fs.mkdirSync(world.outputPath); }],
    ['output is a symlink', (world) => {
      const real = path.join(world.producerRoot, 'real-attempt.output');
      fs.renameSync(world.outputPath, real);
      fs.symlinkSync(real, world.outputPath);
    }],
    ['output digest unbound to the bytes', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { outputDigest: 'f'.repeat(64) })] })] })],
    ['output path absent from the row', (world) => writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { outputPath: null })] })] })],
  ], (world, name) => {
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, `${name}: no owned green hit`);
  });
});

test('a FAIL row with verified native source stays readable for diagnosis but never owns a green hit', () => {
  const world = fCacheEWorld({ digest: 'c'.repeat(64) });
  world.cacheLookupContext = Object.freeze({});
  try {
    writeSourceReceipt(world, { verdict: 'FAIL', rows: [failedNativeRow(world)] });
    resultCache.record(world.digest, { verdict: 'FAIL', file: world.file, tree: world.tree, receiptPath: world.receiptPath }, { dir: world.dir });
    const diagnosis = resultCache.lookup(world.digest, { dir: world.dir });
    assert.ok(diagnosis, 'a verified native FAIL source is readable evidence');
    assert.equal(diagnosis.verdict, 'FAIL', 'and it is reported as FAIL, never as a PASS or a hit');
    const owned = resultCache.lookup(world.digest, consumerOptions(world));
    assert.ok(owned === null || owned.verdict === 'FAIL', 'a FAIL source can never own a green hit');

    // A red source with MORE than one attempt is still diagnosis when every
    // attempt is native and proven on disk and the last one really failed: the
    // first-attempt-PASS policy for caching never rewrites a red history.
    const multi = fCacheEWorld({ digest: 'd'.repeat(64) });
    multi.cacheLookupContext = Object.freeze({});
    try {
      writeSourceReceipt(multi, {
        verdict: 'FAIL',
        rows: [nativePassRow(multi, {
          verdict: 'FAIL',
          exitCode: 1,
          attempts: [
            cleanAttempt(multi, { verdict: 'FAIL', exitCode: 1, records: [{ ok: false, name: 'fixture' }] }),
            cleanAttempt(multi, { attempt: 2, verdict: 'FAIL', exitCode: 1, records: [{ ok: false, name: 'fixture' }] }),
          ],
        })],
      });
      resultCache.record(multi.digest, { verdict: 'FAIL', file: multi.file, tree: multi.tree, receiptPath: multi.receiptPath }, { dir: multi.dir });
      const redDiagnosis = resultCache.lookup(multi.digest, { dir: multi.dir });
      assert.ok(redDiagnosis, 'a multi-attempt native FAIL source stays readable');
      assert.equal(redDiagnosis.verdict, 'FAIL');
      const redOwned = resultCache.lookup(multi.digest, consumerOptions(multi));
      assert.ok(redOwned === null || redOwned.verdict === 'FAIL', 'and never becomes a green hit');
    } finally {
      fs.rmSync(multi.root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('a valid first-native-PASS source owns a labeled snapshot whose proof survives deleting the producer', () => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  try {
    const { bytes } = writeSourceReceipt(world);
    recordMetadata(world);
    const hit = resultCache.lookup(world.digest, consumerOptions(world));
    assert.ok(hit, 'a valid, digest-bound first-native-PASS source is a usable lookup');
    assert.equal(hit.verdict, 'PASS');
    assert.equal(hit.inputDigest, world.digest);

    const snapshots = snapshotArtifacts(world);
    assert.equal(snapshots.length >= 1, true, 'the consuming run owns a labeled file-scope snapshot under its own evidence root');
    const snapshot = snapshots[0].json;
    assert.equal(snapshot.lane, 'cache-source-file-snapshot');
    assert.equal(snapshot.cacheEvidence.version, 1);
    assert.equal(snapshot.cacheEvidence.kind, 'first-attempt-source-file-snapshot');
    assert.equal(snapshot.cacheEvidence.inputDigest, world.digest);
    assert.equal(snapshot.cacheEvidence.consumerReceiptPath, world.consumerReceiptPath);
    assert.equal(snapshot.cacheEvidence.sourceReceiptPath, world.receiptPath);
    assert.equal(snapshot.cacheEvidence.sourceReceiptDigest, sha256(bytes));
    assert.equal(snapshot.artifactDigest, world.digest);
    assert.equal(snapshot.planPath, null);
    assert.equal(snapshot.cachedCount, 0, 'a snapshot is not another execution');
    assert.equal(snapshot.tests.length, 1, 'the snapshot is file-scope, never the whole suite');
    assert.equal(snapshot.tests[0].file, world.file);

    const copiedOutput = snapshot.tests[0].attempts[0].outputPath;
    assert.equal(fs.lstatSync(copiedOutput).isFile(), true, 'the copied raw output is a regular file');
    assert.equal(sha256(fs.readFileSync(copiedOutput)), world.outputDigest, 'and its bytes hash to the recorded digest');
    assert.equal(fs.realpathSync(copiedOutput).startsWith(fs.realpathSync(world.consumerRoot) + path.sep), true,
      'the copy lives under the consuming run, not the producer');

    // With consumer arguments, the returned version-2 metadata's receiptPath
    // IS the owned snapshot this run materialized.
    assert.equal(snapshots.some((entry) => fs.realpathSync(entry.path) === fs.realpathSync(hit.receiptPath)), true,
      'the returned metadata points at an owned snapshot under this run\'s evidence root');
    assert.notEqual(fs.realpathSync(hit.receiptPath), fs.realpathSync(world.receiptPath), 'never at the producer');

    const { validateCachedSourceEvidence } = require('../tools/test-result-schema');
    const ownedRow = {
      file: world.file, verdict: 'CACHED', cached: true, digest: world.digest,
      source: snapshots[0].path, attempts: [{ attempt: 0, verdict: 'CACHED', cached: true, source: snapshots[0].path }],
    };
    assert.deepEqual(validateCachedSourceEvidence(ownedRow, {
      consumerReceiptPath: world.consumerReceiptPath, cacheEvidenceRoot: world.consumerRoot,
    }), { ok: true, errors: [] });

    // Deleting the producer AFTER a successful lookup cannot break the consuming receipt.
    fs.rmSync(world.receiptPath);
    fs.rmSync(world.outputPath);
    assert.equal(fs.existsSync(world.receiptPath), false, 'the source producer is never resurrected or mutated');
    assert.deepEqual(validateCachedSourceEvidence(ownedRow, {
      consumerReceiptPath: world.consumerReceiptPath, cacheEvidenceRoot: world.consumerRoot,
    }), { ok: true, errors: [] }, 'the copied proof still validates after the producer is gone');
    assert.equal(sha256(fs.readFileSync(copiedOutput)), world.outputDigest);
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('a deterministic materialization fault (evidence root is a file) is a MISS, never a fabricated PASS', () => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  try {
    writeSourceReceipt(world);
    recordMetadata(world);
    // Deterministic, permission-independent fault: the evidence root path is a
    // REGULAR FILE, so any capsule creation below it fails with ENOTDIR.
    const blockedRoot = path.join(world.root, 'blocked-evidence-root');
    fs.writeFileSync(blockedRoot, 'not a directory\n');
    let hit = 'unset';
    assert.doesNotThrow(() => { hit = resultCache.lookup(world.digest, consumerOptions(world, { evidenceRoot: blockedRoot, context: Object.freeze({}) })); },
      'a cache-materialization fault never escapes as a thrown error');
    assert.equal(hit, null, 'unknown I/O falls through to a miss');

    // The same digest, now with a real directory as the evidence root: the
    // source is usable again, so the miss above was the fault and nothing else.
    fs.rmSync(blockedRoot);
    fs.mkdirSync(blockedRoot, { recursive: true });
    assert.ok(resultCache.lookup(world.digest, consumerOptions(world, { evidenceRoot: blockedRoot, context: Object.freeze({}) })));
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('a per-run context reused with an incompatible evidence root cannot import its old authority', () => {
  const world = fCacheEWorld();
  const context = Object.freeze({});
  try {
    writeSourceReceipt(world);
    recordMetadata(world);
    const firstRoot = path.join(world.root, 'first-evidence-root');
    const secondRoot = path.join(world.root, 'second-evidence-root');
    fs.mkdirSync(firstRoot, { recursive: true });
    fs.mkdirSync(secondRoot, { recursive: true });

    const first = resultCache.lookup(world.digest, consumerOptions(world, { evidenceRoot: firstRoot, context }));
    assert.ok(first, 'the first lookup under this context owns evidence');
    assert.equal(fs.realpathSync(first.receiptPath).startsWith(fs.realpathSync(firstRoot) + path.sep), true);

    // The SAME opaque context with a different root: whatever the answer is, it
    // may never be a path the first root owned.
    const reused = resultCache.lookup(world.digest, consumerOptions(world, { evidenceRoot: secondRoot, context }));
    if (reused !== null) {
      assert.equal(fs.realpathSync(reused.receiptPath).startsWith(fs.realpathSync(secondRoot) + path.sep), true,
        'a reused context can never hand back the previous root\'s snapshot');
      assert.notEqual(fs.realpathSync(reused.receiptPath), fs.realpathSync(first.receiptPath));
    }
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('a shared source receipt yields one file-scope snapshot per selected row, never a whole-suite copy', () => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  try {
    const secondFile = 'tests/f-cache-e-second.test.js';
    const secondDigest = 'd'.repeat(64);
    const secondOutput = path.join(world.producerRoot, 'attempt-2.output');
    fs.writeFileSync(secondOutput, 'TAP version 13\nok 1 - second synthetic fixture\n1..1\n');
    const secondRow = nativePassRow(world, {
      file: secondFile,
      digest: secondDigest,
      attempts: [cleanAttempt(world, { outputPath: secondOutput, outputDigest: sha256(fs.readFileSync(secondOutput)) })],
    });
    writeSourceReceipt(world, { rows: [nativePassRow(world), secondRow] });
    recordMetadata(world);
    resultCache.record(secondDigest, { verdict: 'PASS', file: secondFile, tree: world.tree, receiptPath: world.receiptPath }, { dir: world.dir });

    assert.ok(resultCache.lookup(world.digest, consumerOptions(world)));
    assert.ok(resultCache.lookup(secondDigest, consumerOptions(world, { file: secondFile })));

    const snapshots = snapshotArtifacts(world);
    assert.equal(snapshots.length, 2, 'one snapshot per selected row');
    assert.deepEqual(snapshots.map((entry) => entry.json.tests[0].file).sort(), [world.file, secondFile].sort());
    for (const entry of snapshots) {
      assert.equal(entry.json.tests.length, 1, 'no N-times whole-suite copy');
      assert.equal(entry.json.tests[0].attempts.length, 1);
      assert.equal(entry.json.cacheEvidence.sourceReceiptPath, world.receiptPath);
    }
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('copied snapshot evidence is never republished as a producer source', () => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  try {
    writeSourceReceipt(world);
    recordMetadata(world);
    assert.ok(resultCache.lookup(world.digest, consumerOptions(world)));
    const snapshots = snapshotArtifacts(world);
    assert.equal(snapshots.length >= 1, true);

    // Re-point the digest at the snapshot itself: a copied, never-executed row
    // must not become a new producer source.
    resultCache.record(world.digest, { verdict: 'PASS', file: world.file, tree: world.tree, receiptPath: snapshots[0].path }, { dir: world.dir });
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, 'a snapshot is never a producer source');
    assert.equal(resultCache.lookup(world.digest, { dir: world.dir }), null, 'and never a diagnosis source either');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('cache evidence validators are explicit, return {ok, errors}, and structural validateTestResult stays free of hidden I/O', () => {
  const { validateCacheSourceRow, validateCachedSourceEvidence, validateCachedResultEvidence, validateTestResult } = require('../tools/test-result-schema');
  for (const fn of [validateCacheSourceRow, validateCachedSourceEvidence, validateCachedResultEvidence]) {
    assert.equal(typeof fn, 'function');
  }
  const world = fCacheEWorld();
  try {
    writeSourceReceipt(world);
    const row = nativePassRow(world);
    assert.deepEqual(validateCacheSourceRow(row, { file: world.file, digest: world.digest }), { ok: true, errors: [] });
    const wrongDigest = validateCacheSourceRow(row, { file: world.file, digest: 'f'.repeat(64) });
    assert.equal(wrongDigest.ok, false);
    assert.equal(wrongDigest.errors.length > 0, true);
    const wrongFile = validateCacheSourceRow(row, { file: 'tests/other.test.js', digest: world.digest });
    assert.equal(wrongFile.ok, false);
    assert.deepEqual(wrongDigest.errors.filter((error) => typeof error !== 'string'), [], 'reasons are fixed strings, never raw payload');

    const receipt = createTestResult({
      tree: world.tree,
      artifactDigest: 'c'.repeat(64),
      lane: 'ctm/unit',
      phases: [],
      tests: [{
        file: world.file, verdict: 'CACHED', cached: true, digest: world.digest,
        source: path.join(world.consumerRoot, 'absent-snapshot.json'),
        attempts: [{ attempt: 0, verdict: 'CACHED', cached: true, source: path.join(world.consumerRoot, 'absent-snapshot.json') }],
      }],
      skips: [], flaky: [], quarantined: [], resources: { leases: [] },
      startedAt: '2026-10-18T00:00:00.000Z', finishedAt: '2026-10-18T00:00:01.000Z',
      verdict: 'PASS', planPath: null, cachedCount: 1,
    });
    receipt.cacheEvidenceRoot = path.join(world.root, 'absent-evidence-root');
    assert.equal(validateTestResult(receipt).ok, true, 'validateTestResult stays purely structural');

    const missing = validateCachedSourceEvidence(receipt.tests[0], {
      consumerReceiptPath: world.consumerReceiptPath, cacheEvidenceRoot: receipt.cacheEvidenceRoot,
    });
    assert.equal(missing.ok, false, 'an absent owned snapshot is rejected');
    assert.equal(missing.errors.length > 0, true);

    const result = validateCachedResultEvidence(receipt, { receiptPath: world.consumerReceiptPath });
    assert.equal(result.ok, false, 'a cached-marked receipt without verifiable evidence is rejected');
    assert.equal(result.errors.length > 0, true);

    const unmarked = createTestResult({
      tree: world.tree, artifactDigest: 'c'.repeat(64), lane: 'ctm/unit', phases: [],
      tests: [{ file: world.file, verdict: 'PASS', exitCode: 0, attempts: [cleanAttempt(world)] }],
      skips: [], flaky: [], quarantined: [], resources: { leases: [] },
      startedAt: '2026-10-18T00:00:00.000Z', finishedAt: '2026-10-18T00:00:01.000Z',
      verdict: 'PASS', planPath: null, cachedCount: 0,
    });
    assert.deepEqual(validateCachedResultEvidence(unmarked, { receiptPath: world.consumerReceiptPath }), { ok: true, errors: [] },
      'a receipt with no cached marker needs no cache evidence');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('any cached marker is detected -- verdict CACHED, a cached flag, or an attempt-level cached flag', () => {
  const { validateCachedResultEvidence } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  try {
    const markers = [
      ['row verdict CACHED', { verdict: 'CACHED' }, false],
      ['row cached flag on a PASS row', { verdict: 'PASS', cached: true }, false],
      ['attempt-level cached flag on a PASS row', { verdict: 'PASS' }, true],
    ];
    for (const [name, rowOverride, attemptCached] of markers) {
      const attempt = cleanAttempt(world, attemptCached ? { cached: true, verdict: 'CACHED' } : {});
      const receipt = createTestResult({
        tree: world.tree, artifactDigest: 'c'.repeat(64), lane: 'ctm/unit', phases: [],
        tests: [{ file: world.file, exitCode: 0, ...rowOverride, attempts: [attempt] }],
        skips: [], flaky: [], quarantined: [], resources: { leases: [] },
        startedAt: '2026-10-18T00:00:00.000Z', finishedAt: '2026-10-18T00:00:01.000Z',
        verdict: 'PASS', planPath: null, cachedCount: rowOverride.verdict === 'CACHED' ? 1 : 0,
      });
      receipt.cacheEvidenceRoot = path.join(world.root, 'absent-evidence-root');
      const result = validateCachedResultEvidence(receipt, { receiptPath: world.consumerReceiptPath });
      assert.equal(result.ok, false, `${name}: a cached marker must not bypass evidence validation`);
    }
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('malformed consumer identity is a miss without invoking object serialization', () => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  try {
    writeSourceReceipt(world);
    recordMetadata(world);
    for (const field of ['evidenceRoot', 'consumerReceiptPath']) {
      let calls = 0;
      const hostile = { toJSON() { calls += 1; throw new Error('SECRET_UNLISTED_SERIALIZER'); } };
      assert.equal(resultCache.lookup(world.digest, consumerOptions(world, { [field]: hostile })), null);
      assert.equal(calls, 0, 'invalid consumer identity must be refused before memo serialization');
    }
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('one shared source is read once per run context, not once per selected row (work count, never elapsed time)', () => {
  const world = fCacheEWorld();
  const context = Object.freeze({});
  try {
    const secondFile = 'tests/f-cache-e-workcount.test.js';
    const secondDigest = 'e'.repeat(64);
    const secondOutput = path.join(world.producerRoot, 'attempt-workcount.output');
    fs.writeFileSync(secondOutput, 'TAP version 13\nok 1 - workcount fixture\n1..1\n');
    const secondRow = nativePassRow(world, {
      file: secondFile,
      digest: secondDigest,
      attempts: [cleanAttempt(world, { outputPath: secondOutput, outputDigest: sha256(fs.readFileSync(secondOutput)) })],
    });
    writeSourceReceipt(world, { rows: [nativePassRow(world), secondRow] });
    recordMetadata(world);
    resultCache.record(secondDigest, { verdict: 'PASS', file: secondFile, tree: world.tree, receiptPath: world.receiptPath }, { dir: world.dir });

    // Instrument ONLY the synchronous reads of the ONE known source receipt this
    // test created, and always restore the real function.
    const realReadFileSync = fs.readFileSync;
    let sourceReads = 0;
    fs.readFileSync = function countedReadFileSync(target, ...rest) {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(world.receiptPath)) sourceReads += 1;
      return realReadFileSync.call(fs, target, ...rest);
    };
    try {
      assert.ok(resultCache.lookup(world.digest, consumerOptions(world, { context })));
      assert.ok(resultCache.lookup(secondDigest, consumerOptions(world, { file: secondFile, context })));
      assert.ok(resultCache.lookup(world.digest, consumerOptions(world, { context })),
        'a repeated lookup inside the same run context is still a hit, not a one-shot');
    } finally {
      fs.readFileSync = realReadFileSync;
    }
    assert.equal(sourceReads, 1, 'the shared source is read once for this run context, not once per selected row');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Narrow controls for holes the earlier cache-source-evidence cases still
// had. These are SYNTHETIC PROTOCOL fixtures under os.tmpdir() -- real bytes and
// real receipts this test writes itself, never a claim that a native execution
// happened here. Every case reuses the helpers above.
// ---------------------------------------------------------------------------

function ownedRowFor(world, snapshotPath) {
  return {
    file: world.file,
    verdict: 'CACHED',
    cached: true,
    digest: world.digest,
    source: snapshotPath,
    attempts: [{ attempt: 0, verdict: 'CACHED', cached: true, digest: world.digest, source: snapshotPath }],
  };
}

function rewriteSnapshot(snapshotPath, mutate) {
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  mutate(snapshot);
  fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
  return snapshot;
}

function ownedProof(t, options = {}) {
  const world = fCacheEWorld(options);
  world.cacheLookupContext = Object.freeze({});
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  writeSourceReceipt(world);
  recordMetadata(world);
  const hit = resultCache.lookup(world.digest, consumerOptions(world));
  return { world, hit };
}

test('a source row is rejected for a wrong attempt number, a row-level cached flag, or a non-null qualification', (t) => {
  for (const [name, apply] of [
    ['attempt number 0', (world, row) => { row.attempts[0].attempt = 0; }],
    ['attempt number 2', (world, row) => { row.attempts[0].attempt = 2; }],
    ['row-level cached flag', (world, row) => { row.cached = true; }],
    ['non-null qualification', (world, row) => { row.qualification = { ok: true, reasons: [] }; }],
  ]) {
    const world = fCacheEWorld();
    world.cacheLookupContext = Object.freeze({});
    t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
    const row = nativePassRow(world);
    apply(world, row);
    writeSourceReceipt(world, { rows: [row] });
    recordMetadata(world);
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, `${name}: no owned green hit`);
  }
});

test('a native row missing its exact false flags or null signal is rejected', (t) => {
  for (const [name, attemptOverride] of [
    ['timedOut flag absent', { timedOut: undefined }],
    ['cancelled flag absent', { cancelled: undefined }],
    ['outputTruncated flag absent', { outputTruncated: undefined }],
    ['terminalSummaryComplete absent', { terminalSummaryComplete: undefined }],
    ['signal undefined instead of null', { signal: undefined }],
  ]) {
    const world = fCacheEWorld();
    world.cacheLookupContext = Object.freeze({});
    t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
    writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, attemptOverride)] })] });
    recordMetadata(world);
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, `${name}: no owned green hit`);
  }
});

test('one file with two rows of different digests, or a structurally invalid source receipt, is a MISS', (t) => {
  const duplicate = fCacheEWorld();
  duplicate.cacheLookupContext = Object.freeze({});
  t.after(() => fs.rmSync(duplicate.root, { recursive: true, force: true }));
  writeSourceReceipt(duplicate, {
    rows: [
      nativePassRow(duplicate),
      nativePassRow(duplicate, { digest: 'f'.repeat(64) }),
    ],
  });
  recordMetadata(duplicate);
  assert.equal(resultCache.lookup(duplicate.digest, consumerOptions(duplicate)), null,
    'two rows for one file are ambiguous even when only one digest matches');

  for (const name of ['missing artifactDigest', 'invalid row verdict']) {
    const world = fCacheEWorld();
    world.cacheLookupContext = Object.freeze({});
    t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
    if (name === 'missing artifactDigest') {
      writeSourceReceipt(world, { artifactDigest: undefined });
    } else {
      const row = nativePassRow(world);
      row.verdict = 'NOT_A_VERDICT';
      writeSourceReceipt(world, { rows: [row] });
    }
    recordMetadata(world);
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, `${name}: no owned green hit`);
  }
});

test('a FAIL source whose raw output is missing or tampered is a MISS, never diagnosis-by-skip', (t) => {
  for (const [name, mutate] of [
    ['output deleted', (world) => fs.rmSync(world.outputPath)],
    ['output tampered', (world) => fs.appendFileSync(world.outputPath, 'tampered\n')],
    ['outputDigest unbound', (world) => writeSourceReceipt(world, {
      verdict: 'FAIL',
      rows: [failedNativeRow(world, { attempts: [cleanAttempt(world, { verdict: 'FAIL', exitCode: 1, outputDigest: 'f'.repeat(64), records: [{ ok: false, name: 'fixture' }] })] })],
    })],
  ]) {
    const world = fCacheEWorld({ digest: 'c'.repeat(64) });
    world.cacheLookupContext = Object.freeze({});
    t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
    writeSourceReceipt(world, { verdict: 'FAIL', rows: [failedNativeRow(world)] });
    resultCache.record(world.digest, { verdict: 'FAIL', file: world.file, tree: world.tree, receiptPath: world.receiptPath }, { dir: world.dir });
    mutate(world);
    assert.equal(resultCache.lookup(world.digest, { dir: world.dir }), null, `${name}: even diagnosis needs verifiable output`);
    assert.equal(resultCache.lookup(world.digest, consumerOptions(world)), null, `${name}: and never a green hit`);
  }
});

test('an owned snapshot mutated in its copied row, lane, plan or provenance is rejected', (t) => {
  const { world, hit } = ownedProof(t);
  assert.ok(hit, 'the synthetic owned proof materializes');
  const consumer = { consumerReceiptPath: world.consumerReceiptPath, cacheEvidenceRoot: world.consumerRoot };
  const base = ownedRowFor(world, hit.receiptPath);
  const { validateCachedSourceEvidence } = require('../tools/test-result-schema');
  assert.deepEqual(validateCachedSourceEvidence(base, consumer), { ok: true, errors: [] },
    'the untouched synthetic proof is accepted');

  for (const [name, mutate] of [
    ['copied row file changed', (snapshot) => { snapshot.tests[0].file = 'tests/other.test.js'; }],
    ['copied row verdict changed', (snapshot) => { snapshot.tests[0].verdict = 'FAIL'; }],
    ['copied attempt number changed', (snapshot) => { snapshot.tests[0].attempts[0].attempt = 2; }],
    ['copied attempt marked cached', (snapshot) => { snapshot.tests[0].attempts[0].cached = true; }],
    ['copied cleanup proof removed', (snapshot) => { snapshot.tests[0].attempts[0].cleanup = { ok: true, terminal: true, fixture: { ok: false }, lease: { ok: true } }; }],
    ['snapshot planPath set', (snapshot) => { snapshot.planPath = '/tmp/not-a-plan.json'; }],
    ['snapshot lane changed', (snapshot) => { snapshot.lane = 'ctm/unit'; }],
    ['provenance kind changed', (snapshot) => { snapshot.cacheEvidence.kind = 'other'; }],
    ['provenance consumer identity changed', (snapshot) => { snapshot.cacheEvidence.consumerReceiptPath = path.join(path.dirname(snapshot.cacheEvidence.consumerReceiptPath), 'other-consumer.json'); }],
    ['provenance version changed', (snapshot) => { snapshot.cacheEvidence.version = 2; }],
    ['provenance source verdict unknown', (snapshot) => { snapshot.cacheEvidence.sourceVerdict = 'UNKNOWN'; }],
    ['provenance source path relative', (snapshot) => { snapshot.cacheEvidence.sourceReceiptPath = 'relative/receipt.json'; }],
    ['provenance digest not a sha256', (snapshot) => { snapshot.cacheEvidence.sourceReceiptDigest = 'short'; }],
  ]) {
    const world2 = fCacheEWorld();
    world2.cacheLookupContext = Object.freeze({});
    t.after(() => fs.rmSync(world2.root, { recursive: true, force: true }));
    writeSourceReceipt(world2);
    recordMetadata(world2);
    const hit2 = resultCache.lookup(world2.digest, consumerOptions(world2));
    assert.ok(hit2, `${name}: fixture materialized`);
    rewriteSnapshot(hit2.receiptPath, mutate);
    const row = ownedRowFor(world2, hit2.receiptPath);
    const result = validateCachedSourceEvidence(row, {
      consumerReceiptPath: world2.consumerReceiptPath, cacheEvidenceRoot: world2.consumerRoot,
    });
    assert.equal(result.ok, false, `${name}: the mutated proof is not a valid owned snapshot`);
    assert.equal(Array.isArray(result.errors) && result.errors.length > 0, true, `${name}: with fixed reasons`);
  }
});

test('a forged green row, a leaf symlink, or a foreign capsule is not valid owned evidence', (t) => {
  const { world, hit } = ownedProof(t);
  assert.ok(hit);
  const { validateCachedSourceEvidence } = require('../tools/test-result-schema');
  const consumer = { consumerReceiptPath: world.consumerReceiptPath, cacheEvidenceRoot: world.consumerRoot };

  const forged = ownedRowFor(world, hit.receiptPath);
  forged.verdict = 'PASS';
  forged.cached = true;
  assert.equal(validateCachedSourceEvidence(forged, consumer).ok, false,
    'a valid snapshot attached to a forged fresh PASS row is still invalid');

  const snapshotLink = path.join(world.consumerRoot, 'linked-snapshot.json');
  fs.symlinkSync(hit.receiptPath, snapshotLink);
  assert.equal(validateCachedSourceEvidence(ownedRowFor(world, snapshotLink), consumer).ok, false,
    'a leaf symlink to a real snapshot is not owned evidence');

  const copiedOutput = JSON.parse(fs.readFileSync(hit.receiptPath, 'utf8')).tests[0].attempts[0].outputPath;
  const outputLink = path.join(path.dirname(copiedOutput), 'linked-output.txt');
  fs.symlinkSync(copiedOutput, outputLink);
  rewriteSnapshot(hit.receiptPath, (snapshot) => { snapshot.tests[0].attempts[0].outputPath = outputLink; });
  assert.equal(validateCachedSourceEvidence(ownedRowFor(world, hit.receiptPath), consumer).ok, false,
    'a leaf symlink for the copied raw output is not owned evidence');

  const otherCapsule = path.join(world.consumerRoot, 'cache-source', 'another-capsule');
  fs.mkdirSync(otherCapsule, { recursive: true });
  const foreignOutput = path.join(otherCapsule, 'attempt-1.output');
  fs.copyFileSync(copiedOutput, foreignOutput);
  rewriteSnapshot(hit.receiptPath, (snapshot) => { snapshot.tests[0].attempts[0].outputPath = foreignOutput; });
  assert.equal(validateCachedSourceEvidence(ownedRowFor(world, hit.receiptPath), consumer).ok, false,
    'a copied output outside this snapshot\'s own capsule is not owned evidence');
});

test('a failed materialization with a colliding digest prefix cannot erase earlier owned proof', (t) => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  const secondFile = 'tests/cache-prefix-collision.test.js';
  const secondDigest = world.digest.slice(0, 12) + 'b'.repeat(52);
  const secondOutput = path.join(world.producerRoot, 'second-native.output');
  fs.writeFileSync(secondOutput, 'TAP version 13\nok 1 - second native fixture\n1..1\n');
  const secondRow = nativePassRow(world, {
    file: secondFile, digest: secondDigest,
    attempts: [cleanAttempt(world, { outputPath: secondOutput, outputDigest: sha256(fs.readFileSync(secondOutput)) })],
  });
  writeSourceReceipt(world, { rows: [nativePassRow(world), secondRow] });
  recordMetadata(world);
  resultCache.record(secondDigest, { verdict: 'PASS', file: secondFile, tree: world.tree, receiptPath: world.receiptPath }, { dir: world.dir });
  const hit = resultCache.lookup(world.digest, consumerOptions(world));
  assert.ok(hit, 'the first lookup owns evidence');
  const { validateCachedSourceEvidence } = require('../tools/test-result-schema');
  const consumer = { consumerReceiptPath: world.consumerReceiptPath, cacheEvidenceRoot: world.consumerRoot };
  assert.deepEqual(validateCachedSourceEvidence(ownedRowFor(world, hit.receiptPath), consumer), { ok: true, errors: [] });

  const realCopyFileSync = fs.copyFileSync;
  let calls = 0;
  let second = 'unset';
  fs.copyFileSync = function failingCopyFileSync(...args) {
    if (args[0] === secondOutput) {
      calls += 1;
      throw new Error('injected copy fault');
    }
    return realCopyFileSync.apply(fs, args);
  };
  try {
    assert.doesNotThrow(() => { second = resultCache.lookup(secondDigest, consumerOptions(world, { file: secondFile })); },
      'a copy fault inside cache materialization is a miss, never a thrown error');
  } finally {
    fs.copyFileSync = realCopyFileSync;
  }
  assert.ok(calls >= 1, 'the distinct-source fault actually reached materialization');
  assert.equal(second, null, 'the failing materialization is a miss');
  assert.deepEqual(validateCachedSourceEvidence(ownedRowFor(world, hit.receiptPath), consumer), { ok: true, errors: [] },
    'the earlier owned proof is still valid after the later fault');
});

test('read and close faults produce a fixed bad proof, one close, and no raw error text', (t) => {
  const { world, hit } = ownedProof(t);
  assert.ok(hit);
  const { validateCachedSourceEvidence } = require('../tools/test-result-schema');
  const consumer = { consumerReceiptPath: world.consumerReceiptPath, cacheEvidenceRoot: world.consumerRoot };
  const row = ownedRowFor(world, hit.receiptPath);

  const closeFaultFs = Object.create(fs);
  let closes = 0;
  closeFaultFs.closeSync = (fd) => { closes += 1; fs.closeSync(fd); throw new Error('SECRET_CLOSE_FAULT'); };
  let closeResult = 'unset';
  assert.doesNotThrow(() => { closeResult = validateCachedSourceEvidence(row, { ...consumer, fsImpl: closeFaultFs }); },
    'a close fault is contained into a bad proof, never a raw throw');
  assert.equal(closeResult.ok, false, 'positive bytes are not positive resource closure');
  assert.equal(closes, 1, 'the descriptor is closed exactly once and never re-closed');
  assert.equal(closeResult.errors.some((error) => String(error).includes('SECRET_CLOSE_FAULT')), false,
    'no raw fault text is exposed');

  const readFaultFs = Object.create(fs);
  readFaultFs.readSync = () => { throw new Error('SECRET_READ_FAULT'); };
  let readResult = 'unset';
  assert.doesNotThrow(() => { readResult = validateCachedSourceEvidence(row, { ...consumer, fsImpl: readFaultFs }); },
    'a read fault is contained into a bad proof, never a raw throw');
  assert.equal(readResult.ok, false);
  assert.equal(readResult.errors.some((error) => String(error).includes('SECRET_READ_FAULT')), false,
    'no raw fault text is exposed');
});

test('output hashing streams in bounded reads (work count, never elapsed time)', (t) => {
  const world = fCacheEWorld();
  world.cacheLookupContext = Object.freeze({});
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  const large = Buffer.alloc(3 * 64 * 1024 + 7, 0x61);
  fs.writeFileSync(world.outputPath, large);
  writeSourceReceipt(world, { rows: [nativePassRow(world, { attempts: [cleanAttempt(world, { outputDigest: sha256(large) })] })] });
  recordMetadata(world);
  const hit = resultCache.lookup(world.digest, consumerOptions(world));
  assert.ok(hit, 'the large synthetic proof materializes');

  const { validateCachedSourceEvidence } = require('../tools/test-result-schema');
  const countingFs = Object.create(fs);
  const lengths = [];
  countingFs.readSync = (fd, buffer, offset, length, position) => {
    lengths.push(length);
    return fs.readSync(fd, buffer, offset, length, position);
  };
  const result = validateCachedSourceEvidence(ownedRowFor(world, hit.receiptPath), {
    consumerReceiptPath: world.consumerReceiptPath, cacheEvidenceRoot: world.consumerRoot, fsImpl: countingFs,
  });
  assert.deepEqual(result, { ok: true, errors: [] });
  assert.equal(lengths.length >= 4, true, 'a multi-chunk output is read in several bounded chunks');
  assert.equal(lengths.every((length) => length <= 64 * 1024), true, 'no read asks for more than the bounded buffer');
});

// ---------------------------------------------------------------------------
// The native-only source validator and the bounded strict raw
// inspection. Both are NEW production exports for the strict Node campaign
// consumer; the cases below are synthetic protocol fixtures under os.tmpdir(),
// exactly like the cache sections above -- they never claim a native
// execution happened here. Every OLD case above keeps its name and purpose;
// nothing here is a membership or size threshold.
// ---------------------------------------------------------------------------

function nativeRowWithoutDigest(world, overrides = {}) {
  const row = nativePassRow(world, overrides);
  delete row.digest;
  return row;
}

function failedRowWithoutDigest(world, overrides = {}) {
  const row = failedNativeRow(world, overrides);
  delete row.digest;
  return row;
}

// Records every top-level string property read, so a capture order/count contract
// is asserted directly instead of inferred.
function recordingRow(row, reads) {
  return new Proxy(row, {
    get(target, key) {
      if (typeof key === 'string') reads.push(key);
      return target[key];
    },
  });
}

test('the native-only validator accepts a digest-free PASS/FAIL row and never reads row.digest', () => {
  const { validateNativeSourceRow } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  try {
    assert.deepEqual(validateNativeSourceRow(nativeRowWithoutDigest(world), { file: world.file }), { ok: true, errors: [] },
      'a native PASS row with no digest at all is valid strict evidence');
    assert.deepEqual(validateNativeSourceRow(nativeRowWithoutDigest(world), { file: world.file, verdict: 'PASS' }), { ok: true, errors: [] },
      'PASS is the default verdict');
    assert.deepEqual(validateNativeSourceRow(failedRowWithoutDigest(world), { file: world.file, verdict: 'FAIL' }), { ok: true, errors: [] },
      'the diagnostic FAIL native-history semantics are preserved without a digest');

    let digestReads = 0;
    const hostile = nativeRowWithoutDigest(world);
    Object.defineProperty(hostile, 'digest', {
      configurable: true,
      enumerable: true,
      get() { digestReads += 1; throw new Error('SECRET_DIGEST_GETTER'); },
    });
    assert.deepEqual(validateNativeSourceRow(hostile, { file: world.file }), { ok: true, errors: [] },
      'a throwing digest getter is never consulted');
    assert.equal(digestReads, 0, 'the native-only API never reads or synthesizes row.digest');

    const { validateCacheSourceRow } = require('../tools/test-result-schema');
    const missing = validateCacheSourceRow(nativeRowWithoutDigest(world), { file: world.file, digest: world.digest });
    assert.equal(missing.ok, false, 'the cache path still requires the exact digest binding (no synthesis on its behalf)');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('the cache path keeps its exact capture order/count while the native-only capture skips digest', () => {
  const { validateCacheSourceRow, validateNativeSourceRow } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  try {
    const cacheReads = [];
    assert.deepEqual(validateCacheSourceRow(recordingRow(nativePassRow(world), cacheReads), { file: world.file, digest: world.digest }),
      { ok: true, errors: [] });
    assert.deepEqual(cacheReads, ['file', 'digest', 'verdict', 'cached', 'bundle', 'qualification', 'exitCode', 'attempts'],
      'the cache wrapper captures each row property once, in its original order');

    const nativeReads = [];
    assert.deepEqual(validateNativeSourceRow(recordingRow(nativeRowWithoutDigest(world), nativeReads), { file: world.file }),
      { ok: true, errors: [] });
    assert.deepEqual(nativeReads, ['file', 'verdict', 'cached', 'bundle', 'qualification', 'exitCode', 'attempts'],
      'the native-only capture skips digest and reads every other fact exactly once');

    const wrongDigest = validateCacheSourceRow(recordingRow(nativePassRow(world), []), { file: world.file, digest: 'f'.repeat(64) });
    assert.equal(wrongDigest.ok, false, 'the cache path still refuses a mismatched digest');
    assert.deepEqual(wrongDigest.errors.filter((error) => typeof error !== 'string'), [], 'reasons stay fixed strings');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('the native-only validator refuses malformed rows, markers, native history, raw output and cleanup', (t) => {
  const { validateNativeSourceRow } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  const refuse = (name, row, options = { file: world.file }) => {
    const result = validateNativeSourceRow(row, options);
    assert.equal(result.ok, false, `${name}: refused`);
    assert.equal(Array.isArray(result.errors) && result.errors.length > 0, true, `${name}: with a fixed reason`);
    assert.deepEqual(result.errors.filter((error) => typeof error !== 'string'), [], `${name}: reasons are fixed strings, never payload`);
  };

  for (const [name, row] of [['null row', null], ['array row', []], ['string row', 'row'], ['numeric row', 42]]) refuse(name, row);
  refuse('wrong file', nativeRowWithoutDigest(world, { file: 'tests/other.test.js' }));
  refuse('blank file option', nativeRowWithoutDigest(world), { file: '' });
  refuse('non-string file option', nativeRowWithoutDigest(world), { file: 42 });
  refuse('unknown verdict option', nativeRowWithoutDigest(world), { file: world.file, verdict: 'CACHED' });
  refuse('row verdict mismatch', nativeRowWithoutDigest(world), { file: world.file, verdict: 'FAIL' });
  refuse('row-level cached flag', nativeRowWithoutDigest(world, { cached: true }));
  refuse('row-level bundle marker', nativeRowWithoutDigest(world, { bundle: { files: [] } }));
  refuse('row-level qualification', nativeRowWithoutDigest(world, { qualification: { ok: true, reasons: [] } }));
  refuse('attempts not an array', nativeRowWithoutDigest(world, { attempts: undefined }));
  refuse('no attempts', nativeRowWithoutDigest(world, { attempts: [] }));
  refuse('non-object attempt', nativeRowWithoutDigest(world, { attempts: [null] }));
  refuse('two attempts on a PASS row', nativeRowWithoutDigest(world, { attempts: [cleanAttempt(world), cleanAttempt(world, { attempt: 2 })] }));
  refuse('PASS row exitCode 1', nativeRowWithoutDigest(world, { exitCode: 1 }));
  refuse('FAIL row exitCode 0', failedRowWithoutDigest(world, { exitCode: 0 }), { file: world.file, verdict: 'FAIL' });
  refuse('FAIL row exitCode missing', failedRowWithoutDigest(world, { exitCode: undefined }), { file: world.file, verdict: 'FAIL' });

  for (const [name, attemptOverride] of [
    ['attempt number 0', { attempt: 0 }],
    ['attempt number 2', { attempt: 2 }],
    ['attempt cached marker', { cached: true }],
    ['attempt bundle marker', { bundle: { files: [] } }],
    ['attempt qualification non-null', { qualification: { ok: true } }],
    ['attempt verdict mismatch', { verdict: 'FAIL', exitCode: 1 }],
    ['attempt timedOut true', { timedOut: true }],
    ['attempt cancelled true', { cancelled: true }],
    ['attempt terminalExitStall true', { terminalExitStall: true }],
    ['attempt exitHang true', { exitHang: true }],
    ['attempt outputTruncated true', { outputTruncated: true }],
    ['attempt signal non-null', { signal: 'SIGTERM' }],
    ['attempt terminalSummaryComplete absent', { terminalSummaryComplete: undefined }],
    ['attempt cleanup not positive', { cleanup: { ok: true, terminal: true, fixture: { ok: false }, lease: { ok: true } } }],
    ['attempt duration negative', { durationMs: -1 }],
    ['attempt startedAt malformed', { startedAt: 'not-a-date' }],
    ['attempt outputDigest malformed', { outputDigest: 'short' }],
    ['attempt outputPath relative', { outputPath: 'relative/attempt.output' }],
  ]) {
    refuse(name, nativeRowWithoutDigest(world, { attempts: [cleanAttempt(world, attemptOverride)] }));
  }

  refuse('missing raw output', nativeRowWithoutDigest(world, {
    attempts: [cleanAttempt(world, { outputPath: path.join(world.producerRoot, 'absent-attempt.output') })],
  }));
  const tampered = path.join(world.producerRoot, 'tampered-attempt.output');
  fs.writeFileSync(tampered, 'TAP version 13\nok 1 - tampered\n1..1\n');
  refuse('tampered raw output', nativeRowWithoutDigest(world, {
    attempts: [cleanAttempt(world, { outputPath: tampered })],
  }));
  const outputLink = path.join(world.producerRoot, 'linked-attempt.output');
  fs.symlinkSync(world.outputPath, outputLink);
  refuse('symlinked raw output leaf', nativeRowWithoutDigest(world, {
    attempts: [cleanAttempt(world, { outputPath: outputLink })],
  }));
  refuse('nonregular raw output', nativeRowWithoutDigest(world, {
    attempts: [cleanAttempt(world, { outputPath: world.producerRoot })],
  }));
});

test('strict raw inspection returns output only after complete identity, byte and digest agreement', () => {
  const { inspectNativeOutput } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  try {
    const text = fs.readFileSync(world.outputPath, 'utf8');
    assert.deepEqual(inspectNativeOutput(world.outputPath, {
      expectedDigest: world.outputDigest, expectedBytes: world.outputBytes.length, parseBytes: 1024 * 1024,
    }), { ok: true, errors: [], output: text, bytes: world.outputBytes.length, digest: world.outputDigest },
    'the decoded text, its byte count and its digest are the verified facts');
  } finally {
    fs.rmSync(world.root, { recursive: true, force: true });
  }
});

test('strict raw inspection refuses bad bounds, mismatched identity, links, non-files and I/O uncertainty', (t) => {
  const { inspectNativeOutput } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  const bytes = world.outputBytes.length, digest = world.outputDigest, parseBytes = 1024 * 1024;
  const unverified = { ok: false, errors: ['strict native output unverified'] };
  const refuse = (name, target, options, fsImpl) => {
    const result = inspectNativeOutput(target, fsImpl ? { ...options, fsImpl } : options);
    assert.deepEqual(result, unverified, `${name}: one fixed category, no raw detail`);
    assert.equal(Object.hasOwn(result, 'output'), false, `${name}: never partial text`);
  };

  refuse('wrong digest', world.outputPath, { expectedDigest: 'f'.repeat(64), expectedBytes: bytes, parseBytes });
  refuse('wrong length', world.outputPath, { expectedDigest: digest, expectedBytes: bytes + 1, parseBytes });
  refuse('zero expectedBytes', world.outputPath, { expectedDigest: digest, expectedBytes: 0, parseBytes });
  refuse('negative expectedBytes', world.outputPath, { expectedDigest: digest, expectedBytes: -1, parseBytes });
  refuse('fractional expectedBytes', world.outputPath, { expectedDigest: digest, expectedBytes: bytes + 0.5, parseBytes });
  refuse('string expectedBytes', world.outputPath, { expectedDigest: digest, expectedBytes: String(bytes), parseBytes });
  refuse('zero parseBytes', world.outputPath, { expectedDigest: digest, expectedBytes: bytes, parseBytes: 0 });
  refuse('negative parseBytes', world.outputPath, { expectedDigest: digest, expectedBytes: bytes, parseBytes: -1 });
  refuse('missing parseBytes', world.outputPath, { expectedDigest: digest, expectedBytes: bytes });
  refuse('parseBytes below the byte count', world.outputPath, { expectedDigest: digest, expectedBytes: bytes, parseBytes: bytes - 1 });
  refuse('malformed digest', world.outputPath, { expectedDigest: 'short', expectedBytes: bytes, parseBytes });
  refuse('uppercase digest', world.outputPath, { expectedDigest: digest.toUpperCase(), expectedBytes: bytes, parseBytes });
  refuse('missing digest', world.outputPath, { expectedBytes: bytes, parseBytes });
  refuse('relative target', 'relative/attempt.output', { expectedDigest: digest, expectedBytes: bytes, parseBytes });
  refuse('non-string target', 42, { expectedDigest: digest, expectedBytes: bytes, parseBytes });
  refuse('missing target file', path.join(world.producerRoot, 'absent.output'), { expectedDigest: digest, expectedBytes: bytes, parseBytes });
  refuse('nonregular target', world.producerRoot, { expectedDigest: digest, expectedBytes: bytes, parseBytes });

  const link = path.join(world.producerRoot, 'linked.output');
  fs.symlinkSync(world.outputPath, link);
  refuse('leaf symlink target', link, { expectedDigest: digest, expectedBytes: bytes, parseBytes });

  const driftingFs = Object.create(fs);
  let fstats = 0;
  driftingFs.fstatSync = (fd) => {
    const stat = fs.fstatSync(fd);
    fstats += 1;
    if (fstats !== 2) return stat;
    const moved = Object.create(stat);
    moved.size = stat.size + 1;
    return moved;
  };
  refuse('identity change across the read', world.outputPath, { expectedDigest: digest, expectedBytes: bytes, parseBytes }, driftingFs);
  assert.equal(fstats, 2, 'both the pre-read and post-read stat were observed');

  const readFaultFs = Object.create(fs);
  readFaultFs.readSync = () => { throw new Error('SECRET_READ_FAULT'); };
  refuse('read fault', world.outputPath, { expectedDigest: digest, expectedBytes: bytes, parseBytes }, readFaultFs);

  const closeFaultFs = Object.create(fs);
  let closes = 0;
  closeFaultFs.closeSync = (fd) => { closes += 1; fs.closeSync(fd); throw new Error('SECRET_CLOSE_FAULT'); };
  refuse('close fault', world.outputPath, { expectedDigest: digest, expectedBytes: bytes, parseBytes }, closeFaultFs);
  assert.equal(closes, 1, 'the descriptor is closed exactly once and never re-closed');

  // Descriptor 0 is owned: it is closed exactly once, and a close failure on it is
  // uncertainty rather than a positive read.
  const realFd = fs.openSync(world.outputPath, 'r');
  try {
    const virtualFdZero = (failClose) => {
      const state = { readBytes: 0, reads: [], closes: [], stats: [] };
      const operations = Object.create(fs);
      operations.openSync = () => 0;
      operations.fstatSync = (fd) => { state.stats.push(fd); return fs.fstatSync(realFd); };
      operations.readSync = (fd, buffer, offset, length) => {
        state.reads.push(fd);
        const count = fs.readSync(realFd, buffer, offset, length, state.readBytes);
        state.readBytes += count;
        return count;
      };
      operations.closeSync = (fd) => {
        state.closes.push(fd);
        if (failClose) throw new Error('SECRET_FD0_CLOSE_FAULT');
      };
      return { operations, state };
    };
    const healthyZero = virtualFdZero(false);
    assert.deepEqual(inspectNativeOutput(world.outputPath, {
      expectedDigest: digest, expectedBytes: bytes, parseBytes, fsImpl: healthyZero.operations,
    }), { ok: true, errors: [], output: world.outputBytes.toString('utf8'), bytes, digest },
    'an injected owned handle 0 is validated and closed, not confused with an absent handle');
    const failingZero = virtualFdZero(true);
    assert.deepEqual(inspectNativeOutput(world.outputPath, {
      expectedDigest: digest, expectedBytes: bytes, parseBytes, fsImpl: failingZero.operations,
    }), unverified, 'a close failure on descriptor 0 is uncertainty, never a positive read');
    for (const { state } of [healthyZero, failingZero]) {
      assert.equal(state.readBytes, bytes, 'both controls read all valid bytes before close');
      assert.deepEqual(state.stats, [0, 0], 'both controls reach the post-read identity check');
      assert.ok(state.reads.length > 0 && state.reads.every(fd => fd === 0));
      assert.deepEqual(state.closes, [0], 'the captured handle is closed exactly once');
    }
  } finally {
    fs.closeSync(realFd);
  }
});

test('strict inspection reads bounded chunks, decodes split multibyte text once, and refuses a parse overrun', (t) => {
  const { inspectNativeOutput } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  const parseBytes = 1024 * 1024, chunk = 64 * 1024;
  const seamPath = path.join(world.producerRoot, 'seam.output');
  // The first multibyte character starts exactly at the 64 KiB read seam, so a
  // per-chunk decode would corrupt it; the tail forces a third bounded read.
  const body = Buffer.concat([
    Buffer.alloc(chunk - 1, 0x61),
    Buffer.from('\u00fc\u00f1\u00ee\u2713 \u2014 dash\n', 'utf8'),
    Buffer.alloc(chunk, 0x62),
  ]);
  fs.writeFileSync(seamPath, body);
  const wrongChunkDecode = Array.from({ length: Math.ceil(body.length / chunk) },
    (_, index) => body.subarray(index * chunk, (index + 1) * chunk).toString('utf8')).join('');
  assert.ok(wrongChunkDecode.includes('\uFFFD'), 'the deliberately wrong per-chunk decoder actually corrupts this boundary');
  const countingFs = Object.create(fs);
  const lengths = [];
  countingFs.readSync = (fd, buffer, offset, length, position) => {
    lengths.push(length);
    return fs.readSync(fd, buffer, offset, length, position);
  };
  const result = inspectNativeOutput(seamPath, {
    expectedDigest: sha256(body), expectedBytes: body.length, parseBytes, fsImpl: countingFs,
  });
  assert.deepEqual(result, { ok: true, errors: [], output: body.toString('utf8'), bytes: body.length, digest: sha256(body) },
    'a multi-chunk body is hashed and decoded as one identity');
  assert.equal(lengths.length >= 3, true, 'a multi-chunk body is read in several bounded chunks');
  assert.equal(lengths.every((length) => length <= 64 * 1024), true, 'no read asks for more than the bounded buffer');
  assert.equal(result.output.includes('\u2713'), true, 'a chunk-split multibyte character decodes intact');
  assert.equal(result.output.includes('\uFFFD'), false, 'the concatenation is decoded once, never per chunk');

  const overrun = Buffer.alloc(chunk + 1, 0x61);
  const overrunPath = path.join(world.producerRoot, 'overrun.output');
  fs.writeFileSync(overrunPath, overrun);
  assert.deepEqual(inspectNativeOutput(overrunPath, {
    expectedDigest: sha256(overrun), expectedBytes: overrun.length, parseBytes: chunk,
  }), { ok: false, errors: ['strict native output unverified'] },
  'a raw body beyond the parse window is refused, never silently truncated');
});

test('native-only validation contains null and unreadable option records', (t) => {
  const { validateNativeSourceRow } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  const unreadable = new Proxy({}, { get() { throw new Error('SECRET_NATIVE_OPTIONS'); } });
  for (const options of [null, unreadable]) {
    let result;
    assert.doesNotThrow(() => { result = validateNativeSourceRow(nativeRowWithoutDigest(world), options); });
    assert.deepEqual(result, { ok: false, errors: ['native source evidence unavailable'] });
  }
});

test('raw inspection contains null and unreadable option records', (t) => {
  const { inspectNativeOutput } = require('../tools/test-result-schema');
  const world = fCacheEWorld();
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  const unreadable = new Proxy({}, { get() { throw new Error('SECRET_RAW_OPTIONS'); } });
  for (const options of [null, unreadable]) {
    let result;
    assert.doesNotThrow(() => { result = inspectNativeOutput(world.outputPath, options); });
    assert.deepEqual(result, { ok: false, errors: ['strict native output unverified'] });
  }
});

test('strict required-input digest refuses read failure without changing the legacy missing marker', (t) => {
  const { digestFiles } = require('../tools/test-process-launcher');
  const world = fCacheEWorld();
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  assert.equal(digestFiles([world.outputPath], { required: true }), digestFiles([world.outputPath]));
  const absent = path.join(world.root, 'absent-selected.test.js');
  const legacy = crypto.createHash('sha256').update(absent).update('<missing>').digest('hex');
  assert.equal(digestFiles([absent]), legacy, 'old diagnostic callers retain the missing-input recipe');
  assert.throws(() => digestFiles([absent], { required: true }), { code: 'ENOENT' },
    'a required input must be read successfully, not represented by a missing marker');
});

test('strict composition contains null and unreadable option records', () => {
  const { verifyStrictNodeAttempt } = require('../tools/strict-node-attempt-evidence');
  const unreadable = new Proxy({}, { get() { throw new Error('SECRET_STRICT_OPTIONS'); } });
  for (const options of [null, unreadable]) {
    let result;
    assert.doesNotThrow(() => { result = verifyStrictNodeAttempt(null, '/synthetic-result.json', options); });
    assert.deepEqual(result, { ok: false, errors: ['source attempt binding'] });
  }
});


test('cache decision diagnostics preserve eligibility and distinguish absent entries from rejected evidence', (t) => {
  for (const [file, options, reason] of [
    ['tests/a.test.js', { tier: 'unit' }, 'eligible'],
    ['tests/a.test.js', { tier: 'unit', undeclaredDynamic: true, quarantine: true }, 'undeclared-input'],
    ['tests/a.test.js', { tier: 'unit', quarantine: true }, 'quarantine'],
    ['tests-e2e/a.test.js', { tier: 'e2e' }, 'ineligible-tier'],
    ['tests/rendering/a.test.js', { tier: 'unit' }, 'ineligible-tier'],
    ['tests/a.test.js', { tier: 'unit', resourceClass: ['sqlite-writer:a'] }, 'ineligible-resource'],
  ]) {
    const decision = resultCache.eligibilityDecision(file, options);
    assert.equal(decision.reason, reason);
    assert.equal(decision.eligible, resultCache.eligible(file, options));
  }
  const world = fCacheEWorld();
  t.after(() => fs.rmSync(world.root, { recursive: true, force: true }));
  const options = consumerOptions(world);
  assert.deepEqual(resultCache.lookupDecision(world.digest, options), { value: null, reason: 'no-entry' });
  assert.deepEqual(resultCache.lookupDecision('invalid', options), { value: null, reason: 'unknown' });
  const metadata = recordMetadata(world);
  assert.deepEqual(resultCache.lookupDecision(world.digest, options), { value: null, reason: 'invalid-evidence' }, 'missing source is not missing metadata');
  const { receipt } = writeSourceReceipt(world);
  const { validateTestResult } = require('../tools/test-result-schema');
  assert.equal(validateTestResult(receipt).ok, true, 'legacy receipt needs no new field');
  receipt.tests[0].cacheDecision = 'invented';
  assert.equal(validateTestResult(receipt).ok, false, 'diagnostics use a closed reason vocabulary');
  receipt.tests[0].cacheDecision = 'no-entry';
  assert.equal(validateTestResult(receipt).ok, true);
  const observed = [];
  const hit = resultCache.lookup(world.digest, { ...options, onDecision: reason => observed.push(reason) });
  assert.ok(hit);
  assert.deepEqual(observed, ['hit']);
  assert.equal(resultCache.lookupDecision(world.digest, { dir: world.dir }).reason, 'historical-pass');
  assert.ok(resultCache.lookup(world.digest, { ...options, onDecision: () => { throw new Error('observer'); } }), 'diagnostic observer cannot change cache reuse');
  fs.writeFileSync(metadata, 'malformed');
  assert.deepEqual(resultCache.lookupDecision(world.digest, options), { value: null, reason: 'invalid-evidence' });
  assert.equal(resultCache.lookup(world.digest, options), null);
});
