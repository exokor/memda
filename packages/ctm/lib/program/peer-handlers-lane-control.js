'use strict';

// Remote-lane placement: the BOX half
// of a remote lane's LIFECYCLE — `program.lane_control` (resume / end / liveness).
//
// WHY IT IS ITS OWN MODULE. `peer-handlers-lane.js` owns the probe and the launch and is
// already ~520 lines; the lifecycle is a different question ("act on a lane that already runs here")
// with its own guard, its own three actions, and its own primitives. It installs beside the other two
// through the SAME `createLanePeerHandlers` factory, so the op set stays one map.
//
// THE GUARD. Every action but `liveness` is a WRITE about a lane this machine runs, so the caller
// must be the HOME the claim names: an ACTIVE `program_member_claims` row for `ticket_id` whose
// `home_instance_id` equals the hub-attested `callCtx.machineInstanceId`. Anything else is
// `{ok:false, error:{code:'not_a_member_here'}}` — a foreign machine (or a caller with no claim here)
// never closes, resumes or releases a session this box owns. `liveness` is read-only and takes the SAME
// guard, because the claim is also what names the session to classify.
//
// DEDUPE. `resume` and `end` are deduped by `delivery_id` through the existing
// `program_inbox` stored-result pattern: the box answers what it answered before. `liveness` is
// read-only and NEVER stored (a stale "live" would be worse than a fresh read). The stored answer is
// still served after the action RELEASED the claim (`end` does), because that replay is the whole point
// — a lost ACK must be able to settle — while a NEW delivery id on a released claim is refused
// (`not_a_member_here`), so a released lane is never resumed or ended a second time.
//
// THE HEAVY PRIMITIVES COME FROM `deps`. `resumeLaneCore` (lib/program/lane-resume-core.js),
// `closeLaneSession` (lib/program/lane-close.js) and `clearLaneMarker` (lib/program/lane-marker.js) are
// all wired at SERVER scope (`server/lane-peer-deps.js`) and passed in — never required here. A require
// from this module would pull lane-close.js / lane-resume-core.js (and their own trees) into every
// program test that loads the peer handlers, which is the `hubFilesOver25Pct` ratchet
// (tools/test-reach-lint.js). The ONE require below is `./lane-liveness`, a dependency-free leaf.
//
// `approval_answer` and `dialog_answer`: the EM's/owner's answer to a LAUNCHED remote lane's
// EM-tier approval or blocking dialog rides this op — it is THIS box that holds the pending entry and the
// ask site's own `deliver`/`resolve`, so the home only names the approval/dialog and the decision/answer.

const { laneLiveness } = require('./lane-liveness');
const { readLaunchReceipt } = require('../storage/program-launch-store');
// The box-side pending registry the raise registered (lib/program/lane-approvals.js). A leaf
// require — that module reaches only store-read / tl-decisions-flag / lane-remote-lifecycle, all three
// already reached here through peer-handlers.js, so no hub moves in the reach ratchet.
const { pendingLaneApprovalIn, clearLaneApprovalIn, pendingLaneDialogIn, clearLaneDialogIn } = require('./lane-approvals');

/** The box's own actions. */
const CONTROL_ACTIONS = Object.freeze(['liveness', 'resume', 'end', 'approval_answer', 'dialog_answer']);
/** The remaining deferred name — none: every name the op's vocabulary spells is handled above. */
const DEFERRED_ACTIONS = Object.freeze([]);

/** A protocol-shaped refusal — `{ok:false, error:{code, message?}}`. */
function controlRefusal(code, message) {
  return { ok: false, error: { code: String(code), ...(message ? { message: String(message) } : {}) } };
}

/** The store handle this box's program tables live on — the caller's, never a second one. */
function controlDb(deps) {
  try {
    const named = typeof deps.db === 'function' ? deps.db() : deps.db;
    if (named && typeof named.prepare === 'function') return named;
    return require('./membership').resolveProgramDb(deps);
  } catch {
    return null; // expected: no program handle resolves -> the refusal is `store_unavailable`
  }
}

