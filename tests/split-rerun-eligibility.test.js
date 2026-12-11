'use strict';
// @test-inputs: ../tools/split-rerun-eligibility.js ../tools/split-file/shadow-check.js ../tools/split-file/retarget-tests.js ../tools/logical-source.js ../tools/test-process-launcher.js ../tools/test-runner-adapter.js ../tools/logical-source/ ../tools/test-runner-adapter/

// The split-rerun lane (see tools/split-rerun-eligibility.js).
//
// The eligibility cases run against REAL temporary git repositories so the module's own git-backed
// readStaged/readBase and its own base resolution are the code under test, not a stand-in. Two
// shapes: the author's worktree (one pre-split commit, split staged on top -- `seedHead`/`stageSplit`)
// and the GATE's snapshot shape (`snapshotRepo`), where HEAD already holds the split because the
// pre-commit hook materialised the staged tree as a throwaway commit. Only the `verifySplit` verdict
// is injected: the real one re-runs the emitter through `tools/split-file.js verify` and the shadow
// check, which is exercised separately (the default verdict is run against a plan that cannot verify,
// and the shadow check runs itself on fixtures).

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { splitRerunEligibility, markChangedTests, resolveBaseRevision, defaultVerifySplit, applyHeaderRule } = require('../tools/split-rerun-eligibility');
const { shadowedRewrites } = require('../tools/split-file/shadow-check');
const { findSites, rewriteSource } = require('../tools/split-file/retarget-tests');
const { planPathFor, repoRoot } = require('../tools/logical-source');
const { TestProcessLauncher } = require('../tools/test-process-launcher');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
const { binScript } = require('../packages/shared/repo-root');

// The CTM project's directory spelling in THIS tree (vs 'packages/ctm' in the OSS export); the gate
// reports repo-relative paths, so the expectation is built from it.
const CTM_DIR = projectDirs(repoRoot()).ctm;
const MEMDA_DIR = projectDirs(repoRoot())[NAME_TO_PROJECT.get('@memda/agent')];

const ENTRY = 'packages/ctm/server.js';
const LAYOUT = 'packages/ctm/server';
// The split ledgers' names derive from the entry (so a literal name would be wrong in a tree that
// spells the project directory differently): the splitter's own slug rules.
const MANIFEST_REL = `lint/split-manifests/${require('../tools/split-file/emit-cjs').slugFor(ENTRY)}.json`;
const PLAN_REL = planPathFor(ENTRY);
const TEST_REL = 'packages/ctm/tests/reads-server.test.js';
const MANIFEST_FILES = [ENTRY, `${LAYOUT}/state.js`, `${LAYOUT}/parts/01-boot.js`];

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'split-rerun', GIT_AUTHOR_EMAIL: 'split-rerun@example.invalid',
  GIT_COMMITTER_NAME: 'split-rerun', GIT_COMMITTER_EMAIL: 'split-rerun@example.invalid',
};

function git(root, args) {
  return execFileSync('git', args, { cwd: root, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function writeFile(root, rel, text) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

function tempRepo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-rerun-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q']);
  return dir;
}

// The pre-split HEAD: the entry, its emitted files, and a test file that reads the entry as TEXT.
function seedHead(root, { testSource }) {
  writeFile(root, ENTRY, 'module.exports = { boot() { return 1; } };\n');
  writeFile(root, `${LAYOUT}/state.js`, 'module.exports = {};\n');
  writeFile(root, `${LAYOUT}/parts/01-boot.js`, 'module.exports = {};\n');
  writeFile(root, TEST_REL, testSource);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'pre-split']);
}

function stageSplit(root, { testSource, manifest = manifestJson(), plan = planJson(), withManifest = true }) {
  if (withManifest) writeFile(root, MANIFEST_REL, manifest);
  if (plan !== null) writeFile(root, PLAN_REL, plan);
  writeFile(root, TEST_REL, testSource);
  git(root, ['add', '-A']);
}

function manifestJson(overrides = {}) {
  return `${JSON.stringify({
    version: 1, entry: ENTRY, kind: 'cjs', planSha256: 'c'.repeat(64),
    state: `${LAYOUT}/state.js`, files: MANIFEST_FILES, ...overrides,
  }, null, 2)}\n`;
}

// `snapshot.base` is part of the default on purpose: it is the revision the splitter's output is
// measured against, and in these fixtures HEAD *is* the pre-split commit (the author's worktree
// shape). The gate-snapshot shape -- HEAD already holding the split -- is covered by snapshotRepo.
function planJson(overrides = {}) {
  return `${JSON.stringify({ version: 1, entry: ENTRY, kind: 'cjs', layout: { dir: LAYOUT }, snapshot: { base: 'HEAD' }, ...overrides }, null, 2)}\n`;
}

