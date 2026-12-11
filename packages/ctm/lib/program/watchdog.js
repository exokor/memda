'use strict';

// The program watchdog.
//
// VERBATIM, because every rule below is one clause of it: "Watchdog is deterministic code. Every
// 60 s on the hub: (a) a working lane with no report, no worker activity and no tool activity for
// 20 min → stall_count += 1 (decays by 1 on any progress), alert at 3; (b) a lane in waiting whose
// dependency resolved but no report followed in 10 min → alert; (c) local main on any box diverged
// from origin/main by ≥1 commit for > 60 min → alert (rule: never leave main diverged for long);
// (d) a non-member session whose first prompt names a program lane (
// shape) → alert 'worker-sized session'; (e) a machine with load1/cores > 1.5 hosting a lane → alert.
// Alerts are program_events to the EM; none acts on its own except escalation."
//
// AMENDS (a)'s parenthetical
// "(decays by 1 on any progress)": a GENUINE progress event — a report row the previous tick had not
// seen, or the landing job (the durable form of a commit) it names — now RESETS `stall_count` to 0.
// Decay-by-one survives as the fallback for the weaker signal, the activity stamp moving. The counter
// still climbs on silence and still alerts once per episode; it just stops taking as many ticks as its
// count to recover. See `stallStep` for the two keys and the guard that keeps raw session activity from
// resetting anything.
//
// STATES THE THRESHOLDS (under the names stallMinutes / dependencyQuietMinutes /
// divergenceMinutes / overloadRatio); the same values are fixed under the names
// `stallIdleMs` / `waitResolvedGraceMs` / `mainDivergedMs` / `loadPerCoreAlert`. They are the SAME
// numbers — the thresholds are constants here in lib/program/watchdog.js.
const WATCHDOG = Object.freeze({
  tickMs: 60_000,                        // "every 60 s on the hub"
  stallIdleMs: 20 * 60_000,              // stallMinutes: 20
  stallAlertAt: 3,                       // stallAlertAt: 3
  waitResolvedGraceMs: 10 * 60_000,      // dependencyQuietMinutes: 10
  mainDivergedMs: 60 * 60_000,           // divergenceMinutes: 60
  loadPerCoreAlert: 1.5,                 // overloadRatio: 1.5
  // (e)'s hysteresis: the CLEAR
  // line an episode has to fall to (and hold at) before it is over, how long it must hold, and the
  // per-program floor between two alerts. See hostLoadStep.
  loadPerCoreClear: 1.0,                 // "load1/cores ≤ 1.0 has held for 15 continuous minutes"
  loadClearHoldMs: 15 * 60_000,          // 15 minutes of continuous ≤ loadPerCoreClear
  hostAlertMinGapMs: 2 * 3600_000,       // "at most one host_overloaded alert per 2 h" per program
});

/** (e)'s hysteresis switch. Default ON; it spells the read
 * `CTM_WATCHDOG_LOAD_HYSTERESIS !== '0'`, so ONLY the literal '0' turns it off (a `boolFlag` would also
 * accept 'false'/'no'/'off', which this rule does not name). Read at CALL time — never memoized at load
 * — so an operator who sets the flag before boot is honoured and a test can flip it per process. `env`
 * is injectable so a caller that owns an env object never has to mutate the process-wide one.
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean} true → the hysteresis of hostLoadStep applies
 */
function loadHysteresisEnabled(env = process.env) {
  return env.CTM_WATCHDOG_LOAD_HYSTERESIS !== '0';
}

// the UNACTED-MESSAGE window and switch.
//
// "the TL's next memda_program_report after delivery for lane.message" is the acknowledgement,
// and a lane.message that is never acknowledged gets "one watchdog.alert to the EM after 30 min,
// 'lane X has not acted on your message M'". A lane.message is "delivered" the instant its PTY write
// succeeds, so before this step nothing noticed a lane that never acted on it. The 30 minutes live
// here as a named constant (and deps may override it) rather than inline, and the switch defaults ON,
// reading ONLY the literal '0' as off — the same spelling as CTM_WATCHDOG_LOAD_HYSTERESIS.
const UNACTED_LANE_MESSAGE_MS = 30 * 60 * 1000;
// The oldest delivered message the step still considers. Past this the lane has been ended, rebound
// or acted on long enough ago that an alert would be noise about a message nobody can still find.
const UNACTED_LANE_MESSAGE_MAX_AGE_MS = 24 * 3600 * 1000;

/** The switch. Default ON; ONLY the literal '0' turns it off (a `boolFlag` would also accept
 * 'false'/'no'/'off', which this rule does not name). Read at CALL time — never memoized at load — so an
 * operator who sets the flag before boot is honoured and a test can flip it per process. `env` is
 * injectable so a caller (or a test) never has to mutate the process-wide one.
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean} true → the unacted-lane-message step runs
 */
function unactedMessageAlertEnabled(env = process.env) {
  const source = env && typeof env === 'object' ? env : process.env;
  return source.CTM_PROGRAM_UNACTED_MESSAGE_ALERT !== '0';
}

// the DAILY-BUDGET ALERT.
//
// That is what this step is ALLOWED to be — the whole rule: "spend is VISIBLE; nothing is
// stopped automatically. No code path may stop, park, end or re-model a lane because of spend." So the
// step reads the program's UTC-day spend, compares it to the charter's `daily_usd`, and enqueues ONE
// `watchdog.alert` to the EM. It reaches no lane, no model, no staffing and no park — the alert row is
// its only effect, which is what tests/program-board-spend.test.js's asserts with spies.
//
// The second switch (the flag) reads ONLY the literal '0' as off, the same spelling as
// CTM_WATCHDOG_LOAD_HYSTERESIS and CTM_PROGRAM_UNACTED_MESSAGE_ALERT. `env` is injectable, so a
// test flips it without touching the process-wide environment.
const BUDGET_ALERT_FLAG = 'CTM_PROGRAM_BUDGET_ALERT';

/** The switch. Default ON; ONLY the literal '0' turns it off (a `boolFlag` would also accept
 * 'false'/'no'/'off', which this rule does not name). Read at CALL time — never memoized at load — so
 * an operator who sets the flag before boot is honoured and a test can flip it per process.
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean} true → the budget step runs
 */
function budgetAlertEnabled(env = process.env) {
  const source = env && typeof env === 'object' ? env : process.env;
  return source[BUDGET_ALERT_FLAG] !== '0';
}

/** The UTC calendar day of an instant, as `YYYY-MM-DD` — the window `daily_usd` is per. PURE. */
function utcDateOf(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return date.toISOString().slice(0, 10);
}

/** DEDUPE ID: `'att_' + sha256(`budget|${programId}|${utcDate}`).slice(0,16)` — the
 * lib/attention.js#attentionId form, over the one fact that makes this alert "once a day":
 * WHICH program, WHICH UTC day. It is stable across restarts and across boxes, which is what lets the
 * receipt be found by a later process (see `budgetAlertedIds`). PURE.
 * @param {string} programId
 * @param {string} utcDate `YYYY-MM-DD`
 * @returns {string}
 */
function budgetAttentionId(programId, utcDate) {
  return `att_${require('node:crypto').createHash('sha256')
    .update(`budget|${String(programId)}|${String(utcDate)}`).digest('hex').slice(0, 16)}`;
}

/** `$12.34` — the alert sentence's own money spelling, so the EM reads the same shape twice. PURE. */
function usdText(value) {
  const numeric = Number(value);
  return `$${(Number.isFinite(numeric) ? numeric : 0).toFixed(2)}`;
}

/** DURABLE de-dup: the budget attention ids this program has ALREADY alerted for, read back
 * from the `watchdog.alert` rows themselves — the same receipt-by-payload rule
 * lib/program/watchdog.js#escalatedMessageEventIds uses for ("the row IS the receipt"), so a
 * watchdog restart cannot re-alert the same UTC day.
 * A `watchdog.alert` whose payload carries no `budget_attention_id` (every other alert type) is
 * skipped, so this reader can never dedupe a different alert away.
 * @param {object} db an open core handle
 * @param {string} programId
 * @returns {Set<string>} the attention ids already alerted
 */
function budgetAlertedIds(db, programId) {
  const ids = new Set();
  let rows = [];
  try {
    rows = db.prepare("SELECT payload_json FROM program_events WHERE program_id = ? AND kind = 'watchdog.alert'")
      .all(String(programId));
  } catch {
    // expected: no program_events table on this handle — nothing was ever alerted, so nothing is skipped
    return ids;
  }
  for (const row of rows) {
    let payload = null;
    try {
      payload = JSON.parse(String(row.payload_json == null ? '' : row.payload_json));
    } catch {
      payload = null; // expected: a hand-edited payload_json dedupes nothing rather than crashing the step
    }
    if (payload && payload.budget_attention_id !== undefined && payload.budget_attention_id !== null) {
      ids.add(String(payload.budget_attention_id));
    }
  }
  return ids;
}

/** the DAILY-BUDGET step. For every ACTIVE program whose charter carries a `daily_usd`,
 * compare today's (UTC midnight → now) spend with the budget and, when it has been crossed, enqueue ONE
 * `watchdog.alert` to that program's EM:
 * `program <label> has spent $<x> today (UTC), over its daily_usd of $<y> — nothing was stopped`
 * and nothing else. The step ENDS nothing: there is no lane, parker, model or staffing call in
 * this function, and its only side effect is `sendAlert`'s enqueue.
 * Level-triggered, with DURABLE de-dup: the alert row carries `budget_attention_id`, and
 * `budgetAlertedIds` reads it back, so a second tick — or a fresh watchdog instance — on the same UTC
 * day sends nothing, and the next UTC day sends exactly one more.
 * The spend read is INJECTED (`readProgramSpend`, the same async dep lib/program/board.js takes) and is
 * AWAITED here: the tick is async, so a caller with no reader (or the flag off) simply skips the step,
 * and the reason is reported in the return value rather than invented as an alert.
 * Module scope (its readers arrive as arguments) so createWatchdog stays inside its own-line budget.
 * @param {{programIds:Array<string>, handle:Function, sendAlert:Function, readProgramSpend:Function|null,
 *   at:number, env:object}} deps
 * @returns {Promise<{alerts:number, reason:string|null}>}
 */
