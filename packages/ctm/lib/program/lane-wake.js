'use strict';

// The LANE-WAKE
// collaborator, lifted out of lib/program/events.js#createEventRouter so that function stays inside its
// size budget — the same reason lib/program/events-remote.js exists. It owns the three things the drain
// no longer spells out itself:
//
//   * the LANE READERS: "is this target a local, un-ended lane?" (`laneOf` — the LANE RULE, wired by
//     lib/program/events-wiring.js#createLaneOf), what the runtime record says about it (`laneLiveness`,
//     lib/program/lane-liveness.js#laneLiveness) and which word the gone verdict may use
//     (`sessionStatus`, the status the verdict SAW);
//   * WAKE BOUND: an in-memory, per-ticket count of the wakes spent in the last hour;
//   * NOTICES: the per-tick `lane.unreachable` rows a lane's EM gets when that lane lost rows.
//
// Behaviour is the closure's, verbatim: every reader the helpers used from the router's scope arrives
// through `ctx`, read at CALL time, so the router stays the one owner of the deps, the clock, the store
// and the enqueue path.
//
// ctx: { deps, nowMs, handle, enqueue } — `deps` is createEventRouter's own deps object, where laneOf /
//      laneLiveness / sessionStatus / wakeSession and the `laneWakeEnabled` boolean pin are all OPTIONAL,
//      exactly as that router accepts them.

const { latestReports, laneMessageDeliveredBetween } = require('./store-read');
// The producer registry's PURE
// verdict, and its flag read. Imported rather than re-implemented: "may this fact resume a stopped
// session?" must have exactly ONE answer in the tree, and is where it was decided.
const { verdictFor, wakeBudgetEnabled } = require('./delivery-class');
// The one flag reader. `tools/flag-lint.js` keeps raw `process.env.CTM_*` reads out of
// every file but lib/env-flags.js, so the switch below is the canonical parser rather than a hand-rolled
// `!== '0'`.
const { boolFlag, registerFlag } = require('../env-flags');

// Wake bound. A parked lane is woken at most LANE_WAKE_MAX times per
// LANE_WAKE_WINDOW_MS, counted IN MEMORY per ticket (no column, no migration — a restart forgets the
// count, and that is the safe direction: the rows are still pending, so one extra wake costs a resume
// while a forgotten instruction costs the owner a lane). Past the bound the rows settle `target_gone`
// with LANE_WAKE_EXHAUSTED and the EM is told, once, how to resume.
const LANE_WAKE_MAX = 3;
const LANE_WAKE_WINDOW_MS = 3_600_000;
const LANE_WAKE_EXHAUSTED = `wake_exhausted:${LANE_WAKE_MAX}/${LANE_WAKE_WINDOW_MS / 60_000}m`;

// LOCAL half of the closed set: every `target_gone` settle names one of these words. The peer's
// verdict (`member_says_gone`, lib/program/events-remote.js) is settled by the drain in
// lib/program/events.js, and `program_ended` is the end path's own cancel
// (lib/program/program-ops.js#cancelProgramPendingEvents).
const GONE_NOT_IN_MAP = 'not_in_map';
const GONE_EXITED = 'exited';
const GONE_CLOSED = 'closed';

// The hold code a RIDE-only batch carries when a parked/deferred target is
// NOT woken for it — the row stays pending for the target's next own turn (its `takeInbox`, or a PUSH
// delivery for the same target), and no wake budget is spent on it.
const RIDE_HELD = 'ride_held';

// The reason a LANDING attention settles with when its target is not live. It is
// deliberately NOT in local closed set (GONE_NOT_IN_MAP / GONE_EXITED / GONE_CLOSED): those explain
// a row that a session LOST, while this says the notice itself never had a session to reach — the
// landing sweep gates on liveness at raise time, so this is the race between the 2 s tick and the drain.
const LANDING_NOT_LIVE = 'landing_not_live';

