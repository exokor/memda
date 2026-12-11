'use strict';
// The
// STRANDED-WORK alarm gets a TIMER.
//
// THE DEFECT THIS REMOVES. A box can hold job records whose work is unfinished and which no
// process will ever advance — including an orphan `queued` job on a mirror that nothing forwarded and
// no runner drained. `land account` counts them and `land status` lists them, but both
// are commands a human has to run: the whole subsystem's only timer before this module was the
// stale-fence alarm, and it was armed integrator-only. Nothing on a mirror — where the stranded jobs
// are — ever woke up.
//
// WHAT IT ALARMS ON (the rule that makes this an alarm instead of noise). Exactly two
// conditions, and nothing else:
//   * STRUCTURAL UNACCOUNTED — this box's census (`<root>/accounting.json`, the census's own classification,
//     never re-derived here) holds one or more rows with `severity:'structural'`: unfinished
//     work nothing will advance (`blocked`, `parked_conflict`, an ACTIVE job missing from `order`, a
//     mirror holding a job it cannot drain). This set MUST be zero, so the first occurrence alarms.
//   * ORDER WITHOUT A RUNNER — this box's `order` is non-empty and no live runner holds the lease
//     (`runner/` empty or its heartbeat dead): the queue has work and nothing is drawing it.
// It does NOT alarm on `severity:'residual'` rows however many there are, and this is the whole point
// of the severity split: a census can hold many pointer-less `canceled`/`failed` records. An alarm on
// `unaccounted > 0` fires forever and is ignored, which is exactly how a real alarm dies.
//
// NOT INTEGRATOR-GATED. Unlike the stale-fence alarm beside it, this one is armed on
// EVERY box: the count is present on every box, and the mirror is where the stranded jobs are. It
// names the box in its payload. (It is still not armed on a dev instance, which shares the primary's
// landing root — see `lib/api/fleet.js`.)
//
// THIS MODULE DECIDES NOTHING ABOUT JOBS. The classification is `lib/landing/accounting.js` (via the
// census it wrote), the row shape is `lib/landing/queue-read-models.js#unaccountedRows`, the runner
// verdict is `lib/landing/queue.js#runnerSummary` (the lease's own answer, never a second one), and
// the delivery seam is the caller's (`lib/api/fleet.js` hands it the phone/desktop notifier the
// code-red path already uses). What lives here is only WHEN to ask.
//
// A read that throws is REPORTed, never rethrown: a timer that dies on one bad tick is worse than a
// missed one — the next tick asks again. The whole tick is level-triggered: it re-derives everything
// from the store, so a missed tick self-heals.

const path = require('node:path');
const state = require('./state');
const queue = require('./queue');
const readModels = require('./queue-read-models');
// The publication-hold rule and the only policy loader that can resolve a job's own
// worktree. Both are read-only here — this module decides WHEN to ask, never what the answer means.
const { heldJobIds } = require('./publication-hold-queue');
// The publish policy is read through a CHILD (this module is armed inside CTM's server
// process — `lib/api/fleet.js` — and `loadTargetLandingConfig` is synchronous git); see
// lib/landing/target-publish-policy-async.js.
const { readTargetPublishPolicy } = require('./target-publish-policy-async');
const { landingUnaccountedAlarmEnabled, landingUnaccountedTickMs, landingUnaccountedAlarmIntervalMs } = require('../env-flags');

