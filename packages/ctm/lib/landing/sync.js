'use strict';
// The `land sync` state machine: the ONE command that pulls origin, trains + gates when the box
// has diverged, pushes, and schedules the idle restart.
//
// The state machine is exactly the one below, with the local branch `landing/origin-main` as the train's
// source so the queue needs no new source kind:
//
//   fetch(remote, branch) -> O                       (no-prompt env, below)
//   O == main                       -> in_sync
//   O is an ancestor of main        -> push main                                -> pushed
//   main is an ancestor of O        -> CAS main := O, schedule restart          -> pulled
//   diverged                        -> update-ref landing/origin-main O
//                                      enqueue an ordinary queue job kind:"sync" (the existing train
//                                      merges it into main, regenerates/refreshes, gates and
//                                      CAS-moves main), then push the landed sha  -> published
//
// A rejected push is a CAS miss, not a failure: non-fast-forward / fetch-first re-enters the
// machine at step 1, bounded by `publish.maxRetrains` extra trains; anything else is `publish_failed`
// with git's stderr verbatim and is never retried.
//
// HARD RULES (house rule "NO TEST/DEV RUN MAY START A GITHUB/CLAUDE LOGIN"): every git
// child that talks to the remote runs the scrubbed landing env PLUS GIT_TERMINAL_PROMPT=0,
// GCM_INTERACTIVE=never and GIT_SSH_COMMAND="ssh -o BatchMode=yes"; nothing here ever passes
// --force, --force-with-lease, --no-verify or a rebase.
//
// The push for a `kind:"sync"` job is performed by the RUNNER (`finishSyncJob`), not by the CLI: the
// job that lands is the job that publishes, so the CLI's `land sync` and the auto-publish after an
// ordinary landing share one code path (`syncOnce` + `finishSyncJob`).

const path = require('path');
const fsp = require('fs/promises');
const { landingError, childEnv, runGitRaw } = require('./git');
const { readJsonSafe, writeJsonAtomic, landingDir } = require('./state');
const { boolFlag } = require('../env-flags');
const lease = require('./lease');
const { runAdmittedPush } = require('./publication-push');

const CONTRACT = 1;
const SYNC_STATE_FILE = 'sync-state.json';
// The local branch origin/main is materialised as, so the train consumes a plain local branch.
const ORIGIN_BRANCH = 'landing/origin-main';
// Publish defaults. The publish block is only ever present when the repository asked for it.
const DEFAULT_REMOTE = 'origin';
const DEFAULT_BRANCH = 'main';
const DEFAULT_MAX_RETRAINS = 3;

// The no-prompt env. Layered on top of the landing scrub by `childEnv`, so the GIT_* incident
// list stays scrubbed and these three can never be forgotten at a call site.
const NO_PROMPT_ENV = Object.freeze({
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
});

function noPromptEnv(extra) {
  return childEnv({ ...NO_PROMPT_ENV, ...(extra || {}) });
}

// The one injected git runner: `(args, extraEnv) -> { status, stdout, stderr }`. Every remote child
// goes through it, which is what makes the state machine testable without a network.
function gitRunner(cwd) {
  return (args, extraEnv) => runGitRaw(cwd, args, { env: noPromptEnv(extraEnv) });
}

function remoteRef(remote, branch) {
  return `refs/remotes/${remote}/${branch}`;
}

function originBranchRef() {
  return `refs/heads/${ORIGIN_BRANCH}`;
}

function targetRef(target) {
  return `refs/heads/${target}`;
}

// --- sync state (`land status` origin.lastSync, atomic writes) ------------------------------------

function syncStatePath(common) {
  return path.join(common, 'landing', SYNC_STATE_FILE);
}

function readSyncState(common) {
  const data = readJsonSafe(syncStatePath(common));
  return data && typeof data === 'object' ? data : null;
}

// Atomic tmp+rename like every other landing state file (state.writeJsonAtomic stamps `contract: 1`).
function writeSyncState(common, patch) {
  const before = readSyncState(common) || {};
  const next = { ...before, ...patch };
  writeJsonAtomic(syncStatePath(common), next);
  return next;
}

