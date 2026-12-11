'use strict';
// @test-inputs: ../tools/test-reach-lint.js

// This file tests ONLY the split-family-collapsing fix added to tools/test-reach-lint.js: a
// materialized A4 split (tools/split-section.js, docs/contributing/split-files.md) turns one
// logical module into N graph nodes (an entry.js plus part-NN.js / handlers-X.js / helpers-X.js /
// methods-X.js / init/NN.js / parts/NN-*.js files), and a tree that materializes a split
// differently from another tree (more or fewer part files, or none at all) must not therefore
// count a different number of hubs, closure files or cycle members for the SAME logical module.
// The general coverage of computeReach/checkCeilings/closureFailureLines/reportLines/the CLI
// against the real tree already lives in tests/file-size-lint.test.js (the reach ratchet);
// this file does not duplicate it.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const reachLint = require('../tools/test-reach-lint.js');

// fixture(pairs, testFiles) -> the same injected graph shape tests/file-size-lint.test.js uses:
// `pairs` are [from, to] import edges, `testFiles` are the nodes the isTest predicate accepts.
function fixture(pairs, testFiles = []) {
  const edges = new Map();
  const nodes = new Set();
  for (const [from, to] of pairs) {
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
    nodes.add(from);
    nodes.add(to);
  }
  const testSet = new Set(testFiles);
  for (const file of testSet) nodes.add(file);
  return { nodes: [...nodes], edges, isTest: (file) => testSet.has(file) };
}

describe('splitFamilyRootOf: naming a materialized A4 split part back to its entry', () => {
  test('depth 1: part-NN.js, handlers-X.js, helpers-X.js, methods-X.js, state.js share a directory named after the entry', () => {
    const nodeSet = new Set(['packages/shared/plugin-host/index.js', 'packages/shared/plugin-host/index/state.js', 'shared/other.js']);
    const isTest = () => false;
    assert.equal(reachLint.splitFamilyRootOf('packages/shared/plugin-host/index/state.js', nodeSet, isTest), 'packages/shared/plugin-host/index.js');
    // A file that is not inside an entry-named directory is its own root.
    assert.equal(reachLint.splitFamilyRootOf('shared/other.js', nodeSet, isTest), 'shared/other.js');
    assert.equal(reachLint.splitFamilyRootOf('packages/shared/plugin-host/index.js', nodeSet, isTest), 'packages/shared/plugin-host/index.js', 'the entry is its own root');
  });

  test('depth 2: an extra init/ or parts/ directory nests one level under the entry-named directory', () => {
    const nodeSet = new Set([
      'packages/shared/plugin-host/index.js',
      'packages/shared/plugin-host/index/init/01.js',
      'packages/shared/plugin-host/index/parts/01-plugin-error.js',
    ]);
    const isTest = () => false;
    assert.equal(reachLint.splitFamilyRootOf('packages/shared/plugin-host/index/init/01.js', nodeSet, isTest), 'packages/shared/plugin-host/index.js');
    assert.equal(reachLint.splitFamilyRootOf('packages/shared/plugin-host/index/parts/01-plugin-error.js', nodeSet, isTest), 'packages/shared/plugin-host/index.js');
  });

  test('a directory that merely shares a name with an unrelated file, with no entry at the matching path, is not folded', () => {
    const nodeSet = new Set(['lib/handlers-a.js', 'lib/unrelated.js']);
    const isTest = () => false;
    // No 'lib/handlers.js' entry exists, so handlers-a.js is not a split part of anything.
    assert.equal(reachLint.splitFamilyRootOf('lib/handlers-a.js', nodeSet, isTest), 'lib/handlers-a.js');
  });

  test('a test file is never folded, even if it happens to sit under an entry-named directory', () => {
    const nodeSet = new Set(['packages/shared/plugin-host/index.js', 'packages/shared/plugin-host/index/odd.test.js']);
    const isTest = (file) => file.endsWith('.test.js');
    assert.equal(reachLint.splitFamilyRootOf('packages/shared/plugin-host/index/odd.test.js', nodeSet, isTest), 'packages/shared/plugin-host/index/odd.test.js');
  });

  test('a file with no directory separator, or whose ancestor chain runs out within the depth cap, is its own root', () => {
    const nodeSet = new Set(['a.js']);
    const isTest = () => false;
    assert.equal(reachLint.splitFamilyRootOf('a.js', nodeSet, isTest), 'a.js');
  });
});

