'use strict';

// Side-effect-free helpers for tests/run-hermetic.js. Split out of run-hermetic.js because
// that file runs its entire hermetic suite as top-level imperative code the moment it's required --
// these helpers need to be requirable by meta-tests without kicking off a real test run.

const fs = require('node:fs');
const path = require('node:path');
// The ONE shared child-env builder, also used
// by packages/ctm/bin/run-test-suite.js. See ../../../tools/lib-test-env.js.
const testEnvLib = require(path.join(__dirname, '..', '..', '..', 'tools', 'lib-test-env.js'));
// Engines/ABI preflight, shared with CTM's
// runner. See ../../../tools/lib-engines-preflight.js for the better-sqlite3 auto-rebuild
// incident this closes.
const enginesPreflightLib = require(path.join(__dirname, '..', '..', '..', 'tools', 'lib-engines-preflight.js'));

// Cores-2, no cap -- the cap of 8 guarded
// wall-clock-budget tests that the hygiene lint has since removed
// (real-timers group = 0, 2026-09-15). Contention-sensitive groups keep their own
// maxConcurrent caps in tests/test-groups.json.
function defaultMemdaTestConcurrency(getAvailableParallelism = () => require('node:os').availableParallelism()) {
  return Math.max(2, getAvailableParallelism() - 2);
}

function resolveMemdaTestConcurrency(env = process.env, getAvailableParallelism) {
  const raw = env.MEMDA_TEST_CONCURRENCY;
  if (raw === undefined) return defaultMemdaTestConcurrency(getAvailableParallelism);
  if (!/^[1-9]\d*$/.test(String(raw))) throw new Error('MEMDA_TEST_CONCURRENCY must be a positive integer');
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new Error('MEMDA_TEST_CONCURRENCY must be a positive integer');
  return parsed;
}

// Builds the per-file child env for run-hermetic.js's spawn
// loop. Delegates the 24-key hermeticity contract to buildHermeticTestEnv, then
// layers memda-only concerns on top: MEMDA_DATA_DIR is overridden to a fresh
// per-file/per-attempt directory (each retry gets an isolated brain DB so it can't
// pass because of partial first-attempt state -- see run-hermetic.js's main loop).
function buildHermeticEnvForFile({ tmpRoot, baseEnv = process.env, runLiveE2e, dataDir, runId } = {}) {
  const env = testEnvLib.buildHermeticTestEnv({ project: 'memda', tmpRoot, baseEnv, runLiveE2e, runId });
  if (dataDir) env.MEMDA_DATA_DIR = dataDir;
  return env;
}

// The default runner passes policy and paths to the shared adapter through a small
// JSON file. Environment values are deliberately not part of that file: the adapter
// inherits the runner process environment and the fixture authority selects the
// exact allowlisted keys for each child.
function buildExplicitRunnerConfig({
  projectRoot,
  repoRoot,
  files,
  concurrency,
  mode = 'development',
  runRoot,
  resultPath,
  timingsPath,
  groupConfigPath,
  quarantinePath,
  streaksPath,
  flakyLedgerPath,
  attempts,
  runLiveE2e = false,
  networkAllowlist = [],
  fileTimeoutMs,
  processTimeoutMs,
  // Only opt-out for the host-wide capacity
  // broker; default ON in source, never an env flag. Functions can't cross
  // this file->file JSON boundary, but a boolean can.
  noBroker = false,
  // The gate's persisted plan path, threaded through unchanged to
  // the adapter (and from there into every receipt this run writes).
  planPath,
  // Explicit gate ownership is a CLI/config field, never an ambient env value.
  gateInvocation,
  // The one opt-out for the green-result cache, threaded
  // through unchanged. Functions can't cross this file->file JSON boundary,
  // but a boolean can. Cache is ON by default in source.
  noCache = false,
  // Project-root-relative test paths to run
  // FIRST, in this order -- a JSON array crosses this file->file boundary
  // unchanged (the runner resolved --run-first-file to it). Omitted/empty ->
  // today's LPT order is unchanged.
  runFirstFiles,
} = {}) {
  return {
    project: 'memda',
    projectRoot,
    repoRoot,
    files: [...files],
    concurrency,
    mode,
    runRoot,
    resultPath,
    timingsPath,
    groupConfigPath,
    quarantinePath,
    streaksPath,
    flakyLedgerPath,
    attempts,
    runLiveE2e,
    networkAllowlist,
    fileTimeoutMs,
    planPath,
    gateInvocation,
    processTimeoutMs,
    noBroker,
    noCache,
    runFirstFiles,
  };
}

// Pull `--run-first-file <path>` / `--run-first-file=<path>` out of argv,
// before the tier/positional split, so the list path is never mistaken for a test
// file. Mirrors packages/ctm/bin/run-test-suite.js#parseRunFirstFileArg.
const RUN_FIRST_USAGE = 'Expected a nonempty path after --run-first-file.';

function extractRunFirstFileArg(argv) {
  const rest = [];
  let runFirstFile;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--run-first-file') {
      const next = argv[index + 1];
      if (typeof next !== 'string' || !next.trim() || next.startsWith('--')) throw new Error(RUN_FIRST_USAGE);
      runFirstFile = next;
      index += 1;
      continue;
    }
    if (value.startsWith('--run-first-file=')) {
      const next = value.slice('--run-first-file='.length);
      if (!next.trim()) throw new Error(RUN_FIRST_USAGE);
      runFirstFile = next;
      continue;
    }
    rest.push(value);
  }
  return { runFirstFile, argv: rest };
}