const HEAD_TEST_SOURCE = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');",
  'module.exports = source;',
  '',
].join('\n');

// Exactly what `tools/split-file.js apply --retarget-tests` writes.
function retargeted(root, source, rel = TEST_REL, entry = ENTRY) {
  const { sites } = findSites(source, root, rel, entry);
  return rewriteSource(source, rel, entry, sites);
}

function changedPathsFor(...extra) {
  return new Set([ENTRY, ...MANIFEST_FILES, TEST_REL, ...extra]);
}

// The shape the REAL gate runs in: tools/pre-commit-hook.sh materialises the staged tree as a throwaway
// commit (B) whose parent is the author's HEAD (A) and runs the gate there, and the landing queue
// runs it in a train worktree whose HEAD is the train commit. HEAD therefore ALREADY holds the
// commit's own changes -- `HEAD:<test>` is the retargeted text itself -- so only the plan's
// `snapshot.base` names the revision "before" the split. `plan(base)` returns the plan object to
// stage, or null for no plan file at all.
function snapshotRepo(t, { handEdit = '', plan = (base) => ({ snapshot: { base } }) } = {}) {
  const root = tempRepo(t);
  writeFile(root, ENTRY, 'module.exports = { boot() { return 1; } };\n');
  writeFile(root, `${LAYOUT}/state.js`, 'module.exports = {};\n');
  writeFile(root, `${LAYOUT}/parts/01-boot.js`, 'module.exports = {};\n');
  writeFile(root, TEST_REL, HEAD_TEST_SOURCE);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'A']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  const retargetedText = retargeted(root, HEAD_TEST_SOURCE);
  writeFile(root, TEST_REL, `${retargetedText}${handEdit}`);
  writeFile(root, MANIFEST_REL, manifestJson());
  const planObject = plan(base);
  if (planObject !== null) writeFile(root, PLAN_REL, planJson(planObject));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'B']);
  return { root, base, retargetedText };
}

test('relevance: no selected changed tests means no byte reads or verifier work', (t) => {
  const root = tempRepo(t);
  writeFile(root, MANIFEST_REL, manifestJson());
  let reads = 0;
  let verifications = 0;
  const eligible = splitRerunEligibility({
    repoRoot: root, changedPaths: changedPathsFor(), selectedPaths: [], baseRevision: 'fixture-base',
    readStaged: () => { reads += 1; return manifestJson(); },
    readBase: () => { reads += 1; return HEAD_TEST_SOURCE; },
    verifySplit: () => { verifications += 1; return true; },
  });
  assert.deepEqual([...eligible], []);
  assert.equal(reads, 0, 'an empty selection never reads test/manifest bytes');
  assert.equal(verifications, 0, 'unselected changed tests do not need a rerun-policy proof');
});

test('relevance: new, deleted and byte-unchanged selected tests need no verification', (t) => {
  const root = tempRepo(t);
  writeFile(root, MANIFEST_REL, manifestJson());
  for (const [baseText, stagedText] of [[null, HEAD_TEST_SOURCE], [HEAD_TEST_SOURCE, null], [HEAD_TEST_SOURCE, HEAD_TEST_SOURCE]]) {
    let verifications = 0;
    const eligible = splitRerunEligibility({
      repoRoot: root, changedPaths: changedPathsFor(), selectedPaths: [TEST_REL], baseRevision: 'fixture-base',
      readStaged: (rel) => rel === TEST_REL ? stagedText : rel === MANIFEST_REL ? manifestJson() : planJson(),
      readBase: () => baseText,
      verifySplit: () => { verifications += 1; return true; },
    });
    assert.deepEqual([...eligible], []);
    assert.equal(verifications, 0, 'there are no attributable changed bytes to prove');
  }
});

test('relevance: an unrelated qualifying family is never verified for the selected test', (t) => {
  const root = tempRepo(t);
  seedHead(root, { testSource: HEAD_TEST_SOURCE });
  const unrelated = `${MEMDA_DIR}/irrelevant.js`;
  const unrelatedFiles = [unrelated, `${MEMDA_DIR}/irrelevant/state.js`];
  const unrelatedManifest = `lint/split-manifests/${require('../tools/split-file/emit-cjs').slugFor(unrelated)}.json`;
  for (const file of unrelatedFiles) writeFile(root, file, 'module.exports = {};\n');
  writeFile(root, unrelatedManifest, manifestJson({ entry: unrelated, state: unrelatedFiles[1], files: unrelatedFiles }));
  writeFile(root, planPathFor(unrelated), planJson({ entry: unrelated, layout: { dir: `${MEMDA_DIR}/irrelevant` } }));
  stageSplit(root, { testSource: retargeted(root, HEAD_TEST_SOURCE) });
  const verified = [];
  const eligible = splitRerunEligibility({
    repoRoot: root, changedPaths: changedPathsFor(...unrelatedFiles), selectedPaths: [TEST_REL], planPath: PLAN_REL,
    verifySplit: ({ entry }) => { verified.push(entry); return true; },
  });
  assert.deepEqual([...eligible.keys()], [TEST_REL]);
  assert.deepEqual(verified, [ENTRY], 'only the family that actually rewrites this test is proven');
});

