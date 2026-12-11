'use strict';
const S = require('../state');
const mainRed = require('./02-main-red');
// THE parked-state name, from the ONE module that declares it (`lib/landing/queue-holds.js`)
// — never re-spelled here (`bin/landing-state-vocab-lint.js`). The edge is acyclic: queue-holds.js
// requires nothing from the queue facade.
const { PARKED_STATE } = require('../../queue-holds');
// The take's own class-preserving hoist, reused so `peekRunnable`'s order can never
// disagree with the take's. queue-batches.js is a leaf factory (it requires no `queue/parts`), so this
// edge is acyclic — the same reason `bin/land.js` and `queue.js` already reach it.
const { hoistRequeueFirst } = require('../../queue-batches');
const INCONCLUSIVE_MAX_ATTEMPTS = 6;



// The `land status` state cell for a job held on an INCONCLUSIVE gate — `held
// (inconclusive n/6, retry HH:MM)` in local time — or null for every other job, so a caller keeps
// the plain `<state> (<reason>)` cell and a row that never held stays byte-identical. Pure: the
// caller passes `now`, so the hold boundary is testable without the clock.
function heldCell(job, now = Date.now()) {
  if (!mainRed.heldByNotBefore(job, now)) return null;
  const at = new Date(job.retryNotBefore);
  const hh = String(at.getHours()).padStart(2, '0');
  const mm = String(at.getMinutes()).padStart(2, '0');
  const attempts = Number.isFinite(job.inconclusiveAttempts) ? job.inconclusiveAttempts : 0;
  return `held (inconclusive ${attempts}/${INCONCLUSIVE_MAX_ATTEMPTS}, retry ${hh}:${mm})`;
}

// `forJob`-style scalar reader: a non-string (or empty) field reads as absent rather than as
// `undefined`/`[object Object]` in a cell a human reads.
function textOf(value) {
  return typeof value === 'string' && value ? value : '';
}

// A HANDED-OFF job's outcome is
// not here — it is on the integrator — so a BARE `forwarded` cell leaves an operator with no way to
// see where the work went. Name the integrator and the integrator job that holds the outcome, plus the
// age of the hand-off, so the operator can tell a forward moving now from one that has been sitting for
// hours. A remote HOLD (`forwarded.remoteHold`, written by the forward arm) is called out in the same
// cell instead of being invisible. Null when the record names nothing — an older binary's job, or a
// forward still being written — so the caller keeps the plain `<state> (<reason>)` cell.
function forwardedCell(job, now) {
  const forwarded = job.forwarded && typeof job.forwarded === 'object' ? job.forwarded : {};
  const integrator = textOf(forwarded.integrator);
  const integratorJobId = textOf(forwarded.integratorJobId);
  if (!integrator && !integratorJobId) return null;
  const observedAt = Date.parse(textOf(forwarded.observedAt) || textOf(job.timestamps && job.timestamps.forwarded));
  const minutes = Number.isFinite(observedAt) ? Math.max(0, Math.round((now - observedAt) / 60000)) : null;
  const hold = forwarded.remoteHold && typeof forwarded.remoteHold === 'object' ? forwarded.remoteHold : null;
  // A remote hold names WHAT the integrator held on — the conflict paths, the failing
  // tests, the gate log — the same facts a local hold's cell prints, not merely that it is held. Each
  // extra fact is appended only when the carried record has it, so a bare `{reason}` hold (an older
  // integrator) renders exactly the `, HELD (remote: <reason>)` it always did.
  const held = hold
    ? `${textOf(hold.reason) || 'conflict'}`
      + `${Array.isArray(hold.paths) && hold.paths.length ? ` on ${hold.paths.map(String).join(', ')}` : ''}`
      + `${Array.isArray(hold.failing) && hold.failing.length ? `; failing: ${hold.failing.map(String).join(', ')}` : ''}`
      + `${textOf(hold.log) ? `; log: ${textOf(hold.log)}` : ''}`
    : null;
  return `forwarded -> ${integrator || 'integrator'}${integratorJobId ? ` #${integratorJobId}` : ''}`
    + `${minutes === null ? '' : ` (${minutes}m)`}`
    + `${held ? `, HELD (remote: ${held})` : ''}`;
}

