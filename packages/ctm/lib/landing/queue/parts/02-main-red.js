'use strict';
const S = require('../state');
const maxUnchanged = require('./01-max-unchanged');
const executionProgress = require('../../execution-progress');
const provenance = require('../../provenance');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const BASE32 = '0123456789abcdefghjkmnpqrstvwxyz';
const ID_TIME_CHARS = 10;
const ID_RANDOM_CHARS = 6;
const EVENT_CONTRACT = 2;
const MAIN_RED_DIR = 'main-red';
const MAIN_RED_BY_MAX = 20;
const MAIN_RED_LINE_MAX = 5;



// (lead review): ONE start back, for the requeue paths that end a start which produced NO verdict
// about the job's own code — `requeuePreempted` (a higher-priority job stopped the gate),
// `requeueSkipped` (a train conflict skipped the member), `requeueInconclusive` (rc 3, a host abort),
// and the dead-runner reap in `queue-batches.js`. Without this, a job preempted three times is failed
// `retry_exhausted` without ever having been judged. Pure, and never below zero: returns the job's
// `starts` value unchanged when there is nothing to give back (no record, another tip, already 0).
function refundedStarts(job) {
  const starts = job && job.starts;
  if (!starts || typeof starts !== 'object') return starts;
  if (starts.tip !== job.tip) return starts;
  const count = Number.isInteger(starts.count) ? starts.count : 0;
  if (count <= 0) return starts;
  return { tip: starts.tip, count: count - 1 };
}

function nowIso(ms) {
  return new Date(ms === undefined ? Date.now() : ms).toISOString();
}

function newJobId(nowMs) {
  let value = Math.floor(nowMs === undefined ? Date.now() : nowMs);
  let stamp = '';
  for (let index = 0; index < ID_TIME_CHARS; index += 1) {
    stamp = BASE32[value % 32] + stamp;
    value = Math.floor(value / 32);
  }
  let suffix = '';
  for (const byte of crypto.randomBytes(ID_RANDOM_CHARS)) suffix += BASE32[byte % 32];
  return `${stamp}${suffix}`;
}

// the batch id, the train id of a real batch (a singleton keeps its job id). A ULID:
// 48 bits of timestamp then 80 bits of randomness, Crockford base32, so two batches built in the
// same millisecond still cannot collide and the id sorts by creation time.
function newBatchId(nowMs) {
  let value = Math.floor(nowMs === undefined ? Date.now() : nowMs);
  let stamp = '';
  for (let index = 0; index < 10; index += 1) {
    stamp = BASE32[value % 32] + stamp;
    value = Math.floor(value / 32);
  }
  let suffix = '';
  for (const byte of crypto.randomBytes(16)) suffix += BASE32[byte % 32];
  return `b-${stamp}${suffix}`;
}

// --- paths (layout, on top of state.js's SUBDIRS) ---------------------------------------

function jobsDir(root) { return path.join(root, 'jobs'); }
function jobFile(root, id) { return path.join(jobsDir(root), `${id}.json`); }
function queueFile(root) { return path.join(root, 'queue.json'); }
function metricsDir(root) { return path.join(root, 'metrics'); }
function verdictsDir(root) { return path.join(root, 'verdicts'); }
function logsDir(root) { return path.join(root, 'logs'); }
function trainsDir(root) { return path.join(root, 'trains'); }

// `landing/logs/` is not in state.js's SUBDIRS (owns that list) and is created lazily here
// because a job only needs a gate log once a gate actually runs.
function ensureLogsDir(root) {
  fs.mkdirSync(logsDir(root), { recursive: true });
  return logsDir(root);
}

// --- queue.json ------------------------------------------------------------------------------

function readQueue(root) {
  const raw = S.state.readJsonSafe(queueFile(root));
  if (!raw) return { contract: S.state.CONTRACT, order: [] };
  S.state.assertContract(raw, { file: queueFile(root) });
  const order = Array.isArray(raw.order) ? raw.order.filter((id) => typeof id === 'string') : [];
  return { contract: S.state.CONTRACT, order };
}

function writeQueue(root, order) {
  return S.state.writeJsonAtomic(queueFile(root), { contract: S.state.CONTRACT, order });
}

// --- jobs ------------------------------------------------------------------------------------

function readJob(root, id) {
  const raw = S.state.readJsonSafe(jobFile(root, id));
  if (!raw) return null;
  S.state.assertContract(raw, { file: jobFile(root, id) });
  return raw;
}

function writeJob(root, job) {
  return S.state.writeJsonAtomic(jobFile(root, job.id), job);
}

function listJobs(root) {
  let names;
  try {
    names = fs.readdirSync(jobsDir(root));
  } catch (error) {
    /* expected: no job has ever been submitted in this repository, so landing/jobs/ does not
       exist yet — an empty queue is the correct answer, never an error */
    return [];
  }
  const jobs = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const job = readJob(root, name.slice(0, -'.json'.length));
    if (job) jobs.push(job);
  }
  return jobs;
}

// One line per transition. `gateSeconds` is what ETA reads; the doc's five fields
// are all present.
//
// The `contract` default is the state contract, but an EVENT row (`refused`, `batch`) overrides it
// with the metrics-schema version of a transition row and an event row are different
// schemas in the same append-only file, and a reader can tell them apart by `contract`/`event`
// without knowing which release wrote them.
function appendMetric(root, entry) {
  fs.mkdirSync(metricsDir(root), { recursive: true });
  const file = path.join(metricsDir(root), `${nowIso().slice(0, 10)}.jsonl`);
  fs.appendFileSync(file, `${JSON.stringify({ contract: S.state.CONTRACT, ...entry })}\n`);
  return file;
}

function isTerminal(job) {
  return Boolean(job) && S.TERMINAL_STATES.includes(job.state);
}

// REVERSAL: briefly
// made a HANDED-OFF job count as ACTIVE here, so a resubmit of a `forwarded` branch resolved to the job
// already in flight instead of minting a second one. That overrode a deliberate, tested contract owned
// by another lane — "a forwarded job
// is visible to `land status` here and is NOT active, so a later submit makes its own job" — and it
// removed the operator's resubmit-as-recovery path, which is how the incident itself was recovered. It
// also changed `lib/landing/submit.js`'s behaviour (the `tip_not_descendant` refusal and the chain path
// both read this predicate). A mirror's job has left this box: the queue HERE is not working on it.
// Restored to ACTIVE_STATES only.
function isActive(job) {
  return Boolean(job) && S.ACTIVE_STATES.includes(job.state);
}

// --- priority -----------------------------------------------------------

// a job with no `priority`, or with a value outside the enum, is `normal` — every job written
// before this change, and any job written by an older binary, keeps working unchanged.
function priorityOf(job) {
  const value = job && job.priority;
  return S.PRIORITIES.includes(value) ? value : 'normal';
}

function priorityRank(job) {
  return S.PRIORITIES.indexOf(priorityOf(job));
}

function jobFrom(jobsById, id) {
  if (!jobsById) return null;
  if (typeof jobsById.get === 'function') return jobsById.get(id) || null;
  return jobsById[id] || null;
}

// the one job kind that is not a lane batch —
// the auto-publish job that pushes the target to origin (`sync-cli.js` `syncJobRecord`). It is
// enqueued AFTER the land that produced it, so its id is the newest in the queue and arrival order
// alone always puts the next lane batch, and its whole bisection ladder, in front of it; the target
// then moves again under it and the publish never wins. `sortOrder` is the single ordering authority
// every take reads, so the rule belongs here.
function isPublishJob(job) {
  return Boolean(job) && job.kind === 'sync';
}

