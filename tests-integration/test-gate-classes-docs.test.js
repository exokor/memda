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
const CTM_DIR = projectDirs(S.REPO_ROOT).ctm;
{ const __split_t = require('../tools/doc-status-lint'); S.commitReferencesExist = __split_t.commitReferencesExist; S.resolveCommitReferences = __split_t.resolveCommitReferences; }
{ const __split_t = require('../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('../tools/wait-for'); S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../tests/helpers/gate-synthetic-producer-fixture'); S.isNodePhase = __split_t.isNodePhase; S.syntheticOverridePrefix = __split_t.syntheticOverridePrefix; S.writeSyntheticScopes = __split_t.writeSyntheticScopes; }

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

S.test('root integration routing: copied gate persists the selected root plan and synthetic receipt', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const selected = 'tests-integration/leaf.test.js';
  writeFixture.commitChange(fixtureRoot, gitEnv, { [selected]: "require('node:test')('root integration leaf', () => {});\n" });
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS)]);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /staged classes: tests \(1 file\) → phases: [^\n]*ctm-lint/);
  assert.doesNotMatch(result.out, /planner fallback: broad/);
  assert.equal((result.out.match(/MARK_CTMLINT/g) || []).length, 1, result.out);
  const report = writeFixture.assertSyntheticCoverage(result, fixtureRoot, [selected], 'root-selected');
  const plan = JSON.parse(fs.readFileSync(report.planPath, 'utf8'));
  assert.deepEqual(plan.changes.map((change) => change.to).filter(Boolean), [selected]);
  assert.deepEqual(plan.dispositions.filter((entry) => entry.disposition === 'run').map((entry) => entry.file), [selected]);
  assert.equal(plan.fallback, false);
  assert.ok(plan.dispositions.some((entry) => entry.file === `${CTM_DIR}/tests-integration/server.test.js`
    && entry.disposition !== 'run'), 'unrelated project inventory must remain unselected');
});

S.test('root integration routing: mixed gate infrastructure retains broad fail-closed selection', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const knownInfrastructure = 'tools/lib-test-gate-summary.sh';
  const existingInfrastructure = fs.readFileSync(path.join(fixtureRoot, knownInfrastructure), 'utf8');
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [knownInfrastructure]: existingInfrastructure + '\n# root-routing fixture edit\n',
    'tests-integration/leaf.test.js': "require('node:test')('root integration leaf', () => {});\n",
  });
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS)]);

  assert.equal(result.status, 0, result.out);
  const stagedLine = result.out.match(/\[test-gate\] staged classes: ([^\n]+)/)?.[1];
  assert.ok(stagedLine, result.out);
  assert.match(stagedLine, /infra \(1 file\)/);
  const selectedPhases = stagedLine.split(' → phases: ')[1].split(', ').sort();
  assert.deepEqual(selectedPhases, [
    'create-memda-unit', 'ctm-changed', 'ctm-lint', 'ctm-render-edited', 'ctm-unit',
    // `privacy` joins the unconditional --commit obligation beside release-contracts, so a
    // mixed/broad delta selects it too.
    'privacy', 'release-contracts', 'shared', 'test-substrate', 'memda-changed', 'memda-lint', 'memda-unit',
    // `derived-fresh` is unconditional for a --commit --staged-snapshot run.
    'derived-fresh',
  ].sort());
  assert.match(result.out, /shell fallback: broad/);
  assert.match(result.out, /planner fallback: broad/);
  assert.match(result.out, /planner fallback: broad \(tools\/lib-test-gate-summary\.sh\)/);
  assert.match(result.out, /MARK_CTMUNIT/);
  assert.match(result.out, /MARK_MEMDAUNIT/);
});

// ---------------------------------------------------------------------------
// change-class routing
// ---------------------------------------------------------------------------

S.test('docs-only change runs only doc-lint and no test lanes', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'docs/contributing/x.html': '<html></html>\n',
    'MEMORY.md': '# notes\n',
    'docs/contributing/audit.md': '# documentation-only fixture\n',
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /\[test-gate\] staged classes: docs \(3 files\) → phases: doc-lint/);
  assert.match(result.out, /MARK_DOCLINT/);
  assert.doesNotMatch(result.out, /MARK_CTMUNIT|MARK_MEMDAUNIT|MARK_TESTSUBSTRATE/);
  assert.doesNotMatch(result.out, /lock acquired/);
  // The message was retired ("skipping the
  // host-wide gate lock" -- misleading now that the lock is deleted
  // entirely) in favor of an honest description of the same underlying signal.
  assert.match(result.out, /docs-only commit: no test lanes selected/);
  assert.doesNotMatch(result.out, /VERDICT: INCONCLUSIVE/); // release-contracts (a Node phase) now runs on docs-only deltas too, so its evidence lines are expected
  assert.strictEqual(fs.existsSync(S.LOCK_DIR), false, 'lock dir must not be left behind');
});

S.test('documentation-class JSON retains its actual planned Node owner without a no-test claim', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  // The path stays inside the CTM package on purpose: the point of the case is that a
  // documentation-class JSON attributed to the CTM component keeps its planned Node owner.
  // A repo-root `docs/` path is documentation-class too, but it resolves to the ROOT
  // component, whose phase carries no Node contracts and prints the docs-only claim.
  writeFixture.commitChange(fixtureRoot, gitEnv, { [`${CTM_DIR}/docs/audit.json`]: '{}\n' });
  const result = writeFixture.runGate(fixtureRoot, gitEnv,
    ['--commit', '--staged-snapshot', '--phases-file', writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS)]);
  assert.equal(result.status, 0, result.out);
  const report = writeFixture.assertSyntheticCoverage(result, fixtureRoot,
    [`${CTM_DIR}/tests-integration/server.test.js`], 'ctm-selected');
  const plan = JSON.parse(fs.readFileSync(report.planPath, 'utf8'));
  assert.ok(plan.uncertainty.some((entry) => entry.file === `${CTM_DIR}/docs/audit.json`
    && entry.fallback === 'component' && entry.component === 'ctm'));
  assert.match(result.out, /documentation-class commit: retaining planned Node contracts/);
  assert.doesNotMatch(result.out, /docs-only commit: no test lanes selected/);
});

S.test('observational evidence with and without docs keeps metadata obligations without inventing runnable contracts', (t) => {
  // Workspace directory names come from the layout table: a bare `packages/ctm` / `memda`
  // is not path-mapped by the OSS export (only `memda` is brand-renamed), so a literal list would
  // name either a directory that moved or one that never exists there.
  const layout = projectDirs(S.REPO_ROOT);
  for (const project of [layout.ctm, layout['memda']]) {
    for (const withDocs of [false, true]) {
      const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
      t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
      writeFixture.commitChange(fixtureRoot, gitEnv, {
        ...(withDocs ? { 'docs/evidence.md': '# retained evidence\n' } : {}),
        [`${project}/tests/.deflake/sample.log`]: 'observational fixture\n',
      });
      const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);
      const result = writeFixture.runGate(fixtureRoot, gitEnv,
        ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);
      assert.equal(result.status, 0, result.out);
      assert.match(result.out, /observational-only changes: zero runnable contracts/);
      if (withDocs) assert.match(result.out, /MARK_DOCLINT/);
      assert.match(result.out, project === layout['memda'] ? /MARK_MEMDALINT/ : /MARK_CTMLINT/);
      assert.doesNotMatch(result.out, /MARK_CTMSELECTED|MARK_MEMDASELECTED|MARK_CTMUNIT|MARK_MEMDAUNIT/);
    }
  }
});
