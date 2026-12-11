'use strict';
const S = require('../state');
const maxUnchanged = require('../parts/01-max-unchanged');
const mainRed = require('../parts/02-main-red');
const pheldCell = require('../parts/03-held-cell');
// The ONE trust predicate — `isEnforcing()` decides whether a `repo_not_trusted` code
// means anything at all in this process (contract rule 2: no enforcement ⇒ no hold, no refusal).
const trustedRepos = require('../../../trusted-repos');
const PRIORITY_REASON_MAX = 200;
const BASE32 = '0123456789abcdefghjkmnpqrstvwxyz';
const MAIN_RED_LINE_MAX = 5;
const INCONCLUSIVE_MAX_ATTEMPTS = 6;


// Job and queue state operations for the landing queue.
//
// All state lives under `<git-common-dir>/landing/` (`state.js`), shared by every worktree of
// the repository. `queue.json` is the single ordering authority — its `order` array holds the id of
// every job this box can still act on (the ACTIVE states): every NON-TERMINAL job EXCEPT the
// handed-off pair (`forwarded`/`forwarding`), which `forward.js` filters out of the order on every
// hand-off (the mirror rule included). It is sorted: the `in_progress` ids first in their existing
// relative order, then
// the `queued` ids with the `kind: 'sync'` publish jobs ahead of every lane job (to avoid publish
// starvation), then by priority rank descending (`normal` <
// `high` < `urgent`) and, within a level, by arrival (the id ascending) — and each
// job's own `<id>.json` carries its state.
// Every mutation of that pair happens inside `state.withMutex`, so two `land` processes can never
// interleave a read-modify-write of the queue.
//
// There is no daemon and no scheduler: the runner is whichever `land` process holds the lease
// in `lease.js`, and this module is the state machine it drives. No git, no spawn, no config here.





S.state = require('../../state');
S.lease = require('../../lease');
{ const __split_t = require('../../git'); S.landingError = __split_t.landingError;
  // The ref reader the queue-owned retry's tip fallback uses, taken from the SAME
  // `lib/landing/git.js` every other landing module reads refs with. `lib/landing/*` is skipped by
  // `bin/main-thread-lint.js`, and the read itself is synchronous git — not a new fs call here.
  S.revParseOrNull = __split_t.revParseOrNull; }
{ const __split_t = require('../../../env-flags'); S.intFlag = __split_t.intFlag; S.strFlag = __split_t.strFlag; }

{ const __split_t = require('../../queue-sync-claims'); S.createSyncClaims = __split_t.createSyncClaims; }
{ const __split_t = require('../../queue-priority'); S.createPriorityOps = __split_t.createPriorityOps; }
{ const __split_t = require('../../queue-batches'); S.createBatches = __split_t.createBatches; }
{ const __split_t = require('../../queue-read-models'); S.createReadModels = __split_t.createReadModels; }
// The landing HOLDER — `holdJob` /
// `releaseHold` / `appendTransition`, the two verdict writers and the preview sweep that drives them.
// `./queue-holds` is a pure FACTORY: it requires nothing from this module, so the dependency edge is
// one-way (`queue.js -> queue-holds.js`) and `../../tools/dependency-lint.js` sees no cycle. The bound
// functions are built once below, next to the other split modules, and re-exported here — callers
// (`bin/land.js`, `batch-runner.js`, CTM) reach the holder through THIS facade. The two writers here
// that already own the mutex call the `*Locked` halves, exactly as `finishBatch` calls
// `finishJobLocked`. `isHeld` is a pure predicate that needs no queue state, so it comes straight from
// the module; every stateful writer comes from `createQueueHolds` below.
{ const __split_t = require('../../queue-holds'); S.createQueueHolds = __split_t.createQueueHolds; S.isHeld = __split_t.isHeld; S.holdTextOf = __split_t.holdTextOf; S.setQueueOwnedSeams = __split_t.setQueueOwnedSeams; }
// The same module, held by name — the pure predicates (`isRunnableJob`,
// `conflictFirstSince`, `formatAge`) are re-exported straight off it, exactly as `isHeld` is.
const queueHolds = require('../../queue-holds');

