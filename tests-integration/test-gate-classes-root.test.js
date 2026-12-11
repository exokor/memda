'use strict';
const S = require('./test-gate-classes.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
const writeFixture = require('./test-gate-classes.test/parts/01-write-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName } = require('../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { projectDirs } = require('../tools/lib-repo-layout');


// @test-inputs: ../tools/ ../tools/lib/lint-mask.js ../tests/test-contracts.json
// @test-inputs: ../packages/ctm/package.json ../packages/ctm/tests/rendering/playwright.config.js
// Exercises the
// REAL tools/test-gate.sh, tools/lib-test-gate-classes.sh, tools/lib-test-gate-summary.sh
// and tools/pre-commit-hook.sh against a throwaway git fixture under os.tmpdir() --
// never against this checkout's own tree. Heavy phase commands (real project
// installs/test tiers) are replaced with fast stubs via `--phases-file <path>`
// (a test-only override hook the gate sources ONLY when that CLI argument is
// given -- no new environment flags).

{ const __split_t = require('node:test'); S.test = __split_t.test; }




{ const __split_t = require('node:child_process'); S.execFileSync = __split_t.execFileSync; S.spawn = __split_t.spawn; }

S.REPO_ROOT = path.resolve(S.__dirname, '..');
S.GATE = binScript('test-gate.sh', __dirname, { root: S.REPO_ROOT });
S.LIB_SUMMARY = binScript('lib-test-gate-summary.sh', __dirname, { root: S.REPO_ROOT });
S.LIB_CLASSES = binScript('lib-test-gate-classes.sh', __dirname, { root: S.REPO_ROOT });
S.PRE_COMMIT_HOOK = binScript('pre-commit-hook.sh', __dirname, { root: S.REPO_ROOT });
S.TEST_PLAN = binScript('test-plan.js', __dirname, { root: S.REPO_ROOT });
S.TEST_IMPACT_GRAPH = binScript('test-impact-graph.js', __dirname, { root: S.REPO_ROOT });

// Workspace directory names come from the layout table, never a literal path: the OSS export
// re-spells `packages/ctm` / `packages/agent` (tools/lib-repo-layout.js NAME_TO_PROJECT).
const { ctm: CTM_DIR, memda: AGENT_DIR } = projectDirs(S.REPO_ROOT);
{ const __split_t = require('../tools/doc-status-lint'); S.commitReferencesExist = __split_t.commitReferencesExist; S.resolveCommitReferences = __split_t.resolveCommitReferences; }
{ const __split_t = require('../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('../tools/wait-for'); S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../tests/helpers/gate-synthetic-producer-fixture'); S.isNodePhase = __split_t.isNodePhase; S.syntheticOverridePrefix = __split_t.syntheticOverridePrefix; S.writeSyntheticScopes = __split_t.writeSyntheticScopes; }
 // predates --commit entirely (no MODE_COMMIT)

// Host-wide lock dir the real gate uses (tools/test-gate.sh: "${TMPDIR:-/tmp}/ctm-memda-test-gate.lock").
S.LOCK_DIR = path.join(os.tmpdir(), 'ctm-memda-test-gate.lock');

{ const __split_t = require('../tests/helpers/deflake-fixture'); S.sh = __split_t.sh; S.gitEnvFor = __split_t.gitEnvFor; }

S.SYNTHETIC_SUPPORT_FILES = require('../tests/helpers/gate-synthetic-producer-fixture').SYNTHETIC_SUPPORT_FILES;

S.FAST_STUBS = {
  'doc-lint': 'echo MARK_DOCLINT',
  'ctm-lint': 'echo MARK_CTMLINT',
  'memda-lint': 'echo MARK_MEMDALINT',
  'release-contracts': 'echo MARK_RELEASECONTRACTS',
  'test-substrate': 'echo MARK_TESTSUBSTRATE',
  'create-memda-unit': 'echo MARK_CREATEMEMDAUNIT',
  'ctm-unit': 'echo MARK_CTMUNIT',
  'memda-unit': 'echo MARK_MEMDAUNIT',
  shared: 'echo MARK_SHARED',
  'ctm-changed': 'echo MARK_CTMCHANGED',
  'memda-changed': 'echo MARK_MEMDACHANGED',
  'root-selected': 'true',
  'shared-storage-selected': 'true',
  'create-memda-selected': 'true',
  'ctm-selected': 'echo MARK_CTMSELECTED',
  'memda-selected': 'echo MARK_MEMDASELECTED',
  'ctm-render-smoke-image': 'echo MARK_CTMRENDERIMAGE',
  'ctm-render-smoke-curated': 'echo MARK_CTMRENDERCURATED',
  'ctm-render-edited': 'echo MARK_CTMRENDEREDITED',
  // The two tree-wide phases whose command is not a Node lane. A fixture tree carries
  // neither the tools routing nor an isolation ledger, so they must be stubbed exactly like the
  // others. This matters where the REAL gate is invoked with --root pointing at a fixture (the
  // cross-tree case): there the gate's own tree DOES carry the privacy engine, and an
  // unstubbed privacy phase would scan a tree the fixture never intended to be policy-clean.
  'oss-isolation-lint': 'true',
  privacy: 'true',
};

S.test('a broken observational predicate fails closed at the real copied-gate zero-contract guard', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'docs/evidence.md': '# retained evidence\n',
    [`${CTM_DIR}/tests/.deflake/sample.log`]: 'observational fixture\n',
  });
  const fixturePlanner = path.join(fixtureRoot, REPO_BIN_DIR, 'test-plan.js');
  // Layout-neutral: the copied planner's export list is found by its own text, and the replace is
  // asserted to have actually changed it (a stale pattern would silently leave the predicate intact).
  const plannerSource = fs.readFileSync(fixturePlanner, 'utf8');
  // The export list is matched by the predicate's own name, not by what happens to follow it: the
  // export list appends the declared-ownership exports after `isObservationalChangeSet`, so anchoring on the
  // closing brace would silently stop dropping anything.
  const brokenPlanner = plannerSource.replace(', isObservationalChangeSet', '');
  assert.notEqual(brokenPlanner, plannerSource, 'the fixture must actually drop the observational export from the copied planner');
  fs.writeFileSync(fixturePlanner, brokenPlanner);
  const result = writeFixture.runGate(fixtureRoot, gitEnv,
    ['--commit', '--staged-snapshot', '--phases-file', writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS)]);

  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /observational input classification failed/);
});

