'use strict';

// @test-inputs: ../tests*/ ../packages/ctm/tests*/ ../packages/agent/tests*/ ../packages/installer/tests*/ ../lint/split-manifests/ ../lint/split-plans/
//   Every file this validator reads has to sit inside that envelope, or a title/reason edit keeps
//   serving a cached PASS -- which is exactly what the ROOT cache did before the cold gate caught
//   the oauth regression:
//     * a manifest row may name ANY test file under any of the four project roots, read directly or
//       (split) through tools/logical-source.js;
//     * tools/logical-source.js enumerates lint/split-manifests/, reads the plan beside the manifest in
//       lint/split-plans/, and reads the entry dispatcher plus every fragment the manifest names --
//       all of them under the same tests trees;
//     * `<project>/tests*/`, not one tier by name, so a file that appears later under
//       tests-integration/, tests-e2e/ or tests-slow/ is inside the envelope too.
//   The four platform-skips.json files sit inside `<project>/tests/`; tests/test-contracts.json
//   declares three of them today (all but create-memda's, which does not exist yet).
// The nightly Linux-host portability contract: the
// checked-in platform-skip manifests that feed release mode's expectedSkips. A manifest entry is
// only as good as the test it names, so every entry must point at an existing file that still
// contains that exact test title and skips with the manifest's reason string; and the loader
// fails closed on any schema problem so a typo can never widen what release mode accepts.
//
// A test file tools/split-file.js has SPLIT keeps that text in its manifest-declared fragments, not
// in the entry file (which is by then a dispatcher), so an entry a manifest names is read through
// tools/logical-source.js -- the same reconstruction the source pins resolve against -- and only an
// entry no manifest names is read from its own bytes.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { validatePlatformSkips, loadPlatformSkips, expectedSkipsFor } = require('../tools/platform-skips-lib');
const { manifestFor, readLogicalSource, planSlug, planPathFor } = require('../tools/logical-source');
const { parseDeclaredInputs, blobShaMap } = require('../tools/test-input-digest');
const { globRe } = require('../tools/test-impact-graph');

const REPO = path.resolve(__dirname, '..');
// Derived from the tree: a project this checkout does not carry (the export deliberately leaves
// packages/installer/ out) has no manifest to check.
const PROJECTS = ['', 'packages/ctm', 'packages/agent', 'packages/installer'].filter((p) => p === '' || fs.existsSync(path.join(REPO, p)));

const entry = (over = {}) => ({ file: 'tests/a.test.js', test: 'a', platforms: ['linux'], reason: 'r', owner: 'o', created: '2026-10-27', ...over });

// The text a manifest row's title and reason must be found in. `row.file` is project-relative,
// while a split manifest keys its entries by the REPO-relative posix path, so the key is derived
// from the paths the caller actually used. No manifest -> the file's own bytes (the common case).
// A manifest -> the logical source, whose DEFAULT (normalized) view is the pre-split spelling the
// manifest's title and reason were written against: packages/ctm/tests/oauth-proxy.test.js
// skips through `process.platform === 'darwin' ? it : it.skip`, which the emitted fragments spell
// `? S.it : S.it.skip`, so the raw view matches its title but never that reason. A manifest whose
// plan or fragments are missing throws out of tools/logical-source.js, so a broken split fails
// closed here instead of being read around.
function entryText({ repoRoot, root, row }) {
  const file = path.join(root, row.file);
  const entryRel = path.relative(repoRoot, file).split(path.sep).join('/');
  if (!manifestFor(entryRel, { root: repoRoot })) return fs.readFileSync(file, 'utf8');
  return readLogicalSource(entryRel, { root: repoRoot, normalized: true });
}