// THE canonical landing
// state vocabulary — the only place these sets may be declared (`bin/landing-state-vocab-lint.js`
// fails any other file that re-spells one). `forwarded`/`forwarding` are declared here because the
// forward path already WRITES them (`forward.js:728,893,1002`): a job whose outcome now lives on
// another box (`forwarded`) and one whose forward is parked for replay (`forwarding`). Neither is
// terminal — a terminal state means "this box has an outcome", and for a handed-off job that is not
// true until the integrator's own state is read back.
S.JOB_STATES = Object.freeze(['queued', 'in_progress', 'forwarded', 'forwarding', 'landed', 'failed', 'blocked', 'canceled', 'parked_conflict']);
// `parked_conflict` is TERMINAL — a
// conflict hold nobody acted on leaves the queue, so the runner must never pick it and `queue.json`
// drops it — but it is NOT an answer: `land status` lists it and a later `land submit` resumes it.
S.TERMINAL_STATES = Object.freeze(['landed', 'failed', 'blocked', 'canceled', 'parked_conflict']);
S.ACTIVE_STATES = Object.freeze(['queued', 'in_progress']);
// The handed-off half of the vocabulary — the filter the mirror's reconciliation sweep reads to
// decide "this job's outcome has to be re-derived from the integrator". `isHandedOff` is the ONE
// predicate over it, beside `isTerminal` (`parts/02-main-red.js:138`), so no caller re-spells either.
S.HANDED_OFF_STATES = Object.freeze(['forwarded', 'forwarding']);
S.isHandedOff = (job) => Boolean(job) && S.HANDED_OFF_STATES.includes(job.state);
// `blocked` stays
// TERMINAL — the runner must NEVER re-pick it — but it is the one terminal state a recorded,
// non-verdict transition may RETIRE (`retireJob` below). Nothing else is retirable: `landed`,
// `failed` and `canceled` are final answers, and `land cancel` keeps refusing them with
// `job_terminal`.
S.RETIRABLE_STATES = Object.freeze(['blocked']);
// The two recorded retirement reasons: an operator `land cancel`, or a newer job for the same
// branch superseding it.
S.RETIRE_KINDS = Object.freeze(['operator', 'superseded']);

// The three terminality partitions a
// reader used to re-slice out of TERMINAL_STATES by hand — each is now a NAMED predicate HERE, the
// canonical owner, so a tenth state forces a decision in ONE place instead of silently moving three
// behaviours in three directions. The three concepts are genuinely different and are NOT collapsed
// into one set: settled-for-reporting, failed, and wait-resolving.
//
// settled-for-reporting (stats.js `WINDOW_STATES`): a countable OUTCOME. `blocked`/`parked_conflict`
// are terminal but their work is NOT finished, so a reporting window must not count them.
S.SETTLED_FOR_REPORTING_STATES = Object.freeze(S.TERMINAL_STATES.filter((state) => state !== 'blocked' && state !== 'parked_conflict'));
S.isSettledForReporting = (state) => S.SETTLED_FOR_REPORTING_STATES.includes(state);
// failed (batch-loop.js `JOB_FAILED_STATES`): terminal and NOT `landed` — `canceled` counts as failed.
S.FAILED_STATES = Object.freeze(S.TERMINAL_STATES.filter((state) => state !== 'landed'));
S.isFailedState = (state) => S.FAILED_STATES.includes(state);
// wait-resolving (landing-job-of.js `WAIT_RESOLVED_STATES`): EVERY terminal state — a wait is resolved
// the moment this box has an outcome, whatever it is.
S.WAIT_RESOLVED_STATES = S.TERMINAL_STATES;
S.isWaitResolved = (state) => S.TERMINAL_STATES.includes(state);

// Three named levels, ascending rank. There is no numeric form and no `low`.
S.PRIORITIES = Object.freeze(['normal', 'high', 'urgent']);
// A non-empty reason of at most this many characters is required for high and urgent.


