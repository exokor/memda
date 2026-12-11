#!/usr/bin/env node
'use strict';

// Same-run resume for the nightly Node gate. A release-mode gate phase that hit an
// admission expiry leaves a truthful PARTIAL receipt of the files it completed
// (tools/test-process-launcher.js). Nothing reused it: the nightly never retried the
// Node gate, `--no-cache` disables the result cache, and a cached attempt is
// `CACHED` -- which release mode refuses (tools/task-verdict.js). This module is the
// ONE reuse seam: given a prior receipt and the CURRENT requested inventory, it
// decides which rows may be carried over verbatim and which files must run.
//
// The contract (hard invariants):
//   * REUSE ONLY from a prior receipt matching on ALL of: same source tree, release
//     mode with single-attempt/no-cache rows, the same suite/lane, the same plan
//     binding, and the SAME requested file inventory.
//   * A reused PASS/SKIPPED/FAIL row keeps its ORIGINAL attempt records and gets
//     explicit provenance (`resumedFrom`). It is never relabelled CACHED.
//   * A prior FAIL row is carried as FAIL and never re-executed.
//   * Rows that never started, ended INCONCLUSIVE, or were infra-aborted run.
//   * On ANY mismatch, unreadable, or invalid evidence, reuse NOTHING and run
//     everything (fail-closed).
//
// The module never writes to the prior run: it reads the prior receipt and the
// sibling started.json the gate wrote next to it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validateTestResult, createTestResult, writeTestResultAtomic } = require('./test-result-schema');
const { digestFiles } = require('./test-process-launcher');
const { loadExecutionPlan, requiredPlanFiles, requiredPhases, phaseObligationIdentity } = require('./test-plan-consumer');

