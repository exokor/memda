'use strict';

// The render shard runner's second chance. After the shards settle, every spec FILE that
// had unquarantined failed cases is rerun ONCE, alone, in one extra shard. A file whose cases all
// pass on the rerun is FLAKY: ledgered in the machine store (same store and record shape as the
// unit runners' `rerunFailedFilesOnce`), printed loudly, and not a gate failure. A file that fails
// again is a real failure. Infrastructure failures (no readable run-summary.json, signal exit,
// reporter errors) and budget hits (INCONCLUSIVE) are never rerun.

const fs = require('node:fs');
const path = require('node:path');
const flakyLedgerLib = require('./flaky-ledger-lib');
const { isDeepStrictEqual } = require('node:util');
const { validatePlan, phaseObligationIdentity } = require('./test-plan-consumer');
const { buildPlan, projectFor } = require('./test-plan');

function currentPlanContext({ root, snapshot }) {
  return { root: fs.realpathSync(root), plan: buildPlan({ root, base: snapshot.base, mode: snapshot.mode,
    target: snapshot.target === 'HEAD' ? undefined : snapshot.target }) };
}

function validatePlanShape(plan) {
  const includes = { worktree: ['committed', 'staged', 'unstaged', 'untracked'], snapshot: ['exact-parent-to-snapshot'], outgoing: ['exact-endpoints'] };
  const snapshot = plan?.snapshot;
  // Canonical validation first -- version 1 (legacy) or 2 (phase-aware) plus the typed obligation
  // grammar -- then this module's own snapshot/inventory guard, which the consumer does not own.
  try {
    validatePlan(plan);
  } catch (error) {
    throw new Error(`persisted plan has invalid version/snapshot/inventory: ${error.message}`);
  }
  if (!snapshot || typeof snapshot.mode !== 'string' || !Object.hasOwn(includes, snapshot.mode)
      || !isDeepStrictEqual(snapshot.includes, includes[snapshot.mode]) || typeof snapshot.base !== 'string' || !snapshot.base
      || typeof snapshot.target !== 'string' || !(snapshot.target === 'HEAD' || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshot.target))) {
    throw new Error('persisted plan has invalid version/snapshot/inventory');
  }
  const rows = new Map();
  for (const row of plan.dispositions) {
    if (typeof row?.file !== 'string' || !row.file || row.file.startsWith('/') || row.file.includes('\\')
        || path.posix.normalize(row.file) !== row.file || row.file.split('/').includes('..')
        || row.project !== projectFor(row.file) || !['run', 'not-impacted', 'scheduled-broad-lane', 'deferred-full-release'].includes(row.disposition)
        || rows.has(row.file)) throw new Error('persisted plan has invalid/duplicate dispositions');
    rows.set(row.file, row.disposition);
  }
  return rows;
}

function snapshotIdentity(snapshot) {
  return { base: snapshot.base, target: snapshot.target, mode: snapshot.mode, includes: snapshot.includes };
}

function changeIdentities(changes) {
  return changes.map(row => JSON.stringify([row.status, row.from ?? null, row.to ?? null])).sort();
}

// Same env name and parse as the unit runners (run-test-suite.js / test-runner-adapter.js): ON unless '0'.
function rerunFailedOnceEnabled(env = process.env) {
  return env.CTM_TEST_RERUN_FAILED_ONCE !== '0';
}

// Honors CTM_TEST_FLAKY_LEDGER_PATH exactly like test-runner-adapter.js.
function resolveStorePath(projectRoot, env = process.env) {
  const fromEnv = env.CTM_TEST_FLAKY_LEDGER_PATH;
  return fromEnv ? path.resolve(projectRoot, fromEnv) : flakyLedgerLib.flakeStorePath({ env });
}