// pure. `jobsById` maps id -> job; an id with no job file and an id whose job is terminal are
// both dropped (a terminal job is not in the queue). The result is the canonical order: the
// `in_progress` ids first in their existing relative order, then the rest with the publish jobs
// (`kind: 'sync'`) ahead of every lane job regardless of priority — so a queued publish is taken
// before the next lane batch — and, among jobs of the same publish-ness, by rank descending, then by
// id ascending (the id is arrival-sortable, queue.js:28-30). Publish jobs among themselves keep
// priority-then-arrival, so an operator's `land priority` still orders them.
function sortOrder(ids, jobsById) {
  const running = [];
  const queued = [];
  for (const id of ids) {
    const job = jobFrom(jobsById, id);
    if (!job) continue;
    if (S.TERMINAL_STATES.includes(job.state)) continue;
    if (job.state === 'in_progress') running.push(id);
    else queued.push(id);
  }
  queued.sort((a, b) => {
    const jobA = jobFrom(jobsById, a);
    const jobB = jobFrom(jobsById, b);
    const byPublish = (isPublishJob(jobB) ? 1 : 0) - (isPublishJob(jobA) ? 1 : 0);
    if (byPublish !== 0) return byPublish;
    const byRank = priorityRank(jobB) - priorityRank(jobA);
    if (byRank !== 0) return byRank;
    if (a === b) return 0;
    return a < b ? -1 : 1;
  });
  return [...running, ...queued];
}

// The canonical order of the ids currently in `queue.json`, read from the job files themselves.
function sortedQueueOrder(root, ids, overrides) {
  const jobsById = {};
  for (const id of ids) {
    jobsById[id] = overrides && overrides[id] ? overrides[id] : readJob(root, id);
  }
  return sortOrder(ids, jobsById);
}

// Idempotency: the same branch at the same tip that is already queued or in_progress is not
// a second job.
function activeJobFor(root, branch, tip) {
  return listJobs(root).find((job) => job.branch === branch && job.tip === tip && isActive(job)) || null;
}

// the ACTIVE job this
// session already owns on this branch, or null. `session` null → null.
//
// This replaces `duplicateSubmitter`. A newer tip of the session's OWN job is no longer a collision —
// it is a re-tip (queued) or a chain (in progress). There is deliberately NO pid-liveness
// check: the JOB RECORD is the owner, not a process that may already have exited (a submit no longer
// drains in the foreground, so its pid is usually gone by the time anyone asks).
//
// history, kept: the refusal this replaces existed because two resumed sessions sharing one
// worktree index could race on it. That race is two `land` processes writing a checkout, so the rule
// is per (session, BRANCH) — one session landing two DIFFERENT branches from two worktrees stays
// legitimate. The over-reach removed here is that a newer tip of the session's own job was refused
// too: a re-tip writes ONLY landing state (the job file, `queue.json`, one metrics row) under the
// queue mutex and never touches a session's index, so stated reason does not apply to it.
function ownActiveJob(root, session, branch) {
  if (!session) return null;
  // the session's NEWEST active job on this branch — never merely the first one found. A
  // chain writes a job whose id is NEWER than the job it queues behind, and an id sorts by
  // arrival (newJobId, queue.js:28-30), so a third submit that descends the chain must re-tip the
  // chain's job, not the older running one. `listJobs` yields filename order, which must not be
  // relied on here — compare ids explicitly.
  let newest = null;
  for (const job of listJobs(root)) {
    if (!isActive(job) || job.branch !== branch) continue;
    if (!job.submittedBy || job.submittedBy.session !== session) continue;
    if (!newest || job.id > newest.id) newest = job;
  }
  return newest;
}

function enqueueLocked(root, job) {
  writeJob(root, job);
  const queued = readQueue(root).order;
  // the sorted place of a new job is the canonical one — an older binary's plain append and
  // this sort agree, because the end of the `queued` run IS a normal job's correct place.
  const order = sortedQueueOrder(root, [...queued, job.id], { [job.id]: job });
  writeQueue(root, order);
  appendMetric(root, {
    jobId: job.id,
    from: null,
    to: job.state,
    at: job.timestamps && job.timestamps.queued ? job.timestamps.queued : nowIso(),
    seconds: null,
    gateSeconds: null,
  });
  return { position: order.indexOf(job.id) + 1, queued: order.length };
}

function enqueue(root, job) {
  return S.state.withMutex(root, () => {
    S.state.ensureDirs(root);
    return enqueueLocked(root, job);
  });
}

function positionOf(root, id) {
  const index = readQueue(root).order.indexOf(id);
  return index === -1 ? null : index + 1;
}

// re-tip a job that has NOT started. Runs inside the SAME `state.withMutex` hold that
// `enqueue` uses, so a re-tip and the runner's `takeNextBatch` cannot interleave: either the job is
// still `queued` and this wins, or the runner already took it (`in_progress`) and the caller must
// CHAIN instead — never mutate the tip of a job a runner is gating.
//
// Only landing state is written (the job file, one metrics row) and the queue ORDER is untouched: the
// id is unchanged, and the id is what `sortOrder` sorts by arrival — so position and priority are kept
// by construction. `titleExplicit` (set on the ORIGINAL submit) preserves an author's `--title`
// across a re-tip; everything else on the record (id, priority, timestamps.queued, submittedBy) rides
// through the spread unchanged.
function retipQueuedJob(root, id, { newTip, title, conflictPreview, by = 'submit' } = {}) {
  return S.state.withMutex(root, () => {
    const job = readJob(root, id);
    if (!job) return { ok: false, state: null };
    if (job.state !== 'queued') return { ok: false, state: job.state };
    const from = job.tip;
    const at = nowIso();
    const history = Array.isArray(job.tipHistory) ? job.tipHistory : [];
    // `retip` — the branch moved to a new tip, so the completed run this record already
    // carries (recorded against the OLD tip) judged work nobody will land. The start-counter restart
    // just below is the same fact read from the cap's side; this is the one the gate-wall counter reads.
    const discardReason = discardReasonForRun(job, 'retip');
    const next = markExecutionDiscarded({
      ...job,
      tip: newTip,
      title: job.titleExplicit ? job.title : title,
      conflictPreview,
      // the start cap counts starts of ONE tip. A re-tip is a different question —
      // the work under the new tip has never been gated — so the counter restarts with it. (A re-tip is
      // also the ONE way `job.starts` may be reset without a new take; every requeue path leaves it.)
      starts: { tip: newTip, count: 0 },
      tipHistory: [...history, { tip: from, replacedAt: at, by }],
    }, discardReason);
    writeJob(root, next);
    appendMetric(root, {
      contract: EVENT_CONTRACT,
      event: 'retipped',
      jobId: id,
      from,
      to: newTip,
      session: job.submittedBy ? job.submittedBy.session : null,
      at,
    });
    if (discardReason) recordGateDiscardLocked(root, next, discardReason);
    // (a): a re-tip IS the fix the hold asked for, so the hold clears here, in the same
    // mutex hold that moved the tip — the job becomes runnable again at the same position, and the
    // session that was mid-fix is told the hold is over. The `*Locked` half, because this function
    // already holds the mutex (`state.withMutex` is not re-entrant).
    const released = job.hold ? S.releaseHoldLocked(root, id, { how: 'retip' }) : next;
    const index = readQueue(root).order.indexOf(id);
    return { ok: true, job: released || next, position: index === -1 ? null : index + 1 };
  });
}

// one row per chained follow-up. The new job is an ordinary `enqueue` (its own id and
// place); this only records that it was queued behind `after` — the session's own in-progress job —
// so a reader can reconstruct a session's chain from the metrics stream alone.
function recordChained(root, { jobId, after, session = null }) {
  return appendMetric(root, {
    contract: EVENT_CONTRACT,
    event: 'chained',
    jobId,
    after,
    session: session === undefined ? null : session,
    at: nowIso(),
  });
}

function updateJob(root, id, patch) {
  return S.state.withMutex(root, () => {
    const job = readJob(root, id);
    if (!job) return null;
    const next = { ...job, ...patch };
    writeJob(root, next);
    return next;
  });
}

// --- the discarded gate result -------------------------------------------------------
// ("Enforcement"),
// ("Discard reconciliation"),.
//
// measures hours of gate wall burned by jobs re-admitted more than once, and more on jobs
// that never landed at all — and today both can only be INFERRED (`startsPerLanded`), because a
// superseded run looks identical on disk to a productive one. Turns the inference into a counter:
// a discarded gate result is a recorded outcome, and no completed run may be silently superseded.
//
// THE FOUR REASONS (this list is CLOSED — a fifth literal is a bug, never an extension). Each
// names a DIFFERENT production transition, and none of them is an alias of another:
//   * `canceled_during_gate` — a stop request settled after the gate returned. bin/land.js's
//     `stopBeforeLanding` (checkpoints 3 and 4) and admission-stop.js's `settleStopped` both reach
//     `queue.finishJob(..., { state: 'canceled' })` with the finished run's result on the record.
//   * `train_replaced` — the target moved under every round, so the train the gate approved was
//     replaced and its result never landed: the `blocked`/`target_moving` terminal (the `cas_lost`
//     loop retrains rather than landing, on every round).
//   * `retip` — `retipQueuedJob` moved the branch to a new tip, so the completed run recorded against
//     the OLD tip judged work nobody will land.
//   * `superseded` — `retireSupersededLocked`: a newer job for the same branch retired this one, so
//     its place and its already-recorded run left the queue together.
const GATE_DISCARD_REASONS = Object.freeze(['superseded', 'train_replaced', 'canceled_during_gate', 'retip']);

