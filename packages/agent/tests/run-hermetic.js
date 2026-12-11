'use strict';

// Arm the parent-death watchdog
// as the FIRST thing this runner does, before any heavy require/work -- see
// tools/lib-test-parent-watchdog.js for the incident this closes.
require('../../../tools/lib-test-parent-watchdog.js').installParentDeathWatchdog({ label: 'memda-test-runner', unref: false });

// This runner is only ever the CLI (it exports nothing; a test needs
// ../../../tools/run-hermetic-lib.js), so it lowers its own OS priority here, before it spawns a single
// test file: every test child inherits it and CTM's main thread wins the CPU on a loaded box.
// Non-throwing, never raises priority (tools/background-priority.js).
require('../../../tools/background-priority').lowerOwnPriority();

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const hermeticLib = require('./run-hermetic-lib');
// 2026-11-08 /tmp/.git incident: the shared temp dir is host state. A marker (`.git`,
// `.hg`, `.svn`, `package.json`, `.ctm.json`) that appears in it -- or in its parent --
// during the run fails the run, after the summary, naming the path
// (tools/tmp-leak-guard.js; never deleted, the operator decides). The snapshot is taken
// here, before adoptRunTmpRoot() re-points this process's TMPDIR at its disposable run
// root, so it describes the HOST temp dir.
// Only the TOP-LEVEL runner owns the guard. A nested run
// (a copied runner started by a test file) inherits CTM_TMP_LEAK_GUARD_OWNER, prints
// exactly one line and checks nothing (its caller skips reportTmpLeaks entirely).
const tmpLeakGuard = require('../../../tools/tmp-leak-guard.js');
const tmpGuard = tmpLeakGuard.beginTmpLeakGuard();
// These four were require(path.join(root,
// '..', 'bin', '<name>.js')) -- `root` is a runtime-computed const, so the static
// require graph (../../../tools/test-impact-graph.js) could not see them as edges. Literal
// specifiers restore graph visibility with identical resolution (root === packages/agent/,
// so '../../../tools/<name>.js' from packages/agent/tests/ resolves to the exact same file).
// Tier-derived per-file timeouts, shared
// with CTM's runner. See ../../../tools/lib-test-env.js.
const testEnvLib = require('../../../tools/lib-test-env.js');
// Unit-tier bundling, shared with CTM's runner.
const testGroupsLib = require('../../../tools/lib-test-groups.js');
const testRunnerAdapter = require('../../../tools/test-runner-adapter.js');
const quarantineLib = require('../../../tools/quarantine-lib.js');

// Tier-derived per-
// file default (unit=60s, integration=300s, e2e=900s) instead of one flat
// 1_200_000ms every file shared. MEMDA_TEST_FILE_TIMEOUT_MS remains an OVERRIDE
// ONLY -- when set to a valid positive integer it wins for every file regardless of
// tier; no new env flag is introduced. `relFile` is relative to `root` (packages/agent/).
function resolveFileTimeoutMs(relFile) {
  return testEnvLib.fileTimeoutMsFor(relFile, { env: process.env, envKey: 'MEMDA_TEST_FILE_TIMEOUT_MS' });
}

// Fail fast, before creating any temp home/data dir or
// spawning a single test file, when a dep every hermetic test needs isn't installed.
if (!hermeticLib.runPreflightCheck(root)) {
  process.exit(1);
}

function collectTests(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTests(full));
    else if (/\.test\.js$/.test(entry.name)) out.push(full);
  }
  return out;
}

// Same-depth sibling dirs, not tests/unit/ -- an
// integration/e2e file's own `require('../lib/x')`-style paths keep resolving
// unchanged because it stays exactly as deep under its new root as it was
// under tests/. The legacy test/{eval,evaluation,llm,training} dirs are gone;
// their contents moved into tests-integration/ or tests-e2e/.
const TIER_ROOTS = {
  unit: path.join(root, 'tests'),
  integration: path.join(root, 'tests-integration'),
  e2e: path.join(root, 'tests-e2e'),
  slow: path.join(root, 'tests-slow'),
};

// `all` excludes tests-slow/ unless includeSlow (--slow) is passed -- a plain
// `--tier all` must not silently eat a multi-minute soak/GPU-pipeline file.
function collectTierTests(tier, { includeSlow = false } = {}) {
  if (tier === 'all') {
    const out = [...collectTests(TIER_ROOTS.unit), ...collectTests(TIER_ROOTS.integration), ...collectTests(TIER_ROOTS.e2e)];
    if (includeSlow) out.push(...collectTests(TIER_ROOTS.slow));
    return out;
  }
  const tierRoot = TIER_ROOTS[tier];
  if (!tierRoot) throw new Error(`--tier ${tier}: unknown tier. Known tiers: ${Object.keys(TIER_ROOTS).join(', ')}, all`);
  return collectTests(tierRoot);
}