/**
 * The guard read: this machine's claim for the ticket FROM THAT HOME, the ACTIVE one preferred.
 *
 * `state` rides the row because the ONE non-active case that still answers is a REPLAY — a delivery id
 * this box already applied (see `laneControlHandler`'s step 3). The `home_instance_id` is part
 * of the WHERE, not a later comparison: a caller whose attested id is not the claim's home reads `null`
 * whether or not a claim exists, so the refusal is the same sentence either way. Fail-closed on an
 * unreadable table.
 */
function claimFor(db, ticketId, homeInstanceId) {
  if (!db || !ticketId || !homeInstanceId) return null;
  try {
    return db.prepare(`SELECT ctm_session_id, home_instance_id, program_id, ticket_id, lane_slug, state, origin
        FROM program_member_claims WHERE ticket_id = ? AND home_instance_id = ?
        ORDER BY (state = 'active') DESC, rowid DESC LIMIT 1`)
      .get(String(ticketId), String(homeInstanceId)) || null;
  } catch {
    return null; // expected: no program_member_claims table -> no claim here
  }
}

/**
 * The answer a re-sent delivery gets — the `program_inbox` stored-result pattern. A LOCAL copy of
 * the reader in `lib/program/peer-handlers.js`: requiring that module here would close the
 * `peer-handlers -> peer-handlers-lane -> peer-handlers-lane-control` cycle the dependency lint forbids.
 */
function storedResult(db, deliveryId) {
  if (!db || !deliveryId) return null;
  try {
    const row = db.prepare('SELECT result_json FROM program_inbox WHERE delivery_id = ?').get(String(deliveryId));
    if (!row) return null;
    const parsed = JSON.parse(String(row.result_json));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // expected: no program_inbox yet (or a corrupt row) -> treat the delivery as new
  }
}

/**
 * Store one `resume`/`end` result under its `delivery_id`. Deliberately WITHOUT a relay event:
 * `lane_control` carries no session message — the home renders what the EM sees, and the box only
 * answers. A store refusal is REPORTED, never fatal: the work already happened, so the next resend
 * re-runs the (idempotent) action and tries again rather than reporting a failure that did not occur.
 */
async function storeControlResult(deps, { deliveryId, result, nowMs }) {
  try {
    await deps.mutate('programInboxApply', { deliveryId, kind: 'program.lane_control', nowMs, result });
  } catch (error) {
    console.error('[program-peers] could not store a lane_control result:', (error && error.message) || error);
  }
  return result;
}

/**
 * `liveness`: the session's own verdict, read on the box that owns it.
 *
 * lib/program/lane-liveness.js answers `live`/`parked`/`deferred`/`absent` (plus `blocked`, a
 * quarantined session — a LIVE process whose block rides the dialog field). Four states are named, so
 * `blocked` answers `live` with its `dialog` carried: the process is up and the home's own `lane_resume`
 * re-derives the block when it asks.
 *
 * `idle` is the session's own wait flag (`_waitingForInput`, lib/idle-notify.js) — a non-live session is
 * idle by construction. `dialog` is the blocking wait's KIND when one is raised, else null.
 */
function livenessAnswer(deps, sessionId) {
  const session = typeof deps.getSession === 'function' ? deps.getSession(sessionId) : null;
  const verdict = laneLiveness(session);
  const state = verdict.state === 'blocked' ? 'live' : verdict.state;
  const idle = state === 'live' ? Boolean(session && session._waitingForInput === true) : true;
  const kind = verdict.dialog_kind || (verdict.block_code === 'dialog' ? 'dialog' : '');
  return { ok: true, liveness: state, idle, dialog: kind ? { kind: String(kind) } : null };
}

/** `resume`: the ONE core, with the box-local lane stub, its result returned VERBATIM. */
async function resumeAction(deps, lane) {
  if (typeof deps.laneResumeCore !== 'function') {
    // A wiring gap, named: the box cannot resume a lane with no resume primitive, and inventing a
    // "resumed" verdict would be the one thing this op must never do.
    return { ok: false, state: 'absent', code: 'resume_launch_failed', message: 'this box has no lane resume primitive (laneResumeCore)' };
  }
  return deps.laneResumeCore(lane, { actor: 'system:lane-control' });
}

