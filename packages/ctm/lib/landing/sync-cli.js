'use strict';
// The CLI half:
// `land sync`, the queue side of a sync job, and the four origin doctor checks.
//
// This is a PURE MOVE out of bin/land.js (that file is under a frozen size ceiling). land.js keeps
// owning the process-level helpers — `progress`/`emit*`, the detached runner spawn, the guard
// renderer/reader, and the git wrappers — and hands them over ONCE through `configure()`. Nothing in
// here is a second implementation of any of them, and no behaviour changed with the move.
//
// Keeps its shape across the move: the ONE publish site is `sync.pushMain` in
// lib/landing/sync.js; the only other `git push` reachable from this module is doctor's
// `--dry-run --porcelain` credential probe, which never transfers a ref.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { runGitRaw, revParseOrNull, mainWorktreeOf, mergeTree, isAncestor } = require('./git');
// The box-role decision (`landing.integrator` vs this clone's `landing.boxId`), the same
// module every other landing guard reads. Reached directly rather than through forward.js so this
// module's own graph stays a tree (see `isMirror` below).
const integratorRole = require('./integrator');
// The `integrator-machine` doctor check, carved out to keep this file under its size ceiling.
const { integratorMachineState } = require('./integrator-machine-state');
const { strFlag, boolFlag } = require('../env-flags');
const lease = require('./lease');
// The runner-start-failure concern and the sync wait, carved out so this file stays inside
// its line ceiling (the wait moved with it — it is the same "is a runner working this queue?" question).
const { runnerStartCatch, ensureRunner: ensureRunnerVia, startSyncRunner, settleRunnerStart, waitForSyncJob: waitForSyncJobVia, SYNC_ORPHAN_GRACE_MS } = require('./runner-start-failure');
const queue = require('./queue');
const train = require('./train');
const sync = require('./sync');
const mergeFirst = require('./merge-first');
// The `.ctm.json#landing.refresh[]` pass this route runs BEFORE it lands — the SAME module
// every other landing path runs it through (`merge-first.js#admitTrain`, and `train.refreshTrain` on the
// gated paths), never a second implementation of the pass.
const mergeFirstRefresh = require('./merge-first-refresh');
// The post-publish nudge that closes the mirror's fallback window (see `nudgeMirrors`).
const nudge = require('./nudge');
// The lint chain's runner and its per-phase comparison — REUSED,
// never re-implemented, so a clean sync merge is linted exactly as a merge-first admission lints it.
const triage = require('./triage');
const landingWindow = require('./window');
const { loadLandingConfig, loadTargetLandingConfig } = require('./config');
// The entry-script directory by PROBE ('bin' here, 'tools' in the OSS export — the export
// RENAMES it), so the deps-doctor path below is never a layout literal.
const { binScript } = require('@memda/shared/repo-root');

// Injected by bin/land.js at load time (see the `syncCli.configure({...})` call there). Held as plain
// bindings rather than a `deps.` prefix so the moved function bodies stay byte-comparable with the
// file they came from — which is the whole point of a pure move.
let progress = () => {};
let emitLine = () => {};
let emitJson = () => {};
let emitJsonOrLine = () => {};
let delay = () => Promise.resolve();
let context = null;
let branchRef = null;
let spawnRunner = null;
let readGuardState = null;
// forward.js's sweep of parked forwards, injected by bin/land.js (forward.js already requires
// this module for the runner hand-off, so a require from here would be a cycle).
let replayAllPendingForwards = null;
let CONTRACT = 1;
let WAIT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
let POLL_MS = 200;

// A fence refusal is RETRYABLE, and the record states the horizon at which the next
// attempt happens. That horizon is this box's own publish-follow interval — `landing.publish.followIntervalMs`,
// the tick that looks at origin again — with this fallback for a config that names none. It is a NUMBER on a
// record, NOT a sleeper: nothing here waits, and the real bound on the retry is `publish.maxRetrains`
// attempts (see `finishSyncJob`). No machine name, no wall-clock dependency, no `setTimeout`.
const FENCE_RETRY_AFTER_MS = 15 * 60 * 1000;

// Is THIS box a mirror? A mirror never publishes origin and never enqueues a `kind:sync`
// job — only the integrator does — so every push/runner site below asks this first.
// A role read that fails (git missing, a cwd outside a work tree) reads as "not a mirror", exactly as
// nudge.js and integrator-cli.js resolve it: the guard must never turn a working `land sync` into a
// new refusal on a box it cannot classify.
function isMirror(cwd, config) {
  try {
    const role = integratorRole.role(config, cwd);
    return Boolean(role.configured && role.role === 'mirror');
  } catch (error) {
    /* REPORT: no readable box id — the previous behaviour is preserved, and the caller keeps the
       role it would have had before this guard existed */
    progress(`sync: cannot read this box's landing role (${(error && error.code) || 'unexpected'}); assuming it is not a mirror`);
    return false;
  }
}

// Replay the forwards PARKED on this box (state `forwarding`, see lib/landing/forward.js).
// A failure here is REPORTED and never thrown, and the return value is deliberately unused by the
// caller: a parked packet cannot change a sync verdict, however it ends.
async function replayParkedForwards(ctx) {
  if (typeof replayAllPendingForwards !== 'function') return [];
  try {
    const replayed = await replayAllPendingForwards(ctx);
    const parked = replayed.filter((entry) => entry.pending);
    if (parked.length) {
      progress(`sync: ${parked.length} forward(s) still parked (the integrator is unreachable); they replay automatically`);
    }
    return replayed;
  } catch (error) {
    /* REPORT: the sync verdict is already computed — a replay fault must never turn it into a failure */
    progress(`sync: could not replay parked forwards (${(error && error.code) || 'unexpected'}): ${(error && error.message) || error}`);
    return [];
  }
}

// --- The mirror ACTIVE-job invariant ------------------------
//
// On a mirror the landing `order` must never hold an ACTIVE job — such a job is forwarded, or
// alarmed. Nothing may fabricate a terminal state for it.
//
// The failure closed: a job submitted just before the
// flip was enqueued LOCALLY — `integrator.role()` then saw no `landing.integrator` key, so
// `maybeForward` returned `null` (forward.js:1166) — and when the flip propagated this box became
// a MIRROR holding an orphan `queued` job nothing asked about again: forwarding is push-only and runs
// once, inside `land submit` (no `land forward` verb, no pull op), the runner refuses on a mirror
// (`forward.requireIntegrator`), and the sweep acted on `forwarding`/`forwarded` only.
// LEVEL-TRIGGERED, like the accounting pass beside it: every beat re-derives the answer from
// `queue.json`, so a missed tick self-heals on the next one.
//
// The CALL SITE is the third arm of `forward.js#replayAllPendingForwards`, reached by `syncRepo`'s
// mirror branch above on this box's only always-on landing timer (the CTM origin-follower's 15-minute
// tick): no new daemon, no runner on a mirror. The BODY lives here for two gate
// failures rather than taste: `forward.js` is at its 1500-line ceiling, and this module may not
// `require('./forward')` — that edge already exists the other way (its runner hand-off), so the reverse
// one is the cycle `../../tools/dependency-lint.js` reports as `cycles: 1 exceeds baseline ceiling 0`. The
// sweep hands the machinery over as `api`: the same functions a submit-time forward uses.
const EVENT_CONTRACT = 2; // The metrics contract an EVENT row carries (queue/parts/02-main-red.js)
// The alarm's row name, on the append-only channel the existing alarms use (`fence_stale`,
// `runner_code_stale`): one row per pass per job, naming the box and the job.
const MIRROR_ACTIVE_EVENT = 'mirror_active_stranded';

// ONE alarm row for an ACTIVE job this mirror could not forward. The JOB IS NOT
// TOUCHED — it stays `queued`, the truthful record: this box still holds it and cannot drain it.
function alarmMirrorActive(ctx, job, role, code, message) {
  queue.appendMetric(ctx.root, {
    contract: EVENT_CONTRACT,
    event: MIRROR_ACTIVE_EVENT,
    severity: 'structural',
    jobId: job.id,
    branch: typeof job.branch === 'string' ? job.branch : null,
    state: job.state,
    boxId: role.boxId || null,
    integrator: role.integrator || null,
    code,
    message: String(message == null ? '' : message).slice(0, 500),
    at: queue.nowIso(),
  });
  progress(`sync: job ${job.id} is ${job.state} on this mirror and was not forwarded (${code}): ${message}`);
  return { jobId: job.id, stranded: true, code };
}

/**
 * ONE job: forward an ACTIVE job this mirror cannot drain, or alarm about it. Returns the
 * sweep's entry shape — `[]` when this box is not a mirror or the job is not ACTIVE. TOTAL BY
 * CONSTRUCTION: it runs on a beat nobody watches, so no failure may escape as a throw; every refusal is
 * ONE alarm row and an untouched job. `deps` is the sweep's own (its transport/carrier seams); `api` is
 * `forward.js`'s machinery (above); `deps.config`/`deps.role` are the test seams for this box's role.
 */
