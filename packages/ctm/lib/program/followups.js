'use strict';

// The follow-up CORE. A follow-up is the durable "pending next" item an ended lane, an EM or a ready
// report's push files leave behind — it belongs to a PROGRAM and outlives the lane that filed it
// (the finalizer idea). This module owns the record's vocabulary and the state machine; the
// store (lib/storage/program-followup-store.js) owns every INSERT/UPDATE.
//
// THE TWO RULES THIS MODULE OWNS
//   * record.  One row per follow-up, keyed `fu_` + 16 lowercase hex, holding the source
//     (lane_end | em | lane_ready_push), the kind, the text (12..500 chars), whether the owner blocks
//     it and the clock base.
//   * states.  `open → started | done | waived | dismissed`. `started` requires a successor
//     ticket; `done`/`waived` require a 10..300 char note; `dismissed` is reachable only with
//     `by: 'owner'`.
//
// The owner-question hookup.
// A needs-owner follow-up opens ONE owner question through the injected `ownerQuestions` instance
// (`add` → `ownerQuestions.open`), stores its id back on the row, and `onOwnerQuestionClosed` moves the
// record when that question closes. Both are OPTIONAL deps: a caller that wires none keeps the core
// behaviour exactly. The `onAdded(row)` dependency remains as a generic seam — it fires after a NEW row
// is inserted (never on a reuse).
//
// WHAT THE REST OF THE SYSTEM STILL OWNS. The HTTP route, the MCP tool, the board section and the
// lane_end gate.
//
// NO CLOCK OF ITS OWN. `now` is injected (default `Date.now`) so a test drives a whole life cycle
// without a timer, and `clock_base_ms` is stamped from it.
//
// WRITES RIDE THE OWNER MUTATION (the grants/owner-questions shape). `store(op, args)` is the program
// store's single `programStoreMutate` surface (db.js), so the serving process holds no write handle.
// The production store may be async, so every write method answers a promise and a caller MUST await
// it; `store` is also accepted as `{ mutate }` so a unit test can hand in `store.mutate` directly.

const crypto = require('node:crypto');
// The ONE read of CTM_PROGRAM_FOLLOWUPS — off, the lane-end refusal is not enforced.
const { programFollowupsEnabled } = require('./followups-flag');
// The ONE note a CTM-internal "the asking lane ended" close carries — shared with
// `followup-sweep.js`, which also imports it from there (no cycle: owner-questions.js requires neither
// this module nor followup-sweep.js).
const { NO_ACTION_NOTE_LANE_ENDED } = require('./owner-questions');

// The closed kind set, and the owner-blocked subset whose `needs_owner` defaults to 1.
// The
// unlanded-work row an EM's `unlanded_ack:{followup}` files uses the EXISTING `other` kind. A new
// `unlanded_work` kind was proposed, but this closed set is asserted verbatim
// (tests/program-followups.test.js) AND enforced by `program_followups.kind`'s DDL CHECK
// (lib/migrations/v97-program-followups.js), which `CREATE TABLE IF NOT EXISTS` cannot widen on an
// existing database — growing it needs a table rebuild in that unowned migration file plus that test's
// assertion, so the row keeps its meaning on `source_kind:'lane_end'` + its `source_ref`
// (`<repo>#<branch>@<tip>`) instead. `other` is not an owner kind, so OWNER_KINDS is unchanged.
const FOLLOWUP_KINDS = Object.freeze(['implement', 'push', 'publish', 'restart', 'go', 'other']);
const OWNER_KINDS = new Set(['push', 'publish', 'restart', 'go']);
const FOLLOWUP_STATES = Object.freeze(['open', 'started', 'done', 'waived', 'dismissed']);
// The states a settle may move a row TO — 'open' is never an argument to a settle.
const SETTLE_STATES = Object.freeze(['started', 'done', 'waived', 'dismissed']);
// the ruled lengths.
const TEXT_MIN = 12;
const TEXT_MAX = 500;
const NOTE_MIN = 10;
const NOTE_MAX = 300;
// Who a settle attributes the state to. `dismissed` is owner-only; everything else is the EM's.
const SETTLE_BY = Object.freeze(['em', 'owner', 'ctm']);

