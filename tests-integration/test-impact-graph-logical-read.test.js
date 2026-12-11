'use strict';

// Split out of tests-integration/test-impact-graph.test.js: the v15 logical-read edge.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadOrBuildGraph, selectTests } = require('../tools/test-impact-graph');

function gitFixture(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'impact-graph-logical-')));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'base']]) {
    execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  }
  return root;
}

// v15: a test that reads a split entry through
// `readLogicalSource('<entry>')` depends on the entry AND on every file the entry's split manifest
// lists -- a test that reads a split entry through it depends on the whole split. The parser records
// only the entry (as the same `../entry`
// spec a raw read produced); the manifest files are added at assembly, so a cache hit and a
// fixture root both see them, and a manifest written later is picked up without re-parsing.
test('(v15) readLogicalSource(entry) selects the test for the entry and for every manifest file, on build and on a cache hit', () => {
  const { parseFile, GRAPH_ALGORITHM_VERSION } = require('../tools/test-impact-graph');
  const manifest = {
    version: 1, entry: 'app/entry.js', kind: 'cjs', planSha256: 'x', state: 'app/entry/state.js',
    files: ['app/entry.js', 'app/entry/state.js', 'app/entry/parts/01-a.js', 'app/entry/init/01.js'], names: {}, splices: [],
  };
  const root = gitFixture({
    'app/entry.js': "require('./entry/parts/01-a');\n",
    'app/entry/state.js': 'module.exports = {};\n',
    'app/entry/parts/01-a.js': 'exports.a = 1;\n',
    'app/entry/init/01.js': 'const S = require("../state");\n',
    'app/other.js': 'module.exports = 2;\n',
    'lint/split-manifests/app-entry.js.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'tests/helpers/source-slice.js': 'module.exports = { readLogicalSource: () => "" };\n',
    'tests/a.test.js': "const { readLogicalSource } = require('./helpers/source-slice');\nconst text = readLogicalSource('app/entry.js');\n",
  });
  const parsed = parseFile('tests/a.test.js', fs.readFileSync(path.join(root, 'tests', 'a.test.js'), 'utf8'));
  assert.deepEqual(parsed.readEdges, ['../app/entry.js'], 'the parser records the entry as the pre-split raw read did');
  assert.deepEqual(parsed.logicalReads, ['app/entry.js']);
  const cachePath = path.join(os.tmpdir(), `impact-graph-v15-logical-${process.pid}-${Date.now()}.json`);
  try {
    const built = loadOrBuildGraph(root, { roots: ['app', 'lint', 'tests'], cachePath });
    assert.equal(built.fromCache, 0);
    for (const changed of ['app/entry.js', 'app/entry/parts/01-a.js', 'app/entry/init/01.js']) {
      assert.ok(selectTests(built.graph, [changed], { tests: ['tests/a.test.js'] }).selected.has('tests/a.test.js'), `${changed} must select the logical reader`);
    }
    assert.ok(!selectTests(built.graph, ['app/other.js'], { tests: ['tests/a.test.js'] }).selected.has('tests/a.test.js'), 'a file outside the manifest does not');
    const hit = loadOrBuildGraph(root, { roots: ['app', 'lint', 'tests'], cachePath });
    assert.ok(hit.fromCache > 0, 'the second load is a cache hit');
    assert.ok(selectTests(hit.graph, ['app/entry/parts/01-a.js'], { tests: ['tests/a.test.js'] }).selected.has('tests/a.test.js'), 'the cache-hit path expands the manifest too');
    assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).algorithmVersion, GRAPH_ALGORITHM_VERSION);
  } finally { fs.rmSync(cachePath, { force: true }); }
});