async function forwardOrphanActive(ctx, job, deps = {}, api = null) {
  if (!api || !queue.ACTIVE_STATES.includes(job.state)) return [];
  let config;
  let role;
  try {
    config = deps.config || loadTargetLandingConfig(ctx.cwd);
    role = deps.role || integratorRole.role(config, ctx.cwd);
  } catch (error) {
    /* REPORT: this box's role cannot be read (no git, or a cwd outside a work tree), so the pass cannot
       even ask whether it is a mirror — the job is untouched and the next tick asks again. Never an
       alarm: a box whose role is unreadable is not known to be a mirror. */
    progress(`sync: cannot read this box's landing role (${(error && error.code) || 'unexpected'}); the mirror invariant is not applied on this tick`);
    return [];
  }
  // An integrator DRAINS the job it holds — its own runner takes it from the order.
  if (role.role !== 'mirror') return [];
  // A mirror with no `landing.boxId` cannot be NAMED as the forwarder, and a forward nobody can
  // attribute is worse than none. The submit-time path refuses the same condition INSIDE its own `try`
  // (`maybeForward`), so this sweep finishes that job `failed/forward_failed`; on a beat there is no session
  // to catch a throw, so this is the alarm ("at minimum emit the alarm").
  if (!role.boxId) {
    return [alarmMirrorActive(ctx, job, role, 'mirror_box_unnamed', 'this box is a mirror but has no `git config landing.boxId`; run `land mirror init --integrator-repo <path>`')];
  }
  if (typeof job.branch !== 'string' || !job.branch || typeof job.tip !== 'string' || !job.tip) {
    return [alarmMirrorActive(ctx, job, role, 'job_not_forwardable', `job ${job.id} carries no branch/tip to build a packet from (branch=${JSON.stringify(job.branch || null)}, tip=${JSON.stringify(job.tip || null)})`)];
  }
  const session = job.submittedBy && typeof job.submittedBy.session === 'string' ? job.submittedBy.session : null;
  const hops = [];
  let base; let packet; let result;
  try {
    // The same order of operations as `maybeForward` (forward.js:1186-1206), through the same helpers.
    const machine = deps.machine || role.integrator;
    const carriers = api.carriersFor(ctx.cwd, { ...deps, session, machine });
    if (!carriers.length) api.transportFor(ctx.cwd, { ...deps, session, machine }); // throws its ONE typed refusal
    base = api.originTip(ctx.cwd, config);
    packet = api.buildPacket(ctx.cwd, config, { jobId: job.id, base, tip: job.tip, branch: job.branch, session, boxId: role.boxId, title: job.title });
    const integratorRepo = deps.integratorRepo || api.localConfig(ctx.cwd, 'landing.integratorRepo');
    result = await api.sendOverCarriers(packet, { carriers, integratorRepo, from: role.boxId, session, hops });
  } catch (error) {
    return [alarmMirrorActive(ctx, job, role, (error && error.code) || 'forward_failed', (error && error.message) || String(error))];
  }
  // The integrator REFUSED the packet (its precheck's verdict — `conflict_at_submit`, `not_integrator`,
  // …). The submitter's session is long gone, so nobody is left to relay it to: the job keeps its state
  // and the row carries the answer. Deliberately NOT `relayRefusal`'s `finishJob(failed)` — this job has
  // never been adjudicated on this box, and fabricating a terminal state is forbidden.
  if (!result.ok) {
    const failure = result.payload && result.payload.error;
    const nested = failure && typeof failure === 'object' ? failure : null;
    const code = typeof failure === 'string' ? failure : (nested && nested.code) || 'forward_refused';
    const message = (nested && nested.message) || (result.payload && result.payload.message) || `the integrator refused ${job.id}`;
    return [alarmMirrorActive(ctx, job, role, code, message)];
  }
  // Forwarded: the SAME record a submit-time forward writes, so nothing downstream can tell the two
  // apart — the job leaves the local order (it is a mirror: the order is what a runner takes from, and
  // this box must never hold an ACTIVE job) and `forwarded` is the hand-off the sweep's own first two
  // arms already read back.
  const forwarded = {
    integrator: role.integrator,
    integratorJobId: result.integratorJobId,
    base,
    at: queue.nowIso(),
    proofs: packet.proofs.length,
  };
  api.recordForwarded(ctx.root, job.id, { state: 'forwarded', reason: null, forwarded, ...(hops.length ? { forwardHops: hops } : {}), runnerPid: null });
  api.recordForwardMetric(ctx.root, { jobId: job.id, from: role.boxId, integratorJobId: result.integratorJobId, seconds: result.seconds });
  progress(`sync: job ${job.id} was stranded ${job.state} on this mirror; forwarded to ${role.integrator} as ${result.integratorJobId}`);
  return [{ jobId: job.id, forwarded }];
}

// `land sync [--wait] [--pull-only] [--json]` for ONE repository — the whole verb, with the
// single process-level side effect (`emit`) injected. Its two callers are `cmdSync` (the verb, which
// prints) and the fleet walk (lib/landing/fleet-sync.js#runFleetSync, which collects one payload per
// repo in ORDER); there is no second sync implementation anywhere.
//
// The publish policy is read from the TARGET tree (`loadTargetLandingConfig`), exactly like the gate
// policy, so a branch cannot weaken it. `--wait` is accepted and implied: the verb is already
// synchronous.
//
// On a MIRROR this verb is pull-only by construction and starts no runner — the mirror's
// job is to converge onto origin, never to publish it, and a mirror's own runner refuses the queue
// anyway (`forward.requireIntegrator`). The push sites (`fencedVerb`, `syncOnce`'s local-only branch)
// are therefore never reached on a mirror, and the one line the session sees says why.
//
// @returns {Promise<{code: number, payload: object, ctx: object}>} `code` is the exit code
//   (`sync.exitCodeForVerdict`), `payload` the verdict object the JSON form is built from.
async function syncRepo(opts, cwd, { emit = emitJsonOrLine } = {}) {
  const ctx = context(cwd);
  const config = loadTargetLandingConfig(cwd);
  // The mirror decision is taken per repository, so the fleet walk's per-repo options
  // (`withPullOnly`) and the box role compose here, in the one implementation both callers share.
  const mirror = isMirror(cwd, config);
  const requestedPullOnly = opts.flags.has('pull-only');
  const pullOnly = requestedPullOnly || mirror;
  if (mirror && !requestedPullOnly) {
    progress('sync: this box is a mirror, so it ran pull-only — only the integrator publishes origin');
  }
  // W6: `--no-restart` owns the restart elsewhere (`land sync --fleet` schedules ONE, after the whole
  // walk). It travels on the deps below for the pulled path (which schedules in THIS process) and as
  // `LAND_SYNC_NO_RESTART` for the published path, whose schedule runs in the DETACHED runner that
  // inherits this env.
  const noRestart = opts.flags.has('no-restart');
  // `--restart-now` is the URGENT form of the same restart decision — the move cannot wait for
  // main to go quiet, so the helper's coalescing policy (Q/M/W) is skipped. It travels on the deps
  // below exactly as `noRestart` does; it is never a way around a guard, and never `force`.
  const urgent = opts.flags.has('restart-now');
  // The state machine's dependencies, with `pullOnly` as the one input the two calls below differ by:
  // the plain verb and the pull-first probe answer with the same config, runner and train hook.
  const deps = (only) => ({
    cwd,
    common: ctx.common,
    config,
    pullOnly: only,
    noRestart,
    urgent,
    runGit: sync.gitRunner(cwd),
    runTrain: (args) => runSyncTrain(ctx, config, args),
    followRetry: (jobId) => waitForSyncJob(ctx, jobId),
  });
  let payload;
  try {
    // The verb asks the SAME fence every other publish asks. A refused tip is never
    // pushed; when a validated tip exists it is published instead, and the payload names both.
    // That fence NEVER fetches, so a local tip origin ALREADY holds was
    // refused before `syncOnce`'s behind-only branch could pull it — the one action that is both
    // correct and already-validated. When the fence would refuse, the pull-only half runs FIRST.
    payload = (pullOnly ? null : await fencedVerbOrPull(ctx, config, () => sync.syncOnce(deps(true))))
      || await sync.syncOnce(deps(pullOnly));
  } catch (error) {
    // An honest verdict for a runner that never started; every other error re-thrown.
    payload = runnerStartCatch(error, config, progress);
  } finally {
    // A submit during the short pull lease sees another owner and does not start a runner.
    // Once sync releases it, hand pending work back to the usual single-owner runner.
    // Never on a mirror — there is no runner to hand work to there, and a spawn would
    // only produce a child that refuses (and a `runner-*.log` that says so).
    if (!mirror && queue.readQueue(ctx.root).order.length) ensureRunner(ctx);
  }
  // The MIRROR branch also replays the forwards that are PARKED (`forwarding`) on this box
  // — the origin follower runs `land sync` every 15 min, so this is the cadence a link outage recovers
  // on for the jobs no session is waiting on. It is REPORTED, never thrown, and it cannot change the
  // verdict this verb just computed: a parked packet is not a sync outcome.
  //
  // The SAME call is where a HANDED-OFF job's outcome is re-derived — `replayAllPendingForwards`
  // reads the integrator's state back onto every local `forwarded` job too, on this tick and no other
  // schedule (one follower tick, `lib/fleet-origin-follower.js:245`). No call order changes here: the
  // sweep already runs on the mirror branch, after the pull.
  if (mirror) await replayParkedForwards(ctx);
  sync.recordSyncVerdict(ctx.common, payload.verdict, {
    jobId: payload.jobId || null,
    attempts: payload.attempts || 1,
    restart: payload.restart || null,
    error: localSyncError(payload),
  });
  emit(opts, payload, syncHumanLine(payload));
  return { code: sync.exitCodeForVerdict(payload.verdict), payload, ctx };
}

async function cmdSync(opts, cwd) {
  const { code } = await syncRepo(opts, cwd);
  return code;
}

// `opts` with the pull-only flag set or cleared, for a caller that runs the same verb over several
// repositories with different push rules (`land sync --fleet`: a per-repo `push: false`).
function withPullOnly(opts, pullOnly) {
  const flags = new Set(opts.flags);
  if (pullOnly) flags.add('pull-only'); else flags.delete('pull-only');
  return { ...opts, flags };
}

// `opts` with the restart suppressed, for a caller that owns the restart itself — the walk in
// lib/landing/fleet-sync.js schedules ONE idle restart after EVERY repo has been synced,
// so no per-repo sync may schedule its own.
function withNoRestart(opts) {
  const flags = new Set(opts.flags);
  flags.add('no-restart');
  return { ...opts, flags };
}