// `land status`'s state cell (bin/land.js cmdStatus): a held INCONCLUSIVE job names its hold, a
// base_broken job says it waits for main to move, every other row is `<state> (<reason>)` exactly
// as before. Lives here so bin/land.js (size-frozen) does not grow.
function stateCell(job, now = Date.now()) {
  // A job held on a dirty target checkout says WHICH paths a human has to clean — the hold
  // is invisible otherwise, and the operator's question is "what is it waiting for?".
  if (job.retryAfterTargetClean === true) {
    const paths = Array.isArray(job.holdPaths) ? job.holdPaths : [];
    return `held (target_dirty: ${paths.length ? paths.join(', ') : 'target checkout'})`;
  }
  // A mirror's forward PARKED while the integrator is unreachable says how long it has waited.
  if (job.state === 'forwarding' && job.forwardPending) {
    const since = Date.parse(job.forwardPending.firstAttemptAt);
    const minutes = Number.isFinite(since) ? Math.max(0, Math.round((now - since) / 60000)) : null;
    return `forwarding (${minutes === null ? 'parked' : `${minutes}m`}, ${job.forwardPending.attempts || 1} attempt(s))`;
  }
  // A handed-off job names the integrator that holds its outcome (see `forwardedCell`).
  // And a MIRROR whose work is HELD on the integrator (`forwarded.remoteHold`) reads the
  // same cell — the row's derived `state` is now `held`, so the test is the record, not the state word.
  if (job.state === 'forwarded' || (job.forwarded && job.forwarded.remoteHold)) {
    const cell = forwardedCell(job, now);
    if (cell) return cell;
  }
  return heldCell(job, now)
    || (job.retryAfterTargetMoves
      ? 'base_broken (waiting for main to move)'
      : `${job.state}${job.reason ? ` (${job.reason})` : ''}`);
}

// The `land status` marker for a
// job HELD for its submitter — `HELD:conflict`, plus ` (escalated: why)` once the hold escalation has
// fired (the session is gone, or it has not acted in a day). `''` for every job that is not held, so
// every other row stays byte-identical to what it printed before this change. Lives here, not in
// bin/land.js, because that file is at its file-size freeze.
//
// A PARKED job has no
// `job.hold` at all — `parkConflictHold` moves the hold into `holdHistory[]` released `how: 'parked'`
// — so reading `job.hold` alone dropped BOTH the park reason and the escalation word the moment the
// job left the queue, which is exactly when a human reads the row. For a parked job the last history
// entry is the record, and `job.parked.why` is why it left: both are rendered. Every non-parked job
// keeps the old answer (`''` unless it is held RIGHT NOW), so a released or re-tipped row is
// byte-identical to what it printed before.
function lastHoldEntry(job) {
  const history = job && Array.isArray(job.holdHistory) ? job.holdHistory : [];
  const last = history.length ? history[history.length - 1] : null;
  return last && typeof last === 'object' ? last : null;
}

function holdTag(job) {
  const held = job && job.hold && typeof job.hold === 'object' ? job.hold : null;
  // A REMOTE hold is ALREADY named in the state cell (`HELD (remote: <reason>)`), so the
  // local `HELD:<reason>` tag would print a second, redundant HELD beside it. Every local hold is
  // untouched (a local `job.hold` carries no `remote`).
  if (held && held.remote) return '';
  const hold = held || (job && job.state === PARKED_STATE ? lastHoldEntry(job) : null);
  if (!hold) return '';
  const escalated = hold.escalated && hold.escalated.why ? ` (escalated: ${hold.escalated.why})` : '';
  const parked = job.state === PARKED_STATE && job.parked && job.parked.why ? ` (parked: ${job.parked.why})` : '';
  return ` HELD:${hold.reason}${escalated}${parked}`;
}

// Rc 3 is the gate's INCONCLUSIVE verdict — a host/infrastructure abort that
// judged no test (an admission timeout; a degraded FSEvents host). It is not the
// branch's failure, so the runner holds the job for INCONCLUSIVE_RETRY_MS and retries it. Returns
// the requeued job, or null once the holds are spent: the caller then finishes it `failed` with
// reason `gate_inconclusive`, and base triage (which reruns named test files) is skipped because
// the reason names no file.
function holdInconclusive(root, job, patch = {}, metric = {}, progress = () => {}) {
  const attempts = job.inconclusiveAttempts || 0;
  if (attempts >= INCONCLUSIVE_MAX_ATTEMPTS) return null;
  progress(`job ${job.id}: gate INCONCLUSIVE (host); held ${S.INCONCLUSIVE_RETRY_MS / 60000} min, attempt ${attempts + 1}/${INCONCLUSIVE_MAX_ATTEMPTS}`);
  return mainRed.requeueInconclusive(root, job.id, patch, metric);
}

// READ-ONLY peek at the runnable order — the ids `takeNextBatch` would consider,
// in the order it would consider them. `drain` uses it to decide the window BEFORE anything is
// marked `in_progress`: whether the head job must land alone (a proven/cached tip), and whether a
// lone job should wait for company (`landing.batch.waitSeconds`). Writes nothing, takes no mutex.
function peekRunnable(root, { targetTip, exclude = null } = {}) {
  const excluded = exclude instanceof Set ? exclude : new Set(Array.isArray(exclude) ? exclude : []);
  const order = mainRed.readQueue(root).order;
  const jobsById = new Map();
  for (const id of order) jobsById.set(id, mainRed.readJob(root, id));
  const candidates = order.filter((id) => {
    const job = jobsById.get(id);
    if (!job || S.TERMINAL_STATES.includes(job.state)) return false;
    // An `in_progress` job belongs to a runner; if that runner is dead, `takeNextBatch` reaps it back
    // to `queued` and it is eligible again — the peek must not silently drop it, but it must also not
    // claim the runner would gate it in this same tick. Treat it as eligible: the reap happens under
    // the mutex immediately before the take.
    if (excluded.has(id)) return false;
    // A HELD job is not runnable — the submitter has to act first — but it is still in
    // `queue.json` and still holds its place, exactly as the base_broken/INCONCLUSIVE holds do.
    if (S.isHeld(job)) return false;
    return !mainRed.heldByTargetMove(job, targetTip) && !mainRed.heldByNotBefore(job);
  });
  // The SAME class-preserving hoist `takeNextBatch` applies, so the window `drain` sizes
  // from this peek can never disagree with the take about which job is the head — a job the land-first
  // singleton fallback requeued (`requeueFirst`) is seen first among its own class here too. Still
  // read-only: `hoistRequeueFirst` only reads `job.requeueFirst` and never writes.
  return hoistRequeueFirst(candidates, jobsById, mainRed.sortOrder);
}

