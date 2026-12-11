'use strict';
// The queue self-check's TIMER.
//
// The runner exits on an empty queue (`bin/land.js`), so a periodic look at the queue has to live in
// CTM — the process that is always up — exactly like the stale-fence alarm (`fence-alarm-tick.js`, the
// model for this file: same idempotent `start`, same `unref`, same guarded `tickOnce` whose one bad
// read is a REPORT and never a dead timer). This module decides NOTHING about remediation: it detects
// (the pure half is ./queue-self-check) and NOTIFIES, one notice per incident.
//
// THE ONE SEAM. Every tick calls the injected `act(faults, ctx)` AFTER detection; the
// default is a no-op, so this ships as detect-and-notify and the breaker / releases / fix-requests /
// re-enqueue arrive later as behaviour on that seam rather than as a rewrite. An `act` that throws is
// REPORTed and never stops the tick (nothing here may become a brake).
//
// ONE NOTICE PER SIGNATURE. The tick carries its own dedupe in `<root>/self-check.json` — a
// firing signature is notified once, and the notice also carries `stateKey = signature` so the
// dispatcher's own claim collapses a duplicate. A signature absent for `CLEAR_TICKS` consecutive ticks
// is CLEARED (one `queue_fault` row, `state:'cleared'`) and forgotten, so a later re-fire is a new
// incident with a new notice. F3 carries `attributedTo` when F1 is firing in the same result, and
// such a fault sends NO notice of its own — one notice is sent for the incident.

const path = require('path');
const {
  detectQueueFaults, readSnapshot: readSnapshotReal, SELF_CHECK_STATE_FILE, QUEUE_FAULT_EVENT, CLEAR_TICKS,
} = require('./queue-self-check');
const { intFlag, strFlag } = require('../env-flags');

// Default ON in source, via the repo's flag helper — never a plist/.env/.ctm.json entry.
// Five minutes is ~1/6 of F1's sustain window and ~1/36 of F3's: prompt, and light.
const SELF_CHECK_TICK_MS = 300000;

function selfCheckTickMs() {
  return intFlag('LAND_SELF_CHECK_TICK_MS', SELF_CHECK_TICK_MS);
}

// ON unless the value is exactly `'0'` — the one supported way to say "do not run the
// self-check" (a dev instance sharing the primary's landing root, a bisect). Never `boolFlag`, whose
// falsy set would also honour `false`/`no`/`off` and widen the documented off-switch.
function selfCheckEnabled() {
  return strFlag('LAND_SELF_CHECK', '1') !== '0';
}

