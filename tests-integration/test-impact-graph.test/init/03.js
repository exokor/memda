'use strict';
const S = require('../state');
const pmkFixture = require('../parts/01-mk-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');



test('historical declaration retains reached undeclared base dynamic fallback', (t) => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [`${S.BIN_DIR}/dynamic.js`]: "module.exports = require(process.argv[2]);\n", [`${S.BIN_DIR}/gone.js`]: 'module.exports = 1;\n',
    'tests/owner.test.js': `require('../${S.BIN_DIR}/dynamic');\n`,
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(path.join(root, `${S.BIN_DIR}/gone.js`));
  fs.writeFileSync(path.join(root, `${S.BIN_DIR}/dynamic.js`), 'module.exports = 2;\n');
  pmkFixture.gitCommitAll(root, 'change dynamic caller and delete');
  const plan = buildPlan({ root, base: 'HEAD~1', mode: 'snapshot' });
  assert.ok(plan.uncertainty.some((entry) => entry.file === `${S.BIN_DIR}/dynamic.js` && /dynamic-dependencies/.test(entry.reason)));
});

test('historical declaration fails closed for malformed, stale, and missing-target base manifests', (t) => {
  const { baseGraph, buildPlan } = require('../../../tools/test-plan');
  const cases = [
    ['malformed', '{'],
    ['stale', JSON.stringify({ version: 1, sites: [{ file: `${S.BIN_DIR}/bridge.js`, kind: 'argument' }] })],
    ['missing-target', JSON.stringify({ version: 1, sites: [{ file: `${S.BIN_DIR}/bridge.js`, kind: 'resolves', resolves: [`${S.BIN_DIR}/missing.js`] }] })],
  ];
  for (const [kind, baseManifest] of cases) {
    const root = pmkFixture.gitFixture({
      'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
      [`${S.BIN_DIR}/bridge.js`]: kind === 'stale' ? 'module.exports = 1;\n' : "module.exports = require(process.env.DEP);\n",
      [`${S.BIN_DIR}/gone.js`]: 'module.exports = 1;\n', 'tests/owner.test.js': `require('../${S.BIN_DIR}/bridge');\n`,
      'tests/dynamic-requires.json': baseManifest,
    });
    const cachePath = path.join(S.tempRoot, `base-graph-historical-invalid-${kind}-${process.pid}-${Date.now()}.json`);
    t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
    assert.throws(() => baseGraph(root, 'HEAD', [S.BIN_DIR, 'tests'], { cachePath }));
    assert.equal(fs.existsSync(cachePath), false, kind);
    fs.rmSync(path.join(root, `${S.BIN_DIR}/gone.js`));
    fs.writeFileSync(path.join(root, 'tests/dynamic-requires.json'), JSON.stringify({ version: 1, sites: [] }));
    pmkFixture.gitCommitAll(root, `valid target ${kind}`);
    const plan = buildPlan({ root, base: 'HEAD~1', mode: 'snapshot' });
    assert.equal(plan.fallback, true, kind);
    assert.ok(plan.uncertainty.some((entry) => /base-graph-unavailable/.test(entry.reason)), `${kind}: ${JSON.stringify(plan.uncertainty)}`);
  }
});

test('historical declaration validates an explicit cache path against roots and raw-count shape', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'left/a.js': 'module.exports = 1;\n', 'right/b.js': 'module.exports = 2;\n' });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-roots-${process.pid}-${Date.now()}.json`);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  assert.ok(baseGraph(root, 'HEAD', ['left'], { cachePath }).graph.edges.has('left/a.js'));
  const right = baseGraph(root, 'HEAD', ['right'], { cachePath });
  assert.equal(right.cacheHit, false, 'an explicit cache path cannot reuse a different roots graph');
  assert.ok(right.graph.edges.has('right/b.js'));
  const tree = S.execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
  fs.writeFileSync(cachePath, JSON.stringify({ version: 2, tree, roots: ['right'], algorithmVersion: require('../../../tools/test-impact-graph').GRAPH_ALGORITHM_VERSION,
    graph: { edges: {}, dynamicCounts: {}, scanErrors: {}, readEdges: {} }, rawDynamicCounts: { 'right/b.js': 0 } }));
  assert.equal(baseGraph(root, 'HEAD', ['right'], { cachePath }).cacheHit, false, 'non-positive raw counts are not an empty map');
});

test('historical declaration rejects cache dynamic counts without adequate raw evidence', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'bin/a.js': 'module.exports = 1;\n' });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-raw-subset-${process.pid}-${Date.now()}.json`);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  const tree = S.execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
  for (const rawDynamicCounts of [{}, { 'bin/a.js': 1 }]) {
    fs.writeFileSync(cachePath, JSON.stringify({ version: 2, tree, roots: ['bin'], algorithmVersion: require('../../../tools/test-impact-graph').GRAPH_ALGORITHM_VERSION,
      graph: { edges: { 'bin/a.js': [] }, dynamicCounts: { 'bin/a.js': 2 }, scanErrors: {}, readEdges: {} }, rawDynamicCounts }));
    assert.equal(baseGraph(root, 'HEAD', ['bin'], { cachePath }).cacheHit, false, 'filtered dynamic counts are a subset of raw evidence');
  }
});

test('historical declaration rejects schema-valid cache envelopes that omit or invent immutable sources', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'bin/a.js': "module.exports = require('./dep');\n", 'bin/dep.js': 'module.exports = 1;\n',
    'bin/.hidden.js': 'module.exports = 1;\n', 'bin/node_modules/ignored.js': 'module.exports = 1;\n',
    'nested/root/a.js': 'module.exports = 1;\n',
  });
  const cachePath = path.join(S.tempRoot, `base-graph-historical-coverage-${process.pid}-${Date.now()}.json`);
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cachePath, { force: true }); });
  const tree = S.execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
  const envelope = (roots, edges = {}) => ({ version: 2, tree, roots, algorithmVersion: require('../../../tools/test-impact-graph').GRAPH_ALGORITHM_VERSION,
    graph: { edges, dynamicCounts: {}, scanErrors: {}, readEdges: {} }, rawDynamicCounts: {} });
  fs.writeFileSync(cachePath, JSON.stringify(envelope(['bin'])));
  const rebuilt = baseGraph(root, 'HEAD', ['bin'], { cachePath });
  assert.equal(rebuilt.cacheHit, false);
  assert.ok(rebuilt.graph.edges.get('bin/a.js')?.has('bin/dep.js'));
  fs.writeFileSync(cachePath, JSON.stringify(envelope(['bin'], { 'bin/a.js': ['outside.js'], 'bin/dep.js': [] })));
  assert.equal(baseGraph(root, 'HEAD', ['bin'], { cachePath }).cacheHit, false, 'a dependency outside immutable leaves is rejected');
  fs.writeFileSync(cachePath, JSON.stringify(envelope(['nested/root'])));
  const nested = baseGraph(root, 'HEAD', ['nested/root'], { cachePath });
  assert.equal(nested.cacheHit, false);
  assert.ok(nested.graph.edges.has('nested/root/a.js'), 'nested configured roots use paths relative to that root for skip checks');
  fs.writeFileSync(cachePath, JSON.stringify(envelope(['.'])));
  const wholeTree = baseGraph(root, 'HEAD', ['.'], { cachePath });
  assert.equal(wholeTree.cacheHit, false);
  assert.ok(wholeTree.graph.edges.has('bin/a.js'));
  fs.writeFileSync(cachePath, JSON.stringify(envelope(['./bin'])));
  assert.equal(baseGraph(root, 'HEAD', ['./bin'], { cachePath }).cacheHit, false, 'dot-prefixed roots normalize like the physical walker');
  fs.writeFileSync(cachePath, JSON.stringify(envelope(['empty'])));
  assert.equal(baseGraph(root, 'HEAD', ['empty'], { cachePath }).cacheHit, true, 'a genuinely empty configured root may warm-hit an empty graph');
});


