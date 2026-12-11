'use strict';
// merge-first admission's
// COMBINATION test pass, split out of `merge-first.js` (its 1500-line cap) when land-first met the
// the landing-queue program's land-first. `merge-first.js` re-exports
// every name here, so callers and tests keep reaching them through it.
//
// Design rule: land first, test after — under `LAND_FIRST` (default on) the
// admission does not run this pass — the verifier tests the tip after it lands. `LAND_MERGE_FIRST_TESTS=1`
// forces it back on; `LAND_FIRST=0` restores the default.

const fs = require('fs');
const path = require('path');
const queue = require('./queue');
const train = require('./train');
const gate = require('./gate');
const failureIdentity = require('./failure-identity');
const landFirst = require('./land-first');
const { boolFlag } = require('../env-flags');

// --- The COMBINATION test pass --------------------------------------------------------------

// On in source (`!== '0'`), read per
// call — the same shape as every sibling `LAND_*` switch in this file. `LAND_MERGE_FIRST_TESTS=0`
// restores the lint-only admission (its golden behavior).
//
// Land first, test after: under
// `LAND_FIRST` (default on) the admission does NOT test the combination — the verifier tests the tip
// after it lands — so the default follows `!landFirstEnabled()`. `LAND_MERGE_FIRST_TESTS=1` still forces
// the pass; `LAND_FIRST=0` restores the default-on admission tests.
function testsEnabled() {
  return boolFlag('LAND_MERGE_FIRST_TESTS', !landFirst.landFirstEnabled());
}

// The run's own identity. The admission's test pass is a synthetic run exactly like the verifier's
// (`verify-<target>-<tip12>`), never a member's own, so `gates.log`, the execution record and the
// verdict store can still tell "a gate ran FOR this job" apart from "the admission gated the
// combination": a member admitted merge-first still has no gate row of its own.
function admitTestsJobId(jobId) {
  return `admit-tests-${jobId}`;
}

// The compact `tests` block the admission rows carry, or `null` when no test pass ran at all (the
// flag off, or a train with nothing new to test) — an absent field is never a row of zeros.
function testsRow(tests) {
  if (!tests || tests.ran !== true) return null;
  return { verdict: tests.verdict, seconds: tests.seconds, cached: tests.cached, executed: tests.executed };
}

// The one skip. A ONE-member train that IS the member's own tip (its base is an ancestor, so the merge
// is a fast-forward) is the very tree the member's own commit gate proved: there is no combination to
// test. That case is normally routed away from admission entirely by `deps.fastPathApplies` — which is
// what lets `runJobInner` land it PROVEN with no gate at all — and the check is kept here so a caller
// that injects no fast path still never pays a gate for a tree that was already proven.
function combinationToTest(builtTrain, inTrain) {
  return !(inTrain.length === 1 && builtTrain.train === inTrain[0].job.tip);
}

/**
 * The SAME landing gate the gate-first path runs — `config.gates`,
 * through `gate.runGate`, never a command invented here — executed on the TRAIN commit before it is
 * admitted. The test cache is ON (nothing here passes `--no-cache`), so a test whose content-addressed
 * input digest has a cached PASS is served and only what changed runs.
 *
 * `commit` is the commit that would land (`builtTrain.train`, refreshed when the refresh pass remade it),
 * `built` the train it belongs to (its base/tree are what the gate records and lints), and `deps` the
 * runner's own telemetry seam, so a gate that writes a `--selection-out` record contributes its cache
 * counts (`cached`/`executed`) to the admission row.
 *
 * @returns {Promise<{ran: boolean, verdict: 'PASS'|'FAIL'|'INCONCLUSIVE', failures: object[],
 *                    seconds: number, logPath: string|null, cached: number|null, executed: number|null,
 *                    reason: string|null}>} `failures` are the failure IDENTITIES of kind `test` the
 *          run's own log names (`failure-identity` reads them exactly as it reads a lint identity), and
 *          `verdict` is INCONCLUSIVE — never FAIL — when the run judged nothing (a stop, a timeout, a
 *          host/infra exit 3, or a gate that could not be run at all).
 */
