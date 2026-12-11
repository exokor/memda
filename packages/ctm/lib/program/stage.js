'use strict';

// The lane stage table.
//
// PURE. No clock read other than an omitted-argument default, no I/O, no handle — the same
// discipline lib/session-status-ledger.js keeps. The stage is COMPUTED from three facts the caller
// already holds (the lane row, its reports newest-first, and whether the owner has spoken since the
// last blocked/failed report), plus the CTM session-status verdict of the lane's session.
//
// The first-match table, in this exact order (first match wins):
//
//   1. ended                -> { stage:'ended' }                         (lane.ended is set)
//   2. person/delivery      -> lane.deliveryError (an event to the TL failed delivery)
//   3. person/answer        -> the latest report carries a question and no later report cleared it
//   4. person/review        -> the latest report's state is 'ready'
//   5. person/blocked|failed-> the latest report is blocked/failed and the owner has NOT spoken since
//   6. working/queued       -> the lane has no ctm_session_id yet
//   7. blocked/launch_failed-> lane.launchFailure is set: a PLACED session whose lead
//                              never filed one report — it exited, never showed the brief as a turn, or
//                              filed nothing 20 min after the brief was delivered (lib/program/
//                              lane-launch-failure.js). The EM relaunches; it is NEVER `working`.
//   8. waiting              -> the latest report is 'waiting' with a valid waiting_on
//   9. working/interrupted  -> sessionStatus is 'interrupted': a turn the CTM restart cut mid-flight
//                              (The
//                              session is at its prompt, so the lane is working, not waiting on a person)
//  10. person/approval      -> sessionStatus is 'needs_you' (CTM says the session waits for the human)
//  11. idle                 -> sessionStatus is 'idle' (the TL ended its turn silently)
//  12. working              -> anything else
//
// WHY sessionStatus IS AN ARGUMENT. Rows 1-6 and 8 are TL-REPORTED facts, and a TL that ends its turn
// without a waiting/ready/blocked/failed report (row 11) is the whole point: "what exactly are you
// waiting for?" is answered by the platform, not by the TL. The verdict strings are
// lib/session-status-ledger.js's own: 'running' | 'idle' | 'needs_you' | 'stalled' | 'exited' |
// 'unknown', plus the 'interrupted' — the spelling a caller substitutes for `needs_you` when the
// ledger's reason is `waiting:interrupted` (lib/program/watchdog-wiring.js#sessionStatusFor, gated by
// CTM_LANE_SILENCE). Only 'idle' produces idle, only 'needs_you' produces an approval action and only
// 'interrupted' produces the interrupted action; every other verdict falls through to 'working' (a
// stalled or exited session is still the TL's lane to report).
//
// WHERE `liveness` FITS. The runtime classification (lib/program/lane-liveness.js) is
// interjected AFTER the launch-failure row (row 7), because "asleep" and "stopped" are the platform's
// facts about a lane that filed no report: `parked`/`deferred`/`absent` -> `parked`, and `blocked`
// -> `blocked` with the block's code, checked FIRST so a quarantined placeholder is never called parked.

// The ONE flag read, in its own leaf
// module (lib/program/tl-decisions-flag.js) so report.js, events.js and watchdog.js cannot disagree
// about what "off" means.
const { tlDecisionsEnabled } = require('./tl-decisions-flag');

// `em` is the wait a TL is ALLOWED to
// name — the EM is the only decider a lane may wait on besides its own dependencies. `owner` STAYS in
// the table: persisted rows (and rows written before this change) still read as a valid wait, and
// lib/program/report.js is where a NEW `kind:'owner'` from a TL is refused `owner_wait_refused`.
const WAITING_ON_KINDS = Object.freeze(['landing_job', 'lane', 'worker', 'owner', 'em', 'timer', 'external']);

// The REQUIRED FIELD(S)
// each kind is checked by, published so the refusal `waiting_on_required` can name the accepted shapes
// and the MCP `waiting_on` description can document them — both read THIS table, so the vocabulary,
// its validation and its documentation cannot drift apart. Its keys are exactly WAITING_ON_KINDS (a
// test pins that); `until` is an ISO timestamp at most TIMER_MAX_MS ahead.
const WAITING_ON_SHAPES = Object.freeze({
  landing_job: Object.freeze(['id']),
  lane: Object.freeze(['ticket_id']),
  worker: Object.freeze(['ctm_session_id']),
  owner: Object.freeze(['question']),
  // The TL waits on a QUESTION it filed, not on a prose explanation — the id is what
  // `memda_program_lane_answer` settles and what the board lists.
  em: Object.freeze(['question_id']),
  timer: Object.freeze(['until']),
  external: Object.freeze(['url', 'check']),
});

