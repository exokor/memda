'use strict';

// The DEFINITION OF DONE at handoff — the pure half.
//
// `lane_create` takes an optional `done_criteria[]` (short, checkable lines). CTM renders the
// criteria into the lane's brief, numbered `C1..Cn`. The lane's FIRST report after creation must
// either carry `ack_criteria:true` or a counter-proposal in its summary. A report that does neither is accepted
// and the omission is recorded as `criteria_unacked:true` — it is NOT refused, because refusing would
// block the lane on EM availability. A `ready` report must map every criterion:
// `criteria:[{id:'C1', met:true|false, evidence:'…'}]`. A criterion with no row reads as `met:null`
// (unreported), which is distinct from `false`.
//
// WHY THIS MODULE EXISTS. Three surfaces must agree on the SAME handful of rules — the create door
// (lib/program/lane-create.js validates `done_criteria` and renders the brief), the report recorder
// (lib/program/report.js validates `criteria[]` and decides `criteria_unacked`) and the board
// (lib/program/board.js publishes `criteria[]` + `criteria_acked`) — and the EM's tool schema
// (packages/agent/lib/program-tools.js) states the same bounds in words. A rule spelled three times is a rule
// that can disagree with itself, so every rule lives HERE, once:
//
//   * the ids (`C1..Cn`, in the ORDER the EM wrote them — never sorted, never renumbered),
//   * the two bounds tables (create: ≤ 8 lines, each ≤ 200 chars; report: ≤ 20 rows, evidence ≤ 500),
//   * the refusal shape (`invalid_request` with `field` set to the offending field — the CTM route
//     maps that code to 400 and the EM's tool names the field back),
//   * the merge "a criterion with no row reads `met:null`".
//
// PURE AND SYNCHRONOUS: no db, no clock, no I/O. The reads/writes live in
// lib/storage/program-criteria-store.js; the flag lives in lib/program/lane-criteria-flag.js.

const { ProgramError } = require('./staffing');
// The STORED shape of the lane's criteria (`[{id, text}]` JSON text) is defined beside the columns it
// fills — lib/storage/program-criteria-store.js — and assembled here, so the write the store runs and
// the read it serves can never drift from the shape this module's rules produce.
const { serializeCriteria } = require('../storage/program-criteria-store');

/** At most this many lines at create (`done_criteria`). */
const CRITERIA_MAX = 8;
/** Each create line is at most this long (chars) — short enough to be checkable, not a paragraph. */
const CRITERION_TEXT_MAX = 200;
/** At most this many `criteria[]` rows on one report. */
const CRITERIA_ROWS_MAX = 20;
/** The per-row evidence cap. Deliberately looser than the create line, because a
 *  row names the artifact (a commit, a test file, a receipt path), never a second spec. */
const CRITERION_EVIDENCE_MAX = 500;
/** `C1`..`C99` — the ids CTM mints, and the ONLY ids a report may map. */
const CRITERION_ID_RE = /^C[0-9]{1,2}$/;
/** The `met` value: `true`, `false`, or `null` (unreported — DISTINCT from `false`). */
const CRITERION_MET_VALUES = Object.freeze([true, false, null]);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** `invalid_request` with the field named — the one refusal shape this module raises. */
function refuse(code, message, field) {
  return new ProgramError(code, message, field === undefined ? {} : { field });
}

/**
 * The id of the criterion at `index` (0-based), in the EM's own order: `C1`, `C2`, … A lane's order is
 * the order the EM wrote, so ids are stable for the life of the lane — the brief, the board and every
 * report read the same `C1`.
 * @param {number} index 0-based position
 * @returns {string}
 */
function criterionId(index) {
  return `C${Number(index) + 1}`;
}

/**
 * Validate a `done_criteria` array from `memda_program_lane_create` — ≤ 8 lines, each a
 * non-empty string ≤ 200 chars — and number it `C1..Cn` in order.
 *
 * `undefined`/`null` is "the EM named no criteria": `[]`, and a create without criteria succeeds (the
 * "CTM does not refuse a create without them in this release"). An empty array is the same thing.
 *
 * @param {unknown} raw
 * @returns {Array<{id:string, text:string}>} ids in order; [] when the EM named none
 * @throws {ProgramError} invalid_request with `field:'done_criteria'`
 */
