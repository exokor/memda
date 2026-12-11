#!/usr/bin/env node
'use strict';

// The ONE entry point for test-cache retention.
//
// Why a gate call and not only the nightly: retention used to live only in
// tools/nightly-gate.sh, so ~/.cache/ctm-memda-test-results could grow without bound --
// its row count and the nightly run dirs to several GB -- with nothing pruning them. The
// commit gate runs many times a day, so tools/test-gate.sh calls this script synchronously with
// `--if-due 86400000 --budget-ms 15000` (never in the background, never aborting the
// gate) and tools/nightly-gate.sh calls it unbudgeted. A run that spends its budget
// records a shard cursor and the next due run resumes from it.
//
// Steps, in order. A step is skipped only once the BUDGET is spent (or an earlier step
// threw) -- an incomplete shard cursor left by step 1 no longer skips the steps on
// independent roots, which is what let multi-GB run dirs outlive a 15 s gate budget:
//   0. orphan dirs          warn (stderr, never delete) about unknown dirs under
//                           <home>/.cache/ctm-memda older than 3 d
//   1. result-cache rows     prune() 30 d, resumable by shard cursor
//   2. flake store           pruneFlakeEvents() 60 d
//   3. runs/prepush dirs     pruneRunDirs(keep 0, maxAgeMs 1 d) -- its producer was deleted
//   4. runs/<other> dirs      pruneRunDirs(keep 3, maxAgeMs 3 d) -- e.g. browser-selected,
//                            whose own self-prune is keep 20/14 d
//   5. per nightly repo dir  run-* keep 3 (+ the one last-run.json names) maxAgeMs 3 d,
//                            publication/* keep 5, scoped-release/* keep 5
//
// Every pruneRunDirs call also carries the free-space FLOOR (DEFAULT_MIN_FREE_BYTES, or
// CTM_TEST_CACHE_MIN_FREE_BYTES): under it, dirs beyond `keep` go oldest-first regardless
// of age until the floor is met. A run started under the floor ignores --if-due (disk
// pressure makes it due now).
//
// Every step is bounded by the caller's budget (the prune walk checks it inside a shard,
// each rmSync pass checks it between removals), and a nested/test run -- a gate started
// by the suite itself -- is a no-op that never resolves, reads or writes the machine
// cache (isNestedRun).
//
// Exit codes: 0 for everything except invalid arguments (2). A failure inside a step
// is reported and never fails the caller -- a commit must not be blocked by cache
// housekeeping.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prune, pruneRunDirs, defaultCacheDir } = require('./test-result-cache');
const { pruneFlakeEvents } = require('./flaky-ledger-lib');

const STATE_NAME = '.retention-state.json';
const LOCK_NAME = '.retention.lock';
// A lock older than this is a crashed run's, not a live one.
const LOCK_STALE_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PREPUSH_KEEP = 0;
const PREPUSH_MAX_AGE_MS = DAY_MS;
const NIGHTLY_KEEP = 3;
const NIGHTLY_MAX_AGE_MS = 3 * DAY_MS;
const RUNS_KEEP = 3;
const RUNS_MAX_AGE_MS = 3 * DAY_MS;
const PUBLICATION_KEEP = 5;
const SCOPED_RELEASE_KEEP = 5;
const RUN_DIR_RE = /^run-/;
// The free-space floor every pruneRunDirs call in run() carries. 100 GiB is comfortably
// above the nightly and browser-selected surpluses it must reclaim.
// Overridable with CTM_TEST_CACHE_MIN_FREE_BYTES
// (bytes; a non-negative integer, '' or absent -> this default). Root tools/ is outside
// both flag-read configs' roots, so this is a plain env read by design.
const DEFAULT_MIN_FREE_BYTES = 100 * 1024 ** 3;
const MIN_FREE_ENV = 'CTM_TEST_CACHE_MIN_FREE_BYTES';
// Unknown dirs DIRECTLY under <home>/.cache/ctm-memda older than this are warned about,
// never removed: they have no producer in this repo and no pruner, so deleting them
// would be guessing. The set below is the dirs this repo DOES produce (a real cache, or
// one with its own lifecycle), so they are never named in the warning.
const ORPHAN_AGE_MS = 3 * DAY_MS;
const KNOWN_CACHE_ENTRIES = new Set([
  'nightly', 'fsevents-probe', 'path-budget', 'tools', 'audit-db', 'audit-staging', 'audit-tools',
]);
const USAGE = 'usage: test-cache-retention.js [--if-due <ms>] [--budget-ms <ms>] [--dry-run]';

function out(line) { process.stdout.write(`${line}\n`); }