// --- the runner's queue operations ------------------------------------------------------

// The ONLY way another process asks the runner to stop a job — never by writing a terminal
// state itself (the runner is the single writer of in-progress transitions). Inside the mutex, so a
// request and the runner's own checkpoint read cannot interleave. Refuses `job_terminal`: a job that
// already has an outcome has nothing left to stop.
//
// A pending `kind:'cancel'` is never DOWNGRADED to `'preempt'`: cancel is the stronger request, and
// a preempt arriving behind it must not turn a "stop and never land" into a "stop and requeue".
//
// A `blocked` job is terminal here on purpose — stopping is a RUNNER-side request, and
// there is no runner work left in a blocked job. An operator who wants a blocked job gone retires it
// instead (`retireJob` above, reached through `land cancel <id>`).
function requestStop(root, id, { kind, by = null, reason = null, forJob = null } = {}) {
  return S.state.withMutex(root, () => {
    if (kind !== 'cancel' && kind !== 'preempt') {
      throw S.landingError('stop_kind_invalid', `stop kind ${JSON.stringify(kind)} is not one of cancel, preempt`, { jobId: id, kind });
    }
    const job = mainRed.readJob(root, id);
    if (!job) throw S.landingError('job_not_found', `no landing job ${JSON.stringify(id)} in ${root}`, { jobId: id, root });
    if (S.TERMINAL_STATES.includes(job.state)) {
      throw S.landingError('job_terminal', `job ${id} is already ${job.state}`, { jobId: id, state: job.state });
    }
    // A HANDED-OFF job has no local runner to stop — its work is on the integrator —
    // so a `stopRequest` written here would sit unread while the operator believes the job is stopping.
    // Refuse, and name the integrator job that has to be stopped instead. (Not `job_terminal`: the job
    // has no outcome yet, it just has no local owner.)
    if (S.isHandedOff(job)) {
      const handoff = forwardedCell(job, Date.now());
      throw S.landingError(
        'job_forwarded',
        `job ${id} is ${job.state} — its outcome is on the integrator, not in this queue (${handoff || job.state}); stop the integrator job instead`,
        { jobId: id, state: job.state, forwarded: job.forwarded || null },
      );
    }
    const existing = job.stopRequest;
    const request = {
      kind,
      by,
      reason: reason || null,
      forJob: forJob || null,
      at: mainRed.nowIso(),
    };
    const stopRequest = existing && existing.kind === 'cancel' && kind === 'preempt' ? existing : request;
    const next = { ...job, stopRequest };
    mainRed.writeJob(root, next);
    return next;
  });
}

// Drop the lease of a runner that is provably gone. The in_progress job it left behind is
// returned to the head by `takeNextJob`, which only ever runs while we hold the lease.
function reapDeadRunner(root) {
  const record = S.lease.read(root);
  if (!record) return null;
  if (!S.lease.isDead(record)) return null;
  S.lease.reapIfDead(root);
  return record;
}

function jobOrThrow(root, id) {
  const job = mainRed.readJob(root, id);
  if (!job) throw S.landingError('job_not_found', `no landing job ${JSON.stringify(id)} in ${root}`, { jobId: id, root });
  return job;
}

// A preemption is not a verdict about this job's own code — a higher-priority job
// stopped the gate — so the start it consumed is REFUNDED here, on the facade every caller uses
// (`batch-runner.js`, `bin/land.js`). The transition itself lives in `queue-priority.js`, outside this
// module, so the refund is applied in a second (non-nested) hold rather than in its body: the
// runner is the only writer that can take a job, and it is the caller, so no take can slip between
// the two writes.
function requeuePreempted(root, id) {
  const next = S.requeuePreemptedRaw(root, id);
  if (!next) return null;
  return S.state.withMutex(root, () => {
    const job = mainRed.readJob(root, id) || next;
    const refunded = { ...job, starts: mainRed.refundedStarts(job) };
    mainRed.writeJob(root, refunded);
    return refunded;
  });
}
exports.heldCell = heldCell;
exports.stateCell = stateCell;
exports.holdTag = holdTag;
exports.holdInconclusive = holdInconclusive;
exports.peekRunnable = peekRunnable;
exports.requestStop = requestStop;
exports.reapDeadRunner = reapDeadRunner;
exports.jobOrThrow = jobOrThrow;
exports.requeuePreempted = requeuePreempted;
