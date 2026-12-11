// @a4-section test-process-launcher/suite-helpers -- moved verbatim from ../test-process-launcher.js (V lines 1268-1604) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let execFile, isLogicalAdmissionError;
srv.$mirrors({
  execFile: (v) => { execFile = v; }, isLogicalAdmissionError: (v) => { isLogicalAdmissionError = v; },
});
// @a4-prelude-end

// ---------------------------------------------------------------------------
// The suite's own successful-loan release is a SECOND cleanup authority, separate
// from the logical-owner finalization callback. When that release proves
// unverified -- refused, thrown or unreadable -- the suite records STICKY cleanup
// uncertainty, cancels its own queued/running siblings through the EXISTING abort
// controller, and reports the fixed safe evidence below. It never manufactures an
// assertion failure, never claims cache/streak credit, and never replaces a genuine
// operation primary.
// ---------------------------------------------------------------------------
const SUITE_RELEASE_CLEANUP_UNVERIFIED_REASON = 'suite requested-release cleanup unverified';

// The ONE fixed, per-caller typed code for "the scheduler's own
// successful-loan cleanup is unverified". It carries no raw secondary value.
const SUITE_RELEASE_CLEANUP_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';

// The ONE fixed, typed cleanup-abort reason a suite hands to its own abort
// controller. A frozen plain-data value: compared by IDENTITY via `AbortSignal.reason`
// to decide whether a rejection at an actual admission was caused by THIS suite's own
// cleanup cancellation, never serialized, and never carrying raw cleanup evidence.
let SUITE_RELEASE_CLEANUP_ABORT_REASON; srv.$step(() => { (SUITE_RELEASE_CLEANUP_ABORT_REASON = Object.freeze({
  code: SUITE_RELEASE_CLEANUP_CODE,
  message: 'logical reservation cleanup is unverified',
})); }, 'const');

function suiteReleaseCleanupEvidence() {
  return { code: SUITE_RELEASE_CLEANUP_CODE, message: 'logical reservation cleanup is unverified', details: null };
}

// The ONE positive release-recovery proof. Every field is read ONCE inside one
// containment, and a thenable is rejected WITHOUT ever calling, awaiting or
// assimilating its `then`. Exactly a literal `{ ok: true, pending: [] }` verifies the
// collection; undefined, null, false, a bare object, a non-boolean `ok`, a
// still-pending array, a thenable or a throw is UNKNOWN and stays sticky, so a LATER
// healthy projection can never heal it.
function isVerifiedReleaseProof(proof) {
  if (!proof || (typeof proof !== 'object' && typeof proof !== 'function')) return false;
  try {
    // A thenable is NEVER a synchronous proof: read the potential `then`
    // ONCE inside this containment and never CALL, await or assimilate it, so a proof
    // carrying superficially healthy `ok`/`pending` fields beside a `then` can never be
    // granted the boundary. An unreadable `then` getter is UNKNOWN, never inferred
    // success.
    const thenValue = proof.then;
    if (typeof thenValue === 'function') return false;
    if (proof.ok !== true) return false;
    const pending = proof.pending;
    return Array.isArray(pending) && pending.length === 0;
  } catch {
    return false; // expected: an unreadable proof is uncertainty, never inferred success
  }
}

// True iff THIS suite's own cleanup abort really reached the signal it handed to an
// admission. A CALLER cancellation aborts the same controller with the caller's own
// reason, so it is deliberately never mistaken for the suite's cleanup abort.
function suiteCleanupAbortMatches(signal, cleanupAbortContext) {
  if (!cleanupAbortContext) return false;
  try {
    return signal?.aborted === true && signal.reason === cleanupAbortContext.reason;
  } catch {
    return false; // expected: an unreadable signal proves nothing
  }
}

// The standard cancellation error a queued acquisition receives when THIS suite's own
// abort reaches it. Mirrors tools/lint-then-test.js's contained predicate (that file
// is not edited here): the property READS stay inside this one boundary, so a hostile
// or unreadable `name`/`code` getter can never escape and replace a genuine rejection.
function isStandardAbortError(error) {
  if (!error || typeof error !== 'object') return false;
  try {
    return error.name === 'AbortError' || error.code === 'ABORT_ERR';
  } catch {
    return false; // expected: a classification this predicate cannot read is not proof
  }
}

