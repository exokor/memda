'use strict';

// The EM's EXPLICIT lane rebind — `memda_program_adopt` with a `ticket_id`.
//
// WHY ITS OWN MODULE. A program lane can end up with two sessions: the orphaned original TL and the
// session the lane is bound to. Adopting the orphan was refused `already_member`
// (program-ops.js#staleMembershipReason returns null for any member of the caller's own program), so
// the EM had no door to say which session keeps the lane. This is that door: one compare-and-swap on
// the binding, the kept session's membership, the previous holder's
// membership ENDED (row kept, `ticket_id` NULL — the same shape lib/program/reseat.js wrote), one
// `lane.message` to each side, and the lane's unreachable episode closed.
//
// The role-mail settle rides the same compare-and-swap: the
// previous holder's still-pending lane-scoped rows for THIS lane settle `target_gone` / `lane_rebound`
// before the release notice is enqueued, so the notice is the only message the old holder still owes.
//
// It NEVER parks, kills or moves either session. Both are only TOLD; the EM ends or parks the
// other one with the tools it already has, after reading it — CTM cannot know which session holds the
// unfinished work (open duplicates show the *duplicate* often did the later work).
//
// Pure + deps-injected (db / mutate / now / sessionExists / enqueueLaneMessage / getTitle), the same
// discipline lib/program/lane-close.js and lane-launch.js follow, so it unit-tests against a temp DB
// with no server. `program-ops.js` stays about the doors: it branches here for the rebind mode and
// nothing else (that file is inside its own size budget).

const { ProgramError } = require('./staffing');
const { getLane, getMember } = require('./store-read');
const { clearLaneGoneEpisode } = require('./lane-wake');
// A lane the home LAUNCHED on another machine keeps its session there, so this door's `lane_remote`
// refusal becomes one `program.lane_control` (action resume) sent to that box: the same predicate
// `program-ops.js#laneResume` branches on. An ADOPTED remote lane (`origin !== 'launched'`) keeps the
// plain refusal, exactly as before.
const { isLaunchedRemote, remoteLaneResume } = require('./lane-remote-lifecycle');
// The read half of "a rebind ends the
// previous holder's role mail for this lane". The settle itself goes through the store's own
// `programEventSettle` op (no ad-hoc SQL here); this only names the rows.
const { listLaneRebindRoleEventIds } = require('../storage/program-store');