test('historical source view joins parsed authority and immutable bytes despite dirty live inputs', (t) => {
  const { withHistoricalSourceView, baseGraph } = require('../../../tools/test-plan');
  const files = {
    'lib/a.js': "throw new Error('historical code must never run'); require('./helper');\n",
    'lib/helper.js': "require(process.env.DEP); const fs = require('node:fs'); fs.readFileSync(__dirname + '/../assets/header.html', 'utf8');\n",
    'lib/dep.js': 'module.exports = 1;\n',
    'lib/broken.js': 'const = ;\n',
    'tests/a.test.js': "require('../lib/a');\n",
    'assets/header.html': '<main>historical</main>\n',
    'tests/test-contracts.json': '{"version":1,"contracts":[]}\n',
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [{ file: 'lib/helper.js', kind: 'resolves', resolves: ['lib/dep.js'] }] }),
  };
  const root = pmkFixture.gitFixture(files);
  const cachePath = path.join(root, '.graph-only.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  baseGraph(root, 'HEAD', ['lib', 'tests'], { cachePath });
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  cached.graph.edges['lib/a.js'] = [];
  fs.writeFileSync(cachePath, JSON.stringify(cached));
  for (const file of Object.keys(files)) fs.writeFileSync(path.join(root, file), 'dirty live bytes');
  let reader;
  const result = withHistoricalSourceView(root, 'HEAD', ['lib', 'tests'], view => {
    assert.equal(Object.hasOwn(view, 'treeRoot'), false);
    assert.equal(Object.hasOwn(view.sourceAuthority, 'root'), false);
    assert.equal(view.sourceAuthority.tree, view.tree);
    assert.deepEqual([...view.sourceAuthority.records.keys()].sort(), Object.keys(files).filter(file => file.endsWith('.js')).sort());
    for (const [file, record] of view.sourceAuthority.records) assert.equal(record.blobSha, view.blobShaOf.get(file), file);
    assert.ok(view.graph.scanErrors.has('lib/broken.js'), 'parse uncertainty survives authority validation');
    assert.ok(view.sourceAuthority.records.get('lib/broken.js').scanError);
    assert.ok(view.graph.edges.get('lib/a.js').has('lib/helper.js'), 'graph-only cache cannot erase fresh source edges');
    assert.ok(view.graph.edges.get('lib/helper.js').has('lib/dep.js'));
    assert.equal(view.graph.dynamicCounts.has('lib/helper.js'), false);
    assert.equal(view.graph.rawDynamicCounts.get('lib/helper.js'), 1);
    for (const [file, bytes] of Object.entries(files)) assert.equal(view.readText(file), bytes);
    view.blobShaOf.set('lib/a.js', '0'.repeat(40));
    view.blobShaOf.set('missing.js', '0'.repeat(40));
    assert.equal(view.readText('lib/a.js'), files['lib/a.js'], 'public inventory mutation cannot override private byte authority');
    assert.throws(() => view.readText('missing.js'), /historical.*path/i);
    reader = view.readText;
    return 'callback result';
  }, { cachePath, copyChunkBytes: 7 });
  assert.equal(result, 'callback result');
  assert.throws(() => reader('lib/a.js'), { code: 'HISTORICAL_SOURCE_VIEW_CLOSED' });
});

test('historical source view closes and tears down on throws and thenables', (t) => {
  const { withHistoricalSourceView } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'lib/a.js': 'module.exports = 1;\n' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let reader; let scratch;
  const fsImpl = { ...fs, openSync(file, flags, ...args) {
    if (flags === 'w' && file.endsWith('/lib/a.js')) scratch = path.dirname(path.dirname(path.dirname(file)));
    return fs.openSync(file, flags, ...args);
  } };
  const sentinel = new Error('callback sentinel');
  assert.throws(() => withHistoricalSourceView(root, 'HEAD', ['lib'], view => {
    reader = view.readText;
    throw sentinel;
  }, { fsImpl }), error => error === sentinel);
  assert.throws(() => reader('lib/a.js'), { code: 'HISTORICAL_SOURCE_VIEW_CLOSED' });
  assert.equal(fs.existsSync(scratch), false);
  fs.mkdirSync(path.join(scratch, 'tree/lib'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'tree/lib/a.js'), 'recreated path');
  try { assert.throws(() => reader('lib/a.js'), { code: 'HISTORICAL_SOURCE_VIEW_CLOSED' }); }
  finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  for (const value of [Promise.resolve('async'), { then() {} }]) {
    assert.throws(() => withHistoricalSourceView(root, 'HEAD', ['lib'], view => { reader = view.readText; return value; }), /synchronous/);
    assert.throws(() => reader('lib/a.js'), { code: 'HISTORICAL_SOURCE_VIEW_CLOSED' });
  }
  assert.throws(() => withHistoricalSourceView(root, 'HEAD', ['lib'], null), /callable/);
});

test('historical source reader rejects unsafe, absent, and changed materialized members', (t) => {
  const { withHistoricalSourceView } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'lib/a.js': 'module.exports = 1;\n', 'assets/input.txt': 'original' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let destination;
  const fsImpl = { ...fs, openSync(file, flags, ...args) {
    if (flags === 'w' && file.endsWith('/assets/input.txt')) destination = file;
    return fs.openSync(file, flags, ...args);
  } };
  withHistoricalSourceView(root, 'HEAD', ['lib'], view => {
    for (const file of ['missing.js', '../lib/a.js', '/lib/a.js', 'lib/./a.js', 'lib\\a.js', 'lib/a.js\0']) assert.throws(() => view.readText(file), /historical.*path/i);
    fs.writeFileSync(destination, 'tampered');
    assert.throws(() => view.readText('assets/input.txt'), /blob hash/);
    fs.rmSync(destination);
    fs.symlinkSync(path.join(root, 'assets/input.txt'), destination);
    assert.throws(() => view.readText('assets/input.txt'), /regular file/);
    fs.rmSync(destination);
    fs.rmdirSync(path.dirname(destination));
    fs.symlinkSync(path.join(root, 'assets'), path.dirname(destination));
    assert.throws(() => view.readText('assets/input.txt'), /historical.*directory/);
    const treeRoot = path.dirname(path.dirname(destination));
    fs.rmSync(treeRoot, { recursive: true, force: true });
    fs.symlinkSync(root, treeRoot);
    assert.throws(() => view.readText('assets/input.txt'), /historical.*directory/);
  }, { fsImpl });
});

test('historical extraction binds every batch header and asset body to its requested object', (t) => {
  const { withHistoricalSourceView, baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'assets/input.txt': 'original', 'lib/a.js': 'module.exports = 1;\n' });
  const cachePath = path.join(root, '.base-cache.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const fault of ['object', 'body']) {
    const spawnSyncImpl = (command, args, options) => {
      const output = S.spawnSync(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
      assert.equal(output.status, 0);
      const bytes = Buffer.from(output.stdout);
      if (fault === 'object') bytes[0] = bytes[0] === 97 ? 98 : 97;
      else bytes[bytes.indexOf(10) + 1] ^= 1;
      fs.writeSync(options.stdio[1], bytes);
      return { status: 0, stderr: Buffer.alloc(0) };
    };
    const expected = fault === 'object' ? /requested object/ : /blob hash/;
    assert.throws(() => withHistoricalSourceView(root, 'HEAD', ['lib'], () => assert.fail('untrusted callback'), { spawnSyncImpl }), expected);
    assert.throws(() => baseGraph(root, 'HEAD', ['lib'], { spawnSyncImpl, cachePath }), expected);
    assert.equal(fs.existsSync(cachePath), false);
  }
});

test('historical source view validates historical declarations instead of dirty live repairs', (t) => {
  const { withHistoricalSourceView } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'lib/a.js': 'require(process.env.DEP);\n', 'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [{ file: 'missing.js', kind: 'argument' }] }) });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'tests/dynamic-requires.json'), JSON.stringify({ version: 1, sites: [] }));
  assert.throws(() => withHistoricalSourceView(root, 'HEAD', ['lib'], () => assert.fail('invalid declaration callback')), /immutable tree/);
});