// Default ON in source, via `env-flags`, never a plist/.env/.ctm.json entry. Five minutes is
// the same period the stale-fence alarm uses (`fence-alarm-tick.js`) and ~1/3 of the follower tick that
// writes the census, so the alarm is raised promptly without re-reading the store hard; the flag is the
// one way to keep it off.
const UNACCOUNTED_ALARM_TICK_MS = 300000;
// ONE alarm per (signature, interval), exactly like `fence.js#alarmFenceStale` — an alarm
// nobody acted on RE-FIRES every interval instead of never, and a re-tick inside one interval appends
// nothing. An hour is long enough that a single stranded job costs one push, short enough that it is
// not forgotten.
const UNACCOUNTED_ALARM_INTERVAL_MS = 3600000;
// The dedupe stamp (which signature was alarmed, and when). A sibling of `fence-state.json` in the same
// landing root; written with the same atomic write the rest of the store uses.
const UNACCOUNTED_ALARM_STATE = 'unaccounted-alarm.json';
// The census file `lib/landing/accounting.js#accountJobs` writes. Spelled once here and once in
// `accounting-cli.js` (the reader `land status` uses) — both are readers of the census artifact.
const CENSUS_FILENAME = 'accounting.json';

// The reason strings. Stable identifiers a reader (or a test) matches on; a payload carries the
// list of the reasons that fired, so a box can be alarming for both at once without a second alarm.
// The third is a REFINEMENT of the first (a `failed/forward_failed` job whose commits never left
// the mirror is one of the structural rows) — it names the condition so the alarm says WHY, never a
// second alarm path.
const ALARM_REASONS = Object.freeze({
  STRUCTURAL_UNACCOUNTED: 'structural-unaccounted',
  ORDER_WITHOUT_RUNNER: 'order-without-runner',
  FORWARD_FAILED_STRANDED: 'forward-failed-stranded',
});

// Read through the accessors `lib/env-flags.js` publishes (never a raw `process.env.CTM_*` read in this
// module — tools/flag-lint.js), so the registered spec and the reader cannot drift, and this module holds
// no flag-read spelling of its own. The two period readers take THIS module's constant as the default,
// so the numbers stay here and the flag module stays the one place a flag is read.
function alarmEnabled() {
  return landingUnaccountedAlarmEnabled();
}

function alarmTickMs() {
  return landingUnaccountedTickMs(UNACCOUNTED_ALARM_TICK_MS);
}

function alarmIntervalMs(override = null) {
  return Number.isFinite(override) ? override : landingUnaccountedAlarmIntervalMs(UNACCOUNTED_ALARM_INTERVAL_MS);
}

/**
 * The FACTS the decision reads, gathered from the store. Two of them are the census (as data, never
 * re-classified), one is the queue's own `order`, one is the runner lease's own verdict.
 *
 * `opts.publicationHeldIds` is INJECTED, never read here: it is the async marker read
 * (`publication-hold-queue.js`), which a sync fact-gatherer cannot make. Absent/empty — every caller
 * that does not know about the hold, and every store with no held lane — leaves the facts byte-identical
 * to before.
 *
 * @param {string} root  the landing dir
 * @param {number} [now] injectable clock, default `Date.now`
 * @param {{publicationHeldIds?:Array<string>|Set<string>|null}} [opts] the queued ids that are
 *   publication-held right now (from `readPublicationHeldIds`)
 * @returns {{rows:Array, structural:number, residual:number, oldestStructuralAgeMs:number|null,
 *            structuralIds:string[], orderDepth:number, heldOrderDepth:number, runnerLive:boolean,
 *            runnerPid:number|null, censusAt:number|null}}
 */
