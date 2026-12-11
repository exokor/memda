'use strict';

// The fast pre-commit hook under land-first.
//
// Two halves, deliberately separate:
// 1. the SHELL WIRING -- the mode switch in tools/pre-commit-hook.sh, proved by running the REAL
// hook over a throwaway git fixture whose tools/fast-precommit.js is a stub (the same fixture
// shape tests/program-precheck-mode.test.js and tests-integration/pre-commit-index-state.test.js
// use), so no assertion here can pass because a real lint happened to pass;
// 2. the RUNNER'S OWN LOGIC -- selection and budgeting -- unit-tested IN PROCESS against
// tools/fast-precommit.js's exported functions, with an injected spawn, so the pinned rules (no
// broad fallback, the file budget, the wall budget, "deferred does not block") are pinned
// without waiting for a real test run.
//
// With defaults a commit runs no tools/test-gate.sh.
// CTM_PRECOMMIT_FULL=1 and LAND_FIRST=0 each run the old gate.
// A failing fast check blocks the commit.
// A broad plan runs the changed tests only and prints the one verifier line.
// Every git spawn goes through tools/git-test-env.js; the hook
// fixture strips GIT_* before it stages anything, so this suite never touches the real repository.
//
// No project directory is ever spelled here (lint/layout-literal-lint.js): the layout table and the
// package-name map are the only sources of those names, so the export's renames cannot make this
// file stale.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { projectDirs } = require('../tools/lib-repo-layout');
const fast = require('../tools/fast-precommit');
// Pre-existing-red attribution (tools/lib-precommit-base-rerun.js): the rules are exercised directly
// with injected fakes -- no real git worktree, no real test run -- and through fast.executeTests.
const baseRerun = require('../tools/lib-precommit-base-rerun');
// The ONE differential (tools/lint-parallel.js#applyDifferential) is what clears a lint that is
// already red on the base. The G0 phase host is exercised END TO END here -- the real `main`, the real
// base worktree, the real comparison -- over throwaway fixture repos, with a PRIVATE broker, so
// nothing in this file touches a real slot, store or worktree.
const phases = require('../tools/lib-precommit-phases');
const { main: lintParallelMain, runScript } = require('../tools/lint-parallel');
const { HostSlotBroker } = require('../tools/test-slot-broker');
const { DESCRIPTOR_ENV } = require('../tools/test-slot-delegation');

const REPO_ROOT = path.resolve(__dirname, '..');
const { binScript } = require('../packages/shared/repo-root');
// The shared hook fixture (the throwaway git fixture, its runner/gate stubs and `sh`) lives
// in a plain helper module, extracted from this file so it keeps real headroom under the 1500-line
// ratchet. A *.test.js cannot be `require`d for its helpers without re-registering its tests, which
// is exactly why this is a helper and not a second test file.
const {
  BIN_DIR_NAME, CTM_DIR, AGENT_ID, AGENT_DIR, INSTALLER_ID, INSTALLER_DIR, MODE_LINE,
  sh, makeHookFixture, runHook, stage,
} = require('./helpers/fast-precommit-hook-fixture');

// ── the fixture (see tests/helpers/fast-precommit-hook-fixture.js) ────────────────────────────────

// ── The default is fast mode, and it runs no test-gate.sh ─────────────────────────────────

test('with defaults a commit runs the fast checks and no test-gate.sh', (t) => {
  const { root, env } = makeHookFixture(t);
  stage(root, env, { 'marker.txt': 'change\n' });

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.ok(result.out.includes(MODE_LINE), `expected the mode line: ${result.out}`);
  assert.match(result.out, /\[fast-precommit-stub\] args=--root \S+/);
  assert.doesNotMatch(result.out, /test-gate-stub\] args=/);
  assert.match(result.out, /\[pre-commit\] ok \(fast mode\)/);
  assert.doesNotMatch(result.out, /proof (recorded|not recorded)|record-proof SKIPPED/, 'a fast PASS is never a gate proof');
});

test('the fast runner is handed the plan base the privacy admission measured from', (t) => {
  const { root, env } = makeHookFixture(t);
  stage(root, env, { 'marker.txt': 'change\n' });
  const base = sh(root, ['git', 'rev-parse', 'HEAD'], env).trim();

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, new RegExp(`\\[fast-precommit-stub\\] args=--root \\S+ --base ${base}`));
});

// ── The two kill switches restore today's gate ───────────────────────────────────────────

for (const [name, overrides] of [
  ['CTM_PRECOMMIT_FULL=1', { CTM_PRECOMMIT_FULL: '1' }],
  ['LAND_FIRST=0', { LAND_FIRST: '0' }],
]) {
  test(`${name} runs the old commit gate and prints no fast-mode line`, (t) => {
    const { root, env } = makeHookFixture(t);
    stage(root, env, { 'marker.txt': 'change\n' });

    const result = runHook(root, env, overrides);

    assert.equal(result.status, 0, result.out);
    assert.doesNotMatch(result.out, /fast mode \(land-first\)/);
    assert.doesNotMatch(result.out, /fast-precommit-stub/);
    assert.match(result.out, /test-gate-stub\] args=--commit/);
  });
}

// ── A failing fast check blocks ─────────────────────────────────────────────────────────

test('a failing fast check blocks the commit and says so', (t) => {
  const { root, env } = makeHookFixture(t);
  stage(root, env, { 'marker.txt': 'red\n', 'fast-mode': 'RED\n' });

  const result = runHook(root, env);

  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /blocked: a fast pre-commit check failed above/);
});

// ── A program lane commit runs the fast checks and its receipt names that command ──────────

test('a program lane pre-check runs fast checks and records the fast command in its receipt', (t) => {
  const { root, env } = makeHookFixture(t);
  const gitDir = path.join(root, '.git');
  sh(root, ['git', 'checkout', '-q', '-b', 'prog-one-lane-alpha'], env);
  fs.writeFileSync(path.join(gitDir, require('../tools/program-precheck-mode').MARKER_FILENAME), `${JSON.stringify({
    version: 1, programId: 'prog_0123456789abcdef', ticketId: 'lane_0123456789abcdef',
    branch: 'prog-one-lane-alpha', atMs: 1762387200000,
  })}\n`);
  stage(root, env, { 'marker.txt': 'lane\n' });
  const tree = sh(root, ['git', 'write-tree'], env).trim();

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /program pre-check: .* — running fast checks/);
  assert.match(result.out, /\[fast-precommit-stub\] args=--root/);
  assert.doesNotMatch(result.out, /test-gate-stub\] args=/);
  const receipt = JSON.parse(fs.readFileSync(path.join(gitDir, 'ctm-program-precheck', `${tree}.json`), 'utf8'));
  assert.equal(receipt.verdict, 'PASS');
  assert.match(receipt.command, /fast-precommit\.js/);
  assert.doesNotMatch(receipt.command, /test-gate\.sh/);
});

// ── the transition path: a tree that carries no runner is gated, never skipped ───────────────────

test('a tree without the runner falls back to the full commit gate instead of committing unchecked', (t) => {
  const { root, env } = makeHookFixture(t);
 // Stage the REMOVAL too: the hook probes the staged snapshot's tree, which is the index, not the
 // working directory.
  fs.rmSync(path.join(root, BIN_DIR_NAME, 'fast-precommit.js'));
  sh(root, ['git', 'add', '-A'], env);
  stage(root, env, { 'marker.txt': 'no runner\n' });

  const result = runHook(root, env);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /fast runner absent from this tree .*; running the full commit gate instead/);
  assert.match(result.out, /test-gate-stub\] args=--commit/);
  assert.doesNotMatch(result.out, /fast mode \(land-first\)/);
});

// ── The check list ────────────────────────────────────────────────────────────────────────

test('the CTM chain that already carries stabilization-lint suppresses the second run', () => {
  const chain = { scripts: [['node', 'bin/main-thread-lint.js'], ['node', '../tools/stabilization-lint.js']] };
  assert.equal(fast.chainListsScript(chain, 'stabilization-lint.js'), true);
  assert.equal(fast.chainListsScript({ scripts: [['node', 'bin/main-thread-lint.js']] }, 'stabilization-lint.js'), false);
  assert.equal(fast.chainListsScript(null, 'stabilization-lint.js'), false);
});

test('the fast check list names the real invocations, and guesses nothing', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fast-checks-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = [path.join(CTM_DIR, 'lint'), path.join(AGENT_DIR, 'lint'), 'lint', BIN_DIR_NAME, path.join(INSTALLER_DIR, 'scripts'), path.join(INSTALLER_DIR, 'lib')];
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const files = [
    path.join(CTM_DIR, 'lint', 'lint-chain.json'),
    path.join(AGENT_DIR, 'lint', 'lint-chain.json'),
    path.join(BIN_DIR_NAME, 'stabilization-lint.js'),
    path.join(BIN_DIR_NAME, 'file-size-lint.js'),
    path.join('lint', 'file-size.config.json'),
    path.join(BIN_DIR_NAME, 'closure-policy-rebind.js'),
    path.join(INSTALLER_DIR, 'lib', 'runtime-closure-policy.json'),
    path.join(INSTALLER_DIR, 'scripts', 'build-template.js'),
  ];
  for (const file of files) fs.writeFileSync(path.join(root, file), '{}\n');

  const checks = fast.buildChecks({ root, ctmDir: CTM_DIR, memdaDir: AGENT_DIR, templateDir: '/tmp/tpl', chainExists: true });
  assert.deepEqual(checks.map((check) => check.name),
    ['ctm-lint', 'memda-lint', 'stabilization-lint', 'file-size-lint', 'platform-seam-lint', 'closure-policy-rebind', 'create-memda-template']);
  assert.deepEqual(checks.find((check) => check.name === 'platform-seam-lint').argv.slice(1),
    ['tools/platform-seam-lint.js', '--config', 'lint/platform-seam.config.json']);
  assert.equal(checks.find((check) => check.name === 'platform-seam-lint').cwd, root);
 // The runner entry is DERIVED from the layout, never the literal `../tools/`: the export transform
 // reads a bare literal as file-relative and mis-spells it (`../tools/lint-parallel.js` written here,
 // in the bin dir, exported to `./lint-parallel.js`), so the expectation is the path from each
 // chain's cwd to THIS tree's script directory. Both spellings must also actually RESOLVE there.
  const lintRel = (dir) => path.relative(path.join(root, dir), path.join(root, BIN_DIR_NAME, 'lint-parallel.js'));
  assert.deepEqual(checks[0].argv.slice(1), [lintRel(CTM_DIR), '--config', 'lint/lint-chain.json']);
  assert.equal(path.resolve(checks[0].cwd, checks[0].argv[1]), path.join(root, BIN_DIR_NAME, 'lint-parallel.js'));
  assert.equal(checks[0].cwd, path.join(root, CTM_DIR));
  assert.equal(checks[1].cwd, path.join(root, AGENT_DIR));
  assert.deepEqual(checks[1].argv.slice(1), [lintRel(AGENT_DIR), '--config', 'lint/lint-chain.json']);

  const noStab = fast.buildChecks({ root, ctmDir: CTM_DIR, memdaDir: AGENT_DIR, templateDir: '/tmp/tpl', chainExists: false })
    .map((check) => check.name);
  assert.equal(noStab.includes('stabilization-lint'), false);
});