/**
 * `end`: close the box session, clear the lane marker, release the claim, and report what the home
 * needs for its EM report. Everything it reads about the lane beyond the claim (its branch and worktree)
 * comes from the launch RECEIPT — a claim carries neither.
 */
async function endAction(deps, { db, claim, nowMs }) {
  const sessionId = String(claim.ctm_session_id || '');
  // The lane stub the box-local primitives take. `machineId:''` is load-bearing: closeLaneSession answers
  // `{state:'remote'}` for a non-empty machine id and closes NOTHING (lib/program/lane-close.js:190) —
  // the empty id is how a caller says "the session is HERE".
  const lane = {
    ticketId: String(claim.ticket_id || ''),
    ctmSessionId: sessionId,
    programId: String(claim.program_id || ''),
    machineId: '',
  };
  // The launch receipt is the box's OWN record of the branch/worktree it cut — a claim
  // carries neither. The store module is already in this module's reach (peer-handlers-lane.js requires
  // it for the launch), so this adds nothing to the test-reach closure. The receipt's payload is the
  // launch handler's `{ok,state,ctm_session_id,worktree,branch,…}` answer, hence `receipt.result`.
  const receipt = readLaunchReceipt(db, lane.ticketId);
  const launched = receipt && receipt.result && typeof receipt.result === 'object' ? receipt.result : {};
  const branch = String(launched.branch || '');
  const worktree = String(launched.worktree || '');
  let closed = false;
  if (typeof deps.closeLaneSession === 'function') {
    try {
      const verdict = await deps.closeLaneSession(lane, { closeLaneRuntime: deps.closeLaneRuntime }, { now: nowMs });
      closed = Boolean(verdict) && (verdict.state === 'closed' || verdict.state === 'already_closed');
    } catch (error) {
      // REPORT: a close that throws leaves the session running; the home is told `closed:false` rather
      // than the op failing outright — the claim release below is what makes this machine's record match.
      console.error('[program-peers] lane_control end could not close the session:', (error && error.message) || error);
    }
  }
  if (worktree && typeof deps.clearLaneMarker === 'function') {
    try {
      await deps.clearLaneMarker({ worktreePath: worktree });
    } catch (error) {
      // REPORT: a marker we could not clear costs the next lane a stricter gate at worst, never this end.
      console.error('[program-peers] could not clear the lane marker on lane_control end:', (error && error.message) || error);
    }
  }
  // The claim → released, through the existing peer-store op (the same one the home's digest answers
  // use). Message-free and terminal for an already-released claim, so a re-run is a no-op.
  if (sessionId && typeof deps.mutate === 'function') {
    try {
      await deps.mutate('programClaimDigestApply', { nowMs, releases: [sessionId] });
    } catch (error) {
      // REPORT: the session is closed either way; a release we could not write is retried by the next
      // resend (the action is idempotent), never a reason to fail the end.
      console.error('[program-peers] could not release the lane claim:', (error && error.message) || error);
    }
  }
  return { ok: true, closed, branch, worktree, unlanded: false };
}

/**
 * `approval_answer`: the EM (on the HOME) answered a LAUNCHED remote lane's EM-tier approval.
 *
 * The pending entry — and with it the ask site's OWN `deliver` — was registered on THIS box when the
 * raise was forwarded (lib/program/lane-approvals.js#routeRemoteLaneApproval), so this action does
 * exactly what the box's local owner click does: run that one `deliver`, then drop the entry. Nothing is
 * re-decided here: the tier table ran on the box before the raise, and the home's EM owned the window.
 *
 * FAIL-CLOSED. An approval id this box never parked (a replay of a cleared one, a forged frame, a lane
 * whose process restarted since the raise) is `approval_not_pending` — never a silent success, never an
 * auto-allow. The caller may only settle an approval that belongs to the SAME ticket its claim names.
 */
