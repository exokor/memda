'use strict';

// The writes the EM's open
// question needs (`ownerQuestionRecordAnswer` was added later), lifted out of
// lib/storage/program-store.js's `createProgramStore` so that factory
// stays inside its own-line budget (tools/file-size-lint.js, function-size export view) — the same move
// program-peer-store.js already made for the six membership ops. Behaviour is byte-identical:
// `createOwnerQuestionOps` receives the very closure helpers the ops used to capture — the store's
// ensured db getter (`handle`), the id mint (`newId`), the error/argument/coercion helpers and the
// close-state CHECK list — and returns the same functions the store's OPS table composes (via
// `siblingOps` in program-store.js).
//
// Each is one op per statement group, so the serving process (lib/api/programs.js) never holds a
// write handle. The dedupe runs INSIDE `ownerQuestionOpen`, in the same transaction as the insert,
// so two racing opens of the same normalized text cannot both insert. Every read the module needs
// (listOpen, listAllOpen, the openCount rebuild, dueReminders, the row read before a close) is a plain
// SELECT on the same handle, which is why no read op lives here.

/**
 * Build the owner-question ops over the program store's closure helpers.
 * @param {object} ctx
 * @param {function} ctx.handle the store's db getter (throws `no_core_handle`, ensures the schema)
 * @param {function} ctx.newId `${prefix}_${16 hex}` id mint
 * @param {function} ctx.storeError the `ProgramStoreError` factory
 * @param {function} ctx.requireString the required-argument helper
 * @param {function} ctx.toInt integer coercion
 * @param {function} ctx.optionalText text coercion that keeps an absent value NULL
 * @param {ReadonlyArray<string>} ctx.OWNER_QUESTION_CLOSE_STATES the two states a close may move TO
 *   ('open' is never an argument to a close)
 */
