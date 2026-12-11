'use strict';
// @test-inputs: ../tools/split-file/retarget-tests.js ../tools/logical-source.js ../packages/ctm/tests/helpers/source-slice.js ../tools/logical-source/

// A split test file is loaded by a shared `<name>.test.js` entry, and its emitted fragments spell their
// lexical `__dirname`/`__filename` through the split state object the loader fills in
// (`S.__dirname = __dirname; S.__filename = __filename;`). Those values describe the LOGICAL entry, so
// the retarget pass has to resolve `S.__dirname`/`S.__filename` to it -- otherwise the rewrite silently
// misses every fragment site and the fragment keeps reading the thin loader instead of the program.
//
// The manifest under lint/split-manifests/ is the only evidence that a file is such a fragment; outside
// one the same spelling is an ordinary object property and must stay unresolved. Every case runs in a
// temp directory; nothing is written into the worktree.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');

const { findSites, rewriteSource, runRetargetTests, logicalAnchors } = require('../tools/split-file/retarget-tests');
// The lint the produced expression has to survive: a rewritten test that spells this repository's
// layout in a string literal is exactly what it fails on, and the 57-file sweep must pass it
// with no new baseline allowance.
const { scanFile } = require('../tools/layout-literal-lint');

const ENTRY = 'packages/ctm/server.js';
const LOADER = 'packages/ctm/tests/frag.test.js';
const STATE = 'packages/ctm/tests/frag.test/state.js';
const FRAGMENT = 'packages/ctm/tests/frag.test/init/01.js';
const PLAIN = 'packages/ctm/tests/plain.test/init/01.js';
const MANIFEST_REL = 'lint/split-manifests/packages-ctm-tests-frag.test.js.json';
const logicalSourcePath = require.resolve('../packages/ctm/tests/helpers/source-slice.js');
const HELPER = path.relative(path.resolve(__dirname, '..'), logicalSourcePath).split(path.sep).join('/');

// `S.__dirname` is the LOGICAL entry directory and `S.__filename` the logical entry file; the fragment
// therefore reads the very bytes the pre-split test read.
const FRAGMENT_SOURCE = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const S = require('../state');",
  '',
  "S.serverSource = fs.readFileSync(path.join(S.__dirname, '..', 'server.js'), 'utf8');",
  "S.entrySource = fs.readFileSync(path.resolve(S.__filename), 'utf8');",
  "S.fixture = fs.readFileSync(path.join(S.__dirname, 'fixtures', 'row.json'), 'utf8');",
  '',
].join('\n');

// The same reads with no manifest naming the file: nothing here is a fragment, so `S.__dirname` is a
// property of some object and the entry read must be reported, never rewritten.
const PLAIN_SOURCE = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  '',
  "const serverSource = fs.readFileSync(path.join(S.__dirname, '..', 'server.js'), 'utf8');",
  '',
].join('\n');

function write(root, rel, text) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

function tempRoot(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'retarget-fragments-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function manifestJson(overrides = {}) {
  return `${JSON.stringify({
    version: 1, entry: LOADER, kind: 'node-test-shared', planSha256: 'c'.repeat(64),
    state: STATE, files: [LOADER, STATE, FRAGMENT], ...overrides,
  }, null, 2)}\n`;
}

// The tree the real pass runs against: the split entry (a loader-sized file), its emitted test loader,
// state object and one fragment, plus the source-slice helper the replacement requires.
function fragmentTree(t, { manifest = manifestJson(), fragmentSource = FRAGMENT_SOURCE, plainSource = null } = {}) {
  const root = tempRoot(t);
  write(root, ENTRY, "module.exports = { boot() { return 1; } };\n");
  write(root, LOADER, [
    "'use strict';",
    "const S = require('./frag.test/state');",
    "S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;",
    "require('./frag.test/init/01');",
    '',
  ].join('\n'));
  write(root, STATE, "module.exports = Object.create(null);\n");
  write(root, FRAGMENT, fragmentSource);
  write(root, HELPER, "module.exports = { readLogicalSource: () => '' };\n");
  if (manifest !== null) write(root, MANIFEST_REL, manifest);
  if (plainSource !== null) write(root, PLAIN, plainSource);
  return root;
}

test('a manifest-listed fragment resolves S.__dirname / S.__filename to the LOGICAL entry', (t) => {
  const root = fragmentTree(t);
  const anchors = logicalAnchors(root);
  assert.deepEqual([...anchors.keys()].sort(),
    [LOADER, FRAGMENT, STATE].sort(), 'every emitted file of the split is a fragment');
  assert.equal(anchors.get(FRAGMENT).dir, path.dirname(path.join(root, LOADER)), 'S.__dirname is the logical entry directory');
  assert.equal(anchors.get(FRAGMENT).file, path.join(root, LOADER), 'S.__filename is the logical entry file');

  const found = findSites(FRAGMENT_SOURCE, root, FRAGMENT, ENTRY, anchors);
  assert.equal(found.sites.length, 1, 'only the entry read is a site for this entry');
  assert.equal(found.sites[0].text, "path.join(S.__dirname, '..', 'server.js')");
  assert.deepEqual(found.skipped, [], 'the fixture read resolves too (to tests/frag.test/fixtures/row.json), it is just not this entry');
});