test('the closure-policy rebind row is skipped where its policy is absent', (t) => {
 // tools/closure-policy-rebind.js exits 2 ENOENT when packages/installer/lib/runtime-closure-policy.json
 // is missing, and the OSS export does not carry that policy. The row must therefore be gated on the
 // policy existing, exactly like the create-memda row is gated on its script: an absent policy is a
 // silent skip, never a red check.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fast-checks-nopolicy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = [path.join(CTM_DIR, 'lint'), path.join(AGENT_DIR, 'lint'), 'lint', BIN_DIR_NAME, path.join(INSTALLER_DIR, 'scripts')];
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const files = [
    path.join(CTM_DIR, 'lint', 'lint-chain.json'),
    path.join(AGENT_DIR, 'lint', 'lint-chain.json'),
    path.join(BIN_DIR_NAME, 'stabilization-lint.js'),
    path.join(BIN_DIR_NAME, 'file-size-lint.js'),
    path.join('lint', 'file-size.config.json'),
    path.join(BIN_DIR_NAME, 'closure-policy-rebind.js'),
    path.join(INSTALLER_DIR, 'scripts', 'build-template.js'),
  ];
  for (const file of files) fs.writeFileSync(path.join(root, file), '{}\n');

  const names = fast.buildChecks({ root, ctmDir: CTM_DIR, memdaDir: AGENT_DIR, templateDir: '/tmp/tpl', chainExists: true })
    .map((check) => check.name);
  assert.equal(names.includes('closure-policy-rebind'), false);
 // The gate is SPECIFIC to the policy: the sibling rows are still present, so an absent policy cannot
 // silently drop the rest of the surface.
  assert.equal(names.includes('platform-seam-lint'), true);
  assert.equal(names.includes('create-memda-template'), true);
});

// ── Hook-coverage guard ────────────────────────────────────────────────────────────────────────
//
// The defect this pins: tools/test-reach-lint.js is invoked by tools/test-gate.sh
// -- the POST-merge verifier -- and by neither pre-land surface. It is in no
// `<project>/lint/lint-chain.json` and not in fast-precommit.js#buildChecks, so a landing could drive
// it over its ceiling and main went red after the merge. Every other structural ratchet runs on
// BOTH surfaces, so nothing caught the difference.
//
// The guard DERIVES both sides from the repository, never from a list written here:
// * the gate's lint scripts come from tools/test-gate.sh's own text;
// * the pre-land surface is the union of (a) every `<project>/lint/lint-chain.json` the layout
// table names -- what the fast hook AND the merged-tree admission lint both run -- and (b) the
// scripts this file's own buildChecks() resolves for this tree;
// so a ratchet added to the gate tomorrow is judged without this test changing.
//
// Scoped to the lints that hold a CHECKED-IN CEILING (a `lint/` baseline or config file beside the
// script): a landing can only drive a ratchet over its ceiling, and this lint is written about exactly that
// class. A gate lint with no ceiling of its own (test-inputs-lint, gate-width-lint,
// fsevents-precondition-lint, privacy-single-engine-lint, release-manifest-lint) is out of scope, and
// the scoping rule is derived from the tree's own `lint/` directories rather than from a script list.

// Every `<bin>/<name>-lint.js` the gate script names, read from its text (never hard-coded).
function gateLintScripts() {
  const text = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8');
  const names = new Set();
  const pattern = new RegExp(`${BIN_DIR_NAME}/([A-Za-z0-9._-]+-lint\\.js)`, 'g');
  for (const match of text.matchAll(pattern)) names.add(match[1]);
  return names;
}

// Every `<project>/lint/lint-chain.json` this tree carries, from the layout table's own directories
// plus the agent dir -- the same derivation the chain-metadata test makes, so the export's
// `packages/<project>/lint/lint-chain.json` is reached too.
function lintChainPaths() {
  const dirs = new Set([...Object.values(projectDirs(REPO_ROOT)), AGENT_DIR]);
  const paths = [];
  for (const dir of dirs) {
    const rel = path.join(dir, 'lint', 'lint-chain.json');
    if (fs.existsSync(path.join(REPO_ROOT, rel))) paths.push(rel);
  }
  return paths;
}

// The lint scripts the CHAINS run -- the surface the fast hook and the merged-tree admission lint
// both read (merge-first.js:592-594 runs the chains over the built train).
function chainLintScripts() {
  const names = new Set();
  for (const rel of lintChainPaths()) {
    const chain = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    for (const argv of chain.scripts) {
      for (const token of argv) if (String(token).endsWith('-lint.js')) names.add(path.basename(String(token)));
    }
  }
  return names;
}

// The lint scripts fast-precommit.js#buildChecks() resolves for this tree -- the hook's own surface.
function hookLintScripts() {
  const names = new Set();
  const checks = fast.buildChecks({ root: REPO_ROOT, ctmDir: CTM_DIR, memdaDir: AGENT_DIR, templateDir: path.join(os.tmpdir(), 'fast-precommit-template'), chainExists: true });
  for (const check of checks) {
    for (const token of check.argv) if (String(token).endsWith('-lint.js')) names.add(path.basename(String(token)));
  }
  return names;
}

// The file names sitting directly in each `lint/` directory this tree carries (root, every project,
// the agent dir) -- the ceiling ledgers a script's name is matched against.
function lintDirFileNames() {
  const names = new Set();
  const dirs = ['lint', ...Object.values(projectDirs(REPO_ROOT)).map((dir) => path.join(dir, 'lint')), path.join(AGENT_DIR, 'lint')];
  for (const dir of new Set(dirs)) {
    const abs = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const entry of fs.readdirSync(abs)) names.add(entry);
  }
  return names;
}

// A gate lint "holds a ceiling" when a ledger beside it exists: `<stem>-baseline.json` or
// `<stem>.config.json`, where `<stem>` is the script name without its `-lint.js` suffix.
function holdsCeiling(scriptName, lintFiles) {
  const stem = scriptName.replace(/-lint\.js$/, '');
  return lintFiles.has(`${stem}-baseline.json`) || lintFiles.has(`${stem}.config.json`);
}

test('every ceiling-holding ratchet the gate runs is on a pre-land surface (chain or hook)', () => {
  const gate = gateLintScripts();
  const chain = chainLintScripts();
  const hook = hookLintScripts();
  const preLand = new Set([...chain, ...hook]);

 // Non-vacuity: both sides were really read. A derivation that silently narrowed to nothing is the
 // one way this guard could pass for a bad reason, so it names a floor for each.
  assert.ok(gate.size >= 5, `the gate lint list was read from test-gate.sh (${gate.size}): ${[...gate].sort().join(', ')}`);
  assert.ok(chain.size >= 20, `the lint chains were read (${chain.size} scripts): ${[...chain].sort().join(', ')}`);
  assert.ok(hook.size >= 2, `the fast hook's check list was read (${hook.size} lints): ${[...hook].sort().join(', ')}`);
 // A worked example of a ratchet on both surfaces: if this is absent,
 // one of the two derivations above is broken rather than the tree.
  assert.ok(preLand.has('file-size-lint.js'), `file-size-lint is on a pre-land surface: ${[...preLand].sort().join(', ')}`);

 // test-reach-lint is carried by the CHAIN, which is what makes the merged-tree admission
 // lint run it too -- a hook-only entry would still let the merged tree land unchecked.
  assert.ok(chain.has('test-reach-lint.js'), `test-reach-lint.js is a lint-chain entry: ${[...chain].sort().join(', ')}`);

  const lintFiles = lintDirFileNames();
  const ratchets = [...gate].filter((name) => holdsCeiling(name, lintFiles));
  assert.ok(ratchets.length >= 2, `the ceiling rule found ratchets to judge (${ratchets.sort().join(', ')}) -- a rule that matches nothing is not a guard`);
  assert.ok(ratchets.includes('test-reach-lint.js'), `test-reach-lint.js holds lint/test-reach-baseline.json: ${ratchets.join(', ')}`);

  const uncovered = ratchets.filter((name) => !preLand.has(name)).sort();
  assert.deepEqual(uncovered, [],
    `these ratchets run ONLY through tools/test-gate.sh (the post-merge verifier) and can turn main red after a landing: ${uncovered.join(', ')}`);
});

// ── focused-test selection and budgets, in process ─────────────────────────────────

const TEST_A = `${CTM_DIR}/tests/a.test.js`;
const TEST_B = `${CTM_DIR}/tests/b.test.js`;
const TEST_C = 'tests/c.test.js';
const TEST_AGENT = `${AGENT_DIR}/tests/d.test.js`;
const INVENTORY = [TEST_A, TEST_B, TEST_C, TEST_AGENT];

test('a broad plan is replaced by the changed test files alone, with its reason', () => {
  const plan = {
    fallback: true,
    changes: [{ status: 'M', to: `${CTM_DIR}/lib/thing.js` }, { status: 'A', to: TEST_A }, { status: 'M', to: path.join(BIN_DIR_NAME, 'test-gate.sh') }],
    uncertainty: [{ file: path.join(BIN_DIR_NAME, 'test-gate.sh'), reason: 'gate-infrastructure', fallback: 'broad' }],
    dispositions: [
      { file: TEST_A, project: 'ctm', disposition: 'run' },
      { file: TEST_B, project: 'ctm', disposition: 'scheduled-broad-lane' },
    ],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: INVENTORY });
  assert.equal(selection.broad, true);
  assert.deepEqual(selection.reasons, ['gate-infrastructure']);
  assert.deepEqual(selection.files, [TEST_A]);
  assert.deepEqual(selection.deferred, []);
});