// resolveMinFreeBytes(env) -> the floor in bytes. A malformed override is ignored (the
// default stands) rather than treated as 0, so a typo cannot silently disable the floor.
function resolveMinFreeBytes(env) {
  const raw = env ? env[MIN_FREE_ENV] : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_MIN_FREE_BYTES;
  const value = Number(String(raw).trim());
  if (!Number.isSafeInteger(value) || value < 0) return DEFAULT_MIN_FREE_BYTES;
  return value;
}

// filesystemFreeBytes(target) -> free bytes on the filesystem holding `target`, probing
// the nearest existing ancestor when `target` itself does not exist yet (the cache dir
// may not). null when no ancestor can be stat-ed. Never throws.
function filesystemFreeBytes(target) {
  let probe = path.resolve(target);
  for (;;) {
    try {
      const stat = fs.statfsSync(probe);
      const bytes = Number(stat?.bavail) * Number(stat?.bsize);
      return Number.isFinite(bytes) ? bytes : null;
    } catch {
      // expected: this level does not exist yet -- walk up to one that does
    }
    const parent = path.dirname(probe);
    if (parent === probe) return null;
    probe = parent;
  }
}

function underPressure(target, minFreeBytes) {
  if (!(Number.isFinite(minFreeBytes) && minFreeBytes > 0)) return false;
  const free = filesystemFreeBytes(target);
  return free !== null && free < minFreeBytes;
}

