'use strict';
// The stale-fence alarm gets a TIMER.
//
// The measured outage: the validated fence V stood still for a long stretch —
// verifier runs with no advance, commits of local main unpublished. The staleness alarm for
// exactly this condition already existed and fired repeatedly, and nobody saw it, because its only
// caller was `statusReport` — i.e. `land status`, a command a human has to run. There is no job to hang
// this wake on (nobody landed the stale fence; the fence is behind because nothing verified what DID
// land), so the caller has to be a timer, and CTM is the process that is always up.
//
// This module decides NOTHING. The predicate and its thresholds are ./fence's (`fenceStaleness`,
// unchanged), the dedupe (one alarm per V per `LAND_FENCE_ALARM_INTERVAL_MS`) is
// ./fence#alarmFenceStale's, and the delivery seam is the caller's (`lib/api/fleet.js` hands it the
// phone/desktop notifier the code-red path already uses). What lives here is only WHEN to ask.
//
// A read that throws is REPORTed, never rethrown: a timer that dies on one bad tick is worse than a
// missed one — the next tick asks again.
//
// ── The recovery half ──────
// The alarm fired again (`fence_stale … behind N`) and again nothing acted: an alarm is not a recovery.
// The liveness hole is that there is NO verdict
// daemon — the runner is spawned on demand by `land submit` and exits when the queue is empty
// (`bin/land.js:1083-1101`) — so a quiet queue with a stale fence ran for long stretches with no runner
// at all, and the only verdict in those windows came from a probe that accidentally let the gate run.
//
// So this timer gains a SECOND half on the SAME tick, with the SAME dedupe: when V is stale AND no
// runner lease is live AND no foreign verifier claim is live, start the missing runner
// (`runner-launch.js#launchRunner`) instead of only recording an alarm. A stale fence is the one
// condition under which a quiet queue is itself the emergency.
//
// Anti-goals held: the runner does NOT become an always-on daemon and the spawn-on-submit model is
// untouched (`bin/land.js:1083-1086` documents why). Nothing here blocks or delays a landing; it only
// starts work that was already due. The launch itself is INJECTED (`launcher`/`launchOptions`) exactly
// like `notify` — this module never invents a script path, a log path or a cwd, and a tick with no
// launcher reports `no_launcher` rather than spawning something it cannot name.

const {
  fenceStaleness, alarmFenceStale, fenceAlarmIntervalMs, readFenceState,
  fenceRedHold, fenceRecoveryDue, fenceRecoveryStamped, stampFenceRecovery, shortSha,
} = require('./fence');
const lease = require('./lease');
const verifierClaim = require('./verifier-claim');
const { intFlag, boolFlag } = require('../env-flags');
const { perfTrackerSingleton } = require('../perf-tracker-singleton'); // Name this tick's interval

// Default ON in source, via `intFlag`, never a plist/.env/.ctm.json entry. Five minutes is
// ~1/12 of the 2 h window the predicate measures, so the alarm is raised promptly without polling git
// hard; `LAND_FENCE_TICK_MS=0` is the one way to keep the timer off.
const FENCE_TICK_MS = 300000;

function fenceTickMs() {
  return intFlag('LAND_FENCE_TICK_MS', FENCE_TICK_MS);
}

// The recovery half's own switch, default ON in source via `boolFlag` — never a
// plist/.env/.ctm.json entry. `LAND_FENCE_RECOVER=0` keeps the alarm and forbids the launch, which is the
// one supported way to say "tell me, but do not start anything".
function fenceRecoveryEnabled() {
  return boolFlag('LAND_FENCE_RECOVER', true);
}

