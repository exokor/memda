'use strict';
// The CTM origin follower.
//
// "the pull half runs itself". ONE unref'd interval per process; each tick runs the
// repository's OWN `land sync --pull-only --json`, so there is never a second implementation
// of the fetch/fast-forward machine — and `land sync` itself schedules the idle restart (via
// lib/fleet-update.js `scheduleLocalApply`) when it moves main. A tick that is still running when
// the next one fires is SKIPPED, never stacked; the timer callback never throws, so a failed child
// cannot kill the loop.
//
// The SAME tick also runs
// the box-local ACCOUNTING PASS (`land account --json`), so a mirror — which has no runner and
// therefore no other landing beat at all — asks "is every job record here accounted for?" every 15
// minutes. It is a child process for the reason above (the landing readers are synchronous), a no-op
// on a box with no landing store, and read-only: it writes `<root>/accounting.json` and nothing else.
//
// The follower is a NO-OP (a handle carrying a `reason`, armed with no timer) whenever this process
// must not pull for this checkout:
//   dev-<tag>    a dev instance never touches the real repository's main;
//   not_landing_writer  the INSTANCE role the caller resolved (`lib/api/fleet.js`, lib/instance-role.js)
//                   is `test`/`dev`/unknown-without-opt-in — a test-booted CTM server's repoRoot is the
//                   checkout itself, so its `land sync` would write the REAL shared landing store
//
//   not_configured the target tree's `.ctm.json` has no `landing.publish` — the check is only in force
//                   where the repository opted in;
//   follow_disabled `landing.publish.follow === false` — the box wants publish without the pull half;
//   not_main     repoRoot is not a git checkout whose current branch is `main` (a scratch repo, a
//                release checkout, or a session worktree on a feature branch).
//
// The verdict of a NORMAL tick is recorded by `land sync` itself, not here: `<common>/landing/
// sync-state.json` (`recordSyncVerdict`), which is what the box's own `/api/fleet/status` reads back
// as `originSync.lastSync`.
//
// The ONE exception. While a live
// restart inhibitor carries the `build` scope, a tick does NOT spawn `land sync` — a crash respawn
// after the fast-forward would boot a DIFFERENT build, which is the change an external data-dir
// reader cannot absorb — and instead records `lastDeferral: { at, inhibitedBy }` in the SAME
// `sync-state.json` file, in its OWN field, so a status reader can see why the checkout is frozen.
// It never writes `lastSync`: that field is `land sync`'s verdict and a reader switches on its
// `verdict` (lib/fleet-update.js:357-358). The next tick after release runs normally.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadTargetLandingConfig } = require('./landing/config');
const { runGitRaw, commonDir } = require('./landing/git');
// The restart-inhibitor registry — its SYNCHRONOUS reader (`listSync`) is the ONE
// classifier (parseEntry/classifyEntry), so the follower reuses it rather than re-deriving "live".
const restartInhibitors = require('./restart-inhibitors');
// The SHARED role read — `.ctm.json#landing.integrator` names the integrator and
// local git config `landing.boxId` names this clone. A mirror never merges and never pushes.
const integrator = require('./landing/integrator');
// (the stale-worktree re-mint): the ONE landing-writer role predicate, so `land sync` (which
// writes refs/landing and sync-state) runs only on a real instance. `isLandingWriterRole` is the same
// predicate the fixer/reaper gates use, reached through the split entry that owns it.
const { isLandingWriterRole } = require('./landing-fix-sessions');

// Default cadence: 900 000 ms = 15 min. The normalized config always carries a positive
// integer, so this is only the defensive fallback for a caller that injects a hand-built config.
const DEFAULT_FOLLOW_INTERVAL_MS = 900000;
// The pull is bounded — a fetch that has not finished in 120 s is killed (the child, not this
// process), and the next tick starts fresh.
const LAND_TIMEOUT_MS = 120000;
// The accounting pass is a local census — no network, no gate — so it shares the pull's
// 120 s bound. It is bounded for the same reason: a wedged child must never hold the tick open.
const ACCOUNT_TIMEOUT_MS = 120000;
// The repo-relative path of the CLI this follower drives, from the repository root.
const LAND_SCRIPT_REL = path.join('packages', 'ctm', 'bin', 'land.js');

