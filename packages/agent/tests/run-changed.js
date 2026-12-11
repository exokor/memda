'use strict';

/**
 * test:changed runner.
 *
 * Runs only the test files affected by the current branch's diff
 * against main. Uses git to find changed files and matches them to:
 *   - Test files: any *.test.js whose path is in the changed set
 *   - Production files: a *.test.js with a matching basename, OR a
 *     *.test.js whose name contains the production file's stem
 *
 * Heuristics are intentionally loose — better to over-include than
 * under-include and miss a regression. Running only relevant tests
 * keeps feedback under 5s for typical PRs.
 *
 * Usage:
 *   node packages/agent/tests/run-changed.js           # diff vs main
 *   node packages/agent/tests/run-changed.js HEAD~3    # diff vs HEAD~3
 *
 * Mirrors OpenClaw's `pnpm check:changed` — Memda's lighter-weight
 * version since the suite is single-language and single-runner.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
// Named test-groups + the same
// slow-grouped-file exclusion rule as packages/ctm/bin/run-test-suite.js
// (fixes the measured 819s memda-changed phase).
const testGroupsLib = require(path.join(__dirname, '..', '..', '..', 'tools', 'lib-test-groups.js'));
// Reverse require/import graph, widens
// selection beyond the basename-stem heuristic below (see pickTestsForChanges).
const testImpactGraph = require(path.join(__dirname, '..', '..', '..', 'tools', 'test-impact-graph.js'));
const { loadExecutionPlan, plannedTestsForProject, mergePlannedTests } = require('../../../tools/test-plan-consumer.js');
// The tree's own layout, required rather than re-spelled (tools/lib-repo-layout.js#projectDirs): the
// OSS export moves packages/ctm/ -> packages/ctm/, packages/agent/ -> packages/agent/, packages/shared/ ->
// packages/shared/ and packages/installer/ -> packages/installer/ (the export's routing table). Every prefix
// below is DERIVED from that table, so no directory name is written here.

const ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '../..');
const LAYOUT_DIRS = require('../../../tools/lib-repo-layout.js').projectDirs(REPO_ROOT);
// The bin directory is the ONE graph root the layout table does not own. Its name comes from the
// resolver that owns it (`packages/shared/repo-root.js#BIN_DIR_CANDIDATES`) rather than a spelled literal or an
// inference through `testImpactGraph.DEFAULT_ROOTS`: this checkout names it `bin`, the OSS export
// renames it `tools`, and the SAME root policy is applied by other trees to their own scripts -- a
// tree whose release tooling lives under `release/` resolves its bin dir as plain `bin` (the same
// name), so the policy stays honest in each tree, and the graph skips a root a tree does not carry.
const { BIN_DIR_CANDIDATES } = require('@memda/shared/repo-root.js');
const BIN_DIRS = Object.freeze(BIN_DIR_CANDIDATES.filter((name) => typeof name === 'string' && name.length > 0));
const memdaProjectDir = LAYOUT_DIRS['memda'];
const SHARED_STORAGE_DIR = LAYOUT_DIRS['shared-storage'];
const CREATE_MEMDA_DIR = LAYOUT_DIRS['create-memda'];
// A file this tree keeps in packages/shared/ or bin/ lives in packages/shared/ or tools/ in the export.
const SHARED_OR_BIN_DIRS = [SHARED_STORAGE_DIR, ...BIN_DIRS].filter(Boolean);
const MEMDA_OR_SHARED_OR_BIN_DIRS = [memdaProjectDir, ...SHARED_OR_BIN_DIRS].filter(Boolean);
function underDir(file, dirs) {
  return dirs.some((dir) => file.startsWith(`${dir}/`));
}

// `create-memda` is a first-class lane of this repository's normal gate (the package phase runs
// `node --test tests/*.test.js tests-integration/*.test.js` with cwd = create-memda), so a change
// under it must be reachable by the graph this runner builds. Without the extra root the graph
// literally cannot see the package's test files, and a genuine JS change such as
// tools/check-public-runtime-closure.js looked unmapped. Its directory is the layout table's. The bin
// dir's own spellings are added from the resolver above, so the list carries `bin` as well as the
// `tools` the export's DEFAULT_ROOTS already names.
const CHANGED_RUNNER_GRAPH_ROOTS = Object.freeze([
  ...new Set([
    ...testImpactGraph.DEFAULT_ROOTS,
    ...BIN_DIRS,
    'tests',
    'tests-integration',
    ...(CREATE_MEMDA_DIR ? [CREATE_MEMDA_DIR] : []),
  ]),
]);
const SLOW_CHANGED_GROUP_THRESHOLD_MS = 60_000;
const CHANGED_EXCLUDED_GROUPS = Object.freeze(['spawns-server', 'real-timers']);

function parseChangedArgs(argv) {
  const parsed = { base: 'main', full: false, noCache: false, commitMode: false, planPath: null, gateInvocation: null };
  let hasBase = false;
  let sawGateInvocation = false;
  let gateInvocation = null;
  const planValue = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
      throw new Error('Expected a nonempty path after --plan.');
    }
    return value;
  };
  const gateInvocationValue = (value) => {
    if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--')) {
      throw new Error('Expected a nonempty path after --gate-invocation.');
    }
    if (sawGateInvocation && gateInvocation !== value) {
      throw new Error('Conflicting --gate-invocation values.');
    }
    sawGateInvocation = true;
    gateInvocation = value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--full') { parsed.full = true; continue; }
    if (value === '--no-cache') { parsed.noCache = true; continue; }
    if (value === '--commit-mode') { parsed.commitMode = true; continue; }
    if (value === '--plan') {
      parsed.planPath = planValue(argv[index + 1]);
      index += 1;
      continue;
    }
    if (value.startsWith('--plan=')) {
      parsed.planPath = planValue(value.slice('--plan='.length));
      continue;
    }
    if (value === '--gate-invocation') {
      gateInvocationValue(argv[index + 1]);
      index += 1;
      continue;
    }
    if (value.startsWith('--gate-invocation=')) {
      gateInvocationValue(value.slice('--gate-invocation='.length));
      continue;
    }
    if (value.startsWith('--')) throw new Error(`Unknown run-changed option: ${value}`);
    if (hasBase) throw new Error('run-changed accepts only one positional base ref');
    parsed.base = value;
    hasBase = true;
  }
  parsed.gateInvocation = gateInvocation;
  return parsed;
}

function testGroupsConfigPath() {
  return process.env.MEMDA_TEST_GROUPS_PATH
    ? path.resolve(ROOT, process.env.MEMDA_TEST_GROUPS_PATH)
    : path.join(ROOT, 'tests', 'test-groups.json');
}

function loadTimings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', '.timings.json'), 'utf8'));
  } catch {
    /* expected: no timings file yet -- nothing is provably slow. */
    return {};
  }
}

