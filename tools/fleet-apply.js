#!/usr/bin/env node
'use strict';

// Fleet auto-update — the BOX-side apply helper.
//
// The hub PUSHES one fast-forward bundle to `POST /api/fleet/bundle`; the route parks it in
// `refs/fleet/incoming` and starts THIS process detached, so the apply survives the very CTM
// restart it triggers. Nothing here is driven from the hub — the box owns every step:
//
//   1. claim <dataDir>/fleet/apply.lock (pid lock; a dead holder is reclaimed)
//   2. re-check the preconditions (main, clean, HEAD an ancestor of <to>), record {from,to,startedAt}
//   3. git merge --ff-only refs/fleet/incoming; HEAD must now BE <to>
//   4. install ONLY for the lockfiles that changed, then deps-doctor
//   5. wait for the restart guard to go idle (state waiting_idle)
//   6. POST /api/restart/ctm — NEVER force
//      …unless /readyz ALREADY reports the target: then the restart is skipped entirely
//      because a restart would only repeat the boot the box just did (an
//      incident where an apply POSTed a restart at a process that had booted 0.4 s earlier
//      on the very sha it was deploying);
//   7. confirm /readyz build.sha starts with to.slice(0,12)
//   8. restart Memda too if packages/agent/ changed in from..to
//   9. on any failure in 3/4/7: git reset --hard <from>, re-install, restart forced
//
// `--local`
// reuses the same 1-2-4-8 sequence for a move of MAIN the box made ITSELF (a publish, or a plain
// fast-forward pull), so no bundle exists and:
//
//   * step 3 is SKIPPED — main is already at the target, nothing is merged;
//   * step 2 requires HEAD to EQUAL <to> (else refuse `head_moved`) and reads `from` — the RUNNING
//     build — from `GET /readyz` `build.sha`, falling back to the new tip's first parent (`HEAD^`)
//     only when that read fails, and saying which one it used in the log line;
//   * step 9 is DISABLED: the new tip is already on origin, so a reset would re-diverge the box
//     from it again. A failure ends exit 6 `manual_intervention` with `state.last.reason` set to the
//     cause and HEAD untouched.
//
// adopt-latest — "every move of main schedules an idle restart" and a newer move is never lost:
//   * every idle poll re-reads HEAD; a HEAD that is a DESCENDANT of the current target becomes the new
//     target (log `adopted <old12> -> <new12>`), the lock diff is recomputed (and re-installed only
//     when the adopted range pulls in a lockfile the earlier pass had not installed), and the wait
//     continues;
//   * a move that arrives AFTER the restart was confirmed is not swallowed either: the idle loop runs
//     again for the new target (bounded by MAX_RESTART_LOOPS RESTARTS per process, so a churning main
//     stops loudly rather than looping forever). Adoptions while WAITING for the coalescing policy are
//     deliberately unbounded — main lands p50 6 times an hour (p90 21) and every adoption is
//     exactly what a coalescing wait absorbs; the 24 h `idleMaxMs` deadline still bounds the process;
//   * a HEAD that is NOT a descendant of the target means this apply has been superseded (a rewind, or
//     a different history won) — exit 3 `superseded`;
//   * a second `--local` invocation while the lock is held keeps today's exit 3 `in_progress`; the
//     HOLDER adopts the newer HEAD, so nothing is lost by refusing the newcomer.
//
// Exit codes: 0 updated · 3 refused · 5 rolled_back · 6 manual_intervention.
// Every step prints ONE line to stdout; the route hands stdout to <dataDir>/fleet/apply-<to12>.log.
//
// Steps 5-7 are `packages/ctm/lib/fleet-idle-restart.js` — ONE implementation
// of "wait for idle, restart without force, confirm /readyz", shared with `bin/fleet-sync.js`. This
// file still owns the verdicts, the state writes and the adopt-latest loop around them.
//
// In LOCAL mode the idle-poll hook asks
// `packages/ctm/lib/fleet-restart-coalesce.js` whether main is quiet enough (Q) and the last
// restart old enough (M) before it lets the wait reach the gate — a busy main moves often, and each
// move restarts the box, so this helper coalesces the restarts instead of leaving the wait exposed
// to a degraded window each time. `--now` skips Q/M/W for a move that
// cannot wait; the update gate is still read and still respected, and nothing here ever forces.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn, spawnSync } = require('node:child_process');

const fleetUpdate = require('../packages/ctm/lib/fleet-update');
// The coalescing policy — pure (constants + one verdict function), so the numbers live in one
// reviewable place and this helper only has to feed it what git and the restart ledger say.
const {
  coalesceHoldText, coalesceVerdict, policyFromEnv,
} = require('../packages/ctm/lib/fleet-restart-coalesce');
// "The last primary restart" is the ledger's last line, whatever requester and whatever stage wrote it.
const { restartLedgerPath } = require('../packages/ctm/lib/restart-ledger');
const { readLastLifecycleLine } = require('../packages/ctm/lib/lifecycle-journal');
// The fleet restart's MODE flag, its data-dir layout and its scratch-repository guard now live in
// lib/fleet-update.js — the module that also LAUNCHES this helper (`scheduleFleetIdleRestart`), so the
// launch has no lib -> bin require at all. This file keeps only the DETACHED half (`--idle-restart`).
const {
  FLEET_RESTART_DIR, FLEET_RESTART_VERDICT_FILE, IDLE_RESTART_FLAG, fleetRestartDir, fleetRestartVerdictPath,
} = fleetUpdate;
// Steps 5-7 — the idle gate, the NON-force restart and the /readyz confirmation —
// are ONE module, also used by the fleet-wide idle restart (`land sync --fleet`; see
// `spawnFleetIdleRestart` below — a second copy is how "never force" drifts). The scheduler guards
// (`no_env`/`dev_instance`/`foreign_repo`) stay in fleet-update, where they were.
const {
  gateBlockingCount, httpJson, readyzSha, restartRefusalReason, shortSha, sleep, waitForIdleAndRestart,
  waitForReady,
} = require('../packages/ctm/lib/fleet-idle-restart');
// The post-restart health window — the PULL-mode rollback trigger (a `boot_failed` ledger row for the build we just
// restarted onto) and the rollback restart's own `backup_in_progress` retry (never `abandon_backup`).
const restartHealthWindow = require('../packages/ctm/lib/restart-health-window');
// The durable "restart when idle" intent store — the file the HTTP door writes and this helper serves.
const restartIntentStore = require('../packages/ctm/lib/restart-intent');
const { appendIntentLedger } = restartIntentStore;
const procInfo = require('@memda/shared/platform/proc-info');
// The repo's own entry scripts by probe (tools/ in tools, tools/ in the OSS export), never a literal.
const { binScript, resolveRepoRoot } = require('../packages/shared/repo-root');
// The lockfile lists come from the TREE (packages/shared/lockfiles.js), and the project ids from the layout
// table (tools/lib-repo-layout.js): no package directory name is spelled out here.
const { governedDirs, isWorkspaceTree, ROOT_LOCKFILE } = require('../packages/shared/lockfiles');
const { projectDirs } = require('./lib-repo-layout');
// The no-swap drop-in's two `systemctl --user` calls reach the service manager through the platform
// seam, so this file never spells the manager's program name.
const { systemctlUser } = require('../packages/shared/platform/systemd-user');

const GIT_TIMEOUT_MS = 30000;
/**
 * The bound on the adopt-latest loop, counted in RESTARTS per process:
 * more re-loops than this after a confirmed restart means main is moving faster than this apply can
 * restart, and the run stops loudly. ADOPTIONS WHILE WAITING are not counted — the coalescing policy
 * is what absorbs a landing burst, and main lands p50 6 times an hour (p90 21), so a bound of
 * 5 there would end almost every coalescing wait; `idleMaxMs` (24 h) bounds the process instead.
 */
const MAX_RESTART_LOOPS = 5;

/**
 * The two runtime projects this helper installs for — the ids `tools/lib-repo-layout.js` resolves to
 * `packages/ctm/` + `packages/agent/` in tools and `packages/ctm/` + `packages/agent/` in the export.
 * They, and only they, decide which lockfiles the fleet watches: a tree that grows another first-level
 * package with its own lockfile (tools' `packages/installer/`, `ctm-relay/`) does not make the fleet install
 * for it, because the fleet restarts CTM and Memda and nothing else.
 */
const FLEET_PROJECTS = Object.freeze(['ctm', 'memda']);

/**
 * The watch list for the tree rooted at `root`, in install order: the root lockfile first (it is what
 * an npm workspace hoists everything into), then each runtime project's own lockfile, by project order.
 * Resolved through the layout table — tools yields the root lockfile first and then one per runtime
 * project directory the table names (`tools/lib-repo-layout.js projectDirs()`), the export (a workspace,
 * one lockfile, no per-package files) yields the root lockfile alone. A project this tree does not
 * carry, or one whose lockfile is missing, contributes nothing.
 */
// The WATCH list is the candidate paths, not the ones on disk now: `git diff -- <path>` names a lockfile a
// commit adds or deletes just as well, and the apply (or its rollback pass) may run before the file exists.
function fleetLockfilesFor(root = path.resolve(__dirname, '..')) {
  const rootDir = path.resolve(root);
  if (isWorkspaceTree(rootDir)) return [ROOT_LOCKFILE];
  const dirs = projectDirs(rootDir);
  const out = [ROOT_LOCKFILE];
  for (const project of FLEET_PROJECTS) {
    const dir = dirs[project];
    if (dir && !out.includes(`${dir}/${ROOT_LOCKFILE}`)) out.push(`${dir}/${ROOT_LOCKFILE}`);
  }
  return out;
}

/** THIS tree's watch list (tools: three paths; the export: the single workspace root lockfile). */
const FLEET_LOCKFILES = Object.freeze(fleetLockfilesFor(path.resolve(__dirname, '..')));

