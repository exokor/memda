'use strict';
const S = require('../state');
const fastPath = require('../parts/01-fast-path');
const failMemo = require('../parts/02-fail-memo');
// The runner's own landing-code revision rule and the main-worktree resolver, for the fence
// sweep's code arm below (`holdPredatesRunnerCode`). Both are already in this runner's graph — `git` is
// loaded by the glue above, and `runner-code.js` by `bin/land.js` and `drain-settle.js` — so neither
// adds a module to the reach of the tests that load the batch runner (test-reach hub count).
const { shouldHandOff, landingCodeRevision } = require('../../runner-code');
const { mainWorktreeOf } = require('../../git');
// (job id, code revision) pairs the fence sweep's code arm has already re-measured in this process.
const fenceCodeRemeasured = new Set();


// The batched runner — one train,
// one gate, one CAS for several queued jobs, bisected on FAIL. Kept out of bin/land.js (which sits at
// its file-size ceiling) behind the same `configure(deps)` seam the server shards use: the runner's
// own helpers (`runJob`, `progress`, …) are handed in by bin/land.js, never re-implemented here.




{ const __split_t = require('../../git'); S.revParse = __split_t.revParse; S.revParseOrNull = __split_t.revParseOrNull; S.mergeTree = __split_t.mergeTree; S.isAncestor = __split_t.isAncestor; S.runGitRaw = __split_t.runGitRaw; }
S.queue = require('../../queue');
S.state = require('../../state');
S.syncLib = require('../../sync');
S.train = require('../../train');
S.gate = require('../../gate');
S.proof = require('../../proof');
S.attribute = require('../../attribute');
S.landingWindow = require('../../window');
// The measured member failure rate and the train width it implies.
S.stats = require('../../stats');
// The base-rerun diagnosis and its pure decision, shared with the
// singleton path in bin/land.js.
S.triage = require('../../triage');
// The prefix culprit scan the FAIL path runs before halving (`culprit.js`).
S.culprit = require('../../culprit');
// The identities main is already red on, read from
// the verifier's own records and subtracted from the batch verdict before any culprit search.
S.baseRed = require('../../base-red');
// A CLEAN `kind: 'sync'` job takes the merge-first
// route — the predicate lives with the sync job's own module (its push half is there too), and
// `runTrain` settles the drawn sync members with it before a train is built for anyone.
S.syncCli = require('../../sync-cli');
// The land-first flags.
// Only `provableJob` reads them: with the flag on, admission no longer requires a proof, so the take
// must not hold an unproven job back — the two answers have to agree or the queue stalls.
S.landFirst = require('../../land-first');
// The failure identities a FAILed log names — read here so "no identity"
// (INCONCLUSIVE) and "a phase named no test and no lint" (bisect/phase) are decided from the log's
// own evidence rather than from the two booleans the runner had.
S.failureIdentity = require('../../failure-identity');
// For the batch: a conflict confined to `landing.regenerate` paths is regenerated instead of
// skipped, one member at a time against the pinned chain head (see that module's header).
S.batchRegeneration = require('../../batch-regeneration');
{ const __split_t = require('../../../env-flags'); S.boolFlag = __split_t.boolFlag; S.intFlag = __split_t.intFlag; }
{ const __split_t = require('../../config'); S.loadTargetLandingConfig = __split_t.loadTargetLandingConfig; S.gatesHash = __split_t.gatesHash; }
// `pathCoverage` — the same "which conflicting paths does the queue own?" question the
// preview sweep asks (`bin/land.js` → `lib/landing/queue-holds.js`), so a train-build skip and a
// preview hold can never disagree about whether a member's conflict is the submitter's to fix.
S.submit = require('../../submit');
// Merge-first admission. The whole
// admission lives in its own module (this file is at its function-size budget); `runTrain` only asks
// it which members it took and gates the rest exactly as before.
S.mergeFirst = require('../../merge-first');
// The single-flight record and the proof-only settlement a gate-first
// train runs under when the drain loop does not await it. Its own module because this file is at its size
// ratchet; the train itself stays here and is handed over as the seam below.
S.trainAsync = require('../../train-async');
// THE PRODUCTION WIRING of the queue-owned retry's two seams — the real
// fix-request writer and the `stillRed` reader. This file is outside the queue load graph, so it may
// require both; the queue itself never can (a cycle `lint/dependency-baseline.json` allows zero of).
// One line, exactly once, and late-bound on the queue side: a process that never loads the runner keeps
// the pre-fix behaviour.
require('../../queue-owned-policy').configureQueueOwned(S.queue);
// The release-fence hold sweep (`queue-holds.js#releaseFenceHolds`) re-measures a held release with the
// fence's own rule, handed in here: this runner already reaches it, so queue-holds.js carries no edge to
// the gate's closure (test-reach hub count).
S.queue.setQueueOwnedSeams({
  refusalForMember: require('../../quarantine-release-admission').refusalForMember,
  releaseGuardAvailable: S.gate.releaseGuardAvailable,
  // The revert-pending hold's automatic release (`queue-holds.js#releaseRevertPendingHolds`)
  // re-measures with the rule's own half — this runner already reaches it, so queue-holds.js carries no
  // edge back into `revert-pending-admission.js` (test-reach hub budget).
  revertPendingFor: require('../../revert-pending-admission').revertPendingFor,
  // The fence's verdict is a function of (CODE, V), not of V alone — `gate.js`
  // loads the guard with a LAZY `require`, so a fix to `tools/quarantine-release-guard.js` changes what
  // the fence refuses while V stands still, and a runner started before it kept a hold standing that the
  // current guard accepts. The rule is the runner's ONE revision comparison — the same
  // `runner-code.js#shouldHandOff` that makes THIS runner hand off between batches — applied to the
  // revision the take recorded on the job: a hold written by a different landing-code revision is
  // re-measured. Handed in as a seam for the same reason as the other three.
  // ONCE per (job, code revision): a hold the newer code re-measured and still refused keeps its old
  // `runnerCodeRev` (a held job is never re-taken, so nothing re-stamps it), and without this memo every
  // queue tick would re-run the whole guard for it.
  holdPredatesRunnerCode: (job, cwd) => {
    const nowRev = landingCodeRevision(mainWorktreeOf(cwd));
    if (!shouldHandOff(job && job.runnerCodeRev, nowRev)) return false;
    const key = `${job.id || ''}\u0000${nowRev}`;
    if (fenceCodeRemeasured.has(key)) return false;
    fenceCodeRemeasured.add(key);
    return true;
  },
});


