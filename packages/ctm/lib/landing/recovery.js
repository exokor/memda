'use strict';
// The RECOVERY PASS —
// the second arm of the reconciling sweep that gives a terminal-but-unfinished job the transition it
// never had.
//
// THE DEFECT THIS REMOVES (measured, not hypothetical). `blocked` and `parked_conflict` are declared
// TERMINAL (`lib/landing/queue/init/01.js`), so a job in either state is excluded from
// `queue.json`'s `order` (`parts/02-main-red.js#finishJobLocked`) and no runner ever draws it again.
// The ONE existing recovery — `contained-settle.js#settleContainedBlockedJobs` — only settles jobs
// whose tip the target ALREADY contains, and it fires as a read-side effect of `land status`. A job
// blocked on a transient condition (a red base, a lost CAS) whose work is NOT in the target had NO
// path back: one box held `blocked` jobs, the oldest stuck for days, advancing nothing.
//
// WHAT IT IS. `recoverStrandedJobs` reuses the EXISTING bounded, idempotent sweep
// (`contained-settle.js#settleContainedBlockedJobs`) and supplies its two second-arm dependencies:
//   * `branchTip`  — `refs/heads/<branch>` still resolves (the work is reachable, so a runner can
//                    re-gate it), and
//   * `recoverJob` — the recorded requeue (below).
// The sweep does the scanning, the bounding (≤200 candidates/call) and the idempotency; this module
// owns only the WRITE and the git question, so there is exactly one sweep, never a second one.
//
// WHICH ARM APPLIES is a deliberate choice, and it is a proof, never a guess:
//   * the tip is an ANCESTOR of the target (`included: true`)  → the sweep settles it `landed`
//     (arm 1, unchanged);
//   * the tip is PROVEN not an ancestor (`included: false`) AND `refs/heads/<branch>` still resolves
//     → repaired: back into `order` as `queued` with a recorded reason, so a runner picks it up;
//   * anything else (no branch, branch gone, an inconclusive probe, or a job already at the RESCUE
//     BOUND) → REPORTED, not repaired: the job stays exactly where it is and the accounting pass
//     (`lib/landing/accounting.js`) lists it in `unaccounted[]` with its reason and age.
//
// The count the prior-art pillar names ("count repeated rescues and escalate; never retry
// blindly"). The idempotence above is CONTENT-identity only: a repaired job leaves the scanned state,
// so a second pass skips it — but a runner that draws the repaired job and blocks/parks it again puts it
// straight back, and the next tick would repair it identically, forever (measured: 5/5 passes repaired
// the same re-blocked job). `RESCUE_BOUND` (3) caps the repairs: `rescueCount` is a monotonic tally on
// the record, every repair increments it, and a job already at the bound is REFUSED — reported with its
// count in `unaccounted[]` — instead of requeued. A bounded number of retries self-heals a transient red
// main; an unbounded one thrashes the queue, which is what this lane exists to prevent.
//
// NO STATE IS ADDED, RENAMED OR REMOVED: the recoverable set comes from the canonical
// `queue.TERMINAL_STATES` (via `contained-settle.js#RECOVERABLE_STATES`), never re-spelled here. The
// requeue WRITES under `state.withMutex` (the same hold every queue writer takes) so it can never
// interleave a partial `queue.json`, and it is a RECORDED transition (`recoveredBy`) — the rule:
// a terminal job leaves its state only through a recorded reason, never by
// deletion. This module deliberately contains no synchronous fs call and no spawn: the only git child
// is the injected `revParseOrNull` (`branchTipOf`), so no `main-thread-lint` exemption is needed.

const state = require('./state');
const queue = require('./queue');
const containedSettle = require('./contained-settle');
const { revParseOrNull } = require('./git');

// The sweep's bound, byte-for-byte the value `contained-settle.js` defaults to, so a caller
// that names no limit gets the default ≤200 candidates/call.
const RECOVERY_LIMIT = 200;
// The `recoveredBy.by` this pass writes: the box-local beat (`land account`), not a human, so a reader
// can tell an automatic repair from an operator's `land cancel`.
const RECOVERY_BY = 'recovery';

// Prior art ("count repeated rescues and escalate; never retry blindly"): the number of
// REPAIRS one job may receive before the pass stops repairing and starts REPORTING it. Three is enough
// for the transient causes the pass exists for (a red base, a lost CAS, a momentary conflict that the
// next gate resolves) and small enough that a job the runner keeps bouncing cannot thrash the queue on a
// fifteen-minute beat. The count is PER JOB, not per pass: reaching it escalates THAT job and leaves
// every other candidate untouched.
const RESCUE_BOUND = 3;

/**
 * How many times this job has been rescued. The record's own monotonic `rescueCount` is the authority
 * (the code writes it on every repair and every spread-based terminal write — `finishJobLocked`,
 * `parkConflictHold`, `conflictVerdict`, `resolveTargetDirty` — carries it forward, so it survives the
 * requeue→block cycle a `recoveredBy` object cannot); the `recoveredBy ? 1 : 0` floor keeps a record
 * written by older code (or a hand-written fixture) counting its one known rescue rather than zero.
 *
 * @param {object|null|undefined} job
 * @returns {number}
 */
