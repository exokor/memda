#!/usr/bin/env node
'use strict'; require('../lib/landing/data-home-pin').pinProcess(process.argv); require('../lib/landing/lkg-exec').maybeReexec(process.argv, __filename); // every land child's data home is pinned under os.tmpdir() first; a recovery verb runs the last-known-good landing code
// The `land` CLI.
//
// One queue per repository, no daemon. `land submit` writes a job, then tries to become
// the runner by claiming the single per-repository lease; a submitter that wins the lease drains the
// queue before exiting, a submitter that loses it prints `runner: 'other'` and exits in well under a
// second, spawning nothing. `land run [--once]` is the same loop without a submission, for CTM's
// button and for cron-less recovery.
//
// The queue runs
// `git push` only for a `publish` job, only to `landing.publish.remote/branch`, only fast-forward.
// Nothing else here pushes: every other git child is `--no-optional-locks` with the GIT_*
// list scrubbed (`lib/landing/git.js`), never runs add/commit/checkout/stash outside its own train
// worktree, and never merges into a session's worktree.
//
// Exit codes: 0 ok · 1 typed refusal/failure · 2 usage · 75 timeout.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  landingError,
  childEnv,
  toplevel,
  commonDir,
  mainWorktreeOf,
  revParse,
  revParseOrNull,
  runGitRaw,
  mergeTree,
} = require('../lib/landing/git');
const { intFlag, strFlag } = require('../lib/env-flags');
const lease = require('../lib/landing/lease');
const queue = require('../lib/landing/queue');
const eta = require('../lib/landing/eta');
const train = require('../lib/landing/train');
// The train-side infra hold (its own module keeps this size-frozen file from growing).
const trainNeverBlock = require('../lib/landing/train-never-block');
const gate = require('../lib/landing/gate');
const { gateSelectionTelemetry } = require('../lib/landing/gate-telemetry'); // job.gate's shape
const { preemptSuffix, conflictSuffix } = require('../lib/landing/cli-suffixes'); // pure line suffixes
const proof = require('../lib/landing/proof');
const mergeDelta = require('../lib/landing/merge-delta');
const batchRunner = require('../lib/landing/batch-runner');
// merge-first's admission (called from
// the batch runner) and its ONE verifier for the target's newest tip, ticked by this loop.
const mergeFirst = require('../lib/landing/merge-first');
// The base-rerun diagnosis, its pure decision and the main-red ledger
// writer. Moved out of this file (which sits at its file-size freeze) and shared with the batch runner.
const triage = require('../lib/landing/triage');
// The singleton's own call, under the name it had here before the move: one line, and the INCONCLUSIVE
// hold above still answers before it (a host abort names no test file to rerun).
const { triageFailedJob } = triage;
const stop = require('../lib/landing/stop');
const radar = require('../lib/landing/radar');
const sync = require('../lib/landing/sync');
const syncCli = require('../lib/landing/sync-cli');
const resolveCli = require('../lib/landing/resolve-cli');
// `land verify`, the one bounded operator unstick for a held fence.
const verifyCli = require('../lib/landing/verify-cli');
const stranded = require('../lib/landing/stranded'); // the commits on local main that never reached origin
// hold/resume + the drain check live here (bin/land.js is at its size freeze).
const hold = require('../lib/landing/hold');
// The landing HOLDER lives in `lib/landing/queue-holds.js` and is reached through
// the `queue` facade (`queue.sweepConflictPreviews`, `queue.conflictVerdict`, `queue.holdTextOf`), so
// the dependency edge stays one-way and this size-frozen file needs no direct require of it.
// The runner runs MAIN's landing code, and a long drain hands off when main moves.
const { runnerScriptFor, landingCodeRevision, progressLine } = require('../lib/landing/runner-code');
// The loop's stop/settle decisions (shouldHandOff is reached through it).
const drainSettle = require('../lib/landing/drain-settle');
// The runner launch itself — the transient systemd scope that outlives a CTM restart, and the legacy
// detached child — lives in its own module (see `spawnRunner` below).
const runnerLaunch = require('../lib/landing/runner-launch');
const { writeJsonAtomic } = require('../lib/landing/state');
const { loadLandingConfig, loadTargetLandingConfig, resolveMainBranch, gatesHash, DEFAULT_BATCH_MAX, wireTrustFromCtm, refreshTrustFromCtm } = require('../lib/landing/config');
const targetDirty = require('../lib/landing/target-dirty');
// The submit-time decisions (precheck, job record, own-job resolution) live in their own
// module so this file stays under its size freeze; `cmdSubmit` calls into it.
const submit = require('../lib/landing/submit');
// integrator role + mirror→integrator forward, own module (frozen file).
const forward = require('../lib/landing/forward');
// The landing guard installer — the legacy `landing-ref-guard.sh` fence and
// the v2 publication-hook dispatch — moved out of this file (which is at its file-size freeze) to
// lib/landing/guard-install.js. `land guard install` / `land init --guard` and doctor's guard check
// call them by these names.
const { installGuard, readGuardState } = require('../lib/landing/guard-install');
// The owner-directed direct merge —
// receipt, merge, settle, record — and its deferred post-merge check. The whole of it lives in its own
// module (this file is at its size freeze); `land merge --receipt` / `land merge-check` are dispatches.
const ownerMerge = require('../lib/landing/owner-merge');
// The scorecard's readers. The whole
// verb lives in lib/landing/stats.js — this file is at its file-size freeze, so `cmdStats` below is
// one dispatch line and nothing else.
const stats = require('../lib/landing/stats');
// The tree's admission-lint verdict, recorded in the
// tree-keyed lint cache so an admission whose train tree is that tree is a hit. One dispatch line.
const lintRecord = require('../lib/landing/lint-record');
// The fix-request channel's operator verb (`land fix-request list|close`) lives in
// its own module so this dispatcher's file-size freeze is not moved.
const fixRequestCli = require('../lib/landing/fix-request-cli');
const accountingCli = require('../lib/landing/accounting-cli'); // the box-local accounting pass + its `land account` verb; also the census reader (`unaccountedStatus`/`unaccountedLines`) this file renders — the status surface lives there, not here, because this file is size-frozen
const { remedyForError, formatRemedy, refusalCarry } = require('../lib/landing/remedies'); // the refusal's remedy table

const CONTRACT = 1;
// `--wait` and `land wait` are bounded (the doc's 4 h); a queue that has not decided by then is a
// timeout (exit 75), never an endless poll.
const WAIT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const WAIT_TIMEOUT_S = WAIT_TIMEOUT_MS / 1000;
// Poll the job file at ≤ 1 s, never a busy loop.
const POLL_MS = 200;
// `land cancel --force` on a running job: how long the canceling process waits for the runner
// to observe the stop request and settle the job. The runner's heartbeat is 10 s and the SIGKILL
// grace is another 10 s, so 30 s covers the worst case with room to spare — and a runner that never
// settles is reported (exit 75), never waited on forever.
const CANCEL_WAIT_MS = 30000;
const CANCEL_POLL_MS = 250;

// The marked block written into the repository's agent file. Its content must be exactly
// `lib/landing/agent-rule.txt` with `<target>` substituted (a lint checks byte identity).
const MARK_BEGIN = '<!-- land:begin -->';
const MARK_END = '<!-- land:end -->';
const MARK_RE = /<!-- land:begin -->[\s\S]*?<!-- land:end -->/;
const AGENT_RULE_FILE = path.join(__dirname, '..', 'lib', 'landing', 'agent-rule.txt');
const AGENT_FILES = Object.freeze(['CLAUDE.md', 'AGENTS.md']);

// The usage text and the per-verb flag table live in lib/landing/cli-spec.js (this file is size-frozen).
const cliSpec = require('../lib/landing/cli-spec');
const USAGE = cliSpec.usageText(WAIT_TIMEOUT_S);
// `land fix-request list|close <id> --reason <text>` — the subcommand and the id are
// positionals, so the verb needs exactly one row, added HERE rather than moving this file's freeze;
// `import` is extended with `--by-machine <machine id>`.
// `--fix-commit <sha>` is the commit a `fixed`/`already_green` claim is PROVEN with (parseArgs throws on an undeclared option, so it must be spelled here to reach `cmdFixRequest`). `hold-ledger` is the receiver verb `landing.forward` stage `hold` runs (its logic is lib/landing/hold-ledger-cli.js). `rule` (`land rule status|close <reason>`) is also dispatched here (its logic is lib/landing/rule-breakers.js).
const FLAG_SPECS = { ...cliSpec.FLAG_SPECS, 'fix-request': { bool: ['json'], value: ['reason', 'fix-commit'] }, import: { bool: ['json'], value: [...cliSpec.FLAG_SPECS.import.value, 'by-machine'] }, 'hold-ledger': { bool: ['json'], value: ['repo', 'program', 'held', 'at', 'reason', 'from'] }, account: accountingCli.FLAG_SPECS, rule: { bool: ['json'], value: [] } };

// --- errors and output -------------------------------------------------------------------------

function usageError(message) {
  const error = new Error(message);
  error.code = 'usage';
  return error;
}

function progress(line) {
  process.stderr.write(`${progressLine(line)}\n`);
}

function emitJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function emitLine(line) {
  process.stdout.write(`${line}\n`);
}

// A real timer, never `state.sleepSync`: the runner's heartbeat is an interval, and blocking the
// event loop is exactly what it must not do.
function delay(ms, until = null) { // `until`: a promise that ends the wait early AND clears the timer, so a settled train never leaves a pending poll keeping the process alive
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); if (until) until.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); }); });
}

function reportFailure(error, wantsJson) {
  const code = typeof error.code === 'string' ? error.code : 'unexpected';
  const message = error && error.message ? error.message : String(error);
  if (code === 'usage') {
    process.stderr.write(`land: ${message}\n\n${USAGE}\n`);
    return 2;
  }
  // A submit refused because the branch conflicts with the target on a path the queue
  // cannot regenerate is its OWN exit code (3), not the generic 1. `refusalCarry` builds the
  // payload (paths, then `base`/`targetRef`/`remedy` when present) — the SAME builder as the mirror's.
  if (code === 'conflict_at_submit') {
    if (wantsJson) {
      emitJson({
        contract: CONTRACT,
        ok: false,
        error: code,
        message,
        ...refusalCarry(error),
      });
    } else process.stderr.write(`land: error: ${code}: ${message}\n`);
    return 3;
  }
  // The refusal's detail fields ride in the JSON `error`
  // object, so a caller relaying the payload verbatim reaches the next step without re-running the CLI. A
  // terminal refusal also names its repair (its own `nextStep`, else the remedies table keyed by `detail.code`);
  // it adds `integrator`/`external_evidence_unverified` and `review_id` (the review a `final_review_changes_requested` refusal is about), so a refused `land submit --json` says why.
  const remedy = remedyForError(error, code);
  if (wantsJson) {
    const detail = {};
    for (const key of ['jobId', 'state', 'tip', 'next_step', 'review_id', 'reds', 'integrator', 'external_evidence_unverified']) {
      if (error[key] !== undefined && error[key] !== null) detail[key] = error[key];
    }
    if (remedy) detail.nextStep = remedy;
    emitJson({ contract: CONTRACT, ok: false, error: { code, message, ...detail } });
  } else {
    process.stderr.write(`land: error: ${code}: ${message}\n`);
    if (error.next_step) process.stderr.write(`${error.next_step}\n`);
    if (remedy) process.stderr.write(formatRemedy(remedy));
  }
  return 1;
}

// --- argv --------------------------------------------------------------------------------------

function parseArgs(argv, spec) {
  const flags = new Set();
  const values = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    const inline = equals === -1 ? null : arg.slice(equals + 1);
    if (spec.bool.includes(name)) {
      if (inline !== null) throw usageError(`--${name} takes no value`);
      flags.add(name);
      continue;
    }
    if (spec.value.includes(name)) {
      let value = inline;
      if (value === null) {
        value = argv[index + 1];
        index += 1;
      }
      if (value === undefined || value.startsWith('--')) throw usageError(`--${name} requires a value`);
      values[name] = value;
      continue;
    }
    throw usageError(`unknown option --${name}`);
  }
  return { flags, values, positionals };
}

// --- repository context ------------------------------------------------------------------------

function context(cwd) {
  const top = toplevel(cwd);
  const common = commonDir(cwd);
  return { cwd, top, common, root: path.join(common, 'landing') };
}

function branchRef(name) {
  return `refs/heads/${name}`;
}