test('relevance: a header-only rewrite still requires the exact split proof', (t) => {
  const root = tempRepo(t);
  const original = '// @test-inputs: ../server.js\nmodule.exports = 1;\n';
  seedHead(root, { testSource: original });
  const staged = applyHeaderRule(original, TEST_REL, { root, entry: ENTRY, layoutDir: LAYOUT });
  stageSplit(root, { testSource: staged });
  const verified = [];
  const eligible = splitRerunEligibility({
    repoRoot: root, changedPaths: changedPathsFor(), selectedPaths: [TEST_REL], planPath: PLAN_REL,
    verifySplit: ({ entry }) => { verified.push(entry); return true; },
  });
  assert.deepEqual([...eligible.keys()], [TEST_REL]);
  assert.deepEqual(verified, [ENTRY]);
});

test('relevance: a staged test drifting after the proof is never granted an allowance', (t) => {
  const { root } = snapshotRepo(t);
  let testReads = 0;
  const eligible = splitRerunEligibility({
    repoRoot: root, changedPaths: changedPathsFor(), selectedPaths: [TEST_REL], planPath: PLAN_REL,
    readStaged: (rel) => {
      const text = git(root, ['show', `:${rel}`]);
      return rel === TEST_REL && ++testReads > 1 ? text + '// later hand edit\n' : text;
    },
    verifySplit: () => true,
  });
  assert.deepEqual([...eligible], []);
  assert.equal(testReads, 2, 'preflight bytes are rechecked after their proof, not used as stale authority');
});

test('relevance: ordered multi-family headers and cross-test proof memoization stay exact', (t) => {
  const root = tempRepo(t);
  const other = `${CTM_DIR}/other.js`;
  const otherLayout = `${CTM_DIR}/other`;
  const otherFiles = [other, `${otherLayout}/state.js`];
  const otherManifest = `lint/split-manifests/${require('../tools/split-file/emit-cjs').slugFor(other)}.json`;
  const secondTest = `${CTM_DIR}/tests/second.test.js`;
  const original = '// @test-inputs: ../other.js ../server.js\n' + HEAD_TEST_SOURCE
    + "const otherSource = fs.readFileSync(path.join(__dirname, '..', 'other.js'), 'utf8');\n";
  for (const file of otherFiles) writeFile(root, file, 'module.exports = {};\n');
  writeFile(root, secondTest, original);
  seedHead(root, { testSource: original });
  const expected = (rel) => {
    let text = retargeted(root, original, rel, other);
    text = applyHeaderRule(text, rel, { root, entry: other, layoutDir: otherLayout });
    text = retargeted(root, text, rel, ENTRY);
    return applyHeaderRule(text, rel, { root, entry: ENTRY, layoutDir: LAYOUT });
  };
  writeFile(root, otherManifest, manifestJson({ entry: other, state: otherFiles[1], files: otherFiles, planSha256: 'd'.repeat(64) }));
  writeFile(root, planPathFor(other), planJson({ entry: other, layout: { dir: otherLayout } }));
  writeFile(root, secondTest, expected(secondTest));
  stageSplit(root, { testSource: expected(TEST_REL) });
  const options = { repoRoot: root, changedPaths: changedPathsFor(...otherFiles, secondTest), selectedPaths: [TEST_REL, secondTest], planPath: PLAN_REL };
  const verified = [];
  const eligible = splitRerunEligibility({ ...options, verifySplit: ({ entry }) => { verified.push(entry); return true; } });
  assert.deepEqual([...eligible.keys()], [TEST_REL, secondTest]);
  assert.deepEqual(verified, [other, ENTRY], 'manifest order is retained and each proof runs once across both tests');
  assert.deepEqual(eligible.get(TEST_REL), { entry: other, planSha256: 'd'.repeat(64) });
  const refused = [];
  const denied = splitRerunEligibility({ ...options, verifySplit: ({ entry }) => { refused.push(entry); return entry !== other; } });
  assert.deepEqual([...denied], [], 'skipping a failed proof cannot explain the staged multi-family bytes');
  assert.deepEqual(refused, [other, ENTRY], 'a refusal is memoized too');
});

