'use strict';

// The cache-key stability POLICY for the per-file input digest.
//
// The defect this guards: the manifest's `['asset', component, digest]` row is PER-COMPONENT
// (tools/test-input-digest.js's componentAssetDigest hashes every non-JS path under the component
// prefix), and it was computed from blobShaMap()'s WORKING-TREE map. A path that a run itself
// creates -- an untracked artifact, a scratch file -- therefore re-keyed every test in that
// component on every run, at the same commit, for a test whose own bytes and whole closure were
// unchanged. The asset row now reads the IMMUTABLE tree of the ref under test (blobShaMapAt),
// while the per-file ['file', ...], ['closure', ...] and ['source-read', ...] rows keep the
// working-tree overlay -- those are what bind a candidate's change to the tests that observe it.
//
// Both directions are asserted here: an artifact the run creates must NOT move the key, while a
// genuinely candidate-changed input (a committed asset, a closure member) still must.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { blobShaMap, blobShaMapAt, digestForTest } = require('../../../tools/test-input-digest');
const graphLib = require('../../../tools/test-impact-graph');
const { TIER_FILE_TIMEOUT_MS } = require('../../../tools/lib-test-env');
const resultCache = require('../../../tools/test-result-cache');
const { CTM_DIR, AGENT_DIR, BIN_DIR } = require('../../../tests/helpers/tree-layout');

const ROOT_DIRS = Object.freeze([`${CTM_DIR}/tests`, BIN_DIR]);

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

// A minimal repo whose HEAD is a real commit, so blobShaMapAt(root, 'HEAD') resolves.
function gitFixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-cache-miss-policy-'));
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
  [`${BIN_DIR}/lib-test-env.js`]: fs.readFileSync(require.resolve('../../../tools/lib-test-env'), 'utf8'),
  [`${BIN_DIR}/test-runner-adapter.js`]: 'module.exports = {};\n',
  [`${BIN_DIR}/test-process-launcher.js`]: 'module.exports = {};\n',
  [`${CTM_DIR}/lib/helper.js`]: 'module.exports = { greet: () => "hi" };\n',
  [`${CTM_DIR}/tests/example.test.js`]: "const helper = require('../lib/helper');\nrequire('node:test')('example', () => { helper.greet(); });\n",
  [`${CTM_DIR}/public/app.json`]: '{"version":1}\n',
  // A non-JS component asset that is in the 'static' asset scope too (`public/` is
  // deliberately excluded there -- see isComponentAssetPath), so it exercises the asset row
  // for a unit test.
  [`${CTM_DIR}/lib/data.json`]: '{"version":1}\n',
};

const TEST_FILE = `${CTM_DIR}/tests/example.test.js`;
const ASSET = `${CTM_DIR}/lib/data.json`;

// The runner's own shape: a graph over the fixture plus a blob-sha map, then digestForTest with the
// component asset row. Never reads file content itself.
function digestWith(root, blobShaOf) {
  const { graph } = graphLib.loadOrBuildGraph(root, { roots: ROOT_DIRS });
  return digestForTest(TEST_FILE, {
    graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit,
    resourceClass: ['pure'], component: 'ctm', blobShaOf,
  });
}

function digestAt(root) {
  return digestWith(root, blobShaMap(root)).digest;
}

