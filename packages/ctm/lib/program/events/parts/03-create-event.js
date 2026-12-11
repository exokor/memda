'use strict';
const S = require('../state');
const stageBefore = require('./01-stage-before');
const isCurrent = require('./02-is-current');
// The `lane.landing` sweep. It lives in
// its own module (not here) because this file's `createEventRouter` is already at the function-size
// ratchet's 200 own-line cap — the repo's own remedy is to extract helpers, not to raise a ceiling
// Built from this router's own deps at tick time, below.
const laneLandingSweep = require('../../lane-landing-sweep');
// The EM-owed-wait predicate, required directly like `laneLandingSweep` above (this file
// requires its collaborators itself; it holds no `S.*` registration of its own).
const emOwed = require('../../em-owed-wait');
// Name this tick's interval (`timer:program-events-drain`) for the stall watchdog.
const { perfTrackerSingleton } = require('../../../perf-tracker-singleton');
// The boot-restore
// window — while the boot's restore head has not finished, "not in the map" is a RETRY, never a
// terminal `target_gone` (a lane message can otherwise settle gone moments before the session host
// adopts the lane's session). The state itself lives in lib/boot-restore-state.js.
const bootRestore = require('../../../boot-restore-state');
const RIDE_HOLD_MS = 86_400_000;

// The reason word, named once: the code a row held over the boot window carries, so an EM or a
// later reader can tell "held because the map was still filling" from every other hold.
const BOOT_RESTORE_PENDING = 'boot_restore_pending';

/**
 * Settle ONE target's claimed rows after the LOCAL liveness reader
 * answered `false`. Lifted out of `drainOnce` for its function-size budget (the same reason
 * `ownerGateVerdict` and `settleSuppressedDelivery` above are module-level); behaviour is the
 * drain's, plus the boot-window guard.
 *
 * The boot window is a retry, not a verdict: while `bootRestore.bootRestoreSettled()` is false the
 * rows are held `pending` under `BOOT_RESTORE_PENDING` and counted into `summary.pending`, so they
 * are delivered once the target appears on a later tick. Once the window closes (the restore head
 * reported done, or BOOT_RESTORE_SETTLE_MAX_MS elapsed) the verdict is exactly today's: terminal
 * `target_gone` under the reason the liveness reader saw (`lib/program/events-wiring.js`
 * answers `null` for a remote target, so this path is never reached for one), the program lane's EM
 * told once, and an undeliverable `session.ask`'s asker told. Settling
 * behaviour outside the window is unchanged.
 *
 * @param {{target:string, events:Array<object>, lane:object|null, summary:object,
 *   reasonOf:Function, settleTerminal:Function, settlePending:Function, noteLaneGone:Function,
 *   noteAskUnreachable:Function}} args
 * @returns {Promise<void>} the caller `continue`s in every case.
 */
async function settleTargetNotInMap({
  target, events, lane, summary, reasonOf, settleTerminal, settlePending, noteLaneGone, noteAskUnreachable,
}) {
  if (!bootRestore.bootRestoreSettled()) {
    await settlePending(events, BOOT_RESTORE_PENDING);
    summary.pending += events.length;
    return;
  }
  const reason = reasonOf(target);
  await settleTerminal(events, 'target_gone', reason);
  noteLaneGone(lane, reason, events);
  await noteAskUnreachable(events, reason, target);
  summary.gone += events.length;
}

/**
 * Build this router's `lane.landing` sweep from the router's own deps. A
 * module-level helper (not a closure inside `createEventRouter`) because that factory is at its
 * function-size cap and may hold no more of its own lines. The two READERS come from the router's
 * injected deps — lib/program/events-wiring.js wires them — and the flag is read at call time
 * from the same `deps.env` the rest of the router uses.
 */
function buildLaneLandingSweep({ S, handle, enqueue, emTargetFor, readLandingJob, deps }) {
  return laneLandingSweep.createLaneLandingSweep({
    S, handle, enqueue, emTargetFor, readLandingJob,
    laneLandingView: deps.laneLandingView, landedFiles: deps.landedFiles, env: deps.env,
  });
}

/**
 * The owner gate and its transport
 * rule, extracted to module scope so `drainOnce` stays inside the function-size ratchet's budget (the
 * same reason `buildLaneLandingSweep` above is here). `user_driving` is a TYPING rule: it exists to
 * stop CTM typing over the owner's unsent draft, so when `deps.draftDeliverable(target)` proves the
 * delivery will go through the target's LIVE inbox watcher — which shows a system notice and splices no
 * draft — the batch is NOT held. It is returned with `noTyping:true` and the submit path is forbidden
 * from typing (a submit that cannot reach the inbox returns `{ok:false, code:'user_driving'}` and
 * the row re-queues). `owner_hold` still holds EVERY transport, and a REMOTE target is
 * never gated here (the member machine owns its own input path). `hold:true` means the batch was
 * settled `pending` and the caller must `continue`.
 *
 * @returns {Promise<{hold:boolean, noTyping:boolean}>}
 */
async function ownerGateVerdict({ deps, target, remote, events, settlePending, summary }) {
  if (remote) return { hold: false, noTyping: false };
  const ownerGate = isCurrent.ownerDeliveryGate(deps, target);
  if (!ownerGate) return { hold: false, noTyping: false };
  if (ownerGate === 'user_driving' && typeof deps.draftDeliverable === 'function' && await deps.draftDeliverable(target)) {
    return { hold: false, noTyping: true }; // The inbox transport types nothing, so it is not held
  }
  await settlePending(events, ownerGate);
  if (ownerGate === 'owner_hold' && typeof deps.noteOwnerHeld === 'function') deps.noteOwnerHeld(target, events.length);
  summary.pending += events.length;
  return { hold: true, noTyping: false };
}