const TIMER_MAX_MS = 24 * 60 * 60 * 1000;

function nonEmpty(value) {
  return typeof value === 'string' ? value.trim().length > 0 : (value !== null && value !== undefined && value !== '');
}

function asObject(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null; // expected: a hand-edited/corrupt waiting_on_json is "no dependency named"
    }
  }
  return null;
}

/**
 * The waiting_on vocabulary. A wait must NAME its dependency, so an unrecognized kind — or a kind
 * missing the field that makes it checkable — is refused.
 * @param {object|string} w the waiting_on value (object or its JSON text)
 * @param {number} [now] epoch ms for the timer bound; defaults to Date.now()
 * @returns {boolean}
 */
function validateWaitingOn(w, now = Date.now()) {
  const value = asObject(w);
  if (!value) return false;
  const kind = String(value.kind || '');
  switch (kind) {
    case 'landing_job': return nonEmpty(value.id);
    case 'lane': return nonEmpty(value.ticket_id);
    case 'worker': return nonEmpty(value.ctm_session_id);
    case 'owner': return nonEmpty(value.question);
    case 'em': return nonEmpty(value.question_id);
    case 'timer': {
      const until = typeof value.until === 'number' ? value.until : Date.parse(String(value.until || ''));
      return Number.isFinite(until) && until <= now + TIMER_MAX_MS;
    }
    case 'external': return nonEmpty(value.url) && nonEmpty(value.check);
    default: return false;
  }
}

/**
 * The first-match stage table.
 * @param {{ended?:object|null, deliveryError?:string|null, ctmSessionId?:string|null,
 *   launchFailure?:{reason:string, detail:string, at:string|null}|null}} lane `launchFailure` (row 7)
 *   is the caller's optional `laneLaunchFailure(...)` result; absent → today's table.
 * @param {Array<{state:string, summary?:string, question?:string|null, waitingOn?:object|null, at?:string}>} reports newest first
 * @param {(iso:string)=>boolean} ownerMessageAfter true when the owner said anything after that report
 * @param {'running'|'idle'|'needs_you'|'interrupted'|'stalled'|'exited'|'unknown'|null} [sessionStatus]
 *   'interrupted' is the spelling for the non-blocking `waiting:interrupted` verdict;
 *   it is never a raw ledger status.
 * @param {{state?:string, block_code?:string|null, dialog?:string|null}|null} [liveness]
 *   `laneLiveness()` for this lane's session, or null when no reader is
 *   wired. It adds its `blocked` verdict: a quarantined session reads `blocked`, not
 *   `parked`.
 * @param {((lane:object)=>boolean)|null} [openBlockingQuestion] "does this lane
 *   have an OPEN BLOCKING question?" — the caller's own ledger read (lib/storage/program-store.js
 *   #listOpenQuestions). Consulted ONLY when CTM_PROGRAM_TL_DECISIONS is on (a non-blocking
 *   question does not hold the lane). An UNWIRED reader answers "holding", i.e. today's behaviour —
 *   a caller that cannot read the ledger must never silently release a lane a blocking question holds.
 * @returns {{stage:'ended'|'person'|'working'|'waiting'|'idle'|'parked'|'blocked', action?:'delivery'|'answer'|'review'|'blocked'|'failed'|'queued'|'approval'|'interrupted', waiting_on?:object, block_code?:string|null, dialog?:string|null, reason?:string|null, detail?:string|null}}
 */
