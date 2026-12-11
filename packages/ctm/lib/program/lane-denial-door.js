'use strict';

// The denial door.
//
// THE EM ANSWERS FROM ITS OWN SESSION. Every refused lane tool call becomes ONE `lane.denial`
// program event addressed to the lane's EM (lib/program/lane-denials.js). This module is the OTHER half:
// the EM's answer door (`memda_program_lane_denial` / `POST /api/programs/mine/lane-denial`), whose whole
// job is to settle that one open denial. The rule it enforces is the reason it exists at all:
// approval happens on the EM / SA session, never by asking the owner to go to a TL session directly.
// Nothing here ever names the lane's session as somewhere the owner should go.
//
// THE THREE ANSWERS:
//   allow   — the call is permitted ONCE, for the exact tool + exact input (a one-shot allowance the
//             PreToolUse first check consumes). The lane is told to re-run exactly that call.
//   deny    — the refusal stands; an optional note reaches the lane as ONE `lane.message`.
//   relaunch— the refusal was a LOST AUTO-MODE CHECK (`kind:'no_verdict'`): Claude could not evaluate the
//             call, so the session's review is gone for the rest of its life and an allowance
//             cannot help. The lane is relaunched through the SAME path `laneResume` uses for
//             `credential_lost` (lib/program/program-ops.js, `deps.laneResume`), and nothing else.
//
// WHY THIS IS A TOP-LEVEL DOOR (`laneDenial(args, deps)`), like `laneKey` and not like the factory in
// lane-decision-doors.js: program-ops.js requires this module to reach the door, so requiring program-ops
// back for `requireEm`/`refuse`/`enqueueLaneMessage` would be a cycle. The route layer
// (lib/api/programs/init/01.js, beside `handlePostLaneKey`) therefore injects those helpers through
// `deps`, exactly as `laneKey` takes its server-scope readers. There is still ONE copy of each helper.
//
// THE OWNER TIER IS NOT GRANTED HERE. An owner-tier refusal is the owner's decision, so `allow`
// opens ONE owner question the EM owns and stops: `state:'owner_asked'`. The allowance is granted only
// when that question closes with the owner's verified words (see `onOwnerQuestionClosed`), which the
// owner-question store calls back through `deps.onClosed` (lib/program/owner-questions.js).

const { getLane, getMember } = require('./store-read');
// The ONE refusal type (lib/program/staffing.js). A top-level door cannot borrow program-ops.js's `refuse`
// factory for the reason above, and ProgramError is the same class either way.
const { ProgramError } = require('./staffing');
// The one tier table. A null tier is recomputed through it — deterministically, no LLM call.
const { approvalTier } = require('./lane-approvals');
const {
  openDenialById, answerDenial, grantAllowance, markOwnerAsked, readOwnerAsk, clearOwnerAsk, KIND_NO_VERDICT,
} = require('./lane-denials');

/** The note's ceiling — the same bound the other EM door's note uses (2,000 chars). */
const NOTE_MAX = 2000;
/** The two option labels the owner's card draws. */
const DECISIONS = Object.freeze(['allow', 'deny']);

/** The door's refusal, on the one ProgramError class. */
function denyRefuse(code, message, extra) {
  return new ProgramError(code, message, extra || {});
}

