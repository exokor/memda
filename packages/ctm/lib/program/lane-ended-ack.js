'use strict';

// Settling the UNLANDED WORK of a lane that is ALREADY ENDED.
//
// The lane-end door (lib/program/program-ops.js#laneEnd) refuses an end over a branch that is ahead of
// its landing target with no carrying job (`unlanded_work`) unless the EM passes an `unlanded_ack`,
// which lib/program/followups.js#applyUnlandedAck records — a `discard` on the ended record verbatim, a
// `followup` as ONE `program_followups` row (`source_kind:'lane_end'`, a `source_ref`). A lane ended
// BEFORE that gate existed holds neither, so the program ledger (lib/program/watchdog-wiring.js, through
// lib/program/lane-landing-sweep.js#recordedUnlandedAck) re-nags it every tick and the board keeps
// `needs_em:true` + `needs_em_reason:'unlanded_work'` on a lane the EM cannot reach: re-calling `laneEnd`
// with no outcome is refused `invalid_request` (the outcome is required).
//
// THIS module is the AMEND door. `laneEnd` dispatches here when the lane is ALREADY ended, the caller
// names NO outcome and passes a non-null `unlanded_ack`. It re-uses the lane-end door's own reading
// (lib/program/lane-unlanded.js#laneEndUnlandedCheck — the same git/landing read, the same
// session-cwd fallback via `sessionCwdReader`) and the same applier
// (lib/program/followups.js#applyUnlandedAck), then writes ONE `programLaneUpdate` carrying the ended
// record plus ONLY the ack fields — every other ended field stays byte-identical and its key order is
// preserved (the ack keys are appended). Nothing else of the end path runs: no session close, no marker
// clear, no ledger outcome row, no remote end.

const { ProgramError } = require('./program-error');
// The adopted-lane test the end door uses — an adopted lane's end is a RELEASE, never a close (there is
// no unlanded-work record to amend).
const { isAdoptedLane } = require('./lane-close');
const { createFollowups, applyUnlandedAck } = require('./followups');
// The SAME parse, the SAME gate reading and the SAME session-cwd reader the lane-end door runs.
const { laneEndUnlandedCheck, parseUnlandedAck, sessionCwdReader } = require('./lane-unlanded');
// The ONE predicate the ledger itself uses to decide an ended lane is already settled.
const { recordedUnlandedAck } = require('./lane-landing-sweep');

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