test('the planner\'s change RECORDS are read as records, not as bare paths', () => {
 // The regression this pins: tools/test-plan.js#changes is parseNameStatus's { status, from, to }
 // output. Reading it as a list of strings selects nothing at all, which is exactly what a real
 // broad plan did before this was fixed -- a silently empty focused-test phase.
  const plan = {
    fallback: true,
    changes: [
      { status: 'A', to: `${CTM_DIR}/lib/new-module.js` },
      { status: 'R100', from: `${CTM_DIR}/tests/old-name.test.js`, to: TEST_A },
      { status: 'M', to: `${CTM_DIR}/tests/not-a-test-helper.js` },
    ],
    uncertainty: [{ reason: 'unmapped-executable-input', fallback: 'broad' }],
    dispositions: [{ file: TEST_B, project: 'ctm', disposition: 'run' }],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: INVENTORY });
  assert.deepEqual(selection.files, [TEST_A], 'a rename\'s new name is selected');
  assert.equal(selection.files.includes(TEST_B), false, 'a broad plan does not keep the planner\'s rows');
  assert.deepEqual(selection.reasons, ['unmapped-executable-input']);
});

const DIRECT = [{ via: `${CTM_DIR}/lib/thing.js`, depth: 1 }];
const DEEP = [{ via: `${CTM_DIR}/lib/thing.js`, depth: 3 }];

test('a non-broad plan runs changed test files, then DIRECT importers, then the planner\'s deeper reach', () => {
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: TEST_A }],
    uncertainty: [],
    dispositions: [
      { file: TEST_B, project: 'ctm', disposition: 'run', reasons: DIRECT },
      { file: TEST_A, project: 'ctm', disposition: 'run', reasons: [] },
      { file: TEST_AGENT, project: AGENT_ID, disposition: 'run', reasons: DEEP },
      { file: TEST_C, project: 'root', disposition: 'not-impacted' },
    ],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: INVENTORY });
  assert.equal(selection.broad, false);
 // The file budget is
 // mostly unused on a normal commit, so the deeper reach is FILLED into it rather than counted and
 // dropped. TEST_AGENT (depth 3) now runs; nothing is left over at this budget.
  assert.deepEqual(selection.files, [TEST_A, TEST_B, TEST_AGENT]);
  assert.equal(selection.reachedDeeper, 0, 'the depth-3 row fits the budget now');
  assert.deepEqual(selection.deferred, []);
  assert.equal(selection.fallbackKind, 'none');
});

test('the deeper fill is ordered by smallest depth, then cheapest tier, then path', () => {
  const unitDeep = `${CTM_DIR}/tests/z-deep.test.js`;
  const unitShallow = `${CTM_DIR}/tests/a-shallow.test.js`;
  const integDeep = `${CTM_DIR}/tests-integration/a-deep.test.js`;
  const e2e = `${CTM_DIR}/tests-e2e/a.test.js`;
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: `${CTM_DIR}/lib/thing.js` }],
    uncertainty: [],
    dispositions: [
 // Deliberately out of order, and with the tiers crossed, so only the sort can produce the order
 // below: depth 2 first, then depth 3 (unit before integration), then depth 4 (e2e last).
      { file: e2e, project: 'ctm', disposition: 'run', reasons: [{ via: 'x.js', depth: 4 }] },
      { file: integDeep, project: 'ctm', disposition: 'run', reasons: [{ via: 'x.js', depth: 3 }] },
      { file: unitShallow, project: 'ctm', disposition: 'run', reasons: [{ via: 'x.js', depth: 3 }] },
      { file: unitDeep, project: 'ctm', disposition: 'run', reasons: [{ via: 'x.js', depth: 2 }] },
    ],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: INVENTORY });
  assert.deepEqual(selection.files, [unitDeep, unitShallow, integDeep, e2e]);
 // A row reached with no numeric depth (a manifest contract, a self-dynamic test, a chain include)
 // sorts AHEAD of every transitively-reached row: the planner did not have to walk an edge to name it.
  const named = `${CTM_DIR}/tests/b-named.test.js`;
  const withNamed = fast.selectFocusedTests({
    plan: { ...plan, dispositions: [...plan.dispositions, { file: named, project: 'ctm', disposition: 'run', reasons: [{ manifest: 'c-1', via: 'x.json' }] }] },
    inventory: INVENTORY,
  });
  assert.equal(withNamed.files[0], named);
});

test('a budget that cannot fit the reach defers the overflow by name and counts it', () => {
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: `${CTM_DIR}/lib/thing.js` }],
    uncertainty: [],
    dispositions: [
      { file: `${CTM_DIR}/tests/a.test.js`, project: 'ctm', disposition: 'run', reasons: [{ via: 'x.js', depth: 2 }] },
      { file: `${CTM_DIR}/tests/b.test.js`, project: 'ctm', disposition: 'run', reasons: [{ via: 'x.js', depth: 3 }] },
      { file: `${CTM_DIR}/tests/c.test.js`, project: 'ctm', disposition: 'run', reasons: [{ via: 'x.js', depth: 4 }] },
    ],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: INVENTORY, fileBudget: 2 });
  assert.deepEqual(selection.files, [`${CTM_DIR}/tests/a.test.js`, `${CTM_DIR}/tests/b.test.js`]);
  assert.deepEqual(selection.deferred, [`${CTM_DIR}/tests/c.test.js`], 'the overflow is named, not dropped');
  assert.equal(selection.reachedDeeper, 1, 'the row it could not fit is still counted');
});

test('a component-scoped fallback keeps the plan (and adds the component\'s own lane); only a repository-wide one narrows', () => {
 // An unowned path (`tools/test-broker-protocol.manifest.json`) produces `fallback: 'component'` with
 // its own component (tools/test-plan.js#unownedPathOutcome). Before this, ONE such file threw away the
 // importers of every other file in the commit; it no longer does.
  const rootLane = 'tests/root-lane.test.js';
  const plan = {
    fallback: true,
    changes: [{ status: 'M', to: TEST_A }, { status: 'M', to: `${BIN_DIR_NAME}/test-broker-protocol.manifest.json` }],
    uncertainty: [{ file: `${BIN_DIR_NAME}/test-broker-protocol.manifest.json`, reason: 'unowned-path', fallback: 'component', component: 'root' }],
    dispositions: [
      { file: TEST_A, project: 'ctm', disposition: 'run' },
      { file: TEST_B, project: 'ctm', disposition: 'run', reasons: DIRECT },
      { file: TEST_AGENT, project: AGENT_ID, disposition: 'run', reasons: DEEP },
 // The fallback component's own lane: tools/test-plan.js marks every other file of `root`
 // `scheduled-broad-lane`, and tools/test-plan-consumer.js#requiredPlanFiles treats those as
 // required contracts, so they are added after the change's own reach.
      { file: rootLane, project: 'root', disposition: 'scheduled-broad-lane' },
      { file: TEST_C, project: 'root', disposition: 'not-impacted' },
    ],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: [...INVENTORY, rootLane] });
  assert.equal(selection.broad, false, 'a component-scoped fallback is not a repository-wide one');
  assert.equal(selection.fallbackKind, 'component');
  assert.deepEqual(selection.fallbackComponents, ['root']);
  assert.deepEqual(selection.files, [TEST_A, TEST_B, TEST_AGENT, rootLane]);
  assert.equal(selection.files.includes(TEST_C), false, 'an outright not-impacted row is never selected');

 // ...and the repository-wide cases still narrow to the changed test files alone.
  const repoWide = fast.selectFocusedTests({
    plan: { ...plan, uncertainty: [{ file: `${BIN_DIR_NAME}/test-gate.sh`, reason: 'gate-infrastructure', fallback: 'broad' }] },
    inventory: [...INVENTORY, rootLane],
  });
  assert.equal(repoWide.broad, true);
  assert.equal(repoWide.fallbackKind, 'repository');
  assert.deepEqual(repoWide.files, [TEST_A]);
 // A plan that fell back but carries no dispositions to consult has nothing to fill from, so it
 // narrows too (the planner-error path in tools/fast-precommit.js#runTestsPhase).
  const noDispositions = fast.selectFocusedTests({
    plan: { fallback: true, changes: [{ status: 'M', to: TEST_A }], uncertainty: [{ reason: 'planner-error:boom' }], dispositions: [] },
    inventory: INVENTORY,
  });
  assert.equal(noDispositions.broad, true);
  assert.equal(noDispositions.fallbackKind, 'no-dispositions');
  assert.deepEqual(noDispositions.files, [TEST_A]);
});

test('direct importers are ordered unit tier before integration before e2e', () => {
  const unit = `${CTM_DIR}/tests/z.test.js`;
  const integ = `${CTM_DIR}/tests-integration/a.test.js`;
  const e2e = `${CTM_DIR}/tests-e2e/a.test.js`;
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: `${CTM_DIR}/lib/thing.js` }],
    uncertainty: [],
    dispositions: [
      { file: e2e, project: 'ctm', disposition: 'run', reasons: DIRECT },
      { file: integ, project: 'ctm', disposition: 'run', reasons: DIRECT },
      { file: unit, project: 'ctm', disposition: 'run', reasons: DIRECT },
    ],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: INVENTORY, fileBudget: 2 });
  assert.deepEqual(selection.files, [unit, integ]);
  assert.deepEqual(selection.deferred, [e2e]);
});

test('the file budget defers the remainder by name instead of dropping it', () => {
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: TEST_A }],
    uncertainty: [],
    dispositions: [
      { file: TEST_A, project: 'ctm', disposition: 'run' },
      { file: TEST_B, project: 'ctm', disposition: 'run', reasons: DIRECT },
      { file: TEST_C, project: 'root', disposition: 'run', reasons: DIRECT },
    ],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: INVENTORY, fileBudget: 1 });
  assert.deepEqual(selection.files, [TEST_A]);
  assert.deepEqual(selection.deferred, [TEST_B, TEST_C]);
});

test('each project is run by its OWN brokered runner, never a bare node --test', () => {
 // The map is keyed by PROJECT ID, exactly as tools/lib-repo-layout.js spells it -- computed, so the
 // agent project's directory name never appears as a literal here.
  const dirs = { ctm: CTM_DIR, [AGENT_ID]: AGENT_DIR };
  const projectFor = (file) => (file.startsWith(`${AGENT_DIR}/`) ? AGENT_ID : file.startsWith(`${CTM_DIR}/`) ? 'ctm' : 'root');
  const grouped = fast.groupByRunner([TEST_A, TEST_AGENT, TEST_C], '/r', dirs, projectFor);
  const byProject = Object.fromEntries(grouped.groups.map((group) => [group.project, group.runner]));
  assert.deepEqual(byProject.ctm.prefix.slice(1), ['bin/run-test-suite.js']);
  assert.equal(byProject.ctm.dir, path.join('/r', CTM_DIR));
  assert.deepEqual(byProject[AGENT_ID].prefix.slice(1), ['tests/run-hermetic.js']);
  assert.equal(byProject[AGENT_ID].dir, path.join('/r', AGENT_DIR));
  assert.deepEqual(byProject.root.prefix.slice(1), ['tools/with-test-slots.js', '--', 'node', '--test']);
  assert.equal(byProject.root.dir, '/r');
 // A project with no file-scoped runner is DEFERRED, never silently reported as tested.
  const browserFile = `${CTM_DIR}/tests/rendering/x.spec.js`;
  const deferred = fast.groupByRunner([browserFile], '/r', dirs, () => 'browser');
  assert.deepEqual(deferred.groups, []);
  assert.deepEqual(deferred.deferred, [browserFile]);
});