// How often a lone job re-checks the queue while it waits `landing.batch.waitSeconds` for company.


// runJob, progress, submitterWorkdir, gateSelectionTelemetry, sweepConflictPreviews, branchRef, delay
S.deps = {};

// PROVEN FIRST — the take draws every runnable job
// whose tip is already provable, so a provable job never waits behind an unproven head's gate (today a
// small window parks it behind that gate and, worse, gates it as the head's batch member). The
// predicate is injected into `queue.takeNextBatch` (queue-batches.js stays pure and testable) and is
// deliberately CHEAP: the proof store and the fast-path question, never a train, a worktree or a
// process. The real admission check still runs in `mergeFirst.admitTrain`, which is where a job this
// pre-filter drew and admission then refused is requeued exactly as shipped.


// settleContainedMembers, sweepBlockedContained and requeueRefusedTrain live in
// batch-reconcile.js (this file's 1500-line cap); configure() below forwards deps to it.
S.batchReconcile = require('../../batch-reconcile');
{ const __split_t = S.batchReconcile; S.settleContainedMembers = __split_t.settleContainedMembers; S.sweepBlockedContained = __split_t.sweepBlockedContained; S.requeueRefusedTrain = __split_t.requeueRefusedTrain; }

// What each INCONCLUSIVE reason records. Both mean the SAME
// thing — the run produced no verdict — so both take one hold, and only the wording differs.
S.INCONCLUSIVE_HOLD = Object.freeze({
  gate_inconclusive: { jobReason: 'gate_inconclusive', label: 'gate INCONCLUSIVE', summary: 'gate INCONCLUSIVE (host)' },
  unreadable: { jobReason: 'unreadable_gate_log', label: 'unreadable gate log', summary: 'FAIL with no failure identity (unreadable log)' },
  // The prefix scan reproduced the new identities on no prefix, so the batch was given
  // its ONE full re-gate (the flake allowance) — and it failed again. Nothing explains it, so it is
  // held visibly instead of halved again.
  culprit_not_reproduced: { jobReason: 'culprit_not_reproduced', label: 'not reproducible', summary: 'FAIL reproduced on no member prefix (flake re-gate spent)' },
});

