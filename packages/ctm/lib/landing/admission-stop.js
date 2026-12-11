'use strict';
// (queue stall): a throw out of the ADMISSION half of a train never
// leaves the drain loop.
//
// The race: a job is taken on the merge-first route, and moments later an urgent
// main-red fix writes `stopRequest {kind: 'preempt'}` onto it. The runner's heartbeat
// (`stop.shouldAbortTrain`) aborts the job's signal, the refresh entry `node tools/closure-policy-rebind.js`
// ends `stopped`, and lib/landing/merge-first-refresh.js rethrows that, as documented ("every landing
// loop turns `stopped` into `canceled` at its own checkpoint"). The gate-first route HAS that checkpoint
// (bin/land.js#runJobInner's `stopBeforeLanding`); the merge-first route (admitTrain -> admitMembers ->
// train-async#tick) had none. So the error escaped `trainTick` into the drain loop's outer `finally`,
// which, by design for an EXIT, awaits `mergeFirst.verifierSettled()` before it releases the lease. The
// runner sat in that await for the length of a whole post-merge verifier run (fail-fast off, an hour
// and more) holding the lease, admitted nothing, then exited with no successor. Job A stayed
// `in_progress` with its stop request unread, so the jobs behind it, the urgent fix among them, waited.
//
// The rule this module implements: ADMISSION NEVER WAITS ON A RUNNING VERIFIER. Whatever admission
// throws is settled HERE, member by member, and the drain loop simply takes again:
//   * `stopped` + a member's own stop request -> the SAME transition the gate-first route makes:
//     `cancel` -> terminal `canceled` (reason `stopped`); `requeue` -> `queue.requeueRequested`
//     (Same attempt, start refunded); `preempt` -> `queue.requeuePreempted` (back to the queue,
//     the urgent job sorts ahead).
//   * `stopped` with NO stop request on this member (a train of several, stopped by ANOTHER member's
//     cancel) -> `queue.requeueRequested`: nothing was judged about its code, so its start comes back.
//   * any OTHER throw -> back to `queued` with reason `admission_error`, the start it consumed KEPT, so
//     a throw that repeats is bounded by the start cap (`retry_exhausted`) and can never spin. One
//     progress line names it; the runner keeps draining instead of dying behind the verifier.
// A member that is no longer `in_progress` (settled earlier in the same draw, or by another writer) is
// left exactly as it is.

const queue = require('./queue');
// A job returned to `queued` may not keep a `preempt` that named the
// run it just left — `stop.js#isMootPreempt`.
const { isMootPreempt } = require('./stop');

/** The reason a non-stop admission throw requeues its members with. */
const ADMISSION_ERROR_REASON = 'admission_error';

/** Bound on the one progress line's error text. */
const MESSAGE_MAX = 300;

function settleStopped(root, fresh) {
  const request = fresh.stopRequest || null;
  if (request && request.kind === 'cancel') {
    const canceled = queue.finishJob(root, fresh.id, {
      state: 'canceled',
      reason: 'stopped',
      canceledBy: request.by || null,
      stopRequest: null,
      timestamps: { ...(fresh.timestamps || {}), canceled: queue.nowIso() },
    });
    recordCanceledAttempt(root, canceled || fresh);
    return canceled;
  }
  if (request && request.kind === 'preempt') return queue.requeuePreempted(root, fresh.id);
  return queue.requeueRequested(root, fresh.id);
}

/**
 * A job CANCELED while a conflict
 * resolve ATTEMPT IS OPEN — a `conflictAttempt` with no `outcome` — gets `outcome: 'canceled'`, so the
 * census ("conflict resolver attempts: canceled 7") can tell a conflict the queue GAVE UP on from
 * one it resolved. The guard is exact: a job whose attempt already carries an outcome is left byte for
 * byte as it stands, because that outcome is what the attempt DID, not that the job later died.
 *
 * This is the cancel site on the admission path (`stopRequest.kind === 'cancel'` — the same terminal
 * patch `land cancel` writes). TELEMETRY ONLY: a job without an open attempt costs nothing, and a
 * failed write is dropped rather than thrown, so the cancel can never depend on it.
 *
 * The write is INLINE here rather than a call into `lib/landing/conflict-resolve.js#recordConflictOutcome`
 * (which owns the resolve-pass half of the same record) because a load-time edge from this module into
 * the resolver's closure pushes `tools/test-reach-lint.js`'s `hubFilesOver25Pct` ratchet over its
 * ceiling — the admission path is reached by far more tests than the resolver is. The two writers pin
 * the SAME record/row shape (`tests/landing-conflict-resolve.test.js` asserts they agree).
 */
