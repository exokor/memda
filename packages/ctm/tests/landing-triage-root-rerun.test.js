// @test-inputs: ../lib/landing/train.js helpers/landing-world.js

'use strict';

// Acceptance (the landing-triage half): the base rerun (`train.rerunOnBase`) must attribute a ROOT launcher's rows to
// the files that launcher ran.
//
// The failure mode: a ROOT launcher's files run through `tools/with-test-slots.js`, whose runner
// prints the SAME `[run-hermetic] FAILED (N file(s)):` label every non-ctm runner prints. A parser that
// only reads that label (train.js LABEL_PROJECTS) places those already-repo-relative rows under the agent
// directory, they never equal the root group's `files`, and `failedOnBase` comes back `[]` — so reds main
// already had are counted as "introduced" and every repair job fails while main is red.
//
// The replay fixture below is a base-rerun tail in the shape the root launcher produces: the root
// launcher ran several files and the runner named a subset of them.
//
// Tier: unit. The first three cases are pure (the extracted `attributeRerunFailures` helper over the
// real parser output); the last drives the real `rerunOnBase` end to end in a scratch git repository
// with a TOY root launcher — no gate, no port, and never this repository's own suite.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const train = require('../lib/landing/train');
// Layout names come from the layout itself (layout-literal-lint): a test may not spell a project
// directory or the bin directory, both of which the OSS export moves. The agent project is looked up
// through NAME_TO_PROJECT (`memda` -> whichever directory that spelling maps to here) exactly as
// landing-failure-identity.test.js does.
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const { binDirName } = require('@memda/shared/repo-root');
const { createWorldRegistry } = require('./helpers/landing-world');

// The scratch repository below is shaped like THIS repo but carries no `bin/`/`tools/` dir of its own, so
// the product's repo-root resolver (`@memda/shared/repo-root`#binScript/resolveBinDir) would fall back to
// the host's `MEMDA_CORE_DIR` checkout and read a DIFFERENT tree's `tools/test-runner-adapter.js` as
// canonical — `replayVerdict` then answers `unproven`, so `rerunOnBase` reports every file unproven
// instead of the fixture's own reds. `helpers/landing-world.js` drops the same variable for the git
// children a scratch world spawns, but the product reads it IN-PROCESS here, so this suite drops it for
// its run (in `before()`, never at module scope). The runner spawns one process per test file.
before(() => { delete process.env.MEMDA_CORE_DIR; });

const CTM_DIR = projectDirs().ctm;
const MEMDA_DIR = projectDirs()[NAME_TO_PROJECT.get('memda')];
const BIN_DIR = binDirName(__dirname);

const { mkTmp, initRepo, runOk, cleanup } = createWorldRegistry();

after(async () => {
  await cleanup();
});

// The ROOT files a base rerun is handed (train.js:1042 prints them as the `$ (cd . && …)` line), and the
// subset the runner's terminal FAILED block named.
const RAN = [
  'tests-integration/alpha-sync.test.js',
  'tests/beta-repin.test.js',
  'tests/gamma-sync.test.js',
  'tests/delta-guard.test.js',
  'tests/epsilon-merge.test.js',
  'tests/zeta-manifest.test.js',
  'tests/eta-analyze.test.js',
];
const NAMED = [
  'tests/beta-repin.test.js',
  'tests/gamma-sync.test.js',
  'tests/epsilon-merge.test.js',
  'tests/zeta-manifest.test.js',
  'tests/eta-analyze.test.js',
];

// The base-rerun tail shape: the runner's attribution line, the FAILED block header at
// column 0 (tools/test-runner-adapter.js:890 writes it with a leading blank line and no indent), then one
// `- <path>: <reason>` row per file (tools/test-runner-adapter.js:900). No `[test-gate] >>> <phase>`
// header is in force here — the base rerun appends runner output, never a gate transcript.
const BASE_OUTPUT = [
  '[run-hermetic] FAIL (introduced 0, pre-existing 5)',
  '',
  '[run-hermetic] FAILED (5 file(s)):',
  ...NAMED.map((file) => `  - ${file}: terminal attempt failed`),
  '',
].join('\n');

// The same grouping `rerunOnBase` builds (train.js:1020-1033): each file routed by `launcherFor`, files
// kept RELATIVE to that launcher's cwd. Built here through the real router so the test cannot drift from
// the production grouping.
function groupsFor(files) {
  const groups = [];
  for (const file of files) {
    const routed = train.launcherFor(file);
    let group = groups.find((candidate) => candidate.id === routed.launcher.id);
    if (!group) {
      group = { id: routed.launcher.id, launcher: routed.launcher, files: [] };
      groups.push(group);
    }
    group.files.push(routed.file);
  }
  return groups;
}

// The group whose launcher RUNS at `dir` — the launcher's own `dir`, which is a PATH (the base
// worktree-relative directory its files are relative to), or `null` for the root launcher.
//
// NOT the launcher `id`: train.js:961 is explicit that the id is "the group key this module sorts and
// prints by, never a path", and the OSS export renames it (the agent launcher's id is `memda` here and
// `memda` there) while `dir` stays the layout path (`packages/ctm`, `packages/agent`). Selecting by id
// is what made this file red in the export gate phase; selecting by `dir` reads the same group in both
// layouts, and `dir` is also the value the attribution actually keys on (train.js `launcherFor`).
const group = (files, dir) => {
  const found = groupsFor(files).find((candidate) => candidate.launcher.dir === dir);
  assert.ok(found, `no group at ${dir === null ? 'the repository root' : dir} for ${files.join(', ')}`);
  return found;
};

