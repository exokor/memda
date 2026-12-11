'use strict';

// The smoke report. It is the ONE reader
// that opens the sealed blind map and folds it back onto the arm records, joining each record with its
// blind grade and its per-judge outputs. Everything it writes is AGGREGATE ONLY — a per task x arm x
// segment table plus totals and a cost projection; never brief text, a session id, a machine name or a
// home path.
//
// A DL record is reported as ONE ROW PER SEGMENT, so an Opus takeover never hides deepseek's own
// result: `deepseek_first_draft`, then `post_review`, then `post_takeover` (only when a takeover
// happened). OO/OL/DD and any record without `segments` get a single `final` row. Every row carries
// only that segment's head as its opaque blind id — never the sha — plus that segment's own cost.

const fs = require('node:fs');
const path = require('node:path');

const { openMap, blindDirFor } = require('./blind');
const { readRunRecords, ARM_CODES, invalidEntries, infraDefectLines } = require('./grade-run');
const { readPinnedChoices, pinnedTestsFor } = require('./pinned-choices');

const HEADS_PER_TASK = 4; // OO, OL, DD and DL's final head — the distinct heads a task can produce
const FINAL_SEGMENT = 'final';
const DL_FIRST_DRAFT_SEGMENT = 'deepseek_first_draft';

function countSeverities(judgeOutput) {
  const counts = { S1: 0, S2: 0 };
  const defects = judgeOutput && Array.isArray(judgeOutput.defects) ? judgeOutput.defects : [];
  for (const defect of defects) {
    if (defect && (defect.severity === 'S1' || defect.severity === 'S2')) counts[defect.severity] += 1;
  }
  return counts;
}

/** `{blindId: {grade}}` — only what the report needs, so nothing else leaks out of a blind dir. */
function readBlindOutputs(hiddenRoot, map) {
  const out = {};
  for (const blindId of Object.keys(map)) {
    const dir = blindDirFor(hiddenRoot, blindId);
    const entry = { grade: null, judges: {} };
    const gradePath = path.join(dir, 'grade.json');
    if (fs.existsSync(gradePath)) entry.grade = JSON.parse(fs.readFileSync(gradePath, 'utf8'));
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const match = /^judge-(.+)\.json$/.exec(name);
      if (!match) continue;
      entry.judges[match[1]] = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    }
    out[blindId] = entry;
  }
  return out;
}

function invertMap(map) {
  const byTaskArm = {};
  for (const [blindId, entries] of Object.entries(map)) {
    for (const entry of entries) {
      const key = `${entry.taskId}\u0000${entry.arm}`;
      if (!byTaskArm[key]) byTaskArm[key] = {};
      byTaskArm[key][entry.which] = blindId;
    }
  }
  return byTaskArm;
}

/**
 * The segments a record is reported as. A record with `segments` (DL) reports one row per stage, in
 * order; any other record (OO/OL/DD, or an older DL record whose runner predates segments) reports a
 * single implicit `final` segment standing for the whole record.
 */
function segmentsOf(record) {
  const raw = Array.isArray(record.segments) ? record.segments : [];
  const segments = raw
    .map((segment, index) => ({ segment, index }))
    .filter(({ segment }) => segment && typeof segment.head === 'string' && segment.head.length > 0)
    .map(({ segment, index }) => ({
      label: typeof segment.label === 'string' && segment.label ? segment.label : `segment_${index + 1}`,
      head: segment.head,
      costUsd: segment.costUsd,
      costWindow: segment.costWindow,
      purity: segment.purity,
      wallMs: segment.wallMs,
    }));
  if (segments.length) return segments;
  return [{
    label: FINAL_SEGMENT,
    head: typeof record.head === 'string' && record.head ? record.head : null,
    costUsd: record.costUsd,
    costWindow: record.costWindow,
    purity: record.purity,
    wallMs: record.wallMs,
  }];
}

/** The wall time a segment covers, from its own reading or the span of its cost window. */
function windowMs(costWindow) {
  if (!costWindow) return null;
  const since = Date.parse(costWindow.since);
  const until = Date.parse(costWindow.until);
  if (Number.isFinite(since) && Number.isFinite(until) && until >= since) return until - since;
  return null;
}