function runnerExitCode(result) {
  return result.error || result.signal || !Number.isInteger(result.status) ? 1 : result.status;
}

// files here are RELATIVE-TO-ROOT paths (see main()'s relSelected).
function excludeSlowGroupedFiles(files, { full = false, groupsConfig, timings, thresholdMs = SLOW_CHANGED_GROUP_THRESHOLD_MS, commitMode = false } = {}) {
  // Timings inform execution order in the adapter; they must never remove an
  // impacted test from coverage. Retain the legacy result shape for callers.
  return { kept: [...files], excluded: [] };
}

function git(args, { quiet = false } = {}) {
  const r = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  if (r.status !== 0) {
    if (!quiet) process.stderr.write(`git ${args.join(' ')} failed: ${r.stderr || ''}\n`);
    return '';
  }
  return r.stdout || '';
}

function gateEvidencePreflightError() {
  const error = new Error('gate invocation preflight is invalid');
  error.code = 'TEST_GATE_EVIDENCE_INVALID';
  error.exitCode = 3;
  return error;
}

/** Resolve a base ref like 'main', 'HEAD~3'. Falls back to HEAD~1 if base doesn't exist. */
function resolveBase(ref) {
  const r = spawnSync('git', ['rev-parse', '--verify', ref], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (r.status === 0) return ref;
  process.stderr.write(`[run-changed] base ref '${ref}' not found, falling back to HEAD~1\n`);
  return 'HEAD~1';
}

function listChangedFiles(base) {
  const tracked = git(['diff', '--name-only', `${base}...HEAD`]);
  const untracked = git(['ls-files', '--others', '--exclude-standard']);
  const unstaged = git(['diff', '--name-only', 'HEAD']);
  const all = [
    ...tracked.split('\n'),
    ...untracked.split('\n'),
    ...unstaged.split('\n'),
  ].filter(Boolean);
  // Dedup
  return [...new Set(all)];
}

function collectTestFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTestFiles(full, out);
    else if (entry.name.endsWith('.test.js')) out.push(full);
  }
}

function listAllTestFiles() {
  const out = [];
  // Tiering migration moved integration/e2e files out of tests/ (and
  // retired the legacy test/{eval,evaluation,llm,training} dirs) into
  // same-depth sibling dirs tests-integration/ and tests-e2e/.
  collectTestFiles(path.join(ROOT, 'tests'), out);
  collectTestFiles(path.join(ROOT, 'tests-integration'), out);
  collectTestFiles(path.join(ROOT, 'tests-e2e'), out);
  return out;
}