test('adapter relevance: another changed test cannot trigger proof or forgive the selected hand edit', async (t) => {
  const root = tempRepo(t);
  const chosen = `${CTM_DIR}/tests/chosen.test.js`;
  writeFile(root, chosen, 'module.exports = 1;\n');
  seedHead(root, { testSource: HEAD_TEST_SOURCE });
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  writeFile(root, chosen, 'module.exports = 2;\n');
  stageSplit(root, { testSource: retargeted(root, HEAD_TEST_SOURCE) });
  const proofCalls = path.join(root, 'proof-calls.txt');
  writeFile(root, 'tools/split-file.js', `require('node:fs').appendFileSync(${JSON.stringify(proofCalls)}, 'verify\\n');\n`);
  const gatePlan = path.join(root, 'gate-plan.json');
  fs.writeFileSync(gatePlan, JSON.stringify({ snapshot: { base }, changes: [...changedPathsFor(chosen)].map(to => ({ to })) }));
  const { EventEmitter } = require('node:events');
  let executions = 0;
  const spawnImpl = () => {
    executions += 1;
    const child = new EventEmitter();
    child.pid = 999999999;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from('TAP version 13\nnot ok 1 - selected hand edit\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n'));
      child.exitCode = 1;
      child.emit('close', 1, null);
    });
    return child;
  };
  const { runProjectTestFiles } = require('../tools/test-runner-adapter');
  const receipt = await runProjectTestFiles({
    noBroker: true, noCache: true, project: 'ctm', projectRoot: path.join(root, CTM_DIR), repoRoot: root,
    files: ['tests/chosen.test.js'], concurrency: 1, attempts: 3, planPath: gatePlan,
    runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'), timingsPath: path.join(root, 'timings.json'),
    flakyLedgerPath: path.join(root, 'flake.jsonl'), tree: 'a'.repeat(40), baseEnv: { PATH: process.env.PATH }, quiet: true, spawnImpl,
  });
  const row = receipt.result.tests[0];
  assert.equal(fs.existsSync(proofCalls), false, 'the real adapter excludes the globally changed but unselected reader');
  assert.equal(row.verdict, 'FAIL');
  assert.equal(executions, 1, 'the selected hand edit retains its hard first-attempt failure');
  assert.equal(row.attempts.length, 1);
  assert.deepEqual(row.reasons, ['changed test failed on its first attempt']);
});

test('gate snapshot: HEAD already holds the split, so the plan base is what makes it eligible', (t) => {
  const { root, base } = snapshotRepo(t);
  assert.equal(resolveBaseRevision(root, PLAN_REL), base, 'the base comes from the plan, not HEAD');
  assert.equal(git(root, ['show', `HEAD:${TEST_REL}`]), git(root, ['show', `:${TEST_REL}`]), 'the fixture really is the snapshot shape: HEAD == index');

  const eligible = splitRerunEligibility({ repoRoot: root, changedPaths: changedPathsFor(), planPath: PLAN_REL, verifySplit: () => true });

  assert.deepEqual([...eligible.keys()], [TEST_REL]);
  assert.equal(eligible.get(TEST_REL).entry, ENTRY);

 // The rule this replaces read "before" from HEAD. In this shape that is the commit's own bytes, so
 // the file read as unedited and the eligibility check admitted NOTHING in the real gate -- the
 // behavior the plan base restores.
  const withHeadAsBase = splitRerunEligibility({ repoRoot: root, changedPaths: changedPathsFor(), planPath: PLAN_REL, baseRevision: 'HEAD', verifySplit: () => true });
  assert.deepEqual([...withHeadAsBase.keys()], [], 'the removed HEAD rule was inert here; the plan base is what admits the split');
});

test('gate snapshot: a retargeted-then-hand-edited file is NOT eligible -- the base, not HEAD, decides', (t) => {
  const handEdit = '\n// hand edit by the author\n';
  const { root, retargetedText } = snapshotRepo(t, { handEdit });

  const eligible = splitRerunEligibility({ repoRoot: root, changedPaths: changedPathsFor(), planPath: PLAN_REL, verifySplit: () => true });
  assert.deepEqual([...eligible.keys()], []);

 // Why a HEAD-based "before" cannot see the hand edit: in the snapshot HEAD IS the commit's own
 // bytes, so the comparison runs the splitter over its own output -- already-retargeted text holds
 // no `readFileSync(<entry>)` site left, the pass returns it unchanged, and the hand edit is
 // indistinguishable from split output. Reproduced here directly, on the same fixture.
  const stagedText = `${retargetedText}${handEdit}`;
  assert.equal(git(root, ['show', `HEAD:${TEST_REL}`]), stagedText);
  assert.equal(git(root, ['show', `:${TEST_REL}`]), stagedText, 'the fixture really is the snapshot shape: HEAD == index');
  const sites = findSites(stagedText, root, TEST_REL, ENTRY).sites;
  assert.equal(sites.length, 0, 'nothing left for the retarget pass to rewrite');
  assert.equal(rewriteSource(stagedText, TEST_REL, ENTRY, sites), stagedText, 'the HEAD-based comparison is a tautology here');

 // The plan's base is the whole difference: the pre-split revision makes the same hand edit visible.
  assert.equal(resolveBaseRevision(root, PLAN_REL), git(root, ['rev-parse', 'HEAD^']).trim());
});