function withFixture(t, files = BASE_FILES, body) {
  const root = gitFixture(files);
  try { body(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// The fix, positive direction: a file the RUN creates is not an input.
test('an untracked artifact under the component prefix does not move a test digest', (t) => {
  withFixture(t, BASE_FILES, (root) => {
    const before = digestAt(root);
    fs.writeFileSync(path.join(root, CTM_DIR, '.run-artifact.json'), '{"produced":"by a previous run"}\n');
    assert.equal(digestAt(root), before, 'an untracked artifact must not re-key the component');
  });
});

// Soundness, still true: a genuinely candidate-changed asset (committed, so it IS the ref under
// test) re-keys. The immutable-ref asset row is not a licence to ignore asset edits. Two fixtures,
// because a process reads one tip per rootDir (HEAD never moves under a run): same content -> same
// digest, an edited committed asset -> a different one.
test('a committed non-JS asset change still moves every digest in that component', (t) => {
  withFixture(t, BASE_FILES, (base) => {
    withFixture(t, { ...BASE_FILES, [ASSET]: '{"version":2}\n' }, (edited) => {
      assert.equal(digestAt(base), digestAt(base), 'an unchanged tree is stable');
      assert.notEqual(digestAt(edited), digestAt(base), 'a committed asset edit must re-key the component');
    });
  });
});

// Soundness, still true: the per-file/closure rows keep the working-tree overlay.
test('a change to a file in the test closure still moves its digest', (t) => {
  withFixture(t, BASE_FILES, (root) => {
    const before = digestAt(root);
    fs.writeFileSync(path.join(root, CTM_DIR, 'lib/helper.js'), 'module.exports = { greet: () => "bye" };\n');
    assert.notEqual(digestAt(root), before, 'an edited closure member must re-key the test');
  });
});

test('a change outside the closure and outside the component does not move its digest', (t) => {
  withFixture(t, BASE_FILES, (root) => {
    const before = digestAt(root);
    const unrelated = path.join(root, AGENT_DIR, 'unrelated.js');
    fs.mkdirSync(path.dirname(unrelated), { recursive: true });
    fs.writeFileSync(unrelated, 'module.exports = 1;\n');
    assert.equal(digestAt(root), before, 'an unrelated file must not re-key the test');
  });
});

// The immutable-ref tag: a map that already came from a ref is used VERBATIM for the asset row, so a
// base-ref digest keeps the base tree's assets. Without the tag, digestForTest would re-read HEAD and
// a base digest would silently carry the tip's assets -- breaking red attribution.
test('a digest built from an immutable ref keeps that ref assets, not HEAD s', (t) => {
  withFixture(t, BASE_FILES, (root) => {
    const baseSha = git(root, ['rev-parse', 'HEAD']).trim();
    const baseDigest = digestWith(root, blobShaMapAt(root, baseSha)).digest;
    fs.writeFileSync(path.join(root, ASSET), '{"version":2}\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-qm', 'edit component asset']);
    assert.equal(digestWith(root, blobShaMapAt(root, baseSha)).digest, baseDigest, 'a base-ref map must keep the base tree assets');
    assert.notEqual(digestAt(root), baseDigest, 'the tip asset edit must move the tip digest');
  });
});

// FAIL, FLAKY and an ineligible resource class are still never cached.
test('FAIL, FLAKY and ineligible-resource are still never served as a cache hit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-cache-miss-policy-store-'));
  try {
    assert.throws(
      () => resultCache.record('a'.repeat(64), { verdict: 'FLAKY' }, { dir }),
      /PASS or FAIL/,
      'a FLAKY verdict is not recordable');
    assert.throws(
      () => resultCache.record('a'.repeat(64), { verdict: 'CACHED' }, { dir }),
      /PASS or FAIL/,
      'a CACHED verdict is not recordable');
    assert.deepEqual(
      resultCache.eligibilityDecision(`${CTM_DIR}/tests/x.test.js`, { tier: 'unit', resourceClass: ['platform-service:foo'] }),
      { eligible: false, reason: 'ineligible-resource' });
    assert.deepEqual(
      resultCache.eligibilityDecision(`${CTM_DIR}/tests/x.test.js`, { tier: 'e2e', resourceClass: ['pure'] }),
      { eligible: false, reason: 'ineligible-tier' });
    assert.deepEqual(
      resultCache.lookupDecision('b'.repeat(64), { dir }),
      { value: null, reason: 'no-entry' },
      'an unrecorded digest is never a hit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