// The wall the discarded run burned, in seconds, from the job's own `gateExecution` summary — `null`
// when the record cannot measure it (no summary, or a boundary that is not a finite number), and
// NEVER 0, which would read as "this run was free". The row goes out either way: an unmeasured wall
// is a fact about the evidence, not a reason to drop the discard.
function discardGateSeconds(job) {
  const summary = job && job.gateExecution;
  if (!summary) return null;
  // `typeof !== 'number'` and NOT `Number(...)`: `Number(null)` is 0 and `Number('')` is 0, so a
  // summary with a missing boundary would be measured as a zero-second run — the exact 0-reads-as-free
  // confusion this field exists to avoid.
  const { startedAt: started, finishedAt: finished } = summary;
  if (typeof started !== 'number' || typeof finished !== 'number') return null;
  if (!Number.isFinite(started) || !Number.isFinite(finished)) return null;
  const seconds = (finished - started) / 1000;
  return seconds >= 0 ? Number(seconds.toFixed(3)) : null;
}

// The run this discard is about — the gate invocation the job's summary names, or null for a record
// written by a binary that predates the summary (`runId` is nullable, never fabricated).
function discardRunId(job) {
  const summary = job && job.gateExecution;
  return summary && summary.id ? String(summary.id) : null;
}

// `null` unless this transition throws a run away. `job.gateExecution` is the evidence that a gate
// invocation was CLAIMED for this job (own proxy is "Σ job.gateExecution over non-landed"), and
// the summary's own `discarded` flag keeps ONE run from being recorded twice — a retirement that
// follows a discarded terminal row adds no second row for the same run.
//
// ONLY the two terminal states below are discards. `landed` is the result itself; a `failed` gate is
// this run's VERDICT, recorded by its own terminal row and its `verdict` (a failure is not a
// supersession) — and a job that was never gated carries no summary at all, which is why nothing here
// infers "a gate must have run" from a state.
function gateDiscardReasonFor(job, patch) {
  const summary = job && job.gateExecution;
  if (!summary || summary.discarded === true) return null;
  const state = patch && patch.state;
  if (state === 'canceled') return 'canceled_during_gate';
  if (state === 'blocked' && patch.reason === 'target_moving') return 'train_replaced';
  return null;
}

// The same decision for the two NON-terminal-family sites that know their own cause (`retip`,
// `superseded`): the reason when this record carries a run nobody has recorded a discard for yet, else
// null. One run, one row — a second retirement of the same job adds none.
function discardReasonForRun(job, reason) {
  const summary = job && job.gateExecution;
  return summary && summary.discarded !== true ? reason : null;
}

// The job-side marker ("set job.gateExecution.discarded = true"). A job with no summary is
// returned UNCHANGED: "no run" is not "a run that was thrown away".
function markExecutionDiscarded(job, reason) {
  if (!reason || !job || !job.gateExecution) return job;
  return { ...job, gateExecution: { ...job.gateExecution, discarded: true } };
}

// ONE writer. Mutex-FREE — every caller (finishJobLocked, retireJobLocked, retipQueuedJob)
// already holds the state mutex, and `state.withMutex` is not re-entrant.
//
// An out-of-enum `reason` THROWS: it is a caller bug, exactly as `retireJobLocked` treats an unknown
// retire kind, and a silent fifth literal would be invisible in an append-only store forever.
//
// The execution record write is BEST-EFFORT and reported: the metrics row above is the counter, and a
// record this process cannot read or write is not evidence that the run was not discarded. The row is
// appended FIRST so a crash between the two writes can only ever under-mark a record, never lose a
// discard from the counter.
function recordGateDiscardLocked(root, job, reason) {
  if (!GATE_DISCARD_REASONS.includes(reason)) {
    throw S.landingError(
      'gate_discard_reason_invalid',
      `gate_discarded reason ${JSON.stringify(reason)} is not one of ${GATE_DISCARD_REASONS.join(', ')}`,
      { jobId: job && job.id ? job.id : null, reason },
    );
  }
  const runId = discardRunId(job);
  const gateSeconds = discardGateSeconds(job);
  appendMetric(root, {
    contract: EVENT_CONTRACT,
    event: 'gate_discarded',
    jobId: job.id,
    runId,
    reason,
    gateSeconds,
    at: nowIso(),
  });
  // `executionMarked` is the REPORTED outcome, not decoration: the row above is the counter and this
  // says whether the run's own record could be marked beside it. A record this process cannot rewrite
  // is a telemetry gap on ONE run — never a reason to fail a terminal transition that is already on
  // disk, so the catch keeps `false` and returns rather than rethrowing.
  let executionMarked = false;
  if (runId) {
    try {
      executionMarked = executionProgress.markDiscarded(root, runId, { reason }) !== null;
    } catch (error) {
      /* REPORT: the counter is the row above; an execution record this process cannot rewrite is a
         telemetry gap, never a reason to fail the terminal transition that is already on disk */
      executionMarked = false;
    }
  }
  return { runId, reason, gateSeconds, executionMarked };
}

// Terminal transition: the job leaves the queue and one metrics line is appended. `metric` carries
// the per-transition extras (`gateSeconds`) that the ETA needs.
//
// The body is mutex-FREE (`finishJobLocked`) so a batch can write N of them under ONE hold —
// `state.withMutex` is not re-entrant, so `finishBatch` below must not call the public wrapper.
function finishJob(root, id, patch, metric = {}) {
  return S.state.withMutex(root, () => finishJobLocked(root, id, patch, metric));
}

function finishJobLocked(root, id, patch, metric = {}) {
  const job = readJob(root, id);
  const from = job ? job.state : null;
  // a terminal transition that throws a completed run away records the discard INSIDE this same
  // hold, so "the job left the queue" and "the throw-away is on the record" are one transition.
  const discardReason = gateDiscardReasonFor(job, patch);
  const next = markExecutionDiscarded({ ...(job || { id }), ...patch, id }, discardReason);
  writeJob(root, next);
  writeQueue(root, readQueue(root).order.filter((queuedId) => queuedId !== id));
  const startedAt = next.timestamps && next.timestamps.started ? Date.parse(next.timestamps.started) : NaN;
  appendMetric(root, {
    jobId: id,
    from,
    to: next.state,
    at: nowIso(),
    seconds: Number.isFinite(startedAt) ? Number(((Date.now() - startedAt) / 1000).toFixed(3)) : null,
    gateSeconds: typeof metric.gateSeconds === 'number' ? metric.gateSeconds : null,
    // the terminal row carries the same `gate` object the job file does, so a
    // later change can measure every terminal transition from the metrics stream alone.
    gate: metric.gate || null,
    // the sync (OSS/origin publish) job's terminal `landed` row carries its own verb, so the
    // scorecard routes it to `sync` from the metrics stream alone without joining the job record.
    // Every other job's row is byte-for-byte what it was.
    ...(next.kind === 'sync' && next.state === 'landed' ? { reason: 'sync' } : {}),
  });
  if (discardReason) recordGateDiscardLocked(root, next, discardReason);
  return next;
}