describe('buildCanonicalFile / foldClosureByFamily: the pure folding helpers computeReach uses', () => {
  test('buildCanonicalFile closes over the graph\'s own node set, so it folds only names that graph actually has', () => {
    const graph = fixture([['entry.js', 'entry/part-01.js'], ['entry/part-01.js', 'leaf.js']]);
    const canonicalFile = reachLint.buildCanonicalFile(graph);
    assert.equal(canonicalFile('entry/part-01.js'), 'entry.js');
    assert.equal(canonicalFile('leaf.js'), 'leaf.js');
    // A path that is not even a node in this graph still resolves (no throw), since the function
    // only consults the node set, never requires the input to already be a member of it.
    assert.equal(canonicalFile('entry/part-02.js'), 'entry.js');
  });

  test('foldClosureByFamily dedupes a raw sorted closure by family, keeping the entry\'s own importer', () => {
    const canonicalFile = (file) => (file.startsWith('entry/') ? 'entry.js' : file);
    const raw = {
      files: ['db.js', 'entry.js', 'entry/part-01.js', 'entry/part-02.js', 'other.js'],
      importerOf: new Map([
        ['entry.js', 'db.js'],
        ['entry/part-01.js', 'entry.js'],
        ['entry/part-02.js', 'entry.js'],
        ['other.js', 'db.js'],
      ]),
    };
    const folded = reachLint.foldClosureByFamily(raw, canonicalFile);
    assert.deepEqual(folded.files, ['db.js', 'entry.js', 'other.js'], 'the two parts collapse into their entry, once');
    assert.equal(folded.importerOf.get('entry.js'), 'db.js', 'the entry keeps its own importer, not a part\'s');
    assert.equal(folded.importerOf.get('other.js'), 'db.js');
  });

  test('foldClosureByFamily prefers the entry\'s own importer even when a part sorts before the entry', () => {
    // Sorted order always puts "entry.js" before "entry/part-01.js" ('.' < '/'), but this proves
    // the override branch itself: if a part were encountered first, the entry's importer still wins.
    const canonicalFile = (file) => (file === 'entry/part-01.js' ? 'entry.js' : file);
    const raw = {
      files: ['entry/part-01.js', 'entry.js'],
      importerOf: new Map([
        ['entry/part-01.js', 'other-importer.js'],
        ['entry.js', 'real-importer.js'],
      ]),
    };
    const folded = reachLint.foldClosureByFamily(raw, canonicalFile);
    assert.deepEqual(folded.files, ['entry.js']);
    assert.equal(folded.importerOf.get('entry.js'), 'real-importer.js');
  });
});