function str(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** An optional id/text: absent or blank is `null` (never the string 'null'). */
function optionalText(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/** `fu_` + 16 lowercase hex (crypto.randomBytes(8)). */
function newFollowupId() {
  return `fu_${crypto.randomBytes(8).toString('hex')}`;
}

// The two strings a needs-owner follow-up's owner question carries. The ask is ONE
// line, 12..200 chars, ending in "?" — `clip(\`Go for: ${text}\`, 199) + '?'` with whitespace
// collapsed, so a long or multi-line follow-up text never produces an ask the door refuses.
const OWNER_QUESTION_HOW_TO_ANSWER = 'Say go (or what to change), or say dismiss to stop these reminders.';

/** The ask: one collapsed line, `Go for: <text>` clipped to 199 then '?' — always 12..200 and "?"-ended. */
function ownerAskFor(text) {
  const body = str(`Go for: ${text}`).replace(/\s+/g, ' ').trim();
  const clipped = body.length > 199 ? `${body.slice(0, 198)}…` : body;
  return clipped.endsWith('?') ? clipped : `${clipped}?`;
}

/** A refusal — the `{ok:false}` shape the brief fixes for this module: `code`, a human `message`, and,
 *  when one argument is at fault, the `field` the caller must fix. (owner-questions.js spells its
 *  refusal prose in `reason`/`rule` instead; the follow-up's own door is the later WP that reads this.) */
function refuse(code, message, field) {
  const out = { ok: false, code, message };
  if (field) out.field = field;
  return out;
}

/** `updated_at`/`settled_at` are ISO text: a passed epoch ms (or Date/ISO string) becomes ISO, an
 *  absent value becomes the clock's ISO. */
function isoOf(value, fallbackMs) {
  const date = value === undefined || value === null ? new Date(fallbackMs) : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date(fallbackMs).toISOString() : date.toISOString();
}

/** `rulings_listed_json` back as `string[]` — an unreadable or absent value is no rulings, never a
 *  throw (a hand-edited row must not break the sweep). */
function parseRulingList(value) {
  if (value === undefined || value === null) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
  } catch {
    /* expected: a value this column never held is no rulings, never a throw */
    return [];
  }
}

// --- the lane-end next-step gate -----------------------------------------
//
// verbatim (one line): the refusal a DESIGN lane closed `completed`/`adopted_closed` gets when it
// names neither a next step nor a reason there is none.
const NEXT_STEP_REQUIRED_MESSAGE = 'A design lane closed completed must name its next step '
  + '(next_step: {kind, text}) or say why there is none (next_step_waiver).';
// the two "closed, and a successor is owed" outcomes.
const LANE_END_NEXT_STEP_OUTCOMES = Object.freeze(['completed', 'adopted_closed']);
// the waiver bound.
const WAIVER_MIN = 10;
const WAIVER_MAX = 300;

/** A plain object (never null, never an array). */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A caller-supplied next-step waiver: a string with content after trim. */
function hasNextStepWaiver(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** One `next_step` object, field by field. `{ok:true}` or a refusal naming the field. */
function validateNextStep(nextStep) {
  if (!isPlainObject(nextStep)) {
    return refuse('invalid_request', 'next_step must be an object {kind, text, needs_owner?}.', 'next_step');
  }
  if (!FOLLOWUP_KINDS.includes(nextStep.kind)) {
    return refuse('invalid_request', `unknown follow-up kind: ${str(nextStep.kind)}`, 'next_step.kind');
  }
  const body = str(nextStep.text).trim();
  if (body.length < TEXT_MIN || body.length > TEXT_MAX) {
    return refuse('invalid_request', `next_step.text must be ${TEXT_MIN}..${TEXT_MAX} characters`, 'next_step.text');
  }
  if (nextStep.needs_owner !== undefined && nextStep.needs_owner !== null && typeof nextStep.needs_owner !== 'boolean') {
    return refuse('invalid_request', 'next_step.needs_owner must be a boolean.', 'next_step.needs_owner');
  }
  return { ok: true };
}

/**
 * The lane-end NEXT-STEP gate. A DESIGN lane closed `completed`/`adopted_closed`
 * must name exactly one of `nextStep` / `nextStepWaiver`; neither is `next_step_required` (the
 * sentence), both is `invalid_request`. Either field, on any lane class and outcome, is validated the
 * same way (a malformed value is `invalid_request`, never silently dropped). With the flag off the
 * whole rule is skipped — `{ok:true}` — so the previous door is exactly the door it was.
 * PURE: reads args, writes nothing; the caller refuses before its first write.
 * @param {{laneClass?:string}} lane
 * @param {{outcome?:string, nextStep?:object, nextStepWaiver?:string}} args
 * @returns {{ok:true}|{ok:false, code:string, message:string, field?:string}}
 */
function validateLaneEndNextStep(lane = {}, args = {}) {
  if (!programFollowupsEnabled()) return { ok: true };
  const nextSupplied = args.nextStep !== undefined && args.nextStep !== null;
  const waiverSupplied = hasNextStepWaiver(args.nextStepWaiver);
  if (nextSupplied && waiverSupplied) {
    return refuse('invalid_request', 'Pass exactly one of next_step or next_step_waiver, not both.', 'next_step');
  }
  if (nextSupplied) {
    const checked = validateNextStep(args.nextStep);
    if (!checked.ok) return checked;
  }
  if (waiverSupplied) {
    const waiver = String(args.nextStepWaiver).trim();
    if (waiver.length < WAIVER_MIN || waiver.length > WAIVER_MAX) {
      return refuse('invalid_request', `next_step_waiver must be ${WAIVER_MIN}..${WAIVER_MAX} characters`, 'next_step_waiver');
    }
  }
  const design = str(lane && lane.laneClass).trim() === 'design';
  const outcome = str(args.outcome).trim();
  if (design && LANE_END_NEXT_STEP_OUTCOMES.includes(outcome) && !nextSupplied && !waiverSupplied) {
    return { ok: false, code: 'next_step_required', message: NEXT_STEP_REQUIRED_MESSAGE };
  }
  return { ok: true };
}

/**
 * File the follow-up a lane end's `nextStep` names — `source_kind:'lane_end'`
 * `source_ticket_id` the lane — and stamp its id on the ended record the caller is about to write
 * (`ended.next_step = { followup_id }`). The nextStep was validated by `validateLaneEndNextStep`
 * already; a store refusal still travels back to the caller, which maps it to its own error.
 * @returns {Promise<{ok:boolean, id?:string, code?:string, message?:string}>}
 */
async function fileLaneEndNextStep({ followups, lane, nextStep, ended } = {}) {
  const filed = await followups.add({
    programId: lane.programId,
    sourceKind: 'lane_end',
    sourceTicketId: lane.ticketId,
    kind: nextStep.kind,
    text: nextStep.text,
    needsOwner: nextStep.needs_owner,
  });
  if (!filed || filed.ok !== true) return filed || refuse('invalid_request', 'The next-step follow-up could not be filed.');
  ended.next_step = { followup_id: filed.id };
  return filed;
}

/**
 * File the
 * ONE unlanded-work follow-up an EM's `unlanded_ack:{followup}` names — `source_kind:'lane_end'`,
 * `source_ticket_id` this lane, the EXISTING `other` kind (see `FOLLOWUP_KINDS`), and `{repo, branch,
 * tip}` carried on the row (its `source_ref`, and the text when the EM's own note is too short for the
 * store's 12-char floor). The store refusal still travels back to the caller, which maps it to its own
 * error — the same contract as `fileLaneEndNextStep`.
 * @returns {Promise<{ok:boolean, id?:string, code?:string, message?:string}>}
 */
async function fileUnlandedWorkFollowup({ followups, lane, repo, branch, tip, text } = {}) {
  const ref = `${str(repo)}#${str(branch)}@${str(tip)}`;
  const note = str(text).trim();
  const withFacts = `${str(branch)} @ ${str(tip).slice(0, 8)} on ${str(repo)}: ${note}`;
  const filed = await followups.add({
    programId: lane.programId,
    sourceKind: 'lane_end',
    sourceTicketId: lane.ticketId,
    sourceRef: ref.slice(0, TEXT_MAX),
    kind: 'other',
    text: (note.length >= TEXT_MIN ? note : withFacts).slice(0, TEXT_MAX),
    needsOwner: false,
  });
  if (!filed || filed.ok !== true) return filed || refuse('invalid_request', 'The unlanded-work follow-up could not be filed.');
  return filed;
}

/**
 * Apply the
 * `unlanded_ack` a `laneEndUnlandedCheck` ACCEPTED. A `discard` is recorded VERBATIM on the ended record
 * (`ended.unlanded_discard`); a `followup` files exactly one unlanded-work row (see
 * `fileUnlandedWorkFollowup`). A no-op (`{blocked:false}` or no ack) returns null. A store refusal — or
 * the contract's own failure — is returned for the caller to map to its error, so nothing is written
 * when filing fails.
 * @returns {Promise<object|null>} a refusal `{ok:false, code, message}` to throw, else null
 */
async function applyUnlandedAck({ followups, lane, gate, ended } = {}) {
  if (!gate || !gate.blocked || !gate.ack) return null;
  if (gate.ack.key === 'discard') {
    ended.unlanded_discard = gate.ack.text;
    return null;
  }
  const filed = await fileUnlandedWorkFollowup({
    followups, lane,
    repo: gate.unlanded && gate.unlanded.repo,
    branch: gate.unlanded && gate.unlanded.branch,
    tip: gate.unlanded && gate.unlanded.tip,
    text: gate.ack.text,
  });
  if (!filed || filed.ok !== true) return filed || refuse('invalid_request', 'The unlanded-work follow-up could not be filed.');
  return null;
}

/**
 * A lane-end write that failed AFTER its follow-up was filed settles that follow-up `waived`
 * with the note — the honest record, because there is no cross-module transaction to roll back.
 * A settle failure is REPORTED, never thrown: the caller's own write error is the one that must travel.
 */
async function settleFiledFollowupOnFailure(followups, ended, programId) {
  const id = ended && ended.next_step ? ended.next_step.followup_id : null;
  if (!id) return;
  try {
    await followups.settle({ programId, id, state: 'waived', note: 'lane_end failed after filing' });
  } catch (error) {
    console.error('[followups] could not settle the filed next-step after a failed lane end:', (error && error.message) || error);
  }
}

/**
 * The follow-up a `lane_create` `follows_up` names must exist IN THIS PROGRAM
 * and be `open`, checked BEFORE the lane row is written (a refusal creates nothing). An absent/blank id
 * is `{ok:true, row:null}` (the ordinary create links nothing). PURE read; the settle to `started`
 * happens after the row exists (the caller), so this never writes.
 * @returns {Promise<{ok:true, row:object|null}|{ok:false, code:string, message:string, field?:string}>}
 */
async function validateLaneCreateFollowsUp(followups, programId, id) {
  const key = optionalText(id);
  if (!key) return { ok: true, row: null };
  const row = await followups.get({ id: key });
  if (!row || String(row.program_id) !== String(programId)) {
    return refuse('followup_unknown', `no follow-up ${key} for this program`, 'follows_up');
  }
  if (String(row.state) !== 'open') {
    return refuse('followup_not_open', `follow-up ${key} is already ${row.state}`, 'follows_up');
  }
  return { ok: true, row };
}

/**
 * The follow-up store.
 * @param {object} deps
 * @param {Function|object} deps.store the program store's single owner mutation: store(op, args)
 * @param {Function|number} [deps.now] the clock: a function returning epoch ms, or a fixed epoch ms
 * @param {Function|null} [deps.onAdded] `(row) => void`, called after a NEW row is inserted
 */
function createFollowups(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : (deps.store && deps.store.mutate);
  if (typeof store !== 'function') throw new TypeError('program/followups: deps.store (op, args) is required');
  const nowDep = deps.now;
  const clockMs = typeof nowDep === 'function'
    ? () => Number(nowDep())
    : (typeof nowDep === 'number' && Number.isFinite(nowDep) ? () => nowDep : () => Date.now());
  const onAdded = typeof deps.onAdded === 'function' ? deps.onAdded : null;
  // The owner-question hookup. `ownerQuestions` is the lib/program/owner-questions.js
  // instance (a getter, so the two modules can be built in either order), `emSessionOf(programId)` the
  // program's EM session, `laneQuestionsFor(programId)` the program's open/escalated lane questions and
  // `laneSlugFor(ticketId)` a lane's slug. ALL optional: a caller that wires none keeps the behaviour
  // (add/settle/list only) exactly.
  const ownerQuestionsOf = typeof deps.ownerQuestions === 'function' ? deps.ownerQuestions : () => deps.ownerQuestions;
  const emSessionOf = typeof deps.emSessionOf === 'function' ? deps.emSessionOf : null;
  const laneQuestionsFor = typeof deps.laneQuestionsFor === 'function' ? deps.laneQuestionsFor : null;
  const laneSlugFor = typeof deps.laneSlugFor === 'function' ? deps.laneSlugFor : null;

  // One write through the owner mutation. The store is a plain function in a unit test and db.js's
  // `programStoreMutate` in production; both are awaited so either shape works.
  function write(op, args) {
    return store(op, args);
  }

  async function get({ id } = {}) {
    const key = optionalText(id);
    if (!key) return null;
    return write('programFollowupGet', { id: key });
  }

  async function list({ programId, states = ['open'] } = {}) {
    const pid = optionalText(programId);
    if (!pid) return [];
    const wanted = Array.isArray(states) ? states : null;
    return write('programFollowupList', { programId: pid, states: wanted });
  }

  /**
   * File one follow-up. Validates the kind and the text (12..500 chars after trim), defaults
   * `needsOwner` from the kind, mints the id and stamps the clock base. A `lane_ready_push`
   * duplicate on (sourceTicketId, sourceRef) comes back with `reused: true` and `onAdded` is NOT
   * called — the row it names already exists.
   */
  async function add({ programId, sourceKind, sourceTicketId = null, sourceRef = null, kind, text, needsOwner } = {}) {
    const pid = optionalText(programId);
    if (!pid) return refuse('invalid_request', 'programId is required', 'program_id');
    const sk = optionalText(sourceKind) || 'em';
    if (!['lane_end', 'em', 'lane_ready_push'].includes(sk)) {
      return refuse('invalid_request', `unknown sourceKind: ${sk}`, 'source_kind');
    }
    if (!FOLLOWUP_KINDS.includes(kind)) {
      return refuse('invalid_request', `unknown follow-up kind: ${str(kind)}`, 'kind');
    }
    const clean = str(text).trim();
    if (clean.length < TEXT_MIN || clean.length > TEXT_MAX) {
      return refuse('invalid_request', `text must be ${TEXT_MIN}..${TEXT_MAX} characters`, 'text');
    }
    const needs = needsOwner === undefined || needsOwner === null
      ? OWNER_KINDS.has(kind) : Boolean(needsOwner);
    const atMs = clockMs();
    const id = newFollowupId();
    const result = await write('programFollowupAdd', {
      id, programId: pid, sourceKind: sk, sourceTicketId, sourceRef, kind,
      text: clean, needsOwner: needs, clockBaseMs: atMs, createdAt: atMs,
    });
    // The store answers { reused, row } (lib/storage/program-followup-store.js). A caller wired to a
    // bare `:memory:` store sees the same shape; anything else is a store fault and travels unchanged.
    let row = result && result.row ? result.row : null;
    const reused = Boolean(result && result.reused);
    // A needs-owner follow-up opens ONE owner question, whose id is stored back on the
    // row and returned. Only a NEW row opens one — a reuse already carries its link (and "the same
    // push" must not open a second question).
    let ownerQuestionId = row && row.owner_question_id ? String(row.owner_question_id) : null;
    if (!reused && needs && row) {
      // The ask is built HERE, from the follow-up's own text ('s `clip(\`Go for: ${text}\`, 199) + '?'`).
      const opened = await openOwnerQuestion({ id, programId: pid, sourceKind: sk, sourceTicketId, text: clean, ask: ownerAskFor(clean) });
      if (opened) {
        ownerQuestionId = opened;
        const linked = await write('programFollowupUpdate', {
          id, patch: { ownerQuestionId, updatedAt: isoOf(atMs, atMs) },
        });
        if (linked) row = linked;
      }
    }
    if (!reused && row && onAdded) {
      // REPORT: the owner-question hookup is a later WP's convenience; a fault there must never fail
      // the record write the caller is waiting on.
      try {
        await onAdded(row);
      } catch (error) {
        console.error('[followups] onAdded hook failed:', (error && error.message) || error);
      }
    }
    return {
      ok: true,
      id: row ? row.id : id,
      reused,
      owner_question_id: ownerQuestionId,
      row,
    };
  }

  /**
   * Open the ONE owner question a needs-owner follow-up carries, through the injected
   * owner-questions instance. Best-effort — a missing EM session, an unwired module or a refusal is
   * logged and the follow-up stands (unlinked), never thrown into the record write the caller awaits.
   *
   * A SUPPRESSED open — the owner already dismissed
   * this question's evidence — links NOTHING. The id such an open hands back names the dismissed row, so
   * storing it would point this follow-up at a card the owner has retired; the honest result is the same
   * `null` an unwired module gives, and no add-hook fires (the caller's `reused` is its own record's).
   * @returns {Promise<string|null>} the owner-question id, or null
   */
  async function openOwnerQuestion({ id, programId, sourceKind, sourceTicketId, text, ask }) {
    const inst = ownerQuestionsOf();
    if (!inst || typeof inst.open !== 'function') return null;
    const asker = emSessionOf ? emSessionOf(programId) : null;
    if (!asker) return null; // no EM session to ask through — the record still stands
    const slug = sourceTicketId && laneSlugFor ? laneSlugFor(sourceTicketId) : null;
    const srcLine = sourceTicketId ? `(from lane ${slug || sourceTicketId})` : `(source: ${sourceKind || 'em'})`;
    try {
      const opened = await inst.open({
        askerSessionId: String(asker),
        programId,
        followupId: id,
        ask: ask === undefined || ask === null ? ownerAskFor(text) : String(ask),
        question: `${str(text).trim()}\n${srcLine}`,
        howToAnswer: OWNER_QUESTION_HOW_TO_ANSWER,
      });
      if (opened && opened.ok && opened.suppressed) {
        console.error('[followups] the owner already dismissed this evidence; the follow-up stays unlinked:', id);
        return null;
      }
      if (opened && opened.ok && opened.question && opened.question.id) return String(opened.question.id);
      console.error('[followups] the owner question was not opened for', id, opened && opened.code);
      return null;
    } catch (error) {
      console.error('[followups] owner-question open failed:', (error && error.message) || error);
      return null;
    }
  }

  /**
   * (an idle program should dismiss itself rather than ask): close the owner question a
   * follow-up opened, through the injected owner-questions instance's CTM-internal
   * `withdrawForEndedLane` (which also drops any linked follow-up's owner flag). REPORT-only — a missing
   * instance or a refusal is logged and answered `{ok:false}`, never thrown into a settle.
   * @returns {Promise<{ok:boolean, code?:string, question?:object}>}
   */
  async function closeEndedLaneQuestion(questionId, note) {
    const inst = ownerQuestionsOf();
    if (!inst || typeof inst.withdrawForEndedLane !== 'function') return { ok: false, code: 'unavailable' };
    const id = optionalText(questionId);
    if (!id) return { ok: false, code: 'invalid_request' };
    try {
      return await inst.withdrawForEndedLane({ id, note: str(note) || NO_ACTION_NOTE_LANE_ENDED });
    } catch (error) {
      console.error('[followups] ended-lane owner-question close failed:', (error && error.message) || error);
      return { ok: false, code: 'failed' };
    }
  }

  /**
   * Settle one `open` row. An unknown id (or one belonging to another program) is
   * `followup_unknown`; a row that already left `open` is `followup_not_open`. `started` needs a
   * successor ticket, `done`/`waived` need a 10..300 char note, and `dismissed` is owner-only.
   *
   * A CTM auto-settle (`by: 'ctm'` — the sweep's "the source lane ended, the push is moot") also
   * closes the owner question the row opened, so CTM dismisses itself instead of leaving the owner to be
   * reminded about work that no longer exists. Scoped to `by: 'ctm'` so an EM's own settle keeps its
   * existing meaning (the EM closes the question it retired, on its own terms).
   */
  async function settle({ programId, id, state, successorTicketId, note, by = 'em' } = {}) {
    const key = optionalText(id);
    if (!key) return refuse('invalid_request', 'id is required', 'id');
    if (!SETTLE_STATES.includes(state)) {
      return refuse('invalid_request', `state must be one of ${SETTLE_STATES.join(', ')}`, 'state');
    }
    const row = await get({ id: key });
    if (!row || (programId !== undefined && programId !== null && String(row.program_id) !== String(programId))) {
      return refuse('followup_unknown', `no follow-up ${key} for this program`, 'id');
    }
    if (String(row.state) !== 'open') {
      return refuse('followup_not_open', `follow-up ${key} is already ${row.state}`, 'state');
    }
    const successor = optionalText(successorTicketId);
    if (state === 'started' && !successor) {
      return refuse('invalid_request', "successorTicketId is required for state 'started'", 'successor_ticket_id');
    }
    const settleNote = str(note).trim();
    if ((state === 'done' || state === 'waived') && (settleNote.length < NOTE_MIN || settleNote.length > NOTE_MAX)) {
      return refuse('invalid_request', `note must be ${NOTE_MIN}..${NOTE_MAX} characters`, 'note');
    }
    if (state === 'dismissed' && String(by) !== 'owner') {
      return refuse('invalid_request', "state 'dismissed' is reachable only with by: 'owner'", 'by');
    }
    const atMs = clockMs();
    const settledBy = SETTLE_BY.includes(String(by)) ? String(by) : 'em';
    const patch = {
      state,
      successorTicketId: successor,
      settleNote: settleNote || null,
      settledBy,
      settledAt: isoOf(atMs, atMs),
      updatedAt: isoOf(atMs, atMs),
    };
    const updated = await write('programFollowupUpdate', { id: key, patch });
    // Only a CTM auto-settle closes the linked question (see the header above). The settle is already
    // durable, so this is REPORT-only and its result never changes the answer the caller gets.
    if (settledBy === 'ctm' && row.owner_question_id) {
      await closeEndedLaneQuestion(row.owner_question_id, NO_ACTION_NOTE_LANE_ENDED);
    }
    return { ok: true, row: updated };
  }

  /**
   * Drop one row's owner flag WITHOUT
   * moving its state — CTM proved a usable grant covers the push, so the owner need not be asked, while
   * the item stays open and the cadence keeps tracking it. ASYNC: an owner-mutation write.
   * @returns {Promise<object|null>} the updated row
   */
  async function clearNeedsOwner({ id, at } = {}) {
    const key = optionalText(id);
    if (!key) return null;
    const atMs = Number.isFinite(Number(at)) ? Number(at) : clockMs();
    return write('programFollowupUpdate', { id: key, patch: { needsOwner: false, updatedAt: isoOf(atMs, atMs) } });
  }

  /**
   * Withdraw the owner question a covered push opened. CTM-internal — the caller is CTM, not a
   * session, so the owner-questions core's caller check is skipped by `withdrawCovered`. REPORT-only: a
   * missing instance or a refusal is logged and answered `{ok:false}`, never thrown into the pass.
   * @returns {Promise<{ok:boolean, code?:string, question?:object}>}
   */
  async function withdrawOwnerQuestion({ questionId, note } = {}) {
    const inst = ownerQuestionsOf();
    if (!inst || typeof inst.withdrawCovered !== 'function') return { ok: false, code: 'unavailable' };
    const id = optionalText(questionId);
    if (!id) return { ok: false, code: 'invalid_request' };
    try {
      return await inst.withdrawCovered({ id, note: str(note) });
    } catch (error) {
      console.error('[followups] owner-question withdraw failed:', (error && error.message) || error);
      return { ok: false, code: 'failed' };
    }
  }

  /** Append one ruling id to a row's `rulings_listed_json` (idempotent — a second append of the
   * same id changes nothing). An unknown id is `followup_unknown`. */
  async function appendRulingListed(id, rulingId) {
    const key = optionalText(id);
    if (!key) return refuse('invalid_request', 'id is required', 'id');
    const row = await get({ id: key });
    if (!row) return refuse('followup_unknown', `no follow-up ${key}`, 'id');
    const rid = optionalText(rulingId);
    if (!rid) return refuse('invalid_request', 'rulingId is required', 'ruling_id');
    const list = parseRulingList(row.rulings_listed_json);
    if (list.includes(rid)) return { ok: true, row };
    list.push(rid);
    const atMs = clockMs();
    const updated = await write('programFollowupUpdate', {
      id: key,
      patch: { rulingsListedJson: JSON.stringify(list), updatedAt: isoOf(atMs, atMs) },
    });
    return { ok: true, row: updated };
  }

  /** Record one EM push on a row — the count is the age INDEX, so it moves by exactly one. */
  async function markPushed(id, at) {
    const key = optionalText(id);
    if (!key) return refuse('invalid_request', 'id is required', 'id');
    const row = await get({ id: key });
    if (!row) return refuse('followup_unknown', `no follow-up ${key}`, 'id');
    const atMs = at === undefined || at === null ? clockMs() : Number(at);
    const updated = await write('programFollowupUpdate', {
      id: key,
      patch: { pushCount: Number(row.push_count || 0) + 1, updatedAt: isoOf(atMs, clockMs()) },
    });
    return { ok: true, row: updated };
  }

  /** Re-base the age clock (an unblock moves it to the moment the owner answered). */
  async function resetClock(id, at) {
    const key = optionalText(id);
    if (!key) return refuse('invalid_request', 'id is required', 'id');
    const row = await get({ id: key });
    if (!row) return refuse('followup_unknown', `no follow-up ${key}`, 'id');
    const atMs = at === undefined || at === null ? clockMs() : Number(at);
    const updated = await write('programFollowupUpdate', {
      id: key,
      patch: { clockBaseMs: Number.isFinite(atMs) ? Math.trunc(atMs) : clockMs(), updatedAt: isoOf(atMs, clockMs()) },
    });
    return { ok: true, row: updated };
  }

  /**
   * Everything open in one program a new ruling may settle — its open follow-ups
   * (each annotated with its source lane's `lane_slug`), its open owner questions (via the injected
   * owner-questions instance) and its `open`/`escalated` lane questions (via `laneQuestionsFor`). Never
   * matching ruling text to items — the caller lists them all and the EM decides.
   * @returns {Promise<{followups:Array, ownerQuestions:Array, laneQuestions:Array, more:number}>}
   */
  async function openForRuling({ programId, rulingId = null, limit = 20 } = {}) {
    const pid = optionalText(programId);
    const cap = Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : 20;
    if (!pid) return { followups: [], ownerQuestions: [], laneQuestions: [], more: 0, rulingId };
    const fus = (await list({ programId: pid, states: ['open'] })).map((row) => ({
      ...row, lane_slug: row && row.source_ticket_id && laneSlugFor ? laneSlugFor(row.source_ticket_id) : null,
    }));
    let oqs = [];
    const inst = ownerQuestionsOf();
    if (inst && typeof inst.listAllOpen === 'function') {
      try {
        oqs = (inst.listAllOpen() || [])
          .filter((row) => row && String(row.program_id) === pid && String(row.state) === 'open');
      } catch (error) {
        // REPORT: an unreadable question list costs the sweep one item class, never the enqueue.
        console.error('[followups] open owner questions could not be read:', (error && error.message) || error);
        oqs = [];
      }
    }
    let lqs = [];
    if (laneQuestionsFor) {
      try {
        lqs = (await laneQuestionsFor(pid)) || [];
      } catch (error) {
        console.error('[followups] open lane questions could not be read:', (error && error.message) || error);
        lqs = [];
      }
    }
    const total = fus.length + oqs.length + lqs.length;
    return { followups: fus, ownerQuestions: oqs, laneQuestions: lqs, more: Math.max(0, total - cap), rulingId };
  }

  /**
   * The owner question linked to a follow-up just closed. `answered` unblocks the
   * follow-up — it stays `open` and its clock re-bases to the answer — while `owner_dismissed` moves
   * it to `dismissed` (settled_by 'owner'). A `withdrawn` close asks nothing of the follow-up.
   * @returns {Promise<{ok:boolean, row?:object, code?:string}>}
   */
  async function onOwnerQuestionClosed({ questionId = null, followupId = null, closeKind, at } = {}) {
    const fid = optionalText(followupId);
    if (!fid) return { ok: true, row: null, skipped: 'no_followup' };
    const kind = str(closeKind);
    if (kind === 'owner_dismissed') {
      const row = await get({ id: fid });
      if (!row) return refuse('followup_unknown', `no follow-up ${fid}`, 'id');
      if (String(row.state) !== 'open') return { ok: true, row }; // already settled — nothing to do
      return settle({ id: fid, state: 'dismissed', by: 'owner' });
    }
    if (kind === 'answered') {
      const atMs = at === undefined || at === null ? clockMs() : Number(at);
      return resetClock(fid, Number.isFinite(atMs) ? atMs : clockMs());
    }
    return { ok: true, row: null };
  }

  return Object.freeze({
    add, settle, list, get, appendRulingListed, markPushed, resetClock,
    // The ruling sweep's collector and the owner-question-close hookup.
    openForRuling, onOwnerQuestionClosed,
    // The covered-push pair — drop the owner
    // flag on a row a usable grant covers, and withdraw the question it opened (CTM-internal).
    clearNeedsOwner, withdrawOwnerQuestion,
    // Withdraw the question an ENDED lane asked (CTM-internal; also drops the
    // linked follow-up's owner flag). The sweep's ended-lane pass calls this.
    withdrawEndedLaneQuestion: ({ questionId, note } = {}) => closeEndedLaneQuestion(questionId, note),
  });
}

module.exports = {
  FOLLOWUP_KINDS, OWNER_KINDS, FOLLOWUP_STATES, SETTLE_STATES, SETTLE_BY, newFollowupId, createFollowups,
  // The lane-end next-step gate, its filer, and its failed-end settle.
  validateLaneEndNextStep, fileLaneEndNextStep, settleFiledFollowupOnFailure, NEXT_STEP_REQUIRED_MESSAGE,
  // The `unlanded_work` filer for a lane ended over
  // commits that are not on its target, and its accepted-ack applier.
  fileUnlandedWorkFollowup, applyUnlandedAck,
  // The lane_create `follows_up` existence/open check (the settle is the store's own).
  validateLaneCreateFollowsUp,
};
