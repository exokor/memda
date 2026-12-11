'use strict';

// The bake-off's feature extractor. PURE and total — numbers only, from `facts_json` (plus
// `verdict_json` when the brain has a verdict column), never text, never a row id,
// never a path, never a date. Everything missing reads as 0 (the six numeric facts also get
// a `_missing` indicator), so a malformed or partial row can never throw on the way to a
// training matrix.
//
// LEAKAGE RULE (verbatim). For `--target label` the label is DETERMINISTIC in
// a handful of the row's own facts — `lead_edits_overlap_n >= 1` is `redone`, `generation
// >= 2` is `reworked`, `terminal_status`/`failure_class` decide `failed`, and three of the
// program verdict's checks are those same facts restated. Any of them in the matrix would
// let a model "predict" the label by reading it, so they are EXCLUDED for `label`:
//   lead_edits_overlap_n, landing, failure_class, terminal_status,
//   verdict_terminal_ok, verdict_not_failed, verdict_not_redone.
// For `--target grade` (Opus's text judgement, distilled) they are legitimate inputs and
// stay. `generation` and `touched_paths_n` are kept by the list even though the
// label rule also reads them; the rule as written excludes only the names above.
//
// The extractor reads each fact from `facts_json` first and falls back to the row column of
// the same name, because an older brain carries the values only in the columns.

const TASK_CLASSES = Object.freeze(['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure']);
const TASK_SIZES = Object.freeze(['S', 'M', 'L']);
const WORKER_PROFILES = Object.freeze(['legacy', 'implementation', 'review']);
const REPORT_SOURCES = Object.freeze(['report', 'last_message', 'final_result']);
// The tool names CTM counts into `facts.tool_counts` (case-insensitive on read: codex and
// claude spell them differently).
const TOOL_FEATURES = Object.freeze(['read', 'edit', 'write', 'bash', 'grep', 'glob']);
// The program-verdict checks, in the order the verdict module declares them.
const PV_CHECKS = Object.freeze([
  'terminal_ok', 'not_failed', 'not_redone', 'first_try',
  'report_present', 'report_evidence', 'scope_kept', 'spend_sane',
]);
// The six "numeric facts" whose absence is itself informative (a launch that never produced
// a report has no report_chars, and that is not the same row as one whose report was empty).
const NUMERIC_FACTS = Object.freeze([
  'report_chars', 'report_citation_rows', 'touched_paths_n', 'generation',
  'worker_spend_usd', 'brief_chars',
]);
const LOG1P_FACTS = Object.freeze(new Set(['report_chars', 'worker_spend_usd', 'brief_chars']));
// The excluded names, in order (label target only).
const LEAKY_FOR_LABEL = Object.freeze([
  'lead_edits_overlap_n', 'landing', 'failure_class', 'terminal_status',
  'verdict_terminal_ok', 'verdict_not_failed', 'verdict_not_redone',
]);

const EXCLUDED_FOR_LABEL = Object.freeze(new Set(LEAKY_FOR_LABEL));

/** JSON.parse that never throws — a facts column holding garbage reads as absent. */
function parseJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // HANDLE: an unparseable JSON column is "no facts", never an exception.
  }
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function numeric(value) {
  const n = finiteOrNull(value);
  return n === null ? null : n;
}

/**
 * The full feature schema — name, meaning and transform — in matrix-column order. Arm C's
 * prompt prints this table (it is the whole specification the writer model gets), and
 * `featureNames(target)` filters the leakage names out for the label target.
 */