async function budgetStepOnce({ programIds, handle, sendAlert, readProgramSpend, at, env }) {
  if (!budgetAlertEnabled(env)) return { alerts: 0, reason: 'flag_off' };
  if (typeof readProgramSpend !== 'function') return { alerts: 0, reason: 'no_spend_reader' };
  const utcDate = utcDateOf(at);
  const sinceMs = Date.parse(`${utcDate}T00:00:00.000Z`);
  let sent = 0;
  let unreadable = 0;
  for (const programId of Array.isArray(programIds) ? programIds : []) {
    const program = callSafely(() => getProgram(handle(), String(programId)));
    if (!program) continue; // a program id read a moment ago and gone now: nothing to alert about
    const dailyUsd = dailyUsdOf(program.charter);
    if (dailyUsd === null) continue; // no owner-set budget → no alert (absent means silent)
    const attentionId = budgetAttentionId(programId, utcDate);
    const already = callSafely(() => budgetAlertedIds(handle(), String(programId))) || new Set();
    if (already.has(attentionId)) continue; // the row IS the receipt: one alert per program per UTC day
    // The SAME reader the board uses, scoped to this program's members and to TODAY (UTC).
    const read = await readProgramSpend({
      sessionIds: programMemberSessionIds(handle(), String(programId)),
      sinceMs,
      nowMs: at,
    });
    // `null` is NOT $0.00 (totalUsdOf): a failed read must never look like a crossed budget.
    const spent = totalUsdOf(read);
    if (spent === null) {
      unreadable += 1;
      continue; // REPORT: the reader already reported its own cause; a tick cannot alert on a number it does not have
    }
    if (spent < dailyUsd) continue;
    const label = program.label || program.id;
    const alert = {
      type: 'budget_exceeded',
      budget_attention_id: attentionId,
      budget_date: utcDate,
      program_label: label,
      spent_usd: spent,
      daily_usd: dailyUsd,
      // own sentence: the number, the budget, and the rule that nothing happened because of it.
      alert: `program ${label} has spent ${usdText(spent)} today (UTC), over its daily_usd of ${usdText(dailyUsd)} — nothing was stopped`,
    };
    const ok = await sendAlert(String(programId), alert);
    if (ok) sent += 1;
  }
  return { alerts: sent, reason: unreadable > 0 ? 'read_failed' : null };
}

// NARROWS WHOM (c) REACHES, and
// that is a deliberate change to the rule quoted above: `main_diverged` goes ONLY to the active
// programs that have at least one OPEN lane (any machine), and to nobody at all when there is none.
// Why: "every page should be actionable" — the one EM who can do anything with "local main is N
// commits ahead" is an EM coordinating lanes that are still live, and even then the push itself
// belongs to the main-origin-sync lane, which is not a program and has no event channel. A
// program with no open lane can only answer "I won't push without your word", which is exactly the
// incident this rule closes (alerts went to a 0-lane program's EM moments after it was
// created).
//
// (e) targets the programs whose lanes this machine actually holds ("a machine … hosting a lane"),
// which is what `hosting` collects.
//
// V1 IS LOCAL-ONLY: `mainDivergence()` is the divergence of THIS CTM's
// checkout, and `hostLoad()` is THIS host's sample. "local main on any box" needs the hub's
// fleet view of every box's main — a later change, not this one.
//
// (d) — "a non-member session whose first prompt names a program lane (shape) → alert
// 'worker-sized session'" — is OUT OF SCOPE here. TODO((d)): the
// producer needs the first-prompt text of a non-member session, i.e. a read of the ingress/transcript
// path that this module deliberately has no dependency on; wire it in the change that owns that read.
//
// EVERY DEPENDENCY IS INJECTED, INCLUDING THE CLOCK AND THE ALERT SINK. This module performs no I/O
// of its own — no `fs`, no timers outside `startLoop`, and exactly ONE `process.env` read,
// `loadHysteresisEnabled` (whose `env` is injectable, so a test can flip the switch without the process
// environment) — so the tests drive the
// whole watchdog (stall counting, wait resolution, divergence episodes, host load) on an in-memory
// SQLite handle with fake facts and a fake clock, and never touch a port. `db` is a READ handle (a
// handle or a `() => handle`), `store` is the program store's single owner-mutation surface
// (`store(op, args)`, exactly as lib/program/events.js takes it), and `router.onWatchdogAlert` is the
// ONE sink every alert goes through ("Alerts are program_events to the EM").
//
// DE-DUPLICATION ACROSS TICKS IS IN-MEMORY AND IS LOST ON RESTART. That is deliberate:
// a watchdog restart costs AT MOST ONE repeated alert per episode (the next tick re-derives
// the same level-triggered fact), which is strictly cheaper than a second durable table for a
// re-derivable fact. The one durable field this module writes is `program_lanes.stall_count`, the
// counter (a) is about and (T3) escalates on.

const {
  listLanes, latestReports, getProgram, getLane, toEventRow, safeJsonParse,
} = require('./store-read');
const { computeLaneStage } = require('./stage');
// the two ownership readers
// the one-time backfill below asks — the SAME predicates every closer asks (lib/program/lane-close.js),
// so "is this lane adopted" and "does it still own its session" have exactly one definition in the tree.
const { isAdoptedLane, laneOwnsSession } = require('./lane-close');
// the two thresholds the new steps
// measure against live beside the close rule that owns them (lib/program/lane-close.js), so the
// grace the close waits for and the idle the nudge waits for cannot drift from the constants
// the operator-facing doc pins.
// the lane-lifecycle steps (follow-through close, idle nudge) and the two
// pure helpers they share with this file live in ./watchdog-lane-steps (this file's size cap).
const { createLaneCloseSteps, toMs, callSafely, toIso, laneReadyCloseEnabled } = require('./watchdog-lane-steps');
// the PARTICIPANT steps ((a)'s stall counter, (b)'s
// resolved-dependency alert) and the activity reader they share with the lane steps above live in
// ./watchdog-participants (this file's own-line budget). `createWatchdog` builds them once over its own
// deps; nothing else about the tick moved.
const { createParticipantSteps } = require('./watchdog-participants');
// the question deadline rides this tick, so the ledger's reader and its
// settle writer are the store's own — never a second copy of the state machine.
const { listOpenQuestions } = require('../storage/program-store');
const { withdrawEndedLaneQuestion } = require('./lane-question-settle'); // the ended-lane backstop lives in its own module (this file's 1500-line cap)
const { tlDecisionsEnabled } = require('./tl-decisions-flag');
const { perfTrackerSingleton } = require('../perf-tracker-singleton'); // name this tick's interval
// the program's member sessions
// (EM + every lane, ended lanes included) and the charter's own `daily_usd` rule. Both live in the
// SPEND module — the same one lib/program/board.js reads — so the board's `program_usd` and this
// step's "today" figure can never be computed by two different rules.
const { programMemberSessionIds, dailyUsdOf, totalUsdOf } = require('./program-spend');
// The lane-outcome ledger's ONE writer — reached from every
// `ended_json` writer, this module's adopted-release backfill among them.
const { recordLaneOutcome } = require('./lane-outcome');
// (b)'s resolved-state table and
// the two pure landing-job rules now live in ./landing-job-of — a LEAF that requires nothing from this
// module's own cycle, so lib/program/lane-evidence.js can read `landingJobIdOf` at top level. Both are
// re-exported below, so this module's public surface is unchanged.
const { WAIT_RESOLVED_STATES, inFlightLandingJob, landingJobIdOf } = require('./landing-job-of');

// --- pure helpers ---------------------------------------------------------------------------------


/** (b)'s `settled_at`: the moment the landing job entered its terminal state. The queue's job
 * record keys `timestamps` BY THE STATE A JOB ENTERED (`landed`/`canceled`/`failed`/`blocked`), with
 * the same fallback order lib/landing/rewake-watch.js#terminalTimeIso uses — duplicated here rather
 * than required so this module keeps its require graph free of the landing/fs tree.
 * @returns {number|null} epoch ms, or null when the record carries no usable stamp
 */
function jobSettledAtMs(job) {
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  const stamped = timestamps[job.state] || timestamps.landed || timestamps.canceled
    || timestamps.gated || timestamps.started || timestamps.queued;
  return toMs(stamped);
}

// --- the watchdog ---------------------------------------------------------------------------------

/** a program's EM session is the only session that may answer, and only while it is active. */
function emTargetOf(program) {
  return program && program.state === 'active' && program.emCtmSessionId ? String(program.emCtmSessionId) : null;
}

/** one program-event row, through the SAME store op lib/program/events.js#enqueue uses —
 * the router is reached here for ALERTS only (`onWatchdogAlert`, which the router owns), and a
 * question's lane message / owner notice is the same `programEventEnqueue` row it would write.
 * Module scope (takes the store as its first argument) so createWatchdog stays inside its own-line budget.
 * @returns {Promise<number|null>} the event id, or null when there is nothing to address
 */
async function enqueueProgramEvent(store, programId, target, kind, payload, at) {
  if (!programId || !target) return null;
  const result = await store('programEventEnqueue', {
    programId,
    targetCtmSessionId: String(target),
    kind,
    payloadJson: JSON.stringify(payload === undefined ? {} : payload),
    nextRetryAtMs: at,
    createdAtMs: at,
  });
  return result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
}

/** deadline — "nothing waits silently". Every OPEN question whose `due_at`
 * has passed is settled ONCE, and the settle's `changed` bit is what gates the message, so two ticks
 * (or a retry) can never deliver the same fact twice:
 * * non-blocking → `defaulted`, decided_by `default`, and the LANE is told "your default stands" (the TL has been working on that default since it asked);
 * * blocking → `escalated`, an owner-visible `attention` row ("lane <slug> question unanswered by EM: <question>") plus the EM's own info line as a `watchdog.alert` (alerts are program_events to the EM);
 * * an ENDED lane → `withdrawn`, decided_by NULL (no person decided it), and NOTHING is sent (backstop).
 * Idempotent and level-triggered: a row already settled by an answer (or a withdraw) is not open, so this pass cannot resurrect it, and a failed write simply leaves the row open for the next tick.
 * Module scope (its closures arrive as arguments) so createWatchdog stays inside its own-line budget.
 * @param {{store:Function, handle:Function, sendAlert:Function, at:number}} deps
 * @returns {Promise<{defaulted:number, escalated:number, withdrawn:number}>} the counts this tick settled
 */