// ONLY a standard cancellation observed at an ACTUAL scheduler
// admission, while THIS suite's cleanup reason is the one on the signal, may ever be
// recorded as this suite's own derived cancellation. A body error merely NAMED
// AbortError is a genuine primary.
function isSuiteCleanupCancellation(error, signal, cleanupAbortContext) {
  if (!error || typeof error !== 'object') return false;
  return suiteCleanupAbortMatches(signal, cleanupAbortContext) && isStandardAbortError(error);
}

// True iff this exact value was already recorded as this suite's own admission
// cancellation. `WeakSet#has` never throws for a non-object receiver value.
function isOwnedSuiteCancellation(error, cleanupAbortContext) {
  if (!cleanupAbortContext || !error || typeof error !== 'object') return false;
  try {
    return cleanupAbortContext.cancelledAdmissions.has(error);
  } catch {
    return false;
  }
}

// The abort check an internal attempt path applies BEFORE it enqueues a retry.
function suiteCleanupOriginAborted(options) {
  return suiteCleanupAbortMatches(options?.signal, options?.cleanupAbortContext);
}

// A row whose every executed attempt was canceled by THIS suite's own cleanup abort.
// Such a row owns no independent failure of its own: it belongs in `startedIncomplete`
// (or nowhere at all when it never started), never in the adjudicated FAIL set.
function isCleanupCanceledOnlyRow(row, cleanupAbortContext) {
  if (!cleanupAbortContext) return false;
  let attempts;
  try {
    attempts = Array.isArray(row?.attempts) ? row.attempts : [];
  } catch {
    return false; // expected: an unreadable row projection is never treated as canceled
  }
  if (!attempts.length) return false;
  try {
    return attempts.every((attempt) => cleanupAbortContext.cancelledAttempts.has(attempt));
  } catch {
    return false;
  }
}

function lastAttemptCancelled(row) {
  try {
    const attempts = Array.isArray(row?.attempts) ? row.attempts : [];
    return attempts.length > 0 && attempts.at(-1).cancelled === true;
  } catch {
    return false;
  }
}

// Transitive settle-all for a nested fan-in. EVERY task is joined before
// the caller may observe a rejection, the chronological FIRST GENUINE rejection is
// captured explicitly (`found` + `value`, never by truthiness), and an optional
// internal observer is notified the INSTANT that first rejection exists -- so the
// suite's own cleanup cancellation can still reach queued/running siblings BEFORE the
// join completes (settle-all must never delay cancellation), while a failure in the
// observer itself can never replace the rejection it reports. A rejection this
// suite's own cleanup cancellation owns (`isDerivativeRejection`) is joined like any
// other but is never a genuine primary, so a fan-in whose only rejections are
// derivative resolves instead of manufacturing a failure.
async function settleAllFanIn(tasks, onFirstRejection, isDerivativeRejection) {
  let found = false;
  let value;
  const observed = tasks.map((task) => Promise.resolve(task).then(
    (result) => ({ fulfilled: true, result }),
    (error) => {
      let derivative = false;
      if (typeof isDerivativeRejection === 'function') {
        try { derivative = isDerivativeRejection(error) === true; } catch { derivative = false; }
      }
      if (!derivative && !found) {
        found = true;
        value = error;
        if (typeof onFirstRejection === 'function') {
          try { onFirstRejection(error); } catch { /* contained: an observer never replaces the rejection */ }
        }
      }
      return { fulfilled: false, result: undefined };
    },
  ));
  const rows = await Promise.all(observed);
  if (found) throw value;
  return rows.map((row) => row.result);
}

// The scheduler's own projection is reported inside a receipt, so it may never be
// able to replace the primary value this boundary is preserving.
function safeSchedulerSnapshot(scheduler) {
  try {
    return scheduler?.snapshot?.();
  } catch {
    return undefined; // expected: an unreadable projection is unknown, never a new failure
  }
}