// `land sync --fleet [--json]` — the
// multi-repo successor. The walk itself lives in lib/landing/fleet-sync.js; this is the CLI half (one
// JSON object, one line per repo, the exit code), nothing more.
//
// `LAND_SYNC_NO_RESTART=1` is set for the whole walk (and restored after), because a diverged repo's
// move is published by a DETACHED runner (`finishSyncJob`), not by this process: the runner inherits
// this environment, and without it that repo's own move would schedule a restart of the core CTM
// while the walk is still running — the exact race the single restart at the end exists to remove.
async function cmdFleetSync(opts, cwd) {
  const fleet = require('./fleet-sync');
  const saved = process.env[sync.NO_RESTART_ENV];
  process.env[sync.NO_RESTART_ENV] = '1';
  try {
    const result = await fleet.runFleetSync({
      cwd,
      opts,
      // The walk's call shape is `runOne(repoPath, repoOpts)`; syncRepo's own is `(opts, cwd)`.
      syncRepo: (repoPath, repoOpts) => syncRepo(repoOpts, repoPath, { emit: () => {} }),
      withPullOnly,
      withNoRestart,
    });
    emitJsonOrLine(opts, result.payload, result.lines.join('\n'));
    return result.code;
  } finally {
    if (saved === undefined) delete process.env[sync.NO_RESTART_ENV];
    else process.env[sync.NO_RESTART_ENV] = saved;
  }
}

const LOCAL_SYNC_ERROR_CODES = new Set(['target_dirty', 'landing_busy']);
const LOCAL_SYNC_ERROR_MAX = 1024;

// Retain recognized local failures only; unknown remote/provider error text is not saved.
// Normalize control runs and bound the message without mutating the command's full payload.
function localSyncError(payload) {
  if (!payload || typeof payload !== 'object' || payload.verdict !== 'publish_failed') return null;
  const err = payload.error;
  if (!err || typeof err !== 'object') return null;
  const code = typeof err.code === 'string' ? err.code : '';
  if (!LOCAL_SYNC_ERROR_CODES.has(code)) return null;
  const raw = typeof err.message === 'string' ? err.message : '';
  const message = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, LOCAL_SYNC_ERROR_MAX);
  return { code, message };
}

// The human line says the verdict, what origin holds, and — for the two contested verdicts —
// the one thing a reader needs (retry later, or read `land inspect`).
function syncHumanLine(payload) {
  const where = payload.remote && payload.branch ? ` (${payload.remote}/${payload.branch})` : '';
  const attempts = payload.attempts > 1 ? ` after ${payload.attempts} attempts` : '';
  const hint = payload.hint ? `; run: ${payload.hint}` : '';
  const id = payload.jobId ? ` [job ${payload.jobId}]` : '';
  const busy = payload.error && payload.error.code === 'landing_busy'
    ? '; landing busy — retry after active landing finishes' : '';
  const dirty = localSyncError(payload);
  const local = dirty && dirty.code === 'target_dirty'
    ? `; ${dirty.code}: ${dirty.message || '(no detail)'} — preserve your local work, resolve the overlap with the incoming change, then retry land sync`
    : '';
  // The fence's refusal says which tip was refused and which one origin was allowed.
  const err = payload.error && typeof payload.error === 'object' ? payload.error : null;
  const fenced = err && err.code === 'unvalidated_tip'
    ? `; ${err.code}: ${err.message || 'origin may only hold the validated tip'}`
    : '';
  return `sync: ${payload.verdict}${where}${attempts}${id}${hint}${busy}${local}${fenced}`;
}

// --- The validated push fence ----------------------------------------------------

// The ONE publish primitive. `mergeFirst.fenceTip` decides what origin may hold; this function calls
// `sync.pushMain` with that answer, and nothing else in this module pushes by hand. With merge-first on
// (`LAND_VALIDATED_FENCE`, off when admission is gate-first) a tip that is not at or behind
// `refs/landing/validated/<target>` is refused with the typed code `unvalidated_tip` — origin is
// never moved onto a commit no verifier has seen.
function fencedPush(ctx, config, sha) {
  const fence = mergeFirst.fenceTip({ workdir: ctx.cwd, root: ctx.root, config, sha });
  if (!fence.ok) {
    return {
      outcome: 'unvalidated_tip', code: 'unvalidated_tip', sha, validated: fence.validated || null,
      stderr: fence.message, status: null,
      // ADDITIVE fields on the refusal — every field above keeps its meaning.
      // A refusal is retryable (the tip may be validated by a later verifier PASS), and the record
      // names the horizon at which the retry happens. The retry ITSELF is bounded by
      // `publish.maxRetrains` attempts in `finishSyncJob`; this number is the stated spacing, and no
      // code path sleeps on it.
      ok: false, retryable: true, retryAfterMs: fenceRetryAfterMs(config),
    };
  }
  const push = sync.pushMain(sync.gitRunner(ctx.cwd), {
    remote: config.publish.remote, branch: config.publish.branch, sha, root: ctx.root,
  });
  return { ...push, sha, validated: fence.validated || null };
}

// The horizon `fencedPush` states on a refusal: this box's publish-follow interval when the policy
// names a usable one, else the module fallback. Deliberately total — a missing or malformed policy
// still yields a number, because a record field that a caller has to null-check is the bug this fixes.
function fenceRetryAfterMs(config) {
  const follow = config && config.publish ? config.publish.followIntervalMs : null;
  return Number.isInteger(follow) && follow > 0 ? follow : FENCE_RETRY_AFTER_MS;
}

// The preferred behaviour when validated is BEHIND: publish the validated tip instead of
// doing nothing — `mergeFirst.originHalfTip` is the same decision read as "which commit may origin
// hold", and the validated tip passes the fence by construction (it IS the fence). The refused tip
// stays on the result, so a reader can see both facts.
function fencedPublish(ctx, config, sha) {
  const first = fencedPush(ctx, config, sha);
  if (first.outcome !== 'unvalidated_tip') return first;
  const half = mergeFirst.originHalfTip({ workdir: ctx.cwd, root: ctx.root, config, tip: sha });
  const instead = half.sha
    ? fencedPush(ctx, config, half.sha)
    : { outcome: 'refused', sha: null, validated: null, stderr: first.stderr };
  return {
    ...instead,
    refused: { code: first.code, message: first.stderr, sha, validated: first.validated || null },
  };
}

// A push outcome as a `syncOnce`-shaped verdict: the vocabulary `syncOnce` uses for its own local push.
function pushedVerdict(push) {
  if (push.outcome === 'ok') return 'pushed';
  if (push.outcome === 'up_to_date') return 'in_sync';
  return 'publish_failed';
}

// The `land sync` verb's guard: a syncOnce-shaped payload when the fence refuses the target's tip, or
// null when `syncOnce` may run (fence off, tip at/behind the fence, or no fence at all — a repository
// that never took merge-first is `bootstrap` and refuses nothing).
function fencedVerb(ctx, config) {
  if (!config.publish) return null;
  const tip = revParseOrNull(ctx.cwd, branchRef(config.target));
  if (!tip) return null;
  if (mergeFirst.fenceTip({ workdir: ctx.cwd, root: ctx.root, config, sha: tip }).ok) return null;
  const push = fencedPublish(ctx, config, tip);
  const verdict = pushedVerdict(push);
  const message = (push.refused && push.refused.message) || push.stderr;
  // WHY the fence is holding, the same object `land status` reports (`null` when nothing is
  // holding it). Read once here so the refusal says it too, never re-parsed.
  const summary = mergeFirst.statusSummary({ workdir: ctx.cwd, root: ctx.root, config });
  progress(`sync: refused ${tip.slice(0, 12)} (unvalidated_tip); origin may hold ${push.validated ? push.validated.slice(0, 12) : 'nothing yet'}`);
  return {
    contract: CONTRACT,
    verdict,
    remote: config.publish.remote,
    branch: config.publish.branch,
    tip: push.sha || null,
    validated: push.validated || null,
    attempts: 1,
    hint: verdict === 'publish_failed' ? 'wait for the verifier, then run land sync' : null,
    error: {
      code: 'unvalidated_tip',
      message,
      refused: tip,
      validated: push.validated || null,
      published: verdict === 'published' || verdict === 'pushed' || verdict === 'in_sync' ? (push.sha || null) : null,
      fenceHold: (summary && summary.fenceHold) || null,
    },
  };
}

// Plain `land sync` PULLS when origin already contains the unvalidated local
// tip. `fencedVerb` decides what origin may hold without ever fetching, so the single shape it cannot
// answer — "the local tip is unvalidated, but origin already holds it" — was refused before
// `syncOnce`'s behind-only branch (the fast-forward pull) could run. This asks the fence
// the SAME read-only question `fencedVerb` asks first, and only when it would refuse runs the
// pull-only half (`pullOnce`), which fetches and moves the target exactly as `land sync --pull-only`
// does. If the refused tip is then AT or BEHIND the fetched origin tip, that payload IS the answer:
// exit 0, nothing pushed. Every other case — the tip is ahead of origin, origin is unreachable, or the
// two diverged — falls through to `fencedVerb(ctx, config)`, byte-identically to today, so the
// validated-tip publish it performs is unchanged. Returns null when `syncOnce` may run as it always
// has (fence off, no publish policy, no tip, or a tip the fence accepts).
async function fencedVerbOrPull(ctx, config, pullOnce) {
  if (!config.publish) return null;
  const tip = revParseOrNull(ctx.cwd, branchRef(config.target));
  if (!tip) return null;
  if (mergeFirst.fenceTip({ workdir: ctx.cwd, root: ctx.root, config, sha: tip }).ok) return null;
  const pulled = await pullOnce();
  const runGit = sync.gitRunner(ctx.cwd);
  const originTip = sync.revParseVia(runGit, sync.remoteRef(config.publish.remote, config.publish.branch));
  if (originTip && (originTip === tip || sync.isAncestorVia(runGit, tip, originTip))) {
    progress(`sync: ${tip.slice(0, 12)} is unvalidated_tip but ${config.publish.remote}/${config.publish.branch} already contains it — pulled instead of refusing`);
    return pulled;
  }
  return fencedVerb(ctx, config);
}