/**
 * The native rebuild argv for each project this helper installs for, keyed by the LAYOUT's project id
 * (`tools/lib-repo-layout.js` maps an id to a directory, so tools' `packages/ctm` and the export's
 * `packages/ctm` are the same entry). A project with no native module has no entry.
 */
const NATIVE_REBUILDS = Object.freeze({
  ctm: Object.freeze(['rebuild', 'better-sqlite3', 'node-pty']),
  'memda': Object.freeze(['rebuild', 'better-sqlite3', 'sqlite-vec', 'tree-sitter-bash', '--ignore-scripts=false']),
});

/** The frozen install from `tools/ctm-update:183-189` (ported verbatim, never `npm install`). */
const NPM_CI_ARGS = Object.freeze(['ci', '--no-audit', '--no-fund']);
/** A flag, not a package name: it opts a HOISTED native rebuild's install scripts back in. */
const NATIVE_SCRIPT_FLAG = '--ignore-scripts=false';

/** The package names inside a native rebuild argv, without its `rebuild` verb or its flag. */
function nativeNames(natives) {
  return natives.filter((arg) => arg !== 'rebuild' && arg !== NATIVE_SCRIPT_FLAG);
}

// One table per root: an apply runs a handful of installs at most, and the layout reader underneath is
// itself memoized, so the derivation is cheaper than the fs probe that guards it.
const _installSteps = new Map();

/**
 * The frozen installs for the tree rooted at `root`, keyed by the lockfile that governs them.
 *
 *   * a NON-workspace tree (tools) keeps one lockfile per project, so each governed project's native
 *     rebuild runs in its own directory: `npm ci` + `npm rebuild …` — exactly the table the literal
 *     per-package paths used to spell out;
 *   * a WORKSPACE tree (the OSS export) hoists every workspace dependency into the ONE root lockfile, so
 *     exactly one root `npm rebuild` runs, with the union of the governed projects' native names.
 */
function installStepsFor(root = path.resolve(__dirname, '..')) {
  const rootDir = path.resolve(root);
  const memo = _installSteps.get(rootDir);
  if (memo) return memo;
  const projectOfDir = new Map(Object.entries(projectDirs(rootDir)).map(([project, dir]) => [dir, project]));
  const workspace = isWorkspaceTree(rootDir);
  const table = {};
  for (const lockfile of fleetLockfilesFor(rootDir)) {
    const steps = [{ cwd: '.', args: [...NPM_CI_ARGS] }];
    const governed = governedDirs(rootDir, lockfile).map((dir) => projectOfDir.get(dir)).filter(Boolean);
    if (workspace) {
      const names = [];
      let ignoreScripts = false;
      for (const project of governed) {
        const natives = NATIVE_REBUILDS[project];
        if (!natives) continue;
        for (const name of nativeNames(natives)) if (!names.includes(name)) names.push(name);
        if (natives.includes(NATIVE_SCRIPT_FLAG)) ignoreScripts = true;
      }
      if (names.length) steps.push({ cwd: '.', args: ['rebuild', ...names, ...(ignoreScripts ? [NATIVE_SCRIPT_FLAG] : [])] });
    } else {
      for (const project of governed) {
        const natives = NATIVE_REBUILDS[project];
        if (natives) steps.push({ cwd: '.', args: [...natives] });
      }
    }
    table[lockfile] = Object.freeze(steps.map((step) => Object.freeze({ cwd: step.cwd, args: Object.freeze(step.args) })));
  }
  const frozen = Object.freeze(table);
  _installSteps.set(rootDir, frozen);
  return frozen;
}

/** THIS tree's table — the tools root plus its package lockfiles, or the export's single workspace one. */
const INSTALL_STEPS = installStepsFor(path.resolve(__dirname, '..'));

/** `<repoRoot>/<lockfileDir>` — where a lockfile's installs run. */
function lockDir(kind) { return kind === 'package-lock.json' ? '' : path.dirname(kind); }

function defaultLog(line) { process.stdout.write(`[fleet-apply] ${line}\n`); }

/** `git` as `{code, stdout, stderr}` — never throws; the argv array is never a shell string. */
function defaultRunGit(args, { cwd } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS }, (error, stdout, stderr) => {
      resolve({
        code: error ? (Number.isInteger(error.code) ? error.code : 1) : 0,
        stdout: String(stdout == null ? '' : stdout),
        stderr: String(stderr == null ? (error ? error.message || '' : '') : stderr),
      });
    });
  });
}

/**
 * `npm <args>` in `cwd`, with the running Node's own bin directory FIRST on PATH so the notarized
 * runtime's npm is the one that runs (the same reason lib/api/worktrees.js spawns by absolute
 * executable): the box must not silently pick up a different npm from the user's shell.
 */
