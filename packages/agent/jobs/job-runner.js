'use strict';

// Job runner — the body of the ONE `jobs` scheduler
// job. It replaces `loops/tasks.js runDueTasks` and
// `skills/skill-planner.js runDueSkills`'s interval path.
//
// Per tick:
//   - read the job population and ask decideJobDispatch, the ONE failure
//     policy, which (if any) job to run; treated candidates are reported in
//     `decisions` so the reason vocabulary reaches the caller without a second
//     copy of the policy;
//   - one job per tick (`DEFAULT_JOB_CONCURRENCY = 1`; no flag);
//   - `startRun` writes the `job_runs` row BEFORE the work starts, so a run
//     that never finishes is visible as `running` and becomes `lost` at daemon
//     start (`recoverLostRuns`, called next to `recoverInterruptedTasks`);
//   - a failure writes a run artifact (`lib/run-artifacts`, kind 'job') and an
//     `error_class`, and never writes an inbox item;
//   - a connection-gated skip (`connection_disabled` / `connection_reconnect_required`)
//     is OBSERVABLE: one skipped run row + one log line per reason change, via the
//     same `recordPlacementSkip` memo the placement gate uses;
//   - a successful `delivery='inbox'` run writes exactly one `job_result` item
//     (dedupeKey `job_result:<run_id>`) and stores its id on the run;
//   - the transition into auto-pause writes exactly one `job_paused` item
//     (dedupeKey `job_paused:<job_id>:<paused_at_ms>`), which is idempotent, so
//     further ticks cannot duplicate it;
//   - retention: keep the newest 200 runs per job, and prune the matching
//     artifact files.
//
// Brain access goes through the same seams the worker-side task code uses:
// `loops/brain-write.brainWrite` for writes and the in-process brain handle
// (`require('../brain')`, after `ensureDb()`) for reads — see
// `lib/scheduler-worker-jobs.js` `_ensureBrain()` and `loops/tasks.js
// runTaskById`. Both are required lazily inside `resolveAccess`, not at module
// scope, so this module is safe to load from anywhere.
//
// Reads used to go through `lib/brain-service.readBrain`, which
// needs the shared brain read-POOL client. That client exists only in the
// daemon's HTTP process; inside the runtime worker (`jobs.runNow`, the
// run-now route) and the scheduler worker (`case 'jobs'`) there is no read-pool
// client, so every read threw `MEMDA_QUERY_SERVICE_UNAVAILABLE` ("Brain query
// service unavailable") and a 202 run-now request was left `running` forever
// (the scheduled tick was broken the same way). Reads are worker-local: the
// worker already holds the brain handle.
//
// This file used to reach `brain/job-store.js` for the prompt
// builder and the timeout constants. It no longer does — both now come from the
// require-free leaf `./job-defaults`, which (a) closes the
// brain.js → migrations → job-store → job-runner → … → brain.js cycle and
// (b) keeps raw `jobs`/`job_runs` SQL out of the scheduler-worker require graph
// (the worker-job direct-write gate). Do not re-introduce a require of
// `../brain/job-store` here.

const { writeRunArtifact, pruneRunArtifacts, classifySkillError } = require('../lib/run-artifacts');
const { resolvePlacement } = require('../lib/derivation-home');

// The per-run execution budget constants and the prompt builder live in the
// require-free leaf `jobs/job-defaults.js` (moved there verbatim);
// they are re-exported below unchanged so existing importers keep working.
const {
  DEFAULT_TASK_EXECUTION_TIMEOUT_MS,
  MAX_TASK_EXECUTION_TIMEOUT_MS,
  MIN_TASK_EXECUTION_TIMEOUT_MS,
  DEFAULT_JOB_TIMEOUT_MS,
  MAX_JOB_TIMEOUT_MS,
  MIN_JOB_TIMEOUT_MS,
  buildJobPrompt,
} = require('./job-defaults');

// Default concurrency is 1 — run jobs one at a time per tick, no flag.
const DEFAULT_JOB_CONCURRENCY = 1;

