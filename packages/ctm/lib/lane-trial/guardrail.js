'use strict';

// The GUARDRAIL — when TWO landed arm-B jobs have been reverted, the trial moves to `paused`, new lanes
// stop enrolling (`trial_skip: 'trial_paused'`), and an operator gets ONE attention event plus a board
// `trial` block. The trial resumes only on verified operator input (the `resume` path, untouched).
//
// WHY IT EXISTS. The trial measures a cheaper arm (B) against the default; if arm B's landings keep
// being reverted, the measurement is no longer "does B work", it is "is B breaking main". Two reverts is
// a fixed threshold (REVERT_PAUSE_AT), after which the trial stops enrolling rather than burning
// more B lanes on a model that is visibly not landing clean.
//
// TWO CALLERS, ONE RULE. `enrollLane` consults it BEFORE allocation (a paused verdict skips the very
// lane that tripped it) and the program watchdog tick calls it for every program with a live ACTIVE
// trial, throttled per trial by GUARDRAIL_EVAL_MS (a reverted landing can only appear where jobs land,
// so the tick — not the lane create — is the production trigger; the create-site call is the belt).
//
// WHAT COUNTS AS "REVERTED". Two independent shapes, UNIONED:
//   (1) a landed `kind:'revert'` job whose `revertOf.jobId` is one of this trial's arm-B landed jobs
//       (lib/landing/auto-revert.js#buildRevertRecord writes exactly that pair), and
//   (2) an arm-B landed job whose own integration commit — `progress.integrationOid`
//       (lib/landing/integration-transaction.js#projectJobCommitted) — is named by a
//       "This reverts commit <40hex>" line in the landing target's log since the trial opened (a
//       hand-made revert the auto-reverter did not write).
//
// ARM B IS IDENTIFIED BY THE LANE, NOT THE JOB: a job is an arm-B job when its
// `submittedBy.session` is an enrolled arm-B lane's lead session, OR its `branch` is that lane's branch
// (`<slug>-<last 6 of the ticket>`, the one spelling lib/program/lane-create.js#createLane cuts). Jobs
// created BEFORE `trial.createdAt` are ignored — a revert from an earlier trial is not this trial's
// evidence.
//
// EVERY READ IS INJECTED AND ASYNC WHERE IT SHELLS OUT. The landing queue's OWN readers
// (`lib/landing/queue.js#listJobs`) are the default, git runs through lib/process-launch.js's
// promisified `execFile` (ASYNC — this runs on the serving thread, bin/main-thread-lint.js), and the
// owner write is the injected `laneTrialMutate` (or `deps.dbModule.laneTrialStoreMutate`) so the
// serving process never holds a write handle. ANY read failure degrades to `{pause:false}` with a
// REPORTED warning: a torn landing directory must never throw into lane create or the watchdog tick.

const util = require('node:util');

const { getProgram, listLanes } = require('../program/store-read');
const { readEnrollment, readTrialById, readLiveTrial } = require('./store');

/** Pause arm B after this many reverted landings. */
const REVERT_PAUSE_AT = 2;
/** The watchdog tick's per-trial throttle (10 min) — the guardrail is a slow signal, and a
 *  landing queue directory is not free to walk every 60 s. */
const GUARDRAIL_EVAL_MS = 600000;
/** The git-log line a hand-made revert carries ("This reverts commit <40hex>"). */
const REVERT_LINE_RE = /This reverts commit ([0-9a-f]{40})/g;
/** The one terminal state a landing job counts in (lib/landing/queue.js#TERMINAL_STATES). */
const LANDED = 'landed';
/** Shape (1): the auto-reverter's job kind (lib/landing/auto-revert.js#buildRevertRecord). */
const REVERT_KIND = 'revert';
/** git's stdout cap for the (message-only) log read: the subjects are small, but a busy hour is not. */
const GIT_MAX_BUFFER = 4 * 1024 * 1024;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Epoch ms for an ISO timestamp, or null when it is unreadable. */
function parseMs(value) {
  const ms = Date.parse(String(value === undefined || value === null ? '' : value));
  return Number.isFinite(ms) ? ms : null;
}

/** The env every git call runs under: the process's, minus a leaked GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE
 *  (the lane's own repo names itself), exactly as lib/lane-trial/checkpoint.js#gitEnv does. */
function gitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

