'use strict';

// Remote-lane placement: the HOME half
// of a remote lane's LIFECYCLE.
//
// WHY IT IS A SEPARATE MODULE. `lib/program/program-ops.js` is at its 1,500-line cap, and a remote
// resume/end is a DIFFERENT sequence from a local one: the home writes the row and then asks the box
// over the pool transport. The three asks — resume, end, liveness — share one sender, one argument
// builder and one `placement_json.remote` writer, so they live together here and the doors only branch.
//
// THE LIFECYCLE RUNS WHERE THE SESSION LIVES. A lane whose `placement_json.remote.origin` is
// `'launched'` runs on the box it names; the home holds the ROW, the box holds the SESSION. So
// `remoteLaneResume` asks the box to run `resumeLaneCore` there, `remoteLaneEnd` asks it to close and
// clear, and `remoteLaneLivenessTick` asks it to classify — the home never guesses a session it cannot
// see. An ADOPTED remote lane (`origin !== 'launched'`) is NOT this module's business: it keeps the old
// release-only `lane_end` and the old `lane_remote` refusal, exactly as before (`isLaunchedRemote`).
//
// UNREACHABLE IS UNKNOWN, NOT GONE. A resume whose transport fails sets `remote.state =
// 'unknown'` and raises `lane_machine_unreachable` — the lane is NEVER re-placed or ended on silence.
// An end whose transport fails still ends the HOME lane (the EM asked), with `remote.end_pending_remote
// = true` and ONE `program.lane_control` (action end) outbox row for `lib/program/reconcile.js` to
// re-send on its existing backoff; the box's claim releases when the row finally lands.
//
// NO SSH, NO SECOND DIAL PATH. Every byte travels over `ctx.deps.sendToMachine` — the INJECTED
// transport seam (`lib/program/lane-placement-wiring.js#buildRemoteLaneDeps`), never a require of
// `peer-transport` or `../hub-bridge-box` here, so the program suite stays out of the `db.js` forward
// closure (tools/test-reach-lint.js `hubFilesOver25Pct`).

const { ProgramError } = require('./staffing');

/** The home waits 15 s for a `program.lane_control` answer (the op's own deadline). */
const CONTROL_DEADLINE_MS = 15000;
/** A launched remote lane is probed with `liveness` at most once per minute, per lane. */
const LIVENESS_INTERVAL_MS = 60_000;

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  const ms = Number(value);
  const date = new Date(Number.isFinite(ms) ? ms : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/** The injected clock, read as milliseconds (a function or a raw value — the lane-create-remote rule). */
function clockMs(now) {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date) return value.getTime();
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
}