function wallMsOf(segment) {
  const explicit = Number(segment.wallMs);
  if (Number.isFinite(explicit) && explicit >= 0) return explicit;
  const derived = windowMs(segment.costWindow);
  return derived === null ? 0 : derived;
}

function resolvedFor(blindOutputs, blindId) {
  if (!blindId) return false;
  const output = blindOutputs[blindId];
  return Boolean(output && output.grade && output.grade.resolved);
}

/**
 * `resolved` recomputed EXCLUDING the tests that pin a landed-fix choice. A pinned
 * test that is the ONLY failure no longer breaks the arm's own result, so a correct-but-different arm is
 * not scored "unresolved by construction". The exclusion is by TAP test NAME (unique within a bundle);
 * the graded head still RAN every test (the frozen bundle is never edited).
 *
 * Returns `null` when the settled grade carries no per-test detail (`f2p.failed` / `p2p.failed`) — the
 * report then prints `n/a` rather than guessing the arm's result.
 *
 * @param {object|null} grade the sealed `grade.json` (`{resolved, f2p:{failed}, p2p:{failed}}`)
 * @param {Array<{name:string}>} pinnedTests the report-side pinned-choice list for this task
 * @returns {boolean|null}
 */
function resolvedWithoutPinned(grade, pinnedTests) {
  if (!grade || !grade.f2p || !grade.p2p) return null;
  const pinnedNames = new Set((Array.isArray(pinnedTests) ? pinnedTests : []).map((t) => String(t.name)));
  const failing = [...(grade.f2p.failed || []), ...(grade.p2p.failed || [])];
  for (const name of failing) {
    if (!pinnedNames.has(String(name))) return false; // an UNPINNED test still fails -> unresolved
  }
  return true;
}

function defectsFor(blindOutputs, blindId) {
  if (!blindId) return {};
  const output = blindOutputs[blindId];
  if (!output || !output.grade) return {};
  const out = {};
  for (const role of Object.keys(output.judges).sort()) out[role] = countSeverities(output.judges[role]);
  return out;
}

function costUsdOf(cost) {
  if (cost && typeof cost === 'object') return Number(cost.usd) || 0;
  return Number(cost) || 0;
}

/** DL's first draft head: the `deepseek_first_draft` segment if present, else the record's first draft. */
function dlFirstDraftHead(record) {
  const segments = Array.isArray(record.segments) ? record.segments : [];
  const segment = segments.find(entry => entry && entry.label === DL_FIRST_DRAFT_SEGMENT && typeof entry.head === 'string');
  if (segment) return segment.head;
  if (typeof record.firstDraftHead === 'string' && record.firstDraftHead) return record.firstDraftHead;
  return typeof record.head === 'string' ? record.head : null;
}

/**
 * Record-level checks that span two records on the same task: DL's `deepseek_first_draft` head must be
 * the DD head (DL is DD continued) — any divergence is a harness defect, not an arm outcome.
 * Returns `{key: [defect]}` keyed `${taskId}\u0000${arm}`.
 */
function crossRecordDefects(records) {
  const extras = {};
  const byTask = new Map();
  for (const rec of records) {
    if (!byTask.has(rec.taskId)) byTask.set(rec.taskId, {});
    byTask.get(rec.taskId)[rec.arm] = rec.record;
  }
  for (const [taskId, arms] of byTask) {
    const dd = arms.DD;
    const dl = arms.DL;
    if (!dd || !dl) continue;
    const ddHead = typeof dd.head === 'string' && dd.head ? dd.head : null;
    const dlFirst = dlFirstDraftHead(dl);
    if (ddHead && dlFirst && dlFirst !== ddHead) extras[`${taskId}\u0000DL`] = ['dd_dl_first_draft_mismatch'];
  }
  return extras;
}