async function questionStepOnce({ store, handle, sendAlert, at }) {
  if (!tlDecisionsEnabled()) return { defaulted: 0, escalated: 0, withdrawn: 0 };
  let due = [];
  try {
    due = listOpenQuestions(handle(), { dueBefore: toIso(at) });
  } catch (error) {
    // REPORT: one unreadable ledger must not cost every other watchdog step its tick.
    console.error('[program-watchdog] question read failed:', (error && error.message) || error);
    return { defaulted: 0, escalated: 0, withdrawn: 0 };
  }
  const counts = { defaulted: 0, escalated: 0, withdrawn: 0 };
  for (const question of due) {
    const lane = getLane(handle(), question.ticketId);
    const program = lane ? getProgram(handle(), lane.programId) : null;
    if (!lane || !program) continue; // a row whose lane/program is gone has nobody to tell
    const settledAt = toIso(at);
    try {
      const ended = await withdrawEndedLaneQuestion(store, lane, question, settledAt); if (ended) { counts.withdrawn += ended.changed ? 1 : 0; continue; } // backstop an ENDED lane's due question is withdrawn, never defaulted/escalated
      if (!question.blocking) {
        const result = await store('programQuestionSettle', {
          id: question.id, state: 'defaulted', decidedBy: 'default', settledAt,
        });
        if (!result || !result.changed) continue; // another tick (or an answer) settled it first
        counts.defaulted += 1;
        // ONE sentence, verbatim. Only the lane that asked hears it, and only once.
        if (lane.ctmSessionId) {
          await enqueueProgramEvent(store, program.id, lane.ctmSessionId, 'lane.message', {
            text: `No EM answer in 10 min — your default stands: ${question.defaultChoice}`,
          }, at);
        }
        continue;
      }
      const result = await store('programQuestionSettle', { id: question.id, state: 'escalated', settledAt });
      if (!result || !result.changed) continue;
      counts.escalated += 1;
      // The owner-visible row. `attention` is the events vocabulary's notice kind; its payload is
      // rendered by lib/attention.js#attentionText, so the line carries the lane, the question, the
      // exact next step and the envelope rule ("this is a notice, not owner approval").
      await enqueueProgramEvent(store, program.id, emTargetOf(program), 'attention', {
        id: `q_unanswered:${question.id}`,
        session: emTargetOf(program),
        source: 'ask',
        item: question.id,
        reason: 'lane_question_unanswered',
        detail: `lane ${lane.slug} question unanswered by EM: ${question.question}`,
        next_step: `answer it with memda_program_lane_answer ${question.id}, or ask the owner one structured question`,
        continues_when: 'the EM answers',
        raised_at: settledAt,
      }, at);
      // The EM's own info line (alert sink), so the EM learns its silence escalated.
      await sendAlert(program.id, {
        type: 'lane_question_escalated',
        ticket_id: lane.ticketId,
        slug: lane.slug,
        question_id: question.id,
        question: question.question,
        default: question.defaultChoice,
        blocking_reason: question.blockingReason,
      });
    } catch (error) {
      // REPORT: the row stays open, so the next tick re-derives the same fact and retries.
      console.error('[program-watchdog] question settle failed:', (error && error.message) || error);
    }
  }
  return counts;
}

// `hhmmUtc` and `isEmInstruction` moved to lib/program/watchdog-wiring-steps.js (this file is at
// its 1 500-line cap) and re-exported at the bottom, so every caller and test is unchanged.
const { hhmmUtc, isEmInstruction } = require('./watchdog-wiring-steps');

/** the event ids this program has ALREADY escalated — the DURABLE half of the de-dup.
 * This module's other de-dups are in-memory and lost on restart, which the header accepts because
 * they re-derive a level-triggered fact. "One alert per message, EVER" is not that: says the
 * message is escalated once and never re-sent, so the `watchdog.alert` row itself is the receipt. Any
 * `watchdog.alert` in `program_events` whose payload names a lane.message event id
 * (`unacted_event_id`) means that message was escalated already — by this process or a previous one.
 * @returns {Set<string>} the message event ids already escalated
 */
function escalatedMessageEventIds(db, programId) {
  const ids = new Set();
  let rows;
  try {
    rows = db.prepare("SELECT payload_json FROM program_events WHERE program_id = ? AND kind = 'watchdog.alert'")
      .all(String(programId));
  } catch {
    // expected: no program_events table on this handle — nothing has been escalated, so nothing is skipped
    return ids;
  }
  for (const row of rows) {
    let payload = null;
    try {
      payload = JSON.parse(String(row.payload_json == null ? '' : row.payload_json));
    } catch {
      payload = null; // expected: a hand-edited payload_json dedupes nothing rather than crashing the step
    }
    if (payload && payload.unacted_event_id !== undefined && payload.unacted_event_id !== null) {
      ids.add(String(payload.unacted_event_id));
    }
  }
  return ids;
}

/** ONE escalation for a `lane.message` nobody acted on.
 * A lane.message is ACKNOWLEDGED by the lane's next `memda_program_report` after its `delivered_at_ms`
 * (verbatim). So the step reads the DELIVERED `lane.message` rows addressed to THIS lane's
 * current session inside the window `(at - 24 h, at - 30 min]`, and for each one that (a) is still an
 * EM instruction, (b) has no report at or after its delivery, and (c) has not been escalated before,
 * it sends exactly one `watchdog.alert` to the program's EM. It never re-sends the message itself.
 * Level-triggered like every other step here, but with a DURABLE de-dup (see
 * escalatedMessageEventIds), because says "one, ever" rather than "one per level episode". The
 * lane is known to be live and still held by the same session: the caller only runs this for an
 * UNENDED lane, and the row's `target_ctm_session_id` must equal the lane's CURRENT
 * `ctm_session_id`, so a rebound lane (whose holder changed) has no row to match. A message whose
 * delivery is followed by a report, and an ended lane, both fall out for free.
 * Module scope (its readers arrive as arguments) so createWatchdog stays inside its own-line budget.
 * `escalatedFor` is the tick's per-programId memo for `escalatedMessageEventIds`; absent
 * (a direct unit call) the step reads the rows itself, exactly as it did before.
 * @param {{handle:Function, sendAlert:Function, lane:object, reports:Array, at:number,
 *   env:object, windowMs:number, escalatedFor?:Function}} deps
 * @returns {Promise<number>} how many EM alerts this tick sent (0 when the switch is off)
 */
async function unactedLaneMessageStep({ handle, sendAlert, lane, reports, at, env, windowMs, escalatedFor }) {
  if (!unactedMessageAlertEnabled(env)) return 0;
  // The window is normalized HERE rather than in createWatchdog's body, so the factory's own-line
  // budget (docs/contributing/function-size.md) is untouched by this step's two inputs.
  const span = Number.isFinite(Number(windowMs)) ? Number(windowMs) : UNACTED_LANE_MESSAGE_MS;
  const sessionId = lane.ctmSessionId ? String(lane.ctmSessionId) : '';
  if (!sessionId) return 0;
  const program = callSafely(() => getProgram(handle(), lane.programId));
  if (!program) return 0;
  const newestReportAt = Array.isArray(reports) && reports.length ? toMs(reports[0].at) : null;
  let candidates = [];
  try {
    candidates = handle().prepare(`SELECT * FROM program_events
        WHERE program_id = ? AND target_ctm_session_id = ? AND kind = 'lane.message'
          AND state = 'delivered' AND delivered_at_ms IS NOT NULL
          AND delivered_at_ms > ? AND delivered_at_ms <= ?
        ORDER BY delivered_at_ms ASC, id ASC`)
      .all(String(lane.programId), sessionId, at - UNACTED_LANE_MESSAGE_MAX_AGE_MS, at - span)
      .map(toEventRow);
  } catch (error) {
    // REPORT: an unreadable queue must not cost the rest of the tick; the next tick re-derives it
    console.error('[program-watchdog] unacted-message read failed:', (error && error.message) || error);
    return 0;
  }
  if (!candidates.length) return 0;
  // The caller's per-tick memo when wired (production always does); absent → read the rows.
  const escalated = typeof escalatedFor === 'function'
    ? escalatedFor(lane.programId)
    : escalatedMessageEventIds(handle(), lane.programId);
  let sent = 0;
  for (const event of candidates) {
    if (escalated.has(String(event.id))) continue;
    if (!isEmInstruction(event.payload, program)) continue;
    if (newestReportAt !== null && newestReportAt >= event.deliveredAtMs) continue; // acted on
    // ONE sentence, verbatim. `alert` is what lib/program/events-render.js#watchdogSentence
    // renders for a type it does not name, so the EM reads the sentence rather than a JSON dump.
    const text = `lane ${lane.slug} has not acted on your message from ${hhmmUtc(event.deliveredAtMs)} (event ${event.id}) — check it, or close the lane`;
    const ok = await sendAlert(lane.programId, {
      type: 'unacted_lane_message',
      lane: lane.slug,
      event_id: event.id,
      unacted_event_id: event.id,
      delivered_at: toIso(event.deliveredAtMs),
      alert: text,
    });
    if (ok) {
      escalated.add(String(event.id));
      sent += 1;
    }
  }
  return sent;
}

/** (e): the HOST-LOAD step and the state its episode is made of.
 * It lives at module level — `createWatchdog` calls it ONCE and holds the step — for this module's
 * function-size budget (docs/contributing/function-size.md): the step owns three pieces of in-memory
 * state (below) and both of its behaviours, and reads nothing from the watchdog beyond the two deps it
 * is handed here. Everything else about it is the closure's, verbatim.
 * The state, all LOST ON RESTART (the header's own accepted trade-off: a restart costs at most one
 * repeat alert per episode):
 *   * `hostAlerted` — true once this host-overload episode has produced its one alert;
 * * `belowSinceMs` — the tick at which `load1/cores` first came to or under CLEAR line, or null
 *     while it is above it, so the episode ends only once that has HELD for `loadClearHoldMs`;
 *   * `lastHostAlertAt` — the last alert per PROGRAM id, so no program hears `host_overloaded` twice
 *     inside `hostAlertMinGapMs` even when an episode ends and a new one opens in between.
 * The first two are inert while the flag is off (hostLoadStepLegacy reads neither); the map is only
 * written on the hysteresis path.
 * @param {object} deps
 * @param {Function|null} [deps.hostLoad] () => {load1, cores}|null — this host's latest sample
 * @param {Function} deps.sendAlert (programId, alert) => Promise<boolean> — the watchdog's one sink
 * @returns {Function} (hosting: Set<string>, at: number) => Promise<{load1, cores}|null>
 */
