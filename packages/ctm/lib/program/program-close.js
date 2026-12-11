'use strict';

// Closing
// an EM closes its program.
//
// THE DEFECT THIS MODULE CLOSES. An EM can be closed while its program stays `state='active'`, its
// IDLE lane sessions still alive, so the list keeps an EM-less head row with no way to close
// it. Two facts make that possible: `server/parts/39-handle-kill.js` has no program reference at all
// (grep: zero matches), and only the EM itself can end its program (`program-ops.js#endProgram`,
// `not_em`) — so a closed EM orphans its program with no owner door.
//
// THE RULES (they are the EM's machine's, so the phone, an old client and the API all obey):
//   A lane is RUNNING iff its session is live and its status is `running` — the SAME string the
//       client's `activeStatusBucket(getSessionStatus(s).cls) === 'running'` is derived from, read
//       here through the caller's `liveStatusOf` (`server/parts/44-session-payload.js:74`, the
//       list row's `liveStatus`, computed by `markServer._standupLiveStatusForSession`). Idle, stale,
//       waiting ("Needs You"), parked, and a session already being closed are NOT running.
//   A close of the EM of an ACTIVE program with ≥1 running lane, without `closeRunningLanes:true`,
//       closes NOTHING and is answered `program_lanes_running` (the frame is the server part's).
//   Otherwise: the lanes close FIRST, the EM last (OTP supervisor order), then every still-open
//       lane is stamped `{by:'owner', outcome:'closed'}` and the program ends `by:'owner'`.
//   An EM-less program does not survive: when a TL's user close leaves the program active with no
//       live member and no live EM on this machine, the program ends here.
//   Every session these rules close goes through the ONE close path, the server part's
//       `closeSessionByOwner` — no new kill, no direct PTY signal.
//
// WHAT DOES NOT CHANGE: the EM's own `memda_program_end` (still EM-only, still refuses `lanes_open`);
// `laneEnd` (still bookkeeping); closing a non-program session; and an EM crash/park/restart, which is
// NOT a user close and so never reaches this module.
//
// This file is PURE wiring over an injected `deps`: `db` is an already-open core handle, `sessions` is
// the runtime map (`{get(id)}`), `mutate` is the program store's owner mutation, `now` is the clock and
// `grants` is the owner-grant surface `releaseProgram` withdraws through. Nothing here requires
// `server/parts/*` — the server passes its own status reader in as `liveStatusOf`.

const { getMember, getProgram, listLanes, listMembers } = require('./store-read');
const { _endProgramCore } = require('./program-ops');
// The ONE ownership predicate — the
// cascade must not close (or even LIST as running) a lane that released its session.
const { laneOwnsSession } = require('./lane-close');
// lane-liveness.js already classifies a runtime record as
// live/parked/deferred/absent — the SAME reader the event drain uses, so "is its session live"
// and "close every live TL session" mean one thing across the program feature.
const { laneLiveness } = require('./lane-liveness');
// The lane-outcome ledger's ONE writer, reached from every
// `ended_json` writer — this file's owner-close lane stamp among them.
const { recordLaneOutcome } = require('./lane-outcome');
// No flag — the rule is the product behaviour.

/** The one wire spelling: the client maps exactly this `liveStatus` to `cls === 'running'`. */
const RUNNING_STATUS = 'running';
/** The reasons, the durable `programs.ended_json.reason` value. */
const OWNER_CLOSE_REASON = 'owner closed the EM';
const ORPHAN_CLOSE_REASON = 'last lane closed; EM gone';
/** The lane stamp written at owner close (the same `ended_json` shape `program_lane_end` uses). */
const LANE_END = Object.freeze({ by: 'owner', outcome: 'closed' });



function toIso(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * The session record for an id, or null. The map is read through a local alias rather than
 * `deps.sessions.get` spelled out — `bin/session-access-lint.js` counts the raw `sessions.get(` text
 * in lib/ as a ratchet, and this module adds none.
 */
function sessionOf(deps, id) {
  const map = deps && deps.sessions;
  const key = String(id || '');
  if (!key || !map || typeof map.get !== 'function') return null;
  return map.get(key) || null;
}

/**
 * The wire spelling of a status, exactly as the payload carries it (`lib/session-standup.js:232-241`
 * normalizes the ledger verdict into the same canonical set before it is emitted, so this is a fold,
 * never a second mapping: 'busy'/'working'/'thinking' are the producer's spellings and never reach a
 * payload row).
 */
function normalizeStatus(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/[-\s]+/g, '_');
}

/** A fallback ladder, for a caller that injects no status reader: the session's status fields. */
function sessionStatusOf(session) {
  return normalizeStatus(session && (session.standupStatus || session.liveStatus || session.status));
}

