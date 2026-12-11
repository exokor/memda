'use strict';

// The BOUNDED HOLD's
// owner fallback — a PUSH row to a program's EM that CTM has failed to deliver for `EM_HELD_OWNER_MS`
// (15 min) becomes ONE owner question naming the lane, the minutes held, the EM and the sentence for
// the gate that holds it.
//
// WHY THIS MODULE EXISTS, AND WHY IT IS SELF-CONTAINED. Three callers need the same three things and
// none of them can own them: `lib/program/watchdog-lane-steps.js` and `lib/program/watchdog-wiring.js`
// are at their own budgets (one line is all either may grow — the step is built by the same spread that
// builds every other step in the tick), and the TEXTS are fixed words, which a test must be able to
// assert verbatim without standing up a watchdog. So the two texts, the age bound, the held-row read,
// the durable receipt read and the step itself live here, and the tick stays one call.
//
// THE PROBLEM. A push row to a program's EM can sit `pending` for hours — retried, its
// `last_error` a hold code — and the owner is told nothing until they happen to type into the EM tab.
// Every gate that holds such a row exists for a reason (delivering over a draft the owner is typing can
// corrupt it), so this module RELAXES NO GATE: it escalates beside them. The held row is still held, the drain
// still owns its delivery, and nothing here writes a row except the one receipt.
//
// THE THREE RULES THIS MODULE OWNS
//   * Age.     A push row to the EM that is still `pending` with `attempt_count > 0`
//                  `EM_HELD_OWNER_MS` after it was written is the owner's business. `attempt_count > 0`
//                  is what makes it a HOLD rather than a row the drain has not reached yet, and the age
//                  is measured from the row's own `created_at_ms` — the one stamp a restart cannot move.
//   * Once.    ONE question per held row, across ticks AND restarts. The dedup is the durable
//                  `program.em_held_owner_asked` program-event receipt (`emHeldAskedFor`) — an
//                  in-memory Set would ask the owner again on every boot, and this process restarts
//                  often.
//   * Text.    The sentence, carrying the lane slug, the PROGRAM's name (the one-name rule),
//                  the minutes held, the EM and one sentence for the hold code, so the owner knows which
//                  of the three gates to clear (a draft, an owner hold, or a busy EM). The composed text
//                  is CLAMPED to the owner-question surface's own range (lib/program/owner-questions.js:
//                  20..1,000 chars) — and clamped so the lane and the minute count survive: the program
//                  label is what gives way, never the two facts that make the question addressable.
//
// PUSH-CLASS, BY THE REGISTRY, NEVER BY A SECOND LIST. A row is escalated only when
// lib/program/delivery-class.js#verdictFor says `push` for it — the SAME pure classifier
// lib/program/events.js#enqueue consults to decide push vs ride (events.js:823). That is what keeps a
// ride row (e.g. `program.ledger:quiet`, the RIDE carrier's own receipt kinds) from ever escalating:
// those rows are read on the target's next call, not held by a gate.
//
// NOTHING HERE READS THE RUNTIME. Every external fact (the program row, the owner-question producer,
// the optional status verdict) is injected, so this module is testable in isolation.

const { verdictFor } = require('./delivery-class');
const { OWNER_QUESTION_TEXT_MAX, HOW_TO_ANSWER_MAX, ASK_MAX } = require('./owner-questions');
// The ride hold: a receipt must never wake anyone. This asks for a RECORD, not a notice — the owner
// question itself is the delivery — so the row rides out like every ride fact and is read on a later
// program call. The same import the dialog step's receipt uses (lib/program/events.js#RIDE_HOLD_MS).
const { RIDE_HOLD_MS } = require('./events');

/**
 * How long a PUSH row to a program's EM may sit `pending` with retries before its owner is asked.
 * 15 min — the bound, and the same number the dialog fallback uses, so the two
 * "an EM had its chance" rules read as one policy.
 * @type {number}
 */
const EM_HELD_OWNER_MS = 15 * 60e3;

/** The durable receipt kind — one `program_events` row per held row the owner was asked about. */
const EM_HELD_OWNER_ASKED_KIND = 'program.em_held_owner_asked';