// The OSS installer project
// (`create-memda` here) is a REPO-ROOTED lane -- tools/test-gate.sh#project_phase_command runs
// `create-memda-selected` from the repository root with repo-relative file paths -- so its focused
// files must run through the same root-lane wrapper as the root/shared-storage/ctm-relay lanes. That
// wrapper is what routes a lone file through the ledger-aware adapter, whose
// scopeQuarantineToProjects() folds `<installer>/tests/quarantine.json` in (re-keyed by the project
// directory). Before this the file was DEFERRED and its ledger was never consulted.
test('the installer project runs repo-rooted through the root lane, never deferred', () => {
  const dirs = { ctm: CTM_DIR, [AGENT_ID]: AGENT_DIR };
  const installerFile = `${INSTALLER_DIR}/scripts/x.test.js`;
  const grouped = fast.groupByRunner([installerFile], '/r', dirs, () => INSTALLER_ID);
  assert.deepEqual(grouped.deferred, [], 'the installer project has a file-scoped runner now');
  assert.equal(grouped.groups.length, 1);
  assert.equal(grouped.groups[0].runner.dir, '/r');
  assert.deepEqual(grouped.groups[0].runner.prefix.slice(1), ['tools/with-test-slots.js', '--', 'node', '--test']);
  assert.equal(grouped.groups[0].runner.strip, '');
  assert.equal(grouped.groups[0].runner.slotWrapper, true);
});

// `installer` and
// `relay-plugin` are the two projects of THIS tree whose gate lane is file-scoped from the PROJECT's
// own directory (tools/test-gate.sh#project_phase_command, `installer-selected` / `relay-plugin-selected`;
// tools/test-plan.js#PROJECT_COMMANDS spells the same command). `runnerFor` returned null for both, so
// every one of their files was deferred on every run. The runner is the same brokered wrapper, rooted
// in the project directory, with the project directory stripped from each repo-relative file.
test('the installer and relay-plugin projects run file-scoped through the brokered wrapper', () => {
 // The directory names here are SYNTHETIC: the runner SHAPE is what is under test (a project lane
 // rooted in its own directory, one and two segments deep), and a real layout spelling in this file
 // would be flagged by lint/layout-literal-lint.js as an export-view literal. The id -> directory
 // agreement itself is pinned in tests/test-plan-ownership.test.js (`every layout project directory
 // resolves, through the declared table, to that same project`).
  const cases = [
    { id: 'installer', dir: 'one-segment', up: '..' },
    { id: 'relay-plugin', dir: 'two/nested', up: '../../' },
  ];
  for (const { id, dir, up } of cases) {
    const runner = fast.runnerFor(id, '/r', { [id]: dir });
    assert.ok(runner, `${id} has a file-scoped runner`);
    assert.equal(runner.dir, path.join('/r', dir));
    assert.equal(runner.repoRoot, '/r', 'the transport binds to the repository root, never the project dir');
    assert.deepEqual(runner.prefix.slice(1), [
      path.join(up, BIN_DIR_NAME, 'with-test-slots.js'), '--', 'node', '--test',
    ]);
    assert.equal(runner.strip, `${dir}/`, 'the project directory is stripped from a repo-relative file');
    assert.equal(runner.slotWrapper, true);
 // ...and the strip really produces the project-relative path the gate's lane runs.
    assert.equal(`${dir}/tests/a.test.js`.slice(runner.strip.length), 'tests/a.test.js');
  }
 // A tree that does not carry the project (the export drops the installer, and the relay plugin
 // directory is not exported) has NO runner: its files stay deferred, never silently reported as tested.
  for (const id of ['installer', 'relay-plugin']) {
    assert.equal(fast.runnerFor(id, '/r', {}), null);
    const deferred = fast.groupByRunner([`${id}/tests/a.test.js`], '/r', {}, () => id);
    assert.deepEqual(deferred.groups, []);
    assert.deepEqual(deferred.deferred, [`${id}/tests/a.test.js`]);
  }
});

test('files that never START inside the wall budget are deferred and do not block', async () => {
  const calls = [];
  const outcome = await fast.executeTests({
    opts: { testBudgetMs: 0, testFileBudget: 10, base: 'HEAD' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A, TEST_B], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => { calls.push(check); return { name: check.name, code: 0, killed: false, seconds: 0, output: '' }; },
  });
  assert.deepEqual(calls, [], 'no runner is started once the wall budget is gone');
  assert.equal(outcome.failed, false, 'a deferred file never blocks a commit');
  assert.deepEqual(outcome.deferred, [TEST_A, TEST_B]);
});

test('a runner killed at the deadline defers its chunk and does not block; rc=3 defers too', async () => {
  const codes = [{ killed: true, code: null, seconds: 1, output: '' }, { killed: false, code: 3, seconds: 1, output: '[test-infra] INCONCLUSIVE x' }];
  let index = 0;
  const outcome = await fast.executeTests({
    opts: { testBudgetMs: 600_000, testFileBudget: 10, base: 'HEAD' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A, TEST_B, TEST_C], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => ({ name: check.name, ...codes[index++] }),
  });
  assert.equal(outcome.failed, false);
  assert.ok(outcome.deferred.includes(TEST_A));
});

