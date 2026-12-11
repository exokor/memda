'use strict';

//
// The definition-of-done columns — the READS, and the two shapes the WRITES are stored as.
//
// WHY A LEAF. lib/storage/program-store.js is at its 1500-line cap (tools/file-size-lint.js), so the new
// columns' reads and their JSON shape live here, beside the columns they describe:
//
//   * `program_lanes.done_criteria_json`   TEXT    — `[{id:'C1', text:'…'}]`, in the EM's order
//   * `program_reports.criteria_json`      TEXT    — `[{id:'C1', met:true|false|null, evidence:'…'|null}]`
//   * `program_reports.criteria_ack`       INTEGER — 1 when the report played the criteria back
//
// All three are ENSURE-ONLY columns (lib/migrations/v64-program-store.js#ENSURE_ONLY_COLUMNS), so an
// install that already ran a program gains them on its next program write. Every read here is
// FAIL-CLOSED on a database that predates them: a missing column is "this lane has no criteria", never
// a thrown board. That is the same contract lib/program/report.js#listReadyPushTargets keeps for
// `push_json`, and it is why the board can ship before the migration has run everywhere.
//
// THE WRITES RIDE THE STORE'S OWN OPS, WITH NO NEW OP NAME. The program store's mutate vocabulary is a
// CLOSED switch (lib/storage/program-store.js#createProgramStore's OPS table), and this module owns no line
// in that table, so the two writes pass their column values through the ops that already own those rows:
//
//   * `programLaneCreate` / `programLaneUpdate` — `doneCriteriaJson` (this file's `serializeCriteria`)
//   * `programReportAppend`                     — `criteriaJson` + `criteriaAck` (`serializeReportCriteria`)
//
// The columns' names are the store's; the VALUES are this file's, so the stored shape has exactly one
// definition and the migration, the writer and the reader cannot drift apart.

/**
 * A JSON column as plain data, or `null`. Defensive: a hand-edited or half-written column is "no
 * criteria" rather than a broken board (the same disposition lib/program/lane-evidence.js takes for a
 * malformed `push_json`).
 * @param {unknown} value a JSON string (or already-parsed value)
 * @returns {unknown}
 */
function parseJsonColumn(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    /* expected: a corrupt/legacy JSON column is "nothing stored", never a throw (REPORT: value) */
    return null;
  }
}

/**
 * The lane's criteria, read off the row the caller already has (`program_lanes.done_criteria_json`) —
 * `[{id, text}]` in the EM's order, `[]` when the lane has none or the column is unreadable/missing.
 * @param {{doneCriteriaJson?:unknown}} lane the RAW row (snake_case) or its mapped `doneCriteria`
 * @returns {Array<{id:string, text:string}>}
 */
function criteriaOfLaneRow(lane) {
  const raw = lane && typeof lane === 'object'
    ? (lane.doneCriteria !== undefined ? lane.doneCriteria : parseJsonColumn(lane.done_criteria_json))
    : null;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const id = row.id === undefined || row.id === null ? '' : String(row.id);
    const text = row.text === undefined || row.text === null ? '' : String(row.text);
    if (!id) continue;
    out.push({ id, text });
  }
  return out;
}

/**
 * SELECT one lane's stored criteria. `[]` on any read failure — a database whose `program_lanes`
 * predates the column, or a ticket that is not a lane, is "no criteria" (never a throw).
 * @param {object} db an open core handle
 * @param {string} ticketId
 * @returns {Array<{id:string, text:string}>}
 */
function readLaneCriteria(db, ticketId) {
  if (!db || typeof db.prepare !== 'function' || !ticketId) return [];
  try {
    const row = db.prepare('SELECT done_criteria_json FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
    return criteriaOfLaneRow(row);
  } catch {
    /* expected: no program tables / no column yet — the lane has no criteria (REPORT: value) */
    return [];
  }
}

/**
 * The lane's LATEST report that carried a criteria mapping, newest-first scan — `{rows, ack, reportId,
 * at}`; `rows: []` when no report ever mapped anything (an unmapped criterion reads `met:null`).
 *
 * Deliberately "the newest report that CARRIED rows", not "the newest report": `criteria[]` is a
 * `ready`-report duty, and a later progress report says nothing about the criteria — reading it as "no
 * rows" would silently erase what the lane already mapped. `ack` is the same rule on
 * `criteria_ack` (the playback fact lives on the FIRST report, which is by definition not the newest).
 * @param {object} db an open core handle
 * @param {string} ticketId
 * @returns {{rows:Array<{id:string, met:boolean|null, evidence:string|null}>, ack:boolean, report_id:number|null, at:string|null}}
 */
function readLaneCriteriaReports(db, ticketId) {
  const empty = { rows: [], ack: false, report_id: null, at: null };
  if (!db || typeof db.prepare !== 'function' || !ticketId) return empty;
  let found = [];
  try {
    found = db.prepare(`SELECT id, criteria_json, criteria_ack, at FROM program_reports
        WHERE ticket_id = ? ORDER BY at DESC, id DESC`).all(String(ticketId));
  } catch {
    /* expected: no program tables / no columns yet — nothing was reported (REPORT: value) */
    return empty;
  }
  let ack = false;
  let mapped = null;
  for (const row of found || []) {
    if (!ack && Number(row.criteria_ack) === 1) ack = true;
    if (mapped) continue;
    const rows = parseJsonColumn(row.criteria_json);
    if (Array.isArray(rows) && rows.length) {
      mapped = {
        rows: rows.map((entry) => ({
          id: entry && entry.id !== undefined && entry.id !== null ? String(entry.id) : '',
          // `met` is boolean or null, and a corrupt value reads as `null` (unreported) — never as
          // `false`, which would accuse the lane of a failure it did not report.
          met: entry && entry.met === true ? true : (entry && entry.met === false ? false : null),
          evidence: entry && entry.evidence !== undefined && entry.evidence !== null ? String(entry.evidence) : null,
        })).filter((entry) => entry.id),
        report_id: row.id === undefined || row.id === null ? null : Number(row.id),
        at: row.at === undefined || row.at === null ? null : String(row.at),
      };
    }
  }
  return mapped ? { rows: mapped.rows, ack, report_id: mapped.report_id, at: mapped.at } : { ...empty, ack };
}

/** `[{id, text}]` → the JSON text `program_lanes.done_criteria_json` stores; `null` when there are none. */
function serializeCriteria(criteria) {
  const list = Array.isArray(criteria) ? criteria : [];
  return list.length ? JSON.stringify(list.map((row) => ({ id: String(row.id), text: String(row.text) }))) : null;
}

/** The report row's two column values, as one object the writer spreads into its op args. */
function serializeReportCriteria({ criteriaJson, criteriaAck }) {
  return {
    criteriaJson: criteriaJson === undefined || criteriaJson === null ? null : String(criteriaJson),
    criteriaAck: criteriaAck === 1 ? 1 : null,
  };
}

module.exports = {
  readLaneCriteria,
  readLaneCriteriaReports,
  criteriaOfLaneRow,
  serializeCriteria,
  serializeReportCriteria,
  parseJsonColumn,
};