/**
 * The one sentence per hold code — the gate the owner has to clear, in the words of the module that
 * owns the gate (lib/program/events.js#ownerGateCode writes `owner_hold` / `user_driving`, and the
 * idle gate writes `target_busy`). `{verdict}` is filled from the wired `verdictOf` reader.
 *
 * `target_busy_person`: the hold can be an
 * EM sitting INSIDE its own terminal dialog — a wait on the person — and "does not read as idle" told
 * the owner nothing to do. When the ledger verdict is a person-wait (`needs_you` / `waiting_input`) the
 * sentence names the prompt and the action; every other verdict keeps the busy sentence.
 */
const HOLD_SENTENCE = Object.freeze({
  user_driving: "The EM tab has unsent text in its prompt — send it or clear it and the lane's message is delivered.",
  owner_hold: 'You stopped the EM — press Release or send it a prompt.',
  target_busy: 'The EM does not read as idle (status: {verdict}).',
  target_busy_person: 'The EM is waiting on its own prompt in its terminal (status: {verdict}); '
    + 'answer or dismiss it there and the held messages deliver.',
});

/** The ledger statuses that mean "the EM is waiting on the person" — the person-wait form. */
const PERSON_WAIT_STATUS = new Set(['needs_you', 'waiting_input']);

/**
 * Is this verdict a wait on the person? A record whose `status` is `needs_you` / `waiting_input`.
 * A plain string verdict (`verdictText` renders it verbatim) carries no status field, so it is not one.
 * PURE.
 * @param {{status?:string}|string|null|undefined} verdict
 * @returns {boolean}
 */
function isPersonWaitVerdict(verdict) {
  if (!verdict || typeof verdict !== 'object') return false;
  const status = verdict.status === undefined || verdict.status === null ? '' : String(verdict.status).trim();
  return PERSON_WAIT_STATUS.has(status);
}

/**
 * The fallback for any other hold code — an unrecognized code is still NAMED, never silently turned
 * into one of the three known gates (the registry's own "nothing new is silently demoted" rule).
 * PURE.
 * @param {string} code
 * @returns {string}
 */
function holdFallbackSentence(code) {
  const named = String(code === undefined || code === null ? '' : code).trim();
  return `CTM could not deliver it (${named || 'unknown'}).`;
}

/**
 * The sentence for a row's hold code, with `{verdict}` filled from the status reader. PURE.
 * `verdict` may be the `{status, reason}` object lib/program/events-wiring.js#verdictOf answers, a plain
 * string, or nothing at all — a missing verdict prints `unknown` rather than a guess, and a `target_busy`
 * row whose verdict is a person-wait gets the "waiting on its own prompt" form.
 * @param {string} code
 * @param {{status?:string, reason?:string}|string|null} [verdict]
 * @returns {string}
 */
function holdSentenceFor(code, verdict) {
  const key = String(code === undefined || code === null ? '' : code).trim();
  if (key !== 'user_driving' && key !== 'owner_hold' && key !== 'target_busy') return holdFallbackSentence(key);
  if (key !== 'target_busy') return HOLD_SENTENCE[key];
  const template = isPersonWaitVerdict(verdict) ? HOLD_SENTENCE.target_busy_person : HOLD_SENTENCE.target_busy;
  return template.replace('{verdict}', verdictText(verdict));
}

/**
 * The `{verdict}` half: `status/reason` when the reader answered a record, the string it answered
 * otherwise, and `unknown` when nothing was read. PURE.
 * @param {{status?:string, reason?:string}|string|null|undefined} verdict
 * @returns {string}
 */
function verdictText(verdict) {
  if (verdict === undefined || verdict === null) return 'unknown';
  if (typeof verdict === 'string') return verdict.trim() || 'unknown';
  const status = verdict.status === undefined || verdict.status === null ? '' : String(verdict.status).trim();
  const reason = verdict.reason === undefined || verdict.reason === null ? '' : String(verdict.reason).trim();
  const both = [status, reason].filter((part) => part !== '').join('/');
  return both || 'unknown';
}

/** One payload as an object — a missing/unparseable `payload_json` is `{}`, never a throw. PURE. */
function parsePayload(payloadJson) {
  if (payloadJson && typeof payloadJson === 'object') return payloadJson;
  try {
    const parsed = JSON.parse(String(payloadJson === undefined || payloadJson === null ? '' : payloadJson));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: a torn/absent payload names no ticket, so the row simply does not match
  }
}

