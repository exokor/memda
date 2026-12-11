'use strict';
// @test-inputs: ../tools/test-gate.sh ../tools/lib-test-gate-classes.sh ../tools/landing-derived-paths.js

// The `release-contracts` phase (tools/stabilization-lint.js + the ownership registry
// release/ownership-registry.json) must run for every landing whose delta may touch it, because
// change-class routing could otherwise omit it for that delta's class --
//   packages/ctm/{docs,public/js,tests}/** -> public + ctm tests
//   packages/ctm/{docs,public,tests}/** -> public + ctm tests
// The phase is cheap (seconds), so it is now unconditional for --commit/landing.
//
// This drives the gate's own read-only selection seam, `--print-phases`, against a
// throwaway git fixture under os.tmpdir(): it prints the effective phase list (the
// exact predicate every phase build block calls) and exits 0 before a single phase
// runs. Nothing here executes a test lane, installs, or touches this checkout.
//
// Red-before: with the pre-fix gate the client-only delta's plan line read
// [test-gate] staged classes: public (1 file) → phases: ctm-lint, ctm-unit, ctm-changed
// and the docs-only delta's read
// [test-gate] staged classes: docs (1 file) → phases: doc-lint
// -- neither contains release-contracts; both do with the fix.
//
// Test hygiene: no module-top process.env mutation (the child gets an explicit
// sanitized env), every fixture is removed in t.after().

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const { binScript, binDirName } = require('../packages/shared/repo-root');
const BIN = binDirName(__dirname);
const { projectDirs } = require('../tools/lib-repo-layout');
const GATE = binScript('test-gate.sh', __dirname);
const CLASSES = binScript('lib-test-gate-classes.sh', __dirname);
const DERIVED_PATHS_HELPER = binScript('landing-derived-paths.js', __dirname);
// Fixture paths take their project directories from the layout table, never a literal: the OSS
// export renames them and a literal is the spelling it cannot map (layout-literal-lint).
const LAYOUT_DIRS = projectDirs();
const CTM_DIR = LAYOUT_DIRS.ctm;
const MEMDA_DIR = LAYOUT_DIRS['memda'];
const INSTALLER_DIR = LAYOUT_DIRS['create-memda'];
const { sh, gitEnvFor } = require('./helpers/deflake-fixture');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { derivedPaths } = require('../tools/landing-derived-paths.js');

// `--selection-out` names every RULE and FILE that made a gate broad, beside the
// unchanged `broadReasons`. Driven through the same `--commit --print-phases` seam as the other cases
// above — the record is written by the EXIT trap, so a sealed run costs one plan build and no phase.

const PRINT_PHASES_LINE = /^\[test-gate\] print-phases:(.*)$/m;

// --- class routing ---------
//
// The class routing is a shell library, so these cases source it and ask it directly, and the
// two gate-level cases drive the real `--print-phases` seam on a fixture. `classify_one_path`
// and `compute_change_classes` are called in a CHILD bash with an explicit env: `DERIVED_PATHS`
// must be a child-environment value (it is set by the caller, tools/test-gate.sh), never a
// module-level mutation of this test process.

function classifyPaths(paths, env = {}) {
  const script = [
    'set -uo pipefail',
    `source "${CLASSES}"`,
    'for p in "$@"; do printf "%s\\t%s\\n" "$p" "$(classify_one_path "$p")"; done',
  ].join('\n');
  return spawnSync('bash', ['-c', script, 'classify', ...paths], {
    cwd: REPO_ROOT, encoding: 'utf8', env: { ...sanitizedGitEnv(), ...env },
  });
}

function classifyMap(paths, env = {}) {
  const result = classifyPaths(paths, env);
  assert.equal(result.status, 0, `classifier failed:\n${result.stdout}\n${result.stderr}`);
  const map = {};
  for (const line of result.stdout.split('\n')) {
    if (line === '') continue;
    const [p, cls] = line.split('\t');
    map[p] = cls;
  }
  return map;
}