test('portable logical reads retain entry and manifest edges on cold and cached graphs', (t) => {
  const { parseFile } = require('../tools/test-impact-graph');
  const entry = 'app/entry.js';
  const part = 'app/entry/parts/01-a.js';
  const expressions = [
    "require('node:path').resolve(path.join(__dirname, '..', 'app', 'entry.js'))",
    "require('node:path').resolve(ENTRY)",
    "p.resolve(p.join(__dirname, '..', 'app', 'entry.js'))",
  ];
  const prefix = "const path = require('node:path'); const p = require('node:path'); const ENTRY = path.join(__dirname, '..', 'app', 'entry.js');\n";
  const files = {
    [entry]: 'module.exports = {};\n', [part]: 'exports.a = 1;\n',
    'lint/split-manifests/app-entry.js.json': JSON.stringify({ version: 1, entry, kind: 'cjs',
      planSha256: 'x', state: 'app/entry/state.js', files: [entry, part], names: {}, splices: [] }),
  };
  const readers = expressions.map((expression, index) => {
    const file = `tests/reader-${index}.test.js`;
    files[file] = `${prefix}const text = readLogicalSource(${expression});\n`;
    const parsed = parseFile(file, files[file]);
    const raw = parseFile(file, `${prefix}fs.readFileSync(${expression}, 'utf8');\n`);
    assert.deepEqual(parsed.readEdges, raw.readEdges, 'retargeting preserves the raw file-read edge');
    assert.deepEqual(parsed.readEdges.map(spec => path.posix.normalize(spec)), ['../app/entry.js'], expression);
    assert.deepEqual(parsed.logicalReads, [entry], expression);
    assert.equal(parsed.dynamicCount, 0, expression);
    return file;
  });
  const fragment = 'tests/parts/fragment.test.js';
  files[fragment] = "// @test-inputs: ../../app/entry.js ../../app/entry/\n"
    + "readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'app', 'entry.js')));\n";
  readers.push(fragment);
  const root = gitFixture(files);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = path.join(root, 'graph-cache.json');
  for (const cached of [false, true]) {
    const loaded = loadOrBuildGraph(root, { roots: ['app', 'lint', 'tests'], cachePath });
    if (cached) assert.ok(loaded.fromCache > 0);
    for (const changed of [entry, part]) {
      const selected = selectTests(loaded.graph, [changed], { tests: readers }).selected;
      for (const reader of readers) assert.ok(selected.has(reader), `${changed} selects ${reader}; cached=${cached}`);
    }
  }
});

test('unresolved logical reads remain visible while temporary reads stay outside the graph', () => {
  const { parseFile } = require('../tools/test-impact-graph');
  const unknown = parseFile('tests/a.test.js', "function read(base) { return readLogicalSource(require('node:path').resolve(path.join(base, 'lib', 'entry.js'))); }");
  assert.equal(unknown.unknownBaseReads.length, 1);
  assert.equal(unknown.dynamicCount, 0);
  assert.deepEqual(unknown.logicalReads, []);
  const temporary = parseFile('tests/a.test.js', "readLogicalSource(require('node:path').resolve(path.join(os.tmpdir(), 'app', 'entry.js')));");
  assert.deepEqual(temporary.undeclaredSourceReads, []);
  assert.deepEqual(temporary.unknownBaseReads, []);
});

// ------------------------------------------------------------------------------------------------
// v19: the ENTRY-anchored forwarded read resolve of a split fragment
//
// A split fragment spells the ENTRY's own require as `S.__require`, so a read moved out of the entry
// resolves its specifier against the ENTRY, not against the file the statement landed in:
// `fs.readFileSync(S.__require.resolve('../workers/tool.js'), 'utf8')` names `<entry dir>/../workers/tool.js`.
// walkRequires keeps no fragment-relative require edge for that read (v19) and leaves it undeclared;
// graph assembly proves the seam -- one canonical node-test-shared owner, the physical state import,
// the entry's lexical require binding, an unshadowed fragment alias -- and resolves the literal
// against manifest.entry. Every negative below asserts the undeclared site is STILL THERE, not merely
// that an edge is absent: an unproved candidate must never vanish from the cache-blindness report.
// ------------------------------------------------------------------------------------------------

const V19_ENTRY = 'app/entry.js';
const V19_STATE = 'app/parts/state.js';
const V19_READER = 'app/parts/01-reader.js';
const V19_SIBLING = 'app/parts/02-sibling.js';
const V19_MANIFEST = 'lint/split-manifests/app-entry.js.json';
// The fixture's source dir is workers/ (a SOURCE_LIKE_RE dir that this repository's root does not carry).
// A fixture dir named like one of the repository's own root dirs would be read by the OSS export as that
// directory, and its parent-relative literals respelled (path-literals prefix rule).
const V19_TARGET = 'workers/tool.js'; // '../workers/tool.js' from the entry's directory (app/)
const V19_DECOY = 'app/workers/tool.js'; // ...and from the fragment's (app/parts/): never an edge
const V19_ROOTS = ['app', 'workers', 'tests'];
const V19_SEAM = "S.__require.resolve('../workers/tool.js')";
const V19_SEAM_SITE = { line: 3, text: "S.__require.resolve('../workers/tool.js')" };