// Sortable id (no deps): 10 Crockford-base32 characters of the submit timestamp (50 bits ≈ 35k
// years of milliseconds) followed by 6 random characters. Lexicographic order of the id IS arrival
// order, and two processes submitting in the same millisecond still cannot collide.




// The metrics-schema version an `event` row carries. A transition row stays at
// `state.CONTRACT`; an event row is contract 2, which is what the metrics-shape invariant reads.


// The main-green debt, recorded instead of hidden. A `landed_base_red`
// promotion writes ONE record per base-red file at `<landing>/main-red/<sha256(file)>.json` — the file
// name is the key, so the same red file seen by ten batches is one record, and `land status` can list
// them without reading every job.
//
// Idempotent: the FIRST sighting keeps `firstSeen` and the base it was measured on (main has not been
// fixed in between), every later one moves `lastSeen` and bumps `count`. `by` is the bounded list of
// batches/jobs that saw it red, newest last — evidence, never a verdict on who owns the file; a
// pre-existing red is a diagnosis, never an exemption, so nothing here quarantines or reverts.


// How many files one status line lists before it summarizes (a red main can carry a whole phase's worth).


// The runner's
// gate_inconclusive transition, inside the mutex, beside `requeueBaseBroken`. The gate's exit 3 is
// its INCONCLUSIVE verdict — a host/infrastructure abort (admission timeout, a degraded FSEvents
// host) with NO test verdict — so it is neither this branch's failure nor a reason to
// re-gate immediately. The job goes back to `queued` in its own place carrying `retryNotBefore`, a
// wall-clock hold `takeNextJob`/`peekRunnable`/`takeNextBatch` honour until it passes, and
// `inconclusiveAttempts` counts the holds ACROSS them so a persistent fault still surfaces (the
// runner finishes the job `failed/gate_inconclusive` once the cap is reached). The ONE metrics line
// copies the `requeueBaseBroken` shape with `reason: 'gate_inconclusive'`.
S.INCONCLUSIVE_RETRY_MS = 10 * 60_000;


// --- split modules -----------------------------------------------------------------------------
// Each factory is called EXACTLY ONCE, here: after every facade function declaration it closes over
// (function declarations hoist, so this position is safe) and before `module.exports` reads the
// bindings. Every dependency is named explicitly, nothing below runs landing work at import time,
// and no module requires `./queue` back (no cycle). The exported names and object shape are
// unchanged; each moved group keeps its own body and comments in its own file.
{ const __split_t = S.createSyncClaims({
  readJob: mainRed.readJob, readQueue: mainRed.readQueue, jobFile: mainRed.jobFile, enqueueLocked: mainRed.enqueueLocked, retireSupersededLocked: mainRed.retireSupersededLocked,
}); S.claimSyncJob = __split_t.claimSyncJob; }
{ const __split_t = S.createPriorityOps({
  readJob: mainRed.readJob, readQueue: mainRed.readQueue, writeJob: mainRed.writeJob, writeQueue: mainRed.writeQueue, appendMetric: mainRed.appendMetric, sortOrder: mainRed.sortOrder, priorityOf: mainRed.priorityOf, nowIso: mainRed.nowIso,
  TERMINAL_STATES: S.TERMINAL_STATES, PRIORITIES: S.PRIORITIES,
  // The `requeue` stop kind's own transition refunds the take (`refundedStarts`), so the writer
  // needs the same helper every other non-verdict requeue path already passes in.
  refundedStarts: mainRed.refundedStarts,
}); S.setPriority = __split_t.setPriority; S.requestPreemptFor = __split_t.requestPreemptFor; S.requeuePreemptedRaw = __split_t.requeuePreempted; S.requestRequeue = __split_t.requestRequeue; S.requeueRequested = __split_t.requeueRequested; }