// The raw operation value is never handed to a classifier that reads or
// coerces its own properties -- a hostile or unreadable `code` getter must not be
// able to replace the genuine primary. Every field is read ONCE inside this contained
// projection (no arbitrary `toString`), and classification runs on the plain result.
function projectOperationFailure(error) {
  const projection = { code: 'TEST_HARNESS_ERROR', message: '', details: null };
  try {
    const code = error?.code;
    if (typeof code === 'string' && code) projection.code = code;
  } catch { /* expected: an unreadable code is not a coded admission */ }
  try {
    const message = error?.message;
    if (typeof message === 'string') projection.message = message;
  } catch { /* expected: an unreadable message projects empty */ }
  try {
    const details = error?.details;
    projection.details = details === undefined ? null : details;
  } catch {
    projection.details = null; // expected: an unreadable details payload projects null
  }
  let admission;
  try {
    // Classify ONLY on the captured plain projection (a string prefix) plus the
    // existing pure weak-brand predicate -- never on the raw value's own (possibly
    // getter-backed) `code`, and never by coercing a non-string code. A branded
    // logical admission error with no prefix is still an admission failure.
    admission = isLogicalAdmissionError(error) || projection.code.startsWith('TEST_RESOURCE_ADMISSION_');
  } catch {
    // A value on which even the brand predicate faults keeps the already-guarded
    // string projection as its only safe classification input.
    admission = projection.code.startsWith('TEST_RESOURCE_ADMISSION_');
  }
  return {
    admission,
    evidence: admission
      ? { code: projection.code, message: projection.message, details: projection.details }
      : { code: projection.code, message: projection.message },
  };
}

// Merge the wrapper's fulfilled rows with the suite's per-run retained
// rows by ACTUAL ROW OBJECT IDENTITY -- never by a mutable display projection.
// `row.file` is caller-visible data that a progress callback is deliberately allowed
// to rewrite, so two genuinely distinct completed rows aliased to the same display
// value are still two rows, while the SAME object appearing in both lists (the
// ordinary case: a wrapper reports the row it also returns) is never duplicated. A
// row the wrapper lost to its own rejection still survives.
function mergeCompletedRows(fulfilledRows, retainedRows) {
  const merged = [];
  const seen = new Set();
  for (const row of [...fulfilledRows, ...retainedRows]) {
    if (!row || typeof row !== 'object') continue;
    if (seen.has(row)) continue;
    seen.add(row);
    merged.push(row);
  }
  return merged;
}

// A genuine Promise result can never prove a SYNCHRONOUS boundary, but its
// rejection must not surface later as an unhandled rejection either. The intrinsic
// call IS the recognition: Promise.prototype.then throws for a receiver with no
// promise slots, so no `instanceof Promise` gate is needed (that test is false for a
// genuine promise from another realm, which would leave its rejection UNHANDLED) and
// the value's own `then` is never read or invoked. The result is never awaited -- it
// holds no authority -- and the derived promise cannot reject, because the only
// handler passed returns undefined. Deliberately poisoned Promise subclasses stay
// outside this trusted internal synchronous callback contract.
function observeRejectedBoundaryPromise(value) {
  try {
    Promise.prototype.then.call(value, undefined, () => {});
  } catch {
    /* expected: a receiver that is not a genuine promise cannot be observed; the suite stays unverified regardless */
  }
}

let InfraRootMissingError; srv.$step(() => { (InfraRootMissingError = class InfraRootMissingError extends Error {
  constructor(infraFailure) {
    super(`test infrastructure failure: ${infraFailure.code} (run root missing: ${infraFailure.path})`);
    this.name = 'InfraRootMissingError';
    this.code = 'TEST_INFRA_ROOT_MISSING';
    this.infraFailure = infraFailure;
  }
}); }, 'class');

