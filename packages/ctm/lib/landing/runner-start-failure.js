'use strict';
// Defect 1: everything `land sync` needs to tell "the runner started" from "the runner provably
// never started", extracted from `sync-cli.js` (which must stay inside its 1500-line ceiling) into its
// own module. It owns the launcher call (`ensureRunner`), the mirror guard and at-once settlement
// (`startSyncRunner`/`settleRunnerStart`), the ONE typed failure and the sync payload the CLI reports.
//
// The defect this names: `runner-launch.js`'s direct shape reports an asynchronous `spawn` `error`
// (EAGAIN on a starved host) only through the progress stream, so before this change `land sync` could
// not tell "runner started" from "runner never started" and waited out `SYNC_ORPHAN_GRACE_MS` (120 s)
// before reporting a job that was still `queued`. Now the launch verdict is observable
// (`launchRunner().started`) and this module turns it into a settlement the sync verb can act on at once.
//
// The process-level bindings `sync-cli.js` holds (its launcher, its mirror predicate, its progress
// sink) are injected at the call sites, so this module reads none of that file's state and the
// dependency stays one-way: `sync-cli.js` requires this module, never the reverse.
const lease = require('./lease');
const queue = require('./queue');
const { landingError } = require('./git');
const sync = require('./sync');
// The launcher's own safe-reason mapper (`error.code` -> bounded CODE, never a message), so a spawn
// failure reported to the sync caller is spelled exactly as the launcher spells it.
const { failureReason: launcherFailureReason } = require('./runner-launch');

// The ONE typed failure for "the runner this sync needed never started". `syncRepo` catches this code
// and turns it into the payload `runnerStartFailurePayload` builds; the job it names is left `queued`.
function runnerStartFailedError(jobId, reason, attempt, ctx) {
  const code = reason || 'unknown';
  return landingError('runner_start_failed', `the landing runner never started (${code}); sync job ${jobId || '(none)'} is still queued`, {
    jobId: jobId || null,
    reason: code,
    attempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1,
    root: ctx ? ctx.root : null,
  });
}

// Settle a runner start from what `ensureRunner` returned, without waiting when the answer is already
// known. `null` means "started, or another runner holds the lease" — a runner we did not launch is not
// ours to judge here. `{ reason }` means the runner provably never started: either the synchronous
// throw (`failed`) or the async `spawn` error event (`started`).
async function runnerStartFailure(runner) {
  if (!runner || runner.runner === 'other') return null;
  if (runner.failed) return { reason: runner.reason || 'unknown' };
  if (runner.started && typeof runner.started.then === 'function') {
    const outcome = await runner.started;
    if (outcome && outcome.ok === false) return { reason: outcome.reason || 'unknown' };
  }
  return null;
}

// The sync verb's payload for a runner that never started: a verdict of its own (`runner_start_failed`,
// non-zero through `sync.exitCodeForVerdict`), the job it left `queued`, and the launcher's safe CODE.
// Shaped like the `gate_failed`/`publish_failed` results `syncOnce` builds (an `attemptsDetail` row per
// attempt, an `error: {code, message}`), so every reader of a sync payload keeps working unchanged.
function runnerStartFailurePayload(error, config) {
  const publish = (config && config.publish) || {};
  const jobId = (error && error.jobId) || null;
  const reason = (error && error.reason) || null;
  const attempt = Number.isSafeInteger(error && error.attempt) && error.attempt > 0 ? error.attempt : 1;
  return {
    contract: sync.CONTRACT,
    verdict: 'runner_start_failed',
    remote: publish.remote || null,
    branch: publish.branch || null,
    jobId,
    reason,
    attempts: attempt,
    attemptsDetail: [{ attempt, jobId, state: 'queued', verdict: null }],
    error: {
      code: 'runner_start_failed',
      message: reason ? `the landing runner never started: ${reason}` : 'the landing runner never started',
    },
  };
}

// `syncRepo`'s catch arm: a runner that provably never started settles with an HONEST verdict of its
// own, not the `gate_failed` a still-queued job would otherwise produce after the orphan grace, and not
// a stack trace. Any other error is re-thrown untouched. Non-zero exit comes free: `sync.exitCodeForVerdict`
// is non-zero for a verdict that is none of the ok ones, and the job is left `queued` and pickable.
function runnerStartCatch(error, config, progress) {
  if (!error || error.code !== 'runner_start_failed') throw error;
  progress(`sync: the landing runner never started (${error.reason || 'unknown'}); job ${error.jobId || '(none)'} is still queued`);
  return runnerStartFailurePayload(error, config);
}