function readUnaccountedFacts(root, now = Date.now(), opts = {}) {
  const census = root ? state.readJsonSafe(path.join(root, CENSUS_FILENAME)) : null;
  const rows = readModels.unaccountedRows(census, { now });
  const counts = readModels.unaccountedCounts(rows);
  // The queue's own `order` — the only thing a runner draws from. `readQueue` answers an absent
  // or torn file with an empty order, never a throw.
  const order = root ? queue.readQueue(root).order : [];
  // The runner's own verdict (`lib/landing/queue.js#runnerSummary`): `alive` is the lease's answer, not
  // a second liveness rule invented here. No record at all (`runner/` empty) is "no live runner".
  const runner = root ? queue.runnerSummary(root) : null;
  const structuralRows = rows.filter((row) => row && row.severity === readModels.UNACCOUNTED_ALARM_SEVERITY);
  // A queued job whose lane is under a publication hold is work NO RUNNER MAY
  // DRAW — the runner is right not to take it, so it must not be counted as "the queue has work and
  // nothing is drawing it". The held ids are handed in (the marker read is async); only the ones really
  // in `order` subtract, so a stale or foreign id can never silence the alarm.
  const orderIds = new Set(Array.isArray(order) ? order.map((id) => String(id)) : []);
  const heldOrderIds = (opts && (Array.isArray(opts.publicationHeldIds) || opts.publicationHeldIds instanceof Set)
    ? [...opts.publicationHeldIds]
    : []).map((id) => String(id)).filter((id) => orderIds.has(id));
  return {
    rows,
    structural: counts.structural,
    residual: counts.residual,
    oldestStructuralAgeMs: counts.oldestStructuralAgeMs,
    structuralIds: structuralRows.map((row) => row.id),
    // The structural rows whose reason is a permanently-failed MIRROR forward — the commits are
    // still only on this box, so the alarm names the condition and the resubmit that recovers it. The
    // reason token is `accounting.js#REASONS.FORWARD_FAILED_STRANDED`; it is spelled HERE (as the alarm's
    // own reason id below) rather than imported, because accounting.js's public surface is exactly the
    // three entry points. The two spellings are pinned equal by tests/landing-state-vocab.test.js.
    forwardFailedIds: structuralRows.filter((row) => row.reason === ALARM_REASONS.FORWARD_FAILED_STRANDED).map((row) => row.id),
    orderDepth: Array.isArray(order) ? order.length : 0,
    // How much of that depth this box is FORBIDDEN to draw. `unaccountedAlarm` subtracts it.
    heldOrderDepth: heldOrderIds.length,
    runnerLive: Boolean(runner && runner.alive),
    runnerPid: runner ? runner.pid : null,
    censusAt: census && Number.isFinite(census.at) ? census.at : null,
  };
}

/**
 * The queued ids that are PUBLICATION-HELD right now — what `readUnaccountedFacts`
 * subtracts from the drawable depth. It lives HERE, apart from the fact reader, because the lane-marker
 * read is async fs (`lib/landing/publication-hold-cli.js`) and `readUnaccountedFacts` is sync by contract;
 * the timer is the async context that calls it. The queue's own `order` is the candidate list; the policy
 * is the submitter worktree's own, read through a CHILD (`readTargetPublishPolicy`) so no synchronous git
 * ever runs on CTM's event loop; whether the rule applies at all (`publish.auto`, the flag, a job's own
 * admission, the runner-internal kinds) is `lib/landing/publication-hold-queue.js`'s answer, never a
 * second one here. Every uncertainty — no root, an unreadable queue, a job with no submitter or no branch
 * — is "not held", which keeps the alarm armed rather than silencing it.
 *
 * The queue/job reads are the store's ordinary sync JSON reads (`lib/landing/queue.js#readQueue/readJob`,
 * `readJsonSafe`) — the same class of read this tick's census and runner-lease probes already make, not a
 * new sync-I/O site. The only child process is the policy read.
 *
 * A job with NO `branch` is skipped outright, never handed on: `laneHoldOf` resolves an absent branch with
 * `git.currentBranch(cwd)` — a SYNCHRONOUS git spawn — and a job with no branch could not have a marker
 * that names it anyway. Such a job is "not held".
 *
 * @param {string} root the landing dir
 * @param {{readPolicy?:Function}} [opts] injectable async policy reader for tests
 *   (`(cwd) => Promise<{ok:boolean, publish:object|null}>`); defaults to the real child reader
 * @returns {Promise<string[]>}
 */