/** The default git runner: argv only, never a shell, and ASYNC (lib/process-launch.js) so a log read
 *  never blocks CTM's serving thread. Resolves `{ok, stdout, stderr, status}`, never rejects. */
function defaultExecFileAsync() {
  return util.promisify(require('../process-launch').execFile);
}

async function defaultGit(cwd, args) {
  try {
    const { stdout, stderr } = await defaultExecFileAsync()('git', args, {
      cwd, env: gitEnv(), encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, windowsHide: true,
    });
    return { ok: true, stdout: String(stdout), stderr: String(stderr || ''), status: 0 };
  } catch (error) {
    /* expected: a git command that legitimately exits non-zero (a missing ref, an empty log) -- the
     * caller reads `.ok`/`.status` and decides; this runner never rejects past it. */
    const stdout = error && error.stdout !== undefined ? String(error.stdout) : '';
    const stderr = error && error.stderr !== undefined ? String(error.stderr) : '';
    const status = error && typeof error.status === 'number' ? error.status : null;
    return { ok: false, stdout, stderr: stderr || (error && error.message ? String(error.message) : 'git failed'), status };
  }
}

/** The read-only job reader (`lib/landing/job-snapshot.js#listJobsSnapshot`), required LAZILY so this
 *  module does not pull the landing graph into every `lib/lane-trial` loader. This guardrail only
 *  READS job records, so it uses the per-file cached, deep-frozen snapshot instead of the
 *  queue's own mutating `listJobs`. */
function defaultListJobs(root) {
  return require('../landing/job-snapshot').listJobsSnapshot(root);
}

/** The landing root of a repo (`lib/landing/rewake-watch.js#landingRootFor`), required lazily for the
 *  same reason. */
function landingRootOfRepo(repoRoot) {
  return require('../landing/rewake-watch').landingRootFor(repoRoot);
}

function baseDeps(deps = {}) {
  return {
    ...deps,
    git: typeof deps.git === 'function' ? deps.git : defaultGit,
    listJobs: typeof deps.listJobs === 'function' ? deps.listJobs : defaultListJobs,
    now: typeof deps.now === 'function' ? deps.now : (() => new Date().toISOString()),
  };
}

/** The owner write, or null — `deps.laneTrialMutate`, else the db module's `laneTrialStoreMutate`,
 *  exactly the resolution lib/program/lane-create.js:1173 and lib/lane-trial/trial-route.js keep. */
function ownerMutate(deps) {
  if (typeof deps.laneTrialMutate === 'function') return deps.laneTrialMutate;
  if (deps.dbModule && typeof deps.dbModule.laneTrialStoreMutate === 'function') {
    return (op, args) => deps.dbModule.laneTrialStoreMutate(op, args);
  }
  return null;
}

/** The branch lib/program/lane-create.js#createLane cuts for a lane — `<slug>-<last 6 of ticket>`.
 *  `program_lanes` records no branch column, so the ONE spelling is re-derived here. */
function laneBranch(lane) {
  const slug = lane && nonEmptyString(lane.slug) ? String(lane.slug) : '';
  const ticket = lane && nonEmptyString(lane.ticketId) ? String(lane.ticketId) : '';
  if (!slug || !ticket) return '';
  return `${slug}-${ticket.slice(-6)}`;
}

/** This trial's enrolled ARM-B lanes (arm A and unenrolled lanes are not the trial's evidence). */
function armBLanesOf(trial, db) {
  const lanes = [];
  for (const lane of listLanes(db, trial.programId)) {
    const enrollment = readEnrollment(db, lane.ticketId);
    if (enrollment && String(enrollment.trialId) === String(trial.id) && enrollment.arm === 'B') lanes.push(lane);
  }
  return lanes;
}

/** The landing roots and the git work roots the arm-B lanes read from — the lane's OWN repo first
 *  (lib/program/escalation.js#landingRootOf's rule), plus any caller-wired override for tests. */
function rootsAndRepos(armBLanes, deps) {
  const roots = new Set();
  const repos = new Set();
  if (nonEmptyString(deps.landingRoot)) roots.add(String(deps.landingRoot));
  if (nonEmptyString(deps.repoRoot)) repos.add(String(deps.repoRoot));
  for (const lane of armBLanes) {
    const repoRoot = lane && nonEmptyString(lane.repoRoot) ? String(lane.repoRoot) : '';
    if (!repoRoot) continue;
    repos.add(repoRoot);
    try {
      const root = landingRootOfRepo(repoRoot);
      if (nonEmptyString(root)) roots.add(String(root));
    } catch (error) {
      // REPORT: an unresolvable landing root for ONE lane costs that lane its jobs, never the whole read
      console.warn(`[lane-trial-guardrail] landing root unresolved for ${repoRoot}: ${(error && error.message) || error}`);
    }
  }
  return { roots: [...roots], repos: [...repos] };
}

