'use strict';
// Pin: a change to a lint script must select that lint's own contract test in the commit-gate
// plan.
//
// The root "lint contract" tests are the tests whose subject is a lint script: they run the
// script as a child process (spawnSync/execFileSync) rather than require()ing it, because the
// contract they check is the script's exit status and diagnostics. The planner selects root
// tests from the impact graph, so the lint -> contract-test relation has to exist in the graph
// as an exec reference (`tools/test-impact-graph.js#walkRequires`, `EXEC_SPEC_SHAPE`) or as a
// declared input (`// @test-inputs:` header, tests/test-contracts.json).
//
// Why this test exists: the exec-reference rule only sees a specifier that spells `tools/<name>.js`
// or `tools/<name>.js`. Two spellings of "run this repo's lint" escape it --
//   * the repo's bin-directory resolver: `binScript('<name>.js', __dirname)`
//     (packages/shared/repo-root.js; adopted for repo-root joins and used by the layout
//     literal and repo-root-join contracts),
//   * an inline nested path call: `path.join(path.resolve(__dirname, '..'), 'bin', '<name>.js')`
//     (`resolveSpecNode` returns null when the call's base is itself a CallExpression).
// A lint declared either way has no edge from itself to its contract test, so the test is
// `not-impacted` in the commit-gate plan, the gate finds no Node obligation for the change, and
// the contract test runs only in the `--full` root-full phase -- after landing. That is the
// regression this test pins: it asserts the property for EVERY lint that has a contract test.
//
// The change set is injected through the planner's own git seam, so this test is a real planner
// run over the real impact graph for a real one-file change: no scratch checkout, no commit and
// no dirty worktree.

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
// The bin directory's name is the export's to choose, so it comes from the resolver and is never
// spelled here (tools/repo-root-join-lint.js, tools/layout-literal-lint.js).
const { binDirName, resolveBinDir } = require('../packages/shared/repo-root');

const ROOT = path.resolve(__dirname, '..');
const BIN = binDirName(__dirname, { root: ROOT });

// --- the change seam ------------------------------------------------------------------------
// `--commit` plans with base=HEAD, mode=worktree (tools/test-gate.sh:1941/2014). In that mode
// tools/test-plan.js#changedFiles learns the whole change set from exactly two git calls:
//   git diff --name-status -z HEAD                  (the change itself)
//   git ls-files --others --exclude-standard -z     (untracked additions)
// Answering those two from a synthetic list is the entire seam. The graph's own inventory call
// (`git ls-files --cached --others --exclude-standard --stage -z -- <roots>`,
// tools/test-impact-graph.js:119) must keep reaching real git, so it is excluded by `--stage`.
const realSpawnSync = cp.spawnSync;
let syntheticChange = null;
function emptyRun() { return { pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: 0, signal: null }; }
cp.spawnSync = function planChangeSeam(command, args, options) {
  if (command === 'git' && Array.isArray(args)) {
    if (args[0] === 'diff' && args[1] === '--name-status') {
      return { ...emptyRun(), stdout: Buffer.from(syntheticChange === null ? '' : `A\0${syntheticChange}\0`) };
    }
    if (args[0] === 'ls-files' && args.includes('--others') && !args.includes('--stage')) return emptyRun();
  }
  return realSpawnSync.call(this, command, args, options);
};
// Both modules destructure node:child_process#spawnSync at load time, so they must be required
// while the seam is installed. The global is restored immediately afterwards: nothing outside
// these two modules may observe it.
const { buildPlan } = require('../tools/test-plan.js');
const { requiredPlanFiles } = require('../tools/test-plan-consumer.js');
cp.spawnSync = realSpawnSync;

// --- one graph per process -------------------------------------------------------------------
// Every plan below is over the same unchanged tree: the synthetic change only answers the diff
// call, it never edits a file. So the impact graph `buildPlan` loads is the same object for every
// lint, and rebuilding it per plan put this file past the verifier's 300s
// per-file kill on a loaded box. The first build is a real
// `loadOrBuildGraph` over the real tree; later plans reuse that result. `buildPlan` calls it
// through the module object (tools/test-plan.js `graphLib.loadOrBuildGraph`), so the memo is
// installed on that export only while a plan runs.
const graphLib = require('../tools/test-impact-graph.js');
const realLoadOrBuildGraph = graphLib.loadOrBuildGraph;
const graphMemo = new Map();
function memoLoadOrBuildGraph(rootDir, options = {}) {
  const key = JSON.stringify([rootDir, options]);
  if (!graphMemo.has(key)) graphMemo.set(key, realLoadOrBuildGraph(rootDir, options));
  return graphMemo.get(key);
}