function buildRow(rec, segment, byTaskArm, blindOutputs, extraDefects, pinnedByTask) {
  const r = rec.record;
  const status = r.status || 'unknown';
  const rounds = Array.isArray(r.rounds) ? r.rounds : [];
  const reviewFired = rounds.length > 0;
  const setupDefects = Array.isArray(r.setupDefects) ? [...r.setupDefects] : [];

  if (reviewFired && rec.arm !== 'DL') setupDefects.push('review_fired_unexpected');
  if (!reviewFired && rec.arm === 'DL') setupDefects.push('review_missing');
  for (const defect of extraDefects || []) if (!setupDefects.includes(defect)) setupDefects.push(defect);

  const ids = byTaskArm[`${rec.taskId}\u0000${rec.arm}`] || {};
  const blindId = ids[segment.label] || null;
  const output = blindId ? blindOutputs[blindId] : null;
  const grade = output ? output.grade : null;
  const pinnedTests = (pinnedByTask && pinnedByTask.get(rec.taskId)) || [];
  return {
    taskId: rec.taskId,
    arm: rec.arm,
    segment: segment.label,
    head: blindId,
    modelsObserved: (segment.costUsd && typeof segment.costUsd === 'object' && segment.costUsd.models) || null,
    armModelsMatch: segment.purity ? Boolean(segment.purity.pure) : (setupDefects.length === 0 && status !== 'invalid'),
    resolved: resolvedFor(blindOutputs, blindId),
    // The same result with the landed-fix-choice tests withheld (`null` when unmeasurable).
    resolvedWithoutPinned: resolvedWithoutPinned(grade, pinnedTests),
    defects: defectsFor(blindOutputs, blindId),
    costUsd: costUsdOf(segment.costUsd),
    wallMs: wallMsOf(segment),
    reviewFired,
    tookOver: Boolean(r.tookOver),
    setupDefects,
  };
}

function mean(numbers) {
  if (!numbers.length) return 0;
  return numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
}

/**
 * The row an arm's whole run on a task is represented by: its LAST segment (DL's `post_takeover` /
 * `post_review`, or the single `final` row for OO/OL/DD). Rows are appended in (task, arm, segment)
 * order, so the last write per key is the last segment.
 */
function lastRowByTaskArm(rows) {
  const last = new Map();
  for (const row of rows) last.set(`${row.taskId}\u0000${row.arm}`, row);
  return last;
}

function computeTotals(rows) {
  const last = lastRowByTaskArm(rows);
  const byArm = {};
  for (const arm of ARM_CODES) {
    const finals = [...last.values()].filter(row => row.arm === arm);
    const resolved = finals.filter(row => row.resolved).length;
    // The same count with the landed-fix-choice tests withheld, over the rows where it was
    // measurable (a row with `resolvedWithoutPinned === null` contributes nothing to either figure).
    const pinnedMeasurable = finals.filter(row => row.resolvedWithoutPinned !== null);
    const resolvedWithoutPinned = pinnedMeasurable.filter(row => row.resolvedWithoutPinned === true).length;
    byArm[arm] = {
      n: finals.length,
      meanCostUsd: mean(finals.map(row => row.costUsd)),
      resolved,
      resolveRate: finals.length ? resolved / finals.length : 0,
      resolvedWithoutPinned,
      resolvedWithoutPinnedN: pinnedMeasurable.length,
      meanWallMs: mean(finals.map(row => row.wallMs)),
      reviewFired: finals.filter(row => row.reviewFired).length,
    };
  }
  return { byArm, tasks: new Set(rows.map(row => row.taskId)).size, rows: rows.length };
}