function truncate(text, max) {
  const s = String(text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// Group a shard's failed cases by file: Map<file, [{name, status, error}]>.
function groupFailuresByFile(failures) {
  const byFile = new Map();
  for (const f of failures || []) {
    if (typeof f?.file !== 'string' || !f.file) continue;
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push({ id: f.id, name: String(f.name), status: f.status, error: f.error || f.message || null });
  }
  return byFile;
}

// Files that may be rerun: from 'fail' shards whose failure is test failures only.
function collectRerunFiles(outcomes) {
  const firstAttempt = new Map();
  for (const o of outcomes) {
    if (!o.rerunnable) continue;
    for (const [file, cases] of o.failedByFile) firstAttempt.set(file, [...(firstAttempt.get(file) || []), ...cases]);
  }
  return firstAttempt;
}

// The render harness writes pair-health.json (next to the first failed case's output) when a
// spec file first fails. Returns the suffix for that file's rerun verdict line, '' when none exists.
function findPairHealth(roots, file) {
  const want = String(file).split(path.sep).join('/');
  const stack = roots.filter(Boolean).map(root => ({ dir: root, depth: 0 }));
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* expected: root absent or unreadable -> no evidence */ continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 4 && !(depth === 0 && entry.name === 'rerun')) stack.push({ dir: full, depth: depth + 1 }); continue; }
      if (entry.name !== 'pair-health.json') continue;
      try {
        const doc = JSON.parse(fs.readFileSync(full, 'utf8'));
        const rel = typeof doc.file === 'string' ? doc.file.split(path.sep).join('/') : '';
        if (rel && (rel === want || want.endsWith(`/${rel}`) || rel.endsWith(`/${want}`))) return doc;
      } catch { /* expected: partial/corrupt probe file is ignored */ }
    }
  }
  return null;
}

function pairHealthSuffix(roots, file) {
  const doc = findPairHealth(roots, file);
  if (!doc) return '';
  if (doc.fakeMemda?.alive !== true) return ` pair-health: fake-memda-dead@case ${doc.caseIndex}`;
  if (doc.ctm?.alive !== true) return ` pair-health: ctm-dead@case ${doc.caseIndex}`;
  return ' pair-health: ok';
}

function ledgerEvents(flaky, { concurrency = null, dispositions = new Map() } = {}) {
  const events = [];
  const at = new Date().toISOString();
  for (const { file, cases } of flaky) {
    for (const c of cases) {
      events.push({
        file, test: c.name, at, attempt: 1, concurrency, tier: 'render',
        disposition: dispositions.get(`packages/ctm/${file}`) ?? null,
        failureText: truncate(c.error || `${c.name} [${c.status}]`, 1000),
      });
    }
  }
  return events;
}