function lines(stdout) {
  return String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

function currentBranch(cwd) {
  const res = runGitRaw(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (res.status !== 0) throw landingError('git_failed', `cannot resolve the current branch in ${cwd}`, { cwd, stderr: res.stderr });
  const name = res.stdout.trim();
  if (!name || name === 'HEAD') throw landingError('detached_head', `${cwd} is on a detached HEAD; check out a branch before submitting`, { cwd });
  return name;
}

function unmergedPaths(cwd) {
  return lines(runGitRaw(cwd, ['diff', '--name-only', '--diff-filter=U']).stdout);
}

function dirtyTrackedPaths(cwd) {
  const unstaged = lines(runGitRaw(cwd, ['diff', '--name-only']).stdout);
  const staged = lines(runGitRaw(cwd, ['diff', '--cached', '--name-only']).stdout);
  return [...new Set([...unstaged, ...staged])];
}

function submitterWorkdir(ctx, job) {
  const dir = job && job.submittedBy ? job.submittedBy.cwd : null;
  if (dir && fs.existsSync(dir) && fs.existsSync(path.join(dir, '.git'))) return dir;
  return ctx.cwd;
}

// --- post-landing conflict previews --------------------------------------------------------------
// The submit-time precheck, the job record and the own-job resolution moved to
// `lib/landing/submit.js` (size freeze); `cmdSubmit` calls them there.

// After every landing the target has moved, so every WAITING job's
// `conflictPreview` is recomputed (`merge-tree` only). The body — now including the HOLD that an
// uncovered conflict against the target tip raises, and the `target_moved` release — lives in
// `lib/landing/queue-holds.js` (this file is at its file-size freeze).
function sweepConflictPreviews(ctx, workdir, config) {
  return queue.sweepConflictPreviews(ctx, workdir, config, {
    revParseOrNull, branchRef, mergeTree, pathCoverage: submit.pathCoverage, progress, warm: require('../lib/landing/warm-child').sweepInChild, // The warm pass is a CHILD process (its synchronous per-file graph build once held this loop long enough to OOM); default ON, read inside `sweepInChild` through `warm.enabled`
  });
}

// The start-up half: a runner that has just claimed the lease previews the queue it is about
// to drain, so a session waiting behind a target that moved under a PREVIOUS runner learns about it
// before the next `takeNextJob`. A policy this process cannot read yet is not a runner failure — the
// per-job path re-reads and enforces its own policy.
function sweepOnRunnerStart(ctx) {
  let config;
  try {
    config = loadTargetLandingConfig(ctx.cwd);
  } catch (error) {
    /* REPORT: the start-up sweep is advisory; `runJobInner` loads (and enforces) the target policy
       for the job it actually takes, so an unreadable policy here only means "no previews yet" */
    progress(`start-up conflict sweep skipped (${error && error.code ? error.code : 'unexpected'})`);
    return 0;
  }
  return sweepConflictPreviews(ctx, ctx.cwd, config);
}

// --- the runner --------------------------------------------------------------------------

// The runner's liveness record. The interval is what keeps `heartbeatAt` fresh, and it works
// only because gates run through an async `spawn` — the runner's event loop is free while a gate
// works, so a 40-minute gate is 40 minutes of heartbeats rather than one long silence. `unref()`
// because the lease, not the timer, decides when this process stops being the runner.
function startHeartbeat(root, token, current) {
  return setInterval(() => {
    try {
      lease.heartbeat(root, token, { ...(current.jobId ? { jobId: current.jobId } : {}), jobIds: current.jobIds || null });
    } catch (error) {
      /* expected: the lease was reaped or replaced while this runner worked — the drain loop
         re-checks the on-disk token before every job and stops rather than writing to a lease it
         no longer holds */
    }
    // The same tick that keeps the lease fresh is the tick that reads the job's stop request.
    // There is no new timer — the runner already polls every 10 s while a gate works — and the
    // abort signal is what every `runShell` of this job (gates and regenerate entries) is watching.
    if (!current.controller || current.controller.signal.aborted) return;
    // The predicate lives in lib/landing/stop.js. A `cancel` on ANY member voids
    // the train's verdict; a preempt keeps the boundary rule, and a singleton satisfies "every".
    const members = Array.isArray(current.jobIds) && current.jobIds.length
      ? current.jobIds
      : (current.jobId ? [current.jobId] : []);
    if (!members.length) return;
    try {
      if (stop.shouldAbortTrain(members.map((id) => queue.readJob(root, id)))) current.controller.abort();
    } catch (error) {
      /* expected: the job file can be mid-rename for an instant, or the directory is being torn
         down under a test — a read error must never kill the interval that keeps this runner's
         lease alive, and the next tick reads again */
    }
  }, lease.LAND_HEARTBEAT_MS);
}

// The CURRENT target tip, the thing a `base_broken` job waits for. It is the target the
// committed policy names (the same loader `runJobInner` gates every job with), resolved fresh each
// drain iteration so the hold is decided on the tip as it is now, not as it was when the job was
// parked. A policy this process cannot read holds nothing (`null`) — `runJobInner` refuses such a job
// with the same error a moment later, and parking work forever on a comparison that failed open would
// be worse than running it.
function targetTipOf(ctx) {
  try {
    return revParseOrNull(ctx.cwd, branchRef(loadTargetLandingConfig(ctx.cwd).target));
  } catch (error) {
    /* REPORT: unreadable policy/target — no hold this iteration; the job itself surfaces the error */
    return null;
  }
}

// The batched runner lives in lib/landing/batch-runner.js and runs on this file's helpers.
batchRunner.configure({ runJob, progress, submitterWorkdir, gateSelectionTelemetry, sweepConflictPreviews, branchRef, delay, afterTrainLanded: require('../lib/landing/lkg').afterTrainLanded(syncCli.afterTrainLanded), fastPathApplies: batchRunner.fastPathApplies });

async function drain(ctx, record, opts = {}) {
  const token = record.token; let resume = null; const current = { jobId: null, jobIds: null, controller: null, trainBase: null };
  // The verifier's PASS is what makes the just-validated tip publishable (sync-cli.js#fencedPush).
  const verifierDeps = { afterValidated: syncCli.afterValidated, progress }; // The verifier's override reports through the loop's own progress stream (the `idle.line` twin)
  const timer = startHeartbeat(ctx.root, token, current); timer.unref();
  let processed = 0; let released = false; let verifierAnnounced = null; let codeRev = opts.codeRev || landingCodeRevision(mainWorktreeOf(ctx.cwd)); let handOff = false; // `opts.codeRev` is this process's OWN revision — re-asking main would stamp the code in memory with main's new one
  // This run's landing-code revision and the verifier it may be waiting on.
  const settle = drainSettle.createDrainSettle({ startRev: codeRev, ctx, root: ctx.root, progress, appendMetric: queue.appendMetric, verifierInFlight: mergeFirst.verifierInFlight });
  try {
    // Preview the queue this runner inherited, before it takes the first job.
    sweepOnRunnerStart(ctx);
    mergeFirst.bootstrapFence(ctx); // A box with no fence starts at origin/<target>, once per runner start
    // ONCE per run, settle the store's `blocked` jobs whose tip the target
    // already contains. Bounded (200 per call) and never a verdict; a runner started on a store full of
    // target-move residue converges it here rather than paying a probe per train.
    await batchRunner.sweepBlockedContained(ctx);
    for (;;) {
      const held = lease.read(ctx.root);
      if (!held || held.token !== token) {
        progress('lease lost; stopping the runner');
        break;
      }
      await refreshTrustFromCtm(); const targetTip = targetTipOf(ctx); // One trust re-read per tick, BEFORE any policy is consulted, so a repo trusted mid-run is gated — and its held job released by the take below — on the next tick
      // One verifier, newest tip only — STARTED here, never awaited here, so
      // admissions are not blocked by it. It is bounded to one run per tip per process, and
      // the run in flight is awaited on the way out (below).
      mergeFirst.verifierTick(ctx, token, verifierDeps);
      // A hold stops the runner from STARTING a train — one already gating is never
      // interrupted, which is why this sits before the take. Sync jobs are exempt unless --include-sync.
      const holdNow = hold.pendingHold(ctx.root, targetTip);
      if (holdNow) { progress(hold.holdLine(holdNow)); break; }
      // ONE observation per loop iteration (the take fields + the stop).
      const take = settle.observe(landingCodeRevision(mainWorktreeOf(ctx.cwd)));
      // A runner that has OBSERVED main's landing code move
      // hands off right here — BEFORE it draws a batch (`chooseWindow` + `takeNextBatch`) or starts a
      // train. A train started after this observation runs 1–3 h, and the successor this handoff spawns
      // spends exactly that long waiting on its claim (`train-async.js#gateBusy`), which is the whole
      // cost this avoids: the successor is meant to serve the queue on the new code instead. The second
      // is a correctness rule and is never deferred, so this is the pre-existing exit statement, MOVED — not
      // a new condition: the `--once` stop below still owns its own decision exactly as it did.
      if (take.stop) { progress(take.line); handOff = true; break; }
      const window = await batchRunner.chooseWindow(ctx, targetTip);
      const members = queue.takeNextBatch(ctx.root, {
        ...batchRunner.takeOptions(ctx), // proven first — `{}` when LAND_PROVEN_FIRST=0
        ...take.fields, // the revision that performed this take + the two waits
        targetTip,
        window,
        targetDirtyPaths: () => targetDirty.pathsOf(ctx.cwd),
        // The lease is released only when there is nothing left to WAIT for — a
        // job held on a dirty checkout, or a verifier run in flight, keeps the runner alive (below).
        onEmpty: () => {
          if (!batchRunner.idleWait(ctx.root)) released = lease.release(ctx.root, token);
        },
      });
      if (!members.length) {
        // The SAME stop decision as above, on the iteration where
        // the draw came back empty — an idle runner that has observed the code move hands off within one
        // loop instead of waiting the idle poll out and taking whatever arrives meanwhile.
        if (take.stop) { progress(take.line); handOff = true; break; }
        // A job whose gate PASSed and whose landing was refused by a
        // human's checkout is not stranded — the runner waits here, re-taking every poll, so the cached
        // PASS lands the job by itself the moment those paths are clean. No resubmit, no new gate.
        // So is a verifier run in flight — the runner keeps its LEASE and
        // keeps polling, so the next `land submit` sees a live runner instead of starting a second one.
        const idle = batchRunner.idleWait(ctx.root); // Also "a train is in flight" — the loop keeps its lease and keeps polling
        if (!idle) { if (opts.once || !queue.hasRepoTrustHolds(ctx.root)) break; await delay(targetDirty.pollMs()); continue; } // A queue whose only work waits for trust is not a reason to stop — the next tick releases it; `--once` still stops
        if (idle.kind === 'dirty') progress(`held: waiting ${Math.round(targetDirty.pollMs() / 1000)}s for the target checkout to be cleaned`);
        else if (idle.tip !== verifierAnnounced) { verifierAnnounced = idle.tip; progress(idle.line || `idle: waiting for the verifier on ${String(idle.tip).slice(0, 12)}; new jobs are taken as they arrive`); }
        await delay(targetDirty.pollMs(), idle.kind === 'train' ? batchRunner.trainSettled() : null); // a train in flight wakes the loop the moment it settles (a hold taken mid-gate then stops at once, not one poll later)
        continue;
      }
      current.jobId = members[0].id; current.trainBase = targetTip;
      current.jobIds = members.map((member) => member.id);
      // One controller per train (stop.shouldAbortTrain); jobIds reach the lease NOW for `land cancel`.
      try { lease.heartbeat(ctx.root, token, { jobId: current.jobId, jobIds: current.jobIds }); } catch (error) { /* expected: lease reaped/replaced — the drain loop re-checks the token before every job */ }
      current.controller = new AbortController();
      try {
        await batchRunner.trainTick(ctx, members, token, { signal: current.controller.signal, once: Boolean(opts.once) }); // Never awaited here; `LAND_TRAIN_ASYNC=0` awaits inside, and so does `--once`, which stops BELOW and would otherwise strand a proof-only train's requeued members
      } finally {
        current.controller = null;
        current.jobIds = batchRunner.trainJobIds(); current.jobId = current.jobIds ? current.jobIds[0] : null; // A train may still be gating — its members stay in the liveness record
        try { lease.heartbeat(ctx.root, token, { jobId: current.jobId, jobIds: current.jobIds }); } catch (error) { /* expected: lease reaped/replaced — nothing of this train's left to clear */ }
      }
      processed += members.length;
      // The train is settled — a verifier for the target's NEWEST tip is due. Started
      // here (not awaited) so the next train is never blocked by it, and so a `--once` pass still ends on
      // a verified tip.
      mergeFirst.verifierTick(ctx, token, verifierDeps);
      // `defer` (a `--once` pass waiting on our own verifier) only. The
      // handoff itself no longer sits here — it is decided the moment the take is observed
      // ABOVE, so a runner that must hand off never draws or starts anything on the way out.
      if (opts.once && !take.defer) break;
    }
  } finally {
    // The verifier is awaited on EVERY exit so `refs/landing/validated/<target>` is the tip
    // this runner admitted and no gate child is orphaned. Handoff fix: the
    // lease and the successor come FIRST, and this process's train keeps gating under its claim, so the
    // queue is served by the new code while the old ~1 h train finishes.
    const warmChild = require('../lib/landing/warm-child'); // No exit leaves a live warm child, hand-off included — the successor starts its own pass in the same land-warm-run worktree; the SIGTERM reaches the warm run AND the warm lint inside that child
    warmChild.abortWarmChild(); await warmChild.warmChildSettled();
    if (handOff) { require('../lib/landing/handoff-requeue').maybeRequeueStaleTrain(ctx, { trainBase: current.trainBase, targetTip: targetTipOf(ctx) }); // A train still gating on a base main has moved past is aborted and its members put back unharmed
      // No hand-off to a successor that cannot serve (probe + watch: lib/landing/successor-health.js) — a rejected successor must never leave the queue unserved.
      if (await settle.successorRejected()) { clearInterval(timer); return drain(ctx, claimRunner(ctx, null) || record, { ...opts, codeRev }); }
      // The lease goes FIRST (it is the successor's to take), the successor is spawned, and
      // only then is this process's own train awaited — it keeps gating, lease-free, under its claim
      // (`train-claim.js`), which is what lets the successor start work instead of waiting out the gate.
      clearInterval(timer); if (!released) lease.release(ctx.root, token);
      const launch = spawnRunner(ctx); resume = await require('../lib/landing/successor-health').successorGate(ctx, { progress }).watch(launch, token, () => claimRunner(ctx, null));
      await batchRunner.trainSettled(); await mergeFirst.verifierSettled();
    } else {
      clearInterval(timer); if (!released) lease.release(ctx.root, token); released = true; // The lease goes FIRST, as on a hand-off — the verifier/train keep running under their own claims (verifier-claim.js, train-claim.js), so an exit (an error included) never holds admission for a whole verifier run
      await mergeFirst.verifierSettled(); await batchRunner.trainSettled();
    }
  }
  return resume ? drain(ctx, resume, { ...opts, codeRev }) : processed; // The successor was rejected; the re-claimed lease serves on — same process, same code, same `codeRev`
}

// The gate's own timeout and the base-rerun diagnosis moved to `lib/landing/triage.js`:
// the batch runner needs the same diagnosis and its `land_base_red` rule, and this file sits at its
// file-size freeze. `triageFailedJob` keeps the signature this call site had.

// Anything unexpected still leaves the queue in a decidable state: the job is `failed` with the
// typed code recorded, never stuck in `in_progress` for a later runner to reap.
async function runJob(ctx, job, token, signal) {
  try {
    return await runJobInner(ctx, job, token, signal);
  } catch (error) {
    const code = typeof error.code === 'string' ? error.code : 'internal_error';
    progress(`job ${job.id}: ${code}: ${error.message}`);
    if (code === 'repo_not_trusted') return queue.holdOrFailRepoNotTrusted(ctx.root, job, error); // An untrusted repo is not a verdict about this job's code — HELD (never `failed`), and run by a later tick
    // An infrastructure fault (could not run) holds the job instead of failing it —
    // the start is refunded and the ONE code red for the fault is raised. The logic lives in
    // lib/landing/train-never-block.js (this file is size-frozen).
    const held = trainNeverBlock.holdInfra(ctx, job, error, { progress });
    if (held) return held;
    // The holds are spent: still not this member's failure, and the code red is already out.
    const reason = trainNeverBlock.trainNeverBlockEnabled() && trainNeverBlock.isInfraCode(code) ? 'infra_exhausted' : null;
    return queue.finishJob(ctx.root, job.id, {
      state: 'failed',
      reason,
      error: { code, message: error.message },
      timestamps: { ...job.timestamps, gated: queue.nowIso() },
    });
  }
}

async function runJobInner(ctx, job, token, signal) {
  const workdir = submitterWorkdir(ctx, job);
  // The policy this job is gated by is the `.ctm.json` COMMITTED AT THE TARGET, never the
  // submitter's working tree. Reading the branch's own file would let any branch weaken the gate it
  // is landed under (`gates: [{run: "echo ok"}]`) — a policy change has to land before it counts.
  let config = loadTargetLandingConfig(workdir);
  // A resolution of a CONFLICT is re-gated by the FAST gate instead of
  // `landing.gates`; a resolution of a GATE FAILURE keeps the full gate and falls through. The copy
  // replaces the whole `gates` array for the entire job, so every key derived from it —
  // `gatesHash(config.gates)` for the verdict cache and the proof record — is the fast gate's, and
  // never the commit gate's.
  if (job.kind === 'resolve' && job.gateLane === 'fast' && config.publish && config.publish.resolveFastGate) {
    config = { ...config, gates: [config.publish.resolveFastGate] };
  }
  const trainsRoot = train.trainsRoot(workdir, ctx.common).dir;
  const trainDir = train.trainDirFor(trainsRoot, job.id);
  // `landing/logs/` is not in state.js's SUBDIRS, so it is created here — before the first thing that
  // can append to it (the regenerate log, which happens before the gate ever runs).
  const logFile = path.join(queue.ensureLogsDir(ctx.root), `${job.id}.log`);
  const targetWorktree = train.targetWorktreeFor(workdir, config.target);
  const sourceDir = targetWorktree ? targetWorktree.path : workdir;
  const foreignCommits = [];
  let gateSeconds = null;
  // The gate's self-description, spread onto the
  // job record and onto this run's terminal metrics row. `null` means "no gate ran for this
  // transition" — an `unchanged` job is `mode: 'none'`, a verdict-cache hit is `mode: 'cached'`.
  // Reset at the top of every round so a later round can never inherit an earlier round's numbers.
  let gateTelemetry = null;
  let lastBuilt = null;
  // Where the enforced policy came from — recorded so `land inspect` can say why a job was gated by
  // rules its own branch does not contain.
  queue.updateJob(ctx.root, job.id, { policySource: config.policySource });

  // Re-read this job's stop request off disk. Either kind is a stop: `kind:'cancel'` never
  // lands, and `kind:'preempt'` (written by `urgent`) sends the job back to the queue — unless
  // the work is already done, which is the window handled at checkpoint 3 and 4 below.
  const pendingStop = () => {
    const fresh = queue.readJob(ctx.root, job.id);
    return (fresh && fresh.stopRequest) || null;
  };
  // The cancel transition. `finishJob` re-reads the job under the mutex and spreads the patch
  // so the base/tree/train already recorded for this run survive.
  const finishCanceled = (request) => {
    progress(`job ${job.id}: stopped before the target moved`);
    return queue.finishJob(ctx.root, job.id, {
      state: 'canceled',
      reason: 'stopped',
      canceledBy: request.by,
      stopRequest: null,
      timestamps: { ...job.timestamps, canceled: queue.nowIso() },
    }, { gateSeconds, gate: gateTelemetry });
  };
  // For a PREEMPT: the job is not terminal — it goes back to the queue and the runner's
  // next `takeNextJob` takes the urgent job, which sorts at the head. A cancel keeps winning over
  // everything, at every checkpoint.
  const stopBeforeLanding = (request) => {
    if (request.kind === 'cancel') return finishCanceled(request);
    if (request.kind === 'requeue') return queue.requeueRequested(ctx.root, job.id); // Same attempt, start refunded, never cleared after a PASS
    progress(`job ${job.id}: preempted by ${request.forJob}; back to the queue`); return queue.requeuePreempted(ctx.root, job.id);
  };

  for (let round = 1; round <= train.MAX_ROUNDS; round += 1) {
    gateTelemetry = null;
    const fresh = queue.readJob(ctx.root, job.id);
    if (!fresh) return null;
    // Checkpoint 1: a job a dead runner left `canceled` directly is honoured as before...
    if (fresh.state === 'canceled') {
      progress(`job ${job.id}: canceled before round ${round}`);
      return fresh;
    }
    // ... and the round start is also where a stop request that arrived between jobs is seen.
    const requestAtRoundStart = pendingStop();
    if (requestAtRoundStart) return stopBeforeLanding(requestAtRoundStart);

    let built = train.buildTrain(workdir, config.target, job);
    lastBuilt = built;
    progress(`job ${job.id} round ${round}/${train.MAX_ROUNDS}: ${built.kind} on ${built.base.slice(0, 12)}`);

    // Checkpoint 2, first half: the train has been built — a cancel that arrived while it was
    // built stops the job before it can land (`unchanged`) or be acted on (`conflict`).
    const requestAfterBuild = pendingStop();
    if (requestAfterBuild) return stopBeforeLanding(requestAfterBuild);

    if (built.kind === 'unchanged') {
      // No gate ran at all — the train is empty. `mode: 'none'` says exactly that, so a
      // metrics reader never has to infer "no gate" from a missing field.
      const noneGate = {
        mode: 'none', planBase: null, selected: null, executed: null, cached: null,
        missReasons: null, fallbackReason: null, intersection: null,
      };
      const unchanged = queue.finishJob(ctx.root, job.id, {
        state: 'landed',
        reason: 'unchanged',
        base: built.base,
        tree: built.tree,
        train: built.train,
        verdict: null,
        gate: noneGate,
        timestamps: { ...job.timestamps, landed: queue.nowIso() },
      }, { gateSeconds, gate: noneGate });
      // The target did not move, but a job finishing is still a change to the queue's state —
      // and the sweep is idempotent (a job whose preview did not change is not written at all).
      sweepConflictPreviews(ctx, workdir, config);
      return unchanged;
    }

    if (built.kind === 'conflict') {
      const entries = train.matchingRegenerateEntries(config, built.conflicts);
      // The verdict a singleton conflict reaches when no regeneration entry owns it — a
      // lane job is HELD `conflict` at its position, a `kind: 'sync'` publish job keeps terminal
      // `blocked`. The body lives in `lib/landing/queue-holds.js` (this function is size-budgeted).
      if (!entries) return queue.conflictVerdict(ctx, job, { built, gateSeconds, gate: gateTelemetry, progress });
      try {
        built = await train.regenerateTrain({
          cwd: workdir, dir: trainDir, job, base: built.base, conflicts: built.conflicts, entries, log: logFile, signal,
        });
      } catch (error) {
        // Checkpoint 2, second half: a `stopped` error from a regenerate entry is a STOP, not
        // a failure — the entry was killed because this job's abort signal fired. Anything else (a
        // real regenerate failure) is rethrown and becomes the job's failure.
        if (error && error.code === 'stopped') {
          const requestDuringRegenerate = pendingStop();
          if (requestDuringRegenerate) return stopBeforeLanding(requestDuringRegenerate);
        }
        throw error;
      }
      lastBuilt = built;
      progress(`job ${job.id}: regenerated ${built.regenerated.join(', ')}`);
    }

    // The refresh pass. Unlike regenerate this is not limited to a conflict — a
    // tree-derived pin (the closure policy's `sourceBindings` digests) is stale the moment EITHER
    // side touches a bound source, which is exactly the "one side changed server.js" case that never
    // produces a textual conflict. The post-refresh tree is what the gate sees, what
    // `readCachedVerdict` keys on, what `job.tree` records and what the CAS fast-forwards.
    const refreshEntries = train.matchingRefreshEntries(config);
    if (built.kind === 'train' && refreshEntries.length) {
      try {
        built = await train.refreshTrain({
          cwd: workdir, dir: trainDir, job, built, entries: refreshEntries, log: logFile, signal,
        });
      } catch (error) {
        // Same stop checkpoint as the regenerate block above: a `stopped` entry is a stop, never a
        // failure; anything else (a real refresh failure) is rethrown and becomes the job's failure.
        if (error && error.code === 'stopped') {
          const requestDuringRefresh = pendingStop();
          if (requestDuringRefresh) return stopBeforeLanding(requestDuringRefresh);
        }
        throw error;
      }
      lastBuilt = built;
      if (built.refreshed.length) progress(`job ${job.id}: refreshed ${built.refreshed.join(', ')}`);
    }

    // Before the legacy tree-keyed cache, ask the PROOF store. A fast-forward
    // train (`built.train === job.tip`) is exactly what the author's own commit gate gated — the
    // hook records `<tree>.<planBaseTree>` for it — so a train whose whole chain is
    // proven lands with no gate run at all. When the target moved, `built.train` is a merge commit
    // the branch never proved, and the chain is not even consulted.
    let proven = null;
    if (built.train === job.tip) {
      const chain = proof.proofChain(workdir, ctx.root, {
        base: built.base, tip: job.tip, gatesHash: gatesHash(config.gates),
      });
      if (chain.ok) proven = chain;
    }
    // Only a PASS is reusable (`readCachedVerdict` refuses to replay a FAIL, so a flake is
    // retryable by resubmitting). A cached PASS skips the gate entirely. A PROVEN tree is stronger
    // than a cached one, so the legacy store is not consulted for it.
    const cached = proven ? null : gate.readCachedVerdict(ctx.root, built.tree, gatesHash(config.gates));
    let verdict;
    let reason = null;
    if (proven) {
      verdict = 'PASS';
      reason = null;
      gateSeconds = 0;
      gateTelemetry = {
        mode: 'proven', planBase: built.base, selected: null, executed: 0, cached: null,
        missReasons: null, fallbackReason: null, intersection: null,
      };
      progress(`job ${job.id}: verdict PROVEN (proof chain of ${proven.checked} commits)`);
    } else if (cached) {
      verdict = cached.verdict;
      reason = null;
      gateSeconds = cached.seconds;
      // A verdict-cache hit ran no gate for this job, so it reports the mode that says so.
      gateTelemetry = {
        mode: 'cached', planBase: null, selected: null, executed: null, cached: null,
        missReasons: null, fallbackReason: null, intersection: null,
      };
      progress(`job ${job.id}: verdict CACHED (${verdict})`);
      // A regenerate/refresh pass materialized the train worktree and only `gate.runGate`'s
      // finally removes it; a cached PASS never runs the gate, so the worktree is dropped here.
      if (fs.existsSync(trainDir)) progress(`job ${job.id}: train worktree ${JSON.stringify(train.removeTrainWorktree(workdir, trainDir))}`);
    } else {
      const result = await gate.runGate({
        cwd: workdir, dir: trainDir, config, job, built, token, root: ctx.root, logFile, sourceDir, signal,
        // A MERGE train (`built.train !== job.tip`) is measured for S
        // = sel(B→T) ∩ sel(P→T) while the gate still runs today's selection. A fast-forward train is
        // already proved or gated as today, so it asks for no measurement (null, not a no-op closure).
        onTrainReady: built.train === job.tip ? null : (dir) => mergeDelta.mergeDeltaSelection({
          trainDir: dir, root: ctx.root, base: built.base, tip: job.tip, gatesHash: gatesHash(config.gates), env: process.env,
        }),
      });
      verdict = result.verdict;
      reason = result.reason;
      gateSeconds = result.seconds;
      gateTelemetry = gateSelectionTelemetry(result.selection);
      // The shadow record rides on `gate.intersection`, and the full S goes to
      // `logs/<jobId>.merge-delta.json` (the job keeps its sha256 and the counters).
      if (result.shadow) {
        gateTelemetry = mergeDelta.recordIntersection(gateTelemetry, result.shadow, {
          root: ctx.root, jobId: job.id, verdict, logFile: result.logPath,
        });
      }
      progress(`job ${job.id}: gate ${verdict === null ? 'stopped' : verdict}${reason ? ` (${reason})` : ''} in ${result.seconds}s${result.shadow ? ` [merge-delta shadow ${result.shadow.mode}]` : ''}`);
      // The train's own PASS is a proof too, so the NEXT train built on this
      // tree (`proof(tree(B))`) — or a resubmit of it — needs no gate run. A
      // refusal (a FLAKY rerun, a dependency change) or an unwritable store is reported and never
      // changes this job's outcome: the gate already decided, and a proof is an optimization.
      //
      // The train's PASS goes through the SAME refusals the hook's PASS does — the runner is not
      // a more trustworthy witness than the author's own commit gate, and a green run that contains a
      // FLAKY rerun (or whose delta against the plan base touches a dependency manifest) is exactly
      // what must never become a proof.
      //
      // ONE term is the hook's alone: `no_pass` asks whether the log carries the gate's own terminal
      // line, and the runner does not need that witness — gate.js derives PASS from the gate's EXIT
      // STATUS (`gate.js:234`, `const verdict = reason ? 'FAIL' : 'PASS'`), so a repository whose
      // `gates[].run` is a plain script that prints no `[test-gate] VERDICT:` line is a legitimate
      // configuration, and honouring `no_pass` here would make the refusal unreachable for every such repo
      // (and for this repo's own queue fixtures, `tests-integration/fixtures/landing/gate-sentinel.sh`).
      // The refusals the runner CAN witness from the same log — a FLAKY rerun, a dependency-changing
      // delta — still apply.
      //
      // `result.logPath` is the job log, opened in APPEND mode and shared across the rounds of one
      // job, so it can also carry an earlier round's lines; that can only make the refusal MORE
      // conservative (a stale FLAKY line refuses a proof that would otherwise be recorded), never a
      // false proof. An unreadable log is a skip, not an error — the job has already landed.
      if (result.verdict === 'PASS') {
        try {
          const logText = fs.readFileSync(result.logPath, 'utf8');
          const refused = proof.proofRefusal(workdir, {
            planBase: built.base, tree: built.tree, logText,
          });
          const fatal = refused && refused !== 'no_pass' ? refused : null;
          if (fatal) {
            progress(`job ${job.id}: proof not recorded (${fatal})`);
          } else {
            proof.recordProof(ctx.root, {
              tree: built.tree,
              planBaseTree: revParse(workdir, `${built.base}^{tree}`),
              gatesHash: gatesHash(config.gates),
              verdict: 'PASS',
              source: 'train',
              commit: built.train,
              seconds: result.seconds,
              at: new Date().toISOString(),
              logPath: result.logPath,
              selection: result.selection,
            });
          }
        } catch (error) {
          progress(`job ${job.id}: proof not recorded (${error.code || 'error'}: ${error.message})`);
        }
      }
    }
    const jobVerdict = proven ? 'PROVEN' : (cached ? 'CACHED' : verdict);
    const jobGateLog = cached ? (cached.logPath || null) : logFile;

    queue.updateJob(ctx.root, job.id, {
      base: built.base,
      tree: built.tree,
      train: built.train,
      verdict: jobVerdict,
      gateLog: jobGateLog,
      gate: gateTelemetry,
      timestamps: { ...job.timestamps, gated: queue.nowIso() },
    });

    // Checkpoint 3: the gate has returned and its result is on the job record. A cancel that
    // arrived while it ran stops the job here — the target is never moved — and a stopped gate
    // (verdict null, reason gate_stopped) is not a verdict to act on. Only a PREEMPT is moot after a
    // PASS (the work is done): a cancel and a `requeue` (the operator asked for it) stop.
    const requestAfterGate = pendingStop();
    if (requestAfterGate) {
      if (requestAfterGate.kind !== 'preempt' || verdict !== 'PASS') return stopBeforeLanding(requestAfterGate);
      queue.updateJob(ctx.root, job.id, { stopRequest: null });
    }

    // Set only by the `land_base_red` decision inside the FAIL branch
    // below — the files main is red on, the diagnosis the landed record carries, and the gate plus
    // rerun seconds. All three are null/unchanged on every other path, so the PASS landing is
    // byte-for-byte what it was.
    let landBaseRed = null;
    let triageRecord = null;
    let gateSecondsTotal = gateSeconds;

    if (verdict !== 'PASS') {
      // A stopped gate with no cancel request behind it must still be decidable — it is a
      // failure of this run (the job never landed), never a PASS.
      if (reason === 'gate_stopped') {
        progress(`job ${job.id}: gate stopped with no cancel request`);
        return queue.finishJob(ctx.root, job.id, {
          state: 'failed',
          reason: 'gate_stopped',
          verdict: jobVerdict,
          base: built.base,
          tree: built.tree,
          train: built.train,
          gateLog: jobGateLog,
          timestamps: { ...job.timestamps, gated: queue.nowIso() },
        }, { gateSeconds, gate: gateTelemetry });
      }
      const held = reason === 'gate_inconclusive' && queue.holdInconclusive(ctx.root, job, { gateLog: jobGateLog }, { gateSeconds }, progress);
      if (held) return held; // Rc 3 = host INCONCLUSIVE, held and retried (lib/landing/queue.js holdInconclusive)
      const infraHeld = reason === 'gate_spawn_failed' && trainNeverBlock.holdInfra(ctx, job, { code: reason, message: 'the gate could not be spawned' }, { progress });
      if (infraHeld) return infraHeld; // A gate that never ran judged no member
      // Tier A, computed per job and never by running a second gate.
      const overlap = train.overlapWithTarget(workdir, built.base, job.tip);
      const trainOnly = built.train !== job.tip && overlap.length > 0;
      const failures = ['gate_timeout', 'gate_dirtied_tree', 'gate_inconclusive'];
      const finalReason = failures.includes(reason) ? reason : (trainOnly ? 'train_only' : 'gate_failed');
      // Diagnose on base before reporting — a `base_broken` job is left queued (it is
      // main that is red, not this branch) and only every other outcome is a failure of this run.
      const diagnosis = await triageFailedJob(ctx, {
        config, job, cached, reason: finalReason, jobVerdict, built, logFile: jobGateLog, workdir, signal, gateSeconds,
      });
      const failureReason = triage.reasonAfterTriage(diagnosis, finalReason);
      if (diagnosis.requeued) return queue.readJob(ctx.root, job.id);
      // Every failing file also fails on base and no phase was
      // cut, so this train adds no failure to a main that is already red. It LANDS — through the same
      // CAS a PASS uses, below — with no proof and no PASS verdict, its members marked `landed_base_red`
      // and one main-red record per file. `requeueBaseBroken` (today's park-until-main-moves) stays for
      // the paths that reach `action: 'today'`, i.e. this flag off.
      if (diagnosis.landBaseRed) {
        landBaseRed = diagnosis.baseRed;
        triageRecord = diagnosis.triage;
        gateSecondsTotal = diagnosis.gateSeconds;
        progress(`job ${job.id}: every failing file fails on base too and no phase was cut — landing base-red`);
      } else {
        progress(`job ${job.id}: failed (${failureReason})`);
        return queue.finishJob(ctx.root, job.id, {
          state: 'failed',
          reason: failureReason,
          verdict: jobVerdict,
          base: built.base,
          tree: built.tree,
          train: built.train,
          overlapWithTarget: overlap,
          gateLog: jobGateLog,
          triage: diagnosis.triage,
          timestamps: { ...job.timestamps, gated: queue.nowIso() },
        }, { gateSeconds: diagnosis.gateSeconds, gate: gateTelemetry });
      }
    }

    // Test hook: hold the runner here for LAND_TEST_PAUSE_BEFORE_LAND_MS so a stop request can
    // be written inside the window (between checkpoint 3 and the land). Inert when unset.
    const pauseBeforeLand = intFlag('LAND_TEST_PAUSE_BEFORE_LAND_MS', 0);
    if (pauseBeforeLand > 0) await delay(pauseBeforeLand);

    // Checkpoint 4: the last read before the target moves. A cancel or a `requeue` that arrived
    // after checkpoint 3 stops the job here (the operator asked for the requeue). A preempt is moot
    // for the same reason as at checkpoint 3 — the work is done — so it is cleared and the job lands.
    const requestBeforeLand = pendingStop();
    if (requestBeforeLand) {
      if (requestBeforeLand.kind !== 'preempt') return stopBeforeLanding(requestBeforeLand);
      queue.updateJob(ctx.root, job.id, { stopRequest: null });
    }

    // Land the train the gate APPROVED, comparing against `built.base` — the commit this
    // train was built on — never against a freshly re-read tip. A re-read is a check-then-act gap:
    // a commit landing in between would be silently dropped when the swap moved the target to a
    // train that no longer contains it. `cas_lost` is that race, and it is handled exactly like a
    // target that moved before the gate started: record the foreign commits and retrain, which
    // counts toward MAX_ROUNDS.
    let landed;
    try {
      landed = train.landTrain(workdir, config.target, built.train, built.base, { env: { LAND_TOKEN: token } });
    } catch (error) {
      if (error && error.code === 'target_dirty') {
        return targetDirty.holdOrBlock(ctx, job, error, { jobVerdict, built, jobGateLog, gateTelemetry, gateSeconds }, progress); // Hold with the PASS
      }
      if (error && error.code === 'cas_lost') {
        const moved = error.current || revParseOrNull(workdir, branchRef(config.target));
        foreignCommits.push(...train.commitsBetween(workdir, built.base, moved));
        // Persisted, not just held in memory: a retrain that then SUCCEEDS has to keep saying which
        // commits landed under it, or the record of the race disappears the moment the job lands.
        queue.updateJob(ctx.root, job.id, { foreignCommits: [...foreignCommits] });
        progress(`job ${job.id}: target moved to ${String(moved).slice(0, 12)} (cas_lost); retraining`);
        continue;
      }
      throw error;
    }

    progress(`job ${job.id}: landed ${String(built.train).slice(0, 12)} via ${landed.via}${landBaseRed ? ' (base-red: main is already failing these)' : ''}`);
    if (landBaseRed) {
      // The debt goes ON THE RECORD — one main-red file per base-red file — and the job
      // lands with the FAIL verdict and the reason that says why, so `land status`, the metrics reader
      // and the next operator all see a red main rather than a green landing (the failure is not
      // swallowed, only moved from "your branch" to "main").
      triage.recordMainRedFiles(ctx.root, { files: landBaseRed, base: built.base, jobId: job.id, firstSeen: queue.nowIso() });
      queue.recordLandBaseRed(ctx.root, {
        jobId: job.id, baseRed: landBaseRed, gateSeconds: gateSecondsTotal, gate: gateTelemetry,
      });
      const baseRedJob = queue.finishJob(ctx.root, job.id, {
        state: 'landed',
        reason: 'landed_base_red',
        verdict: 'FAIL',
        base: built.base,
        tree: built.tree,
        train: built.train,
        landedVia: landed.via,
        baseRed: landBaseRed,
        gateLog: jobGateLog,
        triage: triageRecord,
        gate: gateTelemetry,
        timestamps: { ...job.timestamps, landed: queue.nowIso() },
      }, { gateSeconds: gateSecondsTotal, gate: gateTelemetry });
      sweepConflictPreviews(ctx, workdir, config);
      return baseRedJob;
    }
    // Closure: a PASS gate proves the main-red identities its log names PASS are green again
    // (the rule lives in lib/landing/triage.js, so nothing here reads the log).
    await triage.closeMainRedOnPass(ctx.root, { logPath: jobGateLog, closedBy: job.id });
    const landedJob = queue.finishJob(ctx.root, job.id, {
      state: 'landed',
      reason: null,
      verdict: jobVerdict,
      base: built.base,
      tree: built.tree,
      train: built.train,
      landedVia: landed.via,
      gateLog: jobGateLog,
      gate: gateTelemetry,
      timestamps: { ...job.timestamps, landed: queue.nowIso() },
    }, { gateSeconds, gate: gateTelemetry });
    // The target just moved, so every job still waiting is re-checked against the new
    // tip BEFORE this runner takes the next one — the waiting session is told "merge main now" while
    // it waits rather than discovering the conflict when its turn comes.
    sweepConflictPreviews(ctx, workdir, config);
    return landedJob;
  }

  progress(`job ${job.id}: the target moved on every round — blocked target_moving`);
  return queue.finishJob(ctx.root, job.id, {
    state: 'blocked',
    reason: 'target_moving',
    foreignCommits,
    base: lastBuilt ? lastBuilt.base : null,
    tree: lastBuilt ? lastBuilt.tree : null,
    train: lastBuilt ? lastBuilt.train : null,
    gate: gateTelemetry,
  }, { gateSeconds, gate: gateTelemetry });
}

// A waiter settles on a TERMINAL state OR on a HOLD: a held job keeps `queued` and its
// position, and nothing more happens to it until its OWN submitter acts — so a terminal-only wait
// blocks WAIT_TIMEOUT_MS (4 h) on a job that is already settled for the waiter. The predicate and the
// sentence both live in `queue-holds.js` (`isSettledForWaiter` / `waiterLine`). The waiter's exit code
// is `exitCodeForState` below: 0 landed, 1 failed/blocked/canceled, 3 parked, 2 else.
async function waitForTerminal(root, id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = queue.readJob(root, id);
    if (queue.isSettledForWaiter(job)) return job;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await delay(Math.min(POLL_MS, remaining));
  }
}

function exitCodeForState(jobState) {
  if (jobState === 'landed') return 0;
  if (jobState === 'failed' || jobState === 'blocked' || jobState === 'canceled') return 1;
  return jobState === 'parked_conflict' ? 3 : 2;
}

// --- verbs -------------------------------------------------------------------------------------

// The one place a priority level and its reason are validated, shared by
// `land submit` and `land priority`. The message names the FLAG, because the caller is a human or an
// agent reading a usage error (exit 2), and the level is the only thing the queue module refuses.
function parsePriorityLevel(rawPriority, rawReason) {
  const level = rawPriority === undefined || rawPriority === null || rawPriority === '' ? 'normal' : String(rawPriority);
  if (!queue.PRIORITIES.includes(level)) throw usageError('--priority must be one of normal, high, urgent');
  const reason = rawReason === undefined || rawReason === null ? '' : String(rawReason);
  // High and urgent are a request for someone else's attention, so they carry the reason for it.
  if (level !== 'normal' && !reason.trim()) throw usageError('--reason is required for high and urgent');
  if (reason.length > queue.PRIORITY_REASON_MAX) throw usageError(`--reason is at most ${queue.PRIORITY_REASON_MAX} characters`);
  return { level, reason: reason || null };
}

// Who asked. A loopback CLI has no identity to check (there is no owner check, matching
// `land cancel`), so the audit trail records the session, the pid and the directory it ran from.
function priorityBy(cwd) {
  return { session: strFlag('CTM_SESSION_ID') || null, pid: process.pid, cwd };
}

// `[high]` / `[urgent]` after the state, and nothing for `normal` (the common case stays
// as narrow as it was).
function priorityTag(level) {
  return level && level !== 'normal' ? ` [${level}]` : '';
}

// The batch ceiling the ETA's train count is capped by — the same `landing.batch.max` the
// runner's window uses. A config that did not load reads as the default ceiling (never as "no batch").
function batchMaxOf(config) {
  return config && config.batch ? config.batch.max : DEFAULT_BATCH_MAX;
}

async function cmdSubmit(opts, cwd) {
  // Validated before anything touches the repository: a bad level or a missing reason is a usage
  // error whether or not the caller is even standing in a git worktree.
  const { level, reason } = parsePriorityLevel(opts.values.priority, opts.values.reason);
  const by = priorityBy(cwd);
  const ctx = context(cwd);
  // Gates are resolved from the TARGET's committed policy, never the submitter's working
  // tree — a branch cannot weaken the gate that decides whether it lands.
  const config = loadTargetLandingConfig(cwd);
  const branch = opts.values.branch || currentBranch(cwd);
  const tip = submit.assertCommitsPastTarget({ cwd, config, branch, tip: revParse(cwd, branchRef(branch)) }); // A branch with no commit past the target is refused before any job exists

  const unmerged = unmergedPaths(cwd);
  if (unmerged.length) throw landingError('unmerged_paths', `${cwd} has unmerged paths: ${unmerged.join(', ')}`, { paths: unmerged });
  const dirty = dirtyTrackedPaths(cwd);
  if (dirty.length) progress(`warning: ${dirty.length} modified tracked file(s) in ${cwd}; the job lands the committed tip, not the working tree`);
  const admitted = await require('../lib/landing/publication-hold-cli').assertNotPublicationHeld({ cwd, branch, config }); // publication hold: a held program lane cannot publish through this queue
  queue.reapDeadRunner(ctx.root);

  // The CTM session is read through `lib/env-flags.js` (the one flag reader), never raw. On a mirror with no CTM_SESSION_ID, `resolveCallerSession` names an outside-CTM caller and asks this box's CTM to verify it.
  const { session, callerLead } = await forward.resolveCallerSession({ config, cwd, session: strFlag('CTM_SESSION_ID') || null });
  let job = queue.activeJobFor(ctx.root, branch, tip);
  // An already-active job for this branch@tip is re-prioritized rather than duplicated — the
  // same call an agent already makes is the bump verb. WITHOUT `--priority` the existing level is
  // kept, so a plain re-submit can never silently demote a bumped job.
  let preempt = null;
  // The session's own job on this branch, and what this submit did to it. `already`
  // is the same-tip path; `retipped` is the requeue (the queued job now carries the new tip); `chained`
  // is the queue-behind (the job was already running, so a NEW job queues right behind it).
  let already = false;
  let retipped = null;
  let chainedAfter = null;
  if (job) {
    already = true;
    progress(`job ${job.id} already ${job.state} for ${branch}@${tip.slice(0, 12)}`);
    if (opts.values.priority !== undefined) {
      const updated = queue.setPriority(ctx.root, job.id, { priority: level, reason, by, via: 'submit' });
      job = updated.job;
      preempt = updated.preempt;
    }
  } else {
    // The session's own ACTIVE job on this branch, whatever tip it currently
    // carries — a newer tip either re-tips it (still queued) or chains a new job behind it (already
    // running); a rewritten branch is refused. One implementation in `lib/landing/submit.js`.
    const r = submit.resolveOwnJob({ ctx, config, cwd, branch, tip, session, opts, level, reason, by, publicationAdmission: admitted && admitted.admission, program: admitted && admitted.program });
    job = r.job;
    retipped = r.retipped;
    chainedAfter = r.chainedAfter;
    preempt = r.preempt;
  }

  // A branch whose NEWEST job is `parked_conflict` is being RESUMED, not started
  // over — the new job carries `resumes`, the parked record `resumedBy`. A no-op elsewhere.
  const resumes = queue.resumeParkedBranch(ctx.root, { branch, jobId: job.id });

  // On a MIRROR this job is not landed here — it is forwarded to the integrator
  // (bundle + proofs), recorded locally as `forwarded`; `null` on the integrator (pre-Track-B path).
  const forwarded = await forward.maybeForward({ ctx, config, cwd, job, branch, tip, session, callerLead, opts });
  if (forwarded !== null) return forwarded;

  // A submit must return in well under a second even when the gate takes 40 minutes, so it
  // never drains in the foreground. If a runner is already live this process is just a producer
  // (`runner: 'other'`); otherwise it starts a DETACHED `land run` child — on demand, never an idle
  // daemon — which claims the lease, drains the queue and exits when the queue is empty.
  const holder = lease.read(ctx.root);
  const live = holder && !lease.isDead(holder) ? holder : null;
  let runner;
  let runnerPid;
  if (live) {
    runner = 'other';
    runnerPid = live.pid;
  } else {
    runner = 'self';
    const started = spawnRunner(ctx);
    runnerPid = started ? started.pid : null;
  }
  if (runnerPid !== null) queue.updateJob(ctx.root, job.id, { runnerPid });

  const position = queue.positionOf(ctx.root, job.id);
  // Every successful submit states the next step, so an agent that ends its turn has
  // nothing to remember and no reason to hold a bounded wait. Three shapes, by what this submit did.
  let nextStep;
  if (already) nextStep = `Job ${job.id} is already ${job.state} for this tip.`;
  else if (chainedAfter) nextStep = `Job ${job.id} runs after job ${chainedAfter}. Claude Code sessions are woken when it finishes.`;
  else nextStep = `Job ${job.id} is queued at position ${position}. A newer commit on this branch can be submitted the same way; it joins this job. Claude Code sessions are woken when it finishes.`;
  // The ETA is counted in TRAINS, so the payload gains `eta_p90_s` and
  // `trains_ahead` beside the p50 `eta_s`.
  const etaFor = eta.etaReader(ctx.root, { batchMax: batchMaxOf(config) });
  const payload = {
    contract: CONTRACT,
    jobId: job.id,
    position,
    queued: queue.readQueue(ctx.root).order.length,
    runner,
    ...etaFor(job.id),
    // The level this job now HOLDS — read back off the job, never the parsed flag, so a plain
    // re-submit (no `--priority`) of an already-bumped job reports `high`, not the `normal` default
    // (`priorityOf`). `preempt` is null unless this submit asked for `urgent`, and then it is
    // the outcome — `'requested'` having really written the running job's stop request.
    priority: queue.priorityOf(job),
    preempt,
    next_step: nextStep,
    // The tip this submit superseded, or the running job this one queues behind.
    // Both absent for a fresh submit, so the payload is byte-identical to what it was before.
    ...(retipped ? { retipped } : {}),
    ...(chainedAfter ? { chainedAfter } : {}),
    // The parked job this submit resumes (absent for every other submit).
    ...(resumes ? { resumes } : {}),
  };

  if (opts.flags.has('wait')) {
    // `--wait` waits for the job's terminal state — or for a HOLD: a held job is settled
    // for the waiter even though it is not terminal, and the payload carries the hold and the notice
    // CTM will deliver. The work itself happens in the runner child started above (or in whoever
    // already held the lease).
    const final = await waitForTerminal(ctx.root, job.id, WAIT_TIMEOUT_MS);
    if (!final) {
      emitJsonOrLine(opts, { ...payload, state: 'queued', reason: null, verdict: null }, `job ${job.id} did not reach a terminal state within ${WAIT_TIMEOUT_S}s`);
      return 75;
    }
    emitJsonOrLine(
      opts,
      { ...payload, position: null, state: final.state, reason: final.reason, verdict: final.verdict, hold: final.hold || null, attention: final.attention || null },
      queue.waiterLine(job.id, final),
    );
    return queue.isHeld(final) ? 1 : exitCodeForState(final.state);
  }

  // The human output states the next step on stderr, so stdout's last line stays the receipt.
  if (!opts.flags.has('json')) progress(nextStep);
  emitJsonOrLine(
    opts,
    payload,
    `job ${job.id} queued at position ${position} of ${payload.queued}${priorityTag(payload.priority)} (runner: ${runner})`
      + `${payload.eta_s === null ? '' : `, eta ~${payload.eta_s}s`}`
      + preemptSuffix(preempt, preemptTargetOf(ctx.root, job.id)),
  );
  return 0;
}

function preemptTargetOf(root, urgentJobId) {
  for (const queuedId of queue.readQueue(root).order) {
    if (queuedId === urgentJobId) continue;
    const job = queue.readJob(root, queuedId);
    if (job && job.state === 'in_progress') return job.id;
  }
  return null;
}

// `land priority <jobId> normal|high|urgent [--reason <text>] [--json]`: bump (or drop) any
// ACTIVE job. It never touches the job's state — only its rank and its audit trail — so a job that
// is gating keeps gating and a queued job keeps its place in line at its new level.
function cmdPriority(opts, cwd) {
  const ctx = context(cwd);
  const id = opts.positionals[0];
  const rawLevel = opts.positionals[1];
  if (!id || !rawLevel) throw usageError('land priority <jobId> normal|high|urgent [--reason <text>] [--json]');
  const { level, reason } = parsePriorityLevel(rawLevel, opts.values.reason);
  const result = queue.setPriority(ctx.root, id, { priority: level, reason, by: priorityBy(cwd), via: 'priority' });
  const total = queue.readQueue(ctx.root).order.length;
  if (opts.flags.has('json')) {
    emitJson({
      contract: CONTRACT,
      jobId: result.job.id,
      priority: level,
      changed: result.changed,
      position: result.position,
      preempt: result.preempt,
    });
    return 0;
  }
  if (!result.changed) {
    emitLine(`job ${id} already ${level}`);
    return 0;
  }
  const history = Array.isArray(result.job.priorityHistory) ? result.job.priorityHistory : [];
  const previous = history.length ? history[history.length - 1].from : 'normal';
  emitLine(
    `job ${id} priority ${level} (was ${previous}), position ${result.position} of ${total}`
      + preemptSuffix(result.preempt, preemptTargetOf(ctx.root, id)),
  );
  return 0;
}

// The runner: MAIN's `land.js` (`runnerScriptFor`) started unref'd so the submitter exits
// immediately; the runner claims the lease itself (a racing runner simply finds one and exits),
// which keeps "exactly one runner" true without the submitter holding a lock across a 40-minute
// gate. Its START CWD is main's worktree too (`mainWorktreeOf`): the runner outlives the session
// that started it, so a linked worktree removed while it drains makes every later policy read throw
// ENOENT and the auto-publish/restart are silently skipped.
//
// This file resolves the three things the runner needs — main's worktree, MAIN's script
// (`runnerScriptFor`) and `landing/logs/runner-<ts>.log` — and delegates the launch itself to
// lib/landing/runner-launch.js, which owns both launch shapes (the transient systemd scope that
// outlives a CTM restart, and the legacy detached child) and the no-fallback failure rules.
function spawnRunner(ctx) {
  const dir = queue.ensureLogsDir(ctx.root); const main = mainWorktreeOf(ctx.cwd);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(dir, `runner-${stamp}-${process.pid}.log`);
  return runnerLaunch.launchRunner({
    cwd: main,
    script: runnerScriptFor(main, __filename),
    logPath,
    nodePath: process.execPath,
    env: childEnv(),
    progress,
  });
}

function emitJsonOrLine(opts, payload, human) {
  if (opts.flags.has('json')) emitJson(payload);
  else emitLine(human);
}

// Claim the lease, with one extra attempt when the first loss was a dead holder: `lease.claim`
// reaps a dead holder internally, so a second call is the "the path is free now" case rather than
// a spin.
function claimRunner(ctx, jobId) {
  const first = lease.claim(ctx.root, { jobId });
  if (first) return first;
  const holder = lease.read(ctx.root);
  if (!holder || lease.isDead(holder)) return lease.claim(ctx.root, { jobId });
  return null;
}

async function cmdRun(opts, cwd) {
  // Only the integrator runs the queue — a mirror refuses here, BEFORE it
  // claims the lease, so it can never move `refs/heads/main` by landing or push origin.
  forward.requireIntegrator(cwd);
  // As `spawnRunner`: main's worktree for policy and MAIN's land.js for code (another copy re-execs main's, waits).
  const main = mainWorktreeOf(cwd); const self = runnerScriptFor(main, __filename, { refreshGuard: true });
  if (fs.realpathSync(self) !== fs.realpathSync(__filename)) return spawnSync(process.execPath, [self, ...process.argv.slice(2)], { cwd: main, env: childEnv(), stdio: 'inherit' }).status ?? 1; // realpaths: main's own copy never re-execs
  const ctx = context(main);
  queue.reapDeadRunner(ctx.root);
  const record = claimRunner(ctx, null);
  if (!record) {
    const holder = lease.read(ctx.root);
    progress(`another runner holds the lease${holder ? ` (pid ${holder.pid})` : ''}`);
    return 0;
  }
  const processed = await drain(ctx, record, { once: opts.flags.has('once') });
  progress(processed ? `drained ${processed} job(s)` : await require('../lib/landing/publication-hold-status').emptyDrawLine(ctx));
  return 0;
}

// The CTM-internal half of an owner-directed merge — CTM has already checked the owner's
// words and written the attested receipt; this runs it. There is deliberately no `--owner-directed`
// here: that front door attests and then spawns exactly this command. Exit codes: 0 merged ·
// 1 refused (typed) · 2 usage · 3 conflict, with the conflicting files on the payload.
async function cmdMerge(opts, cwd) {
  // Front door: CTM attests the owner's words, writes the receipt, and runs --receipt.
  if (opts.flags.has('owner-directed')) {
    if (!opts.values.quote) throw usageError('land merge --owner-directed --quote "<the merge directive>" [--branch <ref>] [--json]');
    const door = await require('../lib/landing/owner-merge-client').cmdOwnerMergeFrontDoor({ quote: opts.values.quote, branch: opts.values.branch || null });
    emitJsonOrLine(opts, door.payload, ownerMerge.summaryLine(door.payload));
    return door.exitCode;
  }
  const receiptId = opts.values.receipt;
  if (!receiptId) throw usageError('land merge --owner-directed --quote "<the merge directive>" | land merge --receipt <receiptId> [--json]');
  const result = await ownerMerge.runOwnerMerge({ cwd, receiptId });
  emitJsonOrLine(opts, result.payload, ownerMerge.summaryLine(result.payload));
  return result.exitCode;
}

// The deferred post-merge check, run by its own durable job (never by `land merge`). Exit 0
// on pass, 1 on a FAIL or an unstartable gate — the receipt keeps the verdict either way.
async function cmdMergeCheck(opts, cwd) {
  const receiptId = opts.positionals[0];
  if (!receiptId) throw usageError('land merge-check <receiptId> [--json]');
  const result = await ownerMerge.runMergeCheck({ cwd, receiptId });
  emitJsonOrLine(opts, result.payload, ownerMerge.summaryLine(result.payload));
  return result.exitCode;
}

async function cmdStatus(opts, cwd) {
  const dir = opts.values.repo ? path.resolve(opts.values.repo) : cwd;
  const ctx = context(dir);
  let config = null;
  let configError = null;
  try {
    config = loadLandingConfig(dir);
  } catch (error) {
    configError = { code: typeof error.code === 'string' ? error.code : 'unexpected', message: error.message };
  }
  // The sweep's cheap half runs here too, so a reader that only ever looks at `land status`
  // still sees the store converge — bounded (200 per call) and only when the store actually holds a blocked job, so the
  // common case stays a pure read (it writes no verdict). `--read-only` skips it, and this verb's other writers below.
  if (!opts.flags.has('read-only') && config) {
    if (queue.listJobs(ctx.root).some((job) => job.state === 'blocked')) await batchRunner.sweepBlockedContained(ctx);
    await forward.syncCallerForwardedJobs({ ctx, cwd: dir, config, sync: forward.syncForwardedOnce, warn: progress }); // A MIRROR syncs its caller's OWN forwarded jobs once, before this read (a sync fault is a warning, never a failed read)
  }
  const order = queue.readQueue(ctx.root).order;
  // The runnable/held split (`depth` stays `order.length` for every existing
  // reader) and the jobs that have LEFT the queue as parked. Both are pure reads of the store.
  const counts = queue.statusCounts(ctx.root); const unaccounted = accountingCli.unaccountedStatus(ctx.root); // The census the runner recorded, as `land status` renders it — a READ of `<root>/accounting.json`, never a second classification, and never windowed or capped
  // ONE reader for the whole listing — it reads the queue, the jobs, the window
  // and the metrics once, and every row's ETA is arithmetic over that one snapshot. The ETA stays
  // `null` (never a guess) until ETA_SAMPLES TRAINS have landed.
  const etaFor = eta.etaReader(ctx.root, { batchMax: batchMaxOf(config) });
  // Active jobs plus the last 24 h of non-retired terminal jobs, capped at 50 —
  // NOT the newest 50 of any state, which would let a store carrying retired/settled residue grow
  // past the host's result cap. The selector is pure
  // (`queue-read-models.statusJobs`); this line is its only caller.
  const jobs = queue.statusJobs(queue.listJobs(ctx.root)).map((job) => {
    const index = order.indexOf(job.id);
    const position = index === -1 ? null : index + 1;
    // The hold record and the notice it raised ride the row, so
    // `land status --json` answers "why is this job not running, and what must its session do?".
    return {
      ...queue.jobSummary(job), position,
      hold: job.hold === undefined ? queue.remoteHoldDetail(job) : job.hold,
      attention: job.attention === undefined ? null : job.attention,
      ...etaFor(job.id),
    };
  });
  const radarSummary = opts.flags.has('read-only') ? null : statusRadar(dir, configError, opts.values['radar-for']); // The radar cache is a write; `--read-only` computes none
  // [] when nothing has ever landed base-red (async: the directory read is off the main thread).
  const mainRedRecords = await queue.listMainRed(ctx.root);
  const holdRecord = hold.readHold(ctx.root); const intakeInfo = require('../lib/landing/intake').readIntake(dir, { record: !opts.flags.has('read-only') }); const intakeSuppressed = intakeInfo.closed ? require('../lib/landing/intake').suppressedRows(ctx.root).filter((row) => !intakeInfo.since || !row.at || row.at >= intakeInfo.since) : []; // The active hold, or null; the queue-intake switch (`--read-only` never records it); the automatic writes held back while closed
  // The origin half of the status — ahead/behind against the LOCAL tracking ref (no
  // fetch: `land status` stays a read verb) plus the last sync verdict from `landing/sync-state.json`.
  const origin = syncCli.statusOrigin(dir, ctx.common, config);
  // The last 10 owner-directed merges — the receipt IS the audit record
  // so it is shown where people already look. `main_red_after_owner_merge` is the one deferred-check
  // verdict this verb surfaces: the newest receipt's gate FAILED and the target still stands on the
  // commit that merge produced (a later landing has moved it, and then the line is stale).
  const ownerMerges = ownerMerge.listReceipts(ctx.common, { limit: 10 });
  const newestOwnerMerge = ownerMerges.length > 0 ? ownerMerges[0] : null;
  const targetTip = config ? revParseOrNull(dir, branchRef(config.target)) : null;
  const mainRedAfterOwnerMerge = Boolean(
    newestOwnerMerge
      && newestOwnerMerge.check
      && newestOwnerMerge.check.state === 'fail'
      && typeof newestOwnerMerge.to === 'string'
      && targetTip === newestOwnerMerge.to,
  );
  const fence = config ? mergeFirst.statusReport({ workdir: dir, root: ctx.root, config }) : null; // The fence (`null` when merge-first is off)
  // The never-block loop's own state, read only when merge-first is on (its actions are the
  // ones merge-first takes); `null` there, so a repo without it gains exactly one `null` field.
  const neverBlock = fence ? await require('../lib/landing/never-block-status').readNeverBlockSummary(ctx.root, { target: config.target }) : null;
  const payload = {
    contract: CONTRACT,
    repo: ctx.common,
    target: config ? config.target : null,
    origin,
    validated: fence ? fence.payload : null,
    neverBlock,
    // `depth` is unchanged (`order.length`) and `runnable` is what actually runs; the
    // parked jobs are listed beside it because they are no longer IN the order at all.
    queue: { depth: order.length, runnable: counts.runnable, held: counts.held, order, publicationHeld: await require('../lib/landing/publication-hold-status').publicationHeldSummary(ctx) },
    parked: queue.parkedRows(ctx.root), unaccounted: unaccounted.rows, accounting: unaccounted.accounting, // `unaccounted[]` is a side list BESIDE `jobs[]` — the census's own rows, each with `severity` and `ageMs`, never windowed and never capped; `accounting` is the count block a reader attributes it to
    runner: stats.runnerStatus(queue.runnerSummary(ctx.root), { commandOf: lease.processCommand, mainDir: mainWorktreeOf(cwd), selfFile: __filename }), // + script/expectedScript/stale; false when `ps` is unreadable
    jobs,
    // The day's refusal count (the `land status` line, and a field for the CTM probe).
    refusedToday: queue.refusalsToday(ctx.root),
    // Main's recorded debt — `main-red/<sha256(file)>.json` per base-red file
    // written by every `landed_base_red` promotion. The rendered line is the one `land status` prints.
    mainRed: mainRedRecords,
    mainRedLine: queue.mainRedLine(mainRedRecords),
    // Purely additive — a repo with no hold prints what it did before this change.
    hold: holdRecord, ...(intakeInfo.closed ? { intake: { ...intakeInfo, suppressed: intakeSuppressed.length, suppressedRequests: [...new Set(intakeSuppressed.map((row) => row.fixRequest).filter(Boolean))] } } : {}), // The intake switch rides the JSON only while closed (an open queue's payload is byte-identical to before); `suppressed`/`suppressedRequests` are the automatic writes held back
    // [] for a repository that has never been owner-merged, so its JSON is byte-identical
    // to what it was before this change.
    ownerMerges,
    main_red_after_owner_merge: mainRedAfterOwnerMerge,
    config: configError
      ? { ok: false, error: configError }
      : { ok: true, gatesSource: config.gatesSource, gates: config.gates.map((entry) => entry.name) },
    // Present only for `--radar-for` (the CTM probe). Plain `status` is the queue alone —
    // the repo-wide radar is `land conflicts`.
    radar: radarSummary ? radarSummary.payload : null,
    // Local commits that never reached origin; null when there is nothing to measure.
    stranded: opts.flags.has('read-only') ? null : stranded.strandedSummary({ workdir: dir, root: ctx.root, target: config ? config.target : 'main', remote: config && config.publish ? config.publish.remote : 'origin' }), // The first-seen ledger is a write; `--read-only` leaves it alone (null, not [] — it was never read)
  };
  if (opts.flags.has('json')) {
    emitJson(payload);
    return 0;
  }
  emitLine(`repo: ${payload.repo}`);
  emitLine(`target: ${payload.target === null ? '(unresolved)' : payload.target}`);
  // The number a reader acts on is the RUNNABLE one — a job held for its own
  // submitter is not waiting for a runner. Always printed, like `refused today:`.
  emitLine(`queue: ${payload.queue.runnable} runnable of ${payload.queue.depth} job(s)`);
  emitLine(`held: ${payload.queue.held}`);
  for (const line of [...queue.parkedLines(ctx.root), ...accountingCli.unaccountedLines(unaccounted), ...require('../lib/landing/publication-hold-status').publicationHeldLines(payload.queue.publicationHeld), ...require('../lib/landing/intake').statusLines(intakeInfo, { root: ctx.root })]) emitLine(line); // `unaccounted: N structural (oldest Xd), M residual` + one line per structural row, the shape the parked line above already prints; `intake: closed (since …)` + the allow globs and the suppressed auto-writes, `[]` when open
  for (const job of jobs) {
    // The level rides on the row for a bumped job; a normal row is byte-identical to
    // what it printed before this change.
    // A job whose gate explained itself says so — `gate <mode> <executed>/<selected>`.
    // A non-empty preview says "this job will not merge as it stands" — merge the target
    // into the branch. A job parked on a broken base is `queued` on disk but waits for MAIN
    // to move, and the state cell says so; every other row is byte-identical to before this change.
    // Also names an INCONCLUSIVE hold; `holdTag` adds `HELD:<reason>`.
    const stateCell = queue.stateCell(job);
    emitLine(`  ${job.position === null ? '-' : job.position} ${job.id} ${stateCell}${queue.holdTag(job)}${priorityTag(job.priority)} ${job.branch} ${job.title}${gateTag(job.gate)}${batchTag(job.batch)}${conflictSuffix(job.conflictPreview)}${require('../lib/landing/warm').warmSuffix(job.warm)}`);
  }
  emitLine(stats.runnerLine(payload.runner)); // `runner: pid …` unchanged; a stale script prints STALE
  // The back-pressure the queue could never see before this change. Always
  // printed (0 when none), so the line is a metric and not a hint.
  emitLine(`refused today: ${payload.refusedToday}`);
  // What main is ALREADY red on, as recorded by the `landed_base_red`
  // promotions. Printed only when the ledger is non-empty, so a repository that has never landed a
  // base-red train prints exactly what it did before this change.
  if (payload.mainRedLine) emitLine(payload.mainRedLine);
  // One line per receipt, newest first, printed only when this repository has one — the same
  // "additive, never a new line for a repo that never used the feature" rule as mainRedLine.
  for (const receipt of ownerMerges) emitLine(ownerMerge.statusLine(receipt));
  if (mainRedAfterOwnerMerge) emitLine('main is RED after an owner-directed merge — fix main before landing anything else');
  if (holdRecord) emitLine(hold.statusLine(holdRecord));
  // Only printed when the repository opted in — an unconfigured repo's status stays byte-identical
  // to what it printed before this change.
  const originLine = syncCli.originStatusLine(config, origin);
  if (originLine) emitLine(originLine);
  if (fence) for (const line of fence.lines) emitLine(line); // Validated + culprits
  if (neverBlock) for (const line of [require('../lib/landing/fence-status').neverBlockLine(neverBlock), ...require('../lib/landing/never-block-status').deferredLines(neverBlock)]) emitLine(line); // The never-block line FIRST and one line per DEFERRED red after it — `deferredLines` is `[]` for a repo that never deferred, so nothing is added there. Written as ONE line on purpose: bin/land.js is frozen at 2069 lines (lint/file-size-freeze.json)
  if (radarSummary) emitLine(radarSummary.line);
  return payload.runner && payload.runner.stale ? 3 : 0; // Stale runner is the verb's verdict; `--json` keeps 0 (above)
}

// `land status` prints `gate <mode> <executed>/<selected>` for a job that carries the
// gate's self-description, and nothing at all for one that does not (every job written before this
// change, and every gate that never ran). Null numbers print as `?`, never as 0.
// The batch suffix on a member's row — ` [batch b-… 3/5]`. A job with
// no `batch` (every job written before this change, and every singleton under a window of one) prints
// nothing at all, so its row stays byte-identical to today's.
function batchTag(batch) {
  if (!batch || typeof batch !== 'object' || typeof batch.id !== 'string') return '';
  const total = Array.isArray(batch.members) ? batch.members.length : null;
  const index = Number.isInteger(batch.index) ? batch.index + 1 : null;
  if (total === null || index === null) return ` [batch ${batch.id}]`;
  return ` [batch ${batch.id} ${index}/${total}]`;
}

function gateTag(gate) {
  if (!gate || typeof gate !== 'object' || !gate.mode) return '';
  const value = (number) => (typeof number === 'number' && Number.isFinite(number) ? String(number) : '?');
  return ` gate ${gate.mode} ${value(gate.executed)}/${value(gate.selected)}`;
}

// `land status` without `--radar-for` has no radar (null): even a cache-only sweep has to list and
// dirty-probe every worktree, a cost that can dominate a plain `land status` on a large repo just to
// print one line `land conflicts` already gives. A repository whose target is missing (or whose
// policy is unreadable) has no radar either — the summary then says so instead of pretending L0.
//
// `--radar-for a,b` is the CTM probe's variant. It runs a FULL sweep
// restricted to the listed branches, so each pair among them and each against the target is
// actually computed, and the payload carries `pairs` (per-branch detail the view joins to sessions)
// and `branches` (which worktrees were in scope) beside the usual summary. Un-listed worktrees are
// filtered out before any dirty probe (radar.scopeBranches), so they are never snapshotted.
function statusRadar(dir, configError, radarFor) {
  if (radarFor === undefined) return null;
  const onlyBranches = parseBranchList(radarFor);
  const unavailable = (code) => ({
    payload: { max: null, atLeastL2: null, unknown: null, pairs: [], branches: [] },
    line: `radar: unavailable (${code})`,
  });
  if (configError) return unavailable(configError.code);
  let config;
  try {
    config = loadTargetLandingConfig(dir);
  } catch (error) {
    return unavailable(typeof error.code === 'string' ? error.code : 'unexpected');
  }
  // The sweep is the only step here that can still refuse (a target branch that does not exist, a
  // worktree list git will not print). `land status` is the READ verb: the queue, runner and job
  // listing are all still true when the radar cannot be computed, so a radar refusal degrades the
  // radar field and never fails the verb. (It also keeps the CTM probe total: a session's chip must
  // not go dark because the repository's target branch has not been created yet.)
  let sweep;
  try {
    sweep = radar.sweep(dir, { config, onlyBranches });
  } catch (error) {
    return unavailable(typeof error.code === 'string' ? error.code : 'unexpected');
  }
  const summary = radar.summarize(sweep.pairs);
  return {
    payload: {
      ...summary,
      pairs: sweep.pairs,
      branches: sweep.branches.map((entry) => ({ branch: entry.branch, tip: entry.tip, dirty: entry.dirty })),
    },
    line: `radar: max ${summary.max} · ${summary.atLeastL2} pairs ≥ L2 · ${summary.unknown} unknown (scope: ${onlyBranches.join(', ') || '(none)'})`,
  };
}

// `--radar-for a,b` / `--radar-for a`. An empty value is an empty restriction (see radar.sweep),
// which is what a caller with no branches to name deserves: no pairs, no snapshots.
function parseBranchList(raw) {
  const names = String(raw).split(',').map((name) => name.trim()).filter(Boolean);
  return [...new Set(names)];
}

async function cmdWait(opts, cwd) {
  const ctx = context(cwd);
  const id = opts.positionals[0];
  if (!id) throw usageError('land wait <jobId> [--timeout-s <seconds>]');
  let timeoutMs = WAIT_TIMEOUT_MS;
  if (opts.values['timeout-s'] !== undefined) {
    const seconds = Number(opts.values['timeout-s']);
    if (!Number.isFinite(seconds) || seconds <= 0) throw usageError('--timeout-s must be a positive number of seconds');
    timeoutMs = Math.round(seconds * 1000);
  }
  // A HELD job is settled for the waiter too — `land wait` must not block for hours on a
  // job whose next move belongs to its own submitter.
  // A FORWARDED job's state lives on the integrator, so this polls that box through the same
  // transport (the local state still wins); `null` for every other job. A MIRROR's outside-CTM caller names itself.
  const forwarded = await forward.waitIfForwarded(opts, ctx, id, timeoutMs, await forward.followCallerDeps({ ctx, cwd, id }));
  if (forwarded !== null) return forwarded;
  const existing = queue.jobOrThrow(ctx.root, id);
  const final = queue.isSettledForWaiter(existing) ? existing : await waitForTerminal(ctx.root, id, timeoutMs);
  if (!final) {
    emitLine(`job ${id} still ${queue.readJob(ctx.root, id).state} after ${Math.round(timeoutMs / 1000)}s`);
    return 75;
  }
  emitLine(queue.waiterLine(id, final));
  return queue.isHeld(final) ? 1 : exitCodeForState(final.state);
}

function cmdInspect(opts, cwd) {
  const ctx = context(opts.values.repo ? path.resolve(opts.values.repo) : cwd);
  const id = opts.positionals[0];
  if (!id) throw usageError('land inspect <jobId>');
  const job = queue.jobOrThrow(ctx.root, id);
  emitJson({
    contract: CONTRACT,
    job,
    // The same object the job carries, hoisted so a reader does not have to know
    // where the runner keeps it.
    gate: job.gate === undefined ? null : job.gate,
    gateLog: job.gateLog || null,
    gateLogExists: Boolean(job.gateLog && fs.existsSync(job.gateLog)),
    verdictFile: job.tree ? gate.verdictFile(ctx.root, job.tree) : null,
    trainDirHint: job.id,
  });
  return 0;
}

// `land record-proof` — the one thing the pre-commit hook calls after a green gate:
// today the hook checks the PASS and throws it away). It resolves the policy exactly as the runner
// does (`loadTargetLandingConfig`, the `.ctm.json` committed AT the target) and computes the gates
// hash with the same call the gate itself was run under (`config.gatesHash(config.gates)`, the
// identical expression `lib/landing/gate.js` `runGate` evaluates), so a proof the hook wrote is
// readable by the runner verbatim — a mismatch on either half is a cache miss, never a wrong hit.
//
// Exit 3 and no write for every refusal: a log that is not a PASS, a log carrying a runner's FLAKY
// evidence, a diff against the plan base that touches a dependency manifest, or a repository with no
// landing config at the target. It never fails the commit — the hook ignores a non-zero exit and
// prints one line. Exit 0 prints the proof path.
function cmdRecordProof(opts, cwd) {
  const refuse = (reason) => {
    proof.recordRefusalFor(cwd, { reason, commit: opts.values.commit, tree: opts.values.tree, planBaseTree: opts.values['plan-base'] === undefined ? null : revParseOrNull(cwd, `${opts.values['plan-base']}^{tree}`) }); // One durable row, best effort (no repository ⇒ no row, still exit 3)
    if (opts.flags.has('json')) emitJson({ contract: CONTRACT, ok: false, error: { code: reason } });
    else process.stderr.write(`[land] record-proof: refused (${reason})\n`);
    return 3;
  };
  const { tree, log } = opts.values;
  const planBase = opts.values['plan-base'];
  if (!tree || !planBase || !log) {
    throw usageError('land record-proof --tree <oid> --plan-base <rev> --log <path> --seconds <n> [--selection <json-file>] [--commit <sha>] [--json]');
  }
  const seconds = opts.values.seconds === undefined ? 0 : Number(opts.values.seconds);
  if (!Number.isFinite(seconds)) throw usageError('--seconds must be a number');
  let config;
  try {
    config = loadTargetLandingConfig(cwd);
  } catch (error) {
    /* expected: no landing config at the target (or no repository at all) is a REFUSAL by design
       — the exit code and the one-line message ARE the disposition */
    return refuse(typeof error.code === 'string' ? error.code : 'config_unreadable');
  }
  let planBaseTree;
  try {
    planBaseTree = revParse(cwd, `${planBase}^{tree}`);
  } catch (error) {
    /* expected: an unresolvable --plan-base is a refusal, not a crash — nothing can be keyed
       without the parent's tree */
    return refuse('plan_base_unresolved');
  }
  let logText;
  try {
    logText = fs.readFileSync(log, 'utf8');
  } catch (error) {
    /* expected: an unreadable gate log cannot be shown to be a PASS, so it is refused rather than
       guessed at */
    return refuse('log_unreadable');
  }
  const refused = proof.proofRefusal(cwd, { planBase, tree, logText });
  if (refused) return refuse(refused);
  let selection = null;
  if (opts.values.selection !== undefined) {
    try {
      selection = JSON.parse(fs.readFileSync(opts.values.selection, 'utf8'));
    } catch (error) {
      /* expected: a gate that wrote no --selection-out file, or a torn one, reads as "unknown" —
         the proof still records the PASS rather than refusing over a missing extra */
      selection = null;
    }
  }
  const file = proof.recordProof(context(cwd).root, {
    tree,
    planBaseTree,
    gatesHash: gatesHash(config.gates),
    verdict: 'PASS',
    source: 'commit',
    commit: opts.values.commit === undefined ? null : opts.values.commit,
    seconds,
    at: new Date().toISOString(),
    logPath: path.resolve(cwd, log),
    selection,
  });
  if (opts.flags.has('json')) emitJson({ contract: CONTRACT, ok: true, proof: file });
  else emitLine(file);
  return 0;
}

// `land report merge-delta` is the instrument — it aggregates the shadow records
// the runner already wrote onto every merge train's `gate.intersection` (n trains, n per mode, the
// median |S|/|sel(B→T)| and the count of failed trains with a failing test outside S). It reads the
// job records and nothing else, so it works on a repo whose runner is not running. The aggregation
// itself lives in lib/landing/merge-delta.js, beside the measurement it reports on.
function cmdReport(opts, cwd) {
  const topic = opts.positionals[0];
  if (topic !== 'merge-delta') throw usageError('land report merge-delta [--json]');
  const report = mergeDelta.mergeDeltaReport(context(cwd).root);
  if (opts.flags.has('json')) emitJson({ contract: CONTRACT, ...report });
  else for (const line of mergeDelta.reportLines(report)) emitLine(line);
  return 0;
}

// A job that is not running is finished directly (only the runner writes in-progress
// transitions, and there is no runner). For an `in_progress` job the runner is the only writer, so
// this verb ASKS it to stop and then waits for the runner to settle the job.
//
// A runner from an older `land.js` has no `stop` capability, so it would keep going and, on a
// PASS, overwrite the `canceled` state with `landed`. Writing a state that runner will clobber is
// worse than refusing: the refusal names the pid and says what to do about it.
async function cmdCancel(opts, cwd) {
  const ctx = context(cwd);
  const id = opts.positionals[0];
  if (!id) throw usageError('land cancel <jobId> [--force]');
  const job = queue.jobOrThrow(ctx.root, id);
  // `blocked` IS terminal, and this verb is the operator's one recorded
  // way to retire it — a transition, never a delete, and never a verdict. `landed`, `failed` and
  // `canceled` keep refusing with `job_terminal` exactly as before.
  if (job.state === 'blocked') {
    const next = queue.retireJob(ctx.root, id, { kind: 'operator', actor: priorityBy(ctx.cwd), cwd: ctx.top, targetTip: accountingCli.targetTipOf(ctx.top) }); // The target tip is resolved HERE and `retireJob` runs the prober outside the queue mutex, then writes the one record inside it (lib/landing/provenance.js)
    emitLine(`job ${id} ${next.state}`);
    return 0;
  }
  if (queue.TERMINAL_STATES.includes(job.state)) throw landingError('job_terminal', `job ${id} is already ${job.state}`, { jobId: id, state: job.state });
  // A member of a running train is a WITHDRAW — no `--force`; the refusal below
  // protects a caller's own singleton gate, which no one else is gated by.
  if (job.state === 'in_progress' && !opts.flags.has('force') && !stop.isBatchMemberInFlight(job, lease.read(ctx.root))) throw landingError('job_in_progress', `job ${id} is in_progress; rerun with --force to cancel a running job`, { jobId: id });
  const record = job.state === 'in_progress' ? lease.read(ctx.root) : null;
  // No lease or a dead lease means no runner is working this job — finish it directly, which
  // is exactly today's path and is now correct.
  if (job.state !== 'in_progress' || !record || lease.isDead(record)) {
    const next = queue.finishJob(ctx.root, id, {
      state: 'canceled',
      reason: null, ...proof.landedAsPatch(job, { cwd: ctx.top, targetTip: accountingCli.targetTipOf(ctx.top) }), // The destination pointer, from the SAME prober the retire path uses, resolved here before `finishJob` takes the hold; `{}` when nothing is proven
      canceledBy: { pid: process.pid, cwd: process.cwd(), at: queue.nowIso() },
      timestamps: { ...job.timestamps, canceled: queue.nowIso() },
    });
    emitLine(`job ${id} ${next.state}`);
    return 0;
  }
  if (!lease.hasCap(record, 'stop')) {
    throw landingError(
      'runner_cannot_stop',
      `runner pid ${record.pid} predates the stop primitive; it would land job ${id} anyway — wait for it, or stop that runner`,
      { jobId: id, pid: record.pid },
    );
  }
  return await requestStopAndWait(ctx, id, record);
}

// The OPERATOR's door out of a hold — beside the submitter's
// re-tip and the sweep's `target_moved`. A hold is never auto-cancelled, so
// this is how the owner says "stop waiting on that session": the job is runnable again in place.
function cmdRelease(opts, cwd) {
  const ctx = context(cwd);
  const id = opts.positionals[0];
  if (!id) throw usageError('land release <jobId> [--json]');
  const job = queue.jobOrThrow(ctx.root, id);
  if (!queue.isHeld(job)) {
    // The same `land: error: <code>: <message>` line every other refusal prints, at the same exit code
    // a usage error uses (2): the REQUEST cannot be honoured, the repository is not broken.
    process.stderr.write(`land: error: job_not_held: job ${id} is not held\n`);
    return 2;
  }
  const released = queue.releaseHold(ctx.root, id, { how: 'owner' });
  if (opts.flags.has('json')) emitJson({ contract: CONTRACT, ok: true, jobId: id, state: released.state, released: true });
  else emitLine(`job ${id} released (owner); it continues at its position`);
  return 0;
}

// Write the stop request under the mutex, then poll the job until the runner settles it. The
// runner's heartbeat (10 s) plus the SIGKILL grace (10 s) bound how long the request can take to
// land; a runner that has not settled by `CANCEL_WAIT_MS` is reported (exit 75), never waited on.
async function requestStopAndWait(ctx, id, record) {
  queue.requestStop(ctx.root, id, { kind: 'cancel', by: priorityBy(ctx.cwd), reason: null });
  const deadline = Date.now() + CANCEL_WAIT_MS;
  for (;;) {
    const job = queue.readJob(ctx.root, id);
    if (job && queue.TERMINAL_STATES.includes(job.state)) {
      if (job.state === 'canceled') {
        // A withdrawn member's line says what happened to the train's other members.
        const members = job.batch && Array.isArray(job.batch.members) ? job.batch.members : [];
        if (members.length >= 2) emitLine(`job ${id} withdrawn from batch ${job.batch.id}; ${members.length - 1} other member(s) requeued`);
        else emitLine(`job ${id} canceled`);
        return 0;
      }
      // The gate PASSed before the request was read: the job landed, and that is the truth.
      emitLine(`job ${id} ${job.state} (the cancel arrived after the gate)`);
      return 1;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(CANCEL_POLL_MS, remaining));
  }
  emitLine(`cancel requested; runner pid ${record.pid} will stop job ${id} within ~20 s`);
  return 75;
}

// --- the radar verbs --------------------------------------------------------

// `land conflicts`: the advisory radar. Exit 0 whatever the levels — a conflict here is
// information, not a refusal; `land submit` is what decides, and it decides on the gate.
function cmdConflicts(opts, cwd) {
  const config = loadTargetLandingConfig(cwd);
  const result = radar.sweep(cwd, { config, withBranch: opts.values.with });
  if (opts.flags.has('json')) {
    emitJson(result);
    return 0;
  }
  const shown = result.pairs.filter((pair) => radar.levelRank(pair.level) >= radar.levelRank('L1'));
  shown.sort(comparePairs);
  for (const pair of shown) emitLine(formatPair(pair));
  emitLine(`radar: ${shown.length} pairs, max ${radar.summarize(result.pairs).max}`);
  return 0;
}

function comparePairs(left, right) {
  const byLevel = radar.levelRank(right.level) - radar.levelRank(left.level);
  if (byLevel !== 0) return byLevel;
  const byA = left.a.localeCompare(right.a);
  return byA !== 0 ? byA : left.b.localeCompare(right.b);
}

// `L3 feat/a × main  conflicts: x.js (ledger)` — the level, the pair, then what was found.
function formatPair(pair) {
  const head = `${pair.level} ${pair.a} × ${pair.b}`;
  if (pair.conflicts.length) return `${head}  conflicts: ${pair.conflicts.join(', ')}${pair.ledger ? ' (ledger)' : ''}`;
  const tags = [];
  if (pair.registry) tags.push('registry');
  if (pair.claims.length) tags.push(`claims: ${pair.claims.map((claim) => claim.session).join(', ')}`);
  return `${head}  files: ${pair.files.join(', ')}${tags.length ? ` (${tags.join('; ')})` : ''}`;
}

// The session is the claim's identity: a claim file is per session, so a session id that could name
// a path is refused rather than sanitized (a rewritten id would be someone else's claim).
function claimSession(opts) {
  const raw = opts.values.session || strFlag('CTM_SESSION_ID') || '';
  const session = String(raw).trim();
  if (!session) {
    throw landingError('session_required', 'no session: pass --session <id> or set CTM_SESSION_ID', {});
  }
  if (session === '.' || session === '..' || session.includes('/') || session.includes('\\')) {
    throw landingError('session_invalid', `session id ${JSON.stringify(session)} is not a usable claim name`, { session });
  }
  return session;
}

function claimFile(ctx, session) {
  return path.join(ctx.root, 'claims', `${session}.json`);
}

// Claim paths are recorded REPOSITORY-ROOT relative, because that is what the radar compares them
// against (`git diff --name-only` is root-relative). A path typed from a subdirectory is prefixed with
// that directory's `git rev-parse --show-prefix`, so `land claim lib/x.js` in `pkg/` stores
// `pkg/lib/x.js` and matches. A path that climbs out of the repository (`..`) is refused rather than
// stored as text the radar can never match. A leading `/` is treated as "from the repository root"
// (the prefix is still applied), which is what a reader of the path expects.
function claimPaths(cwd, rawPaths) {
  const res = runGitRaw(cwd, ['rev-parse', '--show-prefix']);
  if (res.status !== 0) {
    throw landingError('git_failed', `cannot resolve the repository prefix in ${cwd}`, { cwd, stderr: res.stderr });
  }
  const prefix = res.stdout.trim();
  return rawPaths.map((raw) => {
    // A leading `/` names a path from the repository root; anything else is relative to cwd.
    const text = String(raw);
    const rooted = text.startsWith('/');
    const normalized = path.posix.normalize(path.posix.join(rooted ? '' : prefix, text.replace(/^\/+/, '')));
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) throw landingError('claim_path_invalid', `claim path ${JSON.stringify(raw)} is outside the repository`, { path: raw });
    return normalized;
  });
}