async function approvalAnswerAction(deps, { claim, args }) {
  const approvalId = String(args.approval_id == null ? '' : args.approval_id).trim();
  const decision = String(args.decision == null ? '' : args.decision).trim().toLowerCase();
  if (!approvalId || (decision !== 'allow' && decision !== 'deny')) {
    return controlRefusal('invalid_request', 'approval_id and decision (allow|deny) are required.');
  }
  const pending = pendingLaneApprovalIn(deps, approvalId);
  if (!pending || typeof pending.deliver !== 'function') {
    return controlRefusal('approval_not_pending', 'No lane approval with that id is pending on this machine.');
  }
  if (String(pending.ticketId || '') !== String(claim.ticket_id || '')) {
    return controlRefusal('approval_not_pending', 'That approval id belongs to a different lane.');
  }
  let delivered = false;
  try {
    delivered = (await pending.deliver(decision, {
      source: 'em', decidedBy: 'em', note: String(args.note == null ? '' : args.note),
    })) !== false;
  } catch (error) {
    // REPORT: the entry stays pending, so a resend can try the SAME delivery again — a throw is never a
    // silent allow and never a stuck claim.
    console.error('[program-peers] lane_control approval_answer delivery failed:', (error && error.message) || error);
    return controlRefusal('delivery_failed', 'The approval could not be delivered.');
  }
  clearLaneApprovalIn(deps, approvalId);
  return { ok: true, approval_id: approvalId, decision, delivered: Boolean(delivered) };
}

/**
 * (dialog half) `dialog_answer`: the owner (on the HOME) answered the ONE owner question a
 * blocking dialog on a LAUNCHED remote lane raised. The pending entry — with the ask site's OWN
 * `resolve` — was registered on THIS box when the raise was forwarded
 * (lib/program/lane-approvals.js#routeRemoteLaneDialogRaise), so this action runs that one `resolve` and
 * drops the entry. Nothing is re-decided here.
 *
 * FAIL-CLOSED. A dialog id this box never raised (a replay of a cleared one, a forged frame, a lane whose
 * process restarted since the raise) is `dialog_not_pending` — never a silent success. The caller may only
 * resolve a dialog that belongs to the SAME ticket its claim names.
 */
async function dialogAnswerAction(deps, { claim, args }) {
  const dialogId = String(args.dialog_id == null ? '' : args.dialog_id).trim();
  const answer = String(args.answer == null ? '' : args.answer).trim();
  if (!dialogId || !answer) {
    return controlRefusal('invalid_request', 'dialog_id and answer are required.');
  }
  const pending = pendingLaneDialogIn(deps, dialogId);
  if (!pending || typeof pending.resolve !== 'function') {
    return controlRefusal('dialog_not_pending', 'No lane dialog with that id is pending on this machine.');
  }
  if (String(pending.ticketId || '') !== String(claim.ticket_id || '')) {
    return controlRefusal('dialog_not_pending', 'That dialog id belongs to a different lane.');
  }
  let resolved = false;
  try {
    resolved = (await pending.resolve(answer, {
      source: 'owner', decidedBy: 'owner', note: String(args.note == null ? '' : args.note),
    })) !== false;
  } catch (error) {
    // REPORT: the entry stays pending, so a resend can try the SAME resolution again — a throw is never a
    // silent success and never a stuck claim.
    console.error('[program-peers] lane_control dialog_answer resolution failed:', (error && error.message) || error);
    return controlRefusal('delivery_failed', 'The dialog answer could not be delivered.');
  }
  clearLaneDialogIn(deps, dialogId);
  return { ok: true, dialog_id: dialogId, answer, resolved: Boolean(resolved) };
}

/**
 * `program.lane_control` — the BOX side.
 *
 * @param {object} args the argument object (`delivery_id`, `ticket_id`, `action`, …)
 * @param {{machineInstanceId?:string, callerSessionId?:string}} callCtx the hub-attested call frame
 * @param {object} deps the resolved peer deps — `db`, `mutate`, `getSession`, and the SERVER-wired
 *   primitives `laneResumeCore` / `closeLaneSession` / `closeLaneRuntime` / `clearLaneMarker`
 * @returns {Promise<object>} the three answers, or `{ok:false, error:{code}}`
 */