test('historical source authority refuses changed parsed bytes', (t) => {
  const { withHistoricalSourceView } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'lib/a.js': 'module.exports = 1;\n' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destinations = new Map();
  const fsImpl = { ...fs,
    openSync(file, flags, ...args) {
      const fd = fs.openSync(file, flags, ...args);
      if (flags === 'w' && file.endsWith('/lib/a.js')) destinations.set(fd, file);
      return fd;
    },
    closeSync(fd) {
      fs.closeSync(fd);
      if (destinations.has(fd)) fs.writeFileSync(destinations.get(fd), 'module.exports = 2;\n');
    },
  };
  assert.throws(() => withHistoricalSourceView(root, 'HEAD', ['lib'], () => assert.fail('changed authority callback'), { fsImpl }), /authority.*blob hash/);
});

test('historical source view rejects graph targets absent from immutable inventory', (t) => {
  const { withHistoricalSourceView } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'reader/a.js': "const fs = require('node:fs'); const path = require('node:path'); fs.readFileSync(path.join(__dirname, '../assets/ghost.txt'), 'utf8');\n",
    'importer/a.js': "require('../assets/ghost.txt');\n",
    'assets/header.txt': 'historical asset',
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const scanRoot of ['reader', 'importer']) {
    const destinations = new Map();
    const fsImpl = { ...fs,
      openSync(file, flags, ...args) {
        const fd = fs.openSync(file, flags, ...args);
        if (flags === 'w' && file.endsWith(`/${scanRoot}/a.js`)) destinations.set(fd, file);
        return fd;
      },
      closeSync(fd) {
        fs.closeSync(fd);
        const file = destinations.get(fd);
        if (file) fs.writeFileSync(path.join(path.dirname(path.dirname(file)), 'assets/ghost.txt'), 'not a historical member');
      },
    };
    assert.throws(() => withHistoricalSourceView(root, 'HEAD', [scanRoot], () => assert.fail('foreign target callback'), { fsImpl }), /invalid inventory shape/);
  }
});

test('historical source view rejects unsafe scan roots before extraction or scanning', (t) => {
  const { withHistoricalSourceView } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'lib/a.js': 'module.exports = 1;\n' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { spawnSyncImpl() { assert.fail('unsafe roots must not extract historical bytes'); }, fsImpl: { ...fs, readFileSync() { assert.fail('unsafe roots must not read or scan files'); } } };
  for (const roots of [['../'], ['lib/../outside'], ['/outside'], ['lib\\outside'], ['lib\0outside'], ['lib\noutside'], ['lib\routside'], [''], [42], null, '../']) {
    assert.throws(() => withHistoricalSourceView(root, 'HEAD', roots, () => assert.fail('unsafe root callback'), options), /invalid historical root/);
  }
});

