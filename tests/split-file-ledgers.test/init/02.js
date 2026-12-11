'use strict';
const S = require('../state');
const pwriteTree = require('../parts/01-write-tree');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// The CTM project directory of THIS tree (packages/ctm/ here, packages/ctm/ in the OSS export),
// read from the one layout table, so the fixture trees are spelled the way the tools under test read them.
const CTM = require('../../../tools/lib-repo-layout').projectDirs(path.resolve(S.__dirname, '..')).ctm;
const FRAGMENT_02_SITE = "test('mid renders', () => {});";
const FRAGMENT_03_TITLE = 'b renders';
const DYNAMIC_REQUIRES = 'tests/dynamic-requires.json';
const TERM = 'owner:user-a';
const FLY = 'hosted:example-app';



// ---------------------------------------------------------------------------------------------
// test ledgers
//
// A test split emits `<dir>/<base>.NN.test.js` fragments as SIBLINGS in the tier directory, so the
// fragment set is an explicit list (`plan.fragments` / `manifest.fragments`), never a
// `startsWith(context.layoutDir)` prefix — that prefix matches the whole tier, siblings included. The
// count and hygiene ledgers are the real ones under `<project>/lint/`, and the hygiene key is
// `<file>#<sha1(trimmed line).slice(0,10)>` (tools/test-hygiene-lint.js `keyOf`), which does not change
// when a line moves.
// ---------------------------------------------------------------------------------------------

S.TEST_ENTRY = `${CTM}/tests/widget.test.js`;
S.TEST_FRAGMENT_01 = `${CTM}/tests/widget.01.test.js`;
S.TEST_FRAGMENT_02 = `${CTM}/tests/widget.02.test.js`;
S.TEST_FRAGMENT_03 = `${CTM}/tests/widget.03.test.js`;
S.TEST_FRAGMENTS = [S.TEST_FRAGMENT_01, S.TEST_FRAGMENT_02, S.TEST_FRAGMENT_03];
S.TEST_OTHER = `${CTM}/tests/other.test.js`;
S.COUNT_LEDGER = `${CTM}/lint/test-file-count-baseline.json`;
S.HYGIENE_LEDGER = `${CTM}/lint/test-hygiene-baseline.json`;
S.FREEZE_LEDGER = `${CTM}/lint/file-size-freeze.json`;

S.FRAGMENT_01 = [
  "'use strict';",
  '',
  "const test = require('node:test');",
  '',
  "test('a renders', () => {});",
  '',
].join('\n');

// The hygiene site lives in fragment 02 only; the quarantine title in fragment 03 only.

S.FRAGMENT_02 = [
  "'use strict';",
  '',
  "const test = require('node:test');",
  '',
  '// fragment two',
  FRAGMENT_02_SITE,
  '',
].join('\n');


S.FRAGMENT_03 = [
  "'use strict';",
  '',
  "const test = require('node:test');",
  '',
  `test('${FRAGMENT_03_TITLE}', () => {});`,
  '',
].join('\n');

S.TEST_PLAN = {
  version: 1,
  kind: 'node-test',
  entry: S.TEST_ENTRY,
  date: '2026-11-02',
  fragments: S.TEST_FRAGMENTS.map((file) => ({ path: file })),
};

S.TEST_MANIFEST = {
  kind: 'node-test',
  entry: S.TEST_ENTRY,
  fragments: [...S.TEST_FRAGMENTS],
  files: [...S.TEST_FRAGMENTS],
};