// Runs the single rerun shard and returns per-file verdicts. `runOne` executes the shard and returns
// { record, classified } -- the runner owns spawning, so this module stays free of process plumbing.
async function rerunFailedFilesOnce({ outcomes, runOne, projectRoot, planPath = null, concurrency = null, readPlanContext = currentPlanContext, env = process.env, write = (s) => process.stdout.write(s), writeErr = (s) => process.stderr.write(s) }) {
  if (!rerunFailedOnceEnabled(env)) return null;
  const firstAttempt = collectRerunFiles(outcomes);
  if (!firstAttempt.size) return null;
  const files = [...firstAttempt.keys()].sort();
  write(`[browser-selection] rerun 1/1: ${files.length} failed file(s) alone (CTM_TEST_RERUN_FAILED_ONCE=0 disables)\n`);
  const { record, classified } = await runOne(files);
  const rerunFailures = groupFailuresByFile(classified.failures);
  const verdicts = {};
  const rerunHealthRoots = [record?.outputDir];
  const originalHealthRoots = [...outcomes.map(o => o.outputDir || o.record?.outputDir), env.CTM_RENDER_OUTPUT_DIR];
  const healthSuffix = (file) => {
    const rerunHealth = pairHealthSuffix(rerunHealthRoots, file);
    const originalHealth = pairHealthSuffix(originalHealthRoots, file);
    return `${rerunHealth ? ` rerun${rerunHealth}` : ''}${originalHealth ? ` original${originalHealth}` : ''}`;
  };
  const flaky = [];
  const failedAgain = [];
  const originalRows = new Map(outcomes.flatMap(o => o.summary?.observedCases || []).map(row => [row.id, row]));
  const rerunSummary = classified.summary || {};
  const coverage = classified.coverage || rerunSummary.coverage || null;
  // Production classifier supplies an errors array; keep direct callers with an already validated
  // coverage object compatible while rejecting any explicit identity/count/schema error.
  const validAttribution = !!coverage && (!Array.isArray(coverage.errors) || coverage.errors.length === 0);
  const deadlineInterrupted = rerunSummary.runStatus === 'timedout' || rerunSummary.runStatus === 'interrupted';
  const inconclusive = [];
  for (const file of files) {
    const first = firstAttempt.get(file);
    const again = rerunFailures.get(file) || [];
    const rerunRows = (classified.summary?.observedCases || []).filter(row => row.file === file);
    const passed = new Map(rerunRows.filter(row => row.status === 'passed').map(row => [row.id, row]));
    const proven = coverage?.complete === true
      && (classified.verdict === 'pass' || (classified.verdict === 'fail' && classified.rerunnable))
      && first.every(row => passed.get(row.id)?.name === row.name)
      && rerunRows.every(row => row.status === 'passed' || (row.status === 'skipped' && originalRows.get(row.id)?.status === 'skipped'));
    if (validAttribution && again.length) {
      verdicts[file] = 'fail';
      const detail = again.map((c) => c.name).join('; ');
      failedAgain.push({ file, detail });
      write(`[browser-selection] VERDICT: FAIL (rerun: ${file} failed again: ${truncate(detail, 400)})${healthSuffix(file)}\n`);
    } else if (proven && !again.length) {
      verdicts[file] = 'flaky';
      flaky.push({ file, cases: first });
    } else if (deadlineInterrupted && validAttribution) {
      const why = classified.reason || rerunSummary.runStatus || `rerun ${classified.verdict}`;
      verdicts[file] = 'inconclusive';
      inconclusive.push({ file, detail: why });
      write(`[browser-selection] INCONCLUSIVE (rerun did not finish: ${truncate(why, 300)}): ${file} — first attempt: ${first.length} failed case(s): ${truncate(first.slice(0, 5).map((c) => c.name).join('; '), 300)}\n`);
    } else {
      const detail = classified.reason || 'rerun evidence did not validate original failed-case coverage';
      verdicts[file] = 'fail';
      failedAgain.push({ file, detail });
      write(`[browser-selection] VERDICT: FAIL (rerun evidence: ${file}: ${truncate(detail, 400)})\n`);
    }
  }
  const storePath = resolveStorePath(projectRoot, env);
  let appended = false;
  let evidenceError = null;
  const dispositions = new Map();
  let declaredPlan = null;
  let declaredDispositions = new Map();
  let planValidation = { complete: null, reason: 'current reach not checked: no recurring flake' };
  if (planPath) {
    try {
      declaredPlan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
      declaredDispositions = validatePlanShape(declaredPlan);
    } catch (error) { evidenceError = `persisted plan unavailable: ${error.message}`; }
  }
  if (flaky.length) {
    const recurring = flaky.some(row => row.cases.some(c => {
      const prior = flakyLedgerLib.checkRecurrence(storePath, `${row.file}::${c.name}`, { project: 'ctm' });
      return prior.count + 1 >= prior.threshold;
    }));
    if (recurring) {
      planValidation = { complete: false, reason: evidenceError || 'persisted-plan reach unknown: no plan' };
      if (declaredPlan && !evidenceError) {
        try {
          const root = fs.realpathSync(path.dirname(path.dirname(projectRoot)));
          const context = await readPlanContext({ root, snapshot: declaredPlan.snapshot });
          if (!context || fs.realpathSync(context.root) !== root) throw new Error('current plan root mismatch');
          const current = validatePlanShape(context.plan);
          if (!isDeepStrictEqual(snapshotIdentity(declaredPlan.snapshot), snapshotIdentity(context.plan.snapshot))
              || !isDeepStrictEqual(changeIdentities(declaredPlan.changes), changeIdentities(context.plan.changes))) {
            throw new Error('persisted/current snapshot or changes mismatch');
          }
          if (!isDeepStrictEqual(phaseObligationIdentity(declaredPlan), phaseObligationIdentity(context.plan))) {
            throw new Error('persisted/current phase obligation mismatch');
          }
          for (const { file } of flaky) {
            const key = `packages/ctm/${file}`;
            if (!current.has(key) || !declaredDispositions.has(key) || current.get(key) !== declaredDispositions.get(key)) {
              throw new Error(`persisted/current reach mismatch: ${file}`);
            }
          }
          for (const { file } of flaky) dispositions.set(`packages/ctm/${file}`, current.get(`packages/ctm/${file}`));
          planValidation = { complete: true, reason: 'recomputed current reach matches persisted plan' };
        } catch (error) { planValidation = { complete: false, reason: `persisted-plan reach unavailable: ${error.message}` }; }
      }
    }
    try {
      if (evidenceError) throw new Error(evidenceError);
      const records = flakyLedgerLib.buildLedgerRecords(ledgerEvents(flaky, { concurrency, dispositions }), { project: 'ctm', runId: `${process.pid}-render-rerun-${new Date().toISOString()}`, worktree: projectRoot })
        .map((r) => ({ ...r, source: 'render-shard-rerun' }));
      flakyLedgerLib.appendFlakeEvents(records, { storePath });
      appended = true;
    } catch (error) {
      evidenceError = error?.message || String(error);
      writeErr(`[browser-selection] FLAKY evidence NOT appended to ${storePath}: ${error?.message || String(error)}\n`);
    }
    for (const row of flaky) {
      const disposition = dispositions.get(`packages/ctm/${row.file}`) ?? null;
      let blocked = evidenceError;
      if (!blocked) {
        for (const c of row.cases) {
          const recurrence = flakyLedgerLib.checkRecurrence(storePath, `${row.file}::${c.name}`, { project: 'ctm' });
          if (!recurrence.block) continue;
          if (['not-impacted', 'scheduled-broad-lane', 'deferred-full-release'].includes(disposition)) {
            write(`[browser-selection] recurring ${recurrence.count} in ${recurrence.windowDays} d — not reached by this change: ${row.file} :: ${c.name}\n`);
          } else {
            blocked = disposition === 'run' ? recurrence.message : `recurrence ${recurrence.count} in ${recurrence.windowDays} d; ${planValidation.reason}: ${row.file} :: ${c.name}`;
            break;
          }
        }
      }
      if (blocked) {
        verdicts[row.file] = 'fail';
        failedAgain.push({ file: row.file, detail: blocked });
        write(`[browser-selection] VERDICT: FAIL (rerun evidence: ${row.file}: ${blocked})\n`);
      } else {
        write(`[browser-selection] FLAKY (rerun passed alone): ${row.file} — first attempt: ${row.cases.length} failed case(s): ${truncate(row.cases.slice(0, 5).map(c => c.name).join('; '), 300)}${healthSuffix(row.file)}\n`);
      }
    }
  }
  return { files, verdicts, storePath, appended, flaky, failedAgain, inconclusive, record,
    summary: { files, verdicts, storePath, appended, evidenceError, concurrency, planPath, planValidation,
      dispositions: Object.fromEntries(files.map(file => [file, dispositions.get(`packages/ctm/${file}`) ?? null])) } };
}

module.exports = { rerunFailedOnceEnabled, resolveStorePath, groupFailuresByFile, collectRerunFiles, rerunFailedFilesOnce, pairHealthSuffix };