test('historical transport supports SHA256 Git blobs while source authority refuses an incompatible parser hash', (t) => {
  const { baseGraph, withHistoricalSourceView } = require('../../../tools/test-plan');
  const root = pmkFixture.mkFixture({ 'lib/a.js': 'module.exports = 1;\n', 'assets/input.txt': 'historical asset' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const args of [['init', '-q', '--object-format=sha256'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const result = S.spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const info = baseGraph(root, 'HEAD', ['lib'], { cachePath: path.join(root, '.base-cache.json'), copyChunkBytes: 3 });
  assert.equal(info.tree.length, 64);
  assert.ok(info.graph.edges.has('lib/a.js'), 'existing planner supports the Git transport format');
  assert.throws(() => withHistoricalSourceView(root, 'HEAD', ['lib'], () => assert.fail('incompatible source authority callback')), /authority.*blob hash/);
});

test('historical digest uses immutable selected/helper headers and contracts through dirty and deleted live bytes', (t) => {
  const { digestForTest } = require('../../../tools/test-input-digest');
  const files = pmkFixture.historicalDigestFiles(); const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = pmkFixture.digestInHistoricalView(root, 'HEAD', (result, view, options) => {
    assert.equal(digestForTest('tests/a.test.js', { ...options, readText: undefined }).digest, result.digest, 'identical bytes and metadata join live and historical digests');
    assert.ok(result.manifest.some(([kind, file]) => kind === 'closure' && file === 'lib/data.json'));
    assert.deepEqual(result.manifest.filter(([kind]) => kind === 'source-read').map(([, file]) => file), ['assets/header/a.txt', 'assets/header/b.txt', 'assets/helper/nested/input.txt', 'assets/read.txt']);
    assert.deepEqual(result.manifest.filter(([kind]) => kind === 'contract-input').map(([, file]) => file), ['assets/contract/input.txt']);
    assert.deepEqual(result.manifest.filter(([kind]) => kind === 'declaration'), [['declaration', 'tests/dynamic-requires.json', view.blobShaOf.get('tests/dynamic-requires.json')], ['declaration', 'tests/test-contracts.json', view.blobShaOf.get('tests/test-contracts.json')]]);
    return result.digest;
  });
  for (const [file, text] of [
    ['tests/a.test.js', '// @test-inputs: ../assets/other.txt\n'],
    ['tests/helpers/read.js', '// @test-inputs: ../../assets/other.txt\n'],
    ['tests/test-contracts.json', JSON.stringify({ version: 1, contracts: [{ tests: ['tests/*.test.js'], inputs: ['assets/other.txt'] }] })],
    ['tests/test-contracts.json', '{malformed live JSON'],
  ]) {
    fs.writeFileSync(path.join(root, file), text);
    pmkFixture.digestInHistoricalView(root, 'HEAD', (result, _view, options) => {
      assert.equal(result.digest, original, `live ${file} cannot change historical identity`);
      assert.notEqual(digestForTest('tests/a.test.js', { ...options, readText: undefined }).digest, original, 'the no-reader call demonstrates mixed-world live bytes');
    });
    fs.writeFileSync(path.join(root, file), files[file]);
  }
  for (const file of ['tests/a.test.js', 'tests/helpers/read.js', 'tests/test-contracts.json', 'tests/dynamic-requires.json']) fs.rmSync(path.join(root, file));
  assert.equal(pmkFixture.digestInHistoricalView(root, 'HEAD').digest, original, 'deleted live source/control files do not erase historical declarations');
});

test('historical digest expands headers and contract globs against deletion and rename inventories', (t) => {
  const root = pmkFixture.gitFixture(pmkFixture.historicalDigestFiles());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = pmkFixture.digestInHistoricalView(root, 'HEAD');
  fs.rmSync(path.join(root, 'assets/header/a.txt'));
  fs.renameSync(path.join(root, 'assets/header/b.txt'), path.join(root, 'assets/header/renamed.txt'));
  fs.renameSync(path.join(root, 'assets/contract/input.txt'), path.join(root, 'assets/contract/renamed.txt'));
  fs.writeFileSync(path.join(root, 'lib/data.json'), '{"value":2}\n');
  pmkFixture.gitCommitAll(root, 'rename assets and change native JSON');
  const old = pmkFixture.digestInHistoricalView(root, 'HEAD^'); const after = pmkFixture.digestInHistoricalView(root, 'HEAD');
  assert.equal(old.digest, before.digest);
  assert.deepEqual(old.manifest.filter(([kind, file]) => kind === 'source-read' && file.startsWith('assets/header/')).map(([, file]) => file), ['assets/header/a.txt', 'assets/header/b.txt']);
  assert.deepEqual(after.manifest.filter(([kind, file]) => kind === 'source-read' && file.startsWith('assets/header/')).map(([, file]) => file), ['assets/header/renamed.txt']);
  assert.deepEqual(after.manifest.filter(([kind]) => kind === 'contract-input').map(([, file]) => file), ['assets/contract/renamed.txt']);
  assert.notEqual(after.manifest.find(([kind, file]) => kind === 'closure' && file === 'lib/data.json')[2], old.manifest.find(([kind, file]) => kind === 'closure' && file === 'lib/data.json')[2]);
  assert.notEqual(after.digest, old.digest);
});

test('historical declaration source identities change digest without expansion changes or whole-tree hashing', (t) => {
  const root = pmkFixture.gitFixture(pmkFixture.historicalDigestFiles());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = pmkFixture.digestInHistoricalView(root, 'HEAD');
  fs.writeFileSync(path.join(root, 'lib/unrelated.js'), 'module.exports = 2;\n');
  pmkFixture.gitCommitAll(root, 'unrelated JS');
  assert.equal(pmkFixture.digestInHistoricalView(root, 'HEAD').digest, original.digest, 'unrelated historical JS is not a whole-tree digest input');
  for (const file of ['tests/test-contracts.json', 'tests/dynamic-requires.json']) {
    const before = pmkFixture.digestInHistoricalView(root, 'HEAD');
    fs.appendFileSync(path.join(root, file), '\n');
    pmkFixture.gitCommitAll(root, 'control manifest bytes');
    const after = pmkFixture.digestInHistoricalView(root, 'HEAD');
    assert.notEqual(after.digest, before.digest, `${file} is a control source even when expanded inputs stay equal`);
    assert.deepEqual(after.manifest.filter(([kind]) => ['contract-input', 'source-read', 'closure'].includes(kind)), before.manifest.filter(([kind]) => ['contract-input', 'source-read', 'closure'].includes(kind)));
    assert.equal(after.manifest.filter(([kind, key]) => kind === 'declaration' && key === file).length, 1);
  }
});

test('historical digest refuses malformed present contracts and exact zero-match declarations', (t) => {
  for (const text of ['{bad JSON', '{"version":2,"contracts":[]}', JSON.stringify({ version: 1, contracts: [{ tests: ['tests/a.test.js'], inputs: [null] }] })]) {
    const root = pmkFixture.gitFixture({ ...pmkFixture.historicalDigestFiles(), 'tests/test-contracts.json': text });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'tests/test-contracts.json'), '{"version":1,"contracts":[]}');
    assert.throws(() => pmkFixture.digestInHistoricalView(root, 'HEAD'), error => error.code === 'DECLARED_CONTRACT_INVALID' && error.file === 'tests/test-contracts.json' && error.cause instanceof Error);
  }
  for (const [file, text, glob] of [
    ['tests/a.test.js', '// @test-inputs: ../assets/missing/*.txt\n', 'assets/missing/*.txt'],
    ['tests/test-contracts.json', JSON.stringify({ version: 1, contracts: [{ tests: ['tests/a.test.js'], inputs: ['assets/missing/*.txt'] }] }), 'assets/missing/*.txt'],
  ]) {
    const root = pmkFixture.gitFixture({ ...pmkFixture.historicalDigestFiles(), [file]: text });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(() => pmkFixture.digestInHistoricalView(root, 'HEAD'), error => error.code === 'DECLARED_INPUT_NOT_FOUND' && error.glob === glob);
  }
});

test('historical digest propagates missing selected/closure readers and closed view scope', (t) => {
  const { digestForTest } = require('../../../tools/test-input-digest');
  const root = pmkFixture.gitFixture(pmkFixture.historicalDigestFiles());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let closedOptions;
  pmkFixture.digestInHistoricalView(root, 'HEAD', (_result, view, options) => {
    for (const member of ['tests/a.test.js', 'tests/helpers/read.js', 'lib/data.json']) {
      const sentinel = Object.assign(new Error(`missing historical bytes ${member}`), { code: 'ENOENT' });
      assert.throws(() => digestForTest('tests/a.test.js', { ...options, readText(relative) { if (relative === member) throw sentinel; return view.readText(relative); } }), error => error === sentinel);
    }
    closedOptions = options;
  });
  assert.throws(() => digestForTest('tests/a.test.js', closedOptions), { code: 'HISTORICAL_SOURCE_VIEW_CLOSED' });
});

test('historical absent declarations are inventory-owned despite live malformed manifests', (t) => {
  const files = pmkFixture.historicalDigestFiles(); delete files['tests/test-contracts.json']; delete files['tests/dynamic-requires.json'];
  const root = pmkFixture.gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = pmkFixture.digestInHistoricalView(root, 'HEAD');
  fs.writeFileSync(path.join(root, 'tests/test-contracts.json'), '{bad live contracts');
  fs.writeFileSync(path.join(root, 'tests/dynamic-requires.json'), '{bad live dynamic');
  const after = pmkFixture.digestInHistoricalView(root, 'HEAD');
  assert.equal(after.digest, before.digest);
  assert.deepEqual(after.manifest.filter(([kind]) => kind === 'declaration'), []);
});

test('base graph spools a real oversized blob through small copy chunks', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'lib/dep.js': 'module.exports = 1;\n',
    'lib/large.js': '// ' + 'x'.repeat(32 * 1024) + '\nmodule.exports = require("./dep.js");\n',
    'tests/large.test.js': "require('../lib/large.js');\n",
  });
  const cachePath = path.join(S.tempRoot, 'base-graph-spool-' + process.pid + '-' + Date.now() + '.json');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cachePath, { force: true });
  });
  const fsImpl = {
    ...fs,
    writeSync(fd, buffer, offset, length) {
      return fs.writeSync(fd, buffer, offset, Math.min(2, length));
    },
  };
  const result = baseGraph(root, 'HEAD', ['lib', 'tests'], { cachePath, copyChunkBytes: 7, fsImpl });
  assert.ok(result.graph.edges.get('lib/large.js')?.has('lib/dep.js'), 'the require beyond a 7-byte copy boundary is retained');
  assert.ok(result.graph.edges.get('tests/large.test.js')?.has('lib/large.js'));
  assert.equal(result.cacheHit, false);
});

test('base graph rejects malformed batch bodies and trailing bytes before publishing its cache', (t) => {
  const { baseGraph } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'lib/a.js': 'module.exports = 1;\n' });
  const cachePath = path.join(S.tempRoot, 'base-graph-malformed-' + process.pid + '-' + Date.now() + '.json');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cachePath, { force: true });
  });
  const truncated = (_command, _args, options) => {
    fs.writeSync(options.stdio[1], Buffer.from(options.input.toString().trim() + ' blob 9\nshort'));
    return { status: 0, stderr: Buffer.alloc(0) };
  };
  assert.throws(() => baseGraph(root, 'HEAD', ['lib'], { cachePath, spawnSyncImpl: truncated }), /truncated|invalid blob/);
  assert.equal(fs.existsSync(cachePath), false, 'a truncated transport must not publish a reusable cache');
  const trailing = (_command, _args, options) => {
    const body = Buffer.from('module.exports = 1;\n');
    fs.writeSync(options.stdio[1], Buffer.concat([Buffer.from(options.input.toString().trim() + ` blob ${body.length}\n`), body, Buffer.from('\nunexpected')]));
    return { status: 0, stderr: Buffer.alloc(0) };
  };
  assert.throws(() => baseGraph(root, 'HEAD', ['lib'], { cachePath, spawnSyncImpl: trailing }), /trailing unread data/);
  assert.equal(fs.existsSync(cachePath), false, 'trailing transport bytes must not publish a reusable cache');
  const invalidHeader = (_command, _args, options) => {
    fs.writeSync(options.stdio[1], Buffer.from('a'.repeat(41) + ' blob 0\n\n'));
    return { status: 0, stderr: Buffer.alloc(0) };
  };
  assert.throws(() => baseGraph(root, 'HEAD', ['lib'], { cachePath, spawnSyncImpl: invalidHeader }), /invalid blob/);
  const stalledWriter = { ...fs, writeSync: () => 0 };
  assert.throws(() => baseGraph(root, 'HEAD', ['lib'], { cachePath, fsImpl: stalledWriter }), /short write/);
  assert.equal(fs.existsSync(cachePath), false, 'invalid headers and stalled writes must not publish a cache');
});

