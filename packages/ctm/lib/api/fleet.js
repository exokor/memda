'use strict';

// the fleet route cluster.
//
//   GET /api/fleet/status (read, peerControl) -> { ok,...readFleetStatus() }
//   POST /api/fleet/bundle?to=<40-hex sha>     (admin, peerControl) -> 202 | 400 | 409 | 413
//
// This is the BOX side of the fleet: a hub asks each member "what is your checkout?" and decides
// eligibility from the answer (channel git + branch main + clean tree) — there is no `autoUpdate`
// setting — then PUSHES the fast-forward bundle it built
// (`git bundle create - <boxHead>..<target>`) as the raw body of the bundle route. The box
// verifies, parks it in `refs/fleet/incoming`, and hands the apply to the detached helper — the hub
// never runs a command on the box.
//
// Same shape as lib/api/machine-pool.js and lib/api/machines.js: NEW surface, so there is no legacy
// handleApi branch to delete and tests-integration/api-router-parity.test.js's no-dual-dispatch rule
// is satisfied by construction. The auth rows live in lib/auth-rules.js (`read` + peerControl on the
// status GET, `admin` + peerControl on the bundle POST — NOT loopbackOnly, because a hub on another
// machine reaches them over the peer bearer).

const path = require('node:path');
const { registerApiRoutes } = require('../api-router');
const fleetUpdate = require('../fleet-update');
// The fleet status route's memory-evidence normalizer (both the CTM snapshot and the
// observed Memda report). Pure — see lib/agent-memory-runtime.js.
const agentMemoryRuntime = require('../agent-memory-runtime');
const originFollower = require('../fleet-origin-follower');
const { createResolverTick, runGitAsync, resolveCommonDir } = require('../fleet-resolver-tick');
// the fix-session
// tick and the code-red notifier it drives. Loaded here rather than from server/init/13.js so that
// file keeps its size budget and the whole fix-request wiring stays in one route cluster.
const { createFixSessionTick, createCodeRedNotifier, fixTickArmable, isLandingWriterRole, closeMirrorRequests } = require('../landing-fix-sessions');
const { loadTargetLandingConfig } = require('../landing/config');
// (the stale-worktree re-mint): the landing writers require a POSITIVE instance role, emitted
// once per configure by the ONE role resolver (test/dev/primary/installed/unknown). A test-booted CTM
// server's repoRoot is this checkout, so its `<common>/landing` is the REAL shared store — see
// `fixTickArmable`.
const { resolveInstanceRole } = require('../instance-role');
// The stale-fence alarm's
// TIMER. `fenceStaleness`/`alarmFenceStale` were reachable only from `land status` — a command a human
// runs — which is why a fence outage can go unseen by the box itself.
const { createFenceAlarmTick } = require('../landing/fence-alarm-tick');
// The same
// timer gains a RECOVERY half — when V is stale and nothing is live, it starts the missing runner
// instead of only alarming. The launcher and its arguments are `fenceRecoveryLaunch` below (spread into
// the tick at its construction site), so a wiring that cannot be built degrades to the tick's
// `no_launcher` branch instead of disarming the alarm. Restart-gated.
const runnerLaunch = require('../landing/runner-launch');
const runnerCode = require('../landing/runner-code');
// The API's own path to THIS checkout's `bin/land.js` and the child env it hands a runner
// (`lib/api/landing.js#spawnDetachedRunner` launches the same script off the same two exports).
const landingApi = require('./landing');
// The
// STRANDED-WORK alarm's TIMER. The census and its `land status` listing
// are both things a human has to run; this tick is what wakes the box itself — on EVERY box, not
// only the integrator, unlike the fence alarm above.
const { createUnaccountedAlarmTick } = require('../landing/unaccounted-alarm');
// The landing root (`<git common dir>/landing`) the fence observation file lives under — the same
// directory the status route below spells `landingRoot`. `landingDir` is the CLI's own resolver.
const landingState = require('../landing/state');
// The SHARED
// integrator role read — `.ctm.json#landing.integrator` names the one box that integrates, and each
// clone learns its own id from local git config `landing.boxId`. The same module the origin follower
// uses (lib/fleet-origin-follower.js), so both consumers of "is this box the integrator?" agree.
const integrator = require('../landing/integrator');
// The ONE
// reaper that releases an ended one-off attempt's session, commits, worktree and branch. It is armed
// beside the fixer tick, reads the same ledger and the same effects, and never wakes an LLM.
const { createOneOffReaper } = require('../oneoff/reaper');
// The
// PROGRESS CLOCK and the UNBLOCK LADDER. Armed with the reaper — a running attempt is never ended for
// age, only after the ladder for its observed state has been tried, so the two belong to one tick.
const { createFactsReader, createProgressStep } = require('../oneoff/progress');
const { createLadder } = require('../oneoff/ladder');
const oneOffHookFacts = require('../oneoff/hook-facts');
// The ONE family matcher / work-item resolver, plus the two readers that
// turn a spawner's own durable record (resolver.json, a fix-request file) into the work item it names.
// Shared with lib/oneoff/reaper.js, so the adoption predicate and the ledger cannot disagree.
const { syncWorkKeyOf, fixRequestSessionIds } = require('../oneoff/families');
const { boolFlag } = require('../env-flags');
// The shared strict responsibility checker — the box side of the
// update-authority fence, the same predicate and codes the hub sender uses.
const replicaAuthority = require('../replica-authority');

// The repo root that contains `packages/ctm/` — `lib/api/` is three levels below it.
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

// The role this box takes when the role read itself is unavailable. "No integrator
// configured" is `lib/landing/integrator.js#role`'s own answer for an absent `landing.integrator`, and
// it is the pre-Track-B behaviour — so a checkout whose role cannot be read never refuses its own work.
const ROLE_UNCONFIGURED = Object.freeze({ role: 'integrator', integrator: null, boxId: null, configured: false });

let _deps = null;
// The CTM origin follower's
// handle, so a re-configure (dev reload, tests) stops the previous timer instead of stacking one.
let _follower = null;
// The fix-session tick's handle, for the same reason — a re-configure stops the old timer.
let _fixTick = null;
// The stale-fence alarm tick's handle, for the same reason.
let _fenceAlarmTick = null;
// The stranded-work alarm tick's handle, for the same reason.
let _unaccountedAlarmTick = null;
// The one-off reaper's handle, for the same reason.
let _oneOffReaper = null;
// The ONE ledger both
// spawners write through (lib/oneoff/ledger.js). It is built here — the file that already owns both
// ticks' deps — and passed to each tick as `ledger`. `undefined` = not built yet, `null` = this
// process cannot build one (a bare harness, or a pre-initDb boot), which makes the door skip the row
// rather than fail a spawn.
let _oneOffLedger;
let _oneOffLedgerWarned = false;