const FEATURE_SCHEMA = Object.freeze([
  { name: 'report_chars', meaning: 'the report length the row was closed with', transform: 'log1p(count), 0 when missing' },
  { name: 'report_chars_missing', meaning: 'report_chars was absent on the row', transform: '0/1 indicator' },
  { name: 'report_citation_rows', meaning: 'distinct file:line citations in the report', transform: 'count, 0 when missing' },
  { name: 'report_citation_rows_missing', meaning: 'report_citation_rows was absent', transform: '0/1 indicator' },
  { name: 'touched_paths_n', meaning: 'paths the worker touched', transform: 'count, 0 when missing' },
  { name: 'touched_paths_n_missing', meaning: 'touched_paths_n was absent', transform: '0/1 indicator' },
  { name: 'generation', meaning: 'how many times the worker was resumed (1 = first try)', transform: 'count, 0 when missing' },
  { name: 'generation_missing', meaning: 'generation was absent', transform: '0/1 indicator' },
  { name: 'worker_spend_usd', meaning: 'the worker\'s own spend for the launch', transform: 'log1p(usd), 0 when missing' },
  { name: 'worker_spend_usd_missing', meaning: 'worker_spend_usd was absent', transform: '0/1 indicator' },
  { name: 'brief_chars', meaning: 'length of the brief the lead handed over', transform: 'log1p(count), 0 when missing' },
  { name: 'brief_chars_missing', meaning: 'brief_chars was absent', transform: '0/1 indicator' },
  { name: 'exit_code_ok', meaning: 'the worker exited 0', transform: 'exit_code === 0 -> 1, else 0' },
  ...TOOL_FEATURES.map((tool) => ({
    name: `tool_${tool}`,
    meaning: `calls to the ${tool} tool`,
    transform: 'log1p(count), 0 when missing',
  })),
  { name: 'tool_total', meaning: 'all counted tool calls', transform: 'log1p(sum), 0 when missing' },
  { name: 'task_files_n', meaning: 'files the task card named', transform: 'count, 0 when missing' },
  ...TASK_CLASSES.map((taskClass) => ({
    name: `task_class_${taskClass}`,
    meaning: `the launch's task class is ${taskClass}`,
    transform: 'one-hot',
  })),
  { name: 'task_size', meaning: 'the lead-declared size S/M/L', transform: 'ordinal S=0, M=1, L=2' },
  { name: 'task_risk_high', meaning: 'the launch is risk-flagged', transform: 'high -> 1, else 0' },
  ...WORKER_PROFILES.map((profile) => ({
    name: `worker_profile_${profile}`,
    meaning: `the worker profile is ${profile}`,
    transform: 'one-hot',
  })),
  ...REPORT_SOURCES.map((source) => ({
    name: `report_source_${source}`,
    meaning: `the report came from ${source}`,
    transform: 'one-hot',
  })),
  ...PV_CHECKS.map((check) => ({
    name: `verdict_${check}`,
    meaning: `program verdict check "${check}"`,
    transform: 'true -> +1, null -> 0, false -> -1',
  })),
  // The leakage block (grade target only; see the rule at the top of this file).
  { name: 'lead_edits_overlap_n', meaning: 'lead edits overlapping the worker\'s paths', transform: 'count, 0 when missing' },
  { name: 'landing', meaning: 'the worker\'s landing job succeeded', transform: 'landed -> 1, else 0' },
  { name: 'failure_class', meaning: 'a failure class was recorded', transform: 'present -> 1, else 0' },
  { name: 'terminal_status', meaning: 'the terminal status', transform: 'report_ready/exited -> +1, failed -> -1, unknown -> 0' },
]);

/** The column indices the matrix keeps for `target` (label drops the leakage block). */
function featureIndices(target) {
  return FEATURE_SCHEMA
    .map((_entry, index) => index)
    .filter((index) => target === 'grade' || !EXCLUDED_FOR_LABEL.has(FEATURE_SCHEMA[index].name));
}

function featureNames(target) {
  return featureIndices(target).map((index) => FEATURE_SCHEMA[index].name);
}

/** Normalise one raw row into the view the transforms read (facts win, columns fall back). */
function rowView(row) {
  const facts = parseJson(row?.facts_json) || {};
  const task = facts.task && typeof facts.task === 'object' ? facts.task : {};
  const verdict = parseJson(row?.verdict_json) || {};
  const checks = verdict.checks && typeof verdict.checks === 'object' ? verdict.checks : {};
  const landed = typeof facts.landing === 'object' && facts.landing !== null ? facts.landing : null;
  const landedColumn = row?.landed;
  return {
    facts,
    row,
    task,
    checks,
    reportSource: typeof facts.report_source === 'string' ? facts.report_source : (typeof row?.report_source === 'string' ? row.report_source : null),
    workerProfile: typeof facts.worker_profile === 'string' ? facts.worker_profile : (typeof row?.worker_profile === 'string' ? row.worker_profile : null),
    taskClass: typeof task.class === 'string' ? task.class : (typeof row?.task_class === 'string' ? row.task_class : null),
    taskSize: typeof task.size === 'string' ? task.size : (typeof row?.task_size === 'string' ? row.task_size : null),
    taskRisk: typeof task.risk === 'string' ? task.risk : (typeof row?.task_risk === 'string' ? row.task_risk : null),
    landing: landedColumn === 1 || landedColumn === true ? 1
      : landedColumn === 0 || landedColumn === false ? 0
        : landed && landed.ok === true ? 1 : 0,
  };
}

function factValue(view, key) {
  const fromFacts = view.facts[key];
  if (fromFacts !== undefined) return fromFacts;
  return view.row ? view.row[key] : undefined;
}