// retire a `blocked` job. `blocked` is terminal for the RUNNER — this
// never returns a job to the queue and never makes the runner re-pick it — but it is not a final
// answer: the job's tip may already be an ancestor of the target (the reconcile sweep), an
// operator may withdraw it (`land cancel`), or a newer job for the same branch may supersede it
// Each of those is a RECORDED transition: the job leaves the queue, `retiredBy` names the
// reason, the kind, the superseding job (or null), the actor and the prior state, and ONE metrics
// event row (`job_retired`) is appended.
//
// `verdict` is DELIBERATELY untouched: retiring a job judges nothing, exactly as settling it
// contained-in-target judges nothing — no verdict is written for a settled or retired
// job. No job file is ever deleted and there is no age-only GC — retirement is a transition, and
// the record stays on disk for the history.
//
// The body is mutex-FREE (`retireJobLocked`) so `claimSyncJob` can retire under the hold it already
// took — `state.withMutex` is not re-entrant, exactly as `finishJobLocked` is split from `finishJob`.
// the retirement ALSO records WHERE the work ended
// up, in the SAME `writeJob` as `retiredBy` — the ONE atomic write. `landedAs` is
// written only when the prober PROVES a destination (`provenance.landedAsOf` returns null on
// `detectedBy:'unknown'`), so a retire of a job nobody can account for writes exactly the record it
// wrote before this change: the field is additive, and "stays flagged" is a first-class outcome
// Nothing here changes the state machine — the job still lands in `canceled`.
//
// The prober needs a repository and a target, which a caller passes in (`cwd`/`targetTip`, or its own
// injected probes). With none supplied — every in-process caller today, including the sync claim path
// that retires under the prober reads nothing and writes no `landedAs`: the same conservative
// "no evidence, no landing" the settle paths take. The git work is bounded (constant children per
// arm, no `rev-list` walk); see lib/landing/provenance.js.
//
// T2: the prober is NOT run here for the mutex-taking entry point. It spawns 1-4 synchronous git
// children, and this body runs inside `state.withMutex` — a hold that every land operation on the
// box contends for, so adding synchronous git children to it lengthens the hold for all of them.
// `retireJob` therefore resolves the record
// BEFORE taking the hold and passes it in as `landedAs`; this body resolves it itself only when a
// mutex-free caller (the sync claim path) passes none, and that caller supplies no repository context,
// so it still runs no git at all.
function provenLandingFor(root, id, opts = {}) {
  const job = readJob(root, id);
  if (!job) return null;
  return provenance.landedAsOf(job, {
    cwd: opts.cwd, target: opts.target, targetTip: opts.targetTip,
    probe: opts.probe, cherry: opts.cherry, treeOf: opts.treeOf, declared: opts.declared, now: opts.now,
  });
}

function retireJobLocked(root, id, {
  kind, jobId = null, actor = null,
  cwd = null, target = null, targetTip = null, probe, cherry, treeOf, declared, now,
  landedAs, // already resolved by `retireJob` outside the hold (T2); undefined => resolve here
} = {}) {
  const job = readJob(root, id);
  if (!job) throw S.landingError('job_not_found', `no landing job ${JSON.stringify(id)} in ${root}`, { jobId: id, root });
  if (!S.RETIRABLE_STATES.includes(job.state)) {
    throw S.landingError('job_terminal', `job ${id} is already ${job.state}`, { jobId: id, state: job.state });
  }
  if (!S.RETIRE_KINDS.includes(kind)) {
    throw S.landingError('retire_kind_invalid', `retire kind ${JSON.stringify(kind)} is not one of ${S.RETIRE_KINDS.join(', ')}`, { jobId: id, kind });
  }
  const at = nowIso();
  // `kind: 'superseded'` is the branch's newer job replacing this one — the run this
  // record already carries never landed, so the retirement is where the discard is recorded. There is
  // deliberately no row for `kind: 'operator'` (`land cancel <id>` on a job the runner is not gating):
  // it matches none of the four reasons, and inventing a fifth literal to make it fit is exactly
  // what forbids (the gap is reported instead — report).
  const discardReason = kind === 'superseded' ? discardReasonForRun(job, 'superseded') : null;
  const next = markExecutionDiscarded({
    ...job,
    state: 'canceled',
    reason: null,
    retiredBy: { kind, jobId: jobId === undefined ? null : jobId, actor, at, priorState: job.state },
    timestamps: { ...(job.timestamps || {}), canceled: at },
  }, discardReason);
  // one write. `landedAs` travels inside the SAME record object as `retiredBy`, so a reader
  // never sees a torn record (retired without its destination, or the reverse).
  const record = landedAs === undefined
    ? provenance.landedAsOf(next, { cwd, target, targetTip, probe, cherry, treeOf, declared, now })
    : landedAs;
  const written = record ? { ...next, landedAs: record } : next;
  writeJob(root, written);
  writeQueue(root, readQueue(root).order.filter((queuedId) => queuedId !== id));
  appendMetric(root, {
    contract: EVENT_CONTRACT,
    event: 'job_retired',
    jobId: id,
    kind,
    supersededBy: jobId === undefined ? null : jobId,
    by: actor,
    at,
  });
  if (discardReason) recordGateDiscardLocked(root, written, discardReason);
  return written;
}

// T2: the prober runs HERE, before `state.withMutex` — the git children (1-4 per retire) must not
// lengthen the landing-queue hold every other land operation waits on. The record is handed to the
// mutex-free body, which still does the ONE `writeJob`: the hoist moves when the evidence is
// read, not what or how often it is written. An explicit `landedAs` in `opts` wins (tests inject one).
function retireJob(root, id, opts = {}) {
  const landedAs = opts.landedAs === undefined ? provenLandingFor(root, id, opts) : opts.landedAs;
  return S.state.withMutex(root, () => retireJobLocked(root, id, { ...opts, landedAs }));
}

// a NEW job for branch B supersedes every prior BLOCKED job of B — the branch has at
// most one live record, and the older blocked records stop cluttering the store (and `land status`)
// the moment the retry is submitted. Jobs of every other branch are untouched. Returns the retired
// records. Mutex-free body: the sync claim path calls it under the hold it already owns.
function retireSupersededLocked(root, branch, { jobId, actor = null } = {}) {
  const retired = [];
  for (const job of listJobs(root)) {
    if (!job || job.state !== 'blocked' || job.branch !== branch) continue;
    retired.push(retireJobLocked(root, job.id, { kind: 'superseded', jobId, actor }));
  }
  return retired;
}

function retireSupersededForBranch(root, branch, opts = {}) {
  return S.state.withMutex(root, () => retireSupersededLocked(root, branch, opts));
}

// ONE terminal write for a whole batch. Every member lands with the same
// `train`/`tree`/`base`/`batch`, and exactly ONE `{ event: 'batch' }` metrics row records the
// verdict — a batch is one gate, so it must also be one row for the metrics readers to count.
// `patch` is an object (spread onto every member) or `(member) => object`. `metric` is the batch's
// ONE telemetry row; it is written under this same hold, so "the members landed" and "the row that
// records the verdict is on disk" are one transition, exactly as `finishJobLocked` writes a job's
// state and its row together. (A reader that does not take the mutex can still, in principle, catch
// the instant between the last member's write and the row's; a reader that needs both waits for both.)
function finishBatch(root, batchId, members, patch = {}, { gateSeconds = null, gate = null, metric = null } = {}) {
  return S.state.withMutex(root, () => {
    const results = [];
    for (const member of members) {
      const next = typeof patch === 'function' ? patch(member) : patch;
      results.push(finishJobLocked(root, member.id, next, { gateSeconds, gate }));
    }
    if (metric) recordBatchMetric(root, { batchId, ...metric });
    return results;
  });
}

// the batch telemetry row, written under the caller's hold (`finishBatch`) or on its
// own (the FAIL path, which changes no job state). It carries `event`, so every state-transition
// reader skips it (`metricSequence` filters on `to`; the ETA reader skips `event` rows explicitly).
function recordBatchMetric(root, entry) {
  return appendMetric(root, { contract: EVENT_CONTRACT, event: 'batch', ...entry, at: nowIso() });
}

// merge-first's two event rows, under the same contract as `batch` and
// `refused`, so every state-transition reader skips them for the same reason (`to` is absent).
//
//   admission — one row per ADMITTED or EJECTED job: the proof key it was admitted on, the lint
//               phases that ran, and (on an eject) the lint identities that blamed it.
//   verify    — one row per verifier run on the target's NEWEST tip: the verdict, the delta base, and
//               the job ids admitted since the last verified tip (empty on the very first run).
function recordAdmissionMetric(root, entry = {}) {
  return appendMetric(root, { contract: EVENT_CONTRACT, event: 'admission', ...entry, at: nowIso() });
}