test('a FAILED focused test blocks the commit', async () => {
  const outcome = await fast.executeTests({
    opts: { testBudgetMs: 600_000, testFileBudget: 10, base: 'HEAD' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => ({ name: check.name, code: 1, killed: false, seconds: 0.5, output: 'boom' }),
  });
  assert.equal(outcome.failed, true);
});

test('the chunker keeps the runner argument lists bounded', () => {
  assert.deepEqual(fast.chunkFiles([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(fast.chunkFiles([], 2), []);
});

test('a very large deferral is named-and-counted, never silently dropped', async () => {
  const files = Array.from({ length: 45 }, (_, index) => `${CTM_DIR}/tests/gen-${index}.test.js`);
  const chunks = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => { chunks.push(String(chunk)); return write(chunk, ...rest); };
  let outcome;
  try {
    outcome = await fast.executeTests({
      opts: { testBudgetMs: 0, testFileBudget: 100, base: 'HEAD' },
      root: '/r',
      projectDirs: { ctm: CTM_DIR },
      projectFor: () => 'ctm',
      selection: { files, deferred: [], broad: false, reasons: [], changedTestFiles: [] },
      spawnCheck: async () => { throw new Error('no runner may start here'); },
    });
  } finally {
    process.stdout.write = write;
  }
  assert.equal(outcome.deferred.length, 45, 'every deferred file is still reported in the result');
  const line = chunks.join('').split('\n').find((row) => row.includes('deferred to the post-merge verifier'));
  assert.match(line, /\(\+5 more file\(s\) deferred\)/);
  assert.ok(line.length < 6000, `the line stays readable (${line.length} chars)`);
});

test('the CLI wires the real layout: --list resolves every check from this tree', async () => {
  const chunks = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => { chunks.push(String(chunk)); return write(chunk, ...rest); };
  let code;
  try {
    code = await fast.main(['--list', '--root', REPO_ROOT]);
  } finally {
    process.stdout.write = write;
  }
  assert.equal(code, 0);
  const listed = chunks.join('');
 // The tree that was resolved is the one asked for -- the wiring bug this test exists for printed
 // nothing at all here.
  assert.ok(listed.includes(REPO_ROOT), listed);
  assert.match(listed, /^ctm-lint\t/m);
  assert.match(listed, /^memda-lint\t/m);
  assert.match(listed, /^file-size-lint\t/m);
  assert.match(listed, /^platform-seam-lint\t/m);
});

// ── Part 1: the selection record ────────────────────────────────────────────────────────────────
//
// The record is what lib/landing/selection-miss.js correlates a landed commit against, keyed by the
// staged TREE. These run against a THROWAWAY git fixture (os.tmpdir, never this repo's .git): the
// record path is the fixture's own `<git-common-dir>/landing/precommit-runs/`.

/** A throwaway repo with one commit; returns its HEAD, tree and real git common dir. */
function makeRecordRepo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precommit-record-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
  sh(root, ['git', 'init', '-q', '-b', 'main'], env);
  sh(root, ['git', 'config', 'user.email', 'fixture@example.com'], env);
  sh(root, ['git', 'config', 'user.name', 'Fixture'], env);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  sh(root, ['git', 'add', '-A'], env);
  sh(root, ['git', 'commit', '-q', '-m', 'seed'], env);
  return {
    root,
    env,
    head: sh(root, ['git', 'rev-parse', 'HEAD'], env).trim(),
    tree: sh(root, ['git', 'rev-parse', 'HEAD^{tree}'], env).trim(),
    common: sh(root, ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], env).trim(),
  };
}

// The project directory comes from the layout table (`CTM_DIR`), never spelled literally
// (lint/layout-literal-lint.js): the export renames it, and a literal fixture path would go stale.
const RECORD_INPUT = {
  ok: true,
  wallMs: 1234.6,
  phasesMs: { checks: 900.2, tests: 300.9 },
  testOutcome: {
    failed: false,
    ran: [`${CTM_DIR}/tests/ran.test.js`],
    deferred: [`${CTM_DIR}/tests/deferred.test.js`],
    failedLanes: [],
    changedTests: [`${CTM_DIR}/tests/ran.test.js`],
    reachedDeeper: 7,
    broad: false,
    reasons: [],
  },
  failedChecks: ['ctm-lint'],
};

test('Part 1: the selection record names the staged TREE, the base, and both phase walls', (t) => {
  const repo = makeRecordRepo(t);
  const record = fast.buildSelectionRecord({ root: repo.root, opts: { base: 'HEAD' }, ...RECORD_INPUT });
  assert.equal(record.contract, 1);
  assert.equal(record.event, 'precommit_run');
  assert.ok(record.at.endsWith('Z'));
  assert.equal(record.tree, repo.tree, 'the commit\'s ^{tree} must equal the recorded tree');
  assert.equal(record.base, repo.head, '--base resolves to the commit it names');
  assert.equal(record.branch, 'main');
  assert.equal(record.exit, 0);
  assert.equal(record.wallMs, 1235);
  assert.deepEqual(record.phases, { checks: 900, tests: 301 });
  assert.deepEqual(record.selected, RECORD_INPUT.testOutcome.ran);
  assert.deepEqual(record.deferred, RECORD_INPUT.testOutcome.deferred);
  assert.deepEqual(record.changedTests, RECORD_INPUT.testOutcome.changedTests);
  assert.equal(record.reachedDeeper, 7);
  assert.equal(record.broad, false);
  assert.deepEqual(record.failed, ['ctm-lint']);
});

test('Part 1: checkPhases is the fixed CHECK_PHASES plus the gate lint phases this run obliged', (t) => {
  const repo = makeRecordRepo(t);
  const record = fast.buildSelectionRecord({
    root: repo.root, opts: { base: 'HEAD' }, ...RECORD_INPUT, ranChecks: ['ctm-lint', 'model-facts-lint'],
  });
  for (const name of fast.precommitPhases()) assert.ok(record.checkPhases.includes(name), name);
  assert.ok(record.checkPhases.includes('model-facts-lint'));
  assert.equal(record.checkPhases.filter((name) => name === 'ctm-lint').length, 1, 'no duplicates');
});

test('Part 1: a short deferral is unchanged apart from deferredCount and the truncated flag', (t) => {
  const repo = makeRecordRepo(t);
  const record = fast.buildSelectionRecord({ root: repo.root, opts: { base: 'HEAD' }, ...RECORD_INPUT });
  assert.deepEqual(record.deferred, RECORD_INPUT.testOutcome.deferred, 'the names are untouched');
  assert.equal(record.deferredCount, RECORD_INPUT.testOutcome.deferred.length);
  assert.equal(record.deferredTruncated, false);
});

test('Part 1: a 3,000-name deferral is capped at DEFERRED_RECORD_CAP, with the full count, in < 16 KB', (t) => {
  const repo = makeRecordRepo(t);
 // Realistic spellings: ~70 chars, the length the wider selection actually produced.
  const deferred = Array.from({ length: 3000 }, (_, index) => {
    const stem = `${CTM_DIR}/tests/deferred-${index}-`;
    return `${stem}${'z'.repeat(Math.max(0, 70 - stem.length - '.test.js'.length))}.test.js`;
  });
  const record = fast.buildSelectionRecord({
    root: repo.root, opts: { base: 'HEAD' }, ...RECORD_INPUT,
    testOutcome: { ...RECORD_INPUT.testOutcome, deferred },
  });
  assert.equal(record.deferredCount, 3000, 'the full count survives the cap');
  assert.equal(record.deferred.length, fast.DEFERRED_RECORD_CAP);
  assert.equal(record.deferred.length, 200);
  assert.deepEqual(record.deferred, deferred.slice(0, 200), 'the closest-first order is preserved');
  assert.equal(record.deferredTruncated, true);
  const line = JSON.stringify(record).length;
  assert.ok(line < 16384, `a 3,000-name deferral record line is ${line} bytes (< 16384)`);
});

test('Part 1: a FAILED run records exit 1 and merges the failed lanes into `failed`', (t) => {
  const repo = makeRecordRepo(t);
  const record = fast.buildSelectionRecord({
    root: repo.root,
    opts: { base: 'HEAD' },
    ...RECORD_INPUT,
    ok: false,
    testOutcome: { ...RECORD_INPUT.testOutcome, failed: true, failedLanes: ['focused-tests(ctm)'] },
  });
  assert.equal(record.exit, 1);
  assert.deepEqual(record.failed, ['ctm-lint', 'focused-tests(ctm)']);
});

test('Part 1: writeSelectionRecord resolves the tree\'s own git-common-dir (via rev-parse) and appends one line', (t) => {
  const repo = makeRecordRepo(t);
  const runsDir = path.join(repo.common, 'landing', 'precommit-runs');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(path.join(runsDir, '2000-01-01.jsonl'), '{"contract":1,"tree":"' + 'f'.repeat(40) + '"}\n');

  const first = fast.writeSelectionRecord({ root: repo.root, opts: { base: 'HEAD' }, ...RECORD_INPUT });
  const second = fast.writeSelectionRecord({ root: repo.root, opts: { base: 'HEAD' }, ...RECORD_INPUT });
  assert.ok(first && second);
  const file = path.join(runsDir, `${first.at.slice(0, 10)}.jsonl`);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, 'each run appends exactly one line');
  assert.equal(JSON.parse(lines[1]).tree, repo.tree);
  assert.equal(fs.existsSync(path.join(runsDir, '2000-01-01.jsonl')), false, 'a file older than the retention bound is pruned');
});

test('Part 1: a tree that is not a repository prints one line and returns null, never throws', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precommit-norepo-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const chunks = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); return write(chunk, ...rest); };
  let record;
  try {
    record = fast.writeSelectionRecord({ root, opts: { base: 'HEAD' }, ...RECORD_INPUT });
  } finally {
    process.stderr.write = write;
  }
  assert.equal(record, null);
  assert.match(chunks.join(''), /\[pre-commit\] fast: selection record not written \(/);
});

test('Part 1: precommitPhases() is the exported check-name list (one source for the phase names)', () => {
  assert.ok(fast.precommitPhases().includes(fast.CHECK_PHASES.ctmLint));
  assert.ok(fast.precommitPhases().includes(fast.CHECK_PHASES.fileSize));
  assert.deepEqual(fast.precommitPhases(), Object.values(fast.CHECK_PHASES));
});

// ── Pre-existing reds: a focused-test file that also fails on the base must not block ────────────
//
// A red already on main is the landing queue's job (quarantine + fixer), never a
// reason to block an unrelated commit. The rules live in tools/lib-precommit-base-rerun.js and are
// pinned here with INJECTED fakes: no real git worktree is created and no real test file runs.

/** Run `fn` with process.stderr.write captured, returning the printed text. */
async function captureStderr(fn) {
  const chunks = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); return write(chunk, ...rest); };
  try {
    return { value: await fn(), out: chunks.join('') };
  } finally {
    process.stderr.write = write;
  }
}

