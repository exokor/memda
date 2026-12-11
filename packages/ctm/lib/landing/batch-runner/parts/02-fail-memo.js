'use strict';
const S = require('../state');
const fastPath = require('./01-fast-path');
const knownRed = require('../../known-red');
const fs = require('fs');
const path = require('path');



// should this train's recorded FAIL be REPLAYED instead of gated
// again? Returns the memo to replay (`gate.readFailMemo`'s shape) or null to gate normally. PURE, so
// the policy is testable without a repository: a (tree, gatesHash) that FAILed gets
// `gate.FAIL_MEMO_MAX_RUNS` runs in total, and the request after those replays the recorded verdict.
// `LAND_FAIL_MEMO=0` disables the whole rule and every request gates exactly as before.
function failMemoReplay(memo, { enabled = S.gate.failMemoEnabled() } = {}) {
  if (!enabled || !memo) return null;
  return memo.regates >= S.gate.FAIL_MEMO_MAX_RUNS ? memo : null;
}

// `fs.existsSync` here would be a NEW main-thread sync site (the lint-ledger exempts the two the gate
// path already had), so the one path check needs is async: at most one `stat` per bounded batch,
// never on a hot path.
async function pathExists(target) {
  try {
    await fs.promises.stat(target);
    return true;
  } catch (error) {
    /* expected: an absent path is exactly the fallback case the caller handles */
    return false;
  }
}

// (`culprit.js`): the identities the prefix scan may blame a
// member for — the NEW ones only. Already ran (`triage.decideAfterTriage`) and it is what makes an
// identity new: a file the base rerun did not reproduce (`newFailing`) and a lint command base did not
// reproduce (`lintNew`). Everything else in the decision's identity set is main's debt and can never
// name a member, so it is never scanned. `[]` for a decision made without a diagnosis (flag off, no
// log, a skipped rerun) — today's halving, unchanged.
function newIdentitiesOf(identities, triageDecision) {
  if (!triageDecision || triageDecision.action !== 'attribute') return [];
  const keys = new Set([
    ...(Array.isArray(triageDecision.newFailing) ? triageDecision.newFailing : []),
    ...(Array.isArray(triageDecision.lintNew) ? triageDecision.lintNew : []),
  ]);
  return (Array.isArray(identities) ? identities : []).filter((identity) => keys.has(identity.key));
}

// The batch metric row's own record of the scan. `identity` is deliberately absent: the row
// carries numbers and a verdict, and the identity travels in the wake text and the member's record.
function culpritRecord(scan) {
  return {
    reason: scan.reason,
    runs: scan.runs,
    seconds: scan.seconds,
    index: scan.index === undefined ? null : scan.index,
  };
}

// last sentence + the verdict this round does NOT have to run a gate for.
//   * a cached PASS (`readCachedVerdict` replays only a PASS), and
//   * a FAIL this exact (tree, gatesHash) has already recorded `FAIL_MEMO_MAX_RUNS` times.
// Returns the bundle the caller applies — verdict, reason, seconds, telemetry mode, the log this
// round's evidence lives in, and the progress line — or null to run the gate. The replayed FAIL's own
// log becomes this round's evidence, so every downstream decision (attribution, triage, the halving)
// sees the run that produced the FAIL rather than an empty one, and the train worktree the build or a
// refresh may have materialized is removed exactly as the gate path removes it.
async function settleVerdict(ctx, built, config, { batchId, workdir, trainDir, logFile }) {
  const cached = S.gate.readCachedVerdict(ctx.root, built.tree, S.gatesHash(config.gates));
  // mutually exclusive with `cached` (a tree's store holds one verdict), so the order is
  // immaterial — but a PASS is the cheaper answer and is asked first.
  const replayed = cached ? null : failMemoReplay(S.gate.readFailMemo(ctx.root, built.tree, S.gatesHash(config.gates)));
  if (!cached && !replayed) return null;
  if (fs.existsSync(trainDir)) S.train.removeTrainWorktree(workdir, trainDir);
  if (cached) {
    return {
      verdict: cached.verdict,
      reason: null,
      seconds: cached.seconds,
      telemetry: {
        mode: 'cached', planBase: null, selected: null, executed: null, cached: null,
        missReasons: null, fallbackReason: null, intersection: null,
      },
      logFile,
      progress: `batch ${batchId}: verdict CACHED (${cached.verdict})`,
    };
  }
  return {
    verdict: 'FAIL',
    reason: replayed.reason || 'gate_failed',
    seconds: replayed.seconds,
    telemetry: {
      mode: 'fail_memo', planBase: null, selected: null, executed: null, cached: null,
      missReasons: null, fallbackReason: null, intersection: null,
    },
    logFile: replayed.logPath && await pathExists(replayed.logPath) ? replayed.logPath : logFile,
    progress: `batch ${batchId}: FAIL REPLAYED from the memo (${replayed.reason || 'gate_failed'}; ${replayed.regates} recorded run(s)) — no gate run`,
  };
}

// The gate log is the evidence `decideFailedBatch` reads. An unreadable log is an empty one: the
// decision falls back to the halving path, which is what a run with no evidence deserves.
async function readLogText(logFile) {
  try {
    return await fs.promises.readFile(logFile, 'utf8');
  } catch (error) {
    /* REPORT: the log the gate just wrote is unreadable — decide on no evidence rather than throw.
       '' and not a throw: an absent log names no test, which is the no-evidence path. */
    return '';
  }
}

// the batched runner.
//
// One train, one gate, one CAS. `runGateFirst` owns the whole bisection sequence: a batch that FAILs is
// halved, the first half becomes the NEXT train immediately (same priority slot, `attempt + 1`) and
// the second half goes back to the queue ahead of everything else — so a batch is never re-gated as a
// whole and the extra gates a single culprit costs are ⌈log₂N⌉ + 1, not N.
//
// halving is the FALLBACK, not the first move. A test failure the gate log
// names is attributed first (`decideFailedBatch`): the members whose changed files selected the failing
// test are ejected (`failed/attributed`) and the remainder is re-gated ONCE as the next train
// (`attributed_regate`, `ejectUsed` on the record). Only when attribution cannot name a culprit — or
// when this batch has already had its one eject round — does the halving below run.
//
// A train of one is `runJob` — literally, not approximately — so the singleton path (triage,
// base_broken, the exit codes) is byte-for-byte what it was before this change.
//
// before any of that, the drawn members whose work the target
// ALREADY contains are settled `landed` — a direct merge moved the target onto their
// tips and the batch that was gating came back through `cas_lost`, so a train for them
// would spend a gate to learn what ancestry already proves. Only the rest is gated; when every drawn
// member was contained there is no train to build at all.
async function runTrain(ctx, members, token, signal) {
  const inline = await admitInline(ctx, members, token, signal);
  if (!inline.rest.length) return inline.settled;
  return [...inline.settled, ...(await runGateFirst(ctx, inline.rest, token, signal))];
}

// the ADMISSION half of a train (train-async.js `admitInline`), bound to this runner's
// settlement helpers. Only `rest` needs a gate, and the caller decides when that gate runs.
function admitInline(ctx, members, token, signal) {
  return S.trainAsync.admitInline(ctx, members, token, signal, {
    settleContainedMembers: S.settleContainedMembers, syncCli: S.syncCli, mergeFirst: S.mergeFirst, provenFirstEnabled: fastPath.provenFirstEnabled, fastPathMembers: fastPath.fastPathMembers, runSingle, deps: S.deps,
  });
}

// The drain loop's train call: `{ started, trainId }`. The single-flight lifecycle is
// train-async.js's; the two halves are handed over as the seam, so there is no require cycle.
function trainTick(ctx, members, token, tickDeps = {}) {
  return S.trainAsync.tick(ctx, members, token, tickDeps, { admitInline, runGateFirst, progress: (message) => S.deps.progress(message) });
}

// awaited only in the drain loop's `finally`, next to `mergeFirst.verifierSettled()`.
function trainSettled() {
  return S.trainAsync.settled() || Promise.resolve([]);
}

// the loop's single idle question — a train in flight keeps the lease, like the verifier.
function idleWait(root) {
  return S.trainAsync.idle(root) || S.mergeFirst.idleWait(root); // a foreign live train claim keeps the successor draining
}