function recordCanceledAttempt(root, job) {
  const attempt = job && job.conflictAttempt && typeof job.conflictAttempt === 'object' && !Array.isArray(job.conflictAttempt)
    ? job.conflictAttempt
    : null;
  if (!attempt || attempt.outcome) return;
  try {
    // The `conflict_attempt` EVENT row's schema — the same `{ contract: 2, event: 'conflict_attempt' }`
    // `conflict-resolve.js` writes: the event row carries the metrics-schema contract, not the
    // state contract.
    const attemptAt = typeof attempt.at === 'string' && attempt.at ? attempt.at : null;
    const outcomeAt = queue.nowIso();
    const startedMs = attemptAt === null ? NaN : Date.parse(attemptAt);
    const endedMs = Date.parse(outcomeAt);
    const seconds = Number.isFinite(startedMs) && Number.isFinite(endedMs)
      ? Number(((endedMs - startedMs) / 1000).toFixed(3))
      : null;
    // Lead review: merged under `.mutex` by `queue.updateJob` (never a whole-record write from the
    // pre-cancel snapshot, which could undo a concurrent writer).
    queue.updateJob(root, job.id, {
      conflictAttempt: {
        ...attempt,
        // A job stamped without a clock (a stamp that never landed) still records the outcome; it just
        // has no `at` to measure from, so `seconds` is null rather than a fabricated zero.
        ...(attemptAt === null ? { tip: job.tip === undefined ? null : job.tip } : {}),
        outcome: 'canceled',
        outcomeAt,
      },
    });
    queue.appendMetric(root, {
      contract: 2,
      event: 'conflict_attempt',
      jobId: String(job.id),
      outcome: 'canceled',
      seconds,
      at: outcomeAt,
    });
  } catch (error) {
    // expected: telemetry — a canceled job must settle whether or not its attempt's outcome could
    // be recorded; the cancel is the queue's answer and the row is only instrumentation.
    void error;
  }
}

function settleThrown(root, fresh) {
  // Returning the job to `queued` makes any `preempt` it was carrying
  // MOOT — the request named a RUNNING job, and this throw is not that preemption (a `stopped` throw is
  // settled by `settleStopped`/`requeuePreempted` above, which COUNTS it). Left in place the request
  // would sit on a queued job and hide it from every later selection; `stop.js#isMootPreempt` says so
  // and the transition below carries `stopRequest: null` to clear it. A `cancel`/`requeue` is a standing
  // intent and is kept — but this path is only reached for a non-stop throw, where neither is waiting.
  const moot = isMootPreempt(fresh.stopRequest, 'queued');
  queue.updateJob(root, fresh.id, { state: 'queued', reason: ADMISSION_ERROR_REASON, ...(moot ? { stopRequest: null } : {}) });
  queue.appendTransition(root, { jobId: fresh.id, from: fresh.state, to: 'queued', reason: ADMISSION_ERROR_REASON });
  return queue.readJob(root, fresh.id);
}

/**
 * Settle every still-`in_progress` member of a draw whose admission threw `error`, and return the
 * `tick` result the drain loop expects (`started: false`, nothing left for a gate).
 *
 * @param {{root: string}} ctx
 * @param {Array<{id: string}>} members the draw admission was given
 * @param {Error & {code?: string}} error what admission threw
 * @param {{progress: Function}} seams
 * @returns {{started: false, trainId: null, jobIds: string[], settled: object[]}}
 */
function settleAdmissionThrow(ctx, members, error, seams) {
  const root = ctx && ctx.root;
  const stopped = Boolean(error && error.code === 'stopped');
  const ids = (Array.isArray(members) ? members : []).map((member) => member && member.id).filter(Boolean);
  const settled = [];
  const handled = [];
  for (const id of ids) {
    const fresh = queue.readJob(root, id);
    if (!fresh || fresh.state !== 'in_progress') continue;
    const outcome = stopped ? settleStopped(root, fresh) : settleThrown(root, fresh);
    handled.push(`${id}->${outcome && outcome.state ? outcome.state : 'unknown'}`);
    if (outcome && outcome.state === 'canceled') settled.push(outcome);
  }
  const what = stopped
    ? 'stopped'
    : `${(error && typeof error.code === 'string' && error.code) || 'internal_error'}: ${String((error && error.message) || error).slice(0, MESSAGE_MAX)}`;
  seams.progress(`admission ${ids[0] || '(empty draw)'}: ${what}; ${handled.length ? handled.join(', ') : 'no member left in progress'} (the runner keeps draining)`);
  return { started: false, trainId: null, jobIds: ids, settled };
}

module.exports = {
  ADMISSION_ERROR_REASON,
  settleAdmissionThrow,
};
