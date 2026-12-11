'use strict';

// The EM's two decision doors, `laneAnswer` and `laneApproval`,
// moved VERBATIM out of lib/program/program-ops.js when that file went over its
// 1500-line file-size limit. program-ops.js still exports both doors (callers are unchanged); the
// helpers they share with every other door (`refuse`, `requireEm`, `requireDb`, `requireMutate`,
// `toIso`, `enqueueLaneMessage`) stay program-ops.js's own and are injected here, so there is ONE
// copy of each and no require cycle.

const { getLane, getMember, getProgram } = require('./store-read');
// The EM answer door reads the question ledger with the SAME reader the report
// recorder writes it through — one row shape, one notion of "open".
const { programQuestionGet } = require('../storage/program-store');
// The lane approval registry — the pending row the EM's tool settles (the same one
// lib/program/lane-approvals.js registered when the prompt parked).
const { pendingLaneApprovalIn, clearLaneApprovalIn } = require('./lane-approvals');
// The key door's own tables — the closed key set and its bytes, the per-dialog
// budget, and the fresh-screen dialog recompute. They live in lib/program/lane-key.js, which keeps the
// key vocabulary OUT of the two-value approval door above.
const { KEY_BUDGET, KEYS, bytesForKey, keysSentForDialog, dialogIdOfRead } = require('./lane-key');
// The refusal type. A TOP-LEVEL door (see the header of lib/program/lane-key.js) cannot
// borrow program-ops.js's `refuse` factory — program-ops.js requires THIS module, so requiring it back
// would be a cycle. ProgramError is the same class either way (lib/program/staffing.js).
const { ProgramError } = require('./staffing');
// The receipt row's hold — the 24 h RIDE hold, read from its owner
// (lib/program/events.js#RIDE_HOLD_MS) exactly as lib/program/report.js reads it for its own
// store-op-written row. One copy of the constant, never a second spelling of "24 h".
const { RIDE_HOLD_MS } = require('./events');

/**
 * @param {{refuse:Function, requireEm:Function, requireDb:Function, requireMutate:Function,
 *   toIso:Function, enqueueLaneMessage:Function}} helpers program-ops.js's own door helpers
 * @returns {{laneAnswer:Function, laneApproval:Function}}
 */