function createOwnerQuestionOps(ctx) {
  const {
    handle, newId, storeError, requireString, toInt, optionalText, OWNER_QUESTION_CLOSE_STATES,
  } = ctx;
  const { questionEvidenceKey } = require('../program/owner-question-evidence');

  /** The stored key of a row, computed when a legacy row carries ''. */
  function evidenceKeyOf(row) {
    const stored = row && row.evidence_key ? String(row.evidence_key) : '';
    if (stored) return stored;
    let options = [];
    try {
      const parsed = row && row.options_json ? JSON.parse(row.options_json) : [];
      if (Array.isArray(parsed)) options = parsed.map((o) => String(o));
    } catch {
      /* expected: an unreadable options blob is treated as no options — the same rule the read side applies */
      options = [];
    }
    return questionEvidenceKey({
      question: row && row.question_text, ask: row && row.ask_text, options, facts: row && row.facts_text,
    });
  }

  function ownerQuestionOpen(args = {}) {
    const db = handle();
    const factsText = String(args.factsText === undefined || args.factsText === null ? '' : args.factsText);
    let optionLabels = [];
    try {
      const parsed = args.optionsJson ? JSON.parse(args.optionsJson) : [];
      if (Array.isArray(parsed)) optionLabels = parsed.map((o) => String(o));
    } catch {
      /* expected: a caller that hands an unreadable options blob stores it verbatim; the key just sees no options */
      optionLabels = [];
    }
    const row = {
      id: args.id ? String(args.id) : newId('oq'),
      asker_session_id: requireString(args.askerSessionId, 'askerSessionId'),
      program_id: optionalText(args.programId),
      question_text: requireString(args.questionText, 'questionText'),
      question_norm: requireString(args.questionNorm, 'questionNorm'),
      // The one-line ask. A caller that predates the column
      // writes '' (the column's own default), never a throw.
      ask_text: String(args.askText === undefined || args.askText === null ? '' : args.askText),
      how_to_answer: String(args.howToAnswer === undefined || args.howToAnswer === null ? '' : args.howToAnswer),
      // The dialog's own option
      // labels, already normalized and JSON-encoded by lib/program/owner-questions.js#open, or NULL for
      // a free-text question. A row this column never had reads as no options, never as a throw.
      options_json: optionalText(args.optionsJson),
      // The follow-up this question is the owner reminder for (ensure-only column
      // v97 adds). Absent stays NULL — a plain question is unchanged.
      followup_id: optionalText(args.followupId),
      // The evidence key this row is dismissed by (computed from the
      // covered fields; `salt` is ''. A deadline re-raise successor passes its own salted key), the facts
      // string and the deadline a producer may now pass, plus the dismissed row a successor
      // re-raised from.
      evidence_key: args.evidenceKey ? String(args.evidenceKey)
        : questionEvidenceKey({ question: args.questionText, ask: args.askText, options: optionLabels, facts: factsText }),
      facts_text: factsText,
      deadline_ms: toInt(args.deadlineMs, null),
      reraised_from: optionalText(args.reraisedFrom),
      state: 'open',
      asked_at_ms: toInt(args.askedAtMs, null),
      closed_at_ms: null,
      close_note: null,
      remind_count: 0,
      last_reminded_at_ms: null,
      schedule_base_ms: toInt(
        args.scheduleBaseMs === undefined || args.scheduleBaseMs === null ? args.askedAtMs : args.scheduleBaseMs,
        null,
      ),
    };
    // The same normalized text on an OPEN row of the same asker IS that question — the row is
    // returned with `reused: true` and nothing is inserted. Read and insert share one transaction, so
    // the dedupe cannot race the insert.
    return db.transaction(() => {
      const existing = db.prepare(`SELECT * FROM owner_questions
          WHERE asker_session_id = ? AND question_norm = ? AND state = 'open'
          ORDER BY asked_at_ms ASC, rowid ASC LIMIT 1`).get(row.asker_session_id, row.question_norm);
      if (existing) return { reused: true, question: existing };
      // An OWNER-DISMISSED row of the same (asker, normalized text) whose
      // evidence key is unchanged IS the card the owner already dismissed — even when a later dismissal
      // exists for different evidence (an asker toggling back to evidence the owner already refused must
      // not resurrect it). Return the match with `suppressed:'owner_dismissed'` and insert nothing. A key
      // no dismissed row carries (changed text/ask/options/facts, or a salted deadline successor) falls
      // through and inserts.
      const dismissedRows = db.prepare(`SELECT * FROM owner_questions
          WHERE asker_session_id = ? AND question_norm = ? AND close_kind = 'owner_dismissed'
          ORDER BY closed_at_ms DESC, rowid DESC`).all(row.asker_session_id, row.question_norm);
      const dismissed = dismissedRows.find((candidate) => evidenceKeyOf(candidate) === row.evidence_key);
      if (dismissed) {
        return { reused: true, suppressed: 'owner_dismissed', question: dismissed };
      }
      db.prepare(`INSERT INTO owner_questions
          (id, asker_session_id, program_id, question_text, question_norm, ask_text, how_to_answer, options_json,
           followup_id, evidence_key, facts_text, deadline_ms, reraised_from,
           state, asked_at_ms, closed_at_ms, close_note, remind_count, last_reminded_at_ms, schedule_base_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, NULL, 0, NULL, ?)`).run(
        row.id, row.asker_session_id, row.program_id, row.question_text, row.question_norm,
        row.ask_text, row.how_to_answer, row.options_json, row.followup_id,
        row.evidence_key, row.facts_text, row.deadline_ms, row.reraised_from,
        row.asked_at_ms, row.schedule_base_ms,
      );
      return { reused: false, question: row };
    })();
  }

  // One guarded UPDATE. The `state = 'open'` guard turns a second close of the same row into
  // `changed: false` (the caller answers not_open) instead of overwriting the first decision.
  function ownerQuestionClose(args = {}) {
    const db = handle();
    const id = requireString(args.id, 'id');
    const state = requireString(args.state, 'state');
    if (!OWNER_QUESTION_CLOSE_STATES.includes(state)) {
      throw storeError('invalid_args', `unknown owner-question close state: ${state}`, { field: 'state' });
    }
    // `close_kind` records WHY the row closed ('answered' | 'withdrawn' |
    // 'owner_dismissed'), so a dismissed-vs-withdrawn reader needs no new state in the v70 CHECK. It
    // defaults to the stored state, so a caller that names none writes today's row exactly.
    const result = db.prepare(`UPDATE owner_questions SET state = ?, closed_at_ms = ?, close_note = ?, close_kind = ?
        WHERE id = ? AND state = 'open'`).run(
      state,
      toInt(args.closedAtMs, null),
      args.closeNote === undefined || args.closeNote === null ? null : String(args.closeNote),
      args.closeKind === undefined || args.closeKind === null ? state : String(args.closeKind),
      id,
    );
    if (!(result.changes > 0)) return { changed: false, question: null };
    return { changed: true, question: db.prepare('SELECT * FROM owner_questions WHERE id = ?').get(id) };
  }

  // The answer the owner
  // DELIVERED into the asker session, recorded while the row stays `open` — this is not a close, the
  // asker closes it. One guarded UPDATE, so a second send REPLACES the stored answer (the newest text
  // wins) and a row the asker already closed keeps its first record (`changed: false`). The
  // `answer_text = ''` no-op guard is deliberately absent: an empty answer is a legal delivery.
  //
  // Correction: `askerSessionId` is the session the text was actually delivered to, and the
  // UPDATE carries it as a second guard — an ask id from another session (stale, copied, or forged in
  // the body) must never write "Sent to …" onto a card whose asker never received the answer. A
  // mismatch reports `wrong_session`; an absent value keeps the pre-correction behaviour.
  // The still-unclosed row is expressed as "state is none of the close states" from the same ctx list
  // the close op validates against, so no raw state name is spelled here and a new close state cannot
  // slip past the guard. The column's CHECK allows only `open` or a close state, so the two are equal.
  const closePlaceholders = OWNER_QUESTION_CLOSE_STATES.map(() => '?').join(', ');
  const isStillOpen = (state) => !OWNER_QUESTION_CLOSE_STATES.includes(String(state));
  function ownerQuestionRecordAnswer(args = {}) {
    const db = handle();
    const id = requireString(args.id, 'id');
    const asker = args.askerSessionId === undefined || args.askerSessionId === null ? '' : String(args.askerSessionId);
    const result = db.prepare(`UPDATE owner_questions
        SET answer_text = ?, answered_at_ms = ?, answered_via = ?
        WHERE id = ? AND state NOT IN (${closePlaceholders}) AND (asker_session_id = ? OR ? = '')`).run(
      String(args.answerText === undefined || args.answerText === null ? '' : args.answerText),
      toInt(args.answeredAtMs, null),
      String(args.answeredVia === undefined || args.answeredVia === null ? '' : args.answeredVia),
      id,
      ...OWNER_QUESTION_CLOSE_STATES,
      asker,
      asker,
    );
    if (!(result.changes > 0)) {
      const row = db.prepare('SELECT state, asker_session_id FROM owner_questions WHERE id = ?').get(id);
      if (row && isStillOpen(row.state) && asker && String(row.asker_session_id) !== asker) {
        return { changed: false, code: 'wrong_session', question: null };
      }
      return { changed: false, code: 'not_open', question: null };
    }
    return { changed: true, question: db.prepare('SELECT * FROM owner_questions WHERE id = ?').get(id) };
  }

  // An owner-typed prompt re-keys EVERY open row of that asker from the prompt's own time.
  function ownerQuestionNotePrompt(args = {}) {
    const db = handle();
    const result = db.prepare(`UPDATE owner_questions SET schedule_base_ms = ?
        WHERE asker_session_id = ? AND state = 'open'`).run(
      toInt(args.scheduleBaseMs, null), requireString(args.askerSessionId, 'askerSessionId'),
    );
    return { changes: result.changes || 0 };
  }

  // One reminder booked on one row. The count is the age INDEX, so it only ever moves by one and
  // `last_reminded_at_ms` records when — a row that is gone changes nothing.
  function ownerQuestionMarkReminded(args = {}) {
    const db = handle();
    const result = db.prepare(`UPDATE owner_questions
        SET remind_count = remind_count + 1, last_reminded_at_ms = ? WHERE id = ?`).run(
      toInt(args.remindedAtMs, null), requireString(args.id, 'id'),
    );
    return { changes: result.changes || 0 };
  }

  return Object.freeze({
    ownerQuestionOpen,
    ownerQuestionClose,
    ownerQuestionRecordAnswer,
    ownerQuestionNotePrompt,
    ownerQuestionMarkReminded,
  });
}

module.exports = { createOwnerQuestionOps };