test('gate snapshot: a plan with no snapshot.base admits nothing', (t) => {
  const { root } = snapshotRepo(t, { plan: () => ({ snapshot: null }) });
  assert.equal(resolveBaseRevision(root, PLAN_REL), null);

 // Fail closed before any verdict is asked for: with no base there is nothing to measure against,
 // so the splitter is never even consulted.
  const eligible = splitRerunEligibility({
    repoRoot: root,
    changedPaths: changedPathsFor(),
    planPath: PLAN_REL,
    verifySplit: () => { throw new Error('the splitter must not be consulted without a base'); },
  });

  assert.deepEqual([...eligible.keys()], []);
});

test('gate snapshot: the default verification is handed the base revision', (t) => {
  const root = tempRepo(t);
  const recorded = path.join(root, 'verify-argv.json');
  writeFile(root, 'tools/split-file.js', `require('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`);
  writeFile(root, 'plan.json', planJson());

  const verified = defaultVerifySplit({ repoRoot: root, planPath: 'plan.json', manifestPath: 'manifest.json', baseRevision: 'HEAD^{commit}' });

  assert.equal(verified, true, 'a verify that exits 0 with no shadow findings is a pass');
  assert.deepEqual(JSON.parse(fs.readFileSync(recorded, 'utf8')), ['verify', '--staged', '--original-rev', 'HEAD^{commit}', '--plan', 'plan.json']);
});

test('gate snapshot: no plan file, and an unresolvable base, both admit nothing', (t) => {
  const missing = snapshotRepo(t, { plan: () => null });
  assert.equal(resolveBaseRevision(missing.root, PLAN_REL), null);
  assert.deepEqual([...splitRerunEligibility({ repoRoot: missing.root, changedPaths: changedPathsFor(), planPath: PLAN_REL, verifySplit: () => true }).keys()], []);

  const unresolvable = snapshotRepo(t, { plan: () => ({ snapshot: { base: 'refs/heads/not-in-this-repo' } }) });
  assert.equal(resolveBaseRevision(unresolvable.root, PLAN_REL), null);
  assert.deepEqual([...splitRerunEligibility({ repoRoot: unresolvable.root, changedPaths: changedPathsFor(), planPath: PLAN_REL, verifySplit: () => true }).keys()], []);
});

test('a test file edited exactly by the retarget rewrite is eligible for its verified split', (t) => {
  const root = tempRepo(t);
  seedHead(root, { testSource: HEAD_TEST_SOURCE });
  stageSplit(root, { testSource: retargeted(root, HEAD_TEST_SOURCE) });

  const eligible = splitRerunEligibility({ repoRoot: root, changedPaths: changedPathsFor(), planPath: PLAN_REL, verifySplit: () => true });

  assert.deepEqual([...eligible.keys()], [TEST_REL]);
  assert.equal(eligible.get(TEST_REL).entry, ENTRY);
  assert.equal(eligible.get(TEST_REL).planSha256, 'c'.repeat(64));
});

test('the @test-inputs header token beside the entry is also split output', (t) => {
  const root = tempRepo(t);
  const headSource = [
    '// @test-inputs: ../server.js',
    ...HEAD_TEST_SOURCE.split('\n'),
  ].join('\n');
  seedHead(root, { testSource: headSource });
  const rewritten = retargeted(root, headSource);
  const staged = applyHeaderRule(rewritten, TEST_REL, { root, entry: ENTRY, layoutDir: LAYOUT });
  assert.notEqual(staged, rewritten, 'the fixture really adds the layout directory token');
  assert.match(staged, /^\/\/ @test-inputs: \.\.\/server\.js \.\.\/server\/$/m);
  stageSplit(root, { testSource: staged });

  const eligible = splitRerunEligibility({ repoRoot: root, changedPaths: changedPathsFor(), planPath: PLAN_REL, verifySplit: () => true });

  assert.deepEqual([...eligible.keys()], [TEST_REL]);
});

test('one hand-edited line in the same test file refuses eligibility', (t) => {
  const root = tempRepo(t);
  seedHead(root, { testSource: HEAD_TEST_SOURCE });
  const staged = `${retargeted(root, HEAD_TEST_SOURCE)}\n// hand edit by the author\n`;
  stageSplit(root, { testSource: staged });
  assert.equal(retargeted(root, HEAD_TEST_SOURCE) === staged, false, 'the fixture really differs by hand');

  const eligible = splitRerunEligibility({ repoRoot: root, changedPaths: changedPathsFor(), planPath: PLAN_REL, verifySplit: () => true });

  assert.deepEqual([...eligible.keys()], []);
});