// under land-first the gate-first TRAIN is
// a singleton — the first member keeps this train, every other member of the draw goes back to the
// queue UNHARMED (same attempt, its start refunded: `refund: true`, the gate never ran, so
// nothing was judged about it) — and the ladder starts from one, so no bisection round follows.
//
// WHY HERE and not in `chooseWindow`: `bin/land.js` uses ONE window for the take, and the drawn set
// goes through `trainTick` → `train-async.js` `mergeFirst.admitMembers`, the land-first ADMISSION,
// which admits a whole draw on ONE lint pass (`LAND_ADMIT_BATCH`). Capping the WINDOW would make
// every admission one job per lint pass while the lints are uncached — a throughput regression on the
// path that is meant to be fast — so the cap belongs where the gate-first TRAIN is formed, i.e. after
// admission has already had the whole draw. Gating one member at a time is why the train itself stays
// one: co-batching unrelated jobs lets one job's red be inherited by another.
//
// `LAND_FIRST=0` (and every non-land-first caller) is unchanged: the draw is returned exactly as it
// came. Module-level, not a block inside `runGateFirst`, for the same reason `settleTrainSkip` is
// module-level: nothing here needs the caller's frame.
function singletonFallback(ctx, members) {
  const drawn = Array.isArray(members) ? members : [];
  if (!S.landFirst.landFirstEnabled() || drawn.length <= 1) return drawn;
  const [first, ...rest] = drawn;
  // Only a member this runner still holds is the queue's to move — the same guard the
  // yield-to-publish path uses, so a member a stop request already settled is never resurrected.
  const held = rest.filter((member) => {
    const fresh = S.queue.readJob(ctx.root, member.id);
    return Boolean(fresh) && fresh.state === 'in_progress';
  });
  const batch = (first.batch && first.batch) || {};
  const requeued = S.queue.requeueHalf(ctx.root, held, {
    batchId: typeof batch.id === 'string' ? batch.id : null,
    attempt: Number.isInteger(batch.attempt) ? batch.attempt : 1,
    batchMembers: drawn.map((member) => member.id),
    reason: 'singleton_fallback',
    refund: true,
  });
  // a member requeued here never lost its turn to its own code — it was pushed back only
  // because the draw's FIRST member kept the train. Mark it so the very next take draws it FIRST among
  // same-priority jobs (`queue.js#takeNextBatch` hoists a `requeueFirst` job within its priority class)
  // and it does not lose its turn to the same sibling twice. `refund: true` already gave the start back;
  // this is the ordering half. Cleared by the take that draws it.
  const at = S.queue.nowIso();
  for (const job of requeued) S.queue.updateJob(ctx.root, job.id, { requeueFirst: { reason: 'singleton_fallback', at } });
  S.deps.progress(`land-first: gating ${first.id} alone; ${requeued.length} member(s) of the draw requeued at the same attempt, first on the next take`);
  return [first];
}

// The gate-first half: the bisection ladder, byte for byte as `runTrain` ran it before.
async function runGateFirst(ctx, members, token, signal) {
  let current = singletonFallback(ctx, members);
  for (;;) {
    try {
      if (current.length <= 1) return [await runSingle(ctx, current[0], token, signal)];
      const outcome = await runBatchOnce(ctx, current, token, signal);
      if (!outcome.bisect) return outcome.jobs;
      // (option 1): the bisection ladder runs IN-PROCESS,
      // so a publish job enqueued while this train was gated would only be seen after every remaining
      // round. Hand this round back to the queue — same batch id, same attempt, so the next take
      // resumes exactly where the halving stopped — and return no finished jobs: the drain loop then
      // takes again, and `sortOrder` puts the queued `kind: 'sync'` job first. Only members this
      // train still holds are requeued; the eject path already handed its remainder back.
      const publishJobId = queuedPublishJobId(ctx.root);
      if (publishJobId) {
        const batch = (outcome.bisect[0] && outcome.bisect[0].batch) || {};
        const held = outcome.bisect.filter((member) => {
          const fresh = S.queue.readJob(ctx.root, member.id);
          return Boolean(fresh) && fresh.state === 'in_progress';
        });
        const requeued = S.queue.requeueHalf(ctx.root, held, {
          batchId: typeof batch.id === 'string' ? batch.id : null,
          attempt: Number.isInteger(batch.attempt) ? batch.attempt : 1,
          batchMembers: Array.isArray(batch.members) ? batch.members : outcome.bisect.map((member) => member.id),
          reason: 'yield_to_publish',
          ejectUsed: Boolean(batch.ejectUsed),
        });
        S.deps.progress(`batch ${batch.id || members[0].id}: yielding to origin publish job ${publishJobId}; ${requeued.length} member(s) requeued`);
        return [];
      }
      current = outcome.bisect;
    } catch (error) {
      const code = typeof error.code === 'string' ? error.code : 'internal_error';
      S.deps.progress(`batch ${members[0].id}: ${code}: ${error.message}`);
      // an untrusted repository is not a verdict about these members'
      // code. The trust-gated loaders (`loadLandingConfig` / `loadTargetLandingConfig`) can throw
      // `repo_not_trusted` from anywhere inside the round — `runBatchOnce` loads the policy a second
      // time after `batchConfigOf` already read it, so a revocation between the two reaches here — and
      // a terminal `failed` would be the wrong answer: the member is HELD (`holdOrFailRepoNotTrusted`,
      // the ONE holder the singleton path in `bin/land.js#runJob` uses for this code) and runs by itself
      // on a later tick once the repository is trusted. Every other error keeps today's disposition.
      if (code === 'repo_not_trusted') {
        return current.map((member) => S.queue.holdOrFailRepoNotTrusted(ctx.root, member, error));
      }
      return current.map((member) => failMember(ctx, member, code, error));
    }
  }
}

// (style, read-only): the id of a QUEUED `kind: 'sync'` publish job the runner could take
// right now, or null. `peekRunnable` is the runnable order, but it lists `in_progress` ids first (this
// runner's own round, or a dead runner's job it would reap), so the head alone would miss the publish
// job — it is looked up by kind, not by position. Writes nothing, takes no mutex.
function queuedPublishJobId(root) {
  for (const id of S.queue.peekRunnable(root, {})) {
    const job = S.queue.readJob(root, id);
    if (job && job.kind === 'sync' && job.state === 'queued') return id;
  }
  return null;
}

// a singleton that LANDS is a PASS for the window too. Without this the window could never
// leave 1 — at 1 every train is a singleton, and only a batch verdict would ever move it.
async function runSingle(ctx, job, token, signal) {
  const result = await S.deps.runJob(ctx, job, token, signal);
  if (result && result.state === 'landed') {
    S.landingWindow.bumpWindow(ctx.root, 'PASS', fastPath.batchConfigOf(ctx).max);
    // (step 6): the SINGLE place a landing reaches the origin half — a `kind:"sync"`
    // job pushes what it landed, an ordinary landing auto-publishes when `landing.publish.auto`.
    await S.deps.afterTrainLanded(ctx, [result]);
  }
  return result;
}

// Anything unexpected still leaves the queue decidable: every member that has not been settled is
// `failed` with the typed code recorded, never stuck `in_progress` for a later runner to reap.
function failMember(ctx, member, code, error) {
  const fresh = S.queue.readJob(ctx.root, member.id);
  if (!fresh || S.queue.TERMINAL_STATES.includes(fresh.state)) return fresh;
  S.deps.progress(`job ${member.id}: ${code}: ${error.message}`);
  return S.queue.finishJob(ctx.root, member.id, {
    state: 'failed',
    reason: null,
    error: { code, message: error.message },
    timestamps: { ...(fresh.timestamps || {}), gated: S.queue.nowIso() },
  });
}

// a stop request is honoured at a TRAIN BOUNDARY, never by aborting the others' gate. A
// cancel never lands; a preempt goes back to the queue, where its urgent successor sorts to the head.
// a `requeue` (the operator's `land requeue`, or a handing-off runner's stale-train
// requeue) also goes back to the queue — at the SAME attempt, its start REFUNDED and no preemption
// counted — because nothing judged that member's own code. Unlike a preempt it is NEVER cleared after a
// PASS (the operator asked for it), so it always takes the requeue branch below.
//
// `gatePassed` is the ONE case where a preempt is already MOOT: the gate this train was built for has
// PASSed, so the work a preempt would have preempted is finished — exactly the rule the singleton path
// applies at its own last checkpoints (bin/land.js: a preempt is cleared and the job lands; only a
// cancel stops it). The request is cleared and the member lands with the train. Without this, an
// urgent successor arriving during a long batch gate would discard the whole PASSed train and
// rebuild a larger one. The clear is a compare-and-clear under the state mutex —
// the record is re-read INSIDE the hold — so a cancel that raced it is never swallowed: the fresh read
// sees the cancel, and the branches below still withdrawal the member.
function dropStoppedMembers(ctx, members, { gatePassed = false } = {}) {
  const live = [];
  for (const member of members) {
    let fresh = S.queue.readJob(ctx.root, member.id);
    let request = fresh && fresh.stopRequest;
    // The compare-and-clear: a cancel that raced it is NEVER swallowed — the record is re-read INSIDE
    // the hold, and a request that is no longer the moot preempt survives to the branches below, which
    // honour it exactly as they would have before.
    if (request && gatePassed && request.kind === 'preempt') {
      let moot = null;
      const cleared = S.state.withMutex(ctx.root, () => {
        const job = S.queue.readJob(ctx.root, member.id);
        if (!job || !job.stopRequest || job.stopRequest.kind !== 'preempt') return job;
        moot = job.stopRequest;
        const next = { ...job, stopRequest: null };
        S.queue.writeJob(ctx.root, next);
        return next;
      });
      // The hold's own read REPLACES the outer one, unconditionally: a member that vanished under the
      // lock (or that another writer requeued) is never settled from the stale outer record — a requeue
      // of a row that no longer exists is the one thing a stale read could still get wrong.
      fresh = cleared;
      request = fresh && fresh.stopRequest;
      if (!fresh) continue;
      if (!request) {
        if (moot) S.deps.progress(`job ${member.id}: preempted by ${moot.forJob} after the gate PASSed — the work is already done; clearing it and landing with the train`);
        live.push(fresh);
        continue;
      }
    }
    if (!request) {
      if (fresh) live.push(fresh);
      continue;
    }
    if (request.kind === 'cancel') {
      S.deps.progress(`job ${member.id}: stopped before the train was built`);
      S.queue.finishJob(ctx.root, member.id, {
        state: 'canceled',
        reason: 'stopped',
        canceledBy: request.by,
        stopRequest: null,
        timestamps: { ...(fresh.timestamps || {}), canceled: S.queue.nowIso() },
      });
      continue;
    }
    if (request.kind === 'requeue') {
      S.deps.progress(`job ${member.id}: requeue requested; back to the queue at the same attempt`);
      S.queue.requeueRequested(ctx.root, member.id);
      continue;
    }
    S.deps.progress(`job ${member.id}: preempted by ${request.forJob}; back to the queue`);
    S.queue.requeuePreempted(ctx.root, member.id);
  }
  return live;
}