// ================================================================================================
// A ROOT group is attributed from its own launcher's context
// ================================================================================================

describe('a root group names the files its launcher printed', () => {
  test('the root files route to the root launcher (cwd = the repository root)', () => {
    const root = group(RAN, null);
    assert.strictEqual(root.launcher.dir, null, 'a root launcher runs in the base worktree root');
    assert.deepStrictEqual(root.files, RAN, 'its rows are already repo-relative — no directory is added');
  });

  test('the label rule alone mis-places every row (the regression this fix removes)', () => {
    // The old reading: `parsed.tests` puts the `run-hermetic` block under the agent directory, so no row
    // ever equals a root `group.files` entry and the attribution comes back empty.
    const parsed = train.failedFilesFromLog(BASE_OUTPUT);
    assert.deepStrictEqual(parsed.tests, NAMED.map((file) => `${MEMDA_DIR}/${file}`));
    assert.ok(parsed.tests.every((file) => !RAN.includes(file)), 'none of the mis-placed rows is a root file');
  });

  test('the launcher context names exactly the files the runner printed', () => {
    const named = train.attributeRerunFailures(group(RAN, null), train.failedFilesFromLog(BASE_OUTPUT));
    assert.deepStrictEqual([...named].sort(), [...NAMED].sort());
  });
});

// ================================================================================================
// A PROJECT group is attributed exactly as it was
// ================================================================================================

describe('the project launchers keep today’s reading', () => {
  test('a ctm row (printed relative to the project dir) is still attributed', () => {
    const file = `${CTM_DIR}/tests/landing-queue.test.js`;
    const output = '\n[test-suite] FAILED (1 file(s)):\n  - tests/landing-queue.test.js: terminal attempt failed\n';
    const named = train.attributeRerunFailures(group([file], CTM_DIR), train.failedFilesFromLog(output));
    assert.deepStrictEqual([...named], ['tests/landing-queue.test.js']);
  });

  test('an agent row (the same `run-hermetic` label, relative to the agent dir) is still attributed', () => {
    const file = `${MEMDA_DIR}/tests/beta-repin.test.js`;
    const output = '\n[run-hermetic] FAILED (1 file(s)):\n  - tests/beta-repin.test.js: terminal attempt failed\n';
    const named = train.attributeRerunFailures(group([file], MEMDA_DIR), train.failedFilesFromLog(output));
    assert.deepStrictEqual([...named], ['tests/beta-repin.test.js']);
  });

  test('a project group never claims a file it was not handed', () => {
    const file = `${CTM_DIR}/tests/a.test.js`;
    const output = '\n[test-suite] FAILED (2 file(s)):\n  - tests/a.test.js: x\n  - tests/b.test.js: y\n';
    const named = train.attributeRerunFailures(group([file], CTM_DIR), train.failedFilesFromLog(output));
    assert.deepStrictEqual([...named], ['tests/a.test.js'], 'b.test.js was not this launcher’s file');
  });
});

// ================================================================================================
// A root file the output does not name is not base-red
// ================================================================================================

describe('an unnamed root file is never base-red', () => {
  test('only the rows the launcher printed are named', () => {
    const named = train.attributeRerunFailures(group(RAN, null), train.failedFilesFromLog(BASE_OUTPUT));
    assert.ok(!named.has('tests-integration/alpha-sync.test.js'), 'alpha-sync passed on base');
    assert.ok(!named.has('tests/delta-guard.test.js'), 'delta-guard passed on base');
    assert.deepStrictEqual([...named].sort(), [...NAMED].sort());
  });

  test('an output that names nothing leaves the group empty', () => {
    // A runner that exited non-zero without a FAILED block is not evidence about a specific file: the
    // exit code alone never marks a file base-red.
    const named = train.attributeRerunFailures(group(RAN, null), train.failedFilesFromLog('TAP version 13\n1..0\n'));
    assert.strictEqual(named.size, 0);
  });
});

// ================================================================================================
// The wiring — `rerunOnBase` itself reads a non-zero root launcher through that attribution
// ================================================================================================

describe('rerunOnBase marks the root files the base launcher named', () => {
  // A toy root launcher: prints the same FAILED block the runner prints, for the named files, and exits
  // 1. Committed at `<repo>/${BIN_DIR}/with-test-slots.js`, which is exactly where the root launcher's
  // argv (`train.js` RERUN_LAUNCHERS) points and the cwd the base worktree gives it.
  function toyRootLauncher() {
    return [
      "'use strict';",
      `process.stdout.write(${JSON.stringify(BASE_OUTPUT)});`,
      'process.exit(1);',
      '',
    ].join('\n');
  }

  test('failedOnBase is the named files, not an empty list', async () => {
    const repo = mkTmp('landing-root-rerun-');
    initRepo(repo);
    const launcher = path.join(repo, BIN_DIR, 'with-test-slots.js');
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.writeFileSync(launcher, toyRootLauncher());
    for (const file of RAN) {
      const target = path.join(repo, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '// fixture: the file the base launcher will name\n');
    }
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'fixture: base launcher and the root files']);
    const base = runOk(repo, ['rev-parse', 'main']).trim();

    const root = mkTmp('landing-root-rerun-root-');
    const result = await train.rerunOnBase(repo, { base, files: RAN, root, jobId: 'root-rerun', timeoutMs: 30000 });

    assert.deepStrictEqual([...result.failedOnBase].sort(), [...NAMED].sort());
    assert.deepStrictEqual(result.ranFiles, RAN, 'every file existed on base and was handed to the launcher');
    assert.strictEqual(result.aborted, false);
  });
});