S.test(`tests-only change under ${AGENT_DIR}/tests/ runs the planned Memda lane only, no CTM lane`, () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${AGENT_DIR}/tests/foo.test.js`]: 'module.exports = {};\n',
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /\[test-gate\] staged classes: tests \(1 file\) → phases: memda-unit, memda-changed/);
  assert.match(result.out, /MARK_MEMDASELECTED/);
  assert.equal((result.out.match(/MARK_MEMDALINT/g) || []).length, 1, result.out);
  assert.doesNotMatch(result.out, /MARK_MEMDAUNIT|MARK_MEMDACHANGED|MARK_CTMUNIT|MARK_CTMCHANGED|MARK_TESTSUBSTRATE|MARK_SHARED/);
});

S.test('selective execution: a CTM test-only snapshot runs the planned selected lane once, not the project unit or changed sweeps', () => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${CTM_DIR}/tests/leaf.test.js`]: 'module.exports = {};\n',
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /MARK_CTMSELECTED/);
  assert.equal((result.out.match(/MARK_CTMLINT/g) || []).length, 1, result.out);
  assert.doesNotMatch(result.out, /MARK_CTMUNIT|MARK_CTMCHANGED/);
});

S.test('selective execution: a selected runner failure fails the gate', () => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${CTM_DIR}/tests/failing-leaf.test.js`]: 'module.exports = {};\n',
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, { ...S.FAST_STUBS, 'ctm-selected': 'exit 23' });

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.notEqual(result.status, 0, `selected failure must fail the gate; output:\n${result.out}`);
  assert.match(result.out, /FAIL  ctm-selected/);
  assert.match(result.out, /VERDICT: FAIL/);
});

S.test('broad infrastructure classes retain both project lint chains', () => {
  const out = S.execFileSync('bash', ['-c', `
    source "${S.LIB_CLASSES}"
    compute_change_classes ${REPO_BIN_DIR}/test-gate-helper.js
    printf '%s\n' "$SELECTED_PHASES"
  `], { encoding: 'utf8' }).trim();
  assert.equal(out, 'release-contracts test-substrate create-memda-unit ctm-unit memda-unit shared ctm-changed memda-changed ctm-lint memda-lint ctm-render-edited');
});

S.test('mixed infrastructure, public, and test changes preserve the broad lint union', () => {
  const out = S.execFileSync('bash', ['-c', `
    source "${S.LIB_CLASSES}"
    compute_change_classes ${REPO_BIN_DIR}/test-gate-helper.js packages/ctm/public/app.js packages/ctm/tests/leaf.test.js
    printf '%s\n' "$SELECTED_PHASES"
  `], { encoding: 'utf8' }).trim();
  assert.equal(out, 'ctm-unit ctm-changed release-contracts test-substrate create-memda-unit memda-unit shared memda-changed ctm-lint memda-lint ctm-render-edited');
});

S.test('a staged render spec schedules ctm-render-edited; a product-only change does not', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);
  const renderSpec = `${CTM_DIR}/tests/rendering/scenarios/render-edited-fixture.spec.js`;

  // (1) A staged render spec: the new phase is scheduled and its edited spec runs.
  writeFixture.commitChange(fixtureRoot, gitEnv, { [renderSpec]: "require('node:test')('fixture', () => {});\n" });
  let result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /staged classes: tests \(1 file\) → phases: .*ctm-render-edited/);
  assert.match(result.out, /MARK_CTMRENDEREDITED/);
  assert.match(result.out, /VERDICT: PASS/);

  // (2) A product-only change selects no render phase -- neither in the class routing
  //     nor in a real gate run.
  const publicOnly = S.execFileSync('bash', ['-c', `
    source "${S.LIB_CLASSES}"
    compute_change_classes packages/ctm/public/x.js
    printf '%s\\n' "$SELECTED_PHASES"
  `], { encoding: 'utf8' }).trim();
  assert.doesNotMatch(publicOnly, /ctm-render-edited/);

  writeFixture.commitChange(fixtureRoot, gitEnv, { [`${CTM_DIR}/server.js`]: 'module.exports = { changed: true };\n' });
  result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);
  assert.equal(result.status, 0, result.out);
  assert.doesNotMatch(result.out, /ctm-render-edited/);
  assert.doesNotMatch(result.out, /MARK_CTMRENDEREDITED/);
});

S.test('selective execution: infrastructure uncertainty retains the broad commit lanes', () => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  const copiedGate = fs.readFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), 'utf8');
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'tools/test-gate.sh': `${copiedGate}\n# harmless planner infrastructure fixture change\n`,
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.equal(result.status, 0, `broad fallback should use the known lanes; output:\n${result.out}`);
  assert.match(result.out, /planner fallback: broad/);
  assert.doesNotMatch(result.out, /SyntaxError/);
  assert.match(result.out, /MARK_RELEASECONTRACTS/);
  assert.match(result.out, /MARK_TESTSUBSTRATE/);
  assert.match(result.out, /MARK_CREATEMEMDAUNIT/);
  assert.match(result.out, /MARK_SHARED/);
  assert.match(result.out, /MARK_CTMUNIT/);
  assert.match(result.out, /MARK_MEMDAUNIT/);
  assert.equal((result.out.match(/MARK_CTMLINT/g) || []).length, 1, result.out);
  assert.equal((result.out.match(/MARK_MEMDALINT/g) || []).length, 1, result.out);
  assert.equal((result.out.match(/MARK_CTMSELECTED/g) || []).length, 1, result.out);
  assert.doesNotMatch(result.out, /MARK_MEMDASELECTED/);
  const report = writeFixture.assertSyntheticCoverage(result, fixtureRoot, [`${CTM_DIR}/tests-integration/server.test.js`], 'ctm-selected');
  const plan = JSON.parse(fs.readFileSync(report.planPath, 'utf8'));
  assert.ok(plan.uncertainty.some((entry) => entry.fallback === 'broad'), 'the actual plan records broad uncertainty');
});