/** A trimmed string, or '' — the null-normalization every argument here uses. */
function denyArg(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/**
 * The ONE lane message an allow sends. It names the call in the SAME
 * `tool_name` + redacted `command` the board line showed, so the lane can match it to the refusal it saw.
 */
function allowText(entry) {
  const tool = denyArg(entry && entry.toolName) || 'the call';
  const command = denyArg(entry && entry.command);
  return `Your EM allowed the refused call: ${tool}${command ? ` ${command}` : ''}. Run exactly the same call again; it is allowed once.`;
}

/** The deny note's lane message — the `[EM denied …]` form lib/program/lane-decision-doors.js uses. */
function denyText(denialId, note) {
  return `[EM denied refusal ${denialId}] ${note}`;
}

/**
 * The owner question's text. Two choices, and the EM/card is the place to answer — never the lane's
 * session (tests/sa-owner-go-prompt-text.test.js reads this file).
 */
function ownerQuestionText() {
  return 'A tool call in your program\'s lane was refused by the permission check. Decide whether the lane may run that one call once, or not at all.';
}

/** The one question the owner answers (12..200 chars, no newline, ends "?"). */
function ownerAskText() {
  return 'Allow this refused call once, or deny it?';
}

/** The required how_to_answer — the EM's card, never the lane's session. */
function ownerHowToAnswer() {
  return 'Answer on the EM card for this program: "allow" releases the one call, "deny" refuses it. The EM session owns this question; the lane is told only when it is allowed.';
}

/**
 * The tier of a recorded denial. A recorded tier (the `ctm_hook` path, which HAD CTM's own
 * verdict) is used as-is. A NULL tier is recomputed through the one table from the verdict stored
 * when it had one, and otherwise from the ONE decision CTM made for that call — an `ask` on a lane with no
 * risk classes. NO LLM call: this is the deterministic table, and the worst case is `'em'` (the EM answers),
 * which is exactly the tier the flag being on implies. An owner tier can therefore only come from a
 * recorded verdict; nothing here invents one. PURE.
 * @param {object} entry the open denial
 * @param {object} lane
 * @returns {'auto'|'em'|'owner'}
 */
function tierOfDenial(entry, lane) {
  if (entry && entry.tier) return String(entry.tier);
  const recorded = entry && entry.verdict && typeof entry.verdict === 'object' ? entry.verdict : null;
  return approvalTier({ verdict: recorded || { decision: 'ask' }, lane });
}

/**
 * The door: the EM answers ONE refused lane call. Refusals, in the order they are decided (HTTP mapping
 * in lib/api/programs/init/01.js#laneDenialRefusalStatus):
 *
 *   invalid_request          (400) a missing ticket/denial id, a decision outside allow|deny|relaunch, or a
 *                                  note over NOTE_MAX
 *   lane_unknown             (404) no such lane ticket
 *   not_em                   (403) the caller is not THAT lane's program's EM
 *   denial_not_open          (409) no such denial is open (already answered, or never recorded)
 *   denial_not_in_lane       (409) the denial id belongs to a DIFFERENT lane
 *   relaunch_not_applicable  (409) `relaunch` on a kind that is not `no_verdict`; `allow` on `no_verdict`;
 *                                  or a relaunch that did not relaunch (no relauncher wired, or the lane's
 *                                  check is not lost right now)
 *   owner_question_failed    (503) the owner question could not be opened (no opener wired, or the store
 *                                  refused it)
 *
 * @param {{callerSessionId:string, ticket_id:string, denial_id:string,
 *   decision:'allow'|'deny'|'relaunch', note?:string}} args
 * @param {{db:object, mutate:Function, router?:object, now?:Function, laneResume?:Function,
 *   ownerQuestions?:object, enqueueLaneMessage?:Function}} deps
 * @returns {Promise<{ok:true, ticket_id:string, denial_id:string,
 *   state:'allowed'|'denied'|'relaunched'|'owner_asked', event_id?:number|null,
 *   relaunch_reason?:string|null, question_id?:string, tier?:string}>}
 */
async function laneDenial(args = {}, deps = {}) {
  const db = deps.db;
  if (!db) throw new TypeError('program/lane-denial-door: deps.db is required');
  const callerSessionId = denyArg(args.callerSessionId);
  const ticketId = denyArg(args.ticket_id !== undefined ? args.ticket_id : args.ticketId);
  const denialId = denyArg(args.denial_id !== undefined ? args.denial_id : args.denialId);
  const decision = denyArg(args.decision);
  const note = typeof args.note === 'string' ? args.note : '';
  if (!DECISIONS.includes(decision) && decision !== 'relaunch') {
    throw denyRefuse('invalid_request', "lane_denial needs decision 'allow', 'deny' or 'relaunch'.", { field: 'decision' });
  }
  if (note.length > NOTE_MAX) {
    throw denyRefuse('invalid_request', `lane_denial's note is longer than ${NOTE_MAX} characters.`, { field: 'note', max: NOTE_MAX });
  }
  if (!ticketId) throw denyRefuse('invalid_request', 'lane_denial needs the lane ticket id.', { field: 'ticket_id' });
  if (!denialId) throw denyRefuse('invalid_request', 'lane_denial needs the denial id.', { field: 'denial_id' });

  // 1. the lane, then the caller: the EM of THAT lane's program and of no other (another program's
  // EM gets `not_em`).
  const lane = getLane(db, ticketId);
  if (!lane) throw denyRefuse('lane_unknown', `Unknown lane ticket ${ticketId}.`, { ticket_id: ticketId });
  const member = callerSessionId ? getMember(db, callerSessionId) : null;
  if (!member || String(member.role) !== 'em' || String(member.programId) !== String(lane.programId)) {
    throw denyRefuse('not_em', 'Only the program EM may answer a lane refusal.', { ctmSessionId: callerSessionId, program_id: lane.programId });
  }

  // 2. the denial itself: OPEN, and this lane's. Both checks read the same index, so "open" here means
  // exactly what the board line the EM read meant.
  const entry = openDenialById(denialId);
  if (!entry) throw denyRefuse('denial_not_open', `Refusal ${denialId} is not open.`, { denial_id: denialId });
  if (String(entry.ticketId) !== String(lane.ticketId)) {
    throw denyRefuse('denial_not_in_lane', `Refusal ${denialId} is not this lane's.`, { denial_id: denialId, ticket_id: ticketId });
  }

  if (decision === 'deny') {
    answerDenial({ denialId, decision: 'deny', note });
    let eventId = null;
    if (note.trim() && lane.ctmSessionId) {
      eventId = await enqueue(deps, {
        programId: lane.programId, target: lane.ctmSessionId, text: denyText(denialId, note),
      });
    }
    return { ok: true, ticket_id: lane.ticketId, denial_id: denialId, state: 'denied', event_id: eventId };
  }

  if (decision === 'relaunch') {
    if (entry.kind !== KIND_NO_VERDICT) {
      throw denyRefuse('relaunch_not_applicable', 'That refusal was a decision, not a lost auto-mode check; answer it with allow or deny.', {
        denial_id: denialId, kind: entry.kind,
      });
    }
    const relaunch = typeof deps.laneResume === 'function' ? deps.laneResume : null;
    if (!relaunch) throw denyRefuse('relaunch_not_applicable', 'This CTM has no lane relauncher wired.', { denial_id: denialId });
    // The SAME door the EM's `program_lane_resume` uses: it reads the lane's own liveness, runs the
    // stranded-lead relaunch for a lost review, clears the gone episode and re-opens an ended lane.
    const resumed = await relaunch({ callerSessionId, ticketId: lane.ticketId }, deps);
    if (!resumed || resumed.state !== 'relaunched') {
      throw denyRefuse('relaunch_not_applicable', "The lane's auto-mode check is not lost right now, so there is nothing to relaunch.", {
        denial_id: denialId, state: (resumed && resumed.state) || null,
      });
    }
    answerDenial({ denialId, decision: 'relaunch' });
    return {
      ok: true, ticket_id: lane.ticketId, denial_id: denialId, state: 'relaunched',
      relaunch_reason: resumed.reason ? String(resumed.reason) : null,
    };
  }

  // allow. A lost auto-mode check cannot be allowed — the session cannot review ANY call any more, so
  // one allowance would only move the wall.
  if (entry.kind === KIND_NO_VERDICT) {
    throw denyRefuse('relaunch_not_applicable', "That call lost the lane's auto-mode check; relaunch the lane instead of allowing it.", {
      denial_id: denialId, kind: entry.kind, answer: 'relaunch',
    });
  }

  const tier = tierOfDenial(entry, lane);
  if (tier === 'owner') {
    return await askOwner(entry, lane, { callerSessionId, deps });
  }

  // The one-shot allowance is keyed on the LANE's session + the exact tool + the exact input, and the
  // denial closes WITH it. The lane is told, once, exactly what to re-run.
  //
  // ORDER MATTERS: `answerDenial` drops every allowance already minted for the id (a re-answer must not
  // leave a live one behind), so the close runs FIRST and the fresh allowance is minted after it — minting
  // before the close would have the close delete the very allowance it was recording.
  if (!answerDenial({ denialId, decision: 'allow' })) {
    throw denyRefuse('denial_not_open', `Refusal ${denialId} is not open.`, { denial_id: denialId });
  }
  grantAllowance({ sessionId: entry.sessionId, toolName: entry.toolName, inputHash: entry.inputHash, denialId });
  let eventId = null;
  if (lane.ctmSessionId) {
    eventId = await enqueue(deps, { programId: lane.programId, target: lane.ctmSessionId, text: allowText(entry) });
  }
  return { ok: true, ticket_id: lane.ticketId, denial_id: denialId, state: 'allowed', event_id: eventId, tier };
}

/** Open the ONE owner question a `tier:'owner'` allow becomes, and remember the linkage. */
async function askOwner(entry, lane, { callerSessionId, deps }) {
  const questions = deps.ownerQuestions && typeof deps.ownerQuestions.open === 'function' ? deps.ownerQuestions : null;
  if (!questions) {
    throw denyRefuse('owner_question_failed', 'This CTM cannot open the owner question this refusal needs.', { denial_id: entry.denialId });
  }
  let opened = null;
  try {
    opened = await questions.open({
      askerSessionId: callerSessionId,
      programId: lane.programId,
      question: ownerQuestionText(),
      ask: ownerAskText(),
      howToAnswer: ownerHowToAnswer(),
      options: [...DECISIONS],
    });
  } catch (error) {
    throw denyRefuse('owner_question_failed', `The owner question could not be opened: ${(error && error.message) || error}`, { denial_id: entry.denialId });
  }
  if (!opened || !opened.ok) {
    throw denyRefuse('owner_question_failed', 'The owner question could not be opened.', { denial_id: entry.denialId, code: (opened && opened.code) || null });
  }
  const questionId = denyArg(opened.question && opened.question.id);
  markOwnerAsked({
    questionId,
    denialId: entry.denialId,
    sessionId: entry.sessionId,
    toolName: entry.toolName,
    inputHash: entry.inputHash,
    ticketId: lane.ticketId,
    programId: lane.programId,
    slug: lane.slug,
    at: typeof deps.now === 'function' ? Number(new Date(deps.now()).getTime()) : Date.now(),
  });
  // The allowance is NOT granted here — the owner has not answered yet. The denial stays open.
  return { ok: true, ticket_id: lane.ticketId, denial_id: entry.denialId, state: 'owner_asked', question_id: questionId, tier: 'owner' };
}

/** The ONE lane message writer, injected (lib/program/program-ops.js#enqueueLaneMessage). */
async function enqueue(deps, { programId, target, text }) {
  if (typeof deps.enqueueLaneMessage !== 'function') return null;
  return deps.enqueueLaneMessage(deps, { programId, target, text });
}

/**
 * The close-back, called by the owner-question store when a question row closes
 * (lib/program/owner-questions.js#closeRow → `deps.onClosed`). It routes a VERIFIED owner decision back to
 * the denial that asked for it:
 *
 *   close_kind 'answered' and the answer starts with "allow" → grant the one-shot allowance, close the
 *     denial, send the SAME lane message an EM allow sends;
 *   anything else (a "deny" answer, a withdrawal, a dismissal) → close the denial with no allowance.
 *
 * A question that is not a denial's (the map has no row) is a no-op, so this hook is safe to fire on every
 * close. NEVER THROWS: the close has already been written, and a fault here must never undo it.
 * @param {{questionId?:string, question_id?:string, state?:string, closeKind?:string, close_kind?:string,
 *   note?:string, answer?:string}} payload
 * @param {{db?:object, mutate?:Function, router?:object, enqueueLaneMessage?:Function}} deps
 * @returns {Promise<object|null>}
 */
async function onOwnerQuestionClosed(payload = {}, deps = {}) {
  try {
    const questionId = denyArg(payload.questionId !== undefined ? payload.questionId : payload.question_id);
    if (!questionId) return null;
    const ask = readOwnerAsk(questionId);
    if (!ask) return null;
    clearOwnerAsk(questionId);
    const kind = denyArg(payload.closeKind !== undefined ? payload.closeKind : payload.close_kind);
    const note = String(payload.note !== undefined ? payload.note : (payload.answer !== undefined ? payload.answer : ''));
    const allowed = kind === 'answered' && /^allow\b/i.test(note.trim());
    const entry = openDenialById(ask.denialId);
    if (!entry) {
      // The denial was already answered another way (or the process restarted): nothing to grant.
      return { ok: true, denial_id: ask.denialId, state: 'closed' };
    }
    if (!allowed) {
      answerDenial({ denialId: ask.denialId, decision: 'deny', note: 'the owner did not allow this call' });
      return { ok: true, denial_id: ask.denialId, state: 'denied', source: 'owner_close' };
    }
    // Same order as the EM's own allow: close the denial first, then mint the allowance (the close drops
    // any allowance already keyed to this id, so a grant before it would be swept away).
    if (!answerDenial({ denialId: ask.denialId, decision: 'allow', note: 'the owner allowed this call' })) {
      return { ok: true, denial_id: ask.denialId, state: 'closed' };
    }
    grantAllowance({ sessionId: ask.sessionId, toolName: ask.toolName, inputHash: ask.inputHash, denialId: ask.denialId });
    const db = deps.db;
    const lane = db && ask.ticketId ? getLane(db, ask.ticketId) : null;
    let eventId = null;
    if (lane && lane.ctmSessionId) {
      eventId = await enqueue(deps, { programId: lane.programId || ask.programId, target: lane.ctmSessionId, text: allowText(entry) });
    }
    return { ok: true, denial_id: ask.denialId, state: 'allowed', event_id: eventId, source: 'owner_close' };
  } catch (error) {
    // REPORT: the owner's close is already written; a fault in routing it back must not undo it.
    console.error('[lane-denial] owner close-back failed:', (error && error.message) || error);
    return null;
  }
}

module.exports = { laneDenial, onOwnerQuestionClosed, tierOfDenial, NOTE_MAX };