async function readPublicationHeldIds(root, opts = {}) {
  if (!root) return [];
  const order = queue.readQueue(root).order;
  const jobs = [];
  for (const id of Array.isArray(order) ? order : []) {
    const job = queue.readJob(root, id);
    if (job && typeof job.branch === 'string' && job.branch.trim() !== '') jobs.push(job);
  }
  if (!jobs.length) return [];
  const source = jobs.find((job) => job.submittedBy && typeof job.submittedBy.cwd === 'string');
  const readPolicy = opts && typeof opts.readPolicy === 'function' ? opts.readPolicy : readTargetPublishPolicy;
  let config = null;
  if (source) {
    try {
      const policy = await readPolicy(source.submittedBy.cwd);
      config = policy && policy.ok === true ? { publish: policy.publish } : null;
    } catch (error) {
      /* REPORT: an unreadable policy classifies nothing — and "nothing is held" keeps the alarm armed */
      config = null;
    }
  }
  // The landing root rides along so a PROGRAM-STAMPED job's hold is read from this box's
  // ledger (the CTM-side ledger read is async fs — safe here; the policy read above is the only child).
  return heldJobIds(jobs, { config, root, readLedger: opts && opts.readLedger });
}

/**
 * The DECISION, PURE over its arguments. Returns the alarm payload, or `null` when there is
 * nothing to raise. This is the function the acceptance test drives: it never reads the store, so a
 * synthetic fixture (residual rows, no runner, empty order) can be asserted directly.
 *
 * @param {object} facts  a `readUnaccountedFacts` result (or any object with the same fields)
 * @returns {{category:string, severity:string, box:string|null, role:string, reasons:string[],
 *            structural:number, residual:number, structuralIds:string[], oldestAgeMs:number|null,
 *            orderDepth:number, runnerLive:boolean, censusAt:number|null}|null}
 */
function unaccountedAlarm(facts = {}) {
  const reasons = [];
  // The permanently-failed-forward rows: a REFINEMENT id, never a second alarm. Kept even when
  // `structural` is 0 (a caller that only passed the ids) so the condition still raises the alarm.
  const stranded = (Array.isArray(facts.forwardFailedIds) ? facts.forwardFailedIds : [])
    .filter((id) => id !== null && id !== undefined && id !== '');
  if (Number.isFinite(facts.structural) && facts.structural > 0) reasons.push(ALARM_REASONS.STRUCTURAL_UNACCOUNTED);
  if (stranded.length > 0) reasons.push(ALARM_REASONS.FORWARD_FAILED_STRANDED);
  // The depth that matters is the DRAWABLE one — `order` minus the ids this box is forbidden to
  // draw (a publication-held lane's jobs). A queue whose whole depth is held is an IDLE queue, not a
  // stranded one, and the runner's own refusal to draw is the correct behaviour, never an alarm.
  const heldDepth = Number.isFinite(facts.heldOrderDepth) && facts.heldOrderDepth > 0
    ? facts.heldOrderDepth
    : (Array.isArray(facts.publicationHeldIds) ? facts.publicationHeldIds.length : 0);
  const drawableDepth = (Number.isFinite(facts.orderDepth) ? facts.orderDepth : 0) - heldDepth;
  if (drawableDepth > 0 && facts.runnerLive === false) {
    reasons.push(ALARM_REASONS.ORDER_WITHOUT_RUNNER);
  }
  if (reasons.length === 0) return null;
  return {
    category: 'landing_unaccounted',
    severity: 'high',
    // The box is NAMED: a payload a reader cannot attribute to a machine is not an alarm.
    box: typeof facts.box === 'string' && facts.box ? facts.box : null,
    role: facts.role === 'mirror' ? 'mirror' : 'integrator',
    reasons,
    structural: Number.isFinite(facts.structural) ? facts.structural : 0,
    residual: Number.isFinite(facts.residual) ? facts.residual : 0,
    structuralIds: Array.isArray(facts.structuralIds) ? facts.structuralIds : [],
    oldestAgeMs: Number.isFinite(facts.oldestStructuralAgeMs) ? facts.oldestStructuralAgeMs : null,
    orderDepth: Number.isFinite(facts.orderDepth) ? facts.orderDepth : 0,
    runnerLive: facts.runnerLive === true,
    censusAt: Number.isFinite(facts.censusAt) ? facts.censusAt : null,
    // Name HOW TO RECOVER a permanently-failed forward. There is no integrator-side recovery verb
    // for a mirror's forward (recovery.js repairs `blocked`/`parked_conflict` on the integrator and
    // returns empty on a mirror), so the alarm itself carries the fix. Present ONLY when such a row
    // exists, so every other alarm payload is byte-identical to before.
    ...(stranded.length > 0 ? {
      forwardFailedIds: stranded,
      recoveryHint: 'a forward-failed job\'s commits never left this box: resubmit from its branch inside a CTM session (`land submit`), or re-import the kept outbox bundle on the integrator (`land import --repo <repo> --bundle <forward-outbox>/<jobId>/*.bundle --proofs <forward-outbox>/<jobId>/*.json --from <boxId>`)',
    } : {}),
  };
}