S.test('full root lane discovers a new runnable root contract and excludes hygiene fixtures', (t) => {
  const { fixtureRoot } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const extra = 'tests/full-root-owner.test.js';
  fs.writeFileSync(path.join(fixtureRoot, extra), "require('node:test')('root full owner', () => {});\n");
  const { inventory } = require('../tools/test-plan');
  assert.ok(inventory(fixtureRoot).includes(extra), 'planner inventory must discover new root contracts');
  const source = fs.readFileSync(S.GATE, 'utf8');
  assert.match(source, /root_full_inventory/);
  assert.match(source, /planner\.inventory\(root\)/);
  assert.match(source, /!file\.startsWith\("tests\/fixtures\/"\)/);
});

S.test('document commit citations are deduplicated and resolved in one HEAD traversal plus one local batch', () => {
  const reachable = 'a'.repeat(40);
  const blob = 'b'.repeat(40);
  const missing = 'c'.repeat(40);
  const { calls, execFile } = writeFixture.portableGitStub({ ancestry: [reachable], objectTypes: { [blob]: `blob ${blob}` } });

  const resolved = S.resolveCommitReferences(
    [reachable, reachable.slice(0, 12), blob, missing, 'HEAD', 'dead\nbeef'],
    '/repo',
    { execFile },
  );
  assert.deepEqual([...resolved], [
    [reachable, { oid: reachable, status: 'reachable' }],
    [reachable.slice(0, 12), { oid: reachable, status: 'reachable' }],
    [blob, { oid: null, status: 'invalid' }],
    [missing, { oid: null, status: 'missing' }],
    ['HEAD', { oid: null, status: 'invalid' }],
    ['dead\nbeef', { oid: null, status: 'invalid' }],
  ]);
  // Finite per-corpus Git: one graft probe, one shallow-history probe, one HEAD
  // traversal, one local object batch -- never one process per citation.
  assert.deepEqual(calls.map(({ command, args }) => [command, ...args].join(' ')), [
    'git rev-parse --git-path info/grafts',
    'git rev-parse --is-shallow-repository',
    'git rev-list HEAD',
    'git cat-file --batch-check=%(objecttype) %(objectname)',
  ]);
  assert.equal(calls[3].options.input, `${reachable}\n${reachable.slice(0, 12)}\n${blob}\n${missing}\n`, 'duplicate spellings collapse to one batch line');

  // A shallow repository is refused before any traversal, so the corpus costs
  // only the two preflight probes and no incomplete-history verdict is ever produced.
  const shallowStub = writeFixture.portableGitStub({ ancestry: [reachable], shallow: true });
  assert.throws(() => S.resolveCommitReferences([reachable], '/repo', { execFile: shallowStub.execFile }), /shallow/);
  assert.deepEqual(shallowStub.calls.map(({ args }) => args.join(' ')), [
    'rev-parse --git-path info/grafts',
    'rev-parse --is-shallow-repository',
  ]);

  // The exported boolean wrapper stays a thin compatibility view of the same resolver.
  const existed = S.commitReferencesExist([reachable, missing, 'HEAD'], '/repo', { execFile });
  assert.deepEqual([...existed], [[reachable, true], [missing, false], ['HEAD', false]]);
});