/** The clock's ISO stamp (`deps.now` a function/Date/epoch, as every program door reads it). */
function isoNow(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * Every follow-up row of a program (all states) — what `recordedUnlandedAck` reads to spot an
 * already-recorded followup ack. A read fault is REPORTED and answered `[]`: an unreadable row set is no
 * evidence of a prior ack, so the amend proceeds rather than refusing on a database hiccup.
 * @returns {Promise<Array<object>>}
 */
async function readFollowupRows(followups, programId) {
  try {
    return await followups.list({ programId, states: [] });
  } catch (error) {
    console.error('[lane-ended-ack] follow-up rows could not be read:', (error && error.message) || error);
    return [];
  }
}

/**
 * AMEND an ALREADY-ENDED lane with the EM's `unlanded_ack`, instead of re-ending it.
 *
 * The rules, in order:
 *   · the ack is parsed by the lane-end gate's own parser (`parseUnlandedAck`): malformed is the same
 *     `invalid_request` refusal laneEnd gives; a blank one (neither field) has nothing to amend and is
 *     refused `invalid_request` on `unlanded_ack`.
 *   · an ADOPTED lane is refused — its end was a release, not a close.
 *   · a lane whose end already recorded an ack is IDEMPOTENT: answered `already_recorded`, writing nothing.
 *   · the unlanded state is read by the SAME gate (`laneEndUnlandedCheck`); when it is not blocked
 *     (nothing unlanded, or `checked:false` "cannot check") the answer is `nothing_to_ack` and NOTHING is
 *     written — the ledger produces no fact in that state, so there is nothing to settle.
 *   · blocked + ack: `applyUnlandedAck` records the `discard` on a shallow COPY of the ended record (or
 *     files the one follow-up row), then `unlanded_ack_at`/`unlanded_ack_by` are appended and ONE
 *     `programLaneUpdate` writes the copy back. The member revision is bumped exactly when laneEnd would
 *     (a non-empty `machineId`), and nothing else of the end path runs.
 *
 * @param {{ticketId?:string, callerSessionId?:string, unlandedAck?:object}} args the caller's own args
 * @param {{mutate:Function, db:object, now?:Function, getSession?:Function, followups?:object}} deps
 * @param {object} lane the row `getLane` returned (its parsed `ended` record)
 * @param {object} [db] the caller's core handle (for the session-cwd fallback reader)
 * @returns {Promise<{ok:true, ended:true, amended?:true, unlanded_ack:string, followup_id?:string}>}
 */
async function ackEndedLane(args = {}, deps = {}, lane = {}, db = null) {
  const mutate = typeof deps.mutate === 'function' ? deps.mutate : null;
  if (!mutate) throw new TypeError('program/lane-ended-ack: deps.mutate is required');
  // 1. The lane-end gate's own parse. Malformed is the identical refusal; a blank ack has nothing to amend.
  const parsed = parseUnlandedAck(args.unlandedAck);
  if (!parsed.ok) throw refuse(parsed.code, parsed.message, { field: parsed.field });
  if (!parsed.ack) {
    throw refuse('invalid_request',
      'unlanded_ack must name exactly one of followup (a string) or discard (a string) to amend an ended lane.',
      { field: 'unlanded_ack' });
  }
  // 2. An adopted lane's end is a release — no unlanded-work record exists to amend.
  if (isAdoptedLane(lane)) {
    throw refuse('invalid_request', 'unlanded_ack does not apply to an adopted lane: its end is a release, not a close.',
      { field: 'unlanded_ack' });
  }
  const followups = deps.followups || createFollowups({ store: mutate });
  // 3. Idempotent: an ended lane that ALREADY recorded an ack is settled — write nothing.
  const rows = await readFollowupRows(followups, lane.programId);
  if (recordedUnlandedAck(lane, rows)) {
    return { ok: true, ended: true, unlanded_ack: 'already_recorded' };
  }
  // 4. The SAME reading the lane-end door takes, with the same session-cwd fallback.
  const unlandedDeps = {
    ...deps,
    getSession: typeof deps.getSession === 'function' ? deps.getSession : sessionCwdReader(db),
  };
  const gate = await laneEndUnlandedCheck({ lane, args: { unlandedAck: args.unlandedAck }, adopted: false, deps: unlandedDeps });
  if (gate.refuse) throw refuse(gate.refuse.code, gate.refuse.message, gate.refuse.extra);
  // 5. Nothing unlanded (or the state cannot be read): nothing to amend, and nothing to write.
  if (!gate.blocked) return { ok: true, ended: true, unlanded_ack: 'nothing_to_ack' };
  // 6. Amend the ended record IN PLACE. `copy` preserves the original key order; the ack keys are appended.
  const copy = { ...lane.ended };
  const before = new Set(rows.map((row) => String(row.id)));
  const failure = await applyUnlandedAck({ followups, lane, gate, ended: copy });
  if (failure) throw refuse(failure.code, failure.message, failure.field ? { field: failure.field } : {});
  const at = isoNow(deps.now);
  copy.unlanded_ack_at = at;
  copy.unlanded_ack_by = 'em';
  await mutate('programLaneUpdate', { ticketId: lane.ticketId, endedJson: JSON.stringify(copy), updatedAt: at });
  // 7. The member revision bump — exactly the condition laneEnd uses (a remote lane's claim mirrors it).
  if (nonEmptyString(lane.machineId)) {
    await mutate('programLaneMemberRevisionBump', { ticketId: lane.ticketId, updatedAt: at });
  }
  // The ONE new row a `followup` ack filed — its id rides back on the response (a discard files none).
  let followupId = null;
  if (gate.ack.key === 'followup') {
    const after = await readFollowupRows(followups, lane.programId);
    const added = after.find((row) => !before.has(String(row.id)));
    followupId = added ? added.id : null;
  }
  return {
    ok: true, ended: true, amended: true, unlanded_ack: gate.ack.key,
    ...(followupId ? { followup_id: followupId } : {}),
  };
}

module.exports = { ackEndedLane };