/** The home row's `placement_json` and its `remote` block, read in ONE statement. */
function readLaneState(db, ticketId) {
  try {
    const row = db.prepare('SELECT placement_json FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
    if (!row) return { placement: {}, remote: {} };
    let placement = row.placement_json;
    try {
      placement = JSON.parse(String(placement));
    } catch {
      placement = {}; // expected: a corrupt placement column is "no placement", never a throw
    }
    if (!placement || typeof placement !== 'object') placement = {};
    const remote = placement.remote && typeof placement.remote === 'object' ? placement.remote : {};
    return { placement, remote };
  } catch {
    return { placement: {}, remote: {} }; // expected: no program_lanes table -> no row to read
  }
}

/** Is this lane one placement LAUNCHED on another machine (never an adopted one)? PURE. */
function isLaunchedRemote(lane) {
  const placement = lane && lane.placement && typeof lane.placement === 'object' ? lane.placement : null;
  const remote = placement && placement.remote && typeof placement.remote === 'object' ? placement.remote : null;
  return Boolean(remote) && String(remote.origin) === 'launched';
}

/** The display name of the machine a launched lane runs on (its `remote.machine_name`, else its id). */
function machineNameOf(lane, remote) {
  const name = nonEmptyString(remote && remote.machine_name) ? String(remote.machine_name).trim() : '';
  if (name) return name;
  return String((lane && lane.machineId) || '');
}

/**
 * The transport seam, from `ctx.deps` and ONLY there (see the header). A hub that did not wire it is a
 * NAMED refusal — `lane_machine_unreachable` with `cause:'unwired'` — never a silent local fallback:
 * a lane the home cannot reach is a lane the home must not pretend to have acted on.
 */
function senderOf(deps) {
  const send = deps && deps.sendToMachine;
  if (typeof send !== 'function') {
    throw refuse('lane_machine_unreachable', 'the remote lane path is not wired: this hub has no sendToMachine seam', { cause: 'unwired' });
  }
  return send;
}

/**
 * The `program.lane_control` arguments. Kept in ONE function so the outbox row's payload and the
 * inline send are the SAME object — a reconciler resend is then byte-for-byte the first request.
 */
function controlArgsFor(ctx, { ticketId, action, deliveryId }) {
  return {
    delivery_id: String(deliveryId || `${action}:${ticketId}`),
    program_id: String(ctx.programId || ''),
    ticket_id: String(ticketId),
    action: String(action),
    home_instance_id: String(ctx.homeInstanceId || ''),
  };
}

/**
 * ONE transport send. Returns `{ ok:true, result }`, or `{ ok:false, code, cause }` for a transport
 * failure or a throw — never a rejection (the caller decides what a silent box means for its action).
 */
async function sendControl(ctx, { machineId, args }) {
  let peer = null;
  try {
    peer = await senderOf(ctx.deps)({
      machineInstanceId: String(machineId),
      callerSessionId: String(ctx.callerSessionId || ''),
      op: 'program.lane_control',
      args,
      deadlineMs: CONTROL_DEADLINE_MS,
    });
  } catch (error) {
    // REPORT: the transport is documented never to reject; a reject is still just "no answer". An
    // `unwired` seam (senderOf refused) keeps its own cause so the payload names it.
    console.warn('[lane-remote-lifecycle] lane_control send failed:', (error && error.message) || error);
    return { ok: false, code: 'machine_unreachable', cause: error && error.cause === 'unwired' ? 'unwired' : 'threw' };
  }
  if (!peer || peer.ok !== true) {
    return { ok: false, code: String((peer && peer.code) || 'machine_unreachable'), cause: 'transport' };
  }
  return { ok: true, result: peer.result && typeof peer.result === 'object' ? peer.result : {} };
}

/** Merge a patch into `placement_json.remote` (the durable remote state) and write the row. */
async function patchRemote(ctx, lane, patch, at) {
  const { placement, remote } = readLaneState(ctx.db, lane.ticketId);
  const next = { ...remote, ...patch };
  await ctx.mutate('programLaneUpdate', {
    ticketId: lane.ticketId,
    placementJson: JSON.stringify({ ...placement, remote: next }),
    updatedAt: toIso(at),
  });
}

/**
 * The refusal every transport failure raises — `{machine, machine_name, cause, last_contact_at,
 * outbox}`. Resume and end share the sentence; only `outbox` differs (a resume writes no row, an end
 * does), so the caller passes it. `cause` is the transport's own verdict (`transport` | `threw` |
 * `unwired`), and a hub that never wired the seam is `unwired` — never a silent local fallback.
 */
function unreachableRefusal(lane, remote, machineId, { cause, outbox } = {}) {
  const name = machineNameOf(lane, remote);
  return refuse('lane_machine_unreachable', `Machine ${name} is not reachable; the lane stays on it (state unknown).`, {
    machine: machineId,
    machine_name: name,
    cause: String(cause || 'transport'),
    last_contact_at: remote && remote.last_contact_at ? String(remote.last_contact_at) : null,
    outbox: outbox === true,
  });
}

/**
 * Ask the BOX to resume (`resumeLaneCore`) the lane it runs. On success the home row's
 * `remote` is refreshed (`state:'launched'`, `last_contact_at`); on a transport failure the row reads
 * `state:'unknown'` and the caller is refused `lane_machine_unreachable` (never re-placed).
 *
 * An ANSWER that is not `ok:true` (the box reached the guard but could not resume) is surfaced as the
 * box's own code — the box DID answer, so `last_contact_at` moves and the state stays `launched`.
 *
 * @param {object} lane the home's lane row (`getLane`)
 * @param {{db:object, mutate:Function, now:Function, deps:object, ticketId?:string,
 *   programId?:string, callerSessionId?:string}} ctx
 * @returns {Promise<{ok:true, state:string, liveness:object|null, reason?:string}>}
 * @throws {ProgramError} `lane_machine_unreachable`, or the box's own refusal code
 */
async function remoteLaneResume(lane, ctx = {}) {
  const ticketId = String(lane && lane.ticketId ? lane.ticketId : '');
  const remote = readLaneState(ctx.db, ticketId).remote;
  const machineId = String((lane && lane.machineId) || '');
  const at = clockMs(ctx.now);
  const args = controlArgsFor(ctx, { ticketId, action: 'resume' });
  const peer = await sendControl(ctx, { machineId, args });
  if (!peer.ok) {
    await patchRemote(ctx, lane, { state: 'unknown', last_error: 'lane_machine_unreachable' }, at);
    // A resume is INLINE (no outbox row) — the EM retries it, the reconciler does not.
    throw unreachableRefusal(lane, remote, machineId, { cause: peer.cause, outbox: false });
  }
  const result = peer.result;
  if (result.ok !== true) {
    const error = result.error && typeof result.error === 'object' ? result.error : {};
    await patchRemote(ctx, lane, { state: 'launched', last_contact_at: toIso(at), last_error: String(error.code || 'resume_failed') }, at);
    throw refuse(String(error.code || 'resume_failed'), String(error.message || 'The box could not resume this lane.'), {
      ticket_id: ticketId, machine: machineId,
    });
  }
  await patchRemote(ctx, lane, {
    state: 'launched',
    ctm_session_id: String((lane && lane.ctmSessionId) || ''),
    last_contact_at: toIso(at),
    last_error: null,
  }, at);
  return {
    ok: true,
    state: String(result.state || 'live'),
    liveness: result.liveness || null,
    ...(result.reason ? { reason: String(result.reason) } : {}),
  };
}

/**
 * Ask the BOX to end the lane it runs, then end the HOME lane.
 *
 * The home lane's `ended_json` and revision bump are ALREADY written by the caller (the door writes the
 * record before this branch), so this function owns only the conversation: on an answer it returns the
 * box's `{closed, branch, worktree, unlanded}` for the EM report; on a transport failure it records
 * `remote.end_pending_remote = true` and writes ONE outbox row, so a box that comes back is ended by the
 * reconciler without the EM repeating anything.
 *
 * @returns {Promise<{ended:true, closed?:boolean, branch?:string, worktree?:string, unlanded?:boolean,
 *   end_pending_remote?:true, machine:string, machine_id:string, error?:object}>}
 */
async function remoteLaneEnd(lane, ctx = {}) {
  const ticketId = String(lane && lane.ticketId ? lane.ticketId : '');
  const remote = readLaneState(ctx.db, ticketId).remote;
  const machineId = String((lane && lane.machineId) || '');
  const name = machineNameOf(lane, remote);
  const at = clockMs(ctx.now);
  const args = controlArgsFor(ctx, { ticketId, action: 'end' });
  const peer = await sendControl(ctx, { machineId, args });
  if (!peer.ok) {
    await patchRemote(ctx, lane, { state: 'unknown', end_pending_remote: true, last_error: 'lane_machine_unreachable' }, at);
    await enqueueEndRow(ctx, { machineId, args, at });
    // An end is NOT refused — the home lane is over, and `outbox: true` says the row it wrote is
    // the durable half the reconciler re-sends. `cause` + `last_contact_at` ride along for the EM report.
    return {
      ended: true,
      end_pending_remote: true,
      machine: name,
      machine_id: machineId,
      cause: String(peer.cause || 'transport'),
      last_contact_at: remote && remote.last_contact_at ? String(remote.last_contact_at) : null,
      outbox: true,
    };
  }
  const result = peer.result;
  if (result.ok !== true) {
    const error = result.error && typeof result.error === 'object' ? result.error : { code: 'end_failed' };
    await patchRemote(ctx, lane, { state: 'launched', last_contact_at: toIso(at), last_error: String(error.code || 'end_failed') }, at);
    return { ended: true, closed: false, machine: name, machine_id: machineId, error };
  }
  await patchRemote(ctx, lane, { state: 'ended', end_pending_remote: false, last_contact_at: toIso(at), last_error: null }, at);
  return {
    ended: true,
    closed: result.closed === true,
    branch: String(result.branch || ''),
    worktree: String(result.worktree || ''),
    unlanded: result.unlanded === true,
    machine: name,
    machine_id: machineId,
  };
}

/**
 * The ONE `program.lane_control` (action end) outbox row on the existing `program_events` table. Its
 * `payload_json` is the arg object, so `lib/program/reconcile.js` re-sends the SAME request.
 */
async function enqueueEndRow(ctx, { machineId, args, at }) {
  try {
    await ctx.mutate('programEventEnqueue', {
      programId: String(ctx.programId || ''),
      targetCtmSessionId: machineId,
      kind: 'program.lane_control',
      payload: args,
      nextRetryAtMs: at,
      createdAtMs: at,
    });
  } catch (error) {
    // REPORT: the home lane is already ended; a row we could not write means the box is never told, which
    // is logged rather than allowed to fail the EM's end.
    console.error('[lane-remote-lifecycle] could not enqueue the end row:', (error && error.message) || error);
  }
}

/**
 * ONE `liveness` ask per launched remote lane per tick, at most once per 60 s per lane (the
 * rate limit reads `remote.last_contact_at`). A lane whose box answers gets `last_contact_at` moved
 * forward; a lane whose box does not gets `state:'unknown'` (never a re-place).
 *
 * @param {Array<object>} lanes the candidate lanes (only launched remotes are asked)
 * @param {{db:object, mutate:Function, now:Function, deps:object}} ctx
 * @returns {Promise<{checked:number, live:number, unknown:number, skipped:number}>}
 */
async function remoteLaneLivenessTick(lanes, ctx = {}) {
  const summary = { checked: 0, live: 0, unknown: 0, skipped: 0 };
  const at = clockMs(ctx.now);
  const list = Array.isArray(lanes) ? lanes : [];
  for (const lane of list) {
    if (!isLaunchedRemote(lane)) continue;
    const ticketId = String(lane.ticketId || '');
    if (!ticketId) continue;
    const remote = readLaneState(ctx.db, ticketId).remote;
    // A lane already waiting for a remote end has no liveness to ask about — the reconciler owns it now.
    if (remote.end_pending_remote === true) { summary.skipped += 1; continue; }
    const last = Date.parse(String(remote.last_contact_at || ''));
    if (Number.isFinite(last) && at - last < LIVENESS_INTERVAL_MS) { summary.skipped += 1; continue; }
    summary.checked += 1;
    const machineId = String(lane.machineId || '');
    const args = controlArgsFor(ctx, { ticketId, action: 'liveness', deliveryId: `liveness:${ticketId}:${at}` });
    const peer = await sendControl(ctx, { machineId, args });
    if (peer.ok && peer.result.ok === true) {
      await patchRemote(ctx, lane, { state: 'launched', last_contact_at: toIso(at), last_error: null }, at);
      summary.live += 1;
    } else {
      await patchRemote(ctx, lane, { state: 'unknown', last_error: 'lane_machine_unreachable' }, at);
      summary.unknown += 1;
    }
  }
  return summary;
}

module.exports = {
  remoteLaneResume,
  remoteLaneEnd,
  remoteLaneLivenessTick,
  isLaunchedRemote,
  machineNameOf,
  controlArgsFor,
  // The ONE `program.lane_control` transport send, exported so the home's forwarded-approval
  // answer rides the SAME primitive resume/end use — never a second spelling of the transport call.
  sendControl,
  CONTROL_DEADLINE_MS,
  LIVENESS_INTERVAL_MS,
};