test('the replacement requires the helper relative to the fragment REAL directory, not the logical entry', (t) => {
  const root = fragmentTree(t);
  const found = findSites(FRAGMENT_SOURCE, root, FRAGMENT, ENTRY);
  const rewritten = rewriteSource(FRAGMENT_SOURCE, FRAGMENT, ENTRY, found.sites);
  assert.ok(
    rewritten.includes("require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'server.js')))"),
    `the fragment keeps a resolvable specifier (got: ${rewritten.split('\n').find((line) => line.includes('readLogicalSource'))})`);
  const specifier = /require\('([^']+)'\)\.readLogicalSource/.exec(rewritten)[1];
 // Resolved the way Node resolves a relative specifier (from the requiring file's own directory, `.js`
 // appended), without a computed require() -- the dynamic-require lint keeps those out of test files.
  const resolved = `${path.resolve(path.dirname(path.join(root, FRAGMENT)), specifier)}.js`;
  assert.equal(resolved, path.join(root, HELPER), 'the specifier names the helper from the fragment directory');
  assert.ok(fs.existsSync(resolved), 'and the helper file is really there');
  assert.ok(!rewritten.includes('@test-inputs:'), 'the pass adds no header token of its own');
  assert.ok(rewritten.includes("path.join(S.__dirname, 'fixtures', 'row.json')"), 'a non-entry read is left byte-identical');
});

// The 57-file draft batch this pass produced spelled the entry as a literal (`...readLogicalSource(
// '<project>/<file>')`), which is 72 new layout literals in test files -- the lint's own definition
// of a red commit. The site's own expression is what the rewrite has to keep.
test('the replacement keeps the site\'s own expression bytes inside a portable resolve', (t) => {
  const root = fragmentTree(t);
  const found = findSites(FRAGMENT_SOURCE, root, FRAGMENT, ENTRY);
  assert.equal(found.sites.length, 1, 'the entry read');
  const rewritten = rewriteSource(FRAGMENT_SOURCE, FRAGMENT, ENTRY, found.sites);
  const line = rewritten.split('\n').find((entry) => entry.includes('readLogicalSource'));
  assert.equal(line,
    "S.serverSource = require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'server.js')));",
    'the site keeps its own bytes and bindings inside the resolve');
  assert.deepEqual(scanFile(FRAGMENT, line), [], 'the produced read carries no layout literal');
  assert.equal((rewritten.match(/readFileSync/g) || []).length, 2,
    'only the entry read was spliced; the fragment\'s other two reads are left alone');
});

test('S.__filename is resolved for the split that emits the fragment, not only for the server entry', (t) => {
  const root = fragmentTree(t);
  const found = findSites(FRAGMENT_SOURCE, root, FRAGMENT, LOADER);
  assert.equal(found.sites.length, 1, 'the fragment reads its logical entry file through S.__filename');
  assert.equal(found.sites[0].text, 'path.resolve(S.__filename)');
});

test('outside a manifest-listed fragment S.__dirname stays unresolved and is reported as skipped', (t) => {
  const root = fragmentTree(t, { manifest: null, plainSource: PLAIN_SOURCE });
  const found = findSites(PLAIN_SOURCE, root, PLAIN, ENTRY);
  assert.deepEqual(found.sites, [], 'an ordinary object property is never rewritten');
  assert.equal(found.skipped.length, 1);
  assert.equal(found.skipped[0].reason, 'unresolvable path expression');
});

test('a split of another kind (a cjs module, not a shared test entry) does not grant the seam', (t) => {
  const root = fragmentTree(t, { manifest: manifestJson({ kind: 'cjs' }), plainSource: PLAIN_SOURCE });
  assert.deepEqual([...logicalAnchors(root).keys()], [], 'a cjs manifest names no fragment');
  assert.deepEqual(findSites(PLAIN_SOURCE, root, PLAIN, ENTRY).sites, [], 'and the spelling stays unresolved');
});

