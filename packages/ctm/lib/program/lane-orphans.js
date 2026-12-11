'use strict';

// ORPHAN SURFACING — the read half of the duplicate-lane repair.
//
// WHY THIS MODULE EXISTS. CTM used to start a SECOND session for a live lane and move the binding
// (`program_lanes.ctm_session_id`) to it, leaving the first session running (the "orphan"). The
// re-seat also cleared the orphan's `program_members.ticket_id`, so every `memda_program_report` the
// orphan sent was refused `not_a_program_session`, which told it nothing, and the EM's board did not
// show the duplicate at all. The re-seat itself is gone; these two readers make the lanes it
// already produced visible and explain the refusal.
//
//   * `laneOrphans(db, lane, deps)` — the ORPHANED sessions of ONE un-ended LOCAL lane: sessions that
//     reported on the lane's ticket earlier and are now ticketless TLs of the same program while still
//     live/parked/deferred. This is what the board's `lane_duplicate` alert is built from. A session
//     that already holds ANOTHER un-ended lane is excluded: it is a lane, not an adopt
//     candidate, however its member row's ticket reads.
//   * `laneReboundFor(db, member)` — for a ticketless TL that still calls `memda_program_report`: the
//     un-ended lane its newest report names, when that lane is now bound to a DIFFERENT session. This
//     is what turns the generic refusal into the actionable `lane_rebound` one.
//
// PURE over the DB handle plus the injected readers: no fs, no network, no clock, no writes — the
// same shape lib/program/store-read.js and lib/program/lane-liveness.js have, so a test hands them a
// plain object literal. The `deps` shape is the board's own (`laneLiveness`/`sessionStatusFor`,
// the readers it already holds), so the board passes them and nothing new is wired.

const { getMember, getLane } = require('./store-read');

/** The liveness states that mean the session is still there — asleep counts, absent does not. */
const ORPHAN_LIVENESS = new Set(['live', 'parked', 'deferred']);

/** The ONE distinct-session read: every session that ever reported on the lane, with its last word. */
const ORPHANS_SQL = 'SELECT ctm_session_id, MAX(at) AS last_report_at FROM program_reports WHERE ticket_id = ? GROUP BY ctm_session_id';

/** The lane an orphan's newest report names — how a ticketless TL still knows what it worked on. */
const NEWEST_REPORT_SQL = 'SELECT ticket_id FROM program_reports WHERE ctm_session_id = ? ORDER BY id DESC LIMIT 1';

// The ONE membership fact `program_members.ticket_id` cannot be trusted for. A re-seat that
// cleared the orphan's ticket, or a write that died between `programLaneRebind` and the member upsert
// that follows it, leaves a session BOUND to a lane whose member row still says "no ticket". Such a
// session already holds a lane, so it is never an adopt candidate for another one — whatever its
// (possibly stale) member row says. Read from `program_lanes` itself, the column the binding really
// lives in, so the two tables cannot disagree.
const LANE_HOLDER_SQL = 'SELECT 1 FROM program_lanes WHERE ctm_session_id = ? AND ended_json IS NULL LIMIT 1';

function text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Is `member` a TL of `lane.programId` with no ticket (the shape the re-seat left behind)?
 * PURE over the member row lib/program/store-read.js#getMember returns. One orphan condition —
 * "the same program, role 'tl', and an empty ticketId" — is exactly this test.
 * @param {object|null} member a camelCase member row
 * @param {object} lane a camelCase lane row
 * @returns {boolean}
 */
function isTicketlessTlOf(member, lane) {
  if (!member) return false;
  if (String(member.programId) !== text(lane.programId)) return false;
  if (member.role !== 'tl') return false;
  return text(member.ticketId).length === 0;
}

/**
 * Is `session` the BOUND session of an un-ended lane — this program's or another's? PURE over
 * the handle; false when there is no `program_lanes` table at all (nothing can be a lane session).
 * @param {object} db an open core handle
 * @param {string} session a ctm_session_id
 * @returns {boolean}
 */
function holdsUnendedLane(db, session) {
  try {
    return Boolean(db.prepare(LANE_HOLDER_SQL).get(String(session)));
  } catch {
    /* expected: no program_lanes table yet (a bare program store) — no session is a lane holder */
    return false;
  }
}

/**
 * The ORPHANED sessions of one lane — distinct sessions that reported on the lane's ticket,
 * are not the lane's bound session, hold no OTHER un-ended lane, are still ticketless TLs of the same
 * program, and whose runtime liveness says they are still there (live / parked / deferred, and not
 * exited/closed in the ledger).
 *
 * The rule is deliberately CONSERVATIVE: an unknown liveness (no reader wired, or a reader that
 * refuses), an ended lane, a remote lane (`machine_id` non-empty — this process cannot classify a
 * session on another box), a session that is the bound session of another lane, or an exited/closed
 * session produce NO orphan, because a false alert would send the EM to repair a lane that is fine.
 * Ordering is `last_report_at` DESC, the newest proof first.
 *
 * @param {object} db an open core handle
 * @param {object} lane a lane row as lib/program/store-read.js#listLanes returns it (camelCase)
 * @param {{laneLiveness?:(id)=>({state}|null), sessionStatusFor?:(id)=>string|null}} [deps]
 * @returns {Array<{ctm_session_id:string, liveness:'live'|'parked'|'deferred', last_report_at:string}>}
 */