test('base rerun: a focused file that also fails on base is PRE-EXISTING, not blocking', async () => {
  const calls = [];
  const { value: outcome, out } = await captureStderr(() => fast.executeTests({
    opts: { testBudgetMs: 600_000, testFileBudget: 10, base: 'abcdef0123456789' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => ({ name: check.name, code: 1, killed: false, seconds: 0.5, output: 'boom' }),
 // The base rerun is injected: TEST_A also fails there, so it is pre-existing.
    baseRerun: async (chunk) => { calls.push(chunk); return { ran: true, failedOnBase: new Set([TEST_A]) }; },
  }));
  assert.equal(calls.length, 1, 'the failed chunk is rerun on base exactly once');
  assert.deepEqual(calls[0], { project: 'ctm', files: [TEST_A] });
  assert.equal(outcome.failed, false, 'a red already on base never blocks this commit');
  assert.deepEqual(outcome.preExisting, [TEST_A]);
  assert.deepEqual(outcome.failedLanes, [], 'the lane is no longer a blocking lane');
  assert.match(out, /\[pre-commit\] fast: PRE-EXISTING red \(also fails on base abcdef012345\): /);
  assert.ok(out.includes(TEST_A), 'the PRE-EXISTING line names the file');
});

test('base rerun: a focused file that passes on base stays blocking (today\'s behaviour)', async () => {
  const outcome = await fast.executeTests({
    opts: { testBudgetMs: 600_000, testFileBudget: 10, base: 'abcdef0123456789' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => ({ name: check.name, code: 1, killed: false, seconds: 0.5, output: 'boom' }),
    baseRerun: async () => ({ ran: true, failedOnBase: new Set() }),
  });
  assert.equal(outcome.failed, true, 'an introduced red still blocks');
  assert.deepEqual(outcome.preExisting, []);
  assert.deepEqual(outcome.failedLanes, ['focused-tests(ctm)']);
});

test('base rerun: only the files that fail on base are pre-existing; the rest stay blocking', async () => {
  const { value: outcome } = await captureStderr(() => fast.executeTests({
    opts: { testBudgetMs: 600_000, testFileBudget: 10, base: 'abcdef0123456789' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A, TEST_B], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => ({ name: check.name, code: 1, killed: false, seconds: 0.5, output: 'boom' }),
    baseRerun: async () => ({ ran: true, failedOnBase: new Set([TEST_B]) }),
  }));
  assert.equal(outcome.failed, true, 'the introduced file keeps the commit blocked');
  assert.deepEqual(outcome.preExisting, [TEST_B]);
  assert.deepEqual(outcome.failedLanes, ['focused-tests(ctm)']);
});

test('base rerun: only the files the HEAD receipt names as FAIL are compared; a passing chunk-mate never blocks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-receipt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const receipt = path.join(dir, 'result.json');
  const rel = (file) => file.slice(`${CTM_DIR}/`.length);
  fs.writeFileSync(receipt, JSON.stringify({ tests: [{ file: rel(TEST_A), verdict: 'PASS' }, { file: rel(TEST_B), verdict: 'FAIL' }] }));
  const calls = [];
  const { value: outcome } = await captureStderr(() => fast.executeTests({
    opts: { testBudgetMs: 600_000, testFileBudget: 10, base: 'abcdef0123456789' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A, TEST_B], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => ({ name: check.name, code: 1, killed: false, seconds: 0.5, output: `[test-result] ${receipt}\n` }),
    baseRerun: async (chunk) => { calls.push(chunk); return { ran: true, failedOnBase: new Set([TEST_B]) }; },
  }));
  assert.deepEqual(calls[0].files, [TEST_B], 'only the file that failed at HEAD is rerun on base');
  assert.equal(outcome.failed, false, 'the passing chunk-mate does not keep a pre-existing red blocking');
  assert.deepEqual(outcome.preExisting, [TEST_B]);
});

test('base rerun: a rerun that could not run keeps the failure blocking, naming why', async () => {
  const { value: outcome, out } = await captureStderr(() => fast.executeTests({
    opts: { testBudgetMs: 600_000, testFileBudget: 10, base: 'abcdef0123456789' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => ({ name: check.name, code: 1, killed: false, seconds: 0.5, output: 'boom' }),
    baseRerun: async () => ({ ran: false, reason: 'git worktree add abc failed (rc=128)' }),
  }));
  assert.equal(outcome.failed, true, 'an unattributable failure is never a silent pass');
  assert.deepEqual(outcome.preExisting, []);
  assert.match(out, /base rerun could not attribute focused-tests\(ctm\) \(git worktree add abc failed \(rc=128\)\)/);
});

test('base rerun: a base rerun that THROWS keeps the failure blocking', async () => {
  const { value: outcome, out } = await captureStderr(() => fast.executeTests({
    opts: { testBudgetMs: 600_000, testFileBudget: 10, base: 'abcdef0123456789' },
    root: '/r',
    projectDirs: { ctm: CTM_DIR },
    projectFor: () => 'ctm',
    selection: { files: [TEST_A], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => ({ name: check.name, code: 1, killed: false, seconds: 0.5, output: 'boom' }),
    baseRerun: async () => { throw new Error('kaboom'); },
  }));
  assert.equal(outcome.failed, true);
  assert.match(out, /base rerun could not attribute focused-tests\(ctm\) \(the base rerun threw \(kaboom\)\)/);
});

test('base rerun: with no test wall budget left the failure stays blocking, and no rerun starts', async () => {
  let called = 0;
  const { value: outcome, out } = await captureStderr(() => baseRerun.applyBaseRerun({
    failedChunks: [{ project: 'ctm', files: [TEST_A, TEST_B] }],
    remainingMs: 0,
    baseRerun: async () => { called += 1; return { ran: true, failedOnBase: new Set() }; },
    base12: 'abcdef012345',
  }));
  assert.equal(called, 0, 'no base worktree is created once the wall budget is gone');
  assert.deepEqual(outcome.preExisting, []);
  assert.deepEqual(outcome.blocking, [TEST_A, TEST_B]);
  assert.match(out, /base rerun skipped for focused-tests\(ctm\) — no test wall budget left/);
});

test('base rerun: applyBaseRerun sorts each chunk file into pre-existing or blocking', async () => {
  const { value: outcome, out } = await captureStderr(() => baseRerun.applyBaseRerun({
    failedChunks: [
      { project: 'ctm', files: [TEST_A, TEST_B] },
      { project: 'root', files: [TEST_C] },
    ],
    remainingMs: 600_000,
    baseRerun: async (chunk) => (chunk.project === 'root'
      ? { ran: true, failedOnBase: new Set() }
      : { ran: true, failedOnBase: new Set([TEST_B]) }),
    base12: 'abcdef012345',
  }));
  assert.deepEqual(outcome.preExisting, [TEST_B]);
  assert.deepEqual(outcome.blocking, [TEST_A, TEST_C]);
  assert.equal((out.match(/PRE-EXISTING red/g) || []).length, 1, 'one loud line per pre-existing file');
});

test('base rerun: failedFilesFromOutput reads tests[].verdict from the runner receipt', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-base-receipt-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const receipt = path.join(dir, 'result.json');
  fs.writeFileSync(receipt, `${JSON.stringify({
    tests: [
      { file: `${CTM_DIR}/tests/red.test.js`, verdict: 'FAIL' },
      { file: `${CTM_DIR}/tests/green.test.js`, verdict: 'PASS' },
    ],
  })}\n`);
  const output = `▶ noise\n[test-result] ${receipt}\n`;
  assert.deepEqual([...baseRerun.failedFilesFromOutput(output)], [`${CTM_DIR}/tests/red.test.js`]);
 // A run whose receipt line is absent, or whose receipt cannot be read, is "could not attribute"
 // (null) -- never an empty set (which would read as "nothing failed", a silent pass).
  assert.equal(baseRerun.failedFilesFromOutput('no receipt line here'), null);
  assert.equal(baseRerun.failedFilesFromOutput(`[test-result] ${path.join(dir, 'missing.json')}`), null);
 // A receipt with no FAIL row yields an EMPTY set (the run failed for a non-file reason): the
 // caller then keeps every chunk file blocking, which is the conservative reading.
  fs.writeFileSync(receipt, `${JSON.stringify({ tests: [{ file: `${CTM_DIR}/tests/x.test.js`, verdict: 'PASS' }] })}\n`);
  assert.deepEqual([...baseRerun.failedFilesFromOutput(`[test-result] ${receipt}`)], []);
});

test('base rerun: depSourceAndFallback borrows an install from the tree under test, else canonical', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-base-deps-')));
  const canonical = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-base-canonical-')));
  try {
 // No install under the tree under test: both answers fall to the canonical checkout, exactly as
 // tools/lib-tree-subs.sh#ctm_dep_source does (its canonical branch); with no canonical checkout the
 // source is the tree under test and the fallback is empty (deps-doctor reads "" as "no fallback").
    assert.deepEqual(baseRerun.depSourceAndFallback({ root, canonical }), { source: canonical, fallback: canonical });
    assert.deepEqual(baseRerun.depSourceAndFallback({ root, canonical: '' }), { source: root, fallback: '' });
 // An install under the tree under test wins (ctm_dep_source's first rule).
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    assert.deepEqual(baseRerun.depSourceAndFallback({ root, canonical }), { source: root, fallback: canonical });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(canonical, { recursive: true, force: true });
  }
});

test('Part 1: the selection record carries preExisting, and `failed` keeps only blocking lanes', (t) => {
  const repo = makeRecordRepo(t);
  const record = fast.buildSelectionRecord({
    root: repo.root,
    opts: { base: 'HEAD' },
    ...RECORD_INPUT,
    testOutcome: {
      ...RECORD_INPUT.testOutcome,
      failed: false,
      failedLanes: [],
      preExisting: [`${CTM_DIR}/tests/pre-existing.test.js`],
    },
  });
  assert.deepEqual(record.preExisting, [`${CTM_DIR}/tests/pre-existing.test.js`]);
  assert.deepEqual(record.failed, ['ctm-lint'], 'a pre-existing focused red is not a failed lane');
 // A run with no base rerun still records the field (empty), so the shape is stable.
  assert.deepEqual(fast.buildSelectionRecord({ root: repo.root, opts: { base: 'HEAD' }, ...RECORD_INPUT }).preExisting, []);
});

test('base rerun: the base worktree is created LOCKED with this process\'s pid (so a kill is reclaimable)', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-lock-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const seen = [];
  const runCheck = async (check) => {
    seen.push(check);
    if (check.name === 'base-worktree-add') return { name: check.name, code: 0, killed: false, output: '' };
    return { name: check.name, code: 1, killed: false, output: 'no deps here' };
  };
  const outcome = await baseRerun.runFailedFilesOnBase({
    root: scratch, base: 'HEAD', repoRoot: scratch, canonical: scratch, project: 'ctm',
    files: ['made-up.test.js'], remainingMs: 60_000, projectDirs: {},
    runnerFor: () => ({ dir: scratch, strip: '', prefix: [] }),
    rootRunnerArgv: () => ['node', '-e', ''],
    prepareRootInvocation: async () => null,
    runCheck,
    worktreesDir: path.join(scratch, '.worktrees'),
  });
  assert.equal(outcome.ran, false, 'deps "failed" here; the worktree-add argv is the point');
  const add = seen.find((check) => check.name === 'base-worktree-add');
  assert.ok(add, 'the worktree add went through the injected runner');
  assert.ok(add.argv.includes('--lock'), 'the base worktree is created locked');
  const reason = add.argv[add.argv.indexOf('--reason') + 1];
  assert.equal(reason, `pre-commit base rerun pid ${process.pid}`, 'the lock names the owner pid');
});

test('base rerun: a lone file\'s receipt inside the gate-invocation dir is read BEFORE that dir is removed', async (t) => {
  const baseRerunLib = require('../tools/lib-precommit-base-rerun.js');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-lone-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const invocationDir = path.join(scratch, 'invocation');
  const file = 'tests-integration/made-up-red.test.js';
  const runCheck = async (check) => {
    if (check.name !== 'base-focused-tests(root)') return { name: check.name, code: 0, killed: false, output: '' };
 // The runner writes its receipt INSIDE the invocation dir, as the root lane does for a lone file.
    fs.mkdirSync(invocationDir, { recursive: true });
    const receipt = path.join(invocationDir, 'result.json');
    fs.writeFileSync(receipt, JSON.stringify({ tests: [{ file, verdict: 'FAIL' }] }));
    return { name: check.name, code: 1, killed: false, output: `[test-result] ${receipt}\n` };
  };
  const outcome = await baseRerunLib.runFailedFilesOnBase({
    root: scratch, base: 'HEAD', repoRoot: scratch, canonical: scratch, project: 'root',
    files: [file], remainingMs: 60_000, projectDirs: {},
    runnerFor: (project, dir) => ({ dir, prefix: [], strip: '', slotWrapper: true }),
    rootRunnerArgv: () => ['node', '--test'],
    prepareRootInvocation: async () => ({ base: invocationDir }),
    runCheck,
    worktreesDir: path.join(scratch, '.worktrees'),
  });
  assert.equal(outcome.ran, true, outcome.reason);
  assert.deepEqual([...outcome.failedOnBase], [file]);
  assert.equal(fs.existsSync(invocationDir), false, 'the invocation dir is still removed afterwards');
});

// ── runFilesAtRev -- the generalised runner (tools/lib-precommit-base-rerun.js) ─────────
//
// runFailedFilesOnBase is now a thin wrapper over runFilesAtRev({ ...input, rev: input.base }); the
// cases above still pin the wrapper. The cases below pin the generalisation: any rev, extraFiles, the
// failed/null/empty mapping, and that the worktree is removed on success, failure and deadline.

/** A runFilesAtRev input wired to an in-memory git/deps/runner (no real worktree deps, no real test
 * run), recording every check the module asks for so a test can read the git argv back. `runner`
 * supplies the focused-tests result; `extra` overrides any other input field. */
function revInput(scratch, { runner, ...extra } = {}) {
  const seen = [];
  const input = {
    root: scratch, rev: 'HEAD', repoRoot: scratch, canonical: scratch, project: 'ctm',
    files: ['made-up.test.js'], remainingMs: 60_000, projectDirs: {},
    runnerFor: (project, dir) => ({ dir, prefix: [], strip: '' }),
    rootRunnerArgv: () => ['node', '-e', ''],
    prepareRootInvocation: async () => null,
    worktreesDir: path.join(scratch, '.worktrees'),
    runCheck: async (check) => {
      seen.push(check);
      const base = { name: check.name, code: 0, killed: false, output: '' };
      return check.name === 'base-focused-tests(ctm)' && runner ? { ...base, ...runner(check) } : base;
    },
    ...extra,
  };
  return { input, seen };
}