/**
 * The delivery `composeDelivery` rendered to NO text — every row was
 * suppressed by buildPrompt (an unchanged quiet `program.ledger` row, or one superseded by a newer row of
 * the same program). No submit happens; the claimed rows are still settled `delivered` (never left
 * pending, never redelivered) and `'delivered'` is returned, so the drain's own `summary[outcome]` and
 * overflow lines carry them exactly as the rendered path does. Module-level so neither `createEventRouter`
 * nor `drainOnce` grows past its frozen size budget.
 * @param {Function} settleTerminal the router's own (events, state, reason) settler
 * @param {Array<object>} included the claimed rows the suppressed prompt rendered nothing for
 * @returns {Promise<'delivered'>}
 */
async function settleSuppressedDelivery(settleTerminal, included) {
  await settleTerminal(included, 'delivered');
  return 'delivered';
}

/**
 * A target that is mid-turn: hold its rows under the busy code (the existing backoff re-queues them)
 * and, for a program lane whose lead has been unreadable past the watchdog's own settle bound, let the
 * EM know once per episode. Module-level so neither `createEventRouter` nor `drainOnce` grows past its
 * frozen size budget; the bound, the verdict read and the episode dedupe all live in
 * lib/program/lane-wake.js#noteLaneStuck, so `noteLaneStuck` is a no-op for a non-lane target, for a
 * host that wired no bound, and for a hold younger than the bound.
 *
 * @param {{target:string, lane:object|null, events:Array<object>, noteLaneStuck:Function,
 *   settlePending:Function, summary:object}} args
 * @returns {Promise<void>} the caller `continue`s.
 */
async function holdBusyTarget({ target, lane, events, noteLaneStuck, settlePending, summary }) {
  await settlePending(events, 'target_busy');
  noteLaneStuck(lane, target, events);
  summary.pending += events.length;
}