describe('reverseReach + computeReach: a materialized split family counts as the one logical module it is', () => {
  test('hubFilesOver25Pct folds a test\'s reach of ANY split part into one hit for the family', () => {
    const tests = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js'];
    // entry.js has no direct test importers of its own -- every test reaches it only through one
    // of its two split parts, each reached by a disjoint pair of tests. Un-collapsed, neither part
    // crosses the 25% (>1 of 4) threshold alone (each is reached by exactly 2 of 4 == 50%... so
    // pick counts that individually sit at exactly the boundary and combined clear it decisively):
    // part-01 is reached by 1 test (25%, not over), part-02 by 1 different test (25%, not over) --
    // neither is a hub on its own, but the family (entry.js) is reached by the union, 2 of 4 (50%).
    const graph = fixture([
      ['tests/a.test.js', 'entry/part-01.js'],
      ['tests/b.test.js', 'entry/part-02.js'],
      ['entry/part-01.js', 'leaf.js'],
      ['entry.js', 'entry/part-01.js'],
      ['entry.js', 'entry/part-02.js'],
    ], tests);
    const result = reachLint.computeReach(graph);
    assert.equal(result.testFiles, 4);
    assert.deepEqual(result.hubs.map((hub) => hub.file), ['entry.js'], 'the family is one hub, named by its entry');
    assert.equal(result.hubs[0].reach, 2, 'the union of the two parts\' distinct tests, not their sum');
    assert.equal(result.hubs[0].pct, 50);
    // leaf.js is reached by only 1 of 4 tests (25%, not strictly over) and is never folded (it is
    // not inside an entry-named directory).
    assert.equal(result.reachByFile.get('leaf.js'), 1);
  });

  test('a module split into N files is not double- or under-counted relative to the same module kept whole', () => {
    const tests = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'];
    const whole = reachLint.computeReach(fixture([
      ['tests/a.test.js', 'hub.js'],
      ['tests/b.test.js', 'hub.js'],
    ], tests));
    const split = reachLint.computeReach(fixture([
      ['tests/a.test.js', 'hub/part-01.js'],
      ['tests/b.test.js', 'hub/part-02.js'],
      ['hub.js', 'hub/part-01.js'],
      ['hub.js', 'hub/part-02.js'],
    ], tests));
    assert.deepEqual(whole.hubs.map((h) => h.reach), split.hubs.map((h) => h.reach), 'same reach, whichever tree happens to split the file');
    assert.deepEqual(whole.hubs.map((h) => h.file), ['hub.js']);
    assert.deepEqual(split.hubs.map((h) => h.file), ['hub.js'], 'reported by the entry\'s own name, not a part\'s');
  });
});

describe('dbForwardClosure: a split family in the closure counts as one file, and attribution still works', () => {
  test('db.js reaching only split parts of one entry counts the closure as 1 entry, not N parts', () => {
    const result = reachLint.computeReach(fixture([
      [reachLint.DB_FILE, 'importer.js'],
      ['importer.js', 'entry.js'],
      ['entry.js', 'entry/part-01.js'],
      ['entry.js', 'entry/part-02.js'],
      ['entry.js', 'entry/part-03.js'],
    ]));
    // db.js + importer.js + entry.js (the 3 parts fold into the one entry).
    assert.equal(result.dbForwardClosure, 3);
    assert.deepEqual(result.dbClosureFiles, [reachLint.DB_FILE, 'entry.js', 'importer.js']);
    assert.equal(result.dbClosurePaths.get('entry.js'), 'importer.js');
  });

  test('still attributes a changed split-part file to the edge that pulled its family in', () => {
    const ceilings = { hubFilesOver25Pct: 1, dbForwardClosure: 3, largestCycle: 1 };
    const before = reachLint.computeReach(fixture([
      [reachLint.DB_FILE, 'importer.js'],
      ['importer.js', 'existing.js'],
    ]));
    assert.deepEqual(reachLint.checkCeilings(before, ceilings).failures, []);

    // The change adds an edge from importer.js into a (freshly split) new family.
    const after = reachLint.computeReach(fixture([
      [reachLint.DB_FILE, 'importer.js'],
      ['importer.js', 'existing.js'],
      ['importer.js', 'newentry.js'],
      ['newentry.js', 'newentry/part-01.js'],
      ['newentry.js', 'newentry/part-02.js'],
    ]));
    // db.js + importer.js + existing.js + newentry.js (its two parts fold into it) = 4.
    assert.equal(after.dbForwardClosure, 4);
    const checked = reachLint.checkCeilings(after, ceilings, { changedFiles: ['importer.js'] });
    assert.equal(checked.ok, false);
    assert.ok(
      checked.failures.some((line) => line === '  importer.js -> newentry.js'),
      `the failure names the entry the change pulled in, not its parts:\n${checked.failures.join('\n')}`,
    );
    assert.ok(!checked.failures.some((line) => /part-0/.test(line)), checked.failures.join('\n'));
  });

  test('a changed split-part file (the path git actually names) still excludes its family\'s out-edges', () => {
    // The db.js closure reaches sub.js ONLY through entry.js's split part; if the part that
    // changed is not recognised as the same family as the entry, closureWithout would not drop
    // this edge and the file would wrongly look unattributed to the change.
    const result = reachLint.computeReach(fixture([
      [reachLint.DB_FILE, 'entry.js'],
      ['entry.js', 'entry/part-01.js'],
      ['entry/part-01.js', 'sub.js'],
    ]));
    assert.equal(result.dbForwardClosure, 3, 'db.js + entry.js + sub.js (the part folds into entry.js)');
    const checked = reachLint.checkCeilings(result, { hubFilesOver25Pct: 1, dbForwardClosure: 2, largestCycle: 1 }, { changedFiles: ['entry/part-01.js'] });
    assert.ok(checked.failures.some((line) => line.includes('1 of 2 closure file(s) attributed to 1 changed file(s)')), checked.failures.join('\n'));
    assert.ok(checked.failures.some((line) => line === '  entry.js -> sub.js'), checked.failures.join('\n'));
  });
});