// the PRE-BUILD draw
// filter — a member whose CURRENT tip already failed on an identity that is not main's own debt is
// not drawn into a train again. The rule itself is PURE and lives in `lib/landing/known-red.js`; this
// is only the evidence-and-hold half, and it is a module-level helper rather than a block inside
// `runBatchOnce` for the same reason `settleTrainSkip` is: that function is over its own-lines budget
// and `file-size-lint` fails a changed function that grows.
//
// The evidence is read the way the rest of the runner reads base red — `baseRed.baseRedFor(ctx,
// targetTip, { workdir })`, "what main is red on NOW" — so a member whose failure main already has is
// drawn exactly as today (`red: false`). A held member keeps its place (`state: 'queued'` + `hold`),
// is not runnable (`isHeld`), and is released by a re-tip (`retipQueuedJob` clears the hold) — the
// same contract every other hold has. Its take is REFUNDED (`requeueSkipped`): the gate never
// judged this draw. A `kind: 'sync'` publish has no submitter to act on a hold, so it is never held
// (`holdJobLocked` refuses it too) and keeps the gate-first path exactly as before.
//
// The cheap read comes first: a draw in which NO member carries a failure outcome pays nothing at all
// — no metrics read and no git probe — which keeps the common round exactly as expensive as before.
//
// Returns the members that stay in this draw, in order.
async function holdKnownRedMembers(ctx, workdir, config, members) {
  if (!knownRed.knownRedEnabled()) return members;
  const fresh = members.map((member) => S.queue.readJob(ctx.root, member.id) || member);
  if (!fresh.some((job) => job.lastFailure)) return members;
  const targetTip = S.revParseOrNull(workdir, S.deps.branchRef(config.target));
  let baseRed = null;
  try {
    baseRed = await S.baseRed.baseRedFor(ctx, targetTip, { workdir });
  } catch (error) {
    /* REPORT: an unreadable metrics stream is "no evidence of main's debt", never a reason to skip the
       check — the member is held on its own record, which is what asks for */
    S.deps.progress(`known-red: base-red evidence unreadable (${error && error.message ? error.message : String(error)})`);
    baseRed = null;
  }
  const live = [];
  for (let index = 0; index < fresh.length; index += 1) {
    const job = fresh[index];
    const verdict = job.kind === 'sync' ? { red: false } : knownRed.knownRed(job, baseRed);
    if (!verdict.red) { live.push(members[index]); continue; }
    S.deps.progress(`job ${job.id}: already failed on tip ${String(job.tip).slice(0, 12)} (${verdict.identities.join(', ')}), not base red — held, not drawn`);
    S.queue.requeueSkipped(ctx.root, job.id, {}, { reason: 'known_red' });
    S.queue.holdJob(ctx.root, job.id, {
      reason: 'known_red', failing: verdict.identities, base: targetTip, by: 'known_red',
    });
  }
  return live;
}

// The train's synthetic job record: the gate and the refresh entries are handed LAND_TIP/LAND_JOB, and
// for a batch both name the TRAIN (the chain head and the batch id), not whichever member happened to
// be first — a member id there would make one member's log the batch's identity.
function batchJob(batchId, built, members) {
  return {
    id: batchId,
    tip: built.train,
    branch: `batch(${batchId})`,
    title: `${members.length} members`,
  };
}

// A queued `kind:"sync"` job records the origin tip it was submitted for. When origin moves past that
// tip before the job's turn -- another box resolved the same divergence and pushed a merge that holds
// both sides -- the recorded tip is stale: it conflicts with the train chain round after round and,
// because lane jobs keep it company, never reaches the singleton verdict that would block it (a job
// skipped every round while main stayed well behind a published origin).
// So before a train is built origin is fetched, and a sync job whose tip is an ANCESTOR of the current
// origin tip is retargeted to it (usually a fast-forward of main). A tip origin no longer descends from
// (origin rewound) is left as it is; a failed fetch keeps every recorded tip and says so.
function retargetSyncMembers(ctx, workdir, config, members) {
  const publish = config && config.publish;
  if (!publish || !publish.remote || !publish.branch || !members.some((m) => m.kind === 'sync')) return members;
  const runGit = S.syncLib.gitRunner(workdir);
  const fetched = S.syncLib.fetchOrigin(runGit, publish);
  if (!fetched.ok) {
    S.deps.progress(`sync: fetching ${publish.remote}/${publish.branch} before the train failed (git exited ${fetched.status}); sync job(s) keep their recorded tip`);
    return members;
  }
  const originTip = S.syncLib.revParseVia(runGit, S.syncLib.remoteRef(publish.remote, publish.branch));
  if (!originTip) return members;
  return members.map((member) => {
    if (member.kind !== 'sync' || !member.tip || member.tip === originTip) return member;
    if (!S.syncLib.isAncestorVia(runGit, member.tip, originTip)) return member;
    S.deps.progress(`job ${member.id}: origin moved past its tip ${String(member.tip).slice(0, 12)} to ${originTip.slice(0, 12)}; the sync job is retargeted to current origin`);
    const retargeted = S.queue.updateJob(ctx.root, member.id, {
      tip: originTip,
      retargetedFrom: [...(Array.isArray(member.retargetedFrom) ? member.retargetedFrom : []), member.tip],
      conflictPreview: null,
    });
    return retargeted || { ...member, tip: originTip };
  });
}

// "Does this member conflict with the TARGET alone?" — `merge-tree`
// against the target tip, then `pathCoverage` to drop the paths a `landing.regenerate` entry owns. The
// same pair `sweepConflictPreviews` (lib/landing/queue-holds.js) asks, so a train-build skip and a
// preview hold can never disagree about which paths are the submitter's. `deps.targetConflicts` is
// injectable (unit tests, and a future non-git target); the default is the real Git call.
function targetConflictsFor(workdir, config, member, targetTip) {
  const resolve = S.deps.targetConflicts || ((m, tip) => {
    if (!tip) return [];
    const merged = S.mergeTree(workdir, tip, m.tip);
    const { uncovered } = S.submit.pathCoverage(config, merged.conflicts);
    return uncovered.length ? merged.conflicts : [];
  });
  return resolve(member, targetTip) || [];
}