// Stay SYNCHRONOUS — `resolve-cli.js` reads `started.pid` on the line after the call — but hand the
// caller the runner-launch verdict too: `failed`/`reason` for a start already known to have failed, and
// `started` (never a rejection) for the async `spawn` outcome. `runner: 'other'` means an existing
// holder is live and this call started nothing, so there is no verdict to give. `spawnRunner` is
// injected because `bin/land.js` binds it into `sync-cli.js` at load time.
function ensureRunner(ctx, spawnRunner) {
  const holder = lease.read(ctx.root);
  if (holder && !lease.isDead(holder)) return { runner: 'other', pid: holder.pid, failed: false, reason: null, started: null };
  const started = spawnRunner(ctx);
  if (!started) return { runner: 'self', pid: null, failed: true, reason: 'unknown', started: null };
  return { runner: 'self', pid: started.pid, failed: Boolean(started.failed), reason: started.reason || null, started: started.started || null };
}

// `runSyncTrain`'s launcher step: the mirror guard plus the launcher call, with a synchronous launcher
// throw normalized here. runner-launch.js's own rule is that a SYNCHRONOUS throw is an unsuccessful
// launcher lifecycle exactly like an `'error'` event, so it settles here too — never a stack trace out
// of `land sync` and never the 120 s orphan wait. (The scope shape already turns its sync throw into
// `{failed:true}`; the direct shape's propagates out of `launchRunner` by design, pinned by
// tests-integration/landing-runner-code.test.js.) Returns null on a mirror, where no runner is started.
async function startSyncRunner(ctx, config, claim, attempt, deps) {
  if (deps.isMirror(ctx.cwd, config)) return null;
  try {
    return deps.ensureRunner(ctx);
  } catch (error) {
    throw runnerStartFailedError(claim.jobId, launcherFailureReason(error), attempt, ctx);
  }
}

// The awaited half of the settlement: a launcher whose `spawn` never fired (or whose synchronous call
// threw) throws the typed failure AT ONCE, so the caller never spends the orphan grace on a job that is
// still `queued`. A runner we did not start (`runner: 'other'`) is not ours to judge and passes through.
async function settleRunnerStart(runner, claim, attempt, ctx) {
  const startFailure = await runnerStartFailure(runner);
  if (startFailure) throw runnerStartFailedError(claim.jobId, startFailure.reason, attempt, ctx);
}

// The sync verb's wait for its runner's verdict, kept beside the runner-start helpers because it is the
// same concern: is a runner working this queue at all? Moved out of `sync-cli.js` (line ceiling) with
// its clock bindings injected — `delay`, `waitTimeoutMs` and `pollMs` come from the caller's
// `configure({...})`. A sync job settles in TWO steps: the train lands (the queue record flips to
// `landed`) and only then does the runner push and write `job.sync` (`finishSyncJob`). Waiting on the
// terminal state alone would read the record inside that window and report a missing verdict, so this
// waits for the verdict itself. A terminal state is only trusted once the runner that was going to
// write it is gone — that case really is `sync_verdict_missing` and is reported, not waited out.
const SYNC_ORPHAN_GRACE_MS = 120000;

async function waitForSyncJob(ctx, jobId, opts) {
  const deadline = Date.now() + opts.waitTimeoutMs;
  let orphanedSince = null;
  for (;;) {
    const job = queue.readJob(ctx.root, jobId);
    if (job && job.sync) return { jobId, state: job.state, reason: job.reason || null, sync: job.sync, waited: true };
    const holder = lease.read(ctx.root);
    // Defect 2: the BOUNDED liveness question (fresh heartbeat, not the 30 min takeover ceiling);
    // quiet and unreadable both read "not live", so the 120 s orphan bound below starts here.
    const live = lease.isResponsive(holder);
    if (job && queue.TERMINAL_STATES.includes(job.state) && !(job.state === 'landed' && live)) {
      // Settled without a verdict and nobody is left to write one: a real `sync_verdict_missing`.
      return { jobId, state: job.state, reason: job.reason || null, sync: null, waited: true };
    }
    if (live) orphanedSince = null;
    else {
      if (orphanedSince === null) orphanedSince = Date.now();
      // Nothing is draining the queue (the runner died, or never started): report rather than hang.
      if (Date.now() - orphanedSince > SYNC_ORPHAN_GRACE_MS) {
        return { jobId, state: job ? job.state : 'queued', reason: job ? job.reason || null : null, sync: null, waited: true };
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { jobId, state: job ? job.state : 'queued', reason: null, sync: null, waited: true };
    await opts.delay(Math.min(opts.pollMs, remaining)); // eslint-disable-line no-await-in-loop
  }
}

module.exports = {
  runnerStartFailedError,
  runnerStartFailure,
  runnerStartFailurePayload,
  runnerStartCatch,
  ensureRunner,
  startSyncRunner,
  settleRunnerStart,
  SYNC_ORPHAN_GRACE_MS,
  waitForSyncJob,
};