// Step 5 (CLI side): the sync job's train runs in the queue like any other job; this process
// waits for its terminal state and reads the push verdict `finishSyncJob` wrote on the record.
async function runSyncTrain(ctx, config, { tip, attempt }) {
  const claim = claimSyncTrain(ctx, config, { tip, attempt });
  // The mirror guard and the launcher call live in runner-start-failure.js.
  const runner = await startSyncRunner(ctx, config, claim, attempt, { isMirror, ensureRunner });
  // An unlanded `kind:"resolve"` job covers this tip — nothing was
  // enqueued, and a resolve job is an ordinary landing, so `finishSyncJob` never writes `job.sync` on
  // it (only `afterTrainLanded`'s `kind === 'sync'` members do). Waiting for that verdict would block
  // this CLI until the orphan grace expires, so the covered case reports the enqueue-only shape: the
  // caller (`lib/landing/sync.js`) renders `waited === false` as `publishing` with this job id.
  if (claim.coveredBy === 'resolve') {
    const job = queue.readJob(ctx.root, claim.jobId);
    progress(`sync: origin ${String(tip).slice(0, 12)} is already being resolved by ${claim.jobId}`);
    return {
      jobId: claim.jobId,
      state: job ? job.state : 'queued',
      reason: job ? job.reason || null : null,
      sync: null,
      waited: false,
    };
  }
  // Settle on the launcher verdict AT ONCE, never via the orphan grace.
  await settleRunnerStart(runner, claim, attempt, ctx);
  return waitForSyncJob(ctx, claim.jobId);
}

// The sync wait lives in runner-start-failure.js (with its clock bindings injected); this binding keeps
// `syncCli.waitForSyncJob(ctx, jobId)` (resolve-cli.js's `--wait`) on its two-argument form.
function waitForSyncJob(ctx, jobId) {
  return waitForSyncJobVia(ctx, jobId, { delay, waitTimeoutMs: WAIT_TIMEOUT_MS, pollMs: POLL_MS });
}

// A sync job is an ordinary queue job (it is the job that publishes), so it is submitted
// exactly like one — enqueued under the mutex, then a detached runner started if none is live.
function syncJobRecord(ctx, config, { tip, attempt }) {
  const publish = config.publish;
  return {
    contract: CONTRACT,
    id: queue.newJobId(),
    // The one marker that says "this job publishes origin" — `afterTrainLanded` reads it, and
    // it is what stops a sync job from triggering another sync.
    kind: 'sync',
    syncAttempt: attempt,
    repo: ctx.common,
    branch: sync.ORIGIN_BRANCH,
    tip,
    title: `origin/${publish.branch} sync (attempt ${attempt})`,
    submittedBy: { session: strFlag('CTM_SESSION_ID') || null, pid: process.pid, cwd: ctx.cwd },
    state: 'queued',
    reason: null,
    priority: 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: config.policySource || null,
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
  };
}

const SYNC_POLICY_DIGEST = /^[0-9a-f]{64}$/;
const SYNC_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SYNC_TRAIN_KEY_FIELDS = ['common', 'target', 'remote', 'remoteBranch', 'policyDigest'];

function isSyncPolicyToken(value) {
  return typeof value === 'string' && value.trim().length > 0 && !SYNC_CONTROL_CHARS.test(value);
}

// Deterministic canonical JSON: object keys sorted recursively, array order preserved.
function canonicalSyncJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalSyncJson).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalSyncJson(value[key])}`).join(',')}}`;
}

function syncPolicyDigest(config) {
  const policy = {
    target: config.target,
    publish: config.publish,
    gates: config.gates,
    refresh: config.refresh || [],
  };
  return crypto.createHash('sha256').update(canonicalSyncJson(policy), 'utf8').digest('hex');
}

function claimSyncTrain(ctx, config, { tip, attempt }) {
  const publish = config.publish || {};
  const identity = {
    common: fs.realpathSync(ctx.common),
    target: config.target,
    remote: publish.remote,
    remoteBranch: publish.branch,
    tip,
    syncAttempt: attempt,
    policyDigest: syncPolicyDigest(config),
  };
  const job = syncJobRecord(ctx, config, { tip, attempt });
  return queue.claimSyncJob(ctx.root, job, identity);
}

function syncTrainKey(identity, job) {
  if (!job || typeof job !== 'object') return null;
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return null;
  for (const field of SYNC_TRAIN_KEY_FIELDS) {
    if (!isSyncPolicyToken(identity[field])) return null;
  }
  if (!SYNC_POLICY_DIGEST.test(identity.policyDigest)) return null;
  if (!Number.isSafeInteger(identity.syncAttempt) || identity.syncAttempt <= 0) return null;
  if (job.syncAttempt !== identity.syncAttempt) return null;
  return JSON.stringify([
    identity.common,
    identity.target,
    identity.remote,
    identity.remoteBranch,
    identity.policyDigest,
    identity.syncAttempt,
  ]);
}

// Caller passes only landed+sync jobs. Keyed jobs share one train result (tip excluded from
// the key); legacy or malformed keys stay singletons so nothing merges by accident.
function groupSyncJobs(jobs) {
  if (!Array.isArray(jobs)) return [];
  const byKey = new Map();
  const out = [];
  for (const job of jobs) {
    const key = syncTrainKey(job && job.syncIdentity, job);
    if (!key) {
      out.push({ key: null, syncAttempt: null, jobs: [job] });
      continue;
    }
    const group = byKey.get(key);
    if (group) {
      group.jobs.push(job);
      continue;
    }
    const created = { key, syncAttempt: job.syncIdentity.syncAttempt, jobs: [job] };
    byKey.set(key, created);
    out.push(created);
  }
  return out;
}

// Legacy (unkeyed) jobs are always current; keyed jobs drift on any policy, repo or attempt change.
function currentSyncPolicyMatches(ctx, config, job) {
  const stored = job && job.syncIdentity;
  if (stored === undefined || stored === null) return true;
  if (!syncTrainKey(stored, job)) return false;
  const publish = config.publish || {};
  return (
    stored.common === fs.realpathSync(ctx.common) &&
    stored.target === config.target &&
    stored.remote === publish.remote &&
    stored.remoteBranch === publish.branch &&
    stored.policyDigest === syncPolicyDigest(config) &&
    stored.syncAttempt === job.syncAttempt
  );
}

// The launcher lives in runner-start-failure.js; this binding keeps the one-argument
// form `syncCli.ensureRunner(ctx)` (resolve-cli.js, forward.js) unchanged.
function ensureRunner(ctx) {
  return ensureRunnerVia(ctx, spawnRunner);
}

// The publish SUCCEEDED on the integrator — tell every mirror in local git config
// `landing.mirrors` to run `land sync --pull-only` now, so the 15-minute follower tick is a fallback
// rather than the only trigger. Fire-and-forget by construction: `nudge.start` never rejects, and a
// mirror that is unreachable, slow or refuses is one metric row (`{event:'nudge', mirror, ok}`), never
// a failed publish. On a mirror (or with no integrator configured) the nudge module skips itself.
function nudgeMirrors(ctx, config) {
  // Floating on purpose: `start` resolves even when the transport throws, so there is no rejection to
  // swallow and nothing here to await on a publish path that is already recorded.
  void nudge.start({ cwd: ctx.cwd, root: ctx.root, config, log: progress });
}

// The validated fence tip origin was allowed to hold during this attempt — `null` when this box has no
// fence at all (fence off, or a repository that never took merge-first). Total on purpose: a record field
// has to be readable as "no fence", never as "the read threw", so an unreadable ref is `null` too.
function readFenceOid(ctx, target) {
  try {
    return mergeFirst.validatedTip(ctx.cwd, target) || null;
  } catch (error) {
    /* REPORT: the fence oid is a record field, not a gate — an unreadable one is `null`, never a refusal */
    progress(`sync: cannot read the validated fence tip (${(error && error.code) || 'unexpected'}); recording null`);
    return null;
  }
}

