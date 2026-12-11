#!/usr/bin/env node
'use strict';

// Arm the parent-death watchdog
// as the FIRST thing this runner does, before any heavy require/work -- see
// tools/lib-test-parent-watchdog.js for the incident this closes.
require('../../../tools/lib-test-parent-watchdog.js').installParentDeathWatchdog({ label: 'ctm-test-suite' });

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TEST_ROOT = path.join(ROOT, 'tests');
// Tier roots are same-depth sibling dirs, not tests/unit/ — an
// integration/e2e file's own `require('../lib/x')`-style paths keep resolving
// unchanged because it stays exactly as deep under its new root as it was
// under tests/. tests/helpers, tests/fixtures, tests/baselines stay put; they
// are shared and referenced from all three tiers as `../tests/<name>/...`.
// The unit tier root is env-overridable, the same
// pattern the dependency preflight uses (preflightRootDir below) -- a meta-test
// points this at an empty scratch directory to prove the gate refuses to read an
// empty tier as a silent pass.
function unitTierRoot(env = process.env) {
  return env.CTM_TEST_UNIT_ROOT_OVERRIDE
    ? path.resolve(ROOT, env.CTM_TEST_UNIT_ROOT_OVERRIDE)
    : TEST_ROOT;
}

const TIER_ROOTS = Object.freeze({
  get unit() { return unitTierRoot(); },
  integration: path.join(ROOT, 'tests-integration'),
  e2e: path.join(ROOT, 'tests-e2e'),
  slow: path.join(ROOT, 'tests-slow'),
});
const TIMINGS_PATH = path.join(TEST_ROOT, '.timings.json');
const MAX_TEST_CONCURRENCY = 4_294_967_295;
const envFlags = require('../lib/env-flags');
// Engines/ABI preflight, shared with memda's runner (tools/lib-engines-preflight.js).
// These five are literal (were require(path.join(ROOT, '..', 'bin', <name>)),
// invisible to the require graph -- ROOT === packages/ctm/, same resolved file).
const enginesPreflightLib = require('../../../tools/lib-engines-preflight.js');
// The ONE shared child-env builder (tools/lib-test-env.js).
const testEnvLib = require('../../../tools/lib-test-env.js');
const ctmGate = require('../../../tools/test-ctm-gate-context.js');
// Named test-groups with concurrency caps (tests/test-groups.json).
const testGroupsLib = require('../../../tools/lib-test-groups.js');
const testRunnerAdapter = require('../../../tools/test-runner-adapter.js');
const quarantineLib = require('../../../tools/quarantine-lib.js');
const { parseCliArgs } = require('./test-cli-args');
const runFirst = require('./run-first-file'); // --run-first-file parse/normalize helpers
// Reverse require/import graph, widens --changed selection.
const testImpactGraph = require('../../../tools/test-impact-graph.js');
// The /tmp/.git incident: the shared temp dir is host state. A marker (`.git`,
// `.hg`, `.svn`, `package.json`, `.ctm.json`) that appears in it -- or in its parent --
// during the run fails the run, after the summary, naming the path (tools/tmp-leak-guard.js).
// It is never deleted: the operator decides.
const tmpLeakGuard = require('../../../tools/tmp-leak-guard.js');

function testGroupsConfigPath(env = process.env) {
  return env.CTM_TEST_GROUPS_PATH
    ? path.resolve(ROOT, env.CTM_TEST_GROUPS_PATH)
    : path.join(ROOT, 'tests', 'test-groups.json');
}