/** Absolute path of the `land` CLI inside `repoRoot` — the process the follower spawns. */
function landScriptPath(repoRoot) {
  return path.join(String(repoRoot || ''), LAND_SCRIPT_REL);
}

/**
 * The follower's argv. `--pull-only` never merges and never pushes (a diverged box is
 * reported `diverged` with `hint: land sync`, exit 1, for a human to run), and `--json` makes the
 * verdict machine-readable instead of parsed out of a human line.
 *
 * When the resolver policy is `session` the follower runs the FULL `land sync`,
 * which merges a clean divergence and pushes it itself — the resolver session only exists for the
 * conflict/gate_failed case (see `start`).
 */
function landArgv({ pullOnly = true } = {}) {
  return pullOnly ? ['sync', '--pull-only', '--json'] : ['sync', '--json'];
}

/**
 * The accounting pass's own child argv — `--json` for a machine summary.
 * Read-only: the child writes `<root>/accounting.json` and never touches `queue.json`.
 */
function accountArgv() {
  return ['account', '--json'];
}

/** A checkout's landing store (`<git common dir>/landing`), or '' when `repoRoot` is not a checkout. */
function landingStoreOf(repoRoot) {
  try {
    return path.join(commonDir(repoRoot), 'landing');
  } catch {
    // HANDLE: not a repository (or no git on PATH) — there is no store to census, which is the no-op
    return '';
  }
}

/**
 * True iff `repoRoot` has a landing store to census. Read SYNCHRONOUSLY so a box without one pays no
 * `await` at all: the tick that runs the pull keeps its exact pre-change suspension count, and a
 * store-less box (a scratch checkout, a session worktree) never schedules a census it cannot answer.
 * The pass itself takes the queue mutex, which mkdirs its root — a census must never create the store
 * it is meant to report on, so this guard is also what keeps the pass read-only on an empty box.
 */
function hasLandingStore(repoRoot) {
  const store = landingStoreOf(repoRoot);
  return Boolean(store) && fs.existsSync(store);
}

/** The pass's one log line: its four counters, or why the child produced no summary at all. */
function accountLine(stdout, code) {
  try {
    const counts = JSON.parse(String(stdout == null ? '' : stdout).trim()).counts;
    if (counts) {
      return `account drainable=${counts.drainable} handedOff=${counts.handedOff} closed=${counts.closed} unaccounted=${counts.unaccounted}`;
    }
  } catch (error) {
    /* expected: a failed child (or a stray progress line on stdout) is not a summary — reported below */
    void error;
  }
  return `account unknown (exit ${code == null ? '?' : code})`;
}

/**
 * The production accounting tick: `process.execPath <repoRoot>/packages/ctm/bin/land.js account
 * --json`, the same shape and for the same reason as `runLandOnce` — every `lib/landing/*` reader is
 * synchronous and separately exempted in `lib/main-thread-lint-exemptions.json` as "CLI-only, never on
 * the CTM request path", so the census must not run on this process's event loop.
 *
 * Resolves (never rejects) with one log line, or `null` for the no-op case: a box with no landing
 * store. The guard is not politeness — the pass takes the queue mutex, which mkdirs its root, and a
 * census must never create the store it is meant to report on.
 */