// Step 5, second half: the push of the exact commit the train gated, run once the sync
// job has landed. A rejected push is a CAS miss: fetch, materialise the new origin tip and
// enqueue ONE retry train, bounded by `publish.maxRetrains` extra trains; any other failure is
// `publish_failed` with git's stderr and is never retried.
//
// A FENCE REFUSAL takes the same bounded retry instead of the permanent park this function
// used to write (a `refused && rejected` push was parked forever, so `publish.maxRetrains` was
// unreachable on the exact refusal path that produced mostly `publish_failed` rows).
// Both refusal shapes — a plain refusal with nothing pushed, and a substituted-validated-tip push that
// origin had diverged from — are RETRYABLE and share the one bounded branch below. On exhaustion the
// verdict is TERMINAL and keeps its OWN word: `publish_failed` (the refusal class), carrying the
// refusal — never `publish_contended`, which is the CAS-miss class below, so a held tip can never
// read as a tip that lost a race. Terminal either way: never a silent hold, never a park, and never a
// retry that outlives the attempt cap.
async function finishSyncJob(ctx, job, peers = [job]) {
  const config = loadTargetLandingConfig(ctx.cwd);
  const publish = config.publish;
  const attempt = Number.isInteger(job.syncAttempt) ? job.syncAttempt : 1;
  // `attemptedAt` is read ONCE, at the start of the attempt and before any git work, so a
  // reader can form `attemptedAt -> at` as this attempt's publish latency; `fenceOid` is the validated
  // fence tip origin was allowed to hold. Both ride on every verdict record, and both are always
  // present (`null` for "no fence"), never `undefined`.
  const attemptedAt = queue.nowIso();
  const fenceOid = readFenceOid(ctx, config.target);
  const sha = revParseOrNull(ctx.cwd, branchRef(config.target));
  const record = (verdict, extra = {}) => {
    const result = { verdict, at: queue.nowIso(), attemptedAt, attempt, tip: sha, fenceOid, ...extra };
    for (const member of peers) queue.updateJob(ctx.root, member.id, { sync: result });
    sync.recordSyncVerdict(ctx.common, verdict, {
      jobId: job.id, attempts: attempt, restart: extra.restart || null, attemptedAt, fenceOid,
    });
    return verdict;
  };
  if (!publish || !peers.every((member) => currentSyncPolicyMatches(ctx, config, member))) {
    return record('publish_failed', { stderr: 'target publication policy changed since this sync was queued' });
  }
  if (!sha) return record('publish_failed', { stderr: `${config.target} has no tip` });
  const runGit = sync.gitRunner(ctx.cwd);
  // The fence, not this function, decides what origin may hold — with merge-first on the
  // substitution below publishes `refs/landing/validated/<target>` instead of the train's own tip.
  const push = fencedPublish(ctx, config, sha);
  const refused = push.refused || null;
  if (refused) progress(`sync: refused ${sha.slice(0, 12)} (unvalidated_tip); origin may hold ${(push.validated || '').slice(0, 12) || 'nothing yet'}`);
  const published = push.sha || sha;
  if (push.outcome === 'ok') {
    // The train moved main and origin now holds it — this box converges onto its own build.
    const restart = await sync.scheduleRestartForTip({ from: job.tip || null, to: published, common: ctx.common });
    progress(`sync: published ${published.slice(0, 12)} to ${publish.remote}/${publish.branch}`);
    nudgeMirrors(ctx, config);
    return record('published', { tip: published, restart, refused });
  }
  if (push.outcome === 'up_to_date') { progress(`sync: ${publish.remote}/${publish.branch} already at ${published.slice(0, 12)}`); return record('in_sync', { refused }); }
  // ONE bounded-retrain branch, used by both retryable failures (the fence refusal below and
  // the CAS miss after it). The bound is `publish.maxRetrains` extra trains — the budget this
  // function has always had, `3` by default — and nothing else: there is NO timer, NO sleep and NO
  // process-local clock behind it. The spacing between attempts IS the train cycle (attempt N+1 lands,
  // a verifier PASSes a tip, this function runs again), so `retryAfterMs` / `FENCE_RETRY_AFTER_MS` is
  // the horizon a READER sees on the record. The attempt cap is the whole mechanism — this is
  // not retry-until-green. At the cap the caller records a terminal verdict instead.
  const retrain = (label) => {
    const fetched = sync.fetchOrigin(runGit, publish);
    const originTip = fetched.ok ? sync.revParseVia(runGit, sync.remoteRef(publish.remote, publish.branch)) : null;
    if (originTip) {
      sync.materializeOrigin(runGit, publish);
      const retry = claimSyncTrain(ctx, config, { tip: originTip, attempt: attempt + 1 });
      progress(`sync: ${label}; retraining as job ${retry.jobId} (attempt ${attempt + 1})`);
      return record('retraining', { retryJobId: retry.jobId, stderr: push.stderr, refused });
    }
    return record('publish_failed', { stderr: push.stderr || `cannot re-read ${sync.remoteRef(publish.remote, publish.branch)}` });
  };
  // A fence refusal is RETRYABLE (`fencedPush` returns `retryable: true`), and BOTH reachable
  // shapes take the same bounded path: a plain refusal with nothing pushed (the fence names no ancestor
  // of the tip), and the substituted validated tip origin had diverged from (`rejected` with `refused`
  // set — the shape that used to be parked here forever, putting `publish.maxRetrains` out of reach on
  // exactly the refusal path that starved the retrain budget). Origin still never moves onto
  // an unvalidated commit: `retrain` re-reads ORIGIN's tip and enqueues a train on THAT, never on the
  // refused sha.
  const fenceRefusal = push.outcome === 'unvalidated_tip' || push.outcome === 'refused'
    || Boolean(refused && push.outcome === 'rejected');
  if (fenceRefusal) {
    const code = (refused && refused.code) || push.code || 'unvalidated_tip';
    const message = (refused && refused.message) || push.stderr;
    // Always carry a refusal OBJECT on the terminal record, not just a code: a reader asking "what was
    // refused, and against which fence" must not have to re-derive it, and a record whose `refused` key
    // is absent is the same silence this change removes. (`fencedPublish` sets `refused` on every refusal shape
    // it can return; the fallback covers a `pushMain` outcome that reaches this branch without one.)
    const refusal = refused || { code, message, sha, validated: push.validated || null };
    const held = `${sha.slice(0, 12)} (${code}); origin may hold ${push.validated ? push.validated.slice(0, 12) : 'nothing yet'}`;
    if (attempt <= publish.maxRetrains) return retrain(`fence refused ${held}`);
    // Exhausted the budget: a TERMINAL verdict in the refusal's OWN class — `publish_failed`, the word
    // for a fence refusal — carrying the refusal, so the cause is readable without
    // re-deriving it. Never `publish_contended`: that is the CAS-miss word (the branch below), and
    // the guarantee is that a held tip must never read as a CAS miss. Still never a hold, never a
    // park (there is no code path that leaves this job unpublished and unrecorded), and never a null
    // verdict (a null verdict is silence, and silence hides the failure).
    progress(`sync: fence refused ${held} after ${attempt} attempt(s); no budget left — recording publish_failed`);
    return record('publish_failed', {
      refused: refusal, stderr: message, attempts: attempt, retryable: false,
      error: { code, message },
    });
  }
  if (push.outcome === 'rejected') {
    // Origin moved between the fetch that built this train and the push. One more train — the same
    // bounded branch the fence refusal above uses, and the same `publish.maxRetrains` cap.
    if (attempt <= publish.maxRetrains) return retrain('push rejected (origin moved)');
    progress(`sync: publish contended after ${attempt} attempt(s)`);
    return record('publish_contended', { stderr: push.stderr });
  }
  progress(`sync: push failed: ${push.stderr || `git push exited ${push.status}`}`);
  return record('publish_failed', { stderr: push.stderr });
}

// --- A CLEAN sync merge takes the merge-first route -------------------------------------
//
//
//
// A `kind: 'sync'` job's work is the PUSH, and its `tip` is origin's own commit: it carries no proof
// chain of its own, so `merge-first.js#admissionFacts` has always refused it (`no_proof`) and it has
// paid a full gate for a merge that is usually trivial (it can block for hours). This gives it the
// route its evidence supports: when local `main` and origin's tip merge
// CLEANLY, the merged tree is linted and CASed exactly like any other merge-first landing, and the
// verifier gates the merged tip as it does for every merge-first land. NOTHING is published
// unverified — the publish is still `fencedPush`, so origin may only hold
// `refs/landing/validated/<target>`; a clean sync landing is not a licence to publish.
//
// The predicate (`cleanSyncApplies`) is the same question the take's `provableJob` asks, and it is
// cheap: two rev-parses, one `merge-tree`, one ancestry probe. A sync job whose tip conflicts with
// main, whose tip origin has moved past, or whose fence does not yet cover main is NOT clean — it keeps
// the gate-first path, and a conflict keeps the pre-existing `blocked/conflict` handling unchanged.
// A merged tree that does not lint clean is not settled here either: this module owns no
// ejection and no culprit scan, so such a job falls back to the caller's ordinary path.
//
// `LAND_SYNC_FAST_PATH=0` restores the previous behaviour for every sync job.

// On in source, off only when the operator says so. Read per call, never at load, so a long-lived
// runner and a test each see the environment their process was started with.
function syncFastPathEnabled() {
  return boolFlag('LAND_SYNC_FAST_PATH', true);
}

// The target ref the caller's own `branchRef` names; the same spelling is the default, so the predicate
// is usable (and testable) with no injection at all.
function defaultBranchRef(target) {
  return `refs/heads/${target}`;
}

// "is this sync job CLEAN?", in the cheapest order: the switch and the job; the job's tip IS the
// origin tracking ref right now (the fetch observed it); the fence's validated tip is `main` or an
// ancestor of it; and `merge-tree(main, tip)` is clean.
function cleanSyncApplies({ cwd, config, job, branchRef = null } = {}) {
  if (!syncFastPathEnabled()) return false;
  const publish = config && config.publish;
  if (!cwd || !job || job.kind !== 'sync' || !job.tip || !publish || !publish.remote || !publish.branch) return false;
  const ref = typeof branchRef === 'function' ? branchRef : defaultBranchRef;
  if (revParseOrNull(cwd, sync.remoteRef(publish.remote, publish.branch)) !== job.tip) return false;
  const base = revParseOrNull(cwd, ref(config.target));
  if (!base) return false;
  const validated = mergeFirst.validatedTip(cwd, config.target);
  if (!validated) return false;
  try {
    if (validated !== base && !isAncestor(cwd, validated, base)) return false;
    const merged = mergeTree(cwd, base, job.tip);
    return Boolean(merged) && !(Array.isArray(merged.conflicts) && merged.conflicts.length);
  } catch (error) {
    /* expected: a tip git cannot merge (a rewound origin, a deleted ref) or a fence commit this clone
       cannot resolve is not clean — and the job's own refusal is surfaced by the gate-first path */
    return false;
  }
}