function parseDoneCriteria(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw refuse('invalid_request', 'done_criteria must be an array of short checkable lines.', 'done_criteria');
  }
  if (raw.length > CRITERIA_MAX) {
    throw refuse('invalid_request', `done_criteria carries at most ${CRITERIA_MAX} lines.`, 'done_criteria');
  }
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i];
    if (typeof line !== 'string') {
      throw refuse('invalid_request', `done_criteria[${i}] must be a string.`, 'done_criteria');
    }
    // The line is stored VERBATIM: never trimmed into a different sentence, never re-wrapped.
    // Only the emptiness test ignores surrounding whitespace.
    if (!line.trim()) {
      throw refuse('invalid_request', `done_criteria[${i}] is empty.`, 'done_criteria');
    }
    if (line.length > CRITERION_TEXT_MAX) {
      throw refuse('invalid_request', `done_criteria[${i}] is longer than ${CRITERION_TEXT_MAX} characters.`, 'done_criteria');
    }
    out.push({ id: criterionId(i), text: line });
  }
  return out;
}

/**
 * Validate a `criteria[]` array from `memda_program_report` against the lane's OWN
 * criteria — `{id, met:boolean|null, evidence?:string}`, ≤ 20 rows, evidence ≤ 500 chars, and every
 * `id` an id this lane really has (`C1..Cn`). An unknown or malformed id is refused rather than
 * dropped: a typo must never read as "unreported".
 *
 * @param {unknown} raw the caller's `criteria`
 * @param {string[]} knownIds the lane's ids (`C1..Cn`, in order) — `[]` for a lane with no criteria
 * @returns {Array<{id:string, met:boolean|null, evidence:string|null}>} in the caller's row order
 * @throws {ProgramError} invalid_request with `field:'criteria'`
 */
function parseCriteriaRows(raw, knownIds) {
  if (raw === undefined || raw === null) return [];
  const ids = Array.isArray(knownIds) ? knownIds.map((id) => String(id)) : [];
  if (!Array.isArray(raw)) {
    throw refuse('invalid_request', 'criteria must be an array of {id, met, evidence} rows.', 'criteria');
  }
  if (raw.length > CRITERIA_ROWS_MAX) {
    throw refuse('invalid_request', `criteria carries at most ${CRITERIA_ROWS_MAX} rows.`, 'criteria');
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const row = raw[i];
    if (!isPlainObject(row)) {
      throw refuse('invalid_request', `criteria[${i}] must be an object {id, met, evidence}.`, 'criteria');
    }
    const id = text(row.id);
    if (!CRITERION_ID_RE.test(id) || !ids.includes(id)) {
      // Both halves in one refusal: a malformed id (`c1`, `C`, `C123`, `1`) and an id this lane does
      // not have are the same mistake from the TL's side — it mapped something CTM never asked for.
      throw refuse('invalid_request', `criteria[${i}].id must be one of this lane's ids: ${ids.length ? ids.join(', ') : '(this lane has no criteria)'}.`, 'criteria');
    }
    if (seen.has(id)) {
      throw refuse('invalid_request', `criteria[${i}].id repeats ${id}.`, 'criteria');
    }
    seen.add(id);
    // `met` is REQUIRED on a row and is strictly boolean or null (`null` is "unreported", which is
    // why an absent row and a `null` row agree, and neither is `false`). A string 'true' is a refusal —
    // the one thing CTM must not do is guess what a lane meant by "met".
    if (!CRITERION_MET_VALUES.includes(row.met === undefined ? undefined : row.met)) {
      throw refuse('invalid_request', `criteria[${i}].met must be true, false or null.`, 'criteria');
    }
    const evidenceRaw = row.evidence === undefined || row.evidence === null ? null : String(row.evidence);
    if (evidenceRaw !== null && evidenceRaw.length > CRITERION_EVIDENCE_MAX) {
      throw refuse('invalid_request', `criteria[${i}].evidence is longer than ${CRITERION_EVIDENCE_MAX} characters.`, 'criteria');
    }
    out.push({ id, met: row.met, evidence: evidenceRaw });
  }
  return out;
}