function recordVerifyMetric(root, entry = {}) {
  return appendMetric(root, { contract: EVENT_CONTRACT, event: 'verify', ...entry, at: nowIso() });
}

// the post-merge culprit scan's own row — what the FAILed
// verifier run cost to narrow down, and which landed member it blamed. One row per scan, whatever its
// verdict (`found` / `not_reproduced` / `unrunnable` / `budget` / `no_new_identity`), because "the
// scan ran and found nothing" is evidence too. A `found` row names the member (`jobId`), the landed
// commit it produced (`commit`) and the identity that blamed it (`identity`, `identityLabel`), so a
// reader never has to open a log to see what broke main.
function recordVerifyCulpritMetric(root, entry = {}) {
  return appendMetric(root, { contract: EVENT_CONTRACT, event: 'verify_culprit', ...entry, at: nowIso() });
}

// the second half of a bisected batch. Every member goes back to `queued` —
// NOT failed: the gate said the batch is bad, not which member is — carrying `batch.attempt + 1` so
// the next bisection round is visible on the record. One metrics row per member, copying the
// `requeuePreempted` shape with `reason: 'bisected'`. The ids sort by arrival, so the half is
// ahead of everything submitted after it without any new ordering state.
// `reason` names the metric row: 'bisected' (a FAIL halving), 'withdrawn' (a member's cancel voided
// the run) or 'attributed_regate' (the remainder of a batch whose culprits were ejected).
//
// `ejectUsed` (`rounds = { ejectUsed }`) writes the one-round marker onto the member's
// `batch` record. It rides on the JOB, not on a process-local counter, because the re-gate is a fresh
// `runBatchOnce` call (and may follow a process restart): the next FAIL reads it back off the member to
// answer "has this batch already had its eject round?".
// `culpritUsed` (`rounds = { ejectUsed }`'s sibling) marks the ONE full re-gate the
// non-reproducible branch is allowed (flake allowance). It rides on the job for the same reason
// `ejectUsed` does: the re-gate is a fresh `runBatchOnce` call that may follow a process restart, and
// the next FAIL has to read back "this batch already spent its flake re-run".
//
// `refund` is the caller saying this requeue ends a start that
// produced NO verdict about the member's own code — `train-async.js`'s `train_busy` half is the case it
// exists for: a gate-first train was already in flight, so the draw's members were never gated at all.
// The take's start is given back (`refundedStarts`), exactly as the preempt/skip/inconclusive/reap
// paths give theirs back; without it a loop that cannot admit while a train is in flight takes,
// requeues and re-takes the same member until the CAP fails it `retry_exhausted`, for a member no
// gate ever judged. Default `false`: every existing caller keeps its record byte for byte.
function requeueHalf(root, members, { batchId = null, attempt = 1, batchMembers = null, reason = 'bisected', ejectUsed = false, culpritUsed = false, refund = false } = {}) {
  return S.state.withMutex(root, () => {
    const ids = members.map((member) => member.id);
    const results = [];
    for (const member of members) {
      const job = readJob(root, member.id);
      if (!job) continue;
      const timestamps = { ...(job.timestamps || {}) };
      delete timestamps.started;
      const next = {
        ...job,
        state: 'queued',
        timestamps,
        // the start this requeue ends judged nothing (`refund` above) — give it back.
        ...(refund ? { starts: refundedStarts(job) } : {}),
        batch: {
          id: batchId || (job.batch && job.batch.id) || job.id,
          members: (batchMembers || ids).slice(),
          attempt,
          index: ids.indexOf(member.id),
          // Additive, and only when it is true: a bisected half's record stays byte-identical to what
          // it was before this change.
          ...(ejectUsed ? { ejectUsed: true } : {}),
          ...(culpritUsed ? { culpritUsed: true } : {}),
        },
      };
      writeJob(root, next);
      appendMetric(root, {
        jobId: member.id,
        from: 'in_progress',
        to: 'queued',
        at: nowIso(),
        seconds: null,
        gateSeconds: null,
        reason,
      });
      results.push(next);
    }
    const order = readQueue(root).order;
    const head = order.filter((queuedId) => !ids.includes(queuedId));
    writeQueue(root, [...head, ...ids.filter((id) => order.includes(id))]);
    return results;
  });
}

// (`ejectMembers`): the members attribution NAMED are
// the batch's culprits, and they leave the RUN — carrying the batch id and the failing files that
// named them (the member's `batch` record is kept, so `land status` and `rewake-watch` can still say
// which train it came from).
//
// (c) changed the QUEUE half of that: a lane member the attribution named is the submitter's
// to fix (the fix is a descendant commit, which a re-tip accepts), so it is HELD `gate_failed` at its
// own position and told which files failed — it is no longer terminal `failed`, which cost its place
// in the queue. A `kind: 'sync'` publish job has no branch owner to fix it and keeps today's
// terminal `failed`/`attributed`.
//
// ONE `{ event: 'batch' }` row records the attribution, the same one row a landed batch writes for its
// PASS and the bisect path writes for its FAIL: a batch is one gate and one decision, so the metrics
// readers count it once. The window is NOT touched here (the caller passes the before/after pair it
// recorded) — an attribution is evidence, not a verdict on the window.
//
// `ids` is the caller's attribution, `members` the whole batch's member ids (they differ when only some
// of the batch is being ejected), and `attribution` names the members attribute() implicated.
//
// adds two purely additive fields, both optional: `wake` is the paragraph the submitter is
// woken with (the identity and its exact rerun command, `culprit.js#wakeText`) and `culprit` is the
// prefix scan's own record `{ reason, runs, seconds, index }`. Neither changes the transition — the
// eject path is the same one established; it just carries the evidence decided on. The HELD
// path carries it too (as `attributed` on the job plus the rerun command in its `next_step`): the hold
// replaces the terminal record, so it must not also be where the evidence gets dropped.
function ejectMembers(root, ids, { batchId = null, failingFiles = [], attribution = null, members = null, logFile = null, gateSeconds = null, gate = null, windowBefore = null, windowAfter = null, wake = null, culprit = null } = {}) {
  const files = (Array.isArray(failingFiles) ? failingFiles : []).map((file) => String(file)).filter(Boolean);
  const ejected = (Array.isArray(ids) ? ids : []).map((id) => String(id));
  const text = typeof wake === 'string' && wake.trim() ? wake.trim() : null;
  return S.state.withMutex(root, () => {
    const results = [];
    for (const id of ejected) {
      const job = readJob(root, id);
      // A member already settled by someone else (a stop request, a previous round) is left alone:
      // this writer only ever moves a job that is still the queue's.
      if (!job || S.TERMINAL_STATES.includes(job.state)) continue;
      // (c): attribution NAMED this member's own files, so the fix is a descendant commit —
      // which a re-tip already accepts — and the member is HELD rather than killed: it keeps its
      // place, and its session is told which files to fix. A `kind: 'sync'` publish job is not a
      // lane's work to fix (nothing on a branch resolves an origin divergence), so it keeps today's
      // terminal `failed`/`attributed` exactly as before.
      if (job.kind !== 'sync') {
        const held = S.holdJobLocked(root, id, {
          reason: 'gate_failed',
          failing: files,
          log: logFile,
          by: 'attribution',
          // `attributed` record, on the HELD job exactly as the terminal path writes it: the
          // batch that named this member, the failing files it named, and the wake paragraph (identity
          // + exact rerun command). A hold is not terminal, so this is evidence, not a verdict — and
          // `rerun` is what the submitter's own `next_step` leads with.
          evidence: {
            batchId: batchId || (job.batch && job.batch.id) || null,
            failingFiles: files.slice(),
            ...(text ? { wake: text } : {}),
          },
          rerun: text,
        });
        if (held) results.push(held);
        continue;
      }
      results.push(finishJobLocked(root, id, {
        state: 'failed',
        reason: 'attributed',
        verdict: 'FAIL',
        // the evidence on the record, so an author reads WHY without opening the log.
        attributed: {
          batchId: batchId || (job.batch && job.batch.id) || null,
          failingFiles: files.slice(),
          // the paragraph the submitter is woken with, carried on the record with the
          // identity and the command that reproduces it — the reader is `rewake-watch.outcomeText`.
          ...(text ? { wake: text } : {}),
        },
        ...(logFile ? { gateLog: logFile } : {}),
        timestamps: { ...(job.timestamps || {}), gated: nowIso() },
      }, { gateSeconds, gate }));
    }
    if (batchId) {
      recordBatchMetric(root, {
        batchId,
        members: (Array.isArray(members) ? members : ejected).slice(),
        verdict: 'FAIL',
        reason: 'attributed',
        ejected: ejected.slice(),
        attribution: (Array.isArray(attribution) ? attribution : ejected).slice(),
        failingFiles: files.slice(),
        gateSeconds,
        windowBefore,
        windowAfter,
        gate,
        // `{ reason, runs, seconds, index }` on the batch row, so a reader can see what
        // the prefix scan cost instead of only that it ran.
        ...(culprit ? { culprit } : {}),
      });
    }
    return results;
  });
}