function laneOrphans(db, lane, deps = {}) {
  if (!db || typeof db.prepare !== 'function' || !lane) return [];
  // No liveness reader -> liveness is UNKNOWN, and an unknown never alerts (the caller wired nothing).
  if (typeof deps.laneLiveness !== 'function') return [];
  if (lane.ended) return [];
  // A lane on another machine: this process cannot classify its sessions, so it makes no claim.
  if (text(lane.machineId)) return [];
  const ticketId = text(lane.ticketId);
  if (!ticketId) return [];

  const bound = text(lane.ctmSessionId);
  let rows = [];
  try {
    rows = db.prepare(ORPHANS_SQL).all(ticketId);
  } catch {
    /* expected: no program_reports table yet (a database that never ran a program) — no orphan */
    return [];
  }

  const statusFor = typeof deps.sessionStatusFor === 'function' ? deps.sessionStatusFor : null;
  const orphans = [];
  for (const row of rows || []) {
    const session = text(row && row.ctm_session_id);
    if (!session || session === bound) continue; // the bound session is never its own lane's orphan
    // A session that already holds an un-ended lane is a lane, not an adopt candidate — even
    // when its member row's `ticket_id` was cleared behind it (a re-seat, or a crashed rebind write).
    if (holdsUnendedLane(db, session)) continue;
    if (!isTicketlessTlOf(getMember(db, session), lane)) continue;
    let liveness = null;
    try {
      liveness = deps.laneLiveness(session);
    } catch {
      /* expected: a reader that refuses is "no liveness reading" — an unknown never alerts */
      liveness = null;
    }
    const state = liveness && typeof liveness === 'object' ? String(liveness.state || '') : '';
    if (!ORPHAN_LIVENESS.has(state)) continue;
    if (statusFor) {
      let status = null;
      try {
        status = statusFor(session);
      } catch {
        /* expected: a ledger read that refuses is "no status reading" — the liveness verdict stands */
        status = null;
      }
      if (status === 'exited' || status === 'closed') continue;
    }
    orphans.push({
      ctm_session_id: session,
      liveness: state,
      last_report_at: row.last_report_at === undefined || row.last_report_at === null ? null : String(row.last_report_at),
    });
  }
  // Newest proof first. The stamps are ISO strings (TEXT columns), so a string compare is the order.
  return orphans.sort((a, b) => text(b.last_report_at).localeCompare(text(a.last_report_at)));
}

/**
 * What this ticketless TL's refusal should NAME — the lane its own newest report points at,
 * when that lane is un-ended, belongs to the same program, and is now bound to a DIFFERENT session.
 *
 * This is the difference between "you are not a program session" and "lane X is bound to session Y now,
 * here is the call that puts you back". Every other case — not a TL, holds a ticket, never reported, a
 * lane that ended, a lane still bound to this session — returns null and keeps today's refusal.
 *
 * @param {object} db an open core handle
 * @param {{ctmSessionId:string, programId:string, role:string, ticketId:string|null}} member a member
 *   row as lib/program/store-read.js#getMember returns it (camelCase)
 * @returns {{ticket_id:string, slug:string, bound_ctm_session_id:string}|null}
 */
function laneReboundFor(db, member) {
  if (!db || typeof db.prepare !== 'function' || !member) return null;
  if (member.role !== 'tl') return null;
  if (text(member.ticketId).length > 0) return null; // a TL that still holds a ticket is not an orphan
  const session = text(member.ctmSessionId);
  if (!session) return null;

  let row = null;
  try {
    row = db.prepare(NEWEST_REPORT_SQL).get(session);
  } catch {
    /* expected: no program_reports table yet — a session that never reported has no lane to name */
    return null;
  }
  const ticketId = text(row && row.ticket_id);
  if (!ticketId) return null;

  const lane = getLane(db, ticketId);
  if (!lane) return null; // the lane row is gone: nothing honest to name, so today's refusal stands
  if (text(lane.programId) !== text(member.programId)) return null;
  if (lane.ended) return null; // an ended lane has no live holder to send anyone back to
  const bound = text(lane.ctmSessionId);
  if (!bound || bound === session) return null; // unbound, or still bound to this session: not a rebind
  return { ticket_id: lane.ticketId, slug: lane.slug, bound_ctm_session_id: bound };
}

module.exports = { laneOrphans, laneReboundFor };