{ const __split_t = S.createBatches({
  readQueue: mainRed.readQueue, readJob: mainRed.readJob, writeJob: mainRed.writeJob, writeQueue: mainRed.writeQueue, appendMetric: mainRed.appendMetric, sortOrder: mainRed.sortOrder, nowIso: mainRed.nowIso, newBatchId: mainRed.newBatchId,
  heldByTargetMove: mainRed.heldByTargetMove, heldByNotBefore: mainRed.heldByNotBefore, heldByTargetDirty: mainRed.heldByTargetDirty, isHeld: S.isHeld, TERMINAL_STATES: S.TERMINAL_STATES,
  // The start cap, its reading, the refund the non-verdict paths apply, and the terminal
  // write the cap needs (`finishJobLocked` is mutex-FREE by design: `takeNextBatch` already holds that
  // mutex).
  maxUnchangedStarts: maxUnchanged.maxUnchangedStarts, startsForTip: maxUnchanged.startsForTip, refundedStarts: mainRed.refundedStarts, finishJobLocked: mainRed.finishJobLocked,
  // The trust-hold release every take performs (`releaseTrustHoldsLocked` is
  // mutex-FREE for the same reason `finishJobLocked` is). The holder itself is built a few lines BELOW
  // this one, so the reference is resolved when a take actually runs, never at wiring time.
  releaseTrustHoldsLocked: (root) => S.releaseTrustHoldsLocked(root),
  // And the second automatic release — a queue-owned `gate_failed` hold whose
  // failure is STALE is released on the take, so a job the queue submitted itself never waits on a
  // person who does not exist. Mutex-FREE for the same reason, and resolved lazily for the same reason.
  releaseQueueOwnedHoldsLocked: (root, targetTip) => S.releaseQueueOwnedHoldsLocked(root, targetTip),
}); S.hasConflictPaths = __split_t.hasConflictPaths; S.takeNextBatch = __split_t.takeNextBatch; S.takeNextJob = __split_t.takeNextJob; }
{ const __split_t = S.createReadModels({ priorityOf: mainRed.priorityOf, priorityRank: mainRed.priorityRank, listJobs: mainRed.listJobs }); S.median = __split_t.median; S.jobSummary = __split_t.jobSummary; S.priorityReasonOf = __split_t.priorityReasonOf; S.priorityStarvationCount = __split_t.priorityStarvationCount; S.runnerSummary = __split_t.runnerSummary; S.statusJobs = __split_t.statusJobs; S.remoteHoldDetail = __split_t.remoteHoldDetail; }
// The holder, built once with the queue writers it needs injected.
// `updateJob` / `finishJob` are in the list because the preview sweep and the singleton conflict
// verdict moved here from `bin/land.js` (which is at its file-size ceiling). `isHeld` needs nothing,
// so it stays a plain export of the module itself.
{ const __split_t = S.createQueueHolds({
  readJob: mainRed.readJob, readQueue: mainRed.readQueue, writeJob: mainRed.writeJob, writeQueue: mainRed.writeQueue, listJobs: mainRed.listJobs, updateJob: mainRed.updateJob, appendMetric: mainRed.appendMetric, finishJob: mainRed.finishJob,
  withMutex: S.state.withMutex,
  // The NON-BLOCKING twin, so the CTM main-thread hold writers below (`*Async`) never sleep on the
  // landing runner's synchronous hold. The runner/CLI keep the sync `withMutex` above.
  withMutexAsync: S.state.withMutexAsync, nowIso: mainRed.nowIso, TERMINAL_STATES: S.TERMINAL_STATES,
  // The tip fallback for a queue-owned `gate_failed` hold whose caller passed no tip —
  // the same ref reader as every other landing module.
  revParseOrNull: S.revParseOrNull,
  // `finishJobLocked` is the mutex-free terminal write the
  // `superseded_green` cancel needs (this factory is called from inside `state.withMutex`).
  finishJobLocked: mainRed.finishJobLocked,
  // `writeFixRequest` and `stillRed` are DELIBERATELY NOT passed here —
  // they are handed in LATE, through `S.setQueueOwnedSeams` below, see the note under the factory.
}); S.appendTransition = __split_t.appendTransition; S.holdJob = __split_t.holdJob; S.holdJobLocked = __split_t.holdJobLocked; S.releaseHold = __split_t.releaseHold; S.releaseHoldLocked = __split_t.releaseHoldLocked; S.markHoldEscalated = __split_t.markHoldEscalated; S.parkConflictHold = __split_t.parkConflictHold; S.resumeParkedBranch = __split_t.resumeParkedBranch; S.parkedRows = __split_t.parkedRows; S.parkedLines = __split_t.parkedLines; S.statusCounts = __split_t.statusCounts; S.conflictVerdict = __split_t.conflictVerdict; S.sweepConflictPreviews = __split_t.sweepConflictPreviews; S.isSettledForWaiter = __split_t.isSettledForWaiter; S.waiterLine = __split_t.waiterLine;
  // The NON-BLOCKING twins (exported on the facade so CTM's main-thread callers reach them).
  S.holdJobAsync = __split_t.holdJobAsync; S.releaseHoldAsync = __split_t.releaseHoldAsync; S.markHoldEscalatedAsync = __split_t.markHoldEscalatedAsync; S.parkConflictHoldAsync = __split_t.parkConflictHoldAsync;
  // The trust-hold release the queue tick drives, taken from the SAME
  // holder factory as every other hold writer above (`queue-batches.js` calls the `*Locked` half from
  // inside its own mutex; the unlocked half is the runner's).
  S.releaseTrustHolds = __split_t.releaseTrustHolds; S.releaseTrustHoldsLocked = __split_t.releaseTrustHoldsLocked;
  // The same pair for the queue-owned `gate_failed` hold — `queue-batches.js` calls the
  // `*Locked` half from inside its own mutex on every take.
  S.releaseQueueOwnedHolds = __split_t.releaseQueueOwnedHolds; S.releaseQueueOwnedHoldsLocked = __split_t.releaseQueueOwnedHoldsLocked; }