// What a TRAIN-BUILD conflict MEANS for a job that is not a sync
// publish. Only a conflict that survives against the TARGET is the submitter's — a re-tip cannot
// remove it, so the job is HELD in place and its session is told which paths to merge. A conflict with
// the train CHAIN alone is this train's own: it disappears the moment the chain lands, so the job is
// requeued with the preview it has always had, plus one transition row saying why
// (`train_skip_chain_conflict` — the silent requeue, now recorded).
//
// Module-level and exported so the rule is testable without a repository: `paths`/`head` are what the
// regeneration orchestrator handed `onSkip`, and the target comparison goes through
// `targetConflictsFor`, so `configure({ targetConflicts })` injects it exactly as production does.
// the TARGET-conflict hold itself, in ONE place so both callers agree byte for byte — the
// gate-first train's skip path (`settleTrainSkip`, below) and merge-first's own admission (`admitTrain`,
// through `lib/landing/admission-draw.js`). A member whose own merge onto the TARGET conflicts is the
// submitter's to fix: the start is refunded (`requeueSkipped`, one transition row), the job is put back
// `queued` and HELD with the conflicting paths, so its session is told to rebase instead of cycling
// through `verifier_owed` draws for hours. Returns whether it held.
//
// `paths` are the conflicts the caller already computed; `targetConflictsFor` applies the SAME coverage
// filter that decides "the submitter's paths" (`S.submit.pathCoverage`), so a conflict confined to
// `landing.regenerate` paths is not a hold here — that is the caller's `false` to fall back on.
//
// (the SYNC exception): a `kind: 'sync'` publish job has no session to act on a hold —
// `holdJobLocked` refuses to write one at all (`queue-holds/parts/02-queue-owned-2.js`: "a held sync job
// is never runnable and `land sync` would wait on it forever"). The requeue+hold pair below would
// therefore leave the job runnable and NON-terminal, the drain loop re-draws it immediately, and
// `land sync` waits out its whole `WAIT_TIMEOUT_MS` (4 h, `lib/landing/sync-cli.js`) on a job that never
// settles. A sync job is settled terminally by the queue's own writer for exactly this verdict — the
// same `conflictVerdict` the singleton conflict path (`bin/land.js`) uses — so both callers of this
// function reach it from here. The `kind` is read from the ON-DISK record rather than the `member`
// argument, because the two callers hand in different member objects (the draw's vs the train's), the
// same reason `holdJobLocked` reads the record; a record that cannot be read falls through to today's
// requeue+hold.
function holdTargetConflict(ctx, member, { paths = [], targetTip = null, config = null, progress = null } = {}) {
  const conflicts = Array.isArray(paths) ? paths : [];
  if (!conflicts.length) return false;
  if (config) {
    const { uncovered } = S.submit.pathCoverage(config, conflicts);
    if (!uncovered.length) return false;
  }
  const target = (config && config.target) || 'main';
  // The CALLER's sink when it has one (`merge-first.js`'s admission runs outside the
  // runner's `configure()`d `S.deps`, and a message that only reached a global would be silently
  // dropped there — the hold would still work, but the operator would not see why).
  const say = typeof progress === 'function' ? progress : S.deps.progress;
  const onDisk = S.queue.readJob(ctx.root, member.id);
  if (onDisk && onDisk.kind === 'sync') {
    S.queue.conflictVerdict(ctx, onDisk, { built: { conflicts, base: targetTip, tree: null }, progress: say });
    return true;
  }
  say(`job ${member.id}: conflicts with ${target} at ${String(targetTip).slice(0, 12)} — held (${conflicts.join(', ')})`);
  S.queue.requeueSkipped(ctx.root, member.id, {}, { reason: 'train_skip_target_conflict' });
  S.queue.holdJob(ctx.root, member.id, { reason: 'conflict', paths: conflicts, base: targetTip, by: 'train_build' });
  return true;
}

function settleTrainSkip(ctx, member, { paths = [], head = null, workdir = null, config = null, targetTip = null } = {}) {
  let againstTarget = [];
  try {
    againstTarget = targetConflictsFor(workdir, config, member, targetTip);
  } catch (error) {
    /* REPORT: the skip path is advisory — a member whose merge-tree cannot be computed keeps today's
       requeue-with-a-preview, and `runJob` re-decides the real conflict when it is taken */
    S.deps.progress(`job ${member.id}: target conflict check skipped (${error && error.message ? error.message : String(error)})`);
    againstTarget = [];
  }
  // (landing-queue-quality): the gate never saw this member, so requeueSkipped refunds the start on both paths.
  if (againstTarget.length) {
    // the hold is a QUEUE write, and this is the one caller of it that had no wrapper — the
    // merge-first caller catches inside `admission-draw.js`. Mirror that here so both callers fail the
    // same way: a queue write that throws is REPORTED and the member keeps today's behaviour (the
    // requeue-with-a-preview below, which leaves it runnable). Both halves matter — the throw must not
    // escape into the train builder, and the member must not be left `in_progress` with no train
    // holding it (a skipped member's record is only what `onSkip` writes; the orchestrator just logs
    // the count).
    try {
      holdTargetConflict(ctx, member, { paths: againstTarget, targetTip, config });
      return { held: true, againstTarget };
    } catch (error) {
      /* REPORT: the skip path is advisory — a member whose conflict cannot be settled here keeps today's
         requeue-with-a-preview, and `runJob` re-decides the real conflict when it is taken */
      S.deps.progress(`job ${member.id}: target-conflict hold skipped (${error && error.message ? error.message : String(error)})`);
    }
  }
  S.deps.progress(`job ${member.id}: conflicts with the train chain at ${String(head).slice(0, 12)} — skipped (${paths.join(', ')})`);
  S.queue.requeueSkipped(ctx.root, member.id, { conflictPreview: { base: head, paths, checkedAt: S.queue.nowIso() } }, { reason: 'train_skip_chain_conflict' });
  return { held: false, againstTarget };
}

// ONE batch train, built through the regenerating orchestrator, with the conflict policy the
// batch has always had. It is a module-level helper — not inlined into `runBatchOnce` — so that
// function stays inside its function-size budget; every argument is explicit, and nothing here decides
// anything about the batch beyond building it (the CALLER still runs the one gate, the refresh pass and
// the CAS).
//
// `onSkip` decides what a member's conflict MEANS (implemented in
// `settleTrainSkip` above so the rule is unit-testable):
//   * a conflict with the TARGET alone is the submitter's to fix — the job is HELD, keeps its place
//     and its session is told which paths to merge — instead of a silent requeue with nobody
//     told. The comparison is against the TARGET tip
//     alone (not the train chain `head`), because a chain-only conflict disappears the moment the
//     chain lands and is NOT the submitter's work: that case stays runnable and only records a
//     transition row (`train_skip_chain_conflict`).
//   * a sync job that still conflicts after the retarget above is BLOCKED and therefore resolvable
//     (kept `queued` it would be skipped every round for as long as lane jobs keep it company, and
//     `land resolve --claim` only takes a blocked or failed one).
async function buildBatchTrain(ctx, { workdir, config, live, batchId, trainsRoot, sourceDir, logFile, signal }) {
  // The target tip the comparison is made against; the question itself, and what its answer
  // MEANS, live in `targetConflictsFor`/`settleTrainSkip` above (this function is size-budgeted).
  const targetTip = S.revParseOrNull(workdir, S.deps.branchRef(config.target));
  return S.batchRegeneration.buildBatchTrainWithRegeneration({
    cwd: workdir,
    target: config.target,
    members: live,
    config,
    log: logFile,
    signal,
    sourceDir,
    cachePaths: Array.isArray(config.cachePaths) ? config.cachePaths : [],
    // A regeneration owns its own task worktree, named after the TRAIN it belongs to and the member
    // being rebuilt, so a batch's generators can never share a worktree with each other or with the
    // gate's own `<trainDir>`.
    dirFor: (member, seq) => S.train.trainDirFor(trainsRoot, `${batchId}-regen-${seq}`),
    progress: S.deps.progress,
    onSkip: (member, paths, head) => {
      // A sync job that still conflicts after the retarget above is a real divergence. Kept `queued` it
      // would be skipped every round for as long as lane jobs keep it company (it never reaches the
      // singleton conflict verdict), and `land resolve --claim` only takes a blocked or failed one --
      // so it is BLOCKED here, resolvable, exactly as a singleton conflict is.
      if (member.kind === 'sync') {
        S.deps.progress(`job ${member.id}: conflicts with the train chain at ${String(head).slice(0, 12)} — blocked (${paths.join(', ')}); resolve it with land resolve ${member.id} --claim`);
        S.queue.updateJob(ctx.root, member.id, {
          state: 'blocked',
          reason: 'conflict',
          conflictPaths: paths,
          base: head,
          conflictPreview: { base: head, paths, checkedAt: S.queue.nowIso() },
        });
        S.queue.appendTransition(ctx.root, { jobId: member.id, from: 'in_progress', to: 'blocked', reason: 'conflict' });
        return;
      }
      settleTrainSkip(ctx, member, { paths, head, workdir, config, targetTip });
    },
  });
}

// hold a batch's members through the queue's INCONCLUSIVE
// path, shared by BOTH reasons a batch can reach it — a gate that exited 3 (the host aborted it) and a
// log that named no failure identity at all. Neither judged the code, so the batch must not bisect
// (that would name a culprit out of evidence that does not exist) and must not fail its members as
// test failures; halving on no evidence is the runaway loop exists to stop. Each member takes
// the same `queue.holdInconclusive` hold the singleton path takes, and a member whose holds are
// exhausted is finished with `jobReason`. The window is untouched — the caller passes what it was
// (`windowAfter`) because nothing was judged. `members` is both the loop and the metric list: both
// callers run after the withdrawal guard above, where `landingNow` is `landing` unchanged.
// Returns how many members were held.
function holdInconclusiveMembers(ctx, members, options) {
  const { batchId, reason, logFile, gateSeconds, windowBefore, windowAfter, identities } = options;
  const wording = S.INCONCLUSIVE_HOLD[reason];
  S.queue.recordBatchMetric(ctx.root, {
    batchId,
    members: members.map((m) => m.id),
    verdict: 'INCONCLUSIVE',
    reason,
    gateSeconds,
    windowBefore,
    windowAfter,
    ...(identities === undefined ? {} : { identities }),
  });
  let held = 0;
  for (const member of members) {
    const fresh = S.queue.readJob(ctx.root, member.id);
    if (!fresh) continue;
    if (S.queue.holdInconclusive(ctx.root, fresh, { gateLog: logFile }, { gateSeconds }, S.deps.progress)) {
      held += 1;
      continue;
    }
    S.deps.progress(`job ${member.id}: ${wording.label} holds exhausted (${S.queue.INCONCLUSIVE_MAX_ATTEMPTS})`);
    S.queue.finishJob(ctx.root, member.id, {
      state: 'failed',
      reason: wording.jobReason,
      verdict: 'FAIL',
      gateLog: logFile,
      timestamps: { ...(fresh.timestamps || {}), gated: S.queue.nowIso() },
    }, { gateSeconds });
  }
  S.deps.progress(`batch ${batchId}: ${wording.summary} — ${held} member(s) held, ${members.length - held} exhausted`);
  return held;
}