function computeLaneStage(lane, reports = [], ownerMessageAfter = () => false, sessionStatus = null, liveness = null, openBlockingQuestion = null) {
  const l = lane || {};
  if (l.ended) return { stage: 'ended' };

  if (nonEmpty(l.deliveryError)) return { stage: 'person', action: 'delivery' };

  const list = Array.isArray(reports) ? reports : [];
  const latest = list[0] || null;

  // With TL decisions OFF this is exactly the old rule (any
  // question ⇒ person/answer). With them ON (lazy consensus) the TL keeps working on its stated
  // default, and only an open BLOCKING question still holds the lane.
  if (latest && nonEmpty(latest.question)) {
    if (!tlDecisionsEnabled()) return { stage: 'person', action: 'answer' };
    const holds = typeof openBlockingQuestion === 'function' ? openBlockingQuestion(l) === true : true;
    if (holds) return { stage: 'person', action: 'answer' };
  }
  if (latest && latest.state === 'ready') return { stage: 'person', action: 'review' };
  if (latest && (latest.state === 'blocked' || latest.state === 'failed')) {
    if (!ownerMessageAfter(latest.at)) return { stage: 'person', action: latest.state };
  }

  if (!nonEmpty(l.ctmSessionId)) return { stage: 'working', action: 'queued' };

  // A PLACED session whose lead never filed a single report reads `blocked`/
  // `launch_failed` with the reason the caller computed (lib/program/lane-launch-failure.js#laneLaunchFailure
  // — an exited session, an unconfirmed brief, or no report 20 min after delivery). It sits HERE, after
  // the queued row and BEFORE the waiting row and the liveness verdicts, so a crashed lead the liveness
  // reader would call parked/absent/blocked still reads launch_failed — the EM's ONE fix (relaunch) is
  // never hidden. The caller passes `launchFailure` only when it is non-null; an absent field changes
  // nothing, so a caller that has not wired the reader gets today's table byte for byte.
  if (l.launchFailure) {
    return {
      stage: 'blocked',
      block_code: 'launch_failed',
      reason: l.launchFailure.reason || null,
      detail: l.launchFailure.detail || null,
    };
  }

  const waitingOn = latest ? asObject(latest.waitingOn) : null;
  if (latest && latest.state === 'waiting' && validateWaitingOn(waitingOn)) {
    return { stage: 'waiting', waiting_on: waitingOn };
  }

  // A QUARANTINED lane
  // is not asleep, it is STOPPED — the resume ladder gave up on it (an upstream startup dialog, a
  // missing transcript, an exit loop) and no wake can move it until the cause is cleared. `blocked`
  // names the block's code (and the `dialog`, when the record carries one), so the EM reads ONE fix
  // — its own memda_program_lane_resume — instead of waiting on a lane that will never answer. Checked
  // BEFORE the parked rule below: a quarantined session IS usually the parker's placeholder, so the
  // park verdict would otherwise hide the block. Every earlier branch (ended, person, waiting) keeps
  // its priority.
  if (liveness && liveness.state === 'blocked') {
    return { stage: 'blocked', block_code: liveness.block_code || null, dialog: liveness.dialog || null };
  }
  // A LIVE lane whose screen holds a blocking dialog is waiting on
  // a key, not working — same `blocked` stage, `block_code:'dialog'`, plus the id the key door fences on.
  if (liveness && liveness.state === 'live' && liveness.block_code === 'dialog') {
    // The blocking-screen
    // policy KIND (`login` / `settings_trust` / `folder_trust_foreign` / …), read off the liveness the
    // raise stamped it on, so the board and fair-compare (`bin/lib/fair-compare/runner.js#dialogKindOf`)
    // can type WHICH screen stalled the lane (`dialog_blocked:folder_trust_foreign`). Exposed as
    // `dialog_kind` — the name fair-compare already reads flat. Included ONLY when the raise named a
    // kind, so the lane-menu waits (`outside_read`/`choice`, which carry their own
    // `liveness.dialog_kind`) keep today's stage shape byte for byte.
    const stage = { stage: 'blocked', block_code: 'dialog', dialog: liveness.dialog || null, dialog_id: liveness.dialog_id || null };
    if (liveness.screen_kind) stage.dialog_kind = liveness.screen_kind;
    return stage;
  }

  // "parked is asleep, not gone". A parked/deferred/absent lane is NOT working — the
  // board says `parked` so the EM calls memda_program_lane_resume instead of waiting on a lane that
  // will never answer. Every earlier branch (ended, person, waiting) keeps its priority.
  if (liveness && (liveness.state === 'parked' || liveness.state === 'deferred' || liveness.state === 'absent')) {
    return { stage: 'parked' };
  }

  // A turn the restart cut
  // mid-flight is the lane WORKING at its own prompt — its session verdict arrives as the substituted
  // word 'interrupted' (not `needs_you`), and it must never read as waiting on a person. Every earlier
  // row keeps its priority; only the `needs_you` row below is displaced, and only for that spelling.
  if (sessionStatus === 'interrupted') return { stage: 'working', action: 'interrupted' };
  if (sessionStatus === 'needs_you') return { stage: 'person', action: 'approval' };
  if (sessionStatus === 'idle') return { stage: 'idle' };
  return { stage: 'working' };
}

module.exports = { computeLaneStage, validateWaitingOn, WAITING_ON_KINDS, WAITING_ON_SHAPES, TIMER_MAX_MS };