/** Every job record the read-only reader hands back over `roots`, de-duplicated by id. ASYNC because
 *  the production reader (`lib/landing/job-snapshot.js#listJobsSnapshot`) is async; a sync test stub
 *  returning a plain array still works, because `await` on a non-promise is a no-op. */
async function readJobs(roots, deps) {
  const jobs = [];
  const seen = new Set();
  for (const root of roots) {
    const rows = await deps.listJobs(root);
    for (const job of Array.isArray(rows) ? rows : []) {
      if (!job || job.id === undefined || job.id === null) continue;
      const id = String(job.id);
      if (seen.has(id)) continue;
      seen.add(id);
      jobs.push(job);
    }
  }
  return jobs;
}

/** A landed job whose session or branch is one of the arm-B lanes', created at or after the
 *  trial opened. An unreadable `timestamps.queued` cannot prove the job predates the trial, so it counts. */
function isArmBJob(job, { laneSessions, branches, sinceMs }) {
  if (!job || job.state !== LANDED) return false;
  const session = job.submittedBy && job.submittedBy.session ? String(job.submittedBy.session) : '';
  const branch = job.branch ? String(job.branch) : '';
  const matchesLane = (session && laneSessions.has(session)) || (branch && branches.has(branch));
  if (!matchesLane) return false;
  const queuedMs = job.timestamps ? parseMs(job.timestamps.queued) : null;
  if (sinceMs !== null && queuedMs !== null && queuedMs < sinceMs) return false;
  return true;
}

/** Shape (2): the revert oids a landing target's log names since the trial opened. */
async function revertOidsFromLog(trial, repos, deps) {
  const oids = new Set();
  if (!repos.length) return oids;
  const target = nonEmptyString(deps.landingTarget) ? String(deps.landingTarget) : 'main';
  const since = String(trial.createdAt || '');
  for (const repoRoot of repos) {
    const args = ['log', target, `--since=${since}`, '--format=%B'];
    const result = await deps.git(repoRoot, args);
    // A failed read is a read failure: the caller degrades to {pause:false} rather than guess.
    if (!result || !result.ok) throw new Error(`git log ${target} failed in ${repoRoot}`);
    for (const match of String(result.stdout || '').matchAll(REVERT_LINE_RE)) oids.add(match[1]);
  }
  return oids;
}

/**
 * Evaluate the guardrail for ONE trial — how many of its arm-B landed jobs have been reverted, and
 * whether that reaches REVERT_PAUSE_AT while the trial is still `active`.
 *
 * @param {{trial:object}} input the trial row (camelCase, lib/lane-trial/store.js#toTrialRow)
 * @param {{db?:object, git?:Function, listJobs?:Function, landingRoot?:string, repoRoot?:string,
 *   landingTarget?:string}} deps `git(cwd, args)` is ASYNC (`Promise<{ok,stdout,stderr,status}>`);
 *   `listJobs(root)` is the landing queue's own reader; `landingRoot`/`repoRoot`/`landingTarget` are
 *   test overrides (production resolves them from the lane's own repo).
 * @returns {Promise<{pause:boolean, reverted_job_ids:string[]}>} never throws
 */