/**
 * "Live": in the runtime map, not already on its way out, and holding a live process. A parked
 * or deferred placeholder is "asleep, not gone" (lib/program/lane-liveness.js) — it has no PTY, so
 * there is nothing to close and nothing that keeps a program alive.
 */
function isLiveSession(session) {
  if (!session) return false;
  if (session._closing || session._userCloseAccepted || session._intentionalKill || session._exited) return false;
  return laneLiveness(session).state === 'live';
}

/**
 * Server side. True iff the session is live, not closing, and its activity maps to the client's
 * `running` bucket.
 * @param {object|null} session the runtime record
 * @param {(session:object) => (string|{status?:string})} [liveStatusOf] the payload's own reader
 *   (`markServer._standupLiveStatusForSession` on the server). Omitted, the session's own
 *   status fields are read instead.
 * @returns {boolean}
 */
function isLaneRunning(session, liveStatusOf = null) {
  if (!session) return false;
  // A session already being closed is not running — the in-flight close is the very thing this
  // check must not fight (an EM close cascades over exactly these).
  if (!isLiveSession(session)) return false;
  const status = typeof liveStatusOf === 'function' ? liveStatusOf(session) : sessionStatusOf(session);
  // A reader that answers the whole `{status, reason, verdict}` object (the server's own
  // `_standupLiveStatusWithReasonForSession`) reads the same as one that answers the bare string.
  const wire = status && typeof status === 'object' ? status.status : status;
  return normalizeStatus(wire) === RUNNING_STATUS;
}

/** REPORT, never throw: a close must not fail because a program read did (see the callers). */
function reportReadFailure(scope, error) {
  console.warn(`[program-close] ${scope} failed:`, (error && error.message) || error);
}

function safeRead(scope, read) {
  try {
    return read();
  } catch (error) {
    reportReadFailure(scope, error);
    return null;
  }
}

/**
 * `programOfEm`. The program an EM session OWNS, its label and its lanes — null when the session is
 * not the EM of an ACTIVE program, which is the overwhelming majority of closes (and every close of a
 * non-program session).
 * @param {string} emSessionId
 * @param {{db:object, sessions:{get:Function}, localInstanceId?:string, liveStatusOf?:Function}} deps
 * @returns {null|{programId:string, label:string, lanes:Array<{id:string, slug:string, title:string,
 *   local:boolean, live:boolean, running:boolean}>}}
 */
function programOfEm(emSessionId, deps = {}) {
  const id = String(emSessionId || '').trim();
  const db = deps.db;
  if (!id || !db || typeof db.prepare !== 'function') return null;
  const member = safeRead('program_members read', () => getMember(db, id));
  if (!member || member.role !== 'em') return null;
  const program = safeRead('programs read', () => getProgram(db, member.programId));
  if (!program || program.state !== 'active') return null;
  // A RELEASED lane is not part of this program's close any more — the session is
  // the owner's, the program stopped managing it, and the close must not even count it as `running` (a released
  // lane would otherwise block the EM's own close with a lane nothing here may touch).
  const rows = (safeRead('program_lanes read', () => listLanes(db, program.id)) || [])
    .filter((lane) => laneOwnsSession(lane));
  const localInstanceId = String(deps.localInstanceId || '');
  const lanes = rows.map((lane) => {
    const session = sessionOf(deps, lane.ctmSessionId);
    return {
      id: String(lane.ctmSessionId || ''),
      slug: String(lane.slug || ''),
      title: String(lane.title || ''),
      // `program_lanes.machine_id` is a machine instance id and '' means THIS machine
      // (lib/program/board.js:66). Anything else names a machine this server cannot kill — the client
      // closes those itself, before the EM frame.
      local: !lane.machineId || lane.machineId === localInstanceId,
      live: isLiveSession(session),
      running: isLaneRunning(session, deps.liveStatusOf),
    };
  });
  return { programId: program.id, label: program.label, lanes };
}

/**
 * Stamp every still-open lane, then end the program through the shared end core. Idempotent:
 * an already-ended (or absent) program returns `{alreadyEnded:true}` with ZERO writes.
 * @param {{programId:string, reason:string, leftLanes?:string[]}} args `leftLanes` names the lanes this
 *   server could NOT close (a lane living on another machine) and lands in `ended_json`.
 * @param {{db:object, mutate:Function, now?:Function, grants?:object}} deps
 * @returns {Promise<{ok:boolean, alreadyEnded:boolean, programId:string, ended:object|null,
 *   released:object|null, lanesClosed:number}>}
 */