test('the file-count ceiling follows the fragment count in the project\'s real ledger', () => {
 // 12 `*.test.js` under packages/ctm/tests after the split: the 3 fragments + other + 8 fillers
 // (the deleted entry is gone). The ceiling the tool writes is 10 + (3 - 1) = 12, so the count lint
 // passes.
  const fillers = {};
  for (let index = 1; index <= 8; index += 1) fillers[`${CTM}/tests/filler-${index}.test.js`] = "'use strict';\n";
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    ...fillers,
    [S.COUNT_LEDGER]: `${JSON.stringify({ ceilings: { tests: 10, 'tests-integration': 5 }, glob: '*.test.js' }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.deepEqual(result.manual, []);
    const ledger = JSON.parse(pwriteTree.readFile(repo, S.COUNT_LEDGER));
    assert.equal(ledger.ceilings.tests, 12);
    assert.equal(ledger.ceilings['tests-integration'], 5, 'only the entry\'s own tier moves');
    assert.deepEqual(Object.keys(ledger), ['ceilings', 'glob', 'reason-2026-11-02-split-widget'], 'the reason key is appended');
    assert.equal(
      ledger['reason-2026-11-02-split-widget'],
      'split tests/widget.test.js into 3 fragments (+2)',
    );

    const lint = S.spawnSync(process.execPath, [
      require('../../../packages/shared/repo-root').binScript('test-file-count-lint.js', S.ROOT, { root: S.ROOT }), '--config', path.join(repo, S.COUNT_LEDGER),
    ], { encoding: 'utf8', timeout: 120000 });
    assert.equal(lint.status, 0, `tools/test-file-count-lint.js failed:\n${lint.stdout}\n${lint.stderr}`);
    assert.match(lint.stdout, /\[test-file-count\] ok \(tests=12\/12/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('the fragment list, never the tier directory, decides the count delta', () => {
 // The manifest's `files` span the tier (a sibling and two other tests of the same directory). A
 // `startsWith(layoutDir)` count would read 6 - 1 = 5; the explicit fragment list says 3 - 1 = 2.
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [`${CTM}/tests/unrelated-a.test.js`]: "'use strict';\n",
    [`${CTM}/tests/unrelated-b.test.js`]: "'use strict';\n",
    [S.COUNT_LEDGER]: `${JSON.stringify({ ceilings: { tests: 10 }, glob: '*.test.js' }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo, {
      manifest: {
        ...S.TEST_MANIFEST,
        files: [S.TEST_OTHER, ...S.TEST_FRAGMENTS, `${CTM}/tests/unrelated-a.test.js`, `${CTM}/tests/unrelated-b.test.js`],
      },
    });
    assert.deepEqual(result.manual, []);
    assert.equal(JSON.parse(pwriteTree.readFile(repo, S.COUNT_LEDGER)).ceilings.tests, 12);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('the plan\'s fragment rows are the fallback source when the manifest carries none', () => {
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [S.COUNT_LEDGER]: `${JSON.stringify({ ceilings: { tests: 10 }, glob: '*.test.js' }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo, { manifest: { kind: 'node-test', files: [...S.TEST_FRAGMENTS] } });
    assert.deepEqual(result.manual, []);
    assert.equal(JSON.parse(pwriteTree.readFile(repo, S.COUNT_LEDGER)).ceilings.tests, 12);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a single-fragment (or fragment-less) plan raises no ceiling and appends no reason key', () => {
  const text = `${JSON.stringify({ ceilings: { tests: 10 }, glob: '*.test.js' }, null, 2)}\n`;
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({ [S.COUNT_LEDGER]: text }));
  try {
    const result = pwriteTree.runTestLedgers(repo, { manifest: { kind: 'node-test', files: [S.TEST_FRAGMENT_01], fragments: [S.TEST_FRAGMENT_01] } });
    assert.deepEqual(result.manual, []);
    assert.equal(pwriteTree.readFile(repo, S.COUNT_LEDGER), text, 'delta <= 0 is a no-op, not a write');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a hygiene row follows the fragment still holding its line, another file\'s row stays', () => {
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [S.HYGIENE_LEDGER]: `${JSON.stringify({
      'H-3': [pwriteTree.hygieneKey('tests/widget.test.js', FRAGMENT_02_SITE), 'tests/other.test.js#abc1234567'],
    }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.deepEqual(result.manual, []);
    const ledger = JSON.parse(pwriteTree.readFile(repo, S.HYGIENE_LEDGER));
    assert.deepEqual(ledger['H-3'], [
      pwriteTree.hygieneKey('tests/widget.02.test.js', FRAGMENT_02_SITE),
      'tests/other.test.js#abc1234567',
    ]);
    assert.equal(
      result.edits.find((edit) => edit.path === S.HYGIENE_LEDGER).action,
      'L-13 retarget 1 test-hygiene row(s)',
    );
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a hygiene row no fragment line matches is left alone and reported', () => {
  const stale = 'tests/widget.test.js#0000000000';
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [S.HYGIENE_LEDGER]: `${JSON.stringify({ 'H-3': [stale] }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.deepEqual(result.manual, [
      `L-13 ${S.HYGIENE_LEDGER}: no fragment line matches ${stale}; the row was left unchanged`,
    ]);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, S.HYGIENE_LEDGER))['H-3'], [stale]);
    assert.equal(result.edits.find((edit) => edit.path === S.HYGIENE_LEDGER), undefined, 'nothing was written');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('the freeze row of a deleted entry goes, the sibling row stays', () => {
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [S.FREEZE_LEDGER]: `${JSON.stringify({
      version: 1,
      files: { 'tests/widget.test.js': 2400, 'tests/other.test.js': 1600 },
    }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.deepEqual(result.manual, []);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, S.FREEZE_LEDGER)).files, { 'tests/other.test.js': 1600 });
    assert.equal(
      result.edits.find((edit) => edit.path === S.FREEZE_LEDGER).action,
      'L-3 freeze ledger: drop tests/widget.test.js',
    );
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a quarantine row follows the fragment holding its test, never a same-directory sibling', () => {
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [S.QUARANTINE]: `${JSON.stringify({
      entries: [
        {
          file: 'tests/widget.test.js', test: FRAGMENT_03_TITLE, evidence: 'fixture', owner: 'fixture', created: '2026-11-02', expires: '2026-12-02',
        },
        {
          file: 'tests/other.test.js', test: 'other renders', evidence: 'fixture', owner: 'fixture', created: '2026-11-02', expires: '2026-12-02',
        },
      ],
    }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.deepEqual(result.manual, []);
    const quarantine = JSON.parse(pwriteTree.readFile(repo, S.QUARANTINE));
    assert.equal(quarantine.entries[0].file, 'tests/widget.03.test.js');
    assert.equal(quarantine.entries[1].file, 'tests/other.test.js', 'a sibling in the same directory is never a fragment');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a sibling in the same directory that is not a fragment is never claimed by a quarantine row', () => {
 // The regression ledgers.js:962 guarded against: a `startsWith(context.layoutDir)` search over
 // `context.files` matches EVERY test of the tier, and would hand the row to whichever sibling
 // happens to be listed first and carries the same title text. Fragments are the explicit list.
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [S.TEST_OTHER]: ["'use strict';", '', `test('${FRAGMENT_03_TITLE}', () => {});`, ''].join('\n'),
    [S.QUARANTINE]: `${JSON.stringify({
      entries: [{
        file: 'tests/widget.test.js', test: FRAGMENT_03_TITLE, evidence: 'fixture', owner: 'fixture', created: '2026-11-02', expires: '2026-12-02',
      }],
    }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo, {
      manifest: { ...S.TEST_MANIFEST, files: [S.TEST_OTHER, ...S.TEST_FRAGMENTS] },
    });
    assert.deepEqual(result.manual, []);
    assert.equal(JSON.parse(pwriteTree.readFile(repo, S.QUARANTINE)).entries[0].file, 'tests/widget.03.test.js');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a quarantine row whose title no fragment holds is left alone', () => {
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [S.QUARANTINE]: `${JSON.stringify({
      entries: [{
        file: 'tests/widget.test.js', test: 'a title that moved nowhere', evidence: 'fixture', owner: 'fixture', created: '2026-11-02', expires: '2026-12-02',
      }],
    }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.deepEqual(result.manual, []);
    assert.equal(JSON.parse(pwriteTree.readFile(repo, S.QUARANTINE)).entries[0].file, 'tests/widget.test.js');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

// A real split failed the gate because tests/dynamic-requires.json still named the deleted
// entry (tools/test-impact-graph.js fails closed on a missing declared site) and
// release/capability-contracts.json ran it by literal path.
test('a dynamic-require site moves to every fragment that still holds a non-literal require', () => {
  const holder = "'use strict';\nconst test = require('node:test');\nconst path = require('node:path');\ntest('dyn', () => { require(path.join(__dirname, 'x')); });\n";
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    [S.TEST_FRAGMENT_02]: holder,
    'tests/dynamic-requires.json': `${JSON.stringify({ version: 1, sites: [
      { file: S.TEST_ENTRY, line: 0, kind: 'argument' },
      { file: `${CTM}/tests/other.test.js`, line: 0, kind: 'argument' },
    ] }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.deepEqual(result.manual, []);
    const sites = JSON.parse(pwriteTree.readFile(repo, 'tests/dynamic-requires.json')).sites;
    assert.deepEqual(sites, [
      { file: S.TEST_FRAGMENT_02, line: 0, kind: 'argument' },
      { file: `${CTM}/tests/other.test.js`, line: 0, kind: 'argument' },
    ], 'only the fragment with the dynamic require inherits the site; another file\'s site is untouched');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a dynamic-require site no fragment can hold is left and reported', () => {
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    'tests/dynamic-requires.json': `${JSON.stringify({ version: 1, sites: [{ file: S.TEST_ENTRY, line: 0, kind: 'argument' }] }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.equal(result.manual.length, 1);
    assert.match(result.manual[0], /no fragment of .* holds a non-literal require/);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, 'tests/dynamic-requires.json')).sites, [{ file: S.TEST_ENTRY, line: 0, kind: 'argument' }]);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------
// This task: a SHARED-layout split (kind `node-test-shared`: entry + state + parts + init)
// keeps the entry's path, so it has no fragment rows at all. Only the dynamic-require retarget
// applies, and its holders must come from the emitted bytes through a real parse with the same
// narrow forwarded-ABI proof the graph uses: the moved non-literal site is spelled
// `S.__require(x)` -- the ENTRY's require forwarded through the shared state object -- and a
// comment, a string, a shadowed binding, a rebound alias or an unrelated `Q.__require` is never a
// site. A regex over the raw bytes claims all of those (bare `require(` appears inside the comment
// and the string below), which is exactly why the proof is parsed, not matched.
// ---------------------------------------------------------------------------------------------

S.SHARED_ENTRY = `${CTM}/tests/shared-suite.test.js`;
S.SHARED_LAYOUT = `${CTM}/tests/shared-suite.test`;
S.SHARED_STATE = `${S.SHARED_LAYOUT}/state.js`;
S.SHARED_PART_01 = `${S.SHARED_LAYOUT}/parts/01.js`;
S.SHARED_INIT_01 = `${S.SHARED_LAYOUT}/init/01.js`;
S.SHARED_INIT_02 = `${S.SHARED_LAYOUT}/init/02.js`;
S.SHARED_INIT_03 = `${S.SHARED_LAYOUT}/init/03.js`;


S.SHARED_ENTRY_TEXT = [
  "'use strict';",
  "const S = require('./shared-suite.test/state');",
  'S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;',
  "require('./shared-suite.test/parts/01');",
  "require('./shared-suite.test/init/01');",
  "require('./shared-suite.test/init/02');",
  "require('./shared-suite.test/init/03');",
  '',
].join('\n');

// The forwarded holder: a non-literal operand of the ALIAS the entry assigned its own require into.
S.SHARED_INIT_01_TEXT = [
  "'use strict';",
  "const S = require('../state');",
  "const path = require('node:path');",
  "test('dyn one', () => { S.__require(path.join(__dirname, 'one')); });",
  '',
].join('\n');

// The plain holder: the pre-existing spelling, a bare non-literal require() in a nested scope.
S.SHARED_INIT_02_TEXT = [
  "'use strict';",
  "const path = require('node:path');",
  "test('dyn two', () => { require(path.join(__dirname, process.argv[3])); });",
  '',
].join('\n');

// Never a holder: a shadowed state parameter, a shadowed local object, an unrelated alias, a
// rebound alias, a `.call` member call, a comment mention and a string mention.
S.SHARED_INIT_03_TEXT = [
  "'use strict';",
  "const S = require('../state');",
  "const path = require('node:path');",
  "function shadowed(S) { S.__require(path.join(__dirname, 'shadowed')); }",
  'function localObject() { const S = { __require: (x) => x }; S.__require(path.join(__dirname, \'local\')); }',
  "function unrelated(Q) { Q.__require(path.join(__dirname, 'unrelated')); }",
  'function rebound() { S = { __require: () => {} }; S.__require(path.join(__dirname, \'rebound\')); }',
  "S.__require.call(null, path.join(__dirname, 'called'));",
  "// require(path.join(__dirname, 'commented'));",
  'const mention = "require(path.join(__dirname, \'string\'))";',
  'module.exports = { shadowed, localObject, unrelated, rebound, mention };',
  '',
].join('\n');

S.SHARED_PLAN = {
  version: 1,
  kind: 'node-test-shared',
  entry: S.SHARED_ENTRY,
  date: '2026-11-04',
  layout: { dir: S.SHARED_LAYOUT, state: S.SHARED_STATE, parts: ['01'], init: ['01', '02', '03'] },
  parts: [{ id: '01', alias: 'P01' }],
};

S.SHARED_MANIFEST = {
  version: 1,
  kind: 'node-test-shared',
  entry: S.SHARED_ENTRY,
  state: S.SHARED_STATE,
  files: [S.SHARED_ENTRY, S.SHARED_STATE, S.SHARED_PART_01, S.SHARED_INIT_01, S.SHARED_INIT_02, S.SHARED_INIT_03],
  names: {},
};

S.UNRELATED_SITE = { file: `${CTM}/tests/other.test.js`, line: 0, kind: 'argument' };

test('a shared-layout split retargets the entry\'s argument site onto its proven holders', () => {
  const files = pwriteTree.sharedSplitFiles({ [DYNAMIC_REQUIRES]: pwriteTree.dynamicRequiresText({ file: S.SHARED_ENTRY, line: 0, kind: 'argument' }) });
  const repo = pwriteTree.makeRepo(files);
  try {
    const result = pwriteTree.runSharedLedgers(repo);
    assert.deepEqual(result.manual, []);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, DYNAMIC_REQUIRES)).sites, [
      { file: S.SHARED_INIT_01, line: 0, kind: 'argument' },
      { file: S.SHARED_INIT_02, line: 0, kind: 'argument' },
      S.UNRELATED_SITE,
    ], 'the forwarded holder and the plain holder inherit the row; a shadowed/comment/string mention and another file\'s row do not move');
 // Declaration semantics are unchanged: kind and line ride along, only `file` moves.
    for (const row of JSON.parse(pwriteTree.readFile(repo, DYNAMIC_REQUIRES)).sites.slice(0, 2)) {
      assert.equal(row.kind, 'argument');
      assert.equal(row.line, 0);
    }
 // The shared layout runs the dynamic-require retarget and NOTHING else: the count and
 // quarantine ledgers of the same project are byte-identical to the fixture.
    assert.deepEqual(result.edits.map((edit) => edit.path), [DYNAMIC_REQUIRES]);
    assert.equal(pwriteTree.readFile(repo, S.COUNT_LEDGER), files[S.COUNT_LEDGER]);
    assert.equal(pwriteTree.readFile(repo, S.QUARANTINE), files[S.QUARANTINE]);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a shared-layout holder the emitted bytes do not prove is left and reported, never guessed', () => {
  const files = pwriteTree.sharedSplitFiles({ [DYNAMIC_REQUIRES]: pwriteTree.dynamicRequiresText({ file: S.SHARED_ENTRY, line: 0, kind: 'argument' }) });
  const repo = pwriteTree.makeRepo(files);
  try {
 // Only the unprovable file is emitted: init/03 holds the comment/string/shadowed mentions.
    const result = pwriteTree.runSharedLedgers(repo, {
      manifest: { ...S.SHARED_MANIFEST, files: [S.SHARED_ENTRY, S.SHARED_STATE, S.SHARED_INIT_03] },
    });
    assert.equal(result.manual.length, 1);
    assert.match(result.manual[0], /no fragment of .* holds a non-literal require/);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, DYNAMIC_REQUIRES)).sites,
      [{ file: S.SHARED_ENTRY, line: 0, kind: 'argument' }, S.UNRELATED_SITE]);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a shared-layout retarget is re-derived by verify from the parent revision', () => {
  const parent = pwriteTree.makeRepo(pwriteTree.sharedSplitFiles({ [DYNAMIC_REQUIRES]: pwriteTree.dynamicRequiresText({ file: S.SHARED_ENTRY, line: 0, kind: 'argument' }) }));
  const work = pwriteTree.makeRepo(pwriteTree.sharedSplitFiles({ [DYNAMIC_REQUIRES]: pwriteTree.dynamicRequiresText({ file: S.SHARED_ENTRY, line: 0, kind: 'argument' }) }));
  try {
    pwriteTree.runSharedLedgers(work);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(work, DYNAMIC_REQUIRES)).sites[0].file, S.SHARED_INIT_01, 'the retarget must have happened before verify is asked');
    const ok = S.verifyLedgers({
      plan: S.SHARED_PLAN, manifest: S.SHARED_MANIFEST, tree: pwriteTree.treeOf(work), baseTree: pwriteTree.treeOf(parent),
      target: { cwd: work, staged: true }, countBaselineLints: [],
    });
    assert.equal(ok.ok, true, `unexpected DIFF/UNEXPLAINED: ${ok.lines.join(' | ')}`);
    assert.ok(ok.lines.includes(`ledger: ${DYNAMIC_REQUIRES} OK`), `verify must re-derive the retarget: ${ok.lines.join(' | ')}`);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('a capability-contract command runs the fragments in place of the deleted entry', () => {
  const projectRel = S.TEST_ENTRY.slice(`${CTM}/`.length);
  const fragmentsRel = S.TEST_FRAGMENTS.map((file) => file.slice(`${CTM}/`.length));
  const repo = pwriteTree.makeRepo(pwriteTree.testSplitFiles({
    'release/capability-contracts.json': `${JSON.stringify({ schemaVersion: 1, lanes: [], scenarios: [
      { id: 'a', command: `cd ${CTM} && node bin/run-test-suite.js tests/first.test.js ${projectRel} tests/last.test.js` },
      { id: 'b', command: `cd ${CTM} && node bin/run-test-suite.js ${projectRel}x.test.js` },
    ] }, null, 2)}\n`,
  }));
  try {
    const result = pwriteTree.runTestLedgers(repo);
    assert.deepEqual(result.manual, []);
    const scenarios = JSON.parse(pwriteTree.readFile(repo, 'release/capability-contracts.json')).scenarios;
    assert.equal(scenarios[0].command, `cd ${CTM} && node bin/run-test-suite.js tests/first.test.js ${fragmentsRel.join(' ')} tests/last.test.js`);
    assert.equal(scenarios[1].command, `cd ${CTM} && node bin/run-test-suite.js ${projectRel}x.test.js`, 'a longer token that merely starts with the entry is not rewritten');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});


test('root-owned splits relocate their freeze without changing a sibling ceiling', () => {
  const entry = 'bin/owner.js';
  const moved = 'bin/owner/init/01.js';
  const repo = pwriteTree.makeRepo({
    [entry]: "module.exports = require('./owner/init/01');\n",
    [moved]: 'class Owner {}\n',
    'lint/file-size.config.json': JSON.stringify({ maxFileLines: 30 }),
    'lint/file-size-baseline.json': JSON.stringify({ version: 1, files: { [entry]: 100 }, functions: {} }),
    'lint/file-size-freeze.json': JSON.stringify({ version: 1, files: { [entry]: 100, 'bin/sibling.js': 120 } }),
  });
  try {
    const result = S.applyLedgers({ repoRoot: repo, plan: { ...S.PLAN, entry, layout: { dir: 'bin/owner' } },
      manifest: { entry, files: [entry, moved], names: {}, oversize: [{ file: moved, lines: 55, name: 'Owner' }] },
      countBaselineLints: [] });
    assert.deepEqual(result.manual, []);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, 'lint/file-size-freeze.json')).files,
      { [moved]: 55, 'bin/sibling.js': 120 });
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, 'lint/file-size-baseline.json')).files, {});
    assert.ok(S.candidateLedgers().includes('lint/file-size-freeze.json'));
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});


test('batch ledger proof composes two moves in one ledger and rejects a missing move', () => {
  const entries = ['bin/one.js', 'bin/two.js'];
  const freeze = 'lint/file-size-freeze.json';
  const sources = Object.fromEntries(entries.flatMap(entry => [
    [entry, 'module.exports = {};\n'], [entry.replace('.js', '/init/01.js'), 'class Owner {}\n'],
  ]));
  const base = { ...sources, 'lint/file-size.config.json': JSON.stringify({ maxFileLines: 30 }),
    [freeze]: JSON.stringify({ version: 1, files: { 'bin/one.js': 100, 'bin/two.js': 100 } }, null, 2) + '\n' };
  const parent = pwriteTree.makeRepo(base);
  const work = pwriteTree.makeRepo(base);
  const splits = entries.map(entry => ({
    plan: { ...S.PLAN, entry, layout: { dir: entry.replace('.js', '') } },
    manifest: { entry, names: {}, files: [entry, entry.replace('.js', '/init/01.js')],
      oversize: [{ file: entry.replace('.js', '/init/01.js'), lines: 55, name: 'Owner' }] },
  }));
  try {
    for (const item of splits) S.applyLedgers({ ...item, repoRoot: work, countBaselineLints: [] });
    const args = { splits, tree: pwriteTree.treeOf(work), baseTree: pwriteTree.treeOf(parent),
      target: { cwd: work, staged: true }, countBaselineLints: [] };
    const composed = S.verifyLedgers(args);
    assert.equal(composed.ok, true, composed.lines.join('\n'));
    const incomplete = S.verifyLedgers({ ...args, splits: [splits[0]] });
    assert.equal(incomplete.ok, false, 'one proof cannot authorize the other move');
    assert.ok(incomplete.lines.some(line => line.startsWith(`ledger: ${freeze} DIFF`)));
    const ledger = JSON.parse(pwriteTree.readFile(work, freeze));
    delete ledger.files['bin/two/init/01.js'];
    ledger.files['bin/two.js'] = 100;
    fs.writeFileSync(path.join(work, freeze), JSON.stringify(ledger, null, 2) + '\n');
    const missing = S.verifyLedgers(args);
    assert.equal(missing.ok, false);
    assert.ok(missing.lines.some(line => line.startsWith(`ledger: ${freeze} DIFF`)));
  } finally { fs.rmSync(parent, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true }); }
});


test('transcript-open rows follow their exact emitted scope using repository paths', () => {
  const baseline = `${CTM}/lint/transcript-open-baseline.json`;
  const config = `${CTM}/lint/transcript-open.config.json`;
  const site = { file: S.ENTRY, scope: 'widgetRender', call: 'readdirSync', arg: 'claudeProjectsDir', class: 'dir', keep: 'fixture rationale' };
  const notTranscript = { file: S.ENTRY, scope: 'widgetRender', call: 'statSync', arg: 'directory', reason: 'fixture directory metadata' };
  const repo = pwriteTree.makeRepo({ ...S.FIXTURE, [baseline]: JSON.stringify({ version: 1, sites: [site] }),
    [config]: JSON.stringify({ notTranscript: [notTranscript] }) });
  try {
    const result = pwriteTree.runLedgers(repo);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, baseline)).sites, [{ ...site, file: S.PART }]);
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, config)).notTranscript, [{ ...notTranscript, file: S.PART }]);
    assert.ok(S.candidateLedgers().includes(baseline));
    assert.ok(S.candidateLedgers().includes(config));
    assert.equal(pwriteTree.runLedgers(repo).edits.filter(edit => edit.path === baseline || edit.path === config).length, 0);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('transcript-open relocation refuses a scope without a proven emitted owner', () => {
  const baseline = `${CTM}/lint/transcript-open-baseline.json`;
  const site = { file: S.ENTRY, scope: 'notMoved', call: 'readFileSync', arg: 'target', keep: 'must remain attributable' };
  const repo = pwriteTree.makeRepo({ ...S.FIXTURE, [baseline]: JSON.stringify({ version: 1, sites: [site] }) });
  try {
    const result = pwriteTree.runLedgers(repo);
    assert.ok(result.failures.some(line => line.includes('no emitted owner')));
    assert.deepEqual(JSON.parse(pwriteTree.readFile(repo, baseline)).sites, [site]);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------
// Term-allowance relocation (pure). A mechanical split may move an EXISTING `term`
// allowance onto the emitted files; it can never acquire a new one. The classifier is a child
// process (tests-integration/stabilization-lint.test.js proves that half), so every refusal is
// proven here against the pure decision function.
// ---------------------------------------------------------------------------------------------



S.TERM_FILES = S.MANIFEST.files;

test('relocates an existing term allowance onto the emitted fragment', () => {
  const moved = S.relocateTermAllowance({ [TERM]: 1 }, { [S.PART]: { [TERM]: 1 } }, {}, S.TERM_FILES, S.ENTRY);
  assert.deepEqual(moved, { ok: true, counted: { [S.PART]: { [TERM]: 1 } }, terms: 1 });
});

test('relocates several terms across several fragments with the per-term total exactly preserved', () => {
  const measured = { [S.PART]: { [TERM]: 2 }, [S.INIT]: { [TERM]: 1, [FLY]: 2 } };
  const moved = S.relocateTermAllowance({ [TERM]: 3, [FLY]: 2 }, measured, {}, S.TERM_FILES, S.ENTRY);
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.counted, measured);
  assert.equal(moved.terms, 2);
});

test('refuses every classifier shape that disagrees with the original allowance', () => {
  const refusals = [
    [{ [TERM]: 1 }, { [S.PART]: { [TERM]: 2 } }, /not bijective/],
    [{ [TERM]: 2 }, { [S.PART]: { [TERM]: 1 } }, /not bijective/],
    [{ [TERM]: 1 }, {}, /not bijective/],
    [{ [TERM]: 1 }, { [S.PART]: { [TERM]: 1 }, [`${CTM}/tests/ghost.js`]: { [TERM]: 1 } }, /unemitted file/],
    [{ [TERM]: 1 }, { [S.PART]: { 'new-term': 1 } }, /new term allowance/],
    [{ [TERM]: 1 }, { [S.PART]: { [TERM]: 0 } }, /malformed/],
    [{ [TERM]: 1 }, { [S.PART]: { [TERM]: -1 } }, /malformed/],
    [{ [TERM]: 1 }, { [S.PART]: null }, /malformed/],
    [{ [TERM]: 1 }, null, /malformed/],
    [{ [TERM]: 0 }, { [S.PART]: { [TERM]: 1 } }, /malformed/],
    [{}, { [S.PART]: { [TERM]: 1 } }, /malformed/],
    [null, { [S.PART]: { [TERM]: 1 } }, /malformed/],
  ];
  for (const [allowance, measured, expected] of refusals) {
    const moved = S.relocateTermAllowance(allowance, measured, {}, S.TERM_FILES, S.ENTRY);
    assert.equal(moved.ok, false, `${JSON.stringify(measured)} must be refused`);
    assert.match(moved.reason, expected);
  }
});

test('refuses to overwrite an unrelated destination allowance', () => {
  const moved = S.relocateTermAllowance({ [TERM]: 1 }, { [S.PART]: { [TERM]: 1 } }, { [S.PART]: { [FLY]: 1 } }, S.TERM_FILES, S.ENTRY);
  assert.equal(moved.ok, false);
  assert.match(moved.reason, /unrelated allowance/);
});

test('keeps the split entry itself out of the collision check', () => {
  const moved = S.relocateTermAllowance({ [TERM]: 1 }, { [S.INIT]: { [TERM]: 1 } }, { [S.ENTRY]: { [TERM]: 1 } }, S.TERM_FILES, S.ENTRY);
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.counted, { [S.INIT]: { [TERM]: 1 } });
});

// Exact owner relocation regressions: canonical scanners and plan-bound originals, no live tree writes.
function ownerContext(original, files, documents) {
  const entry = CTM + '/lib/widget.js';
  const writes = new Map();
  return {
    entry, layoutDir: CTM + '/lib/widget', files: Object.keys(files), writeRoot: path.resolve(S.__dirname, '..'),
    originalSource: original,
    plan: { sourceSha256: require('node:crypto').createHash('sha256').update(original).digest('hex'), state: { bound: ['REPO_ROOT'] } },
    emitted: (file) => files[file] || '',
    readJson: (file) => documents[file] ? { value: structuredClone(documents[file]), raw: JSON.stringify(documents[file], null, 2) + '\n' } : null,
    writeJson: (file, value) => writes.set(file, value), writes,
  };
}

test('memory owner relocation preserves a guard array and ignores comment-only copies', () => {
  const { applyMemoryGuardConfig } = require('../../../tools/split-file/ledgers-lint-owners');
  const rel = CTM + '/lint/memory-guard-default.config.json';
  const part = CTM + '/lib/widget/parts/01-owner.js';
  const context = ownerContext("return process.env.CTM_SCROLLBACK_ARCHIVE !== '0';", {
    [part]: "return process.env.CTM_SCROLLBACK_ARCHIVE !== '0';",
    [CTM + '/lib/widget/init/01.js']: '// CTM_SCROLLBACK_ARCHIVE is only mentioned here',
  }, { [rel]: { guards: { CTM_SCROLLBACK_ARCHIVE: { file: ['lib/other.js', 'lib/widget.js'], form: 'default-on' } } } });
  applyMemoryGuardConfig(context);
  assert.deepEqual(context.writes.get(rel).guards.CTM_SCROLLBACK_ARCHIVE, {
    file: ['lib/other.js', 'lib/widget/parts/01-owner.js'], form: 'default-on',
  });
});

test('sanctioned DDL follows only original owners and cannot gain a statement', () => {
  const { applyLintOwnerCompanions } = require('../../../tools/split-file/ledgers-lint-owners');
  const rel = CTM + '/lint/ddl-outside-runner.config.json';
  const part = CTM + '/lib/widget/parts/01-owner.js';
  const sql = "const sql = 'CREATE TABLE widget (id INTEGER)';";
  const config = { sanctioned: ['lib/other.js', 'lib/widget.js'], _sanctioned_notes: { 'lib/widget.js': 'runner-only' } };
  const context = ownerContext(sql, { [part]: sql }, { [rel]: config });
  applyLintOwnerCompanions(context);
  assert.deepEqual(context.writes.get(rel).sanctioned, ['lib/other.js', 'lib/widget/parts/01-owner.js']);
  assert.equal(context.writes.get(rel)._sanctioned_notes['lib/widget/parts/01-owner.js'], 'runner-only');
  const grown = ownerContext(sql, { [part]: sql + "\nconst extra = 'CREATE TABLE extra (id INTEGER)';" }, { [rel]: config });
  assert.throws(() => applyLintOwnerCompanions(grown), /changed original statement count/);
});

test('dependency exception follows its same resolved target without allowing a sibling edge', () => {
  const { applyLintOwnerCompanions } = require('../../../tools/split-file/ledgers-lint-owners');
  const rel = CTM + '/lint/dependency-rules.json';
  const init = CTM + '/lib/widget/init/01.js';
  const untouched = { from: 'lib/kernel/other.js', to: 'lib/other.js' };
  const context = ownerContext("const value = require('./env-flags');", {
    [init]: "S.value = require('../../env-flags'); const other = require('../../other');",
  }, { [rel]: { allowEdges: [{ from: 'lib/widget.js', to: 'lib/env-flags.js' }, untouched] } });
  applyLintOwnerCompanions(context);
  assert.deepEqual(context.writes.get(rel).allowEdges, [
    { from: 'lib/widget/init/01.js', to: 'lib/env-flags.js' }, untouched,
  ]);
  const duplicatedFiles = {
    [init]: "S.value = require('../../env-flags');",
    [CTM + '/lib/widget/parts/02-extra.js']: "const extra = require('../../env-flags');",
  };
  const original = "const value = require('./env-flags');";
  const config = { [rel]: { allowEdges: [{ from: 'lib/widget.js', to: 'lib/env-flags.js' }] } };
  assert.throws(() => applyLintOwnerCompanions(ownerContext(original, duplicatedFiles, config)), /unsupported same-target/);
  const tick = String.fromCharCode(96);
  const withText = original + '\nconst example = ' + tick + "require('./env-flags')" + tick + ';';
  assert.throws(() => applyLintOwnerCompanions(ownerContext(withText, duplicatedFiles, config)), /unsupported same-target/);
});


test('baseline-owner companion proves the unchanged logical budget without rewriting its rows', (t) => {
  const { applyLintOwnerCompanions } = require('../../../tools/split-file/ledgers-lint-owners');
  const rel = CTM + '/lint/baseline-owner.config.json';
  const entry = CTM + '/lib/widget.js';
  const part = CTM + '/lib/widget/parts/01-owner.js';
  const source = 'const frame = { seq: 1, baseSeq: 0 };';
  const repo = pwriteTree.makeRepo({
    [entry]: "// Split entry loader for fixture\nconst S = require('./widget/state');\nrequire('./widget/parts/01-owner');\n",
    [CTM + '/lib/widget/state.js']: 'module.exports = {};\n', [part]: source,
  });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const context = ownerContext(source, { [part]: source }, {
    [rel]: { version: 1, check2Ceilings: { 'lib/widget.js': 1, 'lib/other.js': 3 }, check3Ceilings: {} },
  });
  context.writeRoot = repo; context.edits = [];
  applyLintOwnerCompanions(context);
  assert.equal(context.writes.has(rel), false);
  assert.match(context.edits[0].action, /count 1, no baseline write/);
  fs.appendFileSync(path.join(repo, part), 's.ackedSeq = 1;');
  assert.throws(() => applyLintOwnerCompanions(context), /changed original cohort/);
});

test('logical repo-root companion proof keeps baseline bytes and rejects a new current statement', (t) => {
  const { applyLintOwnerCompanions } = require('../../../tools/split-file/ledgers-lint-owners');
  const { binDirName } = require('../../../packages/shared/repo-root');
  const segment = require('../../../packages/shared/repo-root').binDirName(S.__dirname);
  const rel = 'lint/repo-root-join-baseline.json';
  const entry = CTM + '/lib/widget.js';
  const layout = CTM + '/lib/widget';
  const part = layout + '/init/01.js';
  const state = layout + '/state.js';
  const original = "path.join(REPO_ROOT, '" + segment + "', 'owned.js');";
  const body = "const S = require('../state');\n\n" + original.replace('REPO_ROOT', 'S.REPO_ROOT') + '\n';
  const row = { file: entry, base: 'REPO_ROOT', segment, count: 1, keep: 'existing reason' };
  const plan = { entry, kind: 'cjs', layout: { dir: layout, parts: 'parts', init: 'init', state: 'state.js' }, state: { bound: ['REPO_ROOT'] },
    parts: [], init: [{ id: '01', ranges: [[1, 1]] }] };
  const planText = JSON.stringify(plan);
  const manifest = { entry, kind: 'cjs', state, files: [entry, state, part],
    planSha256: require('node:crypto').createHash('sha256').update(planText).digest('hex') };
  const repo = pwriteTree.makeRepo({
    [entry]: "const S = require('./widget/state');\n",
    [state]: 'module.exports = Object.create(null);\n',
    [part]: body,
    ['lint/split-plans/' + entry.replace(/\//g, '-').replace(/\.js$/, '') + '.json']: planText,
    ['lint/split-manifests/' + entry.replace(/\//g, '-') + '.json']: JSON.stringify(manifest),
  });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const context = ownerContext(original, { [part]: body }, { [rel]: { sites: [row] } });
  context.writeRoot = repo; context.edits = [];
  applyLintOwnerCompanions(context);
  assert.equal(context.writes.has(rel), false);
  assert.match(context.edits[0].action, /proved 1 original\/current logical joins/);
  fs.appendFileSync(path.join(repo, part), original.replace('REPO_ROOT', 'S.REPO_ROOT') + '\n');
  assert.throws(() => applyLintOwnerCompanions(context), /changed original cohort count/);
});

test('one original sync exemption preserves both equal original scan sites but not a third', () => {
  const { createExemptionHandlers } = require('../../../tools/split-file/ledgers-exemptions');
  const entry = CTM + '/lib/widget.js';
  const a = CTM + '/lib/widget/parts/01-owner.js';
  const b = CTM + '/lib/widget/parts/02-owner.js';
  const text = "raw = fs.readFileSync(path.join(metricsDir(root), name), 'utf8');";
  const emitted = text.replace('metricsDir(', 'owners.metricsDir(');
  const sites = [
    { rel: a.slice(CTM.length + 1), kind: 'sync-api', token: 'fs.readFileSync(', text },
    { rel: b.slice(CTM.length + 1), kind: 'sync-api', token: 'fs.readFileSync(', text: emitted },
  ];
  const ledger = CTM + '/lib/main-thread-lint-exemptions.json';
  const document = { entries: [{ key: ['lib/widget.js', 'sync-api', 'fs.readFileSync(', text].join('\t'), justification: 'existing owner' }] };
  const run = (found, original = text + '\n' + text) => {
    const context = ownerContext(original, { [a]: text, [b]: emitted }, { [ledger]: document });
    context.plan.parts = [{ id: '01-owner', alias: 'owners' }];
    context.manual = []; context.failures = [];
    context.write = (file, bytes) => context.writes.set(file, JSON.parse(bytes));
    const handlers = createExemptionHandlers({
      serializeExemptionLike: (value) => JSON.stringify(value),
      spawnSync: () => ({ status: 0, stdout: JSON.stringify(found) }),
    });
    handlers.applyMainThreadExemptions(context);
    return context.writes.get(ledger);
  };
  const comment = text + '\n/*\n' + text + '\n*/';
  const tick = String.fromCharCode(96);
  const template = text + '\nconst example = ' + tick + '\n' + text + '\n' + tick + ';';
  assert.throws(() => run(sites, comment), /more sites than/);
  assert.throws(() => run(sites, template), /more sites than/);
  assert.equal(run([sites[0]], '/*\n' + text + '\n*/').entries.length, 1, 'legacy one-row identity stays one row');
  const next = run(sites);
  assert.equal(next.entries.length, 2);
  assert.ok(next.entries.every((row) => row.justification === 'existing owner'));
  assert.deepEqual(next.entries.map((row) => row.key), sites.map((site) => [site.rel, site.kind, site.token, site.text].join('\t')));
  assert.throws(() => run([...sites, { ...sites[1], text: emitted, rel: entry.slice(CTM.length + 1) }]), /more sites than/);
});

test('full-target ledger proof reuses discovery and canonical rebind work across three hash-bound splits', () => {
  const stabilization = require('../../../tools/stabilization-lint');
  const crypto = require('node:crypto');
  const fixture = pwriteTree.repeatedLedgerFixture(stabilization);
  const roots = [];
  const originals = { discover: stabilization.discoverRepositorySurfaces, scan: stabilization.scanSourceFile,
    stale: stabilization.findStaleOwnershipRows };
  const discoveries = [], scans = [], evaluations = [];
  let materializedRoot;
  try {
    const parent = pwriteTree.makeRepo(fixture.parentFiles); roots.push(parent);
    const work = pwriteTree.makeRepo(fixture.targetFiles); roots.push(work);
    for (const repo of roots) {
      for (const rel of Object.keys(repo === parent ? fixture.parentFiles : fixture.targetFiles)) {
        const file = path.join(repo, rel);
        const createdMode = fs.statSync(file).mode & 0o777;
 // Execute where the umask left read (0644 -> 0755, and under the nightly's umask 0077 0600 -> 0700),
 // the mode an executable is really created with; a flat `| 0o111` made 0711 there, which nothing writes.
        fs.chmodSync(file, createdMode | (fixture.executable.includes(rel) ? (createdMode & 0o444) >> 2 : 0));
      }
    }
    for (const item of fixture.splits) {
      const digest = crypto.createHash('sha256').update(pwriteTree.readFile(parent, item.plan.entry)).digest('hex');
      assert.equal(item.plan.sourceSha256, digest, 'every original is independently hash-bound');
      const planRaw = pwriteTree.readFile(work, item.planRel);
      const manifest = JSON.parse(pwriteTree.readFile(work, item.manifestRel));
      assert.deepEqual(JSON.parse(planRaw), item.plan);
      assert.deepEqual(manifest, item.manifest);
      assert.equal(manifest.planSha256, crypto.createHash('sha256').update(planRaw).digest('hex'));
    }
    assert.equal(pwriteTree.readFile(work, fixture.rebindRel), fs.readFileSync(path.join(S.ROOT, fixture.rebindRel), 'utf8'));
    const scalar = pwriteTree.applyRepeatedLedgerFixture(work, fixture, stabilization);
    const surfaces = originals.discover(work);
    assert.equal(surfaces.length, 4, 'three relocated timers and one shared global flag');
    assert.equal(surfaces.find(row => row.fingerprint === fixture.feature.fingerprint).source, fixture.sibling,
      'complete discovery retains the lexical sibling representative of the shared flag');
    const finalRegistry = JSON.parse(pwriteTree.readFile(work, fixture.registryRel));
    assert.equal(stabilization.validateOwnershipRegistry({ registry: finalRegistry, surfaces,
      capabilities: fixture.capabilities, contracts: fixture.contracts }).ok, true);
    assert.deepEqual(originals.stale({ registry: finalRegistry, surfaces }), { registrations: [], grandfathered: [] });
    const staged = pwriteTree.git(work, 'add', '-A');
    assert.equal(staged.status, 0, staged.stderr);
    const workBefore = pwriteTree.ledgerTreeSnapshot(work);
    const parentBefore = pwriteTree.ledgerTreeSnapshot(parent);
    const probe = pwriteTree.ledgerWorkProbe();
    stabilization.scanSourceFile = (source, entry) => {
      if (fixture.splits.some(item => item.plan.entry === entry && item.originalSource === source)) scans.push({ source, entry });
      return originals.scan(source, entry);
    };
    stabilization.discoverRepositorySurfaces = root => {
      materializedRoot = root;
      const found = originals.discover(root);
      discoveries.push(structuredClone(found));
      return found;
    };
    stabilization.findStaleOwnershipRows = args => {
      evaluations.push({ registry: structuredClone(args.registry), surfaces: structuredClone(args.surfaces),
        policy: JSON.parse(pwriteTree.readFile(materializedRoot, fixture.policyRel)) });
      return originals.stale(args);
    };
    const proof = probe.verifyLedgers({ splits: fixture.splits, tree: pwriteTree.treeOf(work),
      baseTree: pwriteTree.treeOf(parent), target: { cwd: work, staged: true }, countBaselineLints: [] });
    assert.deepEqual(proof, { ok: true, lines: [`ledger: ${fixture.policyRel} OK`, `ledger: ${fixture.registryRel} OK`] },
      'the existing full-target lifecycle succeeds before either repeated-work oracle is evaluated');
    assert.deepEqual(probe.applications, scalar.map(({ entry, result, tree }) => ({ entry, result, tree })),
      'all per-item outcomes, full target bytes and modes equal ordered scalar applications');
    assert.deepEqual(scans, fixture.splits.map(item => ({ source: item.originalSource, entry: item.plan.entry })),
      'original-source validation/scanning remains per source');
    assert.deepEqual(evaluations, scalar.map(record => ({ registry: JSON.parse(record.beforeRegistry), surfaces, policy: record.policy })),
      'registry reduction and the current policy/binding expansion stay at every scalar position');
    for (const found of discoveries) assert.deepEqual(found, surfaces, 'each observed discovery is real and complete');
    for (const child of probe.children) {
      assert.equal(child.command, process.execPath);
      assert.equal(child.args.length, 1, 'the real canonical CLI receives the original arguments');
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.error, undefined);
      assert.equal(child.stderr, '');
      assert.match(child.stdout, /^rebind: /, 'each observed child really recomputes a newly added binding');
    }
    assert.deepEqual(pwriteTree.ledgerTreeSnapshot(work), workBefore, 'verification leaves the staged fixture untouched');
    assert.deepEqual(pwriteTree.ledgerTreeSnapshot(parent), parentBefore, 'verification leaves parent originals untouched');
    assert.equal(fs.existsSync(materializedRoot), false, 'the authoritative target is disposed after verification');
    assert.deepEqual(probe.events.filter(row => row.event === 'disposition').map(row => row.mode), ['reuse'],
      JSON.stringify(probe.events.filter(row => row.event === 'disposition')));
    assert.deepEqual(probe.events.filter(row => row.event === 'policy').map(row => row.entry), fixture.splits.map(item => item.plan.entry));
    const digests = probe.events.filter(row => row.event === 'digest');
    const finalBindings = Object.keys(JSON.parse(pwriteTree.readFile(work, fixture.policyRel)).sourceBindings).sort();
    assert.deepEqual(digests.map(row => row.path).sort(), finalBindings, 'every distinct stable bound version hashes once');
    assert.ok(digests.every(row => row.version === 0));
 // Intended causal RED: the unchanged scalar source predicts {3, 3}; the reuse contract is {1, 0}.
 // These are work counts, never elapsed-time verdicts; correctness above must pass first.
    assert.deepEqual({ fullDiscoveries: discoveries.length, perItemRebindChildren: probe.children.length },
      { fullDiscoveries: 1, perItemRebindChildren: 0 }, 'reuse only stable discovery/digests, retaining all three original/policy evaluations');
  } finally {
    stabilization.discoverRepositorySurfaces = originals.discover;
    stabilization.scanSourceFile = originals.scan;
    stabilization.findStaleOwnershipRows = originals.stale;
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  }
});

test('canonical memo follows bound JS/JSON versions and current keys without rehashing no-op or unbound writes', () => {
  const stabilization = require('../../../tools/stabilization-lint');
  const { rebindPolicy } = require('../../../tools/closure-policy-rebind');
  const fixture = pwriteTree.repeatedLedgerFixture(stabilization);
  const lifetime = pwriteTree.createLedgerLifetime(fixture);
  try {
    assert.equal(lifetime.prepare(), true, lifetime.target.disposition.reason);
    const context = lifetime.enter(), root = lifetime.target.root;
    const run = () => rebindPolicy({ root }, lifetime.target);
    const hashes = () => lifetime.events.filter(row => row.event === 'digest');
    assert.equal(run().status, 0);
    const initial = hashes().length;
    assert.equal(initial, fixture.bindings.length);
    assert.equal(run().status, 0);
    assert.equal(hashes().length, initial);
    const write = (rel, text, action = 'fixture known metadata writer') => lifetime.target.write(context, rel, text, action);
    const source = pwriteTree.readFile(root, fixture.sibling);
    write(fixture.sibling, source + '// @test-inputs: ./batch-flags.js\n', 'L-13b @test-inputs: fixture');
    assert.equal(run().status, 0);
    assert.equal(hashes().length, initial + 1, 'changed bound JS is hashed at the next canonical evaluation');
    const policy = JSON.parse(pwriteTree.readFile(root, fixture.policyRel));
    policy.sourceBindings[fixture.registryRel] = '';
    write(fixture.policyRel, JSON.stringify(policy, null, 2) + '\n');
    assert.equal(run().status, 0);
    const beforeJson = hashes().length;
    write(fixture.registryRel, pwriteTree.readFile(root, fixture.registryRel).replace('preserve batch policy', 'changed batch policy!'));
    assert.equal(run().status, 0);
    assert.equal(hashes().length, beforeJson + 1, 'a changed bound JSON ledger is a new source version');
    write(fixture.registryRel, pwriteTree.readFile(root, fixture.registryRel));
    write('lint/file-size-baseline.json', '{"version":1,"files":{},"functions":{}}\n');
    assert.equal(run().status, 0);
    assert.equal(hashes().length, beforeJson + 1, 'no-op writes and unbound JSON preserve memo entries');
    const current = JSON.parse(pwriteTree.readFile(root, fixture.policyRel));
    current.sourceBindings[`${fixture.shared}/batch-constant.js`] = '';
    delete current.sourceBindings[fixture.sibling];
    write(fixture.policyRel, JSON.stringify(current, null, 2) + '\n');
    assert.equal(run().status, 0);
    assert.equal(hashes().length, beforeJson + 2, 'the new current key hashes once; the removed key is not evaluated');
    lifetime.finish();
  } finally { lifetime.dispose(); }
});

test('complete epochs follow eligible headers and ignore excluded test headers', () => {
  const stabilization = require('../../../tools/stabilization-lint');
  const fixture = pwriteTree.repeatedLedgerFixture(stabilization);
  fixture.parentFiles['tests/batch-header.js'] = fixture.targetFiles['tests/batch-header.js'] = `// @test-inputs: ../${fixture.sibling}\n`;
  const lifetime = pwriteTree.createLedgerLifetime(fixture);
  const original = stabilization.discoverRepositorySurfaces;
  let calls = 0;
  try {
    assert.equal(lifetime.prepare(), true, lifetime.target.disposition.reason);
    const context = lifetime.enter(), root = lifetime.target.root;
    stabilization.discoverRepositorySurfaces = dir => { calls += 1; return original(dir); };
    const first = lifetime.target.surfaces(context);
    first[0].source = 'corrupted caller copy';
    assert.ok(lifetime.target.surfaces(context).every(row => row.source !== 'corrupted caller copy'));
    lifetime.target.write(context, 'tests/batch-header.js', `// @test-inputs: ../${fixture.sibling} ../${path.posix.dirname(fixture.sibling)}/\n`, 'L-13b @test-inputs: fixture');
    lifetime.target.surfaces(context);
    assert.equal(calls, 1, 'excluded test header leaves the complete discovery epoch intact');
    const before = pwriteTree.readFile(root, fixture.sibling);
    lifetime.target.write(context, fixture.sibling, before + `// @test-inputs: ${path.posix.relative(path.posix.dirname(fixture.sibling), fixture.shared)}/\n`, 'L-13b @test-inputs: fixture');
    lifetime.target.surfaces(context);
    assert.equal(calls, 2, 'scanner-eligible header mutation requires a new complete discovery');
    lifetime.finish();
  } finally { stabilization.discoverRepositorySurfaces = original; lifetime.dispose(); }
});

test('lifetime rejects persistent source, tool, mode, inventory and Node drift without retry or fallback', () => {
  const stabilization = require('../../../tools/stabilization-lint');
  const fixture = pwriteTree.repeatedLedgerFixture(stabilization);
  const changes = [
    root => { const file = path.join(root, fixture.sibling), stat = fs.statSync(file);
      const text = pwriteTree.readFile(root, fixture.sibling); fs.writeFileSync(file, text.replace('const', 'let  ')); fs.utimesSync(file, stat.atime, stat.mtime); },
    root => fs.chmodSync(path.join(root, fixture.sibling), fs.statSync(path.join(root, fixture.sibling)).mode ^ 0o010),
    root => fs.writeFileSync(path.join(root, require('../../../tools/lib-repo-layout').projectDirs(S.ROOT)['shared-storage'], 'unexpected.json'), '{}'),
    root => fs.rmSync(path.join(root, fixture.sibling)),
    root => fs.renameSync(path.join(root, fixture.sibling), path.join(root, require('../../../packages/shared/repo-root').binDirName(S.ROOT, { root: S.ROOT }), 'renamed.js')),
    root => fs.appendFileSync(path.join(root, fixture.rebindRel), '// tool drift\n'),
  ];
  for (const change of changes) {
    const lifetime = pwriteTree.createLedgerLifetime(fixture);
    try {
      assert.equal(lifetime.prepare(), true, lifetime.target.disposition.reason);
      lifetime.enter();
      change(lifetime.target.root);
      assert.throws(() => lifetime.finish(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
      assert.deepEqual(lifetime.events.filter(row => row.event === 'disposition').map(row => row.mode), ['reuse']);
    } finally { lifetime.dispose(); }
  }
  const lifetime = pwriteTree.createLedgerLifetime(fixture);
  const descriptor = Object.getOwnPropertyDescriptor(process, 'version');
  try {
    assert.equal(lifetime.prepare(), true, lifetime.target.disposition.reason);
    Object.defineProperty(process, 'version', { ...descriptor, value: descriptor.value + '-fixture-drift' });
    assert.throws(() => lifetime.enter(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
  } finally { Object.defineProperty(process, 'version', descriptor); lifetime.dispose(); }
});

test('admission is whole-invocation legacy before writes; sparse, forged, foreign and closed capabilities cannot confer authority', () => {
  const stabilization = require('../../../tools/stabilization-lint');
  const base = pwriteTree.repeatedLedgerFixture(stabilization);
  const cases = [
    { adapters: [{ script: 'unknown.js' }], reason: /custom count/ },
    { change: fixture => { fixture.splits[0].plan.entry = `${CTM}/server.js`; }, reason: /opaque golden/ },
    { change: fixture => { fixture.splits[0].plan.kind = fixture.splits[0].manifest.kind = 'node-test'; }, reason: /unsupported plan kind/ },
    { change: fixture => { fixture.targetFiles[fixture.rebindRel] += '// foreign CLI\n'; }, reason: /changed tool/ },
    { change: fixture => { fixture.links = { [`${fixture.shared}/escaped.js`]: path.posix.relative(fixture.shared, '../outside.js') }; }, reason: /incomplete|unsupported|linked/ },
  ];
  for (const scenario of cases) {
    const fixture = structuredClone(base);
    if (scenario.change) scenario.change(fixture);
    const lifetime = pwriteTree.createLedgerLifetime(fixture);
    try {
      const before = pwriteTree.ledgerTreeSnapshot(lifetime.target.root);
      assert.equal(lifetime.prepare(scenario.adapters), false);
      assert.match(lifetime.target.disposition.reason, scenario.reason);
      assert.deepEqual(pwriteTree.ledgerTreeSnapshot(lifetime.target.root), before, 'legacy selected before any reducer write');
    } finally { lifetime.dispose(); }
  }
  const lifetime = pwriteTree.createLedgerLifetime(base);
  try {
    fs.rmSync(path.join(lifetime.target.root, base.sibling));
    assert.throws(() => lifetime.prepare(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' }, 'an incomplete materialization cannot acquire reuse authority');
  } finally { lifetime.dispose(); }
  const left = pwriteTree.createLedgerLifetime(base), right = pwriteTree.createLedgerLifetime(base);
  try {
    assert.equal(left.prepare(), true, left.target.disposition.reason);
    assert.throws(() => new left.target.constructor(right.target.root, {}, []), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
    assert.throws(() => left.sourceView.bindLedgerTarget(Object.create(Object.getPrototypeOf(left.target)), {}, base.splits[0]), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
    assert.throws(() => left.sourceView.bindLedgerTarget({}, { writeRoot: left.target.root }, base.splits[0]), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
    assert.throws(() => left.sourceView.bindLedgerTarget(left.target, { writeRoot: right.target.root }, base.splits[0]), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
    right.target.close();
    assert.throws(() => right.prepare(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
  } finally { left.dispose(); right.dispose(); }
});

test('ordered scalar/lifetime parity rehashes header and registry versions only at the next position', () => {
  const stabilization = require('../../../tools/stabilization-lint');
  const crypto = require('node:crypto');
  const fixture = pwriteTree.repeatedLedgerFixture(stabilization);
  const header = path.posix.join(path.posix.dirname(fixture.sibling), 'bound-header.js'), excluded = 'tests/bound-header.js';
  for (const files of [fixture.parentFiles, fixture.targetFiles]) {
    for (const rel of [header, excluded]) {
      const token = path.posix.relative(path.posix.dirname(rel), fixture.splits[0].plan.entry);
      files[rel] = `// @test-inputs: ${token}\nmodule.exports = 1;\n`;
    }
    const policy = JSON.parse(files[fixture.policyRel]);
    for (const rel of [header, excluded, fixture.registryRel]) {
      policy.sourceBindings[rel] = crypto.createHash('sha256').update(files[rel]).digest('hex');
    }
    files[fixture.policyRel] = JSON.stringify(policy, null, 2) + '\n';
  }
  const work = pwriteTree.makeRepo(fixture.targetFiles);
  const lifetime = pwriteTree.createLedgerLifetime(fixture);
  const discover = stabilization.discoverRepositorySurfaces;
  let calls = 0;
  try {
    const scalar = fixture.splits.map(item => {
      const result = S.applyLedgers({ ...item, repoRoot: work, countBaselineLints: [] });
      assert.deepEqual(result.failures, []); assert.deepEqual(result.manual, []);
      return { entry: item.plan.entry, result, tree: pwriteTree.ledgerTreeSnapshot(work) };
    });
    assert.match(pwriteTree.readFile(work, header), /batch-one\//);
    assert.match(pwriteTree.readFile(work, excluded), /batch-one\//);
    assert.equal(lifetime.prepare(), true, lifetime.target.disposition.reason);
    stabilization.discoverRepositorySurfaces = root => { calls += 1; return discover(root); };
    const probe = pwriteTree.ledgerWorkProbe();
    for (const item of fixture.splits) {
      const result = probe.applyLedgers({ ...item, repoRoot: lifetime.target.root, countBaselineLints: [],
        batchPlans: fixture.splits.map(row => row.plan), ledgerTarget: lifetime.target, ledgerItem: item });
      assert.deepEqual(result.failures, []); assert.deepEqual(result.manual, []);
    }
    assert.doesNotThrow(() => lifetime.target.finish());
    assert.deepEqual(probe.applications, scalar, 'all outcomes and full target bytes/modes retain scalar order');
    assert.equal(calls, 2, 'only the eligible header creates another complete discovery epoch');
    const digests = probe.events.filter(row => row.event === 'digest');
    assert.equal(digests.filter(row => row.path === header).length, 2);
    assert.equal(digests.filter(row => row.path === excluded).length, 2);
    assert.equal(digests.filter(row => row.path === fixture.registryRel).length, 3);
    assert.equal(probe.events.filter(row => row.event === 'policy').length, 3);
    assert.equal(probe.children.length, 0);
    const bound = JSON.parse(pwriteTree.readFile(work, fixture.policyRel)).sourceBindings[fixture.registryRel];
    assert.notEqual(bound, crypto.createHash('sha256').update(pwriteTree.readFile(work, fixture.registryRel)).digest('hex'),
      'the last change remains; no extra final rebind is invented');
  } finally { stabilization.discoverRepositorySurfaces = discover; lifetime.dispose(); fs.rmSync(work, { recursive: true, force: true }); }
});

test('default adapter admission accepts seeded DDL data but rejects foreign configuration and executable authority', () => {
  const base = pwriteTree.defaultCountLedgerFixture();
  assert.equal(require('../../../tools/split-file/ledgers-count').COUNT_BASELINE_LINTS.length, 14);
  const supported = pwriteTree.createLedgerLifetime(base);
  try {
    const actual = pwriteTree.readFile(supported.target.root, base.count.configRel);
    assert.equal(actual, base.parentFiles[base.count.configRel], 'the real canonical parent reset supplied the data');
    assert.notEqual(actual, base.targetFiles[base.count.configRel]);
    assert.equal(JSON.parse(actual).baselinePath, JSON.parse(base.targetFiles[base.count.configRel]).baselinePath);
    assert.equal(supported.prepare(null), true, supported.target.disposition.reason);
    supported.finish();
  } finally { supported.dispose(); }
  const cases = [
    { field: 'baselinePath', value: '../foreign-baseline.json', reason: /foreign count output/ },
    { field: 'projectRoot', value: '../../foreign', reason: /configuration authority/ },
    { field: 'projectionRegistry', value: '../foreign.js', reason: /configuration authority/ },
    { source: base.count.transitiveRel, reason: /changed tool/ },
  ];
  for (const scenario of cases) {
    const fixture = structuredClone(base);
    if (scenario.source) fixture.targetFiles[scenario.source] += '// foreign transitive code\n';
    else {
      const document = JSON.parse(fixture.parentFiles[fixture.count.configRel]);
      document[scenario.field] = scenario.value;
      fixture.parentFiles[fixture.count.configRel] = JSON.stringify(document, null, 2) + '\n';
    }
    const lifetime = pwriteTree.createLedgerLifetime(fixture);
    try {
      const before = pwriteTree.ledgerTreeSnapshot(lifetime.target.root);
      assert.equal(lifetime.prepare(null), false);
      assert.match(lifetime.target.disposition.reason, scenario.reason);
      assert.deepEqual(pwriteTree.ledgerTreeSnapshot(lifetime.target.root), before, 'unknown authority selects legacy before child/write');
    } finally { lifetime.dispose(); }
  }
});

test('seed only resets each canonical parent ledger once before any preparation', () => {
  const fixture = pwriteTree.defaultCountLedgerFixture();
  for (const attempt of [
    lifetime => lifetime.target.seed(fixture.sibling, '// arbitrary source authority\n'),
    lifetime => lifetime.target.seed(fixture.count.scriptRel, '// arbitrary executable authority\n'),
    lifetime => lifetime.target.seed(fixture.count.configRel, fixture.parentFiles[fixture.count.configRel]),
    lifetime => { lifetime.target.close(); lifetime.target.seed('tests/test-contracts.json', '{}\n'); },
    lifetime => { assert.equal(lifetime.prepare(null), true); lifetime.target.seed('tests/test-contracts.json', '{}\n'); },
    lifetime => { assert.equal(lifetime.prepare([{ script: 'foreign.js' }]), false); lifetime.target.seed('tests/test-contracts.json', '{}\n'); },
  ]) {
    const lifetime = pwriteTree.createLedgerLifetime(fixture);
    try {
      const before = pwriteTree.ledgerTreeSnapshot(lifetime.target.root);
      assert.throws(() => attempt(lifetime), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
      assert.deepEqual(pwriteTree.ledgerTreeSnapshot(lifetime.target.root), before, 'rejected reset never blesses or changes bytes');
    } finally { lifetime.dispose(); }
  }
  const lifetime = pwriteTree.createLedgerLifetime(fixture);
  try {
    const before = pwriteTree.ledgerTreeSnapshot(lifetime.target.root);
    assert.throws(() => lifetime.target.seed.call({}, fixture.count.configRel, '{}\n'), TypeError);
    assert.deepEqual(pwriteTree.ledgerTreeSnapshot(lifetime.target.root), before);
  } finally { lifetime.dispose(); }
});

test('admitted default native count calls preserve ordered argv/outcomes/full trees and bound JSON versions', () => {
  const { rebindPolicy } = require('../../../tools/closure-policy-rebind');
  const fixture = pwriteTree.defaultCountLedgerFixture();
  const lifetime = pwriteTree.createLedgerLifetime(fixture);
  const scalar = pwriteTree.makeRepo(fixture.targetFiles);
  pwriteTree.resetLedgerParents(scalar, fixture);
  const normalize = (root, calls) => calls.map(row => ({ ...row,
    args: row.args.map(value => path.isAbsolute(value) ? path.relative(root, value) : value), cwd: path.relative(root, row.cwd) }));
  try {
    assert.equal(lifetime.prepare(null), true, lifetime.target.disposition.reason);
    for (const [index, item] of fixture.splits.entries()) {
      const ordinary = pwriteTree.runDefaultCountPass(scalar, fixture, index);
      const actual = pwriteTree.runDefaultCountPass(lifetime.target.root, fixture, index, lifetime);
      assert.equal(actual.calls.length, 2, 'both existing DDL adapters run on every ordinary pass');
      assert.deepEqual(normalize(lifetime.target.root, actual.calls), normalize(scalar, ordinary.calls));
      assert.deepEqual(actual.result, ordinary.result);
      assert.deepEqual(actual.result.failures, []); assert.deepEqual(actual.result.manual, []);
      const expected = pwriteTree.knownDdlInvocation(lifetime.target.root, fixture, index);
      assert.deepEqual({ command: actual.calls[0].command, args: actual.calls[0].args, cwd: actual.calls[0].cwd },
        { command: expected.command, args: expected.args, cwd: expected.options.cwd });
      assert.deepEqual(actual.calls[1].args, [path.join(lifetime.target.root, fixture.count.scriptRel), '--config',
        path.join(lifetime.target.root, fixture.count.memdaConfigRel), '--relocate-baseline',
        `${item.plan.entry}=${item.plan.layout.dir}/parts,${item.plan.layout.dir}/init`]);
      assert.ok(actual.calls.every(row => row.status === 0 && !row.error));
      const cli = S.spawnSync(process.execPath, [path.join(scalar, fixture.rebindRel)], { cwd: scalar, encoding: 'utf8' });
      const memo = rebindPolicy({ root: lifetime.target.root }, lifetime.target);
      assert.equal(cli.status, 0, cli.stderr);
      assert.deepEqual(memo, { status: cli.status, stdout: cli.stdout, stderr: cli.stderr });
      assert.deepEqual(pwriteTree.ledgerTreeSnapshot(lifetime.target.root), pwriteTree.ledgerTreeSnapshot(scalar),
        'after each real child/rebind pass, unchanged and changed bytes/modes retain scalar parity');
    }
    assert.deepEqual(lifetime.events.filter(row => row.event === 'digest' && row.path === fixture.count.baselineRel)
      .map(row => row.version), [1, 2, 3], 'only each next real native output version is hashed');
    lifetime.finish();
  } finally { lifetime.dispose(); fs.rmSync(scalar, { recursive: true, force: true }); }
});

test('admitted native child readback retains error and partial-byte effects without invented digests', () => {
  const { rebindPolicy } = require('../../../tools/closure-policy-rebind');
  const crypto = require('node:crypto');
  const fixture = pwriteTree.defaultCountLedgerFixture();
  for (const fault of ['output-buffer-error', 'partial-json-stdout']) {
    const lifetime = pwriteTree.createLedgerLifetime(fixture);
    let descriptor;
    try {
      assert.equal(lifetime.prepare(null), true, lifetime.target.disposition.reason);
      const context = lifetime.enter(), root = lifetime.target.root;
      const invocation = pwriteTree.knownDdlInvocation(root, fixture);
      assert.equal(rebindPolicy({ root }, lifetime.target).status, 0, 'prime the real initial JSON digest');
      const before = pwriteTree.readFile(root, fixture.count.baselineRel);
      const options = { ...invocation.options };
      if (fault === 'output-buffer-error') options.maxBuffer = 1;
      else {
 // Real stdout writes overwrite only the prefix of the same declared regular JSON file.
 // No preload, fake child, script substitution or production callback participates.
        descriptor = fs.openSync(path.join(root, fixture.count.baselineRel), 'r+');
        options.stdio = ['ignore', descriptor, 'pipe'];
      }
      const result = lifetime.target.run(context, invocation.command, invocation.args, options);
      const after = pwriteTree.readFile(root, fixture.count.baselineRel);
      assert.notEqual(after, before, 'the admitted real child changed its output before returning');
      if (fault === 'output-buffer-error') {
        assert.equal(result.error?.code, 'ENOBUFS', 'native transport error follows the canonical write-before-stdout branch');
        assert.ok(JSON.parse(after).relocations.length);
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.match(after, /^\[ddl-outside-runner-lint\] relocated baseline/);
        assert.throws(() => JSON.parse(after), SyntaxError, 'partial-byte overwrite is deliberately malformed, never sanitized');
        fs.closeSync(descriptor); descriptor = undefined;
        const failure = lifetime.target.run(context, invocation.command, invocation.args, invocation.options);
        assert.equal(failure.status, 1, failure.stdout);
        assert.match(failure.stderr, /ddl-outside-runner-lint/);
        assert.equal(pwriteTree.readFile(root, fixture.count.baselineRel), after, 'error readback preserves the exact partial bytes');
      }
      assert.equal(rebindPolicy({ root }, lifetime.target).status, 0);
      const policy = JSON.parse(pwriteTree.readFile(root, fixture.policyRel));
      assert.equal(policy.sourceBindings[fixture.count.baselineRel], crypto.createHash('sha256').update(after).digest('hex'));
      assert.deepEqual(lifetime.events.filter(row => row.event === 'digest' && row.path === fixture.count.baselineRel)
        .map(row => row.version), [0, 1], 'error/no-op readback does not invent another content version');
      lifetime.finish();
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); lifetime.dispose(); }
  }
});

test('admitted known native output outside its declared JSON paths makes the target unusable without retry', () => {
  const fixture = pwriteTree.defaultCountLedgerFixture();
  const lifetime = pwriteTree.createLedgerLifetime(fixture);
  let descriptor;
  try {
    assert.equal(lifetime.prepare(null), true, lifetime.target.disposition.reason);
    const context = lifetime.enter(), root = lifetime.target.root;
    const invocation = pwriteTree.knownDdlInvocation(root, fixture);
    const unexpected = `${fixture.shared}/unexpected-child-output.json`;
    descriptor = fs.openSync(path.join(root, unexpected), 'w');
    const result = lifetime.target.run(context, invocation.command, invocation.args,
      { ...invocation.options, stdio: ['ignore', descriptor, 'pipe'] });
    assert.equal(result.status, 0, result.stderr);
    fs.closeSync(descriptor); descriptor = undefined;
    assert.match(pwriteTree.readFile(root, unexpected), /^\[ddl-outside-runner-lint\] relocated baseline/,
      'the real known child, not a fake callback, emitted the persistent unexpected bytes');
    assert.ok(JSON.parse(pwriteTree.readFile(root, fixture.count.baselineRel)).relocations.length);
    assert.throws(() => lifetime.finish(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
    assert.throws(() => lifetime.enter(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
    assert.deepEqual(lifetime.events.filter(row => row.event === 'disposition').map(row => row.mode), ['reuse']);
  } finally { if (descriptor !== undefined) fs.closeSync(descriptor); lifetime.dispose(); }
});

test('admitted seeded configuration and native transitive drift remain unusable without fallback', () => {
  const fixture = pwriteTree.defaultCountLedgerFixture();
  for (const rel of [fixture.count.configRel, fixture.count.transitiveRel]) {
    const lifetime = pwriteTree.createLedgerLifetime(fixture);
    try {
      assert.equal(lifetime.prepare(null), true, lifetime.target.disposition.reason);
      const file = path.join(lifetime.target.root, rel);
      if (rel === fixture.count.configRel) {
        const document = JSON.parse(pwriteTree.readFile(lifetime.target.root, rel));
        document.projectRoot = '../../foreign';
        fs.writeFileSync(file, JSON.stringify(document));
      } else fs.appendFileSync(file, '// persistent transitive drift\n');
      assert.throws(() => lifetime.finish(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
      assert.throws(() => lifetime.enter(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
      assert.deepEqual(lifetime.events.filter(row => row.event === 'disposition').map(row => row.mode), ['reuse']);
    } finally { lifetime.dispose(); }
  }
});

test('serialized Node defaults do not admit profiling, code loading, or changed default values', () => {
  const original = process.execArgv;
  const fixture = pwriteTree.repeatedLedgerFixture(require('../../../tools/stabilization-lint'));
  for (const option of ['--heap-prof', '--heap-prof-interval=1', '--inspect-port=127.0.0.1:9230',
    '--eval=process.exit(0)', '--require=/unknown-ledger-preload.js', '--trace-events-enabled', '--tls-cipher-list=HIGH']) {
    let lifetime;
    try {
      process.execArgv = [...original, option];
      lifetime = pwriteTree.createLedgerLifetime(fixture);
      const before = pwriteTree.ledgerTreeSnapshot(lifetime.target.root);
      assert.equal(lifetime.prepare(), false);
      assert.equal(lifetime.target.disposition.reason, 'unknown native/plugin option: ' + option);
      assert.deepEqual(pwriteTree.ledgerTreeSnapshot(lifetime.target.root), before);
    } finally { process.execArgv = original; if (lifetime) lifetime.dispose(); }
  }
});

test('browser v2 function ledger: assigned and nested functions have unique earned relocations', () => {
  const { analyze } = require('../../../tools/split-file/analyze');
  const { plan } = require('../../../tools/split-file/plan');
  const { sha256 } = require('../../../tools/split-file/emit-cjs');
  const emitter = require('../../../tools/split-file/emit-browser-iife');
  assert.equal(typeof emitter.emitBrowserBatch, 'function');
  const { deriveFunctionRelocations } = require('../../../tools/split-file/function-origins');
  const entry = 'public/js/mr.js';
  const source = `(function () {\n  const MR = {};\n  MR.renderConversationEvent = function (value) {\n    function nested() { return value; }\n${Array.from({ length: 202 }, (_, i) => `    value += ${i};`).join('\n')}\n    return nested();\n  };\n  window.MR = MR;\n})();\n`;
  const model = analyze(source, { kind: 'browser-iife', entry });
  const planned = plan(model, { entry, sourceSha256: sha256(source) });
  const text = '<script src="js/mr.js"></script>';
  const batch = emitter.emitBrowserBatch({ families: [{ source, model, plan: planned }],
    companions: new Map([['public/index.html', { text, sha256: sha256(text), mode: 0o644 }]]) });
  const manifest = batch.manifests.get(entry);
  const origin = manifest.functionOrigins.find(row => row.logicalName.endsWith('renderConversationEvent'));
  assert.ok(origin, 'assigned function origin exists beyond named splices');
  assert.ok(manifest.functionOrigins.some(row => row.logicalName.endsWith('renderConversationEvent>nested')));
  const baseline = { functions: { [origin.fromKey]: 415, [`${entry}::<anon>`]: 1012, 'sibling.js::keep': 300 } };
  const result = deriveFunctionRelocations({ source, model, plan: planned, manifest, files: batch.files, baseline });
  assert.deepEqual(result.refusals, []);
  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0].ceiling, 415);
  assert.deepEqual(result.retiredKeys, [`${entry}::<anon>`]);
  assert.ok(result.generated.every(row => row.own <= 200));
  const forged = { ...manifest, functionOrigins: [...manifest.functionOrigins, origin] };
  assert.ok(deriveFunctionRelocations({ source, model, plan: planned, manifest: forged, files: batch.files, baseline }).refusals.length);
});