/**
 * The held-row read: the OLDEST `pending` push-class row of this program, addressed to the program's
 * EM, about THIS lane, that CTM has retried and failed to deliver for `EM_HELD_OWNER_MS`.
 *
 * Every clause refuses rather than guesses:
 *   * `state = 'pending'` — a delivered row was never held, and a `target_gone` one is history;
 *   * `attempt_count > 0` — a row the drain has not reached yet is not a hold;
 *   * `created_at_ms <= nowMs - EM_HELD_OWNER_MS` — the age is the row's OWN stamp, so a restart
 *     cannot reset it;
 *   * the payload's `ticket_id` = the lane — this is the lane's message to the EM, not another lane's;
 *   * `verdictFor(kind, payload) === 'push'` — the registry's own classifier, so a ride row is never
 *     escalated and a new push producer needs no change here.
 *
 * NEVER THROWS: no handle, no `program_events` table or a payload that will not parse reads as "no row
 * this tick" — the fact is level-triggered, so the next tick re-derives it.
 * @param {object} db an open core handle
 * @param {{programId?:string, emSessionId?:string, ticketId?:string, nowMs?:number}} args
 * @returns {{id:number, kind:string, createdAtMs:number, attemptCount:number, lastError:string|null}|null}
 */
function heldEmPushFor(db, { programId, emSessionId, ticketId, nowMs } = {}) {
  if (!db || typeof db.prepare !== 'function' || !programId || !emSessionId || !ticketId) return null;
  const at = Number(nowMs);
  if (!Number.isFinite(at)) return null;
  let rows = [];
  try {
    rows = db.prepare(
      'SELECT id, kind, payload_json, attempt_count, last_error, created_at_ms FROM program_events '
      + "WHERE program_id = ? AND target_ctm_session_id = ? AND state = 'pending' AND attempt_count > 0 "
      + 'AND created_at_ms <= ? ORDER BY id ASC',
    ).all(String(programId), String(emSessionId), at - EM_HELD_OWNER_MS);
  } catch {
    return null; // expected: no program_events table (or no handle) reads as "nothing is held"
  }
  const wanted = String(ticketId);
  for (const row of rows || []) {
    const payload = parsePayload(row.payload_json);
    if (String(payload.ticket_id === undefined || payload.ticket_id === null ? '' : payload.ticket_id) !== wanted) continue;
    if (verdictFor(row.kind, payload) !== 'push') continue;
    return {
      id: Number(row.id),
      kind: String(row.kind),
      createdAtMs: Number(row.created_at_ms || 0),
      attemptCount: Number(row.attempt_count || 0),
      lastError: row.last_error === undefined || row.last_error === null ? null : String(row.last_error),
    };
  }
  return null;
}

/**
 * The dedup read: has the owner already been asked about THIS held row on this program? Counted from
 * the durable `program.em_held_owner_asked` rows, so a CTM restart, a watchdog re-creation or a second
 * process re-derives the same answer instead of asking again (the shape of
 * lib/program/lane-dialog-owner.js#dialogOwnerAskedFor, kept identical so the two "once" rules read the
 * same way).
 *
 * NEVER THROWS: no handle, no table or no JSON1 reads as "not asked yet" — the caller's next clause is
 * the 15-min age, so an unreadable store cannot become a question about everything.
 * @param {object} db an open core handle
 * @param {string} programId
 * @param {number|string} rowId the held `program_events` row's id
 * @returns {boolean}
 */
function emHeldAskedFor(db, programId, rowId) {
  const id = Number(rowId);
  if (!db || typeof db.prepare !== 'function' || !programId || !Number.isFinite(id)) return false;
  try {
    // Compared as a NUMBER: the receipt stores `row_id` as a number, and SQLite never equates an
    // INTEGER with the same digits spelled as TEXT.
    const row = db.prepare(
      'SELECT COUNT(*) AS n FROM program_events WHERE program_id = ? AND kind = ? '
      + "AND json_extract(payload_json, '$.row_id') = ?",
    ).get(String(programId), EM_HELD_OWNER_ASKED_KIND, id);
    return Boolean(row) && Number(row.n) > 0;
  } catch {
    return false; // expected: no program_events table (or no JSON1) reads as "never asked"
  }
}