test('runFilesAtRev checks out the REV it was handed and writes extraFiles into the worktree', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-rev-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  let wrote = null;
  const rev = 'deadbeef00cafe';
  const { input, seen } = revInput(scratch, {
    extraFiles: [{ path: 'tests/extra/fixture.js', content: '// probe\n' }],
    runner: (check) => { wrote = fs.readFileSync(path.join(check.cwd, 'tests/extra/fixture.js'), 'utf8'); return { code: 0 }; },
  });
  const outcome = await baseRerun.runFilesAtRev({ ...input, rev });
  const add = seen.find((check) => check.name === 'base-worktree-add');
  assert.equal(add.argv[add.argv.length - 1], rev, 'git checks out the REV the caller handed in');
  assert.ok(add.argv.includes('--lock') && add.argv.includes('--detach'), 'the worktree is locked and detached');
  assert.equal(wrote, '// probe\n', 'the extra file is in the worktree before the run');
  assert.equal(outcome.ran, true);
  assert.deepEqual({ code: outcome.code, killed: outcome.killed, failed: [...outcome.failed] },
    { code: 0, killed: false, failed: [] }, 'a clean exit maps to an EMPTY failed set');
  assert.ok(Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0, 'durationMs is a non-negative number');
  assert.equal('dir' in outcome, false, 'no dir unless keepWorktree');
  assert.ok(seen.some((check) => check.name === 'base-worktree-remove'), 'the worktree is removed after a clean run');
});

test('runFilesAtRev refuses an escaping extraFiles path BEFORE any git call', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-extra-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const { input, seen } = revInput(scratch, { extraFiles: [{ path: '../escape.js', content: 'x' }] });
  const outcome = await baseRerun.runFilesAtRev(input);
  assert.equal(outcome.ran, false);
  assert.equal(outcome.reason, 'extra file path outside the worktree: ../escape.js');
  assert.equal(outcome.failed, null);
  assert.equal(seen.length, 0, 'no worktree and no git call is made for a refused path');
  assert.equal(fs.existsSync(path.join(scratch, '.worktrees')), false, 'the worktrees dir is not even created');
  const absolute = await baseRerun.runFilesAtRev(revInput(scratch, { extraFiles: [{ path: '/tmp/evil.js', content: 'x' }] }).input);
  assert.equal(absolute.ran, false, 'an absolute path is refused too');
  assert.match(absolute.reason, /^extra file path outside the worktree: /);
});

test('the worktree is removed on success, on failure and on a deadline; keepWorktree keeps it', async (t) => {
  const scenario = async (runner, keepWorktree) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-ac1b-'));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const { input, seen } = revInput(scratch, { runner, keepWorktree });
    const outcome = await baseRerun.runFilesAtRev(input);
    const add = seen.find((check) => check.name === 'base-worktree-add');
 // argv tail is `... --quiet <dir> <rev>`: the dir is the second-to-last element.
    return { outcome, dir: add.argv[add.argv.length - 2], removals: seen.filter((check) => check.name === 'base-worktree-remove') };
  };
  const clean = await scenario(() => ({ code: 0 }), false);
  assert.equal(clean.removals.length, 1, 'the worktree is removed after a clean run');
  assert.equal(fs.existsSync(clean.dir), false, 'and its directory is gone');
  const failedRun = await scenario(() => ({ code: 1, output: 'boom' }), false);
  assert.equal(failedRun.removals.length, 1, '... and after a runner failure');
  assert.equal(failedRun.outcome.ran, false);
  const deadline = await scenario(() => ({ code: null, killed: true, output: 'deadline' }), false);
  assert.equal(deadline.removals.length, 1, '... and after a runner deadline');
  assert.equal(deadline.outcome.killed, true);
  const kept = await scenario(() => ({ code: 0 }), true);
  assert.equal(kept.removals.length, 0, 'keepWorktree skips the removal');
  assert.equal(kept.outcome.dir, kept.dir, 'and hands the caller the dir it must remove');
  assert.equal(fs.existsSync(kept.dir), true, 'the kept worktree is still there');
});

test('runFilesAtRev maps receipts to a repo-relative failed set, null, or an empty set', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-rev-receipt-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const receipt = path.join(scratch, 'result.json');
  const rel = `${CTM_DIR}/tests/a.test.js`;
  const run = async (result) => baseRerun.runFilesAtRev(revInput(scratch, {
    files: [rel], runnerFor: (project, dir) => ({ dir, prefix: [], strip: `${CTM_DIR}/` }), runner: () => result,
  }).input);
  fs.writeFileSync(receipt, JSON.stringify({ tests: [{ file: 'tests/a.test.js', verdict: 'FAIL' }] }));
  const failed = await run({ code: 1, output: `[test-result] ${receipt}\n` });
  assert.equal(failed.ran, true);
  assert.deepEqual([...failed.failed], [rel], 'the receipt file is re-prefixed to REPO-RELATIVE');
  const clean = await run({ code: 0 });
  assert.deepEqual([...clean.failed], [], 'exit 0 maps to an EMPTY set, not null');
  const unreadable = await run({ code: 1, output: 'no receipt line here' });
  assert.equal(unreadable.failed, null, 'no readable receipt maps to null -- never an empty set');
  assert.equal(unreadable.ran, false);
  assert.equal(unreadable.code, 1, 'the runner exit code still comes back');
  for (const outcome of [failed, clean, unreadable]) assert.ok(Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0);
});

// ── A lint red on the commit's base must not block the commit ───────────────────────────────
//
// The base commit is the differential's authority: `tools/lint-parallel.js --base <rev>` compares every
// failing entry line for line against the same entry on `<rev>` and clears the ones the base reds too
// (PRE-EXISTING), keeping the FAIL for everything else -- including a run the differential could not
// compare (fail closed). The fast pre-commit threads its own `--base` into both lint chains and hosts
// each obliged G0 phase check through the same one implementation.

test('the CTM/Memda lint chains carry --base when a base is known, and today\'s argv when not', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fast-checks-base-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of [path.join(CTM_DIR, 'lint'), path.join(AGENT_DIR, 'lint')]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, CTM_DIR, 'lint', 'lint-chain.json'), '{}\n');
  fs.writeFileSync(path.join(root, AGENT_DIR, 'lint', 'lint-chain.json'), '{}\n');
  const base = 'abcdef0123456789abcdef0123456789abcdef01';
  const build = (extra) => fast.buildChecks({ root, ctmDir: CTM_DIR, memdaDir: AGENT_DIR, templateDir: '/tmp/tpl', chainExists: false, ...extra });

  const withBase = build({ base });
  const without = build({});
  for (const name of [fast.CHECK_PHASES.ctmLint, fast.CHECK_PHASES.memdaLint]) {
 // The runner entry is DERIVED from each chain's cwd to this tree's script directory (never the
 // literal `../tools/`, which the export transform reads as file-relative and mis-spells).
    const check = withBase.find((row) => row.name === name);
    const lintRel = path.relative(check.cwd, path.join(root, BIN_DIR_NAME, 'lint-parallel.js'));
    assert.deepEqual(check.argv.slice(1),
      [lintRel, '--config', 'lint/lint-chain.json', '--base', base]);
 // No base: the argv the hook has always built, byte for byte.
    assert.deepEqual(without.find((row) => row.name === name).argv.slice(1),
      [lintRel, '--config', 'lint/lint-chain.json']);
  }
 // Every other check is base-independent -- only the chains are given the differential.
  assert.deepEqual(build({ base }).filter((check) => check.argv.includes('--base')).map((check) => check.name),
    [fast.CHECK_PHASES.ctmLint, fast.CHECK_PHASES.memdaLint]);
});

test('the FAIL report names every [lint-parallel] FAIL / PRE-EXISTING row, however long the transcript', async () => {
  const cmd = 'node tools/lint-model-facts.js';
  const rows = [
    `[lint-parallel] FAIL ${cmd} (3101ms)`,
    'src/thing.js:39: bare numeric literal 200000 outside the allowlisted window-constant files',
    '[lint-parallel] PRE-EXISTING node bin/other-lint.js (5ms) (3 line(s) also red on base abcdef012345)',
    '[lint-parallel] 2 scripts, 1 failed, wall 3200ms, slowest: ' + cmd + ' (3101ms)',
  ];
  const filler = Array.from({ length: 80 }, (_, index) => `filler line ${index}`);
  const output = [...filler, ...rows, ...filler].join('\n');

  assert.deepEqual(fast.chainRows(output), [rows[0], rows[2]]);
  assert.deepEqual(fast.splitChainRows(output).rows, [rows[0], rows[2]]);
  assert.doesNotMatch(fast.splitChainRows(output).rest, /\[lint-parallel\] (?:FAIL|PRE-EXISTING) /);

  const { value: passed, out } = await captureStderr(() => fast.report({ name: fast.CHECK_PHASES.ctmLint, code: 1, killed: false, seconds: 1.5, output }));
  assert.equal(passed, false);
  assert.ok(out.includes(`[lint-parallel] FAIL ${cmd}`), 'the FAIL row that names WHICH entry failed survives the tail');
  assert.ok(out.includes('[lint-parallel] PRE-EXISTING node bin/other-lint.js'), 'a cleared entry is named too');
  assert.equal(out.split(`[lint-parallel] FAIL ${cmd}`).length - 1, 1, 'each row is printed exactly once');

 // A check killed at its deadline reports the same rows (the chain transcript is the only evidence).
  const killed = await captureStderr(() => fast.report({ name: fast.CHECK_PHASES.memdaLint, code: null, killed: true, signal: 'SIGTERM', seconds: 30, output }));
  assert.equal(killed.value, false);
  assert.ok(killed.out.includes(`[lint-parallel] FAIL ${cmd}`));
});

// The fixture lint a phase runs: one ` - <violation>` row per line of its findings file and exit 1
// when it has any -- the shape failureIdentity.violationLines reads, and the shape a phase that moves
// under the differential must have to be compared at all.
function phaseFixtureLint() {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const findings = fs.readFileSync(path.join(__dirname, 'findings.txt'), 'utf8').split('\\n').filter((row) => row.trim());",
    'for (const row of findings) process.stdout.write(`  - ${row}\\n`);',
    'process.exitCode = findings.length ? 1 : 0;',
    '',
  ].join('\n');
}

/**
 * Run the REAL differential in process, in the fixture, over one hosted phase check, with a PRIVATE
 * broker -- the shape tests/lint-differential.test.js uses. `wanted` is one script, so the broker's
 * first (floor) slot is admitted immediately and no host idleness is involved.
 */