// the ladder's own outcome, bound to this runner's `landBaseRedTrain`
// (which lives in this part, so binding it here keeps the split parts acyclic).
function settleLadderForBatch(ctx, args) {
  return S.baseRed.settleLadder(ctx, { ...args, land: (landed) => landBaseRedTrain(ctx, landed), progress: S.deps.progress });
}

// (`culprit.js`): the prefix scan runs
// BEFORE any halving, and only over the NEW identities left. A lint re-run is ~1.4 s against a
// 4-30 minute gate, and the ratchet pair describes (m3 lowers a ceiling, m5 adds over it) is
// exactly the failure halving splits apart.
//
//   found          -> that member is ejected (with its identity and rerun command) and the rest is
//                     re-gated ONCE through the existing `attributed_regate` path;
// not_reproduced -> ONE full re-gate (flake allowance), then INCONCLUSIVE;
//   unrunnable / budget -> no verdict about any member: the caller falls through to the halving.
//
// The flake re-gate is marked on the members' `batch` record, so a FAIL after it is the second failure
// of an explained-nothing batch and takes the INCONCLUSIVE hold instead of a second scan.
//
// It returns `{ outcome, culprit }`: `outcome` is the batch outcome the caller must return (`{ jobs,
// bisect }`) or `null` when the FAIL path continues into the halving, and `culprit` is the scan record
// the halving's metric row carries — `null` when no scan ran.
async function settleWithCulpritScan(ctx, {
  workdir, config, members, landingNow, decision, triageDecision, finalBuilt,
  batchId, attempt, logFile, gateSeconds, gateTelemetry, windowBefore, reason, signal, token,
}) {
  // the bounded ladder decides BEFORE the scan (its logic is in `base-red.js`).
  const ladder = await settleLadderForBatch(ctx, { decision, workdir, config, built: finalBuilt, landingNow, token, attempt, logFile, gateSeconds, gateTelemetry, windowBefore, reason, signal, batchId });
  if (ladder) return { outcome: ladder, culprit: null };
  const flakeUsed = members.some((member) => Boolean(member.batch && member.batch.culpritUsed));
  const scanIdentities = S.culprit.scanEnabled() ? newIdentitiesOf(decision.identities, triageDecision) : [];
  if (flakeUsed && scanIdentities.length) {
    holdInconclusiveMembers(ctx, landingNow, {
      batchId, reason: 'culprit_not_reproduced', logFile, gateSeconds, windowBefore,
      windowAfter: windowBefore, identities: scanIdentities.map((identity) => S.failureIdentity.identityKey(identity)),
    });
    return { outcome: { jobs: [], bisect: null }, culprit: null };
  }
  let scan = null;
  if (scanIdentities.length && decision.action !== 'eject') {
    scan = await S.culprit.findCulprit({
      workdir,
      base: finalBuilt.base,
      members: landingNow,
      identities: scanIdentities,
      signal,
      root: ctx.root,
      jobId: batchId,
      config,
      maxRuns: S.culprit.maxRunsFromEnv(),
    });
    S.deps.progress(`batch ${batchId}: culprit scan ${scan.reason} — ${scan.runs} run(s) in ${scan.seconds}s${scan.culprit ? `, culprit ${scan.culprit}` : ''}`);
    if (scan.reason === 'found') {
      const job = landingNow.find((member) => member.id === scan.culprit) || { id: scan.culprit };
      const identity = scan.identity || scanIdentities[0];
      const wake = S.culprit.wakeText({ job, identity, rerun: S.culprit.rerunCommand(identity) });
      const windowAfter = S.landingWindow.readWindow(ctx.root).size;
      const results = S.queue.ejectMembers(ctx.root, [scan.culprit], {
        batchId,
        failingFiles: [identity.key],
        attribution: [scan.culprit],
        members: landingNow.map((member) => member.id),
        logFile,
        gateSeconds,
        gate: gateTelemetry,
        windowBefore,
        windowAfter,
        wake,
        culprit: culpritRecord(scan),
      });
      const remaining = landingNow.filter((member) => member.id !== scan.culprit);
      if (!remaining.length) {
        S.deps.progress(`batch ${batchId}: FAIL (${reason || 'gate'}) — culprit ${scan.culprit} was the whole batch; nothing to re-gate`);
        return { outcome: { jobs: results, bisect: null }, culprit: culpritRecord(scan) };
      }
      S.queue.requeueHalf(ctx.root, remaining, {
        batchId,
        attempt: attempt + 1,
        batchMembers: landingNow.map((member) => member.id),
        reason: 'attributed_regate',
        ejectUsed: true,
      });
      S.deps.progress(`batch ${batchId}: FAIL (${reason || 'gate'}) — culprit ${scan.culprit} ejected (${identity.key}); ${remaining.length} member(s) re-gated as one group`);
      return {
        outcome: { jobs: [], bisect: remaining.map((member) => S.queue.readJob(ctx.root, member.id)).filter(Boolean) },
        culprit: culpritRecord(scan),
      };
    }
    if (scan.reason === 'unproven') {
      return { outcome: S.triage.finishUnprovenBatch(ctx, landingNow, { batchId, built: finalBuilt, logFile, gateSeconds, gateTelemetry, windowBefore, triage: { unknown: scanIdentities.map((identity) => identity.key), triage: scan } }), culprit: culpritRecord(scan) };
    }
    if (scan.reason === 'not_reproduced') {
      S.queue.recordBatchMetric(ctx.root, {
        batchId,
        members: landingNow.map((member) => member.id),
        verdict: 'FAIL',
        reason: 'culprit_not_reproduced',
        gateSeconds,
        windowBefore,
        windowAfter: windowBefore,
        gate: gateTelemetry,
        culprit: culpritRecord(scan),
        identities: scanIdentities.map((identity) => S.failureIdentity.identityKey(identity)),
      });
      S.queue.requeueHalf(ctx.root, landingNow, {
        batchId,
        attempt: attempt + 1,
        batchMembers: landingNow.map((member) => member.id),
        reason: 'culprit_regate',
        culpritUsed: true,
      });
      S.deps.progress(`batch ${batchId}: FAIL (${reason || 'gate'}) — no prefix reproduced ${scanIdentities.length} identit(ies); one full re-gate of ${landingNow.length} member(s)`);
      return {
        outcome: { jobs: [], bisect: landingNow.map((member) => S.queue.readJob(ctx.root, member.id)).filter(Boolean) },
        culprit: culpritRecord(scan),
      };
    }
  }
  // `budget` / `unrunnable`: no verdict about a member — fall through to the existing halving, whose
  // metric row still records what the scan cost.
  return { outcome: null, culprit: scan ? culpritRecord(scan) : null };
}

// the train's PASS is a proof for the NEXT train built on this tree, under the same
// refusals the hook's own PASS goes through. A refusal is reported, never a change of this batch's
// outcome. Extracted verbatim from `runBatchOnce` so that function stays inside its own-lines budget:
// same statements, same order, same swallow-and-report catch.
function recordPassProof(ctx, batchId, finalBuilt, config, workdir, result) {
  try {
    const refused = S.proof.proofRefusal(workdir, {
      planBase: finalBuilt.base, tree: finalBuilt.tree, logText: fs.readFileSync(result.logPath, 'utf8'),
    });
    const fatal = refused && refused !== 'no_pass' ? refused : null;
    if (fatal) S.deps.progress(`batch ${batchId}: proof not recorded (${fatal})`);
    else {
      S.proof.recordProof(ctx.root, {
        tree: finalBuilt.tree,
        planBaseTree: S.revParse(workdir, `${finalBuilt.base}^{tree}`),
        gatesHash: S.gatesHash(config.gates),
        verdict: 'PASS',
        source: 'train',
        commit: finalBuilt.train,
        seconds: result.seconds,
        at: new Date().toISOString(),
        logPath: result.logPath,
        selection: result.selection,
      });
    }
  } catch (error) {
    S.deps.progress(`batch ${batchId}: proof not recorded (${error.code || 'error'}: ${error.message})`);
  }
}

// a halving records the round it starts on every member it splits (the ladder's bound
// reads it back through `baseRed.bisectRoundOf`), then requeues the second half exactly as before.
function requeueHalvedBatch(ctx, { landingNow, second, members, batchId, attempt }) {
  const bisectRound = S.baseRed.bisectRoundOf(members) + 1;
  for (const member of landingNow) S.queue.updateJob(ctx.root, member.id, { bisectRound });
  if (second.length) S.queue.requeueHalf(ctx.root, second, { batchId, attempt: attempt + 1, batchMembers: landingNow.map((m) => m.id) });
}