function createLaneDecisionDoors({ refuse, requireEm, requireDb, requireMutate, toIso, enqueueLaneMessage }) {
  /**
   * `memda_program_lane_answer` (EM only). The EM answers one or more OPEN lane questions:
   * every named row settles `answered`, and each DISTINCT lane gets exactly ONE `lane.message` through
   * the existing EM → TL delivery path ("Do not add a second EM→TL channel").
   *
   * The text names the rows it settles — `[EM answer to q_…] <answer>` — so the TL can match the answer
   * to the default it was proceeding on, and so a later reader of the lane's transcript sees which
   * question moved.
   *
   * Refusals, in the order they are decided: `question_not_in_program` (an id this program has no row
   * for), `not_em` (the caller is not that program's EM), `question_not_open` (an already
   * answered/defaulted/withdrawn row — the ledger settles ONCE). An ESCALATED row is still
   * answerable: the EM settles it `answered` like an open one.
   * @param {{callerSessionId:string, questionIds:string[], answer:string, overridesDefault?:boolean,
   *   decidedBy?:'em'|'owner'}} args
   * @param {{db:object, mutate:Function, router?:object, now?:Function}} deps
   * @returns {Promise<{ok:true, answered:string[], tickets:string[], event_ids:Array<number|null>}>}
   */
  async function laneAnswer(args = {}, deps = {}) {
    const mutate = requireMutate(deps);
    const db = requireDb(deps);
    const callerSessionId = String(args.callerSessionId || '').trim();
    const answer = typeof args.answer === 'string' ? args.answer : '';
    const ids = (Array.isArray(args.questionIds) ? args.questionIds : [])
      .map((value) => (value === undefined || value === null ? '' : String(value).trim()))
      .filter((value) => value !== '');
    if (!ids.length) throw refuse('invalid_request', 'lane_answer needs at least one question id.', { field: 'question_ids' });
    if (!answer.trim()) throw refuse('invalid_request', 'lane_answer needs the answer text.', { field: 'answer' });
    // `owner` only when the answer quotes the owner's own words. Anything else is the EM's.
    const decidedBy = String(args.decidedBy || 'em') === 'owner' ? 'owner' : 'em';

    // 1. resolve every row this program owns (the ledger is the program's, never another's).
    const unique = [...new Set(ids)];
    const rows = unique.map((id) => {
      const row = programQuestionGet(db, id);
      const lane = row ? getLane(db, row.ticketId) : null;
      if (!row || !lane) throw refuse('question_not_in_program', `No question ${id} in this program.`, { question_id: id });
      return { row, lane };
    });
    // 2. the caller must be the EM of EVERY program named. Naming a question of another program is
    // `not_em` — the same answer `memda_program_lane_message` gives for another program's lane.
    for (const programId of new Set(rows.map((entry) => String(entry.lane.programId)))) {
      requireEm(db, callerSessionId, programId);
    }
    // 3. only an OPEN or ESCALATED row can be answered: an escalated row is still the
    // EM's to settle, and the settle guard allows exactly `escalated → answered`. `defaulted`,
    // `answered` and `withdrawn` are terminal here — the same rule the store enforces.
    for (const { row } of rows) {
      if (row.state !== 'open' && row.state !== 'escalated') {
        throw refuse('question_not_open', `Question ${row.id} is already ${row.state}.`, { question_id: row.id, state: row.state });
      }
    }

    // One message per DISTINCT lane, naming every row it settles; the rows then settle `answered`.
    const byTicket = new Map();
    for (const entry of rows) {
      const group = byTicket.get(entry.row.ticketId) || { lane: entry.lane, ids: [] };
      group.ids.push(entry.row.id);
      byTicket.set(entry.row.ticketId, group);
    }
    const settledAt = toIso(deps.now);
    const overridesDefault = args.overridesDefault === true ? 1 : (args.overridesDefault === false ? 0 : null);
    const eventIds = [];
    for (const group of byTicket.values()) {
      const target = group.lane.ctmSessionId;
      if (target) {
        eventIds.push(await enqueueLaneMessage(deps, {
          programId: group.lane.programId,
          target,
          text: `[EM answer to ${group.ids.join(', ')}] ${answer}`,
        }));
      }
      for (const id of group.ids) {
        await mutate('programQuestionSettle', {
          id, state: 'answered', answer, decidedBy, overridesDefault, settledAt,
        });
      }
    }
    return {
      ok: true,
      answered: rows.map((entry) => entry.row.id),
      // The ticket ids are distinct TICKETS ("one message per distinct ticket"), never one per lane
      // row — the response counts deliveries, not rows.
      tickets: [...byTicket.keys()],
      event_ids: eventIds,
    };
  }

  // --- POST /api/programs/mine/lane-approval ----------------------------------------------------------

  /**
   * `memda_program_lane_approval` / `POST /api/programs/mine/lane-approval` (EM only). The EM
   * settles ONE open lane approval — the `lane.approval` line on its board — and CTM delivers the
   * decision through the SAME function the owner's click uses (the pending row holds that callback, so
   * Claude's hook park resolves and Codex's card delivery runs unchanged).
   *
   * decidedBy 'em' is recorded on the resolved runtime approval EVENT by the delivery path itself
   * (`_resolveHookApproval` passes source 'em'); the row's `decision_actor` column keeps the ASK-time decider
   * that goes with its `reason_code`. A DENY also passes the EM's
   * note to the lane as one `lane.message`.
   *
   * Refusals, in order: `not_em` (the caller is not that lane's program's EM), `approval_not_pending` (no
   * such approval is waiting — already answered, timed out, or never a lane approval), `approval_not_in_lane`
   * (the id is pending for a DIFFERENT lane).
   * @param {{callerSessionId:string, ticketId:string, approvalId:string, decision:'allow'|'deny', note?:string}} args
   * @param {{db:object, mutate:Function, router?:object, now?:Function}} deps
   */
  async function laneApproval(args = {}, deps = {}) {
    const db = requireDb(deps);
    const callerSessionId = String(args.callerSessionId || '').trim();
    const ticketId = String(args.ticketId || '').trim();
    const approvalId = String(args.approvalId || '').trim();
    const decision = String(args.decision || '').trim();
    if (decision !== 'allow' && decision !== 'deny') {
      throw refuse('invalid_request', "laneApproval needs decision 'allow' or 'deny'.", { field: 'decision' });
    }
    if (!approvalId) throw refuse('invalid_request', 'laneApproval needs an approval id.', { field: 'approval_id' });
    const lane = ticketId ? getLane(db, ticketId) : null;
    if (!lane) throw refuse('lane_unknown', 'Unknown lane ticket.', { ticket_id: ticketId });
    requireEm(db, callerSessionId, lane.programId);
    const pending = pendingLaneApprovalIn(deps, approvalId);
    if (!pending) throw refuse('approval_not_pending', `Approval ${approvalId} is not pending.`, { approval_id: approvalId });
    if (String(pending.ticketId) !== String(lane.ticketId)) {
      throw refuse('approval_not_in_lane', `Approval ${approvalId} is not this lane's.`, { approval_id: approvalId, ticket_id: ticketId });
    }
    clearLaneApprovalIn(deps, approvalId);
    const note = typeof args.note === 'string' ? args.note : '';
    let delivered = false;
    if (typeof pending.deliver === 'function') {
      // The park's own delivery, whichever provider parked — the Claude hook park resolves through
      // `_resolveHookApproval` and the Codex escalation through `resolveHumanApproval` (source 'em', the
      // call the owner's card uses), so the decision lands identically and is recorded `decidedBy: 'em'`.
      delivered = (await pending.deliver(decision, { source: 'em', note, decidedBy: 'em' })) !== false;
    }
    let eventId = null;
    if (decision === 'deny' && note.trim() && lane.ctmSessionId) {
      eventId = await enqueueLaneMessage(deps, {
        programId: lane.programId,
        target: lane.ctmSessionId,
        text: `[EM denied approval ${approvalId}] ${note}`,
      });
    }
    return { ok: true, approval_id: approvalId, decision, delivered, event_id: eventId };
  }

  return { laneAnswer, laneApproval };
}