function mainRedDir(root) {
  return path.join(root, MAIN_RED_DIR);
}

function mainRedFile(root, file) {
  return path.join(mainRedDir(root), `${crypto.createHash('sha256').update(String(file)).digest('hex')}.json`);
}

function recordMainRed(root, { file, base = null, batchId = null, jobId = null, firstSeen = null } = {}) {
  const name = typeof file === 'string' ? file.trim() : '';
  if (!name) return null;
  const at = firstSeen || nowIso();
  return S.state.withMutex(root, () => {
    const target = mainRedFile(root, name);
    const previous = S.state.readJsonSafe(target);
    const by = (previous && Array.isArray(previous.by) ? previous.by : []).map(String);
    const seen = batchId || jobId;
    const record = {
      contract: S.state.CONTRACT,
      file: name,
      base: (previous && previous.base) || base || null,
      firstSeen: (previous && previous.firstSeen) || at,
      lastSeen: at,
      count: ((previous && Number.isInteger(previous.count) ? previous.count : 0) + 1),
      by: (seen && by[by.length - 1] !== seen ? [...by, String(seen)] : by).slice(-MAIN_RED_BY_MAX),
    };
    S.state.writeJsonAtomic(target, record);
    return record;
  });
}

// Every main-red record, sorted by file — for `land status` and for the CTM probe. A missing directory
// is an empty list (nothing has ever been recorded red), never an error. Async (`fs.promises`) so the
// main thread is never blocked by a directory read; the per-record reads below go through `state`.
async function listMainRed(root) {
  let names = [];
  try {
    names = await fs.promises.readdir(mainRedDir(root));
  } catch (error) {
    /* expected: no `landed_base_red` promotion has ever run in this repository */
    return [];
  }
  const records = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const record = S.state.readJsonSafe(path.join(mainRedDir(root), name));
    if (record && typeof record.file === 'string') records.push(record);
  }
  return records.sort((left, right) => (left.file < right.file ? -1 : 1));
}

// The `land status` line, or null when main carries no recorded debt (an unconfigured repo's status
// stays byte-identical to what it printed before this change).
function mainRedLine(records, max = MAIN_RED_LINE_MAX) {
  const files = (Array.isArray(records) ? records : [])
    .map((record) => (record && typeof record.file === 'string' ? record.file : null))
    .filter(Boolean);
  if (!files.length) return null;
  const shown = files.slice(0, max);
  return `main-red: ${files.length} file(s): ${shown.join(', ')}${files.length > shown.length ? ', …' : ''}`;
}

// closure (defined the debt but never how it is paid): a record is a DEBT, and a debt
// that is paid has to be retired — otherwise `land status`, the metrics reader and the CTM probe keep
// reporting a red main that no longer exists. A record has outlived its
// fix by days for exactly this reason: nothing ever closed it.
//
// Closing is NEVER blanket. One `closeMainRed` call moves one record the caller's gate log PROVED
// green (the rule itself is `mainRedCloseDecision`, lib/landing/triage.js — pure, so it is testable
// without a repository): the record keeps its `firstSeen`/`base`/`count` and gains `closedAt`,
// `closedBy` (the batch/job id that paid it) and `evidence` (the gate log path plus the PASS line).
// `listMainRed` is untouched — it reads only `main-red/`, so a closed record stops being debt by
// leaving that directory, and the history stays readable in `main-red-closed/`.
const MAIN_RED_CLOSED_DIR = 'main-red-closed';

function mainRedClosedDir(root) {
  return path.join(root, MAIN_RED_CLOSED_DIR);
}

// The SAME sha256(file) name as the open record, so the two directories are one ledger split by state
// and closing is a move, never a rename with a lost key.
function mainRedClosedFile(root, file) {
  return path.join(mainRedClosedDir(root), `${crypto.createHash('sha256').update(String(file)).digest('hex')}.json`);
}

// Close ONE record: under the same mutex `recordMainRed` writes it, stamp the closure and move the
// record out of `main-red/`. `null` when there was nothing to close (the identity is not recorded, or
// another closer beat this one) — a close is idempotent, never an error. Async (`fs.promises.rm`, and
// `withMutex` holds the mkdir lock until the returned thenable settles) so no NEW sync fs call is
// added to a main thread the `main-thread-lint` ledger has not already reviewed.
function closeMainRed(root, { file, closedBy = null, evidence = null, at = null } = {}) {
  const name = typeof file === 'string' ? file.trim() : '';
  if (!name) return null;
  const closedAt = at || nowIso();
  return S.state.withMutex(root, async () => {
    const source = mainRedFile(root, name);
    const record = S.state.readJsonSafe(source);
    if (!record) return null;
    const closed = { ...record, closedAt, closedBy: closedBy || null, evidence: evidence || null };
    S.state.writeJsonAtomic(mainRedClosedFile(root, name), closed);
    await fs.promises.rm(source, { force: true });
    return closed;
  });
}

// Every CLOSED record, sorted by file — the reader side of the move. Additive and read-only (nothing
// in production depends on it yet); a missing directory is an empty list, exactly like `listMainRed`.
async function listMainRedClosed(root) {
  let names = [];
  try {
    names = await fs.promises.readdir(mainRedClosedDir(root));
  } catch (error) {
    /* expected: no main-red record has ever been closed in this repository */
    return [];
  }
  const records = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const record = S.state.readJsonSafe(path.join(mainRedClosedDir(root), name));
    if (record && typeof record.file === 'string') records.push(record);
  }
  return records.sort((left, right) => (left.file < right.file ? -1 : 1));
}

// the ONE row a `landed_base_red` promotion writes for a SINGLETON. A batch's promotion
// rides `finishBatch`'s single `event: 'batch'` row instead, so a batch is still one row per decision.
// `event: 'job'` is the marker a metrics reader uses to tell the two apart; the row always says FAIL
// (it is not a PASS) with the reason that says why the train landed anyway.
function recordLandBaseRed(root, { jobId = null, baseRed = [], gateSeconds = null, gate = null, windowBefore = null, windowAfter = null } = {}) {
  return appendMetric(root, {
    contract: EVENT_CONTRACT,
    event: 'job',
    jobId,
    verdict: 'FAIL',
    reason: 'landed_base_red',
    baseRed: (Array.isArray(baseRed) ? baseRed : []).map(String),
    gateSeconds,
    windowBefore,
    windowAfter,
    gate: gate || null,
  });
}

// the one-shot re-gate marker. The members of a batch whose FAIL was read
// from a fail-fast-CUT run carry `batch.noFailFastUsed`, so the re-gate happens at most once per batch
// even across a requeue or a runner restart — the flag rides on the JOB, not on a process-local counter,
// exactly like `ejectUsed`.
function markNoFailFast(root, members) {
  const list = Array.isArray(members) ? members : [];
  return S.state.withMutex(root, () => {
    const marked = [];
    for (const member of list) {
      const job = readJob(root, member.id);
      if (!job) continue;
      const next = { ...job, batch: { ...(job.batch || { id: job.id }), noFailFastUsed: true } };
      writeJob(root, next);
      marked.push(next);
    }
    return marked;
  });
}