function runAccountOnce({ repoRoot = '', timeoutMs = ACCOUNT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    if (!hasLandingStore(repoRoot)) {
      resolve(null);
      return;
    }
    let child = null;
    try {
      child = spawn(process.execPath, [landScriptPath(repoRoot), ...accountArgv()], {
        cwd: repoRoot, env, timeout: timeoutMs, shell: false, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (error) {
      resolve(`account unknown (${(error && error.message) || String(error)})`);
      return;
    }
    let stdout = '';
    let settled = false;
    const finish = (line) => { if (!settled) { settled = true; resolve(line); } };
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.on('error', (error) => finish(`account unknown (${(error && error.message) || String(error)})`));
    child.on('close', (code) => finish(accountLine(stdout, code)));
  });
}

/** The verdict out of `land sync --json`'s stdout; '' when it is not a payload we understand. */
function verdictOf(stdout) {
  const text = String(stdout == null ? '' : stdout).trim();
  if (!text) return '';
  try {
    const payload = JSON.parse(text);
    return payload && typeof payload.verdict === 'string' ? payload.verdict : '';
  } catch {
    // HANDLE: a child killed mid-write (or a stray progress line on stdout) is not a verdict — the
    // tick reports "unknown" and the next tick tries again.
    return '';
  }
}

/**
 * The production tick body: `process.execPath <repoRoot>/packages/ctm/bin/land.js sync
 * [--pull-only] --json`, cwd `repoRoot`, no shell, killed after `timeoutMs`. Resolves (never rejects)
 * with `{ verdict, code, error }` so a spawn failure is reported like any other bad verdict.
 */
function runLandOnce({ repoRoot = '', timeoutMs = LAND_TIMEOUT_MS, env = process.env, pullOnly = true } = {}) {
  return new Promise((resolve) => {
    let child = null;
    try {
      child = spawn(process.execPath, [landScriptPath(repoRoot), ...landArgv({ pullOnly })], {
        cwd: repoRoot, env, timeout: timeoutMs, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ verdict: '', code: null, error: (error && error.message) || String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (payload) => { if (!settled) { settled = true; resolve(payload); } };
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => finish({ verdict: '', code: null, error: (error && error.message) || String(error) }));
    child.on('close', (code, signal) => finish({
      verdict: verdictOf(stdout),
      code: Number.isInteger(code) ? code : null,
      signal: signal || null,
      stderr: stderr.trim(),
    }));
  });
}

/**
 * One log line per tick, stamped with the caller's clock (`now`) so a 15-minute cadence is readable
 * in a long log: the verdict when the child produced one, else why it did not.
 */
function tickLine(at, result) {
  const when = new Date(Number(at) || 0).toISOString();
  const verdict = String((result && result.verdict) || '');
  if (verdict) return `${when} origin-follow: sync ${verdict}`;
  const detail = (result && result.error) || (result && result.signal) || `exit ${(result && result.code) == null ? '?' : result.code}`;
  return `${when} origin-follow: sync unknown (${detail})`;
}

/** True iff `repoRoot` is a git work tree whose current branch is `main` (the fleet target). */
function isOnMain(repoRoot) {
  try {
    const inside = runGitRaw(repoRoot, ['rev-parse', '--is-inside-work-tree']);
    if (inside.status !== 0 || inside.stdout.trim() !== 'true') return false;
    const branch = runGitRaw(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return branch.status === 0 && branch.stdout.trim() === 'main';
  } catch {
    // HANDLE: no git on PATH, or a path that cannot be spawned in — "not a main checkout", which is
    // the no-op answer, never a throw out of boot.
    return false;
  }
}

/**
 * The holds that must pause the pull — every LIVE inhibitor carrying the `build` scope, plus
 * any `invalid` entry.
 *
 * The predicate is the decision's own words ("a live inhibitor with scope build"), NOT `covering`: that
 * door ask seeds `restart`/`memda` before `build` (lib/restart-inhibitors.js:326-330) and
 * `coversRestart` (:335-340) then accepts a restart-/memda-only hold too — so it would pause on the
 * very inhibitors the rule says must not (`restart`-only, `memda`-only). `listSync` is the registry's
 * OWN classifier (parseEntry/classifyEntry, :291-322), reused here, never re-implemented.
 *
 * An `invalid` entry is a FAULT the registry reports rather than hides (:296-299 — an unreadable
 * registry "would silently let a restart through"), so it defers too: reading it as "no holds"
 * would silently let the checkout move, exactly the failure this rule exists to stop.
 */
function buildHolders({ dir, inhibitors = restartInhibitors } = {}) {
  let entries;
  try {
    entries = inhibitors.listSync({ dir });
  } catch (error) {
    // HANDLE: `listSync` documents it never throws; a throw is nevertheless a fault, and a fault
    // defers (the same fail-closed reading as an `invalid` entry below).
    void error;
    return [{ state: 'invalid', file: String(dir || ''), error: 'registry unreadable' }];
  }
  return entries.filter((entry) => entry.state === 'invalid'
    || (entry.state === 'live' && Array.isArray(entry.scopes) && entry.scopes.includes('build')));
}

/** The ids named on the deferral line/record: a live hold's id, else the invalid entry's file. */
function holderIds(holders) {
  return holders.map((entry) => String(entry.id || entry.file || 'invalid'));
}

/**
 * Record the deferral in `<common>/landing/sync-state.json` — the file the box's own
 * `/api/fleet/status` reads back (lib/fleet-update.js:331-360) — in its OWN `lastDeferral` field.
 *
 * It is deliberately NOT `lastSync`. `lastSync` is `land sync`'s verdict, written by
 * `recordSyncVerdict` (lib/landing/sync.js:112-117) as `{verdict, at, fenceOid, attemptedAt}`, and a
 * reader may switch on `verdict` (lib/fleet-update.js:357-358 serves it verbatim as
 * `originSync.lastSync`); overwriting it would replace a real last result with a value that reader
 * has never seen.
 *
 * `lastDeferral` is written on the deferral path ONLY, and is left STALE on purpose: the follower
 * writes nothing on an ordinary tick, so a later sync never rewrites it. Currency is still decidable
 * without a write — `lastSync.at` is stamped by the very sync that ran after the release, so
 * `lastSync.at > lastDeferral.at` exactly when the checkout has moved since the deferral was
 * recorded. Clearing it instead would mean a write on EVERY ordinary tick, i.e. a lost-update window
 * against a concurrent `land sync` sharing this file, for a reader that does not exist yet.
 *
 * Read-merge-atomic-write mirrors `writeSyncState` (lib/landing/sync.js:90-95) because
 * main-thread-lint's `cliOnlyModules` list forbids requiring `lib/landing/sync.js` from this module;
 * `lib/landing/state.js` is its unwrapped helper and is not on that list. Lazy + best-effort: the
 * deferral is already on the tick's log line, and a failed status write must never turn one deferred
 * tick into a dead timer.
 */
function recordDeferredSync({ repoRoot = '', ids = [], now = Date.now() } = {}) {
  try {
    const common = commonDir(repoRoot);
    if (!common) return;
    // Lazy: only a deferred tick pays for the (heavier) state writer.
    const { readJsonSafe, writeJsonAtomic } = require('./landing/state');
    const file = path.join(common, 'landing', 'sync-state.json');
    writeJsonAtomic(file, {
      ...(readJsonSafe(file) || {}),
      lastDeferral: { at: new Date(Number(now) || 0).toISOString(), inhibitedBy: ids },
    });
  } catch (error) {
    // HANDLE: the deferral is already on this tick's log line; a lost status record is not a tick failure.
    void error;
  }
}

/**
 * Arm the follower. Returns `{ stop(), started, reason, intervalMs }`; `started: false` with a
 * `reason` means this process must not follow (see the module header). Never throws.
 *
 * Injected surfaces (all optional, production defaults in parentheses):
 *   loadConfig       (lib/landing/config.js `loadTargetLandingConfig`) — read from the TARGET tree
 *   runLand          (`runLandOnce`) — `({ repoRoot, timeoutMs, env, pullOnly }) -> Promise<{ verdict, code }>`
 *   accountTick      (`runAccountOnce`) — `({ repoRoot, timeoutMs, env }) -> Promise<string|null>`
 *   resolverTick     (lib/fleet-resolver-tick.js) — `{ busy, after }`, both async
 *   setIntervalImpl  (`setInterval`) — the ONE timer, unref'd when the host returns a Timeout
 *   now              (`Date.now`) — the tick log's clock
 *   log              (`console.log`) — one line per tick
 */
function start({
  repoRoot = '',
  dataDir = '',
  port = null,
  env = process.env,
  // This box's INSTANCE role (lib/instance-role.js), resolved ONCE by `lib/api/fleet.js`
  // (AGAINST its own data dir) and passed in. The caller owns the fail-closed default, so there is
  // exactly ONE answer per process; a caller that passes none keeps its previous behaviour.
  instanceRole = undefined,
  loadConfig = loadTargetLandingConfig,
  runLand = runLandOnce,
  accountTick = runAccountOnce,
  resolverTick = null,
  // The restart-inhibitor registry read and the deferral record — both injectable so a test
  // drives a `fs.mkdtempSync` registry dir with no real holds and no real sync-state file.
  inhibitors = restartInhibitors,
  inhibitorDir = null,
  recordDeferred = recordDeferredSync,
  setIntervalImpl = setInterval,
  now = Date.now,
  log = (line) => console.log(line),
} = {}) {
  const root = String(repoRoot || '');
  // `land sync` schedules the idle restart only when its env names this CTM (CTM_DATA_DIR +
  // CTM_PORT, lib/fleet-update.js scheduleLocalApply guard (a)). The process env cannot be trusted
  // to carry them: the service manager's plist may set CTM_PORT but not CTM_DATA_DIR, so a tick
  // can end with restart.reason "no_env". The follower hands the child
  // the values this server actually runs with. The follower keeps no state of its own: the verdict
  // lives in the landing sync state, written by `land sync` itself.
  const childEnv = { ...(env || {}) };
  if (dataDir) childEnv.CTM_DATA_DIR = String(dataDir);
  if (port != null && port !== '') childEnv.CTM_PORT = String(port);
  const write = typeof log === 'function' ? log : () => {};

  const noop = (reason) => ({ started: false, reason, intervalMs: 0, stop() {} });

  const tag = String((env && env.CTM_INSTANCE_TAG) || '');
  if (tag.startsWith('dev-')) return noop('dev_instance');
  // a landing writer runs only on a real instance. A test/dev CTM server's repoRoot is the
  // checkout itself, so its `<common>/landing` (and refs/landing, sync-state) IS the shared store — the
  // follower must not run `land sync` there. The role is the caller's to resolve (`lib/api/fleet.js`'s
  // ONE `resolveInstanceRole({ configDir: dataDir })` per boot, fail closed); checked here BEFORE the
  // config read, like the dev-tag case, so a non-writer never even opens the target tree.
  if (instanceRole !== undefined && !isLandingWriterRole(instanceRole)) return noop('not_landing_writer');

  let config = null;
  try {
    config = loadConfig(root);
  } catch (error) {
    // HANDLE: not a repository, no target branch, or an unreadable/invalid `.ctm.json` — there is
    // nothing to follow, and a boot must not fail over an optional background timer.
    void error;
    return noop('config_unreadable');
  }
  const publish = config && config.publish;
  if (!publish) return noop('not_configured');
  if (publish.follow !== true) return noop('follow_disabled');
  if (!isOnMain(root)) return noop('not_main');

  const intervalMs = Number.isInteger(publish.followIntervalMs) && publish.followIntervalMs > 0
    ? publish.followIntervalMs
    : DEFAULT_FOLLOW_INTERVAL_MS;

  // This box's role, read through the SHARED module. A MIRROR's `main` is
  // moved by the pull-only follower and nothing else — it has nothing to merge and no origin to push
  // to (its every other door refuses with `not_integrator`), so it NEVER takes the full-sync path.
  let boxRole = { role: 'integrator', integrator: null, boxId: null, configured: false };
  try {
    boxRole = integrator.role(config, root);
  } catch (error) {
    /* expected: no git on PATH, or a root that cannot be spawned in — "not a mirror", which is
       exactly the previous behaviour, never a throw out of boot */
    void error;
  }
  const mirror = boxRole.role === 'mirror';

  // `session` means this box's own resolver session handles a blocked sync, so the
  // follower runs the FULL `land sync` (merge + gate + push a clean divergence) and arms the resolver
  // hooks below. Anything else (including a missing `resolve` before this change lands) keeps the
  // `--pull-only` behaviour. The full sync is bounded by the gate's own timeout plus 10 min of slack,
  // because it runs the configured gates inside the child. A mirror is excluded outright: pull-only.
  const fullSync = !mirror && publish.resolve === 'session';
  const gate0 = Array.isArray(config.gates) ? config.gates[0] : null;
  const gateTimeoutSeconds = (gate0 && Number(gate0.timeoutSeconds)) || 10800;
  const timeoutMs = fullSync ? gateTimeoutSeconds * 1000 + 600000 : LAND_TIMEOUT_MS;
  const ticker = resolverTick && typeof resolverTick === 'object' ? resolverTick : null;
  // The registry this tick reads. Derived from THIS follower's env/data dir (env is a parameter,
  // lib/restart-inhibitors.js:40-49), so a dev instance and its own data dir get their own registry.
  const holdDir = inhibitorDir || restartInhibitors.registryDir({ env, ...(dataDir ? { dataDir } : {}) });

  let running = false;
  let stopped = false;
  const stamp = () => new Date(Number(now()) || 0).toISOString();

  const tick = async () => {
    if (stopped) return;
    if (running) {
      write(`${stamp()} origin-follow: skipped (previous tick still running)`);
      return;
    }
    running = true;
    try {
      // While a live `build` hold is
      // declared the checkout must not move — a crash respawn after a fast-forward would boot a
      // DIFFERENT build, the one change an external data-dir reader cannot absorb. Skip the
      // pull, record `lastDeferral` in the sync state `/api/fleet/status` reads, and let the next
      // tick after release run normally. The ids are comma-joined into ONE line per tick.
      const holds = buildHolders({ dir: holdDir, inhibitors });
      if (holds.length > 0) {
        const ids = holderIds(holds);
        write(`${stamp()} [fleet-origin-follower] deferred: build inhibited by ${ids.join(',')}`);
        try {
          recordDeferred({ repoRoot: root, ids, now: Number(now()) || 0 });
        } catch (error) {
          // HANDLE: the deferral is already on this tick's line; a fragile injected writer must not
          // turn one deferred tick into a dead timer.
          void error;
        }
      } else if (fullSync && ticker && typeof ticker.busy === 'function' && await ticker.busy()) {
        // A live resolver owns the slot — do not race it with a second land sync; still give
        // it the same `after()` pass the ordinary path gets.
        write(`${stamp()} origin-follow: skipped land sync (resolver active)`);
      } else {
        const result = await runLand({ repoRoot: root, timeoutMs, env: childEnv, pullOnly: !fullSync });
        write(tickLine(Number(now()) || 0, result));
      }
      // The accounting pass — on every tick, on every box, whether or not the pull
      // ran, and AFTER it, so the census reads the tree the sync just moved. The store check is
      // synchronous, so a box with no landing store adds NO await here (the tick's suspension count is
      // exactly what it was before); `null` from the pass means there was nothing to read.
      if (hasLandingStore(root)) {
        const account = await accountTick({ repoRoot: root, timeoutMs: ACCOUNT_TIMEOUT_MS, env: childEnv });
        if (account) write(`${stamp()} origin-follow: ${account}`);
      }
      // The resolver hooks are part of the pull (they can start a session that merges/pushes
      // origin into main), so a live build hold skips them too — otherwise the hold would be defeated
      // by the very session it should be pinning the checkout against.
      if (holds.length === 0 && ticker && typeof ticker.after === 'function') await ticker.after();
    } catch (error) {
      // REPORT: a throwing runLand, accounting pass, or resolver hook is one bad tick, logged with its
      // verdict slot left empty; the timer keeps its cadence and the next tick retries.
      write(`${stamp()} origin-follow: sync unknown (${(error && error.code) || 'error'}: ${(error && error.message) || error})`);
    } finally {
      running = false;
    }
  };

  const timer = setIntervalImpl(() => { void tick(); }, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();

  return {
    started: true,
    reason: 'started',
    intervalMs,
    stop() {
      stopped = true;
      if (timer && typeof clearInterval === 'function') clearInterval(timer);
    },
  };
}

module.exports = {
  DEFAULT_FOLLOW_INTERVAL_MS,
  LAND_TIMEOUT_MS,
  ACCOUNT_TIMEOUT_MS,
  isOnMain,
  landArgv,
  landScriptPath,
  accountArgv,
  hasLandingStore,
  runLandOnce,
  runAccountOnce,
  buildHolders,
  holderIds,
  recordDeferredSync,
  start,
  verdictOf,
};