async function laneControlHandler(args, callCtx, deps = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const nowMs = Date.now();
  const deliveryId = String(a.delivery_id == null ? '' : a.delivery_id).trim();
  const ticketId = String(a.ticket_id == null ? '' : a.ticket_id).trim();
  const action = String(a.action == null ? '' : a.action).trim();
  // The three fields every action needs. A malformed frame never reaches a session.
  if (!deliveryId || !ticketId || !action) {
    return controlRefusal('invalid_request', 'delivery_id, ticket_id and action are required.');
  }
  // The two names whose channel arrives in a later change.
  if (DEFERRED_ACTIONS.includes(action)) return controlRefusal('op_not_ready');
  if (!CONTROL_ACTIONS.includes(action)) {
    return controlRefusal('invalid_request', `action must be one of ${[...CONTROL_ACTIONS, ...DEFERRED_ACTIONS].join(', ')}.`);
  }
  const db = controlDb(deps);
  if (!db) return controlRefusal('store_unavailable', 'This machine has no program store.');
  const homeInstanceId = String(ctx.machineInstanceId == null ? '' : ctx.machineInstanceId);
  // The guard: the hub-attested caller must be the home the claim names. Read as a WHERE clause, so a
  // foreign machine and an unknown ticket give the SAME refusal (`not_a_member_here`).
  const claim = claimFor(db, ticketId, homeInstanceId);
  if (!claim) return controlRefusal('not_a_member_here', 'This machine holds no claim for this lane from that home.');
  // The claim is no longer ACTIVE — the only thing this box still owes such a caller is the
  // answer it already gave. A re-sent `resume`/`end` (a lost ACK, the saga's own resend) reads its stored
  // result; a NEW delivery id is refused, so a released claim can never be resumed or ended a second time.
  if (String(claim.state || '') !== 'active') {
    const replay = storedResult(db, deliveryId);
    if (replay) return replay;
    return controlRefusal('not_a_member_here', 'This machine holds no active claim for this lane from that home.');
  }
  if (action === 'liveness') {
    // Read-only, never stored: a stale liveness is worse than a fresh read.
    return livenessAnswer(deps, String(claim.ctm_session_id || ''));
  }
  // A re-sent resume/end/approval_answer is answered from the store, whatever this call would
  // compute — so a duplicated `approval_answer` delivers exactly once.
  const stored = storedResult(db, deliveryId);
  if (stored) return stored;
  if (action === 'approval_answer') {
    return storeControlResult(deps, { deliveryId, result: await approvalAnswerAction(deps, { claim, args: a }), nowMs });
  }
  if (action === 'dialog_answer') {
    return storeControlResult(deps, { deliveryId, result: await dialogAnswerAction(deps, { claim, args: a }), nowMs });
  }
  const lane = {
    ticketId: String(claim.ticket_id || ''),
    ctmSessionId: String(claim.ctm_session_id || ''),
    programId: String(claim.program_id || ''),
    machineId: '',
  };
  const result = action === 'resume'
    ? await resumeAction(deps, lane)
    : await endAction(deps, { db, claim, nowMs });
  return storeControlResult(deps, { deliveryId, result: result === undefined ? null : result, nowMs });
}

/**
 * The handler set added beside probe/launch. Derived from this map by
 * lib/program/peer-transport.js#registerProgramOps, which also gives it its `relay.` form.
 *
 * @param {object} deps the resolved peer deps (see `laneControlHandler`)
 * @returns {Record<string, Function>} `{'program.lane_control': fn}`
 */
function createLaneControlHandler(deps = {}) {
  const resolved = { ...deps };
  return (args, callCtx) => laneControlHandler(args, callCtx, resolved);
}

module.exports = {
  createLaneControlHandler,
  laneControlHandler,
  livenessAnswer,
  claimFor,
  CONTROL_ACTIONS,
  DEFERRED_ACTIONS,
};