/** `s` clipped to `budget` chars, ending in `…` when it had to give way. PURE. */
function clipTo(s, budget) {
  const text = String(s === undefined || s === null ? '' : s);
  if (text.length <= budget) return text;
  if (budget <= 1) return '…'.slice(0, Math.max(0, budget));
  return `${text.slice(0, budget - 1).trimEnd()}…`;
}

/**
 * The ONE line the owner answers for this producer — clear the hold that is keeping this
 * lane's message from reaching its EM. It names the lane (clipped so the whole ask stays <= ASK_MAX) and
 * the wait, and it offers exactly what emHeldOwnerText()'s how_to_answer below says: act on the hold in
 * the EM tab. PURE.
 * @param {{slug?:string, minutes?:number}} args
 * @returns {string} 12..200 chars, one line, ending in "?"
 */
function emHeldOwnerAsk({ slug = '', minutes = 0 } = {}) {
  const lane = String(slug === undefined || slug === null ? '' : slug).trim() || 'unknown';
  const mins = Number.isFinite(Number(minutes)) ? Math.max(0, Math.round(Number(minutes))) : 0;
  const tail = ` has waited ${mins} min for its EM — will you clear the hold in the EM tab?`;
  const label = clipTo(lane, ASK_MAX - 'Lane '.length - tail.length) || 'unknown';
  return `Lane ${label}${tail}`;
}

/**
 * The question text, verbatim modulo the interpolations filled in:
 *
 *   Lane <slug> (program <program>) has waited <N> min for its EM<label>, and CTM has not been able to
 *   deliver its message. <hold sentence>
 *
 * The PROGRAM LABEL yields to the 1,000-char ceiling first (it is a display name, up to a page long),
 * then the hold sentence; the lane and the minute count are never cut, because a question that lost
 * them would be unaddressable — the same ordering lib/program/lane-dialog-owner.js#laneDialogOwnerText
 * applies to its excerpt.
 *
 * PURE.
 * @param {{programLabel?:string, slug?:string, minutes?:number, emLabel?:string, code?:string,
 *   verdict?:{status?:string, reason?:string}|string|null}} args
 * @returns {{text:string, how_to_answer:string, ask:string}} inside the surface's own range (lib/program/owner-questions.js)
 */
function emHeldOwnerText({ programLabel, slug, minutes, emLabel, code, verdict } = {}) {
  const lane = String(slug === undefined || slug === null ? '' : slug).trim() || 'unknown';
  const program = String(programLabel === undefined || programLabel === null ? '' : programLabel).trim() || 'unknown';
  const em = String(emLabel === undefined || emLabel === null ? '' : emLabel).trim();
  const mins = Number.isFinite(Number(minutes)) ? Math.max(0, Math.round(Number(minutes))) : 0;
  const hold = holdSentenceFor(code, verdict);
  const head = (label) => `Lane ${lane} (program ${label}) has waited ${mins} min for its EM`
    + `${em ? ` ${em}` : ''}, and CTM has not been able to deliver its message.`;
  const howToAnswer = "Open the EM tab and act on the hold above; the lane's message is then delivered.";
  const how_to_answer = howToAnswer.slice(0, HOW_TO_ANSWER_MAX);
  const ask = emHeldOwnerAsk({ slug: lane, minutes: mins });

  // 1) The whole sentence, when it fits.
  const full = `${head(program)} ${hold}`;
  if (full.length <= OWNER_QUESTION_TEXT_MAX) return { text: full, how_to_answer, ask };
  // 2) The program label gives way — with the hold sentence still there, so the owner still learns which
  //    gate to clear.
  const labelBudget = OWNER_QUESTION_TEXT_MAX - `${head('')} ${hold}`.length;
  if (labelBudget > 1) {
    const clipped = `${head(clipTo(program, labelBudget))} ${hold}`;
    if (clipped.length <= OWNER_QUESTION_TEXT_MAX) return { text: clipped, how_to_answer, ask };
  }
  // 3) Even the hold sentence gives way (a pathological label AND EM name): the head — lane, minute
  //    count and EM — is the part that must survive, so it is what is kept.
  return { text: head(program).slice(0, OWNER_QUESTION_TEXT_MAX), how_to_answer, ask };
}

/** Call a reader, or answer null — an unreadable fact is "no evidence this tick", never a throw. */
function callSafely(fn) {
  try {
    return fn();
  } catch {
    return null; // expected: a throwing reader is treated exactly as an absent one
  }
}