// The opt-in tests-slow/ tier, recursive. Deliberately NOT part of
// listAllTestFiles(): graph/stem/legacy selection stay slow-free. It is included only
// in the discovery set handed to plannedTestsForProject, so a `packages/agent/tests-slow...`
// plan row is projected instead of rejected as undiscovered.
function listSlowTestFiles() {
  const out = [];
  collectTestFiles(path.join(ROOT, 'tests-slow'), out);
  return out.sort();
}

function pickTestsForChanges(changed, allTests) {
  // Filter to this project's own directory (the layout table's, never a literal: the export
  // keeps packages/agent/ at packages/agent/).
  const memdaPrefix = `${memdaProjectDir}/`;
  const wallChanges = changed
    .filter((f) => f.startsWith(memdaPrefix))
    .map((f) => f.slice(memdaPrefix.length));

  if (wallChanges.length === 0) return [];

  const selected = new Set();

  for (const rel of wallChanges) {
    // Direct hit: the changed file itself is a test. Find it in
    // allTests by suffix match so this works against any allTests list.
    if (rel.endsWith('.test.js')) {
      const target = allTests.find((t) => t.endsWith('/' + rel.replace(/^tests\//, 'tests/').replace(/^test\//, 'test/')) || t.endsWith(rel.split('/').slice(-1)[0]));
      if (target) selected.add(target);
      continue;
    }

    // Production file: match by basename stem
    const base = path.basename(rel, '.js');
    if (!base) continue;

    for (const testPath of allTests) {
      const testBase = path.basename(testPath, '.test.js');
      // Heuristic 1: exact match (e.g. brain.js → brain.test.js)
      if (testBase === base) selected.add(testPath);
      // Heuristic 2: test name CONTAINS the prod stem (e.g. context-builder
      // → context-builder.test.js OR test files that test multiple modules)
      else if (testBase.includes(base) && base.length >= 3) selected.add(testPath);
      // Heuristic 3: when the changed file is a registry/manifest, sweep
      // all *registry* + *manifest* tests to catch transitive impacts
      else if (
        (rel.includes('registry') && testBase.includes('registry')) ||
        (rel.includes('manifest') && testBase.includes('manifest')) ||
        (rel.includes('routing') && testBase.includes('routing'))
      ) {
        selected.add(testPath);
      }
    }
  }

  // ALWAYS include the boundary tests — they're the cheapest insurance
  // against structural regressions.
  for (const t of allTests) {
    if (t.includes('architecture-boundaries.test.js')) selected.add(t);
    if (t.includes('json-stdout-boundary.test.js')) selected.add(t);
  }

  return [...selected];
}

// packages/shared/{tests,storage/tests}/*.test.js -- the `shared` phase's own test
// dirs, not covered by discoverTestFiles(ctm|memda). Repo-root-relative
// posix paths, matching the graph's/otherLaneTests' shape.
function listSharedTests(rootDir) {
  const dirs = SHARED_STORAGE_DIR ? [`${SHARED_STORAGE_DIR}/tests`, `${SHARED_STORAGE_DIR}/storage/tests`] : [];
  const out = [];
  for (const rel of dirs) {
    const dir = path.join(rootDir, ...rel.split('/'));
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      /* expected: dir doesn't exist (e.g. packages/shared/storage/tests not yet created) */
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.test.js')) out.push(`${rel}/${entry.name}`);
    }
  }
  return out;
}

function listRootTests(rootDir) {
  return testImpactGraph.listRootFiles(rootDir, ['tests', 'tests-integration'])
    .map((file) => file.relPath)
    .filter((file) => file.endsWith('.test.js') && !file.startsWith('tests/fixtures/'));
}

// packages/installer/{tests,tests-integration}/*.test.js -- exactly the DIRECT regular files the package
// lane runs. That lane is ONE command whose argument list is two globs, run with cwd =
// create-memda: `node --test tests/*.test.js tests-integration/*.test.js` (the create-memda-unit
// phase in tools/test-gate.sh, and packages/installer/package.json's own `npm test`). Both roots therefore
// belong to this inventory; neither may be described as unit-only.
//
// Per root: no nested directory globs (a fixture tree, an e2e subtree or a slow subtree is not part
// of that command and is not claimed here), a directory whose name merely ends in `.test.js` is not
// a test file, and a DOT file is not claimed either: bash's default pathname expansion does not
// match a leading dot, so `.hidden.test.js` is not run by either glob and must not appear in this
// inventory. Repo-root-relative posix paths, sorted globally across both roots.
//
// This is only the "which other lane already runs this" inventory consulted by the zero-selection
// check. Coverage itself is still established by the real require graph reach (see
// CHANGED_RUNNER_GRAPH_ROOTS); the list is never used as filename-prefix membership on its own.
//
// A missing directory is an empty inventory for THAT root only -- the package may not exist at all
// in a sparse checkout, and a partial checkout may have materialised just one of the two dirs,
// which must still be reported. Any other read error propagates: an unreadable inventory must fail
// the gate, not silently look empty.
const CREATE_MEMDA_TEST_DIRS = Object.freeze(CREATE_MEMDA_DIR ? [`${CREATE_MEMDA_DIR}/tests`, `${CREATE_MEMDA_DIR}/tests-integration`] : []);

function listCreateMemdaTests(rootDir) {
  const files = [];
  for (const rel of CREATE_MEMDA_TEST_DIRS) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(rootDir, ...rel.split('/')), { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.test.js')) {
        files.push(`${rel}/${entry.name}`);
      }
    }
  }
  return files.sort();
}