/** One row's raw feature vector, in FEATURE_SCHEMA order. */
function extractAll(view) {
  const values = [];
  for (const key of NUMERIC_FACTS) {
    const raw = numeric(factValue(view, key));
    values.push(raw === null ? 0 : (LOG1P_FACTS.has(key) ? Math.log1p(raw) : raw));
    values.push(raw === null ? 1 : 0);
  }
  values.push(numeric(view.facts.exit_code) === 0 ? 1 : 0);
  const counts = view.facts.tool_counts && typeof view.facts.tool_counts === 'object' ? view.facts.tool_counts : {};
  const lowered = new Map();
  let total = 0;
  for (const [name, count] of Object.entries(counts)) {
    const n = numeric(count);
    if (n === null) continue;
    lowered.set(String(name).toLowerCase(), n);
    total += n;
  }
  for (const tool of TOOL_FEATURES) values.push(Math.log1p(lowered.get(tool) || 0));
  values.push(Math.log1p(total));
  values.push(numeric(view.task.files_n) || 0);
  for (const taskClass of TASK_CLASSES) values.push(view.taskClass === taskClass ? 1 : 0);
  values.push(Math.max(0, TASK_SIZES.indexOf(view.taskSize)));
  values.push(view.taskRisk === 'high' ? 1 : 0);
  for (const profile of WORKER_PROFILES) values.push(view.workerProfile === profile ? 1 : 0);
  for (const source of REPORT_SOURCES) values.push(view.reportSource === source ? 1 : 0);
  for (const check of PV_CHECKS) {
    const value = view.checks[check];
    values.push(value === true ? 1 : value === false ? -1 : 0);
  }
  values.push(numeric(view.facts.lead_edits_overlap_n) || 0);
  values.push(view.landing);
  values.push(typeof view.facts.failure_class === 'string' && view.facts.failure_class ? 1 : 0);
  values.push(view.facts.terminal_status === 'report_ready' || view.facts.terminal_status === 'exited' ? 1
    : view.facts.terminal_status === 'failed' ? -1 : 0);
  return values;
}

/**
 * The bake-off target for one row: 1/0, or null when the row is not eligible.
 *   label: 1 when `label = 'accepted' OR landed = 1`; 0 for reworked/redone/failed;
 *          everything else (null/unmeasured) excluded.
 *   grade: the `grade_json.sufficient` boolean; a row without one is excluded.
 */
function targetOf(row, target) {
  if (target === 'grade') {
    const grade = parseJson(row?.grade_json);
    return grade && typeof grade.sufficient === 'boolean' ? (grade.sufficient ? 1 : 0) : null;
  }
  const label = row?.label;
  if (label === 'accepted' || row?.landed === 1) return 1;
  if (label === 'reworked' || label === 'redone' || label === 'failed') return 0;
  return null;
}

/**
 * Build the matrix for a labelled row set. Returns the KEPT columns only (`names`), the
 * raw values, and the labels — standardisation is a separate, train-only step.
 */
function buildMatrix(rows, { target }) {
  const indices = featureIndices(target);
  const names = indices.map((index) => FEATURE_SCHEMA[index].name);
  const X = [];
  const y = [];
  for (const row of rows) {
    const view = rowView(row);
    const all = extractAll(view);
    X.push(indices.map((index) => all[index]));
    y.push(targetOf(row, target));
  }
  return { names, X, y };
}

/** Train-split mean/std per column; a constant column standardises to 0 (std 1, never 0). */
function standardisationStats(X) {
  const d = X.length ? X[0].length : 0;
  const meanVector = new Array(d).fill(0);
  const stdVector = new Array(d).fill(1);
  for (let j = 0; j < d; j++) {
    let sum = 0;
    for (const row of X) sum += row[j];
    const mu = X.length ? sum / X.length : 0;
    let variance = 0;
    for (const row of X) variance += (row[j] - mu) ** 2;
    const sigma = X.length ? Math.sqrt(variance / X.length) : 0;
    meanVector[j] = mu;
    stdVector[j] = sigma > 1e-9 ? sigma : 1;
  }
  return { mean: meanVector, std: stdVector };
}

function standardise(X, stats) {
  return X.map((row) => row.map((value, index) => (value - stats.mean[index]) / stats.std[index]));
}

function deserialiseStandardisation(raw) {
  const mean = Array.isArray(raw?.mean) ? raw.mean.map(Number) : [];
  const std = Array.isArray(raw?.std) ? raw.std.map(Number) : [];
  return { mean, std };
}

/** The arm C prompt's training block: standardised features + y, no ids, no text, no dates. */
function toCsv(names, X, y) {
  const lines = [`${names.join(',')},y`];
  for (let i = 0; i < X.length; i++) {
    lines.push(`${X[i].map((value) => formatNumber(value)).join(',')},${y[i]}`);
  }
  return lines.join('\n');
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return '0';
  return String(Math.round(value * 1e6) / 1e6);
}

module.exports = {
  EXCLUDED_FOR_LABEL,
  FEATURE_SCHEMA,
  LEAKY_FOR_LABEL,
  NUMERIC_FACTS,
  PV_CHECKS,
  REPORT_SOURCES,
  TASK_CLASSES,
  TOOL_FEATURES,
  WORKER_PROFILES,
  buildMatrix,
  deserialiseStandardisation,
  extractAll,
  featureIndices,
  featureNames,
  formatNumber,
  parseJson,
  rowView,
  standardisationStats,
  standardise,
  targetOf,
  toCsv,
};