function rescueCountOf(job) {
  if (!job || typeof job !== 'object') return 0;
  const counted = Number.isSafeInteger(job.rescueCount) && job.rescueCount > 0 ? job.rescueCount : 0;
  return Math.max(counted, job.recoveredBy ? 1 : 0);
}

// The target ref spelling, character for character what `bin/land.js#branchRef` and
// `accounting-cli.js#branchRef` use; kept local for the same reason they keep it local — a second
// branch spelling is a bug waiting to happen.
function branchRef(name) {
  return `refs/heads/${name}`;
}

/**
 * The commit `refs/heads/<branch>` resolves to, or `null` when the branch is GONE (or unreadable).
 * ONE synchronous `git rev-parse` child per call, and the sweep calls it only for a candidate whose
 * tip the probe already PROVED unlanded — so a contained or inconclusive candidate costs nothing.
 *
 * @param {string} cwd     the checkout the branch ref lives in
 * @param {string} branch  the job's branch name (no `refs/heads/` prefix)
 * @returns {string|null}
 */
function branchTipOf(cwd, branch) {
  if (!cwd || typeof branch !== 'string' || !branch) return null;
  try {
    return revParseOrNull(cwd, branchRef(branch));
  } catch (error) {
    return null; /* HANDLE: an unreadable ref is "the branch is not there" — the job is reported, never requeued */
  }
}

/**
 * The recorded requeue: move ONE terminal-but-unfinished job back into `queue.json`'s `order`
 * as `queued`, with a RECORDED reason on the record and one transition row in the metrics stream. This
 * is the ONLY write the recovery pass makes, and it takes `state.withMutex` (the same non-reentrant
 * hold `queue.enqueue`/`finishJob` take), so a repair can never interleave the runner's `takeNextBatch`
 * — either the job is still terminal and this wins, or a runner already advanced it and the guard
 * refuses.
 *
 * The guard is the recorded-transition rule: only a RECOVERABLE state
 * (`blocked`/`parked_conflict`) may be left, and only with `recoveredBy` recording why, from where and
 * to what tip. A job already `queued` (a second pass) is refused, which is what makes the pass
 * idempotent — a recovered job is not terminal for the next pass and is never scanned again.
 *
 * A SECOND guard, the rescue bound: a job already repaired `RESCUE_BOUND` times is refused
 * (`rescue-bound-reached`, with `count`), NOT repaired again. The idempotence above only holds while the
 * job stays out of the scanned state; a runner that blocks the job again puts it right back, and without
 * this guard the pass would requeue it on every tick forever. A refused job is not moved at all, so the
 * recorded-transition rule holds for it trivially — it is REPORTED, never silently requeued.
 *
 * @param {string} root
 * @param {string} id
 * @param {{reason?:string, priorState?:string, branchTip?:string|null, by?:string, at?:string}} [opts]
 * @returns {{ok:boolean, reason:string, job:object|null, count?:number}}
 */
function recoverJob(root, id, { reason, priorState, branchTip, by = RECOVERY_BY, at } = {}) {
  return state.withMutex(root, () => {
    const job = queue.readJob(root, id);
    if (!job) return { ok: false, reason: 'missing', job: null };
    // The recorded-transition guard: a state not named as recoverable is refused, never
    // silently requeued. `priorState` (when given) must be the record's own state, so a caller cannot
    // requeue a job that moved under it.
    if (!containedSettle.RECOVERABLE_STATES.includes(job.state)) {
      return { ok: false, reason: 'not-recoverable', job };
    }
    if (typeof priorState === 'string' && priorState && priorState !== job.state) {
      return { ok: false, reason: 'state-changed', job };
    }
    // The rescue bound: a job the runner has already bounced back `RESCUE_BOUND` times is
    // ESCALATED — refused, and reported by the caller with its count — instead of repaired again. The
    // refusal writes nothing, so an escalated job is never moved; the store stays byte-identical.
    const priorRescues = rescueCountOf(job);
    if (priorRescues >= RESCUE_BOUND) {
      return { ok: false, reason: containedSettle.REPORT_REASON.RESCUE_BOUND_REACHED, count: priorRescues, job };
    }
    const atIso = typeof at === 'string' && at ? at : queue.nowIso();
    const recoveredReason = typeof reason === 'string' && reason ? reason : containedSettle.RECOVERY_REASON.BRANCH_STILL_EXISTS;
    const timestamps = { ...(job.timestamps || {}) };
    delete timestamps.started;
    // A recovered job is runnable again, so the two fields that would keep it OUT of a runner's reach
    // are cleared: `hold` (archived into `holdHistory`, exactly as `queue.releaseHold` does — nothing
    // is ever deleted from a job file) and `parked` (the park is over). `reason` is cleared with them:
    // it named WHY the job was terminal, and the terminal reason now lives in `recoveredBy`.
    const history = Array.isArray(job.holdHistory) ? job.holdHistory : [];
    const next = {
      ...job,
      state: 'queued',
      reason: null,
      // The monotonic rescue tally, incremented on every repair so the bound above can see how
      // many times this job has already been given back to a runner. It is a top-level integer rather
      // than a field inside `recoveredBy` because `recoveredBy` is a single object the NEXT repair (and
      // the runner's own terminal write) overwrites — a count needs to survive that, and a sibling field
      // spread through every terminal write is exactly the datum that does.
      rescueCount: priorRescues + 1,
      recoveredBy: {
        reason: recoveredReason,
        priorState: job.state,
        branch: typeof job.branch === 'string' && job.branch ? job.branch : null,
        branchTip: typeof branchTip === 'string' && branchTip ? branchTip : null,
        by,
        at: atIso,
      },
      timestamps: { ...timestamps, recovered: atIso },
      ...(job.hold ? { holdHistory: [...history, { ...job.hold, recovered_at: atIso, how: 'recovered' }] } : {}),
    };
    delete next.hold;
    delete next.parked;
    queue.writeJob(root, next);
    // Back INTO the ordering authority (`sortOrder` puts it at its canonical place — the id is
    // arrival-sortable, so its position and priority are kept by construction), the same write
    // `queue.requeueBaseBroken` makes.
    const order = queue.readQueue(root).order;
    const ids = order.includes(id) ? order : [...order, id];
    const jobsById = {};
    for (const queuedId of ids) jobsById[queuedId] = queuedId === id ? next : queue.readJob(root, queuedId);
    queue.writeQueue(root, queue.sortOrder(ids, jobsById));
    // The recorded transition: ONE row, the same shape every requeue path writes (`contract: 1`), so a
    // reader of the metrics stream sees the terminal → queued move and its reason without opening the
    // job file.
    queue.appendMetric(root, {
      contract: 1,
      jobId: id,
      from: job.state,
      to: 'queued',
      at: atIso,
      seconds: null,
      gateSeconds: null,
      reason: recoveredReason,
    });
    return { ok: true, reason: recoveredReason, job: next };
  });
}