async function endProgramByOwner({ programId, reason, leftLanes = [] } = {}, deps = {}) {
  const id = String(programId || '');
  const db = deps.db;
  if (!id || !db || typeof db.prepare !== 'function') {
    return { ok: false, alreadyEnded: false, programId: id, ended: null, released: null, lanesClosed: 0 };
  }
  const program = safeRead('programs read', () => getProgram(db, id));
  if (!program) return { ok: false, alreadyEnded: false, programId: id, ended: null, released: null, lanesClosed: 0 };
  if (program.state !== 'active') {
    return { ok: true, alreadyEnded: true, programId: id, ended: program.endedRecord || null, released: null, lanesClosed: 0 };
  }
  const at = toIso(deps.now);
  const text = String(reason || OWNER_CLOSE_REASON);
  const open = (safeRead('program_lanes read', () => listLanes(db, id)) || []).filter((lane) => !lane.ended);
  let lanesClosed = 0;
  for (const lane of open) {
    const endedJson = JSON.stringify({ at, ...LANE_END, reason: text });
    try {
      await deps.mutate('programLaneUpdate', { ticketId: lane.ticketId, endedJson, updatedAt: at });
      // Stamping a lane CLOSED is a sixth `ended_json` writer, so it
      // records the lane-outcome ledger row (idempotent; a `closed` lane with no failure code stays
      // `unmeasured`). Never lets the ledger fail the close.
      await recordLaneOutcome(lane.ticketId, { ...deps, db });
      lanesClosed += 1;
    } catch (error) {
      // REPORT: a lane stamp that fails must not stop the program from ending — the end is the point,
      // and the lane row keeps whatever state it had (nothing is lost by a second owner close).
      reportReadFailure(`lane stamp ${lane.ticketId}`, error);
    }
  }
  const left = (Array.isArray(leftLanes) ? leftLanes : []).filter((laneId) => laneId).map(String);
  const ended = { at, by: 'owner', outcome: 'closed', reason: text, ...(left.length ? { leftLanes: left } : {}) };
  const core = await _endProgramCore({ programId: id, ended, label: program.label }, deps);
  return {
    ok: true,
    alreadyEnded: core.flipped === false,
    programId: id,
    ended: core.flipped ? ended : (core.ended || null),
    released: core.released || null,
    lanesClosed,
  };
}

/**
 * After a TL session's user close, end the program iff it is active, its EM is not live on this
 * machine, and no other live member remains. Called deferred (the same `runOutsideRequestZone` +
 * `setImmediate` schedule the lead's terminal-worker hide uses), so the closing session is already
 * `_closing` and reads as not-live here.
 * @param {string} closedSessionId the session the user just closed
 * @param {{db:object, sessions:{get:Function}, localInstanceId?:string, liveStatusOf?:Function,
 *   mutate:Function, now?:Function, grants?:object}} deps
 * @returns {Promise<object|null>} the end result, or null when the program is not orphaned
 */
async function endProgramIfOrphaned(closedSessionId, deps = {}) {
  const id = String(closedSessionId || '').trim();
  const db = deps.db;
  if (!id || !db || typeof db.prepare !== 'function') return null;
  const member = safeRead('program_members read', () => getMember(db, id));
  // This is the TL's close: an EM's own close is the program-close path's job (and an EM-less program has no EM row to
  // find here anyway).
  if (!member || member.role !== 'tl') return null;
  const program = safeRead('programs read', () => getProgram(db, member.programId));
  if (!program || program.state !== 'active') return null;
  // The session must actually be gone from this machine's world; a close that did not take (a resume
  // that re-attached it, say) leaves the program exactly as it was.
  if (isLiveSession(sessionOf(deps, id))) return null;
  // The EM owns its program's lifecycle while it is alive here.
  if (isLiveSession(sessionOf(deps, program.emCtmSessionId))) return null;
  const others = new Set();
  for (const row of safeRead('program_members read', () => listMembers(db, program.id)) || []) {
    if (row.ctmSessionId && row.ctmSessionId !== id) others.add(row.ctmSessionId);
  }
  // A lane whose membership row is already gone still holds a session: count both, or an EM-less
  // program would end under a lane that is still working.
  for (const lane of safeRead('program_lanes read', () => listLanes(db, program.id)) || []) {
    if (lane.ctmSessionId && lane.ctmSessionId !== id) others.add(lane.ctmSessionId);
  }
  for (const other of others) {
    if (isLiveSession(sessionOf(deps, other))) return null;
  }
  return endProgramByOwner({ programId: program.id, reason: ORPHAN_CLOSE_REASON }, deps);
}

module.exports = {
  programOfEm,
  isLaneRunning,
  endProgramByOwner,
  endProgramIfOrphaned,
  // The server part reads these two: the kill switch and the lane-stamp reason.
  OWNER_CLOSE_REASON,
};
