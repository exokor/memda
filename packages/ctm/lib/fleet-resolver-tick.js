'use strict';
// The CTM-side half of the fleet-sync resolver — the two hooks the origin follower calls on every
// tick: `busy()` (is a resolver already running on this box?) and `after()` (read the verdict the
// tick just wrote and act on it).
//
// This module owns NO decisions: `decide()`/`start()`/`apply()` live in lib/fleet-resolver.js and are
// pure/injected there. Everything here is I/O — resolve the git common dir, read
// `<common>/landing/sync-state.json` and the job record it names, read `resolver.json`, and hand the
// three to `decide()`.
//
// Async I/O only, on purpose: this runs on CTM's main thread, so bin/main-thread-lint.js must never
// see a sync fs/child_process call here. The one git call (`rev-parse --git-common-dir`) goes through
// execFile promisified to a local alias — the same shape lib/codesign-identity.js uses.
//
// The launcher is
// lib/process-launch.js's execFile, NOT node:child_process's. This module is reachable from
// lib/landing-fix-sessions.js's 30 s timer (up to AUTO_CLOSE_MAX `git merge-base --is-ancestor` calls a
// pass), and on Linux libuv forks on the calling thread, so a large-heap CTM paid a page-table copy of its
// whole heap per probe (among the longest main-thread blocks observed). process-launch
// forwards every call to workers/spawn-broker-process.js on the brokered path and is otherwise a
// byte-for-byte pass-through, so this is a one-line binding swap. `promisify` picks up
// `execFile[util.promisify.custom]` (lib/process-launch.js:413), so `execFileAsync` keeps resolving
// `{ stdout, stderr }` exactly as before.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('./process-launch');
const { promisify } = require('node:util');
const resolver = require('./fleet-resolver');

const execFileAsync = promisify(execFile);
// A rev-parse is local and instant; anything slower is a broken repo, not a slow one.
const GIT_TIMEOUT_MS = 5000;
// A `current` record in one of these states owns the box's resolver slot. Mirrors
// lib/fleet-resolver.js's own LIVE_STATES (not exported there — repeated rather than widening).
const LIVE_STATES = Object.freeze(['starting', 'resolving']);
// Queue/job ids are Crockford-base32 (`lib/landing/queue.js`); this only keeps a corrupt sync-state
// file from pointing the read at a path outside `<common>/landing/jobs/`.
const JOB_ID_RE = /^[A-Za-z0-9_-]+$/;

/** The one async git read this module needs: stdout, trimmed. Throws on a non-zero exit. */
async function runGitAsync(args, { cwd, timeout = GIT_TIMEOUT_MS } = {}) {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout, encoding: 'utf8' });
  return String(stdout == null ? '' : stdout).trim();
}

// `--git-common-dir` cannot change while this process runs; memoize only successes, like
// lib/landing/git.js `commonDir`. Keyed by resolved repoRoot so a test can hand over a temp dir.
const COMMON_DIR_CACHE = new Map();

async function resolveCommonDir(repoRoot, runGit) {
  const key = path.resolve(String(repoRoot || ''));
  const cached = COMMON_DIR_CACHE.get(key);
  if (cached !== undefined) return cached;
  const value = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoRoot });
  const resolved = String(value == null ? '' : value).trim();
  if (resolved) COMMON_DIR_CACHE.set(key, resolved);
  return resolved;
}

/** Read and parse one JSON file; a missing or unreadable one is `null`, never a throw. */
async function readJson(file) {
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (error) {
    /* expected: the file has not been written yet (or is mid-rename) -> "nothing to read" */
    void error;
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    /* REPORT: a torn/corrupt state file must never stop the tick; the next write heals it */
    void error;
    return null;
  }
}

/**
 * The follower's per-tick resolver hooks (injected into lib/fleet-origin-follower.js `start`).
 *
 *   repoRoot  the checkout whose `<common>/landing/` holds sync-state.json, resolver.json and jobs/;
 *   publish   the normalized `config.publish` (`resolve`, `resolveAgent`, `resolveMaxMinutes`);
 *   deps      the effects lib/fleet-resolver.js `start`/`apply` call, plus `sessionAlive(id)`;
 *   now       the tick's clock (ms epoch), so `decide()` stays pure;
 *   log       one line per resolver action;
 *   runGit    injectable async git (`(args, { cwd }) -> stdout`) — production is `runGitAsync`.
 *
 * Returns `{ busy, after }`. Both resolve; a git/fs failure inside `busy()` reads as "not busy"
 * (the tick then runs `land sync`, which is where the truth comes from), and a throw out of `after()`
 * is caught by the follower and reported in its tick line.
 */
function createResolverTick({ repoRoot = '', publish = null, deps = {}, now = Date.now, log = (line) => console.log(line), runGit = runGitAsync } = {}) {
  const effects = deps || {};
  let commonPromise = null;
  const commonDir = () => {
    if (!commonPromise) commonPromise = resolveCommonDir(repoRoot, runGit).catch((error) => {
      /* HANDLE: an unresolvable common dir reads as "no landing state" — the tick just runs land sync */
      void error;
      return '';
    });
    return commonPromise;
  };

  /** A live resolver (state `starting|resolving`) with a session CTM still holds owns the slot. */
  async function busy() {
    const common = await commonDir();
    if (!common) return false;
    const state = await resolver.readState(common);
    const current = state && state.current;
    if (!current || !LIVE_STATES.includes(current.state)) return false;
    // A /fleet-sync session that claimed this key is resolving it; the tick must not run land sync under it.
    if (resolver.claimedBySession(current)) return true;
    try {
      return Boolean(await effects.sessionAlive(current.sessionId));
    } catch (error) {
      /* HANDLE: an unreadable session map reads as "not alive" -> not busy, so the tick runs land sync */
      void error;
      return false;
    }
  }

  /** Read the tick's verdict and execute whatever `decide()` says. */
  async function after() {
    const common = await commonDir();
    if (!common) return;
    const syncState = await readJson(path.join(common, 'landing', 'sync-state.json'));
    if (!syncState || typeof syncState !== 'object') return; // no sync has run yet -> nothing to decide
    const jobId = syncState.lastSync && syncState.lastSync.jobId ? String(syncState.lastSync.jobId) : '';
    const job = jobId && JOB_ID_RE.test(jobId)
      ? await readJson(path.join(common, 'landing', 'jobs', `${jobId}.json`))
      : null;
    const resolverState = await resolver.readState(common);
    const decision = resolver.decide({
      syncState,
      resolverState,
      job,
      publish,
      now: now(),
      sessionAlive: effects.sessionAlive,
    });
    if (!decision || decision.action === 'none') return;
    await resolver.apply({ decision, repoRoot, commonDir: common, deps: effects });
    log(`origin-follow: resolver ${decision.action} (${decision.reason})`);
  }

  return { busy, after };
}

module.exports = {
  GIT_TIMEOUT_MS,
  LIVE_STATES,
  createResolverTick,
  resolveCommonDir,
  runGitAsync,
};