// a train of ONE member gates with `--fail-fast`. `land stats` sets kStar = 1, so a singleton
// is the common case and its failure is that member's own — or base red, which triage separates
// — while collect-all only makes the red cost hours (an early FAIL, then a long gate).
// A MULTI-member train keeps collect-all byte for byte: attribution
// (`attribute.js`) needs every failing identity, so a cut run would hide the evidence it decides on.
// `noFailFast` (the re-gate of a cut batch) always wins — `gate.gateCommand` gives it
// priority — and the switch is on in source, read per call, never at load (`LAND_TRAIN_FAIL_FAST=0`
// restores today's command for every train).
function singletonFailFast(landing, noFailFast) {
  return !noFailFast && landing.length === 1 && S.boolFlag('LAND_TRAIN_FAIL_FAST', true);
}

// the post-gate checkpoint below voids a run whose train a stop request changed (or that the host stopped —
// `gate_stopped` with no request behind it) and requeues the survivors at the SAME attempt. It judged
// nothing about those members' own code, so that requeue passes `refund: true` (`refundedStarts`) and the
// take is given back. Kept, three such voided takes spend the start cap (`LAND_MAX_UNCHANGED_STARTS`, 3)
// and finish a member `failed/retry_exhausted` with `lastFailure.failingFiles: []` — the golden-only job
// job, whose train was stopped because a co-member withdrew. A
// verdict-bearing requeue (the bisect, `attributed_regate`) still KEEPS the start: those call sites are
// unchanged. Stated HERE rather than in the body because `runBatchOnce` is already over its own-lines
// budget and `file-size-lint` fails a changed function that grows — a comment inside the body counts.
async function runBatchOnce(ctx, members, token, signal) {
  const batchId = (members[0].batch && members[0].batch.id) || S.queue.newBatchId();
  const attempt = (members[0].batch && members[0].batch.attempt) || 1;
  const workdir = S.deps.submitterWorkdir(ctx, members[0]);
  // the policy is the `.ctm.json` committed at the TARGET, exactly as for one job.
  const config = S.loadTargetLandingConfig(workdir);
  const trainsRoot = S.train.trainsRoot(workdir, ctx.common).dir;
  const trainDir = S.train.trainDirFor(trainsRoot, batchId);
  // the gate log, the selection record, the shadow record and the train worktree are all keyed
  // by the TRAIN id, so a batch has one log every member points at (`gateLog`), not N copies.
  // this names the log the DECIDING gate run wrote. A re-gate rewrites
  // it to its own file below, so the fail-fast-CUT run's FAILED block can never be read as the full
  // run's evidence — and every record written afterwards points at the run that actually decided.
  let logFile = path.join(S.queue.ensureLogsDir(ctx.root), `${batchId}.log`);
  const targetWorktree = S.train.targetWorktreeFor(workdir, config.target);
  const sourceDir = targetWorktree ? targetWorktree.path : workdir;
  const windowBefore = S.landingWindow.readWindow(ctx.root).size;

  const live = await holdKnownRedMembers(ctx, workdir, config, retargetSyncMembers(ctx, workdir, config, dropStoppedMembers(ctx, members)));
  if (!live.length) return { jobs: [], bisect: null };
  if (live.length === 1) return { jobs: [await runSingle(ctx, live[0], token, signal)], bisect: null };

  const built = await buildBatchTrain(ctx, { workdir, config, live, batchId, trainsRoot, sourceDir, logFile, signal });
  const landing = built.members;
  S.deps.progress(`batch ${batchId} attempt ${attempt}: ${built.kind} on ${built.base.slice(0, 12)} — ${landing.length} member(s), ${built.skipped.length} skipped`);
  if (!landing.length) return { jobs: [], bisect: null };

  let finalBuilt = built;
  const refreshEntries = S.train.matchingRefreshEntries(config);
  if (built.kind === 'train' && refreshEntries.length) {
    finalBuilt = await S.train.refreshTrain({
      cwd: workdir, dir: trainDir, job: batchJob(batchId, built, landing), built, entries: refreshEntries, log: logFile, signal,
    });
    if (finalBuilt.refreshed && finalBuilt.refreshed.length) S.deps.progress(`batch ${batchId}: refreshed ${finalBuilt.refreshed.join(', ')}`);
  }

  let verdict;
  let reason = null;
  let gateSeconds = null;
  let gateTelemetry = null;
  // the gate's own selection record (null when it wrote none) — the test -> changed-path
  // mapping `attribute()` reads on a FAIL. Only the gate path can produce one; a cached verdict is
  // always a PASS.
  let gateSelection = null;
  // the base-rerun diagnosis and its pure decision for the LAST failing gate run, or null
  // when no test failure asked for one (`decideAfterTriage`, lib/landing/triage.js).
  let triageRecord = null;
  let triageDecision = null;
  // last sentence + a cached PASS, or a FAIL this exact (tree, gatesHash) has
  // already recorded `FAIL_MEMO_MAX_RUNS` times, settles the round WITHOUT a gate. `null` = run it.
  const settled = await settleVerdict(ctx, finalBuilt, config, { batchId, workdir, trainDir, logFile });
  if (settled) {
    verdict = settled.verdict;
    reason = settled.reason;
    gateSeconds = settled.seconds;
    gateTelemetry = settled.telemetry;
    logFile = settled.logFile;
    S.deps.progress(settled.progress);
  } else {
    // a batch whose failure was read from a fail-fast-CUT run is re-gated ONCE with the same
    // command minus `--fail-fast`, on the same train. The marker rides on the members' `batch` record,
    // so the one re-gate survives a requeue or a runner restart, and the second FAIL decides below.
    let noFailFast = members.some((member) => Boolean(member.batch && member.batch.noFailFastUsed));
    for (;;) {
      const result = await S.gate.runGate({
        cwd: workdir, dir: trainDir, config, job: batchJob(batchId, finalBuilt, landing), trainId: batchId,
        // the members this ONE gate covers, published before it spawns.
        built: finalBuilt, token, root: ctx.root, logFile, sourceDir, signal, noFailFast, failFast: singletonFailFast(landing, noFailFast), memberIds: landing.map((m) => m.id) });
      verdict = result.verdict;
      reason = result.reason;
      gateSeconds = result.seconds;
      gateSelection = result.selection;
      gateTelemetry = S.deps.gateSelectionTelemetry(result.selection);
      S.deps.progress(`batch ${batchId}: gate ${verdict === null ? 'stopped' : verdict}${reason ? ` (${reason})` : ''} in ${result.seconds}s${noFailFast ? ' [no --fail-fast]' : ''}`);
      if (result.verdict === 'PASS') {
        recordPassProof(ctx, batchId, finalBuilt, config, workdir, result);
        break;
      }
      // Only a TEST failure is diagnosed on base: a stopped/inconclusive/spawn-failed/dirtied run
      // named no culprit (its own branches below), and a re-gate has already spent this batch's one.
      if (noFailFast || (reason !== 'gate_failed' && reason !== 'train_only')) break;
      triageRecord = await S.triage.triageFailures({
        workdir, base: finalBuilt.base, root: ctx.root, jobId: batchId, logText: await readLogText(logFile), config, signal,
      });
      triageDecision = S.triage.decideAfterTriage({ triage: triageRecord, rounds: { noFailFastUsed: noFailFast } });
      if (triageDecision.action !== 'regate_no_fail_fast') break;
      S.deps.progress(`batch ${batchId}: every failing file is base-red but the gate cut phases (--fail-fast) — re-gating the same ${landing.length} member(s) in full`);
      S.queue.recordBatchMetric(ctx.root, {
        batchId,
        members: landing.map((m) => m.id),
        verdict: 'FAIL',
        reason: 'regate_no_fail_fast',
        baseRed: triageDecision.baseRed,
        gateSeconds,
        windowBefore,
        windowAfter: windowBefore,
        gate: gateTelemetry,
      });
      S.queue.markNoFailFast(ctx.root, landing);
      noFailFast = true;
      logFile = path.join(S.queue.ensureLogsDir(ctx.root), `${batchId}.regate.log`);
    }
  }

  // post-gate checkpoint: a member stopped while the gate ran is settled here and the
  // run is VOIDED — the chain this gate judged was built from every member (train.js), so it carries
  // code that will not land and no outcome of it can be used. The survivors go back to the queue
  // at the SAME attempt (not a bisection round, window untouched) with the take REFUNDED —.
  const landingNow = dropStoppedMembers(ctx, landing, { gatePassed: verdict === 'PASS' });
  const dropped = landing.length - landingNow.length;

  if (reason === 'gate_stopped' || dropped > 0 || !landingNow.length) {
    if (landingNow.length) S.queue.requeueHalf(ctx.root, landingNow, { batchId, attempt, batchMembers: landingNow.map((m) => m.id), reason: dropped > 0 ? 'withdrawn' : 'bisected', refund: true });
    if (dropped > 0) S.deps.progress(`batch ${batchId}: ${dropped} member(s) withdrew — not landing; ${landingNow.length} requeued at attempt ${attempt}`);
    return { jobs: [], bisect: null };
  }

  // a gate that exited
  // 3 was never judged — the host/infrastructure aborted it — so the batch takes the shared
  // INCONCLUSIVE hold below rather than bisecting a run that produced no verdict.
  if (reason === 'gate_inconclusive') {
    holdInconclusiveMembers(ctx, landingNow, {
      batchId, reason, logFile, gateSeconds, windowBefore,
      windowAfter: S.landingWindow.readWindow(ctx.root).size,
    });
    return { jobs: [], bisect: null };
  }

  // follow-on: a gate that could not be spawned (`gate_spawn_failed`) or whose train
  // worktree it dirtied (`gate_dirtied_tree`) never judged the members — neither outcome names a
  // culprit, so halving the batch would spend gates on evidence that does not exist and finish the
  // survivors with a reason the run never reached. Every member takes the gate's own reason; the
  // window is untouched, exactly as for `gate_inconclusive` (nothing was judged).
  if (verdict !== 'PASS' && (reason === 'gate_spawn_failed' || reason === 'gate_dirtied_tree')) {
    const results = S.queue.finishBatch(ctx.root, batchId, landingNow, (member) => ({
      state: 'failed',
      reason,
      verdict: 'FAIL',
      base: finalBuilt.base,
      tree: finalBuilt.tree,
      train: finalBuilt.train,
      gateLog: logFile,
      gate: gateTelemetry,
      batch: member.batch,
      timestamps: { ...(member.timestamps || {}), gated: S.queue.nowIso() },
    }), {
      gateSeconds,
      gate: gateTelemetry,
      metric: {
        members: landingNow.map((m) => m.id),
        verdict: 'FAIL',
        reason,
        gateSeconds,
        windowBefore,
        windowAfter: S.landingWindow.readWindow(ctx.root).size,
        gate: gateTelemetry,
      },
    });
    S.deps.progress(`batch ${batchId}: gate ${reason} — ${landingNow.length} member(s) finished failed (no bisection)`);
    return { jobs: results, bisect: null };
  }

  if (verdict !== 'PASS') {
    if (triageDecision?.action === 'unproven') return S.triage.finishUnprovenBatch(ctx, landingNow, { batchId, built: finalBuilt, logFile, gateSeconds, gateTelemetry, windowBefore, triage: triageRecord });
    // every failing file also fails on base and the gate ran every phase
    // it planned — this train adds no failure, so it LANDS. `landBaseRed` promotes it through the same
    // CAS a PASS uses but records NO proof and no PASS verdict-cache entry (the gate's FAIL record
    // stands), lands every member with `reason: 'landed_base_red'`, and opens one main-red record per
    // file. This is checked BEFORE halving: halving a batch whose failure is main's would spend gates
    // on a red main and never make progress.
    if (triageDecision && triageDecision.action === 'land_base_red') {
      return landBaseRedTrain(ctx, {
        batchId, workdir, config, built: finalBuilt, landingNow, token, attempt,
        logFile, gateSeconds, gateTelemetry, windowBefore,
        baseRed: triageDecision.baseRed, lintBaseRed: triageDecision.lintBaseRed || [],
      });
    }

    // a TEST failure is attributed before it is halved. Only `gate_failed`
    // (the gate ran and something in the train failed) and `train_only` (a failure the base did not
    // reproduce) are test failures: INCONCLUSIVE, a spawn failure, a dirtied tree and a timeout all
    // reach their own handling ABOVE this branch, because none of them named a culprit. The batch's
    // own record answers "has this batch already ejected?" — see `rounds` below.
    //
    // (iii)/ when the base rerun ran, attribution sees ONLY the failures base did NOT
    // reproduce — a file main is already red on is main's debt, never a member's (`failingFiles`), and
    // a lint command base did not reproduce is this train's own (`lintNew`).
    const testFailure = reason === 'gate_failed' || reason === 'train_only';
    const logText = testFailure ? await readLogText(logFile) : null;
    // the batch verdict is a DIFFERENCE, and
    // `settleBaseRedForBatch` is the runner's half of it — `null` for anything that is not a test
    // failure, `{decision, landed}` otherwise (see its own comment for why needs it).
    const baseRedStep = await fastPath.settleBaseRedForBatch(ctx, {
      testFailure, reason, logText, triageDecision, drawnMembers: members,
      batchId, workdir, config, built: finalBuilt, landingNow, token, attempt, logFile,
      gateSeconds, gateTelemetry, windowBefore, selection: gateSelection, bisectRound: S.baseRed.bisectRoundOf(members),
    });
    const decision = baseRedStep ? baseRedStep.decision : { action: 'bisect', reason: null };
    if (baseRedStep && baseRedStep.landed) return landBaseRedTrain(ctx, baseRedStep.landed);

    // the log was read and named NO failure identity at all. There is nothing to eject, nothing
    // to attribute and nothing to halve — the batch takes the same INCONCLUSIVE hold as the exit-3
    // path, with the log's own reason recorded on the metric row.
    if (decision.action === 'inconclusive') {
      holdInconclusiveMembers(ctx, landingNow, {
        batchId, reason: 'unreadable', logFile, gateSeconds, windowBefore,
        windowAfter: windowBefore, identities: [],
      });
      return { jobs: [], bisect: null };
    }

    const scanStep = await settleWithCulpritScan(ctx, { workdir, config, members, landingNow, decision, triageDecision, finalBuilt, batchId, attempt, logFile, gateSeconds, gateTelemetry, windowBefore, reason, signal, token });
    if (scanStep.outcome) return scanStep.outcome;

    if (decision.action === 'eject') {
      // (iv): the named members are the culprits — they leave the queue `failed/attributed` and the
      // REMAINDER is re-gated once, as one group, at the head of the queue. The window is NOT halved:
      // an attribution is not a verdict on how wide the next train should be, it is only recorded.
      const windowAfter = S.landingWindow.readWindow(ctx.root).size;
      const results = S.queue.ejectMembers(ctx.root, decision.ejected, {
        batchId,
        failingFiles: decision.failing,
        attribution: decision.ejected,
        members: landingNow.map((member) => member.id),
        logFile,
        gateSeconds,
        gate: gateTelemetry,
        windowBefore,
        windowAfter,
      });
      const remaining = landingNow.filter((member) => decision.remaining.includes(member.id));
      if (!remaining.length) {
        S.deps.progress(`batch ${batchId}: FAIL (${reason || 'gate'}) — attributed ${decision.ejected.join(', ')}; every member was implicated, nothing to re-gate`);
        return { jobs: results, bisect: null };
      }
      S.queue.requeueHalf(ctx.root, remaining, {
        batchId,
        attempt: attempt + 1,
        batchMembers: landingNow.map((member) => member.id),
        reason: 'attributed_regate',
        ejectUsed: true,
      });
      S.deps.progress(`batch ${batchId}: FAIL (${reason || 'gate'}) — attributed ${decision.ejected.join(', ')} (${decision.failing.join(', ')}); ${remaining.length} member(s) re-gated as one group`);
      return { jobs: [], bisect: remaining.map((member) => S.queue.readJob(ctx.root, member.id)).filter(Boolean) };
    }

    // halve. The window halves FIRST, so the next train is built at the smaller window.
    const windowAfter = S.landingWindow.bumpWindow(ctx.root, 'FAIL', config.batch.max).size;
    S.queue.recordBatchMetric(ctx.root, {
      batchId,
      members: landing.map((m) => m.id),
      verdict: 'FAIL',
      reason,
      gateSeconds,
      windowBefore,
      windowAfter,
      // (v)/ WHY this batch was halved instead of attributed. `attributeEmpty` is the reader's
      // one-liner for "attribution ran and named nobody" — the case says costs the ladder.
      ...(decision.reason ? { bisectReason: decision.reason, attributeEmpty: decision.reason === 'ambiguous', bisectRound: S.baseRed.bisectRoundOf(members) + 1 } : {}),
      // a scan that reached no verdict (`budget`/`unrunnable`) is still recorded — the
      // halving it fell back to is the bounded one capped, and the row says what the scan cost.
      ...(scanStep.culprit ? { culprit: scanStep.culprit } : {}),
      // the failure identities this halving was decided on, by `identityKey` — so a reader
      // can see WHICH failure a bisect reason belongs to instead of only that one was recorded.
      ...(Array.isArray(decision.identities) ? { identities: decision.identities.map((identity) => S.failureIdentity.identityKey(identity)) } : {}),
    });
    const half = Math.ceil(landingNow.length / 2);
    const first = landingNow.slice(0, half);
    const second = landingNow.slice(half);
    requeueHalvedBatch(ctx, { landingNow, second, members, batchId, attempt });
    for (const member of first) {
      S.queue.updateJob(ctx.root, member.id, {
        batch: {
          id: batchId,
          members: landingNow.map((m) => m.id),
          attempt: attempt + 1,
          index: first.indexOf(member),
          // the eject round is spent for the BATCH, and halving does not hand it back — the flag
          // rides on every member of the round so a later FAIL cannot eject a second time.
          ...(members.some((candidate) => Boolean(candidate.batch && candidate.batch.ejectUsed)) ? { ejectUsed: true } : {}),
        },
      });
    }
    S.deps.progress(`batch ${batchId}: FAIL (${reason || 'gate'}) — bisecting ${landingNow.length} → ${first.length} now + ${second.length} requeued`);
    return { jobs: [], bisect: first.map((member) => S.queue.readJob(ctx.root, member.id)).filter(Boolean) };
  }

  // PROOF-ONLY — a background train moves NO ref, so it settles through
  // `train-async.js` instead of the CAS below. Null on every waited train, which lands unchanged.
  const proven = S.trainAsync.proofOnlySettle(ctx.root, { batchId, workdir, config, built: finalBuilt, landingNow, logFile, gateSeconds, gateTelemetry, windowBefore, progress: S.deps.progress });
  if (proven) return proven;

  // ONE CAS for the whole chain, comparing against the commit the train was built on.
  let landed;
  try {
    landed = S.train.landTrain(workdir, config.target, finalBuilt.train, finalBuilt.base, { env: { LAND_TOKEN: token } });
  } catch (error) {
    if (error && (error.code === 'cas_lost' || error.code === 'target_dirty')) {
      return S.requeueRefusedTrain(ctx, landingNow, error, { batchId, attempt, built: finalBuilt, gateLog: logFile, gate: gateTelemetry });
    }
    throw error;
  }
  S.deps.progress(`batch ${batchId}: landed ${String(finalBuilt.train).slice(0, 12)} via ${landed.via} (${landingNow.length} member(s))`);
  const windowAfter = S.landingWindow.bumpWindow(ctx.root, 'PASS', config.batch.max).size;
  await S.triage.closeMainRedOnPass(ctx.root, { logPath: logFile, closedBy: batchId }); // closure (never blanket)
  const results = S.queue.finishBatch(ctx.root, batchId, landingNow, (member) => ({
    state: 'landed',
    reason: null,
    verdict: 'PASS',
    base: finalBuilt.base,
    tree: finalBuilt.tree,
    train: finalBuilt.train,
    landedVia: landed.via,
    gateLog: logFile,
    gate: gateTelemetry,
    batch: member.batch,
    timestamps: { ...(member.timestamps || {}), landed: S.queue.nowIso() },
  }), {
    gateSeconds,
    gate: gateTelemetry,
    // the batch's ONE row rides the SAME hold as the members it describes, so a reader that
    // can see the landing can see the verdict that produced it.
    metric: {
      members: landingNow.map((m) => m.id),
      verdict: 'PASS',
      gateSeconds,
      windowBefore,
      windowAfter,
      gate: gateTelemetry,
    },
  });
  S.deps.sweepConflictPreviews(ctx, workdir, config);
  // a BATCH lands N members with one gate, so it publishes once — for the train, not per
  // member. A sync job is never a batch member in practice (it is enqueued while the queue drains),
  // and `afterTrainLanded` reads the landed set either way.
  await S.deps.afterTrainLanded(ctx, results);
  return { jobs: results, bisect: null };
}

