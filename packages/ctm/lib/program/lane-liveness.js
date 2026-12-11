'use strict';

// "parked is asleep, not gone".
//
// WHY THIS MODULE EXISTS. The session parker frees a
// lane's memory by leaving a DEFERRED-RESTORE PLACEHOLDER in the runtime map: `ptyProcess: null`,
// `_restoreDeferred: true`, `_lifecycleState: 'parked'`, plus the `_parkedAt` / `_parkReason` stamps
// (written by lib/session-park.js and server/parts/53-restore-task.js). The program drain's liveness
// reader (`lib/program/events-wiring.js#isLocalAlive`) only knows `status !== 'exited' && status !==
// 'closed'`, so a parked lane reads as an unusable target and its rows were settled `target_gone` —
// parked lanes lost the EM's GO that way before this module existed.
//
// This module is PURE over the session record: it classifies a session as live / parked / deferred /
// absent and exposes the park stamps, so the drain can wake a lane instead of dropping its rows.
// No I/O, no store, no clock — the same shape lib/program/stage.js has, and the same inputs a test
// can hand it as a plain object literal.
//
// The ONE exception is
// the optional `opts.resumeBlockOf` READER. A session the resume ladder gave up on is not asleep — it
// cannot be woken until its cause is cleared — and the truth of that lives in the server's block store
// (`server/parts/33-fire-resume.js#getSessionResumeBlocked`), keyed by session id, not in the runtime
// record. The reader is injected (the board's reader wires it, server/init/14.js), so this module still
// reads nothing itself: no reader → every park verdict is exactly what it was before.

/** The block record, read through the injected store reader. A faulty reader reads as "no block". */
function readResumeBlock(resumeBlockOf, sessionId) {
  try {
    const record = resumeBlockOf(sessionId);
    return record && typeof record === 'object' ? record : null;
  } catch {
    return null; // expected: an unreadable block store reads as "no block" — the park fields still answer
  }
}

/** A non-empty string, or null — the null-normalization every field here uses. */
function textOrNull(value) {
  return value === undefined || value === null || value === '' ? null : String(value);
}

/**
 * The restore path's ADOPTION-FAILURE flag
 * (`session._leadRouteAdoptFailed`, lib/session-create/lead-route-adopt-failure.js) in the BOUNDED
 * `{reason, at}` form the board renders — never the caller's live object, so a later mutation of the
 * flag (or a stray property on it) can never reach a board row. The flag's own `stage` (`proxy` for a
 * native lead, `route` for a routed one) is the writer's to decide with, so it is not re-published
 * here; the flagness of the session is what every reader below asks for.
 *
 * A flag that is absent, or not an object, is "no flag": a hand-edited/garbage record never invents a
 * `credential_lost` verdict for a session that is fine.
 * @param {object|undefined|null} session the runtime record
 * @returns {{reason:string|null, at:number|null}|null}
 */
function credentialLostFlag(session) {
  const flag = session && typeof session === 'object' ? session._leadRouteAdoptFailed : null;
  if (!flag || typeof flag !== 'object') return null;
  const at = Number(flag.at);
  return { reason: textOrNull(flag.reason), at: Number.isFinite(at) ? at : null };
}

/**
 * The NO-VERDICT denial flag
 * (`session._laneReviewLost`, written by lib/program/lane-denials.js#recordDenial when Claude's
 * PermissionDenied reason said it could not evaluate the call). The session's auto-mode review is off for
 * the REST of the session, so the lane's liveness must say so: the EM's only fix is a relaunch, not
 * an allowance. Read as the bounded `{at, denial_id}` the writer stored — a flag that is absent, or not
 * an object, is "no flag" (a hand-edited record never invents a lost review).
 * @param {object|undefined|null} session the runtime record
 * @returns {{at:number|null, denial_id:string|null}|null}
 */
function reviewLostFlag(session) {
  const flag = session && typeof session === 'object' ? session._laneReviewLost : null;
  if (!flag || typeof flag !== 'object') return null;
  const at = Number(flag.at);
  return { at: Number.isFinite(at) ? at : null, denial_id: textOrNull(flag.denial_id) };
}

/** The additive liveness fields: `review_lost` + the id its relaunch names, or nothing. */
function reviewLostFields(session) {
  const lost = reviewLostFlag(session);
  return lost ? { review_lost: true, review_lost_denial_id: lost.denial_id } : {};
}

/**
 * @param {object|undefined|null} session the runtime record (`S.sessions.get(id)` / `S.getSession(id)`)
 * @param {{resumeBlockOf?:(id:string)=>(object|null)}} [opts] the resume-block store reader. Its
 *   record is `{code, message, deterministic, dialog?}` (server/parts/33-fire-resume.js); a falsy
 *   answer is "no block". Absent → the park verdicts below, unchanged.
 * @returns {{state:'live'|'parked'|'deferred'|'absent'|'blocked', parked_at:number|null,
 *   park_reason:string|null, block_code?:string|null, block_message?:string|null, dialog?:string|null,
 *   dialog_id?:string|null, dialog_kind?:string|null}}
 *   absent   : no session in the map at all
 *   parked   : an in-flight park (`_parking`), or the parker's placeholder (`_restoreDeferred` +
 *              `_lifecycleState === 'parked'`)
 *   deferred : `_restoreDeferred` without the parked lifecycle state (a boot/restore deferral)
 *   blocked  : the store holds a resume block for this session — and the park fields above ride
 *              along, because a quarantined session IS usually the parker's placeholder
 *   live     : anything else (a running session). A live session parked at a blocking `dialog`
 *              wait (`_waitingForInputReason === 'dialog'`) STAYS `live` (it is running, and every
 *              live-reader — program-close, lane-wake, lane_resume — must keep treating it so) and
 *              carries `block_code:'dialog'`, the wait's `dialog` excerpt and `dialog_id`, which the
 *              board stage (lib/program/stage.js) reads as `blocked`.
 *   a `live` LEAD flagged `_leadRouteAdoptFailed` (its proxy credential
 *   was refused at restore) still reads `live` — the process is up — but carries an additive
 *   `credential_lost:{reason,at}` the board renders as the `credential_lost` status and the resume door
 *   relaunches on. A verdict without the flag is byte-for-byte the one this module always answered.
 * `parked_at` / `park_reason` are the session's own stamps, read as given and null-normalized: a
 * session that was never parked carries nulls rather than 0/''.
 */
