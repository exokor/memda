'use strict';

// `POST
// /api/programs/mine/followups` — the EM's follow-up door. It is the HTTP half of the record
// lib/program/followups.js owns and the store ops lib/storage/program-followup-store.js write: the EM
// files a "pending next" item (`action:'add'`), settles one (`action:'settle'`) or reads its open set
// (`action:'list'`).
//
// WHY A NEW MODULE. lib/api/programs/parts/02-handle-post.js is at its 1 500-line ceiling, so the
// handler lives here — a hand-added sibling module, exactly the way parts/05-em-resume.js was extracted
// — and the route row in lib/api/programs/init/01.js requires it lazily (the door's deps are read at
// call time).
//
// WHO MAY CALL IT. The program EM, resolved from the caller's own membership row — never from the body
// (the body carries no program id, exactly like lane-answer/lane-approval/lane-hub-access). `requireEm`
// lives inside lib/program/program-ops.js and is module-private, so the check is the same inline
// reproduction the hub-access door uses (getMember → role 'em'). A non-EM caller is refused `not_em`.
//
// REFUSAL SHAPE. The core module's refusals are `{ ok:false, code, message, field? }`; this door maps
// each code to a status and answers with the SAME JSON shape the neighbouring programme doors emit
// (respond + `{ok:false, code, message,...}`). A state conflict (`followup_not_open`) is a 409, a bad
// argument (`invalid_request`) is a 400, an id this program has no row for (`followup_unknown`) is a
// 404, and a non-EM caller is a 403 — matching opsRefusalStatus' own choices for the same classes.
//
// OWNS THE OWNER-DISMISS PATH. `state:'dismissed'` is reachable only through the linked owner
// question, which the follow-up flow builds. So a settle that names `owner_words` is refused
// `owner_dismiss_via_question` here rather than half-implemented; the core's own `by:'owner'` rule is
// left untouched for the caller.

const S = require('./state');
const superAgent = require('./parts/01-super-agent');
const {
  respond, readJsonOr400, requireRuntimeBearer, callerSessionIdOf, coreHandle,
} = require('./parts/02-handle-post');
const { getMember } = require('../../program/store-read');

// The door's refusal→status map. Kept here (not in opsRefusalStatus) so the frozen parts file's diff
// stays zero; the classes are fixed: a non-EM caller is a 403, a bad argument is a
// 400, an id this program has no row for is a 404 (the follow-up is not ours), and an already-settled
// row is a 409 (a conflict with the record's state, which the caller resolves by reading the board).
const FOLLOWUP_REFUSAL_STATUS = Object.freeze({
  not_em: 403,
  invalid_request: 400,
  followup_unknown: 404,
  followup_not_open: 409,
  owner_dismiss_via_question: 409,
});

/** One refusal answer in the module's own JSON shape: `{ok:false, code, message}` plus `field` when the
 *  caller must fix one argument. */
function refuse(res, status, code, message, field) {
  return respond(res, S._deps, status, { ok: false, code, message, ...(field ? { field } : {}) });
}

/** A core-module refusal (`{ok:false, code, message, field?}`) as an HTTP answer, using the door's own
 *  status map and falling back to 400 for a code this door does not know. */
function refuseFromCore(res, out) {
  const status = FOLLOWUP_REFUSAL_STATUS[out.code] || 400;
  return refuse(res, status, out.code, out.message, out.field);
}

/** The caller's program, resolved from its OWN membership row; throws nothing — returns the member row
 *  or null. The route then answers `not_em`. */
function callerEmOf(req, data) {
  const db = coreHandle(S._deps && S._deps.dbModule);
  if (!db) return null;
  const callerSessionId = callerSessionIdOf(req, data);
  const member = callerSessionId ? getMember(db, callerSessionId) : null;
  return member && member.role === 'em' ? member : null;
}

async function handlePostFollowups(req, res) {
  if (!superAgent.superAgentEnabled()) return respond(res, S._deps, 404, { ok: false, code: 'not_found' });
  if (!requireRuntimeBearer(req, res)) return undefined;
  const read = await readJsonOr400(req, res, S.MAX_RULING_BODY_BYTES);
  if (!read.ok) return undefined;
  const data = read.data && typeof read.data === 'object' ? read.data : {};

  const member = callerEmOf(req, data);
  if (!member) {
    return refuse(res, 403, 'not_em', 'Only the program EM may file, settle or list follow-ups.');
  }
  const followups = S._deps && S._deps.followups;
  if (!followups) return respond(res, S._deps, 503, { ok: false, code: 'store_unavailable' });
  const programId = String(member.programId);

  const action = String(data.action || '');
  if (action === 'add') {
    const out = await followups.add({
      programId,
      sourceKind: 'em',
      sourceTicketId: data.ticket_id || null,
      kind: data.kind,
      text: data.text,
      needsOwner: data.needs_owner,
    });
    if (!out.ok) return refuseFromCore(res, out);
    return respond(res, S._deps, 200, {
      ok: true,
      followup_id: out.id,
      reused: Boolean(out.reused),
      owner_question_id: out.owner_question_id === undefined ? null : out.owner_question_id,
    });
  }
  if (action === 'settle') {
    // Owns the owner-dismiss path: an EM dismiss goes through the linked owner
    // question, so an `owner_words` here is refused rather than half-implemented.
    if (String(data.state) === 'dismissed' && data.owner_words !== undefined && data.owner_words !== null) {
      return refuse(res, 409, 'owner_dismiss_via_question',
        'An EM dismiss goes through the linked owner question; owner_words are not accepted here.');
    }
    const out = await followups.settle({
      programId,
      id: data.followup_id,
      state: data.state,
      successorTicketId: data.successor_ticket_id,
      note: data.note,
      by: 'em',
    });
    if (!out.ok) return refuseFromCore(res, out);
    return respond(res, S._deps, 200, { ok: true, followup: out.row });
  }
  if (action === 'list') {
    const rows = await followups.list({ programId, states: ['open'] });
    return respond(res, S._deps, 200, { ok: true, followups: rows });
  }
  return refuse(res, 400, 'invalid_request', 'action must be one of add, settle, list', 'action');
}

module.exports = { handlePostFollowups, FOLLOWUP_REFUSAL_STATUS };