function createHostLoadStep({ hostLoad = null, sendAlert } = {}) {
  // True once this host-overload episode has produced its one alert.
  let hostAlerted = false;
  // the hysteresis state — see this factory's own header.
  let belowSinceMs = null;
  const lastHostAlertAt = new Map();

  /** (e) EXACTLY AS IT WAS BEFORE: load1/cores above the ratio while this machine hosts a lane →
   * one alert per episode, the episode ending the instant the ratio comes back to or under the alert
   * line. Kept verbatim as the `CTM_WATCHDOG_LOAD_HYSTERESIS=0` path, so turning the switch off
   * restores today's behaviour byte for byte rather than a re-implementation of it.
   */
  async function hostLoadStepLegacy(hosting, at) {
    const load = hostLoad ? callSafely(() => hostLoad()) : null;
    const load1 = load && Number.isFinite(Number(load.load1)) ? Number(load.load1) : null;
    const cores = load && Number.isFinite(Number(load.cores)) ? Number(load.cores) : null;
    const overloaded = load1 !== null && cores !== null && cores > 0
      && (load1 / cores) > WATCHDOG.loadPerCoreAlert && hosting.size > 0;
    if (!overloaded) {
      hostAlerted = false; // the episode is over
      return null;
    }
    if (hostAlerted) return null;
    let sent = false;
    for (const programId of hosting) {
      sent = (await sendAlert(programId, { type: 'host_overloaded', load1, cores })) || sent;
    }
    if (sent) hostAlerted = true;
    return { load1, cores };
  }

  /** (e) with hysteresis — the flood control for repeated
   * `host_overloaded` alerts.
   * The old step ended an episode the moment `load1/cores <= 1.5`, so a load sitting AT the threshold
   * opened a new episode on every rise. Two rules replace that:
   * * the episode ends (`hostAlerted = false`) only once `load1/cores <= loadPerCoreClear` (1.0) has
   *     held CONTINUOUSLY for `loadClearHoldMs` (15 min). A reading between the clear line and the
   *     alert line (1.0 < ratio <= 1.5) neither ends the episode nor alerts: it only resets the hold,
   *     because the hold is "at or under the CLEAR line", not "under the alert line";
   *   * a program is told at most once per `hostAlertMinGapMs` (2 h): `lastHostAlertAt` is read before
   *     each send and written only for a send that was accepted, so a program that gains a lane
   *     mid-episode, or an episode that ends and re-opens inside the gap, stays quiet.
   * The clear line holding is the ONLY thing that ends an episode (verbatim): a tick with no
   * readable sample, and a tick where this machine hosts no lane, both leave the episode exactly as it
   * is rather than re-arming it.
   */
  async function hostLoadStep(hosting, at) {
    if (!loadHysteresisEnabled()) return hostLoadStepLegacy(hosting, at);
    const load = hostLoad ? callSafely(() => hostLoad()) : null;
    const load1 = load && Number.isFinite(Number(load.load1)) ? Number(load.load1) : null;
    const cores = load && Number.isFinite(Number(load.cores)) ? Number(load.cores) : null;
    if (load1 === null || cores === null || cores <= 0) return null; // no reading this tick: no decision
    const perCore = load1 / cores;
    if (perCore > WATCHDOG.loadPerCoreClear) {
      belowSinceMs = null; // above the clear line: no hold is in progress
      if (perCore <= WATCHDOG.loadPerCoreAlert || hosting.size === 0 || hostAlerted) return null;
      let sent = false;
      for (const programId of hosting) {
        const lastAt = lastHostAlertAt.get(programId);
        // A missing entry means this program has never been told: send. A send that was refused is NOT
        // recorded, so the next tick retries it — the fact is level-triggered, as every alert here is.
        if (lastAt !== undefined && at - lastAt < WATCHDOG.hostAlertMinGapMs) continue;
        if (await sendAlert(programId, { type: 'host_overloaded', load1, cores })) {
          lastHostAlertAt.set(programId, at);
          sent = true;
        }
      }
      if (sent) hostAlerted = true;
      return sent ? { load1, cores } : null;
    }
    // At or under the clear line: the hold runs, and the episode ends only once it has held long enough.
    if (belowSinceMs === null) belowSinceMs = at;
    if (at - belowSinceMs >= WATCHDOG.loadClearHoldMs) hostAlerted = false; // the episode is over
    return null;
  }

  return hostLoadStep;
}

//
// The close follow-through walked ONE population: the lanes of the ACTIVE programs (`activeProgramIds`
// below, the same `state='active'` read the whole tick is built on). Two populations the owner sees in
// the sidebar were therefore never walked — and so never closed — by anything:
//
// a program ends only once EVERY one of its lanes has ended, so the close a lane's own
//        `lane_end` had DEFERRED (the lane was mid-turn — the common case) is ORPHANED at the instant
//        of the program's end: `listLanes` is only ever called for a `state='active'` row, so
//        such sessions can linger long after their programs ended.
// a `program_members` row with `role='tl'` and no lane at all (a leftover of the lane-duplicate
//        era) is still grouped by the sidebar
//        (lib/program/payload-program.js) and no step ever looked at it.
//
// Both are closable through the SAME primitive over the SAME gate (`closeStep` →
// lib/program/lane-close.js), so this is two READERS feeding the one close path — never a second way to
// close a session.
//
// WHY THEY ARE AT MODULE SCOPE RATHER THAN BESIDE `activeProgramIds`. That reader is a closure of
// `createWatchdog`, whose own-line budget (200, docs/contributing/function-size.md) is exactly full;
// a reader written beside it would push the function past the ratchet, and widening a ceiling is not
// the answer (the same lift `createHostLoadStep` and lib/program/watchdog-lane-steps.js already are).
// Each takes the CALLER's handle — resolved at the call site inside the tick's own try/catch, exactly
// as `activeProgramIds` reads the closure's `handle()` — and neither swallows: a query that throws is
// REPORTED by the tick and the rest of the tick still runs.

/** window: how long after a program ended its lanes are still walked. An INFERENCE about "long
 * enough". Exported so a test pins it. */
const ENDED_PROGRAM_CLOSE_WINDOW_MS = 7 * 24 * 3600e3;

/** (a)/ the programs that ENDED within `ENDED_PROGRAM_CLOSE_WINDOW_MS` of `at`. Read-only, and
 * deliberately narrow: only `state='ended'` (an ACTIVE program is walked by the tick's own loop, and a
 * `paused` one is not walked at all — rules out guessing at what a paused program still wants),
 * and only with a readable `ended_json.at` inside the window. A row whose `ended_json` is absent or
 * carries no `at` is excluded (SQL `NULL >= ?` is NULL, i.e. not true), never treated as "just ended".
 * @param {object} db the caller's core handle (already resolved — see the block header)
 * @param {number} at the tick's epoch ms
 * @returns {string[]} program ids, oldest end first (the query's own order is unspecified; the tick
 *   does not care, but a stable ORDER BY keeps a test's expectation readable)
 */
function recentlyEndedProgramIds(db, at) {
  if (!db || typeof db.prepare !== 'function') return [];
  const sinceIso = toIso((toMs(at) === null ? Date.now() : toMs(at)) - ENDED_PROGRAM_CLOSE_WINDOW_MS);
  return db.prepare(`SELECT id FROM programs
      WHERE state = 'ended' AND json_extract(ended_json, '$.at') >= ?
      ORDER BY json_extract(ended_json, '$.at') ASC, id ASC`)
    .all(sinceIso).map((row) => String(row.id));
}

/** (b)/ the `<programId>` TL members bound to no lane — the synthetic-lane shape `closeStep`
 * reads. A member is "unbound" when BOTH hold:
 * · its session is NOT the `ctm_session_id` of ANY lane (`program_lanes` across the whole database,
 *     not just this program: after a rebind the same session can be another program's lane session,
 *     and a session that IS a lane is that lane's to close — never a synthetic duplicate of it);
 *   · its `ticket_id` names no lane that is still OPEN (`ended_json IS NULL`). A non-empty ticket that
 *     names an open lane means the member IS that lane's TL (the ordinary case the lane loop owns); an
 *     empty/NULL ticket can name nothing. Either way the member is left to the lane loop.
 * The `role='tl'` clause is (b)'s own and "never an EM": `role='em'` rows — the program's
 * EMs — are never candidates, whatever else is true of them.
 * The GRACE is NOT applied here: the synthetic lane's `ended.at` is the membership's `joined_at`, so
 * `closeStep`'s existing `LANE_CLOSE_GRACE_MS` clause measures it (and its `parked`/`deferred`
 * placeholder path closes one that holds no process at once), exactly as it does for a real lane.
 * @param {object} db the caller's core handle (already resolved)
 * @param {string} programId
 * @returns {object[]} synthetic lanes, `{ticketId:'member:<session>', slug:'member', ctmSessionId,
 *   machineId:'', ended:{at:joined_at, by:'ctm', reason:'unbound_member'}, synthetic:true}`
 */
function unboundTlMembers(db, programId) {
  if (!db || typeof db.prepare !== 'function' || !programId) return [];
  return db.prepare(`SELECT m.ctm_session_id AS ctm_session_id, m.joined_at AS joined_at
      FROM program_members m
      WHERE m.program_id = ? AND m.role = 'tl'
        AND NOT EXISTS (SELECT 1 FROM program_lanes l WHERE l.ctm_session_id = m.ctm_session_id)
        AND NOT EXISTS (SELECT 1 FROM program_lanes l
                         WHERE l.ticket_id = m.ticket_id AND m.ticket_id <> '' AND l.ended_json IS NULL)
      ORDER BY m.joined_at ASC, m.ctm_session_id ASC`)
    .all(String(programId)).map((row) => memberOrphanLane(row));
}

/** The synthetic lane ONE unbound member closes through. Shape, verbatim: no `program_lanes` row
 * exists for it, so `closeStep` skips its `recordOutcome` write — the `lane close member:<id>`
 * line is the whole record — while every OTHER clause of the close (local, session, grace, the
 * runtime gate, the per-tick budget) reads it exactly as it reads a real lane.
 * @param {{ctm_session_id:string, joined_at:string|null}} row
 * @returns {object}
 */
