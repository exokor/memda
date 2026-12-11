'use strict';

// The CHILD-ENTRY half of the impact graph. A module that obtains
// fork/spawn/Worker from child_process or worker_threads names the script it starts; that
// script is a dependency of every test that reaches the module, so it is a `childEdges`
// row (digest-only -- selectTests is deliberately unchanged) and its own requires and its
// own children ride along transitively. Split out of tests-integration/test-impact-graph.test.js
// (file-size freeze); the assembly graph is built by tools/test-impact-graph-children.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const {
  buildGraph,
} = require('../tools/test-impact-graph');

let tempRoot;
test.before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'impact-graph-children-test-'));
});
test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function mkFixture(files) {
  const root = fs.mkdtempSync(path.join(tempRoot, 'impact-graph-fixture-'));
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
  const env = sanitizedGitEnv();
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
  }
  return root;
}

// Child entries. A module that obtains fork/spawn/Worker from
// child_process or worker_threads names the script it starts; that script is a dependency
// of every test that reaches the module, so it is a `childEdges` row (digest-only --
// selectTests is deliberately unchanged) and its own requires and its own children ride
// along transitively.
test('child entries: fork/new Worker/spawn(process.execPath, [X]) become childEdges, transitively through the child\'s own requires', () => {
  const root = mkFixture({
    'server.js': "require('./db.js');\n",
    'db.js': 'module.exports = 1;\n',
    'workers/w.js': "require('./w-helper.js');\n",
    'workers/w-helper.js': 'module.exports = 2;\n',
    'lib/forked.js': 'module.exports = 3;\n',
    'tests/helpers/server-fixture.js': "const { spawn } = require('node:child_process');\nconst path = require('node:path');\nconst ROOT = path.join(__dirname, '..', '..');\nconst SERVER_JS_PATH = path.join(ROOT, 'server.js');\nmodule.exports = () => spawn(process.execPath, [SERVER_JS_PATH, '--x']);\n",
    'tests/helpers/worker-fixture.js': "const { Worker } = require('node:worker_threads');\nconst path = require('node:path');\nmodule.exports = () => new Worker(path.join(__dirname, '..', '..', 'workers', 'w.js'));\n",
    'tests/helpers/forker.js': "const { fork } = require('node:child_process');\nconst path = require('node:path');\nmodule.exports = () => fork(path.join(__dirname, '..', '..', 'lib', 'forked.js'));\n",
    'tests/spawns-server.test.js': "require('./helpers/server-fixture.js');\n",
    'tests/spawns-worker.test.js': "require('./helpers/worker-fixture.js');\n",
    'tests/forks.test.js': "require('./helpers/forker.js');\n",
  });
  const graph = buildGraph(root, { roots: ['.', 'lib', 'tests', 'workers'] });
  assert.deepEqual([...graph.childEdges.get('tests/helpers/server-fixture.js')], ['server.js']);
  assert.deepEqual([...graph.childEdges.get('tests/helpers/worker-fixture.js')], ['workers/w.js']);
  assert.deepEqual([...graph.childEdges.get('tests/helpers/forker.js')], ['lib/forked.js']);
  assert.deepEqual([...graph.childReverse.get('server.js')], ['tests/helpers/server-fixture.js']);
  // the child's own requires are ordinary edges, so the closure reaches db.js / w-helper.js
  const { closureFor } = require('../tools/test-input-digest');
  assert.ok(closureFor(graph, 'tests/spawns-server.test.js').has('db.js'), 'the child\'s require is in the closure');
  assert.ok(closureFor(graph, 'tests/spawns-worker.test.js').has('workers/w-helper.js'), 'the child\'s require is in the closure');
});

test('(real shape) the digest of a test spawning a server entry changes when a module only that entry requires changes', (t) => {
  const { digestForTest, closureFor, blobShaMap } = require('../tools/test-input-digest');
  const files = {
    'tests/helpers/server-fixture.js': "const { spawn } = require('node:child_process');\nconst path = require('node:path');\nconst ROOT = path.join(__dirname, '..', '..');\nconst SERVER_JS_PATH = path.join(ROOT, 'server.js');\nmodule.exports = () => spawn(process.execPath, [SERVER_JS_PATH]);\n",
    'server.js': "require('./db.js');\n",
    'db.js': 'module.exports = 1;\n',
    'tests/sync-push.test.js': "require('./helpers/server-fixture.js');\n",
    'tools/test-runner-adapter.js': 'module.exports = {};\n',
    'tools/test-process-launcher.js': 'module.exports = {};\n',
    'tools/lib-test-env.js': 'module.exports = {};\n',
  };
  const root = gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = (blobShaOf) => ({
    rootDir: root, graph: buildGraph(root, { roots: ['.', 'tests'] }), blobShaOf,
    tier: 'integration', fileTimeoutMs: 300_000, resourceClass: ['filesystem'], component: 'ctm',
    assetDigestFor: () => 'fixed-asset',
  });
  const before = digestForTest('tests/sync-push.test.js', options(blobShaMap(root)));
  assert.ok(closureFor(options(blobShaMap(root)).graph, 'tests/sync-push.test.js').has('db.js'), 'db.js is reached only through the spawned entry');
  assert.deepEqual(before.manifest.filter(([kind, file]) => kind === 'closure' && (file === 'server.js' || file === 'db.js')).map(([, file]) => file), ['db.js', 'server.js']);

  fs.writeFileSync(path.join(root, 'db.js'), 'module.exports = 2;\n');
  const after = digestForTest('tests/sync-push.test.js', options(blobShaMap(root)));
  assert.notEqual(after.digest, before.digest, 'a db.js edit must move the digest of the test that boots server.js');
  const dbRow = (r) => r.manifest.find(([kind, file]) => kind === 'closure' && file === 'db.js');
  assert.notEqual(dbRow(after)[2], dbRow(before)[2], 'the closure row carries db.js\'s own bytes');
});