async function evaluateGuardrail(input = {}, deps = {}) {
  const out = { pause: false, reverted_job_ids: [] };
  const trial = input && input.trial ? input.trial : null;
  if (!trial || !trial.id || !trial.programId) return out;
  try {
    const d = baseDeps(deps);
    if (!d.db) return out;
    const armBLanes = armBLanesOf(trial, d.db);
    if (!armBLanes.length) return out;
    const laneSessions = new Set();
    const branches = new Set();
    for (const lane of armBLanes) {
      if (nonEmptyString(lane.ctmSessionId)) laneSessions.add(String(lane.ctmSessionId));
      const branch = laneBranch(lane);
      if (branch) branches.add(branch);
    }
    const { roots, repos } = rootsAndRepos(armBLanes, d);
    const jobs = await readJobs(roots, d);
    const sinceMs = parseMs(trial.createdAt);
    const bJobs = jobs.filter((job) => isArmBJob(job, { laneSessions, branches, sinceMs }));
    const bById = new Map(bJobs.map((job) => [String(job.id), job]));
    const reverted = new Set();
    // (1) an auto-revert job that names one of this trial's arm-B jobs.
    for (const job of jobs) {
      if (!job || job.state !== LANDED || job.kind !== REVERT_KIND) continue;
      const culprit = job.revertOf && job.revertOf.jobId ? String(job.revertOf.jobId) : '';
      if (culprit && bById.has(culprit)) reverted.add(culprit);
    }
    // (2) an arm-B job whose integration commit a log line reverts by name.
    const oids = await revertOidsFromLog(trial, repos, d);
    if (oids.size) {
      for (const job of bJobs) {
        const oid = job.progress && job.progress.integrationOid ? String(job.progress.integrationOid) : '';
        if (oid && oids.has(oid)) reverted.add(String(job.id));
      }
    }
    out.reverted_job_ids = [...reverted];
    out.pause = reverted.size >= REVERT_PAUSE_AT && String(trial.state) === 'active';
    return out;
  } catch (error) {
    // REPORT: a read fault is "cannot evaluate", never a pause; lane create and the tick are unaffected
    console.warn('[lane-trial-guardrail] evaluation failed:', (error && error.message) || error);
    return out;
  }
}

/** The EM session the pause notice is addressed to, or '' — the same read lib/program/escalation.js uses. */
function emSessionIdOf(trial, deps) {
  try {
    const program = deps.db ? getProgram(deps.db, trial.programId) : null;
    if (program && program.emCtmSessionId) return String(program.emCtmSessionId);
  } catch (error) {
    // REPORT: an unreadable program row resolves to no EM; the empty target is dropped by the enqueue
    console.error('[lane-trial-guardrail] program row unreadable; pause notice not addressed:', (error && error.message) || error);
  }
  return '';
}

/** ONE attention event — `{source:'lane_trial', reason:'trial:b_paused', trial_id, reverted}` —
 *  through the router when one is wired, else the program store's `programEventEnqueue` op (the exact
 *  pair lib/program/escalation.js#enqueueStageEvent uses). A refused enqueue never un-pauses the trial. */
async function enqueuePausedEvent(trial, revertedIds, deps) {
  const payload = {
    source: 'lane_trial',
    reason: 'trial:b_paused',
    trial_id: String(trial.id),
    reverted: revertedIds.length,
  };
  const target = emSessionIdOf(trial, deps);
  try {
    if (deps.router && typeof deps.router.enqueue === 'function') {
      await deps.router.enqueue({ programId: trial.programId, target, kind: 'attention', payload });
      return;
    }
    if (typeof deps.mutate === 'function') {
      const atMs = parseMs(deps.now());
      const stamp = atMs === null ? Date.now() : atMs;
      await deps.mutate('programEventEnqueue', {
        programId: trial.programId,
        targetCtmSessionId: target,
        kind: 'attention',
        payloadJson: JSON.stringify(payload),
        nextRetryAtMs: stamp,
        createdAtMs: stamp,
      });
    }
  } catch (error) {
    // REPORT: the pause already happened; a refused enqueue must not undo it (the same disposition
    // lib/program/escalation.js#enqueueStageEvent keeps).
    console.error('[lane-trial-guardrail] pause event enqueue failed:', (error && error.message) || error);
  }
}

/**
 * Evaluate, and pause the trial when it is warranted. Idempotent BY CONSTRUCTION — the trial row
 * is RE-READ from `deps.db` before the decision, so a second call (or a caller holding a stale row)
 * sees the `paused` state the first one wrote and never pauses (or enqueues) a second time.
 *
 * @param {{trial:object}} input
 * @param {{db?:object, laneTrialMutate?:Function, dbModule?:object, mutate?:Function, router?:object,
 *   git?:Function, listJobs?:Function, now?:Function}} deps as `evaluateGuardrail`'s, plus the owner
 *   write and the event sink.
 * @returns {Promise<{paused:boolean, reverted_job_ids:string[]}>} `paused` is true only when THIS call
 *   moved the trial to `paused`; a read/write failure answers `paused:false` (never a false pause).
 */