// The merged tree's lint chain, on the commit that would be landed. A tree carrying no
// chain runs no phase (there is nothing to be red on). One failed or unfinished phase is NOT a clean
// merge: `null` is returned and the job takes the ordinary path, which owns the ejection, the base
// classification and the culprit scan.
async function cleanMergedTreeLints(ctx, { workdir, config, job, commit, signal }) {
  const entries = await mergeFirst.lintChain(workdir);
  if (!entries.length) return { entries, seconds: 0 };
  const run = await triage.rerunLintsInWorktree(workdir, {
    dir: train.trainDirFor(train.trainsRoot(workdir, ctx.common).dir, `sync-admit-${job.id}`),
    commit,
    lints: entries,
    root: ctx.root,
    jobId: job.id,
    signal,
    env: null,
    cachePaths: Array.isArray(config.cachePaths) ? config.cachePaths : [],
    timeoutMs: triage.admissionLintTimeoutMs(config),
    header: mergeFirst.ADMISSION_LINT_HEADER,
  });
  if (run.aborted) return null;
  const failed = entries.some((entry) => {
    const result = run.runs.get(triage.runKey(entry));
    return !result || result.status !== 0 || result.timedOut || result.error;
  });
  return failed ? null : { entries, seconds: run.seconds };
}

// One clean sync job, landed: build the train, lint the merged tree, CAS it onto the target, finish the
// record `merge_first` and hand it to the caller's after-land hook (which pushes origin, fenced).
// `null` means "not settled here" — the caller keeps the job on its ordinary path.
async function settleCleanSyncMember(ctx, member, token, signal, deps = {}) {
  const job = queue.readJob(ctx.root, member.id);
  // A job another writer settled, or one carrying a stop request, is never landed here: the train
  // boundary honours a stop exactly as before, and nothing may land a cancelled job.
  if (!job || job.state !== 'in_progress' || job.stopRequest) return null;
  let workdir;
  let config;
  try {
    workdir = deps.submitterWorkdir(ctx, job);
    config = loadTargetLandingConfig(workdir);
  } catch (error) {
    /* REPORT: no worktree or no readable policy — not this module's refusal to make; the job's own
       load enforces the policy and the gate-first path surfaces the error */
    return null;
  }
  if (!cleanSyncApplies({ cwd: workdir, config, job, branchRef: deps.branchRef })) return null;
  let built;
  try {
    built = train.buildTrain(workdir, config.target, job);
  } catch (error) {
    /* REPORT: git could not build the train — the gate-first path is where that refusal is surfaced */
    return null;
  }
  if (!built || built.kind !== 'train') return null;
  // The `.ctm.json#landing.refresh[]` pass, in the train worktree, BEFORE the
  // lint pass and the CAS — the pass every OTHER landing path already runs (`merge-first.js#admitTrain`
  // `train.refreshTrain` on the gated paths). A clean merge is not a CURRENT tree: a fleet-convergence
  // merge whose member — or origin's own tip — touched a source a generator reads leaves every derived pin
  // stale (the docs INDEX, the broker manifest, the closure policy, the capability censuses, the route
  // golden), and this route lands the merged tree with no gate behind it to notice. The pass is one call
  // into the module that states the rule, so a refusal and a refreshed train mean here exactly what they
  // mean there:
  //   * a pass that FAILED (`refresh_failed`) is not clean-sync material at all — nothing about a train
  //     with a red generator is proven, so the job keeps its gate-first path, which refreshes and gates
  //     for real (the same contract as the lint refusal below);
  //   * a pass that CHANGED an owned path SUPERSEDES the merged commit. The refreshed train is a COMMIT
  //     object (the pass's probe worktree is removed in its own `finally`), so the lint pass, the CAS and
  //     the job record all address it by id — and the changed paths ride on the admission row as
  //     `refreshPaths`, the evidence that this landing regenerated what it had to.
  // A STOP is the operator's, never this pass's verdict: `refreshAdmission` rethrows it and it propagates
  // out of here exactly as any other stop from this function's steps does (see the callers below).
  const refresh = await mergeFirstRefresh.refreshAdmission({
    workdir,
    config,
    trainsRoot: train.trainsRoot(workdir, ctx.common).dir,
    jobId: job.id,
    job,
    built,
    log: path.join(queue.ensureLogsDir(ctx.root), `${job.id}.log`),
    signal,
  });
  if (!refresh.ok) {
    progress(`job ${job.id}: clean sync merge, but the refresh pass refused (${refresh.reason}) — gate-first`);
    return null;
  }
  built = refresh.built;
  const refreshPaths = refresh.refreshPaths || null;
  const lints = await cleanMergedTreeLints(ctx, { workdir, config, job, commit: built.train, signal });
  if (!lints) progress(`job ${job.id}: clean sync merge, but the merged tree did not lint clean — gate-first`);
  // The SAME privacy gate merge-first admission runs, before this route's CAS; a leak (or an unmeasured scan, which is never a pass) refuses here exactly as a red merged-tree lint does (admission-privacy.js#syncRefusal).
  if (!lints || await require('./admission-privacy').syncRefusal({ ctx, job, workdir, built, signal, progress, deps })) return null;
  // The SAME external-guard admission merge-first runs, before this route's CAS; a refusal (or an unmeasured scan, which is never a pass) refuses here exactly as a red merged-tree lint does (admission-external-guard.js#syncRefusal).
  if (await require('./admission-external-guard').syncRefusal({ ctx, job, workdir, built, signal, progress, deps })) return null;
  let landed;
  try {
    landed = train.landTrain(workdir, config.target, built.train, built.base, { env: { LAND_TOKEN: token } });
  } catch (error) {
    if (error && (error.code === 'cas_lost' || error.code === 'target_dirty')) {
      // The target moved (or a checkout holds changes) between the predicate and the CAS: the same
      // refusal the merge-first admission reports, and the same outcome — the job takes the gate-first
      // path, which rebuilds on the target as it is now.
      progress(`job ${job.id}: sync merge-first refused (${error.code}); gate-first`);
      mergeFirst.recordAdmission(ctx.root, job, {
        status: 'refused', facts: { base: built.base, tree: built.tree, train: built.train }, lints, refreshPaths,
      });
      return null;
    }
    throw error;
  }
  const now = queue.nowIso();
  const record = queue.finishJob(ctx.root, job.id, {
    state: 'landed',
    reason: 'merge_first',
    admission: 'merge_first',
    base: built.base,
    tree: built.tree,
    train: built.train,
    verdict: 'ADMITTED',
    proof: null,
    gate: null,
    timestamps: { ...(job.timestamps || {}), gated: now, landed: now },
  });
  mergeFirst.recordAdmission(ctx.root, job, {
    status: 'landed',
    facts: { base: built.base, tree: built.tree, train: built.train, proof: null },
    lints,
    refreshPaths,
    seconds: lints.seconds,
  });
  progress(`job ${job.id}: sync merge_first ADMITTED via ${landed.via} (no gate run; lints ${lints.seconds}s)${refreshPaths ? ` (refreshed ${refreshPaths.join(', ')})` : ''}`);
  landingWindow.bumpWindow(ctx.root, 'PASS', config.batch.max);
  await deps.afterTrainLanded(ctx, [record]);
  return record;
}

// The drawn `kind: 'sync'` members, settled through the merge-first route when they are clean;
// every other member is returned UNTOUCHED, in its original order, for the caller's own path.
async function settleCleanSyncJobs(ctx, members, token, signal, deps = {}) {
  const list = Array.isArray(members) ? members : [];
  if (!list.some((member) => member && member.kind === 'sync')) return { settled: [], rest: list };
  const settled = [];
  const rest = [];
  for (const member of list) {
    // eslint-disable-next-line no-await-in-loop -- one landing at a time: each CAS moves the target the next one measures
    const record = member && member.kind === 'sync' ? await settleCleanSyncMember(ctx, member, token, signal, deps) : null;
    if (record) settled.push(record); else rest.push(member);
  }
  return { settled, rest };
}

const PROVISION_TIMEOUT_MS = 10 * 60 * 1000;

// When a landing moves main but the post-land apply does not run (a member
// keeps it OFF: its runner has no CTM data dir, `no_env`; or the repository has no publish policy), the
// running primary keeps the OLD code. That is never silent best-effort: one line per landing says so,
// and each landed job records `primary: { updated: false, reason, note }`, so nobody reads a landed job
// as live code.
function notePrimaryNotUpdated(ctx, landed, tip, reason) {
  const why = reason === 'no_env' ? 'post-land apply disabled on this box' : `post-land apply did not run (${reason || 'unknown'})`;
  const note = `primary not updated to ${String(tip).slice(0, 12)}: ${why}; restart manually`;
  progress(`sync: ${note}`);
  for (const job of landed) queue.updateJob(ctx.root, job.id, { primary: { updated: false, reason: reason || 'unknown', note } });
}