S.test('a portable prefix collision is ambiguous, local objects never add one, and a Git failure fails closed', () => {
  const first = '5c3296459cf8f181bcd19c45598cf95293367dca';
  const second = '5c32a469605fb1fe4532ca608ff423ac05b75200';

  assert.deepEqual([...S.resolveCommitReferences(['5c32', first], '/repo', { execFile: writeFixture.portableGitStub({ ancestry: [first, second] }).execFile })], [
    ['5c32', { oid: null, status: 'ambiguous' }],
    [first, { oid: first, status: 'reachable' }],
  ]);

  // An unrelated local object sharing the prefix is not a portable candidate: prefix
  // identity comes from HEAD ancestry and the archive, not from local cat-file.
  const localOnly = writeFixture.portableGitStub({ ancestry: [first], objectTypes: { '5c32': `commit ${second}` } });
  assert.deepEqual([...S.resolveCommitReferences(['5c32'], '/repo', { execFile: localOnly.execFile })], [
    ['5c32', { oid: first, status: 'reachable' }],
  ]);

  assert.throws(
    () => S.resolveCommitReferences([first], '/repo', { execFile: writeFixture.portableGitStub({ failure: { verb: 'rev-list', message: 'fatal: bad revision HEAD' } }).execFile }),
    /bad revision HEAD/,
  );
});

S.test('SHA-256 citations resolve at the 64-character width', () => {
  const reachable = 'ab12'.repeat(16);
  const unreferenced = 'cd34'.repeat(16);
  const { calls, execFile } = writeFixture.portableGitStub({ ancestry: [reachable], objectTypes: { [unreferenced]: `commit ${unreferenced}` } });

  assert.deepEqual([...S.resolveCommitReferences([reachable, reachable.slice(0, 8), unreferenced], '/repo', { execFile })], [
    [reachable, { oid: reachable, status: 'reachable' }],
    [reachable.slice(0, 8), { oid: reachable, status: 'reachable' }],
    [unreferenced, { oid: unreferenced, status: 'unretained' }],
  ]);
  assert.equal(calls.length, 4);
});

S.test('mixed obligations return success for set-e callers', () => {
  const status = S.execFileSync('bash', ['-c', `
    set -e
    source "${S.LIB_CLASSES}"
    compute_change_classes packages/ctm/tests/x.test.js docs/x.html
  `], { encoding: 'utf8' });
  assert.equal(status, '');
});

S.test('phase obligations are monotonic when docs and lint files join test edits', () => {
  const out = S.execFileSync('bash', ['-c', `
    source "${S.LIB_CLASSES}"
    compute_change_classes \
      'packages/ctm/tests/a test.test.js' \
      'packages/agent/tests/b.test.js' \
      'packages/ctm/lint/rules.js' \
      'docs/example.html'
    printf '%s\\n' "$SELECTED_PHASES"
  `], { encoding: 'utf8' }).trim();

  assert.equal(out, 'doc-lint ctm-unit ctm-changed memda-unit memda-changed ctm-lint memda-lint');
});