// --- POST /api/programs/mine/lane-key ---------------------------------------------------------------
//
// A lane whose
// screen holds an unrecognised blocking dialog is BLOCKED on a keystroke nobody in the program
// can send: the EM reads the fact, and its answer is one key.
//
// WHY THIS DOOR IS A TOP-LEVEL EXPORT, not a member of the factory above. The factory's helpers
// (`refuse`, `requireEm`, `requireDb`, `requireMutate`) are program-ops.js's own, and program-ops.js
// requires this module — so a door that needs a helper the factory does not receive (the runtime
// session getter, the PTY write leaf, the fresh-screen reader) would have to be threaded through
// program-ops.js, which this change does not own. A top-level export takes its helpers from ITS arguments
// instead: `deps` is the whole surface (the same `programOpsDeps()` the route layer already builds,
// plus the four server-scope functions below), and the route row in
// lib/api/programs/init/01.js calls it directly.
//
// WHY IT IS HERE AND NOT IN THE APPROVAL DOOR. `laneApproval` settles a PARKED ROW whose
// vocabulary is two values (allow/deny) and whose delivery is the park's own callback. A dialog has
// no row, no approval id and no callback — its answer is a byte string typed into a PTY — so the two
// doors share nothing but the EM check. Widening the approval enum would have put "how do I type into
// a session?" on a door whose contract is "settle this parked approval".

/** The door's refusal, built on the one ProgramError class (lib/program/staffing.js). */
function keyRefuse(code, message, extra) {
  return new ProgramError(code, message, extra || {});
}