// a submit REFUSAL is an event. `conflict_at_submit` and
// `tip_not_descendant` are thrown before any job record exists, so without this the queue could not
// see its own back-pressure at all (census). One row per refusal, in the day's metrics file,
// through the same writer as every other row. A row written by an older binary with the retired
// `duplicate_submitter` reason stays readable — `reason` is a string, never an enum.
//
// a refusal that NAMED the paths it refused on carries them —
// `paths` (every conflicting path) and `uncovered` (the subset no `landing.regenerate[]`/
// `landing.refresh[]` entry owns, i.e. the ones the author must resolve).
// a `conflict_at_submit` row ALSO carries
// `base` (the target tip the precheck merged against) and `targetRef` (e.g. `refs/heads/main`), so
// the queue can tell the refused author WHAT to merge. Every one of these fields is written only
// when the caller passes it, so a refusal that names no paths (a rewritten branch) — or an older
// caller that passes neither base nor targetRef — keeps the byte-identical row the earlier writer
// wrote.
function recordRefusal(root, { reason, session = null, branch = null, paths = null, uncovered = null, base = null, targetRef = null } = {}) {
  const row = {
    contract: EVENT_CONTRACT,
    event: 'refused',
    reason: reason === undefined ? null : reason,
    session: session === undefined ? null : session,
    branch: branch === undefined ? null : branch,
    // the row is stamped like every other one, so a reader can order refusals against the
    // transitions around them.
    at: nowIso(),
  };
  if (Array.isArray(paths)) row.paths = paths.map(String);
  if (Array.isArray(uncovered)) row.uncovered = uncovered.map(String);
  if (typeof base === 'string' && base) row.base = base;
  if (typeof targetRef === 'string' && targetRef) row.targetRef = targetRef;
  return appendMetric(root, row);
}

// how many refusals were recorded today, for `land status`'s `refused today: N` line. Pure
// over the day's metrics file — a missing file is 0, never an error.
function refusalsToday(root, day = nowIso().slice(0, 10)) {
  const name = `${day}.jsonl`;
  let raw;
  try {
    raw = fs.readFileSync(path.join(metricsDir(root), name), 'utf8');
  } catch (error) {
    /* expected: nothing has been refused (or nothing has happened at all) today */
    return 0;
  }
  let count = 0;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      /* expected: a torn final line from a process killed mid-append — one unparseable row never
         invalidates the rows around it */
      continue;
    }
    if (entry && entry.event === 'refused') count += 1;
  }
  return count;
}

// the runner's base_broken transition, inside the mutex. The job is NOT
// terminal — every file the gate named fails on the base commit too, so this is main's failure, not
// the branch owner's, and re-gating the same tip would just burn another gate on the same broken
// main. It goes back to `queued` in its own place (the id is arrival-sortable, so `sortOrder` puts
// it where it was, and its priority is untouched) carrying `retryAfterTargetMoves`, which is what
// `takeNextJob` holds it against until the target tip actually moves. The ONE metrics line copies
// the `requeuePreempted` shape with `reason: 'base_broken'`.
function requeueBaseBroken(root, id, patch = {}, metric = {}) {
  return S.state.withMutex(root, () => {
    const job = readJob(root, id);
    if (!job) return null;
    const next = { ...job, ...patch, id, state: 'queued', retryAfterTargetMoves: true };
    writeJob(root, next);
    const order = readQueue(root).order;
    const ids = order.includes(id) ? order : [...order, id];
    const jobsById = {};
    for (const queuedId of ids) jobsById[queuedId] = queuedId === id ? next : readJob(root, queuedId);
    writeQueue(root, sortOrder(ids, jobsById));
    const startedAt = next.timestamps && next.timestamps.started ? Date.parse(next.timestamps.started) : NaN;
    appendMetric(root, {
      jobId: id,
      from: 'in_progress',
      to: 'queued',
      at: nowIso(),
      // `seconds` is the run that just ended, exactly as `finishJob` reports it, so the ETA reader
      // sees one shape whether a job left the queue by failing or by being parked on a broken base.
      seconds: typeof metric.seconds === 'number'
        ? metric.seconds
        : (Number.isFinite(startedAt) ? Number(((Date.now() - startedAt) / 1000).toFixed(3)) : null),
      gateSeconds: typeof metric.gateSeconds === 'number' ? metric.gateSeconds : null,
      reason: 'base_broken',
    });
    return next;
  });
}

// a job whose base rerun found the failure on base as well is held until the target moves.
// `triage.base` is the tip the rerun was measured against, so while the target still IS that tip the
// job has nothing new to learn — it is not `takeNextJob`'s turn to run, it is main's turn to be
// fixed. An unknown tip (`targetTip` undefined/null, e.g. a config this process cannot read) holds
// nothing: the safe direction is always to run the job rather than to park it forever.
function heldByTargetMove(job, targetTip) {
  if (!job || job.retryAfterTargetMoves !== true || !targetTip) return false;
  return Boolean(job.triage) && job.triage.base === targetTip;
}

function requeueInconclusive(root, id, patch = {}, metric = {}) {
  return S.state.withMutex(root, () => {
    const job = readJob(root, id);
    if (!job) return null;
    const next = {
      ...job,
      ...patch,
      id,
      state: 'queued',
      retryNotBefore: Date.now() + S.INCONCLUSIVE_RETRY_MS,
      inconclusiveAttempts: (job.inconclusiveAttempts || 0) + 1,
      // (lead review): rc 3 judged no test — this start must not spend the cap's allowance. The
      // inconclusive hold has its own cap (INCONCLUSIVE_MAX_ATTEMPTS, above).
      starts: refundedStarts(job),
    };
    writeJob(root, next);
    const order = readQueue(root).order;
    const ids = order.includes(id) ? order : [...order, id];
    const jobsById = {};
    for (const queuedId of ids) jobsById[queuedId] = queuedId === id ? next : readJob(root, queuedId);
    writeQueue(root, sortOrder(ids, jobsById));
    const startedAt = next.timestamps && next.timestamps.started ? Date.parse(next.timestamps.started) : NaN;
    appendMetric(root, {
      jobId: id,
      from: 'in_progress',
      to: 'queued',
      at: nowIso(),
      seconds: typeof metric.seconds === 'number'
        ? metric.seconds
        : (Number.isFinite(startedAt) ? Number(((Date.now() - startedAt) / 1000).toFixed(3)) : null),
      gateSeconds: typeof metric.gateSeconds === 'number' ? metric.gateSeconds : null,
      reason: 'gate_inconclusive',
    });
    return next;
  });
}

// (lead review): a member a train build SKIPPED (it conflicts with the train chain, so the gate
// never saw it) goes back to `queued` in its place with its start REFUNDED. This is the same class as
// preempt/inconclusive/reap — the job was never judged — and it is not rare: a lane job that conflicts
// with the members ahead of it is skipped every round for as long as they keep it company, so three
// rounds would otherwise fail it `retry_exhausted` with no verdict at all. Writes only the job record,
// exactly as the `updateJob` it replaces did: the id stays in `queue.json` where the take left it.
// The requeue records its own transition row (every landing state write carries a reason);
// the caller names why the build skipped the member.
function requeueSkipped(root, id, patch = {}, { reason = 'train_skip' } = {}) {
  return S.state.withMutex(root, () => {
    const job = readJob(root, id);
    if (!job) return null;
    const next = { ...job, ...patch, id, state: 'queued', starts: refundedStarts(job) };
    writeJob(root, next);
    appendMetric(root, {
      contract: 1, jobId: id, from: job.state, to: 'queued', at: nowIso(), seconds: null, gateSeconds: null, reason,
    });
    return next;
  });
}

// a job the runner held after a gate INCONCLUSIVE is not runnable until its wall-clock hold
// passes. Unlike `heldByTargetMove` (a predicate on the target), this is a predicate on time, so it
// is applied wherever `heldByTargetMove` is and cleared at the same place a job is taken.
function heldByNotBefore(job, now = Date.now()) {
  return Boolean(job) && Number.isFinite(job.retryNotBefore) && job.retryNotBefore > now;
}

// --- a PASSed job held on a dirty target checkout --------------------------------------