function laneLiveness(session, opts = {}) {
  if (!session) return { state: 'absent', parked_at: null, park_reason: null };
  const resumeBlockOf = opts && typeof opts.resumeBlockOf === 'function' ? opts.resumeBlockOf : null;
  const sessionId = textOrNull(session.id) || '';
  const at = Number(session._parkedAt);
  const parkedAt = Number.isFinite(at) && at > 0 ? Math.trunc(at) : null;
  const parkReason = textOrNull(session._parkReason);
  // A QUARANTINED session outranks the park verdicts. Before this, a blocked lane read
  // `parked`/`deferred`/`live` and the EM was left to guess why its lane never answered.
  if (sessionId && resumeBlockOf) {
    const block = readResumeBlock(resumeBlockOf, sessionId);
    if (block) {
      return {
        state: 'blocked',
        block_code: textOrNull(block.code),
        block_message: textOrNull(block.message),
        // Records the startup dialog the block was named from (e.g. `add_dir_trust`); absent → null.
        dialog: textOrNull(block.dialog),
        parked_at: parkedAt,
        park_reason: parkReason,
      };
    }
  }
  const state = session._parking || (session._restoreDeferred && session._lifecycleState === 'parked')
    ? 'parked'
    : (session._restoreDeferred ? 'deferred' : 'live');
  // A LIVE session parked at a
  // blocking dialog is still live (never resumed, ended or woken as if stopped); it carries the dialog
  // so the board stage reads `blocked`/`dialog` and the EM's key door answers on its dialog_id.
  // Checked AFTER the quarantine block above, which keeps its own code and outranks this one.
  if (state === 'live' && session._waitingForInput === true && String(session._waitingForInputReason || '') === 'dialog') {
    const dialog = session._blockingDialog && typeof session._blockingDialog === 'object' ? session._blockingDialog : null;
    return {
      state: 'live',
      block_code: 'dialog',
      block_message: null,
      dialog: textOrNull(dialog && dialog.excerpt),
      dialog_id: textOrNull(dialog && dialog.dialog_id),
      // The dialog's KIND, when the raise
      // named one (`outside_read` / `choice`, server/parts/30-wait-state.js). It rides the verdict so a
      // consumer that is handed the liveness can tell the named permission menu from an arbitrary one.
      dialog_kind: textOrNull(dialog && dialog.dialog_kind),
      // The blocking-screen
      // policy classifier's verdict for this wait (`login` / `settings_trust` / `folder_trust_foreign`
      // / …), stamped by the raise (server/parts/30-wait-state.js `_blockingWaitFor`). Carried BESIDE
      // `dialog_kind` so the board stage can expose it and the watchdog's per-kind owner threshold can
      // read it; absent (`null`) when the flag is off or the raise named none.
      screen_kind: textOrNull(dialog && dialog.screen_kind),
      // The folder-trust policy refusal's own reason (`path_not_trusted`, `caret_unknown`,
      // … when the raise carried one — an enum token the owner question names. Never a path.
      screen_reason: textOrNull(dialog && dialog.screen_reason),
      // The usage-limit episode's display facts (`{episodeKey, providerId, limitKind,
      // resetsAtMs}`), forwarded AS-IS when the raise carried them. The verdict names the fact; the
      // ledger row that reads provider/limit/reset is built from this object alone.
      usageLimit: dialog && dialog.usageLimit ? dialog.usageLimit : null,
      // A session whose auto-mode review was lost still carries the flag while it
      // sits at a blocking dialog — the EM reads BOTH facts on the one verdict.
      ...reviewLostFields(session),
      parked_at: parkedAt,
      park_reason: parkReason,
    };
  }
  // A LEAD whose proxy credential the restore path refused keeps a
  // LIVE process that 401s on every model request until it is replaced (lib/lead-route-dead-relaunch.js
  // explains why only a new process heals it). The verdict carries the bounded flag so the board can
  // render `credential_lost` and the resume door can run the ONE relaunch — but `state` STAYS `live` on
  // purpose: every liveness consumer that gates on `live` (program close's own session count, the key
  // door, the wake ladder) must keep treating the process as running until a relaunch replaces it.
  // `review_lost` (a no-verdict auto-mode denial) rides the SAME live verdict, for
  // the same reason — the process is up, but its review is gone for the session, so the EM's fix is the
  // SAME relaunch (`laneResume` treats `review_lost` like `credential_lost`). Both flags are additive;
  // a session carrying neither answers byte-for-byte what this module always answered.
  const lost = credentialLostFlag(session);
  if (state === 'live') {
    return {
      state,
      ...(lost ? { credential_lost: lost } : {}),
      ...reviewLostFields(session),
      parked_at: parkedAt,
      park_reason: parkReason,
    };
  }
  return { state, parked_at: parkedAt, park_reason: parkReason };
}

module.exports = { laneLiveness, credentialLostFlag };