// WHY THE TWO SEAMS ARE SET LATE RATHER THAN INJECTED ABOVE. `writeFixRequest`
// and `stillRed` live in `lib/landing/fix-request.js` and
// `lib/landing/queue-owned-policy.js`, and the only place this holder factory is built is INSIDE the
// queue load graph (`queue.js` -> `queue/init/01.js` -> `queue-holds.js`). A static `require` of
// fix-request from any file in that graph closes a cycle
// (`queue/init/01 -> queue -> gate -> runtime-pin -> runner-code -> stats -> fix-request -> ...`), which
// `lint/dependency-baseline.json` allows ZERO of (an only-down file, not editable here).
//
// So they are handed in from OUTSIDE the graph: `lib/landing/queue-owned-policy.js#configureQueueOwned`
// is called once, with this facade, by `lib/landing/batch-runner/init/01.js`, and calls
// `S.setQueueOwnedSeams` (published above) with the real writer and reader. `queue-holds.js` reads the
// pair at CALL time (`queueOwnedSeam`), so a boot that never configures them keeps the pre-fix
// behaviour: a job that reaches two distinct failed tips records `queue_owned_fix_request_unwired` on
// its metrics instead of losing the escalation silently, and a quarantine hold is released on the tip
// move.

// A job whose repository is not trusted is HELD with reason
// `repo_not_trusted` — never dropped and never failed terminally — and proceeds automatically on the
// next queue tick after the repo becomes trusted. It reuses the ONE holder (`holdJob`), so the job
// keeps `state: 'queued'`, keeps its position in `queue.json`'s order, and `land status` / the queue
// view show it through `job.hold.reason` exactly like every other hold. The runner-side call site
// catches `landingError('repo_not_trusted')` from `loadTargetLandingConfig()` and calls this; the
// release is `releaseTrustHolds` (above), driven by the queue tick itself.
function holdRepoNotTrusted(root, id, { repoRoot = null, trustDir = null, by = 'trust' } = {}) {
  return S.holdJob(root, id, {
    reason: 'repo_not_trusted',
    paths: repoRoot ? [String(repoRoot)] : [],
    trustDir: trustDir ? String(trustDir) : null,
    base: null,
    failing: [],
    log: null,
    by,
  });
}