// `lastSync` is the verdict a reader shows on the Machines card — the verdict, when it was
// reached, and the attempt count when the push had to re-train.
// `lastSync` keeps only the LATEST verdict, so it also appends one `event:'sync'` row per verdict to
// the landing metrics stream (`<landing>/metrics/<UTC day>.jsonl`, the file `land stats` reads): the
// publish attempts and failures of a box are countable afterwards (single-integrator baseline).
// A metrics write must never fail a sync.
//
// The publish record has no `at`-pair with the fence oid it published, so
// publish latency is unformable: the record carries the `{fenceOid, attemptedAt, outcome}`.
// `outcome` IS `verdict` — the SAME field under its own name, never a second redundant key — and
// the two new keys are ALWAYS present, on the state object and on the metrics row alike:
//   * `fenceOid`  the validated fence tip origin was allowed to hold during this attempt; `null` when
//                 the caller names none (no fence exists on this box, or the caller never looked);
//   * `attemptedAt` the instant the ATTEMPT began; `at` when the caller does not supply an earlier
//                 one, so a reader can always form `attemptedAt -> at` as the publish latency.
function recordSyncVerdict(common, verdict, extra = {}) {
  const at = new Date().toISOString();
  const lastSync = { verdict, at, ...extra };
  if (lastSync.fenceOid === undefined) lastSync.fenceOid = null;
  if (lastSync.attemptedAt === undefined) lastSync.attemptedAt = at;
  const next = writeSyncState(common, { lastSync });
  try {
    // Lazy: queue.js is heavy and sync.js is loaded by `land status` paths that never record a verdict.
    require('./queue').appendMetric(path.join(common, 'landing'), {
      contract: 2, event: 'sync', verdict, at, jobId: extra.jobId || null, attempts: extra.attempts || 1,
      error: extra.error && extra.error.code ? extra.error.code : null,
      fenceOid: lastSync.fenceOid, attemptedAt: lastSync.attemptedAt,
    });
  } catch (error) {
    /* REPORT: the verdict itself is already in sync-state.json; a lost history row is reported, never thrown */
    process.stderr.write(`land sync: could not append the sync metrics row: ${(error && error.message) || error}\n`);
  }
  return next;
}

// --- git primitives over the injected runner ------------------------------------------------------

function revParseVia(runGit, rev) {
  const res = runGit(['rev-parse', '--verify', '--quiet', rev]);
  return res.status === 0 ? (res.stdout.trim() || null) : null;
}

function isAncestorVia(runGit, ancestor, descendant) {
  const res = runGit(['merge-base', '--is-ancestor', ancestor, descendant]);
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw landingError('git_failed', `git merge-base --is-ancestor ${ancestor} ${descendant} exited ${res.status}: ${String(res.stderr || '').trim()}`, {
    ancestor, descendant,
  });
}

// `git fetch <remote> <branch>`: no `--tags`, no `+` refspec — a failed fetch writes nothing locally.
function fetchOrigin(runGit, { remote, branch }) {
  const res = runGit(['fetch', '--prune', remote, branch]);
  return { ok: res.status === 0, status: res.status, stderr: String(res.stderr || '').trim() };
}

// A plain fast-forward push of exactly `sha`. Porcelain is used so the flag column says
// WHY a ref was rejected. Every wording that means "the ref moved under us" is a CAS MISS — the same
// condition as a non-fast-forward, and the trigger for one more train:
//   `! [rejected] ... (non-fast-forward)` / `(fetch first)` / `(stale info)` — the smart-transport
//   wordings, and `cannot lock ref ... is at X but expected Y`, which is what a filesystem/`file://`
//   remote reports for the very same race.
const CAS_MISS = /non-fast-forward|fetch first|stale info|\[rejected\]|cannot lock ref/i;

function classifyPush(res) {
  if (res.status === 0) {
    // `=` is porcelain's "up to date" flag: nothing was transferred, origin already held the sha.
    const text = String(res.stdout || '');
    if (/^\s*=\s/m.test(text) && !/^\s*[+*!]\s/m.test(text)) return 'up_to_date';
    return 'ok';
  }
  const text = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (CAS_MISS.test(text)) return 'rejected';
  return 'failed';
}