// the batch whose FAIL is entirely main's debt.
//
// The train is promoted through EXACTLY the CAS a PASS uses (`train.landTrain`, same base comparison,
// same `cas_lost`/`target_dirty` handling) because "this train adds no failure" is a reason to land it,
// not a different way of landing it. What it does NOT do is the two things a PASS does about its
// verdict: NO proof is recorded (the next train gets no gate-once credit for a tree whose gate FAILED)
// and no PASS verdict-cache entry appears (the gate's own FAIL record stands — `readCachedVerdict` only
// replays a PASS, so this costs nothing and would be a lie if it did).
//
// The debt is made VISIBLE instead of hidden: one main-red record per base-red file, and the
// members land with `reason: 'landed_base_red'` / `verdict: 'FAIL'` so no reader mistakes this for a
// green landing. The window is neither grown nor halved: nothing in the train was judged, so this is
// no evidence about how wide the next train should be.
async function landBaseRedTrain(ctx, {
  batchId, workdir, config, built, landingNow, token, attempt, logFile, gateSeconds, gateTelemetry, windowBefore,
  baseRed, lintBaseRed = [], baseRedIdentities = [], attributionElimination = false, eliminationRound = null,
}) {
  let landed;
  try {
    landed = S.train.landTrain(workdir, config.target, built.train, built.base, { env: { LAND_TOKEN: token } });
  } catch (error) {
    if (error && (error.code === 'cas_lost' || error.code === 'target_dirty')) {
      // A target that moved (or a checkout holding changes) is not this batch's failure — the same
      // handling as the PASS path — and no main-red record is written for a promotion that did not
      // happen. This train's verdict is FAIL, so the hold carries that, never a PASS.
      return S.requeueRefusedTrain(ctx, landingNow, error, {
        batchId, attempt, built, gateLog: logFile, gate: gateTelemetry, verdict: 'FAIL',
      });
    }
    throw error;
  }
  const files = Array.isArray(baseRed) ? baseRed.map(String) : [];
  // the lint identities base reproduced are debt too — the same record, keyed by the COMMAND
  // (`cd <project> && <cmd>` is the exact rerun), so a reader can see which lint line main is red on
  // rather than only that some test file was. `lintCommands` is what the metric row reports separately.
  const lintCommands = Array.isArray(lintBaseRed) ? lintBaseRed.map(String) : [];
  const records = S.triage.recordMainRedFiles(ctx.root, { files: [...files, ...lintCommands], base: built.base, batchId, firstSeen: S.queue.nowIso() });
  S.deps.progress(`batch ${batchId}: landed ${String(built.train).slice(0, 12)} via ${landed.via} — base-red (${files.length} file(s)${lintCommands.length ? `, ${lintCommands.length} lint command(s)` : ''}: ${[...files, ...lintCommands].join(', ')}); no proof recorded`);
  // closure: this gate FAILED on base-red identities, but it RAN every planned phase, so any
  // record whose identity its log names PASS is stale — main is green on it now. Same evidence rule,
  // and the identities just recorded are FAIL rows here, so nothing this batch opened is closed.
  await S.triage.closeMainRedOnPass(ctx.root, { logPath: logFile, closedBy: batchId });
  const windowAfter = S.landingWindow.readWindow(ctx.root).size;
  const results = S.queue.finishBatch(ctx.root, batchId, landingNow, (member) => ({
    state: 'landed',
    reason: 'landed_base_red',
    verdict: 'FAIL',
    base: built.base,
    tree: built.tree,
    train: built.train,
    landedVia: landed.via,
    baseRed: files,
    gateLog: logFile,
    gate: gateTelemetry,
    batch: member.batch,
    timestamps: { ...(member.timestamps || {}), landed: S.queue.nowIso() },
  }), {
    gateSeconds,
    gate: gateTelemetry,
    // the batch's ONE row, as on every other path — `verdict: 'FAIL'` with the reason that says
    // why a FAILing train landed anyway. `records` is reported so a reader can see the debt it opened.
    metric: {
      members: landingNow.map((m) => m.id),
      verdict: 'FAIL',
      reason: 'landed_base_red',
      baseRed: files,
      // WHICH identities the subtraction came out on, by `identityKey`, so the
      // proof of the promotion travels with the row. Omitted by the caller (the base rerun),
      // whose identities the row's `baseRed`/`lintBaseRed` already name.
      ...(Array.isArray(baseRedIdentities) && baseRedIdentities.length ? { baseRedIdentities } : {}),
      ...(lintCommands.length ? { lintBaseRed: lintCommands } : {}),
      // the ELIMINATION route marks itself, so the scorecard can count it.
      ...(attributionElimination ? { bisectReason: 'base_red', ...(Number.isInteger(eliminationRound) ? { eliminationRound } : {}) } : {}),
      mainRed: records.length,
      gateSeconds,
      windowBefore,
      windowAfter,
      gate: gateTelemetry,
    },
  });
  S.deps.sweepConflictPreviews(ctx, workdir, config);
  await S.deps.afterTrainLanded(ctx, results);
  return { jobs: results, bisect: null };
}
exports.failMemoReplay = failMemoReplay;
exports.pathExists = pathExists;
exports.newIdentitiesOf = newIdentitiesOf;
exports.culpritRecord = culpritRecord;
exports.settleVerdict = settleVerdict;
exports.readLogText = readLogText;
exports.runTrain = runTrain;
exports.admitInline = admitInline;
exports.trainTick = trainTick;
exports.trainSettled = trainSettled;
exports.idleWait = idleWait;
exports.runGateFirst = runGateFirst;
exports.queuedPublishJobId = queuedPublishJobId;
exports.runSingle = runSingle;
exports.failMember = failMember;
exports.dropStoppedMembers = dropStoppedMembers;
exports.batchJob = batchJob;
exports.retargetSyncMembers = retargetSyncMembers;
exports.targetConflictsFor = targetConflictsFor;
exports.settleTrainSkip = settleTrainSkip;
exports.holdTargetConflict = holdTargetConflict; // shared with merge-first's own admission
exports.buildBatchTrain = buildBatchTrain;
exports.holdInconclusiveMembers = holdInconclusiveMembers;
exports.settleWithCulpritScan = settleWithCulpritScan;
exports.runBatchOnce = runBatchOnce;
exports.landBaseRedTrain = landBaseRedTrain;