// The runner's entry point for a job whose repository is not trusted.
// A QUEUED job is HELD — never dropped and never failed terminally — and the next tick runs it once
// its directory is trusted. A job the ONE holder cannot hold (a `kind: 'sync'` publish job has no
// submitter to act on a hold, and a terminal job is already settled) keeps the runner's ordinary
// treatment: a terminal `failed` with the same typed code. Falling through to "return the job
// unheld" instead would re-take and re-refuse it on every tick — a busy loop, not a hold.
//
// ONLY WHILE ENFORCEMENT IS ON (contract rule 2). With `repo_trust_enforce` off — the ordinary state of
// a CTM that has never written the flag, and every state where the read failed — NOTHING produces this
// code (the trust-gated loaders answer `trusted`), and a stray one keeps the pre-enforcement disposition: a
// terminal `failed` with the typed code recorded, exactly as `bin/land.js#runJob` fails any unknown
// code. No hold is ever created, so no job waits for a flag that is not set.
function holdOrFailRepoNotTrusted(root, job, error) {
  const held = trustedRepos.isEnforcing() ? holdRepoNotTrusted(root, job.id, { repoRoot: error.repoRoot, trustDir: error.configDir }) : null;
  if (held && held.hold) return held;
  return mainRed.finishJob(root, job.id, {
    state: 'failed',
    reason: null,
    error: { code: 'repo_not_trusted', message: error.message },
    timestamps: { ...job.timestamps, gated: mainRed.nowIso() },
  });
}

// The read-only half: is any job in this store held because its repository
// is not trusted? `bin/land.js`'s drain loop asks this before it stops, so a live runner keeps polling
// (and keeps releasing, above) instead of exiting on a queue whose only work is waiting for trust.
function hasRepoTrustHolds(root) {
  return mainRed.listJobs(root).some((job) => Boolean(job) && Boolean(job.hold) && job.hold.reason === 'repo_not_trusted');
}