async function runPhaseHost({ root, configPath, base }) {
  const brokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-phase-host-slots-'));
  const broker = new HostSlotBroker({
    dir: brokerDir,
    capacity: 4,
    owner: { pid: process.pid, ppid: process.ppid, worktree: root, phase: 'lint' },
  });
  const saved = { log: console.log, error: console.error, cwd: process.cwd() };
  const prior = { workers: process.env.LINT_PARALLEL_WORKERS, descriptor: process.env[DESCRIPTOR_ENV] };
  const lines = [];
  const errLines = [];
  let code;
  try {
    process.env.LINT_PARALLEL_WORKERS = '1';
    delete process.env[DESCRIPTOR_ENV];
    console.log = (...args) => { lines.push(args.join(' ')); };
    console.error = (...args) => { errLines.push(args.join(' ')); };
    process.chdir(root);
    await lintParallelMain(['--config', configPath, '--base', base], { createBroker: () => broker, runScriptImpl: runScript });
    code = process.exitCode;
  } finally {
    if (prior.workers === undefined) delete process.env.LINT_PARALLEL_WORKERS; else process.env.LINT_PARALLEL_WORKERS = prior.workers;
    if (prior.descriptor === undefined) delete process.env[DESCRIPTOR_ENV]; else process.env[DESCRIPTOR_ENV] = prior.descriptor;
    console.log = saved.log;
    console.error = saved.error;
    process.chdir(saved.cwd);
    process.exitCode = undefined;
    fs.rmSync(brokerDir, { recursive: true, force: true });
  }
  return { code, text: lines.join('\n'), err: errLines.join('\n') };
}

test('a phase hosted through lint-parallel --base is PRE-EXISTING on a base red, and FAILs on an introduced one', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fast-phase-host-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lint', 'phase-lint.js'), phaseFixtureLint());
  fs.writeFileSync(path.join(root, 'lint', 'findings.txt'), 'old.js:1: red on the base too\n');
  sh(root, ['git', 'init', '-q', '-b', 'main'], env);
  sh(root, ['git', 'config', 'user.email', 'fixture@example.com'], env);
  sh(root, ['git', 'config', 'user.name', 'Fixture'], env);
  sh(root, ['git', 'add', '-A', '.'], env);
  sh(root, ['git', 'commit', '-q', '--no-verify', '-m', 'base'], env);
  const base = sh(root, ['git', 'rev-parse', 'HEAD'], env).trim();

 // The host's own config spelling: the phase command, every IN-TREE token relative to the check's
 // cwd. Spelled absolutely, the differential's base run would re-read this tree and clear every
 // FAIL (a silent fail-open) -- that is what this test pins.
  const script = path.join(root, 'lint', 'phase-lint.js');
  const findings = path.join(root, 'lint', 'findings.txt');
  const configPath = path.join(root, 'phase-lint.config.json');
  const config = (entry) => fs.writeFileSync(configPath, `${JSON.stringify({ scripts: [entry] })}\n`);
  const hosted = [process.execPath, ...[script].map((token) => phases.relativeToCwd(token, root))];
  assert.deepEqual(hosted, [process.execPath, 'lint/phase-lint.js'], 'the host spells its entry relative to the cwd');
  config(hosted);

 // The same red in both trees: the differential clears it and the commit is not blocked.
  const preExisting = await runPhaseHost({ root, configPath, base });
  assert.equal(preExisting.code, 0, `a base red must not block: ${preExisting.text}\n${preExisting.err}`);
  assert.match(preExisting.text, /\[lint-parallel\] PRE-EXISTING .*lint\/phase-lint\.js \(1 line\(s\) also red on base /);
  assert.match(preExisting.text, /\[lint-parallel\] differential vs \w+: 1 pre-existing, 0 introduced/);

 // A red this commit introduces, beside the base's own: FAIL (exit 1), and only the introduced line
 // is reported -- the base line is not repeated.
  fs.writeFileSync(findings, 'old.js:1: red on the base too\nbrand.js:9: only this commit is red here\n');
  const introduced = await runPhaseHost({ root, configPath, base });
  assert.equal(introduced.code, 1, `an introduced red must block: ${introduced.text}`);
  assert.match(introduced.text, /\[lint-parallel\] FAIL .*lint\/phase-lint\.js/);
  assert.match(introduced.text, /^ {2}- brand\.js:9: only this commit is red here$/m);
  assert.doesNotMatch(introduced.text, /^ {2}- old\.js:1/m);

 // The absolute spelling proves the relativization is load-bearing: the base run re-reads this tree,
 // every head line looks pre-existing, and the introduced red above would be cleared (fail open).
  config([process.execPath, script]);
  const failOpen = await runPhaseHost({ root, configPath, base });
  assert.equal(failOpen.code, 0, 'the absolute spelling re-reads the head tree -- the reason the host relativizes');
  assert.match(failOpen.text, /\[lint-parallel\] PRE-EXISTING /);
});

// The column-0 sibling of `phaseFixtureLint`: one `<path>:<line>: <message>` finding per line of its
// findings file, at COLUMN 0 -- the shape tools/lint-model-facts.js and tools/lint-model-roles.js print,
// which `failureIdentity.violationLines` cannot see and which the generated config's
// `violationFormat: 'path-line'` opts the differential into reading.
function phasePathLineFixtureLint() {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const findings = fs.readFileSync(path.join(__dirname, 'findings.txt'), 'utf8').split('\\n').filter((row) => row.trim());",
    'for (const row of findings) process.stdout.write(`${row}\\n`);',
    'process.exitCode = findings.length ? 1 : 0;',
    '',
  ].join('\n');
}

test('a column-0 path:line lint hosted through the GENERATED config is PRE-EXISTING on a base red, and FAILs on an introduced one', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fast-phase-pathline-')));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-phase-pathline-cfg-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });
  const env = { ...sanitizedGitEnv(), GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
  fs.mkdirSync(path.join(root, BIN_DIR_NAME), { recursive: true });
 // A phase whose lint prints findings at column 0 as `<path>:<line>: <message>`.
  fs.writeFileSync(path.join(root, BIN_DIR_NAME, 'lint-model-facts.js'), phasePathLineFixtureLint());
  fs.writeFileSync(path.join(root, BIN_DIR_NAME, 'findings.txt'), 'fixture/a.js:3: red on the base too\n');
  sh(root, ['git', 'init', '-q', '-b', 'main'], env);
  sh(root, ['git', 'config', 'user.email', 'fixture@example.com'], env);
  sh(root, ['git', 'config', 'user.name', 'Fixture'], env);
  sh(root, ['git', 'add', '-A', '.'], env);
  sh(root, ['git', 'commit', '-q', '--no-verify', '-m', 'base'], env);
  const base = sh(root, ['git', 'rev-parse', 'HEAD'], env).trim();

 // The GENERATED config (tools/lib-precommit-phases.js#hostedPhaseCheck), not a hand-written one: the
 // phase's own command spelled relative to the check's cwd, and the opt-in column-0 reader.
  const checks = phases.buildLintPhaseChecks({ root, changedFiles: [`${BIN_DIR_NAME}/lint-model-facts.js`], node: process.execPath, base, configDir });
  assert.equal(checks.length, 1, `exactly the model-facts step is obliged: ${JSON.stringify(checks.map((c) => c.name))}`);
  const check = checks[0];
  assert.equal(check.name, 'model-facts-lint');
  const configPath = check.argv[check.argv.indexOf('--config') + 1];
  const written = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(written.violationFormat, 'path-line');
  assert.deepEqual(written.scripts[0], [process.execPath, `${BIN_DIR_NAME}/lint-model-facts.js`]);

 // The same column-0 red in both trees: the differential clears it and the commit is not blocked.
  const preExisting = await runPhaseHost({ root, configPath, base });
  assert.equal(preExisting.code, 0, `a base red must not block: ${preExisting.text}\n${preExisting.err}`);
  assert.match(preExisting.text, /\[lint-parallel\] PRE-EXISTING .*lint-model-facts\.js \(1 line\(s\) also red on base /);
  assert.match(preExisting.text, /\[lint-parallel\] differential vs \w+: 1 pre-existing, 0 introduced/);

 // A column-0 red this commit introduces, beside the base's own: FAIL (exit 1), and only the
 // introduced line is reported.
  fs.writeFileSync(path.join(root, BIN_DIR_NAME, 'findings.txt'), 'fixture/a.js:3: red on the base too\nfixture/b.js:9: only this commit is red here\n');
  const introduced = await runPhaseHost({ root, configPath, base });
  assert.equal(introduced.code, 1, `an introduced red must block: ${introduced.text}`);
  assert.match(introduced.text, /\[lint-parallel\] FAIL .*lint-model-facts\.js/);
  assert.match(introduced.text, /^ {2}- fixture\/b\.js:9: only this commit is red here$/m);
  assert.doesNotMatch(introduced.text, /^ {2}- fixture\/a\.js:3/m);
});

// ── A starved fast run (rc=3) is INCONCLUSIVE, a red one (rc=1) is a FAIL ─────────────────
//
// Taught tools/fast-precommit.js to read a phase whose exit status is the slot broker's
// ADMISSION_EXIT_CODE as INCONCLUSIVE (it judged nothing) and to return that distinct code. The
// shell hook used to collapse both back into "a fast pre-commit check failed above" — a false FAIL
// message that sent a session chasing a starved lint. The two tests below pin the hook's two branches;
// the runner-side reading they consume is pinned in the sibling suite
// tests/fast-precommit-admission.test.js (these tests need this file's hook fixture, so they stay here).

test('the fast hook (rc=3) blocks as INCONCLUSIVE, never as "a fast pre-commit check failed above"', (t) => {
  const { root, env } = makeHookFixture(t);
  stage(root, env, { 'marker.txt': 'starved\n', 'fast-mode': 'INCONCLUSIVE\n' });

  const result = runHook(root, env);

  assert.equal(result.status, 3, `the hook propagates the broker's distinct status: ${result.out}`);
  assert.match(result.out, /blocked: INCONCLUSIVE/);
  assert.match(result.out, /no test failed/);
  assert.doesNotMatch(result.out, /a fast pre-commit check failed above/, 'an admission expiry is not a content FAIL');
  assert.doesNotMatch(result.out, /\[pre-commit\] ok \(fast mode\)/);
});

test('the fast hook (rc=1) still blocks as a failed check with exit 1', (t) => {
  const { root, env } = makeHookFixture(t);
  stage(root, env, { 'marker.txt': 'red\n', 'fast-mode': 'RED\n' });

  const result = runHook(root, env);

  assert.equal(result.status, 1, result.out);
  assert.match(result.out, /blocked: a fast pre-commit check failed above/);
  assert.doesNotMatch(result.out, /blocked: INCONCLUSIVE/);
});