function computeProjection(rows, blindOutputs, map) {
  const last = lastRowByTaskArm(rows);
  const armMeans = {};
  let sumArmMeans = 0;
  for (const arm of ARM_CODES) {
    // Per-arm cost: the arm's whole-task run — DL's LAST segment (its cumulative cost), the single
    // `final` row for OO/OL/DD.
    armMeans[arm] = mean([...last.values()].filter(row => row.arm === arm).map(row => row.costUsd));
    // DD is not a separate lane — it is the DL lane's FIRST-DRAFT window, and DL's
    // LAST segment is cumulative from lane start, so DL already contains every dollar DD spent.
    // Summing both bills the first draft twice; DD's mean is kept in `armMeans` for comparison only.
    if (arm !== 'DD') sumArmMeans += armMeans[arm];
  }
  const headCosts = Object.keys(map).map((blindId) => {
    const output = blindOutputs[blindId] || {};
    const gradeCost = output.grade ? Number(output.grade.costUsd) || 0 : 0;
    const judgeCost = Object.values(output.judges || {}).reduce((sum, judge) => sum + (Number(judge.costUsd) || 0), 0);
    return gradeCost + judgeCost;
  });
  const meanGradingCostPerHead = mean(headCosts);
  const perTask = sumArmMeans + HEADS_PER_TASK * meanGradingCostPerHead;
  return {
    formula: 'sample = tasks * (mean(OO) + mean(OL) + mean(DL) + 4 * meanGradingCostPerHead); '
      + "DD is the DL lane's first-draft window (a subset of DL, never a lane of its own), so mean(DD) is "
      + 'reported for comparison but NOT added; '
      + 'DL per-task cost = its LAST segment cumulative costUsd (post_takeover > post_review > deepseek_first_draft)',
    armMeans,
    sumArmMeans,
    meanGradingCostPerHead,
    headsPerTask: HEADS_PER_TASK,
    perTask,
    sample12: 12 * perTask,
    full90: 90 * perTask,
  };
}

function fmtUsd(value) {
  return `$${value.toFixed(2)}`;
}

/** A tri-state cell: `yes` / `no` / `n/a` (a `null` is "not measurable", never a guess). */
function triState(value) {
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return 'n/a';
}

function renderMarkdown({ runId, rows, totals, projection, pinnedChoices, defects = [] }) {
  const lines = [];
  lines.push('# fair-compare smoke report');
  lines.push('');
  lines.push(`Run: ${runId} · tasks: ${totals.tasks} · rows: ${totals.rows}`);
  lines.push('');
  if (pinnedChoices) {
    lines.push(`Landed-fix-choice (pinned) tests excluded from the "resolved (no pinned)" column — `
      + `source: ${pinnedChoices.source === 'run' ? `${'pinned-choices.json'}` : 'report-side catalogue'}.`);
    lines.push('');
  }
  lines.push('## Per task × arm × segment');
  lines.push('');
  lines.push('| task | arm | segment | head | resolved | resolved (no pinned) | review fired | took over | S1/S2 | cost | wall ms | arm models match |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of rows) {
    lines.push([
      row.taskId,
      row.arm,
      row.segment,
      row.head || '—',
      row.resolved ? 'yes' : 'no',
      triState(row.resolvedWithoutPinned),
      row.reviewFired ? 'yes' : 'no',
      row.tookOver ? 'yes' : 'no',
      formatDefectsCell(row.defects),
      fmtUsd(row.costUsd),
      String(row.wallMs),
      row.armModelsMatch ? 'yes' : 'no',
    ].join(' | ').replace(/^/, '| ').replace(/$/, ' |'));
  }
  lines.push('');
  lines.push('## Setup defects');
  lines.push('');
  const withDefects = rows.filter(row => row.setupDefects.length > 0);
  if (!withDefects.length) {
    lines.push('None.');
  } else {
    lines.push('| task | arm | segment | defect |');
    lines.push('| --- | --- | --- | --- |');
    for (const row of withDefects) {
      for (const defect of row.setupDefects) lines.push(`| ${row.taskId} | ${row.arm} | ${row.segment} | ${defect} |`);
    }
  }
  lines.push('');
  // A lane the harness could not run to a head because it was stalled on infra (a vendor
  // dialog) is listed for RERUN — it is not an arm outcome and contributes nothing to the totals above.
  lines.push('## Infra defects (rerun)');
  lines.push('');
  const defectLines = infraDefectLines(defects);
  if (!defectLines.length) {
    lines.push('None.');
  } else {
    for (const line of defectLines) lines.push(`- ${line}`);
  }
  lines.push('');
  lines.push('## Totals (mean cost per arm, whole-task run)');
  lines.push('');
  lines.push('| arm | n | mean cost | resolved | resolved (no pinned) | resolve rate | mean wall ms |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const arm of ARM_CODES) {
    const t = totals.byArm[arm];
    const noPinned = t.resolvedWithoutPinnedN ? String(t.resolvedWithoutPinned) : 'n/a';
    lines.push(`| ${arm} | ${t.n} | ${fmtUsd(t.meanCostUsd)} | ${t.resolved} | ${noPinned} | ${t.resolveRate.toFixed(3)} | ${Math.round(t.meanWallMs)} |`);
  }
  lines.push('');
  lines.push('## Projection');
  lines.push('');
  lines.push(`Formula — ${projection.formula}`);
  lines.push('');
  lines.push(`- sum of arm means per task: ${fmtUsd(projection.sumArmMeans)}`);
  lines.push(`- mean grading cost per head (${projection.headsPerTask} heads/task): ${fmtUsd(projection.meanGradingCostPerHead)}`);
  lines.push(`- per task: ${fmtUsd(projection.perTask)}`);
  lines.push(`- 12 tasks (sample stage): ${fmtUsd(projection.sample12)}`);
  lines.push(`- 90 tasks (full run): ${fmtUsd(projection.full90)}`);
  lines.push('');
  return lines.join('\n');
}