function memberOrphanLane(row) {
  const ctmSessionId = String(row.ctm_session_id);
  return {
    ticketId: `member:${ctmSessionId}`,
    slug: 'member',
    ctmSessionId,
    machineId: '',
    ended: {
      at: row.joined_at === null || row.joined_at === undefined ? null : String(row.joined_at),
      by: 'ctm',
      reason: 'unbound_member',
    },
    synthetic: true,
  };
}

/** ONE guarded reader + one guarded close per entry — the disposition EVERY read in pass keeps:
 * a reader that throws costs its own entry set and nothing else (the caller's next line runs, and the
 * next tick re-derives the same level-triggered fact), and a `closeStep` that throws is reported per
 * entry. `reader` is a THUNK so the read itself (including the `handle()` call inside it) is inside
 * this guard, which is what makes "the read throws" a reported fact rather than an aborted tick.
 * @param {Function} reader () => object[] — one program's orphan lanes, already read
 * @param {Function} closeStep `(lane, at) => Promise<string|null>` — the tick's one close path
 * @param {number} at the tick's epoch ms
 * @param {string} readLabel the REPORT label for this reader ("<what> read failed:")
 * @returns {Promise<void>} never throws
 */
async function closeOrphanEntries(reader, closeStep, at, readLabel) {
  let entries = [];
  try {
    entries = reader();
  } catch (error) {
    // REPORT: ONE line for the unreadable set; the caller's next read still runs, and the next tick
    // re-derives the same level-triggered fact
    console.error(`[program-watchdog] ${readLabel}`, (error && error.message) || error);
    return;
  }
  for (const entry of entries || []) {
    try {
      await closeStep(entry, at);
    } catch (error) {
      // REPORT: the close is level-triggered — a failure for one entry is retried on a later tick
      console.error('[program-watchdog] orphan close step failed:', (error && error.message) || error);
    }
  }
}

/** the ONE-TIME, idempotent
 * release of the ADOPTED ended lanes already on disk.
 * Releases an adopted lane at the moment its EM ENDS it, but the rows the census found were
 * ended BEFORE that rule existed, so their `ended_json` carries no `release` and the follow-through kept
 * closing the owner's own conversations. This pass writes the release the END would have
 * written: `ended.release = { at, by:'ctm', cause:'backfill_adopted' }` — the same field, the same
 * single `programLaneUpdate` writer, the same spelling `RELEASE_CAUSES` names.
 * Idempotent by construction: `laneOwnsSession` is asked FIRST, so a row already released is skipped and
 * a second run releases 0. Only LOCAL rows (`machine_id` empty —) are touched; a REMOTE row's
 * session is not this process's to release. Every row is guarded on its own and a failure is REPORTED
 * and skipped, so one unreadable row never costs the pass; a failure of the SELECT itself releases
 * nothing and the next tick tries again.
 * The membership row goes ONLY when it is still THIS lane's program's: a session since adopted into
 * another program keeps that membership (its program still wants it). The lane's binding column is never
 * touched.
 * @param {object} deps
 * @param {Function} deps.handle () => core db handle
 * @param {Function} deps.store the program store's mutation door `(op, args) => Promise`
 * @param {number} deps.at the tick's epoch ms (the release's `at`)
 * @returns {Promise<{released:number}>} how many rows gained a release record this run
 */
async function backfillAdoptedRelease({ handle, store, at } = {}) {
  if (typeof store !== 'function') return { released: 0 };
  let rows = [];
  try {
    rows = handle().prepare(`SELECT ticket_id, program_id, ctm_session_id, machine_id, ended_json, model_choice_json
        FROM program_lanes WHERE ended_json IS NOT NULL`).all();
  } catch (error) {
    // REPORT: the whole pass is skipped this tick; nothing was written, and the next tick reads again.
    console.error('[program-watchdog] adopted release backfill read failed:', (error && error.message) || error);
    return { released: 0 };
  }
  const atIso = toIso(at);
  let released = 0;
  for (const row of rows || []) {
    try {
      if (String(row.machine_id == null ? '' : row.machine_id).trim()) continue; // local rows only
      if (!isAdoptedLane(row)) continue; // the owner's own conversation, not a spawned lane
      if (!laneOwnsSession(row)) continue; // already released — the idempotence clause
      const ended = safeJsonParse(row.ended_json);
      if (!ended || typeof ended !== 'object') continue;
      ended.release = { at: atIso, by: 'ctm', cause: 'backfill_adopted' };
      await store('programLaneUpdate', {
        ticketId: row.ticket_id, endedJson: JSON.stringify(ended), updatedAt: atIso,
      });
      // This pass is a seventh `ended_json` writer (it stamps
      // `release` on an already-ended lane), so it records the ledger row too — the row already exists
      // and is upserted, and the `release` facts (its `endProgram` reason) never turned one into a
      // model failure. Never lets the ledger fail the pass.
      await recordLaneOutcome(row.ticket_id, { db: handle() });
      const sessionId = row.ctm_session_id == null ? '' : String(row.ctm_session_id).trim();
      if (sessionId) {
        const member = handle().prepare('SELECT program_id, ticket_id FROM program_members WHERE ctm_session_id = ?').get(sessionId);
        // Only THIS lane's program's membership goes: a session re-adopted elsewhere keeps that program.
        if (member && String(member.program_id) === String(row.program_id)) {
          await store('programMemberDelete', { ctmSessionId: sessionId });
        }
      }
      released += 1;
    } catch (error) {
      // REPORT: one unreadable/unwritable row is skipped; the rest of the pass still runs.
      console.error('[program-watchdog] adopted release backfill row failed:', (error && error.message) || error);
    }
  }
  // ONE line per pass — and only when the pass had something to release. The tick's console.info
  // channel is "one line per close attempt" (pinned by tests/program-watchdog-lane-close.test.js),
  // so a process whose ended lanes are all spawned/released already (the ordinary restart)
  // stays silent instead of adding a `released=0` line to every tick. A pass that releases anything
  // names the count, which is the fact the field check greps for.
  if (released > 0) console.info(`[program-watchdog] adopted release backfill: released=${released}`);
  return { released };
}

/** The stores already walked by `backfillAdoptedRelease` — the pass is once per PROCESS, and the
 * store function is the identity it is keyed on (a WeakSet, so a store that goes out of scope is
 * collectable and a test's own store is never confused with another's).
 */
const BACKFILLED_STORES = new WeakSet();

/** two orphan populations, closed through the tick's OWN `closeStep` — the one call the tick makes
 * for them (module scope: `createWatchdog#tickOnce` is at its own-line budget, and this is the seam
 * lib/program/watchdog-lane-steps.js was already lifted along).
 * 1. Every ACTIVE program's unbound TL members (`unboundTlMembers`) —;
 *   2. every program that ENDED inside `ENDED_PROGRAM_CLOSE_WINDOW_MS`, walking its ENDED lanes and
 * its unbound members —. An OPEN lane is never passed to the closer here (its EM ends
 *      it), and an ended program older than the window is not scanned at all.
 * Nothing here decides anything: eligibility (local, session, keep window, grace, anti-flap, gate,
 * per-tick budget) is `closeStep`'s, unchanged. The readers only pick the candidates.
 * @param {object} deps
 * @param {Function} deps.handle () => core db handle — the tick's own reader
 * @param {{closeStep:Function}} deps.laneSteps the tick's lane-close steps
 * @param {string[]} deps.programs the ACTIVE program ids this tick already read
 * @param {number} deps.at the tick's epoch ms
 * @param {Function} [deps.store] the program store's mutation door — one-time backfill runs on
 *   the FIRST pass this process makes, BEFORE any candidate is offered a close
 * @returns {Promise<void>}
 */
async function closeOrphanStep({ handle, laneSteps, programs, at, store } = {}) {
  // the one-time release of the adopted ended lanes already on disk, before the orphan pass
  // below can offer any of them to the closer — a released lane is skipped by `closeStep` itself.
  if (typeof store === 'function' && !BACKFILLED_STORES.has(store)) {
    BACKFILLED_STORES.add(store);
    await backfillAdoptedRelease({ handle, store, at });
  }
  if (!laneSteps || typeof laneSteps.closeStep !== 'function') return;
  const closeStep = (lane, when) => laneSteps.closeStep(lane, when);
  for (const programId of programs || []) {
    await closeOrphanEntries(() => unboundTlMembers(handle(), programId), closeStep, at, 'unbound member read failed:');
  }
  // The ended-program read is the pass's OWN guard: an unreadable set costs the orphan pass only.
  let endedPrograms = [];
  try {
    endedPrograms = recentlyEndedProgramIds(handle(), at);
  } catch (error) {
    // REPORT: this tick's orphan pass is skipped; every other step of the tick has already run
    console.error('[program-watchdog] ended program read failed:', (error && error.message) || error);
    return;
  }
  for (const programId of endedPrograms) {
    await closeOrphanEntries(
      () => listLanes(handle(), programId).filter((lane) => lane.ended),
      closeStep, at, 'ended program lane read failed:',
    );
    await closeOrphanEntries(
      () => unboundTlMembers(handle(), programId),
      closeStep, at, 'ended program member read failed:',
    );
  }
}