registerFlag('CTM_PROGRAM_LANE_WAKE', {
  kind: 'bool',
  default: true,
  desc: 'Wake a PARKED/DEFERRED program lane when the drain has a message for it instead of settling the '
    + 'rows target_gone; 0 restores the earlier '
    + 'behaviour except that it always explains a gone verdict.',
});

/**
 * switch, read at CALL time (never memoized at load) so a test can flip it per process and the
 * operator setting the flag before boot is honoured. The brief's literal reading is
 * `process.env.CTM_PROGRAM_LANE_WAKE !== '0'`; lib/env-flags.js#boolFlag is the canonical truthiness
 * parser and accepts the whole falsy token set ('0', 'false', 'no', 'off').
 */
function laneWakeFlagOn() {
  return boolFlag('CTM_PROGRAM_LANE_WAKE', true);
}

/**
 * the load-hysteresis
 * switch, the SAME one lib/program/watchdog.js#loadHysteresisEnabled owns for (e) — here it gates
 * the `lane.unreachable` episode (third clause). spells the read
 * `CTM_WATCHDOG_LOAD_HYSTERESIS !== '0'`, so only the literal '0' turns it off; it is read at CALL
 * time (never memoized) and `env` is injectable, exactly as the watchdog's copy is. Duplicated rather
 * than required from the watchdog: lane-wake.js is required BY lib/program/events.js, which
 * lib/program/watchdog.js requires, so importing it back would be a cycle for one line of policy.
 */
function loadHysteresisEnabled(env = process.env) {
  return env.CTM_WATCHDOG_LOAD_HYSTERESIS !== '0';
}

// the lane.unreachable EPISODE set, keyed by ticket id. A lane that is gone is
// told to its EM ONCE per episode; the id is added when the notice is emitted and removed when the
// lane is reachable again — on a successful delivery to that lane (the DELIVERED `lane.message`
// isReplyReport reads) or on `memda_program_lane_resume` (lib/program/program-ops.js#laneResume calls
// clearLaneGoneEpisode). MODULE-scoped on purpose: the notice is emitted here while the resume happens
// in a different module, and both must see the same episodes. Inert while the flag is off.
const laneGoneEpisode = new Set();

// the DELIVERY-STUCK episode set, keyed by ticket id — the sibling of laneGoneEpisode for the OTHER
// unreachable condition. A lane that is NOT gone can still be undeliverable: its lead sits in a status
// the idle gate refuses (CTM only types into an idle session), so every `lane.message` for it is held
// `target_busy`. Past WATCHDOG.stallIdleMs that is no longer a momentary busy window — it is the
// fifteen-hour incident — so its EM is told ONCE per episode. Same lifecycle as laneGoneEpisode: the id
// is added when the notice is queued and removed by clearLaneGoneEpisode (a delivered lane.message, or
// memda_program_lane_resume). MODULE-scoped for the same reason. Inert while the flag is off.
const laneStuckEpisode = new Set();

/**
 * end this lane's unreachable episode — the next loss or the next over-bound hold earns a fresh notice.
 * Called by the resume handler (and available to any caller that has proof the lane is reachable again).
 * Clears BOTH episode sets: the two conditions are the same question ("is this lane reachable?") and one
 * proof of reachability answers both, so no caller has to remember a second name.
 * @param {string} ticketId
 * @returns {boolean} true when an episode was open and is now closed
 */
function clearLaneGoneEpisode(ticketId) {
  if (ticketId === undefined || ticketId === null || ticketId === '') return false;
  const key = String(ticketId);
  const gone = laneGoneEpisode.delete(key);
  const stuck = laneStuckEpisode.delete(key);
  return gone || stuck;
}