function pushMain(runGit, options) {
  const { remote, branch, sha } = options;
  const res = runAdmittedPush(runGit, options, (_receipt, env) =>
    runGit(['push', '--porcelain', remote, `${sha}:refs/heads/${branch}`], env));
  let outcome = classifyPush(res);
  // git words a lost race differently across versions and transports (2.54 local: "cannot lock ref",
  // 2.50 local: only "failed to push some refs"; smart HTTP/ssh: "[rejected] (fetch first)"), so the
  // wording is a hint, never the decision. The decision is the fact: re-fetch, and if `sha` is no
  // longer a fast-forward of the remote tip, origin moved under us — a CAS miss. If it still
  // IS a fast-forward, the push failed for another reason (auth, network, a hook) and stays failed.
  if (outcome === 'failed') {
    const refetched = fetchOrigin(runGit, { remote, branch });
    const tip = refetched.ok ? revParseVia(runGit, remoteRef(remote, branch)) : null;
    if (tip && tip !== sha && !isAncestorVia(runGit, tip, sha)) outcome = 'rejected';
  }
  return {
    outcome,
    status: res.status,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

// origin/main is materialised as the local branch the train consumes. Only ever called
// on the diverged path — the two ancestor cases are decided before this.
function materializeOrigin(runGit, { remote, branch }) {
  const tip = revParseVia(runGit, remoteRef(remote, branch));
  if (!tip) {
    throw landingError('origin_ref_missing', `cannot resolve ${remoteRef(remote, branch)} after fetching ${remote}/${branch}`, { remote, branch });
  }
  const res = runGit(['update-ref', originBranchRef(), tip]);
  if (res.status !== 0) {
    throw landingError('git_failed', `git update-ref ${originBranchRef()} ${tip} exited ${res.status}: ${String(res.stderr || '').trim()}`, { tip });
  }
  return tip;
}

// How long a PULL waits for the target-move mutex before it gives up. The move itself
// takes milliseconds, so this is purely the bound on "a train's CAS is in progress right now".
const PULL_MOVE_MUTEX_TIMEOUT_MS = 30000;

// A pull and a landing runner share one writer lease, including across linked worktrees.
// Claim atomically before the synchronous CAS move; a busy owner is a typed refusal that
// the follower can retry on its next tick. Release even when the ref move fails.
//
// (`intent: 'pull'`): a FAST-FORWARD of the target to a commit origin already holds is
// NOT landing work, and it must not be refused because a verifier is running its gate in its own
// worktree. The pull therefore claims no lease at all: it takes only the target-move mutex, so it
// serialises against the actual ref move and against nothing else. The CAS is still the safety —
// a runner that moved the ref between this pull's read and its move loses it with `cas_lost`, and
// the runner's commit stays on the target. Every other intent keeps today's lease claim.
function defaultMoveTarget(cwd, { target, to, from, intent = 'land' }) {
  const train = require('./train');
  if (intent === 'pull') return pullTarget(cwd, { target, to, from });
  const root = landingDir(cwd);
  const owner = lease.claim(root);
  if (!owner) {
    throw landingError(
      'landing_busy',
      'a landing is already in flight for this repository — retry land sync after active landing finishes',
    );
  }
  try {
    const result = train.landTrain(cwd, target, to, from, {
      env: { LAND_TOKEN: owner.token },
    });
    return { sha: result.sha, via: result.via };
  } finally {
    lease.release(root, owner.token);
  }
}

// The guard the pull is actually refused by is a COPY rendered at install time, and it goes
// stale whenever the source of truth gains a rule (observed live: rule (c) itself). Refresh our own
// stale copy in place before the move; a foreign hook, a missing hook, an enrolled v2 repository and an
// already-current copy are all left exactly as they are. An installer that cannot run is reported on
// the same progress line and the pull proceeds — a refusal leaves no residue either way.
// The line goes to stderr with the `land: ` prefix the CLI's own progress writer uses (`sync.js` is a
// CLI-only module, so it has no injected sink here).
function refreshStaleGuard(cwd, target) {
  const guardInstall = require('./guard-install');
  try {
    const outcome = guardInstall.ensureLegacyGuardCurrent(path.dirname(landingDir(cwd)), target);
    if (outcome.refreshed) {
      process.stderr.write(`land: sync: refreshed the stale landing guard at ${outcome.hook}\n`);
    }
    return outcome;
  } catch (error) {
    process.stderr.write(`land: sync: could not refresh the landing guard (${(error && error.message) || error}) — continuing\n`);
    return null;
  }
}

// The lease-free pull move. `LAND_PULL_FF` is what the reference-transaction guard reads as rule (c)
// — an env flag the guard grants nothing to unless the new tip is a fast-forward origin
// already holds, so it can never widen what the ref may become — and no `LAND_TOKEN` is presented,
// because this process holds no lease.
function pullTarget(cwd, { target, to, from }) {
  const train = require('./train');
  refreshStaleGuard(cwd, target);
  let result;
  try {
    result = train.landTrain(cwd, target, to, from, {
      env: { LAND_PULL_FF: '1' },
      moveMutex: { timeoutMs: PULL_MOVE_MUTEX_TIMEOUT_MS },
    });
  } catch (error) {
    if (error && error.code === 'mutex_timeout') {
      throw landingError(
        'landing_busy',
        `a landing train is moving ${target} right now — retry land sync in a few seconds`,
        { reason: 'target_move_in_progress', target, targetRef: targetRef(target) },
      );
    }
    throw error;
  }
  return { sha: result.sha, via: result.via };
}

// --- Hook -----------------------------------------------------------------------------------

// Every move of main whose new tip differs from the running build schedules
// `tools/fleet-apply.js --local <to>` to wait for the restart guard's idle verdict, restart without
// force and confirm readyz. The SCHEDULER (and every refusal guard) lives in lib/fleet-update.js,
// which is the only place that knows how a box launches its own helper; this module only knows WHEN
// a move happened.
//
// `syncedRepoRoot` is the MAIN worktree of the repository the sync ran in (the git common dir's
// parent, resolved). fleet-update refuses to act unless it is the very repository that ships that
// fleet-apply.js, so a sync in a scratch/test repository can never restart a real CTM.
//
// The ONE suppression seam. A caller that owns the restart itself —
// `land sync --fleet` (lib/landing/fleet-sync.js), which walks this machine's ordered repo list and
// restarts ONCE at the end, after EVERY repo has moved (the race: the leading repo's own restart
// could otherwise land the private change after the boot and leave it stale) — asks for
// `--no-restart`, or exports `LAND_SYNC_NO_RESTART=1` (the form that reaches the DETACHED runner
// too, which is where a diverged sync schedules its restart). Suppressed
// means "this move scheduled nothing", reported in the verdict as reason `suppressed`; it is never a
// way around a guard, because there is nothing to guard: no helper is launched at all.
const NO_RESTART_ENV = 'LAND_SYNC_NO_RESTART';
// The reason code a suppressed schedule reports, alongside fleet-update's own vocabulary.
const SUPPRESSED_REASON = 'suppressed';

function restartSuppressed(explicit) {
  return explicit === true || boolFlag(NO_RESTART_ENV, false);
}

async function scheduleRestartAfterMove({ from, to, syncedRepoRoot = null, noRestart = false, urgent = false }) {
  if (!to || to === from) return { spawned: false, reason: 'no_move' };
  if (restartSuppressed(noRestart)) return { spawned: false, reason: SUPPRESSED_REASON };
  const fleetUpdate = require('../fleet-update');
  // This `land` runs with a SCRATCH data home (lib/landing/data-home-pin.js), and the
  // helper the scheduler launches keeps its apply lock, state and log under the LIVE
  // `<CTM_DATA_DIR>/fleet/` — the files the CTM being restarted reads back. `liveEnv()` restores the
  // pre-pin values for exactly this call (and takes the shield preload back off NODE_OPTIONS); it is
  // NEVER for a gate/verifier/test child, which is what the pin exists to keep away from live data.
  // `urgent` (`land sync --restart-now`) becomes the helper's `--now`, which skips the
  // coalescing policy's Q/M/W waits — never a guard, and never `force`.
  const { liveEnv } = require('./data-home-pin');
  return fleetUpdate.scheduleLocalApply({ to, syncedRepoRoot, urgent, env: liveEnv() });
}

// The main worktree of the repository whose common dir this is: `<top>/.git` for the main checkout,
// and the main checkout's `.git` for every linked worktree. Unreadable ⇒ `null`, which fleet-update
// reads as "not the repository I ship in" (never a spawn).
async function syncedRepoRootOf(common) {
  if (!common) return null;
  try {
    return path.dirname(await fsp.realpath(common));
  } catch (error) {
    /* expected: an unreadable common dir means "cannot prove this is my own repository" — the
       scheduler then refuses (reason `foreign_repo`) instead of spawning against a guess */
    return null;
  }
}

// The restart is best-effort by contract — `land sync` already did the work that matters
// (main moved, or origin caught up), so a scheduler that throws is reported in the verdict, never
// turned into a failed sync.
async function scheduleRestartForTip({ from, to, common, noRestart = false, urgent = false }) {
  try {
    return (await scheduleRestartAfterMove({
      from, to, syncedRepoRoot: await syncedRepoRootOf(common), noRestart, urgent,
    })) || null;
  } catch (error) {
    return { spawned: false, reason: `scheduler_error: ${error.message}` };
  }
}

// --- the state machine --------------------------------------------------------------------

function publishOf(config) {
  const publish = config && config.publish;
  if (!publish) return null;
  return {
    remote: publish.remote || DEFAULT_REMOTE,
    branch: publish.branch || DEFAULT_BRANCH,
    maxRetrains: Number.isInteger(publish.maxRetrains) ? publish.maxRetrains : DEFAULT_MAX_RETRAINS,
  };
}

function result(verdict, extra = {}) {
  return { contract: CONTRACT, verdict, ...extra };
}

// Exit codes: 0 ok · 1 typed refusal/failure. `in_sync`, `pulled`, `pushed` and `published`
// are the ok verdicts; everything else is a refusal the caller must read.
function exitCodeForVerdict(verdict) {
  return verdict === 'in_sync' || verdict === 'pulled' || verdict === 'pushed' || verdict === 'published' ? 0 : 1;
}

// The full state machine.
//
// deps:
//   cwd, common                  repository paths (common = the git common dir)
//   config                       the VALIDATED landing config (`config.publish` present)
//   pullOnly                     `land sync --pull-only`: never merges and never pushes
//   runGit(args, env)            injected git runner (default: no-prompt git in `cwd`)
//   moveTarget({to, from, intent})
//                                the CAS/ff ref move (default: train.landTrain). `intent: 'pull'`
//                                moves the ref under the target-move mutex alone; every
//                                other intent claims the runner lease first, as it always has.
//   runTrain({tip, attempt})     enqueue the `kind:"sync"` train job; resolves to
//                                { jobId, state, reason, sync, waited } — `waited: false` means the
//                                caller only enqueued (the runner itself, which cannot block on its
//                                own queue).
async function syncOnce(deps) {
  const publish = publishOf(deps.config);
  if (!publish) {
    throw landingError('sync_not_configured', `no landing.publish block in ${(deps.config && deps.config.configDir) || deps.cwd}/.ctm.json; land sync is off for this repository`, {
      configDir: (deps.config && deps.config.configDir) || deps.cwd,
    });
  }
  const runGit = deps.runGit || gitRunner(deps.cwd);
  const moveTarget = deps.moveTarget || ((args) => defaultMoveTarget(deps.cwd, args));
  const target = deps.config.target;
  const { remote, branch, maxRetrains } = publish;
  const pullOnly = Boolean(deps.pullOnly);
  let retrains = 0;
  const attempts = [];

  for (;;) {
    const fetched = fetchOrigin(runGit, { remote, branch });
    writeSyncState(deps.common, { fetchedAt: new Date().toISOString() });
    if (!fetched.ok) {
      return result('publish_failed', {
        remote, branch, attempts: retrains + 1,
        error: { code: 'fetch_failed', message: fetched.stderr || `git fetch ${remote} ${branch} exited ${fetched.status}` },
        stderr: fetched.stderr,
      });
    }
    const originTip = revParseVia(runGit, remoteRef(remote, branch));
    if (!originTip) {
      return result('publish_failed', {
        remote, branch, attempts: retrains + 1,
        error: { code: 'origin_ref_missing', message: `cannot resolve ${remoteRef(remote, branch)} after fetching ${remote}/${branch}` },
      });
    }
    const mainTip = revParseVia(runGit, targetRef(target));
    if (!mainTip) {
      return result('publish_failed', {
        remote, branch, attempts: retrains + 1,
        error: { code: 'target_missing', message: `${targetRef(target)} does not exist` },
      });
    }

    // 2. already level with origin.
    if (originTip === mainTip) return result('in_sync', { remote, branch, tip: mainTip, attempts: retrains + 1 });

    // 4. local-only commits: publish them (a fast-forward push; nothing to pull and nothing to gate).
    if (isAncestorVia(runGit, originTip, mainTip)) {
      if (pullOnly) return result('ahead', { remote, branch, hint: 'land sync', attempts: retrains + 1 });
      const push = pushMain(runGit, {
        remote, branch, sha: mainTip,
        root: deps.common ? path.join(deps.common, 'landing') : undefined,
      });
      if (push.outcome === 'ok') return result('pushed', { remote, branch, tip: mainTip, attempts: retrains + 1 });
      if (push.outcome === 'rejected') {
        retrains += 1;
        if (retrains > maxRetrains) return result('publish_contended', { remote, branch, attempts: retrains, stderr: push.stderr });
        continue; // Origin moved between our fetch and our push — fetch again and redo step 1
      }
      return result('publish_failed', {
        remote, branch, attempts: retrains + 1, stderr: push.stderr,
        error: { code: 'push_failed', message: push.stderr || `git push ${remote} exited ${push.status}` },
      });
    }

    // 3. behind-only: the origin tip is a commit some box's train gated, so it is a fast-forward —
    // no train, no gate, and no runner lease either: a verifier's gate in
    // its own worktree must never keep origin's converged main off this box for an hour.
    if (isAncestorVia(runGit, mainTip, originTip)) {
      let moved;
      try {
        moved = moveTarget({ target, to: originTip, from: mainTip, intent: 'pull' });
      } catch (error) {
        return result('publish_failed', {
          remote, branch, attempts: retrains + 1, error: { code: error.code || 'git_failed', message: error.message },
        });
      }
      // Main moved — this box converges onto the sha it just pulled. `noRestart`
      // (the `land sync --no-restart` flag) reports `suppressed` instead of scheduling here.
      // `urgent` (the `land sync --restart-now` flag) skips the helper's coalescing wait.
      const restart = await scheduleRestartForTip({
        from: mainTip, to: moved.sha || originTip, common: deps.common, noRestart: deps.noRestart === true, urgent: deps.urgent === true,
      });
      return result('pulled', { remote, branch, tip: moved.sha || originTip, from: mainTip, restart, attempts: retrains + 1 });
    }

    // 5. diverged: only a true divergence builds a train.
    if (pullOnly) return result('diverged', { remote, branch, hint: 'land sync', attempts: retrains + 1 });

    let tip;
    try {
      tip = materializeOrigin(runGit, { remote, branch });
    } catch (error) {
      return result('publish_failed', {
        remote, branch, attempts: retrains + 1, error: { code: error.code || 'git_failed', message: error.message },
      });
    }
    let attempt = retrains + 1;
    // The train job lands and then publishes itself (`finishSyncJob` writes `job.sync.verdict`). A
    // rejected push makes that job write `retraining` + a `retryJobId`, which the CLI follows here —
    // one train per attempt, bounded by `publish.maxRetrains` extra trains on the runner side.
    let trained = await deps.runTrain({ tip, attempt });
    for (;;) {
      attempts.push({ attempt, jobId: trained.jobId, state: trained.state, verdict: trained.sync ? trained.sync.verdict : null });
      if (trained.waited === false) {
        // The runner enqueued its own train and cannot block on it: the push happens when that job
        // lands. One job per attempt, never a second one from here.
        return result('publishing', { remote, branch, jobId: trained.jobId, attempts: attempt, attemptsDetail: attempts });
      }
      if (trained.state !== 'landed') {
        const verdict = trained.state === 'blocked' || trained.reason === 'conflict' ? 'conflict' : 'gate_failed';
        return result(verdict, { remote, branch, jobId: trained.jobId, reason: trained.reason, attempts: attempt, attemptsDetail: attempts });
      }
      const verdict = trained.sync ? trained.sync.verdict : null;
      const stderr = (trained.sync && trained.sync.stderr) || '';
      if (verdict === 'published' || verdict === 'pushed') {
        // The train that published also moved main — the runner recorded the restart
        // outcome on the job (`finishSyncJob`), and the verdict carries it to the caller.
        return result('published', {
          remote, branch, jobId: trained.jobId, tip: (trained.sync && trained.sync.tip) || null,
          restart: (trained.sync && trained.sync.restart) || null, attempts: attempt, attemptsDetail: attempts,
        });
      }
      if (verdict === 'in_sync' || verdict === 'up_to_date') {
        return result('in_sync', { remote, branch, jobId: trained.jobId, attempts: attempt, attemptsDetail: attempts });
      }
      if (verdict === 'publish_contended') {
        return result('publish_contended', { remote, branch, jobId: trained.jobId, attempts: attempt, stderr, attemptsDetail: attempts });
      }
      if (verdict === 'publish_failed') {
        return result('publish_failed', {
          remote, branch, jobId: trained.jobId, attempts: attempt, stderr,
          error: { code: 'push_failed', message: stderr || 'push failed' },
          attemptsDetail: attempts,
        });
      }
      if (verdict === 'retraining' && trained.sync.retryJobId) {
        attempt += 1;
        trained = await deps.followRetry(trained.sync.retryJobId);
        continue;
      }
      // A landed sync job always carries a verdict; anything else means the runner died between the
      // landing and the push — reported as a failure, never as a silent success.
      return result('publish_failed', {
        remote, branch, jobId: trained.jobId, attempts: attempt,
        error: { code: 'sync_verdict_missing', message: 'the sync job landed but recorded no push verdict' },
      });
    }
  }
}

// `origin: { ahead, behind, fetchedAt, lastSync }` for `land status`. Read-only, and a
// repository without the publish block (or without the tracking ref) reports nulls rather than
// failing the status verb.
function originStatus({ runGit, target, config, common }) {
  const publish = publishOf(config);
  const state = readSyncState(common) || {};
  const base = { ahead: null, behind: null, fetchedAt: state.fetchedAt || null, lastSync: state.lastSync || null };
  if (!publish) return base;
  const ref = remoteRef(publish.remote, publish.branch);
  const mainTip = revParseVia(runGit, targetRef(target));
  const originTip = revParseVia(runGit, ref);
  if (!mainTip || !originTip) return { ...base, ahead: null, behind: null };
  const res = runGit(['rev-list', '--left-right', '--count', `${mainTip}...${originTip}`]);
  if (res.status !== 0) return base;
  const [ahead, behind] = String(res.stdout).trim().split(/\s+/).map((value) => Number(value));
  return {
    ...base,
    ahead: Number.isFinite(ahead) ? ahead : null,
    behind: Number.isFinite(behind) ? behind : null,
  };
}

module.exports = {
  CONTRACT,
  SYNC_STATE_FILE,
  ORIGIN_BRANCH,
  NO_PROMPT_ENV,
  DEFAULT_REMOTE,
  DEFAULT_BRANCH,
  DEFAULT_MAX_RETRAINS,
  noPromptEnv,
  gitRunner,
  remoteRef,
  originBranchRef,
  targetRef,
  syncStatePath,
  readSyncState,
  writeSyncState,
  recordSyncVerdict,
  revParseVia,
  isAncestorVia,
  fetchOrigin,
  classifyPush,
  pushMain,
  materializeOrigin,
  defaultMoveTarget,
  refreshStaleGuard,
  PULL_MOVE_MUTEX_TIMEOUT_MS,
  scheduleRestartAfterMove,
  scheduleRestartForTip,
  NO_RESTART_ENV,
  SUPPRESSED_REASON,
  restartSuppressed,
  publishOf,
  exitCodeForVerdict,
  syncOnce,
  originStatus,
};