function createEventRouter(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : (deps.store && deps.store.mutate);
  if (typeof store !== 'function') throw new TypeError('program/events: deps.store (op, args) is required');
  if (deps.db === undefined || deps.db === null) throw new TypeError('program/events: deps.db is required');
  const submit = typeof deps.submit === 'function' ? deps.submit : null;
  const readLandingJob = typeof deps.readLandingJob === 'function' ? deps.readLandingJob : null;
  const sessionAlive = typeof deps.sessionAlive === 'function' ? deps.sessionAlive : null;
  const isIdle = typeof deps.isIdle === 'function' ? deps.isIdle : null;
  const noteLaneApproval = typeof deps.noteLaneApproval === 'function' ? deps.noteLaneApproval : null;
  // The grant reader the DRAIN uses to render a `grant.issued` line. Injected
  // (lib/program/events-wiring.js wires the production one) so this module keeps no store or api
  // import of its own; without one, a grant line renders "not found, do not act".
  const readGrant = typeof deps.readGrant === 'function' ? deps.readGrant : null;
  // The session-ask sweep, run once per drain tick. Optional — a caller that never
  // wires one (every test that only exercises program events) ticks exactly as it did before.
  const sweepAsks = typeof deps.sweepAsks === 'function' ? deps.sweepAsks : null;
  // The cross-machine readers. All optional — a router wired with none of
  // them treats every target as local, which is today's behaviour exactly (the flag-off path).
  const machineOf = typeof deps.machineOf === 'function' ? deps.machineOf : null;
  const sendToMachine = typeof deps.sendToMachine === 'function' ? deps.sendToMachine : null;
  const selfInstanceId = typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId : null;
  const sessionTitle = typeof deps.sessionTitle === 'function' ? deps.sessionTitle : null;

  function handle() {
    return typeof deps.db === 'function' ? deps.db() : deps.db;
  }

  // The ruling delta collaborator. An injected one wins (a test, or a caller that already
  // holds one); otherwise it is built over the same store/handle/clock, which is all it needs.
  const rulings = deps.rulings && typeof deps.rulings.rulingsDelta === 'function'
    ? deps.rulings
    : S.createRulings({ store, db: deps.db, now: () => nowMs() });
  const { readRuling, programLabelOf, machineName } = isCurrent.referenceReaders(deps, rulings);

  function nowMs() {
    if (typeof deps.now !== 'function') return Date.now();
    const value = deps.now();
    if (value instanceof Date) return value.getTime();
    return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
  }

  async function enqueue({ programId, target, kind, payload }) {
    if (!S.EVENT_KINDS.includes(kind)) throw new TypeError(`program/events: unknown event kind ${kind}`);
    if (!programId || !target) return null;
    const at = nowMs();
    const verdict = S.wakeBudgetEnabled(deps.env) ? S.verdictFor(kind, payload) : 'push';
    if (verdict === 'drop') return null;
    const result = await store('programEventEnqueue', {
      programId, targetCtmSessionId: target, kind,
      payloadJson: JSON.stringify(payload === undefined ? {} : payload),
      nextRetryAtMs: verdict === 'ride' ? at + RIDE_HOLD_MS : at, createdAtMs: at,
    });
    return result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
  }

  function emTargetFor(programId) {
    return stageBefore.activeEmTarget(programId ? S.getProgram(handle(), programId) : null);
  }

  const laneWake = S.createLaneWake({ deps, nowMs, handle, enqueue }); // lane readers, the wake bound, the notices
  const askUndeliverable = S.createAskUndeliverable({ store, enqueue, nowMs: () => nowMs(), sessionTitle, readAsk: (askId) => isCurrent.readAskForNotice(store, askId) }); // a remote asker's notice routes home

  // --- producers ---------------------------------------------------------------------------------

  /**
   * The TL-report producer. `before`/`after` are computeLaneStage results (lib/program/
   * stage.js) — the caller reads the lane before the write and recordReport returns the stage after.
   * The EM is also woken when the report ANSWERS a message the EM sent since the
   * lane's previous report — same `lane.stage` kind, one event per report even when both apply.
   * @returns {Promise<number[]>} the enqueued event ids ([] when the report neither moved the stage
   *   somewhere new nor answered a delivered lane.message)
   */
  async function onReport({ programId, ticketId, before = null, after = null, report = null }) {
    const lane = ticketId ? S.getLane(handle(), ticketId) : null;
    // A report that moves the lane onto an EM-owed `waiting` is a PUSH the registry reviews
    // as `lane.stage:em_owed/<kind>`; otherwise `stageChangeEvent` decides exactly as before. The
    // predicate is ONE shared reading (lib/program/em-owed-wait.js), so the push, the ledger and the Stop
    // hook can never disagree about which wait is the EM's.
    const owed = emOwed.emOwedStageChange({
      before, after, lane,
      reports: ticketId ? S.latestReports(handle(), ticketId, 20) : [],
      workerParentOf: typeof deps.workerParentOf === 'function' ? deps.workerParentOf : null,
      env: deps.env,
    });
    const change = owed || S.stageChangeEvent(before, after);
    const resolvedProgramId = programId || (lane ? lane.programId : null);
    const reply = laneWake.isReplyReport(lane, resolvedProgramId);
    if (!change && !reply) return []; // Neither a stage change nor a reply — nothing to route
    const em = emTargetFor(resolvedProgramId);
    if (!em || !after || !after.stage) return [];
    const reason = change ? change.reason : `reply/${(report && report.state) || after.stage}`;
    const id = await enqueue({
      programId: resolvedProgramId,
      target: em.target,
      kind: 'lane.stage',
      payload: {
        ticket_id: ticketId || null,
        slug: lane ? lane.slug : null,
        stage: after.stage,
        action: after.action || null,
        reason,
        reply: reply === true,
        waiting_on: after.waiting_on || null,
        ...(change && change.em_owed ? { em_owed: change.em_owed } : {}), // the wait's kind + since (a reply-only report has no change at all)
        report: report && typeof report === 'object'
          ? { state: report.state || null, summary: report.summary || null, question: report.question || null }
          : null,
      },
    });
    return id === null ? [] : [id];
  }

  /**
   * One `ruling.changed` to the EM and to every LIVE lane session (called once per
   * program for a global ruling). `scope`/`text`/`revoked` are optional and only widen the payload:
   * a caller that passes none writes exactly the row this producer wrote before.
   * Adds the ruling's provenance through `withRulingProvenance` above.
   */
  async function onRulingChanged(args = {}) {
    const { programId, rulingId, version, scope = null, text = null, revoked = false } = args;
    const em = emTargetFor(programId);
    if (!em) return [];
    const targets = [];
    if (em.target) targets.push(em.target);
    // While the quiet-lanes switch is ON (the
    // source default) the lane list is empty, so the EM — which must see every ruling — is the ONLY
    // target. A lane still gets a program-scope ruling from the delta: the hook notice on its next
    // tool call (lib/api/ingress.js:346-375) and the prefix on its next delivery (composeDelivery).
    // `CTM_PROGRAM_RULINGS_QUIET_LANES=0` restores the per-lane fan-out exactly as it was.
    const lanes = isCurrent.rulingsQuietLanes(deps.env) ? [] : S.listLanes(handle(), programId);
    for (const lane of lanes) {
      // A fan-out walks LIVE lanes only — an ended lane's session is not a target of anything.
      if (lane.ended) continue;
      if (!lane.ctmSessionId) continue;
      if (sessionAlive && !sessionAlive(lane.ctmSessionId)) continue;
      targets.push(lane.ctmSessionId);
    }
    const unique = Array.from(new Set(targets));
    const payload = isCurrent.withRulingProvenance({ ruling_id: rulingId || null, version: Number(version) || 0 }, args);
    if (scope) payload.scope = String(scope);
    if (text) payload.text_verbatim = String(text);
    if (revoked) payload.revoked = true;
    // Sequential (never Promise.all): one row per target, in the target order the caller sees.
    const ids = [];
    for (const target of unique) {
      const id = await enqueue({ programId, target, kind: 'ruling.changed', payload });
      if (id !== null) ids.push(id);
    }
    return ids;
  }

  /**
   * An ACTIVE owner grant becomes ONE `grant.issued` to the GRANTEE lane —
   * never the EM, never another lane. The payload carries the grant id ALONE: the prompt text is
   * rendered by CTM at drain time from the row (see `grantLine`), so this producer (called once per
   * state transition by lib/api/programs.js) can never carry approval-shaped caller text.
   * @returns {Promise<number[]>} the enqueued event ids ([] when the program/grantee/grant is missing)
   */
  async function onGrantIssued({ programId, grantId, granteeSessionId }) {
    if (!programId || !grantId || !granteeSessionId) return [];
    const id = await enqueue({
      programId,
      target: String(granteeSessionId),
      kind: 'grant.issued',
      payload: { grant_id: String(grantId) },
    });
    return id === null ? [] : [id];
  }

  /** One `watchdog.alert` to the EM. Reached from the watchdog tick; this producer only enqueues. */
  async function onWatchdogAlert({ programId, alert }) {
    // THE RETIREMENT. The ledger tick replaces five scattered RIDE alerts — `stall`, `wait_resolved_no_report`,
    // `idle_done`, `unacted_lane_message`, `lane_ready_open` — with ONE per-program ledger tick, and
    // moves those five to `drop`: no row at all. The definition of `drop` is "the producer stops
    // sending it", so the check sits on THIS producer's door, beside the alert it retires — the one place
    // every one of the five is raised from (lib/program/watchdog.js#sendAlert and
    // lib/program/watchdog-lane-steps.js call this method and nothing else), and a fact this router does
    // not itself produce keeps whatever verdict the registry gives it. The ledger recomputes the same
    // facts from rows, so nothing is lost: the tick is the single observable record, which is
    // exactly what makes stall response measurable.
    //
    // The switch is lib/program/progress-ledger-flag.js#progressLedgerEnabled — ON in source — read with
    // this router's own env, so with CTM_PROGRAM_LEDGER=0 all five keep their reviewed RIDE verdict and
    // this door behaves byte-for-byte as it did before.
    if (S.progressLedgerEnabled(deps.env) && S.isRetiredAlertFact('watchdog.alert', alert)) return [];
    const em = emTargetFor(programId);
    if (!em) return [];
    const id = await enqueue({ programId, target: em.target, kind: 'watchdog.alert', payload: alert || {} });
    return id === null ? [] : [id];
  }

  /** True when a `landing.settled` row for this (target, job) already exists — any state. */
  function hasLandingEvent(target, jobId) {
    let rows;
    try {
      rows = handle().prepare(
        "SELECT payload_json FROM program_events WHERE target_ctm_session_id = ? AND kind = 'landing.settled'",
      ).all(String(target));
    } catch {
      /* expected: the program tables do not exist yet (a database that never ran a program) —
         nothing can have been settled, so nothing is deduped away */
      return false;
    }
    return rows.some((row) => {
      try {
        const payload = JSON.parse(String(row.payload_json == null ? '' : row.payload_json));
        return payload && String(payload.job_id || '') === String(jobId);
      } catch {
        /* expected: a hand-edited payload_json dedupes nothing rather than crashing the sweep */
        return false;
      }
    });
  }

  // The attention door — raise once per id, ask whether it is present,
  // and read what can still escalate. Its three implementations live in
  // lib/program/attention-sweeps.js#createAttentionStore.
  const attentionStore = S.createAttentionStore({ handle, enqueue });

  /**
   * Level-triggered: read the landing job every lane waits on and enqueue exactly ONE
   * `landing.settled` per (lane, job_id) once it is terminal — a second sweep adds none. The
   * existing submitter rewake (lib/landing/rewake-watch.js) is untouched and unaware of this.
   * @returns {Promise<number[]>} the enqueued event ids
   */
  async function sweepLandingSettled({ programId } = {}) {
    if (!readLandingJob || !programId) return [];
    const enqueued = [];
    for (const lane of S.listLanes(handle(), programId)) {
      // An ENDED lane waits on nothing — its terminal landing job produces no row.
      if (lane.ended) continue;
      const jobId = S.landingJobIdFor(lane.waitingOn);
      if (!jobId || !lane.ctmSessionId) continue;
      let job = null;
      try {
        job = readLandingJob(jobId, lane);
      } catch {
        /* expected: a torn/unreadable job file (the queue writes atomically, but a reader can still
           race a removal) leaves nothing to settle — the next tick re-reads it */
        job = null;
      }
      if (!job || !S.LANDING_TERMINAL_STATES.includes(String(job.state || ''))) continue;
      if (hasLandingEvent(lane.ctmSessionId, jobId)) continue;
      const id = await enqueue({
        programId,
        target: lane.ctmSessionId,
        kind: 'landing.settled',
        payload: { job_id: jobId, state: String(job.state || ''), verdict: job.verdict ?? null, reason: job.reason ?? null, slug: lane.slug },
      });
      if (id !== null) enqueued.push(id);
    }
    return enqueued;
  }

  // --- the drain -- the hold/release trace -----

  async function settlePending(events, code) {
    // The WHY of a hold, once per (row, code), from lib/program/event-hold-trace.js
    // (`deps.holdTrace`) — and, as a side effect, a line for every other pending settle (`submit_error:…`,
    // the ask/release failures) that would otherwise be silent.
    if (deps.holdTrace) deps.holdTrace.held(events, code);
    // Ask for a screen check of the DRAFTED target so a draft no one typed (a terminal
    // reply, or a PageUp/ArrowUp) can be cleared and the next tick delivers (deps.requestDraftCheck is
    // lib/program/draft-screen.js#createDraftCheck, wired in events-wiring.js; it never throws).
    if (code === 'user_driving' && deps.requestDraftCheck && events.length) deps.requestDraftCheck(String(events[0].targetCtmSessionId));
    const at = nowMs();
    for (const event of events) {
      await store('programEventSettle', {
        id: event.id, state: 'pending', nextRetryAtMs: at + S.backoffMsFor(event.attemptCount), lastError: code, nowMs: at,
      });
    }
  }

  /**
   * The terminal settle. `reason` is REQUIRED when `state === 'target_gone'` — the
   * failure mode this change exists to end is rows that went `target_gone` with an empty `last_error`, so
   * the explanation is enforced here rather than left to each call site's discipline. `delivered`
   * callers pass nothing and keep last_error as it was (the store writes NULL for a missing reason).
   */
  async function settleTerminal(events, state, reason = null) {
    const why = reason === undefined || reason === null || reason === '' ? null : String(reason);
    if (state === 'target_gone' && !why) {
      throw new TypeError('program/events: settleTerminal(\'target_gone\') requires a reason');
    }
    // `delivered` is the drain's own release — the local/remote submit path settles it
    // through HERE (lib/program/events-remote.js#deliverText calls ctx.settleTerminal(events,'delivered')),
    // so the release line for a channel-'drain' delivery is written at this one site, beside the settle.
    if (state === 'delivered' && deps.holdTrace) deps.holdTrace.released(events, 'drain', nowMs());
    const at = nowMs();
    for (const event of events) await store('programEventSettle', { id: event.id, state, lastError: why, nowMs: at });
  }

  // The cross-machine delivery helpers live in lib/program/events-remote.js; every reader
  // they need is handed over here and read at call time — `collectAttestations` rides the same way.
  const { deferEvents, machineFor, textOf, deliverRelease, deliverNotice, deliverAskSettle, deliverText } = S.createRemoteDelivery({
    store, nowMs, backoffMsFor: S.backoffMsFor, handle, getProgram: S.getProgram, getMember: S.getMember, machineOf, selfInstanceId, sendToMachine, submit,
    settlePending, settleTerminal, commitRulingsSeen, noteLaneApproval, collectAttestations: typeof deps.collectAttestations === 'function' ? deps.collectAttestations : null,
    markAsksDelivered: (events) => stageBefore.markAsksDelivered(store, nowMs(), events),
  });

  /** This target's ruling delta, or null (not a member / not behind / no program tables). */
  function pendingRulingsDelta(target) {
    try {
      return rulings.rulingsDelta(target) || null;
    } catch {
      // expected: a database that never ran a program has no program_members row to read, and a
      // delta-less delivery is exactly what it got before
      return null;
    }
  }

  /** Advance the watermark, and only here — the caller has a delivered submit in hand. */
  async function commitRulingsSeen(target, delta) {
    if (!delta) return;
    try {
      await rulings.markRulingsSeen(target, delta.toVersion);
    } catch (error) {
      // REPORT: a lost watermark re-sends the same delta on the next delivery (idempotent by
      // construction); it must never turn a delivered prompt into a failed one.
      console.error('[program-events] markRulingsSeen failed:', (error && error.message) || error);
    }
  }

  /**
   * Render a target's rows through the ONE renderer. Oldest first (by id), the
   * ruling delta in front, rows added while the rendered text stays inside DELIVERY_TEXT_MAX — the
   * first row is always included, whatever its size. The rows that did not fit come back as `rest` and
   * are named in the text, so neither path can silently drop an instruction. The owner block rides every render, counts toward DELIVERY_TEXT_MAX and is never truncated.
   * @param {string} target the session whose rows these are (the ruling delta is read for it)
   * @param {Array<object>} events claimed rows, already carrying `.payload` (see withPayload)
   * @returns {{text:string, included:Array<object>, rest:Array<object>, delta:object|null}}
   */
  function composeDelivery(target, events) {
    const list = Array.isArray(events) ? events : [];
    const delta = pendingRulingsDelta(target);
    const prefix = delta ? `${rulings.renderDelta(delta)}\n\n` : '';
    // The header names the REAL program. A batch may mix program rows with ask-queue
    // rows (grouping is by target, not by program), and the pseudo `session-asks` id has no programs row
    // to label — so the FIRST non-ask row names the batch, never `events[0]` whichever it is.
    const programLabel = S.programLabelFor(handle(), S.programIdOf(list));
    const at = nowMs();
    // The header names the seat
    // THIS target holds, read from its own membership row at drain time (upper-cased 'em'/'tl'), and
    // omitted on any failure — an unknown role keeps the historical header, it never fails a delivery.
    const readerRole = stageBefore.memberRoleOf(handle(), target);
    // The delivery TARGET, so a ruling line can tell a reader that is not the filer
    // that the words were said to someone else. The two reference readers ride the
    // same way, so every row renderer checks the ids the session cited.
    const render = (rows, waiting) => S.buildPrompt({
      programLabel, events: rows, readGrant, readRuling, programLabelOf, machineName, nowMs: at, waitingCount: waiting,
      readerRole, readerSessionId: target, ownerBlock: isCurrent.ownerBlockOf(deps.ownerBlockFor, target, at), // '' without a reader
    });
    let included = [];
    for (const event of list) {
      const candidate = [...included, event];
      const waitingIfStopped = list.length - candidate.length;
      // `included.length > 0` is "the first row is always included": a single oversized row is
      // delivered whole rather than dropped.
      if (included.length > 0 && prefix.length + render(candidate, waitingIfStopped).length > S.DELIVERY_TEXT_MAX) break;
      included = candidate;
    }
    const rest = list.slice(included.length);
    return { text: `${prefix}${render(included, rest.length)}`, included, rest, delta };
  }

  /** Rows settled `pending` and DUE NOW: the overflow, which the next report or tick redelivers. */
  async function settleOverflow(events, code = 'batch_overflow') {
    const at = nowMs();
    for (const event of events) {
      await store('programEventSettle', { id: event.id, state: 'pending', nextRetryAtMs: at, lastError: code, nowMs: at });
    }
  }

  /** The delivered half of a delivery: terminal, stamped, with the ruling watermark moved. */
  async function settleDelivered(target, included, delta, deliveredAtMs, channel = 'drain') {
    // The inbox is the OTHER release channel (takeInbox passes 'inbox'); the drain's own
    // delivered settle goes through settleTerminal above, so this default is the fallback for any caller.
    if (deps.holdTrace) deps.holdTrace.released(included, channel, deliveredAtMs);
    const at = nowMs();
    await commitRulingsSeen(target, delta);
    for (const event of included) {
      await store('programEventSettle', { id: event.id, state: 'delivered', deliveredAtMs, nowMs: at });
    }
    await stageBefore.markAsksDelivered(store, nowMs(), included);
  }

  /**
   * Hand `target` every pending row addressed to it, in the response to the call
   * it just made. Busy or idle does not enter into it — the caller is reading this result. The rows are
   * settled `delivered` (the same "handed over, not proven read" semantics the submit path has had all
   * along), and `notBeforeMs` lets the report route stamp them at the report's own instant so a
   * message delivered with report N is answered by report N+1, never by N.
   * @param {{target:string, notBeforeMs?:number, owner?:string}} args
   * @returns {Promise<{count:number, text?:string, event_ids?:number[], remaining?:number, gone?:number}>}
   *   `{count: 0}` and no text when nothing was pending (or every claimed row was stale — see `gone`).
   *   Throws only what the store throws — the route answers `inbox_unavailable` for that.
   */
  async function takeInbox({ target, notBeforeMs = 0, owner = 'program-inbox' } = {}) {
    const value = target === undefined || target === null ? '' : String(target);
    if (!value) return { count: 0 };
    const at = nowMs();
    const claimed = await store('programEventClaimForTarget', {
      targetCtmSessionId: value, leaseOwner: String(owner), leaseMs: S.EVENT_BACKOFF.leaseMs, nowMs: at,
    }) || [];
    if (!claimed.length) return { count: 0 };
    // This door hands a target rows in its own POST response, so it runs the
    // SAME delivery-time addressee check the drain runs — a program-scoped row whose target has stopped
    // being a lane holder is settled `target_gone`/`not_current_addressee` here rather than rendered
    // into the inbox text and counted delivered.
    const summary = { gone: 0 };
    const rows = await isCurrent.dropStaleAddressees({
      handle: handle(), events: claimed.map(stageBefore.withPayload).sort((a, b) => a.id - b.id), settleTerminal, summary,
    });
    if (!rows.length) return { count: 0, gone: summary.gone };
    const { text, included, rest, delta } = composeDelivery(value, rows);
    const deliveredAtMs = Math.max(at, Number(notBeforeMs) || 0);
    await settleDelivered(value, included, delta, deliveredAtMs, 'inbox');
    if (rest.length) await settleOverflow(rest);
    return { count: included.length, text, event_ids: included.map((event) => event.id), remaining: rest.length, gone: summary.gone };
  }

  /**
   * The drain: claim up to `limit` due rows, group them by target, and deliver ONE coalesced
   * prompt per target through the injected `submit`, keyed `'pe-' + first_event_id` so a redelivery
   * after a lease expiry is the same logical message. Never throws to its caller.
   *
   * Once a target is known to be alive and idle, EVERY pending row for it is
   * claimed — not only the ones whose own backoff timer expired — and the batch is bounded by
   * DELIVERY_TEXT_MAX rather than by the per-row timers, so an older instruction can no longer starve
   * behind a newer one. Rows that do not fit go back to `pending` due now, for the next tick or
   * the target's next report.
   * @returns {Promise<{claimed:number, delivered:number, pending:number, gone:number, skipped:string|null}>}
   */
  async function drainOnce({ owner = S.DEFAULT_OWNER, limit = S.CLAIM_LIMIT } = {}) {
    const summary = { claimed: 0, delivered: 0, pending: 0, gone: 0, skipped: null };
    if (!submit) {
      summary.skipped = 'no_submit';
      return summary;
    }
    const claimed = await store('programEventClaim', {
      leaseOwner: String(owner), leaseMs: S.EVENT_BACKOFF.leaseMs, limit, nowMs: nowMs(),
    }) || [];
    summary.claimed = claimed.length;
    if (!claimed.length) return summary;

    const byTarget = new Map();
    for (const event of claimed) {
      const row = stageBefore.withPayload(event);
      if (!byTarget.has(row.targetCtmSessionId)) byTarget.set(row.targetCtmSessionId, []);
      byTarget.get(row.targetCtmSessionId).push(row);
    }

    // The notices, accumulated per LANE per tick and queued once at the end, so a
    // lane that lost rows to two settle sites in one tick still sends the EM ONE line — listing every id
    // it lost (lib/program/lane-wake.js#beginGoneNotices holds the accumulator).
    const { noteLaneGone, noteLaneStuck, flushLaneGone } = laneWake.beginGoneNotices();

    for (const [target, claimedForTargetRaw] of byTarget) {
      claimedForTargetRaw.sort((a, b) => a.id - b.id); // stable: the first (oldest) id names the clientMessageId
      // The delivery-time addressee check, FIRST — before the wake, the owner
      // hold, the liveness verdict and every prompt: a program-scoped row whose target no longer holds
      // its role is settled terminal here and is never submitted, never re-targeted.
      const addressees = await isCurrent.dropStaleAddressees({ handle: handle(), events: claimedForTargetRaw, settleTerminal, summary });
      // The out-of-band kinds (`program.notice`, `ask.settle`) first: see deliverOutOfBand.
      const io = { deliverNotice, deliverAskSettle, settleTerminal, settlePending, nowMs };
      let claimedForTarget = await isCurrent.deliverOutOfBand(io, target, addressees, summary);
      if (!claimedForTarget.length) continue;
      // A ride-only batch is settled ride_expired here, before any wake (settleExpiredRides).
      claimedForTarget = await stageBefore.settleExpiredRides({ events: claimedForTarget, settleTerminal, summary, env: deps.env });
      if (!claimedForTarget.length) continue;
      const machineId = machineFor(target);
      const remote = machineId !== '';
      // The OWNER's turn.
      // The owner stopped this session with a raw Esc/Ctrl-C while its turn was open, or is mid-draft
      // — either way CTM's own delivery must never start a turn in it. Placed BEFORE the alive/idle
      // decisions because it is a stronger fact than either: an interrupt closes the ledger turn to
      // `idle` in the same instant it is recorded, so an idle-only gate (below) is exactly the gate the
      // incident walked through. Nothing is dropped — the rows go back to `pending` with the
      // ordinary backoff and deliver through today's gates once the owner submits, releases, or the
      // session exits. A REMOTE target is never held here: the member machine owns its own
      // input path and its own drain applies the same gate to the same hold.
      // This hold is a TYPING rule — it exists
      // to keep CTM from typing over the owner's unsent draft, so it fires only when delivery would type
      // into the terminal. A Claude target whose inbox watcher is live is delivered through the inbox
      // instead, typing nothing; `ownerGateVerdict` (module scope) applies that here.
      const ownerGate = await ownerGateVerdict({ deps, target, remote, events: claimedForTarget, settlePending, summary });
      if (ownerGate.hold) continue;
      const noTyping = ownerGate.noTyping;
      // The WAKE branch, BEFORE the alive check.
      // "parked is asleep, not gone" — a target the parker left as a deferred-restore placeholder is
      // WOKEN here (at most once per target per tick, bounded) and its rows held, so the
      // instruction reaches it when the wake finishes. The lane RULE is evaluated for every target
      // (the notice is not flag-gated); the WAKE runs only when its own flag is on and a wake primitive
      // is wired — until events-wiring.js has one, this branch is inert and the drain behaves exactly as
      // it did before.
      // The SAME machinery also wakes a NON-lane target that has an ask/reply row
      // waiting (askWakeFor) — the motivating case was an ask to a parked plain session. A remote target is
      // never woken here (asks are same-CTM today; a remote lane already fails the lane rule), so the
      // ask subject is gated on `!remote` and behaves exactly as before for a remote target.
      const lane = laneWake.laneForTarget(target);
      // A LANDING attention is for a live session and the sweep gates it at raise
      // time — but liveness moves between that 2 s tick and this drain, and the wake branch below would
      // otherwise WAKE a parked lane for a notice nobody can act on. Settle those rows terminally BEFORE
      // the wake and keep only the rows that behave as they always did (a `lane.message`, an ask, ...).
      const beforeLanding = claimedForTarget.length;
      claimedForTarget = await laneWake.settleLandingNotLive({
        target, events: claimedForTarget, remote, settleTerminal, sessionAlive,
      });
      // The count: every row it settled is terminal this tick, whatever happens to the rest.
      if (claimedForTarget.length < beforeLanding) summary.gone += beforeLanding - claimedForTarget.length;
      // Nothing left for this target at all: no wake, no hold, no prompt.
      if (!claimedForTarget.length) continue;
      // lane-wake.js#wakeIfParked owns the branch (drainOnce's size budget): 'gone' / 'held' / null.
      const parked = await laneWake.wakeIfParked({
        target, lane, remote, events: claimedForTarget, settleTerminal, settlePending, noteLaneGone, sessionAlive,
        noteAskUnreachable: askUndeliverable.noteAskUnreachable,
      });
      if (parked) {
        if (parked === 'gone') summary.gone += claimedForTarget.length; else summary.pending += claimedForTarget.length;
        continue;
      }
      if (sessionAlive && sessionAlive(target) === false) {
        // The LOCAL verdict — terminal `target_gone` once the boot window has
        // closed, a `boot_restore_pending` hold while it is still open. In lib/program/events/parts/
        // 03-create-event.js's own module helper so `drainOnce` keeps its function-size budget.
        await settleTargetNotInMap({
          target, events: claimedForTarget, lane, summary, reasonOf: laneWake.goneReasonFor,
          settleTerminal, settlePending, noteLaneGone,
          noteAskUnreachable: askUndeliverable.noteAskUnreachable,
        });
        continue;
      }
      // The home NEVER delivers a `program.join` itself — the member's claim is the
      // membership and the reconciler re-sends the join. Leave it pending, uncounted.
      const joins = remote ? claimedForTarget.filter((event) => event.kind === 'program.join') : [];
      if (joins.length) {
        await deferEvents(joins);
        summary.pending += joins.length;
      }
      const due = joins.length ? claimedForTarget.filter((event) => event.kind !== 'program.join') : claimedForTarget;
      if (!due.length) continue;
      if (isIdle && isIdle(target) === false) {
        // The target is mid-turn and the TUI's retention of a typed prompt is
        // unmeasured. Hold the rows (with backoff) rather than risk a lost wake — the inbox serves
        // this target on its own next program POST instead (see the module header). A remote target
        // answers null here (lib/program/events-wiring.js), so the member's own gate decides.
        // The hold is REPORTED for a lane whose lead has been busy past the watchdog's own bound —
        // see holdBusyTarget above.
        await holdBusyTarget({ target, lane, events: due, noteLaneStuck, settlePending, summary });
        continue;
      }
      // The target is reachable, so take the WHOLE queue it has, backoff timers aside.
      const extra = await store('programEventClaimForTarget', {
        targetCtmSessionId: target, leaseOwner: String(owner), leaseMs: S.EVENT_BACKOFF.leaseMs, nowMs: nowMs(),
      }) || [];
      // The whole-queue claim takes rows the first pass never saw (a backoff timer that had not expired);
      // The addressee rule is a delivery-time one, so the same check runs on them before any text is composed.
      const extraAddressed = await isCurrent.dropStaleAddressees({ handle: handle(), events: extra.map(stageBefore.withPayload), settleTerminal, summary });
      const events = S.mergeClaimed(due, extraAddressed);
      // `program.release`: a distinct op (the member clears its OWN claim), never a prompt.
      const releases = remote ? events.filter((event) => event.kind === 'program.release') : [];
      const rest = releases.length ? events.filter((event) => event.kind !== 'program.release') : events;
      for (const event of releases) {
        let sent = false;
        try {
          sent = await deliverRelease(event, machineId, target);
        } catch (error) {
          // REPORT: a rejected transport is a failed delivery, named and re-queued below — never a
          // reason to leave the row claimed or to settle it terminal.
          console.error('[program-events] program.release failed:', (error && error.message) || error);
        }
        if (sent) {
          await settleTerminal([event], 'delivered');
          summary.delivered += 1;
        } else {
          await settlePending([event], 'release_failed');
          summary.pending += 1;
        }
      }
      if (!rest.length) continue;
      // A `program.relay` row already carries the home's rendered text, so the
      // drain delivers it VERBATIM — no buildPrompt, no ruling delta (the home rendered both). This is
      // a LOCAL row even on a machine that also homes lanes, so it is not behind the `remote` flag.
      const relays = rest.filter((event) => event.kind === 'program.relay');
      const rendered = relays.length ? rest.filter((event) => event.kind !== 'program.relay') : rest;
      // A relay whose text is a slash
      // command (`/reload-plugins`) is its OWN submit -- joined to another relay's text it would reach
      // the CLI as one pasted prompt, not a command. Every other relay is still coalesced into one.
      for (const batch of S.relayBatches(relays, textOf)) {
        const relayOutcome = await deliverText(batch, {
          target,
          programId: S.programIdOf(batch),
          text: batch.map(textOf).join('\n\n'),
          clientMessageId: String((batch[0].payload && batch[0].payload.clientMessageId) || `pe-${batch[0].id}`),
        });
        // `deliverText` explains its own `target_gone` (`member_says_gone`); a lane that
        // went gone here is reported to its EM by the same per-tick notice as every other gone site.
        if (relayOutcome === 'gone') noteLaneGone(lane, S.GONE_MEMBER_SAYS, batch);
        summary[relayOutcome] += batch.length;
      }
      if (rendered.length) {
        // A program member that is behind on the owner's ruling version gets the delta in
        // front of the coalesced prompt. The watermark moves only on a delivered submit — `deliverText`
        // hands `composeDelivery`'s own delta to commitRulingsSeen, so nothing is lost by rendering
        // here rather than with the drain's own prompt builder.
        const { text, included, rest: overflow, delta } = composeDelivery(target, rendered);
        // A MIXED batch is filed under its real program (the first non-ask row), so
        // the ask queue's pseudo id is never what a program delivery is attributed to; an ask-only
        // batch keeps the row's own id, exactly as before.
        const outcome = text ? await deliverText(included, {
          target, text, programId: S.programIdOf(included) || rendered[0].programId, clientMessageId: `pe-${rendered[0].id}`, delta, noTyping,
        }) : await settleSuppressedDelivery(settleTerminal, included); // no text ⇒ settle, no submit
        summary[outcome] += included.length;
        if (overflow.length) {
          // Rows that did not fit go back to `pending` DUE NOW for the next tick — unless the
          // target itself answered "gone", which is the same terminal verdict for rows it never read.
          // The peer's own word (`member_says_gone`) travels with the rows it never saw.
          if (outcome === 'gone') {
            await settleTerminal(overflow, 'target_gone', S.GONE_MEMBER_SAYS);
            noteLaneGone(lane, S.GONE_MEMBER_SAYS, overflow);
            summary.gone += overflow.length;
          } else {
            await settleOverflow(overflow);
            summary.pending += overflow.length;
          }
        }
      }
    }
    // The tick's notices, one per lane, after every target has been settled — so a lane
    // that lost rows to two sites is still ONE line (see noteLaneGone above).
    await flushLaneGone();
    return summary;
  }

  /** One tick: the landing sweeps, the holder sweeps, the ask sweep, then drain (in that order). */
  async function tickOnce({ owner = S.DEFAULT_OWNER, limit = S.CLAIM_LIMIT } = {}) {
    const swept = [];
    // The lane-landing sweep is built once
    // per tick from this router's own deps (its body lives in lib/program/lane-landing-sweep.js — this
    // factory is at its own-line cap). It runs in the SAME per-program loop, right after the settlement
    // sweep, so a lane whose landing view shows a terminal job reaches its EM whether or not the TL ever
    // filed a report. Flag-off (CTM_LANE_LANDING_EM=0) returns [] and nothing else changes.
    const laneLanding = buildLaneLandingSweep({ S, handle, enqueue, emTargetFor, readLandingJob, deps });
    for (const programId of S.activeProgramIds(handle())) {
      swept.push(...(await sweepLandingSettled({ programId })));
      swept.push(...(await laneLanding.sweepLaneLandingToEm({ programId })));
    }
    // The holder sweeps — the landing job-file watch, then the hold deadline —
    // run after the program sweeps and before the ask sweep. Each is isolated: a holder that throws
    // is REPORTED and the tick continues, so the notices of every other holder and the deliveries
    // this tick is for are never lost to one failure. Absent ⇒ exactly the earlier tick.
    const sweeps = Array.isArray(deps.sweeps) ? deps.sweeps : [];
    for (const [index, sweep] of sweeps.entries()) {
      if (typeof sweep !== 'function') continue;
      const name = sweep.name || `sweeps[${index}]`;
      try {
        const ids = await sweep();
        if (Array.isArray(ids)) swept.push(...ids);
      } catch (error) {
        // REPORT: a holder sweep failure must never stop the other holders or this tick's deliveries.
        console.error(`[program-events] ${name} sweep failed:`, (error && error.message) || error);
      }
    }
    // The ask sweep rides the drain tick. Injected (lib/program/events-wiring.js wires
    // lib/program/session-asks.js#sweepAsks) so this module keeps its no-store-import property; a tick
    // that cannot sweep still drains.
    let asks = null;
    if (sweepAsks) {
      try {
        asks = await sweepAsks();
      } catch (error) {
        // REPORT: an ask bookkeeping failure must never stop the deliveries this tick is for.
        console.error('[program-events] session ask sweep failed:', (error && error.message) || error);
      }
    }
    const drained = await drainOnce({ owner, limit });
    return { swept, asks, ...drained };
  }

  /**
   * The drain loop. Ticks never overlap (a tick still running makes the next one a no-op), the timer
   * is unref'd so it can never hold the process open, and `stop()` is idempotent.
   */
  function startDrainLoop({ intervalMs = 2_000, owner = S.DEFAULT_OWNER, limit = S.CLAIM_LIMIT, onError = null } = {}) {
    let stopped = false;
    let running = false;
    const tick = async () => {
      if (stopped || running) return;
      running = true;
      try {
        await tickOnce({ owner, limit });
      } catch (error) {
        if (typeof onError === 'function') onError(error);
      } finally {
        running = false;
      }
    };
    const period = Math.max(Number(intervalMs) || 0, 250);
    // `timer:program-events-drain` through the process tracker singleton unless one was injected
    // (`deps.perfTracker: null` opts out). The timer handle and its `unref()` below are unchanged.
    const tracker = deps.perfTracker === undefined ? perfTrackerSingleton() : deps.perfTracker;
    const timer = typeof tracker?.namedInterval === 'function'
      ? tracker.namedInterval('timer:program-events-drain', tick, period)
      : setInterval(tick, period);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  return {
    onReport, onRulingChanged, onGrantIssued, onGrantDecided: (args) => require('../../grant-decided').enqueueGrantDecided(enqueue, args), onWatchdogAlert, sweepLandingSettled, sweepLaneLandingToEm: (args) => buildLaneLandingSweep({ S, handle, enqueue, emTargetFor, readLandingJob, deps }).sweepLaneLandingToEm(args), drainOnce, tickOnce, startDrainLoop, onLaneQuestion: isCurrent.createLaneQuestionProducer({ handle, enqueue, emTargetFor }),
    // The inbox door. lib/api/programs.js calls this on the target's own program POST; the
    // idle drain above is the other path, and both share `composeDelivery` and the lease predicate.
    takeInbox, enqueue, idleVerdictOf: (target) => laneWake.readIdleVerdict(target), // enqueue: the registry door for producers that prefer deps.router.enqueue; idleVerdictOf: the verdict behind a busy hold, for the lane-message door
    // The attention door the
    // holders use — raise once per id, ask whether it is present, and read what has been raised (the
    // deadline sweep's own reader). The delivery itself is the drain above; these add no second path.
    ...attentionStore,
  };
}
exports.createEventRouter = createEventRouter;