S.__module.exports = {
  JOB_STATES: S.JOB_STATES,
  TERMINAL_STATES: S.TERMINAL_STATES,
  ACTIVE_STATES: S.ACTIVE_STATES,
  // The handed-off vocabulary and its predicate, exported beside the other sets so the
  // mirror sweep, the read models and `land status` all read ONE declaration.
  HANDED_OFF_STATES: S.HANDED_OFF_STATES,
  isHandedOff: S.isHandedOff,
  // The three terminality partitions, each a NAMED predicate here so
  // stats.js / batch-loop.js / landing-job-of.js stop re-slicing TERMINAL_STATES by hand.
  SETTLED_FOR_REPORTING_STATES: S.SETTLED_FOR_REPORTING_STATES,
  isSettledForReporting: S.isSettledForReporting,
  FAILED_STATES: S.FAILED_STATES,
  isFailedState: S.isFailedState,
  WAIT_RESOLVED_STATES: S.WAIT_RESOLVED_STATES,
  isWaitResolved: S.isWaitResolved,
  // THE parked-state name, re-exported from the holder that owns the park write
  // (`lib/landing/queue-holds.js:44`) so `lib/program/attention-sweeps.js` compares against one
  // constant instead of its own copy.
  PARKED_STATE: queueHolds.PARKED_STATE,
  RETIRABLE_STATES: S.RETIRABLE_STATES,
  RETIRE_KINDS: S.RETIRE_KINDS,
  PRIORITIES: S.PRIORITIES,
  PRIORITY_REASON_MAX,
  BASE32,
  nowIso: mainRed.nowIso,
  newJobId: mainRed.newJobId,
  newBatchId: mainRed.newBatchId,
  jobsDir: mainRed.jobsDir,
  jobFile: mainRed.jobFile,
  queueFile: mainRed.queueFile,
  metricsDir: mainRed.metricsDir,
  verdictsDir: mainRed.verdictsDir,
  logsDir: mainRed.logsDir,
  trainsDir: mainRed.trainsDir,
  ensureLogsDir: mainRed.ensureLogsDir,
  readQueue: mainRed.readQueue,
  writeQueue: mainRed.writeQueue,
  readJob: mainRed.readJob,
  writeJob: mainRed.writeJob,
  listJobs: mainRed.listJobs,
  appendMetric: mainRed.appendMetric,
  isTerminal: mainRed.isTerminal,
  isActive: mainRed.isActive,
  priorityOf: mainRed.priorityOf,
  priorityRank: mainRed.priorityRank,
  sortOrder: mainRed.sortOrder,
  activeJobFor: mainRed.activeJobFor,
  ownActiveJob: mainRed.ownActiveJob,
  enqueue: mainRed.enqueue,
  claimSyncJob: S.claimSyncJob,
  retipQueuedJob: mainRed.retipQueuedJob,
  recordChained: mainRed.recordChained,
  setPriority: S.setPriority,
  requestStop: pheldCell.requestStop,
  requestPreemptFor: S.requestPreemptFor,
  // The third stop kind's writer and its runner-side transition, beside the preempt pair.
  requestRequeue: S.requestRequeue,
  requeueRequested: S.requeueRequested,
  requeuePreempted: pheldCell.requeuePreempted,
  // A skipped member's requeue (train conflict) — the job record only, its start refunded.
  requeueSkipped: mainRed.requeueSkipped,
  // The `repo_not_trusted` hold, built on the one holder, plus its release —
  // driven by the queue tick itself (`takeNextBatch`) and readable by the drain loop's stop decision.
  holdRepoNotTrusted,
  holdOrFailRepoNotTrusted,
  hasRepoTrustHolds,
  releaseRepoTrustHolds: S.releaseTrustHolds,
  // The queue-owned predicate and the second automatic
  // release — a `gate_failed` hold the QUEUE owns is released when the target tip moves past the tip
  // the job failed on, so a job the queue submitted itself never waits on a person who does not exist.
  isQueueOwned: queueHolds.isQueueOwned,
  releaseQueueOwnedHolds: S.releaseQueueOwnedHolds,
  releaseQueueOwnedHoldsLocked: S.releaseQueueOwnedHoldsLocked,
  // The late-bound configuration point for the two seams this graph may not require
  // (`lib/landing/queue-owned-policy.js#configureQueueOwned` is its one caller, from the runner).
  setQueueOwnedSeams: S.setQueueOwnedSeams,
  requeueBaseBroken: mainRed.requeueBaseBroken,
  INCONCLUSIVE_RETRY_MS: S.INCONCLUSIVE_RETRY_MS,
  INCONCLUSIVE_MAX_ATTEMPTS,
  requeueInconclusive: mainRed.requeueInconclusive,
  // The target_dirty hold, its flag, and the runnability predicate that
  // skips a held job while the paths git named are still dirty in the target's checkout.
  targetDirtyHoldEnabled: maxUnchanged.targetDirtyHoldEnabled,
  holdTargetDirty: mainRed.holdTargetDirty,
  resolveTargetDirty: mainRed.resolveTargetDirty,
  heldByTargetDirty: mainRed.heldByTargetDirty,
  hasTargetDirtyHold: mainRed.hasTargetDirtyHold,
  heldByTargetMove: mainRed.heldByTargetMove,
  heldByNotBefore: mainRed.heldByNotBefore,
  heldCell: pheldCell.heldCell,
  stateCell: pheldCell.stateCell,
  holdTag: pheldCell.holdTag,
  holdInconclusive: pheldCell.holdInconclusive,
  priorityStarvationCount: S.priorityStarvationCount,
  positionOf: mainRed.positionOf,
  updateJob: mainRed.updateJob,
  finishJob: mainRed.finishJob,
  retireJob: mainRed.retireJob,
  retireSupersededForBranch: mainRed.retireSupersededForBranch,
  finishBatch: mainRed.finishBatch,
  recordBatchMetric: mainRed.recordBatchMetric,
  // Merge-first's admission and verifier rows.
  recordAdmissionMetric: mainRed.recordAdmissionMetric,
  recordVerifyMetric: mainRed.recordVerifyMetric,
  recordVerifyCulpritMetric: mainRed.recordVerifyCulpritMetric,
  recordRefusal: mainRed.recordRefusal,
  refusalsToday: mainRed.refusalsToday,
  requeueHalf: mainRed.requeueHalf,
  ejectMembers: mainRed.ejectMembers,
  // The main-red ledger and the one-shot re-gate marker.
  MAIN_RED_LINE_MAX,
  mainRedDir: mainRed.mainRedDir,
  mainRedFile: mainRed.mainRedFile,
  recordMainRed: mainRed.recordMainRed,
  listMainRed: mainRed.listMainRed,
  mainRedLine: mainRed.mainRedLine,
  mainRedClosedDir: mainRed.mainRedClosedDir,
  mainRedClosedFile: mainRed.mainRedClosedFile,
  closeMainRed: mainRed.closeMainRed,
  listMainRedClosed: mainRed.listMainRedClosed,
  recordLandBaseRed: mainRed.recordLandBaseRed,
  markNoFailFast: mainRed.markNoFailFast,
  hasConflictPaths: S.hasConflictPaths,
  // The holder — `land status`, `memda_landing_status`, the preview sweep
  // and CTM's escalation sweep (`markHoldEscalated`) all reach it through here, the same facade rule
  // as every other queue operation.
  isHeld: S.isHeld,
  // The runnable predicate the status counts and the ETA share.
  isRunnableJob: queueHolds.isRunnableJob,
  conflictFirstSince: queueHolds.conflictFirstSince,
  formatAge: queueHolds.formatAge,
  holdTextOf: S.holdTextOf,
  isSettledForWaiter: S.isSettledForWaiter,
  waiterLine: S.waiterLine,
  holdJob: S.holdJob,
  releaseHold: S.releaseHold,
  markHoldEscalated: S.markHoldEscalated,
  // The NON-BLOCKING twins the CTM main thread uses (conflict-escalate, attention-sweeps,
  // queue-self-check-act) — the runner/CLI keep the sync trio above.
  holdJobAsync: S.holdJobAsync,
  releaseHoldAsync: S.releaseHoldAsync,
  markHoldEscalatedAsync: S.markHoldEscalatedAsync,
  // The conflict-hold expiry, the resume link, and the parked/status readers.
  parkConflictHold: S.parkConflictHold,
  parkConflictHoldAsync: S.parkConflictHoldAsync,
  resumeParkedBranch: S.resumeParkedBranch,
  parkedRows: S.parkedRows,
  parkedLines: S.parkedLines,
  statusCounts: S.statusCounts,
  appendTransition: S.appendTransition,
  conflictVerdict: S.conflictVerdict,
  sweepConflictPreviews: S.sweepConflictPreviews,
  peekRunnable: pheldCell.peekRunnable,
  takeNextJob: S.takeNextJob,
  takeNextBatch: S.takeNextBatch,
  // The start cap, its reading, and the refund the non-verdict requeue paths apply
  // — exported so the requeue-path invariant and the cap arithmetic are testable without a runner.
  maxUnchangedStarts: maxUnchanged.maxUnchangedStarts,
  startsForTip: maxUnchanged.startsForTip,
  refundedStarts: mainRed.refundedStarts,
  reapDeadRunner: pheldCell.reapDeadRunner,
  median: S.median,
  jobSummary: S.jobSummary,
  // The MIRROR job's remote-hold derivation, exported so `bin/land.js` (file-size
  // frozen) can read it for the row's `hold` field in the same one line it already had.
  remoteHoldDetail: S.remoteHoldDetail,
  runnerSummary: S.runnerSummary,
  statusJobs: S.statusJobs,
  jobOrThrow: pheldCell.jobOrThrow,
};