function defaultRunCmd(cmd, args, { cwd, env } = {}) {
  return new Promise((resolve) => {
    const mergedEnv = {
      ...process.env,
      ...(env || {}),
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${(env && env.PATH) || process.env.PATH || ''}`,
    };
    const child = spawn(cmd, args, { cwd, env: mergedEnv, timeout: 20 * 60 * 1000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 1, stdout, stderr: `${stderr}${error.message || ''}` }));
    child.on('close', (code) => resolve({ code: Number.isInteger(code) ? code : 1, stdout, stderr }));
  });
}

/** Claim the shared apply lock (the same file the route holds across a transfer). */
async function acquire(dataDir) {
  const lock = await fleetUpdate.acquireFleetApplyLock(dataDir);
  return lock;
}

async function release(lock) {
  await fleetUpdate.releaseFleetApplyLock(lock);
}

function writeState(dataDir, value) { return fleetUpdate.writeFleetState(dataDir, value); }

/** HEAD's committer time in ms (`git log -1 --format=%ct <sha>`), or null when git cannot read it. */
async function headCommitMsOf(runGit, repoRoot, sha) {
  const res = await runGit(['log', '-1', '--format=%ct', String(sha)], { cwd: repoRoot });
  if (res.code !== 0) return null;
  const secs = Number(String(res.stdout || '').trim());
  return Number.isFinite(secs) && secs > 0 ? secs * 1000 : null;
}

/**
 * W's clock: the OLDEST first-parent commit's committer time in `<from>..<target>`, in ms. `from` is
 * the RUNNING build (a 12-char /readyz sha is enough, as for the lock diff); an unreadable range is
 * `null`, which the policy reads as "W cannot fire" — never as "restart sooner".
 */
async function oldestPendingMsOf(runGit, repoRoot, from, to) {
  const res = await runGit(['log', '--first-parent', '--format=%ct', `${String(from)}..${String(to)}`], { cwd: repoRoot });
  if (res.code !== 0) return null;
  const stamps = String(res.stdout || '').split('\n')
    .map((line) => Number(line.trim()))
    .filter((value) => Number.isFinite(value) && value > 0);
  return stamps.length ? Math.min(...stamps) * 1000 : null;
}

/**
 * M's clock: the `at` of the LAST line of the restart ledger — any requester, any stage. A missing,
 * empty or unparseable ledger is `null` ("unknown"), which the policy treats as "M satisfied"; the
 * caller says so in the log, because silently not waiting is exactly the failure a human must see.
 */
function lastRestartMsOf(env = process.env) {
  const line = readLastLifecycleLine(restartLedgerPath(env));
  if (!line) return null;
  const at = Date.parse(String(line.at || ''));
  return Number.isFinite(at) ? at : null;
}

/**
 * The coalescing policy's inputs, read through the seams, as one `decide` the idle-poll hook
 * calls on every poll. `urgent` (`--now`) skips the three READS outright — not just their verdict — so
 * an urgent run can never be delayed by, or fail on, a ledger/git read it has already decided to
 * ignore. Top-level so `runFleetApply` stays under its own-line budget (lint/file-size.config.json).
 */
function coalesceDecider({
  runGit, repoRoot, now, urgent, from, target, log,
  readHeadCommitMs = null, readOldestPendingMs = null, readLastRestartMs = null,
}) {
  let unknownLedgerLogged = false;
  // Q/M/W: the measured defaults, or this box's CTM_FLEET_RESTART_*_MS overrides — read once per apply.
  const policy = policyFromEnv();
  return async () => {
    const inputs = {
      ...policy,
      nowMs: now(),
      urgent,
      headCommitMs: urgent ? null : await (readHeadCommitMs || ((sha) => headCommitMsOf(runGit, repoRoot, sha)))(target()),
      oldestPendingMs: urgent ? null : await (readOldestPendingMs || ((a, b) => oldestPendingMsOf(runGit, repoRoot, a, b)))(from, target()),
      lastRestartMs: urgent ? null : await (readLastRestartMs || lastRestartMsOf)(),
    };
    if (!urgent && inputs.lastRestartMs === null && !unknownLedgerLogged) {
      unknownLedgerLogged = true;
      log('coalescing: no readable restart ledger — the minimum interval is treated as satisfied');
    }
    const verdict = coalesceVerdict(inputs);
    return { ready: verdict.ready, reason: verdict.reason, text: verdict.ready ? '' : coalesceHoldText({ ...inputs, reason: verdict.reason }) };
  };
}

/** The restart bound as one check: true means this run stops loudly, with `adoption_limit`. */
function restartLoopExceeded(restartLoops, log) {
  if (restartLoops < MAX_RESTART_LOOPS) return false;
  log(`restart-loop limit (${MAX_RESTART_LOOPS}) reached — main is moving faster than this apply can restart`);
  return true;
}

/**
 * Steps 5-7's options for THIS helper, as one object: `lib/fleet-idle-restart.js#waitForIdleAndRestart`
 * owns the sequence, this only names what fleet-apply brings to it. Top-level for the same reason as
 * the two helpers above — `runFleetApply` is measured by the lines it holds ITSELF
 * (lint/file-size.config.json), and building this object inline cost it eighteen of them.
 * `unitState` is a pass-through: the lib decides `primary_down` on it, this helper supplies the
 * read-only probe it owns (`unitStateProbe`).
 *
 * Two more contracts belong to the caller and are noted here because the object is where they land:
 * `sha` is a GETTER — an adoption may move the target while the wait runs, so the sha that is
 * compared, requested and confirmed is whichever one is in force at that moment, exactly as the inline
 * loop this replaced did; and `onIdlePoll` is ONE hook for the whole run, shared by this wait and by
 * every post-restart re-loop.
 */
function idleWaitOptions({
  sha, onIdlePoll, restarting, baseUrl, fetchImpl, sleepImpl, now, log,
  idlePollMs, idleMaxMs, idleDeadline, readyPollMs, readyTimeoutMs, unitState,
}) {
  return {
    baseUrl,
    sha,
    fetchImpl,
    sleepImpl,
    now,
    log,
    idlePollMs,
    idleMaxMs,
    idleDeadline,
    readyPollMs,
    readyTimeoutMs,
    unitState,
    requester: 'fleet-apply',
    skipIfAlreadyRunning: true,
    beforeRestart: restarting,
    onIdlePoll,
  };
}

// While waiting for idle (local mode): each idle poll first adopts a newer HEAD, maps the
// adoption's outcome onto lib/fleet-idle-restart.js's onIdlePoll contract ({stop} | {fail} | null) and
// then asks the coalescing policy whether this box may restart yet — `{hold}` means "not this
// poll", which the idle loop logs once per distinct text and keeps waiting on.
//
// The text is held still for as long as the reason is: `coalesceHoldText` counts live ages, so
// recomputing it every poll would be one line per 15 s tick. The reason is the
// dedup key; a CHANGED reason (a new line) is also how the ready transition gets its one log line.
// Top-level so `runFleetApply` stays under its pinned own-line budget (lint/file-size.config.json).
function idlePollAdopter({ adoptNewerHead, decide, logLine, onCoalesced }) {
  let reason = '';
  let holdLine = '';
  return async () => {
    const moved = await adoptNewerHead('while waiting for idle');
    if (moved.status === 'superseded') return { stop: 'superseded' };
    if (moved.status === 'failed') return { fail: moved.reason };
    // A head that arrived while the policy was holding was coalesced into this one restart.
    if (moved.status === 'adopted' && holdLine) onCoalesced();
    const verdict = await decide();
    if (verdict.reason !== reason) {
      reason = verdict.reason;
      if (verdict.ready) {
        holdLine = '';
        logLine(`coalescing: ready (${verdict.reason})`);
        return null;
      }
      holdLine = verdict.text;
      return { hold: holdLine };
    }
    return verdict.ready ? null : { hold: holdLine };
  };
}

// How the inner wait's non-confirmed statuses end this run, as a descriptor `runFleetApply` dispatches
// on in one line each: `{localFailure}` -> failLocal, `{readyzTimeout}` -> the local/bundle split
// (failLocal vs rollback), `{refuse}` -> `finish(3, 'refused', <reason>)`. Pure data, no collaborators,
// so it is top-level for the same reason as `idlePollAdopter` above. `busy_timeout` is deliberately NOT
// mapped here: it reports through `result` after its own state write, so it stays at the call site.
function idleStopFor(status) {
  if (status === 'hook_failed') return { localFailure: true };
  if (status === 'readyz_timeout') return { readyzTimeout: true };
  // 'superseded' keeps its own name; 'adoption_limit' and any other value is a stop this caller did not
  // name — refused verbatim rather than swallowed.
  return { refuse: String(status) };
}

/**
 * The one log line for a
 * status that reports through `result` after its own `{verdict:'refused'}` state write (see `idleStopFor`
 * above — also pure data, top-level for the same reason: `runFleetApply`'s own-line budget is spent).
 *
 * The two statuses are the same refusal with different evidence, and they share the write, the exit code
 * and the call site: `busy_timeout` is the 24 h window, `primary_down` is `lib/fleet-idle-restart.js`
 * finding the unit `inactive`/`failed` after three refused polls. The second line says out loud what the refusal
 * requires of this helper — it does NOT start the stopped primary; that is the owner's call — because
 * the box operator reading the log is the one who has to make it.
 */
function idleRefusalLine(idled) {
  if (idled.status === 'primary_down') return `refused: primary is down (unit ${idled.unitState})`;
  return 'refused: the box never went idle within the window (the new code stays on disk)';
}

/** The unit a systemd-managed CTM runs as on this box. A literal, not a flag read. */
const CTM_UNIT = 'ctm.service';
/** The unit probe is read-only and must never hang the idle wait on a wedged service manager. */
const UNIT_PROBE_TIMEOUT_MS = 5000;
/** The systemd ActiveState values this probe names; anything else is `unknown` (never `primary_down`). */
const UNIT_STATES = Object.freeze(['active', 'activating', 'inactive', 'failed']);

/**
 * The READ-ONLY
 * unit-state probe `lib/fleet-idle-restart.js#waitForIdleAndRestart` decides `primary_down` on. It lives
 * HERE, not in the lib, because reading a unit's state is process-role knowledge (a service manager, an
 * argv, a platform) and this helper is the process that owns that role.
 *
 *   linux   `systemctl --user show ctm.service -p ActiveState --value` — the same probe
 *           `tools/durable-job.js:294` uses — mapped onto the four states named above
 *   darwin  `launchctl print gui/<uid>/com.memda.server` — exit 0 means the job is loaded
 *
 * Everything else — every other platform, and every probe that failed, timed out or printed something
 * unparseable — is `unknown`, which the idle loop treats as "keep waiting": a probe this helper cannot
 * read is not evidence the box is down (the opposite mistake is a refused connection read as a
 * busy gate).
 *
 * NEVER a mutation: no `systemctl start|restart|stop` and no `launchctl kickstart|bootstrap`. A
 * stopped unit may be a deliberate owner stop, so `primary_down` is REPORTED and nothing else — the
 * owner starts it (CLAUDE.md §Service Management).
 */
function unitStateProbe({ platform = process.platform, spawnSyncImpl = spawnSync, uid = process.getuid } = {}) {
  // One probe shape for both platforms: never a shell, never inherited stdio, and a bounded wait --
  // "read only" is a property of the argv, not of how long it may take.
  const options = { encoding: 'utf8', timeout: UNIT_PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    if (platform === 'linux') {
      const shown = spawnSyncImpl('systemctl', ['--user', 'show', CTM_UNIT, '-p', 'ActiveState', '--value'], options);
      const value = String((shown && shown.stdout) || '').trim();
      return UNIT_STATES.includes(value) ? value : 'unknown';
    }
    if (platform === 'darwin') {
      // `launchctl print` is the modern read (`list` was retired): exit 0 == the job is loaded, and
      // anything else — including a job that was never installed — is `inactive`, never a throw.
      const printed = spawnSyncImpl('launchctl', ['print', `gui/${uid()}/com.memda.server`], options);
      return printed && printed.status === 0 ? 'active' : 'inactive';
    }
    return 'unknown';
  } catch {
    /* expected: a service manager that cannot be launched at all is `unknown` — never a throw into the
       idle loop, which would end a wait the box may well want to keep. */
    return 'unknown';
  }
}

/** The unit a systemd-managed CTM runs as, and the drop-in file written beside it. */
const CTM_NO_SWAP_DROPIN = '50-ctm-no-swap.conf';
/** The cgroup v2 marker: its PRESENCE is how this helper tells cgroup v2 from the v1 hierarchy. */
const CGROUP_V2_CONTROLLERS = '/sys/fs/cgroup/cgroup.controllers';
/** A bounded wait: `daemon-reload` and `set-property` must never hang an apply on a wedged manager. */
const NO_SWAP_TIMEOUT_MS = 5000;

/**
 * Boxes provisioned BEFORE the unit generators gained `MemorySwapMax=0` get the same setting through a
 * drop-in, without the hand-written unit being edited:
 *
 *     <home>/.config/systemd/user/ctm.service.d/50-ctm-no-swap.conf
 *     # Written by tools/fleet-apply.js
 *     [Service]
 *     MemorySwapMax=0
 *
 * followed by `systemctl --user daemon-reload` and `systemctl --user set-property --runtime ctm.service
 * MemorySwapMax=0`. The `--runtime` form applies to the RUNNING unit with NO restart (the already-swapped
 * pages come back as they are touched), so an apply on a busy box costs it nothing.
 *
 * Returns `{ verdict, path, applied, error? }`:
 *   written      the drop-in did not exist (or differed) and was just written
 *   present      the file already held the exact bytes — `applied` still reflects set-property
 *   unsupported  not Linux, or `/sys/fs/cgroup` is not cgroup v2 (the v1 hierarchy has no
 *                `memory.swap.max`) — nothing was written and no service manager was run
 *   failed       the drop-in could not be written (the ONE outcome `runFleetApply` records and moves on)
 *
 * Every dependency is injectable (`fs`, `spawnSyncImpl`, `homeDir`, `platform`, `unitName`,
 * `cgroupControllersPath`), so a test drives a temp HOME and a recording spawnSync and never touches the
 * real `~/.config/systemd/user` or a real service manager.
 */
function ensureCtmNoSwapDropIn(options = {}) {
  const platform = options.platform || process.platform;
  const fsImpl = options.fs || fs;
  const run = options.spawnSyncImpl || spawnSync;
  const homeDir = options.homeDir || process.env.HOME || os.homedir();
  const unitName = options.unitName || CTM_UNIT;
  const controllersPath = options.cgroupControllersPath || CGROUP_V2_CONTROLLERS;
  const dir = path.join(homeDir, '.config', 'systemd', 'user', `${unitName}.d`);
  const file = path.join(dir, CTM_NO_SWAP_DROPIN);
  const content = [
    '# Written by tools/fleet-apply.js — the no-swap drop-in',
    '[Service]',
    'MemorySwapMax=0',
    '',
  ].join('\n');

  if (platform !== 'linux') return { verdict: 'unsupported', path: file, applied: false, error: 'not-linux' };
  // cgroup v2 only: `memory.swap.max` does not exist on the v1 hierarchy, and the marker file is the
  // one cheap, literal probe (`stat -fc %T` needs a spawn; this needs a readdir entry).
  let isCgroupV2 = false;
  try {
    isCgroupV2 = fsImpl.existsSync(controllersPath);
  } catch {
    /* expected: an unreadable /sys/fs/cgroup is not cgroup v2 — `unsupported`, never a throw. */
    isCgroupV2 = false;
  }
  if (!isCgroupV2) return { verdict: 'unsupported', path: file, applied: false, error: 'not-cgroup2' };

  let verdict;
  try {
    let current = null;
    try {
      current = fsImpl.readFileSync(file, 'utf8');
    } catch {
      /* expected: ENOENT (nothing written yet) is "write it", not a failure. */
      current = null;
    }
    if (current === content) {
      verdict = 'present';
    } else {
      fsImpl.mkdirSync(dir, { recursive: true });
      fsImpl.writeFileSync(file, content);
      verdict = 'written';
    }
  } catch (error) {
    // REPORT: the ONE outcome the caller records — the drop-in is a remediation, never a gate.
    return { verdict: 'failed', path: file, applied: false, error: String((error && error.message) || error) };
  }

  // Apply to the RUNNING unit, live (no restart). A service manager that is missing or refuses is
  // recorded as `applied: false`, NOT as a write failure: the file on disk is what the next boot reads.
  let applied = false;
  let error;
  try {
    // Both calls go through the platform seam: `systemctlUser` owns the program name,
    // the `--user` selector and the stdio shape, and the injected `run` is passed straight through.
    systemctlUser(['daemon-reload'], { spawnSyncImpl: run, timeoutMs: NO_SWAP_TIMEOUT_MS });
    const set = systemctlUser(['set-property', '--runtime', unitName, 'MemorySwapMax=0'], {
      spawnSyncImpl: run,
      timeoutMs: NO_SWAP_TIMEOUT_MS,
    });
    applied = !!set && set.status === 0;
    if (!applied) error = String((set && (set.stderr || set.error && set.error.message)) || `exit ${set && set.status}`);
  } catch (caught) {
    /* REPORT: a service manager that cannot be launched leaves the drop-in on disk for the next boot. */
    error = String((caught && caught.message) || caught);
  }
  return error ? { verdict, path: file, applied, error } : { verdict, path: file, applied };
}

/**
 * The no-swap drop-in pass (`ensureCtmNoSwapDropIn` above): run it on the Linux apply path, right before
 * the idle gate and the restart, and return its verdict for the result.
 *
 * It NEVER aborts the apply. It is a remediation for a box provisioned before the unit carried the key,
 * so a `failed` verdict is reported on the result's `noSwap` field and the run carries on — the restart
 * the box came for is not the place to fail over something the next boot or a human can repeat. `null`
 * means "nothing was attempted": not Linux, or no installer was supplied.
 *
 * Top-level so `runFleetApply` stays under its pinned own-line budget (lint/file-size.config.json).
 * `runFleetApply`'s own default for `ensureNoSwapDropIn` is INERT inside a test process
 * (`NODE_TEST_CONTEXT`, stamped by node's own `--test` runner) — a test that wants this path injects the
 * installer — so no integration test can reach the real `~/.config/systemd/user` or a real service
 * manager (the `lib/machine-link-last-good.js:96` precedent). Production injects nothing and runs it.
 */
function applyNoSwapDropIn({ platform, ensureNoSwapDropIn, log }) {
  if (platform !== 'linux' || typeof ensureNoSwapDropIn !== 'function') return null;
  let noSwap;
  try {
    noSwap = ensureNoSwapDropIn({ platform });
  } catch (error) {
    /* REPORT: a thrown drop-in is the same "recorded, never fatal" outcome as `failed`. */
    noSwap = { verdict: 'failed', path: '', applied: false, error: String((error && error.message) || error) };
  }
  if (noSwap && noSwap.verdict === 'failed') log(`no-swap drop-in FAILED (${noSwap.error || 'unknown'}) — continuing`);
  else if (noSwap && noSwap.verdict !== 'unsupported') log(`no-swap drop-in ${noSwap.verdict}${noSwap.applied ? ' (applied live)' : ` (${noSwap.path})`}`);
  return noSwap;
}

/**
 * The PULL-mode health window's length
 * in ms. An explicit `healthWindowMs` option (a test injecting its own fake clock) always wins, and `0`
 * disables the wait; otherwise the env flag decides (`CTM_RESTART_HEALTH_WINDOW_MS`, else 600 s).
 *
 * Top-level for the same two reasons as `applyNoSwapDropIn` above: it keeps `runFleetApply` at its
 * pinned own-line budget, and it is INERT inside a test process (`NODE_TEST_CONTEXT`, stamped by node's
 * own `--test` runner) — a suite that drives pull mode with a no-op `sleepImpl` and the real clock keeps
 * its exact earlier timing, while a test that wants the window injects `healthWindowMs` itself.
 * Production injects nothing and takes the env-derived window (default ON).
 */
function pullHealthWindowMs(optionValue, env) {
  if (optionValue !== null && optionValue !== undefined) return Number(optionValue);
  if (env && env.NODE_TEST_CONTEXT) return 0;
  return restartHealthWindow.healthWindowMs(env);
}

/**
 * The PULL-mode half of the health
 * window. The confirmed restart is not the end — for `healthWindowMs` the box watches the build it just
 * booted: its `boot_failed` ledger row rolls back (exit 5), a build that crash-loops before it can write
 * one (`/livez` refused the whole `readyTimeoutMs`) rolls back too, and a blessing (or the window simply
 * elapsing with no failure) returns `null` and the run continues to step 8 exactly as today. LOCAL mode
 * never waits — CTM itself alerts. Returns the `rollback()` reason, or `null` when the window is off/passed.
 *
 * Top-level for the same reason as `pullHealthWindowMs` above: it keeps `runFleetApply` at its pinned
 * own-line budget. `env` defaults to `process.env`; `writeState`/`pullHealthWindowMs` are module-level.
 */
async function pullHealthWindowVerdict({
  local, healthWindowMs: optionWindowMs, env = process.env, dataDir, from, target, startedAt,
  baseUrl, fetchImpl, sleepImpl, now, readyTimeoutMs, readyPollMs, log, readHealthOutcome,
}) {
  if (local) return null;
  const windowMs = pullHealthWindowMs(optionWindowMs, env);
  if (!Number.isFinite(windowMs) || windowMs <= 0) return null;
  await writeState(dataDir, { state: 'health_window', from, to: target, startedAt });
  const health = await restartHealthWindow.awaitHealthWindow({
    target, baseUrl, fetchImpl, sleepImpl, now, readyTimeoutMs, readyPollMs, log,
    healthWindowMs: windowMs, sinceMs: startedAt,
    readOutcome: readHealthOutcome || restartHealthWindow.readHealthWindowOutcome,
  });
  if (health.status === 'boot_failed') return 'boot_failed';
  if (health.status === 'boot_failed_down') return 'boot_failed_down';
  return null;
}

/**
 * Run one apply. Returns `{ code, verdict, reason, from, to, noSwap }`; `code` is also the process exit code.
 * `local: true` is the mode for a move of main the box made itself; `to` in the
 * result is the FINAL target, which local mode may have advanced by adoption.
 * Every collaborator is injectable so tests drive a real temp repo and a fake HTTP server.
 *
 * Adds three injectable READ seams for the coalescing policy — `readHeadCommitMs(target)`,
 * `readOldestPendingMs(from, target)`, `readLastRestartMs()` — plus `urgent` (the `--now` flag). They
 * default to git and the restart ledger; a test injects them so no fixture ever reads a real ledger.
 *
 * Adds two more injectable seams for the PULL-mode health window — `healthWindowMs` (an explicit
 * length in ms; `0` disables the wait) and `readHealthOutcome` (the ledger reader). Neither is used
 * unless injected: `pullHealthWindowMs` returns `0` inside a test process (`NODE_TEST_CONTEXT`) and the
 * window is PULL-only, so no existing pull-mode suite changes its timing (see `pullHealthWindowVerdict`).
 */
async function runFleetApply({
  to,
  local = false,
  urgent = false,
  repoRoot = path.resolve(__dirname, '..'),
  dataDir = process.env.CTM_DATA_DIR,
  baseUrl = `http://127.0.0.1:${process.env.CTM_PORT || 3456}`,
  runGit = defaultRunGit,
  runCmd = defaultRunCmd,
  fetchImpl = fetch,
  now = Date.now,
  sleepImpl = sleep,
  readyTimeoutMs = 180000,
  readyPollMs = 2000,
  idlePollMs = 15000,
  idleMaxMs = 24 * 3600 * 1000,
  readHeadCommitMs = null, readOldestPendingMs = null, readLastRestartMs = null, healthWindowMs = null, readHealthOutcome = null,
  platform = process.platform, ensureNoSwapDropIn = process.env.NODE_TEST_CONTEXT ? null : ensureCtmNoSwapDropIn,
  log = defaultLog,
} = {}) {
  // Local mode ADOPTS a newer HEAD as it waits, so the target is a variable from here on: every
  // log line, state write and result reads it through `short(target)`/`to: target`.
  let target = String(to || '');
  let noSwap = null; // The drop-in's verdict (see `applyNoSwapDropIn`), reported on the result.
  const result = (code, verdict, reason, from) => ({ code, verdict, reason, from: from || '', to: target, noSwap });

  if (!fleetUpdate.isFullSha(target)) {
    log(`refused: not a full sha (${String(target)})`);
    return result(3, 'refused', 'bad_target', '');
  }
  if (!dataDir) {
    log('refused: CTM_DATA_DIR is unset — nothing to lock or report');
    return result(3, 'refused', 'no_data_dir', '');
  }

  // ── 1. the lock ────────────────────────────────────────────────────────────────────────────────
  const lock = await acquire(dataDir);
  if (!lock.ok) {
    log(`refused: another apply holds ${lock.path} (pid ${lock.pid || 'unknown'})`);
    return result(3, 'refused', 'in_progress', '');
  }
  let verdict = 'refused';
  let reason = 'unknown';
  let from = '';
  try {
    // ── 2. re-check the preconditions before touching anything ───────────────────────────────────
    const branch = String((await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot })).stdout || '').trim();
    const status = await runGit(['status', '--porcelain', '--untracked-files=no'], { cwd: repoRoot });
    from = String((await runGit(['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout || '').trim();
    const head = from;
    if (branch !== 'main') { log(`refused: branch ${branch} is not main`); return result(3, 'refused', 'not_main', from); }
    if (String(status.stdout || '').trim() !== '') { log('refused: the checkout is dirty'); return result(3, 'refused', 'dirty', from); }
    // Read in BOTH modes — the bundle (non-local) apply is an automatic door too — and
    // re-read here, after the scheduler's check, so a helper launched by an older `land` process still
    // honours it: the hub never restarts itself for a move of main, however the move arrived.
    if (!(await fleetUpdate.selfRestartAllowed(repoRoot, { runGit }))) {
      log(`refused: ${fleetUpdate.SELF_RESTART_CONFIG_KEY} is false in this clone — restart CTM by hand`);
      return result(3, 'refused', 'self_restart_off', from);
    }
    if (!local) {
      const ancestor = await runGit(['merge-base', '--is-ancestor', 'HEAD', target], { cwd: repoRoot });
      if (ancestor.code !== 0) { log(`refused: HEAD ${shortSha(from)} is not an ancestor of ${shortSha(target)}`); return result(3, 'refused', 'diverged', from); }
    } else if (head !== target) {
      // Local mode owns a move of main that ALREADY happened — a bundle would be the wrong tool,
      // and restarting onto a sha that is not HEAD would report a build nobody is running.
      log(`refused: HEAD ${shortSha(head)} is not the target ${shortSha(target)}`);
      return result(3, 'refused', 'head_moved', from);
    }
    if (local) {
      // `from` here is the RUNNING build, not HEAD: the tree is already at the target, so "what
      // changed" must be measured from the build the box is serving. A 12-char /readyz sha is
      // enough for `git diff`; only a readyz that cannot be read at all falls back to the new tip's
      // first parent — and the log line always names which of the two it used.
      const res = await httpJson(fetchImpl, `${baseUrl}/readyz`);
      const running = readyzSha(res.json);
      // A sha `git` can resolve (7..40 hex) or it is "unreadable" — anything else would make the diff
      // below fail open into "every lockfile changed", so it is not worth calling a running build.
      if (/^[0-9a-f]{7,40}$/.test(running)) {
        from = running;
        log(`local: from=${shortSha(running)} (running build, /readyz build.sha)`);
      } else {
        const parent = await runGit(['rev-parse', 'HEAD^'], { cwd: repoRoot });
        from = parent.code === 0 ? String(parent.stdout || '').trim() : target;
        log(`local: from=${shortSha(from)} (HEAD^ fallback — /readyz unreadable)`);
      }
    }
    const startedAt = now();
    await writeState(dataDir, { state: 'applying', from, to: target, startedAt });
    log(`applying ${shortSha(from)} -> ${shortSha(target)}${local ? ' (local)' : ''} (started ${new Date(startedAt).toISOString()})`);

    /** Record the terminal verdict and return it — `rolling_back` is a state, not a resting place. */
    const finish = async (code, terminal, why) => {
      verdict = terminal;
      reason = why || '';
      await writeState(dataDir, { state: 'idle', last: { from, to: target, verdict: terminal, reason, at: now() } });
      return result(code, terminal, reason, from);
    };

    let changed = await lockfilesBetween(from, target);

    /**
     * Local mode NEVER resets main. The new tip is already on origin (published or pulled), so a
     * `git reset --hard <from>` would put the box back into the very divergence this mode is about; a failure
     * stops with `manual_intervention` and HEAD exactly where the move left it.
     */
    const failLocal = (why) => {
      log(`manual intervention: ${why} (local mode leaves HEAD at ${shortSha(target)})`);
      return finish(6, 'manual_intervention', why);
    };

    /** Roll back to `from` and report the manual-intervention case when even that will not come up. */
    const rollback = async (why) => {
      // Unreachable today (every local-mode failure calls failLocal), kept as the invariant's guard:
      // step 9 does not exist in local mode, whatever a future call site believes.
      if (local) return failLocal(why);
      log(`rolling back to ${shortSha(from)}: ${why}`);
      await writeState(dataDir, { state: 'rolling_back', from, to: target, startedAt });
      const reset = await runGit(['reset', '--hard', from], { cwd: repoRoot });
      if (reset.code !== 0) { log(`rollback reset FAILED: ${String(reset.stderr || '').trim()}`); return finish(6, 'manual_intervention', why); }
      // The same list the forward pass installed, so the box is returned to a consistent tree.
      const installed = await installChangedLocks(changed, { repoRoot, runCmd, log, reversed: true });
      if (!installed.ok) log(`rollback install failed: ${installed.reason}`);
      // `force=true` as always, and a 409 `backup_in_progress` is WAITED OUT
      // (retry_after_s, bounded) — the rollback never sends `abandon_backup`, so an in-flight backup
      // is never abandoned to make room for the rollback. The helper logs a non-accepted status itself.
      await restartHealthWindow.postRestartRetryingBackup({
        url: `${baseUrl}/api/restart/ctm?force=true`,
        fetchImpl, sleepImpl, now, log,
        requester: `fleet-apply-rollback pid=${process.pid}`,
      });
      const backUp = await waitForReady(fetchImpl, baseUrl, from, { readyTimeoutMs, readyPollMs, sleepImpl, now, log });
      if (!backUp) { log(`manual intervention: /readyz never reported ${shortSha(from)} after the rollback`); return finish(6, 'manual_intervention', why); }
      return finish(5, 'rolled_back', why);
    };

    // ── 3. the fast-forward ──────────────────────────────────────────────────────────────────────
    if (!local) {
      const merged = await runGit(['merge', '--ff-only', 'refs/fleet/incoming'], { cwd: repoRoot });
      if (merged.code !== 0) { log(`fast-forward FAILED: ${String(merged.stderr || '').trim()}`); return rollback('ff_failed'); }
      const mergedHead = String((await runGit(['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout || '').trim();
      if (mergedHead !== target) { log(`fast-forward landed on ${shortSha(mergedHead)}, expected ${shortSha(target)}`); return rollback('ff_mismatch'); }
    }

    // ── 4. installs, only for the lockfiles that changed ─────────────────────────────────────────
    let installedKey = changed.join(',');
    const installed = await installChangedLocks(changed, { repoRoot, runCmd, log });
    if (!installed.ok) {
      if (local) return failLocal(installed.reason);
      return rollback(installed.reason);
    }

    // ── 4b. the no-swap drop-in, right before the restart (never fatal — `applyNoSwapDropIn`) ──────
    noSwap = applyNoSwapDropIn({ platform, ensureNoSwapDropIn, log });

    // ── 5..7. idle gate -> restart -> confirm ────────────────────────────────────────────────────
    // Local mode runs this whole block once per adopted HEAD, so a move that lands while this
    // apply is parked — or right after its restart — still gets its own idle loop and its own restart.
    let restartLoops = 0; let coalescedHeads = 0;
    const idleDeadline = now() + idleMaxMs;
    const wait = { baseUrl, fetchImpl, sleepImpl, now, log, idlePollMs, idleMaxMs, readyPollMs, readyTimeoutMs };

    /** HEAD as git sees it right now — main may move under us, which is the point of adopt-latest. */
    const readHead = async () => String((await runGit(['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout || '').trim();

    /** `git merge-base --is-ancestor a b` as the boolean "is b a descendant of a (or a itself)". */
    const isBehind = async (a, b) => (await runGit(['merge-base', '--is-ancestor', a, b], { cwd: repoRoot })).code === 0;

    const decide = coalesceDecider({ runGit, repoRoot, now, urgent, from, log, target: () => target, readHeadCommitMs, readOldestPendingMs, readLastRestartMs });

    /**
     * adopt-latest: if HEAD moved to a DESCENDANT of the target we were about to restart onto,
     * follow it — restarting the older sha would leave the box serving stale code until some later
     * apply. `{status}` is 'same' | 'adopted' | 'superseded' | 'failed' (with `reason`). Adoptions are
     * unbounded here: the coalescing wait is what they exist for (see MAX_RESTART_LOOPS).
     */
    const adoptNewerHead = async (when) => {
      const newHead = await readHead();
      if (newHead === target) return { status: 'same' };
      if (!(await isBehind(target, newHead))) {
        log(`superseded: HEAD moved to ${shortSha(newHead)}, not a descendant of ${shortSha(target)}`);
        return { status: 'superseded' };
      }
      const was = target;
      target = newHead;
      log(`adopted ${shortSha(was)} -> ${shortSha(newHead)} (${when})`);
      const next = await lockfilesBetween(from, target);
      const key = next.join(',');
      changed = next;
      // Re-install ONLY when the adopted range pulls in a lockfile the earlier pass had not installed;
      // an empty/diff-less adoption never re-runs npm.
      if (key !== installedKey) {
        log(`adopted range changes the lock diff to ${key || '(none)'}`);
        const again = await installChangedLocks(changed, { repoRoot, runCmd, log });
        if (!again.ok) return { status: 'failed', reason: again.reason };
        installedKey = key;
      }
      return { status: 'adopted' };
    };

    const onIdlePoll = local ? idlePollAdopter({ adoptNewerHead, decide, logLine: log, onCoalesced: () => { coalescedHeads += 1; } }) : null;

    for (;;) {
      await writeState(dataDir, { state: 'waiting_idle', from, to: target, startedAt });
      // The sequence lives in lib/fleet-idle-restart.js — `idleWaitOptions` names the `sha`/`onIdlePoll` contracts.
      const idled = await waitForIdleAndRestart(idleWaitOptions({
        ...wait, sha: () => target, onIdlePoll, idleDeadline, unitState: unitStateProbe,
        restarting: () => writeState(dataDir, { state: 'restarting', from, to: target, startedAt }),
      }));
      // NOT a `break`: the confirmed restart is only the END of the inner wait the inline loop used to
      // run, and the post-restart adoption below is what a move that landed during the restart depends
      // on. `primary_down` exits exactly as `busy_timeout` does, and never starts it.
      if (idled.status !== 'confirmed' && idled.status !== 'already_running') {
        if (idled.status === 'busy_timeout' || idled.status === 'primary_down') {
          log(idleRefusalLine(idled));
          await writeState(dataDir, { state: 'idle', last: { from, to: target, verdict: 'refused', reason: idled.status, at: now() } });
          return result(3, 'refused', idled.status, from);
        }
        const stop = idleStopFor(idled.status);
        if (stop.localFailure) return failLocal(idled.reason);
        if (stop.readyzTimeout) return local ? failLocal('readyz_timeout') : rollback('readyz_timeout');
        return finish(3, 'refused', stop.refuse);
      }

      // A move that arrived while this restart was being confirmed is its own restart, not a silent
      // loss. (Bundle mode has no such case: its target is fixed by the bundle it just merged.)
      // Only a RESTART re-loop is bounded — the next wait goes through the same coalescing hook,
      // so M spaces the second restart instead of this loop restarting per landed head.
      if (!local) break;
      const after = await adoptNewerHead('after the restart was confirmed');
      if (after.status === 'same') break;
      if (after.status === 'superseded') return finish(3, 'refused', 'superseded');
      if (after.status === 'failed') return failLocal(after.reason);
      restartLoops += 1;
      if (restartLoopExceeded(restartLoops, log)) return finish(3, 'refused', 'adoption_limit');
      log(`HEAD moved past the confirmed build — waiting idle again for ${shortSha(target)}`);
    }
    const healthFail = await pullHealthWindowVerdict({ local, healthWindowMs, dataDir, from, target, startedAt, baseUrl, fetchImpl, sleepImpl, now, readyTimeoutMs, readyPollMs, log, readHealthOutcome }); if (healthFail) return rollback(healthFail);

    // ── 8. Memda rides along when its files moved (CTM's exit-42 restart keeps the old Memda) ──
    verdict = 'updated';
    reason = '';
    const memdaDiff = await runGit(['diff', '--name-only', from, target, '--', 'packages/agent/'], { cwd: repoRoot });
    if (memdaDiff.code === 0 && String(memdaDiff.stdout || '').trim() !== '') {
      const memda = await httpJson(fetchImpl, `${baseUrl}/api/restart/memda`, {
        method: 'POST',
        headers: { 'X-CTM-Restart-Requester': `fleet-apply pid=${process.pid} to=${shortSha(target)}` },
      });
      if (!(memda.status >= 200 && memda.status < 300)) {
        reason = 'memda_restart_failed';
        log(`CTM is on ${shortSha(target)} but the Memda restart failed (${memda.status}) — verdict stays updated`);
      } else {
        log('Memda files changed; /api/restart/memda accepted');
      }
    }
    // The one line that says what the run did, and how many landings this restart covered.
    log(`updated: CTM is running ${shortSha(target)}${coalescedHeads ? ` (coalesced ${coalescedHeads} head(s))` : ''}`);
    await writeState(dataDir, { state: 'idle', last: { from, to: target, verdict, reason, at: now() } });
    return result(0, verdict, reason, from);

    /** `git diff --name-only <since> <until> -- <lockfiles>` -> the subset that moved; await it ONCE at the
     * call site (a bare promise has no `.length`, so `installChangedLocks` would skip the rollback install). */
    async function lockfilesBetween(since, until) {
      // THIS tree's watch list, by the same resolver the install table uses — never a literal path.
      const lockfiles = fleetLockfilesFor(repoRoot);
      const diff = await runGit(['diff', '--name-only', since, until, '--', ...lockfiles], { cwd: repoRoot });
      if (diff.code !== 0) return lockfiles.slice();
      const changedFiles = String(diff.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
      return lockfiles.filter((file) => changedFiles.includes(file));
    }

    /**
     * `npm ci` + that package's native rebuild for each changed lockfile, then deps-doctor for
     * CTM and Memda. `npm install` is never used — a frozen install is the whole point (an earlier
     * lockfile-churn incident showed why). `reversed` only labels the rollback pass in the log.
     */
    async function installChangedLocks(changedLocks, { repoRoot: root, runCmd: exec, log: say, reversed = false }) {
      if (!changedLocks.length) { say(`no lockfile changed${reversed ? ' (rollback)' : ''} — skipping installs`); return { ok: true }; }
      // The install table for THIS tree (tools: one entry per project lockfile; the export: the single
      // workspace root one). Memoized per root, so the rollback re-installs exactly the forward table.
      const steps = installStepsFor(root);
      for (const kind of changedLocks) {
        for (const step of steps[kind] || []) {
          const cwd = path.join(root, lockDir(kind));
          say(`${reversed ? 'rollback: ' : ''}npm ${step.args.join(' ')} (in ${lockDir(kind) || '.'})`);
          const ran = await exec('npm', step.args, { cwd });
          if (ran.code !== 0) {
            say(`npm ${step.args.join(' ')} FAILED (${ran.code}): ${String(ran.stderr || '').trim().slice(-400)}`);
            return { ok: false, reason: `install_failed:${lockDir(kind) || 'root'}` };
          }
        }
      }
      // A package dir this move brought in with its own lockfile has a lockfile and NO install (git
      // carries tracked files only), and it is not on the watch list above — the list is CTM and
      // Memda, the two runtime projects. The gate BORROWS a dir's install from the live checkout
      // (deps-doctor --materialize), so nothing else would ever create one and every later train's
      // deps phase would fail until somebody ran npm ci by hand. The mode never touches
      // a dir that has ANY node_modules entry, so a live install is never deleted under a service.
      say('deps-doctor --provision-missing');
      const provision = await exec(process.execPath, [binScript('deps-doctor.js', __dirname, { root }), '--provision-missing', root], { cwd: root });
      if (provision.code !== 0) {
        say(`deps-doctor --provision-missing FAILED (${provision.code}): ${String(provision.stderr || '').trim().slice(-400)}`);
        return { ok: false, reason: 'deps_provision_failed' };
      }
      // deps-doctor for the two service projects, by DIRECTORY from the layout table (tools keeps them
      // at packages/ctm/ + packages/agent/, the export at packages/ctm/ + packages/agent/).
      const dirs = projectDirs(root);
      for (const dir of [dirs.ctm, dirs['memda']]) {
        if (!dir) continue;
        say(`deps-doctor ${dir}`);
        const doctor = await exec(process.execPath, [binScript('deps-doctor.js', __dirname, { root }), path.join(root, dir)], { cwd: root });
        if (doctor.code !== 0) {
          say(`deps-doctor ${dir} FAILED (${doctor.code}): ${String(doctor.stderr || '').trim().slice(-400)}`);
          return { ok: false, reason: `deps_doctor_failed:${dir}` };
        }
      }
      return { ok: true };
    }
  } finally {
    await release(lock);
    if (target && verdict !== undefined) log(`done: verdict=${verdict}${reason ? ` reason=${reason}` : ''}`);
  }
}

/**
 * `--local` plus the target sha; the positional form (`fleet-apply.js <to-sha>`) is the bundle mode the
 * hub's route has always used. `--to=<sha>` is accepted as the long form. Returns `{ error }` on a flag
 * this helper does not own, so a caller with a stale argument list fails loudly instead of silently
 * applying the wrong mode.
 *
 * `--now` (`land sync --restart-now`) is the URGENT override: `parsed.now` skips the coalescing
 * policy's Q/M/W waits entirely — the update gate is still read and still respected, and `force` is
 * never sent (the forward path never forces, urgent or not).
 *
 * The returned object is a pinned shape (a test asserts it verbatim), so the fleet-wide
 * `--idle-restart` MODE is read by `isIdleRestartArgv` below rather than folded in here: it takes no
 * target of its own (the core checkout's tip is read, and re-read while it waits) and shares no
 * argument with an apply.
 */
function parseFleetApplyArgs(argv) {
  const parsed = { local: false, now: false, to: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--local') { parsed.local = true; continue; }
    if (arg === '--now') { parsed.now = true; continue; }
    if (arg === '--to') { parsed.to = String(argv[i + 1] || ''); i += 1; continue; }
    if (arg.startsWith('--to=')) { parsed.to = arg.slice('--to='.length); continue; }
    if (arg.startsWith('-')) return { error: `unknown option ${arg}` };
    if (parsed.to) return { error: `unexpected argument ${arg}` };
    parsed.to = arg;
  }
  return parsed;
}

/** Is this argv the internal fleet idle-restart mode (see `parseFleetApplyArgs` for why it is here)? */
function isIdleRestartArgv(argv) {
  return argv.some((arg) => {
    const value = String(arg);
    // `--idle-restart` is the fleet scheduler's own form; `--idle-restart:<id>` is how lib/api/
    // restart-intent.js hands an intent over (see `parseIntentId` for why the id rides the flag).
    return value === IDLE_RESTART_FLAG || value.startsWith(`${IDLE_RESTART_FLAG}:`);
  });
}

/**
 * Resolve the intent id this invocation serves, or `null` for the plain fleet restart.
 * Three spellings, all accepted: `--intent <id>`, `--intent=<id>`, and
 * `--idle-restart:<id>` or `CTM_RESTART_INTENT_ID` in the env — both used by lib/api/restart-intent.js
 * because lib/fleet-update.js's `_spawnFleetApplyDetached` carries exactly ONE positional tail token
 * and its `systemd-run` shape forwards no custom env: the colon form is the tail token itself, and `:`
 * is legal in a systemd unit name (`fleetLaunchLabel`/`fleetLaunchUnit` name the unit and log after
 * it), so the intent survives BOTH launch shapes. Pure; env is a parameter so this file holds no raw
 * read of its own.
 */
function parseIntentId(argv = [], env = {}) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--intent') { const value = String(argv[i + 1] || '').trim(); if (value) return value; }
    if (arg.startsWith('--intent=')) { const value = arg.slice('--intent='.length).trim(); if (value) return value; }
    if (arg.startsWith(`${IDLE_RESTART_FLAG}:`)) {
      const value = arg.slice(IDLE_RESTART_FLAG.length + 1).trim();
      if (value) return value;
    }
  }
  const fromEnv = env.CTM_RESTART_INTENT_ID == null ? '' : String(env.CTM_RESTART_INTENT_ID).trim();
  return fromEnv || null;
}

/**
 * The `last_blockers` set from one update-gate body. The gate names its blockers in
 * `blocking_sessions` (server/parts/52-restart-guard.js) — `{id,label,why,why_text}` — with the
 * package's own `ctm.blockers` (`{code,…}`) as the other spelling. Every field is bounded; `since` is
 * never invented. Pure.
 */
function blockersFromGate(json) {
  const raw = json && Array.isArray(json.blocking_sessions) ? json.blocking_sessions
    : (json && json.ctm && Array.isArray(json.ctm.blockers) ? json.ctm.blockers : []);
  return raw.slice(0, 20).map((blocker) => {
    const b = blocker && typeof blocker === 'object' ? blocker : {};
    const id = b.id != null ? b.id : b.code;
    const why = b.why != null ? b.why : b.code;
    const since = b.since != null ? b.since : (b.waitingSince != null ? b.waitingSince : b.openTurnStart);
    return {
      id: id != null ? String(id).slice(0, 160) : '',
      label: b.label != null ? String(b.label).slice(0, 160) : '',
      why: why != null ? String(why).slice(0, 80) : '',
      why_text: b.why_text != null ? String(b.why_text).slice(0, 240) : '',
      since: since != null ? String(since).slice(0, 40) : null,
    };
  }).filter((blocker) => blocker.id || blocker.label || blocker.why);
}

/**
 * Safety fix (B): the `X-CTM-Restart-Requester` value an intent helper sends. It NEVER claims
 * ownership from text: `owner` is the boolean the intent store RECORDED from lib/restart-owner.js
 * (`requester.owner`), and the label is a bounded, JSON-escaped echo of whatever the POST carried, so
 * a ledger reader can never mistake a claimed label (`owner pid=…`) for verified ownership. The
 * helper's own HTTP restart request carries no owner credential — the CTM door treats it as an agent
 * request. Pure.
 */
function formatIntentRequester(intentId, requester = {}) {
  const owner = !!(requester && requester.owner === true);
  const rawLabel = requester && (requester.label || requester.source) != null
    ? String(requester.label || requester.source)
    : '';
  return `intent:${intentId} owner=${owner} label=${JSON.stringify(rawLabel.slice(0, 80))}`;
}

// ── The DETACHED half of the ONE idle restart a `land sync --fleet` run owns ────────────────────────
//
// A fleet run converges the CORE checkout and then the PRIVATE one and must restart CTM ONCE, after
// both — otherwise the leading repo's own restart can land the private change after the boot and leave
// it stale until the next run. This file owns
// only the DETACHED half (`runFleetIdleRestart`, the `--idle-restart` mode): the LAUNCHER is
// `lib/fleet-update.js#scheduleFleetIdleRestart`, so `lib/landing/fleet-sync.js` reaches the helper
// through a lib-internal require (the published payload ships every `packages/ctm/lib/**` file
// and no `tools/` script, so a lib -> bin require is refused there — moving the launcher closed
// that closure gap). The launch reuses `_spawnFleetApplyDetached`'s two shapes, so no new
// process-launch site exists and bin/main-thread-lint.js's native-launch ratchet is untouched.
//
// It must be DETACHED: `ctm.service` is `KillMode=control-group`, so the restart reaps the launcher's
// whole cgroup too, and an inline wait would die before it could report.

/** Write the helper's verdict atomically (tmp + rename): the parent has already returned. */
function writeFleetRestartVerdict(dataDir, value) {
  const dir = fleetRestartDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = fleetRestartVerdictPath(dataDir);
  const tmp = path.join(dir, `.${FLEET_RESTART_VERDICT_FILE}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/** The core checkout's own tip — the build a fleet restart converges this box onto. */
function checkoutTip(repoRoot) {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  const sha = String(res.stdout || '').trim();
  return res.status === 0 && sha ? sha : null;
}

/**
 * `--idle-restart`: the DETACHED half. Runs lib/fleet-idle-restart.js against this box and writes its
 * verdict — the ONE report the restart produces — to `<CTM_DATA_DIR>/fleet-sync/last-restart.json`.
 * The guards are re-checked here as well: `lib/fleet-update.js#scheduleFleetIdleRestart` checked them
 * before spawning, and this process must not be a way around them.
 *
 * `skipIfAlreadyRunning` is FALSE on purpose: a private-checkout move changes no build sha, so a
 * `/readyz` that already reports the core tip is not evidence this box has picked the change up.
 * `sha` is a GETTER, so a core move that lands while this waits is adopted rather than lost.
 */
async function runFleetIdleRestart({
  env = process.env,
  repoRoot = resolveRepoRoot(__dirname),
  out = defaultLog,
  intentId = null,
  fetchImpl = fetch,
  sleepImpl,
  now = Date.now,
  deps = {},
} = {}) {
  // ── The intent mode ────────────────────────────────────────────────────────────────
  // A nested function on purpose: bin/fleet-freeze-doors.test.js's source scan attributes every
  // `/api/restart/` line to the nearest COLUMN-0 `function NAME(`, so keeping the intent sequence
  // nested keeps it inside `runFleetIdleRestart` — the frozen door it already is — designating no new
  // automatic door.
  async function runIntentRestart() {
    const store = deps.intentStore || restartIntentStore;
    const ledger = deps.appendIntentLedger || appendIntentLedger;
    const tip = deps.checkoutTip || checkoutTip;
    const baseUrl = `http://127.0.0.1:${env.CTM_PORT}`;
    // Captured ONCE: `startedAt` is when the helper took the intent up, not when the verdict was cut,
    // and a verdict is written on several paths (a no-op cancel, a refusal, the final outcome).
    const intentStartedAt = new Date().toISOString();
    const writeVerdict = (status, extra = {}) => writeFleetRestartVerdict(env.CTM_DATA_DIR, {
      contract: 1, mode: 'intent', intentId, status, pid: process.pid,
      startedAt: intentStartedAt, finishedAt: new Date().toISOString(), ...extra,
    });
    const setState = (state, verdict) => {
      const current = store.readIntent({ env });
      const next = { ...(current || {}), state, verdict, updated_at: new Date().toISOString() };
      store.writeIntent(next, { env });
      return next;
    };

    // Step 1: nothing to do unless the intent is still waiting.
    let intent = store.readIntent({ env });
    if (!intent || intent.state !== 'waiting') {
      const reason = intent ? intent.state : 'missing';
      out(`intent ${intentId}: not waiting (${reason}) — nothing to do`);
      const file = writeVerdict('cancelled', { reason });
      return { status: 'cancelled', verdictFile: file };
    }
    // The box guard that still applies: an intent is the owner's request, so `dev_instance` is NOT a
    // refusal (design decision "Intent runs on dev instances") — only an unmanaged box is.
    if (restartRefusalReason(env) === 'no_env') {
      const file = writeVerdict('refused', { reason: 'no_env' });
      return { status: 'refused', verdictFile: file };
    }

    // Step 2: record this helper's identity so a later reader can tell a dead helper (failed).
    intent = {
      ...intent,
      helper: { pid: process.pid, start_token: procInfo.readProcessStartTimeSync(process.pid) },
      updated_at: new Date().toISOString(),
    };
    store.writeIntent(intent, { env });
    // Safety fix (B): the requester string names the RECORDED owner verdict, never a claimed
    // label — see formatIntentRequester. A label the POST carried can never read as ownership.
    const requester = formatIntentRequester(intentId, intent.requester);

    // Safety fix (A): the intent must be the TARGET's own. A helper whose env names a different
    // CTM (an inherited `CTM_PORT=3456`) must never restart it. GET the target's own intent and proceed
    // only when it answers 200 with THIS id in state `waiting`: anything else (404 from a target with
    // no such route, a different id, no intent, a non-waiting state, a network error) throws
    // `intent_not_on_target`, which the catch below maps to state `failed` — NO restart POST is made.
    // Run once before the idle wait and again inside `beforeRestart`, after idle and immediately before
    // the restart POST (and before the Memda POST that scope `all` makes there too).
    const assertIntentOnTarget = async () => {
      const res = await httpJson(fetchImpl, `${baseUrl}/api/restart/intent`);
      const onTarget = res.status === 200 && res.json && res.json.intent
        && res.json.intent.id === intentId && res.json.intent.state === 'waiting';
      if (!onTarget) throw new Error('intent_not_on_target');
    };

    // Step 3: observe blockers each idle tick; write `last_blockers` (and ledger `waiting`) only
    // when the SET changes, hold the wait while blocked, and stop cleanly the moment the intent is
    // cancelled (DELETE) or otherwise no longer pending.
    const onIdlePoll = async () => {
      const current = store.readIntent({ env });
      if (!current || !store.isPending(current)) return { stop: 'cancelled' };
      const gate = await httpJson(fetchImpl, `${baseUrl}/api/instance/update-gate`);
      const blockers = blockersFromGate(gate.json);
      if (JSON.stringify(blockers) !== JSON.stringify(intent.last_blockers || [])) {
        intent = { ...current, last_blockers: blockers, updated_at: new Date().toISOString() };
        store.writeIntent(intent, { env });
        ledger({
          stage: 'waiting', intentId, scope: intent.scope, deadline_at: intent.deadline_at,
          requester: intent.requester, blockers,
        }, { env, logger: deps.logger });
      }
      return blockers.length > 0 ? { hold: `waiting on ${blockers.length} blocker(s)` } : undefined;
    };

    // Step 3 (cont.): ledger `restarting`, and for scope 'all' restart Memda FIRST — a Memda
    // failure aborts the whole intent (`failed`), and CTM is never restarted on the back of it.
    const beforeRestart = async () => {
      const current = store.readIntent({ env });
      if (!current || !store.isPending(current)) throw new Error('intent_no_longer_pending');
      // Safety fix (A): the SECOND target check — after the idle wait, immediately before the
      // restart POST (and before scope `all`'s Memda POST below). Same rule, same verdict.
      await assertIntentOnTarget();
      intent = { ...current, state: 'restarting', updated_at: new Date().toISOString() };
      store.writeIntent(intent, { env });
      ledger({
        stage: 'restarting', intentId, scope: intent.scope, deadline_at: intent.deadline_at,
        requester: intent.requester,
      }, { env, logger: deps.logger });
      if (intent.scope === 'all') {
        const res = await httpJson(fetchImpl, `${baseUrl}/api/restart/memda?intent=${encodeURIComponent(intentId)}`, { method: 'POST' });
        if (!res.ok || res.status >= 400) throw new Error(`memda_restart_refused:${res.status}`);
      }
    };

    let result;
    try {
      // Safety fix (A): the FIRST target check — before ANY restart POST (CTM or Memda), and
      // again after the idle wait inside `beforeRestart`. A target that does not own this intent ends
      // the helper `failed` / `intent_not_on_target` with no POST at all (the catch below).
      await assertIntentOnTarget();
      result = await waitForIdleAndRestart({
        baseUrl,
        // The injected transport MUST reach the wait: the wait's own gate read and its `/api/restart/ctm`
        // POST are the two calls that can stop the box, so a caller that fakes `fetch` (a test, a probe)
        // must fake those too. Without this the wait silently uses the GLOBAL fetch and reaches whatever
        // really listens on `env.CTM_PORT` — a real restart of a live CTM from a unit test.
        fetchImpl,
        sha: () => tip(repoRoot) || '',
        ...(sleepImpl ? { sleepImpl } : {}),
        now,
        requester,
        skipIfAlreadyRunning: false,
        idleDeadline: Date.parse(intent.deadline_at),
        onIdlePoll,
        beforeRestart,
        unitState: unitStateProbe,
        log: out,
      });
    } catch (error) {
      // A `beforeRestart` failure (Memda refused) or a thrown wait ends the intent `failed` —
      // CTM is NOT restarted.
      const reason = String((error && error.message) || error);
      setState('failed', reason);
      ledger({ stage: 'failed', intentId, scope: intent.scope, deadline_at: intent.deadline_at, requester: intent.requester, verdict: reason }, { env, logger: deps.logger });
      const file = writeVerdict('failed', { reason });
      out(`intent ${intentId}: failed (${reason})`);
      return { status: 'failed', verdictFile: file };
    }

    const status = result && result.status;
    let outcome;
    if (status === 'confirmed' || status === 'already_running') outcome = 'done';
    else if (status === 'busy_timeout') outcome = 'expired';
    else if (status === 'cancelled') outcome = 'cancelled';
    else outcome = 'failed';

    // `restarting` set by beforeRestart is terminal here; a cancelled intent keeps its cancelled state.
    // The `verdict` is the WAIT's own word (`confirmed` / `busy_timeout` / `readyz_timeout` /
    // `primary_down` / `hook_failed`), not the state's — it is what says WHY a `failed` intent failed.
    const verdictWord = status || outcome;
    const finalIntent = outcome === 'cancelled' && intent.state === 'cancelled' ? intent : setState(outcome, verdictWord);
    const blockerRows = finalIntent.last_blockers || intent.last_blockers || [];
    if (outcome === 'expired') {
      // Raise the ONE owner notice through the HTTP door the API owns.
      await httpJson(fetchImpl, `${baseUrl}/api/restart/intent/expired`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intentId }),
      });
    }
    ledger({ stage: outcome, intentId, scope: intent.scope, deadline_at: intent.deadline_at, requester: intent.requester, blockers: blockerRows, verdict: verdictWord }, { env, logger: deps.logger });
    const file = writeVerdict(outcome, { reason: (result && result.reason) || null });
    out(`intent ${intentId}: ${outcome}`);
    return { status: outcome, verdictFile: file };
  }

  if (intentId) return runIntentRestart();

  const startedAt = new Date().toISOString();
  const fallback = checkoutTip(repoRoot);
  let verdict;
  let confirmedSha = fallback;
  const refusal = restartRefusalReason(env);
  if (refusal) {
    verdict = { status: 'refused', reason: refusal };
  } else if (!(await fleetUpdate.selfRestartAllowed(repoRoot))) {
    // The same freeze the launcher read. Re-checked HERE because a helper started by
    // an OLDER process — or this mode reached directly as `tools/fleet-apply.js --idle-restart` — must
    // still honour it. Refused before any idle wait or restart POST.
    verdict = { status: 'refused', reason: 'self_restart_off' };
  } else if (!fallback) {
    verdict = { status: 'refused', reason: 'no_core_build' };
  } else {
    const result = await waitForIdleAndRestart({
      baseUrl: `http://127.0.0.1:${env.CTM_PORT}`,
      // Same reason as the intent path above: an injected transport must reach the wait, so this
      // mode's own tests/probes can never fall through to the GLOBAL fetch and restart a real CTM.
      fetchImpl,
      sha: () => checkoutTip(repoRoot) || fallback,
      requester: 'fleet-sync',
      skipIfAlreadyRunning: false,
      unitState: unitStateProbe,
      log: out,
    });
    verdict = { status: result.status, reason: result.reason || null };
    confirmedSha = result.sha || fallback;
  }
  const file = writeFleetRestartVerdict(env.CTM_DATA_DIR, {
    contract: 1, ...verdict, sha: confirmedSha || null, pid: process.pid, startedAt, finishedAt: new Date().toISOString(),
  });
  out(`restart ${verdict.status}${verdict.reason ? ` (${verdict.reason})` : ''}`);
  return { status: verdict.status, verdictFile: file };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (isIdleRestartArgv(argv)) {
    runFleetIdleRestart({ intentId: parseIntentId(argv, process.env) }).then(
      // `confirmed` / `already_running` are the two outcomes that mean "this box is on the build";
      // `done`/`cancelled` mean an intent finished or had nothing to do — all exit 0. Every other
      // status (a refusal, `expired`, `failed`) is reported in the verdict file and exits 3, exactly
      // as a refused apply does.
      (outcome) => { process.exitCode = ['confirmed', 'already_running', 'done', 'cancelled'].includes(outcome.status) ? 0 : 3; },
      (error) => {
        process.stdout.write(`[fleet-apply] fatal: ${(error && error.stack) || error}\n`);
        process.exitCode = 6;
      },
    );
  } else {
    const args = parseFleetApplyArgs(argv);
    if (args.error) {
      process.stdout.write(`[fleet-apply] refused: ${args.error} (usage: fleet-apply.js [--local] [--now] <to-sha>)\n`);
      process.exitCode = 3;
    } else {
      runFleetApply({ to: args.to, local: args.local, urgent: args.now })
        .then((outcome) => { process.exitCode = outcome.code; })
        .catch((error) => {
          // REPORT: the helper is detached and headless — its log line is the only trace a human gets.
          process.stdout.write(`[fleet-apply] fatal: ${(error && error.stack) || error}\n`);
          process.exitCode = 6;
        });
    }
  }
}

module.exports = {
  FLEET_LOCKFILES,
  FLEET_PROJECTS,
  FLEET_RESTART_DIR,
  FLEET_RESTART_VERDICT_FILE,
  IDLE_RESTART_FLAG,
  INSTALL_STEPS,
  MAX_RESTART_LOOPS,
  checkoutTip,
  ensureCtmNoSwapDropIn,
  isIdleRestartArgv,
  fleetLockfilesFor,
  fleetRestartDir,
  fleetRestartVerdictPath,
  formatIntentRequester,
  gateBlockingCount,
  blockersFromGate,
  installStepsFor,
  parseFleetApplyArgs,
  parseIntentId,
  readyzSha,
  runFleetApply,
  runFleetIdleRestart,
  unitStateProbe,
  writeFleetRestartVerdict,
};