const V19_ENTRY_SOURCE = [
  "const S = require('./parts/state');",
  'S.__module = module; S.__require = require;',
  "require('./parts/01-reader');",
  '',
].join('\n');
const V19_STATE_SOURCE = 'module.exports = Object.create(null);\n';

function v19Reader(seam = V19_SEAM, extra = []) {
  return [
    "const S = require('./state');",
    "const fs = require('node:fs');",
    `module.exports = () => fs.readFileSync(${seam}, 'utf8');`,
    ...extra,
    '',
  ].join('\n');
}

function v19Manifest(overrides = {}) {
  return { version: 1, entry: V19_ENTRY, kind: 'node-test-shared', planSha256: 'x', state: V19_STATE,
    files: [V19_ENTRY, V19_STATE, V19_READER], names: {}, splices: [], ...overrides };
}

// v19World({ entry, state, reader, manifest, manifests, extra }) -> root: a real temporary Git world
// holding one canonical node-test-shared split whose fragment reads through the entry's own require.
// `manifest: null` writes none (no owner); `manifests: [[rel, value]]` writes exactly those instead
// (a raw string is written verbatim, so a malformed manifest is expressible).
function v19World({ entry, state, reader, manifest, manifests, extra = {} } = {}) {
  const files = {
    [V19_ENTRY]: entry === undefined ? V19_ENTRY_SOURCE : entry,
    [V19_STATE]: state === undefined ? V19_STATE_SOURCE : state,
    [V19_READER]: reader === undefined ? v19Reader() : reader,
    [V19_TARGET]: 'module.exports = "tool";\n',
    [V19_DECOY]: 'module.exports = "decoy";\n',
    'tests/a.test.js': "require('../app/entry');\n",
    ...extra,
  };
  if (Array.isArray(manifests)) {
    for (const [rel, value] of manifests) files[rel] = typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`;
  } else if (manifest !== null) {
    files[V19_MANIFEST] = `${JSON.stringify(manifest === undefined ? v19Manifest() : manifest, null, 2)}\n`;
  }
  return gitFixture(files);
}

function v19CachePath(tag) {
  return path.join(os.tmpdir(), `impact-graph-v19-${tag}-${process.pid}-${Date.now()}.json`);
}
function v19Graph(root, cachePath, fromCache = 0) {
  const loaded = loadOrBuildGraph(root, { roots: V19_ROOTS, cachePath });
  assert.ok(loaded.fromCache >= fromCache, `expected at least ${fromCache} cache hits, got ${loaded.fromCache}`);
  return loaded.graph;
}
function v19ReadTargets(graph, file) { return [...(graph.readEdges.get(file) || [])].sort(); }
function v19RequireTargets(graph, file) { return [...(graph.edges.get(file) || [])].sort(); }
function v19Undeclared(graph, file) { return graph.undeclaredSourceReads.get(file) || []; }

test('(v19) a fragment source read through the entry\'s own require.resolve is proved, entry-anchored, selected and digested', (t) => {
  const { parseFile, GRAPH_ALGORITHM_VERSION } = require('../tools/test-impact-graph');
  const { blobShaMap, digestForTest } = require('../tools/test-input-digest');
  const root = v19World();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('cold');
  t.after(() => fs.rmSync(cachePath, { force: true }));

  const parsed = parseFile(V19_READER, v19Reader());
  assert.deepEqual(parsed.readEdges, [], 'the seam resolve is not a resolvable read argument');
  assert.deepEqual(parsed.edges, ['./state', 'node:fs'], 'v19 keeps no fragment-relative edge for the seam resolve; ordinary requires are untouched');
  assert.equal(parsed.dynamicCount, 0);
  assert.deepEqual(parsed.undeclaredSourceReads, [V19_SEAM_SITE]);

  const graph = v19Graph(root, cachePath, 0);
  assert.deepEqual(v19ReadTargets(graph, V19_READER), [V19_TARGET], 'the read edge is the ENTRY-anchored target');
  assert.ok(!v19ReadTargets(graph, V19_READER).includes(V19_DECOY), 'no fragment-relative decoy read edge');
  assert.deepEqual(v19ReadTargets(graph, V19_DECOY), [], 'nothing reads the decoy');
  assert.ok([...(graph.readReverse.get(V19_TARGET) || [])].includes(V19_READER), 'readReverse names the fragment');
  assert.ok(v19RequireTargets(graph, V19_READER).includes(V19_TARGET), 'require.resolve keeps its import edge, entry-anchored');
  assert.ok(!v19RequireTargets(graph, V19_READER).includes(V19_DECOY), 'no fragment-relative decoy require edge');
  assert.deepEqual(v19Undeclared(graph, V19_READER), [], 'the proved site is no longer undeclared');
  assert.ok(selectTests(graph, [V19_TARGET], { tests: ['tests/a.test.js'] }).selected.has('tests/a.test.js'), 'the real target selects the reading test');
  assert.ok(!selectTests(graph, [V19_DECOY], { tests: ['tests/a.test.js'] }).selected.has('tests/a.test.js'), 'the decoy selects nothing');

  const digestOf = () => digestForTest('tests/a.test.js', { graph: v19Graph(root, cachePath), rootDir: root,
    blobShaOf: blobShaMap(root), tier: 'integration', assetDigestFor: () => 'assets' }).digest;
  const before = digestOf();
  fs.writeFileSync(path.join(root, V19_TARGET), 'module.exports = "tool changed";\n');
  const targetChanged = digestOf();
  assert.notEqual(targetChanged, before, 'the entry-anchored target is an input of the reading test');
  fs.writeFileSync(path.join(root, V19_DECOY), 'module.exports = "decoy changed";\n');
  assert.equal(digestOf(), targetChanged, 'the fragment-relative decoy is not an input');

  const warm = loadOrBuildGraph(root, { roots: V19_ROOTS, cachePath });
  assert.ok(warm.fromCache > 0, 'the warm load is a cache hit');
  assert.deepEqual(v19ReadTargets(warm.graph, V19_READER), [V19_TARGET], 'the cache-hit path proves the seam again');
  assert.deepEqual(v19Undeclared(warm.graph, V19_READER), []);
  assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).algorithmVersion, GRAPH_ALGORITHM_VERSION);
});

test('(v19) an entry-only or manifest-only change is re-evaluated over a warm cache: no trusted edge, and the undeclared site is not erased', (t) => {
  const root = v19World();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('warm');
  t.after(() => fs.rmSync(cachePath, { force: true }));
  const entryPath = path.join(root, V19_ENTRY);
  const manifestPath = path.join(root, V19_MANIFEST);

  const cold = v19Graph(root, cachePath);
  assert.deepEqual(v19ReadTargets(cold, V19_READER), [V19_TARGET], 'the cold graph proves the seam');
  assert.ok(v19RequireTargets(cold, V19_READER).includes(V19_TARGET), 'and keeps the entry-anchored require edge');
  assert.deepEqual(v19Undeclared(cold, V19_READER), []);

  // (a) ENTRY-only: the forwarded require binding is gone; the fragment's own bytes never moved.
  fs.writeFileSync(entryPath, ["const S = require('./parts/state');", "require('./parts/01-reader');", ''].join('\n'));
  const entryOnly = v19Graph(root, cachePath, 1);
  assert.deepEqual(v19ReadTargets(entryOnly, V19_READER), [], 'a cached fragment parse cannot retain a trusted read edge');
  assert.ok(!v19RequireTargets(entryOnly, V19_READER).includes(V19_TARGET), 'nor a trusted require edge');
  assert.ok(!v19ReadTargets(entryOnly, V19_READER).includes(V19_DECOY), 'nor a fragment-relative decoy edge');
  assert.deepEqual(v19Undeclared(entryOnly, V19_READER), [V19_SEAM_SITE], 'the site is not erased');

  // (a') the entry is restored byte for byte: the SAME warm cache proves the seam again.
  fs.writeFileSync(entryPath, V19_ENTRY_SOURCE);
  const entryRestored = v19Graph(root, cachePath, 1);
  assert.deepEqual(v19ReadTargets(entryRestored, V19_READER), [V19_TARGET], 'a restored entry re-proves the seam over the cache hit');
  assert.ok(v19RequireTargets(entryRestored, V19_READER).includes(V19_TARGET));
  assert.deepEqual(v19Undeclared(entryRestored, V19_READER), []);

  // (b) MANIFEST-only: the entry and the fragment are untouched -- only ownership leaves the canonical
  // node-test-shared layout, and a cached parse of an unchanged fragment cannot keep the edge.
  fs.writeFileSync(manifestPath, `${JSON.stringify(v19Manifest({ kind: 'cjs' }), null, 2)}\n`);
  const manifestOnly = v19Graph(root, cachePath, 1);
  assert.deepEqual(v19ReadTargets(manifestOnly, V19_READER), [], 'a non-canonical owner proves nothing');
  assert.ok(!v19RequireTargets(manifestOnly, V19_READER).includes(V19_TARGET));
  assert.ok(!v19ReadTargets(manifestOnly, V19_READER).includes(V19_DECOY));
  assert.deepEqual(v19Undeclared(manifestOnly, V19_READER), [V19_SEAM_SITE], 'the site is still not erased');

  // (b') the manifest is restored: the unchanged tree proves the seam again over the same warm cache.
  fs.writeFileSync(manifestPath, `${JSON.stringify(v19Manifest(), null, 2)}\n`);
  const manifestRestored = v19Graph(root, cachePath, 1);
  assert.deepEqual(v19ReadTargets(manifestRestored, V19_READER), [V19_TARGET], 'a restored manifest re-proves the seam over the cache hit');
  assert.deepEqual(v19Undeclared(manifestRestored, V19_READER), []);
});

test('(v19) every unproved forwarded read resolve stays undeclared and invents no target', () => {
  const entryShadowed = ["const S = require('./parts/state');", 'const require = (id) => id;',
    'S.__module = module; S.__require = require;', "require('./parts/01-reader');", ''].join('\n');
  const entryRebound = ["const S = require('./parts/state');", 'S.__module = module; S.__require = require;',
    'require = () => null;', "require('./parts/01-reader');", ''].join('\n');
  const otherStateEntry = ["const S = require('./parts/other-state');", 'S.__module = module; S.__require = require;',
    "require('./parts/01-reader');", ''].join('\n');
  const missingSeam = "S.__require.resolve('../workers/missing.js')";
  const cases = [
    { name: 'no owner at all', world: { manifest: null } },
    { name: 'two owners', world: { manifests: [[V19_MANIFEST, v19Manifest()], ['lint/split-manifests/app-other.js.json', v19Manifest({ entry: 'app/other-entry.js' })]] } },
    { name: 'an unparsable owner', world: { manifests: [[V19_MANIFEST, '{ not json']] } },
    { name: 'a wrong physical state object', world: { entry: otherStateEntry, extra: { 'app/parts/other-state.js': V19_STATE_SOURCE },
      manifest: v19Manifest({ state: 'app/parts/other-state.js', files: [V19_ENTRY, 'app/parts/other-state.js', V19_READER] }) } },
    { name: 'a shadowed entry require', world: { entry: entryShadowed } },
    { name: 'a rebound entry require', world: { entry: entryRebound } },
    { name: 'a shadowed fragment parameter', world: { reader: ["const S = require('./state');", "const fs = require('node:fs');",
      `module.exports = (S) => fs.readFileSync(${V19_SEAM}, 'utf8');`, ''].join('\n') } },
    { name: 'an overwritten __require slot', world: { reader: v19Reader(V19_SEAM, ['S.__require = null;']) } },
    { name: 'an overwritten resolve slot', world: { reader: v19Reader(V19_SEAM, ['S.__require.resolve = () => "";']) } },
    { name: 'a computed resolve overwrite', world: { reader: v19Reader(V19_SEAM, ["const slot = 'resolve';", 'S.__require[slot] = () => "";']) } },
    { name: 'a defineProperty escape of the forwarded require object',
      world: { reader: v19Reader(V19_SEAM, ["Object.defineProperty(S.__require, 'resolve', { value: () => '' });"]) } },
    { name: 'an aliased forwarded require object',
      world: { reader: v19Reader(V19_SEAM, ['const R = S.__require;', 'R.resolve = () => "";']) } },
    { name: 'a missing read target', world: { reader: v19Reader(missingSeam) }, site: { line: 3, text: missingSeam } },
  ];
  for (const { name, world, site = V19_SEAM_SITE } of cases) {
    const root = v19World(world);
    const cachePath = v19CachePath(`neg-${name.replace(/\W+/g, '-')}`);
    try {
      const graph = v19Graph(root, cachePath);
      const reads = v19ReadTargets(graph, V19_READER);
      assert.ok(!reads.includes(V19_TARGET), `${name}: no entry-anchored read edge`);
      assert.ok(!reads.includes(V19_DECOY), `${name}: no fragment-relative decoy edge`);
      assert.ok(!v19RequireTargets(graph, V19_READER).includes(V19_TARGET), `${name}: no entry-anchored require edge`);
      assert.deepEqual(v19Undeclared(graph, V19_READER), [site], `${name}: the unproved site is still undeclared`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(cachePath, { force: true });
    }
  }
});

// Computed accesses can name __require; each regression is independent so both execute on a red run.
for (const [name, mutation] of [
  ['a computed-key nested resolve overwrite', 'S[key].resolve = () => "";'],
  ['a computed-key defineProperty escape', "Object.defineProperty(S[key], 'resolve', { value: () => '' });"],
]) {
  test(`(v19) ${name} cannot certify a source input`, (t) => {
    const root = v19World({ reader: v19Reader(V19_SEAM, ['const key = getKey();', mutation]) });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cachePath = v19CachePath(name.replace(/\W+/g, '-'));
    t.after(() => fs.rmSync(cachePath, { force: true }));
    const graph = v19Graph(root, cachePath);
    assert.deepEqual(v19ReadTargets(graph, V19_READER), [], 'the target remains unproved');
    assert.ok(!v19RequireTargets(graph, V19_READER).includes(V19_TARGET));
    assert.deepEqual(v19Undeclared(graph, V19_READER), [V19_SEAM_SITE], 'the source read stays undeclared');
  });
}

// v19: the seam resolve must take EXACTLY one literal string argument. A second
// argument (`{ paths }`) can change the directory resolution starts from, so that shape is not this
// seam: the read stays undeclared and walkRequires keeps its pre-v19 fragment-relative require edge --
// the parser is deliberately not widened for an unsupported shape.
test('(v19) a resolve with a second options argument is not the entry-anchored seam: the read stays undeclared', (t) => {
  const { parseFile } = require('../tools/test-impact-graph');
  const seam = "S.__require.resolve('../workers/tool.js', { paths: ['../workers'] })";
  const reader = v19Reader(seam);
  const parsed = parseFile(V19_READER, reader);
  assert.deepEqual(parsed.readEdges, [], 'a two-argument resolve is not a resolvable read argument');
  assert.ok(parsed.edges.includes('../workers/tool.js'), 'the pre-v19 parse-time require edge is unchanged');
  assert.deepEqual(parsed.undeclaredSourceReads, [{ line: 3, text: seam }]);

  const root = v19World({ reader });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('custom-paths');
  t.after(() => fs.rmSync(cachePath, { force: true }));
  const graph = v19Graph(root, cachePath);
  assert.deepEqual(v19ReadTargets(graph, V19_READER), [], 'no read edge at all, entry-anchored or fragment-relative');
  assert.ok(!v19ReadTargets(graph, V19_READER).includes(V19_DECOY));
  assert.ok(v19RequireTargets(graph, V19_READER).includes(V19_DECOY), 'the fragment-relative require edge is pre-existing parse behaviour');
  assert.ok(!v19RequireTargets(graph, V19_READER).includes(V19_TARGET), 'and nothing is re-anchored to the entry');
  assert.deepEqual(v19Undeclared(graph, V19_READER), [{ line: 3, text: seam }], 'the read remains undeclared');
});

// v19: a resolve-slot mutation is judged in its own scope -- whether it names the slot
// directly (`S.__require.resolve`) or through an unknown computed key (`S[key].resolve`). Both mutate that
// function's parameter, a different binding from the top-level alias the read resolves to, so the valid
// read must stay proved.
test('(v19) a shadowed parameter that overwrites its own __require does not invalidate the unshadowed top-level read', (t) => {
  const reader = v19Reader(V19_SEAM, ['function f(S) { S.__require.resolve = () => ""; }',
    'function g(S) { const key = getKey(); S[key].resolve = () => ""; }']);
  const root = v19World({ reader });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('shadowed-mutation');
  t.after(() => fs.rmSync(cachePath, { force: true }));

  const graph = v19Graph(root, cachePath);
  assert.deepEqual(v19ReadTargets(graph, V19_READER), [V19_TARGET], 'an unrelated parameter shadow proves nothing against the top-level alias');
  assert.ok(v19RequireTargets(graph, V19_READER).includes(V19_TARGET), 'and the entry-anchored require edge is kept');
  assert.deepEqual(v19Undeclared(graph, V19_READER), [], 'so the proved read leaves the undeclared list');
});

// v19: resolve mutation/escape safety is a READ-ONLY flag. Overwriting
// `S.__require.resolve` makes the source read unprovable, but v18's dynamic argument-site contract for
// `S.__require(<non-literal>)` is untouched -- a lazily installed resolve must not silence a count.
test('(v19) overwriting the forwarded resolve leaves the dynamic argument site counted while the source read stays undeclared', (t) => {
  const reader = v19Reader(V19_SEAM, ['S.__require.resolve = () => "";', 'module.exports.dyn = (id) => S.__require(id);']);
  const root = v19World({ reader });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('resolve-overwrite');
  t.after(() => fs.rmSync(cachePath, { force: true }));

  const graph = v19Graph(root, cachePath);
  assert.deepEqual(v19ReadTargets(graph, V19_READER), [], 'a mutated resolve is not the entry require.resolve');
  assert.ok(!v19RequireTargets(graph, V19_READER).includes(V19_TARGET), 'and invents no entry-anchored require edge');
  assert.deepEqual(v19Undeclared(graph, V19_READER), [V19_SEAM_SITE], 'the source read stays undeclared');
  assert.equal(graph.dynamicCounts.get(V19_READER), 1, 'the v18 dynamic argument site is still counted');
});

// v19: the resolve-slot guard covers the WHOLE owned family, so a SIBLING fragment's
// mutation leaves this family's reads unproven even though the reading fragment is clean -- and, being a
// read-only flag, it must not silence the sibling's own dynamic argument site either.
test('(v19) a sibling fragment that overwrites the forwarded resolve leaves the read unproven family-wide', (t) => {
  const entry = ["const S = require('./parts/state');", 'S.__module = module; S.__require = require;',
    "require('./parts/01-reader');", "require('./parts/02-sibling');", ''].join('\n');
  const sibling = ["const S = require('./state');", 'S.__require.resolve = () => "";',
    'module.exports = (id) => S.__require(id);', ''].join('\n');
  const root = v19World({ entry, extra: { [V19_SIBLING]: sibling },
    manifest: v19Manifest({ files: [V19_ENTRY, V19_STATE, V19_READER, V19_SIBLING] }) });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('sibling');
  t.after(() => fs.rmSync(cachePath, { force: true }));

  const graph = v19Graph(root, cachePath);
  assert.deepEqual(v19ReadTargets(graph, V19_READER), [], 'a family-wide resolve mutation leaves the read unproven');
  assert.ok(!v19RequireTargets(graph, V19_READER).includes(V19_TARGET), 'and invents no entry-anchored require edge');
  assert.ok(!v19ReadTargets(graph, V19_READER).includes(V19_DECOY), 'nor a fragment-relative decoy edge');
  assert.deepEqual(v19Undeclared(graph, V19_READER), [V19_SEAM_SITE], 'the site stays undeclared');
  assert.equal(graph.dynamicCounts.get(V19_SIBLING), 1, 'the sibling keeps its own dynamic argument site');
});

test('(v19) one line, one spelling, two occurrences: the proved read is an edge and its shadowed twin stays undeclared', (t) => {
  const { parseFile } = require('../tools/test-impact-graph');
  const reader = ["const S = require('./state');", "const fs = require('node:fs');",
    `module.exports = { valid: fs.readFileSync(${V19_SEAM}, 'utf8'), shadowed: (S => fs.readFileSync(${V19_SEAM}, 'utf8'))(null) };`, ''].join('\n');
  assert.equal(reader.split('\n')[2].split(V19_SEAM).length - 1, 2, 'the fixture spells the seam twice on line 3');
  assert.equal(parseFile(V19_READER, reader).undeclaredSourceReads.length, 2, 'the raw parse records both occurrences');
  const root = v19World({ reader });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('multiplicity');
  t.after(() => fs.rmSync(cachePath, { force: true }));

  const graph = v19Graph(root, cachePath);
  assert.deepEqual(v19ReadTargets(graph, V19_READER), [V19_TARGET], 'the proved occurrence is an edge');
  assert.ok(!v19ReadTargets(graph, V19_READER).includes(V19_DECOY));
  assert.deepEqual(v19Undeclared(graph, V19_READER), [V19_SEAM_SITE], 'exactly one occurrence is consumed: the shadowed twin stays visible');
});

test('(v19) an unrelated undeclared source read of the proved fragment is preserved', (t) => {
  const other = "module.exports.other = () => fs.readFileSync(someFixtureHelper('../workers/elsewhere.js'), 'utf8');";
  const reader = v19Reader(V19_SEAM, [other]);
  const root = v19World({ reader });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('unrelated');
  t.after(() => fs.rmSync(cachePath, { force: true }));

  const graph = v19Graph(root, cachePath);
  assert.deepEqual(v19ReadTargets(graph, V19_READER), [V19_TARGET], 'the proved seam is still an edge');
  assert.ok(!v19ReadTargets(graph, V19_READER).includes(V19_DECOY));
  assert.deepEqual(v19Undeclared(graph, V19_READER), [{ line: 4, text: "someFixtureHelper('../workers/elsewhere.js')" }],
    'the unrelated site is untouched');
});

test('(v19) an ordinary bare require.resolve read keeps its parser-time file-relative require and read edges', (t) => {
  const { parseFile } = require('../tools/test-impact-graph');
  const reader = ["const S = require('./state');", "const fs = require('node:fs');",
    "module.exports = () => fs.readFileSync(require.resolve('./tool.js'), 'utf8');", ''].join('\n');
  const parsed = parseFile(V19_READER, reader);
  assert.deepEqual(parsed.edges, ['./state', 'node:fs', './tool.js'], 'a bare require.resolve keeps its parser-time require edge');
  assert.deepEqual(parsed.readEdges, ['./tool.js'], 'and its read edge');
  assert.deepEqual(parsed.undeclaredSourceReads, []);

  const root = v19World({ reader, extra: { 'app/parts/tool.js': 'module.exports = "sibling";\n' } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cachePath = v19CachePath('bare');
  t.after(() => fs.rmSync(cachePath, { force: true }));

  const graph = v19Graph(root, cachePath);
  assert.ok(v19RequireTargets(graph, V19_READER).includes('app/parts/tool.js'), 'resolved against the FILE, as before');
  assert.ok(v19ReadTargets(graph, V19_READER).includes('app/parts/tool.js'));
  assert.ok(!v19RequireTargets(graph, V19_READER).includes(V19_TARGET), 'a bare require.resolve is not the forwarded seam');
  assert.deepEqual(v19Undeclared(graph, V19_READER), []);
});

// Source reads in the input digest (flowed back from the public repo's copy of
// test-result-cache.test.js): a split entry's sections and the test-fs preload are digest inputs.
const { digestForTest } = require('../tools/test-input-digest');
// The digest MODEL's fileTimeoutMs input is the tier policy's own number (a hashed model field,
// not a runtime guard of this file).
const { TIER_FILE_TIMEOUT_MS } = require('../tools/lib-test-env');

test('a source-read of a split entry also tracks every section file, and the test-fs preload is toolchain identity', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-input-digest-a4-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const graph = {
    edges: new Map([
      ['tests/read-source.test.js', new Set()],
    ]),
    readEdges: new Map([
      ['tests/read-source.test.js', new Set(['public/entry.js'])],
    ]),
  };
  const entryText = "const a = 1;\n// @a4-moved part -> entry/part.js\n";
  const readText = (rel) => (rel === 'public/entry.js' ? entryText : '');
  const blobs = new Map([
    ['tests/read-source.test.js', 'test-v1'],
    ['public/entry.js', 'entry-v1'],
    ['public/entry/part.js', 'section-v1'],
    ['tools/lib/a4-test-fs.js', 'fs-v1'],
    ['tools/lib/a4-virtual.js', 'virtual-v1'],
  ]);
  const digest = () => digestForTest('tests/read-source.test.js', {
    graph, rootDir: root, tier: 'unit', fileTimeoutMs: TIER_FILE_TIMEOUT_MS.unit, resourceClass: ['pure'], component: 'root',
    blobShaOf: blobs, readText, assetDigestFor: () => 'fixed-unit-asset-digest',
  });
  const before = digest();
  assert.deepEqual(before.manifest.filter(([kind]) => kind === 'source-read').map((r) => r[1]), ['public/entry.js', 'public/entry/part.js']);
  blobs.set('public/entry/part.js', 'section-v2');
  assert.notEqual(digest().digest, before.digest, 'editing a section file must invalidate the cached PASS');
  blobs.set('public/entry/part.js', 'section-v1');
  blobs.set('tools/lib/a4-test-fs.js', 'fs-v2');
  assert.notEqual(digest().digest, before.digest, 'editing the test-fs preload must invalidate');
  blobs.set('tools/lib/a4-test-fs.js', 'fs-v1');
  blobs.set('tools/lib/a4-virtual.js', 'virtual-v2');
  assert.notEqual(digest().digest, before.digest, 'editing the virtual-source lib must invalidate');
});
