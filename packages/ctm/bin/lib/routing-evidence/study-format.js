'use strict';

// The GENERIC study format `routing-study/1` — one directory holding `study.json`, `rows.jsonl` and an
// optional `labels.jsonl`. This module PARSES and VALIDATES it; it writes nothing and touches no
// database (the importer, lib/routing-evidence/store.js, does the writes).
//
// PURE apart from reading the study directory's own files. It names no model, route or provider:
// every model id in a study is DATA that flows through as an opaque string.
//
// The job axis is the EXISTING cell vocabulary: a lead/reviewer row's `job` is validated by
// CALLING `cellOf` from lib/lane-policy/lead-policy.js, so this module never keeps a second copy of the
// work_type/nature/risk enums. A worker row's job is `class=<task_class>[+risk=<risk>]`, whose class
// vocabulary is the closed list copied verbatim from packages/agent/llm/task-card.js (CTM must not require
// Memda code).
//
// Privacy: any string value anywhere in the study files matching a uuid shape is REFUSED — a
// session id never reaches the store.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { cellOf } = require('../../../lib/lane-policy/lead-policy');

/** The roles a study may declare (the DDL's own CHECK set). */
const ROLES = Object.freeze(['lead', 'worker', 'reviewer']);
/** The item's truth kind (the DDL's own CHECK set). */
const TRUTHS = Object.freeze(['defect', 'control', 'task']);
/** The item's label quality (the DDL's own CHECK set). */
const LABEL_QUALITIES = Object.freeze(['ok', 'suspect', 'gap']);
/** How far a study has run (the DDL's own CHECK set). */
const STAGES = Object.freeze(['stage1', 'stage2', 'full', 'imported']);
/** A reviewer row's verdict. */
const VERDICTS = Object.freeze(['approve', 'request_changes']);
/** A finding's grade; null means "not graded". */
const GRADES = Object.freeze(['right', 'partly', 'wrong', 'harmful']);
/** Where a row's cost came from (the DDL's own CHECK set). */
const COST_SOURCES = Object.freeze(['usage_ledger', 'budget_ledger', 'study_file']);
/**
 * The worker `job` class vocabulary — COPIED verbatim from packages/agent/llm/task-card.js:13
 * (`TASK_CLASSES`). CTM must not require Memda code, so the closed list is restated here once,
 * frozen, with its source named.
 */
const TASK_CLASSES = Object.freeze(['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure']);

/** The only format string this importer accepts. */
const FORMAT = 'routing-study/1';

/** Privacy: a uuid-shaped string (`8-4-4` hex groups) never reaches the store. */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i;

/** The importer stops collecting refusals here; the CLI prints at most this many. */
const MAX_REFUSALS = 20;

/** The worker job shape: `class=<task_class>` with an optional `+risk=<risk>`. */
const WORKER_JOB_RE = /^class=([a-z-]+)(?:\+risk=([a-z_]+))?$/;

/** sha256 hex of a buffer or string. */
function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * The canonical condition key — keys sorted, `k=v` joined by `;`. A non-object or empty map
 * canonicalises to the empty string (the DDL allows any flat string map, including none).
 * @param {Record<string, unknown>} [condition]
 * @returns {string}
 */
function canonicalConditionKey(condition) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return '';
  return Object.keys(condition)
    .sort()
    .map((key) => `${key}=${condition[key] === null || condition[key] === undefined ? '' : String(condition[key])}`)
    .join(';');
}

/**
 * A lead/reviewer `job` is a valid cell — `cellOf`'s own enums, never a copy. `cellOf` throws a
 * TypeError on any unknown component, so the try/catch IS the validation.
 * @param {unknown} job
 * @returns {boolean}
 */
function isValidCell(job) {
  if (typeof job !== 'string') return false;
  const parts = job.split('/');
  if (parts.length !== 3) return false;
  try {
    return cellOf({ workType: parts[0], nature: parts[1], risk: parts[2] }) === job;
  } catch {
    /* expected: cellOf refuses an unknown work_type/nature/risk — that refusal is this predicate's answer */
    return false;
  }
}

/**
 * A worker `job` is `class=<task_class>[+risk=<risk>]`, the class drawn from the closed
 * TASK_CLASSES list (packages/agent/llm/task-card.js:13).
 * @param {unknown} job
 * @returns {boolean}
 */
function isValidWorkerJob(job) {
  if (typeof job !== 'string') return false;
  const m = WORKER_JOB_RE.exec(job);
  return !!m && TASK_CLASSES.includes(m[1]);
}