// Terminal row verdicts whose evidence a resume may carry forward. CACHED is
// deliberately absent: a cache hit is not release evidence, and INCONCLUSIVE /
// never-started work must be executed, not banked.
const REUSABLE_VERDICTS = Object.freeze(['PASS', 'FAIL', 'SKIPPED']);
const REUSABLE = new Set(REUSABLE_VERDICTS);
const TREE_RE = /^[a-f0-9]{40}$/;

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// The prior invocation directory owns the receipt: the gate stores a phase receipt
// at `<invocationDir>/artifacts/run-*/result.json` and writes `<invocationDir>/started.json`
// (tools/test-gate-coverage.js#startGateInvocation) with the requested inventory.
// The resolved receipt path is walked upward to the nearest ancestor holding a
// started.json (bounded), so a nested run directory is handled without hardcoding
// the wrapper's own mkdtemp prefix.
function priorInvocationDir(receiptPath, fsImpl = fs) {
  const start = path.dirname(path.resolve(receiptPath));
  let cursor = start;
  for (let depth = 0; depth < 4; depth += 1) {
    if (fsImpl.existsSync(path.join(cursor, 'started.json'))) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return start;
}

function readPriorEvidence(receiptPath, fsImpl) {
  let receipt;
  let started;
  let bytes;
  try {
    const lstat = fsImpl.lstatSync(receiptPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return { ok: false, reason: 'prior receipt is not a regular file' };
    bytes = fsImpl.readFileSync(receiptPath);
    receipt = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { ok: false, reason: 'prior receipt is unreadable' };
  }
  if (!validateTestResult(receipt).ok) return { ok: false, reason: 'prior receipt is not a valid test result' };
  try {
    const startedPath = path.join(priorInvocationDir(receiptPath, fsImpl), 'started.json');
    const startedStat = fsImpl.lstatSync(startedPath);
    if (startedStat.isSymbolicLink() || !startedStat.isFile()) return { ok: false, reason: 'prior start record is not a regular file' };
    started = JSON.parse(fsImpl.readFileSync(startedPath, 'utf8'));
  } catch {
    return { ok: false, reason: 'prior start record is unreadable' };
  }
  if (!started || typeof started !== 'object' || !Array.isArray(started.requestedFiles)
      || started.requestedFiles.some((file) => typeof file !== 'string' || file.length === 0)) {
    return { ok: false, reason: 'prior start record is invalid' };
  }
  return { ok: true, receipt, started, sha256: sha256(bytes), receiptPath: path.resolve(receiptPath) };
}

// Absolute identity of one current requested file entry. A bundle entry has no
// single identity, so a bundled inventory is never resumable (fail-closed).
function absoluteIdentity(file, projectRoot) {
  if (typeof file !== 'string' || file.length === 0) return null;
  return path.resolve(projectRoot, file);
}

function currentInventory(requestedFiles, projectRoot) {
  const identities = new Set();
  for (const file of requestedFiles) {
    if (file && typeof file === 'object' && file.bundle) return { ok: false, reason: 'bundled inventory is not resumable' };
    const identity = absoluteIdentity(file, projectRoot);
    if (identity === null) return { ok: false, reason: 'requested inventory is not resumable' };
    if (identities.has(identity)) return { ok: false, reason: 'requested inventory is not resumable' };
    identities.add(identity);
  }
  return { ok: true, identities };
}

function priorInventory(started, repoRoot) {
  const identities = new Set();
  for (const file of started.requestedFiles) {
    if (typeof file !== 'string' || file.includes('\\') || path.posix.isAbsolute(file)) return { ok: false, reason: 'prior inventory is not resumable' };
    const identity = path.resolve(repoRoot, ...file.split('/'));
    if (identities.has(identity)) return { ok: false, reason: 'prior inventory is not resumable' };
    identities.add(identity);
  }
  return { ok: true, identities };
}

function sameSet(left, right) {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

// Plan binding across invocations. The gate persists its execution plan at a
// PER-INVOCATION path -- tools/test-gate.sh: PLAN_PERSISTED_FILE="$results_dir/plan-${GATE_STARTED_AT_MS}-$$.json"
// -- so `receipt.planPath !== resolvedPlanPath` refuses EVERY real resume. The plan's own
// bytes are not stable either (the plan records plannerMs / graph cache facts), so bind on
// the plan's STABLE IDENTITY instead: one canonical digest over the plan's version and its
// own required node-file inventory and required phases, each order-normalized. Fail-closed:
// an unreadable or unloadable plan has no identity, and a null identity matches nothing.
function planIdentityDigest(planPath) {
  if (typeof planPath !== 'string' || planPath.length === 0) return null;
  try {
    const plan = loadExecutionPlan(planPath);
    const files = [...requiredPlanFiles(plan)].sort();
    const phases = [...requiredPhases(plan)].sort();
    // The typed obligation identity is included so an obligation drift that left the file
    // set unchanged is still a different plan.
    const obligations = phaseObligationIdentity(plan);
    return sha256(JSON.stringify({ version: plan.version, files, phases, obligations }));
  } catch {
    return null; // expected: no readable plan means no identity, so no row is reused
  }
}

// The plan identity a PRIOR receipt is bound to: its own recorded identity when it has one,
// else the identity of the plan file it names (durable under <root>/tests/.results). Either
// way it is compared as content, never as a path.
function priorPlanIdentity(receipt) {
  if (receipt && typeof receipt.planIdentity === 'string' && receipt.planIdentity.length > 0) return receipt.planIdentity;
  const named = receipt ? receipt.planPath : null;
  return planIdentityDigest(named);
}

// The prior run must be release-shaped: every reuse candidate ran exactly once
// (no diagnostic rerun) and produced a native verdict (no cache hit). Attempt
// records themselves are preserved verbatim.
function rowIsReleaseNative(row) {
  if (!Array.isArray(row.attempts) || row.attempts.length !== 1) return false;
  if (row.cached === true) return false;
  if (row.cacheDecision === 'hit') return false;
  return true;
}

function planResume({
  priorReceiptPath,
  requestedFiles,
  projectRoot,
  repoRoot,
  tree,
  lane,
  planPath = null,
  // `mode` is the phase's actual GRADING mode (quarantine FAIL, all-SKIPPED
  // FAIL, attemptsFor); `resumeMode` is the resume-ONLY release signal. They are
  // now SEPARATE requirements: the release-SHAPE check reads `resumeMode ?? mode`, while
  // the grading-mode binding below compares against `mode` alone. A gated root phase is
  // release-shaped (resumeMode 'release') yet GRADES in 'development'.
  mode,
  resumeMode,
  noCache,
  fsImpl = fs,
} = {}) {
  const refuse = (reason) => ({ applied: false, reason, reuseRows: [], runIndices: requestedFiles.map((_, index) => index) });
  if (typeof priorReceiptPath !== 'string' || priorReceiptPath.length === 0) return refuse('no prior receipt');
  // Only the release/no-cache invocation shape the reuse contract is written for
  // may resume. Development runs keep their current behaviour untouched.
  const releaseShape = resumeMode ?? mode;
  if (releaseShape !== 'release') return refuse('resume requires release mode');
  if (noCache !== true) return refuse('resume requires --no-cache');
  if (typeof tree !== 'string' || !TREE_RE.test(tree)) return refuse('current tree is unknown');
  if (typeof lane !== 'string' || lane.length === 0) return refuse('current lane is unknown');
  const read = readPriorEvidence(priorReceiptPath, fsImpl);
  if (!read.ok) return refuse(read.reason);
  const { receipt, started } = read;
  // A reusable row must have been produced under the SAME grading mode as
  // THIS run. Fail closed: a prior receipt that records no grading mode (or a non-string
  // one) is never reused, however release-shaped it looks.
  if (typeof receipt.gradingMode !== 'string' || receipt.gradingMode !== mode) return refuse('prior grading mode differs');
  if (receipt.tree !== tree) return refuse('prior tree differs');
  if (receipt.lane !== lane) return refuse('prior lane differs');
  // Bind on the plan's CONTENT, not its per-invocation path. When either side has a
  // plan identity both must agree; when neither can be identified (an older receipt and an
  // unreadable plan) the stricter path comparison below still refuses anything that differs --
  // including the per-invocation path, which is the fail-closed direction.
  const currentPlanIdentity = planIdentityDigest(planPath);
  const carriedPlanIdentity = priorPlanIdentity(receipt);
  if (currentPlanIdentity !== null && carriedPlanIdentity !== null) {
    if (currentPlanIdentity !== carriedPlanIdentity) return refuse('prior plan content differs');
  } else {
    const priorPlan = receipt.planPath === undefined ? null : receipt.planPath;
    if (priorPlan !== (planPath === undefined ? null : planPath)) return refuse('prior plan binding differs');
  }
  const current = currentInventory(requestedFiles, projectRoot);
  if (!current.ok) return refuse(current.reason);
  const prior = priorInventory(started, repoRoot);
  if (!prior.ok) return refuse(prior.reason);
  if (!sameSet(current.identities, prior.identities)) return refuse('prior requested inventory differs');

  // Every prior row must name a requested file; anything else is tampered or stale.
  const rowsByFile = new Map();
  for (const row of receipt.tests) {
    const identity = absoluteIdentity(row.file, projectRoot);
    if (identity === null || !current.identities.has(identity)) return refuse('prior receipt row is outside the requested inventory');
    if (rowsByFile.has(identity)) return refuse('prior receipt repeats a file');
    rowsByFile.set(identity, row);
  }

  const provenance = {
    receiptPath: read.receiptPath,
    receiptSha256: read.sha256,
    tree: receipt.tree,
    lane: receipt.lane,
  };
  const reuseRows = [];
  const reusedIdentities = new Set();
  for (const row of receipt.tests) {
    if (!REUSABLE.has(row.verdict)) continue;
    if (!rowIsReleaseNative(row)) return refuse('prior receipt was not produced in release/no-cache mode');
    const identity = absoluteIdentity(row.file, projectRoot);
    // A row already carried by an EARLIER attempt keeps its own original provenance: the
    // evidence still comes from the receipt it was first banked from, and a third attempt's
    // provenance must never nest inside it or be recorded twice.
    reuseRows.push({ ...row, resumedFrom: row.resumedFrom && typeof row.resumedFrom === 'object' ? row.resumedFrom : { ...provenance } });
    reusedIdentities.add(identity);
  }

  const runIndices = [];
  requestedFiles.forEach((file, index) => {
    if (!reusedIdentities.has(absoluteIdentity(file, projectRoot))) runIndices.push(index);
  });

  return {
    applied: true,
    reason: `reused ${reuseRows.length} of ${requestedFiles.length} file(s)`,
    reuseRows,
    reusedIdentities,
    runIndices,
    provenance,
  };
}

// Carry the reused rows into the run result with the ORIGINAL attempt records and
// rebuild the per-file phase projection. The caller recomputes the suite verdict
// from final per-file verdicts afterwards (so a carried FAIL can never be
// laundered away, and a carried PASS never turns a red remainder green).
function mergeResumeRows(result, reuseRows) {
  if (!reuseRows.length) return result;
  result.tests = [...reuseRows, ...result.tests];
  result.phases = result.tests.map((row) => ({
    id: row.file,
    startedAt: row.attempts[0].startedAt,
    finishedAt: row.attempts.at(-1).finishedAt,
    durationMs: row.attempts.reduce((sum, attempt) => sum + (attempt.durationMs || 0), 0),
    verdict: row.verdict,
  }));
  return result;
}

// Repeated displacement must converge. The launcher writes a truthful PARTIAL
// receipt to its resultPath on an admission primary and attaches it to the rethrown error
// (tools/test-process-launcher.js: `Object.defineProperty(error, 'receipt'|'resultPath')`). On a
// RESUMED run that partial holds only THIS attempt's rows, so without this a third attempt would
// reuse only the second attempt's work and lose the first's. Merge the carried rows into that
// partial in place, keep the launcher's own verdict rule (a recorded FAIL keeps the suite FAIL),
// re-validate and rewrite it atomically, then let the caller rethrow the SAME error -- so the
// exit-code mapping (tools/test-slot-broker.js#failurePrimaryExitCode) is unchanged.
//
// `error.receipt` is installed as a NON-configurable data property, so it can never be replaced:
// the merge mutates the very object `error.receipt` already points at. Everything here is
// defensive -- a hostile/absent/frozen receipt or a failing write leaves the ORIGINAL error
// untouched rather than replacing it with a TypeError.
function carryIntoPartialReceipt({ reuseRows, error, outputPath, fsImpl = fs, gradingMode = null }) {
  const hasRows = Array.isArray(reuseRows) && reuseRows.length > 0;
  // The launcher writes the partial receipt BEFORE the runner sees it, so its
  // grading mode must be stamped here even on a FIRST interruption (no rows to carry yet).
  // A call that neither carries rows nor names a grading mode stays the exact no-op it was.
  if (!hasRows && typeof gradingMode !== 'string') return null;
  const isError = error !== null && typeof error === 'object';
  let resultPath = null;
  if (isError) {
    try {
      if (typeof error.resultPath === 'string' && error.resultPath.length > 0) resultPath = error.resultPath;
    } catch { /* expected: a hostile accessor names no receipt path */ }
  }
  if (resultPath === null && typeof outputPath === 'string' && outputPath.length > 0) resultPath = outputPath;

  // Prefer the object the launcher attached (no re-read), then the path it named, then outputPath.
  const candidates = [];
  if (isError) {
    try {
      if (error.receipt && typeof error.receipt === 'object') candidates.push(error.receipt);
    } catch { /* expected: a hostile accessor contributes no partial receipt */ }
  }
  if (resultPath !== null) candidates.push(resultPath);
  let partial = null;
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      try {
        const lstat = fsImpl.lstatSync(candidate);
        if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
        const parsed = JSON.parse(fsImpl.readFileSync(candidate, 'utf8'));
        if (validateTestResult(parsed).ok) { partial = parsed; break; }
      } catch { /* expected: an unreadable partial receipt is not evidence */ }
      continue;
    }
    if (validateTestResult(candidate).ok) { partial = candidate; break; }
  }
  if (partial === null || resultPath === null) return null;
  if (!Array.isArray(partial.tests)) return null;

  if (hasRows) mergeResumeRows(partial, reuseRows);
  // Bind the durable partial to the grading mode that produced it, so a later
  // attempt's planResume can require the SAME grading mode.
  if (typeof gradingMode === 'string') partial.gradingMode = gradingMode;
  // The launcher's own rule, re-applied to the merged rows: a genuine FAIL row keeps the suite
  // red. Never escalates an INCONCLUSIVE to a verdict of its own, and never fabricates a green.
  if (partial.tests.some((row) => row?.verdict === 'FAIL')) partial.verdict = 'FAIL';
  if (!validateTestResult(partial).ok) return null;
  try {
    writeTestResultAtomic(partial, resultPath);
  } catch {
    return null; // expected: a failed rewrite leaves the launcher's own partial (and the primary) intact
  }
  if (isError) {
    try {
      if (!Object.hasOwn(error, 'receipt')) Object.defineProperty(error, 'receipt', { value: partial });
    } catch { /* expected: a frozen/hostile error keeps its own attached receipt */ }
  }
  // A call with no carried rows changes nothing a caller observes (it still returns null),
  // even though it stamped the grading mode onto the durable partial above.
  return hasRows ? partial : null;
}

// The whole inventory was already completed: no launcher run is needed, so the
// receipt is assembled here from the carried rows alone. Still one receipt that
// covers the full inventory, so reconciliation is unchanged.
function buildResumedResult({ reuseRows, tree, lane, planPath = null, planIdentity = null, gradingMode = null, projectRoot, files, now = () => new Date().toISOString() }) {
  const absoluteFiles = files.map((file) => path.resolve(projectRoot, file));
  const startedAt = reuseRows.map((row) => row.attempts[0].startedAt).filter(Boolean).sort()[0];
  const finishedAt = reuseRows.map((row) => row.attempts.at(-1).finishedAt).filter(Boolean).sort().at(-1);
  const phases = reuseRows.map((row) => ({
    id: row.file,
    startedAt: row.attempts[0].startedAt,
    finishedAt: row.attempts.at(-1).finishedAt,
    durationMs: row.attempts.reduce((sum, attempt) => sum + (attempt.durationMs || 0), 0),
    verdict: row.verdict,
  }));
  const result = createTestResult({
    tree,
    artifactDigest: digestFiles(absoluteFiles),
    lane,
    phases,
    tests: [...reuseRows],
    skips: [],
    flaky: [],
    quarantined: [],
    resources: { leases: [] },
    startedAt: startedAt || now(),
    finishedAt: finishedAt || now(),
    verdict: 'PASS',
    planPath,
  });
  // `createTestResult` keeps only the schema's own keys, so the plan identity is
  // attached AFTER construction (it is an additive, self-validating field: validateTestResult
  // requires every RESULT_KEYS entry and ignores the rest).
  if (planIdentity !== null) result.planIdentity = planIdentity;
  // The grading mode this receipt was produced under, so a later attempt can
  // bind to it (additive, like planIdentity -- validateTestResult ignores the extra key).
  if (gradingMode !== null) result.gradingMode = gradingMode;
  return result;
}

module.exports = {
  REUSABLE_VERDICTS,
  planResume,
  mergeResumeRows,
  buildResumedResult,
  carryIntoPartialReceipt,
  planIdentityDigest,
  priorInvocationDir,
};
