'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const LARGE_METADATA_PADDING_LEAVES = 6000;



function mkFixture(files) {
  const root = fs.mkdtempSync(path.join(S.tempRoot, 'impact-graph-fixture-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

function gitFixture(files) {
  const root = mkFixture(files);
  // Every fixture Git operation runs with the canonical
  // sanitized environment, so ambient GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE from an
  // upstream `git` cannot redirect `git init`/`add`/`commit` at the real repository
  // (via tools/git-test-env.js).
  const env = S.sanitizedGitEnv();
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const result = S.spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
  }
  return root;
}

function gitCommitAll(root, message) {
  const env = S.sanitizedGitEnv();
  for (const args of [['add', '.'], ['commit', '-qm', message]]) {
    const result = S.spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
  }
}

function gitBufferEnv(root, args, input) {
  const result = S.spawnSync('git', args, {
    cwd: root, env: S.sanitizedGitEnv(), encoding: 'buffer', maxBuffer: S.FIXTURE_GIT_MAX_BUFFER,
    ...(input === undefined ? {} : { input }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

// Builds a tree from the fixture's own non-recursive HEAD records plus
// LARGE_METADATA_PADDING_LEAVES out-of-root, non-JS padding leaves that all share one
// real `hash-object -w --stdin` blob. The tools/lib/ and tests/ subtree OIDs are reused
// verbatim, so both JS records (mode/OID/path) are byte-identical to the small listing.
function largeMetadataTree(root) {
  assert.equal(
    fs.realpathSync(gitBufferEnv(root, ['rev-parse', '--show-toplevel']).toString().trim()),
    fs.realpathSync(root),
    'every fixture Git operation must stay inside its own temporary repository',
  );
  const rootEntries = gitBufferEnv(root, ['ls-tree', '-z', 'HEAD']);
  const paddingOid = gitBufferEnv(root, ['hash-object', '-w', '--stdin'], Buffer.from('metadata fixture\n')).toString().trim();
  const padding = [];
  let paddingRecordLength = 0;
  for (let i = 0; i < LARGE_METADATA_PADDING_LEAVES; i += 1) {
    const name = `padding-${String(i).padStart(5, '0')}-${'x'.repeat(170)}.txt`;
    const record = `100644 blob ${paddingOid}\t${name}\0`;
    paddingRecordLength = Buffer.byteLength(record);
    padding.push(record);
  }
  const largeTree = gitBufferEnv(root, ['mktree', '-z'], Buffer.concat([rootEntries, Buffer.from(padding.join(''))])).toString().trim();
  const smallListing = gitBufferEnv(root, ['ls-tree', '-r', '-z', 'HEAD']);
  const largeListing = gitBufferEnv(root, ['ls-tree', '-r', '-z', largeTree]);
  const jsRecords = (bytes) => bytes.toString('utf8').split('\0').filter(Boolean)
    .filter((line) => line.endsWith('\tlib/source.js') || line.endsWith('\ttests/source.test.js')).sort();
  assert.deepEqual(jsRecords(largeListing), jsRecords(smallListing),
    'the large tree reuses the exact tools/lib/ and tests/ subtree OIDs, so both JS records are byte-identical');
  assert.equal(largeListing.toString('utf8').split('\0').filter(Boolean).length, LARGE_METADATA_PADDING_LEAVES + 2);
  // Exact byte shape for the 6,000-leaf fixture, then the mechanism assertion: the
  // complete listing is over the 1 MiB default it exists to exceed (not a timing budget).
  assert.equal(largeListing.length, LARGE_METADATA_PADDING_LEAVES * paddingRecordLength + smallListing.length);
  assert.ok(largeListing.length > 1024 * 1024,
    `the complete listing (${largeListing.length} bytes) must exceed the 1 MiB default transport budget`);
  return largeTree;
}

function fsError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function fakeEntry(name, kind) {
  return { name, isDirectory: () => kind === 'directory', isFile: () => kind === 'file' };
}

function historicalDigestFiles() {
  return {
    'tests/a.test.js': "// @test-inputs: ../assets/header/*.txt\nthrow new Error('historical test must never execute'); require('./helpers/read.js');\n",
    'tests/helpers/read.js': "// @test-inputs: ../../assets/helper/\nthrow new Error('historical helper must never execute'); const fs = require('node:fs'); const path = require('node:path'); fs.readFileSync(path.join(__dirname, '../../assets/read.txt'), 'utf8'); module.exports = require('../../lib/data.json');\n",
    'lib/data.json': '{"value":1}\n', 'lib/unrelated.js': 'module.exports = 1;\n',
    'assets/header/a.txt': 'header-a', 'assets/header/b.txt': 'header-b',
    'assets/helper/nested/input.txt': 'helper-input', 'assets/read.txt': 'literal-read',
    'assets/contract/input.txt': 'contract-input', 'assets/other.txt': 'other-input',
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [{ tests: ['tests/*.test.js'], inputs: ['assets/contract/*.txt'] }] }),
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [] }),
    'tools/test-runner-adapter.js': 'module.exports = {};\n',
    'tools/test-process-launcher.js': 'module.exports = {};\n',
    'tools/lib-test-env.js': 'module.exports = {};\n',
  };
}

function digestInHistoricalView(root, ref, consume = result => result) {
  const { withHistoricalSourceView } = require('../../../tools/test-plan');
  const { digestForTest } = require('../../../tools/test-input-digest');
  return withHistoricalSourceView(root, ref, ['tests', 'lib'], view => {
    const options = { rootDir: root, graph: view.graph, blobShaOf: view.blobShaOf, readText: view.readText, tier: 'integration', fileTimeoutMs: 300000, resourceClass: ['filesystem'], component: 'root', assetDigestFor: () => 'fixed-historical-asset' };
    return consume(digestForTest('tests/a.test.js', options), view, options);
  });
}

// ---------------------------------------------------------------------------
// Reach-only
// fallback (the two component-membership sweeps are gone), the CommonJS
// script-mode parse fallback, and tests/dynamic-requires.json declaration
// validation.
// ---------------------------------------------------------------------------

function withDeclaredSites(files, declared) {
  return { ...files, 'tests/dynamic-requires.json': JSON.stringify(declared) };
}

function uniqueCachePath(tag) {
  return path.join(S.tempRoot, `wp1-decl-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
}
exports.mkFixture = mkFixture;
exports.gitFixture = gitFixture;
exports.gitCommitAll = gitCommitAll;
exports.gitBufferEnv = gitBufferEnv;
exports.largeMetadataTree = largeMetadataTree;
exports.fsError = fsError;
exports.fakeEntry = fakeEntry;
exports.historicalDigestFiles = historicalDigestFiles;
exports.digestInHistoricalView = digestInHistoricalView;
exports.withDeclaredSites = withDeclaredSites;
exports.uniqueCachePath = uniqueCachePath;