// Hermetic tmp root: BEFORE anything in this process
// reads os.tmpdir() for host-shared state (the slot broker, the broker context, the
// impact-graph/test-plan caches), remember the HOST tmpdir, reap roots left by runs
// whose exit hook never ran (SIGKILL), and re-point this process -- and, by
// inheritance, every child it spawns -- at one short per-run root.
const HERMETIC_TMP_ROOT = testEnvLib.adoptRunTmpRoot().root;
process.once('exit', () => {
  try { fs.rmSync(HERMETIC_TMP_ROOT, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup on exit */ }
});

// Dependency preflight: a missing native/heavy dep makes every spawned test file
// crash at require-time with the SAME buried MODULE_NOT_FOUND stack trace, once per
// file across the whole suite. Checking these up front turns hundreds of identical
// crashes into one clear message before any child process is spawned.
const PREFLIGHT_DEPENDENCIES = Object.freeze([
  'better-sqlite3',
  '@xterm/headless',
  'node-pty',
]);

function checkPreflightDependencies(rootDir = ROOT, deps = PREFLIGHT_DEPENDENCIES) {
  const missing = [];
  for (const dep of deps) {
    try {
      require.resolve(dep, { paths: [rootDir] });
    } catch {
      /* expected: require.resolve throws MODULE_NOT_FOUND for an uninstalled dep --
         that IS the signal this function exists to detect, not an error to propagate. */
      missing.push(dep);
    }
  }
  return missing;
}

// env aliased (not `process.env.CTM_...` inline) so the flag-read ratchet lint --
// which greps for that literal text -- doesn't need a baseline entry for a test-only
// override that exists purely so this preflight is exercisable at the spawn level
// without touching the real project's node_modules.
function preflightRootDir(env = process.env) {
  return env.CTM_TEST_PREFLIGHT_ROOT || ROOT;
}

function runPreflightCheck(rootDir = preflightRootDir(), deps = PREFLIGHT_DEPENDENCIES) {
  // ABI check FIRST, before the dependency-resolution check
  // below and before anything is spawned -- a wrong-ABI node is the precondition for
  // the better-sqlite3 auto-rebuild incident this closes.
  const engines = enginesPreflightLib.runEnginesPreflight({ repoRoot: path.join(ROOT, '../..') });
  if (!engines.ok) {
    console.error(engines.message);
    return false;
  }
  const missing = checkPreflightDependencies(rootDir, deps);
  if (!missing.length) return true;
  console.error(`[test-suite] missing dependencies: ${missing.join(', ')}`);
  console.error(`[test-suite] fix: run "npm install" in ${rootDir}`);
  return false;
}

// Per-file `--test-timeout`, node's per-test abort signal (siblings
// keep running). TIER-DERIVED (tools/lib-test-env.js TIER_FILE_TIMEOUT_MS: unit 60s /
// integration 300s / e2e 900s); CTM_TEST_FILE_TIMEOUT_MS is an OVERRIDE only.
function resolveFileTimeoutMs(relFile) {
  return testEnvLib.fileTimeoutMsFor(relFile, { env: process.env, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' });
}

// `--test-timeout` is node's own PER-TEST abort signal -- it only interrupts a
// test that is actually yielding to the event loop (an async op, a timer). A test
// body that spins synchronously (`while(true){}`) never yields, so the abort signal
// is never observed and the process just runs forever. That is the exact historical
// incident this repair targets (see the isolated-capture comment below). This process-level ceiling is the
// backstop for a MULTI-file core group -- one wedged file still burns the whole
// group's budget, so on expiry we can only report the GROUP as killed, not which
// file did it; a human reruns files individually (or via --changed) to attribute it.
function resolvePhaseTimeoutMs() {
  return envFlags.intFlag('CTM_TEST_SUITE_PHASE_TIMEOUT_MS', 5_400_000);
}

// Per-file wall-clock, merge-updated into
// tests/.timings.json (atomic write). EVERY file -- core group or isolated -- now
// gets its own async single-file spawn (see runCoreFilesConcurrently /
// runCapturingSync above), so every entry is an exact per-file duration; the old
// "a core group stamps its own total on every member" interim behavior is gone.
function loadTimings(timingsPath = TIMINGS_PATH) {
  try {
    return JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
  } catch {
    /* expected: no prior timings file, or it is corrupt/absent -- start fresh rather
       than fail a test run over a stale cache artifact. */
    return {};
  }
}

function recordGroupTiming(map, files, durationMs) {
  const finishedAt = new Date().toISOString();
  for (const file of files) map[file] = { durationMs, finishedAt };
  return map;
}

// Drops entries naming a file that no longer exists on disk --
// e.g. moved from tests/ to tests-integration/ during the tier migration. Only
// EXISTENCE is checked (not "was this file part of the current run"), so a valid
// entry for a file the current invocation didn't happen to touch (a --tier
// unit run leaving tests-integration/ entries alone) is never pruned.
function pruneMissingFileTimings(map, rootDir = ROOT) {
  const pruned = {};
  for (const [file, entry] of Object.entries(map)) {
    const abs = path.isAbsolute(file) ? file : path.join(rootDir, file);
    if (fs.existsSync(abs)) pruned[file] = entry;
  }
  return pruned;
}

function writeTimingsAtomic(map, timingsPath = TIMINGS_PATH, rootDir = ROOT) {
  const pruned = pruneMissingFileTimings(map, rootDir);
  const tmp = `${timingsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pruned, null, 2));
  fs.renameSync(tmp, timingsPath);
}

function printSlowestTimings(map, limit = 15, sinceIso = null) { // sinceIso = this run only
  const rows = Object.entries(map)
    .filter(([, e]) => !sinceIso || (e.finishedAt && e.finishedAt >= sinceIso))
    .sort((a, b) => b[1].durationMs - a[1].durationMs).slice(0, limit);
  if (!rows.length) return;
  console.log(`\n[test-suite] slowest ${rows.length} file(s) (this run):`);
  for (const [file, entry] of rows) {
    console.log(`  ${String(entry.durationMs).padStart(7)}ms  ${file}`);
  }
}

// A per-run tmp path for lib/park-journal.js so a test
// that forgets its own explicit filePath/journalPath override still lands off the user's real
// ~/.memda/logs/ctm-park-journal.jsonl -- closed by default, not opt-in per test file. One
// directory shared by every child process in this run; each process appends its own lines and
// the whole thing is discarded with the run, never read back.
// Both dirs live under HERMETIC_TMP_ROOT (the run's own root, removed by
// the exit hook above) rather than directly under os.tmpdir(), so a killed runner cannot leave
// a top-level ctm-park-journal-run-*/ctm-restart-ledger-run-* entry behind.
const PARK_JOURNAL_TEST_DIR = fs.mkdtempSync(path.join(HERMETIC_TMP_ROOT, 'ctm-park-journal-run-'));
const PARK_JOURNAL_TEST_PATH = path.join(PARK_JOURNAL_TEST_DIR, 'ctm-park-journal.jsonl');

// Attributable restarts: same closed-by-default rationale as
// PARK_JOURNAL_TEST_PATH above -- a test that shells out to bin/restart-ctm.sh (or calls
// lib/restart-ledger.js) without its own explicit filePath override must never land in the
// user's REAL ~/.memda/logs/restart-ledger.jsonl.
const RESTART_LEDGER_TEST_DIR = fs.mkdtempSync(path.join(HERMETIC_TMP_ROOT, 'ctm-restart-ledger-run-'));
const RESTART_LEDGER_TEST_PATH = path.join(RESTART_LEDGER_TEST_DIR, 'restart-ledger.jsonl');


function discoverTestFiles(dir = TEST_ROOT) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...discoverTestFiles(absolute));
    else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      found.push(path.relative(ROOT, absolute).split(path.sep).join('/'));
    }
  }
  return found.sort();
}

// The full universe of test files across all three (now four) tiers -- used by
// the default (no-arg) `npm test` run, --changed's candidate pool, and glob resolution,
// so nothing outside tests/ silently stops being discoverable by those paths after the
// migration. tests-slow/ is NOT part of "all" unless includeSlow is true -- a
// plain `npm test` / `--tier all` must not eat a multi-minute soak/GPU-pipeline file by
// accident; `--slow` on the CLI is the only way to opt in.
function discoverAllTierFiles(includeSlow = false) {
  const found = [];
  for (const [tier, tierRoot] of Object.entries(TIER_ROOTS)) {
    if (tier === 'slow' && !includeSlow) continue;
    found.push(...discoverTestFiles(tierRoot));
  }
  return found.sort();
}

function discoverTierFiles(tier) {
  const tierRoot = TIER_ROOTS[tier];
  if (!tierRoot) throw new Error(`--tier ${tier}: unknown tier. Known tiers: ${Object.keys(TIER_ROOTS).join(', ')}, all`);
  return discoverTestFiles(tierRoot);
}

// The `--changed` plan projection must be able to name a
// tests-slow file the planner self-selected (tools/test-plan.js#changedSlowTestFiles).
// Graph and stem selection keep the slow-free `discoverAllTierFiles()` -- only the
// discovery set handed to the plan consumer widens, and only ever to files the plan
// itself names (plannedTestsForProject projects required rows, nothing else).
function changedDiscoverableTests(allTests = discoverAllTierFiles(), slowTests = discoverTierFiles('slow')) {
  return [...new Set([...allTests, ...slowTests])].sort();
}

// Was hardcoded 2. `getAvailableParallelism` is injectable so the default can be
// exercised deterministically in tests without depending on the host's actual CPU
// count (os.availableParallelism() varies per machine/CI runner).
// Cores-2, no cap. The cap of 8 guarded wall-clock
// budget tests that the hygiene lint has since removed (real-timers group = 0);
// contention-sensitive groups keep their own caps in tests/test-groups.json.
function defaultCoreTestConcurrency(getAvailableParallelism = () => os.availableParallelism()) {
  const cpuBased = Math.max(2, getAvailableParallelism() - 2);
  return Math.min(cpuBased, MAX_TEST_CONCURRENCY);
}

function resolveCoreTestConcurrency(env = process.env, getAvailableParallelism) {
  const override = env.CTM_TEST_CONCURRENCY;
  if (override === undefined) return defaultCoreTestConcurrency(getAvailableParallelism);
  if (!/^[1-9]\d*$/.test(override)) {
    throw new Error('CTM_TEST_CONCURRENCY must be a positive integer');
  }
  const concurrency = Number(override);
  if (!Number.isSafeInteger(concurrency)) {
    throw new Error('CTM_TEST_CONCURRENCY must be a positive integer');
  }
  if (concurrency > MAX_TEST_CONCURRENCY) {
    throw new Error(`CTM_TEST_CONCURRENCY must be at most ${MAX_TEST_CONCURRENCY}`);
  }
  return concurrency;
}

function createSuiteRun({ pid = process.pid, now = () => new Date() } = {}) {
  return {
    owner: `pid-${pid}`,
    startedAt: new Date(now()).toISOString(),
  };
}

function formatSuiteMetadata(suite, concurrency) {
  return `owner=${suite.owner} started=${suite.startedAt} concurrency=${concurrency}`;
}

function formatSuiteProcessTitle(suite, concurrency) {
  return `ctm-test ${formatSuiteMetadata(suite, concurrency)}`;
}

function formatSuiteLogLine(suite, concurrency, label, fileCount) {
  return `[test-suite] ${formatSuiteMetadata(suite, concurrency)} phase=${JSON.stringify(label)} files=${fileCount}`;
}

// tests/env-guard.js installs the external-network guard in the node --test
// process, but test-spawned CHILDREN (server boots, workers, PTY hosts) only
// inherit env vars — not --require. Carrying the guard in NODE_OPTIONS makes
// every node descendant self-install it, so `npm test` cannot produce real
// external egress (test-spawned children would otherwise phone out directly,
// bypassing the in-process guard).
// The path comes from the shared child-env builder (tools/lib-test-env.js, already required above),
// which is the ONE place that names it: the oss export's path-literal pass rewrites the bare `shared`
// segment there to `packages/shared`, so re-deriving it here would be a second, differently-mapped
// copy of the same path.
const NETWORK_GUARD_PATH = testEnvLib.NETWORK_GUARD_PATH;
const AGENT_GUARD_PRELOAD_PATH = path.resolve(ROOT, 'lib', 'hermetic-agent-child-process-preload.js');
const HERMITIC_AGENT_BIN_DIR = path.resolve(TEST_ROOT, 'helpers', 'hermetic-agent-bin');

const PROVIDER_ENV_KEYS = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_CUSTOM_HEADERS_B64',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'MEMDA_AUTH_METHOD',
  'MEMDA_PROVIDER',
  'MEMDA_MODEL',
]);

// CRITICAL: git's own ambient-repo-context
// vars. Shared with packages/agent/tests/run-hermetic.js's equivalent list -- see this
// module's buildChildEnvWithNetworkGuard for the full incident writeup.
const GIT_CONTEXT_ENV_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

// Delegates the 24-key hermeticity contract to the
// ONE shared builder (tools/lib-test-env.js), then layers CTM-only concerns on top
// (the hermetic-agent-bin PATH prepend, the park-journal tmp path, the run-level
// tmp root). buildHermeticTestEnv already handles fake-HOME/XDG, GIT_CONFIG_*,
// GIT context scrub, provider-key scrub, and the live-data-guard env deletions --
// this function no longer duplicates any of that.
function buildChildEnvWithNetworkGuard(baseEnv = process.env) {
  const runLiveE2e = baseEnv.CTM_TEST_RUN_LIVE_E2E === '1';
  const env = testEnvLib.buildHermeticTestEnv({ project: 'ctm', runLiveE2e, tmpRoot: HERMETIC_TMP_ROOT, baseEnv });

  const requireFlags = [NETWORK_GUARD_PATH, AGENT_GUARD_PRELOAD_PATH]
    .map((requiredPath) => `--require=${requiredPath}`);
  let nodeOptions = String(env.NODE_OPTIONS || '');
  for (const requireFlag of requireFlags) {
    if (!nodeOptions.includes(requireFlag)) {
      nodeOptions = nodeOptions ? `${nodeOptions} ${requireFlag}` : requireFlag;
    }
  }
  env.NODE_OPTIONS = nodeOptions;
  const pathEntries = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  env.PATH = [HERMITIC_AGENT_BIN_DIR, ...pathEntries.filter((entry) => entry !== HERMITIC_AGENT_BIN_DIR)]
    .join(path.delimiter);
  env.CTM_PARK_JOURNAL_PATH = PARK_JOURNAL_TEST_PATH;
  env.CTM_RESTART_LEDGER_PATH = RESTART_LEDGER_TEST_PATH;
  // Every test child runs with the repo-trust first-run seed OFF. A test's
  // temp data dir has no `.env` so the marker is normally absent anyway, but a booted CTM fixture
  // that DOES carry it would turn enforcement on and refuse untrusted repos. The process env wins
  // over the `.env` line (CTM's loader only fills unset variables, server/init/01.js). The one
  // fresh-install test (tests-integration/repo-trust-fresh-install.test.js) unsets it for its child.
  env.CTM_REPO_TRUST_FIRST_RUN = '0';
  return env;
}

// main() delegates to runExplicitFiles over the full discovered
// universe, so a plain `node bin/run-test-suite.js` with no arguments gets the same
// quarantine-aware TAP-capturing execution as every fast-loop selector (--tier,
// --changed, explicit file args) instead of a separate inherit-stdio path.
async function main({ noBroker = false, planPath, gateInvocation, resumeFrom = null, noCache = false, runFirstFiles } = {}) {
  await runExplicitFiles(discoverAllTierFiles(), { noBroker, planPath, gateInvocation, resumeFrom, noCache, runFirstFiles });
}

// --- Fast loop: file args, --changed, --tier ---
// Everything below is additive on top of the CLI dispatch. `main()` above now also carries
// the harness repairs (preflight, per-file timeout, timings) so a plain
// `node bin/run-test-suite.js` with no arguments gets them on the exact same full-suite path.

function isGlobPattern(pattern) {
  return /[*?[\]]/.test(pattern);
}

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

// Positional args = test files or globs, relative to packages/ctm/ (ROOT) or absolute.
// A glob is matched against the same discoverTestFiles() list the full suite uses. A literal
// (non-glob) path is resolved as-is, whether or not it lives under tests/ — this lets a caller
// (e.g. a spawned-with-a-tmp-fixture test) point at any real file on disk.
function resolveExplicitFiles(rawArgs) {
  const allDiscovered = discoverAllTierFiles();
  const seen = new Set();
  const out = [];
  // A requested file that doesn't resolve is a hard error, never a silent drop.
  // Observed: 3 moved meta-tests requested at their old tests/ paths were
  // silently skipped while the 2 surviving files ran and the invocation exited 0 --
  // the same class as the historical mis-quoted file list that ran zero tests.
  const unresolved = [];
  for (const raw of rawArgs) {
    const asRootRelative = (path.isAbsolute(raw) ? path.relative(ROOT, raw) : raw)
      .split(path.sep)
      .join('/');
    if (isGlobPattern(asRootRelative)) {
      const re = globToRegExp(asRootRelative);
      let matched = false;
      for (const file of allDiscovered) {
        if (re.test(file) && !seen.has(file)) {
          seen.add(file);
          out.push(file);
          matched = true;
        } else if (re.test(file)) {
          matched = true;
        }
      }
      if (!matched) unresolved.push(`${raw} (glob matched no discovered test file)`);
      continue;
    }
    const abs = path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
    if (!fs.existsSync(abs)) {
      unresolved.push(`${raw} (no such file)`);
      continue;
    }
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    const display = rel.startsWith('..') ? abs : rel;
    if (!seen.has(display)) {
      seen.add(display);
      out.push(display);
    }
  }
  if (unresolved.length) {
    const err = new Error(`[test-suite] unresolved test file arg(s):\n  - ${unresolved.join('\n  - ')}`);
    err.unresolvedFiles = unresolved;
    throw err;
  }
  return out;
}

function listGitChangedFiles(base = 'main') {
  const REPO_ROOT = path.resolve(ROOT, '../..');
  function git(args) {
    const r = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
    if (r.status !== 0) {
      process.stderr.write(`[test-suite] git ${args.join(' ')} failed: ${r.stderr || ''}\n`);
      return '';
    }
    return r.stdout || '';
  }
  const tracked = git(['diff', '--name-only', `${base}...HEAD`]);
  const untracked = git(['ls-files', '--others', '--exclude-standard']);
  const unstaged = git(['diff', '--name-only', 'HEAD']);
  const all = [
    ...tracked.split('\n'),
    ...untracked.split('\n'),
    ...unstaged.split('\n'),
  ].filter(Boolean);
  return [...new Set(all)];
}

// Selects tests/*.test.js whose basename stem matches the basename stem of a changed file
// (ported from packages/agent/tests/run-changed.js's core heuristic), plus any directly-edited
// tests/*.test.js itself. Heuristics favor over-inclusion over missing a regression.
// "Changed but nothing selected": a Playwright render spec is excluded -- the node selector can never
// pick it (the render lanes run it) and it IS the test; render helpers and all other project JS count.
// The project dirs whose unselected JS changes this guard owns, spelled as THIS tree spells them
// (packages/ctm + packages/shared): a regex alternation of literal directory names is
// not path-mapped by the export, so the guard never fired there; the export re-derives these ROOT walks.
function jsChangeDirs() {
  const repoRoot = path.resolve(ROOT, '../..');
  return [ROOT, path.resolve(ROOT, '..', 'shared')].map((dir) => path.relative(repoRoot, dir).split(path.sep).join('/'));
}
const unselectedJsChanges = (files) => { const dirs = jsChangeDirs(); return files.filter((f) => /\.(js|mjs|cjs)$/.test(f) && dirs.some((dir) => f.startsWith(`${dir}/`)) && !/^packages\/ctm\/tests\/rendering\/.+\.spec\.js$/.test(f)); };

function pickChangedTests(changedRepoRelativeFiles, allTests) {
  const prefix = 'packages/ctm/';
  const rel = changedRepoRelativeFiles
    .filter((f) => f.startsWith(prefix))
    .map((f) => f.slice(prefix.length));

  const selected = new Set();
  for (const r of rel) {
    if (r.endsWith('.test.js')) {
      const base = r.split('/').slice(-1)[0];
      const target = allTests.find((t) => t === r || t.endsWith(`/${base}`) || t === base);
      if (target) selected.add(target);
      continue;
    }
    const stem = path.basename(r, path.extname(r));
    if (!stem) continue;
    for (const t of allTests) {
      const testStem = path.basename(t, '.test.js');
      if (testStem === stem) selected.add(t);
      else if (stem.length >= 3 && testStem.includes(stem)) selected.add(t);
    }
  }
  return [...selected];
}

// --changed excludes a file in the spawns-server or
// real-timers groups whose LAST RECORDED duration (tests/.timings.json) is over
// SLOW_CHANGED_GROUP_THRESHOLD_MS, unless --full is also given -- the fix for a
// fast-loop selector picking up a handful of slow, group-capped files and running them at
// full concurrency
// contention). A file with NO recorded timing yet (never run) is never excluded --
// only a file already PROVEN slow is skipped.
const SLOW_CHANGED_GROUP_THRESHOLD_MS = 60_000;
const CHANGED_EXCLUDED_GROUPS = Object.freeze(['spawns-server', 'real-timers']);

// `commitMode` generalises the exclusion from the two
// hardcoded groups to ANY selected file with a recorded duration over thresholdMs --
// the graph widens --changed's selection beyond stem matches, so a >60s file could
// now be pulled in through a packages/shared/ dependency without ever sitting in
// spawns-server/real-timers. --fast (commitMode=false) keeps the narrower,
// group-restricted rule it always had.
function excludeSlowGroupedFiles(files, { full = false, groupsConfig, timings, thresholdMs = SLOW_CHANGED_GROUP_THRESHOLD_MS, commitMode = false } = {}) {
  // Selection is coverage, not scheduling: a local timing cache cannot omit a
  // selected contract. The runner adapter may still use timing information to
  // order work after this function returns.
  return { kept: [...files], excluded: [] };
}

// Parses `node --test --test-reporter=tap` output into { file, name } failures. node's TAP
// reporter does not nest failing tests under a per-file subtest when multiple files are
// passed in one invocation (tests from different files interleave at the same level under
// concurrency) — but every failing test's YAML diagnostic block carries a `location:
// '<absolute-file-path>:<line>:<col>'` field, which is what we key off instead.
// The explicit per-file launcher (tools/test-runner-adapter.js ->
// tools/test-process-launcher.js) is now the ONLY execution path for an explicit file
// list -- TAP capture, quarantine reclassification, per-file timing, and FLAKY/
// harness-store attribution all live there now. The legacy captured-spawnSync /
// captured-async-spawn machinery (parseTapSummary/parseTapFailures/failureKey,
// quarantinePath/streaksPath/flakyLedgerPath/appendFlakyLedger,
// rerunFailedOnceEnabled/rerunFailedFilesOnce, buildNodeTestArgs, and its own
// compatibility opt-out env var) was removed in the same change -- see git
// history if a diagnosis ever needs it back.
async function runExplicitFiles(files, { noBroker = false, planPath, gateInvocation, resumeFrom = null, noCache = false, runFirstFiles } = {}) {
  if (!runPreflightCheck()) {
    process.exitCode = 1;
    return;
  }

  const concurrency = resolveCoreTestConcurrency();
  const suite = createSuiteRun();
  process.title = formatSuiteProcessTitle(suite, concurrency);
  // Every test child runs with the repo-trust first-run seed OFF. `baseEnv`
  // IS the child env's base (this -> tools/test-runner-adapter.js -> tools/test-process-launcher.js ->
  // tools/test-fixture.js#buildHermeticTestEnv), so one assignment here covers every test child on
  // every selection path. A booted CTM fixture whose temp data dir carries the fresh-install marker
  // would otherwise turn repo trust ON and refuse untrusted repos; the process env wins over the
  // `.env` line (CTM's loader only fills unset variables, server/init/01.js).
  const childBaseEnv = { ...process.env, CTM_REPO_TRUST_FIRST_RUN: '0' };
  const receipt = await testRunnerAdapter.runProjectTestFiles({
    project: 'ctm',
    projectRoot: ROOT,
    repoRoot: path.resolve(ROOT, '../..'),
    files,
    concurrency,
    mode: envFlags.boolFlag('CTM_TEST_RELEASE_MODE', false) ? 'release' : 'development',
    runRoot: path.join(HERMETIC_TMP_ROOT, 'explicit-launcher'),
    fileTimeoutMs: resolveFileTimeoutMs,
    processTimeoutMs: (relFile) => Math.min(resolvePhaseTimeoutMs(), resolveFileTimeoutMs(relFile) + 250),
    baseEnv: childBaseEnv, noBroker, planPath, gateInvocation, resumeFrom, noCache, runFirstFiles,
  });
  require('../tests/helpers/reap-stuck-spawn-helpers').reapStuckSpawnHelpers(); process.exitCode = receipt.exitCode; // reap stuck spawn helpers before exit
  return receipt;
}


// --tier selects a directory-based tier directly (TIER_ROOTS above) --
// no more tests/tiers.json indirection. `all` is the same universe main()
// uses, exposed as an explicit tier name for callers that want to name it.
// `all` excludes tests-slow/ unless includeSlow (--slow) is passed; `--tier
// slow` itself always returns exactly the tests-slow/ files regardless of the flag.
function resolveTierFiles(tier, { includeSlow = false } = {}) {
  if (tier === 'all') return discoverAllTierFiles(includeSlow);
  return discoverTierFiles(tier);
}

// `--tier unit` uses bundles by default -- a
// data-path decision, no new flag. --changed, explicit file lists, and the
// integration/e2e/all tiers stay single-file (unchanged path).
function unitBundleFiles(files, planPath) {
  const quarantineData = quarantineLib.loadQuarantine(path.join(ROOT, 'tests', 'quarantine.json'));
  return testRunnerAdapter.buildUnitBundleEntries(files, {
    timings: loadTimings(),
    groupsConfig: testGroupsLib.loadTestGroups(testGroupsConfigPath(), ROOT),
    quarantinedFiles: new Set(quarantineData.entries.map((entry) => entry.file)),
    bundleCount: resolveCoreTestConcurrency(), planPath, projectDir: 'packages/ctm', // changed tests are never bundled
  });
}

async function runCli(argv = process.argv.slice(2)) {
  if (!runPreflightCheck()) {
    process.exitCode = 1;
    return;
  }
  // Pull --run-first-file out of argv BEFORE parseCliArgs (it is not one of
  // that parser's flags), then resolve it to this project's relative paths.
  let runFirstFiles = [];
  let cliArgv = argv;
  try {
    const extracted = runFirst.parseRunFirstFileArg(argv);
    cliArgv = extracted.argv;
    if (extracted.runFirstFile !== undefined) runFirstFiles = runFirst.readRunFirstFile(extracted.runFirstFile);
  } catch (error) {
    console.error(`[test-suite] ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const parsed = ctmGate.normalizeGateInvocation(parseCliArgs(cliArgv));

  if (parsed.tier) {
    let selected;
    try {
      selected = resolveTierFiles(parsed.tier, { includeSlow: parsed.slow });
    } catch (err) {
      console.error(`[test-suite] ${err.message}`);
      process.exitCode = 1;
      return;
    }
    if (parsed.tier === 'all' && !parsed.slow) {
      const slowFiles = discoverTierFiles('slow');
      if (slowFiles.length) {
        console.log(`[test-suite] tests-slow/: ${slowFiles.length} file(s) skipped (use --slow)`);
      }
    }
    console.log(`[test-suite] --tier ${parsed.tier}: selected ${selected.length} test file(s)`);
    if (!selected.length) {
      // A tier root with zero test files must not read as a silent pass.
      console.error(`[test-suite] --tier ${parsed.tier}: ran 0 tests — refusing an empty tier as a pass`);
      process.exitCode = 1;
      return;
    }
    if (parsed.tier === 'unit') selected = unitBundleFiles(selected, parsed.plan);
    await runExplicitFiles(selected, { noBroker: parsed.noBroker, planPath: parsed.plan, gateInvocation: parsed.gateInvocation, resumeFrom: parsed.resumeFrom, noCache: parsed.noCache, runFirstFiles });
    return;
  }

  if (!parsed.files.length && !parsed.changed) {
    await main({ noBroker: parsed.noBroker, planPath: parsed.plan, gateInvocation: parsed.gateInvocation, resumeFrom: parsed.resumeFrom, noCache: parsed.noCache, runFirstFiles });
    return;
  }

  if (parsed.changed) {
    const ctmGateContext = ctmGate.createCtmGateContext(parsed, ROOT);
    const changed = listGitChangedFiles(parsed.base);
    const allTests = discoverAllTierFiles();
    // Graph/stem selection below stays on the slow-free `allTests`;
    // `discoverable` adds the opt-in tier for the direct-changed filter and the plan
    // projection, so a planned tests-slow run row is not rejected as undiscovered.
    const discoverable = changedDiscoverableTests(allTests);
    const stemSelected = new Set(pickChangedTests(changed, allTests));
    // Widen selection to the graph's transitive reverse-require closure --
    // graph/tests below are repo-root-relative (rootDir = '..'); allTests are
    // project-relative, so prefix/strip the 'packages/ctm/' segment.
    // A stale tests/dynamic-requires.json must not crash --changed; fall back to selecting every file.
    let graphSelected;
    let unmapped = [];
    let declaredSitesInvalid = false;
    try {
      const { graph } = testImpactGraph.loadOrBuildGraph(path.resolve(ROOT, '../..'));
      const graphTestArg = allTests.map((t) => `packages/ctm/${t}`);
      const graphHits = testImpactGraph.selectTests(graph, changed, { tests: graphTestArg });
      unmapped = graphHits.unmapped;
      graphSelected = new Set([...graphHits.selected].map((f) => f.replace(/^packages\/ctm\//, '')));
    } catch (err) {
      if (err.code !== 'DECLARED_SITES_INVALID') throw err;
      console.error(`[run-test-suite] declared sites invalid: ${err.message} — selecting every file`);
      declaredSitesInvalid = true;
      graphSelected = new Set(allTests);
    }
    const directTests = new Set(changed.filter((f) => f.startsWith('packages/ctm/') && f.endsWith('.test.js')).map((f) => f.slice('packages/ctm/'.length)).filter((f) => discoverable.includes(f)));
    const newTests = declaredSitesInvalid ? [] : [...directTests].filter((f) => !stemSelected.has(f) && !graphSelected.has(f));
    const legacySelected = [...new Set([...stemSelected, ...graphSelected, ...directTests])];
    const combined = ctmGateContext.merge(legacySelected, discoverable);
    let selected = combined.selected;
    const groupsConfig = testGroupsLib.loadTestGroups(testGroupsConfigPath(), ROOT);
    const timings = loadTimings();
    const { kept, excluded } = excludeSlowGroupedFiles(selected, { full: parsed.full, groupsConfig, timings, commitMode: parsed.commitMode });
    // Under --commit the ctm-unit lane has already run EVERY unit-tier
    // file, so re-selecting tests/ files here is duplicate work -- and hub files
    // (db.js, packages/shared/storage/contract.js) fan out into hundreds of them.
    const partitioned = ctmGate.mergePlannedTests({ legacyFiles: kept, plannedFiles: [], commitMode: parsed.commitMode });
    const unitCovered = partitioned.unitCovered;
    selected = partitioned.selected;
    console.log(`[changed] graph:${graphSelected.size} stem:${stemSelected.size} new-tests:${newTests.length} unmapped:${unmapped.length} excluded-slow:${excluded.length} unit-covered:${unitCovered.length} -> running ${selected.length}`);
    for (const e of excluded) console.log(`  - excluded (slow) ${e.file} (${e.durationMs}ms, group ${e.groups.join('+')})`);
    if (!selected.length) {
      // Only files THIS project's graph can map count as an unselected JS change -- a memda-only
      // edit is memda-changed's business; an unmapped root bin/ runner file is test-substrate's (G1).
      // A DELETED file selects nothing by construction (its tests go with it); only JS files that still exist must map to a test.
      const jsChanged = unselectedJsChanges(changed).filter((f) => require("node:fs").existsSync(path.join(path.resolve(ROOT, "../.."), f)));
      if (jsChanged.length && !unitCovered.length) {
        console.error(`[changed] zero selection for a JS change -- ${jsChanged.join(', ')}`);
        process.exitCode = 1;
        return;
      }
      console.log(`[test-suite] --changed: 0 test files matched ${changed.length} changed file(s) vs ${parsed.base}.`);
      ctmGateContext.completeEmpty();
      process.exitCode = 0;
      return;
    }
    for (const f of selected) console.log(`  - ${f}`);
    await require('./lib/changed-shards').runChangedLane(selected, { parsed, runFirstFiles, runExplicitFiles });
    return;
  }

  if (parsed.files.length) {
    let selected;
    try {
      selected = resolveExplicitFiles(parsed.files);
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
      return;
    }
    await require('./lib/changed-shards').runChangedLane(selected, { parsed, runFirstFiles, runExplicitFiles });
    return;
  }
}

if (require.main === module) {
  // A directly-run test tree lowers its own OS priority before it spawns a single
  // test file, so every test child inherits it and CTM's main thread wins the CPU on a loaded box.
  // Non-throwing, never raises priority (tools/background-priority.js).
  require('../../../tools/background-priority').lowerOwnPriority();
  // Tmp-leak attribution: only the TOP-LEVEL runner owns the guard. A nested run
  // (a copied runner started by a test file) inherits CTM_TMP_LEAK_GUARD_OWNER from
  // the test child env, prints one line and checks nothing -- it must not blame its
  // own short run for a marker another concurrent test created and removed.
  const tmpGuard = tmpLeakGuard.beginTmpLeakGuard();
  const finish = () => {
    if (tmpGuard.nested) return;
    process.exitCode = tmpLeakGuard.reportTmpLeaks(tmpGuard.snapshot, { exitCode: process.exitCode || 0 });
  };
  runCli().then(finish, (error) => { ctmGate.reportCtmRunnerError(error); finish(); });
}

module.exports = {
  AGENT_GUARD_PRELOAD_PATH,
  HERMITIC_AGENT_BIN_DIR,
  NETWORK_GUARD_PATH,
  PROVIDER_ENV_KEYS,
  GIT_CONTEXT_ENV_KEYS,
  buildChildEnvWithNetworkGuard,
  createSuiteRun,
  discoverTestFiles,
  discoverAllTierFiles,
  discoverTierFiles,
  changedDiscoverableTests,
  TIER_ROOTS,
  formatSuiteLogLine,
  formatSuiteProcessTitle,
  resolveCoreTestConcurrency,
  // Harness repair: preflight, timeouts, timings
  PREFLIGHT_DEPENDENCIES,
  TIMINGS_PATH,
  checkPreflightDependencies,
  defaultCoreTestConcurrency,
  loadTimings,
  preflightRootDir,
  printSlowestTimings,
  recordGroupTiming,
  resolveFileTimeoutMs,
  resolvePhaseTimeoutMs,
  resolveTierFiles,
  unitBundleFiles,
  runPreflightCheck,
  writeTimingsAtomic,
  pruneMissingFileTimings,
  // Fast-loop additions
  globToRegExp,
  isGlobPattern,
  listGitChangedFiles,
  main,
  parseCliArgs,
  pickChangedTests,
  unselectedJsChanges,
  excludeSlowGroupedFiles,
  SLOW_CHANGED_GROUP_THRESHOLD_MS,
  CHANGED_EXCLUDED_GROUPS,
  testGroupsConfigPath,
  resolveExplicitFiles,
  ...runFirst,
  runCli,
  runExplicitFiles,
  unitTierRoot,
};
