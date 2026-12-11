'use strict';

// The EM must never read a bare `lane : unknown`.
//
// lib/program/escalation.js raises its two `lane.stage` rows (the `economy_escalation`, the
// `escalation_target_same_model` refusal) with a payload that names the lane, the trigger, the model
// and the evidence — but NOT a `stage`. lib/program/events-render.js#eventLineBody rendered those as
// `lane <slug>: unknown`, discarding reason/trigger/model: the ~109 empty lines a long-lived EM saw.
//
// A row that names no lane resolves through `payload.lane` too (lib/program/batch-integrate.js and
// lib/program/batch-loop.js already carry the slug under that key), so an OLD row still sitting in a
// queue names its lane. This module is PURE — the two sentences are the only thing it owns, so the
// renderer's own size budget (`lint/file-size.config.json`) is not spent on them.

// The ONE tool an EM calls to change a lane's model — the sentence's own next step (the refusal is
// an instruction, not a dead end). Kept as a constant so the renderer and its tests never disagree.
const LANE_MODEL_TOOL = 'memda_program_lane_model';

const SAME_MODEL_REFUSAL = 'escalation_target_same_model';
const ECONOMY_ESCALATION = 'economy_escalation';

/** A non-empty string, else ''. Never throws on a non-string field (a number id renders as its text). */
function textOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') return '';
  return String(value).trim();
}

/**
 * The lane identity a `lane.stage` row names, in the renderer's own order: `slug`, then `lane` (the
 * key the batch producers and every escalation row already carry), then `ticket_id`. PURE.
 * @param {object} payload
 * @returns {string} '' when the row names no lane at all
 */
function stageLaneIdentity(payload) {
  const row = payload && typeof payload === 'object' ? payload : {};
  return textOf(row.slug) || textOf(row.lane) || textOf(row.ticket_id);
}

/**
 * A SHORT evidence hint for the sentence — the `stall_count` a stall implies, the ids a review
 * streak names, else the branch a landing failure names. '' when the evidence carries none of them
 * (cheap by construction: three field reads, no formatting of arbitrary objects). PURE.
 * @param {object} evidence
 * @returns {string} '' or ' (stall_count 7)'
 */
function evidenceHint(evidence) {
  const e = evidence && typeof evidence === 'object' ? evidence : null;
  if (!e) return '';
  if (Number.isFinite(Number(e.stall_count))) return ` (stall_count ${Math.trunc(Number(e.stall_count))})`;
  const ids = Array.isArray(e.review_ids) ? e.review_ids.filter((id) => textOf(id)) : [];
  if (ids.length) return ` (review ${ids.join(', ')})`;
  const branch = textOf(e.branch);
  if (branch) return ` (branch ${branch})`;
  return '';
}

/**
 * HOW MANY TIMES the verdict says the lead stalled, from the evidence the trigger carries — the stall
 * count (T3), else the failing reports (T1), the failed landings (T2), the review streak (T4). `1` when
 * the verdict names none of them (T5/T7/T8 are one fact each), so the sentence always has a number.
 * PURE.
 * @param {object} evidence
 * @returns {number}
 */
function stallCountOf(evidence) {
  const e = evidence && typeof evidence === 'object' ? evidence : null;
  if (!e) return 1;
  if (Number.isFinite(Number(e.stall_count))) return Math.trunc(Number(e.stall_count));
  if (Array.isArray(e.states) && e.states.length) return e.states.length;
  if (Number.isFinite(Number(e.failures))) return Math.trunc(Number(e.failures));
  if (Array.isArray(e.review_ids) && e.review_ids.length) return e.review_ids.length;
  return 1;
}

/**
 * The delivery-fault half of the refusal — the EM's own messages this lead was never handed
 * (`payload.undelivered_messages`, lib/program/escalation.js#undeliveredLeadMessages). A lead that never
 * received its work has not stalled, and switching its model would fix nothing, so the sentence says that
 * instead of blaming the model. PURE.
 * @param {{count?:*, since?:*}} undelivered
 * @returns {string}
 */
function deliveryFaultSentence(undelivered) {
  const count = Math.trunc(Number(undelivered && undelivered.count)) || 0;
  const since = textOf(undelivered && undelivered.since);
  return `${count} message(s) to this lead have not been delivered${since ? ` since ${since}` : ''} `
    + '— this looks like a delivery fault, not the model';
}

/**
 * The ONE sentence an escalation `lane.stage` row renders — never `lane : unknown`. PURE.
 * @param {object} payload
 * @returns {string|null} the sentence for the two escalation reasons, else null (the caller keeps its
 *   own line, so no other `lane.stage` row changes).
 */
function escalationStageLine(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const reason = textOf(p.reason);
  if (reason !== ECONOMY_ESCALATION && reason !== SAME_MODEL_REFUSAL) return null;
  const lane = stageLaneIdentity(p);
  const trigger = textOf(p.trigger) || 'trigger';
  const hint = evidenceHint(p.evidence);
  if (reason === ECONOMY_ESCALATION) {
    return `lane ${lane}: escalated off the economy tier (${trigger}) to the TL default${hint}`;
  }
  const model = textOf(p.model) || 'tl_default';
  const head = `lane ${lane}: escalation ${trigger} not applied: already on ${model}. `;
  // A refusal where the lead never received its work is NOT a model problem: say what actually happened
  // and point at the delivery, since the one tool this line otherwise names would change nothing.
  if (p.undelivered_messages && typeof p.undelivered_messages === 'object') {
    return `${head}${deliveryFaultSentence(p.undelivered_messages)}. `
      + `Fix the delivery path (${LANE_MODEL_TOOL} will not help here)${hint}`;
  }
  const count = stallCountOf(p.evidence);
  return `${head}The lead on ${model} has stalled ${count} time${count === 1 ? '' : 's'}: `
    + `switch the lead's model with ${LANE_MODEL_TOOL}, or end the lane${hint}`;
}

module.exports = { escalationStageLine, stageLaneIdentity, evidenceHint, LANE_MODEL_TOOL };