const realHome = process.env.MEMDA_REAL_HOME || process.env.HOME || os.homedir();
// Fake $HOME is now the DEFAULT (was opt-in
// via MEMDA_HERMETIC_FAKE_HOME=1, which nothing set -- a test
// process with the real $HOME opening ~/.memda/live-data is the mechanism by which a
// test can own the production database). MEMDA_HERMETIC_FAKE_HOME=0 is the narrow
// opt-out for a test that genuinely needs the real home: "expect a red batch and
// fix it, never re-flip the default".
const useFakeHome = process.env.MEMDA_HERMETIC_FAKE_HOME !== '0';
// Remember the HOST tmpdir, reap
// roots left by SIGKILLed runs, then re-point this process (and every child it spawns)
// at ONE short per-run root -- /private/tmp/ctrXXXXXX, not a long mkdtemp name, so a
// test's socket bind stays under macOS's 104-byte sun_path (see tools/lib-test-env.js).
const runTmpRoot = testEnvLib.adoptRunTmpRoot().root;
const homeDir = useFakeHome
  ? path.join(runTmpRoot, 'home')
  : realHome;
if (useFakeHome) fs.mkdirSync(homeDir, { recursive: true });
// Inside runTmpRoot: the run's data dir is part of the tree the runner already removes
// on exit, so a killed run cannot leave a top-level memda-test-data-* behind.
const dataDir = path.join(runTmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const rawArgvWithBroker = process.argv.slice(2);
let parsedTransport;
try {
  parsedTransport = hermeticLib.parseGateRunnerArgs(rawArgvWithBroker, { cwd: process.cwd() });
} catch (error) {
  process.stderr.write(`[run-hermetic] ${error.message}\n`);
  fs.rmSync(runTmpRoot, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
}
const { args: rawArgvWithTransportRemoved, planPath, gateInvocation } = parsedTransport;
// `--resume-from <prior receipt>` is a second path-valued transport flag
// (like --plan/--gate-invocation). It is extracted HERE -- run-hermetic-lib's own
// parser only knows the two older flags, so an unknown `--resume-from` would
// otherwise leak into the positional file list. The value is threaded onto the
// adapter config below (a plain string crosses the file->file JSON boundary).
function stripResumeFrom(argv) {
  const kept = [];
  let resumeFrom;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--resume-from') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--')) {
        throw new Error('Expected a nonempty path after --resume-from.');
      }
      resumeFrom = path.resolve(process.cwd(), value);
      index += 1;
      continue;
    }
    if (token.startsWith('--resume-from=')) {
      const value = token.slice('--resume-from='.length);
      if (value.trim().length === 0) throw new Error('Expected a nonempty path after --resume-from.');
      resumeFrom = path.resolve(process.cwd(), value);
      continue;
    }
    kept.push(token);
  }
  return { args: kept, resumeFrom };
}
let rawArgvWithoutResume;
let resumeFrom;
try {
  ({ args: rawArgvWithoutResume, resumeFrom } = stripResumeFrom(rawArgvWithTransportRemoved));
} catch (error) {
  process.stderr.write(`[run-hermetic] ${error.message}\n`);
  fs.rmSync(runTmpRoot, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
}
// The only opt-out for the host-wide capacity
// broker; default ON in source, never an env flag.
const noBrokerFlagIndex = rawArgvWithoutResume.indexOf('--no-broker');
const noBroker = noBrokerFlagIndex >= 0;
const rawArgvWithCache = noBroker
  ? [...rawArgvWithoutResume.slice(0, noBrokerFlagIndex), ...rawArgvWithoutResume.slice(noBrokerFlagIndex + 1)]
  : rawArgvWithoutResume;
// The one opt-out for the green-result cache; default ON.
const noCacheFlagIndex = rawArgvWithCache.indexOf('--no-cache');
const noCache = noCacheFlagIndex >= 0;
const rawArgvWithSlow = noCache
  ? [...rawArgvWithCache.slice(0, noCacheFlagIndex), ...rawArgvWithCache.slice(noCacheFlagIndex + 1)]
  : rawArgvWithCache;
const slowFlagIndex = rawArgvWithSlow.indexOf('--slow');
const includeSlow = slowFlagIndex >= 0;
const rawArgvWithRunFirst = includeSlow
  ? [...rawArgvWithSlow.slice(0, slowFlagIndex), ...rawArgvWithSlow.slice(slowFlagIndex + 1)]
  : rawArgvWithSlow;
// --run-first-file <path> -- a newline list of
// repo-relative test paths to run first. A CLI argument, never an env flag; pulled
// out before the tier/positional split so the list path is never read as a test file.
let runFirstFiles = [];
let rawArgv = rawArgvWithRunFirst;
try {
  const runFirst = hermeticLib.extractRunFirstFileArg(rawArgvWithRunFirst);
  rawArgv = runFirst.argv;
  if (runFirst.runFirstFile !== undefined) {
    runFirstFiles = hermeticLib.readRunFirstFile(runFirst.runFirstFile, {
      repoRoot: path.resolve(root, '../..'), projectRoot: root,
    });
  }
} catch (error) {
  process.stderr.write(`[run-hermetic] ${error.message}\n`);
  fs.rmSync(runTmpRoot, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
}
const tierFlagIndex = rawArgv.indexOf('--tier');
const requestedTier = tierFlagIndex >= 0 ? rawArgv[tierFlagIndex + 1] : null;
const positionalArgv = tierFlagIndex >= 0
  ? [...rawArgv.slice(0, tierFlagIndex), ...rawArgv.slice(tierFlagIndex + 2)]
  : rawArgv;

// `--tier unit` uses bundles by default -- a
// data-path decision, no new flag. --changed (handled outside this file),
// explicit file lists, and the integration/e2e/all tiers stay single-file
// (unchanged path).
function unitBundleFiles(files) {
  const groupsConfigPath = process.env.MEMDA_TEST_GROUPS_PATH
    ? path.resolve(root, process.env.MEMDA_TEST_GROUPS_PATH)
    : path.join(root, 'tests', 'test-groups.json');
  const timingsPath = process.env.MEMDA_TEST_TIMING_PATH
    ? path.resolve(root, process.env.MEMDA_TEST_TIMING_PATH)
    : path.join(root, 'tests', '.timings.json');
  const quarantinePath = process.env.MEMDA_TEST_QUARANTINE_PATH
    ? path.resolve(root, process.env.MEMDA_TEST_QUARANTINE_PATH)
    : path.join(root, 'tests', 'quarantine.json');
  const groupsConfig = testGroupsLib.loadTestGroups(groupsConfigPath, root);
  const timings = hermeticLib.loadTimings(timingsPath);
  const quarantineData = quarantineLib.loadQuarantine(quarantinePath);
  const quarantinedFiles = new Set(quarantineData.entries.map((entry) => entry.file));
  let bundleCount;
  try {
    bundleCount = hermeticLib.resolveMemdaTestConcurrency(process.env);
  } catch {
    /* expected: concurrency resolution is re-validated (and reported) below --
       bundling just falls back to no bundling if it can't be computed yet. */
    return files;
  }
  const relFiles = files.map((file) => (path.isAbsolute(file) ? path.relative(root, file).split(path.sep).join('/') : file));
  const { bundles, singles } = testRunnerAdapter.planBundles(relFiles, {
    timings, bundleCount, groupsConfig, quarantinedFiles,
    planPath, projectDir: 'packages/agent', // Changed tests are never bundled
  });
  if (!bundles.length) return files;
  const singleAbs = new Set(singles);
  const keptOriginal = files.filter((file) => {
    const rel = path.isAbsolute(file) ? path.relative(root, file).split(path.sep).join('/') : file;
    return singleAbs.has(rel);
  });
  const bundleEntries = bundles.map((bundle) => ({ bundle, resources: ['pure'], fileTimeoutMs: 300_000 }));
  return [...bundleEntries, ...keptOriginal];
}

if (requestedTier === 'all' && !includeSlow) {
  const slowFiles = collectTierTests('slow');
  if (slowFiles.length) {
    process.stdout.write(`[test-suite] tests-slow/: ${slowFiles.length} file(s) skipped (use --slow)\n`);
  }
}

const tests = requestedTier
  ? (requestedTier === 'unit' ? unitBundleFiles(collectTierTests(requestedTier)) : collectTierTests(requestedTier, { includeSlow }))
  : (positionalArgv.length > 0
    ? positionalArgv.map((file) => path.resolve(root, file))
    : collectTierTests('all', { includeSlow }));

const runLiveE2e = process.env.MEMDA_RUN_E2E === '1';
const liveNetworkAllowlist = String(process.env.MEMDA_E2E_NETWORK_ALLOWLIST || [
  'api.anthropic.com',
  'api.openai.com',
  'chatgpt.com',
  'oaiusercontent.com',
  'generativelanguage.googleapis.com',
  'api.deepseek.com',
  'api.moonshot.ai',
  'api.z.ai',
  'open.bigmodel.cn',
  'api.portkey.ai',
  'configs.portkey.ai',
  'registry.npmjs.org',
].join(',')).split(',').map((host) => host.trim()).filter(Boolean);

// The explicit per-file launcher (tools/test-process-launcher.js via
// tools/test-runner-adapter.js) is now the ONLY execution path. It is the only Memda
// path that runs concurrently while preserving TAP attribution, quarantine/flaky
// ledgers, per-file timings, isolated state, bounded process-tree cancellation, and
// machine-readable verdicts. The legacy serial loop (and its own compatibility
// opt-out env var, plus its own env/quarantine/flaky-ledger plumbing) was removed
// in the same change -- see git history for the removed ~300 lines if a
// diagnosis ever needs them back.
let concurrency;
try {
  concurrency = hermeticLib.resolveMemdaTestConcurrency(process.env);
} catch (error) {
  process.stderr.write(`[run-hermetic] ${error.message}\n`);
  fs.rmSync(runTmpRoot, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
}
// This config is JSON-serialized to a file for the adapter's own child
// process (functions cannot cross that boundary), so only an explicit
// MEMDA_TEST_FILE_TIMEOUT_MS override -- which applies identically to every file --
// is resolved to a number here (with the 30s floor preserved exactly as before). No
// override means the number stays undefined: the adapter's OWN default (also
// MEMDA_TEST_FILE_TIMEOUT_MS-aware) resolves it per file, tier by tier, every tier
// default already being well above the 30s floor.
const overrideFileTimeoutMs = process.env.MEMDA_TEST_FILE_TIMEOUT_MS !== undefined
  ? Math.max(30_000, resolveFileTimeoutMs())
  : undefined;
const adapterConfig = hermeticLib.buildExplicitRunnerConfig({
  projectRoot: root,
  repoRoot: path.resolve(root, '../..'),
  files: tests,
  concurrency,
  mode: process.env.MEMDA_TEST_RELEASE_MODE === '1' ? 'release' : 'development',
  runRoot: path.join(runTmpRoot, 'explicit-launcher'),
  resultPath: process.env.MEMDA_TEST_RESULT_PATH,
  timingsPath: process.env.MEMDA_TEST_TIMING_PATH,
  groupConfigPath: process.env.MEMDA_TEST_GROUPS_PATH,
  quarantinePath: process.env.MEMDA_TEST_QUARANTINE_PATH,
  streaksPath: process.env.MEMDA_TEST_QUARANTINE_STREAKS_PATH,
  flakyLedgerPath: process.env.MEMDA_TEST_FLAKY_LEDGER_PATH,
  runLiveE2e,
  networkAllowlist: liveNetworkAllowlist,
  fileTimeoutMs: overrideFileTimeoutMs,
  processTimeoutMs: overrideFileTimeoutMs !== undefined ? overrideFileTimeoutMs + 250 : undefined,
  noBroker,
  planPath,
  gateInvocation,
  noCache,
  runFirstFiles,
});
// buildExplicitRunnerConfig (a file this change does not own) has no
// --resume-from field, so the resolved value is attached here, before the config
// is serialized for the adapter child. Absent -> the property is omitted and the
// adapter's own default (no resume) applies.
if (resumeFrom !== undefined) adapterConfig.resumeFrom = resumeFrom;
const configPath = path.join(runTmpRoot, 'explicit-runner-config.json');
fs.writeFileSync(configPath, `${JSON.stringify(adapterConfig, null, 2)}\n`);
const adapter = path.resolve(root, '..', '..', 'tools', 'test-runner-adapter.js');
const result = spawnSync(process.execPath, [adapter, '--config', configPath], {
  cwd: root,
  stdio: 'inherit',
  // Every test child runs with CTM's repo-trust first-run seed OFF. The
  // adapter inherits this and passes it to every test file it spawns; CTM's boot seed reads the
  // process env, and a process-env `0` wins over a `.env` `CTM_REPO_TRUST_FIRST_RUN=1` (CTM's
  // loader only fills unset variables, packages/ctm/server/init/01.js).
  env: { ...process.env, CTM_REPO_TRUST_FIRST_RUN: '0' },
});
fs.rmSync(runTmpRoot, { recursive: true, force: true });
fs.rmSync(dataDir, { recursive: true, force: true });
const exitCode = result.status === null ? 1 : result.status;
process.exit(tmpGuard.nested ? exitCode : tmpLeakGuard.reportTmpLeaks(tmpGuard.snapshot, { exitCode }));