test('no staged split manifest means nothing is eligible', (t) => {
  const root = tempRepo(t);
  seedHead(root, { testSource: HEAD_TEST_SOURCE });
  stageSplit(root, { testSource: retargeted(root, HEAD_TEST_SOURCE), withManifest: false });

  const eligible = splitRerunEligibility({ repoRoot: root, changedPaths: changedPathsFor(), planPath: PLAN_REL, verifySplit: () => true });

  assert.deepEqual([...eligible.keys()], []);
});

test('a manifest whose verify fails means nothing is eligible', (t) => {
  const root = tempRepo(t);
  seedHead(root, { testSource: HEAD_TEST_SOURCE });
  stageSplit(root, { testSource: retargeted(root, HEAD_TEST_SOURCE) });
  let calls = 0;

  const eligible = splitRerunEligibility({
    repoRoot: root,
    changedPaths: changedPathsFor(),
    planPath: PLAN_REL,
    verifySplit: () => { calls += 1; return false; },
  });

  assert.deepEqual([...eligible.keys()], []);
  assert.equal(calls, 1, 'verify runs once per manifest per gate run');
});

test('a verification that throws is "not verified", never an eligible file', (t) => {
  const root = tempRepo(t);
  seedHead(root, { testSource: HEAD_TEST_SOURCE });
  stageSplit(root, { testSource: retargeted(root, HEAD_TEST_SOURCE) });

  const eligible = splitRerunEligibility({
    repoRoot: root,
    changedPaths: changedPathsFor(),
    planPath: PLAN_REL,
    verifySplit: () => { throw new Error('verification could not run'); },
  });

  assert.deepEqual([...eligible.keys()], []);
});

test('a split whose emitted files are NOT all in the commit is not this commit\'s split', (t) => {
  const root = tempRepo(t);
  seedHead(root, { testSource: HEAD_TEST_SOURCE });
  stageSplit(root, { testSource: retargeted(root, HEAD_TEST_SOURCE) });

  const eligible = splitRerunEligibility({
    repoRoot: root,
    changedPaths: new Set([ENTRY, TEST_REL]),
    verifySplit: () => true,
  });

  assert.deepEqual([...eligible.keys()], []);
});

test('the default verifySplit is false for a plan the tree cannot verify', () => {
  const verified = defaultVerifySplit({
    repoRoot: path.resolve(__dirname, '..'),
    planPath: 'lint/split-plans/does-not-exist.json',
    manifestPath: 'lint/split-manifests/does-not-exist.json',
    baseRevision: 'HEAD',
  });
  assert.equal(verified, false);
});

test('the default verifySplit refuses to run without an explicit base revision', () => {
  const verified = defaultVerifySplit({
    repoRoot: path.resolve(__dirname, '..'),
    planPath: PLAN_REL,
    manifestPath: MANIFEST_REL,
  });
  assert.equal(verified, false, 'no base means no verdict -- never verify\'s own HEAD default');
});

test('markChangedTests marks exactly the changed specs and prints one line per eligible file', () => {
  const fileSpecs = [
    { file: 'tests/reads-server.test.js' },
    { file: 'tests/other.test.js' },
    { file: 'tests/bundled.test.js', bundle: { id: 'b1' } },
  ];
  const lines = [];
  markChangedTests(fileSpecs, {
    repoRoot: '/repo',
    projectRoot: `/repo/${CTM_DIR}`,
    changedPaths: new Set([`${CTM_DIR}/tests/reads-server.test.js`, `${CTM_DIR}/tests/other.test.js`, `${CTM_DIR}/tests/bundled.test.js`]),
    splitRerun: new Map([[`${CTM_DIR}/tests/reads-server.test.js`, { entry: ENTRY, planSha256: 'd'.repeat(64) }]]),
    err: { write: (line) => lines.push(line) },
  });

  assert.deepEqual(fileSpecs.map((spec) => spec.changedTest), [true, true, undefined]);
  assert.deepEqual(lines, [`[test-gate] split-rerun eligible: ${CTM_DIR}/tests/reads-server.test.js (split ${ENTRY}, plan ${'d'.repeat(12)})\n`]);
  assert.deepEqual(fileSpecs[0].splitRerun, { entry: ENTRY, planSha256: 'd'.repeat(64) });
  assert.equal(fileSpecs[1].splitRerun, undefined, 'a changed test with no verified split keeps the single-attempt rule');
});

// ---------------------------------------------------------------------------
// The ported shadowed-rewrite check
// ---------------------------------------------------------------------------