test('merged base and target graphs retain deleted dependency reverse edges', () => {
  const { mergeGraphs } = require('../../../tools/test-plan');
  const base = S.buildGraph(pmkFixture.mkFixture({
    'lib/deleted.js': 'module.exports = 1;\n',
    'tests/contract.test.js': "require('../lib/deleted.js');\n",
  }), { roots: ['lib', 'tests'] });
  const target = S.buildGraph(pmkFixture.mkFixture({ 'tests/contract.test.js': 'module.exports = 1;\n' }), { roots: ['lib', 'tests'] });
  const { selected } = S.selectTests(mergeGraphs(target, base), ['lib/deleted.js'], { tests: ['tests/contract.test.js'] });
  assert.ok(selected.has('tests/contract.test.js'));
});

test('planner glob contracts match direct children as well as nested children', () => {
  const { matches, projectFor, componentFor } = require('../../../tools/test-plan');
  assert.ok(matches(`${S.CTM_DIR}/tests-integration/a.test.js`, [`${S.CTM_DIR}/tests-integration/**/*.test.js`]));
  assert.ok(matches(`${S.CTM_DIR}/tests-integration/nested/a.test.js`, [`${S.CTM_DIR}/tests-integration/**/*.test.js`]));
  assert.equal(projectFor(`${S.CTM_DIR}/tests/rendering/home.spec.js`), 'browser');
  assert.equal(projectFor(`${S.CTM_DIR}/tests/rendering/helpers/orphan-reaper.test.js`), 'ctm');
  assert.equal(projectFor(`${S.CTM_DIR}/tests/rendering/helpers/another-node-helper.test.js`), 'ctm');
  assert.equal(projectFor(`${S.AGENT_DIR}/tests/rendering/owner.test.js`), 'memda');
  assert.equal(projectFor('tests/rendering/owner.test.js'), 'root');
  assert.equal(componentFor(`${S.CTM_DIR}/tests/rendering/helpers/render-helper.js`), 'browser');
  assert.equal(componentFor(`${S.CTM_DIR}/tests/rendering/helpers/orphan-reaper.test.js`), 'ctm');
  assert.equal(projectFor('packages/shared/tests/host.test.js'), 'shared-storage');
});

test('planner excludes root fixture inputs from runnable inventory but selects their declared owner', () => {
  const { buildPlan, inventory } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [
      { id: 'fixture-hygiene', component: 'root', inputs: ['tests/fixtures/hygiene/**'], tests: ['tests/test-hygiene-lint.test.js'], lane: 'root', command: 'run hygiene' },
    ] }),
    'tests/root.test.js': "require('node:test')('root', () => {});\n",
    'tests/helpers/real-helper.test.js': "require('node:test')('helper', () => {});\n",
    'tests/fixtures/hygiene/invalid-input.test.js': 'module.exports = ;\n',
    'tests/test-hygiene-lint.test.js': "require('node:test')('hygiene', () => {});\n",
  });
  const runnable = inventory(root);
  assert.ok(runnable.includes('tests/helpers/real-helper.test.js'), 'helper tests remain runnable');
  assert.ok(runnable.includes('tests/test-hygiene-lint.test.js'));
  assert.equal(runnable.includes('tests/fixtures/hygiene/invalid-input.test.js'), false, 'fixture inputs are never executed as tests');
  fs.writeFileSync(path.join(root, 'tests/fixtures/hygiene/invalid-input.test.js'), 'module.exports = ; // changed\n');
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.dispositions.some((entry) => entry.file === 'tests/test-hygiene-lint.test.js' && entry.disposition === 'run'), 'fixture edits select the declared hygiene owner');
  assert.equal(plan.dispositions.some((entry) => entry.file === 'tests/fixtures/hygiene/invalid-input.test.js'), false);
});

test('buildPlan uses actual Git worktree/base inputs for narrow and conservative ownership', () => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [
      { id: 'server', component: 'ctm', inputs: [`${S.CTM_DIR}/server.js`], tests: [`${S.CTM_DIR}/tests-integration/server.test.js`], lane: 'ctm-integration', command: 'run server' },
      { id: 'server-browser', component: 'browser', inputs: [`${S.CTM_DIR}/server.js`], tests: [`${S.CTM_DIR}/tests/rendering/shell.spec.js`], lane: 'browser', command: 'run browser' },
      { id: 'shell', component: 'browser', inputs: [`${S.CTM_DIR}/public/index.html`], tests: [`${S.CTM_DIR}/tests/rendering/shell.spec.js`], lane: 'browser', command: 'run browser' },
      { id: 'shared', component: 'shared', inputs: [`${S.SHARED_DIR}/**/*.js`, 'storage/**/*.js'], tests: [`${S.SHARED_DIR}/tests/shared.test.js`, 'storage/tests/storage.test.js'], lane: 'shared', command: 'run shared' },
    ] }),
    [`${S.CTM_DIR}/server.js`]: 'module.exports = 1;\n',
    [`${S.CTM_DIR}/lib/leaf.js`]: 'module.exports = 1;\n',
    // Reach-only fallback -- loader.js must actually depend on
    // leaf.js (a real edge) for leaf.js's change to reach loader.js's
    // undeclared dynamic site; an unrelated dynamic caller in the same
    // component no longer widens selection (see the dedicated reach-only
    // fixture test below).
    [`${S.CTM_DIR}/lib/loader.js`]: "require('./leaf.js');\nmodule.exports = require(process.env.TARGET);\n",
    [`${S.CTM_DIR}/public/index.html`]: '<main>base</main>',
    [`${S.CTM_DIR}/tests/pure.test.js`]: 'module.exports = 1;\n',
    [`${S.CTM_DIR}/tests-integration/server.test.js`]: "require('../server');\n",
    [`${S.CTM_DIR}/tests-integration/json.test.js`]: "require('../lib/deleted.json');\n",
    [`${S.CTM_DIR}/tests-integration/rename.test.js`]: "require('../lib/old.js');\n",
    [`${S.CTM_DIR}/tests/rendering/shell.spec.js`]: '',
    [`${S.SHARED_DIR}/lib.js`]: 'module.exports = 1;\n', [`${S.SHARED_DIR}/tests/shared.test.js`]: "require('../lib');\n",
    'storage/lib.js': 'module.exports = 1;\n', 'storage/tests/storage.test.js': "require('../lib');\n",
    [`${S.CTM_DIR}/lib/deleted.json`]: '{"x":1}\n',
  });
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/tests/pure.test.js`), 'module.exports = 2;\n');
  let plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.deepEqual(plan.dispositions.filter((d) => d.disposition === 'run').map((d) => d.file), [`${S.CTM_DIR}/tests/pure.test.js`]);
  fs.writeFileSync(path.join(root, 'README.md'), 'docs only\n');
  plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.dispositions.some((d) => d.file === `${S.CTM_DIR}/tests/pure.test.js` && d.disposition === 'run'), 'existing direct test edit remains selected');
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/lib/leaf.js`), 'module.exports = 2;\n');
  plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.uncertainty.some((u) => u.file.endsWith('loader.js') && u.fallback === 'component'));
  assert.equal(JSON.stringify(plan).split('dynamic-dependencies:1').length - 1, 1, 'diagnostics are stored once, never copied into every test disposition');
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/server.js`), 'module.exports = 2;\n');
  plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.dispositions.some((d) => d.file.endsWith('server.test.js') && d.disposition === 'run'));
  assert.ok(plan.dispositions.some((d) => d.file.endsWith('shell.spec.js') && d.disposition === 'run'), 'overlapping owners add obligations instead of first-match suppression');
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/public/index.html`), '<main>changed</main>');
  plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.dispositions.some((d) => d.file.endsWith('shell.spec.js') && d.project === 'browser' && d.disposition === 'run'));
  fs.writeFileSync(path.join(root, `${S.SHARED_DIR}/lib.js`), 'module.exports = 2;\n');
  plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.dispositions.some((d) => d.file === `${S.SHARED_DIR}/tests/shared.test.js` && d.disposition === 'run'));
  fs.unlinkSync(path.join(root, `${S.CTM_DIR}/lib/deleted.json`));
  fs.renameSync(path.join(root, `${S.CTM_DIR}/lib/leaf.js`), path.join(root, `${S.CTM_DIR}/lib/old.js`));
  plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.dispositions.some((d) => d.file.endsWith('json.test.js') && d.disposition === 'run'), 'deleted JSON retains its base dependency edge');
  assert.ok(plan.dispositions.some((d) => d.file.endsWith('rename.test.js') && d.disposition === 'run'), 'renamed JS retains its base dependency edge');
});

