'use strict';

// The fair-compare ADAPTER — it converts a finished fair-compare run into the same
// `{study, rows, labels, refusals}` bundle `study-format.js` produces, so `store.js` imports both
// through one path and the report/plan commands never learn where a row came from.
//
// SOURCE SHAPES (read, never re-derived):
//   * `<runRoot>/arms/<taskId>/<arm>/record.json` — the run record. `status === 'ready'` is the run's
//     own "this arm produced a head"; `conditions.leadModel` is the lead candidate, `costUsd` the
//     run's cost reading (an object `{usd, …}` or a number).
//   * `<hiddenRoot>/blind/map.json` + `map.sha256` — the SEALED blind map, read through
//     `bin/lib/fair-compare/blind.js#openMap`, which verifies the sha256 and throws `map_tampered`
//     rather than joining a hand-edited map. `map[blindId] = [{taskId, arm, which}, …]`.
//   * `<hiddenRoot>/blind/<blindId>/grade.json` — `bin/lib/fair-compare/grader.js#gradeHead`'s output:
//     `{resolved, f2p:{pass, fail, failed, failures:[{name, file, failureClass, diagnostics}]}, p2p, …}`.
//   `hiddenRoot` defaults to the run root with its `fair-compare` segment rewritten to
//   `fair-compare-hidden` — the convention every `bin/lib/fair-compare/cmd-*.js` uses.
//
// WHAT IT KEEPS: the task id, the run's own model string, the run's own condition map, the
// resolved flag, the USD figure and each F2P failure's CLASS. Nothing else — the record's session ids,
// cost windows, clone paths and diagnostics never leave this file, and the produced row is refused if it
// still matches a uuid shape. No model, route or provider name is written here: `incumbent`, the
// candidate models and the condition all arrive as arguments.
//
// An item whose F2P failures are ALL `oracle_gap_candidate` has no trustworthy oracle — the
// adapter emits the same `suspect` label the runtime screen would, with reason `oracle_gap_candidate`.

const fs = require('node:fs');
const path = require('node:path');

const { openMap } = require('../fair-compare/blind');
const { FORMAT, UUID_RE, isValidJob, sha256Hex, ROLES } = require('./study-format');

/** The run root's own directory name, and the hidden root's, at the shared state root. */
const RUN_DIR_NAME = 'fair-compare';
const HIDDEN_DIR_NAME = 'fair-compare-hidden';

/** Every F2P failure carrying this class says "the oracle, not the candidate, is at fault". */
const ORACLE_GAP_CANDIDATE = 'oracle_gap_candidate';

/** `<runRoot>/fair-compare/<runId>` → `<stateRoot>/fair-compare-hidden/<runId>`. */
function hiddenRootFor(runRoot) {
  const parent = path.dirname(path.resolve(runRoot));
  const base = path.basename(parent) === RUN_DIR_NAME ? path.dirname(parent) : parent;
  return path.join(base, HIDDEN_DIR_NAME, path.basename(path.resolve(runRoot)));
}

/** `costUsd` as the run records it: `{usd, …}`, a plain number, or null. */
function usdOf(costUsd) {
  if (costUsd === null || costUsd === undefined) return null;
  if (typeof costUsd === 'number') return costUsd;
  if (typeof costUsd === 'object' && typeof costUsd.usd === 'number') return costUsd.usd;
  return null;
}

/** Every `arms/<taskId>/<arm>/record.json` under the run root, in a stable order. */
function recordPaths(runRoot) {
  const armsRoot = path.join(runRoot, 'arms');
  if (!fs.existsSync(armsRoot)) return [];
  const out = [];
  for (const taskId of fs.readdirSync(armsRoot).sort()) {
    const taskDir = path.join(armsRoot, taskId);
    if (!fs.statSync(taskDir).isDirectory()) continue;
    for (const arm of fs.readdirSync(taskDir).sort()) {
      const recordPath = path.join(taskDir, arm, 'record.json');
      if (fs.existsSync(recordPath)) out.push({ taskId, arm, recordPath });
    }
  }
  return out;
}

/** The blind id `(taskId, arm)` was exported under, from the sealed map — null when the map has none. */
function blindIdFor(map, taskId, arm) {
  for (const [blindId, entries] of Object.entries(map || {})) {
    for (const entry of entries || []) {
      if (entry && entry.taskId === taskId && entry.arm === arm && entry.which === 'final') return blindId;
    }
  }
  return null;
}

/**
 * Convert one fair-compare run into a `routing-study/1` bundle.
 *
 * @param {{runRoot:string, hiddenRoot?:string, role?:string, job:string, condition?:object,
 *   incumbent:{model:string, route?:string}}} opts
 * @returns {{study:object|null, rows:object[], labels:object[], refusals:Array<{line:number,file:string,reason:string}>}}
 */
