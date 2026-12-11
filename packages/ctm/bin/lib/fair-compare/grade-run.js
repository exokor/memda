'use strict';

// The grading + judging orchestrator.
//
// `gradeAll` reads every arm record under the run root, assigns blind ids to the DISTINCT heads, seals
// the map, exports each head's diff + tree under the hidden root, runs the frozen hidden grader on each
// head (writing `grade.json`), then runs every judge's fresh review worker against each blind head
// (writing `judge-<role>.json`). It touches git, processes, CTM and models ONLY through `deps`; the
// unit test injects fakes.
//
// Failure discipline: a grader or a judge step that throws is RECORDED against its head and never
// fatal for the other heads.

const fs = require('node:fs');
const path = require('node:path');

const { assignBlindIds, exportBlindHead, sealMap, blindDirFor } = require('./blind');
const { renderJudgeBrief, parseJudgeReport } = require('./judge');

const ARM_CODES = Object.freeze(['OO', 'OL', 'DD', 'DL']);

function errorInfo(stage, error) {
  return {
    stage,
    code: error && error.code ? String(error.code) : null,
    message: String((error && error.message) || error),
  };
}

/**
 * The tokens an exported diff must never carry: the arm codes, the configured model ids, the
 * `fair-compare` author name and the `Co-Authored-By` trailer. Model ids come from `runConfig.models`,
 * never from literals in this file.
 */
function defaultForbiddenWords(runConfig) {
  // Arm codes are NOT scrubbed by default: two-letter words such as DD (YYYY-MM-DD) occur in real
  // code, and a diff carries no commit metadata, so only model ids and authorship markers can leak.
  const words = new Set();
  words.add('fair-compare');
  words.add('Co-Authored-By');
  const models = (runConfig && runConfig.models) || {};
  for (const key of Object.keys(models)) {
    const pick = models[key] || {};
    if (typeof pick.model === 'string' && pick.model) words.add(pick.model);
  }
  return [...words];
}

function sortedDirs(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return []; // expected: run root not created yet / arm dir absent
    throw error;
  }
}

/** Read every arm record under `<runRoot>/arms/<taskId>/<arm>/record.json` as `[{taskId, arm, record, recordPath}]`. */
function readRunRecords(runRoot) {
  const armsDir = path.join(runRoot, 'arms');
  const out = [];
  for (const taskId of sortedDirs(armsDir)) {
    const taskDir = path.join(armsDir, taskId);
    if (!fs.statSync(taskDir).isDirectory()) continue;
    for (const arm of sortedDirs(taskDir)) {
      const recordPath = path.join(taskDir, arm, 'record.json');
      if (!fs.existsSync(recordPath)) continue;
      const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      out.push({ taskId: record.taskId || taskId, arm: record.arm || arm, record, recordPath });
    }
  }
  return out;
}

/**
 * The `defects[]` entry for one record.
 * An `invalid` record is an INFRA defect — a harness/vendor stall (`dialog_blocked:<kind>`), a
 * `future_object_reachable` refusal, an arm-purity violation — never an arm outcome: it has no head to
 * grade, and no arm may be scored against it.
 */
function invalidEntry(rec) {
  const r = rec.record || {};
  return {
    taskId: rec.taskId,
    arm: rec.arm,
    status: 'invalid',
    reason: r.reason || null,
    setupDefects: Array.isArray(r.setupDefects) ? r.setupDefects : [],
  };
}

/** Every `invalid` record in `[{taskId, arm, record, recordPath}]` (the `readRunRecords` shape). */
function invalidEntries(records) {
  return (records || [])
    .filter((rec) => rec && rec.record && rec.record.status === 'invalid')
    .map(invalidEntry);
}

/**
 * The one line a report prints per infra defect — `infra defect — rerun: <task>/<arm>
 * <defect>`. A defect with no setupDefects falls back to its reason (never an empty tail).
 */
function infraDefectLines(defects) {
  const lines = [];
  for (const entry of defects || []) {
    const names = Array.isArray(entry.setupDefects) && entry.setupDefects.length
      ? entry.setupDefects
      : [entry.reason || 'invalid'];
    for (const name of names) lines.push(`infra defect — rerun: ${entry.taskId}/${entry.arm} ${name}`);
  }
  return lines;
}