// `land claim <path>...`: a SOFT claim. It warns another session that its branch touches
// the same paths; it never blocks, never locks, and expires on its own.
function cmdClaim(opts, cwd) {
  const ctx = context(cwd);
  const session = claimSession(opts);
  const raw = opts.positionals.slice();
  if (!raw.length) throw usageError('land claim <path>... [--ttl-h 4] [--session <id>]');
  const paths = claimPaths(cwd, raw);
  const hours = opts.values['ttl-h'] === undefined ? radar.CLAIM_DEFAULT_TTL_HOURS : Number(opts.values['ttl-h']);
  if (!Number.isFinite(hours) || hours <= 0) throw usageError('--ttl-h must be a positive number of hours');
  const branch = currentBranch(cwd);
  const record = {
    contract: CONTRACT,
    session,
    branch,
    paths,
    until: new Date(Date.now() + hours * 3600 * 1000).toISOString(),
  };
  // One claim per session (the file is named for it): a second `land claim` replaces the first.
  writeJsonAtomic(claimFile(ctx, session), record);
  emitJsonOrLine(opts, record, `claim: ${session} on ${branch}: ${paths.join(', ')} until ${record.until}`);
  return 0;
}

// `land unclaim`: removes only the caller's own file. Nothing to remove is not an error — the
// caller asked for the claim to be gone, and it is.
function cmdUnclaim(opts, cwd) {
  const ctx = context(cwd);
  const session = claimSession(opts);
  const file = claimFile(ctx, session);
  // A claim written by another contract is still THIS session's file; it is removed either way, since
  // leaving it behind would keep warning others with text this build cannot read.
  const existed = fs.existsSync(file);
  if (existed) fs.rmSync(file, { force: true });
  emitJsonOrLine(opts, { contract: CONTRACT, session, removed: existed }, existed ? `unclaimed: ${session}` : `no claim for ${session}`);
  return 0;
}