/** Build the watchdog over injected deps.
 * @param {object} deps
 * @param {object|Function} deps.db a READ handle (or a getter) holding the program tables
 * @param {Function} deps.store the program store's single owner mutation: store(op, args)
 * @param {{onWatchdogAlert:Function}} deps.router the event router (`onWatchdogAlert({programId, alert})`)
 * @param {Function} [deps.now] () => Date | number (epoch ms)
 * @param {Function} [deps.lastActivityAt] (sessionId) => epoch ms|null — the platform's last output /
 *   input / tool activity for a session; null when the session is unknown or silent
 * @param {Function} [deps.readLandingJob] (jobId, lane) => job|null — the queue's own job record
 * @param {Function} [deps.readRunnerAlive] (lane) => boolean|null — is the lane's landing
 *   root's runner alive? `false` = provably dead, so a non-terminal job is no longer "in flight";
 * `true`/`null` keep the exemption. Absent → the state-only answer (lib/program/
 *   watchdog-wiring.js#createReadRunnerAlive builds the production one)
 * @param {Function} [deps.mainDivergence] () => ({ahead, since_ms}|null) | Promise<{ahead, since_ms}|null>
 * — commits local main is ahead of origin/main, and when that divergence was first observed (
 * local machine only in v1). May be ASYNC (the production reader is fork-free and brokered); a
 *   rejection counts as `null`, exactly as a synchronous throw does.
 * @param {Function} [deps.hostLoad] () => {load1, cores}|null — this host's latest sample
 * @param {Function} [deps.closeDue] (nowMs) => Promise<string[]> — batch close rule
 * @param {Function} [deps.runBatchLoop] (nowMs) => Promise<object> — batch loop
 *   (lib/program/batch-loop.js#runBatchLoopOnce): started DETACHED, one at a time, after `closeDue`
 * @param {Function} [deps.reconcile] (nowMs) => Promise<object> — pool reconciler
 *   (lib/program/reconcile.js#reconcileOnce): AWAITED after the batch loop, every tick
 * @param {object|Function} [deps.groupSync] — session-group replicator: either the replicator
 *   itself (lib/session-group-sync.js#sessionGroupSync()) or a THUNK returning it, resolved at TICK
 *   time. Its `tick()` is AWAITED beside the reconciler and reported as `groups`; a thunk that answers
 *   null (an unconfigured process) and anything without a `tick` function are both simply ignored
 * @param {Function} [deps.machineEvidence] (sessionId) => {known, reachable, updatedAtMs} —
 *   machine reading for a lane hosted elsewhere (lib/program/board.js#machineEvidenceFor); a lane with
 *   no evidence this tick neither advances nor decays its stall count
 * @param {Function} [deps.closeLaneSession] `(lane, deps, opts) => Promise<{state:string}>` —
 *   close primitive (lib/program/lane-close.js#closeLaneSession, bound by lib/program/watchdog-wiring.js
 *   to the runtime closer below). Absent → no ended lane is ever closed here
 * @param {Function} [deps.closeLaneRuntime] `(sessionId, {now}) => Promise<{state:string}>` — the ONE
 *   owner close (server/parts/39-handle-kill.js#closeLaneRuntime) handed to the primitive per call.
 *   Absent → no ended lane is ever closed here either
 * @param {Function} [deps.laneLiveness] (sessionId) => {state:'live'|'parked'|'deferred'|'absent'}|null
 * liveness reader (lib/program/lane-liveness.js over the runtime session map).
 *   Absent → every lane reads "unknown", which never closes and never nudges
 * @param {Function} [deps.sessionStatusFor] (sessionId) => 'running'|'idle'|'needs_you'|'stalled'|
 *   'exited'|null — the status LEDGER's verdict, the same reader the board uses. It is what makes
 * stage `idle` reachable here; absent → a lane can never read `idle`
 * @param {Function} [deps.lifecycleConfig] () => object — accepted and IGNORED: the close gate is now
 * lib/program/lane-close.js#laneCloseBlockers, which consults no parker policy. Kept in the
 *   signature so existing wiring and tests keep passing it
 * @param {Record<string, string|undefined>} [deps.env] — the environment switch
 *   (`CTM_PROGRAM_UNACTED_MESSAGE_ALERT`) is read from; absent → `process.env`, exactly as
 *   `loadHysteresisEnabled` reads its own flag
 * @param {number} [deps.unactedWindowMs] — window override (default UNACTED_LANE_MESSAGE_MS,
 *   30 min); tests shrink or grow it without touching the shipped constant
 * @param {Function} [deps.agentActivityMsFor] (sessionId) => number|null — the session's
 *   AGENT-authored progress only (see lib/program/watchdog-lane-steps.js#silenceStep)
 * @param {Function} [deps.liveWorkerIdsFor] (laneSessionId) => string[]
 * @param {Function} [deps.ledgerRunningFor] (sessionId) => boolean
 * @param {Function} [deps.lastLaneSilenceAtMs] (db, ticketId, which) => number|null —
 *   durable receipt read. All four reach `createLaneCloseSteps` through the spread below (they are
 * optional there, and an unwired process keeps exactly the tick)
 */