/**
 * The merge: the lane's criteria AS THE BOARD SHOWS THEM — the EM's text in order, each row
 * carrying what the lane last reported (`met`, `evidence`), and `met:null` for a criterion no report
 * has mapped yet. Pure: the caller hands in the stored rows.
 *
 * @param {Array<{id:string, text:string}>} criteria the lane's stored criteria ([] when it has none)
 * @param {Array<{id:string, met:boolean|null, evidence:string|null}>} reportedRows the criteria the
 *   newest report that carried any mapped ([] when none did)
 * @returns {Array<{id:string, text:string, met:boolean|null, evidence:string|null}>}
 */
function mergeCriteria(criteria, reportedRows) {
  const list = Array.isArray(criteria) ? criteria : [];
  const rows = Array.isArray(reportedRows) ? reportedRows : [];
  const byId = new Map();
  for (const row of rows) {
    if (row && typeof row.id === 'string' && !byId.has(row.id)) byId.set(row.id, row);
  }
  return list.map((criterion) => {
    const reported = byId.get(criterion.id);
    return {
      id: criterion.id,
      text: criterion.text,
      met: reported ? reported.met : null,
      evidence: reported && reported.evidence ? reported.evidence : null,
    };
  });
}

/**
 * Is this report the lane's FIRST one, on a lane that HAS criteria, and does it
 * fail to play them back? The answer is recorded (`criteria_unacked:true`) and the report is accepted —
 * never refused (a refusal here would block the lane on EM availability).
 *
 * @param {{hasCriteria:boolean, priorReports:number, ackCriteria:boolean}} input `priorReports` counts
 *   the lane's reports BEFORE this one (0 = this one is the first)
 * @returns {boolean}
 */
function isCriteriaUnacked({ hasCriteria, priorReports, ackCriteria }) {
  return hasCriteria === true && Number(priorReports) === 0 && ackCriteria !== true;
}

/**
 * The brief's "Definition of done" block — the criteria `C1..Cn`, VERBATIM and in order,
 * plus the ONE instruction line that tells the TL how they are played back. `[]` when the lane has no
 * criteria, so a brief for a lane the EM gave no criteria is byte-for-byte the earlier brief.
 *
 * @param {Array<{id:string, text:string}>} criteria
 * @returns {string[]} the lines, in brief order ('' separators included)
 */
function criteriaBriefLines(criteria) {
  const list = Array.isArray(criteria) ? criteria : [];
  if (!list.length) return [];
  return [
    '## Definition of done',
    ...list.map((criterion) => `${criterion.id}. ${criterion.text}`),
    '',
    // The instruction line is the contract in the TL's own vocabulary: the first report plays the
    // criteria back, the ready report maps each one to what it did. Both field names are the ones the
    // tool schema carries, so a TL never has to translate.
    "Your first report plays these back: pass ack_criteria:true (or a counter-proposal in summary). Your ready report maps each one: criteria:[{id:'C1', met:true|false, evidence:'…'}].",
    '',
  ];
}

/**
 * The report's own record of what it mapped, as the store column stores it (JSON text), or `null` when
 * the report carried no rows. `null` — never `'[]'` — is what a report with no mapping writes, so a
 * reader can tell "this report said nothing" from "this report said nothing was met".
 * @param {Array} rows the parsed rows
 * @returns {string|null}
 */
function criteriaJsonOf(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return list.length ? JSON.stringify(list) : null;
}

/** The report row's `criteria_ack` column value: 1 when the lane played the criteria back, else null. */
function criteriaAckColumn(ackCriteria) {
  return ackCriteria === true ? 1 : null;
}

// --- the two call sites' whole job, one call each -------------------------------------------------
//
// lib/program/lane-create.js and lib/program/report.js are the only two producers, and each has exactly
// one criteria duty. Keeping those duties HERE — beside the rules they apply — is what makes the two
// producers say one line each instead of a dozen, and makes "what does a create with criteria do?" one
// function to read rather than a diff to reconstruct.