/**
 * Is `job` a valid job for `role` — a cell for lead/reviewer, a `class=…` key for worker?
 * @param {string} role
 * @param {unknown} job
 * @returns {boolean}
 */
function isValidJob(role, job) {
  if (role === 'worker') return isValidWorkerJob(job);
  return isValidCell(job);
}

/** Every string value in `value`, depth-first (arrays and objects), for the uuid scan. */
function collectStrings(value, out = []) {
  if (typeof value === 'string') { out.push(value); return out; }
  if (Array.isArray(value)) { for (const item of value) collectStrings(item, out); return out; }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectStrings(value[key], out);
  }
  return out;
}

/** The first uuid-shaped string in `value`, or null. */
function firstUuidShaped(value) {
  for (const text of collectStrings(value)) {
    const m = UUID_RE.exec(text);
    if (m) return m[0];
  }
  return null;
}

function readJsonl(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  // A trailing newline yields a final empty element; drop only that.
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Parse and validate one `routing-study/1` directory.
 *
 * @param {string} dir the study directory
 * @returns {{study:object|null, rows:Array<object>, labels:Array<object>,
 *   refusals:Array<{line:number, file:string, reason:string}>}}
 */
function parseStudyDir(dir) {
  const refusals = [];
  const rows = [];
  const labels = [];
  const refuse = (file, line, reason) => {
    if (refusals.length >= MAX_REFUSALS) return;
    refusals.push({ line, file, reason });
  };

  if (!dir || typeof dir !== 'string') {
    refuse('study.json', 0, 'study_root_missing');
    return { study: null, rows, labels, refusals };
  }

  const studyPath = path.join(dir, 'study.json');
  let rawStudy;
  try {
    rawStudy = readJsonFile(studyPath);
  } catch (error) {
    refuse('study.json', 1, `study_json_unreadable:${error && error.code ? error.code : 'parse_error'}`);
    return { study: null, rows, labels, refusals };
  }

  // study.json — the header, validated against the header contract. Header problems report line 1.
  if (rawStudy.format !== FORMAT) {
    refuse('study.json', 1, `unknown_format:${JSON.stringify(rawStudy.format)}`);
  }
  const name = rawStudy.name;
  if (typeof name !== 'string' || name.trim() === '') refuse('study.json', 1, 'name_missing');
  const revision = rawStudy.revision;
  if (!Number.isInteger(revision) || revision < 1) refuse('study.json', 1, 'revision_invalid');
  const role = rawStudy.role;
  if (!ROLES.includes(role)) refuse('study.json', 1, `role_invalid:${JSON.stringify(role)}`);
  const stage = rawStudy.stage;
  if (!STAGES.includes(stage)) refuse('study.json', 1, `stage_invalid:${JSON.stringify(stage)}`);
  const incumbent = rawStudy.incumbent;
  if (!incumbent || typeof incumbent !== 'object' || typeof incumbent.model !== 'string' || incumbent.model === '') {
    refuse('study.json', 1, 'incumbent_model_missing');
  }
  if (rawStudy.condition !== undefined && (rawStudy.condition === null || typeof rawStudy.condition !== 'object' || Array.isArray(rawStudy.condition))) {
    refuse('study.json', 1, 'condition_invalid');
  }
  if (rawStudy.graders !== undefined && !Array.isArray(rawStudy.graders)) {
    refuse('study.json', 1, 'graders_invalid');
  }
  const studyUuid = firstUuidShaped(rawStudy);
  if (studyUuid) refuse('study.json', 1, `uuid_shaped_value:${studyUuid}`);

  // rows.jsonl — required.
  const rowsPath = path.join(dir, 'rows.jsonl');
  let rowLines = null;
  let rowsSha = '';
  try {
    rowsSha = sha256Hex(fs.readFileSync(rowsPath));
    rowLines = readJsonl(rowsPath);
  } catch (error) {
    refuse('rows.jsonl', 1, `rows_unreadable:${error && error.code ? error.code : 'read_error'}`);
  }

  const seenKeys = new Set();
  if (rowLines) {
    for (let i = 0; i < rowLines.length; i += 1) {
      const line = i + 1;
      const text = rowLines[i];
      if (text.trim() === '') { refuse('rows.jsonl', line, 'blank_line'); continue; }
      let row;
      try {
        row = JSON.parse(text);
      } catch {
        /* expected: a malformed JSONL line is a refusal, never a crash */
        refuse('rows.jsonl', line, 'row_not_json');
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) { refuse('rows.jsonl', line, 'row_not_object'); continue; }

      const uuid = firstUuidShaped(row);
      if (uuid) { refuse('rows.jsonl', line, `uuid_shaped_value:${uuid}`); continue; }

      if (typeof row.item !== 'string' || row.item === '') { refuse('rows.jsonl', line, 'item_missing'); continue; }
      if (!TRUTHS.includes(row.truth)) { refuse('rows.jsonl', line, `truth_invalid:${JSON.stringify(row.truth)}`); continue; }
      if (typeof row.model !== 'string' || row.model === '') { refuse('rows.jsonl', line, 'model_missing'); continue; }
      if (row.route !== undefined && typeof row.route !== 'string') { refuse('rows.jsonl', line, 'route_not_string'); continue; }
      if (row.harness !== undefined && typeof row.harness !== 'string') { refuse('rows.jsonl', line, 'harness_not_string'); continue; }
      if (row.effort !== undefined && typeof row.effort !== 'string') { refuse('rows.jsonl', line, 'effort_not_string'); continue; }

      if (!isValidJob(role, row.job)) { refuse('rows.jsonl', line, `job_invalid:${JSON.stringify(row.job)}`); continue; }

      if (role === 'reviewer' && !VERDICTS.includes(row.verdict)) {
        refuse('rows.jsonl', line, row.verdict === undefined ? 'reviewer_verdict_missing' : `verdict_invalid:${JSON.stringify(row.verdict)}`);
        continue;
      }
      if ((role === 'lead' || role === 'worker') && typeof row.resolved !== 'boolean') {
        refuse('rows.jsonl', line, row.resolved === undefined ? 'resolved_missing' : 'resolved_not_boolean');
        continue;
      }

      const findings = row.findings === undefined ? [] : row.findings;
      if (!Array.isArray(findings)) { refuse('rows.jsonl', line, 'findings_not_array'); continue; }
      let findingsOk = true;
      const normalisedFindings = [];
      for (const finding of findings) {
        if (!finding || typeof finding !== 'object' || Array.isArray(finding)) { findingsOk = false; break; }
        const grade = finding.grade === undefined ? null : finding.grade;
        if (grade !== null && !GRADES.includes(grade)) { refuse('rows.jsonl', line, `finding_grade_invalid:${JSON.stringify(grade)}`); findingsOk = false; break; }
        if (finding.evidence_kind !== undefined && finding.evidence_kind !== null && typeof finding.evidence_kind !== 'string') {
          refuse('rows.jsonl', line, 'finding_evidence_kind_invalid'); findingsOk = false; break;
        }
        normalisedFindings.push({ grade, evidence_kind: finding.evidence_kind === undefined ? null : finding.evidence_kind });
      }
      if (!findingsOk) continue;

      const costSource = row.cost_source;
      if (!COST_SOURCES.includes(costSource)) { refuse('rows.jsonl', line, `cost_source_invalid:${JSON.stringify(costSource)}`); continue; }
      const costUsd = row.cost_usd === undefined ? null : row.cost_usd;
      if (costUsd !== null && (typeof costUsd !== 'number' || !Number.isFinite(costUsd))) { refuse('rows.jsonl', line, 'cost_usd_invalid'); continue; }

      const route = row.route === undefined ? '' : row.route;
      const harness = row.harness === undefined ? '' : row.harness;
      const dupeKey = `${row.item}\u0000${row.model}\u0000${route}\u0000${harness}`;
      if (seenKeys.has(dupeKey)) { refuse('rows.jsonl', line, 'duplicate_row'); continue; }
      seenKeys.add(dupeKey);

      rows.push({
        item: row.item,
        truth: row.truth,
        job: row.job,
        model: row.model,
        route,
        harness,
        effort: row.effort === undefined ? '' : row.effort,
        verdict: VERDICTS.includes(row.verdict) ? row.verdict : null,
        resolved: typeof row.resolved === 'boolean' ? (row.resolved ? 1 : 0) : null,
        findings: normalisedFindings,
        costUsd,
        costSource,
        provenance: { file: 'rows.jsonl', sha256: rowsSha, locator: `line ${line}` },
      });
    }
  }

  // labels.jsonl — optional.
  const labelsPath = path.join(dir, 'labels.jsonl');
  if (fs.existsSync(labelsPath)) {
    let labelLines = null;
    try {
      labelLines = readJsonl(labelsPath);
    } catch (error) {
      refuse('labels.jsonl', 1, `labels_unreadable:${error && error.code ? error.code : 'read_error'}`);
    }
    for (let i = 0; labelLines && i < labelLines.length; i += 1) {
      const line = i + 1;
      const text = labelLines[i];
      if (text.trim() === '') { refuse('labels.jsonl', line, 'blank_line'); continue; }
      let label;
      try {
        label = JSON.parse(text);
      } catch {
        /* expected: a malformed JSONL line is a refusal, never a crash */
        refuse('labels.jsonl', line, 'label_not_json');
        continue;
      }
      if (!label || typeof label !== 'object' || Array.isArray(label)) { refuse('labels.jsonl', line, 'label_not_object'); continue; }
      const uuid = firstUuidShaped(label);
      if (uuid) { refuse('labels.jsonl', line, `uuid_shaped_value:${uuid}`); continue; }
      if (typeof label.item !== 'string' || label.item === '') { refuse('labels.jsonl', line, 'item_missing'); continue; }
      if (!LABEL_QUALITIES.includes(label.label_quality)) { refuse('labels.jsonl', line, `label_quality_invalid:${JSON.stringify(label.label_quality)}`); continue; }
      if (label.reason !== undefined && typeof label.reason !== 'string') { refuse('labels.jsonl', line, 'label_reason_not_string'); continue; }
      labels.push({ item: label.item, labelQuality: label.label_quality, reason: label.reason === undefined ? '' : label.reason });
    }
  }

  const study = refusals.length
    ? null
    : {
      format: FORMAT,
      name,
      revision,
      role,
      condition: rawStudy.condition && typeof rawStudy.condition === 'object' ? rawStudy.condition : {},
      conditionKey: canonicalConditionKey(rawStudy.condition),
      incumbent: { model: incumbent.model, route: typeof incumbent.route === 'string' ? incumbent.route : '' },
      stage,
      graders: Array.isArray(rawStudy.graders) ? rawStudy.graders : [],
      rubricSha256: typeof rawStudy.rubric_sha256 === 'string' ? rawStudy.rubric_sha256 : null,
      sourceRoot: dir,
    };

  return { study, rows, labels, refusals };
}

/**
 * The second-grades file — a bare JSON array of `{item, model, grade}`.
 * Each entry grades ONE study row, keyed by the same `(item, model)` pair the store records a row's
 * `findings_json` under (the study's own first grade for that row is its best finding grade). `grade`
 * is the four-way finding vocabulary `right|partly|wrong|harmful`.
 *
 * The file is refused WHOLE — like the importer refuses a study — on any malformed entry, on a
 * uuid-shaped string anywhere in it, or on a duplicate `(item, model)`; the caller then writes
 * nothing. PURE apart from reading the file.
 *
 * @param {string} file the JSON file
 * @returns {{grades:Array<{item:string, model:string, grade:string}>,
 *   refusals:Array<{line:number, file:string, reason:string}>}}
 */
function parseSecondGrades(file) {
  const refusals = [];
  const grades = [];
  const name = typeof file === 'string' ? path.basename(file) : '';
  const refuse = (line, reason) => {
    if (refusals.length >= MAX_REFUSALS) return;
    refusals.push({ line, file: name, reason });
  };

  let raw;
  try {
    raw = readJsonFile(file);
  } catch (error) {
    refuse(0, `second_grades_unreadable:${error && error.code ? error.code : 'parse_error'}`);
    return { grades, refusals };
  }
  if (!Array.isArray(raw)) {
    refuse(0, 'second_grades_not_array');
    return { grades, refusals };
  }

  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const line = i + 1;
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { refuse(line, 'entry_not_object'); continue; }
    const uuid = firstUuidShaped(entry);
    if (uuid) { refuse(line, `uuid_shaped_value:${uuid}`); continue; }
    if (typeof entry.item !== 'string' || entry.item === '') { refuse(line, 'item_missing'); continue; }
    if (typeof entry.model !== 'string' || entry.model === '') { refuse(line, 'model_missing'); continue; }
    if (!GRADES.includes(entry.grade)) { refuse(line, `grade_invalid:${JSON.stringify(entry.grade)}`); continue; }
    const key = `${entry.item}\u0000${entry.model}`;
    if (seen.has(key)) { refuse(line, 'duplicate_grade'); continue; }
    seen.add(key);
    grades.push({ item: entry.item, model: entry.model, grade: entry.grade });
  }
  return { grades, refusals };
}

module.exports = {
  FORMAT,
  ROLES,
  TRUTHS,
  LABEL_QUALITIES,
  STAGES,
  VERDICTS,
  GRADES,
  COST_SOURCES,
  TASK_CLASSES,
  UUID_RE,
  MAX_REFUSALS,
  sha256Hex,
  canonicalConditionKey,
  isValidCell,
  isValidWorkerJob,
  isValidJob,
  parseStudyDir,
  parseSecondGrades,
};