async function applyGuardrail(input = {}, deps = {}) {
  const given = input && input.trial ? input.trial : null;
  if (!given || !given.id) return { paused: false, reverted_job_ids: [] };
  const d = baseDeps(deps);
  let trial = given;
  if (d.db) {
    const fresh = readTrialById(d.db, given.id);
    if (fresh) trial = fresh;
  }
  const verdict = await evaluateGuardrail({ trial }, d);
  if (!verdict.pause) return { paused: false, reverted_job_ids: verdict.reverted_job_ids };
  const mutate = ownerMutate(d);
  if (typeof mutate !== 'function') {
    console.warn('[lane-trial-guardrail] no lane-trial owner mutation wired; trial not paused');
    return { paused: false, reverted_job_ids: verdict.reverted_job_ids };
  }
  const at = d.now();
  try {
    mutate('trialUpdateState', {
      id: trial.id,
      state: 'paused',
      // The op's own arg name is `pauseJson` and the store writes it as TEXT (`nullableText`), so the
      // note is serialised here — the board and the trial door parse it back (`trialJson`).
      pauseJson: JSON.stringify({ reason: 'b_reverted', reverted_job_ids: verdict.reverted_job_ids, at }),
      updatedAt: at,
    });
  } catch (error) {
    // REPORT: the pause write failed; the trial stays active and a later tick retries it
    console.warn('[lane-trial-guardrail] pause write failed:', (error && error.message) || error);
    return { paused: false, reverted_job_ids: verdict.reverted_job_ids };
  }
  await enqueuePausedEvent(trial, verdict.reverted_job_ids, d);
  return { paused: true, reverted_job_ids: verdict.reverted_job_ids };
}

/**
 * Build the program WATCHDOG's guardrail tick step. The returned function walks the
 * ACTIVE programs it is handed, finds each one's live `active` trial, and runs `applyGuardrail` at most
 * once per {@link GUARDRAIL_EVAL_MS} PER TRIAL — the throttle map is THIS factory's closure, so it lives
 * exactly as long as the watchdog instance that built it, and a process that restarts simply
 * re-evaluates (the pause is idempotent).
 *
 * A trial that is not `active`, an unreadable program or a failed evaluation is skipped/REPORTED and
 * never thrown into the tick: the next tick retries, exactly like every other watchdog step.
 *
 * @param {{applyGuardrail?:Function, readLiveTrial?:Function, evalMs?:number, guardrailDeps?:Function}} deps
 *   `guardrailDeps()` is called per evaluation (so the live db handle is read at call time).
 * @returns {(input:{programs?:string[], handle?:Function, at?:number}) => Promise<{paused:number}>}
 */
function createGuardrailStep({ applyGuardrail: apply = applyGuardrail, readLiveTrial: readLive = readLiveTrial, evalMs = GUARDRAIL_EVAL_MS, guardrailDeps = () => ({}) } = {}) {
  const lastRun = new Map();
  const throttleMs = Number.isFinite(Number(evalMs)) && Number(evalMs) > 0 ? Number(evalMs) : GUARDRAIL_EVAL_MS;
  return async function guardrailStep({ programs, handle, at } = {}) {
    let paused = 0;
    const atMs = Number.isFinite(Number(at)) ? Number(at) : Date.now();
    for (const programId of Array.isArray(programs) ? programs : []) {
      let trial = null;
      try {
        trial = readLive(handle(), programId);
      } catch (error) {
        // REPORT: an unreadable program costs only its own guardrail pass this tick
        console.warn('[lane-trial-guardrail] trial read failed:', (error && error.message) || error);
        continue;
      }
      if (!trial || !trial.id || String(trial.state) !== 'active') continue;
      const key = String(trial.id);
      const last = lastRun.get(key);
      if (Number.isFinite(last) && atMs - last < throttleMs) continue;
      lastRun.set(key, atMs);
      try {
        const verdict = await apply({ trial }, guardrailDeps());
        if (verdict && verdict.paused) paused += 1;
      } catch (error) {
        // REPORT: the guardrail is level-triggered; a failure here is retried on a later tick
        console.warn('[lane-trial-guardrail] tick evaluation failed:', (error && error.message) || error);
      }
    }
    return { paused };
  };
}

module.exports = {
  evaluateGuardrail, applyGuardrail, laneBranch, createGuardrailStep,
  REVERT_PAUSE_AT, GUARDRAIL_EVAL_MS,
};