// Job kinds whose INPUT is replicated brain rows, so the
// derived rows they mint (skill-executor's timestamped `source_id`, a prompt job's model
// output) would multiply across N replicas. Only the derivation home selects them;
// `builtin` jobs (e.g. `slack.inbound`) act on data this machine has and always run.
//
// This inference is
// the LEGACY rule, kept byte-for-byte for `placement IS NULL` rows. A job that declares its own
// placement wins over it, because where a job's INPUT lives is a property of the job, not of the
// action_kind it happens to use:
//   'home' — the input is the shared brain (replicated rows), so one node writes the derived
//            rows;
//   'host' — the input is local to this machine (a local credential, a local store), so the job
//            runs wherever its own dispatch conditions pass here and is never gated by the
//            derivation home (the gws sync's Gmail credential is the live case).
const DERIVED_JOB_ACTION_KINDS = new Set(['skill', 'prompt']);
const NOT_DERIVATION_HOME = 'not_derivation_home';
const JOB_PLACEMENTS = Object.freeze(['home', 'host']);

// Retention: keep the newest 200 runs per job.
const DEFAULT_RUN_KEEP = 200;

function truncate(value, max) {
  const text = String(value == null ? '' : value);
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

/**
 * The read/write seam. An explicit `brain` (tests, and any in-process caller
 * that already holds the handle) is used directly; otherwise reads go to the
 * in-process brain handle and writes through the owner/worker seam — the same
 * split the task engine used.
 */
function resolveAccess(brain) {
  if (brain && typeof brain === 'object') {
    return {
      read: (method, args = []) => brain[method](...args),
      write: (method, args = []) => brain[method](...args),
    };
  }
  return {
    read: (method, args = []) => {
      // Worker-local read — NOT `lib/brain-service.readBrain`,
      // whose read-pool client does not exist in the worker processes (see the
      // header). Required lazily, inside the function, so this module stays
      // safe to load before brain.js has finished initialising.
      const brainModule = require('../brain');
      brainModule.ensureDb();
      return brainModule[method](...args);
    },
    write: (method, args = []) => require('../loops/brain-write').brainWrite(method, ...args),
  };
}

/**
 * The `connections` record is the ONE authority for "is this
 * connected?" — the runner reads the job's own kind instead of guessing.
 *
 *   - no requirement          → 'ok' (nothing to gate on)
 *   - a probed row            → its `state` (ok/unknown/degraded/reconnect_required/disabled)
 *   - never-probed kind       → 'unknown', which still runs (only
 *                               reconnect_required/disabled gate dispatch)
 *   - a kind outside the record's CHECK set is a bad ROW, not a reason to stop
 *     the tick — report it and fall back to the advisory 'unknown'.
 */
async function resolveConnectionState(io, job) {
  if (!job.requires_connection) return 'ok';
  try {
    const row = await io.read('getConnection', [job.requires_connection]);
    return (row && row.state) || 'unknown';
  } catch (err) {
    console.warn(`[job-runner] connection read failed for ${job.requires_connection}: ${err && err.message}`); // REPORT: advisory only — the job is judged as 'unknown' and still runs
    return 'unknown';
  }
}

function errorText(err) {
  if (!err) return '';
  return String(err.stack || err.message || err);
}

/**
 * The prompt executor: the same `chat.chat` call `loops/tasks.js executeChat`
 * (:1171) makes, in the same `'task'` channel, with the job's own thread-less
 * session id. Thread linkage is a separate concern.
 */
async function runPromptJob(job, { signal, timeoutMs } = {}) {
  const chatModule = require('../chat');
  const prompt = job.prompt == null ? '' : String(job.prompt);
  const result = await chatModule.chat(prompt, {
    channel: 'task',
    session_id: `job-${job.id}`,
    ...(timeoutMs > 0 ? { timeoutMs } : {}),
    ...(signal ? { abortSignal: signal } : {}),
  });
  return { resultText: (result && result.reply) || '' };
}

/**
 * The skill executor. `jobs/skill-executor.js` IS the task-skill path
 * (`loops/tasks.js executeSkill` moved), so a migrated morning-briefing job
 * behaves exactly as its task row did: `runScriptSkill`, `MEMDA_BRAIN_OPEN='readonly'`,
 * the skill-declared `timeout_ms` and the `skill_disabled` refusal.
 * `execution='agent'` skills route through the prompt executor.
 */
async function runSkillJob(job, { signal, timeoutMs } = {}) {
  const { executeSkill } = require('./skill-executor');
  const resultText = await executeSkill(
    `job-${job.id}`,
    { id: job.id, title: job.name, skill: job.action_ref },
    {
      timeoutMs,
      chatTimeoutMs: timeoutMs,
      taskTitle: job.name,
      log: () => {},
      chatExecutor: (_taskId, task, opts) => runPromptJob(
        { ...job, prompt: buildJobPrompt(task) },
        opts,
      ),
    },
  );
  return { resultText: resultText == null ? '' : String(resultText) };
}

/**
 * The builtin dispatch table (`slack.inbound` is one entry). Each handler is
 * `(job, {signal, timeoutMs}, deps) => { resultText }`; the module is required
 * lazily INSIDE the dispatch so `slack/inbound/*` (and its Slack web/token
 * dependencies) never load on a worker that has no builtin job to run. An
 * unknown ref keeps failing with `error.code='unknown_builtin'`.
 */
const BUILTIN_JOBS = {
  'slack.inbound': (job, opts, deps) => require('../slack/inbound/run').runSlackInbound(job, opts, deps),
};

async function runBuiltinJob(job, opts = {}, deps = {}) {
  const handler = BUILTIN_JOBS[job.action_ref];
  if (typeof handler !== 'function') {
    const err = new Error(`Unknown builtin: ${job.action_ref}`);
    err.code = 'unknown_builtin';
    throw err;
  }
  return handler(job, opts, deps);
}

function defaultExecutors() {
  return { prompt: runPromptJob, skill: runSkillJob, builtin: runBuiltinJob };
}

function executorFor(job, executors) {
  const table = executors || defaultExecutors();
  const executor = table[job.action_kind];
  if (typeof executor !== 'function') {
    const err = new Error(`No executor for action_kind="${job.action_kind}"`);
    err.code = 'unknown_action_kind';
    throw err;
  }
  return executor;
}

/** Run the executor under an AbortSignal + the job's timeout budget. */
async function runExecutorUnderBudget(executor, job, { timeoutMs, deps } = {}) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch { /* expected: an already-aborted signal throws nothing in Node, but a stub controller may */ }
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  }
  try {
    const result = await executor(job, {
      ...(controller ? { signal: controller.signal } : {}),
      timeoutMs,
    }, deps);
    return { ok: true, result: result || {}, timedOut: false };
  } catch (err) {
    return { ok: false, error: err, timedOut: timedOut || err?.code === 'MEMDA_TASK_TIMEOUT', output: err?.stderr_tail || '' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run ONE job: `startRun` → executor → `finishRun`, plus the two inbox writes
 * are allowed. Exported so `runJobNow` and the tests share exactly one path.
 */
async function runJob(job, { trigger = 'schedule', now = Date.now, executors, access, run: preRun = null, deps } = {}) {
  // `at` is the START instant (it stamps the run row and the executors' budget);
  // every FINISH write asks for the clock again, so `finished_at_ms`,
  // `duration_ms` and the `next_run_at_ms` folded in by `finishRun` are real. A
  // caller that hands in a fixed number keeps that number for both ends.
  const nowMs = () => (typeof now === 'function' ? now() : now);
  const at = nowMs();
  const io = access || resolveAccess(null);
  // `run` is normally started here; the run-now route starts it on the
  // HTTP thread instead, so that its 202 can carry the real run id, and passes
  // the row in.
  const run = preRun || await io.write('startRun', [job.id, { trigger, now: at }]);
  const wasAutoPaused = job.paused_reason === 'auto_disabled';
  const timeoutMs = Number.isFinite(Number(job.timeout_ms)) && Number(job.timeout_ms) > 0
    ? Number(job.timeout_ms)
    : DEFAULT_JOB_TIMEOUT_MS;

  let outcome;
  try {
    outcome = await runExecutorUnderBudget(executorFor(job, executors), job, { timeoutMs, deps });
  } catch (err) {
    // executorFor threw (no executor for the row's action_kind).
    outcome = { ok: false, error: err, timedOut: false, output: '' };
  }

  if (outcome.ok) {
    const resultText = truncate(outcome.result.resultText ?? '', 16000);
    if (outcome.result && outcome.result.status === 'skipped') {
      // An executor that did no work says so; the run is `skipped` — no Inbox item,
      // and job-store's finishRun leaves last_ok_at_ms and the failure streak untouched.
      const finished = await io.write('finishRun', [run.id, { status: 'skipped', resultText, now: nowMs() }]);
      return { run: finished?.run || run, job: finished?.job || job, status: 'skipped' };
    }
    let inboxItemId = null;
    if (job.delivery === 'inbox') {
      // One job_result item per successful run, idempotent on the run id.
      const added = await io.write('addInboxItem', [{
        kind: 'job_result',
        title: job.name,
        body: resultText,
        sourceRef: `job:${job.id}`,
        dedupeKey: `job_result:${run.id}`,
        payload: { job_id: job.id, run_id: run.id },
      }]);
      inboxItemId = added?.item?.id || null;
    }
    const finished = await io.write('finishRun', [run.id, {
      status: 'succeeded',
      resultText,
      inboxItemId,
      artifactPath: outcome.result.artifactPath || null,
      now: nowMs(),
    }]);
    return { run: finished?.run || run, job: finished?.job || job, status: 'succeeded' };
  }

  const errorClass = outcome.timedOut ? 'timeout' : classifySkillError(outcome.error);
  let artifactPath = null;
  try {
    artifactPath = writeRunArtifact({
      kind: 'job',
      id: run.id,
      error: errorText(outcome.error),
      output: outcome.output || '',
    });
  } catch (err) {
    console.warn(`[job-runner] artifact write failed for ${run.id}: ${err && err.message}`); // REPORT: the run row still lands, just without a body file
  }
  const finished = await io.write('finishRun', [run.id, {
    status: outcome.timedOut ? 'timed_out' : 'failed',
    errorClass,
    artifactPath,
    now: nowMs(),
  }]);

  const finishedJob = finished?.job || job;
  // Exactly one job_paused item on the transition into auto-pause. The
  // dedupe key carries paused_at_ms, so a later tick (which finds the job
  // already paused) can never write a second one.
  if (!wasAutoPaused && finishedJob && finishedJob.paused_reason === 'auto_disabled' && finishedJob.paused_at_ms != null) {
    await writeJobPausedItem(io, job, {
      pausedAtMs: finishedJob.paused_at_ms,
      consecutiveFailures: finishedJob.consecutive_failures,
      errorClass,
      runId: run.id,
    });
  }

  return {
    run: finished?.run || run,
    job: finishedJob,
    status: outcome.timedOut ? 'timed_out' : 'failed',
    error_class: errorClass,
  };
}

/**
 * The `jobs` scheduler job body. Runs at most DEFAULT_JOB_CONCURRENCY jobs
 * per tick, then applies run + artifact retention.
 *
 * @returns {Promise<{ran: number, skipped: number, considered: number, decisions: Array}>}
 */
async function runDueJobs({ now = Date.now, executors, brain, deps, placement } = {}) {
  const io = resolveAccess(brain);
  const at = typeof now === 'function' ? now() : now;
  // The `jobs` table is host-local and stays untouched; the placement gate
  // lives HERE, at the selection point, so a non-home node simply never selects a derived job.
  // `placement` is the test seam; production resolves it from CTM (cached 60 s).
  const resolvedPlacement = placement || await resolvePlacement();

  const jobs = await io.read('listJobs', [{ includeDisabled: true }]);
  const decisions = [];
  let ran = 0;
  let skipped = 0;
  let considered = 0;

  for (const job of jobs || []) {
    if (ran >= DEFAULT_JOB_CONCURRENCY) break;
    considered += 1;
    // The placement gate. A row that DECLARES its placement is judged by that
    // declaration; `placement IS NULL` keeps the derived-job inference exactly as it was
    // (silent skip, no run row, no log).
    const gate = placementGate(job, resolvedPlacement);
    if (gate) {
      skipped += 1;
      decisions.push({
        job_id: job.id,
        name: job.name,
        decision: 'skip',
        reason: gate.reason,
        details: gate.details,
      });
      if (gate.record) {
        try {
          await recordPlacementSkip(io, job, gate.reason, at);
        } catch (err) {
          console.warn(`[job-runner] skip record failed for ${job.id}: ${err && err.message}`); // REPORT: the tick still moves on, and the next reason change tries again
        }
      }
      continue;
    }
    // The connection record is the authority — a job that declares
    // a requirement is judged by its kind's row, and a job that declares none is
    // 'ok'. Only reconnect_required/disabled gate dispatch.
    const connectionState = await resolveConnectionState(io, job);
    const decision = decide(job, at, connectionState);
    if (decision.decision !== 'run') {
      skipped += 1;
      decisions.push({ job_id: job.id, name: job.name, ...decision });
      if (decision.reason === 'just_auto_disabled') {
        try {
          await applyDecisionAutoPause(io, job, at);
        } catch (err) {
          console.warn(`[job-runner] auto-pause write failed for ${job.id}: ${err && err.message}`); // REPORT: the job stays enabled and the next tick retries the same transition
        }
      } else if (decision.reason === 'connection_disabled' || decision.reason === 'connection_reconnect_required') {
        // A connection-gated skip used to be invisible — no
        // run row and no log — so a job whose machine lost its Google account sat
        // dark for weeks. Record it through the SAME once-per-reason-change helper
        // the placement gate uses: one skipped run row + one log line per state
        // change, and nothing on later ticks with the same reason.
        try {
          await recordPlacementSkip(io, job, decision.reason, at);
        } catch (err) {
          console.warn(`[job-runner] skip record failed for ${job.id}: ${err && err.message}`); // REPORT: the tick still moves on, and the next reason change tries again
        }
      }
      continue;
    }
    try {
      // `now` (the clock) is handed on as-is, not the tick instant `at`: the run
      // row's start/finish instants must come from the clock, or every
      // scheduler-driven run reports duration_ms 0. The tick's `at` still owns
      // the decision, so every candidate in this tick is judged at one instant.
      const result = await runJob(job, { trigger: decision.trigger, now, executors, access: io, deps });
      ran += 1;
      decisions.push({ job_id: job.id, name: job.name, ...decision, status: result.status });
    } catch (err) {
      // runJob reports its own failures on the run row; reaching here means the
      // run row itself could not be written (or the path is misconfigured).
      decisions.push({
        job_id: job.id,
        name: job.name,
        ...decision,
        error: truncate(errorText(err), 200),
      });
    }
  }

  const retention = await applyRetention(io);
  const approvals = await expireOverdueApprovals(io, at);
  return { ran, skipped, considered, decisions, retention, approvals };
}

function decide(job, at, connectionState) {
  const { decideJobDispatch } = require('./job-dispatch-decision');
  return decideJobDispatch(job, { now: at, connectionState });
}

/**
 * The placement gate, evaluated at the selection point.
 *
 *   - `placement === 'host'` → never gated here. The job's input is local, so whether it runs is
 *     `decideJobDispatch`'s call alone (its own `requires_connection` is the local authority).
 *   - `placement === 'home'` on the derivation home → not gated. Off it, the job is skipped with
 *     the placement's own reason ('box', 'member', 'role_unknown', 'paused') and the skip is
 *     OBSERVABLE (`record`): one run row + one log line per reason change.
 *   - `placement IS NULL` → the earlier rule, unchanged: a skill/prompt row off the derivation
 *     home is skipped silently with `NOT_DERIVATION_HOME`, and no run is recorded.
 *
 * A stored value outside `JOB_PLACEMENTS` is NOT a declaration (garbage must not silently switch
 * the legacy gate off), so it is judged by the NULL rule.
 *
 * @returns {null|{reason: string, details: object, record: boolean}}
 */
function placementGate(job, placement) {
  const declared = JOB_PLACEMENTS.includes(job.placement) ? job.placement : null;
  if (declared === 'host') return null;
  if (declared === 'home') {
    if (placement.home) return null;
    return {
      reason: placement.reason,
      details: { declared: 'home' },
      record: true,
    };
  }
  if (!placement.home && DERIVED_JOB_ACTION_KINDS.has(job.action_kind)) {
    return {
      reason: NOT_DERIVATION_HOME,
      details: { action_kind: job.action_kind, placement: placement.reason },
      record: false,
    };
  }
  return null;
}

/**
 * The observable half of a DECLARED-placement skip — ONE `job_runs` row (status
 * 'skipped', error_class = the reason) and ONE log line, written only when the reason differs
 * from the job's previous skip reason. The previous reason is read off the job's own run history
 * (`job.last_run`, the newest `job_runs` row, which brain/job-store.js's `listJobs` already
 * attaches), so a repeated tick with the same reason writes nothing: the run record IS the memo.
 *
 * A skip never advances `consecutive_failures` — job-store's `finishRun` moves the failure streak
 * for failed/timed_out only.
 *
 * @returns {Promise<boolean>} true when a run row was written
 */
async function recordPlacementSkip(io, job, reason, at) {
  const previous = job && job.last_run;
  const previousReason = previous && previous.status === 'skipped' && previous.error_class
    ? String(previous.error_class)
    : null;
  if (previousReason === String(reason)) return false;
  const run = await io.write('startRun', [job.id, { trigger: 'schedule', now: at }]);
  await io.write('finishRun', [run.id, { status: 'skipped', errorClass: String(reason), now: at }]);
  console.log(`[memda] Job skipped: ${job.name} (${reason})`);
  return true;
}

/**
 * The one place a `job_paused` inbox item is written. Idempotent by
 * dedupe key (`job_paused:<job_id>:<paused_at_ms>`), so the two ways a job can
 * reach auto-pause — `finishRun` folding in its 10th failure, or the decision
 * finding a row that is already at the cap — cannot produce two items.
 */
async function writeJobPausedItem(io, job, { pausedAtMs, consecutiveFailures, errorClass, runId = null }) {
  await io.write('addInboxItem', [{
    kind: 'job_paused',
    title: job.name,
    body: `Paused after ${consecutiveFailures} consecutive failures (${errorClass}).`,
    sourceRef: `job:${job.id}`,
    dedupeKey: `job_paused:${job.id}:${pausedAtMs}`,
    payload: {
      job_id: job.id,
      run_id: runId,
      consecutive_failures: consecutiveFailures,
      error_class: errorClass,
    },
  }]);
}

/**
 * The decision-side half of the auto-pause transition: a row that is still
 * enabled but already carries the full failure streak (`just_auto_disabled`).
 * `finishRun` normally performs the flip, so this only fires for a row that
 * arrived at the cap by another path.
 */
async function applyDecisionAutoPause(io, job, at) {
  const pausedAtMs = at;
  const updated = await io.write('updateJob', [
    job.id,
    { enabled: 0, paused_reason: 'auto_disabled', paused_at_ms: pausedAtMs },
    { now: at },
  ]);
  await writeJobPausedItem(io, job, {
    pausedAtMs,
    consecutiveFailures: updated?.consecutive_failures ?? job.consecutive_failures ?? 0,
    errorClass: 'internal',
  });
}

/**
 * Retention: keep the newest 200 runs per job and prune the artifact files they
 * no longer back. Both steps are best-effort — retention must never fail a tick.
 */
async function applyRetention(io) {
  try {
    const deleted = await io.write('pruneRuns', [{ keep: DEFAULT_RUN_KEEP }]);
    const keepIds = await io.read('listSurvivingRunIds', [{ keep: DEFAULT_RUN_KEEP }]);
    const pruned = pruneRunArtifacts({ kind: 'job', keepIds });
    return { runs_deleted: Number(deleted) || 0, artifacts_deleted: pruned };
  } catch (err) {
    console.warn(`[job-runner] retention skipped: ${err && err.message}`); // REPORT: retention is a housekeeping step; a failure here must not fail the tick
    return { runs_deleted: 0, artifacts_deleted: 0, error: truncate(errorText(err), 200) };
  }
}

/**
 * The durable-approval TTL sweep. One owner op per
 * tick — `expireApprovals({now})`, whose argument is a NUMBER and never a
 * function (a function in the arguments throws DataCloneError across the owner
 * IPC; see the same note on recoverLostRuns). Best-effort like retention: a
 * sweep failure must not fail the tick, and the next tick retries anyway.
 */
async function expireOverdueApprovals(io, at) {
  try {
    const expired = await io.write('expireApprovals', [{ now: at }]);
    return { expired: Number(expired) || 0 };
  } catch (err) {
    console.warn(`[job-runner] approval expiry skipped: ${err && err.message}`); // REPORT: a lapse the caller did not record stays pending and is re-swept next tick
    return { expired: 0, error: truncate(errorText(err), 200) };
  }
}

/**
 * Run one job now, out of band (`POST /jobs/:id/run`).
 *
 * `runId` is the row `http/jobs-api.js` already inserted with
 * `trigger='run_now'` (so its 202 could carry the id); when it is absent the run
 * is started here, which is what an in-process caller and the tests use.
 *
 * @returns {Promise<object|null>} the finished run, or null when the job is gone
 */
async function runJobNow(jobId, { executors, brain, now = Date.now, runId = null, deps } = {}) {
  const io = resolveAccess(brain);
  const job = await io.read('getJob', [jobId]);
  if (!job) return null;
  const preRun = runId ? await io.read('getJobRun', [runId]) : null;
  if (runId && !preRun) {
    const error = new Error(`run not found: ${runId}`);
    error.code = 'not_found';
    throw error;
  }
  const result = await runJob(job, { trigger: 'run_now', now, executors, access: io, run: preRun, deps });
  return result.run;
}

/**
 * A `running` run left behind by a crash becomes `lost` at daemon start.
 * Called next to `loops/tasks.js recoverInterruptedTasks`.
 */
async function recoverLostRuns({ brain, now = Date.now } = {}) {
  const io = resolveAccess(brain);
  // Resolve the clock HERE: over the owner IPC (`loops/brain-write.brainWrite` →
  // `brainCall`) the payload is structured-cloned, and the default `now` is the
  // `Date.now` FUNCTION — a function in the arguments throws DataCloneError, so
  // agent.js's boot-time recovery failed into its catch and stranded runs stayed
  // `running`.
  const at = typeof now === 'function' ? now() : now;
  return io.write('markLostRuns', [{ now: at }]);
}

module.exports = {
  runDueJobs,
  runJobNow,
  runJob,
  recoverLostRuns,
  defaultExecutors,
  runPromptJob,
  runSkillJob,
  runBuiltinJob,
  DEFAULT_JOB_TIMEOUT_MS,
  MAX_JOB_TIMEOUT_MS,
  MIN_JOB_TIMEOUT_MS,
  DEFAULT_TASK_EXECUTION_TIMEOUT_MS,
  MAX_TASK_EXECUTION_TIMEOUT_MS,
  MIN_TASK_EXECUTION_TIMEOUT_MS,
  DEFAULT_JOB_CONCURRENCY,
  DEFAULT_RUN_KEEP,
  DERIVED_JOB_ACTION_KINDS,
  NOT_DERIVATION_HOME,
  JOB_PLACEMENTS,
};