// The ms clock a caller handed us: a number (a frozen clock), a function (the seam a case uses), or
// `Date.now`. Never throws on a caller that passes garbage (copied from fence-alarm-tick.js).
function clockMs(now) {
  if (typeof now === 'function') {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

const mins = (ms) => Math.round(ms / 60000);
const pct = (share) => `${Math.round(share * 100)}%`;

/** The notice's title names the fault and its subject; the body is ONE sentence carrying the
 *  numbers that decided it. Pure, so a case can assert the words without a transport.
 *
 *  When the act half returned a receipt (a breaker opened, holds released, a fix-request written),
 *  one extra clause names it, so the ONE notice carries what the queue DID, not only what it saw. */
function noticeFor(fault, receipt = null) {
  const e = fault.evidence || {};
  const title = `CTM landing: ${fault.fault} — ${fault.subject == null ? '(no subject)' : fault.subject}`;
  let body;
  if (fault.fault === 'hold_dominance') {
    body = `${e.held} of ${e.nonTerminal} non-terminal jobs hold ${e.reason} (${pct(Number(e.share) || 0)}) `
      + `for ${mins(Number(e.sustainedMs) || 0)} min — one rule is holding the queue.`;
  } else if (fault.fault === 'starts_burned_held') {
    body = `job ${e.jobId} exhausted its starts (${e.starts}/${e.max}) with no gate ever running on its tip.`;
  } else if (fault.fault === 'no_landing') {
    body = `nothing landed for ${mins(Number(e.sinceLandedMs) || 0)} min while ${e.runnable} runnable job(s) `
      + `waited since ${e.runnableSince}.`;
  } else if (fault.fault === 'wrong_cause') {
    body = `job ${e.jobId}'s escalation (${e.why}) names holdReason ${JSON.stringify(e.holdReason)} but the hold is `
      + `${JSON.stringify(e.jobHoldReason)}.`;
  } else if (fault.fault === 'v_lag') {
    body = `the validated fence V is ${mins(Number(e.ageMs) || 0)} min behind ${e.target} (oldest unverified commit `
      + `${e.oldestUnverifiedAt}, bound ${mins(Number(e.boundMs) || 0)} min by the measured verify period) and no `
      + `verifier holds a claim.`;
  } else if (fault.fault === 'phase_wallclock') {
    const elapsed = Array.isArray(e.elapsedMs) && e.elapsedMs.length ? Number(e.elapsedMs[e.elapsedMs.length - 1]) : null;
    body = `${e.phase} finished red at ${elapsed == null ? 'its measured wall' : `${Math.round(elapsed / 1000)}s`} `
      + `of its ${Math.round((Number(e.limitMs) || 0) / 1000)}s wall-clock limit (${e.limit}) on ${e.redRuns} of the `
      + `last ${e.runs} run(s).`;
  } else if (fault.fault === 'unjudged_requeue_loop') {
    body = `job ${e.jobId} was requeued unjudged ${e.requeues} times — its start is refunded each time, so `
      + `nothing bounds the loop and no admission row ever judged it.`;
  } else {
    body = `queue fault ${fault.fault} on ${fault.subject}.`;
  }
  const notice = { title, body, stateKey: fault.signature };
  if (receipt && typeof receipt === 'object') {
    notice.receipt = receipt;
    notice.body = `${body}${receiptClause(receipt)}`;
  }
  return notice;
}

/** The one clause the act half's receipt adds to the notice (and nothing when there is no receipt). */
function receiptClause(receipt) {
  // F4: a runner launch, never a breaker or a fix-request.
  if (receipt.kind === 'v_lag') {
    if (receipt.action === 'launched') {
      const pid = receipt.launcher && receipt.launcher.pid ? ` (pid ${receipt.launcher.pid})` : '';
      return ` Recovery runner launched${pid}.`;
    }
    return ` No recovery runner started (${receipt.action}).`;
  }
  // F5: a fix-request naming the limit — no breaker, no quarantine.
  if (receipt.kind === 'phase_wallclock') {
    const fix = receipt.fixRequestId ? ` (${receipt.fixRequestId})` : '';
    return ` Fix-request written for ${receipt.limit || 'the render wall-clock limit'}${fix}.`;
  }
  const released = Array.isArray(receipt.releasedJobs) ? receipt.releasedJobs.length : 0;
  const fix = receipt.fixRequestId ? `; fix-request ${receipt.fixRequestId}` : '';
  if (receipt.breakerId) return ` Breaker ${receipt.breakerId} OPEN: ${released} hold(s) released${fix}.`;
  return ` No breaker (safety rule or not a registered rule); fix-request written${fix}.`;
}

/**
 * The notice transport, built EXACTLY like `buildUnaccountedAlarmNotifier` in
 * `lib/api/fleet.js` (do not invent a channel): the existing code-red push (`notifyCodeRed`,
 * deduped by `stateKey`) beside `lib/desktop-notify.js`. Fire-and-forget: a push endpoint that hangs
 * must never hold the tick, and `self-check.json` has already written the durable dedupe stamp.
 */
function buildQueueSelfCheckNotifier(effects) {
  return (notice) => {
    const summary = `${notice.title} — ${notice.body}`;
    if (effects && typeof effects.notifyCodeRed === 'function') {
      Promise.resolve(effects.notifyCodeRed({ id: notice.stateKey, privatePreview: summary }))
        .catch((error) => {
          /* REPORT: a failed push is not a failed detection — the state file and the desktop notice stand */
          console.warn(`[queue-self-check] push failed: ${(error && error.message) || error}`);
        });
    } else {
      console.warn('[queue-self-check] no mobile push wired for the queue self-check; the desktop notice is the only delivery');
    }
    try {
      require('../desktop-notify').notifyDesktop(notice.title, summary);
    } catch (error) {
      /* REPORT: a desktop notice is best-effort (lib/desktop-notify.js is a no-op off darwin and swallows
         its own osascript failure); never let one stop the tick */
      console.warn(`[queue-self-check] desktop notify failed: ${(error && error.message) || error}`);
    }
  };
}

/**
 * The tick.
 *
 * @param {{root?: string, workdir?: string, target?: string, notify?: Function|null, act?: Function|null,
 *          intervalMs?: number|null, tickMs?: number|null, now?: number|Function, logger?: object|null,
 *          readSnapshot?: Function|null, appendEvent?: Function|null}} options
 *   root       the landing root (`<git common dir>/landing`): jobs/, queue.json, metrics/, self-check.json
 *   workdir, target  carried to `act`'s ctx and the snapshot's F3 subject
 *   notify     called ONCE per newly-firing signature with `{title, body, stateKey}`; a throw is REPORTed
 *   act        the act seam, called on EVERY tick as `act(faults, {root, workdir, target, now, newSignatures})`
 *              after detection; the per-incident action is gated on `newSignatures` (`ctx.newSignatures`),
 *              and its returned `{ [signature]: receipt }` rides the notice and the `queue_fault` row. A
 *              throw is REPORTed and dropped, never a brake. `null` = no action (the tick still
 *              detects and notifies); `armQueueSelfCheck` defaults it to `createRuleBreakerAct`.
 *   intervalMs unused today (the re-fire interval is per-incident); accepted for symmetry with the
 *              fence alarm and passed through untouched
 *   tickMs     the timer's period; `null`/absent reads `LAND_SELF_CHECK_TICK_MS`
 *   now        the clock (a number, a function, or `Date.now`), threaded into the detector AND the rows
 *   readSnapshot  seam: `(root, {now, target}) => snapshot` (sync OR async — the tick awaits it); default
 *              the real ASYNC I/O half (a case injects its own, sync or async)
 *   appendEvent  seam: `(root, entry) => path`; default `lib/landing/queue#appendMetric`
 * @returns {{start: function(): (object|null), stop: function(): boolean,
 *            tickOnce: function(): Promise<object|null>, skippedTicks: function(): number}}
 */
function createQueueSelfCheckTick({
  root = '',
  workdir = '',
  target = '',
  notify = null,
  act = null,
  intervalMs = null,
  tickMs = null,
  now = Date.now,
  logger = null,
  readSnapshot = null,
  appendEvent = null,
} = {}) {
  const log = logger && typeof logger.warn === 'function' ? logger : console;
  let timer = null;
  // The in-flight guard. `tickOnce` is now async (the snapshot read awaits
  // `fs.promises.readFile`), so a slow tick must never be overlapped by the next interval — the
  // re-entrant call is skipped and counted, never queued.
  let inFlight = false;
  let skippedTicks = 0;
  const stateFile = path.join(root, SELF_CHECK_STATE_FILE);
  const snapshotFor = typeof readSnapshot === 'function' ? readSnapshot : readSnapshotReal;
  const append = typeof appendEvent === 'function' ? appendEvent : (r, entry) => require('./queue').appendMetric(r, entry);
  const writeState = (document) => require('./state').writeJsonAtomic(stateFile, document);

  /** The persisted detector clock + dedupe, with a usable shape even for a missing/torn file. */
  function loadState() {
    const raw = require('./state').readJsonSafe(stateFile);
    const document = raw && typeof raw === 'object' ? raw : {};
    return {
      firstSeen: document.firstSeen && typeof document.firstSeen === 'object' ? document.firstSeen : {},
      runnableSince: Number.isFinite(document.runnableSince) ? document.runnableSince : null,
      firing: document.firing && typeof document.firing === 'object' ? document.firing : {},
      healthyTicks: document.healthyTicks && typeof document.healthyTicks === 'object' ? document.healthyTicks : {},
    };
  }

  /** Turn this tick's faults into `next.firing`/`next.healthyTicks` and the EVENT rows, and
   *  return the notices to deliver. Pure given its inputs, so `tickOnce` stays a thin wrapper.
   *
   *  `receipts` is the act half's `{ [signature]: receipt }`: the receipt rides the firing EVENT row
   *  and the notice, so the durable record and the one notice both say what was DONE. */
  function bookkeep(faults, at, previous, receipts = {}) {
    const firing = {};
    const healthyTicks = {};
    const events = [];
    const notices = [];
    const active = new Set(faults.map((fault) => fault.signature));
    for (const fault of faults) {
      const before = previous.firing[fault.signature];
      const since = before && Number.isFinite(before.since) ? before.since : at;
      const notifiedAt = before && Number.isFinite(before.notifiedAt) ? before.notifiedAt : null;
      firing[fault.signature] = { since, notifiedAt: notifiedAt == null ? at : notifiedAt };
      if (notifiedAt != null) continue; // already announced: one notice per incident
      const receipt = receipts[fault.signature] || null;
      events.push(eventRow(fault, 'firing', at, receipt));
      // An F3 attributed to a firing F1 is the SAME incident — one notice is sent.
      const attributed = fault.fault === 'no_landing' && fault.evidence && fault.evidence.attributedTo;
      if (!attributed) notices.push({ fault, notice: noticeFor(fault, receipt) });
    }
    for (const sig of Object.keys(previous.firing)) {
      if (active.has(sig)) continue;
      const count = (Number.isFinite(previous.healthyTicks[sig]) ? previous.healthyTicks[sig] : 0) + 1;
      if (count < CLEAR_TICKS) {
        // A blip: keep the incident alive (and its notice already sent) until the grace expires.
        firing[sig] = previous.firing[sig];
        healthyTicks[sig] = count;
        continue;
      }
      events.push({
        event: QUEUE_FAULT_EVENT, fault: sig.split(':')[0], signature: sig, state: 'cleared',
        evidence: { since: new Date(previous.firing[sig].since).toISOString() }, at: new Date(at).toISOString(),
      });
    }
    return { firing, healthyTicks, events, notices };
  }

  function eventRow(fault, state, at, receipt = null) {
    return {
      event: QUEUE_FAULT_EVENT, fault: fault.fault, signature: fault.signature, state,
      evidence: fault.evidence,
      // The act half's receipt on the firing row — `null` (never absent) when the act did nothing,
      // so a reader always sees the field and its absence-of-action is explicit.
      ...(state === 'firing' ? { receipt: receipt || null } : {}),
      at: new Date(at).toISOString(),
    };
  }

  /**
   * ONE tick: detect, book-keep, write the state file + one EVENT row per change, deliver one notice per
   * new firing signature, then hand the faults to `act`. ASYNC and never rejects (this runs off an unref'd
   * interval nobody is watching). The snapshot read is awaited, so the injected `readSnapshot` seam may be
   * sync (a fake returning a plain value) or async; `await` handles both.
   *
   * IN-FLIGHT GUARD: a tick already running skips the next interval's call and counts
   * the skip, so a slow snapshot read can never overlap two ticks over one state file.
   *
   * @returns {Promise<{faults: object[]}|null>} this tick's faults, or `null` when the self-check is
   *          switched off or the tick was skipped
   */
  async function tickOnce() {
    if (inFlight) {
      skippedTicks += 1;
      log.warn(`[queue-self-check] tick skipped: the previous tick is still running (${skippedTicks} skip(s))`);
      return null;
    }
    inFlight = true;
    try {
      if (!selfCheckEnabled()) return null;
      const at = clockMs(now);
      const previous = loadState();
      let faults;
      try {
        faults = detectQueueFaults(
          await snapshotFor(root, { now: at, target, workdir }),
          at,
          { firstSeen: previous.firstSeen, runnableSince: previous.runnableSince },
        );
      } catch (error) {
        /* REPORT: the pure detector is total, so this is a caller's injected `readSnapshot` — a missed
           tick, never a dead timer (the next tick asks again) */
        log.warn(`[queue-self-check] detect failed: ${(error && error.message) || error}`);
        return null;
      }
      // The act seam: behaviour on the detected faults, default no-op. REPORTED, never fatal.
      // It runs on EVERY tick (so a repair-landed breaker closes each time) but is handed the NEWLY-firing
      // signatures, so a per-incident action (open a breaker, release holds, write a fix-request) happens
      // ONCE, never on every tick. The returned receipts ride the notice and the firing row.
      let receipts = {};
      if (typeof act === 'function') {
        const newSignatures = faults.faults
          .map((fault) => fault.signature)
          .filter((signature) => !(previous.firing && previous.firing[signature]));
        try {
          receipts = act(faults.faults, { root, workdir, target, now: at, newSignatures }) || {};
        } catch (error) {
          log.warn(`[queue-self-check] act threw: ${(error && error.message) || error}`);
        }
      }
      const next = bookkeep(faults.faults, at, previous, receipts);
      for (const row of next.events) {
        try {
          append(root, row);
        } catch (error) {
          /* REPORT: the metrics store is evidence, not the verdict — a failed append must not lose the tick */
          log.warn(`[queue-self-check] metric append failed: ${(error && error.message) || error}`);
        }
      }
      writeState({
        contract: 1,
        firstSeen: faults.next.firstSeen,
        runnableSince: faults.next.runnableSince,
        firing: next.firing,
        healthyTicks: next.healthyTicks,
      });
      if (typeof notify === 'function') {
        for (const { fault, notice } of next.notices) {
          try {
            notify({ ...notice, fault: fault.fault, signature: fault.signature, subject: fault.subject, evidence: fault.evidence });
          } catch (error) {
            /* REPORT: a notice that threw must not stop the tick nor the state write above */
            log.warn(`[queue-self-check] notify failed: ${(error && error.message) || error}`);
          }
        }
      }
      return faults;
    } catch (error) {
      /* REPORT: one bad tick (an unreadable state file, a write failure) is a missed check, never a dead
         timer — the next tick asks again */
      log.warn(`[queue-self-check] tick failed: ${(error && error.message) || error}`);
      return null;
    } finally {
      // Release the in-flight guard however the tick ended, so one bad tick never
      // wedges the timer off.
      inFlight = false;
    }
  }

  /** Arm the timer. IDEMPOTENT: a second call (a re-configure, a test) never arms a second interval. */
  function start() {
    if (timer) return timer;
    const period = Number.isFinite(tickMs) ? tickMs : selfCheckTickMs();
    if (!(period > 0)) {
      // REPORT: `LAND_SELF_CHECK_TICK_MS=0` is the one supported way to leave the timer off
      log.warn('[queue-self-check] timer not armed: LAND_SELF_CHECK_TICK_MS=0');
      return null;
    }
    // The interval handler is rejection-proof (`tickOnce` is total, and the `.catch` mirrors
    // `fence-alarm-tick.js#start`): an unhandled rejection inside an unref'd interval would take the
    // process down, which this tick must never do.
    timer = setInterval(() => {
      const promise = tickOnce();
      if (promise && typeof promise.catch === 'function') {
        promise.catch((error) => {
          /* REPORT: a tick that somehow rejected is a missed check, never a dead timer */
          log.warn(`[queue-self-check] tick rejected: ${(error && error.message) || error}`);
        });
      }
    }, period);
    // `unref`, like every other CTM tick: a background timer must never hold the process open.
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stop() {
    if (!timer) return false;
    clearInterval(timer);
    timer = null;
    return true;
  }

  return { start, stop, tickOnce, skippedTicks: () => skippedTicks };
}

// ── the arming singleton ──────────────────────────────────────────────────────────────────────────
// `lib/api/fleet.js` is at its 1500-line cap, so the whole arming (build → start → keep the handle →
// stop the previous one) lives here and fleet.js calls ONE function inside its existing try/catch, plus
// one `stopQueueSelfCheck()` in `stopArmableTicks()`. A throw is REPORTed here, never propagated: an
// optional background timer must not take the server down.
let _armed = null;

function armQueueSelfCheck(options = {}) {
  try {
    if (_armed && typeof _armed.stop === 'function') _armed.stop();
    // `effects` is `lib/fleet-resolver-effects.js`'s object; the notifier is built HERE so `fleet.js`
    // (at its 1500-line cap) needs one line and no second import. An explicit `notify` still wins.
    const opts = { ...options };
    if (typeof opts.notify !== 'function' && opts.effects) opts.notify = buildQueueSelfCheckNotifier(opts.effects);
    // The default ACT half. `fleet.js` (at its 1500-line cap) passes options through one line;
    // the breaker act is built HERE so the seam is armed by the same call that arms the timer. An explicit
    // `act` still wins (a test), and `createQueueSelfCheckTick` stays act-agnostic for its own cases.
    if (typeof opts.act !== 'function') opts.act = require('./queue-self-check-act').createRuleBreakerAct(opts);
    _armed = createQueueSelfCheckTick(opts);
    _armed.start();
  } catch (error) {
    /* REPORT: the self-check is optional; the follower, the routes and the other ticks are not */
    console.warn(`[fleet] queue self-check tick not started: ${(error && error.message) || error}`);
  }
  return _armed;
}

function stopQueueSelfCheck() {
  if (_armed && typeof _armed.stop === 'function') _armed.stop();
  _armed = null;
}

/** The test seam: forget the module singleton without touching a real interval (nothing is armed in a
 *  case that never called `armQueueSelfCheck`; this just clears the pointer). */
function _resetQueueSelfCheckArmed() {
  _armed = null;
}

module.exports = {
  createQueueSelfCheckTick,
  buildQueueSelfCheckNotifier,
  armQueueSelfCheck,
  stopQueueSelfCheck,
  noticeFor,
  selfCheckEnabled,
  selfCheckTickMs,
  SELF_CHECK_TICK_MS,
  _resetQueueSelfCheckArmed,
};
