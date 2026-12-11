'use strict';
// Split out of `queue.js` (pure move, no behavior change): priority
// mutation — the rank change, the preempt decision and the preempted
// requeue. A FACTORY, never `require('./queue')`; it requires only leaf modules.

const state = require('./state');
const lease = require('./lease');
const { landingError } = require('./git');
// The moot-preempt predicate (lib/landing/stop.js, a leaf module).
const { isMootPreempt } = require('./stop');

function createPriorityOps({ readJob, readQueue, writeJob, writeQueue, appendMetric, sortOrder, priorityOf, nowIso, TERMINAL_STATES, PRIORITIES, refundedStarts = null }) {
  // --- priority mutation -----------------------------------------------------

  // One effective change = one `priorityHistory` entry + exactly one metrics line. The
  // metrics line deliberately carries `priorityFrom`/`priorityTo` and NEVER `from`/`to`, so the
  // state-transition readers (metricSequence, the ETA) skip it.
  //
  // Reason VALIDATION is the caller's job (a usage error, exit 2, whose message names the flag), so
  // nothing here re-formats it. There is no ownership check, matching `land cancel`.
  //
  // The preempt field is the preempt sentence's outcome, and asking for `urgent` really does
  // write the stop request of the running lower-ranked job — inside this same mutex hold, so no
  // runner checkpoint can read the queue between the rank change and the request.
  function setPriority(root, id, { priority, reason = null, by = null, via = null } = {}) {
    return state.withMutex(root, () => {
      const job = readJob(root, id);
      if (!job) throw landingError('job_not_found', `no landing job ${JSON.stringify(id)} in ${root}`, { jobId: id, root });
      if (TERMINAL_STATES.includes(job.state)) {
        throw landingError('job_terminal', `job ${id} is already ${job.state}`, { jobId: id, state: job.state });
      }
      if (!PRIORITIES.includes(priority)) {
        throw landingError('priority_invalid', `priority ${JSON.stringify(priority)} is not one of ${PRIORITIES.join(', ')}`, { jobId: id, priority });
      }
      const from = priorityOf(job);
      const order = readQueue(root).order;
      const at = nowIso();
      // A no-op writes no history and no metric — asking for the level a job already has is not a
      // change, and a log full of no-ops is not an audit trail.
      if (from === priority) {
        const index = order.indexOf(id);
        return { job, changed: false, position: index === -1 ? null : index + 1, preempt: null };
      }
      const history = Array.isArray(job.priorityHistory) ? job.priorityHistory : [];
      const next = { ...job, priority, priorityHistory: [...history, { from, to: priority, reason, at, by, via }] };
      writeJob(root, next);
      const jobsById = {};
      for (const queuedId of order) jobsById[queuedId] = queuedId === id ? next : readJob(root, queuedId);
      const sorted = sortOrder(order, jobsById);
      writeQueue(root, sorted);
      appendMetric(root, {
        event: 'priority',
        jobId: id,
        priorityFrom: from,
        priorityTo: priority,
        reason,
        by,
        at,
      });
      const index = sorted.indexOf(id);
      return {
        job: next,
        changed: true,
        position: index === -1 ? null : index + 1,
        preempt: priority === 'urgent' ? requestPreemptLocked(root, id, { by, reason }) : null,
      };
    });
  }

  // `null` unless the requested level is `urgent`; then the preempt sentence, decided and — when
  // it allows it — WRITTEN, all inside the caller's mutex hold. The full outcome set, in the order the
  // checks run:
  //   'not_running'        no `in_progress` job other than the bumped one — nothing to stop
  //   'not_lower'          the running job is itself `urgent`: urgent never stops urgent
  //   'already_preempted'  the running job already carries `preemptions >= 1` (at most once)
  //   'no_runner'          no lease record, or a dead one — nothing is working that job any more
  //   'runner_cannot_stop' a LIVE lease without the `stop` capability: a runner spawned from an
  //                        older `land.js` would land the job anyway, so nothing is written
  //   'already_requested'  the job already carries a stop request (cancel or preempt): a preempt never
  //                        replaces one, and never downgrades a cancel
  //   'requested'          the request was written
  //
  // Mutex-free on purpose: both callers run inside one `state.withMutex` hold (`setPriority`'s urgent
  // bump and a fresh urgent `cmdSubmit`), and `state.withMutex` is not re-entrant. Use
  // `requestPreemptFor` from anywhere else — one implementation, two callers, no duplicated decision.
  function requestPreemptLocked(root, urgentJobId, { by = null, reason = null } = {}) {
    const order = readQueue(root).order;
    let running = null;
    for (const queuedId of order) {
      if (queuedId === urgentJobId) continue;
      const job = readJob(root, queuedId);
      if (job && job.state === 'in_progress') {
        running = job;
        break;
      }
    }
    if (!running) return 'not_running';
    // The heartbeat stops a batch only when every live member has a request. Decide for that
    // same cohort before writing anything; a protected peer must never leave a partial stop.
    let members = [running];
    const ids = running.batch && running.batch.members;
    if (Array.isArray(ids) && ids.length > 1) {
      if (!ids.includes(running.id) || new Set(ids).size !== ids.length) return 'runner_cannot_stop';
      const records = ids.map((id) => id === running.id ? running : readJob(root, id));
      if (records.some((job, index) => !job || job.id !== ids[index])) return 'runner_cannot_stop';
      members = records.filter((job) => job.state === 'in_progress');
      if (typeof running.batch.id !== 'string' || members.some((job) => !job.batch || job.batch.id !== running.batch.id)) return 'runner_cannot_stop';
    }
    if (members.some((job) => job.id === urgentJobId)) return 'not_running';
    if (members.some((job) => priorityOf(job) === 'urgent')) return 'not_lower';
    if (members.some((job) => (Number.isFinite(job.preemptions) ? job.preemptions : 0) >= 1)) return 'already_preempted';
    const record = lease.read(root);
    if (!record || lease.isDead(record)) return 'no_runner';
    if (!lease.hasCap(record, 'stop')) return 'runner_cannot_stop';
    if (members.length > 1 && (!Array.isArray(record.jobIds) || members.some((job) => !record.jobIds.includes(job.id)))) return 'runner_cannot_stop';
    if (members.some((job) => job.stopRequest && (job.stopRequest.kind !== 'preempt' || job.stopRequest.forJob !== urgentJobId))) return 'already_requested';
    // Complete a legacy partial request for this SAME urgent job without changing its author or
    // timestamp. A different preempt or a cancel remains stronger than this request.
    const pending = members.filter((job) => !job.stopRequest);
    if (!pending.length) return 'already_requested';
    const stopRequest = { kind: 'preempt', by, reason: reason || null, forJob: urgentJobId, at: nowIso() };
    for (const job of pending) writeJob(root, { ...job, stopRequest });
    return 'requested';
  }

  // The mutex-taking entry point (a fresh `--priority urgent` submit).
  function requestPreemptFor(root, urgentJobId, { by = null, reason = null } = {}) {
    return state.withMutex(root, () => requestPreemptLocked(root, urgentJobId, { by, reason }));
  }

  // The runner's preempt transition, inside the mutex. The job keeps its id, so `sortOrder` puts
  // it back at the front of its own level (an id is arrival-sortable), and the ONE metrics line
  // copies the `runner_reaped` shape with `reason: 'preempted'`.
  function requeuePreempted(root, id) {
    return state.withMutex(root, () => {
      const job = readJob(root, id);
      if (!job) return null;
      const request = job.stopRequest || null;
      const timestamps = { ...(job.timestamps || {}) };
      delete timestamps.started;
      const next = {
        ...job,
        state: 'queued',
        preemptions: (Number.isFinite(job.preemptions) ? job.preemptions : 0) + 1,
        preemptedBy: { jobId: request ? request.forJob : null, at: nowIso() },
        timestamps,
      };
      delete next.stopRequest;
      writeJob(root, next);
      const order = readQueue(root).order;
      const ids = order.includes(id) ? order : [...order, id];
      const jobsById = {};
      for (const queuedId of ids) jobsById[queuedId] = queuedId === id ? next : readJob(root, queuedId);
      writeQueue(root, sortOrder(ids, jobsById));
      appendMetric(root, {
        jobId: id,
        from: 'in_progress',
        to: 'queued',
        at: nowIso(),
        seconds: null,
        gateSeconds: null,
        reason: 'preempted',
      });
      return next;
    });
  }
  // The `requeue` stop kind's writer — `land requeue <job>`, the operator's
  // "abort this gate and put the members back unharmed". A third kind beside cancel (loses the job) and
  // preempt (needs an urgent successor and counts a preemption), for the case neither covers: a gate that
  // should simply stop, with nothing judged about the members it was built from.
  //
  // Mutex-free on the `*Locked` half so a caller that already holds the state mutex can use it; the
  // exported `requestRequeue` is the mutex-taking entry point, exactly like `requestPreemptFor`.
  //
  // Outcomes (the caller turns them into a line + exit code):
  //   'requested'       the record was written (the job carries `{ kind: 'requeue', by, reason, at }`)
  //   'preempt_cleared' a `queued` job that carried a MOOT `preempt` — cleared, nothing counted
  //   'not_in_flight'   a `queued` job with nothing to clear — nothing is gating it, so a no-op success
  //   'cancel_kept'     a `cancel` is already recorded; a requeue never downgrades it (cancel beats all)
  // A terminal job never reaches here: it is refused with `job_terminal`, the same refusal every other
  // stop writer keeps.
  function requestRequeueLocked(root, id, { by = null, reason = null } = {}) {
    const job = readJob(root, id);
    if (!job) throw landingError('job_not_found', `no landing job ${JSON.stringify(id)} in ${root}`, { jobId: id, root });
    if (TERMINAL_STATES.includes(job.state)) {
      throw landingError('job_terminal', `job ${id} is already ${job.state}`, { jobId: id, state: job.state });
    }
    if (job.state !== 'in_progress') {
      // A job that is not in flight may still carry a MOOT `preempt`
      // (`stop.js#isMootPreempt`) — a request written while it ran and never consumed by the runner. Left
      // in place it hides the job from every selection. `land requeue` is the operator's one mutex-held
      // door onto a QUEUED job, so clear it here rather than only at the next draw: the job stays
      // `queued`, keeps its place, and nothing is counted. A `cancel`/`requeue` is kept (its outcome
      // below), and a `queued` job with no such request is the plain `not_in_flight` no-op.
      if (isMootPreempt(job.stopRequest, job.state)) {
        const next = { ...job };
        delete next.stopRequest;
        writeJob(root, next);
        appendMetric(root, {
          event: 'stale_preempt_cleared',
          jobId: id,
          state: job.state,
          forJob: (job.stopRequest && job.stopRequest.forJob) || null,
          at: nowIso(),
        });
        return { job: next, changed: true, state: job.state, outcome: 'preempt_cleared' };
      }
      return { job, changed: false, state: job.state, outcome: 'not_in_flight' };
    }
    if (job.stopRequest && job.stopRequest.kind === 'cancel') return { job, changed: false, state: job.state, outcome: 'cancel_kept' };
    const next = { ...job, stopRequest: { kind: 'requeue', by, reason: reason || null, at: nowIso() } };
    writeJob(root, next);
    return { job: next, changed: true, state: next.state, outcome: 'requested' };
  }

  function requestRequeue(root, id, opts = {}) {
    return state.withMutex(root, () => requestRequeueLocked(root, id, opts));
  }

  // The runner's `requeue` transition, inside the mutex — a sibling of `requeuePreempted` for a job
  // put back by the requeue kind. It differs in exactly two ways: NO preemption is counted (nobody was
  // preempted — `preemptions` is left alone), and the take's start is REFUNDED (`refundedStarts`) because
  // nothing judged this member's own code. The job keeps its id (so `sortOrder` returns it to the front of
  // its own level) and its `batch` record, so "the same attempt" is the record the caller already holds.
  function requeueRequested(root, id) {
    return state.withMutex(root, () => {
      const job = readJob(root, id);
      if (!job) return null;
      const timestamps = { ...(job.timestamps || {}) };
      delete timestamps.started;
      const next = {
        ...job,
        state: 'queued',
        timestamps,
        ...(typeof refundedStarts === 'function' ? { starts: refundedStarts(job) } : {}),
      };
      delete next.stopRequest;
      writeJob(root, next);
      const order = readQueue(root).order;
      const ids = order.includes(id) ? order : [...order, id];
      const jobsById = {};
      for (const queuedId of ids) jobsById[queuedId] = queuedId === id ? next : readJob(root, queuedId);
      writeQueue(root, sortOrder(ids, jobsById));
      appendMetric(root, {
        jobId: id,
        from: 'in_progress',
        to: 'queued',
        at: nowIso(),
        seconds: null,
        gateSeconds: null,
        reason: 'requeued',
      });
      return next;
    });
  }

  return { setPriority, requestPreemptFor, requeuePreempted, requestRequeue, requestRequeueLocked, requeueRequested };
}

module.exports = { createPriorityOps };