/**
 * The receipt WRITE, through the same program-event op every other watchdog producer uses
 * (`store('programEventEnqueue', …)`). The target is the LANE's own session — the row is the record of
 * a question ABOUT this lane's undelivered message, exactly as the dialog fallback's receipt names the
 * lane — and it carries the held row's id, which is the whole dedup key.
 *
 * The HOLD is `RIDE_HOLD_MS`: a receipt must never wake anyone. This asks for a record, not a notice — the
 * owner question itself is the delivery — so the row rides out like every ride fact.
 *
 * NEVER THROWS: the question has already been opened by the time this runs; a failed receipt write is
 * REPORTED and the caller keeps its `asked` answer. The worst case is one repeated question after a
 * store hiccup — far cheaper than a lane whose owner is never asked at all.
 * @param {{mutate:Function, programId:string, sessionId:string, payload:object, at:number, log?:object}} args
 * @returns {Promise<boolean>} true when the receipt row was written
 */
async function appendEmHeldReceipt({ mutate, programId, sessionId, payload, at, log = console }) {
  if (typeof mutate !== 'function' || !programId || !sessionId) return false;
  try {
    await mutate('programEventEnqueue', {
      programId,
      targetCtmSessionId: String(sessionId),
      kind: EM_HELD_OWNER_ASKED_KIND,
      payloadJson: JSON.stringify(payload),
      nextRetryAtMs: at + RIDE_HOLD_MS,
      createdAtMs: at,
    });
    return true;
  } catch (error) {
    log.error(`[program-watchdog] em held owner receipt ${programId} failed:`, (error && error.message) || error);
    return false; // REPORT: the question is open; the worst case is one repeat after a store hiccup
  }
}

/**
 * The step: the whole rule, in one place, driven once per lane by the watchdog tick.
 *
 * A lane has to be LOCAL (the held EM is on this machine's viewport; a remote lane's delivery is
 * another machine's business) and not ended, and its program has to have an EM row — the row the
 * escalation is ABOUT. Every dep is optional and an ABSENT one is "no evidence this tick", never a
 * guess:
 *   · `programInfoFor(programId)` — the program label and EM session (the same reader the dialog
 *     fallback takes; see lib/program/lane-dialog-owner.js#createLaneDialogOwnerDeps);
 *   · `openOwnerQuestion(args)` — the producer `memda_owner_question_open` (`POST /api/owner-questions`)
 *     calls;
 *   · `store` — the program store's own mutation op (`programEventEnqueue`), for the receipt row (a
 *     bare op, or `{mutate}`, exactly as the dialog step reads it);
 *   · `db` — the handle the held row and the receipt are read from;
 *   · `verdictOf(sessionId)` — the EM's status-ledger verdict (`{status, reason}`), used to spell
 *     `{verdict}` and to pick the person-wait form; WIRED in production by
 *     lib/program/lane-dialog-owner.js#createLaneDialogOwnerDeps. Absent (or answering nothing) →
 *     the sentence prints `unknown`;
 *   · `emLabelFor(sessionId)` — OPTIONAL: the EM's display name; omitted → the sentence reads "its EM".
 * @param {object} deps
 * @returns {Function} `(lane, stage, reports, at) => Promise<'none'|'asked'>`
 */