// --- `land sync`, the sync-job half of the queue, and the
// four origin doctor checks. The bodies live in lib/landing/sync-cli.js — moved verbatim to keep this
// file under its frozen size ceiling. The module owns no process-level helper of its own: the ones
// below are handed over once, here, right after this file's own definitions.
syncCli.configure({
  progress, emitLine, emitJson, emitJsonOrLine, delay, context, branchRef, spawnRunner, readGuardState,
  CONTRACT, WAIT_TIMEOUT_MS, POLL_MS, replayAllPendingForwards: forward.replayAllPendingForwards,
});

// `land resolve`, the resolver's validate-and-submit verb (lib/landing/resolve-cli.js).
resolveCli.configure({ progress, emitJsonOrLine, context, branchRef, CONTRACT, WAIT_TIMEOUT_MS });
// `land verify` gets the same process-level helpers, nothing more.
verifyCli.configure({ progress, emitJsonOrLine, context, CONTRACT });

// (syncJobRecord / ensureRunner / finishSyncJob / afterTrainLanded moved to lib/landing/sync-cli.js.)

// --- `land doctor` and its four origin checks (hooks, guard, remote
// push-auth — the last a `--dry-run`, never a real push). Moved verbatim to lib/landing/sync-cli.js,
// which is where the push-auth probe now lives; this file keeps the target fence below.