// The hold the runner writes when `landTrain` refuses a PASS with `target_dirty`, in the shape of the
// other non-terminal holds (`requeueBaseBroken`, `requeueInconclusive`): the job goes back to `queued`
// in its own place, carrying the PASS evidence it already earned (`verdict`/`base`/`tree`/`train`/
// `gateLog`/`gate`) plus the hold itself — `holdReason`, the `holdPaths` git named, `heldSince`, and
// `retryAfterTargetClean`, which is what `heldByTargetDirty` reads.
//
// The start the take consumed is REFUNDED (`refundedStarts`): the gate produced a verdict about this
// job's own code, and the only thing that failed is a human's checkout — charging the cap for that
// would fail a job nobody judged (disposition table: a target_dirty requeue is a refund).
//
// Returns the held job, or null when the flag is off (`LAND_TARGET_DIRTY_HOLD=0`, the caller then
// writes the terminal `blocked/target_dirty`) or the job is already out of the queue. Nothing here
// reads, cleans or resets the target checkout: the hold only waits.
function holdTargetDirty(root, id, { paths = [], verdict = null, base = null, tree = null, train = null, gateLog = null, gate = null } = {}) {
  if (!maxUnchanged.targetDirtyHoldEnabled()) return null;
  const held = (Array.isArray(paths) ? paths : []).map(String).filter(Boolean);
  return S.state.withMutex(root, () => {
    const job = readJob(root, id);
    if (!job || S.TERMINAL_STATES.includes(job.state)) return null;
    const at = nowIso();
    const startedAt = job.timestamps && job.timestamps.started ? Date.parse(job.timestamps.started) : NaN;
    const timestamps = { ...(job.timestamps || {}) };
    delete timestamps.started;
    const next = {
      ...job,
      ...(verdict ? { verdict } : {}),
      ...(base ? { base } : {}),
      ...(tree ? { tree } : {}),
      ...(train ? { train } : {}),
      ...(gateLog ? { gateLog } : {}),
      ...(gate ? { gate } : {}),
      id,
      state: 'queued',
      reason: null,
      timestamps,
      retryAfterTargetClean: true,
      holdReason: 'target_dirty',
      holdPaths: held,
      heldSince: at,
      starts: refundedStarts(job),
    };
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
      at,
      seconds: Number.isFinite(startedAt) ? Number(((Date.now() - startedAt) / 1000).toFixed(3)) : null,
      gateSeconds: null,
      reason: 'target_dirty',
    });
    // The hold itself, as ONE event row (metrics schema), so a reader counts holds without
    // reading job files: the paths are the ones git named, i.e. exactly what a human has to clean.
    appendMetric(root, {
      contract: EVENT_CONTRACT,
      event: 'target_dirty_hold',
      jobId: id,
      paths: held,
      at,
    });
    return next;
  });
}

// The runnability predicate, in the same style as `heldByTargetMove`/`heldByNotBefore`: a job held on
// a dirty checkout is not runnable while ANY of the paths git named is still dirty there (the same
// overlap test `landTrain` refuses on, read read-only by `train.targetDirtyPaths`). An UNKNOWN probe
// (`null` — no checkout, or git could not be asked) holds nothing: the safe direction is always to run
// the job, whose own landing attempt re-names the paths if the checkout is still dirty.
function heldByTargetDirty(job, dirtyPaths) {
  if (!job || job.retryAfterTargetClean !== true) return false;
  const paths = Array.isArray(job.holdPaths) ? job.holdPaths : [];
  if (!paths.length || !dirtyPaths) return false;
  return paths.some((path) => dirtyPaths.has(path));
}

// Is any queued job held on a dirty target checkout right now? The runner reads this to decide whether
// to WAIT (bounded poll — nothing restarts a runner on a checkout a human has just cleaned) or to
// exit. Pure over the job files.
function hasTargetDirtyHold(root) {
  return listJobs(root).some((job) => job.state === 'queued' && job.retryAfterTargetClean === true);
}

// (', "never clean or reset a human's checkout"): ONE
// entry point for the runner's whole `target_dirty` branch, so the singleton path (`bin/land.js`) and
// the batch path (`batch-runner.js`) cannot drift. A refused train with a PASSed verdict is NOT a
// failure: the job is HELD with the PASS it already earned and the paths git named, and the runner
// waits for those paths to be clean — the cached PASS then lands it with no new gate run and no
// resubmit. `LAND_TARGET_DIRTY_HOLD=0` (`holdTargetDirty` returns null) restores the terminal
// `blocked/target_dirty` write, byte for byte. Either way the checkout is never touched.
function resolveTargetDirty(root, id, { paths = [], verdict = null, base = null, tree = null, train = null, gateLog = null, gate = null, gateSeconds = null } = {}) {
  const held = holdTargetDirty(root, id, { paths, verdict, base, tree, train, gateLog, gate });
  if (held) return held;
  return finishJob(root, id, { state: 'blocked', reason: 'target_dirty', paths, verdict, base, tree, train, gateLog, gate }, { gateSeconds, gate });
}
exports.refundedStarts = refundedStarts;
exports.nowIso = nowIso;
exports.newJobId = newJobId;
exports.newBatchId = newBatchId;
exports.jobsDir = jobsDir;
exports.jobFile = jobFile;
exports.queueFile = queueFile;
exports.metricsDir = metricsDir;
exports.verdictsDir = verdictsDir;
exports.logsDir = logsDir;
exports.trainsDir = trainsDir;
exports.ensureLogsDir = ensureLogsDir;
exports.readQueue = readQueue;
exports.writeQueue = writeQueue;
exports.readJob = readJob;
exports.writeJob = writeJob;
exports.listJobs = listJobs;
exports.appendMetric = appendMetric;
exports.isTerminal = isTerminal;
exports.isActive = isActive;
exports.priorityOf = priorityOf;
exports.priorityRank = priorityRank;
exports.jobFrom = jobFrom;
exports.isPublishJob = isPublishJob;
exports.sortOrder = sortOrder;
exports.sortedQueueOrder = sortedQueueOrder;
exports.activeJobFor = activeJobFor;
exports.ownActiveJob = ownActiveJob;
exports.enqueueLocked = enqueueLocked;
exports.enqueue = enqueue;
exports.positionOf = positionOf;
exports.retipQueuedJob = retipQueuedJob;
exports.recordChained = recordChained;
exports.updateJob = updateJob;
exports.finishJob = finishJob;
exports.finishJobLocked = finishJobLocked;
// the closed reason list and the ONE writer, exported so a reader or a test can
// pin the enum and drive a discard without reaching into the store by hand.
exports.GATE_DISCARD_REASONS = GATE_DISCARD_REASONS;
exports.gateDiscardReasonFor = gateDiscardReasonFor;
exports.discardGateSeconds = discardGateSeconds;
exports.recordGateDiscardLocked = recordGateDiscardLocked;
exports.retireJobLocked = retireJobLocked;
exports.retireJob = retireJob;
exports.retireSupersededLocked = retireSupersededLocked;
exports.retireSupersededForBranch = retireSupersededForBranch;
exports.finishBatch = finishBatch;
exports.recordBatchMetric = recordBatchMetric;
exports.recordAdmissionMetric = recordAdmissionMetric;
exports.recordVerifyMetric = recordVerifyMetric;
exports.recordVerifyCulpritMetric = recordVerifyCulpritMetric;
exports.requeueHalf = requeueHalf;
exports.ejectMembers = ejectMembers;
exports.mainRedDir = mainRedDir;
exports.mainRedFile = mainRedFile;
exports.recordMainRed = recordMainRed;
exports.listMainRed = listMainRed;
exports.mainRedLine = mainRedLine;
exports.mainRedClosedDir = mainRedClosedDir;
exports.mainRedClosedFile = mainRedClosedFile;
exports.closeMainRed = closeMainRed;
exports.listMainRedClosed = listMainRedClosed;
exports.recordLandBaseRed = recordLandBaseRed;
exports.markNoFailFast = markNoFailFast;
exports.recordRefusal = recordRefusal;
exports.refusalsToday = refusalsToday;
exports.requeueBaseBroken = requeueBaseBroken;
exports.heldByTargetMove = heldByTargetMove;
exports.requeueInconclusive = requeueInconclusive;
exports.requeueSkipped = requeueSkipped;
exports.heldByNotBefore = heldByNotBefore;
exports.holdTargetDirty = holdTargetDirty;
exports.heldByTargetDirty = heldByTargetDirty;
exports.hasTargetDirtyHold = hasTargetDirtyHold;
exports.resolveTargetDirty = resolveTargetDirty;