/**
 * The stranded-work alarm's timer. Armed on EVERY box — integrator and mirror — from
 * `lib/api/fleet.js`; a dev instance is the only box that skips it (it shares the primary's landing
 * root, so its own reads are another box's store).
 *
 * @param {{root?: string, role?: 'integrator'|'mirror', box?: string|null, notify?: Function|null,
 *          intervalMs?: number|null, tickMs?: number|null, logger?: object|null}} options
 *   root       the landing root (`<git common dir>/landing`)
 *   role       this box's landing role, for the payload
 *   box        this box's id, for the payload (the alarm NAMES the box)
 *   notify     called once per raised (not deduped) alarm with the payload; a throw is REPORTed
 *   intervalMs the alarm's re-fire interval; `null`/absent reads the flag
 *   tickMs     the timer's period; `null`/absent reads the flag
 *   logger     the log sink (production console) — injected so a case can assert the one REPORT line
 * @returns {{start: function(): (object|null), stop: function(): boolean, tickOnce: function(): (object|null)}}
 */
function createUnaccountedAlarmTick({
  root = '',
  role = 'integrator',
  box = null,
  notify = null,
  intervalMs = null,
  tickMs = null,
  logger = null,
} = {}) {
  const log = logger && typeof logger.warn === 'function' ? logger : console;
  let timer = null;

  function statePath() {
    return path.join(root, UNACCOUNTED_ALARM_STATE);
  }

  // The signature: what makes THIS alarm distinct from the next one. Two boxes never share a root, so
  // the payload's own facts are enough — the reason list, the structural ids, and the order depth.
  function signatureOf(alarm) {
    return JSON.stringify([alarm.reasons, alarm.structuralIds, alarm.orderDepth]);
  }

  /**
   * ONE tick: is this box carrying work nothing will advance, and if so raise (and deliver) the alarm.
   * Never throws — the whole body is guarded, because this runs off a `setInterval` nobody is watching.
   * @param {number} [now]
   * @param {{publicationHeldIds?:Array<string>|null}} [opts] the ids the box is forbidden to draw
   * @returns {object|null} the alarm payload, or `null` when there was nothing to raise (or it was
   *   already raised inside the current interval)
   */
  function tickOnce(now = Date.now(), opts = {}) {
    try {
      const alarm = unaccountedAlarm({ ...readUnaccountedFacts(root, now, opts), role, box });
      if (!alarm) return null;
      // Skip ONLY inside the last alarm's interval (fence's rule): an unparseable/absent stamp cannot
      // prove the interval elapsed, so it fires — a lost stamp costs a duplicate alarm, never a silent
      // one. An alarm whose SIGNATURE changed is a new alarm and fires at once.
      const stamp = state.readJsonSafe(statePath());
      const signature = signatureOf(alarm);
      const at = now;
      if (stamp && stamp.signature === signature
        && Number.isFinite(Date.parse(stamp.alarmAt))
        && at - Date.parse(stamp.alarmAt) < alarmIntervalMs(intervalMs)) return null;
      try {
        state.writeJsonAtomic(statePath(), { contract: 1, signature, alarmAt: new Date(at).toISOString(), ...alarm });
      } catch (error) {
        /* REPORT: a stamp we cannot write costs a duplicate alarm on the next tick, never a lost one */
        log.warn(`[unaccounted-alarm] stamp not written: ${(error && error.message) || error}`);
      }
      if (typeof notify === 'function') {
        try {
          notify(alarm);
        } catch (error) {
          /* REPORT: a push that throws must never lose the alarm — the stamp above is the record, and
             the next interval raises it again */
          log.warn(`[unaccounted-alarm] notify failed: ${(error && error.message) || error}`);
        }
      }
      return alarm;
    } catch (error) {
      /* REPORT: one bad read (an unreadable store, a queue file mid-write) is a missed tick, never a
         dead timer — the next tick asks again */
      log.warn(`[unaccounted-alarm] stranded-work check failed: ${(error && error.message) || error}`);
      return null;
    }
  }

  /**
   * The TIMER's own tick — the async context `tickOnce` cannot be. It reads the box's
   * publication-held ids first (async: the lane markers) and hands them to the sync decision, so a queue
   * whose whole depth is held by a program freeze is an IDLE queue and never raises ORDER_WITHOUT_RUNNER.
   * A failed held-id read is an empty set: the alarm fires as it did before, never silently disappears.
   */
  async function tickWithHolds(now = Date.now()) {
    let heldIds = [];
    try {
      heldIds = await readPublicationHeldIds(root);
    } catch (error) {
      /* REPORT: a failed marker read costs the hold-aware half of one tick, never the alarm */
      log.warn(`[unaccounted-alarm] publication-hold read failed: ${(error && error.message) || error}`);
    }
    return tickOnce(now, { publicationHeldIds: heldIds });
  }

  /** Arm the timer. IDEMPOTENT: a second call (a re-configure, a test) never arms a second interval. */
  function start() {
    if (timer) return timer;
    if (!alarmEnabled()) {
      // REPORT: `CTM_LANDING_UNACCOUNTED_ALARM=0` is the one supported way to leave the alarm off
      log.warn('[unaccounted-alarm] stranded-work timer not armed: CTM_LANDING_UNACCOUNTED_ALARM=0');
      return null;
    }
    const period = Number.isFinite(tickMs) ? tickMs : alarmTickMs();
    if (!(period > 0)) {
      // REPORT: a non-positive period is the flag's other off switch
      log.warn('[unaccounted-alarm] stranded-work timer not armed: CTM_LANDING_UNACCOUNTED_TICK_MS=0');
      return null;
    }
    timer = setInterval(() => {
      /* REPORT: this tick guards its own body; a rejection here would be a bug in this module, and a
         timer that dies is worse than a missed tick — the next period asks again */
      tickWithHolds(Date.now()).catch((error) => log.warn(`[unaccounted-alarm] stranded-work tick failed: ${(error && error.message) || error}`));
    }, period);
    // `unref`, like every other CTM tick: a background timer must never hold the process (or a test
    // run) open.
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stop() {
    if (!timer) return false;
    clearInterval(timer);
    timer = null;
    return true;
  }

  return { start, stop, tickOnce, tickWithHolds };
}

module.exports = {
  UNACCOUNTED_ALARM_TICK_MS,
  UNACCOUNTED_ALARM_INTERVAL_MS,
  UNACCOUNTED_ALARM_STATE,
  CENSUS_FILENAME,
  ALARM_REASONS,
  alarmEnabled,
  alarmTickMs,
  alarmIntervalMs,
  readUnaccountedFacts,
  readPublicationHeldIds,
  unaccountedAlarm,
  createUnaccountedAlarmTick,
};