// --- the reference-transaction target fence ---------------------------------------

// The installer itself — the legacy fence plus the v2 dispatch — lives in
// lib/landing/guard-install.js, moved there verbatim to keep this file under its frozen size ceiling
// (bin/land.js is at its freeze; changes here may only ever shrink it). `installGuard`/`readGuardState` keep
// their names and signatures, and `readGuardState` is the seam lib/landing/sync-cli.js#cmdDoctor is
// configured with, so doctor's `guard: present|foreign|missing` line is unchanged. Both are required
// at the top of this file, before syncCli.configure reads them.

// `land guard install`: the narrow installer tools/install-hooks.sh reuses. It reads the landing
// config (the target and nothing else) and touches only the hook — never `.ctm.json`, never the
// agent file, which is why install-hooks must not call `land init`.
function cmdGuard(opts, cwd) {
  const verb = opts.positionals[0];
  if (verb !== 'install') throw usageError('usage: land guard install');
  const ctx = context(cwd);
  const config = loadLandingConfig(cwd);
  const result = installGuard(ctx.common, config.target);
  emitLine(`guard: ${result.action} ${result.hook} (target refs/heads/${config.target})`);
  if (result.chained) emitLine(`guard: chained ${result.chained}`);
  return 0;
}

// --- init --------------------------------------------------------------------------------