function createLaneWake(ctx) {
  const deps = (ctx && ctx.deps) || {};
  // The lane readers. All optional — a caller that wires none of
  // them reads this drain exactly as it did before.
  const laneOf = typeof deps.laneOf === 'function' ? deps.laneOf : null;
  const laneLiveness = typeof deps.laneLiveness === 'function' ? deps.laneLiveness : null;
  const sessionStatus = typeof deps.sessionStatus === 'function' ? deps.sessionStatus : null;
  // lead-model-switch (T4 relaunch): the switch service's own pending verdict, read exactly as
  // sessionStatus/laneLiveness are (lib/program/events-wiring.js#createLeadSwitchPending reads
  // S.leadModelSwitch at CALL time; a host with no service wires nothing and this is null -> false,
  // so the drain is byte for byte today's). Consulted at the top of wakeIfParked (below).
  const leadSwitchPending = typeof deps.leadSwitchPending === 'function' ? deps.leadSwitchPending : null;
  const wakeSession = typeof deps.wakeSession === 'function' ? deps.wakeSession : null;
  // The DETAILED wake, when the host wired one (lib/program/events-wiring.js
  // #startProgramEvents threads `opts.wakeSessionDetailed`). Absent → the boolean primitive, unchanged.
  const wakeSessionDetailed = typeof deps.wakeSessionDetailed === 'function' ? deps.wakeSessionDetailed : null;
  // A test (or an embedding caller) may pin the switch instead of the process env; undefined = read.
  const laneWakePinned = typeof deps.laneWakeEnabled === 'boolean' ? deps.laneWakeEnabled : null;
  // the DELIVERY-STUCK bound and its verdict reader. Both optional: a host that wires
  // neither reads this drain exactly as it did before (no notice is ever emitted). `stallIdleMs` is
  // WATCHDOG.stallIdleMs, passed in rather than required from lib/program/watchdog.js — that module
  // requires lib/program/events.js, which requires this one, so importing it back would be a cycle (the
  // same reason loadHysteresisEnabled above is a local copy). `idleVerdict(target)` is the status
  // verdict the idle gate refused on, exposed to callers that need to NAME the reason.
  const stallIdleMs = Number.isFinite(Number(deps.stallIdleMs)) && Number(deps.stallIdleMs) > 0
    ? Number(deps.stallIdleMs) : null;
  const idleVerdictReader = typeof deps.idleVerdict === 'function' ? deps.idleVerdict : null;

  /** the target's status verdict (`{status, reason}`) or null — never throws (a reader may fault). */
  function readIdleVerdict(target) {
    if (!idleVerdictReader) return null;
    try {
      const verdict = idleVerdictReader(String(target));
      return verdict && typeof verdict === 'object' ? verdict : null;
    } catch {
      // expected: a faulty verdict reader is "no verdict" — the notice then reads `unknown`
      return null;
    }
  }

  /** waking is flag-gated; a caller may pin the switch instead of the process env (tests). */
  function laneWakeEnabled() {
    return laneWakePinned === null ? laneWakeFlagOn() : laneWakePinned;
  }

  /** this target's lane ({ticketId, programId, slug, emSessionId}) or null — never throws. */
  function laneForTarget(target) {
    if (!laneOf) return null;
    try {
      const lane = laneOf(String(target));
      return lane && lane.ticketId ? lane : null;
    } catch {
      // expected: an unreadable program store leaves the target not-a-lane — today's path
      return null;
    }
  }

  /** the runtime record classified (`{state, parked_at, park_reason}`) or null — never throws. */
  function laneStateFor(target) {
    if (!laneLiveness) return null;
    try {
      const liveness = laneLiveness(String(target));
      return liveness && typeof liveness.state === 'string' ? liveness : null;
    } catch {
      // expected: an unreadable runtime map leaves the lane unclassified — the alive check owns it
      return null;
    }
  }

  /**
   * parked-ask (A): the second wake SUBJECT — a target that is NOT a program lane but has an ask/reply
   * row waiting on it is woken by the same machinery. Returns `{wakeKey: 'session:' + target}` when ANY
   * of `events` is a `session.ask`/`session.reply`, else null; the key namespaces the wake bound so a
   * session's ask budget can never be spent by a lane's (or the reverse). The wake subject's SHAPE is
   * all `livenessFor` and the bound read — a lane reaches them as itself, an ask through this object.
   * PURE — the caller decides whether the target is remote (a remote target is never woken here).
   */
  function askWakeFor(target, events) {
    const list = Array.isArray(events) ? events : [];
    const wanted = list.some((event) => event
      && (event.kind === 'session.ask' || event.kind === 'session.reply'));
    return wanted ? { wakeKey: `session:${String(target)}` } : null;
  }

  /**
   * /the gate, evaluated for a wake SUBJECT (the target's own lane, or the askWake object above):
   * the drain wakes one only when the flag is on AND a wake primitive is wired, and reads the runtime
 * record only then.
   */
  function livenessFor(target, subject) {
    // Either wake primitive arms the branch — a host that wired only the DETAILED one (the
    // one this file prefers) must not silently disable lane waking.
    return laneWakeEnabled() && subject && (wakeSession || wakeSessionDetailed) ? laneStateFor(target) : null;
  }

  /**
   * the word for a LOCAL `target_gone`. The status is what the wiring's own liveness reader saw;
   * `exited`/`closed` are named when it saw them, and everything else — no session in the map, or a
   * record that is there but is not a runnable session (a parked/deferred placeholder, which is
   * exactly the flag-off path) — is `not_in_map`, word for "the map has no session under this
   * id".
   */
  function goneReasonFor(target) {
    let status = null;
    if (sessionStatus) {
      try {
        const value = sessionStatus(String(target));
        status = value === undefined || value === null ? null : String(value);
      } catch {
        status = null; // expected: an unreadable session map reads as "no session there" — `not_in_map`
      }
    }
    if (status === 'exited') return GONE_EXITED;
    if (status === 'closed') return GONE_CLOSED;
    return GONE_NOT_IN_MAP;
  }

  // bound, per WAKE KEY, in memory (see LANE_WAKE_MAX). A lane's key is its ticket id; an ask
  // target's is `session:<target>` (see askWakeFor) — one map, one window, one limit, two namespaces.
  // `laneWakesLeft` also prunes the window, so the map cannot grow past the subjects woken in the hour.
  const laneWakeStamps = new Map();

  function laneWakesLeft(wakeKey, at) {
    const key = String(wakeKey);
    const stamps = (laneWakeStamps.get(key) || []).filter((stamp) => at - stamp < LANE_WAKE_WINDOW_MS);
    laneWakeStamps.set(key, stamps);
    return LANE_WAKE_MAX - stamps.length;
  }

  function spendLaneWake(wakeKey, at) {
    const key = String(wakeKey);
    const stamps = laneWakeStamps.get(key) || [];
    stamps.push(at);
    laneWakeStamps.set(key, stamps);
  }

  /**
   * the wake primitive, with a throw counted as "did not wake" (the row stays pending).
   *
   * The DETAILED form is preferred when the host wired one. It answers the
   * same boolean plus the reason (`resume_blocked` + the block, `threw`, ...), which is what lets the
   * drain below tell "asleep" from "quarantined" instead of burning its wake budget on a session that
   * cannot start. The boolean `wakeSession` is the fallback, byte for byte today's behaviour.
   */
  async function wakeLaneVerdict(target) {
    try {
      if (wakeSessionDetailed) {
        const verdict = await wakeSessionDetailed(String(target), { source: 'program-event' });
        return verdict && typeof verdict === 'object' ? verdict : { ok: false, reason: 'restore_refused' };
      }
      return { ok: (await wakeSession(String(target), { source: 'program-event' })) === true };
    } catch (error) {
      // REPORT: a wake that threw is a failed wake, not a terminal verdict — the row re-queues with the
      // existing backoff and bound still terminates the retries.
      console.error('[program-events] lane wake failed:', (error && error.message) || error);
      return { ok: false, reason: 'threw' };
    }
  }

  /** boolean spelling, unchanged for every caller that only wants the verdict's `.ok`. */
  async function wakeLane(target) {
    return (await wakeLaneVerdict(target)).ok === true;
  }

  /**
   * May this batch resume a parked/stopped session? rule is
   * "no RIDE or DROP fact ever resumes a stopped or parked session — only PUSH facts may call
   * wakeSession", so the answer is yes exactly when at least one row of the batch is a push fact.
   *
   * The router's own door already keeps ride rows out of the ordinary claim (they are written
   * RIDE_HOLD_MS out, and a ride-only batch the drain ever claims is settled terminal before this
   * branch — lib/program/events.js#settleExpiredRides), so this is the SECOND line: a fact that
   * reaches here in a ride-only batch is held, never woken for, whatever brought it.
   *
   * With CTM_WAKE_BUDGET=0 no fact is a ride one (the door writes every row as a push), so this is
   * always true and the flag-off wake behaviour is exactly today's.
   */
  function mayWakeFor(events) {
    if (!wakeBudgetEnabled(deps.env)) return true;
    return (Array.isArray(events) ? events : []).some((event) => verdictFor(event.kind, event.payload) !== 'ride');
  }

  // Is the report just written a REPLY?
  // The lane's two newest reports (newest first — the one just written is [0], recordReport ran before
  // this producer); the reply edge is a DELIVERED `lane.message` to the lane's session in
  // (previous report's at, this report's at], or (lane.createdAt, this report's at] on the first
  // report. Derived from rows already stored — no column, no correlation id the TL must echo.
  function isReplyReport(lane, programId) {
    if (!lane || !lane.ctmSessionId || !programId) return false;
    const [current, previous] = latestReports(ctx.handle(), lane.ticketId, 2);
    if (!current) return false;
    const toMs = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
    const untilMs = toMs(current.at);
    const sinceMs = previous ? toMs(previous.at) : toMs(lane.createdAt);
    if (untilMs === null || sinceMs === null) return false;
    const delivered = laneMessageDeliveredBetween(ctx.handle(), {
      programId, targetCtmSessionId: lane.ctmSessionId, sinceMs, untilMs,
    });
    // a DELIVERED `lane.message` to this lane is proof it is reachable — the one
    // successful-delivery observation lane-wake.js makes (the drain's own submit success is
    // lib/program/events.js's) — so the lane's unreachable episode ends here and the NEXT loss earns a
    // fresh notice. Read-only for every caller: the return value is unchanged.
    if (delivered === true && loadHysteresisEnabled()) clearLaneGoneEpisode(lane.ticketId);
    return delivered;
  }

  /**
   * notices, accumulated per LANE per tick and queued once at the end, so a lane that lost rows to
   * two settle sites in one tick still sends the EM ONE line — listing every id it lost. Keyed by ticket
   * id; the ids are deduped and sorted so the payload is stable. Per TICK, not per router: the drain
   * calls this at the top of every tick and flushes it once at the end.
   *
   * The DELIVERY-STUCK accumulator rides the same object (a second map, a second episode set) so the
   * drain needs no extra flush site of its own: `flushLaneGone` queues both, each in its own episode.
   */
  function beginGoneNotices() {
    const laneGone = new Map();
    const laneStuck = new Map();

    function noteLaneGone(lane, reason, events) {
      if (!lane || !lane.ticketId) return;
      const entry = laneGone.get(String(lane.ticketId)) || { lane, reason, ids: [] };
      entry.reason = reason; // the newest verdict for the tick wins; the id list only grows
      for (const event of events) entry.ids.push(event.id);
      laneGone.set(String(lane.ticketId), entry);
    }

    /**
     * The lane is NOT gone — it is undeliverable, and has been for longer than the watchdog's own
     * settle bound. Accumulated here (per lane, per tick) and queued once by flushLaneGone, so a lane
     * held by two ticks' worth of rows is still ONE notice per episode. A no-op when the bound was not
     * wired, the target is not a lane, or the OLDEST held row is younger than the bound.
     */
    function noteLaneStuck(lane, target, events) {
      if (stallIdleMs === null || !lane || !lane.ticketId) return;
      const rows = Array.isArray(events) ? events : [];
      let oldestMs = null;
      for (const row of rows) {
        const at = Number(row && row.createdAtMs);
        if (Number.isFinite(at) && at > 0 && (oldestMs === null || at < oldestMs)) oldestMs = at;
      }
      // The bound is on the OLDEST held row: a lane whose newest message is fresh has not been stuck.
      if (oldestMs === null || ctx.nowMs() - oldestMs < stallIdleMs) return;
      const key = String(lane.ticketId);
      const entry = laneStuck.get(key) || { lane, target, oldestMs, verdict: null, ids: [] };
      if (oldestMs < entry.oldestMs) entry.oldestMs = oldestMs;
      const verdict = readIdleVerdict(target);
      if (verdict) entry.verdict = verdict; // a reader fault never erases a verdict already named this tick
      for (const row of rows) entry.ids.push(row.id);
      laneStuck.set(key, entry);
    }

    /** ONE `lane.unreachable` row per lane per episode, with `reason: 'delivery_stuck'`. */
    async function flushLaneStuck(hysteresis) {
      for (const entry of laneStuck.values()) {
        const ticketId = String(entry.lane.ticketId);
        if (hysteresis && laneStuckEpisode.has(ticketId)) continue;
        const verdict = entry.verdict || {};
        try {
          await ctx.enqueue({
            programId: entry.lane.programId,
            target: entry.lane.emSessionId,
            kind: 'lane.unreachable',
            payload: {
              ticket_id: entry.lane.ticketId,
              slug: entry.lane.slug,
              reason: 'delivery_stuck',
              held_count: entry.ids.length,
              oldest_created_at: new Date(entry.oldestMs).toISOString(),
              verdict: {
                status: verdict.status === undefined || verdict.status === null ? 'unknown' : String(verdict.status),
                reason: verdict.reason === undefined || verdict.reason === null ? 'unknown' : String(verdict.reason),
              },
              event_ids: [...new Set(entry.ids)].sort((a, b) => a - b),
            },
          });
          if (hysteresis) laneStuckEpisode.add(ticketId);
        } catch (error) {
          // REPORT: the rows are still pending and carry their own hold code; a notice that could not be
          // queued is logged rather than allowed to fail the tick (and the rows are on disk to read).
          console.error('[program-events] lane.unreachable delivery-stuck notice failed:', (error && error.message) || error);
        }
      }
    }

    async function flushLaneGone() {
      // ONE notice per lane per EPISODE, not per tick — the set is what an episode
      // is (see laneGoneEpisode). The mark is written only for a notice that actually queued, so a
      // refused enqueue is retried on the next tick rather than swallowed for the whole episode.
      const hysteresis = loadHysteresisEnabled();
      for (const { lane, reason, ids } of laneGone.values()) {
        const ticketId = String(lane.ticketId);
        if (hysteresis && laneGoneEpisode.has(ticketId)) continue;
        try {
          await ctx.enqueue({
            programId: lane.programId,
            target: lane.emSessionId,
            kind: 'lane.unreachable',
            payload: {
              ticket_id: lane.ticketId,
              slug: lane.slug,
              reason,
              event_ids: [...new Set(ids)].sort((a, b) => a - b),
            },
          });
          if (hysteresis) laneGoneEpisode.add(ticketId);
        } catch (error) {
          // REPORT: the rows are already terminal and carry their own reason; a notice that could not be
          // queued is logged rather than allowed to fail the tick (and the row is still on disk to read).
          console.error('[program-events] lane.unreachable notice failed:', (error && error.message) || error);
        }
      }
      await flushLaneStuck(hysteresis);
    }

    return { noteLaneGone, noteLaneStuck, flushLaneGone };
  }

  /**
   * The drain's WAKE branch (lane-resume and parked-ask), lifted out of
   * lib/program/events.js#createEventRouter>drainOnce for its function-size budget. Behaviour is the
   * drain's, verbatim. The subject is the target's lane, or (local targets only) the ask/reply wake
   * subject. When the target is parked/deferred: past bound the rows settle `target_gone`
   * (LANE_WAKE_EXHAUSTED), the lane's EM and any asker are told, and the answer is 'gone'; otherwise one
   * wake is spent and the rows are held (`waking` / `wake_failed`) — 'held'. Any other target: null.
   *
   * A parked/deferred target is resumed by a PUSH fact only. A batch
   * with no push row (`mayWakeFor`) is held under RIDE_HELD without spending a wake, so a ride fact can
   * never resume a stopped session. With CTM_WAKE_BUDGET=0 every fact is a push one and this branch is
   * never taken — the wake behaviour is exactly today's.
   */
  async function wakeIfParked(args) {
    const { target, lane, remote, events } = args;
    // The incident this guards: a `[CTM takeover]` handoff row was
    // claimed while the lead's model switch had the session OUT of the live map and settled `target_gone`
    // / `not_in_map` with ZERO attempts, so the relaunched lead never got it. "Relaunching" is NOT
    // "gone": the session comes back under the SAME ctm session id, so hold its rows PENDING under this
    // code until the switch commits or fails (the reader then answers false and the existing rules
    // deliver or settle them).
    //
    // ONLY while the session is ALSO out of the map. hasPendingSwitch is true in `queued` and
    // `awaiting_turn` too, and in `awaiting_turn` the session is ALIVE — "restarted; the model is
    // confirmed on the NEXT turn" (lib/lead-model-switch/parts/02-create-lead.js). An idle relaunched
    // lead whose next turn would be triggered by the very message we held would DEADLOCK: the switch
    // never confirms because the turn never starts, and the row is never delivered. So the switch alone
    // is not enough — require `sessionAlive(...) === false` too. LOCAL only; checked BEFORE the
    // parked/lane logic, so it applies to ANY local target, lane or not.
    if (!remote && typeof args.sessionAlive === 'function' && args.sessionAlive(String(target)) === false
      && leadSwitchPending && leadSwitchPending(String(target)) === true) {
      await args.settlePending(events, 'lead_relaunching');
      return 'held';
    }
    const subject = lane || (remote ? null : askWakeFor(target, events));
    const liveness = livenessFor(target, subject);
    if (!liveness || (liveness.state !== 'parked' && liveness.state !== 'deferred')) return null;
    if (!mayWakeFor(events)) {
      await args.settlePending(events, RIDE_HELD);
      return 'held';
    }
    const wakeKey = lane ? lane.ticketId : subject.wakeKey;
    const at = ctx.nowMs();
    if (laneWakesLeft(wakeKey, at) <= 0) {
      // the bound is spent — stop holding the rows; tell the EM (a lane) and the ASKER (an ask).
      await args.settleTerminal(events, 'target_gone', LANE_WAKE_EXHAUSTED);
      args.noteLaneGone(lane, LANE_WAKE_EXHAUSTED, events);
      await args.noteAskUnreachable(events, LANE_WAKE_EXHAUSTED, target);
      return 'gone';
    }
    spendLaneWake(wakeKey, at);
    const woke = await wakeLaneVerdict(target);
    // A QUARANTINED target (`resume_blocked`) cannot be started by waking it
    // again, so the rows settle terminal ONCE with the code and no further wake is spent on this lane —
    // the notice names the code, so the EM reads why instead of retrying. One wake was spent above: the
    // wake itself is the probe that produced the verdict.
    if (!woke.ok && woke.reason === 'resume_blocked') {
      const blockedReason = `resume_blocked:${String((woke.block && woke.block.code) || '')}`;
      await args.settleTerminal(events, 'target_gone', blockedReason);
      args.noteLaneGone(lane, blockedReason, events);
      await args.noteAskUnreachable(events, blockedReason, target);
      return 'gone';
    }
    // nothing is typed into a target that is not running yet; the NEXT tick either delivers through
    // the idle gate or spends the next wake.
    await args.settlePending(events, woke.ok ? 'waking' : 'wake_failed');
    return 'held';
  }

  /**
   * A LANDING attention is raised for a live session (the sweep
   * gates it) but liveness can change between the raise (a 2 s tick) and this drain, and the wake branch
   * below would otherwise WAKE a parked lane for a row nobody is waiting to act on. This is the
   * drain-side half of: the landing rows are settled terminally BEFORE the wake, and the rest of
   * the tick sees only the rows that keep today's behaviour.
   *
   * A row is a landing row when its kind is `attention` and its payload's `source` is `landing` (the
   * shape `withPayload` produces — see lib/program/attention.js#buildAttention). The target is not live
   * when its runtime record says `parked`/`deferred`/`absent`, or when the platform's own `sessionAlive`
   * answers a literal false; an absent/unreadable lane state and a `null` verdict (a remote target's
   * answer) settle nothing.
   *
   * PURE apart from `settleTerminal`: no wake is spent, nothing is counted, and the caller keeps the
   * returned rows.
   *
   * @param {{target:string, events:Array<object>, settleTerminal:Function, sessionAlive:Function|null,
   *   remote?:boolean}} args
   * @returns {Promise<Array<object>>} the rows the caller should keep processing (landing rows for a
   *   non-live target are gone from it)
   */
  async function settleLandingNotLive({ target, events, settleTerminal, sessionAlive = null, remote = false }) {
    const rows = Array.isArray(events) ? events : [];
    // A remote target's own machine drains its rows (the same reason wakeIfParked never wakes one).
    if (remote) return rows;
    const landing = rows.filter((event) => event
      && event.kind === 'attention' && event.payload && event.payload.source === 'landing');
    if (!landing.length) return rows;
    const record = laneStateFor(target);
    const state = record ? record.state : null;
    const parkedOrDeferred = state === 'parked' || state === 'deferred' || state === 'absent';
    let alive = null;
    if (typeof sessionAlive === 'function') {
      try {
        const verdict = sessionAlive(String(target));
        alive = verdict === undefined ? null : verdict;
      } catch {
        // expected: an unreadable session map is not proof of death (own posture) — the lane
        // state above is then the only verdict, exactly as it is for a target the platform never knew
        alive = null;
      }
    }
    if (!parkedOrDeferred && alive !== false) return rows;
    await settleTerminal(landing, 'target_gone', LANDING_NOT_LIVE);
    const goneIds = new Set(landing.map((event) => event.id));
    return rows.filter((event) => !goneIds.has(event.id));
  }

  return {
    laneWakeEnabled, laneForTarget, askWakeFor, laneStateFor, livenessFor, goneReasonFor,
    laneWakesLeft, spendLaneWake, wakeLane, wakeLaneVerdict, wakeIfParked, isReplyReport, beginGoneNotices,
    settleLandingNotLive,
    // the status verdict behind a busy hold, so a caller that must NAME the reason (the lane-message
    // door's `lead_status`, the delivery-stuck notice) reads the SAME verdict the idle gate refused on.
    readIdleVerdict,
  };
}

module.exports = {
  createLaneWake, LANE_WAKE_MAX, LANE_WAKE_WINDOW_MS, LANE_WAKE_EXHAUSTED,
  // the episode half the resume handler (lib/program/program-ops.js#laneResume) calls.
  clearLaneGoneEpisode, loadHysteresisEnabled,
};