/** The core db handle, resolved lazily: lib/pool-status.js's `require('../../db')` pattern. */
function _coreHandle() {
  const dbModule = require('../../db');
  if (dbModule && typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return dbModule.getDb();
}

/** The process's one-off ledger (built once), or null when this process cannot have one. */
function _oneOffLedgerFor() {
  if (_oneOffLedger !== undefined) return _oneOffLedger;
  _oneOffLedger = null;
  try {
    const { createOneOffLedger } = require('../oneoff/ledger');
    _oneOffLedger = createOneOffLedger({ getDb: _coreHandle });
  } catch (error) {
    // REPORT: the ledger is optional bookkeeping; the ticks below are not. A process that cannot
    // build one must still spawn its fixer/resolver — the door then writes no row.
    if (!_oneOffLedgerWarned) {
      _oneOffLedgerWarned = true;
      console.warn(`[fleet] one-off ledger unavailable: ${(error && error.message) || error}`);
    }
  }
  return _oneOffLedger;
}

/**
 * The code-red notifier, built from the resolver effects' OWN `notifyCodeRed` — the
 * function `lib/fleet-resolver-effects.js` closes over this process's mobile dispatcher with, so there
 * is no second dispatcher, no registry and no new server.js argument — plus the desktop notifier.
 *
 * A process whose effects carry no `notifyCodeRed` (an older wiring, a stub) still gets a notifier: the
 * push is skipped and REPORTED by the notifier, and the desktop notice is unaffected.
 */
function buildCodeRedNotifier(effects) {
  return createCodeRedNotifier({
    notifyCodeRed: effects && typeof effects.notifyCodeRed === 'function' ? effects.notifyCodeRed : null,
    // Lazily required: lib/desktop-notify.js is only needed when a code red actually arrives.
    notifyDesktop: (title, body) => require('../desktop-notify').notifyDesktop(title, body),
  });
}

// The actionable identities one alarm names, at most this many, then the rest are counted — the same
// "name what the reader can act on" rule `lib/landing/fence-status.js#identityList` follows.
const FENCE_ALARM_ID_LIMIT = 4;

/**
 * The OWNER-FACING text of one stale-fence alarm. The identities are the ones
 * `land status` prints, shortened the same way (the observation stores `<kind>\u0000<phase>\u0000<key>`,
 * and a NUL is spelled `:` on every human line).
 */
function fenceAlarmSummary(alarm) {
  const source = alarm || {};
  const sha = String(source.validated || '').slice(0, 12);
  const ids = (Array.isArray(source.identities) ? source.identities : [])
    .filter((key) => key !== null && key !== undefined && key !== '')
    .slice(0, FENCE_ALARM_ID_LIMIT)
    .map((key) => String(key).replace(/\u0000/g, ':'));
  const behind = Number.isFinite(source.behind) ? String(source.behind) : '?';
  const age = Number.isFinite(source.ageMs) ? `, ${Math.round(source.ageMs / 3600000)}h behind` : '';
  const list = ids.length ? ` [${ids.join(', ')}]` : '';
  return `FENCE STALE: validated ${sha} is ${behind} commit(s) behind main${age}`
    + ` (since ${source.since || 'unknown'}; ${source.reason || 'unknown'};`
    + ` last verifier: ${source.lastVerdict || 'none'}${list}) — re-run: land verify`;
}

/**
 * The stale-fence alarm's DELIVERY — the same phone/desktop seam the code-red
 * notifier above reaches the owner through (`lib/fleet-resolver-effects.js#notifyCodeRed` → the
 * EXISTING `landing_code_red` category at severity `high`, which quiet hours do not suppress, beside
 * `lib/desktop-notify.js`). No new transport, no new dispatcher category: the fence details ride in the
 * message text.
 *
 * Fire-and-forget, exactly like `createCodeRedNotifier#deliver`: a push endpoint that hangs must never
 * hold the tick, and `lib/landing/fence.js#alarmFenceStale` has already written the metrics row that is
 * the durable record. The push id carries the alarm's AGE, so the dispatcher's own `stateKey` dedupe
 * collapses a re-tick inside one interval while the NEXT interval's alarm still gets through.
 */
function buildFenceAlarmNotifier(effects) {
  return (alarm) => {
    const summary = fenceAlarmSummary(alarm);
    if (effects && typeof effects.notifyCodeRed === 'function') {
      Promise.resolve(effects.notifyCodeRed({ id: `fence-stale:${(alarm && alarm.validated) || ''}:${(alarm && alarm.ageMs) || 0}`, privatePreview: summary }))
        .catch((error) => {
          /* REPORT: a failed push is not a failed alarm — the metrics row and the desktop notice stand */
          console.warn(`[fleet] fence-stale push failed: ${(error && error.message) || error}`);
        });
    } else {
      console.warn('[fleet] no mobile push wired for the stale-fence alarm; the desktop notice is the only delivery');
    }
    try {
      require('../desktop-notify').notifyDesktop('CTM landing: FENCE STALE', summary);
    } catch (error) {
      /* REPORT: a desktop notice is best-effort (lib/desktop-notify.js is a no-op off darwin and
         swallows its own osascript failure); never let one stop the tick */
      console.warn(`[fleet] fence-stale desktop notify failed: ${(error && error.message) || error}`);
    }
  };
}

// The job ids one stranded-work alarm names, at most this many, then the rest are counted — the same
// "name what the reader can act on" rule `fenceAlarmSummary` follows above.
const UNACCOUNTED_ALARM_ID_LIMIT = 4;

/**
 * The OWNER-FACING text of one stranded-work alarm. It NAMES THE BOX (
 * a payload a reader cannot attribute to a machine is not an alarm), splits the structural count from
 * the residual one (only structural alarms; the residual number rides along so the reader sees the
 * whole census), and says which of the two conditions fired. `re-run: land status` is the fix loop the
 * reader is being pushed into — the same "name the command" shape the fence alarm uses.
 */
function unaccountedAlarmSummary(alarm) {
  const source = alarm || {};
  const ids = (Array.isArray(source.structuralIds) ? source.structuralIds : [])
    .filter((id) => id !== null && id !== undefined && id !== '')
    .slice(0, UNACCOUNTED_ALARM_ID_LIMIT)
    .map((id) => String(id));
  const structural = Number.isFinite(source.structural) ? String(source.structural) : '?';
  const residual = Number.isFinite(source.residual) ? String(source.residual) : '?';
  const oldest = Number.isFinite(source.oldestAgeMs) ? `, oldest ${Math.floor(source.oldestAgeMs / 86400000)}d` : '';
  const depth = Number.isFinite(source.orderDepth) ? String(source.orderDepth) : '?';
  const runner = source.runnerLive ? 'a live runner' : 'no live runner';
  const reasons = (Array.isArray(source.reasons) ? source.reasons : []).join('+') || 'unknown';
  const list = ids.length ? ` [${ids.join(', ')}]` : '';
  // Fix-2: a payload about a permanently-failed MIRROR forward carries the ONE sentence that says how to
  // recover it (resubmit from the branch in a CTM session, or re-import the kept outbox bundle).
  // `recovery.js` cannot be the fix — it repairs only `blocked`/`parked_conflict`, on the integrator — so
  // the alarm text IS the recovery loop. Present ONLY when the payload has it, so every other alarm's
  // text stays byte-for-byte what it was.
  const hint = typeof source.recoveryHint === 'string' && source.recoveryHint ? ` — ${source.recoveryHint}` : '';
  return `UNACCOUNTED: box ${source.box || 'unnamed'} (${source.role || 'integrator'}) —`
    + ` ${structural} structural${oldest}, ${residual} residual; order ${depth} with ${runner};`
    + ` ${reasons}${list}${hint} — re-run: land status`;
}

/**
 * The stranded-work alarm's DELIVERY — the SAME phone/desktop seam the fence
 * alarm above reaches the owner through (`lib/fleet-resolver-effects.js#notifyCodeRed` → the existing
 * `landing_code_red` category at severity `high`, which quiet hours do not suppress, beside
 * `lib/desktop-notify.js`). No new transport, no new dispatcher category: the stranded-job details ride
 * in the message text.
 *
 * Fire-and-forget, exactly like `buildFenceAlarmNotifier`: a push endpoint that hangs must never hold
 * the tick, and `unaccounted-alarm.js` has already written the dedupe stamp that is the durable
 * record. The push id carries the box, the reasons and the order depth, so the dispatcher's own
 * `stateKey` dedupe collapses a re-tick inside one interval while the NEXT interval's alarm gets
 * through.
 */
function buildUnaccountedAlarmNotifier(effects) {
  return (alarm) => {
    const summary = unaccountedAlarmSummary(alarm);
    if (effects && typeof effects.notifyCodeRed === 'function') {
      const key = `${(alarm && alarm.box) || 'unnamed'}:${(alarm && Array.isArray(alarm.reasons) ? alarm.reasons.join('+') : '')}:${(alarm && alarm.orderDepth) || 0}`;
      Promise.resolve(effects.notifyCodeRed({ id: `landing-unaccounted:${key}`, privatePreview: summary }))
        .catch((error) => {
          /* REPORT: a failed push is not a failed alarm — the dedupe stamp and the desktop notice stand */
          console.warn(`[fleet] stranded-work push failed: ${(error && error.message) || error}`);
        });
    } else {
      console.warn('[fleet] no mobile push wired for the stranded-work alarm; the desktop notice is the only delivery');
    }
    try {
      require('../desktop-notify').notifyDesktop('CTM landing: UNACCOUNTED', summary);
    } catch (error) {
      /* REPORT: a desktop notice is best-effort (lib/desktop-notify.js is a no-op off darwin and
         swallows its own osascript failure); never let one stop the tick */
      console.warn(`[fleet] stranded-work desktop notify failed: ${(error && error.message) || error}`);
    }
  };
}

/**
 * Every background tick this module has armed, stopped and forgotten — the FIRST statement of
 * `configure`, so a re-configure (a dev reload, a test, a second boot in one process) never stacks a
 * second interval on the first. ONE list, deliberately: adding a tick to `configure` means adding it
 * here too, and a missed stop is a leaked timer rather than a silent double-push. Extracted from
 * `configure` itself so that function stays inside its own-line budget
 * (the export's function-size view). `_follower` is the one handle that is not nulled
 * afterwards — the follower's `start` returns a handle whose state the next `start` replaces itself.
 */
function stopArmableTicks() {
  if (_follower && typeof _follower.stop === 'function') _follower.stop();
  if (_fixTick && typeof _fixTick.stop === 'function') _fixTick.stop();
  _fixTick = null;
  if (_fenceAlarmTick && typeof _fenceAlarmTick.stop === 'function') _fenceAlarmTick.stop();
  _fenceAlarmTick = null;
  if (_unaccountedAlarmTick && typeof _unaccountedAlarmTick.stop === 'function') _unaccountedAlarmTick.stop();
  _unaccountedAlarmTick = null;
  require('../landing/queue-self-check-tick').stopQueueSelfCheck(); // The queue self-check tick (armed in `configure`), stopped with the rest
  if (_oneOffReaper && typeof _oneOffReaper.stop === 'function') _oneOffReaper.stop();
  _oneOffReaper = null;
}

/**
 * The
 * fence timer's RECOVERY half — the launcher, and the arguments `lib/landing/runner-launch.js#launchRunner`
 * needs, built like the ONE existing launch site (`bin/land.js#spawnRunner`,:1222-1234):
 *
 *   `cwd`      MAIN's worktree: the runner outlives the checkout that started it, and a linked worktree
 *              removed while it drains makes every later policy read throw ENOENT (`bin/land.js:1214-1220`).
 *   `script`   `lib/landing/runner-code.js#runnerScriptFor(main, …)` — the repository's landing code as
 *              MAIN's committed tree has it (the certified engine pin, on an enrolled repository).
 *   `logPath`  `<landing>/logs/runner-fence-recovery-<stamp>-<pid>.log`, named apart from the
 *              `runner-<stamp>-<pid>.log` a `land submit` writes, so a recovery is never read as a submit.
 *   `env`      `lib/api/landing.js#cliEnv()` — the API-side counterpart of the CLI's `childEnv()`, the same
 *              env `lib/api/landing.js#spawnDetachedRunner` hands its runner.
 *
 * Two deliberate differences from that site, forced by where THIS code runs (CTM's main thread, under
 * `bin/main-thread-lint.js`):
 *   * main's worktree is read by `lib/fleet-update.js#mainWorktreeOf` — the ASYNC API-path twin of
 *     `lib/landing/git.js#mainWorktreeOf`, and the same answer (the first `git worktree list` record). The
 *     API may not require the CLI-only `lib/landing/git.js` (the cli-only rule: no synchronous git on the
 *     server main thread), so the read happens in the launcher, where `await` is available.
 *   * the runner is therefore re-rooted at main *inside* the launcher; the options below carry this
 *     checkout's own values, so a tick that reports `launched` still names where it started, and a
 *     worktree read that fails starts the runner here rather than starting nothing.
 *
 * `launch`/`mainOf` are injected for a test — the same seam `lib/api/landing.js#spawnDetachedRunner` gives
 * `platform`/`env`/`spawn`; production passes neither. A throw building the options is REPORTED and
 * answered `{}`: a spread of nothing leaves the tick launcher-less (its `no_launcher` branch, reported
 * once), which is strictly better than losing the alarm this tick exists to raise.
 *
 * @param {string} repoRoot this box's repository root (the CTM checkout it runs from)
 * @param {{launch?: Function|null, mainOf?: Function|null, now?: Date|null}} [deps]
 * @returns {{launcher?: Function, launchOptions?: object}} the tick's seams
 */
function fenceRecoveryLaunch(repoRoot, { launch = null, mainOf = null, now = null } = {}) {
  try {
    const launchRunner = typeof launch === 'function' ? launch : runnerLaunch.launchRunner;
    const mainWorktree = typeof mainOf === 'function' ? mainOf : (dir) => fleetUpdate.mainWorktreeOf(dir);
    const stamp = (now instanceof Date ? now : new Date()).toISOString().replace(/[:.]/g, '-');
    return {
      launcher: async (options) => {
        let main = repoRoot;
        try {
          main = (await mainWorktree(repoRoot)) || repoRoot;
        } catch (error) {
          /* REPORT: an unreadable worktree listing is not a reason to start nothing — the runner re-roots
             itself at main on its own first line (`bin/land.js#cmdRun`), so this starts it here instead */
          console.warn(`[fleet] fence recovery: main worktree read failed (${(error && error.message) || error})`);
        }
        return launchRunner({ ...options, cwd: main, script: runnerCode.runnerScriptFor(main, options.script) });
      },
      launchOptions: {
        cwd: repoRoot,
        script: landingApi.CLI_PATH,
        logPath: path.join(require('../landing/queue').ensureLogsDir(landingState.landingDir(repoRoot)), `runner-fence-recovery-${stamp}-${process.pid}.log`),
        nodePath: process.execPath,
        env: landingApi.cliEnv(),
        progress: (line) => console.log(`[fleet] fence recovery: ${line}`),
      },
    };
  } catch (error) {
    /* REPORT: the alarm half is optional and this is its recovery half — a tick with no launcher reports
       `no_launcher` once and keeps alarming, which is the behaviour that shipped before this change */
    console.warn(`[fleet] fence recovery not wired: ${(error && error.message) || error}`);
    return {};
  }
}

/**
 * the STRANDED-WORK alarm tick. DELIBERATELY OUTSIDE the
 * integrator gate the fixer/fence ticks sit inside: is explicit that the count is present on EVERY
 * box, and the mirror is where the stranded jobs actually were — a job can sit on a box
 * that had armed no landing timer at all. The box that skips it is a non-WRITER instance — a dev
 * instance or a test-booted server, both of which share the primary's landing root (`fixTickArmable()`
 * with no ROLE argument — the SAME mirror-still-arms half of that predicate the one-off reaper below
 * uses — and the landed-writer INSTANCE role,). It decides nothing about jobs: the
 * classification is `lib/landing/accounting.js`'s census and the row shape is
 * `lib/landing/queue-read-models.js#unaccountedRows` — this only asks, every
 * `CTM_LANDING_UNACCOUNTED_TICK_MS`, whether `severity:'structural'` rows exist or `order` is non-empty
 * with no live runner, and pushes through the same phone/desktop seam as the fence alarm. Restart-gated
 * it takes effect at the next CTM restart. A throw is reported and dropped: an optional
 * background timer must never take the server down. Kept out of `configure` for that function's
 * own-line budget.
 *
 * @param {{repoRoot?: string, boxRole?: object|null, effects?: object|null, instanceRole?: string}} options
 * @returns {object|null} the tick handle, or `null` when nothing was armed
 */
function armUnaccountedAlarm({ repoRoot = DEFAULT_REPO_ROOT, boxRole = null, effects = null, instanceRole = undefined } = {}) {
  try {
    const resolvedRole = resolveWriterInstanceRole(instanceRole, null);
    if (!fixTickArmable(undefined, { instanceRole: resolvedRole })) {
      logWriterNotArmed('stranded-work alarm', resolvedRole);
      return null;
    }
    // The same landing root the fence alarm reads (`landingState.landingDir`) — where census and
    // this box's `runner/` lease live. `boxRole` names this box in the payload.
    _unaccountedAlarmTick = createUnaccountedAlarmTick({
      root: landingState.landingDir(repoRoot),
      role: boxRole && boxRole.role ? boxRole.role : 'integrator',
      box: boxRole && boxRole.boxId ? boxRole.boxId : null,
      notify: buildUnaccountedAlarmNotifier(effects),
    });
    _unaccountedAlarmTick.start();
    return _unaccountedAlarmTick;
  } catch (error) {
    // REPORT: the alarm half is optional; the follower and the routes below are not.
    console.warn(`[fleet] stranded-work alarm not started: ${(error && error.message) || error}`);
    return null;
  }
}

/**
 * `workItems`: "is this attempt's work item finished?" — the fix requests a
 * `red_fixer` attempt serves, or the resolver record a `fleet_resolver` attempt serves. Read through
 * the SAME two readers the spawners use (`lib/landing/fix-request.js`, `lib/fleet-resolver.js`), so
 * the reaper can never disagree with the spawner about what "closed" means. Anything unreadable is
 * `false`: an attempt is ended on positive evidence only, and the next tick asks again.
 *
 * A work item that is GONE (the request file was retired, a mirror's copy) counts as closed
 * an attempt whose work item no longer exists must not hold a worktree for ever.
 */
function buildOneOffWorkItems() {
  return {
    async isClosed(row) {
      const keys = Array.isArray(row.workKeys) ? row.workKeys.map(String).filter(Boolean) : [];
      if (!keys.length) return false;
      // The door stores `<common>/landing` as `landing_root`, so the common dir (where resolver.json
      // lives) is its parent — no second path rule.
      const landingRoot = String(row.landing_root || '');
      const commonDir = landingRoot ? path.dirname(landingRoot) : '';
      if (String(row.work_kind) === 'fix_request') {
        const requests = await require('../landing/fix-request').readFixRequests(landingRoot);
        const byId = new Map(requests.filter((request) => request && request.id).map((request) => [String(request.id), request]));
        return keys.every((id) => {
          const request = byId.get(id);
          return !request || Boolean(request.closed);
        });
      }
      if (String(row.work_kind) === 'sync_job') {
        const state = await require('../fleet-resolver').readState(commonDir);
        const current = state && state.current ? state.current : null;
        // A key that is no longer the live record (settled, gave up, or claimed away) is finished.
        // An ADOPTED sync attempt reads its work key off a branch name, which carries only
        // the 12-hex tip (`sync/origin-<tip12>`) — so the live record answers to its own key, its tip
        // and its branch, and a still-live record is "open" for both spellings.
        const live = current
          ? (key) => String(current.key) === key
            || (String(current.tip || '') && String(current.tip).startsWith(key))
            || String(current.branch || '') === `sync/origin-${key}`
          : () => false;
        return keys.every((key) => !live(key));
      }
      return false;
    },

    /**
     * (last sentence) /: a ladder end IS a failed attempt. The reaper calls this
     * when it terminalizes a `red_fixer` row whose reason is `loop:*`, `stuck:*` or `hard_cap`; the
     * record it writes is the SAME `attempts[]` entry `lib/landing-fix-sessions.js#endAttempt` writes
     * (`fixRequest.recordAttempt`, the writer `planFixer`'s `FIXER_MAX_FAILED_ATTEMPTS = 2` counts), so
     * two stuck attempts on one request escalate to the owner exactly once.
     *
     * IDEMPOTENT per attempt: a request that already carries a `failed` entry for this session is left
     * alone, so a retried tick or a second reaper cannot double-count. Returns how many records were
     * written (0 when nothing needed one).
     */
    async onAttemptEnded(row, reason) {
      const keys = Array.isArray(row.workKeys) ? row.workKeys.map(String).filter(Boolean) : [];
      const landingRoot = String(row.landing_root || '');
      const sessionId = String(row.ctm_session_id || '');
      // An adopted row may have no landing root, and an orphan never has a session: neither has a
      // fix request to record against.
      if (!keys.length || !landingRoot || !sessionId) return 0;
      const fixRequest = require('../landing/fix-request');
      let requests = [];
      try {
        requests = await fixRequest.readFixRequests(landingRoot);
      } catch (error) {
        // REPORT: an unreadable request directory loses this record, not the tick — the reaper's own
        // row is already terminal and `land status` shows it.
        console.warn(`[fleet] failed-attempt record could not read fix requests: ${(error && error.message) || error}`);
        return 0;
      }
      const byId = new Map(requests.filter((request) => request && request.id).map((request) => [String(request.id), request]));
      let written = 0;
      for (const id of keys) {
        const record = byId.get(id);
        if (!record) continue;
        const attempts = Array.isArray(record.attempts) ? record.attempts : [];
        if (attempts.some((entry) => entry && String(entry.sessionId) === sessionId && String(entry.outcome) === 'failed')) continue;
        // The attempt NUMBER comes from the live stamp the spawn wrote (`fixer = {sessionId, attempt}`),
        // exactly as `endAttempt` reads it; an adopted attempt has no stamp and records `null`.
        const stamp = record.fixer && String(record.fixer.sessionId) === sessionId ? record.fixer : null;
        try {
          await fixRequest.recordAttempt(landingRoot, id, {
            sessionId,
            attempt: stamp ? stamp.attempt : null,
            at: new Date().toISOString(),
            outcome: 'failed',
            why: textOf(reason),
          });
          written += 1;
        } catch (error) {
          // REPORT: one unwritable record must not stop the others (endAttempt takes the same line).
          console.warn(`[fleet] failed-attempt record on ${id} not written: ${(error && error.message) || error}`);
        }
      }
      return written;
    },
  };
}

// ── The reaper's adoption and orphan-pass readers ─────────────────────────────
//
// adoption needs two things this file can reach and the reaper cannot: the DERIVABLE origin rows
// ("was this session queue-spawned?") and the LIVE session map. Both are read here, once, and handed to
// the reaper as plain readers — the reaper itself stays free of SQL and of the session map.

/**
 * TAKEOVER GUARD: did the OWNER name this session by hand, as the LIVE session object
 * reports it? Such a session is the owner's own session, not a queue one-off, and no adoption reader
 * may claim it (see `buildOneOffAutomaticRoots`).
 *
 * THE LIVE OBJECT IS THE LESSER READING. The field the live session object carries is the camelCase
 * `userRenamed`, and the ONLY writers that set it are in-process:
 *   * `server/parts/42-active-session.js#handleRename` → `session.userRenamed = true`
 *   * `server/parts/17-schedule-recent.js#_applyUserTitleToRecentApiSession` → `session.userRenamed = true`
 *     (with `titleSource = 'user'`, `titleStatus = 'user_renamed'`)
 *   * the sessions payload publishes the same fact (`server/parts/44-session-payload.js:412`).
 * The boot restore is NOT one of them: `server/parts/52-restart-guard.js:429` writes
 * `s.userRenamed = !!dbRow.user_renamed` onto the RECENT-session rows (`allSessions`), not onto the
 * live session map (`S.sessions`) — so a session the owner renamed before this process started carries
 * no live flag at all, and a guard that reads only this one lets it through. The durable fact is the
 * `ctm_sessions.user_renamed` column, and `readOwnerClaims` (below) is where adoption reads it.
 * The snake_case spelling (the DB column) and a `meta`-carried copy are honoured here too: the
 * catalog/fleet merge seams pass session rows through in their own spelling, and a guard that can be
 * spelled around is not a guard.
 *
 * @param {object} session one entry of the live session map
 * @returns {boolean}
 */
function ownerRenamedOf(session) {
  if (!session || typeof session !== 'object') return false;
  if (session.userRenamed) return true;
  if (session.user_renamed) return true;
  if (session.meta && session.meta.userRenamed) return true;
  return false;
}

/** The live sessions, from the injected `sessions` dep AND the server's own session map. */
function liveSessionEntries() {
  const entries = new Map();
  const remember = (session) => {
    if (!session || typeof session !== 'object') return;
    const id = textOf(session.id || session.sessionId || session.ctmSessionId);
    const cwd = textOf(session.cwd || (session.meta && session.meta.cwd));
    if (!id && !cwd) return;
    entries.set(id || cwd, {
      ctmSessionId: id,
      cwd,
      branch: textOf(session.branch),
      // The owner's own claim, carried beside the identity so the adoption reader never has to
      // re-derive it from the raw session object (see `ownerRenamedOf`).
      userRenamed: ownerRenamedOf(session),
    });
  };
  for (const session of _sessions()) remember(session);
  try {
    // `sessions` is not part of this module's `configure` contract (it defaults to `() => []`), so the
    // production wiring reads the SAME live map every other server-side reader uses.
    for (const session of require('../../server-state').listSessions()) remember(session);
  } catch {
    /* expected: a harness without the server's session registry has whatever the injected dep gave it;
       an empty list is reported as an empty list, never as "everything is an orphan" (the reaper skips
       the orphan pass unless this reader is wired and the list is honest). */
  }
  return [...entries.values()];
}

// TAKEOVER GUARD: the session ids already REPORTed as owner-claimed, so one tick's 60 s cadence never
// repeats the same line.
const _ownerClaimedWarned = new Set();

/**
 * REPORT an owner-claimed session ONCE per process, keyed by session id: the reaper's 60 s tick asks
 * again and again, and the line is worth exactly one read. The memo grows only with the number of
 * owner-claimed sessions this box has ever NAMED in a record, which is a handful.
 *
 * @param {string} sessionId
 * @param {string} reason why the session is claimed — one of
 *   `owner_renamed`/`program_member`/`program_lane` (`readOwnerClaims`) or the live flag's
 *   `live_renamed` (`ownerRenamedOf`)
 */
function reportOwnerClaimed(sessionId, reason) {
  if (_ownerClaimedWarned.has(sessionId)) return;
  _ownerClaimedWarned.add(sessionId);
  console.warn(`[fleet] session ${sessionId} is ${reason}; NOT adopting it as a queue one-off`);
}

// the reasons `readOwnerClaims` answers with, most-specific first. A session the OWNER named
// wins over one a program merely holds, so the order is the precedence.
// added `group_member` last
// a session in a user group is closed by the GROUP, never by the reaper.
const OWNER_CLAIM_REASONS = Object.freeze(['owner_renamed', 'program_member', 'program_lane', 'group_member']);
// how many ids one `IN (?…)` statement binds. SQLite's own parameter ceiling is far above
// this; the chunk exists so ONE tick over a large session map can never build an unbounded statement.
const OWNER_CLAIM_CHUNK = 500;
// the `group_member` fact. `group_id IS NOT NULL` is what makes a row a
// MEMBERSHIP: the store keeps a tombstone row (group_id NULL) for a session that left, and a dissolved
// group NULL-s all its members in one transaction (lib/storage/session-group-store.js#dissolve).
// `session_group_members` is keyed `(machine, ctm_session_id)` and — since replication — holds
// OTHER machines' rows too, so a local session id that merely equals a FOREIGN row's id must NOT be
// claimed by this box (no local close path owns it, so it would never be reaped). The claim is
// therefore narrowed to this machine's own rows, proven by the same `instance_identity` id
// `lib/api/session-groups.js#_localInstanceId()` stamps into `machine`. The predicate is a
// correlation-free scalar subquery, so ONE prepared statement still covers the fact (the id binds
// the chunk; the read must not pay a second `prepare` for the id).
// SAFETY: an empty/unreadable LOCAL id can never narrow the claim away — `COALESCE(…, '') IN ('',
// machine)` is true for every row when there is no local id, i.e. today's machine-less answer. A
// grouped session must never LOSE its claim because of this change.
const OWNER_CLAIM_GROUP_SQL = 'SELECT DISTINCT ctm_session_id AS sid FROM session_group_members WHERE group_id IS NOT NULL AND COALESCE((SELECT instance_id FROM instance_identity LIMIT 1), \'\') IN (\'\', machine) AND ctm_session_id IN';
// The pre-change, machine-less group read: the SAFETY fallback when the id cannot even be READ (a store
// with the member table but no `instance_identity` — a bare fixture), where the subquery above throws.
const OWNER_CLAIM_GROUP_SQL_FALLBACK = 'SELECT DISTINCT ctm_session_id AS sid FROM session_group_members WHERE group_id IS NOT NULL AND ctm_session_id IN';

/** `[1..n] → [[1..500], [501..n], …]` — the bound-parameter windows one claim read uses. */
function chunksOf(items, size) {
  const out = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

/**
 * WHO OWNS these sessions, read from
 * the DURABLE state rather than from the live session object (which loses the rename flag on every
 * boot — see `ownerRenamedOf` above). A session the owner named by hand, or one that is a member of any
 * program, is NOT a queue one-off, whatever names it.
 *
 * THE FOUR FACTS, in precedence order (first reason wins):
 *   * `owner_renamed`  `ctm_sessions.user_renamed = 1` — the owner's own rename, which the live map
 *                      cannot be trusted for.
 *   * `program_member` `program_members.ctm_session_id` — a program EM/TL. Programs close their own
 *                      sessions (`lib/program/lane-close.js`, the EM rule in
 *                      `server/parts/39-handle-kill.js`); the one-off reaper never does.
 *   * `program_lane`   `program_lanes.ctm_session_id` — a lane, which has its own close path.
 *   * `group_member`   `session_group_members.ctm_session_id` with `group_id IS NOT NULL`, narrowed to
 * THIS machine's rows. The group owns its members' lifetime: its own
 *                      close route ends them and its own ungroup re-pins them, so the reaper never acts.
 * All four are CORE tables (`lib/migrations/v64-program-store.js`, `lib/migrations/v74-session-groups.js`)
 * reached through the one core handle the origin-row read above already uses.
 *
 * A store that cannot be READ throws. The caller must treat a throw as "claimed", never as
 * "unclaimed" — a destructive step never proceeds on an unknown ownership answer. The ONE exception is
 * a table that does not exist at all (`allOrMissing` below): that is a certain empty answer, not an
 * unknown one.
 *
 * @param {string[]} sessionIds
 * @returns {Map<string, 'owner_renamed'|'program_member'|'program_lane'|'group_member'>} claimed ids only
 */
function readOwnerClaims(sessionIds) {
  const ids = [];
  for (const value of Array.isArray(sessionIds) ? sessionIds : []) {
    const id = textOf(value).trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  const claims = new Map();
  if (!ids.length) return claims;
  const db = _coreHandle();
  for (const chunk of chunksOf(ids, OWNER_CLAIM_CHUNK)) {
    const holes = chunk.map(() => '?').join(',');
    // One statement per fact, ids BOUND as parameters (never interpolated).
    const queries = [
      ['SELECT id AS sid FROM ctm_sessions WHERE user_renamed = 1 AND id IN', OWNER_CLAIM_REASONS[0]],
      ['SELECT DISTINCT ctm_session_id AS sid FROM program_members WHERE ctm_session_id IN', OWNER_CLAIM_REASONS[1]],
      ['SELECT DISTINCT ctm_session_id AS sid FROM program_lanes WHERE ctm_session_id IN', OWNER_CLAIM_REASONS[2]],
    ];
    for (const [sql, reason] of queries) {
      for (const row of allOrMissing(db, `${sql} (${holes})`, chunk)) {
        const sid = textOf(row.sid).trim();
        if (sid && !claims.has(sid)) claims.set(sid, reason);
      }
    }
    // The group fact is read LAST (its reason is the least specific) and through its own reader, because
    // its SQL carries machine predicate and its own SAFETY fallback (`groupClaimRows`).
    for (const row of groupClaimRows(db, holes, chunk)) {
      const sid = textOf(row.sid).trim();
      if (sid && !claims.has(sid)) claims.set(sid, OWNER_CLAIM_REASONS[3]);
    }
  }
  return claims;
}

/**
 * one exception, and it is an answer rather than a guess. `programs`/`program_members`/
 * `program_lanes` are ENSURE-ONLY tables (`lib/migrations/v64-program-store.js`: "nothing calls this
 * module at boot; a database that never runs a program never grows a program table"), so on a box that
 * has never run one the statement fails with `no such table` while the FACT it would have answered is
 * certain — no session is a program member there. `lib/program/watchdog-wiring.js#activePrograms` and
 * `lib/remote-submission-read-query.js` read their own ensure-only tables exactly this way.
 *
 * Anything ELSE — no handle, no such column, a corrupt file — is a genuine unknown and is RETHROWN, so
 * rule above holds: the caller then adopts nothing / defers the attempt rather than acting.
 */
function allOrMissing(db, sql, params) {
  try {
    return db.prepare(sql).all(...params);
  } catch (error) {
    if (/no such table/i.test(String((error && error.message) || error))) return [];
    throw error;
  }
}

/**
 * The `group_member` rows for one chunk. The member table is ENSURE-ONLY (like the program tables), so
 * a box that never made a group has no table at all — that is `allOrMissing`'s certain-empty answer, and
 * it is returned without a second statement so the fact still costs ONE `prepare` per chunk.
 * With the table present, the machine predicate's subquery needs `instance_identity`; a store that lacks
 * THAT one (a bare fixture) cannot resolve the local id, and the SAFETY rule is absolute — an
 * unresolvable id keeps the pre-change, machine-less answer rather than DROPPING the claim, so this
 * falls back to the plain read. Any other failure is genuine unknown and propagates: the caller
 * then treats the session as claimed.
 */
function groupClaimRows(db, holes, chunk) {
  try {
    return db.prepare(`${OWNER_CLAIM_GROUP_SQL} (${holes})`).all(...chunk);
  } catch (error) {
    const message = String((error && error.message) || error);
    if (!/no such table/i.test(message)) throw error;
    // The MEMBER table is absent: no group fact exists at all — the certain-empty answer, no second read.
    if (/no such table:\s*session_group_members/i.test(message)) return [];
    /* expected: the member table exists but `instance_identity` does not (a bare fixture) — the local
       machine id cannot be resolved, so the SAFETY rule keeps the pre-change, machine-less read. */
    return db.prepare(`${OWNER_CLAIM_GROUP_SQL_FALLBACK} (${holes})`).all(...chunk);
  }
}

/**
 * the reaper's act-time claim reader — the ONE effect `createOneOffReaper`'s release path
 * asks immediately before it closes a session or removes a worktree.
 *
 * `''` means UNCLAIMED (the attempt is the queue's, as adoption decided). Anything else is the reason
 * it is claimed: the three durable facts above, or `live_renamed` for the in-process flag
 * (`ownerRenamedOf`) that the database read cannot see. A store that cannot be read THROWS, so the
 * reaper defers the attempt (`deferred:owner_claim_unreadable`) instead of acting on an unknown.
 *
 * @returns {(sessionId: string) => Promise<string>}
 */
function buildOneOffOwnerClaim() {
  return async function ownerClaim(sessionId) {
    const id = textOf(sessionId).trim();
    if (!id) return '';
    const claimed = readOwnerClaims([id]).get(id);
    if (claimed) return claimed;
    for (const entry of liveSessionEntries()) {
      if (entry.ctmSessionId === id && entry.userRenamed) return 'live_renamed';
    }
    return '';
  };
}

/**
 * Every LIVE session this box can PROVE was spawned by its landing machinery — either a
 * `session_queue_origin` row with `source_kind='automatic'` that is its own ROOT, or a session the
 * spawner's OWN durable record names (SPAWNER-RECORDS: `<common>/landing/resolver.json` for fleet sync,
 * `<common>/landing/fix-requests/*.json` for the merge queue). A session named by neither (a human, a
 * delegated worker) is never in this list, so it is never adopted.
 *
 * WHY THE RECORDS ARE READ TOO. A resolver born before the origin row / ledger existed is no less
 * queue-spawned for it, and its CTM record may since have been re-pointed at the main checkout with
 * branch `main` — so `lib/oneoff/families.js#workItemFor` finds no family in its name and the origin
 * row it never had cannot vouch for it. The spawner's own record is the durable evidence, and it is
 * read through the SAME readers the spawners write with (`lib/fleet-resolver.js#readState`,
 * `lib/landing/fix-request.js#readFixRequests`) over the SAME common dir / landing root the door
 * (`lib/oneoff/spawn.js`) and `buildOneOffWorkItems` above already use — no second path rule.
 *
 * A session found by BOTH readers is returned ONCE, with the spawner-record fields merged in. An
 * unreadable source contributes nothing and is REPORTed (never thrown): adoption is one step of a
 * tick, and the release work below it must always run.
 *
 * THE OWNER'S CLAIM WINS, AND IT IS READ FROM DURABLE STATE. A live
 * session the owner named by hand — or one that is a member of a program — is NEVER returned, whatever
 * names it: an origin row or a spawner record. The evidence must be durable: a fleet-sync resolver whose
 * record says `done` was later REUSED for unrelated owner work (new prompts, a `/compact`, a UI rename),
 * and the live-object flag (`ownerRenamedOf`) is unset for every session renamed before this process
 * started (`52-restart-guard.js:429` restores Recent rows, not the live map — see `ownerRenamedOf`).
 * Filing such a session as an adopted attempt would end the owner's session and remove its worktree.
 *
 * So the live flag is checked where a source first names a session (`entryFor`, reported as
 * `live_renamed`), and then ONE `readClaims` read over every root id is applied to the MERGED result —
 * after both sources — so a source added later cannot bypass it. Each claimed id is dropped and the
 * skip REPORTed once per process per id. A `readClaims` that THROWS adopts NOTHING this tick.
 *
 * Async (both records are read with the async readers) — the reaper awaits this reader. No sync fs.
 *
 * @param {{repoRoot?: string, liveSessions?: Function|null, readClaims?: Function}} deps
 */
function buildOneOffAutomaticRoots({ repoRoot = DEFAULT_REPO_ROOT, liveSessions = null, readClaims = readOwnerClaims } = {}) {
  // `liveSessions` is the reader seam (a test hands over its own list, in `liveSessionEntries()`'s own
  // shape); production reads the same session registry every other server-side reader uses.
  const readLive = typeof liveSessions === 'function' ? liveSessions : liveSessionEntries;

  return async function automaticRoots() {
    const roots = new Map();
    const live = new Map();
    for (const entry of readLive()) {
      if (entry && entry.ctmSessionId) live.set(entry.ctmSessionId, entry);
    }

    /**
     * The ONE root entry for a session — from the live map, which is all the session itself knows.
     * `null` when the OWNER owns the session: nothing is filed for it, and the skip is REPORTed once
     * per process per id (only reached when a source actually names it, so a box full of human sessions
     * does not fill the log).
     * @returns {object|null}
     */
    const entryFor = (sessionId) => {
      const existing = roots.get(sessionId);
      if (existing) return existing;
      const session = live.get(sessionId) || {};
      // `ownerRenamedOf` as well as the normalised flag, so a caller that hands over RAW session rows
      // (the snake_case column, a `meta` copy) is guarded exactly the same way.
      if (session.userRenamed || ownerRenamedOf(session)) {
        reportOwnerClaimed(sessionId, 'live_renamed');
        return null;
      }
      const entry = {
        ctmSessionId: sessionId,
        cwd: textOf(session.cwd),
        branch: textOf(session.branch),
        workKeys: [],
      };
      roots.set(sessionId, entry);
      return entry;
    };

    /**
     * Merge ONE spawner record's own fields onto its session's entry. The record is the STRONGER
     * evidence, so it names the branch/worktree/work item even when the session map disagrees (the
     * re-pointed checkout this reader exists for). The service (`spawner`/`workKind`) is written once:
     * two records naming one session is contradictory data, and the first is as good as the second.
     */
    const mergeRecord = (sessionId, record) => {
      const entry = entryFor(sessionId);
      if (!entry) return;
      if (!entry.spawner) {
        entry.spawner = record.spawner;
        entry.workKind = record.workKind;
      }
      if (record.branch) entry.branch = record.branch;
      if (record.recordWorktree && !entry.recordWorktree) entry.recordWorktree = record.recordWorktree;
      for (const key of record.workKeys || []) {
        if (key && !entry.workKeys.includes(key)) entry.workKeys.push(key);
      }
    };

    // (a) the origin rows — exactly the predicate this reader has always had.
    let wanted = new Set();
    try {
      const rows = _coreHandle().prepare(`SELECT ctm_session_id FROM session_queue_origin
        WHERE source_kind = 'automatic' AND root_ctm_session_id = ctm_session_id`).all();
      wanted = new Set(rows.map((row) => textOf(row.ctm_session_id)).filter(Boolean));
    } catch (error) {
      // REPORT: an unreadable origin store loses that SOURCE, not the tick — the spawner records below
      // are still read, and a session neither source names is (correctly) not adopted.
      console.warn(`[fleet] queue origins not read: ${(error && error.message) || error}`);
    }
    for (const sessionId of live.keys()) {
      if (wanted.has(sessionId)) entryFor(sessionId);
    }

    // (b) the spawners' own durable records of THIS box's repository.
    let commonDir = '';
    try {
      commonDir = await resolveCommonDir(repoRoot, runGitAsync);
    } catch (error) {
      // REPORT: an unreadable checkout has no records to read; the origin rows above still answer.
      console.warn(`[fleet] spawner records not read: ${(error && error.message) || error}`);
      commonDir = '';
    }
    if (commonDir) {
      const landingRoot = path.join(commonDir, 'landing');
      try {
        const state = await require('../fleet-resolver').readState(commonDir);
        const records = [state && state.current, ...((state && Array.isArray(state.history)) ? state.history : [])];
        for (const record of records) {
          if (!record || typeof record !== 'object') continue;
          const sessionId = textOf(record.sessionId).trim();
          if (!sessionId || !live.has(sessionId)) continue;
          const workKey = syncWorkKeyOf(record);
          mergeRecord(sessionId, {
            spawner: 'fleet_sync',
            branch: textOf(record.branch),
            recordWorktree: textOf(record.worktree),
            workKind: 'sync_job',
            workKeys: workKey ? [workKey] : [],
          });
        }
      } catch (error) {
        // REPORT: an unreadable resolver state loses the fleet-sync source only.
        console.warn(`[fleet] resolver records not read: ${(error && error.message) || error}`);
      }
      try {
        const requests = await require('../landing/fix-request').readFixRequests(landingRoot);
        for (const request of requests) {
          if (!request || typeof request !== 'object') continue;
          const requestId = textOf(request.id).trim();
          if (!requestId) continue;
          for (const sessionId of fixRequestSessionIds(request)) {
            if (!live.has(sessionId)) continue;
            mergeRecord(sessionId, {
              spawner: 'merge_queue',
              workKind: 'fix_request',
              workKeys: [requestId],
            });
          }
        }
      } catch (error) {
        // REPORT: an unreadable fix-request directory loses the merge-queue source only.
        console.warn(`[fleet] fix-request records not read: ${(error && error.message) || error}`);
      }
    }

    // ONE durable claim read over EVERY id both sources produced, after the merge — so a
    // source added later cannot bypass it.: a claim read that throws adopts NOTHING this tick
    // (adoption is cleanup; a missed tick costs nothing, a wrong close costs an owner session).
    let claims;
    try {
      const read = typeof readClaims === 'function' ? readClaims : null;
      if (!read) throw new TypeError('readClaims is not a function');
      claims = claimEntries(await read([...roots.keys()]));
    } catch (error) {
      console.warn(`[fleet] owner claims not read: ${(error && error.message) || error}; adopting nothing this tick`);
      return [];
    }
    for (const [sessionId, reason] of claims) {
      if (!roots.has(sessionId)) continue;
      roots.delete(sessionId);
      reportOwnerClaimed(sessionId, reason);
    }
    return [...roots.values()];
  };
}

/**
 * The `[id, reason]` pairs of a claim read: the `Map` `readOwnerClaims` returns, or a plain object.
 * Anything else throws, so the caller's handling turns it into "adopt nothing this tick" rather
 * than into "nothing is claimed".
 */
function claimEntries(claims) {
  if (claims instanceof Map) return [...claims.entries()].map(([id, reason]) => [textOf(id), textOf(reason)]);
  if (claims && typeof claims === 'object') return Object.entries(claims).map(([id, reason]) => [id, textOf(reason)]);
  throw new TypeError('owner claims read answered neither a Map nor an object');
}

/** The live sessions, for the orphan pass's "somebody is working in there" test. */
function buildOneOffLiveSessions() {
  return function liveSessions() {
    return liveSessionEntries();
  };
}

/** The repositories the orphan pass sweeps — this box's own checkout, and no other. */
function buildOneOffOrphanRepos(repoRoot) {
  return function orphanRepos() {
    return [repoRoot].filter(Boolean);
  };
}

// ── The unblock ladder's production deps ─────────────────────────────────────
//
// The progress clock and the ladder are built HERE, beside the reaper, from readers this file can
// reach without a second server wiring:
//
//   readVerdict      `S._statusLedgerVerdict(session, now)` — the status ledger's OWN verdict object,
//                    read off the session the server holds (lib/api/session-asks.js#getSession is the
//                    same accessor; lib/background-stop.js and lib/telemetry-receiver.js read the same
//                    ledger field). A caller that can pass the canonical function (a `server/init/*`
//                    wiring) may inject it as `configure({ oneOffLadder: { readVerdict } })` and this
//                    reader defers to it.
//   readHookFacts    lib/oneoff/hook-facts.js#facts().read, fed by lib/api/ingress.js's Claude hook.
//   readFacts        lib/oneoff/progress.js#createFactsReader over the registered git runner, the
//                    session-edit store, the landing queue's job files and its runner lease.
//   gates            the idle / owner-hold / draft readers and the submit path the program park point
//                    already holds (lib/api/ingress.js#programParkDeps). The nudge is an automated
//                    prompt: it passes the SAME gates in the same order (lib/program/park.js#isIdleFor,
//                    lib/program/events.js#ownerDeliveryGate) and goes out through the same submit path.
//                    An injected `oneOffLadder` bundle wins, so a wiring that can carry the ladder's own
//                    `source` label ('oneoff-ladder') needs no change here.

function textOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** The gate readers (idle / owner hold / draft / submit). `null` for a piece this process cannot read. */
function buildOneOffGates(bundle = null) {
  const inject = (name) => (bundle && typeof bundle[name] === 'function' ? bundle[name] : null);
  const park = (() => {
    try {
      return require('./ingress').programParkDeps();
    } catch {
      // expected: a process whose ingest cluster is not loaded has no park deps — the ladder then
      // refuses to nudge rather than typing into a session unguarded
      return null;
    }
  })();
  const stopCompact = park && park.stopCompact && typeof park.stopCompact === 'object' ? park.stopCompact : null;
  return {
    isIdle: inject('isIdle') || (park && typeof park.isIdle === 'function' ? park.isIdle : null),
    ownerHoldOf: inject('ownerHoldOf') || (park && typeof park.ownerHoldOf === 'function' ? park.ownerHoldOf : null),
    draftOpen: inject('draftOpen')
      || (stopCompact && typeof stopCompact.draftOpen === 'function' ? stopCompact.draftOpen : null),
    submitPrompt: inject('submitPrompt') || (park && typeof park.submitPrompt === 'function' ? park.submitPrompt : null),
  };
}

/**
 * The ladder's TWO outward effects. Both answer `{sent:boolean, why}` so the
 * ladder can record `skipped:<why>` and RETRY the rung next tick instead of counting it as done.
 *
 *   nudge(sessionId, text, {rung, row})       a guarded submit to the attempt's OWN session
 *   ownerCard(row, kind, text)                the existing owner notifier, once per kind per episode
 *
 * A refusal is the point of the guard, not an error: a session the owner stopped, one with an UNSENT
 * draft, and one that is not idle are all left strictly alone. Exported for its own test.
 */
function buildOneOffLadderEffects({ gates = null, notifier = null, logger = console } = {}) {
  const gate = gates && typeof gates === 'object' ? gates : {};

  function warn(line) {
    if (logger && typeof logger.warn === 'function') logger.warn(line);
  }

  async function nudge(sessionId, text, { rung = '', row = null } = {}) {
    try {
      if (typeof gate.ownerHoldOf === 'function' && gate.ownerHoldOf(sessionId)) return { sent: false, why: 'owner_hold' };
      if (typeof gate.draftOpen === 'function' && gate.draftOpen(sessionId)) return { sent: false, why: 'user_driving' };
      if (typeof gate.isIdle !== 'function') return { sent: false, why: 'idle_gate_unwired' };
      // lib/program/park.js#isIdleFor's rule: only an explicit `false` is "busy"; an unreadable verdict
      // must never be read as idle.
      if ((await gate.isIdle(sessionId)) === false) return { sent: false, why: 'not_idle' };
      if (typeof gate.submitPrompt !== 'function') return { sent: false, why: 'submit_unwired' };
      await gate.submitPrompt({
        sessionId,
        text,
        clientMessageId: `oneoff-${textOf(row && row.id)}-${textOf(rung)}-${Date.now()}`,
      });
      return { sent: true };
    } catch (error) {
      // REPORT: a refused/failed delivery is not a rung — it stays unconsumed and is retried next tick.
      warn(`[oneoff] ladder nudge to ${sessionId} failed: ${(error && error.message) || error}`);
      return { sent: false, why: 'submit_failed' };
    }
  }

  async function ownerCard(row, kind, text) {
    if (!notifier || typeof notifier.escalated !== 'function') {
      warn(`[oneoff] attempt ${textOf(row && row.id)} needs the owner (${textOf(kind)}) and no notifier is wired`);
      return { sent: false, why: 'card_unwired' };
    }
    try {
      // The fixer's OWN notifier — one push and one desktop notice, no program event, no EM wake.
      await notifier.escalated([{
        id: textOf(row && row.id),
        label: textOf(row && row.work_label) || textOf(row && row.work_kind) || textOf(row && row.family),
      }], textOf(text));
      return { sent: true };
    } catch (error) {
      // REPORT: the card is the once-per-kind signal; a failed push is retried on the next tick, and
      // the ledger row already says what the attempt is waiting for.
      warn(`[oneoff] owner card for ${textOf(row && row.id)} failed: ${(error && error.message) || error}`);
      return { sent: false, why: 'card_failed' };
    }
  }

  return { nudge, ownerCard };
}

/** The status-ledger verdict for a session id, or null. */
function buildOneOffVerdictReader(bundle = null) {
  if (bundle && typeof bundle.readVerdict === 'function') return bundle.readVerdict;
  return function readVerdict(sessionId) {
    try {
      const session = require('../../server-state').getSession(textOf(sessionId));
      if (!session) return null;
      const ledger = session._statusLedger;
      return ledger && typeof ledger.verdict === 'function' ? ledger.verdict(Date.now()) : null;
    } catch {
      // expected: a session map that is not readable here is "no observed state" — the ladder then
      // treats the attempt as idle and nudges (never ends) on the first rung
      return null;
    }
  };
}

/** The progress facts for one running attempt (one `git rev-parse` per attempt per tick). */
function buildOneOffFactsReader() {
  const landingQueue = require('../landing/queue');
  return createFactsReader({
    git: runGitAsync,
    db: () => _coreHandle(),
    // This reader only READS job records, so it uses the per-file cached
    // deep-frozen snapshot instead of re-parsing every job file on each watchdog tick.
    listJobs: (root) => require('../landing/job-snapshot').listJobsSnapshot(root),
    runnerSummary: (root) => landingQueue.runnerSummary(root),
    readHookFacts: (sessionId) => oneOffHookFacts.facts().read(sessionId),
  });
}

/**
 * (the stale-worktree re-mint): this process's INSTANCE role, resolved ONCE per `configure`
 * and handed to every landing-writer gate. A test-booted server has a mkdtemp data dir and inherits
 * NODE_TEST_CONTEXT, so it resolves `test`; a /ctm-dev instance resolves `dev`; the live primaries
 * resolve `primary` from the canonical data dir. Only `primary`/`installed` (or `unknown` with
 * `CTM_LANDING_WRITER=1`) may write the REAL `<git common dir>/landing/` — a test/dev CTM server's
 * repoRoot is this checkout, so its landing root IS the shared store. `instanceRole` is injectable so a
 * test can name the role without depending on the process env. Fail closed: an unreadable role is
 * `unknown`, never `primary`. Kept out of `configure` for that function's own-line budget.
 * @param {string|undefined} instanceRole the role a caller named, or `undefined` to resolve it here
 * @param {string} dataDir this process's data dir (the installer marker the role resolver reads)
 * @returns {string} `test` | `dev` | `primary` | `installed` | `unknown`
 */
function resolveWriterInstanceRole(instanceRole, dataDir) {
  if (typeof instanceRole === 'string' && instanceRole) return instanceRole;
  try {
    return resolveInstanceRole({ configDir: dataDir || null }).role;
  } catch (error) {
    /* REPORT: an unreadable role is `unknown` (fail closed) — the writers stay off rather than guess a
       primary */
    console.warn(`[fleet] instance role unresolved: ${(error && error.message) || error}`);
    return 'unknown';
  }
}

/**
 * The ONE refusal line every landing-writer gate shares: the gate failed, so say WHICH
 * reason — the INSTANCE role is not a writer, or this process is a `dev-` instance sharing the
 * primary's landing root. Role + reason only, never a path.
 * @param {string} gate the writer's own name in the log line (e.g. `red fixer tick`)
 * @param {string} instanceRole the role this process resolved
 * @returns {void}
 */
function logWriterNotArmed(gate, instanceRole) {
  if (!isLandingWriterRole(instanceRole)) {
    console.log(`[fleet] ${gate} not armed: instance role ${instanceRole} is not a landing writer`);
    return;
  }
  console.log(`[fleet] ${gate} not armed: a dev instance shares the primary's landing root`);
}

/**
 * The red fixer tick's refusal path: a MIRROR consumes no landing work
 * and closes its own open requests `not_integrator:<id>` once, at arm time; any other refusal is the
 * instance-role line. The INSTANCE role is checked FIRST — a test or dev instance shares the primary's landing
 * root, so it must never even reach the mirror sweep (a fixture-booted server re-minted real fix
 * requests that way). Kept out of `configure` for that function's own-line budget.
 * @param {string} repoRoot the root whose own landing store the sweep reads
 * @param {string} instanceRole the role this process resolved
 * @param {{role?: string, integrator?: string|null}} boxRole this checkout's integrator role
 * @returns {void}
 */
function refuseFixerArm(repoRoot, instanceRole, boxRole) {
  if (isLandingWriterRole(instanceRole) && boxRole.role === 'mirror') {
    console.log(`[fleet] red fixer tick not armed: this box is a mirror (landing.integrator ${boxRole.integrator})`);
    closeMirrorRequests({ repoRoot, integrator: boxRole.integrator }).catch((error) => {
      // REPORT: the requests stay for the next boot; the sweep is not worth a failed configure.
      console.warn(`[fleet] mirror fix requests not closed: ${(error && error.message) || error}`);
    });
    return;
  }
  logWriterNotArmed('red fixer tick', instanceRole);
}

function configure({ repoRoot = DEFAULT_REPO_ROOT, dataDir = '', port = null, runningSha = '', sessions = () => [], guardSnapshot = null, sendJsonResponse, resolverEffects = null, responsibilities, getMemdaStatus = null, closeBlockers = null, oneOffLadder = null, instanceRole = undefined } = {}) {
  // `responsibilities` is the box's own assignment cache (or a getter); `undefined` means the
  // production default — the hub-role facade's in-memory cache, resolved per read and never SQL.
  // `getMemdaStatus` is the supervisor's status accessor, AWAITED per read by handleFleetStatus
  // (its own cache/single-flight), so a re-configure keeps both halves of this box's answer.
  _deps = { repoRoot, dataDir, port, runningSha, sessions, guardSnapshot, sendJsonResponse, responsibilities, getMemdaStatus, oneOffLadder };
  // (the stale-worktree re-mint): this process's INSTANCE role, resolved ONCE and handed to
  // EVERY landing-writer gate below (see `resolveWriterInstanceRole`).
  const resolvedInstanceRole = resolveWriterInstanceRole(instanceRole, dataDir);
  // This box pulls origin itself. The follower no-ops on a dev instance, on a repository with no
  // `landing.publish`, and on a checkout that is not on `main` (see lib/fleet-origin-follower.js), so
  // arming it here is safe for every boot. A throw here would take the whole server down over an
  // optional background timer, so it is reported and dropped. Every tick this module arms is stopped
  // here first, through ONE list (`stopArmableTicks`), so a re-configure never stacks a timer.
  stopArmableTicks();
  // When server.js hands over the resolver effects, arm the follower's
  // per-tick resolver hooks from the TARGET tree's normalized `landing.publish`. The config is read
  // exactly the way the follower reads it; a repository that cannot be read (or has no publish block)
  // simply gets a follower with no resolver — never a boot failure.
  let resolverTick = null;
  // The one ledger both spawners write through. Built lazily (no db is touched here), and only
  // when this box actually arms one of the two ticks.
  const oneOffLedger = resolverEffects ? _oneOffLedgerFor() : null;
  // The landing policy is read ONCE per configure — the resolver needs its `publish`
  // block and the fixer/reaper gate below needs `landing.integrator`. A throw (no target branch, an
  // untrusted config directory, a bad shape) is REPORTed and leaves it `null`: no resolver, and every
  // box integrates — exactly how the config reader's other callers treat an unreadable policy.
  let landingConfig = null;
  if (resolverEffects) {
    try {
      landingConfig = loadTargetLandingConfig(repoRoot);
      if (landingConfig && landingConfig.publish) {
        // The resolver's `start` reads the ledger off its own deps object (lib/fleet-resolver.js).
        resolverTick = createResolverTick({
          repoRoot, publish: landingConfig.publish, deps: { ...resolverEffects, ledger: oneOffLedger },
        });
      }
    } catch (error) {
      // REPORT: the resolver half is optional; the follower and the routes below are not.
      console.warn(`[fleet] resolver tick not wired: ${(error && error.message) || error}`);
    }
    // This box's landing role, read ONCE at arm time — one `git config`, never a
    // per-tick probe. A throw (no git on PATH, a root that cannot be spawned in) is "not a mirror",
    // which is the pre-Track-B behaviour and never a boot failure; the origin follower reads the same
    // role the same way (lib/fleet-origin-follower.js).
    let boxRole = ROLE_UNCONFIGURED;
    try {
      boxRole = integrator.role(landingConfig, repoRoot);
    } catch (error) {
      /* expected: no git on PATH, or a repoRoot that cannot be spawned in — every box integrates */
      void error;
    }
    // The stranded-work alarm tick — OUTSIDE the integrator gate below, because
    // arms it on EVERY box (see `armUnaccountedAlarm`). Its own try/catch is inside the helper, so
    // this function stays inside its own-line budget (the export's function-size view).
    armUnaccountedAlarm({ repoRoot, boxRole, effects: resolverEffects, instanceRole: resolvedInstanceRole });
    // The RED FIXER tick — the landing queue's OWN fixer, and the ONE consumer of
    // `<common>/landing/fix-requests/` (one live fixer per repository, one cluster per
    // attempt, no member/submitter session ever told). It runs off the SAME effects object the
    // resolver tick uses (`prepareWorkspace`/`resolvePick`/`createSession` and the four liveness facts
    // `sessionAlive`/`sessionIdle`/`sessionSpend`/`closeSession` — the queue-policy model and the
    // prepared-create path), plus the owner notifier (code red + escalation). The request directory
    // exists whether or not this repo has a `landing.publish` block, so it is armed here rather than
    // inside the publish branch above. A throw is reported and dropped: an optional background timer
    // must never take the server down.
    //
    // It is armed only on a landing WRITER (`resolvedInstanceRole`) AND
    // only on the INTEGRATOR (`boxRole`, read above) — the refusal path is `refuseFixerArm`.
    try {
      if (!fixTickArmable(undefined, { role: boxRole, instanceRole: resolvedInstanceRole })) {
        refuseFixerArm(repoRoot, resolvedInstanceRole, boxRole);
      } else {
        _fixTick = createFixSessionTick({
          repoRoot,
          effects: resolverEffects,
          notifier: buildCodeRedNotifier(resolverEffects),
          ledger: oneOffLedger,
          // The tick carries the role too, so a wiring that ever arms it on a mirror still
          // plans, spawns and ends nothing (the defence in depth behind the gate above).
          role: boxRole,
        });
        _fixTick.start();
        // The STALE-FENCE alarm tick rides the SAME integrator gate as the fixer
        // above (a mirror, or a dev instance sharing the primary's landing root, must not push). It
        // decides nothing — the predicate and its thresholds are `lib/landing/fence.js` — it only asks,
        // every `LAND_FENCE_TICK_MS`, whether V has gone stale, and delivers the alarm through the same
        // phone/desktop seam. Restart-gated: it takes effect at the next CTM restart.
        try {
          const fenceTarget = landingConfig && landingConfig.target;
          if (!fenceTarget) {
            console.log('[fleet] fence alarm tick not armed: no landing target was read for this checkout');
          } else {
            _fenceAlarmTick = createFenceAlarmTick({
              root: landingState.landingDir(repoRoot),
              workdir: repoRoot,
              target: fenceTarget,
              notify: buildFenceAlarmNotifier(resolverEffects),
              ...fenceRecoveryLaunch(repoRoot), // The recovery half's launcher + args — WITHOUT it every tick takes the tick's own `no_launcher` branch and the recovery never starts anything
            });
            _fenceAlarmTick.start();
            require('../landing/queue-self-check-tick').armQueueSelfCheck({ root: landingState.landingDir(repoRoot), workdir: repoRoot, target: fenceTarget, effects: resolverEffects, ...fenceRecoveryLaunch(repoRoot) }); // The QUEUE self-check, right after the fence alarm on the SAME integrator gate — detects, then acts safely with a receipt and one notice; the helper owns build/start/stop and its own REPORT
          }
        } catch (error) {
          // REPORT: the alarm half is optional; the follower and the routes below are not.
          console.warn(`[fleet] fence alarm tick not started: ${(error && error.message) || error}`);
        }
      }
    } catch (error) {
      // REPORT: the fix-session half is optional; the follower and the routes below are not.
      console.warn(`[fleet] fix-session tick not started: ${(error && error.message) || error}`);
    }
    // The ONE reaper, armed beside the fixer tick on the SAME rule — flag
    // `CTM_ONEOFF_REAPER` (default ON in source), and never on a dev instance (which shares the
    // primary's landing root and whose session map does not hold the primary's one-offs — it would read
    // every live attempt as `gone`) nor on a MIRROR (it holds no one-off of its own).
    // A throw is reported and dropped: an optional background timer must never take the server down.
    try {
      if (!boolFlag('CTM_ONEOFF_REAPER', true)) {
        console.log('[fleet] one-off reaper not armed: CTM_ONEOFF_REAPER=0');
      } else if (!fixTickArmable(undefined, { instanceRole: resolvedInstanceRole })) {
        // NOT the integrator gate: the reaper reads only THIS box's own ledger, and a mirror still
        // spawns fleet-sync resolvers and still holds pre- fixer attempts that must be released. It
        // IS the landing-writer INSTANCE gate: a test or dev instance shares the primary's landing
        // root, so its session map does not hold that box's one-offs.
        logWriterNotArmed('one-off reaper', resolvedInstanceRole);
      } else if (!oneOffLedger) {
        console.log('[fleet] one-off reaper not armed: this process has no one-off ledger');
      } else {
        // ONE notifier for both owner-facing signals of this tick — the dirty-tree escalation and
        // the ladder's approval/question card.
        const notifier = buildCodeRedNotifier(resolverEffects);
        // The unblock ladder. Flag `CTM_ONEOFF_LADDER` (default ON in
        // source) gates the LADDER only — the progress clock below always runs, so `progress_at` and
        // `branch_tip` stay real for the tree and `land status`.
        const ladder = boolFlag('CTM_ONEOFF_LADDER', true)
          ? createLadder({
            ledger: oneOffLedger,
            effects: buildOneOffLadderEffects({
              gates: buildOneOffGates(_deps && _deps.oneOffLadder),
              notifier,
            }),
            readVerdict: buildOneOffVerdictReader(_deps && _deps.oneOffLadder),
            readHookFacts: (sessionId) => oneOffHookFacts.facts().read(sessionId),
          })
          : null;
        if (!ladder) console.log('[fleet] one-off unblock ladder off: CTM_ONEOFF_LADDER=0 (the progress clock still runs)');
        // The orphan pass flag. Default ON in source (`!== '0'`), read where the pass
        // is armed — a box that sets it to 0 still ADOPTS.
        const orphanSweep = boolFlag('CTM_ONEOFF_ORPHAN_SWEEP', true);
        if (!orphanSweep) console.log('[fleet] one-off orphan pass off: CTM_ONEOFF_ORPHAN_SWEEP=0 (adoption still runs)');
        _oneOffReaper = createOneOffReaper({
          ledger: oneOffLedger,
          // The SAME effects object both ticks use, plus the close gate the caller hands in (the
          // program lane close's own blockers). An unwired gate blocks nothing — the close is still
          // the server's one owner close, `closeSessionByOwner`.
          effects: {
            ...resolverEffects,
            closeBlockers: typeof closeBlockers === 'function' ? closeBlockers : undefined,
            // The act-time ownership re-check. Adoption already filtered the roots
            // but an attempt can be ADOPTED before the owner renames its session or a program takes it
            // (the release runs ticks later), so the destructive step asks again, durably, right before
            // it acts. A store it cannot read defers the attempt rather than closing anything.
            ownerClaim: buildOneOffOwnerClaim(),
          },
          git: runGitAsync,
          // `escalated([entry], reason)`: the same code-red notifier the fixer's escalations go
          // through, so one dirty one-off reaches the owner exactly once.
          notifier,
          workItems: buildOneOffWorkItems(),
          // Progress + ladder, before the work-item/hard-cap/terminal steps of
          // the same tick — so an attempt the ladder ends is dispositioned and released in this tick.
          progressStep: createProgressStep({ readFacts: buildOneOffFactsReader(), ladder }),
          // Adoption and the orphan pass. The readers are built here
          // the session map and the origin rows are this file's to read — and both steps are skipped
          // entirely when their reader is unwired, so a harness never adopts or sweeps by accident.
          // `CTM_ONEOFF_ORPHAN_SWEEP` (default ON in source) gates the ORPHAN pass only; adoption is
          // the invariant (a session the queue spawned must not stay unowned) and always runs.
          automaticRoots: buildOneOffAutomaticRoots({ repoRoot }),
          liveSessions: buildOneOffLiveSessions(),
          orphanRepos: orphanSweep ? buildOneOffOrphanRepos(repoRoot) : null,
        });
        _oneOffReaper.start();
      }
    } catch (error) {
      // REPORT: the reaper half is optional; the follower and the routes below are not.
      console.warn(`[fleet] one-off reaper not started: ${(error && error.message) || error}`);
    }
  }
  try {
    // The follower is a landing writer too — it takes the same INSTANCE role (test/dev no-op).
    _follower = originFollower.start({ repoRoot, dataDir, port, resolverTick, instanceRole: resolvedInstanceRole });
  } catch (error) {
    // REPORT: the follower is optional; the fleet routes below are not. Never fail boot for it.
    console.warn(`[fleet] origin follower not started: ${(error && error.message) || error}`);
  }
}

/**
 * This box's responsibilities — an injected getter/object, else this module's OWN lazy, cached
 * handle on the hub-role facade's in-memory cache (never SQL on this thread; lib/replica-authority.js
 * stays a pure, dependency-free checker). A missing/throwing facade reads as NO authority.
 */
let _hubRoleModule = null;
function _responsibilities() {
  const injected = _deps ? _deps.responsibilities : undefined;
  if (injected !== undefined) return injected;
  try {
    if (!_hubRoleModule) _hubRoleModule = require('../hub-role');
    return _hubRoleModule.currentMachineResponsibilities();
  } catch {
    return null; // expected: an unreadable facade is UNAVAILABLE authority, never a guessed assignee
  }
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** The current session list, from the SAME source /api/instance/update-gate feeds the guard. */
function _sessions() {
  const source = _deps && _deps.sessions;
  if (typeof source !== 'function') return [];
  const value = source();
  return value ? Array.from(value) : [];
}

async function handleFleetStatus(req, res) {
  // The running Memda child's own capability report, read through the supervisor's EXISTING
  // shared snapshot accessor — its own cache and single-flight, so this route adds no timer, no new
  // poll and no extra /healthz request of its own (the accessor MAY refresh its own process cache).
  // A missing callback (an unconfigured/dev instance) reports no backend, and the callback is
  // AWAITED: `getStatusSnapshot()` is async, so a synchronous read would hand fleetSnapshot() a
  // pending Promise and the route would report no backend at all.
  // A THROWING/rejecting callback is not a fleet-status failure: the optional memory evidence
  // degrades to `memda: null` and the rest of this box's own status still answers 200. Report the
  // fact, never the raw error text (it could carry a path or a token).
  let memdaStatus = null;
  try {
    if (_deps && typeof _deps.getMemdaStatus === 'function') memdaStatus = await _deps.getMemdaStatus();
  } catch {
    console.warn('[fleet] memda status unavailable for memory_runtime.memda; reporting the box\'s own status only');
  }
  const status = await fleetUpdate.readFleetStatus({
    repoRoot: (_deps && _deps.repoRoot) || DEFAULT_REPO_ROOT,
    dataDir: (_deps && _deps.dataDir) || '',
    runningSha: (_deps && _deps.runningSha) || '',
    sessions: _sessions(),
    guardSnapshot: (_deps && _deps.guardSnapshot) || null,
    memoryRuntime: agentMemoryRuntime.fleetSnapshot(memdaStatus),
  });
  // This box's OWN update coordinator — the row (safe fields only) or null when unassigned, so a
  // hub can tell whether it is the one authorized to send here. It is the cached read, never SQL.
  const coordinator = replicaAuthority.responsibilityRow('fleet-updates', _responsibilities());
  return _send(res, 200, { ok: true, ...status, coordinator });
}

/** POST /api/fleet/bundle?to=<40-hex sha> — the hub's push leg; the body IS the git bundle. */
async function handleFleetBundle(req, res) {
  // The receiver fence. The authenticated SOURCE must be the coordinator this
  // box has explicitly assigned, at the EXACT revision it reported — checked BEFORE acceptFleetBundle,
  // so no bundle body is read and no helper is spawned for a caller that is not authorized. There is no
  // header fallback and no owner-loopback bypass: a local owner is not a coordinator unless assigned.
  const check = replicaAuthority.checkFleetCoordinator({
    responsibilities: _responsibilities(),
    ctmAuth: req && req.ctmAuth,
    requiredRevision: req && req.headers ? req.headers['x-ctm-fleet-coordinator-revision'] : undefined,
  });
  if (!check.ok) return _send(res, check.status, { ok: false, error: check.code });
  const url = new URL(req.url, 'http://localhost');
  const result = await fleetUpdate.acceptFleetBundle(req, {
    to: String(url.searchParams.get('to') || ''),
    repoRoot: (_deps && _deps.repoRoot) || DEFAULT_REPO_ROOT,
    dataDir: (_deps && _deps.dataDir) || require('../data-dir').getDataDir(),
    port: (_deps && _deps.port) || null,
  });
  return _send(res, result.status, result.body);
}

function register() {
  registerApiRoutes('fleet', [
    { method: 'GET', path: '/api/fleet/status', handler: (req, res) => handleFleetStatus(req, res) },
    { method: 'POST', path: '/api/fleet/bundle', handler: (req, res) => handleFleetBundle(req, res) },
  ]);
}

module.exports = {
  configure,
  register,
  handleFleetBundle,
  handleFleetStatus,
  // The ladder's production deps, exported so their guard order (owner hold →
  // draft → idle → submit) is pinned by a test rather than only reachable through a live `configure`.
  buildOneOffLadderEffects,
  buildOneOffGates,
  buildOneOffVerdictReader,
  buildOneOffFactsReader,
  // The adoption and orphan-pass readers and the failed-attempt writer
  // exported so their rules (the origin predicate, the "somebody is working in there" test, the
  // once-per-attempt record) are pinned by tests rather than only reachable through a live `configure`.
  buildOneOffWorkItems,
  buildOneOffAutomaticRoots,
  buildOneOffLiveSessions,
  buildOneOffOrphanRepos,
  // the durable owner-claim read and the act-time claim effect. Exported so
  // the three ownership facts and their precedence are pinned by a test rather than only reachable
  // through a live `configure`.
  readOwnerClaims,
  buildOneOffOwnerClaim,
  // The stranded-work alarm's parent — the arming seam itself, and the
  // owner-facing line it pushes — exported so the three rules they carry are pinned by a test rather
  // than only reachable through a live `configure`: the box is NAMED, the structural count is what
  // alarms (residual only rides along), and the tick is armed on EVERY box, outside the integrator gate
  // with a dev instance the one box that skips it.
  unaccountedAlarmSummary,
  armUnaccountedAlarm,
  // The fence recovery's launcher + its arguments — the ONE wiring that
  // makes the tick's recovery half reachable at all. Exported so wiring is pinned by a test
  // (a launcher that re-roots `cwd`/`script` at main, non-empty log/cwd/script), rather than only
  // reachable through a live `configure` on a box whose fence has been stale for two hours.
  fenceRecoveryLaunch,
};
