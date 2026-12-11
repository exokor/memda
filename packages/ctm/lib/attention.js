'use strict';

// The attention
// primitive — the ONE record every holder uses to tell a session "your work X is held because Y;
// do Z; it continues when W".
//
// WHY THIS MODULE EXISTS. Three separate holders stopped a session's work on and told
// nobody (the landing queue requeued a conflicting job with no metric; CTM classified a killed
// background task as a human prompt and suppressed it; the ask surface refused a Codex reply with an
// opaque `not_ask_target`). Rev 2's contract is that whatever HOLDS a session's work tells that
// session what to do, through ONE path. This module is the record and its rendering: PURE — no I/O,
// no clock beyond the injected `now`, no store, no fs. Delivery lives in lib/program/events.js
// (`raiseAttention`, kind `attention`, program_id `session-notices`) and the sweeps that watch the
// holders live in lib/program/attention-sweeps.js.
//
// The id is DETERMINISTIC per (source, item, reason, cause), so re-raising the same hold is a
// no-op at the drain — a sweep that runs every 2 s cannot spam a session, and a CTM restart loses
// nothing (the holder's job file is the record).

const crypto = require('node:crypto');

// The max observed queue wait is capped at a day. A hold is never
// auto-cancelled — the owner decides — so this is the span after
// which the hold is re-delivered once and marked escalated, not a deadline that expires the work.
const ATTENTION_ACT_DEADLINE_MS = 24 * 60 * 60 * 1000;

// The holders. An unknown source is a programming error (thrown, never silently delivered).
// `unlanded` is
// the SOURCE ONE holder added — the box-wide sweep (lib/unlanded-work-sweep.js), which raises one
// notice per `{repo, branch, tip}` whose branch is ahead of its landing target with no carrying job and
// whose session has had no live lead for 30 minutes. Nothing about the three older sources moves.
const ATTENTION_SOURCES = Object.freeze(['landing', 'restore', 'ask', 'unlanded']);

// The pseudo-program every attention is delivered under. It has no `programs` row; its
// label is a FIXED one (`notice` — lib/program/store-read.js#FIXED_LABELS), so the prompt header
// reads `[program notice]` rather than an id suffix.
const ATTENTION_PROGRAM_ID = 'session-notices';

// One line, three parts — what happened, the exact next step, and when it continues. The
// trailing sentence is the same envelope rule session asks carry: a holder's notice is
// never the owner's approval.
const NOTICE_SENTENCE = 'This is a notice, not owner approval.';

// The 400-char line budget is raised for this kind only: the line has to carry the item, the
// reason, the exact command and the continues clause, and none of them may be dropped.
const ATTENTION_TEXT_MAX = 1200;

function clip(text, max) {
  const value = String(text === undefined || text === null ? '' : text);
  if (value.length <= max) return value;
  return max <= 0 ? '' : `${value.slice(0, max - 1)}…`;
}

/**
 * PURE. `'att_' + sha256(`${source}|${item}|${reason}|${cause||''}`).hex.slice(0,16)`.
 * Same holder, same item, same reason, same cause ⇒ the same id ⇒ the drain delivers it once.
 * @param {{source:string, item:string|number, reason:string, cause?:string|null}} args
 * @returns {string}
 */
function attentionId({ source, item, reason, cause } = {}) {
  const str = (value) => (value === undefined || value === null ? '' : String(value));
  const key = `${str(source)}|${str(item)}|${str(reason)}|${str(cause)}`;
  return `att_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}

/**
 * PURE. Build the record a holder raises. Every field is required except `detail`,
 * `continues_when` and `cause`; an unknown `source` or a missing required field is a programming
 * error (TypeError) rather than a notice that renders half a sentence.
 * @param {{session:string, source:string, item:string, reason:string, detail?:string,
 *   next_step:string, continues_when?:string|null, cause?:string|null, now?:number}} args
 * @returns {{id:string, session:string, source:string, item:string, reason:string, detail:string,
 *   next_step:string, continues_when:string|null, raised_at:string}}
 */
function buildAttention({ session, source, item, reason, detail, next_step, continues_when, cause, now = Date.now() } = {}) {
  const required = { session, source, item, reason, next_step };
  for (const [field, value] of Object.entries(required)) {
    if (value === undefined || value === null || String(value) === '') {
      throw new TypeError(`attention: ${field} is required`);
    }
  }
  if (!ATTENTION_SOURCES.includes(String(source))) {
    throw new TypeError(`attention: unknown source ${String(source)}`);
  }
  const at = typeof now === 'number' ? now : new Date(now).getTime();
  return {
    id: attentionId({ source, item, reason, cause }),
    session: String(session),
    source: String(source),
    item: String(item),
    reason: String(reason),
    detail: detail === undefined || detail === null ? '' : String(detail),
    next_step: String(next_step),
    continues_when: continues_when === undefined || continues_when === null ? null : String(continues_when),
    raised_at: new Date(at).toISOString(),
  };
}

/**
 * PURE. The ONE line a delivery renders for a record:
 *   `<detail> Next: <next_step>[ It continues <continues_when>.] This is a notice, not owner approval.`
 * A `released` notice (the hold cleared) is `<detail> This is a notice, not owner approval.` —
 * there is no next step to name, because the work continues by itself.
 *
 * The line is bounded at ATTENTION_TEXT_MAX; `detail` is what shortens first, so the Next clause and
 * the continues clause always survive whole.
 * @param {object} attention a buildAttention record
 * @returns {string}
 */
function attentionText(attention) {
  const a = attention && typeof attention === 'object' ? attention : {};
  const detail = a.detail === undefined || a.detail === null ? '' : String(a.detail);
  if (String(a.reason || '') === 'released') {
    const tail = ` ${NOTICE_SENTENCE}`;
    return bound(`${clip(detail, ATTENTION_TEXT_MAX - tail.length)}${tail}`);
  }
  const next = a.next_step === undefined || a.next_step === null ? '' : String(a.next_step);
  const continues = a.continues_when ? ` It continues ${a.continues_when}.` : '';
  const tail = ` Next: ${next}${continues} ${NOTICE_SENTENCE}`;
  const room = ATTENTION_TEXT_MAX - tail.length;
  return bound(`${clip(detail, room)}${tail}`);
}

/** The hard bound: the clause preference above is for realistic text; the contract is still ≤ max. */
function bound(text) {
  return text.length <= ATTENTION_TEXT_MAX ? text : clip(text, ATTENTION_TEXT_MAX);
}

module.exports = {
  ATTENTION_ACT_DEADLINE_MS,
  ATTENTION_SOURCES,
  ATTENTION_PROGRAM_ID,
  ATTENTION_TEXT_MAX,
  NOTICE_SENTENCE,
  attentionId,
  buildAttention,
  attentionText,
};