// reason rule: 3.500 characters after trimming — long enough to say why
// this session keeps the lane, short enough to sit in the two notices and on the board.
const REASON_MIN = 3;
const REASON_MAX = 500;

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function toIso(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * The session's title for the notice text, from the injected reader; the id itself when no reader is
 * wired, or the reader throws. The ID is always a truthful fallback: it names the session the notice
 * is about, and a title is only there to make it readable.
 */
function titleOf(deps, id) {
  if (typeof deps.getTitle === 'function') {
    try {
      const title = deps.getTitle(id);
      if (nonEmptyString(title)) return String(title).trim();
    } catch {
      // expected: a title reader that throws names nothing — the id below is the fallback
    }
  }
  return String(id);
}

/**
 * the previous holder keeps its member row
 * but loses the lane's mail. Every still-pending program-scoped row for THIS lane settles
 * `target_gone` / `lane_rebound` through the store's own settle op — BEFORE the one release notice
 * this module enqueues afterwards, which is the single message the old holder is still meant to see.
 *
 * Never fatal: already moved the lane and the EM's decision stands, so a refused settle is
 * REPORTED and the rebind still succeeds (the same shape program-ops.js#releaseProgram uses).
 */
async function settleReboundHolderMail(deps, { programId, previous, ticketId }) {
  const ids = listLaneRebindRoleEventIds(deps.db, { programId, targetCtmSessionId: previous, ticketId });
  for (const id of ids) {
    try {
      await deps.mutate('programEventSettle', { id, state: 'target_gone', lastError: 'lane_rebound' });
    } catch (error) {
      // REPORT: the rebind itself already happened; stale mail is the smaller harm than a lost rebind.
      console.error(`[lane-rebind] settling the previous holder's event ${id} failed:`, (error && error.message) || error);
    }
  }
}

/**
 * move ONE lane's binding to `ctmSessionId`, tell both sides, and leave both sessions running.
 *
 * Refusals (in this order — `invalid_request` and the lane's own facts come before any write):
 *   invalid_request   — `reason` missing or outside 3..500 characters.
 *   lane_unknown      — no lane row for `ticketId`.
 *   lane_ended        — the lane carries `ended_json`.
 *   lane_remote       — the lane's session lives on another machine (only that box can rebind it). A
 *                       LAUNCHED remote lane first gets one `program.lane_control` resume ask, and
 *                       an unreachable box raises `lane_machine_unreachable` instead.
 *   lane_machine_unreachable — a launched remote lane whose box did not answer in time.
 *   not_em            — the caller is not the EM of THIS lane's program.
 *   session_not_found — `deps.sessionExists(ctmSessionId)` is not `true`.
 *   already_bound     — the lane is already bound to this very session.
 *   already_member    — the target is a member of another program, or a TL holding another lane.
 *   binding_changed   — the compare-and-swap lost; NOTHING else was written.
 *
 * A target that is a TICKETLESS TL of this same program is exactly the orphan this exists for, so it
 * is admitted (it is the caller's own program saying the same thing about the same lane).
 *
 * @param {{callerSessionId:string, ticketId:string, ctmSessionId:string, reason:string,
 *          expectedCtmSessionId?:string|null}} args
 * @param {{db:object, mutate:Function, now?:Function, sessionExists:(id:string)=>boolean,
 *          enqueueLaneMessage:Function, getTitle?:(id:string)=>string}} deps
 * @returns {Promise<{ok:true, ticket_id:string, ctm_session_id:string,
 *                    previous_ctm_session_id:string|null, rebound:true}>}
 */
async function rebindLane(args = {}, deps = {}) {
  const db = deps.db;
  const mutate = deps.mutate;
  const callerSessionId = String(args.callerSessionId || '').trim();
  const ticketId = String(args.ticketId || '').trim();
  const ctmSessionId = String(args.ctmSessionId || '').trim();
  const reason = nonEmptyString(args.reason) ? String(args.reason).trim() : '';

  // 1. the reason is the audit trail of WHY this session keeps the lane; both sides are told it.
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
    throw refuse('invalid_request', `program_adopt needs a reason of ${REASON_MIN}..${REASON_MAX} characters.`, { field: 'reason' });
  }

  // 2. the lane under test.
  const lane = ticketId ? getLane(db, ticketId) : null;
  if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });
  if (lane.ended) throw refuse('lane_ended', 'This lane has ended; its binding can no longer move.', { ticket_id: ticketId });
  // This door MOVES a binding, and a binding the home holds for a session that lives
  // on another machine cannot move here — so the refusal stays for every remote lane. What changes is that
  // a LAUNCHED remote lane (`placement.remote.origin === 'launched'`) is a lane the box owns the lifecycle
  // of: the home first sends the box the one `program.lane_control` (action resume) — the SAME delegation
  // `program-ops.js#laneResume` uses — so the box's session is re-asserted and the home row's `remote`
  // block is refreshed. A transport failure raises `lane_machine_unreachable` (never re-placed); an
  // answer still leaves the binding untouched, so the EM gets the named `lane_remote` refusal either way.
  // An ADOPTED remote lane (never launched) is not this module's business: no ask, the plain refusal.
  let boxAsked = false;
  if (nonEmptyString(lane.machineId)) {
    if (isLaunchedRemote(lane) && typeof deps.sendToMachine === 'function') {
      await remoteLaneResume(lane, {
        db,
        mutate,
        now: deps.now,
        deps,
        programId: lane.programId,
        callerSessionId,
        homeInstanceId: typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId() : '',
      });
      boxAsked = true;
    }
    throw refuse('lane_remote', "This lane's session lives on another machine; only that box can rebind it."
      + (boxAsked ? ' The lane was asked to resume there.' : ''), {
      ticket_id: ticketId, machine: lane.machineId,
    });
  }

  // 3. the caller must be THIS lane's program's EM (never a name in the body — the membership row is
  //    the identity, exactly as every other program door resolves it).
  const caller = callerSessionId ? getMember(db, callerSessionId) : null;
  if (!caller || caller.role !== 'em' || String(caller.programId) !== String(lane.programId)) {
    throw refuse('not_em', 'Only the program EM may rebind a lane.', { ctmSessionId: callerSessionId, program_id: lane.programId });
  }

  // 4. the target must be a session this CTM holds. No reader wired, or a false
  //    answer, is refused — never invented liveness.
  const exists = typeof deps.sessionExists === 'function' ? deps.sessionExists(ctmSessionId) === true : false;
  if (!exists) throw refuse('session_not_found', `No live session ${ctmSessionId}.`, { ctm_session_id: ctmSessionId });

  // 5. the lane is already this session's — nothing to do, and not a rebind.
  const previous = lane.ctmSessionId || null;
  if (previous === ctmSessionId) {
    throw refuse('already_bound', 'That session already holds this lane.', { ticket_id: ticketId, ctm_session_id: ctmSessionId });
  }

  // 6. the target's membership: none at all, OR a TICKETLESS 'tl' of this same program (the orphaned
  //    original TL — the case this door exists for). A member of another program, or a TL holding
  //    another lane, is a real membership and still refuses.
  const target = getMember(db, ctmSessionId);
  if (target) {
    const sameProgram = String(target.programId) === String(lane.programId);
    const ticketlessTl = target.role === 'tl' && !nonEmptyString(target.ticketId);
    if (!sameProgram || !ticketlessTl) {
      throw refuse('already_member', 'That session is already a program member.', { ctm_session_id: ctmSessionId });
    }
  }

  // --- the writes: each awaited, a failure stops before the next --------------------------------
  const at = toIso(deps.now);
  // the compare-and-swap. The caller may name the value it believes held the lane; otherwise the
  // row it just read is the expectation. A lost swap writes NOTHING else.
  const expected = args.expectedCtmSessionId !== undefined ? args.expectedCtmSessionId : previous;
  const swapped = await mutate('programLaneRebind', {
    ticketId: lane.ticketId, expectedCtmSessionId: expected, ctmSessionId, updatedAt: at,
  });
  if (!swapped || swapped.changes !== 1) {
    throw refuse('binding_changed', 'The lane binding moved while you were deciding; nothing was written.', { ticket_id: lane.ticketId });
  }
  // The kept session holds the lane. `programMemberUpsert` keeps `joined_at` on conflict (only the
  // program/role/ticket move), so an existing orphan row keeps the time it really joined.
  await mutate('programMemberUpsert', {
    ctmSessionId, programId: lane.programId, role: 'tl', ticketId: lane.ticketId, joinedAt: at,
  });
  if (previous) {
    // the lane moved, so the old holder's pending mail about it is history — settled before the
    // release notice below, which is the one row this session is still meant to see.
    await settleReboundHolderMail({ db, mutate }, { programId: lane.programId, previous, ticketId: lane.ticketId });
    // The previous holder's row STAYS (it is still a member session), its ticket goes — the same
    // shape reseat.js's defaultEndMembership wrote, now an explicit release.
    await mutate('programMemberUpsert', {
      ctmSessionId: previous, programId: lane.programId, role: 'tl', ticketId: null, joinedAt: at,
    });
    await deps.enqueueLaneMessage({
      programId: lane.programId,
      target: previous,
      from: callerSessionId,
      notice: 'release', // exempts it: the old holder is no longer the lane's addressee, by design
      text: `Lane ${lane.slug} (${lane.ticketId}) was rebound by the EM to session ${titleOf(deps, ctmSessionId)}: ${reason}.`
        + ' You are no longer this lane\'s TL. Stop working on it: do not report on it, land its branch, or touch its jobs or worktree.',
    });
  }
  await deps.enqueueLaneMessage({
    programId: lane.programId,
    target: ctmSessionId,
    from: callerSessionId,
    text: `The EM made you the TL of lane ${lane.slug} (${lane.ticketId}): ${reason}.`
      + ' memda_program_report works for you again.',
  });
  // the lane is reachable again by construction — its next loss earns a fresh notice.
  clearLaneGoneEpisode(lane.ticketId);
  return {
    ok: true,
    ticket_id: lane.ticketId,
    ctm_session_id: ctmSessionId,
    previous_ctm_session_id: previous,
    rebound: true,
  };
}

module.exports = { rebindLane, REASON_MIN, REASON_MAX };