/** A trimmed string, or '' — the null-normalization every argument here uses. */
function keyArg(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/**
 * The door's fresh re-read: the raw signals `lib/program/lane-key.js
 * #dialogIdOfRead` needs to recompute the dialog id with the SAME detector used at classification. The
 * reader is a server-scope function (it needs the runtime session and a viewport read) injected
 * through `deps.readDialog`; NOTHING in lib/** may read a session map or a PTY itself
 * (bin/pty-input-path-lint.js, lib/session-access-lint.js).
 *
 * A reader that is unwired or throws is `read_unavailable` — never `dialog_changed`. The two mean
 * different things to the EM: "the screen changed, read the board and try again" vs "this CTM cannot
 * look at the screen at all", and a refusal that says the first when the second is true is a lie the
 * EM would retry against for ever.
 * @returns {Promise<object|null>}
 */
async function freshDialogRead(readDialog, sessionId) {
  try {
    return await readDialog(sessionId);
  } catch (error) {
    throw keyRefuse('read_unavailable', `The lane's screen could not be read: ${(error && error.message) || error}`, {});
  }
}

/**
 * The receipt: ONE `lane.key` program event — `{ticket_id, dialog_id, key, actor:'em', note}` — the
 * shape the event row spells. It is the row the budget above is counted from, so it is written through the STORE op
 * (`deps.mutate('programEventEnqueue', …)`, the same one lib/program/report.js#enqueueLaneEvidence
 * uses) and is durable whether or not anyone ever reads it.
 *
 * THE TARGET is the program's EM (`programs.em_ctm_session_id`, the target every EM-bound producer
 * uses), falling back to the caller — which IS the EM that just acted, so the row always has a real
 * session to name and the budget can never be lost to a program row with no EM stamp.
 *
 * THE HOLD is RIDE_HOLD_MS: a receipt must never wake the EM that performed the action (it asks for a
 * record, not a notice — the ledger row is where the EM is told). It rides out 24 h like
 * every ride fact, so it is read on the EM's next program call.
 *
 * NEVER THROWS. The bytes have already reached the PTY by the time this runs; a failed append must not
 * turn a delivered keystroke into an error the EM retries (a second key on the same dialog is exactly
 * what the budget exists to bound). The failure is REPORTED here and the response says so.
 * @returns {Promise<{event_id:number|null, appended:boolean}>}
 */
async function appendKeyReceipt({ mutate, db, lane, callerSessionId, payload, at }) {
  const program = lane.programId ? getProgram(db, lane.programId) : null;
  const target = (program && program.emCtmSessionId ? String(program.emCtmSessionId) : '') || callerSessionId;
  if (!target) return { event_id: null, appended: false };
  try {
    const result = await mutate('programEventEnqueue', {
      programId: lane.programId,
      targetCtmSessionId: target,
      kind: 'lane.key',
      payloadJson: JSON.stringify(payload),
      nextRetryAtMs: at + RIDE_HOLD_MS,
      createdAtMs: at,
    });
    const id = result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
    return { event_id: Number.isFinite(id) ? id : null, appended: true };
  } catch (error) {
    console.error('[program] lane.key receipt failed:', (error && error.message) || error); // REPORT
    return { event_id: null, appended: false };
  }
}

/**
 * The door: `POST /api/programs/mine/lane-key` — the EM sends ONE key to a lane of its own program
 * that is blocked on a dialog. Refusals, in the order they are decided (HTTP mapping in
 * lib/api/programs/init/01.js#laneKeyRefusalStatus):
 *
 *   invalid_request      (400) no/bad ticket id, no dialog id, or a key outside the closed set
 *   lane_not_found       (404) no such lane ticket
 *   not_em_of_program    (403) the caller is not THAT program's EM
 *   read_unavailable     (503) this CTM cannot re-read a session's screen (no reader wired / read failed)
 *   lane_not_live        (409) the lane has no running session (`lane_not_live` covers the PTY's own
 *                              preflight refusal too — a session with no `ptyProcess` IS not live)
 *   no_dialog            (409) the lane is running and not waiting on a dialog
 *   dialog_changed       (409) the fresh screen does not hold the dialog the EM named
 *   key_budget_spent     (409) KEY_BUDGET keys were already sent for that dialog_id
 *   write_unavailable    (503) this CTM has no PTY write leaf wired (the server's `_writeLifecyclePty`)
 *
 * The write is the ONLY write: `deps.writeLifecyclePty(session, bytes, 'program-em-key')` — the
 * server's single PTY write leaf, injected. `'program-em-key'` (never `'input'`) is
 * deliberate: `_writeLifecyclePty` stamps the "the user just did X" clocks only for source `'input'`,
 * and this keystroke is CTM-generated on the EM's instruction, not the human typing.
 *
 * @param {{callerSessionId:string, ticket_id:string, dialog_id:string, key:string, note?:string}} args
 * @param {{db:object, mutate:Function, getSession:Function, laneLiveness:Function,
 *   readDialog:Function, writeLifecyclePty:Function, scheduleWaitEvaluation?:Function,
 *   now?:Function}} deps
 * @returns {Promise<{ok:true, ticket_id:string, sent:string, dialog_id:string, event_id:number|null,
 *   receipt_appended:boolean, keys_sent:number}>}
 */
async function laneKey(args = {}, deps = {}) {
  const db = deps.db;
  if (!db) throw new TypeError('program/lane-decision-doors: deps.db is required');
  const mutate = deps.mutate;
  if (typeof mutate !== 'function') throw new TypeError('program/lane-decision-doors: deps.mutate is required');

  const callerSessionId = keyArg(args.callerSessionId);
  const ticketId = keyArg(args.ticket_id !== undefined ? args.ticket_id : args.ticketId);
  const dialogId = keyArg(args.dialog_id !== undefined ? args.dialog_id : args.dialogId);
  const note = typeof args.note === 'string' ? args.note : '';
  const key = keyArg(args.key);
  const bytes = bytesForKey(key);
  if (!ticketId) throw keyRefuse('invalid_request', 'lane_key needs the lane ticket id.', { field: 'ticket_id' });
  if (!dialogId) throw keyRefuse('invalid_request', 'lane_key needs the dialog_id you read.', { field: 'dialog_id' });
  if (bytes === null) {
    throw keyRefuse('invalid_request', `lane_key needs one key of: ${KEYS.join(', ')}.`, { field: 'key', accepted: KEYS });
  }

  // 1. the lane, then the caller: the EM of THAT lane's program and of no other.
  const lane = getLane(db, ticketId);
  if (!lane) throw keyRefuse('lane_not_found', `Unknown lane ticket ${ticketId}.`, { ticket_id: ticketId });
  const member = callerSessionId ? getMember(db, callerSessionId) : null;
  if (!member || String(member.role) !== 'em' || String(member.programId) !== String(lane.programId)) {
    throw keyRefuse('not_em_of_program', 'Only the program EM may send a key to its lane.',
      { ctmSessionId: callerSessionId, program_id: lane.programId });
  }

  // 2. the two server-scope functions this door cannot exist without. Checked BEFORE any read or write:
  // a CTM that cannot write must not spend the EM's keystroke on a fresh screen read first.
  const writePty = typeof deps.writeLifecyclePty === 'function' ? deps.writeLifecyclePty : null;
  if (!writePty) throw keyRefuse('write_unavailable', 'This CTM cannot write to a session PTY.', {});
  const readDialog = typeof deps.readDialog === 'function' ? deps.readDialog : null;
  if (!readDialog) throw keyRefuse('read_unavailable', 'This CTM cannot re-read a session screen.', {});

  // 3. the lane must be RUNNING and waiting on a dialog. `lane_liveness.js` keeps a dialog-blocked
  // session `live` (on purpose) and carries `block_code:'dialog'`, so these two refusals are the
  // two fields of one verdict. A lane with no readable liveness is NOT "live" — never invent a running
  // session (the reader answers null when the server wired no session getter).
  const liveness = typeof deps.laneLiveness === 'function' ? deps.laneLiveness(lane.ctmSessionId) : null;
  if (!liveness || String(liveness.state) !== 'live') {
    throw keyRefuse('lane_not_live', 'The lane is not running.', { ticket_id: ticketId, state: liveness ? String(liveness.state) : 'unknown' });
  }
  if (String(liveness.block_code || '') !== 'dialog') {
    throw keyRefuse('no_dialog', 'The lane is not waiting on a dialog.', { ticket_id: ticketId, block_code: liveness.block_code || null });
  }
  const session = typeof deps.getSession === 'function' ? deps.getSession(lane.ctmSessionId) : null;
  if (!session) throw keyRefuse('lane_not_live', 'The lane has no live session.', { ticket_id: ticketId, state: 'absent' });

  // 4. the fence: re-read the screen NOW and recompute the id with the SAME detector used before. The
  // id the session recorded at detection time can be up to one probe interval stale, and a key typed at
  // a screen that moved on is exactly the accident this refusal exists to prevent.
  const freshId = dialogIdOfRead(
    await freshDialogRead(readDialog, String(lane.ctmSessionId)),
    // The lane's provider, so the re-read's lane-menu fallback (a footer-free menu, e.g. Codex's
    // hook-trust screen) reads with the same detector the reconcile raised it through. Empty -> the
    // provider-agnostic detectors still name the menu.
    { providerId: session._providerId },
  );
  if (freshId !== dialogId) {
    throw keyRefuse('dialog_changed', 'The lane no longer shows that dialog.', { dialog_id: dialogId, current_dialog_id: freshId });
  }

  // 5. the budget, counted from the durable rows step 6 writes (an in-memory counter would reset with
  // every restart, and this process restarts often).
  const sentBefore = keysSentForDialog(db, lane.programId, dialogId);
  if (sentBefore >= KEY_BUDGET) {
    throw keyRefuse('key_budget_spent', `${sentBefore} key(s) were already sent for dialog ${dialogId}; ask the owner.`,
      { dialog_id: dialogId, sent: sentBefore, budget: KEY_BUDGET });
  }

  // 6. the write, through the ONE leaf. A preflight refusal (`!session.ptyProcess`) is `lane_not_live`:
  // the session is not running, which is exactly what that refusal means.
  const written = writePty(session, bytes, 'program-em-key');
  if (!written || written.posted !== true) {
    throw keyRefuse('lane_not_live', 'The lane did not accept the keystroke.', {
      ticket_id: ticketId, state: liveness.state, dispatch_disposition: (written && written.dispatchDisposition) || null,
    });
  }

  // 7. the receipt and the wait evaluation the door asks for: the keystroke just changed the screen, so
  // the pending dialog wait (and the block it holds) is re-evaluated instead of waiting for the next
  // timer. Neither can fail the door — the key is already delivered.
  const at = typeof deps.now === 'function' ? Number(new Date(deps.now()).getTime()) : Date.now();
  const payload = { ticket_id: ticketId, dialog_id: dialogId, key, actor: 'em', note };
  const receipt = await appendKeyReceipt({ mutate, db, lane, callerSessionId, payload, at });
  if (typeof deps.scheduleWaitEvaluation === 'function') {
    try {
      deps.scheduleWaitEvaluation(session, 'program-em-key');
    } catch (error) {
      console.error('[program] lane key wait evaluation failed:', (error && error.message) || error); // REPORT
    }
  }
  console.log(`[program] lane key ${ticketId} ${key} dialog=${dialogId} actor=em`);
  return {
    ok: true, ticket_id: ticketId, sent: key, dialog_id: dialogId,
    event_id: receipt.event_id, receipt_appended: receipt.appended,
    // What the EM has now spent on THIS dialog: the row it reads back must agree with the next call's
    // budget check, so the count is reported, not recomputed by the caller.
    keys_sent: sentBefore + 1,
  };
}

module.exports = { createLaneDecisionDoors, laneKey };