S.__module.exports = {
  configure: fastPath.configure,
  chooseWindow: fastPath.chooseWindow,
  runTrain: failMemo.runTrain,
  // The drain loop's train call (a background, single-flight proof
  // producer under `LAND_TRAIN_ASYNC`), the await its exit owes that train, and the two questions the loop
  // asks around them. The lifecycle itself is `train-async.js`; `trainJobIds` is what the loop puts in its
  // liveness record so `land cancel` can name the members a background train holds.
  admitInline: failMemo.admitInline,
  trainTick: failMemo.trainTick,
  trainSettled: failMemo.trainSettled,
  trainJobIds: fastPath.trainJobIds,
  idleWait: failMemo.idleWait,
  // The once-per-run reconcile sweep over the store's `blocked` jobs, called by the
  // drain loop before its first take.
  sweepBlockedContained: S.sweepBlockedContained,
  fastPathApplies: fastPath.fastPathApplies,
  // The clean-sync question the take and the train ask, so
  // a test can read the runner's own answer (the predicate itself is `sync-cli.cleanSyncApplies`).
  syncFastPathApplies: fastPath.syncFastPathApplies,
  // The whole subtraction and the by-kind name split,
  // re-exported from their one home (`base-red.js`) so a test reads the runner's own wiring — including
  // the `failingFiles` / `lintNew` filtering — without standing up a repository.
  settleBaseRed: S.baseRed.settleBaseRed,
  baseRedNamesOf: S.baseRed.namesOfKind,
  // The ladder's own pieces, re-exported from their one home.
  settleElimination: S.baseRed.settleElimination,
  eliminationVerdict: S.baseRed.eliminationVerdict,
  eliminationEnabled: S.baseRed.eliminationEnabled,
  maxBisectRounds: S.baseRed.maxBisectRounds,
  DEFAULT_MAX_BISECT_ROUNDS: S.baseRed.DEFAULT_MAX_BISECT_ROUNDS,
  bisectRoundOf: S.baseRed.bisectRoundOf,
  // The proven-first take options (`{}` when the flag is off) and the
  // draw's ceiling, so the drain loop injects them and a test can read the parser's own answer.
  takeOptions: fastPath.takeOptions,
  admitMax: fastPath.admitMax,
  batchConfigOf: fastPath.batchConfigOf,
  // The train-boundary stop rule — with `{ gatePassed: true }`, the compare-and-clear
  // that makes a preempt moot — exported so its one refusal (never swallowing a cancel) is testable
  // without a runner process.
  dropStoppedMembers: failMemo.dropStoppedMembers,
  // The train-build skip rule — a conflict that survives
  // against the TARGET holds the member in place (`by: 'train_build'`), a chain-only conflict requeues
  // it with a `train_skip_chain_conflict` transition row. Exported so the rule is testable without a
  // repository (`configure({ targetConflicts })` injects the target comparison).
  settleTrainSkip: failMemo.settleTrainSkip,
  targetConflictsFor: failMemo.targetConflictsFor,
  // The pure FAIL decision and the two readings it needs, exported so the rule table
  // is testable without a repository (and so the triage can extend the same function).
  decideFailedBatch: fastPath.decideFailedBatch,
  memberPathsOf: fastPath.memberPathsOf,
  // The replay policy, so "the third request replays the FAIL" is asserted as
  // arithmetic rather than inferred from a runner log.
  failMemoReplay: failMemo.failMemoReplay,
};