function parseArgs(argv) {
  const opts = { ifDueMs: null, budgetMs: null, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') { opts.dryRun = true; continue; }
    if (arg !== '--if-due' && arg !== '--budget-ms') throw new Error(`${USAGE}\nunknown argument: ${arg}`);
    const value = Number(argv[index + 1]);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${USAGE}\n${arg} needs a non-negative integer`);
    if (arg === '--if-due') opts.ifDueMs = value; else opts.budgetMs = value;
    index += 1;
  }
  return opts;
}

// HOME first (that is what the tests and the nightly isolate with), then os.homedir()'s
// own lookup for a process started without one.
function homeDir(env) {
  const home = env && typeof env.HOME === 'string' && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  return home;
}

// isNestedRun(env) -> true when this process was started from inside a `node --test`
// file child (NODE_TEST_CONTEXT is Node's own per-child marker; lib-test-env.js deletes
// it for its hermetic children precisely because it is the reliable "I am a test child"
// signal). The retention step is called from tools/test-gate.sh, and the suite's own tests
// run gates: a nested gate, a fixture gate, or any other gate started by a test must
// never walk -- let alone delete from -- the machine's real ~/.cache. Those runs resolve
// their cache dir from the ambient HOME, so the guard is what keeps a test's gate from
// spending the caller's 15 s budget on the host's real result cache and nightly root.
// A top-level gate (the pre-commit hook, the nightly job) is not a test
// child and is unaffected.
function isNestedRun(env) {
  return Boolean(env) && typeof env.NODE_TEST_CONTEXT === 'string' && env.NODE_TEST_CONTEXT !== '';
}

function readState(statePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {}; // expected: no state yet (or an unreadable one) -- the next run is due
  }
}

function writeState(statePath, state) {
  const temp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state));
  fs.renameSync(temp, statePath);
}

// acquireLock -> true when this process now owns the lock dir, false when another run
// holds a fresh one. A lock dir whose mtime is older than LOCK_STALE_MS is a crashed
// run's and is reclaimed; a reclaim race that loses just reports busy.
function acquireLock(lockDir, nowMs) {
  try {
    fs.mkdirSync(lockDir);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  let stat = null;
  try {
    stat = fs.statSync(lockDir);
  } catch {
    stat = null; // expected: the holder released it between mkdir and stat
  }
  if (!stat || nowMs - stat.mtimeMs <= LOCK_STALE_MS) return false;
  try {
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir);
    return true;
  } catch {
    return false; // expected: another process reclaimed the same stale lock first
  }
}

function releaseLock(lockDir) {
  try {
    fs.rmSync(lockDir, { recursive: true, force: true });
  } catch { /* expected: the lock is already gone -- nothing to release */ }
}

function listDirs(parent) {
  try {
    return fs.readdirSync(parent).sort();
  } catch {
    return []; // expected: no such store on this host
  }
}

// warnOrphanCacheDirs(parent) -> the names it warned about. The dirs directly under
// <home>/.cache/ctm-memda that neither this repo nor its nightly produce are the
// agent-made surpluses left by earlier runs. They are
// NEVER removed here -- only named once, on stderr -- because there is no producer to
// consult about their lifetime. Cost is one readdir + one lstat per entry: no recursive
// walk and no size, which is why a full recursive du is deliberately not run (a
// recursive du over the whole tree is exactly the kind of walk this script must not do
// inside a gate). Advisory only; returns the list for callers/tests.
function warnOrphanCacheDirs(parent, { now = new Date(), warn = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const cutoffMs = now.getTime() - ORPHAN_AGE_MS;
  const stale = [];
  for (const name of listDirs(parent)) {
    if (KNOWN_CACHE_ENTRIES.has(name)) continue;
    try {
      const stat = fs.lstatSync(path.join(parent, name));
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (stat.mtimeMs >= cutoffMs) continue;
      stale.push(name);
    } catch {
      continue; // expected: the entry vanished between readdir and lstat
    }
  }
  if (stale.length) {
    const shown = stale.slice(0, 20);
    warn(`[test-cache-retention] warning: ${stale.length} unknown dir(s) under ${parent} older than 3 d are never auto-removed: ${shown.join(', ')}${stale.length > shown.length ? ', ...' : ''}`);
  }
  return stale;
}

// The run dir a live pointer still needs. last-run.json is
// `{ schema: 1, receipt: '<runId>.json', receiptSha256 }` (tools/nightly-receipt.js
// publishLastPointer) and the receipt ids are `<prepared runId>-pending` /
// `-final`, while the run dir itself is `<prepared runId>` -- so both spellings are
// protected, and the receipt's own phase logs (re-hashed by validateNightlyReceipt
// within its 36 h window) stay readable.
function protectedRunDirs(dir) {
  try {
    const pointer = JSON.parse(fs.readFileSync(path.join(dir, 'last-run.json'), 'utf8'));
    const name = pointer && typeof pointer.receipt === 'string' ? path.basename(pointer.receipt, '.json') : '';
    if (!name) return [];
    const names = new Set([name, name.replace(/-(?:pending|final)$/, '')]);
    names.delete('');
    return [...names].map((candidate) => path.join(dir, candidate));
  } catch {
    return []; // expected: no pointer (the nightly never ran here) or an unreadable one
  }
}

// run({ opts, cacheDir, nightlyRoot, state, startedMs, minFreeBytes, deps }) ->
// { counts, complete, cursor } -- the ordered steps. Never throws: a failing step is
// reported on stderr and marks the run incomplete.
//
// `complete` and "keep stepping" are DIFFERENT flags. `complete` records the run's
// honesty (a shard cursor is still outstanding, or the budget ran out); `stopped` is what
// skips later steps. Before this split a shard cursor left by step 1 set complete=false
// and silently skipped every later step, so on a big result cache the multi-GB run dirs
// were never pruned under the gate's 15 s budget. Now only budget exhaustion (or a
// throwing step) stops the walk; an outstanding cursor just keeps the run incomplete.
//
// `deps` is a test seam ({ prune, pruneRunDirs, pruneFlakeEvents }) so a unit test can
// hand in a step result -- e.g. a cursor-incomplete prune -- deterministically.
function run({ opts, cacheDir, nightlyRoot, state, startedMs, minFreeBytes = DEFAULT_MIN_FREE_BYTES, deps = {} }) {
  const deadlineMs = opts.budgetMs === null ? Infinity : startedMs + opts.budgetMs;
  const spent = () => Date.now() >= deadlineMs;
  const counts = { removed: 0, unreadable: 0, prepush: 0, runs: 0, nightly: 0 };
  const pruneImpl = deps.prune || prune;
  const pruneRunDirsImpl = deps.pruneRunDirs || pruneRunDirs;
  const pruneFlakeEventsImpl = deps.pruneFlakeEvents || pruneFlakeEvents;
  let complete = true;
  let stopped = false;
  let cursor = state.cursor && typeof state.cursor.shard === 'string' ? state.cursor.shard : '';
  const step = (name, fn) => {
    if (stopped) return;
    if (spent()) { stopped = true; complete = false; return; }
    try {
      fn();
    } catch (error) {
      stopped = true;
      complete = false;
      process.stderr.write(`[test-cache-retention] ${name} failed: ${error?.message || String(error)}\n`);
    }
  };

  // Cheap and first, so the advisory survives a budget-hungry prune below.
  step('orphan-cache-dirs', () => { warnOrphanCacheDirs(path.dirname(nightlyRoot)); });
  step('prune', () => {
    const result = pruneImpl({ dir: cacheDir, deadlineMs, startShard: cursor });
    counts.removed += result.removed;
    counts.unreadable += result.unreadable;
    if (result.nextShard) { cursor = result.nextShard; complete = false; }
  });
  step('pruneFlakeEvents', () => { pruneFlakeEventsImpl({}); });
  // Every deletion below passes deadlineMs: one removal is an rmSync over a whole run
  // dir, so an unbounded surplus loop is minutes of synchronous I/O inside the CALLER. A
  // run that stops early stays incomplete, and the next due run deletes what is left.
  step('runs/prepush', () => {
    const result = pruneRunDirsImpl(path.join(cacheDir, 'runs', 'prepush'),
      { keep: PREPUSH_KEEP, maxAgeMs: PREPUSH_MAX_AGE_MS, deadlineMs, minFreeBytes });
    counts.prepush += result.removed.length;
    if (spent()) complete = false;
  });
  // Every OTHER kind under runs/ (browser-selected, ...), which otherwise had no entry
  // here at all: its own self-prune is keep 20/14 d, so a per-kind pass at keep 3/3 d is
  // what actually bounds it.
  step('runs/*', () => {
    const runsRoot = path.join(cacheDir, 'runs');
    for (const kind of listDirs(runsRoot)) {
      if (kind === 'prepush') continue;
      if (spent()) { complete = false; return; }
      counts.runs += pruneRunDirsImpl(path.join(runsRoot, kind),
        { keep: RUNS_KEEP, maxAgeMs: RUNS_MAX_AGE_MS, deadlineMs, minFreeBytes }).removed.length;
    }
  });
  step('nightly', () => {
    for (const name of listDirs(nightlyRoot)) {
      if (spent()) { complete = false; return; }
      const dir = path.join(nightlyRoot, name);
      for (const pass of [
        { parent: dir, options: { keep: NIGHTLY_KEEP, maxAgeMs: NIGHTLY_MAX_AGE_MS, match: RUN_DIR_RE, protect: protectedRunDirs(dir) } },
        { parent: path.join(dir, 'publication'), options: { keep: PUBLICATION_KEEP } },
        { parent: path.join(dir, 'scoped-release'), options: { keep: SCOPED_RELEASE_KEEP } },
      ]) {
        counts.nightly += pruneRunDirsImpl(pass.parent, { ...pass.options, deadlineMs, minFreeBytes }).removed.length;
        if (spent()) { complete = false; return; }
      }
    }
  });
  return { counts, complete, cursor };
}

function main(argv, { env = process.env, now = () => Date.now() } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error?.message || String(error)}\n`);
    return 2;
  }
  const startedMs = now();
  // A nested/test run is a no-op BEFORE anything is resolved, read or created: the gate
  // its own suite starts must never touch the machine cache (see isNestedRun).
  if (isNestedRun(env)) {
    out('[test-cache-retention] skipped (nested test run)');
    return 0;
  }
  const cacheDir = defaultCacheDir({ env });
  const nightlyRoot = path.join(homeDir(env), '.cache', 'ctm-memda', 'nightly');
  const minFreeBytes = resolveMinFreeBytes(env);
  const statePath = path.join(cacheDir, STATE_NAME);
  const lockDir = path.join(cacheDir, LOCK_NAME);
  try {
    const state = readState(statePath);
    // --if-due is a "not lately" guard, not a reason to sit out disk pressure: when the
    // volume is under the floor the run is due NOW whatever the state says.
    if (opts.ifDueMs !== null && !underPressure(cacheDir, minFreeBytes)) {
      const lastMs = Date.parse(state.lastCompletedAt || '');
      if (Number.isFinite(lastMs) && startedMs - lastMs < opts.ifDueMs) {
        out('[test-cache-retention] not due');
        return 0;
      }
    }
    if (opts.dryRun) {
      // Reads only: nothing is created, removed or rewritten.
      out(`[test-cache-retention] dry-run cache=${cacheDir} prepush=${listDirs(path.join(cacheDir, 'runs', 'prepush')).length} nightly=${listDirs(nightlyRoot).length}`);
      return 0;
    }
    fs.mkdirSync(cacheDir, { recursive: true });
    if (!acquireLock(lockDir, startedMs)) {
      out('[test-cache-retention] busy');
      return 0;
    }
    let result;
    try {
      result = run({ opts, cacheDir, nightlyRoot, state, startedMs, minFreeBytes });
      writeState(statePath, result.complete
        ? { lastCompletedAt: new Date(startedMs).toISOString(), cursor: { shard: '' } }
        : { lastCompletedAt: state.lastCompletedAt ?? null, cursor: { shard: result.cursor } });
    } finally {
      releaseLock(lockDir);
    }
    out(`[test-cache-retention] removed rows=${result.counts.removed} unreadable=${result.counts.unreadable} prepush=${result.counts.prepush} runs=${result.counts.runs} nightly=${result.counts.nightly} complete=${result.complete} ms=${Date.now() - startedMs}`);
    return 0;
  } catch (error) {
    // REPORT: a retention failure is never the caller's failure.
    process.stderr.write(`[test-cache-retention] failed: ${error?.message || String(error)}\n`);
    return 0;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  main, run, protectedRunDirs, warnOrphanCacheDirs, resolveMinFreeBytes, parseArgs, isNestedRun,
  STATE_NAME, LOCK_NAME, LOCK_STALE_MS, MIN_FREE_ENV, DEFAULT_MIN_FREE_BYTES, KNOWN_CACHE_ENTRIES,
};
