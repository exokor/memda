'use strict';
const S = require('../state');
const pwriteTree = require('../parts/01-write-tree');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
// The CTM project directory of THIS tree (packages/ctm/ here, packages/ctm/ in the OSS export),
// read from the one layout table, so the fixture trees are spelled the way the tools under test read them.
const CTM = require('../../../tools/lib-repo-layout').projectDirs(path.resolve(S.__dirname, '..')).ctm;

// The environment this file's ledger view is exercised under.
// tools/split-file/ledger-source-view.js#nativeOptions admits exactly the runner's own serialized Node
// defaults plus its FIXED preload list, and refuses every other launcher option -- the policy the
// ledger-549 cases below assert by appending an unknown preload of their own. The LAUNCHER's value is
// not test input: an agent shell exports `--require="/…/privacy-preload.cjs"`, and the hermetic
// runner injects its own preloads, which Node then re-serializes into every `node --test` child's
// process.execArgv -- so inheriting either one made the ledger refuse before a single assertion ran.
// This file pins the environment it means: no inherited NODE_OPTIONS, and the preload tokens
// dropped from execArgv while every other serialized default stays. Both are restored afterwards.
const LEDGER_AMBIENT_NODE_OPTIONS = process.env.NODE_OPTIONS;
const LEDGER_AMBIENT_EXEC_ARGV = process.execArgv;
test.before(() => {
  delete process.env.NODE_OPTIONS;
  process.execArgv = LEDGER_AMBIENT_EXEC_ARGV.filter((option) => !option.startsWith('--require='));
});
test.after(() => {
  if (LEDGER_AMBIENT_NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = LEDGER_AMBIENT_NODE_OPTIONS;
  process.execArgv = LEDGER_AMBIENT_EXEC_ARGV;
});



// Acceptance:
// applyLedgers on a fixture repo (idempotency, verify re-derivation),
// and --retarget-tests.
//
// No in-tree writes. The fixture described by tests/fixtures/split-file/ledgers/repo/README.md is
// written into a fresh os.tmpdir() directory per test (that directory is the fixture repository), so the
// production tree is never touched by a run of these tests.







{ const __split_t = require('node:child_process'); S.spawnSync = __split_t.spawnSync; }

S.ROOT = path.resolve(S.__dirname, '..');
{ const __split_t = require('../../../tools/split-file/ledgers.js'); S.applyLedgers = __split_t.applyLedgers; S.serializeLike = __split_t.serializeLike; S.relocationSpecFor = __split_t.relocationSpecFor; S.splitExemptionKey = __split_t.splitExemptionKey; S.candidateLedgers = __split_t.candidateLedgers; S.relocateTermAllowance = __split_t.relocateTermAllowance; }
{ const __split_t = require('../../../tools/split-file/verify.js'); S.verifyLedgers = __split_t.verifyLedgers; S.compareBytes = __split_t.compareBytes; }
{ const __split_t = require('../../../tools/split-file/retarget-tests.js'); S.runRetargetTests = __split_t.runRetargetTests; }


S.ENTRY = `${CTM}/tests/widget-suite.js`;
S.LAYOUT = `${CTM}/tests/widget`;
S.STATE = `${S.LAYOUT}/state.js`;
S.PART = `${S.LAYOUT}/parts/01.js`;
S.INIT = `${S.LAYOUT}/init/01.js`;

S.PINS = `${CTM}/lint/source-pins.json`;
// Asks bin/main-thread-lint.js for the site keys of the emitted tree, and that lint scans
// server.js / db.js / api-*.js / tools/lib/** / server/** -- not tests/. A moved main-thread site therefore
// has to land in one of those directories for the re-key to be observable, exactly as it does in a
// real split.
S.DEST = `${CTM}/lib/widget-store.js`;
S.EXEMPTIONS = `${CTM}/lib/main-thread-lint-exemptions.json`;
S.FS_CONFIG = `${CTM}/lint/file-size.config.json`;
S.FS_BASELINE = `${CTM}/lint/file-size-baseline.json`;
S.FS_FREEZE = `${CTM}/lint/file-size-freeze.json`;
S.SC_CONFIG = `${CTM}/lint/silent-catch.config.json`;
S.SC_BASELINE = `${CTM}/lint/silent-catch-baseline.json`;
S.QUARANTINE = `${CTM}/tests/quarantine.json`;

// ---------------------------------------------------------------------------------------------
// The fixture repository (see tests/fixtures/split-file/ledgers/repo/README.md)
// ---------------------------------------------------------------------------------------------

S.FIXTURE = {
  [S.ENTRY]: [
    "'use strict';",
    '',
    '// The POST-SPLIT entry: every declaration moved into ./widget/; this is the loader the emitted',
    '// tree requires in load order.',
    "require('./widget/parts/01.js');",
    "require('./widget/init/01.js');",
    '',
  ].join('\n'),

  [S.STATE]: [
    "'use strict';",
    '',
    'const state = { touches: 0 };',
    'state.touch = () => { state.touches += 1; };',
    'module.exports = state;',
    '',
  ].join('\n'),

  [S.PART]: [
    "'use strict';",
    '',
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const S = require('../state.js');",
    '',
    '// Moved verbatim out of tests/widget-suite.js by the splitter.',
    'function widgetRender(payload) {',
    '  S.touch();',
    "  return payload.map((row) => row.id).join(',');",
    '}',
    '',
    "test('widgetRender joins ids', () => {",
    "  assert.equal(widgetRender([{ id: 'a' }, { id: 'b' }]), 'a,b');",
    '});',
    '',
    '// The silent catch the split moved into this fragment.',
    'function swallow() {',
    "  try { return JSON.parse('{}'); } catch {}",
    '}',
    '',
    'module.exports = { widgetRender, swallow };',
    '',
  ].join('\n'),

  [S.INIT]: [
    "'use strict';",
    '',
    "const S = require('../state.js');",
    'S.init = true;',
    '',
  ].join('\n'),

  [S.DEST]: [
    "'use strict';",
    '',
    '// Moved verbatim out of tests/widget-suite.js by the splitter.',
    'function openStore(dir) {',
    '  if (!fs.existsSync(dir)) return dir;',
    "  const out = execFile('echo', [dir], () => {});",
    '  return out;',
    '}',
    '',
    'module.exports = { openStore };',
    '',
  ].join('\n'),

  [S.PINS]: `${JSON.stringify({
    pins: [
      {
        id: 'widget-render-joins-ids',
        target: 'tests/widget-suite.js',
        must: ['function widgetRender\\(payload\\)'],
        why: 'fixture',
      },
      {
        id: 'unrelated-pin-untouched',
        target: 'lib/other.js',
        must: ['never\\.matches\\.anything'],
        why: 'fixture',
      },
    ],
  }, null, 2)}\n`,

  [S.EXEMPTIONS]: `${JSON.stringify({
    version: 1,
    description: 'fixture',
    entries: [
      { key: "tests/widget-suite.js\tprocess-launch\texecFile(\tconst out = execFile('echo', [dir], () => {});", justification: 'fixture-exemption' },
      { key: 'tests/widget-suite.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(dir)) return dir;', justification: 'fixture-exemption-2' },
      { key: 'lib/other.js\tprocess-launch\tother(\tother();', justification: 'unrelated-exemption' },
    ],
  }, null, 2)}\n`,

  [S.FS_CONFIG]: `${JSON.stringify({
    roots: ['.'],
    include: ['*.js'],
    exclude: ['node_modules'],
    maxFileLines: 1500,
    baselinePath: 'file-size-baseline.json',
    freezePath: 'file-size-freeze.json',
    frozenFunctions: [
      { file: 'tests/widget-suite.js', name: 'widgetRender', startPattern: '^function widgetRender\\(' },
    ],
  }, null, 2)}\n`,

  [S.FS_BASELINE]: `${JSON.stringify({
    version: 1,
    functions: { 'tests/widget-suite.js::widgetRender': 6 },
    files: { 'tests/widget-suite.js': 12, 'lib/other.js': 40 },
  }, null, 2)}\n`,

  [S.FS_FREEZE]: `${JSON.stringify({
    version: 1,
    files: { 'tests/widget-suite.js': 12, 'lib/other.js': 40 },
  }, null, 2)}\n`,

  [S.SC_CONFIG]: `${JSON.stringify({
    roots: ['tests'],
    exclude: [],
    baselinePath: 'silent-catch-baseline.json',
    recognizedSinks: [],
  }, null, 2)}\n`,

  [S.SC_BASELINE]: `${JSON.stringify({
    version: 1,
    files: { 'tests/widget-suite.js': { 'empty-catch': 1, 'comment-catch': 0, 'noop-promise-catch': 0 } },
  }, null, 2)}\n`,

  [S.QUARANTINE]: `${JSON.stringify({
    entries: [
      {
        file: 'tests/widget-suite.js',
        test: 'widgetRender joins ids',
        evidence: 'fixture',
        owner: 'fixture',
        created: '2026-11-01',
        expires: '2026-12-01',
      },
    ],
  }, null, 2)}\n`,
};

S.PLAN = {
  entry: S.ENTRY,
  date: '2026-11-01',
  layout: { dir: S.LAYOUT, state: S.STATE, parts: ['01'], init: ['01'] },
  parts: [{ id: '01', alias: 'W01' }],
};

S.MANIFEST = {
  kind: 'node-test',
  files: [S.STATE, S.PART, S.INIT, S.DEST],
 // The test ledgers take their fragment set from this explicit list,
 // never from a `layoutDir` prefix. The fixture's `files` also carry the non-fragment destination
 // (DEST), which is exactly why the list is spelled out.
  fragments: [S.STATE, S.PART, S.INIT],
  names: { widgetRender: S.PART, swallow: S.PART },
};

// Runs the real silent-catch lint (its own relocation implementation) against the fixture tree; the
// fixture has no tools/ of its own, so the script is named by absolute path exactly like `applyLedgers`
// allows through `countBaselineLints`.
S.COUNT_LINTS = [{
  project: CTM,
  script: require('../../../packages/shared/repo-root').binScript('silent-catch-lint.js', S.ROOT, { root: S.ROOT }),
  config: S.SC_CONFIG,
  baseline: null,
}];

// ---------------------------------------------------------------------------------------------
// applyLedgers on the fixture repo
// ---------------------------------------------------------------------------------------------

test('Amended: an over-cap container keeps a lowered freeze entry and an oversize part is frozen at its size', () => {
 // The rewritten entry stays over the cap (a container like index.html keeps its markup), and the
 // emitter marked one part `oversize` (exactly one function longer than the cap): both get entries,
 // the entry's old value goes, and the total still moves down (fixture: 12 -> ~1612 is NOT lower,
 // which is exactly why the ledger test below asserts the tool's output and the isolation/lint tests assert
 // the commit-time total rule on realistic numbers).
  const padded = `${S.FIXTURE[S.ENTRY]}${'// pad\n'.repeat(1600)}`;
  const repo = pwriteTree.makeRepo({ ...S.FIXTURE, [S.ENTRY]: padded });
  try {
    const oversize = [{ file: `${CTM}/tests/widget/parts/01.js`, lines: 1800, name: 'widgetRender' }];
    const result = pwriteTree.runLedgers(repo, { manifest: { ...S.MANIFEST, oversize } });
    assert.deepEqual(result.manual, []);
    const fsFreeze = JSON.parse(pwriteTree.readFile(repo, S.FS_FREEZE));
    const entryLines = padded.split('\n').length - (padded.endsWith('\n') ? 1 : 0);
    assert.ok(entryLines > 1500, `fixture entry must be over the cap, got ${entryLines}`);
    assert.deepEqual(fsFreeze.files, {
      'lib/other.js': 40,
      'tests/widget-suite.js': entryLines,
      'tests/widget/parts/01.js': 1800,
    });
    const action = result.edits.find((edit) => edit.path === S.FS_FREEZE).action;
    assert.match(action, /container tests\/widget-suite\.js stays frozen at \d+; oversize tests\/widget\/parts\/01\.js frozen at 1800 \(widgetRender\)/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a @test-inputs header naming the entry gains the layout directory beside it; others untouched; re-run is a no-op', () => {
  const HEADER_TEST = `${CTM}/tests/widget-header.test.js`;
  const OTHER_TEST = `${CTM}/tests/other-header.test.js`;
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [HEADER_TEST]: "// @test-inputs: ./widget-suite.js ../lib/other.js\nrequire('node:test')('h', () => {});\n",
    [OTHER_TEST]: "// @test-inputs: ../lib/other.js\nrequire('node:test')('o', () => {});\n",
  });
  try {
    const first = pwriteTree.runLedgers(repo);
    assert.deepEqual(first.manual, []);
    const layoutRel = path.posix.relative(path.posix.dirname(HEADER_TEST), S.PLAN.layout.dir);
    assert.equal(pwriteTree.readFile(repo, HEADER_TEST).split('\n')[0], `// @test-inputs: ./widget-suite.js ../lib/other.js ${layoutRel.startsWith('.') ? layoutRel : `./${layoutRel}`}/`);
    assert.equal(pwriteTree.readFile(repo, OTHER_TEST).split('\n')[0], '// @test-inputs: ../lib/other.js');
    assert.ok(first.edits.some((edit) => edit.path === HEADER_TEST && /L-13b/.test(edit.action)));
    const before = pwriteTree.readFile(repo, HEADER_TEST);
    const second = pwriteTree.runLedgers(repo);
    assert.ok(!second.edits.some((edit) => edit.path === HEADER_TEST), 'a second pass does not re-add the token');
    assert.equal(pwriteTree.readFile(repo, HEADER_TEST), before);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a source binding on the entry is extended to every emitted file and the rebind fills the digests', () => {
  const POLICY = 'packages/installer/lib/runtime-closure-policy.json';
  const REBIND = 'tools/closure-policy-rebind.js';
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [REBIND]: fs.readFileSync(path.join(S.ROOT, REBIND), 'utf8'),
    [POLICY]: `${JSON.stringify({ sourceBindings: { [S.ENTRY]: 'stale' }, dynamicSites: [] }, null, 2)}\n`,
  });
  try {
    const result = pwriteTree.runLedgers(repo);
    assert.deepEqual(result.manual, []);
    const policy = JSON.parse(pwriteTree.readFile(repo, POLICY));
    const keys = Object.keys(policy.sourceBindings);
    for (const rel of [S.ENTRY, ...S.MANIFEST.files].filter((file) => fs.existsSync(path.join(repo, file)))) assert.ok(keys.includes(rel), `${rel} is bound`);
    assert.deepEqual(keys, [...keys].sort((a, b) => a.localeCompare(b)), 'bindings stay sorted');
    for (const [rel, digest] of Object.entries(policy.sourceBindings)) {
      if (!fs.existsSync(path.join(repo, rel))) continue; // a binding the fixture never materialised stays as the rebind left it
      const expected = crypto.createHash('sha256').update(fs.readFileSync(path.join(repo, rel))).digest('hex');
      assert.equal(digest, expected, `${rel} digest is the file's sha256 after the rebind`);
    }
    assert.ok(result.edits.some((edit) => edit.path === POLICY && /L-8b/.test(edit.action)));
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

// This is the cjs/browser pairing (seam-aware, line order); the node-test kind's sibling duplication is handled separately.
test('a dynamic-require declaration on the entry follows its site into the emitted part (seam-aware)', () => {
  const DECL = 'tests/dynamic-requires.json';
  const SEAM_PART = `${S.LAYOUT}/parts/02-seam.js`;
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [SEAM_PART]: "'use strict';\nconst S = require('../state.js');\nfunction load(name) {\n  return S.__require(name);\n}\nmodule.exports = { load };\n",
    [DECL]: `${JSON.stringify({ version: 1, sites: [
      { file: S.ENTRY, line: 7, kind: 'argument' },
      { file: 'lib/other.js', line: 3, kind: 'argument' },
    ] }, null, 2)}\n`,
  });
  try {
    const result = pwriteTree.runLedgers(repo, { manifest: { ...S.MANIFEST, kind: 'cjs', files: [...S.MANIFEST.files, SEAM_PART] } });
    const declared = JSON.parse(pwriteTree.readFile(repo, DECL)).sites;
    assert.deepEqual(declared[0], { file: SEAM_PART, line: 4, kind: 'argument' });
    assert.deepEqual(declared[1], { file: 'lib/other.js', line: 3, kind: 'argument' });
    assert.ok(result.edits.some((edit) => edit.path === DECL && /L-16/.test(edit.action)));
    assert.ok(!result.manual.some((item) => /L-16/.test(item)));
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

// The stabilization lint is tools-only (routed away from the OSS export); without it ledgers-ownership.js
// skips the stabilization ledger by design (its "Degraded (OSS)" branch), so there is nothing to prune in that tree.
function stabilizationLintPresent() {
  const ownership = require.resolve('../../../tools/split-file/ledgers-ownership.js');
  return fs.existsSync(path.join(path.dirname(ownership), '..', 'stabilization-lint.js'));
}

// A real canonical moved site, with the original policy still present in the fixture registry.
function addKnownOwnershipDestination(fixture, repo, representation, changePolicy = row => row) {
  const stabilization = require('../../../tools/stabilization-lint');
  const file = `${fixture.plan.layout.dir}/parts/${fixture.plan.parts[0].id}.js`;
  const scanned = stabilization.scanSourceFile(pwriteTree.readFile(repo, file), file, { repoRoot: repo })
    .find(row => row.kind === 'sqlite-writer' && row.locator.endsWith(':Database#1'));
  assert.ok(scanned);
  const original = fixture.rows.find(row => row.kind === scanned.kind && row.locator === `${fixture.entry}:Database#1`);
  assert.ok(original);
  const { source: originalSource, ...registration } = original;
  const { source: movedSource, ...target } = scanned;
  const known = changePolicy({ ...registration, ...target });
  const { fingerprint, locator, ...policy } = known;
  const authority = representation === 'family'
    ? { ...policy, id: 'known-moved-destination', fingerprints: [fingerprint] } : known;
  const document = JSON.parse(pwriteTree.readFile(repo, fixture.registryRel));
  assert.ok(document.registrations.some(row => row.fingerprint === original.fingerprint));
  document[representation === 'family' ? 'families' : 'registrations'].push(authority);
  fs.writeFileSync(path.join(repo, fixture.registryRel), JSON.stringify(document, null, 2) + '\n');
  return { original, target, authority };
}

// Diagnostic only: this guard exercises the current scanner behind the existing complete-AST
// parser. It does not supply the typed accessor classifier or qualify the occurrence proof.
test('Diagnostic: complete-module classification rejects open wrapper prefixes', (t) => {
  if (!stabilizationLintPresent()) {
    t.skip('the stabilization lint is absent in this tree; this ledger is skipped by design');
    return;
  }
  const stabilization = require('../../../tools/stabilization-lint');
  const { assertEmittedParses } = require('../../../tools/split-file/rewrite-ops');
  const file = 'bin/ownership-occurrences.cjs';
  const source = ['module.exports = function(S) {',
    '  const first = process.env.MEMDA_NOTARIZED_NODE;',
    '  const second = process.env.MEMDA_NOTARIZED_NODE;',
    '  setTimeout(() => {}, 30000); setTimeout(() => {}, 30000);',
    '  return [first, second, S];', '};', ''].join('\n');
  let classifications = 0;
  const guardedScan = text => {
    assertEmittedParses(new Map([[file, text]]));
    classifications += 1;
    return stabilization.scanSourceFile(text, file, { repoRoot: S.ROOT });
  };
  const surfaces = guardedScan(source);
  assert.equal(surfaces.filter(row => row.kind === 'feature-flag').length, 1,
    'two raw occurrences collapse to one policy identity in the current public scan');
  assert.equal(surfaces.filter(row => row.kind === 'recovery-timer').length, 2);
  const prefix = source.slice(0, source.indexOf('  return '));
  assert.throws(() => guardedScan(prefix), { code: 'emitted-unparsable' },
    'a prefix inside module.exports = function(S) is not a complete module');
  assert.equal(classifications, 1, 'the incomplete prefix must never reach classification');
});

test('preserves each native probe and DDL occurrence policy through canonical ranges', (t) => {
  if (!stabilizationLintPresent()) {
    t.skip('the stabilization lint is absent in this tree; this ledger is skipped by design');
    return;
  }
  const stabilization = require('../../../tools/stabilization-lint');
  const fixture = pwriteTree.ownershipRelocationFixture();
  const repo = pwriteTree.makeRepo(fixture.files);
  try {
    const result = S.applyLedgers({ ...fixture, repoRoot: repo, countBaselineLints: [] });
    assert.deepEqual(result.manual, []);
    assert.deepEqual(result.failures, []);
    const document = JSON.parse(pwriteTree.readFile(repo, fixture.registryRel));
    assert.deepEqual(document.note, fixture.registry.note);
    assert.deepEqual(document.registrations.find(row => row.fingerprint === fixture.unrelated.fingerprint), fixture.unrelated);
    assert.deepEqual(document.registrations.filter(row => row.fingerprint === fixture.stable.fingerprint), [fixture.stable],
      'the repeated unchanged global policy row remains exact and is never re-registered');
    assert.deepEqual(document.families.map(family => family.fingerprints), [[], [fixture.unrelated.fingerprint]],
      'only original-bound obsolete grandfathered keys retire; live keys remain');
    const processSurfaces = fixture.manifest.files.flatMap(file =>
      stabilization.scanSourceFile(pwriteTree.readFile(repo, file), file, { repoRoot: repo }))
      .filter(row => row.kind === 'process-role');
    assert.equal(processSurfaces.length, 1);
    const { source: processSource, ...processSurface } = processSurfaces[0];
    const { id, fingerprints, ...processPolicy } = fixture.registry.families[0];
    assert.deepEqual(document.registrations.find(row => row.fingerprint === processSurface.fingerprint),
      { ...processSurface, ...processPolicy }, 'the relocated child_process import retains its exact grandfathered policy');
    const destinations = [fixture.plan.parts[0], fixture.plan.parts[1]].map(part =>
      `${fixture.plan.layout.dir}/parts/${part.id}.js`);
    for (const file of destinations) {
      const flag = stabilization.scanSourceFile(pwriteTree.readFile(repo, file), file, { repoRoot: repo })
        .find(row => row.fingerprint === fixture.stable.fingerprint);
      assert.ok(flag, 'both authenticated canonical parts read the same original global identity');
      assert.equal(flag.locator, fixture.stable.locator);
      assert.equal(flag.kind, fixture.stable.kind);
    }
    for (const row of fixture.rows) {
      const suffix = row.locator.slice(fixture.entry.length + 1);
      const ordinal = Number(suffix.split('#')[1]);
      const part = row.kind === 'sqlite-writer' ? ordinal - 1 : ordinal === 1 ? 0 : 1;
      const local = row.kind === 'sqlite-writer' || ordinal === 1 ? 1 : ordinal - 1;
      const locator = `${destinations[part]}:${suffix.split('#')[0]}#${local}`;
      const actual = document.registrations.find(candidate => candidate.locator === locator && candidate.kind === row.kind);
      const scanned = stabilization.scanSourceFile(pwriteTree.readFile(repo, destinations[part]), destinations[part], { repoRoot: repo })
        .find(candidate => candidate.locator === locator && candidate.kind === row.kind);
      assert.ok(scanned);
      const { source, ...registration } = row;
      assert.deepEqual(actual, { ...registration, fingerprint: scanned.fingerprint, locator });
    }
    const first = pwriteTree.readFile(repo, fixture.registryRel);
    const second = S.applyLedgers({ ...fixture, repoRoot: repo, countBaselineLints: [] });
    assert.deepEqual(second.manual, []);
    assert.equal(pwriteTree.readFile(repo, fixture.registryRel), first, 'an authenticated second pass is a no-op');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('full-source proof covers repeated global occurrences and identical init statements', (t) => {
  if (!stabilizationLintPresent()) {
    t.skip('the stabilization lint is absent in this tree; this ledger is skipped by design');
    return;
  }
  const stabilization = require('../../../tools/stabilization-lint');
  const { ownershipRelocation } = require('../../../tools/split-file/ownership-relocation');
  const fixture = pwriteTree.ownershipRelocationFixture({ repeatedInitializers: true });
  const repo = pwriteTree.makeRepo(fixture.files);
  try {
    const allowed = new Set([fixture.originalSource, ...fixture.manifest.files.map(file => pwriteTree.readFile(repo, file))]);
    const calls = [];
    const scanner = { ...stabilization };
    for (const api of ['scanSourceFile', 'scanFeatureFlagOccurrences']) {
      scanner[api] = (text, file, options) => {
        assert.ok(allowed.has(text), `${api} must receive a complete original or physical module`);
        assert.equal(options?.repoRoot, repo, `${api} must receive its actual root`);
        calls.push({ api, text, file });
        return stabilization[api](text, file, options);
      };
    }
    const originals = scanner.scanSourceFile(fixture.originalSource, fixture.entry, { repoRoot: repo });
    const pairs = ownershipRelocation(pwriteTree.ownershipProofContext(fixture, repo), scanner, originals, []);
    assert.equal(pairs.get(fixture.stable.fingerprint).fingerprint, fixture.stable.fingerprint,
      'unchanged global identity must participate in the total occurrence proof');
    for (const call of calls) assert.equal(calls.filter(other => other.api === call.api && other.text === call.text && other.file === call.file).length, 1);
    const result = S.applyLedgers({ ...fixture, repoRoot: repo, countBaselineLints: [] });
    assert.deepEqual(result.manual, []);
    assert.deepEqual(result.failures, []);
    const document = JSON.parse(pwriteTree.readFile(repo, fixture.registryRel));
    for (const row of fixture.companions) {
      const actual = document.registrations.find(next => next.transition?.evidence === row.transition.evidence);
      assert.ok(actual, 'identical statements retain their distinct original policies');
      assert.deepEqual(actual, { ...row, fingerprint: actual.fingerprint, locator: actual.locator });
      assert.notEqual(actual.fingerprint, row.fingerprint, 'the physical statement gets its canonical moved identity');
    }
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('typed alias occurrences keep outer scope and require the actual physical repoRoot', (t) => {
  if (!stabilizationLintPresent()) {
    t.skip('the stabilization lint is absent in this tree; this ledger is skipped by design');
    return;
  }
  const stabilization = require('../../../tools/stabilization-lint');
  const { ownershipRelocation } = require('../../../tools/split-file/ownership-relocation');
  const fixture = pwriteTree.ownershipRelocationFixture({ typed: true });
  const repo = pwriteTree.makeRepo(fixture.files);
  const wrong = pwriteTree.makeRepo(Object.fromEntries(fixture.manifest.files.map(file => [file, fixture.files[file]])));
  try {
    const originals = stabilization.scanSourceFile(fixture.originalSource, fixture.entry, { repoRoot: repo });
    const flag = originals.find(row => row.locator === 'CTM_L9_TYPED');
    assert.ok(flag, 'the real full-module scanner resolves the closure-local accessor binding');
    assert.equal(stabilization.scanFeatureFlagOccurrences(fixture.originalSource, fixture.entry, { repoRoot: repo })
      .filter(row => row.fingerprint === flag.fingerprint).length, 2);
    assert.equal(stabilization.scanFeatureFlagOccurrences(fixture.originalSource, fixture.entry, { repoRoot: wrong })
      .filter(row => row.fingerprint === flag.fingerprint).length, 0, 'a root without the canonical module attests no typed reads');
    const pairs = ownershipRelocation(pwriteTree.ownershipProofContext(fixture, repo), stabilization, originals, []);
    assert.equal(pairs.get(flag.fingerprint)?.fingerprint, flag.fingerprint);
    assert.throws(() => ownershipRelocation(pwriteTree.ownershipProofContext(fixture, repo, { writeRoot: wrong }), stabilization, originals, []),
      /occurrence kinds changed/, 'identical authenticated bytes under the wrong module root cannot prove the typed occurrences');
    const result = S.applyLedgers({ ...fixture, repoRoot: repo, countBaselineLints: [] });
    assert.deepEqual(result.manual, []);
    const document = JSON.parse(pwriteTree.readFile(repo, fixture.registryRel));
    const policy = fixture.companions.find(row => row.fingerprint === flag.fingerprint);
    assert.deepEqual(document.registrations.filter(row => row.fingerprint === flag.fingerprint), [policy]);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(wrong, { recursive: true, force: true }); }
});

test('authentic forwarded flags join physical occurrences once without changing policy', (t) => {
  if (!stabilizationLintPresent()) {
    t.skip('the stabilization lint is absent in this tree; this ledger is skipped by design');
    return;
  }
  const stabilization = require('../../../tools/stabilization-lint');
  const { ownershipRelocation } = require('../../../tools/split-file/ownership-relocation');
  const fixture = pwriteTree.ownershipRelocationFixture({ forwardedTyped: true });
  const repo = pwriteTree.makeRepo(fixture.files);
  try {
    const originals = stabilization.scanSourceFile(fixture.originalSource, fixture.entry, { repoRoot: repo });
    const flag = originals.find(row => row.locator === 'CTM_L9_TYPED');
    assert.ok(flag);
    const direct = fixture.manifest.files.flatMap(file => stabilization.scanFeatureFlagOccurrences(
      pwriteTree.readFile(repo, file), file, { repoRoot: repo }));
    assert.equal(direct.filter(row => row.fingerprint === flag.fingerprint).length, 0,
      'physical namespace forwarding requires the authenticated owner API');
    const owned = stabilization.scanOwnedFeatureFlagOccurrences(repo)
      .filter(row => row.fingerprint === flag.fingerprint);
    assert.equal(owned.length, 2);
    assert.equal(new Set(owned.map(row => row.source)).size, 2);
    assert.ok(owned.every(row => row.owner === fixture.entry && row.channel === 'owned-typed-accessor'));
    let queries = 0;
    const scanner = { ...stabilization, scanOwnedFeatureFlagOccurrences(root) {
      queries++;
      assert.equal(root, repo);
      return stabilization.scanOwnedFeatureFlagOccurrences(root);
    } };
    const pairs = ownershipRelocation(pwriteTree.ownershipProofContext(fixture, repo), scanner, originals, []);
    assert.equal(queries, 1, 'one complete actual-root query supplies all members');
    assert.equal(pairs.get(flag.fingerprint)?.fingerprint, flag.fingerprint);
    const result = S.applyLedgers({ ...fixture, repoRoot: repo, countBaselineLints: [] });
    assert.deepEqual(result.manual, []);
    assert.deepEqual(result.failures, []);
    const document = JSON.parse(pwriteTree.readFile(repo, fixture.registryRel));
    const policy = fixture.companions.find(row => row.fingerprint === flag.fingerprint);
    assert.deepEqual(document.registrations.filter(row => row.fingerprint === flag.fingerprint), [policy]);
    assert.deepEqual(document.note, fixture.registry.note);
    assert.deepEqual(document.registrations.find(row => row.fingerprint === fixture.unrelated.fingerprint), fixture.unrelated);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('known moved policies preserve exact registration and family authority', (t) => {
  if (!stabilizationLintPresent()) {
    t.skip('the stabilization lint is absent in this tree; this ledger is skipped by design');
    return;
  }
  for (const representation of ['registration', 'family']) {
    const fixture = pwriteTree.ownershipRelocationFixture();
    const repo = pwriteTree.makeRepo(fixture.files);
    try {
      const { original, target, authority } = addKnownOwnershipDestination(fixture, repo, representation);
      const result = S.applyLedgers({ ...fixture, repoRoot: repo, countBaselineLints: [] });
      assert.deepEqual(result.manual, []);
      assert.deepEqual(result.failures, []);
      const document = JSON.parse(pwriteTree.readFile(repo, fixture.registryRel));
      assert.ok(!document.registrations.some(row => row.fingerprint === original.fingerprint));
      const retained = representation === 'family'
        ? document.families.filter(row => row.fingerprints.includes(target.fingerprint))
        : document.registrations.filter(row => row.fingerprint === target.fingerprint);
      assert.deepEqual(retained, [authority], `${representation}: the exact known policy remains unchanged`);
      assert.deepEqual(document.registrations.find(row => row.fingerprint === fixture.stable.fingerprint), fixture.stable);
      assert.deepEqual(document.registrations.find(row => row.fingerprint === fixture.unrelated.fingerprint), fixture.unrelated);
      for (const file of fixture.manifest.files) assert.equal(pwriteTree.readFile(repo, file), fixture.files[file]);
      const first = pwriteTree.readFile(repo, fixture.registryRel);
      const second = S.applyLedgers({ ...fixture, repoRoot: repo, countBaselineLints: [] });
      assert.deepEqual(second, { edits: [], manual: [], failures: [] });
      assert.equal(pwriteTree.readFile(repo, fixture.registryRel), first, 'a second pass does not reconstruct retired source policy');
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  }
});

test('refuses missing, ambiguous, tampered and nonbijective origin proofs before registry write', async (t) => {
  if (!stabilizationLintPresent()) {
    t.skip('the stabilization lint is absent in this tree; this ledger is skipped by design');
    return;
  }
  const cases = [
    ...['registration', 'family'].map(representation => ({ name: `conflicting known moved ${representation}`,
      expected: /known destination policy differs/, prepare: (fixture, repo) => {
        addKnownOwnershipDestination(fixture, repo, representation, row => ({ ...row, authority: 'conflicting destination owner',
          transition: { ...row.transition, mode: 'consolidate', target: 'other/owner.js', evidence: 'conflicting destination evidence' } }));
      } })),
    { name: 'known moved family kind mismatch', expected: /prior policy kind/, prepare: (fixture, repo) => {
      addKnownOwnershipDestination(fixture, repo, 'family', row => ({ ...row, kind: 'feature-flag' }));
    } },
    { name: 'known moved undefined versus null transition', expected: /known destination policy differs/, prepare: (fixture, repo) => {
      const { original } = addKnownOwnershipDestination(fixture, repo, 'registration', row => ({ ...row, transition: null }));
      const document = JSON.parse(pwriteTree.readFile(repo, fixture.registryRel));
      delete document.registrations.find(row => row.fingerprint === original.fingerprint).transition;
      fs.writeFileSync(path.join(repo, fixture.registryRel), JSON.stringify(document, null, 2) + '\n');
    } },
    { name: 'ambiguous known moved authority', expected: /missing or ambiguous prior policy/, prepare: (fixture, repo) => {
      addKnownOwnershipDestination(fixture, repo, 'registration');
      addKnownOwnershipDestination(fixture, repo, 'family');
    } },
    { name: 'byte-equal emitted leaf symlink', expected: /symlink in emitted path/, prepare: (fixture, repo) => {
      const file = fixture.manifest.files.find(file => file.includes('/parts/'));
      const target = path.join(repo, 'physical-leaf-target.js'), leaf = path.join(repo, file);
      fs.renameSync(leaf, target);
      fs.symlinkSync(path.relative(path.dirname(leaf), target), leaf);
      assert.equal(pwriteTree.readFile(repo, file), fixture.files[file], 'the symlink preserves exact canonical bytes');
    } },
    { name: 'byte-equal emitted parent directory symlink', expected: /symlink in emitted path/, prepare: (fixture, repo) => {
      const file = fixture.manifest.files.find(file => file.includes('/parts/'));
      const parent = path.dirname(path.join(repo, file)), target = path.join(repo, 'physical-parts-target');
      fs.renameSync(parent, target);
      fs.symlinkSync(path.relative(path.dirname(parent), target), parent, 'dir');
      assert.equal(pwriteTree.readFile(repo, file), fixture.files[file], 'the linked parent preserves exact canonical bytes');
    } },
    { name: 'unmanifested layout directory symlink', expected: /symlink in emitted layout/, prepare: (fixture, repo) => {
      fs.symlinkSync('parts', path.join(repo, fixture.plan.layout.dir, 'linked-extra'), 'dir');
    } },
    { name: 'shared-line statement ambiguity', options: { sharedLineInitializers: true },
      expected: /ambiguous or missing statement line anchor/, change: () => {} },
    { name: 'missing original', change: fixture => { delete fixture.originalSource; } },
    { name: 'stale digest', change: fixture => { fixture.originalSource += '// changed\n'; } },
    { name: 'missing emitted site', change: fixture => { delete fixture.files[fixture.manifest.files.find(file => file.includes('/parts/'))]; } },
    { name: 'tampered emitted bytes', change: fixture => {
      const file = fixture.manifest.files.find(file => file.includes('/parts/'));
      fixture.files[file] = fixture.files[file].replace('first_probe', 'different_probe');
    } },
    { name: 'extra actual site', change: fixture => {
      fixture.files[`${fixture.plan.layout.dir}/parts/extra.js`] = "new Database(':memory:');\n";
    } },
    { name: 'missing stable identity', change: fixture => {
      for (const file of fixture.manifest.files) {
        fixture.files[file] = fixture.files[file].replaceAll('process.env.MEMDA_NOTARIZED_NODE', 'false');
      }
    } },
    { name: 'new global identity', change: fixture => {
      const file = fixture.manifest.files.find(file => file.includes('/parts/'));
      fixture.files[file] = fixture.files[file].replace('MEMDA_NOTARIZED_NODE', 'MEMDA_UNPROVEN_L9');
    } },
    { name: 'unproved repeated stable identity', change: fixture => {
      fixture.files[`${fixture.plan.layout.dir}/zz-extra.js`] = 'process.env.MEMDA_NOTARIZED_NODE;\n';
    } },
    { name: 'ambiguous prior registration', change: fixture => {
      const document = JSON.parse(fixture.files[fixture.registryRel]);
      document.registrations.push({ ...fixture.rows[0], authority: 'conflicting policy' });
      fixture.files[fixture.registryRel] = JSON.stringify(document, null, 2) + '\n';
    } },
    { name: 'ambiguous unchanged policy', change: fixture => {
      const document = JSON.parse(fixture.files[fixture.registryRel]);
      document.registrations.push({ ...fixture.stable, authority: 'conflicting global policy' });
      fixture.files[fixture.registryRel] = JSON.stringify(document, null, 2) + '\n';
    } },
    { name: 'duplicated emitted file', change: fixture => {
      fixture.manifest.files.push(fixture.manifest.files[0]);
    } },
    { name: 'nonbijective plan', change: fixture => {
      fixture.plan.parts[1].ranges = fixture.plan.parts[0].ranges;
      fixture.plan.parts[1].names = fixture.plan.parts[0].names;
    } },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, () => {
      const fixture = pwriteTree.ownershipRelocationFixture(scenario.options);
      scenario.change?.(fixture);
      const repo = pwriteTree.makeRepo(fixture.files);
      try {
        scenario.prepare?.(fixture, repo);
        const before = pwriteTree.readFile(repo, fixture.registryRel);
        const result = S.applyLedgers({ ...fixture, repoRoot: repo, countBaselineLints: [] });
        assert.ok(result.manual.some(line => /L-9/.test(line)), `${scenario.name}: ${JSON.stringify(result)}`);
        if (scenario.expected) assert.ok(result.manual.some(line => scenario.expected.test(line)), result.manual.join('\n'));
        assert.ok(result.failures.some(row => row.path === fixture.registryRel), scenario.name);
        assert.equal(pwriteTree.readFile(repo, fixture.registryRel), before, scenario.name);
        assert.ok(!result.edits.some(row => row.path === fixture.registryRel), scenario.name);
      } finally { fs.rmSync(repo, { recursive: true, force: true }); }
    });
  }
});

test('Prune: the entry\'s stale registration and the grandfathered key its original source produced are removed; unrelated rows and unattributed keys stay', (t) => {
  if (!stabilizationLintPresent()) {
    t.skip('the stabilization lint is absent in this tree; this ledger is skipped by design');
    return;
  }
  const REGISTRY = 'release/ownership-registry.json';
 // Keep the pruning assertions, with real moved sites when original bytes are supplied.
 // A missing original can still prune a stale locator, but cannot attribute a family key.
  const entry = 'bin/widget-prune.js';
  const fp = (kind, locator) => `${kind}:${crypto.createHash('sha256').update(`${kind}\0${locator}`).digest('hex')}`;
  const original = "'use strict';\nsetTimeout(() => {}, 10);\nsetTimeout(() => {}, 20);\n";
  const sourceSha256 = crypto.createHash('sha256').update(original).digest('hex');
  const { buildModelFor, emitCjs } = require('../../../tools/split-file/emit-cjs');
  const model = buildModelFor(original, entry);
  const plan = require('../../../tools/split-file/plan').plan(model, { entry, sourceSha256, layoutDir: 'bin/widget-prune' });
  const emitted = emitCjs({ source: original, model, plan });
  const attributed = fp('recovery-timer', `${entry}:setTimeout#2`);
  const unattributed = fp('recovery-timer', 'lib/elsewhere.js:setTimeout#7');
  const unrelated = { fingerprint: fp('process-role', 'lib/elsewhere.js:node:child_process'), kind: 'process-role', locator: 'lib/elsewhere.js:node:child_process', capabilityId: 'x', refactorRequirement: 'RR-1', authority: 'a', contractScenarios: [] };
  const registry = () => `${JSON.stringify({ schemaVersion: 1, families: [{ ...unrelated, id: 'ctm-recovery-timers', kind: 'recovery-timer', fingerprints: [attributed, unattributed] }], registrations: [
    { ...unrelated },
    { ...unrelated, fingerprint: fp('recovery-timer', `${entry}:setTimeout#1`), kind: 'recovery-timer', locator: `${entry}:setTimeout#1` },
  ] }, null, 2)}\n`;
  for (const withOriginal of [true, false]) {
    const repo = pwriteTree.makeRepo({ ...(withOriginal ? Object.fromEntries(emitted.files) : { [entry]: "'use strict';\n" }), [REGISTRY]: registry() });
    try {
      const result = S.applyLedgers({ repoRoot: repo, plan, countBaselineLints: [],
        manifest: withOriginal ? emitted.manifest : { kind: 'cjs', files: [entry] },
        ...(withOriginal ? { originalSource: original } : {}) });
      assert.ok(!result.manual.some((item) => /L-9/.test(item)), result.manual.join('\n'));
      const document = JSON.parse(pwriteTree.readFile(repo, REGISTRY));
      assert.ok(document.registrations.some((row) => row.locator === unrelated.locator), 'an unrelated row stays');
      assert.ok(!document.registrations.some((row) => row.locator.startsWith(`${entry}:`)), 'the entry\'s stale row goes');
      assert.deepEqual(document.families[0].fingerprints, withOriginal ? [unattributed] : [attributed, unattributed],
        withOriginal ? 'the key the original produced goes, the unattributed key stays' : 'without the original no family key is attributable to the entry');
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  }
});

test('fan-out file, memory-guard roots+files, and H-5 rows follow the split', () => {
  const DELIVERY = `${CTM}/lint/delivery-contract.config.json`;
  const GUARDS = `${CTM}/lint/memory-guard-default.config.json`;
  const HYGIENE = `${CTM}/lint/test-hygiene-baseline.json`;
  const PART = `${S.LAYOUT}/parts/01.js`;
  const INIT = `${S.LAYOUT}/init/01.js`;
  const RETARGETED = `${CTM}/tests/reads-widget-text.test.js`;
  const partText = `${S.FIXTURE[PART]}\nfunction fanout(msg) {\n  if (msg.type === 'frame') {\n    return 1;\n  }\n}\n`;
  const initText = `${S.FIXTURE[INIT]}\nS.widgetCap = Number(process.env.CTM_WIDGET_MAX) || 5;\n`;
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [PART]: partText,
    [INIT]: initText,
    [DELIVERY]: `${JSON.stringify({ frameFanoutFile: 'tests/widget-suite.js', frameFanoutAnchor: "if (msg.type === 'frame') {" }, null, 2)}\n`,
    [GUARDS]: `${JSON.stringify({ roots: ['lib', 'tests/widget-suite.js'], exclude: [], prefixes: ['CTM_WIDGET_'], guards: { CTM_WIDGET_MAX: { file: 'tests/widget-suite.js', form: 'default-on', note: 'fixture' } } }, null, 2)}\n`,
    [HYGIENE]: `${JSON.stringify({ 'H-5': ['tests-integration/other.test.js#0123456789'] }, null, 2)}\n`,
    [RETARGETED]: `'use strict';\nconst text = require('./helpers/source-slice').readLogicalSource('${S.ENTRY}');\nrequire('node:test')('reads', () => { if (!text) throw new Error('x'); });\n`,
    [`${CTM}/tests/unrelated-pure-reader.test.js`]: `'use strict';\nconst text = require('./helpers/source-slice').readLogicalSource('lib/unrelated.js');\nrequire('node:test')('reads', () => { if (!text) throw new Error('x'); });\n`,
    [`${CTM}/tests/unknown-pure-reader.test.js`]: `'use strict';\nconst text = require('./helpers/source-slice').readLogicalSource(process.argv[2]);\nrequire('node:test')('reads', () => { if (!text) throw new Error('x'); });\n`,
  });
  try {
    const result = pwriteTree.runLedgers(repo);
    assert.ok(!result.manual.some((item) => /L-7b|L-17|L-14b/.test(item)), result.manual.join('\n'));
    assert.equal(JSON.parse(pwriteTree.readFile(repo, DELIVERY)).frameFanoutFile, 'tests/widget/parts/01.js');
    const guards = JSON.parse(pwriteTree.readFile(repo, GUARDS));
    assert.deepEqual(guards.roots, ['lib', 'tests/widget-suite.js', 'tests/widget']);
    assert.equal(guards.guards.CTM_WIDGET_MAX.file, 'tests/widget/init/01.js');
    const h5 = JSON.parse(pwriteTree.readFile(repo, HYGIENE))['H-5'];
    assert.ok(h5.includes('tests-integration/other.test.js#0123456789'), 'existing rows stay');
    const added = h5.filter((row) => row.startsWith('tests/reads-widget-text.test.js#'));
    assert.equal(added.length, 1, `one H-5 row for the retargeted pure-source test (got ${JSON.stringify(h5)})`);
    assert.match(added[0], /#[0-9a-f]{10}$/);
    assert.equal(h5.some(row => /unrelated-pure-reader|unknown-pure-reader/.test(row)), false,
      'unrelated and unresolved existing pure readers cannot gain a companion allowance');
    assert.equal(h5.length, 2, 'only the one existing row plus this split reader are retained');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('applyLedgers retargets every path-keyed ledger of the fixture split', () => {
  const repo = pwriteTree.makeRepo(S.FIXTURE);
  try {
    const result = pwriteTree.runLedgers(repo);

    assert.deepEqual(result.manual, []);
    assert.deepEqual(result.edits.map((edit) => edit.path), [
      S.PINS,
      S.EXEMPTIONS,
      S.FS_CONFIG,
      S.FS_BASELINE,
      S.FS_FREEZE,
      S.SC_BASELINE,
      S.QUARANTINE,
    ]);

 // The pin whose target is the entry follows the code; the unrelated pin is untouched.
    const pins = JSON.parse(pwriteTree.readFile(repo, S.PINS));
    assert.equal(pins.pins[0].target, 'tests/widget/parts/01.js');
    assert.equal(pins.pins[1].target, 'lib/other.js');
    assert.equal(pins.pins[0].why, 'fixture');

 // The exemption key is re-keyed onto the emitted file, keeping category/token/text/justification.
 // The token and the text come from the lint's own scan of the emitted tree, so the key is exactly
 // what bin/main-thread-lint.js will compute for it.
    const exemptions = JSON.parse(pwriteTree.readFile(repo, S.EXEMPTIONS));
    const rekeyed = S.splitExemptionKey(exemptions.entries[0].key);
    assert.equal(rekeyed.rel, 'lib/widget-store.js');
    assert.equal(rekeyed.category, 'process-launch');
    assert.equal(rekeyed.token, 'execFile(');
    assert.equal(rekeyed.text, "const out = execFile('echo', [dir], () => {});");
    assert.equal(exemptions.entries[0].justification, 'fixture-exemption');
    const syncKey = S.splitExemptionKey(exemptions.entries[1].key);
    assert.equal(syncKey.rel, 'lib/widget-store.js');
    assert.equal(syncKey.category, 'sync-api');
    assert.equal(syncKey.token, 'fs.existsSync(');
    assert.equal(syncKey.text, 'if (!fs.existsSync(dir)) return dir;');
    assert.equal(exemptions.entries[1].justification, 'fixture-exemption-2');
    assert.equal(exemptions.entries[2].key, 'lib/other.js\tprocess-launch\tother(\tother();');

 // Frozen function + baseline function key follow manifest.names; the entry's file rows go.
    const fsConfig = JSON.parse(pwriteTree.readFile(repo, S.FS_CONFIG));
    assert.equal(fsConfig.frozenFunctions[0].file, 'tests/widget/parts/01.js');
    assert.equal(fsConfig.frozenFunctions[0].name, 'widgetRender');
    assert.equal(fsConfig.maxFileLines, 1500);

    const fsBaseline = JSON.parse(pwriteTree.readFile(repo, S.FS_BASELINE));
    assert.deepEqual(fsBaseline.functions, { 'tests/widget/parts/01.js::widgetRender': 6 });
    assert.deepEqual(fsBaseline.files, { 'lib/other.js': 40 });

    const fsFreeze = JSON.parse(pwriteTree.readFile(repo, S.FS_FREEZE));
    assert.deepEqual(fsFreeze.files, { 'lib/other.js': 40 });

 // The count baseline's cohort row moves to the destination, ceilings recorded.
    const scBaseline = JSON.parse(pwriteTree.readFile(repo, S.SC_BASELINE));
    assert.equal(scBaseline.files['tests/widget-suite.js'], undefined);
    assert.equal(scBaseline.files['tests/widget/parts/01.js']['empty-catch'], 1);
    assert.equal(scBaseline.relocations[0].source, 'tests/widget-suite.js');
    assert.deepEqual(scBaseline.relocations[0].destinations, ['tests/widget/parts', 'tests/widget/init']);

 // The quarantine row follows the fragment that holds the named test.
    const quarantine = JSON.parse(pwriteTree.readFile(repo, S.QUARANTINE));
    assert.equal(quarantine.entries[0].file, 'tests/widget/parts/01.js');
    assert.equal(quarantine.entries[0].test, 'widgetRender joins ids');

 // The emitted fragments themselves are never rewritten by the ledger pass.
    assert.equal(pwriteTree.readFile(repo, S.PART), S.FIXTURE[S.PART]);
    assert.equal(pwriteTree.readFile(repo, S.ENTRY), S.FIXTURE[S.ENTRY]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the ledger writes keep the file\'s own indentation, key order and trailing newline', () => {
  const repo = pwriteTree.makeRepo(S.FIXTURE);
  try {
    pwriteTree.runLedgers(repo);
    const raw = pwriteTree.readFile(repo, S.FS_BASELINE);
    assert.ok(raw.startsWith('{\n  "version": 1,\n'), `deliberate: 2-space indent preserved, got ${JSON.stringify(raw.slice(0, 40))}`);
    assert.ok(raw.endsWith('}\n'), 'deliberate: trailing newline preserved');
 // Key order: version, functions, files — the entry row is deleted, not re-appended.
    assert.deepEqual(Object.keys(JSON.parse(raw)), ['version', 'functions', 'files']);
    assert.equal(S.serializeLike(JSON.parse(raw), raw), raw, 'serializeLike is a fixed point of its own output');
    assert.equal(S.relocationSpecFor({ entry: S.ENTRY, layoutDir: S.LAYOUT, files: [], writeRoot: '', root: '' }),
      'tests/widget-suite.js=tests/widget/parts,tests/widget/init');
 // The ROOT variant (layout-literal-lint's project is the repository itself) spells both sides
 // relative to the root, and the CTM default above is unchanged by that second parameter.
    assert.equal(S.relocationSpecFor({ entry: S.ENTRY, layoutDir: S.LAYOUT, files: [], writeRoot: '', root: '' }, ''),
      `${S.ENTRY}=${S.LAYOUT}/parts,${S.LAYOUT}/init`);
    assert.equal(S.relocationSpecFor({ entry: S.ENTRY, layoutDir: S.LAYOUT, files: [], writeRoot: '', root: '' }, CTM),
      'tests/widget-suite.js=tests/widget/parts,tests/widget/init');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('re-running applyLedgers on the same tree is a no-op', () => {
  const repo = pwriteTree.makeRepo(S.FIXTURE);
  try {
    pwriteTree.runLedgers(repo);
    const before = Object.fromEntries(Object.keys(S.FIXTURE).map((rel) => [rel, pwriteTree.readFile(repo, rel)]));
    const second = pwriteTree.runLedgers(repo);
    assert.deepEqual(second.edits, []);
    assert.deepEqual(second.manual, []);
    for (const [rel, text] of Object.entries(before)) assert.equal(pwriteTree.readFile(repo, rel), text, `${rel} changed on the second run`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('verifyLedgers re-derives every ledger from the parent revision (OK, then DIFF)', () => {
  const parent = pwriteTree.makeRepo(S.FIXTURE);
  const work = pwriteTree.makeRepo(S.FIXTURE);
  try {
    pwriteTree.runLedgers(work);
    const tree = pwriteTree.treeOf(work);
    const baseTree = pwriteTree.treeOf(parent);
    const target = { cwd: work, staged: true };

    const ok = S.verifyLedgers({ plan: S.PLAN, manifest: S.MANIFEST, tree, baseTree, target, countBaselineLints: S.COUNT_LINTS });
    assert.equal(ok.ok, true, `unexpected DIFF: ${ok.lines.join(' | ')}`);
    assert.deepEqual(ok.lines, [
      `ledger: ${S.PINS} OK`,
      `ledger: ${S.EXEMPTIONS} OK`,
      `ledger: ${S.FS_CONFIG} OK`,
      `ledger: ${S.FS_BASELINE} OK`,
      `ledger: ${S.FS_FREEZE} OK`,
 // The count baseline is re-derived too -- the materialised copy carries the lint
 // scripts and the node_modules links they resolve through, so the stage is no longer a skip.
      `ledger: ${S.SC_BASELINE} OK`,
      `ledger: ${S.QUARANTINE} OK`,
    ]);

 // A one-byte hand edit in the staged tree is a DIFF, at the offset compareBytes computes from the
 // value verify itself derived (the un-tampered staged bytes).
    const staged = tree(S.FS_FREEZE);
    const tampered = staged.replace('"lib/other.js": 40', '"lib/other.js": 41');
    assert.notEqual(staged, tampered);
    fs.writeFileSync(path.join(work, S.FS_FREEZE), tampered);
    const failed = S.verifyLedgers({ plan: S.PLAN, manifest: S.MANIFEST, tree: pwriteTree.treeOf(work), baseTree, target, countBaselineLints: S.COUNT_LINTS });
    assert.equal(failed.ok, false, `expected a DIFF, got ${failed.lines.join(' | ')}`);
    const line = failed.lines.find((entry) => entry.startsWith(`ledger: ${S.FS_FREEZE}`));
    assert.equal(line, `ledger: ${S.FS_FREEZE} ${S.compareBytes(staged, tampered)}`);
    assert.match(line, /^ledger: .*file-size-freeze\.json DIFF \d+$/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// The tampered-COUNT-baseline case moved to tests/split-file-ledgers-silent-catch.test.js: it is
// the one case here that drives the real silent-catch lint by an absolute path, so it lives in the
// tools-only test (the `split-ledgers-silent-catch-test` routing rule). The
// S.COUNT_LINTS case stays: the tests below assert the count ledger it relocates.

test('a hand edit to a candidate ledger the plan does not imply is UNEXPLAINED', () => {
  const parent = pwriteTree.makeRepo(S.FIXTURE);
  const work = pwriteTree.makeRepo(S.FIXTURE);
  try {
 // The split edits neither of these; staging a change to one anyway must not ride along.
    const rp = `${CTM}/lint/read-pool-caller-baseline.json`;
    pwriteTree.writeTree(work, { [rp]: `${JSON.stringify({ rows: ['tests/widget-suite.js:1:fs.readFileSync'] }, null, 2)}\n` });
    const plain = JSON.parse(pwriteTree.readFile(work, rp));
    plain.rows.push('tests/other.js:2:fs.readFileSync');
    fs.writeFileSync(path.join(work, rp), `${JSON.stringify(plain, null, 2)}\n`);
    pwriteTree.git(work, 'add', '-A');

    const result = S.verifyLedgers({
      plan: S.PLAN,
      manifest: S.MANIFEST,
      tree: pwriteTree.treeOf(work),
      baseTree: pwriteTree.treeOf(parent),
      target: { cwd: work, staged: true },
      countBaselineLints: S.COUNT_LINTS,
    });
    assert.equal(result.ok, false, result.lines.join(' | '));
    assert.ok(result.lines.includes(`ledger: ${rp} UNEXPLAINED`), result.lines.join(' | '));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('a count lint the tree carries but cannot run is MISSING-LINT, never a skip', () => {
  const parent = pwriteTree.makeRepo(S.FIXTURE);
  const work = pwriteTree.makeRepo(S.FIXTURE);
  try {
    pwriteTree.runLedgers(work);
    const result = S.verifyLedgers({
      plan: S.PLAN,
      manifest: S.MANIFEST,
      tree: pwriteTree.treeOf(work),
      baseTree: pwriteTree.treeOf(parent),
      target: { cwd: work, staged: true },
      countBaselineLints: [{ project: CTM, script: 'bin/absent-lint.js', config: S.SC_CONFIG, baseline: null }],
    });
    assert.equal(result.ok, false);
    assert.ok(
      result.lines.includes(`ledger: ${S.SC_BASELINE} MISSING-LINT bin/absent-lint.js`),
      result.lines.join(' | '),
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('a pin is retargeted only when ALL of its must patterns live in one emitted file', () => {
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [S.PINS]: `${JSON.stringify({
      pins: [
        { id: 'both-in-one', target: 'tests/widget-suite.js', must: ['function widgetRender\\(payload\\)', 'row\\.id'], why: 'fixture' },
        { id: 'spread-across', target: 'tests/widget-suite.js', must: ['function widgetRender\\(payload\\)', 'S\\.init = true'], why: 'fixture' },
      ],
    }, null, 2)}\n`,
  });
  try {
    pwriteTree.runLedgers(repo);
    const pins = JSON.parse(pwriteTree.readFile(repo, S.PINS));
    assert.equal(pins.pins[0].target, 'tests/widget/parts/01.js');
    assert.equal(pins.pins[1].target, `<logical:${S.ENTRY}>`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('two distinct old sites get two distinct keys, never one shared key', () => {
 // Two entry sites share a token and differ only in their line. A prefix-scored search matched both
 // onto whichever emitted line scored higher, which is one duplicate key -- refused by
 // bin/main-thread-lint.js. Each must claim its OWN emitted line.
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [S.DEST]: [
      "'use strict';",
      '',
      'function openStore(dir) {',
      '  if (!fs.existsSync(alpha)) return alpha;',
      '  if (!fs.existsSync(beta)) return beta;',
      '}',
      '',
      'module.exports = { openStore };',
      '',
    ].join('\n'),
    [S.EXEMPTIONS]: `${JSON.stringify({
      version: 1,
      entries: [
        { key: 'tests/widget-suite.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(alpha)) return alpha;', justification: 'alpha' },
        { key: 'tests/widget-suite.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(beta)) return beta;', justification: 'beta' },
      ],
    }, null, 2)}\n`,
  });
  try {
    const result = pwriteTree.runLedgers(repo);
    assert.deepEqual(result.manual, []);
    const keys = JSON.parse(pwriteTree.readFile(repo, S.EXEMPTIONS)).entries.map((entry) => entry.key);
    assert.equal(new Set(keys).size, keys.length, `keys collapsed: ${JSON.stringify(keys)}`);
    for (const key of keys) assert.match(key, /^lib\/widget-store\.js\tsync-api\tfs\.existsSync\(/);
    assert.ok(keys.includes('lib/widget-store.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(alpha)) return alpha;'));
    assert.ok(keys.includes('lib/widget-store.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(beta)) return beta;'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a site the split rewrote with the emitted namespace prefix is still matched', () => {
 // The splitter rewrites the moved line's free identifiers (`dir` -> `S.dir`), so the emitted text is
 // no longer byte-identical to the exemption's. The key still follows the code.
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [S.DEST]: [
      "'use strict';",
      '',
      'function openStore(dir) {',
      '  if (!fs.existsSync(S.dir)) return S.dir;',
      '}',
      '',
      'module.exports = { openStore };',
      '',
    ].join('\n'),
    [S.EXEMPTIONS]: `${JSON.stringify({
      version: 1,
      entries: [
        { key: 'tests/widget-suite.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(dir)) return dir;', justification: 'fixture' },
      ],
    }, null, 2)}\n`,
  });
  try {
    const result = pwriteTree.runLedgers(repo);
    assert.deepEqual(result.manual, []);
    const keys = JSON.parse(pwriteTree.readFile(repo, S.EXEMPTIONS)).entries.map((entry) => entry.key);
    assert.deepEqual(keys, ['lib/widget-store.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(S.dir)) return S.dir;']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an exemption whose site the emitted tree no longer presents is dropped, never kept stale', () => {
 // main-thread-lint fails a ledger holding an entry no active site names ("stale exemption"), so a
 // key the emitted tree cannot host has to go -- reported, not silently left behind.
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [S.EXEMPTIONS]: `${JSON.stringify({
      version: 1,
      entries: [
        { key: 'tests/widget-suite.js\tprocess-launch\texecFile(\tconst out = execFile(\'echo\', [dir], () => {});', justification: 'moved' },
        { key: 'tests/widget-suite.js\theavy-import\trequire(\'./lib/gone\')\tconst gone = require(\'./lib/gone\');', justification: 'vanished' },
      ],
    }, null, 2)}\n`,
  });
  try {
    const result = pwriteTree.runLedgers(repo);
    assert.equal(result.manual.length, 1, result.manual.join(' | '));
    assert.match(result.manual[0], /^L-2 dropped 1 exemption\(s\) whose site the emitted tree no longer presents: tests\/widget-suite\.js\theavy-import\t/);
    const keys = JSON.parse(pwriteTree.readFile(repo, S.EXEMPTIONS)).entries.map((entry) => entry.key);
    assert.deepEqual(keys, ['lib/widget-store.js\tprocess-launch\texecFile(\tconst out = execFile(\'echo\', [dir], () => {});']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a site in a file the split did not produce is never claimed as the entry\'s new home', () => {
 // The same line exists in a file outside this split. Re-keying onto it would collapse the entry's
 // exemption onto that file's own entry -- one duplicate key, refused by bin/main-thread-lint.js.
  const repo = pwriteTree.makeRepo({
    ...S.FIXTURE,
    [`${CTM}/lib/unrelated.js`]: [
      "'use strict';",
      '',
      'function other(dir) {',
      '  if (!fs.existsSync(dir)) return dir;',
      '}',
      '',
      'module.exports = { other };',
      '',
    ].join('\n'),
    [S.DEST]: "'use strict';\n\n// the moved declaration\nfunction openStore() {}\n\nmodule.exports = { openStore };\n",
    [S.EXEMPTIONS]: `${JSON.stringify({
      version: 1,
      entries: [
        { key: 'tests/widget-suite.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(dir)) return dir;', justification: 'fixture' },
        { key: 'lib/unrelated.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(dir)) return dir;', justification: 'unrelated' },
      ],
    }, null, 2)}\n`,
  });
  try {
    const result = pwriteTree.runLedgers(repo);
    assert.equal(result.manual.length, 1, result.manual.join(' | '));
    assert.match(result.manual[0], /^L-2 dropped 1 exemption\(s\)/);
    const keys = JSON.parse(pwriteTree.readFile(repo, S.EXEMPTIONS)).entries.map((entry) => entry.key);
    assert.deepEqual(keys, ['lib/unrelated.js\tsync-api\tfs.existsSync(\tif (!fs.existsSync(dir)) return dir;']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the raf-site baseline recomputes the entry\'s rows over the emitted files', () => {
  const rafEntry = `${CTM}/public/js/widget.js`;
  const rafPart = `${CTM}/public/js/widget/parts/01.js`;
  const rafBaseline = `${CTM}/lint/raf-site-baseline.json`;
  const files = {
    [`${CTM}/public/index.html`]: '<html><body>fixture</body></html>\n',
    [rafEntry]: '// post-split loader\n',
    [rafPart]: [
      "'use strict';",
      'function scheduleRepaint() {',
      '  requestAnimationFrame(() => {});',
      '}',
      'module.exports = { scheduleRepaint };',
      '',
    ].join('\n'),
    [rafBaseline]: `${JSON.stringify({
      version: 1,
      primitiveFile: 'public/js/core/frame-slot.js',
      sites: [
        { file: `${CTM}/public/js/widget.js`, fn: 'scheduleRepaint', ordinal: 1, reason: 'B', note: 'fixture: once per load' },
        { file: `${CTM}/public/js/other.js`, fn: 'other', ordinal: 1, reason: 'G', note: 'untouched' },
      ],
    }, null, 2)}\n`,
  };
  const repo = pwriteTree.makeRepo(files);
  try {
    const result = S.applyLedgers({
      plan: { entry: rafEntry, layout: { dir: `${CTM}/public/js/widget`, state: '', parts: ['01'], init: [] } },
      manifest: { kind: 'browser', files: [rafPart], names: {} },
      repoRoot: repo,
      countBaselineLints: [],
    });
    assert.deepEqual(result.manual, [], result.manual.join(' | '));
    const baseline = JSON.parse(pwriteTree.readFile(repo, rafBaseline));
    const moved = baseline.sites.find((row) => row.file === rafPart);
    assert.ok(moved, JSON.stringify(baseline.sites));
    assert.equal(moved.fn, 'scheduleRepaint');
    assert.equal(moved.reason, 'B');
    assert.equal(moved.note, 'fixture: once per load');
    assert.ok(!baseline.sites.some((row) => row.file === rafEntry));
    assert.ok(baseline.sites.some((row) => row.file === `${CTM}/public/js/other.js`));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('candidateLedgers names every ledger a split can edit', () => {
  const paths = S.candidateLedgers();
  for (const rel of [S.PINS, S.EXEMPTIONS, S.FS_CONFIG, S.FS_BASELINE, S.FS_FREEZE, S.QUARANTINE, S.SC_BASELINE]) {
    assert.ok(paths.includes(rel), `${rel} missing from candidateLedgers()`);
  }
 // The ROOT count ledger (layout-literal-lint) is a candidate too -- verify must re-derive it and
 // byte-compare it like every other count baseline, so a hand edit to it is UNEXPLAINED, not invisible.
  assert.ok(paths.includes('lint/layout-literal-baseline.json'), 'the root layout-literal ledger is missing from candidateLedgers()');
  assert.ok(paths.length >= 20, `expected the full ledger set, got ${paths.length}`);
});

// ---------------------------------------------------------------------------------------------
// --retarget-tests
// ---------------------------------------------------------------------------------------------

S.RETARGET_FIXTURE = {
  [`${CTM}/widget.js`]: [
    "'use strict';",
    '',
    'function widgetRender(payload) {',
    '  return payload.length;',
    '}',
    '',
    'module.exports = { widgetRender };',
    '',
  ].join('\n'),

  [`${CTM}/tests/helpers/source-slice.js`]: [
    "'use strict';",
    '',
    '// Fixture stand-in for the real helper: the rewrite only names this module path.',
    'const fs = require(\'node:fs\');',
    'const path = require(\'node:path\');',
    'function readLogicalSource(entryRelPath) {',
 // tests/helpers -> the repository root: three levels for packages/ctm/, four for packages/ctm/.
    `  return fs.readFileSync(path.resolve(__dirname, '${path.posix.relative(`${CTM}/tests/helpers`, '.')}', entryRelPath), 'utf8');`,
    '}',
    'module.exports = { readLogicalSource };',
    '',
  ].join('\n'),

  [`${CTM}/tests/read-entry.test.js`]: [
    "'use strict';",
    '',
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    '',
    "const source = fs.readFileSync(path.join(__dirname, '..', 'widget.js'), 'utf8');",
    '',
    "test('the entry still mentions widgetRender', () => {",
    '  assert.match(source, /widgetRender/);',
    '});',
    '',
  ].join('\n'),

  [`${CTM}/tests/unrecognised.test.js`]: [
    "'use strict';",
    '',
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    '',
    "const cwd = process.cwd();",
    "const source = fs.readFileSync(path.join(cwd, 'widget.js'), 'utf8');",
    '',
    'module.exports = { source };',
    '',
  ].join('\n'),
};

test('--list is a dry run that counts the rewritable sites and nothing more', () => {
  const repo = pwriteTree.makeRepo(S.RETARGET_FIXTURE);
  try {
    const before = pwriteTree.readFile(repo, `${CTM}/tests/read-entry.test.js`);
    const result = S.runRetargetTests(['--entry', `${CTM}/widget.js`, '--list', '--root', repo], {});
    assert.equal(result.code, 0);
    assert.equal(result.sites, 1);
    assert.equal(result.files, 1);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].file, `${CTM}/tests/unrecognised.test.js`);
    assert.match(result.lines.at(-1), /^retarget-tests: 1 site\(s\) in 1 file\(s\); 1 skipped \(dry run\)$/);
    assert.equal(pwriteTree.readFile(repo, `${CTM}/tests/read-entry.test.js`), before, '--list must not write');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('the rewrite replaces the read with readLogicalSource and the test still passes', () => {
  const repo = pwriteTree.makeRepo(S.RETARGET_FIXTURE);
  try {
    const result = S.runRetargetTests(['--entry', `${CTM}/widget.js`, '--root', repo], {});
    assert.equal(result.code, 0);
    assert.equal(result.sites, 1);

    const rewritten = pwriteTree.readFile(repo, `${CTM}/tests/read-entry.test.js`);
    assert.ok(
      rewritten.includes(`require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'widget.js')))`),
      `deliberate: the read expression was spliced, got:\n${rewritten}`,
    );
    assert.ok(!rewritten.includes('readFileSync'), 'the rewritten file no longer reads the entry by hand');
    assert.ok(rewritten.includes("const path = require('node:path');"), 'unrelated lines are untouched');

    const run = S.spawnSync(process.execPath, [
      require('../../../packages/shared/repo-root').binScript('with-test-slots.js', S.ROOT, { root: S.ROOT }), '--', 'node', '--test', '--test-reporter', 'tap',
      `${CTM}/tests/read-entry.test.js`,
    ], {
      cwd: repo, encoding: 'utf8', timeout: 120000,
    });
    assert.equal(run.status, 0, `rewritten test failed:\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /# pass 1/);

 // Idempotent: the second pass finds nothing left to rewrite.
    const again = S.runRetargetTests(['--entry', `${CTM}/widget.js`, '--root', repo], {});
    assert.equal(again.sites, 0);
    assert.equal(again.files, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a read whose path is a cwd-relative literal is reported as skipped', () => {
  const repo = pwriteTree.makeRepo({
    ...S.RETARGET_FIXTURE,
    [`${CTM}/tests/literal.test.js`]: [
      "'use strict';",
      "const fs = require('node:fs');",
      "const source = fs.readFileSync('widget.js', 'utf8');",
      'module.exports = { source };',
      '',
    ].join('\n'),
  });
  try {
    const result = S.runRetargetTests(['--entry', `${CTM}/widget.js`, '--list', '--root', repo], {});
    const skippedFiles = result.skipped.map((entry) => entry.file);
    assert.ok(skippedFiles.includes(`${CTM}/tests/literal.test.js`));
    assert.equal(result.sites, 1, 'only the __dirname-relative read is rewritable');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('canonical closure CLI keeps check/default/no-op formatting and missing/malformed exit semantics', () => {
  const rel = `${require('../../../tools/lib-repo-layout').projectDirs(S.ROOT)['create-memda']}/lib/runtime-closure-policy.json`;
  const source = 'scripts/bound.json';
  const repo = pwriteTree.makeRepo({ [source]: '{"ok":true}\n',
    [rel]: JSON.stringify({ marker: 'preserve order', sourceBindings: { [source]: 'stale' }, dynamicSites: [] }, null, '\t') });
  const script = require('../../../packages/shared/repo-root').binScript('closure-policy-rebind.js', S.ROOT, { root: S.ROOT });
  const run = (...args) => S.spawnSync(process.execPath, [script, '--root', repo, ...args], { encoding: 'utf8' });
  try {
    const before = pwriteTree.readFile(repo, rel);
    const digest = crypto.createHash('sha256').update(pwriteTree.readFile(repo, source)).digest('hex');
    const line = `rebind: ${source} stale -> ${digest.slice(0, 12)}\n`;
    const check = run('--check');
    assert.equal(check.status, 1); assert.equal(check.stdout, line); assert.equal(check.stderr, '');
    assert.equal(pwriteTree.readFile(repo, rel), before);
    const write = run();
    assert.equal(write.status, 0); assert.equal(write.stdout, line); assert.equal(write.stderr, '');
    const expected = before.replace('stale', digest);
    assert.equal(pwriteTree.readFile(repo, rel), expected, 'indentation, key order and absent trailing newline survive');
    for (const args of [[], ['--check']]) {
      const noop = run(...args);
      assert.equal(noop.status, 0); assert.equal(noop.stdout, ''); assert.equal(noop.stderr, '');
      assert.equal(pwriteTree.readFile(repo, rel), expected);
    }
    fs.rmSync(path.join(repo, source));
    const missing = run();
    assert.equal(missing.status, 2); assert.equal(missing.stdout, '');
    assert.equal(missing.stderr, `[closure-policy-rebind] ${source}: bound source file is missing at ${path.join(repo, source)}\n`);
    fs.writeFileSync(path.join(repo, rel), '{');
    const malformed = run();
    assert.equal(malformed.status, 2); assert.equal(malformed.stdout, '');
    assert.match(malformed.stderr, /is not valid JSON:/);
    fs.writeFileSync(path.join(repo, rel), '{}\n');
    const unbound = run();
    assert.equal(unbound.status, 2); assert.equal(unbound.stdout, '');
    assert.equal(unbound.stderr, `[closure-policy-rebind] policy ${path.join(repo, rel)} has no sourceBindings object\n`);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('unknown preloads select legacy before writes and environment drift makes admitted targets unusable', () => {
  const stabilization = require('../../../tools/stabilization-lint');
  const fixture = pwriteTree.repeatedLedgerFixture(stabilization);
  const initialOptions = process.env.NODE_OPTIONS;
  let lifetime;
  try {
    process.env.NODE_OPTIONS = `${initialOptions || ''} --require=/unknown-ledger-preload.js`;
    lifetime = pwriteTree.createLedgerLifetime(fixture);
    const before = pwriteTree.ledgerTreeSnapshot(lifetime.target.root);
    assert.equal(lifetime.prepare(), false);
    assert.match(lifetime.target.disposition.reason, /unknown native\/plugin option/);
    assert.deepEqual(pwriteTree.ledgerTreeSnapshot(lifetime.target.root), before);
  } finally {
    if (lifetime) lifetime.dispose();
    if (initialOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = initialOptions;
  }
  lifetime = pwriteTree.createLedgerLifetime(fixture);
  const initialLocale = process.env.LANG;
  try {
    assert.equal(lifetime.prepare(), true, lifetime.target.disposition.reason);
    process.env.LANG = `${initialLocale || ''}.fixture-drift`;
    assert.throws(() => lifetime.enter(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
  } finally {
    if (initialLocale === undefined) delete process.env.LANG;
    else process.env.LANG = initialLocale;
    lifetime.dispose();
  }
});

test('dependency shadows and undeclared child invocations cannot retain reuse authority', () => {
  const fixture = pwriteTree.repeatedLedgerFixture(require('../../../tools/stabilization-lint'));
  for (const mutate of [
    lifetime => { fs.mkdirSync(path.join(lifetime.target.root, require('../../../packages/shared/repo-root').binDirName(S.ROOT, { root: S.ROOT }), 'node_modules')); lifetime.finish(); },
    lifetime => { const context = lifetime.enter(); lifetime.target.run(context, process.execPath,
      ['-e', 'throw new Error("must not execute")'], { cwd: lifetime.target.root, encoding: 'utf8' }); },
  ]) {
    const lifetime = pwriteTree.createLedgerLifetime(fixture);
    try {
      assert.equal(lifetime.prepare(), true, lifetime.target.disposition.reason);
      assert.throws(() => mutate(lifetime), { code: 'ERR_LEDGER_TARGET_UNUSABLE' });
      assert.deepEqual(lifetime.events.filter(row => row.event === 'disposition').map(row => row.mode), ['reuse']);
      assert.throws(() => lifetime.enter(), { code: 'ERR_LEDGER_TARGET_UNUSABLE' }, 'no retry on the same target');
    } finally { lifetime.dispose(); }
  }
  fixture.targetFiles[`${CTM}/lint/occluding-dom-writer.config.json`] = '{"projectionRegistry":"../foreign.js"}\n';
  const lifetime = pwriteTree.createLedgerLifetime(fixture);
  try {
    const before = pwriteTree.ledgerTreeSnapshot(lifetime.target.root);
    assert.equal(lifetime.prepare(), false);
    assert.match(lifetime.target.disposition.reason, /foreign projection registry/);
    assert.deepEqual(pwriteTree.ledgerTreeSnapshot(lifetime.target.root), before);
  } finally { lifetime.dispose(); }
});