/** Where an arm's replay clone lives; DL is DD continued, so its repo is DD's. */
function resolveClone(runRoot, taskId, arm) {
  const candidates = [path.join(runRoot, 'arms', taskId, arm, 'repo')];
  if (arm === 'DL') candidates.push(path.join(runRoot, 'arms', taskId, 'DD', 'repo'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function readTaskJson(hiddenRoot, taskId) {
  const file = path.join(hiddenRoot, 'tasks', taskId, 'task.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readBrief(hiddenRoot, taskId) {
  return fs.readFileSync(path.join(hiddenRoot, 'tasks', taskId, 'brief.md'), 'utf8');
}

function readBundle(hiddenRoot, taskId) {
  return JSON.parse(fs.readFileSync(path.join(hiddenRoot, 'tasks', taskId, 'grader', 'bundle.json'), 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function runJudge({ judge, head, entry, hiddenRoot, driver, timeoutMs }) {
  const brief = readBrief(hiddenRoot, head.taskId);
  const briefText = renderJudgeBrief({ brief, diffPath: 'diff.patch', treePath: 'tree' });
  const briefPath = path.join(entry.dir, `judge-${judge.role}.brief.md`);
  fs.writeFileSync(briefPath, briefText);

  const delegated = await driver.delegate({
    parentCtmSessionId: judge.parentCtmSessionId,
    cwd: entry.dir,
    briefPath,
    workerProfile: 'review',
    title: `blind-judge ${head.blindId}`,
  });
  const waited = await driver.waitWorker(delegated.workerId, { timeoutMs });
  const reportPath = (waited && waited.reportPath) || delegated.reportPath;
  const text = fs.readFileSync(reportPath, 'utf8');

  try {
    const parsed = parseJudgeReport(text);
    return { defects: parsed.defects, workerId: delegated.workerId };
  } catch (error) {
    if (error.code !== 'judge_report_invalid') throw error;
    return { defects: [], invalid: error.message, workerId: delegated.workerId };
  }
}

/**
 * `{runRoot, hiddenRoot, seed, deps} -> {ok, map, byBlindId, noHead, defects, errors}`.
 *
 * `deps = {gradeHead, driver, judges:[{role, parentCtmSessionId}], git?, runTestFile?, nodeBin?,
 * depsSourceRoot?, forbiddenWords?, judgeTimeoutMs?}`. `byBlindId[blindId] = {blindId, taskId, head, dir, grade, judges:{role:{defects,
 * invalid?}}, errors:[]}`. A record that ran but produced no head (`cap_hit`, `no_head`) is listed in
 * `noHead` (graded resolved:false, no blind id); an `invalid` record is an INFRA defect, listed in
 * `defects` and excluded from grading and from every per-arm denominator.
 */
async function gradeAll({ runRoot, hiddenRoot, seed, deps }) {
  const { gradeHead, driver, judges = [], git, runTestFile, nodeBin, depsSourceRoot } = deps || {};
  const forbiddenWords = deps && deps.forbiddenWords
    ? deps.forbiddenWords
    : defaultForbiddenWords(JSON.parse(fs.readFileSync(path.join(runRoot, 'run.json'), 'utf8')));

  const records = readRunRecords(runRoot);
  const ready = [];
  const noHead = [];
  // An `invalid` record is an infra defect, not a headless arm — it is listed here, gets no
  // blind id (only `ready` records reach `assignBlindIds`) and is excluded from every per-arm rate.
  const defects = [];
  for (const rec of records) {
    const r = rec.record;
    if (r.status === 'invalid') {
      defects.push(invalidEntry(rec));
      continue;
    }
    if (r.status === 'ready' && typeof r.head === 'string' && r.head.length > 0) {
      ready.push({
        taskId: rec.taskId,
        arm: rec.arm,
        status: 'ready',
        head: r.head,
        firstDraftHead: r.firstDraftHead || r.head,
        // A DL record carries one entry per stage; its heads are distinct blind heads too, so
        // assignBlindIds sees them and each is graded/judged exactly once below.
        segments: Array.isArray(r.segments) ? r.segments : undefined,
        base: readTaskJson(hiddenRoot, rec.taskId).base,
        clone: resolveClone(runRoot, rec.taskId, rec.arm),
      });
    } else {
      noHead.push({ taskId: rec.taskId, arm: rec.arm, status: r.status || 'unknown' });
    }
  }

  const { map, heads } = assignBlindIds({ records: ready, seed });
  sealMap({ hiddenRoot, map });

  const byBlindId = {};
  const errors = [];
  for (const head of heads) {
    byBlindId[head.blindId] = { blindId: head.blindId, taskId: head.taskId, head: head.head, dir: blindDirFor(hiddenRoot, head.blindId), exported: false, redacted: [], grade: null, judges: {}, errors: [] };
  }

  // 1. Export each blind head (diff + tree), scrubbed. A leaked forbidden word is REDACTED out of
  //    diff.patch rather than thrown, so the head is de-identified and still graded; the words
  //    replaced are recorded on the entry.
  for (const head of heads) {
    const entry = byBlindId[head.blindId];
    try {
      const exported = exportBlindHead({ clone: head.clone, base: head.base, head: head.head, dest: entry.dir, git, forbiddenWords, onLeak: 'redact' });
      entry.exported = true;
      entry.redacted = (exported && exported.redacted) || [];
    } catch (error) {
      entry.errors.push(errorInfo('export', error));
      errors.push({ blindId: head.blindId, taskId: head.taskId, ...errorInfo('export', error) });
    }
  }

  // 2. Grade each exported head with the frozen hidden grader. A grader failure is recorded against
  //    its head and does not block the other heads, nor the judges (which read the diff, not the grade).
  for (const head of heads) {
    const entry = byBlindId[head.blindId];
    if (!entry.exported) continue;
    try {
      const bundle = readBundle(hiddenRoot, head.taskId);
      const grade = gradeHead({
        bundle,
        clone: head.clone,
        head: head.head,
        workDir: path.join(entry.dir, 'grade-work'),
        runTestFile,
        git,
        // Without these the scratch checkout has no `node_modules` (prepareCloneEnv is a no-op), the
        // hidden test file cannot load, and EVERY head grades unresolved:false — a silent all-fail.
        nodeBin,
        depsSourceRoot,
      });
      writeJson(path.join(entry.dir, 'grade.json'), grade);
      entry.grade = grade;
    } catch (error) {
      entry.errors.push(errorInfo('grade', error));
      errors.push({ blindId: head.blindId, taskId: head.taskId, ...errorInfo('grade', error) });
    }
  }

  // 3. One fresh review worker per judge per blind head; never a resume across heads. A judge
  //    failure for one head/session never stops the other judge or the other heads.
  for (const judge of judges) {
    for (const head of heads) {
      const entry = byBlindId[head.blindId];
      if (!entry.exported) continue;
      try {
        const result = await runJudge({ judge, head, entry, hiddenRoot, driver, timeoutMs: deps.judgeTimeoutMs });
        entry.judges[judge.role] = result;
        writeJson(path.join(entry.dir, `judge-${judge.role}.json`), result);
        if (result.invalid) {
          // An unparseable report is a recorded outcome (`{defects:[], invalid}`), not a thrown step —
          // but it still fails the run so the report surfaces it.
          const info = { stage: `judge:${judge.role}`, code: 'judge_report_invalid', message: result.invalid };
          entry.errors.push(info);
          errors.push({ blindId: head.blindId, taskId: entry.taskId, ...info });
        }
      } catch (error) {
        entry.errors.push(errorInfo(`judge:${judge.role}`, error));
        errors.push({ blindId: head.blindId, taskId: entry.taskId, ...errorInfo(`judge:${judge.role}`, error) });
      }
    }
  }

  return { ok: errors.length === 0, map, byBlindId, noHead, defects, errors };
}

module.exports = {
  ARM_CODES,
  defaultForbiddenWords,
  readRunRecords,
  resolveClone,
  invalidEntry,
  invalidEntries,
  infraDefectLines,
  gradeAll,
};