S.test('docs preserve root-test and both-project lint obligations', () => {
  const out = S.execFileSync('bash', ['-c', `
    source "${S.LIB_CLASSES}"
    compute_change_classes tests/root.test.js lint/source-pins.json README.md
    printf '%s\\n' "$SELECTED_PHASES"
  `], { encoding: 'utf8' }).trim();

  assert.equal(out, 'doc-lint test-substrate release-contracts ctm-lint memda-lint');
});

S.test('mixed ctm-src + docs change preserves root contracts and runs the planned CTM lane plus doc-lint', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${CTM_DIR}/server.js`]: 'module.exports = { changed: true };\n',
    'MEMORY.md': '# notes\n',
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /staged classes: docs \(1 file\), ctm-src \(1 file\) → phases:/);
  assert.match(result.out, /MARK_RELEASECONTRACTS/);
  assert.match(result.out, /MARK_TESTSUBSTRATE/);
  assert.match(result.out, /MARK_CTMSELECTED/);
  assert.equal((result.out.match(/MARK_CTMLINT/g) || []).length, 1, result.out);
  assert.doesNotMatch(result.out, /MARK_CTMUNIT|MARK_CTMCHANGED/);
  assert.match(result.out, /MARK_DOCLINT/);
  assert.doesNotMatch(result.out, /MARK_MEMDAUNIT|MARK_MEMDACHANGED/);
});

S.test('empty delta prints "none -> phases: none" and PASSes with no phases run', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  // No commitChange() call: HEAD~1...HEAD is empty (baseline commit has a parent? it
  // doesn't -- guard by making a no-op second commit with --allow-empty).
  S.sh('git', ['commit', '-q', '--allow-empty', '-m', 'noop'], fixtureRoot, gitEnv);
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /\[test-gate\] staged classes: none → phases: none/);
  assert.match(result.out, /VERDICT: PASS/);
  assert.doesNotMatch(result.out, /-RAN/);
});

S.test('--fast is unchanged by routing -- runs ctm-unit/memda-unit/shared regardless of change class', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, { 'MEMORY.md': '# notes\n' });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--fast', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.doesNotMatch(result.out, /staged classes/);
  assert.match(result.out, /MARK_CTMUNIT/);
  assert.match(result.out, /MARK_MEMDAUNIT/);
  assert.match(result.out, /MARK_SHARED/);
});

// ---------------------------------------------------------------------------
// The host-wide gate lock this section
// used to cover (acquire_gate_lock/release_gate_lock, GATE_LOCK_DIR, "lock
// acquired", "waiting for gate pid ...", stale-pid takeover, 1,800s give-up) is
// DELETED -- every test-spawning phase already claims its own width from the
// host-wide capacity broker, so two gates no longer need to
// serialize on a whole-gate mutex. Adjacent coverage (concurrent
// gates never wait, "waiting for gate pid" is gone from the script, and a
// background member is actually killed on SIGTERM) lives in
// tests-integration/test-gate-summary.test.js's --phases-file-driven DAG tests (d)/(e)/(g),
// which exercise the DAG executor directly rather than through this file's
// git-fixture apparatus. This section keeps only what still needs a real git
// fixture: proving no lock DIR is ever created any more, and that --no-lock
// stays a harmless, accepted no-op for an existing caller's command line.
// ---------------------------------------------------------------------------

S.test('--no-lock prints the harmless no-op line and still runs', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, { [`${CTM_DIR}/server.js`]: 'x\n' });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile, '--no-lock']);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /--no-lock is a no-op since the capacity broker; flag removed next release/);
  assert.doesNotMatch(result.out, /lock acquired/);
  assert.strictEqual(fs.existsSync(S.LOCK_DIR), false, 'no lock dir is ever created any more');
});

// ---------------------------------------------------------------------------
// --root + pre-commit-hook.sh fallback for a stale staged gate
// ---------------------------------------------------------------------------

S.test('--root points the gate at a different tree than its own $0 location', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, { 'MEMORY.md': '# notes\n' });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  // Invoke the copy that lives OUTSIDE fixtureRoot (this repo's real tools/test-gate.sh)
  // but point --root at fixtureRoot -- it must classify/act against fixtureRoot, not
  // against this checkout.
  const result = writeFixture.runGate(S.REPO_ROOT, gitEnv, ['--commit', '--staged-snapshot', '--root', fixtureRoot, '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /staged classes: docs \(1 file\) → phases: doc-lint/);
});