function formatDefectsCell(byRole) {
  const roles = Object.keys(byRole || {}).sort();
  if (!roles.length) return '—';
  return roles.map(role => `${role}:${byRole[role].S1}/${byRole[role].S2}`).join(' ');
}

/**
 * `{runRoot, hiddenRoot} -> {rows, totals, projection, pinnedChoices, defects}` and writes
 * `report/smoke.json` + `report/smoke.md`. Opens the sealed map (only the report may), joins each record
 * with its blind grade + judge outputs. An `invalid` record is excluded from `rows`/totals and listed in
 * `defects`.
 */
function buildSmokeReport({ runRoot, hiddenRoot }) {
  const map = openMap({ hiddenRoot });
  const records = readRunRecords(runRoot);
  const blindOutputs = readBlindOutputs(hiddenRoot, map);
  const byTaskArm = invertMap(map);
  const extras = crossRecordDefects(records);
  // The landed-fix-choice tests to withhold for the "resolved (no pinned)" column.
  // The run's own `<hiddenRoot>/pinned-choices.json` wins; otherwise the report-side catalogue is used.
  const pinnedChoices = readPinnedChoices({ hiddenRoot });
  const pinnedByTask = new Map(Object.entries(pinnedChoices.tasks));

  const ordered = [...records].sort((a, b) => (a.taskId === b.taskId
    ? (a.arm < b.arm ? -1 : a.arm > b.arm ? 1 : 0)
    : a.taskId < b.taskId ? -1 : 1));
  // An `invalid` record is an infra defect (rerun), never an arm row — it is dropped from the
  // per-arm table and therefore from every denominator (`n`, `resolveRate`, the projection means), and
  // reported in its own section instead.
  const defects = invalidEntries(records);
  const rows = [];
  for (const rec of ordered) {
    if (rec.record && rec.record.status === 'invalid') continue;
    const recordExtras = extras[`${rec.taskId}\u0000${rec.arm}`] || [];
    // One row per (task, arm, segment); a DL record yields one per stage in order, everything else
    // yields a single `final` row.
    for (const segment of segmentsOf(rec.record)) {
      rows.push(buildRow(rec, segment, byTaskArm, blindOutputs, recordExtras, pinnedByTask));
    }
  }
  const totals = computeTotals(rows);
  const projection = computeProjection(rows, blindOutputs, map);

  const runId = readRunId(runRoot);
  const reportDir = path.join(hiddenRoot, 'report');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'smoke.json'), `${JSON.stringify({ runId, rows, totals, projection, pinnedChoices, defects }, null, 2)}\n`);
  fs.writeFileSync(path.join(reportDir, 'smoke.md'), renderMarkdown({ runId, rows, totals, projection, pinnedChoices, defects }));

  return { rows, totals, projection, pinnedChoices, defects, reportDir };
}

function readRunId(runRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(runRoot, 'run.json'), 'utf8')).runId || path.basename(runRoot);
  } catch (error) {
    if (error.code === 'ENOENT') return path.basename(runRoot); // expected: a fixture run root without run.json
    throw error;
  }
}

module.exports = {
  HEADS_PER_TASK,
  buildSmokeReport,
  renderMarkdown,
};