test('(5) a segment-built require with literal segments resolves; a non-literal one is counted as dynamic', () => {
  const root = pmkFixture.mkFixture({
    'lib/x.js': "module.exports = 1;\n",
    'lib/dynamic-target.js': "module.exports = 2;\n",
    'lib/loader.js':
      "const path = require('path');\n" +
      "const x = require(path.join(__dirname, 'x.js'));\n" +
      "const name = 'dynamic-target';\n" +
      "const y = require(path.join(__dirname, name + '.js'));\n" +
      "module.exports = { x, y };\n",
    'tests/loader.test.js': "require('../lib/loader.js');\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  assert.ok(graph.edges.get('lib/loader.js').has('lib/x.js'), 'literal segment-join must resolve');
  assert.ok(graph.dynamicCounts.has('lib/loader.js'), 'non-literal segment-join must be counted as dynamic');
  assert.ok(graph.dynamicCounts.get('lib/loader.js') >= 1);

  const tests = ['tests/loader.test.js'];
  const { selected, byReason } = S.selectTests(graph, ['lib/x.js'], { tests });
  assert.ok(selected.has('tests/loader.test.js'));
  assert.ok(byReason.get('dynamic').has('lib/loader.js'));
});

test('(6a) zero-selection rule: a JS change with no dependents selects nothing', () => {
  const root = pmkFixture.mkFixture({
    'lib/orphan.js': "module.exports = 1;\n",
    'tests/unrelated.test.js': "require('node:assert');\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib', 'tests'] });
  const { selected, unmapped } = S.selectTests(graph, ['lib/orphan.js'], { tests: ['tests/unrelated.test.js'] });
  assert.equal(selected.size, 0);
  assert.deepEqual(unmapped, []); // it WAS mapped into the graph -- just has no dependents
});

test('(6b) non-JS-only changes produce no unmapped-JS zero-selection failure', () => {
  const root = pmkFixture.mkFixture({
    'public/index.html': '<html></html>',
  });
  const graph = S.buildGraph(root, { roots: ['public'] });
  const { selected, unmapped } = S.selectTests(graph, ['public/index.html'], { tests: [] });
  assert.equal(selected.size, 0);
  assert.deepEqual(unmapped, ['public/index.html']);
});

test('literal require, require.resolve, and import-from all resolve to the same target', () => {
  const root = pmkFixture.mkFixture({
    'lib/target.js': "module.exports = 1;\n",
    'lib/a.js': "require('./target.js');\n",
    'lib/b.js': "require.resolve('./target.js');\n",
    'lib/c.js': "import target from './target.js';\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib'] });
  assert.ok(graph.reverse.get('lib/target.js').has('lib/a.js'));
  assert.ok(graph.reverse.get('lib/target.js').has('lib/b.js'));
  assert.ok(graph.reverse.get('lib/target.js').has('lib/c.js'));
});

test('a require() call written inside a string literal (not a real dependency) does not crash the scanner', () => {
  const root = pmkFixture.mkFixture({
    'lib/x.js': "module.exports = 1;\n",
    'lib/quoted.js': "const msg = \"call require('./x.js') by hand\";\nmodule.exports = msg;\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib'] });
  assert.ok(graph.edges.has('lib/quoted.js'));
});

test('a commented-out require is not followed', () => {
  const root = pmkFixture.mkFixture({
    'lib/x.js': "module.exports = 1;\n",
    'lib/commented.js': "// const x = require('./x.js');\nmodule.exports = 1;\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib'] });
  assert.equal(graph.edges.get('lib/commented.js').size, 0);
});

test('a package specifier outside the scanned roots (node_modules) is skipped, not resolved', () => {
  const root = pmkFixture.mkFixture({
    'lib/x.js': "const fs = require('node:fs');\nconst lodash = require('lodash');\nmodule.exports = 1;\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib'] });
  assert.equal(graph.edges.get('lib/x.js').size, 0);
});

test('discoverTestFiles finds *.test.js under tests/tests-integration/tests-e2e/tests-slow for a project', () => {
  const root = pmkFixture.mkFixture({
    [`${S.CTM_DIR}/tests/a.test.js`]: '',
    [`${S.CTM_DIR}/tests-integration/b.test.js`]: '',
    [`${S.CTM_DIR}/tests-e2e/c.test.js`]: '',
    [`${S.AGENT_DIR}/tests/d.test.js`]: '',
  });
  const ctmTests = S.discoverTestFiles(root, 'ctm').sort();
  assert.deepEqual(ctmTests, [
    `${S.CTM_DIR}/tests-e2e/c.test.js`,
    `${S.CTM_DIR}/tests-integration/b.test.js`,
    `${S.CTM_DIR}/tests/a.test.js`,
  ]);
  const all = S.discoverTestFiles(root).sort();
  assert.ok(all.includes(`${S.AGENT_DIR}/tests/d.test.js`));
});

test('literal dynamic import resolves while a computed dynamic import is marked uncertain', () => {
  const root = pmkFixture.mkFixture({
    'lib/target.js': 'module.exports = 1;\n',
    'lib/loader.js': "import('./target.js');\nimport(getTarget());\n",
  });
  const graph = S.buildGraph(root, { roots: ['lib'] });
  assert.ok(graph.reverse.get('lib/target.js').has('lib/loader.js'));
  assert.equal(graph.dynamicCounts.get('lib/loader.js'), 1);
});

// A scan-error file that a real edge does not connect to the
// change must never widen selection -- a file that cannot be parsed also
// cannot have recorded any outgoing edges, so the ONLY way a scan error is
// ever "reachable" from a change is when the changed file itself is the one
// that now fails to parse (self-check in uncertainCallersAffected). An
// unrelated, pre-existing scan error elsewhere in the same component must not
// widen selection (the old component-membership sweep did; reach-only does
// not).
test('an unreachable scan-error file does not widen selection; a changed zero-inbound file widens its own component only, and one that fails to parse falls back the same way', () => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [`${S.CTM_DIR}/lib/source.js`]: 'module.exports = 1;\n',
    [`${S.CTM_DIR}/lib/broken.js`]: 'module.exports = ;\n',
    [`${S.CTM_DIR}/tests/component.test.js`]: 'module.exports = 1;\n',
    [`${S.AGENT_DIR}/tests/unrelated.test.js`]: 'module.exports = 1;\n',
  });
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/lib/source.js`), 'module.exports = 2;\n');
  let plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.equal(plan.uncertainty.some((entry) => entry.file === `${S.CTM_DIR}/lib/broken.js`), false, 'an unrelated, unreachable scan-error file must not appear in uncertainty at all');
  // `source.js` parses but nothing requires, reads or execs it, so the planner now NAMES
  // that state (reason 'zeroInbound') instead of staying silent -- and the lane it widens is its own
  // component's. The next line is the control that matters: the sibling component is untouched, so
  // the widening is component-local, never repository-wide.
  assert.equal(plan.dispositions.find((entry) => entry.file === `${S.CTM_DIR}/tests/component.test.js`).disposition, 'scheduled-broad-lane', 'a zero-inbound changed file names its own component, so that component lane runs');
  assert.equal(plan.dispositions.find((entry) => entry.file === `${S.AGENT_DIR}/tests/unrelated.test.js`).disposition, 'not-impacted');

  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/lib/source.js`), 'module.exports = ;\n');
  plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.uncertainty.some((entry) => entry.file === `${S.CTM_DIR}/lib/source.js` && entry.fallback === 'component' && entry.component === 'ctm'), 'the changed file itself failing to parse still falls back for its own component');
  assert.equal(plan.dispositions.find((entry) => entry.file === `${S.CTM_DIR}/tests/component.test.js`).disposition, 'scheduled-broad-lane');
  assert.equal(plan.dispositions.find((entry) => entry.file === `${S.AGENT_DIR}/tests/unrelated.test.js`).disposition, 'not-impacted');
});

// ---------------------------------------------------------------------------
// Plan persistence and
// honest summary -- classes match the shell's classify_one_path exactly,
// buildPlan() emits the new evidence fields, and the worktree-mode diff count
// drops from two to one when base === 'HEAD' (the case --commit always uses).
// ---------------------------------------------------------------------------

test('classifyOnePath matches tools/lib-test-gate-classes.sh classify_one_path for every sample path', () => {
  const { classifyOnePath } = require('../../../tools/test-plan');
  const LIB_CLASSES = path.join(S.__dirname, '..', 'tools', 'lib-test-gate-classes.sh');
  const samples = [
    `${S.AGENT_DIR}/docs/adr.md`, 'docs/x.html', 'MEMORY.md', 'README.md',
    'tools/test-gate.sh', 'tools/lib-test-gate-classes.sh', 'tools/pre-commit-hook.sh', 'bin/pre-push-hook.sh',
    'tools/lint-parallel.js', 'tools/classify-test-groups.js', 'tools/flaky-report.js',
    `${S.CTM_DIR}/tests/test-groups.json`, 'package.json', `${S.AGENT_DIR}/package.json`,
    `${S.CTM_DIR}/tests/leaf.test.js`, `${S.AGENT_DIR}/tests-integration/foo.test.js`,
    `${S.CTM_DIR}/tests-e2e/bar.test.js`, `${S.AGENT_DIR}/tests-slow/soak.test.js`, 'tests/root.test.js',
    `${S.CTM_DIR}/lint/rules.js`, 'tools/dangling-global-lint.js', 'lint/source-pins.json',
    `${S.CTM_DIR}/public/app.js`, `${S.CTM_DIR}/server.js`, `${S.AGENT_DIR}/agent.js`,
    'packages/shared/storage/schema.js', 'tools/test-plan.js', 'tools/capability-census.js',
  ];
  const out = S.execFileSync('bash', ['-c', `
    source "${LIB_CLASSES}"
    for p in "$@"; do classify_one_path "$p"; done
  `, '--', ...samples], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(out.length, samples.length);
  for (const [index, sample] of samples.entries()) {
    assert.equal(classifyOnePath(sample), out[index], `mismatch for ${sample}`);
  }
});

test('computeClasses returns the fixed CLASS_ORDER subset actually present, once each', () => {
  const { computeClasses, CLASS_ORDER } = require('../../../tools/test-plan');
  const classes = computeClasses([
    { status: 'M', to: `${S.AGENT_DIR}/agent.js` },
    { status: 'M', to: 'MEMORY.md' },
    { status: 'A', to: `${S.CTM_DIR}/tests/leaf.test.js` },
    { status: 'M', to: `${S.CTM_DIR}/lib/other.js` },
  ]);
  assert.deepEqual(classes, ['docs', 'tests', 'ctm-src', 'memda-src'].filter((c) => classes.includes(c)));
  assert.deepEqual([...classes].sort((a, b) => CLASS_ORDER.indexOf(a) - CLASS_ORDER.indexOf(b)), classes, 'classes stay in CLASS_ORDER');
  assert.equal(new Set(classes).size, classes.length, 'each class appears once');
});

test('buildPlan emits selectedByProject, inventorySizes, plannerMs, graph.cacheHit, and classes', () => {
  const { buildPlan } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({
    'tests/test-contracts.json': JSON.stringify({ version: 1, contracts: [] }),
    [`${S.CTM_DIR}/tests/leaf.test.js`]: "require('node:test')('leaf', () => {});\n",
    [`${S.AGENT_DIR}/tests/other.test.js`]: "require('node:test')('other', () => {});\n",
  });
  fs.writeFileSync(path.join(root, `${S.CTM_DIR}/tests/leaf.test.js`), "require('node:test')('leaf', () => { /* changed */ });\n");
  const plan = buildPlan({ root, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.selectedByProject && typeof plan.selectedByProject === 'object');
  assert.ok(plan.inventorySizes && typeof plan.inventorySizes === 'object');
  assert.equal(plan.selectedByProject.ctm, 1);
  assert.ok(plan.inventorySizes.ctm >= 1);
  assert.ok(plan.inventorySizes['memda'] >= 1);
  assert.equal(typeof plan.plannerMs, 'number');
  assert.ok(plan.plannerMs >= 0);
  assert.ok(plan.graph && typeof plan.graph.cacheHit === 'boolean');
  assert.deepEqual(plan.classes, ['tests']);
});

test('changedFiles issues exactly one `git diff` when base === HEAD in worktree mode', () => {
  const { changedFiles } = require('../../../tools/test-plan');
  const root = pmkFixture.gitFixture({ 'a.txt': 'one\n' });
  fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
  const shimDir = fs.mkdtempSync(path.join(S.tempRoot, 'git-diff-count-shim-'));
  const logFile = path.join(shimDir, 'calls.log');
  const realGit = S.execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/bash\nif [ "$1" = "diff" ]; then echo "diff $*" >> "${logFile}"; fi\nexec "${realGit}" "$@"\n`);
  fs.chmodSync(path.join(shimDir, 'git'), 0o755);
  // test-plan.js's git() helper shells out via the process PATH (no env override
  // parameter exists), so the shim only takes effect if this test process's own
  // PATH is temporarily prepended with it -- restored in a finally.
  const originalPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${originalPath}`;
  let changes;
  try {
    changes = changedFiles({ base: 'HEAD', mode: 'worktree', root });
  } finally {
    process.env.PATH = originalPath;
  }
  const calls = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
  fs.rmSync(shimDir, { recursive: true, force: true });
  assert.ok(changes.some((c) => c.to === 'a.txt'));
  assert.equal(calls.length, 1, `expected exactly one git diff call, got:\n${calls.join('\n')}`);
});

test('declared-site validation fails closed with a named DECLARED_SITES_INVALID error for a missing file, a zero-match glob, and a stale entry', () => {
  const { loadOrBuildGraph, DeclaredSitesInvalidError } = require('../../../tools/test-impact-graph');

  const missing = pmkFixture.mkFixture(pmkFixture.withDeclaredSites(
    { 'lib/a.js': 'module.exports = 1;\n' },
    { version: 1, sites: [{ file: 'lib/does-not-exist.js', line: 0, kind: 'argument' }] },
  ));
  assert.throws(
    () => loadOrBuildGraph(missing, { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('missing') }),
    (error) => error instanceof DeclaredSitesInvalidError && error.code === 'DECLARED_SITES_INVALID' && /does-not-exist\.js/.test(error.message),
  );

  const zeroMatch = pmkFixture.mkFixture(pmkFixture.withDeclaredSites(
    { 'lib/a.js': 'module.exports = 1;\n', 'lib/registry.js': 'module.exports = require(process.env.X);\n' },
    { version: 1, sites: [{ file: 'lib/registry.js', line: 1, kind: 'resolves', resolves: ['lib/providers/*.js'] }] },
  ));
  assert.throws(
    () => loadOrBuildGraph(zeroMatch, { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('zeromatch') }),
    (error) => error.code === 'DECLARED_SITES_INVALID' && /matched zero tracked files/.test(error.message),
  );

  const stale = pmkFixture.mkFixture(pmkFixture.withDeclaredSites(
    { 'lib/a.js': 'module.exports = 1;\n' },
    { version: 1, sites: [{ file: 'lib/a.js', line: 0, kind: 'argument' }] },
  ));
  assert.throws(
    () => loadOrBuildGraph(stale, { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('stale') }),
    (error) => error.code === 'DECLARED_SITES_INVALID' && /stale/.test(error.message),
  );
});

test('a declared "resolves" site becomes a real graph edge and keeps a raw count for the lint ratchet; a declared "argument" site adds no edges', () => {
  const { loadOrBuildGraph } = require('../../../tools/test-impact-graph');
  const root = pmkFixture.mkFixture(pmkFixture.withDeclaredSites(
    {
      'lib/registry.js': 'module.exports = require(pick());\n',
      'lib/providers/a.js': 'module.exports = 1;\n',
      'lib/cli-tool.js': 'module.exports = require(process.argv[2]);\n',
    },
    {
      version: 1,
      sites: [
        { file: 'lib/registry.js', line: 1, kind: 'resolves', resolves: ['lib/providers/*.js'] },
        { file: 'lib/cli-tool.js', line: 0, kind: 'argument' },
      ],
    },
  ));
  const { graph } = loadOrBuildGraph(root, { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('edges') });
  assert.ok(graph.edges.get('lib/registry.js').has('lib/providers/a.js'), 'a declared resolves glob becomes a forward edge');
  assert.ok(graph.reverse.get('lib/providers/a.js').has('lib/registry.js'), 'and a reverse edge');
  assert.equal(graph.dynamicCounts.has('lib/registry.js'), false, 'a declared file no longer counts in dynamicCounts');
  assert.ok(graph.rawDynamicCounts.has('lib/registry.js'), 'the raw AST count survives in rawDynamicCounts for the lint ratchet');
  assert.equal(graph.dynamicCounts.has('lib/cli-tool.js'), false, 'declared argument sites are exempt from dynamicCounts too');
  assert.equal(graph.edges.get('lib/cli-tool.js').size, 0, 'an argument site adds no edges');
});

// A declared site
// can legitimately name a file OUTSIDE the graph's scanned `roots` -- a real,
// on-disk file the graph never walks/parses as a source (this repo's own
// installer-payload bin entry points, both declared kind:"argument" in
// tests/dynamic-requires.json, are exactly this shape: the installer
// payload's directory is not in DEFAULT_ROOTS). Before this fix,
// validateDeclaredSitesAgainstTree threw "does not exist" for such a site
// even though it is a real file, and (once that was naively patched) a
// SEPARATE bug surfaced: a file that happens to be reachable as another
// scanned file's require() TARGET (added to graph.edges as a key without
// ever being walked/parsed as a source) is "tracked" but has no
// rawDynamicCounts entry -- validateDeclaredSitesNotStale's OLD
// trackedFiles-based exemption missed exactly that case and still threw
// "stale". Both must be silent no-throws for an out-of-root file, whether or
// not it happens to be a trackedFiles key.
test('a declared site outside the scanned roots is accepted (not "does not exist", not "stale") whether or not another file requires it', () => {
  const { loadOrBuildGraph } = require('../../../tools/test-impact-graph');

  // Case A: genuinely untracked -- no other scanned file references it at all.
  const untracked = pmkFixture.mkFixture(pmkFixture.withDeclaredSites(
    { 'lib/a.js': 'module.exports = 1;\n', 'outside/tool.js': 'module.exports = require(process.argv[2]);\n' },
    { version: 1, sites: [{ file: 'outside/tool.js', line: 0, kind: 'argument' }] },
  ));
  const { graph: graphA } = loadOrBuildGraph(untracked, { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('outside-untracked') });
  assert.ok(graphA.edges.size > 0);

  // Case B: outside `roots`, but a scanned file's require() resolves TO it --
  // present as a graph.edges KEY (an edge target), never parsed as a source,
  // so it has zero rawDynamicCounts -- this is the shape that broke the
  // naive trackedFiles-based exemption.
  const referenced = pmkFixture.mkFixture(pmkFixture.withDeclaredSites(
    { 'lib/a.js': "module.exports = require('../outside/tool.js');\n", 'outside/tool.js': 'module.exports = require(process.argv[2]);\n' },
    { version: 1, sites: [{ file: 'outside/tool.js', line: 0, kind: 'argument' }] },
  ));
  const { graph: graphB } = loadOrBuildGraph(referenced, { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('outside-referenced') });
  assert.ok(graphB.edges.has('outside/tool.js'), 'sanity: it IS a tracked edge target in this fixture, unlike case A');
  assert.equal(graphB.rawDynamicCounts.has('outside/tool.js'), false, 'sanity: it was never parsed as a source, so it has no raw dynamic count');
});

test('a scoped graph without declarations does not enumerate unrelated directories', (t) => {
  const { loadOrBuildGraph } = require('../../../tools/test-impact-graph');
  const root = pmkFixture.mkFixture({ 'lib/a.js': 'module.exports = 1;\n' });
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (directory, ...args) => {
    assert.notEqual(path.resolve(directory), path.resolve(root),
      'no global declaration needs a repository-wide directory enumeration');
    return readdir(directory, ...args);
  });
  const loaded = loadOrBuildGraph(root, { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('empty-declaration-scope') });
  assert.equal(loaded.sourceAuthority.records.has('lib/a.js'), true);
});

test('a scoped graph retains declared targets outside its parsed roots', () => {
  const { loadOrBuildGraph } = require('../../../tools/test-impact-graph');
  const root = pmkFixture.mkFixture(pmkFixture.withDeclaredSites({
    'lib/caller.js': "module.exports = require('../outside/loader.js');\n",
    'outside/loader.js': 'module.exports = require(process.argv[2]);\n',
    'outside/targets/a.js': 'module.exports = 1;\n',
  }, { version: 1, sites: [{
    file: 'outside/loader.js', kind: 'resolves', resolves: ['outside/targets/*.js'],
  }] }));
  const options = { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('outside-resolves') };
  const loaded = loadOrBuildGraph(root, options);
  assert.equal(loaded.graph.edges.get('outside/loader.js').has('outside/targets/a.js'), true);
  assert.equal(loaded.graph.reverse.get('outside/targets/a.js').has('outside/loader.js'), true);
  assert.equal(loaded.sourceAuthority.records.has('outside/targets/a.js'), false,
    'discovery of a declared target must not claim its source was parsed');
  fs.unlinkSync(path.join(root, 'outside/targets/a.js'));
  assert.throws(() => loadOrBuildGraph(root, options), /resolves glob matched zero/,
    'a missing target still refuses rather than silently dropping the dependency');
});

// Git-backed control for the test above: the declaration universe is the
// repository's ELIGIBLE on-disk inventory (exact Git tracked + nonignored
// untracked discovery), not "every file that happens to exist" -- an ignored
// sibling of a declared target must never satisfy the glob, so removing the
// only eligible target still refuses.
test('a Git-backed scoped graph resolves declarations against eligible files only, never an ignored sibling', (t) => {
  const { loadOrBuildGraph } = require('../../../tools/test-impact-graph');
  const root = pmkFixture.gitFixture(pmkFixture.withDeclaredSites({
    '.gitignore': 'outside/targets/ignored.js\n',
    'lib/caller.js': "module.exports = require('../outside/loader.js');\n",
    'outside/loader.js': 'module.exports = require(process.argv[2]);\n',
    'outside/targets/a.js': 'module.exports = 1;\n',
    'outside/targets/ignored.js': 'module.exports = 2;\n',
  }, { version: 1, sites: [{
    file: 'outside/loader.js', kind: 'resolves', resolves: ['outside/targets/*.js'],
  }] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { roots: ['lib'], cachePath: pmkFixture.uniqueCachePath('git-outside-resolves') };
  const loaded = loadOrBuildGraph(root, options);
  assert.deepEqual([...loaded.graph.edges.get('outside/loader.js')],
    ['outside/targets/a.js'], 'the eligible out-of-root target is the only declared edge');
  assert.equal(loaded.graph.reverse.get('outside/targets/a.js').has('outside/loader.js'), true);
  assert.equal(loaded.sourceAuthority.records.has('outside/targets/a.js'), false,
    'an out-of-root declaration target is an edge, never a parsed record');
  fs.unlinkSync(path.join(root, 'outside/targets/a.js'));
  assert.throws(() => loadOrBuildGraph(root, options), /resolves glob matched zero/,
    'the remaining ignored sibling is not eligible inventory, so the glob still refuses');
});