/**
 * Item 3: the CREATE door's whole criteria job in one call — validate the EM's
 * `done_criteria` (≤ 8 lines, ≤ 200 chars each; `invalid_request` `field:'done_criteria'`, raised before
 * any write) and produce both things the create needs: the numbered `C1..Cn` for the brief and the store
 * value for `program_lanes.done_criteria_json`.
 *
 * Flag off ⇒ `{ criteria: [], doneCriteriaJson: undefined }`: nothing is read, validated, rendered or
 * stored, so the create payload keeps exactly the keys it had before this change.
 *
 * @param {{enabled:boolean, raw:unknown}} input
 * @returns {{criteria:Array<{id:string, text:string}>, doneCriteriaJson:string|null|undefined}}
 */
function doneCriteriaFor(input = {}) {
  if (input.enabled !== true) return { criteria: [], doneCriteriaJson: undefined };
  const criteria = parseDoneCriteria(input.raw);
  return { criteria, doneCriteriaJson: serializeCriteria(criteria) };
}

/**
 * The REPORT door's whole criteria job in one call —
 * validate the caller's `criteria[]` against the lane's OWN ids (refusing `invalid_request`
 * `field:'criteria'` before the append), decide `criteria_unacked` (RECORDED, never refused — refusing
 * would block the lane on EM availability), and produce the report row's two column values plus the
 * two read-back keys the report's result carries.
 *
 * The two readers are THUNKS (`priorReportCount`, `laneCriteria`) so a flag-off report touches neither
 * the reports table nor the lane row — and a flag-off result grows no key (`result: {}`), which is what
 * the byte-identity asks for.
 *
 * @param {{enabled:boolean, priorReportCount?:Function, laneCriteria?:Function, rawCriteria?:unknown,
 *   ackCriteria?:unknown}} input `priorReportCount()` counts the lane's reports BEFORE this one (0 = this
 *   is the first); `laneCriteria()` answers the lane's stored `[{id, text}]`
 * @returns {{enabled:boolean, rows:Array<{id:string, met:boolean|null, evidence:string|null}>, acked:boolean,
 *   unacked:boolean, criteriaJson:string|null|undefined, criteriaAck:number|null|undefined, result:object}}
 *   `criteriaJson`/`criteriaAck` are `undefined` (an ABSENT arg — never `null`, which the store would
 *   write) when the flag is off; `result` is `{}` then, and `{criteria_reported, criteria_unacked}` when on.
 * @throws {ProgramError} invalid_request with `field:'criteria'` — malformed/unknown/duplicate ids, a
 *   missing or non-boolean `met`, more than 20 rows, or evidence over 500 characters
 */
function criteriaReportState(input = {}) {
  if (input.enabled !== true) {
    return { enabled: false, rows: [], acked: false, unacked: false, criteriaJson: undefined, criteriaAck: undefined, result: {} };
  }
  const laneCriteria = typeof input.laneCriteria === 'function' ? input.laneCriteria() : [];
  const list = Array.isArray(laneCriteria) ? laneCriteria : [];
  const priorReportCount = typeof input.priorReportCount === 'function' ? Number(input.priorReportCount()) : 0;
  const rows = parseCriteriaRows(input.rawCriteria, list.map((row) => row.id));
  const acked = input.ackCriteria === true;
  const unacked = isCriteriaUnacked({ hasCriteria: list.length > 0, priorReports: priorReportCount, ackCriteria: acked });
  return {
    enabled: true,
    rows,
    acked,
    unacked,
    criteriaJson: criteriaJsonOf(rows),
    criteriaAck: criteriaAckColumn(acked),
    result: { criteria_reported: rows.length, criteria_unacked: unacked },
  };
}

module.exports = {
  criteriaReportState,
  doneCriteriaFor,
  parseDoneCriteria,
  parseCriteriaRows,
  mergeCriteria,
  isCriteriaUnacked,
  criteriaBriefLines,
  criteriaJsonOf,
  criteriaAckColumn,
  criterionId,
  CRITERIA_MAX,
  CRITERION_TEXT_MAX,
  CRITERIA_ROWS_MAX,
  CRITERION_EVIDENCE_MAX,
  CRITERION_ID_RE,
  CRITERION_MET_VALUES,
};