function createWatchdog(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : (deps.store && deps.store.mutate);
  if (typeof store !== 'function') throw new TypeError('program/watchdog: deps.store (op, args) is required');
  if (deps.db === undefined || deps.db === null) throw new TypeError('program/watchdog: deps.db is required');
  if (!deps.router || typeof deps.router.onWatchdogAlert !== 'function') {
    throw new TypeError('program/watchdog: deps.router.onWatchdogAlert is required');
  }
  const router = deps.router;
  const lastActivityAt = typeof deps.lastActivityAt === 'function' ? deps.lastActivityAt : () => null;
  const readLandingJob = typeof deps.readLandingJob === 'function' ? deps.readLandingJob : null;
  const mainDivergence = typeof deps.mainDivergence === 'function' ? deps.mainDivergence : null;
  const hostLoad = typeof deps.hostLoad === 'function' ? deps.hostLoad : null;
  // (T3): the stall escalation hook. The watchdog owns the COUNT; whether a stall
  // escalates a lane's model is lib/program/escalation.js's decision, so the tick only reports the
  // fact and never acts on its own ("none acts on its own except escalation").
  const onStallEscalate = typeof deps.onStallEscalate === 'function' ? deps.onStallEscalate : null;
  // (v30): the NO-PROGRESS takeover (T7) hook — the one step
  // beside the stall escalation that rides this tick. The tick owns only the CALL (once per non-ended
  // lane); whether a lane stopped making progress is lib/program/no-progress-takeover.js's decision.
  // Absent → exactly today's tick (the branch in tickOnce is skipped).
  const onNoProgressCheck = typeof deps.onNoProgressCheck === 'function' ? deps.onNoProgressCheck : null;
  // the program batch's close rule. It runs on THIS tick — the
  // watchdog's existing loop — rather than on a timer of its own, exactly as the stall/wait/divergence
  // steps do: `closeDue(nowMs)` is lib/program/batch.js's sweep, injected so this module keeps owning
  // no batch logic. Absent → no batch is ever swept by the watchdog (a caller that never wires one
  // behaves exactly as before).
  const closeDue = typeof deps.closeDue === 'function' ? deps.closeDue : null;
  // the program BATCH LOOP — integrate a closed batch, hand
  // its one gate's verdict to the verdict handler, and reconcile a submitted landing job back onto the
  // batch row. It rides THIS tick, right after the close rule, for the same reason close rule
  // does: the watchdog already owns a 60 s loop, so the batch needs no timer of its own.
  //
  // IT IS STARTED DETACHED AND AT MOST ONE AT A TIME. One turn of the loop runs a batch commit's
  // pre-commit hook — the batch's ONE full gate, minutes to hours — so awaiting it inside
  // the tick would stall every other check for the length of a gate. `startBatchLoop` therefore
  // returns at once; the single in-flight flag is what "one loop at a time" means in this process
  // (a second tick while a loop is running is a no-op, exactly like the tick's own overlap guard), and
  // a rejection is REPORTED and swallowed — the next tick re-derives the same level-triggered fact.
  const runBatchLoop = typeof deps.runBatchLoop === 'function' ? deps.runBatchLoop : null;
  // the lane-trial GUARDRAIL rides THIS tick — read each ACTIVE program's live trial and pause arm B once
  // two of its landings have been reverted (lib/lane-trial/guardrail.js). The step carries its own
  // per-trial throttle map (built here, so it lives exactly as long as this watchdog) and its own
  // REPORT-and-continue disposition; both seams default to the real modules, so an unwired caller still
  // ticks and simply finds no trial. `guardrailDeps()` is read per call for the live handle.
  const guardrailStep = require('../lane-trial/guardrail').createGuardrailStep({
    applyGuardrail: typeof deps.guardrail === 'function' ? deps.guardrail : undefined,
    readLiveTrial: typeof deps.readLiveTrial === 'function' ? deps.readLiveTrial : undefined,
    evalMs: Number.isFinite(Number(deps.guardrailEvalMs)) && Number(deps.guardrailEvalMs) > 0 ? Number(deps.guardrailEvalMs) : undefined,
    guardrailDeps: typeof deps.guardrailDeps === 'function'
      ? deps.guardrailDeps
      : () => ({ db: handle(), router, now: () => new Date(nowMs()).toISOString() }),
  });
  // the POOL RECONCILER rides
  // this same tick — it re-sends a `joining` lane's join with the same delivery id, digests this
  // machine's claims against each home, and sweeps the inbox. It is AWAITED (unlike the batch loop)
  // because every branch of it is bounded by one peer deadline and it is the thing that ends a saga;
  // a failure is REPORTED and swallowed, and the next tick re-derives the same level-triggered fact.
  // Absent → exactly the tick (no reconciler is built by a caller that does not wire one).
  const reconcile = typeof deps.reconcile === 'function' ? deps.reconcile : null;
  // the machine-evidence reader the stall step consults before it counts OR decays. `(sessionId)
  // => {known, reachable, updatedAtMs}` (lib/program/board.js#machineEvidenceFor, resolved through
  // lib/program/watchdog-wiring.js#createMachineEvidence). Absent → every lane reads as local evidence.
  const machineEvidence = typeof deps.machineEvidence === 'function' ? deps.machineEvidence : null;
  // the SPEND reader the budget step sums today's dollars with — the SAME async dep
  // lib/program/board.js takes (`({sessionIds, sinceMs, nowMs}) => {total_usd, ...}`), wired in
  // lib/program/watchdog-wiring.js. Absent → the step is SKIPPED (it reports `no_spend_reader`) rather
  // than guessing a number; nothing else about the tick changes, which is why an unwired process's
  // summary is byte-for-byte the one it always was.
  const readProgramSpend = typeof deps.readProgramSpend === 'function' ? deps.readProgramSpend : null;
  // + here: the per-lane PARTICIPANT steps —
  // (a)'s stall counter and (b)'s resolved-dependency alert — built ONCE here over this
  // closure's own deps and the episode state those two steps de-dup on, so `createWatchdog` keeps its
  // own-line budget (their bodies and comments live in lib/program/watchdog-participants.js). The
  // step's activity reader is `createLaneCloseSteps`'s too, so exactly one rule measures a lane's idle.
  const { laneActivityMs, stallStep, waitStep } = createParticipantSteps({
    store, sendAlert, machineEvidence, lastActivityAt, handle, readLandingJob,
    readRunnerAlive: deps.readRunnerAlive, WATCHDOG, jobSettledAtMs,
  });
  // + the lane-lifecycle
  // steps over the caller's readers and the sinks this closure owns (`enqueueProgramEvent` is this
  // module's own program-event writer, passed as a value so the nudge is the ONE door — see below).
  const laneSteps = createLaneCloseSteps({ ...deps, sendAlert, laneActivityMs, inFlightLandingJob, enqueueProgramEvent });
  // the restart-survival reconciler — the lane-resume + worker-strand
  // steps, composed by lib/program/watchdog-wiring-deps.js#createSurvivalStep. Absent, the tick is
  // byte-for-byte the one it always was (no summary key changes; the step returns its own counts).
  const survivalStep = typeof deps.survivalStep === 'function' ? deps.survivalStep : null;

  function handle() {
    return typeof deps.db === 'function' ? deps.db() : deps.db;
  }

  // Per-programId memo for "already escalated" set, so the program's alert
  // rows are scanned once per tick (`clear()`ed in `tickOnce`) rather than once per lane. It holds the Set
  // the step mutates, so a row this tick escalated is still seen by the later lanes in the same tick.
  const escalatedMemo = new Map();
  function escalatedFor(programId) {
    const key = String(programId);
    const hit = escalatedMemo.get(key);
    if (hit) return hit;
    const set = escalatedMessageEventIds(handle(), programId);
    escalatedMemo.set(key, set);
    return set;
  }

  function nowMs() {
    if (typeof deps.now !== 'function') return Date.now();
    const value = deps.now();
    if (value instanceof Date) return value.getTime();
    return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
  }

  // The divergence episode already alerted for (its `since_ms`), or null.
  let mainEpisode = null;
  // The `since_ms` this tick observed, kept so a dep that reports `{ahead}` alone still has a stable
  // episode key (the first tick that saw the divergence).
  let mainSince = null;

  // the same disposition for a
  // dep that returns a PROMISE. A rejection is "no evidence this tick" — never a dead watchdog, and
  // never a tick that aborts before the remaining steps. An unhandled rejection anywhere in the tick
  // would be worse than the fact it replaced.
  async function callSafelyAsync(fn) {
    try {
      return await fn();
    } catch {
      // expected: an async dep (the divergence reader's brokered git) may reject; see callSafely
      return null;
    }
  }

  // one batch loop at a time in this process. True from the moment a loop is started until its
  // promise settles; a tick that sees it set does nothing (the loop already holds its own batches).
  let batchLoopRunning = false;

  /**
   * Start one turn of the batch loop DETACHED (see `runBatchLoop` above): the tick returns at once and
   * a rejection is REPORTED, never thrown into the tick. `Promise.resolve().then(...)` keeps the call
   * itself synchronous, so the flag is set — and the tick unblocked — before any dep runs.
   * @returns {boolean} true when this call started a loop, false when one was already in flight
   */
  function startBatchLoop(nowMs) {
    if (batchLoopRunning) return false;
    batchLoopRunning = true;
    Promise.resolve()
      .then(() => runBatchLoop(nowMs))
      .catch((error) => {
        // REPORT: the loop's own failures are per-batch and already recorded on the batch rows; this is
        // the last-resort tail (a dep that threw outside its own guard). The next tick tries again.
        console.error('[program-watchdog] batch loop failed:', (error && error.message) || error);
      })
      .finally(() => {
        batchLoopRunning = false;
      });
    return true;
  }

  /** Every ACTIVE program id. Ad-hoc read: store-read.js has no program-list reader (events.js does
   *  the same), and a database that never ran a program has no `programs` table at all. */
  function activeProgramIds() {
    try {
      return handle().prepare("SELECT id FROM programs WHERE state = 'active'").all().map((row) => String(row.id));
    } catch {
      // expected: no programs table yet — an empty program set has nothing to watch
      return [];
    }
  }

  /** One alert into the router. @returns {Promise<boolean>} true when the router accepted it */
  async function sendAlert(programId, alert) {
    try {
      await router.onWatchdogAlert({ programId, alert });
      return true;
    } catch (error) {
      // REPORT: a refused enqueue must not take the tick down; the fact is level-triggered, so the
      // next tick re-derives it (the de-dup mark is only set on true, i.e. it is retried).
      console.error('[program-watchdog] alert enqueue failed:', (error && error.message) || error);
      return false;
    }
  }

  /** (c) as narrowed by local main ahead of origin/main for more than mainDivergedMs → one
   * alert per episode, to the active programs that hold at least one OPEN lane and to no one else.
   * @param {number} at the tick clock
   * @param {Set<string>} withOpenLanes programIds with ≥1 lane that has not ended (any machine)
   */
  async function divergenceStep(at, withOpenLanes) {
    // awaited through the ASYNC-safe wrapper. A sync dep still works (await on a
    // non-promise is the value), and a rejecting one counts as `null` instead of failing the tick.
    const diverged = mainDivergence ? await callSafelyAsync(() => mainDivergence()) : null;
    const ahead = diverged && Number.isFinite(Number(diverged.ahead)) ? Number(diverged.ahead) : null;
    if (ahead === null || ahead < 1) {
      mainSince = null; // the episode is over
      mainEpisode = null;
      return null;
    }
    const reportedSince = toMs(diverged.since_ms);
    // A dep that reports `{ahead}` alone still gets a stable episode key: the first tick that saw it.
    const since = reportedSince === null ? (mainSince === null ? at : mainSince) : reportedSince;
    mainSince = since;
    if (mainEpisode === since || at - since <= WATCHDOG.mainDivergedMs) return null;
    // the recipients are the ACTIVE programs with an open lane — the EM who can act on a
    // diverged main. With NONE the step sends nothing and leaves `mainEpisode` unset even though the
    // 60 min threshold has passed, so the same episode stays alertable: a program that gains its
    // first open lane mid-episode hears it on the next tick rather than being skipped for the hour.
    const recipients = activeProgramIds().filter((programId) => withOpenLanes.has(programId));
    if (!recipients.length) return null;
    let sent = false;
    for (const programId of recipients) {
      sent = (await sendAlert(programId, { type: 'main_diverged', ahead, since: toIso(since) })) || sent;
    }
    if (sent) mainEpisode = since;
    return { ahead, since, recipients: recipients.length };
  }

  /** (e): the host-load step, built ONCE with its own episode state — see
   * lib/program/watchdog.js#createHostLoadStep, which holds `hostAlerted` / `belowSinceMs` /
   * `lastHostAlertAt` (they were this closure's own before the split; nothing about their behaviour
   * moved). `sendAlert` is this closure's one alert sink, so the step reaches the router exactly as it
   * did when it was defined here.
   */
  const hostLoadStep = createHostLoadStep({ hostLoad, sendAlert });

  /** One tick, level-triggered: read the world and act on what it says now. Every program's live
   * lanes (stage not `ended`) are examined for (a) and (b); (c) and (e) are machine-level and
   * evaluated once per tick. (c) is machine-level in its TRIGGER only — scopes its recipients to
   * the programs with an open lane, which is `withOpenLanes`.
   * The tick also runs the program batch's close rule when a `closeDue` dep is
   * wired, and counts the batches it closed as `batches`.
   * And it runs the pool reconciler when one is wired, reporting its own summary as
   * `reconcile`. That key is present ONLY when a reconciler is wired, so an unwired watchdog's summary
   * is the four keys it has always had.
   * An ENDED lane is no longer skipped
   * outright — `closeStep` runs for it (the follow-through close), and an un-ended lane additionally
   * gets `idleDoneStep` after its stall and wait checks. Neither changes the summary's shape, and with
   * no `closeLaneSession` wired the ended-lane branch does nothing at all.
   * @returns {Promise<{programs:number, lanes:number, alerts:number, batches:number, reconcile?:object, groups?:object}>}
   *   counts of what this tick looked at and sent (the per-alert detail is on the router, which is the
   *   single sink)
   */
  async function tickOnce() {
    const at = nowMs();
    const summary = { programs: 0, lanes: 0, alerts: 0, batches: 0 };
    const hosting = new Set();
    // the programs with ≥1 OPEN lane, collected in the same lane loop as `hosting` — an
    // UNENDED lane counts wherever it runs, so `machine_id` ('' = the hub, else a box) is
    // deliberately not consulted here. This is divergenceStep's recipient set.
    const withOpenLanes = new Set();
    const programs = activeProgramIds();
    summary.programs = programs.length;
    // the per-tick close budget starts full on EVERY tick and is shared across programs
    // (it is spent in the lane loop below), so "at most 2 automatic closes per tick" is a property of
    // the tick, not of one program's lane list.
    laneSteps.beginTick();
    // The escalation memo is exactly one tick long.
    escalatedMemo.clear();
    for (const programId of programs) {
      let lanes = [];
      try {
        lanes = listLanes(handle(), programId);
      } catch (error) {
        // REPORT: one unreadable program must not cost every other program its tick.
        console.error('[program-watchdog] lane read failed:', (error && error.message) || error);
        continue;
      }
      for (const lane of lanes) {
        if (lane.ended) {
          // an ended lane has no stage to watch, but its SESSION may still be up —
          // this is the follow-through `lane_end` could not complete. Every other step keeps exactly
          // its old behaviour for an ended lane (it is not counted, not hosted, not stalled).
          try {
            await laneSteps.closeStep(lane, at);
          } catch (error) {
            // REPORT: the close is level-triggered — a failure here is retried on a later tick
            console.error('[program-watchdog] lane close step failed:', (error && error.message) || error);
          }
          continue;
        }
        summary.lanes += 1;
        withOpenLanes.add(programId); // this program has a lane that has not ended
        // `machine_id` '' means the HUB — this machine. That is how a lane is known to be
        // hosted here without a machine identity on this process.
        if (!lane.machineId) hosting.add(programId);
        try {
          const reports = latestReports(handle(), lane.ticketId, 5);
          // the status LEDGER's verdict and the lane's liveness are passed exactly as
          // lib/program/board.js passes them, so the tick and the board can never disagree about what
          // stage a lane is in — rows 8-10 were unreachable here while `sessionStatusFor` was
          // unwired, which is what made nudge impossible to reach.
          const stage = computeLaneStage(lane, reports, () => false, laneSteps.sessionStatusOf(lane), laneSteps.livenessOf(lane));
          const stallCount = await stallStep(lane, stage, reports, at);
          // T3: at the alert threshold the count is handed to the escalation hook. It may
          // be async; a rejection is logged, never allowed to abort the rest of the tick.
          if (onStallEscalate && stallCount >= WATCHDOG.stallAlertAt) {
            const outcome = onStallEscalate({ lane, stallCount, reports });
            if (outcome && typeof outcome.catch === 'function') {
              outcome.catch((error) => console.error('[program-watchdog] stall escalation failed:', (error && error.message) || error));
            }
          }
          // (v30): the NO-PROGRESS takeover (T7) — one call
          // per NON-ENDED lane per tick, right after the stall step. It is async (it reads the lane's
          // marker, git HEAD and the usage ledger through the read pool), so — exactly like
          // `onStallEscalate` above — the promise's rejection is logged and never awaited: a slow
          // ledger read can never delay the tick past its budget.
          if (onNoProgressCheck) {
            const outcome = onNoProgressCheck({ lane, reports });
            if (outcome && typeof outcome.catch === 'function') {
              outcome.catch((error) => console.error('[program-watchdog] no-progress check failed:', (error && error.message) || error));
            }
          }
          await waitStep(lane, reports, at);
          // beside the stall check — the lane is alive and quiet with nothing pending.
          await laneSteps.idleDoneStep(lane, stage, reports, at);
          // the silence episode — one nudge, at
          // most one EM push, deduped by its program_events row (CTM_LANE_SILENCE).
          await laneSteps.silenceStep(lane, stage, reports, at);
          // a lane held on a
          // blocking dialog 15 min without an answer gets ONE owner question (deduped by dialog_id
          // through its own durable receipt), so a dialog no EM or EM-tool can clear still reaches the
          // owner. It asks and records; it never presses a key.
          await laneSteps.dialogOwnerStep(lane, stage, reports, at);
          // the BOUNDED HOLD — a push
          // row to this program's EM that CTM has retried and failed to deliver for 15 min gets ONE owner
          // question (deduped by the held row id through its own durable receipt). No gate is relaxed: the
          // row is still held and the drain still owns its delivery.
          await laneSteps.emHeldOwnerStep(lane, stage, reports, at);
          // the STUCK-SCREEN notice — a lane
          // that has sat on a screen CTM did not answer (a menu, a generic dialog, or a screen the resume
          // hard ceiling gave up on) for 2 min writes ONE `lane.resume_blocked` row to its EM, deduped by
          // (session, launch generation, screen fingerprint) through that row itself.
          await laneSteps.resumeBlockedStep(lane, stage, reports, at);
          // the lane REPORTED DONE and
          // nobody answered. The idle nudge above measures silence; this pair measures a `ready` report
          // the EM never acted on — the lane is ended after LANE_READY_CLOSE_MS with nothing pending
          // (`readyCloseStep`, no alert), and only a lane left open is nudged, once per newest-report id
          // (`readyOpenStep`). One call, so createWatchdog's own-line budget is untouched. (An ended lane
          // never reaches here: the `lane.ended` branch above continues past this block.)
          await laneSteps.readyStep(lane, reports, at);
          // and beside them — was this live lane ever told something by its EM that it
          // never acted on? The step alerts the EM once per such message, never re-sends it.
          await unactedLaneMessageStep({
            handle, sendAlert, lane, reports, at, env: deps.env, windowMs: deps.unactedWindowMs,
            escalatedFor,
          });
        } catch (error) {
          // REPORT: a failed write for one lane leaves the counter one tick behind, never the watchdog
          console.error('[program-watchdog] lane tick failed:', (error && error.message) || error);
        }
      }
    }
    // the lane-trial guardrail, one pass over the ACTIVE programs,
    // throttled per trial inside the step. It never touches `summary` (whose four-key shape callers
    // pin) and its failures are REPORTED, never thrown into the tick.
    await guardrailStep({ programs, handle, at });
    // the two orphan populations — the ended lanes of the programs that
    // RECENTLY ENDED and the TL members bound to no lane. Same close primitive, same gate,
    // same grace and budget; module scope so THIS function keeps its own-line budget.
    await closeOrphanStep({ handle, laneSteps, programs, at, store });
    // the question deadline, on the SAME 60 s tick (see questionStepOnce).
    await questionStepOnce({ store, handle, sendAlert, at });
    // the level-triggered restart-survival reconciler — resume absent/parked/deferred lanes, and settle or
    // nudge a pre-boot delegated worker so its lead is never stranded. A failure is REPORTED, never
    // thrown into the tick.
    if (survivalStep) { try { await survivalStep(at); } catch (error) { console.error('[program-watchdog] survival step failed:', (error && error.message) || error); } }
    // the daily-budget alert, on the SAME tick — ONE `watchdog.alert` per program per
    // UTC day, on the SAME async spend dep the board reads. AWAITED (the tick is async, so it can be),
    // and its only effect is the alert row: nothing here ends, parks, re-models or re-staffs a lane.
    // The step's own `reason` (flag off / no reader / a failed read) is deliberately NOT a new summary
    // key — the tick's shape is pinned by callers — but it is returned, so a test can read it.
    const budget = await budgetStepOnce({
      programIds: programs, handle, sendAlert, readProgramSpend, at, env: deps.env,
    });
    summary.alerts += budget.alerts;
    if (await divergenceStep(at, withOpenLanes)) summary.alerts += 1;
    if (await hostLoadStep(hosting, at)) summary.alerts += 1;
    // the program batch's close rule rides THIS tick — the watchdog
    // already owns a 60 s loop, so the batch needs no timer of its own. `closeDue` is
    // lib/program/batch.js's sweep; the watchdog only calls it with the tick's clock. A failure is
    // REPORTED and swallowed: the batches stay open and the next tick retries, which is exactly the
    // level-triggered behaviour every other step here has.
    if (closeDue) {
      try {
        const closed = await closeDue(at);
        summary.batches = Array.isArray(closed) ? closed.length : 0;
      } catch (error) {
        console.error('[program-watchdog] batch closeDue failed:', (error && error.message) || error);
      }
    }
    // right after the close rule, the batch LOOP — integrate the closed
    // batches, hand each one's gate verdict to the verdict handler, and reconcile the batches already
    // waiting on a landing job. DETACHED and single-flight (`startBatchLoop`): one turn of the loop
    // runs a batch commit's pre-commit hook, which IS the batch's one full gate and takes minutes to
    // hours, so the tick must never wait on it. `runBatchLoop` is optional and its absence is exactly
    // the behaviour: no batch is ever integrated by the watchdog.
    if (runBatchLoop) startBatchLoop(at);
    // the pool reconciler, on the same tick — re-send a `joining` lane's join
    // (same delivery id), digest this machine's claims against their homes, sweep the inbox. It is
    // AWAITED: every branch is bounded by one peer deadline (lib/program/peer-transport.js
    // #PEER_DEADLINE_MS), and unlike the batch loop it is the thing that ENDS a saga, so deferring it
    // would only add a tick of latency. A failure is REPORTED, never thrown into the tick.
    if (reconcile) {
      try {
        summary.reconcile = await reconcile(at);
      } catch (error) {
        summary.reconcile = null; // REPORT: the tick's shape stays stable; the next tick re-derives it
        console.error('[program-watchdog] reconcile failed:', (error && error.message) || error);
      }
    }
    // the session-group replicator, right
    // beside the reconciler and under the exact same rule — AWAITED on this tick, REPORTED on failure,
    // never thrown into the tick. The dep is read HERE, at call time, so a thunk (`() => sync`, the
    // production wiring) is resolved per tick and this core owns no wiring decision; it is deliberately
    // NOT inside the program-pool gate: a CTM with the pool off but a session-group write still wants
    // the anti-entropy sweep, and the replicator is inert with an empty roster anyway.
    const groupSync = (typeof deps.groupSync === 'function' ? deps.groupSync() : deps.groupSync) || null;
    if (groupSync && typeof groupSync.tick === 'function') {
      try {
        summary.groups = await groupSync.tick();
      } catch (error) {
        summary.groups = null; // REPORT: the tick's shape stays stable; the next tick re-derives it
        console.error('[program-watchdog] session-group tick failed:', (error && error.message) || error);
      }
    }
    return summary;
  }

  /**
   * The tick loop. Ticks never overlap (a tick still running makes the next one a no-op), the timer is
   * unref'd so it can never hold the process open, and `stop()` is idempotent — the same shape
   * lib/program/events.js#startDrainLoop uses.
   */
  function startLoop({ intervalMs = WATCHDOG.tickMs, onError = null } = {}) {
    let stopped = false;
    let running = false;
    const tick = async () => {
      if (stopped || running) return;
      running = true;
      try {
        await tickOnce();
      } catch (error) {
        if (typeof onError === 'function') onError(error);
      } finally {
        running = false;
      }
    };
    const period = Math.max(Number(intervalMs) || 0, 1_000);
    // named `timer:program-watchdog` via the process tracker singleton unless one was injected
    const tracker = deps.perfTracker === undefined ? perfTrackerSingleton() : deps.perfTracker;
    const timer = typeof tracker?.namedInterval === 'function' ? tracker.namedInterval('timer:program-watchdog', tick, period) : setInterval(tick, period);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  return { tickOnce, startLoop };
}

/** Epoch ms → ISO, never throwing (the store's own toIso shape). */
module.exports = {
  createWatchdog, createLaneCloseSteps, WATCHDOG, WAIT_RESOLVED_STATES, jobSettledAtMs, toMs,
  inFlightLandingJob, landingJobIdOf,
  loadHysteresisEnabled, // the switch itself, so a caller (or a test) can pin the rule it reads
  unactedMessageAlertEnabled, // the same, for the unacted-lane-message step
  laneReadyCloseEnabled, // and for the ready-lane auto-close step
  UNACTED_LANE_MESSAGE_MS, UNACTED_LANE_MESSAGE_MAX_AGE_MS, isEmInstruction, hhmmUtc,
  enqueueProgramEvent, // the EM `attention` writer the ruling open-items sweep reuses
  // the daily-budget step, its switch and its two pure pieces — exported so the test
  // can pin the once-per-UTC-day rule (id, receipt reader, sentence) without a private copy of it.
  budgetStepOnce, budgetAlertEnabled, budgetAttentionId, budgetAlertedIds, utcDateOf, BUDGET_ALERT_FLAG,
  // the two orphan-population readers and the window bounds them with — exported
  // so a test can pin the 7-day window and drive the readers on their own, without a private copy.
  ENDED_PROGRAM_CLOSE_WINDOW_MS, recentlyEndedProgramIds, unboundTlMembers,
  // the one-time release of the
  // adopted ended lanes already on disk — exported so a test can drive it directly and pin idempotence.
  backfillAdoptedRelease,
};