function createEmHeldOwnerStep(deps = {}) {
  const programInfoFor = typeof deps.programInfoFor === 'function' ? deps.programInfoFor : null;
  const openOwnerQuestion = typeof deps.openOwnerQuestion === 'function' ? deps.openOwnerQuestion : null;
  const verdictOf = typeof deps.verdictOf === 'function' ? deps.verdictOf : null;
  const emLabelFor = typeof deps.emLabelFor === 'function' ? deps.emLabelFor : null;
  const store = typeof deps.store === 'function'
    ? deps.store
    : (deps.store && typeof deps.store.mutate === 'function' ? deps.store.mutate : null);
  const dbReader = typeof deps.db === 'function' ? deps.db : (deps.db ? () => deps.db : null);
  const log = deps.log && typeof deps.log === 'object' ? deps.log : console;

  /**
   * The whole rule: one question per held row, 15 min in, and never for a lane that is not local,
   * not open, or whose program has no EM. `'asked'` means the owner question is OPEN — not that the row
   * moved: the row is still pending, and the gate still owns its delivery.
   * @returns {Promise<'none'|'asked'>}
   */
  async function emHeldOwnerStep(lane, stage, reports, at) {
    if (!lane || lane.ended) return 'none';
    if (String(lane.machineId || '').trim()) return 'none'; // local lanes only: the EM tab is on THIS viewport
    if (!lane.programId || !lane.ticketId) return 'none';
    if (!programInfoFor) return 'none';
    const program = callSafely(() => programInfoFor(lane.programId));
    const emSessionId = program && program.emCtmSessionId ? String(program.emCtmSessionId).trim() : '';
    if (!emSessionId) return 'none'; // a program with no EM has nobody to hold the row and nobody to ask
    const db = dbReader ? callSafely(() => dbReader()) : null;
    const nowMs = Number(at);
    const row = heldEmPushFor(db, { programId: lane.programId, emSessionId, ticketId: lane.ticketId, nowMs });
    if (!row) return 'none';
    if (emHeldAskedFor(db, lane.programId, row.id)) return 'none'; // ONE per held row, across restarts
    if (!openOwnerQuestion) {
      log.error(`[program-watchdog] lane ${lane.ticketId} em held owner question not asked: no owner-question producer is wired`);
      return 'none';
    }
    const verdict = verdictOf && row.lastError === 'target_busy'
      ? callSafely(() => verdictOf(emSessionId))
      : null;
    const { text, how_to_answer, ask } = emHeldOwnerText({
      programLabel: program.label,
      slug: lane.slug,
      minutes: (nowMs - row.createdAtMs) / 60_000,
      emLabel: emLabelFor ? callSafely(() => emLabelFor(emSessionId)) : null,
      code: row.lastError,
      verdict,
    });
    let result = null;
    try {
      // The program's EM asked as far as the owner is concerned: the row is addressed to the EM and the
      // EM owns its delivery, so the question is opened in the EM's name.
      result = await openOwnerQuestion({
        askerSessionId: emSessionId, programId: lane.programId, ask, question: text, howToAnswer: how_to_answer,
      });
    } catch (error) {
      // REPORT: no row was written, so no receipt is written either, and the next tick re-derives the
      // same level-triggered fact — never a dead tick, never a silent 2-hour hold.
      log.error(`[program-watchdog] lane ${lane.ticketId} em held owner question failed:`, (error && error.message) || error);
      return 'none';
    }
    if (!result || result.ok !== true) {
      /* expected: a refused open (surface off, store unavailable) leaves no receipt, so the next tick retries */
      log.error(`[program-watchdog] lane ${lane.ticketId} em held owner question refused: ${(result && result.code) || 'unknown'}`);
      return 'none';
    }
    // ORDER MATTERS: the receipt is written AFTER the question exists, so a store that cannot write the
    // receipt cannot lose the question — the worst case is one repeated question, never silence.
    await appendEmHeldReceipt({
      mutate: store,
      programId: lane.programId,
      // The lane first (the record is about ITS undelivered message, exactly as the dialog fallback's
      // receipt names the lane), and the EM when the lane row has no session yet — the receipt is what
      // makes the "once" durable, so it must never be skipped for want of a target.
      sessionId: lane.ctmSessionId || emSessionId,
      payload: {
        kind: EM_HELD_OWNER_ASKED_KIND,
        row_id: row.id,
        ticket_id: lane.ticketId,
        program_id: lane.programId,
        em_session_id: emSessionId,
        hold_code: row.lastError,
        attempt_count: row.attemptCount,
        age_ms: nowMs - row.createdAtMs,
        reused: result.reused === true,
      },
      at: nowMs,
      log,
    });
    log.info(`[program-watchdog] lane ${lane.ticketId} em held owner asked (row ${row.id}, ${Math.round((nowMs - row.createdAtMs) / 60_000)} min held): ${row.lastError || 'unknown'}`);
    return 'asked';
  }

  return emHeldOwnerStep;
}

module.exports = {
  EM_HELD_OWNER_MS,
  EM_HELD_OWNER_ASKED_KIND,
  HOLD_SENTENCE,
  heldEmPushFor,
  emHeldAskedFor,
  emHeldOwnerText,
  emHeldOwnerAsk,
  createEmHeldOwnerStep,
};