function renderAgentRule(target) {
  let raw;
  try {
    raw = fs.readFileSync(AGENT_RULE_FILE, 'utf8');
  } catch (error) {
    throw landingError('agent_rule_missing', `cannot read ${AGENT_RULE_FILE}: ${error.message}`, { file: AGENT_RULE_FILE });
  }
  return raw.replace(/\n+$/, '').replace(/<target>/g, target);
}

function resolveAgentFile(top, requested) {
  if (requested !== undefined) {
    if (!AGENT_FILES.includes(requested)) throw usageError(`--agent-file must be one of ${AGENT_FILES.join(', ')}`);
    return path.join(top, requested);
  }
  for (const name of AGENT_FILES) {
    if (fs.existsSync(path.join(top, name))) return path.join(top, name);
  }
  return path.join(top, 'AGENTS.md');
}

// The marked block: everything between the markers is exactly the rule text. Rewriting the block in
// place is what makes a second `land init` byte-identical.
function writeMarkedBlock(file, rule) {
  const block = `${MARK_BEGIN}\n${rule}\n${MARK_END}`;
  let existing = '';
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch (error) {
    /* expected: the agent file does not exist yet — it is created below with the block as its only
       content */
    existing = '';
  }
  let next;
  if (MARK_RE.test(existing)) next = existing.replace(MARK_RE, block);
  else if (existing === '') next = `${block}\n`;
  else next = `${existing.replace(/\n+$/, '')}\n\n${block}\n`;
  if (next === existing) return false;
  fs.writeFileSync(file, next);
  return true;
}