function shadowFixture(t, { emitted, plan = SHADOW_PLAN }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-shadow-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFile(root, 'src/app.js', '');
  writeFile(root, 'src/app/state.js', '');
  writeFile(root, 'src/app/parts/01-init.js', emitted);
  writeFile(root, 'lint/split-plans/app.json', `${JSON.stringify(plan, null, 2)}\n`);
  writeFile(root, 'lint/split-manifests/app.json', `${JSON.stringify({
    version: 1, entry: 'src/app.js', kind: 'cjs', planSha256: 'e'.repeat(64),
    state: 'src/app/state.js', files: ['src/app.js', 'src/app/state.js', 'src/app/parts/01-init.js'],
  }, null, 2)}\n`);
  return { root, planPath: 'lint/split-plans/app.json', manifestPath: 'lint/split-manifests/app.json' };
}

const SHADOW_PLAN = {
  version: 1,
  entry: 'src/app.js',
  kind: 'cjs',
  layout: { dir: 'src/app' },
  state: { bound: ['queue'], mutable: [] },
  parts: [{ alias: 'pInit', names: ['boot'] }],
};

test('an emitted pInit.boot() inside a scope binding a local pInit is flagged', (t) => {
  const fixture = shadowFixture(t, {
    emitted: [
      "'use strict';",
      'function withLocal(pInit) {',
      '  return pInit.boot();',
      '}',
      'module.exports = { withLocal };',
      '',
    ].join('\n'),
  });

  assert.deepEqual(shadowedRewrites(fixture), [{ file: 'src/app/parts/01-init.js', line: 3, alias: 'pInit' }]);
});

test('the same fixture without the local binding passes', (t) => {
  const fixture = shadowFixture(t, {
    emitted: [
      "'use strict';",
      'function noLocal() {',
      '  return pInit.boot();',
      '}',
      'module.exports = { noLocal };',
      '',
    ].join('\n'),
  });

  assert.deepEqual(shadowedRewrites(fixture), []);
});

test('an emitted S.queue under a local `queue` is flagged too', (t) => {
  const fixture = shadowFixture(t, {
    emitted: [
      "'use strict';",
      'function shadowed() {',
      '  const queue = [];',
      '  return queue.length + S.queue.length;',
      '}',
      'module.exports = { shadowed };',
      '',
    ].join('\n'),
  });

  assert.deepEqual(shadowedRewrites(fixture), [{ file: 'src/app/parts/01-init.js', line: 4, alias: 'queue' }]);
});

// ---------------------------------------------------------------------------
// Launcher behaviour (controlled attempt receipts, the tests/test-process-launcher.test.js style)
// ---------------------------------------------------------------------------

const CLEAN_CLEANUP = { ok: true, terminal: true, fixture: { ok: true }, lease: { ok: true } };
const SPLIT_RERUN = { entry: ENTRY, planSha256: 'f'.repeat(64) };

function stubScheduler() {
  return { acquire: undefined, snapshot: () => ({}), inFlightCount: () => 0 };
}

async function runControlled(fileSpec, verdicts) {
  const launcher = new TestProcessLauncher({ scheduler: stubScheduler(), resultCache: { lookup: () => null, record: () => {} } });
  let executions = 0;
  launcher._runAttempt = async () => {
    executions += 1;
    const verdict = verdicts[Math.min(executions, verdicts.length) - 1];
    return {
      attempt: executions, verdict, cause: verdict === 'FAIL' ? 'assertion' : null, cleanup: CLEAN_CLEANUP,
      records: [{ name: 'observed', ok: verdict === 'PASS' }], failed: verdict === 'FAIL' ? [{ test: 'observed' }] : [],
      quarantined: [], skips: [], exitCode: verdict === 'FAIL' ? 1 : 0,
    };
  };
  const row = await launcher._runFile({ mode: 'development', rootDir: '/controlled', fileSpec, fileTimeoutMs: 60000 });
  return { row, executions };
}

test('a changed test WITHOUT splitRerun keeps its single attempt and its hard FAIL', async () => {
  const { row, executions } = await runControlled({ file: 'tests/a.test.js', attempts: 3, changedTest: true }, ['FAIL', 'PASS', 'PASS']);

  assert.equal(row.verdict, 'FAIL');
  assert.equal(executions, 1, 'a hand-edited changed test is never rerun');
  assert.deepEqual(row.attempts.map((attempt) => attempt.changedTestValidation), [true]);
  assert.deepEqual(row.reasons, ['changed test failed on its first attempt']);
});

test('a changed test WITH splitRerun that fails once then passes ends FLAKY, naming the plan', async () => {
  const { row, executions } = await runControlled({ file: 'tests/a.test.js', attempts: 3, changedTest: true, splitRerun: SPLIT_RERUN }, ['FAIL', 'PASS']);

  assert.equal(row.verdict, 'FLAKY');
  assert.equal(row.exitCode, 0);
  assert.equal(executions, 2, 'an eligible changed test takes the ordinary rerun-once path');
  assert.deepEqual(row.attempts.map((attempt) => attempt.changedTestValidation), [undefined, undefined]);
  assert.deepEqual(row.reasons, ['test failed before passing on a diagnostic rerun',
    `split-rerun allowance: ${ENTRY} (plan ${'f'.repeat(12)})`]);
});