test('runRetargetTests rewrites the fragment site and keeps its skipped tail', (t) => {
  const root = fragmentTree(t, { plainSource: PLAIN_SOURCE });
  const result = runRetargetTests(['--entry', ENTRY], { root });
  assert.equal(result.code, 0);
  assert.equal(result.sites, 1, 'the fragment\'s entry read');
  assert.deepEqual(result.skipped.map((entry) => entry.file), [PLAIN], 'only the non-fragment read is skipped');

  const fragmentText = fs.readFileSync(path.join(root, FRAGMENT), 'utf8');
  assert.equal(fragmentText.replace(/^.*readLogicalSource.*$/m, '<read>'),
    FRAGMENT_SOURCE.replace(/^.*path\.join\(S\.__dirname, '\.\.', 'server\.js'\).*$/m, '<read>'),
    'only the read expression changed');
  assert.ok(fragmentText.includes("readLogicalSource(require('node:path').resolve(path.join(S.__dirname, '..', 'server.js')))"));
});

// Execute the original and rewritten read with Node's real filesystem and the public logical
// reader. The fixture's helper supplies its root; it does not substitute the reader's behavior.
function readFixture(t, fragment) {
  const root = fragmentTree(t);
  const rel = fragment ? FRAGMENT : path.posix.join(path.posix.dirname(LOADER), 'raw.test.js');
  const dir = path.dirname(path.join(root, LOADER));
  write(root, STATE, `module.exports = ${JSON.stringify({ __dirname: dir, __filename: path.join(root, LOADER) })};`);
  write(root, HELPER, `const reader = require(${JSON.stringify(logicalSourcePath)});
module.exports.readLogicalSource = file => reader.readLogicalSource(file, { root: ${JSON.stringify(root)} });
`);
  write(root, ENTRY, '// non-ASCII: café 🌲\nmodule.exports = 42;\n');
  const expression = `path.join(${fragment ? 'S.' : ''}__dirname, '..', 'server.js')`;
  const source = suffix => [
    "const fs = require('node:fs');", "const path = require('node:path');",
    ...(fragment ? ["const S = require('../state');"] : []),
    `module.exports = fs.readFileSync(${expression}${suffix});`,
  ].join('\n');
  const execute = text => {
    const module = { exports: {} };
    runInNewContext(text, { module, require: createRequire(path.join(root, rel)),
      __dirname: path.dirname(path.join(root, rel)), Buffer });
    return module.exports;
  };
  return { root, rel, source, execute };
}

for (const fragment of [false, true]) {
  test(`retarget preserves Node Buffer reads in ${fragment ? 'manifest fragments' : 'raw tests'}`, t => {
    const fixture = readFixture(t, fragment);
    for (const suffix of ['', ', null', ', {}', ', { encoding: null }']) {
      const source = fixture.source(suffix);
      const before = fixture.execute(source);
      assert.ok(Buffer.isBuffer(before), `Node's original default read is Buffer: ${suffix}`);
      const found = findSites(source, fixture.root, fixture.rel, ENTRY);
      assert.equal(found.sites.length, 1);
      assert.deepEqual(found.skipped, []);
      const after = fixture.execute(rewriteSource(source, fixture.rel, ENTRY, found.sites));
      assert.ok(Buffer.isBuffer(after), `rewritten default read must remain Buffer: ${suffix}`);
      assert.deepEqual(after, before, 'preserve UTF-8 bytes, including multibyte source text');
    }
  });
}

test('retarget keeps explicit UTF-8 strings and the existing wrapper spelling', t => {
  const fixture = readFixture(t, false);
  for (const suffix of [", 'utf8'", ", 'utf-8'", ", { encoding: 'utf8' }"]) {
    const source = fixture.source(suffix);
    const found = findSites(source, fixture.root, fixture.rel, ENTRY);
    assert.equal(found.sites.length, 1);
    const rewritten = rewriteSource(source, fixture.rel, ENTRY, found.sites);
    assert.equal(fixture.execute(rewritten), fixture.execute(source));
    assert.equal(typeof fixture.execute(rewritten), 'string');
    assert.equal(rewritten.split('\n').at(-1),
      "module.exports = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'server.js')));");
  }
});

test('unproved encoding or options are reported unresolved and left byte-identical', t => {
  const fixture = readFixture(t, false);
  for (const suffix of [", 'hex'", ", encoding", ', options', ", { encoding: unknown }",
    ", { encoding: 'utf8', flag: 'w' }", ", { ...options }", ", { ['encoding']: 'utf8' }",
    ", { encoding: 'utf8', encoding: null }", ", 'utf8', sideEffect()"] ) {
    const source = fixture.source(suffix);
    const found = findSites(source, fixture.root, fixture.rel, ENTRY);
    assert.deepEqual(found.sites, [], `no guess for ${suffix}`);
    assert.equal(found.skipped.length, 1);
    assert.equal(found.skipped[0].reason, 'unproved readFileSync encoding/options');
    assert.equal(rewriteSource(source, fixture.rel, ENTRY, found.sites), source);
  }
});