// The ms clock a caller handed us: a number (a frozen clock), a function (the seam the probe uses), or
// `Date.now`. Never throws on a caller that passes garbage.
function clockMs(now) {
  if (typeof now === 'function') {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

// REPORT ONCE per process: a launcher-less tick is a wiring fact (the caller armed the alarm without a
// launcher), not a per-tick event — a warn every 5 min would bury the alarm it is meant to accompany.
let warnedNoLauncher = false;

// A refusal that leaves a RED fence with an idle queue is a decision, and it used to be invisible —
// the only evidence a recovery had not happened was the ABSENCE of a runner log. Report
// one line per (reason, V), never one per 5-min tick, which is what makes it readable rather than spam.
const notedRefusals = new Set();

function noteRefusal(log, reason, stale) {
  const validated = stale && stale.validated ? String(stale.validated) : 'none';
  const key = `${reason}:${validated}`;
  if (notedRefusals.has(key)) return;
  notedRefusals.add(key);
  log.warn(`[fence-alarm] recovery: ${reason} (fence ${shortSha(validated)} ${stale && Number.isFinite(stale.behind) ? `${stale.behind} behind` : 'behind unknown'}) — no runner started`);
}

/**
 * The BOUND of the recovery loop: ONE launch per V per MEASURED verify period.
 *
 * The period is the one `./verify-milestone#measuredVerifyPeriodMs` measures for the stale-fence
 * stale-fence condition (the median `{event:'verify'}` duration), so the recovery and the narrowing
 * rule can never disagree about how long a verify takes. A metrics store with no measured run — or one
 * that cannot be read — falls back to the alarm interval: a bound we cannot measure is never `0`, and a
 * recovery must never loop faster than the work it starts. An injected `recoveryBound()` seam (the unit
 * tier) wins over both.
 */
async function fenceRecoveryBoundMs(root, { recoveryBound = null, readMetrics = null, logger = null } = {}) {
  if (typeof recoveryBound === 'function') {
    const injected = Number(recoveryBound());
    return Number.isFinite(injected) && injected >= 0 ? injected : fenceAlarmIntervalMs();
  }
  try {
    const read = typeof readMetrics === 'function' ? readMetrics : require('./stats').readMetrics;
    const { measuredVerifyPeriodMs } = require('./verify-milestone');
    const result = await read(root);
    const rows = Array.isArray(result) ? result : (result && result.rows) || [];
    const period = measuredVerifyPeriodMs(rows);
    if (Number.isFinite(period) && period > 0) return period;
  } catch (error) {
    /* REPORT: an unreadable metrics store cannot prove a launch is too recent — the alarm interval is
       the honest fallback bound, and a metrics read must never lose a recovery */
    const log = logger && typeof logger.warn === 'function' ? logger : console;
    log.warn(`[fence-alarm] recovery period unreadable: ${(error && error.message) || error}`);
  }
  return fenceAlarmIntervalMs();
}

/**
 * THE RECOVERY HALF: "nothing landed" must not mean
 * "nothing verifies".
 *
 * Decides exactly one thing, and never throws:
 *   * the fence is stale (`fenceStaleness`, the existing predicate, UNCHANGED) — nothing else is an
 *     emergency. `{acted: false, reason: 'not_stale'}` otherwise, including a `behind` of `null` (a V
 *     that is not an ancestor of the tip: a broken fence is not a quiet one);
 *   * no runner is live: a well-formed lease whose pid is still ALIVE is a runner, and a DEAD one (a
 *     crashed or wedged runner — `lease.isDead`) is not. Refusing on a dead lease would
 *     make this recovery unreachable in exactly the state it exists for;
 *   * no FOREIGN verifier run is in flight (`verifierClaim.foreignLive` — a claim naming a dead pid is
 *     already "absent" there, so this is a genuine liveness test);
 *   * no launch already happened for THIS V inside the measured verify period (`recent_recovery`) —
 *     the loop's own bound, keyed on V, deliberately separate from the alarm's delivery interval;
 *   * a launcher was handed in. Without one there is nothing this module may start, and a tick that
 *     invented a script path or a log path would be launching something it cannot name (the reason is
 *     `no_launcher`, reported once per process, not once per tick).
 *
 * The launch is ASYNC and its result is returned verbatim (`{acted: true, reason: 'launched', launched}`);
 * a launcher that throws is REPORTed and answered `launch_failed`, never propagated into the timer.
 *
 * This adds the loop's BOUND and its observability: a launch that already happened for THIS
 * V inside the measured verify period is refused `recent_recovery` (the alarm's 1 h DELIVERY dedupe is
 * NOT this bound — see ./fence's recovery-clock note), and every refusal that leaves a red fence with
 * an idle queue (`runner_live`, `verifier_live`, `recent_recovery`) is REPORTed once per (reason, V),
 * never once per tick.
 *
 * @param {{root?: string, workdir?: string, target?: string, now?: number|Function|null,
 *          staleness?: Function|null, leaseRead?: Function|null, claimLive?: Function|null,
 *          launcher?: Function|null, launchOptions?: object|null, logger?: object|null,
 *          recoveryBound?: Function|null, readMetrics?: Function|null}} [deps]
 *   staleness     seam: `() => (object|null)` — the `fenceStaleness` verdict. Default: read it (this is
 *                 the only repository read here, and it is the caller's `root`/`workdir`/`target`).
 *   leaseRead     seam: `(root) => record|null` — default `lease.read`
 *   claimLive     seam: `(root) => record|null` — default `verifierClaim.foreignLive`
 *   launcher      seam: `(options) => result` — default: NONE (see above). Inject
 *                 `runnerLaunch.launchRunner` (with `launchOptions`) to make this tick start a runner.
 *   launchOptions the launcher's own args (`cwd`, `script`, `logPath`, `nodePath`, `env`, `progress`),
 *                 passed through untouched apart from `reason: 'fence_stale'` for the launcher's log
 *   logger        the log sink (production console) — injected so a case can assert the REPORT lines
 *   recoveryBound seam: `() => ms` — the loop's bound, overriding the measured verify period (the unit
 *                 tier's; production passes none and the period is measured)
 *   readMetrics   seam: `(root) => {rows}` — default `./stats.readMetrics`, the one metrics store
 * @returns {Promise<{acted: boolean, reason: string, launched?: object}>}
 */
async function fenceRecoveryTick({
  root = '',
  workdir = '',
  target = '',
  now = null,
  staleness = null,
  leaseRead = null,
  claimLive = null,
  launcher = null,
  launchOptions = null,
  logger = null,
  recoveryBound = null,
  readMetrics = null,
} = {}) {
  const log = logger && typeof logger.warn === 'function' ? logger : console;
  if (!fenceRecoveryEnabled()) return { acted: false, reason: 'recovery_disabled' };
  let stale;
  try {
    stale = typeof staleness === 'function'
      ? staleness()
      : fenceStaleness(root, workdir, target, clockMs(now));
  } catch (error) {
    /* REPORT: one bad read (an unreadable observation file, a git failure) is a missed recovery, never a
       dead timer — the next tick asks again, exactly like the alarm half */
    log.warn(`[fence-alarm] recovery staleness read failed: ${(error && error.message) || error}`);
    return { acted: false, reason: 'read_failed' };
  }
  // Not stale ⇒ nothing to recover. `behind` null (V is not an ancestor of the tip) is excluded
  // by the same test stated here; a fence in that state is the alarm's business, not a launch's.
  if (!stale || !stale.behind) return { acted: false, reason: 'not_stale' };
  let held = null;
  try {
    const readLease = typeof leaseRead === 'function' ? leaseRead : lease.read;
    held = readLease(root);
  } catch (error) {
    /* REPORT: an unreadable lease is "unknown", and unknown is never treated as dead — a second runner
       racing an unreadable one exits on its own claim, and a tick that threw would lose the recovery */
    log.warn(`[fence-alarm] recovery lease read failed: ${(error && error.message) || error}`);
    held = null;
  }
  if (held && !lease.isDead(held)) {
    noteRefusal(log, 'runner_live', stale);
    return { acted: false, reason: 'runner_live' };
  }
  let claim = null;
  try {
    const readClaim = typeof claimLive === 'function' ? claimLive : verifierClaim.foreignLive;
    claim = readClaim(root);
  } catch (error) {
    /* REPORT: a claim we cannot read is not evidence of a live run — the gate and the runner's own claim
       still serialise the work, so this degrades to "launch" rather than to a silent no-op */
    log.warn(`[fence-alarm] recovery verifier-claim read failed: ${(error && error.message) || error}`);
    claim = null;
  }
  if (claim) {
    noteRefusal(log, 'verifier_live', stale);
    return { acted: false, reason: 'verifier_live' };
  }
  // The recovery's OWN clock, keyed on V and bounded by the measured verify period. This is
  // deliberately NOT the alarm's delivery dedupe — see ./fence's recovery-clock note: coupling the two
  // is what left a red fence unverified for an hour. A launch that already happened for
  // THIS V inside the period is the one thing that answers "nothing to do yet".
  const observation = readFenceState(root);
  if (fenceRecoveryStamped(observation, stale.validated)) {
    const bound = await fenceRecoveryBoundMs(root, { recoveryBound, readMetrics, logger: log });
    if (!fenceRecoveryDue(observation, stale.validated, clockMs(now), bound)) {
      noteRefusal(log, 'recent_recovery', stale);
      return { acted: false, reason: 'recent_recovery' };
    }
  }
  if (typeof launcher !== 'function' || !launchOptions || typeof launchOptions !== 'object') {
    if (!warnedNoLauncher) {
      warnedNoLauncher = true;
      log.warn('[fence-alarm] recovery half has no launcher — a stale fence will be alarmed but no runner started');
    }
    return { acted: false, reason: 'no_launcher' };
  }
  try {
    const launched = await launcher({ ...launchOptions, reason: 'fence_stale' });
    // Stamp the launch BEFORE returning: a runner that starts and immediately drains must not be
    // restarted on the next tick. A failure to write costs one extra launch, never a lost one.
    stampFenceRecovery(root, stale.validated, require('./queue').nowIso());
    return { acted: true, reason: 'launched', launched };
  } catch (error) {
    /* REPORT: launchRunner already reports its own failures on the progress line; a throw here is the
       caller's wiring, and it must not escape into a `setInterval` nobody is watching */
    log.warn(`[fence-alarm] recovery launch failed: ${(error && error.message) || error}`);
    return { acted: false, reason: 'launch_failed' };
  }
}

/**
 * The stale-fence alarm's timer, armed beside CTM's red-fixer tick (`lib/api/fleet.js`, on the SAME
 * integrator gate — a mirror or a dev instance must not push).
 *
 * @param {{root?: string, workdir?: string, target?: string, notify?: Function|null,
 *          intervalMs?: number|null, tickMs?: number|null, logger?: object|null,
 *          staleness?: Function|null, leaseRead?: Function|null, claimLive?: Function|null,
 *          launcher?: Function|null, launchOptions?: object|null}} options
 *   root       the landing root (`<git common dir>/landing`) the observation file lives under
 *   workdir    the checkout whose `<target>` ref is compared against V
 *   target     the branch V is the fence for
 *   notify     called once per raised alarm with the alarm payload; a throw is REPORTed and dropped
 *   intervalMs the alarm's re-fire interval; `null`/absent reads `LAND_FENCE_ALARM_INTERVAL_MS`
 *   tickMs     the timer's period; `null`/absent reads `LAND_FENCE_TICK_MS`
 *   logger     the log sink (production console) — injected so a case can assert the one REPORT line
 *   launcher, launchOptions, staleness, leaseRead, claimLive  the recovery half's seams, passed
 *              through to `fenceRecoveryTick` (see it for the defaults). The recovery runs on the SAME
 *              tick as the alarm and ONLY when the alarm was actually RAISED — the alarm's own
 *              once-per-(V, interval) dedupe is therefore the launch's dedupe too.
 * @returns {{start: function(): (object|null), stop: function(): boolean, tickOnce: function(): (object|null),
 *           settle: function(): Promise<object[]>}}
 *   `settle()` awaits every recovery this tick has started — a TEST seam (production never awaits it, the
 *   timer is unref'd and the launch is fire-and-forget).
 */
function createFenceAlarmTick({
  root = '',
  workdir = '',
  target = '',
  notify = null,
  intervalMs = null,
  tickMs = null,
  logger = null,
  staleness = null,
  leaseRead = null,
  claimLive = null,
  launcher = null,
  launchOptions = null,
  perfTracker = undefined, // `undefined` ⇒ the process tracker singleton (`timer:fence-alarm`); null opts out

} = {}) {
  const log = logger && typeof logger.warn === 'function' ? logger : console;
  let timer = null;
  const pending = new Set();

  /**
   * ONE tick: is V stale (raise and deliver the alarm), and is the fence RED on a tip main has moved
   * past (start the missing runner)? The two readings are separate on purpose — the alarm keeps its
   * window, the recovery also acts on a fresh HOLD — and neither is the other's bound. Never throws:
   * the whole body is guarded, because this runs off a `setInterval` nobody is watching.
   * @returns {object|null} the alarm `alarmFenceStale` returned, or `null` when there was nothing to
   *   raise (which is NOT "nothing was done": a red hold with an idle queue still launches)
   */
  function tickOnce() {
    try {
      const stale = fenceStaleness(root, workdir, target);
      // The recovery's OWN trigger, beside the alarm's. A red HOLD (`lastVerdict: FAIL` +
      // a `holdReason`) on a V main has moved past is a "nothing verifies" state one hour before the
      // 2 h window opens, and the runner that produced it is gone (queue empty, lease released). The
      // alarm keeps its own predicate and threshold — only the RECOVERY reads this second one.
      const critical = stale || fenceRedHold(root, workdir, target);
      if (!critical) return null;
      const alarm = stale ? alarmFenceStale(root, stale, { notify, intervalMs }) : null;
      // The recovery does NOT ride the alarm's DELIVERY dedupe. `alarmFenceStale`
      // returns non-null only when THIS V was alarmed inside the interval — but `land status`
      // (`merge-first.js#statusReport`, run constantly by CTM's per-session landing probe) is another
      // writer of the same row and the same `alarmed`/`alarmAt` stamp, so `if (alarm)` made delivery
      // the launch bound and a red fence sat unverified for an hour. The launch's bound is the
      // recovery's OWN V-keyed clock + the verify
      // period (`fenceRecoveryTick`), so every red tick asks, and the tick that raises nothing can
      // still start the runner that was due. Fire-and-forget: the timer is unref'd and a launch must
      // never hold the tick.
      recover(critical);
      return alarm;
    } catch (error) {
      /* REPORT: one bad read (an unreadable observation file, a git failure) is a missed tick, never a
         dead timer — the next tick asks again */
      log.warn(`[fence-alarm] stale-fence check failed: ${(error && error.message) || error}`);
      return null;
    }
  }

  // The recovery half, on the same tick — but NOT on the same dedupe: `tickOnce`
  // hands it the `fenceStaleness` verdict whether or not this tick raised the alarm, so a delivery made
  // elsewhere (`land status`) cannot silence the launch. The predicate is therefore not run a second
  // time for this tick; every other seam is the caller's, and the loop's own bound is
  // `fenceRecoveryTick`'s (one launch per V per measured verify period). A rejection is impossible by
  // construction (`fenceRecoveryTick` is total) and is caught anyway: an unhandled rejection inside an
  // unref'd interval would take the process down.
  function recover(stale) {
    const promise = fenceRecoveryTick({
      root, workdir, target, staleness: () => stale, leaseRead, claimLive, launcher, launchOptions, logger: log,
    }).catch((error) => {
      /* REPORT: a recovery that somehow threw is a missed launch, never a dead timer */
      log.warn(`[fence-alarm] recovery failed: ${(error && error.message) || error}`);
      return { acted: false, reason: 'recovery_failed' };
    });
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  }

  /** Arm the timer. IDEMPOTENT: a second call (a re-configure, a test) never arms a second interval. */
  function start() {
    if (timer) return timer;
    const period = Number.isFinite(tickMs) ? tickMs : fenceTickMs();
    if (!(period > 0)) {
      // REPORT: `LAND_FENCE_TICK_MS=0` is the one supported way to leave the timer off
      log.warn('[fence-alarm] stale-fence timer not armed: LAND_FENCE_TICK_MS=0');
      return null;
    }
    // `timer:fence-alarm` through the process tracker singleton unless one was injected.
    const tracker = perfTracker === undefined ? perfTrackerSingleton() : perfTracker;
    timer = typeof tracker?.namedInterval === 'function'
      ? tracker.namedInterval('timer:fence-alarm', tickOnce, period)
      : setInterval(tickOnce, period);
    // `unref`, like every other CTM tick (`lib/landing-fix-sessions.js#start`): a background timer
    // must never hold the process (or a test run) open.
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stop() {
    if (!timer) return false;
    clearInterval(timer);
    timer = null;
    return true;
  }

  /** Await every recovery this tick started (a test seam; production never awaits it). */
  function settle() {
    return Promise.all([...pending]);
  }

  return { start, stop, tickOnce, settle };
}

module.exports = {
  createFenceAlarmTick,
  fenceRecoveryTick,
  fenceRecoveryEnabled,
  FENCE_TICK_MS,
  fenceTickMs,
};