describe('largestCycle: a split family\'s own internal edges are not themselves a cycle', () => {
  test('an entry requiring its own parts, with no other cycle, reports no cycle at all', () => {
    const result = reachLint.computeReach(fixture([
      ['entry.js', 'entry/part-01.js'],
      ['entry.js', 'entry/part-02.js'],
      ['entry/part-01.js', 'leaf.js'],
    ]));
    assert.equal(result.largestCycle, 0, 'one logical module referencing its own split parts is not a cycle');
    assert.deepEqual(result.cycleMembers, []);
  });

  test('a genuine cycle through two DIFFERENT families is still found and sized by distinct families', () => {
    const result = reachLint.computeReach(fixture([
      ['a.js', 'a/part-01.js'],
      ['a/part-01.js', 'b.js'],
      ['b.js', 'b/part-01.js'],
      ['b/part-01.js', 'a.js'],
    ]));
    // a.js and b.js are two distinct families in a real cycle (a -> b -> a through their parts).
    assert.equal(result.largestCycle, 2);
    assert.deepEqual(result.cycleMembers, ['a.js', 'b.js']);
  });

  test('a strongly connected component entirely confined to one family\'s raw files is not reported as a cycle', () => {
    // Pathological but possible: a part that calls back into another part of the SAME entry,
    // with no file outside the family involved at all. By raw file count this SCC has 2 members;
    // by distinct family it has 1, so it is not a cycle.
    const result = reachLint.computeReach(fixture([
      ['entry.js', 'entry/part-01.js'],
      ['entry/part-01.js', 'entry/part-02.js'],
      ['entry/part-02.js', 'entry.js'],
    ]));
    assert.equal(result.largestCycle, 0);
    assert.deepEqual(result.cycleMembers, []);
  });

  test('largestStronglyConnectedComponent prefers the SCC with more distinct families over the one with more raw files', () => {
    // SCC #1 (x, y) is two families genuinely cycling; SCC #2 is one family's entry plus 3 of its
    // own split parts (4 raw files, but 1 family) in a self-contained loop. By raw file count SCC
    // #2 (4) beats SCC #1 (2); by distinct families SCC #1 (2) beats SCC #2 (1), and that is the
    // one the fix must report.
    const graph = fixture([
      ['x.js', 'y.js'], ['y.js', 'x.js'],
      ['big.js', 'big/part-01.js'], ['big/part-01.js', 'big/part-02.js'],
      ['big/part-02.js', 'big/part-03.js'], ['big/part-03.js', 'big.js'],
    ]);
    const canonicalFile = reachLint.buildCanonicalFile(graph);
    const nodes = reachLint.graphNodes(graph).sort();
    const component = reachLint.largestStronglyConnectedComponent(graph, nodes, canonicalFile);
    assert.deepEqual([...new Set(component.map(canonicalFile))].sort(), ['x.js', 'y.js']);
  });

  test('with no canonicalFile argument, behaviour is identical to the original raw-file-count selection', () => {
    const graph = fixture([['a.js', 'b.js'], ['b.js', 'c.js'], ['c.js', 'a.js'], ['c.js', 'd.js'], ['d.js', 'e.js']]);
    const nodes = reachLint.graphNodes(graph).sort();
    assert.deepEqual(reachLint.largestStronglyConnectedComponent(graph, nodes), ['a.js', 'b.js', 'c.js']);
  });
});