function planFor(lint) {
  syntheticChange = lint;
  graphLib.loadOrBuildGraph = memoLoadOrBuildGraph;
  try { return buildPlan({ root: ROOT, base: 'HEAD', mode: 'worktree' }); }
  finally { syntheticChange = null; graphLib.loadOrBuildGraph = realLoadOrBuildGraph; }
}

// --- which lints have a contract test --------------------------------------------------------
// Derived, not listed: a lint `<name>.js` in tools/ whose contract test is the root test named
// after it, in either root test directory. A lint with no test of that name simply has no
// contract test here and is skipped.
function conventionPairs() {
  const pairs = [];
  for (const entry of fs.readdirSync(resolveBinDir(__dirname, { root: ROOT }), { withFileTypes: true })) {
    if (!entry.isFile() || !/lint[A-Za-z0-9_-]*\.js$/.test(entry.name)) continue;
    const stem = entry.name.replace(/\.js$/, '');
    for (const dir of ['tests', 'tests-integration']) {
      const candidate = `${dir}/${stem}.test.js`;
      if (fs.existsSync(path.join(ROOT, candidate))) pairs.push({ lint: `${BIN}/${entry.name}`, testFile: candidate });
    }
  }
  return pairs;
}
// The contracts whose test name does not match the script it exercises. Each one is here because
// the test's subject is that lint -- verified by the require()/spawn site named in the comment --
// and cannot be derived from the file name.
const ALIAS_PAIRS = [
  { lint: `${BIN}/dependency-lint.js`, testFile: 'tests-integration/dependency-lint-scanner.test.js' },
  // tests/test-hygiene-lint.test.js requires the dynamic-require lint and shells it out.
  { lint: `${BIN}/dynamic-require-lint.js`, testFile: 'tests/test-hygiene-lint.test.js' },
  // tests/lint-model-roles-plugin-allowlists.test.js requires tools/lint-model-roles.js.
  { lint: `${BIN}/lint-model-roles.js`, testFile: 'tests/lint-model-roles-plugin-allowlists.test.js' },
  // the export lint-chain test drives the export lint chain.
  { lint: `${BIN}/export/lib/lint-chain.js`, testFile: 'tests/export-lint-chain.test.js' },
];

function contractPairs() {
  const byKey = new Map();
  for (const pair of [...conventionPairs(), ...ALIAS_PAIRS]) {
    if (!fs.existsSync(path.join(ROOT, pair.testFile))) continue;
    byKey.set(`${pair.lint}\0${pair.testFile}`, pair);
  }
  return [...byKey.values()].sort((a, b) => (a.lint + a.testFile).localeCompare(b.lint + b.testFile));
}

test('the pair table is not vacuous', () => {
  const pairs = contractPairs();
  // A floor, not a census: the OSS export carries 18 of tools' 20+ pairs (its export-engine and
  // personal-routed contract tests are not exported), so the floor holds in both trees and still
  // fails if discovery collapses.
  assert.ok(pairs.length >= 15, `expected the root lint contracts to be discovered, found ${pairs.length}: ${JSON.stringify(pairs)}`);
});

test('a change to a lint selects that lint\'s contract test in the commit-gate plan', () => {
  const pairs = contractPairs();
  const plans = new Map();
  const failures = [];
  const table = [];
  for (const { lint, testFile } of pairs) {
    if (!plans.has(lint)) plans.set(lint, planFor(lint));
    const plan = plans.get(lint);
    const row = plan.dispositions.find((candidate) => candidate.file === testFile);
    const required = new Set(requiredPlanFiles(plan)).has(testFile);
    table.push(`${lint} -> ${testFile}: ${row ? row.disposition : 'absent from plan'}${required ? ' (required)' : ''}`);
    // `run` is the selection itself. `scheduled-broad-lane` and the component fallback are the
    // planner's uncertainty escapes: they also make the gate run the file, but they mean "we
    // could not tell", which is exactly what this pin exists to prevent for a lint's own test.
    if (!row || row.disposition !== 'run') {
      failures.push(`${lint} -> ${testFile}: ${row ? row.disposition : 'absent from plan'}`
        + ` (reasons: ${JSON.stringify(row ? row.reasons : [])})`);
    }
  }
  assert.deepEqual(failures, [], `a change to a lint did not select its contract test:\n  ${failures.join('\n  ')}\n\nobserved:\n  ${table.join('\n  ')}`);
});