/**
 * The recovery pass: reuse the EXISTING bounded, idempotent sweep
 * (`contained-settle.js#settleContainedBlockedJobs`) with the two second-arm dependencies it needs.
 * Integrator-gated (a mirror has no runner to pick a repaired job up, and its role is to forward,
 * not to drain) — a mirror returns an empty result and writes nothing.
 *
 * Every dependency is injectable, exactly as the sweep's are, so every branch is testable without a
 * repository: a caller may pass its own `isAncestor`/`inspect`/`branchTip`/`recoverJob`. With none,
 * the git probe and the branch question both run in `cwd`.
 *
 * @param {object} opts
 * @param {string} opts.root       the landing dir (`<root>/jobs`, `<root>/queue.json`)
 * @param {string} [opts.cwd]      the checkout the tips/refs live in (the probe's and ref's workdir)
 * @param {string} [opts.target]   the target branch name, for report lines (never a decision input)
 * @param {string|null} [opts.targetTip]  the target's resolved tip
 * @param {'integrator'|'mirror'} [opts.boxRole]
 * @param {Function} [opts.isAncestor]  `(tip, oid) -> boolean`
 * @param {Function} [opts.inspect]     `(jobs, targetOid) -> rows`
 * @param {Function} [opts.branchTip]   `(branch) -> string|null`
 * @param {Function} [opts.recoverJob]  `(root, id, opts) -> {ok, job}`
 * @param {Function} [opts.finishJob]   default `queue.finishJob`
 * @param {Function} [opts.appendMetric] default `queue.appendMetric`
 * @param {Function} [opts.listJobs]    default `queue.listJobs`
 * @param {number} [opts.limit]         default `RECOVERY_LIMIT` (200)
 * @returns {{settled:string[], recovered:string[], flagged:Array<{id,branch,state,reason,count?}>, scanned:number}}
 */
function recoverStrandedJobs({
  root, cwd, target, targetTip, boxRole = 'integrator',
  isAncestor, inspect, branchTip, recoverJob: writer, finishJob, appendMetric, listJobs, limit = RECOVERY_LIMIT,
} = {}) {
  const empty = { settled: [], recovered: [], flagged: [], scanned: 0 };
  if (boxRole === 'mirror') return empty;
  if (!root) return empty;
  return containedSettle.settleContainedBlockedJobs({
    root,
    cwd,
    target,
    targetTip,
    isAncestor,
    inspect,
    finishJob,
    appendMetric,
    listJobs,
    limit,
    branchTip: typeof branchTip === 'function' ? branchTip : (branch) => branchTipOf(cwd, branch),
    recoverJob: typeof writer === 'function' ? writer : recoverJob,
  });
}

module.exports = {
  RECOVERY_LIMIT,
  RECOVERY_BY,
  RESCUE_BOUND,
  // Re-exported (not re-declared) so the verb that turns an escalation into a report reads the ONE
  // reason vocabulary the sweep writes; a second copy of these strings is a bug waiting to happen.
  REPORT_REASON: containedSettle.REPORT_REASON,
  rescueCountOf,
  branchTipOf,
  recoverJob,
  recoverStrandedJobs,
};