// A single-quoted POSIX word: the command goes through `/bin/sh -c` (train.runShell), so a path with
// a space or a quote in it has to survive the shell.
function shellWord(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// `node <deps-doctor> --provision-missing <main worktree>`, AWAITED through lib/landing's own
// asynchronous shell helper — an EXISTING spawn site (`train.runShell`), never a new synchronous
// spawn in lib/** (bin/main-thread-lint.js keys its ledger by call text). The deps-doctor path is
// resolved the way lib/fleet-update.js resolves its bin helper, against the MAIN worktree: the
// runner's own cwd may be a linked worktree, and it is main's tree that moved. The outcome is
// REPORTED, never thrown: a landed job must not turn into a crashed runner.
async function provisionMissingDeps(ctx) {
  const mine = mainWorktreeOf(ctx.cwd);
  let command;
  try {
    command = [process.execPath, binScript('deps-doctor.js', __dirname, { root: mine }), '--provision-missing', mine]
      .map(shellWord).join(' ');
  } catch (error) {
    /* HANDLE: no bin dir under the main worktree (a torn-down checkout) — nothing to run, the
       landing stands, and the record says why */
    progress(`sync: deps provisioning skipped (${error.message})`);
    return { ok: false, code: null, reason: 'deps_doctor_unresolved' };
  }
  try {
    // logFd 1: the runner's own stdout IS its landing log, so deps-doctor's `provisioned <sub>` /
    // `FAILED <sub>` lines and summary (what was installed) land there.
    const ran = await train.runShell(command, { cwd: mine, timeoutMs: PROVISION_TIMEOUT_MS, logFd: 1 });
    const code = Number.isInteger(ran.status) ? ran.status : null;
    if (code !== 0) {
      progress(`sync: deps provisioning FAILED (${code === null ? (ran.error && ran.error.message) || 'no exit status' : code})`);
    }
    return { ok: code === 0, code };
  } catch (error) {
    /* REPORT: a helper that cannot even start is a provisioning failure, not a landing failure */
    progress(`sync: deps provisioning error: ${error.message}`);
    return { ok: false, code: null, reason: String(error.message || error) };
  }
}

// The runner-side hook after a train lands. A landed `kind:"sync"` job publishes
// itself; an ordinary landing runs the step-1..5 logic once when `publish.auto` is on, and a
// sync job never triggers another (`auto` is what stops `land sync` from recursing). Errors are
// reported, never thrown: a publish failure must not turn a landed job into a crashed runner.
async function afterTrainLanded(ctx, jobs) {
  const landed = (Array.isArray(jobs) ? jobs : []).filter((job) => job && job.state === 'landed');
  if (!landed.length) return null;
  const syncJobs = landed.filter((job) => job.kind === 'sync');
  if (syncJobs.length) {
    let result = null;
    for (const group of groupSyncJobs(syncJobs.filter((job) => !job.sync))) {
      result = await finishSyncJob(ctx, group.jobs[0], group.jobs); // eslint-disable-line no-await-in-loop
    }
    return result;
  }
  let config;
  try {
    config = loadTargetLandingConfig(ctx.cwd);
  } catch (error) {
    /* REPORT: an unreadable policy is the job's own refusal to make; the landing stands — and the line
       says so, because "no publish and no restart" is exactly the silent outcome of a cwd vanishing (a
       runner whose `ctx.cwd` vanished under it skipped auto-publish after every landing) */
    progress(`sync: skipped — ${typeof error.code === 'string' ? error.code : 'error'}: ${error.message}`);
    return null;
  }
  const landedTip = revParseOrNull(ctx.cwd, branchRef(config.target));
  // a landing MOVES MAIN, and a package dir main just gained arrives with its lockfile
  // and no install (git carries tracked files only). The gate borrows a dir's install from the live
  // checkout (`deps-doctor.js --materialize` skips a sub whose source has none), so every later
  // train's deps phase fails until someone runs npm ci by hand. Provisioning is therefore part of
  // EVERY ordinary landing — deliberately before the publish gate below, which is a separate
  // policy: the repos on this box publish, but a repository with no `landing.publish` moves main
  // just the same. The outcome rides on each landed job's record next to `restart`.
  if (landedTip) {
    const provision = await provisionMissingDeps(ctx);
    for (const job of landed) queue.updateJob(ctx.root, job.id, { provision });
  }
  if (!config.publish) {
    if (landedTip) notePrimaryNotUpdated(ctx, landed, landedTip, 'no landing.publish policy');
    return null;
  }
  // Every move of main schedules an idle restart — an ordinary landing moves main too, and
  // auto-publish only PUSHES it (`pushed` never moves main, so it schedules nothing). Observed
  // a job landed and published while the hub kept running with
  // sync-state restart:null. The outcome rides on each landed job's record.
  if (landedTip) {
    const restart = await sync.scheduleRestartForTip({ from: null, to: landedTip, common: ctx.common });
    const outcome = restart || { spawned: false, reason: 'none' };
    for (const job of landed) queue.updateJob(ctx.root, job.id, { restart: { tip: landedTip, ...outcome } });
    // `already_current`: the primary already runs this tip, so nothing is stale.
    if (!outcome.spawned && outcome.reason !== 'already_current') notePrimaryNotUpdated(ctx, landed, landedTip, outcome.reason);
  }
  if (!config.publish.auto) return null;
  // The ratchet failures are quarantined too, and main is pushed even while red. The fence gates the TRAIN; it must not gate the PUBLISH — a stale or red fence
  // must never starve every box of a landed `main`. So the landing publishes RIGHT HERE (the same
  // `syncOnce` → `pushMain` funnel, both fence states); with the fence ENABLED the intent record below is
  // still written first, but it no longer short-circuits the publish — that `return` was the defect.
  // "one writer" still holds and is this function: `afterValidated` no longer pushes at all. The
  // fast-forward property is `pushMain`'s (never `--force`); a diverged main enqueues a train, and the
  // train is what the fence still gates.
  if (mergeFirst.fenceEnabled(config)) recordPublishIntent(ctx, config, landed, landedTip);
  { const held = await require('./admission-privacy').publishRefusal({ root: ctx.root, cwd: ctx.cwd, config, tip: landedTip, jobs: landed, deps: { progress } }); if (held) { progress(`sync: ${held.error.message}`); return held; } } // The privacy belt (its own module; this file is at the 1500-line cap): a destination must not publish a tip whose tree carries a leaking or unmeasured privacy verdict, or none at all when the train provably came through the merge-first admission — a gate-first landing publishes as before
  try {
    const payload = await sync.syncOnce({
      cwd: ctx.cwd,
      common: ctx.common,
      config,
      pullOnly: false,
      runGit: sync.gitRunner(ctx.cwd),
      // The runner cannot block on its own queue: enqueue the train and let the next drain
      // iteration run it (its landing calls this function again for the push).
      runTrain: async ({ tip, attempt }) => {
        const claim = claimSyncTrain(ctx, config, { tip, attempt });
        progress(`sync: ${claim.created ? 'enqueued' : 'joined'} ${config.publish.remote}/${config.publish.branch} publish job ${claim.jobId} (attempt ${attempt})`);
        return { jobId: claim.jobId, state: 'queued', reason: null, waited: false };
      },
    });
    if (payload.verdict !== 'publishing' && payload.verdict !== 'in_sync') {
      sync.recordSyncVerdict(ctx.common, payload.verdict, { attempts: payload.attempts || 1, restart: payload.restart || null });
    }
    return payload;
  } catch (error) {
    progress(`sync: auto-publish skipped (${typeof error.code === 'string' ? error.code : 'error'}: ${error.message})`);
    return null;
  }
}

// The intent record an ordinary landing writes when the
// validated fence is ENABLED. It moves NO ref — that is the whole change — and it is a RECORD, not a gate:
// the verdict word is the existing `publishing` (what `syncOnce` already says for "a train is queued"), so
// no new word enters the vocabulary. Its KEYS are unchanged; `publisher`/`reason` now name the ONE writer
// (`landing`), because the fence advance no longer pushes — a record still claiming
// `fence_advance_owns_origin` would be a lie a reader could act on. `fencedAuto` and `afterValidated`'s
// `fencedPush` were the SECOND writer of origin; both are gone.
function recordPublishIntent(ctx, config, landed, tip) {
  const fenceOid = readFenceOid(ctx, config.target);
  const intent = {
    contract: CONTRACT,
    verdict: 'publishing',
    remote: config.publish.remote,
    branch: config.publish.branch,
    tip: tip || null,
    validated: fenceOid,
    attempts: 1,
    publisher: 'landing',
    reason: 'landing_publishes_origin',
  };
  for (const job of Array.isArray(landed) ? landed : []) queue.updateJob(ctx.root, job.id, { publishIntent: intent });
  sync.recordSyncVerdict(ctx.common, intent.verdict, {
    attempts: 1, restart: null, fenceOid, attemptedAt: queue.nowIso(),
  });
  progress(`sync: publish intent for ${tip ? tip.slice(0, 12) : '(no tip)'} — the landing path owns ${config.publish.remote}/${config.publish.branch}`);
  return intent;
}

// The verifier's PASS is when the just-validated tip becomes publishable (the origin half of the
// fence). DEMOTED TO A RECORD: the landing path is the ONE writer of
// origin, so a PASS no longer pushes — it returns the shape it always did and moves no ref.
// `fencedPush` (and the `nudgeMirrors` that followed it) is deliberately gone: a second writer on one ref is
// exactly the failure this removed. It writes no sync verdict either — the landing already recorded
// the truthful terminal verdict, and a stale `publishing` here would overwrite it. Injected as
// `deps.afterValidated` by bin/land.js; its caller ignores the value, and it is REPORTED, never thrown.
async function afterValidated(ctx, { tip } = {}) {
  if (!tip) return null;
  let config;
  try {
    config = loadTargetLandingConfig(ctx.cwd);
  } catch (error) {
    /* REPORT: an unreadable policy records nothing here; the fence stands and the next sync says why */
    progress(`sync: validated publish skipped (${typeof error.code === 'string' ? error.code : 'error'}: ${error.message})`);
    return null;
  }
  if (!config.publish || !config.publish.auto || !mergeFirst.fenceEnabled(config)) return null;
  const fenceOid = readFenceOid(ctx, config.target);
  progress(`sync: fence advanced onto ${tip.slice(0, 12)} — the landing path owns ${config.publish.remote}/${config.publish.branch}`);
  return { verdict: 'publishing', tip, validated: fenceOid || tip };
}

// --- The origin half of `land status` --------------------------------------------------

// Ahead/behind against the LOCAL tracking ref (no fetch: `land status` stays a read verb) plus the
// last sync verdict from `landing/sync-state.json`.
function statusOrigin(dir, common, config) {
  return sync.originStatus({
    runGit: sync.gitRunner(dir),
    target: config ? config.target : null,
    config,
    common,
  });
}

// The human line, printed only for a repository that opted in — an unconfigured repo's status stays
// byte-identical to what it printed before this change.
function originStatusLine(config, origin) {
  if (!config || !config.publish) return null;
  const ahead = origin.ahead === null ? '?' : origin.ahead;
  const behind = origin.behind === null ? '?' : origin.behind;
  const last = origin.lastSync ? `, last sync ${origin.lastSync.verdict}` : '';
  return `origin: ${config.publish.remote}/${config.publish.branch} ahead ${ahead} behind ${behind}${last}`;
}

// --- The origin doctor checks ----------------------------------------

const REQUIRED_HOOKS = Object.freeze(['pre-commit', 'commit-msg']);

function hooksState(cwd) {
  const res = runGitRaw(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (res.status !== 0) return { ok: false, detail: 'cannot resolve the hooks dir' };
  const dir = res.stdout.trim();
  const missing = REQUIRED_HOOKS.filter((name) => {
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return false;
    } catch (error) {
      /* expected: the hook is absent or not executable — both are "this box runs no gate" */
      return true;
    }
  });
  return { ok: missing.length === 0, detail: missing.length ? `missing ${missing.join(', ')} in ${dir}` : dir };
}

function remoteState(cwd, remote) {
  const res = runGitRaw(cwd, ['remote']);
  const remotes = res.status === 0 ? res.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
  return { ok: remotes.includes(remote), detail: remotes.includes(remote) ? remote : `remote ${JSON.stringify(remote)} is not configured (have: ${remotes.join(', ') || 'none'})` };
}

// `git push --dry-run` with the no-prompt env, so a box with no credentials reports
// `push-auth: FAILED` instead of opening a browser or blocking on a prompt.
function pushAuthState(cwd, publish, target) {
  const sha = revParseOrNull(cwd, branchRef(target));
  if (!sha) return { ok: false, detail: `cannot resolve ${target}` };
  const res = runGitRaw(cwd, ['push', '--dry-run', '--porcelain', publish.remote, `${sha}:refs/heads/${publish.branch}`], { env: sync.NO_PROMPT_ENV });
  if (res.status === 0) return { ok: true, detail: `${publish.remote}/${publish.branch}` };
  // A `[rejected]` ref line means git reached the remote, authenticated and read its refs; only the
  // ref STATE refused the update (local main is behind or diverged from origin — exactly what
  // `land sync` resolves). Observed in practice: a diverged main made
  // this probe print "push-auth: FAILED" while a dry-run push of origin's own tip was "up to date".
  const refLine = String(res.stdout || '').split('\n').find((line) => line.startsWith('!\t'));
  if (refLine && /\[rejected\]/.test(refLine)) {
    const why = (refLine.match(/\[rejected\]\s*\(([^)]*)\)/) || [])[1] || 'rejected';
    return { ok: true, detail: `${publish.remote}/${publish.branch} (credentials ok; local ${target} is not a fast-forward: ${why} — land sync resolves it)` };
  }
  const first = String(res.stderr || res.stdout || '').trim().split('\n')[0];
  return { ok: false, detail: first || `git push --dry-run exited ${res.status}` };
}