// A changed packages/shared/ or bin/ file is excluded from the "zero selection for a
// JS change" failure when the repo's require graph shows it's already
// covered by another lane's tests (ctm-changed, ctm-unit, or the shared
// phase). packages/agent/ changes never get this courtesy -- only files this
// project's graph can't claim as exclusively its own do.
function unselectedJsChanges(changed, { graph, otherLaneTests }) {
  const coveredElsewhere = new Set(
    changed.filter((f) => underDir(f, SHARED_OR_BIN_DIRS)
      && graph && testImpactGraph.selectTests(graph, [f], { tests: otherLaneTests }).selected.size > 0)
  );
  const jsChanged = changed.filter((f) => /\.(js|mjs|cjs)$/.test(f) && underDir(f, MEMDA_OR_SHARED_OR_BIN_DIRS) && !coveredElsewhere.has(f));
  return { jsChanged, coveredElsewhere: [...coveredElsewhere] };
}

function projectRelativeTests(files, { root = ROOT, pathImpl = path } = {}) {
  return files.map((file) => pathImpl.relative(root, file).split(pathImpl.sep).join('/'));
}

function main(argv = process.argv.slice(2)) {
  const parsed = parseChangedArgs(argv);
  const planPath = parsed.planPath === null ? null : path.resolve(parsed.planPath);
  const gateInvocation = parsed.gateInvocation === null ? null : path.resolve(parsed.gateInvocation);
  let executionPlan = null;
  if (planPath !== null) {
    try {
      executionPlan = loadExecutionPlan(planPath);
    } catch (error) {
      if (gateInvocation !== null) throw gateEvidencePreflightError();
      throw error;
    }
  }
  const base = resolveBase(parsed.base);
  const changed = listChangedFiles(base);
  const allTests = listAllTestFiles();
  const relativeAllTests = projectRelativeTests(allTests);
  // Only the plan projection sees the opt-in tier; pickTestsForChanges and
  // the graph below keep the slow-free `allTests`/`relativeAllTests`.
  const projectedAllTests = projectRelativeTests([...allTests, ...listSlowTestFiles()]);
  const legacySelected = projectRelativeTests(pickTestsForChanges(changed, allTests));
  // Widen selection to the graph's transitive reverse-require closure.
  // graph/tests are repo-root-relative; allTests/legacySelected are memda-relative.
  // A malformed/stale tests/dynamic-requires.json
  // must never crash --changed; fall back to selecting every file in this
  // runner's scope (tools/test-plan.js's same fail-closed contract).
  let graphSelected;
  let unmapped = [];
  // graph stays null when declared sites are invalid (fail-closed branch below);
  // unselectedJsChanges treats a null graph as "cannot prove coverage elsewhere".
  let graph = null;
  try {
    ({ graph } = testImpactGraph.loadOrBuildGraph(REPO_ROOT, { roots: CHANGED_RUNNER_GRAPH_ROOTS }));
    const graphTestArg = relativeAllTests.map((file) => `packages/agent/${file}`);
    const graphHits = testImpactGraph.selectTests(graph, changed, { tests: graphTestArg });
    unmapped = graphHits.unmapped;
    graphSelected = [...graphHits.selected].map((f) => (f.startsWith(`${memdaProjectDir}/`) ? f.slice(memdaProjectDir.length + 1) : f));
  } catch (err) {
    if (err.code !== 'DECLARED_SITES_INVALID') throw err;
    process.stderr.write(`[run-changed] declared sites invalid: ${err.message} — selecting every file\n`);
    graphSelected = [...relativeAllTests];
  }
  let plannedSelected;
  try {
    plannedSelected = plannedTestsForProject(executionPlan, {
      project: 'memda',
      projectDir: memdaProjectDir,
      allTests: projectedAllTests,
    });
  } catch (error) {
    if (gateInvocation !== null) throw gateEvidencePreflightError();
    throw error;
  }
  const combined = mergePlannedTests({ legacyFiles: [...legacySelected, ...graphSelected], plannedFiles: plannedSelected });

  const groupsConfig = testGroupsLib.loadTestGroups(testGroupsConfigPath(), ROOT);
  const timings = loadTimings();
  const { kept: keptAll, excluded } = excludeSlowGroupedFiles(combined.selected, { full: parsed.full, groupsConfig, timings, commitMode: parsed.commitMode });
  // Review: under --commit the memda-unit lane already ran every tests/ file;
  // re-selecting them here is duplicate work (hub files like brain.js fan out into
  // hundreds of unit files).
  const partitioned = mergePlannedTests({ legacyFiles: keptAll, plannedFiles: [], commitMode: parsed.commitMode });
  const unitCovered = partitioned.unitCovered;
  const relSelected = partitioned.selected;
  process.stdout.write(`[changed] graph:${graphSelected.length} stem:${legacySelected.length} new-tests:0 unmapped:${unmapped.length} excluded-slow:${excluded.length} unit-covered:${unitCovered.length} -> running ${relSelected.length}\n`);
  for (const e of excluded) process.stdout.write(`  - excluded (slow) ${e.file} (${e.durationMs}ms, group ${e.groups.join('+')})\n`);

  if (!relSelected.length) {
    // Only files THIS project's graph can map count -- a CTM-only edit is
    // ctm-changed's business, not a Memda zero-selection. A shared/bin
    // change already covered by another lane's tests (ctm, or the shared
    // phase itself) is that lane's business too.
    const otherLaneTests = [
      ...testImpactGraph.discoverTestFiles(REPO_ROOT, 'ctm'),
      ...listSharedTests(REPO_ROOT),
      ...listRootTests(REPO_ROOT),
      ...listCreateMemdaTests(REPO_ROOT),
    ];
    const { jsChanged, coveredElsewhere } = unselectedJsChanges(changed.filter((f) => fs.existsSync(path.join(REPO_ROOT, f))), { graph, otherLaneTests });
    if (coveredElsewhere.length) {
      process.stdout.write(`[changed] shared/bin change covered by another lane: ${coveredElsewhere.join(', ')}\n`);
    }
    if (jsChanged.length && !unitCovered.length) {
      process.stderr.write(`[changed] zero selection for a JS change -- ${jsChanged.join(', ')}\n`);
      process.exit(1);
    }
    process.stdout.write(`[run-changed] No test files match the ${changed.length} changed files vs ${base}.\n`);
    if (gateInvocation !== null) {
      const tree = git(['rev-parse', 'HEAD^{tree}'], { quiet: true }).trim();
      const { completeEmptyGateInvocation } = require('../../../tools/test-gate-coverage.js');
      completeEmptyGateInvocation(gateInvocation, {
        repoRoot: REPO_ROOT,
        projectRoot: ROOT,
        tree,
        planPath,
      });
    }
    process.exit(0);
  }

  // Hand over to run-hermetic so we keep the API-key scrub + tmp-home isolation
  const runner = path.join(ROOT, 'tests', 'run-hermetic.js');
  const r = spawnSync('node', [runner, ...relSelected,
    ...(planPath ? ['--plan', planPath] : []),
    ...(gateInvocation !== null ? ['--gate-invocation', gateInvocation] : []),
    ...(parsed.noCache ? ['--no-cache'] : [])], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  process.exit(runnerExitCode(r));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    if (error?.code === 'TEST_GATE_EVIDENCE_INVALID') {
      process.stderr.write('[run-changed] gate evidence invalid\n');
      process.exit(3);
    }
    throw error;
  }
}

module.exports = {
  listChangedFiles,
  listAllTestFiles,
  listSlowTestFiles,
  pickTestsForChanges,
  resolveBase,
  excludeSlowGroupedFiles,
  SLOW_CHANGED_GROUP_THRESHOLD_MS,
  CHANGED_EXCLUDED_GROUPS,
  testGroupsConfigPath,
  listSharedTests,
  listRootTests,
  listCreateMemdaTests,
  unselectedJsChanges,
  CHANGED_RUNNER_GRAPH_ROOTS,
  runnerExitCode,
  parseChangedArgs,
  projectRelativeTests,
};