// The three checks this file exists for, against ONE manifest row: the named file exists, and its
// text (entryText) still carries that exact test title and that exact reason string. The
// checked-in loop and the fixture test below both call this, so the fixture drives the same
// consumer the loop does.
function assertEntryNamesRealTest({ repoRoot, root, row, label }) {
  const file = path.join(root, row.file);
  assert.ok(fs.existsSync(file), `${label}: ${row.file} does not exist`);
  const text = entryText({ repoRoot, root, row });
  assert.ok(text.includes(row.test.replace(/'/g, "\\'")) || text.includes(row.test), `${label}: ${row.file} has no test titled ${JSON.stringify(row.test)}`);
  assert.ok(text.includes(row.reason), `${label}: ${row.file} never skips with the manifest reason ${JSON.stringify(row.reason)}`);
}

test('every checked-in platform-skip entry names a real test that skips with the same reason', () => {
  let checked = 0;
  for (const project of PROJECTS) {
    const root = path.join(REPO, project);
    const data = loadPlatformSkips(path.join(root, 'tests', 'platform-skips.json'));
    for (const row of data.entries) {
      assertEntryNamesRealTest({ repoRoot: REPO, root, row, label: project || '.' });
      checked += 1;
    }
  }
  assert.ok(checked > 0, 'the manifests must be non-empty, or this guard is vacuous');
});

test('expectedSkipsFor returns only the entries of the given platform, keyed by file', () => {
  const data = validatePlatformSkips({ entries: [entry(), entry({ test: 'b', platforms: ['darwin'] }), entry({ file: 'tests/c.test.js', test: 'c', platforms: ['linux', 'win32'] })] });
  assert.deepEqual(expectedSkipsFor(data, 'linux'), { 'tests/a.test.js': ['a'], 'tests/c.test.js': ['c'] });
  assert.deepEqual(expectedSkipsFor(data, 'darwin'), { 'tests/a.test.js': ['b'] });
});

test('the loader fails closed on every schema problem and treats a missing manifest as empty', () => {
  assert.deepEqual(loadPlatformSkips(path.join(REPO, 'no-such-dir', 'platform-skips.json')), { entries: [] });
  const bad = [
    {},
    { entries: [], extra: 1 },
    { entries: [entry({ test: '*' })] },
    { entries: [entry({ file: 'tests/*.test.js' })] },
    { entries: [entry({ platforms: [] })] },
    { entries: [entry({ platforms: ['freebsd'] })] },
    { entries: [entry({ created: '27/10/2026' })] },
    { entries: [entry({ reason: '' })] },
    { entries: [{ ...entry(), expires: '2026-11-01' }] },
    { entries: [entry(), entry()] },
    { entries: [(() => { const e = entry(); delete e.owner; return e; })()] },
  ];
  for (const data of bad) assert.throws(() => validatePlatformSkips(data), { name: 'Error' }, JSON.stringify(data));
});

// meta: through the REAL adapter in release mode, the same skipped test passes only when
// the project's manifest declares it for this platform. noBroker: a meta test of the runner itself.
test('meta: release mode accepts a declared platform skip and still fails an undeclared one', async (t) => {
  const { execFileSync } = require('node:child_process');
  const { runProjectTestFiles } = require('../tools/test-runner-adapter');
  const verdicts = {};
  for (const declared of [true, false]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'platform-skips-meta-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'tests'));
    fs.writeFileSync(path.join(root, 'tests', 's.test.js'),
      "require('node:test')('mac only', { skip: 'darwin-only: fixture' }, () => {});\nrequire('node:test')('runs', () => {});\n");
    if (declared) {
      fs.writeFileSync(path.join(root, 'tests', 'platform-skips.json'), JSON.stringify({ entries: [
        entry({ file: 'tests/s.test.js', test: 'mac only', platforms: [process.platform], reason: 'darwin-only: fixture' }),
      ] }));
    }
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.GIT_INDEX_FILE;
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'fixture']]) {
      execFileSync('git', args, { cwd: root, env });
    }
    const receipt = await runProjectTestFiles({ noBroker: true, project: 'root', projectRoot: root, repoRoot: root, mode: 'release',
      files: ['tests/s.test.js'], concurrency: 1, attempts: 1, runRoot: path.join(root, 'run'),
      resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'), baseEnv: { PATH: process.env.PATH }, quiet: true });
    const result = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
    verdicts[declared] = { exitCode: receipt.exitCode, verdict: result.verdict, reasons: result.tests[0].reasons };
  }
  assert.deepEqual(verdicts.true, { exitCode: 0, verdict: 'PASS', reasons: [] });
  assert.equal(verdicts.false.verdict, 'FAIL');
  assert.deepEqual(verdicts.false.reasons, ['release mode forbids 1 unexpected skip(s)']);
});

// The same guard against a temp repo this test builds itself: one entry nothing ever split, and one
// whose title and reason exist only in a manifest-declared fragment (kind `node-test-shared`, the
// shape packages/ctm/tests/oauth-proxy.test.js has -- its entry file is in the manifest's
// load order too, and the fragment spells the reason the way the emitter does). Mutating the
// fragment, removing the manifest's plan and deleting a fragment the manifest names must each fail.
test('the same guard reads a split entry through its manifest, and a broken split fails closed', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'platform-skips-logical-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const UNSPLIT = 'tests/unsplit.test.js';
  const ENTRY = 'tests/split.test.js';
  const STATE = 'tests/split.test/state.js';
  const FRAGMENT = 'tests/split.test/init/01.js';
  const UNSPLIT_TITLE = 'an unsplit case';
  const UNSPLIT_REASON = 'linux-only: unsplit fixture';
  const TITLE = 'a fragment-only case';
  const REASON = "process.platform === 'darwin' ? it : it.skip";
  // The EMITTED spelling of REASON: the splitter writes the plan's state-object names as `S.<name>`,
  // so the fragment on disk says `S.it`; only the normalized logical view reads back as REASON.
  const EMITTED_REASON = "process.platform === 'darwin' ? S.it : S.it.skip";

  const unsplitText = `test(${JSON.stringify(UNSPLIT_TITLE)}, { skip: ${JSON.stringify(UNSPLIT_REASON)} }, () => {});\n`;
  const loaderText = `'use strict';\n// Split entry loader for ${ENTRY} (fixture); the test it declares lives in the init fragment.\nrequire('./split.test/init/01');\n`;
  const stateText = `'use strict';\nmodule.exports = { describe, it };\n`;
  const fragmentText = (title, reason) => [`describe(${JSON.stringify(title)}, () => {`, `  const darwinOnly = ${reason};`, "  darwinOnly('inner case', () => {});", '});', ''].join('\n');
  const goodFragment = fragmentText(TITLE, EMITTED_REASON);
  // Canonical plan front matter (tools/split-file.js plan), cut down to what a reader needs: the
  // consumer below reads plan.state.bound/mutable (the names it spells `S.<name>`) and plan.parts.
  // planSha256 is the plan file's own digest, exactly as the producer writes it (checked against
  // the checked-in manifests); sourceSha256 is this fixture's emitted-files digest, since a
  // hand-built fixture has no pre-split source to hash.
  const planText = `${JSON.stringify({
    version: 1,
    entry: ENTRY,
    kind: 'node-test-shared',
    sourceSha256: sha256(loaderText + stateText + goodFragment),
    cap: 1500,
    target: 1000,
    layout: { dir: 'tests/split.test', state: 'state.js', parts: 'parts', init: 'init' },
    parts: [],
    init: [{ id: '01', ranges: [[1, 4]] }],
    state: { bound: ['it'], mutable: [], pure: [], kinds: {} },
    refusals: [],
    notes: [],
  }, null, 2)}\n`;
  const manifestText = `${JSON.stringify({
    version: 1,
    entry: ENTRY,
    kind: 'node-test-shared',
    planSha256: sha256(planText),
    state: STATE,
    files: [ENTRY, STATE, FRAGMENT],
    names: {},
    splices: [],
    oversize: [],
  }, null, 2)}\n`;

  fs.mkdirSync(path.join(root, 'tests', 'split.test', 'init'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lint', 'split-manifests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lint', 'split-plans'), { recursive: true });
  fs.writeFileSync(path.join(root, UNSPLIT), unsplitText);
  fs.writeFileSync(path.join(root, ENTRY), loaderText);
  fs.writeFileSync(path.join(root, STATE), stateText);
  fs.writeFileSync(path.join(root, FRAGMENT), goodFragment);
  fs.writeFileSync(path.join(root, 'lint', 'split-manifests', `${planSlug(ENTRY)}.json`), manifestText);
  fs.writeFileSync(path.join(root, 'lint', 'split-plans', `${planSlug(ENTRY)}.json`), planText);

  const drive = (row) => assertEntryNamesRealTest({ repoRoot: root, root, row, label: 'fixture' });
  const splitRow = entry({ file: ENTRY, test: TITLE, reason: REASON });

  // The unsplit row is read from its own bytes; the split row is satisfied only because its title
  // and reason come back out of the manifest's fragments.
  drive(entry({ file: UNSPLIT, test: UNSPLIT_TITLE, reason: UNSPLIT_REASON }));
  drive(splitRow);
  assert.ok(!loaderText.includes(TITLE) && !loaderText.includes(REASON),
    'the split fixture is non-vacuous only while the entry file itself carries neither the title nor the reason');

  // A fragment whose title, or whose reason, drifts away from the manifest row fails both ways.
  fs.writeFileSync(path.join(root, FRAGMENT), fragmentText('a renamed case', EMITTED_REASON));
  assert.throws(() => drive(splitRow), /has no test titled/);
  fs.writeFileSync(path.join(root, FRAGMENT), fragmentText(TITLE, "process.platform === 'darwin' ? S.it : S.it.only"));
  assert.throws(() => drive(splitRow), /never skips with the manifest reason/);
  fs.writeFileSync(path.join(root, FRAGMENT), goodFragment);
  drive(splitRow);

  // An entry that does not exist is still caught by the original exists guard, manifest or not.
  assert.throws(() => drive(entry({ file: 'tests/missing.test.js', test: TITLE, reason: REASON })), /does not exist/);

  // A manifest naming a fragment that is gone fails closed (ENOENT), and so does the broken
  // split: a manifest whose plan was never written next to it.
  fs.rmSync(path.join(root, FRAGMENT));
  assert.throws(() => drive(splitRow), { code: 'ENOENT' });
  fs.writeFileSync(path.join(root, FRAGMENT), goodFragment);
  fs.rmSync(path.join(root, 'lint', 'split-plans', `${planSlug(ENTRY)}.json`));
  assert.throws(() => drive(splitRow), /has a split manifest but no plan at/);

  // The reads this file makes must sit inside its own @test-inputs envelope (see the header), or a
  // future title/reason edit would keep serving a cached PASS. Driven by the REAL parser and the
  // REAL glob grammar, so it measures the declaration, not a copy of it:
  //   - every declared glob matches at least one tracked file: a stale declaration throws
  //     `declared input not found` at digest time, and fails here first, in the file that owns it;
  //   - every path the four checked-in manifests make this test read -- each row's entry file, plus
  //     for a split row the plan beside its manifest and every fragment the manifest names -- is
  //     inside the envelope;
  //   - a file added under a project tests tree later is inside it, an unrelated path is not.
  const tracked = blobShaMap(REPO);
  const repoRel = (absolute) => path.relative(REPO, absolute).split(path.sep).join('/');
  const declaredGlobs = parseDeclaredInputs(__filename).map(repoRel);
  const insideEnvelope = (rel) => declaredGlobs.some((glob) => globRe(glob).test(rel));
  for (const glob of declaredGlobs) {
    // A glob under a project directory this tree does not carry (packages/installer/ in the OSS export) has nothing to match.
    const top = glob.split('/')[0];
    if (!/[*?]/.test(top) && !fs.existsSync(path.join(REPO, top))) continue;
    assert.ok([...tracked.keys()].some((rel) => globRe(glob).test(rel)), `declared input matches no tracked file: ${glob}`);
  }
  assert.ok(declaredGlobs.includes('lint/split-manifests/**') && declaredGlobs.includes('lint/split-plans/**'),
    'the manifest directory tools/logical-source.js enumerates and the plan directory it reads must both be declared');
  const reads = new Set();
  for (const project of PROJECTS) {
    const root = path.join(REPO, project);
    for (const row of loadPlatformSkips(path.join(root, 'tests', 'platform-skips.json')).entries) {
      const entryRel = repoRel(path.join(root, row.file));
      reads.add(entryRel);
      const manifest = manifestFor(entryRel, { root: REPO });
      if (!manifest) continue;
      reads.add(planPathFor(entryRel));
      for (const fragment of manifest.files) reads.add(fragment);
    }
  }
  assert.ok(reads.size > 0, 'the read set must be non-empty, or this guard is vacuous');
  for (const rel of reads) assert.ok(insideEnvelope(rel), `${rel} is read by this test but outside its @test-inputs envelope`);
  assert.ok(insideEnvelope('packages/agent/tests-e2e/added-later.test.js') && insideEnvelope('tests/platform-skips.json')
    && insideEnvelope('packages/ctm/tests/platform-skips.json') && insideEnvelope('packages/ctm/tests-slow/added-later.test.js'),
  'a test file or platform-skips.json appearing later under a project tests tree is inside the envelope');
  assert.ok(!insideEnvelope('packages/agent/lib/outside-the-envelope.js') && !insideEnvelope('docs/outside-the-envelope.html')
    && !insideEnvelope('packages/ctm/public/outside-the-envelope.js'),
  'a file outside the four tests trees is not in the envelope');
});