// Only reported when the repository opted in: a repo with no `landing.publish` has no origin contract
// to prove, and four FAILED lines on every other user's install would be noise, not signal.
async function originChecks(ctx, config) {
  let publish = null;
  try {
    publish = loadTargetLandingConfig(ctx.cwd).publish;
  } catch (error) {
    /* expected: an unreadable target policy is already a doctor finding above (or the repository
       never opted into publishing) — the origin half then reports "not configured", never a throw */
  }
  if (!publish) return { lines: [], problems: 0, payload: { configured: false, checks: null } };
  const lines = [];
  const checks = {};
  let problems = 0;
  const record = (name, state, { showOkDetail = false } = {}) => {
    checks[name] = { ok: state.ok, detail: state.detail || null };
    lines.push(`origin ${name}: ${state.ok ? (showOkDetail && state.detail ? `ok (${state.detail})` : 'ok') : `FAILED (${state.detail})`}`);
    if (!state.ok) problems += 1;
  };
  record('hooks', hooksState(ctx.cwd));
  const guard = readGuardState(ctx.common, config ? config.target : null);
  record('guard', { ok: guard === 'present', detail: guard });
  record('remote', remoteState(ctx.cwd, publish.remote));
  record('push-auth', pushAuthState(ctx.cwd, publish, config ? config.target : null));
  // `showOkDetail` so a healthy "not a pool mirror" (or the member it names) is visible.
  record('integrator-machine', await integratorMachineState(ctx.cwd, config), { showOkDetail: true });
  return { lines, problems, payload: { configured: true, remote: publish.remote, branch: publish.branch, checks } };
}

async function cmdDoctor(opts, cwd) {
  // `--json` emits the findings as ONE payload; the prose lines are the human form.
  const jsonMode = opts.flags.has('json');
  const say = jsonMode ? () => {} : emitLine;
  const ctx = context(cwd);
  let problems = 0;
  say(`repo: ${ctx.common}`);
  say(`state: ${ctx.root}`);
  try {
    fs.accessSync(ctx.root, fs.constants.W_OK);
    say('state dir: writable');
  } catch (error) {
    /* expected: the state directory has not been created yet (nothing has been submitted) or is
       not writable — both are reported below as a doctor finding, never thrown */
    if (fs.existsSync(ctx.root)) {
      say(`state dir: NOT writable (${error.code})`);
      problems += 1;
    } else {
      say('state dir: not created yet (nothing queued)');
    }
  }
  let config = null;
  try {
    config = loadLandingConfig(cwd);
    say(`config: ok (target ${config.target}, mode ${config.mode}, ${config.gates.length} gate(s) from ${config.gatesSource})`);
  } catch (error) {
    say(`config: ${typeof error.code === 'string' ? error.code : 'invalid'}: ${error.message}`);
    problems += 1;
  }
  // The reference-transaction fence. `present` (ours, for the configured target) is never
  // a problem; `missing` / `foreign` are one only where the repository asked for the fence
  // (`.ctm.json` `landing.guard: true`).
  const guardState = readGuardState(ctx.common, config ? config.target : null);
  say(`guard: ${guardState}`);
  // A repository that requires the fence is unhealthy without OUR hook on the target: absent and
  // foreign (someone else's hook, or ours baked for another branch) both leave it unfenced.
  if (guardState !== 'present' && config !== null && config.guard === true) problems += 1;
  // A config that leaves the fence off can have main moved by hand, which
  // discards whatever the queue gated. A warning line only — doctor has no warning channel, so the
  // exit code is unchanged; only `problems` moves it.
  if (config !== null && config.guard !== true) say('guard: disabled in .ctm.json (landing.guard: false) — main can be moved outside the queue');
  const holder = lease.read(ctx.root);
  if (!holder) {
    say('lease: none');
  } else {
    const dead = lease.isDead(holder);
    say(`lease: pid ${holder.pid} ${dead ? 'dead (the next submit reaps it)' : 'alive'}${holder.jobId ? ` job ${holder.jobId}` : ''}`);
  }
  // The revisit trigger for a floor, measured rather than guessed — a normal job that waited
  // more than 180 min while a higher-ranked job started inside that window. Informational: it is not
  // a finding, so it never counts toward `problems`.
  try {
    say(`priority: ${queue.priorityStarvationCount(ctx.root)} normal job(s) waited > 180 min behind a higher-ranked job (14 days)`);
  } catch (error) {
    /* expected: the job files are the only input, and an unreadable one (which readJob already
       treats as "no job") is not a doctor failure — report the count as unknown rather than
       failing the whole check */
    say(`priority: unreadable (${error.message})`);
  }
  try {
    const trainsRoot = train.trainsRoot(cwd, ctx.common);
    say(`trains: ${trainsRoot.dir} (${trainsRoot.source})`);
  } catch (error) {
    /* expected: `git check-ignore` could not answer for the repository root — doctor reports the
       fallback it would use rather than failing the whole check */
    say(`trains: ${path.join(ctx.common, 'landing', 'trains')} (common-dir, probe failed: ${error.message})`);
  }
  // The four origin checks. `--json` emits the same findings as a payload, so the
  // Machines card can render a box's doctor verdict without parsing prose.
  const origin = await originChecks(ctx, config);
  for (const line of origin.lines) say(line);
  problems += origin.problems;
  if (opts.flags.has('json')) {
    emitJson({ contract: CONTRACT, repo: ctx.common, state: ctx.root, problems, origin: origin.payload });
  }
  return problems ? 1 : 0;
}

// bin/land.js calls this once, at load, with its own process-level helpers. Required — a caller that
// forgets it gets a module whose emitter is a no-op rather than a thrown TypeError mid-command.
function configure(injected) {
  ({
    progress,
    emitLine,
    emitJson,
    emitJsonOrLine,
    delay,
    context,
    branchRef,
    spawnRunner,
    readGuardState,
    replayAllPendingForwards,
    CONTRACT,
    WAIT_TIMEOUT_MS,
    POLL_MS,
  } = injected);
  return module.exports;
}

module.exports = {
  configure,
  syncRepo,
  withPullOnly,
  withNoRestart,
  cmdSync,
  cmdFleetSync,
  cmdDoctor,
  syncHumanLine,
  localSyncError,
  runSyncTrain,
  waitForSyncJob,
  syncJobRecord,
  syncPolicyDigest,
  claimSyncTrain,
  groupSyncJobs,
  ensureRunner,
  finishSyncJob,
  // The clean-sync predicate and the merge-first
  // route a clean sync job takes instead of a gate. Exported so `batch-runner.runTrain` settles the
  // drawn sync members before it builds a train, and so the predicate is testable without a runner.
  syncFastPathEnabled,
  cleanSyncApplies,
  settleCleanSyncJobs,
  afterTrainLanded,
  afterValidated,
  fencedPush,
  fencedPublish,
  fencedVerb,
  statusOrigin,
  originStatusLine,
  hooksState,
  remoteState,
  integratorMachineState,
  pushAuthState,
  originChecks,
  SYNC_ORPHAN_GRACE_MS,
  REQUIRED_HOOKS,
  // The mirror ACTIVE-job pass. Called from `forward.js`'s sweep — this module
  // cannot require that one back (cycle), so the arm hands its machinery over (see the function's doc).
  forwardOrphanActive,
  MIRROR_ACTIVE_EVENT,
};