function parseFairCompareRun({ runRoot, hiddenRoot, role = 'lead', job, condition = {}, incumbent } = {}) {
  const refusals = [];
  const rows = [];
  const labels = [];
  const refuse = (file, reason, line = 1) => refusals.push({ line, file, reason });

  if (typeof runRoot !== 'string' || runRoot === '') {
    refuse('.', 'run_root_missing', 0);
    return { study: null, rows, labels, refusals };
  }
  if (!ROLES.includes(role)) refuse('.', `role_invalid:${JSON.stringify(role)}`, 0);
  if (!incumbent || typeof incumbent.model !== 'string' || incumbent.model === '') refuse('.', 'incumbent_model_missing', 0);
  if (!isValidJob(role, job)) refuse('.', `job_invalid:${JSON.stringify(job)}`, 0);
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) refuse('.', 'condition_invalid', 0);
  if (refusals.length) return { study: null, rows, labels, refusals };

  const resolvedHidden = hiddenRoot || hiddenRootFor(runRoot);
  const runId = path.basename(path.resolve(runRoot));
  if (UUID_RE.test(runId)) {
    refuse('.', `uuid_shaped_value:${runId}`, 0);
    return { study: null, rows, labels, refusals };
  }

  const records = recordPaths(runRoot);
  if (!records.length) {
    // Nothing to grade: refuse before touching the hidden root, so a run that never produced an arm
    // says so instead of reporting a missing map.
    refuse('.', 'no_graded_arms', 0);
    return { study: null, rows, labels, refusals };
  }

  let map;
  try {
    map = openMap({ hiddenRoot: resolvedHidden });
  } catch (error) {
    refuse(path.join('blind', 'map.json'), `blind_map_unreadable:${(error && error.code) || 'read_error'}`, 0);
    return { study: null, rows, labels, refusals };
  }

  let index = 0;
  for (const { taskId, arm, recordPath } of records) {
    const rel = path.join('arms', taskId, arm, 'record.json');
    index += 1;
    let record;
    let recordSha;
    try {
      recordSha = sha256Hex(fs.readFileSync(recordPath));
      record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    } catch {
      /* expected: an unparseable record is a refusal, never a crash */
      refuse(rel, 'record_unreadable', index);
      continue;
    }
    if (record.status !== 'ready') continue; // an arm with no head to grade carries no observation
    if (typeof record.head !== 'string' || record.head === '') { refuse(rel, 'record_head_missing', index); continue; }

    const blindId = blindIdFor(map, taskId, arm);
    if (!blindId) { refuse(rel, 'blind_id_missing', index); continue; }

    const gradePath = path.join(path.resolve(resolvedHidden), 'blind', blindId, 'grade.json');
    let grade;
    try {
      grade = JSON.parse(fs.readFileSync(gradePath, 'utf8'));
    } catch {
      /* expected: an arm that was never graded is a refusal naming the map entry, not a crash */
      refuse(rel, `grade_missing:${blindId}`, index);
      continue;
    }
    if (typeof grade.resolved !== 'boolean') { refuse(rel, 'grade_resolved_missing', index); continue; }

    const conditions = record.conditions && typeof record.conditions === 'object' ? record.conditions : {};
    const failures = (grade.f2p && Array.isArray(grade.f2p.failures)) ? grade.f2p.failures : [];
    const row = {
      item: taskId,
      truth: 'task',
      job,
      model: typeof conditions.leadModel === 'string' ? conditions.leadModel : '',
      route: '',
      harness: '',
      effort: typeof conditions.effort === 'string' ? conditions.effort : '',
      verdict: null,
      resolved: grade.resolved ? 1 : 0,
      // One finding per failing F2P assertion; `evidence_kind` carries the grader's failure CLASS.
      findings: failures.map((failure) => ({
        grade: null,
        evidence_kind: failure && typeof failure.failureClass === 'string' ? failure.failureClass : null,
      })),
      costUsd: usdOf(record.costUsd),
      costSource: 'usage_ledger',
      provenance: { file: rel, sha256: recordSha, locator: 'line 1' },
    };
    if (typeof row.model !== 'string' || row.model === '') { refuse(rel, 'condition_lead_model_missing', index); continue; }
    if (UUID_RE.test(JSON.stringify(row))) { refuse(rel, 'uuid_shaped_value', index); continue; }
    rows.push(row);

    // Every F2P failure classed an oracle gap ⇒ the item's oracle is not trustworthy.
    if (failures.length && failures.every((f) => f && f.failureClass === ORACLE_GAP_CANDIDATE)) {
      labels.push({ item: taskId, labelQuality: 'suspect', reason: ORACLE_GAP_CANDIDATE });
    }
  }

  if (!rows.length && !refusals.length) refuse('.', 'no_graded_arms', 0);
  const study = refusals.length
    ? null
    : {
      format: FORMAT,
      name: `${RUN_DIR_NAME}:${runId}`,
      revision: 1,
      role,
      condition,
      incumbent: { model: incumbent.model, route: typeof incumbent.route === 'string' ? incumbent.route : '' },
      stage: 'imported',
      graders: [{ id: 'grade', blind: true }],
      rubricSha256: null,
      sourceRoot: path.resolve(runRoot),
    };

  return { study, rows, labels, refusals };
}

module.exports = {
  RUN_DIR_NAME,
  HIDDEN_DIR_NAME,
  ORACLE_GAP_CANDIDATE,
  hiddenRootFor,
  usdOf,
  recordPaths,
  blindIdFor,
  parseFairCompareRun,
};
