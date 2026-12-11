'use strict';
// The two predicates the member-withdraw move needs. They live here rather than in
// bin/land.js, which sits exactly at its file-size ceiling (lint/file-size-baseline.json), beside the
// record they read (`stopRequest`, lib/landing/queue.js requestStop — "Stop requests").

// Should the heartbeat abort this train's controller NOW?
//
// `members` are the job records of the train in flight, as read from disk (bin/land.js reads them
// through `queue.readJob`). A null entry — a job file that vanished, or a read that failed — is not a
// member and is ignored, so one unreadable file can neither make a train look stopped nor keep a
// stopped one running.
//
//   * >= 2 members, at least one of them carrying a `kind: 'cancel'` OR a `kind: 'requeue'` request:
//     the train's verdict is already void — a PASS would land code its owner has withdrawn (the
//     chain was built from every member, lib/landing/train.js) and a FAIL would bisect the innocent —
//     so the gate is aborted at once (a group's result is void once its content changes). The
//     `requeue` kind is the same reasoning: `land requeue <job>` (or a handing-off
//     runner's stale-train requeue) pulls a member out to be run again UNHARMED, so any verdict this
//     gate reaches about the survivors is built on a chain that will not land.
//   * every member carries a request of some kind: today's rule, kept for the all-preempt case. A
//     singleton's one member satisfies it trivially, so the serial runner behaves exactly as before
//     (a singleton with a `requeue` request aborts through this same clause).
//
// Only members still `in_progress` are in flight. batch-runner.runTrain bisects INSIDE one take, so the
// runner's jobIds keep the whole original train while the requeued half sits `queued`; counting that
// half kept a singleton half's own cancel from ever aborting it (a `land cancel --force` was
// recorded but the gate ran on).
//
// A `preempt` does NOT stop a draw that is still in its ADMISSION
// (`setAdmitting` below — merge-first refresh, lints, the CAS: a minute or two). Preempt exists to cut a
// 1-3 h gate-first gate short; stopping an admission saves those minutes, throws its refresh and lint work
// away, and is what opens a long stall. The urgent job already sorts to the head and is taken next. A
// `cancel` or `requeue` still stops an admission at once, and once the draw leaves admission (a gate-first
// gate) a preempt counts exactly as before.
function shouldAbortTrain(members) {
  const present = (Array.isArray(members) ? members : []).filter((job) => Boolean(job) && job.state === 'in_progress');
  if (!present.length) return false;
  if (present.length >= 2 && present.some((job) => job.stopRequest && (job.stopRequest.kind === 'cancel' || job.stopRequest.kind === 'requeue'))) return true;
  const admitting = Boolean(admittingIds) && present.every((job) => admittingIds.has(job.id));
  return present.every((job) => Boolean(job.stopRequest) && !(admitting && job.stopRequest.kind === 'preempt'));
}

// A `preempt` stop request is a decision about a RUNNING
// job — "stop it and put it back on the queue" — so the moment the job IS back on the queue (or was
// never taken) the request names nothing left to do and is MOOT. It must never be read as a standing
// refusal to run the job: that reading stranded a job which sat `queued` carrying a
// preempt that a verifier (by `land-verifier`, reason `auto_quarantine`) had written while the job was
// `in_progress` — the runner died before its own checkpoint could consume it, and `isCandidate` then
// hid the job from every later selection.
//
// `cancel` ("never land") and `requeue` ("abort and run again") are standing intents and keep their
// meaning on any non-terminal job; only `preempt` is state-scoped this way. Callers use this both to
// IGNORE a moot request in a selection predicate and, where they hold the queue mutex, to CLEAR it.
function isMootPreempt(stopRequest, state) {
  return Boolean(stopRequest) && stopRequest.kind === 'preempt' && state !== 'in_progress';
}

// The job ids whose draw is in ADMISSION in this process right now (set and cleared around
// `admitInline` by lib/landing/train-async.js#tick), or null. Per process, like `liveTrainIds` below:
// the heartbeat that asks `shouldAbortTrain` runs in the same process as the tick that sets it.
let admittingIds = null;

function setAdmitting(ids) {
  admittingIds = Array.isArray(ids) && ids.length ? new Set(ids) : null;
}

// Is `job` in flight as a member of a RUNNING train of two or more? The lease record is what
// says a train is running — the runner refreshes its `jobIds` on every heartbeat — so
// `land cancel` may take the withdraw path only while the runner advertises this job as one of its
// members. A singleton job (no batch, or a batch of one) is never a batch member, and the refusal it
// keeps is the one that protects a running gate of its own (`--force`).
//
// `jobIds` is additive. A lease written by an older runner has no `jobIds`, and this answers
// false for it — that runner predates batch members, would not honour the request, and would clobber
// whatever state we wrote, which is exactly the refusal `cmdCancel` keeps for it.
function isBatchMemberInFlight(job, leaseRecord) {
  if (!job || !leaseRecord) return false;
  const members = job.batch && Array.isArray(job.batch.members) ? job.batch.members : null;
  if (!members || members.length < 2) return false;
  const jobIds = Array.isArray(leaseRecord.jobIds) ? leaseRecord.jobIds : null;
  return Boolean(jobIds) && jobIds.includes(job.id);
}

// The members of the gate-first train THIS process is running right now,
// or null when none is in flight. The drain loop comes back to `takeNextBatch` while its own train is
// still gating (the train is a background proof producer), and the reap there — which exists to recover
// work from a runner that DIED mid-gate — must not touch them (`queue-batches.js` reads this).
//
// A per-PROCESS record, and deliberately not the lease's `jobIds`: the lease is refreshed by the drain
// loop once per TICK (`bin/land.js`), so between a train settling and the loop's next iteration it
// still advertises that train's members — a settled train's members read as "in flight" and would be
// held out of the draw forever. This record is set and cleared by the lifecycle that owns the train
// (`lib/landing/train-async.js`, `start`/settle), so it can only ever describe a train this process is
// actually running. A dead runner's `in_progress` leftovers are therefore reaped exactly as before,
// because this process has no train and answers null.
let liveTrainIds = null;

// The lifecycle's own write: the member ids of the train it just put in flight.
function setLiveTrain(ids) {
  liveTrainIds = Array.isArray(ids) ? ids.slice() : null;
}

function liveTrainJobIds() {
  return liveTrainIds ? liveTrainIds.slice() : null;
}

module.exports = { shouldAbortTrain, isMootPreempt, isBatchMemberInFlight, setLiveTrain, liveTrainJobIds, setAdmitting };