// `.ctm.json#landing` is written only when it is absent: an existing `landing` object belongs to the
// repository, not to this command. Everything else in the file is preserved (2-space JSON).
function writeLandingConfig(file, landing) {
  let raw = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    /* expected: no .ctm.json in this repository yet — one is created below */
    raw = null;
  }
  let data = {};
  if (raw !== null) {
    try {
      data = JSON.parse(raw);
    } catch (error) {
      throw landingError('config_invalid', `${file} is not valid JSON: ${error.message}`, { file });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw landingError('config_invalid', `${file} must contain a JSON object`, { file });
  }
  if (data.landing !== undefined) return { file, written: false, created: false };
  const next = `${JSON.stringify({ ...data, landing }, null, 2)}\n`;
  fs.writeFileSync(file, next);
  return { file, written: true, created: raw === null };
}

function cmdInit(opts, cwd) {
  const top = toplevel(cwd);
  const target = resolveMainBranch(top);
  const guard = opts.flags.has('guard');
  const config = writeLandingConfig(path.join(top, '.ctm.json'), { target, mode: 'serial', guard });
  const agentFile = resolveAgentFile(top, opts.values['agent-file']);
  const wroteBlock = writeMarkedBlock(agentFile, renderAgentRule(target));
  emitLine(`config: ${config.file}${config.written ? ' written' : ' already configured (left untouched)'}`);
  emitLine(`agent rule: ${agentFile}${wroteBlock ? ' written' : ' already up to date'}`);
  if (guard) {
    // `--guard` installs the reference-transaction fence for the configured target. Same
    // installer as `land guard install`; the rest of init (config, agent file) is unchanged.
    const installed = installGuard(commonDir(top), target);
    emitLine(`guard: ${installed.action} ${installed.hook} (target refs/heads/${target})`);
    if (installed.chained) emitLine(`guard: chained ${installed.chained}`);
  } else {
    emitLine('guard: missing');
  }
  return 0;
}