async function mergedTreeTests({ workdir, config, root, jobId, commit, trainsRoot, signal, token = null, built = null, deps = {} }) {
  const id = admitTestsJobId(jobId);
  const logFile = path.join(queue.ensureLogsDir(root), `${id}.log`);
  // The byte-window rule, applied here: a log file is appended to once per attempt, so only THIS run's bytes
  // are this run's evidence (an earlier attempt's FAIL block must never become this run's identities).
  const startOffset = await logSizeOrZero(logFile);
  const started = Date.now();
  const elapsed = () => Number(((Date.now() - started) / 1000).toFixed(3));
  let result;
  try {
    result = await gate.runGate({
      cwd: workdir,
      dir: train.trainDirFor(trainsRoot, id),
      config,
      job: { id, tip: commit, branch: config.target, title: `admission tests: ${jobId}` },
      built: built || { kind: 'train', base: null, tree: null, train: commit, conflicts: [] },
      token,
      root,
      logFile,
      sourceDir: workdir,
      trainId: id,
      memberIds: [],
      signal,
    });
  } catch (error) {
    /* REPORT: a gate that could not be run at all (worktree, spawn, cleanup) judged no test — the run
       is INCONCLUSIVE, so every member is gated for real rather than landed on evidence nobody produced */
    return { ran: true, verdict: 'INCONCLUSIVE', failures: [], seconds: elapsed(), logPath: logFile, cached: null, executed: null, reason: (error && error.code) || 'tests_error' };
  }
  const telemetry = typeof deps.gateSelectionTelemetry === 'function' ? deps.gateSelectionTelemetry(result.selection) : null;
  const counts = {
    cached: telemetry && Number.isFinite(telemetry.cached) ? telemetry.cached : null,
    executed: telemetry && Number.isFinite(telemetry.executed) ? telemetry.executed : null,
  };
  const reason = result.reason || null;
  if (result.verdict === 'PASS') {
    return { ran: true, verdict: 'PASS', failures: [], seconds: elapsed(), logPath: result.logPath || logFile, ...counts, reason: null };
  }
  // Only `gate_failed` is a verdict about the code: `gate_stopped` (the operator's stop), a timeout, a
  // spawn failure, exit 3 and a dirtied tree all judge no test, and nobody is blamed for those.
  if (result.verdict === null || reason !== 'gate_failed') {
    return { ran: true, verdict: 'INCONCLUSIVE', failures: [], seconds: elapsed(), logPath: result.logPath || logFile, ...counts, reason: result.verdict === null ? 'gate_stopped' : (reason || 'gate_inconclusive') };
  }
  const logPath = result.logPath || logFile;
  const logText = await readLogText(logPath, { fromByte: logPath === logFile ? startOffset : 0 });
  const failures = failureIdentity.identitiesFromLog(logText, { root: workdir }).identities.filter((identity) => identity.kind === 'test');
  return { ran: true, verdict: 'FAIL', failures, seconds: elapsed(), logPath, ...counts, reason };
}

// The byte length of the run's log BEFORE the run starts — 0 when the file does not
// exist yet (the gate creates it) or cannot be measured, because then this run's bytes are the whole
// file. Never throws: an unmeasurable log is an offset of 0, which is exactly today's behaviour.
async function logSizeOrZero(logFile) {
  try {
    return (await fs.promises.stat(logFile)).size;
  } catch (error) {
    /* REPORT: no log yet — nothing of an earlier run is in it, so this run's bytes start at 0 */
    return 0;
  }
}

// The FAIL identity list is read from the gate's own log; an unreadable log is an empty one (the row
// then says "no identity", which is what the log earned), never a throw.
// `fromByte` skips the bytes an EARLIER run left in the same file, so a re-verified
// tip is judged on what its own run printed — the 42 MB `verify-main.log` observed in practice, where one run's own
// segment held 1 real red against 7 in the whole file. `fromByte: 0` is byte-for-byte today's read.
async function readLogText(logPath, { fromByte = 0 } = {}) {
  try {
    const offset = Number.isFinite(fromByte) && fromByte > 0 ? Math.floor(fromByte) : 0;
    if (offset === 0) return await fs.promises.readFile(logPath, 'utf8');
    const chunks = [];
    // `start` past EOF is an empty read, and the bytes are joined BEFORE decoding, so a multi-byte
    // character split across two chunks is never mangled.
    for await (const chunk of fs.createReadStream(logPath, { start: offset })) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    /* REPORT: the verifier's log is unreadable — the row carries no identity rather than a guess */
    return '';
  }
}

// Retry bound for `lint_inconclusive` requeues: after this many, the member is gated.
// Lives here (not in merge-first.js) only because merge-first.js is at its 1500-line cap.
const INCONCLUSIVE_LIMIT = 2;
function lintInconclusiveCount(job) {
  return (job && Number.isInteger(job.lintInconclusive) && job.lintInconclusive > 0) ? job.lintInconclusive : 0;
}
function inconclusiveExhausted(job) {
  return lintInconclusiveCount(job) >= INCONCLUSIVE_LIMIT;
}

module.exports = {
  INCONCLUSIVE_LIMIT,
  lintInconclusiveCount,
  inconclusiveExhausted,
  testsEnabled,
  admitTestsJobId,
  testsRow,
  combinationToTest,
  mergedTreeTests,
  logSizeOrZero,
  readLogText,
};