test('a changed test WITH splitRerun that fails twice ends FAIL', async () => {
  const { row, executions } = await runControlled({ file: 'tests/a.test.js', attempts: 3, changedTest: true, splitRerun: SPLIT_RERUN }, ['FAIL', 'FAIL', 'FAIL']);

  assert.equal(row.verdict, 'FAIL');
  assert.equal(row.exitCode, 1);
  assert.equal(executions, 3, 'the rerun allowance is bounded by the ordinary attempts budget');
  assert.deepEqual(row.reasons, ['terminal attempt failed']);
});

test('release mode still refuses the split-rerun allowance', async () => {
  const { row, executions } = await runControlled({ file: 'tests/a.test.js', attempts: 3, changedTest: true, splitRerun: SPLIT_RERUN }, ['FAIL', 'PASS']);

  assert.equal(row.verdict, 'FLAKY');
  assert.equal(executions, 2);

  const launcher = new TestProcessLauncher({ scheduler: stubScheduler(), resultCache: { lookup: () => null, record: () => {} } });
  let releaseExecutions = 0;
  launcher._runAttempt = async () => {
    releaseExecutions += 1;
    return { attempt: releaseExecutions, verdict: 'FAIL', cause: 'assertion', cleanup: CLEAN_CLEANUP,
      records: [], failed: [{ test: 'observed' }], quarantined: [], skips: [], exitCode: 1 };
  };
  const releaseRow = await launcher._runFile({
    mode: 'release', rootDir: '/controlled', fileTimeoutMs: 60000,
    fileSpec: { file: 'tests/a.test.js', attempts: 3, changedTest: true, splitRerun: SPLIT_RERUN },
  });
  assert.equal(releaseExecutions, 1, 'release mode runs one attempt and forbids diagnostic retries');
  assert.equal(releaseRow.verdict, 'FAIL');
  assert.deepEqual(releaseRow.reasons, ['at least one release attempt did not pass']);
});

test('an UNCHANGED file keeps rerunning exactly as before (no marker, no reason)', async () => {
  const { row, executions } = await runControlled({ file: 'tests/a.test.js', attempts: 3 }, ['FAIL', 'PASS']);

  assert.equal(row.verdict, 'FLAKY');
  assert.equal(executions, 2);
  assert.deepEqual(row.reasons, ['test failed before passing on a diagnostic rerun']);
});

test('the real repository stages split plans where planPathFor says', () => {
 // planSlug() (tools/logical-source.js) dashes the entry's separators; the entry names the CTM
 // project, so the dashed spelling follows the layout rather than being written out again here.
  const slug = ENTRY.replace(/\//g, '-').replace(/\.[^.]*$/, '');
  assert.equal(planPathFor(ENTRY), `lint/split-plans/${slug}.json`);
  assert.equal(fs.existsSync(path.join(repoRoot(), planPathFor(ENTRY))), true, `${planPathFor(ENTRY)} is staged where planPathFor says`);
  assert.equal(fs.existsSync(path.join(repoRoot(), MANIFEST_REL)), true, `${MANIFEST_REL} is staged beside it`);
  assert.equal(fs.existsSync(binScript('split-rerun-eligibility.js', __dirname)), true);
});

test('the flake-ledger record of a split-allowed FLAKY names the split plan; every other record does not', () => {
  const { splitRerunOf } = require('../tools/split-rerun-eligibility');
  const { buildLedgerRecords } = require('../tools/flaky-ledger-lib');
  const allowed = { reasons: ['passed on rerun', 'split-rerun allowance: packages/ctm/server.js (plan 00abcdef1234)'] };
  assert.deepEqual(splitRerunOf(allowed), { entry: 'packages/ctm/server.js', plan: '00abcdef1234' });
  assert.equal(splitRerunOf({ reasons: ['changed test failed on its first attempt'] }), null);
  assert.equal(splitRerunOf({}), null);
  const event = (splitRerun) => ({ file: 'tests/x.test.js', test: 'x', failureText: 'boom', concurrency: 1, splitRerun });
  const [withPlan] = buildLedgerRecords([event(splitRerunOf(allowed))], { project: 'ctm', runId: 'r1' });
  assert.deepEqual(withPlan.splitRerun, { entry: 'packages/ctm/server.js', plan: '00abcdef1234' });
  const [plain] = buildLedgerRecords([event(null)], { project: 'ctm', runId: 'r1' });
  assert.equal(Object.prototype.hasOwnProperty.call(plain, 'splitRerun'), false);
});