// --- dispatch ------------------------------------------------------------------------------------

async function dispatch(argv) {
  const [verb, ...rest] = argv;
  if (!verb || verb === 'help' || verb === '--help' || verb === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return verb ? 0 : 2;
  }
  const spec = FLAG_SPECS[verb];
  if (!spec) throw usageError(`unknown command ${JSON.stringify(verb)}`);
  const opts = parseArgs(rest, spec);
  const cwd = process.cwd();
  switch (verb) {
    case 'init': return cmdInit(opts, cwd);
    case 'guard': return cmdGuard(opts, cwd);
    case 'submit': return await require('../lib/landing/submit-busy').withBusyRetry(() => cmdSubmit(opts, cwd), { progress }); // Retry a submit that lost the landing mutex (bounded backoff) before it can end `failed`; the body is idempotent per (branch, tip). Inline require keeps this size-frozen file at its freeze.
    case 'merge': return await cmdMerge(opts, cwd);
    case 'merge-check': return await cmdMergeCheck(opts, cwd);
    case 'run': return await cmdRun(opts, cwd);
    case 'verify': return await verifyCli.cmdVerify(opts, cwd);
    case 'import': return forward.cmdImport(opts, cwd);
    case 'hold': return hold.cmdHold(opts, cwd);
    case 'resume': return hold.cmdResume(opts, cwd);
    case 'priority': return cmdPriority(opts, cwd);
    case 'status': return await cmdStatus(opts, cwd);
    case 'account': return await accountingCli.cmdAccount(opts, cwd);
    case 'wait': return await cmdWait(opts, cwd);
    case 'inspect': return cmdInspect(opts, cwd);
    case 'cancel': return await cmdCancel(opts, cwd); case 'requeue': return require('../lib/landing/handoff-requeue').cmdRequeue(opts, context(cwd));
    case 'release': return cmdRelease(opts, cwd);
    case 'conflicts': return cmdConflicts(opts, cwd);
    case 'claim': return cmdClaim(opts, cwd);
    case 'unclaim': return cmdUnclaim(opts, cwd);
    case 'record-proof': return cmdRecordProof(opts, cwd);
    case 'report': return cmdReport(opts, cwd);
    // `--fleet` walks this machine's ordered repo list through the SAME verb, once per repo.
    case 'sync': return opts.flags.has('fleet') ? await syncCli.cmdFleetSync(opts, cwd) : await syncCli.cmdSync(opts, cwd);
    case 'resolve': return await resolveCli.cmdResolve(opts, cwd);
    case 'doctor': return syncCli.cmdDoctor(opts, cwd);
    // `land stats` is read-only (metrics in, a report out) and returns its own exit code —
    // 1 is the scorecard's FAIL, not the CLI's generic failure.
    case 'stats': return await stats.cmdStats(opts, cwd);
    // Read-only for the repository (it writes the tree-keyed LINT CACHE only) and it returns its
    // own exit code — 1 is the tree's FAIL and 3 an unfinished phase, never the CLI's generic failure.
    case 'lint': return await lintRecord.cmdLint(context(cwd), opts);
    case 'integrator': return require('../lib/landing/integrator-cli').cmdIntegrator(opts, cwd); case 'mirror': return await require('../lib/landing/mirror-cli').cmdMirror(opts, cwd); // The mirror-side repair verb (`land mirror init`)
    case 'fix-request': return await fixRequestCli.cmdFixRequest(opts, cwd); case 'hold-ledger': return await require('../lib/landing/hold-ledger-cli').cmdHoldLedger(opts, cwd); case 'rule': return require('../lib/landing/rule-breakers').cmdRule(opts, cwd);
    default: throw usageError(`unknown command ${JSON.stringify(verb)}`);
  }
}

async function main(argv) {
  const wantsJson = argv.includes('--json');
  try {
    await wireTrustFromCtm(); return await dispatch(argv); // No CTM snapshot beside this process — read the repo trust settings from CTM itself first; any failed or unknown answer degrades OPEN (lib/trusted-repos.js), so an older running CTM never refuses a land command
  } catch (error) {
    return reportFailure(error, wantsJson);
  }
}

if (require.main === module) {
  // The CLI is asynchronous (gates are spawned, not blocked on), so the exit code is set once the
  // whole verb has settled; `process.exit` is never called early, or buffered stdout would be lost.
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`land: unexpected: ${error && error.message ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}

module.exports = { main, parseArgs, FLAG_SPECS, USAGE, gateSelectionTelemetry, reportFailure };