// Reads the list and normalizes every entry to THIS project's own root-relative
// form (the launcher's `relativeFile(projectRoot, ...)` shape). Entries naming no
// file under this project's root are dropped: the list is repo-wide and one runner
// covers one project. A missing list file is a usage error, never a silent empty run.
function readRunFirstFile(filePath, { repoRoot, projectRoot } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(repoRoot, filePath), 'utf8');
  } catch {
    throw new Error(`--run-first-file: cannot read ${filePath}`);
  }
  const out = [];
  const seen = new Set();
  for (const line of raw.split('\n')) {
    const entry = line.trim();
    if (!entry || entry.startsWith('#')) continue;
    const rel = path.relative(projectRoot, path.resolve(repoRoot, entry)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

function parseGateRunnerArgs(argv, { cwd = process.cwd() } = {}) {
  const args = [];
  const values = { planPath: undefined, gateInvocation: undefined };
  const seen = { planPath: false, gateInvocation: false };
  const flags = [
    { flag: '--plan', key: 'planPath', label: 'plan' },
    { flag: '--gate-invocation', key: 'gateInvocation', label: 'gate invocation' },
  ];
  const setPath = (flag, rawValue) => {
    const { key, label } = flag;
    if (typeof rawValue !== 'string' || rawValue.trim().length === 0 || rawValue.startsWith('--')) {
      throw new Error(`Expected a nonempty path after ${flag.flag}.`);
    }
    const resolved = path.resolve(cwd, rawValue);
    if (seen[key] && values[key] !== resolved) {
      throw new Error(`Conflicting ${label} paths.`);
    }
    seen[key] = true;
    values[key] = resolved;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    const separate = flags.find((flag) => value === flag.flag);
    if (separate) {
      setPath(separate, argv[index + 1]);
      index += 1;
      continue;
    }
    const equal = flags.find((flag) => value.startsWith(`${flag.flag}=`));
    if (equal) {
      setPath(equal, value.slice(equal.flag.length + 1));
      continue;
    }
    args.push(value);
  }
  return { args, ...values };
}

// Dependencies whose absence makes every spawned hermetic test file crash at
// require-time with the same buried MODULE_NOT_FOUND stack trace, once per file.
// Checked once, up front, so a missing `npm install` reads as one clear message.
const PREFLIGHT_DEPENDENCIES = Object.freeze([
  'better-sqlite3',
  'parse5',
  'web-tree-sitter',
  '@anthropic-ai/sdk',
]);

function checkPreflightDependencies(rootDir, deps = PREFLIGHT_DEPENDENCIES) {
  const missing = [];
  for (const dep of deps) {
    try {
      require.resolve(dep, { paths: [rootDir] });
    } catch {
      /* expected: require.resolve throws MODULE_NOT_FOUND for an uninstalled dep --
         that IS the signal this function exists to detect. */
      missing.push(dep);
    }
  }
  return missing;
}

function runPreflightCheck(rootDir, deps = PREFLIGHT_DEPENDENCIES) {
  // ABI check FIRST, before the dependency-resolution check
  // below and before anything is spawned -- a wrong-ABI node is the precondition for
  // the better-sqlite3 auto-rebuild incident this closes.
  const engines = enginesPreflightLib.runEnginesPreflight({ repoRoot: path.join(rootDir, '..') });
  if (!engines.ok) {
    process.stderr.write(`${engines.message}\n`);
    return false;
  }
  const missing = checkPreflightDependencies(rootDir, deps);
  if (!missing.length) return true;
  process.stderr.write(`[run-hermetic] missing dependencies: ${missing.join(', ')}\n`);
  process.stderr.write(`[run-hermetic] fix: run "npm install" in ${rootDir}\n`);
  return false;
}

// Per-file wall clock, merge-updated into <project>/tests/.timings.json (atomic
// write). run-hermetic.js already runs one spawnSync per file (see its main loop), so
// unlike the CTM runner's core/isolated grouping, every entry here is an exact,
// single-file duration -- no group-attribution caveat needed.
function loadTimings(timingsPath) {
  try {
    return JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
  } catch {
    /* expected: no prior timings file yet, or it's corrupt -- start fresh rather than
       fail the run over a stale cache artifact. */
    return {};
  }
}

function recordFileTiming(map, file, durationMs) {
  map[file] = { durationMs, finishedAt: new Date().toISOString() };
  return map;
}

function writeTimingsAtomic(map, timingsPath) {
  const tmp = `${timingsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
  fs.renameSync(tmp, timingsPath);
}

function printSlowestTimings(map, limit = 15) {
  const rows = Object.entries(map)
    .sort((a, b) => b[1].durationMs - a[1].durationMs)
    .slice(0, limit);
  if (!rows.length) return;
  process.stdout.write(`\n[run-hermetic] slowest ${rows.length} file(s):\n`);
  for (const [file, entry] of rows) {
    process.stdout.write(`  ${String(entry.durationMs).padStart(7)}ms  ${file}\n`);
  }
}

module.exports = {
  PREFLIGHT_DEPENDENCIES,
  checkPreflightDependencies,
  runPreflightCheck,
  loadTimings,
  recordFileTiming,
  writeTimingsAtomic,
  printSlowestTimings,
  buildHermeticEnvForFile,
  buildExplicitRunnerConfig,
  parseGateRunnerArgs,
  extractRunFirstFileArg,
  readRunFirstFile,
  defaultMemdaTestConcurrency,
  resolveMemdaTestConcurrency,
};