// The phase list `compute_change_classes` computes for a path set, deduped in output order.
function selectedPhases(paths, env = {}) {
  const script = [
    'set -uo pipefail',
    `source "${CLASSES}"`,
    'compute_change_classes "$@"',
    'printf "%s\\n" "${SELECTED_PHASES:-}"',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script, 'classes', ...paths], {
    cwd: REPO_ROOT, encoding: 'utf8', env: { ...sanitizedGitEnv(), ...env },
  });
  assert.equal(result.status, 0, `compute_change_classes failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim() === '' ? [] : result.stdout.trim().split(/\s+/);
}

// The full fallback list tools/lib-test-gate-classes.sh widens to: what "broad by class" means.
const BROAD_MARKERS = ['shared', 'memda-unit', 'ctm-render-edited'];

function writeFixtureFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// One committed baseline a `--commit` run can diff against, plus the one delta the
// caller stages on top of it (uncommitted: the gate's worktree mode diffs HEAD
// against the working tree). The client file is required by a committed test in the
// same tree so the impact graph resolves it -- an unowned fixture .js would take the
// planner's broad fallback, which selects every phase and would make this assertion
// vacuous.
function makeGateFixture(t, delta, baseline = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-phase-selection-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 // review: the gate writes its own durable run record under
 // ${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/gate-runs/<runId>/ (tools/gate-run-record.js
 // start). gitEnvFor() points HOME at the fixture, so with no XDG_STATE_HOME the record lands
 // INSIDE the fixture -- `.local/state/ctm-memda/gate-runs/.prune-stamp` plus
 // `.local/state/ctm-memda/gate-runs/<runId>/started.json`, two untracked files the planner then
 // reports as `other (2 files)` in the very delta this test asserts is exactly what it staged.
 // Pin the state root outside the fixture (the isolation the repo's own runners apply) so the
 // delta is the test's and the ambient environment cannot change the verdict.
  const stateRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-phase-selection-state-')));
  t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
  const gitEnv = { ...gitEnvFor(root), XDG_STATE_HOME: stateRoot };
  writeFixtureFile(root, '.gitignore', '/tests/.results/\n');
  writeFixtureFile(root, 'tests/test-contracts.json', '{"version":1,"contracts":[]}\n');
  writeFixtureFile(root, 'package.json', '{"name":"gate-phase-selection-fixture"}\n');
  writeFixtureFile(root, 'README.md', '# fixture baseline\n');
  writeFixtureFile(root, 'packages/ctm/public/js/history-scroller.js', 'const x = 1;\nmodule.exports = x;\n');
  writeFixtureFile(root, `${CTM_DIR}/tests/history-seam.test.js`,
    "require('node:test')('fixture seam', () => { require('../public/js/history-scroller.js'); });\n");
 // Cases need a `.ctm.json` (and its generated paths) COMMITTED in the baseline: the class
 // list is read from the tree being gated, and a delta that also carried the config would be
 // classified by the config it adds.
  for (const [rel, content] of Object.entries(baseline)) writeFixtureFile(root, rel, content);
  sh('git', ['init', '-q'], root, gitEnv);
  sh('git', ['config', 'user.email', 'fixture@example.com'], root, gitEnv);
  sh('git', ['config', 'user.name', 'Fixture'], root, gitEnv);
  sh('git', ['add', '-A'], root, gitEnv);
  sh('git', ['commit', '-q', '-m', 'baseline'], root, gitEnv);
  for (const [rel, content] of Object.entries(delta || {})) writeFixtureFile(root, rel, content);
  return { root, gitEnv };
}

function runPrintPhases(root, gitEnv, extraArgs = []) {
  return spawnSync('bash', [GATE, '--commit', '--print-phases', '--root', root, ...extraArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), ...gitEnv },
  });
}

// A `--selection-out` destination OUTSIDE the fixture repo, so the record the gate writes can
// never itself appear in a later run's change set.
function tempSelectionOut(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-selection-out-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'selection.json');
}

function readSelection(file) {
  assert.ok(fs.existsSync(file), `expected ${file} to exist`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// The derived-fresh check in its own throwaway git repo. The one
// `landing.refresh` entry copies `src.txt` over `generated.txt`; `committed` is what the
// baseline committed, so a baseline that differs from `src.txt` is exactly a stale generated
// file (the command is deterministic, which is what makes the check meaningful).
function makeDerivedFixture(t, committed) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-derived-fresh-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gitEnv = sanitizedGitEnv();
  writeFixtureFile(root, '.ctm.json',
    `${JSON.stringify({ landing: { refresh: [{ paths: ['generated.txt'], run: 'cp src.txt generated.txt' }] } })}\n`);
  writeFixtureFile(root, 'src.txt', 'fresh\n');
  writeFixtureFile(root, 'generated.txt', committed);
  sh('git', ['init', '-q'], root, gitEnv);
  sh('git', ['config', 'user.email', 'fixture@example.com'], root, gitEnv);
  sh('git', ['config', 'user.name', 'Fixture'], root, gitEnv);
  sh('git', ['add', '-A'], root, gitEnv);
  sh('git', ['commit', '-q', '-m', 'baseline'], root, gitEnv);
  return { root, gitEnv };
}

function runDerivedCheck(root) {
  return spawnSync(process.execPath, [DERIVED_PATHS_HELPER, '--check', '--root', root], {
    cwd: REPO_ROOT, encoding: 'utf8', env: sanitizedGitEnv(),
  });
}

function gitStatus(root) {
  return sh('git', ['status', '--porcelain'], root, sanitizedGitEnv()).trim();
}

function printedPhases(result) {
  const match = result.stdout.match(PRINT_PHASES_LINE);
  assert.ok(match, `the gate printed no [test-gate] print-phases line:\n${result.stdout}\n${result.stderr}`);
  const list = match[1].trim();
 // The seam spells "nothing selected" as `none`, the same word the
 // `staged classes: ... → phases:` line already uses.
  return list === '' || list === 'none' ? [] : list.split(/\s+/);
}

test('a client-only delta (a public/js session field) selects release-contracts', (t) => {
  const { root, gitEnv } = makeGateFixture(t, {
    [`${CTM_DIR}/public/js/history-scroller.js`]:
      'const x = 1;\nsessionEntry._someNewField = 1;\nmodule.exports = x;\n',
  });

  const result = runPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
 // The delta really is the incident's class: one public/** client file, nothing else.
 // Both artifacts must carry the phase: the human `→ phases:` line (the one every
 // pre-existing contract reads) and the seam's own list.
  assert.match(result.stdout, /staged classes: public \(1 file\) → phases: [^\n]*release-contracts/, result.stdout);
  assert.ok(printedPhases(result).includes('release-contracts'),
    `public/**-only delta must select release-contracts:\n${result.stdout}`);
});

test('a docs-only delta selects release-contracts', (t) => {
  const { root, gitEnv } = makeGateFixture(t, { 'README.md': '# fixture baseline\n\nnotes\n' });

  const result = runPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /staged classes: docs \(1 file\) → phases: [^\n]*release-contracts/, result.stdout);
  assert.ok(printedPhases(result).includes('release-contracts'),
    `docs-only delta must select release-contracts:\n${result.stdout}`);
});

test('a tests-only delta still selects release-contracts exactly once', (t) => {
  const { root, gitEnv } = makeGateFixture(t, {
    'tests/root-leaf.test.js': "require('node:test')('fixture root leaf', () => {});\n",
  });

  const result = runPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  const phases = printedPhases(result);
  assert.equal(phases.filter((phase) => phase === 'release-contracts').length, 1, result.stdout);
});

test('the unconditional obligation is not vacuous: an empty delta still selects no phase', (t) => {
  const { root, gitEnv } = makeGateFixture(t);
  sh('git', ['commit', '-q', '--allow-empty', '-m', 'noop'], root, gitEnv);

  const result = runPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /staged classes: none → phases: none/, result.stdout);
  assert.deepEqual(printedPhases(result), [], result.stdout);
});

test('a gate made broad by the planner names the rule and the file', (t) => {
 // `tools/test-plan.js` is on tools/test-plan.js's own GATE_INFRASTRUCTURE_PATHS list, so the planner
 // refuses to narrow on it: uncertainty entry {file, reason: 'gate-infrastructure', fallback: 'broad'}.
  const { root, gitEnv } = makeGateFixture(t, { 'tools/test-plan.js': '#!/usr/bin/env node\n// fixture planner stand-in\n' });
  const selectionOut = tempSelectionOut(t);

  const result = runPrintPhases(root, gitEnv, ['--selection-out', selectionOut]);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /staged classes: infra \(1 file\) → phases: [^\n]*release-contracts/, result.stdout);
  assert.match(result.stdout, /\[test-gate\] planner fallback: broad \(tools\/test-plan\.js\)/, result.stdout);

  const selection = readSelection(selectionOut);
  assert.equal(selection.mode, 'broad');
 // The field keeps its exact meaning: one `planner: <files>` line, then `shell`.
  assert.deepEqual(selection.broadReasons, ['planner: tools/test-plan.js', 'shell']);
 // …and the new per-file half names BOTH rules that made this gate broad.
  assert.deepEqual(selection.broadRules, [
    { rule: 'planner:gate-infrastructure', file: 'tools/test-plan.js' },
    { rule: 'class:infra', file: 'tools/test-plan.js' },
  ]);
});

const GATE_FIXTURE_FILES = Object.freeze({
  'fixture-notes/one.txt': 'one\n',
  'fixture-notes/two.txt': 'two\n',
  [`${CTM_DIR}/server.js`]: 'module.exports = {};\n',
});

test('one class row per triggering file — `other` twice, `ctm-src` never (planner authority 0)', (t) => {
 // Two files whose class is the catch-all `other`, plus one project source file. With
 // CTM_GATE_PLANNER_AUTHORITY=0: infra / shared-src / other all set
 // SHELL_CLASS_BROAD, so exactly two class rows.
  const { root, gitEnv } = makeGateFixture(t, { ...GATE_FIXTURE_FILES });
  const selectionOut = tempSelectionOut(t);

  const result = runPrintPhases(root, { ...gitEnv, CTM_GATE_PLANNER_AUTHORITY: '0' }, ['--selection-out', selectionOut]);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /staged classes: ctm-src \(1 file\), other \(2 files\)/, result.stdout);
 // One log line per class row, naming the class and the file.
  assert.match(result.stdout, /\[test-gate\] broad by class: other fixture-notes\/one\.txt/, result.stdout);
  assert.match(result.stdout, /\[test-gate\] broad by class: other fixture-notes\/two\.txt/, result.stdout);
  assert.doesNotMatch(result.stdout, /broad by class: ctm-src/, result.stdout);

  const selection = readSelection(selectionOut);
  assert.equal(selection.mode, 'broad');
  assert.equal(selection.broadReasons.includes('shell'), true, `expected the shell reason: ${JSON.stringify(selection.broadReasons)}`);
  const classRows = selection.broadRules.filter((row) => row.rule.startsWith('class:'));
  assert.deepEqual(classRows, [
    { rule: 'class:other', file: 'fixture-notes/one.txt' },
    { rule: 'class:other', file: 'fixture-notes/two.txt' },
  ]);
 // ctm-src is not a broadening class: it may not appear as a class row at all.
  assert.equal(selection.broadRules.some((row) => row.rule === 'class:ctm-src'), false, JSON.stringify(selection.broadRules));
});

test('under planner authority (default) `other` files are no class rows', (t) => {
 // Only `infra` sets SHELL_CLASS_BROAD by default, so the record must not name a
 // class rule that did not widen the run -- whatever the planner itself decides.
  const { root, gitEnv } = makeGateFixture(t, { ...GATE_FIXTURE_FILES });
  const selectionOut = tempSelectionOut(t);

  const result = runPrintPhases(root, gitEnv, ['--selection-out', selectionOut]);

 // The verdict is not this test's subject: the bare fixture holds no tests, so a narrow plan may
 // fail closed ("planner selected zero contracts"). The EXIT trap writes the record either way.
  assert.doesNotMatch(result.stdout, /broad by class:/, result.stdout);
  assert.doesNotMatch(result.stdout, /shell fallback: broad/, result.stdout);
  const selection = readSelection(selectionOut);
  assert.deepEqual(selection.broadRules.filter((row) => row.rule.startsWith('class:')), [], JSON.stringify(selection.broadRules));
});

test('a narrow run records `broadRules: []`, and every other field is untouched', (t) => {
  const { root, gitEnv } = makeGateFixture(t, {
    [`${CTM_DIR}/public/js/history-scroller.js`]:
      'const x = 1;\nsessionEntry._someNewField = 1;\nmodule.exports = x;\n',
  });
  const selectionOut = tempSelectionOut(t);
 // A causal barrier, not a load-sensitive budget: the record cannot predate the run that wrote it.
 // Comparing the two ISO strings keeps this off the timing rules (no clock-read tolerance).
  const startedAt = new Date().toISOString();

  const result = runPrintPhases(root, gitEnv, ['--selection-out', selectionOut]);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  const selection = readSelection(selectionOut);
  assert.equal(selection.mode, 'narrow');
  assert.deepEqual(selection.broadReasons, []);
  assert.deepEqual(selection.broadRules, []);
  assert.equal(selection.contract, 1);
  assert.equal(selection.verdict, 'PASS');
 // The record carries its own write time, so a reader can place this gate in a window without
 // reaching for the file's mtime.
  assert.match(selection.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, `record.at is not ISO 8601: ${JSON.stringify(selection.at)}`);
  assert.ok(selection.at >= startedAt, `record.at ${selection.at} predates the run that wrote it (${startedAt})`);
});

// ---------------------------------------------------------------------------------------------
// `--only-phase <name>` runs exactly ONE phase. Its consumer is the culprit bisect
// (packages/ctm/lib/landing/phase-bisect.js#probeCommand): one phase per candidate commit,
// in a scratch worktree checked out at that commit. Before this flag every bisect ended
// `unrunnable` before this flag. Driven through the same read-only `--print-phases` seam as the
// cases above.
// ---------------------------------------------------------------------------------------------

test('--only-phase <name> narrows the run to exactly that phase', (t) => {
 // A docs-only delta is the sharp case: the obligation makes it select
 // release-contracts unconditionally, so a run that still names another phase cannot pass here.
  const { root, gitEnv } = makeGateFixture(t, { 'README.md': '# fixture baseline\n\nnotes\n' });

  const baseline = runPrintPhases(root, gitEnv);
  assert.equal(baseline.status, 0, `expected PASS; output:\n${baseline.stdout}\n${baseline.stderr}`);
  assert.ok(printedPhases(baseline).includes('release-contracts'), baseline.stdout);

  const result = runPrintPhases(root, gitEnv, ['--only-phase', 'doc-lint']);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
 // Exactly the named phase: every other phase (release-contracts included) is neither run nor
 // reported as failed.
  assert.deepEqual(printedPhases(result), ['doc-lint'], result.stdout);
  assert.match(result.stdout, /staged classes: docs \(1 file\) → phases: doc-lint/, result.stdout);
});

test('--only-phase with an unknown name exits 2 and names the bad value', (t) => {
  const { root, gitEnv } = makeGateFixture(t);

  const result = runPrintPhases(root, gitEnv, ['--only-phase', 'not-a-phase']);

  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /--only-phase: unknown phase 'not-a-phase'/, result.stderr);
  assert.match(result.stderr, /usage: tools\/test-gate\.sh --only-phase <name>/, result.stderr);
});

test('--only-phase without a value exits 2', (t) => {
  const { root, gitEnv } = makeGateFixture(t);

  const result = runPrintPhases(root, gitEnv, ['--only-phase', '']);

  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /--only-phase requires a <name> argument/, result.stderr);
});

test('--print-phases is a --commit-only seam: any other mode is a usage error', () => {
  const result = spawnSync('bash', [GATE, '--fast', '--print-phases'], {
    cwd: REPO_ROOT, encoding: 'utf8', env: sanitizedGitEnv(),
  });

  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /--print-phases requires --commit/, result.stderr);
});

// ---------------------------------------------------------------------------------------------
// The AC labels are the documented ones.
// ---------------------------------------------------------------------------------------------

// The generated paths READ FROM THIS LAYOUT'S OWN `.ctm.json`, independently of the planner: the
// union of every `landing.refresh[].paths` and `landing.regenerate[].paths`, sorted and deduped the
// way `derivedPaths()` promises. Parsed here (never via `derivedPaths()`) so the planner is judged
// against a SECOND implementation: a dropped path, or a substitution that keeps the count, still
// fails the `deepEqual` below. The set is layout-specific on purpose -- the tools checkout declares
// seven hand-written paths, and the OSS export rewrites them through its path map (`tools/` ->
// `tools/`, `packages/ctm/` -> `packages/ctm/`) and DROPS every entry routing.json sends to
// another destination, leaving two -- so the expectation comes from the file, never a literal count.
function declaredDerivedPaths(root) {
  const config = JSON.parse(fs.readFileSync(path.join(root, '.ctm.json'), 'utf8'));
  const landing = config.landing || {};
  const union = new Set();
  for (const key of ['refresh', 'regenerate']) {
    for (const entry of Array.isArray(landing[key]) ? landing[key] : []) {
      for (const p of entry && Array.isArray(entry.paths) ? entry.paths : []) union.add(p);
    }
  }
  return [...union].sort();
}

// This checkout is the tools tree (not the OSS export) exactly when its bin directory is spelled
// `bin` -- a fact this test already computes (`BIN = binDirName(__dirname)`, above); the export
// renames that directory to `tools` (packages/shared/repo-root.js). The tools layout is the ONE with a
// frozen, hand-checked contract, so it keeps the old pin (exactly these seven paths, exactly these
// base classes); the export has no such list and derives its own expectation from its own file.
const TOOLS_LAYOUT = BIN === 'bin';
// Paths and base classes are built from the layout table, never a tools literal, so the two lists
// are the layout's own spelling were they ever read in the export (they are not: TOOLS_LAYOUT is
// false there).
const TOOLS_DERIVED_PATHS = Object.freeze([
  `${BIN}/test-broker-protocol.manifest.json`,
  `${CTM_DIR}/docs/INDEX.html`,
  `${CTM_DIR}/lint/route-golden.json`,
  `${INSTALLER_DIR}/lib/runtime-closure-policy.json`,
  'release/capabilities.json',
  'tests/fixtures/capability-entrypoints.json',
  `${MEMDA_DIR}/docs/INDEX.html`,
]);
// The classifier's non-`derived` classes (tools/lib-test-gate-classes.sh), the universe a generated
// path must fall into once DERIVED_PATHS is unset. Named here so the second case below is a real
// assertion -- an unknown class, or a path that classifies `derived` with the list unset, fails.
const NON_DERIVED_CLASSES = Object.freeze([
  'docs', 'tests', 'lint-config', 'infra', 'lockfile', 'public', 'ctm-src', 'memda-src', 'shared-src', 'other',
]);
const TOOLS_BASE_CLASSES = Object.freeze(['infra', 'docs', 'lint-config', 'other', 'other', 'tests', 'docs']);

test('every .ctm.json refresh/regenerate path classifies derived', () => {
 // The declaration, read from this layout's own `.ctm.json`; the planner must agree with it
 // EXACTLY (sorted, deduped) -- a missing path or an extra path fails, including a substitution
 // that leaves the count unchanged.
  const declared = declaredDerivedPaths(REPO_ROOT);
  const paths = derivedPaths(REPO_ROOT);
  assert.deepEqual(paths, declared, `derivedPaths() must equal this layout's .ctm.json declaration: ${JSON.stringify(paths)}`);
  assert.deepEqual(paths, [...paths].sort(), 'derivedPaths() is sorted');
  assert.equal(new Set(paths).size, paths.length, 'derivedPaths() is deduped');
 // The tools pin: only the tools checkout keeps the frozen seven-path contract.
  if (TOOLS_LAYOUT) {
    assert.deepEqual(paths, TOOLS_DERIVED_PATHS, `expected the seven tools derived paths, got ${JSON.stringify(paths)}`);
  }

  const classes = classifyMap(paths, { DERIVED_PATHS: paths.join('\n') });
  for (const p of paths) {
    assert.equal(classes[p], 'derived', `${p} must classify derived with DERIVED_PATHS set: ${JSON.stringify(classes)}`);
  }
});

test('with DERIVED_PATHS unset the same paths fall into their old classes', () => {
 // The same declared paths, classified with no DERIVED_PATHS: this is base behaviour, and it is
 // what makes `derived` load-bearing rather than cosmetic. The property is asserted for EVERY
 // layout -- unset, each generated path lands in one of the classifier's old, non-derived classes
 // -- so it can never pass by accident on a path that is `derived` on its own.
  const paths = derivedPaths(REPO_ROOT);
  const classes = classifyMap(paths);
  for (const p of paths) {
    assert.ok(NON_DERIVED_CLASSES.includes(classes[p]), `${p} must fall into a non-derived base class: ${JSON.stringify(classes)}`);
  }
 // The tools layout additionally pins the exact base-class list, in declared-path order.
  if (TOOLS_LAYOUT) {
    assert.deepEqual(paths.map((p) => classes[p]), TOOLS_BASE_CLASSES, JSON.stringify(classes));
  }
});

test('with DERIVED_PATHS empty, classification is byte-identical to base', () => {
 // A fixed sample covering every class arm of classify_one_path, including two of the real
 // derived paths (INDEX.html, runtime-closure-policy.json) which must still read docs/other.
  const sample = [
    'README.md', 'docs/guide.html', 'MEMORY.md',
    `${BIN}/test-gate.sh`, `${BIN}/pre-commit-hook.sh`, `${BIN}/helper.js`, `${BIN}/export/routing.json`,
    `${CTM_DIR}/server.js`, `${CTM_DIR}/public/js/x.js`,
    `${CTM_DIR}/tests/a.test.js`, `${CTM_DIR}/lint/rules.json`,
    `${CTM_DIR}/docs/INDEX.html`, `${INSTALLER_DIR}/lib/runtime-closure-policy.json`,
    'release/capabilities.json', 'packages/shared/repo-root.js', `${MEMDA_DIR}/memory/x.js`,
    'tests/root.test.js', 'lint/source-pins.json',
  ];
  const expected = [
    'docs', 'docs', 'docs',
    'infra', 'infra', 'shared-src', 'shared-src',
    'ctm-src', 'public',
    'tests', 'lint-config',
    'docs', 'other',
    'other', 'shared-src', 'memda-src',
    'tests', 'lint-config',
  ];

  const unset = classifyPaths(sample); // DERIVED_PATHS absent from the child env
  const empty = classifyPaths(sample, { DERIVED_PATHS: '' });
  assert.equal(unset.status, 0, unset.stderr);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(unset.stdout, empty.stdout, 'unset and empty DERIVED_PATHS must classify identically');

  const rows = unset.stdout.trim().split('\n');
  assert.deepEqual(rows.map((row) => row.split('\t')[1]), expected, unset.stdout);
});

test('derived paths plus project paths do not set SHELL_CLASS_BROAD', (t) => {
  const generated = JSON.stringify({ landing: { refresh: [{ paths: ['generated/derived.json'], run: 'node bin/gen.js' }] } });
  const { root, gitEnv } = makeGateFixture(t, {
    'generated/derived.json': '{"version":2}\n',
    [`${CTM_DIR}/public/js/history-scroller.js`]: 'const x = 2;\nmodule.exports = x;\n',
  }, {
    '.ctm.json': `${generated}\n`,
    'generated/derived.json': '{"version":1}\n',
  });

  const result = runPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
 // The generated file is its own class -- not `other`, which is what it would be without.
  assert.match(result.stdout, /staged classes: derived \(1 file\), public \(1 file\) → phases: /, result.stdout);
  assert.doesNotMatch(result.stdout, /shell fallback: broad/, result.stdout);
  for (const marker of BROAD_MARKERS) {
    assert.ok(!printedPhases(result).includes(marker), `${marker} must not be selected:\n${result.stdout}`);
  }
});

test('a stale generated file fails derived-fresh naming the command', (t) => {
  const { root } = makeDerivedFixture(t, 'stale\n');

  const result = runDerivedCheck(root);

  assert.equal(result.status, 1, `expected FAIL; output:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /derived-fresh: generated\.txt is stale — run: cp src\.txt generated\.txt/, result.stderr);
 // The run replays the entry in a private copy, so the tree it checked is untouched -- later phases
 // (G0 runs it beside doc-lint/ctm-lint) see the committed tree, dirty or clean, exactly as it was.
  assert.equal(gitStatus(root), '', 'the snapshot must be clean after a failed derived-fresh');
});

test('a fresh tree passes derived-fresh and leaves the snapshot clean', (t) => {
  const { root } = makeDerivedFixture(t, 'fresh\n');

  const result = runDerivedCheck(root);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout, '', result.stdout);
  assert.equal(result.stderr, '', result.stderr);
  assert.equal(gitStatus(root), '', 'a fresh tree must be left clean (and untouched)');
});

test('a shared-src path alone is no longer broad by class', (t) => {
  const { root, gitEnv } = makeGateFixture(t, {
    'tools/export/routing.json': '{"routes":[{"id":"changed"}]}\n',
  }, {
    'tools/export/routing.json': '{"routes":[{"id":"base"}]}\n',
  });

  const result = runPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /staged classes: shared-src \(1 file\)/, result.stdout);
  assert.doesNotMatch(result.stdout, /shell fallback: broad/, result.stdout);
  for (const marker of BROAD_MARKERS) {
    assert.ok(!printedPhases(result).includes(marker), `${marker} must not be selected:\n${result.stdout}`);
  }
 // The unconditional obligations still run -- the rule narrows the class override, it does not
 // remove the always-on phases.
  assert.ok(printedPhases(result).includes('release-contracts'), result.stdout);
 // derived-fresh replays every refresh entry (in a private copy of the tree it checks, but still a
 // full replay), so it is selected only in a --staged-snapshot (throwaway) worktree -- never in a
 // plain --commit on the author's tree.
  assert.ok(!printedPhases(result).includes('derived-fresh'), result.stdout);
});

test('a change to tools/test-gate.sh is still broad by class (infra)', (t) => {
  const { root, gitEnv } = makeGateFixture(t, {
    'tools/test-gate.sh': '#!/usr/bin/env bash\necho changed\n',
  }, {
    'tools/test-gate.sh': '#!/usr/bin/env bash\necho base\n',
  });

  const result = runPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /staged classes: infra \(1 file\)/, result.stdout);
  assert.match(result.stdout, /shell fallback: broad/, result.stdout);
  const phases = printedPhases(result);
  for (const marker of BROAD_MARKERS) {
    assert.ok(phases.includes(marker), `${marker} must be selected for an infra change:\n${result.stdout}`);
  }
});

test('CTM_GATE_PLANNER_AUTHORITY=0 restores the three-class widening', () => {
  const paths = ['tools/export/routing.json', 'release/capabilities.json'];

 // Flag ON (unset): neither path widens, so class routing selects nothing at all.
  assert.deepEqual(selectedPhases(paths), [], 'shared-src/other must not widen with the flag ON');

 // Flag 0: today's three-class test, byte for byte.
  const off = selectedPhases(paths, { CTM_GATE_PLANNER_AUTHORITY: '0' });
  assert.deepEqual(off, [
    'release-contracts', 'test-substrate', 'create-memda-unit', 'ctm-unit', 'memda-unit', 'shared',
    'ctm-changed', 'memda-changed', 'ctm-lint', 'memda-lint', 'ctm-render-edited',
  ], `flag 0 must reproduce base widening:\n${off.join(' ')}`);

 // `infra` widens under BOTH settings: real gate infrastructure is still the planner's authority.
  for (const env of [{}, { CTM_GATE_PLANNER_AUTHORITY: '0' }]) {
    const phases = selectedPhases(['tools/test-gate.sh'], env);
    assert.ok(phases.includes('shared') && phases.includes('memda-unit'), `infra must widen (${JSON.stringify(env)}): ${phases.join(' ')}`);
    assert.ok(!phases.includes('derived-fresh'), `derived-fresh is not part of the class fallback (${JSON.stringify(env)})`);
  }
});

// ---------------------------------------------------------------------------
// The relay plugin's own suite in the FULL gate (tools/nightly-gate.sh runs
// `bash tools/test-gate.sh --full`), selected by declared edition.
//
// `--full` builds no plan, so its membership is not a routing verdict: it is the FIXED list
// full_mode_phase_names() reports through the same read-only `--print-phases` seam the cases
// above use. The relay plugin's suite joins that list only where the GATED tree's layout
// declares the project (tools/lib-repo-layout.js projectDirs()), which is exactly "the declared
// edition selects the phase" -- the OSS export routes the plugin's directory to the owner-only
// bucket and carries no such directory, so the export schedules nothing for it, and the phase
// name the export keeps is inert there.
//
// Red-before: with the pre-fix gate, `--full --print-phases` was refused outright
// ("--print-phases requires --commit"), so none of these cases could be stated at all.
// ---------------------------------------------------------------------------

const RELAY_DIR = LAYOUT_DIRS['relay-plugin'] || null;
const RELAY_ABSENT = RELAY_DIR === null ? 'this tree does not carry the relay plugin project' : false;

function runFullPrintPhases(root, gitEnv) {
  return spawnSync('bash', [GATE, '--full', '--print-phases', '--root', root], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), ...gitEnv },
  });
}

test('--full schedules the relay plugin suite when the layout declares the project', { skip: RELAY_ABSENT }, (t) => {
  const { root, gitEnv } = makeGateFixture(t, {}, {
    [`${RELAY_DIR}/tests/relay-fixture.test.js`]: "require('node:test')('relay fixture', () => {});\n",
  });

  const result = runFullPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.deepEqual(printedPhases(result), ['root-full', 'ctm-full', 'memda-full', 'relay-plugin-full'], result.stdout);
});

test('--full does not schedule the relay plugin suite without the declared project', (t) => {
 // The fixture is a plain tree: no `${RELAY_DIR}` directory at all, whatever this checkout's
 // layout spells. In the OSS export this is every tree, so the phase is never scheduled there.
  const { root, gitEnv } = makeGateFixture(t, {});

  const result = runFullPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  const phases = printedPhases(result);
  assert.deepEqual(phases, ['root-full', 'ctm-full', 'memda-full'], result.stdout);
  assert.ok(!phases.includes('relay-plugin-full'), `an undeclared project names no phase:\n${result.stdout}`);
});

test('a declared project with no discoverable file is scheduled (FAIL), never omitted', { skip: RELAY_ABSENT }, (t) => {
 // The project is declared (the directory exists) but carries no test file at all. The phase
 // must still be scheduled -- a missing or empty suite is a FAIL the run reports, never a
 // silent omission -- and the command the gate builds for that case cannot exit 0.
  const { root, gitEnv } = makeGateFixture(t, {}, {
    [`${RELAY_DIR}/package.json`]: '{"name":"@memda/relay-plugin"}\n',
  });

  const result = runFullPrintPhases(root, gitEnv);

  assert.equal(result.status, 0, `expected PASS; output:\n${result.stdout}\n${result.stderr}`);
  assert.ok(printedPhases(result).includes('relay-plugin-full'),
    `a declared but empty suite is scheduled, not omitted:\n${result.stdout}`);

  const gateSource = fs.readFileSync(GATE, 'utf8');
  const failArm = gateSource.split('\n')
    .find((line) => line.includes('EXTRA_FULL_COMMAND=') && line.includes('EXTRA_FULL_FAIL'));
  assert.ok(failArm, 'the gate must carry a FAIL arm for a declared project whose suite discovers no file');
  assert.match(failArm, /&& false"$/, `the zero-file arm must exit non-zero: ${failArm}`);
});