// A failed first attempt does not rerun among its siblings. It joins
// this queue; once every first-attempt unit of the suite has finished, queued
// reruns run one at a time, so no attempt-2 interval overlaps another attempt of
// the suite. `expect(n)` registers extra first-attempt units (a bundle's
// re-queued members) before the registering unit calls firstDone().
class TailRerunQueue {
  constructor(units) {
    this.outstanding = units;
    this.jobs = [];
    this.draining = false;
  }

  expect(count) {
    this.outstanding += count;
  }

  firstDone() {
    this.outstanding -= 1;
    this._drain();
  }

  enqueue(run) {
    return new Promise((resolve, reject) => {
      this.jobs.push({ run, resolve, reject });
      this._drain();
    });
  }

  async _drain() {
    if (this.draining || this.outstanding > 0) return;
    this.draining = true;
    try {
      while (this.jobs.length && this.outstanding === 0) {
        const job = this.jobs.shift();
        try { job.resolve(await job.run()); } catch (error) { job.reject(error); }
      }
    } finally {
      this.draining = false;
    }
  }
}

// Exit-hang evidence: the child's process group at the moment a ceiling kill is
// decided (before any signal). The one real exit-hang report we have shows only
// the `node --test` parent, so the next occurrence must name what the child is.
// ONE `ps` call, filtered to the group; never rejects, [] on any failure.
const PROCESS_TREE_MAX_ROWS = 40;
const PROCESS_TREE_COMMAND_CHARS = 200;
function etimeSeconds(raw) {
  const m = String(raw).match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return -1;
  return Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}
function sampleProcessGroupTree(pgid, { execFile: execFileFn = execFile } = {}) {
  return new Promise((resolve) => {
    const target = Number(pgid);
    if (!Number.isSafeInteger(target) || target <= 1) { resolve([]); return; }
    try {
      const proc = execFileFn('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,etime=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        if (error) { resolve([]); return; }
        const rows = [];
        for (const line of String(stdout).split('\n')) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/);
          if (!m || Number(m[3]) !== target) continue;
          rows.push({
            pid: Number(m[1]), ppid: Number(m[2]), stat: m[4], etimeSec: etimeSeconds(m[5]),
            command: m[6].slice(0, PROCESS_TREE_COMMAND_CHARS),
          });
          if (rows.length >= PROCESS_TREE_MAX_ROWS) break;
        }
        resolve(rows);
      });
      if (proc && typeof proc.on === 'function') proc.on('error', () => resolve([]));
    } catch { /* expected: diagnostics are best-effort */ resolve([]); }
  });
}
// @a4-epilogue-begin
srv.$provide({
  get SUITE_RELEASE_CLEANUP_UNVERIFIED_REASON() { return SUITE_RELEASE_CLEANUP_UNVERIFIED_REASON; },
  get SUITE_RELEASE_CLEANUP_ABORT_REASON() { return SUITE_RELEASE_CLEANUP_ABORT_REASON; },
  get suiteReleaseCleanupEvidence() { return suiteReleaseCleanupEvidence; },
  get isVerifiedReleaseProof() { return isVerifiedReleaseProof; },
  get suiteCleanupAbortMatches() { return suiteCleanupAbortMatches; },
  get isSuiteCleanupCancellation() { return isSuiteCleanupCancellation; },
  get isOwnedSuiteCancellation() { return isOwnedSuiteCancellation; },
  get suiteCleanupOriginAborted() { return suiteCleanupOriginAborted; },
  get isCleanupCanceledOnlyRow() { return isCleanupCanceledOnlyRow; },
  get lastAttemptCancelled() { return lastAttemptCancelled; }, get settleAllFanIn() { return settleAllFanIn; },
  get safeSchedulerSnapshot() { return safeSchedulerSnapshot; },
  get projectOperationFailure() { return projectOperationFailure; },
  get mergeCompletedRows() { return mergeCompletedRows; },
  get observeRejectedBoundaryPromise() { return observeRejectedBoundaryPromise; },
  get InfraRootMissingError() { return InfraRootMissingError; },
  get TailRerunQueue() { return TailRerunQueue; },
  get sampleProcessGroupTree() { return sampleProcessGroupTree; },
}, 'ccfffffffffffffccf');
}; // @a4-epilogue-end
